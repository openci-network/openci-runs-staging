import { createHash } from "node:crypto";

export const DISPATCH_REPO = "openci-network/openci-runs";
export const DAY_MS = 86_400_000;
export type FishJob = {
  id: number; run: number; job: number; state: string; conclusion: string | null;
  runner: string | null; start: number | null; end: number | null;
  seconds: number; charged: number; seller: number; waiting: WaitReason | null;
  /** What its machine costs per second, in uUSD; null while no machine is known. */
  rate: number | null;
};
/** Why a run is not started yet, as fish_orders.capacity_limited keeps it: no machine for it is free, or our own spending limit is reached. */
export const WAITS = { runner: 1, limit: 2 } as const;
export type WaitReason = (typeof WAITS)[keyof typeof WAITS];
/** `rateUusdPerSec`: the highest per-second price among online listings fishbowl could pick for the dispatch repository now; null when none is eligible. */
export type Market = { connected: boolean; jobs: FishJob[]; rateUusdPerSec: number | null };
/** A runner job started with a GitHub just-in-time configuration (POST /api/v1/runner-jobs). `start` and `end` are epoch ms. */
export type RunnerJob = {
  id: string; ref: string | null; status: "starting" | "running" | "done" | "stopped" | "failed";
  runner: string | null; start: number | null; end: number | null; seconds: number; charged: number;
  /** As FishJob.rate. */
  rate: number | null;
};
/**
 * Carries the HTTP status and, when fishbowl sent one, its short error code (`no_capacity_for_size`); neither the
 * request body (the runner configuration) nor the response message is ever repeated.
 */
export class FishbowlError extends Error {
  constructor(readonly status: number, readonly code: string | null = null) {
    super(`fishbowl HTTP ${status}${code ? ` ${code}` : ""}`);
  }
}

const ERROR_CODE = /^[a-z_]{1,40}$/;
/** Only enough of a failed response body to hold fishbowl's short error code is read; whatever remains is cancelled. */
const MAX_ERROR_BODY = 4096;
async function errorCode(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (let read = 0; read < MAX_ERROR_BODY;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      text += decoder.decode(value, { stream: true });
      try {
        JSON.parse(text);
        break;
      } catch {
        // A JSON body may be split across chunks; keep reading until it completes or the cap is hit.
      }
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const body: unknown = JSON.parse(text);
    const code = typeof body === "object" && body !== null && typeof (body as { error?: { code?: unknown } }).error?.code === "string" ? (body as { error: { code: string } }).error.code : null;
    return code && ERROR_CODE.test(code) ? code : null;
  } catch {
    return null;
  }
}
export type SpendPolicy = { daily: number; hourly: number };
/** Boot and cleanup time billed around the job's own seconds. */
export const RESERVE_MARGIN_SEC = 60;
export function spendPolicy(env: Record<string, string | undefined>): SpendPolicy {
  const daily = Number(env.OPENCI_DAILY_UUSD ?? 5_000_000);
  const hourly = Number(env.OPENCI_HOURLY_UUSD ?? 1_800_000);
  if (!Number.isSafeInteger(daily) || daily < 0 || daily > 5_000_000 ||
      !Number.isSafeInteger(hourly) || hourly <= 0 || hourly > 50_000_000) throw new Error("invalid spend policy");
  return { daily, hourly };
}

/**
 * The cost of one job held against the daily cap until its real charge is known: its seconds plus the boot margin at a price per
 * second. Before the order that is the highest price fishbowl could pick; once a machine runs the job, its own price.
 */
export function reservation(jobSeconds: number, rateUusdPerSec: number): number {
  return rateUusdPerSec * (jobSeconds + RESERVE_MARGIN_SEC);
}

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
function uint(n: unknown) {
  if (typeof n === "string" && /^\d+$/.test(n)) n = Number(n);
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("invalid fishbowl integer");
  return n;
}

// The seller's listing never leaves this module: customers see a tier and a short hash.
function neutralRunner(tier: unknown, listing: unknown): string | null {
  return typeof listing === "string" && listing.length
    ? `${tier === "locked" ? "Locked" : "Open"}-${createHash("sha256").update(listing).digest("hex").slice(0, 6)}` : null;
}

const RUNNER_JOB_STATUSES = ["starting", "running", "done", "stopped", "failed"];
const RUNNER_JOB_ID = /^rj_[A-Za-z0-9_-]{16}$/;

