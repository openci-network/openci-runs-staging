import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { loadConfig } from "./config";
import { creditPolicy } from "./credits";
import { openDb } from "./db";
import { FishLedger } from "./fish-ledger";
import { JitStore } from "./jit";
import { JitLedger } from "./jit-pump";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
  OPENCI_CREDIT_BACK_OF_QUEUE: "-500", OPENCI_CREDIT_REFUSE: "-1000",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const sha = (c: string) => c.repeat(40);

// 두 유료 레인(디스패치 FishLedger, JIT JitLedger)이 함께 쓰는 계정 하나와 저장소 하나. 거절선은 -1000, 대기선은 -500 으로 켠다.
function fixture(credits = settings.credits) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const store = new Store(db, { ...settings, credits }, now);
  const fish = new FishLedger(db, store, now);
  const jit = new JitLedger(db, store, new JitStore(db, store, settings, now), now);
  const repo = { id: 11, fullName: "o/r", installationId: 1, defaultBranch: "main" };
  const user = store.upsertUser("owner@example.test", 5001);
  store.enableRepo(repo, user);
  let seq = 0;
  const enqueue = (userId = user) => {
    const r = store.enqueue({ repo: store.getRepo(repo.id)!, sha: sha((seq++).toString(16)), pr: null, userId });
    if (!r.ok) throw new Error(r.message);
    return r.run.id;
  };
  // 같은 계정(설치 77 의 연결 사용자)의 대기 중인 JIT run. 주문 행은 아직 없다.
  const jitRun = () => {
    seq += 1;
    const id = crypto.randomUUID();
    db.query(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
      VALUES (?, ?, 'o/r', ?, ?, 'queued', ?, ?, 'openci-2vcpu', 'jit', 77)`).run(id, repo.id, sha((seq).toString(16)), user, time, 9000 + seq);
    return id;
  };
  const run = (id: string) => db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)!;
  const activeOrder = (runId: string) => db.query(`INSERT INTO fish_orders(run_id, state, requested_at, reserved, timeout_sec, last_seen)
    VALUES (?, 'dispatching', ?, 1, 3600, ?)`).run(runId, time, time);
  const closedOrder = (runId: string, seconds: number) => {
    db.query("INSERT INTO fish_orders(run_id, state, requested_at, finished_at, seconds) VALUES (?, 'closed', ?, ?, ?)")
      .run(runId, time, time, seconds);
    db.query("UPDATE runs SET status = 'passed', finished_at = ? WHERE id = ?").run(time, runId);
  };
  const finishOrder = (runId: string) => db.query("UPDATE fish_orders SET finished_at = ? WHERE run_id = ?").run(time + 5000, runId);
  return { db, store, fish, jit, user, enqueue, jitRun, run, activeOrder, closedOrder, finishOrder };
}

test("an active paid order in one lane keeps both pickers from choosing another run for that account (#118)", () => {
  const jitHolds = fixture();
  const dispatch = jitHolds.enqueue();
  const jit = jitHolds.jitRun();
  jitHolds.activeOrder(jit);
  expect(jitHolds.fish.next()).toBeNull();
  jitHolds.finishOrder(jit);
  expect(jitHolds.fish.next()?.id).toBe(dispatch);

  const dispatchHolds = fixture();
  const ordered = dispatchHolds.enqueue();
  dispatchHolds.activeOrder(ordered);
  const waitingJit = dispatchHolds.jitRun();
  expect(dispatchHolds.jit.next()).toBeNull();
  dispatchHolds.finishOrder(ordered);
  expect(dispatchHolds.jit.next()?.id).toBe(waitingJit);
});

test("a waiting order row that was never requested does not block the other lane (#118)", () => {
  const f = fixture();
  const dispatch = f.enqueue();
  const jit = f.jitRun();
  f.db.query("INSERT INTO fish_orders(run_id, state, capacity_limited) VALUES (?, 'waiting', 1)").run(jit);
  expect(f.fish.next()?.id).toBe(dispatch);
  expect(f.jit.next()?.id).toBe(jit);
});

test("both pickers skip an already queued run once its account is at or below the refusal line (#119)", () => {
  const dispatchLane = fixture();
  const first = dispatchLane.enqueue();
  const second = dispatchLane.enqueue();
  dispatchLane.closedOrder(first, 2000);
  expect(dispatchLane.store.credit(dispatchLane.user)).toMatchObject({ standing: "refused", balance: -2000 });
  expect(dispatchLane.fish.next()).toBeNull();
  expect(dispatchLane.run(second).status).toBe("queued");

  const jitLane = fixture();
  const spent = jitLane.enqueue();
  const waitingJit = jitLane.jitRun();
  jitLane.closedOrder(spent, 2000);
  expect(jitLane.store.credit(jitLane.user)).toMatchObject({ standing: "refused", balance: -2000 });
  expect(jitLane.jit.next()).toBeNull();
  expect(jitLane.run(waitingJit).status).toBe("queued");
});

test("the picker refusal line matches credits.standing: at the line the run waits, one credit above it runs (#119)", () => {
  const atLine = fixture();
  const first = atLine.enqueue();
  const second = atLine.enqueue();
  atLine.closedOrder(first, 1000);
  expect(atLine.store.credit(atLine.user)).toMatchObject({ standing: "refused", balance: -1000 });
  expect(atLine.fish.next()).toBeNull();
  expect(atLine.run(second).status).toBe("queued");

  const aboveLine = fixture();
  const paid = aboveLine.enqueue();
  const queued = aboveLine.enqueue();
  aboveLine.closedOrder(paid, 999);
  expect(aboveLine.store.credit(aboveLine.user)).toMatchObject({ standing: "back", balance: -999 });
  expect(aboveLine.fish.next()?.id).toBe(queued);
  const waitingJit = aboveLine.jitRun();
  expect(aboveLine.jit.next()?.id).toBe(waitingJit);
});

test("by default a deeply negative account is recorded but neither refused nor delayed in either lane (#411)", () => {
  const f = fixture(creditPolicy({}));
  const debtor = f.enqueue();
  f.closedOrder(debtor, 1_000_000);
  expect(f.store.credit(f.user)).toMatchObject({ standing: "ok", balance: -1_000_000, spent: 1_000_000 });
  const waiting = f.enqueue();
  const waitingJit = f.jitRun();
  const fresh = f.store.upsertUser("fresh@example.test", 5002);
  // Both accounts had a turn at the same time, so only debt could put the older run behind.
  f.closedOrder(f.enqueue(fresh), 0);
  f.db.query("UPDATE runs SET created_at = created_at - 1000 WHERE id = ?").run(waitingJit);
  // First in its account's line, so a note could only be about credits.
  f.db.query("UPDATE runs SET created_at = created_at - 2000 WHERE id = ?").run(waiting);
  f.enqueue(fresh);
  const freshJit = f.jitRun();
  f.db.query("UPDATE runs SET user_id = ?, gh_install = 78 WHERE id = ?").run(fresh, freshJit);
  expect(f.fish.next()?.id).toBe(waiting);
  expect(f.jit.next()?.id).toBe(waitingJit);
  expect(f.store.dueChecks(10).find((c) => c.id === waiting)?.note).toBeUndefined();
});

test("the two lanes still take turns for one account (#118)", () => {
  const f = fixture();
  const dispatch = f.enqueue();
  const jit = f.jitRun();
  expect(f.fish.next()?.id).toBe(dispatch);
  expect(f.jit.next()?.id).toBe(jit);
  f.activeOrder(dispatch);
  expect(f.fish.next()).toBeNull();
  expect(f.jit.next()).toBeNull();
  f.finishOrder(dispatch);
  expect(f.jit.next()?.id).toBe(jit);
});
