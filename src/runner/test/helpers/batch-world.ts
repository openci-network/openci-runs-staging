import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { goRoot, SHA } from "./harness.ts";
import { nodeRoot, pythonRoot } from "./runtimes.ts";
import { buildTarGz, type TarEntry } from "./tar.ts";

const RUNNER_DIR = resolve(import.meta.dir, "../..");
export const BATCH_REPO = "example/demo";
export const CANARY_ENV = { OPENCI_CANARY_SECRET: "canary-must-not-reach-the-sandbox", AWS_SECRET_ACCESS_KEY: "canary-aws", GITHUB_TOKEN: "canary-github" };

export interface BatchRun {
  code: number;
  stdout: string;
  stderr: string;
  result: { status: string; log: string; limit?: string; scope?: unknown };
}

export function sourceArchive(files: Record<string, string>, executable: readonly string[] = []): Uint8Array<ArrayBuffer> {
  const top = `demo-${SHA}`;
  const entries: TarEntry[] = [{ name: `${top}/` }];
  for (const [name, data] of Object.entries(files)) entries.push({ name: `${top}/${name}`, data, mode: executable.includes(name) ? 0o755 : 0o644 });
  return buildTarGz(entries);
}

export class BatchWorld {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "openci-batch-")));
  readonly workDir = join(this.root, "work");
  readonly requests: string[] = [];
  private archive: Uint8Array<ArrayBuffer> | null = null;
  private delayMs = 0;
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      this.requests.push(path);
      if (!this.archive || path !== `/${BATCH_REPO}/tar.gz/${SHA}`) return new Response("not found", { status: 404 });
      if (this.delayMs > 0) await Bun.sleep(this.delayMs);
      return new Response(this.archive);
    },
  });

  get port(): number {
    return this.server.port as number;
  }

  serve(files: Record<string, string>, executable: readonly string[] = [], delayMs = 0): void {
    this.archive = sourceArchive(files, executable);
    this.delayMs = delayMs;
  }

  /** `runtimes: false` skips resolving the host Go/Node/Python roots for jobs that end before any runtime is needed. */
  async run(args: readonly string[] = [BATCH_REPO, SHA, "60"], overrides: Record<string, string | undefined> = {}, options: { runtimes?: boolean } = {}): Promise<BatchRun> {
    const runtimeEnv =
      options.runtimes === false
        ? {}
        : {
            OPENCI_GOROOT: goRoot(),
            OPENCI_NODE_ROOT: await nodeRoot(),
            OPENCI_PYTHON_ROOT: await pythonRoot(),
          };
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...CANARY_ENV,
      ...runtimeEnv,
      OPENCI_WORK_DIR: this.workDir,
      OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${this.port}`,
      OPENCI_CPUS: "4",
      OPENCI_MAX_PROCS: "200",
      ...overrides,
    };
    const proc = Bun.spawn([process.execPath, join(RUNNER_DIR, "src/batch.ts"), ...args], { cwd: RUNNER_DIR, env: env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const lines = stdout.split("\n");
    if (lines.length !== 2 || lines[1] !== "") throw new Error(`expected exactly one stdout line, got: ${JSON.stringify(stdout.slice(0, 500))}`);
    return { code, stdout, stderr, result: JSON.parse(lines[0] as string) as BatchRun["result"] };
  }

  async close(): Promise<void> {
    await this.server.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }
}
