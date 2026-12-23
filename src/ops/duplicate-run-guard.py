#!/usr/bin/env python3
"""Find runs that repeat the same repo + commit (+ PR) and refund the billed seconds of every copy after the first billed one.

Runs on the control-plane host (piped over ssh as this one file). A refund is a credit_contributions row with
since = until = the duplicate run's created_at (contributions never use a 0-width window). credit_refunds records each
refunded run id in the same transaction as its contribution, so a crash or a failed audit append can never refund a run
twice. The audit log is derived from credit_refunds and repaired on later passes.
Without --apply it opens the database read-only, prints the DUP lines and the REFUND lines it would make, and writes
nothing; --apply makes those refunds. --dry-run means the same as no flag; giving both --apply and --dry-run stops.
--db/--audit/--manual/--grants give other paths for a database copy.
The grants audit log (credit-grants.jsonl, next to the audit log unless --grants says otherwise) is read first: a run
on an operator refund line is already paid back by hand, so it is neither refunded again nor kept as the one charge. A
missing grants log or a line that cannot be read stops the script before it writes anything.
"""
import fcntl
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

DB = "/var/lib/openci/state.sqlite"
AUDIT = "/var/lib/openci/credit-refunds.jsonl"
MANUAL = "/var/lib/openci/manual-runs.txt"
GRANTS = "credit-grants.jsonl"  # next to AUDIT
# Runs are crypto.randomUUID() in the server: a full lowercase id, never a prefix.
RUN_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

_args = sys.argv[1:]
APPLY = "--apply" in _args
if APPLY and "--dry-run" in _args:
    sys.exit("error: give --apply or --dry-run, not both")
PREVIEW = not APPLY


def _option(name, value):
    if name not in _args:
        return value
    index = _args.index(name)
    if index + 1 >= len(_args):
        raise SystemExit(f"{name} needs a path")
    return _args[index + 1]


DB = _option("--db", DB)
AUDIT = _option("--audit", AUDIT)
MANUAL = _option("--manual", MANUAL)
GRANTS_PATH = _option("--grants", str(Path(AUDIT).parent / GRANTS))
SINCE_MS = 1797829200000  # 2026-12-21 05:00 UTC: #48 (webhook recovery) went live after this
# The unbilled first run (error, no verdict, not disk_billed) of a commit that server/fish-pump.ts queued once more for a
# bigger disk: not a duplicate. A billed error run (test verdict, memory limit or bigger-runner disk charge) is never excluded.
# Current runners say "not enough free disk on this OpenCI runner (...)"; older runners used the bigger-runner prefix.
BIGGER_RETRY = (
    "%needs a bigger runner (%disk%",
    "%not enough free disk on this OpenCI runner (it filled up during the run)%",
    "%not enough free disk on this OpenCI runner (the job needs about %",
)
UNBILLED_FIRST_DISK = "r.status = 'error' AND COALESCE(o.tests_ran, 0) = 0 AND COALESCE(o.disk_billed, 0) = 0 AND (" + " OR ".join(
    "COALESCE(r.log, '') LIKE ?" for _ in BIGGER_RETRY
) + ")"
REASON = "duplicate run for the same repo+commit (+PR); second and later copies are refunded"


def audit_rows(f):
    """Parse complete JSONL rows from binary f, ignoring a truncated final line."""
    f.seek(0)
    rows = []
    valid_end = 0
    while True:
        line = f.readline()
        if not line:
            break
        if not line.strip():
            valid_end = f.tell()
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            if f.readline():
                raise
            break
        valid_end = f.tell()
    return rows, valid_end


def audit_run_ids(path):
    try:
        with open(path, "rb") as f:
            rows, _ = audit_rows(f)
            return {row["run_id"] for row in rows}
    except FileNotFoundError:
        return set()


def audited_grants(path):
    """Run ids on the operator refund lines of the grants audit log, as {run id: line number}.

    Same rules as run-refund.py. Every line has at, user_id and reason. A refund line also has runs (the full ids it
    paid back) and credit_seconds; grant and correction lines have no runs. A line that cannot be read stops the
    script, because it may be the only record of a refund.
    """
    try:
        lines = Path(path).read_text("utf-8").split("\n")
    except FileNotFoundError:
        sys.exit(f"error: no grants log at {path}; give its path with --grants, or --grants /dev/null if nothing was ever granted or refunded by hand here")
    except (OSError, UnicodeDecodeError) as error:
        sys.exit(f"error: cannot read the grants log {path}: {error}")
    ids = {}
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            row = None
        readable = isinstance(row, dict) and all(key in row for key in ("at", "user_id", "reason"))
        if readable and "runs" in row:
            runs = row["runs"]
            readable = isinstance(runs, list) and all(isinstance(run_id, str) and RUN_ID.fullmatch(run_id) for run_id in runs)
        if not readable:
            sys.exit(f"error: unreadable line {number} in {path}, which may be the only record of a refund; "
                     "restore the line from a backup before refunding")
        for run_id in row.get("runs", []):
            ids.setdefault(run_id, number)
    return ids


