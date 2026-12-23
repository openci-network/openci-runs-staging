import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Config } from "./config";
import { DispatchGitHub, LogUnavailableError, MAX_JOB_B64, type DispatchInfo, type DispatchLookup } from "./dispatch-github";
import { dispatchRepoName, Fishbowl, fishbowlBase, spendPolicy, WAITS, type FishJob, type Market } from "./fishbowl";
import { type EndStatus, type FinishMore, FishLedger, REFUSED, UNANSWERED, UNMATCHED_LOG, type Ticket } from "./fish-ledger";
import { GitHubError, RefNotFoundError, RepoUnavailableError } from "./github";
import { Store, toRepository } from "./store";
import { syncContributions } from "./credits";
import { type CloseReason, isDiskShortage, type JobCloseReason, type RunScope } from "./activity";
import type { GitHubApi } from "./types";

type Partners = {
  github: Pick<DispatchGitHub, "lookup" | "dispatch" | "cancel">;
  buyer: Pick<Fishbowl, "market" | "order" | "stop" | "policy">;
  visible: (t: Ticket) => Promise<boolean>;
  stopped: () => boolean;
  /** Extra runs-on label that only bigger runners answer to; without one a run that ran out of disk is not retried. */
  biggerLabel?: string | null;
  contributions?: (since: number) => Promise<unknown>;
};

type Shared = {
  lookup: () => Promise<DispatchLookup>;
  market: () => Promise<Market>;
};

// A runner that starts later than this after dispatch is stopped: by then its order was already being cancelled for waiting too long.
const START_DEADLINE_MS = 600_000;
// A queued order is stopped one minute before the start deadline, so that the 5 s pump poll and the provider's
// cancellation take effect before it.
const QUEUE_WAIT_MARGIN_MS = 60_000;
const QUEUE_WAIT_LIMIT_MS = START_DEADLINE_MS - QUEUE_WAIT_MARGIN_MS;
// The wait for a completed job or closed workflow to receive its final provider confirmation.
const RECONCILIATION_GRACE_MS = 360_000;
// How long a vanished workflow's unconfirmed cancellation keeps retrying before the order settles without charging
// time the provider never confirmed.
const VANISHED_CANCEL_RETRY_MS = RECONCILIATION_GRACE_MS;
// An unstarted order the provider never closes after a confirmed queue-wait cancellation must still not hold a lane or
// reservation forever; bound it from requested_at and settle it after the same reconciliation grace used for completed/vanished
// runs. An unconfirmed cancellation keeps the order pending and retries instead.
const UNSTARTED_SETTLE_MS = QUEUE_WAIT_LIMIT_MS + RECONCILIATION_GRACE_MS;
// Rows per visibility refresh: renewals (and retries of unanswered rows), due rows tried for them, least retries of refused rows.
const REFRESH_LIMIT = 30;
const MAX_RENEWAL_CHECKS = 90;
const MIN_RETRIES = 10;
const RUNNER_LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/;
const QUEUE_WAIT_LOG = "Runner did not start within the queue wait.";

// A provider failure worth retrying: rate limits, server errors, a transient 403 and an unreachable GitHub.
// RepoUnavailableError (gone, private, suspended) is permanent, never transient.
const isTransient = (error: unknown): boolean => {
  if (error instanceof RepoUnavailableError) return false;
  if (error instanceof GitHubError) {
    if (error.status === 403) return !error.suspended;
    if (error.status === undefined) return error.message === "GitHub unreachable";
    return error.status === 429 || error.status >= 500;
  }
  return error instanceof Error && error.message === "GitHub unreachable";
};

// GitHub said the commit is not publicly there. Any other failed check gave no answer about visibility.
const isRefusal = (error: unknown): boolean =>
  error instanceof RepoUnavailableError || error instanceof RefNotFoundError
  || (error instanceof GitHubError && (error.status === 404 || error.suspended));
