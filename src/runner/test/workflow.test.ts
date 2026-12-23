import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rustupInstall, SHELL_HELPERS } from "../src/install-scripts.ts";
import { listTree } from "../src/tree.ts";
import { deriveFromSources, deriveWorkflowCommand, MAX_DERIVED_BYTES, type DerivedWorkflow } from "../src/workflow.ts";

const CTX = { sha: "0123456789abcdef0123456789abcdef01234567", repository: "example/demo" };
const fixture = (name: string): Promise<string> => Bun.file(join(import.meta.dir, "fixtures/workflows", name)).text();
const derive = (yaml: string, path = ".github/workflows/ci.yml"): DerivedWorkflow | null => deriveFromSources([{ path, text: yaml }], CTX);
const must = (yaml: string): DerivedWorkflow => derive(yaml) ?? expect.unreachable("expected a derived workflow");
const outcomes = (derived: DerivedWorkflow): string[] => derived.steps.map((step) => `${step.index}:${step.outcome}`);

const job = (name: string, ...rest: string[]): string => [`  ${name}:`, "    runs-on: ubuntu-latest", ...rest.map((line) => `    ${line}`), "    steps:", "      - run: echo " + name].join("\n");
const workflow = (on: string, ...jobs: string[]): string => `name: w\non: ${on}\njobs:\n${jobs.join("\n")}\n`;

async function syntaxOk(script: string): Promise<boolean> {
  const proc = Bun.spawn(["bash", "-n"], { stdin: new Blob([script]), stdout: "ignore", stderr: "ignore" });
  return (await proc.exited) === 0;
}

describe("which workflows count", () => {
  test.each([
    ["push", true],
    ["[push, pull_request]", true],
    ["{pull_request: {branches: [main]}}", true],
    ["[workflow_dispatch, schedule]", false],
    ["workflow_call", false],
  ])("on: %s", (on, expected) => {
    expect(derive(workflow(on, job("test"))) !== null).toBe(expected);
  });

  test("on as a block mapping and a workflow without jobs or with unparsable YAML", () => {
    expect(derive("on:\n  push:\n    branches: [main]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n")).not.toBeNull();
    expect(derive("on: push\n")).toBeNull();
    expect(derive("on: push\njobs: &anchor\n  a: 1\n")).toBeNull();
    expect(derive("\0\n{{{")).toBeNull();
  });

  test("an unparsable file never hides a good one", () => {
    const good = workflow("push", job("test"));
    expect(deriveFromSources([{ path: ".github/workflows/a.yml", text: "a: *b" }, { path: ".github/workflows/b.yml", text: good }], CTX)?.file).toBe(".github/workflows/b.yml");
  });
});

describe("job selection", () => {
  test("test beats ci/check beats build beats the rest, regardless of file order", () => {
    const pick = (...names: string[]): string => must(workflow("push", ...names.map((name) => job(name)))).job;
    expect(pick("lint", "build", "run-checks", "unit")).toBe("run-checks");
    expect(pick("lint", "build", "unit-tests")).toBe("unit-tests");
    expect(pick("lint", "build")).toBe("build");
    expect(pick("lint", "deploy", "docs")).toBe("lint");
    expect(must(workflow("push", job("a", "name: Run CI"), job("b"))).job).toBe("a");
  });

  describe("a job whose condition reads an earlier job", () => {
    const BACKEND = "needs.changes.outputs.backend == 'true' || needs.changes.outputs.other == 'true'";
    const steps = (...runs: string[]): string[] => ["steps:", ...runs.map((run) => `  - run: ${run}`)];
    const gated = (guard: string, id = "backend", ...runs: string[]): string => customJob(id, "needs: changes", `if: ${guard}`, ...steps(...(runs.length > 0 ? runs : ["go test ./..."])));
    const lint = customJob("lint", ...steps("eslint ."));
    const pick = (...jobs: string[]): string | undefined => derive(workflow("push", ...jobs))?.job;

    test("runs when it is the only one that tests", () => {
      for (const guard of [BACKEND, "needs.changes.outputs.should_skip != 'true'", "needs.changes.result == 'success'"]) {
        expect(pick(gated(guard))).toBe("backend");
        expect(pick(lint, gated(guard))).toBe("backend");
      }
      const gate = customJob("ci-gate", "needs: [changes, backend]", "if: always()", "steps:", "  - run: test \"${{ needs.backend.result }}\" = success");
      expect(pick(gate, gated(BACKEND))).toBe("backend");
    });

    test("is not kept out by a lint job that is named after its runner", () => {
      expect(pick(customJob("lint", '"name": "Lint: ubuntu-latest"', ...steps("eslint .")), gated(BACKEND))).toBe("backend");
    });

    test("is the first of several, whatever comes after it", () => {
      expect(pick(gated(BACKEND), gated("needs.changes.outputs.frontend == 'true'", "frontend", "npm test"), lint)).toBe("backend");
    });

    test("does not push aside a job that surely runs and tests, or may test", () => {
      expect(pick(gated(BACKEND), customJob("unit", ...steps("npm test")))).toBe("unit");
      for (const [id, run] of [["verify", "make ci"], ["all", "./scripts/verify.sh"], ["checks", "cargo build"], ["ci", "npm run everything"], ["java", "./gradlew build"]] as const) {
        expect(pick(gated(BACKEND), customJob(id, ...steps(run)))).toBe(id);
      }
    });

    test("counts only for a clear test command of this repository", () => {
      for (const run of ["npm run build -- --env test", "cargo build -p test-utils", "make release", "docker compose run app npm test"]) expect(pick(lint, gated(BACKEND, "backend", run))).toBe("lint");
      expect(pick(lint, gated(BACKEND, "external-tests"))).toBe("lint");
      expect(pick(customJob("verify", ...steps("make ci")), gated(BACKEND, "external-tests"))).toBe("verify");
      expect(pick(lint, gated(BACKEND, "backend", "hatch run test"))).toBe("backend");
    });

    test("stays out when something else decides as well, or the earlier job would have to fail", () => {
      for (const guard of ["needs.changes.outputs.backend == 'true' && github.event_name == 'schedule'", "needs.changes.outputs.backend == 'true' && inputs.full", "needs.changes.result == 'failure'"]) {
        expect(pick(lint, gated(guard))).toBe("lint");
        expect(pick(gated(guard))).toBeUndefined();
      }
    });

    test("never gets a made-up result: the log says it is not known, and steps that read it stay out", () => {
      const { script, steps: reported } = must(workflow("push", customJob("backend", "needs: changes", `if: ${BACKEND}`, "steps:",
        "  - run: go test ./...", "  - if: needs.changes.outputs.backend == 'true'", "    run: go test -tags slow ./...", "  - run: echo \"changed=${{ needs.changes.outputs.backend }}\"")));
      expect(reported.map(({ outcome }) => outcome)).toEqual(["run", "skipped", "run"]);
      expect(reported[1]!.detail).toBe("condition depends on something the runner cannot know");
      expect(script).not.toContain("changed=true");
      expect(script).toContain("GitHub runs this job only when an earlier job says so");
      expect(must(workflow("push", job("test"))).script).not.toContain("only when an earlier job says so");
    });

    test("does not make a job that publishes or deploys start to run", () => {
      const after = (id: string, ...runs: string[]): string => gated("needs.changes.result == 'success'", id, ...runs);
      for (const sending of [after("release", "npm test"), after("deploy", "npm test", "./deploy.sh"), after("finish", "npm test", "npm publish"), after("ship", "npm test", "git push origin main"), after("image", "npm test", "docker push acme/app")]) {
        expect(pick(lint, sending)).toBe("lint");
        expect(pick(sending)).toBeUndefined();
      }
    });
  });

  test("a job name counts as well as its id", () => {
    expect(must(workflow("push", job("one"), job("two", "name: Unit tests"))).job).toBe("two");
  });

  test("jobs that wait on others come after independent ones", () => {
    expect(must(workflow("push", job("test-b", "needs: [build]"), job("test-a"))).job).toBe("test-a");
  });

  const customJob = (name: string, ...lines: string[]): string => [`  ${name}:`, "    runs-on: ubuntu-latest", ...lines.map((line) => `    ${line}`)].join("\n");
  const gate = (shell: string, env: Record<string, string> = { RESULT: `\${{ needs.backend.result }}` }): string =>
    customJob("ci-gate", "needs: backend", "if: always()", ...(Object.keys(env).length > 0 ? ["env:", ...Object.entries(env).map(([key, value]) => `  ${key}: ${value}`)] : []), "steps:", "  - run: |", ...shell.split("\n").map((line) => `      ${line}`));
  const cpaGate = customJob(
    "ci-gate",
    "if: ${{ always() }}",
    "needs: [changes, backend, frontend, container]",
    "steps:",
    "  - name: Verify CI results",
    "    env:",
    "      FULL_CHECK: ${{ github.event_name == 'workflow_dispatch' || inputs.full }}",
    "      CHANGES_RESULT: ${{ needs.changes.result }}",
    "      BACKEND_RESULT: ${{ needs.backend.result }}",
    "      FRONTEND_RESULT: ${{ needs.frontend.result }}",
    "      CONTAINER_RESULT: ${{ needs.container.result }}",
    "    run: |",
    '      if [[ "$CHANGES_RESULT" != "success" ]]; then',
    "        exit 1",
    "      fi",
    '      for result in "$BACKEND_RESULT" "$FRONTEND_RESULT" "$CONTAINER_RESULT"; do',
    '        if [[ "$result" == "success" ]]; then',
    "          continue",
    "        fi",
    '        if [[ "$FULL_CHECK" != "true" && "$result" == "skipped" ]]; then',
    "          continue",
    "        fi",
    "        exit 1",
    "      done",
  );

  test.each([
    ["cpa-usage-keeper ci-gate goes after a job that can run", workflow("push", customJob("changes", "steps:", "  - uses: actions/checkout@v6"), job("backend"), job("frontend"), job("container"), cpaGate), "backend"],
    ["a gate is still picked when it is the only job that can be derived", workflow("push", customJob("build", "uses: ./.github/workflows/build.yml"), gate('if [[ "$RESULT" != "success" ]]; then\n  exit 1\nfi')), "ci-gate"],
    ["a gate action is not read as a gate", workflow("push", job("backend"), customJob("ci-gate", "needs: backend", "if: always()", "steps:", "  - uses: re-actors/alls-green@release/v1", "    with:", "      jobs: ${{ toJSON(needs) }}", "  - run: echo done")), "ci-gate"],
    ["a job that runs a script is not a gate", workflow("push", job("backend"), gate('echo "$RESULT"\npython3 ci/checks.py verify')), "ci-gate"],
    ["a job that runs one after a # in a word is not a gate", workflow("push", job("backend"), gate("echo $" + "{RESULT#x}; make test")), "ci-gate"],
    ["a job that runs one beside a background command is not a gate", workflow("push", job("backend"), gate("echo $RESULT & make test")), "ci-gate"],
    ["a gate that writes to standard error is a gate", workflow("push", job("backend"), gate('[ "$RESULT" = success ] || echo "failed" >&2 # all of them')), "backend"],
    ["a job that checks out code is not a gate", workflow("push", job("backend"), customJob("ci-gate", "needs: backend", "if: always()", "steps:", "  - uses: actions/checkout@v4", "  - run: echo \"${{ needs.backend.result }}\"")), "ci-gate"],
    ["a job with needs that does not read needs is not a gate", workflow("push", job("backend"), gate('echo "done"', {})), "ci-gate"],
  ])("%s", (_label, text, expected) => {
    expect(must(text).job).toBe(expected);
  });

  test.each([
    'CI=1 make test',
    'RESULT="$RESULT" python3 ci/check.py',
    "failed=1",
    'echo "$RESULT" <(make test)',
    "echo x > >(make test)",
    'echo "$(make test)"',
    "echo `make test`",
    'case "$RESULT" in\n  success) make test ;;\nesac',
    "echo [; make test; ] || true",
    "{ make test; }",
    "( make test )",
    'if make test; then echo ok; fi',
    '! make test',
    '[[ "$RESULT" == success ]] && make test',
    '[ "$RESULT" = success ] || make test',
    'echo"$RESULT" make test',
    'test "$RESULT" = success\nmake test',
    "echo $'\\''; make test; echo '",
    "echo <<END\nEND\nmake test",
    'echo "$' + '{RESULT:-"}"}; make test; echo "x"',
    "echo '$RESULT' | sh",
    'echo "make test" > run.sh',
    '[[ "$RESULT" == success',
    "echo x\\\n# note; make test",
    "echo ${{ '; make test' }}",
    'echo "${{ env.OTHER }}"',
    "echo '${{ matrix.os }}'",
    'echo "${{ needs.backend.result }}${{ github.head_ref }}"',
    "echo x >&2run",
    'echo x >> "$GITHUB_STEP_SUMMARY"x',
    'echo "$RESULT"\\\n# note; make test',
    'echo "\\${{ env.OTHER }}"',
    'echo "$RESULT" # ${{ env.OTHER }}',
  ])("a job is ordinary when its shell holds more than checks: %s", (shell) => {
    expect(must(workflow("push", job("backend"), gate(shell))).job).toBe("ci-gate");
  });

  test.each([
    'if [[ "$RESULT" != "success" && "$RESULT" != "skipped" ]] ||\n  [[ "$RESULT" == "" ]]; then\n  echo "::error::$RESULT" >&2 # why\n  exit 1\nfi',
    'test "$RESULT" = success -o "$RESULT" = skipped',
    "echo '${{ toJSON(needs) }}'\nif [ 'success' == '${{ needs.backend.result }}' ]; then exit 0; fi\nexit 1",
    'for result in "$RESULT" $OTHER; do\n  if [ "$result" = failure ]; then exit 1; else continue; fi\ndone\necho "| $RESULT |" >> "$GITHUB_STEP_SUMMARY"',
  ])("a gate goes after a job that can run: %s", (shell) => {
    expect(must(workflow("push", job("backend"), gate(shell))).job).toBe("backend");
  });

  test.each([
    ["an action beside run", ["  - run: echo ${{ needs.backend.result }}", "    uses: re-actors/alls-green@release/v1"], "ci-gate"],
    ["another shell", ["  - run: echo ${{ needs.backend.result }}", "    shell: sh"], "ci-gate"],
    ["needs only in a comment and a name", ["  - name: needs.backend.result", "    run: 'echo done # ${{ needs.backend.result }}'"], "ci-gate"],
    ["a file bash reads first", ["  - run: echo ${{ needs.backend.result }}", "    env:", "      BASH_ENV: hook.sh"], "ci-gate"],
    ["needs only in a comment after a semicolon", ["  - run: 'echo done;# ${{ needs.backend.result }}'"], "ci-gate"],
    ["needs only in a string", ["  - if: ${{ 'needs.x' == 'needs.x' }}", "    run: echo done"], "ci-gate"],
    ["needs in the condition", ["  - if: needs.backend.result != 'success'", "    run: exit 1", "  - run: exit 0"], "backend"],
  ])("a job that waits on others, with %s", (_label, steps, expected) => {
    expect(must(workflow("push", job("backend"), customJob("ci-gate", "needs: backend", "if: always()", "steps:", ...steps))).job).toBe(expected);
  });

  test.each([
    ["a file bash reads first", "env:\n  BASH_ENV: hook.sh\n"],
    ["another shell", "defaults:\n  run:\n    shell: sh\n"],
  ])("a workflow that sets %s has no gate", (_label, setting) => {
    expect(must(setting + workflow("push", job("backend"), gate('[[ "$RESULT" == success ]]'))).job).toBe("ci-gate");
    expect(must(workflow("push", job("backend"), gate('[[ "$RESULT" == success ]]'))).job).toBe("backend");
  });

  test("a gate still comes before a job that delivers", () => {
    expect(must(workflow("push", job("deploy"), gate('echo "$RESULT"'))).job).toBe("ci-gate");
  });

  test("a workflow file named like tests wins a tie", () => {
    const sources = [
      { path: ".github/workflows/a-lint.yml", text: workflow("push", job("test")) },
      { path: ".github/workflows/ci.yml", text: workflow("push", job("test")) },
    ];
    expect(deriveFromSources(sources, CTX)?.file).toBe(".github/workflows/ci.yml");
  });

  const pickFrom = (files: Record<string, string>): string | undefined => {
    const derived = deriveFromSources(Object.entries(files).map(([name, text]) => ({ path: `.github/workflows/${name}`, text })), CTX);
    return derived ? `${derived.file.split("/").pop()}/${derived.job}` : undefined;
  };

  test("CLIProxyAPIPlus: the pull request build is chosen over publish-checksums of the tag release", () => {
    const files = {
      "pr-test-build.yml": workflow("pull_request", job("build")),
      "release.yaml": workflow("{push: {tags: ['*']}}", job("prepare-release"), job("build-hosted", "needs: prepare-release"), job("publish-checksums", "if: always()", "needs: [build-hosted]")),
    };
    expect(pickFrom(files)).toBe("pr-test-build.yml/build");
  });

  const pick = (...names: string[]): string => must(workflow("push", ...names.map((name) => job(name)))).job;

  test.each(["deploy", "publish-npm", "release", "publish-build", "deploy-ci", "check-and-release", "publish-checksums", "deploy-latest", "deploy-testpypi", "testflight"])("%s is chosen only when there is no other job", (name) => {
    expect(pick(name)).toBe(name);
    expect(pick(name, "docs")).toBe("docs");
  });

  test.each(["test-release", "release-test", "test-deploy", "deploy-and-test", "deployment-tests", "testsuite", "testLinux", "latestTests"])("%s is a test job", (name) => {
    expect(pick("check", name)).toBe(name);
  });

  test("among delivery jobs the kind in the name decides, and latest is not a test", () => {
    expect(pick("publish-client", "build_and_publish")).toBe("build_and_publish");
    expect(pick("build_and_publish", "check-and-deploy")).toBe("check-and-deploy");
    expect(pickFrom({ "a-latest.yml": workflow("push", job("deploy-latest")), "b.yml": workflow("push", job("build-and-deploy")) })).toBe("b.yml/build-and-deploy");
    expect(pickFrom({ "a.yml": workflow("push", job("publish")), "b-latest.yml": workflow("push", job("deploy-latest")) })).toBe("a.yml/publish");
  });

  test("check-release and build-release hand nothing out", () => {
    expect(pick("build", "check-release")).toBe("check-release");
    expect(pick("docs", "build-release")).toBe("build-release");
  });

  test("a job with only latest in its name, or one that reports passed tests, comes after a test job", () => {
    expect(pick("update-latest", "tests-passed", "Tested-merge", "unit-tests")).toBe("unit-tests");
    expect(pick("lint", "tests-passed", "lint-latest")).toBe("lint-latest");
  });

  const single = (runsOn: string, ...extra: string[]): string => `on: push\njobs:\n  test:\n    runs-on: ${runsOn}\n${extra.map((line) => `    ${line}`).join("\n")}\n    steps:\n      - run: echo t\n`;

  test.each([
    ["macos", single("macos-latest")],
    ["windows in a list", single("[self-hosted, windows]")],
    ["services", single("ubuntu-latest", "services:", "  db:", "    image: postgres")],
    ["a container", single("ubuntu-latest", "container: node:20")],
    ["secrets in if", single("ubuntu-latest", "if: ${{ secrets.TOKEN != '' }}")],
    ["a reusable workflow", "on: push\njobs:\n  test:\n    uses: ./.github/workflows/other.yml\n"],
    ["an if that is false", single("ubuntu-latest", "if: github.event_name == 'release'")],
    ["only macOS and Windows in a matrix expression", single("${{ matrix.os }}", "strategy:", "  matrix:", "    os: [macos-14, windows-2022]")],
    ["only macOS and Windows in a bracket matrix expression", single("${{ matrix['os'] }}", "strategy:", "  matrix:", "    os: [macos-14, windows-2022]")],
    ["only macOS and Windows in a double-quoted bracket matrix expression", single('${{ matrix["os"] }}', "strategy:", "  matrix:", "    os: [macos-14, windows-2022]")],
    ["self-hosted with only macOS and Windows in a matrix expression", single('[self-hosted, "${{ matrix.os }}"]', "strategy:", "  matrix:", "    os: [macos-14, windows-2022]")],
    ["self-hosted with only macOS and Windows in a bracket matrix expression", single("[self-hosted, \"${{ matrix['os'] }}\"]", "strategy:", "  matrix:", "    os: [macos-14, windows-2022]")],
    ["an include-only matrix with only Windows", single("${{ matrix.os }}", "strategy:", "  matrix:", "    include:", "      - os: windows-latest")],
    ["an include-only matrix with only macOS", single("${{ matrix.os }}", "strategy:", "  matrix:", "    include:", "      - os: macos-14")],
    ["an unknown runner label", single("gpu-box")],
  ])("a job with %s is not chosen", (_label, text) => {
    expect(derive(text)).toBeNull();
  });

  test("a job whose if depends on the unknown git ref is not chosen", () => {
    expect(derive(single("ubuntu-latest", "if: startsWith(github.ref, 'refs/tags/')"))).toBeNull();
    expect(derive(single("ubuntu-latest", "if: github.ref == 'refs/heads/main'"))).toBeNull();
  });

  test("linux shapes: self-hosted, a list, a matrix expression and a ternary-ish expression are accepted", () => {
    for (const runsOn of ["self-hosted", "[self-hosted, linux, x64]", "ubuntu-24.04-arm", "${{ matrix.os }}", "${{ matrix['os'] }}", '[self-hosted, "${{ matrix.os }}"]', "[self-hosted, \"${{ matrix['os'] }}\"]", "${{ github.repository == 'a/b' && 'ubuntu-latest' || 'macos-latest' }}", "${{ fromJSON('[\"x\"]') }}"]) {
      const text = `on: push\njobs:\n  test:\n    runs-on: ${runsOn}\n    strategy:\n      matrix:\n        os: [macos-latest, ubuntu-22.04]\n    steps:\n      - run: echo t\n`;
      expect(derive(text)?.job).toBe("test");
    }
    const includeOnly = "on: push\njobs:\n  test:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n    steps:\n      - run: echo t\n";
    expect(derive(includeOnly)?.job).toBe("test");
  });

  test("a job with no run step is not chosen, the next one is", () => {
    const text = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n";
    expect(derive(text)?.job).toBe("build");
  });
});

