import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { account } from "../server/credits.ts";
import { openDb, runJobKey } from "../server/db.ts";

const TOOL = join(import.meta.dir, "run-refund.py");
const GUARD = join(import.meta.dir, "duplicate-run-guard.py");
const POLICY = { backOfQueue: -500, refuse: -1000 };
const T = 1797900000000;
const WHY = "our machine ran out of disk before the tests started / 우리 기기의 공간 부족";
type Run = { id: string; user?: number | null; status?: string; seconds?: number | null; testsRan?: number; diskBilled?: number; payer?: number | null; settled?: boolean; order?: boolean; requested?: boolean; sha?: string; jobKey?: string; at?: number };

let dir: string, path: string, audit: string, grants: string, db: ReturnType<typeof openDb>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openci-run-refund-"));
  path = join(dir, "state.sqlite");
  audit = join(dir, "credit-refunds.jsonl");
  writeFileSync(audit, "");
  grants = join(dir, "credit-grants.jsonl");
  writeFileSync(grants, "");
  // Stays open for the whole test, as the server's does.
  db = openDb(path);
  for (const id of [42, 43]) db.run("INSERT INTO users(id,email,created_at) VALUES (?, ?, 1)", [id, `u${id}@example.test`]);
  db.run("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1, 'o/r', 1, 'main', 1, 42, 1)");
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

