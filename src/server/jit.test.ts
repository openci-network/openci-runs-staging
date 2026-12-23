import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database as SqliteDatabase } from "bun:sqlite";
import { activity, decorateRuns } from "./activity";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { dailySpend, FishLedger } from "./fish-ledger";
import { DAY_MS, Fishbowl, FishbowlError, RESERVE_MARGIN_SEC, reservation, spendPolicy, WAITS, type RunnerJob } from "./fishbowl";
import { GitHubError, RepoUnavailableError, type RunnerTarget } from "./github";
import { JIT_TIMEOUT_SEC, jobLabels, runnerName } from "./jit";
import { JitLedger, JitPump } from "./jit-pump";
import { JitStore } from "./jit";
import { Store } from "./store";
import type { GitHubApi } from "./types";

const SECRET = "SECRET-ENCODED-JIT-CONFIG";
// The fixture market's highest Locked price is 2 uusd/s: a 180-minute runner job reserves 2 x 10860 = 21,720 uusd.
const RESERVED = 2 * (JIT_TIMEOUT_SEC + RESERVE_MARGIN_SEC);
const WEBHOOK_SECRET = "dummy";
const RUNNERS_SECRET = "runners-dummy";
const INSTALLER = 5001;
const config = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_PRIVATE_KEY: "fake", OPENCI_RUNNERS_WEBHOOK_SECRET: RUNNERS_SECRET, OPENCI_RUNNERS_SLUG: "openci-runners",
});
if (!config.ok) throw new Error("bad test configuration");
const settings = config.config;
const dirs: string[] = [];
const dbs: Database[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const signWith = (secret: string) => (raw: string) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const sign = signWith(WEBHOOK_SECRET);
const signRunners = signWith(RUNNERS_SECRET);

type JobOptions = { jobId?: number; labels?: string[]; runner?: string | null; runnerId?: number | null; conclusion?: string | null; priv?: boolean; repoId?: number; name?: string; branch?: string; owner?: string; ownerType?: string; install?: number; sha?: string };
function workflowJob(action: string, o: JobOptions = {}) {
  const jobId = o.jobId ?? 900;
  return {
    action, installation: { id: o.install ?? 77 },
    repository: { id: o.repoId ?? 22, full_name: o.name ?? "Example/kit", private: o.priv ?? false, default_branch: "main", owner: { login: o.owner ?? "Example", type: o.ownerType ?? "Organization" } },
    workflow_job: {
      id: jobId, run_id: 5000, head_sha: o.sha ?? "a".repeat(40), head_branch: o.branch ?? "main", status: action, labels: o.labels ?? ["openci-2vcpu"],
      runner_name: o.runner ?? null, runner_id: o.runnerId ?? null, conclusion: o.conclusion ?? null, html_url: `https://github.com/Example/kit/actions/runs/5000/job/${jobId}`,
    },
  };
}

const installEvent = (action: string, o: { id?: number; org?: string; type?: string; sender?: number } = {}) => ({
  action, installation: { id: o.id ?? 77, account: { id: 9, login: o.org ?? "Example", type: o.type ?? "Organization" } }, sender: { id: o.sender ?? INSTALLER, login: "installer" },
});

function fixture(opts: { linked?: boolean; installed?: boolean } = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const checks: string[] = [];
  const github: GitHubApi = {
    hearNames: () => {}, authorizeUrl: () => "", login: async () => { throw new Error("unused"); }, revoke: async () => {}, repositories: async () => [], accounts: async () => [],
    resolve: async () => { throw new Error("unused"); }, currentName: async () => { throw new Error("unused"); }, pullRequest: async () => { throw new Error("unused"); }, installUrl: () => "",
    verifyWebhook: (raw, signature) => signature === sign(raw),
    check: async (_repo, _sha, runId) => { checks.push(runId); return 1; },
  };
  const runnersApp = { hearNames: () => {}, installUrl: () => "https://github.com/apps/openci-runners/installations/new", verifyWebhook: (raw: string, signature: string) => signature === signRunners(raw) };
  const app = createApp({ config: settings, db, github, runners: runnersApp, now });
  const store = new Store(db, settings, now);
  const linked = opts.linked ?? true;
  const user = linked ? store.upsertUser("owner@local.test", INSTALLER)
    : db.query<{ id: number }, []>("INSERT INTO users(email, created_at) VALUES ('owner@local.test', 1) RETURNING id").get()!.id;
  if (opts.installed ?? true) db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (77, 'Example', ?, 1)", [INSTALLER]);
  const ledger = new JitLedger(db, store, new JitStore(db, store, settings, now), now);
  const policy = spendPolicy({});
  const calls: string[] = [];
  const logs: string[] = [];
  const state = {
    paused: false, jobs: new Map<number, { status: string; conclusion: string | null; runnerName?: string | null; runnerId?: number | null } | null>(), jobError: null as Error | null, jobErrors: new Map<number, Error>(),
    rate: 2 as number | null, targets: [] as RunnerTarget[], startError: null as Error | null, deleteError: null as Error | null, jitError: null as Error | null, stopError: null as Error | null, job: null as RunnerJob | null, startJob: null as RunnerJob | null, listed: [] as RunnerJob[], starts: [] as { jitconfig: string; ref: string; maxSeconds: number; maxRate: number; minVcpu: number; minMemoryGiB: number }[],
    jitGate: null as null | (() => Promise<void>), jobGate: null as null | (() => Promise<void>), rateGate: null as null | (() => Promise<void>), runnerJobGate: null as null | (() => Promise<void>),
  };
  const rj = (over: Partial<RunnerJob> = {}): RunnerJob => ({
    id: "rj_AAAAAAAAAAAAAAAA", ref: null, status: "running", runner: "Locked-abc123", start: time, end: null, seconds: 0, charged: 0, rate: null, ...over });
  const partners: ConstructorParameters<typeof JitPump>[1] = {
    stopped: () => state.paused,
    log: (message) => logs.push(message),
    github: {
      job: async (target, id) => {
        state.targets.push(target);
        calls.push(`job:${id}`);
        if (state.jobGate) await state.jobGate();
        if (state.jobErrors.has(id)) throw state.jobErrors.get(id)!;
        if (state.jobError) throw state.jobError;
        return state.jobs.has(id) ? state.jobs.get(id)! : { status: "queued", conclusion: null };
      },
      jitConfig: async (_repo, name, label) => {
        calls.push(`jit:${name}:${label}`);
        if (state.jitGate) await state.jitGate();
        if (state.jitError) throw state.jitError;
        return { runnerId: 31, encoded: SECRET };
      },
      deleteRunner: async (_repo, id) => { calls.push(`delete:${id}`); if (state.deleteError) throw state.deleteError; },
    },
    buyer: {
      policy,
      lockedRate: async () => { if (state.rateGate) await state.rateGate(); return state.rate; },
      startRunnerJob: async (input) => {
        calls.push(`start:${input.ref}:${input.maxSeconds}`);
        state.starts.push(input);
        if (state.startError) throw state.startError;
        const started = state.startJob ?? rj({ ref: input.ref, ...(state.starts.length > 1 ? { id: `rj_${"B".repeat(15)}${state.starts.length}` } : {}) });
        state.startJob = null;
        return (state.job = started);
      },
      runnerJob: async (id) => {
        if (state.runnerJobGate) await state.runnerJobGate();
        if (!state.job || state.job.id !== id) throw new FishbowlError(404);
        return state.job;
      },
      runnerJobs: async () => (state.job ? [state.job] : state.listed),
      stopRunnerJob: async (id) => { calls.push(`stop:${id}`); if (state.stopError) throw state.stopError; },
    },
  };
  const pump = new JitPump(ledger, partners, now);

  let seq = 900;
  async function hook(payload: unknown, opts: { delivery?: string; signature?: string; event?: string; path?: string } = {}) {
    const raw = JSON.stringify(payload);
    const res = await app.fetch(new Request(`http://127.0.0.1${opts.path ?? "/webhooks/runners"}`, {
      method: "POST", body: raw,
      headers: { "x-hub-signature-256": opts.signature ?? signRunners(raw), "x-github-event": opts.event ?? "workflow_job", "x-github-delivery": opts.delivery ?? crypto.randomUUID() },
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  async function queue(over: JobOptions = {}) {
    const jobId = over.jobId ?? seq++;
    const { body } = await hook(workflowJob("queued", { ...over, jobId }));
    time += 1;
    return { jobId, runId: body.runId as string, body };
  }
  const run = (id: string) => db.query<{ status: string; log: string | null; started_at: number | null; finished_at: number | null; gh_job_id: number | null; user_id: number | null; sha: string; repo: string }, [string]>(
    "SELECT status, log, started_at, finished_at, gh_job_id, user_id, sha, repo FROM runs WHERE id = ?").get(id)!;
  const order = (id: string) => db.query<{ state: string; order_id: string | null; gh_runner: number | null; reserved: number; requested_at: number | null; capacity_limited: number;
    seconds: number | null; charged_uusd: number | null; finished_at: number | null }, [string]>(
    "SELECT state, order_id, gh_runner, reserved, requested_at, capacity_limited, seconds, charged_uusd, finished_at FROM fish_orders WHERE run_id = ?").get(id);
  const dump = () => JSON.stringify(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map((t) => db.query(`SELECT * FROM ${t.name}`).all()));
  const running = async (jobId: number, runId: string) => hook(workflowJob("in_progress", { jobId, runner: runnerName(runId) }));
  const finished = async (jobId: number, runId: string, conclusion: string) => hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion }));
  return { db, app, store, user, ledger, policy, pump, partners, state, calls, logs, checks, rj, hook, queue, run, order, dump, running, finished,
    now, advance: (ms: number) => { time += ms; } };
}
type Fixture = ReturnType<typeof fixture>;
const terminalSeen = (f: Fixture) => (f.pump as unknown as { terminalSince: Map<string, number> }).terminalSince.size;

function enableDispatchRepo(f: Fixture) {
  const repo = f.store.getRepo(22)!;
  f.store.enableRepo({ id: repo.id, installationId: 5, fullName: repo.full_name, defaultBranch: repo.default_branch }, f.user);
}

async function started(f: Fixture) {
  const queued = await f.queue();
  await f.pump.tick();
  await f.running(queued.jobId, queued.runId);
  return queued;
}

test("a queued openci job becomes a JIT run that writes no GitHub check", async () => {
  const f = fixture();
  const { body, runId } = await f.queue({ branch: "contributor:fix" });
  expect(body).toEqual({ runId, created: true });
  expect(f.run(runId)).toMatchObject({ status: "queued", gh_job_id: 900, user_id: f.user });
  expect(f.db.query("SELECT source, runner_label FROM runs WHERE id = ?").get(runId)).toEqual({ source: "jit", runner_label: "openci-2vcpu" });
  expect(f.store.list(f.user)).toMatchObject([{ id: runId, status: "queued", runnerLabel: "openci-2vcpu" }]);
  expect(f.run(runId).log).toContain("https://github.com/Example/kit/actions/runs/5000/job/900");
  expect(f.store.dueChecks(10)).toEqual([]);
  await f.app.tick();
  await f.app.settle();
  expect(f.checks).toEqual([]);
});

test("labels outside the supported set become an error run with a clear note", async () => {
  const f = fixture();
  const cases: [string[], string][] = [
    [["self-hosted", "openci-64vcpu"], 'Unknown OpenCI runner label "openci-64vcpu"'],
    [["openci-2vcpu", "openci-4vcpu"], "exactly one openci-* label"],
    [["openci-2vcpu", "gpu"], 'cannot match the label "gpu"'],
  ];
  for (const [labels, note] of cases) {
    const { runId } = await f.queue({ labels });
    expect(f.run(runId)).toMatchObject({ status: "error", finished_at: expect.any(Number) });
    expect(f.run(runId).log).toContain(note);
  }
  expect(jobLabels(["Self-Hosted", "Linux", "X64", "OpenCI-2vCPU"])).toEqual({ kind: "ok", label: "openci-2vcpu" });
  await f.pump.tick();
  expect(f.calls).toEqual([]);
});

test("each openci label is accepted and ordered at its own size floor", async () => {
  const sizes = [["openci-2vcpu", 2, 4], ["openci-4vcpu", 4, 8], ["openci-8vcpu", 8, 16]] as const;
  for (const [label, minVcpu, minMemoryGiB] of sizes) {
    expect(jobLabels(["self-hosted", label])).toEqual({ kind: "ok", label });
    const f = fixture();
    const { runId } = await f.queue({ labels: [label] });
    await f.pump.tick();
    expect(f.run(runId).status).toBe("queued");
    expect(f.state.starts).toEqual([{ jitconfig: SECRET, ref: runId, maxSeconds: 10800, maxRate: 2, minVcpu, minMemoryGiB }]);
    expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:${label}`, `start:${runId}:10800`]);
  }
});

test("jobs that are not for OpenCI, private repositories and unsigned requests are ignored", async () => {
  const f = fixture();
  expect((await f.hook(workflowJob("queued", { labels: ["ubuntu-latest"] }))).body).toEqual({ ignored: "label" });
  expect((await f.hook(workflowJob("queued", { priv: true, jobId: 901 }))).body).toEqual({ ignored: "private" });
  expect((await f.hook(workflowJob("waiting", { jobId: 902 }))).body).toEqual({ ignored: "action" });
  expect((await f.hook(workflowJob("queued", { jobId: 903 }), { signature: "sha256=" + "0".repeat(64) })).status).toBe(401);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(0);
});

test("a redelivery and a new delivery of the same job make one run", async () => {
  const f = fixture();
  const first = await f.hook(workflowJob("queued"), { delivery: "delivery-0001" });
  expect(first.body).toMatchObject({ created: true });
  expect((await f.hook(workflowJob("queued"), { delivery: "delivery-0001" })).body).toEqual({ duplicate: true });
  expect((await f.hook(workflowJob("queued"), { delivery: "delivery-0002" })).body).toEqual({ runId: first.body.runId, created: false });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
});

test("a public organization repository nobody enabled still runs, from a fork pull request too, billed to the installer's account", async () => {
  const f = fixture();
  const { body } = await f.hook(workflowJob("queued", { repoId: 99, name: "Example/lib", branch: "forker:patch-1", jobId: 950 }));
  expect(body).toMatchObject({ created: true });
  expect(f.db.query("SELECT installation_id, enabled FROM repos WHERE id = 99").get()).toEqual({ installation_id: 0, enabled: 0 });
  expect(f.run(body.runId as string)).toMatchObject({ status: "queued", user_id: f.user });
  expect(f.db.query("SELECT gh_install FROM runs WHERE id = ?").get(body.runId as string)).toEqual({ gh_install: 77 });
  await f.pump.tick();
  expect(f.calls).toEqual(["job:950", `jit:${runnerName(body.runId as string)}:openci-2vcpu`, `start:${body.runId}:10800`]);
  expect(f.state.targets).toEqual([{ installationId: 77, repoId: 99, fullName: "Example/lib" }]);
});

test("a repository enabled in the main app keeps its own installation number", async () => {
  const f = fixture();
  f.store.enableRepo({ id: 22, installationId: 5, fullName: "Example/kit", defaultBranch: "main" }, f.user);
  const { runId } = await f.queue();
  expect(f.db.query("SELECT installation_id, enabled FROM repos WHERE id = 22").get()).toEqual({ installation_id: 5, enabled: 1 });
  await f.pump.tick();
  expect(f.state.targets).toEqual([{ installationId: 77, repoId: 22, fullName: "Example/kit" }]);
  expect(f.run(runId).status).toBe("queued");
});

test("a job in a personal account's repository is left alone and stays queued on GitHub", async () => {
  const f = fixture();
  const { status, body } = await f.hook(workflowJob("queued", { owner: "alice", ownerType: "User", name: "alice/app", repoId: 31 }));
  expect(status).toBe(200);
  expect(body).toEqual({ ignored: "personal" });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(0);
  expect(f.db.query("SELECT id FROM repos WHERE id = 31").get()).toBeNull();
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect((await f.hook(installEvent("created", { type: "User", org: "alice", id: 78 }), { event: "installation" })).body).toEqual({ ignored: "personal" });
  expect(f.db.query("SELECT id FROM runner_installs WHERE id = 78").get()).toBeNull();
});

test("an organization with no linked OpenCI user records why and orders nothing, until its installer signs in", async () => {
  const f = fixture({ linked: false });
  const { runId } = await f.queue();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: null });
  expect(f.run(runId).log).toContain("No OpenCI account is linked to this organization");
  await f.pump.tick();
  f.advance(60_000);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.order(runId)).toBeNull();

  const stranger = f.store.upsertUser("stranger@local.test", 6000);
  await f.pump.tick();
  expect(f.run(runId).user_id).toBeNull();
  expect(f.calls).toEqual([]);

  const installer = f.store.upsertUser("owner@local.test", INSTALLER);
  expect([f.user, stranger]).not.toContain(installer);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: installer });
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
});

test("an installation event links the organization to the account that installed it", async () => {
  const f = fixture({ installed: false });
  expect((await f.hook(installEvent("created", { sender: INSTALLER }), { event: "installation" })).body).toEqual({ installed: true });
  expect(f.db.query("SELECT id, org, sender_id FROM runner_installs").all()).toEqual([{ id: 77, org: "Example", sender_id: INSTALLER }]);
  const { runId } = await f.queue();
  expect(f.run(runId).user_id).toBe(f.user);
  await f.pump.tick();
  expect(f.calls).toHaveLength(3);
});

test("a GitHub account keeps its user when its email changes, and removing the app cancels waiting jobs", async () => {
  const f = fixture();
  const renamed = f.store.upsertUser("renamed@local.test", INSTALLER);
  expect(renamed).toBe(f.user);
  expect(f.db.query("SELECT id, email, github_id FROM users").all()).toEqual([{ id: f.user, email: "renamed@local.test", github_id: INSTALLER }]);

  const { runId } = await f.queue();
  expect(f.run(runId).user_id).toBe(renamed);
  expect((await f.hook(installEvent("deleted"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "OpenCI Runners is no longer installed on this organization." });
  expect(f.db.query("SELECT id FROM runner_installs").all()).toEqual([]);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
});

test("a queued webhook that arrives before the installation is recorded still runs once it is", async () => {
  const f = fixture({ installed: false });
  const { runId } = await f.queue();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: null });
  expect(f.run(runId).log).toContain("No OpenCI account is linked");
  expect((await f.hook(installEvent("created"), { event: "installation" })).body).toEqual({ installed: true });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: f.user });
  expect(f.state.starts.map((s) => s.ref)).toEqual([runId]);
});

test("past ten unfinished jobs a repository gets one run that says why, not one for every job, and takes jobs again when there is room", async () => {
  const f = fixture();
  const first = await f.queue({ jobId: 1000 });
  for (let i = 1; i < 10; i++) expect((await f.queue({ jobId: 1000 + i })).body).toMatchObject({ created: true });
  const told = await f.queue({ jobId: 1010 });
  expect(told.body).toEqual({ runId: told.runId, created: true, refused: true });
  expect(f.run(told.runId)).toMatchObject({ status: "error", log: "Too many jobs of this repository are waiting. Cancel this job on GitHub and run it again when some have finished." });
  for (let i = 11; i < 30; i++) expect((await f.queue({ jobId: 1000 + i })).body).toEqual({ ignored: "quota" });
  const count = (where: string) => f.db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM runs WHERE source = 'jit' AND ${where}`).get()!.n;
  expect([count("status = 'queued'"), count("status = 'error'")]).toEqual([10, 1]);
  f.db.query("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(first.runId);
  expect((await f.queue({ jobId: 1040 })).body).toMatchObject({ created: true });
  expect((await f.queue({ jobId: 1041 })).body).toEqual({ ignored: "quota" });
  f.advance(86_400_001);
  expect((await f.queue({ jobId: 1042 })).body).toMatchObject({ created: true, refused: true });
  expect(count("status = 'error'")).toBe(2);
});

test("a queued webhook after the app is removed creates no run and does not take a repository slot", async () => {
  const f = fixture();
  const first = await f.queue();
  expect((await f.hook(installEvent("deleted"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(first.runId)).toMatchObject({ status: "cancelled" });
  for (let i = 0; i < 10; i++) {
    expect((await f.hook(workflowJob("queued", { jobId: 902 + i }))).body).toEqual({ ignored: "install" });
  }
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE source = 'jit' AND repo_id = 22 AND status IN ('queued', 'running')").get()!.n).toBe(0);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE gh_job_id >= 902").get()!.n).toBe(0);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  // Reinstalling the app starts clean: a new job is accepted and ordered, so the ignored webhooks consumed no quota.
  expect((await f.hook(installEvent("created"), { event: "installation" })).body).toEqual({ installed: true });
  const again = await f.queue({ jobId: 950 });
  expect(again.body).toEqual({ runId: again.runId, created: true });
  await f.pump.tick();
  expect(f.state.starts.map((s) => s.ref)).toEqual([again.runId]);
});

test("suspending or removing the app cancels running jobs so their orders settle", async () => {
  for (const action of ["suspend", "deleted"] as const) {
    const f = fixture();
    const { runId } = await started(f);
    expect(f.run(runId).status).toBe("running");
    expect((await f.hook(installEvent(action), { event: "installation" })).body).toEqual({ removed: true });
    expect(f.run(runId).status).toBe("cancelled");
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
    f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 30, charged: 1_500 });
    await f.pump.tick();
    expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
  }
});

// #452 회귀: 저장소를 켠 계정이 삭제되어도 그 저장소의 다른 사용자 JIT 주문은 disableRepos 와 같이 정지·정산된다.
test("disabling a repository and deleting the account that enabled it cancel another user's JIT run and settle its order the same way", async () => {
  const outcomes: unknown[] = [];
  for (const action of ["disable", "delete"] as const) {
    const f = fixture();
    const owner = f.store.upsertUser("owner2@local.test", 6002);
    f.store.enableRepo({ id: 22, installationId: 5, fullName: "Example/kit", defaultBranch: "main" }, owner);
    const { runId } = await started(f);
    if (action === "disable") f.store.disableRepos([22]);
    else f.store.deleteUser(owner);
    expect(f.run(runId).status).toBe("cancelled");
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
    f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 30, charged: 1_500 });
    await f.pump.tick();
    expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
    expect(f.run(runId).status).toBe("cancelled");
    outcomes.push({
      calls: f.calls.map((call) => call.replaceAll(runId, "<run>").replaceAll(runnerName(runId), "<runner>")),
      order: f.order(runId),
      status: f.run(runId).status,
    });
  }
  expect(outcomes[0]).toEqual(outcomes[1]);
});

