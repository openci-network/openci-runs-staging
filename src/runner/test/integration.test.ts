import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cpuLimitSeconds } from "../src/sandbox.ts";
import { EXIT } from "../src/worker.ts";
import { fixtureArchive, leftoverProcesses, REPO, SHA, TOKEN, World, type WorldOptions } from "./helpers/harness.ts";
import { buildTarGz } from "./helpers/tar.ts";

async function withWorld<T>(fn: (w: World) => Promise<T>, options?: WorldOptions): Promise<T> {
  const world = new World(options);
  try {
    return await fn(world);
  } finally {
    await world.close();
  }
}

const goFile = (pkg: string, body: string): { name: string; data: string } => ({ name: `${pkg}_gen_test.go`, data: `package ${pkg}\n\n${body}\n` });

describe("go test jobs in the sandbox", () => {
  test.concurrent("a passing module is reported as passed and uses only the pinned archive URL", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("pass"));
      const job = w.enqueue();
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.lastComplete()).toMatchObject({ id: job.id, lease: job.lease, status: "passed" });
      expect(w.lastComplete().log).toContain("ok");
      expect(w.callsTo("/internal/claim")[0]?.body).toEqual({});
      expect(w.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
      expect(w.archiveRequests).toEqual([{ path: `/${REPO}/tar.gz/${SHA}`, authorization: null }]);
      expect(leftoverProcesses(w.workDir)).toEqual([]);
    }),
  );

  test.concurrent("a failing test is reported as failed with the go test output", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("fail"));
      w.enqueue();
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.lastComplete().status).toBe("failed");
      expect(w.lastComplete().log).toContain("deliberate failure marker");
    }),
  );

  test.concurrent("the sandbox cannot see the network, host files, host secrets or capabilities and carries the configured rlimits", () =>
    withWorld(async (w) => {
      const canaryDir = mkdtempSync(join(tmpdir(), "openci-canary-"));
      writeFileSync(join(canaryDir, "secret.txt"), "host secret");
      try {
        // The harness sets OPENCI_CPUS=4 and this job runs with timeoutSec=300.
        const expectCPU = cpuLimitSeconds(300, Math.max(availableParallelism(), 4));
        const expect_ = goFile(
          "probe",
          `const (
	hostAPIPort         = "${w.apiPort}"
	hostCanary          = "${join(canaryDir, "secret.txt")}"
	hostHome            = "${homedir()}"
	expectNproc         uint64 = 200
	expectAddressSpace  uint64 = ${2048 * 1024 * 1024 * 2}
	expectFsize         uint64 = ${1024 * 1024 * 1024}
	expectCPU           uint64 = ${expectCPU}
	expectGomaxprocs           = 4
)`,
        );
        w.serveArchive(fixtureArchive("probe", [expect_]));
        w.enqueue({ timeoutSec: 300 });
        const run = await w.run();
        expect(run.code).toBe(EXIT.ok);
        expect(w.lastComplete().log).not.toContain("FAIL");
        expect(w.lastComplete().status).toBe("passed");
      } finally {
        rmSync(canaryDir, { recursive: true, force: true });
      }
    }),
  );

  test.concurrent("a runaway test is killed at the job timeout, heartbeats flow meanwhile and nothing survives", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("sleeper"));
      const job = w.enqueue({ timeoutSec: 90 });
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.lastComplete()).toMatchObject({ id: job.id, status: "failed" });
      expect(w.lastComplete().log).toContain("timed out after 90s");
      const beats = w.callsTo("/internal/heartbeat");
      expect(beats.length).toBeGreaterThanOrEqual(5);
      expect(beats.every((b) => b.body.id === job.id && b.body.lease === job.lease)).toBe(true);
      const complete = w.callsTo("/internal/complete")[0];
      expect(beats.every((b) => b.at < (complete?.at ?? 0))).toBe(true);
      expect(leftoverProcesses(w.workDir, "sleeper.test")).toEqual([]);
    }),
  );

  test.concurrent("a fork bomb hits the process limit and is cleaned up", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("forkbomb"));
      w.enqueue();
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.lastComplete().status).toBe("failed");
      expect(w.lastComplete().log).toContain("NPROC-LIMIT-HIT");
      expect(leftoverProcesses(w.workDir, "forkbomb.test")).toEqual([]);
    }),
  );

  test.concurrent("a memory hog is killed by the aggregate memory watchdog", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("memhog"));
      w.enqueue();
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.lastComplete().status).toBe("failed");
      expect(w.lastComplete().log).toContain("memory limit");
      expect(leftoverProcesses(w.workDir, "memhog.test")).toEqual([]);
    }),
  );

  test.concurrent("a long log is truncated to head and tail and keeps the final failure lines", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("noisy", [goFile("noisy", "const noisyBytes = 20000")]));
      w.enqueue();
      const run = await w.run({ OPENCI_MAX_LOG_KB: "4" });
      expect(run.code).toBe(EXIT.ok);
      const { status, log } = w.lastComplete();
      expect(status).toBe("failed");
      expect(log).toContain("bytes of output truncated");
      expect(log).toContain("TAIL-MARKER-FAIL");
      expect(log.length).toBeLessThan(4 * 1024 + 300);
    }),
  );

  test.concurrent("a log flood stops the job instead of buffering it", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("noisy", [goFile("noisy", "const noisyBytes = 2000000")]));
      w.enqueue();
      const run = await w.run({ OPENCI_MAX_LOG_KB: "4" });
      expect(run.code).toBe(EXIT.ok);
      const { status, log } = w.lastComplete();
      expect(status).toBe("failed");
      expect(log).toContain("output limit exceeded");
      expect(log.length).toBeLessThan(4 * 1024 + 300);
    }),
  );
});

