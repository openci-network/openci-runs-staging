import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { Config } from "./config";
import { balanceSql, NO_LIMIT } from "./credits";
import { dailySpend, heldMsSql, nonJobActiveSql, openJobSql } from "./fish-ledger";
import { Fishbowl, FishbowlError, fishbowlBase, reservation, spendPolicy, WAITS, type RunnerJob, type SpendPolicy, type WaitReason } from "./fishbowl";
import { GitHubError, RepoUnavailableError, type RunnerTarget, type RunnersApp } from "./github";
import { JIT_TIMEOUT_SEC, JitStore, outcomeOf, runnerName, runnerSize } from "./jit";
import { Store } from "./store";
import type { RunStatus } from "./types";

const MAX_STARTS_PER_TICK = 5;
const RETRY_AFTER_MS = 30_000;
// 시작 응답을 잃어버린 주문을 ref 로 찾아보는 기간. fishbowl 시작 요청 제한(75초)보다 길다.
const START_LOST_MS = 180_000;
// How often a start is asked for when fishbowl could not carry it out, as many times as it tries an order of its own.
const MAX_LOST_STARTS = 3;
const COMPLETED_WEBHOOK_WAIT_MS = 120_000;
// 활성 job 의 GitHub 상태 대조 간격. GitHub API 한도를 지키면서 취소 감지 지연을 이 간격 안으로 묶는다.
const JOB_RECHECK_MS = 60_000;
// 활성 주문은 한 번에 이만큼씩 키셋(requested_at, id)으로 이어 읽는다. 상한 없이 모든 활성 주문을 동기화한다.
const ACTIVE_PAGE = 20;
type ActiveCursor = { requestedAt: number; id: string };
// 닫힌 run 의 러너 정리도 키셋(finished_at, id) 쪽을 이어 읽는다. 계속 실패하는 앞 쪽이 새 행을 가리지 않는다.
const CLOSED_PAGE = 20;
type ClosedCursor = { finishedAt: number; id: string };
const RUNNER_EXIT_GRACE_MS = 60_000;
const RUNNER_OVERRUN_MS = 60_000;
// 한도+overrun 을 넘긴 job 에 정지 요청을 보내는 최대 횟수(접수된 요청만 센다)와 요청 사이 간격. 그래도 provider 가 running 이면 정산한다.
const MAX_OVERRUN_STOPS = 2;
const OVERRUN_STOP_RETRY_MS = 60_000;
const OVERRUN_NOTE = "The OpenCI runner exceeded the job timeout.";
const UNSTARTED_NOTE = "The OpenCI runner did not start in time.";
const SIZE_NOTE = "no runner of this size: no OpenCI runner of this size is online right now. Try again later; no credits were charged.";
const ACCESS_NOTE = "OpenCI Runners cannot register a runner for this organization. Check that the app is installed on the organization with the Self-hosted runners permission and that the repository is public.";

type JitOrderRow = { state: string; started_at: number | null; seconds: number | null; ended_at: number | null; finished_at: number | null };
type JitSnapshot = { started: number | null; settled: boolean; ended: number | null; seconds: number };

export type JitTicket = {
  id: string;
  repo: string;
  repo_id: number;
  user_id: number | null;
  status: RunStatus;
  label: string;
  gh_install: number | null;
  gh_job_id: number | null;
  run_finished: number | null;
  requested_at: number | null;
  ref_run: string | null;
  order_id: string | null;
  gh_runner: number | null;
};

const JOIN = `SELECT r.id,r.repo,r.repo_id,r.user_id,r.status,r.runner_label AS label,r.gh_install,r.gh_job_id,r.finished_at AS run_finished,
  o.requested_at,o.ref_run,o.order_id,o.gh_runner
  FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id`;

// JIT 주문도 fish_orders 에 run_id 로 한 줄이다. 그래서 크레딧(spentSql)·일일 지출·활동 집계가 디스패치 주문과 같은 장부를 읽는다.
export class JitLedger {
  constructor(readonly db: Database, private store: Store, readonly jit: JitStore, private now: () => number) {}

  // after 보다 뒤의 주문만 requested_at, id 순서로 최대 ACTIVE_PAGE 건 돌려준다. 커서가 없으면 첫 쪽이다.
  active(after: ActiveCursor | null = null): JitTicket[] {
    return this.db.query<JitTicket, [number | null, string | null]>(`${JOIN} WHERE r.source='jit' AND o.requested_at IS NOT NULL
      AND o.finished_at IS NULL AND (?1 IS NULL OR o.requested_at > ?1 OR (o.requested_at = ?1 AND r.id > ?2))
      ORDER BY o.requested_at, r.id LIMIT ${ACTIVE_PAGE}`).all(after?.requestedAt ?? null, after?.id ?? null);
  }