test("a run suspended while its runner is being minted releases the reservation and never starts a job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  const ticking = f.pump.tick();
  await minting;
  expect((await f.hook(installEvent("suspend"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "OpenCI Runners is suspended on this organization." });
  release();
  await ticking;
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, "delete:31"]);
  expect(f.state.starts).toEqual([]);
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, order_id: null, gh_runner: null });
});

test("a minted runner whose delete fails while the app is suspended is deleted on a later tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  f.state.deleteError = new Error("GitHub responded 403");
  const ticking = f.pump.tick();
  await minting;
  expect((await f.hook(installEvent("suspend"), { event: "installation" })).body).toEqual({ removed: true });
  release();
  await ticking;
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, gh_runner: 31 });
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(1);
  f.state.deleteError = null;
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ gh_runner: null });
});

test("each app's webhook endpoint accepts only its own signature, and the runners endpoint exists only when configured", async () => {
  const f = fixture();
  const raw = JSON.stringify(workflowJob("queued", { jobId: 970 }));
  const post = (path: string, signature: string) => f.app.fetch(new Request(`http://127.0.0.1${path}`, {
    method: "POST", body: raw, headers: { "x-hub-signature-256": signature, "x-github-event": "workflow_job", "x-github-delivery": crypto.randomUUID() } }));
  expect((await post("/webhooks/runners", sign(raw))).status).toBe(401);
  expect((await post("/webhooks/github", signRunners(raw))).status).toBe(401);
  const main = await post("/webhooks/github", sign(raw));
  expect(main.status).toBe(200);
  expect(await main.json()).toEqual({ ignored: "event" });
  expect((await post("/webhooks/runners", signRunners(raw))).status).toBe(200);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);

  const bare = openDb(":memory:");
  dbs.push(bare);
  const off = createApp({ config: settings, db: bare, github: null });
  const res = await off.fetch(new Request("http://127.0.0.1/webhooks/runners", { method: "POST", body: raw, headers: { "x-hub-signature-256": signRunners(raw) } }));
  expect(res.status).toBe(404);
  const me = await off.fetch(new Request("http://127.0.0.1/api/me"));
  expect(await me.json()).not.toHaveProperty("runnersUrl");
  const on = await f.app.fetch(new Request("http://127.0.0.1/api/me"));
  expect(await on.json()).toMatchObject({ runnersUrl: "https://github.com/apps/openci-runners/installations/new" });
});

