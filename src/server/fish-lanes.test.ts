import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { activity, decorateRuns } from "./activity";
import { loadConfig, MAX_DISPATCH_LANES, parseUserConcurrency } from "./config";
import { openDb } from "./db";
import { DispatchGitHub, type DispatchInfo } from "./dispatch-github";
import { dailySpend, FishLedger } from "./fish-ledger";
import { Pump } from "./fish-pump";
import { DISPATCH_REPO, marketSnapshot, reservation, spendPolicy, WAITS } from "./fishbowl";
import { Store } from "./store";

const BASE_ENV = {
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
  OPENCI_CREDIT_BACK_OF_QUEUE: "-50", OPENCI_CREDIT_REFUSE: "-100",
};
const { privateKey: DISPATCH_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
// The price per second at the hourly cap of the default policy.
const CAP_RATE = 500;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function config(extra: Record<string, string> = {}) {
  const loaded = loadConfig({ ...BASE_ENV, ...extra });
  if (!loaded.ok) throw new Error("bad test configuration");
  return loaded.config;
}

// 사용자 id 는 만든 순서대로 1, 2, 3 ... 이므로 OPENCI_USER_CONCURRENCY 에 그 번호를 쓴다.
function fixture(env: Record<string, string> = {}, userCount = 3) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const settings = config(env);
  const store = new Store(db, settings, now);
  const users: { id: number; repoId: number }[] = [];
  for (let n = 1; n <= userCount; n += 1) users.push(addUser(n));
  function addUser(n: number) {
    const id = store.upsertUser(`u${n}@local.test`, n);
    const repo = { id: 100 + n, installationId: 77, fullName: `Example/r${n}`, defaultBranch: "main" };
    store.enableRepo(repo, id);
    return { id, repoId: repo.id };
  }
  function addRepo(userId: number, repoId: number) {
    store.enableRepo({ id: repoId, installationId: 77, fullName: `Example/extra${repoId}`, defaultBranch: "main" }, userId);
    return repoId;
  }
  function enqueue(user: { id: number; repoId: number }, sha: string) {
    return store.enqueue({ repo: store.getRepo(user.repoId)!, sha: sha.repeat(40).slice(0, 40), pr: null, userId: user.id });
  }
  const must = (user: { id: number; repoId: number }, sha: string) => {
    const r = enqueue(user, sha);
    if (!r.ok) throw new Error(r.message);
    time += 1;
    return r.run.id;
  };
  const policy = spendPolicy({});
  // The one listing costs as much as the hourly cap allows; lane tests need room for all lanes unless a test sets the cap itself.
  const reserve = reservation(settings.jobTimeoutSec, CAP_RATE);
  policy.daily = 20 * reserve;
  const dispatched: string[] = [];
  const state = {
    stopped: false, lost: false, invisible: new Set<string>(),
    workflows: new Map<string, DispatchInfo>(), jobs: new Map<string, Record<string, unknown>>(),
    marketCalls: 0,
  };
  const github = (log: string[] = dispatched): Pick<DispatchGitHub, "lookup" | "dispatch" | "cancel"> => ({
    dispatch: async input => { log.push(input.runId); if (state.lost) throw new Error("lost"); return true; },
    lookup: async () => ({ find: async runId => state.workflows.get(runId) ?? null }),
    cancel: async () => {},
  });
  const partners = (gh = github()) => ({
    buyer: {
      policy,
      market: async () => {
        state.marketCalls += 1;
        return marketSnapshot({
          jobs: [...state.jobs.values()],
          runners: [{ online: true, tier: "open", rate_uusd_per_sec: CAP_RATE, usd_per_hour: 1.8 }],
          repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app", conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
        }, policy);
      },
      order: async () => null,
      stop: async () => {},
    },
    github: gh,
    visible: async (t: { id: string }) => !state.invisible.has(t.id),
    stopped: () => state.stopped,
  });
  const ledger = new FishLedger(db, store, now);
  const pump = new Pump(ledger, partners(), now);
  const order = (runId: string) => db.query<{ state: string; reserved: number; requested_at: number | null; capacity_limited: number; finished_at: number | null }, [string]>(
    "SELECT state, reserved, requested_at, capacity_limited, finished_at FROM fish_orders WHERE run_id = ?").get(runId);
  const orders = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM fish_orders WHERE requested_at IS NOT NULL").get()!.n;
  const status = (runId: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(runId)!.status;
  // 실행 n 번째(1부터)의 GitHub run/job 과 fishbowl 주문. phase 로 진행 상태를 정한다.
  function progress(runId: string, n: number, phase: "running" | "passed") {
    const ids = { runId: 40 + n * 10, jobId: 41 + n * 10 };
    const job = { repo: DISPATCH_REPO, id: String(16 + n), run_id: String(ids.runId), github_job_id: String(ids.jobId), listing: "supplier-private",
      status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: time };
    if (phase === "running") {
      state.workflows.set(runId, { ...ids, status: "in_progress", conclusion: null });
      state.jobs.set(runId, job);
    } else {
      const start = (state.jobs.get(runId)?.runner_started_at as number | undefined) ?? time - 10_000;
      state.workflows.set(runId, { ...ids, status: "completed", conclusion: "passed", log: "ok" });
      state.jobs.set(runId, { ...job, status: "done", seconds: 10, runner_started_at: start, runner_ended_at: start + 10_000, conclusion: "success", charged_uusd: 50, seller_earning_uusd: 40 });
    }
  }
  return { db, store, ledger, pump, policy, reserve, users, state, dispatched, github, partners, enqueue, must, order, orders, status, progress, addRepo,
    now, advance: (ms: number) => { time += ms; } };
}
type Fixture = ReturnType<typeof fixture>;

const count = (list: string[], id: string) => list.filter(x => x === id).length;

test("lane and per-user settings come from env, default to 3 lanes and one job per account, and reject typos", () => {
  expect(config()).toMatchObject({ dispatchLanes: 3, userConcurrency: new Map() });
  expect(config({ OPENCI_DISPATCH_LANES: "1" }).dispatchLanes).toBe(1);
  expect(config({ OPENCI_DISPATCH_LANES: String(MAX_DISPATCH_LANES) }).dispatchLanes).toBe(MAX_DISPATCH_LANES);
  expect(config({ OPENCI_DISPATCH_LANES: "" }).dispatchLanes).toBe(3);
  for (const bad of ["0", String(MAX_DISPATCH_LANES + 1), "-1", "1.5", "abc", " 3", "3 ", "1e1", "0x3"]) {
    expect(() => config({ OPENCI_DISPATCH_LANES: bad })).toThrow("OPENCI_DISPATCH_LANES");
  }
  expect(config().unmatchedResultsPerDay).toBe(3);
  expect(config({ OPENCI_UNMATCHED_RESULTS_PER_DAY: "0" }).unmatchedResultsPerDay).toBe(0);
  for (const bad of ["-1", "1.5", "abc", " 3", "10000"]) {
    expect(() => config({ OPENCI_UNMATCHED_RESULTS_PER_DAY: bad })).toThrow("OPENCI_UNMATCHED_RESULTS_PER_DAY");
  }
  expect(config({ OPENCI_USER_CONCURRENCY: "4:3" }).userConcurrency).toEqual(new Map([[4, 3]]));
  expect(config({ OPENCI_USER_CONCURRENCY: " 4:3 , 7:2," }).userConcurrency).toEqual(new Map([[4, 3], [7, 2]]));
  expect(parseUserConcurrency("")).toEqual(new Map());
  for (const bad of ["4", "4:", ":3", "4:0", "0:3", "-4:3", "4:-1", `4:${MAX_DISPATCH_LANES + 1}`, "4:3:1", "a:3", "4:x", "4:3,4:2", "04:3", "4:03", "4.5:2", "99999999999999999999:2"]) {
    expect(() => config({ OPENCI_USER_CONCURRENCY: bad })).toThrow("OPENCI_USER_CONCURRENCY entry is invalid");
  }
});

test("three accounts are ordered within one tick and then synced independently; a fourth waits for a free lane", async () => {
  const f = fixture({}, 4);
  const [a, b, c, d] = f.users.map((u, i) => f.must(u, "abcd"[i]!));
  await f.pump.tick();
  expect(f.dispatched).toEqual([a, b, c]);
  expect(f.orders()).toBe(3);
  expect(dailySpend(f.db, f.now())).toBe(3 * f.reserve);
  expect(f.order(d!)).toBeNull();
  expect(f.status(d!)).toBe("queued");

  f.advance(5_000);
  f.progress(a!, 1, "running");
  f.progress(b!, 2, "running");
  await f.pump.tick();
  expect([a, b, c].map(id => f.status(id!))).toEqual(["running", "running", "queued"]);
  expect(f.dispatched).toEqual([a, b, c]);

  // A finishes while B keeps running and C is still unseen by GitHub: only A changes, and its lane goes to D in the same tick.
  f.advance(10_000);
  f.progress(a!, 1, "passed");
  await f.pump.tick();
  expect([a, b, c].map(id => f.status(id!))).toEqual(["passed", "running", "queued"]);
  expect(f.order(a!)).toMatchObject({ state: "closed" });
  expect(f.order(c!)).toMatchObject({ finished_at: null });
  expect(f.dispatched).toEqual([a, b, c, d]);
  expect(f.ledger.pending().map(t => t.id)).toEqual([b!, c!, d!]);
  const live = activity(f.db, f.now());
  expect(live.runningNow).toBe(1);
});

test("with one lane exactly one order exists at a time and the others wait without a capacity flag", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "1" });
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  await f.pump.tick();
  await f.pump.tick();
  expect(f.dispatched).toEqual([a]);
  expect(f.orders()).toBe(1);
  expect(f.order(b!)).toBeNull();
  expect(decorateRuns(f.db, f.store.list(f.users[1]!.id), f.now())[0]).toMatchObject({ status: "queued" });
  expect(f.order(b!)).toBeNull();
  f.progress(a!, 1, "running");
  f.advance(5_000);
  await f.pump.tick();
  f.progress(a!, 1, "passed");
  f.advance(5_000);
  await f.pump.tick();
  expect(f.status(a!)).toBe("passed");
  expect(f.dispatched).toEqual([a, b]);
  expect(f.ledger.pending().map(t => t.id)).toEqual([b!]);
  expect(f.status(c!)).toBe("queued");
});

