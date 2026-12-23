import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { listWorkflowJobs, type ListWorkflowJobsOptions, type WorkflowJobEntry, type WorkflowJobEvent } from "../src/workflow-jobs.ts";
import { deriveFromSources, matrixBudget, matrixPlan, type WorkflowSource } from "../src/workflow.ts";
import { asObj, parseYaml } from "../src/yaml.ts";

const OPTS: ListWorkflowJobsOptions = {
  sha: "0123456789abcdef0123456789abcdef01234567",
  repository: "example/demo",
  event: { action: "opened", headRef: "feature/x", baseRef: "main", changedFiles: ["src/app.ts"] },
  maxJobs: 20,
};

type Overrides = Partial<Omit<ListWorkflowJobsOptions, "event">> & { event?: Partial<WorkflowJobEvent> };

function run(yaml: string, overrides: Overrides = {}, path = ".github/workflows/ci.yml"): WorkflowJobEntry[] {
  const { event, ...rest } = overrides;
  return listWorkflowJobs([{ path, text: yaml }], { ...OPTS, ...rest, event: { ...OPTS.event, ...event } });
}

function runSources(sources: readonly WorkflowSource[], overrides: Overrides = {}): WorkflowJobEntry[] {
  const { event, ...rest } = overrides;
  return listWorkflowJobs(sources, { ...OPTS, ...rest, event: { ...OPTS.event, ...event } });
}

const MODULE_URL = new URL("../src/workflow-jobs.ts", import.meta.url).href;
const WORKFLOW_URL = new URL("../src/workflow.ts", import.meta.url).href;
const CHILD_OPTIONS = `{ sha: "0123456789abcdef0123456789abcdef01234567", repository: "example/demo", event: { action: "opened", headRef: "feature/x", baseRef: "main", changedFiles: ["src/app.ts"] }, maxJobs: 1000 }`;

function runChild(body: string, timeoutSeconds: number): { code: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "openci-timeout-"));
  try {
    const file = join(dir, "child.ts");
    writeFileSync(file, `const { listWorkflowJobs } = await import(${JSON.stringify(MODULE_URL)});\nconst options = ${CHILD_OPTIONS};\n${body}`);
    const proc = Bun.spawnSync(["timeout", String(timeoutSeconds), process.execPath, file], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") },
    });
    return { code: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function childJson<T = unknown>(body: string, timeoutSeconds: number): T {
  const result = runChild(body, timeoutSeconds);
  if (result.code !== 0) throw new Error(`child failed (code ${result.code}): ${result.stderr.slice(0, 300)} ${result.stdout.slice(0, 300)}`);
  return JSON.parse(result.stdout.trim().split("\n").at(-1) as string) as T;
}

const workflow = (on: string, ...jobs: string[]): string => `name: ci\non: ${on}\njobs:\n${jobs.join("\n")}\n`;
const job = (id: string, ...lines: string[]): string => `  ${id}:\n${lines.map((line) => `    ${line}`).join("\n")}`;
const okJob = (id: string, ...extra: string[]): string => job(id, "runs-on: ubuntu-latest", ...extra, "steps:", "  - run: echo ok");
const names = (entries: readonly WorkflowJobEntry[]): string[] => entries.map((entry) => entry.name);
const codes = (entries: readonly WorkflowJobEntry[]): string[] => entries.map((entry) => (entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind));

describe("workflow triggers", () => {
  test("pull_request defaults to opened, synchronize and reopened, and respects explicit types", () => {
    const yaml = workflow("pull_request", okJob("test"));
    for (const action of ["opened", "synchronize", "reopened"]) {
      expect(run(yaml, { event: { action } }).map((entry) => entry.verdict.kind)).toEqual(["run"]);
    }
    expect(run(yaml, { event: { action: "closed" } })).toEqual([]);
    expect(run(yaml, { event: { action: "labeled" } })).toEqual([]);
    const openedOnly = workflow("{pull_request: {types: [opened]}}", okJob("test"));
    expect(run(openedOnly, { event: { action: "opened" } })).toHaveLength(1);
    expect(run(openedOnly, { event: { action: "synchronize" } })).toEqual([]);
  });

  test("pull_request branch filters match the base branch, including ! order, * vs **, ?, + and []", () => {
    const glob = workflow("{pull_request: {branches: ['releases/**', '!releases/**-alpha']}}", okJob("test"));
    expect(run(glob, { event: { baseRef: "releases/10" } })).toHaveLength(1);
    expect(run(glob, { event: { baseRef: "releases/beta/mona" } })).toHaveLength(1);
    expect(run(glob, { event: { baseRef: "releases/10-alpha" } })).toEqual([]);
    const reinclude = workflow("{pull_request: {branches: ['releases/**', '!releases/**-alpha', 'releases/10-alpha']}}", okJob("test"));
    expect(run(reinclude, { event: { baseRef: "releases/10-alpha" } })).toHaveLength(1);
    const ignore = workflow("{pull_request: {branches-ignore: ['main']}}", okJob("test"));
    expect(run(ignore, { event: { baseRef: "main" } })).toEqual([]);
    expect(run(ignore, { event: { baseRef: "dev" } })).toHaveLength(1);
    const singleStar = workflow("{pull_request: {branches: ['feature/*']}}", okJob("test"));
    expect(run(singleStar, { event: { baseRef: "feature/a" } })).toHaveLength(1);
    expect(run(singleStar, { event: { baseRef: "feature/a/b" } })).toEqual([]);
    const doubleStar = workflow("{pull_request: {branches: ['feature/**']}}", okJob("test"));
    expect(run(doubleStar, { event: { baseRef: "feature/a/b" } })).toHaveLength(1);
    const version = workflow("{pull_request: {branches: ['v[12].[0-9]+']}}", okJob("test"));
    expect(run(version, { event: { baseRef: "v1.10" } })).toHaveLength(1);
    expect(run(version, { event: { baseRef: "v3.10" } })).toEqual([]);
    expect(run(version, { event: { baseRef: "v1." } })).toEqual([]);
  });

  test("paths and paths-ignore match changedFiles with GitHub order semantics", () => {
    const paths = workflow("{pull_request: {paths: ['src/**']}}", okJob("test"));
    expect(run(paths, { event: { changedFiles: ["src/a.ts"] } })).toHaveLength(1);
    expect(run(paths, { event: { changedFiles: ["docs/a.md"] } })).toEqual([]);
    expect(run(paths, { event: { changedFiles: [] } })).toEqual([]);
    const ignore = workflow("{pull_request: {paths-ignore: ['docs/**']}}", okJob("test"));
    expect(run(ignore, { event: { changedFiles: ["docs/a.md"] } })).toEqual([]);
    expect(run(ignore, { event: { changedFiles: ["docs/a.md", "src/a.ts"] } })).toHaveLength(1);
    const negated = workflow("{pull_request: {paths: ['src/**', '!src/generated/**']}}", okJob("test"));
    expect(run(negated, { event: { changedFiles: ["src/generated/a.ts"] } })).toEqual([]);
    expect(run(negated, { event: { changedFiles: ["src/generated/a.ts", "src/app.ts"] } })).toHaveLength(1);
    const reinclude = workflow("{pull_request: {paths: ['src/**', '!src/generated/**', 'src/generated/keep.ts']}}", okJob("test"));
    expect(run(reinclude, { event: { changedFiles: ["src/generated/keep.ts"] } })).toHaveLength(1);
    const question = workflow("{pull_request: {paths: ['*.jsx?']}}", okJob("test"));
    expect(run(question, { event: { changedFiles: ["page.js"] } })).toHaveLength(1);
    expect(run(question, { event: { changedFiles: ["page.jsx"] } })).toHaveLength(1);
    expect(run(question, { event: { changedFiles: ["dir/page.js"] } })).toEqual([]);
  });

  test("a paths filter with unknown changed files is not-run paths-unknown, never guessed", () => {
    for (const filter of ["paths: ['src/**']", "paths-ignore: ['docs/**']"]) {
      const yaml = workflow(`{pull_request: {${filter}}}`, okJob("test"));
      const entries = run(yaml, { event: { changedFiles: null } });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.verdict).toMatchObject({ kind: "not-run", code: "paths-unknown" });
    }
    const branchMiss = workflow("{pull_request: {branches: [other], paths: ['src/**']}}", okJob("test"));
    expect(run(branchMiss, { event: { changedFiles: null } })).toEqual([]);
  });

  test("push-only workflows follow the head branch, ignore tags-only filters, and never replace a pull_request trigger", () => {
    const branches = workflow("{push: {branches: [main, 'feature/**']}}", okJob("test"));
    expect(run(branches, { event: { headRef: "feature/x" } })).toHaveLength(1);
    expect(run(branches, { event: { headRef: "other/x" } })).toEqual([]);
    const tagsOnly = workflow("{push: {tags: ['v*']}}", okJob("test"));
    expect(run(tagsOnly, { event: { headRef: "feature/x" } })).toEqual([]);
    const ignored = workflow("{push: {branches-ignore: ['feature/**']}}", okJob("test"));
    expect(run(ignored, { event: { headRef: "feature/x" } })).toEqual([]);
    const both = workflow("{push: {branches: ['feature/**'], tags: ['v*']}}", okJob("test"));
    expect(run(both, { event: { headRef: "feature/x" } })).toHaveLength(1);
    const mixed = workflow("{pull_request: {branches: [other]}, push: {branches: ['feature/**']}}", okJob("test"));
    expect(run(mixed, { event: { headRef: "feature/x", baseRef: "main" } })).toEqual([]);
    const pushIf = workflow("{push: {branches: ['feature/**']}}", okJob("push-job", "if: github.event_name == 'push'"), okJob("pr-job", "if: github.event_name == 'pull_request'"));
    expect(run(pushIf, { event: { headRef: "feature/x" } }).map((entry) => [entry.name, entry.verdict.kind])).toEqual([
      ["push-job", "run"],
      ["pr-job", "github-skips"],
    ]);
    const pushPaths = workflow("{push: {branches: ['feature/**'], paths: ['src/**']}}", okJob("test"));
    expect(run(pushPaths, { event: { changedFiles: null } })[0]?.verdict).toMatchObject({ kind: "not-run", code: "paths-unknown" });
    expect(run(workflow("workflow_dispatch", okJob("test")))).toEqual([]);
    expect(run(workflow("{schedule: [{cron: '0 * * * *'}]}", okJob("test")))).toEqual([]);
  });
});

