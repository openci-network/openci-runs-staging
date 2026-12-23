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
# command mode, its root image. Each docker command is bounded so a daemon that does not answer
# cannot hold a cleanup forever (#577 F2).
cleanup() {
  timeout --kill-after=1 5 "$OPENCI_DOCKER" kill "$name" >/dev/null 2>&1
  timeout --kill-after=1 5 "$OPENCI_DOCKER" rm -f "$name" >/dev/null 2>&1
  if [[ -n $root_bind ]]; then timeout --kill-after=1 5 "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
}

# The cleanup guardian must already exist when the child pid is published: the runner SIGKILLs the
# shim together with every descendant of it (proc.pid, descendants(proc.pid) and child-pid), so a
# child subshell watchdog would be killed with the shim (issue #413). The guardian is started in
# its own session through a short-lived intermediate subshell (double fork): the blocking subshell
# returns only after the guardian has been reparented, so the runner's kill of the shim tree never
# lists or reaches it. The guardian removes this job's container and command-mode image after the shim
# ends and keeps retrying: with a bounded timeout on every docker command, a shorter interval for the
# first minute and longer ones afterwards, up to 15 minutes; a container still left is written to the
# log. While the container and image stay gone for 2s it stops, so a container an in-flight docker
# run creates after a kill is removed too. A shim that ends normally writes its result first and
# leaves the cleanup to the guardian (#577 F1/F2).
command -v setsid >/dev/null 2>&1 || die "missing setsid"
guardian='
# Close descriptors inherited from the runner (its report pipe among them) so a long cleanup never keeps them open.
for ((n = 3; n < 256; n++)); do eval "exec $n>&-" 2>/dev/null; done
shim_pid=$1; name=$2; image=$3; root_bind=$4
# A job may run for hours (OPENCI_JOB_BUDGET_SEC is capped at 10800s); the guardian gives up waiting for the shim after 4h
# so a reused shim pid can never keep it alive forever.
wait_deadline=$((SECONDS + 14400))
cleanup() {
  timeout --kill-after=1 5 "$OPENCI_DOCKER" kill "$name" >/dev/null 2>&1
  timeout --kill-after=1 5 "$OPENCI_DOCKER" rm -f "$name" >/dev/null 2>&1
  if [[ -n $root_bind ]]; then timeout --kill-after=1 5 "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
}
# Gone only when docker says there is no such container. A docker that cannot answer (no memory left to start it, a daemon
# that does not answer or times out) is not gone, and the cleanup keeps trying (#636, #577 F2/F7).
container_gone() {
  local answer rc
  answer=$(timeout --kill-after=1 5 "$OPENCI_DOCKER" inspect --format "{{.State.Status}}" "$name" 2>&1); rc=$?
  (( rc == 0 )) && [[ -z $answer ]] && return 0
  [[ $answer == *"No such object"* || $answer == *"No such container"* ]]
}
while kill -0 "$shim_pid" 2>/dev/null; do
  (( SECONDS >= wait_deadline )) && break
  sleep 0.05
done
# Let the runner read the job result and the kernel OOM count when the job exits, before cleanup (#577 F1).
sleep 0.1
gone_since=""
start=$SECONDS
deadline=$((start + 900))
while (( SECONDS < deadline )); do
  if container_gone; then
    if [[ -n $root_bind ]]; then timeout --kill-after=1 5 "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
    [[ -n $gone_since ]] || gone_since=$SECONDS
    (( SECONDS - gone_since >= 2 )) && exit 0
  else
    cleanup
    gone_since=""
  fi
  elapsed=$((SECONDS - start))
  if (( elapsed < 60 )); then sleep 0.05
  elif (( elapsed < 120 )); then sleep 0.5
  elif (( elapsed < 300 )); then sleep 2
  else sleep 5; fi
done
if ! container_gone; then
  msg="openci-docker-shim: could not remove container $name after 15 minutes"
  if command -v logger >/dev/null 2>&1; then logger -t openci-docker-shim -- "$msg" 2>/dev/null || true; fi
  printf "%s\\n" "$msg" >>"${OPENCI_DOCKER_HOME:-$HOME}/docker-shim.log" 2>/dev/null || true
fi
exit 0
'
( setsid /bin/bash -c "$guardian" openci-shim-guardian "$$" "$name" "$image" "$root_bind" </dev/null >/dev/null 2>&1 3>&- & )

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

# No --rm: the container is kept until its exit code has been classified below, and the guardian
# removes it after the shim ends. The run client also runs under a supervisor that owns its pid: if
# the shim is SIGKILLed while `docker run` is still creating the container, a single watchdog pass
# can miss the container the surviving client creates afterwards. The supervisor keeps cleaning up
# until the client is gone and inspect confirms no container remains.
(
  container_gone() {
    local answer rc
    answer=$(timeout --kill-after=1 5 "$OPENCI_DOCKER" inspect --format '{{.State.Status}}' "$name" 2>&1); rc=$?
    (( rc == 0 )) && [[ -z $answer ]] && return 0
    [[ $answer == *"No such object"* || $answer == *"No such container"* ]]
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
    # The client is gone, but the daemon may still finish a create it accepted; settle for up to
    # 10s, removing until a cleanup pass finds no container.
    deadline=$((SECONDS + 10))
    while (( SECONDS < deadline )); do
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
    --ulimit "nofile=$nofile:$nofile" --ulimit core=0 --oom-score-adj 1000 \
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
# The job's exit code is known the moment docker run returns: write it before inspect or cleanup can
# fail, so nothing that happens after the job ended can change its result (#577 F1).
if [[ -n $status_fd ]]; then printf '{"exit-code": %d}\n' "$code" >&3; fi
# A Docker failure (daemon unreachable, missing image, a container that never started) can exit any
# code, including 1, not only 125-127; so a completed run is classified by inspecting the container
# it kept. Docker keeps the container's state: one that ran is "exited", one that never started is
# still "created"/"dead", and when docker says there is no such container docker run never created
# it. Only an exited container carries the user command's own result; those non-exited states make
# it a setup failure, marked after the exit code above. An inspect that cannot answer (daemon
# unreachable, timed out) keeps a 0 exit code (0 only comes from a command that ran to the end), but
# a nonzero code may be the docker failure itself, so it becomes a setup failure and is not charged
# to the job (#577 F1). A docker that answers inspect with no state at all gives nothing that
# contradicts the exit code, so that code stands (issue #105).
setup_failed=""
answer=""
inspected=1
for attempt in 1 2; do
  answer=$(timeout --kill-after=1 2 "$OPENCI_DOCKER" inspect --format '{{.State.Status}}' "$name" 2>&1)
  inspected=$?
  (( inspected == 0 )) && break
  case $answer in *"No such object"* | *"No such container"*) break ;; esac
  (( attempt == 1 )) && sleep 0.2
done
if (( inspected == 0 )); then
  if [[ -n $answer && $answer != exited ]]; then setup_failed=1; fi
elif [[ $answer == *"No such object"* || $answer == *"No such container"* ]]; then
  setup_failed=1
elif (( code != 0 )); then
  setup_failed=1
fi
if [[ -n $setup_failed ]]; then
  if [[ -n $status_fd ]]; then printf '{"setup-failed": true}\n' >&3; fi
  exit 1
fi
# The guardian removes the container and the command-mode image after this shim exits: a slow
# cleanup cannot delay the result or let the runner's timeout replace it (#577 F1).
exit 0