describe("steps", () => {
  const steps = (...body: string[]): string => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n${body.map((line) => `      ${line}`).join("\n")}\n`;

  test("run steps become bash steps announced in the log, in order, with a header naming the source", () => {
    const derived = must(steps("- name: first", "  run: echo one", "- run: |", "    echo two", "    echo three"));
    expect(derived.script).toStartWith("# openci: derived from .github/workflows/ci.yml, job test (test)\n");
    expect(derived.script.indexOf("[openci] step 1: first")).toBeLessThan(derived.script.indexOf("echo one"));
    expect(derived.script.indexOf("echo one")).toBeLessThan(derived.script.indexOf("[openci] step 2: echo two"));
    expect(derived.steps).toEqual([
      { index: 1, name: "first", outcome: "run", detail: "bash" },
      { index: 2, name: "echo two", outcome: "run", detail: "bash" },
    ]);
    expect(derived.script).toContain("bash -e -c \"$step\" bash || openci_fail 1 $?");
  });

  test("working-directory stays inside the workspace", () => {
    const derived = must(steps("- run: echo sub", "  working-directory: sub", "- run: echo absolute", "  working-directory: /work/pkg", "- run: echo escape", "  working-directory: ../../../../etc"));
    expect(derived.steps.map((step) => step.outcome)).toEqual(["run", "run", "skipped"]);
    expect(derived.steps[2]?.detail).toBe("working-directory is outside the workspace");
    expect(derived.script).toContain("cd '/work/sub'");
    expect(derived.script).toContain("cd '/work/pkg'");
    expect(derived.script).not.toContain("cd '/etc'");
  });

  test("shell bash adds pipefail, shell sh uses sh, other shells skip the step", () => {
    const derived = must(steps("- run: echo a", "  shell: bash", "- run: echo b", "  shell: sh", "- run: echo c", "  shell: pwsh", "- run: echo d", "  shell: python {0}", "- run: echo e"));
    expect(outcomes(derived)).toEqual(["1:run", "2:run", "3:skipped", "4:skipped", "5:run"]);
    expect(derived.script).toContain("bash --noprofile --norc -eo pipefail -c");
    expect(derived.script).toContain('sh -e -c "$step" sh');
    expect(derived.steps[2]?.detail).toBe("unsupported shell pwsh");
  });

  test("shell expressions are interpolated before validation", () => {
    const matrix = (shell: string, ...runSteps: string[]): string =>
      `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        shell: [${shell}]\n    steps:\n${runSteps.map((line) => `      ${line}`).join("\n")}\n`;
    const bash = must(matrix("bash", "- run: echo hi", "  shell: ${{ matrix.shell }}"));
    expect(bash.steps).toEqual([{ index: 1, name: "echo hi", outcome: "run", detail: "bash" }]);
    expect(bash.script).toContain('bash --noprofile --norc -eo pipefail -c "$step" bash');
    const sh = must(matrix("sh", "- run: echo hi", "  shell: ${{ matrix.shell }}"));
    expect(sh.steps).toEqual([{ index: 1, name: "echo hi", outcome: "run", detail: "sh" }]);
    expect(sh.script).toContain('sh -e -c "$step" sh');
    const unsupported = must(matrix("pwsh", "- run: echo hi", "  shell: ${{ matrix.shell }}", "- run: echo ok"));
    expect(outcomes(unsupported)).toEqual(["1:skipped", "2:run"]);
    expect(unsupported.steps[0]?.detail).toBe("unsupported shell pwsh");
  });

  test("working-directory, step env, job env and workflow env are respected, with defaults.run as the fallback", () => {
    const text = [
      "on: push",
      "env:",
      "  WF: workflow-${{ github.sha }}",
      "defaults:",
      "  run:",
      "    working-directory: sub",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    env:",
      "      JOB: ${{ env.WF }}!",
      "    defaults:",
      "      run:",
      "        shell: bash",
      "    steps:",
      "      - run: echo a",
      "      - run: echo b",
      "        working-directory: /work/abs/dir",
      "        env:",
      "          STEP: it's ${{ env.JOB }}",
    ].join("\n");
    const derived = must(text);
    expect(derived.script).toContain(`export WF='workflow-${CTX.sha}'`);
    expect(derived.script).toContain(`export JOB='workflow-${CTX.sha}!'`);
    expect(derived.script).toContain("cd '/work/sub'");
    expect(derived.script).toContain("cd '/work/abs/dir'");
    expect(derived.script).toContain(`export STEP='it'\\''s workflow-${CTX.sha}!'`);
  });

  test("step env joins the env context of that step's expressions without changing workflow/job precedence", () => {
    const text = [
      "on: push",
      "env:",
      "  WF: workflow",
      "  OVERRIDE: wf",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    env:",
      "      JOB: ${{ env.WF }}!",
      "      OVERRIDE: job",
      "    steps:",
      "      - name: ${{ env.STEP }} in ${{ env.SUB }}",
      '        run: echo "value=${{ env.STEP }} dir=${{ env.SUB }} job=${{ env.JOB }} override=${{ env.OVERRIDE }}"',
      "        working-directory: ${{ env.SUB }}",
      "        env:",
      "          STEP: hello",
      "          SUB: pkg",
      "          OVERRIDE: step",
      "      - uses: actions/checkout@v4",
      "        env:",
      "          REPO: example/demo",
      "        with:",
      "          repository: ${{ env.REPO }}",
      "      - run: echo after=${{ env.OVERRIDE }} ${{ env.STEP }}",
      "      - id: soft",
      "        run: exit 1",
      "        continue-on-error: ${{ env.SOFT == 'true' }}",
      "        env:",
      "          SOFT: true",
      "      - run: echo after-soft",
      "        if: ${{ steps.soft.outcome == 'success' }}",
    ].join("\n");
    const derived = must(text);
    expect(derived.steps[0]?.name).toBe("hello in pkg");
    expect(derived.script).toContain("export JOB='workflow!'");
    expect(derived.script).toContain("export OVERRIDE='job'");
    expect(derived.script).toContain("cd '/work/pkg'");
    expect(derived.script).toContain('echo "value=hello dir=pkg job=workflow! override=step"');
    expect(derived.steps[1]).toEqual({ index: 2, name: "actions/checkout@v4", outcome: "mapped", detail: "source is already at /work" });
    expect(derived.script).toContain("echo after=job ");
    expect(derived.script).toContain('echo "[openci] step 4 failed (exit $?) - continue-on-error"');
    expect(derived.steps[4]).toEqual({ index: 5, name: "echo after-soft", outcome: "run", detail: "bash" });
  });

  test("step conditions: always/success/matrix and os checks run, unknown or false ones skip", () => {
    const derived = must(
      steps(
        "- run: echo a",
        "- run: echo b",
        "  if: always()",
        "- run: echo c",
        "  if: ${{ success() && runner.os == 'Linux' }}",
        "- run: echo d",
        "  if: runner.os == 'Windows'",
        "- run: echo e",
        "  if: failure()",
        "- run: echo f",
        "  if: github.ref == 'refs/heads/main'",
        "- run: echo g",
        "  if: ${{ !cancelled() }}",
        "- run: echo h",
        "  if: secrets.TOKEN",
      ),
    );
    expect(outcomes(derived)).toEqual(["1:run", "2:run", "3:run", "4:skipped", "5:skipped", "6:skipped", "7:run", "8:skipped"]);
    expect(derived.steps[3]?.detail).toBe("condition is false");
    expect(derived.steps[5]?.detail).toBe("condition depends on something the runner cannot know");
  });

  test("step conditions accept GitHub hex, octal and exponent number literals", () => {
    const derived = must(
      steps(
        "- run: echo hex",
        "  if: ${{ 0xff == 255 }}",
        "- run: echo octal",
        "  if: ${{ 0o17 == 15 }}",
        "- run: echo exp",
        "  if: ${{ 1e3 == 1000 }}",
        "- run: echo bad",
        "  if: ${{ 1e == 1000 }}",
      ),
    );
    expect(outcomes(derived)).toEqual(["1:run", "2:run", "3:run", "4:skipped"]);
    expect(derived.steps[3]?.detail).toBe("condition depends on something the runner cannot know");
  });

  test("a step that depends on an earlier step's success runs, one that depends on a skipped step does not", () => {
    const derived = must(steps("- id: build", "  run: make", "- run: make test", "  if: ${{ steps.build.outcome == 'success' }}", "- id: gone", "  run: echo x", "  if: runner.os == 'Windows'", "- run: echo y", "  if: steps.gone.outcome == 'success'", "- run: echo z", "  if: steps.other.outputs.v == 'x'"));
    expect(outcomes(derived)).toEqual(["1:run", "2:run", "3:skipped", "4:skipped", "5:skipped"]);
  });

  test("continue-on-error lets a failing step go on", () => {
    expect(must(steps("- run: exit 1", "  continue-on-error: true")).script).toContain('echo "[openci] step 1 failed (exit $?) - continue-on-error"');
  });

  test("continue-on-error expressions are evaluated like if:, with literal true/false unchanged", () => {
    const exprTrue = must(steps("- run: exit 1", "  continue-on-error: ${{ true }}", "- run: echo next"));
    expect(exprTrue.script).toContain('echo "[openci] step 1 failed (exit $?) - continue-on-error"');
    expect(exprTrue.script).toContain('bash -e -c "$step" bash || openci_fail 2 $?');
    const exprFalse = must(steps("- run: exit 1", "  continue-on-error: ${{ false }}"));
    expect(exprFalse.script).toContain('bash -e -c "$step" bash || openci_fail 1 $?');
    const literalFalse = must(steps("- run: exit 1", "  continue-on-error: false"));
    expect(literalFalse.script).toContain('bash -e -c "$step" bash || openci_fail 1 $?');
    const matrix = must(
      [
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix:",
        "        experimental: [true, false]",
        "    steps:",
        "      - run: exit 1",
        "        continue-on-error: ${{ matrix.experimental }}",
        "      - run: exit 1",
        "        continue-on-error: ${{ !matrix.experimental }}",
        "      - run: exit 1",
        "        continue-on-error: ${{ steps.missing.outcome == 'failure' }}",
      ].join("\n"),
    );
    expect(matrix.script).toContain('echo "[openci] step 1 failed (exit $?) - continue-on-error"');
    expect(matrix.script).toContain('bash -e -c "$step" bash || openci_fail 2 $?');
    expect(matrix.script).toContain('bash -e -c "$step" bash || openci_fail 3 $?');
  });

  test("a step id with a continuing step is decided at runtime", () => {
    const derived = must(steps("- id: maybe", "  run: exit 1", "  continue-on-error: ${{ true }}", "- run: echo next", "  if: ${{ steps.maybe.outcome == 'success' }}"));
    expect(outcomes(derived)).toEqual(["1:run", "2:run"]);
    expect(derived.script).toContain("OPENCI_STEP_OUTCOME[1]=failure");
    expect(derived.script).toContain("OPENCI_STEP_CONCLUSION[1]=success");
    expect(derived.script).toContain("if openci_truthy");
  });

  test("the heredoc delimiter never collides with the step's own text", () => {
    const derived = must(steps("- run: |", "    cat <<'OPENCI_STEP_1'", "    x", "    OPENCI_STEP_1"));
    expect(derived.script).toContain("<<'OPENCI_STEP_1_X'");
  });

  test("the derived script is valid bash", async () => {
    const derived = must(steps("- uses: actions/checkout@v4", "- uses: actions/setup-go@v5", "  with:", "    go-version: '1.22'", "- run: echo it's \"quoted\" $HOME", "- uses: dtolnay/rust-toolchain@stable"));
    expect(await syntaxOk(derived.script)).toBe(true);
  });

  test("a script over 64 KB is dropped, and the next job is tried", () => {
    const big = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${"x".repeat(MAX_DERIVED_BYTES)}"\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo small\n`;
    expect(derive(big)?.job).toBe("build");
    expect(derive(big.replace("echo small", `echo "${"y".repeat(MAX_DERIVED_BYTES)}"`))).toBeNull();
  });
});

