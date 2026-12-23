// Two servers share one database while a deployment replaces the old one. GitHub is a small fake behind the real client.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { GitHub } from "./github";
import { CHECK_LEASE_MS, Store } from "./store";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: privateKey, GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const config = loaded.config;
const SHA = "a".repeat(40);

type Check = { id: number; name: string; head_sha: string; external_id: string; status: string; conclusion: string | null; app: { id: number }; output?: { title: string; summary: string } };
type Step = "before" | "after";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

function world() {
  const dir = mkdtempSync(join(tmpdir(), "openci-checks-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "openci.sqlite");
  const checks: Check[] = [];
  const writes: string[] = [];
  let time = 1_800_000_000_000;
  let nextId = 100;
  let failLists = 0;

  /** Builds one server process: its own connection and client. `pause` holds its writes before or after GitHub applies them. */
  function server(pause?: (method: string, step: Step, stage: string, id: number) => Promise<void> | void, log: (line: string) => void = () => {}) {
    const db = openDb(path);
    cleanups.push(() => db.close());
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname.endsWith("/access_tokens")) return answer({ token: "t" }, 201);
      if (url.pathname === "/repositories/1") return answer({ id: 1, full_name: "o/r", private: false });
      if (method === "GET" && url.pathname === `/repos/o/r/commits/${SHA}/check-runs`) {
        if (failLists > 0) { failLists--; return answer({}, 500); }
        const size = Number(url.searchParams.get("per_page") ?? 30), page = Number(url.searchParams.get("page") ?? 1);
        const all = url.searchParams.get("filter") === "all" ? checks : checks.slice(-1);
        const found = all.filter((c) => c.name === (url.searchParams.get("check_name") ?? c.name) && c.app.id === Number(url.searchParams.get("app_id") ?? c.app.id));
        return answer({ total_count: found.length, check_runs: found.slice((page - 1) * size, page * size) });
      }
      const body = JSON.parse(String(init?.body));
      const stage = body.conclusion ?? body.status;
      const target = method === "POST" ? nextId : Number(url.pathname.split("/").at(-1));
      await pause?.(method, "before", stage, target);
      writes.push(`${method} ${stage}`);
      let check: Check | undefined;
      if (method === "POST") {
        check = { id: nextId++, name: body.name, head_sha: body.head_sha, external_id: body.external_id, status: body.status, conclusion: body.conclusion ?? null, app: { id: 1 }, output: body.output };
        checks.push(check);
      } else {
        check = checks.find((c) => url.pathname.endsWith(`/check-runs/${c.id}`));
        if (!check) return answer({}, 404);
        Object.assign(check, { status: body.status, conclusion: body.conclusion ?? null, output: body.output });
      }
      const sent = { ...check };
      await pause?.(method, "after", stage, target);
      return answer(sent, method === "POST" ? 201 : 200);
    }) as typeof fetch;
    const github = new GitHub({ ...config.github, origin: config.origin }, request, () => time);
    return { db, app: createApp({ config, db, github, now: () => time, log }) };
  }

  const db = openDb(path);
  cleanups.push(() => db.close());
  const store = new Store(db, config, () => time);
  const userId = store.upsertUser("u@example.test", 1);
  store.enableRepo({ id: 1, fullName: "o/r", installationId: 1, defaultBranch: "main" }, userId);
  const queued = store.enqueue({ repo: store.getRepo(1)!, sha: SHA, pr: 1, userId });
  if (!queued.ok) throw new Error("enqueue failed");
  const runId = queued.run.id;
  return {
    path, server, checks, writes, runId,
    status: (status: string, id = runId, log: string | null = null) => db.query("UPDATE runs SET status = ?, log = ? WHERE id = ?").run(status, log, id),
    /** Another run of the same commit. */
    again: () => {
      const next = store.enqueue({ repo: store.getRepo(1)!, sha: SHA, pr: 1, userId });
      if (!next.ok || !next.created) throw new Error("no new run");
      return next.run.id;
    },
    /** A server without this rule sends the result while another one holds the check. */
    oldServerSends: (id: number) => {
      const check = checks.find((c) => c.id === id);
      if (check) Object.assign(check, { status: "completed", conclusion: "success" });
      else checks.push({ id, name: "OpenCI", head_sha: SHA, external_id: runId, status: "completed", conclusion: "success", app: { id: 1 } });
      db.query("UPDATE runs SET check_id = ?, check_stage = 'success' WHERE id = ?").run(id, runId);
    },
    leftover: (id: number, over: Partial<Check> = {}) => checks.push({ id, name: "OpenCI", head_sha: SHA, external_id: runId, status: "queued", conclusion: null, app: { id: 1 }, ...over }),
    saved: () => db.query<{ check_id: number | null; check_stage: string | null }, []>("SELECT check_id, check_stage FROM runs ORDER BY rowid").get()!,
    pass: (ms: number) => { time += ms; },
    failLists: (n: number) => { failLists = n; },
  };
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, open: resolve };
}
const never = new Promise<void>(() => {});

