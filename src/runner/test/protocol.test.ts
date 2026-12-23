import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withNote } from "../src/job.ts";
import { LogCapture } from "../src/logcapture.ts";
import { ApiClient, type JobStatus } from "../src/protocol.ts";

// The server's /internal/complete contract: readJson budget for the whole body and MAX_LOG_INPUT for the log field.
const BODY_LIMIT = 1_004_096;
const LOG_LIMIT = 1_000_000;
const SERVER_NOTE = /^\[openci-runner\] .{1,200}$/;

interface Delivery {
  status: string;
  log: string;
  bytes: number;
}

let server: ReturnType<typeof Bun.serve> | undefined;
let api: ApiClient;
let delivered: Delivery | null;
let releaseBody: unknown;

beforeEach(() => {
  delivered = null;
  releaseBody = null;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      if (new URL(req.url).pathname === "/internal/release") {
        releaseBody = JSON.parse(await req.text());
        return Response.json({ ok: true });
      }
      const text = await req.text();
      const bytes = new TextEncoder().encode(text).byteLength;
      if (bytes > BODY_LIMIT) return new Response("too large", { status: 413 });
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      if (typeof body.log !== "string" || body.log.length > LOG_LIMIT) return new Response("bad log", { status: 400 });
      delivered = { status: String(body.status), log: body.log, bytes };
      return new Response(null, { status: 204 });
    },
  });
  api = new ApiClient(`http://127.0.0.1:${server.port as number}`, "test-token");
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  delivered = null;
  releaseBody = null;
});

describe("unrun claim release", () => {
  test("posts only id and lease to /internal/release", async () => {
    await api.release("job-1", "lease-1");
    expect(releaseBody).toEqual({ id: "job-1", lease: "lease-1" });
  });
});

const cases: Array<{ name: string; status: JobStatus; log: string }> = [
  {
    name: "the ASCII capture reaches the 1 MiB setting",
    status: "passed",
    log: (() => {
      const capture = new LogCapture(1024 * 1024);
      capture.push(Buffer.alloc(1024 * 1024, 0x78));
      return capture.text();
    })(),
  },
  {
    name: "Unicode UTF-8 bytes exceed the body cap",
    status: "failed",
    log: "결과-가-😀\n".repeat(100_000),
  },
  {
    name: "JSON-escaped control characters exceed the body cap",
    status: "error",
    log: '\u0000"\\\t\n'.repeat(100_000),
  },
];