function parseRunnerJob(raw: unknown): RunnerJob {
  const v = record(raw) && record(raw.job) ? raw.job : null;
  if (!v || typeof v.id !== "string" || !RUNNER_JOB_ID.test(v.id) || typeof v.status !== "string" || !RUNNER_JOB_STATUSES.includes(v.status) ||
      (v.tier != null && v.tier !== "locked")) throw new Error("unexpected fishbowl runner job");
  const start = v.startedAt == null ? null : uint(v.startedAt);
  const end = v.endedAt == null ? null : uint(v.endedAt);
  if (end !== null && start !== null && end < start) throw new Error("unexpected fishbowl runner job");
  return {
    id: v.id, ref: typeof v.ref === "string" ? v.ref : null, status: v.status as RunnerJob["status"], start, end,
    runner: neutralRunner(v.tier, v.listing), seconds: uint(v.seconds), charged: uint(v.chargedUusd),
    // The price of the session itself, fixed when it started. fishbowl counts whole uUSD per second and shows them per hour.
    rate: typeof v.usdPerHour === "number" && v.usdPerHour >= 0 ? Math.round(v.usdPerHour * 1e6 / 3600) : null,
  };
}

/** fishbowl's words for an order it has not started: the buyer's money, or no machine. */
function waitReason(reason: unknown): WaitReason | null {
  const text = String(reason);
  return /budget|credit/i.test(text) ? WAITS.limit : /capacity|busy|no .*runner|no .*listing/i.test(text) ? WAITS.runner : null;
}

/**
 * A session keeps the price its listing had when it started. The listing's price now may differ, and so what was charged so far
 * counts too: the higher of the two is never too low once a second is charged.
 */
function sessionRate(listed: number | undefined, seconds: number, charged: number): number | null {
  const billed = seconds > 0 ? Math.ceil(charged / seconds) : 0;
  return listed === undefined && billed === 0 ? null : Math.max(listed ?? 0, billed);
}

function parseJob(v: Record<string, unknown>, rates: ReadonlyMap<unknown, number>): FishJob {
  const start = v.runner_started_at == null ? null : uint(v.runner_started_at);
  const end = v.runner_ended_at == null ? null : uint(v.runner_ended_at);
  if (typeof v.status !== "string" || !["queued", "starting", "running", "done", "failed", "refused"].includes(v.status) ||
      (v.tier != null && v.tier !== "open" && v.tier !== "locked") || v.test_only || v.canary || (end && start && end < start)) {
    throw new Error("unexpected fishbowl session");
  }
  const runner = neutralRunner(v.tier, v.listing);
  const seconds = uint(v.seconds), charged = uint(v.charged_uusd);
  return {
    id: uint(v.id), run: uint(v.run_id), job: uint(v.github_job_id), state: v.status,
    conclusion: typeof v.conclusion === "string" ? v.conclusion : null,
    start, end, runner, seconds, charged,
    seller: uint(v.seller_earning_uusd ?? 0), waiting: waitReason(v.reason), rate: sessionRate(rates.get(v.listing), seconds, charged),
  };
}

/** The dispatch repository: production `openci-runs` unless OPENCI_DISPATCH_REPO names a suffixed copy (staging). */
export function dispatchRepoName(env: Record<string, string | undefined>): string {
  const name = env.OPENCI_DISPATCH_REPO ?? "openci-runs";
  if (!/^openci-runs(?:-[a-z0-9]+)?$/.test(name)) throw new Error("invalid OPENCI_DISPATCH_REPO");
  return name;
}

const rateOf = (listing: Record<string, unknown>): number | null => {
  const rate = listing.rate_uusd_per_sec;
  return typeof rate === "number" && Number.isSafeInteger(rate) && rate >= 0 ? rate : null;
};

// Listings that are online, of an eligible tier and within the price ceiling; malformed entries are ignored.
function topRate(runners: unknown, tiers: readonly string[], maxUsdPerHour: number): number | null {
  if (!Array.isArray(runners)) return null;
  let top: number | null = null;
  for (const r of runners) {
    if (!record(r) || r.online !== true || typeof r.tier !== "string" || !tiers.includes(r.tier) ||
        typeof r.usd_per_hour !== "number" || !(r.usd_per_hour <= maxUsdPerHour)) continue;
    const rate = rateOf(r);
    if (rate !== null && (top === null || rate > top)) top = rate;
  }
  return top;
}

export function marketSnapshot(raw: unknown, policy: SpendPolicy, repo = DISPATCH_REPO): Market {
  if (!record(raw) || !Array.isArray(raw.repos) || !Array.isArray(raw.jobs)) throw new Error("invalid fishbowl response");
  const entry = raw.repos.find((r: unknown): r is Record<string, unknown> => record(r) && r.repo === repo && r.private === false &&
    r.status === "active" && r.connected_with === "github_app" && record(r.conditions) &&
    (r.conditions.tier === "open" || r.conditions.tier === "locked") && typeof r.conditions.max_usd_per_hour === "number" &&
    r.conditions.max_usd_per_hour > 0 && Math.round(r.conditions.max_usd_per_hour * 1e6) <= policy.hourly);
  // The repository condition's tier is a floor: "open" admits Open and Locked listings, "locked" only Locked ones.
  const { tier, max_usd_per_hour } = (entry?.conditions ?? {}) as { tier?: string; max_usd_per_hour?: number };
  const rateUusdPerSec = entry ? topRate(raw.runners, tier === "locked" ? ["locked"] : ["open", "locked"], max_usd_per_hour!) : null;
  const rates = new Map<unknown, number>();
  for (const r of Array.isArray(raw.runners) ? raw.runners : []) {
    const rate = record(r) && typeof r.slug === "string" ? rateOf(r) : null;
    if (rate !== null) rates.set(r.slug, rate);
  }
  return { connected: !!entry, jobs: raw.jobs.flatMap((v: unknown) => record(v) && v.repo === repo ? [parseJob(v, rates)] : []), rateUusdPerSec };
}