test("the runners app is configured only when all four settings are present", () => {
  const base = { OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a",
    GITHUB_CLIENT_SECRET: "b", GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET };
  expect(loadConfig(base)).toMatchObject({ ok: true, config: { runners: null } });
  expect(settings.runners).toEqual({ appId: "2", privateKey: "fake", webhookSecret: RUNNERS_SECRET, slug: "openci-runners" });
  expect(loadConfig({ ...base, OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_SLUG: "openci-runners" })).toEqual({
    ok: false, missing: ["OPENCI_RUNNERS_PRIVATE_KEY(_FILE)", "OPENCI_RUNNERS_WEBHOOK_SECRET(_FILE)"] });
  const app = { OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_SLUG: "openci-runners", OPENCI_RUNNERS_PRIVATE_KEY: "fake", OPENCI_RUNNERS_WEBHOOK_SECRET: RUNNERS_SECRET };
  expect(loadConfig({ ...base, ...app })).toMatchObject({ ok: true, config: { runners: { slug: "openci-runners" } } });
});

test("the dispatch lane never picks up a JIT run, queued or ordered", async () => {
  const f = fixture();
  await f.queue();
  const lane = new FishLedger(f.db, f.store, f.now);
  expect(lane.next()).toBeNull();
  await f.pump.tick();
  expect(f.ledger.active()).toHaveLength(1);
  expect(lane.pending()).toEqual([]);
  expect(lane.recent()).toEqual([]);
});

test("a run keeps its own sha slot: JIT jobs share a commit with each other and with a dispatch run", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue();
  expect(a.runId).not.toBe(b.runId);
  enableDispatchRepo(f);
  const dispatched = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "a".repeat(40), pr: null, userId: f.user });
  expect(dispatched).toMatchObject({ ok: true, created: true });
});

test("a JIT run waits while its account holds as many dispatch jobs, running or ordered, as its limit allows", async () => {
  const f = fixture();
  await f.queue();
  enableDispatchRepo(f);
  const dispatched = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "b".repeat(40), pr: null, userId: f.user });
  if (!dispatched.ok) throw new Error(dispatched.message);
  const roomy = (limit: number) => {
    const store = new Store(f.db, { ...settings, userConcurrency: new Map([[f.user, limit]]) }, f.now);
    return new JitLedger(f.db, store, new JitStore(f.db, store, settings, f.now), f.now);
  };
  // An ordered dispatch job counts before it runs, a running one counts too.
  f.db.query("INSERT INTO fish_orders(run_id, state, requested_at, reserved) VALUES (?, 'dispatching', 1, 1)").run(dispatched.run.id);
  expect(f.ledger.next()).toBeNull();
  expect(roomy(2).next()).not.toBeNull();
  f.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(dispatched.run.id);
  expect(f.ledger.next()).toBeNull();
  expect(roomy(2).next()).not.toBeNull();
  f.db.query("UPDATE fish_orders SET state = 'closed', finished_at = 2 WHERE run_id = ?").run(dispatched.run.id);
  f.db.query("UPDATE runs SET status = 'passed', finished_at = 2 WHERE id = ?").run(dispatched.run.id);
  expect(f.ledger.next()).not.toBeNull();
});

test("the runner is minted for one job, started on fishbowl, and its seconds feed credits and activity without ever storing the configuration", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect(f.calls).toEqual([`job:${jobId}`, `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.state.starts[0]).toEqual({ jitconfig: SECRET, ref: runId, maxSeconds: 10800, maxRate: 2, minVcpu: 2, minMemoryGiB: 4 });
  expect(f.order(runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31, reserved: RESERVED });
  expect(f.dump()).not.toContain(SECRET);
  expect(f.logs.join()).not.toContain(SECRET);

  expect((await f.running(jobId, runId)).body).toEqual({ running: true });
  expect(f.run(runId)).toMatchObject({ status: "running", started_at: f.now() });
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  f.advance(600_000);
  f.state.job = f.rj({ seconds: 640 });
  await f.pump.tick();
  expect(activity(f.db, f.now()).runningNow).toBe(1);

  f.advance(60_000);
  expect((await f.finished(jobId, runId, "success")).body).toEqual({ status: "passed" });
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 700, charged: 35_000 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 700, charged_uusd: 35_000, finished_at: f.now() });
  expect(f.run(runId).status).toBe("passed");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 700, balance: -700 });
  expect(activity(f.db, f.now())).toMatchObject({ runningNow: 0, secondsToday: 700 });
  expect(dailySpend(f.db, f.now())).toBe(35_000);
  expect(f.calls.some((call) => call.startsWith("delete:") || call.startsWith("stop:"))).toBe(false);
  expect(f.dump()).not.toContain(SECRET);
});

test("a job queued while the money cap is reached stays queued for our limit, then starts", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.policy.daily = RESERVED - 1;
  await f.pump.tick();
  expect(f.calls).toEqual([`job:900`]);
  expect(f.run(runId).status).toBe("queued");
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ status: "queued", startsLimited: true });
  f.policy.daily = RESERVED;
  await f.pump.tick();
  expect(f.calls).toEqual([`job:900`]);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls).toHaveLength(4);
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).not.toHaveProperty("startsLimited");
});

test("with no Locked listing online nothing is reserved and the run waits for a runner; the start may cost what was reserved at most", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.rate = null;
  f.policy.daily = 0;
  await f.pump.tick();
  expect(f.calls).toEqual([`job:900`]);
  expect(f.run(runId).status).toBe("queued");
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ status: "queued", capacityLimited: true });
  f.policy.daily = 5_000_000;
  f.state.rate = 9;
  f.state.startJob = f.rj({ ref: runId, rate: 2 });
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts).toEqual([expect.objectContaining({ ref: runId, maxRate: 9 })]);
  // Held at the highest price until the start says which machine it is.
  expect(f.order(runId)).toMatchObject({ state: "running", reserved: 21_720 });
  expect(f.calls.at(-1)).toBe(`start:${runId}:10800`);
});

test("a job GitHub already gave to another runner or cancelled never gets a runner", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobs.set(900, { status: "in_progress", conclusion: null });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled" });
  expect(f.run(runId).log).toContain("already picked up or cancelled");
  expect(f.calls).toEqual(["job:900"]);
});

test.each([
  ["success", "passed"], ["failure", "failed"], ["timed_out", "failed"], ["cancelled", "cancelled"], ["action_required", "error"],
])("GitHub's %s conclusion ends the run as %s", async (conclusion, status) => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  await f.finished(jobId, runId, conclusion);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe(status);
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30 });
  expect(f.store.credit(f.user).spent).toBe(status === "error" ? 0 : 30);
  expect(f.calls.includes("delete:31")).toBe(status === "cancelled" || status === "error");
});

test("a cancelled job stops its fishbowl runner at once but a finished one is left to exit by itself", async () => {
  const f = fixture();
  const cancelled = await started(f);
  await f.finished(cancelled.jobId, cancelled.runId, "cancelled");
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);

  const g = fixture();
  const done = await started(g);
  await g.finished(done.jobId, done.runId, "success");
  await g.pump.tick();
  expect(g.calls.some((call) => call.startsWith("stop:"))).toBe(false);
  g.advance(61_000);
  await g.pump.tick();
  expect(g.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a runner is stopped only once GitHub has removed its registration, or while it runs the very job being ended", async () => {
  const stops = (f: Awaited<ReturnType<typeof fixture>>) => f.calls.filter((call) => /^(delete|stop):/.test(call));
  // Removed: it can take no other job, so it is stopped right after.
  const free = fixture();
  const a = await started(free);
  await free.finished(a.jobId, a.runId, "cancelled");
  await free.pump.tick();
  expect(stops(free)).toEqual(["delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);

  // Busy with another job, an outage or a rate limit: not stopped, and asked again on the next tick.
  for (const error of [new GitHubError("GitHub responded 422", 422), new GitHubError("GitHub responded 502", 502), new GitHubError("GitHub responded 403", 403), new GitHubError("GitHub unreachable")]) {
    const f = fixture();
    const { jobId, runId } = await started(f);
    await f.finished(jobId, runId, "cancelled");
    f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled", runnerName: runnerName(runId), runnerId: 31 });
    f.state.deleteError = error;
    await f.pump.tick();
    expect(stops(f)).toEqual(["delete:31"]);
    expect(f.order(runId)).toMatchObject({ state: "running", gh_runner: 31 });
    f.state.deleteError = null;
    await f.pump.tick();
    expect(stops(f)).toEqual(["delete:31", "delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);
    expect(f.order(runId)).toMatchObject({ gh_runner: null });
  }

  // Busy with the closed run's own job (its repository was disabled): that is the job to end.
  const own = fixture();
  const b = await started(own);
  own.store.disableRepos([22]);
  expect(own.run(b.runId).status).toBe("cancelled");
  own.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(b.runId), runnerId: 31 });
  own.state.deleteError = new GitHubError("GitHub responded 422", 422);
  await own.pump.tick();
  expect(stops(own)).toEqual(["delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("without a completed webhook the result is read from GitHub once the runner has ended", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  f.advance(121_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "failure" });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("failed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30 });
});

test("a cancelled GitHub job whose completed webhook is lost stops its runner on the next tick", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect(f.run(runId).status).toBe("queued");
  f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled" });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "This job ran on an OpenCI runner." });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(2);
  // Fishbowl ends the runner near the cancel time, not at the full overrun timeout.
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 5, charged: 300 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 300, finished_at: f.now() });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("a finished GitHub job whose completed webhook is lost closes the run and leaves the runner its exit grace", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.advance(61_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a runner job still running past timeout plus overrun is stopped a bounded number of times and settled", async () => {
  const f = fixture();
  const { runId } = await started(f);
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  // The stop grace runs out before the second stop attempt; nothing settles yet.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.order(runId)!.finished_at).toBeNull();
  // After the grace the last stop attempt is sent and the run and order settle.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner exceeded the job timeout.", finished_at: f.now() });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), seconds: 0, charged_uusd: 0 });
  expect(f.calls).toContain("delete:31");
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(0);
  // Later days neither call stop again nor hold the reservation.
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(dailySpend(f.db, f.now())).toBe(0);
  // The account's slot is free for the next queued job.
  const next = await f.queue({ jobId: 951 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([runId, next.runId]);
});

test("a closed run whose runner job stays running past overrun still settles its order after bounded stops", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  await f.finished(jobId, runId, "cancelled");
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  expect(stops()).toHaveLength(1);
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 0 });
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(0);
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
});

test("an overrun stop that the provider does not accept keeps the order open and is retried", async () => {
  const f = fixture();
  const { runId } = await started(f);
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.state.stopError = new Error("stop rejected");
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // A failed stop is not counted as an attempt, and the retry waits for the interval.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(31_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  // Once the provider accepts, the bounded accepted attempts run and then the order settles.
  f.state.stopError = null;
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(4);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner exceeded the job timeout." });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 0 });
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.logs.filter((line) => line.includes("not accepted"))).toHaveLength(2);
});

test("a runner that stops reporting before the overrun stop retry settles with its own seconds", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
  f.advance(10_000);
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 10_870, charged: 21_740 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 10_870, charged_uusd: 21_740 });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("a runner job stuck starting without a start time settles after the timeout and frees its reservation and slot", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)).toMatchObject({ state: "dispatching", order_id: "rj_AAAAAAAAAAAAAAAA", reserved: RESERVED });
  expect(f.db.query<{ started_at: number | null }, [string]>("SELECT started_at FROM fish_orders WHERE run_id = ?").get(runId)!.started_at).toBeNull();
  // The bound is the job's own time limit plus the overrun grace: a slow start inside it is left alone.
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000);
  await f.pump.tick();
  expect(stops()).toEqual([]);
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // Past the bound one accepted stop and deleting the one-time runner settle the order at no charge.
  f.advance(1_000);
  await f.pump.tick();
  expect(stops()).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time.", finished_at: f.now() });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), seconds: 0, charged_uusd: 0 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.calls).toContain("delete:31");
  // Later days stop nothing more, and the freed account slot is usable by the next queued job.
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(0);
  const next = await f.queue({ jobId: 951 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([runId, next.runId]);
});

test("an unstarted job whose stop is not accepted stays open until the provider accepts it", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.state.stopError = new Error("stop rejected");
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 1_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // The rejected stop is not counted, so the next attempt waits for the interval.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(31_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId).status).toBe("queued");
  f.state.stopError = null;
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 0 });
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.calls).toContain("delete:31");
  expect(f.logs.filter((line) => line.includes("not accepted"))).toHaveLength(2);
});

test("a slow start inside the job time limit starts normally without being stopped", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(600_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(runId).status).toBe("queued");
  f.state.job = f.rj({ status: "running", start: f.now() });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "running" });
  expect(f.db.query<{ started_at: number | null }, [string]>("SELECT started_at FROM fish_orders WHERE run_id = ?").get(runId)!.started_at).toBe(f.now() - 5_000);
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(runId).status).toBe("queued");
});

test("a runner that starts after the unstarted bound is stopped before settling", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 1_000);
  // The job reports a late start past the bound; it is running, so it gets the bounded accepted stops before settling.
  f.state.job = f.rj({ status: "running", start: f.now(), seconds: 12, charged: 600 });
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(10_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  f.advance(50_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 12, charged_uusd: 600 });
  expect(f.calls).toContain("delete:31");
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(600);
});

test("a job that never started charges the customer no seconds but keeps the provider's reported spend", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 50, charged: 2_500 });
  await f.pump.tick();
  await f.finished(jobId, runId, "cancelled");
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 2_500 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(2_500);
  f.advance(60_000);
  await f.pump.tick();
  expect(f.ledger.active()).toEqual([]);
});

test("a terminal job that never started also closes through conclude with no customer seconds and its reported spend", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(5_000);
  f.state.job = f.rj({ status: "failed", runner: null, start: null, end: f.now(), seconds: 40, charged: 2_000 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner could not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 2_000 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(2_000);
  expect(f.ledger.active()).toEqual([]);
  expect(f.calls).toContain("delete:31");
});

test("a GitHub job that becomes unreachable while the runner is active stops it and closes as error", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobError = new RepoUnavailableError("repository is not public", 422);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = f.rj({ status: "failed", end: f.now(), seconds: 5, charged: 300 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("an active JIT ticket is reconciled with GitHub at most once per interval", async () => {
  const f = fixture();
  const { jobId } = await f.queue();
  const jobCalls = () => f.calls.filter((call) => call === `job:${jobId}`).length;
  await f.pump.tick();
  expect(jobCalls()).toBe(1);
  f.advance(5_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(2);
  f.advance(59_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(2);
  f.advance(1_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(3);
});

test("a transient GitHub error while reconciling an active job keeps it running and retries after the interval", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled" });
  f.state.jobError = new GitHubError("GitHub responded 403", 403);
  await expect(f.pump.tick()).rejects.toThrow("403");
  expect(f.run(runId).status).toBe("queued");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.state.jobError = null;
  await f.pump.tick();
  expect(f.run(runId).status).toBe("queued");
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a terminal runner job with no end time settles after the webhook grace instead of waiting forever", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: null, seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(1);
  f.advance(121_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "failure" });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("failed");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, finished_at: expect.any(Number) });
  expect(dailySpend(f.db, f.now())).toBe(1_500);
  expect(terminalSeen(f)).toBe(0);
});

test("a terminal runner job with no end time and no GitHub completion becomes an OpenCI error after the grace", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "failed", end: null, seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(1);
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: expect.any(Number) });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(terminalSeen(f)).toBe(0);
});

test("a terminal job that disappears from fishbowl still clears its first-seen time", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.state.job = f.rj({ status: "done", end: null });
  await f.pump.tick();
  expect(terminalSeen(f)).toBe(1);
  f.state.job = null;
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: expect.any(Number) });
  expect(terminalSeen(f)).toBe(0);
});

test("a finished JIT order whose provider job disappears still closes and frees the account", async () => {
  const f = fixture();
  const first = await f.queue();
  await f.pump.tick();
  await f.running(first.jobId, first.runId);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.order(first.runId)).toMatchObject({ state: "done", seconds: 30, finished_at: null });
  const second = await f.queue({ sha: "b".repeat(40) });
  f.state.job = null;
  await f.pump.tick();
  expect(f.order(first.runId)).toMatchObject({ state: "closed", seconds: 30, finished_at: expect.any(Number) });
  expect(f.calls).toContain(`start:${second.runId}:10800`);
  expect(f.order(second.runId)).toMatchObject({ state: "running", reserved: RESERVED });
});

test("a runner that died before the job finished is an OpenCI error that costs the user nothing", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "failed", end: f.now(), seconds: 30, charged: 1_500 });
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.calls).toContain("delete:31");
});

test("a rejected start releases the reservation, removes the unused runner and retries later", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new FishbowlError(409);
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`, "delete:31"]);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, capacity_limited: 1, order_id: null, gh_runner: null });
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ capacityLimited: true });
  f.state.startError = null;
  await f.pump.tick();
  expect(f.calls).toHaveLength(4);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls.slice(4)).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.order(runId)).toMatchObject({ state: "running" });
});

