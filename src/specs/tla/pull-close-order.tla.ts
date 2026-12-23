// Pull request close and reopen webhooks that arrive in any order (server/app.ts handlePullRequest, readPull; server/store.ts sawPrOpen, cancelPr, capturePrGeneration, reopenPrGate, allocateHeadRevision, enqueue).
// Check: npx --yes tla@0.0.24 specs/tla/pull-close-order.tla.ts -noTE
// GitHub closes at times 1 and 3, reopens with a new head at 2 and 4, and gets a label at 5. Order comes from GitHub's times, not from arrival. A close is applied without waiting.
// GitHub may answer with any older state, and the answer may land after any other delivery.
// Not modelled: two changes in the same second or without a time (the close wins), a head that queues before the newer head it saw, repository names, quota.
let now: 0 | 1 | 2 | 3 | 4 | 5 = 0; // time of the last change on GitHub
let open = true;
let sent1 = false;
let sent2 = false;
let sent3 = false;
let sent4 = false;
let sent5 = false;
let close1 = false; // delivered
let close3 = false;
let label = false;
let job2: "no" | "asked" | "ready" | "done" = "no";
let gen2 = 0;
let shut2 = false; // the gate was closed when the delivery arrived
let seen2 = 0; // time of the open state the delivery relies on, which names its head
let passed2 = false; // a later head revision was committed
let job4: "no" | "asked" | "ready" | "done" = "no";
let gen4 = 0;
let shut4 = false; // the gate was closed when the delivery arrived
let seen4 = 0; // time of the open state the delivery relies on, which names its head
let passed4 = false; // a later head revision was committed
let last = 0; // the delivery that took the latest head revision
let openAt = 0; // pull_request_gate.opened_at, opened_sha is headOf(openAt)
let closedAt = 0; // pull_request_gate.closed_at
let gateClosed = false;
let gen = 0;
let run = 0; // time of the head that runs, -1 when none

