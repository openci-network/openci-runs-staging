export const sq = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** In front of every line a launcher prints while it installs its tool, so the log tells it from the output of the job's own commands. */
export const SETUP_LINE = "[openci] setup: ";

/** Last on PATH in command mode: one launcher per tool of TOOL_LAUNCHERS, which installs the tool the first time it is called. */
export const TOOL_DIR = "/opt/openci/tools";

/** Ahead of ~/.cargo/bin on PATH: links to the launchers of COMPONENT_TOOLS, which decide when rustup's own proxy can run. */
export const COMPONENT_TOOL_DIR = "/opt/openci/rust-tools";

/** Shell functions shared by every script the runner derives in command mode. */
export const SHELL_HELPERS = `openci_note() { echo "[openci] note: $*"; }
# The path of an installed program. Launchers are told apart by file, not by path text: PATH may spell their directory in any way.
openci_installed() {
  local found launcher
  while IFS= read -r found && [ -n "$found" ]; do
    for launcher in ${TOOL_DIR}/*; do [ "$found" -ef "$launcher" ] && continue 2; done
    printf '%s\\n' "$found"; return 0
  done <<<"$(type -aP "$1")"
  return 1
}
openci_need() {
  local cmd=$1 pkgs; shift; pkgs=("$@"); [ \${#pkgs[@]} -gt 0 ] || pkgs=("$cmd")
  openci_installed "$cmd" >/dev/null && return 0
  echo "[openci] installing \${pkgs[*]}"
  apt-get update -qq && apt-get install -y -qq --no-install-recommends "\${pkgs[@]}" >/dev/null
}`;

const SAFE_WORD = /^[A-Za-z0-9._-]+$/;

export interface RustOptions {
  toolchain?: string;
  components?: readonly string[];
  targets?: readonly string[];
}

/** rustup through the proxy (sh.rustup.rs, static.rust-lang.org), plus the C linker cargo needs on a bare Debian root. */
export function rustupInstall({ toolchain = "stable", components = [], targets = [] }: RustOptions = {}): string {
  const args = [
    "-y",
    "--profile minimal",
    `--default-toolchain ${sq(SAFE_WORD.test(toolchain) ? toolchain : "stable")}`,
    ...components.filter((c) => SAFE_WORD.test(c)).map((c) => `-c ${sq(c)}`),
    ...targets.filter((t) => SAFE_WORD.test(t)).map((t) => `-t ${sq(t)}`),
  ];
  return [
    "openci_need curl",
    // Build scripts (jemalloc, openssl-sys, cc crates) call make, a C++ compiler and pkg-config directly, like on GitHub runners.
    // Each tool group needs its own probe: openci_need checks only its first command, so bundling them behind cc would skip the rest.
    "openci_need cc gcc libc6-dev",
    "openci_need g++",
    "openci_need pkg-config",
    "openci_need make",
    `curl --proto '=https' -sSf https://sh.rustup.rs | RUSTUP_INIT_SKIP_PATH_CHECK=yes sh -s -- ${args.join(" ")} >/dev/null`,
    `export PATH="${COMPONENT_TOOL_DIR}:$HOME/.cargo/bin:$PATH"`,
    "{ rustup show active-toolchain >/dev/null 2>&1 || rustup toolchain install; }",
    // A job may put this directory in front of PATH again, so the proxies of the component tools become links to the launchers.
    `(bin="\${CARGO_HOME:-$HOME/.cargo}/bin"; for t in ${COMPONENT_TOOLS.join(" ")}; do [ ! "$bin/$t" -ef "$bin/rustup" ] || ln -sfn "${COMPONENT_TOOL_DIR}/$t" "$bin/$t" || exit; done)`,
  ].join(" && ");
}

// Installs into $CARGO_HOME/bin (~/.cargo/bin, already on PATH); stdout goes to the log only through stderr.
export const BINSTALL_INSTALL =
  'openci_need curl && { command -v cargo-binstall >/dev/null 2>&1 || curl -L --proto \'=https\' --tlsv1.2 -sSf https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash >&2; }';
export const UV_INSTALL = 'openci_need curl && curl -LsSf https://astral.sh/uv/install.sh | sh && export PATH="$HOME/.local/bin:$PATH"';

export const DENO_INSTALL = 'openci_need curl && openci_need unzip && curl -fsSL https://deno.land/install.sh | sh && export PATH="$HOME/.deno/bin:$PATH"';

