import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectProject, passedTests } from "../src/project.ts";

const PYTHON_TEST = "import unittest\n\nclass Case(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(1 + 1, 2)\n";

const hasPython3 = (() => {
  try {
    return Bun.spawnSync(["python3", "--version"], { stdin: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
})();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const runDiscovery = (dirs: readonly ("src" | "tests")[]) => runTree(Object.fromEntries(dirs.map((dir) => [`${dir}/test_${dir}.py`, PYTHON_TEST])));

function runTree(tree: Readonly<Record<string, string>>) {
  const root = mkdtempSync(join(tmpdir(), "openci-python-discovery-"));
  roots.push(root);
  const files = Object.entries(tree).map(([path, text]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    return { path, executable: false };
  });
  const plan = detectProject(files);
  if (plan?.ecosystem !== "python") throw new Error("python project was not detected");
  const args = plan.argv.slice(1).map((value) => value.replaceAll("/work", root));
  const result = Bun.spawnSync(["python3", ...args], { cwd: root, env: process.env, stdin: "ignore" });
  const log = `${result.stdout.toString()}${result.stderr.toString()}`;
  return { exitCode: result.exitCode, passed: passedTests("python", log), log };
}

describe("python discovery script", () => {
  test.skipIf(!hasPython3)("discovers src and tests siblings together and runs both tests", () => {
    const run = runDiscovery(["src", "tests"]);
    expect(run.log).toContain("Ran 2 tests");
    expect(run.passed).toBe(2);
    expect(run.exitCode).toBe(0);
  });

  test.skipIf(!hasPython3)("keeps src-only discovery working", () => {
    const run = runDiscovery(["src"]);
    expect(run.log).toContain("Ran 1 test");
    expect(run.passed).toBe(1);
    expect(run.exitCode).toBe(0);
  });

  test.skipIf(!hasPython3)("keeps tests-only discovery working", () => {
    const run = runDiscovery(["tests"]);
    expect(run.log).toContain("Ran 1 test");
    expect(run.passed).toBe(1);
    expect(run.exitCode).toBe(0);
  });
});

describe("python passed count (#496)", () => {
  const skippedClass = "class Db(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls): raise unittest.SkipTest('no db')\n    def test_a(self): pass\n";
  const skippedModule = "import unittest\ndef setUpModule(): raise unittest.SkipTest('no db')\nclass M(unittest.TestCase):\n    def test_a(self): pass\n";
  const subTests = (skipWhen: string): string =>
    `import unittest\nclass Sub(unittest.TestCase):\n    def test_many(self):\n        for i in range(3):\n            with self.subTest(i=i):\n                if ${skipWhen}: self.skipTest('unsupported')\n`;
  const body = (lines: string): string => `import unittest\nclass Case(unittest.TestCase):\n${lines}`;

  test.skipIf(!hasPython3).each<[string, Record<string, string>, number]>([
    ["a pass and a skipped class fixture", { "tests/test_a.py": PYTHON_TEST + skippedClass }, 1],
    ["a pass and a skipped module fixture", { "tests/test_a.py": PYTHON_TEST, "tests/test_b.py": skippedModule }, 1],
    ["a pass and a test whose subTests are all skipped", { "tests/test_a.py": PYTHON_TEST, "tests/test_b.py": subTests("True") }, 1],
    ["a test with one passing and two skipped subTests", { "tests/test_a.py": subTests("i") }, 1],
    ["only a skipped class fixture", { "tests/test_a.py": "import unittest\n" + skippedClass }, 0],
    ["only skipped subTests", { "tests/test_a.py": subTests("True") }, 0],
    ["only a skipped method", { "tests/test_a.py": body("    @unittest.skip('later')\n    def test_x(self): pass\n") }, 0],
    ["a test that skips itself after a passing subTest", { "tests/test_a.py": body("    def test_x(self):\n        with self.subTest(): pass\n        self.skipTest('later')\n") }, 0],
    ["only an expected failure", { "tests/test_a.py": body("    @unittest.expectedFailure\n    def test_x(self): self.fail()\n") }, 0],
    ["no test at all", { "tests/test_a.py": "" }, 0],
    ["a pass that prints a unittest summary", { "tests/test_a.py": body("    def test_x(self): print('Ran 0 tests in 0.000s\\n\\nOK')\n") }, 1],
  ])("%s", (_name, tree, passed) => {
    const run = runTree(tree);
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(passed);
  });
});

describe("same test file name in src and tests (#497)", () => {
  const failing = PYTHON_TEST.replace("1 + 1, 2", "1 + 1, 3");
  const skipped = "import unittest\n\n@unittest.skip('later')\nclass Case(unittest.TestCase):\n    def test_value(self): pass\n";

  test.skipIf(!hasPython3).each<[string, Record<string, string>, number, number]>([
    ["both files pass", { "src/test_a.py": PYTHON_TEST, "tests/test_a.py": PYTHON_TEST }, 0, 2],
    ["the src file fails", { "src/test_a.py": failing, "tests/test_a.py": PYTHON_TEST }, 1, 1],
    ["the tests file fails", { "src/test_a.py": PYTHON_TEST, "tests/test_a.py": failing }, 1, 1],
    ["one file is skipped", { "src/test_a.py": skipped, "tests/test_a.py": PYTHON_TEST }, 0, 1],
    ["both files are skipped", { "src/test_a.py": skipped, "tests/test_a.py": skipped }, 0, 0],
    ["tests import a module from src", { "src/mod.py": "V = 7\n", "src/test_a.py": PYTHON_TEST, "tests/test_a.py": PYTHON_TEST.replace("import unittest", "import unittest, mod").replace("1 + 1, 2", "mod.V, 7") }, 0, 2],
  ])("%s", (_name, tree, exitCode, passed) => {
    const run = runTree(tree);
    expect(run.exitCode, run.log).toBe(exitCode);
    expect(run.passed, run.log).toBe(passed);
  });

  test.skipIf(!hasPython3)("a file that ends its interpreter early fails the run", () => {
    expect(runTree({ "src/test_a.py": "import os\nos._exit(0)\n", "tests/test_a.py": PYTHON_TEST }).exitCode).toBe(1);
  });

  test.skipIf(!hasPython3)("the sum is the last line, where a cut log keeps it", () => {
    const run = runTree({ "src/test_a.py": PYTHON_TEST, "tests/test_a.py": skipped });
    expect(run.log.match(/^# openci-python-passed .*$/gm)).toEqual(["# openci-python-passed 1"]);
    expect(run.log.trimEnd().endsWith("# openci-python-passed 1"), run.log).toBe(true);
  });

  test.skipIf(!hasPython3)("differently named files still share one interpreter", () => {
    const shared = "import sys, unittest\n\nclass Case(unittest.TestCase):\n    def test_value(self): self.assertTrue({'test_a', 'test_b'} <= set(sys.modules))\n";
    expect(runTree({ "src/test_a.py": shared, "tests/test_b.py": shared })).toMatchObject({ exitCode: 0, passed: 2 });
  });
});
