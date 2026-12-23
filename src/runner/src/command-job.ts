import { join } from "node:path";
import { budgetSpent, type JobBudget } from "./budget.ts";
import type { BatchConfig } from "./config.ts";
import { toJobResult, withNote, type JobResult } from "./job.ts";
import { startDirectNet } from "./direct-net.ts";
import { startProxyRelay, type ProxyRelay } from "./proxy-relay.ts";
import { prepareRootfs, SANDBOX_HELPERS } from "./rootfs.ts";
import { runInSandbox, type SandboxTimers } from "./sandbox.ts";

export interface CommandJob {
  jobDir: string;
  srcDir: string;
  command: string;
  source: { repository: string; sha: string };
  timeoutSec: number;
  signal?: AbortSignal;
  budget?: JobBudget;
  timers?: SandboxTimers;
}

/** Runs `/bin/bash -lc <command>` in the Debian root; exit code 0 is a pass and no test count is checked. */
export async function runCommandJob(cfg: BatchConfig, job: CommandJob): Promise<JobResult> {
  if (!cfg.rootfs) return withNote("error", "", "OPENCI_ROOTFS is not set, so command mode cannot run");
  const proxySocket = cfg.proxy ? join(job.jobDir, "proxy.sock") : null;
  // The root copy aborts on either the worker shutdown or the job budget; the sandbox itself gets them separately.
  const prepSignal = job.budget && job.signal ? AbortSignal.any([job.signal, job.budget.signal]) : (job.budget?.signal ?? job.signal);
  let relay: ProxyRelay | null = null;
  try {
    // Copying the Debian root counts against the job budget: abort it at the deadline and deduct it from the command's time.
    const rootfs = await prepareRootfs({ jobDir: job.jobDir, rootfs: cfg.rootfs, runtimes: cfg.runtimes, bunBinary: process.execPath, proxySocket, nestedSandbox: cfg.nestedSandbox, source: job.source, limits: cfg.limits, signal: prepSignal });
    if (cfg.proxy && proxySocket) relay = cfg.proxy === "direct" ? await startDirectNet(proxySocket) : await startProxyRelay(proxySocket, cfg.proxy);
    let timeoutSec = job.timeoutSec;
    if (job.budget) {
      const spentSec = job.budget.totalSec - job.budget.remainingSec();
      timeoutSec = Math.min(job.timeoutSec, Math.floor(job.budget.totalSec - spentSec));
      if (timeoutSec < 1) return budgetSpent(job.budget.totalSec, spentSec, "preparing the sandbox");
    }
    const result = await runInSandbox(
      { bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits },
      { srcDir: job.srcDir, statusFile: join(job.jobDir, "status.jsonl"), argv: ["/bin/bash", `${SANDBOX_HELPERS}/entry.sh`, job.command], timeoutSec, signal: job.signal, deadline: job.budget?.signal, rootfs, timers: job.timers },
    );
    // Only a budget that ended before any child ran is a preparation error; once the command started, a timeout is a failed test run.
    if (result.outcome === "timeout" && result.childStarted === false && job.budget?.signal.aborted) {
      return budgetSpent(job.budget.totalSec, job.budget.totalSec - job.budget.remainingSec(), "preparing the sandbox");
    }
    return toJobResult(result, timeoutSec, cfg.limits.memoryBytes);
  } catch (e) {
    if (job.budget?.signal.aborted) return budgetSpent(job.budget.totalSec, job.budget.totalSec - job.budget.remainingSec(), "preparing the sandbox");
    if (prepSignal?.aborted) return withNote("error", "", "worker aborted the job");
    throw e;
  } finally {
    await relay?.stop();
  }
}
