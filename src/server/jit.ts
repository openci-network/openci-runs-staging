import type { Database } from "bun:sqlite";
import { REPO_FULL_NAME, type Config } from "./config";
import { DEBT_LOG } from "./credits";
import type { Store } from "./store";
import type { RunStatus } from "./types";

// runs-on 라벨 방식: 사용자가 워크플로의 `runs-on` 을 `openci-2vcpu` 로 바꾸면 GitHub 가 보내는 workflow_job 웹훅 하나가 run 하나가 된다.
// 라벨마다 fishbowl runner-jobs 의 크기 하한(minVcpu·minMemoryGiB = vCPU×2)을 보낸다. 그 크기 매물이 없으면 409 no_capacity_for_size.
const RUNNER_SIZES: Readonly<Record<string, { minVcpu: number; minMemoryGiB: number }>> = {
  "openci-2vcpu": { minVcpu: 2, minMemoryGiB: 4 },
  "openci-4vcpu": { minVcpu: 4, minMemoryGiB: 8 },
  "openci-8vcpu": { minVcpu: 8, minMemoryGiB: 16 },
};
export const RUNNER_LABELS: ReadonlySet<string> = new Set(Object.keys(RUNNER_SIZES));
export const runnerSize = (label: string) => RUNNER_SIZES[label] ?? RUNNER_SIZES["openci-2vcpu"]!;
export const JIT_TIMEOUT_SEC = 10800;
const REPO_ACTIVE_LIMIT = 10;
const DAY_MS = 86_400_000;
/** GitHub keeps the job waiting whatever we answer, so the run says why it gets no runner. */
const QUEUE_FULL_LOG = "Too many jobs of this repository are waiting. Cancel this job on GitHub and run it again when some have finished.";
// 러너는 자기 라벨과 맞는 job 만 잡는다. GitHub 가 모든 self-hosted Linux x64 러너에 붙이는 라벨까지만 더 허용한다.
const BUILTIN_LABELS = new Set(["self-hosted", "linux", "x64"]);
const SHA = /^[0-9a-f]{40}$/;
const RUNNER_NAME = /^openci-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8})$/;
const JOB_URL = /^https:\/\/github\.com\/[A-Za-z0-9._/-]{1,300}$/;
const ORG_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const UNLINKED_NOTE = "No OpenCI account is linked to this organization yet, so the job stays queued. Sign in to OpenCI with the GitHub account that installed OpenCI Runners.";
const JOB_NOTE = "This job runs on an OpenCI runner.";
// OpenCI Runners 설치를 만든 GitHub 계정과 같은 github_id 로 로그인한 사용자. 크레딧과 동시 실행 한도는 그 사용자가 진다.
const LINKED_USER = "SELECT u.id FROM runner_installs i JOIN users u ON u.github_id = i.sender_id WHERE i.id =";

export const runnerName = (runId: string) => `openci-${runId}`;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type JobLabels = { kind: "other" } | { kind: "ok"; label: string } | { kind: "refused"; label: string; note: string };

export function jobLabels(raw: unknown): JobLabels {
  const labels = (Array.isArray(raw) ? raw : []).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
  const ours = labels.filter((x) => x.startsWith("openci-"));
  if (!ours.length) return { kind: "other" };
  const label = ours[0]!.slice(0, 64);
  const refuse = (note: string): JobLabels => ({ kind: "refused", label, note });
  if (ours.length > 1) return refuse("Use exactly one openci-* label in runs-on.");
  if (!RUNNER_LABELS.has(label)) return refuse(`Unknown OpenCI runner label "${label}". Use one of: ${[...RUNNER_LABELS].join(", ")}.`);
  const extra = labels.filter((x) => x !== label && !BUILTIN_LABELS.has(x));
  if (extra.length) {
    return refuse(`OpenCI runners cannot match the label ${extra.slice(0, 3).map((x) => `"${x.slice(0, 40)}"`).join(", ")}. Use only ${label}, self-hosted, linux and x64.`);
  }
  return { kind: "ok", label };
}

