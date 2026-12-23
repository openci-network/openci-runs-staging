import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { chooseCommand, deriveCommand, OPENCI_YML, type DerivedCommand } from "./command.ts";
import { budgetSpent, type JobBudget } from "./budget.ts";
import { runCommandJob } from "./command-job.ts";
import type { BatchConfig } from "./config.ts";
import { toJobResult, withNote, type JobResult } from "./job.ts";
import { canonicalMatrix, jobKeyHash, type JobInput } from "./job-input.ts";
import { detectProject, passedTests, type TestPlan } from "./project.ts";
import { freeDiskBytes, runInSandbox, type SandboxRequest } from "./sandbox.ts";
import { scanTree } from "./scan.ts";
import { fetchArchive, parseRepoRef, SourceError, type RepoRef } from "./source.ts";
import { RUNTIME_SPECS, toolchainFor } from "./toolchain.ts";
import { shellCommands } from "./shell-words.ts";
import { hasTestCommand, templateCanTest } from "./test-evidence.ts";
import { listTree, readTreeText, type TreeFile } from "./tree.ts";
import { gapReport, type Gaps } from "./run-gaps.ts";
import { clipScopeName, countTests, runScope, type RunScope } from "./run-scope.ts";
import { analyzeJob, deriveSparseWorkflow, hasDeployment, hasOtherLocalAction, matrixBudget, matrixPlan, MAX_WORKFLOW_BYTES, SPARSE_DETAIL, stepCommands, WORKFLOW_PATH, workflowActions, workflowSources, type DerivedContext, type DerivedWorkflow } from "./workflow.ts";
import { jobEntryName } from "./workflow-jobs.ts";
import { asObj, parseYaml, type Obj } from "./yaml.ts";

export interface BatchRequest {
  ref: RepoRef;
  timeoutSec: number;
  /** Command the caller sent with the dispatch; it wins over `.openci.yml`. */
  command?: string | null;
  /** One exact workflow job and matrix combination sent with the dispatch; no fallback when set. */
  job?: JobInput | null;
}

export const BATCH_USAGE = "usage: bun src/batch.ts owner/repo SHA timeoutSec";

export function parseBatchArgs(argv: readonly string[], maxTimeoutSec: number): BatchRequest {
  const [repo, sha, timeout, ...extra] = argv;
  if (repo === undefined || sha === undefined || timeout === undefined || extra.length > 0) throw new SourceError(BATCH_USAGE);
  const timeoutSec = /^[0-9]{1,6}$/.test(timeout) ? Number(timeout) : 0;
  if (timeoutSec < 1 || timeoutSec > maxTimeoutSec) throw new SourceError(`timeoutSec must be an integer in 1..${maxTimeoutSec}`);
  return { ref: parseRepoRef(repo, sha), timeoutSec };
}

/** Seconds the tests may run once the source is on disk: a slow download eats test time instead of overrunning the job. */
export function testTimeoutSec(requestedSec: number, jobBudgetSec: number, elapsedSec: number): number {
  return jobBudgetSec > 0 ? Math.min(requestedSec, Math.floor(jobBudgetSec - elapsedSec)) : requestedSec;
}

export const NO_LAYOUT = "no-tests: nothing to run. Add .openci.yml with `command: <shell command>` at the repository root (auto-detection needs go.mod, package.json/Python tests, a Makefile test target, or a repo workflow)";

/** The server reads how this begins (noTestsNote in server/activity.ts). */
export const ONLY_SENDING = "no-tests: nothing was run: these workflows only deploy, publish or release, which OpenCI never does. To run tests, add .openci.yml with `command: <shell command>` at the repository root";

/** The job log only hints that Go may have refused the offline template; Go itself is asked in a second, project-free listing. */
const GO_REFUSAL_HINT = /module lookup disabled by GOPROXY=off|missing go\.sum entry|requires go >= /;
/** go list -e prints only Go's structured Error.Err values, quoted; project filenames, //line directives and test output never enter these lines. */
const GO_PROBE_OFFLINE = /^ERR:"(?:[A-Za-z0-9][A-Za-z0-9._~!/-]*@v[0-9][^\s:"]*: )?(?:module lookup disabled by GOPROXY=off|missing go\.sum entry (?:for (?:module|go\.mod file)|needed to verify package)\b)/m;
const GO_PROBE_FILTER = '{{if .Error}}ERR:{{printf "%q" .Error.Err}}\n{{end}}';
export const NEEDS_DOWNLOADS = "no supported test layout: dependencies must be downloaded, which the offline template does not do yet";

