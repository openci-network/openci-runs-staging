import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config, Limits } from "../src/config.ts";
import { EXIT, runWorker } from "../src/worker.ts";

const limits: Limits = {
  maxArchiveBytes: 1e6,
  maxUnpackedBytes: 1e6,
  maxFileBytes: 1e6,
  maxEntries: 100,
  maxTimeoutSec: 60,
  memoryBytes: 1e9,
  maxProcs: 64,
  maxLogBytes: 4096,
  tmpBytes: 1e6,
  cpus: 1,
};

const JOB = {
  id: "job-1",
  lease: "lease-1",
  repo: "example/demo",
  sha: "0123456789abcdef0123456789abcdef01234567",
  timeoutSec: 60,
};

function workerConfig(apiPort: number, archivePort: number, root: string): Config {
  const workDir = join(root, "work");
  const goRoot = join(root, "go");
  mkdirSync(workDir, { mode: 0o700 });
  mkdirSync(goRoot);
  const bwrapPath = join(root, "bwrap");
  writeFileSync(
    bwrapPath,
    "#!/bin/bash\necho '{\"child-pid\": '$$'}' >&3\nread -r _ || true\nprintf 'fmt\\ntesting\\n'\necho '{\"exit-code\": 0}' >&3\nexit 0\n",
  );
  chmodSync(bwrapPath, 0o755);
  return {
    apiBase: `http://127.0.0.1:${apiPort}`,
    token: "t",
    allowlist: new Set(["example/demo"]),
    goRoot,
    bwrapPath,
    prlimitPath: "/bin/true",
    workDir,
    archiveBase: `http://127.0.0.1:${archivePort}`,
    heartbeatSec: 1,
    limits,
  };
}

interface AbortRun {
  code: number;
  logs: string[];
  called: string[];
  releaseBodies: unknown[];
  abortRequestedBeforeClaimResponse: boolean;
  archiveRequests: number;
}

async function abortWhileClaiming(onRelease: (body: unknown, attempt: number) => Response): Promise<AbortRun> {
  const controller = new AbortController();
  const called: string[] = [];
  const releaseBodies: unknown[] = [];
  let releaseAttempt = 0;
  let claimArrived!: () => void;
  const claimHit = new Promise<void>((resolve) => {
    claimArrived = resolve;
  });
  let releaseClaim!: () => void;
  const claimRelease = new Promise<void>((resolve) => {
    releaseClaim = resolve;
  });
  let abortRequestedBeforeClaimResponse = false;

  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      called.push(path);
      if (path === "/internal/claim") {
        claimArrived();
        await claimRelease;
        abortRequestedBeforeClaimResponse = controller.signal.aborted;
        return Response.json(JOB);
      }
      if (path === "/internal/release") {
        const body = await req.json().catch(() => null);
        releaseBodies.push(body);
        releaseAttempt++;
        return onRelease(body, releaseAttempt);
      }
      if (path === "/internal/complete" || path === "/internal/heartbeat") return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    },
  });

  let archiveRequests = 0;
  const archive = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      archiveRequests++;
      return new Response("not found", { status: 404 });
    },
  });

  const root = mkdtempSync(join(tmpdir(), "openci-worker-abort-"));
  const cfg = workerConfig(api.port as number, archive.port as number, root);
  const logs: string[] = [];
  try {
    const run = runWorker(cfg, { maxJobs: 1, checkOnly: false, signal: controller.signal, log: (m) => logs.push(m) });
    await claimHit;
    controller.abort();
    releaseClaim();
    const code = await run;
    return { code, logs, called, releaseBodies, abortRequestedBeforeClaimResponse, archiveRequests };
  } finally {
    releaseClaim();
    api.stop(true);
    archive.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

describe("runWorker shutdown during an in-flight claim", () => {
  test("issue #285/#310: an abort after claim neither runs nor completes the job and releases the claim instead of leaving the lease to expire", async () => {
    const r = await abortWhileClaiming(() => Response.json({ ok: true }));
    expect(r.abortRequestedBeforeClaimResponse).toBe(true);
    expect(r.code).toBe(EXIT.ok);
    expect(r.called.filter((path) => path === "/internal/complete")).toHaveLength(0);
    expect(r.called.filter((path) => path === "/internal/heartbeat")).toHaveLength(0);
    expect(r.called.filter((path) => path === "/internal/release")).toHaveLength(1);
    expect(r.releaseBodies).toEqual([{ id: JOB.id, lease: JOB.lease }]);
    expect(r.archiveRequests).toBe(0);
    expect(r.logs.some((message) => message.includes("claimed job"))).toBe(false);
    expect(r.logs.some((message) => message.includes(`released job ${JOB.id}`))).toBe(true);
  }, 15_000);

  test("issue #310: a transient release failure is retried before shutdown exits cleanly", async () => {
    const r = await abortWhileClaiming((_body, attempt) =>
      attempt === 1 ? new Response(null, { status: 503 }) : Response.json({ ok: true }),
    );
    expect(r.code).toBe(EXIT.ok);
    expect(r.called.filter((path) => path === "/internal/release")).toHaveLength(2);
    expect(r.called.filter((path) => path === "/internal/complete")).toHaveLength(0);
    expect(r.called.filter((path) => path === "/internal/heartbeat")).toHaveLength(0);
    expect(r.archiveRequests).toBe(0);
    expect(r.logs.some((message) => message.includes("release attempt 1/3 failed"))).toBe(true);
    expect(r.logs.some((message) => message.includes(`released job ${JOB.id}`))).toBe(true);
  }, 15_000);

  test("issue #310: a 4xx release rejection is not retried and falls back to lease expiry without completing", async () => {
    const r = await abortWhileClaiming(() => Response.json({ error: "Lease is no longer valid" }, { status: 409 }));
    expect(r.code).toBe(EXIT.ok);
    expect(r.called.filter((path) => path === "/internal/release")).toHaveLength(1);
    expect(r.called.filter((path) => path === "/internal/complete")).toHaveLength(0);
    expect(r.called.filter((path) => path === "/internal/heartbeat")).toHaveLength(0);
    expect(r.archiveRequests).toBe(0);
    expect(r.logs.some((message) => message.includes("release attempt 1/3 failed"))).toBe(true);
    expect(r.logs.some((message) => message.includes(`could not release job ${JOB.id}`))).toBe(true);
  }, 15_000);
});
