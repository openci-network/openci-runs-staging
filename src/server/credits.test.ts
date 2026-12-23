import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config";
import { account, creditPolicy, DEBT_LOG, leaderboard, syncContributions } from "./credits";
import { openDb } from "./db";
import { FishLedger } from "./fish-ledger";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
  OPENCI_CREDIT_BACK_OF_QUEUE: "-50", OPENCI_CREDIT_REFUSE: "-100",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const sha = (c: string) => c.repeat(40);

function fixture(overrides: Partial<typeof settings> = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, { ...settings, limits: { ...settings.limits, accountComputeSecPerDay: 900 }, ...overrides }, () => time);
  const ledger = new FishLedger(db, store, () => time);
  const user = (email: string, repoId: number) => {
    const id = store.upsertUser(email, repoId);
    store.upsertRepo({ id: repoId, fullName: `o/r${repoId}`, installationId: 1, defaultBranch: "main" });
    store.enableRepo({ id: repoId, fullName: `o/r${repoId}`, installationId: 1, defaultBranch: "main" }, id);
    return id;
  };
  const spend = (userId: number, repoId: number, seconds: number, c: string) => {
    const r = store.enqueue({ repo: store.getRepo(repoId)!, sha: sha(c), pr: null, userId });
    if (!r.ok) throw new Error(r.message);
    db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'closed', ?, ?)").run(r.run.id, time, seconds);
    db.query("UPDATE runs SET status = 'passed', finished_at = ? WHERE id = ?").run(time, r.run.id);
    time += 3_600_000;
  };
  return { db, store, ledger, user, spend, tick: (ms: number) => (time += ms) };
}

test("thresholds come from env and must stay at or below zero in order", () => {
  const off = { backOfQueue: -1e12, refuse: -1e12 };
  expect(creditPolicy({})).toEqual(off);
  expect(creditPolicy({ OPENCI_CREDIT_BACK_OF_QUEUE: "", OPENCI_CREDIT_REFUSE: "" })).toEqual(off);
  expect(creditPolicy({ OPENCI_CREDIT_BACK_OF_QUEUE: "-500" })).toEqual({ backOfQueue: -500, refuse: -1e12 });
  expect(creditPolicy({ OPENCI_CREDIT_REFUSE: "-1000" })).toEqual({ backOfQueue: -1000, refuse: -1000 });
  expect(settings.credits).toEqual({ backOfQueue: -50, refuse: -100 });
  expect(() => creditPolicy({ OPENCI_CREDIT_REFUSE: "10" })).toThrow("zero or below");
  expect(() => creditPolicy({ OPENCI_CREDIT_BACK_OF_QUEUE: "-900", OPENCI_CREDIT_REFUSE: "-100" })).toThrow("must not be above");
});

test("billed runner seconds are spent, accounts in the queue line run last, and the refusal line stops new builds", () => {
  const { db, store, ledger, user, spend } = fixture();
  const heavy = user("heavy@example.test", 1);
  const fresh = user("fresh@example.test", 2);
  spend(heavy, 1, 60, "a");
  expect(store.credit(heavy)).toMatchObject({ balance: -60, spent: 60, earned: 0, standing: "back" });

  // PR 이 아닌 진행 중 실행은 채무 거절로 취소되지 않는다(PR 옛 head 정리는 releasePr 가 맡는다).
  const late = store.enqueue({ repo: store.getRepo(1)!, sha: sha("b"), pr: null, userId: heavy });
  const early = store.enqueue({ repo: store.getRepo(2)!, sha: sha("c"), pr: 8, userId: fresh });
  if (!late.ok || !early.ok) throw new Error("enqueue failed");
  expect(ledger.next()?.id).toBe(early.run.id);
  expect(store.dueChecks(10).find((c) => c.id === late.run.id)?.note?.title).toContain("waits behind others");
  expect(store.dueChecks(10).find((c) => c.id === early.run.id)?.note).toBeUndefined();

  db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'running', 1, 50)").run(late.run.id);
  db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(late.run.id);
  expect(store.credit(heavy).standing).toBe("refused");
  for (let i = 0; i < 2; i++) {
    expect(store.enqueue({ repo: store.getRepo(1)!, sha: sha("d"), pr: 7, userId: heavy })).toMatchObject({ ok: false, reason: "debt" });
  }
  const refused = db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE status = 'error' AND log = ?").all(DEBT_LOG);
  expect(refused).toHaveLength(1);
  expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(late.run.id)?.status).toBe("running");
  expect(store.dueChecks(10).find((c) => c.id === refused[0]!.id)).toMatchObject({ stage: "neutral", note: { title: expect.stringContaining("new builds paused") } });
});

