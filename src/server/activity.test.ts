import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { activity, decorateRuns, isNoTests, NO_TESTS_SUMMARY, noTestsNote, runCoverage, scopeLog, scopeNote, withScope, skippedSecretsNote, SKIPPED_SECRETS_TITLE } from "./activity";
import { openDb, runJobKey } from "./db";
import type { Run } from "./types";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const DAY_START = Date.UTC(2026, 11, 20);
const SEC = 1000;

type Order = {
  state: string;
  runner: string;
  startedAt: number | null;
  finishedAt: number | null;
  seconds: number | null;
  capacityLimited: number;
  publicUntil: number;
  timeoutSec: number | null;
};

type Fixture = {
  id: string;
  repoId: number;
  repoName: string;
  enabled: number;
  runStatus: string;
  sha: string;
  pr: number | null;
  createdAt: number;
  jobKey?: string;
  order: Partial<Order>;
};

let db: Database;
let counter = 0;

beforeEach(() => {
  db = openDb(":memory:");
  counter = 0;
});

function seed(input: Partial<Fixture>): string {
  counter += 1;
  const f: Fixture = {
    id: `run-${counter}`,
    repoId: 1,
    repoName: "acme/app",
    enabled: 1,
    runStatus: "running",
    sha: counter.toString(16).padStart(40, "0"),
    pr: null,
    createdAt: 0,
    order: {},
    ...input,
  };
  const o: Order = {
    state: "running",
    runner: "Open-0a1b2c",
    startedAt: NOW - 10 * SEC,
    finishedAt: null,
    seconds: null,
    capacityLimited: 0,
    publicUntil: NOW + 60 * SEC,
    timeoutSec: null,
    ...f.order,
  };
  db.query(
    "INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, updated_at) VALUES (?, ?, 1, 'main', ?, 0) ON CONFLICT(id) DO UPDATE SET full_name = excluded.full_name, enabled = excluded.enabled",
  ).run(f.repoId, f.repoName, f.enabled);
  db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    f.id,
    f.repoId,
    f.repoName,
    f.sha,
    f.pr,
    f.runStatus,
    f.createdAt,
  );
  db.query(
    "INSERT INTO fish_orders(run_id, order_id, state, timeout_sec, runner, started_at, finished_at, seconds, capacity_limited, public_until, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(f.id, `ord-${f.id}`, o.state, o.timeoutSec, o.runner, o.startedAt, o.finishedAt, o.seconds, o.capacityLimited, o.publicUntil, NOW);
  if (f.jobKey !== undefined) {
    db.query(
      "INSERT INTO commit_plans(id, repo_id, sha, pr, user_id, event, action, base_ref, head_ref, state, created_at) VALUES (?, ?, ?, ?, NULL, 'pull_request', 'opened', 'main', 'feature', 'cancelled', 0)",
    ).run(counter, f.repoId, f.sha, f.pr);
    db.query(
      "INSERT INTO run_jobs(run_id, plan_id, workflow_file, job_id, matrix, name, needs, skip_reason, job_key) VALUES (?, ?, '.github/workflows/ci.yml', 'test', '{}', 'test', '[]', NULL, ?)",
    ).run(f.id, counter, f.jobKey);
  }
  return f.id;
}

function finished(startedAt: number, seconds: number, extra: Partial<Fixture> = {}): string {
  return seed({
    runStatus: "passed",
    ...extra,
    order: { state: "done", startedAt, finishedAt: startedAt + seconds * SEC, seconds, ...extra.order },
  });
}

type Bindings = Record<string, string | number | bigint | boolean | null>;

function queryPlans(run: (target: Database) => void): string[][] {
  const captured: { sql: string; params: Bindings }[] = [];
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const statement = target.query(sql);
        return new Proxy(statement, {
          get(stmt, key) {
            if (key === "get" || key === "all") {
              return (params?: Bindings) => {
                captured.push({ sql, params: params ?? {} });
                const method = stmt[key].bind(stmt) as (p?: Bindings) => unknown;
                return method(params);
              };
            }
            return Reflect.get(stmt, key, stmt);
          },
        });
      };
    },
  }) as Database;
  run(proxy);
  return captured.map(({ sql, params }) =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[]).map((row) => row.detail),
  );
}

