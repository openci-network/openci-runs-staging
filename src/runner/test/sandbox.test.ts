import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import type { Limits } from "../src/config.ts";
import { GO_TEST_ARGV } from "../src/project.ts";
import type { RootfsLayout } from "../src/rootfs.ts";
import { buildBwrapArgs, buildRootfsBwrapArgs, cpuLimitSeconds, runInSandbox, SandboxUnsupportedError, selfTest, type SandboxTimers } from "../src/sandbox.ts";
import { goToolchain } from "../src/toolchain.ts";
import { goRoot } from "./helpers/harness.ts";

const limits: Limits = {
  maxArchiveBytes: 1,
  maxUnpackedBytes: 1,
  maxFileBytes: 1,
  maxEntries: 1,
  maxTimeoutSec: 60,
  memoryBytes: 1024 * 1024 * 1024,
  maxProcs: 128,
  maxLogBytes: 4096,
  tmpBytes: 64 * 1024 * 1024,
  cpus: 2,
};

describe("buildBwrapArgs", () => {
  const args = buildBwrapArgs({ toolchain: goToolchain("/opt/toolchain/go", limits), limits }, "/var/jobs/job-1/src", GO_TEST_ARGV);
  const pairs = (flag: string): string[][] => args.flatMap((a, i) => (a === flag ? [[args[i + 1] ?? "", args[i + 2] ?? ""]] : []));

  test("unshares every namespace strictly and never shares the network", () => {
    for (const flag of ["--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-net", "--unshare-uts", "--unshare-cgroup", "--disable-userns", "--die-with-parent", "--new-session"]) {
      expect(args).toContain(flag);
    }
    for (const flag of ["--share-net", "--unshare-all", "--unshare-user-try", "--unshare-cgroup-try", "--bind", "--dev-bind"]) {
      expect(args).not.toContain(flag);
    }
  });

  test("mounts only the toolchain and the source read-only; everything else is tmpfs, proc or dev", () => {
    expect(pairs("--ro-bind")).toEqual([
      ["/opt/toolchain/go", "/opt/go"],
      ["/var/jobs/job-1/src", "/work"],
    ]);
    expect(pairs("--tmpfs").map((p) => p[0])).toEqual(["/tmp"]);
    expect(args[args.indexOf("--size") + 1]).toBe(String(limits.tmpBytes));
    const lastMount = Math.max(args.lastIndexOf("--tmpfs"), args.lastIndexOf("--proc"), args.lastIndexOf("--dev"), args.lastIndexOf("--ro-bind"));
    expect(pairs("--remount-ro")).toEqual([["/", "--chdir"]]);
    expect(args.indexOf("--remount-ro")).toBeGreaterThan(lastMount);
  });

  test("keeps the RAM-backed /tmp at 1 GiB even when the disk allowance for command mode is far larger", () => {
    const big = { ...limits, tmpBytes: 20 * 1024 * 1024 * 1024 };
    const wide = buildBwrapArgs({ toolchain: goToolchain("/opt/toolchain/go", big), limits: big }, "/var/jobs/job-1/src", GO_TEST_ARGV);
    expect(wide[wide.indexOf("--size") + 1]).toBe(String(1024 * 1024 * 1024));
  });

  test("starts from an empty environment and sets only toolchain variables", () => {
    const clear = args.indexOf("--clearenv");
    expect(clear).toBeGreaterThan(-1);
    const envNames = pairs("--setenv").map((p) => p[0] ?? "");
    expect(args.indexOf("--setenv")).toBeGreaterThan(clear);
    expect(envNames).toContain("GOPROXY");
    expect(pairs("--setenv").find((p) => p[0] === "GOPROXY")?.[1]).toBe("off");
    expect(pairs("--setenv").find((p) => p[0] === "HOME")?.[1]).toBe("/tmp/home");
    expect(pairs("--setenv").find((p) => p[0] === "GOTOOLCHAIN")?.[1]).toBe("local");
    expect(envNames.filter((n) => !/^(PATH|HOME|TMPDIR|GO[A-Z0-9]*|CGO_ENABLED)$/.test(n))).toEqual([]);
  });

  test("ends with the fixed go test invocation after the separator", () => {
    expect(args.slice(args.lastIndexOf("--") + 1)).toEqual(["/opt/go/bin/go", "test", "-count=1", "./..."]);
  });
});

