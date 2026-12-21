// @bun
// runner/src/batch-job.ts
import { chmodSync as chmodSync2, mkdtempSync as mkdtempSync2, readdirSync as readdirSync4, rmSync as rmSync2 } from "fs";
import { join as join7 } from "path";

// runner/src/command.ts
import { readFileSync, statSync } from "fs";
import { join } from "path";

class CommandError extends Error {
}
var OPENCI_YML = ".openci.yml";
var MAX_COMMAND_BYTES = 4096;
var MAX_COMMAND_B64_CHARS = 8192;
var MAX_YML_BYTES = 64 * 1024;
var YML_KEYS = new Set(["command", "image"]);
var IMAGES = new Set(["debian"]);
function validateCommand(value, label) {
  if (typeof value !== "string")
    throw new CommandError(`${label} must be a string`);
  if (value.trim() === "")
    throw new CommandError(`${label} must not be empty`);
  if (value.includes("\x00"))
    throw new CommandError(`${label} must not contain NUL`);
  if (Buffer.byteLength(value) > MAX_COMMAND_BYTES)
    throw new CommandError(`${label} must be at most ${MAX_COMMAND_BYTES} bytes`);
  return value;
}
function decodeCommandB64(b64) {
  if (b64 === undefined || b64 === "")
    return null;
  if (b64.length > MAX_COMMAND_B64_CHARS || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
    throw new CommandError("command_b64 is not valid base64");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64"));
  } catch {
    throw new CommandError("command_b64 is not valid UTF-8");
  }
  return validateCommand(text, "command_b64");
}
function parseOpenciYml(text) {
  let doc;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    throw new CommandError(`${OPENCI_YML} is not valid YAML: ${e.message.split(`
`)[0]}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc))
    throw new CommandError(`${OPENCI_YML} must be a mapping with a command key`);
  const unknown = Object.keys(doc).filter((key) => !YML_KEYS.has(key));
  if (unknown.length > 0)
    throw new CommandError(`${OPENCI_YML} has unsupported keys: ${unknown.join(", ")} (only command and image are allowed)`);
  const { command, image = "debian" } = doc;
  if (command === undefined)
    throw new CommandError(`${OPENCI_YML} needs a command key`);
  if (typeof image !== "string" || !IMAGES.has(image))
    throw new CommandError(`${OPENCI_YML} image must be one of: ${[...IMAGES].join(", ")}`);
  return { command: validateCommand(command, `${OPENCI_YML} command`), image };
}
function chooseCommand(srcDir, files, callerCommand) {
  if (callerCommand)
    return callerCommand;
  if (!files.some(({ path }) => path === OPENCI_YML))
    return null;
  const path = join(srcDir, OPENCI_YML);
  if (statSync(path).size > MAX_YML_BYTES)
    throw new CommandError(`${OPENCI_YML} must be at most ${MAX_YML_BYTES} bytes`);
  return parseOpenciYml(readFileSync(path, "utf8")).command;
}

// runner/src/command-job.ts
import { join as join4 } from "path";

// runner/src/toolchain.ts
import { existsSync } from "fs";
import { join as join2 } from "path";
var SANDBOX_GO_ROOT = "/opt/go";
var SANDBOX_NODE_ROOT = "/opt/node";
var SANDBOX_PYTHON_ROOT = "/opt/python";
var RUNTIME_SPECS = {
  go: { variable: "OPENCI_GOROOT", executable: "go" },
  node: { variable: "OPENCI_NODE_ROOT", executable: "node" },
  python: { variable: "OPENCI_PYTHON_ROOT", executable: "python3" }
};
var ELF_LOADER_PATH = "/lib64/ld-linux-x86-64.so.2";
var LOADER_NAME = "ld-linux-x86-64.so.2";
function toolchain(mountPoint, hostRoot, env) {
  const elfLoader = ["lib", "lib64"].map((dir) => join2(hostRoot, dir, LOADER_NAME)).find((path) => existsSync(path)) ?? null;
  const libraries = elfLoader ? { LD_LIBRARY_PATH: `${mountPoint}/lib:${mountPoint}/lib64` } : {};
  return { hostRoot, mountPoint, elfLoader, env: { PATH: `${mountPoint}/bin`, ...libraries, ...env } };
}
function goToolchain(goRoot, limits) {
  return toolchain(SANDBOX_GO_ROOT, goRoot, {
    GOROOT: SANDBOX_GO_ROOT,
    GOCACHE: "/tmp/gocache",
    GOPATH: "/tmp/gopath",
    GOENV: "off",
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
    GOSUMDB: "off",
    GO111MODULE: "on",
    CGO_ENABLED: "0",
    GOMAXPROCS: String(limits.cpus),
    GOMEMLIMIT: String(Math.floor(limits.memoryBytes * 0.75))
  });
}
function nodeToolchain(nodeRoot) {
  return toolchain(SANDBOX_NODE_ROOT, nodeRoot, {});
}
function pythonToolchain(pythonRoot) {
  return toolchain(SANDBOX_PYTHON_ROOT, pythonRoot, {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PYTHONPATH: "/work/src:/work"
  });
}
function toolchainFor(ecosystem, root, limits) {
  switch (ecosystem) {
    case "go":
      return goToolchain(root, limits);
    case "node":
      return nodeToolchain(root);
    case "python":
      return pythonToolchain(root);
  }
}

// runner/src/project.ts
var GO_TEST_ARGV = [`${SANDBOX_GO_ROOT}/bin/go`, "test", "-count=1", "./..."];
var NODE_TEST_ARGV = [`${SANDBOX_NODE_ROOT}/bin/node`, "--test", "--test-reporter=tap"];
var PYTHON_DISCOVER = [
  "import sys, unittest",
  'sys.path[:0] = ["/work/src", "/work"]',
  "loader = unittest.TestLoader()",
  "suite = unittest.TestSuite(loader.discover(start) for start in sys.argv[1:])",
  "sys.exit(not unittest.TextTestRunner().run(suite).wasSuccessful())"
].join(`
`);
var PYTHON_TEST_DIRS = ["src", "tests"];
var isNodeTestFile = (path) => !path.includes("node_modules/") && (/^test\/[^/]+\.js$/.test(path) || /(^|\/)[^/]+\.test\.js$/.test(path));
var pythonTestDirs = (files) => PYTHON_TEST_DIRS.filter((dir) => files.some(({ path }) => path.startsWith(`${dir}/`) && /^test[^/]*\.py$/.test(path.slice(dir.length + 1))));
function detectProject(files) {
  if (files.some(({ path }) => path === "go.mod"))
    return { ecosystem: "go", argv: GO_TEST_ARGV };
  if (files.some(({ path }) => path === "package.json") && files.some(({ path }) => isNodeTestFile(path))) {
    return { ecosystem: "node", argv: NODE_TEST_ARGV };
  }
  const dirs = pythonTestDirs(files);
  if (dirs.length > 0)
    return { ecosystem: "python", argv: [`${SANDBOX_PYTHON_ROOT}/bin/python3`, "-I", "-c", PYTHON_DISCOVER, ...dirs] };
  return null;
}
var lastCount = (pattern, log) => {
  const matches = [...log.matchAll(pattern)];
  return Number(matches[matches.length - 1]?.[1] ?? 0);
};
var NODE_EMPTY_FILE_POINT = /^ok \d+ - \S+\.[cm]?js$/gm;
function passedTests(ecosystem, log) {
  switch (ecosystem) {
    case "go":
      return null;
    case "node":
      return lastCount(/^# pass (\d+)$/gm, log) - (log.match(NODE_EMPTY_FILE_POINT) ?? []).length;
    case "python": {
      const lines = log.split(`
`);
      let summaryIndex = -1;
      let total = 0;
      for (let i = lines.length - 1;i >= 0; i--) {
        const ran = /^Ran (\d+) tests? in /.exec(lines[i] ?? "");
        if (ran) {
          summaryIndex = i;
          total = Number(ran[1] ?? 0);
          break;
        }
      }
      if (summaryIndex < 0)
        return 0;
      for (const line of lines.slice(summaryIndex + 1)) {
        const ok = /^OK(?: \((.*)\))?$/.exec(line);
        if (!ok)
          continue;
        const excluded = [...(ok[1] ?? "").matchAll(/(?:skipped|expected failures)=(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
        return total - excluded;
      }
      return 0;
    }
  }
}

// runner/src/sandbox.ts
import { closeSync, mkdirSync as mkdirSync2, mkdtempSync, openSync, readFileSync as readFileSync3, rmSync } from "fs";

// runner/src/logcapture.ts
function utf8CharLength(lead) {
  if (lead < 128)
    return 1;
  if (lead >= 192 && lead < 224)
    return 2;
  if (lead >= 224 && lead < 240)
    return 3;
  if (lead >= 240 && lead < 248)
    return 4;
  return 1;
}
function completeUtf8PrefixLength(buf) {
  let i = buf.length - 1;
  while (i >= 0 && buf.length - i < 4) {
    const byte = buf[i];
    if (byte === undefined || (byte & 192) !== 128)
      break;
    i -= 1;
  }
  const lead = buf[i];
  if (lead === undefined)
    return buf.length;
  return buf.length - i < utf8CharLength(lead) ? i : buf.length;
}
function utf8TailStart(buf) {
  let i = 0;
  while (i < buf.length) {
    const byte = buf[i];
    if (byte === undefined || (byte & 192) !== 128)
      break;
    i += 1;
  }
  return i;
}

class LogCapture {
  total = 0;
  head = [];
  headBytes = 0;
  tail = Buffer.alloc(0);
  headMax;
  tailMax;
  constructor(max) {
    this.headMax = Math.floor(max / 2);
    this.tailMax = max - this.headMax;
  }
  push(chunk) {
    this.total += chunk.byteLength;
    let rest = chunk;
    if (this.headBytes < this.headMax) {
      const take = Math.min(this.headMax - this.headBytes, rest.byteLength);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.byteLength > 0) {
      this.tail = Buffer.concat([this.tail, rest]);
      if (this.tail.byteLength > this.tailMax)
        this.tail = this.tail.subarray(this.tail.byteLength - this.tailMax);
    }
  }
  text() {
    const dropped = this.total - this.headBytes - this.tail.byteLength;
    if (dropped === 0)
      return Buffer.concat([...this.head, this.tail]).toString("utf8");
    const head = Buffer.concat(this.head);
    const marker = `
[... ${dropped} bytes of output truncated ...]
`;
    return head.subarray(0, completeUtf8PrefixLength(head)).toString("utf8") + marker + this.tail.subarray(utf8TailStart(this.tail)).toString("utf8");
  }
}

// runner/src/procfs.ts
import { readdirSync, readFileSync as readFileSync2 } from "fs";
function listProcesses() {
  const children = new Map;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry))
      continue;
    try {
      const stat = readFileSync2(`/proc/${entry}/stat`, "latin1");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const siblings = children.get(ppid);
      if (siblings)
        siblings.push(Number(entry));
      else
        children.set(ppid, [Number(entry)]);
    } catch {
      continue;
    }
  }
  return children;
}
function descendants(root) {
  const children = listProcesses();
  const found = [];
  const queue = [root];
  for (let pid = queue.pop();pid !== undefined; pid = queue.pop()) {
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}
function residentBytes(pid) {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync2(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}
function sigkill(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
}

// runner/src/rootfs.ts
import { chmodSync, copyFileSync, existsSync as existsSync2, mkdirSync, readdirSync as readdirSync2, realpathSync, writeFileSync } from "fs";
import { join as join3 } from "path";

// runner/src/proxy-relay.ts
import { createServer } from "net";
import { connect as tlsConnect } from "tls";
var MAX_CONNECTIONS = 256;
async function startProxyRelay(socketPath, target, extraCa) {
  const live = new Set;
  const server = createServer((client) => {
    const upstream = tlsConnect({ host: target.host, port: target.port, servername: target.host, ...extraCa ? { ca: extraCa } : {} });
    live.add(client).add(upstream);
    const close = () => {
      client.destroy();
      upstream.destroy();
      live.delete(client);
      live.delete(upstream);
    };
    client.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
    upstream.once("secureConnect", () => {
      upstream.write(`OPENCI1 ${target.token}
`);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of live)
        socket.destroy();
    })
  };
}
var PROXY_FORWARDER_SOURCE = `const net = require("node:net");
net.createServer((client) => {
  const relay = net.connect("/run/openci-proxy.sock");
  const close = () => { client.destroy(); relay.destroy(); };
  client.on("error", close).on("close", close);
  relay.on("error", close).on("close", close);
  client.pipe(relay);
  relay.pipe(client);
}).listen(Number(process.argv[2]), "127.0.0.1", () => require("node:fs").writeFileSync(process.argv[3], ""));
`;

// runner/src/rootfs.ts
var SANDBOX_HELPERS = "/opt/openci";
var SANDBOX_BUN = "/opt/bun/bin/bun";
var PROXY_SOCKET_PATH = "/run/openci-proxy.sock";
var PROXY_PORT = 3128;
var PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`;
var FORWARDER_READY_FILE = "/run/openci-forwarder.ready";
var HOST_CA_BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"];
var SANDBOX_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
var DEBIAN_LIB_DIR = "usr/lib/x86_64-linux-gnu";
var RUNTIME_MOUNTS = { go: SANDBOX_GO_ROOT, node: SANDBOX_NODE_ROOT, python: SANDBOX_PYTHON_ROOT };
var TMP_TMPFS_CAP_BYTES = 2 * 1024 ** 3;
var ENTRY_SCRIPT = `#!/bin/bash
if [ -S ${PROXY_SOCKET_PATH} ]; then
  ${SANDBOX_BUN} ${SANDBOX_HELPERS}/forward.js ${PROXY_PORT} ${FORWARDER_READY_FILE} </dev/null >/dev/null 2>&1 &
  for _ in $(seq 100); do [ -e ${FORWARDER_READY_FILE} ] && break; sleep 0.1; done
fi
exec /bin/bash -lc "$1"
`;
var run = async (argv) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0)
    throw new Error(`${argv[0]} failed: ${err.trim().slice(0, 500)}`);
};
function shadowHostLibraries(runtimeRoot, mountPoint, rootDir) {
  const libDir = join3(runtimeRoot, "lib");
  if (!existsSync2(libDir))
    return [];
  const debianLibs = join3(rootDir, DEBIAN_LIB_DIR);
  return readdirSync2(libDir).filter((name) => existsSync2(join3(debianLibs, name))).map((name) => ({ hostPath: realpathSync(join3(debianLibs, name)), sandboxPath: `${mountPoint}/lib/${name}` }));
}
function sandboxEnv(input, mountPoints, hasCa) {
  const path = [...mountPoints.map((m) => `${m}/bin`), "/opt/bun/bin", "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":");
  const env = {
    PATH: path,
    HOME: "/root",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    TERM: "dumb",
    DEBIAN_FRONTEND: "noninteractive",
    CI: "true",
    GOMAXPROCS: String(input.limits.cpus),
    GOTOOLCHAIN: "local"
  };
  if (hasCa)
    Object.assign(env, { SSL_CERT_FILE: SANDBOX_CA_BUNDLE, CURL_CA_BUNDLE: SANDBOX_CA_BUNDLE, REQUESTS_CA_BUNDLE: SANDBOX_CA_BUNDLE, GIT_SSL_CAINFO: SANDBOX_CA_BUNDLE });
  if (input.proxySocket) {
    const noProxy = "localhost,127.0.0.1";
    for (const name of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "CARGO_HTTP_PROXY"])
      env[name] = PROXY_URL;
    for (const name of ["no_proxy", "NO_PROXY"])
      env[name] = noProxy;
  }
  return env;
}
async function prepareRootfs(input) {
  const rootDir = join3(input.jobDir, "root");
  const helperDir = join3(input.jobDir, "helpers");
  mkdirSync(rootDir);
  await run(["cp", "-a", "--reflink=auto", `${input.rootfs}/.`, rootDir]);
  mkdirSync(helperDir);
  writeFileSync(join3(helperDir, "entry.sh"), ENTRY_SCRIPT);
  writeFileSync(join3(helperDir, "forward.js"), PROXY_FORWARDER_SOURCE);
  chmodSync(join3(helperDir, "entry.sh"), 493);
  const etc = join3(rootDir, "etc");
  mkdirSync(join3(etc, "apt/apt.conf.d"), { recursive: true });
  mkdirSync(join3(etc, "profile.d"), { recursive: true });
  writeFileSync(join3(etc, "hosts"), `127.0.0.1 localhost
::1 localhost
`);
  const readOnlyMounts = [{ hostPath: realpathSync(input.bunBinary), sandboxPath: SANDBOX_BUN }, { hostPath: helperDir, sandboxPath: SANDBOX_HELPERS }];
  const mountPoints = [];
  for (const [ecosystem, hostRoot] of Object.entries(input.runtimes)) {
    const mountPoint = RUNTIME_MOUNTS[ecosystem];
    mountPoints.push(mountPoint);
    readOnlyMounts.push({ hostPath: hostRoot, sandboxPath: mountPoint }, ...shadowHostLibraries(hostRoot, mountPoint, rootDir));
  }
  writeFileSync(join3(etc, "profile.d/00-openci.sh"), `export PATH="${mountPoints.map((m) => `${m}/bin`).join(":")}:/opt/bun/bin:$PATH"
`);
  const proxyConf = input.proxySocket ? `Acquire::http::Proxy "${PROXY_URL}";
Acquire::https::Proxy "${PROXY_URL}";
` : "";
  writeFileSync(join3(etc, "apt/apt.conf.d/99openci"), `${proxyConf}APT::Sandbox::User "root";
Acquire::Retries "3";
`);
  const caBundle = HOST_CA_BUNDLES.find((path) => existsSync2(path));
  if (caBundle) {
    mkdirSync(join3(etc, "ssl/certs"), { recursive: true });
    copyFileSync(caBundle, join3(etc, "ssl/certs/ca-certificates.crt"));
  }
  return {
    rootDir,
    helperDir,
    readOnlyMounts,
    proxySocket: input.proxySocket,
    tmpBytes: Math.min(input.limits.tmpBytes, TMP_TMPFS_CAP_BYTES),
    env: sandboxEnv(input, mountPoints, caBundle !== undefined)
  };
}

