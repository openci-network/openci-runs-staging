import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { activity } from "./activity";
import { account } from "./credits";
import { openDb } from "./db";
import { DispatchGitHub } from "./dispatch-github";
import { FishLedger } from "./fish-ledger";
import { Pump } from "./fish-pump";
import { DISPATCH_REPO, marketSnapshot, spendPolicy } from "./fishbowl";
import { Store } from "./store";
import { DISK_FILLED } from "../runner/src/batch-job.ts";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const RATE = 2;
const REPORT = join(import.meta.dir, "../dispatch/public/openci/report.mjs");
const DISK_NOTE = `[openci-runner] ${DISK_FILLED}\n`;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

/** Runs the real report script on the runner's result line, as the workflow does. */
function runnerReport(result: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "openci-disk-chain-"));
  try {
    const path = join(dir, "result.json");
    writeFileSync(path, `${JSON.stringify(result)}\n`);
    const proc = Bun.spawnSync([process.execPath, REPORT, path], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(1);
    const line = proc.stdout.toString().trimEnd();
    expect(line.startsWith("OPENCI_REPORT:")).toBe(true);
    return line;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type FakeRun = { runId: string; ghRun: number; ghJob: number; phase: "queued" | "running" | "completed"; conclusion: string; log: string; label: string; startedAt: number };

function chain() {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const store = new Store(db, settings, now);
  const user = store.upsertUser("chain@local.test", 1);
  const repo = { id: 22, installationId: 77, fullName: "Example/kit", defaultBranch: "main" };
  store.enableRepo(repo, user);
  const opened = store.enqueue({ repo: store.getRepo(22)!, sha: "a".repeat(40), pr: null, userId: user });
  if (!opened.ok) throw new Error(opened.message);
  const firstRunId = opened.run.id;
  const ledger = new FishLedger(db, store, now);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const TOKEN = "ghs_installtokenvalue1234567890";
  const API = "https://api.github.com/repos/openci-network/openci-runs";
  const fake = new Map<string, FakeRun>();
  const dispatched: { runId: string; label: string }[] = [];
  const visibilities: (string | undefined)[] = [];
  let nextId = 40;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    if (method === "POST" && url === "https://api.github.com/app/installations/7/access_tokens") {
      return json({ token: TOKEN, repositories: [{ full_name: "openci-network/openci-runs" }] }, 201);
    }
    if (method === "POST" && url === `${API}/actions/workflows/ci.yml/dispatches`) {
      const body = JSON.parse(String(init?.body)) as { inputs: Record<string, string> };
      const runId = body.inputs.run_id!;
      const id = nextId++;
      fake.set(runId, { runId, ghRun: id, ghJob: id + 1, phase: "queued", conclusion: "failure", log: "", label: body.inputs.runner_label ?? "", startedAt: 0 });
      dispatched.push({ runId, label: body.inputs.runner_label ?? "" });
      visibilities.push(body.inputs.visibility);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url.startsWith(`${API}/actions/workflows/ci.yml/runs?`)) {
      return json({
        workflow_runs: [...fake.values()].map((entry) => ({
          id: entry.ghRun, display_title: `OpenCI ${entry.runId}`, event: "workflow_dispatch", head_branch: "main", run_attempt: 1,
          status: entry.phase === "completed" ? "completed" : "in_progress", conclusion: entry.phase === "completed" ? entry.conclusion : null,
          repository: { full_name: "openci-network/openci-runs" },
        })),
      });
    }
    const jobs = new RegExp(`^${API}/actions/runs/(\\d+)/attempts/1/jobs\\?per_page=100$`).exec(url);
    if (method === "GET" && jobs) {
      const entry = [...fake.values()].find((item) => item.ghRun === Number(jobs[1]));
      if (!entry) return json({ message: "unrouted" }, 404);
      return json({
        jobs: [{
          id: entry.ghJob, name: "OpenCI", run_id: entry.ghRun, run_attempt: 1,
          status: entry.phase === "completed" ? "completed" : "in_progress", conclusion: entry.phase === "completed" ? entry.conclusion : null,
        }],
      });
    }
    const logs = new RegExp(`^${API}/actions/jobs/(\\d+)/logs$`).exec(url);
    if (method === "GET" && logs) {
      const entry = [...fake.values()].find((item) => item.ghJob === Number(logs[1]));
      if (!entry) return new Response("Not Found", { status: 404 });
      return new Response(entry.phase === "completed" ? `2026-12-22T00:00:00.0000000Z ${entry.log}\n` : "Not Found", { status: entry.phase === "completed" ? 200 : 404 });
    }
    if (method === "POST" && url.endsWith("/cancel")) return new Response(null, { status: 202 });
    return json({ message: "unrouted" }, 404);
  }) as typeof fetch;
  const dispatcher = new DispatchGitHub({ appId: "123", installationId: 7, privateKey, fetchFn });
  const policy = spendPolicy({});
  const market = {
    jobs: [] as Record<string, unknown>[],
    runners: [{ online: true, tier: "open", rate_uusd_per_sec: RATE, usd_per_hour: RATE * 0.0036 }],
    repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app",
      conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
  };
  const pump = new Pump(ledger, {
    buyer: { policy, market: async () => marketSnapshot(market, policy), order: async () => null, stop: async () => {} },
    github: dispatcher,
    visible: async () => true,
    stopped: () => false,
    biggerLabel: "big-disk",
  }, now);
  const startRun = async (runId: string) => {
    const entry = fake.get(runId)!;
    entry.phase = "running";
    entry.startedAt = time;
    market.jobs = [{ repo: DISPATCH_REPO, id: String(entry.ghRun), run_id: String(entry.ghRun), github_job_id: String(entry.ghJob),
      listing: "supplier-private", status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: entry.startedAt }];
    await pump.tick();
  };
  const finishRun = async (runId: string, conclusion: "failure" | "success", log: string) => {
    const entry = fake.get(runId)!;
    entry.phase = "completed";
    entry.conclusion = conclusion;
    entry.log = log;
    time += 30_000;
    market.jobs = [{ repo: DISPATCH_REPO, id: String(entry.ghRun), run_id: String(entry.ghRun), github_job_id: String(entry.ghJob),
      listing: "supplier-private", status: "done", tier: "open", seconds: 30, runner_started_at: entry.startedAt, runner_ended_at: time,
      conclusion, charged_uusd: 30, seller_earning_uusd: 0 }];
    await pump.tick();
  };
  return { db, store, ledger, user, pump, fake, dispatched, visibilities, policy, firstRunId, startRun, finishRun, now: () => time, advance: (ms: number) => { time += ms; } };
}

