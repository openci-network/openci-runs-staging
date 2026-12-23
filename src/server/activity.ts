import type { Database } from "bun:sqlite";
import { WAITS } from "./fishbowl";
import type { CheckNote, Run, RunCoverage, RunExecution } from "./types";

const DAY_MS = 86_400_000;
const RECENT_LIMIT = 30;
const DECORATE_CHUNK = 200;
const PUBLIC_STATUSES = "('running', 'passed', 'failed', 'cancelled', 'error')";

// 실제로 시작된 주문: 실행 중(종료 시각 없음)이거나, 공급자 확정 초(seconds)가 있는 종료 주문.
// 대기·시작 중 주문은 started_at 이 채워져 있어도 state 가 'running' 이 아니면 제외한다.
const STARTED = `o.started_at IS NOT NULL AND o.started_at <= $now AND (
  (o.state = 'running' AND o.finished_at IS NULL AND o.last_seen BETWEEN o.started_at AND $now
    AND o.last_seen >= $now - 30000 AND $now - o.started_at <= COALESCE(o.timeout_sec, 300) * 1000)
  OR (o.finished_at IS NOT NULL AND o.seconds IS NOT NULL AND o.seconds >= 0))`;

// 공개 가능 조건: 최근 검증된 공개, 활성 저장소(숫자 ID·이름 일치), 중립 러너 이름, 40자리 소문자 hex sha.
const PUBLIC = `o.public_until > $now
  AND (o.runner GLOB 'Open-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
    OR o.runner GLOB 'Locked-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
  AND r.sha NOT GLOB '*[^0-9a-f]*' AND length(r.sha) = 40
  AND p.enabled = 1`;

const JOINS = `fish_orders o
  JOIN runs r ON r.id = o.run_id
  JOIN repos p ON p.id = r.repo_id AND p.full_name = r.repo`;

// The latest later run on the same commit and same job (or neither has a job key) of a run that did not pass; a run that never started counts from when it was created, never from query time.
const RERUN = `(SELECT $col FROM runs x INDEXED BY runs_repo_sha LEFT JOIN fish_orders xo ON xo.run_id = x.id
  LEFT JOIN run_jobs xj ON xj.run_id = x.id
  WHERE r.status IN ('failed', 'error', 'cancelled') AND x.repo_id = r.repo_id AND x.sha = r.sha AND x.id <> r.id
    AND xj.job_key IS rj.job_key
    AND COALESCE(xo.started_at, x.created_at) > o.started_at
  ORDER BY COALESCE(xo.started_at, x.created_at) DESC, x.id DESC LIMIT 1)`;

export type ActivityItem = {
  repo: string;
  sha: string;
  pr: number | null;
  runner: string;
  status: "running" | "passed" | "failed" | "cancelled" | "error";
  startedAt: number;
  seconds: number;
  reason: string | null;
  /** Set when `reason` is one of our fixed sentences, for the pages to translate. */
  closed?: CloseReason;
  /** An error run whose runner seconds were charged to the customer. */
  billedSeconds?: number;
  /** A free disk-shortage error run whose repository will use a bigger runner for later runs. */
  biggerNext?: true;
  noTests?: true;
  /** Without the job's name: the repository wrote it, and this list is public. */
  coverage?: Omit<RunCoverage, "job">;
  /** A run that did not pass and was run again on the same commit later: the latest later result, so the old row links to it. */
  rerun?: { status: ActivityItem["status"] | "queued"; startedAt: number | null };
  // 운영자 확인 실행(check_runs): 화면은 이 행들을 "내부 확인 실행"으로 묶어 접는다.
  check?: true;
  internal: true;
};

export type Activity = {
  runningNow: number;
  secondsToday: number;
  dayStart: number;
  asOf: number;
  recent: ActivityItem[];
};