test("seconds billed for a run OpenCI could not run are never charged to the user", () => {
  const { db, store, user, spend } = fixture();
  const owner = user("big@example.test", 1);
  spend(owner, 1, 41, "a");
  spend(owner, 1, 31, "b");
  expect(store.credit(owner)).toMatchObject({ spent: 72, balance: -72 });
  db.query("UPDATE runs SET status = 'error' WHERE sha = ?").run(sha("b"));
  expect(store.credit(owner)).toMatchObject({ spent: 41, balance: -41 });
});

test("a run whose runner signed off a verdict or observed the memory limit stays charged when OpenCI records an error", () => {
  const { db, store, user, spend } = fixture();
  const owner = user("verdict@example.test", 1);
  spend(owner, 1, 41, "a");
  db.query("UPDATE runs SET status = 'error' WHERE sha = ?").run(sha("a"));
  expect(store.credit(owner)).toMatchObject({ spent: 0, balance: 0 });
  db.query("UPDATE fish_orders SET tests_ran = 1 WHERE run_id = (SELECT id FROM runs WHERE sha = ?)").run(sha("a"));
  expect(store.credit(owner)).toMatchObject({ spent: 41, balance: -41 });
});

test("a bigger-runner disk-shortage error is charged while the free first shortage stays uncharged", () => {
  const { db, store, user, spend } = fixture();
  const owner = user("disk@example.test", 1);
  spend(owner, 1, 30, "a");
  db.query("UPDATE runs SET status = 'error' WHERE sha = ?").run(sha("a"));
  db.query("UPDATE fish_orders SET disk_billed = 0 WHERE run_id = (SELECT id FROM runs WHERE sha = ?)").run(sha("a"));
  expect(store.credit(owner)).toMatchObject({ spent: 0, balance: 0 });
  db.query("UPDATE fish_orders SET disk_billed = 1 WHERE run_id = (SELECT id FROM runs WHERE sha = ?)").run(sha("a"));
  expect(store.credit(owner)).toMatchObject({ spent: 30, balance: -30 });
  expect(leaderboard(db, store.credits).board.find((row) => row.rank === 1)).toMatchObject({ spent: 30, balance: -30 });
});

test("a duplicate completion keeps tests_ran at 1 and bills a memory-limit error run once", () => {
  const { db, store, ledger, user, tick } = fixture();
  const owner = user("memory@example.test", 1);
  const now = tick(0);
  const r = store.enqueue({ repo: store.getRepo(1)!, sha: sha("m"), pr: null, userId: owner });
  if (!r.ok) throw new Error(r.message);
  db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'running', ?, 41)").run(r.run.id, now);
  const ticket = ledger.pending()[0]!;
  ledger.finish(ticket, "error", "[openci-runner] needs a bigger runner\n", now, true);
  const row = () => db.query<{ tests_ran: number; seconds: number }, [string]>(
    "SELECT tests_ran, seconds FROM fish_orders WHERE run_id = ?").get(r.run.id);
  expect(row()).toEqual({ tests_ran: 1, seconds: 41 });
  expect(store.credit(owner)).toMatchObject({ spent: 41, balance: -41 });
  ledger.finish(ticket, "error", "[openci-runner] needs a bigger runner\n", now, false);
  expect(row()).toEqual({ tests_ran: 1, seconds: 41 });
  expect(store.credit(owner)).toMatchObject({ spent: 41, balance: -41 });
});