test("a run is ordered once across repeated ticks, concurrent ticks and a lost dispatch response", async () => {
  const f = fixture();
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  f.state.lost = true;
  await expect(f.pump.tick()).rejects.toThrow("lost");
  // The row exists before the POST; the lost answer leaves it for sync() alone and the lane stays occupied.
  expect(f.order(a!)).toMatchObject({ state: "dispatching" });
  expect(f.dispatched).toEqual([a]);
  f.state.lost = false;
  for (let i = 0; i < 5; i += 1) await f.pump.tick();
  expect(count(f.dispatched, a!)).toBe(1);
  // B and C were not touched by the failed tick and are ordered by the next one, each once.
  expect(f.dispatched).toEqual([a, b, c]);
  await Promise.all([f.pump.tick(), f.pump.tick(), f.pump.tick()]);
  expect(f.dispatched).toEqual([a, b, c]);
  expect(f.orders()).toBe(3);
});

test("two pumps on one database (a deploy overlap) cannot order the same run twice", async () => {
  const f = fixture({}, 5);
  const ids = f.users.map((u, i) => f.must(u, "abcde"[i]!));
  const other: string[] = [];
  const second = new Pump(new FishLedger(f.db, f.store, f.now), f.partners(f.github(other)), f.now);
  await Promise.all([f.pump.tick(), second.tick(), f.pump.tick(), second.tick()]);
  const all = [...f.dispatched, ...other];
  for (const id of ids) expect(count(all, id)).toBeLessThanOrEqual(1);
  expect(all).toHaveLength(3);
  expect(f.orders()).toBe(3);
  expect(dailySpend(f.db, f.now())).toBe(3 * f.reserve);
});