export function outcomeOf(conclusion: string | null): "passed" | "failed" | "cancelled" | "error" {
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") return "passed";
  if (conclusion === "failure" || conclusion === "timed_out") return "failed";
  return conclusion === "cancelled" ? "cancelled" : "error";
}

export type JitRun = { id: string; status: RunStatus; gh_job_id: number | null; repo_id: number; repo: string; gh_install: number | null };
export type JitOrder = { run_id: string; ref_run: string | null; order_id: string | null; gh_runner: number | null; state: string; requested_at: number | null; finished_at: number | null };
const inFlight = (run: JitRun) => run.status === "queued" || run.status === "running";
const FIND = "SELECT id, status, gh_job_id, repo_id, repo, gh_install FROM runs WHERE source = 'jit' AND";
const ORDER_FIND = "SELECT run_id, ref_run, order_id, gh_runner, state, requested_at, finished_at FROM fish_orders WHERE run_id = ?";

export type PickupRule =
  | { kind: "unknown" }
  | { kind: "state"; owner: JitRun | null; runnerRun: JitRun | null }
  | { kind: "foreign"; runnerRun: JitRun }
  | { kind: "close-owner"; owner: JitRun; runnerRun: JitRun | null; reason: "other-runner" | "other-repo" }
  | { kind: "close-runner"; runnerRun: JitRun; owner: JitRun | null; reason: "closed-owner" | "other-repo" }
  | { kind: "run"; action: "normal" | "swap" | "transfer"; run: JitRun; owner: JitRun; runnerRun: JitRun };

// 러너-job 귀속 규칙 한 곳: 지금 이 러너가 실제로 돌리는 job과 그 job의 run·주문을 정한다.
// - 진행 중인 job 의 러너를 멈추지 않는다: 닫힌 러너의 run 이 형제 run 의 job 을 집으면 그 러너의 열린 주문을
//   실제 job 의 run 으로 옮겨(run 이 running 이어도 주문이 함께 간다) 러너가 계속 돌게 한다.
// - running 인 run 에는 늘 주문이 있거나(transfer/swap/normal) 펌프가 GitHub 과 대조한다(orphan 대조).
// - 설치는 항상 gh_install 로 좁혀 다른 설치의 run 으로 넘어가지 않는다.
export class RunnerAttribution {
  constructor(private db: Database) {}

  private runRow(id: string): JitRun | null {
    return this.db.query<JitRun, [string]>(`${FIND} id = ?`).get(id) ?? null;
  }

  private orderRow(runId: string): JitOrder | null {
    return this.db.query<JitOrder, [string]>(ORDER_FIND).get(runId) ?? null;
  }

  private openOrder(runId: string): JitOrder | null {
    const order = this.orderRow(runId);
    return order && order.requested_at !== null && order.finished_at === null ? order : null;
  }

  runForJob(installId: number, jobId: number): JitRun | null {
    return this.db.query<JitRun, [number, number]>(`${FIND} gh_install = ? AND gh_job_id = ?`).get(installId, jobId) ?? null;
  }