describe("buildRootfsBwrapArgs", () => {
  const layout: RootfsLayout = {
    rootDir: "/var/jobs/job-1/root",
    helperDir: "/var/jobs/job-1/helpers",
    readOnlyMounts: [
      { hostPath: "/opt/bun/bin/bun", sandboxPath: "/opt/bun/bin/bun" },
      { hostPath: "/var/jobs/job-1/helpers", sandboxPath: "/opt/openci" },
      { hostPath: "/opt/toolchain/go", sandboxPath: "/opt/go" },
    ],
    proxySocket: "/var/jobs/job-1/proxy.sock",
    env: { PATH: "/opt/go/bin:/usr/bin", HOME: "/root", http_proxy: "http://127.0.0.1:3128" },
  };
  const command = ["/bin/bash", "/opt/openci/entry.sh", "make test"];
  const args = buildRootfsBwrapArgs("/var/jobs/job-1/src", command, layout);
  const pairs = (flag: string, from = args): string[][] => from.flatMap((a, i) => (a === flag ? [[from[i + 1] ?? "", from[i + 2] ?? ""]] : []));

  test("keeps every namespace strict, never shares the network, and maps the job to uid/gid 0 of its own user namespace", () => {
    for (const flag of ["--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-net", "--unshare-uts", "--unshare-cgroup", "--die-with-parent", "--new-session", "--clearenv"]) {
      expect(args).toContain(flag);
    }
    // Nested user namespaces are allowed in command mode only (the fixed-template test above still requires --disable-userns).
    for (const flag of ["--share-net", "--unshare-all", "--unshare-user-try", "--dev-bind", "--remount-ro", "--disable-userns"]) expect(args).not.toContain(flag);
    expect(args.slice(args.indexOf("--uid"), args.indexOf("--uid") + 4)).toEqual(["--uid", "0", "--gid", "0"]);
    expect(args.indexOf("--uid")).toBeGreaterThan(args.indexOf("--unshare-user"));
    expect(args.flatMap((a, i) => (a === "--cap-add" ? [args[i + 1]] : []))).toEqual(["CAP_SETFCAP"]);
  });

  test("binds the writable root first, then runtimes read-only, the source writable, and the relay socket", () => {
    expect(pairs("--bind")).toEqual([
      ["/var/jobs/job-1/root", "/"],
      ["/var/jobs/job-1/src", "/work"],
      ["/var/jobs/job-1/proxy.sock", "/run/openci-proxy.sock"],
    ]);
    expect(args.indexOf("--bind")).toBeLessThan(args.indexOf("--ro-bind"));
    expect(pairs("--ro-bind")).toEqual([["/opt/bun/bin/bun", "/opt/bun/bin/bun"], ["/var/jobs/job-1/helpers", "/opt/openci"], ["/opt/toolchain/go", "/opt/go"]]);
    // /tmp stays part of the writable root on disk: a RAM-backed /tmp would take memory from the build.
    expect(args).not.toContain("--tmpfs");
  });

  test("without a relay socket nothing is bound for the network", () => {
    const offline = buildRootfsBwrapArgs("/var/jobs/job-1/src", command, { ...layout, proxySocket: null });
    expect(pairs("--bind", offline).map((p) => p[1])).toEqual(["/", "/work"]);
  });

  test("passes only the layout's environment and ends with the command after the separator", () => {
    expect(Object.fromEntries(pairs("--setenv"))).toEqual(layout.env);
    expect(args.indexOf("--setenv")).toBeGreaterThan(args.indexOf("--clearenv"));
    expect(args.slice(args.lastIndexOf("--") + 1)).toEqual(command);
    expect(args[args.indexOf("--chdir") + 1]).toBe("/work");
  });
});

describe("runInSandbox setup outcomes", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const runFakeBwrap = async (bwrap: string) =>
    runInSandbox(
      { bwrapPath: bwrap, prlimitPath: "/usr/bin/prlimit", workDir: dir, limits, toolchain: goToolchain("/opt/toolchain/go", limits) },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: ["/bin/true"], timeoutSec: 5 },
    );

  test("an outer bwrap that refuses nested user namespaces before starting a child is a structured nested-userns outcome", async () => {
    const refused = join(dir, "bwrap-refused");
    writeFileSync(refused, "#!/bin/sh\necho 'bwrap: Creating new namespace failed: Operation not permitted' >&2\nexit 1\n");
    chmodSync(refused, 0o755);
    const result = await runFakeBwrap(refused);
    expect(result.outcome).toBe("nested-userns");
    expect(result.log).toContain("Creating new namespace failed");

    const other = join(dir, "bwrap-other");
    writeFileSync(other, "#!/bin/sh\necho 'bwrap: unexpected setup error' >&2\nexit 1\n");
    chmodSync(other, 0o755);
    expect((await runFakeBwrap(other)).outcome).toBe("setup-failed");
  });
});