type RecentRow = {
  repo: string;
  sha: string;
  pr: number | null;
  runner: string;
  status: ActivityItem["status"];
  started_at: number;
  finished_at: number | null;
  seconds: number | null;
  last_seen: number | null;
  log: string | null;
  close_reason: string | null;
  tests_ran: number | null;
  disk_billed: number | null;
  repo_bigger: number | null;
  rerun_status: ActivityItem["status"] | "queued" | null;
  rerun_started: number | null;
  checked: number;
};

const RUNNER_NOTE = /^\[openci-runner\] (.{1,200})$/;
// The runner's own note (runner/src/batch-job.ts) for a job that found or left too little free disk.
// Current runners say "not enough free disk on this OpenCI runner (...)"; older runners used the bigger-runner prefix.
export const NEEDS_MORE_DISK = /^(?:no supported test layout: needs a bigger runner \([^)]*\bdisk\b|not enough free disk on this OpenCI runner\b)/;

/** The runner's own note for a job that hit the memory limit. Disk notes can share this beginning, so test for those first. */
export const NEEDS_MORE_MEMORY = /^no supported test layout: needs a bigger runner\b/;

/** The runner's own note line (the last one; tests run before it, so test output cannot replace it). */
function runnerNote(log: string | null): string | null {
  if (!log) return null;
  const lines = log.split("\n").map((line) => line.trim()).filter(Boolean);
  const note = lines.findLast((line) => RUNNER_NOTE.test(line));
  return note ? RUNNER_NOTE.exec(note)![1]! : null;
}

// Only why OpenCI itself could not run a job is public: the runner's own note or a one-line control-plane message, never test output.
export function errorReason(status: ActivityItem["status"], log: string | null): string | null {
  if (status !== "error" || !log) return null;
  const note = runnerNote(log);
  if (note) return note;
  const lines = log.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length === 1 && lines[0]!.length <= 200 ? lines[0]! : null;
}

/** Why a run ended as an error although the runner did not report one, or was cancelled because it never started, as a fixed code to keep (fish_orders.close_reason). */
export type CloseReason = "not-placed" | "not-accepted" | "not-confirmed" | "queue-full" | "waited-too-long" | NotStarted;
/** Our wait for a machine ended first. `requeued`: the same commit was queued once more. */
export type NotStarted = "not-started" | "requeued";
export const isNotStarted = (code: string | null | undefined): code is NotStarted => code === "not-started" || code === "requeued";
/** The same for the run of one workflow job. These have no words yet, so closeReason does not show them. */
export type JobCloseReason = "scope-missing" | "scope-unreadable" | "scope-mismatch" | "memory" | "disk" | "bigger-unavailable" | "job-missing" | "matrix-unreadable" | "input-too-large";

// Fixed words only: what the machine provider wrote about the order can name machines, prices and our settings, so it is never kept or shown.
const CLOSE_TEXT: Record<CloseReason, { en: string; ko: string }> = {
  "not-placed": {
    en: "The machine for this job could not be started. This is not a problem with your code. Run it again.",
    ko: "이 job을 돌릴 기기를 시작하지 못했어요. 코드 문제가 아니니 다시 실행해 주세요.",
  },
  "not-accepted": {
    en: "The job ran, but OpenCI could not accept the result from the machine it ran on. This is not a problem with your code. Run it again.",
    ko: "job은 돌았지만, 돌린 기기의 결과를 OpenCI가 인정하지 못했어요. 코드 문제가 아니니 다시 실행해 주세요.",
  },
  "not-confirmed": {
    en: "OpenCI could not confirm how this job ended, so this is not a test result. Run it again.",
    ko: "이 job이 어떻게 끝났는지 OpenCI가 확인하지 못했어요. 시험 결과가 아니니 다시 실행해 주세요.",
  },
  "queue-full": {
    en: "Too many of your runs are already waiting, so this one was not queued. This is not a problem with your code. It is not tried again by itself: when some of them have finished, push a new commit or close and reopen the pull request.",
    ko: "이미 기다리는 실행이 너무 많아 이 실행은 대기열에 넣지 않았어요. 코드 문제가 아니에요. 저절로 다시 돌지 않으니, 앞의 실행이 몇 개 끝난 뒤 새 커밋을 올리거나 PR을 닫았다가 다시 열어 주세요.",
  },
  "waited-too-long": {
    en: "This run waited in line for a day without getting its turn, so it ended. This is not a problem with your code. It is not tried again by itself: push a new commit or close and reopen the pull request.",
    ko: "하루 동안 줄에서 기다렸지만 차례가 오지 않아 끝냈어요. 코드 문제가 아니에요. 저절로 다시 돌지 않으니 새 커밋을 올리거나 PR을 닫았다가 다시 열어 주세요.",
  },
  "not-started": {
    en: "OpenCI could not start this run in time, so it was cancelled. This is not a problem with your code. To run it again, push a new commit or close and reopen the pull request.",
    ko: "OpenCI가 이 실행을 제때 시작하지 못해 취소했어요. 코드 문제가 아니에요. 다시 돌리려면 새 커밋을 올리거나 PR을 닫았다가 다시 열어 주세요.",
  },
  requeued: {
    en: "OpenCI could not start this run in time, so it was cancelled. This is not a problem with your code. OpenCI has queued the same commit again, so there is nothing for you to do.",
    ko: "OpenCI가 이 실행을 제때 시작하지 못해 취소했어요. 코드 문제가 아니에요. 같은 커밋을 OpenCI가 다시 대기열에 넣었으니 따로 하실 일은 없어요.",
  },
};

