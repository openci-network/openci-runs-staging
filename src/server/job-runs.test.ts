import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "./config";
import { openDb, runJobKey } from "./db";
import { DispatchGitHub } from "./dispatch-github";
import { FishLedger, heldMsSql, openJobSql, type Ticket } from "./fish-ledger";
import { Pump } from "./fish-pump";
import { balanceSql } from "./credits";
import { DAY_MS, DISPATCH_REPO, marketSnapshot, spendPolicy } from "./fishbowl";
import { GitHubError } from "./github";
import { Store } from "./store";
import { DISK_FILLED } from "../runner/src/batch-job.ts";
import { Database } from "bun:sqlite";
import type { RunStatus } from "./types";
import { JitLedger } from "./jit-pump";
import { JitStore } from "./jit";

const BASE_ENV = {
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
};
const RATE = 2;
const REPORT = join(import.meta.dir, "../dispatch/public/openci/report.mjs");
const DISK_NOTE = `[openci-runner] ${DISK_FILLED}\n`;
const QUEUE_WAIT_LOG = "Runner did not start within the queue wait.";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const oldUserActiveSql = (user: string) => `((SELECT COUNT(*) FROM runs x LEFT JOIN fish_orders a ON a.run_id=x.id
    WHERE x.user_id=${user} AND a.payer IS NULL AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL)))
  + (SELECT COUNT(*) FROM fish_orders a JOIN runs x ON x.id=a.run_id WHERE a.payer=${user} AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL))))`;
const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function settings(extra: Record<string, string> = {}, overrides: Partial<Config> = {}): Config {
  const loaded = loadConfig({ ...BASE_ENV, ...extra });
  if (!loaded.ok) throw new Error("bad test configuration");
  return { ...loaded.config, ...overrides, limits: { ...loaded.config.limits, ...(overrides.limits ?? {}) } };
}

/** Runs the real report script on the runner's result line, as the workflow does. */
function runnerReport(result: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "openci-job-report-"));
  try {
    const path = join(dir, "result.json");
    writeFileSync(path, `${JSON.stringify(result)}\n`);
    const proc = Bun.spawnSync([process.execPath, REPORT, path], { stdout: "pipe", stderr: "pipe" });
    const line = proc.stdout.toString().trimEnd();
    expect(line.startsWith("OPENCI_REPORT:")).toBe(true);
    return line;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const scopeFor = (jobKey: string, tests = 3, jobKeyOverride?: string | null) => ({
  ran: "test", jobs: 1, total: 1, more: false, notRun: [], tests,
  ...(jobKeyOverride === null ? {} : { jobKey: jobKeyOverride ?? sha256(jobKey) }),
});

let runSeq = 0;
let createdSeq = 0;

function addPlan(db: Database, p: {
  repoId: number; sha: string; userId: number; pr?: number | null; event?: string; action?: string | null;
  baseRef?: string | null; headRef?: string | null; state?: string; createdAt?: number;
}): number {
  return db.query<{ id: number }, [number, string, number | null, number, string, string | null, string | null, string | null, string, number]>(
    `INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,action,base_ref,head_ref,state,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`,
  ).get(
    p.repoId, p.sha, p.pr ?? null, p.userId, p.event ?? "pull_request", p.action ?? "opened",
    p.baseRef ?? "main", p.headRef ?? "feature", p.state ?? "ready", p.createdAt ?? ++createdSeq,
  )!.id;
}

// Tests give the order of creation as small numbers: that many ms after an hour before the test clock starts, so no run counts as a day old.
const CREATED = 1_800_000_000_000 - 3_600_000;
const createdAt = (n: number) => n < CREATED ? CREATED + n : n;

function addJob(db: Database, j: {
  planId: number; repoId: number; repo: string; sha: string; userId: number; pr?: number | null;
  status?: RunStatus; createdAt?: number; runId?: string; workflowFile?: string; jobId?: string;
  matrix?: string; jobKey?: string; name?: string; needs?: string; skipReason?: string | null;
  attempt?: number; event?: string; tests?: number | null;
}): string {
  const runId = j.runId ?? `run-${++runSeq}`;
  const workflowFile = j.workflowFile ?? ".github/workflows/ci.yml";
  const jobId = j.jobId ?? "test";
  const matrix = j.matrix ?? "{}";
  const jobKey = j.jobKey ?? runJobKey(workflowFile, jobId, matrix);
  db.query(`INSERT INTO runs(id,repo_id,repo,sha,pr,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,?,'job')`)
    .run(runId, j.repoId, j.repo, j.sha, j.pr ?? null, j.userId, j.status ?? "queued", createdAt(j.createdAt ?? ++createdSeq));
  db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(runId, j.planId, workflowFile, jobId, matrix, j.name ?? jobId, j.needs ?? "[]", j.skipReason ?? null,
      jobKey, j.attempt ?? 1, j.event ?? "pull_request", j.tests ?? null);
  return runId;
}

const needsState = (db: Database, runId: string) =>
  db.query<{ needs_state: string | null }, [string]>("SELECT needs_state FROM run_jobs WHERE run_id = ?").get(runId)!.needs_state;

function seedNeedUsers(db: Database, users = 1) {
  for (let u = 1; u <= users; u += 1) {
    db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
    db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,100000,1,2,2)").run(u);
    db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)").run(u, `o/r${u}`, u);
  }
}

type FakeRun = {
  runId: string; ghRun: number; ghJob: number; phase: "queued" | "running" | "completed";
  conclusion: "success" | "failure"; log: string; startedAt: number | null; inputs: Record<string, string>;
};
type Dispatched = { runId: string; label: string; jobB64: string; inputs: Record<string, string> };

function chain(opts: { env?: Record<string, string>; config?: Partial<Config>; biggerLabel?: string | null; path?: string } = {}) {
  const db = openDb(opts.path ?? ":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const config = settings(opts.env ?? {}, opts.config ?? {});
  const store = new Store(db, config, now);
  const ledger = new FishLedger(db, store, now);
  const accounts: { id: number; repoId: number; repo: string }[] = [];
  function addAccount(n: number) {
    const id = store.upsertUser(`u${n}@local.test`, n);
    const repoId = 100 + n;
    const repo = `Example/r${n}`;
    store.enableRepo({ id: repoId, installationId: 77, fullName: repo, defaultBranch: "main" }, id);
    const account = { id, repoId, repo };
    accounts.push(account);
    return account;
  }
  const user = addAccount(1);
  const plan = (p: { sha: string; repoId?: number; userId?: number; pr?: number | null; event?: string; action?: string | null; baseRef?: string | null; headRef?: string | null; state?: string; createdAt?: number }) =>
    addPlan(db, { ...p, repoId: p.repoId ?? user.repoId, userId: p.userId ?? user.id });
  const job = (j: { planId: number; sha: string; repoId?: number; repo?: string; userId?: number; pr?: number | null; status?: RunStatus; createdAt?: number; runId?: string; workflowFile?: string; jobId?: string; matrix?: string; jobKey?: string; name?: string; needs?: string; skipReason?: string | null; attempt?: number; event?: string; tests?: number | null }) => {
    const repoId = j.repoId ?? user.repoId;
    const repo = j.repo ?? accounts.find((a) => a.repoId === repoId)?.repo ?? `Example/r${repoId - 100}`;
    return addJob(db, { ...j, repoId, repo, userId: j.userId ?? user.id });
  };
  const policy = spendPolicy({});
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const TOKEN = "ghs_installtokenvalue1234567890";
  const API = "https://api.github.com/repos/openci-network/openci-runs";
  const fake = new Map<string, FakeRun>();
  const marketJobs = new Map<string, Record<string, unknown>>();
  const dispatched: Dispatched[] = [];
  const cancelled: number[] = [];
  const extraListing: Record<string, unknown>[] = [];
  let nextId = 40;
  const market = {
    jobs: [] as Record<string, unknown>[],
    runners: [{ online: true, tier: "open", rate_uusd_per_sec: RATE, usd_per_hour: RATE * 0.0036 }],
    repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app",
      conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
  };
  const refreshMarket = () => { market.jobs = [...marketJobs.values()]; };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const runJson = (entry: FakeRun): Record<string, unknown> => ({
    id: entry.ghRun, display_title: `OpenCI ${entry.runId}`, event: "workflow_dispatch", head_branch: "main",
    run_attempt: 1, status: entry.phase === "completed" ? "completed" : "in_progress",
    conclusion: entry.phase === "completed" ? entry.conclusion : null,
    repository: { full_name: "openci-network/openci-runs" },
  });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    if (method === "POST" && url === "https://api.github.com/app/installations/7/access_tokens") {
      return json({ token: TOKEN, repositories: [{ full_name: "openci-network/openci-runs" }] }, 201);
    }
    if (method === "POST" && url === `${API}/actions/workflows/ci.yml/dispatches`) {
      const body = JSON.parse(String(init?.body)) as { inputs: Record<string, string> };
      const runId = body.inputs.run_id!;
      const id = nextId++;
      const entry: FakeRun = { runId, ghRun: id, ghJob: id + 1, phase: "queued", conclusion: "failure", log: "", startedAt: null, inputs: body.inputs };
      fake.set(runId, entry);
      dispatched.push({ runId, label: body.inputs.runner_label ?? "", jobB64: body.inputs.job_b64 ?? "", inputs: body.inputs });
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url.startsWith(`${API}/actions/workflows/ci.yml/runs?`)) {
      return json({ workflow_runs: [...fake.values()].map(runJson).concat(extraListing) });
    }
    const byId = new RegExp(`^${API}/actions/runs/(\\d+)$`).exec(url);
    if (method === "GET" && byId) {
      const entry = [...fake.values()].find((item) => item.ghRun === Number(byId[1]));
      return entry ? json(runJson(entry)) : json({ message: "Not Found" }, 404);
    }
    const jobs = new RegExp(`^${API}/actions/runs/(\\d+)/attempts/(\\d+)/jobs\\?per_page=100$`).exec(url);
    if (method === "GET" && jobs) {
      const entry = [...fake.values()].find((item) => item.ghRun === Number(jobs[1]));
      if (!entry) return json({ message: "unrouted" }, 404);
      return json({
        jobs: [{
          id: entry.ghJob, name: "OpenCI", run_id: entry.ghRun, run_attempt: Number(jobs[2]),
          status: entry.phase === "completed" ? "completed" : "in_progress",
          conclusion: entry.phase === "completed" ? entry.conclusion : null,
        }],
      });
    }
    const logs = new RegExp(`^${API}/actions/jobs/(\\d+)/logs$`).exec(url);
    if (method === "GET" && logs) {
      const entry = [...fake.values()].find((item) => item.ghJob === Number(logs[1]));
      if (!entry || entry.phase !== "completed") return new Response("Not Found", { status: 404 });
      return new Response(`2026-12-22T00:00:00.0000000Z ${entry.log}\n`, { status: 200 });
    }
    if (method === "POST" && url.endsWith("/cancel")) {
      const match = /\/actions\/runs\/(\d+)\/cancel$/.exec(url);
      if (match) cancelled.push(Number(match[1]));
      return new Response(null, { status: 202 });
    }
    return json({ message: "unrouted" }, 404);
  }) as typeof fetch;
  const dispatcher = new DispatchGitHub({ appId: "123", installationId: 7, privateKey, fetchFn });
  const partners = {
    buyer: { policy, market: async () => marketSnapshot(market, policy), order: async () => null, stop: async () => {} },
    github: dispatcher,
    visible: async () => true,
    stopped: () => false,
    ...(opts.biggerLabel !== undefined ? { biggerLabel: opts.biggerLabel } : {}),
  };
  const pump = new Pump(ledger, partners, now);
  const ticket = (runId: string): Ticket => db.query<Ticket, [string]>(`SELECT r.id,r.user_id,r.repo,r.repo_id,r.sha,r.status,r.command,r.source,
      j.attempt,j.job_key,o.requested_at,o.timeout_sec,o.started_at,o.gh_run,o.gh_job,o.order_id,o.state,o.bigger
    FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id LEFT JOIN run_jobs j ON j.run_id=r.id WHERE r.id=?`).get(runId)!;
  const order = (runId: string) => db.query<{ state: string; requested_at: number | null; finished_at: number | null; timeout_sec: number | null; bigger: number; tests_ran: number; disk_billed: number; needs_bigger: number; neutral_reason: string | null; close_reason: string | null; seconds: number | null }, [string]>(
    "SELECT state,requested_at,finished_at,timeout_sec,bigger,tests_ran,disk_billed,needs_bigger,neutral_reason,close_reason,seconds FROM fish_orders WHERE run_id = ?").get(runId);
  const orders = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE requested_at IS NOT NULL").get()!.n;
  const status = (runId: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(runId)!.status;
  const tests = (runId: string) => db.query<{ tests: number | null }, [string]>("SELECT tests FROM run_jobs WHERE run_id = ?").get(runId)?.tests;
  const spent = (userId = user.id) => store.credit(userId).spent;
  const startRun = (runId: string) => {
    const entry = fake.get(runId);
    if (!entry) throw new Error(`not dispatched: ${runId}`);
    entry.phase = "running";
    entry.startedAt = time;
    marketJobs.set(runId, {
      repo: DISPATCH_REPO, id: String(entry.ghRun), run_id: String(entry.ghRun), github_job_id: String(entry.ghJob),
      listing: "supplier-private", status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: time,
    });
    refreshMarket();
  };
  const holdRun = (runId: string) => {
    const entry = fake.get(runId);
    if (!entry) throw new Error(`not dispatched: ${runId}`);
    entry.phase = "queued";
    entry.startedAt = null;
    marketJobs.set(runId, {
      repo: DISPATCH_REPO, id: String(entry.ghRun), run_id: String(entry.ghRun), github_job_id: String(entry.ghJob),
      listing: "supplier-private", status: "queued", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: null,
    });
    refreshMarket();
  };
  const finishRun = (runId: string, conclusion: "success" | "failure", log: string, seconds = 30) => {
    const entry = fake.get(runId);
    if (!entry) throw new Error(`not dispatched: ${runId}`);
    entry.phase = "completed";
    entry.conclusion = conclusion;
    entry.log = log;
    const start = entry.startedAt ?? time;
    const end = start + seconds * 1000;
    time = Math.max(time, end);
    marketJobs.set(runId, {
      repo: DISPATCH_REPO, id: String(entry.ghRun), run_id: String(entry.ghRun), github_job_id: String(entry.ghJob),
      listing: "supplier-private", status: "done", tier: "open", seconds, runner_started_at: start, runner_ended_at: end,
      conclusion, charged_uusd: seconds, seller_earning_uusd: 0,
    });
    refreshMarket();
  };
  const completeFlow = (runId: string, conclusion: "success" | "failure", log: string) => {
    const entry = fake.get(runId);
    if (!entry) throw new Error(`not dispatched: ${runId}`);
    entry.phase = "completed";
    entry.conclusion = conclusion;
    entry.log = log;
  };
  const enqueueSingle = (sha: string, command: string | null = null) => {
    const result = store.enqueue({ repo: store.getRepo(user.repoId)!, sha, pr: null, userId: user.id, command });
    if (!result.ok) throw new Error(result.message);
    return result.run.id;
  };
  return {
    db, store, ledger, pump, partners, config, user, accounts, addAccount, plan, job, ticket, order, orders, status, tests, spent,
    fake, market, dispatched, cancelled, extraListing, policy, now, enqueueSingle, startRun, holdRun, finishRun, completeFlow,
    advance: (ms: number) => { time += ms; },
    addMarketJob: (runId: string, patch: Record<string, unknown>) => {
      marketJobs.set(runId, { ...(marketJobs.get(runId) ?? {}), ...patch });
      refreshMarket();
    },
  };
}
type Chain = ReturnType<typeof chain>;

function insertFishOrder(db: Database, runId: string, opts: { requestedAt?: number | null; finishedAt?: number | null; ghRun?: number | null; state?: string } = {}) {
  db.query(`INSERT INTO fish_orders(run_id,state,requested_at,finished_at,gh_run,timeout_sec,public_until,bigger)
    VALUES (?,?,?,?,?,?,0,0)`).run(
    runId, opts.state ?? "dispatching", opts.requestedAt ?? null, opts.finishedAt ?? null, opts.ghRun ?? null, 300,
  );
}

test("config defaults: 3 lanes and 4 parallel account jobs, 7 lanes when parallel repos are set, explicit wins, typos refused", () => {
  const base = settings();
  expect(base.dispatchLanes).toBe(3);
  expect(base.parallelAccountJobs).toBe(4);
  expect(base.parallelRepos?.size ?? 0).toBe(0);
  const parallel = settings({ OPENCI_PARALLEL_REPOS: "Owner/Repo" });
  expect(parallel.dispatchLanes).toBe(7);
  expect(parallel.parallelRepos?.has("owner/repo")).toBe(true);
  const explicit = settings({ OPENCI_PARALLEL_REPOS: "Owner/Repo", OPENCI_DISPATCH_LANES: "5", OPENCI_PARALLEL_ACCOUNT_JOBS: "2" });
  expect(explicit.dispatchLanes).toBe(5);
  expect(explicit.parallelAccountJobs).toBe(2);
  for (const bad of ["owner", "owner/", "/name", "owner/name/extra", "owner/na me"]) {
    expect(() => settings({ OPENCI_PARALLEL_REPOS: bad })).toThrow("OPENCI_PARALLEL_REPOS");
  }
  for (const bad of ["0", "41", "-1", "1.5", "abc", " 2"]) {
    expect(() => settings({ OPENCI_PARALLEL_ACCOUNT_JOBS: bad })).toThrow("OPENCI_PARALLEL_ACCOUNT_JOBS");
  }
});

