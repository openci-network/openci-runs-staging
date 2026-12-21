#!/usr/bin/env bash
# bubblewrap-compatible adapter that runs the sandboxed command in a Docker container instead.
# The runner invokes it exactly like bwrap (with an empty environment), so every setting comes
# from the wrapper written by sandbox.sh. Only the bwrap options the runner emits are accepted;
# anything else is refused, so the runner can never run unprotected.
set -u
export LC_ALL=C PATH=/usr/local/bin:/usr/bin:/bin

die() { printf 'openci-docker-shim: %s\n' "$1" >&2; exit 1; }

for v in OPENCI_DOCKER OPENCI_DOCKER_IMAGE OPENCI_DOCKER_LABEL OPENCI_DOCKER_USER OPENCI_MEM_MB OPENCI_CPUS OPENCI_PIDS; do
  [[ -n ${!v:-} ]] || die "missing configuration $v"
done

status_fd="" block_fd="" tmp_size="" workdir="" root_bind=""
read_only_args=(--read-only)
env_args=() mount_args=() command=()
safe_path='^/[A-Za-z0-9._/@+-]+$'
while (($#)); do
  case $1 in
    --json-status-fd) status_fd=$2; shift 2 ;;
    --block-fd) block_fd=$2; shift 2 ;;
    --unshare-user | --unshare-ipc | --unshare-pid | --unshare-net | --unshare-uts | --unshare-cgroup | --disable-userns | --die-with-parent | --new-session | --clearenv) shift ;;
    --hostname | --proc | --dev | --dir | --remount-ro) shift 2 ;;
    # Command mode asks for uid/gid 0; the container user stays whatever the wrapper configured, so files the job writes remain removable by the runner.
    --uid | --gid) [[ $2 == 0 ]] || die "unsupported $1 value"; shift 2 ;;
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
    --tmpfs) [[ $2 == /tmp ]] || die "unsupported tmpfs target"; shift 2 ;;
    --chdir) workdir=$2; shift 2 ;;
    --) shift; command=("$@"); break ;;
    *) die "unsupported option $1" ;;
  esac
done
((${#command[@]})) || die "no command"
[[ $status_fd == 3 || -z $status_fd ]] || die "unsupported status descriptor"
[[ $block_fd == 0 || -z $block_fd ]] || die "unsupported block descriptor"
[[ $tmp_size =~ ^[0-9]+$ && $workdir =~ $safe_path ]] || die "missing tmpfs size or workdir"

if [[ -n ${OPENCI_DOCKER_HOST:-} ]]; then export DOCKER_HOST=$OPENCI_DOCKER_HOST; fi
export HOME=${OPENCI_DOCKER_HOME:-/tmp}

if [[ -n $status_fd ]]; then printf '{"child-pid": %d}\n' "$$" >&3; fi
if [[ -n $block_fd ]]; then
  IFS= read -r -n 1 token || exit 1
  [[ $token == g ]] || exit 1
fi

name="openci-$$-$RANDOM$RANDOM"
image=$OPENCI_DOCKER_IMAGE
nofile=1024
if [[ -n $root_bind ]]; then
  # The writable root of command mode becomes an image: a container root cannot be a bind mount.
  image="openci-root:$name"
  nofile=65536
  tar --owner="${OPENCI_DOCKER_USER%%:*}" --group="${OPENCI_DOCKER_USER##*:}" --numeric-owner -C "$root_bind" -cf - . | "$OPENCI_DOCKER" import - "$image" >/dev/null || exit 1
fi
(
  while kill -0 "$$" 2>/dev/null; do sleep 0.2; done
  "$OPENCI_DOCKER" kill "$name"
) </dev/null >/dev/null 2>&1 3>&- &

"$OPENCI_DOCKER" run --rm --pull never --name "$name" --label "$OPENCI_DOCKER_LABEL" \
  --network none "${read_only_args[@]}" --cap-drop ALL --security-opt no-new-privileges \
  --user "$OPENCI_DOCKER_USER" --hostname openci --log-driver none \
  --memory "${OPENCI_MEM_MB}m" --memory-swap "${OPENCI_MEM_MB}m" --cpus "$OPENCI_CPUS" --pids-limit "$OPENCI_PIDS" \
  --ulimit "nofile=$nofile:$nofile" --ulimit core=0 --ulimit "fsize=$tmp_size:$tmp_size" \
  --tmpfs "/tmp:rw,nosuid,nodev,exec,mode=1777,size=$tmp_size" \
  "${mount_args[@]}" "${env_args[@]}" --workdir "$workdir" \
  "$image" "${command[@]}" </dev/null &
wait "$!"
code=$?
if [[ -n $root_bind ]]; then "$OPENCI_DOCKER" rmi -f "$image" >/dev/null 2>&1; fi
# 125-127 are Docker's own failures (daemon, create, exec), not the tests' result.
if ((code >= 125 && code <= 127)); then exit 1; fi
if [[ -n $status_fd ]]; then printf '{"exit-code": %d}\n' "$code" >&3; fi
exit 0
