import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETUP_LINE } from "../src/install-scripts.ts";
import { LogCapture } from "../src/logcapture.ts";
import { gapReport, isPreparation, onlyDelivers, setsUp, type Gaps } from "../src/run-gaps.ts";
import { deriveFromSources } from "../src/workflow.ts";

const PNPM = { step: "2", name: "pnpm", reason: "unsupported action pnpm/action-setup@v4", sets: ["pnpm"] };
const setup: Gaps = { leftOut: [PNPM], blanked: [], own: [] };
const deploy: Gaps = { leftOut: [], blanked: [{ step: "4", name: "Deploy", secrets: ["TOKEN"], delivers: true }], own: [] };
const suite: Gaps = { leftOut: [], blanked: [{ step: "4", name: "Run suite", secrets: ["TOKEN"], delivers: false }], own: [] };
/** The log of a job whose last step fails: earlier output, then what that step printed. */
const log = (step: string, printed: string, before = ""): string => `[openci] step 2: pnpm - skipped: unsupported action\n${before}[openci] step ${step}: last\n${printed}\n[openci] step ${step} failed (exit 1)\n`;
const TESTS = "[openci] step 3: test\n";

describe("a failure is called ours only on evidence", () => {
  test.each<[string, Gaps, string]>([
    ["bash misses the program of a left-out setup step", setup, log("3", "bash: line 1: pnpm: command not found")],
    ["dash does", setup, log("3", "sh: 1: pnpm: not found")],
    ["env does", setup, log("3", "/usr/bin/env: 'pnpm': No such file or directory")],
    ["a build script does", { ...setup, leftOut: [{ ...PNPM, sets: ["protoc"] }] }, log("3", "error: Could not find `protoc`. If it is installed, set PROTOC")],
    ["a deploy step fails without its secret", deploy, log("4", "Error: no token")],
    ["a deploy step fails after tests that passed", deploy, log("4", "Error: no token", `${TESTS} 12 pass\n 0 fail\nRan 12 tests across 2 files.\n`)],
    ["a step is refused by a service without its secret", suite, log("4", "npm error 401 Unauthorized")],
  ])("%s", (_name, gaps, text) => {
    expect(gapReport("failed", text, gaps).notCode).toStartWith("step ");
    expect(gapReport("passed", text, gaps).notCode).toBeNull();
  });

  test.each<[string, Gaps, string]>([
    ["a compile error after a left-out setup step", setup, log("3", "src/a.ts(1,1): error TS2304: Cannot find name 'pnpm'.")],
    ["a compiler that misses a name in the code", setup, log("3", "error[E0425]: could not find `pnpm` in `crate`")],
    ["another program is missing", setup, log("3", "bash: line 1: mytool: command not found")],
    ["the setup step comes later", { ...setup, leftOut: [{ ...PNPM, step: "9" }] }, log("3", "pnpm: command not found")],
    ["the left-out step only uses the program", { ...setup, leftOut: [{ ...PNPM, sets: setsUp(null, "pnpm ci && pnpm build # install pnpm") }] }, log("3", "pnpm: command not found")],
    ["CMake or pip misses a package", { ...setup, leftOut: [{ ...PNPM, sets: ["ZLIB", "x"] }] }, log("3", "Could not find a package configuration file provided by ZLIB\nERROR: Could not find a version that satisfies x")],
    ["a test step cannot load its code", suite, log("4", "ImportError: cannot import name 'app' from 'src'")],
    ["a test asserts on a refusal", suite, log("4", "AssertionError: expected status 401 to equal 200\nHTTP 401 Unauthorized")],
    ["a failure in JSON came before", deploy, log("4", "Error: no token", `${TESTS}{"Action":"fail","Test":"TestA"}\n`)],
    ["a line too long to read came before", deploy, log("4", "Error: no token", `${TESTS}${"x".repeat(600)}\n`)],
    ["tests ran in the step that misses the program", setup, log("3", "Ran 3 tests across 1 file.\npnpm: command not found")],
    ["a build step fails without a word about its secret", suite, log("4", "error: expected ;")],
    ["a deploy step that shows test results", deploy, log("4", "# tests 3\n# fail 1")],
    ["a deploy step with a failed test and no count", deploy, log("4", "FAIL src/a.test.ts")],
    ["another step failed than the one without its secret", deploy, log("5", "Error: x")],
    ["a test failure passed over with continue-on-error", deploy, log("4", "Error: no token", `${TESTS}boom\n[openci] step 3 failed (exit 1) - continue-on-error\n`)],
    ["a test failure passed over with || true", deploy, log("4", "Error: no token", `${TESTS} 11 pass\n 1 fail\nRan 12 tests across 2 files.\n`)],
    ["the same from pytest", deploy, log("4", "Error: no token", `${TESTS}=== 1 failed, 4 passed in 0.12s ===\n`)],
    ["the same from go, in color", deploy, log("4", "Error: no token", `${TESTS}\x1b[31m--- FAIL: TestA (0.00s)\x1b[0m\n`)],
    ["a cut log, which may hide one", deploy, log("4", "Error: no token", "\n[... 90 bytes of output truncated ...]\n")],
    ["a log that ends another way (timeout)", deploy, "[openci] step 4: last\n[openci-runner] timed out after 60s\n"],
  ])("not when %s", (_name, gaps, text) => {
    expect(gapReport("failed", text, gaps).notCode).toBeNull();
  });
});