/** Go refuses a go.mod or go.work that asks for a newer Go than the pinned offline toolchain before running any test. */
const GO_TOOLCHAIN_TOO_NEW = /^go: go\.(?:mod|work) requires go >= \S+ \(running go [^;]+; GOTOOLCHAIN=local\)$/m;
export const NEEDS_NEWER_GO = "no supported test layout: go.mod or go.work requires a newer Go than the offline template's pinned toolchain";

/** Ask Go's own loader in a separate listing whether it refused offline dependencies; project output and filenames cannot choose this verdict. */
async function goProbeRefusal(
  sandbox: Parameters<typeof runInSandbox>[0],
  plan: TestPlan,
  job: Pick<SandboxRequest, "srcDir" | "statusFile" | "timeoutSec" | "signal"> & { budget?: JobBudget },
  startedAt: number,
): Promise<"downloads" | "newer-go" | null> {
  if (job.signal?.aborted || job.budget?.signal.aborted) return null;
  // The probe shares the job's time budget with the failed run; it never starts another 30s once the job is out of time.
  const remaining = Math.min(job.timeoutSec - (performance.now() - startedAt) / 1000, job.budget ? job.budget.remainingSec() : Infinity, 30);
  const timeoutSec = Math.floor(remaining);
  if (timeoutSec < 1) return null;
  const probe = await runInSandbox(sandbox, {
    srcDir: job.srcDir,
    statusFile: `${job.statusFile}.probe`,
    argv: [plan.argv[0]!, "list", "-e", "-deps", "-test", "-f", GO_PROBE_FILTER, "./..."],
    timeoutSec,
    signal: job.signal,
    deadline: job.budget?.signal,
  });
  if (probe.outcome !== "exited") return null;
  if (GO_TOOLCHAIN_TOO_NEW.test(probe.log)) return "newer-go";
  if (GO_PROBE_OFFLINE.test(probe.log)) return "downloads";
  return null;
}

/** The build or tests ran out of memory on this runner: an OpenCI capacity limit, shown gray; the seconds that ran are charged. */
export const NEEDS_BIGGER = "no supported test layout: needs a bigger runner (the build ran out of memory on this one)";

const GB = 1024 ** 3;
const RUST_COMMAND = /\b(?:cargo|rustup)\b/;
const RUST_PROGRAM = /^(?:.*\/bin\/)?(?:cargo|rustup)$/;
const RUSTUP_INSTALLER = /^https:\/\/sh\.rustup\.rs\b/;
/** Programs that start the one named in their words. For any other program such a word is a value, as in pytest -k cargo. */
const STARTS_ANOTHER = /^(?:sudo|env|exec|time|timeout|nice|nohup|xargs|xvfb-run|nix|mise|docker)$/;
const callsRust = ([program, ...args]: readonly string[]): boolean =>
  RUST_PROGRAM.test(program!) ||
  (STARTS_ANOTHER.test(program!) && args.some((word) => RUST_PROGRAM.test(word))) ||
  (/^(?:curl|wget)$/.test(program!) && args.some((word) => RUSTUP_INSTALLER.test(word))) ||
  (/^(?:ba)?sh$/.test(program!) && args.some((word, i) => /^-\w*c$/.test(args[i - 1] ?? "") && shellCommands(word).some(callsRust)));

/** Whether the job itself runs cargo or rustup. A derived script also holds the runner's own text, which names both, so only its steps are read. */
const runsRust = (command: string): boolean => stepCommands(command)?.some(callsRust) ?? RUST_COMMAND.test(command);

/**
 * Free disk a job needs before it starts: room for installed packages, the source with its build output, and a Rust toolchain and target directory.
 * A sparse job has no files yet: the runner stopped reading the archive, and the job fetches only the paths it names, so its steps alone decide.
 */
export function requiredDiskBytes(command: string, files: readonly TreeFile[], sourceBytes: number): number {
  const rust = runsRust(command) || files.some(({ path }) => path === "Cargo.toml");
  return 2 * GB + 2 * sourceBytes + (rust ? 8 * GB : 0);
}

// The site shows its own text for a reason that starts with "no supported test layout" (memory or label advice), and any other reason as it is.
const NOT_ENOUGH_DISK = "not enough free disk on this OpenCI runner";
export const DISK_FILLED = `${NOT_ENOUGH_DISK} (it filled up during the run)`;
export const tooLittleDisk = (needed: number, free: number): string => `${NOT_ENOUGH_DISK} (the job needs about ${Math.ceil(needed / GB)} GB, this one has ${(free / GB).toFixed(1)} GB)`;

