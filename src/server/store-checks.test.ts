import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { DUE_CHECKS_SQL, STAGE_CASE, Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

const sha = (seed: string) => seed.padStart(40, "a").slice(-40);
type Owner = { userId: number; repo: NonNullable<ReturnType<Store["getRepo"]>> };

function fixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, settings, () => time);
  let nextId = 1;
  const owner = (): Owner => {
    const id = nextId++;
    const userId = store.upsertUser(`u${id}@example.test`, id);
    const repo = { id, fullName: `o/r${id}`, installationId: 1, defaultBranch: "main" };
    store.enableRepo(repo, userId);
    return { userId, repo: store.getRepo(id)! };
  };
  const enqueue = (who: Owner, seed: string, pr: number | null) => {
    const result = store.enqueue({ repo: who.repo, sha: sha(seed), pr, userId: who.userId });
    if (!result.ok || !result.created) throw new Error("enqueue failed");
    return result.run;
  };
  return {
    db, store, owner, enqueue,
    now: () => time,
    tick: (ms: number) => (time += ms),
  };
}

test("a finished run with a secret-skipped step reports the skipped step in its check summary", () => {
  const { db, store, owner, enqueue } = fixture();
  const who = owner();
  const run = enqueue(who, "s", 1);
  const log = [
    "[openci] step 1: actions/checkout@v4 - source is already at /work",
    "[openci] step 2: npm test - skipped: references secrets",
    "[openci] step 3: echo after",
    "[openci] all steps finished",
  ].join("\n");
  db.query("UPDATE runs SET status = 'passed', log = ? WHERE id = ?").run(log, run.id);
  expect(store.dueChecks(10).find((c) => c.id === run.id)).toMatchObject({
    stage: "success",
    note: { title: expect.stringContaining("secrets"), summary: expect.stringContaining("- step 2: npm test — references secrets") },
  });

  const other = enqueue(who, "t", 2);
  db.query("UPDATE runs SET status = 'passed', log = ? WHERE id = ?").run("[openci] step 1: npm test - skipped: condition is false\n", other.id);
  expect(store.dueChecks(10).find((c) => c.id === other.id)?.note).toBeUndefined();
});

test("a passed run of one job among several goes to GitHub as a success that says so, once, and a failed one stays a failure (#560)", () => {
  const { db, store, owner, enqueue } = fixture();
  const who = owner();
  const lines = "ok\n[openci-runner] ran 1 of 2 workflow jobs: test (1)\n[openci-runner] job not run: test (2)\n[openci-runner] tests seen: 3\n";
  const passed = enqueue(who, "p", 1);
  const failed = enqueue(who, "f", 2);
  for (const [run, status] of [[passed, "passed"], [failed, "failed"]] as const) db.query("UPDATE runs SET status = ?, log = ? WHERE id = ?").run(status, lines, run.id);
  const due = store.dueChecks(10);
  expect(due.find((c) => c.id === passed.id)).toMatchObject({ stage: "success", conclusion: "success", note: { title: "Ran 1 of 2 jobs: test (1) / 2개 중 1개 실행" } });
  expect(due.find((c) => c.id === failed.id)).toMatchObject({ stage: "failure", conclusion: "failure", note: { title: "Ran 1 of 2 jobs: test (1) / 2개 중 1개 실행" } });
  for (const check of due) store.checkReported(check.id, check.stage, 7, 0);
  expect(store.dueChecks(10)).toEqual([]);
});

test("the run itself carries what it covered, with and without its log", () => {
  const { db, store, owner, enqueue } = fixture();
  const who = owner(), run = enqueue(who, "c", 1);
  db.query("UPDATE runs SET status = 'passed', log = ? WHERE id = ?").run("ok\n[openci-runner] ran 1 of 2 workflow jobs: test (1)\n[openci-runner] job not run: test (2)\n[openci-runner] tests seen: 3\n", run.id);
  const coverage = { jobs: 1, total: 2, job: "test (1)" };
  expect(store.get(run.id, who.userId)).toMatchObject({ status: "passed", coverage });
  const listed = store.list(who.userId).find((r) => r.id === run.id)!;
  expect(listed).toMatchObject({ coverage });
  expect(listed).not.toHaveProperty("log");
});