/** The stored code of a run that ended that way, or null; a code this version does not know is not shown. */
export function closeReason(status: string, stored: string | null | undefined): CloseReason | null {
  if (!stored || !Object.hasOwn(CLOSE_TEXT, stored)) return null;
  return status === (isNotStarted(stored) ? "cancelled" : "error") ? (stored as CloseReason) : null;
}

export const closeReasonText = (reason: CloseReason): string => CLOSE_TEXT[reason].en;

/** The check of a run closed for such a reason: whose fault it is, what to do, and whether it was charged. */
export function closeNote(reason: CloseReason, billedSeconds: number): CheckNote {
  const { en, ko } = CLOSE_TEXT[reason];
  return {
    title: reason === "queue-full" ? "Not queued: too many runs are waiting / 대기 중인 실행이 많아 넣지 않음"
      : isNotStarted(reason) ? "OpenCI could not start this run in time / OpenCI가 제때 시작하지 못함" : "OpenCI could not finish this run / OpenCI가 이 실행을 끝내지 못함",
    summary: billedSeconds > 0
      ? `${en} The time it used was charged (${billedSeconds} seconds).\n\n${ko} 이 실행이 쓴 시간만큼(${billedSeconds}초) 요금이 나왔어요.`
      : `${en} No credits were charged.\n\n${ko} 크레딧은 차감되지 않았어요.`,
  };
}

/** Disk shortage is taken only from the runner's signed report (log comes from OPENCI_REPORT), never raw test output. */
export function isDiskShortage(status: string | null, log: string | null): boolean {
  if (status !== "error") return false;
  const note = runnerNote(log);
  return note !== null && NEEDS_MORE_DISK.test(note);
}

// 러너가 "테스트를 못 찾음"을 알리는 방식: 로그나 러너 메모가 `no-tests:` 로 시작한다. 상태는 그대로 error 이고 표시만 다르다.
const NO_TESTS_TITLE = "No tests found / 테스트를 못 찾음";
export const NO_TESTS_SUMMARY = "No tests found — add one line `command: ...` to .openci.yml at the repo root\n\n테스트를 못 찾음 — 저장소 루트 .openci.yml에 command: 한 줄을 적어 주세요";

// How the runner's note begins when it left deploy, publish and release jobs alone and had nothing else to run (ONLY_SENDING in runner/src/batch-job.ts).
const ONLY_SENDING = "no-tests: nothing was run: these workflows only deploy, publish or release";

