import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { originalTmpdir, runScratchRoot, scratchDir } from "../../test-support/scratch.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PRELOAD = join(REPO_ROOT, "test-support/preload.ts");
const SCRATCH_MODULE = pathToFileURL(join(REPO_ROOT, "test-support/scratch.ts")).href;

async function waitFor(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** A tiny bun test project whose bunfig uses this repository's preload, plus a path to an initially empty TMPDIR. */
function fixture(work: string, name: string, source: string): { dir: string; tmp: string } {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(PRELOAD)}]\n`);
  writeFileSync(join(dir, "case.test.ts"), source);
  const tmp = join(work, `${name}-tmp`);
  mkdirSync(tmp);
  return { dir, tmp };
}

function spawnTest(dir: string, tmp: string, args: string[], env: Record<string, string> = {}) {
  return Bun.spawn([process.execPath, "test", ...args], {
    cwd: dir,
    env: { ...process.env, TMPDIR: tmp, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function runTest(dir: string, tmp: string, args: string[] = [], env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const proc = spawnTest(dir, tmp, args, env);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: `${stdout}${stderr}` };
}

function spawnScript(work: string, tmp: string, script: string, args: string[]) {
  return Bun.spawn([process.execPath, "run", script, ...args], {
    cwd: work,
    env: { ...process.env, TMPDIR: tmp },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** The parent run scratch is removed when the test run ends along with every fixture created below it. */

const CREATE_TEMP = `
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
function create(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, "payload.txt"), prefix);
  return dir;
}
`;

describe("test scratch cleanup", () => {
  test("the preload gives this test process a private run root inside the original TMPDIR", () => {
    const root = runScratchRoot();
    expect(process.env.TMPDIR).toBe(root);
    expect(tmpdir()).toBe(root);
    expect(basename(root).startsWith("openci-test-run-")).toBe(true);
    expect(root.startsWith(originalTmpdir())).toBe(true);
  });

  test("a passing run leaves its TMPDIR empty and keeps unrelated files", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const { dir, tmp } = fixture(
      work,
      "pass",
      `${CREATE_TEMP}
import { test, expect } from "bun:test";
test("creates a temporary directory", () => {
  create("fixture-pass-");
  expect(1).toBe(1);
});
`,
    );
    writeFileSync(join(tmp, "keep.txt"), "not ours");
    const run = await runTest(dir, tmp, ["case.test.ts"]);
    expect(run.code).toBe(0);
    expect(readdirSync(tmp)).toEqual(["keep.txt"]);
    expect(readFileSync(join(tmp, "keep.txt"), "utf8")).toBe("not ours");
  });

  test("a run across several files cleans once after the last file", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const { dir, tmp } = fixture(
      work,
      "multi",
      `${CREATE_TEMP}
import { test, expect } from "bun:test";
test("first file", () => {
  create("fixture-multi-a-");
  expect(1).toBe(1);
});
`,
    );
    writeFileSync(
      join(dir, "other.test.ts"),
      `${CREATE_TEMP}
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
test("second file still has its scratch", () => {
  const created = create("fixture-multi-b-");
  expect(existsSync(created)).toBe(true);
});
`,
    );
    const run = await runTest(dir, tmp, ["case.test.ts", "other.test.ts"]);
    expect(run.code).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("a failing run leaves its TMPDIR empty", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const { dir, tmp } = fixture(
      work,
      "fail",
      `${CREATE_TEMP}
import { test, expect } from "bun:test";
test("fails after creating a temporary directory", () => {
  create("fixture-fail-");
  expect(1).toBe(2);
});
`,
    );
    const run = await runTest(dir, tmp, ["case.test.ts"]);
    expect(run.code).not.toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("a run with read-only files and directories is removed", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const { dir, tmp } = fixture(
      work,
      "readonly",
      `
import { test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("leaves a locked tree", () => {
  const root = mkdtempSync(join(tmpdir(), "fixture-ro-"));
  const locked = join(root, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "file.txt"), "x");
  chmodSync(join(locked, "file.txt"), 0o400);
  chmodSync(locked, 0o500);
});
`,
    );
    const run = await runTest(dir, tmp, ["case.test.ts"]);
    expect(run.code).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
  });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    test(`${signal} removes the run scratch and exits ${code}`, async () => {
      const work = scratchDir("openci-scratch-cleanup-");
      const ready = join(work, `ready-${signal}`);
      const { dir, tmp } = fixture(
        work,
        `signal-${signal}`,
        `${CREATE_TEMP}
import { test } from "bun:test";
test("waits for a signal", async () => {
  const created = create("fixture-signal-");
  writeFileSync(process.env.READY_FILE as string, created);
  await Bun.sleep(20000);
});
`,
      );
      const proc = spawnTest(dir, tmp, ["case.test.ts"], { READY_FILE: ready });
      await waitFor(() => existsSync(ready) && readdirSync(tmp).length > 0, "the child's scratch");
      proc.kill(signal);
      const exitCode = await proc.exited;
      await proc.stdout.cancel().catch(() => {});
      await proc.stderr.cancel().catch(() => {});
      expect(exitCode).toBe(code);
      expect(readdirSync(tmp)).toEqual([]);
    });
  }

  test("a signal cleans up even while a child process is still writing into the scratch", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const ready = join(work, "ready-busy");
    const { dir, tmp } = fixture(
      work,
      "busy-signal",
      `
