import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEEDS_BIGGER, NO_NESTED_SANDBOX, outOfMemory } from "../../../runner/src/batch-job.ts";

const REPORT = join(import.meta.dir, "report.mjs");
const MARKER = "OPENCI_REPORT:";
const CUT = "\n[... log truncated ...]\n";
const CAP = 8000;

type Status = "passed" | "failed" | "error";

function markerBytes(status: Status, log: string): number {
  const line = JSON.stringify({ status, log });
  return MARKER.length + Buffer.from(line, "utf8").toString("base64").length;
}

function runResult(result: { status: Status; log: string; limit?: unknown; scope?: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), "openci-report-"));
  try {
    const path = join(dir, "result.json");
    writeFileSync(path, `${JSON.stringify(result)}\n`);
    const proc = Bun.spawnSync([process.execPath, REPORT, path], { stdout: "pipe", stderr: "pipe" });
    const raw = proc.stdout.toString();
    expect(proc.stderr.toString()).toBe("");
    expect(raw.endsWith("\n")).toBe(true);
    const line = raw.trimEnd();
    expect(line.startsWith(MARKER)).toBe(true);
    expect(proc.exitCode).toBe(result.status === "passed" ? 0 : 1);
    const decoded = JSON.parse(Buffer.from(line.slice(MARKER.length), "base64").toString("utf8")) as {
      status: string;
      log: string;
      limit?: string;
      scope?: unknown;
    };
    return { line, ...decoded };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

const runReport = (status: Status, log: string) => runResult({ status, log });

test("a fitting report is kept byte-for-byte intact", () => {
  const log = "x".repeat(5960);
  const result = runReport("passed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("passed");
  expect(result.log).toBe(log);
});

test("a fitting report keeps JSON escapes and Unicode intact", () => {
  const pattern = Array.from('한😀"\\\n\t\u0001e\u0301{}[]: ,');
  let log = "";
  for (let i = 0; ; i++) {
    const next = log + pattern[i % pattern.length];
    if (markerBytes("failed", next) > CAP) break;
    log = next;
  }
  expect(markerBytes("failed", log)).toBeGreaterThan(CAP - 27);
  const result = runReport("failed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("failed");
  expect(result.log).toBe(log);
});

test("a runner-classified memory limit produces a report that keeps limit memory", () => {
  const result = outOfMemory({ status: "failed", log: "g++: fatal error: Killed signal terminated program cc1plus\n", limit: "memory" });
  expect(result).toMatchObject({ status: "error", limit: "memory" });
  const report = runResult(result);
  expect(report).toMatchObject({ status: "error", limit: "memory" });
  expect(report.log).toContain(NEEDS_BIGGER);
});

test("an old runner line without limit keeps the exact old report shape", () => {
  const report = runReport("error", "the runner produced no result");
  expect(report.status).toBe("error");
  expect(report.log).toBe("the runner produced no result");
  expect("limit" in report).toBe(false);
  expect(JSON.parse(Buffer.from(report.line.slice(MARKER.length), "base64").toString("utf8"))).toEqual({
    status: "error",
    log: "the runner produced no result",
  });
});

test("a nested-userns result stays an error report without a limit", () => {
  const result = outOfMemory({ status: "failed", log: "bwrap: Creating new namespace failed: Operation not permitted\n", limit: "nested-userns" });
  expect(result.log).toContain(NO_NESTED_SANDBOX);
  const report = runResult(result);
  expect(report).toMatchObject({ status: "error" });
  expect("limit" in report).toBe(false);
});

test("an unknown or invalid limit value is dropped, not fatal", () => {
  for (const limit of ["nested-userns", "cpu", 5, null, ""]) {
    const report = runResult({ status: "error", log: "x", limit });
    expect(report).toMatchObject({ status: "error", log: "x" });
    expect("limit" in report).toBe(false);
  }
});

test("an over-limit memory report stays under the cap and keeps limit memory", () => {
  const head = "build output start\n";
  const tail = `[openci-runner] ${NEEDS_BIGGER}\n`;
  const log = head + '한😀"\\\n'.repeat(4000);
  const result = outOfMemory({ status: "failed", log, limit: "memory" });
  expect(result.log.endsWith(tail)).toBe(true);
  const report = runResult(result);
  expect(Buffer.byteLength(report.line)).toBeLessThanOrEqual(CAP);
  expect(report).toMatchObject({ status: "error", limit: "memory" });
  expect(report.log).toContain(CUT);
  expect(report.log.startsWith(head)).toBe(true);
  expect(report.log.endsWith(tail)).toBe(true);
});

test("an over-limit report fits under the cap with a notice and useful tail", () => {
  const head = "build output start\n";
  const tail = "\nFAIL src/example.test.ts: expected 1 to be 2";
  const log = head + '한😀"\\\n'.repeat(4000) + tail;
  expect(markerBytes("failed", log)).toBeGreaterThan(CAP);
  const result = runReport("failed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("failed");
  expect(result.log).toContain(CUT);
  expect(result.log.startsWith(head)).toBe(true);
  expect(result.log.endsWith(tail)).toBe(true);
  expect(result.log.length).toBeGreaterThan(head.length + tail.length + CUT.length);
});

test("the scope is kept whole while the log around it is cut", () => {
  const scope = { ran: "test (1)", jobs: 1, total: 51, more: false, notRun: Array.from({ length: 50 }, (_, i) => `test (${i}) ${"n".repeat(18)}`), tests: 3 };
  for (const log of ["x".repeat(100_000), "\u0001".repeat(20_000), "한".repeat(20_000)]) {
    const result = runResult({ status: "passed", log, scope });
    expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
    expect(result.scope).toEqual(scope);
    expect(result.log).toContain(CUT);
  }
  expect(runReport("passed", "ok").scope).toBeUndefined();
});
