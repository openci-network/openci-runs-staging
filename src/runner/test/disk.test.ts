import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISK_FILLED, parseBatchArgs, runBatchJob } from "../src/batch-job.ts";
import { loadBatchConfig } from "../src/config.ts";
import { runInSandbox } from "../src/sandbox.ts";
import { BATCH_REPO, sourceArchive } from "./helpers/batch-world.ts";
import { SHA } from "./helpers/harness.ts";

const MB = 1024 ** 2;

describe("free disk on the runner", () => {
  let dir: string;
  let freeBytes: number;
  let statfs: { mockRestore(): void };
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "openci-disk-")));
    statfs = spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: freeBytes, bsize: 1 })) as unknown as typeof fs.statfsSync);
  });
  afterEach(() => {
    statfs.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs long enough for the 250 ms watchdog to see the disk (unless sleepSec is 0), prints the runner's own disk note, then exits. */
  const run = (exitCode: number, sleepSec = 1) => {
    const wait = sleepSec > 0 ? `sleep ${sleepSec}\n` : "";
    const bwrapPath = join(dir, "bwrap");
    fs.writeFileSync(bwrapPath, `#!/bin/bash\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _ || true\necho '[openci-runner] ${DISK_FILLED}'\n${wait}printf '{"exit-code": ${exitCode}}\\n' >&3\nexit ${exitCode}\n`, { mode: 0o755 });
    const limits = { maxArchiveBytes: 1, maxUnpackedBytes: 1, maxFileBytes: 1, maxEntries: 1, maxTimeoutSec: 60, memoryBytes: 1024 * MB, maxProcs: 128, maxLogBytes: 4096, tmpBytes: 64 * MB, cpus: 2 };
    return runInSandbox(
      { bwrapPath, prlimitPath: "/bin/true", workDir: dir, limits, toolchain: { mounts: [], env: {} } as never },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: ["/bin/true"], timeoutSec: 20 },
    );
  };

  test("a command that fails after the disk ran out ends as a disk outcome", async () => {
    freeBytes = 100 * MB;
    expect(await run(1)).toMatchObject({ outcome: "disk", exitCode: 1 });
  }, 30_000);

  test("a command that fills the disk and fails before the first watchdog tick ends as a disk outcome", async () => {
    freeBytes = 100 * MB;
    expect(await run(1, 0)).toMatchObject({ outcome: "disk", exitCode: 1 });
  }, 30_000);

  test("a fast failed command with plenty of disk left stays an ordinary failure", async () => {
    freeBytes = 1024 * MB;
    expect(await run(1, 0)).toMatchObject({ outcome: "exited", exitCode: 1 });
  }, 30_000);

  test("a command that only prints the disk note stays an ordinary failure", async () => {
    freeBytes = 1024 * MB;
    expect(await run(1)).toMatchObject({ outcome: "exited", exitCode: 1 });
  }, 30_000);

  test("a command that succeeds on a nearly full disk still passes", async () => {
    freeBytes = 100 * MB;
    expect(await run(0)).toMatchObject({ outcome: "exited", exitCode: 0 });
  }, 30_000);

  test("a job that needs more disk than the runner has ends before its command starts", async () => {
    freeBytes = 1024 * MB;
    const started = join(dir, "started");
    const bwrap = join(dir, "bwrap");
    fs.writeFileSync(bwrap, `#!/bin/bash\ntouch '${started}'\nexit 1\n`, { mode: 0o755 });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive({ ".openci.yml": 'command: "true"\n' })) });
    try {
      const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(dir, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true" });
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600));
      expect(result).toEqual({ status: "error", log: "[openci-runner] not enough free disk on this OpenCI runner (the job needs about 3 GB, this one has 1.0 GB)\n" });
      expect(fs.existsSync(started)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("a fast disk failure in command mode is an error with the disk note the bigger-runner retry looks for", async () => {
    const marker = join(dir, "filled");
    statfs.mockRestore();
    statfs = spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: fs.existsSync(marker) ? 100 * MB : 3 * 1024 * MB, bsize: 1 })) as unknown as typeof fs.statfsSync);
    const bwrap = join(dir, "bwrap");
    fs.writeFileSync(bwrap, `#!/bin/bash\ntouch '${marker}'\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _ || true\necho 'ENOSPC: no space left on device'\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\n`, { mode: 0o755 });
    const rootfs = join(dir, "rootfs");
    fs.mkdirSync(join(rootfs, "bin"), { recursive: true });
    fs.mkdirSync(join(rootfs, "tmp"), { recursive: true });
    fs.writeFileSync(join(rootfs, "bin", "bash"), "#!/bin/bash\n", { mode: 0o755 });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive({ ".openci.yml": 'command: "true"\n' })) });
    try {
      const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(dir, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true", OPENCI_ROOTFS: rootfs });
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600));
      expect(result.status).toBe("error");
      expect(result.log).toContain(DISK_FILLED);
    } finally {
      await server.stop(true);
    }
  });

  test("an offline Go run that has to start over with internet is checked for disk before the second run", async () => {
    freeBytes = 1024 * MB;
    const calls = join(dir, "calls");
    const bwrap = join(dir, "bwrap");
    fs.writeFileSync(bwrap, `#!/bin/bash\nif [[ " $* " == *" list "* ]]; then\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _ || true\nprintf 'ERR:"example.com/dep@v1.0.0: module lookup disabled by GOPROXY=off"\\n'\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\nfi\necho run >>'${calls}'\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _ || true\necho '# example.com/demo'\necho 'add.go:2:8: module lookup disabled by GOPROXY=off'\nprintf 'FAIL\\texample.com/demo [setup failed]\\nFAIL\\n'\nprintf '{"exit-code": 1}\\n' >&3\nexit 1\n`, { mode: 0o755 });
    const goRoot = join(dir, "go");
    fs.mkdirSync(join(goRoot, "bin"), { recursive: true });
    fs.writeFileSync(join(goRoot, "bin/go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const source = sourceArchive({ "go.mod": "module example.com/demo\n\ngo 1.21\n", "a_test.go": "package demo\n" });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(source) });
    try {
      const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(dir, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true", OPENCI_GOROOT: goRoot, OPENCI_NETWORK: "direct" });
      const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600));
      expect(result).toEqual({ status: "error", log: "[openci-runner] not enough free disk on this OpenCI runner (the job needs about 3 GB, this one has 1.0 GB)\n" });
      expect(fs.readFileSync(calls, "utf8")).toBe("run\n");
    } finally {
      await server.stop(true);
    }
  });
});
