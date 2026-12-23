import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ONLY_SENDING } from "../src/batch-job.ts";
import { actionSends, deliveryOf, NEVER_SENDS, pushedRefs } from "../src/delivery.ts";
import { withNote } from "../src/job.ts";
import { gapReport } from "../src/run-gaps.ts";
import { deriveFromSources, hasDeployment } from "../src/workflow.ts";
import { listWorkflowJobs } from "../src/workflow-jobs.ts";

const CTX = { sha: "a".repeat(40), repository: "o/r" };
const sources = (jobs: string) => [{ path: ".github/workflows/ci.yml", text: `on: push\njobs:\n${jobs}` }];
const derive = (jobs: string, actions?: Record<string, string>) => deriveFromSources(sources(jobs), { ...CTX, actions });
/** A step is a command, or an action when it starts with `uses `. */
const step = (text: string): string => (text.startsWith("uses ") ? `      - uses: ${text.slice(5)}\n` : `      - run: ${JSON.stringify(text)}\n`);
const job = (id: string, steps: readonly string[], extra = ""): string => `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps.map(step).join("")}`;

describe("what a run step sends out", () => {
  test.each([
    "git push", "git push origin main --tags", "git -C site push", "git commit -m x && git push", "if ! git push; then exit 1; fi", "for i in 1 2; do git push && break; done", "sudo git push", "bash -c 'git push'", "bash <<'EOF'\ngit push\nEOF", "echo x | xargs git push",
    "npm publish --access public", "timeout 60 npm publish", "env -u A -u B npm publish", "pnpm -r publish", "pnpm --filter app publish", "yarn npm publish", "yarn workspace app publish", "pnpm changeset publish", "npx semantic-release", "npx --yes gh-pages -d dist", "npx surge dist", "yarn deploy", "npm run deploy:prod", "npm run docs:deploy", "npm run release",
    "twine upload dist/*", "python3 -m twine upload dist/*", "uv run --with twine twine upload dist/*", "python setup.py sdist upload", "uv publish", "cargo publish", "cargo +stable publish", "gem push x.gem", "mvn -B deploy", "./gradlew :lib:publish", "dotnet nuget push x.nupkg",
    "docker push a/b", "docker buildx build --push .", "docker compose push", "docker push a/tests", "helm push x.tgz oci://r", "kubectl apply -f k8s/", "terraform apply -auto-approve", "aws s3 sync dist s3://bucket", 'aws s3 sync dist "$BUCKET"', "gcloud run deploy app", "vercel --prod",
    "gh release create v1", "gh -R o/r release upload v1 x", "gh pr create --fill", "gh actions-cache delete $k -R o/r --confirm", "gh cache delete --all", "gh api -X POST repos/o/r/dispatches", "gh api repos/o/r/issues -f title=x",
    'curl -fsS -X POST "$HOOK"', "curl -d '{}' https://example.com/hook", "rsync -a dist/ user@example.com:/srv", "scp x user@example.com:", "ssh user@example.com ./up", "./deploy.sh", "bash scripts/release.sh", "bash -eu scripts/deploy.sh prod", "python tools/publish.py", "make publish", "make docker-push",
  ])("something: %s", (run) => {
    expect(deliveryOf(run, {})).toBe("only");
  });

  test.each([
    "bash -n scripts/release.sh", "sh -n deploy.sh", "bash tests/release.sh", "./surge -u C6H6", "bun scripts/release-workflow-policy.mjs", "shellcheck scripts/release.sh", "node --check scripts/deploy.js", "./etc/scripts/release.sh get_version", "bash scripts/release.sh --help",
    "npm publish --dry-run", "cargo publish --dry-run", "cargo publish -n", "git push --dry-run", "goreleaser release --snapshot --clean", "npx semantic-release --dry-run", "make -n publish", "cargo release patch",
    "docker build -t a .", "docker build --tag deploy .", "docker buildx build -t a .", "docker push localhost:5000/a", "npm publish --registry http://localhost:4873", "git push ../remote.git main", "curl -X POST http://localhost:3000/login", "curl -d x http://web:8000/", "URL=http://localhost:3000\ncurl -X POST $URL/login",
    "# git push\nnpm test", 'echo "git push"', "echo 'run npm publish'", "cat <<EOF\ngit push\nEOF", "python - <<'PY'\ngit push\nPY", "git commit -m 'git push'", "grep -r 'npm publish' docs",
    "npm run test-deploy", "make test-deploy", "pytest tests/test_deploy.py", "npm test", "npm ci", "npm install -g vercel", "pip install twine", "npm run build:release", "npm run release:notes", "./gradlew publishToMavenLocal", "./gradlew assembleRelease", "sbt publishLocal", "mvn test -Dtest=PublishTest", "cargo test --release", "make release",
    "git fetch --tags", "git config push.default simple", "git stash push", "twine check dist/*", "terraform plan", "helm lint chart", "kubectl version --client", "aws s3 cp s3://bucket/x .", "scp user@example.com:x .", "gh release view v1", "gh release download v1", "gh api -X GET repos/o/r/pulls -f state=open", "gh api graphql -f query='query { viewer { login } }'",
  ])("nothing: %s", (run) => {
    expect(deliveryOf(run, {})).toBe("none");
  });

  test.each(["npm test && npm publish", "pytest\ntwine upload dist/*", "go test ./... && git push", "make test publish", "task deploy-and-test-apps", "bash -c 'npm test && npm publish'"])("something, together with tests: %s", (run) => {
    expect(deliveryOf(run, {})).toBe("with-tests");
  });

  test("aws s3 finds where a copy goes, wherever options with a value stand", () => {
    for (const run of [
      "aws s3 cp index.html s3://bucket/index.html --content-type text/html", "aws s3 cp --content-type text/html index.html s3://bucket/", "aws s3 sync dist s3://bucket --delete --metadata-directive REPLACE --cache-control max-age=60",
      "aws --region eu-west-1 s3 cp --recursive dist s3://bucket --sse", "aws s3 cp --sse AES256 x s3://bucket/x > /dev/null", "aws s3 mv x \"$BUCKET\" --storage-class STANDARD_IA", "cat x | aws s3 cp - s3://bucket/x --content-type text/plain",
    ]) expect(deliveryOf(run, {}), run).toBe("only");
    for (const run of ["aws s3 cp s3://bucket/x x --request-payer requester", "aws s3 cp s3://bucket/x - --region eu-west-1", "aws s3 sync --exclude 's3://*' s3://bucket dist --quiet"]) expect(deliveryOf(run, {}), run).toBe("none");
  });

  test("a request beside tests is a part of them", () => {
    expect(deliveryOf('curl -X POST "$API/reset"\nnpm test', {})).toBe("none");
  });

  test("a command and an address from the environment", () => {
    expect(deliveryOf("$CMD", { CMD: "npm publish" })).toBe("only");
    expect(deliveryOf("$CMD", { CMD: "npm run lint" })).toBe("none");
    expect(deliveryOf("curl -X POST $URL/x", { URL: "http://localhost:80" })).toBe("none");
    expect(deliveryOf('echo "$NOTES"', { NOTES: 'x"; git push; "' })).toBe("none");
  });

  test.each<[string, string | undefined, boolean]>([
    ["softprops/action-gh-release@v2", undefined, true], ["pypa/gh-action-pypi-publish@release/v1", undefined, true], ["actions/deploy-pages@v4", undefined, true], ["peaceiris/actions-gh-pages@v4", undefined, true],
    ["docker/build-push-action@v6", "true", true], ["docker/build-push-action@v6", "false", false], ["docker/build-push-action@v6", undefined, false],
    ["pozetroninc/github-action-get-latest-release@v0.8.0", undefined, false], ["robinraju/release-downloader@v1", undefined, false], ["re-actors/alls-green@release/v1", undefined, false], ["actions/setup-node@v4", undefined, false],
  ])("the action %s with push: %p", (uses, push, expected) => {
    expect(actionSends(uses, push)).toBe(expected);
  });

  test("the branches and tags a push certainly names", () => {
    expect(pushedRefs("git push origin HEAD:refs/heads/data\ngit push -f origin +v1 main:site")).toEqual(["data", "v1", "site"]);
    expect(pushedRefs('git push; git push origin; git push origin HEAD "$TAG" v-$N; git push origin --delete old; git push origin \'refs/*\'')).toEqual([]);
  });
});