test("single-run dispatch body has no job_b64; job_b64 is bounded, valid base64 and refused with a command", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const calls: { url: string; body: string }[] = [];
  const dispatcher = new DispatchGitHub({
    appId: "123", installationId: 7, privateKey,
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      if (url === "https://api.github.com/app/installations/7/access_tokens") {
        return new Response(JSON.stringify({ token: "ghs_x", repositories: [{ full_name: "openci-network/openci-runs" }] }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: "unrouted" }), { status: 404 });
    }) as typeof fetch,
  });
  const ok = { repo: "octo/hello", sha: "a".repeat(40), runId: "r1", timeoutSec: 60 };
  const commandB64 = Buffer.from("make test").toString("base64");
  await dispatcher.dispatch({ ...ok, commandB64 });
  const lastInputs = () => JSON.parse(calls.filter((c) => c.url.endsWith("/dispatches")).at(-1)!.body).inputs as Record<string, string>;
  expect(lastInputs()).toEqual({ repo: "octo/hello", sha: "a".repeat(40), run_id: "r1", timeout_sec: "60", visibility: "unknown", command_b64: commandB64 });
  expect(lastInputs()).not.toHaveProperty("job_b64");
  const jobB64 = Buffer.from(JSON.stringify({ file: ".github/workflows/ci.yml", job: "test", matrix: {}, event: { name: "pull_request", action: "opened", headRef: "feature", baseRef: "main" } })).toString("base64");
  await dispatcher.dispatch({ ...ok, jobB64 });
  expect(lastInputs()).toEqual({ repo: "octo/hello", sha: "a".repeat(40), run_id: "r1", timeout_sec: "60", visibility: "unknown", job_b64: jobB64 });
  await dispatcher.dispatch({ ...ok, jobB64: "" });
  expect(lastInputs()).toEqual({ repo: "octo/hello", sha: "a".repeat(40), run_id: "r1", timeout_sec: "60", visibility: "unknown" });
  const before = calls.length;
  for (const bad of [{ jobB64: "not base64!" }, { jobB64: "A".repeat(32_769) }, { jobB64, commandB64 }]) {
    await expect(dispatcher.dispatch({ ...ok, ...bad })).rejects.toBeInstanceOf(GitHubError);
  }
  expect(calls.length).toBe(before);
});

test("pick is identical without jobs: today's next() SQL and the new one return the same id over seeded random states", () => {
  const config = settings({ OPENCI_USER_CONCURRENCY: "1:2,2:1", OPENCI_CREDIT_BACK_OF_QUEUE: "-50", OPENCI_CREDIT_REFUSE: "-100" });
  let seed = 0x12345678;
  const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  const oldActive = `((SELECT COUNT(*) FROM runs x LEFT JOIN fish_orders a ON a.run_id=x.id
      WHERE x.user_id=r.user_id AND a.payer IS NULL AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL)))
    + (SELECT COUNT(*) FROM fish_orders a JOIN runs x ON x.id=a.run_id WHERE a.payer=r.user_id AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL))))`;
  const helperDb = openDb(":memory:");
  const userLimitSql = new Store(helperDb, config, () => 0).userConcurrencySql("r.user_id");
  helperDb.close();
  const oldSql = `SELECT r.id FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id
    JOIN repos p ON p.id=r.repo_id AND p.enabled=1 AND p.full_name=r.repo
    WHERE r.status='queued' AND r.source IS NULL AND r.user_id IS NOT NULL AND o.requested_at IS NULL
      AND ${oldActive} < ${userLimitSql}
      AND ${balanceSql("r.user_id")} > ?
    ORDER BY ${balanceSql("r.user_id")} <= ?,
      (SELECT MAX(a.requested_at) FROM fish_orders a JOIN runs x ON x.id=a.run_id WHERE COALESCE(a.payer,x.user_id)=r.user_id), r.created_at, r.id LIMIT 1`;
  for (let round = 0; round < 300; round += 1) {
    const db = openDb(":memory:");
    try {
      const store = new Store(db, config, () => 1_000_000);
      const ledger = new FishLedger(db, store, () => 1_000_000);
      for (let u = 1; u <= 3; u += 1) {
        db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,?,?)").run(u, `u${u}@test`, 1, u);
        db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,?,?,?,?)")
          .run(u, Math.floor(rnd() * 200), 1, 2, 2);
      }
      const repos: { id: number; name: string; enabled: number }[] = [];
      for (let r = 1; r <= 4; r += 1) {
        const enabled = rnd() < 0.75 ? 1 : 0;
        const name = `o/r${r}`;
        repos.push({ id: r, name, enabled });
        db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',?,1,1)")
          .run(r, name, enabled);
      }
      const statuses: RunStatus[] = ["queued", "queued", "queued", "running", "passed", "failed", "cancelled", "error"];
      for (let i = 0; i < 24; i += 1) {
        const id = `r${i}`;
        const source = rnd() < 0.15 ? "jit" : null;
        const status = source === "jit" ? pick(["queued", "running", "passed"] as RunStatus[]) : pick(statuses);
        const repo = pick(repos);
        const userId = rnd() < 0.1 ? null : 1 + Math.floor(rnd() * 3);
        db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,?)")
          .run(id, repo.id, repo.name, i.toString(16).padStart(40, "0"), userId, status, Math.floor(rnd() * 1000), source);
        if (rnd() < 0.85) {
          const requested = rnd() < 0.6 ? 1 : null;
          const finished = rnd() < 0.5 ? 2 : null;
          const payer = rnd() < 0.25 ? 1 + Math.floor(rnd() * 3) : null;
          db.query(`INSERT INTO fish_orders(run_id,state,requested_at,finished_at,payer,seconds,tests_ran,disk_billed,timeout_sec)
            VALUES (?,?,?,?,?,?,?,?,300)`).run(
            id, finished !== null ? "closed" : "running", requested, finished, payer,
            rnd() < 0.7 ? Math.floor(rnd() * 50) : null, rnd() < 0.2 ? 1 : 0, rnd() < 0.2 ? 1 : 0,
          );
        }
      }
      const oldId = db.query<{ id: string }, [number, number]>(oldSql).get(store.credits.refuse, store.credits.backOfQueue)?.id ?? null;
      const newId = ledger.next()?.id ?? null;
      expect({ round, id: newId }).toEqual({ round, id: oldId });
    } finally {
      db.close();
    }
  }
});

test("parallel account limit orders 4 jobs by default and 2 with the override", async () => {
  for (const [env, expected] of [[{}, 4], [{ OPENCI_PARALLEL_ACCOUNT_JOBS: "2" }, 2]] as const) {
    const c = chain({ env: { OPENCI_DISPATCH_LANES: "7", ...env } });
    const sha = "a".repeat(40);
    const p = c.plan({ sha });
    const ids = Array.from({ length: 6 }, (_, i) => c.job({ planId: p, sha, jobId: `j${i}`, createdAt: 10 + i }));
    await c.pump.tick();
    expect(c.dispatched.map((d) => d.runId)).toEqual(ids.slice(0, expected));
    expect(c.orders()).toBe(expected);
    for (const id of ids.slice(expected)) expect(c.status(id)).toBe("queued");
  }
});

test("three accounts with four jobs each never exceed seven lanes across two concurrent pumps and order none twice", async () => {
  const c = chain({ env: { OPENCI_DISPATCH_LANES: "7" } });
  const accounts = [1, 2, 3].map((n) => c.addAccount(n));
  const ids: string[] = [];
  for (const a of accounts) {
    const sha = "b".repeat(40);
    const p = c.plan({ repoId: a.repoId, userId: a.id, sha });
    for (let i = 0; i < 4; i += 1) {
      ids.push(c.job({ planId: p, repoId: a.repoId, repo: a.repo, userId: a.id, sha, jobId: `j${i}`, createdAt: 10 + ids.length }));
    }
  }
  const other = new Pump(c.ledger, c.partners, c.now);
  await Promise.all([c.pump.tick(), other.tick(), c.pump.tick(), other.tick()]);
  const all = c.dispatched.map((d) => d.runId);
  expect(all).toHaveLength(7);
  expect(new Set(all).size).toBe(7);
  expect(c.orders()).toBe(7);
  expect(all.every((id) => ids.includes(id))).toBe(true);
});

test("fewer active jobs is ordered first when parallel repos are configured", async () => {
  const c = chain({ env: { OPENCI_PARALLEL_REPOS: "Example/r1,Example/r2", OPENCI_PARALLEL_ACCOUNT_JOBS: "10", OPENCI_DISPATCH_LANES: "2" } });
  const b = c.addAccount(2);
  const sha = "c".repeat(40);
  const pa = c.plan({ sha });
  const pb = c.plan({ repoId: b.repoId, userId: b.id, sha });
  for (let i = 0; i < 5; i += 1) c.job({ planId: pa, sha, status: "running", jobId: `a-run-${i}`, createdAt: 1 + i });
  c.job({ planId: pb, repoId: b.repoId, repo: b.repo, userId: b.id, sha, status: "running", jobId: "b-run", createdAt: 6 });
  const aQueued = c.job({ planId: pa, sha, jobId: "a-queued", createdAt: 1 });
  const bQueued = c.job({ planId: pb, repoId: b.repoId, repo: b.repo, userId: b.id, sha, jobId: "b-queued", createdAt: 2 });
  await c.pump.tick();
  expect(c.dispatched.map((d) => d.runId)).toEqual([bQueued, aQueued]);
});

test("a waiting job on needs does not block another account in the same tick", async () => {
  const c = chain({ env: { OPENCI_DISPATCH_LANES: "2" } });
  const b = c.addAccount(2);
  const sha = "d".repeat(40);
  const pa = c.plan({ sha });
  const pb = c.plan({ repoId: b.repoId, userId: b.id, sha });
  c.job({ planId: pa, sha, status: "running", jobId: "dep", createdAt: 1 });
  const waiting = c.job({ planId: pa, sha, jobId: "waiting", needs: '["dep"]', createdAt: 2 });
  const ready = c.job({ planId: pb, repoId: b.repoId, repo: b.repo, userId: b.id, sha, jobId: "ready", createdAt: 3 });
  await c.pump.tick();
  expect(c.dispatched.map((d) => d.runId)).toEqual([ready]);
  expect(c.status(waiting)).toBe("queued");
});

test("single runs beside jobs are counted apart under the account total", async () => {
  for (const runningJobs of [3, 4]) {
    const c = chain({ env: { OPENCI_PARALLEL_ACCOUNT_JOBS: "4", OPENCI_DISPATCH_LANES: "7" } });
    const sha = "e".repeat(40);
    const p = c.plan({ sha });
    for (let i = 0; i < runningJobs; i += 1) c.job({ planId: p, sha, status: "running", jobId: `job-${i}`, createdAt: 1 + i });
    const single = c.enqueueSingle("f".repeat(40));
    await c.pump.tick();
    expect(c.dispatched.some((d) => d.runId === single)).toBe(runningJobs === 3);
    if (runningJobs === 3) expect(c.order(single)).toMatchObject({ requested_at: expect.any(Number) });
    else expect(c.order(single)).toBeNull();
  }
});

test("queued jobs still drain after the parallel setting is removed", async () => {
  const c = chain({ env: { OPENCI_PARALLEL_REPOS: "Example/r1" } });
  const sha = "1".repeat(40);
  const p = c.plan({ sha });
  const jobKey = runJobKey(".github/workflows/ci.yml", "test", {});
  const id = c.job({ planId: p, sha, jobKey });
  const off = settings();
  const storeOff = new Store(c.db, off, c.now);
  const ledgerOff = new FishLedger(c.db, storeOff, c.now);
  const pumpOff = new Pump(ledgerOff, c.partners, c.now);
  await pumpOff.tick();
  expect(c.dispatched.map((d) => d.runId)).toEqual([id]);
  c.startRun(id);
  await pumpOff.tick();
  c.finishRun(id, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(jobKey) }));
  await pumpOff.tick();
  expect(c.status(id)).toBe("passed");
});

test("finite compute budget counts open reservations: open + used stays within the budget and the second job waits", async () => {
  const c = chain({ config: { jobTimeoutSec: 3600, limits: { ...settings().limits, accountComputeSecPerDay: 3600 } }, env: { OPENCI_DISPATCH_LANES: "7" } });
  const sha = "2".repeat(40);
  const p = c.plan({ sha });
  const first = c.job({ planId: p, sha, jobId: "first", createdAt: 1 });
  const second = c.job({ planId: p, sha, jobId: "second", createdAt: 2 });
  await c.pump.tick();
  expect(c.dispatched.map((d) => d.runId)).toEqual([first]);
  expect(c.order(first)?.timeout_sec).toBe(3600);
  expect(c.order(second)).toBeNull();
  expect(c.status(second)).toBe("queued");
  const figures = () => {
    const openMs = c.db.query<{ ms: number }, { $user: number; $now: number }>(`SELECT ${c.store.openComputeSql("$user")} AS ms`)
      .get({ $user: c.user.id, $now: c.now() })!.ms;
    const usedMs = c.db.query<{ ms: number }, { $user: number; $now: number; $since: number }>(`SELECT ${c.store.usedComputeSql("$user")} AS ms`)
      .get({ $user: c.user.id, $now: c.now(), $since: c.now() - DAY_MS })!.ms;
    return { openMs, usedMs };
  };
  expect(figures().openMs + figures().usedMs).toBeLessThanOrEqual(3600 * 1000);
  c.startRun(first);
  await c.pump.tick();
  c.advance(100_000);
  await c.pump.tick();
  expect(figures().openMs + figures().usedMs).toBeLessThanOrEqual(3600 * 1000);
  expect(c.status(second)).toBe("queued");
  expect(c.order(second)).toBeNull();
  c.finishRun(first, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(runJobKey(".github/workflows/ci.yml", "first", {})) }), 100);
  await c.pump.tick();
  expect(c.status(first)).toBe("passed");
  expect(c.dispatched.map((d) => d.runId)).toEqual([first, second]);
  expect(c.order(second)?.timeout_sec).toBe(3500);
});

test("needs matrix: passed and passed-with-zero-tests start; failed, error, cancelled, not-run, missing and bad JSON are not run with a reason", async () => {
  const c = chain({ env: { OPENCI_DISPATCH_LANES: "7" } });
  const sha = "3".repeat(40);
  const p = c.plan({ sha });
  c.job({ planId: p, sha, status: "passed", jobId: "dep-passed", createdAt: 1 });
  c.job({ planId: p, sha, status: "passed", jobId: "dep-zero", tests: 0, createdAt: 2 });
  c.job({ planId: p, sha, status: "failed", jobId: "dep-failed", createdAt: 3 });
  c.job({ planId: p, sha, status: "error", jobId: "dep-error", createdAt: 4 });
  c.job({ planId: p, sha, status: "cancelled", jobId: "dep-cancelled", createdAt: 5 });
  c.job({ planId: p, sha, status: "error", skipReason: 'needed job "x" failed', jobId: "dep-notrun", createdAt: 6 });
  const targets = {
    passed: c.job({ planId: p, sha, jobId: "t-passed", needs: '["dep-passed"]', createdAt: 10 }),
    zero: c.job({ planId: p, sha, jobId: "t-zero", needs: '["dep-zero"]', createdAt: 11 }),
    failed: c.job({ planId: p, sha, jobId: "t-failed", needs: '["dep-failed"]', createdAt: 12 }),
    error: c.job({ planId: p, sha, jobId: "t-error", needs: '["dep-error"]', createdAt: 13 }),
    cancelled: c.job({ planId: p, sha, jobId: "t-cancelled", needs: '["dep-cancelled"]', createdAt: 14 }),
    notrun: c.job({ planId: p, sha, jobId: "t-notrun", needs: '["dep-notrun"]', createdAt: 15 }),
    missing: c.job({ planId: p, sha, jobId: "t-missing", needs: '["dep-missing"]', createdAt: 16 }),
    bad: c.job({ planId: p, sha, jobId: "t-bad", needs: "not-json", createdAt: 17 }),
    mixed: c.job({ planId: p, sha, jobId: "t-mixed", needs: '["dep-passed","dep-failed"]', createdAt: 18 }),
  };
  // Not a list of names: each such job is closed, and none of them stops the others.
  const shapes = ["{}", '{"a":"dep-passed"}', "[1]", "[null]", '[["dep-passed"]]', "true", "123", '"dep-passed"', ""].map((needs, i) =>
    c.job({ planId: p, sha, jobId: `t-shape${i}`, needs, createdAt: 20 + i }));
  await c.pump.tick();
  expect(c.dispatched.map((d) => d.runId).sort()).toEqual([targets.passed, targets.zero].sort());
  const skip = (id: string) => c.db.query<{ skip_reason: string | null }, [string]>("SELECT skip_reason FROM run_jobs WHERE run_id = ?").get(id)!.skip_reason;
  expect(skip(targets.failed)).toBe('needed job "dep-failed" failed');
  expect(skip(targets.error)).toBe('needed job "dep-error" ended with an error');
  expect(skip(targets.cancelled)).toBe('needed job "dep-cancelled" was cancelled');
  expect(skip(targets.notrun)).toBe('needed job "dep-notrun" was not run');
  expect(skip(targets.missing)).toBe('needed job "dep-missing" is unknown');
  expect(skip(targets.bad)).toBe('needed job "?" is unknown');
  expect(skip(targets.mixed)).toBe('needed job "dep-failed" failed');
  expect(shapes.map(skip)).toEqual(shapes.map(() => 'needed job "?" is unknown'));
  for (const id of [targets.failed, targets.error, targets.cancelled, targets.notrun, targets.missing, targets.bad, targets.mixed, ...shapes]) {
    expect(c.status(id)).toBe("error");
    expect(c.order(id)).toBeNull();
  }
});

test("needs cascade: a failed dependency marks b and c not-run in one tick", async () => {
  const c = chain();
  const sha = "4".repeat(40);
  const p = c.plan({ sha });
  c.job({ planId: p, sha, status: "failed", jobId: "a", createdAt: 1 });
  const b = c.job({ planId: p, sha, jobId: "b", needs: '["a"]', createdAt: 2 });
  const d = c.job({ planId: p, sha, jobId: "c", needs: '["b"]', createdAt: 3 });
  await c.pump.tick();
  const skip = (id: string) => c.db.query<{ skip_reason: string | null }, [string]>("SELECT skip_reason FROM run_jobs WHERE run_id = ?").get(id)!.skip_reason;
  expect(c.status(b)).toBe("error");
  expect(c.status(d)).toBe("error");
  expect(skip(b)).toBe('needed job "a" failed');
  expect(skip(d)).toBe('needed job "b" was not run');
  expect(c.orders()).toBe(0);
});

test("needs: one failed matrix part blocks the dependent", async () => {
  const c = chain();
  const sha = "5".repeat(40);
  const p = c.plan({ sha });
  c.job({ planId: p, sha, status: "passed", jobId: "m", matrix: '{"v":1}', createdAt: 1 });
  c.job({ planId: p, sha, status: "failed", jobId: "m", matrix: '{"v":2}', createdAt: 2 });
  const target = c.job({ planId: p, sha, jobId: "target", needs: '["m"]', createdAt: 3 });
  await c.pump.tick();
  expect(c.status(target)).toBe("error");
  expect(c.db.query<{ skip_reason: string | null }, [string]>("SELECT skip_reason FROM run_jobs WHERE run_id = ?").get(target)!.skip_reason)
    .toBe('needed job "m" failed');
  expect(c.orders()).toBe(0);
});

