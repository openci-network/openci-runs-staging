import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const config = {
  ...loaded.config,
  limits: {
    ...loaded.config.limits,
    accountActive: Infinity,
    accountRunning: Infinity,
    accountPerHour: Infinity,
    accountPerDay: Infinity,
    accountComputeSecPerDay: Infinity,
    repoActive: Infinity,
    repoPerDay: Infinity,
  },
};

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

type Owner = { userId: number; repo: NonNullable<ReturnType<Store["getRepo"]>> };

function fixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  let now = 1_800_000_000_000;
  const store = new Store(db, config, () => now);
  let nextRepo = 1;
  let nextSha = 0;
  const user = (label: string): Owner => {
    const userId = store.upsertUser(`${label}@example.test`, nextRepo);
    const repo = { id: nextRepo, fullName: `o/r${nextRepo}`, installationId: 1, defaultBranch: "main" };
    nextRepo++;
    store.enableRepo(repo, userId);
    return { userId, repo: store.getRepo(repo.id)! };
  };
  const enqueue = (on: Owner, runUserId: number | null, at: number) => {
    now = at;
    const sha = (nextSha++).toString(16).padStart(40, "0");
    const result = store.enqueue({ repo: on.repo, sha, pr: null, userId: runUserId });
    if (!result.ok || !result.created) throw new Error("enqueue failed");
    return result.run;
  };
  return { db, store, user, enqueue };
}

test("list keeps both ownership paths, deduplicates runs, and stays empty for an account with no work", () => {
  const { store, user, enqueue } = fixture();
  const alice = user("alice");
  const bob = user("bob");
  const empty = user("empty");
  const base = 1_800_000_000_000;

  const bothPaths = enqueue(alice, alice.userId, base + 1);
  const repoPath = enqueue(alice, bob.userId, base + 2);
  const userPath = enqueue(bob, alice.userId, base + 3);
  enqueue(bob, bob.userId, base + 4);

  expect(store.list(empty.userId)).toEqual([]);
  const runs = store.list(alice.userId);
  expect(runs.map((run) => run.id)).toEqual([userPath.id, repoPath.id, bothPaths.id]);
  expect(new Set(runs.map((run) => run.id)).size).toBe(3);
});

test("list returns the newest 50 visible runs across both ownership paths in created_at DESC, id order", () => {
  const { store, user, enqueue } = fixture();
  const alice = user("alice");
  const bob = user("bob");
  const base = 1_800_000_000_000;
  const visible = [];
  for (let i = 0; i < 70; i++) {
    const at = base + Math.floor(i / 2) * 1000;
    const run =
      i % 3 === 0 ? enqueue(alice, alice.userId, at)
      : i % 3 === 1 ? enqueue(alice, bob.userId, at)
      : enqueue(bob, alice.userId, at);
    visible.push(run);
  }
  for (let i = 0; i < 5; i++) enqueue(bob, bob.userId, base + i * 1000);

  const expected = [...visible]
    .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 50)
    .map((run) => run.id);
  const actual = store.list(alice.userId);
  expect(actual.map((run) => run.id)).toEqual(expected);
  expect(new Set(actual.map((run) => run.id)).size).toBe(50);
});

test("list query plan does not scan all runs or repos as unrelated history grows", () => {
  const { db, store, user, enqueue } = fixture();
  const empty = user("empty");
  const busy = user("busy");
  const noisy = user("noisy");
  const base = 1_800_000_000_000;
  const busyRun = enqueue(busy, busy.userId, base + 1);
  for (let i = 0; i < 300; i++) enqueue(noisy, noisy.userId, base + 2 + i);

  const captured: string[] = [];
  const tracking = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string, ...args: unknown[]) => {
          captured.push(sql);
          return (target.query as (sql: string, ...params: unknown[]) => unknown)(sql, ...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  const tracked = new Store(tracking, config, () => base);

  expect(tracked.list(empty.userId)).toEqual([]);
  expect(captured).toHaveLength(1);
  const plan = db
    .query<{ detail: string }, [number, number]>("EXPLAIN QUERY PLAN " + captured[0])
    .all(empty.userId, empty.userId)
    .map((row) => row.detail);
  expect(plan.filter((detail) => /^SCAN (runs|repos)\b/.test(detail))).toEqual([]);
  expect(plan.filter((detail) => detail.startsWith("SEARCH runs USING INDEX"))).toHaveLength(2);
  expect(tracked.list(busy.userId).map((run) => run.id)).toEqual([busyRun.id]);
});
