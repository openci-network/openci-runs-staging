// Parallel jobs: memory/disk shortage on a normal runner queues one retry on a bigger runner in the same
// transaction; disk shortage marks the repository (needs_bigger) so later single and job runs start on the bigger
// machine, while memory shortage does not mark it. A job run asks for the bigger machine when needs_bigger is set,
// when it is attempt > 1, or when the same repository+commit+job_key already has an attempt > 1 from an earlier plan
// (so a re-made plan never sends that job to a normal machine again and then charges it). At most one retry per
// repository+commit+job_key, memory and disk counted together, even across a re-made plan. A retry or any run on the
// bigger machine that ends by our error is free; a retry that passed, failed, ran out of memory or ran out of disk is
// charged for its seconds. A cancelled run that started is charged (credits.ts); one that never started is free.
// Without a bigger-runner label there is no retry, disk shortage stays free and memory shortage is charged.
// Properties: orderChargedAtMostOnceNeverOrderedTwice, noMoreThanOneFreeRetryPerCommitJob,
// firstRunFreeByRetryOnlyIfRetryQueued, retriedFirstRunIsFree, unretriedMemoryIsChargedAndUnretriedDiskIsFree,
// biggerDiskShortageIsCharged, firstOurErrorIsFree, cancelledOrReplacedCommitGetsNoRetry, retryChargedForItsResult,
// cancelledRunThatStartedIsCharged, replannedJobAsksForBiggerMachine, memoryRetryDoesNotMarkRepository, everyJobEnds.
// Check: npx --yes tla@0.0.24 specs/tla/parallel-jobs-retry.tla.ts -noTE
// Bounds: one repo, one commit, two jobs with distinct keys (a and b); plan p1 has a1 (key a) and b1 (key b); plan p2
// is made again for the same commit after p1 ended normally and has only a2 (same key a); two servers, at most one
// retry per key. The bigger-runner label can be absent before any run is ordered, and the bigger machine may fail to
// start a queued retry (never started).
// Fairness: @fair on ordering, provider start/outcome, shortage read/settle and plan finish, because the 5-second
// tick and provider advance them. Replan, removing the label, cancel/replace and lost outcomes are external and not fair.
// Not modelled: full order pipeline, limits, needs, not-run jobs, timing, money limits, workflow read, multiple PRs.
type PlanId = "p1" | "p2";
type Slot = "a1" | "b1" | "a2";
type Key = "a" | "b";
type PlanState = "absent" | "active" | "done" | "cancelled";
type FirstState =
  "absent" | "queued" | "ordered" | "running" | "passed" | "failed" | "error" | "cancelled" |
  "shortageMemory" | "shortageDisk";
type RetryState =
  "none" | "queued" | "ordered" | "running" | "passed" | "failed" | "ourError" | "shortageError" |
  "neverStarted" | "cancelled";
type Machine = "normal" | "bigger";
type Server = "s1" | "s2";
type SStage = "idle" | "shortage";
type STarget = "none" | Slot;
type FirstMap = { a1: FirstState; b1: FirstState; a2: FirstState };
type RetryMap = { a1: RetryState; b1: RetryState; a2: RetryState };
type MachineMap = { a1: Machine; b1: Machine; a2: Machine };
type FlagMap = { a1: boolean; b1: boolean; a2: boolean };
type KeyMap = { a: boolean; b: boolean };