test("two servers that see the same new run create one check", async () => {
  const w = world();
  const reached = gate(), go = gate();
  const hold = async (method: string, step: Step) => { if (method === "POST" && step === "before") { reached.open(); await go.promise; } };
  const a = w.server(hold), b = w.server(hold);
  a.app.tick();
  b.app.tick();
  await reached.promise;
  await Bun.sleep(20); // the other server gets the time to send as well
  go.open();
  await Promise.all([a.app.settle(), b.app.settle()]);
  expect(w.checks).toHaveLength(1);
  w.status("passed");
  a.app.tick();
  b.app.tick();
  await Promise.all([a.app.settle(), b.app.settle()]);
  expect(w.checks).toMatchObject([{ status: "completed", conclusion: "success" }]);
  expect(w.writes).toEqual(["POST queued", "PATCH success"]);
});

test("a slow update of one server does not overwrite the result the other one has", async () => {
  const w = world();
  const reached = gate(), go = gate();
  const slow = w.server(async (_method, step, stage) => { if (stage === "in_progress" && step === "before") { reached.open(); await go.promise; } });
  const other = w.server();
  other.app.tick();
  await other.app.settle();
  w.status("running");
  slow.app.tick();
  await reached.promise;
  w.status("passed");
  other.app.tick();
  await other.app.settle();
  go.open();
  await slow.app.settle();
  expect(w.checks).toMatchObject([{ status: "completed", conclusion: "success" }]);
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "success" });
});

test("a server that dies after creating the check leaves it to the next server", async () => {
  const w = world();
  const created = gate();
  const dying = w.server((method, step) => { if (method === "POST" && step === "after") { created.open(); return never; } });
  const next = w.server();
  dying.app.tick();
  await created.promise;
  next.app.tick();
  await next.app.settle();
  expect(w.writes).toEqual(["POST queued"]); // still held by the dead server
  w.status("passed");
  w.pass(CHECK_LEASE_MS);
  next.app.tick();
  await next.app.settle();
  expect(w.checks).toMatchObject([{ id: 100, status: "completed", conclusion: "success" }]);
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "success" });
});

test("a server that dies before creating the check does not keep the run without one", async () => {
  const w = world();
  const reached = gate();
  const dying = w.server((method, step) => { if (method === "POST" && step === "before") { reached.open(); return never; } });
  const next = w.server();
  dying.app.tick();
  await reached.promise;
  w.pass(CHECK_LEASE_MS);
  next.app.tick();
  await next.app.settle();
  expect(w.checks).toMatchObject([{ id: 100, status: "queued" }]);
});

test("a lost answer to the create request is retried on the same check", async () => {
  const w = world();
  let lost = true;
  const { app } = w.server((method, step) => {
    if (method === "POST" && step === "after" && lost) { lost = false; throw new Error("timeout"); }
  });
  app.tick();
  await app.settle();
  w.pass(600_000);
  app.tick();
  await app.settle();
  expect(w.checks).toMatchObject([{ id: 100, status: "queued" }]);
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "queued" });
});

test("the result also closes an open duplicate made by a server without this rule, and nothing else", async () => {
  const w = world();
  const { app } = w.server();
  app.tick();
  await app.settle();
  w.leftover(7);
  w.leftover(8, { status: "completed", conclusion: "neutral" }); // already closed
  w.leftover(9, { external_id: "another-run" });
  w.leftover(10, { app: { id: 2 } }); // another app may use our name and id
  w.status("failed");
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "failure"], [7, "failure"], [8, "neutral"], [9, null], [10, null]]);
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "failure" });
});

