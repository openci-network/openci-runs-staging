import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db.ts";
import { account, DEFAULT_CREDIT_POLICY } from "../server/credits.ts";

const SOURCE = readFileSync(join(import.meta.dir, "promo-grant.py"), "utf8");

type Fixture = { dir: string; db: string; audit: string; script: string };

function fixture(repo: string, owner = 42): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "openci-promo-"));
  const db = join(dir, "state.sqlite");
  const audit = join(dir, "credit-grants.jsonl");
  const script = join(dir, "promo-grant.py");
  const handle = openDb(db);
  handle.run("INSERT INTO users(id,email,created_at) VALUES (?,?,1)", [owner, `u${owner}@example.test`]);
  handle.run(
    "INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,?,1,'main',1,?,1)",
    [repo, owner],
  );
  handle.close();
  writeFileSync(audit, "");
  writeFileSync(
    script,
    SOURCE.replace(/^DB = .*$/m, `DB = ${JSON.stringify(db)}`).replace(/^AUDIT = .*$/m, `AUDIT = ${JSON.stringify(audit)}`),
  );
  return { dir, db, audit, script };
}

function run(f: Fixture, login: string, credits = 100) {
  const proc = Bun.spawnSync(["python3", f.script, login, String(credits), "promo"], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, stdout: proc.stdout.toString().trim(), stderr: proc.stderr.toString() };
}

