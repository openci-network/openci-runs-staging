import { posix } from "node:path";
import { actionSends, deliveryOf, NEVER_SENDS, onlyCarries, pushedRefs, runsTests } from "./delivery.ts";
import { condition, conditionReferencesSecrets, evaluate, interpolate, looseEqual, NO_HIT, numberText, referencesSecrets, runtimeCondition, templateSources, UNKNOWN, UnknownName, type CompiledRuntimeCondition, type Lookup, type RuntimeLookup, type Value } from "./expression.ts";
import { BINSTALL_INSTALL, COMPONENT_TOOL_DIR, DENO_INSTALL, rustupInstall, SHELL_HELPERS, SPARSE_HELPER, sq, TOOL_HELPERS, UV_INSTALL } from "./install-scripts.ts";
import { hasUnknown, runHold } from "./local-action.ts";
import { hasNoEffect, isPreparation, onlyDelivers, setsUp, type Gaps } from "./run-gaps.ts";
import { needsRealSudo, shellCommands } from "./shell-words.ts";
import { isTestCommand } from "./test-command.ts";
import { readTreeText, type TreeFile } from "./tree.ts";
import { asObj, asText, parseYaml, scalarText, type Obj, type YamlValue } from "./yaml.ts";

/** Below the 128 KiB Linux allows for one argument; it leaves room for the prelude, so a job's own text may still be about 64 KiB. */
export const MAX_DERIVED_BYTES = 72 * 1024;
export const MAX_WORKFLOW_BYTES = 256 * 1024;
const MAX_WORKFLOW_FILES = 32;
const WORKSPACE = "/work";
const RUNNER_TEMP = "/root/runner-temp";
export const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ACTION_PATH = /^(?:[^/]+\/)*action\.ya?ml$/i;
const TRIGGERS = ["push", "pull_request"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_LIMIT = 120;

export interface WorkflowSource {
  path: string;
  text: string;
}

export interface EventContext {
  name: string;
  action: string;
  headRef: string;
  baseRef: string;
}

export interface DerivedContext {
  sha: string;
  repository: string;
  /** The source is not here yet: a checkout with a certain sparse-checkout gets it itself. */
  sparse?: boolean;
  /** The repository's own action.yml files by directory (`.github/actions/setup`), for `uses: ./...` composite steps. */
  actions?: Readonly<Record<string, string>>;
  /** Event values for expressions; absent keeps the push event the runner assumed before. */
  event?: EventContext;
}

export interface StepReport {
  index: number;
  name: string;
  outcome: "run" | "mapped" | "skipped";
  detail: string;
}

export interface DerivedWorkflow {
  file: string;
  job: string;
  /** The place of the matrix combination that runs among all of the job's, when the runner chose it. */
  combo?: number;
  script: string;
  steps: StepReport[];
  /** What this run does not do as GitHub would. */
  gaps: Gaps;
  /** Whether GitHub runs the job depends on an earlier job, which the runner does not run. */
  gated?: boolean;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, NAME_LIMIT);
/** A comment of the derived script. It stays on one line whatever the repository wrote, so nothing after a line break becomes a command. */
const comment = (text: string): string => `# ${text.replace(/\s+/g, " ")}`;
export const isMacOrWindows = (text: string): boolean => /macos|windows/i.test(text);
/** A working-directory resolved inside the job's GITHUB_WORKSPACE, or null when it points outside it. */
const workspaceDir = (text: string): string | null => {
  const resolved = posix.resolve(WORKSPACE, text);
  return resolved === WORKSPACE || resolved.startsWith(`${WORKSPACE}/`) ? resolved : null;
};

/** The normalized directory of a local `uses: ./dir` action, or null when it is not local or leaves the repository. */
export function localActionPath(uses: string): string | null {
  if (!uses.startsWith("./")) return null;
  const dir = posix.normalize(uses.slice(2)).replace(/\/+$/, "");
  return dir.startsWith("..") ? null : dir;
}

/** A local action's directory and action.yml text, read from the map's own keys only; null when it is not here. */
export function localAction(uses: string, actions: DerivedContext["actions"]): { dir: string; text: string } | null {
  const dir = localActionPath(uses);
  if (dir === null || actions === undefined || !Object.hasOwn(actions, dir)) return null;
  const text = actions[dir];
  return text === undefined ? null : { dir, text };
}

export function triggers(on: YamlValue | undefined): Set<string> {
  if (typeof on === "string") return new Set([on]);
  if (Array.isArray(on)) return new Set(on.filter((value): value is string => typeof value === "string"));
  return new Set(Object.keys(asObj(on) ?? {}));
}

const matrixEntries = (value: YamlValue | undefined): Obj[] => (Array.isArray(value) ? value.map(asObj).filter((entry): entry is Obj => entry !== null) : []);

interface MatrixParts {
  axes: [string, YamlValue[]][];
  include: Obj[];
  exclude: Obj[];
}

function matrixParts(job: Obj): MatrixParts | null {
  const matrix = asObj(asObj(job.strategy)?.matrix);
  const axes = Object.entries(matrix ?? {}).filter(([key, values]) => key !== "include" && key !== "exclude" && Array.isArray(values)) as [string, YamlValue[]][];
  const include = matrixEntries(matrix?.include);
  if (!matrix || (axes.length === 0 && include.length === 0)) return null;
  return { axes, include, exclude: matrixEntries(matrix.exclude) };
}

/** GitHub runs at most 256 jobs of one matrix. */
export const MATRIX_JOB_LIMIT = 256;

/** What is left to spend on the matrices of one commit: combinations tried and comparisons for CPU, stored size for memory. */
export interface MatrixBudget {
  work: number;
  size: number;
}

/** One stored item or key costs 64 units; 100,000 stored items for one commit stays in tens of MB (2M items reached about 800 MB). */
const ITEM_COST = 64;
const SIZE_LIMIT = 100_000 * ITEM_COST;
const WORK_LIMIT = 2_000_000;

/** One budget covers every workflow file of a commit, because the repository decides how many files and jobs there are. */
export const matrixBudget = (): MatrixBudget => ({ work: WORK_LIMIT, size: SIZE_LIMIT });

/** `shown` has, for each combination, the values GitHub puts in the job's name: not the ones an `include` entry added to it. */
export type MatrixPlan = { kind: "ok"; combos: Obj[]; shown: Obj[] } | { kind: "too-large" } | { kind: "invalid"; code: "matrix-duplicate-keys"; reason: string };

/** Stands for an object or a list in `buildLeaves`: it is never equal to a single value. */
const CONTAINER = Symbol("container");
type Leaf = string | number | boolean | null | typeof CONTAINER;

const textCost = (text: string): number => ITEM_COST + text.length;
/** Size of a value: every item or key at any depth costs ITEM_COST, plus the characters of its keys and texts. */
function valueSize(value: YamlValue): number {
  if (value === null || typeof value !== "object") return ITEM_COST + (typeof value === "string" ? value.length : 0);
  if (Array.isArray(value)) return ITEM_COST + value.reduce<number>((sum, item) => sum + valueSize(item), 0);
  return ITEM_COST + Object.entries(value).reduce((sum, [key, item]) => sum + textCost(key) + valueSize(item), 0);
}

/** GitHub's dictionaries compare keys without letter case, so a mapping with two such keys is refused. */
function duplicateCaseKeys(value: YamlValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(duplicateCaseKeys);
  const seen = new Set<string>();
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) return true;
    seen.add(lower);
    if (duplicateCaseKeys(item)) return true;
  }
  return false;
}

/** Whether any mapping in the job's matrix has two keys that differ only in letter case. */
export function matrixDuplicateKeys(job: Obj): boolean {
  const matrix = asObj(asObj(job.strategy)?.matrix);
  return matrix !== null && duplicateCaseKeys(matrix);
}

interface SizedPair {
  key: string;
  value: YamlValue;
  keyCost: number;
  valueCost: number;
  size: number;
}

/** Size of a mapping once, with every key and value size kept for reuse. */
function sizedPairs(entry: Obj): { pairs: SizedPair[]; size: number } {
  let size = ITEM_COST;
  const pairs = Object.entries(entry).map(([key, value]) => {
    const keyCost = textCost(key);
    const valueCost = valueSize(value);
    size += keyCost + valueCost;
    return { key, value, keyCost, valueCost, size: keyCost + valueCost };
  });
  return { pairs, size };
}

/** The product of the axes one combination at a time, the last axis changing fastest. */
function* product<T>(axes: readonly (readonly T[])[]): Generator<T[]> {
  const at = axes.map(() => 0);
  for (;;) {
    yield axes.map((values, i) => values[at[i] as number] as T);
    let i = axes.length - 1;
    while (i >= 0 && ++(at[i] as number) === axes[i]?.length) at[i--] = 0;
    if (i < 0) return;
  }
}

/**
 * Combinations GitHub expands from a matrix: the product of the declared axes (an empty axis leaves none) without the
 * `exclude` entries, then each `include` entry adds its new keys to every matching combination or, when it matches no
 * combination, becomes a combination of its own. One empty combination when the job declares no matrix.
 * "too-large" as soon as more than MATRIX_JOB_LIMIT are left, which GitHub refuses, or the commit's budget is spent.
 */