test("an existing check is found behind a full first page", async () => {
  const w = world();
  for (let i = 0; i < 100; i++) w.leftover(1000 + i, { external_id: `other-${i}` });
  w.leftover(7);
  const { app } = w.server();
  app.tick();
  await app.settle();
  expect(w.checks).toHaveLength(101);
  expect(w.saved()).toMatchObject({ check_id: 7, check_stage: "queued" });
});

test("a create that GitHub applies after another server took over does not stay pending", async () => {
  const w = world();
  const reached = gate(), go = gate();
  const slow = w.server(async (method, step) => { if (method === "POST" && step === "before") { reached.open(); await go.promise; } });
  const next = w.server();
  slow.app.tick();
  await reached.promise;
  w.pass(CHECK_LEASE_MS);
  w.status("passed");
  next.app.tick();
  await next.app.settle();
  expect(w.checks).toMatchObject([{ id: 100, conclusion: "success" }]);
  go.open();
  await slow.app.settle();
  expect(w.checks.map((c) => [c.id, c.status, c.conclusion])).toEqual([[100, "completed", "success"], [101, "completed", "success"]]);
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "success" });
  expect(w.writes).toHaveLength(4); // and it stops there
});

test("nor when it lands while the other server is sending the result", async () => {
  const w = world();
  const reached = gate(), go = gate(), sending = gate(), send = gate();
  const slow = w.server(async (method, step) => { if (method === "POST" && step === "before") { reached.open(); await go.promise; } });
  const next = w.server(async (method, step) => { if (method === "POST" && step === "before") { sending.open(); await send.promise; } });
  slow.app.tick();
  await reached.promise;
  w.pass(CHECK_LEASE_MS);
  w.status("passed");
  next.app.tick();
  await sending.promise; // it has already looked for other checks and found none
  go.open();
  await slow.app.settle();
  send.open();
  await next.app.settle();
  w.pass(CHECK_LEASE_MS + 10);
  for (const { app } of [slow, next]) { app.tick(); await app.settle(); }
  expect(w.checks).toHaveLength(2);
  expect(w.checks.every((c) => c.status === "completed" && c.conclusion === "success")).toBe(true);
  const sent = w.writes.length;
  w.pass(CHECK_LEASE_MS + 10);
  for (const { app } of [slow, next]) { app.tick(); await app.settle(); }
  expect(w.writes).toHaveLength(sent);
});

test("runs of one commit keep their own checks", async () => {
  const w = world();
  const { app } = w.server();
  app.tick();
  await app.settle();
  w.status("failed");
  app.tick();
  await app.settle();
  w.checks[0]!.status = "in_progress"; // even an open check of another run is left alone
  const second = w.again();
  app.tick();
  await app.settle();
  w.status("passed", second);
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.external_id, c.status, c.conclusion])).toEqual([
    [100, w.runId, "in_progress", "failure"],
    [101, second, "completed", "success"],
  ]);
});

test("a failed request frees the check, so the result does not wait for the lease", async () => {
  const w = world();
  const { app } = w.server((_method, step, stage) => { if (stage === "queued" && step === "before") throw new Error("GitHub is down"); });
  app.tick();
  await app.settle();
  expect(w.checks).toHaveLength(0);
  w.status("passed");
  app.tick();
  await app.settle();
  expect(w.checks).toMatchObject([{ status: "completed", conclusion: "success" }]);
});

test("a database from before this rule gets the column", async () => {
  const w = world();
  const old = new Database(w.path);
  old.run("ALTER TABLE runs DROP COLUMN check_lease_until");
  old.close();
  const { app } = w.server();
  app.tick();
  await app.settle();
  expect(w.checks).toMatchObject([{ status: "queued" }]);
});

for (const lost of [false, true]) {
  const answer = lost ? "lost" : "late";
  test(`first deployment: a ${answer} create does not stay pending after the old server sent the result`, async () => {
    const w = world();
    const reached = gate(), go = gate();
    const { app } = w.server(async (method, step) => {
      if (method !== "POST") return;
      if (step === "before") { reached.open(); await go.promise; } else if (lost) throw new Error("timeout");
    });
    app.tick();
    await reached.promise;
    w.status("passed");
    w.oldServerSends(7);
    go.open();
    await app.settle();
    app.tick();
    await app.settle();
    expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[7, "success"], [100, "success"]]);
  });

  test(`first deployment: a ${answer} update does not reopen the check the old server finished`, async () => {
    const w = world();
    const reached = gate(), go = gate();
    const { app } = w.server(async (_method, step, stage) => {
      if (stage !== "in_progress") return;
      if (step === "before") { reached.open(); await go.promise; } else if (lost) throw new Error("timeout");
    });
    app.tick();
    await app.settle();
    w.status("running");
    app.tick();
    await reached.promise;
    w.status("passed");
    w.oldServerSends(100);
    go.open();
    await app.settle();
    app.tick();
    await app.settle();
    expect(w.checks).toMatchObject([{ id: 100, status: "completed", conclusion: "success" }]);
    expect(w.writes).toEqual(["POST queued", "PATCH in_progress", "PATCH success"]);
  });
}