/** The check of a run that found nothing to run. */
export function noTestsNote(log: string | null): CheckNote {
  if (errorReason("error", log)?.startsWith(ONLY_SENDING)) {
    return {
      title: "Nothing to run but deploy jobs / 배포 job뿐이라 돌리지 않음",
      summary: "OpenCI never deploys, publishes or releases, and it found no other workflow job it could run here. To run your tests, add one line `command: ...` to .openci.yml at the repo root\n\nOpenCI는 배포나 게시를 하지 않으므로 그런 job은 돌리지 않고, 이 저장소의 워크플로에서 돌릴 수 있는 다른 job을 찾지 못했어요. 테스트를 돌리려면 저장소 루트 .openci.yml에 `command: ...` 한 줄을 적어 주세요",
    };
  }
  return { title: NO_TESTS_TITLE, summary: NO_TESTS_SUMMARY };
}

export function isNoTests(status: string, log: string | null): boolean {
  if (status !== "error" || !log) return false;
  return log.trimStart().startsWith("no-tests:") || errorReason(status, log)?.startsWith("no-tests:") === true;
}

export type SkippedStep = { step: string; name: string; reason: string };

const SKIPPED_STEP_LINE = /^\[openci\] step (\d+(?:\.\d+)*): (.+) - skipped: (.+)$/;
const MAX_SKIPPED_STEPS = 20;

/** Steps a workflow-derived run logged as skipped (`[openci] step N: <name> - skipped: <reason>`; N is `3.1` inside a local composite action), in log order. */
export function skippedSteps(log: string | null): SkippedStep[] {
  if (!log) return [];
  const steps: SkippedStep[] = [];
  for (const raw of log.split("\n")) {
    const match = SKIPPED_STEP_LINE.exec(raw.trim());
    if (match) steps.push({ step: match[1]!, name: match[2]!, reason: match[3]! });
  }
  return steps;
}

/** What a run covered, from the runner's report (runner/src/run-scope.ts). */
export type RunScope = {
  ran: string; jobs: number; total: number; more: boolean; notRun: string[]; tests: number;
  /** Steps GitHub runs and this run did not, one line each (runner/src/run-gaps.ts), and how many there were. */
  leftOut?: string[]; leftOutTotal?: number;
  /** Why the failure says nothing about the code; the runner sends it only on evidence. The verdict is read from fish_orders.neutral_reason, never from the log. */
  notCode?: string | null;
  /** SHA-256 of the run_jobs job_key this run proved it executed (job runs only). */
  jobKey?: string;
};

// 제어부가 저장할 로그의 끝에 붙이는 줄. 로그를 가리고 자른 뒤에 붙이므로 작업의 출력이 지우거나 망가뜨릴 수 없고,
// 작업이 같은 줄을 찍어도 마지막 것이 제어부의 것이다. scopeNote 가 다시 읽는다.
const UNREADABLE_SCOPE = "[openci-runner] scope: unreadable";
const RAN_LINE = /^\[openci-runner\] ran ([01]) of (at least )?(\d+) workflow jobs: (.+)$/;
const NOT_RUN_LINE = /^\[openci-runner\] job not run: (.+)$/;
const LEFT_OUT_LINE = /^\[openci-runner\] left out: (.+)$/;
const MORE_LEFT_OUT_LINE = /^\[openci-runner\] left out, not listed: (\d+)$/;
const NOT_CODE_LINE = /^\[openci-runner\] not the code: (.+)$/;
const TESTS_LINE = /^\[openci-runner\] tests seen: (\d+)$/;
const NO_SCOPE = "[openci-runner] scope: none";

/** The lines that keep a run's scope at the end of its stored log; null is a scope the runner sent but we could not read. */
export function scopeLog(scope: RunScope | null): string {
  if (!scope) return `${UNREADABLE_SCOPE}\n`;
  return [
    `[openci-runner] ran ${scope.jobs} of ${scope.more ? "at least " : ""}${scope.total} workflow jobs: ${scope.ran}`,
    // Below the first line, so the job's own output, which ends above it, cannot add one.
    ...(scope.notCode ? [`[openci-runner] not the code: ${scope.notCode}`] : []),
    ...(scope.leftOut ?? []).map((step) => `[openci-runner] left out: ${step}`),
    ...((scope.leftOutTotal ?? 0) > (scope.leftOut?.length ?? 0) ? [`[openci-runner] left out, not listed: ${scope.leftOutTotal! - (scope.leftOut?.length ?? 0)}`] : []),
    ...scope.notRun.map((name) => `[openci-runner] job not run: ${name}`),
    `[openci-runner] tests seen: ${scope.tests}`,
    "",
  ].join("\n");
}

