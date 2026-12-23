import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runJobKey as serverRunJobKey } from "../../server/db.ts";
import { canonicalMatrix, decodeJobB64, jobKeyHash, JobInputError, MAX_JOB_B64_CHARS, runJobKey } from "../src/job-input.ts";

const b64 = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
const input = {
  file: ".github/workflows/ci.yml",
  job: "test",
  matrix: { os: "ubuntu-latest", node: "20" },
  event: { name: "pull_request", action: "opened", headRef: "feature/x", baseRef: "main" },
};

describe("job_b64", () => {
  test("unset or empty means no job input", () => {
    expect(decodeJobB64(undefined)).toBeNull();
    expect(decodeJobB64("")).toBeNull();
  });

  test("decodes UTF-8 JSON with nested matrix values and event fields", () => {
    const value = { ...input, matrix: { os: "ubuntu-latest", nested: { a: [1, true, null, "한글"] } } };
    expect(decodeJobB64(b64(value))).toEqual(value);
  });

  test("rejects bad base64, invalid UTF-8, oversize text and oversized JSON", () => {
    for (const malformed of ["not base64!", "abc$(id)", "YQ=a", "YQ", "YQ==YQ=="]) {
      expect(() => decodeJobB64(malformed), malformed).toThrow(JobInputError);
    }
    expect(() => decodeJobB64("A".repeat(MAX_JOB_B64_CHARS + 4))).toThrow(/at most|oversize|too large/);
    expect(() => decodeJobB64(Buffer.from([0xff, 0xfe, 0x41]).toString("base64"))).toThrow(/UTF-8/);
    expect(() => decodeJobB64(b64({ ...input, job: "x".repeat(MAX_JOB_B64_CHARS) }))).toThrow(/at most|oversize|too large/);
  });

  test("rejects invalid JSON and anything but the exact four-key mapping", () => {
    for (const text of ["{", "null", "[]", "42", JSON.stringify({ ...input, extra: 1 }), JSON.stringify({ file: input.file, job: input.job, matrix: input.matrix }), JSON.stringify({ ...input, event: { ...input.event, extra: "x" } })]) {
      expect(() => decodeJobB64(b64(text)), text.slice(0, 80)).toThrow(JobInputError);
    }
  });

  test("rejects wrong field types, bad event names, bad workflow paths and NUL text", () => {
    const bad: unknown[] = [
      { ...input, file: 1 },
      { ...input, job: "" },
      { ...input, job: ["test"] },
      { ...input, matrix: [] },
      { ...input, matrix: "{}" },
      { ...input, matrix: null },
      { ...input, event: null },
      { ...input, event: { ...input.event, name: "workflow_dispatch" } },
      { ...input, event: { ...input.event, action: 1 } },
      { ...input, event: { ...input.event, headRef: null } },
      { ...input, event: { ...input.event, baseRef: [] } },
      { ...input, file: "ci.yml" },
      { ...input, file: ".github/workflows/a/b.yml" },
      { ...input, file: ".github/workflows/ci.txt" },
      { ...input, file: ".github/workflows/../x.yml" },
      { ...input, file: ".github/workflows/ci.yml\0" },
      { ...input, event: { ...input.event, headRef: "a\0b" } },
      { ...input, job: "a\0b" },
    ];
    for (const value of bad) expect(() => decodeJobB64(b64(value)), JSON.stringify(value).slice(0, 120)).toThrow(JobInputError);
  });
});

describe("job key agreement with server/db.ts", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["empty", {}],
    ["plain", { os: "ubuntu-latest", node: "20" }],
    ["reordered keys", { node: "20", os: "ubuntu-latest" }],
    ["nested objects and key order", { b: { y: 2, x: [3, { z: true, a: null }] }, a: "한글 😀" }],
    ["numbers and strings differ", { n: 1, s: "1" }],
    ["booleans and null", { yes: true, no: false, none: null }],
    ["non-ASCII text", { label: "한글 café 😀", "키": "값" }],
  ];

  test("canonicalMatrix and runJobKey match the server for nested values, key order, numbers, booleans, null and non-ASCII text", () => {
    for (const [name, matrix] of cases) {
      expect({ name, key: runJobKey(".github/workflows/ci.yml", "test", matrix) }).toEqual({
        name,
        key: serverRunJobKey(".github/workflows/ci.yml", "test", matrix),
      });
      expect(canonicalMatrix(matrix)).toBe(JSON.stringify(JSON.parse(serverRunJobKey(".github/workflows/ci.yml", "test", matrix))[2]));
    }
    expect(runJobKey(".github/workflows/ci.yml", "test", { n: 1 })).not.toBe(runJobKey(".github/workflows/ci.yml", "test", { n: "1" }));
    expect(runJobKey(".github/workflows/ci.yml", "test", { a: 1, b: 2 })).toBe(runJobKey(".github/workflows/ci.yml", "test", { b: 2, a: 1 }));
  });

  test("jobKeyHash is the lower-case hex SHA-256 of the server's runJobKey string", () => {
    for (const [, matrix] of cases) {
      const key = serverRunJobKey(".github/workflows/ci.yml", "test", matrix);
      const expected = createHash("sha256").update(key, "utf8").digest("hex");
      const actual = jobKeyHash(".github/workflows/ci.yml", "test", matrix);
      expect(actual).toBe(expected);
      expect(actual).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