let shas = 0;
function seed(...runs: Run[]) {
  for (const run of runs) {
    const { id, user = 42, status = "passed", seconds = 10, testsRan = 1, diskBilled = 0, payer = null, settled = true, order = true, requested = true, at = T } = run;
    const sha = run.sha ?? (++shas).toString(16).padStart(40, "0");
    db.run("INSERT INTO runs(id,user_id,repo_id,repo,sha,status,created_at,finished_at,source) VALUES (?,?,1,'o/r',?,?,?,?,?)", [id, user, sha, status, at, settled ? at + 9000 : null, run.jobKey ? "job" : null]);
    if (order) db.run("INSERT INTO fish_orders(run_id,state,seconds,finished_at,tests_ran,disk_billed,requested_at,payer) VALUES (?,?,?,?,?,?,?,?)",
      [id, settled ? "closed" : "running", seconds, settled ? at + 9000 : null, testsRan, diskBilled, requested ? at : null, payer]);
    if (run.jobKey) {
      db.run("INSERT OR IGNORE INTO commit_plans(id,repo_id,sha,user_id,event,action,base_ref,head_ref,state,created_at) VALUES (1,1,?,42,'pull_request','opened','main','f','ready',1)", [sha]);
      db.run("INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,job_key,attempt) VALUES (?,1,'ci.yml','test','{}','test','[]',?,1)", [id, run.jobKey]);
    }
  }
}
const argv = (args: string[]) => ["python3", TOOL, "--db", path, "--audit", audit, ...args];
function tool(...args: string[]) {
  const p = Bun.spawnSync(argv(args), { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const apply = (...ids: string[]) => tool("--reason", WHY, "--apply", ...ids);
const credit = (user = 42) => { const { earned, spent, balance } = account(db, user, POLICY); return { earned, spent, balance }; };
const refunds = () => db.query<{ run_id: string; user_id: number; seconds: number; reason: string; contribution_id: number; at: number }, []>("SELECT * FROM run_refunds ORDER BY run_id").all();
const contributions = () => db.query<{ id: number; user_id: number; seconds: number; since: number; until: number; at: number }, []>("SELECT * FROM credit_contributions ORDER BY id").all();
function guard(edit: (source: string) => string = (s) => s) {
  const script = join(dir, "guard.py");
  writeFileSync(script, edit(readFileSync(GUARD, "utf8")));
  const p = Bun.spawnSync(["python3", script, "--apply", "--db", path, "--audit", audit, "--manual", join(dir, "manual")], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("shows the refund and writes nothing until --apply", () => {
  seed({ id: "a", status: "error", diskBilled: 1, testsRan: 0, seconds: 88 });
  const bytes = db.query("SELECT total_changes() AS n").get();
  const shown = tool("--reason", WHY, "a");
  expect(shown).toMatchObject({ code: 0, err: "" });
  expect(shown.out).toContain("WOULD-REFUND run=a user=42 seconds=88 o/r@");
  expect(shown.out).toContain("nothing was written");
  expect(refunds()).toEqual([]);
  expect(contributions()).toEqual([]);
  expect(credit()).toEqual({ earned: 0, spent: 88, balance: -88 });
  expect(db.query("SELECT total_changes() AS n").get()).toEqual(bytes);
});

test("gives back exactly the charged seconds and keeps the reason with the contribution", () => {
  seed({ id: "a", status: "error", diskBilled: 1, testsRan: 0, seconds: 88 }, { id: "b", seconds: 5 });
  const before = Date.now(), done = apply("a");
  expect(done).toMatchObject({ code: 0, err: "" });
  expect(done.out).toContain("REFUNDED run=a user=42 seconds=88");
  expect(credit()).toEqual({ earned: 88, spent: 93, balance: -5 });
  const [row] = refunds(), [given] = contributions();
  expect(row).toMatchObject({ run_id: "a", user_id: 42, seconds: 88, reason: WHY, contribution_id: given!.id });
  expect(given).toMatchObject({ user_id: 42, seconds: 88, since: row!.at, until: row!.at, at: row!.at });
  expect(row!.at).toBeGreaterThanOrEqual(before);
  expect(row!.at).toBeLessThanOrEqual(Date.now());
});

test("without --apply the database is open read-only, so even a faulty copy cannot write", () => {
  seed({ id: "a" });
  const source = readFileSync(TOOL, "utf8"), faulty = source.replace("if why is None and apply:", "if why is None:");
  expect(faulty).not.toBe(source);
  writeFileSync(join(dir, "faulty.py"), faulty);
  const p = Bun.spawnSync(["python3", join(dir, "faulty.py"), "--db", path, "--audit", audit, "--reason", WHY, "a"], { stderr: "pipe" });
  expect(p.stderr.toString()).toContain("readonly database");
  expect(contributions()).toEqual([]);
});

test("a run is refunded once: again, repeated in one call, and by copies running together", async () => {
  seed({ id: "a" }, { id: "b" });
  expect(apply("a", "a").out).toContain("refunded runs=1 seconds=10 refused=0");
  const again = apply("a");
  expect(again.code).toBe(1);
  expect(again.out).toMatch(/REFUSED run=a already refunded 10 seconds at \d{4}-\d\d-\d\dT[\d:]+Z: our machine ran out of disk/);
  const together = await Promise.all(Array.from({ length: 8 }, async () => {
    const p = Bun.spawn(argv(["--reason", WHY, "--apply", "b"]), { stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, err: await new Response(p.stderr).text() };
  }));
  expect(together.map((r) => r.err).join("")).toBe("");
  expect(together.filter((r) => r.code === 0)).toHaveLength(1);
  expect(credit()).toEqual({ earned: 20, spent: 20, balance: 0 });
}, 30_000);

test("charges by the server's rule: every combination of status, verdict, disk charge and seconds", () => {
  const cases: Run[] = [];
  for (const status of ["passed", "failed", "cancelled", "error"]) for (const testsRan of [0, 1]) for (const diskBilled of [0, 1]) for (const seconds of [0, 7]) {
    cases.push({ id: [status, testsRan, diskBilled, seconds].join("-"), status, testsRan, diskBilled, seconds });
  }
  for (const run of cases) {
    db.run("DELETE FROM fish_orders"); db.run("DELETE FROM runs"); db.run("DELETE FROM credit_contributions"); db.run("DELETE FROM run_refunds");
    seed(run);
    const { spent } = credit(), done = apply(run.id);
    expect([run.id, done.code, credit().earned]).toEqual([run.id, spent > 0 ? 0 : 1, spent]);
    if (spent === 0) expect(done.out).toContain(`REFUSED run=${run.id} the run was not charged`);
  }
}, 30_000);

test("refuses unknown, unfinished, unsettled and uncharged runs, and says why", () => {
  seed({ id: "queued", status: "queued", settled: false }, { id: "running", status: "running", settled: false }, { id: "open", status: "cancelled", settled: false },
    // A webhook can finish the run before its order reports any seconds; it may still be charged.
    { id: "early", settled: false, seconds: null }, { id: "waiting", status: "cancelled", settled: false, seconds: null, requested: false }, { id: "noorder", order: false });
  const done = apply("queued", "running", "open", "early", "waiting", "noorder", "missing", "' OR 1=1 --");
  expect(done.code).toBe(1);
  expect(done.out.split("\n").filter((l) => l.startsWith("REFUSED"))).toEqual([
    "REFUSED run=queued the run is queued", "REFUSED run=running the run is running", "REFUSED run=open the order is not settled yet",
    "REFUSED run=early the order is not settled yet", "REFUSED run=waiting the run was not charged",
    "REFUSED run=noorder the run was not charged", "REFUSED run=missing no such run", "REFUSED run=' OR 1=1 -- no such run",
  ]);
  expect(contributions()).toEqual([]);
});

test("the account that paid gets the refund; a deleted one gets none", () => {
  seed({ id: "other", user: 42, payer: 43, seconds: 30 }, { id: "gone", user: 42, payer: 0 }, { id: "ownerless", user: null }, { id: "left", user: null, payer: 77 });
  const done = apply("other", "gone", "ownerless", "left");
  expect(done.out).toContain("REFUNDED run=other user=43 seconds=30");
  for (const id of ["gone", "ownerless", "left"]) expect(done.out).toContain(`REFUSED run=${id} the account that paid was deleted`);
  expect(credit(43)).toEqual({ earned: 30, spent: 30, balance: 0 });
  expect(credit(42).earned).toBe(0);
});

test("a run refunded as a duplicate is refused, from the table and from the older audit log", () => {
  const sha = "a".repeat(40);
  seed({ id: "first", sha }, { id: "copy", sha, at: T + 1000 }, { id: "old" });
  expect(guard().out).toContain("REFUND user=42 seconds=10 run=copy");
  expect(apply("copy").out).toContain("as a duplicate of first");
  writeFileSync(audit, `${readFileSync(audit, "utf8")}{"run_id":"old","seconds":10}\n`);
  expect(apply("old").out).toContain("REFUSED run=old already refunded as a duplicate (audit log)");
  // A cut line may name a refund that is nowhere else, wherever it stands.
  for (const cut of ['{"run_id":"broken\n{"run_id":"old"}\n', '{"run_id":"old"}\n{"run_id":"cut', '{"run_id":null}\n', "[]\n"]) {
    writeFileSync(audit, cut);
    expect(apply("first")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("unreadable line") });
  }
  writeFileSync(audit, new Uint8Array([0xff, 0xfe]));
  expect(apply("first")).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/^error: cannot read the audit log/) });
  expect(tool("--reason", WHY, "--apply", "--audit", dir, "first")).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/^error: cannot read the audit log/) });
  expect(credit()).toEqual({ earned: 10, spent: 30, balance: -20 });
});