test("no runner of the requested size ends the run gray instead of holding the account's slot", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new FishbowlError(409, "no_capacity_for_size");
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`, "delete:31"]);
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("no OpenCI runner of this size");
  expect(f.run(runId).log).not.toContain("no supported test layout");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0 });
});

test("a runner whose deletion failed after the run closed is removed on a later tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new FishbowlError(409, "no_capacity_for_size");
  f.state.deleteError = new Error("GitHub unavailable");
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(f.order(runId)).toMatchObject({ gh_runner: 31 });
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(1);
  f.state.deleteError = null;
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ gh_runner: null });
});

test("20 closed runs whose runner deletion keeps failing do not starve a newer runner's cleanup", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  for (let i = 0; i <= 20; i++) {
    const id = `jit-closed-${i}`;
    f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, finished_at, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'cancelled', ?, ?, 'jit', 77)`, [id, "d".repeat(40), f.user, base + i, base + i]);
    f.db.run("INSERT INTO fish_orders(run_id, state, requested_at, finished_at, gh_runner) VALUES (?, 'closed', ?, ?, ?)", [id, base + i, base + i, 100 + i]);
  }
  f.state.deleteError = new Error("GitHub responded 403");
  await f.pump.tick();
  expect(f.calls).toEqual(Array.from({ length: 20 }, (_, i) => `delete:${100 + i}`));
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:120")).toHaveLength(1);
  f.state.deleteError = null;
  await f.pump.tick();
  await f.pump.tick();
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE gh_runner IS NOT NULL").get()!.n).toBe(0);
});

test("a start whose answer was lost is never repeated: the job is found again by its ref", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  f.state.startError = null;
  f.state.listed = [f.rj({ ref: runId })];
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(1);
  expect(f.order(runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA" });
});

test("a start that left no job on fishbowl is asked for again while GitHub waits, three times in all", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new FishbowlError(502);
  for (let start = 1; start <= 3; start++) {
    await expect(f.pump.tick()).rejects.toThrow();
    expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(start);
    // Not before the answer can no longer be on its way.
    f.advance(179_000);
    await f.pump.tick();
    expect(f.run(runId).status).toBe("queued");
    expect(f.order(runId)).toMatchObject({ reserved: RESERVED });
    f.advance(2_000);
    await f.pump.tick();
    f.advance(31_000);
  }
  expect(new Set(f.state.starts.map((input) => input.ref))).toEqual(new Set([runId]));
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(3);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a start that left no job is not asked for again once GitHub no longer waits, and its reservation stays in the day's spend", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow();
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null });
  f.advance(181_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(1);
  expect(f.calls).toContain("delete:31");
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
});

test.each([[409, "daily_budget"], [402, null], [429, "too_many_active_jobs"]] as const)("a start refused for our account (%s %s) is our limit, not a missing runner", async (status, code) => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new FishbowlError(status, code);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, capacity_limited: WAITS.limit });
});

test("the operator stop switch holds queued jobs and cancels running ones", async () => {
  const f = fixture();
  const first = await f.queue();
  f.state.paused = true;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  f.state.paused = false;
  await f.pump.tick();
  await f.running(first.jobId, first.runId);
  f.state.paused = true;
  await f.pump.tick();
  expect(f.run(first.runId)).toMatchObject({ status: "cancelled", log: "OpenCI is paused by the operator." });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("the stop switch set while the runner is being minted releases the reservation and deletes the runner", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  const ticking = f.pump.tick();
  await minting;
  f.state.paused = true;
  release();
  await ticking;
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, "delete:31"]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, order_id: null, gh_runner: null });
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
  f.state.jitGate = null;
  f.state.paused = false;
  f.advance(30_000);
  await f.pump.tick();
  expect(f.state.starts).toEqual([{ jitconfig: SECRET, ref: runId, maxSeconds: 10800, maxRate: 2, minVcpu: 2, minMemoryGiB: 4 }]);
});

test("the stop switch set during the GitHub job lookup reserves nothing and starts no job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobGate = async () => { f.state.paused = true; };
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900"]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
});

test("the stop switch set while reading the locked rate reserves nothing and starts no job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.rateGate = async () => { f.state.paused = true; };
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900"]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
});

test("an organization the app can no longer reach ends the job with a permissions note", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobError = new RepoUnavailableError("repository is not public", 422);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("OpenCI Runners cannot register a runner for this organization");
  expect(f.calls).toEqual(["job:900"]);
});

