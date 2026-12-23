import type { Database, Statement } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { REPO_FULL_NAME, DEFAULT_DISPATCH_LANES, DEFAULT_PARALLEL_ACCOUNT_JOBS, DEFAULT_UNMATCHED_RESULTS, DEFAULT_USER_CONCURRENCY, type Config } from "./config";
import { sanitizeLog } from "./sanitize";
import { randomToken } from "./sessions";
import { closeNote, closeReason, closeReasonText, errorReason, isDiskShortage, isNoTests, NEEDS_MORE_MEMORY, noTestsNote, runCoverage, withScope, scopeNote, skippedSecretsNote } from "./activity";
import { account, balanceSql, chargedSql, creditNote, DEBT_LOG, DEFAULT_CREDIT_POLICY, standing } from "./credits";
import type { CheckNote, CheckStage, Repository, Run, RunStatus } from "./types";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const LOG_RETENTION_MS = 7 * DAY;
// 삭제한 계정의 빚을 GitHub 계정 번호로 보관하는 기간. 개인정보 안내(site/text)와 같아야 한다.
const DEBT_RETENTION_MS = 90 * DAY;
const DEADLINE_GRACE_MS = 30_000;
// 발주했고 아직 정산되지 않은 주문. 초와 청구 여부가 더 바뀔 수 있다.
const openOrderSql = (run: string) => `EXISTS (SELECT 1 FROM fish_orders o WHERE o.run_id = ${run} AND o.requested_at IS NOT NULL AND o.finished_at IS NULL)`;
// 주문 없이 끝났는데 결과를 보여 준 디스패치 run(FishLedger.finishUnmatched). 요금이 0이라 최근 것의 횟수를 제한한다.
// 셀 때, 삭제한 계정의 기록을 남길 때, 그 기록을 지울 때 모두 이 조건을 써야 세는 run 이 빠지지 않는다.
const unmatchedSql = (since: string) => `(u.source IS NULL OR u.source = 'job') AND u.status IN ('passed', 'failed') AND +o.order_id IS NULL AND o.finished_at > ${since}`;
const unmatchedResultSql = (run: string, since: string) => `EXISTS (SELECT 1 FROM runs u JOIN fish_orders o ON o.run_id = u.id WHERE u.id = ${run} AND ${unmatchedSql(since)})`;
// 사용자 ?1 의 GitHub 계정이 이전에 삭제한 계정에서 남긴 run.
const deletedRunsSql = (user: string) => `SELECT l.run_id FROM deleted_runs l JOIN users a ON a.github_id = l.github_id WHERE a.id = ${user}`;
const DELETED_RUNS = deletedRunsSql("?1");
// Rolling-day compute used by the account expression (or accounts deleted earlier by that GitHub account), in ms.
const usedComputeMsSql = (user: string) => `(SELECT COALESCE(SUM(MAX(0, MIN(COALESCE(ended_at, started_at + limit_ms), started_at + limit_ms, $now) - MAX(started_at, $since))), 0)
  FROM attempts WHERE (user_id = ${user} OR run_id IN (${deletedRunsSql(user)})) AND started_at + limit_ms > $since)`;
const EMPTY_REPOS: ReadonlySet<string> = new Set();
const MAX_ATTEMPTS = 2;
const MAX_CHECK_TRIES = 10;
const checkDelay = (tries: number) => Math.min(600_000, 15_000 * 2 ** tries);
const CANCEL_ACTIVE = `status = 'cancelled',
  finished_at = CASE WHEN status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1
    THEN lease_expires_at ELSE ?1 END,
  lease_hash = NULL, lease_expires_at = NULL, deadline_at = NULL`;

export type RepoRow = {
  id: number;
  full_name: string;
  installation_id: number;
  default_branch: string;
  enabled: number;
  enabled_by: number | null;
};

type PullRequestTimes = { opened_at: number | null; opened_sha: string | null; closed_at: number | null };
type PullRequestGateRow = {
  closed: number;
  generation: number;
};

type RunRow = {
  id: string;
  repo_id: number;
  repo: string;
  sha: string;
  ref: string | null;
  pr: number | null;
  user_id: number | null;
  status: RunStatus;
  attempts: number;
  lease_hash: string | null;
  lease_expires_at: number | null;
  deadline_at: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  log: string | null;
  check_id: number | null;
  check_stage: CheckStage | null;
  check_tries: number;
  gh_job_id: number | null;
  runner_label: string | null;
  source: string | null;
  command: string | null;
  billed_seconds?: number;
  repo_bigger?: number;
  close_reason?: string | null;
};

// Customer-billed seconds for a run: charged normally unless it ended in error, where only a signed verdict/limit or a
// bigger-runner disk-shortage report (fish_orders.disk_billed) keeps the seconds billed.
const billedSecondsSql = (alias: string) => `COALESCE((SELECT o.seconds FROM fish_orders o WHERE o.run_id=${alias}.id
  AND o.seconds > 0 AND (${alias}.status <> 'error' OR o.tests_ran = 1 OR o.disk_billed = 1)), 0)`;
// Whether any run of this run's repository has already switched the repository to the bigger runner, where the next shortage is
// charged. Not for a run that was not sent as public: its shortages are never charged.
const repoBiggerSql = (alias: string) => `EXISTS (SELECT 1 FROM fish_orders x CROSS JOIN runs xr ON xr.id = x.run_id
  WHERE x.needs_bigger = 1 AND xr.repo_id = ${alias}.repo_id)
  AND NOT EXISTS (SELECT 1 FROM fish_orders np WHERE np.run_id = ${alias}.id AND np.not_public = 1)`;

export type Job = { id: string; lease: string; repo: string; sha: string; timeoutSec: number };
export type WorkerOutcome = "passed" | "failed" | "error";
export type EnqueueResult =
  | { ok: true; run: Run; created: boolean }
  | { ok: false; reason: "quota" | "debt" | "closed" | "conflict" | "stale" | "disabled" | "renamed"; message: string };
export type LeaseResult = "ok" | "conflict";
export type EnableRepoResult = "enabled" | "revoked" | "user-missing" | "unordered" | "rejected";
export type AdoptNameResult = "ok" | "rejected" | "unordered";
export type DeliveryClaim = "claimed" | "duplicate" | "inflight";

const STAGE_FOR_STATUS: Record<RunStatus, CheckStage> = {
  queued: "queued",
  running: "in_progress",
  passed: "success",
  failed: "failure",
  cancelled: "cancelled",
  error: "neutral",
};

export const STAGE_CASE = `CASE runs.status WHEN 'queued' THEN 'queued' WHEN 'running' THEN 'in_progress' WHEN 'passed' THEN 'success' WHEN 'failed' THEN 'failure' WHEN 'cancelled' THEN 'cancelled' ELSE 'neutral' END`;

/** 체크 하나를 맡은 서버만 GitHub 에 보내는 시간. 요청 하나는 10초에 끊기고, 한 번에 보통 4~5개, 같은 커밋의 체크가 1000개일 때 14개쯤 보낸다. */
export const CHECK_LEASE_MS = 150_000;

// 체크 재시도 예산(check_tries·check_next_at)은 지금 단계의 것이다. 두 갈래 모두 예산과 백오프를 지킨다: 아직 보내지 않은
// 단계(왼쪽)와 이미 보낸 뒤 실패가 남은 단계(오른쪽)다. 정착했거나 이미 보낸 단계는 다시 보내지 않는다.
const closeReasonSql = "(SELECT o.close_reason FROM fish_orders o WHERE o.run_id = runs.id)";
export const DUE_CHECKS_SQL = `SELECT runs.*, runs.id AS run_id, ${balanceSql("runs.user_id")} AS balance, ${billedSecondsSql("runs")} AS billed_seconds, ${repoBiggerSql("runs")} AS repo_bigger, ${closeReasonSql} AS close_reason, (SELECT o.neutral_reason FROM fish_orders o WHERE o.run_id = runs.id) AS neutral_reason, repos.full_name, repos.installation_id, repos.default_branch FROM runs JOIN repos ON repos.id = runs.repo_id
  WHERE (runs.check_stage IS NULL OR runs.check_stage <> ${STAGE_CASE})
    AND runs.check_tries < ?1 AND runs.check_next_at <= ?2 AND runs.check_lease_until <= ?2 AND runs.source IS NULL
UNION ALL
SELECT runs.*, runs.id AS run_id, ${balanceSql("runs.user_id")} AS balance, ${billedSecondsSql("runs")} AS billed_seconds, ${repoBiggerSql("runs")} AS repo_bigger, ${closeReasonSql} AS close_reason, (SELECT o.neutral_reason FROM fish_orders o WHERE o.run_id = runs.id) AS neutral_reason, repos.full_name, repos.installation_id, repos.default_branch FROM runs JOIN repos ON repos.id = runs.repo_id
  WHERE runs.check_stage IS NOT NULL AND runs.check_stage = ${STAGE_CASE}
    AND runs.check_tries > 0 AND runs.check_tries < ?1 AND runs.check_next_at <= ?2 AND runs.check_lease_until <= ?2 AND runs.source IS NULL
ORDER BY created_at, id LIMIT ?3`;

type DueCheckRow = Omit<RunRow, "id"> & { run_id: string; full_name: string; installation_id: number; default_branch: string; balance: number; billed_seconds: number; repo_bigger: number; neutral_reason: string | null };

