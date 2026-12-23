// Signing in again in one browser, also with overlapping sign-ins and lost or late responses
// (server/app.ts authStart, authCallback, logout, deleteAccount; server/sessions.ts endBrowser).
// Check: npx --yes tla@0.0.24 specs/tla/session-relogin.tla.ts -noTE
// Requests carry the cookies the browser holds when it sends them; a response may arrive later or never.
// Browser ids and sessions each have their own cookie name, so a response only sets its own and clears the ones its request carried.
// Every login gets its own GitHub token; shared tokens are in session-expiry-revoke.tla.ts.
// Not modelled: expiry, GitHub outages. Account deletion ends and answers like logout.
type Login = 0 | 1 | 2 | 3;
let oauth: Login = 0; // the sign-in whose state cookie the browser holds
let logoutWaits = false; // logout ended the sessions and waits for GitHub before it answers
let leaked = false; // logout left a live session of this browser, or one from a callback sent before it
let start1: "no" | "sentWithoutId" | "sentWithId" | "arrived" = "no";
let id1 = false; // the browser holds the id created by start 1
let sid1 = false; // the browser holds the cookie of session 1
let out1 = false; // logout carried the cookie of session 1
let flight1: "no" | "sent" | "replaced" | "committed" | "arrived" | "done" = "no";
let before1 = false; // callback 1 was in flight when logout ran
let c11 = false; let c12 = false; let c13 = false; // ids carried by callback 1
let s12 = false; let s13 = false; // session cookies carried by callback 1
let own1: Login = 0; // id stored with session 1
let live1 = false;
let start2: "no" | "sentWithoutId" | "sentWithId" | "arrived" = "no";
let id2 = false; // the browser holds the id created by start 2
let sid2 = false; // the browser holds the cookie of session 2
let out2 = false; // logout carried the cookie of session 2
let flight2: "no" | "sent" | "replaced" | "committed" | "arrived" | "done" = "no";
let before2 = false; // callback 2 was in flight when logout ran
let c21 = false; let c22 = false; let c23 = false; // ids carried by callback 2
let s21 = false; let s23 = false; // session cookies carried by callback 2
let own2: Login = 0; // id stored with session 2
let live2 = false;
let start3: "no" | "sentWithoutId" | "sentWithId" | "arrived" = "no";
let id3 = false; // the browser holds the id created by start 3
let sid3 = false; // the browser holds the cookie of session 3
let out3 = false; // logout carried the cookie of session 3
let flight3: "no" | "sent" | "replaced" | "committed" | "arrived" | "done" = "no";
let before3 = false; // callback 3 was in flight when logout ran
let c31 = false; let c32 = false; let c33 = false; // ids carried by callback 3
let s31 = false; let s32 = false; // session cookies carried by callback 3
let own3: Login = 0; // id stored with session 3
let live3 = false;

