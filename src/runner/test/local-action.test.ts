import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gapReport } from "../src/run-gaps.ts";
import { needsRealSudo } from "../src/shell-words.ts";
import { deriveFromSources, type DerivedWorkflow } from "../src/workflow.ts";

const X = (source: string): string => "$" + "{{ " + source + " }}";
const indent = (lines: string[], by: number): string[] => lines.map((line) => " ".repeat(by) + line);
const composite = (...steps: string[]): string => ["runs:", "  using: composite", "  steps:", ...indent(steps, 4)].join("\n");
const sh = (run: string, ...more: string[]): string[] => ["- shell: bash", "  run: " + run, ...more];
const USE = ["- uses: ./act"];
const END = ["- run: echo tests-ran"];
const job = (steps: string[], top: string[] = [], inJob: string[] = []): string =>
  ["on: push", ...top, "jobs:", "  test:", "    runs-on: ubuntu-latest", ...indent(inJob, 4), "    steps:", ...indent(steps, 6)].join("\n");
const derive = (yaml: string, action: string): DerivedWorkflow | null =>
  deriveFromSources([{ path: ".github/workflows/ci.yml", text: yaml }], { sha: "a".repeat(40), repository: "acme/app", actions: { act: action, deep: composite(...sh("echo deep")) } });
/** Runs the derived script with a throwaway HOME, so nothing reaches the developer's own files. */
function run(yaml: string, action: string): { status: number; out: string; derived: DerivedWorkflow } {
  const derived = derive(yaml, action) ?? expect.unreachable("expected a derived workflow");
  const dir = mkdtempSync(join(tmpdir(), "openci-local-action-"));
  try {
    const file = join(dir, "derived.sh");
    writeFileSync(file, derived.script.replace("RUNNER_TEMP=/root/runner-temp", "RUNNER_TEMP=" + dir));
    const proc = Bun.spawnSync(["bash", file], { cwd: dir, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, stdout: "pipe", stderr: "pipe" });
    return { status: proc.exitCode ?? -1, out: proc.stdout.toString() + proc.stderr.toString(), derived };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a local action with the supported shape runs", () => {
  test("inputs given as plain text or by default, in any letter case, and github.action_path", () => {
    const action = "inputs:\n  Tool:\n    default: rg\n  mode:\n    default: slow\n" + composite(...sh("'echo \"tool=" + X("inputs.tool") + " mode=" + X("inputs.MODE") + " at=" + X("github.action_path") + "=$GITHUB_ACTION_PATH\"'"));
    const { status, out, derived } = run(job([...USE, "  with:", "    Mode: fast", "- run: 'echo \"after=[$" + "{GITHUB_ACTION_PATH-unset}]\"'"]), action);
    expect(status).toBe(0);
    expect(out).toContain("tool=rg mode=fast at=/work/act=/work/act");
    expect(out).toContain("after=[unset]");
    expect(derived.steps[0]).toMatchObject({ outcome: "run", detail: "local composite action act" });
  });

  test("env of the workflow and the uses step reaches it, does not leak out, and what it writes to GITHUB_ENV and GITHUB_PATH stays", () => {
    const yaml = job([...USE, "  env:", "    ONLY: here", "- run: 'echo \"later=[$" + "{ONLY-unset}/$MADE/$" + "{PATH%%:*}]\"'"], ["env:", "  TOP: top"]);
    const { status, out } = run(yaml, composite(...sh("'echo \"in=$TOP/$ONLY\"; echo MADE=yes >> $GITHUB_ENV; echo /added >> $GITHUB_PATH'")));
    expect(status).toBe(0);
    expect(out).toContain("in=top/here");
    expect(out).toContain("later=[unset/yes//added]");
  });

  test("a failing inner step fails the job, or ends only the action with continue-on-error: true", () => {
    const action = composite(...sh("echo FOO=bar >> $GITHUB_ENV; exit 7"), ...sh("echo never"));
    expect(run(job([...USE, ...END]), action)).toMatchObject({ status: 7 });
    const { status, out } = run(job([...USE, "  continue-on-error: true", "- run: echo foo=$FOO"]), action);
    expect(status).toBe(0);
    expect(out).toContain("[openci] step 1 failed (exit 7) - continue-on-error");
    expect(out).toContain("foo=bar");
    expect(out).not.toContain("never\n");
  });

  test("after a bare checkout, setup actions and plain run steps", () => {
    const before = ["- uses: actions/checkout@v4", "- uses: actions/setup-node@v4", "  with:", "    node-version: 24", "- run: sudo mkdir -p out && echo $HOME"];
    expect(derive(job([...before, ...USE, ...END]), composite(...sh("echo hi")))?.steps.map((step) => step.outcome)).toEqual(["mapped", "mapped", "run", "run", "run"]);
  });

  test.each(["mlugg/setup-zig@v2", "goto-bus-stop/setup-zig@v2"])("after or around %s, which the runner installs", (zig) => {
    const setup = ["- uses: " + zig, "  with:", "    version: 0.17.0"];
    const outcomes = (steps: string[], action: string) => derive(job([...steps, ...USE, ...END]), action)?.steps.map((step) => step.outcome);
    expect(outcomes(setup, composite(...sh("zig build")))).toEqual(["mapped", "run", "run"]);
    expect(outcomes([], composite(...setup, ...sh("zig build")))).toEqual(["run", "run"]);
  });

  test("a job whose commands are all in such an action is picked", () => {
    const yaml = job(USE) + "\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo build-job";
    expect(derive(yaml, composite(...sh("echo in-action")))?.job).toBe("test");
    // One that ran without its secret is no reason to pick the job.
    expect(derive(yaml, composite(...sh("./check", "  env:", "    T: " + X("secrets.T"))))?.job).toBe("build");
  });

  test("an action too large for the script limit is left out instead of moving to another job", () => {
    const yaml = job([...USE, ...END]) + "\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo other";
    const derived = derive(yaml, composite(...Array.from({ length: 7 }, () => sh("echo " + "x".repeat(10_000))).flat()));
    expect(derived?.job).toBe("test");
    expect(derived?.steps[0]?.detail).toContain("script size limit");
  });
});

