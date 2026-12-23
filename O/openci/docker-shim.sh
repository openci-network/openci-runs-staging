#!/usr/bin/env bash
# bubblewrap-compatible adapter that runs the sandboxed command in a Docker container instead.
# The runner invokes it exactly like bwrap (with an empty environment), so every setting comes
# from the wrapper written by sandbox.sh. Only the bwrap options the runner emits are accepted;
# anything else is refused, so the runner can never run unprotected.
set -u
export LC_ALL=C PATH=/usr/local/bin:/usr/bin:/bin
set -o pipefail

die() { printf 'openci-docker-shim: %s\n' "$1" >&2; exit 1; }

for v in OPENCI_DOCKER OPENCI_DOCKER_IMAGE OPENCI_DOCKER_LABEL OPENCI_DOCKER_USER OPENCI_MEM_MB OPENCI_CPUS OPENCI_PIDS; do
  [[ -n ${!v:-} ]] || die "missing configuration $v"
done

status_fd="" block_fd="" tmp_size="" tmpfs="" workdir="" root_bind=""
read_only_args=(--read-only)
env_args=() mount_args=() command=() dir_paths=() dir_args=()
safe_path='^/[A-Za-z0-9._/@+-]+$'
while (($#)); do
  case $1 in
    --json-status-fd) status_fd=$2; shift 2 ;;
    --block-fd) block_fd=$2; shift 2 ;;
    --unshare-user | --unshare-ipc | --unshare-pid | --unshare-net | --unshare-uts | --unshare-cgroup | --disable-userns | --die-with-parent | --new-session | --clearenv) shift ;;
    --hostname | --proc | --dev | --remount-ro) shift 2 ;;
    # Command mode asks for uid/gid 0; the container user stays whatever the wrapper configured, so files the job writes remain removable by the runner.
    --uid | --gid) [[ $2 == 0 ]] || die "unsupported $1 value"; shift 2 ;;
    # Only bubblewrap's nested user namespaces need it; the container keeps no capability at all.
    --cap-add) [[ $2 == CAP_SETFCAP ]] || die "unsupported $1 value"; shift 2 ;;
    --bind)
      [[ $2 =~ $safe_path && ($3 == / || $3 =~ $safe_path) ]] || die "unsupported bind path"
      if [[ $3 == / ]]; then
        [[ -z $root_bind ]] || die "duplicate root bind"
        root_bind=$2
        read_only_args=()
      else
        mount_args+=(--mount "type=bind,src=$2,dst=$3")
      fi
      shift 3 ;;
    --setenv) env_args+=(--env "$2=$3"); shift 3 ;;
    --ro-bind)
      [[ $2 =~ $safe_path && $3 =~ $safe_path ]] || die "unsupported bind path"
      mount_args+=(--mount "type=bind,src=$2,dst=$3,readonly"); shift 3 ;;
    --size) tmp_size=$2; shift 2 ;;
    --tmpfs) [[ $2 == /tmp ]] || die "unsupported tmpfs target"; tmpfs=1; shift 2 ;;
    # Each requested directory becomes its own /tmp-style writable tmpfs: the container /tmp starts empty.
    --dir) [[ ${2:-} =~ $safe_path ]] || die "unsupported dir path"; dir_paths+=("$2"); shift 2 ;;
    --chdir) workdir=$2; shift 2 ;;
    --) shift; command=("$@"); break ;;
    *) die "unsupported option $1" ;;
  esac
