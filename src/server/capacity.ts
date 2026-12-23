import type { Database } from "bun:sqlite";

const DAY_MS = 86_400_000;
const TTL_MS = 600_000;
const MARKET = "https://fishbowl.run/api/market";
const ACTIVITY = "https://fishbowl.run/api/market/activity";

/** Pool totals from the public market plus OpenCI's own start wait. Only aggregates leave this module, never runner or supplier names. */
export type Capacity = {
  runnersOnline: number;
  vcpu: number;
  memoryGib: number;
  runningNow: number;
  buildsToday: number;
  buildsTodayAtLeast: boolean;
  avgStartWaitSec: number | null;
  waitSamples: number;
  /** Start of the newest job in the public feed: a real value that moves even while the pool itself is unchanged. */
  lastJobAt: number | null;
  /** When OpenCI saw runners, vCPU or memory change between two reads; null until a change has been seen since start. */
  supplyChangedAt: number | null;
  asOf: number;
};

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const count = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);

export function summarize(market: unknown, feed: unknown, waits: { seconds: number }[], now: number): Capacity {
  if (!record(market) || !Array.isArray(market.runners) || !record(feed) || !Array.isArray(feed.recent)) {
    throw new Error("invalid market response");
  }
  // status: online | wakeable (asleep, woken on order) | offline. Markets without the field count every listing.
  const runners = market.runners.filter((r): r is Record<string, unknown> => record(r) && !r.test_only && r.status !== "offline");
  const slots = (r: Record<string, unknown>) => Math.max(1, Math.floor(count(r.capacity)));
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const total = waits.reduce((sum, w) => sum + w.seconds, 0);
  // A future-started feed entry would otherwise count in today while `lastJobAt` ignores it; today is the part of starts inside this UTC day.
  const starts = feed.recent.map((j) => (record(j) ? count(j.started_at) : 0)).filter((t) => t > 0 && t <= now);
  const today = starts.filter((t) => t >= dayStart);
  return {
    runnersOnline: runners.length,
    vcpu: runners.reduce((sum, r) => sum + count(r.vcpu) * slots(r), 0),
    memoryGib: runners.reduce((sum, r) => sum + count(r.memory_gib) * slots(r), 0),
    runningNow: Math.floor(count(feed.running_now)),
    buildsToday: today.length,
    // The public feed lists a fixed number of recent jobs; when all of them are from today the real count may be higher.
    buildsTodayAtLeast: today.length > 0 && today.length === feed.recent.length,
    avgStartWaitSec: waits.length ? Math.round(total / waits.length) : null,
    waitSamples: waits.length,
    lastJobAt: starts.length ? Math.max(...starts) : null,
    supplyChangedAt: null,
    asOf: now,
  };
}

/** Seconds between OpenCI ordering a run and a seller runner confirming its start, for orders started in the last 24 hours. */
export function startWaits(db: Database, now: number): { seconds: number }[] {
  return db.query<{ seconds: number }, [number, number]>(`SELECT (started_at - requested_at) / 1000.0 AS seconds FROM fish_orders
    WHERE requested_at IS NOT NULL AND started_at IS NOT NULL AND started_at >= requested_at AND started_at >= ? AND started_at <= ?`)
    .all(now - DAY_MS, now);
}

export function capacityFeed(db: Database, now: () => number, fetchFn: typeof fetch = fetch) {
  let cached: Capacity | null = null;
  let pending: Promise<Capacity> | null = null;
  const get = async (url: string) => {
    const res = await fetchFn(url, { redirect: "error", signal: AbortSignal.timeout(8000), headers: { Accept: "application/json" } });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`market HTTP ${res.status}`);
    }
    return res.json() as Promise<unknown>;
  };
  return async (): Promise<Capacity> => {
    if (cached && now() - cached.asOf < TTL_MS) return cached;
    pending ??= Promise.all([get(MARKET), get(ACTIVITY)])
      .then(([market, feed]) => {
        const next = summarize(market, feed, startWaits(db, now()), now());
        const supply = (c: Capacity) => `${c.runnersOnline}/${c.vcpu}/${c.memoryGib}`;
        next.supplyChangedAt = cached && supply(cached) !== supply(next) ? next.asOf : (cached?.supplyChangedAt ?? null);
        return (cached = next);
      })
      .finally(() => { pending = null; });
    return pending;
  };
}
