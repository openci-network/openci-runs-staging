import { condition, conditionReferencesSecrets, interpolate, templateSources, UNKNOWN, withoutQuotedLiterals, type Lookup } from "./expression.ts";
import { asObj, asText, parseYaml, scalarText, type Obj, type YamlValue } from "./yaml.ts";
import { actionOf, analyzeJob, CONDITION_FALSE, githubValue, isDeliveryJob, isMacOrWindows, jobProblems, localActionPath, matrixBudget, matrixCandidates, matrixDuplicateKeys, matrixPlan, matrixValue, MATRIX_JOB_LIMIT, runnerLabels, runsOnLinux, triggers, type DerivedContext, type EventContext, type JobProblem, type MatrixBudget, type WorkflowSource } from "./workflow.ts";

export interface WorkflowJobEvent {
  action: string;
  headRef: string;
  baseRef: string;
  changedFiles: string[] | null;
}

export interface ListWorkflowJobsOptions {
  sha: string;
  repository: string;
  actions?: Readonly<Record<string, string>>;
  event: WorkflowJobEvent;
  maxJobs: number;
}

export type JobVerdict =
  | { kind: "run" }
  // Steps the runner leaves out, as in Gaps.leftOut: an action that changes no result (hasNoEffect: caches, uploads, messages) is not one.
  | { kind: "partial"; leftOut: { step: string; name: string; reason: string }[] }
  | { kind: "not-run"; code: string; reason: string }
  | { kind: "github-skips"; reason: string };

export interface WorkflowJobEntry {
  file: string;
  workflowName: string;
  jobId: string;
  matrix: Obj;
  name: string;
  needs: string[];
  verdict: JobVerdict;
}

type TriggerVerdict =
  | { kind: "match"; event: EventContext }
  | { kind: "no-match" }
  | { kind: "unknown"; code: string; reason: string; event: EventContext };

type GlobAtom =
  | { kind: "literal"; ch: string; min: number; max: number; quantified: boolean }
  | { kind: "class"; match: (ch: string) => boolean; min: number; max: number; quantified: boolean }
  | { kind: "star"; slash: boolean; min: number; max: number; quantified: boolean }
  | { kind: "dir"; quantified: boolean };

type GlobRule =
  | { kind: "literal"; ch: string; targets: number[] }
  | { kind: "class"; match: (ch: string) => boolean; targets: number[] }
  | { kind: "notSlash"; targets: number[] }
  | { kind: "any"; targets: number[] }
  | { kind: "slash"; targets: number[] };

function classMatcher(body: string): ((ch: string) => boolean) | null {
  const ranges: [number, number][] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (body[i + 1] === "-" && i + 2 < body.length) {
      const start = ch.charCodeAt(0);
      const end = body.charCodeAt(i + 2);
      if (start > end) return null;
      ranges.push([start, end]);
      i += 2;
    } else {
      const code = ch.charCodeAt(0);
      ranges.push([code, code]);
    }
  }
  return (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    for (const [start, end] of ranges) if (code >= start && code <= end) return true;
    return false;
  };
}

