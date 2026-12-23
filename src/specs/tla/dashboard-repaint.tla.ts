// Dashboard poll repaints against keyboard focus and scroll (dist/app.js paintKeepingFocus, paintRuns, paintOrgs and the /api/repos retry in fetchAll).
// Check: npx --yes tla@0.0.24 specs/tla/dashboard-repaint.tla.ts -noTE -continue
// Setting either constant to false gives the behaviour before openci#487 or openci#490, and the matching rule fails.
// Not modelled: a focused control that is gone after the repaint.
const PREVENT_SCROLL: boolean = true;
const RESTORE_ORG_FOCUS: boolean = true;

let focus: "body" | "runLink" | "orgToggle" = "body";
let focusInView = true;
let reposErr = false;
let paintedErr = false;
let wantRepos = false;
let pollMovedScroll = false;
let pollDroppedOrgFocus = false;

export const focusOn = (target: "runLink" | "orgToggle") => {
  focus = target;
  focusInView = true;
  pollMovedScroll = false;
  pollDroppedOrgFocus = false;
};
export const scrollAway = () => { if (focus !== "body") { focusInView = false; pollMovedScroll = false; } };
export const tabReturns = () => { wantRepos = true; };
export const poll = (reposOk: boolean) => {
  if (wantRepos || reposErr) reposErr = !reposOk;
  wantRepos = false;
  // The run list is rebuilt on every poll, the organization cards only when the list or its error changed.
  const orgsRebuilt = reposErr !== paintedErr;
  paintedErr = reposErr;
  if (orgsRebuilt && focus === "orgToggle" && !RESTORE_ORG_FOCUS) { focus = "body"; pollDroppedOrgFocus = true; }
  const refocused = focus === "runLink" || (orgsRebuilt && focus === "orgToggle");
  if (refocused && !focusInView && !PREVENT_SCROLL) { focusInView = true; pollMovedScroll = true; }
};

export const pollLeavesScrollAlone = () => !pollMovedScroll;
export const pollKeepsOrgFocus = () => !pollDroppedOrgFocus;