granted = audited_grants(GRANTS_PATH)
done = audit_run_ids(AUDIT)
done.update(granted)

try:
    with open(MANUAL) as f:
        manual = {line.strip() for line in f if line.strip()}
except FileNotFoundError:
    manual = set()

if PREVIEW:
    db = sqlite3.connect(Path(DB).resolve().as_uri() + "?mode=ro", uri=True, timeout=5, isolation_level=None)
else:
    db = sqlite3.connect(DB, timeout=5, isolation_level=None)
    db.execute(
        """CREATE TABLE IF NOT EXISTS credit_refunds (
               run_id TEXT PRIMARY KEY,
               first_run_id TEXT NOT NULL,
               user_id INTEGER NOT NULL,
               repo TEXT NOT NULL,
               sha TEXT NOT NULL,
               pr INTEGER,
               seconds INTEGER NOT NULL,
               at INTEGER NOT NULL
           )"""
    )
# 실행 전에 적힌 감사 줄과 이미 환불한 run 은 다시 환불하지 않는다.
if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credit_refunds'").fetchone():
    done.update(row[0] for row in db.execute("SELECT run_id FROM credit_refunds"))

# Runs an operator refunded for another reason (run-refund.py). They are not duplicates, so they never enter credit_refunds
# or the audit log, but like any refunded run they are neither refunded again nor the one charge kept for a group.
has_run_refunds = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_refunds'").fetchone() is not None
if has_run_refunds:
    done.update(row[0] for row in db.execute("SELECT run_id FROM run_refunds"))


def refunded_by_operator(*run_ids):
    marks = ", ".join("?" for _ in run_ids)
    return has_run_refunds and db.execute(f"SELECT 1 FROM run_refunds WHERE run_id IN ({marks})", run_ids).fetchone() is not None


# JIT runs (source = 'jit') are one run per GitHub workflow_job and legitimately share repo+commit across matrix
# jobs, so the duplicate key includes source and gh_job_id alongside repo+commit (+PR). Runs with different
# commands are separate requested work on the same commit (#273), so the key includes command too. Job runs
# (source = 'job') are one run per workflow job, and a retry of the same job shares run_jobs.job_key, so the key
# includes job_key when that table exists. The script and server deploy separately, so a database without the
# run_jobs table still groups as before with an empty job key.
has_run_jobs = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_jobs'").fetchone() is not None
job_join = " LEFT JOIN run_jobs j ON j.run_id = r.id" if has_run_jobs else ""
job_key_sql = "COALESCE(j.job_key, '')" if has_run_jobs else "''"
groups = db.execute(
    """SELECT r.repo_id, r.repo, r.sha, COALESCE(r.pr, 0), COALESCE(r.source, ''), COALESCE(r.gh_job_id, 0), COALESCE(r.command, ''), """
    + job_key_sql + """, COUNT(*)
       FROM runs r LEFT JOIN fish_orders o ON o.run_id = r.id""" + job_join + """
       WHERE r.created_at >= ? AND NOT (""" + UNBILLED_FIRST_DISK + """)
       GROUP BY r.repo_id, r.sha, COALESCE(r.pr, 0), COALESCE(r.source, ''), COALESCE(r.gh_job_id, 0), COALESCE(r.command, ''), """
    + job_key_sql + """
       HAVING COUNT(*) > 1""",
    (SINCE_MS, *BIGGER_RETRY),
).fetchall()