test("needs read only the latest attempt: a queued retry keeps the dependent waiting, and a passed retry starts it", async () => {
  const c = chain();
  const sha = "6".repeat(40);
  const p = c.plan({ sha });
  const key = runJobKey(".github/workflows/ci.yml", "m", {});
  const first = c.job({ planId: p, sha, status: "error", jobId: "m", jobKey: key, attempt: 1, createdAt: 1 });
  const retry = c.job({ planId: p, sha, status: "queued", jobId: "m", jobKey: key, attempt: 2, createdAt: 2 });
  const dependent = c.job({ planId: p, sha, jobId: "dependent", needs: '["m"]', createdAt: 3 });
  c.ledger.closeBlocked();
  expect(c.status(dependent)).toBe("queued");
  expect(c.ledger.next()?.id).not.toBe(dependent);
  c.db.query("UPDATE runs SET status = 'passed' WHERE id = ?").run(retry);
  await c.pump.tick();
  expect(c.dispatched.map((d) => d.runId)).toEqual([dependent]);
  expect(c.status(first)).toBe("error");
});

test("plan done: after its last job ends the plan is done and the same commit can be planned again", async () => {
  const c = chain();
  const sha = "7".repeat(40);
  const p = c.plan({ sha });
  const id = c.job({ planId: p, sha, createdAt: 1 });
  c.db.query("UPDATE runs SET status = 'passed' WHERE id = ?").run(id);
  await c.pump.tick();
  expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state).toBe("done");
  expect(() => c.plan({ sha, state: "ready" })).not.toThrow();
});

describe("scope proof and job results", () => {
  test("a job report must prove its job key; missing, unreadable, other and malformed keys end as our free error", async () => {
    const cases: { name: string; scope: (key: string) => unknown; status: string; code: string | null }[] = [
      { name: "correct", scope: (key) => scopeFor(key), status: "passed", code: null },
      { name: "missing", scope: () => undefined, status: "error", code: "scope-missing" },
      { name: "unreadable", scope: () => null, status: "error", code: "scope-unreadable" },
      { name: "other key", scope: (key) => scopeFor(key, 3, "0".repeat(64)), status: "error", code: "scope-mismatch" },
      { name: "malformed key", scope: (key) => scopeFor(key, 3, "not-a-key"), status: "error", code: "scope-unreadable" },
    ];
    for (const item of cases) {
      const c = chain();
      const sha = "8".repeat(40);
      const p = c.plan({ sha });
      const key = runJobKey(".github/workflows/ci.yml", "test", {});
      const id = c.job({ planId: p, sha, jobKey: key });
      await c.pump.tick();
      c.startRun(id);
      await c.pump.tick();
      const scope = item.scope(key);
      const report: Record<string, unknown> = { status: "passed", log: "ok" };
      if (scope !== undefined) report.scope = scope;
      c.finishRun(id, "success", runnerReport(report));
      await c.pump.tick();
      expect({ name: item.name, status: c.status(id) }).toEqual({ name: item.name, status: item.status });
      expect(c.order(id)?.close_reason).toBe(item.code);
      expect(c.order(id)?.neutral_reason).toBeNull();
      expect(c.spent()).toBe(item.code === null ? 30 : 0);
      if (item.code !== null) {
        expect(c.status(id)).toBe("error");
        expect(c.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(id)?.log).toContain("[openci-runner] job scope");
      }
    }
  });

  const lateCases: { name: string; late: (c: Chain, id: string, report: string) => void }[] = [
    { name: "the order never ends", late: (c, id, report) => {
      c.startRun(id); c.completeFlow(id, "success", report); c.addMarketJob(id, { seconds: 30 }); c.advance(10_800_000 + 361_000);
    } },
    { name: "the order ends without an end time", late: (c, id, report) => {
      c.finishRun(id, "success", report); c.addMarketJob(id, { runner_ended_at: null }); c.advance(400_000);
    } },
    { name: "the order never starts", late: (c, id, report) => { c.holdRun(id); c.completeFlow(id, "success", report); c.advance(1_000_000); } },
    { name: "the order is refused", late: (c, id, report) => { c.holdRun(id); c.completeFlow(id, "success", report); c.addMarketJob(id, { status: "refused" }); } },
    { name: "no order is matched and the queue wait is over", late: (c, id, report) => { c.completeFlow(id, "success", report); c.advance(700_000); } },
    { name: "the job ran over its time", late: (c, id, report) => { c.startRun(id); c.finishRun(id, "success", report, 10_801); } },
  ];
  test.each(lateCases)("an unproved job report ends as our free error with its reason when $name", async ({ late }) => {
    const c = chain();
    const sha = "9".repeat(40);
    const id = c.job({ planId: c.plan({ sha }), sha });
    await c.pump.tick();
    late(c, id, runnerReport({ status: "passed", log: "ok" }));
    await c.pump.tick();
    await c.pump.tick();
    expect({ status: c.status(id), reason: c.order(id)?.close_reason, tests_ran: c.order(id)?.tests_ran, spent: c.spent() })
      .toEqual({ status: "error", reason: "scope-missing", tests_ran: 0, spent: 0 });
    expect(c.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(id)?.log).toBe("ok\n[openci-runner] job scope is missing");
  });

  test.each([
    { name: "a refused order is still our error with its reason", refused: true, status: "error", reason: "scope-missing", spent: 0 },
    { name: "a run the stop ends is cancelled and pays for its time, like every cancelled run", refused: false, status: "cancelled", reason: null, spent: 30 },
  ])("an unproved job report while the stop switch is set: $name", async ({ refused, status, reason, spent }) => {
    const c = chain();
    const sha = "9".repeat(40);
    const id = c.job({ planId: c.plan({ sha }), sha });
    await c.pump.tick();
    const report = runnerReport({ status: "passed", log: "ok" });
    if (refused) { c.holdRun(id); c.completeFlow(id, "success", report); c.addMarketJob(id, { status: "refused" }); }
    else { c.startRun(id); c.finishRun(id, "success", report); }
    await new Pump(c.ledger, { ...c.partners, stopped: () => true }, c.now).tick();
    expect({ status: c.status(id), reason: c.order(id)?.close_reason, tests_ran: c.order(id)?.tests_ran, spent: c.spent() })
      .toEqual({ status, reason, tests_ran: 0, spent });
  });

  test("a proved report keeps its test count when the order ends without an end time", async () => {
    const c = chain();
    const sha = "9".repeat(40);
    const id = c.job({ planId: c.plan({ sha }), sha });
    await c.pump.tick();
    c.finishRun(id, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(runJobKey(".github/workflows/ci.yml", "test", {})) }));
    c.addMarketJob(id, { runner_ended_at: null });
    c.advance(400_000);
    await c.pump.tick();
    expect({ status: c.status(id), reason: c.order(id)?.close_reason, tests: c.tests(id) }).toEqual({ status: "error", reason: "not-confirmed", tests: 3 });
  });

  test("tests are stored on run_jobs for passed jobs with 0 and 3 tests", async () => {
    for (const count of [0, 3]) {
      const c = chain();
      const sha = "9".repeat(40);
      const p = c.plan({ sha });
      const key = runJobKey(".github/workflows/ci.yml", "test", {});
      const id = c.job({ planId: p, sha, jobKey: key });
      await c.pump.tick();
      c.startRun(id);
      await c.pump.tick();
      c.finishRun(id, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key, count) }));
      await c.pump.tick();
      expect(c.status(id)).toBe("passed");
      expect(c.tests(id)).toBe(count);
    }
  });

  test("a job memory shortage retries once on the bigger runner: first free, retry attempt=2 with the label and charged once", async () => {
    const c = chain({ biggerLabel: "big-mem" });
    const sha = "a".repeat(40);
    const p = c.plan({ sha });
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const first = c.job({ planId: p, sha, jobKey: key });
    await c.pump.tick();
    expect(c.dispatched.map((d) => d.label)).toEqual([""]);
    c.startRun(first);
    await c.pump.tick();
    c.finishRun(first, "failure", runnerReport({ status: "error", log: "out of memory\n", limit: "memory" }));
    await c.pump.tick();
    expect(c.spent()).toBe(0);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
    expect(c.order(first)).toMatchObject({ tests_ran: 0, disk_billed: 0, close_reason: "memory", neutral_reason: null });
    const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
    expect(c.db.query<{ attempt: number }, [string]>("SELECT attempt FROM run_jobs WHERE run_id = ?").get(retry)).toEqual({ attempt: 2 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[first, ""], [retry, "big-mem"]]);
    c.startRun(retry);
    await c.pump.tick();
    c.finishRun(retry, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key, 3) }));
    await c.pump.tick();
    expect(c.spent()).toBe(30);
    expect(c.tests(retry)).toBe(3);
    await c.pump.tick();
    await c.pump.tick();
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
    expect(c.spent()).toBe(30);
  });

  test("without a bigger-runner label a memory shortage is charged and not retried, for a job and for a single run, while a disk shortage stays free", async () => {
    for (const kind of ["job", "single"] as const) {
      const c = chain({ biggerLabel: null });
      const sha = "b".repeat(40);
      let id: string;
      if (kind === "job") {
        const p = c.plan({ sha });
        id = c.job({ planId: p, sha });
      } else {
        id = c.enqueueSingle(sha);
      }
      await c.pump.tick();
      c.startRun(id);
      await c.pump.tick();
      c.finishRun(id, "failure", runnerReport({ status: "error", log: "out of memory\n", limit: "memory" }));
      await c.pump.tick();
      expect({ kind, status: c.status(id), spent: c.spent() }).toEqual({ kind, status: "error", spent: 30 });
      expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
      expect(c.order(id)?.tests_ran).toBe(1);
    }
    // Memory shortage is never retried for a single run, even when a bigger-runner label is configured.
    const labeled = chain({ biggerLabel: "big-mem" });
    const single = labeled.enqueueSingle("b".repeat(40));
    await labeled.pump.tick();
    labeled.startRun(single);
    await labeled.pump.tick();
    labeled.finishRun(single, "failure", runnerReport({ status: "error", log: "out of memory\n", limit: "memory" }));
    await labeled.pump.tick();
    expect({ status: labeled.status(single), spent: labeled.spent() }).toEqual({ status: "error", spent: 30 });
    expect(labeled.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
    const c = chain({ biggerLabel: null });
    const sha = "b".repeat(40);
    const p = c.plan({ sha });
    const id = c.job({ planId: p, sha });
    await c.pump.tick();
    c.startRun(id);
    await c.pump.tick();
    c.finishRun(id, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    expect({ status: c.status(id), spent: c.spent(), disk_billed: c.order(id)?.disk_billed }).toEqual({ status: "error", spent: 0, disk_billed: 0 });
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
  });
});

describe("disk and memory retry money rules", () => {
  test("disk shortage: retry on bigger, then a re-made plan starts on bigger and its disk shortage is charged once", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "c".repeat(40);
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const p1 = c.plan({ sha });
    const first = c.job({ planId: p1, sha, jobKey: key });
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[first, ""]]);
    c.startRun(first);
    await c.pump.tick();
    c.finishRun(first, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    expect(c.spent()).toBe(0);
    expect(c.order(first)).toMatchObject({ tests_ran: 0, disk_billed: 0, needs_bigger: 1, close_reason: "disk", neutral_reason: null });
    const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[first, ""], [retry, "big-disk"]]);
    c.startRun(retry);
    await c.pump.tick();
    c.finishRun(retry, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    expect(c.spent()).toBe(30);
    expect(c.order(retry)).toMatchObject({ bigger: 1, disk_billed: 1, tests_ran: 0 });
    expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p1)?.state).toBe("done");
    const p2 = c.plan({ sha });
    const replanned = c.job({ planId: p2, sha, jobKey: key, createdAt: 100 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[first, ""], [retry, "big-disk"], [replanned, "big-disk"]]);
    c.startRun(replanned);
    await c.pump.tick();
    c.finishRun(replanned, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    expect(c.order(replanned)).toMatchObject({ bigger: 1, disk_billed: 1, tests_ran: 0, close_reason: "disk", neutral_reason: null });
    expect(c.spent()).toBe(60);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(3);
  });

  test("a job of a workflow is sent as public, and one that was not is never charged for running out of disk space (#536)", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "e".repeat(40), report = runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` });
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const finishNotPublic = async (id: string) => {
      await c.pump.tick();
      expect(c.dispatched.at(-1)).toMatchObject({ runId: id, inputs: { visibility: "public" } });
      expect(c.dispatched.at(-1)!.jobB64).not.toBe("");
      expect(c.db.query<{ not_public: number }, [string]>("SELECT not_public FROM fish_orders WHERE run_id = ?").get(id)).toEqual({ not_public: 0 });
      c.db.run("UPDATE fish_orders SET not_public = 1 WHERE run_id = ?", [id]); // the server sends no such job yet
      c.startRun(id);
      await c.pump.tick();
      c.finishRun(id, "failure", report);
      await c.pump.tick();
    };
    const first = c.job({ planId: c.plan({ sha }), sha, jobKey: key });
    await finishNotPublic(first);
    const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
    await finishNotPublic(retry);
    expect(c.dispatched.map((d) => d.label)).toEqual(["", "big-disk"]);
    for (const id of [first, retry]) {
      expect(c.order(id)).toMatchObject({ disk_billed: 0, tests_ran: 0, close_reason: "disk" });
      expect(c.store.get(id, c.user.id)).toMatchObject({ status: "error" });
      expect(c.store.get(id, c.user.id)?.billedSeconds).toBeUndefined();
      expect(c.store.get(id, c.user.id)?.biggerNext).toBeUndefined();
    }
    expect(c.spent()).toBe(0);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  });

  test("memory shortage does not mark the repository: a re-made job goes bigger, another job of the repository goes normal", async () => {
    const c = chain({ biggerLabel: "big-mem" });
    const sha = "d".repeat(40);
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const p1 = c.plan({ sha });
    const first = c.job({ planId: p1, sha, jobKey: key });
    await c.pump.tick();
    c.startRun(first);
    await c.pump.tick();
    c.finishRun(first, "failure", runnerReport({ status: "error", log: "out of memory\n", limit: "memory" }));
    await c.pump.tick();
    const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[first, ""], [retry, "big-mem"]]);
    c.startRun(retry);
    await c.pump.tick();
    c.finishRun(retry, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key) }));
    await c.pump.tick();
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE needs_bigger = 1").get()!.n).toBe(0);
    const p2 = c.plan({ sha });
    const again = c.job({ planId: p2, sha, jobKey: key, createdAt: 100 });
    const other = c.job({ planId: p2, sha, jobId: "lint", createdAt: 101 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([
      [first, ""], [retry, "big-mem"], [again, "big-mem"], [other, ""],
    ]);
  });

  test("two jobs already running on normal machines both get one free disk retry, with no third run", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "e".repeat(40);
    const p = c.plan({ sha });
    const a = c.job({ planId: p, sha, jobId: "a", createdAt: 1 });
    const b = c.job({ planId: p, sha, jobId: "b", createdAt: 2 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[a, ""], [b, ""]]);
    c.startRun(a);
    c.startRun(b);
    await c.pump.tick();
    const marker = runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` });
    c.finishRun(a, "failure", marker);
    c.finishRun(b, "failure", marker);
    await c.pump.tick();
    expect(c.spent()).toBe(0);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(4);
    expect(c.order(a)).toMatchObject({ tests_ran: 0, disk_billed: 0, needs_bigger: 1 });
    expect(c.order(b)).toMatchObject({ tests_ran: 0, disk_billed: 0, needs_bigger: 1 });
    const retries = c.db.query<{ id: string }, [string, string]>("SELECT id FROM runs WHERE id NOT IN (?, ?)").all(a, b).map((r) => r.id);
    expect(retries).toHaveLength(2);
    await c.pump.tick();
    expect(c.dispatched.filter((d) => retries.includes(d.runId)).map((d) => d.label)).toEqual(["big-disk", "big-disk"]);
    for (const id of retries) c.startRun(id);
    await c.pump.tick();
    c.finishRun(retries[0]!, "failure", marker);
    c.finishRun(retries[1]!, "failure", marker);
    await c.pump.tick();
    expect(c.spent()).toBe(60);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(4);
  });

  test("after a job disk shortage a single run of the repository starts on the bigger machine", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "f".repeat(40);
    const p = c.plan({ sha });
    const jobId = c.job({ planId: p, sha });
    await c.pump.tick();
    c.startRun(jobId);
    await c.pump.tick();
    c.finishRun(jobId, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    const single = c.enqueueSingle("1".repeat(40));
    await c.pump.tick();
    const labels = new Map(c.dispatched.map((d) => [d.runId, d.label]));
    expect(labels.get(single)).toBe("big-disk");
  });

  test("a retry insert failure rolls back the whole settlement; the first run stays open and a later tick retries once", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "2".repeat(40);
    const p = c.plan({ sha });
    const first = c.job({ planId: p, sha });
    await c.pump.tick();
    c.startRun(first);
    await c.pump.tick();
    c.db.run("CREATE TRIGGER block_retry BEFORE INSERT ON runs WHEN NEW.source = 'job' AND NEW.status = 'queued' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    c.finishRun(first, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await expect(c.pump.tick()).rejects.toThrow("boom");
    expect(c.status(first)).toBe("running");
    expect(c.order(first)?.finished_at).toBeNull();
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
    c.db.run("DROP TRIGGER block_retry");
    await c.pump.tick();
    expect(c.status(first)).toBe("error");
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
    expect(c.spent()).toBe(0);
  });

  test("a retry that never gets a machine ends as error bigger-unavailable with 0 charged", async () => {
    const c = chain({ biggerLabel: "big-disk" });
    const sha = "3".repeat(40);
    const p = c.plan({ sha });
    const first = c.job({ planId: p, sha });
    await c.pump.tick();
    c.startRun(first);
    await c.pump.tick();
    c.finishRun(first, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
    await c.pump.tick();
    const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
    await c.pump.tick();
    expect(c.dispatched.map((d) => d.label)).toEqual(["", "big-disk"]);
    c.holdRun(retry);
    c.advance(900_001);
    await c.pump.tick();
    expect(c.status(retry)).toBe("error");
    expect(c.order(retry)).toMatchObject({ close_reason: "bigger-unavailable", neutral_reason: null, tests_ran: 0, disk_billed: 0 });
    expect(c.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(retry)?.log).toBe(QUEUE_WAIT_LOG);
    expect(c.spent()).toBe(0);
  });

  test("a retry ended by our error is free, while a retry that failed its tests is charged", async () => {
    for (const outcome of ["no report", "wrong scope", "failed tests"] as const) {
      const c = chain({ biggerLabel: "big-disk" });
      const sha = "4".repeat(40);
      const p = c.plan({ sha });
      const key = runJobKey(".github/workflows/ci.yml", "test", {});
      const first = c.job({ planId: p, sha, jobKey: key });
      await c.pump.tick();
      c.startRun(first);
      await c.pump.tick();
      c.finishRun(first, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
      await c.pump.tick();
      const retry = c.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE id <> ?").get(first)!.id;
      await c.pump.tick();
      c.startRun(retry);
      await c.pump.tick();
      if (outcome === "no report") {
        c.finishRun(retry, "failure", "runner produced no report");
      } else if (outcome === "wrong scope") {
        c.finishRun(retry, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key, 3, "0".repeat(64)) }));
      } else {
        c.finishRun(retry, "failure", runnerReport({ status: "failed", log: "1 test failed\n", scope: scopeFor(key, 1) }));
      }
      await c.pump.tick();
      if (outcome === "failed tests") {
        expect({ outcome, status: c.status(retry), spent: c.spent() }).toEqual({ outcome, status: "failed", spent: 30 });
        expect(c.tests(retry)).toBe(1);
      } else {
        expect({ outcome, status: c.status(retry), spent: c.spent() }).toEqual({ outcome, status: "error", spent: 0 });
      }
    }
  });

  test("unmatched job results share the account's daily limit: the fourth is an error", async () => {
    const c = chain();
    const sha = "5".repeat(40);
    const p = c.plan({ sha });
    for (let i = 0; i < 4; i += 1) {
      const id = c.job({ planId: p, sha, status: "running", jobId: `u${i}`, createdAt: 1 + i });
      insertFishOrder(c.db, id, { requestedAt: c.now() - 1000, state: "dispatching" });
      const t = c.ticket(id);
      c.ledger.finishUnmatched(t, "passed", "ok", { start: c.now() - 10_000, end: c.now() - 1_000 }, true);
    }
    const rows = c.db.query<{ id: string; status: string; log: string | null }, []>("SELECT id,status,log FROM runs ORDER BY created_at").all();
    expect(rows.map((r) => r.status)).toEqual(["passed", "passed", "passed", "error"]);
    expect(rows[3]!.log).toBe("No matching runner job.");
    expect(c.spent()).toBe(0);
  });
});

