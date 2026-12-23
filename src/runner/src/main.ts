import { ConfigError, loadConfig, parseCli } from "./config.ts";
import { EXIT, runWorker } from "./worker.ts";

const USAGE = `Usage: bun src/main.ts [--max-jobs N] [--check]

  --max-jobs N  claim and run up to N jobs back to back, stopping at the first idle answer (default 1)
  --check       run the sandbox self-test only, claim nothing

Configuration is read from the environment; see runner/README.md.
`;

const log = (message: string): void => console.error(`[openci-runner] ${new Date().toISOString()} ${message}`);

async function main(): Promise<number> {
  let cli: ReturnType<typeof parseCli>;
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cli = parseCli(process.argv.slice(2));
    if (cli.help) {
      console.log(USAGE);
      return EXIT.ok;
    }
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      log(`configuration error: ${e.message}`);
      return EXIT.config;
    }
    throw e;
  }

  const shutdown = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      log(`${sig} received; stopping the current job`);
      shutdown.abort();
    });
  }
  return runWorker(cfg, { maxJobs: cli.maxJobs, checkOnly: cli.checkOnly, signal: shutdown.signal, log });
}

process.exit(await main());
