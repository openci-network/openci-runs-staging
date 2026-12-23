import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchSource, fetchArchive, resolveRepoRef, SourceError } from "../src/source.ts";
import { buildTarGz, type TarEntry } from "./helpers/tar.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const ALLOW = new Set(["example/demo", "owner/repo.go"]);

describe("resolveRepoRef", () => {
  test("accepts an allowlisted repository at a full lowercase commit id", () => {
    expect(resolveRepoRef("Example/Demo", SHA, ALLOW)).toEqual({ owner: "Example", name: "Demo", sha: SHA });
  });

  const bad: Array<[string, string, string, string]> = [
    ["a repository that is not allowlisted", "example/other", SHA, "allowlist"],
    ["an owner prefix trick", "example-evil/demo", SHA, "allowlist"],
    ["a branch name instead of a sha", "example/demo", "main", "40-character"],
    ["an abbreviated sha", "example/demo", SHA.slice(0, 12), "40-character"],
    ["an uppercase sha", "example/demo", SHA.toUpperCase(), "40-character"],
    ["a sha with a path suffix", "example/demo", `${SHA}/../x`, "40-character"],
    ["a three-part repository path", "example/demo/extra", SHA, "invalid repository"],
    ["a traversal repository name", "example/..", SHA, "invalid repository"],
    ["a url as the repository", "https://evil.example/a/b", SHA, "invalid repository"],
    ["a repository with a query", "example/demo?x=1", SHA, "invalid repository"],
  ];
  for (const [name, repo, sha, message] of bad) {
    test(`rejects ${name}`, () => {
      expect(() => resolveRepoRef(repo, sha, ALLOW)).toThrow(message);
    });
  }
});