describe("selfTest", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const config = (bwrapPath: string) => ({ bwrapPath, prlimitPath: "/usr/bin/prlimit", goRoot: goRoot(), workDir: dir, limits });

  test("passes with the real bubblewrap and toolchain", async () => {
    await selfTest(config("/usr/bin/bwrap"));
  });

  test("rejects a working Go binary with the standard library outside the sandbox", async () => {
    const split = join(dir, "split");
    mkdirSync(join(split, "bin"), { recursive: true });
    copyFileSync(join(goRoot(), "bin/go"), join(split, "bin/go"));
    symlinkSync(join(goRoot(), "src"), join(split, "src"));
    await expect(selfTest({ ...config("/usr/bin/bwrap"), goRoot: split })).rejects.toThrow(SandboxUnsupportedError);
  });

  test("fails closed when bubblewrap cannot set up the sandbox", async () => {
    const fake = join(dir, "bwrap");
    writeFileSync(fake, "#!/bin/sh\necho 'bwrap: Creating new namespace failed: Operation not permitted' >&2\nexit 1\n");
    chmodSync(fake, 0o755);
    await expect(selfTest(config(fake))).rejects.toThrow(SandboxUnsupportedError);
  });

  test("fails closed when the sandbox starts but the toolchain does not run", async () => {
    mkdirSync(join(dir, "emptygo", "bin"), { recursive: true });
    writeFileSync(join(dir, "emptygo", "bin", "go"), "");
    await expect(selfTest({ ...config("/usr/bin/bwrap"), goRoot: join(dir, "emptygo") })).rejects.toThrow(SandboxUnsupportedError);
  });
});

describe("runInSandbox setup abort", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-abort-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rootfs: RootfsLayout = { rootDir: "/tmp", helperDir: "/tmp", readOnlyMounts: [], proxySocket: null, env: {} };
  // Fake bwrap hands back its pid as child-pid and sleeps; fake prlimit announces itself, fails after 250 ms.
  const scripts = (prlimitFailure: string) => {
    const bwrapPath = join(dir, "fake-bwrap");
    const prlimitPath = join(dir, "fake-prlimit");
    const marker = join(dir, "prlimit-started");
    writeFileSync(bwrapPath, "#!/bin/bash\nprintf '{\"child-pid\": %d}\\n' \"$$\" >&3\nexec sleep 5\n");
    writeFileSync(prlimitPath, `#!/bin/bash\ntouch ${JSON.stringify(marker)}\nsleep 0.25\n${prlimitFailure}\n`);
    chmodSync(bwrapPath, 0o755);
    chmodSync(prlimitPath, 0o755);
    return { bwrapPath, prlimitPath, marker };
  };
  const run = (bwrapPath: string, prlimitPath: string, signal?: AbortSignal) =>
    runInSandbox(
      { bwrapPath, prlimitPath, workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: ["/bin/true"], timeoutSec: 30, signal, rootfs },
    );

  test("reports aborted when the worker aborts while prlimit is in flight (#247)", async () => {
    const { bwrapPath, prlimitPath, marker } = scripts("echo 'prlimit: No such process' >&2\nexit 1");
    const abort = new AbortController();
    const running = run(bwrapPath, prlimitPath, abort.signal);
    for (let i = 0; i < 400 && !existsSync(marker); i++) await Bun.sleep(5);
    expect(existsSync(marker)).toBe(true);
    abort.abort();
    const result = await running;
    expect(result.outcome).toBe("aborted");
    expect(result.exitCode).toBeNull();
    expect(result.log).not.toContain("prlimit failed");
  });

  test("keeps a prlimit failure that happens without an abort as setup-failed", async () => {
    const { bwrapPath, prlimitPath } = scripts("echo 'prlimit: Operation not permitted' >&2\nexit 1");
    const result = await run(bwrapPath, prlimitPath);
    expect(result.outcome).toBe("setup-failed");
    expect(result.exitCode).toBeNull();
    expect(result.log.split("\n")[0]).toContain("prlimit failed");
  });

  test("reports an already-aborted request as aborted without spawning when bwrap is missing (#264)", async () => {
    const abort = new AbortController();
    abort.abort();
    const statusFile = join(dir, "status.jsonl");
    const result = await runInSandbox(
      { bwrapPath: "/nonexistent/bwrap", prlimitPath: "/usr/bin/prlimit", workDir: dir, limits },
      { srcDir: dir, statusFile, argv: ["/bin/true"], timeoutSec: 30, signal: abort.signal, rootfs },
    );
    expect(result).toEqual({ outcome: "aborted", exitCode: null, log: "", childStarted: false });
    expect(existsSync(statusFile)).toBe(false);
  });

  test("does not open the status file for an already-aborted request with an existing bwrap (#264)", async () => {
    const bwrapPath = join(dir, "fake-bwrap");
    writeFileSync(bwrapPath, "#!/bin/bash\nexit 0\n");
    chmodSync(bwrapPath, 0o755);
    const abort = new AbortController();
    abort.abort();
    const statusFile = join(dir, "status.jsonl");
    const result = await runInSandbox(
      { bwrapPath, prlimitPath: "/usr/bin/prlimit", workDir: dir, limits },
      { srcDir: dir, statusFile, argv: ["/bin/true"], timeoutSec: 30, signal: abort.signal, rootfs },
    );
    expect(result).toEqual({ outcome: "aborted", exitCode: null, log: "", childStarted: false });
    // The status file is opened before the spawn, so its absence shows neither happened.
    expect(existsSync(statusFile)).toBe(false);
  });
});

