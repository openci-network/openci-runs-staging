import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { runJob } from "../src/job.ts";
import { buildTarGz, type TarEntry } from "./helpers/tar.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO = "example/demo";
const ARCHIVE_ENTRIES: TarEntry[] = [
  { name: `demo-${SHA}/` },
  { name: `demo-${SHA}/go.mod`, data: "module example.com/demo\n\ngo 1.21\n" },
];

/** A fake bubblewrap in python: records its argv, reports child-pid on fd 3, waits for stdin then sleeps and exits 0. */
function fakeBwrapSource(options: { setupDelayMs?: number; runDelayMs: number }, marker: string): string {
  return `#!/usr/bin/python3
import json, os, sys, time
args = sys.argv[1:]
argv = args[args.index("--") + 1:] if "--" in args else []
open(${JSON.stringify(marker)}, "a").write(" ".join(argv) + "\\n")
time.sleep(${(options.setupDelayMs ?? 0) / 1000})
os.write(3, (json.dumps({"child-pid": os.getpid()}) + "\\n").encode())
sys.stdin.buffer.read()
time.sleep(${options.runDelayMs / 1000})
sys.stdout.write("ok\\n")
sys.stdout.flush()
os.write(3, (json.dumps({"exit-code": 0}) + "\\n").encode())
sys.exit(0)
`;
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

interface Fixture {
  cfg: Config;
  marker: string;
  close: () => Promise<void>;
}

async function fixture(options: { archiveDelayMs: number; sandboxDelayMs: number; setupDelayMs?: number; prlimitDelayMs?: number }): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "openci-job-deadline-"));
  const workDir = join(root, "work");
  mkdirSync(workDir, { mode: 0o700 });
  mkdirSync(join(root, "go", "bin"), { recursive: true });
  writeFileSync(join(root, "go", "bin", "go"), "");
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, "worker-token\n", { mode: 0o600 });
  const marker = join(root, "sandbox-spawns.log");
  const bwrap = join(root, "bwrap");
  writeFileSync(bwrap, fakeBwrapSource({ setupDelayMs: options.setupDelayMs, runDelayMs: options.sandboxDelayMs }, marker), { mode: 0o755 });
  const prlimit = join(root, "prlimit");
  if (options.prlimitDelayMs) {
    writeFileSync(prlimit, `#!/bin/sh\nsleep ${options.prlimitDelayMs / 1000}\nexec /usr/bin/prlimit "$@"\n`, { mode: 0o755 });
  }

  const archive = buildTarGz(ARCHIVE_ENTRIES);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      await sleepUnlessAborted(options.archiveDelayMs, req.signal);
      return new Response(archive);
    },
  });
  const cfg = loadConfig({
    OPENCI_API_BASE: "http://127.0.0.1:1",
    OPENCI_TOKEN_FILE: tokenFile,
    OPERATOR_ALLOWLIST: REPO,
    OPENCI_GOROOT: join(root, "go"),
    OPENCI_WORK_DIR: workDir,
    OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`,
    OPENCI_BWRAP: bwrap,
    OPENCI_PRLIMIT: options.prlimitDelayMs ? prlimit : "/usr/bin/prlimit",
    OPENCI_MAX_TIMEOUT_SEC: "60",
  });
  return {
    cfg,
    marker,
    close: async () => {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function job(f: Fixture, timeoutSec: number) {
  return { id: "job-1", lease: "lease-1", repo: REPO, sha: SHA, timeoutSec };
}

describe("whole-job deadline", () => {
  test("a job that finishes inside its timeout still passes", async () => {
    const f = await fixture({ archiveDelayMs: 100, sandboxDelayMs: 100 });
    try {
      const result = await runJob(f.cfg, job(f, 2));
      expect(result.status).toBe("passed");
      expect(result.log).toContain("ok");
      expect(readFileSync(f.marker, "utf8")).toContain("go test -count=1 ./...");
    } finally {
      await f.close();
    }
  });

  test("a slow download still leaves time for a passing run inside the budget", async () => {
    const f = await fixture({ archiveDelayMs: 500, sandboxDelayMs: 300 });
    try {
      const started = performance.now();
      const result = await runJob(f.cfg, job(f, 2));
      const elapsed = performance.now() - started;
      expect(result.status).toBe("passed");
      expect(result.log).toContain("ok");
      expect(elapsed).toBeLessThan(1800);
    } finally {
      await f.close();
    }
  });

  test("the job timeout covers the source download and the sandbox together", async () => {
    const f = await fixture({ archiveDelayMs: 600, sandboxDelayMs: 1000 });
    try {
      const started = performance.now();
      const result = await runJob(f.cfg, job(f, 1));
      const elapsed = performance.now() - started;
      expect(result.status).toBe("failed");
      expect(result.log).toContain("[openci-runner] timed out after 1s");
      expect(elapsed).toBeLessThan(1700);
    } finally {
      await f.close();
    }
  });

  test("a download that outlives the whole-job budget is aborted before the sandbox starts", async () => {
    const f = await fixture({ archiveDelayMs: 2500, sandboxDelayMs: 100 });
    try {
      const started = performance.now();
      const result = await runJob(f.cfg, job(f, 1));
      const elapsed = performance.now() - started;
      expect(result.status).toBe("failed");
      expect(result.log).toContain("[openci-runner] timed out after 1s");
      expect(elapsed).toBeLessThan(1700);
      expect(existsSync(f.marker)).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("sandbox setup time is counted against the whole-job budget", async () => {
    const f = await fixture({ archiveDelayMs: 100, setupDelayMs: 4000, sandboxDelayMs: 100 });
    try {
      const started = performance.now();
      const result = await runJob(f.cfg, job(f, 1));
      const elapsed = performance.now() - started;
      expect(result.status).toBe("failed");
      expect(result.log).toContain("[openci-runner] timed out after 1s");
      expect(elapsed).toBeLessThan(1700);
    } finally {
      await f.close();
    }
  });

  test("a whole-job timeout that fires while rlimits are being applied still reports timed out", async () => {
    const f = await fixture({ archiveDelayMs: 100, sandboxDelayMs: 100, prlimitDelayMs: 1200 });
    try {
      const started = performance.now();
      const result = await runJob(f.cfg, job(f, 1));
      const elapsed = performance.now() - started;
      expect(result.status).toBe("failed");
      expect(result.log).toContain("[openci-runner] timed out after 1s");
      expect(result.log).not.toContain("sandbox setup failed");
      expect(elapsed).toBeLessThan(1700);
    } finally {
      await f.close();
    }
  });

  test("aborting the worker signal during the download stops promptly and reports the abort", async () => {
    const f = await fixture({ archiveDelayMs: 2500, sandboxDelayMs: 100 });
    try {
      const controller = new AbortController();
      const started = performance.now();
      const pending = runJob(f.cfg, job(f, 10), controller.signal);
      setTimeout(() => controller.abort(), 100);
      const result = await pending;
      const elapsed = performance.now() - started;
      expect(result.status).toBe("error");
      expect(result.log).toContain("[openci-runner] source download aborted");
      expect(elapsed).toBeLessThan(1200);
      expect(existsSync(f.marker)).toBe(false);
    } finally {
      await f.close();
    }
  });
});
