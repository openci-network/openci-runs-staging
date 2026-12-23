// Parallel jobs: needs edge, static not-run job, cancellation by a newer commit or a closed pull request at any
// point, release only before the POST, provider cancellation, sync finish versus cancel race, and jobs of a replaced
// commit not ordered after the replacement. A not-run job is status='error' plus run_jobs.skip_reason (RunStatus has
// no new value, so old servers can read the row); a cancelled run that started is charged for its seconds
// (credits.ts), while an unstarted cancelled run is free.
// Check: npx --yes tla@0.0.24 specs/tla/parallel-jobs-cancel.tla.ts -noTE
// Bounds: one PR, commit c1 with a plan and 3 jobs (j1 independent, j2 needs j1, j3 not run), newer commit c2
// replaces c1 (no c2 jobs are modelled), one server process. Two-server overlap and restart are in parallel-jobs.tla.ts.
// Fairness: @fair on tick progress (read/expand, pick/visible/market/reserve/dispatch/answer, sync observe/finish),
// provider start/pass/fail/placement/cancel and queue-wait/overrun cancel, and mark not run, because the 5-second tick
// runs them and the provider eventually advances or stops an order. Newer commit, closed PR, lost POST/answer and
// provider failure outcomes are external and not fair.
// Not modelled: two servers, restart, disk/memory retry (parallel-jobs-retry.tla.ts), limits, money, c2's own jobs.
type Job = "j1" | "j2" | "j3";
type RunStatus = "absent" | "queued" | "running" | "passed" | "failed" | "error" | "cancelled";
type OrderState = "none" | "open" | "closed";
type ProviderState = "none" | "queued" | "running" | "passed" | "failed" | "placementFailed" | "cancelled";
type Stage = "idle" | "reading" | "visible" | "market" | "reserved" | "posting";
type Target = "none" | "c1" | Job;
type RunMap = { j1: RunStatus; j2: RunStatus; j3: RunStatus };
type OrderMap = { j1: OrderState; j2: OrderState; j3: OrderState };
type ProviderMap = { j1: ProviderState; j2: ProviderState; j3: ProviderState };
type FlagMap = { j1: boolean; j2: boolean; j3: boolean };

let run: RunMap = { j1: "absent", j2: "absent", j3: "absent" };
let order: OrderMap = { j1: "none", j2: "none", j3: "none" };
let provider: ProviderMap = { j1: "none", j2: "none", j3: "none" };
let sent: FlagMap = { j1: false, j2: false, j3: false };
let charged: FlagMap = { j1: false, j2: false, j3: false };
let ran: FlagMap = { j1: false, j2: false, j3: false };
// run_jobs.skip_reason is set: the job was not run (status='error' in runs).
let skip: FlagMap = { j1: false, j2: false, j3: false };
let orderedTwice = false;
let chargedTwice = false;
let releasedAfterSend = false;
let c1OrderedAfterReplacement = false;
let cancelledJobOrdered = false;
let planStatus: "reading" | "ready" | "cancelled" = "reading";
let expanded: 0 | 1 | 2 = 0;
let replaced = false;
let closed = false;
let stage: Stage = "idle";
let target: Target = "none";

const isJob = (t: Target) => t === "j1" || t === "j2" || t === "j3";
const needsPassed = (j: Job) => j !== "j2" || run.j1 === "passed";
const needsEndedNotPassed = (j: Job) =>
  j === "j2" && (run.j1 === "failed" || run.j1 === "error" || run.j1 === "cancelled");
const notRun = (j: Job) => run[j] === "error" && skip[j];
const started = (j: Job) =>
  provider[j] === "running" || provider[j] === "passed" || provider[j] === "failed";
const terminal = (s: RunStatus) =>
  s === "passed" || s === "failed" || s === "error" || s === "cancelled";
const charge = (j: Job) => {
  if (charged[j]) chargedTwice = true;
  else charged[j] = true;
};
const heldByServer = (j: Job) =>
  (stage === "reserved" || stage === "posting") && target === j;

