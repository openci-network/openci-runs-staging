#!/usr/bin/env bash
# Sourced by run.sh. Picks the network-isolated sandbox backend and proves it works.
#   1. bubblewrap, if it can create every namespace the runner asks for;
#   2. otherwise Docker with --network none, through docker-shim.sh;
#   3. otherwise fail. There is no third, unprotected path.
# Sets SANDBOX_KIND, SANDBOX_BIN (the program the runner starts as if it were bwrap) and
# SANDBOX_PRLIMIT. Docker enforces its limits itself (--pids-limit, --memory, --ulimit), and an
# RLIMIT_NPROC on the Docker client would count every process of the host user, so there the
# runner's prlimit call is pointed at /usr/bin/true. The Docker fallback's per-job base image is
# removed at job end by cleanup_sandbox (run.sh calls it before it starts report.mjs, and
# select_sandbox installs it as the EXIT trap when the sourcing shell has none).
# Commands that can take long go through run.sh's run_child, so a signal stops them at once. It must not be called inside $(...):
# the main shell would not know the child. Their output goes through a file in WORK instead.
declare -F run_child >/dev/null || run_child() { "$@"; }

PROBE_JS='const o=require("os"),n=require("net"),f=require("fs");const bad=Object.keys(o.networkInterfaces()).filter(k=>k!=="lo");let w=true;try{f.writeFileSync("/work/x","1")}catch{w=false}const s=n.connect({host:"1.1.1.1",port:53,timeout:3000});const end=r=>{console.log(bad.length||w||r?"PROBE_FAIL":"OPENCI_PROBE_OK");process.exit(0)};s.on("connect",()=>end(true));s.on("error",()=>end(false));s.on("timeout",()=>end(false))'

# Mirrors the options of runner/src/sandbox.ts buildBwrapArgs, running a check instead of the tests.
probe_sandbox() {
  local bin=$1
  shift
  run_child timeout 90 "$@" env -i "$bin" \
    --unshare-user --unshare-ipc --unshare-pid --unshare-net --unshare-uts --unshare-cgroup --disable-userns \
    --die-with-parent --new-session --hostname openci --clearenv \
    --setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv PATH /opt/node/bin \
    --setenv LD_LIBRARY_PATH /opt/node/lib:/opt/node/lib64 \
    --ro-bind "$RUNTIMES/node" /opt/node --ro-bind "$RUNTIMES/node/lib/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2 \
    --ro-bind "$WORK/probe-work" /work --size 1048576 --tmpfs /tmp --dir /tmp/home --proc /proc --dev /dev \
    --remount-ro / --chdir /work -- /opt/node/bin/node -e "$PROBE_JS" >"$WORK/probe.out" 2>/dev/null </dev/null || return 1
  [[ $(<"$WORK/probe.out") == OPENCI_PROBE_OK ]]
}

# Records whether a repository's own sandbox can start inside the job's: the outer options are command mode's (buildRootfsBwrapArgs in
# runner/src/sandbox.ts), the inner layer is NESTED_LAYER in runner/src/rootfs.ts. Sets SANDBOX_NESTED (ok or blocked) and, when it
# is blocked, SANDBOX_NESTED_REASON. Call it after select_sandbox.
probe_nested() {
  local out
  SANDBOX_NESTED=blocked SANDBOX_NESTED_REASON="the Docker sandbox does not allow it"
  [[ $SANDBOX_KIND == bwrap ]] || return 0
  if run_child env -C / timeout 30 "${JOB_USER[@]}" env -i "$SANDBOX_BIN" \
    --unshare-user --unshare-ipc --unshare-pid --unshare-net --unshare-uts --unshare-cgroup --uid 0 --gid 0 --cap-add CAP_SETFCAP \
    --die-with-parent --new-session --clearenv --setenv PATH /usr/sbin:/usr/bin:/sbin:/bin --ro-bind / / --proc /proc --dev /dev -- \
    /usr/bin/unshare --user --map-root-user --mount -- /usr/bin/setpriv --bounding-set -all,+setfcap,+sys_admin,+net_admin -- \
    "$SANDBOX_BIN" --ro-bind / / true >"$WORK/probe.out" 2>&1 </dev/null; then
    SANDBOX_NESTED=ok SANDBOX_NESTED_REASON=""
  else
    out=$(<"$WORK/probe.out")
    out=${out%%$'\n'*}
    SANDBOX_NESTED_REASON=${out:-the probe failed without a message}
  fi
}

