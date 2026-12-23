import { describe, expect, test } from "bun:test";
import { detectProject, GO_TEST_ARGV, passedTests } from "../src/project.ts";
import type { TreeFile } from "../src/tree.ts";

const tree = (...paths: string[]): TreeFile[] => paths.map((path) => ({ path, executable: false }));

describe("detectProject", () => {
  test("go.mod selects go test and wins over the other ecosystems", () => {
    expect(detectProject(tree("go.mod", "package.json", "test/a.js", "tests/test_a.py"))).toEqual({ ecosystem: "go", argv: GO_TEST_ARGV });
  });

  test("package.json needs Node test files outside node_modules", () => {
    expect(detectProject(tree("package.json", "test/a.js"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/util.test.js"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "index.js"))).toBeNull();
    expect(detectProject(tree("package.json", "node_modules/dep/dep.test.js"))).toBeNull();
    expect(detectProject(tree("test/a.js"))).toBeNull();
  });

  test("package.json detects Node tests nested in test/ directories at any depth (#383)", () => {
    expect(detectProject(tree("package.json", "packages/a/test/x.js"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "test/deep/a.js"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "packages/a/test/deep/b.mjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "src/test/inner/c.cjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "packages/a/test/readme.md"))).toBeNull();
    expect(detectProject(tree("package.json", "packages/a/src/x.js"))).toBeNull();
    expect(detectProject(tree("package.json", "packages/a/mytest/q.js"))).toBeNull();
    expect(detectProject(tree("package.json", "node_modules/dep/test/d.js"))).toBeNull();
  });

  test("only a nested test/ directory defers the Node template to a repository command (#383)", () => {
    expect(detectProject(tree("package.json", "packages/a/test/x.js"))?.preferDerived).toBe(true);
    expect(detectProject(tree("package.json", "test/a.js"))?.preferDerived).toBeUndefined();
    expect(detectProject(tree("package.json", "lib/a.test.js", "packages/a/test/x.js"))?.preferDerived).toBeUndefined();
    // A tree that already had a Python layout keeps it: the nested rule never displaces an earlier decision.
    expect(detectProject(tree("package.json", "packages/a/test/x.js", "tests/test_a.py"))?.ecosystem).toBe("python");
    expect(detectProject(tree("package.json", "packages/a/test/x.js", "src/test_a.py"))?.preferDerived).toBeUndefined();
  });

  test("package.json detects Node's mjs/cjs files and default test names (#333)", () => {
    expect(detectProject(tree("package.json", "test/a.mjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "test/a.cjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "test/a.test.mjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/a.test.cjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/a-test.mjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/a_test.cjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/test-a.js"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "lib/test.mjs"))?.ecosystem).toBe("node");
    expect(detectProject(tree("package.json", "node_modules/dep/dep.test.mjs"))).toBeNull();
  });

  test("node runs node:test with a reporter measuring empty-file points and no shell", () => {
    const argv = detectProject(tree("package.json", "test/a.js"))?.argv ?? [];
    expect(argv.slice(0, 2)).toEqual(["/opt/node/bin/node", "--test"]);
    expect(argv.length).toBe(3);
    expect(argv[2]?.startsWith("--test-reporter=data:text/javascript;base64,")).toBe(true);
  });

  test("python discovers tests that sit next to the module in src, and in tests", () => {
    const src = detectProject(tree("src/typing_extensions.py", "src/test_typing_extensions.py"));
    expect(src?.ecosystem).toBe("python");
    expect(src?.argv.slice(0, 2)).toEqual(["/opt/python/bin/python3", "-I"]);
    expect(src?.argv.slice(4)).toEqual(["src"]);
    expect(detectProject(tree("pkg/__init__.py", "tests/test_pkg.py"))?.argv.slice(4)).toEqual(["tests"]);
    expect(detectProject(tree("src/test_a.py", "tests/test_b.py"))?.argv.slice(4)).toEqual(["src", "tests"]);
  });

  test("python puts src on sys.path only inside the isolated interpreter", () => {
    const argv = detectProject(tree("src/test_a.py"))?.argv ?? [];
    expect(argv.indexOf("-I")).toBeLessThan(argv.indexOf("-c"));
    expect(argv[argv.indexOf("-c") + 1]).toContain('sys.path[:0] = ["/work/src", "/work"]');
  });

  test("reports no layout for unrelated trees", () => {
    expect(detectProject(tree("README.md", "src/main.py", "src/helper_test_data.py", "tests/conftest.py", "tests/sub/test_a.py"))).toBeNull();
  });
});

describe("passedTests", () => {
  const tap = (title: string): string => `ok 1 - ${title}\n# tests 1\n# pass 1\n`;

  test("go is decided by the exit code alone", () => {
    expect(passedTests("go", "ok  \texample\t0.1s")).toBeNull();
  });

  test("node counts the last tap pass line", () => {
    expect(passedTests("node", "ok 1 - a\n# tests 2\n# pass 2\n# fail 0\n")).toBe(2);
    expect(passedTests("node", "# tests 0\n# pass 0\n")).toBe(0);
    expect(passedTests("node", "no summary")).toBe(0);
    expect(passedTests("node", "ok 1 - one\nok 2 - test/b.js\n# tests 2\n# pass 2\n")).toBe(2);
  });

  test("node counts a passing test whose title names an existing test file path (#262)", () => {
    expect(passedTests("node", "ok 1 - test/foo.test.js\n# tests 1\n# pass 1\n# openci-empty-files 0\n")).toBe(1);
    expect(passedTests("node", tap("test/foo.test.js"))).toBe(1);
    expect(passedTests("node", tap("helper.js"))).toBe(1);
  });

  test("node discounts only the points reported for test files that ran no tests (#28, #262)", () => {
    expect(passedTests("node", "ok 1 - test/empty.test.js\n# tests 1\n# pass 1\n# openci-empty-files 1\n")).toBe(0);
    expect(passedTests("node", "ok 1 - test/empty.test.js\nok 2 - test/a.js\n# tests 2\n# pass 2\n# openci-empty-files 1\n")).toBe(1);
  });

  test("python counts what the discovery script reported, not unittest's summary (#496)", () => {
    expect(passedTests("python", "Ran 1 test in 0.001s\n\nOK (skipped=1)\n# openci-python-passed 1\n")).toBe(1);
    expect(passedTests("python", "Ran 0 tests in 0.001s\n\nOK (skipped=1)\n# openci-python-passed 0\n")).toBe(0);
    expect(passedTests("python", "Ran 3 tests in 0.001s\n\nOK\n")).toBe(0);
  });
});