const checkKey = (row: Ticket) => `${row.repo_id}:${row.sha}`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class Pump {
  // When each pending order's finished job first had an unreadable log. In memory only: a restart gives the log a fresh grace.
  private readonly unreadableSince = new Map<string, number>();
  // The same for an order that fishbowl no longer lists and does not answer for either.
  private readonly unreadOrderSince = new Map<string, number>();

  constructor(private ledger: FishLedger, private partners: Partners, private now = Date.now) {}

  // Every unfinished order is synced, oldest first; one order that cannot be read must not hold back the others.
  // Then free lanes take the next eligible tickets. A lane is only ever filled by FishLedger.reserve (one transaction).
  async tick() {
    const pending = this.ledger.pending();
    for (const since of [this.unreadableSince, this.unreadOrderSince]) {
      for (const id of since.keys()) if (!pending.some(t => t.id === id)) since.delete(id);
    }
    const shared = this.shared();
    const failures: unknown[] = [];
    for (const t of pending) {
      try {
        await this.sync(t, shared);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      this.ledger.closeOverdue();
      this.ledger.closeBlocked();
    } catch (error) {
      failures.push(error);
    }
    try {
      this.ledger.finishPlans();
    } catch (error) {
      failures.push(error);
    }
    if (!this.partners.stopped()) {
      for (let free = this.ledger.lanes - this.ledger.pending().length; free > 0; free -= 1) {
        if (!await this.order(shared)) break;
      }
    }
    if (failures.length) throw failures[0];
  }

  // One GitHub lookup and one fishbowl market snapshot per tick, shared by every pending sync and the new orders.
  private shared(): Shared {
    let lookup: Promise<DispatchLookup> | undefined;
    let market: Promise<Market> | undefined;
    return {
      lookup: () => lookup ??= this.partners.github.lookup(),
      market: () => market ??= this.partners.buyer.market(),
    };
  }

  // false: the head of the queue has to wait (nothing to order, no capacity), so later tickets must not jump it.
  private async order(shared: Shared): Promise<boolean> {
    const t = this.ledger.next();
    if (!t) return false;
    let jobB64: string | undefined;
    if (t.source === "job") {
      const job = this.ledger.jobDispatch(t.id);
      if (!job) {
        this.ledger.finish(t, "error", "Job details are missing.", this.now(), false, false, null, { reason: "job-missing" });
        return true;
      }
      let matrix: unknown;
      try {
        matrix = JSON.parse(job.matrix);
      } catch {
        matrix = null;
      }
      if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) {
        this.ledger.finish(t, "error", "Job matrix is unreadable.", this.now(), false, false, null, { reason: "matrix-unreadable" });
        return true;
      }
      const push = job.event === "push";
      const payload = {
        file: job.workflow_file,
        job: job.job_id,
        matrix,
        event: {
          name: job.event,
          action: push ? "" : job.action ?? "",
          headRef: push ? "" : job.head_ref ?? "",
          baseRef: push ? "" : job.base_ref ?? "",
        },
      };
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
      if (encoded.length > MAX_JOB_B64) {
        this.ledger.finish(t, "error", "Job input is too large.", this.now(), false, false, null, { reason: "input-too-large" });
        return true;
      }
      if (!this.partners.biggerLabel && (job.attempt > 1 || this.ledger.jobRetried(t))) {
        this.ledger.finish(t, "error", "A bigger runner is not available.", this.now(), false, false, null, { reason: "bigger-unavailable" });
        return true;
      }
      jobB64 = encoded;
    }
    let visible: boolean;
    try {
      visible = await this.partners.visible(t);
    } catch (error) {
      if (isTransient(error)) throw error;
      this.ledger.finish(t, "error", "Public repository visibility could not be verified.");
      return true;
    }
    if (!visible) {
      this.ledger.finish(t, "cancelled", "Public repository access was revoked.");
      return true;
    }
    const { buyer, github } = this.partners;
    const { connected, rateUusdPerSec } = await shared.market();
    if (!connected || rateUusdPerSec === null) {
      this.ledger.waits(t, WAITS.runner);
      return false;
    }
    if (this.partners.stopped()) return false;
    // Only a job that visible() has just confirmed to be public gets here; the order keeps what the runner was told.
    const visibility = "public";
    const reserved = this.ledger.reserve(t, buyer.policy, rateUusdPerSec, this.partners.biggerLabel ?? null, visibility);
    if (reserved === null) return false;
    // The row is durable before dispatch. Only sync() runs after a lost response.
    const sent = await github.dispatch({
      repo: t.repo, sha: t.sha, runId: t.id, timeoutSec: reserved.seconds,
      commandB64: t.command ? Buffer.from(t.command).toString("base64") : "",
      ...(jobB64 === undefined ? {} : { jobB64 }),
      runnerLabel: reserved.runnerLabel,
      visibility,
    }, () => this.partners.stopped() || !this.ledger.queued(t.id));
    // The stop switch was set or the run was cancelled during the token mint and no POST was sent, so the reservation is released.
    // Only an explicit false (DispatchGitHub.dispatch) proves nothing was sent; a thrown/lost POST keeps the reservation for sync().
    if (sent === false) {
      this.ledger.release(t.id);
      return false;
    }
    return true;
  }

  private async sync(t: Ticket, shared: Shared) {
    const { github, stopped } = this.partners;
    const elapsed = this.now() - (t.requested_at ?? this.now());
    const limitMs = (t.timeout_sec ?? 300) * 1000;
    const wallOverdue = t.started_at !== null && this.now() - t.started_at >= limitMs;
    const stopRequested = stopped() || t.status === "cancelled";
    // GitHub may have given this order's runner another run's job, so a cancelled run cancels only its own workflow: its runner
    // then ends by itself, and fishbowl ends an idle one. The stop switch and the job limit still stop the order.
    const stopOrder = stopped() || wallOverdue;
    let cancelled = false;
    let cancelAccepted = false;
    let cancelConfirmed = false;
    if (stopRequested && t.gh_run) {
      const accepted = await this.cancelBoth(t.gh_run, stopOrder ? t.order_id : null);
      cancelled = stopOrder;
      cancelConfirmed = accepted;
      // A GitHub-only cancel (no fishbowl order recorded yet) is not a confirmed stop for the order found later in this tick.
      cancelAccepted = accepted && t.order_id !== null;
    }
    // A failed provider read must not suppress an overrun cancel that persisted state already proves.
    let flow: DispatchInfo | null;
    try {
      const lookup = await shared.lookup();
      flow = await lookup.find(t.id, t.gh_run ?? undefined);
      this.unreadableSince.delete(t.id);
    } catch (error) {
      if (!(error instanceof LogUnavailableError) || !this.givenUp(this.unreadableSince, t.id)) {
        if (wallOverdue && t.gh_run && !cancelled) await this.cancelBoth(t.gh_run, t.order_id);
        throw error;
      }
      flow = error.info;
    }
    if (!flow) {
      // A recorded workflow can disappear from the listing. Without its own timeout it would keep
      // a paid lane pending forever, so settle it after the run limit plus the same reconciliation
      // grace used for a completed job.
      const vanished = t.started_at === null ? elapsed > 600_000 : this.now() - t.started_at >= limitMs + RECONCILIATION_GRACE_MS;
      if (wallOverdue && t.gh_run && !cancelled && !vanished) {
        await this.cancelBoth(t.gh_run, t.order_id);
        cancelled = true;
      }
      if (!t.gh_run) {
        if (elapsed > 600_000) this.ledger.finish(t, "error", "Dispatch not confirmed. Check the workflow before retrying.");
        return;
      }
      if (!vanished) return;
      const run = t.gh_run;
      // The GitHub listing no longer proves whether the workflow is still running. The provider order is the remaining
      // evidence: a terminal order cannot still be billing, while an order that may be running is settled only once
      // both cancellation requests were accepted or the bounded retry below ends it. A failed read is not terminal.
      const market = await shared.market().catch(() => null);
      const order = market ? await this.orderOf(t, market, j => t.order_id !== null
        ? String(j.id) === t.order_id
        : j.run === run && (t.gh_job === null || j.job === t.gh_job)).catch(() => undefined) : undefined;
      const orderId = t.order_id ?? (order ? String(order.id) : null);
      if (order) this.ledger.observe(t, order);
      const terminal = order
        ? order.end !== null || ["done", "failed", "refused"].includes(order.state)
        : ["done", "failed", "refused"].includes(t.state ?? "");
      const accepted = cancelled && orderId === t.order_id ? cancelConfirmed : await this.cancelBoth(run, orderId);
      // With no recorded order and an unreadable provider, a GitHub-only cancel cannot prove the buyer side is stopped.
      const providerKnown = orderId !== null || market !== null;
      if ((accepted && providerKnown) || terminal) {
        this.ledger.finish(t, stopRequested || wallOverdue ? "cancelled" : "error", "Workflow run is no longer available.");
        return;
      }
      // An unconfirmed cancellation cannot settle at once: the order may still be running or billing, so keep it pending
      // and retry both cancellations every tick. Bound that retry to one more reconciliation grace past the vanished
      // bound; then end the run as an error with a clear reason and without charging time the provider never confirmed.
      const retryExpired = t.started_at === null
        ? elapsed > 600_000 + VANISHED_CANCEL_RETRY_MS
        : this.now() - t.started_at >= limitMs + RECONCILIATION_GRACE_MS + VANISHED_CANCEL_RETRY_MS;
      if (retryExpired) this.ledger.finish(t, "error", "Workflow run is no longer available. Cancellation was not confirmed.");
      return;
    }
    if (t.gh_run && t.gh_run !== flow.runId) throw new Error("dispatch identity changed");
    this.ledger.recordWorkflow(t.id, flow.runId, flow.jobId);
    if (stopRequested && !t.gh_run) await github.cancel(flow.runId);
    const market = await shared.market().catch(async error => {
      if (wallOverdue && !cancelled) await this.cancelBoth(flow.runId, t.order_id);
      throw error;
    });
    // A job run must prove which job it ran: the report's scope.jobKey must be sha256(run_jobs.job_key).
    const unproved = ((): { reason: JobCloseReason; line: string } | null => {
      if (t.source !== "job" || (flow.conclusion !== "passed" && flow.conclusion !== "failed") || flow.scope?.jobKey === sha256(t.job_key ?? "")) return null;
      if (flow.scope === undefined) return { reason: "scope-missing", line: "[openci-runner] job scope is missing" };
      if (flow.scope === null || flow.scope.jobKey === undefined) return { reason: "scope-unreadable", line: "[openci-runner] job scope is unreadable" };
      return { reason: "scope-mismatch", line: "[openci-runner] job scope does not match this job" };
    })();
    const jobExtra = t.source === "job" && !unproved ? { tests: flow.scope?.tests } : undefined;
    // A signed-off report (passed/failed) or a runner-observed memory limit means the runner executed the user's tests,
    // whatever fishbowl or GitHub confirm next. Nested-userns, setup/download failures and unstarted jobs stay unbilled.
    const testsRan = !unproved && (flow.conclusion === "passed" || flow.conclusion === "failed" || (flow.conclusion === "error" && flow.limit === "memory"));
    // A log the runner reported as passed is the job's own output, also when the job ended red: a note in it is not the runner's.
    const diskShortage = flow.reported !== "passed" && isDiskShortage(flow.conclusion, flow.log ?? null);
    const shortage: "disk" | "memory" | null = diskShortage ? "disk"
      : t.source === "job" && flow.reported === "error" && flow.conclusion === "error" && flow.limit === "memory" ? "memory" : null;
    // Every close below goes through here. A report without that proof ends the run as our error, free and with its reason, whatever
    // the order or the waits say; only a run that a requested stop ends as cancelled stays cancelled.
    const close = (status: EndStatus, log: string, end: number, scope?: RunScope | null, more?: FinishMore, ran?: { start: number; end: number }) => {
      if (unproved && !(stopRequested && status === "cancelled")) {
        status = "error";
        log = flow.log ? `${flow.log}${flow.log.endsWith("\n") ? "" : "\n"}${unproved.line}` : unproved.line;
        scope = undefined;
        more = { reason: unproved.reason };
      }
      if (ran) this.ledger.finishUnmatched(t, status, log, ran, testsRan, scope, more);
      else this.ledger.finish(t, status, log, end, testsRan, false, scope, more);
    };
    let found: FishJob | undefined;
    try {
      found = await this.orderOf(t, market, j => j.run === flow.runId && j.job === flow.jobId);
      this.unreadOrderSince.delete(t.id);
    } catch (error) {
      // The order is unknown, not over: it is read again until the grace ends. Then the run is closed and its reservation stays,
      // because what the order cost was never learned. A job that GitHub still runs keeps its whole time limit first.
      const givenUp = this.givenUp(this.unreadOrderSince, t.id);
      const ended = flow.status === "completed";
      const limitAt = t.started_at !== null ? t.started_at + limitMs
        : (t.requested_at ?? this.now()) + QUEUE_WAIT_LIMIT_MS + (flow.status === "in_progress" ? limitMs : 0);
      const past = this.now() - limitAt;
      const accepted = ended || (past >= 0 && (cancelled ? cancelAccepted : await this.cancelBoth(flow.runId, t.order_id)));
      if (!givenUp || (!ended && past < (accepted ? 1 : 2) * RECONCILIATION_GRACE_MS)) throw error;
      if (!stopRequested && shortage) this.settleShortage(t, flow, this.now(), testsRan, shortage);
      else if (stopRequested || !ended) close("cancelled", "Missing execution confirmation.", this.now());
      else close("error", flow.reported === "error" && flow.log ? flow.log : "Missing execution confirmation.", this.now(), undefined, { reason: flow.reported === "error" ? null : "not-confirmed", ...jobExtra });
      return;
    }
    const order = found;
    // Confirmed provider timestamps decide overruns; wall time only while the job is unfinished.
    const start = order?.start ?? null;
    const end = order?.end ?? null;
    const origin = start ?? t.started_at;
    const elapsedMs = end !== null && origin !== null ? end - origin : null;
    const overdue = elapsedMs !== null ? elapsedMs > limitMs : wallOverdue;
    const startedLate = start !== null && t.requested_at !== null && start - t.requested_at > START_DEADLINE_MS;
    const abort = stopRequested || overdue || startedLate;
    const completionConfirmed = order !== undefined && flow.status === "completed" && ["done", "failed"].includes(order.state);
    const placementFailed = order !== undefined && (order.state === "refused" || order.state === "failed" && !order.start);
    // An order already seen waiting in the queue can confirm a queue-wait cancellation as failed with no seconds or
    // charge; a refused/failed placement is an unbilled error, even when it is first observed past the queue wait.
    const queuedBefore = t.state === "queued" || t.state === "starting";
    const placementError = placementFailed && (order.state === "refused" || !queuedBefore || order.seconds > 0 || order.charged > 0);
    // Why this run would end as an error, decided once for every such close below. An order that never started is not charged and
    // cannot be squared with a runner report, so it always gets our own words. Otherwise the runner's own error report says why and
    // keeps its log, and a passed report that the order or the job's own end contradicts was not accepted.
    const contradicted = order?.state === "failed" || (order?.conclusion ?? "success") !== "success" || flow.conclusion !== "passed";
    const why: CloseReason | null = placementFailed
      ? flow.reported === undefined ? "not-placed" : flow.reported === "passed" ? "not-accepted" : "not-confirmed"
      : flow.reported === "error" ? null : flow.reported === "passed" && contradicted ? "not-accepted" : "not-confirmed";
    const errorLog = (fallback: string) => why === null ? flow.log ?? fallback : fallback;
    // The bound is measured from the runner start, whether or not the provider recorded an end, and only applies to a matched order.
    const boundDue = order !== undefined && origin !== null && this.now() - origin >= limitMs + RECONCILIATION_GRACE_MS;
    // Only the started-order settle branch below may own the cancellations for this tick; every other path keeps the immediate overrun cancel.
    const boundSettles = boundDue && !placementFailed && (end === null || !completionConfirmed);
    if ((overdue || startedLate) && !stopRequested && !boundSettles) {
      await this.cancelBoth(flow.runId, t.order_id ?? (order ? String(order.id) : null));
    }
    // The wait for a machine is over and none came. When GitHub says that the workflow run has ended and nothing says that its job ran,
    // no machine can run it any more, and the commit gets one more try.
    const endUnstarted = () => {
      const outcome = this.queueWaitOutcome(t, stopRequested);
      const never = flow.status === "completed" && flow.log === undefined && flow.ran === undefined && !(order && (order.seconds > 0 || order.charged > 0));
      if (never && !stopRequested && this.ledger.retryUnstarted(t, QUEUE_WAIT_LOG)) return;
      close(outcome.status, QUEUE_WAIT_LOG, this.now(), null, outcome.extra ?? (stopRequested ? undefined : { reason: "not-started" }));
    };
    if (!order) {
      // A job that ran although no order of ours was ever matched to it: GitHub gave it to another order's runner.
      // However such a run is closed, finishUnmatched gives back its reservation and counts its time toward the daily limit.
      const ranElsewhere = flow.status === "completed" && t.order_id === null && (flow.log !== undefined || flow.ran !== undefined);
      const ran = flow.ran ?? { start: t.requested_at ?? this.now(), end: this.now() };
      if (t.started_at === null && elapsed >= QUEUE_WAIT_LIMIT_MS && !testsRan) {
        if (ranElsewhere) {
          const outcome = this.queueWaitOutcome(t, stopRequested);
          close(outcome.status, QUEUE_WAIT_LOG, this.now(), undefined, outcome.extra, ran);
        } else if (flow.status === "completed") {
          endUnstarted();
        } else {
          const confirmed = await this.cancelBoth(flow.runId, t.order_id);
          if (confirmed && elapsed >= UNSTARTED_SETTLE_MS) endUnstarted();
        }
        return;
      }
      if (flow.status === "completed" && elapsed > 120_000) {
        // The report is the one an ordinary run is judged by (lookup() checked the run, the job and the marker), so its verdict
        // stands, uncharged. An order that was matched before and is gone from the list keeps its seconds and is settled as before.
        if (ranElsewhere) {
          const verdict = flow.conclusion === "passed" || flow.conclusion === "failed" ? flow.conclusion : null;
          if (verdict) close(abort ? "cancelled" : verdict, flow.log!, this.now(), flow.scope, jobExtra, ran);
          else close(abort ? "cancelled" : "error", UNMATCHED_LOG, this.now(), undefined, jobExtra, ran);
          return;
        }
        close(abort ? "cancelled" : "error", UNMATCHED_LOG, this.now(), null, jobExtra);
      }
      return;
    }
    if (t.order_id && t.order_id !== String(order.id)) throw new Error("order identity changed");
    // fishbowl tries a job three times, the next time once it sees that GitHub still waits for a runner. Until our own wait is over
    // a failed try is not the end of the order, so the run goes on waiting (openci#615). A refused order is not tried again.
    if (order.state === "failed" && !order.start && order.seconds === 0 && order.charged === 0 && flow.status === "queued" && !stopRequested && elapsed < QUEUE_WAIT_LIMIT_MS) {
      this.ledger.observe(t, { ...order, state: "queued", waiting: WAITS.runner });
      return;
    }
    this.ledger.observe(t, order);
    if (placementError) {
      await github.cancel(flow.runId);
      if (unproved) close("error", "Runner placement failed.", this.now());
      else this.ledger.finish(t, "error", "Runner placement failed.", this.now(), false, false, undefined, { reason: why, ...jobExtra });
      return;
    }
    const started = t.started_at !== null || (order.start !== null && order.start <= this.now());
    const queueExpired = !started && order.start === null && elapsed >= QUEUE_WAIT_LIMIT_MS;
    const unstartedSettled = !started && elapsed >= UNSTARTED_SETTLE_MS;
    if (queueExpired || unstartedSettled) {
      if (order.state === "failed" || order.state === "refused" || order.state === "done") {
        await github.cancel(flow.runId);
        endUnstarted();
      } else {
        const confirmed = await this.cancelBoth(flow.runId, t.order_id ?? String(order.id));
        // An unconfirmed cancellation can let the provider start a paid order later, so settle only once both requests were accepted.
        if (confirmed && unstartedSettled) endUnstarted();
      }
      return;
    }
    // A started order whose provider end never arrives, or whose workflow completion never confirms the job, must not hold
    // a paid lane or its reservation forever: bound it from the runner start, after the job limit and the same reconciliation
    // grace used for vanished workflows, even if the provider keeps reporting it running or the workflow never completes.
    // Closing an order the provider may still be running or billing frees the lane too early, so settle only once both
    // cancellation requests were accepted or the provider order is terminal; an unconfirmed cancellation retries next tick.
    if (boundSettles) {
      const accepted = cancelled ? cancelAccepted : await this.cancelBoth(flow.runId, t.order_id ?? String(order.id));
      const terminal = end !== null || ["done", "failed", "refused"].includes(order.state);
      if (accepted || terminal) {
        // The end wait is over: apply the signed disk-shortage policy before the unbilled missing-confirmation close.
        // Stop-switch and late-start cancels still win; without a signed disk report nothing else changes.
        if (!stopRequested && !startedLate && shortage) {
          this.settleShortage(t, flow, end ?? this.now(), testsRan, shortage);
        } else {
          close("cancelled", "Missing execution confirmation.", this.now());
        }
      }
      return;
    }
    if (!completionConfirmed) return;
    // fishbowl closes the session before it learns GitHub's job conclusion; a passing test must not be judged in that gap.
    // The grace runs from the job's own completion, so queue wait before placement cannot consume it.
    const settling = this.now() - (end ?? start ?? t.requested_at ?? this.now()) < RECONCILIATION_GRACE_MS;
    if (!abort && order.state === "done" && order.conclusion === null && settling) return;
    if (!order.start || !order.end) {
      if (!abort && settling) return;
      // The end wait is over: a signed disk-shortage report is settled by the disk policy instead of the unbilled
      // missing-confirmation error. Stop-switch and late-start cancels still win.
      if (!stopRequested && !startedLate && shortage) {
        this.settleShortage(t, flow, end ?? this.now(), testsRan, shortage);
        return;
      }
      close(abort ? "cancelled" : "error", abort ? "Missing execution confirmation." : errorLog("Missing execution confirmation."), this.now(), undefined, { reason: why, ...jobExtra });
      return;
    }
    const conclusion = abort || flow.conclusion === "cancelled" ? "cancelled"
      : order.state === "done" && flow.conclusion === "passed" && order.conclusion === "success" ? "passed"
      : flow.conclusion === "failed" ? "failed" : "error";
    // Disk shortage counts only from the runner's signed report (flow.log is the parsed OPENCI_REPORT log). Whether
    // this run is the free first shortage is fixed by the runner it was dispatched to (order.bigger), never by the
    // repository's state at report time, so concurrent runs and late reports cannot change its charge.
    if (conclusion === "error" && shortage) {
      this.settleShortage(t, flow, order.end, testsRan, shortage);
      return;
    }
    close(conclusion, flow.log ?? "No signed-off test result was received.", order.end, flow.scope, { reason: why, ...jobExtra });
  }

  // A run sent to the bigger runner (or a retry) that never got a machine ends as our error with bigger-unavailable, not as cancelled.
  private queueWaitOutcome(t: Ticket, stopRequested: boolean): { status: "cancelled" | "error"; extra?: { reason: "bigger-unavailable" } } {
    return t.source === "job" && (t.bigger === 1 || (t.attempt ?? 0) > 1) && !stopRequested
      ? { status: "error", extra: { reason: "bigger-unavailable" } }
      : { status: "cancelled" };
  }

  // A shortage the runner itself reported. Disk: free on a normal runner, charged on the bigger one. Memory (job runs only): charged,
  // unless the job is queued again. A run on a normal runner is queued once more for the bigger runner, and then costs nothing itself
  // (FishLedger.retryBigger says when). The order is settled exactly once.
  private settleShortage(t: Ticket, flow: DispatchInfo, end: number, testsRan: boolean, kind: "disk" | "memory") {
    const log = flow.log ?? "No signed-off test result was received.";
    if (!t.bigger && this.partners.biggerLabel && this.ledger.retryBigger(t, log, end, kind)) return;
    this.ledger.finish(t, "error", log, end, testsRan, kind === "disk" && t.bigger === 1 && t.not_public !== 1, undefined, t.source === "job" ? { reason: kind } : {});
  }

  // An unreadable log or order is retried every tick, but only for the reconciliation grace after its first failure; then the
  // order settles without it instead of holding its lane.
  private givenUp(failures: Map<string, number>, id: string): boolean {
    const since = failures.get(id) ?? this.now();
    failures.set(id, since);
    return this.now() - since >= RECONCILIATION_GRACE_MS;
  }

  // An order seen before that is no longer among the newest ones listed is read by its number: missing there does not mean over.
  private async orderOf(t: Ticket, market: Market, matches: (job: FishJob) => boolean): Promise<FishJob | undefined> {
    const listed = market.jobs.find(matches);
    if (listed || t.order_id === null) return listed;
    const read = await this.partners.buyer.order(Number(t.order_id));
    return read && matches(read) ? read : undefined;
  }

  // true only when every cancellation request was accepted; an unconfirmed stop must keep the order pending for retry.
  private async cancelBoth(run: number, order: string | null): Promise<boolean> {
    const { buyer, github } = this.partners;
    const results = await Promise.allSettled([github.cancel(run), ...(order ? [buyer.stop(Number(order))] : [])]);
    return results.every(result => result.status === "fulfilled");
  }

  async credits() {
    if (this.partners.contributions) await syncContributions(this.ledger.db, this.partners.contributions, this.now());
  }

  // Rows that passed their last check come first, and one refused now gives its slot to the next, so invisible rows
  // cannot starve visible ones (#504). Every row is picked once, up front, and an answer is written at once to all picked
  // rows of its repository and commit, never kept for later: the repository may turn private while a slow refresh runs.
  async refresh() {
    const due = this.ledger.recent(MAX_RENEWAL_CHECKS);
    const unanswered = this.ledger.retries(UNANSWERED, REFRESH_LIMIT);
    const refused = this.ledger.retries(REFUSED, Math.max(MIN_RETRIES, REFRESH_LIMIT - due.length - unanswered.length));
    const picked = Map.groupBy([...due, ...unanswered, ...refused], checkKey);
    const wasRefused = new Set(refused.map((row) => row.id));
    const answered = new Set<string>();
    let used = 0; // checks, not rows: older runs of one commit must not take the slots of newer runs
    for (const [index, row] of [...due, ...unanswered, ...refused].entries()) {
      const key = checkKey(row);
      if (answered.has(key) || (index < due.length && used >= REFRESH_LIMIT)) continue;
      let visible: boolean;
      try {
        visible = await this.partners.visible(row);
      } catch (error) {
        if (!isRefusal(error)) {
          if (!wasRefused.has(row.id)) this.ledger.visibility(row.id, UNANSWERED);
          used += 1; // an outage must not make the refresh try every due row
          continue;
        }
        visible = false;
      }
      answered.add(key);
      for (const same of picked.get(key)!) this.ledger.visibility(same.id, visible ? "public" : REFUSED);
      if (visible) used += 1;
    }
  }
}

