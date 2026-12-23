import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import type { ProxyTarget } from "./proxy-relay.ts";
import { RUNTIME_SPECS, type Ecosystem } from "./toolchain.ts";

export class ConfigError extends Error {}

export interface Limits {
  maxArchiveBytes: number;
  /** Also bounds the gunzip output. */
  maxUnpackedBytes: number;
  maxFileBytes: number;
  maxEntries: number;
  maxTimeoutSec: number;
  /** Aggregate RSS of the whole sandbox tree, enforced by the worker's watchdog. */
  memoryBytes: number;
  /** RLIMIT_NPROC, applied inside the sandbox user namespace. */
  maxProcs: number;
  maxLogBytes: number;
  /** Size of the sandbox /tmp tmpfs; also RLIMIT_FSIZE. */
  tmpBytes: number;
  /** GOMAXPROCS inside the sandbox: a soft parallelism bound, not a hard CPU cap. */
  cpus: number;
}

export interface Config {
  apiBase: string;
  token: string;
  allowlist: ReadonlySet<string>;
  goRoot: string;
  bwrapPath: string;
  prlimitPath: string;
  workDir: string;
  archiveBase: string;
  heartbeatSec: number;
  limits: Limits;
}

export type SandboxEnv = Pick<Config, "bwrapPath" | "prlimitPath" | "workDir" | "archiveBase" | "limits">;

export interface BatchConfig extends SandboxEnv {
  /** Realpaths of the self-contained runtime roots the operator provided; each ecosystem is optional until a project needs it. */
  runtimes: Partial<Record<Ecosystem, string>>;
  /** Wall-clock seconds the whole job may use, download included; 0 means only the per-test timeout applies. */
  jobBudgetSec: number;
  /** Realpath of the extracted Debian root that command mode copies per job; null leaves command mode unavailable. */
  rootfs: string | null;
  /** How command mode reaches the internet: "direct" from the runner host with minimal blocks, the OpenCI proxy, or null (offline). */
  proxy: ProxyTarget | "direct" | null;
  /** Whether run.sh saw a sandbox start inside the job's sandbox on this machine; command mode then starts jobs in two layers. */
  nestedSandbox: boolean;
}

export interface CliOptions {
  maxJobs: number;
  checkOnly: boolean;
  help: boolean;
}

type Env = Record<string, string | undefined>;

const MB = 1024 * 1024;
// Mirrors OWNER in source.ts after lowercasing: the owner must start alphanumeric.
const ALLOWLIST_ENTRY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;

export function parseCli(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { maxJobs: 1, checkOnly: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--check") opts.checkOnly = true;
    else if (arg === "--max-jobs") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new ConfigError("--max-jobs must be an integer in 1..1000");
      opts.maxJobs = n;
    } else throw new ConfigError(`unknown argument: ${arg}`);
  }
  return opts;
}

function intEnv(env: Env, key: string, def: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${key} must be an integer in ${min}..${max}`);
  return n;
}

function requireEnv(env: Env, key: string): string {
  const v = env[key];
  if (!v) throw new ConfigError(`${key} is required`);
  return v;
}

function parseAllowlist(raw: string): Set<string> {
  const entries = raw.split(/[\s,]+/).filter(Boolean).map((e) => e.toLowerCase());
  for (const e of entries) {
    const repo = e.slice(e.indexOf("/") + 1);
    if (!ALLOWLIST_ENTRY.test(e) || repo === "." || repo === "..") throw new ConfigError(`invalid OPERATOR_ALLOWLIST entry: ${e}`);
  }
  if (entries.length === 0) throw new ConfigError("OPERATOR_ALLOWLIST must list at least one owner/repo");
  return new Set(entries);
}

function parseBase(raw: string, key: string): string {
  // URL.search/URL.hash are empty for a bare trailing ?/#, so check the raw value too.
  if (raw.includes("?") || raw.includes("#")) throw new ConfigError(`${key} must not contain credentials, query or fragment`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${key} is not a valid URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new ConfigError(`${key} must be https (http only for loopback)`);
  if (url.username || url.password || url.search || url.hash) throw new ConfigError(`${key} must not contain credentials, query or fragment`);
  return url.href.replace(/\/+$/, "");
}

function readToken(path: string): string {
  if (!isAbsolute(path)) throw new ConfigError("OPENCI_TOKEN_FILE must be an absolute path");
  let mode: number;
  let raw: string;
  try {
    mode = statSync(path).mode;
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read OPENCI_TOKEN_FILE: ${(e as Error).message}`);
  }
  if ((mode & 0o077) !== 0) throw new ConfigError("OPENCI_TOKEN_FILE must not be accessible by group/other (chmod 600)");
  const token = raw.trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new ConfigError("OPENCI_TOKEN_FILE must contain a single printable token");
  return token;
}

function requireExecutable(path: string, key: string): string {
  const invalid = (): ConfigError => new ConfigError(`${key} must be an absolute path to an executable regular file`);
  if (!isAbsolute(path)) throw invalid();
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    throw invalid();
  }
  if (!st.isFile()) throw invalid();
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw invalid();
  }
  return path;
}