describe("expressions in steps", () => {
  test("matrix values use the first value and the first non-macOS/Windows one for an os axis; unknown expressions are empty", () => {
    const text = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ${{ matrix.os }}",
      "    strategy:",
      "      matrix:",
      "        os: [macos-latest, ubuntu-24.04]",
      "        node: [18, 20]",
      "        include:",
      "          - extra: first-include",
      "          - extra: second-include",
      "    steps:",
      "      - run: echo '${{ matrix.os }} ${{ matrix.node }} ${{ matrix.extra }} ${{ runner.os }} ${{ github.workspace }} ${{ github.sha }} [${{ github.ref }}] [${{ steps.x.outputs.y }}] [${{ inputs.z }}] [${{ vars.v }}]'",
    ].join("\n");
    const derived = must(text);
    expect(derived.script).toContain(`echo 'ubuntu-24.04 18 second-include Linux /work ${CTX.sha} [] [] [] []'`);
    expect(derived.script).toContain("# matrix: os=ubuntu-24.04, node=18, extra=second-include");
  });

  test("a later include overwrites a value added by an earlier include, while original values stay", () => {
    const text = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        os: [ubuntu-latest]",
      "        include:",
      "          - node: 18",
      "          - node: 20",
      "    steps:",
      "      - run: echo node=${{ matrix.node }}",
      "        if: matrix.node == 20",
      "      - run: echo always",
    ].join("\n");
    const derived = must(text);
    expect(derived.script).toContain("# matrix: os=ubuntu-latest, node=20");
    expect(outcomes(derived)).toEqual(["1:run", "2:run"]);
    expect(derived.script).toContain("echo node=20");
  });

  test("an include-only matrix takes its first entry", () => {
    const text = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        include:\n          - go: '1.21'\n            tag: a\n          - go: '1.22'\n    steps:\n      - run: echo ${{ matrix.go }}-${{ matrix.tag }}\n";
    expect(must(text).script).toContain("echo 1.21-a");
  });

  test("matrix exclude removes matching combinations; an empty axis leaves no job", () => {
    const matrix = (axis: string, extra: string[] = []): string =>
      ["on: push", "jobs:", "  test:", "    runs-on: ${{ matrix.os }}", "    strategy:", "      matrix:", axis, ...extra.map((line) => `        ${line}`), "    steps:", "      - run: echo t", ""].join("\n");
    expect(derive(matrix("        os: [macos-latest, ubuntu-latest]", ["exclude:", "  - os: ubuntu-latest"]))).toBeNull();
    expect(derive(matrix("        os: []"))).toBeNull();
    expect(must(matrix("        os: [macos-latest, ubuntu-24.04]", ["exclude:", "  - os: macos-latest"])).script).toContain("# matrix: os=ubuntu-24.04");
    expect(must(matrix("        os: [macos-latest, ubuntu-24.04, ubuntu-latest]", ["exclude:", "  - os: ubuntu-24.04"])).script).toContain("# matrix: os=ubuntu-latest");
  });

  test("picked matrix values belong to one remaining combination, never an excluded one", () => {
    const text = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        os: [windows-latest, ubuntu-latest]",
      "        node: [18, 20]",
      "        exclude:",
      "          - os: ubuntu-latest",
      "            node: 18",
      "    steps:",
      "      - run: echo test",
      "      - run: exit 1",
      "        if: matrix.os == 'ubuntu-latest' && matrix.node == 18",
    ].join("\n");
    const derived = must(text);
    expect(derived.script).toContain("# matrix: os=ubuntu-latest, node=20");
    expect(outcomes(derived)).toEqual(["1:run", "2:skipped"]);
  });

  test("an include entry that matches no combination adds its own combination", () => {
    const text = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ${{ matrix.os }}",
      "    strategy:",
      "      matrix:",
      "        os: [macos-latest]",
      "        include:",
      "          - os: ubuntu-latest",
      "    steps:",
      "      - run: echo ${{ matrix.os }}",
    ].join("\n");
    const derived = must(text);
    expect(derived.script).toContain("# matrix: os=ubuntu-latest");
    expect(derived.script).toContain("echo ubuntu-latest");
  });
});