  runForRunner(installId: number, runnerName: unknown, runnerId: unknown): JitRun | null {
    const ours = RUNNER_NAME.exec(typeof runnerName === "string" ? runnerName : "");
    if (!ours) return null;
    const key = ours[1];
    if (key.length > 8) {
      // 주문이 다른 run 으로 옮겨졌으면 지금 그 러너의 주문을 가진 run 이 러너의 run 이다.
      const holder = this.db.query<{ run_id: string }, [string]>("SELECT run_id FROM fish_orders WHERE ref_run = ? AND requested_at IS NOT NULL AND finished_at IS NULL").get(key);
      return this.db.query<JitRun, [number, string]>(`${FIND} gh_install = ? AND id = ?`).get(installId, holder?.run_id ?? key) ?? null;
    }
    if (isPositiveInt(runnerId)) {
      const matched = this.db.query<JitRun, [number, number, string]>(
        `SELECT r.id, r.status, r.gh_job_id, r.repo_id, r.repo, r.gh_install FROM runs r JOIN fish_orders o ON o.run_id = r.id
         WHERE r.source = 'jit' AND r.gh_install = ? AND o.gh_runner = ? AND r.id GLOB ? LIMIT 1`).get(installId, runnerId, `${key}*`);
      if (matched) return matched;
    }
    return this.db.query<JitRun, [number, string]>(
      `SELECT r.id, r.status, r.gh_job_id, r.repo_id, r.repo, r.gh_install FROM runs r LEFT JOIN fish_orders o ON o.run_id = r.id
       WHERE r.source = 'jit' AND r.gh_install = ? AND r.id GLOB ?
       ORDER BY (o.gh_runner IS NOT NULL AND o.finished_at IS NULL) DESC, r.rowid LIMIT 1`).get(installId, `${key}*`) ?? null;
  }

  // 기다린 뒤 다시 읽는 현재 run·주문. 주문이 다른 run 으로 옮겨졌으면 order 가 null 이거나 다른 run 의 것이다.
  current(runId: string, installId: number | null = null): { run: JitRun; order: JitOrder | null } | null {
    const run = this.runRow(runId);
    if (!run || (installId !== null && run.gh_install !== installId)) return null;
    return { run, order: this.orderRow(run.id) };
  }

  resolvePickup(installId: number, jobId: number, runnerName: unknown, runnerId: unknown): PickupRule {
    const owner = this.runForJob(installId, jobId);
    const runnerRun = this.runForRunner(installId, runnerName, runnerId);
    if (!owner) {
      if (!runnerRun) return { kind: "unknown" };
      if (!inFlight(runnerRun)) return { kind: "state", owner: null, runnerRun };
      return { kind: "foreign", runnerRun };
    }
    if (!runnerRun) {
      if (!inFlight(owner)) return { kind: "state", owner, runnerRun: null };
      return { kind: "close-owner", owner, runnerRun: null, reason: "other-runner" };
    }
    if (runnerRun.id === owner.id) {
      if (!inFlight(owner)) return { kind: "state", owner, runnerRun };
      return { kind: "run", action: "normal", run: owner, owner, runnerRun };
    }
    const sameInstall = runnerRun.gh_install === installId && owner.gh_install === installId;
    const sameRepo = runnerRun.repo_id === owner.repo_id && runnerRun.repo === owner.repo;
    if (runnerRun.status === "queued" && owner.status === "queued" && sameRepo && sameInstall) {
      return { kind: "run", action: "swap", run: runnerRun, owner, runnerRun };
    }
    if (runnerRun.status === "queued" && (!inFlight(owner) || !sameRepo || !sameInstall)) {
      return { kind: "close-runner", runnerRun, owner, reason: !inFlight(owner) ? "closed-owner" : "other-repo" };
    }
    if (!inFlight(runnerRun) && inFlight(owner)) {
      if (!sameRepo || !sameInstall) return { kind: "close-owner", owner, runnerRun, reason: "other-repo" };
      if (this.openOrder(owner.id)) return { kind: "run", action: "normal", run: owner, owner, runnerRun };
      if (this.openOrder(runnerRun.id)) return { kind: "run", action: "transfer", run: owner, owner, runnerRun };
      return { kind: "close-owner", owner, runnerRun, reason: "other-runner" };
    }
    return { kind: "state", owner, runnerRun };
  }

  // 이 run 의 열린 주문이 다른 job 으로 넘어가도 초는 러너 주인이 낸다. run 의 주인이 바뀌거나 주문이 옮겨지기 전에 부른다.
  private keepPayer(runId: string): void {
    this.db.query(`UPDATE fish_orders SET payer = COALESCE(payer, (SELECT user_id FROM runs WHERE id = run_id), 0)
      WHERE run_id = ? AND requested_at IS NOT NULL AND finished_at IS NULL`).run(runId);
  }

