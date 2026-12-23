import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalMatrix, openDb, runJobKey } from "./db";

const dbs: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (c = "a") => c.repeat(40);
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-run-jobs-"));
  dirs.push(dir);
  return join(dir, "state.sqlite");
};

function open(path = ":memory:"): Database {
  const db = openDb(path);
  dbs.push(db);
  return db;
}

function seedBase(db: Database) {
  db.run("INSERT INTO users(id, email, created_at) VALUES (1, 'u@example.test', 1)");
  db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (1, 'o/r', 1, 'main', 1, 1, 1)");
  db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (2, 'o/r2', 1, 'main', 1, 1, 1)");
}

function insertPlan(db: Database, id: number, state: string, options: { sha?: string; repo?: number } = {}) {
  db.query(
    "INSERT INTO commit_plans(id, repo_id, sha, pr, user_id, event, action, base_ref, head_ref, state, created_at) VALUES (?, ?, ?, 7, NULL, 'pull_request', 'opened', 'main', 'feature', ?, 1)",
  ).run(id, options.repo ?? 1, options.sha ?? sha(), state);
}

function insertRun(db: Database, id: string, source: string | null = null, runSha = sha(), options: { createdAt?: number; userId?: number | null } = {}) {
  db.query("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES (?, 1, 'o/r', ?, ?, 'passed', ?, ?)")
    .run(id, runSha, options.userId ?? null, options.createdAt ?? 1, source);
}

function insertJob(db: Database, runId: string, planId: number, jobKey: string, attempt?: number) {
  if (attempt === undefined) {
    db.query(
      "INSERT INTO run_jobs(run_id, plan_id, workflow_file, job_id, matrix, name, needs, skip_reason, job_key) VALUES (?, ?, '.github/workflows/ci.yml', 'test', '{}', 'test', '[]', NULL, ?)",
    ).run(runId, planId, jobKey);
  } else {
    db.query(
      "INSERT INTO run_jobs(run_id, plan_id, workflow_file, job_id, matrix, name, needs, skip_reason, job_key, attempt) VALUES (?, ?, '.github/workflows/ci.yml', 'test', '{}', 'test', '[]', NULL, ?, ?)",
    ).run(runId, planId, jobKey, attempt);
  }
}

function schemaSql(db: Database): string[] {
  return db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name",
    )
    .all()
    .map((row) => `${row.type} ${row.name}: ${row.sql}`);
}

function dump(db: Database): Record<string, string[]> {
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  const result: Record<string, string[]> = {};
  for (const table of tables) {
    const rows = (db.query(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]).map((row) => JSON.stringify(row));
    result[table] = rows.sort();
  }
  return result;
}

test("only one reading or ready plan exists per repository and commit; a done plan does not block a new one", () => {
  const db = open();
  seedBase(db);
  insertPlan(db, 1, "ready", { sha: sha("a") });
  expect(() => insertPlan(db, 2, "reading", { sha: sha("a") })).toThrow();
  insertPlan(db, 3, "done", { sha: sha("a") });
  insertPlan(db, 4, "single", { sha: sha("a") });
  insertPlan(db, 5, "cancelled", { sha: sha("a") });
  expect(() => insertPlan(db, 6, "ready", { sha: sha("a") })).toThrow();
  db.query("UPDATE commit_plans SET state = 'done' WHERE id = 1").run();
  insertPlan(db, 7, "ready", { sha: sha("a") });
  insertPlan(db, 8, "reading", { sha: sha("a"), repo: 2 });
  insertPlan(db, 9, "reading", { sha: sha("b") });
});

test("run_jobs refuses expanding a job twice or retrying it twice, but allows attempt 2 of the same job", () => {
  const db = open();
  seedBase(db);
  insertPlan(db, 1, "ready");
  insertPlan(db, 2, "done");
  const key = runJobKey(".github/workflows/ci.yml", "test", {});
  const other = runJobKey(".github/workflows/ci.yml", "lint", {});
  for (const id of ["r1", "r2", "r3", "r4", "r5"]) insertRun(db, id, "job");

  insertJob(db, "r1", 1, key);
  expect(db.query<{ attempt: number }, [string]>("SELECT attempt FROM run_jobs WHERE run_id = ?").get("r1")).toEqual({ attempt: 1 });
  expect(() => insertJob(db, "r2", 1, key)).toThrow();
  insertJob(db, "r2", 1, key, 2);
  expect(() => insertJob(db, "r3", 1, key, 2)).toThrow();
  insertJob(db, "r3", 1, other, 1);
  insertJob(db, "r4", 2, key, 1);
  insertJob(db, "r5", 2, key, 2);
});

