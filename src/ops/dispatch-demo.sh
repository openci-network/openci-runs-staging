#!/usr/bin/env bash
# Run on the operator's machine, never on the CI host. Arguments are trusted
# local configuration: mesh peer, worker directory, isolated mesh CLI prefix.
set -euo pipefail
peer=${1:?missing peer}
dir=${2:?missing worker directory}
shift 2
[[ $peer =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ && $dir =~ ^/tmp/open-ci-worker-[0-9]+$ && $# -gt 0 ]] || exit 64

# A disconnected worker must not be started or contacted. The status command
# reads the local mesh table, not a remote health check.
connected() {
    "$@" doriface-host mesh status --json |
        jq -er --arg peer "$peer" 'any(.members[]; .localName == $peer and .line == "connected")' >/dev/null
}
connected "$@" || { echo '메시 미연결: 실행 요청 없이 종료'; exit 69; }
pending=$(timeout 15 ssh -n -o BatchMode=yes -o ConnectTimeout=8 usa \
    "runuser -u openci -- sqlite3 -readonly /var/lib/openci/state.sqlite \"SELECT EXISTS(SELECT 1 FROM runs WHERE status='queued' AND repo='openci-network/demo-ci');\"") || pending=""
case "$pending" in
    0) exit 0 ;;
    1) ;;
    *) echo '큐 상태 확인 실패' >&2; exit 65 ;;
esac
connected "$@" || { echo '전달 전 연결 종료'; exit 69; }

# The worker self-tests before claiming. No job content crosses this channel.
"$@" hc exec --timeout 600 --on "$peer" -- bash -ec '
    cd "$1"
    export OPENCI_API_BASE=https://openci.network OPERATOR_ALLOWLIST=openci-network/demo-ci
    export OPENCI_TOKEN_FILE="$PWD/worker-token" OPENCI_GOROOT="$PWD/go" OPENCI_WORK_DIR="$PWD/work"
    export OPENCI_MAX_TIMEOUT_SEC=480
    exec bun src/main.ts
' openci "$dir"
