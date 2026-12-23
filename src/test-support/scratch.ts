import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Per-run test scratch and the shared cache for large rebuilt content.
 *
 * `bun test` never emits `process.on("exit")` on a normal finish, so cleanup hangs off a preload's
 * global `afterAll` (see test-support/preload.ts) and on signal handlers for SIGINT/SIGTERM/SIGHUP.
 * Every temporary directory the tests create through `os.tmpdir()` lands under one run root, which is
 * removed as a whole; a concurrent run uses a different root and is never touched.
 */

// Read before the run root replaces TMPDIR: the run root and the shared cache live in the caller's temporary directory.
const ORIGINAL_TMPDIR = tmpdir();
const UID = process.getuid?.() ?? 0;
const RUN_PREFIX = "openci-test-run-";
// Per user so a shared temporary directory cannot collide with another account's cache or lock.
const SHARED_NAME = `openci-test-shared-${UID}`;
const SHARED_LOCK_NAME = `openci-test-shared-${UID}.lock`;

let runRoot: string | null = null;

/** The temporary directory this process was started with, untouched by the run root override. */
export function originalTmpdir(): string {
  return ORIGINAL_TMPDIR;
}

/**
 * The one temporary directory of this test process. It is created on first use and becomes
 * `process.env.TMPDIR`, so helpers, tests and child processes that inherit the environment write
 * below it and are removed together.
 */
export function runScratchRoot(): string {
  const root = (runRoot ??= mkdtempSync(join(ORIGINAL_TMPDIR, RUN_PREFIX)));
  process.env.TMPDIR = root;
  return root;
}

/** A fresh directory below the run root, named `<prefix><random>`. */
export function scratchDir(prefix: string): string {
  return mkdtempSync(join(runScratchRoot(), prefix));
}

/** Removes a tree even when it holds read-only files or directories, without following symlinks. */
export function removeTree(target: string): void {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(target);
  } catch {
    return;
  }
  if (!info.isDirectory()) {
    try {
      unlinkSync(target);
    } catch {
      try {
        chmodSync(target, 0o600);
        unlinkSync(target);
      } catch {}
    }
    return;
  }
  try {
    chmodSync(target, 0o700);
  } catch {}
  let names: string[] = [];
  try {
    names = readdirSync(target);
  } catch {}
  for (const name of names) removeTree(join(target, name));
  try {
    rmdirSync(target);
  } catch {
    try {
      chmodSync(target, 0o700);
      rmdirSync(target);
    } catch {}
  }
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

/** Linux process start time (field 22 of /proc/<pid>/stat); distinguishes a reused pid from the original owner. */
function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return null;
    const fields = stat.slice(end + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

const SELF_ID = `${process.pid}-${processStartTime(process.pid) ?? "0"}`;

function identityAlive(identity: string): boolean {
  const match = /^(\d+)-(\d+)$/.exec(identity);
  if (!match) return false;
  if (identity === SELF_ID) return true;
  const pid = Number(match[1]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as { code?: string }).code === "ESRCH") return false;
  }
  const started = processStartTime(pid);
  return started === null || started === match[2];
}

function readOwner(lockDir: string): string | null {
  try {
    const owner = readFileSync(join(lockDir, "owner"), "utf8").trim();
    return owner.length > 0 ? owner : null;
  } catch {
    return null;
  }
}