/** For a job whose files did not come as an archive; only such a script holds it. Needs SHELL_HELPERS. */
export const SPARSE_HELPER = String.raw`# openci_sparse <fetch-depth, 0 = full history> <cone: true|false> <pattern>...: empties /work and checks out only the files of the patterns, with the same
# git commands as actions/checkout.
openci_sparse() {
  local depth=(--depth "$1") cone=$2 wait; [ "$1" != 0 ] || depth=(); shift 2
  openci_need git git ca-certificates || return
  git config --global --add safe.directory "*"
  find /work -mindepth 1 -maxdepth 1 -exec rm -rf {} + &&
    git -C /work init -q && git -C /work remote add origin "https://github.com/$GITHUB_REPOSITORY" || return
  for wait in 10 20 ""; do
    if git -C /work fetch -q --no-tags --filter=blob:none "${"$"}{depth[@]}" origin "$GITHUB_SHA"; then break; fi
    [ -n "$wait" ] || return
    sleep "$wait"
  done
  if [ "$cone" = true ]; then git -C /work sparse-checkout set "$@" || return
  else git -C /work config core.sparseCheckout true && mkdir -p /work/.git/info && printf '%s\n' "$@" >>/work/.git/info/sparse-checkout || return; fi
  git -C /work checkout -q --force --detach FETCH_HEAD && echo "[openci] note: checked out only the files of sparse-checkout" >&2
}`;

/** The source as a git repository (actions/checkout) and Zig (setup-zig); needs SHELL_HELPERS, GITHUB_REPOSITORY and GITHUB_SHA. */
export const TOOL_HELPERS = String.raw`# openci_checkout <submodules: false|true|recursive> <fetch-depth, 0 = full history>
# /work arrives as an archive: fetch its commit so history and submodules work, or fall back to a one-commit repository.
# Files already in /work are never overwritten. The one commit also holds the tracked files that .gitignore matches (-f). Without a
# repository the step goes on: only a step that uses git can fail.
openci_checkout() {
  openci_need git git ca-certificates || { echo "[openci] note: git could not be installed; continuing without a git repository" >&2; return 0; }
  git config --global --get-all safe.directory 2>/dev/null | grep -qxF "*" || git config --global --add safe.directory "*"
  if [ ! -d /work/.git ]; then
    local depth=(--depth "$2"); [ "$2" != 0 ] || depth=()
    if git -C /work init -q && git -C /work fetch -q "${"$"}{depth[@]}" "https://github.com/$GITHUB_REPOSITORY" "$GITHUB_SHA" && git -C /work reset -q FETCH_HEAD; then
      git -C /work remote add origin "https://github.com/$GITHUB_REPOSITORY"
      # GitHub leaves the paths with export-ignore in .gitattributes out of its archives, often the tests.
      local missing; missing=$(git -C /work ls-files -d -z | tr -cd '\0' | wc -c)
      if [ "$missing" -gt 0 ]; then
        if git -C /work ls-files -d -z | git -C /work checkout-index -q -z --stdin; then echo "[openci] note: added $missing files that the source archive leaves out" >&2
        else echo "[openci] note: $missing files that the source archive leaves out could not all be added" >&2; fi
      fi
    else
      echo "[openci] note: the commit could not be fetched; continuing with a one-commit repository" >&2
      git -C /work add -A -f && git -C /work -c user.name=openci -c user.email=runner@openci.network commit -q --no-verify --allow-empty -m "OpenCI checkout of $GITHUB_SHA" ||
        { echo "[openci] note: the git repository could not be created; continuing without it" >&2; return 0; }
    fi
  fi
  case "$1" in
    true) git -C /work submodule update --init --depth 1 >&2 ;;
    recursive) git -C /work submodule update --init --recursive --depth 1 >&2 ;;
  esac
}
# openci_zig [version]: a ziglang.org release, by default the minimum_zig_version of ./build.zig.zon, else the latest stable one.
openci_zig() {
  local want=$1 found index version url sum mirror
  openci_need curl curl ca-certificates && openci_need xz xz-utils || return
  [ -n "$want" ] || want=$(sed -nE 's/.*minimum_zig_version *= *"([^"]+)".*/\1/p' build.zig.zon 2>/dev/null | head -n1)
  index=$(curl -fsSL --retry 3 https://ziglang.org/download/index.json) || { echo "[openci] the ziglang.org release list could not be fetched" >&2; return 1; }
  found=$(printf '%s' "$index" | WANT="$want" /opt/bun/bin/bun -e '
    const index = Object.entries(await Bun.stdin.json()), want = process.env.WANT;
    const pick = want && want !== "latest" ? index.find(([name, release]) => name === want || release.version === want) : index.find(([name]) => name !== "master");
    const build = pick?.[1]["x86_64-linux"];
    if (build) console.log(pick[1].version ?? pick[0], build.tarball, build.shasum);') || { echo "[openci] the ziglang.org release list could not be read" >&2; return 1; }
  [ -n "$found" ] || { echo "[openci] zig $want is not a release listed on ziglang.org" >&2; return 1; }
  read -r version url sum <<<"$found"
  # ziglang.org is slow and asks CI to use its community mirrors; the checksum of ziglang.org's own index decides what is accepted.
  for mirror in $(curl -fsSL --max-time 20 https://ziglang.org/download/community-mirrors.txt | shuf -n 4) "${"$"}{url%/*}"; do
    if ! curl -fsSL --connect-timeout 10 --speed-limit 200000 --speed-time 15 -o /tmp/openci-zig.tar.xz "$mirror/${"$"}{url##*/}?source=openci"; then
      echo "[openci] zig $version could not be downloaded from $mirror" >&2
      rm -f /tmp/openci-zig.tar.xz
      continue
    fi
    if echo "$sum  /tmp/openci-zig.tar.xz" | sha256sum --check --status; then break; fi
    echo "[openci] zig $version from $mirror did not match the sha256 from ziglang.org" >&2
    rm -f /tmp/openci-zig.tar.xz
  done
  [ -f /tmp/openci-zig.tar.xz ] || { echo "[openci] zig $version could not be downloaded" >&2; return 1; }
  mkdir -p "/usr/local/lib/zig-$version" && tar -xJf /tmp/openci-zig.tar.xz --no-same-owner --strip-components=1 -C "/usr/local/lib/zig-$version" || return
  rm -f /tmp/openci-zig.tar.xz
  ln -sfn "/usr/local/lib/zig-$version/zig" /usr/local/bin/zig
}`;