describe("untrusted source is rejected before anything runs", () => {
  const expectError = async (w: World, message: string | RegExp): Promise<void> => {
    const run = await w.run();
    expect(run.code).toBe(EXIT.ok);
    expect(w.lastComplete().status).toBe("error");
    expect(w.lastComplete().log).toMatch(message);
    expect(w.callsTo("/internal/complete")).toHaveLength(1);
  };

  const top = `demo-${SHA}`;
  const attacks: Array<[string, () => Uint8Array<ArrayBuffer>, RegExp]> = [
    ["path traversal", () => buildTarGz([{ name: `${top}/` }, { name: `${top}/go.mod`, data: "module x\n" }, { name: `${top}/../../escape`, data: "x" }]), /unsafe archive path/],
    ["a hard link", () => buildTarGz([{ name: `${top}/` }, { name: `${top}/go.mod`, data: "module x\n" }, { name: `${top}/link`, type: "1", linkname: `${top}/go.mod` }]), /unsupported archive entry type/],
    ["a missing go.mod", () => buildTarGz([{ name: `${top}/` }, { name: `${top}/main.go`, data: "package main\n" }]), /go\.mod not found/],
    ["an oversized download", () => buildTarGz([{ name: `${top}/` }, { name: `${top}/blob`, data: crypto.getRandomValues(new Uint8Array(2 * 1024 * 1024)) }]), /repository is too large for OpenCI: .* download limit/],
  ];
  for (const [name, archive, message] of attacks) {
    test.concurrent(`reports error for ${name}`, () =>
      withWorld(async (w) => {
        w.serveArchive(archive());
        w.enqueue();
        const run = await w.run({ OPENCI_MAX_ARCHIVE_MB: "1" });
        expect(run.code).toBe(EXIT.ok);
        expect(w.lastComplete().status).toBe("error");
        expect(w.lastComplete().log).toMatch(message);
      }),
    );
  }

  test.concurrent("a repository outside the allowlist is never fetched", () =>
    withWorld(async (w) => {
      w.enqueue({ repo: "attacker/evil" });
      await expectError(w, /not on the operator allowlist/);
      expect(w.archiveRequests).toEqual([]);
    }),
  );

  test.concurrent("a branch name instead of a pinned commit is never fetched", () =>
    withWorld(async (w) => {
      w.enqueue({ sha: "main" });
      await expectError(w, /40-character/);
      expect(w.archiveRequests).toEqual([]);
    }),
  );

  test.concurrent("a missing upstream archive is an error, not a pass", () =>
    withWorld(async (w) => {
      w.enqueue();
      await expectError(w, /HTTP 404/);
    }),
  );
});

