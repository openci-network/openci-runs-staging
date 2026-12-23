// PR close, reopen and name checks of a renamed repository (server/app.ts handlePullRequest, askNamed, kickNames; server/store.ts hearName, adoptName, requestNameCheck).
// Check: npx --yes tla@0.0.24 specs/tla/repo-name-close.tla.ts -noTE
// Both names are allowed. Not modelled: retry backoff, revocation, a second rename (repo-name-delivery.tla.ts).
type Name = "A" | "B";
let ghName: Name = "A";
let rowName: Name = "A";
let lastName: Name = "A"; // last name heard in a GitHub answer
let prOpen = true;
let run: "none" | "queued" = "queued";
let gateClosed = false;
let gen = 1;
let closes = 0;
let closeEvt: "none" | Name = "none";
let reopenEvt = false;
let closeAnswered = false;
let adoptedB = false;
let heardB = false; // a delivered event carried the new name
let pendingCheck = false; // pending_name_checks row
let ask: "idle" | "asked" | "read" = "idle"; // UI run, API run or the background name check
let askName: Name = "A";
let askStale = false; // another answer came after nameMark()
let askCovers = false; // asked after the pending request
let askRetried = false;
let flight: "none" | "asked" | "read" = "none"; // reopened delivery after reopenPrGate
let flightGen = 0;
let flightName: Name = "A";
let flightStale = false;
let flightCovers = false;
let flightRetried = false;

export const renameOnGitHub = () => { if (ghName === "A") ghName = "B"; };
export const askStart = () => {
  if (ask !== "idle") return;
  ask = "asked"; askStale = false; askCovers = true; askRetried = false;
};
export const askRead = () => { if (ask !== "asked") return; askName = ghName; ask = "read"; };
export const askFails = () => { if (ask === "idle") return; ask = "idle"; };
export const askAdopt = () => {
  if (ask !== "read") return;
  const askUnordered = askStale && lastName !== askName;
  lastName = askName;
  if (flight !== "none") flightStale = true;
  if (askUnordered) {
    if (askRetried) { ask = "idle"; return; }
    ask = "asked"; askStale = false; askCovers = true; askRetried = true; return;
  }
  rowName = askName; ask = "idle";
  if (askCovers) pendingCheck = false;
  if (askName === "B") adoptedB = true;
};
export const closePr = () => {
  if (!prOpen || closes >= 2 || closeEvt !== "none" || reopenEvt) return;
  prOpen = false; closes += 1; closeEvt = ghName; closeAnswered = false;
};
export const deliverClose = () => {
  if (closeEvt === "none") return;
  if (closeEvt === "B") heardB = true;
  if (closeEvt !== rowName) { pendingCheck = true; askCovers = false; flightCovers = false; }
  closeEvt = "none"; closeAnswered = true;
  gateClosed = true; gen += 1; run = "none";
};
export const reopenPr = () => {
  if (prOpen || closeEvt !== "none") return;
  prOpen = true; closeAnswered = false; reopenEvt = true;
};
export const deliverReopen = () => {
  if (!reopenEvt || flight !== "none" || !prOpen) return;
  reopenEvt = false;
  if (gateClosed) { gateClosed = false; gen += 1; }
  flightGen = gen; flight = "asked"; flightStale = false; flightCovers = true; flightRetried = false;
};
export const flightRead = () => { if (flight !== "asked") return; flightName = ghName; flight = "read"; };
export const flightFinish = () => {
  if (flight !== "read") return;
  const flightUnordered = flightStale && lastName !== flightName;
  lastName = flightName;
  if (ask !== "idle") askStale = true;
  if (flightUnordered) {
    if (flightRetried) { flight = "none"; flightGen = 0; reopenEvt = true; return; } // 502, redelivered
    flight = "asked"; flightStale = false; flightCovers = true; flightRetried = true; return;
  }
  rowName = flightName; flight = "none";
  if (flightCovers) pendingCheck = false;
  if (flightName === "B") adoptedB = true;
  if (!gateClosed && gen === flightGen) run = "queued";
  flightGen = 0;
};
export const answeredCloseLeavesNoRun = () => !(closeAnswered && !prOpen && run === "queued");
export const adoptedNameIsNotReverted = () => !(adoptedB && rowName === "A");
export const heardRenameIsStoredOrPending = () => !heardB || rowName === "B" || pendingCheck;
