// Returning to the activity tab while a poll is still in flight (dist/activity.js load).
// Check: npx --yes tla@0.0.24 specs/tla/activity-visible-refresh.tla.ts -noTE -continue
// Setting LOAD_ON_RETURN to false gives the behaviour before openci#533, and returnRefreshesActivity fails.
// Setting IGNORE_REPLACED to false lets a replaced load act on its late answer, and replacedLoadChangesNothing fails.
const LOAD_ON_RETURN: boolean = true;
const IGNORE_REPLACED: boolean = true;

let hidden = false;
let timer = false;
// The newest load, and an older one that a return replaced while it was in flight.
let newest = true;
let replaced = false;
let returnDropped = false;
let replacedChangedPage = false;

export const timerFires = () => {
  if (!timer) return;
  timer = false;
  newest = true;
};
export const tabHides = () => {
  if (hidden) return;
  hidden = true;
  timer = false;
};
export const tabReturns = () => {
  if (!hidden) return;
  hidden = false;
  if (newest) {
    if (!LOAD_ON_RETURN) { returnDropped = true; return; }
    replaced = true;
  }
  newest = true;
};
export const newestAnswers = () => {
  if (!newest) return;
  newest = false;
  if (!hidden) timer = true;
};
export const replacedAnswers = () => {
  if (!replaced) return;
  replaced = false;
  if (IGNORE_REPLACED) return;
  replacedChangedPage = true;
  if (!hidden) timer = true;
};

export const returnRefreshesActivity = () => !returnDropped;
export const replacedLoadChangesNothing = () => !replacedChangedPage;
// A visible tab has either a load in flight or the next one scheduled, never both.
export const visibleTabKeepsPolling = () => hidden || newest !== timer;
