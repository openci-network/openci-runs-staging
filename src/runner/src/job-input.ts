import { createHash } from "node:crypto";
import { EVENTS } from "./run-scope.ts";
import { WORKFLOW_PATH, type EventContext } from "./workflow.ts";

export class JobInputError extends Error {}

/** GitHub caps all workflow_dispatch inputs together at 65,535 characters; this leaves room for the other inputs. */
export const MAX_JOB_B64_CHARS = 32768;

export interface JobInput {
  file: string;
  job: string;
  matrix: Record<string, unknown>;
  event: EventContext;
}

const KEYS = new Set(["file", "job", "matrix", "event"]);
const EVENT_KEYS = new Set(["name", "action", "headRef", "baseRef"]);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hasNul = (text: string): boolean => text.includes("\0");

function validateMatrix(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new JobInputError("job_b64 matrix must be an object");
  return value;
}

function validateEvent(value: unknown): EventContext {
  if (!isObject(value)) throw new JobInputError("job_b64 event must be an object");
  const keys = Object.keys(value);
  if (keys.length !== EVENT_KEYS.size || keys.some((key) => !EVENT_KEYS.has(key))) {
    throw new JobInputError("job_b64 event must have exactly name, action, headRef and baseRef");
  }
  const { name, action, headRef, baseRef } = value;
  if (typeof name !== "string" || !EVENTS.includes(name)) throw new JobInputError('job_b64 event name must be "pull_request" or "push"');
  for (const [key, text] of Object.entries({ action, headRef, baseRef })) {
    if (typeof text !== "string") throw new JobInputError(`job_b64 event ${key} must be a string`);
    if (hasNul(text)) throw new JobInputError(`job_b64 event ${key} must not contain NUL`);
  }
  return { name, action: action as string, headRef: headRef as string, baseRef: baseRef as string };
}

/** Decodes OPENCI_JOB_B64; unset or empty means the caller sent no job. */
export function decodeJobB64(b64: string | undefined): JobInput | null {
  if (b64 === undefined || b64 === "") return null;
  if (b64.length > MAX_JOB_B64_CHARS) throw new JobInputError(`job_b64 must be at most ${MAX_JOB_B64_CHARS} base64 characters`);
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new JobInputError("job_b64 is not valid base64");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64"));
  } catch {
    throw new JobInputError("job_b64 is not valid UTF-8");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new JobInputError("job_b64 is not valid JSON");
  }
  if (!isObject(doc)) throw new JobInputError("job_b64 must be a JSON object");
  const keys = Object.keys(doc);
  if (keys.length !== KEYS.size || keys.some((key) => !KEYS.has(key))) {
    throw new JobInputError("job_b64 must have exactly file, job, matrix and event");
  }
  const { file, job, matrix, event } = doc;
  if (typeof file !== "string" || !WORKFLOW_PATH.test(file) || hasNul(file)) {
    throw new JobInputError("job_b64 file must be a .github/workflows/*.yml or *.yaml path");
  }
  if (typeof job !== "string" || job === "" || hasNul(job)) throw new JobInputError("job_b64 job must be a non-empty string");
  return { file, job, matrix: validateMatrix(matrix), event: validateEvent(event) };
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, canonicalValue(object[key])]));
  }
  return value;
}

/** Canonical JSON for a matrix combination, as server/db.ts canonicalMatrix: sorted object keys and no whitespace. */
export function canonicalMatrix(matrix: Record<string, unknown>): string {
  return JSON.stringify(canonicalValue(matrix));
}

/** Stable key of one workflow job, as server/db.ts runJobKey: [workflow file, job id, canonical matrix]. */
export function runJobKey(workflowFile: string, jobId: string, matrix: Record<string, unknown>): string {
  return JSON.stringify([workflowFile, jobId, canonicalValue(matrix)]);
}

/** Lower-case hex SHA-256 of the string runJobKey returns. */
export function jobKeyHash(workflowFile: string, jobId: string, matrix: Record<string, unknown>): string {
  return createHash("sha256").update(runJobKey(workflowFile, jobId, matrix), "utf8").digest("hex");
}