done
((${#command[@]})) || die "no command"
[[ $status_fd == 3 || -z $status_fd ]] || die "unsupported status descriptor"
[[ $block_fd == 0 || -z $block_fd ]] || die "unsupported block descriptor"
[[ $workdir =~ $safe_path ]] || die "missing workdir"
# Without a /tmp tmpfs (command mode) /tmp is a directory of the writable root, on disk like the rest of the job.
tmp_args=()
if [[ -n $tmpfs ]]; then
  [[ $tmp_size =~ ^[0-9]+$ ]] || die "missing tmpfs size"
  tmp_args=(--ulimit "fsize=$tmp_size:$tmp_size" --tmpfs "/tmp:rw,nosuid,nodev,exec,mode=1777,size=$tmp_size")
elif [[ -z $root_bind ]] || ((${#dir_paths[@]})); then
  die "missing tmpfs"
fi
# /tmp is already mounted below; skip it and deduplicate so docker never sees two mounts on one target.
dir_seen=" "
for dir_path in "${dir_paths[@]}"; do
  if [[ $dir_path == /tmp || $dir_seen == *" $dir_path "* ]]; then continue; fi
  dir_seen+="$dir_path "
  dir_args+=(--tmpfs "$dir_path:rw,nosuid,nodev,exec,mode=1777,size=$tmp_size")
done

if [[ -n ${OPENCI_DOCKER_HOST:-} ]]; then export DOCKER_HOST=$OPENCI_DOCKER_HOST; fi
export HOME=${OPENCI_DOCKER_HOME:-/tmp}

name="openci-$$-$RANDOM$RANDOM"
image=$OPENCI_DOCKER_IMAGE
nofile=1024
if [[ -n $root_bind ]]; then
  # The writable root of command mode becomes an image: a container root cannot be a bind mount.
  image="openci-root:$name"
  nofile=65536
fi

# Every cleanup path (guardian, import supervisor, run supervisor) removes the container and, in
# command mode, its root image.
cleanup() {
  "$OPENCI_DOCKER" kill "$name" >/dev/null 2>&1
  "$OPENCI_DOCKER" rm -f "$name" >/dev/null 2>&1
  if [[ -n $root_bind ]]; then "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
}

# The cleanup guardian must already exist when the child pid is published: the runner SIGKILLs the
# shim together with every descendant of it (proc.pid, descendants(proc.pid) and child-pid), so a
# child subshell watchdog would be killed with the shim (issue #413). The guardian is started in
# its own session through a short-lived intermediate subshell (double fork): the blocking subshell
# returns only after the guardian has been reparented, so the runner's kill of the shim tree never
# lists or reaches it. The EXIT trap writes a done file when the shim ends deliberately (after it
# removed its own container); the guardian exits at once then. After an abnormal death it removes
# only this job's container and command-mode image, retrying until they have stayed gone for 2s so
# a container an in-flight docker run creates after the kill is removed too, and ends by itself
# within 10s.
command -v setsid >/dev/null 2>&1 || die "missing setsid"
done_file="$HOME/.openci-shim-done-$name"
guardian='
shim_pid=$1; name=$2; image=$3; root_bind=$4; done_file=$5
# A job may run for hours (OPENCI_JOB_BUDGET_SEC is capped at 10800s); the guardian gives up after 4h
# so a reused shim pid can never keep it alive forever.
wait_deadline=$((SECONDS + 14400))
cleanup() {
  "$OPENCI_DOCKER" kill "$name" >/dev/null 2>&1
  "$OPENCI_DOCKER" rm -f "$name" >/dev/null 2>&1
  if [[ -n $root_bind ]]; then "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
}
container_gone() {
  local state
  state=$("$OPENCI_DOCKER" inspect --format "{{.State.Status}}" "$name" 2>/dev/null) || return 0
  [[ -z $state ]]
}
while kill -0 "$shim_pid" 2>/dev/null; do
  (( SECONDS >= wait_deadline )) && break
  sleep 0.05
done
if [[ -e $done_file ]]; then rm -f "$done_file"; exit 0; fi
quiet=0
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
  if container_gone; then
    if [[ -n $root_bind ]]; then "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
    quiet=$((quiet + 1))
    (( quiet >= 40 )) && break
  else
    cleanup
    quiet=0
  fi
  sleep 0.05
done
rm -f "$done_file"
exit 0
'
( setsid /bin/bash -c "$guardian" openci-shim-guardian "$$" "$name" "$image" "$root_bind" "$done_file" </dev/null >/dev/null 2>&1 3>&- & )
# Only a shim that removed its own container (and command-mode image) writes the done file; any other
# exit (a signal, a setup failure, a failed final rm/rmi) leaves the guardian to remove whatever this
# job's name may still refer to.
cleaned=""
trap 'if [[ -n $cleaned ]]; then : >"$done_file" 2>/dev/null; fi' EXIT

if [[ -n $status_fd ]]; then printf '{"child-pid": %d}\n' "$$" >&3; fi
if [[ -n $block_fd ]]; then
  IFS= read -r -n 1 token || exit 1
  [[ $token == g ]] || exit 1
fi

if [[ -n $root_bind ]]; then
  # The import runs under a supervisor that owns the import child pid in its own memory: the shim can
  # be SIGKILLed at any moment (even right after the fork), and the surviving supervisor still stops
  # the import and removes any image it committed.
  (
    if ! kill -0 "$$" 2>/dev/null; then
      cleanup
      exit 1
    fi
    tar --owner="${OPENCI_DOCKER_USER%%:*}" --group="${OPENCI_DOCKER_USER##*:}" --numeric-owner -C "$root_bind" -cf - . \
      | "$OPENCI_DOCKER" import - "$image" >/dev/null &
    import_pid=$!
    while kill -0 "$import_pid" 2>/dev/null; do
      if ! kill -0 "$$" 2>/dev/null; then
        kill -TERM "$import_pid" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$import_pid" 2>/dev/null || break; sleep 0.05; done
        kill -KILL "$import_pid" 2>/dev/null
        cleanup
        exit 1
      fi
      sleep 0.05
    done
    wait "$import_pid"
  ) &
  import_supervisor=$!
  wait "$import_supervisor" || die "rootfs import failed"
fi

# No --rm: the container is kept until its exit code has been classified below, and removed here.
# The run client also runs under a supervisor that owns its pid: if the shim is SIGKILLed while
# `docker run` is still creating the container, a single watchdog pass can miss the container the
# surviving client creates afterwards. The supervisor keeps cleaning up until the client is gone and
# inspect confirms no container remains.
(
  container_gone() {
    local state
    state=$("$OPENCI_DOCKER" inspect --format '{{.State.Status}}' "$name" 2>/dev/null) || return 0
    [[ -z $state ]]
  }
  cleanup_orphan() {
    # Keep cleaning while the run client is alive; stop it after 10s so the supervisor cannot hang.
    local deadline=$((SECONDS + 10))
    while kill -0 "$run_pid" 2>/dev/null; do
      cleanup
      if ((SECONDS >= deadline)); then
        kill -TERM "$run_pid" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$run_pid" 2>/dev/null || break; sleep 0.05; done
        kill -KILL "$run_pid" 2>/dev/null
        break
      fi
      sleep 0.05
    done
    wait "$run_pid" 2>/dev/null
    # The client is gone, but the daemon may still finish a create it accepted; settle for up to 2s,
    # removing until a cleanup pass finds no container.
    for ((_ = 0; _ < 40; _++)); do
      cleanup
      container_gone && return 0
      sleep 0.05
    done
  }
  if ! kill -0 "$$" 2>/dev/null; then
    cleanup
    exit 1
  fi
  "$OPENCI_DOCKER" run --pull never --name "$name" --label "$OPENCI_DOCKER_LABEL" \
    --network none "${read_only_args[@]}" --cap-drop ALL --security-opt no-new-privileges \
    --user "$OPENCI_DOCKER_USER" --hostname openci --log-driver none \
    --memory "${OPENCI_MEM_MB}m" --memory-swap "${OPENCI_MEM_MB}m" --cpus "$OPENCI_CPUS" --pids-limit "$OPENCI_PIDS" \
    --ulimit "nofile=$nofile:$nofile" --ulimit core=0 \
    "${tmp_args[@]}" \
    "${dir_args[@]}" \
    "${mount_args[@]}" "${env_args[@]}" --workdir "$workdir" \
    "$image" "${command[@]}" </dev/null &
  run_pid=$!
  while kill -0 "$run_pid" 2>/dev/null; do
    if ! kill -0 "$$" 2>/dev/null; then
      cleanup_orphan
      exit 1
    fi
    sleep 0.05
  done
  wait "$run_pid"
  code=$?
  if ! kill -0 "$$" 2>/dev/null; then
    cleanup_orphan
    exit 1
  fi
  exit "$code"
) &
run_supervisor=$!
wait "$run_supervisor"
code=$?
# A Docker failure (daemon unreachable, missing image, a container that never started) can exit any
# code, including 1, not only 125-127; so every completed docker run is classified by inspecting the
# container it kept. Docker keeps the container's state: one that ran is "exited", one that never
# started is still "created"/"dead", and when docker cannot see the container at all inspect itself
# fails. Only an exited container carries the user command's own result; inspect failure or any
# other non-empty state stays a setup failure. A docker that answers inspect with no state at all
# gives nothing that contradicts the exit code, so that code is reported (issue #105).
setup_failed=""
state=$("$OPENCI_DOCKER" inspect --format '{{.State.Status}}' "$name" 2>/dev/null)
inspected=$?
if ((inspected != 0)) || [[ -n $state && $state != exited ]]; then setup_failed=1; fi
# The run supervisor is gone, so no container can appear afterwards: once the final rm/rmi really
# succeeded the guardian may stop at once. A failed removal leaves the done file unwritten, so the
# guardian keeps retrying the cleanup instead of exiting immediately (issue #413 review).
cleaned=""
if "$OPENCI_DOCKER" rm -f "$name" >/dev/null 2>&1; then
  cleaned=1
  if [[ -n $root_bind ]] && ! "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; then cleaned=""; fi
fi
if [[ -n $setup_failed ]]; then exit 1; fi
if [[ -n $status_fd ]]; then printf '{"exit-code": %d}\n' "$code" >&3; fi
exit 0
