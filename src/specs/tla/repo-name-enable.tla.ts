// Enable and UI run against other name answers (server/app.ts approvedAdminRepo, enableRepo, createRun; server/store.ts hearName, enableRepo, adoptName).
// Check: npx --yes tla@0.0.24 specs/tla/repo-name-enable.tla.ts -noTE
// Names are versions: 0 = original, 1 = after the rename. In allowlist mode one of them may be unlisted.
// Every answer is heard when it arrives: resolve, listings and any other question (o).
// Not modelled: enable's first listing (same step as the UI run's), revocation, account deletion, webhooks.
type Name = 0 | 1;
let unlisted: "none" | "old" | "new";
let live: Name = 0;
let row: Name = 0;
let newest: Name = 0; // newest name in any answer so far
let o: "idle" | "asked" = "idle";
let oName: Name = 0;
let oStale = false;
let enable: "idle" | "resolving" | "listing" | "done" | "refused" | "failed" = "idle";
let enName: Name = 0; // the answer on its way
let enRetried = false;
let e0 = false; // names heard since enable's nameMark
let e1 = false;
let ui: "idle" | "listing" | "resolving" | "done" | "refused" | "failed" = "idle";
let uiName: Name = 0;
let uiRetried = false;
let u0 = false; // names heard since the UI run's nameMark
let u1 = false;
let reverted = false;
let outdatedRun = false;
let wrongRefusal = false; // refused by a name older than an answer already heard

export const renameOnGitHub = () => { live = 1; };
export const askOther = () => { if (o !== "idle") return; o = "asked"; oName = live; oStale = false; };
export const answerOther = () => {
  if (o !== "asked") return;
  o = "idle";
  if (oName === 0) { e0 = true; u0 = true; } else { e1 = true; u1 = true; newest = 1; }
  if (oStale || ((oName === 0 && unlisted === "old") || (oName === 1 && unlisted === "new"))) return;
  if (oName < row) reverted = true;
  row = oName;
};

export const enableStart = () => {
  if (enable !== "idle") return;
  enable = "resolving"; enName = live; enRetried = false; e0 = false; e1 = false;
};
export const enableResolved = () => {
  if (enable !== "resolving") return;
  if (o === "asked" && oName !== enName) oStale = true;
  if (enName === 0) { e0 = true; u0 = true; } else { e1 = true; u1 = true; newest = 1; }
  enable = "listing"; enName = live;
};
export const enableCommit = () => {
  if (enable !== "listing") return;
  if (o === "asked" && oName !== enName) oStale = true;
  if (enName === 0) { e0 = true; u0 = true; } else { e1 = true; u1 = true; newest = 1; }
  if (e0 && e1) {
    if (enRetried) { enable = "failed"; return; }
    enRetried = true; enable = "resolving"; enName = live; e0 = false; e1 = false; return;
  }
  if (((enName === 0 && unlisted === "old") || (enName === 1 && unlisted === "new"))) { if (enName < newest) wrongRefusal = true; enable = "refused"; return; }
  if (enName < row || enName < newest) reverted = true;
  row = enName; enable = "done";
};

export const uiList = () => {
  if (ui !== "idle") return;
  ui = "listing"; uiName = live; uiRetried = false; u0 = false; u1 = false;
};
export const uiListed = () => {
  if (ui !== "listing") return;
  if (o === "asked" && oName !== uiName) oStale = true;
  if (uiName === 0) { e0 = true; u0 = true; } else { e1 = true; u1 = true; newest = 1; }
  if (((uiName === 0 && unlisted === "old") || (uiName === 1 && unlisted === "new"))) {
    if (!(u0 && u1)) { if (uiName < newest) wrongRefusal = true; ui = "refused"; return; }
    if (uiRetried) { ui = "failed"; return; }
    uiRetried = true; uiName = live; u0 = false; u1 = false; return;
  }
  ui = "resolving"; uiName = live; uiRetried = false; u0 = false; u1 = false;
};
export const uiFinish = () => {
  if (ui !== "resolving") return;
  if (o === "asked" && oName !== uiName) oStale = true;
  if (uiName === 0) { e0 = true; u0 = true; } else { e1 = true; u1 = true; newest = 1; }
  if (u0 && u1) {
    if (uiRetried) { ui = "failed"; return; }
    uiRetried = true; uiName = live; u0 = false; u1 = false; return;
  }
  if (((uiName === 0 && unlisted === "old") || (uiName === 1 && unlisted === "new"))) { if (uiName < newest) wrongRefusal = true; ui = "refused"; return; }
  if (uiName < row) reverted = true;
  if (uiName < newest) outdatedRun = true;
  row = uiName; ui = "done";
};
export const uiFails = () => { if (ui !== "resolving") return; ui = "failed"; };
export const storedNameIsNotReverted = () => !reverted;
export const runIsNotOutdated = () => !outdatedRun;
export const listedRepositoryIsNotRefused = () => !wrongRefusal;
