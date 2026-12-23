import type { Config } from "./config.ts";
import { runJob } from "./job.ts";
import { ApiClient, ApiError, type Job } from "./protocol.ts";
import { selfTest, SandboxUnsupportedError } from "./sandbox.ts";

export const EXIT = { ok: 0, config: 1, api: 2, sandbox: 3, complete: 4 } as const;

export interface WorkerOptions {
  maxJobs: number;
  checkOnly: boolean;
  signal?: AbortSignal;
  log: (message: string) => void;
}

const COMPLETE_ATTEMPTS = 3;
const RELEASE_ATTEMPTS = 3;

async function completeWithRetry(api: ApiClient, job: Job, result: { status: "passed" | "failed" | "error"; log: string }, log: WorkerOptions["log"]): Promise<boolean> {
  for (let attempt = 1; attempt <= COMPLETE_ATTEMPTS; attempt++) {
    try {
      await api.complete(job.id, job.lease, result.status, result.log);
      return true;
    } catch (e) {
      log(`complete attempt ${attempt}/${COMPLETE_ATTEMPTS} failed: ${(e as Error).message}`);
      if (e instanceof ApiError && e.leaseLost) return false;
      if (attempt < COMPLETE_ATTEMPTS) await Bun.sleep(attempt * 1000);
    }
  }
  return false;
}

async function releaseWithRetry(api: ApiClient, job: Job, log: WorkerOptions["log"]): Promise<boolean> {
  for (let attempt = 1; attempt <= RELEASE_ATTEMPTS; attempt++) {
    try {
      await api.release(job.id, job.lease);
      return true;
    } catch (e) {
      log(`release attempt ${attempt}/${RELEASE_ATTEMPTS} failed: ${(e as Error).message}`);
      if (e instanceof ApiError && e.leaseLost) return false;
      if (attempt < RELEASE_ATTEMPTS) await Bun.sleep(attempt * 1000);
    }
  }
  return false;
}

async function handleJob(cfg: Config, api: ApiClient, job: Job, opts: WorkerOptions): Promise<number> {
  opts.log(`claimed job ${job.id} for ${job.repo}@${job.sha.slice(0, 12)}`);
  const lease = new AbortController();
  const abort = AbortSignal.any([lease.signal, ...(opts.signal ? [opts.signal] : [])]);
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    api.heartbeat(job.id, job.lease).catch((e: unknown) => {
      opts.log(`heartbeat failed: ${(e as Error).message}`);
      if (e instanceof ApiError && e.leaseLost) {
        leaseLost = true;
        lease.abort();
      }
    });
  }, cfg.heartbeatSec * 1000);

  const result = await runJob(cfg, job, abort).finally(() => clearInterval(heartbeat));
  if (leaseLost) {
    opts.log(`lease for job ${job.id} was lost; result discarded`);
    return EXIT.ok;
  }
  const delivered = await completeWithRetry(api, job, result, opts.log);
  opts.log(`job ${job.id} ${result.status}${delivered ? "" : " (result NOT delivered)"}`);
  return delivered ? EXIT.ok : EXIT.complete;
}

export async function runWorker(cfg: Config, opts: WorkerOptions): Promise<number> {
  try {
    await selfTest(cfg);
  } catch (e) {
    if (e instanceof SandboxUnsupportedError) {
      opts.log(`refusing to run: ${e.message}`);
      return EXIT.sandbox;
    }
    throw e;
  }
  if (opts.checkOnly) {
    opts.log("sandbox self-test passed");
    return EXIT.ok;
  }

  const api = new ApiClient(cfg.apiBase, cfg.token);
  for (let handled = 0; handled < opts.maxJobs && !opts.signal?.aborted; handled++) {
    let job: Job | null;
    try {
      job = await api.claim();
    } catch (e) {
      opts.log(`claim failed: ${(e as Error).message}`);
      return EXIT.api;
    }
    if (!job) {
      opts.log("no work available");
      return EXIT.ok;
    }
    if (opts.signal?.aborted) {
      const released = await releaseWithRetry(api, job, opts.log);
      opts.log(released
        ? `shutting down; released job ${job.id} without running it`
        : `shutting down; could not release job ${job.id}; leaving it for lease expiry`);
      return EXIT.ok;
    }
    const code = await handleJob(cfg, api, job, opts);
    if (code !== EXIT.ok) return code;
  }
  return EXIT.ok;
}
