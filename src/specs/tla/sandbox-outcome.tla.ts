// Models how runInSandbox (runner/src/sandbox.ts) picks its outcome (#457, #458).
// Check: npx --yes tla@0.0.24 specs/tla/sandbox-outcome.tla.ts -noTE -continue
// State names mirror the implementation variables: stopReason, abortRequested, stdinFailed, phase, outcome.
type StopReason = "none" | "timeout" | "memory" | "output" | "aborted" | "setup-failed";
type Phase = "running" | "finishing" | "done";
type Outcome = "none" | "exited" | "timeout" | "memory" | "output" | "aborted" | "setup-failed";

let phase: Phase = "running";
let stopReason: StopReason = "none";
let abortRequested = false;
let stdinFailed = false;
let setupError = false;
let outcome: Outcome = "none";

// stop(reason): the first reason wins.
// onAbort always sets abortRequested, then stop("aborted").
export const timeoutStop = () => {
  if (phase !== "running" || stopReason !== "none") return;
  stopReason = "timeout";
};
export const memoryStop = () => {
  if (phase !== "running" || stopReason !== "none") return;
  stopReason = "memory";
};
export const outputStop = () => {
  if (phase !== "running" || stopReason !== "none") return;
  stopReason = "output";
};
export const abortSignal = () => {
  if (phase !== "running") return;
  abortRequested = true;
  if (stopReason === "none") stopReason = "aborted";
};
// The start-signal catch: setupError only when nothing stopped the sandbox yet, then stop("setup-failed").
export const stdinWriteFails = () => {
  if (phase !== "running") return;
  stdinFailed = true;
  if (stopReason === "none") {
    setupError = true;
    stopReason = "setup-failed";
  }
};
// Finish order: abort that caused the stop, setupError, stopReason, exited.
export const finish = () => {
  if (phase !== "running") return;
  phase = "done";
  if (abortRequested && stopReason === "aborted") outcome = "aborted";
  else if (setupError) outcome = "setup-failed";
  else if (stopReason !== "none") outcome = stopReason;
  else outcome = "exited";
};

// An abort that arrives after another stop must not replace it.
export const abortDoesNotOverrideEarlierStop = () => outcome !== "aborted" || stopReason === "aborted";
// A failed stdin write is not a worker abort.
export const abortedMeansAbortSignal = () => outcome !== "aborted" || abortRequested;
// The first stop decides the outcome, whatever fails or fires after it.
export const firstStopDecides = () => phase !== "done" || (stopReason === "none" ? outcome === "exited" : outcome === stopReason);