/** Tools a build expects without installing them (GitHub's Ubuntu runners ship all but Zig), and the Debian packages that provide them. */
const TOOL_PACKAGES: Readonly<Record<string, string>> = {
  "7z": "p7zip-full", "c++": "g++", cc: "gcc libc6-dev", clang: "clang", "clang++": "clang", cmake: "cmake", curl: "curl ca-certificates", file: "file", "g++": "g++", gcc: "gcc libc6-dev",
  git: "git ca-certificates", gpg: "gnupg", gpg2: "gnupg2", jq: "jq", "ld.lld": "lld", lld: "lld", make: "make", ninja: "ninja-build", "pkg-config": "pkg-config", rsync: "rsync", unzip: "unzip", wget: "wget ca-certificates", xz: "xz-utils", zip: "zip", zstd: "zstd",
};
/** Rust tools outside rustup's minimal profile, and the component that holds each. */
const RUST_COMPONENTS: Readonly<Record<string, string>> = { "cargo-clippy": "clippy", "cargo-fmt": "rustfmt", "clippy-driver": "clippy", rustfmt: "rustfmt" };
export const COMPONENT_TOOLS: readonly string[] = Object.keys(RUST_COMPONENTS);
const RUST_TOOLS = ["cargo", "rustc", "rustup"];
export const TOOL_LAUNCHERS: readonly string[] = [...Object.keys(TOOL_PACKAGES), ...RUST_TOOLS, ...COMPONENT_TOOLS, "zig"];

/**
 * Body of every launcher. They are files rather than shell functions so programs that start a tool directly (cargo build
 * scripts, the linker driver) and `command -v` find it too. One install runs at a time; the tools an installer calls skip the lock.
 * A launcher must never start itself again: bash -p does not read BASH_ENV, the installer's own scripts run without it (the tool
 * itself still gets it), and a tool that its own installer calls is refused.
 *
 * rustup puts a proxy for every Rust tool next to cargo, also for those whose component is missing, and puts them back on every
 * toolchain install or update (#498). So the launchers of those tools come before the proxies on PATH and also replace them after
 * an install. They ask rustup whether the toolchain in use has the tool, add its component only when it does not, and then run
 * rustup under the tool's name. A project that only builds or tests never downloads the components.
 */
