#!/usr/bin/env python3
"""Give back the seconds a run was charged, once, for a reason an operator writes.

usage: run-refund.py --reason TEXT [--apply] [--db PATH] [--audit PATH] [--grants PATH] RUN_ID...

Without --apply it opens the database read-only and prints what it would do. With --apply each run is checked and
refunded in one write transaction, so it is safe while the server or another copy of this script runs.
It always returns all charged seconds and never more: there is no option for an amount. Refused: a run that is unknown,
unfinished, not charged, paid by a deleted account, or refunded before (here, by duplicate-run-guard.py, whose
oldest refunds are only in its audit log, or by an operator refund line in credit-grants.jsonl). Copies of one commit
belong to duplicate-run-guard.py, not here.
Prints one WOULD-REFUND, REFUNDED or REFUSED line per run. Exits 1 when any run was refused.
"""
import argparse
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

DB = "/var/lib/openci/state.sqlite"
AUDIT = "/var/lib/openci/credit-refunds.jsonl"
GRANTS = "credit-grants.jsonl"  # next to AUDIT
MAX_REASON = 300
# Runs are crypto.randomUUID() in the server: a full id, never a prefix.
RUN_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def when(ms):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ms / 1000))


def audited_duplicates(path):
    """Run ids in the duplicate guard's audit log. Its oldest refunds are nowhere else, so whatever cannot be read stops the script."""
    try:
        lines = Path(path).read_text("utf-8").split("\n")
    except FileNotFoundError:
        sys.exit(f"error: no audit log at {path}; give its path with --audit, or --audit /dev/null if duplicate-run-guard.py never refunded here")
    except (OSError, UnicodeDecodeError) as error:
        sys.exit(f"error: cannot read the audit log {path}: {error}")
    ids = set()
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            run_id = json.loads(line)["run_id"]
        except (ValueError, KeyError, TypeError):
            run_id = None
        if not isinstance(run_id, str):
            # The guard skips a cut last line and would refund its run again, so it is no way to mend the log.
            sys.exit(f"error: unreadable line {number} in {path}, which may be the only record of a refund; "
                     "restore the line from a backup before duplicate-run-guard.py runs again")
        ids.add(run_id)
    return ids


