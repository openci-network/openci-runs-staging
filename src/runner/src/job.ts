import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { wholeCodePointEnd, type Job, type JobStatus } from "./protocol.ts";
import { GO_TEST_ARGV } from "./project.ts";
import type { GapReport } from "./run-gaps.ts";
import type { RunScope } from "./run-scope.ts";
import { runInSandbox, type SandboxResult } from "./sandbox.ts";
import { fetchSource, resolveRepoRef } from "./source.ts";
import { goToolchain } from "./toolchain.ts";

export type JobLimit = "memory" | "disk" | "nested-userns";

export interface JobResult {
  status: JobStatus;
  log: string;
  /** Runner-observed capacity limit; never inferred from job output. */
  limit?: JobLimit;
  /** What a finished run covered, when the runner chose what to run. */
  scope?: RunScope & { tests: number } & Partial<GapReport>;
}

export const NOTE = "[openci-runner]";
/** The server extracts a runner note with /^\[openci-runner\] (.{1,200})$/ (server/activity.ts); anything longer is dropped. */
export const MAX_NOTE_CHARS = 200;

export function withNote(status: JobStatus, log: string, note: string): JobResult {
  const line = note.split("\n")[0]!;
  const clipped = line.length > MAX_NOTE_CHARS ? `${line.slice(0, wholeCodePointEnd(line, MAX_NOTE_CHARS - 1))}…` : line;
  return { status, log: `${log}${log === "" || log.endsWith("\n") ? "" : "\n"}${NOTE} ${clipped}\n` };
}

export function toJobResult(result: SandboxResult, timeoutSec: number, memoryBytes: number): JobResult {
  switch (result.outcome) {
    case "exited":
      return { status: result.exitCode === 0 ? "passed" : "failed", log: result.log };
    case "timeout":
      return withNote("failed", result.log, `timed out after ${timeoutSec}s`);
    case "memory":
      return { ...withNote("failed", result.log, `memory limit of ${memoryBytes} bytes exceeded`), limit: "memory" };
    case "disk":
      return { ...withNote("failed", result.log, "the runner's disk filled up"), limit: "disk" };
    case "nested-userns":
      return { ...withNote("failed", result.log, "user namespaces are blocked on this host"), limit: "nested-userns" };
    case "output":
      return withNote("failed", result.log, "output limit exceeded");
    case "aborted":
      return withNote("error", result.log, "worker aborted the job");
    case "setup-failed":
      return withNote("error", result.log, "sandbox setup failed");
  }
}

export async function runJob(cfg: Config, job: Job, signal?: AbortSignal): Promise<JobResult> {
  let jobDir: string | undefined;
  const timeoutSec = Math.min(Math.max(Math.ceil(job.timeoutSec), 1), cfg.limits.maxTimeoutSec);
  // One whole-job deadline covers source download, sandbox setup and the test run, so the result reaches
  // the server before its deadline_at (timeoutSec + DEADLINE_GRACE_MS).
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), timeoutSec * 1000);
  const jobSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    const ref = resolveRepoRef(job.repo, job.sha, cfg.allowlist);
    jobDir = mkdtempSync(join(cfg.workDir, "job-"));
    const srcDir = join(jobDir, "src");
    try {
      await fetchSource(cfg, ref, srcDir, jobSignal);
    } catch (e) {
      if (!signal?.aborted && deadline.signal.aborted) return withNote("failed", "", `timed out after ${timeoutSec}s`);
      throw e;
    }

    const result = await runInSandbox({ ...cfg, toolchain: goToolchain(cfg.goRoot, cfg.limits) }, { srcDir, statusFile: join(jobDir, "status.jsonl"), argv: GO_TEST_ARGV, timeoutSec, signal, deadline: deadline.signal });
    return toJobResult(result, timeoutSec, cfg.limits.memoryBytes);
  } catch (e) {
    return withNote("error", "", (e as Error).message);
  } finally {
    clearTimeout(deadlineTimer);
    if (jobDir) rmSync(jobDir, { recursive: true, force: true });
  }
}