test("failed and cancelled runs keep their charges", () => {
  const { db, store, user, spend } = fixture();
  const owner = user("charged@example.test", 1);
  spend(owner, 1, 41, "a");
  spend(owner, 1, 31, "b");
  db.query("UPDATE runs SET status = 'failed' WHERE sha = ?").run(sha("a"));
  db.query("UPDATE runs SET status = 'cancelled' WHERE sha = ?").run(sha("b"));
  expect(store.credit(owner)).toMatchObject({ spent: 72, balance: -72 });
});

test("an existing database gains the tests_ran and neutral_reason columns and keeps its orders", () => {
  const path = `/tmp/openci-migrate-${crypto.randomUUID()}.sqlite`;
  const legacy = openDb(path);
  legacy.run("ALTER TABLE fish_orders DROP COLUMN tests_ran");
  legacy.run("ALTER TABLE fish_orders DROP COLUMN neutral_reason");
  legacy.run("INSERT INTO users(id, email, created_at) VALUES (1, 'old@example.test', 1)");
  legacy.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r', 1, 'main', 1)");
  legacy.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('r', 1, 'o/r', 'a', 'error', 1)");
  legacy.run("INSERT INTO fish_orders(run_id, state, seconds) VALUES ('r', 'closed', 41)");
  legacy.close();
  const db = openDb(path);
  expect(db.query<{ tests_ran: number; seconds: number; neutral_reason: string | null }, []>("SELECT tests_ran, seconds, neutral_reason FROM fish_orders WHERE run_id = 'r'").get()).toEqual({ tests_ran: 0, seconds: 41, neutral_reason: null });
  // A finished legacy error order is not recalculated: tests_ran stays 0, so its seconds stay uncharged.
  expect(account(db, 1, creditPolicy({}))).toMatchObject({ spent: 0, balance: 0 });
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
});

test("an existing database gains disk_billed without losing its orders", () => {
  const path = `/tmp/openci-migrate-disk-${crypto.randomUUID()}.sqlite`;
  const legacy = openDb(path);
  legacy.run("ALTER TABLE fish_orders DROP COLUMN disk_billed");
  legacy.run("INSERT INTO users(id, email, created_at) VALUES (1, 'old@example.test', 1)");
  legacy.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r', 1, 'main', 1)");
  legacy.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('r', 1, 'o/r', 'a', 'error', 1)");
  legacy.run("INSERT INTO fish_orders(run_id, state, seconds, bigger) VALUES ('r', 'closed', 41, 1)");
  legacy.close();
  const db = openDb(path);
  expect(db.query<{ disk_billed: number; bigger: number; seconds: number }, []>("SELECT disk_billed, bigger, seconds FROM fish_orders WHERE run_id = 'r'").get()).toEqual({ disk_billed: 0, bigger: 1, seconds: 41 });
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
});

test("an existing database gains runs.command and the api_tokens table without losing runs", () => {
  const path = `/tmp/openci-migrate-command-${crypto.randomUUID()}.sqlite`;
  const legacy = openDb(path);
  legacy.run("DROP TABLE api_tokens");
  legacy.run("ALTER TABLE runs DROP COLUMN command");
  legacy.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r', 1, 'main', 1)");
  legacy.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('r', 1, 'o/r', 'a', 'passed', 1)");
  legacy.close();
  const db = openDb(path);
  expect(db.query("SELECT id, command FROM runs").get()).toEqual({ id: "r", command: null });
  db.run("INSERT INTO users(id, email, created_at) VALUES (1, 'a@b.test', 1)");
  db.run("INSERT INTO api_tokens(user_id, token_hash, name, hint, created_at) VALUES (1, 'h', '', 'abcd', 1)");
  db.close();
  openDb(path).close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
});