  // 같은 설치·저장소의 두 대기 run 사이에서 job 정체성(job 번호·커밋·주인 등)을 맞바꾼다. 결과는 job 의 주인이 보고, 주문은 run 에 남는다.
  applySwap(runnerRun: JitRun, jobRun: JitRun): void {
    if (runnerRun.id === jobRun.id) return;
    if (runnerRun.gh_install === null || runnerRun.gh_install !== jobRun.gh_install) return;
    type JobIdentity = { user_id: number | null; gh_job_id: number | null; sha: string; runner_label: string | null; log: string | null; created_at: number };
    const read = this.db.query<JobIdentity, [string]>("SELECT user_id, gh_job_id, sha, runner_label, log, created_at FROM runs WHERE id = ?");
    const mine = read.get(runnerRun.id)!;
    const theirs = read.get(jobRun.id)!;
    for (const run of [runnerRun, jobRun]) this.keepPayer(run.id);
    this.db.query("UPDATE runs SET gh_job_id = NULL WHERE id IN (?, ?)").run(runnerRun.id, jobRun.id);
    const write = this.db.query("UPDATE runs SET user_id = ?, gh_job_id = ?, sha = ?, runner_label = ?, log = ?, created_at = ? WHERE id = ?");
    write.run(theirs.user_id, theirs.gh_job_id, theirs.sha, theirs.runner_label, theirs.log, theirs.created_at, runnerRun.id);
    write.run(mine.user_id, mine.gh_job_id, mine.sha, mine.runner_label, mine.log, mine.created_at, jobRun.id);
  }

  // 닫힌 run 의 러너가 형제 run 의 job 을 집었으면, 그 러너의 열린 주문 한 줄을 실제 job 의 run 으로 옮긴다.
  applyTransfer(fromRunId: string, toRunId: string): boolean {
    if (fromRunId === toRunId) return false;
    const from = this.runRow(fromRunId);
    const to = this.runRow(toRunId);
    if (!from || !to || from.gh_install === null || from.gh_install !== to.gh_install) return false;
    const fromOrder = this.openOrder(fromRunId);
    if (!fromOrder) return false;
    const toOrder = this.orderRow(toRunId);
    if (toOrder && (toOrder.requested_at !== null || toOrder.finished_at !== null)) return false;
    // 대기 행에 남아 있던 삭제 대기 러너 번호는 주문을 옮겨도 잃지 않는다.
    const stale = toOrder && toOrder.gh_runner !== null && toOrder.gh_runner !== fromOrder.gh_runner ? toOrder.gh_runner : null;
    if (toOrder) this.db.query("DELETE FROM fish_orders WHERE run_id = ?").run(toRunId);
    this.keepPayer(fromRunId);
    this.db.query("UPDATE fish_orders SET run_id = ?, ref_run = COALESCE(ref_run, ?) WHERE run_id = ?").run(toRunId, fromRunId, fromRunId);
    // 러너 주인이 이미 탈퇴했으면 그 빚의 연결(store.ts keepUsage)도 주문을 따라간다.
    this.db.query("UPDATE deleted_runs SET run_id = ? WHERE run_id = ?").run(toRunId, fromRunId);
    if (stale !== null) this.db.query("UPDATE fish_orders SET stale_runner = COALESCE(stale_runner, ?) WHERE run_id = ?").run(stale, toRunId);
    return true;
  }

  // 닫힌 러너가 실제로 돌릴 수 있는 형제 job 후보: 같은 설치·저장소·러너 라벨의 대기/실행 중 run.
  siblings(runId: string, installId: number, repoId: number, label: string): { id: string; gh_job_id: number }[] {
    return this.db.query<{ id: string; gh_job_id: number }, [string, number, number, string]>(
      `SELECT r.id,r.gh_job_id FROM runs r WHERE r.source='jit' AND r.id <> ? AND r.gh_install = ? AND r.repo_id = ? AND r.runner_label = ?
       AND r.status IN ('queued','running') AND r.gh_job_id IS NOT NULL`).all(runId, installId, repoId, label);
  }
}