/** Compiles a filter glob into an NFA matcher: O(pattern length x value length), no backtracking. */
function compileGlob(pattern: string): (value: string) => boolean {
  const atoms: GlobAtom[] = [];
  let fallbackLiteral = false;
  const pushLiteral = (ch: string): void => {
    atoms.push({ kind: "literal", ch, min: 1, max: 1, quantified: false });
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) pushLiteral("\\");
      else {
        pushLiteral(next);
        i++;
      }
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          atoms.push({ kind: "dir", quantified: false });
          i += 2;
          continue;
        }
        atoms.push({ kind: "star", slash: true, min: 0, max: Infinity, quantified: true });
        i++;
        continue;
      }
      atoms.push({ kind: "star", slash: false, min: 0, max: Infinity, quantified: true });
      continue;
    }
    if (ch === "?") {
      const last = atoms[atoms.length - 1];
      if (!last) pushLiteral("?");
      else if ((last.kind === "literal" || last.kind === "class") && !last.quantified) {
        last.min = 0;
        last.max = 1;
        last.quantified = true;
      }
      continue;
    }
    if (ch === "+") {
      const last = atoms[atoms.length - 1];
      if (!last) pushLiteral("+");
      else if (!last.quantified && (last.kind === "literal" || last.kind === "class")) {
        last.min = 1;
        last.max = Infinity;
        last.quantified = true;
      } else {
        fallbackLiteral = true;
        break;
      }
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      const body = close > i + 1 ? pattern.slice(i + 1, close) : "";
      if (close > i + 1 && /^[A-Za-z0-9-]+$/.test(body)) {
        const match = classMatcher(body);
        if (match === null) {
          fallbackLiteral = true;
          break;
        }
        atoms.push({ kind: "class", match, min: 1, max: 1, quantified: false });
        i = close;
        continue;
      }
      pushLiteral("[");
      continue;
    }
    pushLiteral(ch);
  }
  if (fallbackLiteral) return (value: string): boolean => value === pattern;
  const dirCount = atoms.filter((atom) => atom.kind === "dir").length;
  const stateCount = atoms.length + 1 + dirCount;
  const epsNext = new Uint8Array(stateCount);
  const rules: GlobRule[][] = Array.from({ length: stateCount }, () => []);
  let extraState = atoms.length + 1;
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i] as GlobAtom;
    if (atom.kind === "literal" || atom.kind === "class") {
      const rule: GlobRule = atom.kind === "literal" ? { kind: "literal", ch: atom.ch, targets: [] } : { kind: "class", match: atom.match, targets: [] };
      if (atom.min === 0) {
        epsNext[i] = 1;
        rule.targets = [i + 1];
      } else if (atom.max === Infinity) {
        rule.targets = [i, i + 1];
      } else {
        rule.targets = [i + 1];
      }
      (rules[i] as GlobRule[]).push(rule);
    } else if (atom.kind === "star") {
      epsNext[i] = 1;
      (rules[i] as GlobRule[]).push(atom.slash ? { kind: "any", targets: [i] } : { kind: "notSlash", targets: [i] });
    } else {
      epsNext[i] = 1;
      const inside = extraState++;
      (rules[i] as GlobRule[]).push({ kind: "any", targets: [inside] });
      (rules[i] as GlobRule[]).push({ kind: "slash", targets: [i + 1] });
      (rules[inside] as GlobRule[]).push({ kind: "any", targets: [inside] });
      (rules[inside] as GlobRule[]).push({ kind: "slash", targets: [i + 1] });
    }
  }
  const accept = atoms.length;
  return (value: string): boolean => {
    let active = new Uint8Array(stateCount);
    let next = new Uint8Array(stateCount);
    active[0] = 1;
    for (let i = 0; i < stateCount - 1; i++) if (active[i] && epsNext[i]) active[i + 1] = 1;
    for (let pos = 0; pos < value.length; pos++) {
      const ch = value[pos] as string;
      next.fill(0);
      let moved = false;
      for (let i = 0; i < stateCount; i++) {
        if (!active[i]) continue;
        for (const rule of rules[i] as GlobRule[]) {
          let ok = false;
          switch (rule.kind) {
            case "literal":
              ok = ch === rule.ch;
              break;
            case "class":
              ok = rule.match(ch);
              break;
            case "notSlash":
              ok = ch !== "/";
              break;
            case "any":
              ok = true;
              break;
            case "slash":
              ok = ch === "/";
              break;
          }
          if (!ok) continue;
          for (const target of rule.targets) next[target] = 1;
          moved = true;
        }
      }
      if (!moved) return false;
      for (let i = 0; i < stateCount - 1; i++) if (next[i] && epsNext[i]) next[i + 1] = 1;
      const swap = active;
      active = next;
      next = swap;
    }
    return active[accept] === 1;
  };
}

interface CompiledPattern {
  negated: boolean;
  test: (value: string) => boolean;
}

function compilePattern(raw: string): CompiledPattern {
  if (raw.startsWith("!")) return { negated: true, test: compileGlob(raw.slice(1)) };
  return { negated: false, test: compileGlob(raw) };
}

const compilePatterns = (patterns: readonly string[]): CompiledPattern[] => patterns.map(compilePattern);

function matchesCompiled(compiled: readonly CompiledPattern[], value: string): boolean {
  let matched = false;
  for (const pattern of compiled) if (pattern.test(value)) matched = !pattern.negated;
  return matched;
}

/** A filter list evaluated in order: a matching `!` pattern excludes, a later positive match includes again. */
function matchesPatterns(patterns: readonly string[], value: string): boolean {
  return matchesCompiled(compilePatterns(patterns), value);
}

function patternList(value: YamlValue | undefined): string[] | null {
  if (value === undefined || value === null) return null;
  const text = scalarText(value);
  if (text !== null) return [text];
  if (Array.isArray(value)) return value.flatMap((item) => { const text = scalarText(item); return text === null ? [] : [text]; });
  return [];
}

function eventConfig(on: YamlValue | undefined, event: string): YamlValue | undefined {
  return asObj(on)?.[event];
}

function pathFilterVerdict(cfg: Obj, changedFiles: string[] | null, event: EventContext): TriggerVerdict | null {
  const paths = patternList(cfg.paths);
  const pathsIgnore = patternList(cfg["paths-ignore"]);
  if (paths !== null && pathsIgnore !== null) return { kind: "no-match" };
  if (paths === null && pathsIgnore === null) return null;
  if (changedFiles == null || !Array.isArray(changedFiles)) return { kind: "unknown", code: "paths-unknown", reason: "changed files are unknown for the workflow's paths filter", event };
  if (changedFiles.length === 0) return { kind: "no-match" };
  const compiledPaths = paths !== null ? compilePatterns(paths) : null;
  const compiledIgnore = pathsIgnore !== null ? compilePatterns(pathsIgnore) : null;
  if (compiledPaths !== null && !changedFiles.some((file) => matchesCompiled(compiledPaths, file))) return { kind: "no-match" };
  if (compiledIgnore !== null && !changedFiles.some((file) => !matchesCompiled(compiledIgnore, file))) return { kind: "no-match" };
  return null;
}

