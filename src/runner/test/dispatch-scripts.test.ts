import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GO_TEST_ARGV } from "../src/project.ts";
import type { Limits } from "../src/config.ts";
import { NESTED_LAYER, type RootfsLayout } from "../src/rootfs.ts";
import { buildBwrapArgs, buildRootfsBwrapArgs } from "../src/sandbox.ts";
import { goToolchain } from "../src/toolchain.ts";

const SCRIPTS = resolve(import.meta.dir, "../../dispatch/public/openci");
const limits: Limits = { maxArchiveBytes: 1, maxUnpackedBytes: 1, maxFileBytes: 1, maxEntries: 1, maxTimeoutSec: 60, memoryBytes: 1 << 30, maxProcs: 128, maxLogBytes: 4096, tmpBytes: 1 << 26, cpus: 2 };

async function sh(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { env: { PATH: process.env.PATH as string, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

describe("dispatch scripts", () => {
  test("every shell script parses", async () => {
    for (const script of ["run.sh", "sandbox.sh", "docker-shim.sh", "provision.sh"]) {
      const { code, stderr } = await sh(["bash", "-n", join(SCRIPTS, script)]);
      expect({ script, code, stderr }).toEqual({ script, code: 0, stderr: "" });
    }
  });

  test("provision.sh pins the Debian root by sha256 next to the other runtimes", () => {
    const text = readFileSync(join(SCRIPTS, "provision.sh"), "utf8");
    expect(text).toMatch(/^DEBIAN_URL=https:\/\/raw\.githubusercontent\.com\/debuerreotype\/docker-debian-artifacts\/[0-9a-f]{40}\/bookworm\/slim\/oci\/blobs\/rootfs\.tar\.gz$/m);
    expect(text).toMatch(/^DEBIAN_SUM=sha256:[0-9a-f]{64}$/m);
    expect(text).toContain('fetch_root debian "$DEBIAN_URL" "$DEBIAN_SUM" 0');
  });

  test("provision.sh stops the sibling fetches when one fetch fails", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-provision-")));
    const stub = join(dir, "stub");
    const dest = join(dir, "dest");
    const pidsFile = join(dir, "pids");
    mkdirSync(stub);
    mkdirSync(dest);
    writeFileSync(
      join(stub, "curl"),
      `#!/bin/bash\nprintf '%s %s\\n' "$$" "$*" >> "${pidsFile}"\ncase "$*" in\n  *bun-linux-x64*) sleep 0.3; exit 7 ;;\n  *) exec sleep 10 ;;\nesac\n`,
    );
    chmodSync(join(stub, "curl"), 0o755);
    try {
      const started = Date.now();
      const { code } = await sh(["bash", join(SCRIPTS, "provision.sh"), dest], { PATH: `${stub}:${process.env.PATH as string}` });
      const elapsed = Date.now() - started;
      expect(code).toBe(7);
      const pids = readFileSync(pidsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line.split(" ")[0]));
      expect(pids).toHaveLength(5);
      const alive = pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      expect({ alive, fast: elapsed < 5000 }).toEqual({ alive: [], fast: true });
    } finally {
      try {
        for (const line of readFileSync(pidsFile, "utf8").trim().split("\n")) {
          try {
            process.kill(Number(line.split(" ")[0]), "SIGKILL");
          } catch {}
        }
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provision.sh still unpacks every runtime and adds host libraries when all fetches succeed", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-provision-")));
    const stub = join(dir, "stub");
    const dest = join(dir, "dest");
    const lib = join(dir, "lib");
    mkdirSync(stub);
    mkdirSync(dest);
    mkdirSync(lib);
    writeFileSync(join(lib, "libc.so.6"), "libc");
    writeFileSync(join(lib, "ld-linux-x86-64.so.2"), "ld");
    writeFileSync(
      join(stub, "curl"),
      `#!/bin/bash\nout=\nwhile (($#)); do\n  case "$1" in\n    --output) out=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\nprintf archive > "$out"\n`,
    );
    // Like the real tools, these read their whole input: one that exits first ends provision.sh's printf with SIGPIPE.
    for (const name of ["sha256sum", "sha512sum"]) writeFileSync(join(stub, name), "#!/bin/bash\ncat >/dev/null\n");
    writeFileSync(
      join(stub, "ldd"),
      `#!/bin/bash\nprintf '%s (0x0)\\n' "${lib}/libc.so.6" "${lib}/ld-linux-x86-64.so.2"\n`,
    );
    writeFileSync(
      join(stub, "tar"),
      `#!/bin/bash\ntarget=\nwhile (($#)); do\n  case "$1" in\n    -C) target=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\nmkdir -p "$target/bin"\ntouch "$target/bin/node" "$target/bin/python3"\n`,
    );
    for (const name of ["curl", "sha256sum", "sha512sum", "ldd", "tar"]) chmodSync(join(stub, name), 0o755);
    try {
      const { code, stderr } = await sh(["bash", join(SCRIPTS, "provision.sh"), dest], { PATH: `${stub}:${process.env.PATH as string}` });
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      for (const name of ["bun", "debian", "go", "node", "python"]) expect(readdirSync(join(dest, name))).toContain("bin");
      for (const name of ["node", "python"]) expect(readdirSync(join(dest, name, "lib")).filter((file) => file !== "node_modules").sort()).toEqual(["ld-linux-x86-64.so.2", "libc.so.6"]);
      // npm's built-in config: global packages go to the writable /usr/local, not into the read-only runtime.
      expect(readFileSync(join(dest, "node/lib/node_modules/npm/npmrc"), "utf8")).toBe("prefix=/usr/local\n");
      expect(existsSync(join(dest, "downloads"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("run.sh input validation", () => {
  const BASE = {
    OPENCI_REPO: "example/demo",
    OPENCI_SHA: "0123456789abcdef0123456789abcdef01234567",
    OPENCI_RUN_ID: "01234567-89ab-cdef-0123-456789abcdef",
    OPENCI_TIMEOUT_SEC: "10800",
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: "1",
  };

  /** Sources run.sh (which only defines functions then) and calls validate_inputs; the report marker's JSON is decoded. */
  async function validate(env: Record<string, string>): Promise<{ code: number; message: string | null; raw: string }> {
    const { code, stdout, stderr } = await sh(["bash", "-c", `source "${join(SCRIPTS, "run.sh")}" && validate_inputs`], { ...BASE, ...env });
    const marker = /^OPENCI_REPORT:(.+)$/m.exec(stdout);
    const message = marker ? (JSON.parse(Buffer.from(marker[1] as string, "base64").toString()) as { log: string }).log : null;
    return { code, message, raw: stdout + stderr };
  }

  test("the baseline and the optional inputs, empty or filled, are accepted", async () => {
    const accepted: Array<Record<string, string>> = [{}, { OPENCI_COMMAND_B64: "", OPENCI_PROXY_TOKEN: "" }, { OPENCI_COMMAND_B64: Buffer.from("make test").toString("base64"), OPENCI_PROXY_TOKEN: "AbC.def_123-xyz" }, { OPENCI_COMMAND_B64: "A".repeat(8192) }, { OPENCI_PROXY_TOKEN: "t".repeat(256) }, { OPENCI_JOB_B64: "" }, { OPENCI_JOB_B64: "A".repeat(32768) }, { OPENCI_JOB_B64: Buffer.from(JSON.stringify({ file: ".github/workflows/ci.yml", job: "test", matrix: {}, event: { name: "push", action: "", headRef: "", baseRef: "" } })).toString("base64") }];
    for (const extra of accepted) {
      expect(await validate(extra), JSON.stringify(extra).slice(0, 80)).toMatchObject({ code: 0, message: null });
    }
  });

  test("a command outside the base64 charset or over 8192 characters is rejected", async () => {
    for (const bad of ["not base64!", "abc$(id)", "YQ=a", "A".repeat(8193), "YQ==\nYQ=="]) {
      expect(await validate({ OPENCI_COMMAND_B64: bad }), bad.slice(0, 20)).toMatchObject({ code: 1, message: "invalid command_b64 input" });
    }
  });

  test("a job_b64 outside the base64 charset or over 32768 characters is rejected", async () => {
    for (const bad of ["not base64!", "abc$(id)", "YQ=a", "A".repeat(32769), "YQ==\nYQ==", "A".repeat(32768) + "\n"]) {
      expect(await validate({ OPENCI_JOB_B64: bad }), bad.slice(0, 20)).toMatchObject({ code: 1, message: "invalid job_b64 input" });
    }
  });

  test("job_b64 together with command_b64 is rejected", async () => {
    const both = { OPENCI_JOB_B64: "A".repeat(4), OPENCI_COMMAND_B64: Buffer.from("make test").toString("base64") };
    expect(await validate(both)).toMatchObject({ code: 1, message: "job_b64 and command_b64 cannot both be set" });
  });

  test("ci.yml declares the optional job_b64 input and passes it to run.sh as OPENCI_JOB_B64", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(SCRIPTS, "../.github/workflows/ci.yml"), "utf8")) as {
      on: { workflow_dispatch: { inputs: Record<string, { required?: boolean; default?: string; type?: string }> } };
      jobs: { openci: { steps: Array<{ name: string; env?: Record<string, string> }> } };
    };
    expect(workflow.on.workflow_dispatch.inputs.job_b64).toMatchObject({ required: false, default: "", type: "string" });
    const step = workflow.jobs.openci.steps.find(({ name }) => name === "Run tests in the sandbox");
    expect(step?.env?.OPENCI_JOB_B64).toBe("${{ inputs.job_b64 }}");
  });

  test("a token outside [A-Za-z0-9._-] or over 256 characters is rejected without being echoed", async () => {
    for (const bad of ["has space", "semi;colon", "quote\"", "t".repeat(257), "new\nline"]) {
      const result = await validate({ OPENCI_PROXY_TOKEN: bad });
      expect(result, bad.slice(0, 20)).toMatchObject({ code: 1, message: "invalid proxy_token input" });
      expect(result.raw).not.toContain(bad);
    }
  });

  test("the timeout limit is 10800 seconds", async () => {
    for (const bad of ["10801", "99999", "100000", "0", "01"]) {
      expect(await validate({ OPENCI_TIMEOUT_SEC: bad }), bad).toMatchObject({ code: 1, message: "invalid timeout_sec input" });
    }
    expect(await validate({ OPENCI_TIMEOUT_SEC: "3600" })).toMatchObject({ code: 0, message: null });
  });

  test("the proxy address is a constant of the script, never taken from the environment", async () => {
    const { code, stdout } = await sh(["bash", "-c", `source "${join(SCRIPTS, "run.sh")}" && printf '%s' "$OPENCI_PROXY_URL"`], { OPENCI_PROXY_URL: "tls://attacker.example:1" });
    expect({ code, stdout }).toEqual({ code: 0, stdout: "tls://proxy.openci.network:8443" });
    expect(readFileSync(join(SCRIPTS, "run.sh"), "utf8")).toContain('OPENCI_PROXY_URL="$OPENCI_PROXY_URL"');
    expect(readFileSync(join(SCRIPTS, "run.sh"), "utf8")).toMatch(/^OPENCI_NETWORK=direct$/m);
    expect(readFileSync(join(SCRIPTS, "run.sh"), "utf8")).toContain('OPENCI_NETWORK="$OPENCI_NETWORK"');
  });
});

describe("run.sh bubblewrap check", () => {
  let dir: string;
  let bin: string;
  let log: string;

  const writeTool = (name: string, body: string): void => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/bash\n${body}`);
    chmodSync(path, 0o755);
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-bwrap-")));
    bin = join(dir, "bin");
    log = join(dir, "calls.log");
    mkdirSync(bin);
    writeFileSync(log, "");
    // PATH contains only stubs, so the host's real bwrap/apt-get/sudo cannot affect the outcome.
    writeTool("dirname", 'printf \'%s\\n\' "${1%/*}"\n');
    writeTool("id", 'if [[ $1 == -u ]]; then printf \'%s\\n\' "${FAKE_UID:-1000}"; else exit 1; fi\n');
    writeTool("sudo", 'printf \'sudo %s\\n\' "$*" >>"$FAKE_LOG"\nif [[ $1 == -n && $2 == true ]]; then exit "${FAKE_SUDO_OK:-1}"; fi\nwhile [[ $# -gt 0 && $1 == -* ]]; do shift; done\nexec "$@"\n');
    writeTool("timeout", 'printf \'timeout %s\\n\' "$*" >>"$FAKE_LOG"\nshift\nexec "$@"\n');
    writeTool("env", 'while [[ $1 == *=* ]]; do shift; done\nexec "$@"\n');
    writeTool("setsid", 'exec "$@"\n');
    const chmod = Bun.which("chmod") ?? "/bin/chmod";
    writeTool("apt-get", `printf 'apt-get %s\\n' "$*" >>"$FAKE_LOG"\nif [[ \${FAKE_APT_FAIL:-0} == 1 ]]; then exit 100; fi\nif [[ $* == *install* && $* == *bubblewrap* ]]; then\n  printf '#!/bin/bash\\nexit 0\\n' >"$FAKE_BIN/bwrap"\n  ${chmod} 755 "$FAKE_BIN/bwrap"\nfi\nexit 0\n`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function check(env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string; log: string }> {
    const bash = Bun.which("bash") ?? "/bin/bash";
    const proc = Bun.spawn([bash, "-c", `source "${join(SCRIPTS, "run.sh")}" && ensure_bwrap && printf 'continued\\n'`], { env: { PATH: bin, FAKE_LOG: log, FAKE_BIN: bin, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr, log: readFileSync(log, "utf8") };
  }

  test("already-present bwrap skips apt-get", async () => {
    writeTool("bwrap", "exit 0\n");
    const result = await check();
    expect(result).toMatchObject({ code: 0, stdout: "openci: bwrap=already-present\ncontinued\n", stderr: "" });
    expect(result.log).toBe("");
  });

  test("root installs bubblewrap and logs installed", async () => {
    const result = await check({ FAKE_UID: "0" });
    expect(result).toMatchObject({ code: 0, stdout: "openci: bwrap=installed\ncontinued\n", stderr: "" });
    expect(result.log).toContain("apt-get install -y -qq --no-install-recommends bubblewrap");
    expect(result.log).not.toContain("sudo");
  });

  test("passwordless sudo installs bubblewrap through sudo, keeping the proxy environment", async () => {
    const result = await check({ FAKE_UID: "1000", FAKE_SUDO_OK: "0" });
    expect(result).toMatchObject({ code: 0, stdout: "openci: bwrap=installed\ncontinued\n", stderr: "" });
    expect(result.log).toContain("sudo -n true");
    // An egress-only runner host reaches the Debian mirror only through http(s)_proxy, so sudo must pass it on (#139).
    expect(result.log).toContain("sudo -n --preserve-env=http_proxy,https_proxy,HTTP_PROXY,HTTPS_PROXY,no_proxy,NO_PROXY env DEBIAN_FRONTEND=noninteractive apt-get install");
  });

  test("no root or sudo skips the install and the run continues", async () => {
    const result = await check({ FAKE_UID: "1000", FAKE_SUDO_OK: "1" });
    expect(result).toMatchObject({ code: 0, stdout: "openci: bwrap=skipped\ncontinued\n", stderr: "" });
    expect(result.log).toBe("sudo -n true\n");
  });

  test("a failed install logs failed and the run continues", async () => {
    const result = await check({ FAKE_UID: "0", FAKE_APT_FAIL: "1" });
    expect(result).toMatchObject({ code: 0, stdout: "openci: bwrap=failed\ncontinued\n", stderr: "" });
    expect(result.log).toContain("apt-get install");
    expect(result.log).toContain("apt-get update");
  });
});

describe("run.sh work directory", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-workdir-")));
    for (const sub of ["bin", "scripts", "data", "home", "ram"]) mkdirSync(join(dir, sub));
    copyFileSync(join(SCRIPTS, "run.sh"), join(dir, "scripts/run.sh"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs choose_work_dir with a df that reports `disks` (directory name to "type freeMb"); returns WORK and the clean-up link. */
  async function choose(disks: Record<string, string>, ...candidates: string[]): Promise<{ work: string; link: string }> {
    const { code, stdout, stderr } = await chooseWith({ OPENCI_VISIBILITY: "public" }, disks, ...candidates);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const [work = "", link = "", runtimes] = stdout.split("\n");
    expect(runtimes).toBe(`${work}/runtimes`);
    return { work, link };
  }
  async function chooseWith(env: Record<string, string>, disks: Record<string, string>, ...candidates: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const cases = Object.entries(disks).map(([name, value]) => `  ${join(dir, name)}) set -- ${value} ;;\n`).join("");
    writeFileSync(join(dir, "bin/df"), `#!/bin/bash\ncase "${"$"}{@: -1}" in\n${cases}esac\nprintf 'Filesystem Type 1M-blocks Used Available Capacity Mounted\\nx %s 9 9 %s 9%% /\\n' "$1" "$2"\n`);
    chmodSync(join(dir, "bin/df"), 0o755);
    return sh(["bash", "-c", `source "${join(dir, "scripts/run.sh")}" && choose_work_dir "$@" && printf '%s\n%s\n%s' "$WORK" "$(readlink -f "$OPENCI_DIR/work")" "$RUNTIMES"`, "_", ...candidates.map((name) => join(dir, name))], { PATH: `${join(dir, "bin")}:${process.env.PATH as string}`, ...env });
  }

  test("a runner on a RAM disk works on the roomiest real disk, and the clean-up link leads there", async () => {
    const { work, link } = await choose({ scripts: "tmpfs 4145", data: "ext4 15875", home: "ext4 10279", ram: "tmpfs 99999" }, "home", "data", "ram", "missing");
    expect(work.startsWith(join(dir, "data/openci."))).toBe(true);
    expect(link).toBe(work);
  });

  test("a disk mounted noexec is passed over: the job's programs could not start there", async () => {
    writeFileSync(join(dir, "bin/findmnt"), `#!/bin/bash\n[[ "${"$"}{@: -1}" == */data ]] && echo rw,nosuid,noexec || echo rw,relatime\n`, { mode: 0o755 });
    const { work } = await choose({ scripts: "tmpfs 4145", data: "ext4 15875", home: "ext4 10279" }, "data", "home");
    expect(work.startsWith(join(dir, "home/openci."))).toBe(true);
  });

  test("only a job whose server says it is public moves from a RAM disk to a real one (issue #536)", async () => {
    const disks = { scripts: "tmpfs 4145", data: "ext4 15875" };
    expect((await chooseWith({ OPENCI_VISIBILITY: "public" }, disks, "data")).stdout).toStartWith(join(dir, "data/openci."));
    rmSync(join(dir, "scripts/work"));
    for (const name of readdirSync(join(dir, "data"))) rmSync(join(dir, "data", name), { recursive: true });
    // The workflow passes an input that was not given as an empty value.
    for (const visibility of [undefined, "", "private", "unknown", "Public", "yes", " "]) {
      const { code, stdout } = await chooseWith(visibility === undefined ? {} : { OPENCI_VISIBILITY: visibility }, disks, "data");
      expect({ visibility, code, work: stdout.split("\n")[0] }).toEqual({ visibility, code: 0, work: join(dir, "scripts/work") });
      expect(readdirSync(join(dir, "data"))).toEqual([]);
      rmSync(join(dir, "scripts/work"), { recursive: true });
    }
  });

  test("a job that is not public ends with the reason when the memory is too small for it (issue #536)", async () => {
    // run.sh asks with the type (-PTm) to choose the directory and without (-Pm) for its free space.
    writeFileSync(join(dir, "bin/df"), "#!/bin/bash\n[[ $1 == -PTm ]] && type=' tmpfs' || type=\nprintf 'header\\nx%s 9 9 900 9%% /\\n' \"$type\"\n", { mode: 0o755 });
    writeFileSync(join(dir, "bin/bwrap"), "#!/bin/bash\n", { mode: 0o755 });
    const reason = async (visibility: string): Promise<string> => {
      const { stdout } = await sh(["bash", join(dir, "scripts/run.sh")], {
        PATH: `${join(dir, "bin")}:${process.env.PATH as string}`, HOME: dir, OPENCI_REPO: "example/demo", OPENCI_SHA: "0".repeat(40), OPENCI_RUN_ID: "01234567-89ab-cdef-0123-456789abcdef", OPENCI_TIMEOUT_SEC: "60", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", OPENCI_VISIBILITY: visibility,
      });
      rmSync(join(dir, "scripts/work"), { recursive: true, force: true });
      return JSON.parse(Buffer.from(/^OPENCI_REPORT:(\S+)$/m.exec(stdout)?.[1] ?? "", "base64").toString() || "{}").log;
    };
    for (const visibility of ["private", ""]) expect(await reason(visibility)).toBe("not enough free space in the job's directory on this runner (900 MB), and a job that is not public is not moved to a disk");
    expect(await reason("public")).toBe("repository is too large for OpenCI: the runner has only 900 MB of free disk");
  });

  test("a runner on a real disk, or without a roomier one, stays where it is", async () => {
    expect((await choose({ scripts: "ext4 9000", data: "ext4 15875" }, "data")).work).toBe(join(dir, "scripts/work"));
    rmSync(join(dir, "scripts/work"), { recursive: true });
    expect((await choose({ scripts: "tmpfs 4145", data: "ext4 900" }, "data")).work).toBe(join(dir, "scripts/work"));
  });
});

describe("a runner started by the machine's root", () => {
  let dir: string;
  let bin: string;
  let log: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-rootrunner-")));
    bin = join(dir, "bin");
    log = join(dir, "calls.log");
    for (const sub of ["bin", "openci", "work"]) mkdirSync(join(dir, sub));
    for (const file of ["run.sh", "sandbox.sh"]) copyFileSync(join(SCRIPTS, file), join(dir, "openci", file));
    const tool = (name: string, body: string): void => writeFileSync(join(bin, name), `#!/bin/bash\nprintf '%s\\n' "${name} $*" >>"${log}"\n${body}\n`, { mode: 0o755 });
    tool("id", "echo 0");
    tool("chown", "exit 0");
    // Like the real one: everything up to -- is its own, the rest is the command.
    tool("setpriv", 'while [[ $1 != -- ]]; do shift; done; shift; AS_JOB_USER=1 exec "$@"');
    tool("prlimit", "exit 0");
    tool("docker", "exit 1");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const select = (bwrap: string) => {
    writeFileSync(join(bin, "bwrap"), `#!/bin/bash\nprintf 'bwrap\\n' >>"${log}"\n${bwrap}\n`, { mode: 0o755 });
    const script = `source "${join(dir, "openci/run.sh")}"; WORK="${join(dir, "work")}" RUNTIMES="${join(dir, "work/runtimes")}"; source "$OPENCI_DIR/sandbox.sh"; select_sandbox image label; code=$?; echo "$code ${"$"}{SANDBOX_KIND-none} ${"$"}{#JOB_USER[@]}"; declare -F probe_nested >/dev/null && { probe_nested; echo "nested=$SANDBOX_NESTED reason=$SANDBOX_NESTED_REASON"; }`;
    return sh(["bash", "-c", `set +e; ${script.replace("; WORK=", "; set +e; WORK=")}`], { PATH: `${bin}:${process.env.PATH as string}` });
  };
  const calls = (): string[] => readFileSync(log, "utf8").trim().split("\n");

  test("starts bubblewrap as an account-less user, never as root, and keeps what root runs later out of its hands", async () => {
    for (const root of ["bun", "debian", "go", "node", "python"]) mkdirSync(join(dir, "work/runtimes", root), { recursive: true, mode: 0o700 });
    chmodSync(join(dir, "work"), 0o700);
    const { stdout } = await select("echo OPENCI_PROBE_OK");
    expect(stdout.trim()).toMatch(/^0 bwrap [1-9]/);
    // Only the Debian template, which is copied before the job starts and never run by root, belongs to the job's user.
    const own = calls().findIndex((line) => line === `chown -RhP 2000000001:2000000001 ${join(dir, "work/runtimes/debian")}`);
    expect(calls().filter((line) => line.startsWith("chown "))).toHaveLength(1);
    expect(statSync(join(dir, "work")).mode & 0o777).toBe(0o711);
    for (const root of ["bun", "go", "node", "python"]) expect(statSync(join(dir, "work/runtimes", root)).mode & 0o777).toBe(0o755);
    expect(statSync(join(dir, "work/runtimes/debian")).mode & 0o777).toBe(0o700);
    const drop = calls().findIndex((line) => line.startsWith("setpriv --reuid 2000000001 --regid 2000000001 --clear-groups -- "));
    expect(own).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(own);
    expect(calls().indexOf("bwrap")).toBeGreaterThan(drop);
    expect(existsSync(join(dir, "work/probe-work"))).toBe(true);
  });

  const NESTS = 'if [[ " $* " == *"/bwrap --ro-bind / / true "* ]]; then '; // the probe's inner sandbox
  test("the pre-start probe records that a sandbox starts inside the job's two layers, run as the job's user", async () => {
    const { stdout } = await select(`${NESTS}exit 0; fi; echo OPENCI_PROBE_OK`);
    expect(stdout).toContain("nested=ok reason=\n");
    const probe = calls().filter((line) => line.startsWith("setpriv ")).at(-1) as string;
    const outer = buildRootfsBwrapArgs("/src", ["true"], { rootDir: "/r", helperDir: "/h", readOnlyMounts: [], proxySocket: null, env: {} });
    for (const flag of outer.slice(outer.indexOf("--unshare-user"), outer.indexOf("--hostname"))) expect(probe).toContain(flag);
    expect(probe.match(/--cap-add \S+/g)).toEqual(["--cap-add CAP_SETFCAP"]);
    // The runner's own bubblewrap by its full path: it may live outside the probe's PATH.
    expect(probe).toContain(`${NESTED_LAYER.join(" ")} ${join(bin, "bwrap")} --ro-bind / / true`);
  });

  test("a refused probe keeps its reason, and Docker is never probed", async () => {
    const refused = await select(`${NESTS}echo 'bwrap: Creating new namespace failed' >&2; exit 1; fi; echo OPENCI_PROBE_OK`);
    expect(refused.stdout).toContain("nested=blocked reason=bwrap: Creating new namespace failed\n");
    const script = `source "${join(SCRIPTS, "sandbox.sh")}"; SANDBOX_KIND=docker SANDBOX_BIN=/bin/false; probe_nested; echo "$SANDBOX_NESTED/$SANDBOX_NESTED_REASON"`;
    expect((await sh(["bash", "-c", script])).stdout.trim()).toBe("blocked/the Docker sandbox does not allow it");
  });

  /** run.sh from start to report; its bun refuses, like the real one, a script in a folder another user may not list. */
  const runWhole = async (extraEnv: Record<string, string>, batch: string, provision = "") => {
    copyFileSync(join(SCRIPTS, "batch.js"), join(dir, "openci/batch.js"));
    copyFileSync(join(SCRIPTS, "report.mjs"), join(dir, "openci/report.mjs"));
    rmSync(join(dir, "work"), { recursive: true });
    writeFileSync(join(bin, "bwrap"), "#!/bin/bash\necho OPENCI_PROBE_OK\n", { mode: 0o755 });
    writeFileSync(join(bin, "bun-stub"), `#!/bin/bash
[[ $1 == */batch.js ]] || exec "${process.execPath}" "$@"
folder=$(dirname "$1") mode=$(stat -c %a "$(dirname "$1")")
echo "batch $1 folder=$mode file=$(stat -c %a "$1")" >>"${log}"
if (((8#$mode & 5) != 5)); then echo "error: Module not found '$1'" >&2; echo "note: Cannot read directory \\"$folder\\": EACCES" >&2; exit 1; fi
${batch}
`, { mode: 0o755 });
    writeFileSync(join(dir, "openci/provision.sh"), `#!/bin/bash\nmkdir -p "$1/bun/bin" "$1/debian"\ncp "${join(bin, "bun-stub")}" "$1/bun/bin/bun"\n${provision}`);
    return sh(["bash", join(dir, "openci/run.sh")], {
      PATH: `${bin}:${process.env.PATH as string}`, OPENCI_PROC_UNCOVERED: "1", OPENCI_REPO: "example/demo", OPENCI_SHA: "0".repeat(40),
      OPENCI_RUN_ID: "01234567-89ab-cdef-0123-456789abcdef", OPENCI_TIMEOUT_SEC: "60", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", ...extraEnv,
    });
  };
  const report = (stdout: string): unknown => JSON.parse(Buffer.from(stdout.match(/^OPENCI_REPORT:(\S+)$/m)?.[1] ?? "", "base64").toString());

  test("the job program starts from a folder its user may list but not change, while the work directory stays unlisted", async () => {
    const { stdout } = await runWhole({}, `echo '{"status":"passed","log":"ran"}'`);
    expect(report(stdout)).toEqual({ status: "passed", log: "ran" });
    expect(stdout).not.toContain("gave no result");
    expect(calls().filter((line) => line.startsWith("batch "))).toEqual([`batch ${join(dir, "openci/work/program/batch.js")} folder=755 file=644`]);
    expect(statSync(join(dir, "openci/work")).mode & 0o777).toBe(0o711);
    expect(calls().filter((line) => line.startsWith("chown ") && line.includes("program"))).toEqual([]);
  });

  test("a job program that gives no result leaves the start of its error in the runner log, on one line and without secrets", async () => {
    const shown = await runWhole({}, "printf 'error: broken\\nOPENCI_REPORT:Zm9yZ2Vk\\n' >&2; exit 3");
    expect(shown.stdout).toContain("\nopenci: the job program gave no result (exit 3): error: broken OPENCI_REPORT:Zm9yZ2Vk");
    expect(shown.stdout.match(/^OPENCI_REPORT:/gm)).toHaveLength(1);
    expect(report(shown.stdout)).toEqual({ status: "error", log: "the runner produced an unreadable result" });
  });

  test("an error that holds the proxy token is withheld", async () => {
    const { stdout } = await runWhole({ OPENCI_PROXY_TOKEN: "tok-1234" }, "echo 'bad token tok-1234' >&2; exit 1");
    expect(stdout).toContain("openci: the job program gave no result (exit 1): (withheld: the message holds the proxy token)\n");
    expect(stdout).not.toContain("tok-1234");
  });

  // Matching the password in the text misses a cut, decoded or oddly placed one, so no text is shown at all.
  for (const [name, proxy, printed] of [
    ["a plain password", "http://user:p%40ss@proxy.example:3128", "refused user p@ss"],
    ["a password longer than the part that is read", `http://user:${"A".repeat(4100)}@proxy.example:3128`, "A".repeat(4100)],
    ["an @ after the host", "http://user:hunter2@proxy.example:3128/path@x", "refused hunter2"],
  ] as const) {
    for (const variable of ["HTTPS_PROXY", "https_proxy"]) {
      test(`no error text is shown when ${variable} has a login: ${name}`, async () => {
        const { stdout } = await runWhole({ [variable]: proxy }, `echo '${printed}' >&2; exit 1`);
        expect(stdout).toContain("openci: the job program gave no result (exit 1): (withheld: the source proxy's address may hold a login)\n");
        expect(stdout).not.toContain(printed.slice(0, 40));
      });
    }
  }

  test("a failed provisioning shows its last lines, but only the exit code when the source proxy address has a login", async () => {
    const provision = "printf 'curl: (7) refused hunter2' >&2; exit 7\n";
    const plain = await runWhole({ HTTPS_PROXY: "http://proxy.example:3128" }, "true", provision);
    expect(plain.stdout).toContain("openci: provisioning failed (exit 7)\ncurl: (7) refused hunter2\n");
    for (const variable of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      rmSync(join(dir, "openci/work"), { recursive: true });
      mkdirSync(join(dir, "work"));
      const { stdout, stderr } = await runWhole({ [variable]: "http://user:hunter2@proxy.example:3128" }, "true", provision);
      expect(stdout).toContain("openci: provisioning failed (exit 7): (withheld: the source proxy's address may hold a login)\n");
      expect(stdout + stderr).not.toContain("hunter2");
      expect(report(stdout)).toEqual({ status: "error", log: "could not provision the pinned runtimes" });
    }
  });

  test("a source proxy without a login does not hide the error", async () => {
    const { stdout } = await runWhole({ HTTPS_PROXY: "http://proxy.example:3128" }, "echo 'error: broken' >&2; exit 1");
    expect(stdout).toContain("openci: the job program gave no result (exit 1): error: broken");
  });

  test("the job's user can pass through the private script directory, and a place it cannot reach is not used", async () => {
    chmodSync(join(dir, "openci"), 0o700);
    for (const sub of ["closed", "open"]) mkdirSync(join(dir, sub));
    writeFileSync(join(bin, "df"), "#!/bin/bash\nprintf 'h\\nx ext4 9 9 %s 9%% /\\n' 5000\n", { mode: 0o755 });
    const choose = async (blocked: string, visibility = "public"): Promise<string> => {
      writeFileSync(join(bin, "test"), `#!/bin/bash\n[[ -z $AS_JOB_USER || ! $2 =~ ${blocked} ]]\n`, { mode: 0o755 });
      const { stdout } = await sh(["bash", "-c", `source "${join(dir, "openci/run.sh")}"; choose_work_dir "${join(dir, "closed")}" "${join(dir, "open")}"; echo "$WORK"`], { PATH: `${bin}:${process.env.PATH as string}`, OPENCI_VISIBILITY: visibility });
      return stdout.trim();
    };
    expect(await choose("/nothing$")).toBe(join(dir, "openci/work"));
    expect(statSync(join(dir, "openci")).mode & 0o777).toBe(0o711);
    rmSync(join(dir, "openci/work"), { recursive: true });
    expect((await choose("/(openci|closed)$")).startsWith(join(dir, "open/openci."))).toBe(true);
    // A job that is not public has no other place to go (issue #536).
    rmSync(join(dir, "openci/work"));
    for (const name of readdirSync(join(dir, "open"))) rmSync(join(dir, "open", name), { recursive: true });
    const report = await choose("/(openci|closed)$", "private");
    expect(Buffer.from(/^OPENCI_REPORT:(\S+)$/m.exec(report)?.[1] ?? "", "base64").toString()).toContain("a job that is not public is not moved to a disk");
    expect(readdirSync(join(dir, "open"))).toEqual([]);
  });

  test("when that user cannot start bubblewrap it is not retried as root: Docker or nothing", async () => {
    const { stdout } = await select("exit 1");
    expect(stdout.trim()).toBe("1 none 0");
    expect(calls().filter((line) => line === "bwrap")).toHaveLength(1);
    expect(calls().some((line) => line.startsWith("docker "))).toBe(true);
  });
});

describe("docker-shim.sh", () => {
  let dir: string;
  let log: string;
  let root: string;
  let env: Record<string, string>;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-shim-")));
    log = join(dir, "docker.log");
    root = join(dir, "root");
    mkdirSync(join(root, "etc"), { recursive: true });
    writeFileSync(join(root, "etc/hostname"), "x\n");
    const fake = join(dir, "docker");
    writeFileSync(
      fake,
      `#!/bin/bash\nprintf '%s\\n' "$1" >>"${log}"\nif [[ $1 == run || $1 == import || $1 == rm ]]; then printf '  %s\\n' "$@" >>"${log}"; fi\nif [[ $1 == import ]]; then\n  if [[ -n \${FAKE_IMPORT_MARKER:-} ]]; then echo $$ > "\${FAKE_IMPORT_MARKER}.pid"; : > "\${FAKE_IMPORT_MARKER}.started"; fi\n  cat >/dev/null\n  if [[ -n \${FAKE_IMPORT_DELAY:-} ]]; then sleep "$FAKE_IMPORT_DELAY"; : > "\${FAKE_IMPORT_MARKER}.image"; fi\nfi\nif [[ $1 == rmi && -n \${FAKE_IMPORT_MARKER:-} ]]; then rm -f "\${FAKE_IMPORT_MARKER}.image"; fi\nif [[ $1 == run ]]; then exit "\${FAKE_RUN_EXIT:-0}"; fi\nif [[ $1 == inspect ]]; then [[ -z \${FAKE_INSPECT_STATE:-} ]] || printf '%s\\n' "$FAKE_INSPECT_STATE"; exit "\${FAKE_INSPECT_EXIT:-0}"; fi\nexit 0\n`,
    );
    chmodSync(fake, 0o755);
    env = { OPENCI_DOCKER: fake, OPENCI_DOCKER_IMAGE: "openci-empty:1", OPENCI_DOCKER_LABEL: "openci.job=1", OPENCI_DOCKER_USER: `${process.getuid?.()}:${process.getgid?.()}`, OPENCI_MEM_MB: "512", OPENCI_CPUS: "2", OPENCI_PIDS: "128", OPENCI_DOCKER_HOME: dir };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function shim(args: readonly string[]): Promise<{ code: number; stderr: string; status: string; docker: string }> {
    const statusPath = join(dir, "status.jsonl");
    const status = openSync(statusPath, "w");
    // Feed the block-fd token from a file instead of a pipe: a shim that refuses its arguments exits
    // before reading stdin, and writing to that closed pipe races into EPIPE.
    const inputPath = join(dir, "stdin");
    writeFileSync(inputPath, "go");
    const input = openSync(inputPath, "r");
    const proc = Bun.spawn(["bash", join(SCRIPTS, "docker-shim.sh"), ...args], { env: { PATH: process.env.PATH as string, ...env }, stdio: [input, "ignore", "pipe", status] });
    closeSync(input);
    closeSync(status);
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const docker = (() => {
      try {
        return readFileSync(log, "utf8");
      } catch {
        return "";
      }
    })();
    return { code, stderr, status: readFileSync(statusPath, "utf8"), docker };
  }

  const layout = (): RootfsLayout => ({
    rootDir: root,
    helperDir: join(dir, "helpers"),
    readOnlyMounts: [{ hostPath: "/usr/bin/true", sandboxPath: "/opt/bun/bin/bun" }, { hostPath: join(dir, "helpers"), sandboxPath: "/opt/openci" }],
    proxySocket: join(dir, "proxy.sock"),
    env: { PATH: "/usr/bin:/bin", HOME: "/root" },
  });

  const pinnedArgs = () => buildBwrapArgs({ toolchain: goToolchain("/opt/toolchain/go", limits), limits }, "/var/jobs/job-1/src", GO_TEST_ARGV);

  function dockerCalls(docker: string): Array<{ cmd: string; args: string[] }> {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    for (const line of docker.split("\n")) {
      if (line.startsWith("  ")) calls[calls.length - 1]?.args.push(line.slice(2));
      else if (line !== "") calls.push({ cmd: line, args: [] });
    }
    return calls;
  }

  /** The values passed after each --tmpfs option of a docker run call. */
  function tmpfsMounts(args: readonly string[]): string[] {
    return args.flatMap((arg, i) => (arg === "--tmpfs" ? [args[i + 1] ?? ""] : []));
  }

  /** Pinned args with additional --dir options spliced before the command separator. */
  function withDirs(dirs: readonly string[]): string[] {
    const args = [...pinnedArgs()];
    args.splice(args.indexOf("--"), 0, ...dirs.flatMap((dir) => ["--dir", dir]));
    return args;
  }

  test("accepts every option command mode emits: the root becomes an image, the source and socket are writable mounts", async () => {
    const src = join(dir, "src");
    mkdirSync(src);
    const result = await shim(buildRootfsBwrapArgs(src, ["/bin/bash", "/opt/openci/entry.sh", "make test"], layout()));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.status).toContain('"exit-code": 0');
    const runCall = /^run\n((?: {2}.*\n)+)/m.exec(result.docker)?.[1] ?? "";
    expect(result.docker).toMatch(/^import$/m);
    expect(runCall).toContain(`type=bind,src=${src},dst=/work\n`);
    expect(runCall).toContain(`type=bind,src=${join(dir, "proxy.sock")},dst=/run/openci-proxy.sock\n`);
    expect(runCall).toContain("dst=/opt/openci,readonly");
    expect(runCall).not.toContain("--read-only");
    expect(runCall).toMatch(/^ {2}openci-root:openci-/m);
    expect(runCall).toContain("--network\n  none");
    expect(runCall).toContain("nofile=65536:65536");
    expect(runCall).not.toContain("--tmpfs");
    expect(runCall.trimEnd().split("\n").slice(-3).map((l) => l.trim())).toEqual(["/bin/bash", "/opt/openci/entry.sh", "make test"]);
    expect(result.docker).toMatch(/^rmi$/m);
  });

  test("pinned-runtime mode is unchanged: read-only root, the empty image, no import", async () => {
    const result = await shim(buildBwrapArgs({ toolchain: goToolchain("/opt/toolchain/go", limits), limits }, "/var/jobs/job-1/src", GO_TEST_ARGV));
    expect(result.code).toBe(0);
    expect(result.docker).not.toMatch(/^import$/m);
    expect(result.docker).toContain("--read-only");
    expect(result.docker).toMatch(/^ {2}openci-empty:1$/m);
    expect(result.docker).toContain("nofile=1024:1024");
  });

  test("still refuses unknown options, unsafe paths, a second root and any uid other than 0, before docker is called", async () => {
    const args = buildRootfsBwrapArgs(join(dir, "src"), ["/bin/true"], layout());
    const cases: Array<[string, string[]]> = [
      ["unknown option", ["--cap-add", "ALL", ...args]],
      ["unsafe bind path", ["--bind", "/tmp/with space", "/work", ...args]],
      ["second root", ["--bind", root, "/", ...args]],
      ["non-zero uid", ["--uid", "1000", ...args]],
      ["share net", ["--share-net", ...args]],
    ];
    for (const [name, bad] of cases) {
      const result = await shim(bad);
      expect({ name, refused: result.code !== 0, docker: result.docker }).toEqual({ name, refused: true, docker: "" });
    }
  });

  test("issue #248: a --dir path under /tmp becomes a writable tmpfs mount so a command can write to $HOME", async () => {
    const args = pinnedArgs();
    expect(args.join(" ")).toContain("--dir /tmp/home");
    const result = await shim(args);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const run = dockerCalls(result.docker).find((call) => call.cmd === "run");
    if (!run) throw new Error("docker run was not called");
    const expected = `/tmp/home:rw,nosuid,nodev,exec,mode=1777,size=${limits.tmpBytes}`;
    expect(tmpfsMounts(run.args)).toContain(expected);
    expect(run.args).toContain(`/tmp:rw,nosuid,nodev,exec,mode=1777,size=${limits.tmpBytes}`);
    expect(run.args.join("\n")).toContain("--env\nHOME=/tmp/home");
    expect(run.args.slice(-GO_TEST_ARGV.length)).toEqual([...GO_TEST_ARGV]);
  });

  test("issue #248: each distinct --dir gets one tmpfs mount; /tmp and repeated paths add none", async () => {
    const result = await shim(withDirs(["/var/openci-home", "/var/openci-home", "/tmp"]));
    expect(result.code).toBe(0);
    const run = dockerCalls(result.docker).find((call) => call.cmd === "run");
    if (!run) throw new Error("docker run was not called");
    const spec = (target: string): string => `${target}:rw,nosuid,nodev,exec,mode=1777,size=${limits.tmpBytes}`;
    expect(tmpfsMounts(run.args)).toEqual([spec("/tmp"), spec("/tmp/home"), spec("/var/openci-home")]);
  });

  test("issue #248: an unsafe or missing --dir path is refused before docker is called", async () => {
    const missing = [...pinnedArgs()];
    missing.splice(missing.indexOf("--"), 0, "--dir");
    const cases: Array<[string, string[]]> = [
      ["space", withDirs(["/tmp/bad dir"])],
      ["colon", withDirs(["/tmp/a:b"])],
      ["missing argument", missing],
    ];
    for (const [name, bad] of cases) {
      const result = await shim(bad);
      expect({ name, code: result.code, stderr: result.stderr, docker: result.docker }).toEqual({ name, code: 1, stderr: "openci-docker-shim: unsupported dir path\n", docker: "" });
    }
  });

  test("a container command exiting 125, 126 or 127 is reported as an exited command", async () => {
    for (const code of [125, 126, 127]) {
      Object.assign(env, { FAKE_RUN_EXIT: String(code), FAKE_INSPECT_STATE: "exited", FAKE_INSPECT_EXIT: "0" });
      const result = await shim(pinnedArgs());
      expect(result, `exit ${code}`).toMatchObject({ code: 0 });
      expect(result.status, `exit ${code}`).toContain(`"exit-code": ${code}`);
    }
  });

  test("issue #105: a command exiting 127 through a docker that otherwise succeeds is reported, not a setup failure", async () => {
    env.FAKE_RUN_EXIT = "127";
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(0);
    expect(result.status).toContain('"exit-code": 127');
  });

  test("a container that never started (created) stays a setup failure with no exit-code line", async () => {
    Object.assign(env, { FAKE_RUN_EXIT: "125", FAKE_INSPECT_STATE: "created", FAKE_INSPECT_EXIT: "0" });
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(1);
    expect(result.status).not.toContain("exit-code");
  });

  test("an inspect failure (daemon unreachable or no such container) stays a setup failure with no exit-code line", async () => {
    Object.assign(env, { FAKE_RUN_EXIT: "125", FAKE_INSPECT_EXIT: "1" });
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(1);
    expect(result.status).not.toContain("exit-code");
  });

  test("issue #322: a docker daemon or CLI failure exiting 1 is a setup failure with no exit-code line", async () => {
    Object.assign(env, { FAKE_RUN_EXIT: "1", FAKE_INSPECT_EXIT: "1" });
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(1);
    expect(result.status).not.toContain("exit-code");
  });

  test("issue #322: a container that never started (created) is a setup failure even when docker run exits 1", async () => {
    Object.assign(env, { FAKE_RUN_EXIT: "1", FAKE_INSPECT_STATE: "created", FAKE_INSPECT_EXIT: "0" });
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(1);
    expect(result.status).not.toContain("exit-code");
  });

  test("issue #322: a user command exiting 1 in an exited container is reported as the command's exit code", async () => {
    Object.assign(env, { FAKE_RUN_EXIT: "1", FAKE_INSPECT_STATE: "exited", FAKE_INSPECT_EXIT: "0" });
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(0);
    expect(result.status).toContain('"exit-code": 1');
  });

  test("the container is removed explicitly because docker run no longer passes --rm", async () => {
    const result = await shim(pinnedArgs());
    expect(result.code).toBe(0);
    const calls = dockerCalls(result.docker);
    const run = calls.find((call) => call.cmd === "run");
    expect(run).toBeTruthy();
    if (!run) throw new Error("docker run was not called");
    const nameIndex = run.args.indexOf("--name");
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    const name = run.args[nameIndex + 1];
    expect(name).toMatch(/^openci-/);
    expect(run.args).not.toContain("--rm");
    expect(result.docker).not.toContain("--rm");
    expect(calls.some((call) => call.cmd === "rm" && call.args.length === 3 && call.args.join(" ") === `rm -f ${name}`)).toBe(true);
  });

  test("issue #228: a rootfs tar failure aborts setup before docker run and reports no exit-code", async () => {
    chmodSync(join(root, "etc/hostname"), 0o000);
    const src = join(dir, "src");
    mkdirSync(src);
    const result = await shim(buildRootfsBwrapArgs(src, ["/bin/true"], layout()));
    expect(result.code).toBe(1);
    expect(result.status).toContain('"child-pid"');
    expect(result.status).not.toContain("exit-code");
    expect(result.docker).toMatch(/^import$/m);
    expect(result.docker).not.toMatch(/^run$/m);
  });

  test("issue #229: killing the shim during rootfs import stops the import and removes the late image", async () => {
    const src = join(dir, "src");
    mkdirSync(src);
    const marker = join(dir, "import");
    Object.assign(env, { FAKE_IMPORT_MARKER: marker, FAKE_IMPORT_DELAY: "3" });
    const statusPath = join(dir, "status.jsonl");
    const status = openSync(statusPath, "w");
    const proc = Bun.spawn(["bash", join(SCRIPTS, "docker-shim.sh"), ...buildRootfsBwrapArgs(src, ["/bin/true"], layout())], { env: { PATH: process.env.PATH as string, ...env }, stdio: ["pipe", "ignore", "pipe", status] });
    closeSync(status);
    proc.stdin.write("go");
    await proc.stdin.end();
    const startDeadline = Date.now() + 5000;
    while (!existsSync(`${marker}.started`) && Date.now() < startDeadline) await Bun.sleep(10);
    expect(existsSync(`${marker}.started`)).toBe(true);
    const importPid = Number(readFileSync(`${marker}.pid`, "utf8").trim());
    process.kill(proc.pid, "SIGKILL");
    await proc.exited;
    const alive = (): boolean => {
      try {
        process.kill(importPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const stopDeadline = Date.now() + 3000;
    let docker = "";
    while (Date.now() < stopDeadline) {
      docker = existsSync(log) ? readFileSync(log, "utf8") : "";
      if (!alive() && /^rmi$/m.test(docker)) break;
      await Bun.sleep(25);
    }
    expect(alive()).toBe(false);
    expect(existsSync(`${marker}.image`)).toBe(false);
    expect(docker).toMatch(/^rmi$/m);
    expect(docker).not.toMatch(/^run$/m);
  });

  for (const mode of ["pinned", "rootfs"] as const) {
    test(`issue #323: killing the shim during a delayed docker run removes the container created afterwards (${mode})`, async () => {
      const race = join(dir, "race");
      mkdirSync(race);
      const fake = join(dir, "docker-race");
      writeFileSync(
        fake,
        `#!/bin/bash\ncase "$1" in\n  import)\n    cat >/dev/null\n    : > "${race}/image"\n    printf 'import\\n' >> "${race}/log" ;;\n  run)\n    printf 'run\\n' >> "${race}/log"\n    echo $$ > "${race}/run.pid"\n    while [[ ! -e "${race}/create" ]]; do sleep 0.02; done\n    : > "${race}/created"\n    printf 'created\\n' >> "${race}/log"\n    while [[ ! -e "${race}/killed" ]]; do sleep 0.05; done\n    exit 0 ;;\n  kill)\n    printf 'kill\\n' >> "${race}/log"\n    if [[ -e "${race}/created" ]]; then : > "${race}/killed"; else printf 'kill-miss\\n' >> "${race}/log"; fi ;;\n  rm)\n    printf 'rm\\n' >> "${race}/log"\n    if [[ -e "${race}/created" && -e "${race}/killed" ]]; then rm -f "${race}/created"; printf 'rmoved\\n' >> "${race}/log"; fi ;;\n  rmi)\n    rm -f "${race}/image"\n    printf 'rmi\\n' >> "${race}/log" ;;\n  inspect)\n    if [[ -e "${race}/created" ]]; then printf 'running\\n'; exit 0; fi\n    exit 1 ;;\nesac\nexit 0\n`,
      );
      chmodSync(fake, 0o755);
      env.OPENCI_DOCKER = fake;
      const src = join(dir, "src");
      mkdirSync(src);
      const args = mode === "rootfs" ? buildRootfsBwrapArgs(src, ["/bin/true"], layout()) : pinnedArgs();
      const statusPath = join(dir, "status.jsonl");
      const status = openSync(statusPath, "w");
      const proc = Bun.spawn(["bash", join(SCRIPTS, "docker-shim.sh"), ...args], { env: { PATH: process.env.PATH as string, ...env }, stdio: ["pipe", "ignore", "ignore", status] });
      closeSync(status);
      const logText = (): string => {
        try {
          return readFileSync(join(race, "log"), "utf8");
        } catch {
          return "";
        }
      };
      const waitFor = async (predicate: () => boolean, ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (predicate()) return true;
          await Bun.sleep(10);
        }
        return predicate();
      };
      try {
        proc.stdin.write("go");
        await proc.stdin.end();
        expect(await waitFor(() => logText().split("\n").includes("run"), 5000)).toBe(true);
        process.kill(proc.pid, "SIGKILL");
        await proc.exited;
        expect(await waitFor(() => logText().split("\n").includes("kill-miss"), 5000)).toBe(true);
        await Bun.write(join(race, "create"), "");
        expect(await waitFor(() => logText().split("\n").includes("rmoved"), 5000)).toBe(true);
        await Bun.sleep(200);
        expect(existsSync(join(race, "created"))).toBe(false);
        if (mode === "rootfs") expect(existsSync(join(race, "image"))).toBe(false);
        const lines = logText().split("\n");
        expect(lines.indexOf("created")).toBeGreaterThan(lines.indexOf("kill-miss"));
        expect(readFileSync(statusPath, "utf8")).not.toContain("exit-code");
      } finally {
        await Bun.write(join(race, "killed"), "");
        try {
          process.kill(Number(readFileSync(join(race, "run.pid"), "utf8").trim()), "SIGKILL");
        } catch {}
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {}
        await proc.exited.catch(() => {});
      }
    });
  }

  for (const mode of ["pinned", "rootfs"] as const) {
    test(`issue #413: the cleanup guardian survives a SIGKILL of the shim tree and removes the container (${mode})`, async () => {
      const race = join(dir, "race");
      mkdirSync(race);
      const fake = join(dir, "docker-guardian");
      writeFileSync(
        fake,
        `#!/bin/bash\ncase "$1" in\n  import)\n    cat >/dev/null\n    : > "${race}/image"\n    printf 'import\\n' >> "${race}/log" ;;\n  run)\n    printf 'run\\n' >> "${race}/log"\n    : > "${race}/created"\n    trap 'exit 0' TERM INT\n    sleep 300\n    exit 0 ;;\n  inspect)\n    if [[ -e "${race}/created" ]]; then printf 'running\\n'; exit 0; fi\n    exit 1 ;;\n  kill)\n    printf 'kill\\n' >> "${race}/log"\n    : > "${race}/killed" ;;\n  rm)\n    printf 'rm\\n' >> "${race}/log"\n    rm -f "${race}/created" ;;\n  rmi)\n    printf 'rmi\\n' >> "${race}/log"\n    rm -f "${race}/image" ;;\nesac\nexit 0\n`,
      );
      chmodSync(fake, 0o755);
      env.OPENCI_DOCKER = fake;
      const src = join(dir, "src");
      mkdirSync(src);
      const args = mode === "rootfs" ? buildRootfsBwrapArgs(src, ["/bin/true"], layout()) : pinnedArgs();
      const statusPath = join(dir, "status.jsonl");
      const status = openSync(statusPath, "w");
      const proc = Bun.spawn(["setsid", "bash", join(SCRIPTS, "docker-shim.sh"), ...args], { env: { PATH: process.env.PATH as string, ...env }, stdio: ["pipe", "ignore", "ignore", status] });
      closeSync(status);
      proc.stdin.write("go");
      await proc.stdin.end();
      const logText = (): string => {
        try {
          return readFileSync(join(race, "log"), "utf8");
        } catch {
          return "";
        }
      };
      const waitFor = async (predicate: () => boolean, ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (predicate()) return true;
          await Bun.sleep(10);
        }
        return predicate();
      };
      try {
        expect(await waitFor(() => existsSync(join(race, "created")), 5000)).toBe(true);
        const childPid = Number(/"child-pid":\s*(\d+)/.exec(readFileSync(statusPath, "utf8"))?.[1]);
        expect(childPid).toBeGreaterThan(0);
        // setsid makes the shim the session and process-group leader, as in the discovery repro;
        // killing the group models runner stop() killing proc.pid, descendants(proc.pid) and child-pid.
        process.kill(-childPid, "SIGKILL");
        expect(await waitFor(() => !existsSync(join(race, "created")) && logText().split("\n").includes("kill") && logText().split("\n").includes("rm"), 5000)).toBe(true);
        // The image goes after the container.
        if (mode === "rootfs") expect(await waitFor(() => !existsSync(join(race, "image")), 5000)).toBe(true);
        expect(readFileSync(statusPath, "utf8")).not.toContain("exit-code");
      } finally {
        const childPidText = /"child-pid":\s*(\d+)/.exec(readFileSync(statusPath, "utf8"))?.[1];
        const childPid = childPidText ? Number(childPidText) : 0;
        if (childPid > 0) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {}
        }
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {}
        await proc.exited.catch(() => {});
      }
    });
  }

  for (const mode of ["pinned", "rootfs"] as const) {
    test(`issue #413: a failed final rm/rmi is retried by the guardian instead of skipping cleanup (${mode})`, async () => {
      const state = join(dir, "final-failure");
      mkdirSync(state);
      const fake = join(dir, "docker-final-failure");
      writeFileSync(
        fake,
        `#!/bin/bash
case "$1" in
  import)
    cat >/dev/null
    : > "${state}/image"
    printf 'import\\n' >> "${state}/log" ;;
  run)
    printf 'run\\n' >> "${state}/log"
    : > "${state}/container"
    exit 0 ;;
  inspect)
    if [[ -e "${state}/container" ]]; then printf 'exited\\n'; exit 0; fi
    exit 1 ;;
  kill)
    printf 'kill\\n' >> "${state}/log" ;;
  rm)
    printf 'rm\\n' >> "${state}/log"
    if [[ ! -e "${state}/rm-failed" ]]; then : > "${state}/rm-failed"; exit 1; fi
    rm -f "${state}/container" ;;
  rmi)
    printf 'rmi\\n' >> "${state}/log"
    if [[ ! -e "${state}/rmi-failed" ]]; then : > "${state}/rmi-failed"; exit 1; fi
    rm -f "${state}/image" ;;
esac
exit 0
`,
      );
      chmodSync(fake, 0o755);
      env.OPENCI_DOCKER = fake;
      const src = join(dir, "src");
      mkdirSync(src);
      const args = mode === "rootfs" ? buildRootfsBwrapArgs(src, ["/bin/true"], layout()) : pinnedArgs();
      const result = await shim(args);
      expect(result.code).toBe(0);
      expect(result.status).toContain('"exit-code": 0');
      const logText = (): string => (existsSync(join(state, "log")) ? readFileSync(join(state, "log"), "utf8") : "");
      const waitFor = async (predicate: () => boolean, ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (predicate()) return true;
          await Bun.sleep(10);
        }
        return predicate();
      };
      if (mode === "pinned") {
        expect(await waitFor(() => !existsSync(join(state, "container")) && logText().split("\n").filter((line) => line === "rm").length >= 2, 5000)).toBe(true);
      } else {
        expect(await waitFor(() => !existsSync(join(state, "image")) && logText().split("\n").filter((line) => line === "rmi").length >= 2, 5000)).toBe(true);
      }
      expect(readdirSync(dir).filter((name) => name.startsWith(".openci-shim-done-"))).toEqual([]);
    });
  }
});

describe("ops/dispatch-demo.sh queue check", () => {
  const SCRIPT = resolve(import.meta.dir, "../../ops/dispatch-demo.sh");
  let bin: string;
  beforeEach(() => {
    bin = realpathSync(mkdtempSync(join(tmpdir(), "openci-dispatch-demo-")));
    for (const [name, body] of [
      ["jq", "#!/bin/sh\ncat >/dev/null\nexit 0\n"],
      ["ssh", '#!/bin/sh\nprintf \'%s\' "${STUB_SSH_OUT:-}"\nif [ "${STUB_SSH_EXIT:-0}" -ne 0 ]; then echo "ssh: connect to host usa port 22: Connection refused" >&2; fi\nexit "${STUB_SSH_EXIT:-0}"\n'],
      ["mesh", `#!/bin/sh\nif [ "$1" = "hc" ]; then : > "${join(bin, "delivered")}"; exit 0; fi\necho '{"members":[{"localName":"peer","line":"connected"}]}'\n`],
    ] as const) {
      const path = join(bin, name);
      writeFileSync(path, body);
      chmodSync(path, 0o755);
    }
  });
  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  async function run(sshExit: number, sshOut: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["bash", SCRIPT, "peer", "/tmp/open-ci-worker-1", join(bin, "mesh")], {
      env: { PATH: `${bin}:${process.env.PATH}`, STUB_SSH_EXIT: String(sshExit), STUB_SSH_OUT: sshOut },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }

  test("ssh failure and timeout exit 65 with the queue diagnostic", async () => {
    for (const [name, sshExit] of [["ssh failure", 255], ["timeout", 124]] as const) {
      const result = await run(sshExit, "");
      expect(result.code, name).toBe(65);
      expect(result.stderr, name).toContain("큐 상태 확인 실패");
    }
  });

  test("unexpected queue output exits 65 with the diagnostic", async () => {
    const result = await run(0, "x");
    expect(result.code).toBe(65);
    expect(result.stderr).toContain("큐 상태 확인 실패");
  });

  test("pending 0 exits 0 without delivery and pending 1 continues to delivery", async () => {
    expect(await run(0, "0")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(join(bin, "delivered"))).toBe(false);
    expect(await run(0, "1")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(join(bin, "delivered"))).toBe(true);
  });
});

describe("sandbox.sh Docker fallback base image cleanup (issue #249)", () => {
  const TOOLS = ["bash", "sh", "tar", "timeout", "setsid", "env", "id", "mkdir", "chmod", "grep", "cat", "rm", "sleep", "tr", "df", "awk", "od", "nproc", "sed", "tail", "curl", "sha256sum", "sha512sum", "base64", "ldd", "dirname", "basename", "cut"];
  let dir: string;
  let bin: string;
  let log: string;
  let probe: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sandbox-image-")));
    bin = join(dir, "bin");
    log = join(dir, "docker.log");
    probe = join(dir, "probe.out");
    mkdirSync(bin);
    writeFileSync(probe, "OPENCI_PROBE_OK\n");
    for (const tool of TOOLS) {
      const resolved = Bun.which(tool);
      const target = join(bin, tool);
      if (resolved) symlinkSync(resolved, target);
      else {
        writeFileSync(target, "#!/bin/bash\nexit 1\n");
        chmodSync(target, 0o755);
      }
    }
    const fake = join(bin, "docker");
    writeFileSync(
      fake,
      `#!/bin/bash\nprintf '%s\\n' "$*" >>"${log}"\ncase $1 in\n  version) printf '%s\\n' "27.0.0" ;;\n  info) printf '%s\\n' "[]" ;;\n  import) cat >/dev/null ;;\n  run) cat "${probe}" ;;\n  inspect) printf '%s\\n' exited ;;\n  *) ;;\nesac\nexit 0\n`,
    );
    chmodSync(fake, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const env = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: bin,
    DOCKER_HOST: "unix:///var/run/docker.sock",
    OPENCI_DIR: SCRIPTS,
    WORK: join(dir, "work"),
    RUNTIMES: join(dir, "runtimes"),
    SANDBOX_MEM_MB: "512",
    SANDBOX_CPUS: "2",
    SANDBOX_PIDS: "128",
    ...extra,
  });
  const dockerLines = (): string[] => {
    try {
      return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };

  test("each job's openci-empty:<job> image is removed when the sourcing shell ends", async () => {
    for (const job of ["job1", "job2"]) {
      const script = `source "${join(SCRIPTS, "sandbox.sh")}"\nselect_sandbox "openci-empty:$1" "openci.job=$1" || exit 3\nprintf '%s' "$SANDBOX_KIND"\nprintf go | "$SANDBOX_BIN" --unshare-net --bind "$WORK" /work --size 1048576 --tmpfs /tmp --chdir /work -- /bin/true >/dev/null`;
      const result = await sh(["bash", "-c", script, "_", job], env());
      expect(result, job).toMatchObject({ code: 0, stdout: "docker", stderr: "" });
    }
    const lines = dockerLines();
    expect(lines.filter((l) => l.startsWith("import "))).toEqual(["import - openci-empty:job1", "import - openci-empty:job2"]);
    expect(lines.filter((l) => l.startsWith("run "))).toHaveLength(4);
    expect(lines.filter((l) => l.startsWith("rmi "))).toEqual(["rmi -f openci-empty:job1", "rmi -f openci-empty:job2"]);
  });

  test("a failed probe after the import still removes the base image", async () => {
    writeFileSync(probe, "PROBE_FAIL\n");
    const script = `source "${join(SCRIPTS, "sandbox.sh")}"\nselect_sandbox "openci-empty:job-probe" "openci.job=job-probe"`;
    const result = await sh(["bash", "-c", script], env());
    expect(result.code).toBe(1);
    const lines = dockerLines();
    expect(lines.filter((l) => l.startsWith("import "))).toEqual(["import - openci-empty:job-probe"]);
    expect(lines.filter((l) => l.startsWith("rmi "))).toEqual(["rmi -f openci-empty:job-probe"]);
  });

  test("run.sh removes the Docker base image before it starts report.mjs", async () => {
    const openci = join(dir, "openci");
    mkdirSync(openci);
    for (const file of ["run.sh", "sandbox.sh", "docker-shim.sh"]) copyFileSync(join(SCRIPTS, file), join(openci, file));
    const stubBun = `#!/bin/bash\nif [[ $1 == */batch.js ]]; then printf '{"status":"passed","log":""}'; exit 0; fi\nprintf '%s\\n' report >>"${log}"\nprintf 'OPENCI_REPORT:%s\\n' "$(printf '{"status":"passed","log":""}' | $(command -v base64) -w0)"\n`;
    writeFileSync(join(openci, "provision.sh"), `#!/bin/bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n${stubBun}BUN\nchmod +x "$1/bun/bin/bun"\n`);
    const result = await sh(["bash", join(openci, "run.sh")], env({
      OPENCI_REPO: "example/demo",
      OPENCI_SHA: "0123456789abcdef0123456789abcdef01234567",
      OPENCI_RUN_ID: "01234567-89ab-cdef-0123-456789abcdef",
      OPENCI_TIMEOUT_SEC: "60",
      GITHUB_RUN_ID: "77",
      GITHUB_RUN_ATTEMPT: "2",
    }));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("OPENCI_REPORT:");
    const lines = dockerLines();
    expect(lines.filter((l) => l.startsWith("import "))).toEqual(["import - openci-empty:77-2"]);
    expect(lines.filter((l) => l.startsWith("rmi "))).toEqual(["rmi -f openci-empty:77-2"]);
    const rmiIndex = lines.indexOf("rmi -f openci-empty:77-2");
    const reportIndex = lines.indexOf("report");
    expect(rmiIndex).toBeGreaterThan(-1);
    expect(reportIndex).toBeGreaterThan(rmiIndex);
  });
});

describe("run.sh signal handling (issue #281)", () => {
  const BASE_ENV = {
    OPENCI_REPO: "example/demo",
    OPENCI_SHA: "0123456789abcdef0123456789abcdef01234567",
    OPENCI_RUN_ID: "01234567-89ab-cdef-0123-456789abcdef",
    OPENCI_TIMEOUT_SEC: "300",
    GITHUB_RUN_ID: "12345",
    GITHUB_RUN_ATTEMPT: "1",
  };

  function parentPid(pid: number): number {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      return 0;
    }
  }
  const alive = (pid: number): boolean => {
    if (!(pid > 0)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const killPids = (pids: number[]): void => {
    for (const pid of pids) {
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  };
  async function until(check: () => boolean, ms = 5000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (check()) return true;
      await Bun.sleep(20);
    }
    return check();
  }
  function pidsMatching(text: string): number[] {
    const found: number[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
        const env = readFileSync(`/proc/${pid}/environ`, "utf8").replaceAll("\0", " ");
        if (cmd.includes(text) || env.includes(text)) found.push(pid);
      } catch {}
    }
    return found;
  }
  function reportMarkers(stdout: string): Array<{ status: string; log: string }> {
    return [...stdout.matchAll(/^OPENCI_REPORT:(.+)$/gm)].map((m) => JSON.parse(Buffer.from(m[1] as string, "base64").toString()) as { status: string; log: string });
  }
  function copyApp(dir: string): string {
    const app = join(dir, "app");
    mkdirSync(app);
    for (const file of ["run.sh", "sandbox.sh", "docker-shim.sh", "provision.sh", "report.mjs", "batch.js"]) copyFileSync(join(SCRIPTS, file), join(app, file));
    return app;
  }
  function stubs(dir: string): string {
    const stub = join(dir, "stub");
    mkdirSync(stub);
    writeFileSync(join(stub, "docker"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(stub, "docker"), 0o755);
    return stub;
  }

  test("SIGINT, SIGTERM and SIGHUP stop the provision child and every descendant before run.sh exits", async () => {
    for (const [signal, expectedCode] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-signal-provision-")));
      const app = copyApp(dir);
      const stub = stubs(dir);
      const curlLog = join(dir, "curl.log");
      writeFileSync(curlLog, "");
      writeFileSync(join(stub, "curl"), `#!/usr/bin/env bash\nprintf '%s %s\\n' "$$" "$*" >> "${curlLog}"\nexec sleep 30\n`);
      chmodSync(join(stub, "curl"), 0o755);
      const proc = Bun.spawn(["bash", join(app, "run.sh")], {
        env: { PATH: `${stub}:${process.env.PATH as string}`, ...BASE_ENV },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdoutP = new Response(proc.stdout).text();
      const stderrP = new Response(proc.stderr).text();
      let pids: number[] = [proc.pid];
      try {
        const logged = await until(() => readFileSync(curlLog, "utf8").trim() !== "");
        expect({ signal, logged }).toEqual({ signal, logged: true });
        const curlPids = readFileSync(curlLog, "utf8").trim().split("\n").map((line) => Number(line.split(" ")[0]));
        const fetchPids = curlPids.map((pid) => parentPid(pid));
        const provisionPid = parentPid(fetchPids[0] as number);
        pids = [...new Set([proc.pid, ...curlPids, ...fetchPids, provisionPid])];
        expect({ signal, provisionAlive: alive(provisionPid), curlAlive: alive(curlPids[0] as number) }).toEqual({ signal, provisionAlive: true, curlAlive: true });
        process.kill(proc.pid, signal);
        const code = await proc.exited;
        const stdout = await stdoutP;
        const stderr = await stderrP;
        const gone = await until(() => pids.every((pid) => !alive(pid)), 3000);
        expect({ signal, code, gone, survivors: pids.filter((pid) => alive(pid)), stderr, reports: reportMarkers(stdout) }).toEqual({
          signal,
          code: expectedCode,
          gone: true,
          survivors: [],
          stderr: "",
          reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
        });
      } finally {
        killPids(pids);
        await proc.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20000);

  // Every command run.sh waits for between provisioning and the job, and the bubblewrap install before it (#531).
  const HANGS = ["apt-get install", "apt-get update", "bwrap probe", "bwrap nested", "docker context", "docker version", "docker import", "docker info", "docker run"];
  test.each(HANGS)("SIGTERM while %s hangs stops it at once with one report marker", async (hang) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-signal-setup-")));
    const app = copyApp(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Only these programs are on PATH, so the host's bwrap, docker, sudo and apt-get are never used.
    for (const tool of ["awk", "base64", "bash", "cat", "chmod", "chown", "cp", "df", "dirname", "env", "findmnt", "grep", "head", "ldd", "ln", "mkdir", "mktemp", "nproc", "od", "prlimit", "rm", "setpriv", "setsid", "sha256sum", "sha512sum", "sleep", "tail", "tar", "timeout", "tr", "true", "unshare"]) {
      const real = Bun.which(tool);
      if (real) symlinkSync(real, join(bin, tool));
    }
    const pidFile = join(dir, "hung.pid");
    const calls = join(dir, "calls.log");
    writeFileSync(calls, "");
    const tool = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/bash\nhang() { if [[ $1 == "${hang}" ]]; then echo $$ >"${pidFile}.tmp"; mv "${pidFile}.tmp" "${pidFile}"; exec sleep 30; fi; }\nprintf '%s %s\\n' "${name}" "$*" >>"${calls}"\n${body}`);
      chmodSync(join(bin, name), 0o755);
    };
    symlinkSync(Bun.which("mv") as string, join(bin, "mv"));
    tool("id", "echo 1000\n");
    tool("curl", "exit 1\n");
    tool("sudo", 'while [[ $1 == -* ]]; do shift; done\nexec "$@"\n');
    // Update is reached only after a failed install.
    tool("apt-get", 'if [[ $1 == update ]]; then hang "apt-get update"; else hang "apt-get install"; fi\nexit 1\n');
    if (hang.startsWith("bwrap")) tool("bwrap", 'if [[ $* == *PROBE_JS* || $* == *OPENCI_PROBE_OK* ]]; then hang "bwrap probe"; echo OPENCI_PROBE_OK; else hang "bwrap nested"; fi\n');
    tool("docker", 'hang "docker $1"\ncase $1 in context) echo unix:///run/fake.sock ;; import) cat >/dev/null ;; info) echo "[]" ;; esac\nexit 0\n');
    writeFileSync(join(app, "provision.sh"), '#!/bin/bash\nmkdir -p "$1/node/bin" "$1/node/lib" "$1/debian"\n');
    const proc = Bun.spawn([Bun.which("bash") as string, join(app, "run.sh")], { env: { PATH: bin, ...BASE_ENV }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const stdoutP = new Response(proc.stdout).text();
    const stderrP = new Response(proc.stderr).text();
    let hung = 0;
    try {
      const reached = await until(() => existsSync(pidFile), 15000);
      if (!reached) proc.kill("SIGKILL");
      expect({ reached, stdout: reached ? "" : await stdoutP }).toEqual({ reached: true, stdout: "" });
      hung = Number(readFileSync(pidFile, "utf8"));
      const start = performance.now();
      process.kill(proc.pid, "SIGTERM");
      const code = await proc.exited;
      const quick = performance.now() - start < 15000;
      expect({ code, quick, hungAlive: alive(hung), reports: reportMarkers(await stdoutP), stderr: await stderrP }).toEqual({
        code: 143,
        quick: true,
        hungAlive: false,
        reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
        stderr: "",
      });
      // An import that was cut off can still have created the image.
      const removed = readFileSync(calls, "utf8").includes("docker rmi -f openci-empty:12345-1");
      expect(removed).toBe(["docker import", "docker info", "docker run"].includes(hang));
    } finally {
      killPids([hung, proc.pid]);
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40000);

  test("SIGTERM during the batch phase stops timeout and its bun child before run.sh exits", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-signal-batch-")));
    const app = copyApp(dir);
    const stub = stubs(dir);
    const bunLog = join(dir, "bun.log");
    writeFileSync(bunLog, "");
    writeFileSync(
      join(app, "provision.sh"),
      `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nprintf '%s %s\\n' "$$" "$*" >> "${bunLog}"\nexec sleep 30\nBUN\nchmod +x "$1/bun/bin/bun"\n`,
    );
    writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=blocked SANDBOX_NESTED_REASON=stub; }\ncleanup_sandbox() { :; }\n");
    const proc = Bun.spawn(["bash", join(app, "run.sh")], {
      env: { PATH: `${stub}:${process.env.PATH as string}`, ...BASE_ENV },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdoutP = new Response(proc.stdout).text();
    const stderrP = new Response(proc.stderr).text();
    let pids: number[] = [proc.pid];
    try {
      const logged = await until(() => readFileSync(bunLog, "utf8").trim() !== "");
      expect(logged).toBe(true);
      const bunPid = Number(readFileSync(bunLog, "utf8").trim().split(" ")[0]);
      const timeoutPid = parentPid(bunPid);
      pids = [...new Set([proc.pid, bunPid, timeoutPid])];
      expect({ bunAlive: alive(bunPid), timeoutAlive: alive(timeoutPid) }).toEqual({ bunAlive: true, timeoutAlive: true });
      process.kill(proc.pid, "SIGTERM");
      const code = await proc.exited;
      const stdout = await stdoutP;
      const stderr = await stderrP;
      const gone = await until(() => pids.every((pid) => !alive(pid)), 3000);
      expect({ code, gone, survivors: pids.filter((pid) => alive(pid)), stderr, reports: reportMarkers(stdout) }).toEqual({
        code: 143,
        gone: true,
        survivors: [],
        stderr: "",
        reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
      });
    } finally {
      killPids(pids);
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the host's HTTPS proxy reaches the runner, which downloads the source, and nothing else of the host's environment does", async () => {
    const proxy = "http://user:s3cret@127.0.0.1:3128";
    for (const [host, seen] of [[{ HTTPS_PROXY: proxy }, [`HTTPS_PROXY=${proxy}`]], [{ https_proxy: proxy }, [`HTTPS_PROXY=${proxy}`]], [{ https_proxy: "socks5h://other.example:1", HTTPS_PROXY: proxy }, [`HTTPS_PROXY=${proxy}`]], [{}, []]] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-proxy-")));
      try {
        const app = copyApp(dir);
        const log = join(dir, "env.log");
        writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\nprintf '#!/bin/bash\\ncase $1 in *batch.js) env >"${log}" ;; esac\\n' >"$1/bun/bin/bun"\nchmod +x "$1/bun/bin/bun"\n`);
        writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=blocked SANDBOX_NESTED_REASON=stub; }\ncleanup_sandbox() { :; }\n");
        const result = await sh(["bash", join(app, "run.sh")], { PATH: `${stubs(dir)}:${process.env.PATH as string}`, ...BASE_ENV, GITHUB_TOKEN: "host-only", ...host });
        expect(result.stderr).toBe("");
        expect(result.stdout).not.toContain("s3cret");
        const lines = readFileSync(log, "utf8").split("\n");
        expect(lines.filter((line) => /^https?_proxy=/i.test(line))).toEqual([...seen]);
        expect(lines.join("\n")).not.toContain("host-only");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("SIGTERM immediately as run.sh opens the provision or batch output file leaves no child alive", async () => {
    for (const phase of ["provision", "batch"] as const) {
      const trials = phase === "provision" ? 16 : 8;
      for (let trial = 0; trial < trials; trial++) {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `openci-run-spawn-${phase}-`)));
        const app = copyApp(dir);
        const stub = stubs(dir);
        if (phase === "provision") {
          writeFileSync(join(stub, "curl"), "#!/usr/bin/env bash\nexec sleep 30\n");
          chmodSync(join(stub, "curl"), 0o755);
        } else {
          writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\nprintf '#!/bin/bash\\nexec sleep 30\\n' >"$1/bun/bin/bun"\nchmod +x "$1/bun/bin/bun"\n`);
          writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=blocked SANDBOX_NESTED_REASON=stub; }\ncleanup_sandbox() { :; }\n");
        }
        const trigger = join(app, "work", phase === "provision" ? "provision.log" : "result.json");
        const proc = Bun.spawn(["bash", join(app, "run.sh")], {
          env: { PATH: `${stub}:${process.env.PATH as string}`, ...BASE_ENV },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const stdoutP = new Response(proc.stdout).text();
        const stderrP = new Response(proc.stderr).text();
        try {
          const deadline = Date.now() + 5000;
          while (!existsSync(trigger) && Date.now() < deadline) {}
          expect({ phase, trial, triggerOpened: existsSync(trigger) }).toEqual({ phase, trial, triggerOpened: true });
          process.kill(proc.pid, "SIGTERM");
          const code = await proc.exited;
          const gone = await until(() => pidsMatching(`${dir}/`).length === 0, 3000);
          const survivors = pidsMatching(`${dir}/`);
          killPids(survivors);
          const stdout = await stdoutP;
          const stderr = await stderrP;
          expect({ phase, trial, code, gone, survivors, stderr, reports: reportMarkers(stdout) }).toEqual({
            phase,
            trial,
            code: 143,
            gone: true,
            survivors: [],
            stderr: "",
            reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
          });
        } finally {
          killPids(pidsMatching(`${dir}/`));
          try {
            process.kill(proc.pid, "SIGKILL");
          } catch {}
          await proc.exited;
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }, 30000);

  test("SIGTERM and SIGINT during final cleanup still print exactly one report marker (issue #483)", async () => {
    const passedMarker = Buffer.from(JSON.stringify({ status: "passed", log: "ok" })).toString("base64");
    for (const [signal, expectedCode] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-signal-cleanup-")));
      const app = copyApp(dir);
      const stub = stubs(dir);
      const cleanupStarted = join(dir, "cleanup-started");
      const reportLog = join(dir, "report.log");
      writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nif [[ $1 == */batch.js ]]; then printf '{"status":"passed","log":"ok"}\\n'; exit 0; fi\nprintf 'report\\n' >> "${reportLog}"\nprintf 'OPENCI_REPORT:${passedMarker}\\n'\nexit 0\nBUN\nchmod +x "$1/bun/bin/bun"\n`);
      writeFileSync(join(app, "sandbox.sh"), `#!/usr/bin/env bash\nprobe_nested() { :; }\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=openci-empty:77-1; SANDBOX_NESTED=ok; }\ncleanup_sandbox() {\n  [[ -n \${SANDBOX_IMAGE:-} ]] || return 0\n  if [[ ! -e "${cleanupStarted}" ]]; then : > "${cleanupStarted}"; while sleep 0.05; do :; done; fi\n  SANDBOX_IMAGE=""\n}\n`);
      const proc = Bun.spawn(["bash", join(app, "run.sh")], {
        env: { PATH: `${stub}:${process.env.PATH as string}`, ...BASE_ENV },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdoutP = new Response(proc.stdout).text();
      const stderrP = new Response(proc.stderr).text();
      try {
        const started = await until(() => existsSync(cleanupStarted));
        expect({ signal, started }).toEqual({ signal, started: true });
        process.kill(proc.pid, signal);
        const code = await proc.exited;
        const stdout = await stdoutP;
        const stderr = await stderrP;
        expect({ signal, code, stderr, reports: reportMarkers(stdout) }).toEqual({
          signal,
          code: expectedCode,
          stderr: "",
          reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
        });
        expect(existsSync(reportLog)).toBe(false);
      } finally {
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {}
        await proc.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20000);

  test("a signal after cleanup, before report.mjs has printed, keeps the real report (issue #483)", async () => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-signal-report-")));
      const app = copyApp(dir);
      const stub = stubs(dir);
      const reportStarted = join(dir, "report-started");
      const signalSent = join(dir, "signal-sent");
      const marker = Buffer.from(JSON.stringify({ status: "passed", log: "ok" })).toString("base64");
      writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nif [[ $1 == */batch.js ]]; then printf '{"status":"passed","log":"ok"}\\n'; exit 0; fi\n: > "${reportStarted}"\nuntil [[ -e "${signalSent}" ]]; do sleep 0.05; done\nprintf 'OPENCI_REPORT:${marker}\\n'\nBUN\nchmod +x "$1/bun/bin/bun"\n`);
      writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=ok; }\ncleanup_sandbox() { :; }\n");
      const proc = Bun.spawn(["bash", join(app, "run.sh")], {
        env: { PATH: `${stub}:${process.env.PATH as string}`, ...BASE_ENV },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdoutP = new Response(proc.stdout).text();
      try {
        const started = await until(() => existsSync(reportStarted));
        expect({ signal, started }).toEqual({ signal, started: true });
        process.kill(proc.pid, signal);
        writeFileSync(signalSent, "");
        const code = await proc.exited;
        expect({ signal, code, reports: reportMarkers(await stdoutP) }).toEqual({ signal, code: 0, reports: [{ status: "passed", log: "ok" }] });
      } finally {
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {}
        await proc.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20000);

  test("a report.mjs that ends without a whole report line still leaves exactly one report, an error", async () => {
    const whole = Buffer.from(JSON.stringify({ status: "passed", log: "ok" })).toString("base64");
    for (const [name, report, exit] of [
      ["killed before it printed", "kill -KILL $$", 137],
      ["killed in the middle of the line", `printf 'OPENCI_REPORT:${whole.slice(0, 12)}'; kill -KILL $$`, 137],
      ["cut the line and ended well", `printf 'OPENCI_REPORT:${whole.slice(0, 12)}'`, 0],
      ["could not start", "echo 'cannot allocate memory' >&2; exit 1", 1],
      ["ended well but printed nothing", "exit 0", 0],
    ] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-no-report-")));
      try {
        const app = copyApp(dir);
        writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nif [[ $1 == */batch.js ]]; then printf '{"status":"passed","log":"ok"}\\n'; exit 0; fi\n${report}\nBUN\nchmod +x "$1/bun/bin/bun"\n`);
        writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=ok; }\ncleanup_sandbox() { :; }\n");
        const result = await sh(["bash", join(app, "run.sh")], { PATH: `${stubs(dir)}:${process.env.PATH as string}`, ...BASE_ENV });
        expect({ name, code: result.code, reports: reportMarkers(result.stdout) }).toEqual({ name, code: 1, reports: [{ status: "error", log: "the runner could not write its report" }] });
        expect(result.stdout).toContain(`openci: the report program gave no report (exit ${exit})`);
        if (exit === 1) expect(result.stderr).toContain("cannot allocate memory");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("the whole report arrives when the reader is behind and the pipe has less room than the report", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-slow-reader-")));
    try {
      const app = copyApp(dir);
      const started = join(dir, "report-started");
      const result = join(dir, "result.json");
      writeFileSync(result, `${JSON.stringify({ status: "passed", log: "a log line\n".repeat(2000) })}\n`);
      writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nif [[ $1 == */batch.js ]]; then exec cat "${result}"; fi\n: >"${started}"\nexec "${process.execPath}" "$@"\nBUN\nchmod +x "$1/bun/bin/bun"\n`);
      writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=ok; }\ncleanup_sandbox() { :; }\n");
      // 60000 of the pipe's 65536 bytes are taken before run.sh starts; nothing is read until report.mjs has had time to end.
      const read = await sh(["bash", "-c", `{ printf '%59999s\\n' ""; bash "$1"; echo "exit $?"; } | { until [[ -e $2 ]]; do sleep 0.05; done; sleep 2; cat; }`, "_", join(app, "run.sh"), started], { PATH: `${stubs(dir)}:${process.env.PATH as string}`, ...BASE_ENV });
      expect(reportMarkers(read.stdout)).toMatchObject([{ status: "passed", log: expect.stringMatching(/a log line\n$/) }]);
      expect(read.stdout.trimEnd().endsWith("exit 0")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a job program whose result did not fit on the full disk still ends in one error report", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-disk-full-")));
    try {
      const app = copyApp(dir);
      // After the job every write to a file fails, as on a full disk; report.mjs is the real one.
      writeFileSync(join(app, "provision.sh"), `#!/usr/bin/env bash\nmkdir -p "$1/bun/bin"\ncat >"$1/bun/bin/bun" <<'BUN'\n#!/bin/bash\nif [[ $1 == */batch.js ]]; then printf '{"status":"passed","log":"ok"}\\n' >/dev/full; exit 1; fi\nexec "${process.execPath}" "$@"\nBUN\nchmod +x "$1/bun/bin/bun"\n`);
      writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=ok; }\ncleanup_sandbox() { trap '' XFSZ; ulimit -f 0; }\n");
      const result = await sh(["bash", join(app, "run.sh")], { PATH: `${stubs(dir)}:${process.env.PATH as string}`, ...BASE_ENV });
      expect({ code: result.code, reports: reportMarkers(result.stdout) }).toEqual({ code: 1, reports: [{ status: "error", log: "the runner produced an unreadable result" }] });
      expect(result.stdout).toContain("openci: the job program gave no result (exit 1)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sourcing run.sh installs no traps and run_child preserves a child's stdout and exit status", async () => {
    const script = `source "${join(SCRIPTS, "run.sh")}"\ncode=0\nout=$(run_child bash -c 'printf out; exit 7') || code=$?\nprintf '%s|%s|%s' "$(trap -p | wc -l | tr -d ' ')" "$code" "$out"`;
    const { code, stdout, stderr } = await sh(["bash", "-c", script]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "0|7|out", stderr: "" });
  });

  test("run.sh passes OPENCI_JOB_B64 only as an environment value to batch.js", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-run-job-env-")));
    try {
      const app = copyApp(dir);
      const argsLog = join(dir, "args.log");
      const envLog = join(dir, "env.log");
      const job = Buffer.from(JSON.stringify({ file: ".github/workflows/ci.yml", job: "test", matrix: {}, event: { name: "push", action: "", headRef: "", baseRef: "" } })).toString("base64");
      writeFileSync(
        join(app, "provision.sh"),
        `#!/usr/bin/env bash
mkdir -p "$1/bun/bin"
cat >"$1/bun/bin/bun" <<'BUN'
#!/bin/bash
if [[ $1 == */batch.js ]]; then
  printf '%s\\n' "$@" >"${argsLog}"
  env >"${envLog}"
  printf '{"status":"passed","log":""}'
  exit 0
fi
BUN
chmod +x "$1/bun/bin/bun"
`,
      );
      writeFileSync(join(app, "sandbox.sh"), "#!/usr/bin/env bash\nselect_sandbox() { SANDBOX_BIN=/bin/true; SANDBOX_PRLIMIT=/bin/true; SANDBOX_IMAGE=; }\nprobe_nested() { SANDBOX_NESTED=blocked SANDBOX_NESTED_REASON=stub; }\ncleanup_sandbox() { :; }\n");
      const result = await sh(["bash", join(app, "run.sh")], { PATH: `${stubs(dir)}:${process.env.PATH as string}`, ...BASE_ENV, OPENCI_JOB_B64: job });
      expect(result.stderr).toBe("");
      expect(readFileSync(argsLog, "utf8")).not.toContain(job);
      expect(readFileSync(envLog, "utf8").split("\n")).toContain(`OPENCI_JOB_B64=${job}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a forked child running the inherited on_exit trap emits no report marker", async () => {
    const script = `source "${join(SCRIPTS, "run.sh")}"\ntrap on_exit EXIT\n( on_exit )\nexit 0`;
    const { code, stdout, stderr } = await sh(["bash", "-c", script]);
    expect({ code, stderr, reports: reportMarkers(stdout) }).toEqual({
      code: 0,
      stderr: "",
      reports: [{ status: "error", log: "the OpenCI script stopped unexpectedly" }],
    });
  });
});

describe("source proxy address (issue #515)", () => {
  const PASSWORD = "hunter2";
  // curl 8.5.0 refuses each of these and prints it in full, password included.
  const MALFORMED = [
    `http://user:${PASSWORD}/x@127.0.0.1:1`, `http://user:${PASSWORD} x@127.0.0.1:1`, `http://user:${PASSWORD}#x@127.0.0.1:1`, `http://user:${PASSWORD}@127.0.0.1:99999`,
    `http://user:${PASSWORD}@bad host:1`, `ftp://user:${PASSWORD}@127.0.0.1:1`, `http://user:${PASSWORD}`, `http://user:p@${PASSWORD}@127.0.0.1:1`, `http://user:${PASSWORD}@`,
    `http://user%3A${PASSWORD}%40127.0.0.1:1`, `http://user%3a${PASSWORD}%4d.example:1`, `http://user;${PASSWORD}:1`, `http://user:${PASSWORD}@a%zz:1`, `http:////user:${PASSWORD}@127.0.0.1:1`,
  ];
  // None of these can hold a login.
  const PLAIN = [
    "http://127.0.0.1:1", "HTTP://127.0.0.1:1/", "127.0.0.1:1", "proxy_1.example", "https://proxy.example:0443", "http://[::1]:1", "socks5h://127.0.0.1:1", "http://127.0.0.1:", "http:/127.0.0.1:1",
  ];
  // curl 8.5.0 uses each of these, but bun may print it (the first two) or read it differently.
  const LOGINS = [
    `user%3A${PASSWORD}@127.0.0.1:1`, `${PASSWORD}@127.0.0.1:1`, `http://user:${PASSWORD}@127.0.0.1:1`, `user:${PASSWORD}@127.0.0.1:1`, `http://user:%2F${PASSWORD}@[::1]:1/`,
    `http://user:${PASSWORD}[]x@127.0.0.1:1`, `http:/user:${PASSWORD}@127.0.0.1:/`,
  ];
  const WITHHELD = "(withheld: the source proxy's address may hold a login)";
  const VARIABLES = ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"];
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "openci-proxy-address-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const fetchStep = async (env: Record<string, string>, curl?: string) => {
    const workflow = Bun.YAML.parse(readFileSync(join(SCRIPTS, "../.github/workflows/ci.yml"), "utf8")) as { jobs: { openci: { steps: { name: string; run: string }[] } } };
    const script = workflow.jobs.openci.steps.find(({ name }) => name === "Fetch pinned scripts")?.run ?? expect.unreachable("no fetch step");
    if (curl) writeFileSync(join(dir, "curl"), `#!/bin/bash\n${curl}\n`, { mode: 0o755 });
    return sh(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script], { PATH: `${dir}:${process.env.PATH as string}`, HOME: dir, RUNNER_TEMP: dir, OPENCI_SELF_REPO: "example/demo", OPENCI_SELF_SHA: "0".repeat(40), ...env });
  };
  const shown = (env: Record<string, string>) => sh(["bash", "-c", `source "${join(SCRIPTS, "run.sh")}"; if no_proxy_login; then echo shown; else echo withheld; fi`], { PATH: process.env.PATH as string, ...env });

  test("the real curl's error for a malformed address is withheld in the workflow's fetch, and run.sh withholds it too", async () => {
    for (const address of MALFORMED) for (const variable of VARIABLES) {
      // curl retries exit code 5 for 7 s; the last --retry wins.
      const { code, stdout, stderr } = await fetchStep({ [variable]: address }, `exec ${Bun.which("curl")} "$@" --retry 0`);
      expect({ address, code, out: stdout + stderr }).toEqual({ address, code: 1, out: expect.stringContaining(`): ${WITHHELD}\n`) });
      expect(stdout).toMatch(/^OPENCI_REPORT:/m);
      expect(stdout + stderr).not.toContain(PASSWORD);
      expect({ address, ...(await shown({ [variable]: address })) }).toMatchObject({ address, stdout: "withheld\n" });
    }
  }, 60_000);

  test("an address that may hold a login hides the error text also when curl uses another variable", async () => {
    for (const address of [...LOGINS, ...MALFORMED]) expect({ address, ...(await shown({ https_proxy: "http://proxy.example:3128", ALL_PROXY: address })) }).toMatchObject({ address, stdout: "withheld\n" });
  });

  test("an address without a login does not hide the error text", async () => {
    for (const address of PLAIN) expect({ address, ...(await shown({ HTTPS_PROXY: address })) }).toMatchObject({ address, stdout: "shown\n" });
  });

  test("ci.yml, run.sh and source.ts have the same check", () => {
    const check = (text: string) => { const start = text.indexOf("no_proxy_login() {"); return text.slice(start, text.indexOf("\n}\n", start)); };
    const steps = (Bun.YAML.parse(readFileSync(join(SCRIPTS, "../.github/workflows/ci.yml"), "utf8")) as { jobs: { openci: { steps: { name: string; run: string }[] } } }).jobs.openci.steps;
    const inRunner = check(readFileSync(join(SCRIPTS, "run.sh"), "utf8"));
    const pattern = /plain='(.+)'/.exec(inRunner)?.[1] ?? expect.unreachable("no pattern");
    expect(check(steps.find(({ name }) => name === "Fetch pinned scripts")?.run ?? "")).toBe(inRunner);
    expect(readFileSync(join(import.meta.dir, "../src/source.ts"), "utf8")).toContain(`/${pattern.replaceAll("/", "\\/")}/i;`);
  });

  test("a failed fetch shows curl's error, but only the exit code when the address has a login", async () => {
    const curl = `echo "curl: (56) refused ${PASSWORD}" >&2; exit 56`;
    const plain = await fetchStep({ HTTPS_PROXY: "http://proxy.example:3128" }, curl);
    expect(plain.stdout).toContain(`openci: could not fetch run.sh (curl exit 56): curl: (56) refused ${PASSWORD}\n`);
    for (const variable of VARIABLES) {
      const { code, stdout, stderr } = await fetchStep({ [variable]: `http://user:${PASSWORD}@proxy.example:3128` }, curl);
      expect(code).toBe(1);
      expect(stdout).toContain("openci: could not fetch run.sh (curl exit 56): (withheld: the source proxy's address may hold a login)\n");
      expect(stdout + stderr).not.toContain(PASSWORD);
    }
  });
});