test("a database error while taking a check is logged and the next tick sends it", async () => {
  const w = world();
  const lines: string[] = [];
  const { app, db } = w.server(undefined, (line) => lines.push(line));
  db.run("CREATE TEMP TRIGGER locked BEFORE UPDATE OF check_lease_until ON main.runs BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
  app.tick();
  await app.settle();
  expect(w.checks).toHaveLength(0);
  expect(lines).toEqual(["check update stopped: SQLiteError: database is locked"]);
  db.run("DROP TRIGGER locked");
  app.tick();
  await app.settle();
  expect(w.checks).toMatchObject([{ status: "queued" }]);
});

test("checks of another app with our name do not hide ours", async () => {
  const w = world();
  for (let i = 0; i < 1000; i++) w.leftover(1000 + i, { external_id: `other-${i}`, app: { id: 2 } });
  w.leftover(7);
  const { app } = w.server();
  app.tick();
  await app.settle();
  expect(w.checks).toHaveLength(1001);
  expect(w.saved()).toMatchObject({ check_id: 7, check_stage: "queued" });
});

test("a failed cleanup does not send the result again and has retries of its own", async () => {
  const w = world();
  let results = 0, cleanups = 0;
  const { app } = w.server((method, step, stage, id) => {
    if (method !== "PATCH" || step !== "before" || stage !== "success") return;
    if (id === 7 ? ++cleanups <= 9 : ++results <= 9) throw new Error("GitHub refuses");
  });
  const round = async () => { app.tick(); await app.settle(); w.pass(600_000); };
  await round();
  w.leftover(7);
  w.status("passed");
  for (let i = 0; i < 10; i++) await round();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, null]]); // sent on the last try of its budget
  expect(w.saved()).toMatchObject({ check_id: 100, check_stage: "success" });
  for (let i = 0; i < 9; i++) await round();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, "success"]]);
  expect(w.writes.filter((line) => line === "PATCH success")).toHaveLength(2);
  for (let i = 0; i < 3; i++) await round();
  expect([results, cleanups]).toEqual([10, 10]);
});

test("a failed lookup after the result is retried without the result", async () => {
  const w = world();
  const { app } = w.server();
  app.tick();
  await app.settle();
  w.leftover(7);
  w.status("passed");
  w.failLists(1);
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, null]]);
  w.pass(600_000);
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, "success"]]);
  expect(w.writes).toEqual(["POST queued", "PATCH success", "PATCH success"]);
});

test("a new state after a failed cleanup is sent as usual", async () => {
  const w = world();
  const { app } = w.server((_method, step, stage, id) => { if (id === 7 && step === "before" && stage === "cancelled") throw new Error("GitHub refuses"); });
  app.tick();
  await app.settle();
  w.leftover(7);
  w.status("cancelled");
  app.tick();
  await app.settle();
  w.status("passed");
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, "success"]]);
});

test("a cleanup that never works stops after its ten tries", async () => {
  const w = world();
  let cleanups = 0;
  const { app } = w.server((_method, step, _stage, id) => { if (id === 7 && step === "before") { cleanups++; throw new Error("GitHub refuses"); } });
  app.tick();
  await app.settle();
  w.leftover(7);
  w.status("passed");
  for (let i = 0; i < 14; i++) { app.tick(); await app.settle(); w.pass(600_000); }
  expect(cleanups).toBe(10);
  expect(w.writes).toEqual(["POST queued", "PATCH success"]);
});

test("a duplicate GitHub refuses to close does not keep the others open", async () => {
  const w = world();
  const { app } = w.server((_method, step, _stage, id) => { if (id === 7 && step === "before") throw new Error("GitHub refuses"); });
  app.tick();
  await app.settle();
  w.leftover(7);
  w.leftover(8);
  w.status("passed");
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, null], [8, "success"]]);
});

