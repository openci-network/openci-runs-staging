import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BATCH_REPO, BatchWorld, sourceArchive } from "./helpers/batch-world.ts";
import { SHA } from "./helpers/harness.ts";
import { debianRoot } from "./helpers/rootfs.ts";
import { NEEDS_BIGGER, NEEDS_DOWNLOADS, NEEDS_NEWER_GO, ONLY_SENDING, parseBatchArgs, runBatchJob, testTimeoutSec } from "../src/batch-job.ts";
import { loadBatchConfig } from "../src/config.ts";
import { runJobKey as serverRunJobKey } from "../../server/db.ts";
import { listWorkflowJobs } from "../src/workflow-jobs.ts";

describe("test time after a slow download", () => {
  test("the download eats test time instead of overrunning the job budget", () => {
    expect(testTimeoutSec(255, 260, 3.2)).toBe(255);
    expect(testTimeoutSec(255, 260, 90.7)).toBe(169);
    expect(testTimeoutSec(255, 260, 259.5)).toBe(0);
    expect(testTimeoutSec(255, 0, 400)).toBe(255);
  });
});

async function withWorld<T>(fn: (w: BatchWorld) => Promise<T>): Promise<T> {
  const world = new BatchWorld();
  try {
    return await fn(world);
  } finally {
    await world.close();
  }
}

describe("job budget during download", () => {
  test("worker shutdown during source download aborts the fetch promptly", async () => {
    const archive = sourceArchive({ "README.md": "demo\n" });
    const shutdown = new AbortController();
    const cancelled = Promise.withResolvers<void>();
    let pulls = 0;
    // The first chunk arrives, then shutdown fires and the rest never comes: only aborting the fetch can end the job.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              if (pulls++ === 0) {
                controller.enqueue(archive.subarray(0, 64));
                return;
              }
              shutdown.abort();
              await cancelled.promise;
            },
            cancel: () => cancelled.resolve(),
          }),
        ),
    });
    const root = mkdtempSync(join(tmpdir(), "openci-batch-abort-"));
    try {
      const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(root, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: "/bin/true", OPENCI_PRLIMIT: "/bin/true", OPENCI_JOB_BUDGET_SEC: "0" });
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600), shutdown.signal);
      expect(result.status).toBe("error");
      expect(result.log).toContain("source download aborted");
      await cancelled.promise;
    } finally {
      cancelled.resolve();
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 10000);

  test("a slow download is aborted near OPENCI_JOB_BUDGET_SEC instead of finishing past it", () =>
    withWorld(async (w) => {
      w.serve({ ".openci.yml": 'command: "true"\n', "README.md": "demo\n" }, [], 5000);
      const started = performance.now();
      const run = await w.run([BATCH_REPO, SHA, "2"], { OPENCI_JOB_BUDGET_SEC: "2" }, { runtimes: false });
      const elapsedMs = performance.now() - started;
      expect(run.result.status).toBe("error");
      expect(run.result.log).toContain("downloading and unpacking took");
      expect(run.result.log).toContain("of the 2s job budget");
      expect(elapsedMs).toBeGreaterThanOrEqual(1800);
      expect(elapsedMs).toBeLessThan(4000);
    }),
  );
});

const GO_PASS = { "go.mod": "module example.com/demo\n\ngo 1.21\n", "add.go": "package demo\n\nfunc Add(a, b int) int { return a + b }\n", "add_test.go": 'package demo\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("bad")\n\t}\n}\n' };

const NODE_PASS = {
  "package.json": '{"name":"demo","version":"1.0.0"}',
  "lib.js": "exports.add = (a, b) => a + b;\n",
  "test/add.js": 'const test = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../lib.js");\ntest("adds", () => { assert.strictEqual(add(1, 2), 3); });\n',
};

