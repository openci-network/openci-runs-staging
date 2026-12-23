import { parseBatchArgs, runBatchJob } from "./batch-job.ts";
import { decodeCommandB64 } from "./command.ts";
import { loadBatchConfig } from "./config.ts";
import { decodeJobB64, JobInputError } from "./job-input.ts";
import { withNote, type JobResult } from "./job.ts";

const shutdown = new AbortController();
// SIGHUP too: a closed terminal or lost connection sends it, and without a handler it ends the process with no result.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(sig, () => shutdown.abort());

const report = (result: JobResult): Promise<number> => Bun.write(Bun.stdout, `${JSON.stringify(result)}\n`);

async function run(): Promise<JobResult> {
  try {
    const cfg = loadBatchConfig(process.env);
    const args = parseBatchArgs(process.argv.slice(2), cfg.limits.maxTimeoutSec);
    const command = decodeCommandB64(process.env.OPENCI_COMMAND_B64);
    const job = decodeJobB64(process.env.OPENCI_JOB_B64);
    if (command !== null && job !== null) throw new JobInputError("job_b64 and command_b64 cannot both be set");
    return await runBatchJob(cfg, { ...args, command, job }, shutdown.signal);
  } catch (e) {
    return withNote("error", "", (e as Error).message);
  }
}

// Bun 1.5 ends a program whose pending work can no longer finish; Bun 1.4 keeps waiting, and the caller's time limit ends it.
process.once("beforeExit", async () => {
  await report(withNote("error", "", "the runner stopped before the job had a result"));
  process.exit(0);
});
await report(await run());
process.exit(0);
