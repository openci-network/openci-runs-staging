import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEEDS_BIGGER, outOfMemory } from "../runner/src/batch-job.ts";
import { loadConfig } from "./config";
import { account } from "./credits";
import { openDb } from "./db";
import { DispatchGitHub } from "./dispatch-github";
import { FishLedger } from "./fish-ledger";
import { Pump } from "./fish-pump";
import { DISPATCH_REPO, marketSnapshot, spendPolicy } from "./fishbowl";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const RATE = 2;
const REPORT = join(import.meta.dir, "../dispatch/public/openci/report.mjs");
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

/** Runs the real report script on the runner's result line, as the workflow does. */
function runnerReport(result: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "openci-chain-"));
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

test("a memory-limit run bills its seconds end to end while the run stays an error", async () => {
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
  const runId = opened.run.id;
  const ledger = new FishLedger(db, store, now);

  // 1. Runner classifies the sandbox memory watchdog result, preserving the billable limit marker.
  const runnerResult = outOfMemory({ status: "failed", log: "g++: fatal error: Killed signal terminated program cc1plus\n", limit: "memory" });
  expect(runnerResult).toMatchObject({ status: "error", limit: "memory" });
  // 2. The workflow report script turns it into the real OPENCI_REPORT marker.
  const marker = runnerReport(runnerResult);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const TOKEN = "ghs_installtokenvalue1234567890";
  const API = "https://api.github.com/repos/openci-network/openci-runs";
  const BLOB = "https://productionresultssa1.blob.core.windows.net/actions-results/job.log?sig=abc";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let phase: "queued" | "running" | "completed" = "queued";
  const routes: Record<string, () => Response> = {
    "POST https://api.github.com/app/installations/7/access_tokens": () =>
      json({ token: TOKEN, repositories: [{ full_name: "openci-network/openci-runs" }] }, 201),
    [`GET ${API}/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&exclude_pull_requests=true&per_page=50`]: () => json({
      workflow_runs: [{ id: 40, display_title: `OpenCI ${runId}`, event: "workflow_dispatch", head_branch: "main", run_attempt: 1,
        status: phase === "completed" ? "completed" : "in_progress", conclusion: phase === "completed" ? "failure" : null,
        repository: { full_name: "openci-network/openci-runs" } }],
    }),
    [`GET ${API}/actions/runs/40/attempts/1/jobs?per_page=100`]: () => json({
      jobs: [{ id: 41, name: "OpenCI", run_id: 40, run_attempt: 1,
        status: phase === "completed" ? "completed" : "in_progress", conclusion: phase === "completed" ? "failure" : null }],
    }),
    [`GET ${API}/actions/jobs/41/logs`]: () => phase === "completed"
      ? new Response(null, { status: 302, headers: { Location: BLOB } })
      : new Response("Not Found", { status: 404 }),
    [`GET ${BLOB}`]: () => new Response(`2026-12-21T00:00:00.0000000Z ${marker}\n`, { status: 200 }),
  };
  const dispatcher = new DispatchGitHub({
    appId: "123", installationId: 7, privateKey,
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) =>
      (routes[`${init?.method ?? "GET"} ${String(input)}`] ?? (() => json({ message: "unrouted" }, 404)))()) as typeof fetch,
  });

  const policy = spendPolicy({});
  const market = {
    jobs: [] as Record<string, unknown>[],
    runners: [{ online: true, tier: "open", rate_uusd_per_sec: RATE, usd_per_hour: RATE * 0.0036 }],
    repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app",
      conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
  };
  const pump = new Pump(ledger, {
    buyer: { policy, market: async () => marketSnapshot(market, policy), order: async () => null, stop: async () => {} },
    github: {
      dispatch: async () => true,
      lookup: async () => ({ find: id => dispatcher.find(id) }),
      cancel: async () => {},
    },
    visible: async () => true,
    stopped: () => false,
  }, now);

  const job = {
    repo: DISPATCH_REPO, id: "16", run_id: "40", github_job_id: "41", listing: "supplier-private",
    status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: time,
  };

  await pump.tick();
  expect(ledger.pending().map(t => t.id)).toEqual([runId]);
  phase = "running";
  market.jobs = [job];
  await pump.tick();
  expect(store.get(runId, user)?.status).toBe("running");

  time += 41_000;
  phase = "completed";
  market.jobs = [{ ...job, status: "done", seconds: 41, runner_ended_at: job.runner_started_at + 41_000,
    conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
  // 3. DispatchGitHub reads the real marker from the mocked job log, 4. the pump settles the order,
  // 5. the ledger records tests_ran and credits charge the seconds once.
  await pump.tick();

  expect(db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(runId))
    .toMatchObject({ status: "error", log: expect.stringContaining(NEEDS_BIGGER) });
  expect(db.query<{ tests_ran: number; seconds: number }, [string]>(
    "SELECT tests_ran, seconds FROM fish_orders WHERE run_id = ?").get(runId)).toEqual({ tests_ran: 1, seconds: 41 });
  expect(account(db, user, store.credits)).toMatchObject({ spent: 41, balance: -41 });
});