function acquireLock(lockDir: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      chmodSync(lockDir, 0o700);
      writeFileSync(join(lockDir, "owner"), SELF_ID);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    const owner = readOwner(lockDir);
    if (owner !== null && !identityAlive(owner)) {
      removeTree(lockDir);
      continue;
    }
    if (owner === null) {
      // The holder writes its owner file right after mkdir; a lock without one for a couple of seconds is a crash leftover.
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 2000) {
          removeTree(lockDir);
          continue;
        }
      } catch {
        continue;
      }
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for test scratch lock ${lockDir}`);
    sleepSync(10);
  }
}

function releaseLock(lockDir: string): void {
  if (readOwner(lockDir) === SELF_ID) removeTree(lockDir);
}

const SHARED_HOME = join(ORIGINAL_TMPDIR, SHARED_NAME);
const SHARED_LOCK = join(ORIGINAL_TMPDIR, SHARED_LOCK_NAME);

let leaseHeld = false;

function withSharedLock<T>(fn: () => T): T {
  acquireLock(SHARED_LOCK, 60_000);
  try {
    return fn();
  } finally {
    releaseLock(SHARED_LOCK);
  }
}

function leaseDir(): string {
  return join(SHARED_HOME, "leases");
}

/** Drops leases of processes that are gone. Caller holds the shared lock. */
function pruneDeadLeases(): void {
  let names: string[] = [];
  try {
    names = readdirSync(leaseDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith(".lease") && !identityAlive(name.slice(0, -".lease".length))) removeTree(join(leaseDir(), name));
  }
}

/** Registers this process as a user of the shared cache, so no other process removes it while we read it. */
function ensureSharedLease(): void {
  if (leaseHeld) return;
  withSharedLock(() => {
    mkdirSync(SHARED_HOME, { recursive: true, mode: 0o700 });
    chmodSync(SHARED_HOME, 0o700);
    mkdirSync(leaseDir(), { recursive: true, mode: 0o700 });
    mkdirSync(join(SHARED_HOME, "entries"), { recursive: true, mode: 0o700 });
    pruneDeadLeases();
    writeFileSync(join(leaseDir(), `${SELF_ID}.lease`), SELF_ID);
  });
  leaseHeld = true;
}

/** Releases this process's lease and removes the shared cache when no live process is using it anymore. */
function releaseSharedLease(): void {
  if (!leaseHeld) return;
  leaseHeld = false;
  withSharedLock(() => {
    try {
      unlinkSync(join(leaseDir(), `${SELF_ID}.lease`));
    } catch {}
    pruneDeadLeases();
    let remaining: string[] = [];
    try {
      remaining = readdirSync(leaseDir());
    } catch {}
    if (remaining.length === 0) removeTree(SHARED_HOME);
  });
}

/**
 * Returns the cached directory for `key`, building it once into a staging directory and renaming it
 * into place, so concurrent test processes on the same host reuse one copy instead of each building
 * their own. The entry is removed with the shared cache when the last live lease is released.
 */
export async function sharedEntry(key: string, build: (stagingDir: string) => void | Promise<void>): Promise<string> {
  ensureSharedLease();
  const entry = join(SHARED_HOME, "entries", key);
  const buildLock = join(SHARED_HOME, `build-${key}.lock`);
  const deadline = Date.now() + 180_000;
  for (;;) {
    if (existsSync(entry)) return entry;
    const action = withSharedLock<"entry" | "build" | "wait">(() => {
      if (existsSync(entry)) return "entry";
      if (existsSync(buildLock)) {
        const owner = readOwner(buildLock);
        if (owner !== null && identityAlive(owner)) return "wait";
        removeTree(buildLock);
      }
      try {
        mkdirSync(buildLock);
        writeFileSync(join(buildLock, "owner"), SELF_ID);
        return "build";
      } catch {
        return "wait";
      }
    });
    if (action === "entry") return entry;
    if (action === "build") {
      const staging = join(SHARED_HOME, "incoming", `${key}.${SELF_ID}.${Math.random().toString(36).slice(2, 10)}`);
      try {
        mkdirSync(staging, { recursive: true });
        try {
          await build(staging);
          mkdirSync(join(SHARED_HOME, "entries"), { recursive: true });
          try {
            renameSync(staging, entry);
          } catch (error) {
            if (!existsSync(entry)) throw error;
            removeTree(staging);
          }
          return entry;
        } catch (error) {
          removeTree(staging);
          throw error;
        }
      } finally {
        withSharedLock(() => releaseLock(buildLock));
      }
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for shared test scratch ${key}`);
    await Bun.sleep(25);
  }
}

/** Linux ppid of `pid` (field 4 of /proc/<pid>/stat), or null when unreadable. */
function parentPid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return null;
    const fields = stat.slice(end + 2).split(" ");
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

/** Every descendant pid of this test process, read from /proc. */
function descendantPids(): number[] {
  let entries: string[] = [];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const ppid = parentPid(pid);
    if (ppid === null) continue;
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const found: number[] = [];
  const stack = [...(children.get(process.pid) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop() as number;
    found.push(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return found;
}

function pidRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return false;
    const state = stat.slice(end + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

/**
 * Stops every descendant of this test process before cleanup: first with SIGTERM so a child test
 * process can clean its own scratch root, then with SIGKILL if anything is still alive.
 */
function killDescendants(): void {
  const first = descendantPids();
  for (const pid of first) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  const deadline = Date.now() + 500;
  while (Date.now() < deadline && first.some(pidRunning)) sleepSync(10);
  const remaining = new Set([...first.filter(pidRunning), ...descendantPids()]);
  for (const pid of remaining) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/** Removes the run root, retrying briefly for files a just-killed child may still have been creating. */
function removeRunRoot(root: string): void {
  for (let attempt = 0; attempt < 100; attempt++) {
    removeTree(root);
    if (!existsSync(root)) return;
    sleepSync(10);
  }
}

/** Removes this run's scratch root and releases its shared-cache lease. Safe to call more than once. */
export function cleanupTestScratch(options: { killChildren?: boolean } = {}): void {
  if (options.killChildren) killDescendants();
  const root = runRoot;
  runRoot = null;
  if (root !== null) removeRunRoot(root);
  releaseSharedLease();
}
