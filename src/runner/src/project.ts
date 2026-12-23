import { SANDBOX_GO_ROOT, SANDBOX_NODE_ROOT, SANDBOX_PYTHON_ROOT, type Ecosystem } from "./toolchain.ts";
import type { TreeFile } from "./tree.ts";

export interface TestPlan {
  ecosystem: Ecosystem;
  argv: readonly string[];
  /**
   * Node was found only through the widened nested `test/` rule (#383). Trees like this matched no layout
   * before, so a command the repository itself defines (workflow, package.json test script) is still tried
   * first and the pinned template runs only when nothing was derived. Every plan earlier detection already
   * returned keeps the old precedence and leaves this unset.
   */
  preferDerived?: boolean;
}

export const GO_TEST_ARGV: readonly string[] = [`${SANDBOX_GO_ROOT}/bin/go`, "test", "-count=1", "./..."];
const NODE_EMPTY_FILES_LINE = "# openci-empty-files ";

/**
 * Node's TAP reporter prints a test file that registers no test as `ok N - <file path>` plus a
 * passing point, which is indistinguishable from a real test titled with a file path (#262).
 * Wrapping the TAP reporter lets the runner count those points from the event stream instead:
 * Node emits a per-file test:summary for every file that actually ran tests, and the point for a
 * file with no tests is a pass with no such summary whose title is the file's relative path.
 */
const NODE_REPORTER_SOURCE = `
import { relative } from "node:path";
import { tap } from "node:test/reporters";
export default async function* reporter(source) {
  const filesWithTests = new Set();
  const passing = [];
  async function* spy() {
    for await (const event of source) {
      const data = event.data ?? {};
      if (event.type === "test:summary" && typeof data.file === "string") filesWithTests.add(data.file);
      if (event.type === "test:pass" && typeof data.file === "string" && typeof data.name === "string") passing.push(data);
      yield event;
    }
  }
  yield* tap(spy());
  const emptyFiles = passing.filter((data) => !filesWithTests.has(data.file) && data.name === relative(process.cwd(), data.file)).length;
  yield "${NODE_EMPTY_FILES_LINE}" + emptyFiles + "\\n";
}
`;
const NODE_TEST_ARGV: readonly string[] = [
  `${SANDBOX_NODE_ROOT}/bin/node`,
  "--test",
  `--test-reporter=data:text/javascript;base64,${Buffer.from(NODE_REPORTER_SOURCE).toString("base64")}`,
];

const PYTHON_PASSED_LINE = "# openci-python-passed ";

/**
 * -I stops Python from putting the working directory on sys.path, so the project
 * is added here, after isolation is already in force. src goes first so the module
 * under test wins over anything the runtime ships.
 *
 * unittest's summary cannot tell how many tests passed: a skip in setUpClass, setUpModule or a subTest adds to
 * `skipped` but not to `Ran` (#496). The result class counts them instead. A test whose subTests were partly
 * skipped gets no addSuccess, so it counts when at least one subTest passed and the test itself was not skipped.
 */
const PYTHON_DISCOVER = `
import os, sys, unittest
sys.path[:0] = ["/work/src", "/work"]
class Result(unittest.TextTestResult):
    passed, current, ok = 0, None, False
    def startTest(self, test):
        super().startTest(test)
        self.current, self.ok = test, False
    def addSuccess(self, test):
        super().addSuccess(test)
        self.ok = True
    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        self.ok = self.ok or err is None
    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        if test is self.current: self.ok = False
    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.ok = False
    def stopTest(self, test):
        super().stopTest(test)
        self.passed += self.ok
suite = unittest.TestSuite(unittest.TestLoader().discover(start) for start in sys.argv[1:])
runner = unittest.TextTestRunner(resultclass=Result)
result = runner.run(suite)
if "count_fd" in globals(): os.write(count_fd, b"%d" % result.passed)
else:
    try: sys.stdout.flush()
    except Exception: pass
    runner.stream.write("\\n${PYTHON_PASSED_LINE}%d\\n" % result.passed)
    runner.stream.flush()
sys.exit(not result.wasSuccessful())
`;

/**
 * Runs the discovery script (first argument) once per directory, each in its own interpreter. Each reports its count through a
 * pipe, so one that ends early without a count fails the run, and the sum is printed last, where a cut log keeps it.
 */