describe("worker protocol and lifecycle", () => {
  test.concurrent("an idle claim exits quietly without heartbeats or completion", () =>
    withWorld(async (w) => {
      const run = await w.run();
      expect(run.code).toBe(EXIT.ok);
      expect(w.calls.map((c) => c.path)).toEqual(["/internal/claim"]);
    }),
  );

  test.concurrent("a rejected worker token stops the worker with an API exit code", () =>
    withWorld(
      async (w) => {
        const run = await w.run();
        expect(run.code).toBe(EXIT.api);
        expect(run.stderr).not.toContain(TOKEN);
        expect(w.calls).toHaveLength(1);
      },
      { claim: () => new Response("no", { status: 401 }) },
    ),
  );

  test.concurrent("--max-jobs drains the queue and then stops at the first idle answer", () =>
    withWorld(async (w) => {
      w.enqueue({ repo: "a/one" });
      w.enqueue({ repo: "a/two" });
      const run = await w.run({}, ["--max-jobs", "5"]);
      expect(run.code).toBe(EXIT.ok);
      expect(w.callsTo("/internal/complete")).toHaveLength(2);
      expect(w.callsTo("/internal/claim")).toHaveLength(3);
    }),
  );

  test.concurrent("completion is retried on server errors", () => {
    let attempts = 0;
    return withWorld(
      async (w) => {
        w.enqueue({ repo: "a/one" });
        const run = await w.run();
        expect(run.code).toBe(EXIT.ok);
        expect(w.callsTo("/internal/complete")).toHaveLength(3);
      },
      { complete: () => (++attempts < 3 ? new Response("busy", { status: 503 }) : new Response(null, { status: 204 })) },
    );
  });

  test.concurrent("an undeliverable result is reported with a dedicated exit code", () =>
    withWorld(
      async (w) => {
        w.enqueue({ repo: "a/one" });
        const run = await w.run();
        expect(run.code).toBe(EXIT.complete);
        expect(w.callsTo("/internal/complete")).toHaveLength(3);
      },
      { complete: () => new Response("down", { status: 500 }) },
    ),
  );

  test.concurrent("a lost lease aborts the sandbox and the result is not submitted", () =>
    withWorld(
      async (w) => {
        w.serveArchive(fixtureArchive("sleeper"));
        w.enqueue({ timeoutSec: 300 });
        const run = await w.run();
        expect(run.code).toBe(EXIT.ok);
        expect(run.ms).toBeLessThan(60_000);
        expect(w.callsTo("/internal/complete")).toEqual([]);
        expect(leftoverProcesses(w.workDir, "sleeper.test")).toEqual([]);
      },
      { heartbeat: () => new Response("lease expired", { status: 409 }) },
    ),
  );

  test.concurrent("SIGTERM stops the running job and reports it as an error", () =>
    withWorld(async (w) => {
      w.serveArchive(fixtureArchive("sleeper"));
      w.enqueue({ timeoutSec: 300 });
      const proc = w.spawn();
      const deadline = Date.now() + 20_000;
      while (w.callsTo("/internal/heartbeat").length < 2 && Date.now() < deadline) await Bun.sleep(100);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(EXIT.ok);
      expect(w.lastComplete().status).toBe("error");
      expect(w.lastComplete().log).toContain("aborted");
      expect(leftoverProcesses(w.workDir, "sleeper.test")).toEqual([]);
    }),
  );
});

describe("fail closed on unsupported isolation", () => {
  test.concurrent("a bubblewrap that cannot create the sandbox exits before claiming any job", () =>
    withWorld(async (w) => {
      const fake = join(w.root, "bwrap");
      writeFileSync(fake, "#!/bin/sh\necho 'bwrap: Creating new namespace failed: Operation not permitted' >&2\nexit 1\n");
      chmodSync(fake, 0o755);
      w.enqueue();
      const run = await w.run({ OPENCI_BWRAP: fake });
      expect(run.code).toBe(EXIT.sandbox);
      expect(run.stderr).toContain("refusing to run");
      expect(w.calls).toEqual([]);
    }),
  );

  test.concurrent("a missing bubblewrap binary is a configuration error", () =>
    withWorld(async (w) => {
      const run = await w.run({ OPENCI_BWRAP: "/nonexistent/bwrap" });
      expect(run.code).toBe(EXIT.config);
      expect(w.calls).toEqual([]);
    }),
  );

  test.concurrent("--check verifies the sandbox without claiming work", () =>
    withWorld(async (w) => {
      const run = await w.run({}, ["--check"]);
      expect(run.code).toBe(EXIT.ok);
      expect(run.stderr).toContain("sandbox self-test passed");
      expect(w.calls).toEqual([]);
    }),
  );
});