test("a failure that is not the code's goes to GitHub as neutral, and the run itself stays failed", () => {
  const { db, store, owner, enqueue } = fixture();
  const run = enqueue(owner(), "n", 1);
  const lines = "[openci] step 2: x - skipped: references secrets\n[openci-runner] ran 1 of 1 workflow jobs: test\n[openci-runner] not the code: step 3 needs pnpm\n[openci-runner] left out: step 2: x - references secrets\n[openci-runner] tests seen: 0\n";
  db.query("UPDATE runs SET status = 'failed', log = ? WHERE id = ?").run(lines, run.id);
  const sent = () => store.dueChecks(10).find((c) => c.id === run.id)!;
  // The job can print these lines itself; only the ledger's reason counts.
  expect(sent()).toMatchObject({ stage: "failure", conclusion: "failure" });
  db.query("INSERT INTO fish_orders(run_id, state, neutral_reason) VALUES (?, 'closed', 'missing-setup')").run(run.id);
  const check = sent();
  expect(check).toMatchObject({ stage: "failure", conclusion: "neutral" });
  expect(check.note!.summary.match(/references secrets/g)).toHaveLength(1);
});

test("disk-shortage check notes give the first-shortage notice or the charged seconds, and charged memory errors state the charge", () => {
  const { db, store, owner, enqueue, now } = fixture();
  const who = owner();
  const note = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";
  const first = enqueue(who, "d", 1);
  db.query("UPDATE runs SET status = 'error', finished_at = ?, log = ? WHERE id = ?").run(now(), note, first.id);
  db.query("INSERT INTO fish_orders(run_id, state, started_at, finished_at, seconds, bigger, disk_billed, needs_bigger) VALUES (?, 'closed', ?, ?, 30, 0, 0, 1)").run(first.id, now() - 30_000, now());
  const bigger = enqueue(who, "e", 2);
  db.query("UPDATE runs SET status = 'error', finished_at = ?, log = ? WHERE id = ?").run(now(), note, bigger.id);
  db.query("INSERT INTO fish_orders(run_id, state, started_at, finished_at, seconds, bigger, disk_billed) VALUES (?, 'closed', ?, ?, 30, 1, 1)").run(bigger.id, now() - 30_000, now());
  const memory = enqueue(who, "f", 3);
  db.query("UPDATE runs SET status = 'error', finished_at = ?, log = ? WHERE id = ?").run(now(), "[openci-runner] no supported test layout: needs a bigger runner (the build ran out of memory on this one)\n", memory.id);
  db.query("INSERT INTO fish_orders(run_id, state, started_at, finished_at, seconds, tests_ran) VALUES (?, 'closed', ?, ?, 41, 1)").run(memory.id, now() - 41_000, now());
  const free = enqueue(who, "9", 4);
  db.query("UPDATE runs SET status = 'error', finished_at = ?, log = (SELECT log FROM runs WHERE id = ?) WHERE id = ?").run(now(), memory.id, free.id);
  db.query("INSERT INTO fish_orders(run_id, state, started_at, finished_at, seconds, tests_ran) VALUES (?, 'closed', ?, ?, 0, 1)").run(free.id, now(), now());
  const checks = store.dueChecks(10);
  expect(checks.find((c) => c.id === first.id)?.note).toMatchObject({
    title: "Needs a bigger runner / 더 큰 러너가 필요함",
    summary: expect.stringContaining("No credits were charged for this run. From the next run of this repository we use a bigger runner"),
  });
  expect(checks.find((c) => c.id === first.id)?.note?.summary).toContain("even if that runner also runs out of disk, the time it uses is charged");
  expect(checks.find((c) => c.id === bigger.id)?.note?.summary).toContain("The time it used was charged (30 seconds)");
  // A run that was not sent as public is never charged for it, so its check must not announce a charge.
  db.query("UPDATE fish_orders SET not_public = 1 WHERE run_id = ?").run(first.id);
  const kept = store.dueChecks(10).find((c) => c.id === first.id)?.note?.summary;
  expect(kept).toContain("No credits were charged for this run.");
  expect(kept).not.toContain("From the next run");
  expect(checks.find((c) => c.id === memory.id)?.note?.summary).toContain("The time it used was charged (41 seconds)");
  expect(checks.find((c) => c.id === memory.id)?.note?.summary).not.toContain("No credits were charged");
  expect(checks.find((c) => c.id === free.id)?.note?.summary).toContain("No credits were charged for this run. / ");
  expect(checks.find((c) => c.id === free.id)?.note?.summary).toContain("이 실행은 크레딧이 차감되지 않았어요.");
});