let plan1: PlanState = "active";
let plan2: PlanState = "absent";
let label = true;
let needsBigger = false;
let diskMarkedRepo = false;
let first: FirstMap = { a1: "queued", b1: "queued", a2: "absent" };
let retry: RetryMap = { a1: "none", b1: "none", a2: "none" };
let machine: MachineMap = { a1: "normal", b1: "normal", a2: "normal" };
let firstSent: FlagMap = { a1: false, b1: false, a2: false };
let retrySent: FlagMap = { a1: false, b1: false, a2: false };
let chargedFirst: FlagMap = { a1: false, b1: false, a2: false };
let chargedRetry: FlagMap = { a1: false, b1: false, a2: false };
let firstRan: FlagMap = { a1: false, b1: false, a2: false };
let retryRan: FlagMap = { a1: false, b1: false, a2: false };
let freeByRetry: FlagMap = { a1: false, b1: false, a2: false };
let memoryNotRetried: FlagMap = { a1: false, b1: false, a2: false };
let diskNotRetriedNormal: FlagMap = { a1: false, b1: false, a2: false };
let biggerDiskShortage: FlagMap = { a1: false, b1: false, a2: false };
let firstOurError: FlagMap = { a1: false, b1: false, a2: false };
let priorRetryAtOrder: FlagMap = { a1: false, b1: false, a2: false };
let repoBiggerAtOrder: FlagMap = { a1: false, b1: false, a2: false };
let retryQueued: KeyMap = { a: false, b: false };
let orderedTwice = false;
let chargedTwice = false;
let commitCancelled = false;
let sStage: { s1: SStage; s2: SStage } = { s1: "idle", s2: "idle" };
let sTarget: { s1: STarget; s2: STarget } = { s1: "none", s2: "none" };

const slots: Slot[] = ["a1", "b1", "a2"];
const keyOf = (slot: Slot): Key => (slot === "b1" ? "b" : "a");
const planOf = (slot: Slot): PlanId => (slot === "a2" ? "p2" : "p1");
const planActive = (slot: Slot) => (planOf(slot) === "p1" ? plan1 === "active" : plan2 === "active");
const terminalFirst = (s: FirstState) =>
  s === "passed" || s === "failed" || s === "error" || s === "cancelled";
const terminalRetry = (s: RetryState) =>
  s === "passed" || s === "failed" || s === "ourError" || s === "shortageError" ||
  s === "neverStarted" || s === "cancelled";
const jobSettled = (slot: Slot) =>
  (first[slot] === "absent" || terminalFirst(first[slot])) &&
  (retry[slot] === "none" || terminalRetry(retry[slot]));
const isShortage = (slot: Slot) => first[slot] === "shortageMemory" || first[slot] === "shortageDisk";
const activeFirst = (s: FirstState) => s !== "absent" && !terminalFirst(s);
const activeRetry = (s: RetryState) => s !== "none" && !terminalRetry(s);

const chargeFirst = (slot: Slot) => {
  if (chargedFirst[slot] || chargedRetry[slot]) chargedTwice = true;
  else chargedFirst[slot] = true;
};
const chargeRetry = (slot: Slot) => {
  if (chargedRetry[slot] || chargedFirst[slot]) chargedTwice = true;
  else chargedRetry[slot] = true;
};

// The label is configuration: it can only be absent before any run starts.
export const withoutBiggerLabel = () => {
  if (!label) return;
  if (first.a1 !== "queued" || first.b1 !== "queued" || first.a2 !== "absent") return;
  if (needsBigger || retryQueued.a || retryQueued.b || sStage.s1 !== "idle" || sStage.s2 !== "idle") return;
  label = false;
};

// Ordering the first attempt and the retry attempt. A job asks for the bigger machine when the repository needs it,
// when this run is attempt > 1 (retry), or when this key already has an attempt > 1 from an earlier plan.
/** @fair */
export const orderFirst = (slot: Slot) => {
  if (first[slot] !== "queued" || !planActive(slot)) return;
  if (firstSent[slot]) orderedTwice = true;
  else firstSent[slot] = true;
  const key = keyOf(slot);
  priorRetryAtOrder[slot] = retryQueued[key];
  repoBiggerAtOrder[slot] = needsBigger;
  machine[slot] = label && (needsBigger || retryQueued[key]) ? "bigger" : "normal";
  first[slot] = "ordered";
};
/** @fair */
export const orderRetry = (slot: Slot) => {
  if (retry[slot] !== "queued") return;
  if (retrySent[slot]) orderedTwice = true;
  else retrySent[slot] = true;
  retry[slot] = "ordered";
};