/** Runs the derived job with stand-ins for its programs, each a shell script by name. */
function run(steps: readonly string[], programs: Record<string, string> = {}): { code: number | null; log: string; report: ReturnType<typeof gapReport> } {
  const derived = derive(job("test", steps)) ?? expect.unreachable("no job");
  const dir = mkdtempSync(join(tmpdir(), "openci-delivery-"));
  try {
    for (const [name, script] of Object.entries({ pytest: "echo '== 3 passed in 0.10s =='", twine: "echo SENT", ...programs })) writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const done = Bun.spawnSync(["bash", "-c", derived.script.replace("RUNNER_TEMP=/root/runner-temp", `RUNNER_TEMP=${dir}`)], { cwd: dir, env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
    const log = done.stdout.toString();
    return { code: done.exitCode, log, report: gapReport(done.exitCode === 0 ? "passed" : "failed", log, derived.gaps) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Stands in for a program that prints these lines and exits. */
const says = (code: number, ...lines: string[]): string => `cat <<'EOF'\n${lines.join("\n")}\nEOF\nexit ${code}`;

describe("a job with tests and a publishing step", () => {
  test("runs its tests and what comes after, and reports the step it left out", () => {
    const { code, log, report } = run(["pytest -q", "twine upload dist/*", "uses softprops/action-gh-release@v2", "echo after"]);
    expect(code).toBe(0);
    expect(log).toContain("3 passed");
    expect(log).toContain("\nafter\n");
    expect(log).not.toContain("SENT");
    expect(report).toEqual({ leftOut: [`step 2: twine upload dist/* - ${NEVER_SENDS}`, `step 3: softprops/action-gh-release@v2 - ${NEVER_SENDS}`], leftOutTotal: 2, notCode: null });
  });

  const GO_BUILD = says(1, "# example.com/m [example.com/m.test]", "./a_test.go:6:12: undefined: Missing", "FAIL\texample.com/m [build failed]", "FAIL");
  test.each<[string, string[], Record<string, string>]>([
    ["Go tests that do not compile", ["git push origin HEAD:refs/heads/data", "go test ./..."], { go: GO_BUILD }],
    ["a test command that prints no count", ["git push origin HEAD:refs/heads/data", "node check.js"], { node: says(1, "sum is wrong") }],
    ["a test command that prints nothing", ["twine upload dist/*", "./check"], { check: "exit 1" }],
    ["a test after an action that only reads releases", ["uses pozetroninc/github-action-get-latest-release@v0.8.0", "node check.js"], { node: says(1, "sum is wrong") }],
    ["another branch that is missing", ["git push origin data", "git fetch origin other"], { git: says(128, "fatal: couldn't find remote ref other") }],
    ["a branch whose name is not certain", ['git push origin "$BRANCH"', "git fetch origin data"], { git: says(128, "fatal: couldn't find remote ref data") }],
    ["the branch is missing, and a check after it fails", ["git push origin data", "git fetch origin data || true; ./check"], { git: says(128, "fatal: couldn't find remote ref data"), check: "exit 1" }],
    ["the same, and that check has git's exit code and says something", ["git push origin data", "git fetch origin data || true; ./check"], { git: says(128, "fatal: couldn't find remote ref data"), check: says(128, "sum is wrong") }],
    ["the branch is missing after a test that failed and was passed over", ["git push origin data", "./check || true", "git fetch origin data"], { git: says(128, "fatal: couldn't find remote ref data"), check: says(1, "1 failed") }],
    ["the branch is missing before the push", ["git fetch origin data", "git push origin data"], { git: says(128, "fatal: couldn't find remote ref data") }],
  ])("a failure stays a failure: %s", (_, steps, programs) => {
    const { code, report } = run(["pytest -q", ...steps], programs);
    expect(code).not.toBe(0);
    expect(report.notCode).toBeNull();
    // The check names the left-out step beside the failure (server/activity.ts, scopeNote).
    if (!steps[0]!.startsWith("git fetch")) expect(report.leftOut[0]).toStartWith("step 2: ");
  });

  test.each([["git fetch origin refs/heads/data", "fatal: couldn't find remote ref refs/heads/data"], ["git clone -b data x y", "fatal: Remote branch data not found in upstream origin"]])("a failure is ours when git misses the branch the step would have pushed: %s", (command, message) => {
    const { log, report } = run(["pytest -q", "git push origin HEAD:refs/heads/data", command], { git: says(128, message) });
    expect(log).toContain("[openci] step 3 failed (exit 128)");
    expect(report.notCode).toBe("step 3 needs data, and OpenCI left out step 2 (git push origin HEAD:refs/heads/data), which pushes it");
  });

  test("not when GitHub may have passed over the push as well", () => {
    const text = sources(job("test", ["pytest", "git fetch origin data"]).replace("      - run: \"git", "      - run: git push origin data\n        if: github.ref == 'refs/heads/main'\n      - run: \"git"));
    const { gaps } = deriveFromSources(text, CTX) ?? expect.unreachable("no job");
    const log = "[openci] step 1: pytest\n[openci] step 2: git push origin data - skipped: x\n[openci] step 3: git fetch origin data\nfatal: couldn't find remote ref data\n[openci] step 3 failed (exit 128)\n";
    expect(gaps.leftOut.map(({ step }) => step)).toEqual(["2"]);
    expect(gapReport("failed", log, gaps).notCode).toBeNull();
  });

  test("a long list of left-out steps never hides the one that publishes", () => {
    const steps = Array.from({ length: 30 }, (_, i) => ({ step: String(i + 1), name: "x".repeat(80), reason: "unsupported action", sets: [], ...(i === 29 ? { pushes: [] } : {}) }));
    const log = steps.map(({ step }) => `[openci] step ${step}: x - skipped: y\n`).join("");
    const { leftOut, leftOutTotal } = gapReport("failed", log, { leftOut: steps, blanked: [], own: [] });
    expect(leftOutTotal).toBe(30);
    expect(leftOut[0]).toStartWith("step 30: ");
  });

  test("a publishing step inside a local action is left out alone", () => {
    const act = "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: npm test\n    - shell: bash\n      run: npm publish\n";
    expect(derive(job("test", ["uses ./act"]), { act })?.gaps.leftOut).toMatchObject([{ step: "1.2", reason: NEVER_SENDS }]);
    // The job does not run without the action either, which would hide its tests.
    expect(derive(job("test", ["uses ./act", "npm run lint"]), { act: act.replace("run: npm test", "run: npm test && npm publish") })).toBeNull();
  });
});

describe("a job that is there to publish or deploy", () => {
  const PUSH = "git push origin main";
  test.each<[string, string]>([
    ["only a push", job("deploy", ["uses actions/checkout@v4", PUSH])],
    ["a push with an ordinary name", job("site", ["git add -A; git commit -m x", PUSH])],
    ["installing and publishing", job("npm", ["npm ci", "npm publish"])],
    ["a deploy action alone", job("pages", ["mkdir -p out", "uses actions/deploy-pages@v4"])],
    ["a build that its name calls a part of the deployment", job("publish", ["npm run build", "npm publish"])],
    ["name, environment and steps say so, whatever else it does", job("publish", ["python -m unittest", PUSH], "    environment:\n      name: github-pages\n")],
    ["an environment and nothing that checks the code", job("site", ["echo up"], "    environment: production\n")],
    ["tests and publishing in one step", job("all", ["npm test && npm publish"])],
  ])("is not chosen: %s", (_, jobs) => {
    expect(derive(jobs)).toBeNull();
    expect(hasDeployment(sources(jobs), CTX)).toBe(true);
    expect(derive(jobs + job("docs", ["./docs.sh"]))?.job).toBe("docs");
    const [entry] = listWorkflowJobs(sources(jobs), { ...CTX, event: { action: "opened", headRef: "x", baseRef: "main", changedFiles: null }, maxJobs: 9 });
    expect(entry?.verdict).toMatchObject({ kind: "not-run", code: "deploy" });
  });

  test.each<[string, string, string[]]>([
    ["tests in an environment", job("integration", ["npm test"], "    environment: staging\n"), []],
    ["tests in an environment beside a push", job("integration", ["npm test", PUSH], "    environment: staging\n"), ["2"]],
    ["tests in a job named deploy", job("deploy", ["npm test", PUSH]), ["2"]],
    ["a build beside a deployment", job("build-and-deploy", ["npm run build", PUSH]), ["2"]],
    ["a name that says it is no release", job("diagnose", ["./diagnose.sh"], "    name: diagnostics only (not a release gate)\n"), []],
    ["test-deploy", job("test-deploy", ["npm run test-deploy"]), []],
    ["a dry run", job("test", ["npm test", "npm publish --dry-run"]), []],
    ["a delivery name and no step that sends", job("release", ["make release"]), []],
  ])("is chosen: %s", (_, jobs, leftOut) => {
    expect(derive(jobs)?.gaps.leftOut.map(({ step }) => step)).toEqual(leftOut);
    expect(hasDeployment(sources(jobs), CTX)).toBe(false);
  });

  test("tests whose command comes from the environment or the matrix keep the job", () => {
    const filled: [string, string][] = [["$CMD", "    env:\n      CMD: npm test\n"], ["${{ env.CMD }}", "    env:\n      CMD: npm test\n"], ["${{ matrix.cmd }}", "    strategy:\n      matrix:\n        cmd: [npm test]\n"]];
    for (const [command, extra] of filled) {
      expect(derive(job("deploy", [command, PUSH], extra))?.gaps.leftOut.map(({ step }) => step), command).toEqual(["2"]);
      expect(derive(job("deploy", [command, PUSH], extra.replace("npm test", "npm run bundle"))), command).toBeNull();
    }
  });

  test("a job that loses its tests for another reason is not called a deployment", () => {
    for (const jobs of [job("test", ["npm test -- --key ${{ secrets.KEY }}", PUSH]), job("e2e", ["uses acme/run-e2e@v1", "echo done"], "    environment: staging\n")]) expect(hasDeployment(sources(jobs), CTX)).toBe(false);
  });

  test("a job that says it is no release is not ranked as one", () => {
    expect(derive(job("diagnose", ["./diagnose.sh"], "    name: diagnostics only (not a release gate)\n") + job("release", ["make release"]))?.job).toBe("diagnose");
  });

  test("the note for it is whole and begins as the server reads it", () => {
    const { log } = withNote("error", "", ONLY_SENDING);
    expect(log).toBe(`[openci-runner] ${ONLY_SENDING}\n`);
    expect(ONLY_SENDING).toStartWith("no-tests: nothing was run: these workflows only deploy, publish or release");
  });
});