describe("job dispatch details and lookup", () => {
  test("job payload carries file, job, matrix and event; push clears action and refs", async () => {
    const c = chain({ biggerLabel: null });
    const sha = "6".repeat(40);
    const p = c.plan({ sha, event: "pull_request", action: "synchronize", headRef: "feature/x", baseRef: "main" });
    const pr = c.job({ planId: p, sha, jobId: "test", matrix: '{"node":"20"}', event: "pull_request", createdAt: 1 });
    const push = c.job({ planId: p, sha, jobId: "lint", matrix: "{}", event: "push", createdAt: 2 });
    await c.pump.tick();
    const payload = (runId: string) => {
      const item = c.dispatched.find((d) => d.runId === runId)!;
      return JSON.parse(Buffer.from(item.jobB64, "base64").toString("utf8"));
    };
    expect(payload(pr)).toEqual({
      file: ".github/workflows/ci.yml", job: "test", matrix: { node: "20" },
      event: { name: "pull_request", action: "synchronize", headRef: "feature/x", baseRef: "main" },
    });
    expect(payload(push)).toEqual({
      file: ".github/workflows/ci.yml", job: "lint", matrix: {},
      event: { name: "push", action: "", headRef: "", baseRef: "" },
    });
  });

  test("the three closes before ordering store their reason code", async () => {
    const cases: { name: string; reason: string; setup: (c: ReturnType<typeof chain>) => string }[] = [
      {
        name: "missing job details", reason: "job-missing",
        setup: (c) => {
          const sha = "7".repeat(40);
          const p = c.plan({ sha });
          const id = c.job({ planId: p, sha, createdAt: 1 });
          c.ledger.jobDispatch = () => null;
          return id;
        },
      },
      {
        name: "unreadable matrix", reason: "matrix-unreadable",
        setup: (c) => {
          const sha = "8".repeat(40);
          const p = c.plan({ sha });
          return c.job({ planId: p, sha, matrix: "{bad", jobKey: runJobKey(".github/workflows/ci.yml", "test", {}), createdAt: 1 });
        },
      },
      {
        name: "oversize input", reason: "input-too-large",
        setup: (c) => {
          const sha = "9".repeat(40);
          const p = c.plan({ sha });
          return c.job({ planId: p, sha, matrix: JSON.stringify({ big: "x".repeat(40_000) }), jobKey: runJobKey(".github/workflows/ci.yml", "test", {}), createdAt: 1 });
        },
      },
    ];
    for (const item of cases) {
      const c = chain();
      const id = item.setup(c);
      await c.pump.tick();
      expect({ name: item.name, status: c.status(id), dispatched: c.dispatched.length }).toEqual({ name: item.name, status: "error", dispatched: 0 });
      expect(c.order(id)).toMatchObject({ requested_at: null, close_reason: item.reason });
      expect(c.orders()).toBe(0);
      expect(c.spent()).toBe(0);
    }
  });

  test("attempt > 1 without a bigger-runner label ends as error bigger-unavailable", async () => {
    const c = chain({ biggerLabel: null });
    const sha = "8".repeat(40);
    const p = c.plan({ sha });
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const id = c.job({ planId: p, sha, jobKey: key, attempt: 2, createdAt: 1 });
    await c.pump.tick();
    expect(c.status(id)).toBe("error");
    expect(c.order(id)).toMatchObject({ requested_at: null, close_reason: "bigger-unavailable" });
    expect(c.orders()).toBe(0);
    expect(c.spent()).toBe(0);
    expect(c.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(id)?.log).toBe("A bigger runner is not available.");
  });

  test("lookup reads a run by its recorded gh_run when it dropped off the newest 50", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
    const TOKEN = "ghs_x";
    const API = "https://api.github.com/repos/openci-network/openci-runs";
    const target = {
      id: 900, display_title: "OpenCI r1", event: "workflow_dispatch", head_branch: "main", run_attempt: 1,
      status: "completed", conclusion: "success", repository: { full_name: "openci-network/openci-runs" },
    };
    const marker = `OPENCI_REPORT:${Buffer.from(JSON.stringify({ status: "passed", log: "ok" })).toString("base64")}`;
    const calls: string[] = [];
    const dispatcher = new DispatchGitHub({
      appId: "123", installationId: 7, privateKey,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (url.endsWith("/access_tokens")) return json({ token: TOKEN, repositories: [{ full_name: "openci-network/openci-runs" }] }, 201);
        if (url.startsWith(`${API}/actions/workflows/ci.yml/runs?`)) {
          return json({ workflow_runs: Array.from({ length: 50 }, (_, i) => ({ ...target, id: i + 1, display_title: `OpenCI other-${i}` })) });
        }
        if (url === `${API}/actions/runs/900`) return json(target);
        if (url === `${API}/actions/runs/901`) return json({ message: "Not Found" }, 404);
        if (url === `${API}/actions/runs/900/attempts/1/jobs?per_page=100`) {
          return json({ jobs: [{ id: 555, name: "OpenCI", run_id: 900, run_attempt: 1, status: "completed", conclusion: "success" }] });
        }
        if (url === `${API}/actions/jobs/555/logs`) return new Response(`2026-12-22T00:00:00.0000000Z ${marker}\n`, { status: 200 });
        return json({ message: "unrouted" }, 404);
      }) as typeof fetch,
    });
    const lookup = await dispatcher.lookup();
    expect(await lookup.find("r1", 900)).toMatchObject({ runId: 900, jobId: 555, conclusion: "passed" });
    expect(await lookup.find("r1")).toBeNull();
    expect(await lookup.find("r2", 901)).toBeNull();
  });

  test("sync passes the recorded gh_run to lookup", async () => {
    const c = chain();
    const sha = "9".repeat(40);
    const p = c.plan({ sha });
    const jobId = c.job({ planId: p, sha, status: "running", createdAt: 1 });
    const single = c.enqueueSingle("a".repeat(40));
    c.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(single);
    insertFishOrder(c.db, jobId, { requestedAt: c.now() - 1000, ghRun: 900, state: "running" });
    insertFishOrder(c.db, single, { requestedAt: c.now() - 500, ghRun: 901, state: "running" });
    const seen: [string, number | undefined][] = [];
    const pump = new Pump(c.ledger, {
      ...c.partners,
      github: { ...c.partners.github, lookup: async () => ({ find: async (id: string, ghRun?: number) => { seen.push([id, ghRun]); return null; } }) } as typeof c.partners.github,
    }, c.now);
    await pump.tick();
    expect(seen).toEqual([[jobId, 900], [single, 901]]);
  });
});

describe("cancel, plans and shared commits", () => {
  test("a closed pull request cancels the plan and its queued and running jobs, keeps passed jobs and sync closes the open order", async () => {
    const c = chain();
    const sha = "b".repeat(40);
    const p = c.plan({ sha, pr: 7 });
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    const running = c.job({ planId: p, sha, pr: 7, jobKey: key, createdAt: 1 });
    await c.pump.tick();
    c.startRun(running);
    await c.pump.tick();
    const queued = c.job({ planId: p, sha, pr: 7, jobId: "queued", createdAt: 2 });
    const passed = c.job({ planId: p, sha, pr: 7, status: "passed", jobId: "passed", createdAt: 3 });
    c.store.cancelPr(c.user.repoId, 7);
    expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state).toBe("cancelled");
    expect([c.status(queued), c.status(running), c.status(passed)]).toEqual(["cancelled", "cancelled", "passed"]);
    const entry = c.fake.get(running)!;
    entry.phase = "completed";
    entry.conclusion = "failure";
    entry.log = "";
    c.finishRun(running, "failure", "", 30);
    c.db.query("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(running);
    c.db.query("UPDATE fish_orders SET finished_at = NULL, state = 'running' WHERE run_id = ?").run(running);
    await c.pump.tick();
    expect(c.order(running)?.finished_at).not.toBeNull();
  });

  test("a new commit of the pull request cancels the older plan and its waiting jobs, not its own", () => {
    const c = chain();
    const [old, head] = ["1".repeat(40), "2".repeat(40)];
    const push = () => c.store.enqueue({ repo: c.store.getRepo(c.user.repoId)!, sha: head, pr: 7, userId: c.user.id, command: null });
    expect(push()).toMatchObject({ ok: true, created: true });
    const plans = [old, head].map((sha) => c.plan({ sha, pr: 7 }));
    const jobs = [old, head].map((sha, i) => c.job({ planId: plans[i]!, sha, pr: 7, createdAt: i + 1 }));
    expect(push()).toMatchObject({ ok: true, created: false });
    const states = plans.map((p) => c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state);
    expect({ states, jobs: jobs.map(c.status) }).toEqual({ states: ["cancelled", "ready"], jobs: ["cancelled", "queued"] });
  });

  test("a shared commit hands the plan and its job run to the other PR, then the second release cancels them", () => {
    const c = chain();
    const sha = "c".repeat(40);
    const p = c.plan({ sha, pr: 7 });
    c.db.query("INSERT INTO commit_plan_prs(plan_id, pr) VALUES (?, 8)").run(p);
    const run = c.job({ planId: p, sha, pr: 7, createdAt: 1 });
    c.store.cancelPr(c.user.repoId, 7);
    expect(c.db.query<{ pr: number | null; state: string }, [number]>("SELECT pr, state FROM commit_plans WHERE id = ?").get(p)).toEqual({ pr: 8, state: "ready" });
    expect(c.db.query<{ pr: number | null; status: string }, [string]>("SELECT pr, status FROM runs WHERE id = ?").get(run)).toEqual({ pr: 8, status: "queued" });
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM commit_plan_prs").get()!.n).toBe(0);
    c.store.cancelPr(c.user.repoId, 8);
    expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state).toBe("cancelled");
    expect(c.status(run)).toBe("cancelled");
  });

  test("disabling a repository and deleting a user cancel reading and ready plans", () => {
    const c = chain();
    const reading = c.plan({ sha: "d".repeat(40), state: "reading" });
    const ready = c.plan({ sha: "e".repeat(40), state: "ready" });
    c.store.disableRepos([c.user.repoId]);
    expect(c.db.query<{ id: number; state: string }, []>("SELECT id,state FROM commit_plans ORDER BY id").all())
      .toEqual([{ id: reading, state: "cancelled" }, { id: ready, state: "cancelled" }]);

    const c2 = chain();
    const p1 = c2.plan({ sha: "d".repeat(40), state: "reading" });
    const p2 = c2.plan({ sha: "e".repeat(40), state: "ready" });
    c2.store.deleteUser(c2.user.id);
    expect(c2.db.query<{ id: number; state: string }, []>("SELECT id,state FROM commit_plans ORDER BY id").all())
      .toEqual([{ id: p1, state: "cancelled" }, { id: p2, state: "cancelled" }]);
  });
});

test("two servers settling the same disk shortage queue one retry and leave one attempt=2 row", async () => {
  const c = chain({ biggerLabel: "big-disk" });
  const sha = "a".repeat(40);
  const p = c.plan({ sha });
  const first = c.job({ planId: p, sha });
  await c.pump.tick();
  c.startRun(first);
  await c.pump.tick();
  c.finishRun(first, "failure", runnerReport({ status: "error", log: `error: failed to extract package\n${DISK_NOTE}` }));
  const other = new Pump(c.ledger, c.partners, c.now);
  await Promise.all([c.pump.tick(), other.tick()]);
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM run_jobs WHERE attempt = 2").get()!.n).toBe(1);
  expect(c.spent()).toBe(0);
});

test("closeBlocked and finishPlans still run while the stop switch is set", async () => {
  const c = chain();
  const sha = "b".repeat(40);
  const p = c.plan({ sha });
  c.job({ planId: p, sha, status: "failed", jobId: "a", createdAt: 1 });
  const target = c.job({ planId: p, sha, jobId: "b", needs: '["a"]', createdAt: 2 });
  const stopped = new Pump(c.ledger, { ...c.partners, stopped: () => true }, c.now);
  await stopped.tick();
  expect(c.status(target)).toBe("error");
  expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state).toBe("done");
  expect(c.dispatched).toEqual([]);
});