export function matrixPlan(job: Obj, budget: MatrixBudget): MatrixPlan {
  if (matrixDuplicateKeys(job)) {
    return { kind: "invalid", code: "matrix-duplicate-keys", reason: "matrix mapping has keys that differ only in letter case" };
  }
  const parts = matrixParts(job);
  if (!parts) return { kind: "ok", combos: [{}], shown: [{}] };
  if (parts.axes.some(([, values]) => values.length === 0)) return { kind: "ok", combos: [], shown: [] };
  if (budget.work <= 0 || budget.size <= 0) return { kind: "too-large" };
  // Every stored item, key and text character charges this one size meter before it is stored.
  const charge = (size: number): boolean => {
    budget.size -= size;
    return budget.size >= 0;
  };
  const spendWork = (work: number): boolean => {
    budget.work -= work;
    return budget.work >= 0;
  };
  // Paths are integer ids from a per-matrix trie: (parent id, lower-cased key) -> id. No joined string can collide.
  const children = new Map<number, Map<string, number>>();
  let nextId = 1;
  const intern = (parent: number, key: string): number => {
    let map = children.get(parent);
    if (!map) children.set(parent, (map = new Map()));
    const lower = key.toLowerCase();
    let id = map.get(lower);
    if (id === undefined) map.set(lower, (id = nextId++));
    return id;
  };
  const buildLeaves = (value: YamlValue): Map<number, Leaf> => {
    const leaves = new Map<number, Leaf>();
    const visit = (path: number, item: YamlValue): void => {
      if (item === null || typeof item !== "object") {
        leaves.set(path, item);
        return;
      }
      leaves.set(path, CONTAINER);
      for (const [key, child] of Object.entries(item)) visit(intern(path, key), child);
    };
    visit(0, value);
    return leaves;
  };
  type AxisValue = { key: string; value: YamlValue; keyCost: number; size: number; leaves?: Map<number, Leaf> };
  const axes: AxisValue[][] = parts.axes.map(([key, values]) => {
    const keyCost = textCost(key);
    return values.map((value) => ({ key, value, keyCost, size: valueSize(value) }));
  });
  type Combo = AxisValue[];
  const axisOf = new Map(parts.axes.map(([key], index) => [key.toLowerCase(), index]));
  const isAxis = (key: string): boolean => axisOf.has(key.toLowerCase());
  // GitHub compares every leaf of an entry with `==` (MatrixFilter in actions/runner's MatrixBuilder.cs).
  const filterOf = (sized: { pairs: SizedPair[]; size: number }): { cost: number; matches: (combo: Combo) => boolean | "too-large" } | null => {
    const axisPairs = sized.pairs.flatMap((pair) => {
      const axis = axisOf.get(pair.key.toLowerCase());
      return axis === undefined ? [] : [{ axis, pair }];
    });
    if (axisPairs.length > 0) {
      const filterSize = axisPairs.length === sized.pairs.length ? sized.size : ITEM_COST + axisPairs.reduce((sum, { pair }) => sum + pair.size, 0);
      if (!charge(filterSize)) return null;
    }
    const leaves: { axis: number; path: number; value: string | number | boolean | null }[] = [];
    for (const { axis, pair } of axisPairs) {
      for (const [path, value] of buildLeaves(pair.value)) if (value !== CONTAINER) leaves.push({ axis, path, value });
    }
    // A long text counts as several comparisons.
    const cost = leaves.reduce((sum, { value }) => sum + 1 + (typeof value === "string" ? Math.floor(value.length / 100) : 0), 1);
    const matches = (combo: Combo): boolean | "too-large" => {
      for (const { axis, path, value } of leaves) {
        const axisValue = combo[axis] as AxisValue;
        if (axisValue.leaves === undefined) {
          if (!charge(axisValue.size)) return "too-large";
          axisValue.leaves = buildLeaves(axisValue.value);
        }
        const found = axisValue.leaves.get(path) ?? null;
        if (found === CONTAINER || (typeof found === "string" && typeof value === "string" && found.length !== value.length)) return false;
        if (!looseEqual(value, found)) return false;
      }
      return true;
    };
    return { cost, matches };
  };
  // GitHub refuses an exclude key that is no axis; here such an entry matches nothing.
  const exclude: { cost: number; matches: (combo: Combo) => boolean | "too-large" }[] = [];
  for (const entry of parts.exclude) {
    if (!Object.keys(entry).every(isAxis)) continue;
    const filter = filterOf(sizedPairs(entry));
    if (filter === null) return { kind: "too-large" };
    exclude.push(filter);
  }
  const original: Combo[] = [];
  const originalSizes: number[] = [];
  for (const combo of axes.length > 0 ? product(axes) : []) {
    if (!spendWork(1 + axes.length)) return { kind: "too-large" };
    let excluded = false;
    for (const { cost, matches } of exclude) {
      if (!spendWork(cost)) return { kind: "too-large" };
      const verdict = matches(combo);
      if (verdict === "too-large") return { kind: "too-large" };
      excluded = verdict;
      if (excluded) break;
    }
    if (excluded) continue;
    const size = ITEM_COST + combo.reduce((sum, value) => sum + value.keyCost + value.size, 0);
    if (!charge(size)) return { kind: "too-large" };
    original.push(combo);
    originalSizes.push(size);
    if (original.length > MATRIX_JOB_LIMIT) return { kind: "too-large" };
  }
  const shown: Obj[] = original.map((combo) => Object.fromEntries(combo.map(({ key, value }) => [key, value])));
  const shownSizes = [...originalSizes];
  const extras: Map<string, { key: string; value: YamlValue; size: number }>[] = original.map(() => new Map());
  for (const entry of parts.include) {
    const sized = sizedPairs(entry);
    const filter = filterOf(sized);
    if (filter === null) return { kind: "too-large" };
    const { cost, matches } = filter;
    const extraPairs = sized.pairs.filter((pair) => !isAxis(pair.key));
    let matched = false;
    for (const [index, combo] of original.entries()) {
      if (!spendWork(cost)) return { kind: "too-large" };
      const verdict = matches(combo);
      if (verdict === "too-large") return { kind: "too-large" };
      if (!verdict) continue;
      matched = true;
      const map = extras[index] as Map<string, { key: string; value: YamlValue; size: number }>;
      for (const pair of extraPairs) {
        const lower = pair.key.toLowerCase();
        const existing = map.get(lower);
        const size = existing === undefined ? pair.size : textCost(existing.key) + pair.valueCost;
        if (!charge(size)) return { kind: "too-large" };
        map.set(lower, { key: existing?.key ?? pair.key, value: pair.value, size });
      }
    }
    if (matched) continue;
    if (!spendWork(1) || !charge(sized.size)) return { kind: "too-large" };
    const added = Object.fromEntries([...sized.pairs.filter((pair) => isAxis(pair.key)), ...sized.pairs.filter((pair) => !isAxis(pair.key))].map((pair) => [pair.key, pair.value]));
    shown.push(added);
    shownSizes.push(sized.size);
    if (shown.length > MATRIX_JOB_LIMIT) return { kind: "too-large" };
  }
  const combos: Obj[] = [];
  for (let index = 0; index < shown.length; index++) {
    const map = extras[index];
    if (!map || map.size === 0) {
      combos.push(shown[index] as Obj);
      continue;
    }
    let size = shownSizes[index] as number;
    for (const extra of map.values()) size += extra.size;
    if (!charge(size)) return { kind: "too-large" };
    // Not by assignment, which would lose a key named `__proto__`.
    combos.push(Object.fromEntries([...Object.entries(shown[index] as Obj), ...[...map.values()].map(({ key, value }) => [key, value] as const)]));
  }
  return { kind: "ok", combos, shown };
}

/** Distinct values every matrix key, in lower case, takes across the combinations. */
export function matrixCandidates(combos: readonly Obj[]): ReadonlyMap<string, YamlValue[]> {
  const lists = new Map<string, Set<YamlValue>>();
  for (const combo of combos) {
    for (const [name, value] of Object.entries(combo)) {
      const key = name.toLowerCase();
      const values = lists.get(key);
      if (values) values.add(value);
      else lists.set(key, new Set([value]));
    }
  }
  return new Map([...lists].map(([key, values]) => [key, [...values]]));
}

/** The matrix combinations to choose from, by their index: those without a macOS/Windows value, or all when every one has such a value. */
export function runnableCombos(combos: readonly Obj[]): number[] {
  const isOther = (value: YamlValue): boolean => typeof value === "string" && isMacOrWindows(value);
  const all = [...combos.keys()];
  const linux = all.filter((index) => !Object.values(combos[index]!).some(isOther));
  return linux.length > 0 ? linux : all;
}

export function runnerLabels(runsOn: YamlValue | undefined): YamlValue[] {
  const convert = (value: YamlValue): YamlValue => (typeof value === "number" ? numberText(value) : value);
  const text = scalarText(runsOn);
  if (text !== null) return [text];
  if (Array.isArray(runsOn)) return runsOn.map(convert);
  const labels = asObj(runsOn)?.labels;
  const label = scalarText(labels);
  return label !== null ? [label] : Array.isArray(labels) ? labels.map(convert) : [];
}

const GITHUB_IMAGE = /^ubuntu-(?:latest|slim|\d\d\.\d\d)(?:-arm)?$/i;

/**
 * runner.environment. GitHub says "self-hosted" when the repository's owner set the runner up. OpenCI's is not one: like GitHub's own
 * it is a fresh machine from somebody else. So a job written for a GitHub image sees "github-hosted". Any other job may count on its
 * owner's machine, and the value stays unknown (null). An expression the runner cannot decide counts when its fallback is such an image.
 */
function runnerEnvironment(runsOn: YamlValue | undefined, lookup: Lookup): string | null {
  const labels = asObj(runsOn)?.group === undefined ? runnerLabels(runsOn) : [];
  const isGithubs = (label: YamlValue): boolean => {
    if (typeof label !== "string") return false;
    const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/s.exec(label)?.[1];
    if (whole === undefined) return GITHUB_IMAGE.test(label);
    let value: ReturnType<typeof evaluate> = UNKNOWN;
    try {
      value = evaluate(whole, lookup);
    } catch {
      return false;
    }
    return GITHUB_IMAGE.test(value === UNKNOWN ? (/\|\|\s*'([^']*)'\s*$/.exec(whole)?.[1] ?? "") : typeof value === "number" ? numberText(value) : String(value));
  };
  return labels.length > 0 && labels.every(isGithubs) ? "github-hosted" : null;
}