test("one commit is one run and one order: a resubmission joins the run, and the database refuses a second active run", async () => {
  const f = fixture();
  const u = f.users[0]!;
  const first = f.enqueue(u, "a");
  const again = f.enqueue(u, "a");
  if (!first.ok || !again.ok) throw new Error("enqueue failed");
  expect(again).toMatchObject({ created: false, run: { id: first.run.id } });
  expect(() => f.db.query("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES ('dup', ?, 'Example/r1', ?, ?, 'queued', 1)")
    .run(u.repoId, "a".repeat(40), u.id)).toThrow();
  await f.pump.tick();
  await f.pump.tick();
  expect(f.dispatched).toEqual([first.run.id]);
  const ticket = f.ledger.pending()[0]!;
  // A second reservation of an already ordered run changes nothing.
  const before = f.order(first.run.id);
  f.advance(1_000);
  expect(f.ledger.reserve(ticket, f.policy, CAP_RATE)).toBeNull();
  expect(f.order(first.run.id)).toEqual(before);
});

test("reserve refuses once every lane holds an order, whatever ticket it is given", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "2" }, 3);
  const ids = f.users.map((u, i) => f.must(u, "abc"[i]!));
  await f.pump.tick();
  expect(f.dispatched).toEqual([ids[0], ids[1]]);
  const [first] = f.ledger.pending();
  expect(f.ledger.reserve({ ...first!, id: ids[2]! }, f.policy, CAP_RATE)).toBeNull();
  expect(f.order(ids[2]!)).toBeNull();
  expect(f.orders()).toBe(2);
});

