import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { LogCapture } from "./logcapture.ts";
import { descendants, residentBytes, sigkill } from "./procfs.ts";
import { PROXY_SOCKET_PATH, type RootfsLayout } from "./rootfs.ts";
import { ELF_LOADER_PATH, goToolchain, SANDBOX_GO_ROOT, type Toolchain } from "./toolchain.ts";

export class SandboxUnsupportedError extends Error {}

export const SANDBOX_SRC = "/work";

export type SandboxOutcome = "exited" | "timeout" | "memory" | "disk" | "nested-userns" | "output" | "aborted" | "setup-failed";
type StopReason = "timeout" | "memory" | "output" | "aborted" | "setup-failed";

export interface SandboxResult {
  outcome: SandboxOutcome;
  exitCode: number | null;
  log: string;
  /** True only when the runner released the command (after rlimits, through --block-fd) or saw its exit code; never inferred from log text. */
  childStarted?: boolean;
}

/** Injectable timers for the sandbox's own wall-clock timeout, so tests can decide which timer fires without sleeping. */
export interface SandboxTimers {
  setTimeout: (cb: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface SandboxRequest {
  srcDir: string;
  statusFile: string;
  argv: readonly string[];
  timeoutSec: number;
  signal?: AbortSignal;
  /** Whole-job deadline shared with the caller (covers setup and execution); whichever of it and `timeoutSec` ends first stops the command. */
  deadline?: AbortSignal;
  /** Command mode: a Debian root with a writable source tree instead of the single pinned runtime. */
  rootfs?: RootfsLayout;
  /** Defaults to global setTimeout/clearTimeout. */
  timers?: SandboxTimers;
}

const DEFAULT_TIMERS: SandboxTimers = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type SandboxConfig = Pick<Config, "bwrapPath" | "prlimitPath" | "workDir" | "limits"> & { toolchain?: Toolchain };
type PinnedSandboxConfig = SandboxConfig & { toolchain: Toolchain };

const SETUP_TIMEOUT_MS = 10_000;
/** The outer bwrap failed before starting any child, so this stderr is bwrap's own output, not job output. */
const NESTED_USERNS_REFUSED = /bwrap: Creating new namespace failed|unshare failed: Operation not permitted|write failed \/proc\/self\/uid_map/;
const WATCHDOG_INTERVAL_MS = 250;
/** A failed command that left less free disk than this ran out of it: installers and compilers write in chunks and delete them on ENOSPC. */
const DISK_EXHAUSTED_BYTES = 256 * 1024 * 1024;
const CPU_LIMIT_SLACK_SEC = 10;
const OUTPUT_KILL_FACTOR = 32;
const NOFILE_LIMIT = 1024;
const ROOTFS_NOFILE_LIMIT = 65536;

const baseArgs = (env: Readonly<Record<string, string>>, rootIdentity: boolean): string[] => [
  "--json-status-fd", "3",
  "--block-fd", "0",
  "--unshare-user",
  "--unshare-ipc",
  "--unshare-pid",
  "--unshare-net",
  "--unshare-uts",
  "--unshare-cgroup",
  // CAP_SETFCAP, inside the job's own user namespace only: the kernel wants it before a nested namespace may map uid 0.
  ...(rootIdentity ? ["--uid", "0", "--gid", "0", "--cap-add", "CAP_SETFCAP"] : []),
  // Command mode (the Debian root) may nest user namespaces, as GitHub-hosted runners allow, so a repository's own
  // bubblewrap or unshare tests work; the outer namespaces, the network and the limits are unchanged. Fixed templates never need it.
  ...(rootIdentity ? [] : ["--disable-userns"]),
  "--die-with-parent",
  "--new-session",
  "--hostname", "openci",
  "--clearenv",
  ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]),
];

/**
 * Command mode: the job is uid 0 of its own single-id user namespace (CAP_SETFCAP only; run.sh never starts it as host root; the start
 * script adds an inner layer with the capabilities a repository's own sandbox needs, see NESTED_LAYER)
 * inside a writable copy of the Debian root (its /tmp included), so package managers can install and nothing is held in RAM. The network namespace stays empty;
 * the only way out is the relay's unix socket.
 */