test("a runner group GitHub still answers 404 for closes the queued job instead of retrying every tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jitError = new RepoUnavailableError("GitHub responded 404", 404);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("OpenCI Runners cannot register a runner for this organization");
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`]);
});

test("an installation that becomes unavailable settles a running order instead of retrying forever", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  f.advance(121_000);
  f.state.jobError = new RepoUnavailableError("GitHub responded 403", 403);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
});

test("one account runs one JIT job at a time and the next starts when it settles", async () => {
  const f = fixture();
  const first = await f.queue();
  const second = await f.queue();
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("start:"))).toEqual([`start:${first.runId}:10800`]);
  await f.running(first.jobId, first.runId);
  f.advance(10_000);
  await f.finished(first.jobId, first.runId, "success");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("start:"))).toEqual([`start:${first.runId}:10800`, `start:${second.runId}:10800`]);
});

test("a runner that took a different queued job keeps each commit with its own job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect((await f.running(b.jobId, a.runId)).body).toEqual({ running: true });
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect((await f.finished(b.jobId, a.runId, "success")).body).toEqual({ status: "passed" });
  expect(f.run(a.runId)).toMatchObject({ status: "passed", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect((await f.finished(a.jobId, b.runId, "success")).body).toEqual({ status: "passed" });
  expect(f.run(b.runId)).toMatchObject({ status: "passed", gh_job_id: a.jobId, sha: "a".repeat(40) });
});

test("after a cross-job pickup the displaced commit gets its own runner and both commits finish from their own job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId]);
  await f.running(b.jobId, a.runId);
  await f.finished(b.jobId, a.runId, "success");
  const bySha = (sha: string) => f.db.query<{ id: string; status: string; gh_job_id: number; sha: string }, [string]>(
    "SELECT id, status, gh_job_id, sha FROM runs WHERE sha = ?").get(sha)!;
  expect(bySha("a".repeat(40))).toMatchObject({ status: "queued", gh_job_id: a.jobId });
  expect(bySha("b".repeat(40))).toMatchObject({ status: "passed", gh_job_id: b.jobId });
  f.advance(10_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
  expect(f.calls.filter((call) => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${a.jobId}`]);
  await f.running(a.jobId, b.runId);
  await f.finished(a.jobId, b.runId, "success");
  expect(bySha("a".repeat(40))).toMatchObject({ status: "passed", gh_job_id: a.jobId });
  expect(bySha("b".repeat(40))).toMatchObject({ status: "passed", gh_job_id: b.jobId });
});

test("cancelling job 1 while runner A picks sibling job 2 keeps runner A and moves the order to B", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  expect((await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }))).body).toEqual({ cancelled: true });
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  expect((await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }))).body).toEqual({ running: true });
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31, reserved: RESERVED });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  // The completed webhook is lost; GitHub reports job 2 failed. The pump reconciles B and settles its order once.
  f.state.jobs.set(b.jobId, { status: "completed", conclusion: "failure" });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "failed", gh_job_id: b.jobId });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(b.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  const c = await f.queue({ sha: "c".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toEqual([a.runId, c.runId]);
});

test("a job swap while the provider is awaited re-reads the job number and keeps A running", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.runnerJobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect(f.calls.filter(call => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${b.jobId}`]);
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a job swap while GitHub is awaited discards the old job result", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect(f.calls.filter(call => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${a.jobId}`]);
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("scenario: queued, in_progress, completed in order settles once", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  await f.finished(jobId, runId, "success");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("scenario: completed before in_progress closes once and a late in_progress is ignored", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }))).body).toEqual({ status: "passed" });
  expect(f.run(runId).status).toBe("passed");
  expect((await f.hook(workflowJob("in_progress", { jobId, runner: runnerName(runId) }))).body).toEqual({ ignored: "state" });
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 10, charged_uusd: 500 });
  expect(f.store.credit(f.user).spent).toBe(10);
});

test("scenario: an in_progress or completed webhook before queued is ignored and the later queued run closes from GitHub", async () => {
  const f = fixture();
  expect((await f.hook(workflowJob("in_progress", { jobId: 905, runner: "openci-unknown" }))).body).toEqual({ ignored: "unknown" });
  expect((await f.hook(workflowJob("completed", { jobId: 906, conclusion: "success" }))).body).toEqual({ ignored: "unknown" });
  f.state.jobs.set(905, { status: "in_progress", conclusion: null });
  const { runId } = await f.queue({ jobId: 905 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "The job was already picked up or cancelled on GitHub." });
  expect(f.order(runId)).toBeNull();
});

test("scenario: completed with a lost in_progress still closes the run and settles once", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }))).body).toEqual({ status: "passed" });
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
});

test("scenario: lost completed webhook is reconciled from GitHub and settled once", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
});

test("scenario: overlapping pumps during a swap keep A on job 2 and settle once", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.runnerJobGate = () => { entered(); f.state.runnerJobGate = null; return gate; };
  const tickA = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  const pumpB = new JitPump(f.ledger, f.partners, f.now);
  await pumpB.tick();
  release();
  await tickA;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
  expect(f.run(a.runId).status).toBe("passed");
  f.advance(60_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("scenario: a closed runner from another installation cannot take a sibling job or move its order", async () => {
  const f = fixture();
  f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (88, 'Other', ?, 1)", [INSTALLER]);
  const a = await f.queue();
  const b = await f.queue({ install: 88, repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  expect(f.run(a.runId).status).toBe("cancelled");
  const res = await f.hook(workflowJob("in_progress", { jobId: b.jobId, install: 88, repoId: 23, name: "Other/limits", runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(res.body).toEqual({ cancelled: true });
  expect(f.run(b.runId).status).toBe("cancelled");
  expect(f.run(a.runId).status).toBe("cancelled");
  expect(f.order(a.runId)).not.toBeNull();
  expect(f.order(b.runId)).toBeNull();
});

test("scenario: a late duplicate completed webhook after close is ignored and does not settle again", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }));
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  const closed = f.order(runId);
  expect(closed).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "failure" }))).body).toEqual({ ignored: "state" });
  await f.pump.tick();
  expect(f.order(runId)).toEqual(closed);
});

test("a delayed in_progress webhook does not let the pump stop runner A before it picks sibling job 2", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  // The next tick lands before in_progress(902) is delivered; GitHub says job 2 is in_progress on runner A.
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31 });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a transferred order whose provider order_id was lost still finds the provider job by its original ref", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  expect(f.order(a.runId)).toMatchObject({ state: "dispatching", requested_at: f.now(), order_id: null });
  f.state.startError = null;
  const start = f.now();
  f.state.job = f.rj({ id: "rj_AAAAAAAAAAAAAAAA", ref: a.runId, status: "running", start, end: null, seconds: 0, charged: 0 });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  expect((await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }))).body).toEqual({ running: true });
  expect(f.db.query("SELECT ref_run, order_id FROM fish_orders WHERE run_id = ?").get(b.runId)).toEqual({ ref_run: a.runId, order_id: null });
  // The provider job is still running well past START_LOST_MS; the pump finds it by ref_run and keeps B running.
  f.advance(200_000);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(b.runId)).toMatchObject({ state: "running", finished_at: null });
  // Then the provider job finishes with 20 s and 1000 uusd; the transferred order records both once.
  f.state.jobs.set(b.jobId, { status: "completed", conclusion: "success" });
  f.state.job = f.rj({ id: "rj_AAAAAAAAAAAAAAAA", ref: a.runId, status: "done", start, end: f.now(), seconds: 20, charged: 1_000 });
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(b.runId).status).toBe("passed");
  expect(f.order(b.runId)).toMatchObject({ state: "closed", seconds: 20, charged_uusd: 1_000 });
});

test("a job swap during the conclude GitHub lookup discards the old result", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.job = f.rj({ status: "done", start: f.now() - 400_000, end: f.now() - 200_000, seconds: 200, charged: 400 });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a job swap during the start GitHub lookup does not close the queued run from the old job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  f.db.run("UPDATE runs SET gh_job_id = NULL WHERE id IN (?, ?)", [a.runId, b.runId]);
  f.db.run("UPDATE runs SET gh_job_id = ? WHERE id = ?", [b.jobId, a.runId]);
  f.db.run("UPDATE runs SET gh_job_id = ? WHERE id = ?", [a.jobId, b.runId]);
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "queued", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.calls.filter(call => call.startsWith("start:"))).toEqual([]);
});

test("orphan reconciliation closes a running run without an order from GitHub", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const id = "orphan-running";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, 950, 'openci-2vcpu', 'jit', 77)`, [id, "d".repeat(40), f.user, base]);
  f.state.jobs.set(950, { status: "completed", conclusion: "success" });
  await f.pump.tick();
  expect(f.run(id).status).toBe("passed");
});

test("an orphan reconciliation GitHub error does not skip new starts in the same tick", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const id = "orphan-error";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, 951, 'openci-2vcpu', 'jit', 77)`, [id, "e".repeat(40), f.user, base]);
  f.state.jobErrors.set(951, new Error("GitHub responded 503"));
  const other = f.store.upsertUser("other@local.test", 6001);
  const waiting = await f.queue({ sha: "f".repeat(40) });
  f.db.run("UPDATE runs SET user_id = ? WHERE id = ?", [other, waiting.runId]);
  await f.pump.tick();
  expect(f.calls).toContain(`start:${waiting.runId}:10800`);
});

test("scenario: a closed runner picking another repository's job closes that job's run", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  expect(f.run(a.runId).status).toBe("cancelled");
  const res = await f.hook(workflowJob("in_progress", { jobId: b.jobId, repoId: 23, name: "Other/limits", runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(res.body).toEqual({ cancelled: true });
  expect(f.run(b.runId).status).toBe("cancelled");
  expect(f.order(a.runId)).not.toBeNull();
  expect(f.order(b.runId)).toBeNull();
});

test("pausing a running run with a queued sibling still stops its runner and lets the sibling start", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.running(a.jobId, a.runId);
  f.advance(5_000);
  f.state.paused = true;
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  f.state.paused = false;
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("a runner that picks a foreign job with a queued sibling stops and lets the sibling start", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect((await f.hook(workflowJob("in_progress", { jobId: 4242, runner: runnerName(a.runId) }))).body).toEqual({ ignored: "foreign" });
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("a cancelled job whose provider stays running with a queued sibling stops its runner and starts the sibling", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("transferring an order keeps the waiting row's runner id for cleanup", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.db.run("UPDATE fish_orders SET gh_runner = 30 WHERE run_id = ?", [a.runId]);
  f.db.run("INSERT INTO fish_orders(run_id, state, gh_runner) VALUES (?, 'waiting', 31)", [b.runId]);
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(f.db.query("SELECT gh_runner, stale_runner FROM fish_orders WHERE run_id = ?").get(b.runId)).toEqual({ gh_runner: 30, stale_runner: 31 });
  f.state.deleteError = new Error("GitHub responded 403");
  await f.pump.tick();
  expect(f.calls.filter(call => call === "delete:31")).toEqual(["delete:31"]);
  expect(f.db.query("SELECT stale_runner FROM fish_orders WHERE run_id = ?").get(b.runId)).toEqual({ stale_runner: 31 });
  f.state.deleteError = null;
  await f.pump.tick();
  expect(f.calls.filter(call => call === "delete:31")).toEqual(["delete:31", "delete:31"]);
  expect(f.db.query("SELECT stale_runner FROM fish_orders WHERE run_id = ?").get(b.runId)).toEqual({ stale_runner: null });
});

test("a webhook arriving during the sibling lookup moves the order and prevents the stop", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); f.state.jobGate = null; return gate; };
  const tick = f.pump.tick();
  await waiting;
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  release();
  await tick;
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running" });
});

test("a transient GitHub error during the sibling lookup skips the stop until the next tick", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.state.jobErrors.set(b.jobId, new Error("GitHub responded 502"));
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId).status).toBe("queued");
  expect(f.order(a.runId)).toMatchObject({ state: "running" });
  f.state.jobErrors.delete(b.jobId);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running" });
});