export function runsOnLinux(runsOn: YamlValue | undefined, lists: ReadonlyMap<string, YamlValue[]>): boolean {
  let linux = false;
  let other = false;
  let selfHosted = false;
  for (const label of runnerLabels(runsOn)) {
    if (typeof label !== "string") continue;
    if (label.includes("${{")) {
      // A matrix value is the whole label: one that names neither macOS nor Windows is a runner of the user's own.
      const only = /^\$\{\{\s*matrix(?:\.([A-Za-z0-9_-]+)|\[\s*['"]([A-Za-z0-9_-]+)['"]\s*\])\s*\}\}$/.exec(label.trim());
      if (only && (lists.get(((only[1] ?? only[2]) as string).toLowerCase()) ?? []).some((value) => { const text = scalarText(value); return text !== null && !isMacOrWindows(text); })) {
        linux = true;
        continue;
      }
      const systems = [...label.matchAll(/'([^']*)'/g)].map((match) => match[1] as string);
      for (const [, dotAxis, bracketAxis] of label.matchAll(/matrix(?:\.([A-Za-z0-9_-]+)|\[\s*['"]([A-Za-z0-9_-]+)['"]\s*\])/g)) {
        const axis = ((dotAxis ?? bracketAxis) as string).toLowerCase();
        systems.push(...(lists.get(axis) ?? []).flatMap((value) => { const text = scalarText(value); return text === null ? [] : [text]; }));
      }
      const known = systems.filter((system) => /ubuntu|linux|macos|windows/i.test(system));
      const linuxSystem = known.some((system) => /ubuntu|linux/i.test(system));
      linux ||= known.length === 0 || linuxSystem;
      if (known.length > 0 && !linuxSystem) other = true;
    } else if (/ubuntu|linux/i.test(label)) linux = true;
    else if (isMacOrWindows(label)) other = true;
    else if (label === "self-hosted") selfHosted = true;
  }
  return linux || (selfHosted && !other);
}

interface Candidate {
  file: string;
  id: string;
  job: Obj;
  workflow: Obj;
  /** The matrix combinations that may run, in the order they are tried; `index` is the place among all of the job's. */
  combos: readonly { matrix: Obj; index: number }[];
  rank: readonly number[];
}

/** Tests first, then a name with only `latest`, then `test-passed`, which reports how other jobs went, ci/check, build and anything else. */
const NAME_ORDER = [/(?<!la)test(?!ed|s?[-_ ]*passed)/i, /latest/i, /test/i, /(^|[^a-z])ci([^a-z]|$)|check/i, /build/i, /(?:)/];

/** Names of jobs that hand something out; `check-release` and `release-build` check or build a release, and "not a release gate" is none. */
const delivers = (name: string): boolean => /deploy|publish|release|testflight/i.test(name.replace(/(?:check|build)[-_ ]*release|release[-_ ]*(?:check|build)|\b(?:not|never|without)\b[^.,;()]*/gi, ""));

export function isDeliveryJob(id: string, job: Obj): boolean {
  const label = [id, asText(job.name) ?? ""].join(" ");
  return delivers(label) && !/(?<!la|at)test(?!flight|[-_ ]?pypi)/i.test(label);
}

/** A delivery job whose name says nothing of another kind of work: `deploy`, not `lint-and-deploy` or `build_and_publish`. */
const onlyNamedDelivery = (id: string, job: Obj): boolean => isDeliveryJob(id, job) && !/(?:^|[^a-z])ci(?:[^a-z]|$)|check|build|lint|verif|valid/i.test(`${id} ${asText(job.name) ?? ""}`);

/** The only shell text a gate may hold. Anything else, also a plain assignment, makes the job an ordinary one. */
const GATE_COMMAND = /(?:(if|elif|then|else|do|!)|(\[\[)|echo|printf|exit|test|\[|true|false|:|for|fi|done|continue|break)(?=[\s;]|$)/y;
const GATE_END = /[\r\n;]|&&|\|\|/y;
/** The text of an expression becomes shell, so only the results of `needs` may stand in a script. */
const GATE_WORD = /"(?:[^"\\$`]|\\[^$\n]|\$(?=\w)|\$\{\w+\}|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\})*"|'(?:[^'$`]|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\})*'|\$\w+|\$\{\w+\}|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\}|(?:>>[ \t]*(?:"\$GITHUB_STEP_SUMMARY"|"\$\{GITHUB_STEP_SUMMARY\}"|\$GITHUB_STEP_SUMMARY|\$\{GITHUB_STEP_SUMMARY\})|>&2)(?=[\s;]|$)|[\w.\/:=!,%@+-]+|\]/y;
const GATE_SPACE = /[ \t]+/y;
const GATE_STEP_KEYS = new Set(["name", "id", "if", "env", "run", "shell", "timeout-minutes"]);
const READS_NEEDS = /\bneeds(?:\.|\[|\s*\))/;
/** Variables that make bash read a file or a library before its script. */
const STARTUP_ENV = /^(?:BASH|LD_|PATH$|ENV$)/;

/** Whether a script only compares values, prints and exits. It is read once, up to the first text that is not known. */
function onlyChecks(run: string): boolean {
  let at = 0;
  let command = true; // whether the next word is a command
  let condition = false; // between [[ and ]]
  const next = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(run);
    if (found) at = pattern.lastIndex;
    return found;
  };
  while (at < run.length) {
    const spaced = next(GATE_SPACE) !== null || at === 0 || /[\n;]/.test(run[at - 1]!);
    if (at === run.length) break;
    if (spaced && run[at] === "#") {
      const end = run.indexOf("\n", at);
      const comment = run.slice(at, end < 0 ? run.length : end);
      if (comment.includes("${{")) return false; // GitHub fills it in before bash sees a comment
      at += comment.length;
    } else if (condition && spaced && run.startsWith("]]", at)) {
      at += 2;
      condition = false;
    } else if (next(GATE_END)) {
      command = !condition;
    } else if (command) {
      const word = next(GATE_COMMAND);
      if (!word) return false;
      command = word[1] !== undefined;
      condition = word[2] !== undefined;
    } else if (!next(GATE_WORD)) return false;
  }
  return !condition;
}

/** A job that certainly only checks the results of its `needs`. When that is not certain, it is an ordinary job. */
function gateOnly(job: Obj, workflow: Obj): boolean {
  if (job.needs === undefined || !Array.isArray(job.steps) || job.steps.length === 0) return false;
  const steps = job.steps.map((step) => asObj(step) ?? {});
  if (!steps.every((step) => asText(step.run) !== null && Object.keys(step).every((key) => GATE_STEP_KEYS.has(key)))) return false;
  const shells = [...steps, ...[workflow, job].map((owner) => asObj(asObj(owner.defaults)?.run) ?? {})].map(({ shell }) => shell);
  if (!shells.every((shell) => shell === undefined || shell === "bash")) return false;
  if ([workflow, job, ...steps].some(({ env }) => env !== undefined && (asObj(env) === null || Object.keys(asObj(env) ?? {}).some((name) => STARTUP_ENV.test(name))))) return false;
  const reads = [job, ...steps].some((part) => {
    const texts = [...Object.values(asObj(part.env) ?? {}).map(asText), asText(part.run)?.replace(/(^|[\s;])#[^\n]*/g, "$1")];
    return [asText(part.if), ...texts.flatMap((text) => text?.match(/\$\{\{[^{}]*\}\}/g) ?? [])].some((text) => READS_NEEDS.test(text?.replace(/'[^']*'/g, "''") ?? ""));
  });
  return reads && steps.every((step) => onlyChecks(asText(step.run) ?? ""));
}

/**
 * test jobs first, then ci/check, then build, then anything else; jobs that wait on others come after those that do not.
 * Deploy, publish and release jobs come after all of these, in the same order: one is chosen only when no other job can be.
 * A job that only checks the results of its `needs` comes after every other job that delivers nothing.
 */
function rankJob(file: string, id: string, job: Obj, workflow: Obj, order: number): readonly number[] {
  const label = [id, asText(job.name) ?? ""].join(" ");
  const last = isDeliveryJob(id, job);
  const tier = NAME_ORDER.findIndex((pattern) => pattern.test(last ? label.replace(/latest/gi, "") : label));
  const fileScore = /(?<!la)test|ci/i.test(posix.basename(file)) ? 0 : 1;
  return [last ? 1 : 0, gateOnly(job, workflow) ? 1 : 0, tier, job.needs === undefined ? 0 : 1, fileScore, order];
}

export type JobProblem = "reusable-workflow" | "runs-on-not-linux" | "services" | "container" | "if-secrets" | "no-steps";
const JOB_PROBLEM_TEXT: Record<JobProblem, string> = {
  "reusable-workflow": "reusable workflow job",
  "runs-on-not-linux": "runs-on is not linux",
  services: "uses services",
  container: "uses a container",
  "if-secrets": "if references secrets",
  "no-steps": "no steps",
};

export function jobProblems(job: Obj, lists: ReadonlyMap<string, YamlValue[]>): JobProblem[] {
  const problems: JobProblem[] = [];
  if (job.uses !== undefined) problems.push("reusable-workflow");
  if (!runsOnLinux(job["runs-on"], lists)) problems.push("runs-on-not-linux");
  if (job.services !== undefined) problems.push("services");
  if (job.container !== undefined) problems.push("container");
  const condText = asText(job.if);
  if (condText !== null && conditionReferencesSecrets(condText)) problems.push("if-secrets");
  if (!Array.isArray(job.steps)) problems.push("no-steps");
  return problems;
}

function ineligible(job: Obj, lists: ReadonlyMap<string, YamlValue[]>): string | null {
  const [problem] = jobProblems(job, lists);
  return problem === undefined ? null : JOB_PROBLEM_TEXT[problem];
}

function collectCandidates(sources: readonly WorkflowSource[]): Candidate[] {
  const out: Candidate[] = [];
  const budget = matrixBudget();
  let order = 0;
  for (const source of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    let workflow: Obj | null;
    try {
      workflow = asObj(parseYaml(source.text));
    } catch {
      continue;
    }
    const jobs = asObj(workflow?.jobs);
    if (!workflow || !jobs || !TRIGGERS.some((event) => triggers(workflow.on).has(event))) continue;
    for (const [id, value] of Object.entries(jobs)) {
      const job = asObj(value);
      if (!job) continue;
      const plan = matrixPlan(job, budget);
      if (plan.kind !== "ok" || plan.combos.length === 0 || ineligible(job, matrixCandidates(plan.combos)) !== null) continue;
      out.push({ file: source.path, id, job, workflow, combos: runnableCombos(plan.combos).map((index) => ({ matrix: plan.combos[index]!, index })), rank: rankJob(source.path, id, job, workflow, order++) });
    }
  }
  return out.sort((a, b) => {
    for (let i = 0; i < a.rank.length; i++) if (a.rank[i] !== b.rank[i]) return (a.rank[i] as number) - (b.rank[i] as number);
    return 0;
  });
}

/** What surrounds the current job step. */
interface Surroundings {
  before: readonly YamlValue[];
  after: readonly YamlValue[];
  /** runner.environment, or null when the job could depend on its owner's own machine. */
  environment: string | null;
}

interface JobState {
  matrix: Obj;
  env: Record<string, string>;
  /** Env names whose secret-referencing definition was left out: they shadow any outer value and read as empty strings. */
  masked: ReadonlySet<string>;
  /** Env names whose value the runner does not know, the masked ones included. */
  unsure: ReadonlySet<string>;
  /** Outcome of the steps compiled so far, by step id: the script stops at the first failure, so a kept step is a success. */
  steps: Record<string, Value>;
  /** Cache outputs by step id. This runner restores no cache, so there is never a hit or a matched key. */
  cacheOutputs: Record<string, Readonly<Record<string, string | typeof NO_HIT>>>;
  /** Shell array elements holding each step id's runtime outcome and conclusion. */
  stepVars: Record<string, { outcome: string; conclusion: string }>;
  ctx: DerivedContext;
  /** `inputs.*` inside a local composite action, by lower-case name. */
  inputs?: Record<string, Value>;
  /** Inputs of the local action that hold a secret. */
  secretInputs: ReadonlySet<string>;
  /** `github.action_path` inside a local composite action. */
  actionPath?: string;
  /** Inside a local composite action: the env of the `uses:` step, given to each inner step instead of the job's shell so it ends with the action. */
  actionEnv?: ResolvedEnv;
  /** Set when deriving again without local actions: the reason each is skipped. */
  noActions?: string;
  around: Surroundings;
  /** Why no local action may run any more: an earlier job step, and what it did (runHold). */
  held?: string;
  /** How many local actions the current step is inside of. */
  depth: number;
  /** The next free element of the outcome arrays, for steps inside local actions. */
  slots: { next: number; bytes: number };
  gaps: Gaps;
  /** Inside a shell function wrapping a composite body; failures return from it instead of exiting the job. */
  inFunction?: boolean;
}

/** A value of the `matrix` context: null when it is not there, UNKNOWN for an object. Keys match in any letter case, as on GitHub. */
export function matrixValue(matrix: Obj, path: readonly string[]): Value {
  let current: YamlValue | undefined = matrix;
  for (const part of path) {
    const inner = asObj(current);
    if (!inner) return null;
    const key = Object.hasOwn(inner, part) ? part : Object.keys(inner).find((name) => name.toLowerCase() === part.toLowerCase());
    if (key === undefined) return null;
    current = inner[key];
  }
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" || current === null ? current : UNKNOWN;
}

/** Top-level keys of GitHub's push event; any other `github.event` property (`pull_request`, `release`, `action`) is empty. */
const PUSH_EVENT_KEYS = new Set(["after", "base_ref", "before", "commits", "compare", "created", "deleted", "enterprise", "forced", "head_commit", "installation", "organization", "pusher", "ref", "repository", "sender"]);

/** The `github` values that follow from the commit, the repository and the event; without one, the push event as before. */
export function githubValue(ctx: DerivedContext, path: readonly string[]): Value {
  const { sha, repository, event } = ctx;
  const [owner = "", name = ""] = repository.split("/");
  const isPush = event === undefined || event.name === "push";
  const known: [readonly string[], string][] = [
    [["workspace"], WORKSPACE],
    [["sha"], sha],
    [["repository"], repository],
    [["repository_owner"], owner],
    [["event_name"], event?.name ?? "push"],
    [["head_ref"], event ? event.headRef : ""],
    [["base_ref"], event ? event.baseRef : ""],
    [["server_url"], "https://github.com"],
    [["api_url"], "https://api.github.com"],
    [["graphql_url"], "https://api.github.com/graphql"],
    [["event", "repository", "name"], name],
    [["event", "repository", "full_name"], repository],
  ];
  if (isPush) known.push([["event", "after"], sha], [["event", "head_commit", "id"], sha]);
  if (event !== undefined) known.push([["event", "action"], event.action]);
  const value = known.find(([key]) => key.length === path.length && key.every((part, index) => part === path[index]))?.[1];
  if (value !== undefined) return value;
  return isPush && path[0] === "event" && path[1] !== undefined && !PUSH_EVENT_KEYS.has(path[1].toLowerCase()) ? "" : UNKNOWN;
}

function lookupFor(state: JobState): Lookup {
  return ([root, ...rest]) => {
    switch (root) {
      case "matrix":
        return matrixValue(state.matrix, rest);
      case "env":
        return state.masked.has(rest[0] as string) ? "" : (state.env[rest[0] as string] ?? UNKNOWN);
      case "inputs":
        // Input names are case-insensitive on GitHub; the map holds lower-case names.
        // The event is always a push, which has no inputs.
        return state.inputs ? (state.inputs[(rest[0] as string).toLowerCase()] ?? null) : "";
      case "steps":
        // No step with this id came before, so there is nothing to read. GitHub ignores the case of names: another spelling of an id is not known here.
        if (rest[0] === undefined || !Object.hasOwn(state.steps, rest[0])) return Object.keys(state.steps).some((id) => id.toLowerCase() === rest[0]?.toLowerCase()) ? UNKNOWN : "";
        if (rest[1] === "outcome" || rest[1] === "conclusion") return state.steps[rest[0]] as Value;
        return (rest[1] === "outputs" ? state.cacheOutputs[rest[0]]?.[rest[2] as string] : undefined) ?? UNKNOWN;
      case "runner":
        if (rest[0] === "environment" && rest.length === 1) return state.around.environment ?? UNKNOWN;
        return ({ os: "Linux", arch: "X64", temp: RUNNER_TEMP, name: "openci" } as Record<string, string>)[rest[0] as string] ?? UNKNOWN;
      case "github":
        if (rest[0] === "action_path") return state.actionPath ?? UNKNOWN;
        return githubValue(state.ctx, rest);
      default:
        return UNKNOWN;
    }
  };
}

/**
 * Lookup used while compiling an `if:` into bash: values the script learns at runtime (step outcomes and
 * conclusions, variables a previous step may have written to GITHUB_ENV) become shell references instead of UNKNOWN.
 * Masked env names read as empty even when an outer value or GITHUB_ENV would otherwise supply them.
 */
function runtimeLookupFor(state: JobState, stepEnv: ResolvedEnv): RuntimeLookup {
  const staticLookup = lookupFor(state);
  const masked = new Set(state.masked);
  for (const name of stepEnv.leftOut) masked.add(name);
  for (const name of Object.keys(stepEnv.values)) masked.delete(name);
  return (path) => {
    const [root, ...rest] = path;
    if (root === "env") {
      const name = rest[0];
      if (name !== undefined) {
        if (masked.has(name)) return "";
        const declared = stepEnv.values[name];
        if (declared !== undefined) return declared;
        if (ENV_NAME.test(name)) return { runtimeVariable: name };
      }
      return staticLookup(path);
    }
    if (root === "steps") {
      const id = rest[0];
      const property = rest[1];
      const vars = id === undefined ? undefined : state.stepVars[id];
      if (vars && (property === "outcome" || property === "conclusion")) {
        return { runtimeVariable: property === "outcome" ? vars.outcome : vars.conclusion };
      }
    }
    return staticLookup(path);
  };
}

interface ResolvedEnv {
  values: Record<string, string>;
  leftOut: string[];
  /** Names in `values` whose value the runner does not know. */
  unsure: string[];
}

/** The secrets a text asks for, also through an input of the local action it is in. */
function asksSecret(text: string, state: JobState): boolean {
  return referencesSecrets(text) || templateSources(text).some((source) => [...source.matchAll(/\binputs\.([\w-]+)/g)].some(([, name = ""]) => state.secretInputs.has(name.toLowerCase())));
}

/** Evaluates an env block in order; values that mention secrets are left out and reported. */
function resolveEnv(block: YamlValue | undefined, state: JobState, notes: string[]): ResolvedEnv {
  const values: Record<string, string> = {};
  const leftOut: string[] = [];
  const omitted = new Set<string>();
  const unsure = new Set<string>();
  const masked = new Set(state.masked);
  const baseLookup = lookupFor(state);
  // One lookup for the whole block: copying the values for every name would take quadratic time.
  const lookup: Lookup = (path) => {
    if (path[0] !== "env") return baseLookup(path);
    const name = path[1];
    if (name !== undefined && masked.has(name)) return "";
    if (name !== undefined && Object.hasOwn(values, name)) return values[name] as Value;
    return state.env[name as string] ?? UNKNOWN;
  };
  const known: Lookup = (path) => {
    const name = path[1] ?? "";
    return path[0] === "env" && (unsure.has(name) || omitted.has(name) || (state.unsure.has(name) && !Object.hasOwn(values, name))) ? UNKNOWN : lookup(path);
  };
  for (const [name, value] of Object.entries(asObj(block) ?? {})) {
    const text = asText(value);
    if (text === null || !ENV_NAME.test(name)) continue;
    if (asksSecret(text, state)) {
      notes.push(`env ${name} left out: it references secrets`);
      leftOut.push(name);
      omitted.add(name);
      masked.add(name);
      continue;
    }
    if (hasUnknown(text, known)) unsure.add(name);
    values[name] = interpolate(text, lookup);
  }
  return { values, leftOut, unsure: [...unsure] };
}

/** Layers one resolved env block over the job state: resolved values win, and names left out shadow any outer value and read as empty. */
function applyEnv(state: JobState, layer: ResolvedEnv): void {
  const env = { ...state.env, ...layer.values };
  const masked = new Set(state.masked);
  for (const name of layer.leftOut) {
    delete env[name];
    masked.add(name);
  }
  for (const name of Object.keys(layer.values)) masked.delete(name);
  state.unsure = unsureWith(state, layer);
  state.env = env;
  state.masked = masked;
}

/** The names whose value is not known once `layer` lies over the state's env. */
function unsureWith(state: JobState, layer: ResolvedEnv): ReadonlySet<string> {
  const known = new Set(Object.keys(layer.values));
  return new Set([...[...state.unsure].filter((name) => !known.has(name)), ...layer.leftOut, ...layer.unsure]);
}

/** One env block over another: inner values win, and a name the inner block left out for secrets hides the outer value. */
function overlayEnv(outer: ResolvedEnv | undefined, inner: ResolvedEnv): ResolvedEnv {
  if (!outer) return inner;
  const values = { ...outer.values, ...inner.values };
  for (const name of inner.leftOut) delete values[name];
  const unsure = [...outer.unsure.filter((name) => !Object.hasOwn(inner.values, name)), ...inner.unsure].filter((name) => Object.hasOwn(values, name));
  return { values, leftOut: [...new Set([...outer.leftOut, ...inner.leftOut])].filter((name) => !(name in values)), unsure };
}

/** Records what later `if:` expressions can know about a compiled step: its static outcome and where the script keeps the runtime one. */
function recordStep(state: JobState, step: Obj, compiled: Compiled, slot: number): void {
  const id = asText(step.id);
  if (!id) return;
  state.stepVars[id] = { outcome: `OPENCI_STEP_OUTCOME[${slot}]`, conclusion: `OPENCI_STEP_CONCLUSION[${slot}]` };
  // On a miss actions/cache sets no cache-hit (its README and src/restoreImpl.ts). What another step reports then is not known.
  const unset = compiled.report.detail === CONDITION_FALSE || /^actions\/cache(?:\/restore)?@/i.test(asText(step.uses) ?? "");
  state.cacheOutputs[id] = unset ? { "cache-hit": "", "cache-matched-key": "" } : { "cache-hit": NO_HIT };
  state.steps[id] = compiled.report.outcome === "skipped" ? "skipped" : compiled.continues || compiled.conditional ? UNKNOWN : "success";
}

const exportLines = (env: Record<string, string>): string[] => Object.entries(env).map(([name, value]) => `export ${name}=${sq(value)}`);

interface Mapped {
  outcome: "mapped" | "skipped";
  detail: string;
  command?: string;
}

const NOT_NEEDED = ["swatinem/rust-cache", "actions/cache", "actions/upload-artifact", "codecov/"];
const RUNTIME_NOTES: Record<string, { label: string; key: string; version: string }> = {
  "actions/setup-go": { label: "Go", key: "go-version", version: "go version" },
  "actions/setup-node": { label: "Node", key: "node-version", version: "node --version" },
  "oven-sh/setup-bun": { label: "Bun", key: "bun-version", version: "bun --version" },
  "actions/setup-python": { label: "Python", key: "python-version", version: "python3 --version" },
};

/** Whether any `${{ }}` expression in the text does not resolve to a concrete value (unknown, or null such as an undeclared matrix axis). */
function hasUnknownExpression(text: string, lookup: Parameters<typeof interpolate>[1]): boolean {
  for (const source of templateSources(text)) {
    try {
      const value = evaluate(source, lookup);
      if (value === UNKNOWN || value === null) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export const SPARSE_DETAIL = "only the files of sparse-checkout";
/** The checkout inputs under which the files are certain. An input that is not here (lfs, path) keeps every file. */
const SPARSE_INPUTS = new Set(["repository", "ref", "clean", "fetch-depth", "fetch-tags", "filter", "persist-credentials", "set-safe-directory", "show-progress", "sparse-checkout", "sparse-checkout-cone-mode", "submodules"]);
/** Commits of the actions/checkout releases before v3.5.3, which have no sparse-checkout and get every file (first 12 digits). */
const CHECKOUT_WITHOUT_SPARSE = new Set(
  "01aecccf739c 0717577d4573 0b496e91ec7a 1e204e9a9253 2036a08e25fa 24cb90801772 2541b1294d27 28c7f3d2b516 50fbc622fc4e 544eadc6bf3d 5a4ac9002d0b 722adc63f1aa 755da8c3cf11 7884fcad6b5d 83b7061638ee 86f86b36ef15 8e5e7e5ab8b3 8f4b7f848644 93ea575cb5d8 95784fc5bbed a12a3943b4bd a2ca40438991 a6747255bd19 a81bbbf8298c aabbfeb2ce60 ac593985615e af513c7a0160 b4483adec309 dc323e67f16f dcd71f646680 e2f20e631ae6 ec3a7ce11313 ec3afacf7f60 ee0669bd1cc5 f25a3a9f25bd".split(" "),
);
/** Actions that leave the repository's files alone, besides those mapAction knows. */
const FILES_UNTOUCHED = /^actions\/(?:setup-|cache(?:\/|$)|(?:upload|download)-artifact$)/;

const isCheckoutStep = (step: Obj): boolean => /^actions\/checkout@/i.test((asText(step.uses) ?? "").trim());

function hasSparseInput(ref: string): boolean {
  if (/^[0-9a-f]{40}$/i.test(ref)) return !CHECKOUT_WITHOUT_SPARSE.has(ref.slice(0, 12).toLowerCase());
  const [, major, minor, patch] = /^v(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(ref) ?? [];
  if (major === undefined || Number(major) < 3) return false;
  // Only whole versions are tagged besides the majors, and v3 is the last 3.x.
  return Number(major) > 3 || minor === undefined || Number(minor) > 5 || (Number(minor) === 5 && Number(patch) >= 3);
}

function isComposite(action: string): boolean {
  try {
    return (asText(asObj(asObj(parseYaml(action))?.runs)?.using) ?? "").trim().toLowerCase() === "composite";
  } catch {
    return false;
  }
}

/** Whether another step of the job surely leaves the files that the checkout made: no second checkout, also not inside an action. */
function keepsFiles(step: Obj | null, ctx: DerivedContext): boolean {
  const uses = asText(step?.uses)?.trim();
  if (step === null || uses === undefined) return step !== null;
  if (uses.startsWith("./")) {
    const text = localAction(uses, ctx.actions)?.text;
    // The code of a node or docker action can do anything to the files.
    return text !== undefined && isComposite(text) && ![...text.matchAll(/\buses\b['"]?\s*:\s*['"]?([^\s'"#]+)/g)].some(([, inner]) => !keepsFiles({ uses: inner as string }, { ...ctx, actions: {} }));
  }
  const action = uses.split("@")[0]!.toLowerCase();
  if (action === "actions/checkout") return false;
  const given = Object.fromEntries(Object.entries(asObj(step.with) ?? {}).map(([key, value]) => [key, asText(value) ?? ""]));
  return FILES_UNTOUCHED.test(action) || mapAction(uses, given, ctx, new Set()).outcome === "mapped";
}

/**
 * The sparse-checkout of a job's checkout step, as actions/checkout reads it. Null when it has none, and also whenever anything
 * about the files GitHub would have is not certain from the text alone: then the runner gets every file.
 */
function sparseCheckout(step: Obj, others: readonly YamlValue[], ctx: DerivedContext): { cone: boolean; patterns: string[] } | null {
  const uses = (asText(step.uses) ?? "").trim();
  if (!ctx.sparse || step.if !== undefined || !hasSparseInput(uses.split("@")[1] ?? "")) return null;
  const given = asObj(step.with) ?? {};
  for (const [name, value] of Object.entries(given)) {
    // The run's own commit and repository are the only expressions no earlier step can change.
    const text = (asText(value) ?? "${{").replace(name === "ref" ? /^\$\{\{\s*github\.sha\s*\}\}$/ : name === "repository" ? /^\$\{\{\s*github\.repository\s*\}\}$/ : /(?!)/, "");
    if (!SPARSE_INPUTS.has(name) || text.includes("${{")) return null;
  }
  const patterns = (asText(given["sparse-checkout"]) ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (patterns.length === 0 || !others.every((other) => keepsFiles(asObj(other), ctx))) return null;
  return { cone: ((asText(given["sparse-checkout-cone-mode"]) ?? "").trim() || "true").toUpperCase() === "TRUE", patterns };
}

function mapAction(uses: string, inputs: Record<string, string>, ctx: DerivedContext, unknownInputs: ReadonlySet<string>, sparse: { cone: boolean; patterns: string[] } | null = null): Mapped {
  const [name = "", ref = ""] = uses.split("@");
  const action = name.toLowerCase();
  const runtime = RUNTIME_NOTES[action];
  if (runtime) {
    const requested = inputs[runtime.key] ? `requested ${runtime.key} ${oneLine(inputs[runtime.key] as string)}, using the mounted ${runtime.label}:` : `using the mounted ${runtime.label}:`;
    const pythonShim = action === "actions/setup-python" ? ' && { command -v python >/dev/null 2>&1 || ln -s "$(command -v python3)" /usr/local/bin/python; }' : "";
    return { outcome: "mapped", detail: `mounted ${runtime.label} on PATH`, command: `openci_note ${sq(`${uses}: ${requested}`)} "$(${runtime.version} 2>&1 | head -n1)"${pythonShim}` };
  }
  if (action === "actions/checkout") {
    // GitHub trims every input.
    inputs = Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.trim()]));
    const repository = inputs.repository;
    if (repository !== undefined) {
      if (unknownInputs.has("repository")) return { outcome: "skipped", detail: "checks out an unknown repository" };
      // actions/checkout takes an empty repository as the current one.
      if (repository !== "" && repository.toLowerCase() !== ctx.repository.toLowerCase()) return { outcome: "skipped", detail: `checks out another repository (${oneLine(repository)})` };
    }
    if (unknownInputs.has("ref")) return { outcome: "skipped", detail: "checks out an unknown ref" };
    const ref = (inputs.ref ?? "").trim();
    if (ref !== "" && ref.toLowerCase() !== ctx.sha.toLowerCase()) return { outcome: "skipped", detail: `checks out another ref (${oneLine(ref)})` };
    if (unknownInputs.has("path")) return { outcome: "skipped", detail: "checks out into an unknown path" };
    const submodules = /^(true|recursive)$/i.test(inputs.submodules ?? "") ? (inputs.submodules as string).toLowerCase() : "false";
    const depth = /^\d{1,6}$/.test(inputs["fetch-depth"] ?? "") ? inputs["fetch-depth"] : "1";
    const path = inputs.path ?? "";
    const checkout = `openci_checkout ${submodules} ${depth}`;
    if (sparse) return { outcome: "mapped", detail: SPARSE_DETAIL, command: `openci_sparse ${depth} ${sparse.cone} ${sparse.patterns.map(sq).join(" ")} && ${checkout}` };
    if (path.trim() === "") return { outcome: "mapped", detail: "source is already at /work", command: checkout };
    const target = workspaceDir(path);
    if (target === null) return { outcome: "skipped", detail: `checks out outside the workspace (${oneLine(path)})` };
    if (target === WORKSPACE) return { outcome: "mapped", detail: "source is already at /work", command: checkout };
    const relative = target.slice(`${WORKSPACE}/`.length);
    return {
      outcome: "mapped",
      detail: `checks out the source at ${target}`,
      command: `${checkout} && openci_note ${sq(`${uses}: checks out the source at ${target}`)} && mkdir -p ${sq(target)} && tar -C ${sq(WORKSPACE)} --no-wildcards --exclude=${sq(`./${relative}`)} -cf - . | tar -C ${sq(target)} -xf -`,
    };
  }
  if (action === "dtolnay/rust-toolchain" || action === "actions-rs/toolchain" || action === "actions-rust-lang/setup-rust-toolchain") {
    const toolchain = inputs.toolchain || (/^(stable|beta|nightly(-[\d-]+)?|\d+\.\d+(\.\d+)?)$/.test(ref) ? ref : "stable");
    const list = (text: string | undefined): string[] => (text ?? "").split(/[\s,]+/).filter(Boolean);
    return { outcome: "mapped", detail: `rustup toolchain ${toolchain}`, command: rustupInstall({ toolchain, components: list(inputs.components), targets: list(inputs.targets ?? inputs.target) }) };
  }
  if (action === "taiki-e/install-action") {
    // `with: tool: a,b@1.2` or the tool as the ref (`taiki-e/install-action@cargo-nextest`); prebuilt binaries through cargo-binstall.
    const spec = inputs.tool ?? (/^v\d/.test(ref) ? "" : ref);
    const tools = spec.split(/[\s,]+/).filter(Boolean).map((t) => t.replace(/@latest$/, "").replace(/^nextest(?=@|$)/, "cargo-nextest"));
    if (tools.length === 0 || !tools.every((t) => /^[A-Za-z0-9._-]+(@[A-Za-z0-9.+_-]+)?$/.test(t))) return { outcome: "skipped", detail: `unsupported tool list ${oneLine(spec)}` };
    return { outcome: "mapped", detail: `cargo-binstall ${tools.join(" ")}`, command: `{ ${BINSTALL_INSTALL} && cargo-binstall --no-confirm ${tools.map(sq).join(" ")} >&2; } || openci_note ${sq(`${tools.join(" ")} could not be installed`)}` };
  }
  if (action === "astral-sh/setup-uv") return { outcome: "mapped", detail: "uv installed with the astral.sh installer", command: UV_INSTALL };
  if (action === "goto-bus-stop/setup-zig" || action === "mlugg/setup-zig") return { outcome: "mapped", detail: `zig ${oneLine(inputs.version || "of build.zig.zon or the latest release")}`, command: `openci_zig ${sq(inputs.version ?? "")}` };
  if (NOT_NEEDED.some((prefix) => action.startsWith(prefix))) return { outcome: "mapped", detail: "not needed (cache, artifact or coverage upload)" };
  return { outcome: "skipped", detail: `unsupported action ${oneLine(uses)}` };
}

export const CONDITION_FALSE = "condition is false";

interface Compiled {
  report: Omit<StepReport, "index">;
  lines: string[];
  continues: boolean;
  conditional: boolean;
  /** Why the local action this step is in may not run at all. */
  hold?: string;
  /** Whether this step, when it runs, can check the code (anything not surely preparation). */
  check: boolean;
  /** The commands of a run step with expressions filled in, and the environment they see. */
  filled?: { command: string; env: Readonly<Record<string, string>> };
}

/**
 * The step fields whose secret references skip the whole step. `env` is deliberately absent: like workflow and job
 * `env`, `resolveEnv` leaves a secret-referencing entry out (shadowing any outer value with an empty one) and the step
 * still runs.
 */
function stringsOf(step: Obj): string[] {
  const text = (value: YamlValue | undefined): string[] => { const text = asText(value); return text === null ? [] : [text]; };
  // A local action gets a secret as an input it does not know; only the inner steps that use it are affected.
  const given = (asText(step.uses) ?? "").startsWith("./") ? [] : Object.values(asObj(step.with) ?? {}).flatMap(text);
  return [...text(step.run), ...text(step.uses), ...text(step["working-directory"]), ...given];
}

/** `continue-on-error` is a boolean or an expression, evaluated like `if:`; unknown or invalid counts as false. */
function continueOnError(value: YamlValue | undefined, lookup: Lookup): boolean {
  const text = asText(value);
  return text !== null && condition(text, lookup) === true;
}

/** Why no local action may run after this step, or around it when it is inside one; null when one may. */
function holdOf(step: Obj, state: JobState): string | null {
  const own = overlayEnv(state.actionEnv, resolveEnv(step.env, state, []));
  const unsure = unsureWith(state, own);
  const values = { ...state.env, ...own.values };
  const lookup = lookupFor({ ...state, env: values });
  if (step.run !== undefined) return runHold(step, lookup, unsure, values);
  if (!isCheckoutStep(step)) return null;
  const known: Lookup = (path) => (path[0] === "env" && unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path));
  const { inputs, unknownInputs } = actionInputs(step, state, known);
  const mapped = mapAction(asText(step.uses) ?? "", inputs, state.ctx, unknownInputs);
  return mapped.outcome === "skipped" ? mapped.detail : null;
}

/** The `with:` values of a `uses:` step, and the names of those the runner does not know. */
function actionInputs(step: Obj, state: JobState, lookup: Lookup): { inputs: Record<string, string>; unknownInputs: Set<string> } {
  const inputs: Record<string, string> = {};
  const unknownInputs = new Set<string>();
  for (const [key, value] of Object.entries(asObj(step.with) ?? {})) {
    const text = asText(value) ?? "";
    // The pushed branch or tag is not known by name, but it is at the commit being tested.
    const atCommit = (path: readonly string[]): ReturnType<Lookup> | UnknownName => (path[0] === "github" && (path[1] === "ref" || path[1] === "ref_name") ? new UnknownName(state.ctx.sha) : lookup(path));
    const values = key === "ref" && isCheckoutStep(step) ? atCommit : lookup;
    if (hasUnknownExpression(text, values)) unknownInputs.add(key);
    inputs[key] = interpolate(text, values);
  }
  return { inputs, unknownInputs };
}

function compileStep(step: Obj, n: number | string, slot: number, state: JobState, defaults: { shell: string | null; dir: string | null }, notes: string[]): Compiled {
  const compiled = compileOnly(step, n, slot, state, defaults, notes);
  if (compiled.report.detail === CONDITION_FALSE) return compiled;
  const hold = compiled.hold ?? holdOf(step, state);
  return hold === null ? compiled : { ...compiled, hold };
}

/** isPreparation of a step, read once for all matrix combinations of its job. */
const preparation = new WeakMap<Obj, boolean>();
function preparesOnly(step: Obj, run: string): boolean {
  const known = preparation.get(step) ?? isPreparation(run);
  preparation.set(step, known);
  return known;
}

/** `n` is the step's label in the log (`3`, or `3.1` inside a composite action); `slot` is its element in the runtime outcome arrays. */
function compileOnly(step: Obj, n: number | string, slot: number, state: JobState, defaults: { shell: string | null; dir: string | null }, notes: string[]): Compiled {
  const ownEnv = resolveEnv(step.env, state, notes);
  const stepEnv = overlayEnv(state.actionEnv, ownEnv);
  const masked = new Set(state.masked);
  for (const name of stepEnv.leftOut) masked.add(name);
  for (const name of Object.keys(stepEnv.values)) masked.delete(name);
  const lookup = lookupFor({ ...state, env: { ...state.env, ...stepEnv.values }, masked });
  const run = asText(step.run);
  const uses = asText(step.uses);
  const rawName = asText(step.name);
  const name = oneLine(interpolate(rawName ?? (run ? (run.split("\n").find((line) => line.trim() !== "") ?? "run") : (uses ?? `step ${n}`)), lookup)) || `step ${n}`;
  const stepId = asText(step.id);
  const mark = (outcome: string, conclusion: string): string[] => (stepId === null ? [] : [`OPENCI_STEP_OUTCOME[${slot}]=${outcome}`, `OPENCI_STEP_CONCLUSION[${slot}]=${conclusion}`]);
  // What the step does, for the report: an action with its inputs, or the commands.
  const text = uses === null ? (run ?? "") : `${uses} ${JSON.stringify(step.with ?? {})}`;
  const guard = asText(step.if);
  let gate: CompiledRuntimeCondition | null = null;
  const gated = (lines: string[]): string[] =>
    gate === null
      ? lines
      : [...gate.setup, `if ${gate.test}; then`, ...lines, "else", `echo ${sq(`[openci] step ${n}: ${name} - skipped: ${CONDITION_FALSE}`)}`, ...mark("skipped", "skipped"), "fi"];
  const command = run === null ? "" : interpolate(run, lookup);
  const filled = run === null ? undefined : { command, env: { ...state.env, ...stepEnv.values } };
  const delivery = filled === undefined ? "none" : deliveryOf(filled.command, filled.env);
  const sending = delivery !== "none" || (uses !== null && run === null && actionSends(interpolate(uses, lookup), asText(asObj(step.with)?.push) ?? undefined));
  const skip = (reason: string, more: { hold?: string; sets?: string[] } = {}): Compiled => {
    if (reason !== CONDITION_FALSE && !(uses !== null && hasNoEffect(uses)))
      state.gaps.leftOut.push({ step: String(n), name, reason, sets: more.sets ?? setsUp(uses, run), ...(sending ? { pushes: reason === NEVER_SENDS ? pushedRefs(command) : [] } : {}) });
    return { report: { name, outcome: "skipped", detail: reason }, lines: gated([`echo ${sq(`[openci] step ${n}: ${name} - skipped: ${reason}`)}`, ...mark("skipped", "skipped")]), continues: false, conditional: false, check: false, filled, ...(more.hold === undefined ? {} : { hold: more.hold }) };
  };

  const asksSecrets = stringsOf(step).some((part) => asksSecret(part, state));
  if (guard !== null) {
    if (conditionReferencesSecrets(guard)) return skip("references secrets");
    const verdict = condition(guard, lookup);
    if (verdict === null) {
      gate = runtimeCondition(guard, runtimeLookupFor(state, stepEnv));
      if (gate === null) return skip(asksSecrets ? "references secrets" : "condition depends on something the runner cannot know");
    } else if (!verdict) return skip(CONDITION_FALSE);
  }
  if (delivery === "only") return skip(NEVER_SENDS);
  if (asksSecrets) return skip("references secrets");
  if (delivery === "with-tests") throw new SendsWithTests();
  // An outer env value counts only when the step names it; the step's own env is there because the step needs it.
  const secrets = [...ownEnv.leftOut, ...[...masked].filter((name) => !ownEnv.leftOut.includes(name) && new RegExp(`\\b${name}\\b`).test(text))];
  if (secrets.length > 0) state.gaps.blanked.push({ step: String(n), name, secrets, delivers: onlyDelivers(`${name} ${text}`) });
  const header = `echo ${sq(`[openci] step ${n}: ${name}`)}`;
  const continues = continueOnError(step["continue-on-error"], lookup);
  const success = mark("success", "success");
  // A step without an id records nothing, and bash rejects an empty `then` branch.
  const succeeded = success.length > 0 ? success : [":"];
  const failed = `echo "[openci] step ${n} failed (exit $?) - continue-on-error"`;
  const fail = state.inFunction ? `{ local rc=$?; echo "[openci] step ${n} failed (exit $rc)"; return "$rc"; }` : `openci_fail ${n} $?`;

  if (uses !== null && run === null) {
    const { inputs, unknownInputs } = actionInputs(step, state, lookup);
    const usesText = interpolate(uses, lookup);
    if (usesText.startsWith("./")) {
      const action = compileLocalAction(usesText, step, n, state, continues, stepEnv, notes);
      if ("reason" in action) return skip(action.reason, action);
      // A failing inner step returns before its own openci_load, so what it wrote to GITHUB_ENV and GITHUB_PATH is loaded here.
      const execution = action.call === null ? [...action.lines, ...success] : [...action.lines, `if ${action.call}; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "openci_load", "fi"];
      return { report: { name, outcome: action.outcome, detail: action.detail }, lines: gated([header, ...execution, ...action.restore]), continues, conditional: gate !== null, check: action.check };
    }
    const sparse = isCheckoutStep(step) ? sparseCheckout(step, [...state.around.before, ...state.around.after], state.ctx) : null;
    const mapped = mapAction(usesText, inputs, state.ctx, unknownInputs, sparse);
    if (mapped.outcome === "skipped") return skip(sending ? NEVER_SENDS : mapped.detail);
    if (!mapped.command) return { report: { name, outcome: "mapped", detail: mapped.detail }, lines: gated([`echo ${sq(`[openci] step ${n}: ${name} - ${mapped.detail}`)}`, ...success]), continues, conditional: gate !== null, check: false };
    state.gaps.own.push(String(n));
    const execution = continues
      ? [`if { ${mapped.command}; }; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "fi"]
      : [`{ ${mapped.command}; } || ${fail}`, ...success];
    return { report: { name, outcome: "mapped", detail: mapped.detail }, lines: gated([header, ...execution]), continues, conditional: gate !== null, check: false };
  }
  if (run === null) return skip("neither run nor uses");

  const shell = interpolate(asText(step.shell) ?? defaults.shell ?? "", lookup).trim().toLowerCase();
  if (shell !== "" && shell !== "bash" && shell !== "sh") return skip(`unsupported shell ${oneLine(shell)}`);
  // The stand-in for sudo (PRELUDE) knows few options. Only an inner step is left out for it; a job's own step runs and tells.
  if (state.depth > 0 && needsRealSudo(run)) return skip("uses sudo in a way the runner cannot carry out");
  const dirText = asText(step["working-directory"]) ?? defaults.dir;
  const dir = dirText === null ? null : workspaceDir(interpolate(dirText, lookup));
  if (dirText !== null && dir === null) return skip("working-directory is outside the workspace");
  const body = [
    // A step env entry left out for secrets must not fall back to a job/workflow value exported at the top of the script.
    ...stepEnv.leftOut.map((name) => `unset ${name}`),
    ...exportLines(stepEnv.values),
    ...(dir ? [`cd ${sq(dir)}`] : []),
    command,
  ].join("\n");
  let delimiter = `OPENCI_STEP_${n}`;
  while (body.split("\n").includes(delimiter)) delimiter += "_X";
  const invoke = shell === "sh" ? 'sh -e -c "$step" sh' : shell === "bash" ? 'bash --noprofile --norc -eo pipefail -c "$step" bash' : 'bash -e -c "$step" bash';
  const execution = continues ? [`if ${invoke}; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "fi"] : [`${invoke} || ${fail}`, ...success];
  return {
    report: { name, outcome: "run", detail: shell === "" ? "bash" : shell },
    lines: gated([header, `IFS= read -r -d '' step <<'${delimiter}' || true`, body, delimiter, ...execution, "openci_load"]),
    continues,
    conditional: gate !== null,
    check: !preparesOnly(step, run),
    filled,
  };
}

const PRELUDE = `# One pipe for both streams: the log then shows every line in the order it was written, so a step's output is above the line that ends it.
exec 2>&1
set -o pipefail
${SHELL_HELPERS}
${TOOL_HELPERS}
OPENCI_STEP_OUTCOME=(); OPENCI_STEP_CONCLUSION=(); OPENCI_RUNTIME_VALUES=()
openci_fail() { echo "[openci] step $1 failed (exit $2)"; exit "$2"; }
openci_truthy() { case "$1" in Z:|S:|B:0|N:0\\|*|N:nan\\|*) return 1 ;; *) return 0 ;; esac; }
openci_text() {
  local t="\${1%%:*}" v="\${1#*:}"
  case "$t" in S) printf '%s' "$v" ;; N) printf '%s' "\${v#*|}" ;; B) [ "$v" = 1 ] && printf 'true' || printf 'false' ;; esac
}
openci_num() {
  local t="\${1%%:*}" v="\${1#*:}"
  case "$t" in
    N) printf '%s' "\${v%%|*}" ;;
    B) [ "$v" = 1 ] && printf '1' || printf '0' ;;
    Z) printf '0' ;;
    S)
      v="\${v#"\${v%%[![:space:]]*}"}"; v="\${v%"\${v##*[![:space:]]}"}"
      if [ -z "$v" ]; then printf '0'
      elif [[ $v =~ ^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$ ]]; then printf '%s' "$v"
      elif [[ $v =~ ^0x[0-9a-fA-F]{1,8}$ ]]; then
        local n=$((16#\${v:2}))
        (( n > 2147483647 )) && n=$((n - 4294967296))
        printf '%d' "$n"
      elif [[ $v =~ ^0o[0-7]+$ ]]; then
        local digits=\${v:2}
        while [[ $digits == 0* ]]; do digits=\${digits#0}; done
        if [ -z "$digits" ]; then printf '0'
        elif (( \${#digits} <= 11 )) && (( 8#$digits <= 2147483647 )); then printf '%d' "$((8#$digits))"
        else printf 'nan'; fi
      else printf 'nan'; fi ;;
  esac
}
openci_eq() {
  local a="$1" b="$2" x y
  if [[ $a == S:* && $b == S:* ]]; then x="\${a:2}"; y="\${b:2}"; [ "\${x,,}" = "\${y,,}" ]; return; fi
  x=$(openci_num "$a"); y=$(openci_num "$b")
  [ "$x" != nan ] && [ "$y" != nan ] && awk -v x="$x" -v y="$y" 'BEGIN { exit !(x + 0 == y + 0) }'
}
openci_cmp() {
  local a b; a=$(openci_num "$2"); b=$(openci_num "$3")
  awk -v op="$1" -v a="$a" -v b="$b" 'BEGIN { if (a == "nan" || b == "nan") exit 1; a += 0; b += 0; if (op == "<") exit !(a < b); if (op == "<=") exit !(a <= b); if (op == ">") exit !(a > b); exit !(a >= b) }'
}
openci_contains() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == *"$n"* ]]; }
openci_startswith() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == "$n"* ]]; }
openci_endswith() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == *"$n" ]]; }
openci_load() {
  local line name value delim nl=$'\\n' re='^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$'
  if [ -s "$GITHUB_ENV" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ $line =~ $re ]]; then
        name=\${BASH_REMATCH[1]}; delim=\${BASH_REMATCH[2]}; value=
        while IFS= read -r line && [ "$line" != "$delim" ]; do value+="\${value:+$nl}$line"; done
        export "$name=$value"
      elif [[ $line == ?*=* && \${line%%=*} =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then export "\${line%%=*}=\${line#*=}"; fi
    done <"$GITHUB_ENV"
    : >"$GITHUB_ENV"
  fi
  if [ -s "$GITHUB_PATH" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [ -n "$line" ]; then PATH="$line:$PATH"; fi
      # rustup puts its proxies back into the cargo directory, so the launchers stay in front of it (#498).
      if [ "\${line%/}" = "\${CARGO_HOME:-$HOME/.cargo}/bin" ]; then PATH="${COMPONENT_TOOL_DIR}:$PATH"; fi
    done <"$GITHUB_PATH"
    export PATH
    : >"$GITHUB_PATH"
  fi
}
# The job is uid 0 of a single-id namespace, so tar cannot chown extracted files to their archived owner (EINVAL): keep them ours.
export TAR_OPTIONS=--no-same-owner
export RUNNER_OS=Linux RUNNER_ARCH=X64 RUNNER_NAME=openci RUNNER_TEMP=${RUNNER_TEMP} GITHUB_WORKSPACE=${WORKSPACE} GITHUB_EVENT_NAME=push
mkdir -p "$RUNNER_TEMP/.openci-bin"
# sudo and sysctl are files on PATH too: sh, xargs and the repository's own scripts find them, and none installs the real sudo, which
# cannot work in this namespace of one user. This sudo gives no rights: it only starts the command as the job itself.
rm -f "$RUNNER_TEMP/.openci-bin/"{sudo,sysctl}
cat >"$RUNNER_TEMP/.openci-bin/sudo" <<'OPENCI_WRAP'
#!/bin/bash -p
while [ $# -gt 0 ]; do
  case "$1" in
    -u|-g|--user|--group) [ "\${2-}" = root ] || { echo "sudo: this job has only one user, so OpenCI cannot run a command as '\${2-}'" >&2; exit 1; }; shift 2 ;;
    --preserve-env|--preserve-env=*|--non-interactive|--set-home|--stdin|--user=root|--group=root) shift ;;
    --) shift; break ;;
    -*[!EnHS-]*|--*) echo "sudo: OpenCI has a stand-in for sudo, which does not know the option $1" >&2; exit 1 ;;
    -?*) shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "sudo: no command given" >&2; exit 1; }
exec env -- "$@"
OPENCI_WRAP
cat >"$RUNNER_TEMP/.openci-bin/sysctl" <<'OPENCI_WRAP'
#!/bin/bash -p
case " $* " in *" -w "*|*=*) echo "[openci] note: sysctl $* ignored (the sandbox cannot change the host kernel)"; exit 0 ;; esac
for real in /usr/sbin/sysctl /sbin/sysctl; do [ ! -x "$real" ] || exec "$real" "$@"; done
echo "sysctl: command not found" >&2
exit 127
OPENCI_WRAP
chmod +x "$RUNNER_TEMP/.openci-bin/"{sudo,sysctl}
# Also where GitHub has sudo: a step or script may replace PATH. The first copy stays in front of a real one that apt may install here.
openci_system=/usr/bin
for openci_tool in sudo sysctl; do
  if [ -w "$openci_system" ] && [ ! -e "$openci_system/$openci_tool" ]; then cp "$RUNNER_TEMP/.openci-bin/$openci_tool" "$openci_system/"; fi
done
# apt gives its terminal log to a group that is not in this namespace and warns of the failure on every install, so it keeps none.
if [ -w /etc/apt/apt.conf.d ]; then echo 'Dir::Log::Terminal "/dev/null";' >/etc/apt/apt.conf.d/99openci-log; fi
# Debian 12 ships ripgrep 13, which exits 2 when its pipe closes early (rg --version | head -1 under pipefail); GitHub's Ubuntu runners ship 14, which does not.
# The wrapper is a file on PATH, not a function: scripts test [ -x "$(command -v apt-get)" ]. It can never call itself: it runs the real
# apt-get by the path found here, whatever PATH says later, and bash -p does not read BASH_ENV, which could call apt-get again.
rm -f "$RUNNER_TEMP/.openci-bin/apt-get"
if openci_apt=$(type -P apt-get); then
  { printf '%s\n' '#!/bin/bash -p'; printf 'real=%q\n' "$openci_apt"; cat; } >"$RUNNER_TEMP/.openci-bin/apt-get" <<'OPENCI_WRAP' && chmod +x "$RUNNER_TEMP/.openci-bin/apt-get"
"$real" "$@" || exit
case " $* " in *" install "*" ripgrep"*) ;; *) exit 0 ;; esac
case "$(rg --version 2>/dev/null)" in "ripgrep 13."*) ;; *) exit 0 ;; esac
command -v curl >/dev/null 2>&1 || "$real" install -y -qq --no-install-recommends curl ca-certificates >&2
deb="$RUNNER_TEMP/ripgrep14.deb"
if curl -fsSL -o "$deb" https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep_14.1.1-1_amd64.deb && dpkg -i "$deb" >/dev/null; then
  echo "[openci] note: ripgrep 14 installed to match GitHub runners" >&2
