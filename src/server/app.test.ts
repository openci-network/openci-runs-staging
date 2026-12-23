import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, createHmac, generateKeyPairSync, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, listen, type App } from "./app";
import { DEFAULT_LIMITS, PUBLIC_JOB_TIMEOUT_SEC, PUBLIC_LIMITS, loadConfig, parseAllowlist, type Config } from "./config";
import { openDb } from "./db";
import { FishLedger } from "./fish-ledger";
import { LOCALES } from "./locales";
import { GitHub, GitHubError, RefNotFoundError, RepoUnavailableError } from "./github";
import { PENDING_REVOKE_RETRY_BASE_MS, PENDING_REVOKE_TTL_MS } from "./revocations";
import { Sessions, SWEEP_BATCH } from "./sessions";
import { Store } from "./store";
import { LOG_LIMIT, sanitizeLog } from "./sanitize";
import type { Account, CheckStage, GitHubApi, NameListener, Repository } from "./types";

const ORIGIN = "https://openci.test";
const WORKER_TOKEN = "w".repeat(40);
const WEBHOOK_SECRET = "hook-secret-for-tests";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const GO_REPO: Repository = { id: 11, fullName: "Acme/Gopher", installationId: 5, defaultBranch: "main" };
const OTHER_REPO: Repository = { id: 12, fullName: "acme/not-approved", installationId: 5, defaultBranch: "main" };
const FORK_REPO: Repository = { id: 13, fullName: "other/forked-gopher", installationId: 6, defaultBranch: "main" };

function gate() {
  let enter!: () => void;
  let leave!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    leave = resolve;
  });
  return { entered, released, enter, leave };
}

class FakeGitHub implements GitHubApi {
  logins = new Map<string, { email: string; token: string; repos: Repository[]; githubId?: number }>();
  heads = new Map<string, string>();
  names = new Map<number, string>();
  pullHeads = new Map<string, string>();
  pullStates = new Map<string, "open" | "closed">();
  pullGates = new Map<string, ReturnType<typeof gate>>();
  revoked: string[] = [];
  checks: { runId: string; stage: CheckStage; sha: string; checkId?: number }[] = [];
  /** The latest note sent for each commit. */
  notes = new Map<string, { title: string; summary: string } | undefined>();
  failChecks = false;
  failResolve = false;
  failRevoke = false;
  unavailable = false;
  missingRef: 422 | 409 | null = null;
  resolveError: Error | null = null;
  resolveCalls = 0;
  repositoriesCalls = 0;
  repositoriesHook: ((token: string, call: number) => Promise<void> | void) | null = null;
  held: { sha: string; reached: () => void; wait: Promise<void> } | null = null;
  resolveHook: ((repo: Repository, ref: string) => Promise<void> | void) | null = null;
  // 체크 요청이 나가 있는 동안 실행되는 홀(claim/complete 경쟁 재현)과, 이번 시도를 실패시킬지 여부.
  inFlight?: (stage: CheckStage) => Promise<void>;
  failCheck?: (stage: CheckStage, attempt: number) => boolean;
  stageAttempts = new Map<CheckStage, number>();
  private nextCheck = 100;
  private listener: NameListener = () => {};
  // holdAnswer 가 붙잡은 답의 이름은 답이 도착할 때 들린다.
  heldNames: [number, string][] | null = null;
  hearNames(listener: NameListener) {
    this.listener = listener;
  }
  heard(repoId: number, fullName: string) {
    if (this.heldNames) this.heldNames.push([repoId, fullName]);
    else this.listener(repoId, fullName);
    return fullName;
  }
  private gates = new Map<string, ReturnType<typeof gate>>();

  deferResolve(sha: string) {
    const control = gate();
    this.gates.set(sha, control);
    return {
      entered: control.entered,
      release: () => {
        this.gates.delete(sha);
        control.leave();
      },
    };
  }

  authorizeUrl(state: string, verifier: string): string {
    return `https://github.test/authorize?state=${state}&verifier=${verifier}`;
  }
  async login(code: string, verifier: string, _discard?: (token: string) => Promise<void>) {
    const account = this.logins.get(code);
    if (!account || !verifier) throw new Error("bad code");
    return { email: account.email, token: account.token, githubId: account.githubId ?? 1000 + [...this.logins.keys()].indexOf(code) };
  }
  async revoke(token: string) {
    if (this.failRevoke) throw new Error(`GitHub 502 during revoke of ${token}`);
    this.revoked.push(token);
  }
  async repositories(token: string) {
    const account = [...this.logins.values()].find((a) => a.token === token);
    if (!account) throw new Error("bad token");
    this.repositoriesCalls++;
    await this.repositoriesHook?.(token, this.repositoriesCalls);
    return account.repos.map((repo) => ({ ...repo, fullName: this.heard(repo.id, this.names.get(repo.id) ?? repo.fullName) }));
  }
  async accounts(token: string): Promise<Account[]> {
    return [{ login: "Acme", org: true, installationId: 5, suspended: false, repositories: await this.repositories(token) }];
  }
  async resolve(repo: Repository, ref: string) {
    this.resolveCalls++;
    if (this.failResolve) throw new Error("github down");
    if (this.unavailable) throw new RepoUnavailableError("repository is not public", 404);
    if (this.resolveError) throw this.resolveError;
    if (this.missingRef !== null) throw new RefNotFoundError(`GitHub responded ${this.missingRef}`, this.missingRef);
    if (this.held?.sha === ref) {
      this.held.reached();
      await this.held.wait;
    }
    await this.resolveHook?.(repo, ref);
    const waiting = this.gates.get(ref);
    if (waiting) {
      waiting.enter();
      await waiting.released;
    }
    return { sha: this.heads.get(`${repo.id}:${ref}`) ?? ref, fullName: this.heard(repo.id, this.names.get(repo.id) ?? repo.fullName) };
  }
  async currentName(repo: Repository) {
    if (this.failResolve) throw new Error("github down");
    if (this.unavailable) throw new RepoUnavailableError("repository is not public", 404);
    return { fullName: this.heard(repo.id, this.names.get(repo.id) ?? repo.fullName) };
  }
  deferPullHead(sha: string) {
    const control = gate();
    this.pullGates.set(sha, control);
    return {
      entered: control.entered,
      release: () => {
        this.pullGates.delete(sha);
        control.leave();
      },
    };
  }
  async pullRequest(repo: Repository, pr: number) {
    if (this.unavailable) throw new RepoUnavailableError("repository is not public", 404);
    const key = `${repo.id}:${pr}`;
    const sha = this.pullHeads.get(key);
    if (!sha) throw new Error("pull head not set for test");
    const waiting = this.pullGates.get(sha);
    if (waiting) {
      waiting.enter();
      await waiting.released;
    }
    return { state: this.pullStates.get(key) ?? "open", headSha: sha };
  }
  verifyWebhook(raw: string, signature: string) {
    const expected = Buffer.from(`sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`);
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  async check(repo: Repository, sha: string, runId: string, stage: CheckStage, checkId?: number, note?: { title: string; summary: string }) {
    if (this.failChecks) throw new Error("checks unavailable");
    const attempt = (this.stageAttempts.get(stage) ?? 0) + 1;
    this.stageAttempts.set(stage, attempt);
    await this.inFlight?.(stage);
    if (this.failCheck?.(stage, attempt)) throw new Error("checks unavailable");
    const id = checkId ?? this.nextCheck++;
    this.checks.push({ runId, stage, sha, checkId });
    this.notes.set(sha, note);
    return id;
  }
  installUrl(state: string) {
    return `https://github.test/install?state=${state}`;
  }
}

let clock = 1_700_000_000_000;
let github: FakeGitHub;
let app: App;
let config: Config;
let db: ReturnType<typeof openDb>;
const logs: string[] = [];

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    origin: ORIGIN,
    dbPath: ":memory:",
    allowlist: parseAllowlist("acme/gopher:go"),
    publicRepos: false,
    stopFile: null,
    workerToken: WORKER_TOKEN,
    github: { appId: "1", clientId: "c", clientSecret: "client-secret-value", privateKey: "k", slug: "openci", webhookSecret: WEBHOOK_SECRET },
    limits: DEFAULT_LIMITS,
    jobTimeoutSec: 600,
    leaseTtlMs: 60_000,
    sessionTtlMs: 8 * 3600_000,
    ...overrides,
  };
}

function boot(overrides: Partial<Config> = {}) {
  config = makeConfig(overrides);
  db = openDb(":memory:");
  app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
}

beforeEach(() => {
  clock = 1_700_000_000_000;
  logs.length = 0;
  github = new FakeGitHub();
  github.logins.set("code-jimin", { email: "Jimin@Example.com", token: "tok-jimin", repos: [GO_REPO, OTHER_REPO] });
  github.logins.set("code-other", { email: "other@example.com", token: "tok-other", repos: [] });
  boot();
});

afterEach(() => db.close());

const req = (path: string, init: RequestInit & { cookie?: string; csrf?: string; json?: unknown; worker?: boolean; origin?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.csrf) headers.set("x-csrf-token", init.csrf);
  if (init.worker !== false && path.startsWith("/internal/")) headers.set("authorization", `Bearer ${WORKER_TOKEN}`);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  const method = init.method ?? (body === undefined ? "GET" : "POST");
  if (method === "POST" && init.origin !== null && !headers.has("origin")) headers.set("origin", init.origin ?? ORIGIN);
  return app.fetch(new Request(`http://127.0.0.1${path}`, { ...init, method, headers, body }));
};

async function login(code = "code-jimin") {
  const start = await req("/auth/github?lang=ko&next=/app/runs");
  const authorize = new URL(start.headers.get("location")!);
  const state = authorize.searchParams.get("state")!;
  const oauthCookie = start.headers.get("set-cookie")!.split(";")[0];
  const done = await req(`/auth/callback?code=${code}&state=${state}`, { cookie: oauthCookie });
  const cookie = done.headers.getSetCookie().find((c) => c.startsWith("__Host-openci_sid_"))?.split(";")[0];
  return { start, done, cookie: cookie!, state };
}

async function session(code = "code-jimin") {
  const { cookie } = await login(code);
  const me = (await (await req("/api/me", { cookie })).json()) as { csrf: string };
  return { cookie, csrf: me.csrf };
}

async function enabledSession() {
  const s = await session();
  const res = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
  expect(res.status).toBe(200);
  return s;
}

async function startRun(s: { cookie: string; csrf: string }, sha = SHA_A) {
  github.heads.set(`${GO_REPO.id}:main`, sha);
  const res = await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
  return { res, body: (await res.json()) as { run: { id: string; status: string; sha: string } } };
}

const claim = async () => {
  const res = await req("/internal/claim", { json: {} });
  return { res, job: res.status === 200 ? ((await res.json()) as { id: string; lease: string; repo: string; sha: string; timeoutSec: number }) : null };
};

// 체크 단계는 상태에서 파생되므로 서버를 다시 띄워도 저장된 재시도 예산이 그대로 이어져야 한다.
function restartOn(dir: string) {
  db.close();
  db = openDb(join(dir, "openci.db"));
  app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
}

function checkState(id: string) {
  return db
    .query<{ status: string; check_stage: string | null; check_tries: number; check_next_at: number; check_id: number | null }, [string]>(
      "SELECT status, check_stage, check_tries, check_next_at, check_id FROM runs WHERE id = ?",
    )
    .get(id)!;
}