export const sendStart1 = () => {
  if (start1 !== "no") return;
  start1 = id1 || id2 || id3 ? "sentWithId" : "sentWithoutId";
  if (flight2 === "sent" && ((id1 && c21) || (id2 && c22) || (id3 && c23))) flight2 = "replaced";
  if (flight3 === "sent" && ((id1 && c31) || (id2 && c32) || (id3 && c33))) flight3 = "replaced";
};
export const startArrives1 = () => {
  if (start1 !== "sentWithId" && start1 !== "sentWithoutId") return;
  if (start1 === "sentWithoutId") { id1 = true; }
  start1 = "arrived"; oauth = 1;
};
export const sendCallback1 = () => {
  if (oauth !== 1 || flight1 !== "no") return;
  flight1 = "sent";
  c11 = id1; c12 = id2; c13 = id3;
  s12 = sid2; s13 = sid3;
  if (flight2 === "sent" && ((id1 && c21) || (id2 && c22) || (id3 && c23))) flight2 = "replaced";
  if (flight3 === "sent" && ((id1 && c31) || (id2 && c32) || (id3 && c33))) flight3 = "replaced";
};
export const finishCallback1 = () => {
  if (flight1 === "replaced") { flight1 = "done"; return; } // token discarded, no session
  if (flight1 !== "sent") return;
  flight1 = "committed";
  if (before1) leaked = true;
  if (s12 || ((own2 === 1 && c11) || (own2 === 2 && c12) || (own2 === 3 && c13))) live2 = false;
  if (s13 || ((own3 === 1 && c11) || (own3 === 2 && c12) || (own3 === 3 && c13))) live3 = false;
  live1 = true;
  own1 = c11 ? 1 : c12 ? 2 : c13 ? 3 : 0;
};
export const responseArrives1 = () => {
  if (flight1 !== "committed") return;
  flight1 = "arrived"; sid1 = true;
  if (s12) sid2 = false;
  if (s13) sid3 = false;
};
export const responseLost1 = () => { if (flight1 !== "committed") return; flight1 = "done"; };
export const sendStart2 = () => {
  if (start2 !== "no" || start1 === "no") return;
  start2 = id1 || id2 || id3 ? "sentWithId" : "sentWithoutId";
  if (flight1 === "sent" && ((id1 && c11) || (id2 && c12) || (id3 && c13))) flight1 = "replaced";
  if (flight3 === "sent" && ((id1 && c31) || (id2 && c32) || (id3 && c33))) flight3 = "replaced";
};
export const startArrives2 = () => {
  if (start2 !== "sentWithId" && start2 !== "sentWithoutId") return;
  if (start2 === "sentWithoutId") { id2 = true; }
  start2 = "arrived"; oauth = 2;
};
export const sendCallback2 = () => {
  if (oauth !== 2 || flight2 !== "no") return;
  flight2 = "sent";
  c21 = id1; c22 = id2; c23 = id3;
  s21 = sid1; s23 = sid3;
  if (flight1 === "sent" && ((id1 && c11) || (id2 && c12) || (id3 && c13))) flight1 = "replaced";
  if (flight3 === "sent" && ((id1 && c31) || (id2 && c32) || (id3 && c33))) flight3 = "replaced";
};
export const finishCallback2 = () => {
  if (flight2 === "replaced") { flight2 = "done"; return; } // token discarded, no session
  if (flight2 !== "sent") return;
  flight2 = "committed";
  if (before2) leaked = true;
  if (s21 || ((own1 === 1 && c21) || (own1 === 2 && c22) || (own1 === 3 && c23))) live1 = false;
  if (s23 || ((own3 === 1 && c21) || (own3 === 2 && c22) || (own3 === 3 && c23))) live3 = false;
  live2 = true;
  own2 = c21 ? 1 : c22 ? 2 : c23 ? 3 : 0;
};
export const responseArrives2 = () => {
  if (flight2 !== "committed") return;
  flight2 = "arrived"; sid2 = true;
  if (s21) sid1 = false;
  if (s23) sid3 = false;
};
export const responseLost2 = () => { if (flight2 !== "committed") return; flight2 = "done"; };
export const sendStart3 = () => {
  if (start3 !== "no" || start2 === "no") return;
  start3 = id1 || id2 || id3 ? "sentWithId" : "sentWithoutId";
  if (flight1 === "sent" && ((id1 && c11) || (id2 && c12) || (id3 && c13))) flight1 = "replaced";
  if (flight2 === "sent" && ((id1 && c21) || (id2 && c22) || (id3 && c23))) flight2 = "replaced";
};
export const startArrives3 = () => {
  if (start3 !== "sentWithId" && start3 !== "sentWithoutId") return;
  if (start3 === "sentWithoutId") { id3 = true; }
  start3 = "arrived"; oauth = 3;
};
export const sendCallback3 = () => {
  if (oauth !== 3 || flight3 !== "no") return;
  flight3 = "sent";
  c31 = id1; c32 = id2; c33 = id3;
  s31 = sid1; s32 = sid2;
  if (flight1 === "sent" && ((id1 && c11) || (id2 && c12) || (id3 && c13))) flight1 = "replaced";
  if (flight2 === "sent" && ((id1 && c21) || (id2 && c22) || (id3 && c23))) flight2 = "replaced";
};
export const finishCallback3 = () => {
  if (flight3 === "replaced") { flight3 = "done"; return; } // token discarded, no session
  if (flight3 !== "sent") return;
  flight3 = "committed";
  if (before3) leaked = true;
  if (s31 || ((own1 === 1 && c31) || (own1 === 2 && c32) || (own1 === 3 && c33))) live1 = false;
  if (s32 || ((own2 === 1 && c31) || (own2 === 2 && c32) || (own2 === 3 && c33))) live2 = false;
  live3 = true;
  own3 = c31 ? 1 : c32 ? 2 : c33 ? 3 : 0;
};
export const responseArrives3 = () => {
  if (flight3 !== "committed") return;
  flight3 = "arrived"; sid3 = true;
  if (s31) sid1 = false;
  if (s32) sid2 = false;
};
export const responseLost3 = () => { if (flight3 !== "committed") return; flight3 = "done"; };
export const logout = () => {
  if (logoutWaits || !(sid1 || sid2 || sid3)) return;
  logoutWaits = true;
  out1 = sid1;
  out2 = sid2;
  out3 = sid3;
  if (sid1 || ((own1 === 1 && id1) || (own1 === 2 && id2) || (own1 === 3 && id3))) live1 = false;
  if (sid2 || ((own2 === 1 && id1) || (own2 === 2 && id2) || (own2 === 3 && id3))) live2 = false;
  if (sid3 || ((own3 === 1 && id1) || (own3 === 2 && id2) || (own3 === 3 && id3))) live3 = false;
  if (flight1 === "sent") { before1 = true; flight1 = "replaced"; }
  if (flight2 === "sent") { before2 = true; flight2 = "replaced"; }
  if (flight3 === "sent") { before3 = true; flight3 = "replaced"; }
  if (live1 || live2 || live3) leaked = true;
};
export const logoutAnswers = () => {
  if (!logoutWaits) return;
  logoutWaits = false;
  if (out1) sid1 = false;
  if (out2) sid2 = false;
  if (out3) sid3 = false;
};
export const browserHasOneSession = () => !(live1 && live2) && !(live1 && live3) && !(live2 && live3);
export const logoutLeavesNoSession = () => !leaked;
export const deliveredSessionKeepsItsCookie = () => !(live1 && flight1 === "arrived" && !sid1) && !(live2 && flight2 === "arrived" && !sid2) && !(live3 && flight3 === "arrived" && !sid3);