function evaluateTrigger(workflow: Obj, event: WorkflowJobEvent): TriggerVerdict {
  const events = triggers(workflow.on);
  if (events.has("pull_request")) {
    const cfg = asObj(eventConfig(workflow.on, "pull_request")) ?? {};
    const types = patternList(cfg.types);
    const allowed = types ?? ["opened", "synchronize", "reopened"];
    if (!allowed.includes(event.action)) return { kind: "no-match" };
    const branches = patternList(cfg.branches);
    const branchesIgnore = patternList(cfg["branches-ignore"]);
    if (branches !== null && branchesIgnore !== null) return { kind: "no-match" };
    if (branches !== null && !matchesPatterns(branches, event.baseRef)) return { kind: "no-match" };
    if (branchesIgnore !== null && matchesPatterns(branchesIgnore, event.baseRef)) return { kind: "no-match" };
    const context: EventContext = { name: "pull_request", action: event.action, headRef: event.headRef, baseRef: event.baseRef };
    const paths = pathFilterVerdict(cfg, event.changedFiles, context);
    if (paths) return paths;
    return { kind: "match", event: context };
  }
  if (events.has("push")) {
    const cfg = asObj(eventConfig(workflow.on, "push")) ?? {};
    const branches = patternList(cfg.branches);
    const branchesIgnore = patternList(cfg["branches-ignore"]);
    const tags = patternList(cfg.tags);
    const tagsIgnore = patternList(cfg["tags-ignore"]);
    if (branches !== null && branchesIgnore !== null) return { kind: "no-match" };
    if (branches === null && branchesIgnore === null) {
      if (tags !== null || tagsIgnore !== null) return { kind: "no-match" };
    } else {
      if (branches !== null && !matchesPatterns(branches, event.headRef)) return { kind: "no-match" };
      if (branchesIgnore !== null && matchesPatterns(branchesIgnore, event.headRef)) return { kind: "no-match" };
    }
    const context: EventContext = { name: "push", action: "", headRef: "", baseRef: "" };
    const paths = pathFilterVerdict(cfg, event.changedFiles, context);
    if (paths) return paths;
    return { kind: "match", event: context };
  }
  return { kind: "no-match" };
}

interface ParsedWorkflow {
  workflow: Obj | null;
  error: string | null;
}

function parseWorkflowSource(source: WorkflowSource): ParsedWorkflow {
  let value: YamlValue;
  try {
    value = parseYaml(source.text);
  } catch (error) {
    return { workflow: null, error: error instanceof Error ? error.message : String(error) };
  }
  const workflow = asObj(value);
  if (!workflow) return { workflow: null, error: "workflow is not a mapping" };
  const jobs = workflow.jobs;
  if (jobs !== undefined && jobs !== null && asObj(jobs) === null) return { workflow: null, error: "workflow jobs is not a mapping" };
  return { workflow, error: null };
}

const NEEDS_CONTEXT = /(?<![\w.-])needs\b/i;

/** Whether an expression inside the value reads the `needs` context; an `if` is an expression without `${{ }}`. */
function readsNeeds(value: YamlValue | undefined, isCondition = false): boolean {
  if (typeof value === "string") return (isCondition ? [value] : templateSources(value)).some((source) => NEEDS_CONTEXT.test(withoutQuotedLiterals(source)));
  if (Array.isArray(value)) return value.some((item) => readsNeeds(item));
  return Object.entries(asObj(value) ?? {}).some(([key, item]) => readsNeeds(item, key === "if"));
}

interface IfInfo {
  /** Null when the job's own if allows it to be considered; otherwise the verdict for all its combinations. */
  verdict: JobVerdict | null;
  hasStatus: boolean;
}

