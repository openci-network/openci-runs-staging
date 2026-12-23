import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_LAYOUT } from "../src/batch-job.ts";
import { CommandError, parseOpenciYml } from "../src/command.ts";
import type { Config } from "../src/config.ts";
import { runJob, toJobResult, withNote } from "../src/job.ts";
import { buildTarGz } from "./helpers/tar.ts";

// server/activity.ts (feat/api-tokens-runs) reads a runner note with /^\[openci-runner\] (.{1,200})$/; longer lines are dropped.
const SERVER_NOTE = /^\[openci-runner\] (.{1,200})$/;

describe("runner notes", () => {
  test("a long note is clipped to the line the server extracts", () => {
    const { status, log } = withNote("error", "", "x".repeat(300));
    expect(status).toBe("error");
    expect(log.trim()).toMatch(SERVER_NOTE);
  });

  test("a multi-line note stays on the single note line", () => {
    const { log } = withNote("error", "", "first line\nsecond line");
    expect(log).toBe("[openci-runner] first line\n");
  });

  test("the no-layout note starts with no-tests: and fits the server note line", () => {
    const { status, log } = withNote("error", "", NO_LAYOUT);
    expect(status).toBe("error");
    const note = SERVER_NOTE.exec(log.trim())?.[1];
    expect(note).toStartWith("no-tests:");
    expect(note).toContain(".openci.yml");
  });

  test("sandbox memory and nested-userns outcomes carry a limit marker; log text never does", () => {
    expect(toJobResult({ outcome: "memory", exitCode: null, log: "" }, 5, 1024)).toMatchObject({ status: "failed", limit: "memory" });
    expect(toJobResult({ outcome: "nested-userns", exitCode: 1, log: "bwrap: Creating new namespace failed: Operation not permitted\n" }, 5, 1024)).toMatchObject({
      status: "failed",
      limit: "nested-userns",
    });
    const log = 'FAIL: test_reports_oom - expected message "out of memory"\nunshare failed: Operation not permitted\n';
    expect(toJobResult({ outcome: "exited", exitCode: 1, log }, 5, 1024)).toEqual({ status: "failed", log });
  });

  test("a rejected .openci.yml with many unknown keys is still a server-readable note", () => {
    const keys = Array.from({ length: 25 }, (_, i) => `option_${i}: 1`).join("\n");
    let message = "";
    try {
      parseOpenciYml(`command: true\n${keys}\n`);
    } catch (e) {
      expect(e).toBeInstanceOf(CommandError);
      message = (e as Error).message;
    }
    expect(message).toContain("unsupported keys");
    const note = SERVER_NOTE.exec(withNote("error", "", message).log.trim())?.[1];
    expect(note).toStartWith(".openci.yml has unsupported keys:");
  });

  test("issue #161: a clip that lands inside a surrogate pair backs off to a code point boundary", () => {
    const { status, log } = withNote("error", "", "x".repeat(198) + "😀" + "y");
    expect(status).toBe("error");
    expect(log.isWellFormed()).toBe(true);
    expect(log).not.toContain("\uFFFD");
    const note = SERVER_NOTE.exec(log.trim())?.[1];
    expect(note).toBe(`${"x".repeat(198)}…`);
    expect(note).toEndWith("x…");
  });
});

describe("runJob abort during the source download", () => {
  test("a signal aborted mid-download ends the job promptly without waiting for the archive", async () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567";
    const tar = buildTarGz([{ name: `demo-${SHA}/` }, { name: `demo-${SHA}/go.mod`, data: "module x\n" }]);
    const ac = new AbortController();
    let pulls = 0;
    let pullsAtAbort = 0;
    let abortedAt = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(
          new ReadableStream<Uint8Array>({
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
          }),
        );
      },
    });
    const root = mkdtempSync(join(tmpdir(), "openci-job-abort-"));
    const workDir = join(root, "work");
    mkdirSync(workDir, { mode: 0o700 });
    const bwrapPath = join(root, "bwrap");
    writeFileSync(bwrapPath, "#!/bin/sh\nexit 1\n");
    chmodSync(bwrapPath, 0o755);
    // Fallback in case the download never starts pulling chunks.
    const fallback = setTimeout(() => {
      if (!ac.signal.aborted) {
        abortedAt = Date.now();
        ac.abort();
      }
    }, 2000);
    const started = Date.now();
    try {
      const cfg: Config = {
        apiBase: "https://api.example",
        token: "t",
        allowlist: new Set(["example/demo"]),
        goRoot: root,
        bwrapPath,
        prlimitPath: "/usr/bin/prlimit",
        workDir,
        archiveBase: `http://127.0.0.1:${server.port}`,
        heartbeatSec: 1,
        limits: { maxArchiveBytes: 1e6, maxUnpackedBytes: 1e6, maxFileBytes: 1e6, maxEntries: 100, maxTimeoutSec: 60, memoryBytes: 1e9, maxProcs: 64, maxLogBytes: 4096, tmpBytes: 1e6, cpus: 1 },
      };
      const result = await runJob(cfg, { id: "r1", lease: "lease-1234567890", repo: "example/demo", sha: SHA, timeoutSec: 5 }, ac.signal);
      expect(pullsAtAbort).toBe(1);
      expect(abortedAt).toBeGreaterThan(started);
      expect(Date.now() - started).toBeLessThan(600);
      expect(result.status).toBe("error");
      expect(result.log).toBe("[openci-runner] source download aborted\n");
      // Bun's fetch may prefetch one chunk ahead when the first one is enqueued; the rest never arrive.
      expect(pulls).toBeLessThanOrEqual(pullsAtAbort + 1);
    } finally {
      clearTimeout(fallback);
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