/** The runner host refuses user namespaces (for example Ubuntu's AppArmor restriction), so the job's own sandbox never started. A repository's sandbox failing inside a started job is an ordinary test failure. */
export const NO_NESTED_SANDBOX = "no supported test layout: this runner cannot start a sandbox for the job (user namespaces are blocked on the host)";

/**
 * A non-passing result the runner observed hitting a memory, disk or nested-userns limit is our limit, not the project's tests.
 * A memory limit keeps its marker so billing can charge the seconds that ran; disk and nested-userns stay unbilled.
 */
export function outOfMemory(result: JobResult): JobResult {
  if (result.status === "passed") return result;
  if (result.limit === "memory") return { ...withNote("error", result.log, NEEDS_BIGGER), limit: "memory" };
  if (result.limit === "disk") return withNote("error", result.log, DISK_FILLED);
  if (result.limit === "nested-userns") return withNote("error", result.log, NO_NESTED_SANDBOX);
  return result;
}

/** The job may leave directories it made unreadable or read-only in the writable root and source copy. */
function removeJobDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    const reopen = (path: string): void => {
      chmodSync(path, 0o700);
      for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) reopen(join(path, entry.name));
    };
    reopen(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runProject(
  cfg: BatchConfig,
  plan: TestPlan,
  root: string,
  job: Pick<SandboxRequest, "srcDir" | "statusFile" | "timeoutSec" | "signal"> & { budget?: JobBudget },
): Promise<JobResult> {
  const { budget, ...sandboxJob } = job;
  // Setup, prlimit and the test run all count against the job budget, as in command mode.
  // The worker signal and the budget deadline reach the sandbox separately so budget expiry is a timeout, not an abort.
  const sandbox = { bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits, toolchain: toolchainFor(plan.ecosystem, root, cfg.limits) };
  const started = performance.now();
  const sandboxResult = await runInSandbox(sandbox, { ...sandboxJob, argv: plan.argv, deadline: budget?.signal });
  if (sandboxResult.outcome === "timeout" && sandboxResult.childStarted === false && budget?.signal.aborted) {
    return budgetSpent(budget.totalSec, budget.totalSec - budget.remainingSec(), "setting up and running the tests");
  }
  const result = toJobResult(sandboxResult, job.timeoutSec, cfg.limits.memoryBytes);
  const passed = passedTests(plan.ecosystem, result.log);
  if (result.status === "passed" && passed !== null && passed < 1) return withNote("failed", result.log, "no passing tests were executed");
  // Only a run that ended by itself is read for Go's refusals; what the runner stopped (memory, time, output) keeps that verdict whatever the log says.
  if (sandboxResult.outcome === "exited" && result.status === "failed" && plan.ecosystem === "go" && GO_REFUSAL_HINT.test(result.log)) {
    const refusal = await goProbeRefusal(sandbox, plan, job, started);
    if (refusal === "downloads") return withNote("error", result.log, NEEDS_DOWNLOADS);
    if (refusal === "newer-go") return withNote("error", result.log, NEEDS_NEWER_GO);
  }
  return result;
}

interface GivenJobRun {
  derived: DerivedWorkflow;
  matrix: Obj;
  name: string;
}

type GivenJobResult = { ok: true; run: GivenJobRun } | { ok: false; message: string };

const clipText = (value: string, max: number): string => Array.from(value.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, max).join("");
const shown = (value: string): string => JSON.stringify(clipText(value, 80));

function deriveGivenJob(srcDir: string, files: readonly TreeFile[], input: JobInput, ctx: DerivedContext): GivenJobResult {
  if (!files.some(({ path }) => path === input.file)) {
    return { ok: false, message: `job_b64: workflow file ${shown(input.file)} is not in the commit` };
  }
  const file = shown(input.file);
  const jobId = shown(input.job);
  const noScript = (detail = ""): GivenJobResult => ({ ok: false, message: `job_b64: no script could be derived for job ${jobId} in ${file}${detail}` });
  const text = readTreeText(srcDir, input.file, MAX_WORKFLOW_BYTES);
  if (text === null) return noScript(": workflow file is too large");
  let workflow: Obj | null;
  try {
    workflow = asObj(parseYaml(text));
  } catch {
    return noScript(": workflow file could not be read");
  }
  if (!workflow) return noScript(": workflow file is not a mapping");
  const jobs = asObj(workflow.jobs);
  if (!jobs || !Object.hasOwn(jobs, input.job)) {
    return { ok: false, message: `job_b64: job ${jobId} is not in ${file}` };
  }
  const job = asObj(jobs[input.job]);
  if (!job) return noScript(": job is not a mapping");
  const plan = matrixPlan(job, matrixBudget());
  if (plan.kind === "too-large") {
    return { ok: false, message: `job_b64: matrix for job ${jobId} in ${file} is too large to expand` };
  }
  if (plan.kind === "invalid") return noScript(`: ${plan.reason}`);
  const wanted = canonicalMatrix(input.matrix);
  const index = plan.combos.findIndex((combo) => canonicalMatrix(combo) === wanted);
  if (index < 0) {
    return { ok: false, message: `job_b64: matrix ${clipText(wanted, 120)} is not a combination of job ${jobId} in ${file}` };
  }
  const matrix = plan.combos[index] as Obj;
  const shownValues = plan.shown[index] ?? matrix;
  const analysis = analyzeJob({ file: input.file, id: input.job, job, workflow, matrix }, { ...ctx, actions: workflowActions(srcDir, files) });
  if (analysis.delivery) return { ok: false, message: ONLY_SENDING };
  if (!analysis.derived) return noScript();
  let name: string;
  try {
    name = jobEntryName({ id: input.job, job }, matrix, shownValues, ctx);
  } catch {
    name = input.job;
  }
  return { ok: true, run: { derived: analysis.derived, matrix, name } };
}

function jobScope(run: GivenJobRun): RunScope {
  return {
    ran: clipScopeName(run.name) || clipScopeName(run.derived.job) || "job",
    jobs: 1,
    total: 1,
    more: false,
    notRun: [],
    jobKey: jobKeyHash(run.derived.file, run.derived.job, run.matrix),
  };
}

export async function runBatchJob(cfg: BatchConfig, req: BatchRequest, signal?: AbortSignal): Promise<JobResult> {
  let jobDir: string | undefined;
  let scanNote = "";
  // What the runner chose by itself; a command of the caller or of .openci.yml says on its own what to run.
  let chosen: RunScope | null = null;
  let gaps: Gaps | null = null;
  const noted = (r: JobResult): JobResult => ({
    ...r,
    log: scanNote + r.log,
    ...(chosen && r.status !== "error" ? { scope: { ...chosen, tests: countTests(r.log), ...(gaps ? gapReport(r.status, r.log, gaps) : {}) } } : {}),
  });
  const started = performance.now();
  const elapsedSec = (): number => (performance.now() - started) / 1000;
  const budget: JobBudget | undefined =
    cfg.jobBudgetSec > 0
      ? { signal: AbortSignal.timeout(cfg.jobBudgetSec * 1000), remainingSec: () => cfg.jobBudgetSec - elapsedSec(), totalSec: cfg.jobBudgetSec }
      : undefined;
  try {
    const dir = (jobDir = mkdtempSync(join(cfg.workDir, "job-")));
    const srcDir = join(dir, "src");
    const fetchSignal = signal && budget?.signal ? AbortSignal.any([signal, budget.signal]) : (signal ?? budget?.signal);
    const source = { sha: req.ref.sha, repository: `${req.ref.owner}/${req.ref.name}` };
    // A job with a sparse-checkout gets its files itself, as on GitHub (issue #543): read the archive only as far as the workflows.
    // `script` is that job's; once every file is here, also the one of the job the caller named.
    let script: string | null = null;
    const choose = (files: readonly TreeFile[], job: { file: string; id: string; combo?: number } | null, own: string): void => {
      const sources = workflowSources(srcDir, files);
      const unread = files.filter(({ path }) => WORKFLOW_PATH.test(path)).length > sources.length;
      chosen = runScope(sources, job, source.repository, own, unread);
    };
    const isSparse = (): boolean => {
      const early = listTree(srcDir);
      if (req.job) {
        if (hasOtherLocalAction(srcDir, early)) return false;
        const result = deriveGivenJob(srcDir, early, req.job, { ...source, event: req.job.event, sparse: true });
        if (!result.ok || !result.run.derived.steps.some(({ detail }) => detail === SPARSE_DETAIL)) return false;
        script = result.run.derived.script;
        gaps = result.run.derived.gaps;
        chosen = jobScope(result.run);
        return true;
      }
      // A command of the caller or of .openci.yml comes first, a broken .openci.yml included: it is reported once every file is here.
      const derived = !req.command && !early.some(({ path }) => path === OPENCI_YML) ? deriveSparseWorkflow(srcDir, early, source) : null;
      if (derived) {
        script = derived.script;
        gaps = derived.gaps;
        choose(early, { file: derived.file, id: derived.job, combo: derived.combo }, "");
      }
      return script !== null;
    };
    try {
      await fetchArchive(cfg, req.ref, srcDir, fetchSignal, cfg.proxy === null ? undefined : isSparse);
    } catch (e) {
      if (budget?.signal.aborted && !signal?.aborted) return noted(budgetSpent(cfg.jobBudgetSec, elapsedSec(), "downloading and unpacking"));
      throw e;
    }

    if (script !== null) {
      rmSync(srcDir, { recursive: true, force: true });
      mkdirSync(srcDir, { mode: 0o700 });
    }
    const files = listTree(srcDir);
    const findings = scanTree(srcDir, files);
    scanNote = findings.length > 0 ? `[openci-runner] policy scan findings (recorded, not blocking): ${findings.map((f) => `${f.rule} in ${f.path}`).join("; ")}\n` : "";
    if (req.job && script === null) {
      const given = deriveGivenJob(srcDir, files, req.job, { ...source, event: req.job.event });
      if (!given.ok) throw new Error(given.message);
      script = given.run.derived.script;
      gaps = given.run.derived.gaps;
      chosen = jobScope(given.run);
    }
    const explicit = script ?? chooseCommand(srcDir, files, req.command);
    const detected = explicit === null ? detectProject(files) : null;
    // A Go module with a go.sum fetches modules; with internet it goes straight to command mode instead of the offline template,
    // unless they are vendored: then the template builds them offline.
    const goOnline = detected?.ecosystem === "go" && cfg.proxy !== null && files.some(({ path }) => path === "go.sum") && !files.some(({ path }) => path === "vendor/modules.txt");
    const plan = goOnline ? null : detected;
    const derive = (fits: (derived: DerivedCommand) => boolean = () => true): string | null => {
      const derived = deriveCommand(srcDir, files, source);
      if (derived === null || !fits(derived)) return null;
      choose(files, derived.job, "OpenCI's own test command");
      gaps = derived.gaps;
      return derived.script;
    };
    if (explicit === null) choose(files, null, "OpenCI's own test command");
    // A template installs nothing, so the repository's own workflow comes before it (#604). Offline the workflow could not install anything either.
    // A job without a test command would replace tests that run today, so then the template stays first where it can run them.
    const beforeTemplate = (plan: TestPlan): string | null =>
      cfg.proxy === null ? null : derive(({ script, job }) => job !== null && (hasTestCommand(script) || !templateCanTest(plan, files, (path, maxBytes) => readTreeText(srcDir, path, maxBytes))));
    const command = explicit ?? (plan && !plan.preferDerived ? beforeTemplate(plan) : (derive() ?? (goOnline ? "go test ./..." : null)));
    const inCommandMode = async (command: string, timeoutSec: number): Promise<JobResult> => {
      const free = freeDiskBytes(cfg.workDir);
      const needed = requiredDiskBytes(command, files, files.reduce((sum, { path }) => sum + statSync(join(srcDir, path)).size, 0));
      if (free < needed) return withNote("error", "", tooLittleDisk(needed, free));
      return runCommandJob(cfg, { jobDir: dir, srcDir, command, source, timeoutSec, signal, budget });
    };
    let run: (timeoutSec: number) => Promise<JobResult>;
    if (command !== null) {
      run = (timeoutSec) => inCommandMode(command, timeoutSec);
    } else {
      if (!plan) return noted(withNote("error", "", hasDeployment(workflowSources(srcDir, files), { ...source, actions: workflowActions(srcDir, files) }) ? ONLY_SENDING : NO_LAYOUT));
      const root = cfg.runtimes[plan.ecosystem];
      if (!root) return noted(withNote("error", "", `${RUNTIME_SPECS[plan.ecosystem].variable} is not set, so ${plan.ecosystem} projects cannot run`));
      run = (timeoutSec) => runProject(cfg, plan, root, { statusFile: join(dir, "status.jsonl"), srcDir, timeoutSec, signal, budget });
    }

    const elapsed = elapsedSec();
    const timeoutSec = testTimeoutSec(req.timeoutSec, cfg.jobBudgetSec, elapsed);
    if (timeoutSec < 1) return noted(budgetSpent(cfg.jobBudgetSec, elapsed, "downloading and unpacking"));
    const result = await run(timeoutSec);
    // The offline Go template cannot fetch modules; with the registry proxy the same job reruns once in command mode.
    if (command === null && cfg.proxy && result.status === "error" && result.log.endsWith(`${NEEDS_DOWNLOADS}\n`)) {
      const fallback = derive() ?? "go test ./...";
      const left = testTimeoutSec(req.timeoutSec, cfg.jobBudgetSec, elapsedSec());
      if (left >= 1) return noted(outOfMemory(await inCommandMode(fallback, left)));
    }
    return noted(outOfMemory(result));
  } catch (e) {
    return noted(withNote("error", "", (e as Error).message));
  } finally {
    if (jobDir) removeJobDir(jobDir);
  }
}
