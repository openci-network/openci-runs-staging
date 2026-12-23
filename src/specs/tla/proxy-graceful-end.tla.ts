// Upstream closed with bytes still owed to a client that may read, stall or leave (proxy/proxy.ts Session.close, checkIdle, onClientClosed).
// Check: npx --yes tla@0.0.24 specs/tla/proxy-graceful-end.tla.ts -noTE -continue
// Bounds: 3 response units, idle limit 2 ticks, token life 5 ticks, at most one client read per tick.
// Not modelled: the TLS close alert, the 5 s wait after full delivery, byte limits, half-closed clients.
let owed: 0 | 1 | 2 | 3 = 0; // received from upstream, not yet acknowledged by the client's kernel
let sent: 0 | 1 | 2 | 3 = 0;
let delivered: 0 | 1 | 2 | 3 = 0;
let phase: "tunnel" | "draining" | "closed" = "tunnel";
let idle: 0 | 1 | 2 = 0;
let life: 0 | 1 | 2 | 3 | 4 | 5 = 5;
let readThisTick = false;
let verdict: "none" | "ok" | "idle" | "expired" | "truncated" = "none";
let cutWhileReading = false;
let stalled: 0 | 1 | 2 | 3 = 0; // ticks since the client last took a byte or upstream last sent one

export const upstreamData = () => {
  if (phase !== "tunnel" || sent === 3) return;
  sent++;
  owed++;
  idle = 0;
  stalled = 0;
};
export const upstreamCloses = () => {
  if (phase !== "tunnel" || sent !== 3) return;
  phase = "draining"; // the idle count goes on: upstream closing is not client progress
};
export const clientReads = () => {
  if (phase === "closed" || owed === 0 || readThisTick) return;
  owed--;
  delivered++;
  readThisTick = true;
};
export const clientCloses = () => {
  if (phase !== "draining") return;
  phase = "closed";
  verdict = owed === 0 ? "ok" : "truncated";
};
// checkIdle(): expiry, then full delivery, then progress, then the idle limit.
export const tick = () => {
  if (phase === "closed") return;
  if (life > 0) life--;
  if (life === 0) {
    phase = "closed";
    verdict = "expired";
  } else if (phase === "draining" && owed === 0) {
    phase = "closed";
    verdict = "ok";
  } else if (readThisTick) {
    idle = 0;
    stalled = 0;
  } else {
    if (stalled < 3) stalled++;
    idle++;
    if (idle === 2) {
      phase = "closed";
      verdict = "idle";
    }
  }
  if (phase === "closed" && verdict === "idle" && readThisTick) cutWhileReading = true;
  readThisTick = false;
};

export const bytesConserved = () => delivered + owed === sent;
export const okMeansDelivered = () => verdict !== "ok" || delivered === sent;
export const readingClientNotIdleCut = () => !cutWhileReading;
export const closedByTokenExpiry = () => life > 0 || phase === "closed";
export const stalledClientClosesInOneIdlePeriod = () => stalled < 2 || phase === "closed";
export const closedHasVerdict = () => (phase === "closed") === (verdict !== "none");
