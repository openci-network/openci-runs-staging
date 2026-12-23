import { describe, expect, test } from "bun:test";
import { detectCommand, type DetectedCommand } from "../src/detect-command.ts";
import type { TreeFile } from "../src/tree.ts";

const detect = (files: Record<string, string>): DetectedCommand | null =>
  detectCommand(
    Object.keys(files).map((path): TreeFile => ({ path, executable: false })),
    (path) => files[path] ?? null,
  );
const kind = (files: Record<string, string>): string | undefined => detect(files)?.kind;
const pkg = (scripts: Record<string, string>): string => JSON.stringify({ name: "x", scripts });

describe("detectCommand: JavaScript", () => {
  test("a package.json test script runs with npm ci, falling back to npm install", () => {
    const found = detect({ "package.json": pkg({ test: "vitest run" }) });
    expect(found?.kind).toBe("node");
    expect(found?.script).toContain("(npm ci || npm install)");
    expect(found?.script).toContain("npm test");
    expect(found?.script).not.toContain("bun");
  });

  test("the npm placeholder test script, an empty one, no scripts and broken JSON are not tests", () => {
    for (const test of ['echo "Error: no test specified" && exit 1', "echo 'Error: no test specified' && exit 1", "   "]) expect(detect({ "package.json": pkg({ test }) })).toBeNull();
    expect(detect({ "package.json": pkg({ build: "tsc" }) })).toBeNull();
    expect(detect({ "package.json": "{not json" })).toBeNull();
    expect(detect({ "package.json": '{"scripts":{"test":42}}' })).toBeNull();
  });

  test("a bun lockfile switches to bun: run the test script, or bun test when only test files exist", () => {
    for (const lock of ["bun.lock", "bun.lockb"]) {
      const withScript = detect({ "package.json": pkg({ test: "bun test --coverage" }), [lock]: "" });
      expect(withScript?.kind).toBe("bun");
      expect(withScript?.script).toContain("bun install");
      expect(withScript?.script).toContain("bun run test");
    }
    const filesOnly = detect({ "package.json": pkg({}), "bun.lock": "", "src/a.test.ts": "" });
    expect(filesOnly?.script).toContain("bun test");
    expect(filesOnly?.script).not.toContain("bun run test");
    expect(detect({ "package.json": pkg({}), "bun.lock": "", "src/a.ts": "" })).toBeNull();
    expect(detect({ "package.json": pkg({}), "bun.lock": "", "node_modules/x/a.test.js": "" })).toBeNull();
  });
});

describe("detectCommand: Python", () => {
  test("test_*.py or *_test.py anywhere, outside vendored directories, run pytest in a virtualenv", () => {
    for (const path of ["test_a.py", "pkg/sub/test_b.py", "tests/a_test.py"]) expect(kind({ [path]: "" })).toBe("python");
    expect(detect({ "pkg/test_x.py": "" })?.script).toContain("python3 -m venv /root/venv");
    expect(detect({ ".venv/lib/test_x.py": "", "venv/test_y.py": "", "node_modules/a/test_z.py": "", "lib/site-packages/t/test_w.py": "", "src/testing.py": "", "conftest.py": "" })).toBeNull();
  });

  test("project metadata and requirement files are installed best effort before pytest", () => {
    const { script = "" } = detect({ "pyproject.toml": "", "requirements.txt": "", "requirements-dev.txt": "", "tests/test_a.py": "" }) ?? {};
    expect(script).toContain("pip install -q pytest");
    expect(script).toContain("pip install -q -e '.[test]' || pip install -q -e '.[tests]' || pip install -q -e .");
    expect(script).toContain("for f in requirements*.txt");
    expect(script.indexOf("pip install -q -r")).toBeLessThan(script.indexOf("python -m pytest -q"));
  });

  test("requirements without any test file are not enough", () => {
    expect(detect({ "requirements.txt": "", "pyproject.toml": "" })).toBeNull();
  });
});