export function buildRootfsBwrapArgs(srcDir: string, argv: readonly string[], rootfs: RootfsLayout): string[] {
  return [
    ...baseArgs(rootfs.env, true),
    "--bind", rootfs.rootDir, "/",
    ...rootfs.readOnlyMounts.flatMap((m) => ["--ro-bind", m.hostPath, m.sandboxPath]),
    "--bind", srcDir, SANDBOX_SRC,
    ...(rootfs.proxySocket ? ["--bind", rootfs.proxySocket, PROXY_SOCKET_PATH] : []),
    "--proc", "/proc",
    "--dev", "/dev",
    "--chdir", SANDBOX_SRC,
    "--",
    ...argv,
  ];
}

/** The pinned templates keep their old RAM-backed /tmp size; OPENCI_TMP_MB now also sizes command-mode disk space and may be far larger. */
const PINNED_TMPFS_BYTES = 1024 * 1024 * 1024;

export function buildBwrapArgs(cfg: Pick<PinnedSandboxConfig, "toolchain" | "limits">, srcDir: string, argv: readonly string[]): string[] {
  const { toolchain } = cfg;
  const env: Record<string, string> = { HOME: "/tmp/home", TMPDIR: "/tmp", ...toolchain.env };
  return [
    ...baseArgs(env, false),
    "--ro-bind", toolchain.hostRoot, toolchain.mountPoint,
    ...(toolchain.elfLoader ? ["--ro-bind", toolchain.elfLoader, ELF_LOADER_PATH] : []),
    "--ro-bind", srcDir, SANDBOX_SRC,
    "--size", String(Math.min(cfg.limits.tmpBytes, PINNED_TMPFS_BYTES)), "--tmpfs", "/tmp",
    "--dir", "/tmp/home",
    "--proc", "/proc",
    "--dev", "/dev",
    "--remount-ro", "/",
    "--chdir", SANDBOX_SRC,
    "--",
    ...argv,
  ];
}

/**
 * RLIMIT_CPU counts CPU seconds summed across every thread of a process, while the sandbox timeout is wall-clock:
 * a job can burn one CPU-second per wall second on each core it runs on. Sizing the kernel backstop at timeoutSec + 10
 * killed multi-core jobs long before their wall timeout, so scale it by CPU parallelism (the machine's cores, or
 * OPENCI_CPUS when the operator configured more; OPENCI_CPUS itself only sets GOMAXPROCS) plus a fixed slack.
 * The limit then cannot fire before the wall-clock kill.
 */
export function cpuLimitSeconds(timeoutSec: number, parallelism: number): number {
  return timeoutSec * Math.max(1, Math.floor(parallelism)) + CPU_LIMIT_SLACK_SEC;
}

/** Command mode drops the address-space cap: builds and runtimes reserve far more address space than they use, and the RSS watchdog still bounds real memory. */
async function applyRlimits(cfg: SandboxConfig, pids: readonly number[], timeoutSec: number, commandMode: boolean): Promise<string | null> {
  const { limits } = cfg;
  const cpuLimitSec = cpuLimitSeconds(timeoutSec, Math.max(availableParallelism(), limits.cpus));
  for (const pid of pids) {
    const proc = Bun.spawn(
      [
        cfg.prlimitPath,
        `--pid=${pid}`,
        `--cpu=${cpuLimitSec}`,
        ...(commandMode ? [] : [`--as=${limits.memoryBytes * 2}`]),
        `--nproc=${limits.maxProcs}`,
        `--nofile=${commandMode ? ROOTFS_NOFILE_LIMIT : NOFILE_LIMIT}`,
        `--fsize=${limits.tmpBytes}`,
        "--core=0",
      ],
      { env: {}, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
    );
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) return `prlimit failed for pid ${pid}: ${err.trim()}`;
  }
  return null;
}

