// A revocation webhook that is redelivered after a crash (server/app.ts receive, applyOnce, handleRevocation; server/store.ts disableRepos, enableRepo).
// Check: npx --yes tla@0.0.24 specs/tla/revocation-redelivery.tla.ts -noTE
// Not modelled: a revocation racing an enable that waits for GitHub (revocations.seq), a second revocation.
let delivery: "none" | "claimed" | "done" = "none";
let enabled = true;
let applied = 0; // how often the revocation took effect
let reenabled = false;
let run: "none" | "queued" | "cancelled" = "none";

export const claim = () => { if (delivery !== "none") return; delivery = "claimed"; };
// One transaction: disable the repository, cancel its runs and complete the delivery.
export const applyAndComplete = () => {
  if (delivery !== "claimed") return;
  delivery = "done";
  if (applied < 2) applied += 1;
  enabled = false;
  if (run === "queued") run = "cancelled";
};
// The process stops, or the transaction fails and the claim is released.
export const crash = () => { if (delivery !== "claimed") return; delivery = "none"; };
export const enableAgain = () => { if (enabled || applied === 0 || reenabled) return; enabled = true; reenabled = true; };
export const newRun = () => { if (!enabled || !reenabled || run !== "none") return; run = "queued"; };
export const redeliveryKeepsTheNewEnable = () => !reenabled || (enabled && run !== "cancelled");
export const completedRevocationTookEffect = () => delivery !== "done" || applied === 1;