test("plan and job lookups use their indexes", () => {
  const db = open();
  const plan = (sql: string, params: Record<string, string | number> = {}) =>
    db.query<{ detail: string }, [Record<string, string | number>]>(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => row.detail).join("\n");

  const active = plan("SELECT id FROM commit_plans WHERE repo_id = $repo AND sha = $sha AND state IN ('reading', 'ready')", { $repo: 1, $sha: sha() });
  expect(active).toContain("commit_plans_active");
  const due = plan("SELECT id FROM commit_plans WHERE state = 'reading' AND read_next_at <= $now ORDER BY read_next_at", { $now: 10 });
  expect(due).toContain("commit_plans_due");
  const byPr = plan("SELECT id FROM commit_plans WHERE pr = $pr", { $pr: 7 });
  expect(byPr).toContain("commit_plans_pr");
  const planPrs = plan("SELECT plan_id FROM commit_plan_prs WHERE pr = $pr", { $pr: 7 });
  expect(planPrs).toContain("commit_plan_prs_pr");
  const byPlan = plan("SELECT run_id FROM run_jobs WHERE plan_id = $plan", { $plan: 1 });
  expect(byPlan).toContain("run_jobs_plan_attempt");
  const byJob = plan("SELECT run_id FROM run_jobs WHERE plan_id = $plan AND job_key = $key AND attempt = 1", { $plan: 1, $key: "k" });
  expect(byJob).toContain("run_jobs_plan_attempt");
  const byKey = plan("SELECT run_id FROM run_jobs WHERE job_key = $key", { $key: "k" });
  expect(byKey).toContain("run_jobs_job_key");
});

test("the job key is canonical JSON of file, job id and sorted matrix and stays the same across retries", () => {
  expect(canonicalMatrix()).toBe("{}");
  expect(canonicalMatrix({ os: "ubuntu-latest", node: "20" })).toBe('{"node":"20","os":"ubuntu-latest"}');
  expect(canonicalMatrix({ b: { z: 1, a: 2 }, a: 1 })).toBe('{"a":1,"b":{"a":2,"z":1}}');
  expect(runJobKey(".github/workflows/ci.yml", "lint", {})).toBe('[".github/workflows/ci.yml","lint",{}]');
  expect(runJobKey(".github/workflows/ci.yml", "test", { os: "ubuntu-latest", node: "20" })).toBe(
    '[".github/workflows/ci.yml","test",{"node":"20","os":"ubuntu-latest"}]',
  );
  expect(runJobKey(".github/workflows/ci.yml", "test", '{"os":"ubuntu-latest","node":"20"}')).toBe(
    '[".github/workflows/ci.yml","test",{"node":"20","os":"ubuntu-latest"}]',
  );
});

test("credit_refunds trigger refuses refunds between different jobs and one-sided job rows, but allows ordinary and same-job refunds", () => {
  const db = open();
  seedBase(db);
  insertPlan(db, 1, "ready");
  for (const id of ["plain-1", "plain-2", "job-1", "job-2", "job-3"]) insertRun(db, id, id.startsWith("job") ? "job" : null);
  const key = runJobKey(".github/workflows/ci.yml", "test", {});
  const other = runJobKey(".github/workflows/ci.yml", "lint", {});
  insertJob(db, "job-1", 1, key, 1);
  insertJob(db, "job-2", 1, key, 2);
  insertJob(db, "job-3", 1, other, 1);

  const refund = (runId: string, firstRunId: string) =>
    db.query(
      "INSERT INTO credit_refunds(run_id, first_run_id, user_id, repo, sha, pr, seconds, at) VALUES (?, ?, 1, 'o/r', ?, NULL, 10, 1)",
    ).run(runId, firstRunId, sha());

  expect(() => refund("plain-2", "plain-1")).not.toThrow();
  expect(() => refund("job-2", "job-1")).not.toThrow();
  expect(() => refund("job-3", "job-1")).toThrow(/same workflow job/);
  expect(() => refund("job-1", "plain-1")).toThrow(/same workflow job/);
  expect(() => refund("plain-2", "job-3")).toThrow(/same workflow job/);
});

test("once job runs exist, a refund is credited only with its own credit_refunds row; grants and other credits are not refunds", () => {
  const db = open();
  seedBase(db);
  insertPlan(db, 1, "ready");
  insertRun(db, "job-1", "job", sha("a"), { createdAt: 5000, userId: 1 });
  insertRun(db, "job-2", "job", sha("a"), { createdAt: 5000, userId: 1 });
  insertRun(db, "plain", null, sha("b"), { createdAt: 5000, userId: 1 });
  const contribution = (at: number, since = 5000, until = since) =>
    db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (1, 10, ?, ?, ?)").run(since, until, at);
  const refund = (runId: string, firstRunId: string, at: number) =>
    db.query("INSERT INTO credit_refunds(run_id, first_run_id, user_id, repo, sha, pr, seconds, at) VALUES (?, ?, 1, 'o/r', ?, NULL, 10, ?)").run(runId, firstRunId, sha("a"), at);

  // Without a job run the ledger is not required, so the script in production works as before.
  contribution(6000);
  const key = runJobKey(".github/workflows/ci.yml", "test", {});
  insertJob(db, "job-1", 1, key, 1);
  insertJob(db, "job-2", 1, key, 2);
  // An ordinary run of the same account, millisecond and seconds gives no room for an unrecorded refund.
  expect(() => contribution(6001)).toThrow(/needs its credit_refunds row/);
  refund("job-2", "job-1", 7000);
  expect(() => contribution(7001)).toThrow(/needs its credit_refunds row/);
  contribution(7000);
  expect(() => contribution(7000)).toThrow(/needs its credit_refunds row/);
  refund("plain", "plain", 8000);
  contribution(8000);
  // A promo grant (at = since), a seller window, and a time at which no run was created.
  contribution(5000);
  contribution(9000, 5000, 6000);
  contribution(9000, 5001);
});

