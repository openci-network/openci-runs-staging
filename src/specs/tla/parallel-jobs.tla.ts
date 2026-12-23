// Parallel job scheduler, core: plans read then expanded once, two accounts, two server processes on one database,
// reserve before the POST, a lost POST answer, release only before a POST, provider start/finish/failure,
// account/total limits, and liveness under fair ticks and provider. Needs edge, static not-run job and
// cancel/replacement are in parallel-jobs-cancel.tla.ts; disk/memory retry is in parallel-jobs-retry.tla.ts.
// Check: npx --yes tla@0.0.24 specs/tla/parallel-jobs.tla.ts -noTE
// Bounds: accounts a and b, one plan per account, 3 independent jobs (a1 and a2 on account a, b1 on account b),
// total limit 2, account limit 2 or 1 (chosen before any plan is expanded: with 2 the total limit binds, with 1 the
// account limit binds), at most 1 server restart. Charging is in the other two files.
// Limits are checked in the pick query and again in the atomic reserve transaction, as in server/fish-ledger.ts next/reserve.
// The visible and market awaits before reserve are one picked stage here; parallel-jobs-cancel.tla.ts splits them.
// Fairness: @fair on tick progress steps (expand, pick/reserve/dispatch/answer, sync dangling) because the
// 5-second tick runs them; @fair on provider start/pass/fail/placement failure because the provider and the pump's
// bounded sync eventually advance an order. Restart, lost POST/answer and external events are not fair.
// Not modelled: cancellation/newer commit (parallel-jobs-cancel.tla.ts), disk/memory retry
// (parallel-jobs-retry.tla.ts), queue-wait/overrun timeouts, visibility failures, daily money limits, multiple PRs
// sharing a commit, per-commit job cap, workflow parse rules, actual timing values. A job that is not run is
// status='error' plus run_jobs.skip_reason, not a separate status value (RunStatus stays readable by old servers).
type Account = "a" | "b";
type Job = "a1" | "a2" | "b1";
type Plan = "a" | "b";
type RunStatus = "absent" | "queued" | "running" | "passed" | "failed" | "error" | "cancelled";
type OrderState = "none" | "open" | "closed";
type ProviderState = "none" | "queued" | "running" | "passed" | "failed";
type Stage = "idle" | "picked" | "reserved";
type Target = "none" | Job;
type Server = "s1" | "s2";
type RunMap = { a1: RunStatus; a2: RunStatus; b1: RunStatus };
type OrderMap = { a1: OrderState; a2: OrderState; b1: OrderState };
type ProviderMap = { a1: ProviderState; a2: ProviderState; b1: ProviderState };
type FlagMap = { a1: boolean; a2: boolean; b1: boolean };

const TOTAL_LIMIT = 2;

let accountLimit: 1 | 2 = 2;
let run: RunMap = { a1: "absent", a2: "absent", b1: "absent" };
let order: OrderMap = { a1: "none", a2: "none", b1: "none" };
let provider: ProviderMap = { a1: "none", a2: "none", b1: "none" };
let orderedTwice = false;
let planStatus: { a: "reading" | "ready"; b: "reading" | "ready" } = { a: "reading", b: "reading" };
let expanded: { a: 0 | 1 | 2; b: 0 | 1 | 2 } = { a: 0, b: 0 };
let stage: { s1: Stage; s2: Stage } = { s1: "idle", s2: "idle" };
let target: { s1: Target; s2: Target } = { s1: "none", s2: "none" };
let restarts: 0 | 1 = 0;

const isJob = (t: Target) => t === "a1" || t === "a2" || t === "b1";
const accountOf = (j: Job): Account => (j === "b1" ? "b" : "a");
const active = (j: Job) => run[j] === "running" || order[j] === "open";
const accountActive = (a: Account) => {
  if (a === "a") return (active("a1") ? 1 : 0) + (active("a2") ? 1 : 0);
  return active("b1") ? 1 : 0;
};
const totalActive = () =>
  (active("a1") ? 1 : 0) + (active("a2") ? 1 : 0) + (active("b1") ? 1 : 0);
const limitsAllow = (j: Job) =>
  totalActive() < TOTAL_LIMIT && accountActive(accountOf(j)) < accountLimit;
const stillQueued = (j: Job) => run[j] === "queued" && order[j] === "none";
const eligible = (j: Job) => stillQueued(j) && limitsAllow(j);
const started = (j: Job) =>
  provider[j] === "running" || provider[j] === "passed" || provider[j] === "failed";
const terminal = (s: RunStatus) =>
  s === "passed" || s === "failed" || s === "error" || s === "cancelled";
const heldByServer = (j: Job) =>
  (stage.s1 === "reserved" && target.s1 === j) ||
  (stage.s2 === "reserved" && target.s2 === j);

// The same model is checked with the lower account limit; it never changes once a plan is expanded.
export const useLowerAccountLimit = () => {
  if (planStatus.a !== "reading" || planStatus.b !== "reading") return;
  accountLimit = 1;
};

// Provider completion settles the order and run in one step in this core model; parallel-jobs-cancel.tla.ts splits
// provider completion from sync() settlement to check the cancel/finish race.
// Tick reads a plan's workflow from GitHub (awaits), then expands it in one transaction only while it is reading.
// The read await changes no shared state; two ticks may reach the expansion transaction, and only one finds it reading.
/** @fair */
export const expandPlan = (p: Plan) => {
  if (planStatus[p] !== "reading") return;
  planStatus[p] = "ready";
  expanded[p] = expanded[p] === 0 ? 1 : 2;
  if (p === "a") {
    run.a1 = "queued";
    run.a2 = "queued";
  } else {
    run.b1 = "queued";
  }
};

