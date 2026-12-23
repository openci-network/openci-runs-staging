import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createApp } from "./app";
import { PUBLIC_LIMITS, parseAllowlist, type Config } from "./config";
import { openDb } from "./db";
import { GitHub } from "./github";

// 진짜 GitHub 클라이언트로, 한 요청이 GitHub 에서 이름을 읽은 순간부터 그 이름이 다른 요청의 순서에 드는지 본다(#488, #489, #492, #493, #494).
const ORIGIN = "https://openci.test";
const [A, B, C, MAIN] = ["a", "b", "c", "d"].map((x) => x.repeat(40)) as [string, string, string, string];
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
let db: Database;
afterEach(() => db.close());

async function world(publicRepos: boolean) {
  const gh = { name: "acme/old", failChecks: false, renameAt: null as null | { match: string; name: string } };
  let clock = 1_700_000_000_000;
  let hold: { match: string; skip: number; entered: () => void; go: Promise<void> } | null = null;
  const answer = (url: string, method: string): Response => {
    if (gh.renameAt && url.includes(gh.renameAt.match)) gh.name = gh.renameAt.name;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const repo = { id: 42, full_name: gh.name, private: false, default_branch: "main", permissions: { admin: true } };
    if (url.endsWith("/login/oauth/access_token")) return json({ access_token: "tok", token_type: "bearer" });
    if (url.includes("/user/emails")) return json([{ email: "a@example.com", primary: true, verified: true }]);
    if (url.includes("/user/installations?")) return json({ installations: [{ id: 5, app_id: 1, account: { login: "acme", type: "Organization" }, suspended_at: null }] });
    if (url.includes("/user/installations/5/repositories")) return json({ repositories: [repo] });
    if (url.endsWith("/user")) return json({ id: 1001 });
    if (url.endsWith("/access_tokens")) return json({ token: "inst", repositories: [repo] }, 201);
    if (url.endsWith("/repositories/42")) return json(repo);
    if (url.includes("/commits/")) return new Response(url.endsWith("/main") ? MAIN : url.slice(-40));
    if (url.includes("/pulls/")) return json({ state: "open", head: { sha: A }, base: { repo } });
    if (url.includes("/check-runs")) return gh.failChecks ? new Response("", { status: 502 }) : json({ id: 9 }, method === "POST" ? 201 : 200);
    throw new Error("unexpected " + url);
  };
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const res = answer(url, init?.method ?? "GET");
    if (hold && url.includes(hold.match) && hold.skip-- === 0) {
      const { entered, go } = hold;
      hold = null;
      entered();
      await go;
    }
    return res;
  }) as typeof fetch;
  // GitHub 이 이미 만든 응답이 늦게 도착하게 한다.
  const holdOn = (match: string, skip = 0) => {
    const entered = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    hold = { match, skip, entered: entered.resolve, go: go.promise };
    return { entered: entered.promise, release: go.resolve };
  };
  const github = { appId: "1", clientId: "c", clientSecret: "secret", privateKey, slug: "openci", webhookSecret: "hook" };
  const config: Config = {
    port: 0, origin: ORIGIN, dbPath: ":memory:", allowlist: publicRepos ? new Set() : parseAllowlist("acme/old:go"), publicRepos, stopFile: null, workerToken: "w".repeat(40),
    github, limits: { ...PUBLIC_LIMITS, accountActive: 20, repoActive: 20 }, jobTimeoutSec: 600, leaseTtlMs: 60_000, sessionTtlMs: 8 * 3_600_000,
  };
  db = openDb(":memory:");
  const app = createApp({ config, db, github: new GitHub({ ...github, origin: ORIGIN }, request), now: () => clock, log: () => {} });
  const call = (path: string, headers: Record<string, string> = {}, json?: unknown) => app.fetch(new Request("http://127.0.0.1" + path, {
    method: json === undefined ? "GET" : "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: json === undefined ? undefined : JSON.stringify(json),
  }));
  const start = await call("/auth/github?lang=en&next=/app/");
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const done = await call("/auth/callback?code=x&state=" + state, { cookie: start.headers.get("set-cookie")!.split(";")[0]! });
  const cookie = done.headers.getSetCookie().find((c) => c.startsWith("__Host-openci_sid_"))!.split(";")[0]!;
  const { csrf } = (await (await call("/api/me", { cookie })).json()) as { csrf: string };
  const auth = { cookie, "x-csrf-token": csrf };
  const { token } = (await (await call("/api/tokens", auth, {})).json()) as { token: string };
  return {
    gh, app, holdOn,
    later: (ms: number) => { clock += ms; },
    enable: () => call("/api/repos", auth, { repoId: 42 }),
    listRepos: () => call("/api/repos", auth),
    apiRun: (repo: string, sha: string) => call("/api/runs", { authorization: "Bearer " + token }, { repo, sha }),
    prOpened: () => {
      const payload = { action: "opened", installation: { id: 5 }, repository: { id: 42, full_name: "acme/old", default_branch: "main" }, pull_request: { number: 7, state: "open", head: { sha: A, repo: { id: 42 } }, base: { repo: { id: 42 } } } };
      const signature = "sha256=" + createHmac("sha256", "hook").update(JSON.stringify(payload)).digest("hex");
      return call("/webhooks/github", { "x-hub-signature-256": signature, "x-github-event": "pull_request", "x-github-delivery": crypto.randomUUID() }, payload);
    },
    storedName: () => db.query<{ full_name: string }, []>("SELECT full_name FROM repos").get()?.full_name,
    runsOf: (sha: string) => db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM runs WHERE sha = ?").get(sha)!.n,
  };
}

