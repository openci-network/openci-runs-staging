import { condition, interpolate, UNKNOWN, type Lookup } from "./expression.ts";
import { matrixBudget, matrixPlan, matrixValue, runnableCombos, type MatrixBudget, type WorkflowSource } from "./workflow.ts";
import { asObj, asText, parseYaml, scalarText, type Obj, type YamlValue } from "./yaml.ts";

/**
 * What a run covered. It travels beside the log (report.mjs), never in it: the job writes the log, and the log is cut and
 * redacted on its way. The control plane (server/dispatch-github.ts, parseScope) reads it for the GitHub check.
 */
export interface RunScope {
  /** What ran: the workflow job's name as GitHub shows it, or the runner's own test command. */
  ran: string;
  /** 1 when a workflow job ran, 0 when the runner's own test command did. */
  jobs: 0 | 1;
  /** All workflow jobs, the one that ran included. */
  total: number;
  /** There may be more jobs than `total`: a workflow was not read, or only GitHub knows. */
  more: boolean;
  /** Names of jobs that did not run, as many as fit the report. */
  notRun: string[];
  /** SHA-256 of the server's job key when one given workflow job ran. */
  jobKey?: string;
}

const MAX_LISTED = 50;
// The report line holds about 5,900 bytes of JSON for the log and this list together (dispatch/public/openci/report.mjs).
const MAX_LISTED_BYTES = 1500;
const MAX_NAME = 100;
const MAX_TESTS = 1_000_000;
export const EVENTS = ["push", "pull_request"];
export const clipScopeName = (text: string): string => Array.from(text.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, MAX_NAME).join("");

/**
 * Whether a push to the default branch or a pull request starts the workflow; one only for tags or other branches is left out.
 * "maybe" for a branch that could be the default one: the runner does not know its name.
 */
function starts(on: YamlValue | undefined): boolean | "maybe" {
  if (typeof on === "string") return EVENTS.includes(on);
  if (Array.isArray(on)) return on.some((event) => typeof event === "string" && EVENTS.includes(event));
  const events = asObj(on);
  if (!events) return false;
  if ("pull_request" in events) return true;
  if (!("push" in events)) return false;
  const push = asObj(events.push);
  const branches = push?.branches;
  if (branches === undefined) return push?.tags === undefined;
  const names = (Array.isArray(branches) ? branches : [branches]).map((name) => asText(name) ?? "");
  if (names.some((name) => /^(?:main|master|trunk|\*\*?)$/.test(name))) return true;
  return names.some((name) => /^[^*?+![\]]+$/.test(name)) ? "maybe" : false;
}

function jobRuns(id: string, job: Obj, repository: string, budget: MatrixBudget): { runs: { index: number; name: string }[]; first: number | undefined; more: boolean } {
  const plan = matrixPlan(job, budget);
  // A matrix that is too large counts as one job by its plain name.
  const { combos, shown } = plan.kind === "ok" ? plan : { combos: [{}], shown: [{}] };
  // A matrix that is an expression, or has an axis that is one, is expanded on GitHub only.
  const matrix = asObj(job.strategy)?.matrix;
  const axes = asObj(matrix);
  const more = plan.kind !== "ok" || scalarText(matrix) !== null || Object.values(axes ?? {}).some((value) => scalarText(value) !== null) || job.uses !== undefined;
  const lookup = (combo: Obj, event: string): Lookup => (path) => {
    if (path[0] === "matrix") return matrixValue(combo, path.slice(1)) ?? UNKNOWN;
    if (path[0] === "github" && path[1] === "event_name") return event;
    if (path[0] === "github" && path[1] === "repository") return repository;
    return UNKNOWN;
  };
  const guard = asText(job.if);
  const runs = combos.flatMap((combo, index) => {
    if (guard !== null && EVENTS.every((event) => condition(guard, lookup(combo, event)) === false)) return [];
    return [{ index, name: jobName(id, job, shown[index] ?? combo, lookup(combo, "push")) }];
  });
  return { runs, first: runnableCombos(combos)[0], more };
}

function jobName(id: string, job: Obj, combo: Obj, lookup: Lookup): string {
  const name = asText(job.name);
  if (name?.includes("${{")) {
    try {
      return clipScopeName(interpolate(name, lookup)) || clipScopeName(id);
    } catch {
      return clipScopeName(name);
    }
  }
  const values = Object.values(combo).flatMap((value) => (asText(value) === null ? [] : [asText(value)]));
  return clipScopeName(`${clipScopeName(name ?? "") || id}${values.length > 0 ? ` (${values.join(", ")})` : ""}`);
}

/**
 * The workflow jobs GitHub starts for a push or a pull request, and which of them ran. `picked.combo` is the index of the matrix
 * combination that ran, the first one that can when it is not given; `own` names the command when none did;
 * `unread` says that the repository has workflow files beside `sources`.
 */
