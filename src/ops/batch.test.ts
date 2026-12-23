import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHA = "b".repeat(40);

function writeFixture(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

async function runBatch(dir: string, api: string, target: string, ...transport: string[]) {
  const auth = join(dir, "worker");
  writeFileSync(auth, "synthetic-worker", { mode: 0o600 });
  const proc = Bun.spawn([process.execPath, "--preload", api, join(import.meta.dir, "batch.ts"),
    "Example/Source", target, ...transport], {
    env: { ...process.env, OPENCI_TOKEN_FILE: auth },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000,
  });
  const [code, text, errors] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, text, errors };
}

test("a preassigned slot waits locally for a matching PR and runs it exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-slot-"));
  try {
    const auth = join(dir, "worker");
    writeFileSync(auth, "synthetic-worker", { mode: 0o600 });
    const api = join(dir, "api.mjs");
    writeFileSync(api, `
      import { strict as assert } from "node:assert";
      let claims = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(init.headers.authorization, "Bearer synthetic-worker");
        if (url.endsWith("/claim")) {
          assert.deepEqual(body, { repo: "Example/Source", prOnly: true });
          if (++claims === 1) return new Response(null, {status: 204});
          assert.equal(claims, 2);
          return Response.json({id:"test-run", repo:body.repo, sha:"b".repeat(40), timeoutSec:30, lease:"synthetic-lease"});
        }
        assert.ok(url.endsWith("/complete"));
        assert.deepEqual(body, {id:"test-run", lease:"synthetic-lease", status:"passed", log:"fixture"});
        return Response.json({ok:true});
      }`);
    const transport = join(dir, "transport.mjs");
    writeFileSync(transport, `
      import { strict as assert } from "node:assert";
      const cmd = process.argv.at(-1);
      assert.ok(cmd.includes("src/batch.ts 'Example/Source' '" + "b".repeat(40) + "' '30'"));
      assert.ok(!cmd.includes("synthetic-"));
      console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
    const proc = Bun.spawn([process.execPath, "--preload", api, join(import.meta.dir, "batch.ts"),
      "Example/Source", "--next-pr", process.execPath, transport], {
      env: { ...process.env, OPENCI_TOKEN_FILE: auth },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12000,
    });
    const [code, text, errors] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(text.trim()).toBe("test-run passed");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

test("accepts server-advertised timeout budgets of 600, 3600 and 10800 seconds", async () => {
  for (const timeoutSec of [600, 3600, 10800]) {
    const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
    try {
      const api = writeFixture(dir, "api.mjs", `
        import { strict as assert } from "node:assert";
        globalThis.fetch = async (url, init) => {
          const body = JSON.parse(init.body);
          if (url.endsWith("/claim")) {
            return Response.json({id:"timeout-${timeoutSec}", repo:body.repo, sha:"${SHA}", timeoutSec:${timeoutSec}, lease:"synthetic-lease"});
          }
          assert.ok(url.endsWith("/complete"));
          assert.deepEqual(body, {id:"timeout-${timeoutSec}", lease:"synthetic-lease", status:"passed", log:"fixture"});
          return Response.json({ok:true});
        }`);
      const transport = writeFixture(dir, "transport.mjs", `
        import { strict as assert } from "node:assert";
        const cmd = process.argv.at(-1);
        assert.ok(cmd.includes("'${SHA}' '${timeoutSec}'"));
        assert.match(cmd, /env -i .*OPENCI_MAX_TIMEOUT_SEC=10800/);
        console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
      const { code, text, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
      expect(errors).toBe("");
      expect(code).toBe(0);
      expect(text.trim()).toBe(`timeout-${timeoutSec} passed`);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }
}, 20000);