test("the cleanup also closes our own check when something opened it again", async () => {
  const w = world();
  let refuse = true;
  const { app } = w.server((_method, step, _stage, id) => { if (id === 7 && step === "before" && refuse) throw new Error("GitHub refuses"); });
  app.tick();
  await app.settle();
  w.leftover(7);
  w.status("passed");
  app.tick();
  await app.settle();
  Object.assign(w.checks[0]!, { status: "in_progress", conclusion: null });
  refuse = false;
  w.pass(600_000);
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => [c.id, c.conclusion])).toEqual([[100, "success"], [7, "success"]]);
});

test("many duplicates that time out neither outlive the lease nor keep two servers sending", async () => {
  const w = world();
  const closes: number[] = [];
  let results = 0, tickOther = () => {}, longest = 0;
  const slow = async (_method: string, step: Step, stage: string, id: number) => {
    if (step !== "before" || stage !== "success") return;
    if (id >= 100) { results++; return; }
    closes.push(id);
    longest++;
    w.pass(10_000);
    tickOther();
    await Bun.sleep(0);
    throw new Error("timeout");
  };
  const a = w.server(slow), b = w.server(slow);
  a.app.tick();
  await a.app.settle();
  for (let id = 1; id <= 30; id++) w.leftover(id);
  w.status("passed");
  tickOther = () => b.app.tick();
  const perRound: number[] = [];
  for (let round = 0; round < 25; round++) {
    longest = 0;
    a.app.tick();
    await a.app.settle();
    await b.app.settle();
    perRound.push(longest);
    w.pass(600_000);
  }
  expect(results).toBe(1);
  expect(Math.max(...perRound)).toBe(6);
  expect(closes.length).toBe(60);
  expect(w.saved()).toEqual({ check_id: 100, check_stage: "success" });
});

test("a slow lookup still leaves room to close one duplicate per try", async () => {
  const w = world();
  let slow = false;
  const { app } = w.server((_method, step, stage, id) => { if (slow && step === "before" && stage === "success" && id === 100) w.pass(90_000); });
  app.tick();
  await app.settle();
  w.leftover(7);
  w.leftover(8);
  w.status("passed");
  slow = true;
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => c.conclusion)).toEqual(["success", "success", null]);
  w.pass(600_000);
  app.tick();
  await app.settle();
  expect(w.checks.map((c) => c.conclusion)).toEqual(["success", "success", "success"]);
});

const RAN = (total: number, tests: number) => `ok\n[openci-runner] ran 1 of ${total} workflow jobs: test\n${total > 1 ? "[openci-runner] job not run: lint\n" : ""}[openci-runner] tests seen: ${tests}\n`;

test.each([
  ["some jobs ran and tests were counted", RAN(2, 3), "success", "Ran 1 of 2 jobs: test / 2개 중 1개 실행", "- `lint`"],
  ["the only job ran and no test was counted", RAN(1, 0), "success", "No test results found in the log / 로그에서 시험 결과를 찾지 못함", "cannot tell whether tests ran"],
  ["some jobs ran and no test was counted", RAN(2, 0), "neutral", "No test results found in the log / 로그에서 시험 결과를 찾지 못함 · Ran 1 of 2 jobs: test / 2개 중 1개 실행", "- `lint`"],
  ["the scope could not be read", "ok\n[openci-runner] scope: unreadable\n", "neutral", "Unknown which jobs ran / 실행한 범위를 알 수 없음", "could not read"],
])("a pass sends its title and summary to GitHub whatever its colour: %s (#560)", async (_name, log, conclusion, title, summary) => {
  // Once as an update of the queued check, once as a check created already finished.
  for (const queuedFirst of [true, false]) {
    const w = world(), { app } = w.server();
    if (queuedFirst) { app.tick(); await app.settle(); }
    w.status("passed", w.runId, log);
    app.tick();
    await app.settle();
    expect(w.writes.at(-1)).toBe(`${queuedFirst ? "PATCH" : "POST"} ${conclusion}`);
    expect(w.checks).toHaveLength(1);
    expect(w.checks[0]).toMatchObject({ status: "completed", conclusion, output: { title, summary: expect.stringContaining(summary) } });
  }
});