describe("job if conditions", () => {
  test("known pull request values decide run or github-skips", () => {
    const yaml = workflow(
      "pull_request",
      okJob("known", "if: github.event_name == 'pull_request' && github.head_ref == 'feature/x' && github.base_ref == 'main' && github.event.action == 'opened'"),
      okJob("false-if", "if: github.event_name == 'push'"),
    );
    expect(run(yaml).map((entry) => [entry.name, entry.verdict.kind])).toEqual([
      ["known", "run"],
      ["false-if", "github-skips"],
    ]);
  });

  test("unknown, secret, needs-output and other-job conditions are not-run with their reasons", () => {
    const yaml = workflow(
      "pull_request",
      okJob("base"),
      okJob("unknown-ref", "if: github.ref == 'refs/heads/main'"),
      okJob("unknown-event", "if: github.event.pull_request.draft == false"),
      okJob("secret-if", "if: ${{ secrets.TOKEN != '' }}"),
      okJob("needs-output", "needs: [base]", "if: needs.base.outputs.tag != ''"),
      okJob("needs-result", "needs: [base]", "if: needs.base.result == 'success'"),
      okJob("needs-failure", "needs: [base]", "if: failure()"),
    );
    const byName = new Map(run(yaml).map((entry) => [entry.name, entry.verdict]));
    expect(byName.get("base")).toEqual({ kind: "run" });
    expect(byName.get("unknown-ref")).toMatchObject({ kind: "not-run", code: "if-unknown" });
    expect(byName.get("unknown-event")).toMatchObject({ kind: "not-run", code: "if-unknown" });
    expect(byName.get("secret-if")).toMatchObject({ kind: "not-run", code: "if-secrets" });
    expect(byName.get("needs-output")).toMatchObject({ kind: "not-run", code: "needs-outputs" });
    expect(byName.get("needs-result")).toMatchObject({ kind: "not-run", code: "if-other-jobs" });
    expect(byName.get("needs-failure")).toMatchObject({ kind: "not-run", code: "if-other-jobs" });
  });
});

