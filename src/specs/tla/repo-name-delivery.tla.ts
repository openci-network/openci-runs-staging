// One PR delivery against other GitHub name answers (server/app.ts askNamed, handlePullRequest; server/github.ts json; server/store.ts hearName, adoptName, enqueue).
// Check: npx --yes tla@0.0.24 specs/tla/repo-name-delivery.tla.ts -noTE
// Names are versions: 0 = original, 1 and 2 = after each rename. In allowlist mode one of them may be unlisted.
// a and b are any other questions (listing, resolve or name check). Every name is heard when it is read, used or not,
// also while its request goes on (a) and when it comes with the lookup or the response of the pull request state.
// Not modelled: PR close (repo-name-close.tla.ts), pause, quota.
type Name = 0 | 1 | 2;
let unlisted: "none" | "first" | "second";
let live: Name = 0;
let row: Name = 0;
let newest: Name = 0; // newest name in any answer so far
let a: "idle" | "asked" | "working" = "idle"; // working = name read, commit request still open
let aName: Name = 0;
let aStale = false; // another name was heard since it was asked
let b: "idle" | "asked" = "idle";
let bName: Name = 0;
let bStale = false;
let phase: "idle" | "asked" | "working" | "looking" | "reading" | "done" = "idle"; // looking, reading = lookup and response of the pull request state, after the name was adopted
let name: Name = 0;
let pullName: Name = 0;
let h0 = false; // names heard since the delivery's nameMark
let h1 = false;
let h2 = false;
let retried = false;
let rechecked = false;
let outcome: "none" | "queued" | "refused" = "none";
let outdated = false; // queued under a name older than an answer already heard
let reverted = false;

export const renameOnGitHub = () => {
  if (live === 0) live = 1;
  else if (live === 1) live = 2;
};
export const askA = () => { if (a !== "idle") return; a = "asked"; aName = live; aStale = false; };
export const nameReadA = () => {
  if (a !== "asked") return;
  a = "working";
  if (b === "asked" && bName !== aName) bStale = true;
  if (aName === 0) h0 = true; else if (aName === 1) h1 = true; else h2 = true;
  if (aName > newest) newest = aName;
};
export const finishA = () => {
  if (a !== "working") return;
  a = "idle";
  if (aStale || ((aName === 1 && unlisted === "first") || (aName === 2 && unlisted === "second"))) return;
  if (aName < row) reverted = true;
  row = aName;
};
export const askB = () => { if (b !== "idle") return; b = "asked"; bName = live; bStale = false; };
export const answerB = () => {
  if (b !== "asked") return;
  b = "idle";
  if (a !== "idle" && aName !== bName) aStale = true;
  if (bName === 0) h0 = true; else if (bName === 1) h1 = true; else h2 = true;
  if (bName > newest) newest = bName;
  if (bStale || ((bName === 1 && unlisted === "first") || (bName === 2 && unlisted === "second"))) return;
  if (bName < row) reverted = true;
  row = bName;
};
export const deliver = () => {
  if (phase !== "idle") return;
  phase = "asked"; name = live; retried = false; rechecked = false; h0 = false; h1 = false; h2 = false;
};
export const nameReadDelivery = () => {
  if (phase !== "asked") return;
  phase = "working";
  if (a !== "idle" && aName !== name) aStale = true;
  if (b === "asked" && bName !== name) bStale = true;
  if (name === 0) h0 = true; else if (name === 1) h1 = true; else h2 = true;
  if (name > newest) newest = name;
};
export const finishDelivery = () => {
  if (phase !== "working") return;
  if (((h0 && name !== 0) || (h1 && name !== 1) || (h2 && name !== 2))) {
    if (retried) { phase = "idle"; return; } // 502, redelivery accepted
    retried = true; phase = "asked"; name = live; h0 = false; h1 = false; h2 = false; return;
  }
  if (((name === 1 && unlisted === "first") || (name === 2 && unlisted === "second"))) { phase = "done"; outcome = "refused"; return; }
  if (name < row) reverted = true;
  row = name; h0 = false; h1 = false; h2 = false;
  if (rechecked) { if (row < newest) outdated = true; phase = "done"; outcome = "queued"; return; }
  phase = "looking"; pullName = live;
};
export const pullLookedUp = () => {
  if (phase !== "looking") return;
  if (a !== "idle" && aName !== pullName) aStale = true;
  if (b === "asked" && bName !== pullName) bStale = true;
  if (pullName === 0) h0 = true; else if (pullName === 1) h1 = true; else h2 = true;
  if (pullName > newest) newest = pullName;
  phase = "reading"; pullName = live;
};
export const enqueue = () => {
  if (phase !== "reading") return;
  if (a !== "idle" && aName !== pullName) aStale = true;
  if (b === "asked" && bName !== pullName) bStale = true;
  if (pullName === 0) h0 = true; else if (pullName === 1) h1 = true; else h2 = true;
  if (pullName > newest) newest = pullName;
  if (((h0 && row !== 0) || (h1 && row !== 1) || (h2 && row !== 2))) {
    rechecked = true; retried = false; phase = "asked"; name = live; h0 = false; h1 = false; h2 = false; return;
  }
  if (row < newest) outdated = true;
  phase = "done"; outcome = "queued";
};
export const answeredOpenPrHasRun = () => phase !== "done" || outcome === "queued" || unlisted !== "none";
export const queuedNameIsNotOutdated = () => !outdated;
export const storedNameIsNotReverted = () => !reverted;
export const unlistedNameIsNeverStored = () => !((row === 1 && unlisted === "first") || (row === 2 && unlisted === "second"));
