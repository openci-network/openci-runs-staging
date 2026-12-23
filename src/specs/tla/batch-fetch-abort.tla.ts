// Models the source download in runBatchJob (runner/src/batch-job.ts) against worker shutdown and the job budget (#475).
// Check: npx --yes tla@0.0.24 specs/tla/batch-fetch-abort.tla.ts -noTE -continue
type Phase = "idle" | "downloading" | "scanning" | "running" | "done";

let phase: Phase = "idle";
let shutdownAborted = false;
let budgetAborted = false;
let chunksRead = 0;
let chunksAfterShutdown = 0;
const CHUNKS = 2;

export const start = () => {
  if (phase !== "idle") return;
  phase = "downloading";
};

export const shutdown = () => {
  if (shutdownAborted) return;
  shutdownAborted = true;
  if (phase === "downloading") phase = "done";
};

export const budgetExpires = () => {
  if (budgetAborted) return;
  budgetAborted = true;
  if (phase === "downloading") phase = "done";
};

// fetchArchive receives AbortSignal.any([shutdown, budget]).
export const readChunk = () => {
  if (phase !== "downloading") return;
  if (budgetAborted || shutdownAborted) return;
  chunksRead += 1;
  if (shutdownAborted) chunksAfterShutdown += 1;
  if (chunksRead >= CHUNKS) phase = "scanning";
};

export const finishDownload = () => {
  if (phase !== "scanning") return;
  phase = shutdownAborted ? "done" : "running";
};

// Expected rule: once the worker shutdown aborts, no further source chunks are read.
export const abortStopsDownload = () => chunksAfterShutdown === 0;