function sign(raw: string) {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`;
}

async function hook(payload: unknown, opts: { delivery?: string; event?: string; signature?: string; pullHead?: string } = {}) {
  if (typeof payload === "object" && payload !== null) {
    const body = payload as { repository?: { id?: unknown }; pull_request?: { number?: unknown; head?: { sha?: unknown } } };
    const repoId = body.repository?.id;
    const pr = body.pull_request;
    const sha = pr?.head?.sha;
    if (typeof repoId === "number" && typeof pr?.number === "number" && typeof sha === "string") {
      github.pullHeads.set(`${repoId}:${pr.number}`, opts.pullHead ?? sha.toLowerCase());
    }
  }
  const raw = JSON.stringify(payload);
  return req("/webhooks/github", {
    body: raw,
    headers: {
      "x-hub-signature-256": opts.signature ?? sign(raw),
      "x-github-event": opts.event ?? "pull_request",
      "x-github-delivery": opts.delivery ?? crypto.randomUUID(),
    },
  });
}

function pullRequest(action: string, sha: string, number = 7, overrides: { headRepoId?: number | null; repoId?: number; fullName?: string } = {}) {
  const repoId = overrides.repoId ?? GO_REPO.id;
  const headRepoId = overrides.headRepoId === undefined ? repoId : overrides.headRepoId;
  return {
    action,
    installation: { id: 5 },
    repository: { id: repoId, full_name: overrides.fullName ?? "acme/gopher", default_branch: "main" },
    pull_request: {
      number,
      state: "open",
      head: { sha, repo: headRepoId === null ? null : { id: headRepoId } },
      base: { repo: { id: repoId } },
    },
  };
}

async function enableOnly() {
  return enabledSession();
}

describe("login and session", () => {
  test("PKCE state, secure cookies and verified-email session", async () => {
    const { start, done, cookie, state } = await login();
    expect(start.status).toBe(302);
    const oauth = start.headers.get("set-cookie")!;
    expect(oauth).toContain("__Host-openci_oauth=");
    expect(oauth).toMatch(/Secure/);
    expect(oauth).toMatch(/HttpOnly/);
    expect(oauth).toMatch(/SameSite=Lax/);
    expect(done.headers.get("location")).toBe("/app/runs");
    const sid = done.headers.getSetCookie().find((c) => c.startsWith("__Host-openci_sid_"))!;
    expect(sid).toMatch(/Secure; HttpOnly; SameSite=Lax/);
    expect(sid).not.toContain("tok-jimin");

    const me = (await (await req("/api/me", { cookie })).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ ready: true, loggedIn: true, email: "jimin@example.com", workerOnline: false });
    expect(typeof me.csrf).toBe("string");
    expect(String(me.installUrl)).toStartWith("https://github.test/install");
    expect(JSON.stringify(me)).not.toContain("tok-jimin");
    expect(me).not.toHaveProperty("runnersUrl");
    expect(db.query("SELECT github_id FROM users WHERE email = 'jimin@example.com'").get()).toEqual({ github_id: 1000 });

    const replay = await req(`/auth/callback?code=code-jimin&state=${state}`, { cookie: `__Host-openci_oauth=${state}` });
    expect(replay.headers.get("location")).toContain("login_error=state");
  });

  test("callback without the bound cookie or with a wrong state is rejected", async () => {
    const start = await req("/auth/github");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const noCookie = await req(`/auth/callback?code=code-jimin&state=${state}`);
    expect(noCookie.headers.get("location")).toContain("login_error=state");
    expect(noCookie.headers.getSetCookie().join()).not.toContain("openci_sid");
    const bogus = await req("/auth/callback?code=code-jimin&state=nope", { cookie: "__Host-openci_oauth=nope" });
    expect(bogus.headers.get("location")).toContain("login_error=state");
  });

  test("anonymous auth starts from one client do not block another client's login", async () => {
    const flood = async () => {
      const res = await Promise.all(Array.from({ length: 2000 }, () => req("/auth/github?lang=en&next=/app/")));
      expect(res.every((r) => r.status === 302 && r.headers.get("location")!.startsWith("https://github.test/authorize?"))).toBe(true);
    };
    await flood();
    const start = await req("/auth/github?lang=en&next=/app/runs/other");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const oauthCookie = start.headers.get("set-cookie")!.split(";")[0];
    await flood();
    const done = await req(`/auth/callback?code=code-jimin&state=${state}`, { cookie: oauthCookie });
    expect(done.headers.get("location")).toBe("/app/runs/other");
    expect(done.headers.getSetCookie().some((c) => c.startsWith("__Host-openci_sid_"))).toBe(true);
    const me = (await (await req("/api/me", { cookie: done.headers.getSetCookie().find((c) => c.startsWith("__Host-openci_sid_"))!.split(";")[0] })).json()) as { loggedIn: boolean };
    expect(me.loggedIn).toBe(true);
  });

  test("anonymous auth starts do not evict a live pending state", async () => {
    const victim = await req("/auth/github?lang=en&next=/app/runs/victim");
    expect(victim.status).toBe(302);
    const state = new URL(victim.headers.get("location")!).searchParams.get("state")!;
    const oauthCookie = victim.headers.get("set-cookie")!.split(";")[0];
    for (let i = 0; i < 2000; i++) {
      const res = await req("/auth/github?lang=en&next=/app/");
      expect(res.status).toBe(302);
    }
    const done = await req(`/auth/callback?code=code-jimin&state=${state}`, { cookie: oauthCookie });
    expect(done.headers.get("location")).toBe("/app/runs/victim");
    expect(done.headers.getSetCookie().some((c) => c.startsWith("__Host-openci_sid_"))).toBe(true);
  });

  test("next must be a local /app path and lang must be a supported language", async () => {
    for (const next of ["https://evil.test/", "//evil.test", "/other", "/app\\evil", "/app/%0d"]) {
      const res = await req(`/auth/github?next=${encodeURIComponent(next)}`);
      expect(res.status, next).toBe(400);
    }
    expect((await req("/auth/github?lang=xx")).status).toBe(400);
    for (const { home } of LOCALES) expect((await req(`/auth/github?next=${home}app/runs/a-b`)).status, home).toBe(302);
    expect((await req("/auth/github?next=/xx/app/")).status).toBe(400);
    const ko = await req("/auth/github?lang=ko");
    const state = new URL(ko.headers.get("location")!).searchParams.get("state")!;
    const done = await req(`/auth/callback?code=code-jimin&state=${state}`, { cookie: `__Host-openci_oauth=${state}` });
    expect(done.headers.get("location")).toBe("/ko/app/");
    expect((await req("/auth/github?next=/ko/app/runs/a-b")).status).toBe(302);
  });

  test("next accepts one trailing slash and the callback redirects to it", async () => {
    for (const next of ["/app/runs/a-b/", "/app/runs/", "/app/", "/ko/app/runs/a-b/"]) {
      const res = await req(`/auth/github?next=${encodeURIComponent(next)}`);
      expect(res.status, next).toBe(302);
    }
    for (const next of ["/app//", "/app/runs/abc//", "/app/runs/a-b/extra", "https://evil.test/", "/other"]) {
      const res = await req(`/auth/github?next=${encodeURIComponent(next)}`);
      expect(res.status, next).toBe(400);
    }
    const start = await req("/auth/github?next=%2Fapp%2Fruns%2Fa-b%2F");
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const done = await req(`/auth/callback?code=code-jimin&state=${state}`, { cookie: `__Host-openci_oauth=${state}` });
    expect(done.headers.get("location")).toBe("/app/runs/a-b/");
  });

  test("a failed GitHub login redirects with an error and creates no session", async () => {
    const { done } = await login("unknown-code");
    expect(done.headers.get("location")).toContain("login_error=failed");
    expect(done.headers.getSetCookie().join()).not.toContain("openci_sid");
  });

  test("a rejected login email queues the token for revocation when revoke fails", async () => {
    github.logins.set("code-bad", { email: "not-an-email", token: "tok-bad", repos: [] });
    github.failRevoke = true;
    const { done } = await login("code-bad");
    expect(done.headers.get("location")).toContain("login_error=failed");
    expect(done.headers.getSetCookie().join()).not.toContain("openci_sid");
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 1 });
    expect(Buffer.from(db.serialize()).toString("latin1")).not.toContain("tok-bad");
    expect(logs.join("\n")).not.toContain("tok-bad");
    github.failRevoke = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
    expect(github.revoked).toEqual(["tok-bad"]);
  });

  test("sessions expire after the TTL", async () => {
    const { cookie } = await login();
    clock += config.sessionTtlMs + 1;
    const me = (await (await req("/api/me", { cookie })).json()) as { loggedIn: boolean };
    expect(me.loggedIn).toBe(false);
  });

  test("a restarted control plane keeps the session and can still act for the user", async () => {
    const s = await session();
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: true, email: "jimin@example.com", csrf: s.csrf });
    const repos = (await (await req("/api/repos", { cookie: s.cookie })).json()) as { repos: { id: number }[] };
    expect(repos.repos.map((repo) => repo.id)).toContain(GO_REPO.id);

    expect((await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    expect(github.revoked).toContain("tok-jimin");
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: false });
  });

  test("a truncated session row is signed out and does not block account deletion", async () => {
    const broken = await login();
    db.run("UPDATE sessions SET sealed = x'0102'");
    expect(await (await req("/api/me", { cookie: broken.cookie })).json()).toMatchObject({ loggedIn: false });
    const s = await session();
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
  });

  test("the database never holds the session cookie or the GitHub token in the clear", async () => {
    const { cookie } = await login();
    const stored = Buffer.from(db.serialize()).toString("latin1");
    expect(stored).toContain("jimin@example.com");
    expect(stored).not.toContain("tok-jimin");
    expect(stored).not.toContain(cookie.split("=")[1]!);
  });

  test("a session sealed with another client secret is signed out", async () => {
    const { cookie } = await login();
    const rotated = { ...config, github: { ...config.github, clientSecret: "rotated-secret-value" } };
    app = createApp({ config: rotated, db, github, now: () => clock, log: (m) => logs.push(m) });
    expect(await (await req("/api/me", { cookie })).json()).toMatchObject({ loggedIn: false });
  });

  test("me reports not ready without GitHub", async () => {
    const bare = createApp({ config, db, github: null, now: () => clock });
    const body = (await (await bare.fetch(new Request("http://x/api/me"))).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ready: false, loggedIn: false, workerOnline: false });
    expect(body.error).toBeString();
    expect((await bare.fetch(new Request("http://x/auth/github"))).status).toBe(503);
  });

  test("logout revokes the user token and clears the session", async () => {
    const s = await session();
    const res = await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: false });
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect((await req("/api/runs", { cookie: s.cookie })).status).toBe(401);
  });

  test("a failed logout revocation is stored encrypted and retried", async () => {
    const s = await session();
    github.failRevoke = true;
    const res = await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: false });
    const body = (await res.json()) as { ok: boolean; revocation?: string; message?: string };
    expect(body.ok).toBe(true);
    expect(body.revocation).toBe("pending");
    expect(body.message).toContain("https://github.com/settings/applications");
    expect((await req("/api/runs", { cookie: s.cookie })).status).toBe(401);
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 1 });
    expect(Buffer.from(db.serialize()).toString("latin1")).not.toContain("tok-jimin");
    expect(logs.join("\n")).not.toContain("tok-jimin");
    github.failRevoke = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect(logs.join("\n")).not.toContain("tok-jimin");
  });

  test("a pending revocation waits for its backoff and is dropped at expiry", async () => {
    const s = await session();
    github.failRevoke = true;
    await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 1 });
    clock += PENDING_REVOKE_RETRY_BASE_MS - 1;
    app.tick();
    await app.settle();
    expect(db.query("SELECT attempts FROM pending_revocations").get()).toEqual({ attempts: 0 });
    expect(github.revoked).toEqual([]);
    clock += 1;
    app.tick();
    await app.settle();
    expect(db.query("SELECT attempts FROM pending_revocations").get()).toEqual({ attempts: 1 });
    expect(github.revoked).toEqual([]);
    clock += PENDING_REVOKE_RETRY_BASE_MS - 1;
    app.tick();
    await app.settle();
    expect(db.query("SELECT attempts FROM pending_revocations").get()).toEqual({ attempts: 1 });
    github.failRevoke = false;
    clock += PENDING_REVOKE_TTL_MS;
    app.tick();
    await app.settle();
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
    expect(github.revoked).toEqual([]);
    expect(logs.some((line) => line.includes("pending revoke expired: 1 dropped"))).toBe(true);
  });

  test("logout and account deletion hold the sealed token while GitHub has not answered", async () => {
    for (const path of ["/api/logout", "/api/delete-account"]) {
      const s = await session();
      const wait = gate();
      github.revoke = async () => {
        wait.enter();
        await wait.released;
      };
      const pending = req(path, { cookie: s.cookie, csrf: s.csrf, json: {} });
      await wait.entered;
      // 이 순간 프로세스가 멈추면 디스크에 남는 상태다.
      expect(db.query("SELECT COUNT(*) n FROM sessions").get(), path).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get(), path).toEqual({ n: 1 });
      wait.leave();
      expect(await (await pending).json()).toEqual({ ok: true });
      expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get(), path).toEqual({ n: 0 });
    }
  });

  test("when the pending row cannot be saved the session and account stay, so the user can try again", async () => {
    const s = await session();
    db.run("CREATE TRIGGER full BEFORE INSERT ON pending_revocations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    for (const path of ["/api/logout", "/api/delete-account"]) {
      expect((await req(path, { cookie: s.cookie, csrf: s.csrf, json: {} })).status, path).toBe(500);
      expect(await (await req("/api/me", { cookie: s.cookie })).json(), path).toMatchObject({ loggedIn: true });
    }
    expect(github.revoked).toEqual([]);
    github.logins.set("code-bad", { email: "not-an-email", token: "tok-bad", repos: [] });
    expect((await login("code-bad")).done.headers.get("location")).toContain("login_error=failed");
    expect(github.revoked).toEqual(["tok-bad"]);
    github.failRevoke = true;
    await login("code-bad");
    expect(logs).toContain("revoke failed: no GitHub response; not stored, will not retry");
    expect(logs.join("\n")).not.toContain("; will retry");
    github.failRevoke = false;
    db.run("DROP TRIGGER full");
    expect(await (await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).json()).toEqual({ ok: true });
    expect(github.revoked).toEqual(["tok-bad", "tok-jimin"]);
    expect(logs.join("\n")).not.toContain("tok-");
  });

  test("a database error during a retry keeps the row and the next tick tries again", async () => {
    const s = await session();
    github.failRevoke = true;
    await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} });
    db.run("CREATE TRIGGER full BEFORE UPDATE ON pending_revocations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(logs).toContain("revoke retry stopped: database error");
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 1 });
    db.run("DROP TRIGGER full");
    github.failRevoke = false;
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
  });

  test("a database from before pending revocations and the bigger-runner columns gains both on open", () => {
    const scratch = mkdtempSync(join(tmpdir(), "openci-legacy-"));
    try {
      const path = join(scratch, "state.sqlite");
      const old = openDb(path);
      old.run("DROP TABLE pending_revocations");
      old.run("DROP INDEX fish_needs_bigger");
      for (const name of ["bigger", "needs_bigger", "disk_billed", "not_public"]) old.run(`ALTER TABLE fish_orders DROP COLUMN ${name}`);
      old.run("INSERT INTO users(email, created_at) VALUES ('old@example.com', 1)");
      old.close();
      const reopened = openDb(path);
      const columns = reopened.query<{ name: string }, []>("PRAGMA table_info(fish_orders)").all().map((column) => column.name);
      expect(columns).toEqual(expect.arrayContaining(["bigger", "needs_bigger", "disk_billed", "not_public"]));
      expect(reopened.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
      expect(reopened.query("SELECT email FROM users").get()).toEqual({ email: "old@example.com" });
      reopened.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const pendingCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM pending_revocations").get()!.n;
  const sessionCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sessions").get()!.n;

  test("after a session expires and the user signs in again, both tokens end up revoked (#424)", async () => {
    await login();
    clock += config.sessionTtlMs + 1;
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect([sessionCount(), pendingCount()]).toEqual([0, 0]);
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    const s = await session();
    await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(github.revoked).toEqual(["tok-jimin", "tok-jimin-2"]);
  });

  test("a login does not drop the token of an expired session", async () => {
    await login();
    clock += config.sessionTtlMs + 1;
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    await login();
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect(sessionCount()).toBe(1);
  });

  test("an expired session's token survives a GitHub outage and a failed save, and never reaches the logs", async () => {
    await login();
    clock += config.sessionTtlMs + 1;
    db.run("CREATE TRIGGER full BEFORE INSERT ON pending_revocations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => app.tick()).toThrow("disk full");
    expect([sessionCount(), pendingCount()]).toEqual([1, 0]);
    db.run("DROP TRIGGER full");
    github.failRevoke = true;
    app.tick();
    await app.settle();
    expect([sessionCount(), pendingCount()]).toEqual([0, 1]);
    expect(Buffer.from(db.serialize()).toString("latin1")).not.toContain("tok-jimin");
    github.failRevoke = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
    expect(pendingCount()).toBe(0);
    expect(logs.join("\n")).not.toContain("tok-jimin");
  });

  test("a token still used by a live session is not revoked until that session ends", async () => {
    await login();
    clock += config.sessionTtlMs / 2;
    const live = await login();
    clock += config.sessionTtlMs / 2 + 1;
    app.tick();
    await app.settle();
    expect([sessionCount(), pendingCount()]).toEqual([1, 0]);
    expect(github.revoked).toEqual([]);
    expect(await (await req("/api/me", { cookie: live.cookie })).json()).toMatchObject({ loggedIn: true });
    clock += config.sessionTtlMs / 2;
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
  });

  test("a token shared by two sign-ins of one GitHub account outlives the first user's session", async () => {
    await login();
    clock += config.sessionTtlMs / 2;
    github.logins.set("code-renamed", { ...github.logins.get("code-jimin")!, email: "renamed@example.com" });
    await login("code-renamed");
    clock += config.sessionTtlMs / 2 + 1;
    app.tick();
    await app.settle();
    expect([sessionCount(), pendingCount()]).toEqual([1, 0]);
    expect(github.revoked).toEqual([]);
    clock += config.sessionTtlMs / 2;
    app.tick();
    await app.settle();
    expect(github.revoked).toEqual(["tok-jimin"]);
  });

  // #503 회귀: 두 세션이 한 GitHub 토큰을 함께 쓸 때, 먼저 끝나는 쪽은 토큰을 남기고 마지막 쪽이 폐기한다.
  async function sharedSessions() {
    github.logins.set("code-renamed", { ...github.logins.get("code-jimin")!, email: "renamed@example.com" });
    return [await session(), await session("code-renamed")] as const;
  }
  const end = (path: string, s: { cookie: string; csrf: string }) => req(path, { cookie: s.cookie, csrf: s.csrf, json: {} });
  const endings = ["/api/logout", "/api/delete-account"];

  test.each(endings.flatMap((first) => endings.map((last) => [first, last])))("%s keeps a token another live session uses, and %s of the last session revokes it (#503)", async (first, last) => {
    const [a, b] = await sharedSessions();
    expect(await (await end(first, a)).json()).toEqual({ ok: true });
    expect([github.revoked, pendingCount(), sessionCount()]).toEqual([[], 0, 1]);
    expect((await req("/api/repos", { cookie: b.cookie })).status).toBe(200);
    expect(await (await end(last, b)).json()).toEqual({ ok: true });
    expect([github.revoked, pendingCount(), sessionCount()]).toEqual([["tok-jimin"], 0, 0]);
  });

  test.each(endings)("%s leaves a shared token to the expiry of the last session (#503)", async (path) => {
    const [a] = await sharedSessions();
    await end(path, a);
    clock += config.sessionTtlMs + 1;
    app.tick();
    await app.settle();
    expect([github.revoked, pendingCount(), sessionCount()]).toEqual([["tok-jimin"], 0, 0]);
  });

  test.each(endings)("two sessions ending together through %s still revoke their shared token, also after an outage (#503)", async (path) => {
    for (const outage of [false, true]) {
      github.revoked = [];
      github.failRevoke = outage;
      const [a, b] = await sharedSessions();
      await Promise.all([end(path, a), end(path, b)]);
      expect(sessionCount()).toBe(0);
      expect(pendingCount()).toBe(outage ? 1 : 0);
      github.failRevoke = false;
      clock += PENDING_REVOKE_RETRY_BASE_MS;
      app.tick();
      await app.settle();
      expect([github.revoked, pendingCount()]).toEqual([["tok-jimin"], 0]);
    }
  });

  test("a failed login keeps a token another live session uses (#503)", async () => {
    const s = await session();
    github.logins.set("code-bad", { ...github.logins.get("code-jimin")!, email: "not-an-email" });
    expect((await login("code-bad")).done.headers.get("location")).toContain("login_error=failed");
    // 세션이 가득 차서 거절된 로그인.
    const { user_id } = db.query<{ user_id: number }, []>("SELECT user_id FROM sessions").get()!;
    const fill = db.query("INSERT INTO sessions (sid_hash, user_id, sealed, expires_at) VALUES (?, ?, x'00', ?)");
    db.transaction(() => { for (let i = 1; i < 10_000; i++) fill.run(`full-${i}`, user_id, clock + config.sessionTtlMs); })();
    expect((await login()).done.headers.get("location")).toContain("login_error=busy");
    expect([github.revoked, pendingCount()]).toEqual([[], 0]);
    expect((await req("/api/repos", { cookie: s.cookie })).status).toBe(200);
    await end("/api/logout", s);
    expect(github.revoked).toEqual(["tok-jimin"]);
  });

  // 진짜 GitHub 클라이언트로, 토큰을 받은 뒤 로그인이 실패하는 경우.
  test.each([
    ["the email request fails", () => new Response("", { status: 502 }), null],
    ["no email is verified", () => Response.json([{ email: "jimin@example.com", primary: true, verified: false }]), null],
    ["the profile request fails", () => Response.json([{ email: "jimin@example.com", primary: true, verified: true }]), () => new Response("", { status: 502 })],
  ] as const)("a login that fails because %s keeps a shared token and stores an unused one until it is revoked (#503)", async (_name, emails, profile) => {
    const s = await session();
    const deleted: string[] = [];
    let outage = false;
    const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "tok-jimin", token_type: "bearer" });
      if (url.includes("/user/emails")) return emails();
      if (url.endsWith("/user") && profile) return profile();
      if (init?.method !== "DELETE") throw new Error("unexpected request");
      if (outage) return new Response("", { status: 502 });
      deleted.push(JSON.parse(String(init.body)).access_token);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const real = new GitHub({ ...config.github, privateKey, origin: ORIGIN }, request);
    const signIn = async () => {
      app = createApp({ config, db, github: real, now: () => clock, log: (m) => logs.push(m) });
      expect((await login()).done.headers.get("location")).toContain("login_error=failed");
    };
    await signIn();
    expect([deleted, pendingCount(), sessionCount()]).toEqual([[], 0, 1]);
    outage = true;
    await end("/api/logout", s);
    db.run("DELETE FROM pending_revocations");
    await signIn();
    expect([deleted, pendingCount()]).toEqual([[], 1]);
    outage = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect([deleted, pendingCount()]).toEqual([["tok-jimin"], 0]);
    expect(logs.join("\n")).not.toContain("tok-jimin");
  });

  test("account deletion does not revoke a token that a login took over while another token was being revoked (#503)", async () => {
    const first = await session();
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    await login();
    const revoke = github.revoke.bind(github);
    const wait = gate();
    const started: string[] = [];
    github.revoke = async (token) => {
      started.push(token);
      wait.enter();
      await wait.released;
      await revoke(token);
    };
    const deleting = end("/api/delete-account", first);
    await wait.entered;
    // 맨 처음 폐기를 시작한 것이 아닌 다른 토큰으로 로그인한다.
    github.logins.get("code-jimin")!.token = started[0] === "tok-jimin" ? "tok-jimin-2" : "tok-jimin";
    const again = await login();
    wait.leave();
    await deleting;
    const usable = (await (await req("/api/me", { cookie: again.cookie ?? "" })).json()) as { loggedIn: boolean };
    expect(usable.loggedIn).toBe(false);
    expect(github.revoked.toSorted()).toEqual(["tok-jimin", "tok-jimin-2"]);
  });

  // 이미 로그인한 브라우저가 쿠키를 보내며 다시 로그인한다.
  async function loginAgain(cookie: string, code = "code-jimin") {
    const start = await req("/auth/github?lang=en&next=/app/", { cookie });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const oauth = start.headers.get("set-cookie")!.split(";")[0];
    const done = await req(`/auth/callback?code=${code}&state=${state}`, { cookie: `${cookie}; ${oauth}` });
    await app.settle();
    return { location: done.headers.get("location")!, cookie: done.headers.getSetCookie().find((c) => c.startsWith("__Host-openci_sid_"))?.split(";")[0] };
  }
  const loggedIn = async (cookie: string) => ((await (await req("/api/me", { cookie })).json()) as { loggedIn: boolean }).loggedIn;

  test("signing in again in one browser ends its previous session and leaves other devices alone (#512)", async () => {
    const first = await session();
    github.logins.get("code-jimin")!.token = "tok-phone";
    const phone = await session();
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    const again = await loginAgain(first.cookie);
    expect([await loggedIn(first.cookie), await loggedIn(phone.cookie), await loggedIn(again.cookie!)]).toEqual([false, true, true]);
    expect([github.revoked, pendingCount(), sessionCount()]).toEqual([["tok-jimin"], 0, 2]);
    const { csrf } = (await (await req("/api/me", { cookie: again.cookie! })).json()) as { csrf: string };
    await end("/api/logout", { cookie: again.cookie!, csrf });
    expect([github.revoked, sessionCount()]).toEqual([["tok-jimin", "tok-jimin-2"], 1]);
    expect(await loggedIn(phone.cookie)).toBe(true);
  });

  test("signing in again with the same token, or as another user, keeps the token the new session uses (#512)", async () => {
    const [first] = await sharedSessions();
    const again = await loginAgain(first.cookie);
    expect([await loggedIn(first.cookie), await loggedIn(again.cookie!)]).toEqual([false, true]);
    const other = await loginAgain(again.cookie!, "code-renamed");
    expect([await loggedIn(again.cookie!), await loggedIn(other.cookie!)]).toEqual([false, true]);
    expect([github.revoked, pendingCount(), sessionCount()]).toEqual([[], 0, 2]);
  });

  test("a failed login leaves the browser's session, and an outage only delays the old token's revocation (#512)", async () => {
    const first = await session();
    expect((await loginAgain(first.cookie, "unknown-code")).location).toContain("login_error=failed");
    expect([await loggedIn(first.cookie), github.revoked]).toEqual([true, []]);
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    github.failRevoke = true;
    const again = await loginAgain(first.cookie);
    expect([await loggedIn(first.cookie), await loggedIn(again.cookie!), pendingCount()]).toEqual([false, true, 1]);
    github.failRevoke = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect([github.revoked, pendingCount()]).toEqual([["tok-jimin"], 0]);
  });

  async function retryRevokes() {
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
  }

  // 응답의 쿠키를 받는 순서대로 저장하는 브라우저.
  function browser() {
    const jar = new Map<string, string>();
    const keep = (res: Response) => {
      for (const line of res.headers.getSetCookie()) {
        const [name, value] = line.split(";")[0]!.split("=") as [string, string];
        if (/Max-Age=0/i.test(line)) jar.delete(name);
        else jar.set(name, value);
      }
      return res;
    };
    const cookies = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const send = (path: string, init: Parameters<typeof req>[1] = {}) => req(path, { ...init, cookie: cookies() });
    const requestStart = () => send("/auth/github?lang=en&next=/app/");
    const stateOf = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("state")!;
    const start = async () => stateOf(keep(await requestStart()));
    const callback = (state: string) => send(`/auth/callback?code=code-jimin&state=${state}`);
    const me = async () => (await (await send("/api/me")).json()) as { loggedIn: boolean; csrf: string };
    return {
      jar, cookies, keep, requestStart, stateOf, start, callback, me,
      signIn: async () => keep(await callback(await start())),
      logout: async () => keep(await send("/api/logout", { csrf: (await me()).csrf, json: {} })),
    };
  }

  test.each([[false, "first"], [false, "second"], [true, "first"], [true, "second"]] as const)("overlapping sign-ins in one browser leave one session, and logout ends it (#512, signed in before: %s, %s callback finishes first)", async (before, finishes) => {
    const b = browser();
    const phone = browser();
    github.logins.get("code-jimin")!.token = "tok-phone";
    await phone.signIn();
    github.logins.get("code-jimin")!.token = "tok-0";
    if (before) await b.signIn();
    const waits = [gate(), gate()];
    let calls = 0;
    const signIn = github.login.bind(github);
    github.login = async (...args) => {
      const n = calls++;
      const got = await signIn(...args);
      waits[n]!.enter();
      await waits[n]!.released;
      return { ...got, token: `tok-${n + 1}` };
    };
    const one = b.callback(await b.start());
    await waits[0]!.entered;
    const two = b.callback(await b.start());
    await waits[1]!.entered;
    for (const n of finishes === "first" ? [0, 1] : [1, 0]) {
      waits[n]!.leave();
      b.keep(await [one, two][n]!);
    }
    await app.settle();
    expect((await b.me()).loggedIn).toBe(true);
    expect(sessionCount()).toBe(2);
    expect(await (await b.logout()).json()).toEqual({ ok: true });
    await retryRevokes();
    expect([sessionCount(), pendingCount()]).toEqual([1, 0]);
    expect(github.revoked.toSorted()).toEqual([...(before ? ["tok-0"] : []), "tok-1", "tok-2"]);
    expect((await phone.me()).loggedIn).toBe(true);
  });

  test.each(["is lost", "arrives before the logout response"])("logout from a tab with the replaced session ends the new one when the login response %s (#512)", async (when) => {
    const b = browser();
    await b.signIn();
    const { csrf } = await b.me();
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    const state = await b.start();
    const cookie = [...b.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const signedIn = await b.callback(state);
    const out = await req("/api/logout", { cookie, csrf, json: {} });
    if (when !== "is lost") b.keep(signedIn);
    expect(await b.keep(out).json()).toEqual({ ok: true });
    await app.settle();
    expect([(await b.me()).loggedIn, sessionCount(), pendingCount()]).toEqual([false, 0, 0]);
    expect(github.revoked.toSorted()).toEqual(["tok-jimin", "tok-jimin-2"]);
  });

  test("an older sign-in's answer that arrives last does not replace the newer session's cookie (#512)", async () => {
    const b = browser();
    github.logins.get("code-jimin")!.token = "tok-0";
    await b.signIn();
    github.logins.get("code-jimin")!.token = "tok-1";
    const late = await b.callback(await b.start());
    github.logins.get("code-jimin")!.token = "tok-2";
    await b.signIn();
    b.keep(late);
    await app.settle();
    expect([(await b.me()).loggedIn, sessionCount(), github.revoked.toSorted()]).toEqual([true, 1, ["tok-0", "tok-1"]]);
    await b.logout();
    expect([(await b.me()).loggedIn, sessionCount(), github.revoked.length]).toEqual([false, 0, 3]);
    expect(b.cookies()).not.toContain("openci_sid");
  });

  test("a session cookie from the previous version keeps working until its session ends (#512)", async () => {
    const s = await session();
    const old = "__Host-openci_sid=" + s.cookie.split("=")[1];
    expect(await loggedIn(old)).toBe(true);
    const again = await loginAgain(old);
    expect([await loggedIn(old), await loggedIn(again.cookie!), sessionCount()]).toEqual([false, true, 1]);
  });

  test.each(endings)("with two live session cookies the newest sign-in is used, and %s ends both (#512)", async (path) => {
    const old = await session();
    github.logins.set("code-renamed", { ...github.logins.get("code-jimin")!, email: "renamed@example.com", token: "tok-renamed" });
    clock += 1000;
    const newer = await session("code-renamed");
    const phone = await session();
    const both = `${old.cookie}; ${newer.cookie}`;
    const me = (await (await req("/api/me", { cookie: both })).json()) as { email: string; csrf: string };
    expect(me.email).toBe("renamed@example.com");
    const res = await end(path, { cookie: both, csrf: me.csrf });
    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect([await loggedIn(old.cookie), await loggedIn(newer.cookie), await loggedIn(phone.cookie)]).toEqual([false, false, true]);
    expect([sessionCount(), github.revoked]).toEqual([1, ["tok-renamed"]]);
  });

  test("two first sign-ins whose start responses cross still leave one session (#512)", async () => {
    for (const finishes of [[0, 1], [1, 0]]) {
      const b = browser();
      const waits = [gate(), gate()];
      let calls = 0;
      const signIn = github.login;
      github.login = async (...args) => {
        const n = calls++;
        const got = await signIn.apply(github, args);
        waits[n]!.enter();
        await waits[n]!.released;
        return { ...got, token: `tok-${n}` };
      };
      const starts = [await b.requestStart(), await b.requestStart()];
      const callbacks: Promise<Response>[] = [];
      for (const n of [0, 1]) {
        callbacks.push(b.callback(b.stateOf(b.keep(starts[n]!))));
        await waits[n]!.entered;
      }
      for (const n of finishes) {
        waits[n]!.leave();
        b.keep(await callbacks[n]!);
      }
      github.login = signIn;
      expect([(await b.me()).loggedIn, sessionCount()]).toEqual([true, 1]);
      await b.logout();
      await retryRevokes();
      expect([sessionCount(), pendingCount()]).toEqual([0, 0]);
    }
  });

  function holdRevoke() {
    const wait = gate();
    const revoke = github.revoke.bind(github);
    github.revoke = async (token) => {
      github.revoke = revoke;
      wait.enter();
      await wait.released;
      await revoke(token);
    };
    return wait;
  }

  test.each(endings)("a sign-in in flight when %s runs makes no session, whichever answer comes first (#512)", async (path) => {
    for (const first of ["sign-in", "ending"]) {
      github.revoked = [];
      github.logins.get("code-jimin")!.token = "tok-old";
      const b = browser();
      await b.signIn();
      const { csrf } = await b.me();
      const signIn = github.login;
      const wait = gate();
      github.login = async (...args) => {
        const got = await signIn.apply(github, args);
        wait.enter();
        await wait.released;
        return { ...got, token: "tok-new" };
      };
      const callback = b.callback(await b.start());
      await wait.entered;
      const revoking = holdRevoke();
      const ending = end(path, { cookie: b.cookies(), csrf });
      await revoking.entered;
      const finish = { "sign-in": async () => { wait.leave(); b.keep(await callback); }, ending: async () => { revoking.leave(); b.keep(await ending); } };
      for (const step of first === "sign-in" ? (["sign-in", "ending"] as const) : (["ending", "sign-in"] as const)) await finish[step]();
      github.login = signIn;
      await retryRevokes();
      expect([(await b.me()).loggedIn, sessionCount(), pendingCount()], first).toEqual([false, 0, 0]);
      expect(github.revoked.toSorted(), first).toEqual(["tok-new", "tok-old"]);
    }
  });

  test.each(endings)("a sign-in made while %s waits for GitHub keeps its cookie when the late answer arrives (#512)", async (path) => {
    const b = browser();
    await b.signIn();
    const { csrf } = await b.me();
    const revoking = holdRevoke();
    const ending = end(path, { cookie: b.cookies(), csrf });
    await revoking.entered;
    github.logins.get("code-jimin")!.token = "tok-new";
    await b.signIn();
    revoking.leave();
    expect(await b.keep(await ending).json()).toEqual({ ok: true });
    expect([(await b.me()).loggedIn, sessionCount(), github.revoked]).toEqual([true, 1, ["tok-jimin"]]);
    await b.logout();
    expect([(await b.me()).loggedIn, sessionCount(), github.revoked]).toEqual([false, 0, ["tok-jimin", "tok-new"]]);
  });

  test.each([["replaced", 0], ["replaced", 1], ["failing", 0], ["failing", 1]] as const)("a %s sign-in does not revoke the token the newer sign-in also receives (#512, finishes at %d)", async (older, position) => {
    const b = browser();
    const waits = [gate(), gate()];
    let calls = 0;
    const signIn = github.login;
    github.login = async (code, verifier, discard) => {
      const n = calls++;
      const got = await signIn.call(github, code, verifier);
      waits[n]!.enter();
      await waits[n]!.released;
      if (n === 0 && older === "failing") {
        await discard!(got.token);
        throw new GitHubError("GitHub responded 502", 502);
      }
      return got;
    };
    const callbacks: Promise<Response>[] = [];
    for (const wait of waits) {
      callbacks.push(b.callback(await b.start()));
      await wait.entered;
    }
    for (const n of position === 0 ? [0, 1] : [1, 0]) {
      waits[n]!.leave();
      b.keep(await callbacks[n]!);
    }
    github.login = signIn;
    await retryRevokes();
    expect([(await b.me()).loggedIn, sessionCount(), pendingCount(), github.revoked]).toEqual([true, 1, 0, []]);
    await b.logout();
    expect(github.revoked).toEqual(["tok-jimin"]);
  });

  test("a replaced login that GitHub refuses does not break the newer sign-in (#512)", async () => {
    const b = browser();
    const wait = gate();
    const signIn = github.login;
    github.login = async () => {
      wait.enter();
      await wait.released;
      throw new GitHubError("GitHub responded 502", 502);
    };
    const first = b.callback(await b.start());
    await wait.entered;
    const state = await b.start();
    wait.leave();
    b.keep(await first);
    github.login = signIn;
    b.keep(await b.callback(state));
    expect([(await b.me()).loggedIn, sessionCount()]).toEqual([true, 1]);
  });

  test("a session whose login response never reached the browser ends with the next sign-in (#512)", async () => {
    const b = browser();
    await b.signIn();
    github.logins.get("code-jimin")!.token = "tok-lost";
    await b.callback(await b.start());
    expect((await b.me()).loggedIn).toBe(false);
    github.logins.get("code-jimin")!.token = "tok-last";
    await b.signIn();
    await app.settle();
    expect([(await b.me()).loggedIn, sessionCount(), pendingCount()]).toEqual([true, 1, 0]);
    expect(github.revoked.toSorted()).toEqual(["tok-jimin", "tok-lost"]);
  });

  test("a database from before browser ids keeps its sessions, and signing in again still ends the old one (#512)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-browser-"));
    try {
      restartOn(dir);
      const s = await session();
      db.run("ALTER TABLE sessions DROP COLUMN browser_hash");
      for (let i = 0; i < 2; i++) restartOn(dir);
      expect(await loggedIn(s.cookie)).toBe(true);
      github.logins.get("code-jimin")!.token = "tok-jimin-2";
      const again = await loginAgain(s.cookie);
      expect([await loggedIn(s.cookie), await loggedIn(again.cookie!)]).toEqual([false, true]);
      // 옛 버전 서버는 이 열을 쓰지 않는다.
      db.run("INSERT INTO sessions (sid_hash, user_id, sealed, expires_at) VALUES ('old', 1, x'00', 1)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a login gets no session when its token's revocation started before it finished", async () => {
    const revoke = github.revoke.bind(github);
    const signIn = github.login.bind(github);
    const expire = async () => { await login(); clock += config.sessionTtlMs + 1; };

    // 폐기 요청이 나가 있는 동안 로그인이 시작되고 끝난다.
    await expire();
    let release = () => {};
    github.revoke = async (token) => { await new Promise<void>((resolve) => { release = resolve; }); await revoke(token); };
    app.tick();
    await login();
    expect(sessionCount()).toBe(0);
    release();
    await app.settle();
    github.revoke = revoke;
    expect(github.revoked).toEqual(["tok-jimin"]);

    // 로그인이 토큰을 받은 뒤 끝나기 전에 폐기가 시작되고 끝난다.
    await expire();
    github.login = async (...args) => { const got = await signIn(...args); app.tick(); await app.settle(); return got; };
    await login();
    github.login = signIn;
    expect([sessionCount(), pendingCount()]).toEqual([0, 0]);
    expect(github.revoked).toEqual(["tok-jimin", "tok-jimin"]);
    expect(logs.join("\n")).not.toContain("tok-jimin");

    await login();
    expect(sessionCount()).toBe(1);
  });

  test("signing in with a token that waits for revocation cancels that revocation", async () => {
    await login();
    clock += config.sessionTtlMs + 1;
    github.failRevoke = true;
    app.tick();
    await app.settle();
    expect(pendingCount()).toBe(1);
    github.failRevoke = false;
    await login();
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(pendingCount()).toBe(0);
    expect(github.revoked).toEqual([]);
  });

  test("many expired sessions are handled in bounded steps, and an unanswered call ends the step", async () => {
    const userId = new Store(db, config, () => clock).upsertUser("many@example.com", 1);
    const many = new Sessions(db, config.github.clientSecret, config.sessionTtlMs, () => clock);
    const total = SWEEP_BATCH + 5;
    for (let i = 0; i < total; i++) many.create(userId, "many@example.com", `tok-many-${i}`);
    clock += config.sessionTtlMs + 1;
    let calls = 0;
    let answer: () => void = () => { throw new GitHubError("GitHub unreachable"); };
    github.revoke = async () => { calls++; answer(); };
    app.tick();
    await app.settle();
    expect([sessionCount(), pendingCount(), calls]).toEqual([5, SWEEP_BATCH, 1]);
    answer = () => {};
    app.tick();
    await app.settle();
    expect([sessionCount(), pendingCount(), calls]).toEqual([0, total - 20, 21]);
  });

  test("a token GitHub no longer knows (404) is finished, other refusals are retried", async () => {
    for (const [status, left] of [[404, 0], [422, 1]] as const) {
      await login();
      clock += config.sessionTtlMs + 1;
      github.revoke = async () => { throw new GitHubError(`GitHub responded ${status}`, status); };
      app.tick();
      await app.settle();
      expect(pendingCount(), String(status)).toBe(left);
    }
  });

  test("no text of a revoke error reaches the logs or the response", async () => {
    const errors = [
      Object.assign(new Error("tok-jimin"), { name: "tok-jimin", stack: "tok-jimin" }),
      new GitHubError("tok-jimin", 502),
      new GitHubError("tok-jimin"),
    ];
    for (const error of errors) {
      const s = await session();
      github.revoke = async () => { throw error; };
      const res = await req("/api/logout", { cookie: s.cookie, csrf: s.csrf, json: {} });
      expect(JSON.stringify([...res.headers]) + (await res.text())).not.toContain("tok-jimin");
      clock += PENDING_REVOKE_RETRY_BASE_MS;
      app.tick();
      await app.settle();
      db.run("DELETE FROM pending_revocations");
    }
    expect(logs.join("\n")).not.toContain("tok-jimin");
    expect(logs).toContain("revoke failed: GitHub responded 502; will retry");
    expect(logs.filter((line) => line.startsWith("revoke retry failed"))).toHaveLength(3);
  });
});

describe("api protection", () => {
  test("mutations need session, origin, JSON and CSRF token", async () => {
    const s = await session();
    expect((await req("/api/repos", { json: { repoId: 11 } })).status).toBe(401);
    expect((await req("/api/repos", { cookie: s.cookie, json: { repoId: 11 } })).status).toBe(403);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: "wrong", json: { repoId: 11 } })).status).toBe(403);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 11 }, origin: "https://evil.test" })).status).toBe(403);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 11 }, origin: null })).status).toBe(403);
    const text = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, body: "repoId=11", headers: { "content-type": "text/plain" } });
    expect(text.status).toBe(415);
  });

  test("input is strictly validated", async () => {
    const s = await session();
    for (const json of [{}, { repoId: "11" }, { repoId: -1 }, { repoId: 1.5 }, { repoId: 11, extra: 1 }, [11]]) {
      const res = await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json });
      expect(res.status, JSON.stringify(json)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    const broken = await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, body: "{", headers: { "content-type": "application/json" } });
    expect(broken.status).toBe(400);
    expect((await req("/api/runs/not-a-uuid", { cookie: s.cookie })).status).toBe(404);
  });
});

describe("repositories and runs", () => {
  test("listing groups accounts with their OpenCI and OpenCI Runners installations", async () => {
    const s = await session();
    db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (90, 'acme', 1000, 1), (91, 'runners-only', 1000, 1), (92, 'someone-else', 2000, 1)");
    github.accounts = async () => [
      { login: "Acme", org: true, installationId: 5, suspended: false, repositories: [{ ...GO_REPO, pushedAt: 1234 }] },
      { login: "jimin", org: false, installationId: 6, suspended: true, repositories: [] },
    ];
    expect(await (await req("/api/repos", { cookie: s.cookie })).json()).toEqual({
      repos: [{ id: GO_REPO.id, fullName: GO_REPO.fullName, defaultBranch: "main", approved: true, enabled: false, pushedAt: 1234 }],
      accounts: [
        { login: "Acme", org: true, suspended: false, appUrl: "https://github.com/organizations/Acme/settings/installations/5", runners: true, runnersUrl: "https://github.com/organizations/Acme/settings/installations/90" },
        { login: "jimin", org: false, suspended: true, appUrl: "https://github.com/settings/installations/6", runners: false, runnersUrl: null },
        { login: "runners-only", org: true, suspended: false, appUrl: null, runners: true, runnersUrl: "https://github.com/organizations/runners-only/settings/installations/91" },
      ],
    });
  });

  test("listing marks operator-approved and enabled repositories", async () => {
    const s = await session();
    const before = (await (await req("/api/repos", { cookie: s.cookie })).json()) as { repos: Record<string, unknown>[] };
    expect(before.repos).toEqual([
      { id: 11, fullName: "Acme/Gopher", defaultBranch: "main", approved: true, enabled: false },
      { id: 12, fullName: "acme/not-approved", defaultBranch: "main", approved: false, enabled: false },
    ]);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 12 } })).status).toBe(403);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 999 } })).status).toBe(404);
    expect((await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 11 } })).status).toBe(409);
    await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: 11 } });
    const after = (await (await req("/api/repos", { cookie: s.cookie })).json()) as { repos: { enabled: boolean }[] };
    expect(after.repos[0].enabled).toBe(true);
  });

  test("a manual run is queued, deduplicated, reported to GitHub and visible only to its owner", async () => {
    const s = await enabledSession();
    const { res, body } = await startRun(s);
    expect(res.status).toBe(201);
    expect(body.run).toMatchObject({ repoId: 11, repo: "Acme/Gopher", sha: SHA_A, ref: "main", status: "queued", startedAt: null, finishedAt: null, pr: null });
    await app.settle();
    expect(github.checks).toEqual([{ runId: body.run.id, stage: "queued", sha: SHA_A, checkId: undefined }]);

    const again = await startRun(s);
    expect(again.res.status).toBe(200);
    expect(again.body.run.id).toBe(body.run.id);

    const list = (await (await req("/api/runs", { cookie: s.cookie })).json()) as { runs: { id: string; log?: string }[] };
    expect(list.runs.map((r) => r.id)).toEqual([body.run.id]);
    expect(list.runs[0]).not.toHaveProperty("log");
    const detail = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { log: string } };
    expect(detail.run.log).toBe("");

    const stranger = await session("code-other");
    expect((await req(`/api/runs/${body.run.id}`, { cookie: stranger.cookie })).status).toBe(404);
    expect(((await (await req("/api/runs", { cookie: stranger.cookie })).json()) as { runs: unknown[] }).runs).toEqual([]);
  });

  test("daily account budget is shared between webhook and manual runs", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, accountPerDay: 1 } });
    const s = await enabledSession();
    expect((await hook(pullRequest("opened", SHA_A))).status).toBe(200);
    clock += 3_601_000;
    expect((await startRun(s, SHA_B)).res.status).toBe(429);
    expect(await (await hook(pullRequest("opened", SHA_C, 8))).json()).toEqual({ ignored: "quota" });
    clock += 86_400_000;
    expect((await startRun(await enabledSession(), SHA_B)).res.status).toBe(201);
  });

  test("account and repository quotas return 429", async () => {
    const s = await enabledSession();
    expect((await startRun(s, SHA_A)).res.status).toBe(201);
    expect((await startRun(s, SHA_B)).res.status).toBe(201);
    const third = await startRun(s, SHA_C);
    expect(third.res.status).toBe(429);

    boot({ limits: { ...DEFAULT_LIMITS, accountActive: 9, repoActive: 1 } });
    const t = await enabledSession();
    expect((await startRun(t, SHA_A)).res.status).toBe(201);
    expect((await startRun(t, SHA_B)).res.status).toBe(429);
  });

  test("GitHub failures surface as 502 without leaking details", async () => {
    const s = await enabledSession();
    github.failResolve = true;
    const res = await startRun(s);
    expect(res.res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain("github down");
  });

  test("a missing ref or empty repository is a 4xx client error when enabling or creating a run", async () => {
    const s = await session();
    github.missingRef = 409;
    const empty = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({ error: "The repository is empty" });
    github.missingRef = 422;
    const missing = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "The branch or commit was not found in this repository" });
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
    github.missingRef = null;
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    github.missingRef = 422;
    expect((await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } })).status).toBe(404);
    github.missingRef = 409;
    expect((await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } })).status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
    github.missingRef = null;
  });
});

describe("worker protocol", () => {
  test("requires the bearer token and a strict body", async () => {
    expect((await req("/internal/claim", { json: {}, worker: false })).status).toBe(401);
    expect((await req("/internal/claim", { json: {}, headers: { authorization: "Bearer nope" }, worker: false })).status).toBe(401);
    expect((await req("/internal/claim", { json: { x: 1 } })).status).toBe(400);
    expect((await req("/internal/heartbeat", { json: { id: "x", lease: "y" } })).status).toBe(400);
    expect((await req("/internal/release", { json: { id: "x", lease: "y" }, worker: false })).status).toBe(401);
    expect((await req("/internal/release", { json: { id: "x", lease: "y" } })).status).toBe(400);
  });

  test("fishbowl mode blocks the old token and does not publish queued work", async () => {
    boot({ fishbowlOnly: true });
    const s = await enabledSession();
    await startRun(s);
    expect((await claim()).res.status).toBe(404);
    expect(await (await req("/api/activity")).json()).toMatchObject({ runningNow: 0, secondsToday: 0, recent: [] });
    expect((await req("/api/runs")).status).toBe(401);
  });

  test("a scoped worker waits for its PR and leaves earlier work unleased", async () => {
    const s = await enabledSession();
    const first = (await startRun(s, SHA_A)).body.run.id;
    const selector = { repo: GO_REPO.fullName, prOnly: true };
    const take = (json: object) => req("/internal/claim", { json });
    expect((await take(selector)).status).toBe(204);
    expect((await hook(pullRequest("opened", SHA_B))).status).toBe(200);
    expect((await take({ repo: OTHER_REPO.fullName, prOnly: true })).status).toBe(204);
    expect((await take({ repo: GO_REPO.fullName, sha: SHA_C })).status).toBe(204);
    const pr = await take(selector);
    expect(pr.status).toBe(200);
    expect(await pr.json()).toMatchObject({ repo: GO_REPO.fullName, sha: SHA_B });
    expect(runStatus(first).status).toBe("queued");
    expect(await (await take({ repo: GO_REPO.fullName, sha: SHA_A })).json()).toMatchObject({ id: first });
  });

  test("a partial or ambiguous worker scope cannot fall back to the global queue", async () => {
    const repo = GO_REPO.fullName;
    const s = await enabledSession();
    await startRun(s);
    for (const json of [{ repo }, { sha: SHA_A }, { repo, sha: "main" }, { repo, prOnly: false },
      { repo, sha: SHA_A, prOnly: true }, { repo: "../x", prOnly: true }]) {
      expect((await req("/internal/claim", { json })).status).toBe(400);
    }
    expect((await req("/internal/claim", { json: { repo, prOnly: true }, worker: false })).status).toBe(401);
    expect((await claim()).job?.sha).toBe(SHA_A);
  });

  test("claim, heartbeat, complete with sanitized logs and GitHub check updates", async () => {
    const s = await enabledSession();
    expect((await claim()).res.status).toBe(204);
    expect(((await (await req("/api/me")).json()) as { workerOnline: boolean }).workerOnline).toBe(true);
    const { body } = await startRun(s);
    const { job } = await claim();
    expect(job).toMatchObject({ id: body.run.id, repo: "Acme/Gopher", sha: SHA_A, timeoutSec: 600 });
    expect(job!.lease.length).toBeGreaterThanOrEqual(32);
    expect((await claim()).res.status).toBe(204);

    expect((await req("/internal/heartbeat", { json: { id: job!.id, lease: "x".repeat(32) } })).status).toBe(409);
    clock += 20_000;
    expect((await req("/internal/heartbeat", { json: { id: job!.id, lease: job!.lease } })).status).toBe(200);

    const log = `\u001b[31mFAIL\u001b[0m\r\nghp_${"A".repeat(30)}\nBearer ${WORKER_TOKEN}\nok\u0000`;
    const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log } });
    expect(done.status).toBe(200);
    await app.settle();

    const detail = (await (await req(`/api/runs/${job!.id}`, { cookie: s.cookie })).json()) as { run: { status: string; log: string; startedAt: number; finishedAt: number } };
    expect(detail.run.status).toBe("passed");
    expect(detail.run.log).toBe("FAIL\n[redacted]\nBearer [redacted]\nok");
    expect(detail.run.finishedAt).toBeGreaterThan(detail.run.startedAt - 1);
    expect(github.checks[0].stage).toBe("queued");
    expect(github.checks.at(-1)).toMatchObject({ stage: "success", checkId: 100 });

    expect((await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "again" } })).status).toBe(200);
    expect((await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "failed", log: "" } })).status).toBe(409);
    expect((await req("/internal/heartbeat", { json: { id: job!.id, lease: job!.lease } })).status).toBe(409);
  });

  test("releasing an unrun claim requeues it without charging compute or consuming an attempt", async () => {
    const s = await enabledSession();
    const { body } = await startRun(s);
    const first = (await claim()).job!;
    clock += 5_000;
    expect((await req("/internal/release", { json: { id: first.id, lease: "x".repeat(32) } })).status).toBe(409);
    expect((await req("/internal/release", { json: { id: first.id, lease: first.lease } })).status).toBe(200);
    expect((await req("/internal/release", { json: { id: first.id, lease: first.lease } })).status).toBe(200);
    expect(db.query<{ status: string; attempts: number; started_at: number | null }, [string]>(
      "SELECT status, attempts, started_at FROM runs WHERE id = ?",
    ).get(body.run.id)).toEqual({ status: "queued", attempts: 0, started_at: null });
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM attempts WHERE run_id = ?").get(body.run.id)!.n).toBe(0);
    const detail = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { status: string; startedAt: number | null } };
    expect(detail.run).toMatchObject({ status: "queued", startedAt: null });
    const second = (await claim()).job!;
    expect(second.id).toBe(first.id);
    expect(second.lease).not.toBe(first.lease);
    expect((await req("/internal/complete", { json: { id: second.id, lease: second.lease, status: "passed", log: "ok" } })).status).toBe(200);
    expect((await req("/internal/release", { json: { id: second.id, lease: second.lease } })).status).toBe(409);
  });

  test("a lost worker's lease expires once and then fails closed", async () => {
    const s = await enabledSession();
    const { body } = await startRun(s);
    const first = (await claim()).job!;
    clock += config.leaseTtlMs + 1;
    app.tick();
    await app.settle();
    const requeued = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { status: string; startedAt: number | null } };
    expect(requeued.run).toMatchObject({ status: "queued", startedAt: null });
    expect((await req("/internal/complete", { json: { id: first.id, lease: first.lease, status: "passed", log: "late" } })).status).toBe(409);

    const second = (await claim()).job!;
    expect(second.lease).not.toBe(first.lease);
    clock += config.leaseTtlMs + 1;
    app.tick();
    const failed = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { status: string; log: string } };
    expect(failed.run.status).toBe("error");
    expect(failed.run.log).toContain("stopped responding");
    await app.settle();
    expect(github.checks.at(-1)?.stage).toBe("neutral");
    expect((await claim()).res.status).toBe(204);
  });

  test("heartbeats cannot extend a job beyond the 10 minute limit", async () => {
    const s = await enabledSession();
    const { body } = await startRun(s);
    const job = (await claim()).job!;
    for (let elapsed = 0; elapsed < 600_000; elapsed += 20_000) {
      clock += 20_000;
      expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(200);
    }
    clock += 40_000;
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(409);
    const run = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { status: string; log: string } };
    expect(run.run).toMatchObject({ status: "error" });
    expect(run.run.log).toContain("time limit");
  });

  test("a repository disabled after queueing is cancelled instead of claimed", async () => {
    const s = await enabledSession();
    const { body } = await startRun(s);
    db.run("UPDATE repos SET enabled = 0");
    expect((await claim()).res.status).toBe(204);
    const run = (await (await req(`/api/runs/${body.run.id}`, { cookie: s.cookie })).json()) as { run: { status: string } };
    expect(run.run.status).toBe("cancelled");
  });

  test("failed check updates are retried with backoff", async () => {
    const s = await enabledSession();
    github.failChecks = true;
    const { body } = await startRun(s);
    await app.settle();
    expect(github.checks).toEqual([]);
    expect(logs.some((l) => l.includes("check update failed"))).toBe(true);
    github.failChecks = false;
    app.tick();
    await app.settle();
    expect(github.checks).toEqual([]);
    clock += 60_000;
    app.tick();
    await app.settle();
    expect(github.checks).toEqual([{ runId: body.run.id, stage: "queued", sha: SHA_A, checkId: undefined }]);
  });

  test("a terminal check is delivered after earlier retries were exhausted and across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-restart-"));
    db.close();
    db = openDb(join(dir, "openci.db"));
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    try {
      const s = await enabledSession();
      github.failChecks = true;
      const { body } = await startRun(s);
      await app.settle();
      for (let i = 1; i < 10; i++) {
        clock += 600_000;
        app.tick();
        await app.settle();
      }
      const failures = () => logs.filter((line) => line.includes("check update failed")).length;
      expect(failures()).toBe(10);
      clock += 600_000;
      app.tick();
      await app.settle();
      expect(failures()).toBe(10);

      db.close();
      db = openDb(join(dir, "openci.db"));
      app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });

      github.failChecks = false;
      const { job } = await claim();
      expect(job).not.toBeNull();
      const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "ok" } });
      expect(done.status).toBe(200);
      app.tick();
      await app.settle();
      expect(github.checks.filter((c) => c.runId === body.run.id).map((c) => c.stage).at(-1)).toBe("success");
    } finally {
      db.close();
      db = openDb(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a legacy row that exhausted its retries is not attempted again across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-legacy-check-"));
    restartOn(dir);
    try {
      const s = await enabledSession();
      const { body } = await startRun(s);
      await app.settle();
      // 0483967 시점 코드가 남기는 모양: 실패는 횟수와 백오프만 쌓고 시도한 단계는 기록하지 않는다.
      const nextAt = clock + 600_000;
      db.query("UPDATE runs SET check_stage = NULL, check_tries = 10, check_next_at = ? WHERE id = ?").run(nextAt, body.run.id);
      db.run("PRAGMA user_version = 0");
      restartOn(dir);
      github.checks.length = 0;

      app.tick();
      await app.settle();
      expect(github.checks).toEqual([]);

      clock = nextAt + 1;
      app.tick();
      await app.settle();
      expect(github.checks).toEqual([]);
      expect(checkState(body.run.id)).toMatchObject({ check_stage: null, check_tries: 10, check_next_at: nextAt });
    } finally {
      db.close();
      db = openDb(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a legacy settled row delivers its terminal check once across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-legacy-settled-"));
    restartOn(dir);
    try {
      const s = await enabledSession();
      const { body } = await startRun(s);
      await app.settle();
      // 0483967 코드로 만들어진 파일 DB: 정착한 실행의 마지막 체크는 한 번도 확정되지 않았고, 마이그레이션 표시도 없다.
      const nextAt = clock + 600_000;
      db.query("UPDATE runs SET status = 'passed', finished_at = ? WHERE id = ?").run(clock, body.run.id);
      db.query("UPDATE runs SET check_stage = NULL, check_tries = 10, check_next_at = ? WHERE id = ?").run(nextAt, body.run.id);
      db.run("PRAGMA user_version = 0");
      restartOn(dir);
      github.checks.length = 0;

      app.tick();
      await app.settle();
      expect(github.checks.map((check) => check.stage)).toEqual(["success"]);
      expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: "success", check_tries: 0, check_next_at: 0 });

      restartOn(dir);
      app.tick();
      await app.settle();
      expect(github.checks).toHaveLength(1);
    } finally {
      db.close();
      db = openDb(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a legacy settled row gets one bounded budget of ten retries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-legacy-bounded-"));
    restartOn(dir);
    try {
      const s = await enabledSession();
      const { body } = await startRun(s);
      await app.settle();
      const nextAt = clock + 600_000;
      db.query("UPDATE runs SET status = 'passed', finished_at = ? WHERE id = ?").run(clock, body.run.id);
      db.query("UPDATE runs SET check_stage = NULL, check_tries = 10, check_next_at = ? WHERE id = ?").run(nextAt, body.run.id);
      db.run("PRAGMA user_version = 0");
      restartOn(dir);
      github.failChecks = true;
      const failures = () => logs.filter((line) => line.includes("check update failed")).length;

      for (let i = 0; i < 12; i++) {
        app.tick();
        await app.settle();
        clock += 600_000;
      }
      expect(failures()).toBe(10);
      expect(checkState(body.run.id)).toMatchObject({ check_stage: null, check_tries: 10 });

      // 마이그레이션은 표시된 DB 에서 다시 돌지 않으므로, 새 코드가 쓴 소진된 예산은 재시작 후에도 그대로다.
      restartOn(dir);
      clock += 86_400_000;
      app.tick();
      await app.settle();
      expect(failures()).toBe(10);
    } finally {
      db.close();
      db = openDb(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a queued check that fails after the worker settles leaves the terminal budget intact", async () => {
    const s = await enabledSession();
    let settled = false;
    const terminal: number[] = [];
    github.inFlight = async (stage) => {
      if (stage !== "queued" || settled) return;
      settled = true;
      const { job } = await claim();
      expect(job).not.toBeNull();
      const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "ok" } });
      expect(done.status).toBe(200);
    };
    github.failCheck = (stage, attempt) => {
      if (stage === "queued") return true;
      terminal.push(attempt);
      return attempt < 10;
    };

    const { body } = await startRun(s);
    await app.settle();
    for (let i = 0; i < 9; i++) {
      clock += 600_000;
      app.tick();
      await app.settle();
    }
    expect(terminal).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: "success", check_tries: 0 });
    expect(github.checks.at(-1)).toMatchObject({ runId: body.run.id, stage: "success" });
  });

  test("an in-progress check that fails after the worker completes leaves the terminal budget intact", async () => {
    const s = await enabledSession();
    const { body } = await startRun(s);
    await app.settle();
    github.failChecks = true;
    const { job } = await claim();
    expect(job).not.toBeNull();
    await app.settle();
    github.failChecks = false;
    let completed = false;
    const terminal: number[] = [];
    github.inFlight = async (stage) => {
      if (stage !== "in_progress" || completed) return;
      completed = true;
      const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "ok" } });
      expect(done.status).toBe(200);
    };
    github.failCheck = (stage, attempt) => {
      if (stage === "in_progress") return true;
      terminal.push(attempt);
      return attempt < 10;
    };

    clock += 30_000;
    app.tick();
    await app.settle();
    for (let i = 0; i < 9; i++) {
      clock += 600_000;
      app.tick();
      await app.settle();
    }
    expect(terminal).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: "success", check_tries: 0 });
    expect(github.checks.at(-1)).toMatchObject({ runId: body.run.id, stage: "success" });
  });

  test("a late success report from the previous stage does not mark the new stage reported", async () => {
    const s = await enabledSession();
    let completed = false;
    github.inFlight = async (stage) => {
      if (stage !== "queued" || completed) return;
      completed = true;
      const { job } = await claim();
      expect(job).not.toBeNull();
      const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "ok" } });
      expect(done.status).toBe(200);
    };
    github.failCheck = (stage, attempt) => stage === "success" && attempt === 1;

    const { body } = await startRun(s);
    await app.settle();
    expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: null, check_tries: 1 });

    github.failCheck = () => false;
    clock += 600_000;
    app.tick();
    await app.settle();
    expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: "success", check_tries: 0 });
    expect(github.checks.at(-1)).toMatchObject({ runId: body.run.id, stage: "success" });
  });

  test("a late queued check response keeps its check id so the terminal check patches the same run", async () => {
    const s = await enabledSession();
    let completed = false;
    github.inFlight = async (stage) => {
      if (stage !== "queued" || completed) return;
      completed = true;
      const { job } = await claim();
      expect(job).not.toBeNull();
      const done = await req("/internal/complete", { json: { id: job!.id, lease: job!.lease, status: "passed", log: "ok" } });
      expect(done.status).toBe(200);
    };

    const { body } = await startRun(s);
    await app.settle();
    expect(checkState(body.run.id)).toMatchObject({ status: "passed", check_stage: "success", check_id: 100 });
    expect(github.checks.filter((c) => c.runId === body.run.id).map((c) => [c.stage, c.checkId ?? null])).toEqual([
      ["queued", null],
      ["success", 100],
    ]);
  });

  test("logs are dropped after seven days", async () => {
    boot({ sessionTtlMs: 30 * 86_400_000 });
    const s = await enabledSession();
    await startRun(s);
    const job = (await claim()).job!;
    await req("/internal/complete", { json: { id: job.id, lease: job.lease, status: "failed", log: "boom" } });
    clock += 7 * 86_400_000 + 1;
    app.tick();
    const run = (await (await req(`/api/runs/${job.id}`, { cookie: s.cookie })).json()) as { run: { log: string; status: string } };
    expect(run.run).toMatchObject({ status: "failed", log: "" });
  });
});

describe("GitHub webhook", () => {
  test("rejects bad signatures and ignores unrelated events", async () => {
    await enableOnly();
    expect((await hook(pullRequest("opened", SHA_A), { signature: "sha256=00" })).status).toBe(401);
    const missing = await req("/webhooks/github", { body: "{}", headers: { "x-github-event": "pull_request", "x-github-delivery": "abcdefgh" } });
    expect(missing.status).toBe(401);
    expect(await (await hook({}, { event: "ping" })).json()).toEqual({ ok: true });
    expect(await (await hook({}, { event: "issues" })).json()).toEqual({ ignored: "event" });
  });

  test("same-repo PRs from approved repositories are queued once per delivery", async () => {
    await enableOnly();
    const delivery = "delivery-0001";
    const first = (await (await hook(pullRequest("opened", SHA_A), { delivery })).json()) as { runId: string; created: boolean };
    expect(first.created).toBe(true);
    expect(await (await hook(pullRequest("opened", SHA_A), { delivery })).json()).toEqual({ duplicate: true });
    await app.settle();
    expect(github.checks).toEqual([{ runId: first.runId, stage: "queued", sha: SHA_A, checkId: undefined }]);
    const job = (await claim()).job!;
    expect(job).toMatchObject({ id: first.runId, repo: "Acme/Gopher", sha: SHA_A });
    const row = db.query<{ pr: number; user_id: number | null }, []>("SELECT pr, user_id FROM runs").get()!;
    const owner = db.query<{ id: number }, []>("SELECT id FROM users WHERE email = 'jimin@example.com'").get()!;
    expect(row).toEqual({ pr: 7, user_id: owner.id });
  });

  test("forks, unapproved repositories, renamed repositories and disabled repositories are ignored", async () => {
    expect(await (await hook(pullRequest("opened", SHA_A))).json()).toEqual({ ignored: "repository" });
    await enableOnly();
    expect(await (await hook(pullRequest("opened", SHA_A, 7, { headRepoId: 999 }))).json()).toEqual({ ignored: "fork" });
    expect(await (await hook(pullRequest("opened", SHA_A, 7, { headRepoId: null }))).json()).toEqual({ ignored: "fork" });
    expect(await (await hook(pullRequest("opened", SHA_A, 7, { fullName: "evil/gopher" }))).json()).toEqual({ ignored: "repository" });
    expect(await (await hook(pullRequest("opened", SHA_A, 7, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName }))).json()).toEqual({ ignored: "repository" });
    expect(await (await hook(pullRequest("labeled", SHA_A))).json()).toEqual({ ignored: "action" });
    expect(await (await hook(pullRequest("opened", "not-a-sha"))).json()).toEqual({ ignored: "payload" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test("a new push supersedes older runs of the same PR and closing cancels", async () => {
    await enableOnly();
    const a = (await (await hook(pullRequest("opened", SHA_A))).json()) as { runId: string };
    const b = (await (await hook(pullRequest("synchronize", SHA_B))).json()) as { runId: string };
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    expect(status(a.runId)).toBe("cancelled");
    expect(status(b.runId)).toBe("queued");
    await hook(pullRequest("closed", SHA_B));
    expect(status(b.runId)).toBe("cancelled");
    await app.settle();
    expect(github.checks.filter((c) => c.runId === b.runId).at(-1)?.stage).toBe("cancelled");
  });

  test("a close during an in-flight opened delivery leaves the closed PR without a runnable job", async () => {
    await enableOnly();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    github.resolveHook = async () => {
      reached.resolve();
      await release.promise;
    };
    const opened = hook(pullRequest("opened", SHA_A));
    await reached.promise;
    expect(await (await hook(pullRequest("closed", SHA_A))).json()).toEqual({ cancelled: true });
    release.resolve();
    expect(await (await opened).json()).toEqual({ ignored: "closed" });
    await app.settle();
    expect((await claim()).job).toBeNull();
    expect(db.query("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
  });

  test("a reopened pull request queues a new run with the same head SHA", async () => {
    await enableOnly();
    const opened = (await (await hook(pullRequest("opened", SHA_A))).json()) as { runId: string };
    await hook(pullRequest("closed", SHA_A));
    const reopened = (await (await hook(pullRequest("reopened", SHA_A))).json()) as { runId: string; created: boolean };
    expect(reopened.created).toBe(true);
    expect(reopened.runId).not.toBe(opened.runId);
    expect((await claim()).job).toMatchObject({ id: reopened.runId, sha: SHA_A });
  });

  test("a stale redelivered reopen after a close keeps the gate closed and queues no run", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    const opened = (await (await hook(pullRequest("opened", SHA_A, 7), { delivery: "delivery-stale-reopen-opened" })).json()) as { runId: string; created: boolean };
    expect(opened.created).toBe(true);
    expect(await (await hook(pullRequest("closed", SHA_A, 7), { delivery: "delivery-stale-reopen-closed1" })).json()).toEqual({ cancelled: true });
    expect(gateState()).toEqual({ closed: 1, generation: 2 });

    // PR 이 실제로 열려 있음을 확인한 첫 reopened 시도가 resolve 단계에서 실패하면(502, 재전달 가능)
    // 게이트는 확인된 열림 상태를 따른다.
    github.failResolve = true;
    const reopenFail = await hook(pullRequest("reopened", SHA_A, 7), { delivery: "delivery-stale-reopen-reopened" });
    expect(reopenFail.status).toBe(502);
    expect(gateState()).toEqual({ closed: 0, generation: 3 });
    github.failResolve = false;

    // 뒤늦게 처리된 닫힘이 게이트를 닫고, 이제 PR 은 GitHub 에서 닫힌 상태다.
    expect(await (await hook(pullRequest("closed", SHA_A, 7), { delivery: "delivery-stale-reopen-closed2" })).json()).toEqual({ cancelled: true });
    expect(gateState()).toEqual({ closed: 1, generation: 4 });
    github.pullStates.set(`${GO_REPO.id}:7`, "closed");

    // GitHub 가 오래된 reopened 전달을 다시 보내도 게이트를 다시 열거나 run 을 만들지 않는다.
    const stale = await hook(pullRequest("reopened", SHA_A, 7), { delivery: "delivery-stale-reopen-reopened" });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ ignored: "closed" });
    expect(gateState()).toEqual({ closed: 1, generation: 4 });
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(opened.runId)).toEqual({ status: "cancelled" });
    expect(db.query("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
  });

  test("a reopened delivery during a pause reopens the gate for later events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-reopen-paused-"));
    const stop = join(dir, "stop");
    try {
      boot({ stopFile: stop });
      await enableOnly();
      const gateState = () =>
        db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
      await hook(pullRequest("closed", SHA_A, 7));
      expect(gateState()).toEqual({ closed: 1, generation: 1 });
      writeFileSync(stop, "");
      expect(await (await hook(pullRequest("reopened", SHA_A, 7))).json()).toEqual({ ignored: "paused" });
      expect(gateState()).toEqual({ closed: 0, generation: 2 });
      rmSync(stop);
      const sync = (await (await hook(pullRequest("synchronize", SHA_A, 7))).json()) as { runId: string; created: boolean };
      expect(sync.created).toBe(true);
      expect((await claim()).job).toMatchObject({ id: sync.runId, sha: SHA_A });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a reopened delivery while the repository webhook rate is exhausted reopens the gate", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, submitPerMinute: 1 } });
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    const opened = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string; created: boolean };
    expect(opened.created).toBe(true);
    expect(await (await hook(pullRequest("closed", SHA_A, 7))).json()).toEqual({ cancelled: true });
    expect(gateState()).toEqual({ closed: 1, generation: 2 });
    expect(await (await hook(pullRequest("reopened", SHA_A, 7))).json()).toEqual({ ignored: "rate" });
    expect(gateState()).toEqual({ closed: 0, generation: 3 });
    clock += 61_000;
    const sync = (await (await hook(pullRequest("synchronize", SHA_A, 7))).json()) as { runId: string; created: boolean };
    expect(sync.created).toBe(true);
    expect((await claim()).job).toMatchObject({ id: sync.runId, sha: SHA_A });
  });

  test("a reopened delivery while GitHub reports the repository unavailable still reopens the gate", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    await hook(pullRequest("closed", SHA_A, 7));
    expect(gateState()).toEqual({ closed: 1, generation: 1 });
    github.unavailable = true;
    expect(await (await hook(pullRequest("reopened", SHA_A, 7))).json()).toEqual({ ignored: "unavailable" });
    expect(gateState()).toEqual({ closed: 0, generation: 2 });
    github.unavailable = false;
    const sync = (await (await hook(pullRequest("synchronize", SHA_A, 7))).json()) as { runId: string; created: boolean };
    expect(sync.created).toBe(true);
    expect((await claim()).job).toMatchObject({ id: sync.runId, sha: SHA_A });
  });

  test("a reopened delivery for a repository disabled during the GitHub await keeps the gate open for re-enable", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    await hook(pullRequest("closed", SHA_A, 7));
    github.resolveHook = () => {
      db.run("UPDATE repos SET enabled = 0 WHERE id = ?", [GO_REPO.id]);
    };
    expect(await (await hook(pullRequest("reopened", SHA_A, 7))).json()).toEqual({ ignored: "repository" });
    expect(gateState()).toEqual({ closed: 0, generation: 2 });
    github.resolveHook = null;
    db.run("UPDATE repos SET enabled = 1 WHERE id = ?", [GO_REPO.id]);
    const sync = (await (await hook(pullRequest("synchronize", SHA_A, 7))).json()) as { runId: string; created: boolean };
    expect(sync.created).toBe(true);
    expect((await claim()).job).toMatchObject({ id: sync.runId, sha: SHA_A });
  });

  // #386 회귀: 비활성인 동안 온 reopened 전달은 버려져 닫힘 게이트가 낡은 채 남는다.
  // 다시 켜면 그 게이트를 열어, 지금 열려 있는 PR 의 synchronize 가 run 을 만들 수 있어야 한다.
  test("re-enabling a repository clears a stale closed gate so an open PR's synchronize queues a run", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    const opened = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    expect(await (await hook(pullRequest("closed", SHA_A, 7))).json()).toEqual({ cancelled: true });
    expect(gateState()).toEqual({ closed: 1, generation: 2 });

    // 설치 중지로 저장소를 끄면 닫힘 게이트는 그대로 남고, 그동안의 PR 전달은 버려진다.
    expect(await (await hook({ action: "suspend", installation: { id: 5 } }, { event: "installation" })).json()).toEqual({ disabled: true });
    expect(db.query<{ enabled: number }, [number]>("SELECT enabled FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ enabled: 0 });
    expect(await (await hook(pullRequest("reopened", SHA_B, 7))).json()).toEqual({ ignored: "repository" });
    expect(gateState()).toEqual({ closed: 1, generation: 2 });

    // 다시 켜면 낡은 닫힘 게이트가 정리되고, 열린 PR 의 synchronize 가 다시 run 을 만든다.
    await enableOnly();
    expect(gateState()).toEqual({ closed: 0, generation: 3 });
    const sync = (await (await hook(pullRequest("synchronize", SHA_B, 7))).json()) as { runId: string; created: boolean };
    expect(sync.created).toBe(true);
    expect((await claim()).job).toMatchObject({ id: sync.runId, sha: SHA_B });
    expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(opened.runId)).toEqual({ status: "cancelled" });
  });

  // 게이트를 여는 것과 run 을 만드는 것은 별개다: 다시 켜서 게이트가 열려도
  // GitHub 에서 닫힌 PR 은 여전히 run 을 만들지 않는다.
  test("a gate cleared by re-enabling still refuses a pull request that is closed on GitHub", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    await hook(pullRequest("closed", SHA_A, 7));
    expect(gateState()).toEqual({ closed: 1, generation: 1 });
    expect(await (await hook({ action: "suspend", installation: { id: 5 } }, { event: "installation" })).json()).toEqual({ disabled: true });
    await enableOnly();
    expect(gateState()).toEqual({ closed: 0, generation: 2 });
    github.pullStates.set(`${GO_REPO.id}:7`, "closed");
    expect(await (await hook(pullRequest("synchronize", SHA_B, 7))).json()).toEqual({ ignored: "closed" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
  });

  // #525 회귀: 늦게 온 첫 닫힘이 이미 다시 열린 PR 의 run 을 취소하고 게이트를 닫아 두었다.
  const at = (n: number) => `2026-12-22T10:00:0${n}Z`;
  const event = (action: string, n: number, sha = SHA_A) => {
    const base = pullRequest(action, sha);
    const closed = action === "closed";
    return { ...base, pull_request: { ...base.pull_request, state: closed ? "closed" : "open", updated_at: at(n), closed_at: closed ? at(n) : null } };
  };
  const answers = (state: "open" | "closed", n: number, headSha = SHA_A) => {
    github.pullRequest = async () => ({ state, headSha, updatedAt: Date.parse(at(n)) });
  };
  const gate7 = () => db.query<{ closed: number }, [number]>("SELECT closed FROM pull_request_gate WHERE repo_id = ? AND pr = 7").get(GO_REPO.id)?.closed;
  const active7 = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE pr = 7 AND status IN ('queued', 'running')").get()!.n;
  const permutations = <T>(rest: T[]): T[][] => (rest.length === 0 ? [[]] : rest.flatMap((x, i) => permutations(rest.filter((_, j) => j !== i)).map((p) => [x, ...p])));

  const histories = [["opened", "closed", "reopened"], ["opened", "closed", "reopened", "closed"], ["opened", "closed", "reopened", "synchronize"], ["opened", "synchronize", "synchronize"], ["opened", "synchronize", "closed", "reopened"], ["opened", "labeled", "synchronize", "labeled"], ["opened", "closed", "reopened", "labeled"]];
  // synchronize 마다 head 가 바뀐다.
  const headAt = (history: string[], n: number) => [SHA_A, SHA_B, "c".repeat(40)][history.slice(0, n).filter((action) => action === "synchronize").length]!;
  const activeShas = () => db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE pr = 7 AND status IN ('queued', 'running')").all().map((run) => run.sha);
  test.each(histories.map((h) => [h.join(" > "), h] as const))("every arrival order of %s ends as GitHub does, whichever state answers one delivery and whenever it lands (#525)", async (_name, history) => {
    const last = history.length;
    const answerAt = (n: number) => answers(history[n - 1] === "closed" ? "closed" : "open", n, headAt(history, n));
    const open = history.at(-1) !== "closed";
    for (const order of permutations(history.map((action, i) => [action, i + 1] as const))) {
      for (const [, asked] of order.filter(([action]) => action !== "closed" && action !== "labeled")) {
        for (let state = 1; state <= last; state++) {
          for (const held of [false, true]) {
            const name = `${order.map(([a, n]) => a + n).join(" > ")}: state ${state} answers ${asked}${held ? " after the others" : ""}`;
            db.close();
            boot({ limits: { ...PUBLIC_LIMITS, accountActive: 20, repoActive: 20 } });
            await enableOnly();
            const wait = gate();
            let pending: Promise<Response> | undefined;
            for (const [action, n] of order) {
              answerAt(n === asked ? state : last);
              const delivery = event(action, n, headAt(history, n));
              if (n !== asked || !held) { expect((await hook(delivery)).status, name).toBe(200); continue; }
              const answer = github.pullRequest;
              github.pullRequest = async (...args) => { wait.enter(); await wait.released; return answer(...args); };
              pending = hook(delivery);
              await Promise.race([wait.entered, pending]);
            }
            wait.leave();
            if (pending) expect((await pending).status, name).toBe(200);
            expect([activeShas(), open ? gate7() : 0], name).toEqual([open ? [headAt(history, last)] : [], 0]);
          }
        }
      }
    }
  }, 120_000);

  test.each([["open", 1], ["closed", 3]] as const)("a reopened event newer than an outdated %s answer runs the event's own head (#525)", async (state, n) => {
    await enableOnly();
    await hook(event("closed", 3));
    answers(state, n);
    const reopened = event("reopened", 4);
    reopened.pull_request.head.sha = SHA_B;
    expect(await (await hook(reopened)).json()).toMatchObject({ created: true });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status = 'queued'").all()).toEqual([{ sha: SHA_B }]);
    expect(gate7()).toBe(0);
  });

  test("an outdated open answer neither drops a new push nor brings an old head back (#525)", async () => {
    await enableOnly();
    answers("open", 1);
    await hook(event("opened", 1));
    expect(await (await hook(event("synchronize", 5, SHA_B))).json()).toMatchObject({ created: true });
    expect(activeShas()).toEqual([SHA_B]);
    answers("open", 4);
    expect(await (await hook(event("synchronize", 4))).json()).toEqual({ ignored: "stale" });
    expect(activeShas()).toEqual([SHA_B]);
  });

  test("the newest open state and its head survive a restart and outrank an older answer (#525)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-pr-head-"));
    try {
      restartOn(dir);
      await enableOnly();
      await hook(event("closed", 3));
      expect(await (await hook(event("labeled", 6, SHA_B))).json()).toEqual({ ignored: "action" });
      restartOn(dir);
      answers("open", 1);
      expect(await (await hook(event("reopened", 4))).json()).toEqual({ ignored: "stale" });
      expect(await (await hook(event("synchronize", 5, SHA_B))).json()).toMatchObject({ created: true });
      expect([activeShas(), gate7()]).toEqual([[SHA_B], 0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an outdated open answer neither undoes nor hides a real close (#525)", async () => {
    await enableOnly();
    answers("open", 1);
    await hook(event("opened", 1));
    const wait = github.deferResolve(SHA_A);
    const inFlight = hook(event("synchronize", 1));
    await wait.entered;
    expect(await (await hook(event("closed", 5))).json()).toEqual({ cancelled: true });
    wait.release();
    expect(await (await inFlight).json()).toEqual({ ignored: "closed" });
    for (const action of ["synchronize", "reopened"]) expect(await (await hook(event(action, 3))).json(), action).toEqual({ ignored: "closed" });
    expect([active7(), gate7()]).toEqual([0, 1]);
  });

  test("an open state that only GitHub's answer reported also outranks an earlier close, even if the reopened event never arrives (#525)", async () => {
    await enableOnly();
    answers("open", 4);
    expect(await (await hook(event("opened", 1))).json()).toMatchObject({ created: true });
    expect(await (await hook(event("closed", 3))).json()).toEqual({ ignored: "reopened" });
    expect([active7(), gate7()]).toEqual([1, 0]);
    expect(await (await hook(event("closed", 5))).json()).toEqual({ cancelled: true });
    expect([active7(), gate7()]).toEqual([0, 1]);
  });

  test("a close in the same second as an open state, or without a time, is applied at once without asking GitHub (#525)", async () => {
    for (const closed of [event("closed", 2), pullRequest("closed", SHA_A)]) {
      db.close();
      boot();
      await enableOnly();
      answers("open", 2);
      await hook(event("reopened", 2));
      expect(active7()).toBe(1);
      github.pullRequest = () => { throw new Error("asked GitHub"); };
      expect(await (await hook(closed)).json()).toEqual({ cancelled: true });
      expect([active7(), gate7()]).toEqual([0, 1]);
      // 놓친 열림은 다음 이벤트가 되살린다.
      answers("open", 4);
      if (closed.pull_request && "closed_at" in closed.pull_request) expect(await (await hook(event("synchronize", 4))).json()).toMatchObject({ created: true });
    }
  });

  test("a database from before pull request times keeps its gates (#525)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-pr-times-"));
    try {
      restartOn(dir);
      await enableOnly();
      await hook(pullRequest("closed", SHA_A));
      for (const name of ["opened_at", "opened_sha", "closed_at"]) db.run(`ALTER TABLE pull_request_gate DROP COLUMN ${name}`);
      for (let i = 0; i < 2; i++) restartOn(dir);
      expect(gate7()).toBe(1);
      answers("open", 3);
      expect(await (await hook(event("reopened", 3))).json()).toMatchObject({ created: true });
      expect(await (await hook(event("closed", 2))).json()).toEqual({ ignored: "reopened" });
      expect([active7(), gate7()]).toEqual([1, 0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #471 회귀: 저장소가 꺼진 동안 온 닫힘도 게이트에 기록되어, 다시 켠 뒤 늦게 끝나는 전송이 닫힌 PR 의 run 을 만들지 못한다.
  test("a PR close delivered while the repository is disabled prevents an in-flight synchronize from queueing a run", async () => {
    await enableOnly();
    const gateState = () =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7);
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const pull = github.deferPullHead(SHA_A);
    const inFlight = hook(pullRequest("synchronize", SHA_A, 7));
    await pull.entered;
    expect(await (await hook({ action: "suspend", installation: { id: GO_REPO.installationId } }, { event: "installation" })).json()).toEqual({ disabled: true });
    expect(await (await hook(pullRequest("closed", SHA_A, 7), { delivery: "close-while-disabled" })).json()).toEqual({ cancelled: true });
    expect(gateState()).toEqual({ closed: 1, generation: 2 });
    await enableOnly();
    expect(gateState()).toEqual({ closed: 0, generation: 3 });
    pull.release();
    expect(await (await inFlight).json()).toEqual({ ignored: "closed" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
  });

  test("a pull request that is closed on GitHub is not queued even when the gate is open", async () => {
    await enableOnly();
    const first = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    github.pullStates.set(`${GO_REPO.id}:7`, "closed");
    expect(await (await hook(pullRequest("synchronize", SHA_B, 7))).json()).toEqual({ ignored: "closed" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 1 });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs").all()).toEqual([{ sha: SHA_A }]);
    await app.settle();
    expect((await claim()).job).toMatchObject({ id: first.runId, sha: SHA_A });
  });

  test("late opened, synchronize and ready_for_review deliveries after a close are ignored", async () => {
    await enableOnly();
    await hook(pullRequest("closed", SHA_A));
    for (const action of ["opened", "synchronize", "ready_for_review"]) {
      expect(await (await hook(pullRequest(action, SHA_B))).json()).toEqual({ ignored: "closed" });
    }
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
  });

  test("an in-flight delivery from before a close cannot revive after a reopen", async () => {
    await enableOnly();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blocked = false;
    github.resolveHook = async () => {
      if (blocked) return;
      blocked = true;
      reached.resolve();
      await release.promise;
    };
    const old = hook(pullRequest("opened", SHA_A));
    await reached.promise;
    await hook(pullRequest("closed", SHA_A));
    const reopened = (await (await hook(pullRequest("reopened", SHA_A))).json()) as { runId: string; created: boolean };
    expect(reopened.created).toBe(true);
    release.resolve();
    expect(await (await old).json()).toEqual({ ignored: "stale" });
    await app.settle();
    expect((await claim()).job).toMatchObject({ id: reopened.runId, sha: SHA_A });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 1 });
  });

  test("a push onto a head already queued for another PR still cancels this PR's old head", async () => {
    await enableOnly();
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    const a = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    const other = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };

    const b = (await (await hook(pullRequest("synchronize", SHA_B, 7))).json()) as { runId: string; created: boolean };
    expect(b).toMatchObject({ runId: other.runId, created: false });
    expect(status(a.runId)).toBe("cancelled");
    expect(status(other.runId)).toBe("queued");
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ? AND status IN ('queued', 'running')").get(SHA_B)).toEqual({ n: 1 });
    const job = (await claim()).job!;
    expect(job).toMatchObject({ id: other.runId, sha: SHA_B });
  });

  test("a running old head is cancelled when this PR moves onto another PR's queued head", async () => {
    await enableOnly();
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    const a = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    const running = (await claim()).job!;
    expect(running.id).toBe(a.runId);
    const other = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };

    const b = (await (await hook(pullRequest("synchronize", SHA_B, 7))).json()) as { runId: string };
    expect(b.runId).toBe(other.runId);
    expect(status(a.runId)).toBe("cancelled");
    expect(status(other.runId)).toBe("queued");
    expect((await req("/internal/heartbeat", { json: { id: a.runId, lease: running.lease } })).status).toBe(409);
    expect((await claim()).job!.id).toBe(other.runId);
  });

  test("closing one PR keeps a shared head run until the other PR no longer needs it", async () => {
    await enableOnly();
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    const first = (await (await hook(pullRequest("opened", SHA_B, 7))).json()) as { runId: string };
    const second = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };
    expect(second.runId).toBe(first.runId);

    await hook(pullRequest("closed", SHA_B, 8));
    expect(status(first.runId)).toBe("queued");
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ? AND status IN ('queued', 'running')").get(SHA_B)).toEqual({ n: 1 });
    await hook(pullRequest("closed", SHA_B, 7));
    expect(status(first.runId)).toBe("cancelled");
  });

  test("closing the PR that created a shared head keeps it for the other PR", async () => {
    await enableOnly();
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    const first = (await (await hook(pullRequest("opened", SHA_C, 7))).json()) as { runId: string };
    const second = (await (await hook(pullRequest("opened", SHA_C, 8))).json()) as { runId: string };
    expect(second.runId).toBe(first.runId);
    expect((await claim()).job!.id).toBe(first.runId);

    await hook(pullRequest("closed", SHA_C, 7));
    expect(status(first.runId)).toBe("running");
    await hook(pullRequest("closed", SHA_C, 8));
    expect(status(first.runId)).toBe("cancelled");
  });

  test("closing one sharer closes its gate while the shared run stays, and reopening reattaches to it", async () => {
    await enableOnly();
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    const gate = (pr: number) =>
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, pr);
    const first = (await (await hook(pullRequest("opened", SHA_B, 7))).json()) as { runId: string };
    const second = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };
    expect(second.runId).toBe(first.runId);

    await hook(pullRequest("closed", SHA_B, 7));
    expect(gate(7)).toEqual({ closed: 1, generation: 2 });
    expect(status(first.runId)).toBe("queued");
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM runs WHERE id = ?").get(first.runId)).toEqual({ pr: 8 });
    expect(await (await hook(pullRequest("synchronize", SHA_B, 7))).json()).toEqual({ ignored: "closed" });

    const reopened = (await (await hook(pullRequest("reopened", SHA_B, 7))).json()) as { runId: string; created: boolean };
    expect(reopened).toEqual({ runId: first.runId, created: false });
    expect(gate(7)).toEqual({ closed: 0, generation: 3 });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ?").all(first.runId)).toEqual([{ pr: 7 }]);

    await hook(pullRequest("closed", SHA_B, 8));
    expect(gate(8)).toEqual({ closed: 1, generation: 2 });
    expect(status(first.runId)).toBe("queued");
    await hook(pullRequest("closed", SHA_B, 7));
    expect(status(first.runId)).toBe("cancelled");
  });

  test("a closed PR cannot attach to another PR's queued head run", async () => {
    await enableOnly();
    const other = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };
    await hook(pullRequest("closed", SHA_A, 7));
    expect(await (await hook(pullRequest("synchronize", SHA_B, 7))).json()).toEqual({ ignored: "closed" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM runs WHERE id = ?").get(other.runId)).toEqual({ pr: 8 });
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(other.runId)).toEqual({ n: 0 });
    expect(db.query<{ closed: number }, [number]>("SELECT closed FROM pull_request_gate WHERE repo_id = ? AND pr = 7").get(GO_REPO.id)).toEqual({ closed: 1 });
    expect((await claim()).job).toMatchObject({ id: other.runId, sha: SHA_B });
  });

  test("cancelling a shared head run clears its run_prs rows", async () => {
    await enableOnly();
    const first = (await (await hook(pullRequest("opened", SHA_B, 7))).json()) as { runId: string };
    const second = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };
    expect(second.runId).toBe(first.runId);
    const shared = () => db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(first.runId)!.n;
    expect(shared()).toBe(1);
    await hook({ action: "suspend", installation: { id: 5 } }, { event: "installation" });
    expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(first.runId)).toEqual({ status: "cancelled" });
    expect(shared()).toBe(0);
  });

  test("a settled shared head run clears run_prs and a later run on the same head still dedups", async () => {
    await enableOnly();
    const first = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    const shared = (await (await hook(pullRequest("opened", SHA_A, 8))).json()) as { runId: string };
    expect(shared.runId).toBe(first.runId);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(first.runId)).toEqual({ n: 1 });
    const job = (await claim()).job!;
    expect((await req("/internal/complete", { json: { id: job.id, lease: job.lease, status: "passed", log: "ok" } })).status).toBe(200);
    expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(first.runId)).toEqual({ status: "passed" });
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(first.runId)).toEqual({ n: 0 });

    const next = (await (await hook(pullRequest("opened", SHA_A, 9))).json()) as { runId: string; created: boolean };
    expect(next).toMatchObject({ created: true });
    expect(next.runId).not.toBe(first.runId);
    const joined = (await (await hook(pullRequest("opened", SHA_A, 10))).json()) as { runId: string; created: boolean };
    expect(joined).toMatchObject({ runId: next.runId, created: false });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ?").all(next.runId)).toEqual([{ pr: 10 }]);
  });

  test("a stale head SHA is not queued", async () => {
    await enableOnly();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_B);
    expect(await (await hook(pullRequest("opened", SHA_A))).json()).toEqual({ ignored: "stale" });
  });

  test("an out-of-order lookup cannot cancel the newer queued head", async () => {
    await enableOnly();
    const old = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A), { delivery: "delivery-old-head" });
    await old.entered;
    const next = (await (await hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-new-head" })).json()) as { runId: string; created: boolean };
    expect(next.created).toBe(true);
    old.release();
    const stale = await pending;
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ ignored: "stale" });
    await app.settle();
    expect(db.query("SELECT status, sha FROM runs WHERE id = ?").get(next.runId)).toEqual({ status: "queued", sha: SHA_B });
    expect(db.query("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
    expect((await claim()).job).toMatchObject({ id: next.runId, sha: SHA_B });
  });

  test("a superseded revision delivery neither joins a shared head run nor bypasses its closed gate", async () => {
    await enableOnly();
    const shared = (await (await hook(pullRequest("opened", SHA_B, 8))).json()) as { runId: string };
    const old = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A, 7), { delivery: "delivery-superseded-head" });
    await old.entered;
    const attached = (await (await hook(pullRequest("synchronize", SHA_B, 7))).json()) as { runId: string; created: boolean };
    expect(attached).toEqual({ runId: shared.runId, created: false });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ?").all(shared.runId)).toEqual([{ pr: 7 }]);

    old.release();
    expect(await (await pending).json()).toEqual({ ignored: "stale" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
    expect(db.query("SELECT sha, pr, status FROM runs WHERE id = ?").get(shared.runId)).toEqual({ sha: SHA_B, pr: 8, status: "queued" });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ?").all(shared.runId)).toEqual([{ pr: 7 }]);

    await hook(pullRequest("closed", SHA_B, 7));
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(shared.runId)).toEqual({ status: "queued" });
    expect(db.query("SELECT pr FROM runs WHERE id = ?").get(shared.runId)).toEqual({ pr: 8 });
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(shared.runId)).toEqual({ n: 0 });
    expect(await (await hook(pullRequest("synchronize", SHA_B, 7))).json()).toEqual({ ignored: "closed" });
    expect(db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ?").all(shared.runId)).toEqual([]);
  });

  test("the newer head wins when an older lookup resolves first", async () => {
    await enableOnly();
    const a = github.deferResolve(SHA_A);
    const b = github.deferResolve(SHA_B);
    const pendingA = hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-race-a" });
    await a.entered;
    const pendingB = hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-race-b" });
    await b.entered;
    a.release();
    const resA = await pendingA;
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as { runId: string; created: boolean };
    expect(bodyA.created).toBe(true);
    b.release();
    const resB = (await (await pendingB).json()) as { runId: string; created: boolean };
    expect(resB.created).toBe(true);
    await app.settle();
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(bodyA.runId)).toEqual({ status: "cancelled" });
    expect(db.query("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
  });

  async function expectOlderSurvivesNewerFailure(action: string, newerSha: string, mode: "fail" | "unavailable") {
    await enableOnly();
    const olderGate = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A), { delivery: `delivery-older-${mode}-${newerSha[0]}` });
    await olderGate.entered;
    if (mode === "fail") github.failResolve = true;
    else github.unavailable = true;
    const newer = await hook(pullRequest(action, newerSha), { delivery: `delivery-newer-${mode}-${newerSha[0]}` });
    if (mode === "fail") expect(newer.status).toBe(502);
    else {
      expect(newer.status).toBe(200);
      expect(await newer.json()).toEqual({ ignored: "unavailable" });
    }
    github.failResolve = false;
    github.unavailable = false;
    olderGate.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    await app.settle();
    expect(db.query("SELECT id, sha, status FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([
      { id: body.runId, sha: SHA_A, status: "queued" },
    ]);
  }

  test("a failing newer delivery for the same head does not invalidate an in-flight older delivery", async () => {
    await expectOlderSurvivesNewerFailure("ready_for_review", SHA_A, "fail");
  });

  test("a failing newer delivery for a new head does not invalidate an in-flight older delivery", async () => {
    await expectOlderSurvivesNewerFailure("synchronize", SHA_B, "fail");
  });

  test("an unavailable newer delivery does not invalidate an in-flight older delivery", async () => {
    await expectOlderSurvivesNewerFailure("ready_for_review", SHA_A, "unavailable");
  });

  test("returning to a prior head queues it again and cancels the newer run", async () => {
    await enableOnly();
    const a1 = (await (await hook(pullRequest("opened", SHA_A), { delivery: "delivery-return-1" })).json()) as { runId: string };
    const b = (await (await hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-return-2" })).json()) as { runId: string };
    const a2 = (await (await hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-return-3" })).json()) as { runId: string; created: boolean };
    expect(a2.created).toBe(true);
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    expect(status(a1.runId)).toBe("cancelled");
    expect(status(b.runId)).toBe("cancelled");
    expect(status(a2.runId)).toBe("queued");
    await app.settle();
    expect(db.query("SELECT id, sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ id: a2.runId, sha: SHA_A }]);
  });

  test("an obsolete head resolving before a held newer head is stale and the newer head still queues", async () => {
    await enableOnly();
    const newerGate = github.deferResolve(SHA_B);
    const olderGate = github.deferResolve(SHA_A);
    const newer = hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-newer-head-first", pullHead: SHA_B });
    await newerGate.entered;
    const older = hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-older-head-second", pullHead: SHA_B });
    await olderGate.entered;
    olderGate.release();
    const olderBody = await (await older).json();
    const activeAfterOlder = db.query<{ sha: string; status: string }, []>("SELECT sha, status FROM runs WHERE status IN ('queued', 'running')").all();
    newerGate.release();
    const newerBody = (await (await newer).json()) as { runId: string; created: boolean };
    expect({ older: olderBody, newer: newerBody, activeAfterOlder }).toEqual({
      older: { ignored: "stale" },
      newer: { runId: expect.any(String), created: true },
      activeAfterOlder: [],
    });
    const body = newerBody;
    await app.settle();
    expect(db.query("SELECT id, sha, status FROM runs").all()).toEqual([{ id: body.runId, sha: SHA_B, status: "queued" }]);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ?").get(SHA_A)).toEqual({ n: 0 });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect((await claim()).job).toMatchObject({ id: body.runId, sha: SHA_B });
  });

  test("a held newer head queued before an older lookup resolves wins over the obsolete head", async () => {
    await enableOnly();
    const newerGate = github.deferResolve(SHA_B);
    const olderGate = github.deferResolve(SHA_A);
    const newer = hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-newer-resolves-first", pullHead: SHA_B });
    await newerGate.entered;
    const older = hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-older-resolves-later", pullHead: SHA_B });
    await olderGate.entered;
    newerGate.release();
    const body = (await (await newer).json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    olderGate.release();
    expect(await (await older).json()).toEqual({ ignored: "stale" });
    await app.settle();
    expect(db.query("SELECT id, sha, status FROM runs").all()).toEqual([{ id: body.runId, sha: SHA_B, status: "queued" }]);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ?").get(SHA_A)).toEqual({ n: 0 });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect((await claim()).job).toMatchObject({ id: body.runId, sha: SHA_B });
  });

  test("a redelivered old head after the current head queued is stale and keeps the newer run", async () => {
    await enableOnly();
    const b = (await (await hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-current-head", pullHead: SHA_B })).json()) as { runId: string; created: boolean };
    expect(b.created).toBe(true);
    const old = await hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-old-redelivery", pullHead: SHA_B });
    expect(await old.json()).toEqual({ ignored: "stale" });
    expect(db.query("SELECT status, sha FROM runs WHERE id = ?").get(b.runId)).toEqual({ status: "queued", sha: SHA_B });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect((await claim()).job).toMatchObject({ id: b.runId, sha: SHA_B });
  });

  test("an old head event still queues when the pull request returns to that head", async () => {
    await enableOnly();
    const a1 = (await (await hook(pullRequest("opened", SHA_A), { delivery: "delivery-return-pinned-1", pullHead: SHA_A })).json()) as { runId: string };
    const b = (await (await hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-return-pinned-2", pullHead: SHA_B })).json()) as { runId: string; created: boolean };
    expect(b.created).toBe(true);
    const a2 = (await (await hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-return-pinned-3", pullHead: SHA_A })).json()) as { runId: string; created: boolean };
    expect(a2.created).toBe(true);
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    expect(status(a1.runId)).toBe("cancelled");
    expect(status(b.runId)).toBe("cancelled");
    expect(status(a2.runId)).toBe("queued");
    await app.settle();
    expect(db.query("SELECT id, sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ id: a2.runId, sha: SHA_A }]);
    expect((await claim()).job).toMatchObject({ id: a2.runId, sha: SHA_A });
  });

  test("a delayed pull-head response from an obsolete head cannot replace the newer queued head", async () => {
    await enableOnly();
    const stale = github.deferPullHead(SHA_A);
    const old = hook(pullRequest("synchronize", SHA_A), { delivery: "delivery-stale-head-read", pullHead: SHA_A });
    await stale.entered;
    const next = (await (await hook(pullRequest("synchronize", SHA_B), { delivery: "delivery-newer-head-read", pullHead: SHA_B })).json()) as { runId: string; created: boolean };
    expect(next.created).toBe(true);
    stale.release();
    expect(await (await old).json()).toEqual({ ignored: "stale" });
    await app.settle();
    expect(db.query("SELECT id, sha, status FROM runs").all()).toEqual([{ id: next.runId, sha: SHA_B, status: "queued" }]);
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect((await claim()).job).toMatchObject({ id: next.runId, sha: SHA_B });
  });

  test("a GitHub outage returns 502 and allows redelivery of the same delivery id", async () => {
    await enableOnly();
    const delivery = "delivery-retry";
    github.failResolve = true;
    expect((await hook(pullRequest("opened", SHA_A), { delivery })).status).toBe(502);
    github.failResolve = false;
    const retry = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(retry.status).toBe(200);
    const body = (await retry.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    await app.settle();
    expect(db.query("SELECT sha, status FROM runs").all()).toEqual([{ sha: SHA_A, status: "queued" }]);
  });

  test("a PR head commit GitHub cannot resolve is ignored without redelivery, not treated as an outage", async () => {
    await enableOnly();
    for (const status of [422, 409] as const) {
      github.missingRef = status;
      const delivery = `delivery-missing-ref-${status}`;
      const res = await hook(pullRequest("opened", SHA_A), { delivery });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ignored: "stale" });
      expect(await (await hook(pullRequest("opened", SHA_A), { delivery })).json()).toEqual({ duplicate: true });
    }
    github.missingRef = null;
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test.each([403, 429, 500, 503])("a GitHub %d during resolve stays a retryable 502", async (status) => {
    await enableOnly();
    github.resolveError = new GitHubError(`GitHub responded ${status}`, status);
    const delivery = `delivery-outage-${status}`;
    expect((await hook(pullRequest("opened", SHA_A), { delivery })).status).toBe(502);
    github.resolveError = null;
    const retry = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { runId: string }).runId).toBeString();
  });

  const runCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n;

  function restartFromSnapshot(snapshot: Database) {
    db.close();
    db = snapshot;
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
  }

  test("an incomplete delivery interrupted before enqueue is recovered after restart", async () => {
    await enableOnly();
    const reached = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<void>();
    github.held = { sha: SHA_A, reached: () => reached.resolve(), wait: wait.promise };
    const delivery = "delivery-crash-before-enqueue";
    const abandoned = hook(pullRequest("opened", SHA_A), { delivery }).catch(() => null);
    await reached.promise;
    const snapshot = Database.deserialize(db.serialize(), { strict: true });
    github.held = null;
    restartFromSnapshot(snapshot);
    clock += 600_000;
    app.tick();
    const retry = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(retry.status).toBe(200);
    const body = (await retry.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    await app.settle();
    expect(runCount()).toBe(1);
    expect(await (await hook(pullRequest("opened", SHA_A), { delivery })).json()).toEqual({ duplicate: true });
    expect(runCount()).toBe(1);
    void abandoned;
  });

  test("a delivery completed before restart stays idempotent and an incomplete one does not duplicate its run", async () => {
    await enableOnly();
    const delivery = "delivery-complete-restart";
    const first = (await (await hook(pullRequest("opened", SHA_A), { delivery })).json()) as { runId: string; created: boolean };
    expect(first.created).toBe(true);
    await app.settle();
    expect(runCount()).toBe(1);
    const snapshot = Database.deserialize(db.serialize(), { strict: true });
    restartFromSnapshot(snapshot);
    app.tick();
    const replay = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ duplicate: true });
    await app.settle();
    expect(runCount()).toBe(1);

    // Crash after enqueue but before completion: the run and its delivery mapping exist, only the claim survives.
    const incomplete = "delivery-crash-after-enqueue";
    const queued = (await (await hook(pullRequest("opened", SHA_B), { delivery: incomplete })).json()) as { runId: string };
    await app.settle();
    expect(runCount()).toBe(2);
    db.query("DELETE FROM deliveries WHERE id = ?").run(incomplete);
    db.query("INSERT INTO delivery_claims(id, claimed_at) VALUES (?, ?)").run(incomplete, clock);
    const afterCrash = Database.deserialize(db.serialize(), { strict: true });
    restartFromSnapshot(afterCrash);
    app.tick();
    // Recovery linked the claim to its run, so redelivery is a duplicate instead of a second run.
    const replayed = await hook(pullRequest("opened", SHA_B), { delivery: incomplete });
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual({ duplicate: true });
    await app.settle();
    expect(runCount()).toBe(2);
    expect(db.query<{ run_id: string }, [string]>("SELECT run_id FROM delivery_runs WHERE delivery_id = ?").get(incomplete)).toEqual({ run_id: queued.runId });
  });

  // #135 회귀: 닫힘 전달이 적용된 직후(완료 기록 전에) 크래시가 나도, 재시작 뒤 그 닫힘 전달의 재전송이
  // 다시 열린 PR 의 run 을 취소하거나 게이트를 닫아서는 안 된다.
  test("a crash after a close delivery is applied cannot let its redelivery close a reopened PR", async () => {
    await enableOnly();
    const closedDelivery = "delivery-close-replay-closed";
    const opened = (await (await hook(pullRequest("opened", SHA_A, 7), { delivery: "delivery-close-replay-opened" })).json()) as { runId: string };
    expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(opened.runId)).toEqual({ status: "queued" });

    // 닫힘 side effect 가 적용되고 completeDelivery 전에 크래시가 난 상태를 만든다.
    db.query("INSERT INTO delivery_claims(id, claimed_at) VALUES (?, ?)").run(closedDelivery, clock);
    new Store(db, config, () => clock).cancelPr(GO_REPO.id, 7, closedDelivery);
    restartFromSnapshot(Database.deserialize(db.serialize(), { strict: true }));
    app.tick();

    const reopened = (await (await hook(pullRequest("reopened", SHA_B, 7), { delivery: "delivery-close-replay-reopened" })).json()) as { runId: string; created: boolean };
    expect(reopened.created).toBe(true);
    await app.settle();

    const replay = await hook(pullRequest("closed", SHA_B, 7), { delivery: closedDelivery });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ duplicate: true });
    const status = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!.status;
    expect(status(opened.runId)).toBe("cancelled");
    expect(status(reopened.runId)).toBe("queued");
    expect(
      db.query<{ closed: number; generation: number }, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?").get(GO_REPO.id, 7),
    ).toEqual({ closed: 0, generation: 3 });
    await app.settle();
  });

  // B1 regression: a crash after enqueue leaves a persisted delivery claim whose run may finish before GitHub redelivers.
  test("a delivery recovered after a crash after enqueue stays idempotent once its run finishes", async () => {
    await enableOnly();
    const delivery = "delivery-crash-after-enqueue-finished";
    const first = (await (await hook(pullRequest("opened", SHA_A), { delivery })).json()) as { runId: string; created: boolean };
    expect(first.created).toBe(true);
    await app.settle();
    // Crash after enqueue committed the run but before completeDelivery ran.
    db.query("DELETE FROM deliveries WHERE id = ?").run(delivery);
    db.query("INSERT INTO delivery_claims(id, claimed_at) VALUES (?, ?)").run(delivery, clock);
    restartFromSnapshot(Database.deserialize(db.serialize(), { strict: true }));
    app.tick();
    // The original run finishes before GitHub redelivers.
    const job = (await claim()).job!;
    expect(job.id).toBe(first.runId);
    const done = await req("/internal/complete", { json: { id: job.id, lease: job.lease, status: "passed", log: "ok" } });
    expect(done.status).toBe(200);
    await app.settle();
    expect(runCount()).toBe(1);
    const replay = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ duplicate: true });
    await app.settle();
    expect(runCount()).toBe(1);
    expect(db.query<{ status: string }, []>("SELECT status FROM runs").all()).toEqual([{ status: "passed" }]);
  });

  test("concurrent redelivery while the first is in flight is retried later without double-processing", async () => {
    await enableOnly();
    github.resolveCalls = 0;
    const reached = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<void>();
    github.held = { sha: SHA_A, reached: () => reached.resolve(), wait: wait.promise };
    const delivery = "delivery-concurrent";
    const first = hook(pullRequest("opened", SHA_A), { delivery });
    await reached.promise;
    app.tick();
    const concurrent = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(concurrent.status).toBe(503);
    expect(await concurrent.json()).not.toEqual({ duplicate: true });
    expect(github.resolveCalls).toBe(1);
    wait.resolve();
    const done = await first;
    expect(done.status).toBe(200);
    expect(await done.json()).toHaveProperty("runId");
    await app.settle();
    expect(runCount()).toBe(1);
    const replay = await hook(pullRequest("opened", SHA_A), { delivery });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ duplicate: true });
    await app.settle();
    expect(runCount()).toBe(1);
  });

  test("per-repository quota stops webhook floods, and the refused commit's check says why once", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, repoActive: 1 } });
    await enableOnly();
    await hook(pullRequest("opened", SHA_A, 1));
    expect(await (await hook(pullRequest("opened", SHA_B, 2))).json()).toEqual({ ignored: "quota" });
    expect(await (await hook(pullRequest("reopened", SHA_B, 2))).json()).toEqual({ ignored: "quota" });
    await app.settle();
    expect(github.checks.filter((c) => c.sha === SHA_B)).toHaveLength(1);
    expect(github.notes.get(SHA_B)!.title).toBe("Not queued: too many runs are waiting / 대기 중인 실행이 많아 넣지 않음");
    expect(github.notes.get(SHA_B)!.summary).toContain("close and reopen the pull request");
    // The way back the check names works once there is room.
    db.run("UPDATE runs SET status = 'passed' WHERE sha = ?", [SHA_A]);
    expect(await (await hook(pullRequest("reopened", SHA_B, 2))).json()).toMatchObject({ created: true });
  });

  test("pull requests past the account's concurrency wait in line, their checks say how many are ahead, and a new commit takes the old one's place", async () => {
    boot({ limits: PUBLIC_LIMITS });
    await enableOnly();
    const shas = [SHA_A, SHA_B, SHA_C, "d".repeat(40), "e".repeat(40)];
    for (const [i, sha] of shas.entries()) {
      clock += 1000;
      expect(await (await hook(pullRequest("opened", sha, i + 1))).json()).toMatchObject({ created: true });
    }
    await app.settle();
    const title = (sha: string) => github.notes.get(sha)?.title;
    expect(title(SHA_A)).toBeUndefined();
    expect(title(SHA_B)).toBe("Waiting in line: 1 of your runs is ahead / 대기 중: 앞에 1개");
    expect(title(shas[4]!)).toBe("Waiting in line: 4 of your runs are ahead / 대기 중: 앞에 4개");
    expect(github.notes.get(SHA_B)!.summary).toContain("runs 1 at a time");
    clock += 1000;
    const next = "f".repeat(40);
    expect(await (await hook({ ...pullRequest("synchronize", next, 2), before: SHA_B })).json()).toMatchObject({ created: true });
    expect(db.query("SELECT sha FROM runs WHERE pr = 2 AND status = 'queued'").all()).toEqual([{ sha: next }]);
  });
});

describe("account identity", () => {
  test("another GitHub account that verifies the same email gets its own account, and the first keeps its data", async () => {
    const first = await enabledSession();
    await startRun(first);
    await createToken(first);
    github.logins.set("code-same", { email: "jimin@example.com", token: "tok-same", repos: [], githubId: 2000 });
    const second = await session("code-same");
    const read = async (path: string, s: { cookie: string }) => (await req(path, { cookie: s.cookie })).json();
    expect(await read("/api/runs", second)).toEqual({ runs: [] });
    expect(await read("/api/tokens", second)).toEqual({ tokens: [] });
    expect((await read("/api/runs", first) as { runs: unknown[] }).runs).toHaveLength(1);
    expect((await read("/api/tokens", first) as { tokens: unknown[] }).tokens).toHaveLength(1);
    expect(await read("/api/me", second)).toMatchObject({ loggedIn: true, email: "jimin@example.com" });
    expect(await read("/api/me", first)).not.toHaveProperty("email");
    github.logins.get("code-jimin")!.email = "renamed@example.com";
    const again = await session();
    expect((await read("/api/runs", again) as { runs: unknown[] }).runs).toHaveLength(1);
    expect(await read("/api/me", first)).toMatchObject({ loggedIn: true, email: "renamed@example.com" });
  });

  test("two sign-ins of one new GitHub account at the same moment make one account", async () => {
    github.logins.set("code-renamed", { ...github.logins.get("code-jimin")!, email: "renamed@example.com", githubId: 1000 });
    await Promise.all([session(), session("code-renamed")]);
    expect(db.query("SELECT github_id FROM users").all()).toEqual([{ github_id: 1000 }]);
    expect(db.query("SELECT COUNT(*) n FROM sessions").get()).toEqual({ n: 2 });
  });
});

describe("account deletion", () => {
  test("removes the email, sessions and enablement and cancels active runs", async () => {
    const s = await enabledSession();
    await startRun(s);
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    const other = await login();
    expect(db.query("SELECT COUNT(*) n FROM users").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) n FROM sessions").get()).toEqual({ n: 2 });
    const res = await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: false });
    expect(github.revoked.sort()).toEqual(["tok-jimin", "tok-jimin-2"]);
    expect(db.query("SELECT COUNT(*) n FROM users").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) n FROM sessions").get()).toEqual({ n: 0 });
    expect(await (await req("/api/me", { cookie: other.cookie })).json()).toMatchObject({ loggedIn: false });
    expect(db.query("SELECT enabled, enabled_by FROM repos").get()).toEqual({ enabled: 0, enabled_by: null });
    expect(db.query("SELECT status, user_id FROM runs").get()).toEqual({ status: "cancelled", user_id: null });
    expect((await req("/api/me", { cookie: s.cookie })).status).toBe(200);
    expect(((await (await req("/api/me", { cookie: s.cookie })).json()) as { loggedIn: boolean }).loggedIn).toBe(false);
    expect(JSON.stringify(db.query("SELECT * FROM runs").all())).not.toContain("example.com");
  });

  test("a failed revocation during account deletion is stored encrypted and retried", async () => {
    const s = await session();
    github.logins.get("code-jimin")!.token = "tok-jimin-2";
    await login();
    github.failRevoke = true;
    const res = await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await req("/api/me", { cookie: s.cookie })).json()).toMatchObject({ loggedIn: false });
    const body = (await res.json()) as { ok: boolean; revocation?: string; message?: string };
    expect(body.ok).toBe(true);
    expect(body.revocation).toBe("pending");
    expect(body.message).toContain("https://github.com/settings/applications");
    expect(db.query("SELECT COUNT(*) n FROM users").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) n FROM sessions").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 2 });
    expect(github.revoked).toEqual([]);
    const stored = Buffer.from(db.serialize()).toString("latin1");
    const logged = logs.join("\n");
    for (const token of ["tok-jimin", "tok-jimin-2"]) {
      expect(stored).not.toContain(token);
      expect(logged).not.toContain(token);
    }
    github.failRevoke = false;
    clock += PENDING_REVOKE_RETRY_BASE_MS;
    app.tick();
    await app.settle();
    expect(db.query("SELECT COUNT(*) n FROM pending_revocations").get()).toEqual({ n: 0 });
    expect(github.revoked.sort()).toEqual(["tok-jimin", "tok-jimin-2"]);
    expect(logs.join("\n")).not.toContain("tok-jimin");
  });

  test("an in-flight run is refused with 401 when the account is deleted during resolve", async () => {
    const s = await enabledSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const resolveGate = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await resolveGate.entered;
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    resolveGate.release();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in required" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(logs.some((line) => line.includes("unhandled error") || line.includes("FOREIGN KEY constraint failed"))).toBe(false);
  });

  // #311 회귀: 웹훅이 GitHub 응답을 기다리는 동안 계정이 삭제되고 다른 계정이 저장소를 다시 켜도,
  // 오래된 enabled_by 스냅샷 대신 현재 소유자로 실행을 만들고 FK 502를 내지 않는다.
  test("an in-flight PR webhook uses the current owner after the account is deleted and another re-enables", async () => {
    const s = await enabledSession();
    github.logins.get("code-other")!.repos = [GO_REPO];
    // 삭제 전에 다른 계정을 만들어 id 1 재사용을 막는다. 그래야 옛 enabled_by 스냅샷이 FK 오류를 낸다.
    const other = await session("code-other");
    const waiting = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A), { delivery: "delivery-delete-reenable" });
    await waiting.entered;
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    expect((await req("/api/repos", { cookie: other.cookie, csrf: other.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    await app.settle();
    const otherId = db.query<{ id: number }, []>("SELECT id FROM users WHERE email = 'other@example.com'").get()!.id;
    expect(db.query("SELECT user_id, status FROM runs WHERE id = ?").get(body.runId)).toEqual({ user_id: otherId, status: "queued" });
    expect(logs.some((line) => line.includes("failed") || line.includes("FOREIGN KEY constraint failed"))).toBe(false);
  });

  test("an in-flight PR webhook is attributed to the account that re-enabled the repository during resolve", async () => {
    await enabledSession();
    github.logins.get("code-other")!.repos = [GO_REPO];
    const waiting = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A), { delivery: "delivery-reenable" });
    await waiting.entered;
    const other = await session("code-other");
    expect((await req("/api/repos", { cookie: other.cookie, csrf: other.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    await app.settle();
    const otherId = db.query<{ id: number }, []>("SELECT id FROM users WHERE email = 'other@example.com'").get()!.id;
    expect(db.query("SELECT user_id FROM runs WHERE id = ?").get(body.runId)).toEqual({ user_id: otherId });
  });

  test("an in-flight enable is refused with 401 when the account is deleted during resolve", async () => {
    const s = await session();
    const waiting = github.deferResolve(GO_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await waiting.entered;
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in required" });
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
    expect(logs.some((line) => line.includes("unhandled error") || line.includes("FOREIGN KEY constraint failed"))).toBe(false);
  });

  test("an in-flight enable is refused with 401 when the user row disappears even if the session is still in memory", async () => {
    const s = await session();
    const waiting = github.deferResolve(GO_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await waiting.entered;
    db.query("DELETE FROM users WHERE email = 'jimin@example.com'").run();
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in required" });
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
    expect(logs.some((line) => line.includes("unhandled error") || line.includes("FOREIGN KEY constraint failed"))).toBe(false);
  });

  // #452 회귀: 저장소를 켠 계정이 삭제되면 그 저장소의 다른 사용자 활성 run 도 disableRepo 와 같이 취소한다.
  test("deleting the account that enabled a repository cancels another user's active runs on it", async () => {
    boot();
    github.logins.get("code-other")!.repos = [GO_REPO];
    const a = await session();
    expect((await req("/api/repos", { cookie: a.cookie, csrf: a.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    const running = await startRun(a, SHA_A);
    expect(running.res.status).toBe(201);
    const job = (await claim()).job!;
    const queued = await startRun(a, SHA_B);
    expect(queued.res.status).toBe(201);
    const b = await session("code-other");
    expect((await req("/api/repos", { cookie: b.cookie, csrf: b.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ enabled: 1, enabled_by: 2 });
    const res = await req("/api/delete-account", { cookie: b.cookie, csrf: b.csrf, json: {} });
    expect(res.status).toBe(200);
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
    expect(runStatus(running.body.run.id).status).toBe("cancelled");
    expect(runStatus(queued.body.run.id).status).toBe("cancelled");
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(409);
    expect((await finish(job)).status).toBe(409);
    expect((await claim()).res.status).toBe(204);
    expect(db.query("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
  });
  // #470 회귀: 계정 행 번호가 재사용돼도 제출 제한 기록은 GitHub 계정을 키로 세므로 새 계정이 물려받지 않는다.
  test("a deleted account's submission rate limit does not carry over to a new account reusing its id", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, submitPerMinute: 1 } });
    const s = await session();
    const oldId = db.query<{ id: number }, []>("SELECT id FROM users").get()!.id;
    const made = (await (await createToken(s)).json()) as TokenBody;
    expect((await postRun(made.token, { repo: "Acme/Gopher", sha: SHA_A })).status).toBe(403);
    expect((await postRun(made.token, { repo: "Acme/Gopher", sha: SHA_A })).status).toBe(429);
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    github.logins.set("code-new", { email: "new@example.com", token: "tok-new", repos: [GO_REPO] });
    const s2 = await session("code-new");
    expect(db.query<{ id: number }, []>("SELECT id FROM users").get()!.id).toBe(oldId);
    const made2 = (await (await createToken(s2)).json()) as TokenBody;
    const first = await postRun(made2.token, { repo: "Acme/Gopher", sha: SHA_A });
    expect(first.status).toBe(403);
    expect(await first.json()).toEqual({ error: "This repository is not enabled by you" });
  });

  // #470: 탈퇴 뒤 같은 GitHub 계정으로 다시 가입하면 창 안의 제한 기록이 남아 제한을 피할 수 없다.
  test("rejoining with the same GitHub account keeps the submission rate limit window", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, submitPerMinute: 1 } });
    const s = await session();
    expect((await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } })).status).toBe(409);
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    const again = await session();
    expect((await req("/api/runs", { cookie: again.cookie, csrf: again.csrf, json: { repoId: GO_REPO.id } })).status).toBe(429);
    clock += 61_000;
    expect((await req("/api/runs", { cookie: again.cookie, csrf: again.csrf, json: { repoId: GO_REPO.id } })).status).toBe(409);
  });
});

describe("loopback server", () => {
  test("serves on 127.0.0.1 and bounds request bodies", async () => {
    const server = listen(app, 0);
    try {
      expect(server.hostname).toBe("127.0.0.1");
      const base = `http://127.0.0.1:${server.port}`;
      expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
      const idle = await fetch(`${base}/internal/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${WORKER_TOKEN}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(idle.status).toBe(204);
      const huge = await fetch(`${base}/webhooks/github`, { method: "POST", body: "x".repeat(3 * 1024 * 1024) });
      expect(huge.status).toBe(413);
    } finally {
      await server.stop(true);
    }
  });
});

describe("configuration and sanitizing", () => {
  test("loads a complete environment and lists missing names otherwise", () => {
    const ok = loadConfig(env);
    expect(ok.ok && ok.config.origin).toBe("https://openci.network");
    expect(ok.ok && [...ok.config.allowlist]).toEqual(["acme/gopher", "acme/other"]);
    const missing = loadConfig({ ...env, GITHUB_APP_ID: undefined, OPENCI_ALLOWLIST: undefined });
    expect(missing).toEqual({ ok: false, missing: ["OPENCI_ALLOWLIST", "GITHUB_APP_ID"] });
    expect(() => loadConfig({ ...env, OPENCI_WORKER_TOKEN: "short" })).toThrow();
  });

  test("public repositories are opt-in with exactly 1 and use the narrower public limits", () => {
    const closed = loadConfig(env);
    expect(closed.ok && [closed.config.publicRepos, closed.config.stopFile, closed.config.jobTimeoutSec]).toEqual([false, null, 600]);
    expect(closed.ok && closed.config.limits).toEqual(DEFAULT_LIMITS);
    const off = loadConfig({ ...env, OPENCI_PUBLIC_REPOS: "0" });
    expect(off.ok && off.config.publicRepos).toBe(false);
    const open = loadConfig({ ...env, OPENCI_PUBLIC_REPOS: "1", OPENCI_ALLOWLIST: undefined, OPENCI_STOP_FILE: "/run/openci.stop" });
    expect(open.ok && [open.config.publicRepos, open.config.stopFile, open.config.jobTimeoutSec]).toEqual([true, "/run/openci.stop", 10800]);
    expect(open.ok && open.config.limits).toEqual(PUBLIC_LIMITS);
    for (const typo of ["true", "yes", "2", " 1"]) expect(() => loadConfig({ ...env, OPENCI_PUBLIC_REPOS: typo }), typo).toThrow();
    expect(loadConfig({ ...env, OPENCI_ALLOWLIST: undefined })).toEqual({ ok: false, missing: ["OPENCI_ALLOWLIST"] });
  });

  const env = {
    OPENCI_ORIGIN: "https://openci.network/",
    OPENCI_ALLOWLIST: "Acme/Gopher, acme/other:go",
    OPENCI_WORKER_TOKEN: "t".repeat(32),
    GITHUB_APP_ID: "1",
    GITHUB_CLIENT_ID: "Iv1.x",
    GITHUB_CLIENT_SECRET: "s",
    GITHUB_PRIVATE_KEY: "k",
    GITHUB_APP_SLUG: "openci",
    GITHUB_WEBHOOK_SECRET: "w",
  };

  test("allowlist accepts only owner/name with the go template", () => {
    for (const bad of ["acme", "acme/x:node", "acme/x:go:1", "../x", "a b/c"]) {
      expect(() => parseAllowlist(bad), bad).toThrow();
    }
  });

  test("log sanitizing strips terminal control and bounds size", () => {
    expect(sanitizeLog("a\u001b[2Kb\u001b]0;title\u0007c\u202ed")).toBe("abcd");
    const big = sanitizeLog("x".repeat(500_000));
    expect(big.length).toBeLessThanOrEqual(LOG_LIMIT + 100);
    expect(big).toContain("truncated");
  });
});

const SHA_D = "d".repeat(40);
const SHA_E = "e".repeat(40);

function bootPublic(overrides: Partial<Config> = {}) {
  github.logins.get("code-other")!.repos = [FORK_REPO];
  boot({
    publicRepos: true,
    allowlist: new Set(),
    limits: PUBLIC_LIMITS,
    jobTimeoutSec: PUBLIC_JOB_TIMEOUT_SEC,
    sessionTtlMs: 30 * 86_400_000,
    ...overrides,
  });
}

async function enableFor(code: string, repo: Repository) {
  const s = await session(code);
  const res = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: repo.id } });
  expect(res.status).toBe(200);
  return s;
}

async function submit(s: { cookie: string; csrf: string }, repo: Repository, sha: string) {
  github.heads.set(`${repo.id}:main`, sha);
  return req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: repo.id } });
}

type Job = { id: string; lease: string; timeoutSec: number; repo: string };

// 하트비트를 20초마다 보내며 작업 시간이 흐르게 한다.
async function work(job: Job, seconds: number) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 20) {
    clock += Math.min(20, seconds - elapsed) * 1000;
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(200);
  }
}

const finish = (job: Job, status = "passed") => req("/internal/complete", { json: { id: job.id, lease: job.lease, status, log: "" } });

const runStatus = (id: string) => db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(id)!;

describe("public repositories opt-in", () => {
  test("default is closed: only the allowlist can be enabled and /api/me says so", async () => {
    const me = (await (await req("/api/me")).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ publicRepos: false, paused: false });
    const s = await session();
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } })).status).toBe(403);
  });

  test("any admin of an installed public repository can enable it, including a fork-owned repository", async () => {
    bootPublic();
    const me = (await (await req("/api/me")).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ publicRepos: true, paused: false });
    const jimin = await session();
    const listed = (await (await req("/api/repos", { cookie: jimin.cookie })).json()) as { repos: { approved: boolean }[] };
    expect(listed.repos.map((r) => r.approved)).toEqual([true, true]);
    expect((await req("/api/repos", { cookie: jimin.cookie, csrf: jimin.csrf, json: { repoId: OTHER_REPO.id } })).status).toBe(200);
    await enableFor("code-other", FORK_REPO);
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 2 });
  });

  test("a user who is not an admin of the repository, or whose installation is gone, cannot enable it", async () => {
    bootPublic();
    const stranger = await session("code-other");
    github.logins.get("code-other")!.repos = [];
    const denied = await req("/api/repos", { cookie: stranger.cookie, csrf: stranger.csrf, json: { repoId: OTHER_REPO.id } });
    expect(denied.status).toBe(404);

    const jimin = await session();
    github.unavailable = true;
    const gone = await req("/api/repos", { cookie: jimin.cookie, csrf: jimin.csrf, json: { repoId: OTHER_REPO.id } });
    expect(gone.status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
  });

  test("turning the opt-in off stops running repositories that were enabled outside the allowlist", async () => {
    bootPublic();
    const s = await enableFor("code-jimin", OTHER_REPO);
    const { id } = ((await (await submit(s, OTHER_REPO, SHA_A)).json()) as { run: { id: string } }).run;
    const closed = createApp({ config: makeConfig(), db, github, now: () => clock, log: () => {} });
    const res = await closed.fetch(new Request("http://x/internal/claim", { method: "POST", headers: { authorization: `Bearer ${WORKER_TOKEN}`, "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(204);
    expect(runStatus(id).status).toBe("cancelled");
  });

  test("same-repo signed PRs run, cross-repo heads never do, and fork-owned repositories are fine", async () => {
    bootPublic();
    await enableFor("code-jimin", OTHER_REPO);
    const pr = (sha: string, over: { headRepoId?: number | null } = {}) => pullRequest("opened", sha, 3, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName, ...over });
    expect((await hook(pr(SHA_A), { signature: "sha256=00" })).status).toBe(401);
    expect(await (await hook(pr(SHA_A, { headRepoId: 999 }))).json()).toEqual({ ignored: "fork" });
    expect(await (await hook(pr(SHA_A, { headRepoId: GO_REPO.id }))).json()).toEqual({ ignored: "fork" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(await (await hook(pr(SHA_A))).json()).toHaveProperty("runId");

    await enableFor("code-other", FORK_REPO);
    const forkOwned = pullRequest("opened", SHA_B, 4, { repoId: FORK_REPO.id, fullName: FORK_REPO.fullName });
    const marked = { ...forkOwned, repository: { ...forkOwned.repository, fork: true, parent: { id: 999 } } };
    expect(await (await hook(marked)).json()).toHaveProperty("runId");
  });

  test("a repository renamed on GitHub keeps running under its new name in public mode only", async () => {
    bootPublic();
    await enableFor("code-jimin", OTHER_REPO);
    github.names.set(OTHER_REPO.id, "acme/renamed");
    const renamed = pullRequest("opened", SHA_A, 3, { repoId: OTHER_REPO.id, fullName: "acme/renamed" });
    expect(await (await hook(renamed)).json()).toHaveProperty("runId");
    expect((await claim()).job!.repo).toBe("acme/renamed");
    expect(await (await hook(pullRequest("opened", SHA_B, 3, { repoId: OTHER_REPO.id, fullName: "bad name" }))).json()).toEqual({ ignored: "repository" });
  });

  test("a repository renamed while enabling is stored and returned under its live name", async () => {
    bootPublic();
    const s = await apiSession();
    const waiting = github.deferResolve(OTHER_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
    await waiting.entered;
    github.names.set(OTHER_REPO.id, "acme/renamed");
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { repo: { fullName: string; approved: boolean; enabled: boolean } };
    expect(body.repo).toMatchObject({ fullName: "acme/renamed", approved: true, enabled: true });
    expect(db.query("SELECT full_name, enabled, enabled_by FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({
      full_name: "acme/renamed",
      enabled: 1,
      enabled_by: 1,
    });
    const run = await postRun(s.token, { repo: "acme/renamed", sha: SHA_A });
    expect(run.status).toBe(201);
    expect((await claim()).job!.repo).toBe("acme/renamed");
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ full_name: "acme/renamed" });
  });

  test("an enable whose live name is not approved is refused", async () => {
    const s = await session();
    const waiting = github.deferResolve(GO_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await waiting.entered;
    github.names.set(GO_REPO.id, "acme/not-listed");
    waiting.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This repository is not approved by the operator" });
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
  });

  test("an enable whose repository is no longer administered after resolve is refused", async () => {
    bootPublic();
    const s = await apiSession();
    const repos = github.logins.get("code-jimin")!.repos;
    const waiting = github.deferResolve(OTHER_REPO.defaultBranch);
    try {
      const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
      await waiting.entered;
      github.logins.get("code-jimin")!.repos = repos.filter((r) => r.id !== OTHER_REPO.id);
      waiting.release();
      const res = await pending;
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Repository not found or you are not an admin of it" });
      expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1 AND id = ?").get(OTHER_REPO.id)).toEqual({ n: 0 });
    } finally {
      github.logins.get("code-jimin")!.repos = repos;
      waiting.release();
    }
  });

  test("an enable whose account is deleted during the admin re-check is refused even when the new account reuses its id", async () => {
    bootPublic();
    const s = await apiSession();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    github.repositoriesCalls = 0;
    github.repositoriesHook = async (_token, call) => {
      if (call !== 2) return;
      reached.resolve();
      await release.promise;
    };
    try {
      const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
      await reached.promise;
      expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
      const other = await session("code-other");
      expect(db.query("SELECT id, email FROM users").all()).toEqual([{ id: 1, email: "other@example.com" }]);
      release.resolve();
      const res = await pending;
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Sign in required" });
      expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
      const token = (await (await createToken(other)).json()) as TokenBody;
      expect((await postRun(token.token, { repo: OTHER_REPO.fullName, sha: SHA_A })).status).toBe(403);
    } finally {
      github.repositoriesHook = null;
      release.resolve();
    }
  });
});

// #453 회귀: resolve 가 관찰한 실제 저장소 이름으로 run 을 등록하고, 이름이 바뀌었으면 운영자 허용 목록을 다시 확인한다.
describe("run registration follows the resolved repository name", () => {
  test("a public UI run follows a rename during resolve and later API runs use the new name", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    github.names.set(GO_REPO.id, "Acme/renamed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const body = (await res.json()) as { run: { id: string; repo: string } };
    expect(body.run.repo).toBe("Acme/renamed");
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed" });
    expect(db.query("SELECT repo FROM runs WHERE id = ?").get(body.run.id)).toEqual({ repo: "Acme/renamed" });
    github.heads.set(`${GO_REPO.id}:${SHA_B}`, SHA_B);
    expect((await postRun(s.token, { repo: "Acme/renamed", sha: SHA_B })).status).toBe(201);
  });

  test("a public token run follows a rename during resolve and gets a ticket under the new name", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = postRun(s.token, { repo: "Acme/Gopher", sha: SHA_A });
    await held.entered;
    github.names.set(GO_REPO.id, "Acme/renamed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const { id } = await created(res);
    expect(db.query("SELECT repo FROM runs WHERE id = ?").get(id)).toEqual({ repo: "Acme/renamed" });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed" });
    const ledger = new FishLedger(db, new Store(db, config, () => clock), () => clock);
    expect(ledger.next()).toMatchObject({ id, repo: "Acme/renamed" });
    github.heads.set(`${GO_REPO.id}:${SHA_B}`, SHA_B);
    expect((await postRun(s.token, { repo: "Acme/renamed", sha: SHA_B })).status).toBe(201);
  });

  test("a public PR webhook run follows a rename during resolve", async () => {
    bootPublic();
    await enableFor("code-jimin", GO_REPO);
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A));
    await held.entered;
    github.names.set(GO_REPO.id, "Acme/renamed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; created: boolean };
    expect(body).toEqual({ runId: expect.any(String), created: true });
    expect(db.query("SELECT repo FROM runs WHERE id = ?").get(body.runId)).toEqual({ repo: "Acme/renamed" });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed" });
    expect((await claim()).job!.repo).toBe("Acme/renamed");
  });

  test("a closed-mode UI run is refused when the live name is not approved", async () => {
    boot();
    const s = await enabledSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    github.names.set(GO_REPO.id, "acme/not-listed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This repository is not approved by the operator" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/Gopher" });
  });

  test("a closed-mode token run is refused when the live name is not approved", async () => {
    boot();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    await held.entered;
    github.names.set(GO_REPO.id, "acme/not-listed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This repository is not approved by the operator" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/Gopher" });
  });

  test("a closed-mode PR webhook is ignored when the live name is not approved", async () => {
    await enableOnly();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A));
    await held.entered;
    github.names.set(GO_REPO.id, "acme/not-listed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "repository" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/Gopher" });
  });

  test("a closed-mode UI run follows a rename to another approved name", async () => {
    boot({ allowlist: parseAllowlist("acme/gopher:go,acme/renamed:go") });
    const s = await enabledSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    github.names.set(GO_REPO.id, "acme/renamed");
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const body = (await res.json()) as { run: { repo: string } };
    expect(body.run.repo).toBe("acme/renamed");
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "acme/renamed" });
  });

  test("a rename adopted during resolve keeps installation and default branch written by a concurrent enable", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    github.logins.get("code-jimin")!.repos = [{ ...GO_REPO, installationId: 7, defaultBranch: "trunk" }];
    github.names.set(GO_REPO.id, "Acme/renamed");
    const again = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    expect(again.status).toBe(200);
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 7, default_branch: "trunk" });
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const body = (await res.json()) as { run: { repo: string } };
    expect(body.run.repo).toBe("Acme/renamed");
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 7, default_branch: "trunk" });
  });

  test("a rename adopted during resolve keeps installation and default branch written by a concurrent PR webhook", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = postRun(s.token, { repo: "Acme/Gopher", sha: SHA_A });
    await held.entered;
    github.names.set(GO_REPO.id, "Acme/renamed");
    const payload = pullRequest("opened", SHA_B, 8, { fullName: "Acme/renamed" });
    payload.repository.default_branch = "trunk";
    payload.installation.id = 9;
    const wh = await hook(payload);
    expect(wh.status).toBe(200);
    expect(await wh.json()).toMatchObject({ created: true });
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 9, default_branch: "trunk" });
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const { id } = await created(res);
    expect(db.query("SELECT repo FROM runs WHERE id = ?").get(id)).toEqual({ repo: "Acme/renamed" });
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 9, default_branch: "trunk" });
  });

  test("a PR webhook rename during resolve keeps a concurrent webhook's repository update", async () => {
    bootPublic();
    await enableFor("code-jimin", GO_REPO);
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const first = hook(pullRequest("opened", SHA_A, 7));
    await held.entered;
    github.names.set(GO_REPO.id, "Acme/renamed");
    const secondPayload = pullRequest("opened", SHA_B, 8, { fullName: "Acme/renamed" });
    secondPayload.repository.default_branch = "trunk";
    secondPayload.installation.id = 9;
    const second = await hook(secondPayload);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ created: true });
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 9, default_branch: "trunk" });
    held.release();
    const res = await first;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ created: true });
    expect(db.query("SELECT full_name, installation_id, default_branch FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", installation_id: 9, default_branch: "trunk" });
  });

  test("a case-only rename during resolve is stored exactly as GitHub reports it", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    github.names.set(GO_REPO.id, "ACME/gopher");
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const body = (await res.json()) as { run: { repo: string } };
    expect(body.run.repo).toBe("ACME/gopher");
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "ACME/gopher" });
    github.heads.set(`${GO_REPO.id}:${SHA_B}`, SHA_B);
    expect((await postRun(s.token, { repo: "ACME/gopher", sha: SHA_B })).status).toBe(201);
  });

  test("a case-only rename during a PR webhook resolve is stored exactly as GitHub reports it", async () => {
    await enableOnly();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A));
    await held.entered;
    github.names.set(GO_REPO.id, "ACME/Gopher");
    held.release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; created: boolean };
    expect(body.created).toBe(true);
    expect(db.query("SELECT repo FROM runs WHERE id = ?").get(body.runId)).toEqual({ repo: "ACME/Gopher" });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "ACME/Gopher" });
  });

  // #479 회귀: resolve 를 기다리는 동안 다른 요청이 행을 허용된 새 이름으로 바꾼 뒤, resolve 는 또 다른 이름을 관찰한다.
  type Starter = (s: { cookie: string; csrf: string; token: string }) => Promise<Response>;
  const startUi: Starter = (s) => req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
  const startToken: Starter = (s) => postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
  const startWebhook: Starter = () => hook(pullRequest("opened", SHA_A));

  async function raceRename(ref: string, start: Starter, concurrentName: string, resolvedName: string) {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:${ref}`, SHA_A);
    const held = github.deferResolve(ref);
    const pending = start(s);
    await held.entered;
    // 동시 활성화는 붙잡아 둔 main 이 아니라 trunk 를 resolve 해야 먼저 끝난다.
    github.logins.get("code-jimin")!.repos = [{ ...GO_REPO, defaultBranch: "trunk" }];
    github.names.set(GO_REPO.id, concurrentName);
    const again = await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    expect(again.status).toBe(200);
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: concurrentName });
    github.names.set(GO_REPO.id, resolvedName);
    held.release();
    return pending;
  }

  const notApproved = { error: "This repository is not approved by the operator" };
  const unapprovedCases: [string, string, Starter, number, object][] = [
    ["UI run", "main", startUi, 403, notApproved],
    ["token run", SHA_A, startToken, 403, notApproved],
    ["PR webhook", SHA_A, startWebhook, 200, { ignored: "repository" }],
  ];
  test.each(unapprovedCases)("a closed-mode %s is refused when resolve saw an unapproved name after a concurrent approved rename", async (_name, ref, start, status, body) => {
    boot({ allowlist: parseAllowlist("acme/gopher:go,acme/other:go") });
    const res = await raceRename(ref, start, "Acme/other", "acme/not-listed");
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/other" });
  });

  const conflictCases: [string, string, Starter, number][] = [
    ["UI run", "main", startUi, 201],
    ["token run", SHA_A, startToken, 201],
    ["PR webhook", SHA_A, startWebhook, 200],
  ];
  test.each(conflictCases)("a closed-mode %s asks GitHub again when resolve saw a different approved name than a concurrent rename", async (_name, ref, start, status) => {
    boot({ allowlist: parseAllowlist("acme/gopher:go,acme/other:go,acme/renamed:go") });
    const res = await raceRename(ref, start, "Acme/renamed", "Acme/other");
    expect(res.status).toBe(status);
    expect(db.query("SELECT repo FROM runs").all()).toEqual([{ repo: "Acme/other" }]);
    expect(db.query("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/other" });
  });
});

