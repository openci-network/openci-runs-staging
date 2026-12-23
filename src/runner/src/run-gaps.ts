import { SETUP_LINE } from "./install-scripts.ts";
import { refName } from "./delivery.ts";
import { countTests } from "./run-scope.ts";
import { installedPrograms, isInstallCommand, shellCommands } from "./shell-words.ts";

/** A step the runner left out although GitHub runs it. */
export interface LeftOut {
  /** The step's label in the log: `3`, or `3.1` inside a local action. */
  step: string;
  name: string;
  reason: string;
  /** The programs the step would certainly have set up. */
  sets: string[];
  /** Set when the step sends something out, which OpenCI never does: the branches and tags it would certainly have pushed. */
  pushes?: string[];
}

/** A step that ran without the secrets it asks for. */
export interface Blanked {
  step: string;
  name: string;
  secrets: string[];
  /** Whether it certainly only deploys or publishes. Any other step may fail because of the code. */
  delivers: boolean;
}

export interface Gaps {
  leftOut: LeftOut[];
  blanked: Blanked[];
  /** Labels of the steps the runner carries out with commands of its own (a checkout, a setup action it knows). */
  own: string[];
}

/** What the report says about them (dispatch/public/openci/report.mjs, server/dispatch-github.ts parseScope). */
export interface GapReport {
  /** Left-out steps that count for this run, one line each, as many as fit the report. */
  leftOut: string[];
  leftOutTotal: number;
  /** Why a failed run says nothing about the code; null when it does or when that is not certain. */
  notCode: string | null;
}

/** Actions whose absence changes no result: caches, uploads, reports and messages. */
const NO_EFFECT = /(?:^|[/-])(?:cache|upload|codecov|coveralls|coverage|report(?:er|ing)?|notif\w*|slack|discord|telegram|comment|summary|badge|annotat\w*)(?=$|[/-])/i;
/** An action that says in its own name which one program it sets up: setup-x, install-x, x-setup, x-installer, x/action-setup. */
const SETUP_ACTION = /\/(?:setup|install)-([\w.+-]+)$|\/([\w.+-]+)-(?:setup|installer)$|^subosito\/(flutter)-action$/;
const OWNER_SETUP = /^([\w-]+)\/(?:action-setup|setup-action|setup|install)$/;
const DELIVERS = /deploy|publish/i;
const BUILDS = /test|spec\b|suite|jest|mocha|tox\b|nox\b|unit|build|lint|check(?!out)|compil|type|verif|make|cargo (?!publish)|tsc|coverage|bench/i;

export const hasNoEffect = (uses: string): boolean => NO_EFFECT.test(uses.split("@")[0]!);
/** The programs a step certainly sets up, by exact name, for LeftOut.sets. Its inputs are free text and say nothing for certain. */
export function setsUp(uses: string | null, run: string | null): string[] {
  if (uses === null) return installedPrograms(run ?? "");
  const action = uses.split("@")[0]!;
  const program = OWNER_SETUP.exec(action)?.[1] ?? SETUP_ACTION.exec(action)?.slice(1).find((name) => name !== undefined);
  return program === undefined || action.startsWith("./") ? [] : [program];
}
export const onlyDelivers = (text: string): boolean => DELIVERS.test(text) && !BUILDS.test(text);