test("a cut line of a refund that is only in the audit log: doing what the error says pays nothing twice", () => {
  const sha = "8".repeat(40);
  seed({ id: "l1", sha }, { id: "l2", sha, at: T + 1000 });
  // The first version of the guard wrote the contribution and the audit line, but no credit_refunds row.
  db.run("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (42,10,?,?,?)", [T + 1000, T + 1000, T + 5000]);
  const line = '{"run_id":"l2","first_run_id":"l1","seconds":10}';
  writeFileSync(audit, line.slice(0, -5));
  const { code, err } = apply("l2");
  expect(code).toBe(1);
  // duplicate-run-guard.py skips a cut last line and would refund l2 again, so the line has to come first.
  expect(err).toContain("restore the line from a backup before duplicate-run-guard.py runs again");
  writeFileSync(audit, line + "\n");
  expect(guard().out).not.toContain("REFUND");
  expect(apply("l2").out).toContain("REFUSED run=l2 already refunded as a duplicate (audit log)");
  expect(credit()).toEqual({ earned: 10, spent: 20, balance: -10 });
});

test("without the audit log or the grants log it stops, because the oldest refunds are only there", () => {
  seed({ id: "a" });
  rmSync(audit);
  for (const args of [["a"], ["--apply", "a"]]) {
    expect(tool("--reason", WHY, ...args)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("no audit log at") });
  }
  writeFileSync(audit, "");
  rmSync(grants);
  for (const args of [["a"], ["--apply", "a"]]) {
    expect(tool("--reason", WHY, ...args)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("no grants log at") });
  }
  expect(contributions()).toEqual([]);
  expect(tool("--reason", WHY, "--apply", "--audit", "/dev/null", "a")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("no grants log at /dev/credit-grants.jsonl") });
  expect(tool("--reason", WHY, "--apply", "--audit", "/dev/null", "--grants", "/dev/null", "a").code).toBe(0);
  expect(refunds().map((r) => r.run_id)).toEqual(["a"]);
});

const fullId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jsonLine = (o: unknown) => JSON.stringify(o) + "\n";