describe("revoked installations and private repositories", () => {
  test("a repository that is unavailable on GitHub is refused with 409 and its webhook is ignored", async () => {
    bootPublic();
    const s = await enableFor("code-jimin", OTHER_REPO);
    await enableFor("code-other", FORK_REPO);
    github.unavailable = true;
    expect((await submit(s, OTHER_REPO, SHA_A)).status).toBe(409);
    const ignored = await hook(pullRequest("opened", SHA_A, 3, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName }));
    expect(await ignored.json()).toEqual({ ignored: "unavailable" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  const lifecycle: [string, string, unknown][] = [
    ["installation deleted", "installation", { action: "deleted", installation: { id: OTHER_REPO.installationId } }],
    ["installation suspended", "installation", { action: "suspend", installation: { id: OTHER_REPO.installationId } }],
    ["repository removed from the installation", "installation_repositories", { action: "removed", installation: { id: 5 }, repositories_removed: [{ id: OTHER_REPO.id }] }],
    ["repository made private", "repository", { action: "privatized", repository: { id: OTHER_REPO.id } }],
    ["repository deleted", "repository", { action: "deleted", repository: { id: OTHER_REPO.id } }],
  ];
  // #526 회귀: 해지를 적용한 뒤 완료를 기록하지 못하면, 재전송이 그 뒤 다시 켠 저장소를 끄고 새 run 을 취소했다.
  test.each(lifecycle)("%s is applied and recorded together, so a redelivery never undoes a later enable (#526)", async (_name, event, payload) => {
    bootPublic();
    const s = await enableFor("code-jimin", OTHER_REPO);
    const enabled = () => db.query<{ enabled: number }, [number]>("SELECT enabled FROM repos WHERE id = ?").get(OTHER_REPO.id)!.enabled;
    const first = ((await (await submit(s, OTHER_REPO, SHA_A)).json()) as { run: { id: string } }).run.id;
    const delivery = "revocation-526";
    db.run("CREATE TRIGGER crash BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'crash'); END");
    expect((await hook(payload, { event, delivery })).status).toBe(502);
    expect([enabled(), runStatus(first).status, db.query("SELECT COUNT(*) n FROM revocations").get()]).toEqual([1, "queued", { n: 0 }]);
    db.run("DROP TRIGGER crash");
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    expect(await (await hook(payload, { event, delivery })).json()).toEqual({ disabled: true });
    expect([enabled(), runStatus(first).status]).toEqual([0, "cancelled"]);
    await enableFor("code-jimin", OTHER_REPO);
    const second = ((await (await submit(s, OTHER_REPO, SHA_B)).json()) as { run: { id: string } }).run.id;
    expect(await (await hook(payload, { event, delivery })).json()).toEqual({ duplicate: true });
    expect([enabled(), runStatus(second).status]).toEqual([1, "queued"]);
  });

  test.each(lifecycle)("%s disables the repository, cancels its runs and stops the worker at the next heartbeat", async (_name, event, payload) => {
    bootPublic();
    const s = await enableFor("code-jimin", OTHER_REPO);
    const kept = await enableFor("code-other", FORK_REPO);
    const running = ((await (await submit(s, OTHER_REPO, SHA_A)).json()) as { run: { id: string } }).run.id;
    const job = (await claim()).job!;
    expect(job.id).toBe(running);
    const queued = ((await (await submit(s, OTHER_REPO, SHA_B)).json()) as { run: { id: string } }).run.id;
    const survivor = ((await (await submit(kept, FORK_REPO, SHA_C)).json()) as { run: { id: string } }).run.id;

    const res = await hook(payload, { event });
    expect(await res.json()).toEqual({ disabled: true });
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
    expect(runStatus(queued).status).toBe("cancelled");
    expect(runStatus(running).status).toBe("cancelled");
    expect(runStatus(survivor).status).toBe("queued");
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(409);
    expect((await finish(job)).status).toBe(409);
    expect((await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } })).status).toBe(409);
  });

  test("lifecycle events need a valid signature and ignore harmless actions", async () => {
    bootPublic();
    await enableFor("code-jimin", OTHER_REPO);
    const created = { action: "created", installation: { id: OTHER_REPO.installationId } };
    expect((await hook(created, { event: "installation", signature: "sha256=00" })).status).toBe(401);
    expect(await (await hook(created, { event: "installation" })).json()).toEqual({ ignored: "action" });
    expect(db.query("SELECT enabled FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 1 });
  });

  test("a suspended installation during an in-flight enable returns 409 and leaves the repository disabled", async () => {
    bootPublic();
    const s = await enableFor("code-jimin", OTHER_REPO);
    const waiting = github.deferResolve(OTHER_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
    await waiting.entered;
    const suspended = await hook({ action: "suspend", installation: { id: OTHER_REPO.installationId } }, { event: "installation" });
    expect(await suspended.json()).toEqual({ disabled: true });
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
    waiting.release();
    expect((await pending).status).toBe(409);
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
  });

  test("a repository losing access during its first enable is not enabled and returns 409", async () => {
    bootPublic();
    const s = await session("code-jimin");
    const waiting = github.deferResolve(OTHER_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
    await waiting.entered;
    const privatized = await hook({ action: "privatized", repository: { id: OTHER_REPO.id } }, { event: "repository" });
    expect(await privatized.json()).toEqual({ disabled: true });
    waiting.release();
    expect((await pending).status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM repos WHERE enabled = 1").get()).toEqual({ n: 0 });
  });

  test("a revocation for another repository does not block an unrelated enable", async () => {
    bootPublic();
    const s = await session("code-jimin");
    const waiting = github.deferResolve(OTHER_REPO.defaultBranch);
    const pending = req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } });
    await waiting.entered;
    await hook({ action: "privatized", repository: { id: 999 } }, { event: "repository" });
    waiting.release();
    expect((await pending).status).toBe(200);
    expect(db.query("SELECT enabled FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 1 });
  });
});

describe("revocation during an in-flight commit lookup", () => {
  const activeRunCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get()!.n;
  const repoState = (id: number) => db.query<{ enabled: number; enabled_by: number | null }, [number]>("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(id);

  test("a signed privatization during a PR opened delivery ignores the repository and queues nothing", async () => {
    await enableOnly();
    const held = github.deferResolve(SHA_A);
    const pending = hook(pullRequest("opened", SHA_A, 9));
    await held.entered;
    const revoked = await hook({ action: "privatized", repository: { id: GO_REPO.id } }, { event: "repository" });
    expect(await revoked.json()).toEqual({ disabled: true });
    held.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "repository" });
    expect(activeRunCount()).toBe(0);
    expect(repoState(GO_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
  });

  test("a signed installation deletion during a bearer API lookup returns 403 and queues nothing", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:feature/revoked`, SHA_B);
    const held = github.deferResolve("feature/revoked");
    const pending = postRun(s.token, { repo: "acme/gopher", branch: "feature/revoked" });
    await held.entered;
    const revoked = await hook({ action: "deleted", installation: { id: GO_REPO.installationId } }, { event: "installation" });
    expect(await revoked.json()).toEqual({ disabled: true });
    held.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This repository is disabled" });
    expect(activeRunCount()).toBe(0);
    expect(repoState(GO_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
  });

  test("a signed repository deletion during a UI session lookup returns 409 and queues nothing", async () => {
    const s = await enabledSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_C);
    const held = github.deferResolve("main");
    const pending = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await held.entered;
    const revoked = await hook({ action: "deleted", repository: { id: GO_REPO.id } }, { event: "repository" });
    expect(await revoked.json()).toEqual({ disabled: true });
    held.release();
    const res = await pending;
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This repository is disabled" });
    expect(activeRunCount()).toBe(0);
    expect(repoState(GO_REPO.id)).toEqual({ enabled: 0, enabled_by: null });
  });
});

describe("public usage limits", () => {
  test("each job is capped at 10800 seconds and only one job per user runs at a time", async () => {
    bootPublic();
    const jimin = await enableFor("code-jimin", OTHER_REPO);
    const other = await enableFor("code-other", FORK_REPO);
    for (const [who, repo, sha] of [[jimin, OTHER_REPO, SHA_A], [jimin, OTHER_REPO, SHA_B], [other, FORK_REPO, SHA_C]] as const) {
      await submit(who, repo, sha);
      clock += 1;
    }
    const first = (await claim()).job!;
    expect(first).toMatchObject({ timeoutSec: 10800, repo: OTHER_REPO.fullName });
    const second = (await claim()).job!;
    expect(second.repo).toBe(FORK_REPO.fullName);
    expect((await claim()).res.status).toBe(204);
    expect((await finish(first)).status).toBe(200);
    const third = (await claim()).job!;
    expect(third).toMatchObject({ timeoutSec: 10800, repo: OTHER_REPO.fullName });
    expect(third.id).not.toBe(first.id);
  });

  test("the rolling daily compute budget clips the next job to the remainder and frees up as it rolls", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: 900 }, jobTimeoutSec: 300 });
    const s = await enableFor("code-jimin", OTHER_REPO);
    const t0 = clock;
    for (const [sha, seconds] of [[SHA_A, 300], [SHA_B, 300], [SHA_C, 250]] as const) {
      await submit(s, OTHER_REPO, sha);
      const job = (await claim()).job!;
      expect(job.timeoutSec).toBe(300);
      await work(job, seconds);
      await finish(job);
    }
    expect((await submit(s, OTHER_REPO, SHA_D)).status).toBe(201);
    const clipped = (await claim()).job!;
    expect(clipped.timeoutSec).toBe(50);
    expect(clock - t0).toBe(850_000);
    await work(clipped, 50);
    await finish(clipped);

    const spent = await submit(s, OTHER_REPO, SHA_E);
    expect(spent.status).toBe(429);
    expect(await spent.json()).toEqual({ error: "You used up your daily compute budget" });

    clock = t0 + 86_400_000 + 100_000;
    expect((await submit(s, OTHER_REPO, SHA_E)).status).toBe(201);
    expect((await claim()).job!.timeoutSec).toBe(100);
  });

  test("a job that outruns its clipped limit errors out and cannot be extended by heartbeats", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: 60 } });
    const s = await enableFor("code-jimin", OTHER_REPO);
    await submit(s, OTHER_REPO, SHA_A);
    const job = (await claim()).job!;
    expect(job.timeoutSec).toBe(60);
    await work(job, 60);
    clock += 31_000;
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(409);
    expect(runStatus(job.id).status).toBe("error");
    expect((await submit(s, OTHER_REPO, SHA_B)).status).toBe(429);
  });

  test("retries after a lost worker are charged to the budget and clipped", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: 100 } });
    const s = await enableFor("code-jimin", OTHER_REPO);
    await submit(s, OTHER_REPO, SHA_A);
    const first = (await claim()).job!;
    expect(first.timeoutSec).toBe(100);
    clock += config.leaseTtlMs + 1_000;
    const retry = (await claim()).job!;
    expect(retry.id).toBe(first.id);
    expect(retry.timeoutSec).toBe(40);
  });

  test("a cancelled run is charged only for the time it actually ran", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: 100 } });
    const s = await enableFor("code-jimin", OTHER_REPO);
    const opened = (await (await hook(pullRequest("opened", SHA_A, 3, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName }))).json()) as { runId: string };
    const job = (await claim()).job!;
    expect(job.id).toBe(opened.runId);
    await work(job, 30);
    await hook(pullRequest("closed", SHA_A, 3, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName }));
    expect(runStatus(job.id).status).toBe("cancelled");
    await submit(s, OTHER_REPO, SHA_B);
    expect((await claim()).job!.timeoutSec).toBe(70);
  });

  test("a queued run is closed instead of started when the budget was spent while it waited", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: 100 } });
    const s = await enableFor("code-jimin", OTHER_REPO);
    const first = ((await (await submit(s, OTHER_REPO, SHA_A)).json()) as { run: { id: string } }).run.id;
    clock += 1;
    const waiting = ((await (await submit(s, OTHER_REPO, SHA_B)).json()) as { run: { id: string } }).run.id;
    const job = (await claim()).job!;
    expect(job.id).toBe(first);
    await work(job, 100);
    await finish(job);
    expect((await claim()).res.status).toBe(204);
    expect(runStatus(waiting)).toEqual({ status: "error", log: "The daily compute budget is used up." });
  });

  test("submissions are rate limited per user and per repository webhook", async () => {
    bootPublic({ limits: { ...PUBLIC_LIMITS, submitPerMinute: 3 } });
    const s = await enableFor("code-jimin", OTHER_REPO);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await submit(s, OTHER_REPO, SHA_A)).status);
    expect(statuses).toEqual([201, 200, 429, 429]);
    clock += 61_000;
    expect((await submit(s, OTHER_REPO, SHA_A)).status).toBe(200);

    const shas = [SHA_B, SHA_C, SHA_D, SHA_E];
    const results: unknown[] = [];
    for (const sha of shas) results.push(await (await hook(pullRequest("synchronize", sha, 3, { repoId: OTHER_REPO.id, fullName: OTHER_REPO.fullName }))).json());
    expect(results.map((r) => ("ignored" in (r as object) ? (r as { ignored: string }).ignored : "queued"))).toEqual(["queued", "queued", "queued", "rate"]);
  });

  test("closed mode keeps its original limits and 600 second jobs", async () => {
    const s = await enabledSession();
    await startRun(s, SHA_A);
    await startRun(s, SHA_B);
    expect((await claim()).job!.timeoutSec).toBe(600);
    expect((await claim()).job!.timeoutSec).toBe(600);
  });
});

describe("operator stop file", () => {
  let dir: string;
  let stop: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openci-stop-"));
    stop = join(dir, "stop");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("blocks new claims, new runs and webhook runs, and cancels active runs at the next heartbeat", async () => {
    boot({ stopFile: stop });
    const s = await enabledSession();
    const running = ((await startRun(s, SHA_A)).body.run.id);
    const job = (await claim()).job!;
    const queued = ((await startRun(s, SHA_B)).body.run.id);
    expect(((await (await req("/api/me")).json()) as { paused: boolean }).paused).toBe(false);

    writeFileSync(stop, "");
    expect(((await (await req("/api/me")).json()) as { paused: boolean }).paused).toBe(true);
    expect((await claim()).res.status).toBe(204);
    expect((await startRun(s, SHA_C)).res.status).toBe(503);
    expect(await (await hook(pullRequest("opened", SHA_D))).json()).toEqual({ ignored: "paused" });
    expect(runStatus(queued).status).toBe("queued");

    const beat = await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } });
    expect(beat.status).toBe(409);
    expect(runStatus(running).status).toBe("cancelled");
    await app.settle();
    expect(github.checks.filter((c) => c.runId === running).at(-1)?.stage).toBe("cancelled");
    expect((await finish(job)).status).toBe(409);
    expect((await req("/internal/heartbeat", { json: { id: running, lease: "x".repeat(32) } })).status).toBe(409);

    rmSync(stop);
    expect((await claim()).job!.id).toBe(queued);
    expect((await startRun(s, SHA_C)).res.status).toBe(201);
  });

  test("a stop file created during the GitHub await refuses in-flight run creation and PR webhook", async () => {
    boot({ stopFile: stop });
    const s = await enabledSession();
    const noRuns = () => expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });

    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const uiGate = github.deferResolve("main");
    const uiReq = req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    await uiGate.entered;
    writeFileSync(stop, "");
    uiGate.release();
    expect((await uiReq).status).toBe(503);
    noRuns();

    rmSync(stop);
    const api = await apiSession();
    const apiGate = github.deferResolve(SHA_B);
    const apiReq = postRun(api.token, { repo: "acme/gopher", sha: SHA_B });
    await apiGate.entered;
    writeFileSync(stop, "");
    apiGate.release();
    expect((await apiReq).status).toBe(503);
    noRuns();

    rmSync(stop);
    const resolveGate = github.deferResolve(SHA_C);
    const resolveReq = hook(pullRequest("opened", SHA_C));
    await resolveGate.entered;
    writeFileSync(stop, "");
    resolveGate.release();
    expect(await (await resolveReq).json()).toEqual({ ignored: "paused" });
    noRuns();

    rmSync(stop);
    const headGate = github.deferPullHead(SHA_C);
    const headReq = hook(pullRequest("opened", SHA_C, 8));
    await headGate.entered;
    writeFileSync(stop, "");
    headGate.release();
    expect(await (await headReq).json()).toEqual({ ignored: "paused" });
    noRuns();
  });

  test("a paused server releases an unrun claim back to queued instead of cancelling it", async () => {
    boot({ stopFile: stop });
    const s = await enabledSession();
    await startRun(s, SHA_A);
    const job = (await claim()).job!;
    writeFileSync(stop, "");
    expect((await req("/internal/release", { json: { id: job.id, lease: job.lease } })).status).toBe(200);
    expect(runStatus(job.id).status).toBe("queued");
    rmSync(stop);
    expect((await claim()).job!.id).toBe(job.id);
  });

  test("a stop between heartbeats rejects a late success and cancels the check", async () => {
    boot({ stopFile: stop });
    const s = await enabledSession();
    await startRun(s, SHA_A);
    const job = (await claim()).job!;
    writeFileSync(stop, "");
    expect((await finish(job)).status).toBe(409);
    expect(runStatus(job.id).status).toBe("cancelled");
    await app.settle();
    expect(github.checks.filter((c) => c.runId === job.id).at(-1)?.stage).toBe("cancelled");
  });

  test("a missing stop file leaves everything running", async () => {
    boot({ stopFile: stop });
    const s = await enabledSession();
    await startRun(s, SHA_A);
    const job = (await claim()).job!;
    expect((await req("/internal/heartbeat", { json: { id: job.id, lease: job.lease } })).status).toBe(200);
  });
});

type TokenBody = { token: string; id: number; name: string; hint: string; createdAt: number; lastUsedAt: number | null };
type Auth = { cookie: string; csrf: string };

const createToken = (s: Auth, json: unknown = { name: "ci" }) => req("/api/tokens", { cookie: s.cookie, csrf: s.csrf, json });
const revokeToken = (s: Auth, id: number | string) =>
  req(`/api/tokens/${id}`, { method: "DELETE", cookie: s.cookie, csrf: s.csrf, json: {}, headers: { origin: ORIGIN } });
const listTokens = async (s: Auth) => ((await (await req("/api/tokens", { cookie: s.cookie })).json()) as { tokens: Omit<TokenBody, "token">[] }).tokens;
const bearer = (path: string, token: string, json?: unknown) => req(path, { headers: { authorization: `Bearer ${token}` }, origin: null, json });

async function apiSession() {
  const s = await enabledSession();
  const res = await createToken(s);
  expect(res.status).toBe(201);
  const made = (await res.json()) as TokenBody;
  return { ...s, token: made.token, tokenId: made.id };
}

const postRun = (token: string, json: unknown) => bearer("/api/runs", token, json);
const created = async (res: Response) => ((await res.json()) as { id: string; url: string });
const commandOf = (id: string) => db.query<{ command: string | null; pr: number | null; sha: string }, [string]>("SELECT command, pr, sha FROM runs WHERE id = ?").get(id)!;

describe("personal API tokens", () => {
  test("a token is shown once, stored only as a sha256 and listed without its secret", async () => {
    const s = await session();
    const res = await createToken(s, { name: "  deploy box  " });
    expect(res.status).toBe(201);
    const made = (await res.json()) as TokenBody;
    expect(made.token).toMatch(/^oci_[0-9A-Za-z]{32}$/);
    expect(made).toMatchObject({ name: "deploy box", hint: made.token.slice(-4), createdAt: clock, lastUsedAt: null });

    const stored = db.query<Record<string, unknown>, []>("SELECT * FROM api_tokens").all();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_hash).toBe(createHash("sha256").update(made.token).digest("hex"));
    expect(JSON.stringify(stored)).not.toContain(made.token);

    const listed = await listTokens(s);
    expect(listed).toEqual([{ id: made.id, name: "deploy box", hint: made.hint, createdAt: clock, lastUsedAt: null }]);
    expect(JSON.stringify(listed)).not.toContain(made.token);
    const other = await createToken(s, {});
    expect(((await other.json()) as TokenBody).token).not.toBe(made.token);
    expect((await listTokens(s))[1]!.name).toBe("");
  });

  test("tokens are random per user and only the owner can list or revoke them", async () => {
    const jimin = await session();
    const other = await session("code-other");
    const made = (await (await createToken(jimin)).json()) as TokenBody;
    expect(await listTokens(other)).toEqual([]);
    expect((await revokeToken(other, made.id)).status).toBe(404);
    expect(await listTokens(jimin)).toHaveLength(1);
    expect((await revokeToken(jimin, made.id)).status).toBe(200);
    expect(await listTokens(jimin)).toEqual([]);
    expect((await revokeToken(jimin, made.id)).status).toBe(404);
    for (const bad of ["abc", "1.5", "-1", "0x1", "1234567890123456"]) expect((await revokeToken(jimin, bad)).status, bad).toBe(404);
  });

  test("revoking an old token again from a stale tab never touches a newer token (#511)", async () => {
    const s = await session();
    const old = (await (await createToken(s, { name: "old" })).json()) as TokenBody;
    expect((await revokeToken(s, old.id)).status).toBe(200);
    const fresh = (await (await createToken(s, { name: "new-ci" })).json()) as TokenBody;
    expect(fresh.id).toBeGreaterThan(old.id);
    expect((await revokeToken(s, old.id)).status).toBe(404);
    expect((await listTokens(s)).map((t) => t.id)).toEqual([fresh.id]);
    // 계정 삭제로 함께 지워진 번호도, 서버를 다시 시작한 뒤에도 다시 쓰지 않는다.
    await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} });
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    const next = (await (await createToken(await session())).json()) as TokenBody;
    expect(next.id).toBeGreaterThan(fresh.id);
  });

  test("a database from before remembered token ids keeps its tokens and never reuses an id, also after an older server ran (#511)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-token-ids-"));
    try {
      restartOn(dir);
      const s = await session();
      const kept = (await (await createToken(s)).json()) as TokenBody;
      db.run("DROP TRIGGER api_tokens_last_id");
      db.run("DROP TABLE api_token_ids");
      for (let i = 0; i < 2; i++) restartOn(dir);
      expect(await listTokens(s)).toHaveLength(1);
      expect((await bearer(`/api/runs/${crypto.randomUUID()}`, kept.token)).status).toBe(404);
      // 옛 버전 서버는 번호를 정하지 않고 넣는다.
      const { id } = db.query<{ id: number }, []>("INSERT INTO api_tokens(user_id, token_hash, name, hint, created_at) VALUES (1, 'old', '', 'abcd', 1) RETURNING id").get()!;
      const next = (await (await createToken(s)).json()) as TokenBody;
      expect(next.id).toBeGreaterThan(id);
      await revokeToken(s, next.id);
      restartOn(dir);
      expect(((await (await createToken(s)).json()) as TokenBody).id).toBeGreaterThan(next.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("at most five active tokens per user; revoking frees a slot", async () => {
    const s = await session();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await createToken(s, { name: `t${i}` });
      expect(res.status).toBe(201);
      ids.push(((await res.json()) as TokenBody).id);
    }
    const sixth = await createToken(s);
    expect(sixth.status).toBe(409);
    expect(JSON.stringify(await sixth.json())).not.toContain("oci_");
    expect(await listTokens(s)).toHaveLength(5);
    const other = await session("code-other");
    expect((await createToken(other)).status).toBe(201);
    expect((await revokeToken(s, ids[2]!)).status).toBe(200);
    expect((await createToken(s)).status).toBe(201);
  });

  test("use the session rules: login, same origin, JSON and CSRF; a bearer token cannot manage tokens", async () => {
    const s = await apiSession();
    expect((await req("/api/tokens")).status).toBe(401);
    expect((await req("/api/tokens", { json: {} })).status).toBe(401);
    expect((await req("/api/tokens", { cookie: s.cookie, json: { name: "x" } })).status).toBe(403);
    expect((await req("/api/tokens", { cookie: s.cookie, csrf: "wrong", json: {} })).status).toBe(403);
    expect((await req("/api/tokens", { cookie: s.cookie, csrf: s.csrf, json: {}, origin: "https://evil.test" })).status).toBe(403);
    expect((await req("/api/tokens", { cookie: s.cookie, csrf: s.csrf, body: "{}", headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await revokeToken({ cookie: s.cookie, csrf: "wrong" }, s.tokenId)).status).toBe(403);
    expect((await req(`/api/tokens/${s.tokenId}`, { method: "DELETE", cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(403);
    expect((await req(`/api/tokens/${s.tokenId}`, { method: "DELETE", json: {}, headers: { origin: ORIGIN } })).status).toBe(401);
    expect((await bearer("/api/tokens", s.token)).status).toBe(401);
    expect((await bearer("/api/tokens", s.token, {})).status).toBe(403);
    expect((await req("/api/tokens", { headers: { authorization: `Bearer ${s.token}`, "x-csrf-token": s.csrf }, json: {} })).status).toBe(401);
    expect(await listTokens(s)).toHaveLength(1);
  });

  test("rejects unknown fields and oversized names", async () => {
    const s = await session();
    for (const bad of [{ label: "x" }, { name: 5 }, { name: "x".repeat(65) }, []]) {
      expect((await createToken(s, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await createToken(s, { name: "x".repeat(64) })).status).toBe(201);
  });

  test("deleting the account removes its tokens", async () => {
    const s = await apiSession();
    expect((await bearer("/api/runs/00000000-0000-0000-0000-000000000000", s.token)).status).toBe(404);
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    expect(db.query("SELECT COUNT(*) n FROM api_tokens").get()).toEqual({ n: 0 });
    expect((await bearer("/api/runs/00000000-0000-0000-0000-000000000000", s.token)).status).toBe(401);
  });

  test("a token request paused at its body read when the account is deleted gets 401, not 500", async () => {
    const s = await session();
    const gate = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await gate.promise;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: "ci" })));
        controller.close();
      },
    });
    const pending = app.fetch(
      new Request("http://127.0.0.1/api/tokens", {
        method: "POST",
        headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json", origin: ORIGIN },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    await Promise.resolve();
    expect((await req("/api/delete-account", { cookie: s.cookie, csrf: s.csrf, json: {} })).status).toBe(200);
    gate.resolve();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in required" });
    expect(db.query("SELECT COUNT(*) n FROM api_tokens").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) n FROM users").get()).toEqual({ n: 0 });
    expect(logs.join("\n")).not.toContain("unhandled error");
  });

  test("token creation refuses a deleted account even if the session is still in memory", async () => {
    const s = await session();
    db.query("DELETE FROM users WHERE email = 'jimin@example.com'").run();
    const res = await createToken(s);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in required" });
    expect(db.query("SELECT COUNT(*) n FROM api_tokens").get()).toEqual({ n: 0 });
  });
});

describe("bearer authentication", () => {
  test("every unusable credential is 401 with a Bearer challenge and creates nothing", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const body = { repo: "acme/gopher" };
    const send = (authorization: string) => req("/api/runs", { headers: { authorization }, origin: null, json: body });
    const unknown = "oci_" + "A".repeat(32);
    const forms = [
      `Bearer ${unknown}`,
      "Bearer ",
      "Bearer",
      "",
      `Basic ${s.token}`,
      `bearer ${s.token}`,
      `Bearer ${s.token}x`,
      `Bearer ${s.token.slice(0, -1)}`,
      `Bearer ${s.token.replace("oci_", "pat_")}`,
      `Bearer ${WORKER_TOKEN}`,
    ];
    for (const form of forms) {
      const res = await send(form);
      expect(res.status, form).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect((await req("/api/runs/00000000-0000-0000-0000-000000000000", { headers: { authorization: `Bearer ${unknown}` } })).status).toBe(401);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test("a revoked token stops working at once, and a bearer header never falls back to the session cookie", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    expect((await postRun(s.token, { repo: "acme/gopher" })).status).toBe(201);
    expect((await revokeToken(s, s.tokenId)).status).toBe(200);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_B })).status).toBe(401);
    const withCookie = await req("/api/runs", { cookie: s.cookie, headers: { authorization: `Bearer ${s.token}` }, origin: null, json: { repoId: GO_REPO.id } });
    expect(withCookie.status).toBe(401);
  });

  test("the session path is untouched: no bearer needed and no CSRF skipped", async () => {
    const s = await apiSession();
    expect((await startRun(s)).res.status).toBe(201);
    const noCsrf = await req("/api/runs", { cookie: s.cookie, json: { repoId: GO_REPO.id } });
    expect(noCsrf.status).toBe(403);
    expect((await req("/api/runs", { cookie: s.cookie })).status).toBe(200);
  });

  test("last use is recorded and each token is limited to 30 requests a minute", async () => {
    const s = await apiSession();
    const other = await session("code-other");
    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    const probe = (token: string) => bearer("/api/runs/00000000-0000-0000-0000-000000000000", token);
    clock += 5_000;
    for (let i = 0; i < 30; i++) expect((await probe(s.token)).status).toBe(404);
    expect((await listTokens(s))[0]!.lastUsedAt).toBe(clock);
    expect((await probe(s.token)).status).toBe(429);
    expect((await postRun(s.token, { repo: "acme/gopher" })).status).toBe(429);
    expect((await probe(otherToken)).status).toBe(404);
    clock += 61_000;
    expect((await probe(s.token)).status).toBe(404);
  });

  test("a new token starts with a fresh rate-limit window after the previous token was revoked", async () => {
    const s = await apiSession();
    const probe = (token: string) => bearer("/api/runs/00000000-0000-0000-0000-000000000000", token);
    for (let i = 0; i < 30; i++) expect((await probe(s.token)).status).toBe(404);
    expect((await probe(s.token)).status).toBe(429);
    expect((await revokeToken(s, s.tokenId)).status).toBe(200);
    const next = (await (await createToken(s, { name: "next" })).json()) as TokenBody;
    expect((await probe(next.token)).status).toBe(404);
  });
});

describe("POST /api/runs with a token", () => {
  test("creates a run like the UI does, with no PR and the command stored", async () => {
    const s = await apiSession();
    const res = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make test && ./check.sh" });
    expect(res.status).toBe(201);
    const { id, url } = await created(res);
    expect(url).toBe(`${ORIGIN}/app/runs/${id}`);
    expect(commandOf(id)).toEqual({ command: "make test && ./check.sh", pr: null, sha: SHA_A });
    expect(db.query("SELECT status, user_id, repo FROM runs WHERE id = ?").get(id)).toEqual({ status: "queued", user_id: 1, repo: "Acme/Gopher" });
    const claimed = (await claim()).job!;
    expect(claimed).toMatchObject({ id, sha: SHA_A, repo: "Acme/Gopher", timeoutSec: 600 });
    await app.settle();
    expect(github.checks.at(-1)).toMatchObject({ runId: id, stage: "in_progress", sha: SHA_A });
    const own = await (await req(`/api/runs/${id}`, { cookie: s.cookie })).json();
    expect(own).toMatchObject({ run: { id, pr: null } });
    expect(own.run).not.toHaveProperty("ref");
    expect(JSON.stringify(own)).not.toContain("make test");
  });

  test("repo is matched without case, no command means NULL and blank commands are none", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const a = await created(await postRun(s.token, { repo: "ACME/GOPHER" }));
    expect(commandOf(a.id)).toEqual({ command: null, pr: null, sha: SHA_A });
    const b = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_B, command: "  \n" }));
    expect(commandOf(b.id).command).toBeNull();
  });

  test("a requested branch is recorded as the run's ref; default-branch runs record the default branch", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, accountActive: 10 } });
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:feature/x`, SHA_B);
    github.heads.set(`${GO_REPO.id}:main`, SHA_C);
    const branch = await created(await postRun(s.token, { repo: "acme/gopher", branch: "feature/x" }));
    const fallback = await created(await postRun(s.token, { repo: "acme/gopher" }));
    const list = (await (await req("/api/runs", { cookie: s.cookie })).json()) as { runs: { id: string; ref?: string; sha: string; pr: number | null }[] };
    expect(list.runs.find((r) => r.id === branch.id)).toMatchObject({ ref: "feature/x", sha: SHA_B, pr: null });
    expect(list.runs.find((r) => r.id === fallback.id)).toMatchObject({ ref: "main", sha: SHA_C, pr: null });
    const detail = (await (await req(`/api/runs/${branch.id}`, { cookie: s.cookie })).json()) as { run: { id: string; ref?: string; sha: string; pr: number | null } };
    expect(detail.run).toMatchObject({ id: branch.id, ref: "feature/x", sha: SHA_B, pr: null });
  });

  test("a branch is resolved to its commit through GitHub; sha is checked too; no ref means the default branch", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, accountActive: 10 } });
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:feature/x`, SHA_B);
    github.heads.set(`${GO_REPO.id}:main`, SHA_C);
    const seen: string[] = [];
    github.resolveHook = (_repo, ref) => void seen.push(ref);
    expect(commandOf((await created(await postRun(s.token, { repo: "acme/gopher", branch: "feature/x" }))).id).sha).toBe(SHA_B);
    expect(commandOf((await created(await postRun(s.token, { repo: "acme/gopher" }))).id).sha).toBe(SHA_C);
    expect(commandOf((await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A.toUpperCase() }))).id).sha).toBe(SHA_A);
    expect(seen).toEqual(["feature/x", "main", SHA_A]);
  });

  test("GitHub failures map like the UI path: 502 for an outage, 409 when the installation is gone or the repo is private", async () => {
    const s = await apiSession();
    github.failResolve = true;
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(502);
    github.failResolve = false;
    github.unavailable = true;
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test("a nonexistent branch or sha and an empty repository are 4xx client errors and queue no run", async () => {
    const s = await apiSession();
    github.missingRef = 422;
    const branch = await postRun(s.token, { repo: "acme/gopher", branch: "no-such-branch" });
    expect(branch.status).toBe(404);
    expect(await branch.json()).toEqual({ error: "The branch or commit was not found in this repository" });
    const sha = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    expect(sha.status).toBe(404);
    github.missingRef = 409;
    const empty = await postRun(s.token, { repo: "acme/gopher", branch: "main" });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({ error: "The repository is empty" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect((await claim()).job).toBeNull();
    github.missingRef = null;
  });

  test("other GitHub errors from resolve stay 502 so rate limits and outages remain retryable", async () => {
    const s = await apiSession();
    for (const status of [401, 403, 429, 500, 503]) {
      github.resolveError = new GitHubError(`GitHub responded ${status}`, status);
      expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status, String(status)).toBe(502);
    }
    github.resolveError = null;
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test("the repository must be enabled by this very user", async () => {
    const s = await apiSession();
    const other = await session("code-other");
    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    for (const [token, repo] of [[otherToken, "acme/gopher"], [s.token, "acme/not-approved"], [s.token, "nobody/nothing"]] as const) {
      const res = await postRun(token, { repo, sha: SHA_A });
      expect(res.status, repo).toBe(403);
    }
    github.resolveCalls = 0;
    db.run("UPDATE repos SET enabled = 0 WHERE id = ?", [GO_REPO.id]);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(403);
    db.run("UPDATE repos SET enabled = 1, enabled_by = NULL WHERE id = ?", [GO_REPO.id]);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(403);
    expect(github.resolveCalls).toBe(0);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  // #417: 삭제·비공개로 꺼진 옛 행이 같은 이름으로 남은 채 같은 이름의 새 저장소를 켜면, 이름만으로는 옛 행이 잡혀 403 이었다.
  test("a recreated repository with a disabled duplicate row queues the API run on the enabled row", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${OTHER_REPO.id}:main`, SHA_A);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: OTHER_REPO.id } })).status).toBe(200);
    expect(await (await hook({ action: "privatized", repository: { id: OTHER_REPO.id } }, { event: "repository" })).json()).toEqual({ disabled: true });
    expect(db.query("SELECT enabled, enabled_by FROM repos WHERE id = ?").get(OTHER_REPO.id)).toEqual({ enabled: 0, enabled_by: null });

    // 같은 이름의 새 GitHub 저장소(id 21)를 같은 사용자가 다시 켠다.
    const recreated: Repository = { id: OTHER_REPO.id + 9, fullName: OTHER_REPO.fullName, installationId: 6, defaultBranch: "main" };
    github.logins.get("code-jimin")!.repos.push(recreated);
    github.heads.set(`${recreated.id}:main`, SHA_A);
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: recreated.id } })).status).toBe(200);
    expect(db.query("SELECT id FROM repos WHERE full_name = ? ORDER BY id").all(OTHER_REPO.fullName)).toEqual([
      { id: OTHER_REPO.id },
      { id: recreated.id },
    ]);

    const res = await postRun(s.token, { repo: OTHER_REPO.fullName.toLowerCase(), sha: SHA_A });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(db.query("SELECT repo_id, repo, user_id, status FROM runs WHERE id = ?").get(id)).toEqual({
      repo_id: recreated.id,
      repo: OTHER_REPO.fullName,
      user_id: 1,
      status: "queued",
    });
  });

  test("a same-named enabled row of another account cannot be used through the name lookup", async () => {
    bootPublic();
    const s = await apiSession();
    const other = await session("code-other");
    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    const otherNamed: Repository = { id: 901, fullName: GO_REPO.fullName, installationId: 10, defaultBranch: "main" };
    github.logins.get("code-other")!.repos = [otherNamed];
    github.heads.set(`${otherNamed.id}:main`, SHA_B);
    expect((await req("/api/repos", { cookie: other.cookie, csrf: other.csrf, json: { repoId: otherNamed.id } })).status).toBe(200);

    // 지민은 자기 활성 행(id 11)으로 큐잉되고, 다른 계정이 켠 같은 이름 행(id 901)은 쓰지 않는다.
    const own = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    expect(own.status).toBe(201);
    const ownId = ((await own.json()) as { id: string }).id;
    expect(db.query("SELECT repo_id, user_id FROM runs WHERE id = ?").get(ownId)).toEqual({ repo_id: GO_REPO.id, user_id: 1 });

    const theirs = await postRun(otherToken, { repo: "acme/gopher", sha: SHA_B });
    expect(theirs.status).toBe(201);
    const theirId = ((await theirs.json()) as { id: string }).id;
    expect(db.query("SELECT repo_id, user_id FROM runs WHERE id = ?").get(theirId)).toEqual({ repo_id: otherNamed.id, user_id: 2 });

    // 어느 계정도 켜지 않은 제3자 계정은 같은 이름을 요청해도 실행을 만들지 못한다.
    github.logins.set("code-third", { email: "third@example.com", token: "tok-third", repos: [] });
    const third = await session("code-third");
    const thirdToken = ((await (await createToken(third)).json()) as TokenBody).token;
    const denied = await postRun(thirdToken, { repo: "acme/gopher", sha: SHA_A });
    expect(denied.status).toBe(403);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 2 });
  });

  test("a repository left out of the operator allowlist is refused even when once enabled", async () => {
    const s = await apiSession();
    (config.allowlist as Set<string>).clear();
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(403);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  test("validates the body strictly", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const base = { repo: "acme/gopher" };
    const bad: [string, unknown][] = [
      ["no repo", {}],
      ["repo type", { repo: 7 }],
      ["repo shape", { repo: "acme" }],
      ["repo path", { repo: "acme/gopher/../x" }],
      ["sha short", { ...base, sha: "abc" }],
      ["sha long", { ...base, sha: SHA_A + "0" }],
      ["sha not hex", { ...base, sha: "g".repeat(40) }],
      ["sha type", { ...base, sha: 5 }],
      ["branch type", { ...base, branch: 5 }],
      ["branch unsafe", { ...base, branch: "a..b" }],
      ["branch space", { ...base, branch: "a b" }],
      ["branch empty", { ...base, branch: "" }],
      ["sha and branch", { ...base, sha: SHA_A, branch: "main" }],
      ["command type", { ...base, command: ["make"] }],
      ["command too long", { ...base, command: "x".repeat(4097) }],
      ["command multibyte too long", { ...base, command: "가".repeat(1366) }],
      ["command NUL", { ...base, command: "echo hi\0rm -rf /" }],
      ["unknown field", { ...base, timeout: 5 }],
      ["not an object", [base]],
    ];
    for (const [label, json] of bad) expect((await postRun(s.token, json)).status, label).toBe(400);
    const empty = await req("/api/runs", { headers: { authorization: `Bearer ${s.token}` }, origin: null, body: "", method: "POST" });
    expect(empty.status).toBe(400);
    const notJson = await req("/api/runs", { headers: { authorization: `Bearer ${s.token}` }, origin: null, body: "{nope", method: "POST" });
    expect(notJson.status).toBe(400);
    const huge = await req("/api/runs", { headers: { authorization: `Bearer ${s.token}` }, origin: null, body: JSON.stringify({ ...base, command: "x".repeat(20_000) }), method: "POST" });
    expect(huge.status).toBe(413);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    const exact = await postRun(s.token, { ...base, command: "x".repeat(4096) });
    expect(exact.status).toBe(201);
    expect(commandOf((await created(exact)).id).command).toHaveLength(4096);
    expect((await postRun(s.token, { ...base, sha: SHA_B, command: "가".repeat(1365) + "a" })).status).toBe(201);
  });

  test("the same limits as the UI apply: active runs per account, one running job, paused operator", async () => {
    const s = await apiSession();
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(201);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_B })).status).toBe(201);
    const third = await postRun(s.token, { repo: "acme/gopher", sha: SHA_C });
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: string }).error).toContain("already waiting");
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 2 });
  });

  test("an account allows one running job: the second token run waits for the first", async () => {
    boot({ limits: { ...DEFAULT_LIMITS, accountRunning: 1 } });
    const s = await apiSession();
    const first = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A }));
    clock += 1_000;
    const second = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_B }));
    const job = (await claim()).job!;
    expect(job.id).toBe(first.id);
    expect((await claim()).res.status).toBe(204);
    expect((await finish(job)).status).toBe(200);
    expect((await claim()).job!.id).toBe(second.id);
  });

  test("an identical active run is returned (200); a different command for the same commit is a 409", async () => {
    const s = await apiSession();
    const first = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make test" });
    expect(first.status).toBe(201);
    const again = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make test" });
    expect(again.status).toBe(200);
    expect((await created(again)).id).toBe((await created(first)).id);
    const different = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make other" });
    expect(different.status).toBe(409);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
  });

  test("a PR run for the same commit is reused only when no command is asked for", async () => {
    const s = await apiSession();
    expect((await hook(pullRequest("opened", SHA_B))).status).toBe(200);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_B, command: "make" })).status).toBe(409);
    expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_B })).status).toBe(200);
  });

  test("a PR webhook does not reuse an active API run with a custom command", async () => {
    const s = await apiSession();
    const apiRun = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make test" }));
    const res = await hook(pullRequest("opened", SHA_A));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "conflict" });
    expect(db.query<{ id: string; command: string | null; pr: number | null }, []>("SELECT id, command, pr FROM runs").all()).toEqual([
      { id: apiRun.id, command: "make test", pr: null },
    ]);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM run_prs WHERE run_id = ?").get(apiRun.id)).toEqual({ n: 0 });
  });

  test("a PR synchronize answered conflict cancels the superseded head before returning", async () => {
    const s = await apiSession();
    const oldHead = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    const newHead = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_B, command: "echo custom" }));
    const res = await hook(pullRequest("synchronize", SHA_B, 7));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "conflict" });
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(oldHead.runId)).toEqual({ status: "cancelled" });
    expect(commandOf(newHead.id)).toEqual({ command: "echo custom", pr: null, sha: SHA_B });
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(newHead.id)).toEqual({ status: "queued" });
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([{ sha: SHA_B }]);
    expect((await claim()).job).toMatchObject({ id: newHead.id, sha: SHA_B });
  });

  test("a PR synchronize conflict also cancels a running superseded head", async () => {
    const s = await apiSession();
    const oldHead = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    const running = (await claim()).job!;
    expect(running.id).toBe(oldHead.runId);
    const newHead = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_B, command: "echo custom" }));
    const res = await hook(pullRequest("synchronize", SHA_B, 7));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "conflict" });
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(oldHead.runId)).toEqual({ status: "cancelled" });
    expect((await req("/internal/heartbeat", { json: { id: oldHead.runId, lease: running.lease } })).status).toBe(409);
    expect((await claim()).job).toMatchObject({ id: newHead.id, sha: SHA_B });
  });

  test("a PR synchronize answered debt cancels the superseded head before returning", async () => {
    boot({ credits: { backOfQueue: -50, refuse: -100 } });
    await apiSession();
    const oldHead = (await (await hook(pullRequest("opened", SHA_A, 7))).json()) as { runId: string };
    db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES ('old', ?, 'Acme/Gopher', ?, 1, 'passed', 1)", [GO_REPO.id, SHA_C]);
    db.run("INSERT INTO fish_orders(run_id, state, seconds) VALUES ('old', 'closed', 500)");
    const res = await hook(pullRequest("synchronize", SHA_B, 7));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: "debt" });
    expect(db.query("SELECT status FROM runs WHERE id = ?").get(oldHead.runId)).toEqual({ status: "cancelled" });
    expect(db.query("SELECT sha, status, pr FROM runs WHERE sha = ?").all(SHA_B)).toEqual([{ sha: SHA_B, status: "error", pr: 7 }]);
    expect(db.query<{ sha: string }, []>("SELECT sha FROM runs WHERE status IN ('queued', 'running')").all()).toEqual([]);
    expect((await claim()).job).toBeNull();
  });

  test("a UI run does not reuse an active API run with a custom command", async () => {
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const apiRun = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make test" }));
    const res = await req("/api/runs", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
    expect(res.status).toBe(409);
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 1 });
    expect(commandOf(apiRun.id)).toEqual({ command: "make test", pr: null, sha: SHA_A });
  });

  test("is refused while the operator has paused OpenCI and the debt line still applies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-api-stop-"));
    const stop = join(dir, "stop");
    try {
      boot({ stopFile: stop });
      const s = await apiSession();
      writeFileSync(stop, "");
      expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(503);
      rmSync(stop);
      expect((await postRun(s.token, { repo: "acme/gopher", sha: SHA_A })).status).toBe(201);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    boot({ credits: { backOfQueue: -50, refuse: -100 } });
    const s = await apiSession();
    db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES ('old', ?, 'Acme/Gopher', ?, 1, 'passed', 1)", [GO_REPO.id, SHA_C]);
    db.run("INSERT INTO fish_orders(run_id, state, seconds) VALUES ('old', 'closed', 500)");
    const res = await postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    expect(res.status).toBe(402);
  });

  test("a run whose owner is deleted during resolve is refused and not attributed to a new user with the reused id", async () => {
    github.logins.get("code-other")!.repos = [GO_REPO];
    const a = await apiSession();
    github.heads.set(`${GO_REPO.id}:main`, SHA_A);
    const resolveGate = github.deferResolve("main");
    const pending = postRun(a.token, { repo: "acme/gopher" });
    await resolveGate.entered;
    expect((await req("/api/delete-account", { cookie: a.cookie, csrf: a.csrf, json: {} })).status).toBe(200);
    const c = await session("code-other");
    expect(db.query("SELECT id, email FROM users").all()).toEqual([{ id: 1, email: "other@example.com" }]);
    resolveGate.release();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid API token" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
    expect(((await (await req("/api/runs", { cookie: c.cookie })).json()) as { runs: unknown[] }).runs).toEqual([]);
    expect((await req("/api/repos", { cookie: c.cookie, csrf: c.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    expect((await claim()).res.status).toBe(204);
  });

  // #339 회귀: resolve 를 기다리는 동안 다른 관리자가 이름이 바뀐 저장소를 활성화하면,
  // 오래된 스냅샷으로 run 을 큐잉하지 않고 403 으로 거절한다. 현재 이름의 새 run 은 티켓을 받는다.
  test("an in-flight token run is refused when another admin enables the renamed repository during resolve", async () => {
    bootPublic();
    github.logins.get("code-other")!.repos = [{ ...GO_REPO, fullName: "Acme/renamed" }];
    const s = await apiSession();
    github.names.set(GO_REPO.id, "Acme/renamed");
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    await held.entered;
    const other = await session("code-other");
    expect((await req("/api/repos", { cookie: other.cookie, csrf: other.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    expect(db.query("SELECT full_name, enabled_by FROM repos WHERE id = ?").get(GO_REPO.id)).toEqual({ full_name: "Acme/renamed", enabled_by: 2 });
    held.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This repository is not enabled by you" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });

    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    github.heads.set(`${GO_REPO.id}:${SHA_B}`, SHA_B);
    expect((await postRun(otherToken, { repo: "acme/renamed", sha: SHA_B })).status).toBe(201);
    expect(db.query("SELECT repo, user_id, status FROM runs").all()).toEqual([{ repo: "Acme/renamed", user_id: 2, status: "queued" }]);
    const ledger = new FishLedger(db, new Store(db, config, () => clock), () => clock);
    expect(ledger.next()).toMatchObject({ repo: "Acme/renamed", user_id: 2 });
  });

  test("a token run whose repository its owner renamed during resolve queues under the current name and gets a ticket", async () => {
    bootPublic();
    const s = await apiSession();
    github.heads.set(`${GO_REPO.id}:${SHA_A}`, SHA_A);
    const held = github.deferResolve(SHA_A);
    const pending = postRun(s.token, { repo: "acme/gopher", sha: SHA_A });
    await held.entered;
    github.logins.get("code-jimin")!.repos = [{ ...GO_REPO, fullName: "Acme/renamed" }];
    github.names.set(GO_REPO.id, "Acme/renamed");
    expect((await req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } })).status).toBe(200);
    held.release();
    const res = await pending;
    expect(res.status).toBe(201);
    const { id } = await created(res);
    expect(db.query("SELECT repo, user_id, status FROM runs WHERE id = ?").get(id)).toEqual({ repo: "Acme/renamed", user_id: 1, status: "queued" });
    const ledger = new FishLedger(db, new Store(db, config, () => clock), () => clock);
    expect(ledger.next()).toMatchObject({ id, repo: "Acme/renamed" });
  });
});

describe("GET /api/runs/:id with a token", () => {
  test("reports status, exit code, log and times; the log is the sanitized stored one", async () => {
    const s = await apiSession();
    const { id } = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A, command: "make" }));
    const queued = await bearer(`/api/runs/${id}`, s.token);
    expect(queued.status).toBe(200);
    expect(await queued.json()).toEqual({ status: "queued", exitCode: null, log: "", startedAt: null, finishedAt: null });

    const job = (await claim()).job!;
    const startedAt = clock;
    expect(await (await bearer(`/api/runs/${id}`, s.token)).json()).toMatchObject({ status: "running", exitCode: null, startedAt, finishedAt: null });
    clock += 7_000;
    const done = await req("/internal/complete", { json: { id: job.id, lease: job.lease, status: "passed", log: `\x1b[32mok\x1b[0m token=${WORKER_TOKEN}\n` } });
    expect(done.status).toBe(200);
    const body = (await (await bearer(`/api/runs/${id}`, s.token)).json()) as Record<string, unknown>;
    expect(body).toEqual({ status: "passed", exitCode: 0, log: sanitizeLog(`\x1b[32mok\x1b[0m token=${WORKER_TOKEN}\n`, [WORKER_TOKEN]), startedAt, finishedAt: startedAt + 7_000 });
    expect(String(body.log)).not.toContain(WORKER_TOKEN);
    expect(Object.keys(body)).not.toContain("command");
  });

  test("failed and errored runs have no known exit code, and a no-tests error carries its flag", async () => {
    const s = await apiSession();
    const results: [string, string, string][] = [["failed", "a", "FAIL"], ["error", "b", "no-tests: nothing to run"]];
    for (const [status, sha, log] of results) {
      const { id } = await created(await postRun(s.token, { repo: "acme/gopher", sha: sha.repeat(40) }));
      const job = (await claim()).job!;
      await req("/internal/complete", { json: { id: job.id, lease: job.lease, status, log } });
      const body = (await (await bearer(`/api/runs/${id}`, s.token)).json()) as Record<string, unknown>;
      expect(body).toMatchObject({ status, exitCode: null, log });
      expect(body.noTests).toBe(status === "error" ? true : undefined);
    }
  });

  test("only the owner sees a run; unknown and malformed ids are 404", async () => {
    const s = await apiSession();
    const other = await session("code-other");
    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    const { id } = await created(await postRun(s.token, { repo: "acme/gopher", sha: SHA_A }));
    expect((await bearer(`/api/runs/${id}`, otherToken)).status).toBe(404);
    for (const bad of ["nope", "00000000-0000-0000-0000-000000000000", "%00"]) expect((await bearer(`/api/runs/${bad}`, s.token)).status, bad).toBe(404);
    expect((await bearer(`/api/runs/${id}`, s.token)).status).toBe(200);
  });
});