else
  echo "[openci] warning: ripgrep 14 upgrade failed; keeping the installed version" >&2
fi
exit 0
OPENCI_WRAP
fi
export PATH="$RUNNER_TEMP/.openci-bin:$PATH"
export GITHUB_ENV="$RUNNER_TEMP/github_env" GITHUB_PATH="$RUNNER_TEMP/github_path" GITHUB_OUTPUT="$RUNNER_TEMP/github_output" GITHUB_STEP_SUMMARY="$RUNNER_TEMP/github_step_summary"
: >"$GITHUB_ENV"; : >"$GITHUB_PATH"; : >"$GITHUB_OUTPUT"; : >"$GITHUB_STEP_SUMMARY"`;

interface LocalAction {
  outcome: "run" | "mapped";
  detail: string;
  lines: string[];
  /** The shell function holding the body when the outer step tolerates failure; null when the body is inline. */
  call: string | null;
  restore: string[];
  /** Whether any inner step that runs can check the code. */
  check: boolean;
}

/** The inputs of a local action, by lower-case name, and which of them hold a secret. */
function localInputs(action: Obj | null, step: Obj, state: JobState): { inputs: Record<string, Value>; secretInputs: Set<string> } {
  const lookup = lookupFor(state);
  const known: Lookup = (path) => (path[0] === "env" && state.unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path));
  const given = new Map(Object.entries(asObj(step.with) ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const inputs: Record<string, Value> = {};
  const secretInputs = new Set<string>();
  for (const [declared, spec] of Object.entries(asObj(action?.inputs) ?? {})) {
    const name = declared.toLowerCase();
    // Neither given nor with a default: empty, as on GitHub.
    const text = asText(given.has(name) ? given.get(name) : asObj(spec)?.default) ?? "";
    if (asksSecret(text, state)) secretInputs.add(name);
    inputs[name] = secretInputs.has(name) || hasUnknown(text, known) ? UNKNOWN : interpolate(text, lookup);
  }
  return { inputs, secretInputs };
}

/** A local action that does not run: why, what it would have done, and whether that also keeps the action around it out. */
interface NoAction {
  reason: string;
  /** What it would have set up (LeftOut.sets). */
  sets?: string[];
  hold?: string;
}

const MAX_ACTION_DEPTH = 3;
/** Stops a job whose local actions grow past the script size limit; deriveFromSources then tries it without them. */
class ScriptTooLarge extends Error {}
/** Stops a job in which one step both tests and publishes: neither half can be left out alone. */
class SendsWithTests extends Error {}

/** Parsed action.yml files by directory; an action may be used many times. */
const parsedActions = new WeakMap<object, Map<string, Obj | null | undefined>>();

/** The action.yml of a directory: undefined when there is none, null when it cannot be parsed. */
export function actionOf(actions: Readonly<Record<string, string>> | undefined, dir: string): Obj | null | undefined {
  if (actions === undefined || !Object.hasOwn(actions, dir)) return undefined;
  const parsed = parsedActions.get(actions) ?? new Map<string, Obj | null | undefined>();
  parsedActions.set(actions, parsed);
  if (!parsed.has(dir)) {
    try {
      parsed.set(dir, asObj(parseYaml(actions[dir]!)));
    } catch {
      parsed.set(dir, null);
    }
  }
  return parsed.get(dir);
}

/** What the steps of a local action would have set up, without those that have a condition: GitHub may skip them. */
function actionSets(action: Obj): string[] {
  const steps = asObj(action.runs)?.steps;
  return Array.isArray(steps) ? steps.filter((step) => asObj(step)?.if === undefined).flatMap((step) => setsUp(asText(asObj(step)?.uses), asText(asObj(step)?.run))) : [];
}

/** `uses: ./dir` naming a composite action of this repository: its steps run inline, and one the runner cannot carry out is left out alone (local-action.ts has the exception). */
function compileLocalAction(uses: string, step: Obj, n: number | string, state: JobState, continues: boolean, env: ResolvedEnv, notes: string[]): LocalAction | NoAction {
  const label = `local action ${oneLine(uses)}`;
  const dir = localActionPath(uses);
  const action = dir === null ? undefined : actionOf(state.ctx.actions, dir);
  const sets = action ? actionSets(action) : [];
  if (state.noActions) return { reason: state.noActions, sets };
  if (dir === null || action === undefined) return { reason: `${label} has no action.yml`, sets };
  if (action === null) return { reason: `${label} has an action.yml the runner cannot parse`, sets };
  const runs = asObj(action.runs);
  if (asText(runs?.using) !== "composite" || !Array.isArray(runs?.steps)) return { reason: `${label} is not a composite action`, sets };
  if (state.depth >= MAX_ACTION_DEPTH) return { reason: `${label} is nested too deeply`, sets };
  if (state.held !== undefined) return { reason: `${label} comes after ${state.held}`, sets };
  const base: JobState = { ...state };
  applyEnv(base, env);
  const actionPath = posix.join(WORKSPACE, dir);
  const { inputs, secretInputs } = localInputs(action, step, base);
  // What the inner steps leave out counts only when the action runs.
  const gaps: Gaps = { leftOut: [], blanked: [], own: [] };
  const inner: JobState = { ...base, steps: {}, cacheOutputs: {}, stepVars: {}, inputs, secretInputs, actionPath, actionEnv: env, inFunction: continues || state.inFunction, depth: state.depth + 1, gaps };
  const body: string[] = [];
  const innerNotes: string[] = [];
  let runsCommand = false;
  let check = false;
  for (const [index, value] of runs.steps.entries()) {
    const innerStep = asObj(value);
    if (innerStep === null) return { reason: `${label}: step ${index + 1} is not a mapping`, sets };
    const slot = state.slots.next++;
    const compiled = compileStep(innerStep, `${n}.${index + 1}`, slot, inner, { shell: null, dir: null }, innerNotes);
    // A nested action has counted its own steps, so only its first line counts here.
    const nested = (asText(innerStep.uses) ?? "").startsWith("./");
    state.slots.bytes += Buffer.byteLength((nested ? compiled.lines.slice(0, 1) : compiled.lines).join("\n"));
    if (state.slots.bytes > MAX_DERIVED_BYTES) throw new ScriptTooLarge();
    if (compiled.hold !== undefined) return { reason: `${label}: step ${index + 1} ${compiled.hold}`, sets, hold: compiled.hold };
    recordStep(inner, innerStep, compiled, slot);
    body.push(...compiled.lines);
    if (compiled.check) check = true;
    // One that ran without its secret is no reason to pick this job.
    if (compiled.report.outcome === "run" && !gaps.blanked.some(({ step }) => step === `${n}.${index + 1}`)) runsCommand = true;
  }
  state.gaps.leftOut.push(...gaps.leftOut);
  state.gaps.blanked.push(...gaps.blanked);
  state.gaps.own.push(...gaps.own);
  notes.push(...innerNotes);
  const id = String(n).replace(/[^A-Za-z0-9_]/g, "_");
  const pathVar = `openci_action_path_${id}`;
  const enter = [
    `if [ -n "\${GITHUB_ACTION_PATH+x}" ]; then ${pathVar}_set=1; ${pathVar}="$GITHUB_ACTION_PATH"; else ${pathVar}_set=; fi`,
    `export GITHUB_ACTION_PATH=${sq(actionPath)}`,
  ];
  const fn = `openci_action_${id}`;
  return {
    // An action whose every run step was skipped tested nothing, so it does not count as a run step of the job.
    outcome: runsCommand ? "run" : "mapped",
    detail: `local composite action ${oneLine(dir)}`,
    lines: continues ? [...enter, `${fn}() {`, "  :", ...body, "}"] : [...enter, ...body],
    call: continues ? fn : null,
    restore: [`if [ -n "$${pathVar}_set" ]; then export GITHUB_ACTION_PATH="$${pathVar}"; else unset GITHUB_ACTION_PATH; fi`],
    check,
  };
}

interface DerivationResult {
  derived: DerivedWorkflow | null;
  steps: StepReport[];
  gaps: Gaps;
  /** Whether any step that remains can check the code (anything not surely preparation). */
  hasCheck: boolean;
  /** The job is there to publish or deploy, so OpenCI does not run it. */
  delivery?: true;
}

/**
 * Whether a job is there to publish or deploy, by what its steps do. Its name or its environment only settles what the steps leave
 * open: a job with tests runs without its publishing steps, unless name, environment and steps all say that it is a deployment.
 */
function isDeployment(id: string, job: Obj, steps: readonly Compiled[], gaps: Gaps): boolean {
  const sends = gaps.leftOut.some(({ pushes }) => pushes !== undefined);
  const environment = job.environment !== undefined && job.environment !== null;
  if (!sends && (!environment || gaps.leftOut.length > 0)) return false;
  const running = steps.filter(({ check }) => check).map(({ filled }) => filled);
  // Tests that are left out for another reason, such as a secret, are still what the job is there for.
  const lostTests = steps.some(({ report, filled }) => report.outcome === "skipped" && ![NEVER_SENDS, CONDITION_FALSE].includes(report.detail) && filled !== undefined && runsTests(filled.command, filled.env));
  if (!lostTests && running.every((run) => run !== undefined && onlyCarries(run.command, run.env))) return true;
  return sends && onlyNamedDelivery(id, job) && (environment || !running.some((run) => run === undefined || runsTests(run.command, run.env)));
}

function deriveJob(target: JobTarget, ctx: DerivedContext, noActions?: string): DerivationResult {
  try {
    return compileJob(target, ctx, noActions);
  } catch (error) {
    if (error instanceof SendsWithTests) return { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false, delivery: true };
    throw error;
  }
}

/**
 * What a job usually hands to the ones that need it: whether a path changed, or how it ended. Only asks whether the condition can hold
 * at all; no step ever sees these values.
 */
const NEEDS_VALUES = ["true", "false", "success"] as const;

function compileJob(target: JobTarget, ctx: DerivedContext, noActions?: string): DerivationResult {
  const { file, id, job, workflow } = target;
  const matrix = { ...target.matrix };
  const notes: string[] = [];
  const state: JobState = { matrix, env: {}, masked: new Set(), steps: {}, cacheOutputs: {}, stepVars: {}, unsure: new Set(), secretInputs: new Set(), depth: 0, slots: { next: (job.steps as YamlValue[]).length + 1, bytes: 0 }, gaps: { leftOut: [], blanked: [], own: [] }, around: { before: [], after: [], environment: null }, noActions, ctx };
  const environment = runnerEnvironment(job["runs-on"], lookupFor(state));
  state.around = { ...state.around, environment };
  applyEnv(state, resolveEnv(workflow.env, state, notes));
  applyEnv(state, resolveEnv(job.env, state, notes));
  const jobGuard = asText(job.if);
  // A job condition the runner cannot evaluate is not evidence that the job should run: like an unknown step if, skip it.
  // The settled values are for steps only. A job condition on a pull request, an input or the owner is about when the job should
  // run at all, which the push assumed here does not tell, so it stays unknown and does not change which job is chosen.
  const lookup = lookupFor(state);
  const forJob: Lookup = (path) => (path[0] === "inputs" || (path[0] === "github" && !["workspace", "sha", "repository", "event_name"].includes(path[1] as string)) ? UNKNOWN : lookup(path));
  const verdict = jobGuard === null ? true : condition(jobGuard, forJob);
  const gated = verdict === null && NEEDS_VALUES.some((value) => condition(jobGuard!, (path) => (path[0] === "needs" ? value : forJob(path))) === true);
  if (!verdict && !gated) return { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false };

  const defaultsOf = (owner: Obj): Obj => asObj(asObj(owner.defaults)?.run) ?? {};
  const merged = { ...defaultsOf(workflow), ...defaultsOf(job) };
  const defaults = { shell: asText(merged.shell), dir: asText(merged["working-directory"]) };

  const steps: StepReport[] = [];
  const body: string[] = [];
  const compiledSteps: Compiled[] = [];
  let hasCheck = false;
  (job.steps as YamlValue[]).forEach((value, index) => {
    const step = asObj(value);
    const n = index + 1;
    const all = job.steps as YamlValue[];
    state.around = { before: all.slice(0, index), after: all.slice(n), environment };
    const compiled = step ? compileStep(step, n, n, state, defaults, notes) : { report: { name: `step ${n}`, outcome: "skipped" as const, detail: "not a mapping" }, lines: [`echo '[openci] step ${n}: skipped: not a mapping'`], continues: false, conditional: false, check: false };
    steps.push({ index: n, ...compiled.report });
    compiledSteps.push(compiled);
    body.push(...compiled.lines);
    if (compiled.check) hasCheck = true;
    if (step) recordStep(state, step, compiled, n);
    // Also a local action that stays out: what it would have handed on is missing for the next one.
    if (compiled.hold !== undefined) state.held ??= `step ${n}, which ${compiled.hold}`;
  });
  if (isDeployment(id, job, compiledSteps, state.gaps)) return { derived: null, steps, gaps: state.gaps, hasCheck, delivery: true };
  // A job left with no run step (for example because every run step references secrets) is not derived, so it is never reported as passed.
  // A local action counts when it runs a command.
  if (!steps.some((step) => step.outcome === "run")) return { derived: null, steps, gaps: state.gaps, hasCheck };

  const label = oneLine(asText(job.name) ?? id);
  const where = oneLine(file);
  const jobId = oneLine(id);
  const pickedMatrix = Object.entries(matrix).flatMap(([key, value]) => { const text = scalarText(value); return text === null ? [] : [`${oneLine(key)}=${oneLine(text)}`]; });
  const script = [
    comment(`openci: derived from ${where}, job ${jobId} (${label})`),
    ...(pickedMatrix.length > 0 ? [comment(`matrix: ${pickedMatrix.join(", ")}`)] : []),
    ...notes.map((note) => comment(oneLine(note))),
    PRELUDE,
    ...(steps.some(({ detail }) => detail === SPARSE_DETAIL) ? [SPARSE_HELPER] : []),
    `export GITHUB_SHA=${sq(ctx.sha)} GITHUB_REPOSITORY=${sq(ctx.repository)}${ctx.event ? ` GITHUB_EVENT_NAME=${sq(ctx.event.name)} GITHUB_HEAD_REF=${sq(ctx.event.headRef)} GITHUB_BASE_REF=${sq(ctx.event.baseRef)}` : ""}${environment ? ` RUNNER_ENVIRONMENT=${environment}` : ""}`,
    ...exportLines(state.env),
    `echo ${sq(`[openci] derived from ${where}, job ${jobId} (${label}): ${steps.length} steps`)}`,
    ...(gated ? [`echo ${sq(`[openci] note: GitHub runs this job only when an earlier job says so (${oneLine(jobGuard!)}). OpenCI does not run that job, so it cannot know and ran this one`)}`] : []),
    ...body,
    "echo '[openci] all steps finished'",
    "",
  ].join("\n");
  return Buffer.byteLength(script) > MAX_DERIVED_BYTES
    ? { derived: null, steps, gaps: state.gaps, hasCheck }
    : { derived: { file, job: id, script, steps, gaps: state.gaps, ...(gated ? { gated } : {}) }, steps, gaps: state.gaps, hasCheck };
}

export interface JobTarget {
  file: string;
  id: string;
  job: Obj;
  workflow: Obj;
  matrix: Obj;
}

export interface JobAnalysis {
  derived: DerivedWorkflow | null;
  steps: StepReport[];
  gaps: Gaps;
  hasCheck: boolean;
  delivery?: true;
}

/** Why a local action is left out when the job is derived again without them. */
export const NO_ACTIONS = "local actions are left out: the job cannot be derived with them (script size limit)";

/** Steps and derived script of one job with an exact matrix combination; the job's own `if` is not evaluated here. */
export function analyzeJob(target: JobTarget, ctx: DerivedContext): JobAnalysis {
  const always: JobTarget = { ...target, job: { ...target.job, if: true } };
  let first: JobAnalysis | null = null;
  for (const noActions of [undefined, NO_ACTIONS]) {
    try {
      const result = deriveJob(always, ctx, noActions);
      if (result.derived || result.delivery) return result;
      first ??= result;
    } catch {
      continue;
    }
  }
  return first ?? { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false };
}

/**
 * The commands of the job's own steps in a script made by deriveJob, without the runner's text above them; null for any other script.
 * Each step is read by itself, so an open quote in one does not hide the next.
 */
export function stepCommands(script: string): string[][] | null {
  const start = script.indexOf("\necho '[openci] derived from ");
  if (start < 0) return null;
  const parts: string[] = [];
  let mapped: string[] = [];
  let step: { end: string; lines: string[] } | null = null;
  for (const line of script.slice(start).split("\n")) {
    if (step === null) {
      const end = /^IFS= read -r -d '' step <<'(OPENCI_STEP_[\w.]+)' \|\| true$/.exec(line)?.[1];
      if (end === undefined) mapped.push(line);
      else step = { end, lines: [] };
    } else if (line === step.end) {
      parts.push(mapped.join("\n"), step.lines.join("\n"));
      mapped = [];
      step = null;
    } else step.lines.push(line);
  }
  return [...parts, mapped.join("\n")].flatMap(shellCommands);
}

/** How much text of jobs is read again for further matrix combinations of one commit; the repository decides how many there are. */
const FURTHER_COMBOS_CHARS = 1_000_000;

const OTHER_PROJECTS = /external|downstream|ecosystem|third[-_ ]?party/i;
/** Programs whose arguments do not tell whether they run tests, and scripts of the repository. */
const MAY_TEST = /^(?:g?make|just|task|mise|moon|nx|turbo|bazel(?:isk)?|mvnw?|gradlew?|ctest|rake|composer|dotnet|swift|zig|mix|sbt|tox|nox|[\w.-]+\.(?:sh|py|rb|pl|[cm]?[jt]s))$/;
const DOCKER = /^(?:docker|docker-compose|podman)$/;

const programs = (script: string): string[] => (stepCommands(script) ?? []).map(([program]) => posix.basename(program!));
const tests = (script: string): boolean => (stepCommands(script) ?? []).some(isTestCommand);

/** Whether the job may be the one that tests: it does, its name says so, or a command leaves it open. A job that only checks `needs` is none. */
function mayTest({ id, job, workflow }: Candidate, { script }: DerivedWorkflow): boolean {
  if (gateOnly(job, workflow)) return false;
  return tests(script) || /(?<!la)test|check|(?:^|[^a-z])ci(?:[^a-z]|$)/i.test(`${id} ${asText(job.name) ?? ""}`) || programs(script).some((program) => MAY_TEST.test(program));
}

/** Whether a job that GitHub may skip is still worth running: it clearly runs this repository's own tests, sends nothing out and needs no Docker. */
function worthRunning({ file, id, job }: Candidate, { script, steps }: DerivedWorkflow): boolean {
  if (isDeliveryJob(id, job) || steps.some(({ detail }) => detail === NEVER_SENDS)) return false;
  if (OTHER_PROJECTS.test(`${posix.basename(file)} ${id} ${asText(job.name) ?? ""}`) || programs(script).some((program) => DOCKER.test(program))) return false;
  return !(job.steps as YamlValue[]).some((step) => /docker/i.test(asText(asObj(step)?.uses) ?? "")) && tests(script);
}

/**
 * Picks one job of the push/pull_request workflows and turns its steps into a bash script; null when none qualifies. A job whose
 * condition reads an earlier job (often "did the backend change?") is taken only when the job picked without it certainly does not
 * test: a lint job that passes in place of the tests would look like a pass of them.
 */
export function deriveFromSources(sources: readonly WorkflowSource[], ctx: DerivedContext): DerivedWorkflow | null {
  let left = FURTHER_COMBOS_CHARS;
  let picked: DerivedWorkflow | null = null;
  let gated: DerivedWorkflow | null = null;
  for (const candidate of collectCandidates(sources)) {
    // After the pick only a job that reads `needs` can still matter. No more text of those is read than this: there may be very many.
    const readsNeeds = READS_NEEDS.test(asText(candidate.job.if) ?? "");
    if (picked !== null && (gated !== null || !readsNeeds)) continue;
    if (readsNeeds && (left -= JSON.stringify(candidate.job).length) < 0) continue;
    const size = candidate.combos.length > 1 ? JSON.stringify(candidate.job).length : 0;
    // Only a combination that publishes or deploys is passed over for the next one of the same job.
    for (const { matrix, index } of candidate.combos) {
      const { derived, delivery } = deriveCombo({ ...candidate, matrix }, ctx);
      if (derived?.gated) {
        if (gated === null && worthRunning(candidate, derived)) gated = { ...derived, combo: index };
      } else if (derived && picked === null) {
        picked = { ...derived, combo: index };
        if (mayTest(candidate, derived)) return picked;
      }
      if (derived || !delivery || (left -= size) < 0) break;
    }
  }
  return gated ?? picked;
}

function deriveCombo(target: JobTarget, ctx: DerivedContext): Pick<DerivationResult, "derived" | "delivery"> {
  // Expanding local actions must not cost the job itself (script size limit), so it is tried again without them.
  for (const noActions of [undefined, NO_ACTIONS]) {
    try {
      const result = deriveJob(target, ctx, noActions);
      if (result.derived || result.delivery) return result;
    } catch {
      continue;
    }
  }
  return { derived: null };
}

/** Whether a job of these workflows was passed over because it is there to publish or deploy: the reason when nothing is left to run. */
export function hasDeployment(sources: readonly WorkflowSource[], ctx: DerivedContext): boolean {
  return collectCandidates(sources).some(({ combos, ...candidate }) => analyzeJob({ ...candidate, matrix: combos[0]!.matrix }, ctx).delivery);
}

const OTHER_LOCAL_ACTION = /\buses:\s*['"]?\.\/(?!\.github\/)/;

/** Whether any workflow file mentions a local action outside .github, whose action.yml is not among the early files. */
export function hasOtherLocalAction(srcDir: string, files: readonly TreeFile[]): boolean {
  return files.filter(({ path }) => WORKFLOW_PATH.test(path)).some(({ path }) => OTHER_LOCAL_ACTION.test(readTreeText(srcDir, path, MAX_WORKFLOW_BYTES) ?? ""));
}

/**
 * The picked job when its only checkout has a sparse-checkout the runner is sure of, from the workflow files alone; null means get
 * every file. A local action outside .github is not here yet and could change the pick.
 */
export function deriveSparseWorkflow(srcDir: string, files: readonly TreeFile[], ctx: DerivedContext): DerivedWorkflow | null {
  if (hasOtherLocalAction(srcDir, files)) return null;
  const derived = deriveWorkflowCommand(srcDir, files, { ...ctx, sparse: true });
  if (!derived?.steps.some(({ detail }) => detail === SPARSE_DETAIL)) return null;
  // Following the setting must not change which job runs (long patterns can push one over the script size limit).
  const usual = deriveWorkflowCommand(srcDir, files, ctx);
  return usual?.file === derived.file && usual.job === derived.job ? derived : null;
}

/** The repository's workflow files, as far as the runner reads them. */
export function workflowSources(srcDir: string, files: readonly TreeFile[]): WorkflowSource[] {
  const paths = files
    .map(({ path }) => path)
    .filter((path) => WORKFLOW_PATH.test(path))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_WORKFLOW_FILES);
  const sources: WorkflowSource[] = [];
  for (const path of paths) {
    const text = readTreeText(srcDir, path, MAX_WORKFLOW_BYTES);
    if (text !== null) sources.push({ path, text });
  }
  return sources;
}

/** The repository's local action.yml files by directory, as far as the runner reads them. */
export function workflowActions(srcDir: string, files: readonly TreeFile[]): Record<string, string> {
  const actions: Record<string, string> = {};
  for (const { path } of files.filter(({ path }) => ACTION_PATH.test(path)).slice(0, MAX_WORKFLOW_FILES)) {
    const text = readTreeText(srcDir, path, MAX_WORKFLOW_BYTES);
    if (text !== null) actions[posix.dirname(path)] = text;
  }
  return actions;
}

export function deriveWorkflowCommand(srcDir: string, files: readonly TreeFile[], ctx: DerivedContext): DerivedWorkflow | null {
  return deriveFromSources(workflowSources(srcDir, files), { ...ctx, actions: workflowActions(srcDir, files) });
}