function jobIfInfo(condText: string | null, hasNeeds: boolean, ctx: DerivedContext): IfInfo {
  if (condText === null) return { verdict: null, hasStatus: false };
  const text = condText.trim();
  const code = withoutQuotedLiterals(text);
  const hasStatus = /\b(?:always|success|failure|cancelled)\s*\(/i.test(code);
  if (conditionReferencesSecrets(text)) {
    return { verdict: { kind: "not-run", code: "if-secrets", reason: "job if references secrets" }, hasStatus };
  }
  const needsMatch = NEEDS_CONTEXT.exec(code);
  if (needsMatch !== null) {
    const outputsPattern = /\boutputs\b/gi;
    outputsPattern.lastIndex = needsMatch.index;
    const outputs = outputsPattern.test(code);
    return {
      verdict: outputs ? { kind: "not-run", code: "needs-outputs", reason: "job if uses needs.*.outputs" } : { kind: "not-run", code: "if-other-jobs", reason: "job if looks at other jobs' results" },
      hasStatus,
    };
  }
  if (hasNeeds && /\b(?:failure|success)\s*\(/i.test(code)) {
    return { verdict: { kind: "not-run", code: "if-other-jobs", reason: "job if looks at other jobs' results" }, hasStatus };
  }
  const lookup: Lookup = (path) => (path[0] === "github" ? githubValue(ctx, path.slice(1)) : UNKNOWN);
  const evaluated = condition(text, lookup);
  if (evaluated === false) return { verdict: { kind: "github-skips", reason: `job if is false: ${text}` }, hasStatus };
  if (evaluated === null) {
    return { verdict: { kind: "not-run", code: "if-unknown", reason: `job if depends on values not known for this pull request: ${text}` }, hasStatus };
  }
  return { verdict: null, hasStatus };
}

function parseNeeds(job: Obj): string[] {
  const text = scalarText(job.needs);
  if (text !== null) return [text];
  if (Array.isArray(job.needs)) return job.needs.flatMap((item) => { const text = scalarText(item); return text === null ? [] : [text]; });
  return [];
}

function containsExpression(value: YamlValue): boolean {
  if (typeof value === "string") return value.includes("${{");
  if (Array.isArray(value)) return value.some(containsExpression);
  if (value !== null && typeof value === "object") return Object.values(value).some(containsExpression);
  return false;
}

type MatrixSpec = { kind: "static" } | { kind: "dynamic"; reason: string };

function matrixSpec(job: Obj): MatrixSpec {
  const whole = scalarText(job.strategy);
  if (whole !== null) return { kind: "dynamic", reason: `strategy is an expression: ${whole}` };
  const strategy = asObj(job.strategy);
  if (!strategy || strategy.matrix === undefined || strategy.matrix === null) return { kind: "static" };
  const raw = strategy.matrix;
  if (typeof raw === "string") return { kind: "dynamic", reason: `matrix is an expression: ${raw}` };
  const matrix = asObj(raw);
  if (!matrix) return { kind: "dynamic", reason: "matrix is not a literal mapping" };
  for (const [key, value] of Object.entries(matrix)) {
    if (key === "include" || key === "exclude") {
      if (value !== null && value !== undefined && !Array.isArray(value)) return { kind: "dynamic", reason: `matrix.${key} is an expression` };
    } else if (!Array.isArray(value)) {
      return { kind: "dynamic", reason: `matrix.${key} is an expression` };
    }
    if (containsExpression(value)) return { kind: "dynamic", reason: `matrix.${key} contains an expression` };
  }
  return { kind: "static" };
}

function expressionLookup(matrix: Obj, ctx: DerivedContext): Lookup {
  return (path) => {
    if (path[0] === "matrix") return matrixValue(matrix, path.slice(1));
    if (path[0] === "github") return githubValue(ctx, path.slice(1));
    return UNKNOWN;
  };
}

function matrixValueTexts(value: YamlValue): string[] {
  if (value === null) return [];
  const text = asText(value);
  if (text !== null) return text === "" ? [] : [text];
  if (Array.isArray(value)) return value.flatMap(matrixValueTexts);
  return Object.values(value).flatMap(matrixValueTexts);
}

function readsMatrixContext(raw: string): boolean {
  return templateSources(raw).some((source) => /\bmatrix\b/.test(withoutQuotedLiterals(source)));
}

/** GitHub's name of the job: `shown` holds the matrix values it adds in parentheses. It cuts a name it builds that way at 100 characters. */
export function jobEntryName(record: { id: string; job: Obj }, matrix: Obj, shown: Obj, ctx: DerivedContext): string {
  const built = (name: string): string => (name.length > 100 ? `${name.slice(0, 97)}...` : name);
  const values = Object.values(shown).flatMap(matrixValueTexts);
  const suffix = values.length > 0 ? ` (${values.join(", ")})` : "";
  const raw = asText(record.job.name);
  if (raw !== null && raw.trim() !== "") {
    const name = interpolate(raw, expressionLookup(matrix, ctx)).trim();
    const base = name !== "" ? name : record.id;
    return readsMatrixContext(raw) ? base : built(`${base}${suffix}`);
  }
  return built(`${record.id}${suffix}`);
}

type RunnerKind = "linux" | "openci" | "macos-or-windows" | "other";

function classifyRunsOn(runsOn: YamlValue | undefined, matrix: Obj, ctx: DerivedContext): { kind: RunnerKind; label: string } {
  const lookup = expressionLookup(matrix, ctx);
  const raw: string[] = [];
  const resolved: string[] = [];
  for (const value of runnerLabels(runsOn)) {
    if (typeof value !== "string") continue;
    raw.push(value);
    resolved.push(value.includes("${{") ? interpolate(value, lookup) : value);
  }
  const openci = resolved.find((label) => /^openci-/i.test(label.trim()));
  if (openci !== undefined) return { kind: "openci", label: openci };
  const mac = resolved.find((label) => isMacOrWindows(label));
  if (mac !== undefined) return { kind: "macos-or-windows", label: mac };
  if (!runsOnLinux(runsOn, matrixCandidates([matrix]))) return { kind: "other", label: resolved.join(", ") || raw.join(", ") || "unknown" };
  return { kind: "linux", label: resolved.join(", ") };
}

const isUnsupported = (reason: string): boolean => reason.startsWith("unsupported action ") || reason.startsWith("local action ");

interface ActionGraph {
  runs(dir: string): Obj | null;
  downloads(uses: string): boolean;
}

/** Parses each local action once per list call and answers download reachability over the whole action graph. */
function actionGraph(actions: DerivedContext["actions"]): ActionGraph {
  const infos = new Map<string, { runs: Obj | null; direct: boolean; edges: string[] }>();
  const downloads = new Map<string, boolean>();
  const info = (dir: string) => {
    const cached = infos.get(dir);
    if (cached) return cached;
    const runs = asObj(actionOf(actions, dir)?.runs);
    let direct = false;
    const edges: string[] = [];
    for (const step of Array.isArray(runs?.steps) ? runs.steps : []) {
      const uses = (asText(asObj(step)?.uses) ?? "").trim();
      if (/^actions\/download-artifact@/i.test(uses)) direct = true;
      const child = localActionPath(uses);
      if (child !== null) edges.push(child);
    }
    const entry = { runs, direct, edges };
    infos.set(dir, entry);
    return entry;
  };
  const downloadsFor = (uses: string): boolean => {
    const dir = localActionPath(uses);
    if (dir === null) return false;
    const cached = downloads.get(dir);
    if (cached !== undefined) return cached;
    const seen = new Set<string>([dir]);
    const order = [dir];
    for (let i = 0; i < order.length; i++) {
      for (const child of info(order[i] as string).edges) {
        if (!seen.has(child)) {
          seen.add(child);
          order.push(child);
        }
      }
    }
    const can = new Set<string>();
    const reverse = new Map<string, string[]>();
    for (const node of order) {
      const entry = info(node);
      if (entry.direct) can.add(node);
      for (const child of entry.edges) {
        const list = reverse.get(child);
        if (list) list.push(node);
        else reverse.set(child, [node]);
      }
    }
    const queue = [...can];
    for (let i = 0; i < queue.length; i++) {
      for (const parent of reverse.get(queue[i] as string) ?? []) {
        if (!can.has(parent)) {
          can.add(parent);
          queue.push(parent);
        }
      }
    }
    for (const node of order) downloads.set(node, can.has(node));
    return can.has(dir);
  };
  return { runs: (dir) => info(dir).runs, downloads: downloadsFor };
}

function localActionIsDocker(detail: string, graph: ActionGraph): boolean {
  const uses = /^local action ([^\s:]+)/.exec(detail)?.[1] ?? "";
  const dir = localActionPath(uses);
  return dir !== null && (asText(graph.runs(dir)?.using) ?? "").trim().toLowerCase() === "docker";
}

/** Whether the step downloads an artifact, itself or inside a local action. */
function downloadsArtifact(step: YamlValue | undefined, graph: ActionGraph): boolean {
  const uses = (asText(asObj(step)?.uses) ?? "").trim();
  return /^actions\/download-artifact@/i.test(uses) || graph.downloads(uses);
}

interface ComboContext {
  record: JobRecord;
  matrix: Obj;
  ctx: DerivedContext;
}

function leftOutNotRun(reason: string, graph: ActionGraph): JobVerdict {
  if (reason.includes("docker://") || localActionIsDocker(reason, graph)) {
    return { kind: "not-run", code: "docker-action", reason: `job needs a Docker action: ${reason}` };
  }
  return { kind: "not-run", code: "unsupported-action", reason: `job needs an unsupported action: ${reason}` };
}

const DELIVERY_JOB: JobVerdict = { kind: "not-run", code: "deploy", reason: "deploy, publish or release job" };

function stepVerdict({ record, matrix, ctx }: ComboContext, graph: ActionGraph): JobVerdict | null {
  const analysis = analyzeJob({ file: "", id: record.id, job: record.job, workflow: record.workflow, matrix }, ctx);
  if (analysis.delivery) return DELIVERY_JOB;
  const steps = Array.isArray(record.job.steps) ? record.job.steps : [];
  // A step whose condition is not known counts: on GitHub it may run.
  const download = record.needs.length > 0 ? analysis.steps.find((step) => step.detail !== CONDITION_FALSE && downloadsArtifact(steps[step.index - 1], graph)) : undefined;
  if (download) return { kind: "not-run", code: "download-artifact", reason: `downloads an artifact from an earlier job (${download.name})` };
  if (analysis.derived !== null) {
    const leftOut = analysis.derived.gaps.leftOut;
    if (leftOut.length === 0) return null;
    if (analysis.hasCheck) return { kind: "partial", leftOut: leftOut.map(({ step, name, reason }) => ({ step, name, reason })) };
    const unsupported = leftOut.find(({ reason }) => isUnsupported(reason));
    if (unsupported !== undefined) return leftOutNotRun(unsupported.reason, graph);
    return { kind: "not-run", code: "step-left-out", reason: leftOut[0]!.reason };
  }
  const unsupported = analysis.gaps.leftOut.find(({ reason }) => isUnsupported(reason));
  if (unsupported !== undefined) return leftOutNotRun(unsupported.reason, graph);
  if (!analysis.steps.some((step) => step.outcome === "run")) {
    return { kind: "not-run", code: "no-runnable-step", reason: "the job has no step OpenCI can run" };
  }
  return { kind: "not-run", code: "script-too-large", reason: "the derived job script exceeds the size limit" };
}

function problemVerdict(problem: Exclude<JobProblem, "runs-on-not-linux" | "if-secrets">, record: JobRecord): JobVerdict {
  switch (problem) {
    case "reusable-workflow":
      return { kind: "not-run", code: "reusable-workflow", reason: `reusable workflow job (uses: ${asText(record.job.uses) ?? ""})` };
    case "services":
      return { kind: "not-run", code: "services", reason: "job uses services" };
    case "container":
      return { kind: "not-run", code: "container", reason: "job uses a container" };
    case "no-steps":
      return { kind: "not-run", code: "no-runnable-step", reason: "job has no steps" };
  }
}

interface JobRecord {
  id: string;
  job: Obj;
  workflow: Obj;
  needs: string[];
  ifInfo: IfInfo;
  /** The job reads the `needs` context outside its own `if` (see ifInfo) and its matrix (then dynamic). */
  readsNeeds: boolean;
  entries: WorkflowJobEntry[];
}

interface WorkflowResult {
  entries: WorkflowJobEntry[];
  records: JobRecord[];
  byId: Map<string, JobRecord>;
}

function unreadableWorkflow(source: WorkflowSource, error: string): WorkflowResult {
  const entry: WorkflowJobEntry = {
    file: source.path,
    workflowName: source.path,
    jobId: "",
    matrix: {},
    name: source.path,
    needs: [],
    verdict: { kind: "not-run", code: "unreadable-workflow", reason: `workflow file could not be read: ${error}` },
  };
  return { entries: [entry], records: [], byId: new Map() };
}

function comboVerdict(combo: ComboContext, trigger: TriggerVerdict, dynamicMatrix: boolean, graph: ActionGraph): JobVerdict {
  const { record, matrix, ctx } = combo;
  if (trigger.kind === "unknown") return { kind: "not-run", code: trigger.code, reason: trigger.reason };
  if (record.ifInfo.verdict) return record.ifInfo.verdict;
  const problems = jobProblems(record.job, matrixCandidates([matrix]));
  if (problems.includes("reusable-workflow")) return problemVerdict("reusable-workflow", record);
  const runner = classifyRunsOn(record.job["runs-on"], matrix, ctx);
  if (runner.kind === "openci") return { kind: "not-run", code: "openci-runner", reason: `runs-on uses the OpenCI label ${runner.label}` };
  if (runner.kind === "macos-or-windows") return { kind: "not-run", code: "macos-or-windows", reason: `runs-on targets macOS or Windows: ${runner.label}` };
  if (record.readsNeeds) return { kind: "not-run", code: "needs-outputs", reason: "job uses the outputs or the result of an earlier job" };
  if (runner.kind === "other") return { kind: "not-run", code: "unsupported-runner", reason: `runs-on is not a supported Linux runner: ${runner.label}` };
  const problem = problems.find((item) => item !== "runs-on-not-linux" && item !== "if-secrets");
  if (problem !== undefined) return problemVerdict(problem, record);
  if (dynamicMatrix) return { kind: "not-run", code: "dynamic-matrix", reason: "matrix is an expression and its combinations are not known" };
  if (isDeliveryJob(record.id, record.job)) return DELIVERY_JOB;
  return stepVerdict(combo, graph) ?? { kind: "run" };
}

function processWorkflow(source: WorkflowSource, options: ListWorkflowJobsOptions, budget: MatrixBudget, graph: ActionGraph): WorkflowResult {
  const parsed = parseWorkflowSource(source);
  if (parsed.workflow === null) return unreadableWorkflow(source, parsed.error ?? "unknown error");
  const workflow = parsed.workflow;
  const trigger = evaluateTrigger(workflow, options.event);
  if (trigger.kind === "no-match") return { entries: [], records: [], byId: new Map() };
  const jobs = asObj(workflow.jobs);
  if (!jobs) return { entries: [], records: [], byId: new Map() };
  const rawName = asText(workflow.name);
  const workflowName = rawName !== null && rawName.trim() !== "" ? rawName : source.path;
  const ctx: DerivedContext = { sha: options.sha, repository: options.repository, actions: options.actions, event: trigger.event };
  const records: JobRecord[] = [];
  const byId = new Map<string, JobRecord>();
  const entries: WorkflowJobEntry[] = [];

  for (const [id, value] of Object.entries(jobs)) {
    const job = asObj(value);
    if (!job) continue;
    const needs = parseNeeds(job);
    let ifInfo: IfInfo = { verdict: null, hasStatus: false };
    try {
      if (trigger.kind === "match") ifInfo = jobIfInfo(asText(job.if), needs.length > 0, ctx);
      const spec = matrixSpec(job);
      const dynamicMatrix = spec.kind === "dynamic";
      let combos: Obj[] = [{}];
      let shown: Obj[] = [{}];
      let tooLarge = false;
      let invalid: { code: "matrix-duplicate-keys"; reason: string } | null = matrixDuplicateKeys(job)
        ? { code: "matrix-duplicate-keys", reason: "matrix mapping has keys that differ only in letter case" }
        : null;
      if (!dynamicMatrix && invalid === null) {
        const plan = matrixPlan(job, budget);
        if (plan.kind === "ok") ({ combos, shown } = plan);
        else tooLarge = true;
      }
      const jobEntries: WorkflowJobEntry[] = [];
      const usesNeeds = needs.length > 0 && Object.entries(job).some(([key, item]) => key !== "if" && key !== "strategy" && readsNeeds(item));
      const record: JobRecord = { id, job, workflow, needs, ifInfo, readsNeeds: usesNeeds, entries: jobEntries };
      if (tooLarge || invalid) {
        const matrix: Obj = {};
        const verdict: JobVerdict =
          ifInfo.verdict ??
          (trigger.kind === "unknown"
            ? { kind: "not-run", code: trigger.code, reason: trigger.reason }
            : invalid !== null
              ? { kind: "not-run", code: invalid.code, reason: invalid.reason }
              : { kind: "not-run", code: "matrix-too-large", reason: `matrix generates more than ${MATRIX_JOB_LIMIT} jobs or takes too much work to expand` });
        const entry: WorkflowJobEntry = { file: source.path, workflowName, jobId: id, matrix, name: jobEntryName(record, matrix, matrix, ctx), needs: [...needs], verdict };
        jobEntries.push(entry);
      } else {
        for (const [index, combo] of combos.entries()) {
          const matrix = { ...combo };
          const context: ComboContext = { record, matrix, ctx };
          const entry: WorkflowJobEntry = {
            file: source.path,
            workflowName,
            jobId: id,
            matrix,
            name: jobEntryName(record, matrix, shown[index] ?? matrix, ctx),
            needs: [...needs],
            verdict: comboVerdict(context, trigger, dynamicMatrix, graph),
          };
          jobEntries.push(entry);
        }
      }
      records.push(record);
      byId.set(id, record);
      entries.push(...jobEntries);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const entry: WorkflowJobEntry = {
        file: source.path,
        workflowName,
        jobId: id,
        matrix: {},
        name: id,
        needs: [...needs],
        verdict: { kind: "not-run", code: "analysis-error", reason: `job analysis failed: ${message}` },
      };
      const record: JobRecord = { id, job, workflow, needs, ifInfo, readsNeeds: false, entries: [entry] };
      records.push(record);
      byId.set(id, record);
      entries.push(entry);
    }
  }

  if (trigger.kind === "match") propagateNeeds(records, byId);
  return { entries, records, byId };
}

/** One combination that is not run makes the whole job not run for the jobs that need it: its result is not known. */
function jobStatus(record: JobRecord): "run" | "github-skips" | "not-run" {
  if (record.entries.some((entry) => entry.verdict.kind === "not-run")) return "not-run";
  return record.entries.some((entry) => entry.verdict.kind === "run" || entry.verdict.kind === "partial") ? "run" : "github-skips";
}

function propagateNeeds(records: JobRecord[], byId: Map<string, JobRecord>): void {
  const unknownByJob = new Map<string, string>();
  const knownNeeds = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  for (const record of records) {
    let unknown: string | undefined;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const need of record.needs) {
      if (!byId.has(need)) {
        unknown ??= need;
        continue;
      }
      if (!seen.has(need)) {
        seen.add(need);
        unique.push(need);
      }
    }
    if (unknown !== undefined) unknownByJob.set(record.id, unknown);
    knownNeeds.set(record.id, unique);
    for (const need of unique) {
      const list = dependents.get(need);
      if (list) list.push(record.id);
      else dependents.set(need, [record.id]);
    }
  }
  const color = new Map<string, number>();
  const cycleNodes = new Set<string>();
  for (const record of records) {
    if (color.has(record.id)) continue;
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    const stack: { id: string; next: number; needs: string[] }[] = [];
    color.set(record.id, 1);
    pathIndex.set(record.id, 0);
    path.push(record.id);
    stack.push({ id: record.id, next: 0, needs: knownNeeds.get(record.id) ?? [] });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { id: string; next: number; needs: string[] };
      if (frame.next < frame.needs.length) {
        const need = frame.needs[frame.next++] as string;
        const state = color.get(need);
        if (state === undefined) {
          color.set(need, 1);
          pathIndex.set(need, path.length);
          path.push(need);
          stack.push({ id: need, next: 0, needs: knownNeeds.get(need) ?? [] });
        } else if (state === 1) {
          const start = pathIndex.get(need) as number;
          for (let i = start; i < path.length; i++) cycleNodes.add(path[i] as string);
        }
      } else {
        stack.pop();
        color.set(frame.id, 2);
        path.pop();
        pathIndex.delete(frame.id);
      }
    }
  }
  for (const record of records) {
    const unknown = unknownByJob.get(record.id);
    const cycle = cycleNodes.has(record.id);
    for (const entry of record.entries) {
      if (entry.verdict.kind !== "run" && entry.verdict.kind !== "partial") continue;
      if (unknown !== undefined) entry.verdict = { kind: "not-run", code: "unknown-need", reason: `needs unknown job "${unknown}"` };
      else if (cycle) entry.verdict = { kind: "not-run", code: "needs-cycle", reason: `needs cycle involving "${record.id}"` };
    }
  }
  const status = new Map<string, "run" | "github-skips" | "not-run">();
  for (const record of records) if (cycleNodes.has(record.id)) status.set(record.id, jobStatus(record));
  const indegree = new Map<string, number>();
  for (const record of records) {
    if (cycleNodes.has(record.id)) continue;
    let count = 0;
    for (const need of knownNeeds.get(record.id) ?? []) if (!cycleNodes.has(need)) count++;
    indegree.set(record.id, count);
  }
  const queue: string[] = [];
  for (const record of records) if (!cycleNodes.has(record.id) && indegree.get(record.id) === 0) queue.push(record.id);
  let head = 0;
  const settle = (record: JobRecord): void => {
    // GitHub skips the job when one need is skipped, whatever the others did, unless its own `if` overrides that.
    const statuses = (knownNeeds.get(record.id) ?? []).map((need) => ({ need, status: status.get(need) ?? jobStatus(byId.get(need) as JobRecord) }));
    const skipped = !record.ifInfo.hasStatus ? statuses.find((item) => item.status === "github-skips") : undefined;
    const notRun = statuses.find((item) => item.status === "not-run");
    let propagation: JobVerdict | null = null;
    if (skipped) propagation = { kind: "github-skips", reason: `needed job "${skipped.need}" is skipped` };
    else if (notRun) propagation = { kind: "not-run", code: "needed-job-not-run", reason: `needed job "${notRun.need}" is not fully run` };
    if (propagation !== null) for (const entry of record.entries) if (entry.verdict.kind === "run" || entry.verdict.kind === "partial") entry.verdict = { ...propagation };
    status.set(record.id, jobStatus(record));
  };
  while (head < queue.length) {
    const id = queue[head++] as string;
    settle(byId.get(id) as JobRecord);
    for (const dependentId of dependents.get(id) ?? []) {
      if (cycleNodes.has(dependentId)) continue;
      const remaining = (indegree.get(dependentId) as number) - 1;
      indegree.set(dependentId, remaining);
      if (remaining === 0) queue.push(dependentId);
    }
  }
  for (const record of records) if (!cycleNodes.has(record.id) && !status.has(record.id)) settle(record);
}