test("without a bigger runner, the free first disk-shortage note does not promise one", () => {
  const { db, store, owner, enqueue, now } = fixture();
  const who = owner();
  const note = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";
  const first = enqueue(who, "d", 1);
  db.query("UPDATE runs SET status = 'error', finished_at = ?, log = ? WHERE id = ?").run(now(), note, first.id);
  db.query("INSERT INTO fish_orders(run_id, state, started_at, finished_at, seconds, bigger, disk_billed, needs_bigger) VALUES (?, 'closed', ?, ?, 30, 0, 0, 0)").run(first.id, now() - 30_000, now());
  const check = store.dueChecks(10).find((c) => c.id === first.id);
  expect(check?.note?.summary).toContain("No credits were charged for this run.");
  expect(check?.note?.summary).not.toContain("From the next run");
  expect(store.get(first.id, who.userId)?.biggerNext).toBeUndefined();
});

test("idle due checks stay empty and use the partial index instead of scanning settled runs", () => {
  const { db, store, owner, enqueue, now, tick } = fixture();
  for (let h = 0; h < 5; h++) {
    const who = owner();
    for (let k = 0; k < 10; k++) {
      tick(3_700_000);
      const run = enqueue(who, `h${h}-${k}`, k + 1);
      store.cancelPr(who.repo.id, k + 1);
      store.checkReported(run.id, "cancelled", h * 10 + k + 1, 0);
    }
  }
  expect(store.dueChecks(20)).toEqual([]);

  const index = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_checks_due'")
    .get();
  expect(index?.sql).toMatch(/\bWHERE\b/i);
  expect(
    db.query<{ n: number }, []>(
      `SELECT COUNT(*) n FROM runs INDEXED BY runs_checks_due WHERE runs.check_stage IS NULL OR runs.check_stage <> ${STAGE_CASE}`,
    ).get()!.n,
  ).toBe(0);

  const retryIndex = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_checks_retry'")
    .get();
  expect(retryIndex?.sql).toMatch(/\bWHERE\b/i);
  expect(
    db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs INDEXED BY runs_checks_retry WHERE check_tries > 0").get()!.n,
  ).toBe(0);

  const plan = db
    .query<{ detail: string }, [number, number, number]>(`EXPLAIN QUERY PLAN ${DUE_CHECKS_SQL}`)
    .all(10, now(), 20)
    .map((row) => row.detail);
  expect(plan.some((detail) => detail.includes("USING INDEX runs_checks_due"))).toBe(true);
  expect(plan.some((detail) => detail.includes("USING INDEX runs_checks_retry"))).toBe(true);
  expect(plan.join("\n")).not.toMatch(/\bSCAN runs\b(?! USING INDEX)/);
});

test("stage changes make a reported run due again", () => {
  const { store, owner, enqueue } = fixture();
  const who = owner();
  const run = enqueue(who, "stage-1", 1);

  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "queued", checkId: null }]);
  store.checkReported(run.id, "queued", 11, 0);
  expect(store.dueChecks(20)).toEqual([]);

  const job = store.claim();
  expect(job?.id).toBe(run.id);
  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "in_progress", checkId: 11 }]);
  store.checkReported(run.id, "in_progress", 12, 0);
  expect(store.dueChecks(20)).toEqual([]);

  expect(store.complete(run.id, job!.lease, "passed", "")).toBe("ok");
  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "success", checkId: 12 }]);
  store.checkReported(run.id, "success", 13, 0);
  expect(store.dueChecks(20)).toEqual([]);

  const cancelled = enqueue(who, "stage-2", 2);
  expect(store.dueChecks(20)).toMatchObject([{ id: cancelled.id, stage: "queued" }]);
  store.checkReported(cancelled.id, "queued", 21, 0);
  store.cancelPr(who.repo.id, 2);
  expect(store.dueChecks(20)).toMatchObject([{ id: cancelled.id, stage: "cancelled", checkId: 21 }]);
});