export class JitStore {
  readonly rule: RunnerAttribution;

  constructor(private db: Database, private store: Store, private config: Config, private now: () => number) {
    this.rule = new RunnerAttribution(db);
  }

  webhook(payload: unknown, delivery: string): Json {
    const body = isObject(payload) ? payload : {};
    const job = isObject(body.workflow_job) ? body.workflow_job : null;
    if (typeof body.action !== "string" || !job || !isPositiveInt(job.id)) return { ignored: "payload" };
    if (body.action === "queued") return this.queued(body, job, delivery);
    if (body.action === "in_progress" || body.action === "completed") {
      const installation = isObject(body.installation) ? body.installation : {};
      if (!isPositiveInt(installation.id)) return { ignored: "payload" };
      return this.observed(body.action, job, installation.id);
    }
    return { ignored: "action" };
  }

  // 설치 이벤트: 조직 설치만 기록한다. 개인 계정 설치는 job 을 받지 않으므로 기록할 것이 없다.
  installation(payload: unknown): Json {
    const body = isObject(payload) ? payload : {};
    const installation = isObject(body.installation) ? body.installation : {};
    const account = isObject(installation.account) ? installation.account : {};
    const sender = isObject(body.sender) ? body.sender : {};
    if (!isPositiveInt(installation.id)) return { ignored: "payload" };
    const id = installation.id;
    if (body.action === "created") {
      if (account.type !== "Organization") return { ignored: "personal" };
      const org = account.login;
      const senderId = sender.id;
      if (typeof org !== "string" || !ORG_LOGIN.test(org) || !isPositiveInt(senderId)) return { ignored: "payload" };
      this.db.transaction(() => {
        this.db.query(`INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET org = excluded.org, sender_id = excluded.sender_id`).run(id, org, senderId, this.now());
        this.db.query("DELETE FROM runner_install_deletions WHERE id = ?").run(id);
      }).immediate();
      return { installed: true };
    }
    if (body.action !== "deleted" && body.action !== "suspend") return { ignored: "action" };
    if (body.action === "deleted") {
      this.db.transaction(() => {
        this.db.query("DELETE FROM runner_installs WHERE id = ?").run(id);
        this.db.query(`INSERT INTO runner_install_deletions(id, deleted_at) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET deleted_at = excluded.deleted_at`).run(id, this.now());
      }).immediate();
    }
    // A suspended installation answers 403 on every token request, so a running order could never be settled; close active runs too.
    const active = this.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE source = 'jit' AND status IN ('queued', 'running') AND gh_install = ?").all(id);
    const note = body.action === "suspend" ? "OpenCI Runners is suspended on this organization." : "OpenCI Runners is no longer installed on this organization.";
    for (const run of active) this.close(run.id, "cancelled", note);
    return { removed: true };
  }

  // OpenCI Runners 가 설치된 조직. owned 는 이 사용자가 직접 설치한 곳이다.
  installs(userId: number): { id: number; org: string; owned: boolean }[] {
    return this.db.query<{ id: number; org: string; owned: number }, [number]>(
      `SELECT i.id, i.org, EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.github_id = i.sender_id) AS owned
       FROM runner_installs i ORDER BY i.id`).all(userId).map((row) => ({ ...row, owned: row.owned === 1 }));
  }

  // 로그인한 사용자가 나중에 생겨도 기다리던 job 이 풀리고 다른 계정의 러너가 이미 도는 job 의 결과도 보이도록, 진행 중인 run 에 사용자를 붙인다.
  adopt(): void {
    const rows = this.db.query<{ id: string; status: string; user: number | null }, []>(
      `SELECT r.id, r.status, (${LINKED_USER} r.gh_install) AS user FROM runs r
       WHERE r.source = 'jit' AND r.status IN ('queued','running') AND r.user_id IS NULL AND r.gh_install IS NOT NULL`).all();
    for (const row of rows) {
      if (row.user === null) continue;
      this.db.query("UPDATE runs SET user_id = ?, log = ? WHERE id = ? AND status IN ('queued','running')").run(row.user, JOB_NOTE, row.id);
      if (row.status === "queued" && this.store.credit(row.user).standing === "refused") this.close(row.id, "error", DEBT_LOG);
    }
  }