/** Every job and matrix combination of the commit's pull_request workflows (and push-only workflows for the head branch). */
export function listWorkflowJobs(sources: readonly WorkflowSource[], options: ListWorkflowJobsOptions): WorkflowJobEntry[] {
  const sorted = [...sources].sort((a, b) => a.path.localeCompare(b.path));
  const budget = matrixBudget();
  const graph = actionGraph(options.actions);
  const results = sorted.map((source) => processWorkflow(source, options, budget, graph));
  const limit = Number.isFinite(options.maxJobs) ? Math.max(0, Math.floor(options.maxJobs)) : Number.POSITIVE_INFINITY;
  let used = 0;
  for (const result of results) {
    const processed = new Set<string>();
    const order: JobRecord[] = [];
    for (const record of result.records) {
      if (processed.has(record.id)) continue;
      const visiting = new Set<string>([record.id]);
      const stack: { record: JobRecord; next: number }[] = [{ record, next: 0 }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1] as { record: JobRecord; next: number };
        const needs = frame.record.needs;
        if (frame.next < needs.length) {
          const needed = result.byId.get(needs[frame.next++] as string);
          if (!needed || processed.has(needed.id) || visiting.has(needed.id)) continue;
          visiting.add(needed.id);
          stack.push({ record: needed, next: 0 });
        } else {
          stack.pop();
          visiting.delete(frame.record.id);
          processed.add(frame.record.id);
          order.push(frame.record);
        }
      }
    }
    for (const record of order) {
      const blocked = record.needs.some((need) => {
        const needed = result.byId.get(need);
        return needed !== undefined && jobStatus(needed) === "not-run";
      });
      for (const entry of record.entries) {
        if (entry.verdict.kind !== "run" && entry.verdict.kind !== "partial") continue;
        if (blocked) {
          entry.verdict = { kind: "not-run", code: "needed-job-not-run", reason: "a needed job is not fully run" };
        } else if (used >= limit) {
          entry.verdict = { kind: "not-run", code: "max-jobs", reason: `the commit job limit of ${limit} was reached` };
        } else {
          used += 1;
        }
      }
    }
  }
  return results.flatMap((result) => result.entries);
}
