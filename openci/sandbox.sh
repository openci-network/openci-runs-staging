#!/usr/bin/env bash
# Sourced by run.sh. Picks the network-isolated sandbox backend and proves it works.
#   1. bubblewrap, if it can create every namespace the runner asks for;
#   2. otherwise Docker with --network none, through docker-shim.sh;
#   3. otherwise fail. There is no third, unprotected path.
# Sets SANDBOX_KIND, SANDBOX_BIN (the program the runner starts as if it were bwrap) and
# SANDBOX_PRLIMIT. Docker enforces its limits itself (--pids-limit, --memory, --ulimit), and an
# RLIMIT_NPROC on the Docker client would count every process of the host user, so there the
# runner's prlimit call is pointed at /usr/bin/true.

PROBE_JS='const o=require("os"),n=require("net"),f=require("fs");const bad=Object.keys(o.networkInterfaces()).filter(k=>k!=="lo");let w=true;try{f.writeFileSync("/work/x","1")}catch{w=false}const s=n.connect({host:"1.1.1.1",port:53,timeout:3000});const end=r=>{console.log(bad.length||w||r?"PROBE_FAIL":"OPENCI_PROBE_OK");process.exit(0)};s.on("connect",()=>end(true));s.on("error",()=>end(false));s.on("timeout",()=>end(false))'

# Mirrors the options of runner/src/sandbox.ts buildBwrapArgs, running a check instead of the tests.
probe_sandbox() {
  local bin=$1 out
  mkdir -p "$WORK/probe-work"
  out=$(timeout 90 env -i "$bin" \
    --unshare-user --unshare-ipc --unshare-pid --unshare-net --unshare-uts --unshare-cgroup --disable-userns \
    --die-with-parent --new-session --hostname openci --clearenv \
    --setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv PATH /opt/node/bin \
    --setenv LD_LIBRARY_PATH /opt/node/lib:/opt/node/lib64 \
    --ro-bind "$RUNTIMES/node" /opt/node --ro-bind "$RUNTIMES/node/lib/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2 \
    --ro-bind "$WORK/probe-work" /work --size 1048576 --tmpfs /tmp --dir /tmp/home --proc /proc --dev /dev \
    --remount-ro / --chdir /work -- /opt/node/bin/node -e "$PROBE_JS" 2>/dev/null </dev/null) || return 1
  [[ $out == OPENCI_PROBE_OK ]]
}

docker_endpoint() {
  local host=${DOCKER_HOST:-}
  [[ -n $host ]] || host=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || return 1
  [[ $host =~ ^unix:///[A-Za-z0-9._/-]+$ ]] || return 1
  printf '%s' "$host"
}

write_docker_wrapper() {
  local docker=$1 host=$2 user image=$3 label=$4 wrapper=$WORK/bwrap-docker
  if docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless; then user=0:0; else user="$(id -u):$(id -g)"; fi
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

use_docker() {
  local docker host image=$1 label=$2
  docker=$(command -v docker) && [[ $docker =~ ^/[A-Za-z0-9._/-]+$ ]] || return 1
  host=$(docker_endpoint) || return 1
  DOCKER_HOST=$host "$docker" version --format '{{.Server.Version}}' >/dev/null 2>&1 || return 1
  export DOCKER_HOST=$host
  tar -cf - -T /dev/null | "$docker" import - "$image" >/dev/null 2>&1 || return 1
  SANDBOX_BIN=$(write_docker_wrapper "$docker" "$host" "$image" "$label")
  probe_sandbox "$SANDBOX_BIN"
}

select_sandbox() {
  local image=$1 label=$2 bwrap
  if bwrap=$(command -v bwrap) && SANDBOX_PRLIMIT=$(command -v prlimit) && probe_sandbox "$bwrap"; then
    SANDBOX_BIN=$bwrap
    SANDBOX_KIND=bwrap
  elif [[ -x /usr/bin/true ]] && use_docker "$image" "$label"; then
    SANDBOX_KIND=docker
    SANDBOX_PRLIMIT=/usr/bin/true
  else
    return 1
  fi
}