// Pump.order: next() picks a job, awaits visible and market (one picked stage here; parallel-jobs-cancel.tla.ts
// splits the two awaits), reserves atomically, then awaits dispatch.
/** @fair */
export const pick = (s: Server, j: Job) => {
  if (stage[s] !== "idle") return;
  if (!eligible(j)) return;
  stage[s] = "picked";
  target[s] = j;
};
/** @fair */
export const reserve = (s: Server) => {
  if (stage[s] !== "picked") return;
  const j = target[s];
  if (!isJob(j)) {
    stage[s] = "idle";
    target[s] = "none";
    return;
  }
  // The atomic reserve transaction re-reads the same eligibility and limit SQL.
  if (!stillQueued(j as Job) || !limitsAllow(j as Job)) {
    stage[s] = "idle";
    target[s] = "none";
    return;
  }
  order[j as Job] = "open";
  stage[s] = "reserved";
};
// Dispatch sends the POST only while the run is still queued; an explicit abort before POST releases the order.
// After sending, the server keeps no answer state: a lost POST answer leaves the durable order for sync()/provider.
/** @fair */
export const dispatchAnswerOk = (s: Server) => {
  if (stage[s] !== "reserved") return;
  const j = target[s];
  if (!isJob(j)) {
    stage[s] = "idle";
    target[s] = "none";
    return;
  }
  if (run[j as Job] !== "queued" || order[j as Job] !== "open") {
    if (order[j as Job] === "open" && provider[j as Job] === "none") order[j as Job] = "none";
    stage[s] = "idle";
    target[s] = "none";
    return;
  }
  if (provider[j as Job] !== "none") orderedTwice = true;
  else provider[j as Job] = "queued";
  stage[s] = "idle";
  target[s] = "none";
};
/** @fair */
export const dispatchAnswerLost = (s: Server) => {
  if (stage[s] !== "reserved") return;
  const j = target[s];
  if (!isJob(j)) return;
  if (run[j as Job] !== "queued" || order[j as Job] !== "open") return;
  if (provider[j as Job] !== "none") orderedTwice = true;
  else provider[j as Job] = "queued";
  stage[s] = "idle";
  target[s] = "none";
};
// A POST that fails before reaching the provider keeps the durable reservation for sync().
export const postLostBeforeProvider = (s: Server) => {
  if (stage[s] !== "reserved") return;
  if (!isJob(target[s])) return;
  stage[s] = "idle";
  target[s] = "none";
};

// A server process restarts or is replaced during a deploy, losing all in-memory stage at any step.
export const restart = (s: Server) => {
  if (restarts >= 1) return;
  stage[s] = "idle";
  target[s] = "none";
  restarts = 1;
};

// Provider progress for an order; the outcome settles the order and run once.
/** @fair */
export const providerStart = (j: Job) => {
  if (provider[j] !== "queued") return;
  provider[j] = "running";
  if (run[j] === "queued") run[j] = "running";
};
/** @fair */
export const providerPass = (j: Job) => {
  if (provider[j] !== "running" || order[j] !== "open") return;
  provider[j] = "passed";
  order[j] = "closed";
  run[j] = "passed";
};
/** @fair */
export const providerFail = (j: Job) => {
  if (provider[j] !== "running" || order[j] !== "open") return;
  provider[j] = "failed";
  order[j] = "closed";
  run[j] = "failed";
};
/** @fair */
export const providerPlacementFail = (j: Job) => {
  if (provider[j] !== "queued" || order[j] !== "open") return;
  provider[j] = "none";
  order[j] = "closed";
  run[j] = "error";
};

// Pump.sync ends a dangling reservation whose server died before the POST or whose provider has no order.
/** @fair */
export const syncDangling = (j: Job) => {
  if (order[j] !== "open") return;
  if (provider[j] !== "none" || heldByServer(j)) return;
  order[j] = "closed";
  run[j] = "error";
};

// Safety properties.
export const neverOrderedTwiceAndResultMatchesProvider = () =>
  !orderedTwice &&
  (run.a1 !== "passed" || (order.a1 === "closed" && provider.a1 === "passed")) &&
  (run.a1 !== "failed" || (order.a1 === "closed" && provider.a1 === "failed")) &&
  (run.a2 !== "passed" || (order.a2 === "closed" && provider.a2 === "passed")) &&
  (run.a2 !== "failed" || (order.a2 === "closed" && provider.a2 === "failed")) &&
  (run.b1 !== "passed" || (order.b1 === "closed" && provider.b1 === "passed")) &&
  (run.b1 !== "failed" || (order.b1 === "closed" && provider.b1 === "failed"));
export const limitsRespected = () =>
  totalActive() <= TOTAL_LIMIT && accountActive("a") <= accountLimit && accountActive("b") <= accountLimit;
export const didNotRunNeverSuccess = () =>
  (run.a1 !== "passed" || (started("a1") && provider.a1 === "passed")) &&
  (run.a2 !== "passed" || (started("a2") && provider.a2 === "passed")) &&
  (run.b1 !== "passed" || (started("b1") && provider.b1 === "passed"));
export const planExpandedAtMostOnce = () => expanded.a <= 1 && expanded.b <= 1;

// Liveness: every job reaches a terminal result, and account b's queued work cannot wait forever behind account a.
/** @eventually */
export const everyJobEnds = () =>
  terminal(run.a1) && terminal(run.a2) && terminal(run.b1);
const otherAccountDone = () => terminal(run.b1);
/** @leadsTo otherAccountDone */
export const otherAccountHasQueuedWork = () => run.b1 === "queued";