export function createPump(config: Config, db: Database, source: GitHubApi, env: Record<string, string | undefined>) {
  if (!config.fishbowlOnly || env.OPENCI_BUY !== "1") return null;
  if (!config.stopFile || !config.publicRepos) throw new Error("buyer requires a stop switch and public limits");
  const base = fishbowlBase(env);
  const repoName = dispatchRepoName(env);
  // Production fishbowl polls openci-runs: a staging buyer on that repository could let production runners take and bill its jobs.
  if ((base === "https://fishbowl.run") !== (repoName === "openci-runs")) throw new Error("staging and production need separate dispatch repositories");
  const biggerLabel = env.OPENCI_BIGGER_RUNNER_LABEL || null;
  if (biggerLabel && !RUNNER_LABEL.test(biggerLabel)) throw new Error("invalid OPENCI_BIGGER_RUNNER_LABEL");
  const store = new Store(db, config, Date.now);
  const buyer = new Fishbowl(readFileSync(env.OPENCI_BUYER_KEY_FILE ?? "", "utf8").trim(), spendPolicy(env), base, `openci-network/${repoName}`);
  const pump = new Pump(new FishLedger(db, store, Date.now), {
    github: new DispatchGitHub({
      appId: env.OPENCI_DISPATCH_APP_ID ?? "",
      installationId: Number(env.OPENCI_DISPATCH_INSTALLATION_ID),
      privateKey: readFileSync(env.OPENCI_DISPATCH_KEY_FILE ?? "", "utf8"),
      repoName,
    }),
    buyer,
    // fishbowl only serves contributions to a read-scoped key of the openci account; the buying key gets 403.
    ...(env.OPENCI_CONTRIB_KEY_FILE ? { contributions: (since: number) => new Fishbowl(readFileSync(env.OPENCI_CONTRIB_KEY_FILE!, "utf8").trim(), buyer.policy, base).contributions(since) } : {}),
    stopped: () => !!config.stopFile && existsSync(config.stopFile),
    biggerLabel,
    visible: async t => {
      const row = store.getRepo(t.repo_id);
      if (!store.isApproved(row) || row.full_name !== t.repo) return false;
      return (await source.resolve(toRepository(row), t.sha)).sha === t.sha;
    },
  });
  return pump;
}