test("refund script keeps the free first disk run and a charged retry plus three different jobs, and refunds only a duplicate of the same job", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-job-refund-"));
  try {
    const path = join(dir, "state.sqlite"), audit = join(dir, "audit.jsonl"), manual = join(dir, "manual.txt");
    const guard = join(import.meta.dir, "../ops/duplicate-run-guard.py");
    const SINCE = 1_800_000_000_000;
    const db = openDb(path);
    dbs.push(db);
    db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (42,'u@test',1,42)").run();
    db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,'o/r',1,'main',1,42,1)").run();
    const sha = "c".repeat(40);
    const planId = addPlan(db, { repoId: 1, sha, userId: 42, state: "ready" });
    const keyA = runJobKey(".github/workflows/ci.yml", "test", {});
    const keyB = runJobKey(".github/workflows/ci.yml", "lint", {});
    const keyC = runJobKey(".github/workflows/ci.yml", "build", {});
    const keyD = runJobKey(".github/workflows/ci.yml", "docs", {});
    const seedRun = (database: Database, id: string, key: string, attempt: number, status: string, testsRan: number, diskBilled: number, seconds: number, created: number, log: string | null = null) => {
      database.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,finished_at,source,log) VALUES (?,1,'o/r',?,42,?,?,?,'job',?)")
        .run(id, sha, status, created, created + 1000, log);
      database.query("INSERT INTO fish_orders(run_id,state,requested_at,seconds,finished_at,tests_ran,disk_billed) VALUES (?,'closed',?,?,?,?,?)")
        .run(id, created, seconds, created + 1000, testsRan, diskBilled);
      database.query("INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt) VALUES (?,?,'.github/workflows/ci.yml','j','{}','j','[]',NULL,?,?)")
        .run(id, planId, key, attempt);
    };
    const diskLog = `[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n`;
    seedRun(db, "a1", keyA, 1, "error", 0, 0, 30, SINCE + 1000, diskLog);
    seedRun(db, "a2", keyA, 2, "error", 0, 1, 30, SINCE + 2000);
    seedRun(db, "b1", keyB, 1, "passed", 1, 0, 10, SINCE + 3000);
    seedRun(db, "c1", keyC, 1, "passed", 1, 0, 20, SINCE + 4000);
    seedRun(db, "d1", keyD, 1, "passed", 1, 0, 30, SINCE + 5000);
    db.close();
    dbs.pop();
    const run = () => Bun.spawnSync(["python3", guard, "--apply", "--db", path, "--audit", audit, "--manual", manual, "--grants", "/dev/null"], { stdout: "pipe", stderr: "pipe" });
    let proc = run();
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).not.toContain("REFUND");
    expect(proc.stdout.toString()).not.toContain("DUP");
    let check = openDb(path);
    expect(check.query<{ n: number }, []>("SELECT COUNT(*) n FROM credit_refunds").get()!.n).toBe(0);
    seedRun(check, "b2", keyB, 2, "passed", 1, 0, 15, SINCE + 6000);
    check.close();
    proc = run();
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("REFUND");
    check = openDb(path);
    expect(check.query<{ n: number }, []>("SELECT COUNT(*) n FROM credit_refunds").get()!.n).toBe(1);
    expect(check.query<{ run_id: string }, []>("SELECT run_id FROM credit_refunds").get()!.run_id).toBe("b2");
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("label (jit) runs use the shared non-job limit: 3 active jobs allow one, the account total blocks it, and without job rows the pick matches today's SQL", () => {
  const c = chain();
  const sha = "a".repeat(40);
  const p = c.plan({ sha });
  for (let i = 0; i < 3; i += 1) c.job({ planId: p, sha, status: "running", jobId: `job-${i}`, createdAt: 1 + i });
  const jitId = "jit-1";
  c.db.query(`INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,gh_job_id,runner_label,source,gh_install)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, 9001, 'openci-2vcpu', 'jit', 77)`)
    .run(jitId, c.user.repoId, c.user.repo, "b".repeat(40), c.user.id, c.now());
  const jit = new JitLedger(c.db, c.store, new JitStore(c.db, c.store, c.config, c.now), c.now);
  expect(jit.next()?.id).toBe(jitId);
  c.job({ planId: p, sha, status: "running", jobId: "job-3", createdAt: 10 });
  expect(jit.next()).toBeNull();

  const config = settings({ OPENCI_USER_CONCURRENCY: "1:2,2:1", OPENCI_CREDIT_BACK_OF_QUEUE: "-50", OPENCI_CREDIT_REFUSE: "-100" });
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  for (let round = 0; round < 200; round += 1) {
    const db = openDb(":memory:");
    try {
      const now = 1_800_000_000_000;
      const store = new Store(db, config, () => now);
      const ledger = new JitLedger(db, store, new JitStore(db, store, config, () => now), () => now);
      for (let u = 1; u <= 3; u += 1) {
        db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
        db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,?,1,2,2)").run(u, Math.floor(rnd() * 120));
      }
      for (let r = 1; r <= 2; r += 1) {
        db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,1,1)").run(r, `o/r${r}`);
      }
      for (let i = 0; i < 10; i += 1) {
        const id = `r${i}`;
        const jitRun = rnd() < 0.7;
        const status = pick(["queued", "queued", "running", "passed"] as RunStatus[]);
        db.query(`INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,gh_job_id,runner_label,source,gh_install)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, 1 + Math.floor(rnd() * 2), "o/r1", i.toString(16).padStart(40, "0"), 1 + Math.floor(rnd() * 3),
          status, Math.floor(rnd() * 1000), jitRun ? 9000 + i : null, jitRun ? "openci-2vcpu" : null,
          jitRun ? "jit" : null, jitRun ? (rnd() < 0.5 ? 77 : 78) : null,
        );
        if (rnd() < 0.85) {
          const requested = rnd() < 0.6 ? now - 60_000 : null;
          const finished = rnd() < 0.5 ? now - 30_000 : null;
          const payer = rnd() < 0.25 ? 1 + Math.floor(rnd() * 3) : null;
          const lastSeen = rnd() < 0.4 ? now - 40_000 : now - 10_000;
          db.query("INSERT INTO fish_orders(run_id,state,requested_at,finished_at,payer,seconds,last_seen,timeout_sec) VALUES (?,?,?,?,?,?,?,300)")
            .run(id, finished !== null ? "closed" : "running", requested, finished, payer, rnd() < 0.7 ? Math.floor(rnd() * 50) : null, lastSeen);
        }
      }
      const oldSql = `SELECT r.id FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id
        WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
          AND r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
          AND (o.last_seen IS NULL OR o.last_seen <= ?1)
          AND NOT EXISTS (SELECT 1 FROM fish_orders a JOIN runs x ON x.id=a.run_id
            WHERE x.source='jit' AND a.requested_at IS NOT NULL AND a.finished_at IS NULL
            AND (x.gh_install=r.gh_install OR COALESCE(a.payer,x.user_id)=r.user_id))
          AND ${oldUserActiveSql("r.user_id")} < ${store.userConcurrencySql("r.user_id")}
          AND ${balanceSql("r.user_id")} > ?3
        ORDER BY ${balanceSql("r.user_id")} <= ?2, r.created_at, r.id LIMIT 1`;
      const oldId = db.query<{ id: string }, [number, number, number]>(oldSql).get(now - 30_000, store.credits.backOfQueue, store.credits.refuse)?.id ?? null;
      const newId = ledger.next()?.id ?? null;
      expect({ round, id: newId }).toEqual({ round, id: oldId });
    } finally {
      db.close();
    }
  }
});

test("a tick without job runs takes no write lock and writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-job-lock-"));
  const path = join(dir, "state.sqlite");
  const c = chain({ path });
  const single = c.enqueueSingle("a".repeat(40));
  const lock = new Database(path);
  try {
    lock.run("BEGIN IMMEDIATE");
    const stopped = new Pump(c.ledger, { ...c.partners, stopped: () => true }, c.now);
    await stopped.tick();
    expect(c.status(single)).toBe("queued");
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders").get()!.n).toBe(0);
  } finally {
    lock.run("ROLLBACK");
    lock.close();
    c.db.close();
    dbs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unproved job report with no matched order ends as error, free, and does not use the account's unmatched result count", async () => {
  const c = chain();
  for (let i = 0; i < 4; i += 1) {
    const sha = i.toString(16).padStart(40, "0");
    const p = c.plan({ sha });
    const key = runJobKey(".github/workflows/ci.yml", `job${i}`, {});
    const id = c.job({ planId: p, sha, jobId: `job${i}`, jobKey: key, createdAt: 10 + i });
    await c.pump.tick();
    expect(c.dispatched.at(-1)?.runId).toBe(id);
    c.advance(150_000);
    const report: Record<string, unknown> = { status: "passed", log: "ok" };
    if (i > 0) report.scope = scopeFor(key, 3, "0".repeat(64));
    c.completeFlow(id, "success", runnerReport(report));
    await c.pump.tick();
    expect(c.status(id)).toBe("error");
    expect(c.spent()).toBe(0);
    expect(c.order(id)?.close_reason).toBe(i === 0 ? "scope-missing" : "scope-mismatch");
  }
  expect(c.store.unmatchedResultAllowed(c.user.id)).toBe(true);
  const sha = "f".repeat(40);
  const p = c.plan({ sha });
  const key = runJobKey(".github/workflows/ci.yml", "ok", {});
  const id = c.job({ planId: p, sha, jobId: "ok", jobKey: key, createdAt: 100 });
  await c.pump.tick();
  c.advance(150_000);
  c.completeFlow(id, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key) }));
  await c.pump.tick();
  expect(c.status(id)).toBe("passed");
  expect(c.spent()).toBe(0);
});

test("a plan cancelled while one of its jobs is being ordered never orders twice or charges for unused time", async () => {
  {
    const c = chain();
    const sha = "a".repeat(40);
    const p = c.plan({ sha, pr: 7 });
    const jobId = c.job({ planId: p, sha, pr: 7, createdAt: 1 });
    const pump = new Pump(c.ledger, {
      ...c.partners,
      visible: async () => { c.store.cancelPr(c.user.repoId, 7); return true; },
    }, c.now);
    await pump.tick();
    expect(c.dispatched).toEqual([]);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders").get()!.n).toBe(0);
    expect(c.status(jobId)).toBe("cancelled");
    expect(c.spent()).toBe(0);
    expect(c.db.query<{ state: string }, [number]>("SELECT state FROM commit_plans WHERE id = ?").get(p)?.state).toBe("cancelled");
  }
  {
    const c = chain();
    const sha = "b".repeat(40);
    const p = c.plan({ sha, pr: 7 });
    const jobId = c.job({ planId: p, sha, pr: 7, createdAt: 1 });
    let dispatches = 0;
    const pump = new Pump(c.ledger, {
      ...c.partners,
      github: {
        lookup: async () => ({ find: async () => null }),
        cancel: async () => {},
        dispatch: async (_input: Parameters<typeof c.partners.github.dispatch>[0], shouldStop?: () => boolean) => {
          c.store.cancelPr(c.user.repoId, 7);
          expect(shouldStop?.()).toBe(true);
          dispatches += 1;
          return false;
        },
      } as unknown as typeof c.partners.github,
    }, c.now);
    await pump.tick();
    expect(dispatches).toBe(1);
    expect(c.dispatched).toEqual([]);
    expect(c.status(jobId)).toBe("cancelled");
    expect(c.db.query<{ requested_at: number | null; reserved: number }, [string]>("SELECT requested_at, reserved FROM fish_orders WHERE run_id = ?").get(jobId))
      .toMatchObject({ requested_at: null, reserved: 0 });
    expect(c.spent()).toBe(0);
    await pump.tick();
    expect(dispatches).toBe(1);
    expect(c.db.query<{ requested_at: number | null; reserved: number }, [string]>("SELECT requested_at, reserved FROM fish_orders WHERE run_id = ?").get(jobId))
      .toMatchObject({ requested_at: null, reserved: 0 });
  }
});

test("a 1349fbbb database with rows in run_jobs opens, gains the new columns and keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-old-db-"));
  try {
    const path = join(dir, "state.sqlite");
    const old = openDb(path);
    old.query("INSERT INTO users(id,email,created_at,github_id) VALUES (1,'u@test',1,1)").run();
    old.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,'o/r',1,'main',1,1,1)").run();
    const sha = "a".repeat(40);
    const planId = addPlan(old, { repoId: 1, sha, userId: 1, state: "ready" });
    const runId = addJob(old, { planId, repoId: 1, repo: "o/r", sha, userId: 1 });
    old.query("INSERT INTO fish_orders(run_id,state,seconds) VALUES (?,'closed',12)").run(runId);
    old.run("ALTER TABLE run_jobs DROP COLUMN event");
    old.run("ALTER TABLE run_jobs DROP COLUMN tests");
    old.run("ALTER TABLE fish_orders DROP COLUMN close_reason");
    expect(old.query<{ name: string }, []>("PRAGMA table_info(run_jobs)").all().map((c) => c.name)).not.toContain("event");
    const before = old.query<Record<string, unknown>, [string]>("SELECT * FROM run_jobs WHERE run_id = ?").get(runId)!;
    const beforeOrder = old.query<Record<string, unknown>, [string]>("SELECT * FROM fish_orders WHERE run_id = ?").get(runId)!;
    old.close();
    const reopened = openDb(path);
    try {
      expect(reopened.query<{ name: string }, []>("PRAGMA table_info(run_jobs)").all().map((c) => c.name)).toEqual(expect.arrayContaining(["event", "tests", "needs_state"]));
      expect(reopened.query<{ name: string }, []>("PRAGMA table_info(fish_orders)").all().map((c) => c.name)).toContain("close_reason");
      expect(reopened.query<Record<string, unknown>, [string]>("SELECT * FROM run_jobs WHERE run_id = ?").get(runId)).toEqual({ ...before, event: "pull_request", tests: null, needs_state: null });
      expect(reopened.query<Record<string, unknown>, [string]>("SELECT * FROM fish_orders WHERE run_id = ?").get(runId)).toEqual({ ...beforeOrder, close_reason: null });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a job run whose job ended red although its report says passed, with a disk note in its log, gets no free retry", async () => {
  const c = chain({ biggerLabel: "big-disk" });
  const sha = "c".repeat(40);
  const p = c.plan({ sha });
  const key = runJobKey(".github/workflows/ci.yml", "test", {});
  const id = c.job({ planId: p, sha, jobKey: key });
  await c.pump.tick();
  c.startRun(id);
  await c.pump.tick();
  const report = runnerReport({ status: "passed", log: `error: failed to extract package\n${DISK_NOTE}`, scope: scopeFor(key) });
  c.finishRun(id, "failure", report);
  await c.pump.tick();
  expect(c.status(id)).toBe("error");
  expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
  expect(c.order(id)).toMatchObject({ tests_ran: 0, disk_billed: 0, needs_bigger: 0 });
  expect(c.spent()).toBe(0);
});

test("pick matches today's SQL over seeded random states with job runs, needs, payers, limits and finite compute", () => {
  // parallelRepos is set, so the order is by every active run, as in today's SQL. The refusal line at NO_LIMIT leaves the held amount out.
  const config = settings({
    OPENCI_PARALLEL_REPOS: "o/r1", OPENCI_USER_CONCURRENCY: "1:2,2:1", OPENCI_PARALLEL_ACCOUNT_JOBS: "3",
    OPENCI_CREDIT_BACK_OF_QUEUE: "-50",
  }, { jobTimeoutSec: 600, limits: { ...settings().limits, accountComputeSecPerDay: 3600 } });
  const now = 1_800_000_000_000;
  let seed = 0x51ed270b;
  const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  const oldActive = (user: string, only = "") => `((SELECT COUNT(*) FROM runs x LEFT JOIN fish_orders a ON a.run_id=x.id
      WHERE x.user_id=${user} AND a.payer IS NULL AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL)) ${only})
    + (SELECT COUNT(*) FROM fish_orders a JOIN runs x ON x.id=a.run_id WHERE a.payer=${user} AND (x.status='running' OR (a.requested_at IS NOT NULL AND a.finished_at IS NULL)) ${only}))`;
  const oldNeeds = `json_each(CASE WHEN NOT json_valid(j.needs) THEN '[null]' WHEN json_type(j.needs)='array' THEN j.needs ELSE '[null]' END) n
    LEFT JOIN run_jobs d ON n.type='text' AND d.plan_id=j.plan_id AND d.workflow_file=j.workflow_file AND d.job_id=n.value
      AND NOT EXISTS (SELECT 1 FROM run_jobs later WHERE later.plan_id=d.plan_id AND later.job_key=d.job_key AND later.attempt>d.attempt)
    LEFT JOIN runs dr ON dr.id=d.run_id`;
  const oldNeedsPassed = `NOT EXISTS (SELECT 1 FROM ${oldNeeds} WHERE dr.status IS NOT 'passed')`;
  const userLimit = config.userConcurrency ? `(CASE r.user_id ${[...config.userConcurrency].map(([u, l]) => `WHEN ${u} THEN ${l}`).join(" ")} ELSE 1 END)` : "1";
  const jobLimit = config.userConcurrency ? `(CASE r.user_id ${[...config.userConcurrency].map(([u, l]) => `WHEN ${u} THEN ${l}`).join(" ")} ELSE 3 END)` : "3";
  const oldNonJob = `(${oldActive("r.user_id")} < ${userLimit} OR (EXISTS (SELECT 1 FROM runs xj LEFT JOIN fish_orders aj ON aj.run_id=xj.id
      WHERE xj.source='job' AND (xj.status='running' OR (aj.requested_at IS NOT NULL AND aj.finished_at IS NULL))
        AND ((xj.user_id=r.user_id AND aj.payer IS NULL) OR aj.payer=r.user_id))
    AND ${oldActive("r.user_id", "AND x.source IS NOT 'job'")} < ${userLimit}
    AND ${oldActive("r.user_id")} < MAX(${userLimit}, ${jobLimit})))`;
  const oldSql = `SELECT r.id FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id LEFT JOIN run_jobs j ON j.run_id=r.id
    JOIN repos p ON p.id=r.repo_id AND p.enabled=1 AND p.full_name=r.repo
    WHERE r.status='queued' AND (r.source IS NULL OR r.source='job') AND r.user_id IS NOT NULL AND o.requested_at IS NULL
      AND CASE WHEN r.source='job' THEN j.run_id IS NOT NULL AND ${oldActive("r.user_id")} < ${jobLimit} AND ${oldNeedsPassed}
        ELSE ${oldNonJob} END
      AND ${balanceSql("r.user_id")} > $refuse
      AND (${storeCompute("r.user_id")} = 0 OR 3600000 - ${storeUsed("r.user_id")} - ${storeCompute("r.user_id")} >= 1000)
    ORDER BY ${balanceSql("r.user_id")} <= $back, ${oldActive("r.user_id")},
      (SELECT MAX(a.requested_at) FROM fish_orders a JOIN runs x ON x.id=a.run_id
        WHERE COALESCE(a.payer,x.user_id)=r.user_id AND (a.finished_at IS NULL OR a.finished_at > $since)), r.created_at, r.id LIMIT 1`;
  function storeCompute(user: string) {
    return `(SELECT COALESCE(SUM(MAX(0, COALESCE(o.timeout_sec,300)*1000 - COALESCE(
      (SELECT MIN($now, t.started_at+t.limit_ms)-t.started_at FROM attempts t WHERE t.run_id=o.run_id),0))),0)
      FROM fish_orders o JOIN runs q ON q.id=o.run_id
      WHERE q.source IS NOT 'jit' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL AND q.user_id=${user})`;
  }
  function storeUsed(user: string) {
    return `(SELECT COALESCE(SUM(MAX(0, MIN(COALESCE(ended_at, started_at + limit_ms), started_at + limit_ms, $now) - MAX(started_at, $since))), 0)
      FROM attempts WHERE user_id=${user} AND started_at + limit_ms > $since)`;
  }
  for (let round = 0; round < 200; round += 1) {
    const db = openDb(":memory:");
    try {
      const store = new Store(db, config, () => now);
      const ledger = new FishLedger(db, store, () => now);
      for (let u = 1; u <= 3; u += 1) {
        db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
        db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,?,1,2,2)").run(u, Math.floor(rnd() * 150));
        db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)").run(u, `o/r${u}`, u);
      }
      for (let u = 1; u <= 3; u += 1) {
        const planSha = ("a" + u).padEnd(40, "0");
        const planId = addPlan(db, { repoId: u, sha: planSha, userId: u, state: "ready", createdAt: 1 });
        for (let h = 0; h < 12; h += 1) {
          const id = `h-${u}-${h}`;
          const status = pick(["passed", "failed", "error", "cancelled"] as RunStatus[]);
          db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,NULL)")
            .run(id, u, `o/r${u}`, `h${u}${h}`.padEnd(40, "0"), u, status, now - 2 * DAY_MS + h * 1000);
          const payer = rnd() < 0.4 ? 1 + Math.floor(rnd() * 3) : null;
          db.query(`INSERT INTO fish_orders(run_id,state,requested_at,finished_at,payer,seconds,timeout_sec,tests_ran,disk_billed)
            VALUES (?,'closed',?,?,?,?,300,?,?)`).run(id, now - 2 * DAY_MS + h * 1000, now - 2 * DAY_MS + h * 1000 + 5000,
            payer, rnd() < 0.8 ? Math.floor(rnd() * 60) : null, rnd() < 0.3 ? 1 : 0, rnd() < 0.3 ? 1 : 0);
          if (h % 2 === 0) {
            const started = h % 4 === 0 ? now - Math.floor(rnd() * 500_000) : now - 2 * DAY_MS;
            db.query("INSERT INTO attempts(run_id,user_id,started_at,limit_ms,ended_at) VALUES (?,?,?,?,?)")
              .run(id, u, started, 300_000, rnd() < 0.5 ? started + 20_000 : null);
          }
        }
        if (rnd() < 0.8) {
          const depKey = runJobKey(".github/workflows/ci.yml", "dep", {});
          const attempts = rnd() < 0.4 ? 2 : 1;
          for (let a = 1; a <= attempts; a += 1) {
            const depId = `dep-${u}-${a}`;
            const status = pick(["queued", "running", "passed", "failed", "error", "cancelled"] as RunStatus[]);
            db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,'job')")
              .run(depId, u, `o/r${u}`, planSha, u, status, Math.floor(rnd() * 1000));
            db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
              VALUES (?,?,'.github/workflows/ci.yml','dep','{}','dep','[]',NULL,?,?,'pull_request',NULL)`).run(depId, planId, depKey, a);
          }
        }
        for (let i = 0; i < 5; i += 1) {
          const id = `q-${u}-${i}`;
          const jobId = `job${i}`;
          const key = runJobKey(".github/workflows/ci.yml", jobId, {});
          const needs = pick(["[]", '["dep"]', '["missing"]', "not-json", '["dep","missing"]']);
          db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'queued',?,'job')")
            .run(id, u, `o/r${u}`, planSha, u, Math.floor(rnd() * 1000));
          db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
            VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,?,NULL,?,1,'pull_request',NULL)`).run(id, planId, jobId, jobId, needs, key);
        }
        for (let a = 0; a < 1 + Math.floor(rnd() * 3); a += 1) {
          const id = `a-${u}-${a}`;
          const status = pick(["running", "passed", "failed", "error", "cancelled"] as RunStatus[]);
          const jobId = `active${a}`;
          const single = rnd() < 0.4;
          db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,?)")
            .run(id, u, `o/r${u}`, single ? `b${u}${a}`.padEnd(40, "0") : planSha, u, status, Math.floor(rnd() * 1000), single ? null : "job");
          if (!single) db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
            VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,'[]',NULL,?,1,'pull_request',NULL)`).run(id, planId, jobId, jobId, runJobKey(".github/workflows/ci.yml", jobId, {}));
          if (rnd() < 0.75) {
            const requested = rnd() < 0.55 ? now - 60_000 - Math.floor(rnd() * 5) * 1000 : null;
            const finished = rnd() < 0.45 ? now - 30_000 : null;
            const payer = rnd() < 0.35 ? 1 + Math.floor(rnd() * 3) : null;
            const timeout = pick([60, 300, 600]);
            db.query(`INSERT INTO fish_orders(run_id,state,requested_at,finished_at,payer,seconds,timeout_sec,last_seen,tests_ran,disk_billed)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, finished !== null ? "closed" : "running", requested, finished, payer,
              rnd() < 0.7 ? Math.floor(rnd() * 60) : null, timeout, now - 10_000, rnd() < 0.2 ? 1 : 0, rnd() < 0.2 ? 1 : 0);
            if (rnd() < 0.7) {
              const started = now - Math.floor(rnd() * 500_000);
              db.query("INSERT INTO attempts(run_id,user_id,started_at,limit_ms,ended_at) VALUES (?,?,?,?,?)")
                .run(id, u, started, timeout * 1000, rnd() < 0.4 ? started + Math.floor(rnd() * 100_000) : null);
            }
          }
        }
        for (let s = 0; s < 2; s += 1) {
          const id = `s-${u}-${s}`;
          db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'queued',?,NULL)")
            .run(id, u, `o/r${u}`, `s${u}${s}`.padEnd(40, "0"), u, Math.floor(rnd() * 1000));
          if (rnd() < 0.5) {
            db.query("INSERT INTO fish_orders(run_id,state,payer,timeout_sec) VALUES (?,'waiting',?,300)")
              .run(id, rnd() < 0.3 ? 1 + Math.floor(rnd() * 3) : null);
          }
        }
        for (let c = 0; c < 2; c += 1) {
          const id = `c-${u}-${c}`;
          const status = pick(["passed", "error", "cancelled"] as RunStatus[]);
          db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,?,?,'job')")
            .run(id, u, `o/r${u}`, planSha, u, status, Math.floor(rnd() * 1000));
          db.query("INSERT INTO fish_orders(run_id,state,requested_at,finished_at,payer,seconds,timeout_sec,tests_ran,disk_billed) VALUES (?,'closed',?,?,?,?,300,?,?)")
            .run(id, now - 120_000, now - 60_000, rnd() < 0.2 ? 1 + Math.floor(rnd() * 3) : null, Math.floor(rnd() * 80), rnd() < 0.3 ? 1 : 0, rnd() < 0.3 ? 1 : 0);
        }
      }
      const params = { $refuse: store.credits.refuse, $back: store.credits.backOfQueue, $now: now, $since: now - DAY_MS };
      ledger.closeBlocked();
      const oldId = db.query<{ id: string }, typeof params>(oldSql).get(params)?.id ?? null;
      const newId = ledger.next()?.id ?? null;
      expect({ round, id: newId }).toEqual({ round, id: oldId });
      for (let step = 0; step < 2; step += 1) {
        const runs = db.query<{ id: string }, []>("SELECT id FROM runs").all();
        const changed = pick(runs);
        const status = pick(["queued", "running", "passed", "failed", "error", "cancelled"] as RunStatus[]);
        db.query("UPDATE runs SET status = ? WHERE id = ?").run(status, changed.id);
        ledger.closeBlocked();
        const oldAfter = db.query<{ id: string }, typeof params>(oldSql).get(params)?.id ?? null;
        const newAfter = ledger.next()?.id ?? null;
        expect({ round, step, id: newAfter }).toEqual({ round, step, id: oldAfter });
      }
    } finally {
      db.close();
    }
  }
});

test("scale: next() and closeBlocked() stay fast with 4,000 waiting jobs", { timeout: 60_000 }, () => {
  const now = 1_800_000_000_000;
  const make = (count: number, dep: "missing" | "running" | "passed", needs: string, active = 0) => {
    const db = openDb(":memory:");
    dbs.push(db);
    const store = new Store(db, settings(), () => now);
    const ledger = new FishLedger(db, store, () => now);
    db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (1,'u@t',1,1)").run();
    db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (1,100000,1,2,2)").run();
    db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,'o/r',1,'main',1,1,1)").run();
    const planId = db.query<{ id: number }, [string]>("INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,state,created_at) VALUES (1,?,NULL,1,'pull_request','ready',1) RETURNING id")
      .get("a".repeat(40))!.id;
    const insertRun = db.prepare("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,1,'o/r',?,1,?,?,'job')");
    const insertJob = db.prepare(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
      VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,?,NULL,?,1,'pull_request',NULL)`);
    db.transaction(() => {
      if (dep !== "missing") {
        insertRun.run("dep", "a".repeat(40), dep, 1);
        insertJob.run("dep", planId, "dep", "dep", "[]", runJobKey(".github/workflows/ci.yml", "dep", {}));
      }
      for (let i = 0; i < active; i += 1) {
        insertRun.run(`act${i}`, "a".repeat(40), "running", 2 + i);
        insertJob.run(`act${i}`, planId, `act${i}`, `act${i}`, "[]", runJobKey(".github/workflows/ci.yml", `act${i}`, {}));
      }
      for (let i = 0; i < count; i += 1) {
        const id = `r${i}`;
        insertRun.run(id, "b".repeat(40), "queued", 1000 + i);
        insertJob.run(id, planId, `j${i}`, `j${i}`, needs, runJobKey(".github/workflows/ci.yml", `j${i}`, {}));
      }
    })();
    return { db, ledger };
  };
  const timed = (fn: () => void) => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };
  const one = make(4000, "missing", "[]");
  const picks = { one: null as string | null, blocked: null as string | null };
  const nextMs = timed(() => { picks.one = one.ledger.next()?.id ?? null; });
  expect(picks.one).toBe("r0");
  const blocked = make(4000, "missing", '["dep"]', 4);
  const blockedMs = timed(() => { picks.blocked = blocked.ledger.next()?.id ?? null; });
  expect(picks.blocked).toBeNull();
  const missing = make(4000, "missing", '["dep"]');
  let missingClosed = 0;
  const missingMs = timed(() => { for (;;) { const n = missing.ledger.closeBlocked(); missingClosed += n; if (n === 0) break; } });
  const running = make(4000, "running", '["dep"]');
  let runningClosed = 0;
  const runningMs = timed(() => { runningClosed = running.ledger.closeBlocked(); });
  const passed = make(4000, "passed", '["dep"]');
  let passedClosed = 0;
  const passedMs = timed(() => { passedClosed = passed.ledger.closeBlocked(); });
  expect(nextMs).toBeLessThan(500);
  expect(blockedMs).toBeLessThan(500);
  expect(missingMs).toBeLessThan(1000);
  expect(runningMs).toBeLessThan(1000);
  expect(passedMs).toBeLessThan(1000);
  expect({ missingClosed, runningClosed, passedClosed }).toEqual({ missingClosed: 4000, runningClosed: 0, passedClosed: 0 });
  const indexPlan = one.db.query<{ detail: string }, [number, string, string]>("EXPLAIN QUERY PLAN SELECT 1 FROM run_jobs d WHERE d.plan_id = ? AND d.workflow_file = ? AND d.job_id = ?")
    .all(1, ".github/workflows/ci.yml", "dep").map((row) => row.detail).join("\n");
  expect(indexPlan).toContain("run_jobs_plan_job");
});