describe("matrix expansion and names", () => {
  test("product expansion applies exclude before include, and names use id (values) without a name", () => {
    const yaml = workflow(
      "pull_request",
      job(
        "test",
        "runs-on: ${{ matrix.os }}",
        "strategy:",
        "  matrix:",
        "    os: [ubuntu-latest, macos-latest]",
        "    node: [18, 20]",
        "    exclude:",
        "      - os: macos-latest",
        "        node: 18",
        "steps:",
        "  - run: echo ok",
      ),
    );
    const entries = run(yaml);
    expect(entries.map((entry) => [entry.name, entry.matrix, entry.verdict.kind])).toEqual([
      ["test (ubuntu-latest, 18)", { os: "ubuntu-latest", node: 18 }, "run"],
      ["test (ubuntu-latest, 20)", { os: "ubuntu-latest", node: 20 }, "run"],
      ["test (macos-latest, 20)", { os: "macos-latest", node: 20 }, "not-run"],
    ]);
    expect(entries[2]?.verdict).toMatchObject({ kind: "not-run", code: "macos-or-windows" });
  });

  test("include extends matching combinations, adds unmatched ones, and runs after exclude", () => {
    const yaml = workflow(
      "pull_request",
      job(
        "build",
        "runs-on: ubuntu-latest",
        "strategy:",
        "  matrix:",
        "    os: [ubuntu-latest]",
        "    node: [18]",
        "    include:",
        "      - node: 18",
        "        experimental: true",
        "      - os: ubuntu-latest",
        "        node: 20",
        "steps:",
        "  - run: echo ok",
      ),
    );
    expect(run(yaml).map((entry) => entry.matrix)).toEqual([
      { os: "ubuntu-latest", node: 18, experimental: true },
      { os: "ubuntu-latest", node: 20 },
    ]);
    const includeOnly = workflow(
      "pull_request",
      job("deploy-docs", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    include:", "      - site: production", "        datacenter: site-a", "      - site: staging", "        datacenter: site-b", "steps:", "  - run: echo ok"),
    );
    expect(names(run(includeOnly))).toEqual(["deploy-docs (production, site-a)", "deploy-docs (staging, site-b)"]);
    const addBack = workflow(
      "pull_request",
      job("test", "runs-on: ${{ matrix.os }}", "strategy:", "  matrix:", "    os: [ubuntu-latest, macos-latest]", "    exclude:", "      - os: macos-latest", "    include:", "      - os: macos-latest", "steps:", "  - run: echo ok"),
    );
    expect(run(addBack).map((entry) => entry.matrix.os)).toEqual(["ubuntu-latest", "macos-latest"]);
  });

  test("an empty axis or exclude of every combination lists no entries, and names match GitHub's matrix naming", () => {
    const empty = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    os: []", "steps:", "  - run: echo ok"));
    expect(run(empty)).toEqual([]);
    const excluded = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    os: [ubuntu-latest]", "    exclude:", "      - os: ubuntu-latest", "steps:", "  - run: echo ok"));
    expect(run(excluded)).toEqual([]);
    const named = workflow(
      "pull_request",
      job("test", "name: Test ${{ matrix.node }} on ${{ matrix.os }}", "runs-on: ${{ matrix.os }}", "strategy:", "  matrix:", "    os: [ubuntu-latest]", "    node: [18, 20]", "steps:", "  - run: echo ok"),
    );
    expect(names(run(named))).toEqual(["Test 18 on ubuntu-latest", "Test 20 on ubuntu-latest"]);
    const staticName = workflow(
      "pull_request",
      job("test", "name: Test", "runs-on: ${{ matrix.platform }}", "strategy:", "  matrix:", "    platform: [ubuntu-latest, macos-latest]", "steps:", "  - run: echo ok"),
    );
    expect(names(run(staticName))).toEqual(["Test (ubuntu-latest)", "Test (macos-latest)"]);
    const objectMatrix = workflow(
      "pull_request",
      job("build", "runs-on: ${{ matrix.job.os }}", "strategy:", "  matrix:", "    job:", "      - { target: x86_64-unknown-linux-gnu, os: ubuntu-latest }", "      - { target: x86_64-pc-windows-msvc, os: windows-2025 }", "steps:", "  - run: echo ok"),
    );
    expect(run(objectMatrix).map((entry) => [entry.name, entry.verdict.kind, entry.verdict.kind === "not-run" ? entry.verdict.code : ""])).toEqual([
      ["build (x86_64-unknown-linux-gnu, ubuntu-latest)", "run", ""],
      ["build (x86_64-pc-windows-msvc, windows-2025)", "not-run", "macos-or-windows"],
    ]);
  });

  test("a matrix expression is one dynamic not-run entry", () => {
    const yaml = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix: ${{ fromJSON(needs.gen.outputs.matrix) }}", "steps:", "  - run: echo ok"));
    const entries = run(yaml);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.matrix).toEqual({});
    expect(entries[0]?.verdict).toMatchObject({ kind: "not-run", code: "dynamic-matrix" });
    expect(run(workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy: 123", "steps:", "  - run: echo ok")))[0]?.verdict).toMatchObject({ kind: "not-run", code: "dynamic-matrix" });
    const axisExpression = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    os: ${{ fromJSON(needs.gen.outputs.os) }}", "steps:", "  - run: echo ok"));
    expect(run(axisExpression)[0]?.verdict).toMatchObject({ kind: "not-run", code: "dynamic-matrix" });
  });

  test("the 256-job limit counts include entries and exclude removals at the boundary", () => {
    const values = (count: number): string => `[${Array.from({ length: count }, (_, i) => String(i)).join(", ")}]`;
    const matrixYaml = (lines: string[]): string =>
      workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", ...lines.map((line) => `    ${line}`), "steps:", "  - run: echo ok"));
    const exact = run(matrixYaml([`a: ${values(256)}`]), { maxJobs: 1000 });
    expect(exact).toHaveLength(256);
    expect(exact[0]?.name).toBe("test (0)");
    expect(exact[255]?.name).toBe("test (255)");
    const over = run(matrixYaml([`a: ${values(257)}`]), { maxJobs: 1000 });
    expect(over).toHaveLength(1);
    expect(over[0]?.verdict).toMatchObject({ kind: "not-run", code: "matrix-too-large" });
    const includeOnly = (count: number): string => matrixYaml(["include:", ...Array.from({ length: count }, (_, i) => `  - { n: ${i} }`)]);
    expect(run(includeOnly(256), { maxJobs: 1000 })).toHaveLength(256);
    expect(run(includeOnly(257), { maxJobs: 1000 })[0]?.verdict).toMatchObject({ kind: "not-run", code: "matrix-too-large" });
    const unmatchedIncludes = (count: number): string =>
      matrixYaml(["a: [1]", "include:", ...Array.from({ length: count }, (_, i) => `  - { a: 2, k: ${i} }`)]);
    expect(run(unmatchedIncludes(255), { maxJobs: 1000 })).toHaveLength(256);
    expect(run(unmatchedIncludes(256), { maxJobs: 1000 })[0]?.verdict).toMatchObject({ kind: "not-run", code: "matrix-too-large" });
    const excluded = matrixYaml([
      "a: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]",
      `b: ${values(30)}`,
      "exclude:",
      ...Array.from({ length: 5 }, (_, i) => `  - { b: ${i} }`),
    ]);
    const survivors = run(excluded, { maxJobs: 1000 });
    expect(survivors).toHaveLength(250);
    expect(survivors[0]?.name).toBe("test (0, 5)");
    expect(survivors[249]?.name).toBe("test (9, 29)");
  });

  test("a 7-axis matrix with exclude is matrix-too-large", () => {
    const axes = ["a", "b", "c", "d", "e", "f", "g"].map((key) => `        ${key}: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]`).join("\n");
    const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n${axes}\n        exclude:\n          - { a: 0 }\n    steps:\n      - run: echo ok`);
    const entries = run(yaml, { maxJobs: 1000 });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.verdict).toMatchObject({ kind: "not-run", code: "matrix-too-large" });
  });
});

describe("runs-on, job eligibility and actions", () => {
  test("openci labels have their own code, and macOS/Windows runs-on is decided per combination", () => {
    const openci = workflow("pull_request", job("test", "runs-on: openci-small", "steps:", "  - run: echo ok"));
    expect(run(openci)[0]?.verdict).toMatchObject({ kind: "not-run", code: "openci-runner" });
    const matrix = workflow(
      "pull_request",
      job("test", "runs-on: ${{ matrix.os }}", "strategy:", "  matrix:", "    os: [ubuntu-latest, macos-15, windows-2025]", "steps:", "  - run: echo ok"),
    );
    expect(run(matrix).map((entry) => [entry.matrix.os, entry.verdict.kind, entry.verdict.kind === "not-run" ? entry.verdict.code : ""])).toEqual([
      ["ubuntu-latest", "run", ""],
      ["macos-15", "not-run", "macos-or-windows"],
      ["windows-2025", "not-run", "macos-or-windows"],
    ]);
  });

  test("services, container, reusable workflow and delivery jobs are not-run", () => {
    const yaml = workflow(
      "pull_request",
      okJob("services-job", "services:", "  db:", "    image: postgres"),
      okJob("container-job", "container: node:20"),
      job("reusable", "uses: ./.github/workflows/other.yml"),
      okJob("deploy"),
      okJob("publish-npm"),
      okJob("release"),
      okJob("test-release"),
    );
    expect(run(yaml).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([
      ["services-job", "services"],
      ["container-job", "container"],
      ["reusable", "reusable-workflow"],
      ["deploy", "deploy"],
      ["publish-npm", "deploy"],
      ["release", "deploy"],
      ["test-release", "run"],
    ]);
  });

  test("unsupported, Docker and download-artifact actions and jobs with no runnable step are not-run", () => {
    const unsupported = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "steps:", "  - run: echo start", "  - uses: some/action@v1"));
    expect(run(unsupported)[0]?.verdict).toMatchObject({ kind: "not-run", code: "unsupported-action" });
    const docker = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "steps:", "  - uses: docker://alpine:3"));
    expect(run(docker)[0]?.verdict).toMatchObject({ kind: "not-run", code: "docker-action" });
    const localDocker = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "steps:", "  - uses: ./.github/actions/docker"));
    expect(run(localDocker, { actions: { ".github/actions/docker": "runs:\n  using: docker\n  image: Dockerfile\n" } })[0]?.verdict).toMatchObject({ kind: "not-run", code: "docker-action" });
    const composite = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "steps:", "  - uses: ./.github/actions/setup"));
    expect(run(composite, { actions: { ".github/actions/setup": "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo setup\n" } })[0]?.verdict).toEqual({ kind: "run" });
    const download = workflow(
      "pull_request",
      okJob("build"),
      job("test", "runs-on: ubuntu-latest", "needs: [build]", "steps:", "  - uses: actions/download-artifact@v4"),
    );
    expect(run(download).find((entry) => entry.name === "test")?.verdict).toMatchObject({ kind: "not-run", code: "download-artifact" });
    const checkoutOnly = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "steps:", "  - uses: actions/checkout@v4"));
    expect(run(checkoutOnly)[0]?.verdict).toMatchObject({ kind: "not-run", code: "no-runnable-step" });
  });

  test("an unreadable workflow file is listed as not-run and does not hide readable ones", () => {
    const entries = runSources([
      { path: ".github/workflows/a-broken.yml", text: "a: *b\n" },
      { path: ".github/workflows/b-good.yml", text: workflow("pull_request", okJob("test")) },
    ]);
    expect(entries.map((entry) => [entry.file, entry.verdict.kind, entry.verdict.kind === "not-run" ? entry.verdict.code : ""])).toEqual([
      [".github/workflows/a-broken.yml", "not-run", "unreadable-workflow"],
      [".github/workflows/b-good.yml", "run", ""],
    ]);
  });
});

describe("needs and limits", () => {
  test("needs parses string and array forms", () => {
    const yaml = workflow("pull_request", okJob("a"), okJob("b"), okJob("c", "needs: a"), okJob("d", "needs: [a, b]"));
    const byName = new Map(run(yaml).map((entry) => [entry.name, entry.needs]));
    expect(byName.get("c")).toEqual(["a"]);
    expect(byName.get("d")).toEqual(["a", "b"]);
  });

  test("github-skips propagates unless the dependent if overrides success()", () => {
    const yaml = workflow(
      "pull_request",
      okJob("skipped", "if: github.event_name == 'push'"),
      okJob("plain", "needs: [skipped]"),
      okJob("explicit-if", "needs: [skipped]", "if: github.event_name == 'pull_request'"),
      okJob("always", "needs: [skipped]", "if: always()"),
    );
    expect(run(yaml).map((entry) => [entry.name, entry.verdict.kind])).toEqual([
      ["skipped", "github-skips"],
      ["plain", "github-skips"],
      ["explicit-if", "github-skips"],
      ["always", "run"],
    ]);
  });

  test("a needed job that is not run, an unknown need and a cycle are not-run and terminate", () => {
    const notRun = workflow("pull_request", okJob("services-job", "services:", "  db:", "    image: postgres"), okJob("dependent", "needs: [services-job]"));
    expect(run(notRun).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([
      ["services-job", "services"],
      ["dependent", "needed-job-not-run"],
    ]);
    const unknown = workflow("pull_request", okJob("dependent", "needs: [missing]"));
    expect(run(unknown)[0]?.verdict).toMatchObject({ kind: "not-run", code: "unknown-need" });
    const cycle = workflow("pull_request", okJob("a", "needs: [b]"), okJob("b", "needs: [a]"), okJob("c", "needs: [a]"));
    expect(run(cycle).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([
      ["a", "needs-cycle"],
      ["b", "needs-cycle"],
      ["c", "needed-job-not-run"],
    ]);
    const partial = workflow(
      "pull_request",
      job("tests", "runs-on: ${{ matrix.os }}", "strategy:", "  matrix:", "    os: [ubuntu-latest, macos-15]", "steps:", "  - run: echo ok"),
      okJob("coverage", "needs: [tests]"),
    );
    expect(run(partial).map((entry) => [entry.name, entry.verdict.kind, entry.verdict.kind === "not-run" ? entry.verdict.code : ""])).toEqual([
      ["tests (ubuntu-latest)", "run", ""],
      ["tests (macos-15)", "not-run", "macos-or-windows"],
      ["coverage", "not-run", "needed-job-not-run"],
    ]);
  });

  test("maxJobs keeps the first runnable entries and marks the rest not-run", () => {
    const yaml = workflow("pull_request", okJob("skip", "if: github.event_name == 'push'"), okJob("a"), okJob("b"), okJob("c"));
    expect(run(yaml, { maxJobs: 2 }).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([
      ["skip", "github-skips"],
      ["a", "run"],
      ["b", "run"],
      ["c", "max-jobs"],
    ]);
    const matrix = workflow("pull_request", job("a", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    n: [1, 2]", "steps:", "  - run: echo ok"), okJob("b", "needs: [a]"));
    expect(run(matrix, { maxJobs: 1 }).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([
      ["a (1)", "run"],
      ["a (2)", "max-jobs"],
      ["b", "needed-job-not-run"],
    ]);
  });
});

describe("jobs that depend on what earlier jobs did", () => {
  const after = (...lines: string[]): string[] => codes(run(workflow("pull_request", okJob("build"), job("use", "needs: [build]", ...lines))));
  const steps = (...lines: string[]): string[] => ["runs-on: ubuntu-latest", "steps:", "  - run: echo ok", ...lines.map((line) => `  ${line}`)];

  test("a job that reads another job's outputs or result anywhere is not run", () => {
    for (const lines of [
      steps("- run: echo ${{ needs.build.outputs.version }}"),
      steps("- run: echo ${{ NEEDS.build.outputs.version }}"),
      steps("- uses: actions/checkout@v4", "  with: { ref: \"${{ needs.build.outputs.sha }}\" }"),
      steps("- run: x", "  env: { RESULT: \"${{ needs.build.result }}\" }"),
      steps("- run: x", "  if: needs.build.result == 'success'"),
      ["env: { VERSION: \"${{ needs.build.outputs.version }}\" }", ...steps()],
      ["runs-on: ${{ needs.build.outputs.runner }}", "steps: [{ run: echo ok }]"],
    ]) expect(after(...lines)).toEqual(["run", "needs-outputs"]);
  });

  test("a macOS job says so, whatever it reads from earlier jobs", () => {
    expect(after("runs-on: macos-15", "steps: [{ run: \"echo ${{ needs.build.outputs.version }}\" }]")).toEqual(["run", "macos-or-windows"]);
  });

  test("the word needs in plain text or in a quoted string is not a reference", () => {
    expect(after(...steps("- run: echo this needs build", "- run: echo ${{ 'needs.build' }}"))).toEqual(["run", "run"]);
  });

  test("an artifact of an earlier job counts even behind a condition the runner cannot know", () => {
    const download = "- uses: actions/download-artifact@v4";
    expect(after(...steps(download))).toEqual(["run", "download-artifact"]);
    expect(after(...steps(download, "  if: github.event.pull_request.draft == false"))).toEqual(["run", "download-artifact"]);
    expect(after(...steps(download, "  if: github.event_name == 'push'"))).toEqual(["run", "run"]);
  });

  test("an artifact downloaded inside a local action counts too, also behind an unknown condition", () => {
    const composite = (uses: string): string => `runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;
    const actions = { ".github/actions/get": composite("./.github/actions/deep"), ".github/actions/deep": composite("actions/download-artifact@v4"), ".github/actions/loop": composite("./.github/actions/loop") };
    const verdict = (name: string): string[] =>
      codes(run(workflow("pull_request", okJob("build"), job("use", "needs: [build]", ...steps(`- uses: ./.github/actions/${name}`, "  if: github.event.pull_request.draft == false"))), { actions }));
    expect(verdict("get")).toEqual(["run", "download-artifact"]);
    expect(verdict("loop")).toEqual(["run", "step-left-out"]);
  });

  test("a job is not listed as run when a local action in it has a step the runner leaves out", () => {
    const composite = (...lines: string[]): string => `runs:\n  using: composite\n  steps:\n${lines.map((line) => `    ${line}`).join("\n")}\n`;
    const inner = (uses: string): string => composite(`- uses: ${uses}`, "- run: echo ok", "  shell: bash");
    const actions = { ".github/actions/ok": composite("- run: echo ok", "  shell: bash"), ".github/actions/part": inner("someone/unknown-action@v1"), ".github/actions/docker": inner("docker://alpine:3"), ".github/actions/outer": inner("./.github/actions/part") };
    const verdict = (name: string): string[] => codes(run(workflow("pull_request", job("use", ...steps(`- uses: ./.github/actions/${name}`, "- run: echo own"))), { actions }));
    expect(["ok", "part", "docker", "outer"].map((name) => verdict(name))).toEqual([["run"], ["unsupported-action"], ["docker-action"], ["unsupported-action"]]);
  });

  test("local action paths are normalized before checking downloads", () => {
    const composite = (uses: string): string => `runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;
    const actions = { ".github/actions/get": composite("actions/download-artifact@v4") };
    for (const uses of ["./.github/actions/get", "././.github/actions/get", "./.github//actions/get", "./.github/actions/./get", "./.github/actions/get/"]) {
      const result = codes(run(workflow("pull_request", okJob("build"), job("use", "needs: [build]", ...steps(`- uses: ${uses}`, "  if: github.event.pull_request.draft == false"))), { actions }));
      expect({ uses, result }).toEqual({ uses, result: ["run", "download-artifact"] });
    }
  });

  test("local action lookup uses own keys only", () => {
    const composite = (uses: string): string => `runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;
    const actions = Object.create({
      ".github/actions/get": composite("actions/download-artifact@v4"),
      ".github/actions/docker": "runs:\n  using: docker\n  image: Dockerfile\n",
    }) as Record<string, string>;
    const download = codes(run(workflow("pull_request", okJob("build"), job("use", "needs: [build]", ...steps("- uses: ./.github/actions/get", "  if: github.event.pull_request.draft == false"))), { actions }));
    expect(download).toEqual(["run", "step-left-out"]);
    const docker = codes(run(workflow("pull_request", okJob("build"), job("use", ...steps("- uses: ./.github/actions/docker"))), { actions }));
    expect(docker).toEqual(["run", "unsupported-action"]);
  });

  test("a spelling-variant local action loop is parsed once per list call", () => {
    const loopText = "runs:\n  using: composite\n  steps:\n" + Array.from({ length: 300 }, (_, i) => `    - uses: ./.github/actions/loop${"/".repeat(i + 1)}`).join("\n") + "\n";
    let reads = 0;
    const actions: Record<string, string> = {};
    Object.defineProperty(actions, ".github/actions/loop", { enumerable: true, get() { reads += 1; return loopText; } });
    const yaml = workflow(
      "pull_request",
      okJob("build"),
      job("use", "needs: [build]", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    a: [0, 1, 2, 3, 4, 5, 6, 7]", "    b: [0, 1, 2, 3, 4, 5, 6, 7]", "steps:", "  - run: echo ok", "  - uses: ./.github/actions/loop", "    if: github.event.pull_request.draft == false"),
    );
    const entries = run(yaml, { actions, maxJobs: 1000 });
    expect(entries.filter((entry) => entry.jobId === "use")).toHaveLength(64);
    expect(entries.filter((entry) => entry.jobId === "use").every((entry) => entry.verdict.kind === "not-run" && entry.verdict.code === "step-left-out")).toBe(true);
    expect(reads).toBe(1);
  });

  test("mutual local action loops reach a download and cache the whole cycle", () => {
    const composite = (uses: string[]): string => `runs:\n  using: composite\n  steps:\n${uses.map((u) => `    - uses: ${u}`).join("\n")}\n`;
    const actions = {
      ".github/actions/a": composite(["././.github/actions/b"]),
      ".github/actions/b": composite(["./.github/actions/a", "actions/download-artifact@v4"]),
    };
    expect(codes(run(workflow("pull_request", okJob("build"), job("use", "needs: [build]", ...steps("- uses: ./.github/actions/a", "  if: github.event.pull_request.draft == false"))), { actions }))).toEqual(["run", "download-artifact"]);
    const actions2 = {
      ".github/actions/a": composite(["./.github/actions/b", "./.github/actions/c"]),
      ".github/actions/b": composite(["./.github/actions/a"]),
      ".github/actions/c": composite(["actions/download-artifact@v4"]),
    };
    const yaml = workflow(
      "pull_request",
      okJob("build"),
      job("use-a", "needs: [build]", ...steps("- uses: ./.github/actions/a", "  if: github.event.pull_request.draft == false")),
      job("use-b", "needs: [build]", ...steps("- uses: ./.github/actions/b", "  if: github.event.pull_request.draft == false")),
    );
    expect(codes(run(yaml, { actions: actions2 }))).toEqual(["run", "download-artifact", "download-artifact"]);
  });

  test("a skipped need decides whatever the order of needs, because GitHub skips the job then", () => {
    const verdict = (needs: string, ...extra: string[]): string | undefined =>
      codes(run(workflow("pull_request", okJob("skipped", "if: github.event_name == 'push'"), okJob("svc", "services: { db: { image: postgres } }"), okJob("last", `needs: ${needs}`, ...extra)))).at(-1);
    expect([verdict("[skipped, svc]"), verdict("[svc, skipped]")]).toEqual(["github-skips", "github-skips"]);
    expect([verdict("[skipped, svc]", "if: always()"), verdict("[svc, skipped]", "if: always()")]).toEqual(["needed-job-not-run", "needed-job-not-run"]);
  });
});

describe("partial jobs when a step is left out but a check remains", () => {
  const composite = (...steps: string[]): string => ["runs:", "  using: composite", "  steps:", ...steps.flatMap((step) => step.split("\n").map((line) => "    " + line))].join("\n") + "\n";
  const jobWith = (...steps: string[]): string => job("test", "runs-on: ubuntu-latest", "steps:", ...steps.flatMap((step) => step.split("\n").map((line) => "  " + line)));
  const ACT = ".github/actions/a";
  const SECRET = "echo ${{ secrets.T }}";
  const UNKNOWN_IF = "if: github.event.pull_request.draft == false";
  const DOCKER_ACTION = "runs:\n  using: docker\n  image: Dockerfile\n";
  type LeftOutCase = { name: string; steps: string[]; actions?: Record<string, string>; expected: { step: string; name: string; reason: string }; code: string };
  const CASES: LeftOutCase[] = [
    {
      name: "inner unsupported shell",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: py\n  shell: python\n  run: print(1)") },
      expected: { step: "1.1", name: "py", reason: "unsupported shell python" },
      code: "step-left-out",
    },
    {
      name: "top-level unsupported shell",
      steps: ["- name: py\n  shell: python\n  run: print(1)"],
      expected: { step: "1", name: "py", reason: "unsupported shell python" },
      code: "step-left-out",
    },
    {
      name: "inner references secrets",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: token\n  shell: bash\n  run: " + SECRET) },
      expected: { step: "1.1", name: "token", reason: "references secrets" },
      code: "step-left-out",
    },
    {
      name: "top-level references secrets",
      steps: ["- name: token\n  run: " + SECRET],
      expected: { step: "1", name: "token", reason: "references secrets" },
      code: "step-left-out",
    },
    {
      name: "inner unknown condition",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: conditional\n  " + UNKNOWN_IF + "\n  shell: bash\n  run: npm test") },
      expected: { step: "1.1", name: "conditional", reason: "condition depends on something the runner cannot know" },
      code: "step-left-out",
    },
    {
      name: "top-level unknown condition",
      steps: ["- name: conditional\n  " + UNKNOWN_IF + "\n  run: npm test"],
      expected: { step: "1", name: "conditional", reason: "condition depends on something the runner cannot know" },
      code: "step-left-out",
    },
    {
      name: "inner sudo option",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: sudo\n  shell: bash\n  run: sudo -u nobody id") },
      expected: { step: "1.1", name: "sudo", reason: "uses sudo in a way the runner cannot carry out" },
      code: "step-left-out",
    },
    {
      name: "inner working-directory outside the workspace",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: outside\n  shell: bash\n  run: echo ok\n  working-directory: /tmp") },
      expected: { step: "1.1", name: "outside", reason: "working-directory is outside the workspace" },
      code: "step-left-out",
    },
    {
      name: "top-level working-directory outside the workspace",
      steps: ["- name: outside\n  run: echo ok\n  working-directory: /tmp"],
      expected: { step: "1", name: "outside", reason: "working-directory is outside the workspace" },
      code: "step-left-out",
    },
    {
      name: "inner step with neither run nor uses",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: empty") },
      expected: { step: "1.1", name: "empty", reason: "neither run nor uses" },
      code: "step-left-out",
    },
    {
      name: "top-level step with neither run nor uses",
      steps: ["- name: empty"],
      expected: { step: "1", name: "empty", reason: "neither run nor uses" },
      code: "step-left-out",
    },
    {
      name: "inner mapped action left out",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: tools\n  uses: taiki-e/install-action@v2\n  with:\n    tool: bad/tool") },
      expected: { step: "1.1", name: "tools", reason: "unsupported tool list bad/tool" },
      code: "step-left-out",
    },
    {
      name: "inner checkout leaves the whole local action out",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: other ref\n  uses: actions/checkout@v4\n  with:\n    ref: release/v2") },
      expected: { step: "1", name: "./.github/actions/a", reason: "local action ./.github/actions/a: step 1 checks out another ref (release/v2)" },
      code: "unsupported-action",
    },
    {
      name: "top-level mapped action left out",
      steps: ["- name: other ref\n  uses: actions/checkout@v4\n  with:\n    ref: release/v2"],
      expected: { step: "1", name: "other ref", reason: "checks out another ref (release/v2)" },
      code: "step-left-out",
    },
    {
      name: "inner unsupported action",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: unknown\n  uses: someone/unknown-action@v1") },
      expected: { step: "1.1", name: "unknown", reason: "unsupported action someone/unknown-action@v1" },
      code: "unsupported-action",
    },
    {
      name: "top-level unsupported action",
      steps: ["- name: unknown\n  uses: someone/unknown-action@v1"],
      expected: { step: "1", name: "unknown", reason: "unsupported action someone/unknown-action@v1" },
      code: "unsupported-action",
    },
    {
      name: "inner Docker URL action",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: docker\n  uses: docker://alpine:3") },
      expected: { step: "1.1", name: "docker", reason: "unsupported action docker://alpine:3" },
      code: "docker-action",
    },
    {
      name: "top-level Docker URL action",
      steps: ["- name: docker\n  uses: docker://alpine:3"],
      expected: { step: "1", name: "docker", reason: "unsupported action docker://alpine:3" },
      code: "docker-action",
    },
    {
      name: "inner local action missing",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: missing\n  uses: ./missing") },
      expected: { step: "1.1", name: "missing", reason: "local action ./missing has no action.yml" },
      code: "unsupported-action",
    },
    {
      name: "top-level local action missing",
      steps: ["- name: missing\n  uses: ./missing"],
      expected: { step: "1", name: "missing", reason: "local action ./missing has no action.yml" },
      code: "unsupported-action",
    },
    {
      name: "inner local Docker action left out whole",
      steps: ["- uses: ./.github/actions/a"],
      actions: { [ACT]: composite("- name: docker\n  uses: ./.github/actions/docker"), ".github/actions/docker": DOCKER_ACTION },
      expected: { step: "1.1", name: "docker", reason: "local action ./.github/actions/docker is not a composite action" },
      code: "docker-action",
    },
    {
      name: "top-level local Docker action left out whole",
      steps: ["- name: docker\n  uses: ./.github/actions/docker"],
      actions: { ".github/actions/docker": DOCKER_ACTION },
      expected: { step: "1", name: "docker", reason: "local action ./.github/actions/docker is not a composite action" },
      code: "docker-action",
    },
  ];

  test.each(CASES.map((item) => [item.name, item] as const))("%s: partial with a check, not-run when only preparation remains", (_name, { steps, actions, expected, code }) => {
    const entries = (final: string): WorkflowJobEntry[] => run(workflow("pull_request", jobWith(...steps, final)), { actions });
    const checked = entries("- run: npm test")[0];
    expect(checked?.verdict).toEqual({ kind: "partial", leftOut: [expected] });
    const prepared = entries("- run: echo ok")[0];
    expect(prepared?.verdict).toMatchObject({ kind: "not-run", code });
  });

  test("a job with nothing left out stays run even when it only prepares", () => {
    const yaml = workflow("pull_request", job("prep", "runs-on: ubuntu-latest", "steps:", "  - run: npm ci", "  - run: echo ok"));
    expect(run(yaml)[0]?.verdict).toEqual({ kind: "run" });
  });

  test("download-artifact stays not-run before a remaining check", () => {
    const yaml = workflow("pull_request", okJob("build"), job("test", "needs: [build]", "runs-on: ubuntu-latest", "steps:", "  - uses: actions/download-artifact@v4", "  - run: npm test"));
    expect(run(yaml).find((entry) => entry.name === "test")?.verdict).toMatchObject({ kind: "not-run", code: "download-artifact" });
  });

  test("an action that changes no result is not a left-out step, as in the runner's own report", () => {
    const upload = "- uses: github/codeql-action/upload-sarif@v3";
    const verdict = (...steps: string[]) => run(workflow("pull_request", jobWith(...steps)))[0]?.verdict;
    expect(verdict(upload, "- run: npm test")).toEqual({ kind: "run" });
    const left = verdict(upload, "- uses: some/unknown@v1", "- run: npm test");
    expect(left?.kind === "partial" && left.leftOut.map(({ step }) => step)).toEqual(["2"]);
  });

  test("local actions dropped for the script size limit are partial with a check and not-run with only preparation", () => {
    const action = composite(...Array.from({ length: 8 }, () => "- shell: bash\n  run: echo " + "x".repeat(10000)));
    const actions = { [ACT]: action };
    const checked = run(workflow("pull_request", jobWith("- uses: ./.github/actions/a", "- run: npm test")), { actions })[0];
    expect(checked?.verdict).toEqual({ kind: "partial", leftOut: [{ step: "1", name: "./.github/actions/a", reason: "local actions are left out: the job cannot be derived with them (script size limit)" }] });
    const prepared = run(workflow("pull_request", jobWith("- uses: ./.github/actions/a", "- run: echo ok")), { actions })[0];
    expect(prepared?.verdict).toMatchObject({ kind: "not-run", code: "step-left-out", reason: "local actions are left out: the job cannot be derived with them (script size limit)" });
  });
  test("an inner check or a command not surely preparation keeps the job partial", () => {
    const skipped = composite("- name: py\n  shell: python\n  run: print(1)");
    const actions = { [ACT]: skipped };
    for (const command of ["npm ci && npm test", "make", "pip install -e . && pytest", "./install.sh"]) {
      const yaml = workflow("pull_request", jobWith("- uses: ./.github/actions/a", "- run: " + command));
      expect(run(yaml, { actions })[0]?.verdict).toMatchObject({ kind: "partial", leftOut: [{ step: "1.1", name: "py", reason: "unsupported shell python" }] });
    }
    const inner = composite("- name: py\n  shell: python\n  run: print(1)", "- name: test\n  shell: bash\n  run: npm test");
    expect(run(workflow("pull_request", jobWith("- uses: ./.github/actions/a")), { actions: { [ACT]: inner } })[0]?.verdict).toEqual({ kind: "partial", leftOut: [{ step: "1.1", name: "py", reason: "unsupported shell python" }] });
  });
  test("a left-out unsupported action keeps its code when only preparation remains", () => {
    const steps = ["- name: py\n  shell: python\n  run: print(1)", "- name: unknown\n  uses: someone/unknown@v1"];
    const prepared = run(workflow("pull_request", jobWith(...steps, "- run: echo ok")))[0];
    expect(prepared?.verdict).toMatchObject({ kind: "not-run", code: "unsupported-action", reason: "job needs an unsupported action: unsupported action someone/unknown@v1" });
    const checked = run(workflow("pull_request", jobWith(...steps, "- run: npm test")))[0];
    expect(checked?.verdict).toEqual({ kind: "partial", leftOut: [
      { step: "1", name: "py", reason: "unsupported shell python" },
      { step: "2", name: "unknown", reason: "unsupported action someone/unknown@v1" },
    ] });
  });
  test("partial counts as running for needs and maxJobs", () => {
    const partialJob = job("partial", "runs-on: ubuntu-latest", "steps:", "  - uses: someone/unknown@v1", "  - run: npm test");
    const needed = workflow("pull_request", partialJob, okJob("after", "needs: [partial]"));
    expect(run(needed).map((entry) => [entry.name, entry.verdict.kind])).toEqual([["partial", "partial"], ["after", "run"]]);
    const limited = workflow("pull_request", partialJob, okJob("b"));
    expect(run(limited, { maxJobs: 1 }).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([["partial", "partial"], ["b", "max-jobs"]]);
    const blocked = workflow("pull_request", okJob("services-job", "services:", "  db:", "    image: postgres"), job("partial", "needs: [services-job]", "runs-on: ubuntu-latest", "steps:", "  - uses: someone/unknown@v1", "  - run: npm test"));
    expect(run(blocked).map((entry) => [entry.name, entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind])).toEqual([["services-job", "services"], ["partial", "needed-job-not-run"]]);
    const skipped = workflow("pull_request", okJob("skipped", "if: github.event_name == 'push'"), job("partial", "needs: [skipped]", "runs-on: ubuntu-latest", "steps:", "  - uses: someone/unknown@v1", "  - run: npm test"));
    expect(run(skipped).map((entry) => [entry.name, entry.verdict.kind])).toEqual([["skipped", "github-skips"], ["partial", "github-skips"]]);
  });
});
describe("numbers in workflow job values", () => {
  test("plain numeric matrix values are numbers and include/exclude compare 1.0 with 1", () => {
    const axis = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    v: [1.0, 2]", "    exclude:", "      - v: 1", "steps:", "  - run: echo ok"));
    expect(run(axis).map((entry) => [entry.name, entry.matrix.v])).toEqual([["test (2)", 2]]);
    const included = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    v: [1]", "    include:", "      - v: 1.0", "        extra: x", "steps:", "  - run: echo ok"));
    expect(run(included).map((entry) => [entry.name, entry.matrix.v, entry.matrix.extra])).toEqual([["test (1)", 1, "x"]]);
  });

  test("numeric name, matrix suffix and runs-on use G15 text", () => {
    const named = workflow("pull_request", job("test", "name: 8.0", "runs-on: ubuntu-latest", "steps:", "  - run: echo ok"));
    expect(run(named)[0]?.name).toBe("8");
    const big = workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", "    v: [1e20]", "steps:", "  - run: echo ok"));
    expect(run(big)[0]?.name).toBe("test (1E+20)");
    const runsOn = workflow("pull_request", job("test", "runs-on: 0755", "steps:", "  - run: echo ok"));
    expect(run(runsOn)[0]?.verdict).toMatchObject({ kind: "not-run", code: "unsupported-runner", reason: "runs-on is not a supported Linux runner: 755" });
  });
});
describe("matrix rules of actions/runner MatrixBuilder.cs", () => {
  const listed = (...lines: string[]): WorkflowJobEntry[] => run(workflow("pull_request", job("test", "runs-on: ubuntu-latest", "strategy:", "  matrix:", ...lines.map((line) => `    ${line}`), "steps:", "  - run: echo ok")));

  test("exclude and include compare every leaf of an object value", () => {
    const axis = "job: [{ target: a, os: linux }, { target: b, os: linux }]";
    expect(names(listed(axis, "exclude: [{ job: { target: b } }]"))).toEqual(["test (a, linux)"]);
    expect(listed(axis, "include: [{ job: { target: a }, extra: 1 }]").map((entry) => entry.matrix.extra)).toEqual([1, undefined]);
    expect(listed(axis, "include: [{ job: { os: linux }, extra: 1 }]").map((entry) => entry.matrix.extra)).toEqual([1, 1]);
  });

  test("strings compare without letter case", () => {
    expect(names(listed("os: [ubuntu-latest, macos-latest]", "exclude: [{ os: Ubuntu-Latest }]"))).toEqual(["test (macos-latest)"]);
  });

  test("keys match in any letter case, in entries, nested values and expressions", () => {
    expect(names(listed("OS: [linux, mac]", "exclude: [{ os: linux }]"))).toEqual(["test (mac)"]);
    expect(listed("os: [linux, mac]", "include: [{ OS: linux, extra: x }]").map((entry) => entry.matrix)).toEqual([{ os: "linux", extra: "x" }, { os: "mac" }]);
    expect(names(listed("job: [{ OS: linux }, { os: mac }]", "exclude: [{ job: { os: linux } }]"))).toEqual(["test (mac)"]);
    const upper = workflow("pull_request", job("test", "name: Test ${{ matrix.OS }}", "runs-on: ${{ matrix.OS }}", "strategy: { matrix: { os: [ubuntu-latest, macos-15] } }", "steps: [{ run: echo ok }]"));
    expect(run(upper).map((entry) => entry.name)).toEqual(["Test ubuntu-latest", "Test macos-15"]);
    expect(codes(run(upper))).toEqual(["run", "macos-or-windows"]);
  });

  test("an object is not equal to an empty value", () => {
    expect(names(listed("job: [{ target: a }, ~]", "exclude: [{ job: ~ }]"))).toEqual(["test (a)"]);
  });

  const NUL_ESC = "\\u0000";
  const flatKey = "a" + String.fromCharCode(0) + "b";
  test.each([
    {
      name: "exclude flat key vs nested path",
      lines: [`job: [{ a: { b: y } }, { "a${NUL_ESC}b": y }]`, `exclude: [{ job: { "a${NUL_ESC}b": y } }]`],
      expected: [{ name: "test (y)", matrix: { job: { a: { b: "y" } } } }],
    },
    {
      name: "include flat key vs nested path",
      lines: [`job: [{ a: { b: y } }]`, `include: [{ job: { "a${NUL_ESC}b": y }, extra: x }]`],
      expected: [
        { name: "test (y)", matrix: { job: { a: { b: "y" } } } },
        { name: "test (y, x)", matrix: { job: { [flatKey]: "y" }, extra: "x" } },
      ],
    },
    {
      name: "exclude nested path vs flat key",
      lines: [`job: [{ "a${NUL_ESC}b": y }]`, `exclude: [{ job: { a: { b: y } } }]`],
      expected: [{ name: "test (y)", matrix: { job: { [flatKey]: "y" } } }],
    },
    {
      name: "NUL key vs nested empty keys",
      lines: [`job: [{ "${NUL_ESC}": y }, { "": { "": y } }]`, `exclude: [{ job: { "${NUL_ESC}": y } }]`],
      expected: [{ name: "test (y)", matrix: { job: { "": { "": "y" } } } }],
    },
  ])("NUL keys do not collide with nested paths: $name", ({ lines, expected }) => {
    expect(listed(...lines).map((entry) => ({ name: entry.name, matrix: entry.matrix }))).toEqual([...expected]);
  });

  test("the report's NUL path case excludes only the nested shape", () => {
    const yaml = [
      "name: ci",
      "on: pull_request",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        job:",
      "          - a:",
      "              b: x",
      `          - "a${NUL_ESC}b": x`,
      "        other: [1, 2]",
      "        exclude:",
      "          - job:",
      "              a:",
      "                b: x",
      "    steps:",
      "      - run: echo ok",
      "",
    ].join("\n");
    expect(run(yaml).map((entry) => entry.matrix)).toEqual([
      { job: { [flatKey]: "x" }, other: 1 },
      { job: { [flatKey]: "x" }, other: 2 },
    ]);
  });

  test("a name shows the axes, not what include adds to them, and is cut at 100 characters", () => {
    expect(names(listed("os: [a, b]", "include: [{ os: a, experimental: true }, { os: c, experimental: true }]"))).toEqual(["test (a)", "test (b)", "test (c, true)"]);
    const [long] = names(listed(`v: [${"x".repeat(120)}]`));
    expect(long).toBe(`test (${"x".repeat(91)}...`);
  });
});

describe("pathological inputs stay bounded", () => {
  test("glob backtracking completes", () => {
    const yaml = workflow("{pull_request: {paths: ['*a*a*a*a*a*a*a*a*a*a*a*ab']}}", okJob("test"));
    const result = childJson(
      `const yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], { ...options, event: { ...options.event, changedFiles: ["a".repeat(120)] } });\nconsole.log(JSON.stringify(entries.map((entry) => entry.verdict)));`,
      1,
    );
    expect(result).toEqual([]);
  });

  test("a matrix over 256 jobs returns one matrix-too-large entry without expanding", () => {
    const axes = ["a", "b", "c", "d", "e", "f", "g"].map((key) => `        ${key}: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]`).join("\n");
    const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n${axes}\n    steps:\n      - run: echo ok`);
    const result = childJson<{ matrix: unknown; verdict: unknown }[]>(
      `const yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], options);\nconsole.log(JSON.stringify(entries.map((entry) => ({ matrix: entry.matrix, verdict: entry.verdict }))));`,
      1,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ matrix: {}, verdict: { kind: "not-run", code: "matrix-too-large" } });
  });

  test("deriveFromSources finishes on a 7x10 matrix and does not choose that job", () => {
    const axes = ["a", "b", "c", "d", "e", "f", "g"].map((key) => `        ${key}: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]`).join("\n");
    const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n${axes}\n    steps:\n      - run: echo ok`, okJob("build"));
    const result = childJson<{ job: string } | null>(
      `const { deriveFromSources } = await import(${JSON.stringify(WORKFLOW_URL)});\nconst yaml = ${JSON.stringify(yaml)};\nconst derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha: options.sha, repository: options.repository });\nconsole.log(JSON.stringify(derived ? { job: derived.job } : null));`,
      2,
    );
    expect(result).toEqual({ job: "build" });
  });

  test("many include entries stay bounded and do not expand per combination", () => {
    const include = Array.from({ length: 3000 }, (_, i) => `        - { a: 1, b: 1, k: ${i} }`).join("\n");
    const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        a: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\n        b: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\n        include:\n${include}\n    steps:\n      - run: echo ok`);
    const result = childJson(
      `const yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], options);\nconsole.log(JSON.stringify({ length: entries.length, first: entries[0]?.name, k: entries[0]?.matrix.k, allRun: entries.every((entry) => entry.verdict.kind === "run") }));`,
      2,
    );
    expect(result).toEqual({ length: 100, first: "test (1, 1)", k: 2999, allRun: true });
  });

  const range = (n: number): string => `[${Array.from({ length: n }, (_, i) => i).join(", ")}]`;
  const wide = (entries: number, keys: number): string => `[${Array.from({ length: entries }, (_, i) => `{ ${Array.from({ length: keys }, (_, k) => `k${k}: ${i}_${k}`).join(", ")} }`).join(", ")}]`;
  const matrixJob = (id: string, ...lines: string[]): string => job(id, "runs-on: ubuntu-latest", "strategy:", "  matrix:", ...lines.map((line) => `    ${line}`), "steps:", "  - run: echo ok");
  /** The plan of one matrix and what it cost. */
  const plan = (...lines: string[]): { kind: string; jobs: number; work: number; size: number; code?: string; reason?: string } => {
    const parsed = asObj(asObj(asObj(parseYaml(workflow("pull_request", matrixJob("test", ...lines))))?.jobs)?.test) ?? expect.unreachable("no job");
    const budget = matrixBudget();
    const start = { ...budget };
    const result = matrixPlan(parsed, budget);
    return {
      kind: result.kind,
      jobs: result.kind === "ok" ? result.combos.length : 0,
      work: start.work - budget.work,
      size: start.size - budget.size,
      ...(result.kind === "invalid" ? { code: result.code, reason: result.reason } : {}),
    };
  };
  const parseJob = (yaml: string) => asObj(asObj(asObj(parseYaml(yaml))?.jobs)?.test) ?? expect.unreachable("no job");

  test("a matrix stops at the first combination over 256, whatever its size", () => {
    expect(plan(`a: ${range(25)}`, `b: ${range(25)}`, `c: ${range(25)}`, `d: ${range(25)}`)).toMatchObject({ kind: "too-large", work: 257 * 5 });
    expect(plan(`a: ${range(200)}`, `b: ${range(250)}`, `exclude: ${wide(30, 100)}`)).toMatchObject({ kind: "too-large", work: 257 * 3 });
    expect(plan(`a: ${range(16)}`, `b: ${range(16)}`)).toMatchObject({ kind: "ok", jobs: 256 });
    expect(plan(`a: ${range(16)}`, `b: ${range(16)}`, "include: [{ a: 99 }]")).toMatchObject({ kind: "too-large" });
  });

  test("the limit of 256 counts what exclude leaves", () => {
    expect(plan(`a: ${range(20)}`, `b: ${range(20)}`, `exclude: [${Array.from({ length: 10 }, (_, i) => `{ a: ${i} }`).join(", ")}]`)).toMatchObject({ kind: "ok", jobs: 200 });
  });

  test("exclude can bring a raw product over 256 down to 256 or fewer jobs", () => {
    const exclude = Array.from({ length: 99 }, (_, i) => `{ a: ${i} }`).join(", ");
    const result = plan(`a: ${range(100)}`, `b: ${range(100)}`, `exclude: [${exclude}]`);
    expect(result).toMatchObject({ kind: "ok", jobs: 100 });
    expect(result.size).toBeLessThan(matrixBudget().size);
  });

  test("include keys and both budget meters stop the work when spent", () => {
    const limit = matrixBudget();
    const include = plan(`a: ${range(16)}`, `b: ${range(16)}`, `include: ${wide(30, 400)}`);
    expect(include.kind).toBe("too-large");
    expect(include.size).toBeGreaterThanOrEqual(limit.size);
    const many = Array.from({ length: 8000 }, (_, k) => `k${k}: v`).join(", ");
    const excluded = plan("a: [x]", `b: ${range(256)}`, `exclude: [{ a: { ${many} } }]`);
    expect(excluded.kind).toBe("too-large");
    expect(excluded.work).toBeGreaterThanOrEqual(limit.work);
  });

  test("keys that include adds to every combination are stored by the same size rule", () => {
    const added = (keys: number): string => `include: [{ ${Array.from({ length: keys }, (_, k) => `k${k}: v`).join(", ")} }]`;
    expect(plan(`a: ${range(16)}`, `b: ${range(16)}`, added(7800))).toMatchObject({ kind: "too-large" });
    expect(plan(`a: ${range(16)}`, `b: ${range(16)}`, added(50))).toMatchObject({ kind: "ok", jobs: 256 });
  });

  test("7,800 axes with a 256-value axis stop by the size meter", () => {
    const rangeText = `[${Array.from({ length: 256 }, (_, i) => String(i)).join(", ")}]`;
    for (const value of ["0", '""']) {
      const lines = Array.from({ length: 7800 }, (_, i) => `        a${i}: [${value}]`).join("\n");
      const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n${lines}\n        z: ${rangeText}\n    steps:\n      - run: echo ok`);
      const parsed = parseJob(yaml);
      const budget = matrixBudget();
      const start = { ...budget };
      const result = matrixPlan(parsed, budget);
      expect({ value, kind: result.kind }).toEqual({ value, kind: "too-large" });
      expect(start.size - budget.size).toBeGreaterThanOrEqual(start.size);
      expect(start.work - budget.work).toBeGreaterThan(0);
    }
  });

  test("long shared keys charge size once per value without copying prefixes", () => {
    const nulls = (n: number): string => `[${Array.from({ length: n }, () => "~").join(", ")}]`;
    const big100 = "k".repeat(100_000);
    const bare = plan(`a: [{ "${big100}": ${nulls(4000)} }]`);
    expect(bare).toMatchObject({ kind: "ok", jobs: 1, work: 2 });
    expect(bare.size).toBeGreaterThan(300_000);
    const big50 = "k".repeat(50_000);
    const excluded = plan(`a: [x]`, `exclude: [{ a: { "${big50}": ${nulls(2000)} } }]`);
    expect(excluded.kind).toBe("ok");
    expect(excluded.size).toBeGreaterThan(150_000);
    expect(excluded.work).toBeGreaterThan(2000);
    const included = plan(`a: [x]`, `include: [{ a: { "${big50}": ${nulls(4000)} } }]`);
    expect(included).toMatchObject({ kind: "ok", jobs: 1 });
    expect(included.size).toBeGreaterThan(300_000);
    expect(included.work).toBeGreaterThan(4000);
  });

  test("a combination counts every axis as work, also when exclude drops it", () => {
    const axes = Array.from({ length: 2000 }, (_, i) => `k${i}: [v]`);
    const result = plan(...axes, `y: ${range(200)}`, `z: ${range(200)}`, "exclude: [{ k0: v }]");
    expect(result.kind).toBe("too-large");
    expect(result.work).toBeLessThan(2_000_000 + 2_003 + 1);
  });

  test("include can add a key named __proto__", () => {
    const parsed = parseJob(workflow("pull_request", matrixJob("test", "a: [x]", 'include: [{ a: x, "__proto__": y }]')));
    const result = matrixPlan(parsed, matrixBudget());
    expect(result.kind === "ok" ? result.combos.map((combo) => Object.entries(combo)) : null).toEqual([[["a", "x"], ["__proto__", "y"]]]);
  });

  test("an exhausted work or size budget stops before flattening", () => {
    const bigKey = "k".repeat(50_000);
    const nulls = `[${Array.from({ length: 2000 }, () => "~").join(", ")}]`;
    const parsed = parseJob(workflow("pull_request", matrixJob("test", `a: [{ "${bigKey}": ${nulls} }]`)));
    for (const start of [{ work: -1, size: -1 }, { work: 5, size: 0 }]) {
      const budget = { ...start };
      expect(matrixPlan(parsed, budget)).toEqual({ kind: "too-large" });
      expect(budget).toEqual(start);
    }
  });

  test("an unmatched include charges the full size of the combination it adds", () => {
    const extras = Array.from({ length: 50 }, (_, k) => `k${k}: v`).join(", ");
    const parsed = parseJob(workflow("pull_request", matrixJob("test", "a: [x]", `include: [{ a: 99, ${extras} }]`)));
    const budget = { work: 100, size: 1000 };
    expect(matrixPlan(parsed, budget)).toEqual({ kind: "too-large" });
    const full = plan("a: [x]", `include: [{ a: 99, ${extras} }]`);
    expect(full).toMatchObject({ kind: "ok", jobs: 2 });
    expect(full.size).toBeGreaterThan(7000);
  });

  test("a mapping with keys differing only in case cannot be expanded", () => {
    const axes = workflow("pull_request", job("test", "runs-on: ${{ matrix.os }}", "strategy:", "  matrix:", "    OS: [ubuntu-latest]", "    os: [macos-latest]", "steps:", "  - run: echo ok"));
    expect(plan("OS: [ubuntu-latest]", "os: [macos-latest]")).toMatchObject({
      kind: "invalid",
      code: "matrix-duplicate-keys",
      reason: "matrix mapping has keys that differ only in letter case",
    });
    expect(codes(run(axes))).toEqual(["matrix-duplicate-keys"]);
    expect(deriveFromSources([{ path: ".github/workflows/ci.yml", text: axes }], { sha: OPTS.sha, repository: OPTS.repository })).toBeNull();
    const nested = workflow("pull_request", matrixJob("test", "a: [{ x: 1, X: 2 }]"));
    expect(codes(run(nested))).toEqual(["matrix-duplicate-keys"]);
  });

  test("an include extra overwrites a case-differing key and keeps the first spelling", () => {
    const yaml = ["name: ci", "on: pull_request", "jobs:", "  test:", "    runs-on: ${{ matrix.extra }}", "    strategy:", "      matrix:", "        a: [x]", "        include:", "          - { a: x, extra: ubuntu-latest }", "          - { a: x, EXTRA: macos-latest }", "    steps:", "      - run: echo ok", ""].join("\n");
    const result = matrixPlan(parseJob(yaml), matrixBudget());
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.combos).toEqual([{ a: "x", extra: "macos-latest" }]);
    expect(codes(run(yaml))).toEqual(["macos-or-windows"]);
    expect(deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha: OPTS.sha, repository: OPTS.repository })).toBeNull();
  });

  test("the runner does not pick a job whose matrix the list calls too large", () => {
    const yaml = workflow("pull_request", matrixJob("test", `a: ${range(17)}`, `b: ${range(17)}`), okJob("build"));
    expect(codes(run(yaml))).toEqual(["matrix-too-large", "run"]);
    expect(deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha: OPTS.sha, repository: OPTS.repository })?.job).toBe("build");
  });

  test("all workflow files of a commit share one budget; jobs without a matrix still run", () => {
    const file = workflow("pull_request", ...Array.from({ length: 50 }, (_, i) => matrixJob(`m${i}`, `a: ${range(16)}`, `b: ${range(16)}`)), okJob("plain"));
    const entries = runSources(["a", "b", "c"].map((name) => ({ path: `.github/workflows/${name}.yml`, text: file })), { maxJobs: 1_000_000 });
    expect(entries.length).toBeGreaterThan(50 * 256);
    expect(entries.length).toBeLessThan(2 * 50 * 256);
    expect(entries.filter((entry) => entry.jobId === "plain").map((entry) => entry.verdict.kind)).toEqual(["run", "run", "run"]);
    expect(entries.find((entry) => entry.file.endsWith("a.yml") && entry.jobId === "m49")?.verdict.kind).toBe("run");
    expect(codes(entries.filter((entry) => entry.file.endsWith("c.yml") && entry.jobId === "m49"))).toEqual(["matrix-too-large"]);
  });

  test("status functions are recognized in any letter case", () => {
    const yaml = (call: string): string => workflow("pull_request", okJob("a", "if: github.event_name == 'push'"), okJob("b", "needs: a", `if: ${call}`));
    for (const call of ["always()", "ALWAYS()", "failure()", "Failure()"]) expect(codes(run(yaml(call)))).toEqual(codes(run(yaml(call.toLowerCase()))));
    expect(codes(run(yaml("ALWAYS()")))).toEqual(["github-skips", "run"]);
    expect(codes(run(yaml("Failure()")))).toEqual(["github-skips", "if-other-jobs"]);
  });

  test("long needs chains and cycles terminate without deep recursion", () => {
    const chain = workflow("pull_request", Array.from({ length: 3000 }, (_, i) => `  j${i}: {${i + 1 < 3000 ? `needs: j${i + 1}` : "if: github.event_name == 'push'"}, runs-on: ubuntu-latest, steps: [{run: x}]}`).join("\n"));
    const cycle = workflow("pull_request", Array.from({ length: 3000 }, (_, i) => `  j${i}: {needs: j${(i + 1) % 3000}, runs-on: ubuntu-latest, steps: [{run: x}]}`).join("\n"));
    const result = childJson(
      `const chain = ${JSON.stringify(chain)};\nconst cycle = ${JSON.stringify(cycle)};\nconst list = (yaml) => listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], options);\nconst summarize = (entries) => ({ length: entries.length, kinds: entries.reduce((out, entry) => { const key = entry.verdict.kind === "not-run" ? entry.verdict.code : entry.verdict.kind; out[key] = (out[key] ?? 0) + 1; return out; }, {}) });\nconsole.log(JSON.stringify({ chain: summarize(list(chain)), cycle: summarize(list(cycle)) }));`,
      2,
    );
    expect(result).toEqual({
      chain: { length: 3000, kinds: { "github-skips": 3000 } },
      cycle: { length: 3000, kinds: { "needs-cycle": 3000 } },
    });
  });

  test("a large env block resolves in linear time", () => {
    const pairs = Array.from({ length: 15000 }, (_, i) => `K${i}: v${i}`).join(", ");
    const yaml = workflow("pull_request", `  test:\n    runs-on: ubuntu-latest\n    env: { ${pairs} }\n    steps:\n      - run: echo ok`);
    const result = childJson(
      `const yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], options);\nconsole.log(JSON.stringify(entries.map((entry) => entry.verdict)));`,
      2,
    );
    expect(result).toEqual([{ kind: "not-run", code: "script-too-large", reason: "the derived job script exceeds the size limit" }]);
  });

  test("a 120 KB if condition is checked linearly", () => {
    const guard = "needs ".repeat(20000);
    const yaml = workflow("pull_request", okJob("test", `if: ${guard}`));
    const result = childJson(
      `const yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], options);\nconsole.log(JSON.stringify(entries.map((entry) => entry.verdict)));`,
      1,
    );
    expect(result).toEqual([{ kind: "not-run", code: "if-other-jobs", reason: "job if looks at other jobs' results" }]);
  });

  test("runs-on may name a matrix key that is no axis but exists on every JavaScript object", () => {
    for (const key of ["constructor", "__proto__"]) {
      const yaml = workflow("pull_request", matrixJob("test", "a: [x]").replace("runs-on: ubuntu-latest", `runs-on: \${{ matrix.${key} }}`));
      const sources = [{ path: ".github/workflows/ci.yml", text: yaml }];
      expect(() => deriveFromSources(sources, { sha: OPTS.sha, repository: OPTS.repository })).not.toThrow();
      expect(codes(run(yaml))).not.toContain("analysis-error");
    }
  });

  test("a value thrown during one job's analysis becomes a not-run entry for that job", () => {
    const yaml = workflow("pull_request", job("bad", "runs-on: ubuntu-latest", "steps:", "  - uses: ./.github/actions/boom"), okJob("good"));
    const result = childJson(
      `let looks = 0;\nconst actions = new Proxy({}, { getOwnPropertyDescriptor() { looks += 1; if (looks >= 2) throw new Error("boom"); return undefined; } });\nconst yaml = ${JSON.stringify(yaml)};\nconst entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: yaml }], { ...options, actions });\nconsole.log(JSON.stringify(entries.map((entry) => ({ job: entry.jobId, verdict: entry.verdict }))));`,
      2,
    );
    expect(result).toEqual([
      { job: "bad", verdict: { kind: "not-run", code: "analysis-error", reason: "job analysis failed: boom" } },
      { job: "good", verdict: { kind: "run" } },
    ]);
  });
});

