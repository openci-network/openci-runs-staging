// Turns the batch runner's single JSON line into the one log marker the workflow emits:
//   OPENCI_REPORT:<base64 of UTF-8 JSON {"status":"passed|failed|error","log":"..."}>
// The whole marker line is capped at MAX_LINE_BYTES. Exit code 0 only for "passed".
import { readFileSync } from "node:fs";

const MARKER = "OPENCI_REPORT:";
const MAX_LINE_BYTES = 8000;
const CUT = "\n[... log truncated ...]\n";
const STATUSES = new Set(["passed", "failed", "error"]);

function parse(path) {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { status: "error", log: "the runner produced no result" };
  }
  const line = raw.split("\n").filter((l) => l.trim() !== "").pop() ?? "";
  try {
    const doc = JSON.parse(line);
    if (doc !== null && typeof doc === "object" && STATUSES.has(doc.status) && typeof doc.log === "string") {
      return { status: doc.status, log: doc.log };
    }
  } catch {
    // fall through to the error report below
  }
  return { status: "error", log: "the runner produced an unreadable result" };
}

const encode = (status, log) => MARKER + Buffer.from(JSON.stringify({ status, log }), "utf8").toString("base64");

/** Keeps the start and, preferably, the end of the log; the end is where test failures are reported. */
function fit(status, log) {
  const whole = encode(status, log);
  if (Buffer.byteLength(whole) <= MAX_LINE_BYTES) return whole;
  const chars = Array.from(log);
  const render = (keep) => {
    const head = Math.floor(keep / 4);
    return chars.slice(0, head).join("") + CUT + chars.slice(chars.length - (keep - head)).join("");
  };
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(encode(status, render(mid))) <= MAX_LINE_BYTES) lo = mid;
    else hi = mid - 1;
  }
  return encode(status, render(lo));
}

const { status, log } = parse(process.argv[2] ?? "");
process.stdout.write(`${fit(status, log)}\n`);
process.exit(status === "passed" ? 0 : 1);
