import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Limits } from "./config.ts";
import { COMPONENT_TOOL_DIR, COMPONENT_TOOLS, TOOL_DIR, TOOL_LAUNCHER, TOOL_LAUNCHERS } from "./install-scripts.ts";
import { PROXY_FORWARDER_SOURCE } from "./proxy-relay.ts";
import { SANDBOX_GO_ROOT, SANDBOX_NODE_ROOT, SANDBOX_PYTHON_ROOT, type Ecosystem } from "./toolchain.ts";

export const SANDBOX_HELPERS = "/opt/openci";
export const SANDBOX_BUN = "/opt/bun/bin/bun";
export const PROXY_SOCKET_PATH = "/run/openci-proxy.sock";
export const PROXY_PORT = 3128;
const PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`;
const FORWARDER_READY_FILE = "/run/openci-forwarder.ready";
const HOST_CA_BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"];
const SANDBOX_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const DEBIAN_LIB_DIR = "usr/lib/x86_64-linux-gnu";
const RUNTIME_MOUNTS: Record<Ecosystem, string> = { go: SANDBOX_GO_ROOT, node: SANDBOX_NODE_ROOT, python: SANDBOX_PYTHON_ROOT };

export interface BindMount {
  hostPath: string;
  sandboxPath: string;
}

export interface RootfsLayout {
  /** Writable per-job copy of the Debian root, bound at /. */
  rootDir: string;
  helperDir: string;
  /** Read-only: pinned runtimes plus the Debian libraries that shadow the host libraries copied into them. */
  readOnlyMounts: readonly BindMount[];
  /** Host unix socket of the proxy relay, bound at PROXY_SOCKET_PATH; null keeps the job offline. */
  proxySocket: string | null;
  env: Readonly<Record<string, string>>;
}

export interface RootfsInput {
  jobDir: string;
  rootfs: string;
  runtimes: Partial<Record<Ecosystem, string>>;
  bunBinary: string;
  proxySocket: string | null;
  /** Start the command in NESTED_LAYER; false keeps one layer and says so at the top of the job log. */
  nestedSandbox: boolean;
  /** The tested commit, given to commands as GITHUB_REPOSITORY and GITHUB_SHA. */
  source: { repository: string; sha: string };
  limits: Pick<Limits, "cpus" | "memoryBytes">;
  /** Aborts the Debian root copy when the worker shuts down or the job budget runs out. */
  signal?: AbortSignal;
}

/**
 * Starts the job one user and mount namespace further in. Only there does it get CAP_SYS_ADMIN and CAP_NET_ADMIN, which a repository's
 * own bubblewrap needs: the kernel locks the outer mounts for it, so it cannot make a read-only one writable or take it away, also
 * when it owns the files behind it. Given to the outer sandbox, the same capabilities would allow both.
 * sandbox.sh probes this exact layer before the job starts.
 */
export const NESTED_LAYER = ["/usr/bin/unshare", "--user", "--map-root-user", "--mount", "--", "/usr/bin/setpriv", "--bounding-set", "-all,+setfcap,+sys_admin,+net_admin", "--"] as const;
export const NO_NESTED_NOTE = "[openci] note: 이 기기는 중첩 샌드박스를 지원하지 않습니다 (this runner does not support nested sandboxes)";

const entryScript = (nestedSandbox: boolean): string => `#!/bin/bash
if [ -S ${PROXY_SOCKET_PATH} ]; then
  ${SANDBOX_BUN} ${SANDBOX_HELPERS}/forward.js ${PROXY_PORT} ${FORWARDER_READY_FILE} </dev/null >/dev/null 2>&1 &
  for _ in $(seq 100); do [ -e ${FORWARDER_READY_FILE} ] && break; sleep 0.1; done
fi
# bwrap reads its go signal from fd 0 (--block-fd 0) and closes it: a program would get 0 for the next file it opens.
${nestedSandbox ? "" : `echo '${NO_NESTED_NOTE}'\n`}exec ${nestedSandbox ? `${NESTED_LAYER.join(" ")} ` : ""}/bin/bash -lc "$1" </dev/null
`;

const run = async (argv: string[], signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) throw new Error(`${argv[0]} aborted`);
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const onAbort = (): void => {
    proc.kill("SIGKILL");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (signal?.aborted) throw new Error(`${argv[0]} aborted`);
    if (code !== 0) throw new Error(`${argv[0]} failed: ${err.trim().slice(0, 500)}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};

/**
 * The runtimes carry the host's glibc files in lib/ or lib64/ for the empty-root sandbox. Next to Debian's own glibc
 * they would break any binary that finds them through RUNPATH, so the same-named files from the rootfs are bound over them.
 */
function shadowHostLibraries(runtimeRoot: string, mountPoint: string, rootDir: string): BindMount[] {
  const debianLibs = join(rootDir, DEBIAN_LIB_DIR);
  return ["lib", "lib64"].flatMap((dir) => {
    const libDir = join(runtimeRoot, dir);
    if (!existsSync(libDir)) return [];
    return readdirSync(libDir)
      .filter((name) => existsSync(join(debianLibs, name)))
      .map((name) => ({ hostPath: realpathSync(join(debianLibs, name)), sandboxPath: `${mountPoint}/${dir}/${name}` }));
  });
}

export function buildJobs(cpus: number, memoryBytes: number): number {
  return Math.max(1, Math.min(cpus, Math.floor(memoryBytes / (2 * 1024 * 1024 * 1024))));
}

function buildJobsEnv(jobs: number): Record<string, string> {
  const n = String(jobs);
  return { CARGO_BUILD_JOBS: n, OMP_NUM_THREADS: n };
}

