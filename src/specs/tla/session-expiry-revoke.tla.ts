// One GitHub token shared by an old session and a later login (server/sessions.ts release and sweep, server/app.ts authCallback, logout, deleteAccount and kickRevokes).
// Check: npx --yes tla@0.0.24 specs/tla/session-expiry-revoke.tla.ts -noTE -continue
// Not modelled: the 7-day drop of a pending token.
let oldSession: "none" | "live" | "expired" | "gone" = "none";
let newSession: "none" | "live" | "gone" = "none";
let token: "valid" | "revoked" = "valid";
let pending: "no" | "yes" = "no";
let revoke: "idle" | "inFlight" = "idle";
let login: "idle" | "inFlight" = "idle";
let revokeSeenByLogin: "no" | "yes" = "no";

export const loginOld = () => { if (oldSession !== "none") return; oldSession = "live"; };
export const expireOld = () => { if (oldSession !== "live") return; oldSession = "expired"; };
export const sweepOld = () => {
  if (oldSession !== "expired") return;
  oldSession = "gone";
  if (newSession !== "live") pending = "yes";
};

// Logout or account deletion. The session row and the pending token change in one transaction.
export const endOld = () => {
  if (oldSession !== "live") return;
  oldSession = "gone";
  if (newSession !== "live") pending = "yes";
};

export const startLogin = () => {
  if (oldSession === "none" || newSession !== "none" || login !== "idle" || token !== "valid") return;
  login = "inFlight";
  revokeSeenByLogin = revoke === "inFlight" ? "yes" : "no";
};
export const finishLogin = () => {
  if (login !== "inFlight") return;
  login = "idle";
  if (revokeSeenByLogin === "no") {
    newSession = "live";
    pending = "no";
  }
};
// The browser of the old session signs in again: the new session replaces the old one (#512).
export const finishLoginAgain = () => {
  if (login !== "inFlight" || oldSession !== "live" || revokeSeenByLogin === "yes") return;
  login = "idle";
  newSession = "live";
  oldSession = "gone";
  pending = "no";
};
// The login is refused (bad email, GitHub error or too many sessions) and its token is released.
export const refuseLogin = () => {
  if (login !== "inFlight") return;
  login = "idle";
  if (revokeSeenByLogin === "no" && oldSession !== "live") pending = "yes";
};
// Expiry with its sweep, logout, or account deletion.
export const endNew = () => {
  if (newSession !== "live") return;
  newSession = "gone";
  if (oldSession !== "live") pending = "yes";
};

export const startRevoke = () => {
  if (pending !== "yes" || revoke !== "idle") return;
  revoke = "inFlight";
  if (login === "inFlight") revokeSeenByLogin = "yes";
};
export const revokeSucceeds = () => {
  if (revoke !== "inFlight") return;
  revoke = "idle";
  token = "revoked";
  pending = "no";
};
export const revokeFails = () => { if (revoke !== "inFlight") return; revoke = "idle"; };

export const liveSessionKeepsItsToken = () => (oldSession !== "live" && newSession !== "live") || token === "valid";
export const tokenIsNeverLost = () =>
  token === "revoked" || pending === "yes" || newSession === "live" || oldSession !== "gone";
