import { readFileSync } from "node:fs";
import { creditPolicy, type CreditPolicy } from "./credits";

// Infinity는 "제한 없음"이다. 공개 저장소 모드가 아니면 아래 세 항목은 꺼져 있다.
export type Limits = {
  accountActive: number;
  accountRunning: number;
  accountPerHour: number;
  accountPerDay: number;
  accountComputeSecPerDay: number;
  repoActive: number;
  repoPerDay: number;
  submitPerMinute: number;
};

export type Config = {
  port: number;
  origin: string;
  dbPath: string;
  allowlist: ReadonlySet<string>;
  workerToken: string;
  github: {
    appId: string;
    clientId: string;
    clientSecret: string;
    privateKey: string;
    slug: string;
    webhookSecret: string;
  };
  // 선택 사항인 두 번째 GitHub 앱(OpenCI Runners). 없으면 runs-on 라벨 경로가 꺼진다.
  // 러너 그룹은 조직마다 앱이 'OpenCI'(선택한 저장소만·공개 허용)를 찾거나 만든다. 그래서 설정에 그룹 번호가 없다.
  runners?: { appId: string; privateKey: string; webhookSecret: string; slug: string } | null;
  publicRepos: boolean;
  fishbowlOnly?: boolean;
  stopFile: string | null;
  limits: Limits;
  credits?: CreditPolicy;
  jobTimeoutSec: number;
  // 디스패치 레인 수: 동시에 발주해 둘 수 있는 미완료 주문의 최대 개수(전체 합). 없으면 DEFAULT_DISPATCH_LANES.
  dispatchLanes?: number;
  // 주문 없이 끝난 job의 결과(요금 0)를 한 계정에 24시간 동안 보여 주는 횟수. 없으면 DEFAULT_UNMATCHED_RESULTS.
  unmatchedResultsPerDay?: number;
  // 사용자별 동시 점유 한도 예외(user id -> 개수). 목록에 없는 사용자는 DEFAULT_USER_CONCURRENCY.
  userConcurrency?: ReadonlyMap<number, number>;
  // 병렬 작업을 켤 저장소(owner/name, 소문자). 비어 있으면 꺼짐.
  parallelRepos?: ReadonlySet<string>;
  // 계정당 동시 작업 한도. 없으면 DEFAULT_PARALLEL_ACCOUNT_JOBS.
  parallelAccountJobs?: number;
  leaseTtlMs: number;
  sessionTtlMs: number;
};

export const DEFAULT_LIMITS: Limits = {
  accountActive: 2,
  accountRunning: Infinity,
  accountPerHour: 10,
  accountPerDay: 30,
  accountComputeSecPerDay: Infinity,
  repoActive: 3,
  repoPerDay: 60,
  submitPerMinute: Infinity,
};

/** Unfinished runs an account may have. They wait in line; one past this is refused with its reason. */
export const MAX_WAITING = 200;

// OPENCI_PUBLIC_REPOS=1 한도: 계정당 동시 실행 1(대기열 공정성)과 끝없이 쌓이지 않게 하는 대기 상한만 남기고 횟수·하루 시간 한도는 띈다(사장님 #5372).
// 돈 상한은 fishbowl 하루 지출(spendPolicy)이 따로 지킨다.
export const PUBLIC_LIMITS: Limits = {
  accountActive: MAX_WAITING,
  accountRunning: 1,
  accountPerHour: Infinity,
  accountPerDay: Infinity,
  accountComputeSecPerDay: Infinity,
  repoActive: Infinity,
  repoPerDay: Infinity,
  submitPerMinute: Infinity,
};

export const MAX_JOB_TIMEOUT_SEC = 600;
export const DEFAULT_DISPATCH_LANES = 3;
export const DEFAULT_PARALLEL_DISPATCH_LANES = 7;
/** fishbowl lists only the 50 newest orders of the account. Orders sent in one tick must all be on that list once, or their numbers are never learned; runs-on orders share it. */
export const MAX_DISPATCH_LANES = 40;
export const DEFAULT_USER_CONCURRENCY = 1;
export const DEFAULT_UNMATCHED_RESULTS = 3;
export const DEFAULT_PARALLEL_ACCOUNT_JOBS = 4;
export const PUBLIC_JOB_TIMEOUT_SEC = 10800;