function sandboxEnv(input: RootfsInput, mountPoints: readonly string[], hasCa: boolean): Record<string, string> {
  const path = [...mountPoints.map((m) => `${m}/bin`), "/opt/bun/bin", "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":");
  const env: Record<string, string> = {
    PATH: path,
    HOME: "/root",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    TERM: "dumb",
    DEBIAN_FRONTEND: "noninteractive",
    CI: "true",
    GOMAXPROCS: String(input.limits.cpus),
    GOTOOLCHAIN: "local",
    GITHUB_REPOSITORY: input.source.repository,
    GITHUB_SHA: input.source.sha,
    // Parallel builds: one job per core but at most one per 2 GB of memory, so they do not exhaust it. Only caps belong here:
    // MAKEFLAGS=-jN and the like would make serial builds parallel, which breaks Makefiles that rely on order (make clean build).
    // nproc honours OMP_NUM_THREADS, so scripts that pass -j$(nproc) get the same number.
    ...buildJobsEnv(buildJobs(input.limits.cpus, input.limits.memoryBytes)),
  };
  if (hasCa) Object.assign(env, { SSL_CERT_FILE: SANDBOX_CA_BUNDLE, CURL_CA_BUNDLE: SANDBOX_CA_BUNDLE, REQUESTS_CA_BUNDLE: SANDBOX_CA_BUNDLE, GIT_SSL_CAINFO: SANDBOX_CA_BUNDLE });
  if (input.proxySocket) {
    const noProxy = "localhost,127.0.0.1";
    for (const name of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "CARGO_HTTP_PROXY"]) env[name] = PROXY_URL;
    for (const name of ["no_proxy", "NO_PROXY"]) env[name] = noProxy;
  }
  return env;
}

/** Copies the Debian root into the job directory and lays out everything the sandbox mounts around it. */
export async function prepareRootfs(input: RootfsInput): Promise<RootfsLayout> {
  const rootDir = join(input.jobDir, "root");
  const helperDir = join(input.jobDir, "helpers");
  mkdirSync(rootDir);
  await run(["cp", "-a", "--reflink=auto", `${input.rootfs}/.`, rootDir], input.signal);

  mkdirSync(helperDir);
  writeFileSync(join(helperDir, "entry.sh"), entryScript(input.nestedSandbox));
  writeFileSync(join(helperDir, "forward.js"), PROXY_FORWARDER_SOURCE);
  chmodSync(join(helperDir, "entry.sh"), 0o755);
  mkdirSync(join(helperDir, basename(TOOL_DIR)));
  mkdirSync(join(helperDir, basename(COMPONENT_TOOL_DIR)));
  for (const tool of COMPONENT_TOOLS) symlinkSync(join("..", basename(TOOL_DIR), tool), join(helperDir, basename(COMPONENT_TOOL_DIR), tool));
  for (const tool of TOOL_LAUNCHERS) writeFileSync(join(helperDir, basename(TOOL_DIR), tool), TOOL_LAUNCHER, { mode: 0o755 });

  const etc = join(rootDir, "etc");
  mkdirSync(join(etc, "apt/apt.conf.d"), { recursive: true });
  mkdirSync(join(etc, "profile.d"), { recursive: true });
  writeFileSync(join(etc, "hosts"), "127.0.0.1 localhost\n::1 localhost\n");
  const readOnlyMounts: BindMount[] = [{ hostPath: realpathSync(input.bunBinary), sandboxPath: SANDBOX_BUN }, { hostPath: helperDir, sandboxPath: SANDBOX_HELPERS }];
  const mountPoints: string[] = [];
  for (const [ecosystem, hostRoot] of Object.entries(input.runtimes) as Array<[Ecosystem, string]>) {
    const mountPoint = RUNTIME_MOUNTS[ecosystem];
    mountPoints.push(mountPoint);
    readOnlyMounts.push({ hostPath: hostRoot, sandboxPath: mountPoint }, ...shadowHostLibraries(hostRoot, mountPoint, rootDir));
  }

  // Login shells rebuild PATH in /etc/profile, so a profile.d script puts the runtimes back in front and the tool launchers at the end.
  // pip cannot write to the read-only Python, so it installs commands into ~/.local/bin: right after the runtimes, ahead of the system's own.
  const pathEntries = [...mountPoints.map((m) => `${m}/bin`), "$HOME/.local/bin", "/opt/bun/bin", COMPONENT_TOOL_DIR, "$HOME/.cargo/bin", "$PATH", TOOL_DIR];
  writeFileSync(join(etc, "profile.d/00-openci.sh"), `export PATH="${pathEntries.join(":")}"\n`);
  const proxyConf = input.proxySocket ? `Acquire::http::Proxy "${PROXY_URL}";\nAcquire::https::Proxy "${PROXY_URL}";\n` : "";
  // Nobody can answer apt's questions here, and GitHub's runners answer yes too (runner-images: 90assumeyes).
  writeFileSync(join(etc, "apt/apt.conf.d/99openci"), `${proxyConf}APT::Sandbox::User "root";\nAcquire::Retries "3";\nAPT::Get::Assume-Yes "true";\n`);
  const caBundle = HOST_CA_BUNDLES.find((path) => existsSync(path));
  if (caBundle) {
    mkdirSync(join(etc, "ssl/certs"), { recursive: true });
    copyFileSync(caBundle, join(etc, "ssl/certs/ca-certificates.crt"));
  }

  return {
    rootDir,
    helperDir,
    readOnlyMounts,
    proxySocket: input.proxySocket,
    env: sandboxEnv(input, mountPoints, caBundle !== undefined),
  };
}