const PREPARATION_COMMANDS = new Set(["echo", "printf", "true", ":", "mkdir"]);
/** A longer script is not read. One that only prepares is short. */
const MAX_PREPARATION_CHARS = 2000;
/** Text that runs a command or can fail while it is expanded, and here-documents, which shellCommands drops. */
const EXPANDS = /\$\{\{|\$[([]|`|<<|[<>]\(|\$\{[^}]*\?/;

/**
 * Whether a run step, as written in the workflow file, certainly only prepares the job: printing, making directories, git
 * config, or installing tools and dependencies. Anything not known for certain counts as a step that may check something.
 */
export function isPreparation(script: string): boolean {
  if (script.length > MAX_PREPARATION_CHARS || EXPANDS.test(script)) return false;
  return shellCommands(script).every((words) => PREPARATION_COMMANDS.has(words[0]!) || (words[0] === "git" && words[1] === "config") || isInstallCommand(words));
}

const MAX_LINE = 180;
const MAX_LIST_BYTES = 800;
const LAST_LINES = 60;
/** Longer lines are not read (the job writes the log), and a log with one is not certain. */
const MAX_READ = 500;
const TRUNCATED = /^\[\.\.\. \d+ bytes of output truncated \.\.\.\]$/m;
/** How shells, env, make, Go, Node and prost name a program that is not there. */
const MISSING_PROGRAM = [
  /(?:^|: )([\w.+-]+): command not found$/,
  /^\S+: (?:line )?\d+: ([\w.+-]+): not found$/,
  /\benv: ['‘]?([\w.+-]+)['’]?: No such file or directory$/,
  /^make(?:\[\d+\])?: ([\w.+-]+): No such file or directory$/,
  /exec: "([\w.+-]+)": executable file not found/,
  /\bspawn ([\w.+-]+) ENOENT\b/,
  /\bCould not find [`'"]?([\w.+-]*\w)[`'"]?(?:[.,:]|$)/,
];
/** A failed test in the words of common test tools, for a step that failed anyway. */
const FAILED_TEST = /^\s*(?:--- FAIL\b|FAIL(?:ED)?\b|not ok \d|\(fail\))|\btest result: FAILED\b|assert|\b(?:expect(?:ed)?|received|got|want)\b|"(?:Action|event|status|outcome)" ?: ?"fail/i;
/** A service that refuses a caller without its secret. */
const REFUSED = /\b(?:401 )?unauthori[sz]ed\b|\bnot (?:authenticated|logged in)\b|\bauthentication (?:failed|required)\b|\b403 forbidden\b|Permission denied \(publickey/i;
/** Any word of a failure in what came before, whatever tool wrote it. Too many matches only keep a failure a failure. */
const FAILURE = /fail|error|assert|panic|not ok|[✗✘✕×❌]/i;
const NO_FAILURE = /\b(?:0|no) (?:\w+ )?(?:fail\w*|errors?)\b|\b\w*(?:fail\w*|errors?)["']?[:= ]+0\b/gi;

const clip = (text: string): string => Array.from(text.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, MAX_LINE).join("");
const order = (label: string): number[] => label.split(".").map(Number);
function isBefore(a: string, b: string): boolean {
  const [x, y] = [order(a), order(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return x.length < y.length;
}

const FAILED_STEP = /^\[openci\] step [\d.]+ failed \(exit \d+\)/;

/** The lines the job's own commands printed: not the runner's lines and not what its own steps printed, which say nothing about the code. */
function jobLines(lines: readonly string[], own: readonly string[]): string[] {
  let step: string | undefined;
  return lines.filter((line) => {
    if (FAILED_STEP.test(line)) return true;
    step = /^\[openci\] step ([\d.]+): /.exec(line)?.[1] ?? step;
    return !line.startsWith("[openci] ") && (step === undefined || !own.includes(step));
  });
}

/** The step that ended the job, what it printed and what the job printed before it; null when the log does not certainly show it. */
function failedStep(log: string, own: readonly string[]): { step: string; code: number; output: string[]; before: string[] } | null {
  if (TRUNCATED.test(log)) return null;
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const end = lines.findLastIndex((line) => /^\[openci\] step [\d.]+ failed \(exit \d+\)$/.test(line));
  if (end < 0) return null;
  const [, step = "", code] = /step ([\d.]+) failed \(exit (\d+)\)/.exec(lines[end]!)!;
  const start = lines.findLastIndex((line, i) => i < end && line.startsWith(`[openci] step ${step}: `));
  if (start < 0 || lines.slice(end + 1).some((line) => line.startsWith("[openci] "))) return null;
  if (lines.some((line) => line.length > MAX_READ)) return null;
  return { step, code: Number(code), output: lines.slice(start + 1, end).filter((line) => !line.startsWith(SETUP_LINE)), before: jobLines(lines.slice(0, start), own) };
}

function missingProgram(lines: readonly string[]): string[] {
  return lines.flatMap((line) => MISSING_PROGRAM.flatMap((pattern) => pattern.exec(line.trim())?.[1] ?? []));
}

/** The branch or tag git could not find, when that is what ended the step: git's own exit code and its last line. */
function missingRef(code: number, output: readonly string[]): string | null {
  const last = code === 128 ? (output.findLast((line) => line.trim() !== "")?.trim() ?? "") : "";
  const found = /^fatal: (?:couldn't find remote ref (\S+)|Remote branch (\S+) not found in upstream \S+)$/.exec(last);
  return found ? refName(found[1] ?? found[2]!) : null;
}

/**
 * GitHub takes a neutral required check for a pass, so a failure is called ours only on evidence: nothing before it tells of a
 * failure, the failing step shows no test, and either it misses a program that a left-out step before it installs, or a branch
 * or tag that one before it would have pushed, or it ran without its secret and only delivers or was refused by a service.
 * That a step was left out because it publishes is no evidence by itself: the report only names it.
 */
function notTheCode(log: string, gaps: Gaps): string | null {
  const failed = failedStep(log, gaps.own);
  if (failed === null || countTests(failed.output.join("\n")) > 0 || failed.output.some((line) => FAILED_TEST.test(line))) return null;
  if (failed.before.some((line) => FAILURE.test(line.replace(NO_FAILURE, "")))) return null;
  const blanked = gaps.blanked.find(({ step }) => step === failed.step);
  const last = failed.output.slice(-LAST_LINES);
  if (blanked && (blanked.delivers || last.some((line) => REFUSED.test(line)))) return clip(`step ${blanked.step} (${blanked.name.slice(0, 60)}) ran without ${blanked.secrets.join(", ")}, which OpenCI never gets`);
  const ref = missingRef(failed.code, failed.output);
  const unpushed = ref === null ? undefined : gaps.leftOut.find(({ step, pushes }) => isBefore(step, failed.step) && pushes?.includes(ref));
  if (unpushed) return clip(`step ${failed.step} needs ${ref}, and OpenCI left out step ${unpushed.step} (${unpushed.name.slice(0, 60)}), which pushes it`);
  if (countTests(log) > 0) return null;
  for (const program of missingProgram(last)) {
    const left = gaps.leftOut.find(({ step, sets }) => isBefore(step, failed.step) && sets.includes(program));
    if (left) return clip(`step ${failed.step} needs ${program}, and OpenCI left out step ${left.step} (${left.name.slice(0, 60)}), which sets it up`);
  }
  return null;
}

export function gapReport(status: "passed" | "failed", log: string, gaps: Gaps): GapReport {
  // GitHub does not run a step whose condition is false either; one inside a branch that did not run prints no line.
  const cut = TRUNCATED.test(log);
  const printed = log.split(/\r?\n/).filter((line) => line.startsWith("[openci] step ") && !line.endsWith(" - skipped: condition is false"));
  const reached = gaps.leftOut.filter(({ step }) => cut || printed.some((line) => line.startsWith(`[openci] step ${step}: `)));
  const leftOut: string[] = [];
  let bytes = 0;
  // A step that publishes comes first, so that a long list never hides it.
  for (const { step, name, reason } of [...reached.filter(({ pushes }) => pushes), ...reached.filter(({ pushes }) => !pushes)]) {
    const line = clip(`step ${step}: ${name} - ${reason}`);
    bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
    if (bytes > MAX_LIST_BYTES) break;
    leftOut.push(line);
  }
  return { leftOut, leftOutTotal: reached.length, notCode: status === "failed" ? notTheCode(log, { ...gaps, leftOut: reached }) : null };
}