export const REPO_FULL_NAME = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

// 항목은 `owner/name` 또는 `owner/name:go`. 승인된 템플릿은 go 하나뿐이다.
export function parseAllowlist(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const [name, template, extra] = entry.split(":");
    if (extra !== undefined || (template !== undefined && template !== "go") || !REPO_FULL_NAME.test(name)) {
      throw new Error(`OPENCI_ALLOWLIST entry is invalid: ${entry}`);
    }
    out.add(name.toLowerCase());
  }
  return out;
}

// 항목은 `사용자id:개수`(예: `4:3`). 비어 있으면 예외 없음. 중복·0·범위 밖은 오타이므로 시작하지 않는다.
export function parseUserConcurrency(raw: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const match = /^([1-9]\d*):([1-9]\d*)$/.exec(entry);
    const user = Number(match?.[1]);
    const limit = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(user) || limit > MAX_DISPATCH_LANES || out.has(user)) {
      throw new Error(`OPENCI_USER_CONCURRENCY entry is invalid: ${entry}`);
    }
    out.set(user, limit);
  }
  return out;
}

// 항목은 `owner/name`(쉼표 구분). 비어 있으면 꺼짐. 형식이 틀린 항목은 오타이므로 시작하지 않는다.
export function parseParallelRepos(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    if (!REPO_FULL_NAME.test(entry)) throw new Error(`OPENCI_PARALLEL_REPOS entry is invalid: ${entry}`);
    out.add(entry.toLowerCase());
  }
  return out;
}

