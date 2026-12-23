// Public visibility refresh with newer invisible runs, several runs of one commit, unanswered checks and slow refreshes
// (server/fish-pump.ts refresh, server/fish-ledger.ts recent and retries).
// Check: npx --yes tla@0.0.24 specs/tla/visibility-refresh.tla.ts -noTE
// Time is in 30 s ticks and a passed check lasts 3. Rows, newest first: 0 public, 1 and 2 invisible, 3 public until
// its repository turns private, 4 an older run of row 0's commit. Bounds: 2 renewal slots instead of 30, and 1 retry of
// a refused row, always the newest. Not modelled: the walk through hidden rows.
type Until = -2 | -1 | 0 | 1 | 2 | 3; // ticks left; 0 is expired, -1 got no answer, -2 is refused
type Index = 0 | 1 | 2 | 3 | 4;
type Pick = { row: Index; due: boolean };
const SLOTS = 2;
let until: Until[] = [3, 3, 3, 3, 3];
let isPrivate = false;
let queue: Pick[] = []; // rows the running refresh still has to check
let used = 0;
let pending = false; // the 30 s timer fired and the refresh has not started
let excused = false; // the last refresh was slow or a check got no answer
let goneWhilePrivate = false;

const less = (n: Until): Until => (n === 3 ? 2 : n === 2 ? 1 : n === 1 ? 0 : n);
const sameCommit = (a: Index, b: Index) => a === b || (a === 0 && b === 4) || (a === 4 && b === 0);

export const turnPrivate = () => {
  if (isPrivate) return;
  isPrivate = true;
  if (until[3] <= 0) goneWhilePrivate = true;
};
export const tick = () => {
  if (pending) return;
  const next = until.map((n) => less(n));
  until = next;
  if (isPrivate && next[3] <= 0) goneWhilePrivate = true;
  if (queue.length > 0) excused = true;
  else pending = true;
};
export const startRefresh = () => {
  if (!pending) return;
  const all: Index[] = [0, 1, 2, 3, 4];
  const due = all.filter((i) => until[i] === 0 || until[i] === 1).map((row) => ({ row, due: true }));
  const unanswered = all.filter((i) => until[i] === -1).map((row) => ({ row, due: false }));
  const refused = all.filter((i) => until[i] === -2).slice(0, 1).map((row) => ({ row, due: false }));
  queue = [...due, ...unanswered, ...refused];
  used = 0;
  pending = false;
  excused = false;
};
export const check = (answer: "yes" | "none") => {
  if (queue.length === 0) return;
  const { row, due } = queue[0];
  const rest = queue.slice(1);
  if (due && used >= SLOTS) { queue = rest; return; }
  if (answer === "none") {
    queue = rest;
    until = until.map((n, i) => (i === row && n !== -2 ? -1 : n));
    excused = true;
    used += 1;
  } else {
    const hidden = row === 1 || row === 2 || (row === 3 && isPrivate);
    // Row 4 is written with row 0 only when this refresh picked it.
    until = until.map((n, i) => (i === row || rest.some((p) => p.row === i && sameCommit(p.row, row)) ? (hidden ? -2 : 3) : n));
    queue = rest.filter((p) => !sameCommit(p.row, row));
    if (!hidden) used += 1;
  }
  if (isPrivate && row === 3) goneWhilePrivate = true;
};

const settled = () => !pending && queue.length === 0 && !excused;
export const visibleRowListed = () => !settled() || (until[0] > 0 && (isPrivate || until[3] > 0));
export const privateRowNeverReturns = () => !goneWhilePrivate || until[3] <= 0;