test("10,000 queued jobs across 50 accounts use materialized waiting, account and needs rows", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  const insertUser = db.prepare("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)");
  const insertCredit = db.prepare("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,100000,1,2,2)");
  const insertRepo = db.prepare("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)");
  const insertPlan = db.prepare("INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,state,created_at) VALUES (?,?,NULL,?,'pull_request','ready',1)");
  const insertRun = db.prepare("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'queued',?,'job')");
  const insertJob = db.prepare(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
    VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,'[]',NULL,?,1,'pull_request',NULL)`);
  db.transaction(() => {
    for (let u = 1; u <= 50; u += 1) {
      insertUser.run(u, `u${u}@t`, u);
      insertCredit.run(u);
      insertRepo.run(u, `o/r${u}`, u);
      const sha = u.toString(16).padStart(40, "0");
      insertPlan.run(u, sha, u);
      const planId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
      for (let i = 0; i < 200; i += 1) {
        const id = `u${u}-r${i}`;
        insertRun.run(id, u, `o/r${u}`, sha, u, 1000 + (u - 1) * 200 + i);
        insertJob.run(id, planId, `j${i}`, `j${i}`, runJobKey(".github/workflows/ci.yml", `j${i}`, {}));
      }
    }
  })();
  const originalQuery = db.query.bind(db);
  let captured = "";
  db.query = ((sql: string, ...args: unknown[]) => {
    if (sql.includes("WITH waiting")) captured = sql;
    return (originalQuery as (...a: unknown[]) => unknown)(sql, ...args);
  }) as typeof db.query;
  const pick = ledger.next();
  db.query = originalQuery;
  expect(pick?.id).toBe("u1-r0");
  const plan = db.query<{ detail: string }, Record<string, number>>(`EXPLAIN QUERY PLAN ${captured}`)
    .all({ $refuse: store.credits.refuse, $back: store.credits.backOfQueue, $now: now, $since: now - DAY_MS })
    .map((row) => row.detail).join("\n");
  expect(plan).toContain("MATERIALIZE waiting");
  expect(plan).toContain("MATERIALIZE accounts");
  expect(plan).not.toContain("passed_jobs");
  expect(plan).not.toContain("json_each");
});

test("next() plan does not walk past runs or attempts without compute or credit limits", () => {
  const now = 1_800_000_000_000;
  const db = openDb(":memory:");
  dbs.push(db);
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  db.transaction(() => {
    for (let u = 1; u <= 2; u += 1) {
      db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
      db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,1000,1,2,2)").run(u);
      db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)").run(u, `o/r${u}`, u);
      const sha = (`s${u}`).padEnd(40, "0");
      for (let h = 0; h < 50; h += 1) {
        const id = `h-${u}-${h}`;
        db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'passed',?,NULL)")
          .run(id, u, `o/r${u}`, sha, u, h);
        db.query("INSERT INTO fish_orders(run_id,state,requested_at,finished_at,seconds,timeout_sec) VALUES (?,'closed',?,?,30,600)")
          .run(id, now - 2 * DAY_MS, now - 2 * DAY_MS + 1000);
        db.query("INSERT INTO attempts(run_id,user_id,started_at,limit_ms,ended_at) VALUES (?,?,?,?,?)")
          .run(id, u, now - 2 * DAY_MS, 600_000, now - 2 * DAY_MS + 30_000);
      }
      db.query("INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,state,created_at) VALUES (?,?,NULL,?,'pull_request','ready',1)").run(u, sha, u);
      const planId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
      db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'queued',?,'job')")
        .run(`q-${u}`, u, `o/r${u}`, sha, u, 100);
      db.query("INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests) VALUES (?,?,'.github/workflows/ci.yml','j','{}','j','[]',NULL,?,1,'pull_request',NULL)")
        .run(`q-${u}`, planId, runJobKey(".github/workflows/ci.yml", "j", {}));
    }
  })();
  const originalQuery = db.query.bind(db);
  let captured = "";
  db.query = ((sql: string, ...args: unknown[]) => {
    if (sql.includes("WITH waiting")) captured = sql;
    return (originalQuery as (...a: unknown[]) => unknown)(sql, ...args);
  }) as typeof db.query;
  ledger.next();
  db.query = originalQuery;
  const plan = db.query<{ detail: string }, Record<string, number>>(`EXPLAIN QUERY PLAN ${captured}`)
    .all({ $refuse: store.credits.refuse, $back: store.credits.backOfQueue, $now: now, $since: now - DAY_MS })
    .map((row) => row.detail).join("\n");
  expect(plan).not.toContain("runs_user_created");
  expect(plan).not.toContain("SCAN attempts");
  expect(plan).not.toContain("SCAN runs");
});

test("next() returns the full shared-JOIN ticket with every column and value", () => {
  const now = 1_800_000_000_000;
  const db = openDb(":memory:");
  dbs.push(db);
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  const sha = "a".repeat(40);
  db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (1,'u@t',1,1)").run();
  db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,'o/r',1,'main',1,1,1)").run();
  db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES ('r1',1,'o/r',?,1,'queued',1,'job')").run(sha);
  db.query("INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,state,created_at) VALUES (1,?,NULL,1,'pull_request','ready',1)").run(sha);
  const planId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
  db.query("INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests) VALUES ('r1',?,'.github/workflows/ci.yml','j','{}','j','[]',NULL,?,1,'pull_request',NULL)")
    .run(planId, runJobKey(".github/workflows/ci.yml", "j", {}));
  db.query("INSERT INTO fish_orders(run_id,state,requested_at,started_at,public_until,timeout_sec,bigger,not_public) VALUES ('r1','running',NULL,?,?,600,1,1)")
    .run(now, now + 10_000);
  const ticket = ledger.next();
  const recent = ledger.recent().find((t) => t.id === "r1");
  expect(ticket).not.toBeNull();
  expect(recent).toBeDefined();
  expect(Object.keys(ticket!).sort()).toEqual(Object.keys(recent!).sort());
  expect(ticket).toEqual(recent!);
  expect(ticket).toMatchObject({ bigger: 1, not_public: 1 }); // both decide what a shortage costs
});

test.each([["Example/r1", "q-idle"], ["", "q-busy"]])("without job runs an account's running single run counts for the order only when parallel repos are on: %p", (repos, first) => {
  const db = openDb(":memory:");
  dbs.push(db);
  const config = settings({ OPENCI_PARALLEL_REPOS: repos, OPENCI_USER_CONCURRENCY: "1:2,2:2" });
  const store = new Store(db, config, () => 1_800_000_000_000);
  for (const u of [1, 2]) {
    db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
    db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)").run(u, `o/r${u}`, u);
  }
  const add = db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at) VALUES (?,?,?,?,?,?,?)");
  add.run("running", 2, "o/r2", "a".repeat(40), 2, "running", 1);
  add.run("q-busy", 2, "o/r2", "b".repeat(40), 2, "queued", 100);
  add.run("q-idle", 1, "o/r1", "c".repeat(40), 1, "queued", 200);
  expect(new FishLedger(db, store, () => 1_800_000_000_000).next()?.id).toBe(first);
});

test("fairness: lanes 3 and account limit 4 give a freed lane to another account before a job-heavy account", async () => {
  {
    const c = chain({ env: { OPENCI_DISPATCH_LANES: "3", OPENCI_PARALLEL_ACCOUNT_JOBS: "4" } });
    const b = c.addAccount(2);
    const sha = "f".repeat(40);
    const pa = c.plan({ sha });
    const pb = c.plan({ repoId: b.repoId, userId: b.id, sha });
    const aIds = Array.from({ length: 4 }, (_, i) => c.job({ planId: pa, sha, jobId: `a${i}`, createdAt: 1 + i }));
    const bId = c.job({ planId: pb, repoId: b.repoId, repo: b.repo, userId: b.id, sha, jobId: "b0", createdAt: 10 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => d.runId)).toEqual([aIds[0], bId, aIds[1]]);
    expect(c.dispatched).toHaveLength(3);
  }
  {
    const c = chain({ env: { OPENCI_DISPATCH_LANES: "3", OPENCI_PARALLEL_ACCOUNT_JOBS: "4" } });
    const b = c.addAccount(2);
    const sha = "e".repeat(40);
    const pa = c.plan({ sha });
    const pb = c.plan({ repoId: b.repoId, userId: b.id, sha });
    for (let i = 0; i < 2; i += 1) c.job({ planId: pa, sha, status: "running", jobId: `run${i}`, createdAt: 1 + i });
    const aQueued = c.job({ planId: pa, sha, jobId: "a-queued", createdAt: 1 });
    const bQueued = c.job({ planId: pb, repoId: b.repoId, repo: b.repo, userId: b.id, sha, jobId: "b-queued", createdAt: 2 });
    await c.pump.tick();
    expect(c.dispatched.map((d) => d.runId)).toEqual([bQueued, aQueued]);
  }
});

test("credits: with balance 1 above a refusal line of 0, six waiting jobs start exactly one; NO_LIMIT is unchanged", () => {
  const seed = (config: Config) => {
    const db = openDb(":memory:");
    dbs.push(db);
    const now = 1_800_000_000_000;
    const store = new Store(db, config, () => now);
    const ledger = new FishLedger(db, store, () => now);
    db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (1,'u@t',1,1)").run();
    db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (1,1,1,2,2)").run();
    db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (1,'o/r',1,'main',1,1,1)").run();
    const planId = db.query<{ id: number }, [string]>("INSERT INTO commit_plans(repo_id,sha,pr,user_id,event,state,created_at) VALUES (1,?,NULL,1,'pull_request','ready',1) RETURNING id")
      .get("a".repeat(40))!.id;
    for (let i = 0; i < 6; i += 1) {
      const id = `r${i}`;
      db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,1,'o/r',?,1,'queued',?,'job')")
        .run(id, "a".repeat(40), 10 + i);
      db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
        VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,'[]',NULL,?,1,'pull_request',NULL)`)
        .run(id, planId, `j${i}`, `j${i}`, runJobKey(".github/workflows/ci.yml", `j${i}`, {}));
    }
    const policy = spendPolicy({});
    let reserved = 0;
    for (;;) {
      const t = ledger.next();
      if (!t) break;
      if (!ledger.reserve(t, policy, 2, null)) break;
      reserved += 1;
    }
    return { db, reserved, balance: store.credit(1).balance };
  };
  const limited = seed(settings({ OPENCI_CREDIT_REFUSE: "0", OPENCI_CREDIT_BACK_OF_QUEUE: "0", OPENCI_DISPATCH_LANES: "7" }));
  expect({ reserved: limited.reserved, balance: limited.balance }).toEqual({ reserved: 1, balance: 1 });
  expect(limited.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE requested_at IS NOT NULL").get()!.n).toBe(1);
  const unlimited = seed(settings({ OPENCI_DISPATCH_LANES: "7" }));
  expect({ reserved: unlimited.reserved, balance: unlimited.balance }).toEqual({ reserved: 4, balance: 1 });
});