function parallelAccountJobs(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_PARALLEL_ACCOUNT_JOBS;
  if (!/^\d+$/.test(raw)) throw new Error(`OPENCI_PARALLEL_ACCOUNT_JOBS must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  const jobs = Number(raw);
  if (jobs < 1 || jobs > MAX_DISPATCH_LANES) throw new Error(`OPENCI_PARALLEL_ACCOUNT_JOBS must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  return jobs;
}

function dispatchLanes(raw: string | undefined, parallel: boolean): number {
  if (raw === undefined || raw === "") return parallel ? DEFAULT_PARALLEL_DISPATCH_LANES : DEFAULT_DISPATCH_LANES;
  const lanes = Number(raw);
  if (!/^\d+$/.test(raw) || lanes < 1 || lanes > MAX_DISPATCH_LANES) {
    throw new Error(`OPENCI_DISPATCH_LANES must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  }
  return lanes;
}

function unmatchedResults(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_UNMATCHED_RESULTS;
  if (!/^\d{1,4}$/.test(raw)) throw new Error("OPENCI_UNMATCHED_RESULTS_PER_DAY must be an integer from 0 to 9999");
  return Number(raw);
}

// 비밀값은 NAME_FILE(파일 경로)을 우선하고 없을 때만 NAME 환경변수를 쓴다.
function secret(env: Record<string, string | undefined>, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").replace(/\r?\n$/, "");
  return env[name] || undefined;
}

// 정확히 "1"만 켠다. 비었거나 "0"이면 닫힘이고, 그 밖의 값은 오타이므로 시작하지 않는다.
function optIn(env: Record<string, string | undefined>, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${name} must be 1 or 0`);
}

export type ConfigResult =
  | { ok: true; config: Config }
  | { ok: false; missing: string[] };

export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const publicRepos = optIn(env, "OPENCI_PUBLIC_REPOS");
  const values = {
    origin: env.OPENCI_ORIGIN,
    allowlist: env.OPENCI_ALLOWLIST,
    workerToken: secret(env, "OPENCI_WORKER_TOKEN"),
    appId: env.GITHUB_APP_ID,
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: secret(env, "GITHUB_CLIENT_SECRET"),
    privateKey: secret(env, "GITHUB_PRIVATE_KEY"),
    slug: env.GITHUB_APP_SLUG,
    webhookSecret: secret(env, "GITHUB_WEBHOOK_SECRET"),
  };
  const names: Record<keyof typeof values, string> = {
    origin: "OPENCI_ORIGIN",
    allowlist: "OPENCI_ALLOWLIST",
    workerToken: "OPENCI_WORKER_TOKEN(_FILE)",
    appId: "GITHUB_APP_ID",
    clientId: "GITHUB_CLIENT_ID",
    clientSecret: "GITHUB_CLIENT_SECRET(_FILE)",
    privateKey: "GITHUB_PRIVATE_KEY(_FILE)",
    slug: "GITHUB_APP_SLUG",
    webhookSecret: "GITHUB_WEBHOOK_SECRET(_FILE)",
  };
  const missing = (Object.keys(values) as (keyof typeof values)[])
    .filter((key) => !values[key] && !(key === "allowlist" && publicRepos))
    .map((key) => names[key]);
  const runnerValues = {
    appId: env.OPENCI_RUNNERS_APP_ID,
    privateKey: secret(env, "OPENCI_RUNNERS_PRIVATE_KEY"),
    webhookSecret: secret(env, "OPENCI_RUNNERS_WEBHOOK_SECRET"),
    slug: env.OPENCI_RUNNERS_SLUG,
  };
  const runnerNames: Record<keyof typeof runnerValues, string> = {
    appId: "OPENCI_RUNNERS_APP_ID",
    privateKey: "OPENCI_RUNNERS_PRIVATE_KEY(_FILE)",
    webhookSecret: "OPENCI_RUNNERS_WEBHOOK_SECRET(_FILE)",
    slug: "OPENCI_RUNNERS_SLUG",
  };
  const runnerKeys = Object.keys(runnerValues) as (keyof typeof runnerValues)[];
  // 네 값은 함께 있거나 함께 없어야 한다. 일부만 있으면 오타이므로 시작하지 않는다.
  if (runnerKeys.some((key) => runnerValues[key])) missing.push(...runnerKeys.filter((key) => !runnerValues[key]).map((key) => runnerNames[key]));
  if (missing.length) return { ok: false, missing };

  const origin = new URL(values.origin!).origin;
  const workerToken = values.workerToken!;
  if (workerToken.length < 32) throw new Error("OPENCI_WORKER_TOKEN must be at least 32 characters");
  const port = Number(env.OPENCI_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OPENCI_PORT is invalid");
  const parallelRepos = parseParallelRepos(env.OPENCI_PARALLEL_REPOS ?? "");
  const lanes = dispatchLanes(env.OPENCI_DISPATCH_LANES, parallelRepos.size > 0);
  const userConcurrency = parseUserConcurrency(env.OPENCI_USER_CONCURRENCY ?? "");

  return {
    ok: true,
    config: {
      port,
      origin,
      dbPath: env.OPENCI_DB || "data/openci.sqlite",
      allowlist: parseAllowlist(values.allowlist ?? ""),
      workerToken,
      github: {
        appId: values.appId!,
        clientId: values.clientId!,
        clientSecret: values.clientSecret!,
        privateKey: values.privateKey!,
        slug: values.slug!,
        webhookSecret: values.webhookSecret!,
      },
      runners: runnerKeys.every((key) => runnerValues[key])
        ? { appId: runnerValues.appId!, privateKey: runnerValues.privateKey!, webhookSecret: runnerValues.webhookSecret!, slug: runnerValues.slug! }
        : null,
      publicRepos,
      fishbowlOnly: optIn(env, "OPENCI_FISHBOWL_ONLY"),
      stopFile: env.OPENCI_STOP_FILE || null,
      limits: publicRepos ? PUBLIC_LIMITS : DEFAULT_LIMITS,
      credits: creditPolicy(env),
      jobTimeoutSec: publicRepos ? PUBLIC_JOB_TIMEOUT_SEC : MAX_JOB_TIMEOUT_SEC,
      dispatchLanes: lanes,
      unmatchedResultsPerDay: unmatchedResults(env.OPENCI_UNMATCHED_RESULTS_PER_DAY),
      userConcurrency,
      parallelRepos,
      parallelAccountJobs: parallelAccountJobs(env.OPENCI_PARALLEL_ACCOUNT_JOBS),
      leaseTtlMs: 60_000,
      sessionTtlMs: 8 * 3600_000,
    },
  };
}