describe("completion delivery within the server limits", () => {
  for (const c of cases) {
    test(`keeps the ${c.status} verdict and notes truncation when ${c.name}`, async () => {
      await api.complete("job-1", "lease-1", c.status, c.log);

      expect(delivered).not.toBeNull();
      expect(delivered?.status).toBe(c.status);
      expect(delivered?.bytes).toBeLessThanOrEqual(BODY_LIMIT);
      expect(delivered?.log.length).toBeLessThanOrEqual(LOG_LIMIT);
      expect(delivered?.log).toContain("runner truncated");
      expect(delivered?.log.startsWith(c.log.slice(0, 64))).toBe(true);
      expect(delivered?.log).not.toContain("\ufffd");
      expect(delivered!.log.isWellFormed()).toBe(true);
    });
  }

  test("sends a log that already fits unchanged", async () => {
    await api.complete("job-1", "lease-1", "passed", "ok example/demo\n");

    expect(delivered).toEqual({ status: "passed", log: "ok example/demo\n", bytes: expect.any(Number) });
  });

  test("keeps the trailing runner note when control characters force truncation", async () => {
    const { status, log } = withNote("error", "\u0001".repeat(200_000), "timed out after 5s");
    await api.complete("job-1", "lease-1", status, log);

    expect(delivered).not.toBeNull();
    expect(delivered?.bytes).toBeLessThanOrEqual(BODY_LIMIT);
    expect(delivered?.log.length).toBeLessThanOrEqual(LOG_LIMIT);
    expect(delivered?.log).toContain("runner truncated");
    expect(delivered?.log.startsWith(log.slice(0, 64))).toBe(true);
    expect(delivered?.log).not.toContain("\ufffd");
    const last = delivered!.log.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
    expect(last).toBe("[openci-runner] timed out after 5s");
    expect(last).toMatch(SERVER_NOTE);
    expect(delivered!.log.split("[openci-runner]").length - 1).toBe(1);
    const notice = /truncated (\d+) characters/.exec(delivered!.log);
    expect(notice).not.toBeNull();
    const headLength = delivered!.log.indexOf("[... runner truncated") - 1;
    const canonicalTail = "[openci-runner] timed out after 5s\n";
    expect(Number(notice![1])).toBe(log.length - headLength - canonicalTail.length);
  });

  test("bounds the preserved runner note when the tail carries huge whitespace", async () => {
    const note = "[openci-runner] note";
    const cases = [
      { log: "x".repeat(600_000) + `\n${note}\n` + "\n".repeat(600_000), dropped: 600_000 },
      { log: `${note}\n` + "\n".repeat(503_000), dropped: 503_000 },
      { log: note + " ".repeat(1_000_001), dropped: 1_000_001 },
      { log: note + "\t".repeat(600_000), dropped: 600_000 },
    ];
    for (const { log, dropped } of cases) {
      delivered = null;
      await api.complete("job-1", "lease-1", "error", log);

      expect(delivered).not.toBeNull();
      expect(delivered!.bytes).toBeLessThanOrEqual(BODY_LIMIT);
      expect(delivered!.log.length).toBeLessThanOrEqual(LOG_LIMIT);
      expect(delivered!.log).toContain("runner truncated");
      const notice = /truncated (\d+) characters/.exec(delivered!.log);
      expect(Number(notice![1])).toBe(dropped);
      const last = delivered!.log.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
      expect(last).toBe(note);
      expect(last).toMatch(SERVER_NOTE);
      expect(delivered!.log.split("[openci-runner]").length - 1).toBe(1);
    }
  });

  test("keeps the trailing runner note when the log length exceeds the limit", async () => {
    const { status, log } = withNote("error", "x".repeat(1_000_000), "output limit exceeded");
    await api.complete("job-1", "lease-1", status, log);

    expect(delivered).not.toBeNull();
    expect(delivered?.bytes).toBeLessThanOrEqual(BODY_LIMIT);
    expect(delivered?.log.length).toBeLessThanOrEqual(LOG_LIMIT);
    expect(delivered?.log).toContain("runner truncated");
    expect(delivered?.log.startsWith(log.slice(0, 64))).toBe(true);
    const last = delivered!.log.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
    expect(last).toBe("[openci-runner] output limit exceeded");
    expect(last).toMatch(SERVER_NOTE);
  });

  test("sends a small log with a runner note unchanged", async () => {
    const { status, log } = withNote("error", "ok output", "sandbox setup failed");
    await api.complete("job-1", "lease-1", status, log);

    expect(delivered).toEqual({ status: "error", log, bytes: expect.any(Number) });
  });
});

// These errors reach the worker's log.
describe("a failed call to the server through a proxy (issue #535)", () => {
  const PASSWORD = "hunter2";
  async function failures(address: string): Promise<string[]> {
    const script = `import { ApiClient } from ${JSON.stringify(join(import.meta.dir, "../src/protocol.ts"))};
      const api = new ApiClient("https://openci.invalid", "test-token");
      for (const call of [() => api.claim(), () => api.heartbeat("a", "b"), () => api.release("a", "b"), () => api.complete("a", "b", "passed", "")]) await call().catch((e) => console.log(e.message));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), HTTPS_PROXY: address }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return (stdout + stderr).trimEnd().split("\n");
  }

  test("only the error's code is reported when the proxy address may hold a login", async () => {
    for (const address of [`user%3A${PASSWORD}@proxy.invalid:1`, `http://user:${PASSWORD}@proxy.invalid:1`]) {
      const lines = await failures(address);
      expect(lines).toHaveLength(4);
      for (const line of lines) expect(line).toMatch(/^\/internal\/\w+ request failed: \w+ \(withheld: the source proxy's address may hold a login\)$/);
      expect(lines.join("\n")).not.toContain(PASSWORD);
    }
  });

  test("without a login the whole message is reported", async () => {
    for (const address of ["", "http://proxy.invalid:3128"]) {
      const lines = await failures(address);
      expect(lines).toHaveLength(4);
      for (const line of lines) expect(line).toMatch(/^\/internal\/\w+ request failed: (?!.*withheld).* .*$/);
    }
  });
});
