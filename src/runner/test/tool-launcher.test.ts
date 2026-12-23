import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPONENT_TOOL_DIR, SETUP_LINE, TOOL_DIR, TOOL_LAUNCHER, TOOL_LAUNCHERS } from "../src/install-scripts.ts";
import { deriveFromSources } from "../src/workflow.ts";

/** Calls after which the stand-ins stop on their own, so a launcher that starts itself again fails the test instead of the machine. */
const CALL_LIMIT = 10;

describe("tool launcher", () => {
  let dir: string;
  const lines = (name: string): number => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n").length : 0);
  const script = (name: string, body: string, shell = "/bin/sh"): void => writeFileSync(join(dir, name), `#!${shell}\n${body}\n`, { mode: 0o755 });
  /** An apt-get that records its calls and, on install, runs `install`. */
  const aptGet = (install: string, shell?: string): void => script("bin/apt-get", `echo "$*" >>"${dir}/apt.log"\ncase "$1" in install) ${install} ;; esac`, shell);
  const launcher = (): string => TOOL_LAUNCHER.replaceAll(TOOL_DIR, join(dir, "tools")).replaceAll(COMPONENT_TOOL_DIR, join(dir, "rust-tools")).replaceAll("/tmp/.openci-tools.lock", join(dir, "lock"));
  const provideNinja = (): string => `printf '#!/bin/bash\\necho "real-ninja $*"\\n' >"${dir}/bin/ninja"; chmod +x "${dir}/bin/ninja"`;

  function ninja(path: string, env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
    const run = Bun.spawnSync(["/usr/bin/timeout", "-k", "1", "5", join(dir, "tools/ninja"), "a b"], { env: { HOME: dir, PATH: path.replaceAll("DIR", dir), ...env }, stdin: "ignore" });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openci-launcher-"));
    for (const sub of ["bin", "tools", "host"]) mkdirSync(join(dir, sub));
    symlinkSync(join(dir, "tools"), join(dir, "link"));
    for (const tool of ["flock", "chmod"]) symlinkSync(Bun.which(tool) ?? `/usr/bin/${tool}`, join(dir, "bin", tool));
    writeFileSync(join(dir, "tools/ninja"), launcher(), { mode: 0o755 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test.each(["DIR/bin:DIR/tools", "DIR/tools:DIR/bin", "DIR/bin:DIR/tools/", "DIR/tools/:DIR/bin", "DIR/bin:/DIR/tools", "DIR/tools/.:DIR/bin", "DIR/bin:DIR/link", "DIR/link:DIR/bin"])(
    "installs the tool once and runs it, never itself, with PATH=%s",
    (path) => {
      aptGet(provideNinja());
      expect(ninja(path)).toMatchObject({ code: 0, out: "real-ninja a b\n" });
      expect(ninja(path)).toMatchObject({ code: 0, out: "real-ninja a b\n", err: "" });
      expect(lines("apt.log")).toBe(2); // update and install
    },
  );

  test.each([["gpg", "gnupg"], ["gpg2", "gnupg2"]])("%s installs %s and still reads what is piped into it, as in curl | gpg --dearmor", (tool, packages) => {
    aptGet(`printf '#!/bin/bash\\necho "$1:$(</dev/stdin)"\\n' >"${dir}/bin/${tool}"; chmod +x "${dir}/bin/${tool}"`);
    expect(TOOL_LAUNCHERS).toContain(tool);
    writeFileSync(join(dir, "tools", tool), launcher(), { mode: 0o755 });
    const run = Bun.spawnSync(["/usr/bin/timeout", "-k", "1", "5", join(dir, "tools", tool), "--dearmor"], { env: { HOME: dir, PATH: `${dir}/bin:${dir}/tools` }, stdin: Buffer.from("KEY") });
    expect({ code: run.exitCode, out: run.stdout.toString() }).toEqual({ code: 0, out: "--dearmor:KEY\n" });
    expect(readFileSync(join(dir, "apt.log"), "utf8")).toContain(` ${packages}\n`);
  });

  test("every line of an installation is marked, so it is not taken for output of the job (what it printed on a real machine)", () => {
    const warning = "W: chown to root:adm of file /var/log/apt/term.log failed - OpenLog (22: Invalid argument)";
    aptGet(`echo '${warning}' >&2; ${provideNinja()}`);
    const { code, out, err } = ninja("DIR/bin:DIR/tools");
    expect({ code, out }).toEqual({ code: 0, out: "real-ninja a b\n" });
    expect(err.trimEnd().split("\n")).toEqual(["ninja is not installed yet; installing it", "installing ninja-build", warning].map((line) => SETUP_LINE + line));
  });

  test("a program the installation leaves running delays neither the tool nor the next installation, and can go on printing", async () => {
    const daemon = `i=0; while [ ! -e "${dir}/stop" ] && [ $i -lt 100 ]; do /usr/bin/sleep 0.1; i=$((i+1)); done; echo late >&2; echo alive >"${dir}/alive"`;
    aptGet(`printf unfinished >&2; if [ ! -e "${dir}/started" ]; then : >"${dir}/started"; ( ${daemon} ) & fi; ${provideNinja()}`);
    for (let i = 0; i < 2; i++) {
      const run = ninja("DIR/bin:DIR/tools");
      expect(run).toMatchObject({ code: 0, out: "real-ninja a b\n" });
      expect(run.err).toEndWith(`${SETUP_LINE}unfinished\n`);
      rmSync(join(dir, "bin/ninja"));
    }
    writeFileSync(join(dir, "stop"), "");
    for (let i = 0; i < 50 && !existsSync(join(dir, "alive")); i++) await Bun.sleep(100);
    expect(existsSync(join(dir, "alive"))).toBe(true);
  }, 20_000);

  test("a tool that cannot be installed is reported, wherever its launcher is on PATH", () => {
    aptGet(":");
    for (const path of ["DIR/bin:DIR/tools", "DIR/link:DIR/bin"]) {
      const run = ninja(path);
      expect(run).toMatchObject({ code: 127, out: "" });
      expect(run.err).toContain("[openci] ninja could not be installed");
    }
  });

  test.each(["/bin/sh", "/bin/bash"])("a BASH_ENV file that calls the missing tool does not start the launcher again and again (apt-get run by %s)", (shell) => {
    aptGet(provideNinja(), shell);
    writeFileSync(join(dir, "benv"), `echo x >>"${dir}/benv.log"\nn=0; while read -r _; do n=$((n+1)); done <"${dir}/benv.log"\n[ "$n" -lt ${CALL_LIMIT} ] || exit 9\n[ -n "$IN_BENV" ] || IN_BENV=1 ninja >/dev/null\n`);
    expect(ninja("DIR/bin:DIR/tools", { BASH_ENV: join(dir, "benv") })).toMatchObject({ code: 0, out: "real-ninja a b\n" });
    expect(lines("apt.log")).toBe(2);
    // Only the real tool, a bash script here, reads the file: once for the call and once for the call the file makes.
    expect(lines("benv.log")).toBe(2);
  });

  test("a tool that its own installer calls is refused instead of installed again", () => {
    aptGet(`[ "$(wc -l <"${dir}/apt.log")" -lt ${CALL_LIMIT} ] || exit 9; ninja; echo "inner=$?" >>"${dir}/inner.log"; ${provideNinja()}`);
    symlinkSync(Bun.which("wc") ?? "/usr/bin/wc", join(dir, "bin/wc"));
    const run = ninja("DIR/bin:DIR/tools");
    expect(run).toMatchObject({ code: 0, out: "real-ninja a b\n" });
    expect(run.err).toContain(`${SETUP_LINE}ninja was called by its own installer`);
    expect(readFileSync(join(dir, "inner.log"), "utf8")).toBe("inner=127\n");
    expect(lines("apt.log")).toBe(2);
  });

  test("in a derived workflow the launchers and the apt-get wrapper each run the real program once", () => {
    writeFileSync(join(dir, "tools/curl"), launcher(), { mode: 0o755 });
    for (const tool of ["bash", "mkdir", "rm", "cat", "awk", "sed", "env", "tr", "head", "grep"]) symlinkSync(Bun.which(tool) ?? `/usr/bin/${tool}`, join(dir, "host", tool));
    script("bin/rg", "echo 'ripgrep 13.0.0'");
    script("bin/dpkg", `echo "$*" >>"${dir}/dpkg.log"`);
    // The real apt-get: "install ... curl" and "install ... ninja-build" provide those programs.
    script("bin/apt-get", `echo "$*" >>"${dir}/apt.log"\ncase "$*" in\n  *" curl "*) printf '#!/bin/sh\\nexit 0\\n' >"${dir}/bin/curl"; chmod +x "${dir}/bin/curl" ;;\n  *ninja-build) ${provideNinja()} ;;\nesac`);
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - run: apt-get install -y ripgrep", "      - run: ninja 'a b'"].join("\n");
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha: "0".repeat(40), repository: "octo/demo" });
    const text = (derived?.script ?? "").replaceAll(TOOL_DIR, join(dir, "tools")).replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}/tmp`);
    const run = Bun.spawnSync(["/usr/bin/timeout", "-k", "1", "10", "/bin/bash", "-c", text], { cwd: dir, env: { HOME: dir, PATH: `${dir}/bin:${dir}/host:${dir}/tools` }, stdin: "ignore" });
    const log = run.stdout.toString() + run.stderr.toString();
    expect(run.exitCode, log).toBe(0);
    expect(log).toContain("real-ninja a b");
    expect(log).toContain("ripgrep 14 installed");
    expect(readFileSync(join(dir, "apt.log"), "utf8").trim().split("\n")).toEqual([
      "install -y ripgrep",
      "update -qq",
      "install -y -qq --no-install-recommends curl ca-certificates",
      "update -qq",
      "install -y -qq --no-install-recommends ninja-build",
    ]);
    expect(lines("dpkg.log")).toBe(1);
  });

  describe("rust components (#498)", () => {
    const COMPONENT_TOOLS = ["cargo-clippy", "cargo-fmt", "clippy-driver", "rustfmt"];
    const readLog = (name: string): string[] => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);

    /** Like the real one, a stand-in rustup acts as the tool whose name it is started under and fails while that tool's component is missing. */
    const RUSTUP = `#!/bin/bash
name=\${0##*/}
component() { case "$1" in cargo-fmt|rustfmt) echo rustfmt ;; *clippy*) echo clippy ;; esac; }
has() { [ -z "$(component "$1")" ] || [ -e "$HOME/\${2:-stable}-$(component "$1")" ]; }
toolchain=\${RUSTUP_TOOLCHAIN:-stable}
if [ "$name" = rustup ]; then
  verb=$1; shift; [ "$verb" != component ] || shift
  if [ "$1" = --toolchain ]; then toolchain=$2; shift 2; fi
  case "$verb" in
    which) has "$1" "$toolchain" ;;
    update) for t in ${COMPONENT_TOOLS.join(" ")}; do ln -sf rustup "$HOME/.cargo/bin/$t"; done ;;
    component) [ "$toolchain" != linked ] || { echo "error: toolchain 'linked' does not support components" >&2; exit 1; }
      echo "$toolchain $1" >>"$HOME/components.log"; : >"$HOME/$toolchain-$1" ;;
  esac
  exit