describe("fetchSource", () => {
  const good: TarEntry[] = [{ name: `demo-${SHA}/` }, { name: `demo-${SHA}/go.mod`, data: "module example.com/x\n\ngo 1.21\n" }];
  let responses: Map<string, () => Response>;
  let requests: Array<{ url: string; authorization: string | null }>;
  let server: ReturnType<typeof Bun.serve>;
  let dest: string;
  let base: string;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push({ url: url.pathname, authorization: req.headers.get("authorization") });
        return responses.get(url.pathname)?.() ?? new Response("nope", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    responses = new Map();
    requests = [];
    dest = join(mkdtempSync(join(tmpdir(), "openci-source-")), "src");
  });
  afterEach(() => rmSync(join(dest, ".."), { recursive: true, force: true }));

  const cfg = (maxArchiveBytes = 1024 * 1024) => ({
    archiveBase: base,
    limits: { maxArchiveBytes, maxUnpackedBytes: 1024 * 1024, maxFileBytes: 512 * 1024, maxEntries: 100 } as never,
  });
  const ref = { owner: "example", name: "demo", sha: SHA };
  const path = `/example/demo/tar.gz/${SHA}`;

  test("downloads the pinned archive from the configured base, without credentials", async () => {
    responses.set(path, () => new Response(buildTarGz(good)));
    await fetchSource(cfg(), ref, dest);
    expect(existsSync(join(dest, "go.mod"))).toBe(true);
    expect(requests).toEqual([{ url: path, authorization: null }]);
  });

  test("rejects a repository without go.mod at the root", async () => {
    responses.set(path, () => new Response(buildTarGz([{ name: "demo/" }, { name: "demo/main.go", data: "package main\n" }])));
    await expect(fetchSource(cfg(), ref, dest)).rejects.toThrow("go.mod not found");
  });

  test("rejects an archive above the download cap by content-length and by streaming", async () => {
    const big = buildTarGz([...good, { name: `demo-${SHA}/blob`, data: crypto.getRandomValues(new Uint8Array(64 * 1024)) }]);
    responses.set(path, () => new Response(big));
    await expect(fetchSource(cfg(16 * 1024), ref, dest)).rejects.toThrow("download limit");
    responses.set(path, () => new Response(new ReadableStream({ start(c) { c.enqueue(big); c.close(); } })));
    await expect(fetchSource(cfg(16 * 1024), ref, dest)).rejects.toThrow("download limit");
  });

  test("refuses redirects and non-200 answers", async () => {
    responses.set(path, () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } }));
    await expect(fetchSource(cfg(), ref, dest)).rejects.toThrow(SourceError);
    responses.delete(path);
    await expect(fetchSource(cfg(), ref, dest)).rejects.toThrow("HTTP 404");
    expect(requests.map((r) => r.url)).toEqual([path, path]);
  });

  test("aborts an in-progress download promptly and stops reading chunks", async () => {
    const tar = buildTarGz(good);
    const ac = new AbortController();
    let pulls = 0;
    let pullsAtAbort = 0;
    let abortedAt = 0;
    responses.set(path, () => {
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const i = pulls++;
          await Bun.sleep(200);
          controller.enqueue(tar.subarray(Math.floor((tar.length * i) / 5), Math.floor((tar.length * (i + 1)) / 5)));
          if (i === 4) controller.close();
          if (i === 0) {
            pullsAtAbort = pulls;
            abortedAt = Date.now();
            ac.abort();
          }
        },
      });
      return new Response(body);
    });
    // Fallback in case the download never starts pulling chunks.
    const fallback = setTimeout(() => {
      if (!ac.signal.aborted) {
        abortedAt = Date.now();
        ac.abort();
      }
    }, 2000);
    const started = Date.now();
    try {
      await expect(fetchSource(cfg(), ref, dest, ac.signal)).rejects.toThrow("source download aborted");
      expect(pullsAtAbort).toBe(1);
      expect(abortedAt).toBeGreaterThan(started);
      expect(Date.now() - started).toBeLessThan(600);
      // Bun's fetch may prefetch one chunk ahead when the first one is enqueued; the rest never arrive.
      expect(pulls).toBeLessThanOrEqual(pullsAtAbort + 1);
      expect(requests.map((r) => r.url)).toEqual([path]);
      expect(existsSync(join(dest, "go.mod"))).toBe(false);
    } finally {
      clearTimeout(fallback);
    }
  });

  test("a pre-aborted signal rejects before making any request", async () => {
    responses.set(path, () => new Response(buildTarGz(good)));
    const ac = new AbortController();
    ac.abort();
    await expect(fetchSource(cfg(), ref, dest, ac.signal)).rejects.toThrow("source download aborted");
    expect(requests).toEqual([]);
  });

  const waitFor = async (condition: () => boolean, timeoutMs = 200) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  test("cancels the response body when the streaming download cap is exceeded", async () => {
    let cancelled = false;
    let served = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    responses.set(path, () => new Response(new ReadableStream({
      start(controller) {
        timer = setInterval(() => {
          served += 1;
          controller.enqueue(new Uint8Array(1024));
        }, 10);
      },
      cancel() {
        cancelled = true;
        if (timer) clearInterval(timer);
      },
    })));
    let atReject = 0;
    try {
      await expect(fetchSource(cfg(100), ref, dest)).rejects.toThrow("download limit");
      atReject = served;
      await waitFor(() => cancelled);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(cancelled).toBe(true);
      expect(served).toBe(atReject);
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  test("cancels the response body of a non-200 answer", async () => {
    let cancelled = false;
    responses.set(path, () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(16)); },
      cancel() { cancelled = true; },
    }), { status: 500 }));
    await expect(fetchSource(cfg(), ref, dest)).rejects.toThrow("HTTP 500");
    await waitFor(() => cancelled);
    expect(cancelled).toBe(true);
  });

  test("cancels the response body when the archive is not valid gzip", async () => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    responses.set(path, () => new Response(new ReadableStream({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new TextEncoder().encode("not a gzip archive")), 10);
      },
      cancel() {
        cancelled = true;
        if (timer) clearInterval(timer);
      },
    })));
    try {
      await expect(fetchSource(cfg(), ref, dest)).rejects.toThrow("not valid gzip");
      await waitFor(() => cancelled);
      expect(cancelled).toBe(true);
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  test("a budget signal aborts a slow download instead of waiting for it", async () => {
    responses.set(path, () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(buildTarGz(good))), 5000)) as unknown as Response);
    const started = performance.now();
    await expect(fetchArchive(cfg(), ref, dest, AbortSignal.timeout(50))).rejects.toThrow(/job budget/);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("a budget signal cancels a stalled response body", async () => {
    responses.set(path, () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x1f, 0x8b])); } })));
    const started = performance.now();
    await expect(fetchArchive(cfg(), ref, dest, AbortSignal.timeout(50))).rejects.toThrow(/job budget/);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("aborting the fetch signal rejects a stalled archive stream promptly through fetchSource", async () => {
    responses.set(path, () => new Response(new ReadableStream<Uint8Array>({ start() {} })));
    const controller = new AbortController();
    const started = performance.now();
    const pending = fetchSource(cfg(), ref, dest, controller.signal);
    await Bun.sleep(50);
    controller.abort();
    await expect(pending).rejects.toThrow("source download aborted");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// This error reaches the customer's report.
describe("a failed download through the runner's source proxy (issue #515)", () => {
  const PASSWORD = "hunter2";
  async function failure(proxy: Record<string, string>): Promise<string> {
    const script = `import { fetchArchive } from ${JSON.stringify(join(import.meta.dir, "../src/source.ts"))};
      await fetchArchive({ archiveBase: "https://source.invalid", limits: { maxArchiveBytes: 1, maxUnpackedBytes: 1, maxFileBytes: 1, maxEntries: 1 } }, { owner: "example", name: "demo", sha: "${SHA}" }, "/nonexistent").catch((e) => console.log(e.message));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...proxy }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return stdout + stderr;
  }

  for (const address of [`user%3A${PASSWORD}@proxy.invalid:1`, `http://user:${PASSWORD}@proxy.invalid:1`, `http://user:${PASSWORD}@127.0.0.1:1`, `http://user%3A${PASSWORD}%40proxy.invalid:1`, `${PASSWORD}@proxy.invalid:1`]) {
    test(`only the error's code is reported for ${address}`, async () => {
      const text = await failure({ HTTPS_PROXY: address });
      expect(text).toMatch(/^source download failed: \w+ \(withheld: the source proxy's address may hold a login\)\n$/);
      expect(text).not.toContain(PASSWORD);
    });
  }

  test("without a login in the proxy address the whole message is reported", async () => {
    for (const address of ["", "http://proxy.invalid:3128"]) expect(await failure({ HTTPS_PROXY: address })).toMatch(/^source download failed: (?!.*withheld).* .*\n$/);
  });
});
