// The idle timer of an open tunnel versus a client that is still draining (proxy/proxy.ts Session.checkIdle, closeIdle).
// A byte is acknowledged by the client's kernel first and read by its program later; an abort drops acknowledged bytes not yet read.
// Check: npx --yes tla@0.0.24 specs/tla/proxy-idle-drain.tla.ts -noTE -continue
// Bounds: 3 units, room for 2 in the client's kernel, idle limit 2 ticks, token life 6 ticks.
// Not modelled: the client-to-upstream direction (same rule), byte limits, upstream close (see proxy-graceful-end).
// Accepted limit, also not modelled: a full receive buffer acknowledges in blocks, so a client reading at about 3-5 KB/s or less
// can go a whole idle period without an acknowledgement and is then cut (see proxy/README.md).
let queued: 0 | 1 | 2 | 3 = 0;
let inKernel: 0 | 1 | 2 = 0;
let read: 0 | 1 | 2 | 3 = 0;
let idle: 0 | 1 | 2 = 0;
let life: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 6;
let progressed = false; // acknowledged bytes grew since the last poll
let phase: "tunnel" | "idle-ended" | "idle-aborted" | "expired" = "tunnel";
let cutWhileDraining = false;
let lostAcknowledged = false;

export const upstreamBurst = () => {
  if (phase !== "tunnel" || queued !== 0 || inKernel !== 0 || read !== 0) return;
  queued = 3;
  idle = 0;
};
export const kernelAcks = () => {
  if (phase !== "tunnel" || queued === 0 || inKernel === 2) return;
  queued--;
  inKernel++;
  progressed = true;
};
export const clientReads = () => {
  if (inKernel === 0 || phase === "idle-aborted" || phase === "expired") return;
  inKernel--;
  read++;
};
export const tick = () => {
  if (phase !== "tunnel") return;
  life--;
  if (life === 0) {
    phase = "expired";
  } else if (progressed) {
    idle = 0;
  } else {
    idle++;
    if (idle === 2) {
      phase = queued === 0 ? "idle-ended" : "idle-aborted";
      cutWhileDraining = progressed;
      lostAcknowledged = phase === "idle-aborted" && queued === 0 && inKernel > 0;
    }
  }
  progressed = false;
};

export const idleNeverCutsActiveDrain = () => !cutWhileDraining;
export const idleKeepsAcknowledgedBytes = () => !lostAcknowledged;
export const idleLimitCloses = () => idle < 2 || phase !== "tunnel";
export const closedByTokenExpiry = () => life > 0 || phase !== "tunnel";
