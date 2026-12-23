import { DENO_INSTALL, rustupInstall, SHELL_HELPERS, sq } from "./install-scripts.ts";
import type { TreeFile } from "./tree.ts";

const MAX_TEXT_BYTES = 256 * 1024;
const NPM_DEFAULT_TEST = /^echo\s+["']?Error: no test specified/i;
const BUN_TEST_FILE = /(\.|_)(test|spec)\.[cm]?[jt]sx?$/;
const PYTHON_TEST_FILE = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
const VENDORED = /(^|\/)(node_modules|\.venv|venv|site-packages)\//;
const MAKE_TEST_TARGET = /^test[ \t]*::?(?![=:])/m;

export interface DetectedCommand {
  kind: "node" | "bun" | "python" | "rust" | "jvm" | "make" | "deno";
  script: string;
}

/** Reads a file of the source tree as text; null when it is missing or too large. */
export type ReadText = (path: string, maxBytes: number) => string | null;

const script = (what: string, ...lines: string[]): string => ["set -eo pipefail", SHELL_HELPERS, `echo ${sq(`[openci] auto-detected ${what}`)}`, ...lines, ""].join("\n");

function packageTestScript(read: ReadText): string | null {
  const text = read("package.json", MAX_TEXT_BYTES);
  if (text === null) return null;
  try {
    const test = (JSON.parse(text) as { scripts?: { test?: unknown } } | null)?.scripts?.test;
    return typeof test === "string" && test.trim() !== "" && !NPM_DEFAULT_TEST.test(test.trim()) ? test : null;
  } catch {
    return null;
  }
}

const PYTHON_TESTS = `python3 -m venv /root/venv
. /root/venv/bin/activate
pip install -q pytest
if [ -f pyproject.toml ] || [ -f setup.py ] || [ -f setup.cfg ]; then
  pip install -q -e '.[test]' || pip install -q -e '.[tests]' || pip install -q -e . || echo '[openci] note: installing the project failed, running the tests anyway'
fi
for f in requirements*.txt; do
  if [ -f "$f" ]; then pip install -q -r "$f" || echo "[openci] note: pip install -r $f failed"; fi
done
python -m pytest -q`;

function jvmTests(has: (path: string) => boolean): { what: string; lines: string[] } {
  const jdk = "openci_need javac default-jdk-headless";
  if (!has("build.gradle") && !has("build.gradle.kts")) return { what: "pom.xml: mvn test", lines: [jdk, "openci_need mvn maven", "mvn -B test"] };
  if (has("gradlew")) return { what: "Gradle wrapper: gradlew test", lines: [jdk, "bash ./gradlew test --no-daemon"] };
  return { what: "build.gradle: gradle test", lines: [jdk, "openci_need gradle gradle", "gradle test --no-daemon"] };
}

/**
 * What to run when neither the caller, `.openci.yml`, a pinned template nor a workflow decided. Everything here
 * installs dependencies, so it only runs in command mode (through the proxy). Go needs nothing: the pinned template covers go.mod.
 */
export function detectCommand(files: readonly TreeFile[], read: ReadText): DetectedCommand | null {
  const paths = files.map(({ path }) => path);
  const has = (path: string): boolean => paths.includes(path);
  const hasMatching = (pattern: RegExp): boolean => paths.some((path) => pattern.test(path) && !VENDORED.test(path));

  if (has("package.json")) {
    const test = packageTestScript(read);
    if (has("bun.lock") || has("bun.lockb")) {
      if (test !== null) return { kind: "bun", script: script("package.json test script with bun", "bun install", "bun run test") };
      if (hasMatching(BUN_TEST_FILE)) return { kind: "bun", script: script("bun test files", "bun install", "bun test") };
    } else if (test !== null) {
      return { kind: "node", script: script("package.json test script with npm", "(npm ci || npm install)", "npm test") };
    }
  }
  if (hasMatching(PYTHON_TEST_FILE)) return { kind: "python", script: script("python tests: pytest in a virtualenv", PYTHON_TESTS) };
  if (has("Cargo.toml")) {
    const test = has("Cargo.lock") ? "cargo test --locked || cargo test" : "cargo test";
    return { kind: "rust", script: script("Cargo.toml: cargo test", `${rustupInstall()} || exit $?`, test) };
  }
  if (has("build.gradle") || has("build.gradle.kts") || has("pom.xml")) {
    const { what, lines } = jvmTests(has);
    return { kind: "jvm", script: script(what, ...lines) };
  }
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find(has);
  if (makefile && MAKE_TEST_TARGET.test(read(makefile, MAX_TEXT_BYTES) ?? "")) return { kind: "make", script: script(`${makefile} test target: make test`, "openci_need make", "make test") };
  if (has("deno.json") || has("deno.jsonc")) return { kind: "deno", script: script("deno.json: deno test", `${DENO_INSTALL} || exit $?`, "deno test -A") };
  return null;
}