function readStatus(statusFile: string): { childPid: number | null; exitCode: number | null } {
  let childPid: number | null = null;
  let exitCode: number | null = null;
  for (const line of readFileSync(statusFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const doc = JSON.parse(line) as Record<string, unknown>;
      if (typeof doc["child-pid"] === "number") childPid = doc["child-pid"];
      if (typeof doc["exit-code"] === "number") exitCode = doc["exit-code"];
    } catch {
      continue;
    }
  }
  return { childPid, exitCode };
}

export function freeDiskBytes(path: string): number {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

function requireToolchain(cfg: SandboxConfig): Toolchain {
  if (!cfg.toolchain) throw new SandboxUnsupportedError("pinned-runtime mode needs a toolchain");
  return cfg.toolchain;
}

export async function runInSandbox(cfg: SandboxConfig, req: SandboxRequest): Promise<SandboxResult> {
  if (req.deadline?.aborted) return { outcome: "timeout", exitCode: null, log: "", childStarted: false };
  const capture = new LogCapture(cfg.limits.maxLogBytes);
  const killAt = cfg.limits.maxLogBytes * OUTPUT_KILL_FACTOR;
  const timers = req.timers ?? DEFAULT_TIMERS;
  const aborted = (log: string, childStarted: boolean): SandboxResult => ({ outcome: "aborted", exitCode: null, log, childStarted });
  // A request that arrives already aborted must not open the status file or spawn bwrap (#264).
  if (req.signal?.aborted) return aborted("", false);
  const statusFd = openSync(req.statusFile, "w");
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  // run.sh keeps a private umask for its own files; the job inherits the usual one. The status file above stays private.
  const umask = process.umask(0o022);
  try {
    const args = req.rootfs ? buildRootfsBwrapArgs(req.srcDir, req.argv, req.rootfs) : buildBwrapArgs({ ...cfg, toolchain: requireToolchain(cfg) }, req.srcDir, req.argv);
    proc = Bun.spawn([cfg.bwrapPath, ...args], {
      env: {},
      stdio: ["pipe", "pipe", "pipe", statusFd],
    }) as Bun.Subprocess<"pipe", "pipe", "pipe">;
  } finally {
    process.umask(umask);
    closeSync(statusFd);
  }

  let stopReason: StopReason | null = null;
  let childPid: number | null = null;
  let abortRequested = false;
  let lowestFreeDisk = Infinity;
  let released = false;
  const stop = (reason: StopReason): void => {
    if (stopReason) return;
    stopReason = reason;
    // A descendant that outlives bwrap keeps the output pipes open; kill the whole tree so the stop is prompt.
    for (const pid of new Set([proc.pid, ...descendants(proc.pid), ...(childPid ? [childPid] : [])])) sigkill(pid);
  };
  const onAbort = (): void => {
    abortRequested = true;
    stop("aborted");
  };
  req.signal?.addEventListener("abort", onAbort, { once: true });
  if (req.signal?.aborted) onAbort();
  const onDeadline = (): void => stop("timeout");
  req.deadline?.addEventListener("abort", onDeadline, { once: true });
  if (req.deadline?.aborted) onDeadline();

  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    for await (const chunk of stream) {
      capture.push(chunk);
      if (capture.total > killAt) stop("output");
    }
  };
  const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const exited = (): boolean => proc.exitCode !== null || proc.signalCode !== null;

  let setupError: string | null = null;
  const setupDeadline = Date.now() + SETUP_TIMEOUT_MS;
  while (!stopReason && !exited()) {
    childPid = readStatus(req.statusFile).childPid;
    if (childPid) break;
    if (Date.now() > setupDeadline) {
      setupError = "sandbox did not start in time";
      break;
    }
    await Bun.sleep(10);
  }

  let timer: unknown;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  if (childPid && !stopReason && !setupError) {
    const rlimitError = await applyRlimits(cfg, [...new Set([proc.pid, childPid, ...descendants(proc.pid)])], req.timeoutSec, req.rootfs !== undefined);
    // If the deadline/abort already killed the sandbox while prlimit was running, its failure on the dead pid is a consequence of that stop, not a setup failure.
    if (rlimitError && !stopReason) setupError = rlimitError;
  }
  if (setupError) {
    stop("setup-failed");
  } else if (childPid && !stopReason) {
    timer = timers.setTimeout(() => stop("timeout"), req.timeoutSec * 1000);
    watchdog = setInterval(() => {
      const total = [proc.pid, ...descendants(proc.pid)].reduce((sum, pid) => sum + residentBytes(pid), 0);
      if (total > cfg.limits.memoryBytes) stop("memory");
      lowestFreeDisk = Math.min(lowestFreeDisk, freeDiskBytes(cfg.workDir));
    }, WATCHDOG_INTERVAL_MS);
    try {
      proc.stdin.write("go");
      released = true;
      await proc.stdin.end();
    } catch (e) {
      // A closed block-fd/stdin pipe is the sandbox failing its start handshake, not the worker aborting the job (#458).
      // A stop that already killed the sandbox breaks the same pipe; that stop stays the outcome.
      if (!stopReason) setupError = `sandbox did not accept the start signal: ${e instanceof Error ? e.message : String(e)}`;
      stop("setup-failed");
    }
  }

  await proc.exited;
  await pumps;
  if (timer !== undefined) timers.clearTimeout(timer);
  clearInterval(watchdog);
  req.signal?.removeEventListener("abort", onAbort);
  req.deadline?.removeEventListener("abort", onDeadline);
  // The watchdog samples free disk every 250 ms; a command that fills the disk and exits before its
  // first tick must still be classified by the disk it left behind, with the same workDir and
  // threshold as the watchdog (#443). A failed command with plenty of disk left stays an ordinary
  // failure, and a successful command still passes even on a nearly full disk.
  lowestFreeDisk = Math.min(lowestFreeDisk, freeDiskBytes(cfg.workDir));

  const log = capture.text();
  const { childPid: finalChildPid, exitCode } = readStatus(req.statusFile);
  const childStarted = released || exitCode !== null;
  // An abort during setup kills the child pids, so an in-flight prlimit fails for the dead pid (#247).
  // The abort is the real cause: report it as aborted rather than masking it as setup-failed.
  // A late abort must not overwrite an already-decided timeout/memory/output/setup-failed outcome (#457).
  if (abortRequested && stopReason === "aborted") return aborted(log, childStarted);
  if (setupError) return { outcome: "setup-failed", exitCode: null, log: `${setupError}\n${log}`, childStarted };
  if (stopReason) return { outcome: stopReason, exitCode: null, log, childStarted };
  if (exitCode === null) {
    if (finalChildPid === null && NESTED_USERNS_REFUSED.test(log)) return { outcome: "nested-userns", exitCode: proc.exitCode, log, childStarted };
    return { outcome: "setup-failed", exitCode: proc.exitCode, log, childStarted };
  }
  if (exitCode !== 0 && lowestFreeDisk < DISK_EXHAUSTED_BYTES) return { outcome: "disk", exitCode, log, childStarted };
  return { outcome: "exited", exitCode, log, childStarted };
}

export async function selfTest(cfg: Omit<SandboxConfig, "toolchain"> & Pick<Config, "goRoot">): Promise<void> {
  const dir = mkdtempSync(join(cfg.workDir, "selftest-"));
  try {
    mkdirSync(join(dir, "src"));
    const result = await runInSandbox({ ...cfg, toolchain: goToolchain(cfg.goRoot, cfg.limits) }, {
      srcDir: join(dir, "src"),
      statusFile: join(dir, "status.jsonl"),
      // Debian packages can put src outside GOROOT. Checking the binary
      // alone incorrectly reports a healthy worker when std is invisible.
      argv: [`${SANDBOX_GO_ROOT}/bin/go`, "list", "fmt", "testing"],
      timeoutSec: 30,
    });
    if (result.outcome !== "exited" || result.exitCode !== 0 || result.log.trim() !== "fmt\ntesting") {
      throw new SandboxUnsupportedError(`sandbox self-test failed (${result.outcome}, exit ${result.exitCode}): ${result.log.trim()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