describe("activity aggregates", () => {
  test("empty table reports zeros for the UTC day", () => {
    expect(activity(db, NOW)).toEqual({ runningNow: 0, secondsToday: 0, dayStart: DAY_START, asOf: NOW, recent: [] });
  });

  test("counts only actually running orders, never queued or starting ones", () => {
    seed({ order: { startedAt: NOW - 100 * SEC } });
    seed({ runStatus: "queued", order: { state: "starting", startedAt: NOW - 50 * SEC } });
    seed({ runStatus: "queued", order: { state: "queued", startedAt: null } });
    seed({ order: { startedAt: NOW + 5 * SEC } });
    const result = activity(db, NOW);
    expect(result.runningNow).toBe(1);
    expect(result.secondsToday).toBe(100);
  });

  test("a cancelled run with an unfinished running order is no longer live", () => {
    seed({ runStatus: "cancelled", order: { state: "running", startedAt: NOW - 15 * SEC } });
    expect(activity(db, NOW)).toMatchObject({ runningNow: 0, secondsToday: 0, recent: [] });
  });

  test("clips jobs that straddle midnight and sums beyond the recent list", () => {
    finished(DAY_START - 30 * SEC, 90);
    seed({ order: { startedAt: DAY_START - DAY - 5 * SEC } }); // too old to be a live session
    seed({ order: { startedAt: NOW - 15 * SEC } });
    for (let i = 0; i < 40; i += 1) finished(NOW - (3000 - i) * SEC, 10);
    const result = activity(db, NOW);
    expect(result.recent).toHaveLength(30);
    expect(result.runningNow).toBe(1);
    expect(result.secondsToday).toBe(60 + 15 + 400);
  });

  test("keeps a long running job visible for its own timeout window", () => {
    seed({ order: { startedAt: NOW - 600 * SEC, timeoutSec: 3600 } });
    expect(activity(db, NOW)).toMatchObject({
      runningNow: 1,
      secondsToday: 600,
      recent: [{ status: "running", seconds: 600 }],
    });
  });

  test("never extrapolates a session during an outage", () => {
    seed({});
    expect(activity(db, NOW + 15 * SEC)).toMatchObject({ runningNow: 1, secondsToday: 10, recent: [{ seconds: 10 }] });
    expect(activity(db, NOW + 31 * SEC)).toMatchObject({ runningNow: 0, secondsToday: 0, recent: [] });
  });

  test("finished jobs use authoritative provider seconds and finished-yesterday jobs add nothing", () => {
    finished(NOW - 600 * SEC, 42, { order: { finishedAt: NOW - 1 * SEC } });
    finished(DAY_START - 600 * SEC, 300);
    expect(activity(db, NOW).secondsToday).toBe(42);
  });

  test("a failed run links to the latest later run on the same commit; passing runs and other commits do not", () => {
    const sha = "a".repeat(40);
    finished(NOW - 900 * SEC, 30, { runStatus: "error", sha });
    finished(NOW - 600 * SEC, 30, { runStatus: "failed", sha });
    finished(NOW - 300 * SEC, 40, { sha });
    finished(NOW - 200 * SEC, 20, { runStatus: "failed" });
    const recent = activity(db, NOW).recent;
    expect(recent.map((item) => item.rerun ?? null)).toEqual([
      null,
      null,
      { status: "passed", startedAt: NOW - 300 * SEC },
      { status: "passed", startedAt: NOW - 300 * SEC },
    ]);
  });

  test("a later run of another job on the same commit is not a rerun", () => {
    const sha = "c".repeat(40);
    finished(NOW - 900 * SEC, 30, { runStatus: "failed", sha, jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) });
    finished(NOW - 600 * SEC, 30, { sha, jobKey: runJobKey(".github/workflows/ci.yml", "lint", {}) });
    expect(activity(db, NOW).recent.map((item) => item.rerun ?? null)).toEqual([null, null]);
  });

  test("a failed run links to a later run of the same job even when another job ran in between", () => {
    const sha = "d".repeat(40);
    const testJob = runJobKey(".github/workflows/ci.yml", "test", { os: "ubuntu-latest" });
    const lintJob = runJobKey(".github/workflows/ci.yml", "lint", {});
    finished(NOW - 900 * SEC, 30, { runStatus: "failed", sha, jobKey: testJob });
    finished(NOW - 600 * SEC, 30, { sha, jobKey: lintJob });
    finished(NOW - 300 * SEC, 40, { sha, jobKey: testJob });
    const failed = activity(db, NOW).recent.find((item) => item.status === "failed");
    expect(failed?.rerun).toEqual({ status: "passed", startedAt: NOW - 300 * SEC });
  });

  test("a run with a job key never links to one without a job key, and neither links across the boundary", () => {
    const keyedSha = "e".repeat(40);
    finished(NOW - 900 * SEC, 30, { runStatus: "failed", sha: keyedSha, jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) });
    finished(NOW - 600 * SEC, 30, { sha: keyedSha });
    const unkeyedSha = "f".repeat(40);
    finished(NOW - 900 * SEC, 30, { runStatus: "failed", sha: unkeyedSha });
    finished(NOW - 600 * SEC, 30, { sha: unkeyedSha, jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) });
    const recent = activity(db, NOW).recent;
    expect(recent.filter((item) => item.status === "failed").map((item) => item.rerun ?? null)).toEqual([null, null]);
  });

  test("a not-started cancelled re-run does not outrank a later started passing re-run", () => {
    const sha = "b".repeat(40);
    finished(NOW - 900 * SEC, 30, { runStatus: "failed", sha });
    seed({ runStatus: "cancelled", sha, createdAt: NOW - 890 * SEC, order: { state: "closed", startedAt: null, finishedAt: null } });
    finished(NOW - 300 * SEC, 40, { sha });
    const failed = activity(db, NOW).recent.find((item) => item.status === "failed");
    expect(failed?.rerun).toEqual({ status: "passed", startedAt: NOW - 300 * SEC });
  });

  test("revoked privacy still counts as usage but the item leaves the public list", () => {
    finished(NOW - 200 * SEC, 20, { order: { publicUntil: NOW } });
    finished(NOW - 100 * SEC, 30, { repoId: 2, repoName: "acme/off", enabled: 0 });
    const result = activity(db, NOW);
    expect(result.secondsToday).toBe(50);
    expect(result.recent).toEqual([]);
  });
});

