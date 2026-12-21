#!/usr/bin/env bash
# Entry point of the OpenCI workflow. Inputs arrive only as OPENCI_REPO, OPENCI_SHA, OPENCI_RUN_ID,
# OPENCI_TIMEOUT_SEC and the optional OPENCI_COMMAND_B64 and OPENCI_PROXY_TOKEN, and are validated against
# fixed patterns before anything uses them. The proxy address is a constant, never an input.
# Sourcing this file only defines functions (the tests use that); executing it runs the job.
# Exactly one OPENCI_REPORT marker is printed; the exit code is 0 only when the tests passed.
set -euo pipefail
export LC_ALL=C
umask 077

OPENCI_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WORK=$OPENCI_DIR/work
RUNTIMES=$WORK/runtimes
BUDGET_SEC=3570
TEARDOWN_SEC=15
REPORTED=0
OPENCI_PROXY_URL=tls://proxy.openci.network:8443
MAX_COMMAND_B64_CHARS=8192

report_fixed() {
  printf 'OPENCI_REPORT:%s\n' "$(printf '{"status":"%s","log":"%s"}' "$1" "$2" | base64 -w0)"
  REPORTED=1
}
die() {
  report_fixed error "$1"
  exit 1
}
on_exit() {
  if ((REPORTED == 0)); then report_fixed error "the OpenCI script stopped unexpectedly"; fi
}

validate_inputs() {
  [[ ${OPENCI_REPO-} =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ && ${OPENCI_REPO#*/} != . && ${OPENCI_REPO#*/} != .. ]] || die "invalid repo input"
  [[ ${OPENCI_SHA-} =~ ^[0-9a-f]{40}$ ]] || die "invalid sha input"
  [[ ${OPENCI_RUN_ID-} =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || die "invalid run_id input"
  [[ ${OPENCI_TIMEOUT_SEC-} =~ ^[1-9][0-9]{0,3}$ ]] && ((OPENCI_TIMEOUT_SEC <= 3600)) || die "invalid timeout_sec input"
  [[ ${GITHUB_RUN_ID-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT-} =~ ^[0-9]+$ ]] || die "missing GitHub run context"
  # The command is decoded and checked again by the runner (UTF-8, at most 4096 bytes); here only its transport is vetted.
  local command_b64=${OPENCI_COMMAND_B64-}
  [[ $command_b64 =~ ^[A-Za-z0-9+/]*={0,2}$ ]] && ((${#command_b64} <= MAX_COMMAND_B64_CHARS)) || die "invalid command_b64 input"
  [[ ${OPENCI_PROXY_TOKEN-} =~ ^[A-Za-z0-9._-]{0,256}$ ]] || die "invalid proxy_token input"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi

# Any stray "::" in tool output stays inert for the rest of this step.
printf '::stop-commands::%s\n' "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
trap on_exit EXIT
validate_inputs

for tool in curl tar sha256sum sha512sum base64 ldd timeout; do
  command -v "$tool" >/dev/null || die "required tool missing: $tool"
done
if ! command -v bwrap >/dev/null && ! command -v docker >/dev/null; then
  die "no network-isolated sandbox available (need bwrap or docker)"
fi

job=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
# Commands may build whole projects, so the sandbox gets most of the runner: 85% of its memory (RSS watchdog),
# all its CPUs, and writable space up to its free disk minus a 1 GB reserve (set below, 20 GB at most).
mem_total_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
[[ $mem_total_mb =~ ^[0-9]+$ ]] || die "could not read the runner's memory"
SANDBOX_MEM_MB=$((mem_total_mb * 85 / 100))
((SANDBOX_MEM_MB < 3072)) && SANDBOX_MEM_MB=3072
((SANDBOX_MEM_MB > 65536)) && SANDBOX_MEM_MB=65536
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

mkdir -p -m 700 "$WORK"
free_mb=$(df -Pm "$WORK" | awk 'NR == 2 { print $4 }')
[[ $free_mb =~ ^[0-9]+$ ]] || die "could not read free disk space"
SOURCE_UNPACKED_MB=$((free_mb - SOURCE_DISK_RESERVE_MB))
((SOURCE_UNPACKED_MB > 4096)) && SOURCE_UNPACKED_MB=4096
((SOURCE_UNPACKED_MB >= 256)) || die "repository is too large for OpenCI: the runner has only ${free_mb} MB of free disk"
SANDBOX_TMP_MB=$((free_mb - SOURCE_DISK_RESERVE_MB))
((SANDBOX_TMP_MB > SANDBOX_TMP_CAP_MB)) && SANDBOX_TMP_MB=$SANDBOX_TMP_CAP_MB
((SANDBOX_TMP_MB >= 1024)) || SANDBOX_TMP_MB=1024
if ! bash "$OPENCI_DIR/provision.sh" "$RUNTIMES" >"$WORK/provision.log" 2>&1; then
  tail -n 5 "$WORK/provision.log"
  die "could not provision the pinned runtimes"
fi
source "$OPENCI_DIR/sandbox.sh"
select_sandbox "openci-empty:$job" "openci.job=$job" || die "no network-isolated sandbox could be started; refusing to run"

remaining=$((BUDGET_SEC - SECONDS))
test_timeout=$((remaining - TEARDOWN_SEC))
((test_timeout > OPENCI_TIMEOUT_SEC)) && test_timeout=$OPENCI_TIMEOUT_SEC
((test_timeout >= 1)) || die "not enough time left in the job"

mkdir -m 700 "$WORK/jobs" "$WORK/home"
result=$WORK/result.json
timeout --kill-after=5 "$((remaining - 5))" env -i \
  PATH=/usr/bin:/bin HOME="$WORK/home" \
  OPENCI_BWRAP="$SANDBOX_BIN" OPENCI_PRLIMIT="$SANDBOX_PRLIMIT" OPENCI_WORK_DIR="$WORK/jobs" \
  OPENCI_GOROOT="$RUNTIMES/go" OPENCI_NODE_ROOT="$RUNTIMES/node" OPENCI_PYTHON_ROOT="$RUNTIMES/python" \
  OPENCI_ROOTFS="$RUNTIMES/debian" OPENCI_COMMAND_B64="${OPENCI_COMMAND_B64-}" \
  OPENCI_PROXY_URL="$OPENCI_PROXY_URL" OPENCI_PROXY_TOKEN="${OPENCI_PROXY_TOKEN-}" \
  OPENCI_MEM_MB="$SANDBOX_MEM_MB" OPENCI_CPUS="$SANDBOX_CPUS" OPENCI_TMP_MB="$SANDBOX_TMP_MB" \
  OPENCI_MAX_PROCS="$SANDBOX_PIDS" OPENCI_MAX_TIMEOUT_SEC=3600 OPENCI_MAX_LOG_KB=16 \
  OPENCI_MAX_ARCHIVE_MB="$SOURCE_ARCHIVE_MB" OPENCI_MAX_UNPACKED_MB="$SOURCE_UNPACKED_MB" \
  OPENCI_MAX_FILE_MB="$SOURCE_FILE_MB" OPENCI_MAX_ENTRIES="$SOURCE_ENTRIES" \
  OPENCI_JOB_BUDGET_SEC="$test_timeout" \
  "$RUNTIMES/bun/bin/bun" "$OPENCI_DIR/batch.js" "$OPENCI_REPO" "$OPENCI_SHA" "$test_timeout" \
  >"$result" 2>/dev/null </dev/null || true

REPORTED=1
exec "$RUNTIMES/bun/bin/bun" "$OPENCI_DIR/report.mjs" "$result"