  // 닫힌 JIT run 중 러너 삭제가 실패해 gh_runner 가 남은 것들. 진행 중 주문(requested_at 있음, finished_at 없음)은 건드리지 않는다.
  // after 보다 뒤의 행만 finished_at, id 순서로 최대 CLOSED_PAGE 건 돌려준다. 커서가 없으면 첫 쪽이다.
  closedRunners(after: ClosedCursor | null = null): { id: string; repo: string; repo_id: number; gh_install: number; gh_runner: number; finished_at: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_runner: number; finished_at: number }, [number | null, string | null]>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,o.gh_runner,COALESCE(r.finished_at,0) AS finished_at
       FROM runs r JOIN fish_orders o ON o.run_id=r.id
       WHERE r.source='jit' AND r.status IN ('cancelled','error') AND o.gh_runner IS NOT NULL
       AND r.gh_install IS NOT NULL AND (o.requested_at IS NULL OR o.finished_at IS NOT NULL)
       AND (?1 IS NULL OR COALESCE(r.finished_at,0) > ?1 OR (COALESCE(r.finished_at,0) = ?1 AND r.id > ?2))
       ORDER BY COALESCE(r.finished_at,0), r.id LIMIT ${CLOSED_PAGE}`).all(after?.finishedAt ?? null, after?.id ?? null);
  }

  // 주문 이동으로 대기 행에서 밀려난 삭제 대기 러너 번호들. 정리될 때까지 보관한다.
  staleRunners(): { id: string; repo: string; repo_id: number; gh_install: number; gh_runner: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_runner: number }, []>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,o.stale_runner AS gh_runner FROM runs r JOIN fish_orders o ON o.run_id=r.id
       WHERE r.source='jit' AND o.stale_runner IS NOT NULL AND r.gh_install IS NOT NULL`).all();
  }

  clearStaleRunner(id: string) {
    this.db.query("UPDATE fish_orders SET stale_runner=NULL WHERE run_id=?").run(id);
  }

  // 같은 설치(조직) 또는 같은 사용자의 JIT 주문이 진행 중이면 다음 run 은 기다린다. 사용자가 동시 한도만큼 점유 중이면(디스패치 run 실행 중·주문 포함) 기다린다.
  // 잔고가 거절선 이하인 계정의 이미 대기 중인 run 도 시작하지 않는다.
  // 연결된 사용자가 없는 조직의 run 은 주문하지 않고 대기열에 둔다(JitStore.adopt 가 사용자가 생기면 붙인다).
  next(): JitTicket | null {
    const checkHeld = this.store.credits.refuse !== NO_LIMIT;
    const held = checkHeld
      ? `AND (${openJobSql("r.user_id")} = 0 OR ${balanceSql("r.user_id")} * 1000 - ${heldMsSql("r.user_id")} > $refuse * 1000)`
      : "";
    return this.db.query<JitTicket, { $lastSeen: number; $back: number; $refuse: number; $now: number }>(`${JOIN} WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
      AND r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
      AND (o.last_seen IS NULL OR o.last_seen <= $lastSeen)
      AND NOT EXISTS (SELECT 1 FROM fish_orders a JOIN runs x ON x.id=a.run_id
        WHERE x.source='jit' AND a.requested_at IS NOT NULL AND a.finished_at IS NULL
        AND (x.gh_install=r.gh_install OR COALESCE(a.payer,x.user_id)=r.user_id))
      AND ${nonJobActiveSql("r.user_id", this.store)}
      AND ${balanceSql("r.user_id")} > $refuse ${held}
      ORDER BY ${balanceSql("r.user_id")} <= $back,r.created_at,r.id LIMIT 1`)
      .get({ $lastSeen: this.now() - RETRY_AFTER_MS, $back: this.store.credits.backOfQueue, $refuse: this.store.credits.refuse, $now: this.now() });
  }

  target(t: JitTicket): RunnerTarget {
    return { installationId: t.gh_install!, repoId: t.repo_id, fullName: t.repo };
  }

  // 하루 상한에서 job 한 건의 최악 비용(지금 고를 수 있는 최고 초당 단가 x 제한 시간)을 미리 잡는다. 끝나면 실제 청구액으로 바뀐다.
  reserve(t: JitTicket, policy: SpendPolicy, rateUusdPerSec: number): boolean {
    return this.db.transaction(() => {
      if (this.next()?.id !== t.id) return false;
      const now = this.now();
      const reserved = reservation(JIT_TIMEOUT_SEC, rateUusdPerSec);
      if (dailySpend(this.db, now) + reserved > policy.daily) {
        if (this.waitAll(WAITS.limit)) console.error("OpenCI: the daily spending limit is reached, so new runner jobs wait");
        return false;
      }
      this.db.query(`INSERT INTO fish_orders(run_id,ref_run,state,requested_at,reserved,timeout_sec,last_seen)
        VALUES (?,?,'dispatching',?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET
        ref_run=excluded.ref_run,state='dispatching',capacity_limited=0,requested_at=excluded.requested_at,reserved=excluded.reserved,
        timeout_sec=excluded.timeout_sec,last_seen=excluded.last_seen`).run(t.id, t.id, now, reserved, JIT_TIMEOUT_SEC, now);
      return true;
    }).immediate();
  }

  // 기다리는 라벨 실행 모두에 같은 이유를 적는다. 돈 상한이나 매물 없음은 어느 실행에나 같기 때문이다. 처음 이 이유로 기다리는 실행이 있으면 true.
  waitAll(reason: WaitReason): boolean {
    return this.db.transaction(() => {
      const news = this.db.query(`SELECT 1 FROM runs r LEFT JOIN fish_orders o ON o.run_id=r.id WHERE r.source='jit' AND r.status='queued'
        AND o.requested_at IS NULL AND o.finished_at IS NULL AND COALESCE(o.capacity_limited,0)<>? LIMIT 1`).get(reason) !== null;
      this.db.query(`INSERT INTO fish_orders(run_id,state,capacity_limited,last_seen)
        SELECT r.id,'waiting',?1,?2 FROM runs r WHERE r.source='jit' AND r.status='queued'
        ON CONFLICT(run_id) DO UPDATE SET state='waiting',capacity_limited=excluded.capacity_limited,last_seen=excluded.last_seen
        WHERE fish_orders.requested_at IS NULL AND fish_orders.finished_at IS NULL`).run(reason, this.now());
      return news;
    }).immediate();
  }

  // 시작되지 않은 것이 확실할 때만 예약을 되돌린다. run 은 대기열에 남고 RETRY_AFTER_MS 뒤에 다시 뽑힌다.
  release(id: string, reason: WaitReason = WAITS.runner) {
    this.db.query(`UPDATE fish_orders SET state='waiting',requested_at=NULL,reserved=0,capacity_limited=?,last_seen=?
      WHERE run_id=? AND order_id IS NULL AND finished_at IS NULL`).run(reason, this.now(), id);
  }

  // 시작을 기다리는 동안 설치 웹훅이 run 을 닫았을 수 있다. 지금 상태를 다시 읽는다.
  status(id: string): RunStatus | null {
    return this.db.query<{ status: RunStatus }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)?.status ?? null;
  }

  // GitHub 이 아직 러너를 기다린다고 답한 job 의 run 을 대기열로 돌려 새로 발주한다.
  requeue(id: string, jobId: number) {
    this.db.query(`UPDATE runs SET status='queued',started_at=NULL WHERE id=? AND gh_job_id=? AND status='running'
      AND NOT EXISTS (SELECT 1 FROM fish_orders o WHERE o.run_id=runs.id AND o.requested_at IS NOT NULL AND o.finished_at IS NULL)`).run(id, jobId);
  }

  // 진행 중(running)인데 열린 주문이 없는 JIT run. 규칙이 주문을 옮기지 못한 예외도 GitHub 과 대조해 닫는다.
  orphans(): { id: string; repo: string; repo_id: number; gh_install: number; gh_job_id: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_job_id: number }, []>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,r.gh_job_id FROM runs r
       WHERE r.source='jit' AND r.status='running' AND r.gh_install IS NOT NULL AND r.gh_job_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM fish_orders o WHERE o.run_id=r.id AND o.requested_at IS NOT NULL AND o.finished_at IS NULL)`).all();
  }

  setRunner(id: string, runnerId: number | null) {
    // Closed orders are final, except that runner cleanup (dropRunner -> setRunner(id, null)) must still clear gh_runner.
    this.db.query("UPDATE fish_orders SET gh_runner=? WHERE run_id=? AND (finished_at IS NULL OR ? IS NULL)").run(runnerId, id, runnerId);
  }

  private row(id: string): JitOrderRow | null {
    return this.db.query<JitOrderRow, [string]>(
      "SELECT state,started_at,seconds,ended_at,finished_at FROM fish_orders WHERE run_id=?").get(id) ?? null;
  }

  private snapshot(j: RunnerJob, now: number): JitSnapshot {
    return {
      started: j.start !== null && j.start <= now ? j.start : null,
      settled: j.end !== null || ["done", "stopped", "failed"].includes(j.status),
      ended: j.end,
      seconds: j.seconds,
    };
  }

  // One latest-observation rule for both observe() and settle(): once a settled observation is recorded, a stale one
  // (no end, or an older end) must not lower seconds or bring back a running state. A settled observation with a
  // same or newer end is a provider correction and replaces it.
  private stale(row: JitOrderRow, snapshot: JitSnapshot): boolean {
    const settledRow = row.ended_at !== null || ["done", "stopped", "failed"].includes(row.state);
    if (settledRow) {
      if (!snapshot.settled) return true;
      if (snapshot.ended === null) {
        if (row.ended_at !== null || (row.seconds !== null && snapshot.seconds < row.seconds)) return true;
      } else if (row.ended_at !== null && snapshot.ended < row.ended_at) return true;
    } else if (!snapshot.settled) {
      if (row.started_at !== null && snapshot.started === null) return true;
      if (row.seconds !== null && snapshot.seconds < row.seconds) return true;
    }
    return false;
  }

  // Returns false for a stale observation of an open order so callers do not settle or act on it;
  // a missing or closed row writes nothing and returns true.
  observe(t: JitTicket, j: RunnerJob): boolean {
    return this.db.transaction(() => {
      const row = this.row(t.id);
      if (!row || row.finished_at !== null) return true;
      const now = this.now();
      const snapshot = this.snapshot(j, now);
      if (this.stale(row, snapshot)) return false;
      const state = j.status === "starting" ? "dispatching" : j.status;
      this.db.query(`UPDATE fish_orders SET order_id=?,state=?,runner=COALESCE(?,runner),started_at=COALESCE(started_at,?),
        seconds=?,ended_at=COALESCE(?,ended_at),capacity_limited=0,last_seen=?,reserved=COALESCE(?,reserved) WHERE run_id=? AND finished_at IS NULL`)
        .run(j.id, state, j.runner, snapshot.started, j.seconds, j.end, now, j.rate === null ? null : reservation(JIT_TIMEOUT_SEC, j.rate), t.id);
      return true;
    }).immediate();
  }

  // 청구액을 알면 확정하고, 모르면(주문을 잃음) 예약액이 그날 지출로 남는다.
  // 시작 전(start=null)에 끝난 job 은 고객 초(seconds)를 0으로 두되, 공급자가 보고한 우리 지출(charged_uusd)은 그대로 적는다.
  // A settle with a snapshot older than the row's current observation is a no-op, leaving the row open for the newer pump/tick.
  settle(t: JitTicket, j: RunnerJob | null): boolean {
    return this.db.transaction(() => {
      const row = this.row(t.id);
      if (!row || row.finished_at !== null) return false;
      const now = this.now();
      // A lost job has no snapshot; like the base behavior it still closes the row and keeps recorded seconds,
      // so the account's open-order slot is freed. A non-null snapshot must pass the shared latest check.
      if (j !== null && this.stale(row, this.snapshot(j, now))) return false;
      const neverStarted = j !== null && j.start === null;
      this.db.query(`UPDATE fish_orders SET state='closed',finished_at=?,seconds=COALESCE(?,seconds),charged_uusd=?,
        capacity_limited=0,last_seen=? WHERE run_id=? AND finished_at IS NULL`).run(j?.end ?? now, neverStarted ? 0 : j?.seconds ?? null, j?.charged ?? null, now, t.id);
      return true;
    }).immediate();
  }
}

type Partners = {
  github: Pick<RunnersApp, "job" | "jitConfig" | "deleteRunner">;
  buyer: Pick<Fishbowl, "policy" | "lockedRate" | "startRunnerJob" | "runnerJob" | "runnerJobs" | "stopRunnerJob">;
  stopped: () => boolean;
  log: (message: string) => void;
};

// runs-on 라벨 job 의 유료 레인. 디스패치 레인(Pump)과 따로 돌고, 일일 지출 상한만 같은 장부로 나눠 쓴다.
export class JitPump {
  constructor(private ledger: JitLedger, private partners: Partners, private now = Date.now) {}

  // end 없이 끝났다고 본 fishbowl job 의 첫 관찰 시각. 이 시각부터 웹훅 유예를 재서 영원히 기다리지 않는다.
  private terminalSince = new Map<string, number>();
  // 활성 job 의 GitHub 상태를 마지막으로 대조한 시각. 이 간격 안에는 다시 묻지 않는다.
  private recheckedAt = new Map<string, number>();
  // 한도+overrun 을 넘겼거나 시작 전 한도를 넘긴 job 에 보낸 정지 요청 횟수와 마지막 시각, 닫을 때 남길 이유와 상한.
  private overrunStops = new Map<string, { count: number; at: number; note: string; max: number }>();
  // Starts that left no job behind, by run. In memory only: a restart allows the tries again.
  private lostStarts = new Map<string, number>();
  // 닫힌 run 러너 정리에서 마지막으로 본 쪽의 끝. 다음 틱은 이 뒤부터 읽는다.
  private closedAfter: ClosedCursor | null = null;

  private get jit() {
    return this.ledger.jit;
  }

  // 기다린 뒤 다시 읽는 현재 run·주문. 주문이 다른 run 으로 옮겨졌거나 닫혔으면 null.
  private refresh(t: JitTicket): JitTicket | null {
    const fresh = this.jit.rule.current(t.id, t.gh_install);
    if (!fresh || !fresh.order || fresh.order.requested_at === null || fresh.order.finished_at !== null) return null;
    return { ...t, status: fresh.run.status, gh_job_id: fresh.run.gh_job_id, ref_run: fresh.order.ref_run ?? fresh.order.run_id,
      order_id: fresh.order.order_id, gh_runner: fresh.order.gh_runner,
      requested_at: fresh.order.requested_at, gh_install: fresh.run.gh_install, repo: fresh.run.repo, repo_id: fresh.run.repo_id };
  }

  async tick() {
    let failure: unknown;
    this.jit.adopt();
    await this.cleanupClosed();
    // 쪽을 이어 읽으며 활성 주문을 모두 동기화한다. 다음 쪽은 항상 이전 쪽 마지막 키보다 뒤라서 끝난다.
    let after: ActiveCursor | null = null;
    for (;;) {
      const page = this.ledger.active(after);
      for (const t of page) {
        try {
          await this.sync(t);
        } catch (error) {
          failure ??= error;
        }
      }
      if (page.length < ACTIVE_PAGE) break;
      const last = page[page.length - 1]!;
      after = { requestedAt: last.requested_at!, id: last.id };
    }
    await this.cleanupStaleRunners();
    await this.reconcileOrphans();
    // 정지 스위치는 티켓마다 다시 읽는다. 앞선 start 의 대기가 끝나는 사이에 켜졌을 수 있다.
    for (let i = 0; i < MAX_STARTS_PER_TICK && !this.partners.stopped(); i++) {
      const t = this.ledger.next();
      if (!t) break;
      try {
        if (!await this.start(t)) break;
      } catch (error) {
        failure ??= error;
        break;
      }
    }
    if (failure) throw failure;
  }

  // 닫힌 run 의 일회용 러너 삭제가 실패했으면 다음 틱 또는 쪽을 다 돈 뒤 다시 지운다.
  // 쪽을 이어 읽어 실패한 오래된 행이 새 행을 가리지 않게 하고, 끝에 닿으면 처음부터 다시 돈다.
  private async cleanupClosed() {
    let rows = this.ledger.closedRunners(this.closedAfter);
    if (this.closedAfter && rows.length === 0) {
      // 지난 쪽이 끝이었다. 같은 틱에서 첫 쪽부터 다시 지운다.
      this.closedAfter = null;
      rows = this.ledger.closedRunners(null);
    }
    for (const row of rows) {
      await this.dropRunner(row.id, { installationId: row.gh_install, repoId: row.repo_id, fullName: row.repo }, row.gh_runner);
    }
    const last = rows[rows.length - 1];
    this.closedAfter = rows.length < CLOSED_PAGE || !last ? null : { finishedAt: last.finished_at, id: last.id };
  }

  private async cleanupStaleRunners() {
    for (const row of this.ledger.staleRunners()) {
      try {
        await this.partners.github.deleteRunner({ installationId: row.gh_install, repoId: row.repo_id, fullName: row.repo }, row.gh_runner);
        this.ledger.clearStaleRunner(row.id);
      } catch (error) {
        this.partners.log(`stale runner cleanup for ${row.id} pending: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // 닫힌 러너가 실제로 형제 job 을 실행 중인지 GitHub job 의 runner_name 으로 확인한다.
  // 일시 오류는 "모름"으로 돌려 이번 틱에는 멈추지 않고 다음 틱에 다시 확인한다.
  private async runningSibling(ticket: JitTicket): Promise<{ jobId: number; runnerName: string | null; runnerId: number | null } | "none" | "unknown"> {
    if (ticket.gh_install === null) return "none";
    const runner = runnerName(ticket.ref_run ?? ticket.id);
    for (const sibling of this.jit.rule.siblings(ticket.id, ticket.gh_install, ticket.repo_id, ticket.label)) {
      let flow: Awaited<ReturnType<Partners["github"]["job"]>>;
      try {
        flow = await this.partners.github.job(this.ledger.target(ticket), sibling.gh_job_id);
      } catch (error) {
        if (error instanceof RepoUnavailableError) continue;
        this.partners.log(`sibling job check for ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        return "unknown";
      }
      if (flow && flow.status === "in_progress" && flow.runnerName === runner) {
        return { jobId: sibling.gh_job_id, runnerName: flow.runnerName, runnerId: flow.runnerId ?? null };
      }
    }
    return "none";
  }

  // 러너를 멈춰도 남의 job 이 죽지 않는지 답한다. GitHub 가 등록을 지웠으면(이미 없어진 것 포함) 도는 job 도, 새로 받을 job 도 없다.
  // 422 는 러너가 job 을 도는 중이라는 답이라, 그것이 닫힌 run 자신의 job 일 때만 멈춘다. 앱이 정지·삭제됐으면 그 설치의 run 은
  // 웹훅이 이미 모두 닫았다. 나머지(장애·시간 초과·한도)는 모르는 것이므로 멈추지 않고 다음 틱에 다시 묻는다.
  private async deregister(t: JitTicket): Promise<boolean> {
    if (!t.gh_runner) return true;
    const { github, log } = this.partners;
    try {
      await github.deleteRunner(this.ledger.target(t), t.gh_runner);
      this.ledger.setRunner(t.id, null);
      return true;
    } catch (error) {
      if (error instanceof RepoUnavailableError || error instanceof GitHubError && error.suspended) return true;
      if (error instanceof GitHubError && error.status === 422 && t.gh_job_id !== null) {
        const flow = await github.job(this.ledger.target(t), t.gh_job_id);
        if (flow?.status === "in_progress" && flow.runnerName === runnerName(t.ref_run ?? t.id)) return true;
      }
      log(`runner of ${t.id} not stopped: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  // running 인데 열린 주문이 없는 run 은 GitHub job 상태와 대조한다. 끝났거나 사라졌으면 run 을 닫고,
  // 아직 러너를 기다리면 대기열로 돌리고, 진행 중이면 다음 대조 간격까지 둔다(규칙이 만든 running run 은 항상 주문을 가지므로 예외 복구용).
  private async reconcileOrphans() {
    for (const row of this.ledger.orphans()) {
      const now = this.now();
      const last = this.recheckedAt.get(row.id);
      if (last !== undefined && now - last < JOB_RECHECK_MS) continue;
      this.recheckedAt.set(row.id, now);
      const fresh = this.jit.rule.current(row.id, row.gh_install);
      if (!fresh || fresh.run.status !== "running" || fresh.run.gh_job_id === null) continue;
      if (fresh.order && fresh.order.requested_at !== null && fresh.order.finished_at === null) continue;
      const jobId = fresh.run.gh_job_id;
      let flow: { status: string; conclusion: string | null } | null;
      try {
        flow = await this.partners.github.job({ installationId: row.gh_install, repoId: row.repo_id, fullName: row.repo }, jobId);
      } catch (error) {
        if (!(error instanceof RepoUnavailableError)) {
          // 한 orphan 의 GitHub 오류가 같은 틱의 다른 계정 시작을 막지 않게 한다.
          this.partners.log(`orphan reconciliation for ${row.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        flow = null;
      }
      const after = this.jit.rule.current(row.id, row.gh_install);
      if (!after || after.run.gh_job_id !== jobId) continue;
      if (flow === null || flow.status === "completed") {
        const outcome = flow === null ? "error" : outcomeOf(flow.conclusion);
        this.jit.close(row.id, outcome, flow === null ? "The OpenCI runner stopped before the job finished." : "This job ran on an OpenCI runner.");
      } else if (flow.status === "queued") this.ledger.requeue(row.id, jobId);
    }
  }

  private async start(t: JitTicket): Promise<boolean> {
    const { buyer, github } = this.partners;
    const repo = this.ledger.target(t);
    try {
      if (t.gh_runner) {
        await github.deleteRunner(repo, t.gh_runner);
        this.ledger.setRunner(t.id, null);
      }
      if (this.partners.stopped()) return false;
      const at = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!at || at.status !== "queued" || at.gh_job_id === null) return false;
      const jobId = at.gh_job_id;
      const flow = await github.job(repo, jobId);
      // 기다린 뒤 job 번호나 run 상태가 바뀌었으면 옛 job 의 답으로 닫지 않는다.
      const afterJob = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!afterJob || afterJob.status !== "queued" || afterJob.gh_job_id !== jobId) return false;
      if (flow === null || flow.status === "completed" || flow.status === "in_progress") {
        this.jit.close(t.id, "cancelled", "The job was already picked up or cancelled on GitHub.");
        return true;
      }
      if (this.partners.stopped()) return false;
    } catch (error) {
      return this.refuse(t, error);
    }
    const rate = await buyer.lockedRate();
    // 잠금 단가를 기다리는 동안 정지 스위치가 켜지면 예약하지 않는다.
    if (this.partners.stopped()) return false;
    if (rate === null) {
      this.ledger.waitAll(WAITS.runner);
      return false;
    }
    if (!this.ledger.reserve(t, buyer.policy, rate)) return false;
    let made: Awaited<ReturnType<typeof github.jitConfig>>;
    try {
      made = await github.jitConfig(repo, runnerName(t.id), t.label);
    } catch (error) {
      this.ledger.release(t.id);
      return this.refuse(t, error);
    }
    // 러너 번호는 지우기 전에 적어 둔다. 삭제가 실패(설치 정지 중 403 등)해도 다음 틱이나 쪽을 다 돈 뒤 cleanupClosed 가 다시 지운다.
    this.ledger.setRunner(t.id, made.runnerId);
    // jitConfig 를 기다리는 동안 설치가 중단·삭제되어 웹훅이 run 을 취소하거나 정지 스위치가 켜지면
    // 예약을 풀고 방금 만든 러너를 지우며 시작하지 않는다. 정지 중이면 false 로 시작 루프를 멈춘다.
    const stopped = this.partners.stopped();
    const afterMint = this.jit.rule.current(t.id, t.gh_install)?.run;
    if (stopped || !afterMint || afterMint.status !== "queued") {
      this.ledger.release(t.id);
      await this.dropRunner(t.id, repo, made.runnerId);
      return !stopped;
    }
    let job: RunnerJob;
    try {
      job = await buyer.startRunnerJob({ jitconfig: made.encoded, ref: t.id, maxSeconds: JIT_TIMEOUT_SEC, maxRate: rate, ...runnerSize(t.label) });
    } catch (error) {
      // 요청이 거절됐거나 만들어진 것이 없다고 fishbowl 이 답했다. 응답이 없거나 5xx 면 시작됐을 수 있으므로 sync 가 ref 로 찾는다.
      if (!(error instanceof FishbowlError) || error.status >= 500 && error.status !== 503) throw error;
      this.ledger.release(t.id, [402, 429].includes(error.status) || error.code === "daily_budget" ? WAITS.limit : WAITS.runner);
      await this.dropRunner(t.id, repo, made.runnerId);
      this.partners.log(`runner job for ${t.id} not started: ${error.message}`);
      // No machine of the requested size: waiting would hold the account's one slot forever, so the run ends gray.
      if (error.code === "no_capacity_for_size") {
        this.jit.close(t.id, "error", SIZE_NOTE);
        return true;
      }
      return false;
    }
    this.ledger.observe(t, job);
    return true;
  }

  // 설치·권한 문제는 이 job 의 오류로 닫고, GitHub 장애 같은 일시 오류는 다음 틱에 다시 시도한다.
  private refuse(t: JitTicket, error: unknown): true {
    if (!(error instanceof RepoUnavailableError)) throw error;
    this.jit.close(t.id, "error", ACCESS_NOTE);
    return true;
  }

  private async dropRunner(id: string, repo: RunnerTarget, runnerId: number) {
    try {
      await this.partners.github.deleteRunner(repo, runnerId);
      this.ledger.setRunner(id, null);
    } catch (error) {
      this.partners.log(`runner cleanup for ${id} pending: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async locate(t: JitTicket): Promise<RunnerJob | "pending" | "lost"> {
    const { buyer } = this.partners;
    if (t.order_id) {
      try {
        return await buyer.runnerJob(t.order_id);
      } catch (error) {
        if (error instanceof FishbowlError && error.status === 404) return "lost";
        throw error;
      }
    }
    const found = (await buyer.runnerJobs()).find((j) => j.ref === (t.ref_run ?? t.id));
    if (found) return found;
    return this.now() - (t.requested_at ?? 0) > START_LOST_MS ? "lost" : "pending";
  }

  private async sync(t: JitTicket) {
    const { buyer } = this.partners;
    let ticket = t;
    let status = ticket.status;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.");
      status = "cancelled";
    }
    const job = await this.locate(ticket);
    // 기다린 뒤에는 현재 run·주문을 다시 읽는다. 주문이 다른 run 으로 옮겨졌으면 이 티켓은 끝이다.
    const refreshed = this.refresh(ticket);
    if (!refreshed) return;
    ticket = refreshed;
    status = ticket.status;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.");
      status = "cancelled";
    }
    if (job === "pending") return;
    if (job === "lost") return this.conclude(ticket, status, null);
    // A stale snapshot must not drive a settle, stop or close with older seconds or charge.
    if (!this.ledger.observe(ticket, job)) return;
    const now = this.now();
    if (job.status === "starting" || job.status === "running") {
      // GitHub이 job을 이미 끝냈는데 완료 웹훅이 오지 않았을 수 있다. run 이 아직 진행 중이면 GitHub 의 job 상태를 대조해 먼저 닫는다.
      if (status === "queued" || status === "running") {
        const last = this.recheckedAt.get(ticket.id);
        if (last === undefined || now - last >= JOB_RECHECK_MS) {
          const at = this.refresh(ticket);
          if (!at) return;
          ticket = at;
          status = ticket.status;
          const jobId = ticket.gh_job_id;
          if (jobId === null) return;
          this.recheckedAt.set(ticket.id, now);
          const flow = await this.partners.github.job(this.ledger.target(ticket), jobId)
            .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
          const after = this.refresh(ticket);
          // The job number or order changed while GitHub was answering; discard the old job's answer (#502).
          if (!after || after.gh_job_id !== jobId) return;
          ticket = after;
          status = ticket.status;
          if (status === "queued" || status === "running") {
            if (flow === null || flow.status === "completed") {
              const outcome = flow === null ? "error" : outcomeOf(flow.conclusion);
              this.jit.close(ticket.id, outcome, flow === null ? "The OpenCI runner stopped before the job finished." : "This job ran on an OpenCI runner.");
              status = this.ledger.status(ticket.id) ?? outcome;
            }
          }
        }
      }
      const over = status !== "queued" && status !== "running";
      const exited = over && (status !== "passed" && status !== "failed" || now - (ticket.run_finished ?? now) >= RUNNER_EXIT_GRACE_MS);
      // start 를 보고하지 않은 job 도 주문 뒤 한도+overrun 이 지나면 시작되지 않은 것으로 보고 정지·정산한다.
      // 한도+overrun 을 넘겨 늦게 시작한 job 도 같은 경계로 정지한다. 한 번 정지를 시작한 job 은 끝까지 정지·정산한다.
      const deadline = JIT_TIMEOUT_SEC * 1000 + RUNNER_OVERRUN_MS;
      const late = ticket.requested_at !== null && job.start !== null && job.start - ticket.requested_at > deadline;
      const overrun = job.start !== null
        ? now - job.start > deadline || late
        : ticket.requested_at !== null && now - ticket.requested_at > deadline;
      if (overrun || this.overrunStops.has(ticket.id)) return this.stopOverrun(ticket, status, job);
      if (exited) {
        const stopCheck = this.refresh(ticket);
        if (!stopCheck) return;
        // 진행 중인 job 의 러너를 멈추지 않는다: 정지 스위치나 시간 초과가 아닌 취소/오류 러너가
        // 실제로 형제 job 을 실행 중이면(GitHub job 의 runner_name) 같은 귀속 규칙을 적용하고 멈추지 않는다.
        if ((status === "cancelled" || status === "error") && !this.partners.stopped()) {
          const sibling = await this.runningSibling(stopCheck);
          if (sibling === "unknown") return;
          if (sibling !== "none") {
            this.jit.pickupInProgress(stopCheck.gh_install!, sibling.jobId, sibling.runnerName, sibling.runnerId);
            return;
          }
        }
        // 정지 스위치는 무엇이 돌든 멈춘다. 그 밖에는 러너가 다른 job 을 새로 받을 수 없게 한 뒤에만 멈춘다.
        if (!this.partners.stopped() && !await this.deregister(stopCheck)) return;
        // The lookups awaited GitHub; re-read the order so a webhook that moved it during the wait is not stopped.
        if (!this.refresh(stopCheck)) return;
        await buyer.stopRunnerJob(job.id);
      }
      return;
    }
    await this.conclude(ticket, status, job);
  }

  // 한도+overrun 을 넘긴 job 은 접수된 정지 요청이 상한(보통 MAX_OVERRUN_STOPS)이 될 때까지 OVERRUN_STOP_RETRY_MS 간격으로 다시 보내고,
  // 그 뒤에도 provider 가 running 이면 run 과 주문을 정산한다. 접수되지 않은 요청은 횟수에 세지 않고 주문·예약을 그대로 둔다
  // (job 이 계속 돌며 요금이 나갈 수 있으므로 공급자가 정지를 확인해 주기 전에는 닫지 않는다).
  // start 를 한 번도 보고하지 않은 job 은 아직 요금이 나가지 않았으므로 접수된 정지 요청 한 번과 러너 삭제로 바로 정산한다.
  private async stopOverrun(t: JitTicket, status: RunStatus, job: RunnerJob) {
    const fresh = this.refresh(t);
    if (!fresh) return;
    t = fresh;
    status = t.status;
    const now = this.now();
    let seen = this.overrunStops.get(t.id);
    if (!seen) {
      const deadline = JIT_TIMEOUT_SEC * 1000 + RUNNER_OVERRUN_MS;
      const neverStarted = job.start === null;
      const late = !neverStarted && t.requested_at !== null && job.start! - t.requested_at > deadline;
      seen = { count: 0, at: now, note: neverStarted || late ? UNSTARTED_NOTE : OVERRUN_NOTE, max: neverStarted ? 1 : MAX_OVERRUN_STOPS };
      this.overrunStops.set(t.id, seen);
    } else {
      // 정지가 거절된 사이에 늦게라도 시작한 job 은 달리는 job 이므로 같은 상한(두 번)까지 정지를 확인한다.
      if (job.start !== null && seen.max === 1) seen.max = MAX_OVERRUN_STOPS;
      if (seen.count < seen.max && now - seen.at < OVERRUN_STOP_RETRY_MS) return;
    }
    if (seen.count < seen.max) {
      seen.at = now;
      try {
        await this.partners.buyer.stopRunnerJob(job.id);
      } catch (error) {
        // 정지가 접수되지 않았으면 정산하지 않는다. job 이 계속 돌 수 있으므로 다음 간격에 다시 요청한다.
        this.partners.log(`runner stop for ${t.id} not accepted: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const after = this.refresh(t);
      if (!after) return;
      t = after;
      status = t.status;
      seen.count += 1;
      if (seen.count < seen.max) return;
    }
    if (status === "queued" || status === "running") {
      this.jit.close(t.id, "error", seen.note);
      status = this.ledger.status(t.id) ?? "error";
    }
    // 끝까지 돈 job 의 일회용 러너는 스스로 사라지므로, 취소·오류로 끝났거나 시작조차 안 한 경우만 GitHub 에서 지운다.
    if ((status === "cancelled" || status === "error" || job.start === null) && t.gh_runner) await this.dropRunner(t.id, this.ledger.target(t), t.gh_runner);
    this.ledger.settle(t, job);
    this.terminalSince.delete(t.id);
    this.recheckedAt.delete(t.id);
    this.overrunStops.delete(t.id);
  }

  /**
   * A start that failed on fishbowl's side (HTTP 502) leaves no job, and fishbowl does not try it again. While GitHub still waits for
   * a runner the run goes back to the queue (openci#615). It keeps its ref, for which fishbowl never makes a second job.
   */
  private async startAgain(t: JitTicket): Promise<boolean> {
    const lost = (this.lostStarts.get(t.id) ?? 0) + 1;
    if (lost >= MAX_LOST_STARTS || t.order_id !== null || t.gh_job_id === null) return false;
    const flow = await this.partners.github.job(this.ledger.target(t), t.gh_job_id)
      .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
    if (flow?.status !== "queued") return false;
    const after = this.refresh(t);
    if (!after || after.status !== "queued" || after.gh_job_id !== t.gh_job_id || after.order_id !== null) return after === null;
    this.lostStarts.set(t.id, lost);
    this.ledger.release(t.id);
    if (after.gh_runner) await this.dropRunner(t.id, this.ledger.target(after), after.gh_runner);
    return true;
  }

  // 주문이 끝났다. job 의 결과는 GitHub 웹훅이 정하고, 오지 않으면 GitHub 에 직접 묻는다.
  private async conclude(t: JitTicket, current: RunStatus, job: RunnerJob | null) {
    const now = this.now();
    let ticket = this.refresh(t);
    if (!ticket) return;
    let status = ticket.status;
    if (job === null && status === "queued" && await this.startAgain(ticket)) return;
    if (status === "queued" || status === "running") {
      if (job?.start != null) {
        if (job.end === null && !this.terminalSince.has(ticket.id)) this.terminalSince.set(ticket.id, now);
        const ended = job.end ?? this.terminalSince.get(ticket.id)!;
        if (now - ended < COMPLETED_WEBHOOK_WAIT_MS) return;
      }
      let flow: { status: string; conclusion: string | null } | null = null;
      if (job !== null) {
        const at = this.refresh(ticket);
        if (!at) return;
        ticket = at;
        const jobId = ticket.gh_job_id;
        if (jobId !== null) {
          flow = await this.partners.github.job(this.ledger.target(ticket), jobId)
            .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
          const after = this.refresh(ticket);
          // The job number or order changed while GitHub was answering; discard the old job's answer (#502).
          if (!after || after.gh_job_id !== jobId) return;
          ticket = after;
          status = ticket.status;
        }
      }
      if (status === "queued" || status === "running") {
        if (flow?.status === "completed") {
          status = outcomeOf(flow.conclusion);
          this.jit.close(ticket.id, status, "This job ran on an OpenCI runner.");
        } else {
          status = "error";
          this.jit.close(ticket.id, status, job === null ? "The OpenCI runner did not start." : job.start === null
            ? "The OpenCI runner could not start." : "The OpenCI runner stopped before the job finished.");
        }
      }
    }
    // 끝까지 돈 job 의 일회용 러너는 스스로 사라진다. 그렇지 않거나 시작조차 안 한 경우만 GitHub 에서 지운다.
    if ((status === "cancelled" || status === "error" || job?.start === null) && ticket.gh_runner) await this.dropRunner(ticket.id, this.ledger.target(ticket), ticket.gh_runner);
    this.ledger.settle(ticket, job);
    this.terminalSince.delete(ticket.id);
    this.recheckedAt.delete(ticket.id);
    this.overrunStops.delete(ticket.id);
    this.lostStarts.delete(ticket.id);
  }
}

export function createJitPump(config: Config, db: Database, github: Partners["github"] | null, env: Record<string, string | undefined>, log: (message: string) => void) {
  if (!github || !config.fishbowlOnly || env.OPENCI_BUY !== "1") return null;
  if (!config.stopFile || !config.publicRepos) throw new Error("buyer requires a stop switch and public limits");
  const store = new Store(db, config, Date.now);
  const buyer = new Fishbowl(readFileSync(env.OPENCI_BUYER_KEY_FILE ?? "", "utf8").trim(), spendPolicy(env), fishbowlBase(env));
  const ledger = new JitLedger(db, store, new JitStore(db, store, config, Date.now), Date.now);
  return new JitPump(ledger, { github, buyer, stopped: () => existsSync(config.stopFile!), log });
}