describe("job budget during detected-project setup", () => {
  test("sandbox setup past OPENCI_JOB_BUDGET_SEC aborts with the budget note", async () => {
    const root = mkdtempSync(join(tmpdir(), "openci-batch-setup-budget-"));
    const nodeRoot = join(root, "node");
    mkdirSync(join(nodeRoot, "bin"), { recursive: true });
    writeFileSync(join(nodeRoot, "bin", "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // A fake bubblewrap that reports its child pid only after the 2s job budget is spent and leaves a
    // descendant holding the output pipes, so a stop that only kills bwrap would still wait for it.
    const bwrap = join(root, "bwrap");
    writeFileSync(bwrap, '#!/bin/bash\nsleep 6\nprintf \'{"child-pid": %s}\\n\' "$$" >&3\nread -r line || true\nprintf \'{"exit-code": 0}\\n\' >&3\nexit 0\n', { mode: 0o755 });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => new URL(req.url).pathname === `/${BATCH_REPO}/tar.gz/${SHA}` ? new Response(sourceArchive(NODE_PASS)) : new Response("not found", { status: 404 }),
    });
    try {
      const cfg = loadBatchConfig({
        OPENCI_WORK_DIR: join(root, "work"),
        OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`,
        OPENCI_BWRAP: bwrap,
        OPENCI_PRLIMIT: "/bin/true",
        OPENCI_NODE_ROOT: nodeRoot,
        OPENCI_JOB_BUDGET_SEC: "2",
      });
      const started = performance.now();
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "2"], 600));
      const elapsedMs = performance.now() - started;
      expect(result.status).toBe("error");
      expect(result.log).toContain("setting up and running the tests took");
      expect(result.log).toContain("of the 2s job budget");
      expect(elapsedMs).toBeGreaterThanOrEqual(1800);
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a job whose command started before OPENCI_JOB_BUDGET_SEC ran out times out as failed, not an error", async () => {
    const root = mkdtempSync(join(tmpdir(), "openci-batch-started-budget-"));
    const nodeRoot = join(root, "node");
    mkdirSync(join(nodeRoot, "bin"), { recursive: true });
    writeFileSync(join(nodeRoot, "bin", "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bwrap = join(root, "bwrap");
    writeFileSync(bwrap, '#!/bin/bash\nprintf \'{"child-pid": %s}\\n\' "$$" >&3\nIFS= read -r -n 1 _ || true\nsleep 6\nprintf \'{"exit-code": 0}\\n\' >&3\nexit 0\n', { mode: 0o755 });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => new URL(req.url).pathname === `/${BATCH_REPO}/tar.gz/${SHA}` ? new Response(sourceArchive(NODE_PASS)) : new Response("not found", { status: 404 }),
    });
    try {
      const cfg = loadBatchConfig({
        OPENCI_WORK_DIR: join(root, "work"),
        OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`,
        OPENCI_BWRAP: bwrap,
        OPENCI_PRLIMIT: "/bin/true",
        OPENCI_NODE_ROOT: nodeRoot,
        OPENCI_JOB_BUDGET_SEC: "3",
      });
      const started = performance.now();
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "2"], 600));
      const elapsedMs = performance.now() - started;
      expect(result.status).toBe("failed");
      expect(result.log).toMatch(/timed out after [12]s/);
      expect(result.log).not.toContain("setting up and running the tests took");
      expect(elapsedMs).toBeLessThan(5000);
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("a Go module with go.sum and no workflow keeps the offline template when its modules are vendored; otherwise it uses command mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "openci-go-vendor-"));
  try {
    const goRoot = join(root, "go");
    mkdirSync(join(goRoot, "bin"), { recursive: true });
    writeFileSync(join(goRoot, "bin", "go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bwrap = join(root, "bwrap");
    writeFileSync(bwrap, `#!/bin/bash\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\necho "argv: $*"\nprintf '{"exit-code": 1}\\n' >&3\n`, { mode: 0o755 });
    const run = async (extra: Record<string, string>) => {
      const workflow = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: go test -race ./...\n";
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive({ ...GO_PASS, "go.sum": "", ".github/workflows/ci.yml": workflow, ...extra })) });
      try {
        const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(root, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true", OPENCI_GOROOT: goRoot, OPENCI_NETWORK: "direct" });
        return (await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "5"], 600))).log;
      } finally {
        await server.stop(true);
      }
    };
    const vendored = { "vendor/modules.txt": "# example.com/dep v1.0.0\n" };
    expect(await run({ ...vendored, ".github/workflows/ci.yml": "on: release\n" })).toMatch(/argv: .*\/opt\/go\/bin\/go test /);
    expect(await run(vendored)).toContain("OPENCI_ROOTFS is not set, so command mode cannot run");
    expect(await run({})).toContain("OPENCI_ROOTFS is not set, so command mode cannot run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("runner-observed stops of the Go template ignore what the job printed", () => {
  const REFUSALS = ["go: go.mod requires go >= 1.99 (running go 1.2; GOTOOLCHAIN=local)", "add.go:2:8: module lookup disabled by GOPROXY=off"];

  async function runGo(
    line: string,
    after: string,
    limits: { memoryBytes?: number; budgetSec: string; timeoutSec?: string; nested?: boolean },
    probe = "",
    probeAfter = "",
    opts: { callsFile?: string } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "openci-go-stop-"));
    const goRoot = join(root, "go");
    mkdirSync(join(goRoot, "bin"), { recursive: true });
    writeFileSync(join(goRoot, "bin", "go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bwrap = join(root, "bwrap");
    const record = opts.callsFile ? `printf '%s\\n' "$*" >>${JSON.stringify(opts.callsFile)}\n` : "";
    writeFileSync(bwrap, `#!/bin/bash\n${record}printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\nif [[ " $* " == *" list "* ]]; then\ncat <<'OPENCI_PROBE'\n${probe}\nOPENCI_PROBE\n${probeAfter}\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\nfi\necho '${line}'\n${after}\n`, { mode: 0o755 });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive(GO_PASS)) });
    try {
      const cfg = loadBatchConfig({
        OPENCI_WORK_DIR: join(root, "work"),
        OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`,
        OPENCI_BWRAP: bwrap,
        OPENCI_PRLIMIT: "/bin/true",
        OPENCI_GOROOT: goRoot,
        OPENCI_JOB_BUDGET_SEC: limits.budgetSec,
        ...(limits.nested ? { OPENCI_NESTED_SANDBOX: "ok" } : {}),
      });
      const memoryBytes = limits.memoryBytes ?? cfg.limits.memoryBytes;
      return await runBatchJob({ ...cfg, limits: { ...cfg.limits, memoryBytes } }, parseBatchArgs([BATCH_REPO, SHA, limits.timeoutSec ?? "2"], 600));
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("a memory stop keeps its billable marker", async () => {
    for (const line of REFUSALS) {
      const result = await runGo(line, "exec sleep 30", { memoryBytes: 1024, budgetSec: "20" });
      expect(result, line).toMatchObject({ status: "error", limit: "memory" });
      expect(result.log).toContain(line);
      expect(result.log).toContain(NEEDS_BIGGER);
    }
  });

  test("a timeout after the command started stays a failed run", async () => {
    for (const line of REFUSALS) {
      const result = await runGo(line, "exec sleep 30", { budgetSec: "3" });
      expect(result.status, line).toBe("failed");
      expect(result.log).toMatch(/timed out after [12]s\n$/);
    }
  });

  test("a run that ended by itself with the same line is still our template's limit", async () => {
    const cases = [
      [REFUSALS[0]!, NEEDS_NEWER_GO, "printf '{\"exit-code\": 1}\\n' >&3", REFUSALS[0]!],
      [
        REFUSALS[1]!,
        NEEDS_DOWNLOADS,
        "printf 'FAIL\\texample.com/demo [setup failed]\\nFAIL\\n'\nprintf '{\"exit-code\": 1}\\n' >&3",
        'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"',
      ],
    ] as const;
    for (const [line, note, after, probe] of cases) {
      const result = await runGo(line, after, { budgetSec: "20" }, probe);
      expect(result.status).toBe("error");
      expect(result.log).toContain(note);
      expect("limit" in result).toBe(false);
    }
  });

  async function runGoOutput(output: string, env: Record<string, string> = {}, probeOutput = "") {
    const root = mkdtempSync(join(tmpdir(), "openci-go-output-"));
    const goRoot = join(root, "go");
    mkdirSync(join(goRoot, "bin"), { recursive: true });
    writeFileSync(join(goRoot, "bin", "go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const calls = join(root, "calls");
    const bwrap = join(root, "bwrap");
    writeFileSync(bwrap, `#!/bin/bash\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\nif [[ " $* " == *" list "* ]]; then\ncat <<'OPENCI_PROBE'\n${probeOutput}\nOPENCI_PROBE\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\nfi\necho run >>${JSON.stringify(calls)}\ncat <<'OPENCI_OUTPUT'\n${output}\nOPENCI_OUTPUT\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\n`, { mode: 0o755 });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive(GO_PASS)) });
    try {
      const cfg = loadBatchConfig({
        OPENCI_WORK_DIR: join(root, "work"),
        OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`,
        OPENCI_BWRAP: bwrap,
        OPENCI_PRLIMIT: "/bin/true",
        OPENCI_GOROOT: goRoot,
        ...env,
      });
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "5"], 600));
      return { result, runs: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("a failing Go test that prints a refusal phrase stays failed and does not trigger command mode", async () => {
    const outputs = [
      "--- FAIL: TestOfflineLookup (0.00s)\n    offline_test.go:12: module lookup disabled by GOPROXY=off\nFAIL example.com/demo 0.01s",
      "go: go.mod requires go >= 1.99 (running go 1.27.5; GOTOOLCHAIN=local)\n--- FAIL: TestX (0.00s)\nFAIL example.com/demo 0.01s",
      "go: go.mod requires go >= 1.99 (running go 1.27.5; GOTOOLCHAIN=local)\nFAIL\texample.com/demo\t0.004s\nFAIL",
      "./x.go:2:13: cannot use \"module lookup disabled by GOPROXY=off\" (untyped string constant) as int value in variable declaration\nFAIL\texample.com/demo [build failed]\nFAIL",
      "./x.go:2:13: cannot use \"missing go.sum entry for module\" (untyped string constant) as int value in variable declaration\nFAIL\texample.com/demo [build failed]\nFAIL",
    ];
    for (const output of outputs) {
      const { result, runs } = await runGoOutput(output, { OPENCI_NETWORK: "direct" });
      expect(result.status, output).toBe("failed");
      expect(result.log).not.toContain(NEEDS_DOWNLOADS);
      expect(result.log).not.toContain(NEEDS_NEWER_GO);
      expect(result.log).not.toContain("OPENCI_ROOTFS is not set");
      expect(runs).toBe("run\n");
    }
  });

  test("Go's own setup failure output is still classified as downloads", async () => {
    const sumProbe = 'ERR:"missing go.sum entry for module providing package example.org/missing/dep"';
    const lookupProbe = 'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"';
    const cases: readonly (readonly [string, string])[] = [
      ["# example.com/demo\nadd.go:3:8: missing go.sum entry for module providing package example.org/missing/dep (imported by example.com/demo); to add:\n\tgo get example.com/demo\nFAIL\texample.com/demo [setup failed]\nFAIL", sumProbe],
      ["go: downloading example.org/missing/dep v1.0.0\n# example.com/demo\nadd.go:2:8: module lookup disabled by GOPROXY=off\nFAIL\texample.com/demo [setup failed]\nFAIL", lookupProbe],
      ["# example.com/demo\nx_test.go:4:2: example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off\nFAIL\texample.com/demo [setup failed]\nFAIL", lookupProbe],
      ["# example.com/demo\nmy file_test.go:4:2: missing go.sum entry for module providing package example.org/missing/dep (imported by example.com/demo); to add:\n\tgo get example.org/missing/dep\nFAIL\texample.com/demo [setup failed]\nFAIL", sumProbe],
      ["# example.com/demo\na'b_test.go:4:2: missing go.sum entry for module providing package example.org/missing/dep (imported by example.com/demo); to add:\n\tgo get example.org/missing/dep\nFAIL\texample.com/demo [setup failed]\nFAIL", sumProbe],
      ["# example.com/demo\nmy:file_test.go:4:2: missing go.sum entry for module providing package example.org/missing/dep (imported by example.com/demo); to add:\n\tgo get example.org/missing/dep\nFAIL\texample.com/demo [setup failed]\nFAIL", sumProbe],
      ["# example.com/demo\nmy: file_test.go:4:2: missing go.sum entry for module providing package example.org/missing/dep (imported by example.com/demo); to add:\n\tgo get example.org/missing/dep\nFAIL\texample.com/demo [setup failed]\nFAIL", sumProbe],
      ["# example.com/demo/a\nb/b.go:2:8: example.com/dep@v1.0.0: missing go.sum entry for go.mod file; to add it:\n\tgo mod download example.com/dep\nFAIL\texample.com/demo/a [setup failed]\nFAIL", 'ERR:"example.com/dep@v1.0.0: missing go.sum entry for go.mod file; to add it:"'],
      // Go 1.27.5 output for a package of the main module that a required module without a go.sum entry could provide too (#522).
      ["# example.com/foo\nmissing go.sum entry needed to verify package example.com/foo/bar is provided by exactly one module; to add:\n\tgo mod download example.com/foo/bar\nFAIL\texample.com/foo [setup failed]\nFAIL", 'ERR:"missing go.sum entry needed to verify package example.com/foo/bar is provided by exactly one module; to add:\\n\\tgo mod download example.com/foo/bar"'],
    ];
    for (const [output, probe] of cases) {
      const { result } = await runGoOutput(output, {}, probe);
      expect(result.status, output).toBe("error");
      expect(result.log).toContain(NEEDS_DOWNLOADS);
    }
  });

  test("a project setup error that quotes the refusal phrase stays failed and does not trigger command mode", async () => {
    const cycleProbe = 'ERR:"import cycle not allowed in test"';
    const cases: readonly (readonly [string, string])[] = [
      ["# example.com/demo\n/tmp/example.com/demo/x_test.go:4:2: invalid import path: module lookup disabled by GOPROXY=off\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/x_test.go:4:2: invalid import path: module lookup disabled by GOPROXY=off"'],
      ["# example.com/demo\n/tmp/example.com/demo/x_test.go:4:2: invalid import path: missing go.sum entry for module\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/x_test.go:4:2: invalid import path: missing go.sum entry for module"'],
      ["# example.com/demo\nx_test.go:2:13: cannot use \"module lookup disabled by GOPROXY=off\" (untyped string constant) as int value in variable declaration\npackage example.com/demo/a\n\timports example.com/demo/b\n\timports example.com/demo/a: import cycle not allowed\nFAIL\texample.com/demo [setup failed]\nFAIL", cycleProbe],
      ["# example.com/demo\n/tmp/example.com/demo/x_test.go:4:2: invalid import path: x.go:1:1: module lookup disabled by GOPROXY=off\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/x_test.go:4:2: invalid import path: x.go:1:1: module lookup disabled by GOPROXY=off"'],
      ["# example.com/demo\n/tmp/example.com/demo/x_test.go:4:2: invalid import path: a.go:2:2: missing go.sum entry for module\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/x_test.go:4:2: invalid import path: a.go:2:2: missing go.sum entry for module"'],
      ["# example.com/demo\nbad/bad.go:2:13: cannot use \"foo.go:1:1: module lookup disabled by GOPROXY=off\" (untyped string constant) as int value in variable declaration\npackage example.com/demo/a\n\timports example.com/demo/b\n\timports example.com/demo/a: import cycle not allowed\nFAIL\texample.com/demo [setup failed]\nFAIL", cycleProbe],
      ["# example.com/demo\na:1:1: module lookup disabled by GOPROXY=off_test.go:4:2: no required module provides package example.org/missing; to add it:\n\tgo get example.org/missing\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"no required module provides package example.org/missing; to add it:\\n\\tgo get example.org/missing"'],
      ["# example.com/demo\na:1:1: missing go.sum entry for module.go:4:2: invalid import path: bad/path\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/a:1:1: missing go.sum entry for module.go:4:2: invalid import path: bad/path"'],
      ["# example.com/demo\n/tmp/example.com/demo/example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off.go:4:2: invalid import path: x.go:1:1: module lookup disabled by GOPROXY=off\nFAIL\texample.com/demo [setup failed]\nFAIL", 'ERR:"/tmp/example.com/demo/example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off.go:4:2: invalid import path: x.go:1:1: module lookup disabled by GOPROXY=off"'],
      ["# example.com/demo\nx.go:1:1: module lookup disabled by GOPROXY=off.go:2:13: cannot use \"bad\" (untyped string constant) as int value in variable declaration\npackage example.com/demo/a\n\timports example.com/demo/b\n\timports example.com/demo/a: import cycle not allowed\nFAIL\texample.com/demo [setup failed]\nFAIL", cycleProbe],
    ];
    for (const [output, probe] of cases) {
      const { result, runs } = await runGoOutput(output, { OPENCI_NETWORK: "direct" }, probe);
      expect(result.status, output).toBe("failed");
      expect(result.log).not.toContain(NEEDS_DOWNLOADS);
      expect(result.log).not.toContain("OPENCI_ROOTFS is not set");
      expect(runs).toBe("run\n");
    }
  });

  test("a failing Go test that prints the runner's downloads note does not trigger a command-mode rerun", async () => {
    const output = `--- FAIL: TestX (0.00s)\nFAIL example.com/demo 0.01s\n[openci-runner] ${NEEDS_DOWNLOADS}`;
    const { result, runs } = await runGoOutput(output, { OPENCI_NETWORK: "direct" });
    expect(result.status).toBe("failed");
    expect(result.log).not.toContain("OPENCI_ROOTFS is not set");
    expect(runs).toBe("run\n");
  });

  test("the refusal probe does not start once the job has less than a second left", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "openci-probe-skip-")), "probe-started");
    try {
      const started = performance.now();
      const result = await runGo(
        REFUSALS[1]!,
        "sleep 1.1\nprintf '{\"exit-code\": 1}\\n' >&3",
        { budgetSec: "20", timeoutSec: "2" },
        'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"',
        `touch ${JSON.stringify(marker)}\nsleep 5`,
      );
      expect(result.status).toBe("failed");
      expect(existsSync(marker)).toBe(false);
      expect(performance.now() - started).toBeLessThan(2800);
    } finally {
      rmSync(join(marker, ".."), { recursive: true, force: true });
    }
  });

  test("the refusal probe is cut to the job's remaining time instead of a fresh 30 seconds", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "openci-probe-left-")), "probe-started");
    try {
      const started = performance.now();
      const result = await runGo(
        REFUSALS[1]!,
        "sleep 2.4\nprintf '{\"exit-code\": 1}\\n' >&3",
        { budgetSec: "20", timeoutSec: "4" },
        'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"',
        `touch ${JSON.stringify(marker)}\nsleep 10`,
      );
      expect(result.status).toBe("failed");
      expect(existsSync(marker)).toBe(true);
      expect(performance.now() - started).toBeLessThan(5000);
    } finally {
      rmSync(join(marker, ".."), { recursive: true, force: true });
    }
  });

  test("the refusal probe runs in the same pinned sandbox when nested sandboxes are enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-probe-nested-"));
    const callsFile = join(dir, "calls");
    try {
      const result = await runGo(
        REFUSALS[1]!,
        "printf '{\"exit-code\": 1}\\n' >&3",
        { budgetSec: "20", nested: true },
        'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"',
        "",
        { callsFile },
      );
      expect(result.status).toBe("error");
      expect(result.log).toContain(NEEDS_DOWNLOADS);
      const calls = readFileSync(callsFile, "utf8").split("\n").filter((line) => line.includes(" -- "));
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("go test");
      expect(calls[1]).toContain("list -e -deps -test");
      expect(calls[0]!.split(" -- ")[0]).toBe(calls[1]!.split(" -- ")[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const PY_SRC_PASS = {
  "src/shimmod.py": "VALUE = 41\n",
  "src/test_shimmod.py": "import sys, unittest\nimport shimmod\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(shimmod.VALUE, 41)\n    def test_isolated(self):\n        self.assertEqual(sys.flags.isolated, 1)\n        self.assertEqual(sys.path[0], '/work/src')\n",
};

const PY_ROOT_PASS = {
  "pkg/__init__.py": "VALUE = 7\n",
  "tests/test_pkg.py": "import unittest\nimport pkg\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(pkg.VALUE, 7)\n",
};

describe("batch entry: go", () => {
  test("a passing module is passed and only the pinned archive is fetched, without credentials", () =>
    withWorld(async (w) => {
      w.serve(GO_PASS);
      const run = await w.run();
      expect(run.code).toBe(0);
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("ok");
      expect(w.requests).toEqual([`/${BATCH_REPO}/tar.gz/${SHA}`]);
    }),
  );

  test("a failing module is failed with the go test output", () =>
    withWorld(async (w) => {
      w.serve({ ...GO_PASS, "add_test.go": 'package demo\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { t.Fatal("deliberate failure marker") }\n' });
      const run = await w.run();
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("deliberate failure marker");
    }),
  );

  test("a module that needs downloaded dependencies is our limit, not a test failure", () =>
    withWorld(async (w) => {
      w.serve({
        ...GO_PASS,
        "go.mod": "module example.com/demo\n\ngo 1.21\n\nrequire example.org/missing/dep v1.0.0\n",
        "add.go": 'package demo\n\nimport _ "example.org/missing/dep"\n\nfunc Add(a, b int) int { return a + b }\n',
      });
      const run = await w.run();
      expect(run.result.status).toBe("error");
      expect(run.result.log).toContain("no supported test layout: dependencies must be downloaded");
    }),
  );

  test("a module or workspace that requires a newer Go than the pinned toolchain is our limit, not a test failure", () =>
    withWorld(async (w) => {
      w.serve({ ...GO_PASS, "go.mod": "module example.com/demo\n\ngo 1.99\n" });
      const module = await w.run();
      expect(module.result.status).toBe("error");
      expect(module.result.log).toContain("go: go.mod requires go >= 1.99");
      w.serve({ ...GO_PASS, "go.work": "go 1.99\n\nuse .\n" });
      const workspace = await w.run();
      expect(workspace.result.status).toBe("error");
      expect(workspace.result.log).toContain("go: go.work requires go >= 1.99");
      for (const run of [module, workspace]) {
        expect(run.result.log).toContain("no supported test layout: go.mod or go.work requires a newer Go than the offline template's pinned toolchain");
      }
    }),
  );
});

describe("batch entry: node", () => {
  test("a node:test project is passed with project imports and at least one passing test", () =>
    withWorld(async (w) => {
      w.serve(NODE_PASS);
      const run = await w.run();
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toMatch(/^# pass 1$/m);
    }),
  );

  test("a detected test gets the usual umask, not the runner's private one", () =>
    withWorld(async (w) => {
      w.serve({ ...NODE_PASS, "test/add.js": 'require("node:test")("umask", () => console.log("umask=" + process.umask().toString(8)));\n' });
      const before = process.umask(0o077);
      const run = await w.run().finally(() => process.umask(before));
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("umask=22") });
    }),
  );

  test("a *.test.js file anywhere is discovered", () =>
    withWorld(async (w) => {
      const { "test/add.js": spec, ...rest } = NODE_PASS;
      w.serve({ ...rest, "lib/add.test.js": spec.replace("../lib.js", "../lib.js") });
      expect((await w.run()).result.status).toBe("passed");
    }),
  );

  test("a failing node:test is failed", () =>
    withWorld(async (w) => {
      w.serve({ ...NODE_PASS, "test/add.js": 'const test = require("node:test");\ntest("fails", () => { throw new Error("deliberate failure marker"); });\n' });
      const run = await w.run();
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("deliberate failure marker");
    }),
  );

  test("a project whose test file registers no test never counts as passed", () =>
    withWorld(async (w) => {
      w.serve({ ...NODE_PASS, "test/add.js": "// nothing to run\n" });
      const run = await w.run();
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("no passing tests");
    }),
  );

  test("passing tests titled like test file paths are counted (#104)", () =>
    withWorld(async (w) => {
      w.serve({
        ...NODE_PASS,
        "test/add.js": [
          'const test = require("node:test");',
          'const assert = require("node:assert");',
          'test("test/a.js", () => { assert.strictEqual(1, 1); });',
          'test("foo.test.js", () => { assert.strictEqual(1, 1); });',
          'test("test.js", () => { assert.strictEqual(1, 1); });',
          "",
        ].join("\n"),
      });
      const run = await w.run();
      expect(run.result.status, run.result.log).toBe("passed");
      expect(run.result.log).toMatch(/^# pass 3$/m);
    }),
  );

  test("a passing test titled like its own test file path is counted (#262)", () =>
    withWorld(async (w) => {
      w.serve({
        ...NODE_PASS,
        "test/add.js": 'const test = require("node:test");\ntest("test/add.js", () => {});\n',
      });
      const run = await w.run();
      expect(run.result.status, run.result.log).toBe("passed");
      expect(run.result.log).toMatch(/^# pass 1$/m);
    }),
  );

  test("a path-titled passing test counts while an empty test file is still discounted (#262)", () =>
    withWorld(async (w) => {
      w.serve({
        ...NODE_PASS,
        "test/add.js": 'const test = require("node:test");\ntest("test/add.js", () => {});\n',
        "test/empty.test.js": "// nothing to run\n",
      });
      const run = await w.run();
      expect(run.result.status, run.result.log).toBe("passed");
      expect(run.result.log).toMatch(/^# pass 2$/m);
    }),
  );
});

describe("batch entry: nested test/ detection keeps the repository command first (#383)", () => {
  const NESTED = {
    "package.json": '{"name":"demo","private":true}\n',
    "packages/a/test/x.js": 'const test = require("node:test");\ntest("nested-x", () => {});\n',
  };
  // No runtime root and no OPENCI_ROOTFS: the job stops right after choosing, and the error names the path it took.
  const templateChosen = "OPENCI_NODE_ROOT is not set, so node projects cannot run";
  const commandChosen = "OPENCI_ROOTFS is not set, so command mode cannot run";

  test("a nested test/ tree with no repository command runs the pinned node template", () =>
    withWorld(async (w) => {
      w.serve(NESTED);
      const run = await w.run(undefined, {}, { runtimes: false });
      expect(run.result.log).toContain(templateChosen);
    }),
  );

  test("a nested test/ tree with a package.json test script runs that script instead", () =>
    withWorld(async (w) => {
      w.serve({ ...NESTED, "package.json": '{"name":"demo","private":true,"scripts":{"test":"mocha"}}\n' });
      const run = await w.run(undefined, {}, { runtimes: false });
      expect(run.result.log).toContain(commandChosen);
    }),
  );

  test("a nested test/ tree with a repository workflow runs the workflow script instead", () =>
    withWorld(async (w) => {
      w.serve({
        ...NESTED,
        "package.json": '{"name":"demo","private":true,"devDependencies":{"mocha":"^10.8.2"}}\n',
        ".github/workflows/ci.yml": "on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node tools/run.js\n",
      });
      const run = await w.run(undefined, {}, { runtimes: false });
      expect(run.result.log).toContain(commandChosen);
    }),
  );

  test("a flat test/ tree with a package.json test script keeps the pinned template it had before", () =>
    withWorld(async (w) => {
      w.serve({
        "package.json": '{"name":"demo","private":true,"scripts":{"test":"mocha"}}\n',
        "test/a.js": 'const test = require("node:test");\ntest("a", () => {});\n',
      });
      const run = await w.run(undefined, {}, { runtimes: false });
      expect(run.result.log).toContain(templateChosen);
    }),
  );
});

describe("batch entry: the repository's workflow comes before a pinned template (#604)", () => {
  const templateChosen = (ecosystem: string) => `OPENCI_${ecosystem === "go" ? "GOROOT" : ecosystem.toUpperCase() + "_ROOT"} is not set, so ${ecosystem} projects cannot run`;
  const commandChosen = "OPENCI_ROOTFS is not set, so command mode cannot run";
  const ONLINE = { OPENCI_NETWORK: "direct" };
  const workflow = (run: string) => ({ ".github/workflows/ci.yml": `on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n` });
  const trees: [string, Record<string, string>][] = [
    ["python", { "tests/test_a.py": "import pytest\n" }],
    ["node", { "package.json": '{"name":"demo","private":true,"scripts":{"test":"vitest"}}\n', "test/a.js": 'import { test } from "vitest";\n' }],
    ["go", { "go.mod": "module example.com/demo\n\ngo 1.21\n", "x_test.go": "package demo\n" }],
  ];

  test.each(trees)("%s", (ecosystem, tree) =>
    withWorld(async (w) => {
      const log = async (files: Record<string, string>, env: Record<string, string>) => {
        w.serve(files);
        return (await w.run(undefined, env, { runtimes: false })).result.log;
      };
      expect(await log({ ...tree, ...workflow("make test") }, ONLINE)).toContain(commandChosen);
      // Offline, without a workflow, or with one that gives no script, the template runs as before.
      expect(await log({ ...tree, ...workflow("make test") }, {})).toContain(templateChosen(ecosystem));
      expect(await log(tree, ONLINE)).toContain(templateChosen(ecosystem));
      expect(await log({ ...tree, ...workflow("echo ${{ secrets.KEY }}") }, ONLINE)).toContain(templateChosen(ecosystem));
    }),
  );

  test("a job without a test command comes first only when the template cannot run the tests", () =>
    withWorld(async (w) => {
      const log = async (source: string) => {
        w.serve({ "tests/test_a.py": source, ...workflow("ruff check tests") });
        return (await w.run(undefined, ONLINE, { runtimes: false })).result.log;
      };
      expect(await log("import unittest\n")).toContain(templateChosen("python"));
      expect(await log("import pytest\n")).toContain(commandChosen);
    }),
  );
});

describe("batch entry: python", () => {
  test("child interpreters launched by tests can import the same src module", () =>
    withWorld(async (w) => {
      w.serve({
        "src/shimmod.py": "VALUE = 41\n",
        "src/test_child.py": `import subprocess, sys, unittest
class ChildTest(unittest.TestCase):
    def test_import(self):
        child = subprocess.run([sys.executable, "-c", "import shimmod; print(shimmod.VALUE)"], capture_output=True, text=True)
        self.assertEqual(child.returncode, 0, child.stderr)
        self.assertEqual(child.stdout.strip(), "41")
`,
      });
      const { result } = await w.run();
      expect(result.status, result.log).toBe("passed");
    }),
  );

  test("tests next to the module in src pass with src on the path after isolation", () =>
    withWorld(async (w) => {
      w.serve(PY_SRC_PASS);
      const run = await w.run();
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("Ran 2 tests");
    }),
  );

  test("tests in root tests/ import the project from the root", () =>
    withWorld(async (w) => {
      w.serve(PY_ROOT_PASS);
      expect((await w.run()).result.status).toBe("passed");
    }),
  );

  test("a failing unittest is failed", () =>
    withWorld(async (w) => {
      w.serve({ ...PY_ROOT_PASS, "tests/test_pkg.py": "import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.fail('deliberate failure marker')\n" });
      const run = await w.run();
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("deliberate failure marker");
    }),
  );

  test("a broken import is failed, not skipped", () =>
    withWorld(async (w) => {
      w.serve({ "src/test_a.py": "import unittest\nimport missing_module\n" });
      expect((await w.run()).result.status).toBe("failed");
    }),
  );

  test("zero tests and all-skipped tests never count as passed", () =>
    withWorld(async (w) => {
      w.serve({ "src/test_a.py": "VALUE = 1\n" });
      expect((await w.run()).result).toMatchObject({ status: "failed", log: expect.stringContaining("no passing tests") });
      w.serve({ "src/test_a.py": "import unittest\n\nclass T(unittest.TestCase):\n    @unittest.skip('later')\n    def test_x(self):\n        pass\n" });
      expect((await w.run()).result).toMatchObject({ status: "failed", log: expect.stringContaining("no passing tests") });
    }),
  );
});

describe("batch entry: isolation and limits", () => {
  const probe = (port: number): string =>
    [
      "import os, socket, unittest",
      "",
      "class Boundary(unittest.TestCase):",
      "    def test_no_credentials(self):",
      "        self.assertEqual([k for k in os.environ if k.startswith(('OPENCI', 'AWS', 'GITHUB'))], [])",
      "    def test_no_host_files(self):",
      "        self.assertEqual({'home', 'usr', 'etc', 'root', 'var'} & set(os.listdir('/')), set())",
      "    def test_no_network(self):",
      `        with self.assertRaises(OSError):`,
      `            socket.create_connection(('127.0.0.1', ${port}), timeout=3)`,
      "    def test_source_is_read_only(self):",
      "        with self.assertRaises(OSError):",
      "            open('/work/new.txt', 'w')",
      "",
    ].join("\n");

  test("the test process sees no credentials, host files or network and cannot write the source", () =>
    withWorld(async (w) => {
      w.serve({ "tests/test_boundary.py": probe(w.port) });
      const run = await w.run();
      expect(run.result.log).not.toContain("FAIL");
      expect(run.result.status).toBe("passed");
    }),
  );

  test("a test that outlives timeoutSec is failed and killed", () =>
    withWorld(async (w) => {
      w.serve({ "tests/test_slow.py": "import time, unittest\n\nclass T(unittest.TestCase):\n    def test_slow(self):\n        time.sleep(60)\n" });
      const run = await w.run([BATCH_REPO, SHA, "3"]);
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("timed out after 3s");
    }),
  );

  test("a policy-scan hit is recorded in the log but does not block the run", () =>
    withWorld(async (w) => {
      w.serve({ ...NODE_PASS, "miner.js": `const pool = '${["stratum", "+tcp://pool.example:3333"].join("")}';\n` });
      const run = await w.run();
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("policy scan findings (recorded, not blocking): mining:stratum-url in miner.js");
      expect(run.result.log).toContain("# pass");
    }),
  );

  test("policy-scan findings stay in the log when the sandbox fails to start after the scan", () =>
    withWorld(async (w) => {
      w.serve({ ...NODE_PASS, "miner.js": `const pool = '${["stratum", "+tcp://pool.example:3333"].join("")}';\n` });
      const fake = join(w.root, "bwrap");
      writeFileSync(fake, "#!/bin/sh\necho 'bwrap: Creating new namespace failed: Operation not permitted' >&2\nexit 1\n");
      chmodSync(fake, 0o755);
      const run = await w.run([BATCH_REPO, SHA, "60"], { OPENCI_BWRAP: fake });
      expect(run.result.status).toBe("error");
      expect(run.result.log).toContain("policy scan findings (recorded, not blocking): mining:stratum-url in miner.js");
    }),
  );

  test("command mode keeps policy-scan findings in the log when .openci.yml is rejected after the scan", () =>
    withWorld(async (w) => {
      w.serve({ ".openci.yml": "command: true\nservices: [db]\n", "miner.js": `const pool = '${["stratum", "+tcp://pool.example:3333"].join("")}';\n` });
      const run = await w.run();
      expect(run.result.status).toBe("error");
      expect(run.result.log).toContain("policy scan findings (recorded, not blocking): mining:stratum-url in miner.js");
      expect(run.result.log).toContain("unsupported keys: services");
    }),
  );
});

describe("batch entry: errors still emit one json line", () => {
  const bad: Array<[string, string[], string]> = [
    ["a missing argument", [BATCH_REPO, SHA], "usage"],
    ["an extra argument", [BATCH_REPO, SHA, "5", "x"], "usage"],
    ["a branch instead of a sha", [BATCH_REPO, "main", "5"], "40-character"],
    ["a traversal repository", ["example/..", SHA, "5"], "invalid repository"],
    ["a non-numeric timeout", [BATCH_REPO, SHA, "5s"], "timeoutSec"],
    ["a zero timeout", [BATCH_REPO, SHA, "0"], "timeoutSec"],
    ["a timeout above the cap", [BATCH_REPO, SHA, "601"], "timeoutSec"],
  ];
  for (const [name, args, message] of bad) {
    test(`rejects ${name}`, () =>
      withWorld(async (w) => {
        const run = await w.run(args);
        expect(run.code).toBe(0);
        expect(run.result.status).toBe("error");
        expect(run.result.log).toContain(message);
        expect(w.requests).toEqual([]);
      }),
    );
  }

  test("reports a missing archive, an unknown layout and an unset runtime root", () =>
    withWorld(async (w) => {
      expect((await w.run()).result).toMatchObject({ status: "error", log: expect.stringContaining("HTTP 404") });
      w.serve({ "README.md": "nothing to test\n" });
      const noLayout = (await w.run()).result;
      expect(noLayout).toMatchObject({ status: "error", log: expect.stringMatching(/^\[openci-runner\] no-tests: .*\.openci\.yml/) });
      expect(noLayout.log.trim()).toMatch(/^\[openci-runner\] .{1,200}$/);
      w.serve(PY_ROOT_PASS);
      expect((await w.run(undefined, { OPENCI_PYTHON_ROOT: "" })).result).toMatchObject({ status: "error", log: expect.stringContaining("OPENCI_PYTHON_ROOT") });
    }),
  );

  test("a repository whose workflows only publish ends with that reason, and no step of it runs", () =>
    withWorld(async (w) => {
      w.serve({ "README.md": "x\n", ".github/workflows/ci.yml": "on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo STEP-RAN && git push origin main\n" });
      expect((await w.run()).result).toEqual({ status: "error", log: `[openci-runner] ${ONLY_SENDING}\n` });
      const job = { file: ".github/workflows/ci.yml", job: "deploy", matrix: {}, event: { name: "push", action: "", headRef: "", baseRef: "" } };
      const given = await w.run(undefined, { OPENCI_JOB_B64: Buffer.from(JSON.stringify(job)).toString("base64") });
      expect(given.result).toEqual({ status: "error", log: `[openci-runner] ${ONLY_SENDING}\n` });
    }),
  );

  test("reports a broken configuration", () =>
    withWorld(async (w) => {
      const run = await w.run(undefined, { OPENCI_PYTHON_ROOT: "/nonexistent" });
      expect(run.result).toMatchObject({ status: "error", log: expect.stringContaining("OPENCI_PYTHON_ROOT") });
    }),
  );
});

describe("batch entry: job_b64", () => {
  const MAX_JOB_B64_CHARS = 32768;
  const b64 = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
  const event = { name: "push", action: "", headRef: "", baseRef: "" };
  const request = (over: Record<string, unknown> = {}) => ({
    file: ".github/workflows/ci.yml",
    job: "test",
    matrix: {},
    event,
    ...over,
  });
  const keyOf = (file: string, job: string, matrix: Record<string, unknown>): string =>
    createHash("sha256").update(serverRunJobKey(file, job, matrix), "utf8").digest("hex");
  const workflow = (jobs: string, on = "push"): Record<string, string> => ({
    ".github/workflows/ci.yml": `name: CI\non: ${on}\njobs:\n${jobs}\n`,
  });
  const JOB = `  test:
    name: Test \${{ matrix.node }}
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: ["18", "20"]
    steps:
      - run: echo "chosen-test-\${{ matrix.node }}"
  lint:
    name: Lint all
    runs-on: ubuntu-latest
    steps:
      - run: echo "lint-ran"
`;
  /** The scope fields of a run without left-out steps. */
  const NOTHING_LEFT_OUT = { leftOut: [], leftOutTotal: 0, notCode: null };
  const withCommandWorld = async <T>(fn: (w: BatchWorld, env: Record<string, string>) => Promise<T>): Promise<T> => {
    const w = new BatchWorld();
    try {
      return await fn(w, { OPENCI_ROOTFS: await debianRoot() });
    } finally {
      await w.close();
    }
  };

  test("runs the given job, not the job today's rules choose, and reports its name, tests and jobKey", () =>
    withCommandWorld(async (w, env) => {
      w.serve(workflow(JOB));
      const run = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ job: "lint" })) }, { runtimes: false });
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("lint-ran") });
      expect(run.result.log).not.toContain("chosen-test");
      expect(run.result.scope).toEqual({
        ran: "Lint all",
        jobs: 1,
        total: 1,
        more: false,
        notRun: [],
        tests: 0,
        ...NOTHING_LEFT_OUT,
        jobKey: keyOf(".github/workflows/ci.yml", "lint", {}),
      });
    }),
  );

  test("without a given job, a matrix combination that only publishes is passed over for the next one, and the report names the one that ran", () =>
    withCommandWorld(async (w, env) => {
      const publish = "echo PUBLISH-RAN && git push origin main";
      for (const order of [[publish, "echo tests-ran"], ["echo tests-ran", publish]]) {
        w.serve(workflow(`  ci:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        run: ${JSON.stringify(order)}\n    steps:\n      - run: \${{ matrix.run }}\n`));
        const { status, log, scope } = (await w.run(undefined, env, { runtimes: false })).result;
        expect([status, log.includes("\ntests-ran\n"), log.includes("\nPUBLISH-RAN\n")]).toEqual(["passed", true, false]);
        expect(scope).toEqual({ ran: "ci (echo tests-ran)", jobs: 1, total: 2, more: false, notRun: [`ci (${publish})`], tests: 0, ...NOTHING_LEFT_OUT });
      }
    }),
  );

  test("runs the exact matrix combination and checks it through what the job prints", () =>
    withCommandWorld(async (w, env) => {
      w.serve(workflow(JOB));
      const run = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ job: "test", matrix: { node: "20" } })) }, { runtimes: false });
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("chosen-test-20") });
      expect(run.result.log).not.toContain("chosen-test-18");
      expect(run.result.scope).toEqual({
        ran: "Test 20",
        jobs: 1,
        total: 1,
        more: false,
        notRun: [],
        tests: 0,
        ...NOTHING_LEFT_OUT,
        jobKey: keyOf(".github/workflows/ci.yml", "test", { node: "20" }),
      });
    }),
  );

  test("matrix key order does not matter but 1 and '1' differ", () =>
    withCommandWorld(async (w, env) => {
      const matrixJob = `  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os: [ubuntu-latest]
        n: ["1"]
    steps:
      - run: echo "matrix-\${{ matrix.os }}-\${{ matrix.n }}"
`;
      w.serve(workflow(matrixJob));
      const ok = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ matrix: { n: "1", os: "ubuntu-latest" } })) }, { runtimes: false });
      expect(ok.result).toMatchObject({ status: "passed", log: expect.stringContaining("matrix-ubuntu-latest-1") });
      expect(ok.result.scope).toMatchObject({ jobKey: keyOf(".github/workflows/ci.yml", "test", { n: "1", os: "ubuntu-latest" }) });
      const number = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ matrix: { n: 1, os: "ubuntu-latest" } })) }, { runtimes: false });
      expect(number.result.status).toBe("error");
      expect(number.result.log).toContain("is not a combination of job");
    }),
  );

  test("uses the input event in expressions and in the GitHub variables the job sees", () =>
    withCommandWorld(async (w, env) => {
      const eventJob = `  event:
    runs-on: ubuntu-latest
    steps:
      - run: echo "expr=\${{ github.event_name }}|\${{ github.head_ref }}|\${{ github.base_ref }}|\${{ github.event.action }}"
      - env:
          EV_NAME: \${{ github.event_name }}
          EV_HEAD: \${{ github.head_ref }}
          EV_BASE: \${{ github.base_ref }}
          EV_ACTION: \${{ github.event.action }}
        run: echo "env=$GITHUB_EVENT_NAME|$GITHUB_HEAD_REF|$GITHUB_BASE_REF|$EV_NAME|$EV_HEAD|$EV_BASE|$EV_ACTION"
`;
      w.serve(workflow(eventJob, "pull_request"));
      const pr = await w.run(
        undefined,
        { ...env, OPENCI_JOB_B64: b64(request({ job: "event", event: { name: "pull_request", action: "synchronize", headRef: "feature/x", baseRef: "main" } })) },
        { runtimes: false },
      );
      expect(pr.result.status, pr.result.log).toBe("passed");
      expect(pr.result.log).toContain("expr=pull_request|feature/x|main|synchronize");
      expect(pr.result.log).toContain("env=pull_request|feature/x|main|pull_request|feature/x|main|synchronize");
      const push = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ job: "event", event })) }, { runtimes: false });
      expect(push.result.status, push.result.log).toBe("passed");
      expect(push.result.log).toContain("expr=push|||");
      expect(push.result.log).toContain("env=push|||push|||");
    }),
  );

  // GitHub puts the value of an expression into the script as it is; whoever names the branch also writes the code that runs.
  test("a branch name in env stays text, and in a run step it is put into the script as on GitHub", () =>
    withCommandWorld(async (w, env) => {
      w.serve(workflow(`  branch:
    runs-on: ubuntu-latest
    steps:
      - env:
          HEAD: \${{ github.head_ref }}
        run: echo "env=$HEAD|$GITHUB_HEAD_REF"
      - run: echo "run=\${{ github.head_ref }}"
`, "pull_request"));
      const headRef = "x$(echo${IFS}ran)";
      const run = await w.run(
        undefined,
        { ...env, OPENCI_JOB_B64: b64(request({ job: "branch", event: { name: "pull_request", action: "opened", headRef, baseRef: "main" } })) },
        { runtimes: false },
      );
      expect(run.result.status, run.result.log).toBe("passed");
      expect(run.result.log).toContain(`env=${headRef}|${headRef}`);
      expect(run.result.log).toContain("run=xran");
    }),
  );

  test("runs the given job even when its own if is false, because the server already decided", () =>
    withCommandWorld(async (w, env) => {
      const guarded = `  guarded:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - run: echo "guarded-ran"
`;
      w.serve(workflow(guarded, "pull_request"));
      const run = await w.run(
        undefined,
        { ...env, OPENCI_JOB_B64: b64(request({ job: "guarded", event: { name: "pull_request", action: "opened", headRef: "feature/x", baseRef: "main" } })) },
        { runtimes: false },
      );
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("guarded-ran") });
    }),
  );

  test("ignores .openci.yml, layout detection and the offline Go template", () =>
    withCommandWorld(async (w, env) => {
      w.serve({
        ...workflow(JOB),
        ".openci.yml": "command: echo from-yml\n",
        "go.mod": "module example.com/demo\n\ngo 1.21\n",
        "x.go": "package demo\n",
      });
      const run = await w.run(undefined, { ...env, OPENCI_JOB_B64: b64(request({ job: "lint" })) }, { runtimes: false });
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("lint-ran") });
      expect(run.result.log).not.toContain("from-yml");
      expect(run.result.log).not.toContain("go test");
    }),
  );

  test("errors with which of file, job, combination or script was missing and never falls back", () =>
    withWorld(async (w) => {
      w.serve({
        ...workflow(`  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: ["18"]
    steps:
      - run: echo test-ran
  bad:
    runs-on: ubuntu-latest
    steps:
      - uses: some/unknown@v1
`),
        ".openci.yml": "command: echo from-yml\n",
        "go.mod": "module example.com/demo\n\ngo 1.21\n",
        "x.go": "package demo\n",
      });
      const missingFile = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ file: ".github/workflows/missing.yml" })) }, { runtimes: false });
      expect(missingFile.result).toMatchObject({ status: "error", log: expect.stringContaining('job_b64: workflow file ".github/workflows/missing.yml" is not in the commit') });
      const missingJob = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ job: "nope" })) }, { runtimes: false });
      expect(missingJob.result).toMatchObject({ status: "error", log: expect.stringContaining('job_b64: job "nope" is not in ".github/workflows/ci.yml"') });
      expect(missingJob.result.log).not.toContain("from-yml");
      const missingMatrix = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ matrix: { node: "16" } })) }, { runtimes: false });
      expect(missingMatrix.result).toMatchObject({ status: "error", log: expect.stringContaining('job_b64: matrix {"node":"16"} is not a combination of job "test" in ".github/workflows/ci.yml"') });
      const noScript = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ job: "bad" })) }, { runtimes: false });
      expect(noScript.result).toMatchObject({ status: "error", log: expect.stringContaining('job_b64: no script could be derived for job "bad" in ".github/workflows/ci.yml"') });
      expect([missingFile.result.status, missingJob.result.status, missingMatrix.result.status, noScript.result.status]).toEqual(["error", "error", "error", "error"]);
    }),
  );

  test("reports a matrix too large to expand with its own reason", () =>
    withWorld(async (w) => {
      const values = Array.from({ length: 257 }, (_, i) => `"${i}"`).join(", ");
      w.serve(workflow(`  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [${values}]
    steps:
      - run: echo test-ran
`));
      const run = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ matrix: { n: "0" } })) }, { runtimes: false });
      expect(run.result).toMatchObject({ status: "error", log: expect.stringContaining('job_b64: matrix for job "test" in ".github/workflows/ci.yml" is too large to expand') });
      expect(run.result.log).not.toContain("is not a combination");
    }),
  );

  test("ran and jobKey match listWorkflowJobs for include extras, an unquoted number and a name using github.head_ref", () =>
    withCommandWorld(async (w, env) => {
      const text = `name: CI
on: pull_request
jobs:
  build:
    name: Test \${{ github.head_ref }}
    runs-on: ubuntu-latest
    strategy:
      matrix:
        os: [ubuntu-latest]
        node: ["20"]
        python: [3.10]
        include:
          - os: ubuntu-latest
            extra: special
    steps:
      - run: echo build
`;
      w.serve({ ".github/workflows/ci.yml": text });
      const fake = join(w.root, "fake-bwrap");
      writeFileSync(fake, `#!/bin/bash
printf '{"child-pid": %s}\\n' "$$" >&3
IFS= read -r -n 1 _ || true
printf '{"exit-code": 0}\\n' >&3
`, { mode: 0o755 });
      const event = { name: "pull_request", action: "opened", headRef: "feature/x", baseRef: "main" };
      const entry = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text }], {
        sha: SHA,
        repository: BATCH_REPO,
        event: { action: "opened", headRef: "feature/x", baseRef: "main", changedFiles: [] },
        maxJobs: 20,
      }).find((item) => item.jobId === "build");
      expect(entry?.matrix).toEqual({ os: "ubuntu-latest", node: "20", python: 3.1, extra: "special" });
      const run = await w.run(undefined, { ...env, OPENCI_BWRAP: fake, OPENCI_JOB_B64: b64(request({ job: "build", matrix: entry?.matrix, event })) }, { runtimes: false });
      expect(run.result).toMatchObject({ status: "passed" });
      expect(run.result.scope).toMatchObject({ ran: entry?.name, jobKey: keyOf(".github/workflows/ci.yml", "build", entry?.matrix ?? {}) });
      expect(entry?.name).toBe("Test feature/x (ubuntu-latest, 20, 3.1)");
    }),
  );

  test("rejects both inputs, invalid or oversized job_b64, and keeps input text one line and short", () =>
    withWorld(async (w) => {
      w.serve(workflow(JOB));
      const both = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ job: "lint" })), OPENCI_COMMAND_B64: b64("echo from-caller") }, { runtimes: false });
      expect(both.result).toMatchObject({ status: "error", log: expect.stringContaining("job_b64 and command_b64 cannot both be set") });
      expect(w.requests).toEqual([]);
      for (const bad of ["not base64!", b64("{"), "A".repeat(MAX_JOB_B64_CHARS + 4)]) {
        const run = await w.run(undefined, { OPENCI_JOB_B64: bad }, { runtimes: false });
        expect(run.result.status).toBe("error");
        expect(run.result.log).toContain("job_b64");
      }
      expect(w.requests).toEqual([]);
      const noisy = "first\nsecond " + "x".repeat(300);
      const missing = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ job: noisy })) }, { runtimes: false });
      expect(missing.result.status).toBe("error");
      expect(missing.result.log.trim().split("\n")).toHaveLength(1);
      expect(Buffer.byteLength(missing.result.log)).toBeLessThanOrEqual(260);
      expect(missing.result.log).not.toContain("x".repeat(120));
      const fileNoisy = ".github/workflows/a\nb-" + "y".repeat(300) + ".yml";
      const missingFile = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ file: fileNoisy })) }, { runtimes: false });
      expect(missingFile.result.status).toBe("error");
      expect(missingFile.result.log.trim().split("\n")).toHaveLength(1);
      expect(Buffer.byteLength(missingFile.result.log)).toBeLessThanOrEqual(260);
    }),
  );

  test("the proxy token never appears in new job_b64 output", () =>
    withWorld(async (w) => {
      w.serve(workflow(JOB));
      const token = "tok-secret-abc-123";
      const run = await w.run(undefined, { OPENCI_JOB_B64: b64(request({ job: "nope" })), OPENCI_PROXY_TOKEN: token }, { runtimes: false });
      expect(run.result.status).toBe("error");
      expect(run.result.log).not.toContain(token);
      expect(run.stdout).not.toContain(token);
      expect(run.stderr).not.toContain(token);
    }),
  );

  test("without job_b64, or with it empty, the runner keeps today's command and scope unchanged", () =>
    withCommandWorld(async (w, env) => {
      w.serve(workflow(JOB));
      const absent = await w.run(undefined, env, { runtimes: false });
      const empty = await w.run(undefined, { ...env, OPENCI_JOB_B64: "" }, { runtimes: false });
      expect(absent.result).toMatchObject({ status: "passed", log: expect.stringContaining("chosen-test-18") });
      expect(empty.result).toEqual(absent.result);
      expect(absent.result.scope).toEqual({ ran: "Test 18", jobs: 1, total: 3, more: false, notRun: ["Test 20", "Lint all"], tests: 0, ...NOTHING_LEFT_OUT });
      expect(absent.result.scope).not.toHaveProperty("jobKey");
    }),
  );
});
