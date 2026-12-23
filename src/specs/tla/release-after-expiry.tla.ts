// A worker returns an unrun claim while its lease runs out (server/store.ts claim, release and expireLeases; runner/src/worker.ts releaseWithRetry).
// Check: npx --yes tla@0.0.24 specs/tla/release-after-expiry.tla.ts -noTE -continue
// One unit is one second. The claim reply takes 0 to 14 s; a release has 3 tries, a 15 s timeout, and waits of 1 s and 2 s.
// Not modelled: a release whose reply is lost after the server applied it, and a second worker finishing the run.

// false gives the behavior before #509: a queued run without a lease always counts as already released.
const OK_NEEDS_NO_ATTEMPT = true;

type Status = "queued" | "running" | "error";
type Phase = "claimReply" | "sending" | "backoff" | "ok" | "gaveUp";
let now = 0;
let status: Status = "running";
let attempts = 1;
let charged = 0;
let lease: "mine" | "other" | "none" = "mine";
let phase: Phase = "claimReply";
let tries = 0;
let since = 0;
let okUnclean = false;

const expire = () => {
  if (status === "running" && lease === "mine" && now >= 60) {
    status = "queued"; lease = "none"; charged = 60;
  }
};
export const tick = () => {
  if (now >= 64 || phase === "ok" || phase === "gaveUp") return;
  if (phase === "claimReply" && now >= 14) return;
  if (phase === "sending" && now - since >= 15) return;
  if (phase === "backoff" && now - since >= tries) return;
  now += 1;
};
export const claimReplyArrives = () => {
  if (phase !== "claimReply") return;
  phase = "sending"; tries = 1; since = now;
};
export const requestTimesOut = () => {
  if (phase !== "sending" || now - since < 15) return;
  if (tries >= 3) { phase = "gaveUp"; return; }
  phase = "backoff"; since = now;
};
export const retry = () => {
  if (phase !== "backoff" || now - since < tries) return;
  phase = "sending"; tries += 1; since = now;
};
// Store.release, in one transaction, reply received in time.
export const serverReleases = () => {
  if (phase !== "sending" || now - since >= 15) return;
  expire();
  if (lease === "mine") {
    status = "queued"; lease = "none"; attempts -= 1; phase = "ok";
  } else if (status === "queued" && lease === "none" && (!OK_NEEDS_NO_ATTEMPT || attempts === 0)) {
    phase = "ok"; // already released
  } else {
    phase = "gaveUp"; // 409
  }
  if (phase === "ok" && (attempts !== 0 || charged !== 0)) okUnclean = true;
};
export const sweep = () => { expire(); };
export const otherWorkerClaims = () => {
  if (status !== "queued" || phase === "ok" || phase === "gaveUp") return;
  status = "running"; lease = "other"; attempts += 1;
};
// A released unrun claim leaves no attempt and no compute charge.
export const okMeansNothingCharged = () => !okUnclean;