test("a run on an operator refund line of the grants log is refused, while grant and correction lines are ignored", () => {
  const [g1, g2, g3, g4, g5] = [1, 2, 3, 4, 5].map(fullId) as [string, string, string, string, string];
  seed({ id: g1, seconds: 10 }, { id: g2, seconds: 11 }, { id: g3, seconds: 12 }, { id: g4, seconds: 13 }, { id: g5, seconds: 14 });
  writeFileSync(grants, jsonLine({ at: T, login: "someone", user_id: 42, credits: 100, reason: "promo" })
    + jsonLine({ at: T + 1, user_id: 42, credits: -50, reason: "correction" })
    + jsonLine({ at: T + 2, user_id: 42, reason: "manual refund", runs: [g1, g2], credit_seconds: 21 })
    + "\n"
    + JSON.stringify({ at: T + 3, user_id: 42, reason: "second manual refund", runs: [g3], credit_seconds: 12 }));
  const done = apply(g1, g2, g3, g4, g5);
  expect(done.code).toBe(1);
  expect(done.out.split("\n").filter((l) => l.startsWith("REFUSED") || l.startsWith("REFUNDED"))).toEqual([
    `REFUSED run=${g1} already refunded in the grants log ${grants} line 3`,
    `REFUSED run=${g2} already refunded in the grants log ${grants} line 3`,
    `REFUSED run=${g3} already refunded in the grants log ${grants} line 5`,
    expect.stringContaining(`REFUNDED run=${g4} user=42 seconds=13`),
    expect.stringContaining(`REFUNDED run=${g5} user=42 seconds=14`),
  ]);
  expect(refunds().map((r) => r.run_id)).toEqual([g4, g5]);
  expect(credit()).toEqual({ earned: 27, spent: 60, balance: -33 });
});

test("a grants log line that cannot be read stops the tool before anything is written", () => {
  const id = "abcdef01-2345-4678-9abc-def012345678";
  seed({ id, seconds: 10 });
  const base = { at: T, user_id: 42, reason: "manual refund", runs: [id], credit_seconds: 10 };
  const lines = [
    '{"at":1,"user_id":42,"reason":"cut',
    "[1, 2]",
    '"a string"',
    jsonLine({ at: T, user_id: 42, runs: [id] }),
    jsonLine({ ...base, runs: id }),
    jsonLine({ ...base, runs: [123] }),
    jsonLine({ ...base, runs: ["abc"] }),
    jsonLine({ ...base, runs: [id.toUpperCase()] }),
  ];
  for (const line of lines) {
    writeFileSync(grants, jsonLine({ at: T, login: "someone", user_id: 42, credits: 100, reason: "promo" }) + line + "\n");
    const done = apply(id);
    expect([line, done.code, done.out]).toEqual([line, 1, ""]);
    expect(done.err).toMatch(/^error: unreadable line 2 in .*credit-grants\.jsonl, which may be the only record of a refund/);
  }
  rmSync(grants); mkdirSync(grants);
  const dirDone = apply(id);
  expect([dirDone.code, dirDone.out]).toEqual([1, ""]);
  expect(dirDone.err).toMatch(/^error: cannot read the grants log .*credit-grants\.jsonl: /);
  expect(contributions()).toEqual([]);
});

test("the duplicate guard keeps working: it never refunds or keeps a run an operator refunded, and logs no false duplicate", () => {
  const sha = "b".repeat(40);
  seed({ id: "r1", sha }, { id: "r2", sha, at: T + 1000 }, { id: "r3", sha, at: T + 2000 });
  expect(apply("r1").code).toBe(0);
  const pass = guard();
  expect(pass).toMatchObject({ code: 0, err: "" });
  // r1 is paid back, so r2 is the one charge kept and only r3 is a refundable copy.
  expect(pass.out.match(/^REFUND .*$/gm)).toEqual([expect.stringContaining("run=r3 ")]);
  expect(readFileSync(audit, "utf8").trim().split("\n").map((l) => { const { run_id, first_run_id } = JSON.parse(l); return [run_id, first_run_id]; })).toEqual([["r3", "r2"]]);
  expect(guard().out).not.toContain("REFUND");
  expect(credit()).toEqual({ earned: 20, spent: 30, balance: -10 });
});

test("the duplicate guard still works on a database without run_refunds", () => {
  const sha = "f".repeat(40);
  db.run("DROP TRIGGER run_refunds_once"); db.run("DROP TRIGGER credit_refunds_once"); db.run("DROP TABLE run_refunds");
  seed({ id: "o1", sha }, { id: "o2", sha, at: T + 1000 });
  expect(guard()).toMatchObject({ code: 0, err: "", out: expect.stringContaining("REFUND user=42 seconds=10 run=o2") });
});

