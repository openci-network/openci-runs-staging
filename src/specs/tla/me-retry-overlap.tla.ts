// Overlapping /api/me retries (dist/app.js start and retryMe) against the signed-in view the first answer opened.
// Check: npx --yes tla@0.0.24 specs/tla/me-retry-overlap.tla.ts -noTE -continue
// Setting DRAW_SIGNED_IN_ONCE to false gives the behaviour before openci#532, and lateRetryKeepsOpenView fails.
// Not modelled: a failed request, which leaves the retry view or the signed-in state as it is.
const DRAW_SIGNED_IN_ONCE: boolean = true;

type Answer = "signedIn" | "signedOut";

let next = 1;
let pending: number[] = [];
let resolved = 0;
let me: "unknown" | Answer = "unknown";
let drawn: "unknown" | Answer = "unknown";
let openViewRebuilt = false;

// The 5 s timer, the retry button and a tab return all ask again until someone is signed in.
export const retry = () => {
  if (next > 3 || drawn === "signedIn") return;
  pending = [...pending, next];
  next += 1;
};
export const answers = (n: 1 | 2 | 3, answer: Answer) => {
  if (!pending.includes(n)) return;
  pending = pending.filter((p) => p !== n);
  // loadMe drops an answer older than the newest one already applied (openci#360).
  if (n > resolved) { resolved = n; me = answer; }
  if (DRAW_SIGNED_IN_ONCE && drawn === "signedIn" && me === "signedIn") return;
  if (drawn === "signedIn" && me === "signedIn") openViewRebuilt = true;
  drawn = me;
};

export const lateRetryKeepsOpenView = () => !openViewRebuilt;
export const viewMatchesSession = () => drawn === me;