// runner/src/sandbox.ts
class SandboxUnsupportedError extends Error {
}
var SANDBOX_SRC = "/work";
var SETUP_TIMEOUT_MS = 1e4;
var WATCHDOG_INTERVAL_MS = 250;
var OUTPUT_KILL_FACTOR = 32;
var NOFILE_LIMIT = 1024;
var ROOTFS_NOFILE_LIMIT = 65536;
var baseArgs = (env, rootIdentity) => [
  "--json-status-fd",
  "3",
  "--block-fd",
  "0",
  "--unshare-user",
  "--unshare-ipc",
  "--unshare-pid",
  "--unshare-net",
  "--unshare-uts",
  "--unshare-cgroup",
  ...rootIdentity ? ["--uid", "0", "--gid", "0"] : [],
  "--disable-userns",
  "--die-with-parent",
  "--new-session",
  "--hostname",
  "openci",
  "--clearenv",
  ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v])
];
function buildRootfsBwrapArgs(srcDir, argv, rootfs) {
  return [
    ...baseArgs(rootfs.env, true),
    "--bind",
    rootfs.rootDir,
    "/",
    ...rootfs.readOnlyMounts.flatMap((m) => ["--ro-bind", m.hostPath, m.sandboxPath]),
    "--bind",
    srcDir,
    SANDBOX_SRC,
    ...rootfs.proxySocket ? ["--bind", rootfs.proxySocket, PROXY_SOCKET_PATH] : [],
    "--size",
    String(rootfs.tmpBytes),
    "--tmpfs",
    "/tmp",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    SANDBOX_SRC,
    "--",
    ...argv
  ];
}
var PINNED_TMPFS_BYTES = 1024 * 1024 * 1024;
function buildBwrapArgs(cfg, srcDir, argv) {
  const { toolchain } = cfg;
  const env = { HOME: "/tmp/home", TMPDIR: "/tmp", ...toolchain.env };
  return [
    ...baseArgs(env, false),
    "--ro-bind",
    toolchain.hostRoot,
    toolchain.mountPoint,
    ...toolchain.elfLoader ? ["--ro-bind", toolchain.elfLoader, ELF_LOADER_PATH] : [],
    "--ro-bind",
    srcDir,
    SANDBOX_SRC,
    "--size",
    String(Math.min(cfg.limits.tmpBytes, PINNED_TMPFS_BYTES)),
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--remount-ro",
    "/",
    "--chdir",
    SANDBOX_SRC,
    "--",
    ...argv
  ];
}
async function applyRlimits(cfg, pids, timeoutSec, commandMode) {
  const { limits } = cfg;
  for (const pid of pids) {
    const proc = Bun.spawn([
      cfg.prlimitPath,
      `--pid=${pid}`,
      `--cpu=${timeoutSec + 10}`,
      ...commandMode ? [] : [`--as=${limits.memoryBytes * 2}`],
      `--nproc=${limits.maxProcs}`,
      `--nofile=${commandMode ? ROOTFS_NOFILE_LIMIT : NOFILE_LIMIT}`,
      `--fsize=${limits.tmpBytes}`,
      "--core=0"
    ], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0)
      return `prlimit failed for pid ${pid}: ${err.trim()}`;
  }
  return null;
}
function readStatus(statusFile) {
  let childPid = null;
  let exitCode = null;
  for (const line of readFileSync3(statusFile, "utf8").split(`
`)) {
    if (!line.trim())
      continue;
    try {
      const doc = JSON.parse(line);
      if (typeof doc["child-pid"] === "number")
        childPid = doc["child-pid"];
      if (typeof doc["exit-code"] === "number")
        exitCode = doc["exit-code"];
    } catch {
      continue;
    }
  }
  return { childPid, exitCode };
}
function requireToolchain(cfg) {
  if (!cfg.toolchain)
    throw new SandboxUnsupportedError("pinned-runtime mode needs a toolchain");
  return cfg.toolchain;
}
async function runInSandbox(cfg, req) {
  const capture = new LogCapture(cfg.limits.maxLogBytes);
  const killAt = cfg.limits.maxLogBytes * OUTPUT_KILL_FACTOR;
  const statusFd = openSync(req.statusFile, "w");
  let proc;
  try {
    const args = req.rootfs ? buildRootfsBwrapArgs(req.srcDir, req.argv, req.rootfs) : buildBwrapArgs({ ...cfg, toolchain: requireToolchain(cfg) }, req.srcDir, req.argv);
    proc = Bun.spawn([cfg.bwrapPath, ...args], {
      env: {},
      stdio: ["pipe", "pipe", "pipe", statusFd]
    });
  } finally {
    closeSync(statusFd);
  }
  let stopReason = null;
  let childPid = null;
  const stop = (reason) => {
    if (stopReason)
      return;
    stopReason = reason;
    if (childPid)
      sigkill(childPid);
    sigkill(proc.pid);
  };
  const onAbort = () => stop("aborted");
  req.signal?.addEventListener("abort", onAbort, { once: true });
  if (req.signal?.aborted)
    onAbort();
  const pump = async (stream) => {
    for await (const chunk of stream) {
      capture.push(chunk);
      if (capture.total > killAt)
        stop("output");
    }
  };
  const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  let setupError = null;
  const setupDeadline = Date.now() + SETUP_TIMEOUT_MS;
  while (!stopReason && !exited()) {
    childPid = readStatus(req.statusFile).childPid;
    if (childPid)
      break;
    if (Date.now() > setupDeadline) {
      setupError = "sandbox did not start in time";
      break;
    }
    await Bun.sleep(10);
  }
  let timer;
  let watchdog;
  if (childPid && !stopReason && !setupError) {
    setupError = await applyRlimits(cfg, [...new Set([proc.pid, childPid, ...descendants(proc.pid)])], req.timeoutSec, req.rootfs !== undefined);
  }
  if (setupError) {
    stop("aborted");
  } else if (childPid && !stopReason) {
    timer = setTimeout(() => stop("timeout"), req.timeoutSec * 1000);
    watchdog = setInterval(() => {
      const total = [proc.pid, ...descendants(proc.pid)].reduce((sum, pid) => sum + residentBytes(pid), 0);
      if (total > cfg.limits.memoryBytes)
        stop("memory");
    }, WATCHDOG_INTERVAL_MS);
    try {
      proc.stdin.write("go");
      await proc.stdin.end();
    } catch {
      stop("aborted");
    }
  }
  await proc.exited;
  await pumps;
  clearTimeout(timer);
  clearInterval(watchdog);
  req.signal?.removeEventListener("abort", onAbort);
  const log = capture.text();
  if (setupError)
    return { outcome: "setup-failed", exitCode: null, log: `${setupError}
${log}` };
  if (stopReason)
    return { outcome: stopReason, exitCode: null, log };
  const { exitCode } = readStatus(req.statusFile);
  if (exitCode === null)
    return { outcome: "setup-failed", exitCode: proc.exitCode, log };
  return { outcome: "exited", exitCode, log };
}