test.each<[string, string | null, string, boolean]>([
  ["git add scripts/lint", null, "lint", false], ["git commit -m 'install lint'", null, "lint", false], ["echo add lint", null, "lint", false], ["echo 'x; apt-get install lint'", null, "lint", false],
  ["apt-get remove -y lint", null, "lint", false], ["curl -O https://x.dev/lint", null, "lint", false], ["npm run add-lint", null, "lint", false], ["npm install lint", null, "lint", false], ["cargo add lint", null, "lint", false],
  ["pip install -r lint.txt", null, "lint", false], ["pip install ./lint", null, "lint", false], ["cat <<E > a\nbrew install lint\nE", null, "lint", false], ["npm ci", null, "npm", false],
  ["npm install -g just --tag next", null, "next", false], ["npm install -g lint-staged", null, "lint", false], ["apt-get install -y build-essential", null, "build", false], ["pip install --trusted-host pypi.org just", null, "pypi.org", false],
  ["echo 'a\nbrew install lint'", null, "lint", false], ["", "some/uninstall-tool@v1", "tool", false], ["", "foo/premise@v1", "mise", false], ["", "some/check-format@v1", "format", false], ["", "taiki-e/install-action@v2", "lint", false],
  ["", "docker/build-push-action@v6", "lint", false], ["", "./.github/actions/lint", "lint", false],
  ["if ! command -v just; then sudo -E apt-get -y install just; fi", null, "just", true], ["apt-get install -y a \\\n  just", null, "just", true], ["npm install -g 'just@1'", null, "just", true], ["npm i just --global", null, "just", true],
  ["go install github.com/x/just/cmd/just@v1", null, "just", true], ["python -m pip install just==1", null, "just", true], ["", "extractions/setup-just@v2", "just", true], ["", "arduino/setup-protoc@v3", "protoc", true], ["", "pnpm/action-setup@v4", "pnpm", true], ["apt-get install -y protobuf-compiler", null, "protoc", true], ["pip install -q --user just", null, "just", true],
  ["", "subosito/flutter-action@v2", "flutter", true],
])("%s %p sets %s up: %p", (script, uses, program, expected) => {
  const sets = setsUp(uses, uses === null ? script : null);
  expect(gapReport("failed", log("3", `${program}: command not found`), { leftOut: [{ ...PNPM, sets }], blanked: [], own: [] }).notCode !== null).toBe(expected);
});

test.each([
  ["Deploy ./deploy.sh", true], ["Publish npm publish", true], ["Release cargo publish", true],
  ["Run suite pytest", false], ["Run suite npx vitest", false], ["Run suite npx jest", false], ["Fetch ./fetch.sh", false], ["Test and deploy make all", false],
])("%s only delivers: %p", (text, expected) => {
  expect(onlyDelivers(text)).toBe(expected);
});