  private queued(body: Json, job: Json, delivery: string): Json {
    const found = jobLabels(job.labels);
    if (found.kind === "other") return { ignored: "label" };
    if (!this.config.fishbowlOnly) return { ignored: "unsupported" };
    const repository = isObject(body.repository) ? body.repository : {};
    const owner = isObject(repository.owner) ? repository.owner : {};
    const installation = isObject(body.installation) ? body.installation : {};
    const sha = typeof job.head_sha === "string" ? job.head_sha.toLowerCase() : "";
    const name = repository.full_name;
    if (!isPositiveInt(repository.id) || typeof name !== "string" || !REPO_FULL_NAME.test(name) || !isPositiveInt(installation.id) || !SHA.test(sha)) {
      return { ignored: "payload" };
    }
    // 개인 계정 저장소의 job 은 건드리지 않는다. job 은 GitHub 대기열에 그대로 남는다.
    if (owner.type !== "Organization") return { ignored: "personal" };
    // 포크 PR 의 job 도 기반 저장소의 job 이다. 비밀값은 GitHub 가 포크 PR 에 주지 않으므로 공개 저장소이기만 하면 된다.
    if (repository.private !== false) return { ignored: "private" };
    if (!this.store.isApprovable(name)) return { ignored: "repository" };
    const branch = typeof repository.default_branch === "string" && repository.default_branch ? repository.default_branch : "main";
    const repoId = repository.id;
    const installId = installation.id;
    const jobId = job.id as number;
    const link = typeof job.html_url === "string" && JOB_URL.test(job.html_url) ? job.html_url : null;
    return this.db.transaction((): Json => {
      const now = this.now();
      const existing = this.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE gh_job_id = ?").get(jobId);
      if (existing) {
        this.store.linkDelivery(delivery, existing.id, now);
        return { runId: existing.id, created: false };
      }
      // 삭제가 기록된 설치의 늦은 queued 웹훅은 run 을 만들지 않는다. 설치 행이 없다는 것만으로는 삭제와 설치 생성 웹훅보다 먼저 도착한 경우를 구분할 수 없으므로, 삭제 기록이 있을 때만 무시한다.
      if (this.db.query("SELECT 1 FROM runner_install_deletions WHERE id = ?").get(installId)) return { ignored: "install" };
      const active = this.db.query<{ n: number }, [number]>("SELECT COUNT(*) n FROM runs WHERE source = 'jit' AND repo_id = ? AND status IN ('queued', 'running')").get(repoId)!.n;
      const full = active >= REPO_ACTIVE_LIMIT;
      // One run a day says why the repository's jobs get no runner; a row for every job past the limit would have no end.
      if (full && this.db.query("SELECT 1 FROM runs WHERE source = 'jit' AND repo_id = ? AND log = ? AND created_at > ?").get(repoId, QUEUE_FULL_LOG, now - DAY_MS)) return { ignored: "quota" };
      // runs 는 저장소 행이 필요하다. 대시보드에서 켜지 않은 저장소는 설치 번호 0 인 꺼진 행으로 둔다. 메인 앱의 설치 번호는 켤 때 채워진다.
      this.db.query("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(id) DO NOTHING")
        .run(repoId, name, branch, now);
      const userId = this.db.query<{ id: number }, [number]>(`${LINKED_USER} ?`).get(installId)?.id ?? null;
      const refused = found.kind === "refused" ? found.note
        : userId !== null && this.store.credit(userId).standing === "refused" ? DEBT_LOG
        : full ? QUEUE_FULL_LOG : null;
      const id = crypto.randomUUID();
      const log = refused ?? (userId === null ? UNLINKED_NOTE : link ? `${JOB_NOTE} Its output is on GitHub: ${link}` : null);
      this.db.query(`INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at, log, gh_job_id, runner_label, source, gh_install)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'jit', ?)`)
        .run(id, repoId, name, sha, userId, refused ? "error" : "queued", now, refused ? now : null, log, jobId, found.label, installId);
      this.store.linkDelivery(delivery, id, now);
      return { runId: id, created: true, ...(refused ? { refused: true } : {}) };
    }).immediate();
  }