// runner/src/source.ts
import { Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";

// runner/src/archive.ts
import { closeSync as closeSync2, existsSync as existsSync3, mkdirSync as mkdirSync3, openSync as openSync2, realpathSync as realpathSync2, symlinkSync, writeSync } from "fs";
import { dirname, resolve, sep } from "path";
var TOO_LARGE = "repository is too large for OpenCI:";
var megabytes = (bytes) => {
  const mb = bytes / (1024 * 1024);
  return mb < 10 ? Math.ceil(mb * 10) / 10 : Math.ceil(mb);
};

class ArchiveError extends Error {
}
var BLOCK = 512;
var MAX_COMPONENT = 255;
var MAX_PATH = 1024;
var MAX_DEPTH = 64;
var PER_ENTRY_TAR_OVERHEAD = 3 * BLOCK + BLOCK;
var unpackedCap = (limits) => `${TOO_LARGE} more than ${megabytes(limits.maxUnpackedBytes)} MB unpacked, over the unpacked limit`;
function cString(buf) {
  const end = buf.indexOf(0);
  return decodeUtf8(end === -1 ? buf : buf.subarray(0, end));
}
function decodeUtf8(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new ArchiveError("archive contains a non-UTF-8 name");
  }
}
function octal(buf, what) {
  if ((buf[0] ?? 0) & 128)
    throw new ArchiveError(`unsupported base-256 ${what} in tar header`);
  const text = new TextDecoder().decode(buf).replace(/\0.*$/s, "").trim();
  if (text === "")
    return 0;
  if (!/^[0-7]+$/.test(text))
    throw new ArchiveError(`invalid ${what} in tar header`);
  return Number.parseInt(text, 8);
}
function verifyChecksum(header) {
  let sum = 0;
  for (let i = 0;i < BLOCK; i++)
    sum += i >= 148 && i < 156 ? 32 : header[i] ?? 0;
  if (sum !== octal(header.subarray(148, 156), "checksum"))
    throw new ArchiveError("tar header checksum mismatch");
}
function parsePax(data) {
  const records = new Map;
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(32, pos);
    const length = Number(decodeUtf8(data.subarray(pos, space === -1 ? pos : space)));
    if (space === -1 || !Number.isInteger(length) || length <= space - pos + 1 || pos + length > data.length || data[pos + length - 1] !== 10) {
      throw new ArchiveError("malformed pax header");
    }
    const record = decodeUtf8(data.subarray(space + 1, pos + length - 1));
    const eq = record.indexOf("=");
    if (eq < 1)
      throw new ArchiveError("malformed pax record");
    records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}