// Provider progress for the first attempt.
/** @fair */
export const providerStartFirst = (slot: Slot) => {
  if (first[slot] !== "ordered") return;
  first[slot] = "running";
  firstRan[slot] = true;
};
/** @fair */
export const providerPassFirst = (slot: Slot) => {
  if (first[slot] !== "running") return;
  first[slot] = "passed";
  chargeFirst(slot);
};
/** @fair */
export const providerFailFirst = (slot: Slot) => {
  if (first[slot] !== "running") return;
  first[slot] = "failed";
  chargeFirst(slot);
};
/** @fair */
export const providerMemoryShortageFirst = (slot: Slot) => {
  if (first[slot] !== "running") return;
  first[slot] = "shortageMemory";
};
/** @fair */
export const providerDiskShortageFirst = (slot: Slot) => {
  if (first[slot] !== "running") return;
  first[slot] = "shortageDisk";
};
/** @fair */
export const providerPlacementFailFirst = (slot: Slot) => {
  if (first[slot] !== "ordered") return;
  first[slot] = "error";
  firstOurError[slot] = true;
};
// A run that started and then ended by our error (lost runner, no report, wrong scope) is free.
/** @fair */
export const providerOurErrorFirst = (slot: Slot) => {
  if (first[slot] !== "running") return;
  first[slot] = "error";
  firstOurError[slot] = true;
};

// Provider progress for the retry (bigger machine); charged for pass/fail/shortage, free for our error or never started.
/** @fair */
export const providerStartRetry = (slot: Slot) => {
  if (retry[slot] !== "ordered") return;
  retry[slot] = "running";
  retryRan[slot] = true;
};
/** @fair */
export const providerPassRetry = (slot: Slot) => {
  if (retry[slot] !== "running") return;
  retry[slot] = "passed";
  chargeRetry(slot);
};
/** @fair */
export const providerFailRetry = (slot: Slot) => {
  if (retry[slot] !== "running") return;
  retry[slot] = "failed";
  chargeRetry(slot);
};
/** @fair */
export const providerShortageRetry = (slot: Slot) => {
  if (retry[slot] !== "running") return;
  retry[slot] = "shortageError";
  chargeRetry(slot);
};
/** @fair */
export const providerOurErrorRetry = (slot: Slot) => {
  if (retry[slot] !== "running") return;
  retry[slot] = "ourError";
};
// The bigger-runner label may exist while no bigger machine is online: the retry is never started.
/** @fair */
export const providerNeverStartsRetry = (slot: Slot) => {
  if (retry[slot] !== "ordered") return;
  retry[slot] = "neverStarted";
};

// Pump.sync reads a shortage snapshot (await), then settles the first run and queues the retry in one transaction.
/** @fair */
export const readShortage = (s: Server, slot: Slot) => {
  if (sStage[s] !== "idle") return;
  if (!isShortage(slot)) return;
  sStage[s] = "shortage";
  sTarget[s] = slot;
};
/** @fair */
export const settleShortage = (s: Server) => {
  if (sStage[s] !== "shortage") return;
  const slot = sTarget[s];
  sStage[s] = "idle";
  sTarget[s] = "none";
  if (slot !== "a1" && slot !== "b1" && slot !== "a2") return;
  if (!isShortage(slot)) return;
  const kind = first[slot];
  const key = keyOf(slot);
  const normal = machine[slot] === "normal";
  const canRetry = label && normal && !retryQueued[key] && !commitCancelled;
  if (kind === "shortageMemory") {
    if (canRetry) {
      // First run is free and the retry is queued; memory shortage does NOT mark the repository.
      first[slot] = "error";
      freeByRetry[slot] = true;
      retry[slot] = "queued";
      retryQueued[key] = true;
      return;
    }
    first[slot] = "error";
    memoryNotRetried[slot] = true;
    chargeFirst(slot);
    return;
  }
  if (normal) {
    if (canRetry) {
      // First disk shortage on a normal machine is free, queues one retry and marks the repository for bigger runs.
      first[slot] = "error";
      freeByRetry[slot] = true;
      retry[slot] = "queued";
      retryQueued[key] = true;
      needsBigger = true;
      diskMarkedRepo = true;
      return;
    }
    first[slot] = "error";
    diskNotRetriedNormal[slot] = true;
    return;
  }
  // A disk shortage on the bigger machine is charged for its seconds.
  first[slot] = "error";
  biggerDiskShortage[slot] = true;
  chargeFirst(slot);
};

