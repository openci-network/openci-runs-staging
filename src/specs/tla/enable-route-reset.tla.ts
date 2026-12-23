// A POST /api/repos answer that arrives after the user left the dashboard (dist/app.js enableRepo).
// Check: npx --yes tla@0.0.24 specs/tla/enable-route-reset.tla.ts -noTE -continue
// Setting RENDER_ONLY_ON_DASH to false gives the behaviour before openci#532, and staleEnableDoesNotResetRunView fails.
const RENDER_ONLY_ON_DASH: boolean = true;

let route: "dash" | "run" = "dash";
let enablePending = false;
let enabled = false;
let dashShowsEnabled = false;
let runBuilt = false;
let runReset = false;

export const clickEnable = () => {
  if (route !== "dash" || enablePending || enabled) return;
  enablePending = true;
};
export const navigateToRun = () => {
  if (route === "run") return;
  route = "run";
  runBuilt = false;
};
export const buildRunView = () => { if (route === "run") runBuilt = true; };
export const navigateToDash = () => {
  if (route === "dash") return;
  route = "dash";
  dashShowsEnabled = enabled;
};
export const enableResponds = () => {
  if (!enablePending) return;
  enablePending = false;
  enabled = true;
  if (RENDER_ONLY_ON_DASH && route !== "dash") return;
  if (route === "dash") dashShowsEnabled = true;
  else if (runBuilt) { runBuilt = false; runReset = true; }
};

export const staleEnableDoesNotResetRunView = () => !runReset;
// Leaving and coming back before the answer must still show the repository as enabled.
export const dashboardShowsEnabledRepo = () => route !== "dash" || dashShowsEnabled === enabled;
