import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { randomToken } from "./sessions";

const PENDING_TTL_MS = 10 * 60_000;
// state 는 { verifier, next, expiresAt } 를 AES-256-GCM 으로 봉인한 base64url 토큰이다.
// next 200자까지 담아도 이 길이를 넘지 않는다.
export const MAX_PENDING_STATE_LENGTH = 1_024;
// 한 번 쓴 state 재사용 방지 기록의 상한. 넘치면 가장 오래된 기록만 지운다.
// 기록이 지워진 state 를 다시 보내도 GitHub 인가 코드는 이미 소모되어 로그인에 성공하지 못한다.
const MAX_USED_STATES = 4_096;
const AAD = Buffer.from("openci-oauth-pending-v1");

export type PendingLogin = { verifier: string; next: string; expiresAt: number };

// 대기 중 로그인을 서버 공용 메모리에 저장하지 않고 서버 비밀값으로 봉인한 state 토큰에 싣는다.
// 그래서 익명 시작 요청이 아무리 많아도 다른 사용자의 진행 중 로그인을 밀어내거나 막을 수 없다.
export class PendingLogins {
  private readonly key: Buffer;
  private readonly used = new Set<string>();

  constructor(secret: string, private readonly now: () => number) {
    this.key = createHash("sha256").update("openci:oauth-pending:").update(secret).digest();
  }

  start(next: string): { state: string; verifier: string } {
    const verifier = randomToken();
    const payload = Buffer.from(JSON.stringify({ v: verifier, n: next, e: this.now() + PENDING_TTL_MS }), "utf8");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(AAD);
    const sealed = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
    return { state: sealed.toString("base64url"), verifier };
  }

  take(state: string): PendingLogin | undefined {
    if (state.length > MAX_PENDING_STATE_LENGTH) return undefined;
    const pending = this.open(state);
    if (!pending || pending.expiresAt <= this.now()) return undefined;
    const key = createHash("sha256").update(state).digest("base64url");
    if (this.used.has(key)) return undefined;
    if (this.used.size >= MAX_USED_STATES) {
      const oldest = this.used.values().next().value;
      if (oldest !== undefined) this.used.delete(oldest);
    }
    this.used.add(key);
    return pending;
  }

  private open(state: string): PendingLogin | undefined {
    try {
      const raw = Buffer.from(state, "base64url");
      // padding·공백·알파벳 밖 문자를 붙인 비정규 문자열까지 같은 토큰으로 받아들이면 한 번 쓴 state 의 재사용 기록을 우회할 수 있다.
      if (raw.toString("base64url") !== state || raw.length < 12 + 16 + 1) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAAD(AAD);
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
      const parsed: unknown = JSON.parse(plain);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const { v, n, e } = parsed as Record<string, unknown>;
      if (typeof v !== "string" || !v || typeof n !== "string" || typeof e !== "number" || !Number.isFinite(e)) return undefined;
      return { verifier: v, next: n, expiresAt: e };
    } catch {
      return undefined;
    }
  }
}