const headOf = (time: number) => (time === 5 ? 4 : time);
export const change = () => {
  if (now === 0) { now = 1; open = false; sent1 = true; }
  else if (now === 1) { now = 2; open = true; sent2 = true; }
  else if (now === 2) { now = 3; open = false; sent3 = true; }
  else if (now === 3) { now = 4; open = true; sent4 = true; }
  else if (now === 4) { now = 5; sent5 = true; }
};
export const closeArrives1 = () => { // one transaction, no waiting
  if (!sent1 || close1) return;
  close1 = true;
  if (openAt > 1) return; // open again after this close
  gateClosed = true; gen += 1; run = -1;
  if (closedAt < 1) closedAt = 1;
};
export const closeArrives3 = () => { // one transaction, no waiting
  if (!sent3 || close3) return;
  close3 = true;
  if (openAt > 3) return; // open again after this close
  gateClosed = true; gen += 1; run = -1;
  if (closedAt < 3) closedAt = 3;
};
export const reopenArrives2 = () => {
  if (!sent2 || job2 !== "no") return;
  if (openAt < 2) openAt = 2;
  job2 = "asked"; gen2 = gen; shut2 = gateClosed;
  if (!gateClosed) { last = 2; passed2 = false; }
};
export const answerNowTo2 = () => {
  if (job2 !== "asked") return;
  if (!open) { job2 = "done"; return; }
  openAt = now; seen2 = headOf(now);
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const answer0to2 = () => { // the open state of time 0, although it changed since
  if (job2 !== "asked" || now <= 0) return;
  if (0 < openAt || 0 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job2 = "done"; return; }
    seen2 = headOf(openAt);
  } else {
    openAt = 0; seen2 = 0;
  }
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const answer1to2 = () => { // the closed state of time 1, although it changed since
  if (job2 !== "asked" || now <= 1) return;
  if (1 < openAt || 1 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job2 = "done"; return; }
    seen2 = headOf(openAt);
  } else {
    job2 = "done"; return;
  }
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const answer2to2 = () => { // the open state of time 2, although it changed since
  if (job2 !== "asked" || now <= 2) return;
  if (2 < openAt || 2 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job2 = "done"; return; }
    seen2 = headOf(openAt);
  } else {
    openAt = 2; seen2 = 2;
  }
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const answer3to2 = () => { // the closed state of time 3, although it changed since
  if (job2 !== "asked" || now <= 3) return;
  if (3 < openAt || 3 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job2 = "done"; return; }
    seen2 = headOf(openAt);
  } else {
    job2 = "done"; return;
  }
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const answer4to2 = () => { // the open state of time 4, although it changed since
  if (job2 !== "asked" || now <= 4) return;
  if (4 < openAt || 4 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job2 = "done"; return; }
    seen2 = headOf(openAt);
  } else {
    openAt = 4; seen2 = 4;
  }
  if (shut2) {
    if (gateClosed && gen === gen2) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen2 + 1) { job2 = "done"; return; }
    gen2 = gen; last = 2; passed2 = false;
  }
  job2 = "ready";
};
export const reopenQueues2 = () => {
  if (job2 !== "ready") return;
  job2 = "done";
  if (gateClosed || gen !== gen2 || passed2 || seen2 !== 2) return; // closed or stale
  run = 2;
  if (last === 2) passed4 = true;
};
export const reopenArrives4 = () => {
  if (!sent4 || job4 !== "no") return;
  if (openAt < 4) openAt = 4;
  job4 = "asked"; gen4 = gen; shut4 = gateClosed;
  if (!gateClosed) { last = 4; passed4 = false; }
};
export const answerNowTo4 = () => {
  if (job4 !== "asked") return;
  if (!open) { job4 = "done"; return; }
  openAt = now; seen4 = headOf(now);
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const answer0to4 = () => { // the open state of time 0, although it changed since
  if (job4 !== "asked" || now <= 0) return;
  if (0 < openAt || 0 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job4 = "done"; return; }
    seen4 = headOf(openAt);
  } else {
    openAt = 0; seen4 = 0;
  }
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const answer1to4 = () => { // the closed state of time 1, although it changed since
  if (job4 !== "asked" || now <= 1) return;
  if (1 < openAt || 1 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job4 = "done"; return; }
    seen4 = headOf(openAt);
  } else {
    job4 = "done"; return;
  }
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const answer2to4 = () => { // the open state of time 2, although it changed since
  if (job4 !== "asked" || now <= 2) return;
  if (2 < openAt || 2 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job4 = "done"; return; }
    seen4 = headOf(openAt);
  } else {
    openAt = 2; seen4 = 2;
  }
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const answer3to4 = () => { // the closed state of time 3, although it changed since
  if (job4 !== "asked" || now <= 3) return;
  if (3 < openAt || 3 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job4 = "done"; return; }
    seen4 = headOf(openAt);
  } else {
    job4 = "done"; return;
  }
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const answer4to4 = () => { // the open state of time 4, although it changed since
  if (job4 !== "asked" || now <= 4) return;
  if (4 < openAt || 4 < closedAt) { // outdated: follow the newest state seen
    if (openAt <= closedAt) { job4 = "done"; return; }
    seen4 = headOf(openAt);
  } else {
    openAt = 4; seen4 = 4;
  }
  if (shut4) {
    if (gateClosed && gen === gen4) { gateClosed = false; gen += 1; }
    else if (gateClosed || gen !== gen4 + 1) { job4 = "done"; return; }
    gen4 = gen; last = 4; passed4 = false;
  }
  job4 = "ready";
};
export const reopenQueues4 = () => {
  if (job4 !== "ready") return;
  job4 = "done";
  if (gateClosed || gen !== gen4 || passed4 || seen4 !== 4) return; // closed or stale
  run = 4;
  if (last === 4) passed2 = true;
};
export const labelArrives = () => { // starts no run
  if (!sent5 || label) return;
  label = true;
  if (openAt < 5) openAt = 5;
};
const settled = () => (!sent1 || close1) && (!sent3 || close3) && (!sent2 || job2 === "done") && (!sent4 || job4 === "done") && (!sent5 || label);
export const closedPullRequestHasNoRun = () => !settled() || open || run === -1;
export const openPullRequestRunsItsHead = () => !settled() || !open || (run === headOf(now) && !gateClosed);
