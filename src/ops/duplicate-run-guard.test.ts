import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runJobKey } from "../server/db.ts";
import { account } from "../server/credits.ts";
import { isDiskShortage } from "../server/activity.ts";
import { DISK_FILLED, tooLittleDisk } from "../runner/src/batch-job.ts";

// The guard runs on the control-plane host against the live ledger, so each test copies the real script and
// repoints only its three path constants at a temporary database, audit log, and manual-run list.
const GUARD = join(import.meta.dir, "duplicate-run-guard.py");
const POLICY = { backOfQueue: -500, refuse: -1000 };
const SINCE = 1797900000000;

type World = { dir: string; script: string; db: string; audit: string; manual: string; grants: string };
type Copy = { id: string; status: string; testsRan: number; diskBilled?: number; seconds?: number; source?: string | null; ghJobId?: number | null; command?: string | null; log?: string | null; jobKey?: string; attempt?: number };

function world(): World {
  const dir = mkdtempSync(join(tmpdir(), "openci-dup-guard-"));
  const db = join(dir, "state.sqlite");
  const audit = join(dir, "credit-refunds.jsonl");
  const manual = join(dir, "manual-runs.txt");
  const grants = join(dir, "credit-grants.jsonl");
  writeFileSync(grants, "");
  const script = join(dir, "duplicate-run-guard.py");
  const source = readFileSync(GUARD, "utf8")
    .replace(/^DB = .*$/m, `DB = ${JSON.stringify(db)}`)
    .replace(/^AUDIT = .*$/m, `AUDIT = ${JSON.stringify(audit)}`)
    .replace(/^MANUAL = .*$/m, `MANUAL = ${JSON.stringify(manual)}`);
  writeFileSync(script, source);
  return { dir, script, db, audit, manual, grants };
}

function seed(w: World, copies: Copy[]) {
  const db = openDb(w.db);
  db.run("INSERT INTO users(id,email,created_at) VALUES (42, ?, 1)", ["u@example.test"]);
  db.run("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1, ?, 1, ?, 1, 42, 1)", ["o/r", "main"]);
  const sha = "a".repeat(40);
  const hasJobs = copies.some((copy) => copy.jobKey !== undefined);
  if (hasJobs) {
    db.query("INSERT INTO commit_plans(id,repo_id,sha,pr,user_id,event,action,base_ref,head_ref,state,created_at) VALUES (1,1,?,NULL,42,'pull_request','opened','main','feature','ready',?)")
      .run(sha, SINCE);
  }
  const attempts = new Map<string, number>();
  copies.forEach((copy, index) => {
    const created = SINCE + 1000;
    const finished = SINCE + 5000 + index * 4000;
    db.query("INSERT INTO runs(id,user_id,repo_id,repo,sha,pr,status,created_at,finished_at,log,source,gh_job_id,command) VALUES (?,42,1,?,?,NULL,?,?,?,?,?,?,?)")
      .run(copy.id, "o/r", sha, copy.status, created, finished, copy.log ?? null, copy.source ?? null, copy.ghJobId ?? null, copy.command ?? null);
    db.query("INSERT INTO fish_orders(run_id,state,seconds,finished_at,tests_ran,disk_billed,requested_at) VALUES (?,?,?,?,?,?,?)")
      .run(copy.id, "closed", copy.seconds ?? 10, finished, copy.testsRan, copy.diskBilled ?? 0, SINCE);
    if (copy.jobKey !== undefined) {
      const attempt = copy.attempt ?? (attempts.get(copy.jobKey) ?? 0) + 1;
      attempts.set(copy.jobKey, attempt);
      db.query("INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt) VALUES (?,1,'.github/workflows/ci.yml','test','{}','test','[]',NULL,?,?)")
        .run(copy.id, copy.jobKey, attempt);
    }
  });
  db.close();
}

function credit(w: World) {
  const db = openDb(w.db);
  const figures = account(db, 42, POLICY);
  db.close();
  return figures;
}