test("a guard that does not know run_refunds cannot refund the copy of a run an operator refunded", () => {
  const sha = "9".repeat(40);
  seed({ id: "k1", sha }, { id: "k2", sha, at: T + 1000 });
  expect(apply("k1").code).toBe(0);
  const old = guard((source) => source.replace(/^has_run_refunds = .*$/m, "has_run_refunds = False"));
  expect(old).toMatchObject({ code: 1, err: expect.stringContaining("already refunded by an operator") });
  expect(credit()).toEqual({ earned: 10, spent: 20, balance: -10 });
});

test("an operator refund between the guard's reading and its writing is not paid twice", () => {
  for (const [target, sha] of [["kept", "c"], ["copy", "d"]] as const) {
    seed({ id: `${sha}-kept`, sha: sha.repeat(40) }, { id: `${sha}-copy`, sha: sha.repeat(40), at: T + 1000 });
    const pass = guard((source) => source.replace("        at = int(time.time() * 1000)\n        try:\n",
      `        __import__("subprocess").run(${JSON.stringify(argv(["--reason", WHY, "--apply", `${sha}-${target}`]))}, check=True, stdout=2)\n$&`));
    expect(pass.err).toContain(`REFUNDED run=${sha}-${target}`);
    expect(pass.code).toBe(0);
    expect(pass.out).not.toContain("REFUND ");
    expect(guard().out).not.toContain("REFUND ");
  }
  expect(credit()).toEqual({ earned: 20, spent: 40, balance: -20 });
});

test("the database itself refuses a second refund of a run in the other table", () => {
  seed({ id: "a" }, { id: "b" });
  const duplicate = (id: string, first = "x") => db.run("INSERT INTO credit_refunds(run_id,first_run_id,user_id,repo,sha,seconds,at) VALUES (?,?,42,'o/r','s',10,5)", [id, first]);
  apply("a");
  expect(() => duplicate("a")).toThrow("already refunded by an operator");
  // A guard that does not know run_refunds would keep "a" as the one charge and refund its copy too.
  expect(() => duplicate("c", "a")).toThrow("already refunded by an operator");
  duplicate("b");
  expect(() => db.run("INSERT INTO run_refunds VALUES ('b',42,10,'r',1,5)")).toThrow("already refunded as a duplicate");
});

test("job runs are refunded like any run, with the refund trigger on", () => {
  const sha = "e".repeat(40);
  seed({ id: "j1", sha, jobKey: runJobKey("ci.yml", "test", {}), seconds: 12 }, { id: "j2", sha, jobKey: runJobKey("ci.yml", "lint", {}), seconds: 13, at: T + 1 });
  expect(apply("j1", "j2").out).toContain("refunded runs=2 seconds=25 refused=0");
  expect(credit()).toEqual({ earned: 25, spent: 25, balance: 0 });
});

test("while the server holds the write lock it waits, and gives up without writing", async () => {
  seed({ id: "a" }, { id: "b" });
  const start = (id: string) => Bun.spawn(argv(["--reason", WHY, "--apply", id]), { stdout: "pipe", stderr: "pipe" });
  db.run("BEGIN IMMEDIATE");
  const waits = start("a");
  await Bun.sleep(1000);
  expect(waits.exitCode).toBeNull();
  db.run("COMMIT");
  expect(await waits.exited).toBe(0);
  db.run("BEGIN IMMEDIATE");
  const gives = start("b");
  expect(await gives.exited).toBe(1);
  db.run("COMMIT");
  expect(await new Response(gives.stderr).text()).toContain("database is locked");
  expect(refunds().map((r) => r.run_id)).toEqual(["a"]);
  expect(contributions()).toHaveLength(1);
}, 30_000);

test("a failure between the two writes leaves neither", () => {
  seed({ id: "a" });
  db.run("CREATE TRIGGER broken BEFORE INSERT ON run_refunds BEGIN SELECT RAISE(ABORT, 'disk'); END");
  expect(apply("a").code).toBe(1);
  expect(contributions()).toEqual([]);
});

test("needs a readable one-line reason and a database of a server that knows the table", () => {
  seed({ id: "a" });
  for (const reason of ["", "  ", "two\nlines", "esc\u001b[2J", "x".repeat(301)]) expect(tool("--reason", reason, "--apply", "a").code).toBe(2);
  expect(tool("--apply", "a").code).toBe(2);
  db.run("DROP TRIGGER credit_refunds_once");
  expect(apply("a")).toMatchObject({ code: 1, err: expect.stringContaining("deploy a server") });
  expect(Bun.spawnSync(["python3", TOOL, "--db", join(dir, "none.sqlite"), "--reason", "r", "--apply", "a"], { stderr: "ignore" }).exitCode).toBe(1);
  expect(contributions()).toEqual([]);
});