test("two processes opening the same pre-migration database at once both succeed", async () => {
  const path = `/tmp/openci-race-${crypto.randomUUID()}.sqlite`;
  const legacy = openDb(path);
  legacy.run("ALTER TABLE fish_orders DROP COLUMN tests_ran");
  legacy.close();
  // 열린 채로 쓰기 잠금을 쥐고 있으면, 두 번째 프로세스는 마이그레이션에 들어가기 전에 이 잠금을 기다린다.
  const holder = new Database(path, { strict: true });
  holder.run("BEGIN IMMEDIATE");
  const script = `import { openDb } from ${JSON.stringify(join(import.meta.dir, "db.ts"))}; openDb(${JSON.stringify(path)}).close();`;
  const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(500);
  holder.run("ALTER TABLE fish_orders ADD COLUMN tests_ran INTEGER NOT NULL DEFAULT 0");
  holder.run("COMMIT");
  holder.close();
  expect(await child.exited).toBe(0);
  const db = openDb(path);
  expect(db.query<{ name: string }, []>("PRAGMA table_info(fish_orders)").all().map((column) => column.name)).toContain("tests_ran");
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
});

test("a run OpenCI could not start tells the PR why instead of looking like a test failure", () => {
  const { db, store, user } = fixture();
  const owner = user("big@example.test", 1);
  const r = store.enqueue({ repo: store.getRepo(1)!, sha: sha("e"), pr: 3, userId: owner });
  if (!r.ok) throw new Error(r.message);
  const reason = "repository is too large for OpenCI: more than 128 MB compressed, over the download limit";
  db.query("UPDATE runs SET status = 'error', log = ? WHERE id = ?").run(`[openci-runner] ${reason}\n`, r.run.id);
  expect(store.dueChecks(10).find((c) => c.id === r.run.id)).toMatchObject({
    stage: "neutral",
    note: { title: expect.stringContaining("OpenCI could not run this"), summary: expect.stringContaining(reason) },
  });
});

test("seller contributions credit the matching sign-up email once per window and the public board names nobody", async () => {
  const { db, store, user, spend, tick } = fixture();
  const seller = user("Seller@Example.test", 1);
  const other = user("other@example.test", 2);
  spend(seller, 1, 30, "a");
  spend(other, 2, 10, "b");
  const hash = new Bun.CryptoHasher("sha256").update("seller@example.test").digest("hex");
  const asked: number[] = [];
  let until = tick(0);
  const fetchWindow = async (since: number) => {
    asked.push(since);
    return { since, until, sellers: [{ email_sha256: hash, seconds: 400 }, { email_sha256: "f".repeat(64), seconds: 9 }] };
  };
  const now = until;
  expect(await syncContributions(db, fetchWindow, now)).toMatchObject({ credited: 400 });
  until = now + 5000;
  await syncContributions(db, fetchWindow, until);
  expect(asked[1]).toBe(now);
  expect(store.credit(seller)).toMatchObject({ earned: 800, spent: 30, balance: 770, standing: "ok" });

  const board = leaderboard(db, store.credits);
  expect(board).toMatchObject({ unit: "runner_second", accounts: 2, backOfQueue_accounts: 0, refused_accounts: 0 });
  expect(board.board).toEqual([{ rank: 1, earned: 800, spent: 30, balance: 770 }, { rank: 2, earned: 0, spent: 10, balance: -10 }]);
  expect(JSON.stringify(board)).not.toMatch(/example|@/);
  await expect(syncContributions(db, async () => ({ until: Date.now() + 9e9, sellers: [] }), now)).rejects.toThrow("invalid contributions window");
});

function lostRetry(delayAfterLease: number, overrides: Partial<typeof settings> = {}, leaseMs = 60_000) {
  const { store, user, tick } = fixture(overrides);
  const owner = user("owner@example.test", 1);
  const repo = store.getRepo(1)!;
  const opened = store.enqueue({ repo, sha: sha("f"), pr: null, userId: owner });
  if (!opened.ok) throw new Error(opened.message);
  const first = store.claim()!;
  tick(leaseMs);
  const retry = store.claim()!;
  expect(retry.id).toBe(first.id);
  const afterFirstLease = store.remainingComputeSec(owner);
  const retryStart = tick(0);
  tick(leaseMs + delayAfterLease);
  store.expireLeases();
  return {
    run: store.get(opened.run.id, owner)!,
    remaining: store.remainingComputeSec(owner),
    afterFirstLease,
    leaseEnd: retryStart + leaseMs,
  };
}