test("an existing database gains the tables without changing its rows or old schema", () => {
  const path = tempDb();
  const first = open(path);
  seedBase(first);
  first.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('legacy', 1, 'o/r', ?, 'passed', 1, NULL)", [sha("a")]);
  first.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('jit', 1, 'o/r', ?, 'passed', 1, 'jit')", [sha("b")]);
  first.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('active', 1, 'o/r', ?, 'queued', 1, NULL)", [sha("d")]);
  first.run("INSERT INTO fish_orders(run_id, state, seconds) VALUES ('legacy', 'closed', 12)");
  first.run("INSERT INTO run_prs(run_id, pr) VALUES ('active', 8)");
  insertPlan(first, 1, "ready", { sha: sha("c") });
  insertRun(first, "job-1", "job", sha("c"));
  insertJob(first, "job-1", 1, runJobKey(".github/workflows/ci.yml", "test", {}));
  first.run("INSERT INTO commit_plan_prs(plan_id, pr) VALUES (1, 7)");
  first.run("DROP TRIGGER credit_contributions_refund_recorded");
  first.run("DROP TRIGGER credit_refunds_same_job");
  first.run("DROP TABLE run_jobs");
  first.run("DROP TABLE commit_plan_prs");
  first.run("DROP TABLE commit_plans");
  first.run("DROP TABLE credit_refunds");
  const oldSchema = schemaSql(first);
  const oldRows = dump(first);
  first.close();
  dbs.pop();

  const reopened = open(path);
  const tables = reopened.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  expect(tables).toEqual(expect.arrayContaining(["commit_plans", "commit_plan_prs", "run_jobs", "credit_refunds"]));
  expect(schemaSql(reopened).filter((line) => oldSchema.includes(line))).toEqual(oldSchema);
  expect(schemaSql(reopened).some((line) => line.startsWith("trigger credit_contributions_refund_recorded:"))).toBe(true);
  expect(schemaSql(reopened).some((line) => line.startsWith("trigger credit_refunds_same_job:"))).toBe(true);
  const newRows = dump(reopened);
  for (const table of Object.keys(oldRows)) expect(newRows[table]).toEqual(oldRows[table]);
  expect(newRows.commit_plans).toEqual([]);
  expect(newRows.commit_plan_prs).toEqual([]);
  expect(newRows.run_jobs).toEqual([]);
  expect(newRows.credit_refunds).toEqual([]);
  expect(reopened.query<{ source: string | null }, []>("SELECT source FROM runs WHERE id = 'legacy'").get()).toEqual({ source: null });
  expect(reopened.query<{ source: string | null }, []>("SELECT source FROM runs WHERE id = 'jit'").get()).toEqual({ source: "jit" });
});

test("opening an unchanged database twice keeps all new-table rows and schema identical", () => {
  const path = tempDb();
  const first = open(path);
  seedBase(first);
  insertPlan(first, 1, "ready");
  insertRun(first, "job-1", "job");
  insertJob(first, "job-1", 1, runJobKey(".github/workflows/ci.yml", "test", {}));
  first.run("INSERT INTO commit_plan_prs(plan_id, pr) VALUES (1, 7)");
  first.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('plain-1', 1, 'o/r', ?, 'passed', 1, NULL)", [sha("a")]);
  first.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('plain-2', 1, 'o/r', ?, 'passed', 1, NULL)", [sha("b")]);
  first.run("INSERT INTO credit_refunds(run_id, first_run_id, user_id, repo, sha, pr, seconds, at) VALUES ('plain-2', 'plain-1', 1, 'o/r', ?, NULL, 1, 1)", [sha("b")]);
  const rows = dump(first);
  const schema = schemaSql(first);
  first.close();
  dbs.pop();

  const second = open(path);
  expect(dump(second)).toEqual(rows);
  expect(schemaSql(second)).toEqual(schema);
  second.close();
  dbs.pop();

  const third = open(path);
  expect(dump(third)).toEqual(rows);
  expect(schemaSql(third)).toEqual(schema);
});