export function runScope(sources: readonly WorkflowSource[], picked: { file: string; id: string; combo?: number } | null, repository: string, own: string, unread = false): RunScope {
  let ran = own;
  let more = unread;
  const budget = matrixBudget();
  const notRun: string[] = [];
  for (const source of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    let workflow: Obj | null;
    try {
      workflow = asObj(parseYaml(source.text));
    } catch {
      more = true;
      continue;
    }
    const isPicked = (id: string): boolean => picked?.file === source.path && picked.id === id;
    const jobs = Object.entries(asObj(workflow?.jobs) ?? {});
    const started = starts(workflow?.on);
    if (started !== true && !jobs.some(([id]) => isPicked(id))) {
      more ||= started === "maybe" && jobs.length > 0;
      continue;
    }
    for (const [id, value] of jobs) {
      const job = asObj(value);
      if (!job) continue;
      const found = jobRuns(id, job, repository, budget);
      more ||= found.more;
      for (const { index, name } of found.runs) {
        if (isPicked(id) && index === (picked?.combo ?? found.first)) ran = name;
        else notRun.push(name);
      }
    }
  }
  const jobs = picked === null ? 0 : 1;
  const listed: string[] = [];
  let bytes = 0;
  for (const name of notRun.slice(0, MAX_LISTED)) {
    bytes += Buffer.byteLength(JSON.stringify(name)) + 1;
    if (bytes > MAX_LISTED_BYTES) break;
    listed.push(name);
  }
  return { ran: ran || "job", jobs, total: jobs + notRun.length, more, notRun: listed };
}

// Summary lines of common test tools, one group per tool family. Each pattern is matched against a single trimmed line of
// at most MAX_LINE characters, because the job writes the log: a pattern over the whole log could keep the runner busy for minutes.
const MAX_LINE = 500;
const SUMMARIES: readonly (readonly RegExp[])[] = [
  // cargo nextest, cargo test
  [/^Summary \[[^\]]*\] +(\d+)(?:\/\d+)? tests? run:/, /^test result: \w+\. (\d+) passed; (\d+) failed;/],
  // pytest, unittest, the runner's own Python count
  [/^(?:=+ )?(?:\d+ \w+, )*(\d+) passed\b.* in [\d.:]+/, /^(?:=+ )?(?:\d+ (?!passed)\w+, )*?(\d+) failed\b.* in [\d.:]+/],
  [/^Ran (\d+) tests? in /],
  [/^# openci-python-passed (\d+)$/],
  // node --test, jest, vitest, mocha, bun, deno, AVA
  [/^[#ℹ] tests (\d+)$/],
  [/^Tests:? .*\b(\d+) total\b/],
  [/^Tests .*\((\d+)\)$/],
  [/^(\d+) passing\b/, /^(\d+) failing\b/],
  [/^Ran (\d+) tests? across /],
  [/^(?:ok|FAILED) \| (\d+) passed/],
  [/^(\d+) tests? passed$/, /^(\d+) tests? failed$/],
  // maven, ctest, .NET, Zig
  [/^(?:\[\w+\] )?Tests run: (\d+), Failures: \d+, Errors: \d+, Skipped: \d+$/],
  [/ tests failed out of (\d+)$/],
  [/^(?:Passed|Failed)! +- Failed: +(\d+), Passed: +(\d+),/],
  [/^Total tests: (\d+)$/],
  [/^All (\d+) tests passed\.$/],
  // rspec, minitest and test-unit, ExUnit and bats, PHPUnit
  [/^(\d+) examples?, \d+ failures?/],
  [/^(\d+) (?:runs|tests), \d+ assertions, /],
  [/^(?:\d+ \w+, )*(\d+) tests?, \d+ failures?/],
  [/^OK \((\d+) tests?, \d+ assertions?\)$/, /^Tests: (\d+), Assertions: \d+/],
];

/** Tests a run reported in the summary lines of common test tools; 0 when the log shows none, also for a tool that prints no count. */
export function countTests(raw: string): number {
  const totals = SUMMARIES.map(() => 0);
  let goTests = 0;
  let goPackages = 0;
  let goListed = false;
  let tapPlan = false;
  let tapTests = 0;
  for (const rawLine of raw.split(/[\r\n]/)) {
    if (rawLine === "" || rawLine.length > MAX_LINE) continue;
    const text = rawLine.replace(/\x1b\[[0-9;]*m/g, "");
    const line = text.trim();
    if (line === "") continue;
    SUMMARIES.forEach((patterns, i) => {
      for (const pattern of patterns) for (const count of pattern.exec(line)?.slice(1) ?? []) totals[i]! += Number(count);
    });
    // go test: one line per tested package, unless -v names every test
    if (/^--- (?:PASS|FAIL): /.test(line)) goTests++;
    // go test -list prints the names alone and then the same line, but runs nothing. A package without names looks like one that ran, so it counts.
    if (/^(?:Test|Benchmark|Example|Fuzz)(?!\p{Ll})[\p{L}\p{Nd}_]*$/u.test(text)) goListed = true;
    if (/^(?:ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\))/.test(line)) {
      if (!(goListed && line.startsWith("ok")) && !line.includes("[no tests to run]")) goPackages++;
      goListed = false;
    }
    // TAP: only with a plan, and not the indented lines of subtests
    if (/^\d+\.\.\d+/.test(text)) tapPlan = true;
    if (/^(?:not )?ok \d+\b/.test(text) && !/# skip/i.test(text)) tapTests++;
  }
  return Math.min(MAX_TESTS, Math.max(goTests, goPackages, tapPlan ? tapTests : 0, ...totals));
}