function hashLease(lease: string): string {
  return createHash("sha256").update(lease).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function toRepository(row: RepoRow): Repository {
  return {
    id: row.id,
    fullName: row.full_name,
    installationId: row.installation_id,
    defaultBranch: row.default_branch,
  };
}

function toRun(row: RunRow, withLog: boolean): Run {
  const closed = closeReason(row.status, row.close_reason);
  const run: Run = {
    id: row.id,
    repoId: row.repo_id,
    repo: row.repo,
    sha: row.sha,
    status: row.status,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    pr: row.pr,
    ...(row.ref ? { ref: row.ref } : {}),
    ...(!closed && isNoTests(row.status, row.log) ? { noTests: true as const } : {}),
  };
  const coverage = runCoverage(row.status, row.log);
  if (coverage) run.coverage = coverage;
  if (row.runner_label) run.runnerLabel = row.runner_label;
  if (withLog) run.log = row.log ?? "";
  const reason = closed ? closeReasonText(closed) : row.status === "error" ? errorReason(row.status, row.log) : null;
  if (reason) run.reason = reason;
  if (closed) run.closed = closed;
  if (row.status === "error" && (row.billed_seconds ?? 0) > 0) run.billedSeconds = row.billed_seconds;
  if (row.status === "error" && row.repo_bigger === 1 && !closed && isDiskShortage(row.status, row.log) && (row.billed_seconds ?? 0) === 0) run.biggerNext = true;
  return run;
}

// 실행 범위가 먼저고, 비밀값 때문에 건너뛴 단계는 그 아래에 붙인다.
function finishedNote(scope: CheckNote | null, skipped: CheckNote | null): CheckNote | undefined {
  if (!scope || !skipped) return scope ? { title: scope.title, summary: scope.summary } : skipped ?? undefined;
  return { title: scope.title, summary: `${scope.summary}\n\n${skipped.summary}` };
}

export class Store {
  private cancelAccountPlans?: Statement<unknown, [number]>;

  constructor(
    private db: Database,
    private config: Config,
    private now: () => number,
  ) {}

  get credits() {
    return this.config.credits ?? DEFAULT_CREDIT_POLICY;
  }

  get jobTimeoutSec(): number {
    return this.config.jobTimeoutSec;
  }

  get dispatchLanes(): number {
    return this.config.dispatchLanes ?? DEFAULT_DISPATCH_LANES;
  }

  get parallelRepos(): ReadonlySet<string> {
    return this.config.parallelRepos ?? EMPTY_REPOS;
  }

  get parallelAccountJobs(): number {
    return this.config.parallelAccountJobs ?? DEFAULT_PARALLEL_ACCOUNT_JOBS;
  }

  get computeBudgetMs(): number {
    return this.config.limits.accountComputeSecPerDay * 1000;
  }

  // 한 사용자가 동시에 실행 중이거나 발주해 둘 수 있는 job 수.
  userConcurrency(userId: number): number {
    return this.config.userConcurrency?.get(userId) ?? DEFAULT_USER_CONCURRENCY;
  }

  // userConcurrency 의 SQL 표현. 사용자 id 는 설정 검증을 거친 정수만 들어간다.
  userConcurrencySql(userColumn: string): string {
    const rows = [...(this.config.userConcurrency ?? [])].map(([user, limit]) => `WHEN ${user} THEN ${limit}`).join(" ");
    return rows ? `(CASE ${userColumn} ${rows} ELSE ${DEFAULT_USER_CONCURRENCY} END)` : String(DEFAULT_USER_CONCURRENCY);
  }

  // 계정당 동시 작업 한도의 SQL 표현. 계정 예외는 userConcurrencySql 과 같고, 기본값만 parallelAccountJobs 다.
  jobConcurrencySql(userColumn: string): string {
    const rows = [...(this.config.userConcurrency ?? [])].map(([user, limit]) => `WHEN ${user} THEN ${limit}`).join(" ");
    return rows ? `(CASE ${userColumn} ${rows} ELSE ${this.parallelAccountJobs} END)` : String(this.parallelAccountJobs);
  }

  // 아직 끝나지 않은 주문이 잡아 둔 컴퓨트(ms): 시작 전 주문은 제한 시간 전체, 시작한 주문은 남은 시간.
  // JIT 은 attempts 를 쓰지 않으므로 뺀다.
  openComputeSql(userColumn: string): string {
    return `(SELECT COALESCE(SUM(MAX(0, COALESCE(o.timeout_sec,300)*1000 - COALESCE(
      (SELECT MIN($now, t.started_at+t.limit_ms)-t.started_at FROM attempts t WHERE t.run_id=o.run_id),0))),0)
    FROM fish_orders o JOIN runs q ON q.id=o.run_id
    WHERE q.source IS NOT 'jit' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL
      AND (q.user_id=${userColumn} OR q.id IN (${deletedRunsSql(userColumn)})))`;
  }

  // 최근 24시간(롤링)에 쓴 컴퓨트(ms). remainingComputeSec 과 FishLedger.next() 가 같은 SQL 을 쓴다.
  usedComputeSql(userColumn: string): string {
    return usedComputeMsSql(userColumn);
  }

  credit(userId: number) {
    return account(this.db, userId, this.credits);
  }

  // 계정은 GitHub 계정 번호로만 찾는다. 이메일은 연락처일 뿐이며 가장 늦게 인증한 계정이 갖는다.
  upsertUser(email: string, githubId: number): number {
    return this.db.transaction(() => {
      // 이 이메일을 가진 다른 행은 데이터는 그대로 두고 이메일만 내놓는다. 공백이 있어 어떤 로그인 이메일과도 같아지지 않는다.
      this.db.query("UPDATE users SET email = 'moved ' || id WHERE email = ? AND github_id IS NOT ?").run(email, githubId);
      return this.db.query<{ id: number }, [string, number, number]>(
        `INSERT INTO users(email, created_at, github_id) VALUES (?, ?, ?)
         ON CONFLICT(github_id) WHERE github_id IS NOT NULL DO UPDATE SET email = excluded.email RETURNING id`,
      ).get(email, this.now(), githubId)!.id;
    }).immediate();
  }

  // 제출 제한을 세는 키. 행 번호는 삭제 뒤 새 계정에 재사용되므로 쓰지 않는다(#470).
  submitKey(userId: number): string | undefined {
    return this.db.query<{ key: string }, [number]>("SELECT COALESCE('github:' || github_id, email) AS key FROM users WHERE id = ?").get(userId)?.key;
  }

  deleteUser(userId: number): void {
    this.db.transaction(() => {
      const now = this.now();
      // enabled_by 를 지우기 전에 그 저장소의 진행 중 계획과 run 을 취소한다.
      // db.query keeps only its last few statements, and an account deletion already uses about as many, so this one is kept here.
      this.cancelAccountPlans ??= this.db.prepare(`UPDATE commit_plans SET state = 'cancelled' WHERE state IN ('reading', 'ready')
        AND (user_id = ?1 OR repo_id IN (SELECT id FROM repos WHERE enabled_by = ?1))`);
      this.cancelAccountPlans.run(userId);
      // 계정이 켠 저장소를 비활성화하기 전에 그 저장소의 활성 run 도 disableRepo 와 같이 취소한다(#452).
      this.db
        .query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE repo_id IN (SELECT id FROM repos WHERE enabled_by = ?) AND status IN ('queued', 'running')`)
        .run(now, userId);
      this.db
        .query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE user_id = ? AND status IN ('queued', 'running')`)
        .run(now, userId);
      this.db.query("UPDATE repos SET enabled = 0, enabled_by = NULL WHERE enabled_by = ?").run(userId);
      this.keepUsage(userId, now);
      // 0 = 삭제된 계정. 그 초는 keepUsage 가 GitHub 번호로 남겼다. 내는 계정이 따로 있는 run 도 먼저 떼어야 트리거 fish_payer_kept 가 삭제를 막지 않는다.
      this.db.query("UPDATE fish_orders SET payer = 0 WHERE payer = ?").run(userId);
      this.db.query("UPDATE runs SET user_id = NULL WHERE user_id = ? AND id IN (SELECT run_id FROM fish_orders WHERE payer IS NOT NULL)").run(userId);
      this.db.query("DELETE FROM users WHERE id = ?").run(userId);
    }).immediate();
  }

  // 삭제 뒤 다시 가입해도 빚과 최근 사용량이 이어지게 GitHub 번호로 남긴다. 남은 크레딧은 계정과 함께 사라진다.
  // 정산 전인 주문은 합계에 굳히지 않고 run 을 가리켜 두어 확정된 초를 그대로 빚으로 세고, 한도의 기간은 실제 실행 시각으로 잰다.
  private keepUsage(userId: number, now: number): void {
    const githubId = this.db.query<{ github_id: number | null }, [number]>("SELECT github_id FROM users WHERE id = ?").get(userId)?.github_id;
    if (githubId === null || githubId === undefined) return;
    const limits = this.config.limits;
    const countsRuns = Number.isFinite(limits.accountPerHour) || Number.isFinite(limits.accountPerDay);
    const countsCompute = Number.isFinite(limits.accountComputeSecPerDay);
    const balance = this.credit(userId).balance;
    this.db.query(`UPDATE deleted_runs SET owed = 0 WHERE github_id = ? AND NOT ${openOrderSql("deleted_runs.run_id")}`).run(githubId);
    // 이 계정이 내는 열린 주문. 다른 계정의 job 을 도는 러너는 넣고, 다른 계정의 러너에서 도는 자기 job 은 뺀다.
    this.db.query(`INSERT INTO deleted_runs(run_id, github_id, owed) SELECT o.run_id, ?1, 1 FROM fish_orders o JOIN runs r ON r.id = o.run_id
        WHERE COALESCE(o.payer, r.user_id) = ?2 AND o.requested_at IS NOT NULL AND o.finished_at IS NULL`).run(githubId, userId);
    this.db.query(`INSERT INTO deleted_runs(run_id, github_id, owed) SELECT r.id, ?1, 0 FROM runs r WHERE r.user_id = ?2 AND NOT ${openOrderSql("r.id")} AND (
        ${unmatchedResultSql("r.id", "?5")}
        OR (?3 AND r.source IS NULL AND r.created_at > ?5)
        OR (?4 AND r.id IN (SELECT run_id FROM attempts WHERE user_id = ?2 AND COALESCE(ended_at, started_at + limit_ms) > ?5)))`)
      .run(githubId, userId, Number(countsRuns), Number(countsCompute), now - DAY);
    const open = this.db.query<{ seconds: number }, [number]>(
      `SELECT COALESCE(SUM(${chargedSql("l.run_id")}), 0) AS seconds FROM deleted_runs l WHERE l.github_id = ? AND l.owed = 1`,
    ).get(githubId)!.seconds;
    this.db.query("DELETE FROM deleted_usage WHERE github_id = ?").run(githubId);
    this.db.query(`INSERT INTO deleted_usage(github_id, deleted_at, debt) SELECT ?1, ?2, ?3 WHERE ?3 > 0
        OR EXISTS (SELECT 1 FROM deleted_runs WHERE github_id = ?1 AND owed = 1)`)
      .run(githubId, now, Math.max(0, -balance - open));
  }

  // 정산이 끝나고 24시간 한도에서도 벗어난 run 은 남은 초를 빚에 더한 뒤 연결을 지운다.
  private purgeDeletedUsage(): void {
    this.db.transaction(() => {
      const now = this.now();
      const ended = `NOT ${openOrderSql("deleted_runs.run_id")}
        AND (SELECT created_at FROM runs WHERE id = deleted_runs.run_id) <= ?1
        AND NOT ${unmatchedResultSql("deleted_runs.run_id", "?1")}
        AND run_id NOT IN (SELECT run_id FROM attempts WHERE COALESCE(ended_at, started_at + limit_ms) > ?1)`;
      this.db.query(`UPDATE deleted_usage SET debt = debt + x.seconds FROM (
          SELECT github_id, SUM(${chargedSql("deleted_runs.run_id")}) AS seconds FROM deleted_runs WHERE owed = 1 AND ${ended} GROUP BY github_id
        ) x WHERE x.github_id = deleted_usage.github_id`).run(now - DAY);
      this.db.query(`DELETE FROM deleted_runs WHERE ${ended}`).run(now - DAY);
      // 다시 가입한 계정의 빚은 그 계정이 있는 동안 남는다.
      this.db.query(`DELETE FROM deleted_usage WHERE NOT EXISTS (SELECT 1 FROM deleted_runs l WHERE l.github_id = deleted_usage.github_id)
        AND (debt = 0 OR (deleted_at <= ? AND NOT EXISTS (SELECT 1 FROM users WHERE users.github_id = deleted_usage.github_id)))`)
        .run(now - DEBT_RETENTION_MS);
    }).immediate();
  }

  // 같은 GitHub 계정이 삭제한 이전 계정의 run 도 함께 센다.
  private runsSince(userId: number, since: number): number {
    return this.db.query<{ n: number }, [number, number]>(
      `SELECT (SELECT COUNT(*) FROM runs WHERE user_id = ?1 AND created_at > ?2 AND source IS NULL)
        + (SELECT COUNT(*) FROM runs WHERE id IN (${DELETED_RUNS}) AND created_at > ?2 AND source IS NULL) AS n`,
    ).get(userId, since)!.n;
  }

  // 주문 없이 끝난 job의 결과를 이 계정에 더 보여 줄 수 있는지. 그런 결과는 요금이 0이라, 일부러 되풀이하지 못하게 최근 24시간의 횟수를 센다.
  // 삭제한 이전 계정의 run도 함께 센다. 계정의 run 이 많아도 느려지지 않게 최근에 끝난 주문부터 찾는다. 그냥 JOIN 이면 SQLite 가 run 부터 훑고, order_id 앞의 + 가 없으면 주문 번호가 없는 옛 기록을 모두 훑는다.
  unmatchedResultAllowed(userId: number | null): boolean {
    if (userId === null) return false;
    const shown = this.db.query<{ n: number }, [number, number]>(
      `SELECT COUNT(*) AS n FROM fish_orders o CROSS JOIN runs u ON u.id = o.run_id
        WHERE ${unmatchedSql("?2")} AND (u.user_id = ?1 OR u.id IN (${DELETED_RUNS}))`,
    ).get(userId, this.now() - DAY)!.n;
    return shown < (this.config.unmatchedResultsPerDay ?? DEFAULT_UNMATCHED_RESULTS);
  }

  // 공개 저장소 모드에서는 운영자 허용 목록 없이도 승인 가능하다. 닫힘 모드는 허용 목록만 본다.
  isApprovable(fullName: string): boolean {
    return this.config.publicRepos || this.config.allowlist.has(fullName.toLowerCase());
  }

  getRepo(id: number): RepoRow | undefined {
    return this.db.query<RepoRow, [number]>("SELECT * FROM repos WHERE id = ?").get(id) ?? undefined;
  }

  isApproved(row: RepoRow | undefined): row is RepoRow {
    return !!row && row.enabled === 1 && this.isApprovable(row.full_name);
  }

  // 저장소 이름 규칙(#488, #489, #492, #493, #494): 이름은 GitHub 에 직접 물어 받은 답으로만 바꾼다.
  // GitHub 의 모든 JSON 응답에 든 저장소 이름은 github.ts 가 읽는 즉시, 쓰이든 거절되든 hearName() 으로 기록한다. 묻기 직전에 nameMark() 를 읽어 두고, 그 뒤로
  // 다른 이름의 답이 하나라도 왔으면 어느 쪽이 새로운지 알 수 없다("unordered"). 없으면 이 답이 지금 이름이다.
  // 기다리는 요청은 프로세스와 함께 사라지므로 번호는 메모리에만 둔다.
  private nameSeq = 0;
  // 마지막 답과, 그와 다른 이름을 답한 가장 늦은 답의 번호.
  private readonly heardNames = new Map<number, { fullName: string; seq: number; otherSeq: number; at: number }>();
  private readonly nameCheckSeq = new Map<number, number>();

  nameMark(): number {
    return this.nameSeq;
  }

  hearName(repoId: number, fullName: string): void {
    const last = this.heardNames.get(repoId);
    const otherSeq = !last ? 0 : last.fullName === fullName ? last.otherSeq : last.seq;
    this.heardNames.set(repoId, { fullName, seq: ++this.nameSeq, otherSeq, at: this.now() });
  }

  // 답은 그보다 먼저 물은 요청에만 필요하다. 한 시간 넘게 기다리는 요청은 없으므로 오래된 답은 버린다.
  sweepNames(): void {
    const cutoff = this.now() - 3_600_000;
    for (const [repoId, { at }] of this.heardNames) if (at < cutoff) this.heardNames.delete(repoId);
  }

  nameUnordered(repoId: number, fullName: string, mark: number): boolean {
    const last = this.heardNames.get(repoId);
    return last !== undefined && (last.fullName === fullName ? last.otherSeq : last.seq) > mark;
  }

  // 확인 요청 뒤에 물은 답만 그 요청을 끝낸다. 그 전에 물은 답은 이름이 바뀌기 전 것일 수 있다.
  private finishNameCheck(repoId: number, mark: number): void {
    if ((this.nameCheckSeq.get(repoId) ?? 0) > mark) return;
    this.nameCheckSeq.delete(repoId);
    this.db.query("DELETE FROM pending_name_checks WHERE repo_id = ?").run(repoId);
  }

  adoptName(repoId: number, fullName: string, mark: number): AdoptNameResult {
    return this.db.transaction((): AdoptNameResult => {
      const live = this.getRepo(repoId);
      if (!live) return "rejected";
      // 순서를 먼저 본다. 늦은 답의 이름이 허용 목록에 없다고 바로 거절하면 지금 이름이 허용된 저장소의 PR 전달을 잃는다.
      if (this.nameUnordered(repoId, fullName, mark)) return "unordered";
      this.finishNameCheck(repoId, mark);
      if (!REPO_FULL_NAME.test(fullName) || !this.isApprovable(fullName)) return "rejected";
      if (live.full_name !== fullName) this.upsertRepo({ ...toRepository(live), fullName });
      return "ok";
    }).immediate();
  }

  requestNameCheck(repoId: number): void {
    this.nameCheckSeq.set(repoId, ++this.nameSeq);
    this.db
      .query("INSERT INTO pending_name_checks(repo_id, next_attempt_at) VALUES (?, ?) ON CONFLICT(repo_id) DO UPDATE SET next_attempt_at = excluded.next_attempt_at")
      .run(repoId, this.now());
  }

  nextNameCheck(): RepoRow | undefined {
    return this.db
      .query<RepoRow, [number]>(
        "SELECT repos.* FROM pending_name_checks c JOIN repos ON repos.id = c.repo_id WHERE repos.enabled = 1 AND c.next_attempt_at <= ? ORDER BY c.next_attempt_at LIMIT 1",
      )
      .get(this.now()) ?? undefined;
  }

  // 30초부터 두 배씩, 최대 한 시간 간격으로 다시 묻는다.
  nameCheckFailed(repoId: number): void {
    this.db
      .query("UPDATE pending_name_checks SET next_attempt_at = ? + MIN(3600000, 30000 << MIN(attempts, 7)), attempts = attempts + 1 WHERE repo_id = ?")
      .run(this.now(), repoId);
  }

  // 이름은 건드리지 않고 설치 번호와 기본 브랜치만 바꾼다.
  updateInstallation(repoId: number, installationId: number, defaultBranch: string): void {
    this.db
      .query("UPDATE repos SET installation_id = ?, default_branch = ?, updated_at = ? WHERE id = ?")
      .run(installationId, defaultBranch, this.now(), repoId);
  }

  // 활성 run 은 저장소의 검증된 현재 이름을 따라간다. 이름이 어긋나면 FishLedger.next 가 그 run 을 건너뛴다.
  upsertRepo(repo: Repository): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET full_name = excluded.full_name, installation_id = excluded.installation_id,
             default_branch = excluded.default_branch, updated_at = excluded.updated_at`,
        )
        .run(repo.id, repo.fullName, repo.installationId, repo.defaultBranch, this.now());
      this.db
        .query("UPDATE runs SET repo = ? WHERE repo_id = ? AND status IN ('queued', 'running') AND repo <> ?")
        .run(repo.fullName, repo.id, repo.fullName);
    }).immediate();
  }

  // 활성화가 GitHub 응답을 기다리기 전에 읽는 철회 장부 번호.
  revocationSeq(): number {
    return this.db.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM revocations").get()?.seq ?? 0;
  }

  // sinceSeq 이후 이 저장소·설치의 철회가 기록됐으면 활성화하지 않고 "revoked"를 돌려준다.
  // GitHub 응답을 기다리는 동안 도착한 철회 웹훅이 나중에 활성화로 덮이지 않게 한다.
  // 계정 확인과 UPDATE 를 같은 트랜잭션으로 묶어, 응답을 기다리는 동안 계정이 삭제되어도 enabled_by FK 오류(500)를 내지 않는다.
  // nameMark 를 주면 이름 규칙을 적용한다. 그 뒤 다른 이름의 답이 왔으면 "unordered", 허용되지 않는 이름이면 "rejected".
  enableRepo(repo: Repository, userId: number, sinceSeq?: number, nameMark?: number): EnableRepoResult {
    return this.db.transaction((): EnableRepoResult => {
      if (!this.db.query<{ id: number }, [number]>("SELECT id FROM users WHERE id = ?").get(userId)) return "user-missing";
      if (sinceSeq !== undefined) {
        const revoked = this.db
          .query<{ found: number }, [number, number, number]>(
            "SELECT 1 AS found FROM revocations WHERE seq > ? AND (installation_id = ? OR repo_id = ?) LIMIT 1",
          )
          .get(sinceSeq, repo.installationId, repo.id);
        if (revoked) return "revoked";
      }
      if (nameMark !== undefined) {
        if (this.nameUnordered(repo.id, repo.fullName, nameMark)) return "unordered";
        this.finishNameCheck(repo.id, nameMark);
        if (!this.isApprovable(repo.fullName)) return "rejected";
      }
      this.upsertRepo(repo);
      this.db.query("UPDATE repos SET enabled = 1, enabled_by = ? WHERE id = ?").run(userId, repo.id);
      // 비활성인 동안의 PR 전달은 app 이 버리므로 닫힘 게이트가 낡은 채 남는다. 그대로 두면 다시 켠 뒤
      // 열린 PR 의 synchronize 가 계속 닫힘으로 버려져 run 이 만들어지지 않는다(#386). 다시 켤 때 이 저장소의
      // 닫힌 게이트를 열되, 실제로 닫힌 PR 은 웹훅 처리 때 확인하는 GitHub 상태가 계속 막는다.
      this.db
        .query("UPDATE pull_request_gate SET closed = 0, generation = generation + 1 WHERE repo_id = ? AND closed = 1")
        .run(repo.id);
      return "enabled";
    }).immediate();
  }

  enabledRepoIds(): Set<number> {
    const rows = this.db.query<{ id: number }, []>("SELECT id FROM repos WHERE enabled = 1").all();
    return new Set(rows.map((row) => row.id));
  }

  // #417: 같은 full_name 행이 여럿일 수 있다(삭제·비공개·이전으로 꺼진 옛 행 + 다시 만든 새 행). 이름만으로 고르면
  // 옛 행이 먼저 잡혀 403 이 나므로, 이름 조회는 활성 행만 고른다. enabledBy 를 주면 그 계정이 켠 행만 고른다
  //(다른 계정이 켠 같은 이름 행으로는 실행할 수 없다 — 돈·접근 규칙). 같은 이름 활성 행이 여럿이면 가장 새 행을 따른다.
  getRepoByName(fullName: string, enabledBy?: number): RepoRow | undefined {
    if (enabledBy === undefined) {
      return this.db
        .query<RepoRow, [string]>("SELECT * FROM repos WHERE lower(full_name) = lower(?) AND enabled = 1 ORDER BY id DESC")
        .get(fullName) ?? undefined;
    }
    return this.db
      .query<RepoRow, [string, number]>(
        "SELECT * FROM repos WHERE lower(full_name) = lower(?) AND enabled = 1 AND enabled_by = ? ORDER BY id DESC",
      )
      .get(fullName, enabledBy) ?? undefined;
  }

  // command 가 undefined(웹훅·UI)면 명령 없음(null)과 같게 본다. 같은 커밋의 진행 중 실행이 다른 명령이면 새로 만들 수 없어 conflict.
  // PR 웹훅은 도착 번호가 이미 커밋한 번호보다 높아야 하고, 커밋한 뒤에 온 이벤트는 지금 PR 의 head(prHeadSha)여야 합니다.
  // 아직 run 을 만든 적이 없으면, 최신 도착 이벤트가 지금 head 를 보고 있는 동안 들어온 이전 전달만 잠시 허용합니다.
  enqueue(input: { repo: RepoRow; sha: string; ref?: string | null; pr: number | null; userId: number | null; generation?: number; deliveryId?: string; command?: string | null; headRevision?: number; prHeadSha?: string; nameMark?: number }): EnqueueResult {
    return this.db.transaction((): EnqueueResult => {
      const { repo, sha, pr } = input;
      const now = this.now();
      // 호출자가 조회 중에 만든 스냅샷이 아니라 enqueue 시점의 활성 상태로 판단한다.
      const live = this.db
        .query<{ enabled: number; enabled_by: number | null; full_name: string }, [number]>("SELECT enabled, enabled_by, full_name FROM repos WHERE id = ?")
        .get(repo.id);
      if (!live || live.enabled !== 1) {
        return { ok: false, reason: "disabled", message: "This repository is disabled" };
      }
      // 이름을 확인한 뒤 다른 이름의 답이 왔으면 저장된 이름이 지금 이름인지 알 수 없다.
      if (input.nameMark !== undefined && this.nameUnordered(repo.id, live.full_name, input.nameMark)) {
        return { ok: false, reason: "renamed", message: "Repository name changed while starting the run; try again" };
      }
      // PR 실행은 지금 이 저장소를 켠 계정에 귀속한다. GitHub 응답을 기다리는 동안 계정이 삭제되거나 다른 계정이
      // 다시 켰을 수 있으므로, 웹훅이 들고 온 enabled_by 스냅샷 대신 트랜잭션 안에서 현재 소유자를 다시 읽는다.
      let userId = input.userId;
      if (pr !== null) {
        userId = live.enabled_by;
        if (userId === null || !this.db.query<{ id: number }, [number]>("SELECT id FROM users WHERE id = ?").get(userId)) {
          return { ok: false, reason: "disabled", message: "This repository has no current owner" };
        }
      }
      if (pr !== null && input.headRevision !== undefined) {
        const head = this.db
          .query<{ committed_revision: number; latest_sha: string | null }, [number, number]>(
            "SELECT committed_revision, latest_sha FROM pull_request_revisions WHERE repo_id = ? AND pr = ?",
          )
          .get(repo.id, pr);
        if (!head || input.headRevision <= head.committed_revision) {
          return { ok: false, reason: "stale", message: "This pull request head was superseded" };
        }
        const current = input.prHeadSha === sha;
        if (head.committed_revision > 0 && !current) {
          return { ok: false, reason: "stale", message: "This pull request head was superseded" };
        }
        if (head.committed_revision === 0 && !current && head.latest_sha !== input.prHeadSha) {
          return { ok: false, reason: "stale", message: "This pull request head was superseded" };
        }
      }
      if (pr !== null && input.generation !== undefined && !this.prGateOpen(repo.id, pr, input.generation)) {
        return { ok: false, reason: "closed", message: "This pull request is closed" };
      }
      const limits = this.config.limits;
      const existing = this.db
        .query<RunRow, [number, string]>(
          "SELECT * FROM runs WHERE repo_id = ? AND sha = ? AND status IN ('queued', 'running') AND source IS NULL",
        )
        .get(repo.id, sha);
      const linkDelivery = (runId: string) => this.linkDelivery(input.deliveryId, runId, now);
      const commitHeadRevision = () => {
        if (pr !== null && input.headRevision !== undefined) {
          this.db
            .query("UPDATE pull_request_revisions SET committed_revision = ? WHERE repo_id = ? AND pr = ?")
            .run(input.headRevision, repo.id, pr);
        }
      };
      if (existing) {
        const requestedCommand = input.command ?? null;
        if (requestedCommand !== existing.command) {
          // 새 head 와 명령이 다른 활성 run 이 있어 새 run 을 만들 수 없어도, PR 이 옮겨 간 이상 이전 head run 은 더 이상 유효하지 않다.
          if (pr !== null) this.releasePr(repo.id, pr, sha);
          return { ok: false, reason: "conflict", message: "A run of this commit is already in progress with a different command" };
        }
        linkDelivery(existing.id);
        if (pr !== null) {
          this.releasePr(repo.id, pr, sha);
          this.db.query("INSERT OR IGNORE INTO run_prs(run_id, pr) VALUES (?, ?)").run(existing.id, pr);
        }
        commitHeadRevision();
        return { ok: true, run: toRun(existing, false), created: false };
      }
      if (userId !== null && this.credit(userId).standing === "refused") {
        // 거절된 계정의 새 head 로 PR 이 옮겨 갔을 때도 이전 head run 은 정리한다.
        if (pr !== null) this.releasePr(repo.id, pr, null);
        const noted = this.db.query("SELECT 1 FROM runs WHERE repo_id = ? AND sha = ? AND status = 'error' AND log = ? AND source IS NULL")
          .get(repo.id, sha, DEBT_LOG);
        if (pr !== null && !noted) {
          this.db.query(`INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at, log)
            VALUES (?, ?, ?, ?, ?, ?, 'error', ?, ?, ?)`).run(crypto.randomUUID(), repo.id, live.full_name, sha, pr, userId, now, now, DEBT_LOG);
        }
        return { ok: false, reason: "debt", message: DEBT_LOG };
      }

      if (pr !== null) this.releasePr(repo.id, pr, null);
      // A pull request run that does not fit in the line leaves a run that says so on its check; nobody would see the answer to a webhook.
      const full = (message: string): EnqueueResult => {
        const noted = this.db.query("SELECT 1 FROM runs r JOIN fish_orders o ON o.run_id = r.id WHERE r.repo_id = ? AND r.sha = ? AND o.close_reason = 'queue-full'").get(repo.id, sha);
        if (pr !== null && !noted) {
          const id = crypto.randomUUID();
          this.db.query(`INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at, log)
            VALUES (?, ?, ?, ?, ?, ?, 'error', ?, ?, ?)`).run(id, repo.id, live.full_name, sha, pr, userId, now, now, message);
          this.db.query("INSERT INTO fish_orders(run_id, state, finished_at, close_reason) VALUES (?, 'closed', ?, 'queue-full')").run(id, now);
          commitHeadRevision();
        }
        return { ok: false, reason: "quota", message };
      };
      const count = (sql: string, ...args: (number | string)[]) =>
        this.db.query<{ n: number }, (number | string)[]>(sql).get(...args)!.n;
      if (count("SELECT COUNT(*) n FROM runs WHERE repo_id = ? AND status IN ('queued', 'running') AND source IS NULL", repo.id) >= limits.repoActive) {
        return full("This repository already has too many runs waiting");
      }
      if (count("SELECT COUNT(*) n FROM runs WHERE repo_id = ? AND created_at > ? AND source IS NULL", repo.id, now - DAY) >= limits.repoPerDay) {
        return { ok: false, reason: "quota", message: "This repository reached its daily run limit" };
      }
      if (userId !== null) {
        if (this.remainingComputeSec(userId) < 1) {
          return { ok: false, reason: "quota", message: "You used up your daily compute budget" };
        }
        if (this.runsSince(userId, now - DAY) >= limits.accountPerDay) {
          return { ok: false, reason: "quota", message: "You reached the daily run limit" };
        }
        // 동시 한도가 큰 계정은 그만큼 더 접수한다(기본 1이면 accountActive 그대로).
        if (count("SELECT COUNT(*) n FROM runs WHERE user_id = ? AND status IN ('queued', 'running') AND source IS NULL", userId) >= limits.accountActive + this.userConcurrency(userId) - 1) {
          return full("Too many of your runs are already waiting");
        }
        if (this.runsSince(userId, now - HOUR) >= limits.accountPerHour) {
          return { ok: false, reason: "quota", message: "You reached the hourly run limit" };
        }
      }
      const id = crypto.randomUUID();
      this.db
        .query(
          "INSERT INTO runs(id, repo_id, repo, sha, ref, pr, user_id, status, created_at, command) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
        )
        .run(id, repo.id, live.full_name, sha, input.ref ?? null, pr, userId, now, input.command ?? null);
      linkDelivery(id);
      commitHeadRevision();
      return { ok: true, run: toRun(this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id)!, false), created: true };
    }).immediate();
  }

  // 닫힌 PR 은 다시 열리기 전까지 진행 중인 웹훅 작업을 대기열에 넣지 못하게 막는다.
  // 세대 번호는 닫힘 이전에 시작한 전달이 다시 열린 뒤에 끼어들지 못하도록 증가한다.
  // delivery 와 그 delivery 가 만든 run 을 같은 enqueue 트랜잭션에서 묶는다. 크래시 복구가 이 연결로 중복 run 을 막는다.
  linkDelivery(deliveryId: string | undefined, runId: string, now: number): void {
    if (!deliveryId) return;
    this.db
      .query(
        `INSERT INTO delivery_runs(delivery_id, run_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET run_id = excluded.run_id, created_at = excluded.created_at`,
      )
      .run(deliveryId, runId, now);
  }

  // PR 이 열려 있던 가장 늦은 시각과 그때의 head 를 남긴다. 그보다 먼저 닫힌 웹훅이 늦게 와도 다시 열린 PR 의 run 을 취소하지 않게 한다(#525).
  sawPrOpen(repoId: number, pr: number, at: number, headSha: string): void {
    this.db
      .query(
        `INSERT INTO pull_request_gate(repo_id, pr, closed, generation, opened_at, opened_sha) VALUES (?, ?, 0, 1, ?, ?)
         ON CONFLICT(repo_id, pr) DO UPDATE SET opened_at = excluded.opened_at, opened_sha = excluded.opened_sha
         WHERE excluded.opened_at >= COALESCE(opened_at, 0)`,
      )
      .run(repoId, pr, at, headSha);
  }

  prTimes(repoId: number, pr: number): PullRequestTimes {
    return this.db
      .query<PullRequestTimes, [number, number]>("SELECT opened_at, opened_sha, closed_at FROM pull_request_gate WHERE repo_id = ? AND pr = ?")
      .get(repoId, pr) ?? { opened_at: null, opened_sha: null, closed_at: null };
  }

  // 닫힘 side effect 와 delivery 완료를 같은 트랜잭션으로 커밋한다. 그래야 닫힘이 적용된 뒤 완료 기록 전에
  // 크래시가 나도 재전송이 다시 닫지 않는다.
  // 이 닫힘보다 늦은 시각에 열려 있었으면 이미 다시 열린 것이므로 적용하지 않고 false 를 돌려준다. 같은 초이거나 시각을
  // 모르면 적용한다. 진짜 닫힘을 놓치지 않는 쪽을 택한다(#525).
  cancelPr(repoId: number, pr: number, deliveryId?: string, closedAt: number | null = null): boolean {
    return this.db.transaction((): boolean => {
      const { opened_at } = this.prTimes(repoId, pr);
      if (closedAt !== null && opened_at !== null && opened_at > closedAt) return false;
      this.db
        .query(
          `INSERT INTO pull_request_gate(repo_id, pr, closed, generation, closed_at) VALUES (?1, ?2, 1, 1, ?3)
           ON CONFLICT(repo_id, pr) DO UPDATE SET closed = 1, generation = generation + 1,
             closed_at = CASE WHEN ?3 IS NULL THEN closed_at ELSE MAX(COALESCE(closed_at, 0), ?3) END`,
        )
        .run(repoId, pr, closedAt);
      this.releasePr(repoId, pr, null);
      if (deliveryId) {
        this.db.query("INSERT OR IGNORE INTO deliveries(id, received_at) VALUES (?, ?)").run(deliveryId, this.now());
        this.db.query("DELETE FROM delivery_claims WHERE id = ?").run(deliveryId);
      }
      return true;
    }).immediate();
  }

  // PR 작업의 게이트 세대를 확인한다. 닫힌 PR 에 reopened 가 아닌 작업이 오면 null 을 돌려준다.
  // 닫힘보다 늦은 시각에 열려 있던 PR 의 작업(openAt)은 reopened 처럼 다룬다. reopened 를 놓쳐도 열린 PR 이 막혀 있지 않는다.
  // 행이 없으면 열린 세대 1을 만든다. 닫힌 PR 에 reopened 가 오면 게이트를 바로 열지 않고
  // 실제 PR 상태를 확인할 수 있도록 지금 세대와 reopen 표시를 돌려준다.
  capturePrGeneration(repoId: number, pr: number, action: string, openAt: number | null = null): { generation: number; reopen: boolean } | null {
    return this.db.transaction((): { generation: number; reopen: boolean } | null => {
      const gate = this.db
        .query<PullRequestGateRow, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?")
        .get(repoId, pr);
      if (!gate) {
        this.db
          .query("INSERT INTO pull_request_gate(repo_id, pr, closed, generation) VALUES (?, ?, 0, 1)")
          .run(repoId, pr);
        return { generation: 1, reopen: false };
      }
      if (gate.closed === 1) {
        const { closed_at } = this.prTimes(repoId, pr);
        if (action !== "reopened" && !(openAt !== null && closed_at !== null && openAt > closed_at)) return null;
        return { generation: gate.generation, reopen: true };
      }
      return { generation: gate.generation, reopen: false };
    }).immediate();
  }

  // GitHub 에서 PR 이 열려 있음을 확인한 뒤에만 닫혔던 게이트를 다시 연다. 확인하는 동안 다른
  // 닫힘이나 열림이 게이트를 바꿨으면 그 변화를 따른다: 다시 닫혔거나 다른 세대가 됐으면 null,
  // 같은 닫힘 세대에서 다른 reopened 가 바로 다음 세대를 열었으면 그 세대를 돌려준다.
  reopenPrGate(repoId: number, pr: number, closedGeneration: number): number | null {
    return this.db.transaction((): number | null => {
      const updated = this.db
        .query("UPDATE pull_request_gate SET closed = 0, generation = generation + 1 WHERE repo_id = ? AND pr = ? AND closed = 1 AND generation = ?")
        .run(repoId, pr, closedGeneration);
      if (updated.changes === 1) return closedGeneration + 1;
      const gate = this.db
        .query<PullRequestGateRow, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?")
        .get(repoId, pr);
      return gate && gate.closed === 0 && gate.generation === closedGeneration + 1 ? gate.generation : null;
    }).immediate();
  }

  private prGateOpen(repoId: number, pr: number, generation: number): boolean {
    const gate = this.db
      .query<PullRequestGateRow, [number, number]>("SELECT closed, generation FROM pull_request_gate WHERE repo_id = ? AND pr = ?")
      .get(repoId, pr);
    return gate?.closed === 0 && gate.generation === generation;
  }

  // 웹훅이 PR 에 도착한 순서를 단조 증가 번호로 기록하고, 판정용으로 그 이벤트가 본 head sha 를 남긴다.
  // 실제로 run 을 만든 전달만 이 번호를 커밋한다.
  allocateHeadRevision(repoId: number, pr: number, headSha: string): number {
    const row = this.db
      .query<{ revision: number }, [number, number, string]>(
        `INSERT INTO pull_request_revisions(repo_id, pr, revision, committed_revision, latest_sha) VALUES (?, ?, 1, 0, ?)
         ON CONFLICT(repo_id, pr) DO UPDATE SET revision = pull_request_revisions.revision + 1, latest_sha = excluded.latest_sha
         RETURNING revision`,
      )
      .get(repoId, pr, headSha);
    return row!.revision;
  }

  // PR 이 run 을 놓는다(닫힘, 또는 이 PR 의 옛 head). 같은 head 를 쓰는 다른 PR 이 남아 있으면
  // runs.pr 을 그 PR 에게 넘기고, 아무 PR 도 남지 않을 때만 취소한다. keepSha 와 같은 head 는 건드리지 않는다.
  // 작업 실행은 계획 단위로 같은 규칙을 적용한다(같은 커밋의 다른 PR 이 있으면 계획과 실행의 pr 을 넘긴다).
  private releasePr(repoId: number, pr: number, keepSha: string | null): void {
    const rows = this.db
      .query<RunRow, [number, number, number, string | null, string | null]>(
        `SELECT * FROM runs WHERE repo_id = ? AND status IN ('queued', 'running') AND (pr = ? OR id IN (SELECT run_id FROM run_prs WHERE pr = ?))
           AND (? IS NULL OR sha <> ?) AND source IS NOT 'job'`,
      )
      .all(repoId, pr, pr, keepSha, keepSha);
    for (const row of rows) {
      this.db.query("DELETE FROM run_prs WHERE run_id = ? AND pr = ?").run(row.id, pr);
      if (row.pr !== pr) continue;
      const heir = this.db
        .query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id = ? ORDER BY pr LIMIT 1")
        .get(row.id);
      if (!heir) {
        this.db.query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE id = ?`).run(this.now(), row.id);
        continue;
      }
      this.db.query("UPDATE runs SET pr = ? WHERE id = ?").run(heir.pr, row.id);
      this.db.query("DELETE FROM run_prs WHERE run_id = ? AND pr = ?").run(row.id, heir.pr);
    }
    const plans = this.db
      .query<{ id: number; pr: number | null }, [number, number, number, string | null, string | null]>(
        `SELECT id, pr FROM commit_plans WHERE repo_id = ? AND state IN ('reading', 'ready')
           AND (pr = ? OR id IN (SELECT plan_id FROM commit_plan_prs WHERE pr = ?)) AND (? IS NULL OR sha <> ?)`,
      )
      .all(repoId, pr, pr, keepSha, keepSha);
    for (const plan of plans) {
      this.db.query("DELETE FROM commit_plan_prs WHERE plan_id = ? AND pr = ?").run(plan.id, pr);
      if (plan.pr !== pr) continue;
      const heir = this.db
        .query<{ pr: number }, [number]>("SELECT pr FROM commit_plan_prs WHERE plan_id = ? ORDER BY pr LIMIT 1")
        .get(plan.id);
      if (!heir) {
        this.db.query("UPDATE commit_plans SET state = 'cancelled' WHERE id = ?").run(plan.id);
        this.db
          .query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE status IN ('queued', 'running') AND id IN (SELECT run_id FROM run_jobs WHERE plan_id = ?)`)
          .run(this.now(), plan.id);
        continue;
      }
      this.db.query("UPDATE commit_plans SET pr = ? WHERE id = ?").run(heir.pr, plan.id);
      this.db.query("DELETE FROM commit_plan_prs WHERE plan_id = ? AND pr = ?").run(plan.id, heir.pr);
      const jobRuns = this.db
        .query<{ id: string; pr: number | null }, [number]>(
          "SELECT r.id, r.pr FROM runs r JOIN run_jobs j ON j.run_id = r.id WHERE j.plan_id = ? AND r.status IN ('queued', 'running')",
        )
        .all(plan.id);
      for (const run of jobRuns) {
        this.db.query("DELETE FROM run_prs WHERE run_id = ? AND pr = ?").run(run.id, pr);
        if (run.pr !== pr) continue;
        this.db.query("UPDATE runs SET pr = ? WHERE id = ?").run(heir.pr, run.id);
        this.db.query("DELETE FROM run_prs WHERE run_id = ? AND pr = ?").run(run.id, heir.pr);
      }
    }
  }

  // GitHub 설치 철회·저장소 비공개/삭제: 활성화를 풀고 대기·실행 중 run 을 취소한다(실행 중은 다음 하트비트에 409).
  // 진행 중인 활성화가 나중에 덮지 않도록 철회 사실을 장부에 남긴다.
  disableRepos(repoIds: number[]): void {
    this.db.transaction(() => {
      for (const id of repoIds) {
        this.db.query("INSERT INTO revocations(repo_id) VALUES (?)").run(id);
        this.disableRepo(id);
      }
    }).immediate();
  }

  disableInstallation(installationId: number): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO revocations(installation_id) VALUES (?)").run(installationId);
      const rows = this.db.query<{ id: number }, [number]>("SELECT id FROM repos WHERE installation_id = ?").all(installationId);
      for (const row of rows) this.disableRepo(row.id);
    }).immediate();
  }

  private disableRepo(id: number): void {
    this.db.query("UPDATE repos SET enabled = 0, enabled_by = NULL WHERE id = ?").run(id);
    this.db.query("UPDATE commit_plans SET state = 'cancelled' WHERE repo_id = ? AND state IN ('reading', 'ready')").run(id);
    this.db.query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE repo_id = ? AND status IN ('queued', 'running')`).run(this.now(), id);
  }

  // 최근 24시간(롤링)에 쓴 컴퓨트를 한도에서 뺀 남은 초. 진행 중 시도는 지금까지 흐른 시간만, 종료된 시도는
  // 허용 시간(limit_ms)으로 잘라 센다. 재시도·만료·취소 모두 같은 장부(attempts)에 한 행씩이다.
  // openMs 는 아직 시작하지 않은 주문 등이 잡아 둔 시간(ms)이다.
  remainingComputeSec(userId: number, openMs = 0): number {
    const budget = this.config.limits.accountComputeSecPerDay;
    if (!Number.isFinite(budget)) return budget;
    const now = this.now();
    const since = now - DAY;
    const used = this.db
      .query<{ ms: number }, { $user: number; $now: number; $since: number }>(`SELECT ${usedComputeMsSql("$user")} AS ms`)
      .get({ $user: userId, $now: now, $since: since })!;
    return Math.floor((budget * 1000 - used.ms - openMs) / 1000);
  }

  list(userId: number): Run[] {
    return this.db
      .query<RunRow, [number, number]>(
        `SELECT * FROM (
           SELECT runs.*, ${billedSecondsSql("runs")} AS billed_seconds, ${repoBiggerSql("runs")} AS repo_bigger, ${closeReasonSql} AS close_reason FROM runs WHERE runs.user_id = ?1 ORDER BY runs.created_at DESC, runs.id LIMIT 50
         ) UNION
         SELECT * FROM (
           SELECT runs.*, ${billedSecondsSql("runs")} AS billed_seconds, ${repoBiggerSql("runs")} AS repo_bigger, ${closeReasonSql} AS close_reason FROM runs JOIN repos ON repos.id = runs.repo_id
           WHERE repos.enabled_by = ?2 ORDER BY runs.created_at DESC, runs.id LIMIT 50
         ) ORDER BY created_at DESC, id LIMIT 50`,
      )
      .all(userId, userId)
      .map((row) => toRun(row, false));
  }

  get(id: string, userId: number): Run | undefined {
    const row = this.db
      .query<RunRow, [string, number, number]>(
        `SELECT runs.*, ${billedSecondsSql("runs")} AS billed_seconds, ${repoBiggerSql("runs")} AS repo_bigger, ${closeReasonSql} AS close_reason FROM runs LEFT JOIN repos ON repos.id = runs.repo_id
         WHERE runs.id = ? AND (runs.user_id = ? OR repos.enabled_by = ?)`,
      )
      .get(id, userId, userId);
    return row ? toRun(row, true) : undefined;
  }

  claim(scope?: { repo: string; sha: string | null }): Job | null {
    return this.db.transaction((): Job | null => {
      this.expireLeases();
      const queued = scope
        ? this.db.query<RunRow, [string, string | null, string | null]>(
          `SELECT * FROM runs WHERE status = 'queued' AND repo = ? AND source IS NULL
             AND (sha = ? OR (? IS NULL AND pr IS NOT NULL)) ORDER BY created_at, id`,
        ).all(scope.repo, scope.sha, scope.sha)
        : this.db.query<RunRow, []>("SELECT * FROM runs WHERE status = 'queued' AND source IS NULL ORDER BY created_at, id").all();
      for (const row of queued) {
        const now = this.now();
        if (!this.isApproved(this.getRepo(row.repo_id))) {
          this.db.query("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(now, row.id);
          continue;
        }
        let timeoutSec = this.config.jobTimeoutSec;
        if (row.user_id !== null) {
          const running = this.db
            .query<{ n: number }, [number]>("SELECT COUNT(*) n FROM runs WHERE user_id = ? AND status = 'running'")
            .get(row.user_id)!.n;
          if (running >= this.config.limits.accountRunning) continue;
          const remaining = this.remainingComputeSec(row.user_id);
          if (remaining < 1) {
            this.db
              .query("UPDATE runs SET status = 'error', finished_at = ?, log = 'The daily compute budget is used up.' WHERE id = ?")
              .run(now, row.id);
            continue;
          }
          timeoutSec = Math.min(timeoutSec, remaining);
        }
        const lease = randomToken();
        this.db
          .query(
            `UPDATE runs SET status = 'running', attempts = attempts + 1, lease_hash = ?, lease_expires_at = ?,
               deadline_at = ?, started_at = ? WHERE id = ?`,
          )
          .run(hashLease(lease), now + this.config.leaseTtlMs, now + timeoutSec * 1000 + DEADLINE_GRACE_MS, now, row.id);
        this.db
          .query("INSERT INTO attempts(run_id, user_id, started_at, limit_ms) VALUES (?, ?, ?, ?)")
          .run(row.id, row.user_id, now, timeoutSec * 1000);
        return { id: row.id, lease, repo: row.repo, sha: row.sha, timeoutSec };
      }
      return null;
    }).immediate();
  }

  // 운영자 정지 중 하트비트: 리스가 유효한 실행을 취소한다. 호출자는 워커에 409 를 돌려준다.
  cancelLeased(id: string, lease: string): void {
    this.db.transaction(() => {
      if (this.runWithLease(id, lease)?.status !== "running") return;
      this.db.query(`UPDATE runs SET ${CANCEL_ACTIVE} WHERE id = ?`).run(this.now(), id);
    }).immediate();
  }

  heartbeat(id: string, lease: string): LeaseResult {
    return this.db.transaction((): LeaseResult => {
      this.expireLeases();
      const row = this.runWithLease(id, lease);
      if (!row || row.status !== "running") return "conflict";
      this.db
        .query("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
        .run(this.now() + this.config.leaseTtlMs, id);
      return "ok";
    }).immediate();
  }

  // 작업을 시작하기 전에 반납된 claim: 대기로 되돌리고 시도 횟수와 컴퓨트 청구를 남기지 않는다.
  // attempts_close 트리거가 status 변경에 OLD.lease_expires_at 으로 시도를 닫으므로, 열린 시도 행을 먼저 지운다.
  // 리스가 만료된 뒤에는 작업이 실제로 돌았는지 알 수 없으므로 되돌리지 않고 conflict 로 답한다.
  // 리스 없이 온 반납은 남은 시도가 없을 때만 이미 반납된 것으로 보고 ok 로 답한다.
  release(id: string, lease: string): LeaseResult {
    return this.db.transaction((): LeaseResult => {
      this.expireLeases();
      const row = this.runWithLease(id, lease);
      if (!row) {
        const existing = this.db
          .query<{ status: string; attempts: number }, [string]>("SELECT status, attempts FROM runs WHERE id = ?")
          .get(id);
        return existing?.status === "queued" && existing.attempts === 0 ? "ok" : "conflict";
      }
      if (row.status !== "running") return "conflict";
      this.db.query("DELETE FROM attempts WHERE run_id = ? AND ended_at IS NULL").run(id);
      this.db
        .query(
          `UPDATE runs SET status = 'queued', attempts = MAX(attempts - 1, 0), started_at = NULL,
             lease_hash = NULL, lease_expires_at = NULL, deadline_at = NULL WHERE id = ?`,
        )
        .run(id);
      return "ok";
    }).immediate();
  }

  complete(id: string, lease: string, status: WorkerOutcome, log: string): LeaseResult {
    return this.db.transaction((): LeaseResult => {
      this.expireLeases();
      const row = this.runWithLease(id, lease);
      if (!row) return "conflict";
      if (row.status !== "running") return row.status === status ? "ok" : "conflict";
      const secrets = [this.config.workerToken, this.config.github.clientSecret, this.config.github.webhookSecret];
      const clean = sanitizeLog(log, secrets);
      // An error's reason is read from its last line, so nothing goes below it.
      const kept = status === "error" ? clean : withScope(clean, undefined);
      this.db
        .query(
          "UPDATE runs SET status = ?, finished_at = ?, log = ?, lease_expires_at = NULL, deadline_at = NULL WHERE id = ?",
        )
        .run(status, this.now(), kept, id);
      return "ok";
    }).immediate();
  }

  private runWithLease(id: string, lease: string): RunRow | undefined {
    const row = this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id) ?? undefined;
    if (!row?.lease_hash || !sameHash(row.lease_hash, hashLease(lease))) return undefined;
    return row;
  }

  expireLeases(): void {
    const now = this.now();
    // The deadline closes only an attempt whose lease was still valid at the deadline (or that has no
    // lease). A lease that expired before the deadline is settled at its lease end by the lost-lease
    // sweeps below (requeued, or closed with finished_at = lease_expires_at), even when this sweep runs
    // late past the deadline.
    this.db
      .query(
        `UPDATE runs SET status = 'error', finished_at = ?, log = 'The job exceeded its time limit.',
           lease_hash = NULL, lease_expires_at = NULL, deadline_at = NULL
         WHERE status = 'running' AND deadline_at <= ? AND lease_hash IS NOT NULL
           AND (lease_expires_at IS NULL OR deadline_at <= lease_expires_at)`,
      )
      .run(now, now);
    this.db
      .query(
        `UPDATE runs SET status = 'queued', started_at = NULL, lease_hash = NULL, lease_expires_at = NULL, deadline_at = NULL
         WHERE status = 'running' AND lease_expires_at <= ? AND attempts < ?`,
      )
      .run(now, MAX_ATTEMPTS);
    this.db
      .query(
        `UPDATE runs SET status = 'error', finished_at = lease_expires_at, log = 'The worker stopped responding.',
           lease_hash = NULL, lease_expires_at = NULL, deadline_at = NULL
         WHERE status = 'running' AND lease_expires_at <= ?`,
      )
      .run(now);
  }

  purge(): void {
    const cutoff = this.now() - LOG_RETENTION_MS;
    this.db.query("UPDATE runs SET log = NULL WHERE log IS NOT NULL AND finished_at < ?").run(cutoff);
    this.db.query("DELETE FROM deliveries WHERE received_at < ?").run(cutoff);
    this.db.query("DELETE FROM delivery_runs WHERE created_at < ? AND delivery_id NOT IN (SELECT id FROM delivery_claims)").run(cutoff);
    this.db.query("DELETE FROM attempts WHERE started_at + limit_ms < ?").run(this.now() - 2 * DAY);
    this.purgeDeletedUsage();
  }

  claimDelivery(id: string): DeliveryClaim {
    return this.db.transaction((): DeliveryClaim => {
      if (this.db.query<{ id: string }, [string]>("SELECT id FROM deliveries WHERE id = ?").get(id)) return "duplicate";
      const claimed = this.db
        .query("INSERT OR IGNORE INTO delivery_claims(id, claimed_at) VALUES (?, ?)")
        .run(id, this.now()).changes === 1;
      return claimed ? "claimed" : "inflight";
    }).immediate();
  }

  completeDelivery(id: string): void {
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO deliveries(id, received_at) VALUES (?, ?)").run(id, this.now());
      this.db.query("DELETE FROM delivery_claims WHERE id = ?").run(id);
    }).immediate();
  }

  releaseDelivery(id: string): void {
    this.db.query("DELETE FROM delivery_claims WHERE id = ?").run(id);
  }

  recoverDeliveries(): void {
    this.db.transaction(() => {
      // 크래시 전 enqueue 까지 끝난 delivery 는 run 과 연결되어 있으므로 완료로 표시한다(재전송 시 중복 run 방지).
      this.db
        .query(
          `INSERT OR IGNORE INTO deliveries(id, received_at)
           SELECT c.id, c.claimed_at FROM delivery_claims c JOIN delivery_runs r ON r.delivery_id = c.id`,
        )
        .run();
      this.db.query("DELETE FROM delivery_claims").run();
    }).immediate();
  }

  // 재시도 예산(check_tries·check_next_at)은 지금 단계의 것이다. 단계가 바뀔 때 runs_check_reset 트리거가 예산을
  // 되돌리므로 여기서는 저장된 예산을 그대로 지킨다. 이미 보낸 단계는 남은 실패 재시도가 없으면 다시 보내지 않는다.
  dueChecks(limit: number): { id: string; sha: string; repo: Repository; stage: CheckStage; conclusion: CheckStage; checkId: number | null; sent: boolean; note?: CheckNote }[] {
    const rows = this.db
      .query<DueCheckRow, [number, number, number]>(DUE_CHECKS_SQL)
      .all(MAX_CHECK_TRIES, this.now(), limit);
    return rows.map((row) => {
      const scope = scopeNote(row.status, row.log, row.neutral_reason);
      const reason = row.status === "error" ? errorReason("error", row.log) : null;
      const billed = row.status === "error" ? row.billed_seconds : 0;
      const closed = closeReason(row.status, row.close_reason);
      const disk = row.status === "error" && isDiskShortage(row.status, row.log);
      // The stored code comes first: every test below reads the log, which the job can write.
      const note = closed
        ? closeNote(closed, billed)
        : row.status === "error" && row.log === DEBT_LOG
          ? creditNote("refused", this.config.origin, row.balance)
        : isNoTests(row.status, row.log)
          ? noTestsNote(row.log)
          : disk
            ? {
                title: "Needs a bigger runner / 더 큰 러너가 필요함",
                summary: billed > 0
                  ? `${reason}\n\nThis run went to a bigger runner and also ran out of disk. The time it used was charged (${billed} seconds). / 큰 러너로 보낸 실행도 디스크가 부족했어요. 이 실행이 쓴 시간만큼(${billed}초) 요금이 나왔어요.`
                  : row.repo_bigger === 1
                    ? `${reason}\n\nNo credits were charged for this run. From the next run of this repository we use a bigger runner; even if that runner also runs out of disk, the time it uses is charged. / 이 실행은 크레딧이 차감되지 않았어요. 이 저장소의 다음 실행부터는 큰 러너로 가며, 그때는 디스크가 부족해도 쓴 시간만큼 요금이 나와요.`
                    : `${reason}\n\nNo credits were charged for this run. / 이 실행은 크레딧이 차감되지 않았어요.`,
              }
            : reason
              ? billed > 0
                ? { title: "OpenCI could not run this / OpenCI가 실행하지 못함", summary: `${reason}\n\nThis is an OpenCI limit, not a test failure. The time it used was charged (${billed} seconds). / 테스트 실패가 아니라 OpenCI 제한이에요. 이 실행이 쓴 시간만큼(${billed}초) 요금이 나왔어요.` }
                : { title: "OpenCI could not run this / OpenCI가 실행하지 못함", summary: `${reason}\n\nThis is an OpenCI limit, not a test failure. / 테스트 실패가 아니라 OpenCI 제한이에요.${NEEDS_MORE_MEMORY.test(reason) ? "\n\nNo credits were charged for this run. / 이 실행은 크레딧이 차감되지 않았어요." : ""}` }
              : finishedNote(scope, skippedSecretsNote(row.status, row.log, scope?.leftOut))
                ?? (row.status === "queued" && row.user_id !== null && standing(row.balance, this.credits) === "back"
                  ? creditNote("back", this.config.origin, row.balance)
                  : row.status === "queued" ? this.waitingNote(row.run_id, row.user_id) : undefined);
      return {
        id: row.run_id,
        sha: row.sha,
        repo: { id: row.repo_id, fullName: row.full_name, installationId: row.installation_id, defaultBranch: row.default_branch },
        stage: STAGE_FOR_STATUS[row.status],
        // 저장하는 단계는 그대로 두고 GitHub 에 보내는 결론만 바꾼다.
        conclusion: (row.status === "failed" ? row.neutral_reason !== null : scope?.incomplete) ? "neutral" : STAGE_FOR_STATUS[row.status],
        checkId: row.check_id,
        // 이 단계는 이미 보냈고 중복 정리만 남았다.
        sent: row.check_id !== null && row.check_stage === STAGE_FOR_STATUS[row.status],
        note,
      };
    });
  }

  /**
   * Why a queued run does not start yet: how many of the account's runs were in line before it, counted when its check is sent.
   * The check is not sent again as the line moves, since every update is a request on the customer's installation. Null when it is next.
   */
  private waitingNote(runId: string, userId: number | null): CheckNote | undefined {
    if (userId === null) return undefined;
    const ahead = this.db.query<{ n: number }, [number, string]>(`SELECT COUNT(*) n FROM runs x JOIN runs r ON r.id = ?2
      WHERE x.user_id = ?1 AND x.status IN ('queued', 'running') AND (x.created_at, x.id) < (r.created_at, r.id)`).get(userId, runId)!.n;
    const together = this.userConcurrency(userId);
    if (ahead < together) return undefined;
    return {
      title: `Waiting in line: ${ahead} of your runs ${ahead === 1 ? "is" : "are"} ahead / 대기 중: 앞에 ${ahead}개`,
      summary: [
        `Your account runs ${together} at a time, so this run starts when the ones before it have finished. The number is from when this run joined the line. A new commit to the pull request takes the place of this one. Up to ${this.config.limits.accountActive} runs can wait.`,
        `계정당 동시에 ${together}개씩 돌리므로, 앞의 실행이 끝나면 시작합니다. 앞의 개수는 줄에 섰을 때의 수입니다. PR에 새 커밋을 올리면 이 실행 대신 그 커밋을 돌립니다. 최대 ${this.config.limits.accountActive}개까지 기다릴 수 있습니다.`,
        `${this.config.origin}/app/`,
      ].join("\n\n"),
    };
  }

  /**
   * 보낼 체크 하나를 맡는다. 배포 중에는 두 서버가 같은 DB 를 쓰므로, 맡은 서버만 만들고 고쳐야 체크가 둘이 되거나 옛 상태가
   * 새 상태를 덮지 않는다. 맡은 서버가 죽으면 CHECK_LEASE_MS 뒤에 다른 서버가 맡는다.
   */
  claimCheck(): (ReturnType<Store["dueChecks"]>[number] & { lease: number }) | null {
    return this.db.transaction(() => {
      const [due] = this.dueChecks(1);
      if (!due) return null;
      const lease = this.now() + CHECK_LEASE_MS;
      this.db.query("UPDATE runs SET check_lease_until = ? WHERE id = ?").run(lease, due.id);
      return { ...due, lease };
    }).immediate();
  }

  /**
   * 맡은 것을 놓는다. 그사이 시간이 지나 다른 서버가 맡았으면 false 이고, 늦게 끝난 요청이 새 상태를 덮거나 체크를 하나 더
   * 만들었을 수 있으므로 지금 단계를 다시 보내게 한다. 지금 맡은 서버도 그 체크를 못 봤을 수 있어 그 서버의 맡음도 무효로
   * 하되(값을 바꿈) 시간은 남겨서, 둘 다 끝난 뒤에 한 서버만 다시 보낸다.
   */
  private releaseCheck(id: string, lease: number, checkId: number | null = null): boolean {
    if (this.db.query("UPDATE runs SET check_lease_until = 0 WHERE id = ? AND check_lease_until = ?").run(id, lease).changes === 1) return true;
    this.db
      .query("UPDATE runs SET check_id = COALESCE(check_id, ?), check_stage = NULL, check_lease_until = check_lease_until + (check_lease_until > 0) WHERE id = ?")
      .run(checkId, id);
    return false;
  }

  // 체크가 나가 있는 사이에 상태(=단계)가 바뀔 수 있다. 예전 단계의 늦은 성공이 지금 단계를 '보냄'으로 표시하거나
  // 지금 단계의 실패 예산을 지우면 안 되므로, 시도한 단계가 지금 단계일 때만 적는다. 지금 단계는 트리거가 되돌려
  // 둔 새 예산으로 다시 배달되므로 잃는 보고는 없다. 다만 예전 단계의 늦은 응답이 GitHub 에서 새로 만든 체크 런의
  // id 는 아직 id 가 없을 때만 남긴다. 그래야 다음 단계가 같은 체크 런을 PATCH 하고, 중복 체크 런을 POST 하지 않는다.
  // duplicateLeft: 보냈지만 이 run 의 다른 체크를 끝내지 못했다. 보낸 단계로 적고 재시도 횟수를 새로 시작해 정리만 다시 한다.
  checkReported(id: string, stage: CheckStage, checkId: number, lease: number, duplicateLeft = false): void {
    this.db.transaction(() => {
      if (!this.releaseCheck(id, lease, checkId)) return;
      const row = this.db
        .query<{ status: RunStatus; check_id: number | null }, [string]>("SELECT status, check_id FROM runs WHERE id = ?")
        .get(id);
      if (!row) return;
      if (STAGE_FOR_STATUS[row.status] !== stage) {
        // 맡는 규칙을 모르는 이전 버전의 서버가 그사이 지금 단계를 보냈을 수 있다. 이 응답이 그것을 덮었으므로 다시 보낸다.
        this.db.query("UPDATE runs SET check_id = COALESCE(check_id, ?), check_stage = NULL WHERE id = ?").run(checkId, id);
        return;
      }
      this.db
        .query("UPDATE runs SET check_id = ?, check_stage = ?, check_tries = ?, check_next_at = ? WHERE id = ?")
        .run(checkId, stage, Number(duplicateLeft), duplicateLeft ? this.now() + checkDelay(1) : 0, id);
    }).immediate();
  }

  // 실패는 그 체크가 속한 단계의 예산만 쓴다. 체크가 나가 있는 사이 상태가 바뀌었으면 그 실패는 예전 단계의 것이고
  // 지금 단계는 이미 새 예산을 받았으므로 아무것도 쓰지 않는다(늦은 실패가 새 단계의 예산을 깎으면 최종 판정이 영영 빠진다).
  checkFailed(id: string, stage: CheckStage, lease: number): void {
    this.db.transaction(() => {
      if (!this.releaseCheck(id, lease)) return;
      const row = this.db
        .query<{ status: RunStatus; check_tries: number }, [string]>("SELECT status, check_tries FROM runs WHERE id = ?")
        .get(id);
      if (!row) return;
      if (STAGE_FOR_STATUS[row.status] !== stage) {
        // 답만 잃고 GitHub 에는 적용됐을 수 있다. checkReported 와 같은 이유로 지금 단계를 다시 보낸다.
        this.db.query("UPDATE runs SET check_stage = NULL WHERE id = ?").run(id);
        return;
      }
      const tries = row.check_tries + 1;
      this.db.query("UPDATE runs SET check_tries = ?, check_next_at = ? WHERE id = ?").run(tries, this.now() + checkDelay(tries), id);
    }).immediate();
  }
}
