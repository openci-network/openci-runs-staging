import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildTarGz, dirEntries, type TarEntry } from "./tar.ts";

export const TOKEN = "test-worker-token";
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const REPO = "example/demo";
const RUNNER_DIR = resolve(import.meta.dir, "../..");
const FIXTURES = join(import.meta.dir, "../fixtures/go");

export function goRoot(): string {
  if (process.env.OPENCI_GOROOT) return process.env.OPENCI_GOROOT;
  const go = Bun.which("go");
  if (!go) throw new Error("set OPENCI_GOROOT or put go on PATH to run the sandbox tests");
  return dirname(dirname(realpathSync(go)));
}

export interface ApiCall {
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
  at: number;
}

export interface JobSpec {
  id: string;
  lease: string;
  repo: string;
  sha: string;
  timeoutSec: number;
}

export interface WorldOptions {
  claim?: () => Response;
  heartbeat?: () => Response;
  complete?: () => Response;
}

export function fixtureArchive(name: string, extra: readonly TarEntry[] = [], top = `demo-${SHA}`): Uint8Array<ArrayBuffer> {
  const extras = extra.map((e) => ({ ...e, name: `${top}/${e.name}` }));
  return buildTarGz([...dirEntries(join(FIXTURES, name), top), ...extras]);
}

export class World {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "openci-world-")));
  readonly workDir = join(this.root, "work");
  readonly tokenFile = join(this.root, "token");
  readonly calls: ApiCall[] = [];
  readonly archiveRequests: Array<{ path: string; authorization: string | null }> = [];
  readonly archives = new Map<string, () => Response>();
  readonly jobs: JobSpec[] = [];
  private readonly api: ReturnType<typeof Bun.serve>;
  private readonly archive: ReturnType<typeof Bun.serve>;

  constructor(private readonly options: WorldOptions = {}) {
    writeFileSync(this.tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    this.api = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const path = new URL(req.url).pathname;
        this.calls.push({ path, authorization: req.headers.get("authorization"), body, at: Date.now() });
        if (path === "/internal/claim") {
          if (this.options.claim) return this.options.claim();
          const job = this.jobs.shift();
          return job ? Response.json(job) : new Response(null, { status: 204 });
        }
        if (path === "/internal/heartbeat") return this.options.heartbeat?.() ?? new Response(null, { status: 204 });
        if (path === "/internal/complete") return this.options.complete?.() ?? new Response(null, { status: 204 });
        return new Response("unknown", { status: 404 });
      },
    });
    this.archive = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        this.archiveRequests.push({ path, authorization: req.headers.get("authorization") });
        return this.archives.get(path)?.() ?? new Response("not found", { status: 404 });
      },
    });
  }

  get apiPort(): number {
    return this.api.port as number;
  }

  callsTo(path: string): ApiCall[] {
    return this.calls.filter((c) => c.path === path);
  }

  serveArchive(archive: Uint8Array<ArrayBuffer>, repo = REPO, sha = SHA): void {
    this.archives.set(`/${repo}/tar.gz/${sha}`, () => new Response(archive));
  }

  enqueue(overrides: Partial<JobSpec> = {}): JobSpec {
    const job: JobSpec = { id: `job-${crypto.randomUUID()}`, lease: `lease-${crypto.randomUUID()}`, repo: REPO, sha: SHA, timeoutSec: 300, ...overrides };
    this.jobs.push(job);
    return job;
  }

  env(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/nonexistent",
      OPENCI_CANARY_SECRET: "canary-must-not-reach-the-sandbox",
      AWS_SECRET_ACCESS_KEY: "canary-aws",
      GITHUB_TOKEN: "canary-github",
      OPENCI_API_BASE: `http://127.0.0.1:${this.apiPort}`,
      OPENCI_TOKEN_FILE: this.tokenFile,
      OPERATOR_ALLOWLIST: REPO,
      OPENCI_GOROOT: goRoot(),
      OPENCI_WORK_DIR: this.workDir,
      OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${this.archive.port}`,
      OPENCI_HEARTBEAT_SEC: "1",
      OPENCI_CPUS: "4",
      OPENCI_MAX_PROCS: "200",
      ...overrides,
    };
  }

  spawn(overrides: Record<string, string> = {}, args: string[] = []): Bun.Subprocess<"ignore", "pipe", "pipe"> {
    return Bun.spawn([process.execPath, join(RUNNER_DIR, "src/main.ts"), ...args], { cwd: RUNNER_DIR, env: this.env(overrides), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  }

  async run(overrides: Record<string, string> = {}, args: string[] = []): Promise<{ code: number; stderr: string; stdout: string; ms: number }> {
    const started = Date.now();
    const proc = this.spawn(overrides, args);
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr, ms: Date.now() - started };
  }

  lastComplete(): { id: string; lease: string; status: string; log: string } {
    const completes = this.callsTo("/internal/complete");
    const last = completes[completes.length - 1];
    if (!last) throw new Error("no complete call was received");
    return last.body as { id: string; lease: string; status: string; log: string };
  }

  async close(): Promise<void> {
    await this.api.stop(true);
    await this.archive.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }
}

export function leftoverProcesses(...markers: string[]): string[] {
  const found: string[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replaceAll("\0", " ");
      if (markers.some((m) => cmdline.includes(m))) found.push(`${entry}: ${cmdline.slice(0, 160)}`);
    } catch {
      continue;
    }
  }
  return found;
}
