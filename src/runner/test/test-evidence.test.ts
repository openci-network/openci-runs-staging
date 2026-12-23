import { describe, expect, test } from "bun:test";
import { hasTestCommand, templateCanTest } from "../src/test-evidence.ts";
import { deriveFromSources } from "../src/workflow.ts";

// Commands of real workflows in the samples of issue #604.
test.each([
  "pytest -q", "pytest tests/ -v --tb=short -m 'not slow'", "uv run --no-sync coverage run -m pytest -v", "uv run --python 3.9 pytest --cov --cov-report=term-missing", "poetry run python -m unittest discover -s tests -v", ".venv/bin/python -m pytest tests/ -q -n 4 --dist loadfile",
  "npm test", "npm run test:ci", "npm ci && npm test", "npm test -- --runInBand", "npx vitest run --coverage", "bun test", "make test", "python -m tox", "tox -e py311", "go test ./...", "go test -race -count=1 ./... -short", "cargo +1.89.0 test --workspace",
  "./scripts/test", "python runtests.py", "node scripts/run-tests.mjs", "node --import tsx --test test/a.js", "python manage.py test", 'echo "Running tests" && go test ./...', "if true; then\n  pytest\nfi",
])("runs tests: %s", (command) => {
  expect(hasTestCommand(command)).toBe(true);
});

// What is not certain counts as no test command, so that the template keeps running.
test.each([
  "pip install pytest pytest-cov", "uv sync --no-dev --group test", "npm ci", "npm install --save-dev vitest", "python -m flake8 src tests setup.py --count", "ruff check tests", "echo running tests", "# npm test", "cat <<EOF\npytest\nEOF", "npm run lint", "npm publish",
  "tox -e lint", "tox -e docs", "nox -s lint", "npm run test:types", "npm run build # no tests", "npm run build -- --mode test", "npm run build:test", "go test -list . ./...", "go test -run '^$' ./...", "go test -c ./...", "go test -count=0 ./...", "go build -tags test ./...", "go build -o test ./cmd",
  "./gradlew build -x test", "mvn -B package -DskipTests", "cargo test --no-run", "pytest --collect-only", "pytest --co -q", "pytest --version", "pytest $ARGS", "cat pytest.ini", "cp jest.config.js /tmp", "npx jest --listTests", "npx vitest list", "npx playwright install",
  "python scripts/lint.py --test-mode", "python -m build --outdir test", "node scripts/build.mjs --test", "node scripts/test-server.js", "bash scripts/deploy-test.sh", "bash scripts/check-test-fixtures.sh", "docker build --tag app:test .", "test -f README.md", "make -n test", "sudo", "env",
])("does not clearly run tests: %s", (command) => {
  expect(hasTestCommand(command)).toBe(false);
});

test("of a derived script only the job's own part counts", () => {
  const script = (run: string) => deriveFromSources([{ path: ".github/workflows/ci.yml", text: `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n` }], { sha: "a".repeat(40), repository: "o/r" })?.script ?? expect.unreachable("expected a script");
  expect(hasTestCommand(script("npm run build"))).toBe(false);
  expect(hasTestCommand(script("npm test"))).toBe(true);
});