test("colliding run ids attribute a picked job to the run whose runner was minted", async () => {
  for (const mode of ["unique", "legacy-order", "legacy-runner-id"] as const) {
    const f = fixture();
    const base = f.now();
    const idA = "aaaaaaaa-1111-4111-8111-111111111111";
    const idB = "aaaaaaaa-2222-4222-8222-222222222222";
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
    const insert = f.db.query(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'queued', ?, ?, 'openci-2vcpu', 'jit', 77)`);
    insert.run(idA, "a".repeat(40), f.user, base, 1001);
    insert.run(idB, "b".repeat(40), f.user, base + 1, 1002);
    f.db.run("INSERT INTO fish_orders(run_id, order_id, gh_runner, state, requested_at, timeout_sec, last_seen) VALUES (?, 'ord-b', 31, 'dispatching', ?, 10800, ?)", [idB, base, base]);
    // runner_id 조회를 실제로 거치도록 A에도 다른 러너 번호(32)의 살아 있는 주문을 둔다. 이 경우 rowid 순서만 보는
    // 예전 8자리 fallback은 A를 고르므로, B(러너 31)를 고르는 것은 runner_id 조회여야 한다.
    if (mode === "legacy-runner-id") f.db.run("INSERT INTO fish_orders(run_id, order_id, gh_runner, state, requested_at, timeout_sec, last_seen) VALUES (?, 'ord-a', 32, 'dispatching', ?, 10800, ?)", [idA, base, base]);
    const runner = mode === "unique" ? runnerName(idB) : `openci-${idB.slice(0, 8)}`;
    expect(runnerName(idA) === runnerName(idB)).toBe(false);
    const res = await f.hook(workflowJob("in_progress", { jobId: 1001, runner, ...(mode === "legacy-runner-id" ? { runnerId: 31 } : {}) }));
    expect(res.body).toEqual({ running: true });
    expect(f.run(idB)).toMatchObject({ status: "running", gh_job_id: 1001, sha: "a".repeat(40) });
    expect(f.run(idA)).toMatchObject({ status: "queued", gh_job_id: 1002, sha: "b".repeat(40) });
  }
});

test("a runner that picks another repository's queued job closes its run and charges only its own user", async () => {
  const f = fixture();
  const other = f.store.upsertUser("other@local.test", 6001);
  const x = await f.queue();
  const y = await f.queue({ repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  // 두 저장소는 같은 설치에 있지만 저장소 B 의 run 은 다른 사용자가 낸다.
  f.db.query("UPDATE runs SET user_id = ? WHERE id = ?").run(other, y.runId);
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([x.runId]);
  expect((await f.running(y.jobId, x.runId)).body).toEqual({ ignored: "state" });
  expect(f.run(x.runId)).toMatchObject({ status: "error", log: "The OpenCI runner picked up a job that belongs to another repository.", repo: "Example/kit", sha: "a".repeat(40), gh_job_id: x.jobId, user_id: f.user });
  expect(f.run(y.runId)).toMatchObject({ status: "queued", repo: "Other/limits", sha: "b".repeat(40), gh_job_id: y.jobId, user_id: other });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.advance(5_000);
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(x.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.order(y.runId)).toMatchObject({ state: "running", reserved: RESERVED });
  f.advance(5_000);
  await f.running(y.jobId, y.runId);
  await f.finished(y.jobId, y.runId, "success");
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(y.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.store.credit(other).spent).toBe(5);
});

test("a runner that picks a job whose OpenCI run already closed is stopped instead of waiting for the fallback", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.running(a.jobId, a.runId);
  await f.finished(a.jobId, a.runId, "success");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  f.state.jobError = new RepoUnavailableError("GitHub responded 403", 403);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "error" });
  const c = await f.queue({ sha: "c".repeat(40) });
  f.state.jobError = null;
  await f.pump.tick();
  const hook = await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(c.runId), sha: "b".repeat(40) }));
  expect(hook.body).toEqual({ ignored: "state" });
  expect(f.run(c.runId)).toMatchObject({ status: "error", log: "The OpenCI runner picked up a job whose OpenCI run has already closed." });
  expect(f.run(b.runId)).toMatchObject({ status: "error" });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("a workflow_job webhook only matches runs of its own installation", async () => {
  const f = fixture();
  f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (88, 'Other', ?, 1)", [INSTALLER]);
  const a = await f.queue();
  const b = await f.queue({ install: 88, repoId: 23, name: "Other/limits" });
  await f.pump.tick();
  const spoof = await f.hook(workflowJob("in_progress", { jobId: b.jobId, install: 88, runner: runnerName(a.runId), repoId: 23, name: "Other/limits" }));
  expect(spoof.body).toEqual({ cancelled: true });
  expect(f.run(a.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: b.jobId });
  const completed = await f.hook(workflowJob("completed", { jobId: a.jobId, install: 88, runner: runnerName(a.runId), conclusion: "success", repoId: 23, name: "Other/limits" }));
  expect(completed.body).toEqual({ ignored: "unknown" });
  expect(f.run(a.runId).status).toBe("queued");
});

test("a runner that picks a job with no OpenCI run stops instead of adopting it", async () => {
  const f = fixture();
  const a = await f.queue();
  await f.pump.tick();
  const res = await f.hook(workflowJob("in_progress", { jobId: 4242, runner: runnerName(a.runId) }));
  expect(res.body).toEqual({ ignored: "foreign" });
  expect(f.run(a.runId)).toMatchObject({ status: "error", gh_job_id: a.jobId });
  expect(f.run(a.runId).log).toContain("not an OpenCI job");
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a job picked up by someone else's runner closes the run and releases ours", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect((await f.hook(workflowJob("in_progress", { jobId, runner: "my-own-box" }))).body).toEqual({ cancelled: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "The job was picked up by another runner." });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("an older database gains the columns and a commit may hold several JIT runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-jit-"));
  dirs.push(dir);
  const path = join(dir, "old.sqlite");
  const old = new SqliteDatabase(path, { create: true, strict: true });
  old.run("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)");
  old.run("CREATE TABLE repos (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, installation_id INTEGER NOT NULL, default_branch TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, enabled_by INTEGER, updated_at INTEGER NOT NULL)");
  old.run(`CREATE TABLE runs (id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL, pr INTEGER, user_id INTEGER, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, lease_hash TEXT, lease_expires_at INTEGER, deadline_at INTEGER, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
    log TEXT, check_id INTEGER, check_stage TEXT, check_tries INTEGER NOT NULL DEFAULT 0, check_next_at INTEGER NOT NULL DEFAULT 0)`);
  old.run("CREATE UNIQUE INDEX runs_active_sha ON runs(repo_id, sha) WHERE status IN ('queued', 'running')");
  old.run("INSERT INTO repos VALUES (22, 'Example/kit', 77, 'main', 1, NULL, 1)");
  old.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('dispatch-1', 22, 'Example/kit', ?, 'queued', 1)", ["a".repeat(40)]);
  old.close();
  const db = openDb(path);
  dbs.push(db);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().map((c) => c.name);
  expect(columns).toEqual(expect.arrayContaining(["gh_job_id", "runner_label", "source", "gh_install", "ref"]));
  expect(db.query<{ name: string }, []>("PRAGMA table_info(users)").all().map((c) => c.name)).toContain("github_id");
  expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'runs_active%'").all()).toEqual([{ name: "runs_active_commit" }]);
  const insert = (id: string, source: string | null, job: number | null) => db.run(
    "INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source, gh_job_id) VALUES (?, 22, 'Example/kit', ?, 'queued', 2, ?, ?)", [id, "a".repeat(40), source, job]);
  insert("jit-1", "jit", 1);
  insert("jit-2", "jit", 2);
  expect(() => insert("dispatch-2", null, null)).toThrow();
  expect(() => insert("jit-3", "jit", 2)).toThrow();
});

test("the buyer client sends the locked-tier request and never exposes the seller or the configuration", async () => {
  const requests: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const jobBody = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "rj_AAAAAAAAAAAAAAAA", ref: "run-1", status, listing: "seller-private", tier: "locked", startedAt: 5000, endedAt: null, seconds: 0, chargedUusd: 0, ...extra });
  let reply: () => Response = () => Response.json({ job: jobBody("running") }, { status: 201 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
    return reply();
  }) as typeof fetch;
  const key = `fb_${"A".repeat(43)}`;
  const buyer = new Fishbowl(key, spendPolicy({}), "https://fishbowl.test");

  const job = await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, maxRate: 3, minVcpu: 4, minMemoryGiB: 8 });
  expect(requests[0]).toEqual({
    url: "https://fishbowl.test/api/v1/runner-jobs", method: "POST", auth: `Bearer ${key}`,
    body: { jitconfig: SECRET, tier: "locked", maxSeconds: 3600, ref: "run-1", maxUsdPerHour: 0.0108, minVcpu: 4, minMemoryGiB: 8 },
  });
  expect(job).toMatchObject({ id: "rj_AAAAAAAAAAAAAAAA", ref: "run-1", status: "running", start: 5000, end: null });
  expect(job.runner).toMatch(/^Locked-[0-9a-f]{6}$/);
  expect(JSON.stringify(job)).not.toContain("seller-private");

  reply = () => Response.json({ job: jobBody("done", { endedAt: 9000, seconds: 4, chargedUusd: 200 }) });
  expect(await buyer.runnerJob("rj_AAAAAAAAAAAAAAAA")).toMatchObject({ status: "done", end: 9000, seconds: 4, charged: 200 });
  expect(requests[1]).toMatchObject({ url: "https://fishbowl.test/api/v1/runner-jobs/rj_AAAAAAAAAAAAAAAA", method: "GET" });

  reply = () => Response.json({ jobs: [jobBody("running"), jobBody("failed", { ref: "run-2" })] });
  expect((await buyer.runnerJobs()).map((j) => [j.ref, j.status])).toEqual([["run-1", "running"], ["run-2", "failed"]]);
  expect(requests[2]!.url).toBe("https://fishbowl.test/api/v1/runner-jobs?limit=100");

  reply = () => Response.json({ job: jobBody("stopped") });
  await buyer.stopRunnerJob("rj_AAAAAAAAAAAAAAAA");
  expect(requests[3]).toMatchObject({ url: "https://fishbowl.test/api/v1/runner-jobs/rj_AAAAAAAAAAAAAAAA/stop", method: "POST" });

  reply = () => Response.json({ error: { code: "no_listing", message: SECRET } }, { status: 409 });
  const refused = (await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, maxRate: 3, minVcpu: 2, minMemoryGiB: 4 }).catch((e: Error) => e)) as FishbowlError;
  expect(refused).toBeInstanceOf(FishbowlError);
  expect(refused.status).toBe(409);
  expect(refused.code).toBe("no_listing");
  expect(refused.message).not.toContain(SECRET);
  reply = () => Response.json({ error: { code: "has spaces; " + SECRET } }, { status: 409 });
  expect(((await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, maxRate: 3, minVcpu: 2, minMemoryGiB: 4 }).catch((e: Error) => e)) as FishbowlError).code).toBeNull();

  const listing = (over: Record<string, unknown>) => ({ online: true, tier: "locked", rate_uusd_per_sec: 3, usd_per_hour: 0.0108, ...over });
  reply = () => Response.json({ repos: [], jobs: [], runners: [listing({}), listing({ rate_uusd_per_sec: 6, usd_per_hour: 0.0216 }), listing({ tier: "open", rate_uusd_per_sec: 9 }),
    listing({ online: false, rate_uusd_per_sec: 8 }), listing({ rate_uusd_per_sec: 700, usd_per_hour: 2.52 })] });
  expect(await buyer.lockedRate()).toBe(6);
  expect(requests.at(-1)).toMatchObject({ url: "https://fishbowl.test/api/ci", method: "GET" });
  reply = () => Response.json({ runners: [] });
  expect(await buyer.lockedRate()).toBeNull();

  reply = () => Response.json({ job: jobBody("mystery") });
  await expect(buyer.runnerJob("rj_AAAAAAAAAAAAAAAA")).rejects.toThrow("unexpected fishbowl runner job");
  await expect(buyer.runnerJob("../x")).rejects.toThrow("invalid runner job id");
});

test("an order read by its number is only taken when the answer is about that order", async () => {
  const body = (extra: Record<string, unknown> = {}) => ({ job: { repo: "openci-network/openci-runs", id: "16", run_id: "40", github_job_id: "41", listing: "seller-private", status: "running", tier: "open",
    seconds: 0, charged_uusd: 0, runner_started_at: 5000, ...extra } });
  let reply: () => Response = () => Response.json(body());
  let asked = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => { asked = String(input); return reply(); }) as typeof fetch;
  const buyer = new Fishbowl(`fb_${"A".repeat(43)}`, spendPolicy({}), "https://fishbowl.test");
  expect(await buyer.order(16)).toMatchObject({ id: 16, run: 40, job: 41 });
  expect(asked).toBe("https://fishbowl.test/api/ci/jobs/16");
  reply = () => Response.json(body({ id: "17" }));
  await expect(buyer.order(16)).rejects.toThrow("fishbowl answered with another order");
  reply = () => Response.json(body({ repo: "someone/else" }));
  expect(await buyer.order(16)).toBeNull();
  reply = () => Response.json({}, { status: 404 });
  expect(await buyer.order(16)).toBeNull();
  reply = () => Response.json({}, { status: 503 });
  await expect(buyer.order(16)).rejects.toBeInstanceOf(FishbowlError);
});

test("a failed fishbowl response cancels its body instead of leaving the stream open", async () => {
  let cancelled = false;
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"message":"server error"}'));
      }
    },
    cancel() { cancelled = true; },
  });
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => new Response(stream, { status: 500 })) as unknown as typeof fetch;
  try {
    const buyer = new Fishbowl(`fb_${"A".repeat(43)}`, spendPolicy({}), "https://fishbowl.test");
    const error = await buyer.market().catch((e: Error) => e);
    expect(error).toBeInstanceOf(FishbowlError);
    expect((error as FishbowlError).message).toBe("fishbowl HTTP 500");
    expect(cancelled).toBe(true);
  } finally {
    globalThis.fetch = previous;
  }
});

// 20건을 넘는 활성 주문을 직접 심는다. requested_at 오름차순이라 i 번째 주문이 i 쪽째 자리다.
function seedActiveOrders(f: Fixture, count: number): string[] {
  const base = f.now();
  const ids: string[] = [];
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  for (let i = 1; i <= count; i++) {
    const id = `jit-active-${i}`;
    f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, ?, 'openci-2vcpu', 'jit', 77)`,
      [id, "c".repeat(40), f.user, base + i, 900 + i]);
    f.db.run(`INSERT INTO fish_orders(run_id, order_id, state, requested_at, reserved, timeout_sec, last_seen, gh_runner)
      VALUES (?, ?, 'running', ?, 1800000, 3600, ?, ?)`, [id, `rj_${String(i).padStart(16, "0")}`, base + i, base, 6000 + i]);
    ids.push(id);
  }
  return ids;
}

