import { describe, expect, test } from "bun:test";
import { countTests, runScope } from "../src/run-scope.ts";

const CI = `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: [1, 2, 3]
    steps:
      - run: make test
  lint:
    name: Lint all
    runs-on: ubuntu-latest
    steps:
      - run: make lint
  mac:
    if: github.event_name == 'workflow_dispatch'
    runs-on: macos-15
    steps:
      - run: make test
`;
const source = (text: string, path = ".github/workflows/ci.yml") => ({ path, text });
const scope = (texts: ReturnType<typeof source>[], id: string | null = "test") => runScope(texts, id === null ? null : { file: ".github/workflows/ci.yml", id }, "o/r", "own command");

describe("runScope", () => {
  test("counts the jobs a push or a pull request starts, with every matrix version, and names them as GitHub does", () => {
    expect(scope([source(CI)])).toEqual({ ran: "test (1)", jobs: 1, total: 4, notRun: ["test (2)", "test (3)", "Lint all"], more: false });
  });

  test("non-finite matrix numbers get GitHub text and stay distinct in the scope", () => {
    const yaml = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        v: [.inf, .nan]\n    steps:\n      - run: x\n";
    expect(scope([source(yaml)])).toMatchObject({ ran: "test (Infinity)", total: 2, notRun: ["test (NaN)"] });
    expect(scope([source(yaml.replace(".inf, .nan", "0, -0"))])).toMatchObject({ ran: "test (0)", total: 2, notRun: ["test (-0)"] });
    expect(scope([source(yaml.replace(".inf, .nan", "1.0, 1"))])).toMatchObject({ ran: "test (1)", total: 2, notRun: ["test (1)"] });
  });
  test("leaves out workflows for tags, other branches or other events, and counts those of the main branch", () => {
    const job = "jobs:\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n";
    const names = (on: string) => scope([source(CI), source(`${on}\n${job}`, ".github/workflows/z.yml")]).notRun;
    for (const on of ["on:\n  push:\n    tags: ['v*']", "on:\n  push:\n    branches: ['build/**']", "on: workflow_dispatch", "on: [release]"]) expect(names(on)).not.toContain("extra");
    for (const on of ["on: push", "on:\n  push:\n    branches: [main]", "on:\n  push:\n    branches: [dev]\n  pull_request:"]) expect(names(on)).toContain("extra");
  });

  test("a matrix or a reusable workflow only GitHub can expand, and a file that cannot be read, leave the total open", () => {
    const one = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n";
    expect(scope([source(one)])).toEqual({ ran: "test", jobs: 1, total: 1, notRun: [], more: false });
    expect(scope([source(`${one}  all:\n    uses: o/r/.github/workflows/x.yml@v1\n`)])).toMatchObject({ notRun: ["all"], more: true });
    expect(scope([source(`${one}  dyn:\n    strategy:\n      matrix:\n        v: \${{ fromJSON('[1]') }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n`)])).toMatchObject({ more: true });
    for (const matrix of ["123", "{ v: 123 }"]) expect(scope([source(one.replace("    steps:", `    strategy:\n      matrix: ${matrix}\n    steps:`))])).toMatchObject({ more: true });
    expect(scope([source(one), source("on: push\njobs: &a\n  x: *a\n", ".github/workflows/b.yml")])).toMatchObject({ more: true });
  });

  test("a matrix too large to expand counts as one job by its plain name and leaves the total open", () => {
    const axes = ["a", "b", "c", "d", "e", "f", "g"].map((key) => `        ${key}: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]`).join("\n");
    const yaml = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n${axes}\n    steps:\n      - run: x\n`;
    expect(scope([source(yaml)], null)).toMatchObject({ total: 1, notRun: ["test"], more: true });
    expect(scope([source(yaml)], "test")).toMatchObject({ more: true });
  });

  test("a matrix with keys differing only in case counts as one job and leaves the total open", () => {
    const yaml = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        OS: [ubuntu-latest]\n        os: [macos-latest]\n    steps:\n      - run: x\n`;
    expect(scope([source(yaml)], null)).toMatchObject({ total: 1, notRun: ["test"], more: true });
  });

  test("the runner's own command ran none of the workflow jobs, and a repository without workflows has nothing to say", () => {
    expect(scope([source(CI)], null)).toMatchObject({ ran: "own command", jobs: 0, notRun: ["test (1)", "test (2)", "test (3)", "Lint all"] });
    expect(scope([], null)).toEqual({ ran: "own command", jobs: 0, total: 0, notRun: [], more: false });
  });

  test("workflow files the runner did not read, and a branch that may be the default one, leave the total open", () => {
    const one = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: x\n";
    const other = (branch: string) => source(one.replace("on: push", `on:\n  push:\n    branches: [${branch}]`).replace("  test:", "  extra:"), ".github/workflows/z.yml");
    expect(runScope([source(one)], { file: ".github/workflows/ci.yml", id: "test" }, "o/r", "", true)).toMatchObject({ total: 1, more: true });
    expect(scope([source(one), other("trunk")])).toMatchObject({ notRun: ["extra"], more: false });
    expect(scope([source(one), other("production")])).toMatchObject({ notRun: [], more: true });
    expect(scope([source(one), other("'release/**'")])).toMatchObject({ notRun: [], more: false });
    // The workflow that ran counts whatever its branch is called.
    expect(scope([{ ...other("production"), path: ".github/workflows/ci.yml" }], "extra")).toMatchObject({ ran: "extra", total: 1, more: false });
  });

  test("a job with an empty name goes by its id, and a name stays on one line", () => {
    expect(scope([source(CI.replace("  test:\n", '  test:\n    name: ""\n'))]).ran).toBe("test (1)");
    expect(scope([source(CI.replace("Lint all", '""'))]).notRun).toContain("lint");
    expect(scope([source(CI.replace("Lint all", '"a\\nb"'))]).notRun).toContain("a b");
  });

  test("lists as many names as fit the report but keeps the full count", () => {
    const jobs = (name: string) => `on: push\njobs:\n${Array.from({ length: 70 }, (_, i) => `  j${i}:\n    name: ${name} ${i}\n    steps:\n      - run: x\n`).join("")}`;
    const short = scope([source(jobs("job"))], "j0");
    expect(short.total).toBe(70);
    expect(short.notRun).toHaveLength(50);
    const long = scope([source(jobs("한".repeat(90)))], "j0");
    expect(long.total).toBe(70);
    expect(Buffer.byteLength(JSON.stringify(long.notRun))).toBeLessThan(1600);
    expect(long.notRun.length).toBeGreaterThan(0);
  });
});

