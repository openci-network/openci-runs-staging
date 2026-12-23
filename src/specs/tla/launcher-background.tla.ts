// Models marked_install of TOOL_LAUNCHER in runner/src/install-scripts.ts (#599): two launchers install one after the other, and the first
// installation leaves a program running that holds what it inherited. Per launcher: take the lock -> install -> release -> end line -> reader
// stops -> tool starts.
// Check: npx --yes tla@0.0.24 specs/tla/launcher-background.tla.ts -noTE -continue
// Bounds: two launchers, one program left running, which may never end; one line of output per installation and one late line of that program.
// Left out: a killed launcher, an installer that calls another launcher, and the order between lines that different programs write at once.

// false gives the behavior before #599: the reader waits for the end of the pipe, and the program left running inherits the lock.
const END_LINE = true;
const LOCK_KEPT_BACK = true;

type Id = 0 | 1;
type Step = "waiting" | "installing" | "installed" | "ended" | "started";
let step: Step[] = ["waiting", "waiting"];
let lockHeldBy: Id | null = null;
let backgroundAlive = false;
let backgroundHasLock = false;
let backgroundBroken = false;
let lineUnread = [false, false];
let drained = false;

const lockFree = () => lockHeldBy === null && !(backgroundHasLock && backgroundAlive);
const readerMayStop = (id: Id) => !lineUnread[id] && (END_LINE || !(id === 0 && backgroundAlive));

export const takeLock = (id: Id) => { if (step[id] === "waiting" && lockFree()) { lockHeldBy = id; step[id] = "installing"; } };
export const install = (id: Id) => {
  if (step[id] !== "installing") return;
  lineUnread[id] = true;
  if (id === 0) { backgroundAlive = true; backgroundHasLock = !LOCK_KEPT_BACK; }
  lockHeldBy = null;
  step[id] = "installed";
};
export const readLine = (id: Id) => { if (lineUnread[id]) lineUnread[id] = false; };
export const readerStops = (id: Id) => {
  if (step[id] !== "installed" || !readerMayStop(id)) return;
  step[id] = "ended";
  if (id === 0) drained = END_LINE;
};
export const toolStarts = (id: Id) => { if (step[id] === "ended") step[id] = "started"; };
export const backgroundPrints = () => { if (backgroundAlive && step[0] !== "installed" && !drained) backgroundBroken = true; };
export const backgroundEnds = () => { if (backgroundAlive) backgroundAlive = false; };

export const oneInstallationAtATime = () => !(step[0] === "installing" && step[1] === "installing");
export const installOutputComesBeforeTheTool = () => !(step[0] === "started" && lineUnread[0]) && !(step[1] === "started" && lineUnread[1]);
export const toolNeverWaitsForTheBackground = () => !(step[0] === "installed" && !lineUnread[0] && !readerMayStop(0));
export const nextInstallNeverWaitsForTheBackground = () => !(step[1] === "waiting" && lockHeldBy === null && !lockFree());
export const lateOutputDoesNotEndTheBackground = () => !backgroundBroken;