test("the daily cap is shared by all lanes: further lanes wait, flagged as capacity limited, even with concurrent ticks", async () => {
  const f = fixture({}, 3);
  f.policy.daily = 3 * f.reserve - 1;
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  await Promise.all([f.pump.tick(), f.pump.tick()]);
  expect(f.dispatched).toEqual([a, b]);
  expect(dailySpend(f.db, f.now())).toBe(2 * f.reserve);
  expect(f.order(c!)).toMatchObject({ state: "waiting", capacity_limited: WAITS.limit, requested_at: null });
  expect(decorateRuns(f.db, f.store.list(f.users[2]!.id), f.now())[0]).toMatchObject({ status: "queued", startsLimited: true });
  await f.pump.tick();
  expect(f.dispatched).toEqual([a, b]);

  // A settles for far less than its reservation: the freed money lets the third lane order in that same tick.
  f.progress(a!, 1, "running");
  f.advance(5_000);
  await f.pump.tick();
  f.progress(a!, 1, "passed");
  f.advance(5_000);
  await f.pump.tick();
  expect(f.status(a!)).toBe("passed");
  expect(f.dispatched).toEqual([a, b, c]);
  expect(dailySpend(f.db, f.now())).toBeLessThanOrEqual(f.policy.daily);
});

test("an account runs one job at a time by default and as many as its configured limit, and queues accordingly", async () => {
  // User 2 is the partner with 3; users 1 and 3 keep the default of 1.
  const f = fixture({ OPENCI_DISPATCH_LANES: "6", OPENCI_USER_CONCURRENCY: "2:3" }, 3);
  const [u1, partner, u3] = f.users as [typeof f.users[0], typeof f.users[0], typeof f.users[0]];
  const partnerExtra = { id: partner.id, repoId: f.addRepo(partner.id, 201) };
  expect(f.enqueue(u1, "a").ok).toBe(true);
  expect(f.enqueue(u1, "b").ok).toBe(true);
  const mine = [f.enqueue(partner, "d"), f.enqueue(partner, "e"), f.enqueue(partnerExtra, "f"), f.enqueue(partnerExtra, "1")];
  expect(mine.every(r => r.ok)).toBe(true);
  expect(f.enqueue(u3, "9").ok).toBe(true);
  await f.pump.tick();
  const held = (uid: number) => f.ledger.pending().filter(t => t.user_id === uid).length;
  expect([held(u1.id), held(partner.id), held(u3.id)]).toEqual([1, 3, 1]);
  expect(f.orders()).toBe(5);
  const waiting = () => f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs r LEFT JOIN fish_orders o ON o.run_id = r.id WHERE r.status = 'queued' AND o.requested_at IS NULL").get()!.n;
  expect(waiting()).toBe(2);
  // One of the partner's jobs ends: its fourth takes the place and the default account's second still waits.
  const done = f.ledger.pending().find(t => t.user_id === partner.id)!;
  f.ledger.finish(done, "passed", "ok");
  await f.pump.tick();
  expect([held(u1.id), held(partner.id), held(u3.id)]).toEqual([1, 3, 1]);
  expect(waiting()).toBe(1);
  // A run already running without an order (not through this lane) also counts against the account.
  f.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(f.ledger.pending().find(t => t.user_id === u1.id)!.id);
  f.ledger.finish(f.ledger.pending().find(t => t.user_id === u1.id)!, "passed", "ok");
  expect(f.ledger.next()?.user_id).toBe(u1.id);
});