test("rejects a claim above the server-advertised timeout budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const completed = join(dir, "complete.json");
    const spawned = join(dir, "spawned");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"over-cap", repo:body.repo, sha:"${SHA}", timeoutSec:10801, lease:"synthetic-lease"});
        }
        assert.ok(url.endsWith("/complete"));
        writeFileSync(${JSON.stringify(completed)}, JSON.stringify(body));
        return Response.json({ok:true});
      }`);
    const transport = writeFixture(dir, "transport.mjs", `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(spawned)}, "spawned");`);
    const { code, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
    expect(code).not.toBe(0);
    expect(errors).toContain("배치 전달 실패");
    expect(JSON.parse(readFileSync(completed, "utf8"))).toEqual({id:"over-cap", lease:"synthetic-lease", status:"error", log:"No matching approved batch capacity."});
    expect(existsSync(spawned)).toBe(false);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

test("retries transient completion failures and delivers the passed verdict", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const count = join(dir, "completes");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      let completes = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"test-run", repo:body.repo, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
        }
        assert.ok(url.endsWith("/complete"));
        assert.deepEqual(body, {id:"test-run", lease:"synthetic-lease", status:"passed", log:"fixture"});
        writeFileSync(${JSON.stringify(count)}, String(++completes));
        if (completes === 1) return new Response(null, {status:503});
        return Response.json({ok:true});
      }`);
    const transport = writeFixture(dir, "transport.mjs", `console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
    const { code, text, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(text.trim()).toBe("test-run passed");
    expect(readFileSync(count, "utf8")).toBe("2");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

test("does not retry a 4xx completion failure (lease lost)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const count = join(dir, "completes");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      let completes = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"test-run", repo:body.repo, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
        }
        assert.ok(url.endsWith("/complete"));
        assert.deepEqual(body, {id:"test-run", lease:"synthetic-lease", status:"passed", log:"fixture"});
        writeFileSync(${JSON.stringify(count)}, String(++completes));
        return new Response(null, {status:409});
      }`);
    const transport = writeFixture(dir, "transport.mjs", `console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
    const { code, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
    expect(code).not.toBe(0);
    expect(errors).toContain("배치 전달 실패");
    expect(readFileSync(count, "utf8")).toBe("1");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

// Shortens the 5s heartbeat timer inside the batch process so heartbeat tests stay fast and
// deterministic. The batch runner uses setInterval only for its heartbeat.
const FAST_HEARTBEAT = `
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => realSetInterval(fn, Math.min(ms, 50), ...args);`;

test("logs a transient heartbeat failure and keeps the running batch alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const completed = join(dir, "complete.json");
    const beats = join(dir, "heartbeats");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      ${FAST_HEARTBEAT}
      let heartbeats = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"test-run", repo:body.repo, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
        }
        if (url.endsWith("/heartbeat")) {
          const n = ++heartbeats;
          writeFileSync(${JSON.stringify(beats)}, String(n));
          if (n === 1) return new Response(null, {status:503});
          if (n === 2) throw new TypeError("network down");
          return Response.json({ok:true});
        }
        assert.ok(url.endsWith("/complete"));
        writeFileSync(${JSON.stringify(completed)}, JSON.stringify(body));
        return Response.json({ok:true});
      }`);
    const transport = writeFixture(dir, "transport.mjs", `
      const cmd = process.argv.at(-1) ?? "";
      if (cmd.includes("env -i")) {
        await Bun.sleep(400);
        console.log(JSON.stringify({status:"passed",log:"fixture"}));
      }`);
    const { code, text, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
    expect(code).toBe(0);
    expect(text.trim()).toBe("test-run passed");
    expect(errors).toContain("heartbeat failed: heartbeat returned HTTP 503");
    expect(errors).toContain("heartbeat failed: /internal/heartbeat request failed: network down");
    expect(Number(readFileSync(beats, "utf8"))).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(readFileSync(completed, "utf8"))).toEqual(
      {id:"test-run", lease:"synthetic-lease", status:"passed", log:"fixture"});
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

test("stops the running batch promptly when a heartbeat reports a lost lease (4xx)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const completed = join(dir, "complete.json");
    const finished = join(dir, "transport-finished");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      ${FAST_HEARTBEAT}
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"test-run", repo:body.repo, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
        }
        if (url.endsWith("/heartbeat")) return new Response(null, {status:409});
        assert.ok(url.endsWith("/complete"));
        writeFileSync(${JSON.stringify(completed)}, JSON.stringify(body));
        return new Response(null, {status:409});
      }`);
    const transport = writeFixture(dir, "transport.mjs", `
      import { writeFileSync } from "node:fs";
      const cmd = process.argv.at(-1) ?? "";
      if (!cmd.includes("env -i")) process.exit(0);
      await Bun.sleep(10000);
      writeFileSync(${JSON.stringify(finished)}, "finished");
      console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
    const started = Date.now();
    const { code, text, errors } = await runBatch(dir, api, SHA, process.execPath, transport);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(code).not.toBe(0);
    expect(text.trim()).toBe("");
    expect(errors).toContain("배치 전달 실패");
    expect(errors).not.toContain("heartbeat failed");
    expect(existsSync(finished)).toBe(false);
    expect(JSON.parse(readFileSync(completed, "utf8"))).toEqual(
      {id:"test-run", lease:"synthetic-lease", status:"error", log:"Batch interrupted or deadline reached."});
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