test("T4: a bigger-machine job that never starts ends error bigger-unavailable; a stop still cancels; a replanned retried key with no label ends the same way", async () => {
  const seed = (biggerLabel: string | null) => {
    const c = chain({ biggerLabel });
    const sha = "4".repeat(40);
    const p = c.plan({ sha });
    const key = runJobKey(".github/workflows/ci.yml", "test", {});
    c.job({ planId: p, sha, jobKey: key, attempt: 2, status: "passed", createdAt: 1 });
    const id = c.job({ planId: p, sha, jobKey: key, attempt: 1, createdAt: 2 });
    return { c, id };
  };
  {
    const { c, id } = seed("big-disk");
    await c.pump.tick();
    expect(c.dispatched.map((d) => [d.runId, d.label])).toEqual([[id, "big-disk"]]);
    c.holdRun(id);
    c.advance(900_001);
    await c.pump.tick();
    expect(c.status(id)).toBe("error");
    expect(c.order(id)).toMatchObject({ bigger: 1, close_reason: "bigger-unavailable" });
    expect(c.spent()).toBe(0);
  }
  {
    const { c, id } = seed("big-disk");
    await c.pump.tick();
    c.holdRun(id);
    c.advance(900_001);
    const stopped = new Pump(c.ledger, { ...c.partners, stopped: () => true }, c.now);
    await stopped.tick();
    expect(c.status(id)).toBe("cancelled");
    expect(c.order(id)).toMatchObject({ bigger: 1, close_reason: null });
    expect(c.spent()).toBe(0);
  }
  {
    const { c, id } = seed(null);
    await c.pump.tick();
    expect(c.dispatched).toEqual([]);
    expect(c.status(id)).toBe("error");
    expect(c.order(id)).toMatchObject({ requested_at: null, close_reason: "bigger-unavailable", bigger: 0 });
    expect(c.orders()).toBe(0);
    expect(c.spent()).toBe(0);
  }
});

test("needs_state: closeBlocked stores ready/waiting, skips needs=[], and run end / new attempt triggers reset same plan and workflow", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db, 2);
  const wfA = ".github/workflows/a.yml", wfB = ".github/workflows/b.yml";
  const p1 = addPlan(db, { repoId: 1, sha: "1".repeat(40), userId: 1, state: "ready", createdAt: 1 });
  const p2 = addPlan(db, { repoId: 2, sha: "2".repeat(40), userId: 2, state: "ready", createdAt: 1 });
  const depA = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, status: "passed", jobId: "dA", workflowFile: wfA, createdAt: 1 });
  const depB = addJob(db, { planId: p2, repoId: 2, repo: "o/r2", sha: "2".repeat(40), userId: 2, status: "passed", jobId: "dB", workflowFile: wfA, createdAt: 1 });
  const depC = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, status: "passed", jobId: "dC", workflowFile: wfB, createdAt: 1 });
  const depQ = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, status: "queued", jobId: "dQ", workflowFile: wfA, createdAt: 2 });
  const waitA = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, jobId: "waitA", workflowFile: wfA, needs: '["dA"]', createdAt: 3 });
  const waitOtherPlan = addJob(db, { planId: p2, repoId: 2, repo: "o/r2", sha: "2".repeat(40), userId: 2, jobId: "waitOtherPlan", workflowFile: wfA, needs: '["dB"]', createdAt: 4 });
  const waitOtherWf = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, jobId: "waitOtherWf", workflowFile: wfB, needs: '["dC"]', createdAt: 5 });
  const waitQ = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, jobId: "waitQ", workflowFile: wfA, needs: '["dQ"]', createdAt: 6 });
  const noNeeds = addJob(db, { planId: p1, repoId: 1, repo: "o/r1", sha: "1".repeat(40), userId: 1, jobId: "noNeeds", workflowFile: wfA, needs: "[]", createdAt: 7 });
  expect(depA && depB && depC && depQ).toBeTruthy();
  ledger.closeBlocked();
  expect({ a: needsState(db, waitA), otherPlan: needsState(db, waitOtherPlan), otherWf: needsState(db, waitOtherWf), q: needsState(db, waitQ), none: needsState(db, noNeeds) })
    .toEqual({ a: "ready", otherPlan: "ready", otherWf: "ready", q: "waiting", none: null });
  // The trigger belongs to the status change transaction: a rollback restores the stored state.
  expect(() => db.transaction(() => {
    db.query("UPDATE runs SET status='failed' WHERE id=?").run(depA);
    throw new Error("rollback");
  }).immediate()).toThrow("rollback");
  expect(needsState(db, waitA)).toBe("ready");
  // Ending a job run clears only waiting jobs of the same plan and workflow file.
  db.query("UPDATE runs SET status='failed' WHERE id=?").run(depA);
  expect({ a: needsState(db, waitA), otherPlan: needsState(db, waitOtherPlan), otherWf: needsState(db, waitOtherWf), q: needsState(db, waitQ) })
    .toEqual({ a: null, otherPlan: "ready", otherWf: "ready", q: null });
  ledger.closeBlocked();
  expect(needsState(db, waitA)).toBeNull();
  expect(needsState(db, waitQ)).toBe("waiting");
  expect(db.query<{ status: string; skip_reason: string | null }, [string]>("SELECT r.status,j.skip_reason FROM runs r JOIN run_jobs j ON j.run_id=r.id WHERE r.id=?").get(waitA))
    .toEqual({ status: "error", skip_reason: 'needed job "dA" failed' });
  expect(needsState(db, waitOtherPlan)).toBe("ready");
  expect(needsState(db, waitOtherWf)).toBe("ready");
  // A new attempt row for a job resets waiting jobs of the same plan and workflow file in the insert transaction.
  const retryRun = `retry-${depC}`;
  db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,1,'o/r1',?,1,'queued',99,'job')")
    .run(retryRun, "1".repeat(40));
  db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
    VALUES (?,?,?,?,'{}','dC','[]',NULL,?,2,'pull_request',NULL)`)
    .run(retryRun, p1, wfB, "dC", runJobKey(wfB, "dC", {}));
  expect({ otherWf: needsState(db, waitOtherWf), otherPlan: needsState(db, waitOtherPlan), waitQ: needsState(db, waitQ) })
    .toEqual({ otherWf: null, otherPlan: "ready", waitQ: "waiting" });
});

test("needs_state: closeBlocked is bounded, leaves needs=[] unchecked, and next picks stored ready rows without waiting for the rest", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db);
  const sha = "a".repeat(40);
  const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "passed", jobId: "dep0", createdAt: 1 });
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "passed", jobId: "dep1", createdAt: 2 });
  db.transaction(() => {
    for (let i = 0; i < 3000; i += 1) {
      addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, runId: `w${i}`, jobId: `j${i}`, needs: '["dep0","dep1"]', createdAt: 10 + i });
    }
  })();
  expect(ledger.next()).toBeNull();
  expect(ledger.closeBlocked()).toBe(0);
  const counts = () => db.query<{ ready: number; waiting: number; unchecked: number }, []>(
    "SELECT SUM(needs_state='ready') ready, SUM(needs_state='waiting') waiting, SUM(needs_state IS NULL) unchecked FROM run_jobs WHERE job_id LIKE 'j%'")
    .get()!;
  expect(counts()).toEqual({ ready: 1000, waiting: 0, unchecked: 2000 });
  expect(ledger.next()?.id).toMatch(/^w\d+$/);
  expect(ledger.closeBlocked()).toBe(0);
  expect(counts()).toEqual({ ready: 2000, waiting: 0, unchecked: 1000 });
  expect(ledger.closeBlocked()).toBe(0);
  expect(counts()).toEqual({ ready: 3000, waiting: 0, unchecked: 0 });
  expect(ledger.closeBlocked()).toBe(0);
  expect(counts()).toEqual({ ready: 3000, waiting: 0, unchecked: 0 });
});

test("needs_state: needs=[] starts without a check while missing and malformed needs close with the same words", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db);
  const sha = "b".repeat(40);
  const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "passed", jobId: "dep", createdAt: 1 });
  const good = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "good", needs: '["dep"]', createdAt: 2 });
  const empty = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "empty", needs: "[]", createdAt: 3 });
  const missing = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "missing", needs: '["nope"]', createdAt: 4 });
  const malformed = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "malformed", needs: "not-json", createdAt: 5 });
  const object = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "object", needs: '{"a":1}', createdAt: 6 });
  expect(ledger.next()?.id).toBe(empty);
  expect(needsState(db, empty)).toBeNull();
  ledger.closeBlocked();
  expect(needsState(db, good)).toBe("ready");
  expect(needsState(db, empty)).toBeNull();
  expect(ledger.next()?.id).toBe(good);
  const skip = (id: string) => db.query<{ skip_reason: string | null }, [string]>("SELECT skip_reason FROM run_jobs WHERE run_id=?").get(id)!.skip_reason;
  expect(skip(missing)).toBe('needed job "nope" is unknown');
  expect(skip(malformed)).toBe('needed job "?" is unknown');
  expect(skip(object)).toBe('needed job "?" is unknown');
  for (const id of [missing, malformed, object]) {
    expect(needsState(db, id)).toBeNull();
    expect(db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id=?").get(id)!.status).toBe("error");
  }
});

test("needs_state: cancel, retry attempt 2 and a later job row invalidate stored ready states", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db);
  const sha = "c".repeat(40);
  const wf = ".github/workflows/ci.yml";
  const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  const keyR = runJobKey(wf, "dR", {});
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "passed", jobId: "dR", jobKey: keyR, createdAt: 1 });
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "queued", jobId: "dC", createdAt: 2 });
  const waitR = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "waitR", needs: '["dR"]', createdAt: 3 });
  const waitC = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "waitC", needs: '["dC"]', createdAt: 4 });
  ledger.closeBlocked();
  expect({ r: needsState(db, waitR), c: needsState(db, waitC) }).toEqual({ r: "ready", c: "waiting" });
  db.query("UPDATE runs SET status='cancelled' WHERE id=(SELECT run_id FROM run_jobs WHERE job_id='dC')").run();
  expect(needsState(db, waitC)).toBeNull();
  ledger.closeBlocked();
  expect(db.query<{ skip_reason: string | null }, [string]>("SELECT skip_reason FROM run_jobs WHERE run_id=?").get(waitC)!.skip_reason).toBe('needed job "dC" was cancelled');
  const retry = "retry-dR";
  db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,1,'o/r1',?,1,'queued',10,'job')").run(retry, sha);
  db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
    VALUES (?,?,'.github/workflows/ci.yml','dR','{}','dR','[]',NULL,?,2,'pull_request',NULL)`).run(retry, p, keyR);
  expect(needsState(db, waitR)).toBeNull();
  ledger.closeBlocked();
  expect(needsState(db, waitR)).toBe("waiting");
  db.query("UPDATE runs SET status='passed' WHERE id=?").run(retry);
  expect(needsState(db, waitR)).toBeNull();
  ledger.closeBlocked();
  expect(needsState(db, waitR)).toBe("ready");
  // A new job row later in the same plan and workflow file also clears the stored outcome.
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "later", needs: "[]", createdAt: 20 });
  expect(needsState(db, waitR)).toBeNull();
  ledger.closeBlocked();
  expect(needsState(db, waitR)).toBe("ready");
  // A failed retry becomes the latest attempt and blocks the dependent.
  const fail = "retry3-dR";
  db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,1,'o/r1',?,1,'failed',11,'job')").run(fail, sha);
  db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
    VALUES (?,?,'.github/workflows/ci.yml','dR','{}','dR','[]',NULL,?,3,'pull_request',NULL)`).run(fail, p, keyR);
  expect(needsState(db, waitR)).toBeNull();
  ledger.closeBlocked();
  expect(db.query<{ status: string; skip_reason: string | null }, [string]>("SELECT r.status,j.skip_reason FROM runs r JOIN run_jobs j ON j.run_id=r.id WHERE r.id=?").get(waitR))
    .toEqual({ status: "error", skip_reason: 'needed job "dR" failed' });
});

test("needs_state: stored ready survives a restart, and two servers recheck before reserve", () => {
  const now = 1_800_000_000_000;
  const dir = mkdtempSync(join(tmpdir(), "openci-needs-servers-"));
  try {
    const restartPath = join(dir, "restart.sqlite");
    let db = openDb(restartPath);
    let store = new Store(db, settings(), () => now);
    let ledger = new FishLedger(db, store, () => now);
    seedNeedUsers(db);
    const sha = "d".repeat(40);
    const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
    addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, status: "passed", jobId: "dep", createdAt: 1 });
    const wait = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "wait", needs: '["dep"]', createdAt: 2 });
    ledger.closeBlocked();
    expect(needsState(db, wait)).toBe("ready");
    const ticket = ledger.next()!;
    expect(ticket.id).toBe(wait);
    db.close();
    db = openDb(restartPath);
    store = new Store(db, settings(), () => now);
    ledger = new FishLedger(db, store, () => now);
    expect(ledger.next()?.id).toBe(wait);
    expect(ledger.reserve(ticket, spendPolicy({}), 2, null, "public")).not.toBeNull();
    db.close();

    const serverPath = join(dir, "servers.sqlite");
    const dbA = openDb(serverPath);
    const dbB = openDb(serverPath);
    try {
      const storeA = new Store(dbA, settings(), () => now);
      const ledgerA = new FishLedger(dbA, storeA, () => now);
      seedNeedUsers(dbA);
      const p2 = addPlan(dbA, { repoId: 1, sha: "e".repeat(40), userId: 1, state: "ready", createdAt: 1 });
      const dep2 = addJob(dbA, { planId: p2, repoId: 1, repo: "o/r1", sha: "e".repeat(40), userId: 1, status: "passed", jobId: "dep", createdAt: 1 });
      const wait2 = addJob(dbA, { planId: p2, repoId: 1, repo: "o/r1", sha: "e".repeat(40), userId: 1, jobId: "wait2", needs: '["dep"]', createdAt: 2 });
      ledgerA.closeBlocked();
      expect(needsState(dbA, wait2)).toBe("ready");
      const ready = ledgerA.next()!;
      expect(ready.id).toBe(wait2);
      dbB.query("UPDATE runs SET status='failed' WHERE id=?").run(dep2);
      expect(ledgerA.next()).toBeNull();
      expect(ledgerA.reserve(ready, spendPolicy({}), 2, null, "public")).toBeNull();
      expect(dbA.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE requested_at IS NOT NULL").get()!.n).toBe(0);
      ledgerA.closeBlocked();
      expect(dbA.query<{ status: string; skip_reason: string | null }, [string]>("SELECT r.status,j.skip_reason FROM runs r JOIN run_jobs j ON j.run_id=r.id WHERE r.id=?").get(wait2))
        .toEqual({ status: "error", skip_reason: 'needed job "dep" failed' });
    } finally {
      dbA.close();
      dbB.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F2: with parallel repos on, refilling accounts serve the waiting account on the first freed lane", async () => {
  for (const lanes of [1, 3, 7]) {
    const c = chain({ env: { OPENCI_DISPATCH_LANES: String(lanes), OPENCI_PARALLEL_REPOS: "Example/r1", OPENCI_PARALLEL_ACCOUNT_JOBS: "4" } });
    for (let n = 2; n <= lanes + 1; n += 1) c.addAccount(n);
    const shaFor = (n: number) => n.toString(16).padStart(40, "0");
    for (let n = 1; n <= lanes; n += 1) {
      const acct = c.accounts.find((a) => a.id === n)!;
      const sha = shaFor(n);
      const p = c.plan({ repoId: acct.repoId, userId: acct.id, sha });
      c.job({ planId: p, repoId: acct.repoId, repo: acct.repo, userId: acct.id, sha, jobId: "j0", createdAt: n * 10 });
      c.job({ planId: p, repoId: acct.repoId, repo: acct.repo, userId: acct.id, sha, jobId: "j1", createdAt: n * 10 + 1 });
    }
    const victimAcct = c.accounts.find((a) => a.id === lanes + 1)!;
    const victimSha = shaFor(lanes + 1);
    const victimPlan = c.plan({ repoId: victimAcct.repoId, userId: victimAcct.id, sha: victimSha });
    const victim = c.job({ planId: victimPlan, repoId: victimAcct.repoId, repo: victimAcct.repo, userId: victimAcct.id, sha: victimSha, jobId: "v", createdAt: 10_000 });
    await c.pump.tick();
    expect(c.dispatched).toHaveLength(lanes);
    expect(c.dispatched.map((d) => d.runId)).not.toContain(victim);
    for (const d of c.dispatched) {
      c.advance(1000);
      c.startRun(d.runId);
    }
    await c.pump.tick();
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM attempts").get()!.n).toBe(lanes);
    const finished = c.dispatched[0]!.runId;
    const key = c.db.query<{ job_key: string }, [string]>("SELECT job_key FROM run_jobs WHERE run_id=?").get(finished)!.job_key;
    c.finishRun(finished, "success", runnerReport({ status: "passed", log: "ok", scope: scopeFor(key) }));
    await c.pump.tick();
    // The waiting account is the first pick after a lane frees: at most one pick is needed.
    expect(c.dispatched.slice(lanes).map((d) => d.runId)).toEqual([victim]);
  }
});

test("F2: an order that never started counts as a turn, so accounts whose orders fail do not keep the front", () => {
  for (const lanes of [1, 3, 7]) {
    const db = openDb(":memory:");
    dbs.push(db);
    let now = 1_800_000_000_000;
    const store = new Store(db, settings({ OPENCI_PARALLEL_REPOS: "o/r1", OPENCI_DISPATCH_LANES: String(lanes) }), () => now);
    const ledger = new FishLedger(db, store, () => now);
    const add = (u: number, jobs: number, createdAt: number) => {
      db.query("INSERT INTO users(id,email,created_at,github_id) VALUES (?,?,1,?)").run(u, `u${u}@t`, u);
      db.query("INSERT INTO repos(id,full_name,installation_id,default_branch,enabled,enabled_by,updated_at) VALUES (?,?,1,'main',1,?,1)").run(u, `o/r${u}`, u);
      const sha = String(u).padStart(40, "0");
      const planId = addPlan(db, { repoId: u, sha, userId: u, state: "ready", createdAt: 1 });
      for (let i = 0; i < jobs; i += 1) {
        db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'queued',?,'job')").run(`${u}-${i}`, u, `o/r${u}`, sha, u, createdAt + i);
        db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
          VALUES (?,?,'.github/workflows/ci.yml',?,'{}',?,'[]',NULL,?,1,'pull_request',NULL)`).run(`${u}-${i}`, planId, `j${i}`, `j${i}`, runJobKey(".github/workflows/ci.yml", `j${i}`, {}));
      }
    };
    for (let u = 1; u <= lanes; u += 1) add(u, 20, u * 100);
    add(99, 1, 1_000_000);
    const picks: string[] = [];
    const take = () => {
      const t = ledger.next()!;
      now += 1000;
      expect(ledger.reserve(t, { daily: 5_000_000, hourly: 1_800_000 }, 2)).not.toBeNull();
      picks.push(t.id);
      return t;
    };
    const open = Array.from({ length: lanes }, take);
    expect(picks).not.toContain("99-0");
    ledger.finish(open[0]!, "error", "Runner placement failed.");
    take();
    expect(picks.at(-1)).toBe("99-0");
  }
});