test("accounts take turns for a lane, however long one account's own line is", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "1" }, 2);
  const [busy, late] = f.users as [typeof f.users[0], typeof f.users[0]];
  const line = ["a", "b", "c"].map(sha => f.must(busy, sha));
  const other = f.must(late, "d");
  for (let turn = 0; turn < 4; turn += 1) {
    await f.pump.tick();
    f.advance(1000);
    f.ledger.finish(f.ledger.pending()[0]!, "passed", "ok");
  }
  expect(f.dispatched).toEqual([line[0]!, other, line[1]!, line[2]!]);
});

test("a run that waited a day without a turn ends with its reason, and the one being run is left alone", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "1" }, 1);
  const first = f.must(f.users[0]!, "a"), second = f.must(f.users[0]!, "b");
  await f.pump.tick();
  f.advance(86_400_000 - 10);
  f.state.stopped = true;
  await f.pump.tick().catch(() => {});
  expect(f.status(second)).toBe("queued");
  f.advance(10);
  await f.pump.tick().catch(() => {});
  expect(f.status(second)).toBe("error");
  expect(f.db.query("SELECT close_reason, charged_uusd FROM fish_orders WHERE run_id = ?").get(second)).toEqual({ close_reason: "waited-too-long", charged_uusd: null });
  expect(f.dispatched).toEqual([first]);
});

test("a run that another server orders while the day-long waits are being closed is left alone", () => {
  const f = fixture({}, 1);
  const id = f.must(f.users[0]!, "a");
  f.advance(86_400_000);
  const other = new FishLedger(f.db, f.store, f.now);
  const begin = f.db.transaction.bind(f.db);
  // The other server's order commits after the overdue runs were read and before the write lock is taken.
  f.db.transaction = ((run: () => unknown) => {
    f.db.transaction = begin;
    expect(other.reserve(other.next()!, f.policy, CAP_RATE)).not.toBeNull();
    return begin(run);
  }) as typeof f.db.transaction;
  const before = () => ({ run: f.db.query("SELECT * FROM runs WHERE id = ?").get(id), order: f.db.query("SELECT * FROM fish_orders WHERE run_id = ?").get(id) });
  f.ledger.closeOverdue();
  expect(f.status(id)).toBe("queued");
  expect(f.order(id)).toMatchObject({ state: "dispatching", finished_at: null });
  const ordered = before();
  f.ledger.closeOverdue();
  expect(before()).toEqual(ordered);
});