test("a late check report for an advanced stage keeps the created check id without marking the stage reported", () => {
  const { db, store, owner, enqueue } = fixture();
  const who = owner();
  const run = enqueue(who, "late-1", 1);
  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "queued", checkId: null }]);
  const job = store.claim();
  expect(job?.id).toBe(run.id);
  expect(store.complete(run.id, job!.lease, "passed", "")).toBe("ok");

  store.checkReported(run.id, "queued", 11, 0);
  expect(
    db
      .query<{ check_id: number | null; check_stage: string | null }, [string]>("SELECT check_id, check_stage FROM runs WHERE id = ?")
      .get(run.id),
  ).toEqual({ check_id: 11, check_stage: null });
  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "success", checkId: 11 }]);

  store.checkReported(run.id, "success", 11, 0);
  expect(store.dueChecks(20)).toEqual([]);
  expect(
    db
      .query<{ check_id: number | null; check_stage: string | null }, [string]>("SELECT check_id, check_stage FROM runs WHERE id = ?")
      .get(run.id),
  ).toEqual({ check_id: 11, check_stage: "success" });
});

test("a late check report never overwrites an existing check id", () => {
  const { store, owner, enqueue } = fixture();
  const who = owner();
  const run = enqueue(who, "late-2", 2);
  store.checkReported(run.id, "queued", 21, 0);
  store.cancelPr(who.repo.id, 2);
  store.checkReported(run.id, "queued", 99, 0);
  expect(store.dueChecks(20)).toMatchObject([{ id: run.id, stage: "cancelled", checkId: 21 }]);
});

test("checkFailed backs off with capped exponential delays and stops after ten tries", () => {
  const { store, owner, enqueue, tick } = fixture();
  const run = enqueue(owner(), "retry-1", 1);
  expect(store.dueChecks(20).map((c) => c.id)).toEqual([run.id]);

  const delays = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000, 600_000, 600_000];
  for (let tries = 1; tries <= delays.length; tries++) {
    store.checkFailed(run.id, "queued", 0);
    tick(delays[tries - 1]! - 1);
    expect(store.dueChecks(20)).toEqual([]);
    tick(1);
    if (tries < 10) {
      expect(store.dueChecks(20).map((c) => c.id)).toEqual([run.id]);
    } else {
      expect(store.dueChecks(20)).toEqual([]);
    }
  }
  tick(10_000_000);
  expect(store.dueChecks(20)).toEqual([]);

  const reset = enqueue(owner(), "retry-reset", 1);
  store.checkFailed(reset.id, "queued", 0);
  tick(30_000);
  expect(store.dueChecks(20).map((c) => c.id)).toEqual([reset.id]);
  store.cancelPr(reset.repoId, 1);
  expect(store.dueChecks(20)).toMatchObject([{ id: reset.id, stage: "cancelled" }]);
});

test("dueChecks keeps created_at/id order and returns at most the requested batch", () => {
  const { store, owner, enqueue, tick } = fixture();
  const created: { id: string; createdAt: number }[] = [];
  for (let i = 0; i < 25; i++) {
    if (i % 2 === 0) tick(1_000);
    const run = enqueue(owner(), `order-${i}`, i + 1);
    created.push({ id: run.id, createdAt: run.createdAt });
  }
  const expected = [...created]
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => r.id);

  const first = store.dueChecks(20);
  expect(first.map((c) => c.id)).toEqual(expected.slice(0, 20));
  expect(first.every((c) => c.stage === "queued")).toBe(true);

  for (const [index, item] of first.entries()) store.checkReported(item.id, "queued", 100 + index, 0);
  expect(store.dueChecks(20).map((c) => c.id)).toEqual(expected.slice(20));
});
