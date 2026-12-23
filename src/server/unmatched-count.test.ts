// How often an account was shown a result without an order in the last day (#564, #570).
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_UNMATCHED_RESULTS_PER_DAY: "3",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "dummy", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const config = loaded.config;
const NOW = 1_800_000_000_000, HOUR = 3_600_000;

let db: Database;
afterEach(() => db.close());

function fixture() {
  db = openDb(":memory:");
  const store = new Store(db, config, () => NOW);
  const userId = store.upsertUser("u@example.test", 11);
  const otherId = store.upsertUser("o@example.test", 12);
  store.enableRepo({ id: 1, fullName: "o/r", installationId: 1, defaultBranch: "main" }, userId);
  let n = 0;
  const add = (over: { user?: number; status?: string; source?: string | null; order?: string | null; finished?: number | null } = {}) => {
    const id = `run-${++n}`;
    db.query("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, source, created_at) VALUES (?, 1, 'o/r', ?, ?, ?, ?, ?)")
      .run(id, "a".repeat(40), over.user ?? userId, over.status ?? "passed", over.source ?? null, NOW - 48 * HOUR);
    db.query("INSERT INTO fish_orders(run_id, order_id, finished_at, state) VALUES (?, ?, ?, 'done')")
      .run(id, over.order ?? null, over.finished === undefined ? NOW - HOUR : over.finished);
    return id;
  };
  return { store, userId, otherId, add };
}

test("counts only this account's shown results without an order from the last day", () => {
  const { store, userId, otherId, add } = fixture();
  add();
  add({ status: "failed" });
  for (const over of [{ user: otherId }, { status: "error" }, { status: "cancelled" }, { source: "jit" }, { order: "9" }, { finished: NOW - 24 * HOUR }, { finished: null }]) add(over);
  expect(store.unmatchedResultAllowed(userId)).toBe(true);
  add();
  expect(store.unmatchedResultAllowed(userId)).toBe(false);
  expect(store.unmatchedResultAllowed(otherId)).toBe(true);
});

test("the results of a deleted account count for the same GitHub account when it comes back", () => {
  const { store, userId, add } = fixture();
  for (let i = 0; i < 3; i++) add();
  store.deleteUser(userId);
  const back = store.upsertUser("u@example.test", 11);
  expect(store.unmatchedResultAllowed(back)).toBe(false);
  expect(store.unmatchedResultAllowed(store.upsertUser("new@example.test", 13))).toBe(true);
});

test("an account with many old runs is not read through", () => {
  const { store, userId, add } = fixture();
  add();
  const seen: string[] = [];
  const query = db.query.bind(db);
  db.query = ((sql: string) => { seen.push(sql); return query(sql); }) as typeof db.query;
  store.unmatchedResultAllowed(userId);
  db.query = query;
  const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${seen[0]!.replaceAll("?1", "1").replaceAll("?2", "1")}`).all().map((row) => row.detail);
  expect(plan[0]).toStartWith("SEARCH o USING INDEX fish_spend (finished_at>");
  expect(plan.filter((line) => /^SCAN|runs_user/.test(line))).toEqual([]);
});