describe("numbers in workflow values", () => {
  test("a numeric matrix value reaches expressions as a number", () => {
    const text = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        v: [2]",
      "    steps:",
      "      - run: echo less",
      "        if: matrix.v < '10'",
      "      - run: echo numeric",
      "        if: matrix.v == '02'",
    ].join("\n");
    expect(must(text).steps.map((step) => step.outcome)).toEqual(["run", "run"]);
  });

  test("name, env, with and local action input defaults use G15 text; quoted and block text stay as written", () => {
    const action = [
      "inputs:",
      "  v:",
      "    default: 3.10",
      "runs:",
      "  using: composite",
      "  steps:",
      "    - shell: bash",
      "      run: echo default=${{ inputs.v }}",
    ].join("\n");
    const text = [
      "on: push",
      "env:",
      "  V: 3.10",
      '  Q: "3.10"',
      "  B: 1e20",
      "jobs:",
      "  test:",
      "    name: 8.0",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "        with:",
      "          fetch-depth: 2.0",
      "      - uses: ./.github/actions/setup",
      "      - uses: ./.github/actions/setup",
      "        with:",
      "          v: 8.0",
      "      - run: |",
      "          echo 3.10",
    ].join("\n");
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text }], { ...CTX, actions: { ".github/actions/setup": action } }) ?? expect.unreachable("expected a derived workflow");
    expect(derived.script).toContain("export V='3.1'");
    expect(derived.script).toContain("export Q='3.10'");
    expect(derived.script).toContain("export B='1E+20'");
    expect(derived.script).toContain("openci_checkout false 2");
    expect(derived.script).toContain("echo default=3.1");
    expect(derived.script).toContain("echo default=8");
    expect(derived.script).toContain("echo 3.10");
    expect(derived.script).toContain("job test (8)");
  });
});
describe("secrets are never injected", () => {
  const text = [
    "on: push",
    "env:",
    "  PUBLIC: ok",
    "  TOP_SECRET: ${{ secrets.TOP }}",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    env:",
    "      JOB_SECRET: ${{ secrets.JOB }}",
    "      WITH_TOKEN: ${{ github.token }}",
    "    steps:",
    "      - run: echo no-secret-here",
    "      - run: echo ${{ secrets.X }}",
    "      - run: echo env",
    "        env:",
    "          K: ${{ secrets.K }}",
    "      - uses: actions/checkout@v4",
    "        with:",
    "          token: ${{ secrets.PAT }}",
    "      - run: echo guarded",
    "        if: ${{ secrets.X != '' }}",
    "      - run: echo toJson ${{ toJSON(secrets) }}",
    "      - run: echo last",
  ].join("\n");

  test("steps whose run, uses, with or if mentions secrets are skipped whole; secret env values are left out and the step still runs", () => {
    const derived = must(text);
    expect(outcomes(derived)).toEqual(["1:run", "2:skipped", "3:run", "4:skipped", "5:skipped", "6:skipped", "7:run"]);
    expect(derived.steps.filter((step) => step.outcome === "skipped").every((step) => step.detail === "references secrets")).toBe(true);
    expect(derived.script).not.toMatch(/secrets\.|toJSON|TOP_SECRET'|JOB_SECRET=|WITH_TOKEN=|export K=| K=/);
    expect(derived.script).toContain("export PUBLIC='ok'");
    expect(derived.script).toContain("# env TOP_SECRET left out: it references secrets");
    expect(derived.script).toContain("# env JOB_SECRET left out: it references secrets");
    expect(derived.script).toContain("# env K left out: it references secrets");
  });

  test("a quoted 'secrets' matrix value runs, while real secrets references still skip", () => {
    const derived = must([
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        suite: [secrets, config]",
      "    steps:",
      "      - run: echo setup",
      "      - run: echo test-secrets",
      "        if: ${{ matrix.suite == 'secrets' }}",
      "      - run: echo bracket",
      "        if: ${{ secrets['X'] != '' }}",
      "      - run: echo tojson",
      "        if: ${{ toJSON(secrets) != '' }}",
      "      - run: echo mixed",
      "        if: ${{ matrix.suite == 'secrets' && secrets.X != '' }}",
      "      - run: echo token",
      "        if: ${{ matrix.suite == 'secrets' || github.token != '' }}",
    ].join("\n"));
    expect(outcomes(derived)).toEqual(["1:run", "2:run", "3:skipped", "4:skipped", "5:skipped", "6:skipped"]);
    expect(derived.script).toContain("echo test-secrets");
    expect(derived.script).not.toContain("secrets['X']");
  });

  const steps = (...body: string[]): string => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n${body.map((line) => `      ${line}`).join("\n")}\n`;

  test("a secret only in a step's env is left out like job env and the step still runs", () => {
    const probe = steps(
      "- uses: actions/checkout@v4",
      "- name: npm test",
      "  run: npm test",
      "  env:",
      "    CODECOV_TOKEN: ${{ secrets.CODECOV_TOKEN }}",
      "- run: echo after",
    );
    const derived = must(probe);
    expect(outcomes(derived)).toEqual(["1:mapped", "2:run", "3:run"]);
    expect(derived.script).toContain("npm test");
    expect(derived.script).not.toMatch(/secrets\.|CODECOV_TOKEN=/);
    expect(derived.script).toContain("# env CODECOV_TOKEN left out: it references secrets");
    expect(derived.script).toContain("unset CODECOV_TOKEN");
    const logged = derived.script.split("\n").filter((line) => /^\s*(echo|printf|openci_note)\b/.test(line)).join("\n");
    expect(logged).not.toContain("CODECOV_TOKEN");
    expect(logged).not.toContain("secrets.");
  });

  test("a secret env value is empty in the step's expressions, unset in its shell and never exported", () => {
    const derived = must(
      steps(
        "- run: echo \"expr=[${{ env.TOKEN }}] shell=[$TOKEN]\"",
        "  env:",
        "    TOKEN: ${{ secrets.TOKEN }}",
        "    PLAIN: ok-${{ github.sha }}",
      ),
    );
    expect(outcomes(derived)).toEqual(["1:run"]);
    expect(derived.script).toContain('echo "expr=[] shell=[$TOKEN]"');
    expect(derived.script).toContain(`export PLAIN='ok-${CTX.sha}'`);
    expect(derived.script).not.toContain("TOKEN=");
    expect(derived.script).toContain("unset TOKEN");
    expect(derived.script).toContain("# env TOKEN left out: it references secrets");
  });

  test("a secret env variable shadows an outer job or workflow value in the step and does not leak into the log", () => {
    const yaml = [
      "on: push",
      "env:",
      "  WF_SHARED: workflow-default",
      "  WF_SECRET: ${{ secrets.WF_SECRET }}",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    env:",
      "      WF_SHARED: ${{ secrets.WF_SHARED }}",
      "      TOKEN: public-default",
      "    steps:",
      "      - name: shadow check",
      "        run: echo \"RESULT=[${{ env.TOKEN }}][$TOKEN]\"",
      "        env:",
      "          TOKEN: ${{ secrets.TOKEN }}",
      "          CODECOV_TOKEN: ${{ secrets.CODECOV_TOKEN }}",
      "      - name: outer check",
      "        run: echo \"OUTER=[${{ env.TOKEN }}][$TOKEN]\"",
    ].join("\n");
    const derived = must(yaml);
    expect(outcomes(derived)).toEqual(["1:run", "2:run"]);
    expect(derived.script).not.toContain("export WF_SHARED=");
    expect(derived.script).toContain('echo "RESULT=[][$TOKEN]"');
    expect(derived.script).toContain("unset TOKEN");
    expect(derived.script).toContain("unset CODECOV_TOKEN");
    expect(derived.script).toContain('echo "OUTER=[public-default][$TOKEN]"');
    const dir = mkdtempSync(join(tmpdir(), "openci-secret-"));
    try {
      const script = derived.script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const file = join(dir, "derived.sh");
      writeFileSync(file, script);
      const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const stdout = proc.stdout.toString();
      expect(stdout).toContain("RESULT=[][]");
      expect(stdout).toContain("OUTER=[public-default][public-default]");
      const shadowOutput = stdout.split("\n").filter((line) => line.startsWith("RESULT=") || line.startsWith("[openci] step 1"));
      expect(shadowOutput.join("\n")).not.toMatch(/TOKEN|public-default|workflow-default|secrets\./);
      expect(stdout).not.toContain("CODECOV_TOKEN");
      expect(stdout).not.toContain("WF_SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a job left with no executed run step because of secrets is not derived, so it is not reported passed", () => {
    expect(derive(steps("- uses: actions/checkout@v4", "- run: npm test ${{ secrets.TOKEN }}"))).toBeNull();
    expect(derive(steps("- uses: actions/checkout@v4", "- run: npm test", "  if: ${{ secrets.TOKEN != '' }}"))).toBeNull();
    expect(
      derive(
        steps(
          "- uses: actions/setup-node@v4",
          "  with:",
          "    token: ${{ secrets.GITHUB_TOKEN }}",
          "- run: npm test ${{ secrets.TOKEN }}",
        ),
      ),
    ).toBeNull();
    expect(derive(steps("- uses: actions/checkout@v4", "- run: npm test ${{ secrets.TOKEN }}", "- run: echo after"))).not.toBeNull();
  });

  test("a run step whose run body references secrets stays skipped, and its name and reason are logged", () => {
    const derived = must(steps("- name: secret test", "  run: npm test ${{ secrets.TOKEN }}", "- run: echo after"));
    expect(outcomes(derived)).toEqual(["1:skipped", "2:run"]);
    expect(derived.steps[0]?.detail).toBe("references secrets");
    expect(derived.script).toContain("[openci] step 1: secret test - skipped: references secrets");
    expect(derived.script).not.toContain("secrets.");
  });
});

describe("uses: actions", () => {
  const only = (uses: string, ...withLines: string[]): DerivedWorkflow =>
    must(`on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n${withLines.length > 0 ? `        with:\n${withLines.map((l) => `          ${l}`).join("\n")}\n` : ""}      - run: echo after\n`);

  test("checkout is a no-op for this repository and skipped for another one", () => {
    const same = only("actions/checkout@v7");
    expect(same.steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    expect(same.script).toContain("[openci] step 1: actions/checkout@v7'");
    expect(same.script).toContain("{ openci_checkout false 1; }");
    expect(only("actions/checkout@v4", "submodules: recursive", "fetch-depth: 0").script).toContain("{ openci_checkout recursive 0; }");
    expect(only("actions/checkout@v4", "submodules: 'true'", "fetch-depth: 2").script).toContain("{ openci_checkout true 2; }");
    expect(only("actions/checkout@v4", "submodules: '$(id)'", "fetch-depth: '1; id'").script).toContain("{ openci_checkout false 1; }");
    expect(only("actions/checkout@v4", "repository: Example/Demo").steps[0]?.outcome).toBe("mapped");
    expect(only("actions/checkout@v4", "repository: other/repo", "path: x").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another repository (other/repo)" });
  });

  test("checkout with an unknown repository is skipped, while an empty or a known same-repo one is the current repository", () => {
    const unknown = only("actions/checkout@v4", "repository: ${{ needs.prepare.outputs.repository }}");
    expect(unknown.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown repository" });
    expect(unknown.script).toContain("skipped: checks out an unknown repository");
    expect(unknown.script).not.toContain("source is already at /work");
    const partial = only("actions/checkout@v4", "repository: owner/${{ needs.prepare.outputs.name }}");
    expect(partial.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown repository" });
    for (const value of ["''", "${{ github.event.pull_request.head.repo.full_name }}"]) {
      expect(only("actions/checkout@v4", `repository: ${value}`).steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    }
    const known = only("actions/checkout@v4", "repository: ${{ github.repository }}");
    expect(known.steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
  });

  test("checkout with an explicit ref other than the run SHA is skipped, while the run SHA and empty ref stay mapped", () => {
    const other = only("actions/checkout@v4", "ref: release/v2");
    expect(other.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another ref (release/v2)" });
    expect(other.script).toContain("skipped: checks out another ref (release/v2)");
    expect(other.script).not.toContain("source is already at /work");
    expect(only("actions/checkout@v4", `ref: ${CTX.sha}`).steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    expect(only("actions/checkout@v4", "ref: ${{ github.sha }}").steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    expect(only("actions/checkout@v4", "ref: ''").steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
  });

  test("checkout with an unknown ref expression is skipped", () => {
    const unknown = only("actions/checkout@v4", "ref: ${{ needs.prepare.outputs.ref }}");
    expect(unknown.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown ref" });
    expect(unknown.script).toContain("skipped: checks out an unknown ref");
    expect(unknown.script).not.toContain("source is already at /work");
    const partial = only("actions/checkout@v4", "ref: release/${{ github.run_number }}");
    expect(partial.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown ref" });
  });

  test("checkout ref check runs after the repository check and accepts the run SHA case-insensitively", () => {
    expect(only("actions/checkout@v4", "repository: other/repo", "ref: release/v2").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another repository (other/repo)" });
    expect(only("actions/checkout@v4", "repository: ${{ github.repository }}", "ref: release/v2").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another ref (release/v2)" });
    expect(only("actions/checkout@v4", `ref: ${CTX.sha.toUpperCase()}`).steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    expect(only("actions/checkout@v4", `ref: ' ${CTX.sha} '`).steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
  });

  test("checkout with a path copies the source tree into that workspace directory", () => {
    const app = only("actions/checkout@v4", "path: app");
    expect(app.steps[0]).toMatchObject({ outcome: "mapped", detail: "checks out the source at /work/app" });
    expect(app.script).toContain("mkdir -p '/work/app'");
    expect(app.script).toContain("--exclude='./app'");
    expect(app.script).toContain("tar -C '/work/app' -xf -");
    const nested = only("actions/checkout@v4", "path: services/api");
    expect(nested.steps[0]).toMatchObject({ outcome: "mapped", detail: "checks out the source at /work/services/api" });
    expect(nested.script).toContain("mkdir -p '/work/services/api'");
    expect(nested.script).toContain("--exclude='./services/api'");
  });

  test("checkout paths resolve against the workspace; the workspace root stays a no-op", () => {
    expect(only("actions/checkout@v4", "path: ${{ github.workspace }}/app").steps[0]).toMatchObject({ outcome: "mapped", detail: "checks out the source at /work/app" });
    for (const path of ["path: .", "path: ''"]) {
      const derived = only("actions/checkout@v4", path);
      expect(derived.steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
      expect(derived.script).not.toContain("mkdir -p '/work");
      expect(derived.script).not.toContain("tar -C");
    }
  });

  test("checkout with an unknown or outside-workspace path is skipped", () => {
    expect(only("actions/checkout@v4", "path: ${{ matrix.dir }}").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out into an unknown path" });
    const outside = only("actions/checkout@v4", "path: ../outside");
    expect(outside.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out outside the workspace (../outside)" });
    expect(outside.script).toContain("skipped: checks out outside the workspace (../outside)");
  });

  test("checkout with a path still checks the repository first", () => {
    expect(only("actions/checkout@v4", "repository: ${{ github.repository }}", "path: app").steps[0]).toMatchObject({ outcome: "mapped", detail: "checks out the source at /work/app" });
    expect(only("actions/checkout@v4", "repository: ${{ needs.a.outputs.b }}", "path: app").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown repository" });
    expect(only("actions/checkout@v4", "repository: other/repo", "path: app").steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another repository (other/repo)" });
  });

  test("checkout with another ref and a path is skipped before any copy", () => {
    const other = only("actions/checkout@v4", "ref: release/v2", "path: app");
    expect(other.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out another ref (release/v2)" });
    expect(other.script).not.toContain("mkdir -p '/work/app'");
    expect(other.script).not.toContain("tar -C");
  });

  test("checkout with the run SHA ref and a path copies the source to that path", () => {
    const same = only("actions/checkout@v4", `ref: ${CTX.sha}`, "path: app");
    expect(same.steps[0]).toMatchObject({ outcome: "mapped", detail: "checks out the source at /work/app" });
    expect(same.script).toContain("mkdir -p '/work/app'");
    expect(same.script).toContain("tar -C '/work/app' -xf -");
  });

  test("checkout with an unknown ref and a path is skipped", () => {
    const unknown = only("actions/checkout@v4", "ref: ${{ needs.prepare.outputs.ref }}", "path: app");
    expect(unknown.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown ref" });
    expect(unknown.script).not.toContain("mkdir -p '/work/app'");
  });

  test("checkout expressions with }} inside quoted strings are evaluated by the quote-aware scanner", () => {
    const quotedKnown = only("actions/checkout@v4", "repository: ${{ (github.repository == 'a}}b') || github.repository == github.repository && github.repository }}");
    expect(quotedKnown.steps[0]).toMatchObject({ outcome: "mapped", detail: "source is already at /work" });
    const quotedUnknown = only("actions/checkout@v4", "repository: ${{ (github.repository == 'a}}b') || needs.a.outputs.b }}");
    expect(quotedUnknown.steps[0]).toMatchObject({ outcome: "skipped", detail: "checks out an unknown repository" });
  });

  test.each([
    ["actions/setup-go@v5", "go-version: '1.25.1'", "requested go-version 1.25.1, using the mounted Go:", "go version"],
    ["actions/setup-node@v4", "node-version: 24", "requested node-version 24, using the mounted Node:", "node --version"],
    ["oven-sh/setup-bun@v2", "bun-version: latest", "requested bun-version latest, using the mounted Bun:", "bun --version"],
    ["actions/setup-python@v5", "python-version: '3.12'", "requested python-version 3.12, using the mounted Python:", "python3 --version"],
  ])("%s uses the mounted runtime and says what was asked for", (uses, input, message, version) => {
    const derived = only(uses, input);
    expect(derived.steps[0]).toMatchObject({ outcome: "mapped" });
    expect(derived.script).toContain(message);
    expect(derived.script).toContain(`$(${version} 2>&1 | head -n1)`);
  });

  test("setup-python also provides a python command", () => {
    expect(only("actions/setup-python@v5").script).toContain("ln -s \"$(command -v python3)\" /usr/local/bin/python");
  });

  test.each([
    ["dtolnay/rust-toolchain@stable", [], "--default-toolchain 'stable'"],
    ["dtolnay/rust-toolchain@nightly", ["components: clippy, rustfmt"], "--default-toolchain 'nightly' -c 'clippy' -c 'rustfmt'"],
    ["dtolnay/rust-toolchain@master", ["toolchain: 1.80.1", "targets: wasm32-unknown-unknown"], "--default-toolchain '1.80.1' -t 'wasm32-unknown-unknown'"],
    ["dtolnay/rust-toolchain@1.75", [], "--default-toolchain '1.75'"],
    ["actions-rs/toolchain@v1", ["toolchain: beta"], "--default-toolchain 'beta'"],
    ["actions-rust-lang/setup-rust-toolchain@v1", [], "--default-toolchain 'stable'"],
  ])("%s installs rust with rustup through the proxy", (uses, withLines, flags) => {
    const derived = only(uses, ...withLines);
    expect(derived.steps[0]?.outcome).toBe("mapped");
    expect(derived.script).toContain("curl --proto '=https' -sSf https://sh.rustup.rs | RUSTUP_INIT_SKIP_PATH_CHECK=yes sh -s -- -y --profile minimal " + flags);
    expect(derived.script).toContain('export PATH="/opt/openci/rust-tools:$HOME/.cargo/bin:$PATH"');
  });

  test("rustup probes build tools separately so g++, pkg-config and make install even when cc exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-rustup-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const name of ["cc", "curl", "rustup", "sh"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const log = join(dir, "apt.log");
      const script = [
        "set -o pipefail",
        SHELL_HELPERS,
        `apt-get() { [ "$1" = update ] || echo "$*" >> ${JSON.stringify(log)}; }`,
        rustupInstall(),
      ].join("\n");
      const proc = Bun.spawn([Bun.which("bash") ?? "/bin/bash", "-c", script], {
        env: { ...process.env, PATH: bin, HOME: dir },
        stdout: "ignore",
        stderr: "ignore",
      });
      expect(await proc.exited).toBe(0);
      const lines = (await Bun.file(log).text()).trim().split("\n").filter(Boolean).sort();
      expect(lines).toEqual([
        "install -y -qq --no-install-recommends g++",
        "install -y -qq --no-install-recommends make",
        "install -y -qq --no-install-recommends pkg-config",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rustup arguments from the workflow are quoted and unsafe words dropped", () => {
    const derived = only("dtolnay/rust-toolchain@stable", "components: 'clippy; rm -rf /'", "toolchain: 'x; y'");
    expect(derived.script).toContain("--default-toolchain 'stable'");
    expect(derived.script).not.toContain("rm -rf");
  });

  test("setup-zig installs the requested zig, or lets the installer choose", () => {
    const pinned = only("mlugg/setup-zig@v2", "version: 0.17.0");
    expect(pinned.steps[0]).toMatchObject({ outcome: "mapped", detail: "zig 0.17.0" });
    expect(pinned.script).toContain("{ openci_zig '0.17.0'; }");
    expect(only("goto-bus-stop/setup-zig@v2").script).toContain("{ openci_zig ''; }");
    expect(only("mlugg/setup-zig@v2", "version: \"0.1'; id\"").script).toContain("openci_zig '0.1'\\''; id'");
  });

  test("setup-uv installs uv with the astral installer", () => {
    expect(only("astral-sh/setup-uv@v5").script).toContain("curl -LsSf https://astral.sh/uv/install.sh | sh");
  });

  test("install-action installs the listed tools with cargo-binstall; unsafe lists are skipped", () => {
    const listed = only("taiki-e/install-action@v2", "tool: cargo-nextest,cargo-hack@0.6.28");
    expect(listed.steps[0]).toMatchObject({ outcome: "mapped", detail: "cargo-binstall cargo-nextest cargo-hack@0.6.28" });
    expect(listed.script).toContain("cargo-binstall --no-confirm 'cargo-nextest' 'cargo-hack@0.6.28'");
    expect(only("taiki-e/install-action@cargo-nextest").steps[0]).toMatchObject({ detail: "cargo-binstall cargo-nextest" });
    expect(only("taiki-e/install-action@v2", "tool: 'x; rm -rf /'").steps[0]).toMatchObject({ outcome: "skipped" });
    // The crate named nextest is a stub.
    expect(only("taiki-e/install-action@nextest").steps[0]).toMatchObject({ detail: "cargo-binstall cargo-nextest" });
  });

  test("a tool that cannot be installed leaves a note; only a step that uses it can fail", () => {
    const derived = only("taiki-e/install-action@shellcheck");
    const dir = mkdtempSync(join(tmpdir(), "openci-binstall-"));
    try {
      writeFileSync(join(dir, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
      const script = derived.script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const proc = Bun.spawnSync(["bash", "-c", script], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), PATH: `${dir}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode, proc.stdout.toString()).toBe(0);
      expect(proc.stdout.toString()).toContain("[openci] note: shellcheck could not be installed");
      expect(proc.stdout.toString()).toContain("[openci] all steps finished");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["Swatinem/rust-cache@v2", "actions/cache@v4", "actions/cache/restore@v4", "actions/upload-artifact@v4", "codecov/codecov-action@v5"])("%s is skipped as not needed", (uses) => {
    const derived = only(uses);
    expect(derived.steps[0]).toMatchObject({ outcome: "mapped", detail: "not needed (cache, artifact or coverage upload)" });
  });

  test.each([
    ["./.github/actions/setup", "local action ./.github/actions/setup has no action.yml"],
    ["some/other-action@v1", "unsupported action some/other-action@v1"],
    ["docker://alpine:3", "unsupported action docker://alpine:3"],
  ])("%s is skipped with a note in the log", (uses, detail) => {
    const derived = only(uses);
    expect(derived.steps[0]).toMatchObject({ outcome: "skipped", detail });
    expect(derived.script).toContain(`skipped: ${detail}`);
  });
});