export const TOOL_LAUNCHER = `#!/bin/bash -p
${SHELL_HELPERS}
${TOOL_HELPERS}
tool=\${0##*/} component="" toolchain=()
case "$tool" in
${Object.entries(RUST_COMPONENTS).map(([name, component]) => `  ${name}) component=${component} ;;`).join("\n")}
esac
if [ -n "$component" ] && [[ "$1" == +* ]]; then toolchain=(--toolchain "\${1#+}"); fi
# Sets path to the installed tool. For a component tool, an entry next to rustup is rustup's, and rustup knows whether it can run.
ready() {
  local found rustup
  if [ -z "$component" ]; then path=$(openci_installed "$tool"); return; fi
  rustup=$(openci_installed rustup)
  while IFS= read -r found && [ -n "$found" ]; do
    if [ -n "$rustup" ] && [ "\${found%/*}/rustup" -ef "$rustup" ] && { [ "$found" -ef "$0" ] || [ "$found" -ef "$rustup" ]; }; then break; fi
    [ "$found" -ef "$0" ] || { path=$found; return 0; }
  done <<<"$(type -aP "$tool")"
  [ -n "$rustup" ] && "$rustup" which "\${toolchain[@]}" "$tool" >/dev/null 2>&1 || return
  path=\${CARGO_HOME:-$HOME/.cargo}/openci/$tool
  [ "$path" -ef "$rustup" ] || { mkdir -p "\${path%/*}" && ln -sfn "$rustup" "$path"; }
}
# A failed download leaves rustup without a toolchain; it is removed so that the next call installs again.
install_rust() {
  { ${rustupInstall()}; } || {
    (cd "\${CARGO_HOME:-$HOME/.cargo}/bin" && for t in ${[...COMPONENT_TOOLS, ...RUST_TOOLS].join(" ")}; do [ ! "$t" -ef rustup ] || rm -f "$t"; done)
    return 1
  }
}
install_component() {
  local rustup
  openci_installed rustup >/dev/null || install_rust || return
  rustup=$(openci_installed rustup) && { ready || "$rustup" component add "\${toolchain[@]}" "$component"; }
}
install() {
  echo "[openci] $tool is not installed yet; installing it"
  case "$tool" in
    ${RUST_TOOLS.join("|")}) install_rust ;;
    ${COMPONENT_TOOLS.join("|")}) install_component ;;
    zig) openci_zig ;;
${Object.entries(TOOL_PACKAGES).map(([name, packages]) => `    ${name}) openci_need ${name} ${packages} ;;`).join("\n")}
  esac
}
# Marks every line. It stops at the end line and not at the end of the pipe, which a program the installation leaves running keeps open;
# what such a program prints later is read and dropped, so that writing does not end it.
marked_install() {
  local end log reader
  end="end of setup $$ $RANDOM"
  exec {log}> >(
    exec {in}<&0
    while IFS= read -r line; do
      last=; case "$line" in *"$end") last=1; line=\${line%"$end"} ;; esac
      [ -n "$last" ] && [ -z "$line" ] || printf '%s\\n' "${SETUP_LINE}\${line#"[openci] "}"
      [ -z "$last" ] || break
    done >&2
    while IFS= read -r line; do :; done <&"$in" >/dev/null 2>&1 &
  )
  reader=$!
  (
    if [ -z "$OPENCI_INSTALLING" ]; then exec 9>/tmp/.openci-tools.lock; flock 9; fi
    export OPENCI_INSTALLING="$OPENCI_INSTALLING $tool"
    unset BASH_ENV
    # Without the lock's descriptor: a program left running would keep the lock.
    ready || { install && { [ "$tool" != git ] || openci_checkout false 1; }; } 9>&-
  ) >&"$log" 2>&1 </dev/null
  echo "$end" >&"$log"; exec {log}>&-; wait "$reader"
}
if ! ready; then
  case " $OPENCI_INSTALLING " in *" $tool "*) echo "[openci] $tool was called by its own installer" >&2; exit 127 ;; esac
  marked_install
fi
ready || { echo "[openci] $tool could not be installed" >&2; exit 127; }
exec "$path" "$@"
`;