function auditRows(w: World): Array<Record<string, unknown>> {
  let text: string;
  try {
    text = readFileSync(w.audit, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function guard(w: World, args: string[] = []) {
  const proc = Bun.spawnSync(["python3", w.script, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function stripRefundSchema(w: World) {
  const db = openDb(w.db);
  db.run("DROP TRIGGER IF EXISTS credit_contributions_refund_recorded");
  db.run("DROP TRIGGER IF EXISTS credit_refunds_same_job");
  db.run("DROP TABLE IF EXISTS credit_refunds");
  db.close();
}

function ledgerCounts(w: World) {
  const db = openDb(w.db);
  try {
    return {
      refunds: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM credit_refunds").get()!.n,
      contributions: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM credit_contributions").get()!.n,
      triggers: db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('credit_refunds_same_job', 'credit_contributions_refund_recorded') ORDER BY name")
        .all()
        .map((row) => row.name),
    };
  } finally {
    db.close();
  }
}

async function guarded(w: World) {
  const proc = Bun.spawn(["python3", w.script, "--apply"], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, out, err };
}

test("a billed cancelled duplicate is refunded once (#99)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "cancelled", testsRan: 0 }]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain("DUP o/r@aaaaaaa pr=- runs=2 r1:passed:10 r2:cancelled:10");
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w)).toEqual([
      expect.objectContaining({ run_id: "r2", first_run_id: "r1", user_id: 42, seconds: 10 }),
    ]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("an error duplicate is refunded only when the runner delivered a test verdict (#100)", () => {
  const verdict = world();
  try {
    seed(verdict, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "error", testsRan: 1 }]);
    const run = guard(verdict, ["--apply"]);
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(verdict)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(verdict).map((row) => row.run_id)).toEqual(["r2"]);
  } finally {
    rmSync(verdict.dir, { recursive: true, force: true });
  }

  const noVerdict = world();
  try {
    seed(noVerdict, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "error", testsRan: 0 }]);
    const run = guard(noVerdict, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("REFUND");
    expect(credit(noVerdict)).toMatchObject({ spent: 10, earned: 0, balance: -10 });
    expect(auditRows(noVerdict)).toEqual([]);
  } finally {
    rmSync(noVerdict.dir, { recursive: true, force: true });
  }
}, 30000);

test("a passed duplicate keeps the charge when the first copy was never billed (#174)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "error", testsRan: 0 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 10, earned: 0, balance: -10 });
    expect(auditRows(w)).toEqual([]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a duplicate group keeps exactly one charge when the first copy is unbilled (#174)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "error", testsRan: 0 },
      { id: "r2", status: "passed", testsRan: 1 },
      { id: "r3", status: "passed", testsRan: 1 },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r3 /gm)?.length).toBe(1);
    expect(run.out).not.toContain("run=r2 ");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w)).toEqual([
      expect.objectContaining({ run_id: "r3", first_run_id: "r2", seconds: 10 }),
    ]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("an unbilled copy in the middle of a group is neither kept nor refunded (#174)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "passed", testsRan: 1 },
      { id: "r2", status: "error", testsRan: 0 },
      { id: "r3", status: "passed", testsRan: 1 },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND /gm)?.length).toBe(1);
    expect(run.out).toContain("run=r3 ");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r3"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a passed duplicate keeps the same one-refund behaviour when a first copy was billed", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const run = guard(w, ["--apply"]);
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("JIT matrix runs with distinct gh_job_ids on the same commit are not duplicates (#242)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "jit-900", status: "passed", testsRan: 1, seconds: 30, source: "jit", ghJobId: 900 },
      { id: "jit-901", status: "passed", testsRan: 1, seconds: 40, source: "jit", ghJobId: 901 },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 70, earned: 0, balance: -70 });
    expect(auditRows(w)).toEqual([]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a JIT run and a dispatch run on the same commit are never grouped or refunded (#242)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "jit-902", status: "passed", testsRan: 1, seconds: 30, source: "jit", ghJobId: 902 },
      { id: "dispatch", status: "passed", testsRan: 1, seconds: 30 },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 60, earned: 0, balance: -60 });
    expect(auditRows(w)).toEqual([]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("same-commit runs with different commands are not duplicates (#273)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "passed", testsRan: 1, command: "bun test" },
      { id: "r2", status: "passed", testsRan: 1, command: "bun run lint" },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
    expect(auditRows(w)).toEqual([]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("same-commit runs with the same command are still refunded and another command is kept (#273)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "passed", testsRan: 1, command: "bun test" },
      { id: "r2", status: "passed", testsRan: 1, command: "bun test" },
      { id: "r3", status: "passed", testsRan: 1, command: "bun run lint" },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(run.out).not.toContain("run=r3 ");
    expect(credit(w)).toMatchObject({ spent: 30, earned: 10, balance: -20 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r2"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a duplicate pair on the non-first command in a mixed group is still refunded (#273)", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "passed", testsRan: 1, command: "bun test" },
      { id: "r2", status: "passed", testsRan: 1, command: "bun run lint" },
      { id: "r3", status: "passed", testsRan: 1, command: "bun run lint" },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r3 /gm)?.length).toBe(1);
    expect(run.out).not.toContain("run=r2 ");
    expect(credit(w)).toMatchObject({ spent: 30, earned: 10, balance: -20 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r3"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a failed audit append cannot refund the same duplicate twice (#101)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    writeFileSync(w.audit, '{"run_id":"none"}\n');
    chmodSync(w.audit, 0o444);
    const first = guard(w, ["--apply"]);
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("PermissionError");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10 });

    chmodSync(w.audit, 0o644);
    const retry = guard(w, ["--apply"]);
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    expect(retry.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["none", "r2"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a truncated final audit line is ignored for a fresh duplicate refund (#299)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const earlier = JSON.stringify({
      at: 1,
      run_id: "r0",
      first_run_id: "r00",
      user_id: 42,
      repo: "o/r",
      sha: "b".repeat(40),
      pr: null,
      seconds: 5,
      reason: "earlier refund",
    });
    writeFileSync(w.audit, `${earlier}\n{"run_id":"r2","first_run_id":"r1","seconds":10`);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w)).toEqual([
      expect.objectContaining({ run_id: "r0", first_run_id: "r00", seconds: 5 }),
      expect.objectContaining({ run_id: "r2", first_run_id: "r1", seconds: 10 }),
    ]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a truncated final audit line after a committed refund is repaired from the ledger (#299)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const first = guard(w, ["--apply"]);
    expect(first.code).toBe(0);
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r2"]);
    const complete = readFileSync(w.audit, "utf8").trimEnd();
    writeFileSync(w.audit, complete.slice(0, -12));

    const retry = guard(w, ["--apply"]);
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    expect(retry.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w)).toEqual([
      expect.objectContaining({ run_id: "r2", first_run_id: "r1", user_id: 42, seconds: 10 }),
    ]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a malformed interior audit line still raises JSONDecodeError (#299)", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    writeFileSync(w.audit, '{"run_id":"broken"\n{"run_id":"r2"}\n');
    const run = guard(w, ["--apply"]);
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("JSONDecodeError");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("concurrent guard invocations refund a duplicate at most once (#101)", async () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const runs = await Promise.all(Array.from({ length: 4 }, () => guarded(w)));
    for (const run of runs) {
      expect(run.err).toBe("");
      expect(run.code).toBe(0);
    }
    expect(runs.flatMap((run) => run.out.match(/^REFUND /gm) ?? []).length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10 });
    expect(auditRows(w).filter((row) => row.run_id === "r2").length).toBe(1);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("the runner's current disk notes are recognized by the server reader and the duplicate guard together", () => {
  const notes = [
    `[openci-runner] ${DISK_FILLED}\n`,
    `[openci-runner] ${tooLittleDisk(3 * 1024 ** 3, 1024 ** 3)}\n`,
    "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n",
  ];
  for (const note of notes) {
    expect(isDiskShortage("error", note)).toBe(true);
    // A customer output line that looks like the note cannot replace the runner's own last note line.
    expect(isDiskShortage("error", `${note}[openci-runner] sandbox setup failed\n`)).toBe(false);
    const w = world();
    try {
      seed(w, [
        { id: "r1", status: "error", testsRan: 0, seconds: 30, log: note },
        { id: "r2", status: "error", testsRan: 0, diskBilled: 1, seconds: 30, log: note },
      ]);
      const run = guard(w, ["--apply"]);
      expect(run.err).toBe("");
      expect(run.code).toBe(0);
      expect(run.out).not.toContain("DUP");
      expect(run.out).not.toContain("REFUND");
      expect(credit(w)).toMatchObject({ spent: 30, earned: 0, balance: -30 });
    } finally {
      rmSync(w.dir, { recursive: true, force: true });
    }
  }
}, 30000);

test("the unbilled disk-error first run is not a duplicate of its bigger-runner retry", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "error", testsRan: 0, seconds: 30, log: "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n" },
      { id: "r2", status: "passed", testsRan: 1, seconds: 30 },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 30, earned: 0, balance: -30 });
    expect(auditRows(w)).toEqual([]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a billed bigger-runner disk-shortage error is treated as billed, not as the free first run", () => {
  const w = world();
  try {
    const note = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";
    seed(w, [
      { id: "r1", status: "error", testsRan: 0, diskBilled: 0, seconds: 30, log: note },
      { id: "r2", status: "error", testsRan: 0, diskBilled: 1, seconds: 30, log: note },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 30, earned: 0, balance: -30 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("duplicate billed bigger-runner disk-shortage errors keep one charge and refund the rest", () => {
  const w = world();
  try {
    const note = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";
    seed(w, [
      { id: "r1", status: "error", testsRan: 0, diskBilled: 1, seconds: 30, log: note },
      { id: "r2", status: "error", testsRan: 0, diskBilled: 1, seconds: 30, log: note },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain("DUP o/r@aaaaaaa pr=- runs=2 r1:error:30 r2:error:30");
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 60, earned: 30, balance: -30 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r2"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("three billed jobs of one commit are not duplicates and none is refunded", () => {
  const w = world();
  try {
    seed(w, [
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) },
      { id: "j2", status: "passed", testsRan: 1, seconds: 20, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "lint", {}) },
      { id: "j3", status: "passed", testsRan: 1, seconds: 30, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "build", {}) },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("DUP");
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 60, earned: 0, balance: -60 });
    expect(auditRows(w)).toEqual([]);
    expect(ledgerCounts(w)).toMatchObject({ refunds: 0, contributions: 0 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a second billed run of the same job of one commit is refunded exactly once", () => {
  const w = world();
  try {
    const testJob = runJobKey(".github/workflows/ci.yml", "test", {});
    seed(w, [
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
      { id: "j2", status: "passed", testsRan: 1, seconds: 20, source: "job", jobKey: testJob },
      { id: "j3", status: "passed", testsRan: 1, seconds: 30, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "lint", {}) },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain("DUP o/r@aaaaaaa pr=- runs=2 j1:passed:10 j2:passed:20");
    expect(run.out.match(/^REFUND .*run=j2 /gm)?.length).toBe(1);
    expect(run.out).not.toContain("run=j3 ");
    expect(credit(w)).toMatchObject({ spent: 60, earned: 20, balance: -40 });
    expect(auditRows(w)).toEqual([
      expect.objectContaining({ run_id: "j2", first_run_id: "j1", seconds: 20 }),
    ]);
    expect(ledgerCounts(w)).toMatchObject({ refunds: 1, contributions: 1 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("the guard still works on a database without the run_jobs table", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    const db = openDb(w.db);
    db.run("DROP TRIGGER credit_contributions_refund_recorded");
    db.run("DROP TRIGGER credit_refunds_same_job");
    db.run("DROP TABLE run_jobs");
    db.close();
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r2"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("--dry-run prints the refunds without writing contributions, refunds or audit lines", () => {
  const w = world();
  try {
    seed(w, [
      { id: "o1", status: "passed", testsRan: 1, seconds: 10 },
      { id: "o2", status: "passed", testsRan: 1, seconds: 10 },
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) },
      { id: "j2", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: runJobKey(".github/workflows/ci.yml", "test", {}) },
    ]);
    const run = guard(w, ["--dry-run", "--db", w.db, "--audit", w.audit, "--manual", w.manual]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=o2 /gm)?.length).toBe(1);
    expect(run.out.match(/^REFUND .*run=j2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 40, earned: 0, balance: -40 });
    expect(auditRows(w)).toEqual([]);
    expect(ledgerCounts(w)).toMatchObject({ refunds: 0, contributions: 0 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("the new script does not refund runs already recorded by the old audit file", () => {
  const w = world();
  try {
    const testJob = runJobKey(".github/workflows/ci.yml", "test", {});
    seed(w, [
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
      { id: "j2", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
    ]);
    const old = {
      at: SINCE + 9000,
      run_id: "j2",
      first_run_id: "j1",
      user_id: 42,
      repo: "o/r",
      sha: "a".repeat(40),
      pr: null,
      seconds: 10,
      reason: "duplicate run for the same repo+commit (+PR); second and later copies are refunded",
    };
    const db = openDb(w.db);
    db.run("DROP TRIGGER credit_contributions_refund_recorded");
    db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (42,10,?,?,?)").run(SINCE + 1000, SINCE + 1000, old.at);
    db.close();
    openDb(w.db).close();
    writeFileSync(w.audit, `${JSON.stringify(old)}\n`);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w)).toEqual([expect.objectContaining(old)]);
    expect(ledgerCounts(w)).toMatchObject({ refunds: 0, contributions: 1 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a database with no credit_refunds works when the server opens it first and then the new script runs", () => {
  const w = world();
  try {
    const testJob = runJobKey(".github/workflows/ci.yml", "test", {});
    seed(w, [
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
      { id: "j2", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
    ]);
    stripRefundSchema(w);
    openDb(w.db).close();
    expect(ledgerCounts(w).triggers).toEqual(["credit_contributions_refund_recorded", "credit_refunds_same_job"]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*run=j2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(ledgerCounts(w)).toMatchObject({ refunds: 1, contributions: 1, triggers: ["credit_contributions_refund_recorded", "credit_refunds_same_job"] });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a database with no credit_refunds works when the new script runs first and then the server opens it", () => {
  const w = world();
  try {
    const testJob = runJobKey(".github/workflows/ci.yml", "test", {});
    seed(w, [
      { id: "j1", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
      { id: "j2", status: "passed", testsRan: 1, seconds: 10, source: "job", jobKey: testJob },
    ]);
    stripRefundSchema(w);
    const first = guard(w, ["--apply"]);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    expect(first.out.match(/^REFUND .*run=j2 /gm)?.length).toBe(1);
    openDb(w.db).close();
    expect(ledgerCounts(w)).toMatchObject({ refunds: 1, contributions: 1, triggers: ["credit_contributions_refund_recorded", "credit_refunds_same_job"] });
    const retry = guard(w, ["--apply"]);
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    expect(retry.out).not.toContain("REFUND");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(ledgerCounts(w)).toMatchObject({ refunds: 1, contributions: 1 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a billed error duplicate is still refunded even when its log mentions the disk shortage", () => {
  const w = world();
  try {
    seed(w, [
      { id: "r1", status: "passed", testsRan: 1, seconds: 10 },
      { id: "r2", status: "error", testsRan: 1, seconds: 10, log: "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n" },
    ]);
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain("DUP o/r@aaaaaaa pr=- runs=2 r1:passed:10 r2:error:10");
    expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
    expect(auditRows(w).map((row) => row.run_id)).toEqual(["r2"]);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

const fullId = (n: number) => `a000000${n}-0000-4000-8000-000000000000`;
const jsonLine = (o: unknown) => JSON.stringify(o) + "\n";

test("without --apply the guard only shows the refunds, --dry-run means the same, and both flags together stop", () => {
  const w = world();
  try {
    seed(w, [{ id: "r1", status: "passed", testsRan: 1 }, { id: "r2", status: "passed", testsRan: 1 }]);
    for (const args of [[], ["--dry-run"]]) {
      const run = guard(w, args);
      expect(run.err).toBe("");
      expect(run.code).toBe(0);
      expect(run.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
      expect(run.out).toContain("nothing was written; add --apply to refund");
      expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
      expect(auditRows(w)).toEqual([]);
    }
    const both = guard(w, ["--apply", "--dry-run"]);
    expect(both.code).not.toBe(0);
    expect(both.out).toBe("");
    expect(both.err).toContain("--apply");
    expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
    expect(auditRows(w)).toEqual([]);
    const done = guard(w, ["--apply"]);
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(done.out.match(/^REFUND .*run=r2 /gm)?.length).toBe(1);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 10, balance: -10 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a run on an operator refund line of the grants log is neither refunded again nor kept as the one charge", () => {
  const w = world();
  try {
    const [g1, g2, g3] = [1, 2, 3].map(fullId) as [string, string, string];
    seed(w, [{ id: g1, status: "passed", testsRan: 1 }, { id: g2, status: "passed", testsRan: 1 }, { id: g3, status: "passed", testsRan: 1 }]);
    writeFileSync(w.grants, jsonLine({ at: SINCE, login: "someone", user_id: 42, credits: 100, reason: "promo" })
      + jsonLine({ at: SINCE + 1, user_id: 42, reason: "manual refund", runs: [g1], credit_seconds: 10 }));
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out.match(/^REFUND .*$/gm)).toEqual([expect.stringContaining(`run=${g3.slice(0, 8)} `)]);
    expect(run.out).not.toContain(`run=${g1.slice(0, 8)} `);
    expect(run.out).not.toContain(`run=${g2.slice(0, 8)} `);
    expect(auditRows(w)).toEqual([expect.objectContaining({ run_id: g3, first_run_id: g2 })]);
    expect(credit(w)).toMatchObject({ spent: 30, earned: 10, balance: -20 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a duplicate copy already refunded on a grants refund line is not paid twice", () => {
  const w = world();
  try {
    const [g1, g2] = [1, 2].map(fullId) as [string, string];
    seed(w, [{ id: g1, status: "passed", testsRan: 1 }, { id: g2, status: "passed", testsRan: 1 }]);
    writeFileSync(w.grants, jsonLine({ at: SINCE + 1, user_id: 42, reason: "manual refund", runs: [g2], credit_seconds: 10 }));
    const run = guard(w, ["--apply"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain("DUP ");
    expect(run.out).not.toContain("REFUND");
    expect(auditRows(w)).toEqual([]);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("a missing or unreadable grants log stops the guard before it writes anything", () => {
  const w = world();
  try {
    const [g1, g2] = [1, 2].map(fullId) as [string, string];
    seed(w, [{ id: g1, status: "passed", testsRan: 1 }, { id: g2, status: "passed", testsRan: 1 }]);
    rmSync(w.grants);
    for (const args of [[], ["--apply"], ["--dry-run"]]) {
      const run = guard(w, args);
      expect(run.code).toBe(1);
      expect(run.out).toBe("");
      expect(run.err).toMatch(/^error: no grants log at .*credit-grants\.jsonl; give its path with --grants/);
    }
    const base = { at: SINCE, user_id: 42, reason: "manual refund", runs: [g1], credit_seconds: 10 };
    const lines = [
      '{"at":1,"user_id":42,"reason":"cut',
      "[1, 2]",
      '"a string"',
      jsonLine({ at: SINCE, user_id: 42, runs: [g1] }),
      jsonLine({ ...base, runs: g1 }),
      jsonLine({ ...base, runs: [123] }),
      jsonLine({ ...base, runs: ["abc"] }),
      jsonLine({ ...base, runs: [g1.toUpperCase()] }),
    ];
    for (const line of lines) {
      writeFileSync(w.grants, jsonLine({ at: SINCE, login: "someone", user_id: 42, credits: 100, reason: "promo" }) + line + "\n");
      for (const args of [[], ["--apply"]]) {
        const done = guard(w, args);
        expect([line, done.code, done.out]).toEqual([line, 1, ""]);
        expect(done.err).toMatch(/^error: unreadable line 2 in .*credit-grants\.jsonl, which may be the only record of a refund/);
      }
    }
    expect(auditRows(w)).toEqual([]);
    expect(credit(w)).toMatchObject({ spent: 20, earned: 0, balance: -20 });
    expect(ledgerCounts(w)).toMatchObject({ refunds: 0, contributions: 0 });
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);

test("--grants names the grants log instead of the one next to the audit log", () => {
  const w = world();
  try {
    const [g1, g2] = [1, 2].map(fullId) as [string, string];
    seed(w, [{ id: g1, status: "passed", testsRan: 1 }, { id: g2, status: "passed", testsRan: 1 }]);
    rmSync(w.grants);
    const other = join(w.dir, "elsewhere-grants.jsonl");
    writeFileSync(other, jsonLine({ at: SINCE, user_id: 42, reason: "manual refund", runs: [g2], credit_seconds: 10 }));
    const skipped = guard(w, ["--apply", "--grants", other]);
    expect(skipped).toMatchObject({ code: 0, err: "" });
    expect(skipped.out).not.toContain("REFUND");
    const none = guard(w, ["--apply", "--grants", "/dev/null"]);
    expect(none).toMatchObject({ code: 0, err: "" });
    expect(none.out.match(new RegExp(`^REFUND .*run=${g2.slice(0, 8)} `, "gm"))?.length).toBe(1);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
}, 30000);
