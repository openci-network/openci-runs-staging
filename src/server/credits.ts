import type { Database } from "bun:sqlite";

// 1 credit = 1 billed runner second. Spending is read from fish_orders; earning comes from fishbowl seller contributions.
export type CreditPolicy = { backOfQueue: number; refuse: number };
export type Standing = "ok" | "back" | "refused";

// No balance reaches this line: a policy set to it neither delays nor refuses anyone. dist/credits.js reads the same value.
export const NO_LIMIT = -1e12;
// During the beta a negative balance is only recorded. Each line is switched on with its environment variable.
export const DEFAULT_CREDIT_POLICY: CreditPolicy = { backOfQueue: NO_LIMIT, refuse: NO_LIMIT };
export const DEBT_LOG = "OpenCI credit balance is below the refusal line. New builds are paused until it is repaid.";
const MAX_LOOKBACK_MS = 31 * 86_400_000;

export function creditPolicy(env: Record<string, string | undefined>): CreditPolicy {
  const read = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > 0) throw new Error(`${name} must be a whole number of credits, zero or below`);
    return value;
  };
  const refuse = read("OPENCI_CREDIT_REFUSE", DEFAULT_CREDIT_POLICY.refuse);
  // With only the refusal line set, the queue line sits on it, so no account is delayed without being refused.
  const policy = { backOfQueue: read("OPENCI_CREDIT_BACK_OF_QUEUE", refuse), refuse };
  if (policy.refuse > policy.backOfQueue) throw new Error("OPENCI_CREDIT_REFUSE must not be above OPENCI_CREDIT_BACK_OF_QUEUE");
  return policy;
}

const earnedSql = (user: string) => `COALESCE((SELECT SUM(c.seconds) FROM credit_contributions c WHERE c.user_id = ${user}), 0)`;
// A run that ends in error is normally not charged, except when the runner signed off a test verdict or observed a
// billable limit (fish_orders.tests_ran) or a bigger-runner disk-shortage report (fish_orders.disk_billed): those
// seconds stay theirs. Old rows keep their stored value.
const CHARGED = "o.seconds > 0 AND (u.status <> 'error' OR o.tests_ran = 1 OR o.disk_billed = 1)";
export const chargedSql = (run: string) =>
  `COALESCE((SELECT o.seconds FROM fish_orders o JOIN runs u ON u.id = o.run_id WHERE o.run_id = ${run} AND ${CHARGED}), 0)`;
// What accounts deleted earlier by this GitHub account owe. Orders open at the deletion count with their final seconds.
const keptDebtSql = (github: string) =>
  `(COALESCE((SELECT d.debt FROM deleted_usage d WHERE d.github_id = ${github}), 0)
    + COALESCE((SELECT SUM(${chargedSql("l.run_id")}) FROM deleted_runs l WHERE l.github_id = ${github} AND l.owed = 1), 0))`;
const spentSql = (user: string) =>
  `(COALESCE((SELECT SUM(o.seconds) FROM fish_orders o JOIN runs u ON u.id = o.run_id WHERE u.user_id = ${user} AND o.payer IS NULL AND ${CHARGED}), 0)
    + COALESCE((SELECT SUM(o.seconds) FROM fish_orders o JOIN runs u ON u.id = o.run_id WHERE o.payer = ${user} AND ${CHARGED}), 0)
    + COALESCE((SELECT ${keptDebtSql("a.github_id")} FROM users a WHERE a.id = ${user}), 0))`;
export const balanceSql = (user: string) => `(${earnedSql(user)} - ${spentSql(user)})`;

export function standing(balance: number, policy: CreditPolicy): Standing {
  if (balance <= policy.refuse) return "refused";
  return balance <= policy.backOfQueue ? "back" : "ok";
}

export function account(db: Database, userId: number, policy: CreditPolicy) {
  const row = db.query<{ earned: number; spent: number }, []>(
    `SELECT ${earnedSql(String(userId))} AS earned, ${spentSql(String(userId))} AS spent`,
  ).get()!;
  const balance = row.earned - row.spent;
  return { balance, earned: row.earned, spent: row.spent, standing: standing(balance, policy), ...policy };
}