const PYTHON_DISCOVER_APART = `
import os, subprocess, sys
script, *starts = sys.argv[1:]
passed, failed = 0, False
for start in starts:
    r, w = os.pipe()
    code = subprocess.call([sys.executable, "-I", "-c", "count_fd = %d" % w + script, start], pass_fds=[w])
    os.close(w)
    os.set_blocking(r, False)
    try: count = os.read(r, 32)
    except BlockingIOError: count = b""
    os.close(r)
    passed += int(count or 0)
    failed = failed or code != 0 or not count
sys.stderr.write("\\n${PYTHON_PASSED_LINE}%d\\n" % passed)
sys.exit(failed)
`;

const PYTHON_TEST_DIRS = ["src", "tests"] as const;

/** Node's default --test names (*.test, *-test, *_test, test-*, test) with js/mjs/cjs, plus files directly under test/. */
const isNodeTestFile = (path: string): boolean =>
  !path.includes("node_modules/") &&
  (/^test\/[^/]+\.(?:c|m)?js$/.test(path) ||
    /(^|\/)(?:[^/]+[._-]test|test-[^/]+|test)\.(?:c|m)?js$/.test(path));

/** Node searches every `test` directory recursively, so a js/mjs/cjs file at any depth under one is a test file (#383). */
const isNestedNodeTestFile = (path: string): boolean => !path.includes("node_modules/") && /(^|\/)test\/.+\.(?:c|m)?js$/.test(path);

/** The directories where unittest starts. */
export const pythonTestDirs = (files: readonly Pick<TreeFile, "path">[]): string[] =>
  PYTHON_TEST_DIRS.filter((dir) => files.some(({ path }) => path.startsWith(`${dir}/`) && /^test[^/]*\.py$/.test(path.slice(dir.length + 1))));

/**
 * One interpreter holds one module per name, so unittest refuses the second of two same-named test files (#497).
 * Only such a tree gets an interpreter per directory; every other tree keeps sharing one.
 */
function pythonArgv(files: readonly TreeFile[], dirs: readonly string[]): string[] {
  const python = [`${SANDBOX_PYTHON_ROOT}/bin/python3`, "-I", "-c"];
  const paths = new Set(files.map(({ path }) => path));
  const collides = [...paths].some((path) => /^src\/test\w*\.py$/.test(path) && paths.has(path.replace("src/", "tests/")));
  return collides ? [...python, PYTHON_DISCOVER_APART, PYTHON_DISCOVER, ...dirs] : [...python, PYTHON_DISCOVER, ...dirs];
}

/**
 * Go wins over Node, Node over Python; only one ecosystem runs per source tree. The nested `test/` rule is
 * checked last so every tree that already had a layout keeps exactly the decision it had before #383.
 */
export function detectProject(files: readonly TreeFile[]): TestPlan | null {
  if (files.some(({ path }) => path === "go.mod")) return { ecosystem: "go", argv: GO_TEST_ARGV };
  const hasPackageJson = files.some(({ path }) => path === "package.json");
  if (hasPackageJson && files.some(({ path }) => isNodeTestFile(path))) return { ecosystem: "node", argv: NODE_TEST_ARGV };
  const dirs = pythonTestDirs(files);
  if (dirs.length > 0) return { ecosystem: "python", argv: pythonArgv(files, dirs) };
  if (hasPackageJson && files.some(({ path }) => isNestedNodeTestFile(path))) {
    return { ecosystem: "node", argv: NODE_TEST_ARGV, preferDerived: true };
  }
  return null;
}

const lastCount = (pattern: RegExp, log: string): number => {
  const matches = [...log.matchAll(pattern)];
  return Number(matches[matches.length - 1]?.[1] ?? 0);
};

/** Tests that actually passed, or null where the exit code alone decides (Go). */
export function passedTests(ecosystem: Ecosystem, log: string): number | null {
  switch (ecosystem) {
    case "go":
      return null;
    case "node":
      return lastCount(/^# pass (\d+)$/gm, log) - lastCount(/^# openci-empty-files (\d+)$/gm, log);
    case "python":
      return lastCount(/^# openci-python-passed (\d+)$/gm, log);
  }
}
