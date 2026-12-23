#!/usr/bin/env bash
# Entry point of the OpenCI workflow. Inputs arrive only as OPENCI_REPO, OPENCI_SHA, OPENCI_RUN_ID,
# OPENCI_TIMEOUT_SEC and the optional OPENCI_COMMAND_B64, OPENCI_JOB_B64, OPENCI_PROXY_TOKEN and OPENCI_VISIBILITY. All but the last are validated
# against fixed patterns before anything uses them; any OPENCI_VISIBILITY but "public", also none, means "not public". The proxy address is a constant, never an input.
# Sourcing this file only defines functions (the tests use that); executing it runs the job.
# Exactly one OPENCI_REPORT marker is printed; the exit code is 0 only when the tests passed.
set -euo pipefail
export LC_ALL=C
umask 077

OPENCI_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# bubblewrap maps the job's uid 0 to the user that starts it. When that is the machine's root, the job owns the kernel's own files
# (/proc/sys, cgroups), so a root runner starts the job program and bubblewrap as this uid, which has no account on the machine.
JOB_UID=2000000001
JOB_USER=()
if [[ $(id -u) == 0 ]]; then JOB_USER=(setpriv --reuid "$JOB_UID" --regid "$JOB_UID" --clear-groups --); fi
BUDGET_SEC=10770
TEARDOWN_SEC=15
REPORTED=0
REPORT_FD=1
OPENCI_PROXY_URL=tls://proxy.openci.network:8443
# "direct": command mode reaches the internet from the runner host with minimal blocks; "proxy" goes through OPENCI_PROXY_URL.
OPENCI_NETWORK=direct
MAX_COMMAND_B64_CHARS=8192
MAX_JOB_B64_CHARS=32768

report_fixed() {
  printf 'OPENCI_REPORT:%s\n' "$(printf '{"status":"%s","log":"%s"}' "$1" "$2" | base64 -w0)" >&"$REPORT_FD"
  REPORTED=1
}
die() {
  report_fixed error "$1"
  exit 1
}
on_exit() {
  # A forked child (for example an async child killed before exec) inherits this trap; only the main shell reports.
  [[ $BASHPID == "$$" ]] || return 0
  if declare -F cleanup_sandbox >/dev/null; then cleanup_sandbox; fi
  if ((REPORTED == 0)); then report_fixed error "the OpenCI script stopped unexpectedly"; fi
}

# Runs one foreground child in its own session/process group, so a termination signal can reach
# the child and every descendant and be waited out before this shell exits. Background jobs of a
# non-interactive bash inherit SIGINT/SIGQUIT ignored, so env restores default handling for every
# handled signal before setsid execs the child (letting the child's own signal traps run).
ACTIVE_CHILD=
SPAWNING=0
PENDING_SIGNAL=
PENDING_CODE=0
run_child() {
  local status=0 sig code
  SPAWNING=1
  env --default-signal=HUP,INT,QUIT,TERM setsid "$@" &
  ACTIVE_CHILD=$!
  SPAWNING=0
  if [[ -n $PENDING_SIGNAL ]]; then
    trap '' INT TERM HUP
    sig=$PENDING_SIGNAL code=$PENDING_CODE
    PENDING_SIGNAL=
    stop_active_child "$sig"
    exit "$code"
  fi
  wait "$ACTIVE_CHILD" || status=$?
  ACTIVE_CHILD=
  return "$status"
}
stop_active_child() {
  local sig=$1 pid=$ACTIVE_CHILD i=0
  [[ -n $pid ]] || return 0
  ACTIVE_CHILD=
  while { kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null; } && ((i < 50)); do
    # Retry until the child has entered its process group, then signal the whole group.
    kill -s "$sig" -- "-$pid" 2>/dev/null || kill -s "$sig" "$pid" 2>/dev/null || true
    sleep 0.1
    i=$((i + 1))
  done
  if kill -0 -- "-$pid" 2>/dev/null; then kill -KILL -- "-$pid" 2>/dev/null || true; fi
  if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi
  wait "$pid" 2>/dev/null || true
}
on_signal() {
  if [[ -z $ACTIVE_CHILD ]] && ((SPAWNING)); then
    # The fork has not recorded its pid yet; run_child stops it as soon as $! is known.
    # Keep the traps active here so a child forked after this point does not inherit ignored signals.
    PENDING_SIGNAL=$2
    PENDING_CODE=$1
    return 0
  fi
  trap '' INT TERM HUP
  if [[ -n $ACTIVE_CHILD ]]; then stop_active_child "$2"; fi
  exit "$1"
}