describe("conditions and values that are fixed (issue #543)", () => {
  test("a step that certainly does not run is not looked at, before the action and inside it", () => {
    const before = ["- uses: some/unknown@v1", "  if: runner.environment == 'self-hosted'", "- run: git status", "  if: " + X("runner.os != 'Linux'"), "- uses: actions/checkout@v4", "  with:", "    fetch-depth: 2", "    persist-credentials: false"];
    const action = "inputs:\n  extra:\n    description: none by default\n" + composite("- uses: some/unknown@v1", "  if: inputs.extra != ''", ...sh("git describe", "  if: runner.environment == 'self-hosted'"), ...sh("echo in-action"));
    const { status, out, derived } = run(job([...before.filter((_, i) => i < 4), ...USE, ...END]), action);
    expect(status, out).toBe(0);
    expect(out).toContain("\nin-action\n");
    expect(derived.steps.map((step) => step.outcome)).toEqual(["skipped", "skipped", "run", "run"]);
    expect(derive(job([...before, ...USE, ...END]), action)?.steps.map((step) => step.outcome)).toEqual(["skipped", "skipped", "mapped", "run", "run"]);
    // Given, the input makes the unknown action run: it alone is left out, and named.
    const given = derive(job([...USE, "  with:", "    extra: x", ...END]), action);
    expect(given?.steps[0]?.outcome).toBe("run");
    expect(given?.gaps.leftOut).toMatchObject([{ step: "1.1", reason: "unsupported action some/unknown@v1" }]);
  });

  test("runner.environment is github-hosted, in expressions, conditions and the shell alike", () => {
    const action = composite(...sh("echo \"env=$E/$RUNNER_ENVIRONMENT\"", "  if: runner.environment == 'github-hosted'", "  env:", "    E: " + X("runner.environment")), ...sh("echo wrong", "  if: runner.environment == 'self-hosted'")).replace("/$RUNNER_ENVIRONMENT", "");
    const { status, out } = run(job([...USE, "- run: echo \"job=$RUNNER_ENVIRONMENT\""]), action);
    expect(status, out).toBe(0);
    expect(out).toContain("\nenv=github-hosted\n");
    expect(out).toContain("\njob=github-hosted\n");
    expect(out).not.toContain("\nwrong\n");
  });

  test.each([
    ["ubuntu-latest", true], ["Ubuntu-24.04", true], ["ubuntu-24.04-arm", true], ["[ubuntu-latest]", true], [X("matrix.os"), true],
    // As in OpenRPGMaker: the owner's machine when a variable says so, else GitHub's.
    [X("vars.OWN != 'off' && fromJSON('[\"self-hosted\",\"linux\"]') || 'ubuntu-latest'"), true],
    ["self-hosted", false], ["[SELF-HOSTED, Linux]", false], ["[self-hosted, ubuntu-latest]", false], ["my-linux-box", false],
    ["\n      group: ours\n      labels: ubuntu-latest", false],
    [X("matrix.own"), false], ["[\"" + X("matrix.own") + "\", linux]", false], [X("vars.RUNNER"), false],
    [X("fromJSON('[\"self-hosted\"]')"), false],
    [X("github.repository == 'acme/app' && 'self-hosted' || 'ubuntu-latest'"), false],
    [X("vars.OWN && 'ubuntu-latest' || 'self-hosted'"), false],
    [X("matrix.os == 'ubuntu-latest' && matrix.own || 'ubuntu-latest'"), false],
  ])("runs-on %s: runner.environment is known: %p", (runsOn, known) => {
    const yaml = job(["- run: echo step-ran", "  if: runner.environment == 'github-hosted'", ...END], [], ["strategy:", "  matrix:", "    os: [ubuntu-latest]", "    own: [Self-Hosted]"]).replace("runs-on: ubuntu-latest", () => "runs-on: " + runsOn);
    const derived = derive(yaml, composite(...sh("true")));
    expect(derived?.steps.map((step) => step.outcome)).toEqual([known ? "run" : "skipped", "run"]);
    expect(derived?.script.includes("RUNNER_ENVIRONMENT=")).toBe(known);
  });

  test("a cache restore that certainly does not run is not looked at", () => {
    const action = composite("- uses: actions/cache/restore@v4", "  if: runner.os == 'Windows'", "  with:", "    path: out", "    key: k", ...sh("echo in-action"));
    expect(derive(job([...USE, ...END]), action)?.steps[0]?.outcome).toBe("run");
  });

  test("a setup action's cache only saves time", () => {
    const action = composite("- uses: actions/setup-node@v4", "  with:", "    node-version: 24", "    cache: npm", ...sh("echo in-action"));
    expect(derive(job([...USE, ...END]), action)?.steps[0]?.outcome).toBe("run");
  });
});

