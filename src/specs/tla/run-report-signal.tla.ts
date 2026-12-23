// Models the end of dispatch/public/openci/run.sh (#483): result ready -> cleanup_sandbox (traps active, REPORTED=0) -> trap '' INT TERM HUP -> report.mjs runs, its output held back -> the shell prints that line, or its own error when there is no whole line.
// Check: npx --yes tla@0.0.24 specs/tla/run-report-signal.tla.ts -noTE -continue
// Bounds: one signal is enough to end the shell. Left out: SIGKILL of the shell itself.
let step: "child" | "cleaning" | "cleaned" | "ignoring" | "reporting" | "exited" = "child";
let held: "none" | "part" | "whole" = "none";
let markers: 0 | 1 | 2 = 0;

export const childFinishes = () => { if (step === "child") step = "cleaning"; };
export const cleanupSandbox = () => { if (step === "cleaning") step = "cleaned"; };
export const ignoreSignals = () => { if (step === "cleaned") step = "ignoring"; };
export const startReport = () => { if (step === "ignoring") step = "reporting"; };
export const reportWritesPart = () => { if (step === "reporting" && held === "none") held = "part"; };
export const reportWritesRest = () => { if (step === "reporting" && held === "part") held = "whole"; };
// report.mjs ends at any point: by itself, killed, or because it could not start. The shell then prints one line, either way.
export const reportEnds = () => { if (step === "reporting") { step = "exited"; markers++; } };
export const signal = () => {
  // Ignored from the trap '' on, also in report.mjs.
  if (step === "ignoring" || step === "reporting" || step === "exited") return;
  step = "exited";
  markers++;
};
export const atMostOneMarker = () => markers <= 1;
export const finishedMeansOneMarker = () => step !== "exited" || markers === 1;