// Tick reads the workflow (awaits), then expands only while the plan is still reading.
/** @fair */
export const readPlan = () => {
  if (stage !== "idle") return;
  if (planStatus !== "reading") return;
  stage = "reading";
  target = "c1";
};
/** @fair */
export const expandPlan = () => {
  if (stage !== "reading") return;
  if (planStatus === "reading") {
    planStatus = "ready";
    expanded = expanded === 0 ? 1 : 2;
    run.j1 = "queued";
    run.j2 = "queued";
    run.j3 = "error";
    skip.j3 = true;
  }
  stage = "idle";
  target = "none";
};

// A newer commit replaces the old plan and cancels its remaining jobs.
export const newCommit2 = () => {
  if (replaced || closed) return;
  replaced = true;
  if (planStatus === "reading" || planStatus === "ready") planStatus = "cancelled";
  if (run.j1 === "queued" || run.j1 === "running") run.j1 = "cancelled";
  if (run.j2 === "queued" || run.j2 === "running") run.j2 = "cancelled";
};
// Closing the pull request cancels every active plan and remaining job.
export const closePr = () => {
  if (closed) return;
  closed = true;
  if (planStatus === "reading" || planStatus === "ready") planStatus = "cancelled";
  if (run.j1 === "queued" || run.j1 === "running") run.j1 = "cancelled";
  if (run.j2 === "queued" || run.j2 === "running") run.j2 = "cancelled";
};

// Pump.order: pick, await visible, await market, reserve, await dispatch.
/** @fair */
export const pick = (j: Job) => {
  if (stage !== "idle") return;
  if (run[j] !== "queued" || order[j] !== "none") return;
  if (!needsPassed(j)) return;
  stage = "visible";
  target = j;
};
/** @fair */
export const visibleAnswered = () => {
  if (stage !== "visible") return;
  stage = "market";
};
/** @fair */
export const reserve = () => {
  if (stage !== "market") return;
  const j = target;
  if (!isJob(j)) {
    stage = "idle";
    target = "none";
    return;
  }
  if (run[j as Job] !== "queued" || order[j as Job] !== "none" || !needsPassed(j as Job)) {
    stage = "idle";
    target = "none";
    return;
  }
  order[j as Job] = "open";
  stage = "reserved";
};
/** @fair */
export const dispatch = () => {
  if (stage !== "reserved") return;
  const j = target;
  if (!isJob(j)) {
    stage = "idle";
    target = "none";
    return;
  }
  if (run[j as Job] !== "queued" || order[j as Job] !== "open") {
    // Nothing was sent: only this case releases the reservation.
    if (order[j as Job] === "open") {
      if (!sent[j as Job] && provider[j as Job] === "none") order[j as Job] = "none";
      else releasedAfterSend = true;
    }
    stage = "idle";
    target = "none";
    return;
  }
  if (sent[j as Job] || provider[j as Job] !== "none") orderedTwice = true;
  sent[j as Job] = true;
  provider[j as Job] = "queued";
  if (replaced) c1OrderedAfterReplacement = true;
  if (replaced || closed || run[j as Job] !== "queued") cancelledJobOrdered = true;
  stage = "posting";
};
export const postLostBeforeProvider = () => {
  if (stage !== "reserved") return;
  if (!isJob(target)) return;
  stage = "idle";
  target = "none";
};
/** @fair */
export const postAnswerOk = () => {
  if (stage !== "posting") return;
  stage = "idle";
  target = "none";
};
export const postAnswerLost = () => {
  if (stage !== "posting") return;
  stage = "idle";
  target = "none";
};