test.each<[string, boolean]>([
  ["echo ok", true],
  ["printf '%s\\n' ok", true],
  ["true", true],
  [":", true],
  ["mkdir -p build", true],
  ["git config --global user.name test", true],
  ["npm ci", true],
  ["npm install", true],
  ["yarn install", true],
  ["pnpm install", true],
  ["bun install", true],
  ["pip install -r ./requirements.txt", true],
  ["cargo install cargo-nextest", true],
  ["python -m pip install -q --user just", true],
  ["apt-get update", true],
  ["apt-get install -y jq", true],
  ["sudo -E apt-get -y install just", true],
  ["cargo fetch", true],
  ["go mod download", true],
  ["rustup component add clippy", true],
  ["echo ok && mkdir -p build && npm ci", true],
  ["npm install -g @scope/tool@1.2.3", true],
  ["go install golang.org/x/tools/cmd/goimports@latest", true],
  ["pip install 'ruff==0.4.1' tox[extra]", true],
  ["echo \"$(echo ok)\"", false],
  ["echo $(( $(npm test) ))", false],
  ["echo $(( 1/0 ))", false],
  ["echo ${{ matrix.v }}", false],
  ["echo " + "x".repeat(1900), true],
  ["echo " + "x".repeat(2000), false],
  ["echo $[1/0]", false],
  ["echo ${X:?missing}", false],
  ["echo <<EOF\n$(npm test)\nEOF", false],
  ["pip install -e .", false],
  ["pip install --editable=.", false],
  ["pip install --editable=./pkg", false],
  ["pip install -e./pkg", false],
  ["pip install -e pkg", false],
  ["pip install -e \"$PWD\"", false],
  ["pip install \"$PWD\"", false],
  ["pip install /work", false],
  ["pip install tests/pkg", false],
  ["pip install app-1.0.0.tar.gz", false],
  ["pip install APP.WHL", false],
  ["npm install app-1.0.0.tgz", false],
  ["npm install app@app-1.0.0.tgz", false],
  ["npm install app@1.0.tgz", false],
  ["gem install app-1.0.0.gem", false],
  ["sudo apt-get install -y app.deb", false],
  ["npm install -g pnpm@9 typescript@^5.4.x", true],
  ["conda install python=3.12", true],
  ["npm install \"$PWD\"", false],
  ["yarn add file:.", false],
  ["sudo -E pip install --editable=.", false],
  ["python -m pip install --editable=.", false],
  ["pipx install --editable=.", false],
  ["pip install '.[dev]'", false],
  ["cargo install --path crates/cli", false],
  ["go install ./...", false],
  [": ${X:=$(make)}", false],
  ["./echo", false],
  ["npm ci && npm test", false],
  ["make", false],
  ["pip install -e . && pytest", false],
  ["./install.sh", false],
  ["npm test", false],
  ["pytest", false],
  ["cargo build", false],
  ["go test ./...", false],
  ["npm run build", false],
  ["make test", false],
  ["echo ok && make", false],
  ["echo \"$(npm test)\"", false],
  ["git status", false],
  ["npm install && ./configure", false],
  ["mkdir -p build && test -f x", false],
  ["", true],
])("preparation %p: %p", (script, expected) => {
  expect(isPreparation(script)).toBe(expected);
});

test("left-out steps are listed as far as they fit, without those in a branch that did not run", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...PNPM, step: String(i + 1), name: "한".repeat(60) }));
  const text = many.slice(1).map(({ step }) => `[openci] step ${step}: x - skipped: y\n`).join("");
  const { leftOut, leftOutTotal } = gapReport("passed", text, { leftOut: many, blanked: [], own: [] });
  expect(leftOutTotal).toBe(39);
  expect(leftOut[0]).toStartWith("step 2: ");
  expect(Buffer.byteLength(JSON.stringify(leftOut))).toBeLessThan(1000);
});

// What apt printed in a real run on a virtual machine, once for the checkout's git and once for the make a test step called.
const APT = ["debconf: delaying package configuration, since apt-utils is not installed", "W: chown to root:adm of file /var/log/apt/term.log failed - OpenLog (22: Invalid argument)"];
const JUST = { step: "3", name: "extractions/setup-just@v2", reason: "unsupported action extractions/setup-just@v2", sets: ["just"] };
const realLog = (...beforeJust: string[]): string =>
  [
    "[openci] derived from .github/workflows/go.yml, job build (build): 5 steps",
    "[openci] step 1: Setup Go",
    "[openci] note: actions/setup-go@v5: requested go-version 1.21.x, using the mounted Go: go version go1.27.5 linux/arm64",
    "[openci] step 2: Checkout code",
    "[openci] installing git ca-certificates",
    ...APT,
    "[openci] step 3: extractions/setup-just@v2 - skipped: unsupported action extractions/setup-just@v2",
    "[openci] step 4: Build",
    ...beforeJust,
    "[openci] step 5: just check",
    "bash: line 1: just: command not found",
    "[openci] step 5 failed (exit 127)",
    "",
  ].join("\n");