def audited_grants(path):
    """Run ids on the operator refund lines of the grants audit log, as {run id: line number}.

    Every line has at, user_id and reason. A refund line also has runs (the full ids it paid back) and credit_seconds;
    grant and correction lines have no runs. A line that cannot be read stops the script, because it may be the only
    record of a refund.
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


def refusal(db, run_id, audited, granted, grants_path):
    """(why this run is not refunded or None, its row)."""
    run = db.execute(
        """SELECT r.status, r.user_id, r.repo, r.sha, r.pr, r.created_at,
                  o.payer, o.seconds, o.requested_at, o.finished_at, o.tests_ran, o.disk_billed
           FROM runs r LEFT JOIN fish_orders o ON o.run_id = r.id WHERE r.id = ?""",
        (run_id,),
    ).fetchone()
    if run is None:
        return "no such run", None
    before = db.execute("SELECT seconds, at, reason FROM run_refunds WHERE run_id = ?", (run_id,)).fetchone()
    if before:
        return f"already refunded {before['seconds']} seconds at {when(before['at'])}: {before['reason']}", run
    copy = db.execute("SELECT first_run_id, seconds, at FROM credit_refunds WHERE run_id = ?", (run_id,)).fetchone()
    if copy:
        return f"already refunded {copy['seconds']} seconds at {when(copy['at'])} as a duplicate of {copy['first_run_id']}", run
    if run_id in audited:
        return "already refunded as a duplicate (audit log)", run
    if run_id in granted:
        return f"already refunded in the grants log {grants_path} line {granted[run_id]}", run
    if run["status"] in ("queued", "running"):
        return f"the run is {run['status']}", run
    # An open order may still get seconds, even when the run has finished and it has none yet.
    if run["finished_at"] is None and (run["requested_at"] is not None or run["seconds"] is not None):
        return "the order is not settled yet", run
    # The same rule as CHARGED in server/credits.ts.
    if not run["seconds"] or run["seconds"] <= 0 or (run["status"] == "error" and run["tests_ran"] != 1 and run["disk_billed"] != 1):
        return "the run was not charged", run
    if db.execute("SELECT 1 FROM users WHERE id = ?", (payer(run),)).fetchone() is None:
        return "the account that paid was deleted", run
    return None, run


def payer(run):
    # payer is set when another account's runner took the job; 0 is a deleted account.
    return run["user_id"] if run["payer"] is None else run["payer"]


def refund(db, run_id, reason, audited, granted, grants_path, apply):
    if apply:
        db.execute("BEGIN IMMEDIATE")
    try:
        why, run = refusal(db, run_id, audited, granted, grants_path)
        if why is None and apply:
            at = int(time.time() * 1000)
            # Dated now, like a promo grant: a contribution dated at its run is a duplicate refund (credit_contributions_refund_recorded).
            row = db.execute(
                "INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, ?, ?, ?, ?)",
                (payer(run), run["seconds"], at, at, at),
            )
            db.execute(
                "INSERT INTO run_refunds(run_id, user_id, seconds, reason, contribution_id, at) VALUES (?, ?, ?, ?, ?, ?)",
                (run_id, payer(run), run["seconds"], reason, row.lastrowid, at),
            )
            db.execute("COMMIT")
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")
    if why is not None:
        print(f"REFUSED run={run_id} {why}", flush=True)
        return 0
    pr = f" pr={run['pr']}" if run["pr"] else ""
    print(f"{'REFUNDED' if apply else 'WOULD-REFUND'} run={run_id} user={payer(run)} seconds={run['seconds']} "
          f"{run['repo']}@{run['sha'][:7]}{pr} {run['status']} created={when(run['created_at'])}", flush=True)
    return run["seconds"]


def main():
    parser = argparse.ArgumentParser(description="Refund the charged seconds of runs, once each.", allow_abbrev=False)
    parser.add_argument("runs", nargs="+", metavar="RUN_ID", help="full run id")
    parser.add_argument("--reason", required=True, help="kept in run_refunds; one line people can read")
    parser.add_argument("--apply", action="store_true", help="write the refunds; without it nothing is written")
    parser.add_argument("--db", default=DB)
    parser.add_argument("--audit", default=AUDIT)
    parser.add_argument("--grants", default=None, help=f"grants audit log; default: {GRANTS} in the folder of --audit")
    args = parser.parse_args()
    reason = args.reason.strip()
    if not reason or len(reason) > MAX_REASON or not reason.isprintable():
        parser.error(f"--reason must be one line of 1 to {MAX_REASON} printable characters")
    runs = list(dict.fromkeys(args.runs))

    db = sqlite3.connect(f"{Path(args.db).resolve().as_uri()}?mode={'rw' if args.apply else 'ro'}", uri=True, timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    # The server owns the schema, so a refund never runs without the triggers that keep it single.
    if db.execute("SELECT COUNT(*) FROM sqlite_master WHERE name IN ('run_refunds', 'run_refunds_once', 'credit_refunds_once')").fetchone()[0] != 3:
        sys.exit("error: this database has no run_refunds table; deploy a server that creates it first")
    grants_path = args.grants if args.grants is not None else str(Path(args.audit).parent / GRANTS)
    audited = audited_duplicates(args.audit)
    granted = audited_grants(grants_path)
    given = [refund(db, run_id, reason, audited, granted, grants_path, args.apply) for run_id in runs]
    refused = given.count(0)
    print(f"{'refunded' if args.apply else 'would refund'} runs={len(runs) - refused} seconds={sum(given)} refused={refused} reason={reason}")
    if not args.apply:
        print("nothing was written; add --apply to refund")
    sys.exit(1 if refused else 0)


if __name__ == "__main__":
    main()