describe("real mhc workflow data", () => {
  test("lists every job and matrix combination of mhc ci.yml with GitHub's names and verdicts", () => {
    const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures/workflows", name), "utf8");
    const entries = listWorkflowJobs([{ path: ".github/workflows/ci.yml", text: fixture("mhc-ci.yml") }], {
      sha: "4cf6c8de6aa07b7b2925dca0878e7713ae8958d6",
      repository: "jc01rho-dev/mhc",
      actions: { ".github/actions/setup": fixture("mhc-setup-action.yml") },
      event: { action: "opened", headRef: "task/port1221-core-a4-transcript", baseRef: "main", changedFiles: ["crates/maho-core/src/lib.rs"] },
      maxJobs: 20,
    });
    expect(entries).toHaveLength(22);
    expect(entries.every((entry) => entry.workflowName === "ci" && entry.file === ".github/workflows/ci.yml")).toBe(true);
    expect(entries.filter((entry) => entry.verdict.kind === "run").map((entry) => entry.name)).toEqual([
      "clippy",
      "build",
      "mit-profile",
      "repo-checks",
      "test (1)",
      "test (2)",
      "test (3)",
      "test (4)",
      "test (5)",
      "test (6)",
      "pins",
    ]);
    expect(entries.filter((entry) => entry.verdict.kind === "not-run").map((entry) => [entry.name, entry.verdict])).toEqual([
      ["deny", { kind: "not-run", code: "unsupported-action", reason: "job needs an unsupported action: unsupported action EmbarkStudios/cargo-deny-action@v2" }],
    ]);
    expect(entries.filter((entry) => entry.verdict.kind === "github-skips").map((entry) => entry.name)).toEqual([
      "macos",
      "macos-test (1)",
      "macos-test (2)",
      "windows",
      "windows-test (1)",
      "windows-test (2)",
      "windows-test (3)",
      "windows-test (4)",
      "windows-test (5)",
      "windows-test (6)",
    ]);
    expect(entries.filter((entry) => entry.jobId === "test").map((entry) => [entry.name, entry.matrix, entry.verdict.kind])).toEqual([
      ["test (1)", { shard: 1 }, "run"],
      ["test (2)", { shard: 2 }, "run"],
      ["test (3)", { shard: 3 }, "run"],
      ["test (4)", { shard: 4 }, "run"],
      ["test (5)", { shard: 5 }, "run"],
      ["test (6)", { shard: 6 }, "run"],
    ]);
    expect(codes(entries).filter((code) => code === "run")).toHaveLength(11);
    expect(names(entries)).toContain("test (1)");
  });
});