describe("what the runner cannot carry out inside an action is left out alone and named", () => {
  test.each<[string, string[], string]>([
    ["another action", ["- uses: some/unknown@v1"], "unsupported action some/unknown@v1"],
    ["a condition nobody can decide here", sh("exit 9", "  if: github.ref == 'x'"), "condition depends on something the runner cannot know"],
    ["another shell", ["- shell: pwsh", "  run: exit 9"], "unsupported shell pwsh"],
    ["a secret in the commands", sh("echo " + X("secrets.KEY") + "; exit 9"), "references secrets"],
    ["a secret that comes in through an input", sh("echo " + X("inputs.token") + "; exit 9"), "references secrets"],
    ["a local action that is not there", ["- uses: ./missing"], "local action ./missing has no action.yml"],
  ])("%s", (_name, step, reason) => {
    const action = "inputs:\n  token:\n    required: true\n" + composite(...sh("echo first-ran"), ...step, ...sh("echo last-ran"));
    const { status, out, derived } = run(job([...USE, "  with:", "    token: " + X("secrets.KEY"), ...END]), action);
    expect(status, out).toBe(0);
    for (const line of ["first-ran", "last-ran", "tests-ran"]) expect(out).toContain("\n" + line + "\n");
    expect(derived.gaps.leftOut).toMatchObject([{ step: "1.2", reason }]);
  });

  test("steps the old fixed shape refused run: git, GITHUB_OUTPUT, shell variables, sudo options, conditions on outputs, nested actions", () => {
    const action = composite("- id: v", "  shell: bash", "  run: echo at=$SECONDS >> $GITHUB_OUTPUT", ...sh("git --version"), ...sh("sudo -E echo as-root"), ...sh("echo asked", "  if: steps.v.outcome == 'success'"), "- uses: ./deep");
    const { status, out, derived } = run(job(["- run: echo $RANDOM", ...USE, "  env:", "    REF: " + X("github.ref"), ...END], [], ["defaults:", "  run:", "    shell: bash"]), action);
    expect(status, out).toBe(0);
    for (const line of ["git version", "as-root", "asked", "deep", "tests-ran"]) expect(out).toContain("\n" + line);
    expect(derived.gaps.leftOut).toEqual([]);
  });

  test("sudo with a variable in front runs, and with options the runner lacks it is left out", () => {
    const { status, out, derived } = run(job([...USE, ...END]), composite(...sh("sudo -E V=set bash -c 'echo V=$V'"), ...sh("sudo -u nobody true")));
    expect(status, out).toBe(0);
    expect(out).toContain("\nV=set\n");
    expect(derived.gaps.leftOut).toMatchObject([{ step: "1.2", reason: "uses sudo in a way the runner cannot carry out" }]);
  });

  test.each<[string, boolean]>([
    ["if command -v sudo >/dev/null; then echo has; fi", false], ["echo 'no sudo here'", false], ["echo ok # sudo -u x", false], ["grep -q sudo file || true", false],
    ["case Linux in Linux) sudo echo hi ;; esac", false], ["echo `sudo which sh`", false], ["env | grep sudo || true", false], ["A=1 sudo -n -E true", false],
    ["echo 'run: cd app && sudo -u root true; (sudo -u x true) | sudo -u y tee z'", false], ["cat > R.md <<'EOF'\n  sudo -u root ./setup.sh\nEOF\ntrue", false], ["echo \"a; sudo -u x b\" 2>&1", false], ["x=${A:-b; sudo -u x c}", false],
    ["cat <<EOF\nhi\nEOF\nsudo -u x true", true], ["echo \"$(sudo -u x id)\"", true], ["if true; then sudo -u x id; fi", true],
    ["case Linux in Linux) sudo -u x true ;; esac", true], ["echo `sudo --user=x id`", true], ["A=1 sudo -E -u x true", true], ["echo a | xargs sudo rm", false], ["echo a | xargs sudo -u x rm", true], ["sudo -u root true", false], ["sudo --user root -E true", false], ["sudo -nE true", false], ["sudo -- -x", false], ["sudo -i true", true], ["A='1 2' sudo -u x true", true], ["/usr/bin/sudo -u x true", true], ["/opt/bin/sudo true", true], ["sh -c 'sudo true'", false], ["sh -c 'sudo -u x true'", true], ["bash -c 'sudo true'", false], ["sudo \\\n    -u x true", true],
  ])("an inner step is left out for its sudo only when it calls it in a way the stand-in lacks: %s", (script, leftOut) => {
    const { derived } = run(job([...USE, ...END]), composite("- shell: bash", "  run: |", ...script.split("\n").map((line) => "    " + line)));
    expect(derived.gaps.leftOut.length).toBe(leftOut ? 1 : 0);
  });

  // Not run here: outside the sandbox this path is the real sudo of the machine that runs the tests.
  test.each([["/usr/bin/sudo true", false], ["echo a | xargs /usr/bin/sudo rm", false], ["echo a | xargs /usr/bin/sudo -i", true]])("the stand-in is also at the path GitHub has sudo at: %s", (script, needsReal) => expect(needsRealSudo(script)).toBe(needsReal));

  test.each<[string, string[], boolean]>([["without a condition", [], true], ["that GitHub skips", ["  if: runner.os == 'Windows'"], false]])("a program is ours to miss when the action left out as a whole installs it in a step %s", (_name, guard, ours) => {
    const { out, derived } = run(job([...USE, "- run: mytool 2>&1"]), composite(...sh("echo V=" + X("github.ref_name") + " >> $GITHUB_ENV"), ...sh("apt-get install -y mytool", ...guard)));
    expect(out).toContain("mytool: command not found");
    expect(derived.gaps.leftOut).toHaveLength(1);
    expect(gapReport("failed", out, derived.gaps).notCode !== null).toBe(ours);
  });

  test("a left-out step whose condition is false while the job runs is not one", () => {
    const { out, derived } = run(job(["- id: prev", "  run: exit 1", "  continue-on-error: true", "- uses: some/setup-mytool@v1", "  if: steps.prev.outcome == 'success'", "- run: mytool"]), "");
    expect(out).toContain("mytool: command not found");
    expect(gapReport("failed", out, derived.gaps)).toEqual({ leftOut: [], leftOutTotal: 0, notCode: null });
  });

  test("a step GitHub skips too, a cache and an upload are not left-out steps", () => {
    const action = composite(...sh("exit 9", "  if: runner.os == 'Windows'"), "- uses: actions/cache@v4", "- uses: actions/upload-artifact@v4", "- uses: some/upload-report@v1", ...sh("echo hi"));
    expect(derive(job([...USE, ...END]), action)?.gaps).toMatchObject({ leftOut: [], blanked: [] });
  });
});