# Whether no proxy address can hold a login. Only then is a tool's error text shown: curl prints an address it cannot parse in full, and
# a password can be cut, decoded or misplaced in it. ci.yml has the same function for its own downloads: change both together.
no_proxy_login() {
  local address plain='^((https?|socks(4a?|5h?)?):/{1,3})?([a-z0-9._-]+|\[[0-9a-f:.]+\])(:[0-9]*)?/?$'
  for address in "${https_proxy-}" "${HTTPS_PROXY-}" "${all_proxy-}" "${ALL_PROXY-}"; do
    if [[ -n $address && ! ${address,,} =~ $plain ]]; then return 1; fi
  done
}

validate_inputs() {
  [[ ${OPENCI_REPO-} =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ && ${OPENCI_REPO#*/} != . && ${OPENCI_REPO#*/} != .. ]] || die "invalid repo input"
  [[ ${OPENCI_SHA-} =~ ^[0-9a-f]{40}$ ]] || die "invalid sha input"
  [[ ${OPENCI_RUN_ID-} =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || die "invalid run_id input"
  [[ ${OPENCI_TIMEOUT_SEC-} =~ ^[1-9][0-9]{0,4}$ ]] && ((OPENCI_TIMEOUT_SEC <= 10800)) || die "invalid timeout_sec input"
  [[ ${GITHUB_RUN_ID-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT-} =~ ^[0-9]+$ ]] || die "missing GitHub run context"
  # The command is decoded and checked again by the runner (UTF-8, at most 4096 bytes); here only its transport is vetted.
  local command_b64=${OPENCI_COMMAND_B64-}
  [[ $command_b64 =~ ^[A-Za-z0-9+/]*={0,2}$ ]] && ((${#command_b64} <= MAX_COMMAND_B64_CHARS)) || die "invalid command_b64 input"
  # The job is decoded and checked again by the runner (JSON shape and size); here only its transport is vetted.
  local job_b64=${OPENCI_JOB_B64-}
  [[ $job_b64 =~ ^[A-Za-z0-9+/]*={0,2}$ ]] && ((${#job_b64} <= MAX_JOB_B64_CHARS)) || die "invalid job_b64 input"
  [[ -z $job_b64 || -z $command_b64 ]] || die "job_b64 and command_b64 cannot both be set"
  [[ ${OPENCI_PROXY_TOKEN-} =~ ^[A-Za-z0-9._-]{0,256}$ ]] || die "invalid proxy_token input"
}

# Some runner images ship Docker but no bubblewrap. Docker's default seccomp refuses nested user namespaces, so a
# repository's own sandbox tests fail there: install bubblewrap first when the runner can (root or passwordless sudo),
# and record the outcome in the job log without changing the sandbox choice.
ensure_bwrap() {
  local bwrap_status=already-present
  local -a as_root=()
  if ! command -v bwrap >/dev/null; then
    if ! command -v apt-get >/dev/null; then
      bwrap_status=skipped
    elif [[ $(id -u) == 0 ]]; then
      as_root=()
    elif run_child sudo -n true 2>/dev/null; then
      # Passwordless sudo on an egress-only host (microVM runners): keep the proxy settings apt needs to reach the mirror.
      as_root=(sudo -n --preserve-env=http_proxy,https_proxy,HTTP_PROXY,HTTPS_PROXY,no_proxy,NO_PROXY)
    else
      bwrap_status=skipped
    fi
    if [[ $bwrap_status != skipped ]]; then
      # bash runs a trap only after a foreground command ends, so anything that can take long goes through run_child.
      if run_child timeout 180 "${as_root[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap >/dev/null 2>&1 ||
        { run_child timeout 120 "${as_root[@]}" apt-get update -qq >/dev/null 2>&1 &&
          run_child timeout 180 "${as_root[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap >/dev/null 2>&1; } &&
        command -v bwrap >/dev/null; then
        bwrap_status=installed
      else
        bwrap_status=failed
      fi
    fi
  fi
  echo "openci: bwrap=$bwrap_status"
}

# The kernel refuses a sandbox its own /proc while anything covers part of the machine's (one runner image covers boot_id), and
# then bubblewrap cannot start. As root, run the job in a private mount namespace without those covers; the machine keeps them.
proc_covers() {
  awk '$5 ~ "^/proc/" && $5 != "/proc/sys/fs/binfmt_misc" { print $5 }' /proc/self/mountinfo
}
uncover_proc() {
  local cover
  if [[ -n ${OPENCI_PROC_UNCOVERED-} ]]; then
    for cover in $(proc_covers); do umount "$cover" || true; done
  elif [[ $(id -u) == 0 && -n $(proc_covers) ]] && unshare --mount true 2>/dev/null; then
    OPENCI_PROC_UNCOVERED=1 exec unshare --mount --propagation private bash "${BASH_SOURCE[0]}"
  fi
}

# Sets WORK, the directory everything of the job lives in. Some runners keep the runner's own directory on a small RAM disk
# (tmpfs) while the machine has a real disk: then the job goes to the roomiest of the given writable directories on a real disk,
# and $OPENCI_DIR/work links to it for the workflow's clean-up step. What a job writes to a disk can be read from a snapshot of it, so
# only a job whose server says that nothing of it is private is moved; without a word from the server it stays.
choose_work_dir() {
  local dir type free best="" best_free
  read -r type best_free < <(df -PTm "$OPENCI_DIR" | awk 'NR == 2 { print $2, $5 }')
  WORK=$OPENCI_DIR/work
  # A root runner starts the job as another user: let it pass through this directory (WORK itself stays private to it). Below a
  # private directory such as /root it still cannot get here, so the job needs another place.
  if ((${#JOB_USER[@]})); then
    chmod 711 "$OPENCI_DIR"
    "${JOB_USER[@]}" test -x "$OPENCI_DIR" || type=unreachable best_free=0
  fi
  if [[ ${OPENCI_VISIBILITY-} != public ]]; then
    [[ $type != unreachable ]] || die "the job's directory on this runner cannot be used, and a job that is not public is not moved to a disk"
  elif [[ $type == tmpfs || $type == ramfs || $type == unreachable ]]; then
    for dir in "$@"; do
      [[ -d $dir && -w $dir ]] && "${JOB_USER[@]}" test -x "$dir" || continue
      # The runtimes and the job's own programs start from here, so a disk mounted noexec is no use.
      [[ ,$(findmnt -nro OPTIONS -T "$dir" 2>/dev/null), != *,noexec,* ]] || continue
      read -r type free < <(df -PTm "$dir" | awk 'NR == 2 { print $2, $5 }') || continue
      if [[ $type != tmpfs && $type != ramfs && $free =~ ^[0-9]+$ ]] && ((free > best_free)); then best=$dir best_free=$free; fi
    done
  fi
  if [[ -n $best ]]; then
    WORK=$(mktemp -d "$best/openci.XXXXXXXX")
    ln -s "$WORK" "$OPENCI_DIR/work"
  else
    mkdir -m 700 "$WORK"
  fi
  RUNTIMES=$WORK/runtimes
}

# Prints the start of what the job program wrote to stderr, on one line, for the runner log. The program's environment holds the proxy
# token and the source proxy's address. The token has a fixed alphabet and at most 256 characters, so it can be looked for; a password
# cannot, so no text is shown when that address may hold a login.
start_error() {
  local text
  if ! no_proxy_login; then echo "(withheld: the source proxy's address may hold a login)"; return; fi
  text=$(head -c 4000 "$1" | tr -c '[:print:]' ' ')
  if [[ -n ${OPENCI_PROXY_TOKEN-} && $text == *"$OPENCI_PROXY_TOKEN"* ]]; then text="(withheld: the message holds the proxy token)"; fi
  printf '%s\n' "${text:0:500}"
}

# The sandbox's memory limit: most of the runner's memory (85%), at least 3 GB and at most 64 GB. It never reaches the machine's
# own memory: a Docker container limit above it is never hit, the machine runs out first and the job that holds it cannot be
# cleaned up (#636). This much stays outside the sandbox for the runner, the container runtime and the rest of the machine.
sandbox_memory_mb() {
  local total_mb=$1 limit=$(( $1 * 85 / 100 ))
  ((limit < 3072)) && limit=3072
  ((limit > 65536)) && limit=65536
  ((limit > total_mb - 512)) && limit=$((total_mb - 512))
  ((limit < 256)) && limit=256
  echo "$limit"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi
uncover_proc

# The report marker must reach the workflow's stdout even when a signal trap runs while a
# foreground child's output redirection is in effect.
exec {REPORT_FD}>&1

# Any stray "::" in tool output stays inert for the rest of this step.
printf '::stop-commands::%s\n' "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
trap on_exit EXIT
trap 'on_signal 130 INT' INT
trap 'on_signal 143 TERM' TERM
trap 'on_signal 129 HUP' HUP
validate_inputs

for tool in curl tar sha256sum sha512sum base64 ldd timeout setsid env; do
  command -v "$tool" >/dev/null || die "required tool missing: $tool"
done
ensure_bwrap
if ! command -v bwrap >/dev/null && ! command -v docker >/dev/null; then
  die "no network-isolated sandbox available (need bwrap or docker)"
fi

job=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
# Commands may build whole projects, so the sandbox gets most of the runner: 85% of its memory (watchdog),
# all its CPUs, and writable space up to its free disk minus a 1 GB reserve (set below, 20 GB at most).
mem_total_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
[[ $mem_total_mb =~ ^[0-9]+$ ]] || die "could not read the runner's memory"
SANDBOX_MEM_MB=$(sandbox_memory_mb "$mem_total_mb")
SANDBOX_CPUS=$(nproc 2>/dev/null || echo 2)
((SANDBOX_CPUS > 64)) && SANDBOX_CPUS=64
SANDBOX_PIDS=2048
SANDBOX_TMP_MB=1024
SANDBOX_TMP_CAP_MB=20480
# The source streams from GitHub to disk, so memory no longer bounds it: the caps follow the job time and the runner's free disk.
SOURCE_ARCHIVE_MB=1024
SOURCE_FILE_MB=1024
SOURCE_ENTRIES=100000
SOURCE_DISK_RESERVE_MB=1024

choose_work_dir /data /home /var/lib /mnt
free_mb=$(df -Pm "$WORK" | awk 'NR == 2 { print $4 }')
[[ $free_mb =~ ^[0-9]+$ ]] || die "could not read free disk space"
SOURCE_UNPACKED_MB=$((free_mb - SOURCE_DISK_RESERVE_MB))
((SOURCE_UNPACKED_MB > 4096)) && SOURCE_UNPACKED_MB=4096
if ((SOURCE_UNPACKED_MB < 256)) && [[ ${OPENCI_VISIBILITY-} != public ]]; then
  die "not enough free space in the job's directory on this runner (${free_mb} MB), and a job that is not public is not moved to a disk"
fi
((SOURCE_UNPACKED_MB >= 256)) || die "repository is too large for OpenCI: the runner has only ${free_mb} MB of free disk"
SANDBOX_TMP_MB=$((free_mb - SOURCE_DISK_RESERVE_MB))
((SANDBOX_TMP_MB > SANDBOX_TMP_CAP_MB)) && SANDBOX_TMP_MB=$SANDBOX_TMP_CAP_MB
((SANDBOX_TMP_MB >= 1024)) || SANDBOX_TMP_MB=1024
provision_status=0
run_child bash "$OPENCI_DIR/provision.sh" "$RUNTIMES" >"$WORK/provision.log" 2>&1 || provision_status=$?
if ((provision_status != 0)); then
  if no_proxy_login; then
    echo "openci: provisioning failed (exit $provision_status)"
    # The report marker below needs a line of its own, also when the log ends without a newline.
    printf '%s\n' "$(tail -n 5 "$WORK/provision.log")"
  else
    echo "openci: provisioning failed (exit $provision_status): (withheld: the source proxy's address may hold a login)"
  fi
  die "could not provision the pinned runtimes"
fi
source "$OPENCI_DIR/sandbox.sh"
select_sandbox "openci-empty:$job" "openci.job=$job" || die "no network-isolated sandbox could be started; refusing to run"
# Runner-side facts for diagnosing nested sandboxes (job log only, not the customer report).
echo "openci: disk_free_mb=$free_mb disk_type=$(df -PT "$WORK" | awk 'NR == 2 { print $2 }') mem_mb=$mem_total_mb cpus=$SANDBOX_CPUS"
probe_nested
if [[ $SANDBOX_NESTED == ok ]]; then echo "openci: nested_sandbox=ok job_layers=2"; else echo "openci: nested_sandbox=blocked job_layers=1 reason=$SANDBOX_NESTED_REASON"; fi
echo "openci: sandbox=${SANDBOX_KIND-} host_userns=$(unshare -U true 2>/dev/null && echo ok || echo blocked) uid=$(id -u)"

remaining=$((BUDGET_SEC - SECONDS))
test_timeout=$((remaining - TEARDOWN_SEC))
((test_timeout > OPENCI_TIMEOUT_SEC)) && test_timeout=$OPENCI_TIMEOUT_SEC
((test_timeout >= 1)) || die "not enough time left in the job"

mkdir -m 700 "$WORK/jobs" "$WORK/home"
batch=$OPENCI_DIR/batch.js
if ((${#JOB_USER[@]})); then
  # Bun lists the folder of the script it starts, and the job's user may not list WORK: give the program a root-owned folder of its own.
  mkdir -m 755 "$WORK/program"
  cp "$batch" "$WORK/program/batch.js"
  batch=$WORK/program/batch.js
  chmod 644 "$batch"
  chown -h "$JOB_UID:$JOB_UID" "$WORK/jobs" "$WORK/home"
  # Only root may raise the hard limit; the runner sets 65536 for the job.
  [[ $(ulimit -Hn) == unlimited ]] || (($(ulimit -Hn) >= 65536)) || ulimit -Hn 65536 || true
fi
result=$WORK/result.json
batch_status=0
# An egress-only host reaches GitHub only through its HTTPS proxy, so the runner needs it to download the source. The address
# may hold a password: the sandbox starts the job with an environment of its own, so the job never sees it.
source_proxy=()
if [[ -n ${HTTPS_PROXY:-${https_proxy-}} ]]; then source_proxy=("HTTPS_PROXY=${HTTPS_PROXY:-$https_proxy}"); fi
run_child timeout --kill-after=5 "$((remaining - 5))" "${JOB_USER[@]}" env -i "${source_proxy[@]}" \
  PATH=/usr/bin:/bin HOME="$WORK/home" \
  OPENCI_BWRAP="$SANDBOX_BIN" OPENCI_PRLIMIT="$SANDBOX_PRLIMIT" OPENCI_WORK_DIR="$WORK/jobs" \
  OPENCI_GOROOT="$RUNTIMES/go" OPENCI_NODE_ROOT="$RUNTIMES/node" OPENCI_PYTHON_ROOT="$RUNTIMES/python" \
  OPENCI_ROOTFS="$RUNTIMES/debian" OPENCI_COMMAND_B64="${OPENCI_COMMAND_B64-}" OPENCI_JOB_B64="${OPENCI_JOB_B64-}" \
  OPENCI_PROXY_URL="$OPENCI_PROXY_URL" OPENCI_PROXY_TOKEN="${OPENCI_PROXY_TOKEN-}" OPENCI_NETWORK="$OPENCI_NETWORK" \
  OPENCI_NESTED_SANDBOX="$SANDBOX_NESTED" \
  OPENCI_MEM_MB="$SANDBOX_MEM_MB" OPENCI_CPUS="$SANDBOX_CPUS" OPENCI_TMP_MB="$SANDBOX_TMP_MB" \
  OPENCI_MAX_PROCS="$SANDBOX_PIDS" OPENCI_MAX_TIMEOUT_SEC=10800 OPENCI_MAX_LOG_KB=16 \
  OPENCI_MAX_ARCHIVE_MB="$SOURCE_ARCHIVE_MB" OPENCI_MAX_UNPACKED_MB="$SOURCE_UNPACKED_MB" \
  OPENCI_MAX_FILE_MB="$SOURCE_FILE_MB" OPENCI_MAX_ENTRIES="$SOURCE_ENTRIES" \
  OPENCI_JOB_BUDGET_SEC="$test_timeout" \
  "$RUNTIMES/bun/bin/bun" "$batch" "$OPENCI_REPO" "$OPENCI_SHA" "$test_timeout" \
  >"$result" 2>"$WORK/batch.err" </dev/null || batch_status=$?
if [[ ! -s $result ]]; then echo "openci: the job program gave no result (exit $batch_status): $(start_error "$WORK/batch.err")"; fi

# The result goes out before anything is cleaned up: removing a Docker image that is slow or cannot be removed right now must
# not hold back the report (#636). From here on signals are ignored, also in report.mjs and in the cleanup that follows: a
# signal before the report is out would otherwise replace the real one.
trap '' INT TERM HUP
# This shell takes the line and prints it: Bun drops what a full pipe does not take at once and still exits 0. Not through a file: the
# disk may be full. Killed or unable to start, report.mjs leaves no line or half of one, which has no newline. Then this shell reports.
report=$("$RUNTIMES/bun/bin/bun" "$OPENCI_DIR/report.mjs" "$result"; echo ".$?")
report_status=${report##*.}
report=${report%.*}
if [[ ! $report =~ ^OPENCI_REPORT:[A-Za-z0-9+/]+=*$'\n'$ ]]; then
  echo "openci: the report program gave no report (exit $report_status)"
  die "the runner could not write its report"
fi
printf '%s' "$report"
REPORTED=1
cleanup_sandbox
exit "$report_status"
