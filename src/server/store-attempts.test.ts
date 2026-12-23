import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLIC_LIMITS, loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const sha = (c: string) => c.repeat(40);

function fixture(budgetSec = 100, overrides: Partial<typeof settings> = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, { ...settings, limits: { ...PUBLIC_LIMITS, accountComputeSecPerDay: budgetSec }, ...overrides }, () => time);
  const userId = store.upsertUser("dev@example.test", 1);
  store.enableRepo({ id: 1, fullName: "o/r1", installationId: 1, defaultBranch: "main" }, userId);
  const repo = store.getRepo(1)!;
  const start = (pr: number | null = 7) => {
    const enqueued = store.enqueue({ repo, sha: sha("a"), pr, userId });
    if (!enqueued.ok) throw new Error(enqueued.message);
    const job = store.claim();
    if (!job || job.id !== enqueued.run.id) throw new Error("claim failed");
    return { job, runId: enqueued.run.id };
  };
  const attempts = (runId: string) =>
    db.query<{ started_at: number; limit_ms: number; ended_at: number | null }, [string]>(
      "SELECT started_at, limit_ms, ended_at FROM attempts WHERE run_id = ? ORDER BY id",
    ).all(runId);
  return { db, store, repo, userId, start, attempts, clock: () => time, tick: (ms: number) => (time += ms) };
}