describe("the whole action stays out after a step that could make a wrong result look right", () => {
  const toEnv = "may hand a value the runner does not know to later steps";
  const code = "may change the code with a value the runner does not know";
  const REF = X("github.ref_name");
  const cases: Array<[string, string[], string]> = [
    ["an unknown expression in GITHUB_ENV", ["- run: echo \"V=" + REF + "\" >> $GITHUB_ENV"], toEnv],
    ["an unknown expression in GITHUB_PATH", ["- run: echo \"/x/" + REF + "\" >> $GITHUB_PATH"], toEnv],
    ["through a variable", ["- run: |", "    v=" + REF, "    w=x-$v", "    echo V=$w >> $GITHUB_ENV"], toEnv],
    ["through a function", ["- run: |", "    put() { echo V=$1 >> $GITHUB_ENV; }", "    put " + REF], toEnv],
    ["in a block", ["- run: |", "    {", "      echo V=" + REF, "    } >> $GITHUB_ENV"], toEnv],
    ["in a here-document", ["- run: |", "    cat >> $GITHUB_ENV <<EOF", "    V=" + REF, "    EOF"], toEnv],
    ["through the step's env", ["- run: echo V=$R >> $GITHUB_ENV", "  env:", "    R: " + REF], toEnv],
    ["a secret of the step's env", ["- run: echo V=$K >> $GITHUB_ENV", "  env:", "    K: " + X("secrets.K")], toEnv],
    ["a secret in the commands", ["- run: echo V=" + X("secrets.K") + " >> $GITHUB_ENV"], toEnv],
    ["a variable only GitHub sets", ["- run: echo V=$GITHUB_REF_NAME >> $GITHUB_ENV"], toEnv],
    ["read by its bare name", ["- run: echo V=$(printenv GITHUB_REF) >> $GITHUB_ENV"], toEnv],
    ["through printf -v", ["- run: printf -v v %s " + REF + "; echo V=$v >> $GITHUB_ENV"], toEnv],
    ["through another name of the file", ["- run: f=$GITHUB_ENV; echo V=" + REF + " >> $f"], toEnv],
    ["anywhere in a script that writes GITHUB_ENV", ["- run: |", "    echo " + REF, "    echo V=1 >> $GITHUB_ENV"], toEnv],
    ["a git checkout of an unknown name", ["- run: git checkout " + REF], code],
    ["a git restore from an unknown name", ["- run: git restore --source=" + REF + " a.ts"], code],
    ["a checkout of another ref", ["- uses: actions/checkout@v4", "  with:", "    ref: other"], "checks out another ref (other)"],
    ["a checkout of an unknown ref", ["- uses: actions/checkout@v4", "  with:", "    ref: " + X("vars.R")], "checks out an unknown ref"],
  ];
  test.each(cases)("%s, before it and inside it", (_name, step, reason) => {
    const before = derive(job([...step, ...USE, ...END]), composite(...sh("echo hi")));
    expect(before?.steps[1]).toMatchObject({ outcome: "skipped", detail: "local action ./act comes after step 1, which " + reason });
    const inside = derive(job([...USE, ...END]), composite(...sh("echo half-ran"), ...step.map((line) => line.replace("- run:", "- shell: bash\n      run:"))));
    expect(inside?.steps[0]).toMatchObject({ outcome: "skipped", detail: "local action ./act: step 2 " + reason });
    expect(inside?.script).not.toContain("half-ran\n");
  });

  test.each([
    ["a known value", "- run: echo V=" + X("github.sha") + "-$GITHUB_SHA-$SECONDS >> $GITHUB_ENV"],
    ["an unknown value in a step that hands nothing on", "- run: echo " + REF],
    ["a git checkout of a fixed name", "- run: git checkout -b work || true"],
  ])("%s does not stop it", (_name, step) => {
    expect(derive(job([step, ...USE, ...END]), composite(...sh("echo hi")))?.steps[1]?.outcome).toBe("run");
  });

  test("a local action that stays out for it keeps the next one out too", () => {
    const derived = derive(job([...USE, "- uses: ./deep", ...END]), composite(...sh("echo V=$GITHUB_REF >> $GITHUB_ENV")));
    expect(derived?.steps.map((step) => step.outcome)).toEqual(["skipped", "skipped", "run"]);
  });

  test("a long script is judged at once", () => {
    const chain = Array.from({ length: 2000 }, (_, i) => `    v${i + 1}=$v${i}`);
    const started = performance.now();
    derive(job(["- run: |", "    v0=$GITHUB_REF; f() { :; }", ...chain, ...USE, ...END]), composite(...sh("echo hi")));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("nested actions that grow past the script limit stop early, and the job runs without them", () => {
    const uses = (dir: string): string => composite(...Array.from({ length: 200 }, () => "- uses: ./" + dir));
    const started = performance.now();
    const derived = deriveFromSources([{ path: ".github/workflows/ci.yml", text: job(["- uses: ./a", ...END]) }], { sha: "a".repeat(40), repository: "acme/app", actions: { a: uses("b"), b: uses("c"), c: composite(...Array.from({ length: 200 }, () => sh("echo x")).flat()) } });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(derived?.steps.map((step) => step.outcome)).toEqual(["skipped", "run"]);
  });

  test.each([
    ["a docker action", "runs:\n  using: docker\n  image: Dockerfile", "is not a composite action"],
    ["an action.yml the parser rejects", "x: &a 1\n" + composite(...sh("exit 9")), "has an action.yml the runner cannot parse"],
    ["an action that uses itself", composite("- uses: ./act"), ""],
  ])("%s", (_name, action, reason) => {
    const { status, out } = run(job([...USE, ...END]), action);
    expect(status, out).toBe(0);
    expect(out).toContain(reason || "is nested too deeply");
    expect(out).toContain("\ntests-ran\n");
  });
});
