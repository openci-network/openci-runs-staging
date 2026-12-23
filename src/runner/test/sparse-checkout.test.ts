import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseBatchArgs, runBatchJob, type BatchRequest } from "../src/batch-job.ts";
import { loadBatchConfig } from "../src/config.ts";
import { SPARSE_HELPER, TOOL_HELPERS } from "../src/install-scripts.ts";
import { deriveFromSources } from "../src/workflow.ts";
import { BATCH_REPO, sourceArchive } from "./helpers/batch-world.ts";
import { buildTarGz, type TarEntry } from "./helpers/tar.ts";
import { SHA } from "./helpers/harness.ts";

const FILES = ["README.md", ".gitignore", "a.png", "src/main.ts", "src/deep/x.json", "src/a.png", "test/big.txt", "public/data/a.json", "public/img/b.png", "docs/guide.md", "we ird/it's.md", "-dash/file"];
let dir: string;
let sha: string;
let env: Record<string, string>;
const run = async (cmd: string[], cwd: string, extra: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(cmd, { cwd, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
};
const must = async (...args: Parameters<typeof run>): Promise<string> => {
  const { code, out, err } = await run(...args);
  expect({ code, err }).toMatchObject({ code: 0 });
  return out.trim();
};
const list = async (root: string): Promise<string[]> => (await must(["find", ".", "-name", ".git", "-prune", "-o", "-type", "f", "-print"], root)).split("\n").sort();

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-sparse-")));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(dir, "gitconfig"), `[user]\n\tname = t\n\temail = t@example.invalid\n[protocol "file"]\n\tallow = always\n[url "file://${repo}"]\n\tinsteadOf = https://github.com/example/demo\n`);
  env = { PATH: process.env.PATH as string, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GITHUB_REPOSITORY: "example/demo" };
  await must(["git", "init", "-q"], repo);
  await must(["git", "config", "uploadpack.allowFilter", "true"], repo);
  await must(["git", "config", "uploadpack.allowAnySHA1InWant", "true"], repo);
  for (const file of FILES) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), `${file}\n`);
  }
  await must(["git", "add", "-A", "-f"], repo);
  await must(["git", "commit", "-q", "-m", "one"], repo);
  await must(["git", "commit", "-q", "--allow-empty", "-m", "two"], repo);
  sha = await must(["git", "rev-parse", "HEAD"], repo);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The checkout command the runner derives from a job, run in a /work that already has files. */
async function checkout(withLines: string[], extraSteps: string[] = [], extraEnv: Record<string, string> = {}): Promise<{ work: string; code: number; err: string }> {
  const work = mkdtempSync(join(dir, "work-"));
  for (const file of FILES) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), `${file}\n`);
  }
  const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "        with:", ...withLines.map((line) => `          ${line}`), ...extraSteps, "      - run: echo after"].join("\n");
  const script = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha, repository: "example/demo", sparse: true })?.script ?? expect.unreachable("no job");
  const start = script.search(/\{ openci_(?:sparse|checkout) /);
  const call = script.slice(start, script.indexOf("; }", start) + 3);
  const { code, err } = await run(["bash", "-c", `openci_need() { :; }; sleep() { echo "waits $1" >&2; }\n${TOOL_HELPERS}\n${SPARSE_HELPER}\n${call}`.replaceAll("/work", work)], dir, { GITHUB_SHA: sha, ...extraEnv });
  return { work, code, err };
}
/** The same steps as actions/checkout v4 (git-source-provider.ts, git-command-manager.ts). */
async function reference(cone: boolean, patterns: string[]): Promise<string[]> {
  const root = mkdtempSync(join(dir, "ref-"));
  await must(["git", "init", "-q"], root);
  await must(["git", "remote", "add", "origin", "https://github.com/example/demo"], root);
  await must(["git", "fetch", "-q", "--no-tags", "--filter=blob:none", "--depth=1", "origin", sha], root);
  if (cone) await must(["git", "sparse-checkout", "set", ...patterns], root);
  else {
    await must(["git", "config", "core.sparseCheckout", "true"], root);
    writeFileSync(join(root, ".git/info/sparse-checkout"), `\n${patterns.join("\n")}\n`);
  }
  await must(["git", "checkout", "-q", "--force", sha], root);
  return list(root);
}