test("countTests reads the summary lines of common tools and finds none in a build", () => {
  const cases: [string, number][] = [
    ["     Summary [ 109.596s] 2131 tests run: 2131 passed (1 slow), 0 skipped", 2131],
    ["test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured\ntest result: ok. 3 passed; 1 failed; 0 ignored", 16],
    ["ok  \tgithub.com/google/uuid\t0.768s\nok  \tx/y\t(cached)\n?   \tx/z\t[no test files]", 2],
    ["ok  \tx/y\t0.1s [no tests to run]", 0],
    ["TestFail\nExampleA\nok  \tx/y\t0.009s\nok  \tx/z\t0.1s", 1],
    ...["Test", "Benchmark", "Example", "Fuzz", "Test_a", "Test1", "Test가"].map((name) => [`${name}\nok  \tx/y\t0.006s`, 0] as [string, number]),
    ["Testing\nok  \tx/y\t0.006s", 1],
    ["===== 5 passed, 1 warning in 0.12s =====", 5],
    ["Ran 577 tests in 0.645s\n\nOK", 577],
    ["# tests 9\n# pass 9", 9],
    ["Tests:       2 failed, 40 passed, 42 total", 42],
    [" Tests  7 passed (7)", 7],
    ["Ran 31 tests across 1 file. [553.00ms]", 31],
    ["[INFO] Tests run: 8, Failures: 0, Errors: 0, Skipped: 0", 8],
    ["\x1b[32m  14 passing\x1b[0m (20ms)", 14],
    ["   Compiling serde v1.0.0\n    Finished `dev` profile in 40.21s\n[openci] all steps finished", 0],
    ["go build ./...", 0],
    ["OK (12 tests, 30 assertions)", 12],
    ["OK, but incomplete, skipped, or risky tests!\nTests: 12, Assertions: 30, Skipped: 1.", 12],
    ["Passed!  - Failed:     0, Passed:    14, Skipped:     0, Total:    14, Duration: 9 ms - a.dll (net8.0)", 14],
    ["12 runs, 20 assertions, 0 failures, 0 errors, 0 skips", 12],
    ["Finished in 0.03 seconds\n12 tests, 0 failures", 12],
    ["3 doctests, 12 tests, 0 failures", 12],
    ["  6 tests passed", 6],
    ["All 3 tests passed.", 3],
    ["1..4\nok 1 a\nok 2 b\n    ok 1 inner\nnot ok 3 c\nok 4 d # skip no network", 3],
    ["ok 1 a", 0],
    ["# tests 999999999999999999999", 1_000_000],
    ["=== 2 failed, 5 passed in 0.12s ===\r\n", 7],
    ["> Task :test\n\nBUILD SUCCESSFUL in 4s", 0],
  ];
  for (const [log, expected] of cases) expect({ log, tests: countTests(log) }).toEqual({ log, tests: expected });
});

test("countTests stays fast on a log written to make its patterns backtrack", () => {
  const mb = (unit: string) => unit.repeat(Math.ceil(1_000_000 / unit.length));
  const hostile = [
    "\n".repeat(40_000), "   \n".repeat(40_000), `Tests ${" ".repeat(100_000)}`,
    mb("\n"), mb(" "), mb(`Tests ${" ".repeat(480)}x\n`), mb(`Tests ${"(1".repeat(240)}\n`), mb(`${"1 a, ".repeat(99)}\n`), mb(`= ${"1".repeat(490)}\n`), mb("\x1b[1"),
  ];
  for (const log of hostile) {
    const started = performance.now();
    expect(countTests(log)).toBe(0);
    // The old patterns took 7 to 30 seconds on the first three.
    expect(performance.now() - started).toBeLessThan(3_000);
  }
});