// 저장소 이름 규칙(#488, #489, #492, #493, #494): 이름은 GitHub 에 직접 물어 받은 답으로만 바뀌고, 순서를 알 수 없으면 다시 묻는다.
describe("one rule decides the current name of a renamed repository", () => {
  const OLD = "Acme/Gopher";
  const NEW = "acme/renamed";
  // 한 시험에서 run 을 여러 개 만들므로 동시 실행 한도에 걸리지 않게 한다.
  const limits = { ...PUBLIC_LIMITS, accountActive: 20, repoActive: 20 };
  const modes = {
    public: () => bootPublic({ limits }),
    "both names listed": () => boot({ limits, allowlist: parseAllowlist("acme/gopher:go,acme/renamed:go") }),
    "new name not listed": () => boot({ limits }),
  };
  type Mode = keyof typeof modes;
  const allowed = (mode: Mode) => mode !== "new name not listed";
  const storedName = () => db.query<{ full_name: string }, [number]>("SELECT full_name FROM repos WHERE id = ?").get(GO_REPO.id)?.full_name;
  const activePrRuns = (pr: number) => db.query<{ n: number }, [number]>("SELECT COUNT(*) n FROM runs WHERE pr = ? AND status IN ('queued', 'running')").get(pr)!.n;
  const rename = () => void github.names.set(GO_REPO.id, NEW);

  // GitHub 이 답을 이미 정한 뒤 그 답이 늦게 도착하게 한다.
  function holdAnswer(method: "resolve" | "repositories" | "currentName") {
    const entered = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const target = github as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = target[method]!.bind(github);
    target[method] = async (...args) => {
      target[method] = real;
      github.heldNames = [];
      const answer = await real(...args);
      const names = github.heldNames;
      github.heldNames = null;
      entered.resolve();
      await go.promise;
      for (const [repoId, fullName] of names) github.heard(repoId, fullName);
      return answer;
    };
    return { entered: entered.promise, release: go.resolve };
  }

  type S = Awaited<ReturnType<typeof apiSession>>;
  const enable = (s: Auth) => req("/api/repos", { cookie: s.cookie, csrf: s.csrf, json: { repoId: GO_REPO.id } });
  const uiRun = (s: Auth, sha: string) => submit(s, GO_REPO, sha);
  const requests: Record<string, (s: S) => Promise<Response>> = {
    enable,
    "UI run": (s) => uiRun(s, SHA_A),
    "API run": (s) => postRun(s.token, { repo: "acme/gopher", sha: SHA_A }),
    "PR opened": () => hook(pullRequest("opened", SHA_A, 7), { delivery: "held-delivery" }),
  };
  const adopters: Record<string, (s: S) => Promise<Response>> = {
    enable,
    "UI run": (s) => uiRun(s, SHA_B),
    "API run": (s) => postRun(s.token, { repo: "acme/gopher", sha: SHA_B }),
    "PR opened": () => hook(pullRequest("opened", SHA_B, 8, { fullName: NEW })),
    "PR closed": () => hook(pullRequest("closed", SHA_B, 8, { fullName: NEW })),
  };
  const overlaps = (Object.keys(modes) as Mode[]).flatMap((mode) =>
    Object.keys(requests).flatMap((late) => Object.keys(adopters).map((first) => [mode, late, first] as [Mode, string, string])));

  test.each(overlaps)("%s: a late %s answer from before the rename does not undo the name seen by %s", async (mode, late, first) => {
    modes[mode]();
    const s = await apiSession();
    const held = holdAnswer("resolve");
    const pending = requests[late]!(s);
    await held.entered;
    rename();
    const between = await adopters[first]!(s);
    held.release();
    const res = await pending;
    await app.settle();
    if (!allowed(mode)) {
      expect(storedName()).toBe(OLD);
      expect(db.query("SELECT COUNT(*) n FROM runs WHERE repo = ? OR sha = ?").get(NEW, SHA_B)).toEqual({ n: 0 });
      return;
    }
    expect(between.status).toBeLessThan(300);
    expect(res.status).toBeLessThan(300);
    expect(storedName()).toBe(NEW);
    if (late === "PR opened") expect(activePrRuns(7)).toBe(1);
    expect((await postRun(s.token, { repo: NEW, sha: SHA_C })).status).toBe(201);
    expect(db.query("SELECT COUNT(*) n FROM runs WHERE status = 'queued' AND repo <> ?").get(NEW)).toEqual({ n: 0 });
  });

  const events = ["enable", "rename", "UI run", "API run", "PR opened", "PR closed"] as const;
  const orders = (rest: readonly string[]): string[][] => (rest.length === 0 ? [[]] : rest.flatMap((e) => orders(rest.filter((x) => x !== e)).map((o) => [e, ...o])));

  test.each(Object.keys(modes) as Mode[])("%s: every order of enable, rename, UI run, API run, PR opened and PR closed ends correctly", async (mode) => {
    for (const order of orders(events)) {
      const at = order.join(" > ");
      db.close();
      github.names.clear();
      github.pullStates.clear();
      modes[mode]();
      const s = await session();
      const token = ((await (await createToken(s)).json()) as TokenBody).token;
      const now = { enabled: false, renamed: false, closed: false };
      for (const event of order) {
        const usable = !now.renamed || allowed(mode);
        const live = now.renamed ? NEW : "acme/gopher";
        if (event === "rename") {
          rename();
          now.renamed = true;
        } else if (event === "enable") {
          expect((await enable(s)).status, at).toBe(usable ? 200 : 403);
          now.enabled = usable;
        } else if (event === "UI run") {
          expect((await uiRun(s, SHA_A)).status, at).toBe(!usable ? 403 : now.enabled ? 201 : 409);
        } else if (event === "API run") {
          const res = await postRun(token, { repo: storedName() ?? live, sha: SHA_B });
          expect(res.status, at).toBe(usable && now.enabled ? 201 : 403);
        } else if (event === "PR opened") {
          const body = await (await hook(pullRequest("opened", SHA_C, 7, { fullName: live }))).json();
          expect(body, at).toEqual(!usable || !now.enabled ? { ignored: "repository" } : now.closed ? { ignored: "closed" } : { runId: expect.any(String), created: true });
        } else {
          github.pullStates.set(GO_REPO.id + ":7", "closed");
          now.closed = true;
          expect((await hook(pullRequest("closed", SHA_C, 7, { fullName: live }))).status, at).toBe(200);
          expect(activePrRuns(7), at).toBe(0);
        }
        await app.settle();
        if (now.closed) expect(activePrRuns(7), at).toBe(0);
        if (!allowed(mode)) expect([undefined, OLD], at).toContain(storedName());
      }
    }
  }, 60_000);

  const closeNames: [Mode, string, string][] = (["public", "both names listed", "new name not listed"] as Mode[]).flatMap((mode) =>
    [["old", "acme/gopher"], ["new", NEW]].map(([label, name]) => [mode, label!, name!] as [Mode, string, string]));
  test.each(closeNames)("%s: a close under the %s name cancels the pull request run (#488)", async (mode, _label, fullName) => {
    modes[mode]();
    await enableOnly();
    await hook(pullRequest("opened", SHA_A));
    expect(activePrRuns(7)).toBe(1);
    rename();
    expect(await (await hook(pullRequest("closed", SHA_A, 7, { fullName }))).json()).toEqual({ cancelled: true });
    expect(activePrRuns(7)).toBe(0);
    expect((await claim()).job).toBeNull();
  });

  test("a close under the new name during a reopened delivery leaves no run for the closed pull request (#488)", async () => {
    modes["both names listed"]();
    await enableOnly();
    await hook(pullRequest("opened", SHA_A));
    await hook(pullRequest("closed", SHA_A));
    const held = holdAnswer("resolve");
    const reopened = hook(pullRequest("reopened", SHA_A));
    await held.entered;
    rename();
    github.pullStates.set(GO_REPO.id + ":7", "closed");
    expect(await (await hook(pullRequest("closed", SHA_A, 7, { fullName: NEW }))).json()).toEqual({ cancelled: true });
    held.release();
    expect(await (await reopened).json()).toEqual({ ignored: "closed" });
    expect(activePrRuns(7)).toBe(0);
  });

  test("a late close with the old name keeps the adopted name (#489)", async () => {
    bootPublic();
    const s = await apiSession();
    await hook(pullRequest("opened", SHA_A));
    rename();
    expect((await uiRun(s, SHA_B)).status).toBe(201);
    expect(await (await hook(pullRequest("closed", SHA_A))).json()).toEqual({ cancelled: true });
    expect(storedName()).toBe(NEW);
    expect((await postRun(s.token, { repo: NEW, sha: SHA_C })).status).toBe(201);
  });

  test("a late name answer asked for by a close does not undo a newer name", async () => {
    modes.public();
    const s = await apiSession();
    await hook(pullRequest("opened", SHA_A));
    rename();
    const held = holdAnswer("currentName");
    expect(await (await hook(pullRequest("closed", SHA_A, 7, { fullName: NEW }))).json()).toEqual({ cancelled: true });
    await held.entered;
    github.names.set(GO_REPO.id, "acme/third");
    expect((await uiRun(s, SHA_B)).status).toBe(201);
    held.release();
    await app.settle();
    expect(storedName()).toBe("acme/third");
  });

  const pendingChecks = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM pending_name_checks").get()!.n;
  test.each(["closed", "labeled"])("a %s event under the new name during a GitHub outage is followed after a restart", async (action) => {
    modes.public();
    const s = await apiSession();
    rename();
    github.failResolve = true;
    expect((await hook(pullRequest(action, SHA_A, 7, { fullName: NEW }))).status).toBe(200);
    await app.settle();
    expect(storedName()).toBe(OLD);
    expect(pendingChecks()).toBe(1);
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    github.failResolve = false;
    app.tick();
    await app.settle();
    expect(storedName()).toBe(OLD);
    clock += 30_000;
    app.tick();
    await app.settle();
    expect(storedName()).toBe(NEW);
    expect(pendingChecks()).toBe(0);
    expect((await postRun(s.token, { repo: NEW, sha: SHA_B })).status).toBe(201);
  });

  test("a stopping server leaves the remaining name checks for the next start", async () => {
    modes.public();
    await apiSession();
    await enableFor("code-jimin", OTHER_REPO);
    rename();
    github.names.set(OTHER_REPO.id, "acme/other-new");
    const held = holdAnswer("currentName");
    await hook(pullRequest("closed", SHA_A, 7, { fullName: NEW }));
    await held.entered;
    await hook(pullRequest("closed", SHA_A, 7, { repoId: OTHER_REPO.id, fullName: "acme/other-new" }));
    app.stop();
    held.release();
    await app.settle();
    expect(pendingChecks()).toBe(1);
    app = createApp({ config, db, github, now: () => clock, log: (m) => logs.push(m) });
    app.tick();
    await app.settle();
    expect(pendingChecks()).toBe(0);
  });

  test("a synchronize whose commit is missing still follows the rename", async () => {
    modes.public();
    const s = await apiSession();
    rename();
    github.missingRef = 422;
    expect(await (await hook(pullRequest("synchronize", SHA_A, 7, { fullName: NEW }))).json()).toEqual({ ignored: "stale" });
    github.missingRef = null;
    await app.settle();
    expect(storedName()).toBe(NEW);
    expect((await postRun(s.token, { repo: NEW, sha: SHA_B })).status).toBe(201);
  });

  test("an answer asked for before the rename event does not finish its name check", async () => {
    modes.public();
    const s = await apiSession();
    const held = holdAnswer("resolve");
    const pending = postRun(s.token, { repo: OLD, sha: SHA_A });
    await held.entered;
    rename();
    github.failResolve = true;
    await hook(pullRequest("closed", SHA_B, 8, { fullName: NEW }));
    await app.settle();
    held.release();
    expect((await pending).status).toBe(201);
    expect(pendingChecks()).toBe(1);
    github.failResolve = false;
    clock += 30_000;
    app.tick();
    await app.settle();
    expect(storedName()).toBe(NEW);
  });

  test.each(["API run", "UI run", "enable"])("an unlisted name seen by %s keeps a late listed answer from starting a run", async (first) => {
    modes["new name not listed"]();
    const s = await apiSession();
    const held = holdAnswer("resolve");
    const pending = requests["PR opened"]!(s);
    await held.entered;
    rename();
    expect((await adopters[first]!(s)).status).toBe(403);
    held.release();
    expect(await (await pending).json()).toEqual({ ignored: "repository" });
    expect(db.query("SELECT COUNT(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  const startedFor = (sha: string) => db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ?").get(sha)!.n;

  test("an unlisted second listing counts while the enable that saw it is asking again", async () => {
    modes["new name not listed"]();
    const s = await apiSession();
    const held = holdAnswer("resolve");
    const pending = requests["PR opened"]!(s);
    await held.entered;
    let again: ReturnType<typeof holdAnswer> | undefined;
    const asking = Promise.withResolvers<void>();
    const before = github.repositoriesCalls;
    github.repositoriesHook = (_token, call) => {
      if (call !== before + 2) return;
      rename();
      again = holdAnswer("resolve");
      void again.entered.then(asking.resolve);
    };
    const enabling = enable(s);
    await asking.promise;
    held.release();
    expect(await (await pending).json()).toEqual({ ignored: "repository" });
    again!.release();
    // 다시 묻는 동안에도 다른 이름의 답이 와서, 켜지 않고 다시 시도하게 한다.
    expect((await enabling).status).toBe(409);
    expect(startedFor(SHA_A)).toBe(0);
  });

  test("an unlisted resolve answer counts while the enable's second listing is in flight", async () => {
    modes["new name not listed"]();
    const s = await apiSession();
    const held = holdAnswer("resolve");
    const pending = requests["PR opened"]!(s);
    await held.entered;
    const listing = gate();
    const before = github.repositoriesCalls;
    github.repositoriesHook = async (_token, call) => {
      if (call !== before + 2) return;
      listing.enter();
      await listing.released;
    };
    github.resolveHook = rename;
    const enabling = enable(s);
    await listing.entered;
    held.release();
    expect(await (await pending).json()).toEqual({ ignored: "repository" });
    listing.leave();
    expect((await enabling).status).toBe(403);
    expect(startedFor(SHA_A)).toBe(0);
  });

  test("an unlisted answer that could not be ordered still counts for a later answer", async () => {
    modes["new name not listed"]();
    const s = await apiSession();
    const heldPr = holdAnswer("resolve");
    const pr = requests["PR opened"]!(s);
    await heldPr.entered;
    rename();
    const heldApi = holdAnswer("resolve");
    const api = postRun(s.token, { repo: OLD, sha: SHA_C });
    await heldApi.entered;
    github.names.set(GO_REPO.id, OLD);
    expect((await uiRun(s, SHA_B)).status).toBe(201);
    rename();
    const again = holdAnswer("resolve");
    heldApi.release();
    await again.entered;
    heldPr.release();
    expect(await (await pr).json()).toEqual({ ignored: "repository" });
    again.release();
    await api;
    expect([startedFor(SHA_A), startedFor(SHA_C)]).toEqual([0, 0]);
  });

  test.each([["UI run", 201], ["enable", 200]] as const)("a late unlisted listing does not refuse %s of a repository whose current name is listed", async (late, status) => {
    modes["both names listed"]();
    const s = await apiSession();
    github.names.set(GO_REPO.id, "acme/not-listed");
    const held = holdAnswer("repositories");
    const pending = requests[late]!(s);
    await held.entered;
    rename();
    expect((await postRun(s.token, { repo: OLD, sha: SHA_B })).status).toBe(201);
    held.release();
    expect((await pending).status).toBe(status);
    expect(storedName()).toBe(NEW);
  });

  test("an unlisted name seen while the pull request is being read stops its run", async () => {
    modes["new name not listed"]();
    const s = await apiSession();
    const wait = github.deferPullHead(SHA_A);
    const pending = requests["PR opened"]!(s);
    await wait.entered;
    rename();
    expect((await postRun(s.token, { repo: OLD, sha: SHA_B })).status).toBe(403);
    wait.release();
    expect(await (await pending).json()).toEqual({ ignored: "repository" });
    expect(startedFor(SHA_A)).toBe(0);
  });

  test("a late unlisted answer does not drop a pull request whose current name is listed", async () => {
    modes["both names listed"]();
    const s = await apiSession();
    github.names.set(GO_REPO.id, "acme/not-listed");
    const held = holdAnswer("resolve");
    const pending = requests["PR opened"]!(s);
    await held.entered;
    rename();
    expect((await uiRun(s, SHA_B)).status).toBe(201);
    held.release();
    expect(await (await pending).json()).toEqual({ runId: expect.any(String), created: true });
    expect(storedName()).toBe(NEW);
  });

  test("an answer that confirms the stored name also outranks a late different answer", async () => {
    modes.public();
    const s = await apiSession();
    rename();
    const held = holdAnswer("resolve");
    const pending = requests["API run"]!(s);
    await held.entered;
    github.names.set(GO_REPO.id, OLD);
    expect((await uiRun(s, SHA_B)).status).toBe(201);
    held.release();
    expect((await pending).status).toBe(201);
    expect(storedName()).toBe(OLD);
  });

  test("a pull request delivery that cannot order the names is redelivered instead of lost (#492)", async () => {
    bootPublic();
    await enableOnly();
    // 물을 때마다 다른 요청이 그 사이 다른 이름을 반영해, 다시 물어도 순서를 알 수 없다.
    let asked = 0;
    github.resolveHook = async (_repo, ref) => {
      if (ref !== SHA_A || ++asked > 2) return;
      github.names.set(GO_REPO.id, "acme/other-" + asked);
      expect((await hook(pullRequest("opened", SHA_B, 8, { fullName: "acme/other-" + asked }))).status).toBe(200);
      github.names.set(GO_REPO.id, NEW);
    };
    const delivery = "unordered-delivery";
    expect((await hook(pullRequest("opened", SHA_A), { delivery })).status).toBe(502);
    expect(asked).toBe(2);
    expect(activePrRuns(7)).toBe(0);
    expect(await (await hook(pullRequest("opened", SHA_A), { delivery })).json()).toEqual({ runId: expect.any(String), created: true });
    expect(activePrRuns(7)).toBe(1);
    expect(storedName()).toBe(NEW);
  });

  test("an enable stores the name of its second listing when the rename follows resolve (#493)", async () => {
    bootPublic();
    const s = await session();
    const held = holdAnswer("resolve");
    const pending = enable(s);
    await held.entered;
    rename();
    held.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ repo: { fullName: NEW } });
    expect(storedName()).toBe(NEW);
    const token = ((await (await createToken(s)).json()) as TokenBody).token;
    expect((await postRun(token, { repo: NEW, sha: SHA_A })).status).toBe(201);
  });

  test("a UI run that fails at GitHub keeps the stored name (#494)", async () => {
    bootPublic();
    const s = await apiSession();
    const held = holdAnswer("repositories");
    const pending = uiRun(s, SHA_A);
    await held.entered;
    rename();
    expect((await hook(pullRequest("opened", SHA_B, 7, { fullName: NEW }))).status).toBe(200);
    expect(storedName()).toBe(NEW);
    github.failResolve = true;
    held.release();
    expect((await pending).status).toBe(502);
    github.failResolve = false;
    expect(storedName()).toBe(NEW);
    expect((await postRun(s.token, { repo: NEW, sha: SHA_C })).status).toBe(201);
  });

  test("a rename gives no access to a repository enabled by another account", async () => {
    bootPublic();
    const s = await apiSession();
    github.logins.get("code-other")!.repos = [FORK_REPO];
    const other = await enableFor("code-other", FORK_REPO);
    const otherToken = ((await (await createToken(other)).json()) as TokenBody).token;
    // 다른 계정의 저장소가 이 저장소의 옛 이름을 가져간다.
    rename();
    github.names.set(FORK_REPO.id, OLD);
    expect((await postRun(otherToken, { repo: FORK_REPO.fullName, sha: SHA_A })).status).toBe(201);
    expect((await postRun(otherToken, { repo: NEW, sha: SHA_B })).status).toBe(403);
    expect((await uiRun(other, SHA_B)).status).toBe(404);
    expect((await postRun(s.token, { repo: OLD, sha: SHA_C })).status).toBe(201);
    expect(db.query("SELECT repo_id, repo, user_id FROM runs ORDER BY rowid").all()).toEqual([
      { repo_id: FORK_REPO.id, repo: OLD, user_id: 2 },
      { repo_id: GO_REPO.id, repo: NEW, user_id: 1 },
    ]);
  });
});