describe("server import closure", () => {
  test("the import closure of workflow-jobs.ts is the pinned list of files and builtins", () => {
    const runnerRoot = resolve(import.meta.dir, "..");
    const repoRoot = resolve(runnerRoot, "..");
    const seen = new Set<string>();
    const external = new Set<string>();
    const visit = (file: string): void => {
      const absolute = resolve(file);
      if (seen.has(absolute)) return;
      seen.add(absolute);
      const text = readFileSync(absolute, "utf8");
      const patterns = [
        /(?:^|\n)\s*import\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?["']([^"']+)["']/g,
        /(?:^|\n)\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g,
        /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
      ];
      for (const match of patterns.flatMap((pattern) => [...text.matchAll(pattern)])) {
        const specifier = match[1] as string;
        if (specifier.startsWith(".")) visit(resolve(dirname(absolute), specifier));
        else external.add(specifier);
      }
    };
    visit(join(runnerRoot, "src/workflow-jobs.ts"));
    const files = [...seen].map((file) => relative(repoRoot, file).replaceAll("\\", "/")).sort();
    expect(files).toEqual([
      "runner/src/delivery.ts",
      "runner/src/expression.ts",
      "runner/src/install-scripts.ts",
      "runner/src/local-action.ts",
      "runner/src/run-gaps.ts",
      "runner/src/run-scope.ts",
      "runner/src/shell-words.ts",
      "runner/src/test-command.ts",
      "runner/src/tree.ts",
      "runner/src/workflow-jobs.ts",
      "runner/src/workflow.ts",
      "runner/src/yaml.ts",
    ]);
    expect([...external].sort()).toEqual(["node:fs", "node:path"]);
  });
});