test("the attempts_close trigger locates an open attempt through the partial index instead of scanning all attempts", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const trigger = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'attempts_close'")
    .get();
  expect(trigger).toBeTruthy();
  const update = trigger!.sql.match(/UPDATE\s+attempts[\s\S]*?;/i)?.[0];
  expect(update).toBeTruthy();
  const statement = update!.replace(/\b(?:NEW|OLD)\.[A-Za-z_]+/g, "NULL");
  const plan = db
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${statement}`)
    .all()
    .map((row) => row.detail)
    .join("\n");
  expect(plan).toContain("attempts_open");
  expect(plan).not.toContain("SCAN attempts");
});

test("run_prs lookup by pr uses the run_prs_pr index instead of scanning the table", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const plan = db.query<{ detail: string }, [number]>("EXPLAIN QUERY PLAN SELECT run_id FROM run_prs WHERE pr = ?").get(7)!.detail;
  expect(plan).toContain("run_prs_pr");
  expect(plan).not.toContain("SCAN run_prs");
});

test("reopening a database clears run_prs rows of settled runs and keeps active ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-run-prs-"));
  try {
    const path = join(dir, "db.sqlite");
    const first = openDb(path);
    first.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r1', 1, 'main', 0)");
    first.query("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('active', 1, 'o/r1', ?, 'queued', 0)").run(sha("a"));
    first.query("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, finished_at) VALUES ('done', 1, 'o/r1', ?, 'passed', 0, 0)").run(sha("b"));
    first.run("INSERT INTO run_prs(run_id, pr) VALUES ('active', 8), ('done', 9)");
    first.close();

    const reopened = openDb(path);
    try {
      expect(reopened.query("SELECT run_id, pr FROM run_prs").all()).toEqual([{ run_id: "active", pr: 8 }]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("completion closes the open attempt at finished_at and charges elapsed seconds", () => {
  const f = fixture();
  const { job, runId } = f.start();
  const startedAt = f.clock();
  expect(job.timeoutSec).toBe(100);
  f.tick(30_000);
  expect(f.store.complete(job.id, job.lease, "passed", "ok")).toBe("ok");
  expect(f.attempts(runId)).toEqual([{ started_at: startedAt, limit_ms: 100_000, ended_at: startedAt + 30_000 }]);
  expect(f.store.remainingComputeSec(f.userId)).toBe(70);
});

test("a retry after lease expiry closes the first attempt at lease_expires_at and opens a reduced second attempt", () => {
  const f = fixture();
  const { runId } = f.start();
  const firstStart = f.clock();
  f.tick(71_000);
  const retry = f.store.claim();
  expect(retry).toMatchObject({ id: runId, timeoutSec: 40 });
  const secondStart = f.clock();
  expect(f.attempts(runId)).toEqual([
    { started_at: firstStart, limit_ms: 100_000, ended_at: firstStart + 60_000 },
    { started_at: secondStart, limit_ms: 40_000, ended_at: null },
  ]);
  f.tick(10_000);
  expect(f.store.complete(retry!.id, retry!.lease, "failed", "no")).toBe("ok");
  expect(f.attempts(runId).at(-1)?.ended_at).toBe(secondStart + 10_000);
  expect(f.store.remainingComputeSec(f.userId)).toBe(30);
});

test("cancellation closes the open attempt at the cancellation time", () => {
  const f = fixture();
  const { runId } = f.start();
  const startedAt = f.clock();
  f.tick(30_000);
  f.store.cancelPr(f.repo.id, 7);
  expect(f.attempts(runId)).toEqual([{ started_at: startedAt, limit_ms: 100_000, ended_at: startedAt + 30_000 }]);
  expect(f.store.remainingComputeSec(f.userId)).toBe(70);
});

test("cancellation of an expired lease closes at lease_expires_at on every cancellation path", () => {
  const modes = ["cancelLeased", "cancelPr", "disableRepos", "deleteUser"] as const;
  for (const expired of [true, false]) {
    for (const mode of modes) {
      const f = fixture(900);
      const { job, runId } = f.start();
      const startedAt = f.clock();
      const elapsed = expired ? 200_000 : 30_000;
      f.tick(elapsed);
      if (mode === "cancelLeased") f.store.cancelLeased(job.id, job.lease);
      else if (mode === "cancelPr") f.store.cancelPr(f.repo.id, 7);
      else if (mode === "disableRepos") f.store.disableRepos([f.repo.id]);
      else f.store.deleteUser(f.userId);

      const closedAt = startedAt + (expired ? 60_000 : 30_000);
      const run = f.db.query<{ status: string; finished_at: number | null }, [string]>(
        "SELECT status, finished_at FROM runs WHERE id = ?",
      ).get(runId);
      expect(run).toEqual({ status: "cancelled", finished_at: closedAt });
      expect(f.attempts(runId)[0]?.ended_at).toBe(closedAt);
      if (mode !== "deleteUser") expect(f.store.remainingComputeSec(f.userId)).toBe(900 - (closedAt - startedAt) / 1000);
    }
  }
});

test("deadline expiration closes the attempt but clips its budget charge to limit_ms", () => {
  // The lease stays valid past the 130s deadline, so the deadline sweep (not a lost lease) closes it.
  const f = fixture(100, { leaseTtlMs: 200_000 });
  const { runId } = f.start();
  const startedAt = f.clock();
  f.tick(131_000);
  f.store.expireLeases();
  expect(f.attempts(runId)).toEqual([{ started_at: startedAt, limit_ms: 100_000, ended_at: startedAt + 131_000 }]);
  expect(f.store.remainingComputeSec(f.userId)).toBe(0);
});

test("releasing an unrun claim requeues it without charging compute or consuming an attempt", () => {
  const f = fixture(100);
  const { job, runId } = f.start();
  f.tick(5_000);
  expect(f.store.release(job.id, job.lease)).toBe("ok");
  expect(f.attempts(runId)).toEqual([]);
  expect(f.store.remainingComputeSec(f.userId)).toBe(100);
  const row = f.db.query<{ status: string; attempts: number; started_at: number | null; lease_hash: string | null }, [string]>(
    "SELECT status, attempts, started_at, lease_hash FROM runs WHERE id = ?",
  ).get(runId);
  expect(row).toEqual({ status: "queued", attempts: 0, started_at: null, lease_hash: null });
  // 반납한 작업은 바로 다시 청구할 수 있고, 그때 비로소 시도가 하나 열린다.
  const retry = f.store.claim();
  expect(retry).toMatchObject({ id: runId, timeoutSec: 100 });
  expect(f.attempts(runId)).toEqual([{ started_at: f.clock(), limit_ms: 100_000, ended_at: null }]);
  expect(f.db.query<{ attempts: number }, [string]>("SELECT attempts FROM runs WHERE id = ?").get(runId)!.attempts).toBe(1);
});

test("release conflicts on a mismatched lease, is idempotent while queued, and rejects completed runs", () => {
  const f = fixture(100);
  const { job, runId } = f.start();
  expect(f.store.release(job.id, "x".repeat(32))).toBe("conflict");
  expect(f.db.query<{ status: string; attempts: number }, [string]>("SELECT status, attempts FROM runs WHERE id = ?").get(runId))
    .toEqual({ status: "running", attempts: 1 });
  expect(f.attempts(runId)).toHaveLength(1);
  expect(f.store.release(job.id, job.lease)).toBe("ok");
  expect(f.store.release(job.id, job.lease)).toBe("ok");
  expect(f.attempts(runId)).toEqual([]);

  const next = f.store.claim();
  expect(next?.id).toBe(runId);
  expect(f.store.release(runId, job.lease)).toBe("conflict");
  expect(f.store.complete(next!.id, next!.lease, "passed", "ok")).toBe("ok");
  expect(f.store.release(next!.id, next!.lease)).toBe("conflict");
  expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(runId)!.status).toBe("passed");
});

test("a release that arrives after its lease expired conflicts and keeps the attempt and its charge (#509)", () => {
  for (const sweptBefore of [false, true]) {
    for (const ran of [false, true]) {
      const f = fixture(900);
      const { job, runId } = f.start();
      const startedAt = f.clock();
      if (ran) {
        f.tick(20_000);
        expect(f.store.heartbeat(job.id, job.lease)).toBe("ok");
      }
      const expiresAt = f.clock() + 60_000;
      f.tick(61_000);
      if (sweptBefore) f.store.expireLeases();
      expect(f.store.release(job.id, job.lease)).toBe("conflict");
      expect(f.store.release(job.id, job.lease)).toBe("conflict");
      expect(f.db.query("SELECT status, attempts FROM runs WHERE id = ?").get(runId)).toEqual({ status: "queued", attempts: 1 });
      expect(f.attempts(runId)).toEqual([{ started_at: startedAt, limit_ms: 900_000, ended_at: expiresAt }]);
      expect(f.store.remainingComputeSec(f.userId)).toBe(900 - (expiresAt - startedAt) / 1000);
    }
  }
});

test("a late release does not touch a run that another worker has claimed (#509)", () => {
  const f = fixture(900);
  const { job, runId } = f.start();
  f.tick(61_000);
  const next = f.store.claim()!;
  expect(next.id).toBe(runId);
  const run = () => f.db.query("SELECT * FROM runs WHERE id = ?").get(runId);
  const before = { run: run(), attempts: f.attempts(runId) };
  expect(f.store.release(job.id, job.lease)).toBe("conflict");
  expect({ run: run(), attempts: f.attempts(runId) }).toEqual(before);
  expect(f.store.heartbeat(next.id, next.lease)).toBe("ok");
  // The second worker's own release undoes only its own attempt.
  expect(f.store.release(next.id, next.lease)).toBe("ok");
  expect(f.attempts(runId)).toHaveLength(1);
});
