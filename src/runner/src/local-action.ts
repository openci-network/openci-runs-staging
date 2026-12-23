import { evaluate, templateSources, UNKNOWN, type Lookup } from "./expression.ts";
import { asObj, asText, type Obj } from "./yaml.ts";

/**
 * When a local composite action (`uses: ./dir`) may run. The runner carries out what it can and leaves out single inner steps,
 * with one exception: after a step that could make a wrong result look right, the whole action stays out. That is a step which
 * hands a value the runner does not know (a secret, an expression, a variable only GitHub sets) to later steps, or uses one to
 * change the code under test.
 */

/** Variables the runner sets (PRELUDE in workflow.ts); any other GITHUB_, RUNNER_ or ACTIONS_ variable is empty here and not on GitHub. */
const PROVIDED = new Set(
  "GITHUB_ACTION_PATH GITHUB_ENV GITHUB_EVENT_NAME GITHUB_OUTPUT GITHUB_PATH GITHUB_REPOSITORY GITHUB_SHA GITHUB_STEP_SUMMARY GITHUB_WORKSPACE RUNNER_ARCH RUNNER_NAME RUNNER_OS RUNNER_TEMP".split(" "),
);
const GITHUB_NAME = /^(?:GITHUB|RUNNER|ACTIONS)_/;
const HANDS_ON = /\bGITHUB_(?:ENV|PATH)\b/;
const USES_GIT = /\b(?:git|gh)\b/;
const CHANGES_CODE = /\b(?:checkout|switch|restore|reset|revert|merge|pull|apply|am|cherry-pick|rebase|clone|clean|stash|submodule|worktree|read-tree|checkout-index|fetch)\b/;
/** Ways to read a variable without writing its name. */
const READS_ANY = /\b(?:printenv|eval|declare|compgen)\b|\$\{!|(?:^|[;|&(])[ \t]*env\b/m;

/** Whether an expression in the text has a value the runner does not know. */
export function hasUnknown(text: string, lookup: Lookup): boolean {
  return templateSources(text).some((source) => {
    try {
      return evaluate(source, lookup) === UNKNOWN;
    } catch {
      return true;
    }
  });
}

/**
 * Why no local action may run after (or around) this `run` step; null when one may. `unsure` names env values the runner does not
 * know. How a value moves through the script is not worked out: one unknown value anywhere in it is enough.
 */
export function runHold(step: Obj, lookup: Lookup, unsure: ReadonlySet<string>, declared: Readonly<Record<string, string>>): string | null {
  const run = asText(step.run) ?? "";
  const handsOn = HANDS_ON.test(run);
  if (!handsOn && !(USES_GIT.test(run) && CHANGES_CODE.test(run))) return null;
  const known: Lookup = (path) => (path[0] === "env" && unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path));
  const own = asObj(step.env) ?? {};
  const isUnknown = (name: string): boolean => unsure.has(name) || (GITHUB_NAME.test(name) && !PROVIDED.has(name) && !Object.hasOwn(declared, name) && !Object.hasOwn(own, name));
  if (!hasUnknown(run, known) && !READS_ANY.test(run) && !(run.match(/\w+/g) ?? []).some(isUnknown)) return null;
  return handsOn ? "may hand a value the runner does not know to later steps" : "may change the code with a value the runner does not know";
}
