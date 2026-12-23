#!/usr/bin/env bash
# Downloads the pinned toolchains and unpacks them as self-contained runtime roots.
#   usage: provision.sh <dest>        creates <dest>/{bun,debian,go,node,python}
# Every archive is verified against the checksum pinned below before it is unpacked. Bun runs the
# runner itself; Go, Node and Python are only ever executed inside the sandbox, and debian is the root
# filesystem that commands run in (copied per job, never modified here).
# The Debian layer is the OCI blob of docker-debian-artifacts bookworm/slim at the pinned commit. The
# rootfs.tar.xz next to it is not served by raw.githubusercontent.com (404), so the OCI layer is pinned
# instead; its sha256 is the digest in the image manifest.
set -euo pipefail
export LC_ALL=C
umask 022

GO_URL=https://go.dev/dl/go1.27.5.linux-amd64.tar.gz
GO_SUM=sha256:174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
NODE_URL=https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz
NODE_SUM=sha256:dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
PYTHON_URL='https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.13.18%2B20261215-x86_64-unknown-linux-gnu-install_only.tar.gz'
PYTHON_SUM=sha256:f047c0214cc4e037b2189b0d48be9e499bb51d8342fe981d4584b2e1414f9740
BUN_URL=https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.4.5.tgz
BUN_SUM=sha512:2165fd0442e8187014b4ca2791e49a35a6705f3464fa80f0e8c93e1c115777728760804d06c20646ea4c64f7203680db2692eeea00098c8a0854f66db75689d6

DEBIAN_URL=https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/487d9833dca11a746bb161bf9c7d7277a17c41b3/bookworm/slim/oci/blobs/rootfs.tar.gz
DEBIAN_SUM=sha256:4f533ded413922a274cb1da49863b31e97ccade8007d1238b7644a7534bc3200

dest=${1:?usage: provision.sh <dest>}
mkdir -p "$dest/downloads"

# Runs one child command of a fetch job so a termination signal can stop it and reap it.
fetch_child=
stop_fetch_child() {
  if [[ -n ${fetch_child:-} ]]; then
    kill -TERM "$fetch_child" 2>/dev/null || true
    wait "$fetch_child" 2>/dev/null || true
    fetch_child=
  fi
}
on_fetch_signal() {
  stop_fetch_child
  exit 143
}
run_fetch_command() {
  "$@" &
  fetch_child=$!
  local status=0
  wait "$fetch_child" || status=$?
  fetch_child=
  return "$status"
}

# fetch_root <name> <url> <algo:hex> <strip>
fetch_root() {
  local name=$1 url=$2 algo=${3%%:*} sum=${3#*:} strip=$4 file=$dest/downloads/$1.tgz
  trap on_fetch_signal INT TERM HUP
  run_fetch_command curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --silent --show-error --location --max-redirs 5 \
    --retry 3 --connect-timeout 15 --max-time 150 --max-filesize 262144000 --output "$file" "$url"
  printf '%s  %s\n' "$sum" "$file" | "${algo}sum" --check --status
  mkdir -p "$dest/$name"
  run_fetch_command tar -xzf "$file" -C "$dest/$name" --strip-components="$strip" --no-same-owner
  rm -f "$file"
}

# The Node and Python binaries link against the host's glibc, which the sandbox does not have.
# Copy exactly the libraries ldd resolves, plus the dynamic loader, into the root's own lib/.
add_host_libraries() {
  local root=$1 exe=$2 listing lib
  listing=$(ldd "$root/bin/$exe")
  if grep -q 'not found' <<<"$listing"; then echo "host libraries missing for $exe" >&2; return 1; fi
  mkdir -p "$root/lib"
  while read -r lib; do
    cp -L "$lib" "$root/lib/${lib##*/}"
  done < <(grep -oE '/[^ ]+ \(0x' <<<"$listing" | sed 's/ (0x$//')
  [[ -f $root/lib/ld-linux-x86-64.so.2 ]]
}

fetch_root bun "$BUN_URL" "$BUN_SUM" 1 &
pids=($!)
fetch_root go "$GO_URL" "$GO_SUM" 1 &
pids+=($!)
fetch_root node "$NODE_URL" "$NODE_SUM" 1 &
pids+=($!)
fetch_root python "$PYTHON_URL" "$PYTHON_SUM" 1 &
pids+=($!)
fetch_root debian "$DEBIAN_URL" "$DEBIAN_SUM" 0 &
pids+=($!)

remaining=("${pids[@]}")
cleanup_fetches() {
  local pid
  for pid in "${remaining[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${remaining[@]}"; do wait "$pid" 2>/dev/null || true; done
  remaining=()
}
trap cleanup_fetches EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# A failed fetch stops the jobs still running and waits for every job, so none keep downloading
# after provisioning fails. The exit status is that of the first failed job as before.
status=0
for i in "${!pids[@]}"; do
  rc=0
  wait "${pids[$i]}" || rc=$?
  if ((rc != 0)); then
    if ((status == 0)); then status=$rc; fi
    for pid in "${pids[@]:$((i + 1))}"; do kill -TERM "$pid" 2>/dev/null || true; done
  fi
  remaining=("${pids[@]:$((i + 1))}")
done
((status == 0)) || exit "$status"

# The npm archive of Bun has no bunx. Bun acts as bunx when it is started by that name, so a link does, as Bun's own installer makes it.
ln -s bun "$dest/bun/bin/bunx"
add_host_libraries "$dest/node" node
add_host_libraries "$dest/python" python3
# The runtimes are mounted read-only, so this npm installs global packages into the job's writable /usr/local. This is npm's own
# built-in config file: a user's .npmrc, npm_config_prefix or --prefix still wins, and another npm (nvm, setup-node) never reads it.
mkdir -p "$dest/node/lib/node_modules/npm"
echo 'prefix=/usr/local' >"$dest/node/lib/node_modules/npm/npmrc"
rmdir "$dest/downloads"
