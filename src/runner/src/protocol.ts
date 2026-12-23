import { requestErrorText } from "./source.ts";

export type JobStatus = "passed" | "failed" | "error";

export interface Job {
  id: string;
  lease: string;
  repo: string;
  sha: string;
  timeoutSec: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
  ) {
    super(message);
  }
  get leaseLost(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500;
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

// Mirrors server/app.ts: readJson budget for /internal/complete and MAX_LOG_INPUT.
const MAX_COMPLETION_BODY_BYTES = 1_004_096;
const MAX_LOG_CHARS = 1_000_000;
const RUNNER_NOTE = /^\[openci-runner\] .{1,200}$/;

const encoder = new TextEncoder();

function completionBody(id: string, lease: string, status: JobStatus, log: string) {
  return { id, lease, status, log };
}

function fitsCompletion(serialized: string, logLength: number): boolean {
  return logLength <= MAX_LOG_CHARS && encoder.encode(serialized).byteLength <= MAX_COMPLETION_BODY_BYTES;
}

function truncationNotice(dropped: number): string {
  return `\n[... runner truncated ${dropped} characters to fit the server completion limit ...]\n`;
}

export function wholeCodePointEnd(log: string, end: number): number {
  if (end <= 0 || end >= log.length) return end;
  const last = log.charCodeAt(end - 1);
  const next = log.charCodeAt(end);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return splitsPair ? end - 1 : end;
}

interface TrailingNote {
  headEnd: number;
  tail: string;
  keptOriginalChars: number;
}

function trailingNote(log: string): TrailingNote | null {
  let end = log.length;
  while (end > 0 && log.charCodeAt(end - 1) === 0x0a) end--;
  if (end === 0) return null;
  const lineStart = log.lastIndexOf("\n", end - 1) + 1;
  const trimmed = log.slice(lineStart, end).trim();
  if (!RUNNER_NOTE.test(trimmed)) return null;
  const hadNewline = end < log.length;
  return { headEnd: lineStart, tail: `${trimmed}\n`, keptOriginalChars: trimmed.length + (hadNewline ? 1 : 0) };
}

function serializeCompletion(id: string, lease: string, status: JobStatus, log: string): string {
  const full = JSON.stringify(completionBody(id, lease, status, log));
  if (fitsCompletion(full, log.length)) return full;
  const truncated = (headLimit: number, tail: string, keptOriginalChars: number): { serialized: string; fits: boolean } => {
    const candidateFor = (end: number): { serialized: string; logLength: number } => {
      const prefix = log.slice(0, wholeCodePointEnd(log, end));
      const dropped = Math.max(0, log.length - prefix.length - keptOriginalChars);
      const fitted = `${prefix}${truncationNotice(dropped)}${tail}`;
      return { serialized: JSON.stringify(completionBody(id, lease, status, fitted)), logLength: fitted.length };
    };
    let lo = 0;
    let hi = headLimit;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = candidateFor(mid);
      if (fitsCompletion(candidate.serialized, candidate.logLength)) lo = mid;
      else hi = mid - 1;
    }
    const best = candidateFor(lo);
    return { serialized: best.serialized, fits: fitsCompletion(best.serialized, best.logLength) };
  };
  const note = trailingNote(log);
  if (note !== null) {
    const preserved = truncated(note.headEnd, note.tail, note.keptOriginalChars);
    if (preserved.fits) return preserved.serialized;
  }
  return truncated(log.length, "", 0).serialized;
}

export class ApiClient {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  private async postSerialized(path: string, body: string): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      throw new ApiError(`${path} request failed: ${requestErrorText(e)}`, null);
    }
    return res;
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.postSerialized(path, JSON.stringify(body));
  }

  async claim(scope?: { repo: string; sha: string } | { repo: string; prOnly: true }): Promise<Job | null> {
    const res = await this.post("/internal/claim", scope ?? {});
    if (res.status === 204) return null;
    if (res.status !== 200) throw new ApiError(`claim returned HTTP ${res.status}`, res.status);
    const body: unknown = await res.json().catch(() => null);
    if (!isJob(body)) throw new ApiError("claim returned a malformed job", res.status);
    return body;
  }

  async heartbeat(id: string, lease: string): Promise<void> {
    const res = await this.post("/internal/heartbeat", { id, lease });
    if (!res.ok) throw new ApiError(`heartbeat returned HTTP ${res.status}`, res.status);
  }

  async release(id: string, lease: string): Promise<void> {
    const res = await this.post("/internal/release", { id, lease });
    if (!res.ok) throw new ApiError(`release returned HTTP ${res.status}`, res.status);
  }

  async complete(id: string, lease: string, status: JobStatus, log: string): Promise<void> {
    const res = await this.postSerialized("/internal/complete", serializeCompletion(id, lease, status, log));
    if (!res.ok) throw new ApiError(`complete returned HTTP ${res.status}`, res.status);
  }
}

function isJob(v: unknown): v is Job {
  if (typeof v !== "object" || v === null) return false;
  const j = v as Record<string, unknown>;
  return (
    typeof j.id === "string" &&
    typeof j.lease === "string" &&
    typeof j.repo === "string" &&
    typeof j.sha === "string" &&
    typeof j.timeoutSec === "number" &&
    Number.isFinite(j.timeoutSec)
  );
}
