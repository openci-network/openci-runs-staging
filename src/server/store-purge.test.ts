import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const DAY = 86_400_000;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function fixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, settings, () => time);
  const userId = store.upsertUser("owner@example.test", 1);
  store.enableRepo({ id: 1, fullName: "o/r1", installationId: 1, defaultBranch: "main" }, userId);
  const repo = store.getRepo(1);
  if (!repo) throw new Error("fixture repo missing");
  const completeRun = (c: string, log = "done") => {
    const result = store.enqueue({ repo, sha: c.repeat(40), pr: null, userId });
    if (!result.ok || !result.created) throw new Error("enqueue failed");
    const job = store.claim();
    if (job?.id !== result.run.id) throw new Error("claim failed");
    if (store.complete(job.id, job.lease, "passed", log) !== "ok") throw new Error("complete failed");
    return result.run.id;
  };
  return { db, store, completeRun, tick: (ms: number) => (time += ms) };
}

test("purge plans an index search for expired logs instead of scanning retained log-free history", () => {
  const { db, store, tick } = fixture();
  for (let repoId = 2; repoId <= 11; repoId++) {
    const userId = store.upsertUser(`history${repoId}@example.test`, repoId);
    store.enableRepo({ id: repoId, fullName: `o/r${repoId}`, installationId: 1, defaultBranch: "main" }, userId);
    const repo = store.getRepo(repoId);
    if (!repo) throw new Error("history repo missing");
    for (let k = 0; k < 10; k++) {
      if (k > 0) tick(3_700_000);
      const result = store.enqueue({ repo, sha: k.toString().padStart(40, "a"), pr: k + 1, userId });
      if (!result.ok || !result.created) throw new Error("history enqueue failed");
      store.cancelPr(repoId, k + 1);
      store.checkReported(result.run.id, "cancelled", repoId * 10 + k, 0);
    }
  }
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM runs WHERE log IS NOT NULL").get()?.n).toBe(0);
  // Same predicate as Store.purge()'s expired-log update.
  const details = db
    .query<{ detail: string }, [number]>(
      "EXPLAIN QUERY PLAN UPDATE runs SET log = NULL WHERE log IS NOT NULL AND finished_at < ?",
    )
    .all(0)
    .map((row) => row.detail);
  const scans = details.filter((detail) => /\bSCAN runs\b/.test(detail));
  expect(scans).toEqual([]);
  const retention = db
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs' AND sql IS NOT NULL",
    )
    .all()
    .find((index) => index.sql.includes("finished_at") && index.sql.includes("log IS NOT NULL"));
  if (!retention) throw new Error("missing partial log retention index on runs");
  expect(details.some((detail) => detail.includes(`SEARCH runs USING INDEX ${retention.name}`))).toBe(true);
});

test("purge removes logs older than seven days and keeps recent logs", () => {
  const { db, store, completeRun, tick } = fixture();
  const oldId = completeRun("a", "old log");
  tick(8 * DAY);
  const recentId = completeRun("b", "recent log");
  store.purge();
  const logOf = (id: string) =>
    db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(id)?.log;
  expect(logOf(oldId)).toBeNull();
  expect(logOf(recentId)).toBe("recent log");
});

test("cancelPr with a delivery id records the applied delivery as completed", () => {
  const { db, store } = fixture();
  const claimRow = () => db.query<{ id: string }, [string]>("SELECT id FROM delivery_claims WHERE id = ?").get("d-close");
  const deliveryRow = () => db.query<{ received_at: number }, [string]>("SELECT received_at FROM deliveries WHERE id = ?").get("d-close");
  expect(store.claimDelivery("d-close")).toBe("claimed");
  expect(claimRow()).toEqual({ id: "d-close" });
  store.cancelPr(1, 7, "d-close");
  expect(store.claimDelivery("d-close")).toBe("duplicate");
  expect(claimRow()).toBeNull();
  expect(deliveryRow()).toEqual({ received_at: 1_800_000_000_000 });
});

test("purge removes stale deliveries and attempts while keeping recent ones", () => {
  const { db, store, completeRun, tick } = fixture();
  expect(store.claimDelivery("old")).toBe("claimed");
  store.completeDelivery("old");
  const oldRunId = completeRun("a");
  tick(8 * DAY);
  expect(store.claimDelivery("recent")).toBe("claimed");
  store.completeDelivery("recent");
  const recentRunId = completeRun("b");
  store.purge();
  const deliveryExists = (id: string) =>
    db.query<{ one: number }, [string]>("SELECT 1 AS one FROM deliveries WHERE id = ?").get(id) !== null;
  expect(deliveryExists("old")).toBe(false);
  expect(deliveryExists("recent")).toBe(true);
  const attemptRuns = db
    .query<{ run_id: string }, []>("SELECT run_id FROM attempts")
    .all()
    .map((row) => row.run_id);
  expect(attemptRuns).not.toContain(oldRunId);
  expect(attemptRuns).toContain(recentRunId);
});