describe("runInSandbox child start and timers", () => {
  let dir: string;
  let seq = 0;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-start-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rootfs: RootfsLayout = { rootDir: "/tmp", helperDir: "/tmp", readOnlyMounts: [], proxySocket: null, env: {} };
  const script = (body: string): string => {
    const path = join(dir, `bwrap-${++seq}`);
    writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return path;
  };
  const run = (bwrapPath: string, request: { timeoutSec?: number; deadline?: AbortSignal; signal?: AbortSignal; timers?: SandboxTimers } = {}) => {
    seq += 1;
    return runInSandbox(
      { bwrapPath, prlimitPath: "/bin/true", workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, `status-${seq}.jsonl`), argv: ["/bin/true"], timeoutSec: request.timeoutSec ?? 5, signal: request.signal, deadline: request.deadline, timers: request.timers, rootfs },
    );
  };
  const waitFor = async (path: string): Promise<void> => {
    for (let i = 0; i < 1000 && !existsSync(path); i++) await Bun.sleep(5);
    expect(existsSync(path)).toBe(true);
  };

  test("childStarted is observed by the runner, not from log text, and false before the command runs", async () => {
    const refused = script("echo 'bwrap: Creating new namespace failed: Operation not permitted' >&2\nexit 1");
    expect(await run(refused)).toMatchObject({ outcome: "nested-userns", childStarted: false });
    const failed = script("echo 'bwrap: unexpected setup error' >&2\nexit 1");
    expect(await run(failed)).toMatchObject({ outcome: "setup-failed", childStarted: false });
    const exited = script('printf \'{"child-pid": %s}\\n\' "$$" >&3\nIFS= read -r -n 1 _ || true\nprintf \'{"exit-code": 0}\\n\' >&3\nexit 0');
    expect(await run(exited)).toMatchObject({ outcome: "exited", exitCode: 0, childStarted: true });
  });

  test("a deadline abort before any child-pid is observed is a timeout with childStarted false", async () => {
    const marker = join(dir, "started-no-child");
    const bwrap = script(`: > ${JSON.stringify(marker)}\nexec sleep 30`);
    const deadline = new AbortController();
    const pending = run(bwrap, { deadline: deadline.signal });
    await waitFor(marker);
    deadline.abort();
    expect(await pending).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: false });
  });

  test("a deadline abort while prlimit still holds the command back is a timeout with childStarted false", async () => {
    const marker = join(dir, "prlimit-running");
    const ran = join(dir, "command-ran");
    const bwrap = script(`printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _ && : > ${JSON.stringify(ran)}\nexec sleep 30`);
    const prlimitPath = join(dir, "slow-prlimit");
    writeFileSync(prlimitPath, `#!/bin/bash\n: > ${JSON.stringify(marker)}\nsleep 0.3\n`, { mode: 0o755 });
    const deadline = new AbortController();
    const pending = runInSandbox(
      { bwrapPath: bwrap, prlimitPath, workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, "status-held.jsonl"), argv: ["/bin/true"], timeoutSec: 5, deadline: deadline.signal, rootfs },
    );
    await waitFor(marker);
    deadline.abort();
    expect(await pending).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: false });
    expect(existsSync(ran)).toBe(false);
  });

  test("a deadline abort after the command was released is a timeout with childStarted true", async () => {
    const marker = join(dir, "started-with-child");
    const bwrap = script(`printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\n: > ${JSON.stringify(marker)}\nexec sleep 30`);
    const deadline = new AbortController();
    const pending = run(bwrap, { deadline: deadline.signal });
    await waitFor(marker);
    deadline.abort();
    expect(await pending).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: true });
  });

  test("the sandbox's own wall timer is injectable and times out after the child started", async () => {
    const marker = join(dir, "started-own-timer");
    const bwrap = script(`printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\n: > ${JSON.stringify(marker)}\nexec sleep 30`);
    let fire: (() => void) | undefined;
    let scheduledMs: number | undefined;
    const timers: SandboxTimers = {
      setTimeout: (cb, ms) => {
        fire = cb;
        scheduledMs = ms;
        return 1;
      },
      clearTimeout: () => {
        fire = undefined;
      },
    };
    const pending = run(bwrap, { timeoutSec: 2, timers });
    await waitFor(marker);
    for (let i = 0; i < 1000 && fire === undefined; i++) await Bun.sleep(5);
    expect(fire).toBeDefined();
    fire!();
    expect(await pending).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: true });
    expect(scheduledMs).toBe(2000);
  });

  test("a request timeout shorter than the deadline still stops the command", async () => {
    const bwrap = script(`printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\nexec sleep 30`);
    const started = performance.now();
    const result = await run(bwrap, { timeoutSec: 1, deadline: AbortSignal.timeout(8000) });
    expect(result).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: true });
    expect(performance.now() - started).toBeLessThan(4000);
  });

  test("a late worker abort keeps the timeout already decided (#457)", async () => {
    const marker = join(dir, "started-late-abort");
    const bwrap = script(`printf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\n: > ${JSON.stringify(marker)}\nexec sleep 30`);
    let fire: (() => void) | undefined;
    const timers: SandboxTimers = {
      setTimeout: (cb) => {
        fire = cb;
        return 1;
      },
      clearTimeout: () => {
        fire = undefined;
      },
    };
    const abort = new AbortController();
    const pending = run(bwrap, { timeoutSec: 2, timers, signal: abort.signal });
    await waitFor(marker);
    for (let i = 0; i < 1000 && fire === undefined; i++) await Bun.sleep(5);
    fire!();
    abort.abort();
    expect(await pending).toMatchObject({ outcome: "timeout", exitCode: null, childStarted: true });
  });

  test("a block-fd/stdin write failure without an abort signal is setup-failed, not aborted (#458)", async () => {
    // Stdin is closed before child-pid is announced and the process stays alive, so the runner's write always fails on a closed pipe.
    const bwrap = script(`exec 0<&-\nprintf '{"child-pid": %s}\\n' "$$" >&3\nexec sleep 30`);
    const result = await run(bwrap);
    expect(result.outcome).toBe("setup-failed");
    expect(result.log).toContain("sandbox did not accept the start signal");
  });

  test("a stdin write failure after a timeout was decided keeps the timeout (#458)", async () => {
    const bwrap = script(`exec 0<&-\nprintf '{"child-pid": %s}\\n' "$$" >&3\nexec sleep 30`);
    const deadline = new AbortController();
    const timers: SandboxTimers = {
      setTimeout: () => {
        deadline.abort();
        return 1;
      },
      clearTimeout: () => {},
    };
    expect(await run(bwrap, { deadline: deadline.signal, timers })).toMatchObject({ outcome: "timeout", exitCode: null });
  });
});