// Public ranking: no user ids, names or emails, only figures ordered by balance.
export function leaderboard(db: Database, policy: CreditPolicy, limit = 20) {
  const rows = db.query<{ earned: number; spent: number }, []>(
    `SELECT ${earnedSql("users.id")} AS earned, ${spentSql("users.id")} AS spent FROM users`,
  ).all().filter((r) => r.earned > 0 || r.spent > 0)
    .map((r) => ({ earned: r.earned, spent: r.spent, balance: r.earned - r.spent }))
    .sort((a, b) => b.balance - a.balance || b.earned - a.earned);
  return {
    unit: "runner_second",
    ...policy,
    accounts: rows.length,
    backOfQueue_accounts: rows.filter((r) => standing(r.balance, policy) === "back").length,
    refused_accounts: rows.filter((r) => standing(r.balance, policy) === "refused").length,
    board: rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r })),
  };
}

export function creditNote(kind: "back" | "refused", origin: string, balance: number) {
  const repay = [
    "**How to repay:** contributing your own machine as an OpenCI runner to earn credits is coming soon. 1 credit = 1 runner second.",
    "**갚는 방법:** 내 장비를 OpenCI 러너로 등록해 크레딧을 쌓는 기능은 곧 열려요. 1크레딧 = 러너 1초.",
    `Your balance / 현재 잔고: **${balance}** · ${origin}/app/`,
  ].join("\n\n");
  return kind === "refused"
    ? { title: "Credit balance too low: new builds paused / 크레딧 부족: 새 빌드 중지", summary: `${DEBT_LOG}\n\n크레딧 잔고가 거절선 아래라 새 빌드를 받지 않아요. 진행 중이던 빌드는 끝까지 실행돼요.\n\n${repay}` }
    : { title: "Low credit balance: this build waits behind others / 크레딧 부족: 다른 빌드 뒤로 대기", summary: `Builds from accounts below the queue line run after everyone else.\n\n잔고가 대기선 아래라 다른 빌드가 모두 시작된 뒤에 실행돼요.\n\n${repay}` };
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// Credits OpenCI accounts whose sign-up email matches an approved fishbowl seller. Each window [since, until) is booked once.
export async function syncContributions(db: Database, fetchWindow: (since: number) => Promise<unknown>, now: number) {
  const last = db.query<{ until: number }, []>("SELECT until FROM credit_sync WHERE name = 'fishbowl'").get();
  const cursor = last?.until ?? 0;
  const since = Math.max(cursor, now - MAX_LOOKBACK_MS + 60_000);
  const data = await fetchWindow(since);
  if (typeof data !== "object" || data === null || !Array.isArray((data as { sellers?: unknown }).sellers)) {
    throw new Error("invalid contributions response");
  }
  const { until, sellers } = data as { until: unknown; sellers: unknown[] };
  if (typeof until !== "number" || !Number.isSafeInteger(until) || until < since || until > now + 60_000) {
    throw new Error("invalid contributions window");
  }
  const users = new Map(db.query<{ id: number; email: string }, []>("SELECT id, email FROM users").all()
    .map((u) => [sha256(u.email.trim().toLowerCase()), u.id]));
  let credited = 0;
  db.transaction(() => {
    // fetchWindow awaited outside the write lock, so another sync may have booked this window meanwhile.
    // Only the caller that still sees the cursor it read may book [since, until); a stale caller skips
    // and the next sync resumes from the advanced cursor.
    const current = db.query<{ until: number }, []>("SELECT until FROM credit_sync WHERE name = 'fishbowl'").get()?.until ?? 0;
    if (current !== cursor) return;
    for (const s of sellers) {
      if (typeof s !== "object" || s === null) continue;
      const { email_sha256: hash, seconds } = s as { email_sha256?: unknown; seconds?: unknown };
      const userId = typeof hash === "string" ? users.get(hash.toLowerCase()) : undefined;
      if (userId === undefined || typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) continue;
      db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, ?, ?, ?, ?)")
        .run(userId, seconds, since, until, now);
      credited += seconds;
    }
    db.query("INSERT INTO credit_sync(name, until) VALUES ('fishbowl', ?) ON CONFLICT(name) DO UPDATE SET until = excluded.until")
      .run(until);
  }).immediate();
  return { since, until, credited };
}