describe("the runner's own output is no failure of the job", () => {
  const gaps: Gaps = { leftOut: [JUST], blanked: [], own: ["1", "2"] };
  test.each<[string, string[], boolean]>([
    ["the checkout installs git", [], true],
    ["a step calls make, which its launcher installs", ["make is not installed yet; installing it", "installing make", ...APT].map((line) => SETUP_LINE + line), true],
    ["the same words come from a command of the job", APT, false],
    ["a step of the job failed and was passed over", ["[openci] step 4 failed (exit 1) - continue-on-error"], false],
  ])("when %s", (_name, lines, ours) => {
    expect(gapReport("failed", realLog(...lines), gaps).notCode !== null).toBe(ours);
  });

  test("a setup step of the runner that failed and was passed over still counts", () => {
    const text = realLog().replace("[openci] step 3:", "[openci] step 2 failed (exit 1) - continue-on-error\n[openci] step 3:");
    expect(gapReport("failed", text, gaps).notCode).toBeNull();
  });
});

test("the report of a real run at 1349fbbb, a job that misses setup-just, is ours", async () => {
  const dir = join(import.meta.dir, "fixtures/missing-setup");
  const text = await Bun.file(join(dir, "ci.yml")).text();
  const { log } = (await Bun.file(join(dir, "new-in-order.json")).json()) as { log: string };
  const { gaps } = deriveFromSources([{ path: ".github/workflows/ci.yml", text }], { sha: "a".repeat(40), repository: "openci-network/demo-ci" }) ?? expect.unreachable("expected a derived workflow");
  expect(gapReport("failed", log, gaps).notCode).toBe("step 3 needs just, and OpenCI left out step 2 (extractions/setup-just@v3), which sets it up");
});

describe("the log keeps the order in which a derived script writes to its two streams", () => {
  const derived = (...steps: string[]) =>
    deriveFromSources([{ path: ".github/workflows/ci.yml", text: ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...steps.map((line) => "      " + line)].join("\n") }], { sha: "a".repeat(40), repository: "o/r" }) ?? expect.unreachable("expected a derived workflow");
  /** Reads the two pipes as sandbox.ts does, one of them late, as a busy runner may. */
  async function capture(script: string, late: "stdout" | "stderr", ms: number): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "openci-order-"));
    try {
      const file = join(dir, "derived.sh");
      writeFileSync(file, script.replace("RUNNER_TEMP=/root/runner-temp", "RUNNER_TEMP=" + dir));
      const proc = Bun.spawn(["bash", file], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const log = new LogCapture(1_000_000);
      const pump = async (name: "stdout" | "stderr") => {
        if (name === late) await Bun.sleep(ms);
        for await (const chunk of proc[name]) log.push(chunk);
      };
      await Promise.all([pump("stdout"), pump("stderr")]);
      await proc.exited;
      return log.text();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const missing = derived("- uses: extractions/setup-just@v2", "- run: echo building; echo note >&2", "- run: just check");

  test.each(["stdout", "stderr"] as const)("a missing program is seen in its step however late %s is read", async (late) => {
    for (const ms of [0, 1, 5, 20, 60, 150]) {
      const log = await capture(missing.script, late, ms);
      expect(log).toMatch(/building\nnote\n\[openci\] step 3: just check\n.*just: command not found\n\[openci\] step 3 failed \(exit 127\)\n$/);
      expect(gapReport("failed", log, missing.gaps).notCode).toStartWith("step 3 needs just");
    }
  });

  test("a step that sends one of its streams elsewhere still does", async () => {
    const { script } = derived("- run: |", "    both() { echo out; echo err >&2; }", "    both 2>err.txt; both >out.txt", "    echo \"files=$(cat out.txt err.txt | tr '\\n' ,)\"", "    echo \"kept=$(both 2>/dev/null)\"");
    expect(await capture(script, "stderr", 0)).toContain("\nout\nerr\nfiles=out,err,\nkept=out\n");
  });
});