function splitEntryPath(raw, isDir) {
  if (raw.length === 0 || raw.length > MAX_PATH)
    throw new ArchiveError("archive entry path has invalid length");
  if (raw.startsWith("/"))
    throw new ArchiveError(`absolute path in archive: ${raw}`);
  if (/[\\\u0000-\u001f\u007f]/.test(raw))
    throw new ArchiveError(`illegal character in archive path: ${JSON.stringify(raw)}`);
  const parts = raw.split("/");
  if (isDir && parts[parts.length - 1] === "")
    parts.pop();
  if (parts.length > MAX_DEPTH)
    throw new ArchiveError("archive path too deep");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.length > MAX_COMPONENT) {
      throw new ArchiveError(`unsafe archive path: ${raw}`);
    }
  }
  const [top, ...rel] = parts;
  return { top, rel };
}
var MAX_META_BYTES = 1024 * 1024;

class TarExtractor {
  #root;
  #limits;
  #header = new Uint8Array(BLOCK);
  #headerGot = 0;
  #body;
  #pad = 0;
  #seen = 0;
  #entries = 0;
  #bytes = 0;
  #top;
  #pendingPax;
  #pendingLongName;
  #terminated = false;
  #links = [];
  #skippedLinks = 0;
  constructor(destDir, limits) {
    this.#root = resolve(destDir);
    this.#limits = limits;
    mkdirSync3(this.#root, { recursive: true, mode: 448 });
  }
  push(chunk) {
    this.#seen += chunk.length;
    if (this.#seen > this.#limits.maxUnpackedBytes + (this.#limits.maxEntries + 2) * PER_ENTRY_TAR_OVERHEAD) {
      throw new ArchiveError(unpackedCap(this.#limits));
    }
    let i = 0;
    while (i < chunk.length && !this.#terminated) {
      const body = this.#body;
      if (body) {
        const n = Math.min(body.kind === "meta" ? body.data.length - body.got : body.left, chunk.length - i);
        if (body.kind === "file") {
          writeSync(body.fd, chunk, i, n);
          body.left -= n;
        } else if (body.kind === "meta") {
          body.data.set(chunk.subarray(i, i + n), body.got);
          body.got += n;
        } else
          body.left -= n;
        i += n;
        if ((body.kind === "meta" ? body.data.length - body.got : body.left) === 0)
          this.#finishBody(body);
        continue;
      }
      if (this.#pad > 0) {
        const n = Math.min(this.#pad, chunk.length - i);
        this.#pad -= n;
        i += n;
        continue;
      }
      const n = Math.min(BLOCK - this.#headerGot, chunk.length - i);
      this.#header.set(chunk.subarray(i, i + n), this.#headerGot);
      this.#headerGot += n;
      i += n;
      if (this.#headerGot === BLOCK) {
        this.#headerGot = 0;
        this.#onHeader(this.#header);
      }
    }
  }
  end() {
    if (!this.#terminated)
      throw new ArchiveError("truncated tar archive");
    if (this.#entries === 0)
      throw new ArchiveError("archive is empty");
    for (const { target, linkname } of this.#links) {
      const parent = realpathSync2(dirname(target));
      const inside = (p) => p === this.#root || p.startsWith(this.#root + sep);
      if (linkname.startsWith("/") || !inside(parent) || !inside(resolve(parent, linkname)) || existsSync3(target)) {
        this.#skippedLinks++;
        continue;
      }
      symlinkSync(linkname, target);
    }
    return { entries: this.#entries, bytes: this.#bytes, skippedLinks: this.#skippedLinks };
  }
  abort() {
    if (this.#body?.kind === "file")
      closeSync2(this.#body.fd);
    this.#body = undefined;
  }
  #finishBody(body) {
    this.#body = undefined;
    if (body.kind === "file")
      closeSync2(body.fd);
    else if (body.kind === "meta" && body.type === "x") {
      this.#pendingPax = parsePax(body.data);
      if (this.#pendingPax.has("size"))
        throw new ArchiveError("pax size override is not supported");
    } else if (body.kind === "meta")
      this.#pendingLongName = cString(body.data);
  }
  #startBody(size, body) {
    this.#pad = Math.ceil(size / BLOCK) * BLOCK - size;
    if (body && size > 0)
      this.#body = body;
    else if (body)
      this.#finishBody(body);
  }
  #onHeader(header) {
    if (header.every((b) => b === 0)) {
      this.#terminated = true;
      return;
    }
    verifyChecksum(header);
    const size = octal(header.subarray(124, 136), "size");
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === "g")
      return this.#startBody(size, { kind: "skip", left: size });
    if (type === "x" || type === "L") {
      if (size > MAX_META_BYTES)
        throw new ArchiveError("tar metadata record is too large");
      return this.#startBody(size, { kind: "meta", type, data: new Uint8Array(size), got: 0 });
    }
    const isDir = type === "5";
    const isFile = type === "0" || type === "\x00" || type === "7";
    const isLink = type === "2";
    if (!isDir && !isFile && !isLink)
      throw new ArchiveError(`unsupported archive entry type ${JSON.stringify(type)} (hard links, devices and fifos are rejected)`);
    const prefix = header.subarray(257, 262).every((b, i) => b === "ustar".charCodeAt(i)) ? cString(header.subarray(345, 500)) : "";
    const name = cString(header.subarray(0, 100));
    const rawPath = this.#pendingPax?.get("path") ?? this.#pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
    const linkname = this.#pendingPax?.get("linkpath") ?? cString(header.subarray(157, 257));
    this.#pendingPax = undefined;
    this.#pendingLongName = undefined;
    if (++this.#entries > this.#limits.maxEntries) {
      throw new ArchiveError(`${TOO_LARGE} more than ${this.#limits.maxEntries} files, over the file-count limit`);
    }
    const { top: entryTop, rel } = splitEntryPath(rawPath, isDir);
    this.#top ??= entryTop;
    if (entryTop !== this.#top)
      throw new ArchiveError("archive must contain a single top-level directory");
    if (rel.length === 0) {
      if (!isDir)
        throw new ArchiveError("top-level archive entry must be a directory");
      return this.#startBody(size, { kind: "skip", left: size });
    }
    const target = resolve(this.#root, ...rel);
    if (!target.startsWith(this.#root + sep))
      throw new ArchiveError(`archive path escapes destination: ${rawPath}`);
    try {
      if (isDir) {
        mkdirSync3(target, { recursive: true, mode: 493 });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (isLink) {
        if (linkname === "" || linkname.length > MAX_PATH || /[\u0000]/.test(linkname))
          throw new ArchiveError(`invalid symlink target: ${rawPath}`);
        mkdirSync3(dirname(target), { recursive: true, mode: 493 });
        this.#links.push({ target, linkname });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (size > this.#limits.maxFileBytes) {
        throw new ArchiveError(`${TOO_LARGE} ${rawPath} is ${megabytes(size)} MB, over the ${megabytes(this.#limits.maxFileBytes)} MB per-file limit`);
      }
      this.#bytes += size;
      if (this.#bytes > this.#limits.maxUnpackedBytes)
        throw new ArchiveError(unpackedCap(this.#limits));
      mkdirSync3(dirname(target), { recursive: true, mode: 493 });
      const executable = (octal(header.subarray(100, 108), "mode") & 73) !== 0;
      const fd = openSync2(target, "wx", executable ? 493 : 420);
      this.#startBody(size, { kind: "file", fd, left: size, path: rawPath });
    } catch (e) {
      if (e instanceof ArchiveError)
        throw e;
      throw new ArchiveError(`cannot extract ${rawPath}: ${e.message}`);
    }
  }
}

// runner/src/source.ts
class SourceError extends Error {
}
var OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
var REPO = /^[A-Za-z0-9._-]{1,100}$/;
var SHA = /^[0-9a-f]{40}$/;
var FETCH_TIMEOUT_MS = 180000;
function parseRepoRef(repo, sha) {
  const [owner, name, ...extra] = repo.split("/");
  if (!owner || !name || extra.length > 0 || !OWNER.test(owner) || !REPO.test(name) || name === "." || name === "..") {
    throw new SourceError(`invalid repository reference: ${JSON.stringify(repo)}`);
  }
  if (!SHA.test(sha))
    throw new SourceError("sha must be a full 40-character lowercase hex commit id");
  return { owner, name, sha };
}
async function* chunks(body) {
  const reader = body.getReader();
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
async function fetchArchive(cfg, ref, destDir) {
  const url = `${cfg.archiveBase}/${ref.owner}/${ref.name}/tar.gz/${ref.sha}`;
  const maxBytes = cfg.limits.maxArchiveBytes;
  let res;
  try {
    res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { "user-agent": "openci-runner" } });
  } catch (e) {
    throw new SourceError(`source download failed: ${e.message}`);
  }
  if (res.status !== 200 || !res.body)
    throw new SourceError(`source download returned HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new SourceError(`${TOO_LARGE} ${megabytes(declared)} MB compressed, over the ${megabytes(maxBytes)} MB download limit`);
  }
  const extractor = new TarExtractor(destDir, cfg.limits);
  let received = 0;
  const capped = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.byteLength;
      if (received > maxBytes)
        done(new SourceError(`${TOO_LARGE} more than ${megabytes(maxBytes)} MB compressed, over the download limit`));
      else
        done(null, chunk);
    }
  });
  const sink = new Writable({
    write(chunk, _encoding, done) {
      try {
        extractor.push(chunk);
        done();
      } catch (e) {
        done(e);
      }
    }
  });
  try {
    await pipeline(Readable.from(chunks(res.body)), capped, createGunzip(), sink);
    extractor.end();
  } catch (e) {
    if (e instanceof SourceError || e instanceof ArchiveError)
      throw e;
    const code = e.code;
    if (typeof code === "string" && code.startsWith("Z_"))
      throw new ArchiveError(`archive is not valid gzip: ${e.message}`);
    throw new SourceError(`source download failed: ${e.message}`);
  } finally {
    extractor.abort();
  }
}

// runner/src/job.ts
var NOTE = "[openci-runner]";
function withNote(status, log, note) {
  return { status, log: `${log}${log === "" || log.endsWith(`
`) ? "" : `
`}${NOTE} ${note}
` };
}
function toJobResult(result, timeoutSec, memoryBytes) {
  switch (result.outcome) {
    case "exited":
      return { status: result.exitCode === 0 ? "passed" : "failed", log: result.log };
    case "timeout":
      return withNote("failed", result.log, `timed out after ${timeoutSec}s`);
    case "memory":
      return withNote("failed", result.log, `memory limit of ${memoryBytes} bytes exceeded`);
    case "output":
      return withNote("failed", result.log, "output limit exceeded");
    case "aborted":
      return withNote("error", result.log, "worker aborted the job");
    case "setup-failed":
      return withNote("error", result.log, "sandbox setup failed");
  }
}

// runner/src/command-job.ts
async function runCommandJob(cfg, job) {
  if (!cfg.rootfs)
    return withNote("error", "", "OPENCI_ROOTFS is not set, so command mode cannot run");
  const proxySocket = cfg.proxy ? join4(job.jobDir, "proxy.sock") : null;
  let relay = null;
  try {
    const rootfs = await prepareRootfs({ jobDir: job.jobDir, rootfs: cfg.rootfs, runtimes: cfg.runtimes, bunBinary: process.execPath, proxySocket, limits: cfg.limits });
    if (cfg.proxy && proxySocket)
      relay = await startProxyRelay(proxySocket, cfg.proxy);
    const result = await runInSandbox({ bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits }, { srcDir: job.srcDir, statusFile: join4(job.jobDir, "status.jsonl"), argv: ["/bin/bash", `${SANDBOX_HELPERS}/entry.sh`, job.command], timeoutSec: job.timeoutSec, signal: job.signal, rootfs });
    return toJobResult(result, job.timeoutSec, cfg.limits.memoryBytes);
  } finally {
    await relay?.stop();
  }
}

// runner/src/scan.ts
import { readFileSync as readFileSync4 } from "fs";
import { basename, extname, join as join5 } from "path";
var CONTENT_RULES = [
  { rule: "mining:stratum-url", pattern: /stratum2?\+(?:tcp|ssl|tls):\/\//i },
  { rule: "mining:miner-software", pattern: /\b(?:xmrig|cpuminer(?:-multi|-opt)?|cgminer|bfgminer|ethminer|nbminer|phoenixminer|lolminer|minerd|cryptonight|coinhive|coin-hive|cryptoloot|jsecoin)\b/i },
  { rule: "mining:donate-level", pattern: /--donate-level|donate-level/i },
  { rule: "mining:pool-domain", pattern: /\b(?:minexmr|supportxmr|nanopool|f2pool|2miners|hashvault|moneroocean|ethermine|unmineable)\.(?:com|org|net|to|io)\b/i },
  { rule: "mining:monero-address", pattern: /\b4[0-9AB][1-9A-HJ-NP-Za-km-z]{93}\b/ },
  { rule: "proxy:bandwidth-resale", pattern: /\b(?:honeygain|repocket|peer2profit|packetstream|earnapp|traffmonetizer|proxyrack|iproyal)\b/i },
  { rule: "proxy:tunnel-or-proxy-server", pattern: /\b(?:3proxy|shadowsocks|v2ray|xray-core|trojan-go|hysteria2?|frpc|frps|ngrok|rathole|proxychains)\b/i },
  { rule: "proxy:open-proxy-tooling", pattern: /\bopen[\s_-]*proxy[\s_-]*(?:list|scanner|checker)\b|\bproxy[\s_-]*(?:scraper|checker)\b/i },
  { rule: "spam:bulk-sender", pattern: /\b(?:mass|bulk)[\s_-]*(?:e-?mail|mail|sms)[\s_-]*(?:sender|mailer|blaster|spammer)\b/i },
  { rule: "spam:bomber-or-harvester", pattern: /\b(?:e-?mail|sms|mail)[\s_-]*(?:spammer|bomber|bomb|flooder|harvester)\b/i },
  { rule: "spam:spam-tool", pattern: /\bspam[\s_-]*(?:bot|tool|sender|kit)\b|\b(?:fake|bot)[\s_-]*(?:followers|likes|subscribers|views)\b/i }
];
var MINER_FILE_NAME = /(?:^|[_.-])(?:xmrig|minerd|cpuminer)/i;
var DOC_EXTENSIONS = new Set([".md", ".markdown", ".rst", ".txt", ".adoc"]);
var ELF_MAGIC = "\x7FELF";
var BINARY_SNIFF_BYTES = 8000;
var MAX_FINDINGS = 10;
function scanTree(root, files) {
  const findings = [];
  for (const file of files) {
    if (findings.length >= MAX_FINDINGS)
      break;
    if (MINER_FILE_NAME.test(basename(file.path)))
      findings.push({ rule: "mining:miner-file-name", path: file.path });
    const text = readFileSync4(join5(root, file.path), "latin1");
    if (file.executable && text.startsWith(ELF_MAGIC))
      findings.push({ rule: "binary:prebuilt-executable", path: file.path });
    if (DOC_EXTENSIONS.has(extname(file.path).toLowerCase()) || text.slice(0, BINARY_SNIFF_BYTES).includes("\x00"))
      continue;
    const hit = CONTENT_RULES.find(({ pattern }) => pattern.test(text));
    if (hit)
      findings.push({ rule: hit.rule, path: file.path });
  }
  return findings;
}

// runner/src/tree.ts
import { readdirSync as readdirSync3, statSync as statSync2 } from "fs";
import { join as join6 } from "path";
function listTree(root, dir = "") {
  const files = [];
  for (const entry of readdirSync3(join6(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymbolicLink())
      continue;
    if (entry.isDirectory())
      files.push(...listTree(root, path));
    else
      files.push({ path, executable: (statSync2(join6(root, path)).mode & 73) !== 0 });
  }
  return files;
}

// runner/src/batch-job.ts
var BATCH_USAGE = "usage: bun src/batch.ts owner/repo SHA timeoutSec";
function parseBatchArgs(argv, maxTimeoutSec) {
  const [repo, sha, timeout, ...extra] = argv;
  if (repo === undefined || sha === undefined || timeout === undefined || extra.length > 0)
    throw new SourceError(BATCH_USAGE);
  const timeoutSec = /^[0-9]{1,6}$/.test(timeout) ? Number(timeout) : 0;
  if (timeoutSec < 1 || timeoutSec > maxTimeoutSec)
    throw new SourceError(`timeoutSec must be an integer in 1..${maxTimeoutSec}`);
  return { ref: parseRepoRef(repo, sha), timeoutSec };
}
function testTimeoutSec(requestedSec, jobBudgetSec, elapsedSec) {
  return jobBudgetSec > 0 ? Math.min(requestedSec, Math.floor(jobBudgetSec - elapsedSec)) : requestedSec;
}
var NO_LAYOUT = "no-tests: nothing to run. Add .openci.yml with `command: <shell command>` at the repository root (auto-detection needs go.mod, or package.json with test/*.js or *.test.js, or test*.py under src/ or tests/)";
function removeJobDir(dir) {
  try {
    rmSync2(dir, { recursive: true, force: true });
  } catch {
    const reopen = (path) => {
      chmodSync2(path, 448);
      for (const entry of readdirSync4(path, { withFileTypes: true }))
        if (entry.isDirectory())
          reopen(join7(path, entry.name));
    };
    reopen(dir);
    rmSync2(dir, { recursive: true, force: true });
  }
}
async function runProject(cfg, plan, root, job) {
  const sandbox = { bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits, toolchain: toolchainFor(plan.ecosystem, root, cfg.limits) };
  const result = toJobResult(await runInSandbox(sandbox, { ...job, argv: plan.argv }), job.timeoutSec, cfg.limits.memoryBytes);
  const passed = passedTests(plan.ecosystem, result.log);
  if (result.status === "passed" && passed !== null && passed < 1)
    return withNote("failed", result.log, "no passing tests were executed");
  return result;
}
async function runBatchJob(cfg, req, signal) {
  let jobDir;
  const started = performance.now();
  try {
    const dir = jobDir = mkdtempSync2(join7(cfg.workDir, "job-"));
    const srcDir = join7(dir, "src");
    await fetchArchive(cfg, req.ref, srcDir);
    const files = listTree(srcDir);
    const findings = scanTree(srcDir, files);
    const scanNote = findings.length > 0 ? `[openci-runner] policy scan findings (recorded, not blocking): ${findings.map((f) => `${f.rule} in ${f.path}`).join("; ")}
` : "";
    const noted = (r) => scanNote ? { ...r, log: scanNote + r.log } : r;
    const command = chooseCommand(srcDir, files, req.command);
    let run;
    if (command !== null) {
      run = (timeoutSec) => runCommandJob(cfg, { jobDir: dir, srcDir, command, timeoutSec, signal });
    } else {
      const plan = detectProject(files);
      if (!plan)
        return noted(withNote("error", "", NO_LAYOUT));
      const root = cfg.runtimes[plan.ecosystem];
      if (!root)
        return noted(withNote("error", "", `${RUNTIME_SPECS[plan.ecosystem].variable} is not set, so ${plan.ecosystem} projects cannot run`));
      run = (timeoutSec) => runProject(cfg, plan, root, { statusFile: join7(dir, "status.jsonl"), srcDir, timeoutSec, signal });
    }
    const elapsedSec = (performance.now() - started) / 1000;
    const timeoutSec = testTimeoutSec(req.timeoutSec, cfg.jobBudgetSec, elapsedSec);
    if (timeoutSec < 1) {
      return noted(withNote("error", "", `${TOO_LARGE} downloading and unpacking took ${Math.round(elapsedSec)}s of the ${cfg.jobBudgetSec}s job budget`));
    }
    return noted(await run(timeoutSec));
  } catch (e) {
    return withNote("error", "", e.message);
  } finally {
    if (jobDir)
      removeJobDir(jobDir);
  }
}

// runner/src/config.ts
import { existsSync as existsSync4, mkdirSync as mkdirSync4, readFileSync as readFileSync5, realpathSync as realpathSync3, statSync as statSync3 } from "fs";
import { isAbsolute, join as join8 } from "path";
import { tmpdir } from "os";
class ConfigError extends Error {
}
var MB = 1024 * 1024;
function intEnv(env, key, def, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === "")
    return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${key} must be an integer in ${min}..${max}`);
  return n;
}
function parseBase(raw, key) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${key} is not a valid URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new ConfigError(`${key} must be https (http only for loopback)`);
  if (url.username || url.password || url.search || url.hash)
    throw new ConfigError(`${key} must not contain credentials, query or fragment`);
  return url.href.replace(/\/+$/, "");
}
function requireExecutable(path, key) {
  if (!isAbsolute(path) || !existsSync4(path))
    throw new ConfigError(`${key} must be an absolute path to an existing binary`);
  return path;
}
function prepareWorkDir(path) {
  mkdirSync4(path, { recursive: true, mode: 448 });
  const st = statSync3(path);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 63) !== 0) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} must be a directory owned by this user with mode 0700`);
  }
  return realpathSync3(path);
}
function runtimeRoot(raw, key, executable) {
  if (!isAbsolute(raw) || !existsSync4(join8(raw, "bin", executable))) {
    throw new ConfigError(`${key} must be an absolute runtime root containing bin/${executable}`);
  }
  return realpathSync3(raw);
}
function rootfsDir(raw) {
  if (!isAbsolute(raw) || !existsSync4(join8(raw, "bin", "bash")))
    throw new ConfigError("OPENCI_ROOTFS must be an absolute path to an extracted Debian root containing bin/bash");
  return realpathSync3(raw);
}
function proxyTarget(env) {
  const url = env.OPENCI_PROXY_URL;
  const token = env.OPENCI_PROXY_TOKEN;
  if (!url || !token)
    return null;
  const match = /^tls:\/\/([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/.exec(url);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535)
    throw new ConfigError("OPENCI_PROXY_URL must look like tls://host:port");
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(token))
    throw new ConfigError("OPENCI_PROXY_TOKEN has an invalid format");
  return { host: match[1], port, token };
}
function loadSandboxEnv(env) {
  const uid = process.getuid?.() ?? 0;
  const memoryMb = intEnv(env, "OPENCI_MEM_MB", 2048, 256, 65536);
  return {
    bwrapPath: requireExecutable(env.OPENCI_BWRAP || "/usr/bin/bwrap", "OPENCI_BWRAP"),
    prlimitPath: requireExecutable(env.OPENCI_PRLIMIT || "/usr/bin/prlimit", "OPENCI_PRLIMIT"),
    workDir: prepareWorkDir(env.OPENCI_WORK_DIR || join8(tmpdir(), `openci-runner-${uid}`)),
    archiveBase: parseBase(env.OPENCI_ARCHIVE_BASE || "https://codeload.github.com", "OPENCI_ARCHIVE_BASE"),
    limits: {
      maxArchiveBytes: intEnv(env, "OPENCI_MAX_ARCHIVE_MB", 20, 1, 1024) * MB,
      maxUnpackedBytes: intEnv(env, "OPENCI_MAX_UNPACKED_MB", 100, 1, 4096) * MB,
      maxFileBytes: intEnv(env, "OPENCI_MAX_FILE_MB", 20, 1, 1024) * MB,
      maxEntries: intEnv(env, "OPENCI_MAX_ENTRIES", 5000, 1, 1e5),
      maxTimeoutSec: intEnv(env, "OPENCI_MAX_TIMEOUT_SEC", 600, 1, 3600),
      memoryBytes: memoryMb * MB,
      maxProcs: intEnv(env, "OPENCI_MAX_PROCS", 256, 16, 4096),
      maxLogBytes: intEnv(env, "OPENCI_MAX_LOG_KB", 256, 4, 4096) * 1024,
      tmpBytes: intEnv(env, "OPENCI_TMP_MB", 1024, 64, 20480) * MB,
      cpus: intEnv(env, "OPENCI_CPUS", 4, 1, 64)
    }
  };
}
function loadBatchConfig(env) {
  const runtimes = {};
  for (const [ecosystem, { variable, executable }] of Object.entries(RUNTIME_SPECS)) {
    const raw = env[variable];
    if (raw)
      runtimes[ecosystem] = runtimeRoot(raw, variable, executable);
  }
  return {
    ...loadSandboxEnv(env),
    runtimes,
    jobBudgetSec: intEnv(env, "OPENCI_JOB_BUDGET_SEC", 0, 0, 3600),
    rootfs: env.OPENCI_ROOTFS ? rootfsDir(env.OPENCI_ROOTFS) : null,
    proxy: proxyTarget(env)
  };
}

// runner/src/batch.ts
var shutdown = new AbortController;
for (const sig of ["SIGTERM", "SIGINT"])
  process.once(sig, () => shutdown.abort());
async function run2() {
  try {
    const cfg = loadBatchConfig(process.env);
    const req = { ...parseBatchArgs(process.argv.slice(2), cfg.limits.maxTimeoutSec), command: decodeCommandB64(process.env.OPENCI_COMMAND_B64) };
    return await runBatchJob(cfg, req, shutdown.signal);
  } catch (e) {
    return withNote("error", "", e.message);
  }
}
await Bun.write(Bun.stdout, `${JSON.stringify(await run2())}
`);
process.exit(0);