describe("detectCommand: other ecosystems", () => {
  test("Cargo.toml installs rustup and runs cargo test, locked only when there is a lockfile", () => {
    const locked = detect({ "Cargo.toml": "", "Cargo.lock": "" });
    expect(locked?.kind).toBe("rust");
    expect(locked?.script).toContain("https://sh.rustup.rs");
    expect(locked?.script).toContain("cargo test --locked || cargo test");
    expect(detect({ "Cargo.toml": "" })?.script).toContain("\ncargo test\n");
  });

  test.each([
    [{ "pom.xml": "" }, "mvn -B test", "openci_need mvn maven"],
    [{ "build.gradle": "", gradlew: "" }, "bash ./gradlew test", "default-jdk-headless"],
    [{ "build.gradle.kts": "" }, "gradle test --no-daemon", "openci_need gradle gradle"],
    [{ "build.gradle": "", "pom.xml": "" }, "gradle test", "default-jdk-headless"],
  ])("JVM project %j", (files, command, install) => {
    const found = detect(files);
    expect(found?.kind).toBe("jvm");
    expect(found?.script).toContain(command);
    expect(found?.script).toContain(install);
  });

  test("a Makefile needs a test: target", () => {
    expect(detect({ Makefile: "all:\n\tcc x.c\n\ntest: all\n\t./a.out\n" })?.script).toContain("make test");
    expect(detect({ GNUmakefile: "test:\n\ttrue\n" })?.kind).toBe("make");
    for (const text of ["all:\n\ttrue\n", "testing:\n\ttrue\n", "test := x\n", "\ttest:\n", ".PHONY: test\n"]) expect(detect({ Makefile: text })).toBeNull();
    expect(detect({ Makefile: "test::\n\ttrue\n" })?.script).toContain("make test");
  });

  test("a Makefile immediate assignment is not a test: target", () => {
    for (const text of ["test ::= x\n", "test::= x\n", "test :::= x\n", "test ::=x\n"]) expect(detect({ Makefile: text })).toBeNull();
  });

  test("deno.json installs deno and runs deno test", () => {
    const found = detect({ "deno.jsonc": "{}" });
    expect(found?.kind).toBe("deno");
    expect(found?.script).toContain("https://deno.land/install.sh");
    expect(found?.script).toContain("deno test -A");
  });

  test("go.mod alone is left to the pinned template", () => {
    expect(detect({ "go.mod": "module x\n", "a_test.go": "" })).toBeNull();
  });

  test("nothing recognisable is null", () => {
    expect(detect({ "README.md": "", "src/main.c": "" })).toBeNull();
  });
});

describe("detectCommand: order and shape", () => {
  test("package.json tests come before Python, Cargo, JVM, Make and Deno", () => {
    const all = { "package.json": pkg({ test: "jest" }), "test_a.py": "", "Cargo.toml": "", "pom.xml": "", Makefile: "test:\n\ttrue\n", "deno.json": "{}" };
    expect(kind(all)).toBe("node");
    const { "package.json": _drop, ...withoutNode } = all;
    expect(kind(withoutNode)).toBe("python");
    const { "test_a.py": _py, ...withoutPython } = withoutNode;
    expect(kind(withoutPython)).toBe("rust");
    const { "Cargo.toml": _cargo, ...withoutRust } = withoutPython;
    expect(kind(withoutRust)).toBe("jvm");
    const { "pom.xml": _pom, ...withoutJvm } = withoutRust;
    expect(kind(withoutJvm)).toBe("make");
    const { Makefile: _make, ...withoutMake } = withoutJvm;
    expect(kind(withoutMake)).toBe("deno");
  });

  test("every script stops at the first failure and says what it detected", async () => {
    const samples: Record<string, string>[] = [{ "package.json": pkg({ test: "x" }) }, { "t_test.py": "" }, { "Cargo.toml": "" }, { "pom.xml": "" }, { Makefile: "test:\n" }, { "deno.json": "{}" }];
    for (const files of samples) {
      const script = detect(files)?.script ?? "";
      expect(script).toStartWith("set -eo pipefail\n");
      expect(script).toContain("echo '[openci] auto-detected ");
      const syntax = Bun.spawn(["bash", "-n"], { stdin: new Blob([script]), stdout: "ignore", stderr: "ignore" });
      expect(await syntax.exited).toBe(0);
    }
  });

});