describe("activity history cost", () => {
  test("expired history does not change today's totals or the latest 30 order", () => {
    for (let i = 0; i < 50; i += 1) finished(DAY_START - (i + 2) * DAY, 300, { order: { publicUntil: 0 } });
    finished(DAY_START - 30 * SEC, 90, { order: { publicUntil: 0 } });
    seed({ order: { startedAt: NOW - 15 * SEC } });
    for (let i = 0; i < 35; i += 1) finished(NOW - (100 + i) * SEC, 1);
    const result = activity(db, NOW);
    expect(result.secondsToday).toBe(60 + 15 + 35);
    expect(result.runningNow).toBe(1);
    expect(result.recent).toHaveLength(30);
    const starts = result.recent.map((item) => item.startedAt);
    expect(starts).toEqual([...starts].sort((a, b) => b - a));
    expect(result.recent[0]?.status).toBe("running");
  });

  test("aggregate and recent cost does not grow with expired history", () => {
    const seedHistory = (count: number, offset: number) => {
      db.transaction(() => {
        for (let i = 0; i < count; i += 1) {
          finished(DAY_START - (offset + i + 1) * 3600 * SEC, 5, { order: { publicUntil: 0 } });
        }
      })();
    };
    const medianMs = (fn: () => void) => {
      const samples: number[] = [];
      for (let i = 0; i < 21; i += 1) {
        const start = performance.now();
        fn();
        samples.push(performance.now() - start);
      }
      return samples.sort((a, b) => a - b)[10]!;
    };
    seedHistory(40, 0);
    const small = medianMs(() => {
      activity(db, NOW);
    });
    seedHistory(3960, 40);
    const large = medianMs(() => {
      activity(db, NOW);
    });
    expect(large).toBeLessThanOrEqual(Math.max(small * 20, 1));
  });

  test("aggregate and recent queries do not scan expired history", () => {
    for (let i = 0; i < 200; i += 1) finished(DAY_START - (i + 1) * 3600 * SEC, 5, { order: { publicUntil: 0 } });
    const plans = queryPlans((target) => {
      activity(target, NOW);
    });
    expect(plans).toHaveLength(2);
    for (const plan of plans) expect(plan.filter((line) => /^SCAN (?!\()/.test(line))).toEqual([]);
    expect(plans[0]!.join("\n")).toContain("USING INDEX fish_ended");
    expect(plans[0]!.join("\n")).not.toContain("USING INDEX fish_started");
    expect(plans[1]!.join("\n")).not.toContain("runs_status_created");
  });
});

describe("activity recent list", () => {
  test("exposes only neutral fields, newest first", () => {
    const older = finished(NOW - 500 * SEC, 20, { pr: 7 });
    const newer = seed({ order: { startedAt: NOW - 90 * SEC } });
    const result = activity(db, NOW);
    expect(result.recent).toEqual([
      {
        repo: "acme/app",
        sha: (2).toString(16).padStart(40, "0"),
        pr: null,
        runner: "Open-0a1b2c",
        status: "running",
        startedAt: NOW - 90 * SEC,
        seconds: 90,
        reason: null,
        internal: true,
      },
      {
        repo: "acme/app",
        sha: (1).toString(16).padStart(40, "0"),
        pr: 7,
        runner: "Open-0a1b2c",
        status: "passed",
        startedAt: NOW - 500 * SEC,
        seconds: 20,
        reason: null,
        internal: true,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(older);
    expect(JSON.stringify(result)).not.toContain(newer);
  });

  test("a pass that left jobs out says how many, without the repository's words (#560)", () => {
    const scope = { ran: "job-name-of-the-repo", jobs: 1, total: 12, more: false, notRun: ["another-name"], tests: 3 };
    for (const [i, change] of [{}, { total: 1, notRun: [] }, { total: 1, notRun: [], tests: 0 }].entries()) {
      db.query("UPDATE runs SET log = ? WHERE id = ?").run(`secret-looking output\n${scopeLog({ ...scope, ...change })}`, finished(NOW - (100 - i) * SEC, 20));
    }
    const result = activity(db, NOW);
    expect(result.recent.map((item) => item.coverage)).toEqual([{ uncounted: true }, undefined, { jobs: 1, total: 12 }]);
    for (const text of ["job-name-of-the-repo", "another-name", "secret-looking"]) expect(JSON.stringify(result)).not.toContain(text);
  });

  test("says why OpenCI could not run a job, but never shows test output", () => {
    const refused = finished(NOW - 300 * SEC, 31);
    const failing = finished(NOW - 200 * SEC, 9);
    const placed = finished(NOW - 100 * SEC, 1);
    db.query("UPDATE runs SET status = 'error', log = ? WHERE id = ?").run("[openci-runner] source archive exceeds the download size cap\n", refused);
    db.query("UPDATE runs SET status = 'failed', log = ? WHERE id = ?").run("not ok 1 - leaks secret-ish output\n", failing);
    db.query("UPDATE runs SET status = 'error', log = ? WHERE id = ?").run("Runner placement failed.", placed);
    expect(activity(db, NOW).recent.map((item) => [item.status, item.reason])).toEqual([
      ["error", "Runner placement failed."],
      ["failed", null],
      ["error", "source archive exceeds the download size cap"],
    ]);
  });

  test("shows billedSeconds only for an error run whose seconds were charged", () => {
    const disk = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";
    const first = finished(NOW - 300 * SEC, 30);
    const bigger = finished(NOW - 200 * SEC, 25);
    db.query("UPDATE runs SET status = 'error', log = ? WHERE id = ?").run(disk, first);
    db.query("UPDATE fish_orders SET disk_billed = 0, needs_bigger = 1 WHERE run_id = ?").run(first);
    db.query("UPDATE runs SET status = 'error', log = ? WHERE id = ?").run(disk, bigger);
    db.query("UPDATE fish_orders SET disk_billed = 1 WHERE run_id = ?").run(bigger);
    expect(activity(db, NOW).recent.map((item) => [item.status, item.billedSeconds, item.biggerNext])).toEqual([
      ["error", 25, undefined],
      ["error", undefined, true],
    ]);
  });

  test("drops records with unverified runner, sha, or repo identity", () => {
    seed({ order: { runner: "alice" } });
    seed({ order: { runner: "Open-0A1B2C" } });
    seed({ order: { runner: "Open-0a1b2c\n" } });
    seed({ sha: "z".repeat(40) });
    seed({ repoId: 5, repoName: "acme/renamed" });
    db.query("UPDATE runs SET repo = 'acme/stale' WHERE repo_id = 5").run();
    seed({ repoId: 6, repoName: "acme/ok" });
    const names = activity(db, NOW).recent.map((item) => item.repo);
    expect(names).toEqual(["acme/ok"]);
  });

  test("marks operator check runs so the page can fold them, without hiding them", () => {
    finished(NOW - 300 * SEC, 5);
    const check = finished(NOW - 200 * SEC, 6, { runStatus: "failed" });
    db.query("INSERT INTO check_runs(run_id, at) VALUES (?, ?)").run(check, NOW);
    expect(activity(db, NOW).recent.map((item) => [item.status, item.check ?? false])).toEqual([
      ["failed", true],
      ["passed", false],
    ]);
  });

  test("keeps at most 30 items", () => {
    for (let i = 0; i < 35; i += 1) finished(NOW - 1000 * SEC, 5);
    const { recent } = activity(db, NOW);
    expect(recent).toHaveLength(30);
  });
});

describe("noTestsNote", () => {
  const SENDING = "[openci-runner] no-tests: nothing was run: these workflows only deploy, publish or release, which OpenCI never does. To run tests, add .openci.yml with `command: <shell command>` at the repository root";

  test("a repository with nothing but deploy jobs is told so, in fixed words, also below other lines of the runner", () => {
    for (const log of [`${SENDING}\n`, `2 files were not read\n${SENDING}\n`]) {
      const note = noTestsNote(log);
      expect(note.title).toBe("Nothing to run but deploy jobs / 배포 job뿐이라 돌리지 않음");
      expect(note.summary).toContain("OpenCI never deploys, publishes or releases");
      expect(note.summary).toContain("OpenCI는 배포나 게시를 하지 않으므로");
      expect(note.summary.match(/`command: \.\.\.`/g)).toHaveLength(2);
      expect(note.summary).not.toContain("<shell command>");
    }
  });

  test("every other no-tests run keeps the words it had, also when only the job's own output says so", () => {
    for (const log of [
      "[openci-runner] no-tests: nothing to run. Add .openci.yml\n",
      "[openci-runner] no-tests: nothing was run: another reason\n",
      "no-tests: nothing to run\nthese workflows only deploy, publish or release\n",
      `${SENDING}\n[openci-runner] no-tests: no test files\n`,
    ]) expect(noTestsNote(log)).toEqual({ title: "No tests found / 테스트를 못 찾음", summary: NO_TESTS_SUMMARY });
  });
});

describe("isNoTests", () => {
  test("only an error whose log or runner note starts with no-tests: counts", () => {
    expect(isNoTests("error", "no-tests: nothing to run\nsecond line")).toBe(true);
    expect(isNoTests("error", "  \nno-tests: x")).toBe(true);
    expect(isNoTests("error", "[openci-runner] no-tests: no test files")).toBe(true);
    expect(isNoTests("error", "building...\n[openci-runner] no-tests: no test files\n")).toBe(true);
    for (const [status, log] of [["failed", "no-tests: x"], ["passed", "no-tests: x"], ["error", "the no-tests: marker is not first"], ["error", "no tests"], ["error", null], ["error", ""]] as const) {
      expect(isNoTests(status, log), `${status} ${log}`).toBe(false);
    }
  });
});

describe("scopeNote", () => {
  const log = (jobs: number, total: number, ran: string, notRun: string[], tests: number, before = "ok\n", more = false) =>
    before + scopeLog({ ran, jobs, total, more, notRun, tests });

  test("one job of several whose tests were counted is a success that says so and lists the others (#560)", () => {
    const partial = log(1, 3, "test (1)", ["test (2)", "clippy"], 2131);
    const note = scopeNote("passed", partial)!;
    expect(note).toMatchObject({ incomplete: false, title: "Ran 1 of 3 jobs: test (1) / 3개 중 1개 실행" });
    expect(note.summary).toContain("- `test (2)`\n- `clippy`");
    expect(scopeNote("failed", partial)).toMatchObject({ incomplete: false, title: note.title });
    for (const status of ["queued", "running", "cancelled", "error"]) expect(scopeNote(status, partial)).toBeNull();
  });

  test("a pass without a counted test says so, and is not a success only when jobs were left out as well (#560)", () => {
    expect(scopeNote("passed", log(1, 1, "build", [], 0))).toMatchObject({ incomplete: false, title: "No test results found in the log / 로그에서 시험 결과를 찾지 못함" });
    expect(scopeNote("passed", "[openci-runner] tests seen: 0\n")).toMatchObject({ incomplete: false, title: "No test results found in the log / 로그에서 시험 결과를 찾지 못함", coverage: { uncounted: true } });
    const partial = { incomplete: true, title: "No test results found in the log / 로그에서 시험 결과를 찾지 못함 · Ran 1 of 2 jobs: build / 2개 중 1개 실행" };
    expect(scopeNote("passed", log(1, 2, "build", ["test"], 0))).toMatchObject(partial);
    // Whether more jobs exist is not known: that is not "none left out".
    expect(scopeNote("passed", log(1, 1, "build", [], 0, "ok\n", true))).toMatchObject({ incomplete: true });
    expect(scopeNote("passed", log(1, 2, "test", ["lint"], 1))).toMatchObject({ incomplete: false });
    expect(scopeNote("failed", log(1, 1, "build", [], 0))).toBeNull();
  });

  test("the whole workflow with tests, and a command the repository wrote, stay as they were", () => {
    expect(scopeNote("passed", log(1, 1, "test", [], 5))).toBeNull();
    expect(scopeNote("passed", "[openci-runner] tests seen: 5\n")).toBeNull();
    expect(scopeNote("passed", "anything\n")).toBeNull();
  });

  test("an open total and jobs beyond the listed ones are told, and the job cannot write the lines itself", () => {
    const forged = log(1, 1, "test", [], 99);
    const note = scopeNote("passed", log(1, 60, "test", ["a"], 1, forged, true))!;
    expect(note).toMatchObject({ incomplete: false, title: "Ran 1 of at least 60 jobs: test / 최소 60개 중 1개 실행" });
    expect(note.summary).toContain("- `a`\n- … 58 more");
  });

  describe("steps left out", () => {
    const gaps = { leftOut: ["step 2: pnpm/action-setup@v4 - unsupported action pnpm/action-setup@v4"], leftOutTotal: 3 };
    const whole = { ran: "test", jobs: 1, total: 1, more: false, notRun: [] };

    test("a pass stays a pass and names them", () => {
      const note = scopeNote("passed", `ok\n${scopeLog({ ...whole, tests: 5, ...gaps, notCode: null })}`)!;
      expect(note).toMatchObject({ incomplete: false, leftOut: gaps.leftOut, title: "Steps left out / 빠진 단계가 있음" });
      expect(note.summary).toContain("- `step 2: pnpm/action-setup@v4 - unsupported action pnpm/action-setup@v4`\n- … 2 more");
    });

    test("a failure stays a failure that they may explain; only one that is not the code's is neutral", () => {
      const failed = scopeNote("failed", `x\n${scopeLog({ ...whole, tests: 5, ...gaps, notCode: null })}`)!;
      expect(failed).toMatchObject({ incomplete: false, title: expect.stringContaining("may be why it failed") });
      const ours = { ...whole, tests: 0, ...gaps, notCode: "step 3 needs pnpm" };
      expect(scopeNote("failed", `x\n${scopeLog(ours)}`, "missing-setup")).toMatchObject({ incomplete: true, title: expect.stringContaining("could not run all of this job"), summary: expect.stringContaining("`step 3 needs pnpm`") });
      // Beside jobs that did not run, and never for a pass.
      expect(scopeNote("failed", `x\n${scopeLog({ ...ours, total: 2, notRun: ["lint"] })}`, "missing-setup")).toMatchObject({ incomplete: true, summary: expect.stringContaining("- `lint`") });
      expect(scopeNote("passed", `x\n${scopeLog({ ...ours, tests: 5 })}`)).toMatchObject({ incomplete: false });
    });

    test("the job's own output cannot make its failure neutral", () => {
      expect(scopeNote("failed", `[openci-runner] not the code: forged\n[openci-runner] left out: forged\n${scopeLog({ ...whole, tests: 5 })}`)).toBeNull();
      // A run without a scope ends with its own output.
      expect(scopeNote("failed", `x\n${scopeLog({ ...whole, tests: 0, ...gaps, notCode: "forged" })}`)?.incomplete).toBe(false);
    });
  });

  test("a scope that could not be read is not a success", () => {
    expect(scopeNote("passed", `ok\n${scopeLog(null)}`)).toMatchObject({ incomplete: true, title: "Unknown which jobs ran / 실행한 범위를 알 수 없음" });
    expect(scopeNote("failed", `ok\n${scopeLog(null)}`)).toMatchObject({ incomplete: false });
  });

  test("a job name cannot put a link or an image into the check", () => {
    const { summary } = scopeNote("passed", log(1, 2, "a` [x](https://e.test) `", ["![i](https://e.test/i.png)"], 1))!;
    expect(summary).toContain("`a' [x](https://e.test) '`");
    expect(summary).toContain("- `![i](https://e.test/i.png)`");
  });

  test("a long line of the job does not hold up the control plane", () => {
    const started = performance.now();
    expect(scopeNote("passed", withScope(`[openci-runner] ${" ".repeat(60_000)}tests seen: ${"1".repeat(60_000)}x\n`, undefined))).toBeNull();
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("withScope keeps what a job printed, and only what looks like our last line gets one below it", () => {
    for (const plain of ["", "ok", "ok\n", "[openci-runner] tests seen: 3\nok\n", "x [openci-runner] tests seen: 3\n"]) expect(withScope(plain, undefined)).toBe(plain);
    expect(withScope("ok\n[openci-runner] tests seen: 3", undefined)).toBe("ok\n[openci-runner] tests seen: 3\n[openci-runner] scope: none\n");
    expect(withScope("ok", null)).toBe("ok\n[openci-runner] scope: unreadable\n");
    expect(scopeNote("passed", "[openci] derived from .github/workflows/ci.yml, job test: 10 steps\nok\n")).toBeNull();
  });
});

describe("runCoverage", () => {
  const log = (over: Partial<Parameters<typeof scopeLog>[0] & object>) => `ok\n${scopeLog({ ran: "test", jobs: 1, total: 1, more: false, notRun: [], tests: 5, ...over })}`;

  test("tells the pages what the check's title tells", () => {
    expect(runCoverage("passed", log({ total: 12 }))).toEqual({ jobs: 1, total: 12, job: "test" });
    expect(runCoverage("failed", log({ total: 12, more: true, tests: 0 }))).toEqual({ jobs: 1, total: 12, job: "test", more: true });
    expect(runCoverage("passed", log({ total: 2, tests: 0 }))).toEqual({ jobs: 1, total: 2, job: "test", uncounted: true });
    expect(runCoverage("passed", log({ tests: 0 }))).toEqual({ uncounted: true });
    expect(runCoverage("passed", `ok\n${scopeLog(null)}`)).toEqual({ unknown: true });
  });

  test("a run that covered everything, left only steps out, or did not finish has none", () => {
    expect(runCoverage("passed", log({}))).toBeNull();
    expect(runCoverage("passed", log({ leftOut: ["step 2: x"], leftOutTotal: 1 }))).toBeNull();
    expect(runCoverage("passed", "anything\n")).toBeNull();
    expect(runCoverage("passed", null)).toBeNull();
    for (const status of ["queued", "running", "cancelled", "error"]) expect(runCoverage(status, log({ total: 12 }))).toBeNull();
  });
});

describe("skippedSecretsNote", () => {
  const log = [
    "[openci] derived from .github/workflows/ci.yml, job test (test): 3 steps",
    "[openci] step 1: actions/checkout@v4 - source is already at /work",
    "[openci] step 2: npm test - skipped: references secrets",
    "[openci] step 3: some/unknown@v1 - skipped: unsupported action some/unknown@v1",
    "[openci] all steps finished",
  ].join("\n");

  test("a finished run that skipped steps referencing secrets lists each step and reason", () => {
    for (const status of ["passed", "failed"]) {
      expect(skippedSecretsNote(status, log)).toEqual({
        title: SKIPPED_SECRETS_TITLE,
        summary: expect.stringContaining("- step 2: npm test — references secrets"),
      });
    }
    expect(skippedSecretsNote("passed", log)?.summary).not.toContain("unsupported action");
  });

  test("steps skipped inside a local composite action are listed with their dotted number", () => {
    expect(skippedSecretsNote("passed", "[openci] step 3.1.2: publish - skipped: references secrets\n")?.summary).toContain("- step 3.1.2: publish — references secrets");
  });

  test("only finished runs with a secret-skipped step get the note", () => {
    expect(skippedSecretsNote("passed", "[openci] step 1: npm test - skipped: condition is false\n")).toBeNull();
    for (const status of ["queued", "running", "cancelled", "error"]) expect(skippedSecretsNote(status, log)).toBeNull();
    expect(skippedSecretsNote("passed", null)).toBeNull();
    expect(skippedSecretsNote("passed", "")).toBeNull();
  });

  test("lists at most 20 skipped steps and counts the rest", () => {
    const many = Array.from({ length: 23 }, (_, i) => `[openci] step ${i + 1}: s${i + 1} - skipped: references secrets`).join("\n");
    const note = skippedSecretsNote("failed", many);
    expect(note?.summary).toContain("- step 20: s20 — references secrets");
    expect(note?.summary).not.toContain("- step 21:");
    expect(note?.summary).toContain("- … 3 more");
  });
});

describe("decorateRuns", () => {
  function runOf(id: string, status: Run["status"]): Run {
    const row = db.query("SELECT repo_id, repo, sha FROM runs WHERE id = ?").get(id) as {
      repo_id: number;
      repo: string;
      sha: string;
    };
    return { id, repoId: row.repo_id, repo: row.repo, sha: row.sha, status, createdAt: 0, startedAt: null, finishedAt: null };
  }

  test("adds execution to started fishbowl runs and leaves inputs unmutated", () => {
    const running = seed({ order: { startedAt: NOW - 75 * SEC } });
    const done = finished(NOW - 400 * SEC, 33);
    const plain = runOf(running, "running");
    const [a, b] = decorateRuns(db, [plain, runOf(done, "passed")], NOW);
    expect(a?.execution).toEqual({ runner: "Open-0a1b2c", provider: "openci", startedAt: NOW - 75 * SEC, seconds: 75, internal: true });
    expect(b?.execution).toEqual({ runner: "Open-0a1b2c", provider: "openci", startedAt: NOW - 400 * SEC, seconds: 33, internal: true });
    expect(plain.execution).toBeUndefined();
  });

  test("marks only capacity-blocked queued runs", () => {
    const blocked = seed({ runStatus: "queued", order: { state: "queued", startedAt: null, capacityLimited: 1 } });
    const waiting = seed({ runStatus: "queued", order: { state: "queued", startedAt: null } });
    const starting = seed({ runStatus: "queued", order: { state: "starting", startedAt: NOW - SEC, capacityLimited: 1 } });
    const out = decorateRuns(db, [runOf(blocked, "queued"), runOf(waiting, "queued"), runOf(starting, "queued")], NOW);
    expect(out.map((run) => run.capacityLimited)).toEqual([true, undefined, undefined]);
    expect(out.every((run) => run.execution === undefined)).toBe(true);
  });

  test("withholds execution when privacy is expired, repo is disabled, or run identity mismatches", () => {
    const expired = seed({ order: { publicUntil: NOW } });
    const disabled = seed({ repoId: 2, repoName: "acme/off", enabled: 0 });
    const mismatch = seed({ repoId: 3, repoName: "acme/three" });
    const bad = runOf(mismatch, "running");
    const out = decorateRuns(db, [runOf(expired, "running"), runOf(disabled, "running"), { ...bad, repoId: 99 }, bad], NOW);
    expect(out.map((run) => run.execution === undefined)).toEqual([true, true, true, false]);
  });

  test("handles more runs than one query chunk", () => {
    const runs: Run[] = [];
    for (let i = 0; i < 450; i += 1) runs.push(runOf(seed({ repoId: 1 }), "running"));
    expect(decorateRuns(db, runs, NOW).every((run) => run.execution?.seconds === 10)).toBe(true);
  });
});
