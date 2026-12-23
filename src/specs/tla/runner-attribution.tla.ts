// GitHub gives a job of account "b" to the runner ordered for account "a" (server/jit.ts applySwap, applyTransfer; server/jit-pump.ts start, reconcileOrphans).
// Check: npx --yes tla@0.0.24 specs/tla/runner-attribution.tla.ts -noTE
// Runs x (job of a) and y (job of b) belong to one installation and repository. The runner is ordered for x.
// Not modelled: a runner for run y, provider errors, the stop switch.

// Each false gives the behavior before this model: identities swapped without the account, no payer, a payer that outlives its order, no requeue.
const OWNER_MOVES_WITH_JOB = true;
const PAYER_KEPT = true;
const PAYER_ENDS_WITH_ORDER = true;
const REQUEUE_WAITING_JOB = true;

type Account = "a" | "b";
type Status = "queued" | "running" | "passed" | "cancelled";
let status: { x: Status; y: Status } = { x: "queued", y: "queued" };
let user: { x: Account; y: Account } = { x: "a", y: "b" };
let job: { x: Account; y: Account } = { x: "a", y: "b" }; // whose job the run tracks
let order: "none" | "minting" | "open" | "closed" = "none";
let orderRun: "x" | "y" = "x";
let payer: Account | "run" = "run";
let orderedFor: Account = "a";
let onGitHub: "waiting" | "running" | "done" = "waiting"; // job b
let wrongResult = false;
let charged: Account | "nobody" = "nobody";
let ignoredWaiting = false;

// JitLedger.reserve, then github.jitConfig is awaited.
export const reserve = () => {
  if (order !== "none" || status.x !== "queued") return;
  order = "minting"; orderRun = "x"; orderedFor = user.x;
};
// JitPump.start after jitConfig: a run that is no longer queued gives its order back.
export const minted = () => {
  if (order !== "minting") return;
  if (status[orderRun] === "queued") order = "open";
  else { order = "none"; if (PAYER_ENDS_WITH_ORDER) payer = "run"; } // trigger fish_payer_released
};
export const cancelX = () => { if (status.x === "queued") status.x = "cancelled"; };

const keepPayer = () => { if (PAYER_KEPT && payer === "run") payer = user[orderRun]; };
// JitStore.observed("in_progress") for job b on the runner named after x, in one transaction.
export const pickup = () => {
  if (order !== "minting" && order !== "open") return;
  if (onGitHub !== "waiting") return;
  if (job.x === "b") {
    if (order !== "open" || status.x !== "queued") return;
    status.x = "running";
  } else if (status.x === "queued") {
    keepPayer();
    job = { x: "b", y: "a" };
    if (OWNER_MOVES_WITH_JOB) user = { x: "b", y: "a" };
    status.x = "running";
  } else if (status.x === "cancelled" && order === "open") {
    keepPayer();
    orderRun = "y"; status.y = "running";
  } else return;
  onGitHub = "running";
};
// GitHub gives a job back to its queue when the runner is gone.
export const returned = () => { if (onGitHub === "running" && order === "none") onGitHub = "waiting"; };
export const finished = () => { if (onGitHub === "running") onGitHub = "done"; };
// The completed webhook, or reconcileOrphans when the run has no open order.
export const conclude = () => {
  const run = job.x === "b" ? "x" : "y";
  if (onGitHub !== "done" || status[run] !== "running") return;
  status[run] = "passed";
  if (user[run] !== "b") wrongResult = true;
};
export const settle = () => {
  if (order !== "open" || onGitHub !== "done") return;
  order = "closed";
  charged = payer === "run" ? user[orderRun] : payer;
};
// JitPump.reconcileOrphans: a running run without an open order, while GitHub still waits for a runner.
export const reconcile = () => {
  if (status.x !== "running" || order !== "none" || onGitHub !== "waiting") return;
  if (REQUEUE_WAITING_JOB) status.x = "queued"; else ignoredWaiting = true;
};

export const resultReachesTheJobsOwner = () => !wrongResult;
export const secondsAreChargedToTheRunnersOwner = () => charged === "nobody" || charged === orderedFor;
export const noRunWaitsForeverWithoutAnOrder = () => !ignoredWaiting;