function runArgs(f: Fixture, ...args: string[]) {
  const proc = Bun.spawnSync(["python3", f.script, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, stdout: proc.stdout.toString().trim(), stderr: proc.stderr.toString() };
}

function earned(f: Fixture, owner = 42): number {
  const handle = openDb(f.db);
  const total = account(handle, owner, DEFAULT_CREDIT_POLICY).earned;
  handle.close();
  return total;
}

function rowCounts(f: Fixture): { contributions: number; grants: number } {
  const handle = openDb(f.db);
  const contributions = handle.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM credit_contributions").get()!.n;
  const grants = handle.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM promo_grants").get()!.n;
  handle.close();
  return { contributions, grants };
}

test("a failed audit append followed by a successful retry grants credits once", () => {
  const f = fixture("ab/repo");
  try {
    chmodSync(f.audit, 0o444);
    const first = run(f, "ab");
    expect(first.code).not.toBe(0);
    expect(first.stderr).toContain("PermissionError");
    expect(earned(f)).toBe(100);

    chmodSync(f.audit, 0o644);
    const retry = run(f, "ab");
    expect(retry.code).toBe(0);
    expect(retry.stdout).toBe("ALREADY ab");
    expect(earned(f)).toBe(100);
    const rows = readFileSync(f.audit, "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      login: "ab",
      user_id: 42,
      credits: 100,
      reason: "promo",
    });
    expect(typeof JSON.parse(rows[0]!).at).toBe("number");
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });

    const again = run(f, "ab");
    expect(again.code).toBe(0);
    expect(again.stdout).toBe("ALREADY ab");
    expect(earned(f)).toBe(100);
    expect(readFileSync(f.audit, "utf8").trim().split("\n")).toHaveLength(1);
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
  } finally {
    chmodSync(f.audit, 0o644);
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("a retry while the audit log is still unwritable fails, then repairs once writable", () => {
  const f = fixture("ab/repo");
  try {
    chmodSync(f.audit, 0o444);
    const first = run(f, "ab");
    expect(first.code).not.toBe(0);
    expect(first.stdout).toBe("");
    expect(first.stderr).toContain("PermissionError");
    expect(earned(f)).toBe(100);
    expect(readFileSync(f.audit, "utf8")).toBe("");

    const blockedRetry = run(f, "ab");
    expect(blockedRetry.code).not.toBe(0);
    expect(blockedRetry.stdout).toBe("");
    expect(blockedRetry.stderr).toContain("PermissionError");
    expect(earned(f)).toBe(100);
    expect(readFileSync(f.audit, "utf8")).toBe("");

    chmodSync(f.audit, 0o644);
    const retry = run(f, "ab");
    expect(retry.code).toBe(0);
    expect(retry.stdout).toBe("ALREADY ab");
    expect(earned(f)).toBe(100);
    const rows = readFileSync(f.audit, "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      login: "ab",
      user_id: 42,
      credits: 100,
      reason: "promo",
    });
  } finally {
    chmodSync(f.audit, 0o644);
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("a retry recreates a missing audit log from the committed grant", () => {
  const f = fixture("ab/repo");
  try {
    const first = run(f, "ab");
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("GRANTED ab user=42 credits=100");
    rmSync(f.audit, { force: true });

    const retry = run(f, "ab");
    expect(retry.code).toBe(0);
    expect(retry.stdout).toBe("ALREADY ab");
    const rows = readFileSync(f.audit, "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      login: "ab",
      user_id: 42,
      credits: 100,
      reason: "promo",
    });
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("concurrent invocations grant a login at most once", async () => {
  const f = fixture("ab/repo");
  try {
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn(["python3", f.script, "ab", "100", "promo"], { stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        stdout: (await new Response(p.stdout).text()).trim(),
        stderr: await new Response(p.stderr).text(),
      })),
    );
    expect(results.every((r) => r.code === 0)).toBe(true);
    expect(results.filter((r) => r.stdout === "GRANTED ab user=42 credits=100")).toHaveLength(1);
    expect(results.filter((r) => r.stdout === "ALREADY ab")).toHaveLength(7);
    expect(earned(f)).toBe(100);
    expect(readFileSync(f.audit, "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 20000);

test("wildcard login a_ does not grant to the owner of ab (issue #103)", () => {
  const f = fixture("ab/repo");
  try {
    const result = run(f, "a_");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("WAIT a_ owners=0");
    expect(earned(f)).toBe(0);
    expect(readFileSync(f.audit, "utf8")).toBe("");
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("wildcard login % does not match arbitrary owners (issue #103)", () => {
  const f = fixture("alice/repo");
  try {
    const result = run(f, "%");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("WAIT % owners=0");
    expect(earned(f)).toBe(0);
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("a normal login still grants exactly once and retries print ALREADY", () => {
  const f = fixture("Dev-Newbie/repo");
  try {
    const first = run(f, "dev-newbie");
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("GRANTED dev-newbie user=42 credits=100");
    expect(earned(f)).toBe(100);
    expect(JSON.parse(readFileSync(f.audit, "utf8").trim())).toMatchObject({
      login: "dev-newbie",
      user_id: 42,
      credits: 100,
      reason: "promo",
    });

    for (const retryLogin of ["DEV-NEWBIE", "dev-newbie", "Dev-Newbie"]) {
      const retry = run(f, retryLogin);
      expect(retry.code).toBe(0);
      expect(retry.stdout).toBe(`ALREADY ${retryLogin}`);
      expect(earned(f)).toBe(100);
      expect(readFileSync(f.audit, "utf8").trim().split("\n")).toHaveLength(1);
      expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
    }
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("zero credits are rejected without DB or audit writes (issue #176)", () => {
  const f = fixture("ab/repo");
  try {
    const result = run(f, "ab", 0);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).not.toBe("");
    expect(earned(f)).toBe(0);
    expect(rowCounts(f)).toEqual({ contributions: 0, grants: 0 });
    expect(readFileSync(f.audit, "utf8")).toBe("");

    const retry = run(f, "ab", 0);
    expect(retry.code).not.toBe(0);
    expect(retry.stdout).toBe("");
    expect(rowCounts(f)).toEqual({ contributions: 0, grants: 0 });
    expect(readFileSync(f.audit, "utf8")).toBe("");
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("negative credits are rejected without DB or audit writes (issue #176)", () => {
  const f = fixture("ab/repo");
  try {
    const result = run(f, "ab", -100);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).not.toBe("");
    expect(earned(f)).toBe(0);
    expect(rowCounts(f)).toEqual({ contributions: 0, grants: 0 });
    expect(readFileSync(f.audit, "utf8")).toBe("");
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("malformed argv is rejected without DB or audit writes (issue #176)", () => {
  const f = fixture("ab/repo");
  try {
    const attempts = [
      runArgs(f, "ab", "100"),
      runArgs(f, "ab", "100", "promo", "extra"),
      runArgs(f, "ab", "abc", "promo"),
      runArgs(f, "ab", "1.5", "promo"),
    ];
    for (const attempt of attempts) {
      expect(attempt.code).not.toBe(0);
      expect(attempt.stdout).toBe("");
      expect(attempt.stderr.trim()).not.toBe("");
    }
    expect(earned(f)).toBe(0);
    expect(rowCounts(f)).toEqual({ contributions: 0, grants: 0 });
    expect(readFileSync(f.audit, "utf8")).toBe("");
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("a truncated final audit row stops the tool and is left as it is (#638)", () => {
  const f = fixture("ab/repo");
  try {
    const first = run(f, "ab");
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("GRANTED ab user=42 credits=100");
    const complete = readFileSync(f.audit, "utf8").trimEnd();
    const cut = complete.slice(0, -14);
    writeFileSync(f.audit, cut);

    const retry = run(f, "ab");
    expect(retry.code).toBe(1);
    expect(retry.stdout).toBe("");
    expect(retry.stderr).toMatch(/^error: unreadable line 1 in .*credit-grants\.jsonl, which may be the only record of a grant or a refund; restore the line from a backup before granting/);
    expect(readFileSync(f.audit, "utf8")).toBe(cut);
    expect(earned(f)).toBe(100);
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("an intact earlier audit row survives and a truncated final line is kept instead of granting a different login (#638)", () => {
  const f = fixture("ab/repo");
  try {
    const db = openDb(f.db);
    db.run(
      "INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (2,?,1,'main',1,42,1)",
      ["cd/repo"],
    );
    db.close();
    const first = run(f, "ab");
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("GRANTED ab user=42 credits=100");
    const earlier = readFileSync(f.audit, "utf8");
    const cut = `${earlier}{"at":1,"login":"cd","credits":100`;
    writeFileSync(f.audit, cut);

    const second = run(f, "cd");
    expect(second.code).toBe(1);
    expect(second.stdout).toBe("");
    expect(second.stderr).toMatch(/^error: unreadable line 2 in .*credit-grants\.jsonl, which may be the only record of a grant or a refund; restore the line from a backup before granting/);
    expect(readFileSync(f.audit, "utf8")).toBe(cut);
    expect(earned(f)).toBe(100);
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("a rejected grant attempt does not poison a later valid grant (issue #176)", () => {
  const f = fixture("ab/repo");
  try {
    const bad = run(f, "ab", 0);
    expect(bad.code).not.toBe(0);
    expect(bad.stdout).toBe("");

    const good = run(f, "ab", 25);
    expect(good.code).toBe(0);
    expect(good.stdout).toBe("GRANTED ab user=42 credits=25");
    expect(earned(f)).toBe(25);
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
    expect(readFileSync(f.audit, "utf8").trim().split("\n")).toHaveLength(1);

    const badAgain = run(f, "ab", 0);
    expect(badAgain.code).not.toBe(0);
    expect(badAgain.stdout).toBe("");
    expect(earned(f)).toBe(25);
    expect(rowCounts(f)).toEqual({ contributions: 1, grants: 1 });
    expect(readFileSync(f.audit, "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

const fullId = (n: number) => `b000000${n}-0000-4000-8000-000000000000`;
const jsonLine = (o: unknown) => JSON.stringify(o) + "\n";

test("a cut operator refund line on the grants log stops the tool before any grant and is never removed (#638)", () => {
  const f = fixture("ab/repo");
  try {
    const db = openDb(f.db);
    db.run("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (2,?,1,'main',1,42,1)", ["cd/repo"]);
    db.close();
    const refund = jsonLine({ at: 1000, user_id: 42, reason: "manual refund", runs: [fullId(1)], credit_seconds: 10 });
    const cut = refund.slice(0, -8);
    writeFileSync(f.audit, cut);
    const result = run(f, "cd");
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toMatch(/^error: unreadable line 1 in .*credit-grants\.jsonl, which may be the only record of a grant or a refund; restore the line from a backup before granting/);
    expect(readFileSync(f.audit, "utf8")).toBe(cut);
    expect(earned(f)).toBe(0);
    expect(rowCounts(f)).toEqual({ contributions: 0, grants: 0 });
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("every line that is not a grant or refund row stops the tool without writing anything (#638)", () => {
  const f = fixture("ab/repo");
  try {
    const db = openDb(f.db);
    db.run("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (2,?,1,'main',1,42,1)", ["cd/repo"]);
    db.close();
    const good = jsonLine({ at: 1000, login: "ab", user_id: 42, credits: 100, reason: "promo" });
    const refund = { at: 1001, user_id: 42, reason: "manual refund", runs: [fullId(1)], credit_seconds: 10 };
    const lines = [
      '{"at":1,"user_id":42,"reason":"cut',
      "[1, 2]",
      '"a string"',
      '{"user_id":42,"reason":"missing at"}',
      '{"at":1,"reason":"missing user_id"}',
      '{"at":1,"user_id":42}',
      jsonLine({ ...refund, runs: fullId(1) }),
      jsonLine({ ...refund, runs: [123] }),
      jsonLine({ ...refund, runs: ["abc"] }),
      jsonLine({ ...refund, runs: [fullId(1).toUpperCase()] }),
    ];
    const before = rowCounts(f);
    for (const line of lines) {
      const content = good + line.replace(/\n?$/, "\n");
      writeFileSync(f.audit, content);
      const result = run(f, "cd");
      expect([line, result.code, result.stdout]).toEqual([line, 1, ""]);
      expect(result.stderr).toMatch(/^error: unreadable line 2 in .*credit-grants\.jsonl, which may be the only record of a grant or a refund; restore the line from a backup before granting/);
      expect(readFileSync(f.audit, "utf8")).toBe(content);
      expect(earned(f)).toBe(0);
      expect(rowCounts(f)).toEqual(before);
    }
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);

test("valid operator refund and correction lines are read and kept while a new grant is appended (#638)", () => {
  const f = fixture("ab/repo");
  try {
    const db = openDb(f.db);
    db.run("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (2,?,1,'main',1,42,1)", ["cd/repo"]);
    db.close();
    const first = run(f, "ab");
    expect(first.stdout).toBe("GRANTED ab user=42 credits=100");
    const extra = jsonLine({ at: 1001, user_id: 42, credits: -20, reason: "correction" })
      + jsonLine({ at: 1002, user_id: 42, reason: "manual refund", runs: [fullId(1)], credit_seconds: 10 });
    writeFileSync(f.audit, readFileSync(f.audit, "utf8") + extra);
    const retry = run(f, "ab");
    expect([retry.code, retry.stdout, retry.stderr]).toEqual([0, "ALREADY ab", ""]);
    const next = run(f, "cd");
    expect([next.code, next.stdout, next.stderr]).toEqual([0, "GRANTED cd user=42 credits=100", ""]);
    const rows = readFileSync(f.audit, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatchObject({ credits: -20, reason: "correction" });
    expect(rows[2]).toMatchObject({ runs: [fullId(1)], credit_seconds: 10 });
    expect(rows[3]).toMatchObject({ login: "cd", credits: 100 });
    expect(earned(f)).toBe(200);
    expect(rowCounts(f)).toEqual({ contributions: 2, grants: 2 });
  } finally {
    rmSync(f.dir, { force: true, recursive: true });
  }
}, 15000);