const seededOrder = (i: number) => `rj_${String(i).padStart(16, "0")}`;

function activePump(f: Fixture, jobs: Map<string, RunnerJob>, stopped: () => boolean) {
  const stoppedJobs: string[] = [];
  const pump = new JitPump(f.ledger, {
    stopped,
    log: () => {},
    github: {
      job: async () => ({ status: "in_progress", conclusion: null }),
      jitConfig: async () => { throw new Error("unused"); },
      deleteRunner: async () => {},
    },
    buyer: {
      policy: f.policy,
      lockedRate: async () => null,
      startRunnerJob: async () => { throw new Error("unexpected start"); },
      runnerJob: async (id) => {
        const job = jobs.get(id);
        if (!job) throw new FishbowlError(404);
        return job;
      },
      runnerJobs: async () => [...jobs.values()],
      stopRunnerJob: async (id) => { stoppedJobs.push(id); },
    },
  }, f.now);
  return { pump, stoppedJobs };
}

test("21 active orders — pause stops every runner", async () => {
  const f = fixture();
  const ids = seedActiveOrders(f, 21);
  const jobs = new Map<string, RunnerJob>(ids.map((id, i) => [seededOrder(i + 1), f.rj({ id: seededOrder(i + 1), ref: id, start: f.now(), end: null })]));
  const { pump, stoppedJobs } = activePump(f, jobs, () => true);
  await pump.tick();
  expect(stoppedJobs).toHaveLength(21);
  expect(new Set(stoppedJobs).size).toBe(21);
  expect(f.db.query<{ status: string }, []>("SELECT status FROM runs WHERE source = 'jit'").all().map((row) => row.status))
    .toEqual(Array(21).fill("cancelled"));
  for (const id of ids) expect(f.order(id)!.finished_at).toBeNull();
  for (const [orderId, job] of [...jobs]) jobs.set(orderId, { ...job, status: "done", end: f.now(), seconds: 10, charged: 500 });
  await pump.tick();
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE state = 'closed' AND finished_at IS NOT NULL").get()!.n).toBe(21);
});

test("an active order past the oldest 20 is still settled while the oldest 20 remain active", async () => {
  const f = fixture();
  const ids = seedActiveOrders(f, 21);
  f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [f.now(), ids[20]!]);
  const jobs = new Map<string, RunnerJob>(ids.map((id, i) => [seededOrder(i + 1), f.rj({ id: seededOrder(i + 1), ref: id, start: f.now(), end: null })]));
  jobs.set(seededOrder(21), f.rj({ id: seededOrder(21), ref: ids[20]!, status: "done", start: f.now() - 200_000, end: f.now() - 200_000, seconds: 10, charged: 500 }));
  const { pump, stoppedJobs } = activePump(f, jobs, () => false);
  await pump.tick();
  expect(f.order(ids[20]!)).toMatchObject({ state: "closed", finished_at: f.now() - 200_000 });
  for (const id of ids.slice(0, 20)) {
    expect(f.order(id)!.finished_at).toBeNull();
    expect(f.run(id).status).toBe("running");
  }
  expect(stoppedJobs).toEqual([]);
});

test("late observe, settle, release and non-null setRunner do not change a closed JIT order", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  const ticket = f.ledger.active()[0]!;
  expect((await f.finished(jobId, runId, "success")).body).toEqual({ status: "passed" });
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500, gh_runner: 31, finished_at: f.now() });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 30, balance: -30 });
  f.advance(5_000);
  const late = f.rj({ id: ticket.order_id ?? "rj_AAAAAAAAAAAAAAAA", ref: runId, status: "done", end: f.now(), seconds: 99, charged: 4_950 });
  f.ledger.observe(ticket, late);
  f.ledger.settle(ticket, late);
  f.ledger.release(runId);
  f.ledger.setRunner(runId, 99);
  expect(f.order(runId)).toEqual(closed);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 30, balance: -30 });
  // Clearing gh_runner on a closed order is the runner cleanup path and must still work.
  f.ledger.setRunner(runId, null);
  expect(f.order(runId)).toEqual({ ...closed, gh_runner: null });
});

test("a terminal failed placement observed past the timeout still closes as an unbilled error", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  f.state.job = f.rj({ status: "failed", runner: null, start: null, end: f.now(), seconds: 40, charged: 2_000 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner could not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 2_000 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a stale JIT observation after a settled one cannot lower seconds or bring back running", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const ticket = f.ledger.active()[0]!;
  const row = () => f.db.query("SELECT state, seconds, ended_at, finished_at FROM fish_orders WHERE run_id = ?").get(runId);
  // A normal running observation still updates the open order.
  f.advance(10_000);
  f.ledger.observe(ticket, f.rj({ status: "running", seconds: 10, charged: 500 }));
  expect(row()).toMatchObject({ state: "running", seconds: 10, ended_at: null, finished_at: null });
  // A stale running snapshot cannot lower seconds or drop the start.
  f.ledger.observe(ticket, f.rj({ status: "starting", start: null, seconds: 0, charged: 0 }));
  f.ledger.observe(ticket, f.rj({ status: "running", seconds: 5, charged: 250 }));
  expect(row()).toMatchObject({ state: "running", seconds: 10, ended_at: null });
  // A settled observation (done with an end) is recorded.
  f.advance(20_000);
  const end = f.now();
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end, seconds: 30, charged: 1_500 }))).toBe(true);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // A late running snapshot with no end must not regress it.
  f.advance(1_000);
  expect(f.ledger.observe(ticket, f.rj({ status: "running", end: null, seconds: 10, charged: 0 }))).toBe(false);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // An older settled observation must not lower it.
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end: end - 1_000, seconds: 20, charged: 1_000 }))).toBe(false);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // A provider correction with a newer end replaces it.
  f.advance(1_000);
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end: end + 1_000, seconds: 31, charged: 1_550 }))).toBe(true);
  expect(row()).toMatchObject({ state: "done", seconds: 31, ended_at: end + 1_000, finished_at: null });
});

test("a stale JIT snapshot cannot settle an order with older seconds or charge", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const end = f.now() - 130_000;
  const start = f.now() - 200_000;
  const newer = f.rj({ status: "done", start, end, seconds: 30, charged: 1_500 });
  const older = f.rj({ status: "done", start, end: end - 10_000, seconds: 15, charged: 750 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.state.job = newer;
  f.state.jobGate = () => gate;
  const tickA = f.pump.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, ended_at, finished_at FROM fish_orders WHERE run_id = ?").get(runId);
  expect(row()).toMatchObject({ state: "done", seconds: 30, charged_uusd: null, ended_at: end, finished_at: null });
  // The stale pump tick must not close or rewrite the row while the newer pump holds the settled snapshot.
  const stalePump = new JitPump(f.ledger, {
    stopped: () => false,
    log: () => {},
    github: { job: async () => ({ status: "completed", conclusion: "success" }), jitConfig: async () => ({ runnerId: 1, encoded: "x" }), deleteRunner: async () => {} },
    buyer: {
      policy: f.policy, lockedRate: async () => 2, startRunnerJob: async () => older,
      runnerJob: async () => older, runnerJobs: async () => [older], stopRunnerJob: async () => {},
    },
  }, f.now);
  await stalePump.tick();
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  release();
  await tickA;
  expect(f.run(runId).status).toBe("passed");
  expect(row()).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500, ended_at: end });
  expect(f.store.credit(f.user).spent).toBe(30);
});

test("a stale JIT settle cannot lower a newer observation's seconds or charge", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const start = f.now() - 400_000;
  const older = f.rj({ status: "done", start, end: f.now() - 200_000, seconds: 200, charged: 400 });
  const newer = f.rj({ status: "done", start, end: f.now() - 190_000, seconds: 210, charged: 420 });
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, ended_at, finished_at FROM fish_orders WHERE run_id = ?").get(runId);
  let releaseA!: () => void, releaseB!: () => void;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  const gateB = new Promise<void>(resolve => { releaseB = resolve; });
  const makePump = (snap: typeof older, gate: Promise<void>) => new JitPump(f.ledger, {
    stopped: () => false,
    log: () => {},
    github: { job: async () => { await gate; return { status: "completed", conclusion: "success" }; }, jitConfig: async () => ({ runnerId: 1, encoded: "x" }), deleteRunner: async () => {} },
    buyer: { policy: f.policy, lockedRate: async () => 2, startRunnerJob: async () => snap, runnerJob: async () => snap, runnerJobs: async () => [snap], stopRunnerJob: async () => {} },
  }, f.now);
  const tickA = makePump(older, gateA).tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(row()).toMatchObject({ state: "done", seconds: 200, charged_uusd: null, ended_at: older.end, finished_at: null });
  const tickB = makePump(newer, gateB).tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(row()).toMatchObject({ state: "done", seconds: 210, charged_uusd: null, ended_at: newer.end, finished_at: null });
  releaseA();
  await tickA;
  expect(row()).toMatchObject({ state: "done", seconds: 210, charged_uusd: null, ended_at: newer.end, finished_at: null });
  releaseB();
  await tickB;
  expect(f.run(runId).status).toBe("passed");
  expect(row()).toMatchObject({ state: "closed", seconds: 210, charged_uusd: 420, ended_at: newer.end });
  expect(f.store.credit(f.user).spent).toBe(210);
});

