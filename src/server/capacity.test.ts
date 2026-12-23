import { expect, test } from "bun:test";
import { capacityFeed, startWaits, summarize } from "./capacity";
import { openDb } from "./db";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const runner = (over: Record<string, unknown> = {}) => ({ name: "seller-box", provider: "secret-cloud", vcpu: 2, memory_gib: 4, capacity: 1, test_only: 0, ...over });
const job = (started_at: number) => ({ repo: null, runner: "seller-box", started_at, seconds: 10 });

test("totals count real listings and slots, skip test-only ones and expose no names", () => {
  const market = { runners: [runner(), runner({ vcpu: 4, memory_gib: 8, capacity: 2 }), runner({ test_only: 1, vcpu: 64 })] };
  const feed = { running_now: 1, recent: [job(NOW - 1000), job(NOW - 86_400_000)] };
  const c = summarize(market, feed, [{ seconds: 3 }, { seconds: 6 }], NOW);
  expect(c).toEqual({ runnersOnline: 2, vcpu: 10, memoryGib: 20, runningNow: 1, buildsToday: 1, buildsTodayAtLeast: false,
    avgStartWaitSec: 5, waitSamples: 2, lastJobAt: NOW - 1000, supplyChangedAt: null, asOf: NOW });
  expect(JSON.stringify(c)).not.toMatch(/seller-box|secret-cloud/);
});

test("offline listings are not counted; wakeable ones are", () => {
  const market = { runners: [runner({ status: "online" }), runner({ status: "wakeable", vcpu: 4 }), runner({ status: "offline", vcpu: 8 })] };
  expect(summarize(market, { running_now: 0, recent: [] }, [], NOW)).toMatchObject({ runnersOnline: 2, vcpu: 6 });
});

test("a feed made only of today's jobs is a lower bound, and no orders means no wait figure", () => {
  const c = summarize({ runners: [] }, { running_now: 0, recent: [job(NOW - 1), job(NOW - 2)] }, [], NOW);
  expect(c).toMatchObject({ runnersOnline: 0, vcpu: 0, buildsToday: 2, buildsTodayAtLeast: true, avgStartWaitSec: null, lastJobAt: NOW - 1 });
  expect(summarize({ runners: [] }, { running_now: 0, recent: [] }, [], NOW).lastJobAt).toBeNull();
  expect(() => summarize({}, { recent: [] }, [], NOW)).toThrow("invalid market response");
});

test("a feed job that starts after now is not today's build and does not move the newest start", () => {
  const c = summarize({ runners: [] }, { running_now: 0, recent: [job(NOW + 5000)] }, [], NOW);
  expect(c).toMatchObject({ buildsToday: 0, buildsTodayAtLeast: false, lastJobAt: null });
  const mixed = summarize({ runners: [] }, { running_now: 0, recent: [job(NOW - 1000), job(NOW + 5000)] }, [], NOW);
  expect(mixed).toMatchObject({ buildsToday: 1, buildsTodayAtLeast: false, lastJobAt: NOW - 1000 });
});

test("start waits ignore orders whose start time is still in the future", () => {
  const db = openDb(":memory:");
  db.query("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'a/b', 1, 'main', 0)").run();
  for (const [id, requested, started] of [
    ["a", NOW - 20_000, NOW - 12_000],
    ["b", NOW - 20_000, NOW + 5000],
    ["c", NOW - 2 * 86_400_000, NOW - 86_400_001],
  ] as const) {
    db.query("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES (?, 1, 'a/b', ?, 'passed', 0)").run(id, id.repeat(40));
    db.query("INSERT INTO fish_orders(run_id, state, requested_at, started_at) VALUES (?, 'closed', ?, ?)").run(id, requested, started);
  }
  expect(startWaits(db, NOW)).toEqual([{ seconds: 8 }]);
  db.close();
});

test("the market is read at most once every ten minutes and waits come from OpenCI's own orders", async () => {
  const db = openDb(":memory:");
  db.query("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'a/b', 1, 'main', 0)").run();
  db.query("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('r', 1, 'a/b', ?, 'passed', 0)").run("a".repeat(40));
  db.query("INSERT INTO fish_orders(run_id, state, requested_at, started_at) VALUES ('r', 'closed', ?, ?)").run(NOW - 20_000, NOW - 12_000);
  let time = NOW;
  const urls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return Response.json(String(url).endsWith("/activity") ? { running_now: 0, recent: [] } : { runners: [runner()] });
  }) as typeof fetch;
  const get = capacityFeed(db, () => time, fetchFn);
  expect(await get()).toMatchObject({ runnersOnline: 1, avgStartWaitSec: 8, waitSamples: 1 });
  time += 599_000;
  await get();
  expect(urls).toHaveLength(2);
  time += 2_000;
  await get();
  expect(urls).toHaveLength(4);
  db.close();
});

test("supply change time is only reported once a change is actually seen between reads", async () => {
  const db = openDb(":memory:");
  let time = NOW;
  let runners = [runner()];
  const fetchFn = (async (url: string | URL | Request) =>
    Response.json(String(url).endsWith("/activity") ? { running_now: 0, recent: [] } : { runners })) as typeof fetch;
  const get = capacityFeed(db, () => time, fetchFn);
  expect((await get()).supplyChangedAt).toBeNull();
  time += 600_000;
  expect((await get()).supplyChangedAt).toBeNull();
  runners = [runner(), runner({ vcpu: 4 })];
  time += 600_000;
  expect(await get()).toMatchObject({ runnersOnline: 2, vcpu: 6, supplyChangedAt: time });
  const changed = time;
  time += 600_000;
  expect((await get()).supplyChangedAt).toBe(changed);
  db.close();
});

test("a failed market response cancels its body before throwing", async () => {
  const streams: { cancelled: boolean; sent: boolean }[] = [];
  const db = openDb(":memory:");
  const fetchFn = (async () => {
    const state = { cancelled: false, sent: false };
    streams.push(state);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!state.sent) {
          state.sent = true;
          controller.enqueue(new TextEncoder().encode('{"message":"server error"}'));
        }
      },
      cancel() { state.cancelled = true; },
    });
    return new Response(stream, { status: 502 });
  }) as unknown as typeof fetch;
  const get = capacityFeed(db, () => NOW, fetchFn);
  await expect(get()).rejects.toThrow("market HTTP 502");
  expect(streams).toHaveLength(2);
  expect(streams.every((s) => s.cancelled)).toBe(true);
  db.close();
});