function prepareWorkDir(path: string): string {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be created: ${(e as Error).message}`);
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be inspected: ${(e as Error).message}`);
  }
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} must be a directory owned by this user with mode 0700`);
  }
  try {
    return realpathSync(path);
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be resolved: ${(e as Error).message}`);
  }
}

function runtimeRoot(raw: string, key: string, executable: string): string {
  if (!isAbsolute(raw) || !existsSync(join(raw, "bin", executable))) {
    throw new ConfigError(`${key} must be an absolute runtime root containing bin/${executable}`);
  }
  return realpathSync(raw);
}

function rootfsDir(raw: string): string {
  if (!isAbsolute(raw) || !existsSync(join(raw, "bin", "bash"))) throw new ConfigError("OPENCI_ROOTFS must be an absolute path to an extracted Debian root containing bin/bash");
  return realpathSync(raw);
}

/** Both OPENCI_PROXY_URL (tls://host:port) and OPENCI_PROXY_TOKEN are needed; the token's value never appears in an error. */
function proxyTarget(env: Env): ProxyTarget | null {
  const url = env.OPENCI_PROXY_URL;
  const token = env.OPENCI_PROXY_TOKEN;
  if (!url || !token) return null;
  const match = /^tls:\/\/([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/.exec(url);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) throw new ConfigError("OPENCI_PROXY_URL must look like tls://host:port");
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(token)) throw new ConfigError("OPENCI_PROXY_TOKEN has an invalid format");
  return { host: match[1] as string, port, token };
}

function loadSandboxEnv(env: Env): SandboxEnv {
  const uid = process.getuid?.() ?? 0;
  const memoryMb = intEnv(env, "OPENCI_MEM_MB", 2048, 256, 65536);
  return {
    bwrapPath: requireExecutable(env.OPENCI_BWRAP || "/usr/bin/bwrap", "OPENCI_BWRAP"),
    prlimitPath: requireExecutable(env.OPENCI_PRLIMIT || "/usr/bin/prlimit", "OPENCI_PRLIMIT"),
    workDir: prepareWorkDir(env.OPENCI_WORK_DIR || join(tmpdir(), `openci-runner-${uid}`)),
    archiveBase: parseBase(env.OPENCI_ARCHIVE_BASE || "https://codeload.github.com", "OPENCI_ARCHIVE_BASE"),
    limits: {
      maxArchiveBytes: intEnv(env, "OPENCI_MAX_ARCHIVE_MB", 20, 1, 1024) * MB,
      maxUnpackedBytes: intEnv(env, "OPENCI_MAX_UNPACKED_MB", 100, 1, 4096) * MB,
      maxFileBytes: intEnv(env, "OPENCI_MAX_FILE_MB", 20, 1, 1024) * MB,
      maxEntries: intEnv(env, "OPENCI_MAX_ENTRIES", 5000, 1, 100000),
      maxTimeoutSec: intEnv(env, "OPENCI_MAX_TIMEOUT_SEC", 600, 1, 10800),
      memoryBytes: memoryMb * MB,
      maxProcs: intEnv(env, "OPENCI_MAX_PROCS", 256, 16, 4096),
      maxLogBytes: intEnv(env, "OPENCI_MAX_LOG_KB", 256, 4, 4096) * 1024,
      tmpBytes: intEnv(env, "OPENCI_TMP_MB", 1024, 64, 20480) * MB,
      cpus: intEnv(env, "OPENCI_CPUS", 4, 1, 64),
    },
  };
}

export function loadConfig(env: Env): Config {
  return {
    apiBase: parseBase(requireEnv(env, "OPENCI_API_BASE"), "OPENCI_API_BASE"),
    token: readToken(requireEnv(env, "OPENCI_TOKEN_FILE")),
    allowlist: parseAllowlist(requireEnv(env, "OPERATOR_ALLOWLIST")),
    goRoot: runtimeRoot(requireEnv(env, "OPENCI_GOROOT"), "OPENCI_GOROOT", "go"),
    heartbeatSec: intEnv(env, "OPENCI_HEARTBEAT_SEC", 20, 1, 20),
    ...loadSandboxEnv(env),
  };
}

/** Credential-free: reads no API address and no token file. */
export function loadBatchConfig(env: Env): BatchConfig {
  const runtimes: BatchConfig["runtimes"] = {};
  for (const [ecosystem, { variable, executable }] of Object.entries(RUNTIME_SPECS) as Array<[Ecosystem, (typeof RUNTIME_SPECS)[Ecosystem]]>) {
    const raw = env[variable];
    if (raw) runtimes[ecosystem] = runtimeRoot(raw, variable, executable);
  }
  return {
    ...loadSandboxEnv(env),
    runtimes,
    jobBudgetSec: intEnv(env, "OPENCI_JOB_BUDGET_SEC", 0, 0, 10800),
    rootfs: env.OPENCI_ROOTFS ? rootfsDir(env.OPENCI_ROOTFS) : null,
    proxy: env.OPENCI_NETWORK === "direct" ? "direct" : proxyTarget(env),
    nestedSandbox: env.OPENCI_NESTED_SANDBOX === "ok",
  };
}