for repo_id, repo, sha, pr, source, gh_job_id, command, job_key, n in groups:
    rows = db.execute(
        """SELECT r.id, r.user_id, r.status, r.created_at, o.seconds, o.finished_at, o.tests_ran, o.disk_billed FROM runs r
           LEFT JOIN fish_orders o ON o.run_id = r.id""" + job_join + """
           WHERE r.repo_id = ? AND r.sha = ? AND COALESCE(r.pr, 0) = ?
             AND COALESCE(r.source, '') = ? AND COALESCE(r.gh_job_id, 0) = ?
             AND COALESCE(r.command, '') = ? AND """ + job_key_sql + """ = ? AND r.created_at >= ?
             AND NOT (""" + UNBILLED_FIRST_DISK + """)
           ORDER BY r.created_at, r.id""",
        (repo_id, sha, pr, source, gh_job_id, command, job_key, SINCE_MS, *BIGGER_RETRY),
    ).fetchall()
    rows = [r for r in rows if r[0] not in manual]
    if len(rows) < 2:
        continue
    print(f"DUP {repo}@{sha[:7]} pr={pr or '-'} runs={n} " + " ".join(f"{r[0][:8]}:{r[2]}:{r[4]}" for r in rows), flush=True)
    # Billing (server/credits.ts) charges seconds > 0 unless the run errored before the runner signed off a
    # test verdict/limit (tests_ran) or a bigger-runner disk-shortage report (disk_billed). A copy that is not billed
    # (error without verdict/charge, unfinished, zero-second, ownerless) or is already refunded cannot be the one charge
    # kept for the group, so the earliest remaining billed copy stays charged and every later billed copy is refunded.
    # A group with no billed copy gets no refund.
    billed = [
        r for r in rows
        if r[1] is not None and r[5] is not None and r[4] and r[4] > 0 and (r[2] != "error" or r[6] == 1 or r[7] == 1)
    ]
    kept_run_id = next((r[0] for r in billed if r[0] not in done), None)
    if kept_run_id is None:
        continue
    for run_id, user_id, _, created_at, seconds, _, _, _ in billed:
        if run_id in done or run_id == kept_run_id:
            continue
        if PREVIEW:
            done.add(run_id)
            print(f"REFUND user={user_id} seconds={seconds} run={run_id[:8]} {repo}@{sha[:7]}", flush=True)
            continue
        at = int(time.time() * 1000)
        try:
            db.execute("BEGIN IMMEDIATE")
            # An operator refund made since this pass read the ledger changes which copy is kept; the next pass decides again.
            if refunded_by_operator(run_id, kept_run_id):
                db.execute("ROLLBACK")
                break
            db.execute(
                "INSERT INTO credit_refunds(run_id, first_run_id, user_id, repo, sha, pr, seconds, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (run_id, kept_run_id, user_id, repo, sha, pr or None, seconds, at),
            )
            db.execute(
                "INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, ?, ?, ?, ?)",
                (user_id, seconds, created_at, created_at, at),
            )
            db.execute("COMMIT")
        except sqlite3.IntegrityError:
            if db.in_transaction:
                db.execute("ROLLBACK")
            # 같은 run 을 다른 프로세스가 먼저 환불한 경우에만 건너뛴다.
            if db.execute("SELECT 1 FROM credit_refunds WHERE run_id = ?", (run_id,)).fetchone():
                continue
            raise
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        done.add(run_id)
        print(f"REFUND user={user_id} seconds={seconds} run={run_id[:8]} {repo}@{sha[:7]}", flush=True)

# 감사 로그는 환불 원장에서 파생한다. 감사 파일을 잠근 뒤 다시 읽으므로 동시 실행도 줄을 겹쳐 쓰지 않는다.
if APPLY:
    refunded = db.execute(
        """SELECT run_id, first_run_id, user_id, repo, sha, pr, seconds, at FROM credit_refunds ORDER BY at, run_id"""
    ).fetchall()
    audited = audit_run_ids(AUDIT)
    if refunded and not all(row[0] in audited for row in refunded):
        with open(AUDIT, "a+b") as f:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            try:
                rows, valid_end = audit_rows(f)
                audited = {row["run_id"] for row in rows}
                lines = []
                for run_id, first_run_id, user_id, repo, sha, pr, seconds, at in refunded:
                    if run_id in audited:
                        continue
                    entry = {"at": at, "run_id": run_id, "first_run_id": first_run_id, "user_id": user_id,
                             "repo": repo, "sha": sha, "pr": pr or None, "seconds": seconds, "reason": REASON}
                    lines.append(json.dumps(entry) + "\n")
                    audited.add(run_id)
                if lines:
                    size = f.seek(0, 2)
                    separator = b""
                    if valid_end > 0:
                        f.seek(valid_end - 1)
                        if f.read(1) != b"\n":
                            separator = b"\n"
                    if valid_end < size:
                        f.truncate(valid_end)
                    f.write(separator + "".join(lines).encode("utf-8"))
                    f.flush()
            finally:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
else:
    print("nothing was written; add --apply to refund", flush=True)
