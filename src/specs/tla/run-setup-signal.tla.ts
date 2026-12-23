// Models one setup command of dispatch/public/openci/run.sh and sandbox.sh (#531): bubblewrap install, sandbox probes, Docker commands.
// Each goes through run_child: fork -> pid recorded -> wait. on_signal stops a recorded child; before that it only leaves PENDING_SIGNAL.
// Check: npx --yes tla@0.0.24 specs/tla/run-setup-signal.tla.ts -noTE -continue
// Bounds: one command, one signal; the command may hang forever. "deferred" is bash holding a trap back until a foreground command ends.
// Left out: SIGKILL of the shell, and a child that ignores TERM (stop_active_child kills it after 5 s).

// false gives the behavior before #531: the command runs in the foreground, and its image is known only once it has ended.
const IN_RUN_CHILD = true;

let step: "idle" | "forking" | "waiting" | "finished" | "exited" = "idle";
let childAlive = false;
let imageLeft = false;
let imageKnown = false;
let signalled = false;
let pending = false;
let deferred = false;
let markers: 0 | 1 | 2 = 0;

const exitShell = () => {
  childAlive = false;
  if (imageKnown) imageLeft = false;
  step = "exited";
  markers++;
};
export const forkChild = () => { if (step === "idle") { imageKnown = IN_RUN_CHILD; step = "forking"; childAlive = true; } };
export const recordPid = () => {
  if (step !== "forking") return;
  if (pending) exitShell();
  else step = "waiting";
};
export const importCreatesImage = () => { if (childAlive) imageLeft = true; };
export const childEnds = () => {
  if (step !== "waiting" || !childAlive) return;
  childAlive = false;
  if (deferred) exitShell();
  else { imageKnown = true; step = "finished"; }
};
export const signal = () => {
  if (signalled || step === "exited") return;
  signalled = true;
  if (!IN_RUN_CHILD && (step === "forking" || step === "waiting")) deferred = true;
  else if (step === "forking") pending = true;
  else exitShell();
};
export const signalNeverWaitsForTheChild = () => !deferred;
export const exitedLeavesNoChild = () => step !== "exited" || !childAlive;
export const exitedLeavesNoImage = () => step !== "exited" || !imageLeft;
export const exitedMeansOneMarker = () => markers === (step === "exited" ? 1 : 0);