describe("path identity and local action lookup", () => {
  test("local action names that are inherited object keys have no action.yml", () => {
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: ./constructor", "      - uses: ./__proto__", "      - run: echo after"].join("\n");
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { ...CTX, actions: {} });
    expect(derived?.steps.slice(0, 2).map((step) => step.detail)).toEqual([
      "local action ./constructor has no action.yml",
      "local action ./__proto__ has no action.yml",
    ]);
  });

  test("a local action path leaving the repository does not keep files for a sparse checkout", () => {
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "        with:", "          sparse-checkout: src", "      - uses: ././../escape", "      - run: echo after"].join("\n");
    const actions = { "../escape": "runs:\n  using: composite\n  steps:\n    - run: echo ok\n      shell: bash\n" };
    const script = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { ...CTX, sparse: true, actions })?.script ?? "";
    expect(script).not.toContain("openci_sparse");
    expect(script).toContain("openci_checkout false 1");
  });

  test("github bracket paths do not collapse into dotted known keys", () => {
    const event = { name: "pull_request", action: "opened", headRef: "feature/x", baseRef: "main" };
    const yaml = [
      "on: pull_request",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo normal",
      "        if: github.event.action == 'opened'",
      "      - run: echo bracket",
      "        if: github['event.action'] == 'opened'",
      "      - run: echo repo",
      "        if: github.event.repository.name == 'demo'",
      "      - run: echo repo-bracket",
      "        if: github['event.repository.name'] == 'demo'",
      "      - run: echo after",
    ].join("\n");
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { ...CTX, event });
    expect(derived?.steps.map((step) => step.outcome)).toEqual(["run", "skipped", "run", "skipped", "run"]);
    expect(derived?.steps[1]?.detail).toBe("condition depends on something the runner cannot know");
    expect(derived?.steps[3]?.detail).toBe("condition depends on something the runner cannot know");
  });
});

describe("real workflows", () => {
  test("StarPilot: the unit tests job, with the build chain kept and artifact upload skipped", async () => {
    const derived = deriveFromSources([{ path: ".github/workflows/tests.yaml", text: await fixture("starpilot-tests.yaml") }], { ...CTX, repository: "jc01rho/StarPilot" });
    expect(derived?.job).toBe("unit_tests");
    expect(derived?.steps.map((step) => `${step.index}:${step.outcome}`)).toEqual(["1:mapped", "2:mapped", "3:mapped", ...Array.from({ length: 10 }, (_, i) => `${i + 4}:run`), "14:skipped"]);
    expect(derived?.steps[1]).toMatchObject({ name: "Provide JavaScript runtime for Galaxy contract tests", detail: "mounted Node on PATH" });
    expect(derived?.steps[13]).toMatchObject({ name: "Save complete unit test results", detail: "condition depends on something the runner cannot know" });
    const script = derived?.script ?? "";
    expect(script).toContain("# openci: derived from .github/workflows/tests.yaml, job unit_tests (unit tests)");
    expect(script).toContain("export PYTHONPATH='/work'");
    expect(script).toContain("cd '/work/mapd_repo'");
    expect(script).toContain("export GOTOOLCHAIN='local'");
    expect(script).toContain("tools/op.sh test --json-output unit-test-results.json");
    expect(script).toContain("requested go-version 1.25.1");
    expect(script).not.toContain("upload-artifact");
    expect(Buffer.byteLength(script)).toBeLessThan(MAX_DERIVED_BYTES);
    expect(await syntaxOk(script)).toBe(true);
  });

  test("mhc: the sharded test job on the first matrix value; without its action.yml the local setup action is skipped", async () => {
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: await fixture("mhc-ci.yml") }], { ...CTX, repository: "jc01rho-dev/mhc" });
    expect(derived?.job).toBe("test");
    expect(derived?.steps.map((step) => `${step.index}:${step.outcome}`)).toEqual(["1:mapped", "2:skipped", "3:run", "4:run", "5:run", "6:mapped", "7:run", "8:run", "9:run", "10:run"]);
    expect(derived?.steps[1]?.detail).toBe("local action ./.github/actions/setup has no action.yml");
    expect(derived?.steps[7]?.name).toBe("build tests (shard 1/6)");
    const script = derived?.script ?? "";
    expect(script).toContain("# matrix: shard=1");
    expect(script).toContain('echo "CRATES=$(python3 scripts/ci-shard.py 6 1)" >> "$GITHUB_ENV"');
    expect(script).toContain("export MHC_RELEASE_CHANNEL='candidate'");
    expect(script).toContain("sudo apt-get update && sudo apt-get install -y bubblewrap");
    expect(await syntaxOk(script)).toBe(true);
  });

  test("mhc: with its setup action in the tree, the composite steps run inline (Linux branch, inputs from the test job)", async () => {
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: await fixture("mhc-ci.yml") }], {
      ...CTX,
      repository: "jc01rho-dev/mhc",
      actions: { ".github/actions/setup": await fixture("mhc-setup-action.yml") },
    });
    expect(derived?.steps[1]).toMatchObject({ outcome: "run", detail: "local composite action .github/actions/setup" });
    const script = derived?.script ?? "";
    expect(script).toContain("[openci] step 2.2: rust toolchain");
    expect(script).toContain("rustup show active-toolchain || rustup toolchain install");
    expect(script).toContain("[openci] step 2.1: free disk");
    expect(script).toContain("[openci] step 2.9: pinned senpi checkout");
    expect(script).not.toContain("step 2.9: pinned senpi checkout - skipped");
    expect(await syntaxOk(script)).toBe(true);
  });
});