  // GitHub에서 형제 job 의 실제 러너가 닫힌 러너임을 확인했을 때 웹훅과 같은 귀속 규칙을 적용한다.
  pickupInProgress(installId: number, jobId: number, runnerName: string | null, runnerId: number | null): Json {
    return this.observed("in_progress", { id: jobId, runner_name: runnerName, runner_id: runnerId, conclusion: null }, installId);
  }

  // 러너-job 귀속 규칙(RunnerAttribution.resolvePickup)이 정한 결과만 적용한다.
  private observed(action: "in_progress" | "completed", job: Json, installId: number): Json {
    const jobId = job.id as number;
    return this.db.transaction((): Json => {
      const pickup = this.rule.resolvePickup(installId, jobId, job.runner_name, job.runner_id);
      if (pickup.kind === "unknown") return { ignored: "unknown" };
      if (pickup.kind === "state") return { ignored: "state" };
      if (pickup.kind === "foreign") {
        // A runner created for an org carries GitHub's built-in self-hosted labels, so it can also pick a job that is not an OpenCI job. Never adopt it.
        this.close(pickup.runnerRun.id, "error", "The OpenCI runner picked up a job that was not an OpenCI job.");
        return { ignored: "foreign" };
      }
      if (pickup.kind === "close-owner") {
        const log = pickup.reason === "other-repo"
          ? "The job was picked up by a runner from another repository."
          : action === "completed" && job.conclusion === "cancelled" ? "The job was cancelled on GitHub." : "The job was picked up by another runner.";
        this.close(pickup.owner.id, "cancelled", log);
        return { cancelled: true };
      }
      if (pickup.kind === "close-runner") {
        const why = pickup.reason === "closed-owner" ? "whose OpenCI run has already closed" : "that belongs to another repository";
        this.close(pickup.runnerRun.id, "error", `The OpenCI runner picked up a job ${why}.`);
        return { ignored: "state" };
      }
      let run = pickup.run;
      if (pickup.action === "swap") this.rule.applySwap(pickup.runnerRun, pickup.owner);
      else if (pickup.action === "transfer") {
        if (!this.rule.applyTransfer(pickup.runnerRun.id, pickup.owner.id)) return { ignored: "state" };
        run = pickup.owner;
      }
      if (!inFlight(run)) return { ignored: "state" };
      if (action === "in_progress") {
        this.db.query("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(this.now(), run.id);
        return { running: true };
      }
      const status = outcomeOf(typeof job.conclusion === "string" ? job.conclusion : null);
      const link = typeof job.html_url === "string" && JOB_URL.test(job.html_url) ? ` Its output is on GitHub: ${job.html_url}` : "";
      this.close(run.id, status, status === "error" ? `GitHub ended the job with an unexpected result.${link}` : `This job ran on an OpenCI runner.${link}`);
      return { status };
    }).immediate();
  }

  // 다음 adopt 전에 끝나는 run 도 그사이 로그인한 주인에게 결과가 보이게 닫으면서 연결한다.
  close(id: string, status: Exclude<RunStatus, "queued" | "running">, log: string, end = this.now()): boolean {
    return this.db.query(`UPDATE runs SET status = ?, finished_at = ?, log = ?, user_id = COALESCE(user_id, (${LINKED_USER} runs.gh_install))
      WHERE id = ? AND status IN ('queued', 'running')`)
      .run(status, end, log, id).changes > 0;
  }
}