describe("actions/checkout with sparse-checkout (issue #543)", () => {
  const CASES: [string, boolean, string[]][] = [
    ["negations, a wildcard and files added back", false, ["/*", "!test/**", "!public/**", "!*.png", "public/**/*.json", "src/a.png"]],
    ["one file", false, ["README.md"]],
    ["names with a space, a quote and a leading dash", false, ["we ird/it's.md", "-dash/file"]],
    ["cone mode", true, ["src", "docs"]],
    ["a nested directory in cone mode", true, ["src/deep"]],
  ];
  for (const [name, cone, patterns] of CASES) {
    test(`leaves exactly the files GitHub's checkout does: ${name}`, async () => {
      const { work, code, err } = await checkout([...(cone ? [] : ["sparse-checkout-cone-mode: false"]), "fetch-depth: 2", "sparse-checkout: |", ...patterns.map((line) => `  ${line}`)]);
      expect({ code, err }).toMatchObject({ code: 0, err: expect.stringContaining("checked out only the files of sparse-checkout") });
      const files = await list(work);
      expect(files).toEqual(await reference(cone, patterns));
      expect(files.length).toBeLessThan(FILES.length);
      expect(await must(["git", "status", "--porcelain"], work)).toBe("");
      expect(await must(["git", "rev-list", "--count", "HEAD"], work)).toBe("2");
      expect(await must(["git", "rev-parse", "HEAD"], work)).toBe(sha);
    });
  }

  test("a pattern is data: it never runs as a command", async () => {
    const { work, code } = await checkout(["sparse-checkout-cone-mode: false", "sparse-checkout: |", "  README.md", "  $(touch pwned)", "  '; touch pwned; '", "  `touch pwned`"]);
    expect(code).toBe(0);
    expect(await list(work)).toEqual(["./README.md"]);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  test("keeps all files when the runner cannot be sure: an unknown value, a second checkout, or another path", async () => {
    const all = (await list(join(dir, "repo"))).length;
    const unknown = await checkout(["sparse-checkout: ${{ vars.DIRS }}"]);
    expect({ code: unknown.code, files: (await list(unknown.work)).length }).toEqual({ code: 0, files: all });
    const mode = await checkout(["sparse-checkout: src", "sparse-checkout-cone-mode: ${{ vars.CONE }}"]);
    expect((await list(mode.work)).length).toBe(all);
    const second = await checkout(["sparse-checkout: src"], ["      - uses: actions/checkout@v4"]);
    expect((await list(second.work)).length).toBe(all);
  });

  const pick = (step: string[], more: string[] = [], actions: Record<string, string> = {}): string =>
    deriveFromSources([{ path: ".github/workflows/ci.yml", text: ["on: push", "env:", "  D: src", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...more.map((line) => `      ${line}`), ...step.map((line) => `      ${line}`), "      - run: echo after"].join("\n") }], { sha, repository: "example/demo", sparse: true, actions })?.script ?? "";
  const withSparse = (uses: string, ...more: string[]): string[] => [`- uses: ${uses}`, "  with:", "    sparse-checkout: src", ...more.map((line) => `    ${line}`)];
  const COMPOSITE = (uses: string): string => `runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;

  test("is followed only for a checkout release that has the setting", () => {
    for (const ref of ["v3", "v3.5.3", "v3.6.0", "v4", "v4.4.0", "v7", "11d5960a326750d5838078e36cf38b85af677262", "f43a0e5ff2bd294095638e18286ca9a3d1956744"]) expect({ ref, sparse: pick(withSparse(`actions/checkout@${ref}`)).includes("openci_sparse 1") }).toEqual({ ref, sparse: true });
    for (const ref of ["v1", "v2", "v2.7.0", "v3.5.2", "v3.0.0", "v3.5", "main", "some-branch", "8e5e7e5ab8b370d6c329ec480221332ada57f0ab", "0717577d45739eb3c851188b29f50ed6c0b2194e"]) expect({ ref, sparse: pick(withSparse(`actions/checkout@${ref}`)).includes("openci_sparse 1") }).toEqual({ ref, sparse: false });
  });

  test("is not followed when anything about the files is uncertain", () => {
    const X = (text: string): string => `${"$"}{{ ${text} }}`;
    const v4 = "actions/checkout@v4";
    const sure: [string, string][] = [
      ["the run's own commit and repository", pick(withSparse(v4, `ref: ${X("github.sha")}`, `repository: ${X("github.repository")}`))],
      ["setup, cache and artifact steps, and a plain local action", pick(withSparse(v4), ["- uses: actions/setup-node@v4", "- uses: actions/cache@v4", "- uses: actions/download-artifact@v4", "- uses: ./.github/actions/a"], { ".github/actions/a": COMPOSITE("actions/setup-node@v4") })],
      ["a local action whose kind is quoted", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": "runs:\n  using: 'Composite'\n  steps:\n    - run: echo hi\n      shell: bash\n" })],
      ["cone mode with spaces around it", pick(withSparse(v4, "sparse-checkout-cone-mode: ' true '"))],
    ];
    for (const [name, script] of sure) expect({ name, sparse: script.includes("openci_sparse 1 true 'src'") }).toEqual({ name, sparse: true });
    const unsure: [string, string][] = [
      ["an env value, which an earlier step may change", pick([`- uses: ${v4}`, "  with:", `    sparse-checkout: ${X("env.D")}`], ["- run: echo D=docs >> $GITHUB_ENV"])],
      ["an env value inside the list", pick([`- uses: ${v4}`, "  with:", "    sparse-checkout: |", "      src", `      ${X("env.D")}`])],
      ["an expression in another input", pick(withSparse(v4, `submodules: ${X("env.D")}`))],
      ["an input the runner does not carry out", pick(withSparse(v4, "lfs: true"))],
      ["an input in another letter case", pick(withSparse(v4, "Path: sub"))],
      ["a checkout inside a local action", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": COMPOSITE("actions/checkout@v4") })],
      ["a local action inside a local action", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": COMPOSITE("./.github/actions/b") })],
      ["a local action that is not there", pick(withSparse(v4), ["- uses: ./.github/actions/a"])],
      ["a local node action", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": "runs:\n  using: node20\n  main: index.js\n" })],
      ["a local docker action", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": "runs:\n  using: docker\n  image: Dockerfile\n" })],
      ["a local action the runner cannot read", pick(withSparse(v4), ["- uses: ./.github/actions/a"], { ".github/actions/a": "runs: &a\n  using: composite\n" })],
      ["an action the runner does not know", pick(withSparse(v4), ["- uses: some/checkout-wrapper@v1"])],
    ];
    for (const [name, script] of unsure) {
      expect(script).toContain("echo after");
      expect({ name, sparse: script.includes("openci_sparse") }).toEqual({ name, sparse: false });
    }
  });

  test("inputs are read without the spaces around them, as on GitHub, also for an ordinary checkout", () => {
    const spaced = ["submodules: ' true '", "fetch-depth: ' 0 '", "repository: ' example/demo '"];
    expect(pick(withSparse("actions/checkout@v4", ...spaced))).toContain("openci_sparse 0 true 'src' && openci_checkout true 0");
    const ordinary = pick(["- uses: actions/checkout@v4", "  with:", ...spaced.map((line) => `    ${line}`)]);
    expect(ordinary).toContain("openci_checkout true 0");
    expect(ordinary).not.toContain("openci_sparse");
  });

  test("a checkout that keeps failing fails its step, after GitHub's three tries", async () => {
    const { code, err } = await checkout(["sparse-checkout: src"], [], { GITHUB_SHA: "0".repeat(40) });
    expect(code).not.toBe(0);
    expect(err.match(/waits \d+/g)).toEqual(["waits 10", "waits 20"]);
  });
});

describe("actions/checkout of a source whose archive lacks files", () => {
  test("files that .gitattributes keeps out of the archive (export-ignore) come back, and files already there stay as they are", async () => {
    const work = mkdtempSync(join(dir, "work-"));
    const left = ["test/big.txt", "we ird/it's.md", "-dash/file"];
    for (const file of FILES.filter((file) => !left.includes(file))) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), file === "README.md" ? "changed\n" : `${file}\n`);
    }
    const { code, err } = await run(["bash", "-c", `openci_need() { :; }\n${TOOL_HELPERS}\nopenci_checkout false 1`.replaceAll("/work", work)], dir, { GITHUB_SHA: sha });
    expect({ code, err }).toEqual({ code: 0, err: "[openci] note: added 3 files that the source archive leaves out\n" });
    expect(await list(work)).toEqual(FILES.map((file) => `./${file}`).sort());
    expect(readFileSync(join(work, "test/big.txt"), "utf8")).toBe("test/big.txt\n");
    expect(await must(["git", "status", "--porcelain"], work)).toBe("M README.md");
  });

  test("a complete archive is left alone without a word", async () => {
    const { code, err } = await checkout(["fetch-depth: 1"]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
  });
});

describe("which files a job starts with (issue #543)", () => {
  const workflow = (withLines: string, run = "echo from-the-workflow"): string => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${withLines}      - run: ${run}\n`;
  const SPARSE = "        with:\n          sparse-checkout: src\n";
  /** In git's byte order, as GitHub serves it; the test file alone would choose the pinned Node template. */
  const tree = (early: Record<string, string>): Record<string, string> => ({ ...early, "package.json": "{}", "src/a.test.js": "", "z.txt": "z" });

  /** Runs a job with a stand-in for bwrap that records its arguments and the files of the source directory. */
  async function start(files: Record<string, string>, options: { maxMB?: string; pad?: number; network?: string; command?: string; links?: Record<string, string>; maxEntries?: string; job?: unknown } = {}): Promise<{ log: string; status: string; args: string; files: string[] }> {
    const box = mkdtempSync(join(dir, "job-"));
    const bwrap = join(box, "bwrap");
    writeFileSync(bwrap, `#!/bin/bash
printf '%s\\n' "$@" >'${box}/args'
while [ $# -gt 0 ]; do case "$1" in --bind|--ro-bind) [ "$3" != /work ] || (cd "$2" && find . -type f | sort) >'${box}/files'; shift 3 ;; *) shift ;; esac; done
printf '{"child-pid": %s}\\n' "$$" >&3
IFS= read -r -n 1 _ || true
printf '{"exit-code": 0}\\n' >&3
`, { mode: 0o755 });
    mkdirSync(join(box, "rootfs/bin"), { recursive: true });
    mkdirSync(join(box, "rootfs/tmp"));
    mkdirSync(join(box, "node/bin"), { recursive: true });
    writeFileSync(join(box, "rootfs/bin/bash"), "#!/bin/bash\n", { mode: 0o755 });
    writeFileSync(join(box, "node/bin/node"), "#!/bin/sh\n", { mode: 0o755 });
    // As git archive writes it: sorted by bytes, a directory as if its name ended in "/".
    const top = `demo-${SHA}`, entries: TarEntry[] = [...Object.entries(files).map(([name, data]) => ({ name: `${top}/${name}`, data })), ...Object.entries(options.links ?? {}).map(([name, linkname]) => ({ name: `${top}/${name}`, type: "2", linkname }))];
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    const archive = Buffer.concat([buildTarGz([{ name: `${top}/` }, ...entries]), Buffer.alloc(options.pad ?? 0)]);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(archive) });
    try {
      const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(box, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true", OPENCI_ROOTFS: join(box, "rootfs"), OPENCI_NODE_ROOT: join(box, "node"), OPENCI_MAX_ARCHIVE_MB: options.maxMB, OPENCI_MAX_ENTRIES: options.maxEntries, ...(options.network === "" ? {} : { OPENCI_NETWORK: "direct" }) });
      const result = await runBatchJob(cfg, { ...parseBatchArgs([BATCH_REPO, SHA, "60"], 600), command: options.command, job: options.job as BatchRequest["job"] });
      const read = (name: string): string => (existsSync(join(box, name)) ? readFileSync(join(box, name), "utf8") : "");
      return { ...result, args: read("args"), files: read("files").split("\n").filter(Boolean) };
    } finally {
      await server.stop(true);
    }
  }

  test("a sparse job runs before the pinned template, with an empty /work it fills itself", async () => {
    const { args, files } = await start(tree({ ".github/workflows/ci.yml": workflow(SPARSE) }));
    expect(args).toContain("openci_sparse 1 true 'src' && openci_checkout false 1");
    expect(args).toContain("from-the-workflow");
    expect(files).toEqual([]);
  });

  test("a source over the download limit starts when the job is sparse, and is refused otherwise", async () => {
    const big = { maxMB: "1", pad: 2 * 1024 * 1024 };
    expect((await start(tree({ ".github/workflows/ci.yml": workflow(SPARSE) }), big)).args).toContain("from-the-workflow");
    const refused = await start(tree({ ".github/workflows/ci.yml": workflow("") }), big);
    expect(refused).toMatchObject({ status: "error", args: "", log: expect.stringMatching(/repository is too large for OpenCI: .* over the 1 MB download limit/) });
  });

  // Names that git sorts otherwise than plain text does, and links that cannot be one of the early files.
  const COMMON = { ".claude-plugin/plugin.json": "{}", ".claude/settings.json": "{}", ".github-x/a": "", ".github/README.md": "" };
  const LINKS = { ".claude/skills": "../src", ".github/copilot-instructions.md": "../z.txt", "CLAUDE.md": "z.txt" };

  test("common folder names and links do not hide a sparse job", async () => {
    expect((await start(tree({ ...COMMON, ".github/workflows/ci.yml": workflow(SPARSE) }), { links: LINKS })).args).toContain("openci_sparse 1");
    // A linked workflow or .openci.yml is not there yet, so every file is fetched.
    for (const links of [{ ".github/workflows/b.yml": "../../z.txt" }, { ".openci.yml": "z.txt" }] as Record<string, string>[]) expect((await start(tree({ ".github/workflows/ci.yml": workflow(SPARSE) }), { links })).args).not.toContain("openci_sparse");
  });

  test("an ordinary source with a declared size over the limit is refused with the same words whatever is in it", async () => {
    const big = { maxMB: "1", pad: 2 * 1024 * 1024 };
    const words = (await start(tree({ ".github/workflows/ci.yml": workflow("") }), big)).log;
    expect(words).toMatch(/repository is too large for OpenCI: [\d.]+ MB compressed, over the 1 MB download limit/);
    const cases: [string, Record<string, string>, { links?: Record<string, string>; maxEntries?: string }][] = [
      ["folder names and links", { ...COMMON, ".github/workflows/ci.yml": workflow("") }, { links: LINKS }],
      ["too many early files", { ".a/1": "", ".a/2": "", ".a/3": "", ".a/4": "", ".github/workflows/ci.yml": workflow(SPARSE) }, { maxEntries: "3" }],
      ["a linked .openci.yml", { ".github/workflows/ci.yml": workflow(SPARSE) }, { links: { ".openci.yml": "z.txt" } }],
    ];
    for (const [name, early, options] of cases) expect({ name, ...(await start(tree(early), { ...big, ...options })) }).toMatchObject({ name, status: "error", args: "", log: words });
  });

  test("a worker shutdown stops the download while the runner still looks for the workflows, also for a source over the limit", async () => {
    const archive = sourceArchive({ ".github/workflows/ci.yml": workflow(SPARSE) });
    for (const declared of [undefined, String(64 * 1024 * 1024)]) {
      const shutdown = new AbortController();
      const cancelled = Promise.withResolvers<void>();
      let pulls = 0;
      // The first bytes arrive, then the worker stops and the rest never comes.
      const body = () => new ReadableStream({
        async pull(controller) {
          if (pulls++ === 0) return controller.enqueue(archive.subarray(0, 64));
          shutdown.abort();
          await cancelled.promise;
        },
        cancel: () => cancelled.resolve(),
      });
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        const stream = body();
        init.signal?.addEventListener("abort", () => cancelled.resolve());
        return new Response(stream, { headers: declared === undefined ? {} : { "content-length": declared } });
      }) as unknown as typeof fetch;
      try {
        const cfg = loadBatchConfig({ OPENCI_WORK_DIR: mkdtempSync(join(dir, "stop-")), OPENCI_ARCHIVE_BASE: "http://127.0.0.1:1", OPENCI_BWRAP: "/bin/true", OPENCI_PRLIMIT: "/bin/true", OPENCI_MAX_ARCHIVE_MB: "1", OPENCI_JOB_BUDGET_SEC: "60", OPENCI_NETWORK: "direct" });
        const result = await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600), shutdown.signal);
        expect({ declared, ...result }).toEqual({ declared, status: "error", log: expect.stringContaining("source download aborted") });
      } finally {
        globalThis.fetch = realFetch;
        cancelled.resolve();
      }
    }
  }, 20_000);

  test("everything else gets every file and the command it had before", async () => {
    const plain = await start(tree({ ".github/workflows/ci.yml": workflow("") }));
    const all = plain.files;
    expect(all).toContain("./z.txt");
    expect(plain.args).toContain("--test-reporter");
    const cases: [string, Record<string, string>, { command?: string; network?: string }, string][] = [
      ["an unknown value", { ".github/workflows/ci.yml": workflow("        with:\n          sparse-checkout: ${{ vars.X }}\n") }, {}, "--test-reporter"],
      ["a checkout with a condition", { ".github/workflows/ci.yml": workflow(`        if: ${"$"}{{ github.event_name == 'push' }}\n${SPARSE}`) }, {}, "--test-reporter"],
      ["a local action outside .github", { ".github/workflows/ci.yml": workflow(SPARSE, "echo x\n      - uses: ./tools/setup") }, {}, "--test-reporter"],
      ["the caller's command", { ".github/workflows/ci.yml": workflow(SPARSE) }, { command: "echo mine" }, "echo mine"],
      [".openci.yml", { ".github/workflows/ci.yml": workflow(SPARSE), ".openci.yml": "command: echo from-yml\n" }, {}, "echo from-yml"],
      ["no internet in the job", { ".github/workflows/ci.yml": workflow(SPARSE) }, { network: "" }, "--test-reporter"],
    ];
    for (const [name, early, options, expected] of cases) {
      const run = await start(tree(early), options);
      expect({ name, files: run.files.filter((file) => file !== "./.openci.yml") }).toEqual({ name, files: all });
      expect({ name, args: run.args }).toEqual({ name, args: expect.stringContaining(expected) });
    }
  });

  const jobRequest = (over: Record<string, unknown> = {}) => ({
    file: ".github/workflows/ci.yml",
    job: "test",
    matrix: {},
    event: { name: "push", action: "", headRef: "", baseRef: "" },
    ...over,
  });

  test("a given sparse job reads the archive only as far as the workflows, ignores .openci.yml and gets its files itself", async () => {
    const files = {
      ...tree({ ".github/workflows/ci.yml": workflow(SPARSE, "echo from-the-given-job"), ".openci.yml": "command: echo from-yml\n" }),
    };
    const run = await start(files, { job: jobRequest() });
    expect(run.status, run.log).toBe("passed");
    expect(run.args).toContain("openci_sparse 1 true 'src' && openci_checkout false 1");
    expect(run.args).toContain("from-the-given-job");
    expect(run.args).not.toContain("from-yml");
    expect(run.files).toEqual([]);
  });

  test("a given sparse job keeps its local composite action inside .github", async () => {
    const action = "runs:\n  using: composite\n  steps:\n    - run: echo local-action-ok\n      shell: bash\n";
    const twoJobs = `on: push
jobs:
  a-test:
    runs-on: ubuntu-latest
    steps:
      - run: echo other-job
  sparse:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
${SPARSE}      - uses: ./.github/actions/setup
      - run: echo after-action
`;
    const files = tree({
      ".github/workflows/ci.yml": twoJobs,
      ".github/actions/setup/action.yml": action,
    });
    const run = await start(files, { job: jobRequest({ job: "sparse" }) });
    expect(run.status, run.log).toBe("passed");
    expect(run.args).toContain("openci_sparse 1 true 'src'");
    expect(run.args).toContain("local-action-ok");
    expect(run.args).toContain("after-action");
    expect(run.args).not.toContain("other-job");
    expect(run.files).toEqual([]);
  });

  test("a given job with a local composite action outside .github keeps working from every file", async () => {
    const action = "runs:\n  using: composite\n  steps:\n    - run: echo outside-action-ok\n      shell: bash\n";
    const files = tree({
      ".github/workflows/ci.yml": workflow(SPARSE + "      - uses: ./tools/setup\n", "echo after-outside"),
      "tools/setup/action.yml": action,
    });
    const run = await start(files, { job: jobRequest() });
    expect(run.status, run.log).toBe("passed");
    expect(run.args).not.toContain("openci_sparse");
    expect(run.args).toContain("outside-action-ok");
    expect(run.args).toContain("after-outside");
    expect(run.files).toContain("./z.txt");
  });

  test("a source over the download limit starts for a given sparse job and is refused for a given ordinary job", async () => {
    const big = { maxMB: "1", pad: 2 * 1024 * 1024 };
    const sparse = await start(tree({ ".github/workflows/ci.yml": workflow(SPARSE, "echo from-sparse-given"), ".openci.yml": "command: echo from-yml\n" }), { ...big, job: jobRequest() });
    expect(sparse.status, sparse.log).toBe("passed");
    expect(sparse.args).toContain("from-sparse-given");
    const ordinary = await start(tree({ ".github/workflows/ci.yml": workflow("", "echo from-ordinary-given"), ".openci.yml": "command: echo from-yml\n" }), { ...big, job: jobRequest() });
    expect(ordinary).toMatchObject({ status: "error", args: "", log: expect.stringMatching(/repository is too large for OpenCI: .* over the 1 MB download limit/) });
  });
});