// Plan lifecycle and replanning the same commit.
/** @fair */
export const finishPlan1 = () => {
  if (plan1 !== "active") return;
  if (!jobSettled("a1") || !jobSettled("b1")) return;
  plan1 = "done";
};
/** @fair */
export const finishPlan2 = () => {
  if (plan2 !== "active") return;
  if (!jobSettled("a2")) return;
  plan2 = "done";
};
export const replanSameCommit = () => {
  if (plan1 !== "done" || plan2 !== "absent" || commitCancelled) return;
  plan2 = "active";
  first.a2 = "queued";
};

// A newer commit or a closed pull request cancels the active plan and gives the commit no retry.
export const cancelOrReplaceCommit = () => {
  if (commitCancelled) return;
  commitCancelled = true;
  if (plan1 === "active") plan1 = "cancelled";
  if (plan2 === "active") plan2 = "cancelled";
  for (const slot of slots) {
    if (activeFirst(first[slot])) {
      if (firstRan[slot]) chargeFirst(slot);
      first[slot] = "cancelled";
    }
    if (activeRetry(retry[slot])) {
      if (retryRan[slot]) chargeRetry(slot);
      retry[slot] = "cancelled";
    }
  }
};

// Safety properties.
export const orderChargedAtMostOnceNeverOrderedTwice = () =>
  !orderedTwice && !chargedTwice &&
  !(chargedFirst.a1 && chargedRetry.a1) && !(chargedFirst.b1 && chargedRetry.b1) && !(chargedFirst.a2 && chargedRetry.a2);
export const noMoreThanOneFreeRetryPerCommitJob = () =>
  !(retry.a1 !== "none" && retry.a2 !== "none") &&
  retryQueued.a === (retry.a1 !== "none" || retry.a2 !== "none") &&
  retryQueued.b === (retry.b1 !== "none");
export const firstRunFreeByRetryOnlyIfRetryQueued = () =>
  (!freeByRetry.a1 || retry.a1 !== "none") &&
  (!freeByRetry.b1 || retry.b1 !== "none") &&
  (!freeByRetry.a2 || retry.a2 !== "none");
export const retriedFirstRunIsFree = () =>
  (!freeByRetry.a1 || !chargedFirst.a1) &&
  (!freeByRetry.b1 || !chargedFirst.b1) &&
  (!freeByRetry.a2 || !chargedFirst.a2);
export const unretriedMemoryIsChargedAndUnretriedDiskIsFree = () =>
  (!memoryNotRetried.a1 || chargedFirst.a1) && (!memoryNotRetried.b1 || chargedFirst.b1) && (!memoryNotRetried.a2 || chargedFirst.a2) &&
  (!diskNotRetriedNormal.a1 || !chargedFirst.a1) && (!diskNotRetriedNormal.b1 || !chargedFirst.b1) && (!diskNotRetriedNormal.a2 || !chargedFirst.a2);
export const biggerDiskShortageIsCharged = () =>
  (!biggerDiskShortage.a1 || chargedFirst.a1) &&
  (!biggerDiskShortage.b1 || chargedFirst.b1) &&
  (!biggerDiskShortage.a2 || chargedFirst.a2);