test("a disk note in raw job output outside the runner signed report neither retries nor charges", async () => {
  const c = chain();
  await c.pump.tick();
  expect(c.dispatched).toHaveLength(1);
  expect(c.dispatched[0]?.label).toBe("");
  await c.startRun(c.firstRunId);
  await c.finishRun(c.firstRunId, "failure", DISK_NOTE.trim());
  expect(c.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(c.firstRunId)?.status).toBe("error");
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
  expect(c.db.query<{ disk_billed: number; tests_ran: number }, [string]>("SELECT disk_billed, tests_ran FROM fish_orders WHERE run_id = ?").get(c.firstRunId)).toEqual({ disk_billed: 0, tests_ran: 0 });
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 0, balance: 0 });
});

test("a signed disk-shortage report is free once, retried once on the bigger runner, then billed once even when it runs out of disk again", async () => {
  const c = chain();
  const marker = runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` });
  await c.pump.tick();
  expect(c.dispatched).toEqual([{ runId: c.firstRunId, label: "" }]);
  await c.startRun(c.firstRunId);
  await c.finishRun(c.firstRunId, "failure", marker);
  const retryId = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(c.firstRunId)?.id;
  expect(retryId).toBeString();
  expect(c.dispatched).toEqual([{ runId: c.firstRunId, label: "" }, { runId: retryId!, label: "big-disk" }]);
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 0, balance: 0 });
  expect(c.store.get(c.firstRunId, c.user)).toMatchObject({ status: "error", biggerNext: true });
  expect(c.store.get(c.firstRunId, c.user)?.billedSeconds).toBeUndefined();

  await c.startRun(retryId!);
  await c.finishRun(retryId!, "failure", marker);
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(c.db.query<{ disk_billed: number; tests_ran: number; bigger: number }, [string]>("SELECT disk_billed, tests_ran, bigger FROM fish_orders WHERE run_id = ?").get(retryId!)).toEqual({ disk_billed: 1, tests_ran: 0, bigger: 1 });
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 30, balance: -30 });
  expect(c.store.get(retryId!, c.user)).toMatchObject({ status: "error", billedSeconds: 30 });

  // Repeated ticks settle once: no third run, no double charge.
  await c.pump.tick();
  await c.pump.tick();
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(c.dispatched).toHaveLength(2);
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 30, balance: -30 });
});

const orderRow = (c: ReturnType<typeof chain>, id: string) =>
  c.db.query<{ disk_billed: number; bigger: number; not_public: number }, [string]>("SELECT disk_billed, bigger, not_public FROM fish_orders WHERE run_id = ?").get(id);
const otherRuns = (c: ReturnType<typeof chain>, known: string[]) =>
  c.db.query<{ id: string }, []>("SELECT id FROM runs").all().map((row) => row.id).filter((id) => !known.includes(id));

test("every order the server sends says public, on the normal and on the bigger runner, and is kept as public", async () => {
  const c = chain();
  await c.pump.tick();
  await c.startRun(c.firstRunId);
  await c.finishRun(c.firstRunId, "failure", runnerReport({ status: "error", log: DISK_NOTE }));
  const [retryId] = otherRuns(c, [c.firstRunId]);
  expect(c.visibilities).toEqual(["public", "public"]);
  expect(orderRow(c, c.firstRunId)).toMatchObject({ bigger: 0, not_public: 0 });
  expect(orderRow(c, retryId!)).toMatchObject({ bigger: 1, not_public: 0 });
});

test("the order remembers every visibility but public, and an order that was not sent forgets it", () => {
  for (const [visibility, kept] of [["public", 0], ["private", 1], ["unknown", 1], [undefined, 1]] as const) {
    const c = chain();
    const ticket = c.ledger.next()!;
    expect(c.ledger.reserve(ticket, c.policy, RATE, null, visibility)).not.toBeNull();
    expect(orderRow(c, ticket.id)?.not_public).toBe(kept);
    expect(c.ledger.pending()[0]?.not_public).toBe(kept);
    c.ledger.release(ticket.id);
    expect(orderRow(c, ticket.id)?.not_public).toBe(0);
    // Now the row exists already, as after waiting for capacity.
    expect(c.ledger.reserve(ticket, c.policy, RATE, null, visibility)).not.toBeNull();
    expect(orderRow(c, ticket.id)?.not_public).toBe(kept);
  }
});

test("only an order sent as public shows in the public activity list before its next visibility check", () => {
  for (const [visibility, shown] of [["public", 1], ["private", 0], ["unknown", 0], [undefined, 0]] as const) {
    const c = chain();
    const ticket = c.ledger.next()!;
    expect(c.ledger.reserve(ticket, c.policy, RATE, null, visibility)).not.toBeNull();
    c.db.run("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?", [c.now(), ticket.id]);
    c.db.run("UPDATE fish_orders SET state = 'running', runner = 'Open-0a1b2c', started_at = ?, last_seen = ? WHERE run_id = ?", [c.now(), c.now(), ticket.id]);
    expect(activity(c.db, c.now()).recent).toHaveLength(shown);
    // A check that finds the repository public shows it.
    c.ledger.visibility(ticket.id, "public");
    expect(activity(c.db, c.now()).recent).toHaveLength(1);
  }
});

// The server sends no such job yet: this is the rule that must hold before it does (#536).
test("a job that is not public is never charged for running out of its runner's memory, neither on the retry nor on a later run", async () => {
  const c = chain();
  const marker = runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` });
  const notPublic = (id: string) => c.db.run("UPDATE fish_orders SET not_public = 1 WHERE run_id = ?", [id]);
  await c.pump.tick();
  notPublic(c.firstRunId);
  await c.startRun(c.firstRunId);
  await c.finishRun(c.firstRunId, "failure", marker);
  const [retryId] = otherRuns(c, [c.firstRunId]);
  expect(c.dispatched.at(-1)).toEqual({ runId: retryId!, label: "big-disk" });
  notPublic(retryId!);
  await c.startRun(retryId!);
  await c.finishRun(retryId!, "failure", marker);
  // The retry is not repeated.
  expect(otherRuns(c, [c.firstRunId, retryId!])).toEqual([]);

  const later = c.store.enqueue({ repo: c.store.getRepo(22)!, sha: "b".repeat(40), pr: null, userId: c.user });
  if (!later.ok) throw new Error(later.message);
  await c.pump.tick();
  expect(c.dispatched.at(-1)).toEqual({ runId: later.run.id, label: "big-disk" });
  notPublic(later.run.id);
  await c.startRun(later.run.id);
  await c.finishRun(later.run.id, "failure", marker);

  for (const id of [c.firstRunId, retryId!, later.run.id]) {
    expect(orderRow(c, id)?.disk_billed).toBe(0);
    const run = c.store.get(id, c.user);
    expect(run?.status).toBe("error");
    expect(run?.billedSeconds).toBeUndefined();
    // "The next run is charged even if it runs out of disk" would be wrong here.
    expect(run?.biggerNext).toBeUndefined();
  }
  // The public list hides a run 90 s after its last visibility check; three runs took that long.
  c.db.run("UPDATE fish_orders SET public_until = ?", [c.now() + 90_000]);
  const shown = activity(c.db, c.now()).recent;
  expect(shown).toHaveLength(3);
  expect(shown.some((item) => item.biggerNext || item.billedSeconds)).toBe(false);
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 0, balance: 0 });
  // The time still counts toward the account's daily compute limit.
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM attempts").get()!.n).toBe(3);
});

test("a job that is not public is charged as any other when its tests finish on the bigger runner", async () => {
  const c = chain();
  await c.pump.tick();
  c.db.run("UPDATE fish_orders SET not_public = 1");
  await c.startRun(c.firstRunId);
  await c.finishRun(c.firstRunId, "failure", runnerReport({ status: "error", log: DISK_NOTE }));
  const [retryId] = otherRuns(c, [c.firstRunId]);
  c.db.run("UPDATE fish_orders SET not_public = 1");
  await c.startRun(retryId!);
  await c.finishRun(retryId!, "failure", runnerReport({ status: "failed", log: "1 test failed\n" }));
  expect(c.store.get(retryId!, c.user)?.status).toBe("failed");
  expect(account(c.db, c.user, c.store.credits)).toMatchObject({ spent: 30, balance: -30 });
});
