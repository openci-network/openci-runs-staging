import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

const MAX_SESSIONS = 10_000;
// 한 번의 sweep 이 다루는 만료 세션 수. 한꺼번에 많이 만료돼도 요청 처리를 오래 막지 않고 다음 틱이 이어서 치운다.
export const SWEEP_BATCH = 500;

export type Session = {
  userId: number;
  email: string;
  token: string;
  csrf: string;
  expiresAt: number;
};

export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

type Row = { user_id: number; email: string; sealed: Uint8Array; expires_at: number };
type Secrets = { token: string; csrf: string };

const IV_BYTES = 12;
const TAG_BYTES = 16;
const hashSid = (sid: string) => createHash("sha256").update(sid).digest("hex");

// 세션은 배포·재시작을 넘겨 살아야 하므로 DB 에 둔다. 쿠키 값은 sha256 만 남기고, GitHub 토큰과 CSRF 값은
// DB 밖에 있는 앱 비밀값에서 뽑은 키로 암호화한다(AES-256-GCM). DB 나 백업만으로는 둘 다 쓸 수 없다.
export class Sessions {
  private key: Buffer;

  constructor(
    private db: Database,
    secret: string,
    private ttlMs: number,
    private now: () => number,
  ) {
    this.key = Buffer.from(hkdfSync("sha256", secret, "", "openci-session-v1", 32));
  }

  create(userId: number, email: string, token: string, browser?: string): { sid: string; session: Session } | null {
    const { count } = this.db
      .query<{ count: number }, [number]>("SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?")
      .get(this.now())!;
    if (count >= MAX_SESSIONS) return null;
    const sid = randomToken();
    const hash = hashSid(sid);
    const session = { userId, email, token, csrf: randomToken(), expiresAt: this.now() + this.ttlMs };
    this.db
      .query("INSERT INTO sessions (sid_hash, user_id, sealed, expires_at, browser_hash) VALUES (?, ?, ?, ?, ?)")
      .run(hash, userId, this.seal(hash, { token, csrf: session.csrf }), session.expiresAt, browser ? hashSid(browser) : null);
    return { sid, session };
  }

  get(sid: string | undefined): Session | undefined {
    if (!sid) return undefined;
    const hash = hashSid(sid);
    const row = this.db
      .query<Row, [string, number]>(
        "SELECT s.user_id, u.email, s.sealed, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ? AND s.expires_at > ?",
      )
      .get(hash, this.now());
    const secrets = row && this.open(hash, row.sealed);
    return row && secrets ? { userId: row.user_id, email: row.email, ...secrets, expiresAt: row.expires_at } : undefined;
  }

  // 한 브라우저의 세션을 keep 만 남기고 모두 지우고 그 GitHub 토큰을 돌려준다. 쿠키의 세션(sids)과 같은 브라우저에서
  // 만든 세션이 대상이다. 겹친 로그인이나 응답을 잃은 로그인이 만든, 쿠키가 가리키지 않는 세션도 함께 끝난다(#512).
  endBrowser({ sids, browsers, keep }: { sids: string[]; browsers: string[]; keep?: string }): string[] {
    return this.db
      .query<{ sid_hash: string; sealed: Uint8Array }, [string, string, string]>(
        `DELETE FROM sessions WHERE (sid_hash IN (SELECT value FROM json_each(?1)) OR browser_hash IN (SELECT value FROM json_each(?2))
           OR browser_hash IN (SELECT browser_hash FROM sessions WHERE sid_hash IN (SELECT value FROM json_each(?1))))
         AND sid_hash <> ?3 RETURNING sid_hash, sealed`,
      )
      .all(JSON.stringify(sids.map(hashSid)), JSON.stringify(browsers.map(hashSid)), keep ? hashSid(keep) : "")
      .flatMap((row) => this.open(row.sid_hash, row.sealed)?.token ?? []);
  }

  userTokens(userId: number): string[] {
    return this.db
      .query<{ sid_hash: string; sealed: Uint8Array }, [number]>("SELECT sid_hash, sealed FROM sessions WHERE user_id = ?")
      .all(userId)
      .flatMap((row) => this.open(row.sid_hash, row.sealed)?.token ?? []);
  }

  // 세션이 끝났거나 만들어지지 못한 GitHub 토큰 중 살아 있는 세션이 쓰지 않는 것만 retire 로 넘기고, 넘긴 것을 돌려준다.
  // 남겨 둔 토큰은 그것을 쓰는 마지막 세션이 끝날 때 넘어간다. 한 토큰을 여러 세션이 함께 쓸 수 있으므로
  // 사용자를 가리지 않고 모두 본다. 끝나는 세션을 지운 뒤 같은 트랜잭션에서 부른다.
  release(tokens: string[], retire: (token: string) => void): string[] {
    if (!tokens.length) return [];
    const inUse = new Set(
      this.db
        .query<{ sid_hash: string; sealed: Uint8Array }, [number]>("SELECT sid_hash, sealed FROM sessions WHERE expires_at > ?")
        .all(this.now())
        .map((row) => this.open(row.sid_hash, row.sealed)?.token),
    );
    const unused = [...new Set(tokens)].filter((token) => !inUse.has(token));
    for (const token of unused) retire(token);
    return unused;
  }

  // 만료된 세션을 지우고 그 GitHub 토큰을 release 한다. 한 트랜잭션이라 retire 가 실패하면 세션도 남는다.
  sweep(retire: (token: string) => void): void {
    this.db.transaction(() => {
      const now = this.now();
      const rows = this.db
        .query<{ sid_hash: string; sealed: Uint8Array }, [number, number]>(
          "SELECT sid_hash, sealed FROM sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
        )
        .all(now, SWEEP_BATCH);
      if (!rows.length) return;
      for (const row of rows) this.db.query("DELETE FROM sessions WHERE sid_hash = ?").run(row.sid_hash);
      this.release(rows.flatMap((row) => this.open(row.sid_hash, row.sealed)?.token ?? []), retire);
    }).immediate();
  }

  private seal(hash: string, secrets: Secrets): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv).setAAD(Buffer.from(hash));
    const body = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  // 앱 비밀값이 바뀌었거나 값이 손상된 세션은 풀 수 없다. 그 세션은 만료된 것으로 본다.
  private open(hash: string, sealed: Uint8Array): Secrets | undefined {
    const data = Buffer.from(sealed);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
        .setAAD(Buffer.from(hash))
        .setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const body = decipher.update(data.subarray(IV_BYTES + TAG_BYTES));
      return JSON.parse(Buffer.concat([body, decipher.final()]).toString("utf8")) as Secrets;
    } catch {
      return undefined;
    }
  }
}