/**
 * The log to store for a run that passed or failed: its scope last, so that scopeNote reads our lines and not the job's.
 * Without a scope (undefined: the run ran a command) a job's output that ends like ours gets a line of ours below it.
 */
export function withScope(log: string, scope: RunScope | null | undefined): string {
  const end = log.trimEnd();
  const last = end.slice(end.lastIndexOf("\n") + 1).trim();
  if (scope === undefined && last !== UNREADABLE_SCOPE && !TESTS_LINE.test(last)) return log;
  return `${log}${log === "" || log.endsWith("\n") ? "" : "\n"}${scope === undefined ? `${NO_SCOPE}\n` : scopeLog(scope)}`;
}

export type NeutralReason = "missing-setup" | "missing-secret" | "other";

/**
 * Why a run's failure goes to GitHub as neutral, as a fixed code to keep; null when it does not. The runner's sentence starts
 * with its own words (runner/src/run-gaps.ts), before any name the repository wrote.
 */
export function neutralReason(status: string, scope: RunScope | null | undefined): NeutralReason | null {
  if (status !== "failed" || !scope?.notCode) return null;
  if (/^step [\d.]+ needs /.test(scope.notCode)) return "missing-setup";
  return /^step [\d.]+ \(/.test(scope.notCode) ? "missing-secret" : "other";
}

// job 이름은 저장소가 정하므로 체크 요약에서 링크나 이미지가 되지 않게 코드로 감싼다.
const code = (name: string) => `\`${name.replaceAll("`", "'")}\``;

/** The same reading of the log as the check's (scopeNote), so a page and the check never tell different things. */
export function runCoverage(status: string, log: string | null): RunCoverage | null {
  return scopeNote(status, log)?.coverage ?? null;
}

/**
 * What a finished run covered, for its check: one job of a workflow is not the whole CI, and the title always says so.
 * `incomplete` makes the check neutral: a pass that counted no test and left jobs out, or whose scope could not be read, or a
 * failure with a `reason` (fish_orders.neutral_reason). A pass that counted a test, or left no job out, is a success (#560).
 * The scope is read from the end of the stored log, where withScope keeps the job's own output from being taken for one.
 * `leftOut` holds the left-out steps the summary lists. Null when the run ran a command the repository or the caller wrote.
 */
export function scopeNote(status: string, log: string | null, reason: string | null = null): (CheckNote & { incomplete: boolean; leftOut?: string[]; coverage?: RunCoverage }) | null {
  if (!log || (status !== "passed" && status !== "failed")) return null;
  const lines = log.split("\n").map((line) => line.trim());
  const last = lines.findLastIndex((line) => line !== "");
  if (lines[last] === UNREADABLE_SCOPE) {
    return {
      title: "Unknown which jobs ran / 실행한 범위를 알 수 없음",
      summary: "OpenCI could not read which workflow jobs this run covered, so it is not a pass of your whole CI.\n\n이 실행이 워크플로의 어디까지 돌렸는지 읽지 못했습니다. 전체 CI가 통과한 것으로 볼 수 없습니다.",
      incomplete: status === "passed",
      coverage: { unknown: true },
    };
  }
  const tests = TESTS_LINE.exec(lines[last] ?? "");
  if (!tests) return null;
  const notRun: string[] = [];
  let at = last - 1;
  for (let match; (match = NOT_RUN_LINE.exec(lines[at] ?? "")); at--) notRun.unshift(match[1]!);
  const unlisted = Number(MORE_LEFT_OUT_LINE.exec(lines[at] ?? "")?.[1] ?? 0);
  if (unlisted > 0) at--;
  const leftOut: string[] = [];
  for (let match; (match = LEFT_OUT_LINE.exec(lines[at] ?? "")); at--) leftOut.unshift(match[1]!);
  const notCode = status === "failed" && reason !== null ? (NOT_CODE_LINE.exec(lines[at] ?? "")?.[1] ?? null) : null;
  if (NOT_CODE_LINE.test(lines[at] ?? "")) at--;
  const ran = RAN_LINE.exec(lines[at] ?? "");
  const seen = Number(tests[1]);
  const total = ran ? Number(ran[3]) : 0;
  const jobs = ran ? Number(ran[1]) : 0;
  const partial = ran !== null && (total > jobs || ran[2] !== undefined);
  if (!partial && seen > 0 && leftOut.length === 0 && notCode === null) return null;
  const count = ran ? `${jobs} of ${ran[2] ?? ""}${total} jobs` : "";
  const failed = status === "failed";
  const none = seen === 0 && !failed;
  const title = [
    notCode ? "OpenCI could not run all of this job / OpenCI가 이 job을 다 실행하지 못함" : "",
    none ? "No test results found in the log / 로그에서 시험 결과를 찾지 못함" : "",
    ran && partial ? `Ran ${count}: ${ran[4]} / ${ran[2] ? "최소 " : ""}${total}개 중 ${jobs}개 실행` : "",
    leftOut.length > 0 && !notCode ? (failed ? "Steps left out, which may be why it failed / 빠진 단계가 있어 실패가 그 때문일 수 있음" : "Steps left out / 빠진 단계가 있음") : "",
  ].filter(Boolean).join(" · ");
  if (!title) return null;
  const summary = [
    notCode ? `This failure does not say that your code is wrong: ${code(notCode)}.\n\n이 실패는 코드의 잘못이라는 뜻이 아닙니다.` : "",
    none ? "The job ended without an error, but OpenCI found no test results in its log, so it cannot tell whether tests ran. Some tools, such as Gradle, do not print a test count.\n\n오류 없이 끝났지만 로그에서 시험 결과를 찾지 못해, 시험을 돌렸는지 알 수 없습니다. Gradle처럼 시험 수를 출력하지 않는 도구도 있습니다." : "",
    partial
      ? [
          `OpenCI ran ${count} that a push or pull request starts here: ${code(ran![4]!)}${seen > 0 ? ` (${seen} tests)` : ""}. This result says nothing about the jobs below. / 실행하지 않은 job의 결과는 여기에 들어 있지 않습니다.`,
          "",
          "Not run / 실행하지 않음:",
          ...notRun.map((name) => `- ${code(name)}`),
          ...(total - jobs > notRun.length ? [`- … ${total - jobs - notRun.length} more`] : []),
        ].join("\n")
      : "",
    leftOut.length > 0
      ? [
          failed && !notCode
            ? "GitHub runs these steps and OpenCI did not, so the failure may come from them. / GitHub에서는 돌지만 OpenCI가 돌리지 못한 단계입니다. 실패가 이것 때문일 수 있습니다."
            : "GitHub runs these steps and OpenCI did not. / GitHub에서는 돌지만 OpenCI가 돌리지 못한 단계입니다.",
          "",
          ...leftOut.map((step) => `- ${code(step)}`),
          ...(unlisted > 0 ? [`- … ${unlisted} more`] : []),
        ].join("\n")
      : "",
  ].filter(Boolean).join("\n\n");
  const coverage: RunCoverage = {
    ...(partial ? { jobs, total, job: ran![4]!, ...(ran![2] !== undefined ? { more: true as const } : {}) } : {}),
    ...(none ? { uncounted: true as const } : {}),
  };
  // Steps left out do not turn a pass into less: the pass stands, and the summary says what it did not run.
  return {
    title, summary, incomplete: failed ? reason !== null : none && partial,
    ...(leftOut.length > 0 ? { leftOut } : {}), ...(partial || none ? { coverage } : {}),
  };
}

export const SKIPPED_SECRETS_TITLE = "Steps skipped for secrets / secrets를 참조해 건너뛴 단계가 있음";

/** A finished run whose run step was skipped because it references secrets says which step and why in its check summary, unless `inScope` (scopeNote's left-out steps) has it. */
export function skippedSecretsNote(status: string, log: string | null, inScope: readonly string[] = []): CheckNote | null {
  if (status !== "passed" && status !== "failed") return null;
  const steps = skippedSteps(log).filter(({ step, reason }) => reason === "references secrets" && !inScope.some((line) => line.startsWith(`step ${step}: `)));
  if (steps.length === 0) return null;
  const listed = steps.slice(0, MAX_SKIPPED_STEPS).map((step) => `- step ${step.step}: ${step.name} — ${step.reason}`);
  if (steps.length > MAX_SKIPPED_STEPS) listed.push(`- … ${steps.length - MAX_SKIPPED_STEPS} more`);
  return {
    title: SKIPPED_SECRETS_TITLE,
    summary: [
      "These steps were skipped because they reference secrets; OpenCI never passes secrets to the job:",
      ...listed,
      "",
      "secrets를 참조해 건너뛴 단계입니다. OpenCI는 작업에 secret을 전달하지 않습니다.",
    ].join("\n"),
  };
}

function elapsedSeconds(row: { started_at: number; finished_at: number | null; seconds: number | null; last_seen: number | null }): number {
  return row.finished_at === null ? Math.floor(((row.last_seen ?? row.started_at) - row.started_at) / 1000) : (row.seconds ?? 0);
}

export function activity(db: Database, now: number): Activity {
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  // 집계는 공개 철회(만료·저장소 비활성)와 무관하게 실제 사용량 전체를 센다.
  const totals = db
    .query(
      `SELECT COALESCE(SUM(finished_at IS NULL), 0) AS running,
              COALESCE(SUM(MAX(0, MIN(ended, $now) - MAX(started_at, $dayStart))), 0) AS ms
       FROM (
         SELECT o.started_at, o.finished_at, o.last_seen AS ended
         FROM fish_orders o
         JOIN runs r ON r.id = o.run_id
         WHERE o.state = 'running' AND o.finished_at IS NULL AND r.status = 'running'
           AND o.started_at >= $now - COALESCE(o.timeout_sec, 300) * 1000 AND o.started_at <= $now
           AND o.last_seen BETWEEN o.started_at AND $now
           AND o.last_seen >= $now - 30000
         UNION ALL
         SELECT o.started_at, o.finished_at, o.started_at + o.seconds * 1000 AS ended
         FROM fish_orders o INDEXED BY fish_ended
         WHERE o.finished_at IS NOT NULL AND o.seconds IS NOT NULL AND o.seconds >= 0
           AND o.started_at IS NOT NULL AND o.started_at <= $now
           AND o.started_at + o.seconds * 1000 >= $dayStart
       )`,
    )
    .get({ $now: now, $dayStart: dayStart }) as { running: number; ms: number };

  const rows = db
    .query(
      `SELECT r.repo, r.sha, r.pr, o.runner, r.status, o.started_at, o.finished_at, o.seconds, o.last_seen, r.log,
         o.close_reason, o.tests_ran, o.disk_billed,
         o.not_public = 0 AND EXISTS (SELECT 1 FROM fish_orders xo2 JOIN runs xr2 ON xr2.id = xo2.run_id
           WHERE xo2.needs_bigger = 1 AND xr2.repo_id = r.repo_id) AS repo_bigger,
         ${RERUN.replace("$col", "x.status")} AS rerun_status, ${RERUN.replace("$col", "xo.started_at")} AS rerun_started,
              EXISTS (SELECT 1 FROM check_runs c WHERE c.run_id = r.id) AS checked
       FROM fish_orders o INDEXED BY fish_recent
       JOIN runs r ON r.id = o.run_id
       JOIN repos p ON p.id = r.repo_id AND p.full_name = r.repo
       LEFT JOIN run_jobs rj ON rj.run_id = r.id
       WHERE ${STARTED} AND ${PUBLIC}
         AND r.status IN ${PUBLIC_STATUSES} AND (o.finished_at IS NULL) = (r.status = 'running')
       ORDER BY o.started_at DESC, o.run_id DESC LIMIT ${RECENT_LIMIT}`,
    )
    .all({ $now: now }) as RecentRow[];

  return {
    runningNow: totals.running,
    secondsToday: Math.floor(totals.ms / 1000),
    dayStart,
    asOf: now,
    recent: rows.map((row) => {
      const closed = closeReason(row.status, row.close_reason);
      // The job wrote this log; it says nothing about why OpenCI closed the run.
      const log = closed ? null : row.log;
      const { job: _, ...coverage } = runCoverage(row.status, log) ?? {};
      return {
      repo: row.repo,
      sha: row.sha,
      pr: row.pr,
      runner: row.runner,
      status: row.status,
      startedAt: row.started_at,
      seconds: elapsedSeconds(row),
      reason: closed ? closeReasonText(closed) : errorReason(row.status, log),
      ...(closed ? { closed } : {}),
      ...(row.status === "error" && (row.tests_ran === 1 || row.disk_billed === 1) && (row.seconds ?? 0) > 0
        ? { billedSeconds: row.seconds! } : {}),
      ...(row.status === "error" && row.repo_bigger === 1 && isDiskShortage(row.status, log)
        && !(row.tests_ran === 1 || row.disk_billed === 1) ? { biggerNext: true as const } : {}),
      ...(isNoTests(row.status, log) ? { noTests: true as const } : {}),
      ...(Object.keys(coverage).length > 0 ? { coverage } : {}),
      ...(row.rerun_status ? { rerun: { status: row.rerun_status, startedAt: row.rerun_started } } : {}),
      ...(row.checked ? { check: true as const } : {}),
      internal: true,
      };
    }),
  };
}

type DecorateRow = {
  run_id: string;
  repo_id: number;
  repo: string;
  run_status: string;
  runner: string | null;
  started_at: number | null;
  finished_at: number | null;
  seconds: number | null;
  capacity_limited: number | null;
  last_seen: number | null;
  verified: number;
  started: number;
};

export function decorateRuns(db: Database, runs: Run[], now: number): Run[] {
  const byRun = new Map<string, DecorateRow>();
  for (let i = 0; i < runs.length; i += DECORATE_CHUNK) {
    const ids = runs.slice(i, i + DECORATE_CHUNK).map((run) => run.id);
    const params: Record<string, string | number> = { $now: now };
    ids.forEach((id, index) => {
      params[`$id${index}`] = id;
    });
    const marks = ids.map((_, index) => `$id${index}`).join(",");
    const sql = `SELECT r.id AS run_id, r.repo_id, r.repo, r.status AS run_status, o.runner, o.started_at, o.finished_at, o.seconds,
        o.capacity_limited, o.last_seen,
        COALESCE((${PUBLIC}), 0) AS verified,
        COALESCE((${STARTED}), 0) AS started
      FROM ${JOINS} WHERE r.id IN (${marks})`;
    for (const row of db.query(sql).all(params) as DecorateRow[]) byRun.set(row.run_id, row);
  }

  return runs.map((run) => {
    const row = byRun.get(run.id);
    if (!row || row.repo_id !== run.repoId || row.repo !== run.repo) return run;
    if (row.verified === 1 && row.started === 1 && row.runner !== null && row.started_at !== null) {
      const execution: RunExecution = {
        runner: row.runner,
        provider: "openci",
        startedAt: row.started_at,
        seconds: elapsedSeconds({ started_at: row.started_at, finished_at: row.finished_at, seconds: row.seconds, last_seen: row.last_seen }),
        internal: true,
      };
      return { ...run, execution };
    }
    if (run.status === "queued" && row.run_status === "queued" && row.started_at === null) {
      if (row.capacity_limited === WAITS.runner) return { ...run, capacityLimited: true };
      if (row.capacity_limited === WAITS.limit) return { ...run, startsLimited: true };
    }
    return run;
  });
}