test("running runs and unfinished orders both count against an account, once each", () => {
  const f = fixture({ OPENCI_USER_CONCURRENCY: "1:2" }, 2);
  const [u1, u2] = f.users as [typeof f.users[0], typeof f.users[0]];
  const a = f.must(u1, "a");
  f.must(u1, "b");
  const t = f.ledger.next()!;
  expect(t.id).toBe(a);
  expect(f.ledger.reserve(t, f.policy, CAP_RATE)).not.toBeNull();
  // One order out of two allowed: the second run of the same account is still offered.
  expect(f.ledger.next()?.user_id).toBe(u1.id);
  f.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(a);
  // The same run is both running and ordered: it still counts once.
  expect(f.ledger.next()?.user_id).toBe(u1.id);
  const second = f.ledger.next()!;
  expect(f.ledger.reserve(second, f.policy, CAP_RATE)).not.toBeNull();
  expect(f.ledger.next()).toBeNull();
  const only = f.must(u2, "c");
  expect(f.ledger.next()?.id).toBe(only);
});

test("a revoked repository is closed and the next tickets still take the free lanes in the same tick", async () => {
  const f = fixture();
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  f.state.invisible.add(a!);
  await f.pump.tick();
  expect(f.status(a!)).toBe("cancelled");
  expect(f.dispatched).toEqual([b, c]);
});

test("the operator stop switch still syncs every lane but orders nothing new", async () => {
  const f = fixture();
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  await f.pump.tick();
  f.state.stopped = true;
  const d = f.must(f.users[0]!, "d");
  f.advance(1_000);
  await f.pump.tick();
  expect(f.dispatched).toEqual([a, b, c]);
  expect(f.status(d)).toBe("queued");
  expect(f.order(d)).toBeNull();
});

test("accounts in debt wait behind others for a lane, and a failing sync of one order does not stop the others", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "2" });
  const [debtor, x, y] = f.users as [typeof f.users[0], typeof f.users[0], typeof f.users[0]];
  f.db.query("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, finished_at) VALUES ('old', ?, 'Example/r1', ?, ?, 'passed', 1, 2)")
    .run(debtor.repoId, "0".repeat(40), debtor.id);
  f.db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds, finished_at) VALUES ('old', 'closed', 1, 60, 2)").run();
  const first = f.must(debtor, "a");
  const second = f.must(x, "b");
  const third = f.must(y, "c");
  await f.pump.tick();
  expect(f.dispatched).toEqual([second, third]);
  expect(f.status(first)).toBe("queued");
  // GitHub fails for the oldest order only: the other lane is still synced and its result recorded.
  f.progress(second, 1, "running");
  f.progress(third, 2, "running");
  const find = f.state.workflows.get.bind(f.state.workflows);
  const looked: string[] = [];
  let lookups = 0;
  const broken = new Pump(f.ledger, f.partners({
    ...f.github(),
    lookup: async () => {
      lookups += 1;
      return {
        find: async id => {
          looked.push(id);
          if (id === second) throw new Error("GitHub unreachable");
          return find(id) ?? null;
        },
      };
    },
  }), f.now);
  f.advance(5_000);
  await expect(broken.tick()).rejects.toThrow("GitHub unreachable");
  expect(lookups).toBe(1);
  expect(looked).toEqual([second, third]);
  expect([f.status(second), f.status(third)]).toEqual(["queued", "running"]);
});