describe("a repository name counts from the moment GitHub returns it", () => {
  test("an unlisted name returned with the pull request state stops its run", async () => {
    const w = await world(false);
    await w.enable();
    const held = w.holdOn("/commits/" + A);
    const pr = w.prOpened();
    await held.entered;
    w.gh.name = "acme/unlisted";
    held.release();
    expect(await (await pr).json()).toEqual({ ignored: "repository" });
    expect(w.runsOf(A)).toBe(0);
  });

  test("in public mode a new name returned with the pull request state is stored and used", async () => {
    const w = await world(true);
    await w.enable();
    const held = w.holdOn("/commits/" + A);
    const pr = w.prOpened();
    await held.entered;
    w.gh.name = "acme/new";
    held.release();
    expect(await (await pr).json()).toEqual({ runId: expect.any(String), created: true });
    expect(w.storedName()).toBe("acme/new");
    expect((await w.apiRun("acme/new", B)).status).toBe(201);
  });

  test("an unlisted name in the pull request response itself stops its run", async () => {
    const w = await world(false);
    await w.enable();
    w.gh.renameAt = { match: "/pulls/7", name: "acme/unlisted" };
    expect(await (await w.prOpened()).json()).toEqual({ ignored: "repository" });
    expect(w.runsOf(A)).toBe(0);
  });

  test("in public mode a new name in the pull request response itself is stored and used", async () => {
    const w = await world(true);
    await w.enable();
    w.gh.renameAt = { match: "/pulls/7", name: "acme/new" };
    expect(await (await w.prOpened()).json()).toEqual({ runId: expect.any(String), created: true });
    expect(w.storedName()).toBe("acme/new");
    expect((await w.apiRun("acme/new", B)).status).toBe(201);
  });

  test("an unlisted name in a token response counts while the repository lookup is in flight", async () => {
    const w = await world(false);
    await w.enable();
    const pull = w.holdOn("/pulls/7");
    const pr = w.prOpened();
    await pull.entered;
    w.gh.name = "acme/unlisted";
    const lookup = w.holdOn("/repositories/42");
    const run = w.apiRun("acme/old", B);
    await lookup.entered;
    pull.release();
    expect(await (await pr).json()).toEqual({ ignored: "repository" });
    lookup.release();
    expect((await run).status).toBe(403);
    expect(w.runsOf(A) + w.runsOf(B)).toBe(0);
  });

  test("an unlisted name counts while the request that read it still waits for its commit", async () => {
    const w = await world(false);
    await w.enable();
    const pull = w.holdOn("/pulls/7");
    const pr = w.prOpened();
    await pull.entered;
    w.gh.name = "acme/unlisted";
    const commit = w.holdOn("/commits/" + B);
    const run = w.apiRun("acme/old", B);
    await commit.entered;
    pull.release();
    expect(await (await pr).json()).toEqual({ ignored: "repository" });
    commit.release();
    expect((await run).status).toBe(403);
    expect(w.runsOf(A) + w.runsOf(B)).toBe(0);
  });

  test("an unlisted name returned to a check update stops a waiting pull request", async () => {
    const w = await world(false);
    await w.enable();
    w.gh.failChecks = true;
    expect((await w.apiRun("acme/old", C)).status).toBe(201);
    await w.app.settle();
    const pull = w.holdOn("/pulls/7");
    const pr = w.prOpened();
    await pull.entered;
    w.gh.name = "acme/unlisted";
    w.gh.failChecks = false;
    w.later(1_800_000);
    w.app.tick();
    await w.app.settle();
    // 틱의 정리는 최근에 들은 이름을 지우지 않는다.
    w.later(1_800_000);
    w.app.tick();
    pull.release();
    expect(await (await pr).json()).toEqual({ ignored: "repository" });
    expect(w.runsOf(A)).toBe(0);
  });

  test("a new name in another listing counts for a repository that is being enabled for the first time", async () => {
    const w = await world(true);
    const listing = w.holdOn("/user/installations/5/repositories", 1);
    const enabling = w.enable();
    await listing.entered;
    w.gh.name = "acme/new";
    expect((await w.listRepos()).status).toBe(200);
    listing.release();
    expect(await (await enabling).json()).toMatchObject({ repo: { fullName: "acme/new", enabled: true } });
    expect((await w.apiRun("acme/new", B)).status).toBe(201);
  });
});
