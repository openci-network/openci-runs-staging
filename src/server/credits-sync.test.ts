import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { syncContributions } from "./credits";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_FISHBOWL_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

test("two concurrent contribution syncs book the same window once", async () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, loaded.config, () => now);
  const seller = store.upsertUser("Seller@Example.test", 1);
  const hash = new Bun.CryptoHasher("sha256").update("seller@example.test").digest("hex");
  let fetching = 0;
  let release: () => void = () => {};
  const bothFetching = new Promise<void>((resolve) => { release = resolve; });
  const fetchWindow = async (since: number) => {
    fetching += 1;
    if (fetching === 2) release();
    await bothFetching;
    return { since, until: now, sellers: [{ email_sha256: hash, seconds: 400 }] };
  };
  const results = await Promise.all([
    syncContributions(db, fetchWindow, now),
    syncContributions(db, fetchWindow, now),
  ]);
  expect(results.map((result) => result.credited).sort((a, b) => a - b)).toEqual([0, 400]);
  expect(db.query<{ seconds: number }, []>("SELECT seconds FROM credit_contributions").all()).toEqual([{ seconds: 400 }]);
  expect(store.credit(seller)).toMatchObject({ earned: 400, balance: 400 });
});