# Sets DOCKER_ENDPOINT.
docker_endpoint() {
  DOCKER_ENDPOINT=${DOCKER_HOST:-}
  if [[ -z $DOCKER_ENDPOINT ]]; then
    run_child docker context inspect --format '{{.Endpoints.docker.Host}}' >"$WORK/docker.out" 2>/dev/null || return 1
    DOCKER_ENDPOINT=$(<"$WORK/docker.out")
  fi
  [[ $DOCKER_ENDPOINT =~ ^unix:///[A-Za-z0-9._/-]+$ ]]
}

write_docker_wrapper() {
  local docker=$1 host=$2 image=$3 label=$4 user=$5 wrapper=$WORK/bwrap-docker
  mkdir -p "$WORK/docker-home"
  {
    printf '#!/bin/bash\n'
    printf 'export OPENCI_DOCKER=%q OPENCI_DOCKER_HOST=%q OPENCI_DOCKER_USER=%q OPENCI_DOCKER_IMAGE=%q OPENCI_DOCKER_LABEL=%q\n' \
      "$docker" "$host" "$user" "$image" "$label"
    printf 'export OPENCI_DOCKER_HOME=%q OPENCI_MEM_MB=%q OPENCI_CPUS=%q OPENCI_PIDS=%q\n' \
      "$WORK/docker-home" "$SANDBOX_MEM_MB" "$SANDBOX_CPUS" "$SANDBOX_PIDS"
    printf 'exec /bin/bash %q "$@"\n' "$OPENCI_DIR/docker-shim.sh"
  } >"$wrapper"
  chmod 700 "$wrapper"
  printf '%s' "$wrapper"
}

# Removes the per-job base image imported by use_docker. Idempotent and best-effort, so the
# job report is still produced when the daemon is already gone or no longer answers.
cleanup_sandbox() {
  [[ -n ${SANDBOX_IMAGE:-} ]] || return 0
  DOCKER_HOST=$SANDBOX_DOCKER_HOST run_child timeout --kill-after=1 10 "$SANDBOX_DOCKER" rmi -f "$SANDBOX_IMAGE" >/dev/null 2>&1 || true
  SANDBOX_IMAGE=""
}

use_docker() {
  local docker host user image=$1 label=$2
  docker=$(command -v docker) && [[ $docker =~ ^/[A-Za-z0-9._/-]+$ ]] || return 1
  docker_endpoint || return 1
  host=$DOCKER_ENDPOINT
  DOCKER_HOST=$host run_child "$docker" version --format '{{.Server.Version}}' >/dev/null 2>&1 || return 1
  export DOCKER_HOST=$host
  tar -cf "$WORK/empty.tar" -T /dev/null || return 1
  # Known before the import starts: a signal during it can leave an image behind that cleanup_sandbox has to remove.
  SANDBOX_DOCKER=$docker SANDBOX_DOCKER_HOST=$host SANDBOX_IMAGE=$image
  # The inner shell opens the archive: bash gives a background child an empty stdin.
  if ! run_child bash -c 'exec "$1" import - "$2" <"$3"' _ "$docker" "$image" "$WORK/empty.tar" >/dev/null 2>&1; then
    cleanup_sandbox
    return 1
  fi
  user="$(id -u):$(id -g)"
  if run_child "$docker" info --format '{{.SecurityOptions}}' >"$WORK/docker.out" 2>/dev/null && [[ $(<"$WORK/docker.out") == *rootless* ]]; then user=0:0; fi
  SANDBOX_BIN=$(write_docker_wrapper "$docker" "$host" "$image" "$label" "$user")
  if ! probe_sandbox "$SANDBOX_BIN"; then
    cleanup_sandbox
    return 1
  fi
}

select_sandbox() {
  local image=$1 label=$2 bwrap root
  mkdir -p "$WORK/probe-work"
  # The job's user may read and run the runtimes, but root owns them: root runs bun again after the job. Only the Debian template is
  # that user's, because it holds files nobody else may read; it is copied before the job starts and never run by root.
  if ((${#JOB_USER[@]})); then
    chmod 711 "$WORK"
    chmod 755 "$WORK/probe-work"
    for root in "$RUNTIMES"/*; do
      if [[ $root == */debian ]]; then run_child chown -RhP "$JOB_UID:$JOB_UID" "$root"; elif [[ -d $root ]]; then run_child chmod -R a+rX "$root"; fi
    done
  fi
  if bwrap=$(command -v bwrap) && SANDBOX_PRLIMIT=$(command -v prlimit) && probe_sandbox "$bwrap" "${JOB_USER[@]}"; then
    SANDBOX_BIN=$bwrap
    SANDBOX_KIND=bwrap
    return 0
  fi
  # Docker isolates root itself, and its client needs the runner's own user.
  if ((${#JOB_USER[@]})); then run_child chown -RhP 0:0 "$WORK"; fi
  JOB_USER=()
  if [[ -x /usr/bin/true ]] && use_docker "$image" "$label"; then
    SANDBOX_KIND=docker
    SANDBOX_PRLIMIT=/usr/bin/true
    # A standalone shell that sources this file gets the cleanup on exit; run.sh owns its own EXIT
    # trap (on_exit) and calls cleanup_sandbox before it starts report.mjs.
    if [[ -z $(trap -p EXIT) ]]; then trap cleanup_sandbox EXIT; fi
  else
    return 1
  fi
}