test("on-time and late expiry sweeps charge a lost retry only through its lease end", () => {
  for (const delay of [0, 120_000]) {
    const lost = lostRetry(delay);
    expect(lost.run).toMatchObject({ status: "error", log: "The worker stopped responding.", finishedAt: lost.leaseEnd });
    expect(lost).toMatchObject({ afterFirstLease: 840, remaining: 780 });
  }
});

test("a sweep delayed past the job deadline still charges the lost retry through its lease end", () => {
  const lost = lostRetry(400_000, { jobTimeoutSec: 300 });
  expect(lost.run).toMatchObject({ status: "error", log: "The worker stopped responding.", finishedAt: lost.leaseEnd });
  expect(lost).toMatchObject({ afterFirstLease: 840, remaining: 780 });
});

test("a sweep delayed past the job deadline settles a first lost lease at its lease end instead of the full limit", () => {
  const { store, user, tick } = fixture({ jobTimeoutSec: 300 });
  const owner = user("owner@example.test", 1);
  const repo = store.getRepo(1)!;
  const opened = store.enqueue({ repo, sha: sha("f"), pr: null, userId: owner });
  if (!opened.ok) throw new Error(opened.message);
  const first = store.claim()!;
  const firstStart = tick(0);
  tick(60_000);
  expect(store.remainingComputeSec(owner)).toBe(840);
  tick(271_000); // 331s: past the 300s job limit + 30s deadline
  store.expireLeases();
  expect(store.get(opened.run.id, owner)).toMatchObject({ status: "queued", finishedAt: null });
  expect(store.remainingComputeSec(owner)).toBe(840);
  expect(store.get(opened.run.id, owner)?.startedAt).toBeNull();

  const retry = store.claim()!;
  expect(retry.id).toBe(first.id);
  const retryStart = tick(0);
  tick(60_000);
  tick(271_000);
  store.expireLeases();
  expect(store.get(opened.run.id, owner)).toMatchObject({
    status: "error",
    log: "The worker stopped responding.",
    finishedAt: retryStart + 60_000,
  });
  expect(store.remainingComputeSec(owner)).toBe(780);
  expect(store.get(opened.run.id, owner)?.finishedAt).toBeGreaterThan(firstStart + 330_000);
});

test("a lost lease is capped by the attempt limit, while completion and cancellation keep actual time", () => {
  const capped = lostRetry(120_000, { jobTimeoutSec: 30, leaseTtlMs: 45_000 }, 45_000);
  expect(capped.run).toMatchObject({ status: "error", finishedAt: capped.leaseEnd });
  expect(capped).toMatchObject({ afterFirstLease: 870, remaining: 840 });

  const { store, user, tick } = fixture();
  const owner = user("owner@example.test", 1);
  const repo = store.getRepo(1)!;
  const done = store.enqueue({ repo, sha: sha("a"), pr: null, userId: owner });
  if (!done.ok) throw new Error(done.message);
  const job = store.claim()!;
  tick(30_000);
  expect(store.complete(job.id, job.lease, "passed", "")).toBe("ok");
  expect(store.get(done.run.id, owner)?.status).toBe("passed");
  expect(store.remainingComputeSec(owner)).toBe(870);

  const cancelled = store.enqueue({ repo, sha: sha("b"), pr: null, userId: owner });
  if (!cancelled.ok) throw new Error(cancelled.message);
  const job2 = store.claim()!;
  tick(20_000);
  store.cancelLeased(job2.id, job2.lease);
  expect(store.get(cancelled.run.id, owner)?.status).toBe("cancelled");
  expect(store.remainingComputeSec(owner)).toBe(850);
});