test("F2: the turn order reads only open and recent orders, with parallel repositories on or off", () => {
  const now = 1_800_000_000_000;
  for (const repos of ["o/r1", ""]) {
    const db = openDb(":memory:");
    dbs.push(db);
    const store = new Store(db, settings({ OPENCI_PARALLEL_REPOS: repos }), () => now);
    const ledger = new FishLedger(db, store, () => now);
    const original = db.query.bind(db);
    let captured = "";
    db.query = ((sql: string, ...args: unknown[]) => {
      if (sql.includes("WITH waiting")) captured = sql;
      return (original as (...a: unknown[]) => unknown)(sql, ...args);
    }) as typeof db.query;
    ledger.next();
    db.query = original;
    const plan = db.query<{ detail: string }, Record<string, number>>(`EXPLAIN QUERY PLAN ${captured}`)
      .all({ $refuse: store.credits.refuse, $back: store.credits.backOfQueue, $now: now, $since: now - DAY_MS })
      .map((row) => row.detail).join("\n");
    expect(plan).toContain("last_orders");
    expect(plan).toMatch(/SEARCH o USING INDEX fish_spend \(finished_at>\?/);
    expect(plan).not.toMatch(/SCAN (?:o|q|attempts|runs)\b/);
  }
});

test("F3: an open JIT order holds only its remaining timeout and does not block a covered job", () => {
  const config = settings({ OPENCI_CREDIT_REFUSE: "0", OPENCI_CREDIT_BACK_OF_QUEUE: "0" }, { jobTimeoutSec: 600 });
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, config, () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db);
  db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (1,11000,1,2,2)").run();
  const sha = "f".repeat(40);
  const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES ('jit1',1,'o/r1',?,1,'running',1,'jit')").run(sha);
  db.query(`INSERT INTO fish_orders(run_id,state,requested_at,timeout_sec,started_at,seconds)
    VALUES ('jit1','running',?,10800,?,5000)`).run(now - 5_000_000, now - 5_000_000);
  addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, runId: "q1", jobId: "q1", needs: "[]", createdAt: 10 });
  expect(db.query<{ held: number }, { $now: number }>(`SELECT ${heldMsSql("1")} AS held`).get({ $now: now })!.held).toBe(5_800_000);
  expect(ledger.next()?.id).toBe("q1");
});

test("F4: a deleted account's open order is held and counted as an open job for the re-registered account in next() and the JIT pump SQL", () => {
  const config = settings({ OPENCI_CREDIT_REFUSE: "0", OPENCI_CREDIT_BACK_OF_QUEUE: "0" }, { jobTimeoutSec: 600 });
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, config, () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db, 2);
  const sha = "9".repeat(40);
  const planId = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  const old = addJob(db, { planId, repoId: 1, repo: "o/r1", sha, userId: 1, runId: "old", status: "running", jobId: "old", needs: "[]", createdAt: 1 });
  db.query(`INSERT INTO fish_orders(run_id,state,requested_at,timeout_sec,started_at,seconds) VALUES (?,'running',?,600,?,10)`)
    .run(old, now - 100_000, now - 100_000);
  db.query("INSERT INTO attempts(run_id,user_id,started_at,limit_ms) VALUES (?,1,?,600000)").run(old, now - 100_000);
  store.deleteUser(1);
  const newId = store.upsertUser("u1@t", 1);
  store.enableRepo({ id: 3, installationId: 77, fullName: "o/r3", defaultBranch: "main" }, newId);
  db.query("INSERT INTO credit_contributions(user_id,seconds,since,until,at) VALUES (?,100,1,2,2)").run(newId);
  expect(db.query<{ held: number; open: number }, { $now: number; $user: number }>(`SELECT ${heldMsSql("$user")} AS held, ${openJobSql("$user")} AS open`)
    .get({ $now: now, $user: newId })).toEqual({ held: 500_000, open: 1 });
  const sha2 = "8".repeat(40);
  const plan2 = addPlan(db, { repoId: 3, sha: sha2, userId: newId, state: "ready", createdAt: 2 });
  addJob(db, { planId: plan2, repoId: 3, repo: "o/r3", sha: sha2, userId: newId, runId: "newjob", jobId: "newjob", needs: "[]", createdAt: 10 });
  expect(ledger.next()).toBeNull();
  const jitId = "jit-new";
  db.query(`INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,gh_job_id,runner_label,source,gh_install)
    VALUES (?,3,'o/r3',?,?,'queued',?,9002,'openci-2vcpu','jit',77)`).run(jitId, sha2, newId, now);
  const jit = new JitLedger(db, store, new JitStore(db, store, config, () => now), () => now);
  expect(jit.next()).toBeNull();
});

test("an existing database gains run_jobs.needs_state, its indexes and triggers at open", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-needs-migrate-"));
  try {
    const path = join(dir, "state.sqlite");
    const old = openDb(path);
    seedNeedUsers(old);
    const sha = "7".repeat(40);
    const p = addPlan(old, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
    const depId = addJob(old, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, jobId: "dep", createdAt: 1 });
    old.run("DROP TRIGGER run_jobs_needs_run_changed");
    old.run("DROP TRIGGER run_jobs_needs_added");
    old.run("DROP TRIGGER run_jobs_needs_changed");
    old.run("DROP TRIGGER run_jobs_needs_deleted");
    old.run("DROP INDEX run_jobs_needs_checked");
    old.run("ALTER TABLE run_jobs DROP COLUMN needs_state");
    expect(old.query<{ name: string }, []>("PRAGMA table_info(run_jobs)").all().map((c) => c.name)).not.toContain("needs_state");
    old.close();
    const reopened = openDb(path);
    try {
      expect(reopened.query<{ name: string }, []>("PRAGMA table_info(run_jobs)").all().map((c) => c.name)).toContain("needs_state");
      const names = reopened.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('index','trigger')").all().map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining(["run_jobs_needs_checked", "run_jobs_needs_run_changed", "run_jobs_needs_added", "run_jobs_needs_changed", "run_jobs_needs_deleted"]));
      expect(names).not.toContain("run_jobs_needs_updated");
      expect(needsState(reopened, depId)).toBeNull();
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const changedRunJobColumns = ["needs", "job_id", "plan_id", "workflow_file", "job_key", "attempt", "run_id"] as const;
const changedRunJobSides = ["old", "new"] as const;
const needsChangeCases = [
  ...changedRunJobColumns.flatMap((column) => changedRunJobSides.map((side) => ({ column, side }))),
  ...changedRunJobSides.map((side) => ({ column: "deleted", side })),
];

test.each(needsChangeCases)(
  "needs_state: changing $column on the $side scope resets stored ready and next()/reserve() do not start it",
  ({ column, side }) => {
    const db = openDb(":memory:");
    dbs.push(db);
    const now = 1_800_000_000_000;
    const store = new Store(db, settings(), () => now);
    const ledger = new FishLedger(db, store, () => now);
    seedNeedUsers(db, 2);
    const sha1 = "1".repeat(40), sha2 = "2".repeat(40);
    const p1 = addPlan(db, { repoId: 1, sha: sha1, userId: 1, state: "ready", createdAt: 1 });
    const p2 = addPlan(db, { repoId: 2, sha: sha2, userId: 2, state: "ready", createdAt: 1 });
    const wfA = ".github/workflows/a.yml", wfB = ".github/workflows/b.yml";
    const oldScope = { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, workflowFile: wfA };
    const newScope = column === "plan_id"
      ? { planId: p2, repoId: 2, repo: "o/r2", sha: sha2, userId: 2, workflowFile: wfA }
      : column === "workflow_file"
        ? { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, workflowFile: wfB }
        : { planId: p2, repoId: 2, repo: "o/r2", sha: sha2, userId: 2, workflowFile: wfB };
    const depOld = addJob(db, { ...oldScope, runId: "dep-old", jobId: "dep", status: "passed", needs: "[]", createdAt: 1 });
    const depNew = addJob(db, {
      ...newScope, runId: "dep-new", jobId: "dep", status: "passed", needs: "[]",
      jobKey: runJobKey(newScope.workflowFile, "dep", { side: "new" }), createdAt: 2,
    });
    const waitOld = addJob(db, { ...oldScope, runId: "wait-old", jobId: "wait-old", needs: '["dep"]', createdAt: side === "old" ? 1 : 2 });
    const waitNew = addJob(db, { ...newScope, runId: "wait-new", jobId: "wait-new", needs: '["dep"]', createdAt: side === "new" ? 1 : 2 });
    ledger.closeBlocked();
    const target = side === "old" ? waitOld : waitNew;
    const other = side === "old" ? waitNew : waitOld;
    expect({ target: needsState(db, target), other: needsState(db, other) }).toEqual({ target: "ready", other: "ready" });
    const ticket = ledger.next();
    expect(ticket?.id).toBe(target);
    const dep = column === "plan_id" || column === "workflow_file" ? depOld : side === "old" ? depOld : depNew;
    const depScope = column === "plan_id" || column === "workflow_file" ? oldScope : side === "old" ? oldScope : newScope;
    if (column === "needs") {
      db.query("UPDATE run_jobs SET needs='[\"changed\"]' WHERE run_id=?").run(dep);
    } else if (column === "job_id") {
      db.query("UPDATE run_jobs SET job_id='changed' WHERE run_id=?").run(dep);
    } else if (column === "plan_id") {
      db.query("UPDATE run_jobs SET plan_id=? WHERE run_id=?").run(p2, dep);
    } else if (column === "workflow_file") {
      db.query("UPDATE run_jobs SET workflow_file=? WHERE run_id=?").run(wfB, dep);
    } else if (column === "job_key") {
      db.query("UPDATE run_jobs SET job_key='changed-key' WHERE run_id=?").run(dep);
    } else if (column === "attempt") {
      db.query("UPDATE run_jobs SET attempt=2 WHERE run_id=?").run(dep);
    } else if (column === "run_id") {
      const moved = `dep-moved-${side}`;
      db.query("INSERT INTO runs(id,repo_id,repo,sha,user_id,status,created_at,source) VALUES (?,?,?,?,?,'passed',0,'job')")
        .run(moved, depScope.repoId, depScope.repo, depScope.sha, depScope.userId);
      db.query("UPDATE run_jobs SET run_id=? WHERE run_id=?").run(moved, dep);
    } else {
      db.query("DELETE FROM run_jobs WHERE run_id=?").run(dep);
    }
    expect(needsState(db, target)).toBeNull();
    if (column === "plan_id" || column === "workflow_file") expect(needsState(db, other)).toBeNull();
    else expect(needsState(db, other)).toBe("ready");
    expect(ledger.next()?.id ?? null).not.toBe(target);
    expect(ledger.reserve(ticket!, spendPolicy({}), 2, null)).toBeNull();
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM fish_orders WHERE run_id=? AND requested_at IS NOT NULL").get(target)!.n).toBe(0);
  },
);

test("needs_state: writing needs_state, skip_reason or tests does not invalidate stored ready", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, settings(), () => now);
  const ledger = new FishLedger(db, store, () => now);
  seedNeedUsers(db);
  const sha = "6".repeat(40);
  const p = addPlan(db, { repoId: 1, sha, userId: 1, state: "ready", createdAt: 1 });
  const dep = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, runId: "dep", jobId: "dep", status: "passed", needs: "[]", createdAt: 1 });
  const wait = addJob(db, { planId: p, repoId: 1, repo: "o/r1", sha, userId: 1, runId: "wait", jobId: "wait", needs: '["dep"]', createdAt: 2 });
  ledger.closeBlocked();
  expect(needsState(db, wait)).toBe("ready");
  db.query("UPDATE run_jobs SET needs_state='ready', skip_reason='kept', tests=2 WHERE run_id=?").run(wait);
  expect(needsState(db, wait)).toBe("ready");
  db.query("UPDATE run_jobs SET skip_reason='kept', tests=4 WHERE run_id=?").run(dep);
  expect(needsState(db, wait)).toBe("ready");
  db.query("UPDATE run_jobs SET needs_state='ready' WHERE run_id=?").run(dep);
  expect(needsState(db, wait)).toBe("ready");
  expect(ledger.next()?.id).toBe(wait);
});

test("a 07b4841a database replaces the old run_jobs_needs_updated trigger once and gains delete invalidation", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-needs-old-trigger-"));
  try {
    const path = join(dir, "state.sqlite");
    const oldTrigger = `CREATE TRIGGER run_jobs_needs_updated AFTER UPDATE OF needs, job_id, plan_id, workflow_file ON run_jobs
      WHEN NEW.needs IS NOT OLD.needs OR NEW.job_id IS NOT OLD.job_id OR NEW.plan_id IS NOT OLD.plan_id OR NEW.workflow_file IS NOT OLD.workflow_file
      BEGIN
        UPDATE run_jobs SET needs_state = NULL
        WHERE needs_state IS NOT NULL
          AND (run_id = NEW.run_id OR (plan_id = NEW.plan_id AND workflow_file = NEW.workflow_file))
          AND EXISTS (SELECT 1 FROM runs w WHERE w.id = run_jobs.run_id AND w.status = 'queued' AND w.source = 'job');
      END`;
    const old = openDb(path);
    old.run("DROP TRIGGER run_jobs_needs_changed");
    old.run("DROP TRIGGER run_jobs_needs_deleted");
    old.run(oldTrigger);
    expect(old.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name)).toContain("run_jobs_needs_updated");
    old.close();
    const migrated = openDb(path);
    let version = 0;
    let triggers: { name: string; sql: string }[] = [];
    try {
      const names = migrated.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining(["run_jobs_needs_run_changed", "run_jobs_needs_added", "run_jobs_needs_changed", "run_jobs_needs_deleted"]));
      expect(names).not.toContain("run_jobs_needs_updated");
      seedNeedUsers(migrated, 2);
      const sha1 = "a".repeat(40), sha2 = "b".repeat(40);
      const p1 = addPlan(migrated, { repoId: 1, sha: sha1, userId: 1, state: "ready", createdAt: 1 });
      const p2 = addPlan(migrated, { repoId: 2, sha: sha2, userId: 2, state: "ready", createdAt: 1 });
      const wf = ".github/workflows/ci.yml";
      const dep = addJob(migrated, { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, runId: "dep", jobId: "dep", status: "passed", needs: "[]", workflowFile: wf, createdAt: 1 });
      const wait = addJob(migrated, { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, runId: "wait", jobId: "wait", needs: '["dep"]', workflowFile: wf, createdAt: 2 });
      const store = new Store(migrated, settings(), () => 1_800_000_000_000);
      const ledger = new FishLedger(migrated, store, () => 1_800_000_000_000);
      ledger.closeBlocked();
      expect(needsState(migrated, wait)).toBe("ready");
      const ticket = ledger.next();
      expect(ticket?.id).toBe(wait);
      migrated.query("UPDATE run_jobs SET plan_id=? WHERE run_id=?").run(p2, dep);
      expect(needsState(migrated, wait)).toBeNull();
      expect(ledger.next()?.id ?? null).not.toBe(wait);
      expect(ledger.reserve(ticket!, spendPolicy({}), 2, null)).toBeNull();
      const dep2 = addJob(migrated, { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, runId: "dep2", jobId: "dep2", status: "passed", needs: "[]", workflowFile: wf, createdAt: 3 });
      const wait2 = addJob(migrated, { planId: p1, repoId: 1, repo: "o/r1", sha: sha1, userId: 1, runId: "wait2", jobId: "wait2", needs: '["dep2"]', workflowFile: wf, createdAt: 4 });
      ledger.closeBlocked();
      expect(needsState(migrated, wait2)).toBe("ready");
      const ticket2 = ledger.next();
      expect(ticket2?.id).toBe(wait2);
      migrated.query("DELETE FROM run_jobs WHERE run_id=?").run(dep2);
      expect(needsState(migrated, wait2)).toBeNull();
      expect(ledger.next()?.id ?? null).not.toBe(wait2);
      expect(ledger.reserve(ticket2!, spendPolicy({}), 2, null)).toBeNull();
      version = migrated.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
      triggers = migrated.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all();
    } finally {
      migrated.close();
    }
    const again = openDb(path);
    try {
      expect(again.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version).toBe(version);
      expect(again.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all()).toEqual(triggers);
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