describe("runInSandbox CPU limit", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-cpu-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The host uid may already own more processes than OPENCI_MAX_PROCS counts for a real deployment.
  const limits: Limits = { ...{ maxArchiveBytes: 1, maxUnpackedBytes: 1, maxFileBytes: 1, maxEntries: 1, maxTimeoutSec: 60, memoryBytes: 1024 * 1024 * 1024, maxLogBytes: 4096, tmpBytes: 64 * 1024 * 1024 }, maxProcs: 100000, cpus: 16 };
  const rootfs = (): RootfsLayout => ({ rootDir: dir, helperDir: dir, readOnlyMounts: [], proxySocket: null, env: {} });

  // Mirrors bubblewrap's status-fd/block-fd handshake, then runs the command without mounts (the test container cannot create namespaces).
  const fakeBwrap = (): string => {
    const path = join(dir, "fake-bwrap");
    writeFileSync(
      path,
      [
        "#!/bin/bash",
        `printf '{"child-pid": %d}\\n' "$$" >&3`,
        "IFS= read -r -n 1 _ || true",
        'args=("$@")',
        "idx=0",
        'for i in "${!args[@]}"; do',
        '  if [[ ${args[$i]} == "--" ]]; then idx=$((i+1)); break; fi',
        "done",
        'cmd=("${args[@]:$idx}")',
        "export HOME=/tmp",
        '"${cmd[@]}"',
        "code=$?",
        `printf '{"exit-code": %d}\\n' "$code" >&3`,
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return path;
  };

  test("allows one CPU-second per wall second on every parallel core plus slack", () => {
    expect(cpuLimitSeconds(5, 16)).toBe(90);
    expect(cpuLimitSeconds(5, 2)).toBe(20);
    expect(cpuLimitSeconds(30, 4)).toBe(130);
  });

  test("applies RLIMIT_CPU sized to the machine's parallel CPU allowance to every sandbox pid", async () => {
    const log = join(dir, "prlimit.log");
    const prlimit = join(dir, "fake-prlimit");
    writeFileSync(prlimit, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    const result = await runInSandbox(
      { bwrapPath: fakeBwrap(), prlimitPath: prlimit, workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: ["/bin/sh", "-c", "echo ok"], timeoutSec: 5, rootfs: rootfs() },
    );
    expect(result).toMatchObject({ outcome: "exited", exitCode: 0 });
    const expected = cpuLimitSeconds(5, Math.max(availableParallelism(), limits.cpus));
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toContain(`--cpu=${expected}`);
  });

  const writeBurn = (): string => {
    const burn = join(dir, "burn.mjs");
    writeFileSync(
      burn,
      [
        'import { Worker, isMainThread, workerData } from "node:worker_threads";',
        "if (!isMainThread) {",
        "  const end = Date.now() + workerData.ms;",
        "  let x = 0;",
        "  while (Date.now() < end) x = (x + Math.sqrt(x + 1)) % 1e9;",
        "} else {",
        "  const workers = Array.from({ length: Number(process.argv[2]) }, () => new Worker(new URL(import.meta.url), { workerData: { ms: Number(process.argv[3]) } }));",
        '  await Promise.all(workers.map((w) => new Promise((resolve) => w.on("exit", resolve))));',
        '  console.log("burn-complete");',
        "}",
        "",
      ].join("\n"),
    );
    return burn;
  };

  test("a multi-threaded CPU-bound job finishes before its wall-clock timeout instead of being killed by RLIMIT_CPU", async () => {
    const start = performance.now();
    const result = await runInSandbox(
      { bwrapPath: fakeBwrap(), prlimitPath: "/usr/bin/prlimit", workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: [process.execPath, writeBurn(), "16", "1500"], timeoutSec: 5, rootfs: rootfs() },
    );
    const elapsedMs = performance.now() - start;
    expect(result.outcome).toBe("exited");
    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("burn-complete");
    expect(elapsedMs).toBeLessThan(5000);
  });

  test("a job that runs past its wall-clock timeout is still killed at timeoutSec", async () => {
    const result = await runInSandbox(
      { bwrapPath: fakeBwrap(), prlimitPath: "/usr/bin/prlimit", workDir: dir, limits },
      { srcDir: dir, statusFile: join(dir, "status.jsonl"), argv: [process.execPath, writeBurn(), "4", "1800"], timeoutSec: 1, rootfs: rootfs() },
    );
    expect(result).toMatchObject({ outcome: "timeout", exitCode: null });
  });
});
