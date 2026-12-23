// Models ops/batch.ts from the claim to the delivered result (#530): claim -> (job runs) -> report ready -> complete, retried after a backoff.
// Check: npx --yes tla@0.0.24 specs/tla/ops-batch-complete-signal.tla.ts -noTE -continue
// Bounds: the server fails at most twice, so the third and last attempt succeeds. Left out: SIGKILL, a lost lease, a server that stays down.

// false gives the behavior before #530: only a running job has a handler, and only for one signal; any other signal kills the process.
const HANDLERS_STAY = true;

let phase: "claimed" | "running" | "stopping" | "completing" | "backoff" | "done" | "dead" = "claimed";
let reportReady = false;
let delivered = false;
let failures: 0 | 1 | 2 = 0;

export const claimRefused = () => { if (phase === "claimed") { phase = "completing"; reportReady = true; } };
export const jobStarts = () => { if (phase === "claimed") phase = "running"; };
export const jobEnds = () => { if (phase === "running" || phase === "stopping") { phase = "completing"; reportReady = true; } };
export const completeFails = () => { if (phase === "completing" && failures < 2) { failures++; phase = "backoff"; } };
export const backoffEnds = () => { if (phase === "backoff") phase = "completing"; };
export const completeSucceeds = () => { if (phase === "completing") { phase = "done"; delivered = true; } };
export const signal = () => {
  // A signal stops a running job once and does nothing in every other phase.
  if (phase === "running") phase = "stopping";
  else if (!HANDLERS_STAY && phase !== "done") phase = "dead";
};
export const readyReportNotDroppedBySignal = () => !(reportReady && phase === "dead" && !delivered);
export const claimedJobNeverAbandoned = () => phase !== "dead";
export const doneMeansDelivered = () => phase !== "done" || delivered;