test("a tick shares one GitHub lookup and one market snapshot across pending lanes and the next order", async () => {
  const f = fixture({ OPENCI_DISPATCH_LANES: "3" }, 4);
  const [a, b, c, d] = f.users.map((u, i) => f.must(u, "abcd"[i]!));
  await f.pump.tick();
  expect(f.dispatched).toEqual([a, b, c]);
  // A finishes before the tick: two lanes stay pending and the third is free for D.
  f.ledger.finish(f.ledger.pending().find(t => t.id === a)!, "passed", "ok");
  const remote = [
    { runId: 900, jobId: 555, ticket: b! },
    { runId: 901, jobId: 556, ticket: c! },
  ];
  for (const [index, item] of remote.entries()) {
    f.state.jobs.set(item.ticket, {
      repo: DISPATCH_REPO, id: String(16 + index), run_id: String(item.runId), github_job_id: String(item.jobId),
      listing: "supplier-private", status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: f.now(),
    });
  }
  const tokenUrl = "https://api.github.com/app/installations/7/access_tokens";
  const runsUrl = "https://api.github.com/repos/openci-network/openci-runs/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&exclude_pull_requests=true&per_page=50";
  const dispatchUrl = "https://api.github.com/repos/openci-network/openci-runs/actions/workflows/ci.yml/dispatches";
  const jobsUrl = (runId: number) => `https://api.github.com/repos/openci-network/openci-runs/actions/runs/${runId}/attempts/2/jobs?per_page=100`;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const calls: { method: string; url: string; body: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ method, url, body });
    if (url === tokenUrl) return json({ token: "ghs_installtokenvalue1234567890", repositories: [{ full_name: "openci-network/openci-runs" }] }, 201);
    if (method === "GET" && url === runsUrl) {
      return json({ workflow_runs: remote.map(({ runId, ticket }) => ({
        id: runId, display_title: `OpenCI ${ticket}`, event: "workflow_dispatch", head_branch: "main",
        run_attempt: 2, status: "in_progress", conclusion: null,
        repository: { full_name: "openci-network/openci-runs" },
      })) });
    }
    for (const { runId, jobId } of remote) {
      if (method === "GET" && url === jobsUrl(runId)) {
        return json({ jobs: [{ id: jobId, name: "OpenCI", run_id: runId, run_attempt: 2, status: "in_progress", conclusion: null }] });
      }
    }
    if (method === "POST" && url === dispatchUrl) return new Response(null, { status: 204 });
    return json({ message: "unrouted" }, 404);
  }) as typeof fetch;
  const github = new DispatchGitHub({ appId: "123", installationId: 7, privateKey: DISPATCH_KEY, fetchFn });
  f.state.marketCalls = 0;
  const pump = new Pump(f.ledger, f.partners(github), f.now);
  f.advance(5_000);
  await pump.tick();
  expect([f.status(b!), f.status(c!), f.status(d!)]).toEqual(["running", "running", "queued"]);
  expect(f.order(d!)).toMatchObject({ state: "dispatching" });
  const tokenActions = calls.filter(call => call.url === tokenUrl).map(call => JSON.parse(call.body).permissions.actions).sort();
  expect(tokenActions).toEqual(["read", "write"]);
  expect(calls.filter(call => call.method === "GET" && call.url === runsUrl)).toHaveLength(1);
  expect(calls.filter(call => call.method === "GET" && call.url.includes("/jobs?per_page=100"))).toHaveLength(2);
  expect(calls.filter(call => call.method === "POST" && call.url === dispatchUrl)).toHaveLength(1);
  expect(f.state.marketCalls).toBe(1);
});

test("with the default 5 USD day the cap-price reservation exceeds the daily cap, so the first lane waits for our limit", async () => {
  const f = fixture();
  Object.assign(f.policy, spendPolicy({}));
  expect(f.reserve).toBeGreaterThan(f.policy.daily);
  const [a, b, c] = f.users.map((u, i) => f.must(u, "abc"[i]!));
  await f.pump.tick();
  expect(f.dispatched).toEqual([]);
  expect(f.order(a!)).toMatchObject({ capacity_limited: WAITS.limit, requested_at: null });
  expect(f.order(b!)).toBeNull();
  expect(f.order(c!)).toBeNull();
  expect(dailySpend(f.db, f.now())).toBeLessThanOrEqual(f.policy.daily);
});

test("enqueue with a stale repository snapshot stores the current name so the run can be dispatched", () => {
  const f = fixture({}, 1);
  const u = f.users[0]!;
  const stale = f.store.getRepo(u.repoId)!;
  f.store.enableRepo({ id: stale.id, fullName: "Example/renamed", installationId: 77, defaultBranch: "main" }, u.id);
  const result = f.store.enqueue({ repo: stale, sha: "a".repeat(40), pr: null, userId: u.id });
  expect(result).toMatchObject({ ok: true, created: true });
  if (!result.ok) throw new Error(result.message);
  expect(f.store.get(result.run.id, u.id)).toMatchObject({ repo: "Example/renamed" });
  expect(f.ledger.next()).toMatchObject({ id: result.run.id, repo: "Example/renamed" });
});