/** The buyer API origin: production unless OPENCI_FISHBOWL_BASE names another bare https origin (a staging copy). */
export function fishbowlBase(env: Record<string, string | undefined>): string {
  const raw = env.OPENCI_FISHBOWL_BASE ?? "https://fishbowl.run";
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || url.origin !== raw.replace(/\/$/, "")) {
    throw new Error("invalid OPENCI_FISHBOWL_BASE");
  }
  return url.origin;
}

export class Fishbowl {
  readonly #key: string;
  constructor(key: string, readonly policy: SpendPolicy, private base = "https://fishbowl.run", private repo = DISPATCH_REPO) {
    if (!/^fb_[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("invalid buyer credentials");
    this.#key = key;
  }

  private async request(path: string, method: "GET" | "POST", body: unknown = {}, timeoutMs = 8000) {
    const res = await fetch(`${this.base}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${this.#key}`, "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new FishbowlError(res.status, await errorCode(res));
    const data: unknown = await res.json();
    return data;
  }

  async market(): Promise<Market> {
    return marketSnapshot(await this.request("/api/ci", "GET"), this.policy, this.repo);
  }

  /** The highest per-second price of an online Locked listing within this buyer's hourly ceiling: what a runner job could be billed at now. */
  async lockedRate(): Promise<number | null> {
    const data = await this.request("/api/ci", "GET");
    if (!record(data)) throw new Error("invalid fishbowl response");
    return topRate(data.runners, ["locked"], this.policy.hourly / 1e6);
  }

  /** One order by its number. /api/ci lists only the 50 newest of the whole account, so a long job can drop off it while it runs. */
  async order(id: number): Promise<FishJob | null> {
    try {
      const data = await this.request(`/api/ci/jobs/${uint(id)}`, "GET");
      if (!record(data) || !record(data.job)) throw new Error("invalid fishbowl response");
      if (data.job.repo !== this.repo) return null;
      const job = parseJob(data.job, new Map());
      if (job.id !== id) throw new Error("fishbowl answered with another order");
      return job;
    } catch (error) {
      if (error instanceof FishbowlError && error.status === 404) return null;
      throw error;
    }
  }

  async stop(orderId: number): Promise<void> {
    await this.request(`/api/ci/jobs/${uint(orderId)}/stop`, "POST");
  }

  /**
   * Starts the runner on a Locked listing with at least `minVcpu` cores and `minMemoryGiB` memory (the cheapest such) that costs
   * no more than `maxRate` uUSD per second, so that the job cannot cost more than was reserved for it;
   * fishbowl answers 409 `no_capacity_for_size` when no listing that big is online. It answers after the machine is up
   * (up to a minute), and the same `ref` always returns the same job.
   */
  async startRunnerJob(input: { jitconfig: string; ref: string; maxSeconds: number; maxRate: number; minVcpu: number; minMemoryGiB: number }): Promise<RunnerJob> {
    // fishbowl takes only a price above 0; the lowest one it can tell apart lets free listings through and nothing else.
    const maxUsdPerHour = Math.max(input.maxRate * 3600, 1) / 1e6;
    const body = { jitconfig: input.jitconfig, tier: "locked", maxSeconds: input.maxSeconds, ref: input.ref, maxUsdPerHour, minVcpu: input.minVcpu, minMemoryGiB: input.minMemoryGiB };
    return parseRunnerJob(await this.request("/api/v1/runner-jobs", "POST", body, 75_000));
  }

  async runnerJob(id: string): Promise<RunnerJob> {
    if (!RUNNER_JOB_ID.test(id)) throw new Error("invalid runner job id");
    return parseRunnerJob(await this.request(`/api/v1/runner-jobs/${id}`, "GET"));
  }

  /** The newest jobs of this buyer: how a start whose answer was lost is found again by its ref. */
  async runnerJobs(): Promise<RunnerJob[]> {
    const data = await this.request("/api/v1/runner-jobs?limit=100", "GET");
    if (!record(data) || !Array.isArray(data.jobs)) throw new Error("invalid fishbowl response");
    return data.jobs.map((job) => parseRunnerJob({ job }));
  }

  async stopRunnerJob(id: string): Promise<void> {
    if (!RUNNER_JOB_ID.test(id)) throw new Error("invalid runner job id");
    await this.request(`/api/v1/runner-jobs/${id}/stop`, "POST");
  }

  contributions(since: number): Promise<unknown> {
    return this.request(`/api/internal/openci/contributions?since=${uint(since)}`, "GET");
  }
}