describe("whether a pinned template can run the tests", () => {
  const can = (ecosystem: "python" | "node" | "go", tree: Record<string, string>) => templateCanTest({ ecosystem }, Object.keys(tree).map((path) => ({ path })), (path) => tree[path] ?? null);
  test.each<[string, "python" | "node" | "go", Record<string, string>, boolean]>([
    ["unittest", "python", { "tests/test_a.py": "import unittest\n" }, true],
    ["pytest in one of the files", "python", { "tests/test_a.py": "import unittest\n", "tests/test_b.py": "import pytest\n" }, false],
    ["pytest in a directory unittest does not enter", "python", { "tests/test_a.py": "import unittest\n", "tests/unit/test_b.py": "import pytest\n" }, true],
    ["pytest in a package below the tests", "python", { "tests/test_a.py": "import unittest\n", "tests/unit/__init__.py": "", "tests/unit/test_b.py": "import pytest\n" }, false],
    ["pytest below a docstring and other imports", "python", { "tests/test_a.py": '"""Doc."""\n# note\nfrom demo import (\n  a,\n  b,\n)\nimport os, pytest\n' }, false],
    ["pytest where unittest does not start", "python", { "src/test_a.py": "import unittest\n", "tests/unit/__init__.py": "", "tests/unit/test_b.py": "import pytest\n" }, true],
    ["pytest in a file that is no module name", "python", { "tests/test_a.py": "import unittest\n", "tests/test-b.py": "import pytest\n" }, true],
    ["a module of the repository named like a tool", "python", { "tests/test_a.py": "import pytest\n", "src/pytest.py": "" }, true],
    ["an import inside a docstring", "python", { "tests/test_a.py": '"""\nimport pytest\n"""\nimport unittest\n' }, true],
    ["an import inside a string below", "python", { "tests/test_a.py": 'import unittest\nEXAMPLE = """\nimport pytest\n"""\n' }, true],
    ["an import that may fail", "python", { "tests/test_a.py": "try:\n    import pytest\nexcept ImportError:\n    pytest = None\n" }, true],
    ["another module, which may be the project's own", "python", { "tests/test_a.py": "import unittest\nimport demo\n" }, true],
    ["node:test", "node", { "test/a.js": 'import test from "node:test";\ntest("a", () => {});\n' }, true],
    ["a tool named in a comment", "node", { "test/a.js": '// migrated from "jest", import { test } from "vitest"\n/*\nimport { it } from "mocha";\n*/\nconst test = require("node:test");\ntest("a", () => {});\n' }, true],
    ["a tool named in a string", "node", { "test/a.js": 'import test from "node:test";\nconst code = `\nimport { it } from "vitest";\n`;\n' }, true],
    ["test from the project's own helper", "node", { "test/a.js": 'const { test } = require("./helper.js");\ntest("a", () => {});\n' }, true],
    ["a helper that may define the functions", "node", { "test/a.js": 'import "./setup.js";\ndescribe("a", () => {});\n' }, true],
    ["only the types of a tool", "node", { "test/a.ts": 'import type { Mock } from "vitest";\nimport test from "node:test";\n' }, true],
    ["a tool that is in the repository", "node", { "test/a.js": 'const { expect } = require("chai");\n', "node_modules/chai/index.js": "" }, true],
    ["a tool installed next to the tests", "node", { "test/a.js": 'const { expect } = require("chai");\n', "test/node_modules/chai/index.js": "" }, true],
    ["a tool installed for another package", "node", { "test/a.js": 'const { expect } = require("chai");\n', "examples/node_modules/chai/index.js": "" }, false],
    ["the package of the tool itself", "node", { "package.json": '{ "name": "tape" }', "test/a.js": 'const test = require("tape");\n' }, true],
    ["tools in hidden files", "node", { "test/a.js": 'require("node:test");\n', ".github/scripts/x.test.js": 'import { it } from "vitest";\n', "test/.b.js": "describe('a', () => {});\n", "test/.c/d.js": "describe('a', () => {});\n" }, true],
    ["chai below other modules", "node", { "test/a.js": '"use strict";\nconst fs = require("fs");\nconst { expect } = require("chai").use(x);\n' }, false],
    ["vitest", "node", { "test/a.js": 'import { test } from "vitest";\n' }, false],
    ["the global functions of jest or mocha", "node", { "lib/a.test.js": 'describe("a", () => {});\n' }, false],
    ["jest in node_modules", "node", { "test/a.js": 'require("node:test");\n', "node_modules/x/test/b.js": 'describe("b", () => {});\n' }, true],
    ["a file that cannot be read", "python", { "tests/test_a.py": undefined as unknown as string }, true],
    ["go", "go", { "a_test.go": "package a\n" }, true],
  ])("%s", (_name, ecosystem, tree, expected) => {
    expect(can(ecosystem, tree)).toBe(expected);
  });
});

test("the same files are read whatever the order of the listing", () => {
  const paths = Array.from({ length: 100 }, (_, i) => ({ path: `tests/test_${String(i).padStart(3, "0")}.py` }));
  const readOf = (files: { path: string }[]) => {
    const seen: string[] = [];
    templateCanTest({ ecosystem: "python" }, files, (path) => (seen.push(path), ""));
    return seen;
  };
  expect(readOf(paths.toReversed())).toEqual(readOf(paths));
  expect(readOf(paths)).toHaveLength(80);
});

test("text made to be slow is read at once", () => {
  const n = 64 * 1024;
  const texts = ["import " + " ".repeat(n), "from a import (" + "a,".repeat(n / 2), "'''".repeat(n / 3), "/*".repeat(n / 2), "const " + " ".repeat(n), "const " + "a,".repeat(n / 2), "import " + "a ".repeat(n / 2), "import 'a';".repeat(n / 11), "#\n".repeat(n / 2)];
  const started = performance.now();
  for (const text of texts) for (const ecosystem of ["python", "node"] as const) templateCanTest({ ecosystem }, [{ path: ecosystem === "python" ? "tests/test_a.py" : "test/a.js" }], () => text);
  for (const text of ["env ".repeat(n / 4), "uv run ".repeat(2000), "npm exec ".repeat(2000), "a/".repeat(n / 2)]) hasTestCommand(text);
  expect(performance.now() - started).toBeLessThan(1500);
});

test("a value that a step's `if` is compared with is not a test command", () => {
  for (const check of ["env.TARGET == 'feature/test'", "endsWith(env.TARGET, '/test')", "env.TARGET == './run-tests.sh'"]) {
    const text = `on: push\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "TARGET=feature/test" >> $GITHUB_ENV\n      - if: ${check}\n        run: echo hi\n`;
    const script = deriveFromSources([{ path: ".github/workflows/ci.yml", text }], { sha: "a".repeat(40), repository: "o/r" })?.script ?? expect.unreachable("expected a script");
    expect(script).toContain("OPENCI_RUNTIME_VALUES[");
    expect(hasTestCommand(script)).toBe(false);
  }
});