describe("deriveWorkflowCommand reads the source tree", () => {
  test("only .github/workflows/*.yml and *.yaml at the top are read; a huge file is ignored", () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-wf-"));
    try {
      mkdirSync(join(dir, ".github/workflows/nested"), { recursive: true });
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, ".github/workflows/big.yml"), `# ${"x".repeat(300 * 1024)}\n${workflow("push", job("test"))}`);
      writeFileSync(join(dir, ".github/workflows/nested/deep.yml"), workflow("push", job("deep-test")));
      writeFileSync(join(dir, "docs/ci.yml"), workflow("push", job("docs-test")));
      writeFileSync(join(dir, ".github/workflows/notes.txt"), workflow("push", job("txt-test")));
      expect(deriveWorkflowCommand(dir, listTree(dir), CTX)).toBeNull();
      writeFileSync(join(dir, ".github/workflows/Real.YAML"), workflow("pull_request", job("real-test")));
      expect(deriveWorkflowCommand(dir, listTree(dir), CTX)?.job).toBe("real-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the 32-file cap keeps the sorted workflow paths when the tree order puts ci.yml last", () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-wf-"));
    try {
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      for (let index = 0; index < 32; index += 1) writeFileSync(join(dir, `.github/workflows/wf-${String(index).padStart(2, "0")}.yml`), "\0\n{{{");
      writeFileSync(join(dir, ".github/workflows/ci.yml"), workflow("push", job("test")));
      const files = listTree(dir);
      const ci = files.find(({ path }) => path === ".github/workflows/ci.yml");
      expect(ci).toBeDefined();
      const ciLast = [...files.filter((file) => file !== ci), ci as (typeof files)[number]];
      const derived = deriveWorkflowCommand(dir, ciLast, CTX);
      expect(derived?.file).toBe(".github/workflows/ci.yml");
      expect(derived?.job).toBe("test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("openci_load reads GITHUB_ENV and GITHUB_PATH", () => {
  function runDerivedScript(commands: string[]): { status: number; stdout: string; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), "openci-load-"));
    try {
      const yaml = [
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        ...commands.map((command) => `      - run: ${JSON.stringify(command)}`),
      ].join("\n");
      const script = must(yaml).script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const file = join(dir, "derived.sh");
      writeFileSync(file, script);
      const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      return { status: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a final line without a trailing newline is loaded", () => {
    const result = runDerivedScript([
      `printf 'A=1\\nFOO=bar' >> "$GITHUB_ENV"`,
      `printf '/opt/custom/bin' >> "$GITHUB_PATH"`,
      `echo "A=[$A] FOO=[$FOO] PATH0=[\${PATH%%:*}]"`,
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("A=[1] FOO=[bar] PATH0=[/opt/custom/bin]");
  });

  test("the launchers of the Rust component tools stay in front of an added cargo directory (#498)", () => {
    const result = runDerivedScript([`echo "$HOME/.cargo/bin" >> "$GITHUB_PATH"`, `echo "PATH=[\${PATH/"$HOME"/HOME}]"`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PATH=[/opt/openci/rust-tools:HOME/.cargo/bin:");
  });

  test("newline-terminated files keep loading the same way", () => {
    const result = runDerivedScript([
      `printf 'A=1\\nFOO=bar\\n' >> "$GITHUB_ENV"`,
      `printf '/opt/custom/bin\\n' >> "$GITHUB_PATH"`,
      `echo "A=[$A] FOO=[$FOO] PATH0=[\${PATH%%:*}]"`,
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("A=[1] FOO=[bar] PATH0=[/opt/custom/bin]");
  });
});

describe("runtime step conditions", () => {
  function runWorkflow(yaml: string): { status: number; stdout: string; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-"));
    try {
      const script = must(yaml).script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const file = join(dir, "derived.sh");
      writeFileSync(file, script);
      const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      return { status: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const runtimeSteps = (...body: string[]): string => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n${body.map((line) => `      ${line}`).join("\n")}\n`;

  test("runtime hex and octal string coercion matches static parseNumber (int32 wrap, lowercase prefixes)", () => {
    const hex = runWorkflow(runtimeSteps(
      `- run: echo 'HEX=0xffffffff' >> "$GITHUB_ENV"`,
      "- run: echo hex-minus-one",
      "  if: env.HEX == -1",
      "- run: echo always",
    ));
    expect(hex.status).toBe(0);
    expect(hex.stdout).toContain("[openci] step 2: echo hex-minus-one");
    expect(hex.stdout).not.toContain("step 2: echo hex-minus-one - skipped");

    const upper = runWorkflow(runtimeSteps(
      `- run: echo 'HEX=0Xffffffff' >> "$GITHUB_ENV"`,
      "- run: echo upper",
      "  if: env.HEX == -1",
      "- run: echo always",
    ));
    expect(upper.stdout).toContain("step 2: echo upper - skipped: condition is false");

    const octal = runWorkflow(runtimeSteps(
      `- run: echo 'OCT=0o17777777777' >> "$GITHUB_ENV"`,
      "- run: echo oct-max",
      "  if: env.OCT == 2147483647",
      `- run: echo 'OCT=0o20000000000' >> "$GITHUB_ENV"`,
      "- run: echo oct-over",
      "  if: env.OCT == 2147483648",
      "- run: echo always",
    ));
    expect(octal.stdout).toContain("[openci] step 2: echo oct-max");
    expect(octal.stdout).toContain("step 4: echo oct-over - skipped: condition is false");
  });

  test("a number of the matrix has GitHub's text and truth in a condition decided at run time", () => {
    const result = runWorkflow(runtimeSteps(
      `- run: echo 'RUNTIME=1E+20 -0' >> "$GITHUB_ENV"`,
      "- run: echo large",
      "  if: contains(env.RUNTIME, matrix.large)",
      "- run: echo zero",
      "  if: contains(env.RUNTIME, matrix.zero)",
      "- run: echo falsy",
      "  if: env.RUNTIME && matrix.zero",
      "- run: echo always",
    ).replace("    steps:", "    strategy:\n      matrix:\n        large: [1e20]\n        zero: [-0]\n    steps:"));
    expect(result.status).toBe(0);
    expect([2, 3, 4].map((n) => result.stdout.includes(`step ${n}: `) && !new RegExp(`step ${n}: .*skipped`).test(result.stdout))).toEqual([true, true, false]);
  });

  test.each([
    ["3.141592653589793", "==", "3.141592653589793", true], ["3.141592653589793", "==", "3.14159265358979", false],
    ["3.141592653589793", "!=", "3.141592653589793", false], ["1000000000000001", "==", "1000000000000001", true],
    ["1000000000000001", "==", "1E+15", false], ["1000000000000001", ">", "1000000000000000", true],
    [".nan", "==", "0", false], [".nan", "!=", "0", true], [".nan", ">=", "0", false], [".nan", "<=", "0", false], ["-0", "==", "0", true],
  ])("a condition decided at run time compares the number itself, not its text: %s %s %s is %p", (number, op, env, runs) => {
    const result = runWorkflow(runtimeSteps(`- run: echo 'FOO=${env}' >> "$GITHUB_ENV"`, "- run: echo gated", `  if: matrix.v ${op} env.FOO`, "- run: echo always")
      .replace("    steps:", `    strategy:\n      matrix:\n        v: [${number}]\n    steps:`));
    expect(result.status).toBe(0);
    expect(result.stdout.includes("step 2: echo gated - skipped")).toBe(!runs);
  });

  test("#390: a passing continue-on-error step records success, so its outcome gate runs", () => {
    const result = runWorkflow(
      runtimeSteps(
        "- id: soft",
        "  run: echo passed",
        "  continue-on-error: true",
        "- run: echo outcome-gate",
        "  if: steps.soft.outcome == 'success'",
        "- run: echo conclusion-gate",
        "  if: steps.soft.conclusion == 'success'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 2: echo outcome-gate\n");
    expect(result.stdout).toContain("[openci] step 3: echo conclusion-gate\n");
  });

  test("#390: a failing continue-on-error step keeps outcome failure while its conclusion is success", () => {
    const result = runWorkflow(
      runtimeSteps(
        "- id: soft",
        "  run: exit 1",
        "  continue-on-error: true",
        "- run: echo outcome-success-gate",
        "  if: steps.soft.outcome == 'success'",
        "- run: echo outcome-failure-gate",
        "  if: steps.soft.outcome == 'failure'",
        "- run: echo conclusion-gate",
        "  if: steps.soft.conclusion == 'success'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 2: echo outcome-success-gate - skipped: condition is false");
    expect(result.stdout).toContain("[openci] step 3: echo outcome-failure-gate\n");
    expect(result.stdout).toContain("[openci] step 4: echo conclusion-gate\n");
  });

  test("#392: a gate on a variable written to GITHUB_ENV by a previous step is decided at runtime", () => {
    const result = runWorkflow(
      runtimeSteps(
        '- run: echo "FOO=bar" >> $GITHUB_ENV',
        "- run: echo env-gate",
        "  if: env.FOO == 'bar'",
        "- run: echo missing-gate",
        "  if: env.MISSING != ''",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 2: echo env-gate\n");
    expect(result.stdout).toContain("[openci] step 3: echo missing-gate - skipped: condition is false");
  });

  test("runtime conditions combine with static checks and string functions", () => {
    const result = runWorkflow(
      runtimeSteps(
        '- run: echo "FOO=Bar" >> $GITHUB_ENV',
        "- run: echo mixed",
        "  if: ${{ success() && contains(env.FOO, 'bar') && !cancelled() }}",
        "- run: echo case-insensitive",
        "  if: env.FOO == 'bar'",
        "- run: echo wrong",
        "  if: env.FOO == 'baz'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 2: echo mixed\n");
    expect(result.stdout).toContain("[openci] step 3: echo case-insensitive\n");
    expect(result.stdout).toContain("[openci] step 4: echo wrong - skipped: condition is false");
  });

  test("runtime comparisons and boolean operators follow expression semantics", () => {
    const result = runWorkflow(
      runtimeSteps(
        '- run: echo "NUM=10" >> $GITHUB_ENV',
        '- run: echo "WORD=Bar" >> $GITHUB_ENV',
        "- run: echo range",
        "  if: env.NUM >= 2 && env.NUM < 20",
        "- run: echo or-value",
        "  if: env.WORD == 'no' || env.WORD == 'bar'",
        "- run: echo not-true",
        "  if: ${{ !(env.NUM == '10') }}",
        "- run: echo outside",
        "  if: env.NUM > 20",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 3: echo range\n");
    expect(result.stdout).toContain("[openci] step 4: echo or-value\n");
    expect(result.stdout).toContain("[openci] step 5: echo not-true - skipped: condition is false");
    expect(result.stdout).toContain("[openci] step 6: echo outside - skipped: condition is false");
  });

  test("a runtime-gated mapped action produces valid bash", async () => {
    const derived = must(
      runtimeSteps(
        "- uses: actions/checkout@v4",
        "  with:",
        "    path: app",
        "  if: env.FOO == 'bar'",
        "- run: echo ok",
      ),
    );
    expect(await syntaxOk(derived.script)).toBe(true);
  });

  test("a runtime-skipped step records skipped for later outcome gates", () => {
    const result = runWorkflow(
      runtimeSteps(
        "- id: first",
        "  run: echo first",
        "  if: env.NOT_SET == 'yes'",
        "- run: echo second",
        "  if: steps.first.outcome == 'skipped'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 1: echo first - skipped: condition is false");
    expect(result.stdout).toContain("[openci] step 2: echo second\n");
  });

  test("GITHUB_ENV and condition values are never executed as shell code", () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-inject-"));
    try {
      const payload = `$(touch pwned) \`touch pwned\` ; touch pwned ' " * ? [a]`;
      const quoted = payload.replaceAll("'", "''");
      const yaml = [
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        `          printf '%s\\n' 'FOO=${payload.replaceAll("'", "'\\''")}' >> "$GITHUB_ENV"`,
        "          {",
        "            echo 'MULTI<<EOF'",
        "            echo 'line1'",
        "            echo '$(touch pwned)'",
        "            echo 'EOF'",
        '          } >> "$GITHUB_ENV"',
        "      - run: echo matched",
        "        if: >-",
        `          env.FOO == '${quoted}'`,
        "      - run: echo mismatch",
        "        if: >-",
        "          env.FOO == 'other'",
        "      - run: echo multiline",
        "        if: >-",
        "          contains(env.MULTI, '$(touch pwned)')",
      ].join("\n");
      const script = must(yaml).script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const file = join(dir, "derived.sh");
      writeFileSync(file, script);
      const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const stdout = proc.stdout.toString();
      expect(stdout).toContain("[openci] step 2: echo matched\n");
      expect(stdout).toContain("[openci] step 3: echo mismatch - skipped: condition is false");
      expect(stdout).toContain("[openci] step 4: echo multiline\n");
      expect(existsSync(join(dir, "pwned"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("step names, matrix values, outputs and branch names stay data in runtime conditions and logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-external-"));
    try {
      const payload = '$(touch pwned) `touch pwned` ; touch pwned "x"';
      const yaml = [
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix:",
        "        label:",
        `          - '${payload}'`,
        "    steps:",
        "      - id: prev",
        "        run: echo 'FOO=bar' >> \"$GITHUB_ENV\"",
        "      - name: '${{ matrix.label }}'",
        "        run: echo matrix-gate",
        `        if: env.FOO == 'bar' && matrix.label == '${payload}'`,
        "      - run: echo output-gate",
        `        if: steps.prev.outputs.value == '${payload}'`,
        "      - run: echo branch-gate",
        `        if: github.ref == 'refs/heads/${payload}'`,
        "      - run: echo head-gate",
        "        if: github.head_ref == 'main'",
      ].join("\n");
      const derived = must(yaml);
      const script = derived.script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`);
      const file = join(dir, "derived.sh");
      writeFileSync(file, script);
      const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const stdout = proc.stdout.toString();
      expect(stdout).toContain("matrix-gate\n");
      expect(stdout).toContain("output-gate - skipped: condition depends on something the runner cannot know");
      expect(stdout).toContain("branch-gate - skipped: condition depends on something the runner cannot know");
      expect(stdout).toContain("head-gate - skipped: condition is false");
      expect(existsSync(join(dir, "pwned"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a malformed call with a runtime argument stays skipped as unknown", () => {
    const derived = must(
      runtimeSteps(
        '- run: echo "FOO=undefined" >> $GITHUB_ENV',
        "- run: echo bad",
        "  if: contains(env.FOO)",
      ),
    );
    expect(derived.steps[1]).toMatchObject({ outcome: "skipped", detail: "condition depends on something the runner cannot know" });
  });

  test("GITHUB_ENV cannot overwrite internal step outcome marks", () => {
    const result = runWorkflow(
      runtimeSteps(
        "- id: soft",
        "  run: exit 1",
        "  continue-on-error: true",
        "- run: |",
        "    echo 'OPENCI_STEP_OUTCOME[1]=success' >> \"$GITHUB_ENV\"",
        "    echo 'OPENCI_STEP_CONCLUSION[1]=failure' >> \"$GITHUB_ENV\"",
        "    echo 'OPENCI_STEP_OUTCOME=success' >> \"$GITHUB_ENV\"",
        "    echo 'OPENCI_STEP_OUTCOME[1]<<EOF' >> \"$GITHUB_ENV\"",
        "    echo 'success' >> \"$GITHUB_ENV\"",
        "    echo 'EOF' >> \"$GITHUB_ENV\"",
        "- run: echo ok-gate",
        "  if: steps.soft.outcome == 'failure' && steps.soft.conclusion == 'success'",
        "- run: echo bad-gate",
        "  if: steps.soft.outcome == 'success'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 3: echo ok-gate\n");
    expect(result.stdout).toContain("[openci] step 4: echo bad-gate - skipped: condition is false");
  });

  test("runtime condition temps do not clobber env vars with similar names", () => {
    const result = runWorkflow(
      runtimeSteps(
        "- run: |",
        "    echo 'openci_v1=evil' >> \"$GITHUB_ENV\"",
        "    echo 'openci_v2=plain' >> \"$GITHUB_ENV\"",
        "    echo 'FOO=bar' >> \"$GITHUB_ENV\"",
        "- run: echo ok-env",
        "  if: env.FOO == 'bar' && env.openci_v1 == 'evil' && env.openci_v2 == 'plain'",
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[openci] step 2: echo ok-env\n");
  });

  test("runtime conditions read a secret-masked env name as empty even when an outer value and GITHUB_ENV provide one", () => {
    const yaml = [
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    env:",
      "      MASKED: public-default",
      "    steps:",
      "      - id: first",
      "        run: echo 'MASKED=leaked' >> \"$GITHUB_ENV\"",
      "        continue-on-error: true",
      "      - run: echo \"gate=[$MASKED]\"",
      "        if: env.MASKED == '' && steps.first.outcome == 'success'",
      "        env:",
      "          MASKED: ${{ secrets.MASKED }}",
    ].join("\n");
    const derived = must(yaml);
    expect(derived.script).toContain("OPENCI_RUNTIME_VALUES[");
    expect(derived.script).toContain("unset MASKED");
    const result = runWorkflow(yaml);
    expect(result.status).toBe(0);
    const gateLines = result.stdout.split("\n").filter((line) => line.startsWith("gate="));
    expect(gateLines).toEqual(["gate=[]"]);
  });

  test("values still unknown at runtime keep skipping with the unknown reason", () => {
    const derived = must(
      runtimeSteps(
        "- run: echo ref",
        "  if: github.ref == 'refs/heads/main'",
        "- id: build",
        "  run: echo build",
        "- run: echo output",
        "  if: steps.build.outputs.x == 'y'",
      ),
    );
    expect(outcomes(derived)).toEqual(["1:skipped", "2:run", "3:skipped"]);
    expect(derived.steps[0]?.detail).toBe("condition depends on something the runner cannot know");
    expect(derived.steps[2]?.detail).toBe("condition depends on something the runner cannot know");
    const event = must(runtimeSteps("- run: echo base", "- run: echo title", "  if: github.event.head_commit.message == 'x'"));
    expect(event.steps[1]).toMatchObject({ outcome: "skipped", detail: "condition depends on something the runner cannot know" });
  });
});

describe("every step shape derives a script bash can parse", () => {
  const KINDS: Record<string, string[]> = {
    run: ["run: echo hi"],
    "empty run": ["run: ''"],
    "comment-only run": ["run: '# nothing'"],
    "secret run (skipped)": ["run: echo ${{ secrets.TOKEN }}"],
    "secret env": ["run: echo hi", "env:", "  TOKEN: ${{ secrets.TOKEN }}"],
    "mapped with a command": ["uses: actions/setup-node@v4"],
    "mapped without a command": ["uses: actions/cache@v4"],
    "unsupported action (skipped)": ["uses: some/unknown@v1"],
    "local action": ["uses: ./leaf"],
    "local action without steps": ["uses: ./empty"],
    "local action with only skipped steps": ["uses: ./secret"],
  };
  const GATES: Record<string, string[]> = { none: [], runtime: ["if: env.LATER == 'yes'"], false: ["if: false"], unknown: ["if: github.ref == 'x'"] };
  const composite = (steps: string[][]): string =>
    ["runs:", "  using: composite", ...(steps.length === 0 ? ["  steps: []"] : ["  steps:", ...steps.flatMap((lines) => lines.map((line, i) => `    ${i === 0 ? "-" : " "} ${line}`))])].join("\n");
  const shapes = Object.entries(KINDS).flatMap(([kind, base]) =>
    Object.entries(GATES).flatMap(([gate, guard]) =>
      [false, true].flatMap((id) =>
        [false, true].flatMap((tolerate) =>
          (base[0]?.startsWith("run:") ? [false, true] : [false]).map((dir) => ({
            label: `${kind}, if ${gate}${id ? ", id" : ""}${tolerate ? ", continue-on-error" : ""}${dir ? ", working-directory" : ""}`,
            lines: [...base, ...guard, ...(id ? ["id: it"] : []), ...(tolerate ? ["continue-on-error: true"] : []), ...(dir ? ["working-directory: sub"] : [])],
          })),
        ),
      ),
    ),
  );

  test.each(["job", "composite", "composite with continue-on-error"])("as a step of a %s", (place) => {
    const broken: string[] = [];
    for (const { label, lines } of shapes) {
      const actions = { leaf: composite([["run: echo leaf", "shell: bash"]]), empty: composite([]), secret: composite([["run: echo ${{ secrets.TOKEN }}", "shell: bash"]]), wrap: composite([lines]) };
      const step = place === "job" ? lines : ["uses: ./wrap", ...(place === "composite" ? [] : ["continue-on-error: true"])];
      const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...step.map((line, i) => `      ${i === 0 ? "-" : " "} ${line}`), "      - run: echo end"].join("\n");
      const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { ...CTX, actions });
      if (derived === null) {
        broken.push(`${label}: not derived`);
        continue;
      }
      const proc = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(derived.script), stdout: "ignore", stderr: "pipe" });
      if (proc.exitCode !== 0) broken.push(`${label}: ${proc.stderr.toString().split("\n")[0]}`);
    }
    expect(broken).toEqual([]);
  }, 30_000);
});

/** The checkout helper works on /work and tries to fetch the commit; here it gets `work` and no network. */
const localCheckout = (script: string, work: string): string => `export GIT_ALLOW_PROTOCOL=file\n${script.replace(/\/work(?![\w-])/g, work)}`;

describe("checkout never fails a job that passes without git", () => {
  test.each([["git cannot create the repository", "#!/bin/sh\nexit 1\n"], ["the tree has nothing to commit", null]])("%s", (_name, fake) => {
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: echo tests-ran"].join("\n");
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], CTX) ?? expect.unreachable("expected a derived workflow");
    const dir = mkdtempSync(join(tmpdir(), "openci-checkout-"));
    try {
      const bin = mkdtempSync(join(dir, "bin-"));
      const work = mkdtempSync(join(dir, "work-"));
      if (fake !== null) writeFileSync(join(bin, "git"), fake, { mode: 0o755 });
      const script = localCheckout(derived.script, work).replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}/tmp`);
      const proc = Bun.spawnSync(["bash", "-c", script], { cwd: work, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode, proc.stdout.toString()).toBe(0);
      expect(proc.stdout.toString()).toContain("tests-ran");
      expect(proc.stdout.toString().includes("the git repository could not be created")).toBe(fake !== null);
      if (fake === null) expect(existsSync(join(work, ".git/HEAD"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.each([
  ["a matrix axis name", (text: string) => ({ matrix: { [text]: ["v"] } })],
  ["the name of an included matrix value", (text: string) => ({ matrix: { os: ["v"], include: [{ os: "v", [text]: "w" }] } })],
  ["a matrix value", (text: string) => ({ matrix: { os: [text] } })],
  ["a job id", (text: string) => ({ id: text })],
  ["a job name", (text: string) => ({ name: text })],
  ["a step name", (text: string) => ({ step: { name: text, run: "make" } })],
  ["an unsupported action", (text: string) => ({ step: { uses: text } })],
  ["an unsupported shell", (text: string) => ({ step: { run: "make", shell: text } })],
  ["a checkout ref", (text: string) => ({ step: { uses: "actions/checkout@v4", with: { ref: text } } })],
  ["a workflow file name", (text: string) => ({ file: text })],
])("a line break in %s does not start a line of the derived script", (_label, build) => {
  const { matrix, id = "test", name, step, file = "ci" } = build("x\nsecond line\n#") as { matrix?: object; id?: string; name?: string; step?: object; file?: string };
  const job = { "runs-on": "ubuntu-latest", ...(name && { name }), ...(matrix && { strategy: { matrix } }), steps: [...(step ? [step] : []), { run: "echo end" }] };
  const derived = deriveFromSources([{ path: `.github/workflows/${file}.yml`, text: JSON.stringify({ on: { push: null }, jobs: { [id]: job } }) }], CTX);
  expect(derived?.script).toContain("second line");
  expect(derived?.script.split("\n").filter((line) => line.startsWith("second line"))).toEqual([]);
});

describe("values that are settled in this runner", () => {
  const steps = (...lines: string[]): string => ["on: [push, pull_request]", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...lines.map((line) => `      ${line}`), "      - run: echo end"].join("\n");
  const outcomes = (text: string): string[] | undefined => deriveFromSources([{ path: ".github/workflows/ci.yml", text }], CTX)?.steps.map(({ outcome }) => outcome);

  const install = (source: string[], condition: string): string | undefined => outcomes(steps("- id: c", ...source.map((line) => `  ${line}`), `- if: ${JSON.stringify(condition)}`, "  run: npm ci"))?.[1];
  const miss = ["steps.c.outputs.cache-hit != 'true'", "steps.c.outputs.cache-hit != true", "steps.c.outputs['cache-hit'] != 'true'", "always() && steps.c.outputs.cache-hit != 'true'"];

  test.each(["uses: actions/cache@v4", "uses: actions/cache/restore@v4", "uses: actions/setup-node@v4", "uses: actions/setup-python@v5", "uses: astral-sh/setup-uv@v6", "uses: someone/cached-install@v1", "uses: ./restore", "run: echo cache-hit=false >> $GITHUB_OUTPUT"])("no cache is restored, so an install after %s runs", (source) => {
    for (const condition of miss) expect([condition, install([source], condition)]).toEqual([condition, "run"]);
    expect(install([source], "steps.c.outputs.cache-hit == 'true'")).toBe("skipped");
  });

  test.each([
    ["uses: actions/cache@v4", true],
    ["uses: actions/cache/restore@v4", true],
    ["uses: actions/setup-node@v1", false],
    ["uses: actions/setup-node@v4", false],
    ["uses: someone/cached-install@v1", false],
    ["run: ./restore", false],
  ])("on a miss %s is known to leave cache-hit empty: %p", (source, empty) => {
    if (empty) expect(install([source], "steps.c.outputs.cache-matched-key == ''")).toBe("run");
    for (const condition of ["steps.c.outputs.cache-hit == ''", "!steps.c.outputs.cache-hit"]) expect(install([source], condition)).toBe(empty ? "run" : "skipped");
    expect(install([source], "steps.c.outputs.cache-hit == 'false'")).toBe("skipped");
  });

  test("that a cache-hit is not true is also certain beside a value the script learns while it runs", () => {
    const after = (condition: string): { outcome: string; detail: string } | undefined => {
      const text = steps("- id: t", "  run: make", "  continue-on-error: true", "- id: c", "  uses: actions/setup-node@v4", `- if: ${JSON.stringify(condition)}`, "  run: npm ci");
      return deriveFromSources([{ path: ".github/workflows/ci.yml", text }], CTX)?.steps[2];
    };
    for (const hit of ["steps.c.outputs.cache-hit != 'true'", "'true' != steps.c.outputs.cache-hit", "!(steps.c.outputs.cache-hit == true)"]) expect(after(`steps.t.outcome == 'success' && ${hit}`)?.outcome).toBe("run");
    for (const unknown of ["steps.c.outputs.cache-hit == 'false'", "steps.c.outputs.cache-hit != ''", "!steps.c.outputs.cache-hit"]) expect(after(`steps.t.outcome == 'success' && ${unknown}`)).toMatchObject({ outcome: "skipped", detail: "condition depends on something the runner cannot know" });
  });

  test("a step whose condition is false and a step that does not exist have no outputs", () => {
    expect(install(["if: runner.os == 'Windows'", "uses: actions/setup-node@v4"], "steps.c.outputs.cache-hit == ''")).toBe("run");
    expect(install(["uses: actions/cache@v4"], "steps.typo.outputs.cache-hit != 'true'")).toBe("run");
    expect(install(["uses: actions/cache@v4"], "steps.C.outputs.version != '1'")).toBe("skipped");
    for (const source of [["run: ./x"], ["if: runner.os == 'Windows'", "run: ./x"]]) expect(install(source, "steps.c.outputs.version == ''")).toBe("skipped");
  });

  test.each([
    ["github.event.pull_request.draft == false", "run"],
    ["github.event.pull_request.head.repo.full_name == github.repository", "skipped"],
    ["github.head_ref == ''", "run"],
    ["!inputs.skip", "run"],
    ["github.repository_owner == 'someone-else'", "skipped"],
    ["github.event.after == github.sha", "run"],
    ["github.ref == 'refs/heads/main'", "skipped"],
    ["github.event.head_commit.message != 'skip'", "skipped"],
    ["github.event.Repository.fork != true", "skipped"],
    ["needs.a.outputs.b == ''", "skipped"],
  ])("if: %s is %s on a push", (condition, outcome) => {
    expect(outcomes(steps(`- if: ${JSON.stringify(condition)}`, "  run: make"))?.[0]).toBe(outcome);
  });

  test.each(["github.event.pull_request.draft == false", "!inputs.skip", "github.repository_owner == 'someone'"])("a job with if: %s is still not chosen", (condition) => {
    expect(outcomes(steps("- run: make").replace("    steps:", () => `    if: ${JSON.stringify(condition)}\n    steps:`))).toBeUndefined();
  });

  test.each([
    ["github.event.pull_request.head.sha", "mapped"],
    ["github.event.pull_request.head.sha || github.sha", "mapped"],
    ["inputs.ref || github.ref", "mapped"],
    ["github.head_ref || github.ref_name", "mapped"],
    ["needs.prepare.outputs.sha", "skipped"],
    ["github.event_name == 'schedule' && 'next' || github.ref", "mapped"],
    ["(github.event_name == 'schedule' || github.ref == 'refs/heads/main') && 'next' || github.ref", "skipped"],
    ["github.ref_name == 'main' && 'next' || ''", "skipped"],
    ["startsWith(github.ref, 'refs/tags/') && 'next' || github.ref", "skipped"],
  ])("a checkout of %s is %s", (ref, outcome) => {
    expect(outcomes(steps("- uses: actions/checkout@v4", "  with:", `    ref: \${{ ${ref} }}`))?.[0]).toBe(outcome);
  });

  test.each([
    ["[my-runner]", "macos-latest", true],
    ["[macos-14]", "windows-2022", false],
  ])("a matrix of %s with an included %s runs on Linux: %p", (os, extra, linux) => {
    for (const label of ["matrix.os", "matrix['os']"]) {
      const text = ["on: push", "jobs:", "  test:", `    runs-on: \${{ ${label} }}`, "    strategy:", "      matrix:", `        os: ${os}`, "        include:", `          - os: ${extra}`, "    steps:", "      - run: echo \${{ matrix.os }}"].join("\n");
      const script = deriveFromSources([{ path: ".github/workflows/ci.yml", text }], CTX)?.script;
      if (linux) expect(script).toContain("echo my-runner");
      else expect(script).toBeUndefined();
    }
  });
});

describe("the prelude leaves the job's commands as scripts expect them", () => {
  /** Runs one step with fake commands. The process group is killed after 10 s, so a command that calls itself cannot run on. */
  function runStep(command: string, fakes: Record<string, string>, files: Record<string, string> = {}): { code: number; out: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "openci-prelude-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      mkdirSync(join(dir, "system"));
      for (const [name, body] of Object.entries(fakes)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
      const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...command.split("\n---\n").flatMap((step) => ["      - run: |", ...step.split("\n").map((line) => `          ${line}`)])].join("\n");
      const script = must(yaml).script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}/tmp`).replace("openci_system=/usr/bin", `openci_system=${dir}/system`);
      const proc = Bun.spawnSync(["timeout", "-k", "1", "10", "bash", "-c", script], { cwd: dir, env: { HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
      return { code: proc.exitCode ?? -1, out: proc.stdout.toString() + proc.stderr.toString(), dir };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const APT = { "apt-get": 'echo "real apt-get $*"' };
  const calls = (out: string) => out.split("\n").filter((line) => line === "real apt-get update").length;

  test("apt-get is an executable file, also from sh, and keeps its exit status", () => {
    const result = runStep('[ -x "$(command -v apt-get)" ] || exit 5\nsh -c \'[ -x "$(command -v apt-get)" ] && apt-get update\' || echo "status=$?"', { "apt-get": 'echo "real apt-get $*"; exit 100' });
    expect(result.code, result.out).toBe(0);
    expect(calls(result.out)).toBe(1);
    expect(result.out).toContain("status=100");
  });

  test.each([
    ["trailing slash", 'PATH="$W/:$PATH" apt-get update'],
    ["only the trailing slash form", 'PATH="$W/:${PATH#"$W:"}" apt-get update'],
    ["symbolic link", 'ln -s "$W" link; PATH="$PWD/link:$PATH" apt-get update'],
    ["twice", 'PATH="$W:$W:$PATH" apt-get update'],
    ["three times, apart", 'PATH="$W:/usr/bin:$W:/bin:$W:$PATH" apt-get update'],
    ["added through GITHUB_PATH", 'echo "$W/" >> "$GITHUB_PATH"\n---\napt-get update'],
    ["called by path", '"$W/apt-get" update'],
  ])("the apt-get wrapper runs the real one once however its directory is on PATH: %s", (_name, command) => {
    const result = runStep('W="$RUNNER_TEMP/.openci-bin"\n' + command, APT);
    expect(result.code, result.out).toBe(0);
    expect(calls(result.out)).toBe(1);
  });

  // A script of the repository that installs sudo when it finds none, as ripgrep's ci/ubuntu-install-packages does. The sudo it would install cannot work here.
  const INSTALLS_SUDO = '#!/bin/sh\nif ! command -V sudo; then apt-get install -y sudo; fi\nsudo echo ran-by-sudo\n';
  test.each([
    ["a script run by sh", "sh ./setup.sh", "ran-by-sudo"], ["a step of a script with a variable in front", "sudo A=1 sh -c 'echo A=$A'", "A=1"], ["xargs", "echo word | xargs sudo echo ran", "ran word"],
    ["options in one word, and root by name", "sudo -nE -u root --preserve-env=PATH echo ran", "ran"], ["after --", "sudo -- echo ran", "ran"], ["sysctl from sh", "sh -c 'sudo sysctl -w kernel.x=0'", "[openci] note: sysctl -w kernel.x=0 ignored"],
  ])("sudo starts the command for %s, and the real one is not installed", (_name, command, wanted) => {
    const result = runStep(command, APT, { "setup.sh": INSTALLS_SUDO });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain(`\n${wanted}`);
    expect(calls(result.out)).toBe(0);
  });

  // On GitHub sudo is in /usr/bin, so a PATH that names only the system directories still finds it.
  test.each([
    ["a step", 'PATH="$SYSTEM"\nsudo echo ran\nsudo sysctl -w kernel.x=0'], ["one command", 'PATH="$SYSTEM" sudo echo ran\nPATH="$SYSTEM" sysctl -w kernel.x=0'],
    ["a script run by sh", "sh ./own-path.sh"], ["a script run by bash", "bash ./own-path.sh"], ["the environment of later steps", 'echo "PATH=$SYSTEM" >> "$GITHUB_ENV"\n---\nsudo echo ran\nsudo sysctl -w kernel.x=0'],
  ])("sudo and sysctl are found after PATH is replaced: %s", (_name, command) => {
    const result = runStep(`export SYSTEM="$PWD/system:/usr/bin:/bin"\n${command.replace("\n---\n", '\n---\nexport SYSTEM="$PWD/system:/usr/bin:/bin"\n')}`, APT, { "own-path.sh": 'PATH="$SYSTEM"\nexport PATH\nsudo echo ran\nsudo sysctl -w kernel.x=0\n' });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("\nran\n");
    expect(result.out).toContain("[openci] note: sysctl -w kernel.x=0 ignored");
  });

  test("sudo comes before a real one on PATH, gives no other rights, and keeps the exit status", () => {
    const result = runStep('mkdir real; printf "#!/bin/sh\\necho REAL\\n" > real/sudo; chmod +x real/sudo; PATH="$PATH:$PWD/real"\n[ "$(sudo id -u)" = "$(id -u)" ] && echo same-user\nsudo sh -c "exit 7" || echo "status=$?"', APT);
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("same-user");
    expect(result.out).toContain("status=7");
    expect(result.out.split("\n")).not.toContain("REAL");
  });

  test.each([["sudo -u postgres createdb x", "cannot run a command as 'postgres'"], ["sudo -i", "does not know the option -i"], ["sudo", "no command given"]])("what the stand-in cannot do fails and says so: %s", (command, wanted) => {
    const result = runStep(command, APT);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain(wanted);
  });

  test("a BASH_ENV file that calls apt-get does not start the wrapper again and again", () => {
    // Without the fix every wrapper reads this file first; the counter ends that chain after a few levels.
    const env = 'export DEPTH=$((${DEPTH:-0}+1))\nif [ "$DEPTH" -gt 4 ]; then echo RECURSED; exit 97; fi\napt-get --version\n';
    const result = runStep('echo "BASH_ENV=$PWD/benv" >> "$GITHUB_ENV"\n---\napt-get update', APT, { benv: env });
    expect(result.code, result.out).toBe(0);
    expect(result.out).not.toContain("RECURSED");
    expect(calls(result.out)).toBe(1);
  });

  test("npm is the one on PATH, not a wrapper, and the job env has no npm prefix, which nvm rejects", () => {
    const result = runStep('command -v npm\nnpm install -g x\nmkdir other; printf "#!/bin/sh\\necho other npm\\n" > other/npm; chmod +x other/npm; PATH="$PWD/other:$PATH" npm ci', { npm: 'echo "prefix=[${NPM_CONFIG_PREFIX-unset}] args=[$*]"' });
    expect(result.out).toContain(`${result.dir}/bin/npm\n`);
    expect(result.out).toContain("prefix=[unset] args=[install -g x]");
    expect(result.out).toContain("other npm");
  });

  test("the checkout repository holds tracked files that .gitignore matches", () => {
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: git clean -fdxq; cat kept.log"].join("\n");
    const dir = mkdtempSync(join(tmpdir(), "openci-ignored-"));
    try {
      const work = join(dir, "work");
      mkdirSync(work);
      writeFileSync(join(work, ".gitignore"), "*.log\n");
      writeFileSync(join(work, "kept.log"), "KEPT");
      const proc = Bun.spawnSync(["bash", "-c", localCheckout(must(yaml).script, work).replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}/tmp`)], { cwd: work, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode, proc.stdout.toString()).toBe(0);
      expect(proc.stdout.toString()).toContain("KEPT");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("continue-on-error without a step id", () => {
  test("run, mapped and local composite steps all leave a valid script that continues", () => {
    const yaml = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:",
      "      - uses: ./setup", "        continue-on-error: true",
      "      - uses: actions/setup-node@v4", "        continue-on-error: true",
      "      - run: exit 3", "        continue-on-error: true",
      "      - run: echo reached-end"].join("\n");
    const actions = { setup: ["runs:", "  using: composite", "  steps:", "    - shell: bash", "      run: exit 4"].join("\n") };
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { ...CTX, actions }) ?? expect.unreachable("expected a derived workflow");
    const dir = mkdtempSync(join(tmpdir(), "openci-no-id-"));
    try {
      const proc = Bun.spawnSync(["bash", "-c", derived.script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`)], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
      expect(proc.stdout.toString()).not.toContain("syntax error");
      expect(proc.exitCode).toBe(0);
      const out = proc.stdout.toString();
      expect(out).toContain("[openci] step 3 failed (exit 3) - continue-on-error");
      expect(out).toContain("[openci] step 1 failed (exit 4) - continue-on-error");
      expect(out).toContain("\nreached-end\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("apt-get ripgrep 14 wrapper", () => {
  interface WrapperRun {
    code: number;
    stdout: string;
    stderr: string;
    log: string;
  }

  async function runWrapper(options: { aptExit?: number; rgVersion?: string; curlExit?: number; dpkgExit?: number; command?: string } = {}): Promise<WrapperRun> {
    const { aptExit = 0, rgVersion = "13.0.0", curlExit = 0, dpkgExit = 0, command = "sudo apt-get install -y ripgrep" } = options;
    const dir = mkdtempSync(join(tmpdir(), "openci-apt-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const log = join(dir, "calls.log");
      const fake = (name: string, body: string): void => {
        const path = join(bin, name);
        writeFileSync(path, `#!/bin/bash\n${body}\n`);
        chmodSync(path, 0o755);
      };
      fake("apt-get", `echo "apt-get $*" >> '${log}'\nexit ${aptExit}`);
      fake("rg", `echo "ripgrep ${rgVersion}"`);
      fake("curl", `echo "curl $*" >> '${log}'\nexit ${curlExit}`);
      fake("dpkg", `echo "dpkg $*" >> '${log}'\nexit ${dpkgExit}`);
      const yaml = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${command}\n`;
      const scriptPath = join(dir, "job.sh");
      writeFileSync(scriptPath, must(yaml).script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}/tmp`));
      const proc = Bun.spawn(["bash", scriptPath], {
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: join(dir, "tmp"), WORKSPACE: join(dir, "work") },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      const calls = await Bun.file(log)
        .text()
        .catch(() => "");
      return { code, stdout, stderr, log: calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("successful ripgrep 13 install upgrades to the official 14.1.1 .deb and notes it", async () => {
    const result = await runWrapper();
    expect(result.code).toBe(0);
    expect(result.stdout.match(/\[openci\] note: ripgrep 14 installed to match GitHub runners/g)).toHaveLength(1);
    expect(result.stdout).not.toContain("[openci] warning");
    expect(result.log).toContain("apt-get install -y ripgrep");
    expect(result.log).toContain("https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep_14.1.1-1_amd64.deb");
    expect(result.log).toContain("dpkg -i ");
    expect(result.log).toContain("ripgrep14.deb");
  });

  test("ripgrep 14 already installed skips the download", async () => {
    const result = await runWrapper({ rgVersion: "14.1.1" });
    expect(result.code).toBe(0);
    expect(result.log).toContain("apt-get install -y ripgrep");
    expect(result.log).not.toContain("curl ");
    expect(result.log).not.toContain("dpkg ");
    expect(result.stdout).not.toContain("ripgrep 14");
  });

  test("a failed apt-get keeps its exit status and skips the upgrade", async () => {
    const result = await runWrapper({ aptExit: 100 });
    expect(result.code).toBe(100);
    expect(result.stdout).toContain("[openci] step 1 failed (exit 100)");
    expect(result.log).toContain("apt-get install -y ripgrep");
    expect(result.log).not.toContain("curl ");
    expect(result.stdout).not.toContain("[openci] warning");
  });

  test("a non-ripgrep install does not trigger the upgrade", async () => {
    const result = await runWrapper({ command: "sudo apt-get install -y curl" });
    expect(result.code).toBe(0);
    expect(result.log.trim()).toBe("apt-get install -y curl");
    expect(result.stdout).not.toContain("ripgrep 14");
  });

  test.each([
    ["curl fails", { curlExit: 22 }, false],
    ["dpkg fails", { dpkgExit: 1 }, true],
  ] as const)("upgrade failure when %s warns once and keeps apt-get's success", async (_label, options, dpkgCalled) => {
    const result = await runWrapper(options);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[openci] all steps finished");
    expect(result.stdout).not.toContain("step 1 failed");
    expect(result.stdout.match(/\[openci\] warning: ripgrep 14 upgrade failed/g)).toHaveLength(1);
    expect(result.stdout).not.toContain("ripgrep 14 installed");
    expect(result.log).toContain("curl ");
    expect(result.log.includes("dpkg -i ")).toBe(dpkgCalled);
  });
});
