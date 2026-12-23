#!/usr/bin/env python3
"""Grant a one-time promotional credit to the owner of the repositories under a GitHub login.

The credits row and its promo_grants dedupe key commit in one SQLite transaction, so a failed audit
append or a concurrent invocation can never grant the same login twice. A later invocation repairs a
missing audit row from promo_grants.
The grants audit log also holds operator refund lines (runs). Every line must be readable, by the same
rule the refund tools use: an object with at, user_id and reason, and runs as a list of full lowercase
run ids when present. A line that cannot be read may be the only record of a grant or a refund, so it is
never changed or removed: the tool stops without writing anything.
Prints ALREADY/GRANTED/WAIT lines for operators.
"""
import fcntl
import json
import re
import sqlite3
import sys
import time

DB = "/var/lib/openci/state.sqlite"
AUDIT = "/var/lib/openci/credit-grants.jsonl"
# GitHub logins: 1-39 of [A-Za-z0-9-], never starting or ending with a hyphen. This also rejects LIKE wildcards.
LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
# Runs are crypto.randomUUID() in the server: a full lowercase id, never a prefix.
RUN_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def audit_rows(f):
    """Every row of the grants audit log, or stop: a line that cannot be read is never changed or removed."""
    f.seek(0)
    rows = []
    for number, line in enumerate(f, 1):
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
            sys.exit(f"error: unreadable line {number} in {AUDIT}, which may be the only record of a grant or a refund; "
                     "restore the line from a backup before granting")
        rows.append(row)
    return rows


def append_audit(entry, key):
    """Append entry unless the locked audit log already has a row for key."""
    with open(AUDIT, "a+b") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            rows = audit_rows(f)
            if any(row.get("login", "").lower() == key for row in rows):
                return
            size = f.seek(0, 2)
            separator = b""
            if size > 0:
                f.seek(size - 1)
                if f.read(1) != b"\n":
                    separator = b"\n"
            f.write(separator + (json.dumps(entry) + "\n").encode("utf-8"))
            f.flush()
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)

if len(sys.argv) != 4:
    print("usage: promo-grant.py LOGIN CREDITS REASON", file=sys.stderr)
    sys.exit(2)
try:
    credits = int(sys.argv[2])
except ValueError:
    print(f"error: credits must be a positive integer: {sys.argv[2]}", file=sys.stderr)
    sys.exit(2)
if credits <= 0:
    print(f"error: credits must be positive: {credits}", file=sys.stderr)
    sys.exit(2)
login, reason = sys.argv[1], sys.argv[3]
key = login.lower()

try:
    with open(AUDIT, "rb") as f:
        rows = audit_rows(f)
    if any(row.get("login", "").lower() == key for row in rows):
        print(f"ALREADY {login}")
        sys.exit(0)
except FileNotFoundError:
    pass

if not LOGIN.match(login):
    print(f"WAIT {login} owners=0")
    sys.exit(0)

db = sqlite3.connect(DB, timeout=5, isolation_level=None)
db.execute("PRAGMA busy_timeout = 5000")
db.execute(
    "CREATE TABLE IF NOT EXISTS promo_grants ("
    "login TEXT PRIMARY KEY, user_id INTEGER NOT NULL, credits INTEGER NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL)"
)
db.execute("BEGIN IMMEDIATE")
row = db.execute(
    "SELECT login, user_id, credits, at, reason FROM promo_grants WHERE login = ?", (key,)
).fetchone()
if row:
    db.execute("ROLLBACK")
    append_audit(
        {"at": row[3], "login": row[0], "user_id": row[1], "credits": row[2], "reason": row[4]}, key
    )
    print(f"ALREADY {login}")
    sys.exit(0)
# Exact owner prefix compare; substr has no LIKE wildcards, so a_ or % can never match another owner.
owners = db.execute(
    "SELECT DISTINCT enabled_by FROM repos WHERE enabled_by IS NOT NULL AND lower(substr(full_name, 1, ?)) = ?",
    (len(key) + 1, key + "/"),
).fetchall()
if len(owners) != 1:
    db.execute("ROLLBACK")
    print(f"WAIT {login} owners={len(owners)}")
    sys.exit(0)
user_id = owners[0][0]
now = int(time.time() * 1000)
try:
    db.execute(
        "INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, ?, ?, ?, ?)",
        (user_id, credits, now, now, now),
    )
    db.execute(
        "INSERT INTO promo_grants(login, user_id, credits, at, reason) VALUES (?, ?, ?, ?, ?)",
        (key, user_id, credits, now, reason),
    )
    db.execute("COMMIT")
except BaseException:
    if db.in_transaction:
        db.execute("ROLLBACK")
    raise

append_audit({"at": now, "login": login, "user_id": user_id, "credits": credits, "reason": reason}, key)
print(f"GRANTED {login} user={user_id} credits={credits}")