// Provider progress and provider cancellation.
/** @fair */
export const providerStart = (j: Job) => {
  if (provider[j] !== "queued") return;
  provider[j] = "running";
  ran[j] = true;
  if (run[j] === "queued") run[j] = "running";
};
/** @fair */
export const providerPass = (j: Job) => {
  if (provider[j] !== "running") return;
  provider[j] = "passed";
};
/** @fair */
export const providerFail = (j: Job) => {
  if (provider[j] !== "running") return;
  provider[j] = "failed";
};
/** @fair */
export const providerPlacementFail = (j: Job) => {
  if (provider[j] !== "queued") return;
  provider[j] = "placementFailed";
};
/** @fair */
export const providerCancel = (j: Job) => {
  if (run[j] !== "cancelled" || order[j] !== "open") return;
  if (provider[j] !== "queued" && provider[j] !== "running") return;
  provider[j] = "cancelled";
};
// Queue-wait or overrun cancellation: OpenCI cancels the order while the run itself was not cancelled by a PR.
/** @fair */
export const providerCancelRunning = (j: Job) => {
  if (run[j] === "cancelled" || order[j] !== "open") return;
  if (provider[j] !== "queued" && provider[j] !== "running") return;
  provider[j] = "cancelled";
};

// Pump.sync: observe start, settle provider outcome without overwriting a cancelled run, settle dangling order.
/** @fair */
export const syncObserve = (j: Job) => {
  if (order[j] !== "open" || provider[j] !== "running" || run[j] !== "queued") return;
  run[j] = "running";
};
/** @fair */
export const syncFinish = (j: Job) => {
  if (order[j] !== "open") return;
  if (
    provider[j] === "passed" || provider[j] === "failed" ||
    provider[j] === "placementFailed" || provider[j] === "cancelled"
  ) {
    const p = provider[j];
    order[j] = "closed";
    if (run[j] === "queued" || run[j] === "running") {
      if (p === "passed") run[j] = "passed";
      else if (p === "failed") run[j] = "failed";
      else if (p === "placementFailed") run[j] = "error";
      else run[j] = "cancelled";
    }
    // A run that started used runner seconds and is charged, even when cancelled; one that never started is free.
    if (p === "passed" || p === "failed" || (p === "cancelled" && ran[j])) charge(j);
    return;
  }
  if (provider[j] === "none" && !heldByServer(j)) {
    order[j] = "closed";
    if (run[j] === "queued") run[j] = "error";
  }
};
/** @fair */
export const markNeedsNotRun = (j: Job) => {
  if (!needsEndedNotPassed(j)) return;
  if (run[j] !== "queued" || order[j] !== "none") return;
  run[j] = "error";
  skip[j] = true;
};

// Safety properties.
export const orderChargedAtMostOnceNeverOrderedTwice = () => !orderedTwice && !chargedTwice;
export const planExpandedAtMostOnce = () => expanded <= 1;
export const startsOnlyAfterNeedsPassed = () => !started("j2") || run.j1 === "passed";
export const didNotRunNeverSuccess = () =>
  (run.j1 !== "passed" || (started("j1") && provider.j1 === "passed")) &&
  (run.j2 !== "passed" || (started("j2") && provider.j2 === "passed")) &&
  (run.j3 !== "passed" || (started("j3") && provider.j3 === "passed")) &&
  (!notRun("j1") || !started("j1")) &&
  (!notRun("j2") || !started("j2")) &&
  (!notRun("j3") || !started("j3"));
export const cancelledRunThatStartedIsCharged = () =>
  (run.j1 !== "cancelled" || !ran.j1 || order.j1 === "open" || charged.j1) &&
  (run.j2 !== "cancelled" || !ran.j2 || order.j2 === "open" || charged.j2) &&
  (run.j3 !== "cancelled" || !ran.j3 || order.j3 === "open" || charged.j3);
export const jobsOfReplacedCommitNotOrderedAfterReplacement = () => !c1OrderedAfterReplacement;
export const cancelledJobsNotOrdered = () => !cancelledJobOrdered;
export const releaseOnlyWhenNothingWasSent = () => !releasedAfterSend;

// Liveness: plans leave reading and every created job reaches a terminal result.
const settledOrAbsent = (s: RunStatus) => s === "absent" || terminal(s);
/** @eventually */
export const everyJobEnds = () =>
  planStatus !== "reading" &&
  settledOrAbsent(run.j1) && settledOrAbsent(run.j2) && settledOrAbsent(run.j3);