fi
case "$1" in +*) toolchain=\${1#+}; shift ;; esac
if [ "$name" = cargo ] && [ "$1" = fmt ]; then shift; exec cargo-fmt fmt "$@"; fi
has "$name" "$toolchain" || { echo "error: '$name' is not installed for the toolchain" >&2; exit 1; }
echo "$name $toolchain $*"`;

    const call = (command: string, env: Record<string, string> = {}) => {
      const run = Bun.spawnSync(["/usr/bin/timeout", "-k", "1", "10", "/bin/bash", "-c", command], { env: { HOME: dir, PATH: `${dir}/rust-tools:${dir}/.cargo/bin:${dir}/bin:/usr/bin:/bin:${dir}/tools`, ...env }, stdin: "ignore" });
      return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
    };

    beforeEach(() => {
      for (const tool of ["cargo", "rustc", "rustup", ...COMPONENT_TOOLS]) writeFileSync(join(dir, "tools", tool), launcher(), { mode: 0o755 });
      mkdirSync(join(dir, "rust-tools"));
      for (const tool of COMPONENT_TOOLS) symlinkSync(join(dir, "tools", tool), join(dir, "rust-tools", tool));
      for (const tool of ["cc", "g++", "pkg-config", "make"]) script(`bin/${tool}`, "exit 0");
      writeFileSync(join(dir, "rustup-stub"), RUSTUP, { mode: 0o755 });
      // The downloaded installer: rustup itself and a proxy for every tool, whether or not its component is installed.
      writeFileSync(join(dir, "installer"), `echo x >>"$HOME/rustup.log"; mkdir -p "$HOME/.cargo/bin"; cp "$HOME/rustup-stub" "$HOME/.cargo/bin/rustup"\nfor t in cargo rustc ${COMPONENT_TOOLS.join(" ")}; do ln -sf rustup "$HOME/.cargo/bin/$t"; done\n[ ! -e "$HOME/after-proxies" ] || . "$HOME/after-proxies"\n`);
      script("bin/curl", `exec /bin/cat "${dir}/installer"`);
    });

    test.each([
      ["cargo fmt --check", "cargo-fmt stable fmt --check\n", "stable rustfmt"],
      ["rustfmt --version", "rustfmt stable --version\n", "stable rustfmt"],
      ["cargo-clippy clippy", "cargo-clippy stable clippy\n", "stable clippy"],
      ["clippy-driver -V", "clippy-driver stable -V\n", "stable clippy"],
      ["rustfmt +nightly --version", "rustfmt nightly --version\n", "nightly rustfmt"],
      ["RUSTUP_TOOLCHAIN=beta cargo fmt", "cargo-fmt beta fmt\n", "beta rustfmt"],
    ])("%s adds its component on the first call only", (command, out, component) => {
      expect(call(command)).toMatchObject({ code: 0, out });
      expect(call(command)).toMatchObject({ code: 0, out, err: "" });
      expect(readLog("components.log")).toEqual([component]);
      expect(lines("rustup.log")).toBe(1);
    });

    test("cargo build and cargo test add no component, and a later cargo fmt still works", () => {
      expect(call("cargo build && cargo test")).toMatchObject({ code: 0, out: "cargo stable build\ncargo stable test\n" });
      expect(readLog("components.log")).toEqual([]);
      expect(call("cargo fmt")).toMatchObject({ code: 0, out: "cargo-fmt stable fmt\n" });
      expect(lines("rustup.log")).toBe(1);
    });

    test("cargo fmt works after rustup put its proxies back", () => {
      expect(call("rustup update stable && cargo fmt")).toMatchObject({ code: 0, out: "cargo-fmt stable fmt\n" });
      expect(readLog("components.log")).toEqual(["stable rustfmt"]);
    });

    test.each([
      'export PATH="$HOME/.cargo/bin:$PATH"; cargo fmt',
      'cargo build >&2; export PATH="$HOME/.cargo/bin:$PATH"; cargo fmt',
    ])("cargo fmt works when the job puts the cargo directory in front of PATH: %s", (command) => {
      expect(call(command)).toMatchObject({ code: 0, out: "cargo-fmt stable fmt\n" });
      expect(readLog("components.log")).toEqual(["stable rustfmt"]);
    });

    test("a rustfmt that is not rustup's is used as it is and survives a failed install", () => {
      mkdirSync(join(dir, ".cargo/bin"), { recursive: true });
      script(".cargo/bin/rustfmt", 'echo "own $*"');
      writeFileSync(join(dir, "after-proxies"), "exit 1");
      writeFileSync(join(dir, "installer"), readFileSync(join(dir, "installer"), "utf8").replace(" rustfmt;", ";"));
      expect(call("cargo build").code).toBe(127);
      expect(call("rustfmt a")).toMatchObject({ code: 0, out: "own a\n", err: "" });
    });

    test("a toolchain that already has the tool needs no component", () => {
      writeFileSync(join(dir, "linked-rustfmt"), "");
      expect(call("cargo build && rustfmt +linked --version")).toMatchObject({ code: 0, out: "cargo stable build\nrustfmt linked --version\n" });
      expect(readLog("components.log")).toEqual([]);
    });

    test("a call made while another one is still installing waits for it", () => {
      writeFileSync(join(dir, "after-proxies"), `: >"$HOME/proxies"; while [ ! -e "$HOME/second" ]; do sleep 0.05; done; sleep 0.3`);
      const both = `rustfmt a & first=$!; while [ ! -e "$HOME/proxies" ]; do sleep 0.05; done; : >"$HOME/second"; rustfmt b; second=$?; wait $first; echo "$? $second"`;
      expect(call(both).out.trim().split("\n").sort()).toEqual(["0 0", "rustfmt stable a", "rustfmt stable b"]);
      expect(lines("rustup.log")).toBe(1);
    });

    test("an install that failed halfway is done again on the next call", () => {
      writeFileSync(join(dir, "after-proxies"), "exit 1");
      expect(call("cargo fmt").code).toBe(127);
      rmSync(join(dir, "after-proxies"));
      expect(call("cargo fmt")).toMatchObject({ code: 0, out: "cargo-fmt stable fmt\n" });
    });

    test("a component that cannot be added is reported", () => {
      writeFileSync(join(dir, "rustup-stub"), RUSTUP.replace(': >"$HOME/$toolchain-$1"', "exit 1"), { mode: 0o755 });
      const run = call("rustfmt --version");
      expect(run).toMatchObject({ code: 127, out: "" });
      expect(run.err).toContain("[openci] rustfmt could not be installed");
    });
  });
});