import { test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("waits with a busy child", async () => {
  const created = mkdtempSync(join(tmpdir(), "fixture-busy-"));
  const script = 'while true; do date +%s > "$1/beat" 2>/dev/null || true; sleep 0.01; done';
  Bun.spawn(["bash", "-c", script, "busy", created], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  writeFileSync(process.env.READY_FILE as string, created);
  await Bun.sleep(20000);
});
`,
    );
    const proc = spawnTest(dir, tmp, ["case.test.ts"], { READY_FILE: ready });
    await waitFor(() => existsSync(ready) && existsSync(join(readFileSync(ready, "utf8"), "beat")), "the busy child to write");
    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    await proc.stdout.cancel().catch(() => {});
    await proc.stderr.cancel().catch(() => {});
    expect(exitCode).toBe(143);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("concurrent runs in one TMPDIR keep each other's files and clean up together", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const { dir, tmp } = fixture(
      work,
      "concurrent",
      `
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("holds its scratch until released", async () => {
  const created = mkdtempSync(join(tmpdir(), "fixture-concurrent-"));
  writeFileSync(join(created, "payload.txt"), process.env.WHO as string);
  writeFileSync(process.env.READY_FILE as string, created);
  const deadline = Date.now() + 4000;
  while (!existsSync(process.env.RELEASE_FILE as string) && Date.now() < deadline) await Bun.sleep(10);
  expect(readFileSync(join(created, "payload.txt"), "utf8")).toBe(process.env.WHO as string);
});
`,
    );
    writeFileSync(join(tmp, "keep.txt"), "not ours");
    const runs = ["one", "two"].map((who) => ({
      who,
      ready: join(work, `ready-${who}`),
      release: join(work, `release-${who}`),
      proc: spawnTest(dir, tmp, ["case.test.ts"], { WHO: who, READY_FILE: join(work, `ready-${who}`), RELEASE_FILE: join(work, `release-${who}`) }),
    }));
    await waitFor(() => runs.every((r) => existsSync(r.ready)), "both runs to start");
    const roots = readdirSync(tmp).filter((name) => name.startsWith("openci-test-run-"));
    expect(roots.length).toBe(2);
    for (const run of runs) {
      const created = readFileSync(run.ready, "utf8");
      expect(existsSync(created)).toBe(true);
      expect(readFileSync(join(created, "payload.txt"), "utf8")).toBe(run.who);
    }
    const exited = runs.map((r) => r.proc.exited);
    for (const run of runs) writeFileSync(run.release, "go");
    expect(await Promise.all(exited)).toEqual([0, 0]);
    expect(readdirSync(tmp)).toEqual(["keep.txt"]);
  });

  test("concurrent processes build large shared scratch once and remove it after the last one", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const tmp = join(work, "shared-tmp");
    mkdirSync(tmp);
    const script = join(work, "shared-script.ts");
    writeFileSync(
      script,
      `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestScratch, sharedEntry } from ${JSON.stringify(SCRATCH_MODULE)};
const [key, counter, ready, go, out] = process.argv.slice(2) as [string, string, string, string, string];
try {
  writeFileSync(ready, "1");
  while (!existsSync(go)) await Bun.sleep(5);
  const entry = await sharedEntry(key, async (staging) => {
    appendFileSync(counter, process.pid + "\\n");
    writeFileSync(join(staging, "big.bin"), "payload");
    await Bun.sleep(150);
  });
  writeFileSync(out, JSON.stringify({ entry, has: existsSync(join(entry, "big.bin")) }));
} finally {
  cleanupTestScratch();
}
`,
    );
    const counter = join(work, "builds.log");
    const runs = ["a", "b"].map((id) => ({
      out: join(work, `out-${id}.json`),
      proc: spawnScript(work, tmp, script, ["fixture-shared-key", counter, join(work, `ready-${id}`), join(work, "go"), join(work, `out-${id}.json`)]),
    }));
    await waitFor(() => runs.every((_, i) => existsSync(join(work, `ready-${["a", "b"][i]}`))), "both scripts");
    writeFileSync(join(work, "go"), "1");
    expect(await Promise.all(runs.map((r) => r.proc.exited))).toEqual([0, 0]);
    const results = runs.map((r) => JSON.parse(readFileSync(r.out, "utf8")) as { entry: string; has: boolean });
    expect(results[0]?.entry).toBe(results[1]?.entry as string);
    expect(results.map((r) => r.has)).toEqual([true, true]);
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("a dead process's stuck lease and build lock do not block or leak", async () => {
    const work = scratchDir("openci-scratch-cleanup-");
    const tmp = join(work, "stale-tmp");
    mkdirSync(tmp);
    const shared = join(tmp, `openci-test-shared-${process.getuid?.() ?? 0}`);
    mkdirSync(join(shared, "leases"), { recursive: true });
    mkdirSync(join(shared, "entries"), { recursive: true });
    mkdirSync(join(shared, "build-fixture-stale-key.lock"), { recursive: true });
    writeFileSync(join(shared, "build-fixture-stale-key.lock", "owner"), "999999-1");
    writeFileSync(join(shared, "leases", "999999-1.lease"), "999999-1");
    const script = join(work, "stale-script.ts");
    writeFileSync(
      script,
      `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestScratch, sharedEntry } from ${JSON.stringify(SCRATCH_MODULE)};
try {
  const entry = await sharedEntry("fixture-stale-key", (staging) => {
    writeFileSync(join(staging, "built.txt"), "ok");
  });
  console.log(JSON.stringify({ entry, has: existsSync(join(entry, "built.txt")) }));
} finally {
  cleanupTestScratch();
}
`,
    );
    const proc = spawnScript(work, tmp, script, []);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect((JSON.parse(stdout.trim()) as { has: boolean }).has).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  });
});
