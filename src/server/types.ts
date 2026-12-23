export type Repository = {
  id: number;
  fullName: string;
  installationId: number;
  defaultBranch: string;
  pushedAt?: number;
};

// OpenCI 앱이 설치된 GitHub 계정(조직 또는 개인). 정지된 설치는 저장소를 읽을 수 없어 목록이 비어 있다.
export type Account = {
  login: string;
  org: boolean;
  installationId: number;
  suspended: boolean;
  repositories: Repository[];
};

export type PullRequestSnapshot = {
  state: "open" | "closed";
  headSha: string;
  // GitHub 의 updated_at(UTC ms). 열림·닫힘뿐 아니라 댓글, 라벨, push 로도 바뀐다.
  updatedAt?: number;
};

export type CheckNote = { title: string; summary: string };

export type ResolvedRef = { sha: string; fullName: string };
export type NameListener = (repoId: number, fullName: string) => void;

export type CheckStage =
  | "queued"
  | "in_progress"
  | "success"
  | "failure"
  | "cancelled"
  | "neutral";

export interface GitHubApi {
  // GitHub 이 답한 저장소 이름을 읽는 즉시 알려 준다.
  hearNames(listener: NameListener): void;
  authorizeUrl(state: string, verifier: string): string;
  login(code: string, verifier: string, discard: (token: string) => Promise<void>): Promise<{ email: string; token: string; githubId: number }>;
  revoke(token: string): Promise<void>;
  accounts(token: string): Promise<Account[]>;
  repositories(token: string): Promise<Repository[]>;
  resolve(repo: Repository, ref: string): Promise<ResolvedRef>;
  currentName(repo: Repository): Promise<{ fullName: string }>;
  pullRequest(repo: Repository, pr: number): Promise<PullRequestSnapshot>;
  verifyWebhook(raw: string, signature: string): boolean;
  check(
    repo: Repository,
    sha: string,
    runId: string,
    stage: CheckStage,
    checkId?: number,
    note?: CheckNote,
    // 이 단계는 이미 보냈고 중복 체크만 끝내면 된다.
    sent?: boolean,
  ): Promise<number>;
  installUrl(state: string): string;
}

// 선택 사항인 두 번째 앱(OpenCI Runners)에서 서버가 쓰는 부분.
export interface RunnersApi {
  hearNames(listener: NameListener): void;
  installUrl(): string;
  verifyWebhook(raw: string, signature: string): boolean;
}

export type RunStatus = "queued" | "running" | "passed" | "failed" | "cancelled" | "error";

export type RunExecution = {
  runner: string;
  provider: "openci";
  startedAt: number;
  seconds: number;
  internal: true;
};

/** What a finished run covered, for the pages; absent when it covered everything or we cannot tell that it did not. */
export type RunCoverage = {
  /** The runner sent a scope that could not be read. */
  unknown?: true;
  /** Fewer jobs ran than the workflows have. */
  jobs?: number; total?: number; more?: true;
  /** The job that ran, in the repository's words. */
  job?: string;
  /** A pass whose log shows no test result. */
  uncounted?: true;
};

export type Run = {
  id: string;
  repoId: number;
  repo: string;
  sha: string;
  status: RunStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  log?: string;
  ref?: string;
  pr?: number | null;
  execution?: RunExecution;
  /** Queued because no machine is free for it. */
  capacityLimited?: true;
  /** Queued because OpenCI starts no more runs for now, although a machine may be free. */
  startsLimited?: true;
  runnerLabel?: string;
  noTests?: true;
  reason?: string;
  /** Set when `reason` is one of our fixed sentences (activity.ts CloseReason), for the pages to translate. */
  closed?: "not-placed" | "not-accepted" | "not-confirmed" | "queue-full" | "waited-too-long" | "not-started" | "requeued";
  /** An error run whose runner seconds were charged to the customer. */
  billedSeconds?: number;
  /** A free disk-shortage error run whose repository will use a bigger runner for later runs. */
  biggerNext?: true;
  /** What a passed or failed run left out of the repository's CI (activity.ts runCoverage). */
  coverage?: RunCoverage;
};
