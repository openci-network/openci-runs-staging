import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { activity } from "./activity";
import { createApp } from "./app";
import { DEFAULT_LIMITS, type Config } from "./config";
import { openDb } from "./db";

const SEC = 1000;
const MIDNIGHT = Date.UTC(2026, 0, 2);
const NOW = MIDNIGHT + 10 * SEC;

let db: Database;
let counter = 0;

beforeEach(() => {
  db = openDb(":memory:");
  counter = 0;
});

afterEach(() => db.close());

function seedRunning(startedAt: number, lastSeen: number): string {
  counter += 1;
  const id = `run-${counter}`;
  const sha = counter.toString(16).padStart(40, "0");
  db.query(
    "INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, updated_at) VALUES (1, 'acme/app', 1, 'main', 1, 0) ON CONFLICT(id) DO NOTHING",
  ).run();
  db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, status, created_at) VALUES (?, 1, 'acme/app', ?, 1, 'running', 0)").run(
    id,
    sha,
  );
  db.query(
    "INSERT INTO fish_orders(run_id, order_id, state, runner, started_at, finished_at, seconds, capacity_limited, public_until, last_seen) VALUES (?, ?, 'running', 'Open-0a1b2c', ?, NULL, NULL, 0, ?, ?)",
  ).run(id, `ord-${id}`, startedAt, NOW + 60 * SEC, lastSeen);
  return id;
}

function fishbowlConfig(): Config {
  return {
    port: 0,
    origin: "https://openci.test",
    dbPath: ":memory:",
    allowlist: new Set<string>(),
    workerToken: "w".repeat(40),
    github: {
      appId: "1",
      clientId: "c",
      clientSecret: "client-secret-value",
      privateKey: "k",
      slug: "openci",
      webhookSecret: "hook-secret-for-tests",
    },
    publicRepos: true,
    fishbowlOnly: true,
    stopFile: null,
    limits: DEFAULT_LIMITS,
    jobTimeoutSec: 600,
    leaseTtlMs: 60_000,
    sessionTtlMs: 8 * 3600_000,
  };
}

describe("activity across UTC midnight", () => {
  test("counts a fresh running job observed before midnight after UTC midnight", () => {
    seedRunning(MIDNIGHT - 20 * SEC, MIDNIGHT - 5 * SEC);
    const result = activity(db, NOW);
    expect(result.runningNow).toBe(1);
    expect(result.secondsToday).toBe(0);
    expect(result.recent).toMatchObject([{ status: "running" }]);
  });

  test("still excludes stale running jobs after UTC midnight", () => {
    seedRunning(MIDNIGHT - 60 * SEC, NOW - 31 * SEC);
    expect(activity(db, NOW)).toMatchObject({ runningNow: 0, secondsToday: 0, recent: [] });
  });

  test("clips a midnight-straddling run's secondsToday to UTC midnight", () => {
    seedRunning(MIDNIGHT - 20 * SEC, MIDNIGHT + 5 * SEC);
    expect(activity(db, NOW)).toMatchObject({ runningNow: 1, secondsToday: 5, recent: [{ seconds: 25 }] });
  });

  test("reports workerOnline in fishbowl-only mode for a fresh pre-midnight run", async () => {
    seedRunning(MIDNIGHT - 20 * SEC, MIDNIGHT - 5 * SEC);
    const app = createApp({ config: fishbowlConfig(), db, github: null, now: () => NOW });
    const me = (await (await app.fetch(new Request("https://openci.test/api/me"))).json()) as { workerOnline: boolean };
    const live = (await (await app.fetch(new Request("https://openci.test/api/activity"))).json()) as { runningNow: number };
    expect(me.workerOnline).toBe(true);
    expect(live.runningNow).toBe(1);
  });
});