export const firstOurErrorIsFree = () =>
  (!firstOurError.a1 || !chargedFirst.a1) &&
  (!firstOurError.b1 || !chargedFirst.b1) &&
  (!firstOurError.a2 || !chargedFirst.a2);
export const cancelledOrReplacedCommitGetsNoRetry = () =>
  !commitCancelled || (
    retry.a1 !== "queued" && retry.a1 !== "ordered" && retry.a1 !== "running" &&
    retry.b1 !== "queued" && retry.b1 !== "ordered" && retry.b1 !== "running" &&
    retry.a2 !== "queued" && retry.a2 !== "ordered" && retry.a2 !== "running"
  );
export const retryChargedForItsResult = () =>
  (retry.a1 !== "passed" || chargedRetry.a1) && (retry.a1 !== "failed" || chargedRetry.a1) &&
  (retry.a1 !== "shortageError" || chargedRetry.a1) && (retry.a1 !== "ourError" || !chargedRetry.a1) &&
  (retry.a1 !== "neverStarted" || !chargedRetry.a1) && (retry.a1 !== "cancelled" || !retryRan.a1 || chargedRetry.a1) &&
  (retry.b1 !== "passed" || chargedRetry.b1) && (retry.b1 !== "failed" || chargedRetry.b1) &&
  (retry.b1 !== "shortageError" || chargedRetry.b1) && (retry.b1 !== "ourError" || !chargedRetry.b1) &&
  (retry.b1 !== "neverStarted" || !chargedRetry.b1) && (retry.b1 !== "cancelled" || !retryRan.b1 || chargedRetry.b1) &&
  (retry.a2 !== "passed" || chargedRetry.a2) && (retry.a2 !== "failed" || chargedRetry.a2) &&
  (retry.a2 !== "shortageError" || chargedRetry.a2) && (retry.a2 !== "ourError" || !chargedRetry.a2) &&
  (retry.a2 !== "neverStarted" || !chargedRetry.a2) && (retry.a2 !== "cancelled" || !retryRan.a2 || chargedRetry.a2);
export const cancelledRunThatStartedIsCharged = () =>
  (first.a1 !== "cancelled" || !firstRan.a1 || chargedFirst.a1) &&
  (first.b1 !== "cancelled" || !firstRan.b1 || chargedFirst.b1) &&
  (first.a2 !== "cancelled" || !firstRan.a2 || chargedFirst.a2) &&
  (retry.a1 !== "cancelled" || !retryRan.a1 || chargedRetry.a1) &&
  (retry.b1 !== "cancelled" || !retryRan.b1 || chargedRetry.b1) &&
  (retry.a2 !== "cancelled" || !retryRan.a2 || chargedRetry.a2);
export const replannedJobAsksForBiggerMachine = () =>
  (!priorRetryAtOrder.a1 || !label || machine.a1 === "bigger") &&
  (!priorRetryAtOrder.b1 || !label || machine.b1 === "bigger") &&
  (!priorRetryAtOrder.a2 || !label || machine.a2 === "bigger") &&
  (!repoBiggerAtOrder.a1 || !label || machine.a1 === "bigger") &&
  (!repoBiggerAtOrder.b1 || !label || machine.b1 === "bigger") &&
  (!repoBiggerAtOrder.a2 || !label || machine.a2 === "bigger");
export const memoryRetryDoesNotMarkRepository = () => needsBigger === diskMarkedRepo;

// Liveness: every job that exists reaches a terminal first and retry result.
/** @eventually */
export const everyJobEnds = () =>
  (first.a1 === "absent" || terminalFirst(first.a1)) &&
  (retry.a1 === "none" || terminalRetry(retry.a1)) &&
  (first.b1 === "absent" || terminalFirst(first.b1)) &&
  (retry.b1 === "none" || terminalRetry(retry.b1)) &&
  (first.a2 === "absent" || terminalFirst(first.a2)) &&
  (retry.a2 === "none" || terminalRetry(retry.a2));