test("waitAll does not change a closed JIT order", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const closedId = "jit-closed-limit";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, NULL, 'queued', ?, 'jit', 77)`, [closedId, "d".repeat(40), base]);
  f.db.run("INSERT INTO fish_orders(run_id, state, requested_at, finished_at, capacity_limited) VALUES (?, 'closed', NULL, ?, 0)", [closedId, base]);
  const { runId } = await f.queue();
  const ticket = f.ledger.next()!;
  expect(ticket.id).toBe(runId);
  f.policy.daily = 0;
  expect(f.ledger.reserve(ticket, f.policy, 2)).toBe(false);
  expect(f.order(closedId)).toMatchObject({ state: "closed", finished_at: base, capacity_limited: 0 });
  expect(f.order(runId)).toMatchObject({ state: "waiting", capacity_limited: WAITS.limit });
});

test("a JIT order closed without a known charge keeps its null charge and seconds against a late settle", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  const ticket = f.ledger.active()[0]!;
  f.state.job = null;
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", seconds: 40, charged_uusd: null, gh_runner: null });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(5_000);
  const late = f.rj({ id: ticket.order_id ?? "rj_AAAAAAAAAAAAAAAA", ref: runId, status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  f.ledger.observe(ticket, late);
  f.ledger.settle(ticket, late);
  expect(f.order(runId)).toEqual(closed);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
});

test("release does not reopen a closed JIT order whose order_id was never recorded", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  expect(f.order(runId)).toMatchObject({ requested_at: expect.any(Number), order_id: null, finished_at: null });
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null });
  f.advance(181_000);
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", order_id: null, requested_at: expect.any(Number) });
  expect(f.run(runId).status).toBe("error");
  f.ledger.release(runId);
  expect(f.order(runId)).toEqual(closed);
});

// 설치한 사람이 바뀌면 한 설치의 대기 run 이 두 계정에 나뉜다: a 는 첫 계정, b 는 두 번째 계정의 job 이다.
async function twoAccounts() {
  const f = fixture();
  const a = await f.queue();
  const second = f.store.upsertUser("second@local.test", 5002);
  await f.hook(installEvent("created", { sender: 5002 }), { event: "installation" });
  const b = await f.queue({ sha: "b".repeat(40) });
  const byJob = (jobId: number) => f.db.query<{ id: string; status: string; user_id: number; sha: string }, [number]>("SELECT id, status, user_id, sha FROM runs WHERE gh_job_id = ?").get(jobId)!;
  const settle = async (seconds: number) => {
    f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds, charged: seconds };
    await f.pump.tick();
  };
  const spent = () => [f.user, second].map((id) => f.store.credit(id).spent);
  return { ...f, a, b, second, byJob, settle, spent };
}

test("a runner that picks another account's job gives the result to the job's owner and the seconds to its own", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  expect(f.byJob(f.b.jobId)).toMatchObject({ status: "running", user_id: f.second, sha: "b".repeat(40) });
  expect(f.byJob(f.a.jobId)).toMatchObject({ status: "queued", user_id: f.user, sha: "a".repeat(40) });
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "failure" }));
  await f.settle(100);
  expect(f.store.list(f.second)).toMatchObject([{ id: f.byJob(f.b.jobId).id, status: "failed" }]);
  expect(f.spent()).toEqual([100, 0]);

  const next = f.byJob(f.a.jobId).id;
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.a.jobId, runner: runnerName(next) }));
  await f.hook(workflowJob("completed", { jobId: f.a.jobId, runner: runnerName(next), conclusion: "success" }));
  await f.settle(5);
  expect(f.store.list(f.user)).toMatchObject([{ id: next, status: "passed" }]);
  expect(f.spent()).toEqual([105, 0]);
});

test("a closed run's runner that picks another account's job is paid by its own account, also after that account is deleted", async () => {
  for (const deleted of ["never", "before the pickup", "after the pickup"]) {
    const f = await twoAccounts();
    await f.pump.tick();
    await f.hook(workflowJob("completed", { jobId: f.a.jobId, conclusion: "cancelled" }));
    if (deleted === "before the pickup") f.store.deleteUser(f.user);
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    if (deleted === "after the pickup") f.store.deleteUser(f.user);
    await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
    await f.settle(40);
    expect({ deleted, run: f.byJob(f.b.jobId) }).toMatchObject({ run: { status: "passed", user_id: f.second } });
    const owner = f.store.upsertUser("owner@local.test", INSTALLER);
    expect({ deleted, spent: [owner, f.second].map((id) => f.store.credit(id).spent) }).toEqual({ deleted, spent: [40, 0] });
  }
});

test("a new account that reuses a deleted runner owner's row id does not pay for its order", async () => {
  const f = await twoAccounts();
  f.db.run("PRAGMA foreign_keys = OFF");
  f.db.query("UPDATE users SET id = 99 WHERE id = ?").run(f.user);
  f.db.query("UPDATE runs SET user_id = 99 WHERE user_id = ?").run(f.user);
  f.db.run("PRAGMA foreign_keys = ON");
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  f.db.query("UPDATE fish_orders SET seconds = 10 WHERE run_id = ?").run(f.a.runId);
  f.store.deleteUser(99);
  expect(f.store.credit(f.store.upsertUser("owner@local.test", INSTALLER)).spent).toBe(10);
  f.store.deleteUser(f.store.upsertUser("owner@local.test", INSTALLER));
  f.db.run("INSERT INTO users(id, email, created_at, github_id) VALUES (99, 'new@local.test', 1, 5003)");
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
  await f.settle(40);
  expect([99, f.second].map((id) => f.store.credit(id).spent)).toEqual([0, 0]);
  expect(f.store.credit(f.store.upsertUser("owner@local.test", INSTALLER)).spent).toBe(40);
});

test("a runner on another account's job uses its own account's slot, not the job owner's", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (78, 'Other', 5002, 1), (79, 'Third', ?, 1)", [INSTALLER]);
  await f.queue({ install: 79, repoId: 24, name: "Third/kit", owner: "Third", sha: "d".repeat(40) });
  const c = await f.queue({ install: 78, repoId: 23, name: "Other/kit", owner: "Other", sha: "c".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([f.a.runId, c.runId]);
});

test("a runner on another account's job also holds back its own account's test runs", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  enableDispatchRepo(f);
  const made = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "e".repeat(40), pr: null, userId: f.user });
  if (!made.ok) throw new Error(made.message);
  const lane = new FishLedger(f.db, f.store, f.now);
  expect(lane.next()).toBeNull();
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
  f.db.query("UPDATE fish_orders SET finished_at = ? WHERE run_id = ?").run(f.now(), f.a.runId);
  expect(lane.next()?.id).toBe(made.run.id);
});

test("an order given back after a change of owner is paid by the account it is ordered for next", async () => {
  const f = await twoAccounts();
  f.state.jitGate = async () => {
    f.state.jitGate = null;
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    await f.hook(workflowJob("completed", { jobId: f.a.jobId, conclusion: "cancelled" }));
  };
  await f.pump.tick();
  for (let i = 0; i < 3; i++) { f.advance(60_000); await f.pump.tick(); }
  const { id } = f.byJob(f.b.jobId);
  expect(f.state.starts.map((start) => start.ref)).toEqual([id]);
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(id) }));
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(id), conclusion: "success" }));
  await f.settle(20);
  expect(f.byJob(f.b.jobId)).toMatchObject({ status: "passed", user_id: f.second });
  expect(f.spent()).toEqual([0, 20]);
});

test("an order an earlier version gave back is paid by the account it is ordered for next", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  f.db.query("UPDATE fish_orders SET requested_at = NULL WHERE run_id = ?").run(f.a.runId);
  f.db.query("UPDATE fish_orders SET requested_at = ? WHERE run_id = ?").run(f.now(), f.a.runId);
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
  await f.settle(30);
  expect(f.spent()).toEqual([0, 30]);
});

test("only a deletion that keeps the debt can remove an account that shares an order, and the seconds are owed once", async () => {
  for (const settled of [false, true]) for (const first of ["runner owner", "job owner"]) {
    const f = await twoAccounts();
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
    if (settled) await f.settle(30);
    const order = first === "runner owner" ? [f.user, f.second] : [f.second, f.user];
    for (const id of order) {
      for (const kept of [f.user, f.second]) {
        if (f.db.query("SELECT 1 FROM users WHERE id = ?").get(kept)) {
          expect(() => f.db.query("DELETE FROM users WHERE id = ?").run(kept)).toThrow("shares a runner order");
        }
      }
      f.store.deleteUser(id);
    }
    if (!settled) await f.settle(30);
    const owner = f.store.upsertUser("owner@local.test", INSTALLER);
    const second = f.store.upsertUser("second@local.test", 5002);
    expect([owner, second].map((id) => f.store.credit(id).spent)).toEqual([30, 0]);
  }
});

test("an earlier version can delete an account whose own runs exchanged jobs", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  f.db.query("DELETE FROM users WHERE id = ?").run(f.user);
  expect(f.db.query("SELECT payer FROM fish_orders WHERE run_id = ?").get(a.runId)).toEqual({ payer: null });
});

test("a job another account's runner picked before its owner signed in shows its result to that owner", async () => {
  for (const ticked of [true, false]) {
    const f = fixture();
    const a = await f.queue();
    await f.hook(installEvent("created", { sender: 5002 }), { event: "installation" });
    const b = await f.queue({ sha: "b".repeat(40) });
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
    const second = f.store.upsertUser("second@local.test", 5002);
    if (ticked) {
      await f.pump.tick();
      expect(f.store.list(second)).toMatchObject([{ id: a.runId, status: "running" }]);
    }
    await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
    expect(f.store.list(second)).toMatchObject([{ id: a.runId, status: "passed" }]);
    expect(f.store.list(f.user)).toMatchObject([{ id: b.runId, status: "queued" }]);
  }
});

test("a swap within one account keeps the result, the seconds and the slot with that account", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 30, charged: 30 };
  await f.pump.tick();
  expect(f.run(a.runId)).toMatchObject({ status: "passed", gh_job_id: b.jobId, user_id: f.user });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, user_id: f.user });
  expect(f.store.credit(f.user).spent).toBe(30);
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
});

test("a runner whose order moved once is still recognised when it runs a third job", async () => {
  for (const seenBy of ["webhook", "pump"]) {
    const f = fixture();
    const x = await f.queue();
    const y = await f.queue({ sha: "b".repeat(40) });
    const z = await f.queue({ sha: "c".repeat(40) });
    await f.pump.tick();
    await f.hook(workflowJob("completed", { jobId: x.jobId, conclusion: "cancelled" }));
    await f.hook(workflowJob("in_progress", { jobId: y.jobId, runner: runnerName(x.runId) }));
    await f.hook(workflowJob("completed", { jobId: y.jobId, conclusion: "cancelled" }));
    f.state.jobs.set(y.jobId, { status: "completed", conclusion: "cancelled" });
    f.state.jobs.set(z.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(x.runId), runnerId: 31 });
    if (seenBy === "webhook") await f.hook(workflowJob("in_progress", { jobId: z.jobId, runner: runnerName(x.runId) }));
    else await f.pump.tick();
    expect({ seenBy, status: f.run(z.runId).status, order: f.order(z.runId)?.state }).toEqual({ seenBy, status: "running", order: "running" });
    await f.hook(workflowJob("completed", { jobId: z.jobId, runner: runnerName(x.runId), conclusion: "success" }));
    f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 9, charged: 9 };
    await f.pump.tick();
    expect(f.run(z.runId).status).toBe("passed");
    expect(f.order(z.runId)).toMatchObject({ state: "closed", seconds: 9 });
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  }
});

test("a run that changed while its runner was minted is ordered again instead of staying running without one", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.jitGate = async () => {
    f.state.jitGate = null;
    await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  };
  await f.pump.tick();
  expect(f.run(a.runId).status).toBe("running");
  f.advance(60_000);
  await f.pump.tick();
  f.advance(60_000);
  await f.pump.tick();
  const open = f.db.query("SELECT r.id FROM runs r JOIN fish_orders o ON o.run_id = r.id WHERE o.requested_at IS NOT NULL AND o.finished_at IS NULL").all();
  expect(open).toHaveLength(1);
  expect(f.state.starts).toHaveLength(1);
  expect(f.ledger.orphans()).toEqual([]);
  expect([f.run(a.runId), f.run(b.runId)].map((run) => run.status)).toEqual(["queued", "queued"]);
});