test("completes the claimed job as error when the transport fails to start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
  try {
    const count = join(dir, "completes");
    const api = writeFixture(dir, "api.mjs", `
      import { strict as assert } from "node:assert";
      import { writeFileSync } from "node:fs";
      let completes = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/claim")) {
          return Response.json({id:"test-run", repo:body.repo, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
        }
        assert.ok(url.endsWith("/complete"));
        assert.deepEqual(body, {id:"test-run", lease:"synthetic-lease", status:"error", log:"Batch transport failed to start."});
        writeFileSync(${JSON.stringify(count)}, String(++completes));
        return Response.json({ok:true});
      }`);
    const missing = join(dir, "missing-transport");
    const { code, errors } = await runBatch(dir, api, SHA, missing);
    expect(code).not.toBe(0);
    expect(errors).toContain("배치 전달 실패");
    expect(readFileSync(count, "utf8")).toBe("1");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 15000);

// Every place where the claimed job's result can still be lost to a signal. The first complete fails, so each case needs the retry.
const RESULT_AT_RISK: { name: string; when: "running" | "completing"; signals: NodeJS.Signals[]; status: string; repo?: string; noTransport?: boolean }[] = [
  { name: "SIGTERM while the verdict is retried", when: "completing", signals: ["SIGTERM"], status: "passed" },
  { name: "SIGINT while the verdict is retried", when: "completing", signals: ["SIGINT"], status: "passed" },
  { name: "SIGHUP while the verdict is retried", when: "completing", signals: ["SIGHUP"], status: "passed" },
  { name: "SIGTERM while a mismatched claim is reported", when: "completing", signals: ["SIGTERM"], status: "error", repo: "Other/Source" },
  { name: "SIGTERM while a transport start failure is reported", when: "completing", signals: ["SIGTERM"], status: "error", noTransport: true },
  { name: "a repeated SIGTERM while the job runs", when: "running", signals: ["SIGTERM", "SIGTERM"], status: "error" },
  { name: "SIGHUP while the job runs", when: "running", signals: ["SIGHUP"], status: "error" },
];
for (const c of RESULT_AT_RISK) {
  test(`${c.name} does not lose the result (#530)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-batch-"));
    try {
      const auth = join(dir, "worker");
      writeFileSync(auth, "synthetic-worker", { mode: 0o600 });
      const ready = join(dir, "ready");
      const signalled = join(dir, "signalled");
      const delivered = join(dir, "delivered");
      const stopped = join(dir, "stopped");
      // Removing the test's directory also ends the wait, so a failed case leaves no fixture running.
      const waitFor = (path: string) => `while (!existsSync(${JSON.stringify(path)}) && existsSync(${JSON.stringify(dir)})) await Bun.sleep(10);`;
      const api = writeFixture(dir, "api.mjs", `
        import { existsSync, writeFileSync } from "node:fs";
        let completes = 0;
        globalThis.fetch = async (url, init) => {
          const body = JSON.parse(init.body);
          if (url.endsWith("/claim")) {
            return Response.json({id:"test-run", repo:${JSON.stringify(c.repo ?? "Example/Source")}, sha:"${SHA}", timeoutSec:30, lease:"synthetic-lease"});
          }
          if (url.endsWith("/heartbeat")) return Response.json({ok:true});
          if (++completes === 1) {
            if (${c.when === "completing"}) {
              writeFileSync(${JSON.stringify(ready)}, "");
              ${waitFor(signalled)}
            }
            return new Response(null, {status:503});
          }
          writeFileSync(${JSON.stringify(delivered)}, body.status);
          return Response.json({ok:true});
        }`);
      const transport = writeFixture(dir, "transport.mjs", `
        import { existsSync, writeFileSync } from "node:fs";
        if (!process.argv.at(-1).includes("env -i")) {
          ${waitFor(signalled)}
          writeFileSync(${JSON.stringify(stopped)}, "");
          process.exit(0);
        }
        if (${c.when === "running"}) {
          writeFileSync(${JSON.stringify(ready)}, "");
          ${waitFor(stopped)}
        }
        console.log(JSON.stringify({status:"passed",log:"fixture"}));`);
      const command = c.noTransport ? [join(dir, "missing-transport")] : [process.execPath, transport];
      const proc = Bun.spawn([process.execPath, "--preload", api, join(import.meta.dir, "batch.ts"), "Example/Source", SHA, ...command], {
        env: { ...process.env, OPENCI_TOKEN_FILE: auth },
        stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 12000, killSignal: "SIGKILL",
      });
      while (!existsSync(ready) && proc.exitCode === null && proc.signalCode === null) await Bun.sleep(10);
      for (const signal of c.signals) {
        proc.kill(signal);
        await Bun.sleep(100); // Two equal signals sent at once are merged into one.
      }
      writeFileSync(signalled, "");
      await proc.exited;
      expect({ killedBy: proc.signalCode, delivered: existsSync(delivered) && readFileSync(delivered, "utf8") }).toEqual({ killedBy: null, delivered: c.status });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }, 15000);
}
