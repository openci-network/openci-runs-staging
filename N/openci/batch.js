// @bun
// runner/src/batch-job.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync4, mkdtempSync as mkdtempSync2, readdirSync as readdirSync4, rmSync as rmSync2, statSync as statSync3 } from "fs";
import { join as join7 } from "path";

// runner/src/command.ts
import { readFileSync as readFileSync2, statSync as statSync2 } from "fs";
import { join as join2 } from "path";

// runner/src/install-scripts.ts
var sq = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
var SETUP_LINE = "[openci] setup: ";
var TOOL_DIR = "/opt/openci/tools";
var COMPONENT_TOOL_DIR = "/opt/openci/rust-tools";
var SHELL_HELPERS = `openci_note() { echo "[openci] note: $*"; }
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
var SAFE_WORD = /^[A-Za-z0-9._-]+$/;
function rustupInstall({ toolchain = "stable", components = [], targets = [] } = {}) {
  const args = [
    "-y",
    "--profile minimal",
    `--default-toolchain ${sq(SAFE_WORD.test(toolchain) ? toolchain : "stable")}`,
    ...components.filter((c) => SAFE_WORD.test(c)).map((c) => `-c ${sq(c)}`),
    ...targets.filter((t) => SAFE_WORD.test(t)).map((t) => `-t ${sq(t)}`)
  ];
  return [
    "openci_need curl",
    "openci_need cc gcc libc6-dev",
    "openci_need g++",
    "openci_need pkg-config",
    "openci_need make",
    `curl --proto '=https' -sSf https://sh.rustup.rs | RUSTUP_INIT_SKIP_PATH_CHECK=yes sh -s -- ${args.join(" ")} >/dev/null`,
    `export PATH="${COMPONENT_TOOL_DIR}:$HOME/.cargo/bin:$PATH"`,
    "{ rustup show active-toolchain >/dev/null 2>&1 || rustup toolchain install; }",
    `(bin="\${CARGO_HOME:-$HOME/.cargo}/bin"; for t in ${COMPONENT_TOOLS.join(" ")}; do [ ! "$bin/$t" -ef "$bin/rustup" ] || ln -sfn "${COMPONENT_TOOL_DIR}/$t" "$bin/$t" || exit; done)`
  ].join(" && ");
}
var BINSTALL_INSTALL = "openci_need curl && { command -v cargo-binstall >/dev/null 2>&1 || curl -L --proto '=https' --tlsv1.2 -sSf https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash >&2; }";
var UV_INSTALL = 'openci_need curl && curl -LsSf https://astral.sh/uv/install.sh | sh && export PATH="$HOME/.local/bin:$PATH"';
var DENO_INSTALL = 'openci_need curl && openci_need unzip && curl -fsSL https://deno.land/install.sh | sh && export PATH="$HOME/.deno/bin:$PATH"';
var SPARSE_HELPER = String.raw`# openci_sparse <fetch-depth, 0 = full history> <cone: true|false> <pattern>...: empties /work and checks out only the files of the patterns, with the same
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
var TOOL_HELPERS = String.raw`# openci_checkout <submodules: false|true|recursive> <fetch-depth, 0 = full history>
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
var RUNTIME_INSTALL_PATH = "/opt/openci/runtime.js";
var RUNTIME_HELPER = String.raw`openci_runtime() {
  local uses=$1 eco=$2 key=$3 spec=$4 label line mounted result ver dir
  case "$eco" in
    python) label=Python; line=$(python3 --version 2>&1 | head -n1); mounted=${"$"}{line#Python } ;;
    node) label=Node; line=$(node --version 2>&1 | head -n1); mounted=${"$"}{line#v} ;;
    go) label=Go; line=$(go version 2>&1 | head -n1); mounted=$(printf '%s\n' "$line" | awk '{print $3}'); mounted=${"$"}{mounted#go} ;;
    bun) label=Bun; line=$(bun --version 2>&1 | head -n1); mounted=$line ;;
  esac
  if [ "$spec" = "" ]; then openci_note "$uses: using the mounted $label: $line"; return 0; fi
  result="unavailable $mounted"
  if [ "$spec" != "?" ]; then result=$(/opt/bun/bin/bun ${RUNTIME_INSTALL_PATH} "$eco" "$spec" "$mounted" 2>/dev/null) || result="unavailable $mounted"; fi
  case "$result" in
    "installed "*)
      ver=${"$"}{result#installed }; dir=${"$"}{ver#* }; ver=${"$"}{ver%% *}
      echo "$dir/bin" >>"$GITHUB_PATH"
      openci_note "$uses: requested $key $spec, installed $label $ver" ;;
    "satisfied "*)
      if [ "$eco" = python ]; then command -v python >/dev/null 2>&1 || ln -s "$(command -v python3)" /usr/local/bin/python 2>/dev/null || true; fi
      openci_note "$uses: requested $key $spec, using the mounted $label: $line" ;;
    *)
      printf '%s\t%s\t%s\n' "$key" "$spec" "$mounted" >>"$RUNNER_TEMP/openci-runtimes"
      if [ "$eco" = python ]; then command -v python >/dev/null 2>&1 || ln -s "$(command -v python3)" /usr/local/bin/python 2>/dev/null || true; fi
      openci_note "$uses: requested $key $spec, using the mounted $label: $line" ;;
  esac
}`;
var TOOL_PACKAGES = {
  "7z": "p7zip-full",
  "c++": "g++",
  cc: "gcc libc6-dev",
  clang: "clang",
  "clang++": "clang",
  cmake: "cmake",
  curl: "curl ca-certificates",
  file: "file",
  "g++": "g++",
  gcc: "gcc libc6-dev",
  git: "git ca-certificates",
  gpg: "gnupg",
  gpg2: "gnupg2",
  jq: "jq",
  "ld.lld": "lld",
  lld: "lld",
  make: "make",
  ninja: "ninja-build",
  "pkg-config": "pkg-config",
  rsync: "rsync",
  unzip: "unzip",
  wget: "wget ca-certificates",
  xz: "xz-utils",
  zip: "zip",
  zstd: "zstd"
};
var RUST_COMPONENTS = { "cargo-clippy": "clippy", "cargo-fmt": "rustfmt", "clippy-driver": "clippy", rustfmt: "rustfmt" };
var COMPONENT_TOOLS = Object.keys(RUST_COMPONENTS);
var RUST_TOOLS = ["cargo", "rustc", "rustup"];
var TOOL_LAUNCHERS = [...Object.keys(TOOL_PACKAGES), ...RUST_TOOLS, ...COMPONENT_TOOLS, "zig"];
var PACKAGE_TOOL_DIR = "/opt/openci/package-tools";
var PACKAGE_TOOLS = ["chown", "chgrp", "install", "adduser", "dpkg-statoverride"];
var PACKAGE_TOOL = `#!/bin/bash -p
tool=\${0##*/}
case "$tool" in adduser) real=/usr/sbin/adduser ;; *) real=/usr/bin/$tool ;; esac
[ -n "\${DPKG_MAINTSCRIPT_NAME-}" ] || exec "$real" "$@"
note() { echo "[openci] note: \${DPKG_MAINTSCRIPT_PACKAGE-a package} \${DPKG_MAINTSCRIPT_NAME}: the owner stays root, as the job has no other user: $*" >&2; }
if [ "$tool" = adduser ]; then
  # It says on its output why it stopped and then takes the new user back, so it runs again without a home directory.
  said=$(LC_ALL=C "$real" "$@")
  status=$? refused=$'(^|\\n)Stopped: chown [0-9]+:[0-9]+ (/[^\\n]*): Invalid argument(\\n|$)'
  if [ "$status" = 0 ] || ! [[ $said =~ $refused ]]; then
    [ -z "$said" ] || printf '%s\\n' "$said"
    exit "$status"
  fi
  home=\${BASH_REMATCH[2]}
  note "$tool $*"
  "$real" --no-create-home "$@" && mkdir -p "$home"
  exit
fi
exec 3>&1
fault=$(LC_ALL=C exec -a "$tool" "$real" "$@" 2>&1 >&3 3>&-)
status=$?
exec 3>&-
refused="^$tool: (error: error setting ownership of|changing (ownership|group) of|cannot change (ownership|owner and permissions) of|failed to chown) .*: Invalid argument( \\(os error 22\\))?$"
passed=$status
if [ "$status" != 0 ] && [ -n "$fault" ]; then
  passed=0
  while IFS= read -r line; do [[ $line =~ $refused ]] || passed=$status; done <<<"$fault"
fi
if [ "$status" = 0 ] || [ "$passed" != 0 ]; then
  [ -z "$fault" ] || printf '%s\\n' "$fault" >&2
  exit "$status"
fi
note "$tool $*"
case "$tool" in
  # Of "user group mode file" the mode still counts.
  dpkg-statoverride) exec chmod "\${@: -2}" ;;
  install) ;;
  *) exit 0 ;;
esac
# install stops before it sets the mode, so it runs again without the owner.
args=()
while [ $# -gt 0 ]; do
  if [ "$1" = -- ]; then args+=("$@"); break; fi
  if [[ $1 =~ ^-([bcCdDpsTvZ]*)[og](.*)$ ]]; then
    [ -z "\${BASH_REMATCH[1]}" ] || args+=("-\${BASH_REMATCH[1]}")
    [ -n "\${BASH_REMATCH[2]}" ] || shift
  elif [ "$1" = --owner ] || [ "$1" = --group ]; then shift
  elif [[ $1 != --owner=* && $1 != --group=* ]]; then args+=("$1"); fi
  shift
done
exec "$real" "\${args[@]}"
`;
var TOOL_LAUNCHER = `#!/bin/bash -p
${SHELL_HELPERS}
${TOOL_HELPERS}
tool=\${0##*/} component="" toolchain=()
case "$tool" in
${Object.entries(RUST_COMPONENTS).map(([name, component]) => `  ${name}) component=${component} ;;`).join(`
`)}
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
${Object.entries(TOOL_PACKAGES).map(([name, packages]) => `    ${name}) openci_need ${name} ${packages} ;;`).join(`
`)}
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

// runner/src/detect-command.ts
var MAX_TEXT_BYTES = 256 * 1024;
var NPM_DEFAULT_TEST = /^echo\s+["']?Error: no test specified/i;
var BUN_TEST_FILE = /(\.|_)(test|spec)\.[cm]?[jt]sx?$/;
var PYTHON_TEST_FILE = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
var VENDORED = /(^|\/)(node_modules|\.venv|venv|site-packages)\//;
var MAKE_TEST_TARGET = /^test[ \t]*::?(?![=:])/m;
var script = (what, ...lines) => ["set -eo pipefail", SHELL_HELPERS, `echo ${sq(`[openci] auto-detected ${what}`)}`, ...lines, ""].join(`
`);
function packageTestScript(read) {
  const text = read("package.json", MAX_TEXT_BYTES);
  if (text === null)
    return null;
  try {
    const test = JSON.parse(text)?.scripts?.test;
    return typeof test === "string" && test.trim() !== "" && !NPM_DEFAULT_TEST.test(test.trim()) ? test : null;
  } catch {
    return null;
  }
}
var PYTHON_TESTS = `python3 -m venv /root/venv
. /root/venv/bin/activate
pip install -q pytest
if [ -f pyproject.toml ] || [ -f setup.py ] || [ -f setup.cfg ]; then
  pip install -q -e '.[test]' || pip install -q -e '.[tests]' || pip install -q -e . || echo '[openci] note: installing the project failed, running the tests anyway'
fi
for f in requirements*.txt; do
  if [ -f "$f" ]; then pip install -q -r "$f" || echo "[openci] note: pip install -r $f failed"; fi
done
python -m pytest -q`;
function jvmTests(has) {
  const jdk = "openci_need javac default-jdk-headless";
  if (!has("build.gradle") && !has("build.gradle.kts"))
    return { what: "pom.xml: mvn test", lines: [jdk, "openci_need mvn maven", "mvn -B test"] };
  if (has("gradlew"))
    return { what: "Gradle wrapper: gradlew test", lines: [jdk, "bash ./gradlew test --no-daemon"] };
  return { what: "build.gradle: gradle test", lines: [jdk, "openci_need gradle gradle", "gradle test --no-daemon"] };
}
function detectCommand(files, read) {
  const paths = files.map(({ path }) => path);
  const has = (path) => paths.includes(path);
  const hasMatching = (pattern) => paths.some((path) => pattern.test(path) && !VENDORED.test(path));
  if (has("package.json")) {
    const test = packageTestScript(read);
    if (has("bun.lock") || has("bun.lockb")) {
      if (test !== null)
        return { kind: "bun", script: script("package.json test script with bun", "bun install", "bun run test") };
      if (hasMatching(BUN_TEST_FILE))
        return { kind: "bun", script: script("bun test files", "bun install", "bun test") };
    } else if (test !== null) {
      return { kind: "node", script: script("package.json test script with npm", "(npm ci || npm install)", "npm test") };
    }
  }
  if (hasMatching(PYTHON_TEST_FILE))
    return { kind: "python", script: script("python tests: pytest in a virtualenv", PYTHON_TESTS) };
  if (has("Cargo.toml")) {
    const test = has("Cargo.lock") ? "cargo test --locked || cargo test" : "cargo test";
    return { kind: "rust", script: script("Cargo.toml: cargo test", `${rustupInstall()} || exit $?`, test) };
  }
  if (has("build.gradle") || has("build.gradle.kts") || has("pom.xml")) {
    const { what, lines } = jvmTests(has);
    return { kind: "jvm", script: script(what, ...lines) };
  }
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find(has);
  if (makefile && MAKE_TEST_TARGET.test(read(makefile, MAX_TEXT_BYTES) ?? ""))
    return { kind: "make", script: script(`${makefile} test target: make test`, "openci_need make", "make test") };
  if (has("deno.json") || has("deno.jsonc"))
    return { kind: "deno", script: script("deno.json: deno test", `${DENO_INSTALL} || exit $?`, "deno test -A") };
  return null;
}

// runner/src/tree.ts
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "fs";
import { basename, dirname, join, resolve, sep } from "path";
function readTreeText(root, path, maxBytes) {
  const file = join(root, path);
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes)
      return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
function hasTreePath(root, path) {
  try {
    return lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}
function readTreeFileNoFollow(root, path, maxBytes) {
  let fd;
  try {
    const base = realpathSync(root);
    const candidate = resolve(base, path);
    if (candidate !== base && !candidate.startsWith(base + sep))
      return null;
    const real = join(realpathSync(dirname(candidate)), basename(candidate));
    if (real !== base && !real.startsWith(base + sep))
      return null;
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes)
      return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let used = 0;
    for (let got = readSync(fd, buffer, used, maxBytes + 1 - used, null);got > 0; got = readSync(fd, buffer, used, maxBytes + 1 - used, null)) {
      used += got;
      if (used > maxBytes)
        return null;
    }
    return buffer.subarray(0, used).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}
function listTree(root, dir = "") {
  const files = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      try {
        const target = statSync(join(root, path), { throwIfNoEntry: false });
        if (target?.isFile())
          files.push({ path, executable: (target.mode & 73) !== 0 });
      } catch {}
      continue;
    }
    if (entry.isDirectory())
      files.push(...listTree(root, path));
    else
      files.push({ path, executable: (statSync(join(root, path)).mode & 73) !== 0 });
  }
  return files;
}

// runner/src/workflow.ts
import { posix as posix2 } from "path";

// runner/src/shell-words.ts
var KEYWORD = /^(?:then|do|else|elif|if|while|until|time|!|\{|\})$/;
var ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;
function shellCommands(script) {
  const commands = [];
  const frames = [{ close: "", words: [], word: null, quoted: false }];
  let documents = [];
  const endWord = (frame) => {
    if (frame.word !== null && !(frame.words.length === 0 && (KEYWORD.test(frame.word) || ASSIGNMENT.test(frame.word))))
      frame.words.push(frame.word);
    frame.word = null;
  };
  const endCommand = (frame) => {
    endWord(frame);
    if (frame.words.length > 0)
      commands.push(frame.words);
    frame.words = [];
  };
  let i = 0;
  while (i < script.length) {
    const frame = frames.at(-1);
    const ch = script[i];
    const add = (text) => void (frame.word = (frame.word ?? "") + text);
    if (ch === "\\") {
      if (script[i + 1] !== `
`)
        add(script[i + 1] ?? "");
      i += 2;
    } else if (script.startsWith("$((", i)) {
      const end = script.indexOf("))", i);
      add("$");
      i = end < 0 ? script.length : end + 2;
    } else if (script.startsWith("$" + "{", i)) {
      const close = script[i + 2] === "{" ? "}}" : "}";
      const end = script.indexOf(close, i);
      const next = end < 0 ? script.length : end + close.length;
      add(script.slice(i, next));
      i = next;
    } else if (script.startsWith("$(", i) || ch === "`" && frame.close !== "`") {
      add("$");
      frames.push({ close: ch === "$" ? ")" : "`", words: [], word: null, quoted: false });
      i += ch === "$" ? 2 : 1;
    } else if (ch === '"') {
      add("");
      frame.quoted = !frame.quoted;
      i++;
    } else if (ch === frame.close && !frame.quoted) {
      endCommand(frame);
      frames.pop();
      i++;
    } else if (frame.quoted) {
      add(ch);
      i++;
    } else if (ch === "'") {
      const end = script.indexOf("'", i + 1);
      add(script.slice(i + 1, end < 0 ? script.length : end));
      i = end < 0 ? script.length : end + 1;
    } else if (ch === "#" && frame.word === null) {
      const end = script.indexOf(`
`, i);
      i = end < 0 ? script.length : end;
    } else if (script.startsWith("<<<", i)) {
      add("<<<");
      endWord(frame);
      i += 3;
    } else if (script.startsWith("<<", i)) {
      const [all, name] = /^<<-?[ \t]*([^\s;&|<>()]*)/.exec(script.slice(i, i + 200));
      documents.push(name.replace(/["'\\]/g, ""));
      i += all.length;
    } else if (ch === `
`) {
      endCommand(frame);
      i++;
      for (const name of documents) {
        while (i < script.length) {
          const end = script.indexOf(`
`, i);
          const line = script.slice(i, end < 0 ? script.length : end);
          i = end < 0 ? script.length : end + 1;
          if (line.trim() === name)
            break;
        }
      }
      documents = [];
    } else if (ch === "&" && (/[<>]$/.test(frame.word ?? "") || script[i + 1] === ">")) {
      add(ch);
      i++;
    } else if (";&|()".includes(ch)) {
      endCommand(frame);
      if (ch === "(")
        frames.push({ close: ")", words: [], word: null, quoted: false });
      i++;
    } else if (/\s/.test(ch)) {
      endWord(frame);
      i++;
    } else {
      add(ch);
      i++;
    }
  }
  while (frames.length > 0)
    endCommand(frames.pop());
  return commands;
}
var WRAPPER = /^(?:xargs|env|exec|nohup|timeout|nice|command)$/;
function toolWords(words) {
  let result = words;
  if (result[0] === "sudo")
    result = result.slice(1 + result.slice(1).findIndex((word) => !/^-[EnHS]$/.test(word) && !ASSIGNMENT.test(word)));
  if (/^python3?$/.test(result[0] ?? "") && result[1] === "-m")
    result = result.slice(2);
  return result;
}
var PLAIN_OPTION = /^(?:-[yqgUDE]|-qq|-yq|-qy|-yqq|--(?:yes|assume-yes|quiet|global|upgrade|user|locked|force|no-cache|no-cache-dir|no-install-recommends|break-system-packages|cask|frozen-lockfile|immutable|ignore-scripts|no-audit|no-fund|no-package-lock|prefer-offline|save-dev|legacy-peer-deps|require-hashes))$/;
var PACKAGE = /^(?:@[\w-]+\/)?\w[\w+-]*(?:\[[\w,-]+\])?(?:(?:@|[=~!]=|=)(?:latest|[\^~]?\d+(?:\.[\dx*]+)*))?$|^[\w-]+\.[\w.-]+(?:\/[\w.-]+)+@(?:latest|v\d+(?:\.\d+)*)$/;
function isInstallCommand(words) {
  const [tool, ...all] = toolWords(words);
  const rest = all.filter((word, i) => {
    const file = /^(?:-r|--requirement)$/.test(all[i - 1] ?? "") && /^[\w./-]+\.txt$/.test(word);
    return !PLAIN_OPTION.test(word) && !file && !(/^(?:-r|--requirement)$/.test(word) && /\.txt$/.test(all[i + 1] ?? ""));
  });
  const verb = `${tool} ${rest[0]}`;
  const packages = (from) => rest.slice(from).every((word) => PACKAGE.test(word));
  if (INSTALLER.test(verb) || GLOBAL_INSTALLER.test(verb) || /^(?:npm ci|yarn (?:install|add)|apt(?:-get)? (?:update|upgrade)|cargo fetch)$/.test(verb))
    return packages(1);
  if (tool === "go" && rest[0] === "mod" && rest[1] === "download")
    return packages(2);
  return tool === "rustup" && /^(?:toolchain install|component add|target add)$/.test(`${rest[0]} ${rest[1]}`) && packages(2);
}
var named = (word) => word.slice(word.lastIndexOf("/") + 1);
var SUDO_OPTION = /^(?:-[EnHS]+|--(?:preserve-env(?:=.*)?|non-interactive|set-home|stdin|(?:user|group)=root))$/;
var SUDO = /^(?:\/usr\/bin\/)?sudo$/;
function needsRealSudo(script) {
  const unknown = (args) => {
    let i = 0;
    while (i < args.length && (SUDO_OPTION.test(args[i]) || /^(?:-[ug]|--(?:user|group))$/.test(args[i]))) {
      if (!SUDO_OPTION.test(args[i]) && args[++i] !== "root")
        return true;
      i++;
    }
    return args[i] !== "--" && args[i]?.startsWith("-") === true;
  };
  return shellCommands(script).some((words) => {
    const [command, ...rest] = words;
    if (SUDO.test(command))
      return unknown(rest);
    if (command.endsWith("/sudo"))
      return true;
    if (WRAPPER.test(command)) {
      if (command === "command" && /^-[vV]$/.test(rest[0] ?? ""))
        return false;
      const at = rest.findIndex((word) => !/^(?:-.*|\d+\w?|\{\})$/.test(word) && !ASSIGNMENT.test(word));
      return SUDO.test(rest[at] ?? "") ? unknown(rest.slice(at + 1)) : rest[at]?.endsWith("/sudo") === true;
    }
    const inner = /^(?:ba|da)?sh$/.test(named(command)) ? rest[rest.findIndex((word) => /^-[a-z]*c$/.test(word)) + 1] : undefined;
    return inner !== undefined && rest.some((word) => /^-[a-z]*c$/.test(word)) && needsRealSudo(inner);
  });
}
var INSTALLER = /^(?:apt-get|apt|dnf|microdnf|yum|brew|snap|choco|conda|mamba|pipx|pip3?|gem|cargo|go) install$|^apk add$/;
var GLOBAL_INSTALLER = /^(?:npm|pnpm|bun) (?:install|i|add)$/;
var BARE_OPTION = /^(?:-[yqgU]|-qq|-yq|-qy|-yqq|--(?:yes|assume-yes|quiet|global|upgrade|user|locked|force|no-cache|no-cache-dir|no-install-recommends|break-system-packages|cask))$|^--[\w-]+=/;
function installedPrograms(script) {
  return shellCommands(script).flatMap((command) => {
    const [tool, ...rest] = toolWords(command);
    const at = rest.findIndex((word) => !BARE_OPTION.test(word));
    const verb = `${tool} ${rest[at]}`;
    if (!INSTALLER.test(verb) && !(GLOBAL_INSTALLER.test(verb) && rest.some((word) => word === "-g" || word === "--global")))
      return [];
    const packages = rest.slice(at + 1).filter((word, i, all) => !/^-|[<>]/.test(word) && (i === 0 || BARE_OPTION.test(all[i - 1]) || !/^-|[<>]$/.test(all[i - 1])));
    return packages.flatMap((word) => {
      const name = word.replace(/(?:@|==|=).*$/, "");
      if (tool === "go")
        return /^[\w-]+\.[\w.-]+\//.test(name) ? [named(name)] : [];
      if (name === "protobuf-compiler")
        return ["protoc"];
      return /^[\w.+-]+$/.test(name) && !name.startsWith(".") ? [name] : [];
    });
  });
}

// runner/src/delivery.ts
var NEVER_SENDS = "publishes or deploys, which OpenCI never does";
var ONLY_TEXT = /^(?:echo|printf|grep|egrep|rg|sed|awk|jq|test|\[|\[\[|which|type|man|cat|ls|cp|mv|rm|mkdir|chmod|apt|apt-get|apk|brew|pip3?|pipx?|shellcheck|openci_\w+)$/;
var STARTS = /^(?:sudo|doas|env|command|exec|builtin|time|timeout|nohup|nice|ionice|stdbuf|setsid|xargs|parallel|retry|xvfb-run|npx|bunx|pnpx|uvx|pipx|uv|poetry|pipenv|pdm|hatch|rye|bundle|dotenv|cross-env|mise|nix|nix-shell|direnv|conda|micromamba|npm|pnpm|yarn|bun|deno|corepack|docker|podman)$/;
var STARTS_WITH = /^(?:-.*|\w+=.*|\d+\w?|run|exec|x|dlx|shell|develop|tool)$/;
var SHELL = /^(?:ba|z|da|k|a)?sh$/;
var RUNS_TEXT = /^(?:(?:ba|z|da|k|a)?sh|eval|su|nix|nix-shell|xargs|concurrently|docker|podman)$/;
var RUNS_FILE = /^(?:(?:ba|z|da|k|a)?sh|source|\.|python(?:3(?:\.\d+)?)?|node|bun|deno|tsx|ts-node|ruby|perl|php|pwsh)$/;
var RUNS_TASKS = /^(?:make|gmake|just|task|rake|gulp|grunt|nx|turbo|mage|invoke|inv|ant|composer|poe|nox|tox|hatch|pdm|deno)$/;
var PACKAGE_MANAGER = /^(?:npm|pnpm|yarn|bun)$/;
var DRY_RUN = /^--(?:dry-?run|just-print|no-publish|skip-publish|snapshot|noop|no-push)(?:=(?!false|none|never).*)?$|^--(?:skip=publish|publish=never|push=false|help|version)$/;
var SHORT_DRY_RUN = /^(?:git|make|gmake|cargo|rsync)$/;
var SENDING_NAME = /(?:^|[^a-z])(?:un)?(?:deploy|publish)(?!ed|er|ment|able|ing)|(?:^|[^a-z])(?:push|semantic-release|gh-pages)(?:$|[^a-z])/i;
var RELEASE_NAME = /(?:^|[^a-z])release(?!d|s\b)/i;
var RELEASE_FILE = /^(?:(?:do|make|run|create|push|upload|cut)[-_])?release(?:\.\w+)?$/i;
var SENDS_AND = /(?:deploy|publish|release|push)[-_: ]?(?:and|n|then)[-_: ]|[-_: ](?:and|n|then)[-_: ]?(?:deploy|publish|release|push)/i;
var STAYS = /(?<!la|at|con)test(?!net|flight|[-_ ]?pypi)|spec\b|check|lint|valid|verif|dry|local|build|prepare|pre-?push|note|changelog|install|policy|report|status|config|guard|diff|mock|smoke|audit/i;
var TEST_DIRECTORY = /(?:^|\/)(?:tests?|specs?|__tests__|e2e|fixtures)\//;
var READS = /^(?:-h|(?:--)?(?:help|version|check|verify|validate|lint|test|list|print|show|status|plan|build|prepare|notes?)|get)(?:$|[-_=])/;
var nameOf = (word) => word.slice(word.lastIndexOf("/") + 1);
var plainWords = (words) => words.filter((word) => !word.startsWith("-") && !/^\w+=/.test(word));
var nameSends = (name, release) => SENDS_AND.test(name) || (SENDING_NAME.test(name) || release && RELEASE_NAME.test(name)) && !STAYS.test(name);
var fileSends = (path, args) => !/\s/.test(path) && !TEST_DIRECTORY.test(path) && !READS.test(args[0] ?? "") && (nameSends(nameOf(path), false) || RELEASE_FILE.test(nameOf(path)));
var ALWAYS = /^(?:semantic-release|release-it|release-please|gh-pages|ghp-import|surge|ansible-playbook|sftp|ftp|lftp|sendmail|dput|opam-publish)$/;
var SENDS = {
  npm: /^(?:(?:stage )?publish|unpublish|deprecate|dist-tag (?:add|rm)|owner (?:add|rm)|access (?:grant|revoke|set))\b/,
  twine: /^upload\b/,
  poetry: /^publish\b/,
  uv: /^publish\b/,
  flit: /^publish\b/,
  hatch: /^publish\b/,
  pdm: /^publish\b/,
  rye: /^publish\b/,
  cargo: /^(?:publish|yank|(?:ws|workspaces) publish)\b/,
  gem: /^(?:push|yank)\b/,
  rake: /^release\b/,
  changeset: /^publish\b/,
  lerna: /^(?:publish|version)\b/,
  nx: /^release\b/,
  jsr: /^publish\b/,
  deno: /^(?:publish|deploy)\b/,
  dotnet: /^nuget (?:push|delete)\b/,
  nuget: /^(?:push|delete)\b/,
  choco: /^push\b/,
  conan: /^upload\b/,
  luarocks: /^upload\b/,
  mix: /^hex\.publish\b/,
  dart: /^pub publish\b/,
  flutter: /^pub publish\b/,
  cabal: /^upload\b/,
  pod: /^(?:trunk|repo) push\b/,
  lein: /^deploy\b/,
  mvn: /(?:^|[\s:])(?:deploy|perform|site-deploy)\b/,
  mvnw: /(?:^|[\s:])(?:deploy|perform|site-deploy)\b/,
  sbt: /\b(?:publish(?!Local|M2)\w*|sonatype\w*|ci-release)\b/,
  vsce: /^(?:un)?publish\b/,
  ovsx: /^publish\b/,
  "web-ext": /^sign\b/,
  snapcraft: /^(?:push|upload|release|promote)\b/,
  "copr-cli": /^build/,
  anaconda: /^upload\b/,
  hf: /^upload\b/,
  "huggingface-cli": /^upload\b/,
  goreleaser: /^(?:release|publish|continue)\b/,
  "python-semantic-release": /^(?:publish|version)\b/,
  xcrun: /^(?:altool|notarytool)\b/,
  eas: /^(?:submit|update)\b/,
  fastlane: /\b(?:release|deploy|beta|upload\w*|supply|pilot|deliver)\b/,
  docker: /^(?:(?:image |manifest )?push|compose (?:\S+ )?push|buildx imagetools create|stack deploy|service update)\b/,
  podman: /^(?:image |manifest )?push\b/,
  buildah: /^push\b/,
  crane: /^(?:push|copy|cp|tag|append|mutate)\b/,
  oras: /^(?:push|copy|cp|attach)\b/,
  skopeo: /^(?:copy|sync|delete)\b/,
  cosign: /^(?:sign|attest|attach|upload)\b/,
  "docker-compose": /^(?:\S+ )?push\b/,
  helm: /^(?:push|install|upgrade|uninstall|rollback)\b/,
  helmfile: /^(?:apply|sync|destroy)\b/,
  kubectl: /\b(?:apply|create|delete|replace|patch|scale|rollout restart|set image)\b/,
  oc: /\b(?:apply|create|delete|replace|patch|start-build|new-app)\b/,
  argocd: /\bsync\b/,
  terraform: /^(?:apply|destroy)\b/,
  tofu: /^(?:apply|destroy)\b/,
  terragrunt: /\b(?:apply|destroy)\b/,
  pulumi: /^(?:up|destroy)\b/,
  cdk: /^(?:deploy|destroy|bootstrap)\b/,
  cdktf: /^(?:deploy|destroy)\b/,
  sam: /^(?:deploy|delete|sync|publish)\b/,
  serverless: /^(?:deploy|remove)\b/,
  sls: /^(?:deploy|remove)\b/,
  sst: /^(?:deploy|remove)\b/,
  aws: /^(?:\S+ )+(?:create|update|put|delete|deploy|publish|start|run|invoke|send|upload|terminate|stop|modify)(?:-[\w-]+)?(?: |$)|^s3 (?:rm|mb|rb)\b/,
  gcloud: /\b(?:deploy|submit|create|update|delete|publish|upload|import)\b/,
  az: /\b(?:deploy|create|update|delete|upload|upload-batch|publish)\b/,
  vercel: /^(?:deploy|promote|rollback|rolling-release|alias)\b|^$/,
  netlify: /^deploy\b/,
  wrangler: /^(?:deploy|publish|(?:pages|versions) deploy|r2 object put|secret put)\b/,
  firebase: /^(?:deploy|hosting:\S+|appdistribution:\S+)/,
  flyctl: /^deploy\b/,
  fly: /^deploy\b/,
  heroku: /^container:(?:push|release)/,
  railway: /^(?:up|deploy|redeploy)\b/,
  eb: /^deploy\b/,
  doctl: /\bcreate-deployment\b/,
  cf: /^push\b/,
  kamal: /^(?:deploy|redeploy|setup)\b/,
  ng: /^deploy\b/,
  clasp: /^(?:push|deploy)\b/,
  modal: /^deploy\b/,
  mkdocs: /^gh-deploy\b/,
  quarto: /^publish\b/,
  gh: /^(?:release (?:create|upload|edit|delete|delete-asset)|(?:pr|issue) (?:create|comment|edit|close|merge|review|reopen|ready|delete|lock)|workflow (?:run|enable|disable)|run (?:rerun|cancel|delete)|repo (?:create|sync|edit|delete|fork|rename|archive)|gist (?:create|edit|delete)|label (?:create|edit|delete|clone)|(?:secret|variable) (?:set|delete)|(?:actions-)?cache delete)\b/,
  glab: /^(?:release|mr|issue) (?:create|upload|update|note|merge)\b/
};
var LOCAL_ADDRESS = /(?:^|\/\/|@)(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|host\.docker\.internal)(?=[:/]|$)|^https?:\/\/[\w-]+(?=[:/]|$)/;
var LOCAL_IN_TEXT = /\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b|--resolve\b/;
var REMOTE_FILE = /^(?:s3|gs|rsync|ssh|sftp):\/\/|^(?![./])[^/\s]+:/;
function withoutValued(args, valued) {
  return plainWords(args.filter((_, i) => !valued.test(args[i - 1] ?? "")));
}
function gitVerb(args) {
  let i = 0;
  while (args[i]?.startsWith("-"))
    i += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[i]) ? 2 : 1;
  return args.slice(i);
}
function gitSends(args) {
  const [verb, ...rest] = gitVerb(args);
  const plain = withoutValued(rest, /^(?:-o|--push-option|--repo|--receive-pack)$/);
  if (verb === "push")
    return !/^(?:\.{0,2}\/|file:\/\/)/.test(plain[0] ?? "");
  return verb === "send-email" || verb === "svn" && plain[0] === "dcommit" || /^(?:subtree|lfs|flow)$/.test(verb ?? "") && plain.some((word) => /^(?:push|publish)$/.test(word));
}
function requestSends(program, args) {
  const addresses = args.filter((word) => /^https?:\/\//.test(word));
  if (addresses.length > 0 ? addresses.every((word) => LOCAL_ADDRESS.test(word)) : args.some((word) => LOCAL_ADDRESS.test(word)))
    return false;
  const method = (args.map((word, i) => /^(?:-X|--request=|--method=)(\w+)$/.exec(word)?.[1] ?? (/^(?:-\w*X|--request|--method)$/.test(args[i - 1] ?? "") ? word : "")).findLast((word) => word !== "") ?? "").toUpperCase();
  if (method !== "")
    return !/^(?:GET|HEAD|OPTIONS)$/.test(method);
  if (program === "wget")
    return args.some((word) => /^--(?:post|body)-(?:data|file)/.test(word));
  return args.some((word) => /^(?:-[a-zA-Z]*[dFT]|--(?:data(?:-\w+)*|json|form(?:-string)?|upload-file)(?:=.*)?)$|^-[dFT]./.test(word)) && !args.some((word) => /^(?:-\w*G|--get)$/.test(word));
}
function ghSends(args) {
  if (args[0] !== "api")
    return SENDS.gh.test(withoutValued(args, /^(?:-R|--repo)$/).join(" "));
  if (args.includes("graphql"))
    return args.some((word) => /\bmutation\b/.test(word));
  const method = args.map((word, i) => /^(?:-X|--method=)(\w+)$/.exec(word)?.[1] ?? (/^(?:-X|--method)$/.test(args[i - 1] ?? "") ? word : "")).find((word) => word !== "");
  return method === undefined ? args.some((word) => /^(?:-f|-F|--field|--raw-field|--input)/.test(word)) : !/^(?:GET|HEAD)$/i.test(method);
}
var AWS_BARE_OPTION = /^--(?:no-[\w-]+|dryrun|quiet|follow-symlinks|only-show-errors|progress-multiline|ignore-glacier-warnings|force-glacier-transfer|recursive|size-only|exact-timestamps|delete|validate-same-s3-paths|debug|cli-auto-prompt|help)$/;
function awsSides(args) {
  const sides = [];
  for (let i = 0;i < args.length; i++) {
    const word = args[i];
    if (word === "-" || !word.startsWith("-"))
      sides.push(word);
    else if (/^--sse(?:-c|-c-copy-source)?$/.test(word))
      i += /^(?:AES256|aws:kms(?::dsse)?)$/.test(args[i + 1] ?? "") ? 1 : 0;
    else if (word.startsWith("--") && !word.includes("=") && !AWS_BARE_OPTION.test(word))
      i++;
  }
  return sides.slice(0, 2);
}
function copySends(args, bucket, sides = withoutValued(args, /^(?:-e|-i|-o|-P|-F|--exclude|--include|--rsh|--profile|--region|--acl|--cache-control)$/).slice(-2)) {
  const [source = "", target = ""] = sides;
  if (bucket && target.startsWith("$"))
    return !source.startsWith("$") && !REMOTE_FILE.test(source);
  return REMOTE_FILE.test(target) && !LOCAL_ADDRESS.test(target);
}
function packageManagerSends(program, args, depth) {
  const all = withoutValued(args, program === "pnpm" ? /^(?:-F|-C|--filter|--dir|--registry|--tag|--access|--otp)$/ : /^(?:-w|--workspace|--prefix|--cwd|--registry|--tag|--access|--otp)$/);
  const berry = all[0] === "workspaces" ? all.findIndex((word) => word === "npm" || word === "run") : -1;
  const words = all[0] === "workspace" ? all.slice(2) : berry > 0 ? all.slice(berry) : all;
  const [verb = "", next = ""] = words;
  if (SENDS.npm.test(words.join(" ")) || verb === "npm" && next === "publish")
    return program !== "bun" || verb === "publish";
  if (/^(?:exec|x|dlx)$/.test(verb))
    return words.length > 1 && commandSends(words.slice(1), depth + 1);
  const task = /^(?:run|run-script)$/.test(verb) ? words.slice(1) : program === "npm" ? [] : words;
  if (task[0] === undefined || /^(?:test|t|install|i|ci|add|remove|create|view|info|pack|why|list|audit|cache|config|set|init|link|build)$/.test(task[0]))
    return false;
  return task[0].includes("/") || /\.[cm]?[jt]sx?$/.test(task[0]) ? fileSends(task[0], task.slice(1)) : nameSends(task[0], true) || commandSends(task, depth + 1);
}
function programSends(words, depth, sure) {
  const path = words[0];
  const program = nameOf(path).replace(/(?<=.)@[^@]*$/, "");
  const args = program === "cargo" && words[1]?.startsWith("+") ? words.slice(2) : words.slice(1);
  if (args.some((word) => DRY_RUN.test(word) || word === "-n" && SHORT_DRY_RUN.test(program)))
    return false;
  const installed = !path.includes("/") || /^(?:\/|~|\$)|(?:^|\/)(?:node_modules\/\.bin|venv\/bin)\//.test(path);
  if (sure && installed && ALWAYS.test(program))
    return true;
  if (program === "git")
    return gitSends(args);
  if (program === "gh")
    return ghSends(args);
  if (/^(?:curl|wget)$/.test(program))
    return requestSends(program, args);
  if (/^(?:rsync|scp)$/.test(program))
    return copySends(args, false);
  if (program === "ssh")
    return !args.some((word) => /^-V$|^git@(?:github|gitlab)\.com$/.test(word) || LOCAL_ADDRESS.test(word));
  if (args.some((word) => LOCAL_ADDRESS.test(word.replace(/^--[\w-]+=/, ""))))
    return false;
  const plain = plainWords(args);
  if (/^(?:aws|gsutil)$/.test(program) || program === "gcloud" && plain[0] === "storage") {
    const copy = args.findIndex((word) => /^(?:cp|sync|mv|rsync)$/.test(word));
    const rest = args.slice(copy + 1);
    if (copy >= 0)
      return copySends(rest, true, program === "aws" ? awsSides(rest) : undefined);
  }
  if (/^(?:docker|podman|buildctl)$/.test(program) && args.some((word) => /^--push(?:=true)?$|\btype=registry\b|\bpush=true\b/.test(word)))
    return true;
  if (args.some((word, i) => /^--publish=(?:always|onTag|onTagOrDraft)$/.test(word) || /^(?:--publish|-p)$/.test(args[i - 1] ?? "") && /^(?:always|onTag|onTagOrDraft)$/.test(word)))
    return true;
  if (/^gradlew?$/.test(program))
    return plain.some((task) => /(?:^|:)(?:publish|upload|release|deploy|closeAndRelease|appDistributionUpload)/i.test(task) && !/local|test|check|build|notes|dependenc|releaseUnit/i.test(task));
  if (PACKAGE_MANAGER.test(program))
    return packageManagerSends(program, args, depth);
  if (/^python(?:3(?:\.\d+)?)?$/.test(program)) {
    if (args[0] === "-m")
      return args[1] !== undefined && programSends(args.slice(1), depth, true);
    if (nameOf(args[0] ?? "") === "setup.py" && args.some((word) => word === "upload" || word === "register"))
      return true;
  }
  if (Object.hasOwn(SENDS, program) && SENDS[program].test(plain.join(" ")))
    return true;
  if (program === "cargo" && /^(?:release|smart-release)$/.test(plain[0] ?? ""))
    return args.some((word) => /^(?:-x|-e|--execute)$/.test(word));
  if ((path.includes("/") || /\.(?:sh|bash|py|rb|pl|[cm]?[jt]s|ps1)$/.test(program)) && !STARTS.test(program) && fileSends(path, args))
    return true;
  const readsOnly = args.some((word) => SHELL.test(program) && /^-[a-z]*n[a-z]*$/.test(word) || word === "--check" || word === "--test");
  if (RUNS_FILE.test(program) && !readsOnly) {
    const at = args.findIndex((word) => !word.startsWith("-") && !(program === "deno" && word === "run") && !(SHELL.test(program) && word === "pipefail"));
    if (at >= 0 && /[./]/.test(args[at]) && fileSends(args[at], args.slice(at + 1)))
      return true;
  }
  return RUNS_TASKS.test(program) && plain.some((task) => nameSends(task, program === "rake"));
}
var MAX_DEPTH = 4;
var MAX_WORDS = 120;
var INSTALLS = /^(?:install|add|i|remove|uninstall|update|upgrade)$/;
function commandSends(command, depth) {
  const words = command.slice(0, MAX_WORDS);
  const program = nameOf(words[0]);
  if (depth > MAX_DEPTH)
    return false;
  if (program === "find") {
    const at = words.findIndex((word) => /^-(?:exec|execdir|ok)$/.test(word));
    return at >= 0 && words[at + 1] !== undefined && commandSends(words.slice(at + 1), depth + 1);
  }
  if (ONLY_TEXT.test(program))
    return false;
  if (programSends(words, depth, true))
    return true;
  if (STARTS.test(program) && !PACKAGE_MANAGER.test(program)) {
    const installs = words.findIndex((word) => INSTALLS.test(word));
    const started = installs < 0 ? words : words.slice(0, installs);
    const first = started.findIndex((word, i) => i > 0 && !STARTS_WITH.test(word));
    if (first > 0 && commandSends(words.slice(first), depth + 1))
      return true;
    if (first > 0 && started.some((word, i) => i > first && (word === "git" || PACKAGE_MANAGER.test(word) || Object.hasOwn(SENDS, nameOf(word))) && programSends(words.slice(i), depth, false)))
      return true;
  }
  return RUNS_TEXT.test(program) && words.slice(1).some((word) => /\s/.test(word) && textSends(word, {}, depth + 1).sends);
}
var TESTS = /(?<!la|at|con)test|spec\b|jest|mocha|\b[tn]ox\b|cypress|playwright|e2e|check\b|lint|clippy|mypy|\btsc\b|verify\b/i;
var CARRIES = /^(?:git|cd|export|set|exit|cat|ls|cp|mv|rm|ln|touch|chmod|mkdir|tar|zip|unzip|date|sleep|docker|podman|aws|gcloud|az|gh|curl|wget|ssh|ssh-keyscan|ssh-add|scp|rsync|sha256sum|shasum|gpg|tee)$/;
var isTest = (words) => !ONLY_TEXT.test(nameOf(words[0])) && !CARRIES.test(nameOf(words[0])) && !isInstallCommand(words) && TESTS.test(words.slice(0, 5).join(" "));
var testsToo = (words) => RUNS_TEXT.test(nameOf(words[0])) || RUNS_TASKS.test(nameOf(words[0])) || /^(?:gradlew?|mvnw?|sbt)$/.test(nameOf(words[0])) ? isTest(plainWords(words)) : words.some((word) => SENDS_AND.test(word) && TESTS.test(word));
function shellDocuments(text) {
  const documents = [];
  const lines = text.split(`
`);
  for (let i = 0;i < lines.length; i++) {
    const at = lines[i].indexOf("<<");
    const name = at < 0 ? undefined : /^<<-?[ \t]*["'\\]?(\w+)/.exec(lines[i].slice(at, at + 200))?.[1];
    if (name === undefined)
      continue;
    const start = i + 1;
    while (++i < lines.length && lines[i].trim() !== name)
      ;
    if (/(?:^|[\s;|&(])(?:ba|z|da)?sh(?:\s|$)/.test(lines[start - 1].slice(0, at)))
      documents.push(lines.slice(start, i).join(`
`));
  }
  return documents;
}
var VARIABLE = /\$(?:\{(\w+)\}|(\w+))/g;
function filledCommands(text, env) {
  const value = (word) => word.includes("$") ? word.replace(VARIABLE, (all, braced, bare) => env[braced ?? bare] ?? all) : word;
  return shellCommands(text).map((words) => {
    const known = words.map(value);
    return known[0] === words[0] ? known : [...known[0].trim().split(/\s+/), ...known.slice(1)];
  });
}
function textSends(text, env, depth) {
  if (depth > MAX_DEPTH)
    return { sends: false, tests: false };
  const commands = filledCommands(text, env);
  const here = LOCAL_IN_TEXT.test(text);
  const isRequest = (words) => /^(?:curl|wget)$/.test(nameOf(words[0]));
  const sending = commands.filter((words) => words[0] !== "" && commandSends(words, depth) && !(here && isRequest(words) && !words.some((word) => /^https?:\/\/[\w-]+\./.test(word))));
  const sent = new Set(sending);
  const tests = commands.some((words) => words[0] !== "" && (sent.has(words) ? testsToo(words) : isTest(words)));
  const sends = sending.some((words) => !(tests && isRequest(words))) || shellDocuments(text).some((document) => textSends(document, env, depth + 1).sends);
  return { sends, tests };
}
var MAX_CHARS = 72 * 1024;
function deliveryOf(run, env) {
  if (run.length > MAX_CHARS)
    return "none";
  const { sends, tests } = textSends(run, env, 0);
  return !sends ? "none" : tests ? "with-tests" : "only";
}
var runsTests = (run, env) => filledCommands(run, env).some(isTest);
var onlyCarries = (run, env) => filledCommands(run, env).every((words) => /^(?:echo|printf|true|:)$/.test(words[0]) || CARRIES.test(words[0]) && !(words[0] === "git" && /^(?:diff|status|fsck)$/.test(gitVerb(words.slice(1))[0] ?? "")) && !(words[0] === "docker" && /^(?:build|buildx|run|compose)$/.test(words[1] ?? "")) || isInstallCommand(words));
function pushedRefs(run) {
  return shellCommands(run).flatMap((words) => {
    const [verb, ...rest] = words[0] === "git" ? gitVerb(words.slice(1)) : [];
    if (verb !== "push" || rest.some((word) => /^(?:-d|--delete|--mirror|--prune)$/.test(word)))
      return [];
    return withoutValued(rest, /^(?:-o|--push-option|--repo|--receive-pack)$/).slice(1).flatMap((ref) => {
      const name = refName(ref.replace(/^\+/, "").replace(/^[^:]+:/, ""));
      return /^[\w./-]+$/.test(name) && name !== "HEAD" ? [name] : [];
    });
  });
}
var refName = (ref) => ref.replace(/^refs\/(?:heads|tags)\//, "");
var SENDING_ACTION = /(?:^|[^a-z])(?:deploy|publish|releaser?|gh-pages|push|git-auto-commit|create-pull-request|wrangler-action|vercel-action|scp-action|ssh-action)(?:$|[^a-z])|^changesets\/action$/i;
var READING_ACTION = /(?:^|[^a-z])(?:get|latest|fetch|download(?:er)?|find|check|read|list|info|wait|notes?|version|setup|install|test|verify|validate|lint)(?:$|[^a-z])/i;
function actionSends(uses, push) {
  const action = uses.split("@")[0];
  if (action.endsWith("/build-push-action"))
    return push !== undefined && !/^(?:false)?$/i.test(push.trim());
  return SENDING_ACTION.test(action) && !READING_ACTION.test(action.slice(action.indexOf("/") + 1));
}

// runner/src/expression.ts
class ExpressionError extends Error {
}
var UNKNOWN = /* @__PURE__ */ Symbol("unknown");
var NO_HIT = /* @__PURE__ */ Symbol("no hit");

class UnknownName {
  standsFor;
  constructor(standsFor) {
    this.standsFor = standsFor;
  }
}
var SECRET_REFERENCE = /\bsecrets\b|\bgithub\.token\b/;
function withoutQuotedLiterals(source) {
  let result = "";
  for (let i = 0;i < source.length; ) {
    const quote = source[i];
    if (quote !== "'" && quote !== '"') {
      result += quote;
      i++;
      continue;
    }
    let j = i + 1;
    let closed = false;
    while (j < source.length) {
      if (quote === "'" && source[j] === "'" && source[j + 1] === "'") {
        j += 2;
        continue;
      }
      if (quote === '"' && source[j] === "\\" && j + 1 < source.length) {
        j += 2;
        continue;
      }
      if (source[j] === quote) {
        closed = true;
        j++;
        break;
      }
      j++;
    }
    if (!closed) {
      result += source.slice(i);
      break;
    }
    result += " ";
    i = j;
  }
  return result;
}
var referencesSecretCode = (source) => SECRET_REFERENCE.test(withoutQuotedLiterals(source));
var OPERATORS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "!", "(", ")", "[", "]", ",", ".", "*"];
var KEYWORDS = { true: true, false: false, null: null };
function* templates(text) {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("${{", index);
    if (start === -1)
      return;
    let i = start + 3;
    let inString = false;
    let close = -1;
    for (;i < text.length; i++) {
      const ch = text[i];
      if (ch === "'") {
        if (inString && text[i + 1] === "'")
          i++;
        else
          inString = !inString;
      } else if (!inString && ch === "}" && text[i + 1] === "}") {
        close = i;
        break;
      }
    }
    if (close < 0)
      close = text.indexOf("}}", start + 3);
    if (close < 0)
      return;
    yield { start, end: close + 2, source: text.slice(start + 3, close) };
    index = close + 2;
  }
}
function replaceTemplates(text, replace) {
  let result = "";
  let last = 0;
  for (const template of templates(text)) {
    result += text.slice(last, template.start) + replace(template.source);
    last = template.end;
  }
  return result + text.slice(last);
}
var templateSources = (text) => [...templates(text)].map((template) => template.source);
var referencesSecrets = (text) => {
  for (const template of templates(text)) {
    if (referencesSecretCode(template.source))
      return true;
  }
  return false;
};
var stringify = (value) => value instanceof UnknownName ? value.standsFor : value === null || value === UNKNOWN ? "" : typeof value === "number" ? numberText(value) : String(value);
function tokenize(source) {
  const tokens = [];
  for (let i = 0;i < source.length; ) {
    const rest = source.slice(i);
    const ch = rest[0];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'") {
      let end = 1;
      for (;end < rest.length; end++) {
        if (rest[end] === "'") {
          if (rest[end + 1] === "'")
            end++;
          else
            break;
        }
      }
      if (end >= rest.length)
        throw new ExpressionError("unterminated string");
      tokens.push(rest.slice(0, end + 1));
      i += end + 1;
      continue;
    }
    const word = /^(?:-?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|[A-Za-z_][A-Za-z0-9_-]*)/.exec(rest);
    if (word) {
      tokens.push(word[0]);
      i += word[0].length;
      continue;
    }
    const op = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (!op)
      throw new ExpressionError(`unexpected character ${ch}`);
    tokens.push(op);
    i += op.length;
  }
  return tokens;
}

class ExpressionParser {
  tokens;
  pos = 0;
  constructor(tokens) {
    this.tokens = tokens;
  }
  parse() {
    const node = this.binary(0);
    if (this.pos < this.tokens.length)
      throw new ExpressionError(`unexpected token ${this.tokens[this.pos]}`);
    return node;
  }
  static LEVELS = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="]];
  binary(level) {
    if (level >= ExpressionParser.LEVELS.length)
      return this.unary();
    let left = this.binary(level + 1);
    for (;; ) {
      const op = this.tokens[this.pos];
      if (op === undefined || !ExpressionParser.LEVELS[level].includes(op))
        return left;
      this.pos++;
      left = { kind: "binary", op, left, right: this.binary(level + 1) };
    }
  }
  unary() {
    if (this.tokens[this.pos] === "!") {
      this.pos++;
      return { kind: "not", operand: this.unary() };
    }
    return this.primary();
  }
  expect(token) {
    if (this.tokens[this.pos++] !== token)
      throw new ExpressionError(`expected ${token}`);
  }
  primary() {
    const token = this.tokens[this.pos++];
    if (token === undefined)
      throw new ExpressionError("unexpected end");
    if (token === "(") {
      const inner = this.binary(0);
      this.expect(")");
      return inner;
    }
    if (token.startsWith("'"))
      return { kind: "literal", value: token.slice(1, -1).replaceAll("''", "'") };
    if (/^-?\d/.test(token)) {
      const negative = token.startsWith("-");
      const value = Number(negative ? token.slice(1) : token);
      if (Number.isNaN(value))
        throw new ExpressionError(`invalid number ${token}`);
      return { kind: "literal", value: negative ? -value : value };
    }
    if (!/^[A-Za-z_]/.test(token))
      throw new ExpressionError(`unexpected token ${token}`);
    if (Object.hasOwn(KEYWORDS, token))
      return { kind: "literal", value: KEYWORDS[token] };
    if (this.tokens[this.pos] === "(") {
      this.pos++;
      const args = [];
      while (this.tokens[this.pos] !== ")") {
        args.push(this.binary(0));
        if (this.tokens[this.pos] === ",")
          this.pos++;
        else if (this.tokens[this.pos] !== ")")
          throw new ExpressionError("expected , or )");
      }
      this.pos++;
      return { kind: "call", name: token.toLowerCase(), args };
    }
    const path = [token];
    for (;; ) {
      const next = this.tokens[this.pos];
      if (next === ".") {
        this.pos++;
        const part = this.tokens[this.pos++];
        if (part === "*")
          path.push({ kind: "literal", value: UNKNOWN });
        else if (part !== undefined && /^[A-Za-z_0-9]/.test(part))
          path.push(part);
        else
          throw new ExpressionError("bad property name");
      } else if (next === "[") {
        this.pos++;
        path.push(this.binary(0));
        this.expect("]");
      } else
        return { kind: "context", path };
    }
  }
}
var truthy = (value) => !(value === null || value === false || value === "" || value === 0 || Number.isNaN(value));
var looseText = (value) => (value === null ? "" : typeof value === "number" ? numberText(value) : String(value)).toLowerCase();
function numberText(value) {
  if (!Number.isFinite(value))
    return String(value);
  if (Object.is(value, -0))
    return "-0";
  const [digits, power] = value.toExponential(14).split("e");
  const exponent = Number(power);
  const short = (text) => text.includes(".") ? text.replace(/\.?0+$/, "") : text;
  if (exponent > -5 && exponent < 15)
    return short(value.toPrecision(15));
  return `${short(digits)}E${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}
function parseNumber(value) {
  const text = value.trim();
  if (text === "")
    return 0;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
    return Number(text);
  if (text.startsWith("0x") && /^[0-9a-fA-F]{1,8}$/.test(text.slice(2))) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return parsed > 2147483647 ? parsed - 4294967296 : parsed;
  }
  if (text.startsWith("0o") && /^[0-7]+$/.test(text.slice(2))) {
    const parsed = Number.parseInt(text.slice(2), 8);
    return parsed <= 2147483647 ? parsed : Number.NaN;
  }
  if (text === "Infinity")
    return Number.POSITIVE_INFINITY;
  if (text === "-Infinity")
    return Number.NEGATIVE_INFINITY;
  return Number.NaN;
}
function toNumber(value) {
  if (value === null)
    return 0;
  if (typeof value === "boolean")
    return value ? 1 : 0;
  return typeof value === "number" ? value : parseNumber(value);
}
function looseEqual(left, right) {
  if (typeof left === "string" && typeof right === "string")
    return left.toLowerCase() === right.toLowerCase();
  return toNumber(left) === toNumber(right);
}
function compare(op, left, right) {
  if (op === "==")
    return looseEqual(left, right);
  if (op === "!=")
    return !looseEqual(left, right);
  const a = Number(left);
  const b = Number(right);
  return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
}
function call(name, args) {
  switch (name) {
    case "success":
    case "always":
      return true;
    case "cancelled":
    case "failure":
      return false;
    case "contains":
    case "startswith":
    case "endswith": {
      const [haystack, needle] = args;
      if (haystack === undefined || needle === undefined || haystack === UNKNOWN || needle === UNKNOWN)
        return UNKNOWN;
      const text = looseText(haystack);
      const part = looseText(needle);
      return name === "contains" ? text.includes(part) : name === "startswith" ? text.startsWith(part) : text.endsWith(part);
    }
    default:
      return UNKNOWN;
  }
}
function comparedWithHit(node, lookup) {
  if (node.op !== "==" && node.op !== "!=")
    return null;
  const isHit = ([value, other]) => {
    if (value.kind !== "context" || other.kind !== "literal" || String(other.value).toLowerCase() !== "true")
      return false;
    const path = value.path.map((part) => typeof part === "string" ? part : part.kind === "literal" ? stringify(part.value) : "");
    return lookup(path) === NO_HIT;
  };
  return isHit([node.left, node.right]) || isHit([node.right, node.left]) ? node.op === "!=" : null;
}
var compared = (value) => value instanceof UnknownName ? UNKNOWN : value;
function run(node, lookup) {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "context": {
      const path = [];
      for (const part of node.path) {
        const resolved = typeof part === "string" ? part : run(part, lookup);
        if (resolved === UNKNOWN || resolved === null || resolved instanceof UnknownName)
          return UNKNOWN;
        path.push(stringify(resolved));
      }
      const value = lookup(path);
      return value === NO_HIT ? UNKNOWN : value;
    }
    case "not": {
      const operand = run(node.operand, lookup);
      return operand === UNKNOWN ? UNKNOWN : !truthy(operand);
    }
    case "call":
      return call(node.name, node.args.map((arg) => compared(run(arg, lookup))));
    case "binary": {
      const hit = comparedWithHit(node, lookup);
      if (hit !== null)
        return hit;
      const left = run(node.left, lookup);
      if (node.op === "&&" || node.op === "||") {
        if (left === UNKNOWN)
          return UNKNOWN;
        return truthy(left) === (node.op === "&&") ? run(node.right, lookup) : left;
      }
      const known = compared(left);
      const right = compared(run(node.right, lookup));
      return known === UNKNOWN || right === UNKNOWN ? UNKNOWN : compare(node.op, known, right);
    }
  }
}
var evaluate = (source, lookup) => run(new ExpressionParser(tokenize(source)).parse(), lookup);
var interpolate = (text, lookup) => replaceTemplates(text, (source) => {
  try {
    return stringify(evaluate(source, lookup));
  } catch {
    return "";
  }
});
function condition(value, lookup) {
  if (typeof value === "boolean")
    return value;
  try {
    const result = evaluate(replaceTemplates(value, (source) => `(${source})`), lookup);
    return result === UNKNOWN ? null : truthy(result);
  } catch {
    return null;
  }
}
var conditionReferencesSecrets = (value) => referencesSecretCode(value);
var isRuntimeReference = (value) => typeof value === "object" && value !== null && "runtimeVariable" in value;
var isRuntimeVar = (value) => typeof value === "object" && value !== null && "var" in value;
var shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
function tagValue(value) {
  if (value === null)
    return "Z:";
  if (typeof value === "boolean")
    return value ? "B:1" : "B:0";
  if (typeof value === "number")
    return `N:${Number.isNaN(value) ? "nan" : String(value)}|${numberText(value)}`;
  return `S:${value}`;
}

class RuntimeCompiler {
  lookup;
  setup = [];
  count = 0;
  constructor(lookup) {
    this.lookup = lookup;
  }
  temp() {
    this.count += 1;
    return `OPENCI_RUNTIME_VALUES[${this.count}]`;
  }
  assign(tagged) {
    const name = this.temp();
    this.setup.push(`${name}=${shellQuote(tagged)}`);
    return name;
  }
  operand(value) {
    if (value === UNKNOWN)
      return null;
    if (isRuntimeVar(value))
      return value.var;
    return this.assign(tagValue(value));
  }
  compile(node) {
    switch (node.kind) {
      case "literal":
        return node.value;
      case "context": {
        const path = [];
        for (const part of node.path) {
          if (typeof part === "string") {
            path.push(part);
            continue;
          }
          const resolved = this.compile(part);
          if (resolved === UNKNOWN || isRuntimeVar(resolved) || resolved === null)
            return UNKNOWN;
          path.push(stringify(resolved));
        }
        const value = this.lookup(path);
        if (!isRuntimeReference(value))
          return value === NO_HIT ? UNKNOWN : value;
        const name = this.temp();
        this.setup.push(`${name}="S:\${${value.runtimeVariable}}"`);
        return { var: name };
      }
      case "not": {
        const operand = this.compile(node.operand);
        if (operand === UNKNOWN)
          return UNKNOWN;
        if (!isRuntimeVar(operand))
          return !truthy(operand);
        const name = this.temp();
        this.setup.push(`if openci_truthy "\${${operand.var}}"; then ${name}=B:0; else ${name}=B:1; fi`);
        return { var: name };
      }
      case "call": {
        if (node.name === "success" || node.name === "always")
          return true;
        if (node.name === "cancelled" || node.name === "failure")
          return false;
        if (node.name !== "contains" && node.name !== "startswith" && node.name !== "endswith")
          return UNKNOWN;
        const args = node.args.map((arg) => this.compile(arg));
        if (args.some((arg) => arg === UNKNOWN))
          return UNKNOWN;
        if (args[0] === undefined || args[1] === undefined)
          return UNKNOWN;
        if (!args.some((arg) => isRuntimeVar(arg)))
          return call(node.name, args);
        const helper = node.name === "contains" ? "openci_contains" : node.name === "startswith" ? "openci_startswith" : "openci_endswith";
        const first = this.operand(args[0]);
        const second = this.operand(args[1]);
        if (first === null || second === null)
          return UNKNOWN;
        const name = this.temp();
        this.setup.push(`if ${helper} "\${${first}}" "\${${second}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        return { var: name };
      }
      case "binary": {
        const hit = comparedWithHit(node, this.lookup);
        if (hit !== null)
          return hit;
        const left = this.compile(node.left);
        if (left === UNKNOWN)
          return UNKNOWN;
        if (node.op === "&&" || node.op === "||") {
          if (!isRuntimeVar(left))
            return truthy(left) === (node.op === "&&") ? this.compile(node.right) : left;
          const right = this.compile(node.right);
          if (right === UNKNOWN)
            return UNKNOWN;
          const r = this.operand(right);
          if (r === null)
            return UNKNOWN;
          const name = this.temp();
          if (node.op === "&&")
            this.setup.push(`if openci_truthy "\${${left.var}}"; then ${name}="\${${r}}"; else ${name}="\${${left.var}}"; fi`);
          else
            this.setup.push(`if openci_truthy "\${${left.var}}"; then ${name}="\${${left.var}}"; else ${name}="\${${r}}"; fi`);
          return { var: name };
        }
        const right = this.compile(node.right);
        if (right === UNKNOWN)
          return UNKNOWN;
        if (!isRuntimeVar(left) && !isRuntimeVar(right))
          return compare(node.op, left, right);
        const l = this.operand(left);
        const r = this.operand(right);
        if (l === null || r === null)
          return UNKNOWN;
        const name = this.temp();
        if (node.op === "==")
          this.setup.push(`if openci_eq "\${${l}}" "\${${r}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        else if (node.op === "!=")
          this.setup.push(`if openci_eq "\${${l}}" "\${${r}}"; then ${name}=B:0; else ${name}=B:1; fi`);
        else
          this.setup.push(`if openci_cmp ${shellQuote(node.op)} "\${${l}}" "\${${r}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        return { var: name };
      }
    }
  }
}
function runtimeCondition(value, lookup) {
  try {
    const node = new ExpressionParser(tokenize(replaceTemplates(value, (source) => `(${source})`))).parse();
    const compiler = new RuntimeCompiler(lookup);
    const result = compiler.compile(node);
    if (!isRuntimeVar(result)) {
      if (result === UNKNOWN)
        return null;
      return { setup: [], test: truthy(result) ? "true" : "false" };
    }
    return { setup: compiler.setup, test: `openci_truthy "\${${result.var}}"` };
  } catch {
    return null;
  }
}

// runner/src/runtime-version.ts
import { posix } from "path";
var RUNTIME_NOTES = {
  "actions/setup-go": { eco: "go", label: "Go", key: "go-version", fileKey: "go-version-file", version: "go version" },
  "actions/setup-node": { eco: "node", label: "Node", key: "node-version", fileKey: "node-version-file", version: "node --version" },
  "oven-sh/setup-bun": { eco: "bun", label: "Bun", key: "bun-version", version: "bun --version" },
  "actions/setup-python": { eco: "python", label: "Python", key: "python-version", fileKey: "python-version-file", defaultFile: ".python-version", version: "python3 --version" }
};
var MAX_SPEC_CHARS = 40;
var MAX_VERSION_FILE_BYTES = 256 * 1024;
var cleanSpec = (text) => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, MAX_SPEC_CHARS).join("");
function versionFromFile(eco, path, text) {
  const base = posix.basename(path);
  const first = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "" && !line.startsWith("#")) ?? "";
  if (eco === "go") {
    if (base === "go.mod") {
      const line = /^\s*toolchain\s+go([0-9][0-9A-Za-z.+-]*)\s*$/m.exec(text)?.[1] ?? /^\s*go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(text)?.[1];
      return cleanSpec(line ?? "") || null;
    }
    if (base === ".go-version")
      return cleanSpec(first) || null;
    if (base === ".tool-versions")
      return cleanSpec(/^\s*golang\s+(\S+)\s*$/m.exec(text)?.[1] ?? "") || null;
    return null;
  }
  if (eco === "node" && (base === ".nvmrc" || base === ".node-version"))
    return cleanSpec(first.replace(/^v/i, "")) || null;
  if (eco === "python" && base === ".python-version")
    return cleanSpec(first) || null;
  return null;
}
function runtimeRequest(runtime, inputs, unknownInputs, ctx) {
  const ask = (key, spec) => ({ key, eco: runtime.eco, label: runtime.label, spec });
  if (unknownInputs.has(runtime.key))
    return ask(runtime.key, null);
  const given = cleanSpec(inputs[runtime.key] ?? "");
  if (given !== "")
    return ask(runtime.key, given);
  const fileKey = runtime.fileKey;
  if (fileKey !== undefined && unknownInputs.has(fileKey))
    return ask(fileKey, null);
  const named = fileKey === undefined ? "" : cleanSpec(inputs[fileKey] ?? "");
  if (named !== "" && fileKey !== undefined) {
    const path = versionFilePath(named);
    if (path === null)
      return ask(fileKey, null);
    const text = ctx.readFile?.(path, MAX_VERSION_FILE_BYTES) ?? null;
    if (text === null)
      ctx.versionFileUnread?.(path);
    const spec = text === null ? null : versionFromFile(runtime.eco, path, text);
    return ask(spec === null ? fileKey : runtime.key, spec);
  }
  const fallback = runtime.defaultFile;
  if (fallback === undefined)
    return null;
  const text = ctx.readFile?.(fallback, MAX_VERSION_FILE_BYTES) ?? null;
  if (text === null) {
    ctx.versionFileUnread?.(fallback);
    return ctx.pathExists?.(fallback) === true ? ask(runtime.key, null) : null;
  }
  return ask(runtime.key, versionFromFile(runtime.eco, fallback, text));
}
var versionFilePath = (named) => {
  const path = posix.normalize(named).replace(/^\.\//, "");
  return path.startsWith("..") || path.startsWith("/") ? null : path;
};
function runtimeNote(request, used) {
  return request.spec === null ? `${request.key} requested (not known here); ran the mounted ${request.label} ${used}` : `${request.key} ${request.spec} requested; ran the mounted ${request.label} ${used}`;
}
var USED_VERSION = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]{1,20})?$/;
var MAX_RUNTIME_REPORT_BYTES = 64 * 1024;
function runtimeNotes(text, requests) {
  const notes = [];
  for (const line of text.slice(0, MAX_RUNTIME_REPORT_BYTES).split(`
`).slice(0, 100)) {
    const [key, asked, used] = line.split("\t");
    if (key === undefined || asked === undefined || used === undefined || !USED_VERSION.test(used))
      continue;
    const request = requests.find((item) => item.key === key && (asked === "?" ? item.spec === null : item.spec === asked));
    if (request === undefined)
      continue;
    const note = runtimeNote(request, used);
    if (!notes.includes(note))
      notes.push(note);
  }
  return notes.slice(0, 20);
}

// runner/src/yaml.ts
class YamlError extends Error {
}
var MAX_DEPTH2 = 64;
var ESCAPES = { "0": "\x00", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: `
`, v: "\v", f: "\f", r: "\r", e: "\x1B", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xA0", L: "\u2028", P: "\u2029" };
var HEX_ESCAPES = { x: 2, u: 4, U: 8 };
var NO_START = new Set([..."[]{}&*!|>'\"%@`,#"]);
var keyProblem = (map, key) => key in map ? `duplicate key ${key}` : null;
var leadingSpaces = (raw) => raw.length - raw.replace(/^ +/, "").length;
var isBlank = (raw) => raw.trim() === "";
var isCommentOnly = (raw) => raw.trimStart().startsWith("#");
var isSeqLine = (text) => text === "-" || text.startsWith("- ") || text.startsWith("-\t");
var FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
function plainNumber(text) {
  if (/^\+?\.(?:inf|Inf|INF)$/.test(text))
    return Number.POSITIVE_INFINITY;
  if (/^-\.(?:inf|Inf|INF)$/.test(text))
    return Number.NEGATIVE_INFINITY;
  if (/^\.(?:nan|NaN|NAN)$/.test(text))
    return Number.NaN;
  if (!FLOAT.test(text) && !/^0(?:x[0-9a-fA-F]+|o[0-7]+)$/.test(text))
    return null;
  const value = parseNumber(text.replace(/^0x0+(?=.)/, "0x"));
  return Number.isNaN(value) ? null : value;
}
var resolvePlain = (text) => {
  if (text === "" || text === "~" || /^(null|Null|NULL)$/.test(text))
    return null;
  if (/^(true|True|TRUE)$/.test(text))
    return true;
  if (/^(false|False|FALSE)$/.test(text))
    return false;
  const number = plainNumber(text);
  return number === null ? text : number;
};
var stripComment = (text) => {
  const hash = /(^|\s)#/.exec(text);
  return (hash ? text.slice(0, hash.index) : text).trim();
};
function quotedEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1;i < text.length; i++) {
    if (quote === "'" && text[i] === "'") {
      if (text[i + 1] === "'")
        i++;
      else
        return i + 1;
    } else if (quote === '"') {
      if (text[i] === "\\")
        i++;
      else if (text[i] === '"')
        return i + 1;
    }
  }
  return -1;
}
function foldQuoted(body) {
  const lines = body.split(`
`);
  if (lines.length === 1)
    return body;
  let out = (lines[0] ?? "").trimEnd();
  let breaks = 0;
  for (let i = 1;i < lines.length; i++) {
    breaks++;
    const raw = lines[i];
    const line = i === lines.length - 1 ? raw.trimStart() : raw.trim();
    if (line === "")
      continue;
    out += breaks === 1 ? " " : `
`.repeat(breaks - 1);
    out += line;
    breaks = 0;
  }
  return breaks === 0 ? out : out + (breaks === 1 ? " " : `
`.repeat(breaks - 1));
}
function decodeDoubleQuoted(body) {
  let out = "";
  let i = 0;
  const extraLineBreaks = () => {
    let breaks = "";
    for (;; ) {
      while (body[i] === " " || body[i] === "\t")
        i++;
      if (body[i] !== `
`)
        return breaks;
      breaks += `
`;
      i++;
    }
  };
  while (i < body.length) {
    const ch = body[i];
    if (ch === " " || ch === "\t") {
      let end = i;
      while (body[end] === " " || body[end] === "\t")
        end++;
      if (body[end] !== `
`) {
        out += body.slice(i, end);
        i = end;
        continue;
      }
      i = end + 1;
      const breaks = extraLineBreaks();
      out += breaks === "" ? " " : breaks;
      continue;
    }
    if (ch === `
`) {
      i++;
      const breaks = extraLineBreaks();
      out += breaks === "" ? " " : breaks;
      continue;
    }
    if (ch !== "\\") {
      let end = i + 1;
      while (end < body.length) {
        const next = body[end];
        if (next === " " || next === "\t" || next === `
` || next === "\\")
          break;
        end++;
      }
      out += body.slice(i, end);
      i = end;
      continue;
    }
    const next = body[i + 1] ?? "";
    if (next === `
`) {
      i += 2;
      out += extraLineBreaks();
      continue;
    }
    const digits = HEX_ESCAPES[next];
    if (digits !== undefined) {
      const hex = body.slice(i + 2, i + 2 + digits);
      if (!new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(hex))
        throw new YamlError("bad escape in a double-quoted scalar");
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 2 + digits;
      continue;
    }
    const mapped = ESCAPES[next];
    if (mapped === undefined)
      throw new YamlError(`unsupported escape \\${next} in a double-quoted scalar`);
    out += mapped;
    i += 2;
  }
  return out;
}
var decodeQuoted = (raw) => {
  const body = raw.slice(1, -1);
  return raw.startsWith("'") ? foldQuoted(body.replaceAll("''", "'")) : decodeDoubleQuoted(body);
};
var expressionEnd = (text, start) => text.indexOf("}}", start + 3);

class Parser {
  lines;
  finalLineUnterminated;
  i = 0;
  depth = 0;
  constructor(text) {
    const withoutBom = text.replace(/^\uFEFF/, "");
    const source = withoutBom.replace(/\r\n$|\r$|\n$/, "");
    this.lines = source.split(/\r\n|\r|\n/);
    this.finalLineUnterminated = withoutBom !== "" && !/[\r\n]$/.test(withoutBom);
  }
  fail(message, idx = this.i) {
    throw new YamlError(`${message} (line ${idx + 1})`);
  }
  peek() {
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      if (isBlank(raw) || isCommentOnly(raw)) {
        this.i++;
        continue;
      }
      const indent = leadingSpaces(raw);
      if (indent === 0 && /^(---|\.\.\.)(\s|$)/.test(raw)) {
        if (raw.startsWith("...")) {
          const rest = raw.slice(3).trim();
          if (rest !== "" && !rest.startsWith("#"))
            this.fail("content after the document end marker");
          this.i++;
          while (this.i < this.lines.length) {
            const trailing = this.lines[this.i];
            if (!isBlank(trailing) && !isCommentOnly(trailing))
              this.fail("content after the document end marker");
            this.i++;
          }
          return null;
        }
        this.fail("multiple documents are not supported");
      }
      if (raw[indent] === "\t")
        this.fail("tab in indentation");
      return { idx: this.i, indent, text: raw.slice(indent) };
    }
    return null;
  }
  parseDocument() {
    const first = this.lines.findIndex((raw) => !isBlank(raw) && !isCommentOnly(raw));
    if (first >= 0 && /^---(\s|$)/.test(this.lines[first])) {
      const rest = this.lines[first].slice(3).trim();
      if (rest !== "" && !rest.startsWith("#"))
        this.fail("content after the document start marker", first);
      this.i = first + 1;
    }
    const start = this.peek();
    if (!start)
      return null;
    const value = this.parseNodeAt(start.indent, -1);
    const rest = this.peek();
    if (rest)
      this.fail("unexpected content");
    return value;
  }
  parseNode(parentIndent) {
    const next = this.peek();
    return next && next.indent > parentIndent ? this.parseNodeAt(next.indent, parentIndent) : null;
  }
  parseNodeAt(indent, parentIndent) {
    if (++this.depth > MAX_DEPTH2)
      this.fail("nesting is too deep");
    try {
      const line = this.peek();
      if (isSeqLine(line.text))
        return this.parseSeq(indent);
      if (this.splitKey(line.text))
        return this.parseMap(indent);
      this.i = line.idx + 1;
      return this.parseInline(line.text, parentIndent, line.idx);
    } finally {
      this.depth--;
    }
  }
  parseSeq(indent) {
    const items = [];
    for (;; ) {
      const line = this.peek();
      if (!line || line.indent < indent)
        break;
      if (line.indent > indent)
        this.fail("bad indentation");
      if (!isSeqLine(line.text))
        break;
      const after = line.text.slice(1);
      const content = after.trimStart();
      const col = indent + 1 + (after.length - content.length);
      if (content === "" || content.startsWith("#")) {
        this.i = line.idx + 1;
        items.push(this.parseNode(indent));
      } else if (isSeqLine(content) || this.splitKey(content)) {
        this.lines[line.idx] = " ".repeat(col) + content;
        items.push(this.parseNodeAt(col, indent));
      } else {
        this.i = line.idx + 1;
        items.push(this.parseInline(content, indent, line.idx));
      }
    }
    return items;
  }
  parseMap(indent) {
    const map = Object.create(null);
    for (;; ) {
      const line = this.peek();
      if (!line || line.indent < indent)
        break;
      if (line.indent > indent)
        this.fail("bad indentation");
      const entry = this.splitKey(line.text);
      if (!entry)
        this.fail("expected a mapping key");
      const problem = keyProblem(map, entry.key);
      if (problem)
        this.fail(problem);
      this.i = line.idx + 1;
      map[entry.key] = this.parseMapValue(entry.rest, indent, line.idx);
    }
    return map;
  }
  parseMapValue(rest, mapIndent, idx) {
    const text = rest.trimStart();
    if (text !== "" && !text.startsWith("#"))
      return this.parseInline(text, mapIndent, idx);
    const next = this.peek();
    if (next && next.indent > mapIndent)
      return this.parseNodeAt(next.indent, mapIndent);
    if (next && next.indent === mapIndent && isSeqLine(next.text))
      return this.parseSeq(mapIndent);
    return null;
  }
  splitKey(text) {
    if (text.startsWith("${{"))
      return null;
    if (text.startsWith('"') || text.startsWith("'")) {
      const end = quotedEnd(text, 0);
      if (end < 0)
        return null;
      const after = text.slice(end);
      const colon = /^\s*:(?:\s|$)/.exec(after);
      return colon ? { key: decodeQuoted(text.slice(0, end)), rest: after.slice(colon[0].length) } : null;
    }
    const first = text[0];
    if (NO_START.has(first) || (first === "-" || first === "?" || first === ":") && /^[-?:](\s|$)/.test(text))
      return null;
    for (let i = 0;i < text.length; i++) {
      const ch = text[i];
      if (ch === "#" && i > 0 && /\s/.test(text[i - 1]))
        return null;
      if (ch === ":" && (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")) {
        const key = text.slice(0, i).trimEnd();
        return key === "" ? null : { key, rest: text.slice(i + 1) };
      }
    }
    return null;
  }
  parseInline(text, parentIndent, idx) {
    const first = text[0];
    if (first === "|" || first === ">")
      return this.parseBlockScalar(text, parentIndent, idx);
    if (first === "[" || first === "{")
      return this.parseFlowValue(text);
    if (first === '"' || first === "'")
      return this.parseQuoted(text, idx);
    if (first === "&" || first === "*" || first === "!" || first === "%" || first === "@" || first === "`")
      this.fail("anchors, aliases and tags are not supported", idx);
    return this.parsePlain(text, parentIndent);
  }
  parsePlain(text, parentIndent) {
    let out = stripComment(text);
    let blanks = 0;
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      if (isBlank(raw)) {
        blanks++;
        this.i++;
        continue;
      }
      if (leadingSpaces(raw) <= parentIndent || isCommentOnly(raw))
        break;
      out += (blanks > 0 ? `
`.repeat(blanks) : " ") + stripComment(raw);
      blanks = 0;
      this.i++;
    }
    return resolvePlain(out);
  }
  parseQuoted(text, idx) {
    const quote = text[0];
    const parts = [];
    let chunk = text;
    let pos = 1;
    let escapedNewline = false;
    for (;; ) {
      let end = -1;
      let i = pos;
      if (escapedNewline) {
        escapedNewline = false;
        i = 1;
      }
      for (;i < chunk.length; ) {
        const ch = chunk[i];
        if (quote === "'" && ch === "'") {
          if (chunk[i + 1] === "'")
            i += 2;
          else {
            end = i + 1;
            break;
          }
        } else if (quote === '"' && ch === "\\") {
          if (i + 1 >= chunk.length) {
            escapedNewline = true;
            break;
          }
          i += 2;
        } else if (quote === '"' && ch === '"') {
          end = i + 1;
          break;
        } else
          i++;
      }
      if (end >= 0) {
        const tail = chunk.slice(end).trim();
        if (tail !== "" && !tail.startsWith("#"))
          this.fail("unexpected text after a quoted scalar", idx);
        return decodeQuoted(parts.join("") + chunk.slice(0, end));
      }
      parts.push(chunk);
      if (this.i >= this.lines.length)
        this.fail("unterminated quoted scalar", idx);
      chunk = `
${this.lines[this.i++]}`;
      pos = 0;
    }
  }
  parseBlockScalar(header, parentIndent, idx) {
    const match = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?\s*(?:#.*)?$/.exec(header);
    if (!match)
      this.fail("bad block scalar header", idx);
    const folded = match[1] === ">";
    const chomp = match[2] ?? match[5] ?? "";
    const explicit = match[3] ?? match[4];
    let blockIndent = explicit === undefined ? -1 : Math.max(parentIndent, 0) + Number(explicit);
    const body = [];
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      if (isBlank(raw)) {
        body.push(blockIndent >= 0 && raw.length > blockIndent ? raw.slice(blockIndent) : "");
        this.i++;
        continue;
      }
      const indent = leadingSpaces(raw);
      if (blockIndent < 0) {
        if (indent <= parentIndent)
          break;
        blockIndent = indent;
      }
      if (indent < blockIndent)
        break;
      body.push(raw.slice(blockIndent));
      this.i++;
    }
    let end = body.length;
    while (end > 0 && body[end - 1] === "")
      end--;
    const content = body.slice(0, end);
    let trailing = body.length - end;
    if (end > 0 && trailing > 0 && this.finalLineUnterminated && this.i >= this.lines.length)
      trailing--;
    const text = folded ? foldBlock(content) : content.join(`
`);
    if (chomp === "-")
      return text;
    if (chomp === "+")
      return content.length > 0 ? `${text}
${`
`.repeat(trailing)}` : `
`.repeat(trailing);
    return content.length > 0 ? `${text}
` : "";
  }
  parseFlowValue(text) {
    const scanner = new FlowEndScanner;
    const parts = [];
    let chunk = text;
    for (;; ) {
      const end = scanner.scan(chunk);
      if (end >= 0) {
        const tail = chunk.slice(end).trim();
        if (tail !== "" && !tail.startsWith("#"))
          this.fail("unexpected text after a flow collection");
        return new FlowParser(parts.join("") + chunk.slice(0, end), this.i).parse();
      }
      parts.push(chunk);
      if (this.i >= this.lines.length)
        this.fail("unterminated flow collection");
      chunk = `
${this.lines[this.i++]}`;
    }
  }
}
function foldBlock(lines) {
  let out = "";
  let started = false;
  let blanks = 0;
  let previousIndented = false;
  for (const line of lines) {
    if (line === "") {
      blanks++;
      continue;
    }
    const indented = /^[ \t]/.test(line);
    if (!started)
      out = `
`.repeat(blanks) + line;
    else if (previousIndented || indented)
      out += `
`.repeat(blanks + 1) + line;
    else
      out += (blanks > 0 ? `
`.repeat(blanks) : " ") + line;
    started = true;
    previousIndented = indented;
    blanks = 0;
  }
  return out;
}

class FlowEndScanner {
  state = "normal";
  depth = 0;
  escapedNewline = false;
  scan(chunk) {
    let i = 0;
    if (this.escapedNewline) {
      this.escapedNewline = false;
      i = 1;
    }
    while (i < chunk.length) {
      const ch = chunk[i];
      switch (this.state) {
        case "normal":
          if (ch === "'") {
            this.state = "single";
            i++;
          } else if (ch === '"') {
            this.state = "double";
            i++;
          } else if (ch === "$" && chunk.startsWith("${{", i)) {
            this.state = "expression";
            i += 3;
          } else if (ch === "#" && i > 0 && /\s/.test(chunk[i - 1])) {
            this.state = "comment";
            i++;
          } else if (ch === "[" || ch === "{") {
            this.depth++;
            i++;
          } else if (ch === "]" || ch === "}") {
            if (--this.depth === 0)
              return i + 1;
            i++;
          } else
            i++;
          break;
        case "single":
          if (ch === "'") {
            if (chunk[i + 1] === "'")
              i += 2;
            else {
              this.state = "normal";
              i++;
            }
          } else
            i++;
          break;
        case "double":
          if (ch === "\\") {
            if (i + 1 >= chunk.length) {
              this.escapedNewline = true;
              i = chunk.length;
            } else
              i += 2;
          } else if (ch === '"') {
            this.state = "normal";
            i++;
          } else
            i++;
          break;
        case "expression":
          if (ch === "}" && chunk[i + 1] === "}") {
            this.state = "normal";
            i += 2;
          } else
            i++;
          break;
        case "comment": {
          const newline = chunk.indexOf(`
`, i);
          if (newline < 0)
            i = chunk.length;
          else {
            this.state = "normal";
            i = newline + 1;
          }
          break;
        }
      }
    }
    return -1;
  }
}

class FlowParser {
  text;
  nextLine;
  pos = 0;
  depth = 0;
  constructor(text, nextLine) {
    this.text = text;
    this.nextLine = nextLine;
  }
  fail(message) {
    throw new YamlError(`${message} in a flow collection near line ${this.nextLine}`);
  }
  skip() {
    for (;; ) {
      const ch = this.text[this.pos];
      if (ch === " " || ch === "\t" || ch === `
`)
        this.pos++;
      else if (ch === "#" && this.pos > 0 && /\s/.test(this.text[this.pos - 1])) {
        const newline = this.text.indexOf(`
`, this.pos);
        this.pos = newline < 0 ? this.text.length : newline;
      } else
        return;
    }
  }
  parse() {
    const value = this.value();
    this.skip();
    if (this.pos !== this.text.length)
      this.fail("unexpected text");
    return value;
  }
  value() {
    this.skip();
    const ch = this.text[this.pos];
    if (ch === "[" || ch === "{") {
      if (++this.depth > MAX_DEPTH2)
        this.fail("nesting is too deep");
      const result = ch === "[" ? this.sequence() : this.mapping();
      this.depth--;
      return result;
    }
    if (ch === '"' || ch === "'")
      return this.quoted();
    return this.plain(false);
  }
  quoted() {
    const end = quotedEnd(this.text, this.pos);
    if (end < 0)
      this.fail("unterminated quoted scalar");
    const raw = this.text.slice(this.pos, end);
    this.pos = end;
    return decodeQuoted(raw);
  }
  plain(asKey) {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "$" && this.text.startsWith("${{", this.pos)) {
        const end = expressionEnd(this.text, this.pos);
        if (end < 0)
          this.fail("unterminated expression");
        this.pos = end + 2;
        continue;
      }
      if (ch === "," || ch === "]" || ch === "}" || ch === `
`)
        break;
      if (ch === "[" || ch === "{")
        this.fail("unexpected bracket");
      if (ch === ":" && (asKey ? /[\s,\]}]/.test(this.text[this.pos + 1] ?? " ") : /\s/.test(this.text[this.pos + 1] ?? " ")))
        break;
      if (ch === "#" && this.pos > start && /\s/.test(this.text[this.pos - 1]))
        break;
      this.pos++;
    }
    const text = this.text.slice(start, this.pos).trim();
    if (/^[&*!%@`]/.test(text))
      this.fail("anchors, aliases and tags are not supported");
    return asKey ? text : resolvePlain(text);
  }
  sequence() {
    const items = [];
    this.pos++;
    for (;; ) {
      this.skip();
      if (this.text[this.pos] === "]") {
        this.pos++;
        return items;
      }
      items.push(this.value());
      this.skip();
      const ch = this.text[this.pos];
      if (ch === ",")
        this.pos++;
      else if (ch !== "]")
        this.fail("expected , or ]");
    }
  }
  mapping() {
    const map = Object.create(null);
    this.pos++;
    for (;; ) {
      this.skip();
      if (this.text[this.pos] === "}") {
        this.pos++;
        return map;
      }
      const ch = this.text[this.pos];
      const key = ch === '"' || ch === "'" ? this.quoted() : this.plain(true);
      if (typeof key !== "string")
        this.fail("mapping keys must be strings");
      const problem = keyProblem(map, key);
      if (problem)
        this.fail(problem);
      this.skip();
      let value = null;
      if (this.text[this.pos] === ":") {
        this.pos++;
        this.skip();
        if (this.text[this.pos] !== "," && this.text[this.pos] !== "}")
          value = this.value();
      }
      map[key] = value;
      this.skip();
      const next = this.text[this.pos];
      if (next === ",")
        this.pos++;
      else if (next !== "}")
        this.fail("expected , or }");
    }
  }
}
function parseYaml(text) {
  if (text.includes("\x00"))
    throw new YamlError("NUL in YAML text");
  return new Parser(text).parseDocument();
}
var own = (record, name) => record && Object.hasOwn(record, name) ? record[name] : undefined;
var asObj = (value) => value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : null;
var scalarText = (value) => typeof value === "string" ? value : typeof value === "number" ? numberText(value) : null;
var asText = (value) => typeof value === "boolean" ? String(value) : scalarText(value);

// runner/src/local-action.ts
var PROVIDED = new Set("GITHUB_ACTION_PATH GITHUB_ENV GITHUB_EVENT_NAME GITHUB_OUTPUT GITHUB_PATH GITHUB_REPOSITORY GITHUB_SHA GITHUB_STEP_SUMMARY GITHUB_WORKSPACE RUNNER_ARCH RUNNER_NAME RUNNER_OS RUNNER_TEMP".split(" "));
var GITHUB_NAME = /^(?:GITHUB|RUNNER|ACTIONS)_/;
var HANDS_ON = /\bGITHUB_(?:ENV|PATH)\b/;
var USES_GIT = /\b(?:git|gh)\b/;
var CHANGES_CODE = /\b(?:checkout|switch|restore|reset|revert|merge|pull|apply|am|cherry-pick|rebase|clone|clean|stash|submodule|worktree|read-tree|checkout-index|fetch)\b/;
var READS_ANY = /\b(?:printenv|eval|declare|compgen)\b|\$\{!|(?:^|[;|&(])[ \t]*env\b/m;
function hasUnknown(text, lookup) {
  return templateSources(text).some((source) => {
    try {
      return evaluate(source, lookup) === UNKNOWN;
    } catch {
      return true;
    }
  });
}
function runHold(step, lookup, unsure, declared) {
  const run = asText(step.run) ?? "";
  const handsOn = HANDS_ON.test(run);
  if (!handsOn && !(USES_GIT.test(run) && CHANGES_CODE.test(run)))
    return null;
  const known = (path) => path[0] === "env" && unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path);
  const own = asObj(step.env) ?? {};
  const isUnknown = (name) => unsure.has(name) || GITHUB_NAME.test(name) && !PROVIDED.has(name) && !Object.hasOwn(declared, name) && !Object.hasOwn(own, name);
  if (!hasUnknown(run, known) && !READS_ANY.test(run) && !(run.match(/\w+/g) ?? []).some(isUnknown))
    return null;
  return handsOn ? "may hand a value the runner does not know to later steps" : "may change the code with a value the runner does not know";
}

// runner/src/run-scope.ts
var MAX_LISTED = 50;
var MAX_LISTED_BYTES = 1500;
var MAX_NAME = 100;
var MAX_TESTS = 1e6;
var EVENTS = ["push", "pull_request", "pull_request_target"];
var PR_TYPES = ["opened", "synchronize", "reopened"];
var clipScopeName = (text) => Array.from(text.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, MAX_NAME).join("");
function branchStarts(value, ignore) {
  const list = Array.isArray(value) ? value : [value];
  if (list.some((name) => typeof name !== "string"))
    return "maybe";
  const names = list.map((name) => String(name));
  if (names.some((name) => name.includes("!")))
    return "maybe";
  if (ignore)
    return names.includes("**") ? false : "maybe";
  return names.some((name) => /^(?:main|master|trunk|\*\*?)$/.test(name)) ? true : "maybe";
}
function eventStarts(event, value) {
  const config = asObj(value) ?? {};
  if (Object.values(config).some((filter) => Array.isArray(filter) && filter.length === 0))
    return "maybe";
  if (event === "push") {
    if (config.branches !== undefined && config["branches-ignore"] !== undefined)
      return "maybe";
    if (config.branches !== undefined)
      return branchStarts(config.branches, false);
    if (config["branches-ignore"] !== undefined)
      return branchStarts(config["branches-ignore"], true);
    return config.tags === undefined && config["tags-ignore"] === undefined;
  }
  const types = config.types;
  if (types !== undefined && types !== null) {
    const list = (Array.isArray(types) ? types : [types]).map((type) => typeof type === "string" ? type : null);
    if (!list.some((type) => type !== null && PR_TYPES.includes(type))) {
      return list.some((type) => type === null || type.includes("${{")) ? "maybe" : false;
    }
  }
  if (config.branches !== undefined && config["branches-ignore"] !== undefined)
    return "maybe";
  if (config.branches !== undefined)
    return branchStarts(config.branches, false);
  if (config["branches-ignore"] !== undefined)
    return branchStarts(config["branches-ignore"], true);
  return true;
}
function starts(on) {
  if (typeof on === "string")
    return EVENTS.includes(on);
  if (Array.isArray(on))
    return on.some((event) => typeof event === "string" && EVENTS.includes(event));
  const events = asObj(on);
  if (!events)
    return false;
  const states = EVENTS.filter((event) => event in events).map((event) => eventStarts(event, events[event] ?? null));
  return states.includes(true) ? true : states.includes("maybe") ? "maybe" : false;
}
function jobRuns(id, job, repository, budget) {
  const plan = matrixPlan(job, budget);
  const { combos, shown } = plan.kind === "ok" ? plan : { combos: [{}], shown: [{}] };
  const matrix = asObj(job.strategy)?.matrix;
  const axes = asObj(matrix);
  const more = plan.kind !== "ok" || scalarText(matrix) !== null || Object.values(axes ?? {}).some((value) => scalarText(value) !== null) || job.uses !== undefined;
  const lookup = (combo, event) => (path) => {
    if (path[0] === "matrix")
      return matrixValue(combo, path.slice(1)) ?? UNKNOWN;
    if (path[0] === "github" && path[1] === "event_name")
      return event;
    if (path[0] === "github" && path[1] === "repository")
      return repository;
    return UNKNOWN;
  };
  const guard = asText(job.if);
  const runs = combos.flatMap((combo, index) => {
    if (guard !== null && EVENTS.every((event) => condition(guard, lookup(combo, event)) === false))
      return [];
    return [{ index, name: jobName(id, job, shown[index] ?? combo, lookup(combo, "push")) }];
  });
  return { runs, first: runnableCombos(combos)[0], more };
}
function jobName(id, job, combo, lookup) {
  const name = asText(job.name);
  if (name?.includes("${{")) {
    try {
      return clipScopeName(interpolate(name, lookup)) || clipScopeName(id);
    } catch {
      return clipScopeName(name);
    }
  }
  const values = Object.values(combo).flatMap((value) => asText(value) === null ? [] : [asText(value)]);
  return clipScopeName(`${clipScopeName(name ?? "") || id}${values.length > 0 ? ` (${values.join(", ")})` : ""}`);
}
function runScope(sources, picked, repository, own, unread = false) {
  let ran = own;
  let more = unread;
  const budget = matrixBudget();
  const notRun = [];
  for (const source of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    let workflow;
    try {
      workflow = asObj(parseYaml(source.text));
    } catch {
      more = true;
      continue;
    }
    const isPicked = (id) => picked?.file === source.path && picked.id === id;
    const jobs = Object.entries(asObj(workflow?.jobs) ?? {});
    const started = starts(workflow?.on);
    if (started !== true && !jobs.some(([id]) => isPicked(id))) {
      more ||= started === "maybe" && jobs.length > 0;
      continue;
    }
    for (const [id, value] of jobs) {
      const job = asObj(value);
      if (!job)
        continue;
      const found = jobRuns(id, job, repository, budget);
      more ||= found.more;
      for (const { index, name } of found.runs) {
        if (isPicked(id) && index === (picked?.combo ?? found.first))
          ran = name;
        else
          notRun.push(name);
      }
    }
  }
  const jobs = picked === null ? 0 : 1;
  const listed = [];
  let bytes = 0;
  for (const name of notRun.slice(0, MAX_LISTED)) {
    bytes += Buffer.byteLength(JSON.stringify(name)) + 1;
    if (bytes > MAX_LISTED_BYTES)
      break;
    listed.push(name);
  }
  return { ran: ran || "job", jobs, total: jobs + notRun.length, more, notRun: listed };
}
var MAX_LINE = 500;
var SUMMARIES = [
  [/^Summary \[[^\]]*\] +(\d+)(?:\/\d+)? tests? run:/, /^test result: \w+\. (\d+) passed; (\d+) failed;/],
  [/^(?:=+ )?(?:\d+ \w+, )*(\d+) passed\b.* in [\d.:]+/, /^(?:=+ )?(?:\d+ (?!passed)\w+, )*?(\d+) failed\b.* in [\d.:]+/],
  [/^Ran (\d+) tests? in /],
  [/^[#\u2139] tests (\d+)$/],
  [/^Tests:? .*\b(\d+) total\b/],
  [/^Tests .*\((\d+)\)$/],
  [/^(\d+) passing\b/, /^(\d+) failing\b/],
  [/^Ran (\d+) tests? across /],
  [/^(?:ok|FAILED) \| (\d+) passed/],
  [/^(\d+) tests? passed$/, /^(\d+) tests? failed$/],
  [/^(?:\[\w+\] )?Tests run: (\d+), Failures: \d+, Errors: \d+, Skipped: \d+$/],
  [/ tests failed out of (\d+)$/],
  [/^(?:Passed|Failed)! +- Failed: +(\d+), Passed: +(\d+),/],
  [/^Total tests: (\d+)$/],
  [/^All (\d+) tests passed\.$/],
  [/^(\d+) examples?, \d+ failures?/],
  [/^(\d+) (?:runs|tests), \d+ assertions, /],
  [/^(?:\d+ \w+, )*(\d+) tests?, \d+ failures?/],
  [/^OK \((\d+) tests?, \d+ assertions?\)$/, /^Tests: (\d+), Assertions: \d+/]
];
function countTests(raw) {
  const totals = SUMMARIES.map(() => 0);
  let goTests = 0;
  let goPackages = 0;
  let goListed = false;
  let tapPlan = false;
  let tapTests = 0;
  let pythonPassed = 0;
  for (const rawLine of raw.split(/[\r\n]/)) {
    if (rawLine === "" || rawLine.length > MAX_LINE)
      continue;
    const text = rawLine.replace(/\x1b\[[0-9;]*m/g, "");
    const line = text.trim();
    if (line === "")
      continue;
    SUMMARIES.forEach((patterns, i) => {
      for (const pattern of patterns)
        for (const count of pattern.exec(line)?.slice(1) ?? [])
          totals[i] += Number(count);
    });
    const python = /^# openci-python-passed (\d+)$/.exec(line);
    if (python)
      pythonPassed = Number(python[1]);
    if (/^--- (?:PASS|FAIL): /.test(line))
      goTests++;
    if (/^(?:Test|Benchmark|Example|Fuzz)(?!\p{Ll})[\p{L}\p{Nd}_]*$/u.test(text))
      goListed = true;
    if (/^(?:ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\))/.test(line)) {
      if (!(goListed && line.startsWith("ok")) && !line.includes("[no tests to run]"))
        goPackages++;
      goListed = false;
    }
    if (/^\d+\.\.\d+/.test(text))
      tapPlan = true;
    if (/^(?:not )?ok \d+\b/.test(text) && !/# skip/i.test(text))
      tapTests++;
  }
  return Math.min(MAX_TESTS, Math.max(goTests, goPackages, tapPlan ? tapTests : 0, pythonPassed, ...totals));
}

// runner/src/run-gaps.ts
var NO_EFFECT = /(?:^|[/-])(?:cache|upload|codecov|coveralls|coverage|report(?:er|ing)?|notif\w*|slack|discord|telegram|comment|summary|badge|annotat\w*)(?=$|[/-])/i;
var SETUP_ACTION = /\/(?:setup|install)-([\w.+-]+)$|\/([\w.+-]+)-(?:setup|installer)$|^subosito\/(flutter)-action$/;
var OWNER_SETUP = /^([\w-]+)\/(?:action-setup|setup-action|setup|install)$/;
var DELIVERS = /deploy|publish/i;
var BUILDS = /test|spec\b|suite|jest|mocha|tox\b|nox\b|unit|build|lint|check(?!out)|compil|type|verif|make|cargo (?!publish)|tsc|coverage|bench/i;
var hasNoEffect = (uses) => NO_EFFECT.test(uses.split("@")[0]);
function setsUp(uses, run) {
  if (uses === null)
    return installedPrograms(run ?? "");
  const action = uses.split("@")[0];
  const program = OWNER_SETUP.exec(action)?.[1] ?? SETUP_ACTION.exec(action)?.slice(1).find((name) => name !== undefined);
  return program === undefined || action.startsWith("./") ? [] : [program];
}
var onlyDelivers = (text) => DELIVERS.test(text) && !BUILDS.test(text);
var PREPARATION_COMMANDS = new Set(["echo", "printf", "true", ":", "mkdir"]);
var MAX_PREPARATION_CHARS = 2000;
var EXPANDS = /\$\{\{|\$[([]|`|<<|[<>]\(|\$\{[^}]*\?/;
function isPreparation(script) {
  if (script.length > MAX_PREPARATION_CHARS || EXPANDS.test(script))
    return false;
  return shellCommands(script).every((words) => PREPARATION_COMMANDS.has(words[0]) || words[0] === "git" && words[1] === "config" || isInstallCommand(words));
}
var MAX_LINE2 = 180;
var MAX_LIST_BYTES = 800;
var LAST_LINES = 60;
var MAX_READ = 500;
var TRUNCATED = /^\[\.\.\. \d+ bytes of output truncated \.\.\.\]$/m;
var MISSING_PROGRAM = [
  /(?:^|: )([\w.+-]+): command not found$/,
  /^\S+: (?:line )?\d+: ([\w.+-]+): not found$/,
  /\benv: ['\u2018]?([\w.+-]+)['\u2019]?: No such file or directory$/,
  /^make(?:\[\d+\])?: ([\w.+-]+): No such file or directory$/,
  /exec: "([\w.+-]+)": executable file not found/,
  /\bspawn ([\w.+-]+) ENOENT\b/,
  /\bCould not find [`'"]?([\w.+-]*\w)[`'"]?(?:[.,:]|$)/
];
var FAILED_TEST = /^\s*(?:--- FAIL\b|FAIL(?:ED)?\b|not ok \d|\(fail\))|\btest result: FAILED\b|assert|\b(?:expect(?:ed)?|received|got|want)\b|"(?:Action|event|status|outcome)" ?: ?"fail/i;
var REFUSED = /\b(?:401 )?unauthori[sz]ed\b|\bnot (?:authenticated|logged in)\b|\bauthentication (?:failed|required)\b|\b403 forbidden\b|Permission denied \(publickey/i;
var FAILURE = /fail|error|assert|panic|not ok|[\u2717\u2718\u2715\u00D7\u274C]/i;
var NO_FAILURE = /\b(?:0|no) (?:\w+ )?(?:fail\w*|errors?)\b|\b\w*(?:fail\w*|errors?)["']?[:= ]+0\b/gi;
var clip = (text) => Array.from(text.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, MAX_LINE2).join("");
var order = (label) => label.split(".").map(Number);
function isBefore(a, b) {
  const [x, y] = [order(a), order(b)];
  for (let i = 0;i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i])
      return x[i] < y[i];
  return x.length < y.length;
}
var FAILED_STEP = /^\[openci\] step [\d.]+ failed \(exit \d+\)/;
function jobLines(lines, own) {
  let step;
  return lines.filter((line) => {
    if (FAILED_STEP.test(line))
      return true;
    step = /^\[openci\] step ([\d.]+): /.exec(line)?.[1] ?? step;
    return !line.startsWith("[openci] ") && (step === undefined || !own.includes(step));
  });
}
function failedStep(log, own) {
  if (TRUNCATED.test(log))
    return null;
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const end = lines.findLastIndex((line) => /^\[openci\] step [\d.]+ failed \(exit \d+\)$/.test(line));
  if (end < 0)
    return null;
  const [, step = "", code] = /step ([\d.]+) failed \(exit (\d+)\)/.exec(lines[end]);
  const start = lines.findLastIndex((line, i) => i < end && line.startsWith(`[openci] step ${step}: `));
  if (start < 0 || lines.slice(end + 1).some((line) => line.startsWith("[openci] ")))
    return null;
  if (lines.some((line) => line.length > MAX_READ))
    return null;
  return { step, code: Number(code), output: lines.slice(start + 1, end).filter((line) => !line.startsWith(SETUP_LINE)), before: jobLines(lines.slice(0, start), own) };
}
function missingProgram(lines) {
  return lines.flatMap((line) => MISSING_PROGRAM.flatMap((pattern) => pattern.exec(line.trim())?.[1] ?? []));
}
function missingRef(code, output) {
  const last = code === 128 ? output.findLast((line) => line.trim() !== "")?.trim() ?? "" : "";
  const found = /^fatal: (?:couldn't find remote ref (\S+)|Remote branch (\S+) not found in upstream \S+)$/.exec(last);
  return found ? refName(found[1] ?? found[2]) : null;
}
function notTheCode(log, gaps) {
  const failed = failedStep(log, gaps.own);
  if (failed === null || countTests(failed.output.join(`
`)) > 0 || failed.output.some((line) => FAILED_TEST.test(line)))
    return null;
  if (failed.before.some((line) => FAILURE.test(line.replace(NO_FAILURE, ""))))
    return null;
  const blanked = gaps.blanked.find(({ step }) => step === failed.step);
  const last = failed.output.slice(-LAST_LINES);
  if (blanked && (blanked.delivers || last.some((line) => REFUSED.test(line))))
    return clip(`step ${blanked.step} (${blanked.name.slice(0, 60)}) ran without ${blanked.secrets.join(", ")}, which OpenCI never gets`);
  const ref = missingRef(failed.code, failed.output);
  const unpushed = ref === null ? undefined : gaps.leftOut.find(({ step, pushes }) => isBefore(step, failed.step) && pushes?.includes(ref));
  if (unpushed)
    return clip(`step ${failed.step} needs ${ref}, and OpenCI left out step ${unpushed.step} (${unpushed.name.slice(0, 60)}), which pushes it`);
  if (countTests(log) > 0)
    return null;
  for (const program of missingProgram(last)) {
    const left = gaps.leftOut.find(({ step, sets }) => isBefore(step, failed.step) && sets.includes(program));
    if (left)
      return clip(`step ${failed.step} needs ${program}, and OpenCI left out step ${left.step} (${left.name.slice(0, 60)}), which sets it up`);
  }
  return null;
}
function gapReport(status, log, gaps) {
  const cut = TRUNCATED.test(log);
  const printed = log.split(/\r?\n/).filter((line) => line.startsWith("[openci] step ") && !line.endsWith(" - skipped: condition is false"));
  const reached = gaps.leftOut.filter(({ step }) => cut || printed.some((line) => line.startsWith(`[openci] step ${step}: `)));
  const leftOut = [];
  let bytes = 0;
  for (const { step, name, reason } of [...reached.filter(({ pushes }) => pushes), ...reached.filter(({ pushes }) => !pushes)]) {
    const line = clip(`step ${step}: ${name} - ${reason}`);
    bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
    if (bytes > MAX_LIST_BYTES)
      break;
    leftOut.push(line);
  }
  return { leftOut, leftOutTotal: reached.length, notCode: status === "failed" ? notTheCode(log, { ...gaps, leftOut: reached }) : null };
}

// runner/src/test-command.ts
var TEST_NAME = /^(?:tests?|unit[-_:]?tests?|tests?[-_:](?:unit|ci|all|cov|coverage|integration|e2e))$/;
var TEST_FILE = /^(?:run[-_]?)?tests?(?:\.(?:sh|py|[cm]?js))?$/;
var PYTEST_OPTION = /^(?:-[vqsxl]*(?:r\w*|[mknWpo].*)?|--(?:cov(?:-[\w-]+)?|no-cov(?:-on-fail)?|tb|durations|maxfail|timeout(?:[-_]method)?|junit-?xml|disable-warnings|ignore|color|strict-markers|strict-config|dist|capture|verbose|showlocals|import-mode|random-order)(?:=.*)?)$/;
var JS_OPTION = /^(?:--|-[iwctRr]|--(?:run|ci|coverage(?:\.[\w.-]+)?|no-coverage|runInBand|maxWorkers|verbose|silent|forceExit|detectOpenHandles|config|reporters?|colors?|timeout|exit|recursive|require|project)(?:=.*)?)$/;
var NODE_OPTION = /^--(?:test|import|require|loader|test-reporter(?:-destination)?|test-concurrency|test-timeout|experimental-[\w-]+|enable-source-maps|no-warnings)(?:=.*)?$/;
var GO_OPTION = /^-(?:v|race|short|failfast|cover|coverprofile|covermode|coverpkg|timeout|tags|p|parallel|mod|shuffle|json|trimpath|ldflags|count=[1-9]\d*)(?:=.*)?$/;
var CARGO_OPTION = /^(?:-[vqpF]|--|--(?:workspace|all|all-features|no-default-features|features|release|locked|frozen|offline|verbose|quiet|lib|tests|all-targets|no-fail-fast|package|manifest-path|target|target-dir|nocapture|test-threads)(?:=.*)?)$/;
var UNITTEST_OPTION = /^(?:-[vqbfspt]|--(?:verbose|buffer|failfast|start-directory|pattern|top-level-directory)(?:=.*)?)$/;
var DJANGO_OPTION = /^(?:-v|--(?:parallel|keepdb|no-?input|settings|verbosity|failfast|shuffle)(?:=.*)?)$/;
var TOX_ENVIRONMENT = /^(?:py(?:py)?\d*|tests?|unit)$/;
var MAX_WORDS2 = 200;
var nameOf2 = (word) => word?.slice(word.lastIndexOf("/") + 1) ?? "";
var known = (args, option) => args.every((word) => !word.startsWith("$") && (!word.startsWith("-") || option.test(word)));
function afterOptions(words, plain, valued) {
  let i = 0;
  while (words[i]?.startsWith("-")) {
    if (valued?.test(words[i]))
      i += 2;
    else if (plain.test(words[i]))
      i++;
    else
      return [];
  }
  return words.slice(i);
}
function runsTests2(words) {
  const [command, ...args] = words;
  const program = nameOf2(command);
  const [first, ...rest] = args;
  switch (program) {
    case "sudo":
    case "env":
      return runsTests2(args.slice(Math.max(0, args.findIndex((word) => !/^\w+=/.test(word)))));
    case "timeout":
      return /^\d+[smh]?$/.test(first ?? "") && runsTests2(rest);
    case "xvfb-run":
      return runsTests2(afterOptions(args, /^(?:-a|--auto-servernum|--server-args=.*)$/));
    case "uvx":
      return runsTests2(afterOptions(args, /^--with=/, /^(?:--with|--python|-p)$/));
    case "uv":
      return first === "run" && runsTests2(afterOptions(rest, /^--(?:no-sync|frozen|locked|isolated|active|dev|all-extras|all-groups|no-default-groups|[\w-]+=.*)$/, /^(?:-p|--(?:python|extra|group|with))$/));
    case "poetry":
    case "pipenv":
      return first === "run" && runsTests2(rest);
    case "pdm":
    case "hatch":
      return first === "run" && (TEST_NAME.test(rest[0] ?? "") ? rest.length === 1 : runsTests2(rest));
    case "npx":
    case "bunx":
      return runsTests2(afterOptions(args, /^(?:-y|--yes|--no-install)$/));
    case "coverage": {
      const run = afterOptions(rest, /^(?:-[ap]|--(?:append|branch|parallel-mode|(?:source|omit|include|rcfile)=.*))$/);
      return first === "run" && (run.length > 0 ? isTestFile(run) : rest.includes("-m") && runsModule(afterOptions(rest.slice(rest.indexOf("-m")), /^-m$/)));
    }
    case "pytest":
    case "py.test":
    case "unittest":
    case "tox":
    case "nox":
      return runsModule([program, ...args]);
    case "vitest":
      return (first === undefined || first === "run" || first.startsWith("-")) && known(args, JS_OPTION);
    case "jest":
    case "mocha":
      return known(args, JS_OPTION);
    case "playwright":
      return first === "test" && known(rest, JS_OPTION);
    case "go":
      return first === "test" && known(rest, GO_OPTION);
    case "cargo": {
      const [verb, ...options] = first?.startsWith("+") ? rest : args;
      return verb === "test" && known(options, CARGO_OPTION) || verb === "nextest" && options[0] === "run" && known(options.slice(1), CARGO_OPTION);
    }
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      if (first === "exec" && program !== "bun")
        return runsTests2(rest[0] === "--" ? rest.slice(1) : rest);
      const [script, ...options] = first === "run" ? rest : args;
      if (first !== "run" && program === "npm" && script !== "test" && script !== "t")
        return false;
      if (first !== "run" && program === "yarn" && /^(?:jest|vitest|mocha|playwright)$/.test(script ?? ""))
        return runsTests2(args);
      return TEST_NAME.test(script === "t" ? "test" : script ?? "") && known(options, JS_OPTION);
    }
    case "make":
    case "just":
      return args.some((word) => TEST_NAME.test(word)) && known(args, /^-j\d*$/);
    case "node": {
      const at = args.indexOf("--test");
      if (at < 0)
        return isTestFile(args);
      return args.slice(0, at).every((word, i) => word.startsWith("-") || /^--(?:import|require|loader)$/.test(args[i - 1] ?? "")) && known(args, NODE_OPTION);
    }
    case "bash":
    case "sh":
      return isTestFile(args);
    default:
      if (!/^python(?:3(?:\.\d+)?)?$/.test(program))
        return command?.includes("/") === true && isTestFile(words);
      if (first === "-m")
        return runsModule(rest);
      return first !== undefined && nameOf2(first) === "manage.py" ? rest[0] === "test" && known(rest.slice(1), DJANGO_OPTION) : isTestFile(args);
  }
}
var isTestFile = ([file, ...args]) => TEST_FILE.test(nameOf2(file)) && known(args, /^$/);
function runsModule([module, ...args]) {
  switch (module) {
    case "pytest":
    case "py.test":
      return known(args, PYTEST_OPTION);
    case "unittest":
      return known(args, UNITTEST_OPTION);
    case "django":
      return args[0] === "test" && known(args.slice(1), DJANGO_OPTION);
    case "coverage":
      return runsTests2([module, ...args]);
    case "tox":
      return known(args, /^(?:-[vqrpem]|--|--(?:recreate|parallel))$/) && args.every((word, i) => args[i - 1] !== "-e" || TOX_ENVIRONMENT.test(word)) && !/^(?!run$)[a-z]/.test(args[0] ?? "");
    case "nox":
      return known(args, /^-[sr]$/) && args.every((word, i) => args[i - 1] !== "-s" || TOX_ENVIRONMENT.test(word));
    default:
      return false;
  }
}
var isTestCommand = (words) => words.length <= MAX_WORDS2 && runsTests2(words);

// runner/src/workflow.ts
var MAX_DERIVED_BYTES = 72 * 1024;
var MAX_WORKFLOW_BYTES = 256 * 1024;
var MAX_WORKFLOW_FILES = 32;
var WORKSPACE = "/work";
var RUNNER_TEMP = "/root/runner-temp";
var WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
var ACTION_PATH = /^(?:[^/]+\/)*action\.ya?ml$/i;
var TRIGGERS = ["push", "pull_request"];
var ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
var NAME_LIMIT = 120;
var oneLine = (text) => text.replace(/\s+/g, " ").trim().slice(0, NAME_LIMIT);
var comment = (text) => `# ${text.replace(/\s+/g, " ")}`;
var isMacOrWindows = (text) => /macos|windows/i.test(text);
var workspaceDir = (text) => {
  const resolved = posix2.resolve(WORKSPACE, text);
  return resolved === WORKSPACE || resolved.startsWith(`${WORKSPACE}/`) ? resolved : null;
};
function localActionPath(uses) {
  if (!uses.startsWith("./"))
    return null;
  const dir = posix2.normalize(uses.slice(2)).replace(/\/+$/, "");
  return dir.startsWith("..") ? null : dir;
}
function localAction(uses, actions) {
  const dir = localActionPath(uses);
  if (dir === null || actions === undefined || !Object.hasOwn(actions, dir))
    return null;
  const text = actions[dir];
  return text === undefined ? null : { dir, text };
}
function triggers(on) {
  if (typeof on === "string")
    return new Set([on]);
  if (Array.isArray(on))
    return new Set(on.filter((value) => typeof value === "string"));
  return new Set(Object.keys(asObj(on) ?? {}));
}
var matrixEntries = (value) => Array.isArray(value) ? value.map(asObj).filter((entry) => entry !== null) : [];
function matrixParts(job) {
  const matrix = asObj(asObj(job.strategy)?.matrix);
  const axes = Object.entries(matrix ?? {}).filter(([key, values]) => key !== "include" && key !== "exclude" && Array.isArray(values));
  const include = matrixEntries(matrix?.include);
  if (!matrix || axes.length === 0 && include.length === 0)
    return null;
  return { axes, include, exclude: matrixEntries(matrix.exclude) };
}
var MATRIX_JOB_LIMIT = 256;
var ITEM_COST = 64;
var SIZE_LIMIT = 1e5 * ITEM_COST;
var WORK_LIMIT = 2000000;
var matrixBudget = () => ({ work: WORK_LIMIT, size: SIZE_LIMIT });
var CONTAINER = /* @__PURE__ */ Symbol("container");
var textCost = (text) => ITEM_COST + text.length;
function valueSize(value) {
  if (value === null || typeof value !== "object")
    return ITEM_COST + (typeof value === "string" ? value.length : 0);
  if (Array.isArray(value))
    return ITEM_COST + value.reduce((sum, item) => sum + valueSize(item), 0);
  return ITEM_COST + Object.entries(value).reduce((sum, [key, item]) => sum + textCost(key) + valueSize(item), 0);
}
function duplicateCaseKeys(value) {
  if (value === null || typeof value !== "object")
    return false;
  if (Array.isArray(value))
    return value.some(duplicateCaseKeys);
  const seen = new Set;
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (seen.has(lower))
      return true;
    seen.add(lower);
    if (duplicateCaseKeys(item))
      return true;
  }
  return false;
}
function matrixDuplicateKeys(job) {
  const matrix = asObj(asObj(job.strategy)?.matrix);
  return matrix !== null && duplicateCaseKeys(matrix);
}
function sizedPairs(entry) {
  let size = ITEM_COST;
  const pairs = Object.entries(entry).map(([key, value]) => {
    const keyCost = textCost(key);
    const valueCost = valueSize(value);
    size += keyCost + valueCost;
    return { key, value, keyCost, valueCost, size: keyCost + valueCost };
  });
  return { pairs, size };
}
function* product(axes) {
  const at = axes.map(() => 0);
  for (;; ) {
    yield axes.map((values, i) => values[at[i]]);
    let i = axes.length - 1;
    while (i >= 0 && ++at[i] === axes[i]?.length)
      at[i--] = 0;
    if (i < 0)
      return;
  }
}
function matrixPlan(job, budget) {
  if (matrixDuplicateKeys(job)) {
    return { kind: "invalid", code: "matrix-duplicate-keys", reason: "matrix mapping has keys that differ only in letter case" };
  }
  const parts = matrixParts(job);
  if (!parts)
    return { kind: "ok", combos: [{}], shown: [{}] };
  if (parts.axes.some(([, values]) => values.length === 0))
    return { kind: "ok", combos: [], shown: [] };
  if (budget.work <= 0 || budget.size <= 0)
    return { kind: "too-large" };
  const charge = (size) => {
    budget.size -= size;
    return budget.size >= 0;
  };
  const spendWork = (work) => {
    budget.work -= work;
    return budget.work >= 0;
  };
  const children = new Map;
  let nextId = 1;
  const intern = (parent, key) => {
    let map = children.get(parent);
    if (!map)
      children.set(parent, map = new Map);
    const lower = key.toLowerCase();
    let id = map.get(lower);
    if (id === undefined)
      map.set(lower, id = nextId++);
    return id;
  };
  const buildLeaves = (value) => {
    const leaves = new Map;
    const visit = (path, item) => {
      if (item === null || typeof item !== "object") {
        leaves.set(path, item);
        return;
      }
      leaves.set(path, CONTAINER);
      for (const [key, child] of Object.entries(item))
        visit(intern(path, key), child);
    };
    visit(0, value);
    return leaves;
  };
  const axes = parts.axes.map(([key, values]) => {
    const keyCost = textCost(key);
    return values.map((value) => ({ key, value, keyCost, size: valueSize(value) }));
  });
  const axisOf = new Map(parts.axes.map(([key], index) => [key.toLowerCase(), index]));
  const isAxis = (key) => axisOf.has(key.toLowerCase());
  const filterOf = (sized) => {
    const axisPairs = sized.pairs.flatMap((pair) => {
      const axis = axisOf.get(pair.key.toLowerCase());
      return axis === undefined ? [] : [{ axis, pair }];
    });
    if (axisPairs.length > 0) {
      const filterSize = axisPairs.length === sized.pairs.length ? sized.size : ITEM_COST + axisPairs.reduce((sum, { pair }) => sum + pair.size, 0);
      if (!charge(filterSize))
        return null;
    }
    const leaves = [];
    for (const { axis, pair } of axisPairs) {
      for (const [path, value] of buildLeaves(pair.value))
        if (value !== CONTAINER)
          leaves.push({ axis, path, value });
    }
    const cost = leaves.reduce((sum, { value }) => sum + 1 + (typeof value === "string" ? Math.floor(value.length / 100) : 0), 1);
    const matches = (combo) => {
      for (const { axis, path, value } of leaves) {
        const axisValue = combo[axis];
        if (axisValue.leaves === undefined) {
          if (!charge(axisValue.size))
            return "too-large";
          axisValue.leaves = buildLeaves(axisValue.value);
        }
        const found = axisValue.leaves.get(path) ?? null;
        if (found === CONTAINER || typeof found === "string" && typeof value === "string" && found.length !== value.length)
          return false;
        if (!looseEqual(value, found))
          return false;
      }
      return true;
    };
    return { cost, matches };
  };
  const exclude = [];
  for (const entry of parts.exclude) {
    if (!Object.keys(entry).every(isAxis))
      continue;
    const filter = filterOf(sizedPairs(entry));
    if (filter === null)
      return { kind: "too-large" };
    exclude.push(filter);
  }
  const original = [];
  const originalSizes = [];
  for (const combo of axes.length > 0 ? product(axes) : []) {
    if (!spendWork(1 + axes.length))
      return { kind: "too-large" };
    let excluded = false;
    for (const { cost, matches } of exclude) {
      if (!spendWork(cost))
        return { kind: "too-large" };
      const verdict = matches(combo);
      if (verdict === "too-large")
        return { kind: "too-large" };
      excluded = verdict;
      if (excluded)
        break;
    }
    if (excluded)
      continue;
    const size = ITEM_COST + combo.reduce((sum, value) => sum + value.keyCost + value.size, 0);
    if (!charge(size))
      return { kind: "too-large" };
    original.push(combo);
    originalSizes.push(size);
    if (original.length > MATRIX_JOB_LIMIT)
      return { kind: "too-large" };
  }
  const shown = original.map((combo) => Object.fromEntries(combo.map(({ key, value }) => [key, value])));
  const shownSizes = [...originalSizes];
  const extras = original.map(() => new Map);
  for (const entry of parts.include) {
    const sized = sizedPairs(entry);
    const filter = filterOf(sized);
    if (filter === null)
      return { kind: "too-large" };
    const { cost, matches } = filter;
    const extraPairs = sized.pairs.filter((pair) => !isAxis(pair.key));
    let matched = false;
    for (const [index, combo] of original.entries()) {
      if (!spendWork(cost))
        return { kind: "too-large" };
      const verdict = matches(combo);
      if (verdict === "too-large")
        return { kind: "too-large" };
      if (!verdict)
        continue;
      matched = true;
      const map = extras[index];
      for (const pair of extraPairs) {
        const lower = pair.key.toLowerCase();
        const existing = map.get(lower);
        const size = existing === undefined ? pair.size : textCost(existing.key) + pair.valueCost;
        if (!charge(size))
          return { kind: "too-large" };
        map.set(lower, { key: existing?.key ?? pair.key, value: pair.value, size });
      }
    }
    if (matched)
      continue;
    if (!spendWork(1) || !charge(sized.size))
      return { kind: "too-large" };
    const added = Object.fromEntries([...sized.pairs.filter((pair) => isAxis(pair.key)), ...sized.pairs.filter((pair) => !isAxis(pair.key))].map((pair) => [pair.key, pair.value]));
    shown.push(added);
    shownSizes.push(sized.size);
    if (shown.length > MATRIX_JOB_LIMIT)
      return { kind: "too-large" };
  }
  const combos = [];
  for (let index = 0;index < shown.length; index++) {
    const map = extras[index];
    if (!map || map.size === 0) {
      combos.push(shown[index]);
      continue;
    }
    let size = shownSizes[index];
    for (const extra of map.values())
      size += extra.size;
    if (!charge(size))
      return { kind: "too-large" };
    combos.push(Object.fromEntries([...Object.entries(shown[index]), ...[...map.values()].map(({ key, value }) => [key, value])]));
  }
  return { kind: "ok", combos, shown };
}
function matrixCandidates(combos) {
  const lists = new Map;
  for (const combo of combos) {
    for (const [name, value] of Object.entries(combo)) {
      const key = name.toLowerCase();
      const values = lists.get(key);
      if (values)
        values.add(value);
      else
        lists.set(key, new Set([value]));
    }
  }
  return new Map([...lists].map(([key, values]) => [key, [...values]]));
}
function runnableCombos(combos) {
  const isOther = (value) => typeof value === "string" && isMacOrWindows(value);
  const all = [...combos.keys()];
  const linux = all.filter((index) => !Object.values(combos[index]).some(isOther));
  return linux.length > 0 ? linux : all;
}
function runnerLabels(runsOn) {
  const convert = (value) => typeof value === "number" ? numberText(value) : value;
  const text = scalarText(runsOn);
  if (text !== null)
    return [text];
  if (Array.isArray(runsOn))
    return runsOn.map(convert);
  const labels = asObj(runsOn)?.labels;
  const label = scalarText(labels);
  return label !== null ? [label] : Array.isArray(labels) ? labels.map(convert) : [];
}
var GITHUB_IMAGE = /^ubuntu-(?:latest|slim|\d\d\.\d\d)(?:-arm)?$/i;
function runnerEnvironment(runsOn, lookup) {
  const labels = asObj(runsOn)?.group === undefined ? runnerLabels(runsOn) : [];
  const isGithubs = (label) => {
    if (typeof label !== "string")
      return false;
    const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/s.exec(label)?.[1];
    if (whole === undefined)
      return GITHUB_IMAGE.test(label);
    let value = UNKNOWN;
    try {
      value = evaluate(whole, lookup);
    } catch {
      return false;
    }
    return GITHUB_IMAGE.test(value === UNKNOWN ? /\|\|\s*'([^']*)'\s*$/.exec(whole)?.[1] ?? "" : typeof value === "number" ? numberText(value) : String(value));
  };
  return labels.length > 0 && labels.every(isGithubs) ? "github-hosted" : null;
}
function runsOnLinux(runsOn, lists) {
  let linux = false;
  let other = false;
  let selfHosted = false;
  for (const label of runnerLabels(runsOn)) {
    if (typeof label !== "string")
      continue;
    if (label.includes("${{")) {
      const only = /^\$\{\{\s*matrix(?:\.([A-Za-z0-9_-]+)|\[\s*['"]([A-Za-z0-9_-]+)['"]\s*\])\s*\}\}$/.exec(label.trim());
      if (only && (lists.get((only[1] ?? only[2]).toLowerCase()) ?? []).some((value) => {
        const text = scalarText(value);
        return text !== null && !isMacOrWindows(text);
      })) {
        linux = true;
        continue;
      }
      const systems = [...label.matchAll(/'([^']*)'/g)].map((match) => match[1]);
      for (const [, dotAxis, bracketAxis] of label.matchAll(/matrix(?:\.([A-Za-z0-9_-]+)|\[\s*['"]([A-Za-z0-9_-]+)['"]\s*\])/g)) {
        const axis = (dotAxis ?? bracketAxis).toLowerCase();
        systems.push(...(lists.get(axis) ?? []).flatMap((value) => {
          const text = scalarText(value);
          return text === null ? [] : [text];
        }));
      }
      const known = systems.filter((system) => /ubuntu|linux|macos|windows/i.test(system));
      const linuxSystem = known.some((system) => /ubuntu|linux/i.test(system));
      linux ||= known.length === 0 || linuxSystem;
      if (known.length > 0 && !linuxSystem)
        other = true;
    } else if (/ubuntu|linux/i.test(label))
      linux = true;
    else if (isMacOrWindows(label))
      other = true;
    else if (label === "self-hosted")
      selfHosted = true;
  }
  return linux || selfHosted && !other;
}
var NAME_ORDER = [/(?<!la)test(?!ed|s?[-_ ]*passed)/i, /latest/i, /test/i, /(^|[^a-z])ci([^a-z]|$)|check/i, /build/i, /(?:)/];
var delivers = (name) => /deploy|publish|release|testflight/i.test(name.replace(/(?:check|build)[-_ ]*release|release[-_ ]*(?:check|build)|\b(?:not|never|without)\b[^.,;()]*/gi, ""));
function isDeliveryJob(id, job) {
  const label = [id, asText(job.name) ?? ""].join(" ");
  return delivers(label) && !/(?<!la|at)test(?!flight|[-_ ]?pypi)/i.test(label);
}
var onlyNamedDelivery = (id, job) => isDeliveryJob(id, job) && !/(?:^|[^a-z])ci(?:[^a-z]|$)|check|build|lint|verif|valid/i.test(`${id} ${asText(job.name) ?? ""}`);
var GATE_COMMAND = /(?:(if|elif|then|else|do|!)|(\[\[)|echo|printf|exit|test|\[|true|false|:|for|fi|done|continue|break)(?=[\s;]|$)/y;
var GATE_END = /[\r\n;]|&&|\|\|/y;
var GATE_WORD = /"(?:[^"\\$`]|\\[^$\n]|\$(?=\w)|\$\{\w+\}|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\})*"|'(?:[^'$`]|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\})*'|\$\w+|\$\{\w+\}|\$\{\{\s*(?:needs\.[\w-]+\.(?:result|outputs\.[\w-]+)|contains\(\s*needs\.\*\.result\s*,\s*'\w+'\s*\)|toJSON\(\s*needs\s*\))\s*\}\}|(?:>>[ \t]*(?:"\$GITHUB_STEP_SUMMARY"|"\$\{GITHUB_STEP_SUMMARY\}"|\$GITHUB_STEP_SUMMARY|\$\{GITHUB_STEP_SUMMARY\})|>&2)(?=[\s;]|$)|[\w.\/:=!,%@+-]+|\]/y;
var GATE_SPACE = /[ \t]+/y;
var GATE_STEP_KEYS = new Set(["name", "id", "if", "env", "run", "shell", "timeout-minutes"]);
var READS_NEEDS = /\bneeds(?:\.|\[|\s*\))/;
var STARTUP_ENV = /^(?:BASH|LD_|PATH$|ENV$)/;
function onlyChecks(run) {
  let at = 0;
  let command = true;
  let condition = false;
  const next = (pattern) => {
    pattern.lastIndex = at;
    const found = pattern.exec(run);
    if (found)
      at = pattern.lastIndex;
    return found;
  };
  while (at < run.length) {
    const spaced = next(GATE_SPACE) !== null || at === 0 || /[\n;]/.test(run[at - 1]);
    if (at === run.length)
      break;
    if (spaced && run[at] === "#") {
      const end = run.indexOf(`
`, at);
      const comment = run.slice(at, end < 0 ? run.length : end);
      if (comment.includes("${{"))
        return false;
      at += comment.length;
    } else if (condition && spaced && run.startsWith("]]", at)) {
      at += 2;
      condition = false;
    } else if (next(GATE_END)) {
      command = !condition;
    } else if (command) {
      const word = next(GATE_COMMAND);
      if (!word)
        return false;
      command = word[1] !== undefined;
      condition = word[2] !== undefined;
    } else if (!next(GATE_WORD))
      return false;
  }
  return !condition;
}
function gateOnly(job, workflow) {
  if (job.needs === undefined || !Array.isArray(job.steps) || job.steps.length === 0)
    return false;
  const steps = job.steps.map((step) => asObj(step) ?? {});
  if (!steps.every((step) => asText(step.run) !== null && Object.keys(step).every((key) => GATE_STEP_KEYS.has(key))))
    return false;
  const shells = [...steps, ...[workflow, job].map((owner) => asObj(asObj(owner.defaults)?.run) ?? {})].map(({ shell }) => shell);
  if (!shells.every((shell) => shell === undefined || shell === "bash"))
    return false;
  if ([workflow, job, ...steps].some(({ env }) => env !== undefined && (asObj(env) === null || Object.keys(asObj(env) ?? {}).some((name) => STARTUP_ENV.test(name)))))
    return false;
  const reads = [job, ...steps].some((part) => {
    const texts = [...Object.values(asObj(part.env) ?? {}).map(asText), asText(part.run)?.replace(/(^|[\s;])#[^\n]*/g, "$1")];
    return [asText(part.if), ...texts.flatMap((text) => text?.match(/\$\{\{[^{}]*\}\}/g) ?? [])].some((text) => READS_NEEDS.test(text?.replace(/'[^']*'/g, "''") ?? ""));
  });
  return reads && steps.every((step) => onlyChecks(asText(step.run) ?? ""));
}
function rankJob(file, id, job, workflow, order) {
  const label = [id, asText(job.name) ?? ""].join(" ");
  const last = isDeliveryJob(id, job);
  const tier = NAME_ORDER.findIndex((pattern) => pattern.test(last ? label.replace(/latest/gi, "") : label));
  const fileScore = /(?<!la)test|ci/i.test(posix2.basename(file)) ? 0 : 1;
  return [last ? 1 : 0, gateOnly(job, workflow) ? 1 : 0, tier, job.needs === undefined ? 0 : 1, fileScore, order];
}
var JOB_PROBLEM_TEXT = {
  "reusable-workflow": "reusable workflow job",
  "runs-on-not-linux": "runs-on is not linux",
  services: "uses services",
  container: "uses a container",
  "if-secrets": "if references secrets",
  "no-steps": "no steps"
};
function jobProblems(job, lists) {
  const problems = [];
  if (job.uses !== undefined)
    problems.push("reusable-workflow");
  if (!runsOnLinux(job["runs-on"], lists))
    problems.push("runs-on-not-linux");
  if (job.services !== undefined)
    problems.push("services");
  if (job.container !== undefined)
    problems.push("container");
  const condText = asText(job.if);
  if (condText !== null && conditionReferencesSecrets(condText))
    problems.push("if-secrets");
  if (!Array.isArray(job.steps))
    problems.push("no-steps");
  return problems;
}
function ineligible(job, lists) {
  const [problem] = jobProblems(job, lists);
  return problem === undefined ? null : JOB_PROBLEM_TEXT[problem];
}
function collectCandidates(sources) {
  const out = [];
  const budget = matrixBudget();
  let order = 0;
  for (const source of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    let workflow;
    try {
      workflow = asObj(parseYaml(source.text));
    } catch {
      continue;
    }
    const jobs = asObj(workflow?.jobs);
    if (!workflow || !jobs || !TRIGGERS.some((event) => triggers(workflow.on).has(event)))
      continue;
    for (const [id, value] of Object.entries(jobs)) {
      const job = asObj(value);
      if (!job)
        continue;
      const plan = matrixPlan(job, budget);
      if (plan.kind !== "ok" || plan.combos.length === 0 || ineligible(job, matrixCandidates(plan.combos)) !== null)
        continue;
      out.push({ file: source.path, id, job, workflow, combos: runnableCombos(plan.combos).map((index) => ({ matrix: plan.combos[index], index })), rank: rankJob(source.path, id, job, workflow, order++) });
    }
  }
  return out.sort((a, b) => {
    for (let i = 0;i < a.rank.length; i++)
      if (a.rank[i] !== b.rank[i])
        return a.rank[i] - b.rank[i];
    return 0;
  });
}
function matrixValue(matrix, path) {
  let current = matrix;
  for (const part of path) {
    const inner = asObj(current);
    if (!inner)
      return null;
    const key = Object.hasOwn(inner, part) ? part : Object.keys(inner).find((name) => name.toLowerCase() === part.toLowerCase());
    if (key === undefined)
      return null;
    current = inner[key];
  }
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" || current === null ? current : UNKNOWN;
}
var PUSH_EVENT_KEYS = new Set(["after", "base_ref", "before", "commits", "compare", "created", "deleted", "enterprise", "forced", "head_commit", "installation", "organization", "pusher", "ref", "repository", "sender"]);
function githubValue(ctx, path) {
  const { sha, repository, event } = ctx;
  const [owner = "", name = ""] = repository.split("/");
  const isPush = event === undefined || event.name === "push";
  const known = [
    [["workspace"], WORKSPACE],
    [["sha"], sha],
    [["repository"], repository],
    [["repository_owner"], owner],
    [["event_name"], event?.name ?? "push"],
    [["head_ref"], event ? event.headRef : ""],
    [["base_ref"], event ? event.baseRef : ""],
    [["server_url"], "https://github.com"],
    [["api_url"], "https://api.github.com"],
    [["graphql_url"], "https://api.github.com/graphql"],
    [["event", "repository", "name"], name],
    [["event", "repository", "full_name"], repository]
  ];
  if (isPush)
    known.push([["event", "after"], sha], [["event", "head_commit", "id"], sha]);
  if (event !== undefined)
    known.push([["event", "action"], event.action]);
  const value = known.find(([key]) => key.length === path.length && key.every((part, index) => part === path[index]))?.[1];
  if (value !== undefined)
    return value;
  return isPush && path[0] === "event" && path[1] !== undefined && !PUSH_EVENT_KEYS.has(path[1].toLowerCase()) ? "" : UNKNOWN;
}
function lookupFor(state) {
  return ([root, ...rest]) => {
    switch (root) {
      case "matrix":
        return matrixValue(state.matrix, rest);
      case "env":
        return state.masked.has(rest[0]) ? "" : own(state.env, rest[0]) ?? UNKNOWN;
      case "inputs":
        return state.inputs ? own(state.inputs, rest[0].toLowerCase()) ?? null : "";
      case "steps":
        if (rest[0] === undefined || !Object.hasOwn(state.steps, rest[0]))
          return Object.keys(state.steps).some((id) => id.toLowerCase() === rest[0]?.toLowerCase()) ? UNKNOWN : "";
        if (rest[1] === "outcome" || rest[1] === "conclusion")
          return state.steps[rest[0]];
        return (rest[1] === "outputs" ? own(own(state.cacheOutputs, rest[0]), rest[2]) : undefined) ?? UNKNOWN;
      case "runner":
        if (rest[0] === "environment" && rest.length === 1)
          return state.around.environment ?? UNKNOWN;
        return own({ os: "Linux", arch: "X64", temp: RUNNER_TEMP, name: "openci" }, rest[0]) ?? UNKNOWN;
      case "github":
        if (rest[0] === "action_path")
          return state.actionPath ?? UNKNOWN;
        return githubValue(state.ctx, rest);
      default:
        return UNKNOWN;
    }
  };
}
function runtimeLookupFor(state, stepEnv) {
  const staticLookup = lookupFor(state);
  const masked = new Set(state.masked);
  for (const name of stepEnv.leftOut)
    masked.add(name);
  for (const name of Object.keys(stepEnv.values))
    masked.delete(name);
  return (path) => {
    const [root, ...rest] = path;
    if (root === "env") {
      const name = rest[0];
      if (name !== undefined) {
        if (masked.has(name))
          return "";
        const declared = own(stepEnv.values, name);
        if (declared !== undefined)
          return declared;
        if (ENV_NAME.test(name))
          return { runtimeVariable: name };
      }
      return staticLookup(path);
    }
    if (root === "steps") {
      const id = rest[0];
      const property = rest[1];
      const vars = id === undefined ? undefined : own(state.stepVars, id);
      if (vars && (property === "outcome" || property === "conclusion")) {
        return { runtimeVariable: property === "outcome" ? vars.outcome : vars.conclusion };
      }
    }
    return staticLookup(path);
  };
}
var refLookup = (lookup, isPushed, sha) => (path) => path[0] === "github" && (path[1] === "ref" || path[1] === "ref_name") || path[0] === "env" && isPushed(path[1] ?? "") ? new UnknownName(sha) : lookup(path);
function asksSecret(text, state) {
  return referencesSecrets(text) || templateSources(text).some((source) => [...source.matchAll(/\binputs\.([\w-]+)/g)].some(([, name = ""]) => state.secretInputs.has(name.toLowerCase())));
}
function resolveEnv(block, state, notes) {
  const values = {};
  const leftOut = [];
  const omitted = new Set;
  const unsure = new Set;
  const pushed = [];
  const masked = new Set(state.masked);
  const baseLookup = lookupFor(state);
  const lookup = (path) => {
    if (path[0] !== "env")
      return baseLookup(path);
    const name = path[1];
    if (name !== undefined && masked.has(name))
      return "";
    if (name !== undefined && Object.hasOwn(values, name))
      return values[name];
    return own(state.env, name) ?? UNKNOWN;
  };
  const known = (path) => {
    const name = path[1] ?? "";
    return path[0] === "env" && (unsure.has(name) || omitted.has(name) || state.unsure.has(name) && !Object.hasOwn(values, name)) ? UNKNOWN : lookup(path);
  };
  for (const [name, value] of Object.entries(asObj(block) ?? {})) {
    const text = asText(value);
    if (text === null || !ENV_NAME.test(name))
      continue;
    if (asksSecret(text, state)) {
      notes.push(`env ${name} left out: it references secrets`);
      leftOut.push(name);
      omitted.add(name);
      masked.add(name);
      continue;
    }
    if (hasUnknown(text, known)) {
      unsure.add(name);
      const ref = refLookup(known, (other) => pushed.includes(other) || state.pushed.has(other) && !Object.hasOwn(values, other) && !leftOut.includes(other) && !omitted.has(other), state.ctx.sha);
      if (!hasUnknownExpression(text, ref) && interpolate(text, ref) === state.ctx.sha)
        pushed.push(name);
    }
    values[name] = interpolate(text, lookup);
  }
  return { values, leftOut, unsure: [...unsure], pushed };
}
function applyEnv(state, layer) {
  const env = { ...state.env, ...layer.values };
  const masked = new Set(state.masked);
  for (const name of layer.leftOut) {
    delete env[name];
    masked.add(name);
  }
  for (const name of Object.keys(layer.values))
    masked.delete(name);
  state.unsure = unsureWith(state, layer);
  state.pushed = pushedWith(state, layer);
  state.env = env;
  state.masked = masked;
}
function unsureWith(state, layer) {
  const known = new Set(Object.keys(layer.values));
  return new Set([...[...state.unsure].filter((name) => !known.has(name)), ...layer.leftOut, ...layer.unsure]);
}
var pushedWith = (state, layer) => new Set([...[...state.pushed].filter((name) => !Object.hasOwn(layer.values, name) && !layer.leftOut.includes(name)), ...layer.pushed]);
function overlayEnv(outer, inner) {
  if (!outer)
    return inner;
  const values = { ...outer.values, ...inner.values };
  for (const name of inner.leftOut)
    delete values[name];
  const unsure = [...outer.unsure.filter((name) => !Object.hasOwn(inner.values, name)), ...inner.unsure].filter((name) => Object.hasOwn(values, name));
  const pushed = [...outer.pushed.filter((name) => !Object.hasOwn(inner.values, name)), ...inner.pushed].filter((name) => Object.hasOwn(values, name));
  return { values, leftOut: [...new Set([...outer.leftOut, ...inner.leftOut])].filter((name) => !(name in values)), unsure, pushed };
}
function recordStep(state, step, compiled, slot) {
  const id = asText(step.id);
  if (!id)
    return;
  state.stepVars[id] = { outcome: `OPENCI_STEP_OUTCOME[${slot}]`, conclusion: `OPENCI_STEP_CONCLUSION[${slot}]` };
  const unset = compiled.report.detail === CONDITION_FALSE || /^actions\/cache(?:\/restore)?@/i.test(asText(step.uses) ?? "");
  state.cacheOutputs[id] = unset ? { "cache-hit": "", "cache-matched-key": "" } : { "cache-hit": NO_HIT };
  state.steps[id] = compiled.report.outcome === "skipped" ? "skipped" : compiled.continues || compiled.conditional ? UNKNOWN : "success";
}
var exportLines = (env) => Object.entries(env).map(([name, value]) => `export ${name}=${sq(value)}`);
var NOT_NEEDED = ["swatinem/rust-cache", "actions/cache", "actions/upload-artifact", "codecov/"];
function hasUnknownExpression(text, lookup) {
  for (const source of templateSources(text)) {
    try {
      const value = evaluate(source, lookup);
      if (value === UNKNOWN || value === null)
        return true;
    } catch {
      return true;
    }
  }
  return false;
}
var SPARSE_DETAIL = "only the files of sparse-checkout";
var SPARSE_INPUTS = new Set(["repository", "ref", "clean", "fetch-depth", "fetch-tags", "filter", "persist-credentials", "set-safe-directory", "show-progress", "sparse-checkout", "sparse-checkout-cone-mode", "submodules"]);
var CHECKOUT_WITHOUT_SPARSE = new Set("01aecccf739c 0717577d4573 0b496e91ec7a 1e204e9a9253 2036a08e25fa 24cb90801772 2541b1294d27 28c7f3d2b516 50fbc622fc4e 544eadc6bf3d 5a4ac9002d0b 722adc63f1aa 755da8c3cf11 7884fcad6b5d 83b7061638ee 86f86b36ef15 8e5e7e5ab8b3 8f4b7f848644 93ea575cb5d8 95784fc5bbed a12a3943b4bd a2ca40438991 a6747255bd19 a81bbbf8298c aabbfeb2ce60 ac593985615e af513c7a0160 b4483adec309 dc323e67f16f dcd71f646680 e2f20e631ae6 ec3a7ce11313 ec3afacf7f60 ee0669bd1cc5 f25a3a9f25bd".split(" "));
var FILES_UNTOUCHED = /^actions\/(?:setup-|cache(?:\/|$)|(?:upload|download)-artifact$)/;
var isCheckoutStep = (step) => /^actions\/checkout@/i.test((asText(step.uses) ?? "").trim());
function hasSparseInput(ref) {
  if (/^[0-9a-f]{40}$/i.test(ref))
    return !CHECKOUT_WITHOUT_SPARSE.has(ref.slice(0, 12).toLowerCase());
  const [, major, minor, patch] = /^v(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(ref) ?? [];
  if (major === undefined || Number(major) < 3)
    return false;
  return Number(major) > 3 || minor === undefined || Number(minor) > 5 || Number(minor) === 5 && Number(patch) >= 3;
}
function isComposite(action) {
  try {
    return (asText(asObj(asObj(parseYaml(action))?.runs)?.using) ?? "").trim().toLowerCase() === "composite";
  } catch {
    return false;
  }
}
function keepsFiles(step, ctx) {
  const uses = asText(step?.uses)?.trim();
  if (step === null || uses === undefined)
    return step !== null;
  if (uses.startsWith("./")) {
    const text = localAction(uses, ctx.actions)?.text;
    return text !== undefined && isComposite(text) && ![...text.matchAll(/\buses\b['"]?\s*:\s*['"]?([^\s'"#]+)/g)].some(([, inner]) => !keepsFiles({ uses: inner }, { ...ctx, actions: {} }));
  }
  const action = uses.split("@")[0].toLowerCase();
  if (action === "actions/checkout")
    return false;
  const given = Object.fromEntries(Object.entries(asObj(step.with) ?? {}).map(([key, value]) => [key, asText(value) ?? ""]));
  return FILES_UNTOUCHED.test(action) || mapAction(uses, given, ctx, new Set).outcome === "mapped";
}
function sparseCheckout(step, others, ctx) {
  const uses = (asText(step.uses) ?? "").trim();
  if (!ctx.sparse || step.if !== undefined || !hasSparseInput(uses.split("@")[1] ?? ""))
    return null;
  const given = asObj(step.with) ?? {};
  for (const [name, value] of Object.entries(given)) {
    const text = (asText(value) ?? "${{").replace(name === "ref" ? /^\$\{\{\s*github\.sha\s*\}\}$/ : name === "repository" ? /^\$\{\{\s*github\.repository\s*\}\}$/ : /(?!)/, "");
    if (!SPARSE_INPUTS.has(name) || text.includes("${{"))
      return null;
  }
  const patterns = (asText(given["sparse-checkout"]) ?? "").split(`
`).map((line) => line.trim()).filter((line) => line !== "");
  if (patterns.length === 0 || !others.every((other) => keepsFiles(asObj(other), ctx)))
    return null;
  return { cone: ((asText(given["sparse-checkout-cone-mode"]) ?? "").trim() || "true").toUpperCase() === "TRUE", patterns };
}
function mapAction(uses, inputs, ctx, unknownInputs, sparse = null) {
  const [name = "", ref = ""] = uses.split("@");
  const action = name.toLowerCase();
  const runtime = own(RUNTIME_NOTES, action);
  if (runtime) {
    const request = runtimeRequest(runtime, inputs, unknownInputs, ctx);
    if (request === null) {
      const pythonShim = action === "actions/setup-python" ? ' && { command -v python >/dev/null 2>&1 || ln -s "$(command -v python3)" /usr/local/bin/python; }' : "";
      return { outcome: "mapped", detail: `mounted ${runtime.label} on PATH`, command: `openci_note ${sq(`${uses}: using the mounted ${runtime.label}:`)} "$(${runtime.version} 2>&1 | head -n1)"${pythonShim}` };
    }
    return { outcome: "mapped", detail: `mounted ${runtime.label} on PATH`, runtime: request, command: `openci_runtime ${sq(uses)} ${runtime.eco} ${request.key} ${sq(request.spec ?? "?")}` };
  }
  if (action === "actions/checkout") {
    inputs = Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.trim()]));
    const repository = inputs.repository;
    if (repository !== undefined) {
      if (unknownInputs.has("repository"))
        return { outcome: "skipped", detail: "checks out an unknown repository" };
      if (repository !== "" && repository.toLowerCase() !== ctx.repository.toLowerCase())
        return { outcome: "skipped", detail: `checks out another repository (${oneLine(repository)})` };
    }
    if (unknownInputs.has("ref"))
      return { outcome: "skipped", detail: "checks out an unknown ref" };
    const ref = (inputs.ref ?? "").trim();
    if (ref !== "" && ref.toLowerCase() !== ctx.sha.toLowerCase())
      return { outcome: "skipped", detail: `checks out another ref (${oneLine(ref)})` };
    if (unknownInputs.has("path"))
      return { outcome: "skipped", detail: "checks out into an unknown path" };
    const submodules = /^(true|recursive)$/i.test(inputs.submodules ?? "") ? inputs.submodules.toLowerCase() : "false";
    const depth = /^\d{1,6}$/.test(inputs["fetch-depth"] ?? "") ? inputs["fetch-depth"] : "1";
    const path = inputs.path ?? "";
    const checkout = `openci_checkout ${submodules} ${depth}`;
    if (sparse)
      return { outcome: "mapped", detail: SPARSE_DETAIL, command: `openci_sparse ${depth} ${sparse.cone} ${sparse.patterns.map(sq).join(" ")} && ${checkout}` };
    if (path.trim() === "")
      return { outcome: "mapped", detail: "source is already at /work", command: checkout };
    const target = workspaceDir(path);
    if (target === null)
      return { outcome: "skipped", detail: `checks out outside the workspace (${oneLine(path)})` };
    if (target === WORKSPACE)
      return { outcome: "mapped", detail: "source is already at /work", command: checkout };
    const relative = target.slice(`${WORKSPACE}/`.length);
    return {
      outcome: "mapped",
      detail: `checks out the source at ${target}`,
      command: `${checkout} && openci_note ${sq(`${uses}: checks out the source at ${target}`)} && mkdir -p ${sq(target)} && tar -C ${sq(WORKSPACE)} --no-wildcards --exclude=${sq(`./${relative}`)} -cf - . | tar -C ${sq(target)} -xf -`
    };
  }
  if (action === "dtolnay/rust-toolchain" || action === "actions-rs/toolchain" || action === "actions-rust-lang/setup-rust-toolchain") {
    const toolchain = inputs.toolchain || (/^(stable|beta|nightly(-[\d-]+)?|\d+\.\d+(\.\d+)?)$/.test(ref) ? ref : "stable");
    const list = (text) => (text ?? "").split(/[\s,]+/).filter(Boolean);
    return { outcome: "mapped", detail: `rustup toolchain ${toolchain}`, command: rustupInstall({ toolchain, components: list(inputs.components), targets: list(inputs.targets ?? inputs.target) }) };
  }
  if (action === "taiki-e/install-action") {
    const spec = inputs.tool ?? (/^v\d/.test(ref) ? "" : ref);
    const tools = spec.split(/[\s,]+/).filter(Boolean).map((t) => t.replace(/@latest$/, "").replace(/^nextest(?=@|$)/, "cargo-nextest"));
    if (tools.length === 0 || !tools.every((t) => /^[A-Za-z0-9._-]+(@[A-Za-z0-9.+_-]+)?$/.test(t)))
      return { outcome: "skipped", detail: `unsupported tool list ${oneLine(spec)}` };
    return { outcome: "mapped", detail: `cargo-binstall ${tools.join(" ")}`, command: `{ ${BINSTALL_INSTALL} && cargo-binstall --no-confirm ${tools.map(sq).join(" ")} >&2; } || openci_note ${sq(`${tools.join(" ")} could not be installed`)}` };
  }
  if (action === "astral-sh/setup-uv")
    return { outcome: "mapped", detail: "uv installed with the astral.sh installer", command: UV_INSTALL };
  if (action === "goto-bus-stop/setup-zig" || action === "mlugg/setup-zig")
    return { outcome: "mapped", detail: `zig ${oneLine(inputs.version || "of build.zig.zon or the latest release")}`, command: `openci_zig ${sq(inputs.version ?? "")}` };
  if (NOT_NEEDED.some((prefix) => action.startsWith(prefix)))
    return { outcome: "mapped", detail: "not needed (cache, artifact or coverage upload)" };
  return { outcome: "skipped", detail: `unsupported action ${oneLine(uses)}` };
}
var CONDITION_FALSE = "condition is false";
function stringsOf(step) {
  const text = (value) => {
    const text = asText(value);
    return text === null ? [] : [text];
  };
  const given = (asText(step.uses) ?? "").startsWith("./") ? [] : Object.values(asObj(step.with) ?? {}).flatMap(text);
  return [...text(step.run), ...text(step.uses), ...text(step["working-directory"]), ...given];
}
function continueOnError(value, lookup) {
  const text = asText(value);
  return text !== null && condition(text, lookup) === true;
}
function holdOf(step, state) {
  const layer = overlayEnv(state.actionEnv, resolveEnv(step.env, state, []));
  const unsure = unsureWith(state, layer);
  const values = { ...state.env, ...layer.values };
  const lookup = lookupFor({ ...state, env: values });
  if (step.run !== undefined)
    return runHold(step, lookup, unsure, values);
  if (!isCheckoutStep(step))
    return null;
  const known = (path) => path[0] === "env" && unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path);
  const { inputs, unknownInputs } = actionInputs(step, state, known, layer);
  const mapped = mapAction(asText(step.uses) ?? "", inputs, state.ctx, unknownInputs);
  return mapped.outcome === "skipped" ? mapped.detail : null;
}
function actionInputs(step, state, lookup, env) {
  const inputs = {};
  const unknownInputs = new Set;
  const checkout = isCheckoutStep(step);
  const unsure = checkout ? unsureWith(state, env) : new Set;
  const pushed = checkout ? pushedWith(state, env) : new Set;
  const known = (path) => path[0] === "env" && unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path);
  for (const [key, value] of Object.entries(asObj(step.with) ?? {})) {
    const text = asText(value) ?? "";
    const values = checkout && key === "ref" ? refLookup(known, (name) => pushed.has(name), state.ctx.sha) : checkout && key === "repository" ? known : lookup;
    if (hasUnknownExpression(text, values))
      unknownInputs.add(key);
    inputs[key] = interpolate(text, values);
  }
  return { inputs, unknownInputs };
}
function compileStep(step, n, slot, state, defaults, notes) {
  const compiled = compileOnly(step, n, slot, state, defaults, notes);
  if (compiled.report.detail === CONDITION_FALSE)
    return compiled;
  const hold = compiled.hold ?? holdOf(step, state);
  return hold === null ? compiled : { ...compiled, hold };
}
var preparation = new WeakMap;
function preparesOnly(step, run) {
  const known = preparation.get(step) ?? isPreparation(run);
  preparation.set(step, known);
  return known;
}
function compileOnly(step, n, slot, state, defaults, notes) {
  const ownEnv = resolveEnv(step.env, state, notes);
  const stepEnv = overlayEnv(state.actionEnv, ownEnv);
  const masked = new Set(state.masked);
  for (const name of stepEnv.leftOut)
    masked.add(name);
  for (const name of Object.keys(stepEnv.values))
    masked.delete(name);
  const lookup = lookupFor({ ...state, env: { ...state.env, ...stepEnv.values }, masked });
  const run = asText(step.run);
  const uses = asText(step.uses);
  const rawName = asText(step.name);
  const name = oneLine(interpolate(rawName ?? (run ? run.split(`
`).find((line) => line.trim() !== "") ?? "run" : uses ?? `step ${n}`), lookup)) || `step ${n}`;
  const stepId = asText(step.id);
  const mark = (outcome, conclusion) => stepId === null ? [] : [`OPENCI_STEP_OUTCOME[${slot}]=${outcome}`, `OPENCI_STEP_CONCLUSION[${slot}]=${conclusion}`];
  const text = uses === null ? run ?? "" : `${uses} ${JSON.stringify(step.with ?? {})}`;
  const guard = asText(step.if);
  let gate = null;
  const gated = (lines) => gate === null ? lines : [...gate.setup, `if ${gate.test}; then`, ...lines, "else", `echo ${sq(`[openci] step ${n}: ${name} - skipped: ${CONDITION_FALSE}`)}`, ...mark("skipped", "skipped"), "fi"];
  const command = run === null ? "" : interpolate(run, lookup);
  const filled = run === null ? undefined : { command, env: { ...state.env, ...stepEnv.values } };
  const delivery = filled === undefined ? "none" : deliveryOf(filled.command, filled.env);
  const sending = delivery !== "none" || uses !== null && run === null && actionSends(interpolate(uses, lookup), asText(asObj(step.with)?.push) ?? undefined);
  const skip = (reason, more = {}) => {
    if (reason !== CONDITION_FALSE && !(uses !== null && hasNoEffect(uses)))
      state.gaps.leftOut.push({ step: String(n), name, reason, sets: more.sets ?? setsUp(uses, run), ...sending ? { pushes: reason === NEVER_SENDS ? pushedRefs(command) : [] } : {} });
    return { report: { name, outcome: "skipped", detail: reason }, lines: gated([`echo ${sq(`[openci] step ${n}: ${name} - skipped: ${reason}`)}`, ...mark("skipped", "skipped")]), continues: false, conditional: false, check: false, filled, ...more.hold === undefined ? {} : { hold: more.hold } };
  };
  const asksSecrets = stringsOf(step).some((part) => asksSecret(part, state));
  if (guard !== null) {
    if (conditionReferencesSecrets(guard))
      return skip("references secrets");
    const verdict = condition(guard, lookup);
    if (verdict === null) {
      gate = runtimeCondition(guard, runtimeLookupFor(state, stepEnv));
      if (gate === null)
        return skip(asksSecrets ? "references secrets" : "condition depends on something the runner cannot know");
    } else if (!verdict)
      return skip(CONDITION_FALSE);
  }
  if (delivery === "only")
    return skip(NEVER_SENDS);
  if (asksSecrets)
    return skip("references secrets");
  if (delivery === "with-tests")
    throw new SendsWithTests;
  const secrets = [...ownEnv.leftOut, ...[...masked].filter((name) => !ownEnv.leftOut.includes(name) && new RegExp(`\\b${name}\\b`).test(text))];
  if (secrets.length > 0)
    state.gaps.blanked.push({ step: String(n), name, secrets, delivers: onlyDelivers(`${name} ${text}`) });
  const header = `echo ${sq(`[openci] step ${n}: ${name}`)}`;
  const continues = continueOnError(step["continue-on-error"], lookup);
  const success = mark("success", "success");
  const succeeded = success.length > 0 ? success : [":"];
  const failed = `echo "[openci] step ${n} failed (exit $?) - continue-on-error"`;
  const fail = state.inFunction ? `{ local rc=$?; echo "[openci] step ${n} failed (exit $rc)"; return "$rc"; }` : `openci_fail ${n} $?`;
  if (uses !== null && run === null) {
    const { inputs, unknownInputs } = actionInputs(step, state, lookup, stepEnv);
    const usesText = interpolate(uses, lookup);
    if (usesText.startsWith("./")) {
      const action = compileLocalAction(usesText, step, n, state, continues, stepEnv, notes);
      if ("reason" in action)
        return skip(action.reason, action);
      const execution = action.call === null ? [...action.lines, ...success] : [...action.lines, `if ${action.call}; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "openci_load", "fi"];
      return { report: { name, outcome: action.outcome, detail: action.detail }, lines: gated([header, ...execution, ...action.restore]), continues, conditional: gate !== null, check: action.check };
    }
    const sparse = isCheckoutStep(step) ? sparseCheckout(step, [...state.around.before, ...state.around.after], state.ctx) : null;
    const mapped = mapAction(usesText, inputs, state.ctx, unknownInputs, sparse);
    if (mapped.outcome === "skipped")
      return skip(sending ? NEVER_SENDS : mapped.detail);
    if (mapped.runtime)
      state.runtimes.push(mapped.runtime);
    if (!mapped.command)
      return { report: { name, outcome: "mapped", detail: mapped.detail }, lines: gated([`echo ${sq(`[openci] step ${n}: ${name} - ${mapped.detail}`)}`, ...success]), continues, conditional: gate !== null, check: false };
    state.gaps.own.push(String(n));
    const execution = continues ? [`if { ${mapped.command}; }; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "fi"] : [`{ ${mapped.command}; } || ${fail}`, ...success];
    return { report: { name, outcome: "mapped", detail: mapped.detail }, lines: gated([header, ...execution, "openci_load"]), continues, conditional: gate !== null, check: false };
  }
  if (run === null)
    return skip("neither run nor uses");
  const shell = interpolate(asText(step.shell) ?? defaults.shell ?? "", lookup).trim().toLowerCase();
  if (shell !== "" && shell !== "bash" && shell !== "sh")
    return skip(`unsupported shell ${oneLine(shell)}`);
  if (state.depth > 0 && needsRealSudo(run))
    return skip("uses sudo in a way the runner cannot carry out");
  const dirText = asText(step["working-directory"]) ?? defaults.dir;
  const dir = dirText === null ? null : workspaceDir(interpolate(dirText, lookup));
  if (dirText !== null && dir === null)
    return skip("working-directory is outside the workspace");
  const body = [
    ...stepEnv.leftOut.map((name) => `unset ${name}`),
    ...exportLines(stepEnv.values),
    ...dir ? [`cd ${sq(dir)}`] : [],
    command
  ].join(`
`);
  let delimiter = `OPENCI_STEP_${n}`;
  while (body.split(`
`).includes(delimiter))
    delimiter += "_X";
  const invoke = shell === "sh" ? 'sh -e -c "$step" sh' : shell === "bash" ? 'bash --noprofile --norc -eo pipefail -c "$step" bash' : 'bash -e -c "$step" bash';
  const execution = continues ? [`if ${invoke}; then`, ...succeeded, "else", failed, ...mark("failure", "success"), "fi"] : [`${invoke} || ${fail}`, ...success];
  return {
    report: { name, outcome: "run", detail: shell === "" ? "bash" : shell },
    lines: gated([header, `IFS= read -r -d '' step <<'${delimiter}' || true`, body, delimiter, ...execution, "openci_load"]),
    continues,
    conditional: gate !== null,
    check: !preparesOnly(step, run),
    filled
  };
}
var PRELUDE = `# One pipe for both streams: the log then shows every line in the order it was written, so a step's output is above the line that ends it.
exec 2>&1
set -o pipefail
${SHELL_HELPERS}
${TOOL_HELPERS}
${RUNTIME_HELPER}
OPENCI_STEP_OUTCOME=(); OPENCI_STEP_CONCLUSION=(); OPENCI_RUNTIME_VALUES=()
openci_fail() { echo "[openci] step $1 failed (exit $2)"; exit "$2"; }
openci_truthy() { case "$1" in Z:|S:|B:0|N:0\\|*|N:nan\\|*) return 1 ;; *) return 0 ;; esac; }
openci_text() {
  local t="\${1%%:*}" v="\${1#*:}"
  case "$t" in S) printf '%s' "$v" ;; N) printf '%s' "\${v#*|}" ;; B) [ "$v" = 1 ] && printf 'true' || printf 'false' ;; esac
}
openci_num() {
  local t="\${1%%:*}" v="\${1#*:}"
  case "$t" in
    N) printf '%s' "\${v%%|*}" ;;
    B) [ "$v" = 1 ] && printf '1' || printf '0' ;;
    Z) printf '0' ;;
    S)
      v="\${v#"\${v%%[![:space:]]*}"}"; v="\${v%"\${v##*[![:space:]]}"}"
      if [ -z "$v" ]; then printf '0'
      elif [[ $v =~ ^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$ ]]; then printf '%s' "$v"
      elif [[ $v =~ ^0x[0-9a-fA-F]{1,8}$ ]]; then
        local n=$((16#\${v:2}))
        (( n > 2147483647 )) && n=$((n - 4294967296))
        printf '%d' "$n"
      elif [[ $v =~ ^0o[0-7]+$ ]]; then
        local digits=\${v:2}
        while [[ $digits == 0* ]]; do digits=\${digits#0}; done
        if [ -z "$digits" ]; then printf '0'
        elif (( \${#digits} <= 11 )) && (( 8#$digits <= 2147483647 )); then printf '%d' "$((8#$digits))"
        else printf 'nan'; fi
      else printf 'nan'; fi ;;
  esac
}
openci_eq() {
  local a="$1" b="$2" x y
  if [[ $a == S:* && $b == S:* ]]; then x="\${a:2}"; y="\${b:2}"; [ "\${x,,}" = "\${y,,}" ]; return; fi
  x=$(openci_num "$a"); y=$(openci_num "$b")
  [ "$x" != nan ] && [ "$y" != nan ] && awk -v x="$x" -v y="$y" 'BEGIN { exit !(x + 0 == y + 0) }'
}
openci_cmp() {
  local a b; a=$(openci_num "$2"); b=$(openci_num "$3")
  awk -v op="$1" -v a="$a" -v b="$b" 'BEGIN { if (a == "nan" || b == "nan") exit 1; a += 0; b += 0; if (op == "<") exit !(a < b); if (op == "<=") exit !(a <= b); if (op == ">") exit !(a > b); exit !(a >= b) }'
}
openci_contains() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == *"$n"* ]]; }
openci_startswith() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == "$n"* ]]; }
openci_endswith() { local h n; h=$(openci_text "$1"); n=$(openci_text "$2"); h="\${h,,}"; n="\${n,,}"; [[ $h == *"$n" ]]; }
openci_load() {
  local line name value delim nl=$'\\n' re='^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$'
  if [ -s "$GITHUB_ENV" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ $line =~ $re ]]; then
        name=\${BASH_REMATCH[1]}; delim=\${BASH_REMATCH[2]}; value=
        while IFS= read -r line && [ "$line" != "$delim" ]; do value+="\${value:+$nl}$line"; done
        export "$name=$value"
      elif [[ $line == ?*=* && \${line%%=*} =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then export "\${line%%=*}=\${line#*=}"; fi
    done <"$GITHUB_ENV"
    : >"$GITHUB_ENV"
  fi
  if [ -s "$GITHUB_PATH" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [ -n "$line" ]; then PATH="$line:$PATH"; fi
      # rustup puts its proxies back into the cargo directory, so the launchers stay in front of it (#498).
      if [ "\${line%/}" = "\${CARGO_HOME:-$HOME/.cargo}/bin" ]; then PATH="${COMPONENT_TOOL_DIR}:$PATH"; fi
    done <"$GITHUB_PATH"
    export PATH
    : >"$GITHUB_PATH"
  fi
}
# The job is uid 0 of a single-id namespace, so tar cannot chown extracted files to their archived owner (EINVAL): keep them ours.
export TAR_OPTIONS=--no-same-owner
export RUNNER_OS=Linux RUNNER_ARCH=X64 RUNNER_NAME=openci RUNNER_TEMP=${RUNNER_TEMP} GITHUB_WORKSPACE=${WORKSPACE} GITHUB_EVENT_NAME=push
mkdir -p "$RUNNER_TEMP/.openci-bin"
# sudo and sysctl are files on PATH too: sh, xargs and the repository's own scripts find them, and none installs the real sudo, which
# cannot work in this namespace of one user. This sudo gives no rights: it only starts the command as the job itself.
rm -f "$RUNNER_TEMP/.openci-bin/"{sudo,sysctl}
cat >"$RUNNER_TEMP/.openci-bin/sudo" <<'OPENCI_WRAP'
#!/bin/bash -p
while [ $# -gt 0 ]; do
  case "$1" in
    -u|-g|--user|--group) [ "\${2-}" = root ] || { echo "sudo: this job has only one user, so OpenCI cannot run a command as '\${2-}'" >&2; exit 1; }; shift 2 ;;
    --preserve-env|--preserve-env=*|--non-interactive|--set-home|--stdin|--user=root|--group=root) shift ;;
    --) shift; break ;;
    -*[!EnHS-]*|--*) echo "sudo: OpenCI has a stand-in for sudo, which does not know the option $1" >&2; exit 1 ;;
    -?*) shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "sudo: no command given" >&2; exit 1; }
exec env -- "$@"
OPENCI_WRAP
cat >"$RUNNER_TEMP/.openci-bin/sysctl" <<'OPENCI_WRAP'
#!/bin/bash -p
case " $* " in *" -w "*|*=*) echo "[openci] note: sysctl $* ignored (the sandbox cannot change the host kernel)"; exit 0 ;; esac
for real in /usr/sbin/sysctl /sbin/sysctl; do [ ! -x "$real" ] || exec "$real" "$@"; done
echo "sysctl: command not found" >&2
exit 127
OPENCI_WRAP
chmod +x "$RUNNER_TEMP/.openci-bin/"{sudo,sysctl}
# Also where GitHub has sudo: a step or script may replace PATH. The first copy stays in front of a real one that apt may install here.
openci_system=/usr/bin
for openci_tool in sudo sysctl; do
  if [ -w "$openci_system" ] && [ ! -e "$openci_system/$openci_tool" ]; then cp "$RUNNER_TEMP/.openci-bin/$openci_tool" "$openci_system/"; fi
done
# apt gives its terminal log to a group that is not in this namespace and warns of the failure on every install, so it keeps none.
if [ -w /etc/apt/apt.conf.d ]; then echo 'Dir::Log::Terminal "/dev/null";' >/etc/apt/apt.conf.d/99openci-log; fi
# Debian 12 ships ripgrep 13, which exits 2 when its pipe closes early (rg --version | head -1 under pipefail); GitHub's Ubuntu runners ship 14, which does not.
# The wrapper is a file on PATH, not a function: scripts test [ -x "$(command -v apt-get)" ]. It can never call itself: it runs the real
# apt-get by the path found here, whatever PATH says later, and bash -p does not read BASH_ENV, which could call apt-get again.
rm -f "$RUNNER_TEMP/.openci-bin/apt-get"
if openci_apt=$(type -P apt-get); then
  { printf '%s
' '#!/bin/bash -p'; printf 'real=%q
' "$openci_apt"; cat; } >"$RUNNER_TEMP/.openci-bin/apt-get" <<'OPENCI_WRAP' && chmod +x "$RUNNER_TEMP/.openci-bin/apt-get"
"$real" "$@" || exit
case " $* " in *" install "*" ripgrep"*) ;; *) exit 0 ;; esac
case "$(rg --version 2>/dev/null)" in "ripgrep 13."*) ;; *) exit 0 ;; esac
command -v curl >/dev/null 2>&1 || "$real" install -y -qq --no-install-recommends curl ca-certificates >&2
deb="$RUNNER_TEMP/ripgrep14.deb"
if curl -fsSL -o "$deb" https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep_14.1.1-1_amd64.deb && dpkg -i "$deb" >/dev/null; then
  echo "[openci] note: ripgrep 14 installed to match GitHub runners" >&2
else
  echo "[openci] warning: ripgrep 14 upgrade failed; keeping the installed version" >&2
fi
exit 0
OPENCI_WRAP
fi
export PATH="$RUNNER_TEMP/.openci-bin:$PATH"
export GITHUB_ENV="$RUNNER_TEMP/github_env" GITHUB_PATH="$RUNNER_TEMP/github_path" GITHUB_OUTPUT="$RUNNER_TEMP/github_output" GITHUB_STEP_SUMMARY="$RUNNER_TEMP/github_step_summary"
: >"$GITHUB_ENV"; : >"$GITHUB_PATH"; : >"$GITHUB_OUTPUT"; : >"$GITHUB_STEP_SUMMARY"`;
function localInputs(action, step, state) {
  const lookup = lookupFor(state);
  const known = (path) => path[0] === "env" && state.unsure.has(path[1] ?? "") ? UNKNOWN : lookup(path);
  const given = new Map(Object.entries(asObj(step.with) ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const inputs = {};
  const secretInputs = new Set;
  for (const [declared, spec] of Object.entries(asObj(action?.inputs) ?? {})) {
    const name = declared.toLowerCase();
    const text = asText(given.has(name) ? given.get(name) : asObj(spec)?.default) ?? "";
    if (asksSecret(text, state))
      secretInputs.add(name);
    inputs[name] = secretInputs.has(name) || hasUnknown(text, known) ? UNKNOWN : interpolate(text, lookup);
  }
  return { inputs, secretInputs };
}
var MAX_ACTION_DEPTH = 3;

class ScriptTooLarge extends Error {
}

class SendsWithTests extends Error {
}
var parsedActions = new WeakMap;
function actionOf(actions, dir) {
  if (actions === undefined || !Object.hasOwn(actions, dir))
    return;
  const parsed = parsedActions.get(actions) ?? new Map;
  parsedActions.set(actions, parsed);
  if (!parsed.has(dir)) {
    try {
      parsed.set(dir, asObj(parseYaml(actions[dir])));
    } catch {
      parsed.set(dir, null);
    }
  }
  return parsed.get(dir);
}
function actionSets(action) {
  const steps = asObj(action.runs)?.steps;
  return Array.isArray(steps) ? steps.filter((step) => asObj(step)?.if === undefined).flatMap((step) => setsUp(asText(asObj(step)?.uses), asText(asObj(step)?.run))) : [];
}
function compileLocalAction(uses, step, n, state, continues, env, notes) {
  const label = `local action ${oneLine(uses)}`;
  const dir = localActionPath(uses);
  const action = dir === null ? undefined : actionOf(state.ctx.actions, dir);
  const sets = action ? actionSets(action) : [];
  if (state.noActions)
    return { reason: state.noActions, sets };
  if (dir === null || action === undefined)
    return { reason: `${label} has no action.yml`, sets };
  if (action === null)
    return { reason: `${label} has an action.yml the runner cannot parse`, sets };
  const runs = asObj(action.runs);
  if (asText(runs?.using) !== "composite" || !Array.isArray(runs?.steps))
    return { reason: `${label} is not a composite action`, sets };
  if (state.depth >= MAX_ACTION_DEPTH)
    return { reason: `${label} is nested too deeply`, sets };
  if (state.held !== undefined)
    return { reason: `${label} comes after ${state.held}`, sets };
  const base = { ...state };
  applyEnv(base, env);
  const actionPath = posix2.join(WORKSPACE, dir);
  const { inputs, secretInputs } = localInputs(action, step, base);
  const gaps = { leftOut: [], blanked: [], own: [] };
  const inner = { ...base, steps: {}, cacheOutputs: {}, stepVars: {}, inputs, secretInputs, actionPath, actionEnv: env, inFunction: continues || state.inFunction, depth: state.depth + 1, gaps };
  const body = [];
  const innerNotes = [];
  let runsCommand = false;
  let check = false;
  for (const [index, value] of runs.steps.entries()) {
    const innerStep = asObj(value);
    if (innerStep === null)
      return { reason: `${label}: step ${index + 1} is not a mapping`, sets };
    const slot = state.slots.next++;
    const compiled = compileStep(innerStep, `${n}.${index + 1}`, slot, inner, { shell: null, dir: null }, innerNotes);
    const nested = (asText(innerStep.uses) ?? "").startsWith("./");
    state.slots.bytes += Buffer.byteLength((nested ? compiled.lines.slice(0, 1) : compiled.lines).join(`
`));
    if (state.slots.bytes > MAX_DERIVED_BYTES)
      throw new ScriptTooLarge;
    if (compiled.hold !== undefined)
      return { reason: `${label}: step ${index + 1} ${compiled.hold}`, sets, hold: compiled.hold };
    recordStep(inner, innerStep, compiled, slot);
    body.push(...compiled.lines);
    if (compiled.check)
      check = true;
    if (compiled.report.outcome === "run" && !gaps.blanked.some(({ step }) => step === `${n}.${index + 1}`))
      runsCommand = true;
  }
  state.gaps.leftOut.push(...gaps.leftOut);
  state.gaps.blanked.push(...gaps.blanked);
  state.gaps.own.push(...gaps.own);
  notes.push(...innerNotes);
  const id = String(n).replace(/[^A-Za-z0-9_]/g, "_");
  const pathVar = `openci_action_path_${id}`;
  const enter = [
    `if [ -n "\${GITHUB_ACTION_PATH+x}" ]; then ${pathVar}_set=1; ${pathVar}="$GITHUB_ACTION_PATH"; else ${pathVar}_set=; fi`,
    `export GITHUB_ACTION_PATH=${sq(actionPath)}`
  ];
  const fn = `openci_action_${id}`;
  return {
    outcome: runsCommand ? "run" : "mapped",
    detail: `local composite action ${oneLine(dir)}`,
    lines: continues ? [...enter, `${fn}() {`, "  :", ...body, "}"] : [...enter, ...body],
    call: continues ? fn : null,
    restore: [`if [ -n "$${pathVar}_set" ]; then export GITHUB_ACTION_PATH="$${pathVar}"; else unset GITHUB_ACTION_PATH; fi`],
    check
  };
}
function isDeployment(id, job, steps, gaps) {
  const sends = gaps.leftOut.some(({ pushes }) => pushes !== undefined);
  const environment = job.environment !== undefined && job.environment !== null;
  if (!sends && (!environment || gaps.leftOut.length > 0))
    return false;
  const running = steps.filter(({ check }) => check).map(({ filled }) => filled);
  const lostTests = steps.some(({ report, filled }) => report.outcome === "skipped" && ![NEVER_SENDS, CONDITION_FALSE].includes(report.detail) && filled !== undefined && runsTests(filled.command, filled.env));
  if (!lostTests && running.every((run) => run !== undefined && onlyCarries(run.command, run.env)))
    return true;
  return sends && onlyNamedDelivery(id, job) && (environment || !running.some((run) => run === undefined || runsTests(run.command, run.env)));
}
function deriveJob(target, ctx, noActions) {
  try {
    return compileJob(target, ctx, noActions);
  } catch (error) {
    if (error instanceof SendsWithTests)
      return { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false, delivery: true };
    throw error;
  }
}
var MAX_NEEDS_OUTPUTS = 6;
function canHold(guard, lookup, outputs = new Map) {
  let next = null;
  const held = condition(guard, (path) => {
    if (path[0] !== "needs")
      return lookup(path);
    if (path.length === 3 && path[2] === "result")
      return "success";
    if (path.length !== 4 || path[2] !== "outputs")
      return UNKNOWN;
    const name = path.join(".");
    if (!outputs.has(name))
      next ??= name;
    return outputs.get(name) ?? UNKNOWN;
  });
  if (held === true || next === null || outputs.size >= MAX_NEEDS_OUTPUTS)
    return held === true;
  return ["true", "false"].some((value) => canHold(guard, lookup, new Map([...outputs, [next, value]])));
}
function compileJob(target, ctx, noActions) {
  const { file, id, job, workflow } = target;
  const matrix = { ...target.matrix };
  const notes = [];
  const state = { matrix, env: {}, masked: new Set, steps: {}, cacheOutputs: {}, stepVars: {}, unsure: new Set, pushed: new Set, secretInputs: new Set, depth: 0, slots: { next: job.steps.length + 1, bytes: 0 }, gaps: { leftOut: [], blanked: [], own: [] }, runtimes: [], around: { before: [], after: [], environment: null }, noActions, ctx };
  const environment = runnerEnvironment(job["runs-on"], lookupFor(state));
  state.around = { ...state.around, environment };
  applyEnv(state, resolveEnv(workflow.env, state, notes));
  applyEnv(state, resolveEnv(job.env, state, notes));
  const jobGuard = asText(job.if);
  const lookup = lookupFor(state);
  const forJob = (path) => path[0] === "inputs" || path[0] === "github" && !["workspace", "sha", "repository", "event_name"].includes(path[1]) ? UNKNOWN : lookup(path);
  const verdict = jobGuard === null ? true : condition(jobGuard, forJob);
  const gated = verdict === null && canHold(jobGuard, forJob);
  if (!verdict && !gated)
    return { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false };
  const defaultsOf = (owner) => asObj(asObj(owner.defaults)?.run) ?? {};
  const merged = { ...defaultsOf(workflow), ...defaultsOf(job) };
  const defaults = { shell: asText(merged.shell), dir: asText(merged["working-directory"]) };
  const steps = [];
  const body = [];
  const compiledSteps = [];
  let hasCheck = false;
  job.steps.forEach((value, index) => {
    const step = asObj(value);
    const n = index + 1;
    const all = job.steps;
    state.around = { before: all.slice(0, index), after: all.slice(n), environment };
    const compiled = step ? compileStep(step, n, n, state, defaults, notes) : { report: { name: `step ${n}`, outcome: "skipped", detail: "not a mapping" }, lines: [`echo '[openci] step ${n}: skipped: not a mapping'`], continues: false, conditional: false, check: false };
    steps.push({ index: n, ...compiled.report });
    compiledSteps.push(compiled);
    body.push(...compiled.lines);
    if (compiled.check)
      hasCheck = true;
    if (step)
      recordStep(state, step, compiled, n);
    if (compiled.hold !== undefined)
      state.held ??= `step ${n}, which ${compiled.hold}`;
  });
  if (isDeployment(id, job, compiledSteps, state.gaps))
    return { derived: null, steps, gaps: state.gaps, hasCheck, delivery: true };
  if (!steps.some((step) => step.outcome === "run"))
    return { derived: null, steps, gaps: state.gaps, hasCheck };
  const label = oneLine(asText(job.name) ?? id);
  const where = oneLine(file);
  const jobId = oneLine(id);
  const pickedMatrix = Object.entries(matrix).flatMap(([key, value]) => {
    const text = scalarText(value);
    return text === null ? [] : [`${oneLine(key)}=${oneLine(text)}`];
  });
  const script = [
    comment(`openci: derived from ${where}, job ${jobId} (${label})`),
    ...pickedMatrix.length > 0 ? [comment(`matrix: ${pickedMatrix.join(", ")}`)] : [],
    ...notes.map((note) => comment(oneLine(note))),
    PRELUDE,
    ...steps.some(({ detail }) => detail === SPARSE_DETAIL) ? [SPARSE_HELPER] : [],
    `export GITHUB_SHA=${sq(ctx.sha)} GITHUB_REPOSITORY=${sq(ctx.repository)}${ctx.event ? ` GITHUB_EVENT_NAME=${sq(ctx.event.name)} GITHUB_HEAD_REF=${sq(ctx.event.headRef)} GITHUB_BASE_REF=${sq(ctx.event.baseRef)}` : ""}${environment ? ` RUNNER_ENVIRONMENT=${environment}` : ""}`,
    ...exportLines(state.env),
    `echo ${sq(`[openci] derived from ${where}, job ${jobId} (${label}): ${steps.length} steps`)}`,
    ...gated ? [`echo ${sq(`[openci] note: GitHub runs this job only when an earlier job says so (${oneLine(jobGuard)}). OpenCI does not run that job, so it cannot know and ran this one`)}`] : [],
    ...body,
    "echo '[openci] all steps finished'",
    ""
  ].join(`
`);
  return Buffer.byteLength(script) > MAX_DERIVED_BYTES ? { derived: null, steps, gaps: state.gaps, hasCheck } : { derived: { file, job: id, script, steps, gaps: state.gaps, runtimes: state.runtimes, ...gated ? { gated } : {} }, steps, gaps: state.gaps, hasCheck };
}
var NO_ACTIONS = "local actions are left out: the job cannot be derived with them (script size limit)";
function analyzeJob(target, ctx) {
  const always = { ...target, job: { ...target.job, if: true } };
  let first = null;
  for (const noActions of [undefined, NO_ACTIONS]) {
    try {
      const result = deriveJob(always, ctx, noActions);
      if (result.derived || result.delivery)
        return result;
      first ??= result;
    } catch {
      continue;
    }
  }
  return first ?? { derived: null, steps: [], gaps: { leftOut: [], blanked: [], own: [] }, hasCheck: false };
}
function stepCommands(script) {
  const start = script.indexOf(`
echo '[openci] derived from `);
  if (start < 0)
    return null;
  const parts = [];
  let mapped = [];
  let step = null;
  for (const line of script.slice(start).split(`
`)) {
    if (step === null) {
      const end = /^IFS= read -r -d '' step <<'(OPENCI_STEP_[\w.]+)' \|\| true$/.exec(line)?.[1];
      if (end === undefined)
        mapped.push(line);
      else
        step = { end, lines: [] };
    } else if (line === step.end) {
      parts.push(mapped.join(`
`), step.lines.join(`
`));
      mapped = [];
      step = null;
    } else
      step.lines.push(line);
  }
  return [...parts, mapped.join(`
`)].flatMap(shellCommands);
}
var FURTHER_COMBOS_CHARS = 1e6;
var OTHER_PROJECTS = /external|downstream|ecosystem|third[-_ ]?party/i;
var DOCKER = /^(?:docker|docker-compose|podman)$/;
var programs = (script) => (stepCommands(script) ?? []).map(([program]) => posix2.basename(program));
var tests = (script) => (stepCommands(script) ?? []).some(isTestCommand);
function worthRunning({ file, id, job }, { script, steps }) {
  if (isDeliveryJob(id, job) || steps.some(({ detail }) => detail === NEVER_SENDS))
    return false;
  if (OTHER_PROJECTS.test(`${posix2.basename(file)} ${id} ${asText(job.name) ?? ""}`) || programs(script).some((program) => DOCKER.test(program)))
    return false;
  return !job.steps.some((step) => /docker/i.test(asText(asObj(step)?.uses) ?? "")) && tests(script);
}
function deriveFromSources(sources, ctx) {
  let left = FURTHER_COMBOS_CHARS;
  let gate = null;
  let gated = null;
  for (const candidate of collectCandidates(sources)) {
    const readsNeeds = READS_NEEDS.test(asText(candidate.job.if) ?? "");
    if (gate !== null && (gated !== null || !readsNeeds))
      continue;
    if (readsNeeds && (left -= JSON.stringify(candidate.job).length) < 0)
      continue;
    const size = candidate.combos.length > 1 ? JSON.stringify(candidate.job).length : 0;
    for (const { matrix, index } of candidate.combos) {
      const { derived, delivery } = deriveCombo({ ...candidate, matrix }, ctx);
      if (derived?.gated) {
        if (gated === null && worthRunning(candidate, derived))
          gated = { ...derived, combo: index };
      } else if (derived && gate === null) {
        if (!gateOnly(candidate.job, candidate.workflow))
          return { ...derived, combo: index };
        gate = { ...derived, combo: index };
      }
      if (derived || !delivery || (left -= size) < 0)
        break;
    }
  }
  return gate && (gated ?? gate);
}
function deriveCombo(target, ctx) {
  for (const noActions of [undefined, NO_ACTIONS]) {
    try {
      const result = deriveJob(target, ctx, noActions);
      if (result.derived || result.delivery)
        return result;
    } catch {
      continue;
    }
  }
  return { derived: null };
}
function hasDeployment(sources, ctx) {
  return collectCandidates(sources).some(({ combos, ...candidate }) => analyzeJob({ ...candidate, matrix: combos[0].matrix }, ctx).delivery);
}
var OTHER_LOCAL_ACTION = /\buses:\s*['"]?\.\/(?!\.github\/)/;
function hasOtherLocalAction(srcDir, files) {
  return files.filter(({ path }) => WORKFLOW_PATH.test(path)).some(({ path }) => OTHER_LOCAL_ACTION.test(readTreeText(srcDir, path, MAX_WORKFLOW_BYTES) ?? ""));
}
function deriveSparseWorkflow(srcDir, files, ctx) {
  if (hasOtherLocalAction(srcDir, files))
    return null;
  const derived = deriveWorkflowCommand(srcDir, files, { ...ctx, sparse: true });
  if (!derived?.steps.some(({ detail }) => detail === SPARSE_DETAIL))
    return null;
  const usual = deriveWorkflowCommand(srcDir, files, ctx);
  return usual?.file === derived.file && usual.job === derived.job ? derived : null;
}
function workflowSources(srcDir, files) {
  const paths = files.map(({ path }) => path).filter((path) => WORKFLOW_PATH.test(path)).sort((a, b) => a.localeCompare(b)).slice(0, MAX_WORKFLOW_FILES);
  const sources = [];
  for (const path of paths) {
    const text = readTreeText(srcDir, path, MAX_WORKFLOW_BYTES);
    if (text !== null)
      sources.push({ path, text });
  }
  return sources;
}
function workflowActions(srcDir, files) {
  const actions = {};
  for (const { path } of files.filter(({ path }) => ACTION_PATH.test(path)).slice(0, MAX_WORKFLOW_FILES)) {
    const text = readTreeText(srcDir, path, MAX_WORKFLOW_BYTES);
    if (text !== null)
      actions[posix2.dirname(path)] = text;
  }
  return actions;
}
function deriveWorkflowCommand(srcDir, files, ctx) {
  return deriveFromSources(workflowSources(srcDir, files), { ...ctx, actions: workflowActions(srcDir, files), readFile: (path, maxBytes) => readTreeText(srcDir, path, maxBytes), pathExists: (path) => hasTreePath(srcDir, path) });
}
function needsFullArchive(early, unread) {
  return unread.some((wanted) => !early.some(({ path }) => path === wanted));
}

// runner/src/command.ts
class CommandError extends Error {
}
var OPENCI_YML = ".openci.yml";
var MAX_COMMAND_BYTES = 4096;
var MAX_COMMAND_B64_CHARS = 8192;
var MAX_YML_BYTES = 64 * 1024;
var YML_KEYS = new Set(["command", "image"]);
var IMAGES = new Set(["debian"]);
function validateCommand(value, label) {
  if (typeof value !== "string")
    throw new CommandError(`${label} must be a string`);
  if (value.trim() === "")
    throw new CommandError(`${label} must not be empty`);
  if (value.includes("\x00"))
    throw new CommandError(`${label} must not contain NUL`);
  if (Buffer.byteLength(value) > MAX_COMMAND_BYTES)
    throw new CommandError(`${label} must be at most ${MAX_COMMAND_BYTES} bytes`);
  return value;
}
function decodeCommandB64(b64) {
  if (b64 === undefined || b64 === "")
    return null;
  if (b64.length > MAX_COMMAND_B64_CHARS || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
    throw new CommandError("command_b64 is not valid base64");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64"));
  } catch {
    throw new CommandError("command_b64 is not valid UTF-8");
  }
  return validateCommand(text, "command_b64");
}
function parseOpenciYml(text) {
  let doc;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    throw new CommandError(`${OPENCI_YML} is not valid YAML: ${e.message.split(`
`)[0]}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc))
    throw new CommandError(`${OPENCI_YML} must be a mapping with a command key`);
  const unknown = Object.keys(doc).filter((key) => !YML_KEYS.has(key));
  if (unknown.length > 0)
    throw new CommandError(`${OPENCI_YML} has unsupported keys: ${unknown.join(", ")} (only command and image are allowed)`);
  const { command, image = "debian" } = doc;
  if (command === undefined)
    throw new CommandError(`${OPENCI_YML} needs a command key`);
  if (typeof image !== "string" || !IMAGES.has(image))
    throw new CommandError(`${OPENCI_YML} image must be one of: ${[...IMAGES].join(", ")}`);
  return { command: validateCommand(command, `${OPENCI_YML} command`), image };
}
function chooseCommand(srcDir, files, callerCommand) {
  if (callerCommand)
    return callerCommand;
  if (!files.some(({ path }) => path === OPENCI_YML))
    return null;
  const path = join2(srcDir, OPENCI_YML);
  if (statSync2(path).size > MAX_YML_BYTES)
    throw new CommandError(`${OPENCI_YML} must be at most ${MAX_YML_BYTES} bytes`);
  return parseOpenciYml(readFileSync2(path, "utf8")).command;
}
function deriveCommand(srcDir, files, ctx) {
  const workflow = deriveWorkflowCommand(srcDir, files, ctx);
  if (workflow)
    return { script: workflow.script, job: { file: workflow.file, id: workflow.job, combo: workflow.combo }, gaps: workflow.gaps, runtimes: workflow.runtimes };
  const detected = detectCommand(files, (path, maxBytes) => readTreeText(srcDir, path, maxBytes));
  return detected && { script: detected.script, job: null, gaps: null };
}

// runner/src/archive.ts
import { closeSync as closeSync2, existsSync, mkdirSync, openSync as openSync2, realpathSync as realpathSync2, symlinkSync, writeSync } from "fs";
import { dirname as dirname2, relative, resolve as resolve2, sep as sep2 } from "path";
var TOO_LARGE = "repository is too large for OpenCI:";
var megabytes = (bytes) => {
  const mb = bytes / (1024 * 1024);
  return mb < 10 ? Math.ceil(mb * 10) / 10 : Math.ceil(mb);
};

class ArchiveError extends Error {
}

class EnoughArchive extends Error {
}
var LAST_EARLY_KEY = ".openci.yml/";
var byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
var EARLY_LINK = /^(?:\.openci\.yml|\.github\/workflows\/[^/]+\.ya?ml|\.github\/(?:.*\/)?action\.ya?ml)$/i;
var BLOCK = 512;
var MAX_COMPONENT = 255;
var MAX_LINK_HOPS = 40;
var MAX_LINK_STEPS = 4096;
var MAX_PATH = 1024;
var MAX_DEPTH3 = 64;
var PER_ENTRY_TAR_OVERHEAD = 3 * BLOCK + BLOCK;
var unpackedCap = (limits) => `${TOO_LARGE} more than ${megabytes(limits.maxUnpackedBytes)} MB unpacked, over the unpacked limit`;
function cString(buf) {
  const end = buf.indexOf(0);
  return decodeUtf8(end === -1 ? buf : buf.subarray(0, end));
}
function decodeUtf8(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new ArchiveError("archive contains a non-UTF-8 name");
  }
}
function octal(buf, what) {
  if ((buf[0] ?? 0) & 128)
    throw new ArchiveError(`unsupported base-256 ${what} in tar header`);
  const text = new TextDecoder().decode(buf).replace(/\0.*$/s, "").trim();
  if (text === "")
    return 0;
  if (!/^[0-7]+$/.test(text))
    throw new ArchiveError(`invalid ${what} in tar header`);
  return Number.parseInt(text, 8);
}
function verifyChecksum(header) {
  let sum = 0;
  for (let i = 0;i < BLOCK; i++)
    sum += i >= 148 && i < 156 ? 32 : header[i] ?? 0;
  if (sum !== octal(header.subarray(148, 156), "checksum"))
    throw new ArchiveError("tar header checksum mismatch");
}
function parsePax(data) {
  const records = new Map;
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(32, pos);
    const length = Number(decodeUtf8(data.subarray(pos, space === -1 ? pos : space)));
    if (space === -1 || !Number.isInteger(length) || length <= space - pos + 1 || pos + length > data.length || data[pos + length - 1] !== 10) {
      throw new ArchiveError("malformed pax header");
    }
    const record = decodeUtf8(data.subarray(space + 1, pos + length - 1));
    const eq = record.indexOf("=");
    if (eq < 1)
      throw new ArchiveError("malformed pax record");
    records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}
function splitEntryPath(raw, isDir) {
  if (raw.length === 0 || raw.length > MAX_PATH)
    throw new ArchiveError("archive entry path has invalid length");
  if (raw.startsWith("/"))
    throw new ArchiveError(`absolute path in archive: ${raw}`);
  if (/[\\\u0000-\u001f\u007f]/.test(raw))
    throw new ArchiveError(`illegal character in archive path: ${JSON.stringify(raw)}`);
  const parts = raw.split("/");
  if (isDir && parts[parts.length - 1] === "")
    parts.pop();
  if (parts.length > MAX_DEPTH3)
    throw new ArchiveError("archive path too deep");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.length > MAX_COMPONENT) {
      throw new ArchiveError(`unsafe archive path: ${raw}`);
    }
  }
  const [top, ...rel] = parts;
  return { top, rel };
}
var MAX_META_BYTES = 1024 * 1024;
function linkNode(root, rootPath, target, create) {
  let node = root;
  for (const part of relative(rootPath, target).split(sep2)) {
    if (part === "" || part === ".")
      continue;
    const child = node.children.get(part);
    if (child !== undefined) {
      node = child;
      continue;
    }
    if (!create)
      return;
    const added = { link: undefined, children: new Map };
    node.children.set(part, added);
    node = added;
  }
  return node;
}

class TarExtractor {
  #root;
  #limits;
  #header = new Uint8Array(BLOCK);
  #headerGot = 0;
  #body;
  #pad = 0;
  #seen = 0;
  #entries = 0;
  #bytes = 0;
  #top;
  #pendingPax;
  #pendingLongName;
  #terminated = false;
  #links = [];
  #skippedLinks = 0;
  #earlyKey = "";
  #enough;
  constructor(destDir, limits, enough) {
    this.#enough = enough;
    this.#root = resolve2(destDir);
    this.#limits = limits;
    mkdirSync(this.#root, { recursive: true, mode: 448 });
  }
  push(chunk) {
    this.#seen += chunk.length;
    if (this.#seen > this.#limits.maxUnpackedBytes + (this.#limits.maxEntries + 2) * PER_ENTRY_TAR_OVERHEAD) {
      throw new ArchiveError(unpackedCap(this.#limits));
    }
    let i = 0;
    while (i < chunk.length && !this.#terminated) {
      const body = this.#body;
      if (body) {
        const n = Math.min(body.kind === "meta" ? body.data.length - body.got : body.left, chunk.length - i);
        if (body.kind === "file") {
          writeSync(body.fd, chunk, i, n);
          body.left -= n;
        } else if (body.kind === "meta") {
          body.data.set(chunk.subarray(i, i + n), body.got);
          body.got += n;
        } else
          body.left -= n;
        i += n;
        if ((body.kind === "meta" ? body.data.length - body.got : body.left) === 0)
          this.#finishBody(body);
        continue;
      }
      if (this.#pad > 0) {
        const n = Math.min(this.#pad, chunk.length - i);
        this.#pad -= n;
        i += n;
        continue;
      }
      const n = Math.min(BLOCK - this.#headerGot, chunk.length - i);
      this.#header.set(chunk.subarray(i, i + n), this.#headerGot);
      this.#headerGot += n;
      i += n;
      if (this.#headerGot === BLOCK) {
        this.#headerGot = 0;
        this.#onHeader(this.#header);
      }
    }
  }
  end() {
    if (!this.#terminated)
      throw new ArchiveError("truncated tar archive");
    if (this.#entries === 0)
      throw new ArchiveError("archive is empty");
    this.#askEnough();
    const inside = (p) => p === this.#root || p.startsWith(this.#root + sep2);
    const links = { link: undefined, children: new Map };
    let accepted = [];
    const taken = new Set;
    for (const { target, linkname } of this.#links) {
      const parent = realpathSync2(dirname2(target));
      if (linkname.startsWith("/") || !inside(parent) || existsSync(target) || taken.has(target)) {
        this.#skippedLinks++;
        continue;
      }
      if (!this.#resolveLink(links, parent, linkname)) {
        this.#skippedLinks++;
        continue;
      }
      taken.add(target);
      linkNode(links, this.#root, target, true).link = linkname;
      accepted.push({ target, parent, linkname });
    }
    for (let dropped = true;dropped; ) {
      dropped = false;
      const survivors = [];
      for (const link of accepted) {
        if (this.#resolveLink(links, link.parent, link.linkname)) {
          survivors.push(link);
          continue;
        }
        linkNode(links, this.#root, link.target, false).link = undefined;
        this.#skippedLinks++;
        dropped = true;
      }
      accepted = survivors;
    }
    for (const { target, linkname } of accepted)
      symlinkSync(linkname, target);
    return { entries: this.#entries, bytes: this.#bytes, skippedLinks: this.#skippedLinks };
  }
  #resolveLink(links, parent, linkname) {
    const stack = [];
    let node = links;
    for (const part of relative(this.#root, parent).split(sep2)) {
      if (part === "")
        continue;
      node = node?.children.get(part);
      stack.push(node);
    }
    const pending = [];
    let parts = linkname.split("/");
    let i = 0;
    let hops = 0;
    let steps = 0;
    for (;; ) {
      if (i >= parts.length) {
        const resume = pending.pop();
        if (resume === undefined)
          break;
        parts = resume.parts;
        i = resume.i;
        continue;
      }
      if (++steps > MAX_LINK_STEPS)
        return false;
      const part = parts[i];
      i++;
      if (part === "" || part === ".")
        continue;
      if (part === "..") {
        if (stack.length === 0)
          return false;
        stack.pop();
        node = stack.length === 0 ? links : stack[stack.length - 1];
        continue;
      }
      const child = node?.children.get(part);
      const target = child?.link;
      if (target !== undefined) {
        if (++hops > MAX_LINK_HOPS || target.startsWith("/"))
          return false;
        pending.push({ parts, i });
        parts = target.split("/");
        i = 0;
        continue;
      }
      stack.push(child);
      node = child;
    }
    return true;
  }
  #askEnough() {
    const enough = this.#enough;
    this.#enough = undefined;
    if (enough?.())
      throw new EnoughArchive;
  }
  abort() {
    if (this.#body?.kind === "file")
      closeSync2(this.#body.fd);
    this.#body = undefined;
  }
  #finishBody(body) {
    this.#body = undefined;
    if (body.kind === "file")
      closeSync2(body.fd);
    else if (body.kind === "meta" && body.type === "x") {
      this.#pendingPax = parsePax(body.data);
      if (this.#pendingPax.has("size"))
        throw new ArchiveError("pax size override is not supported");
    } else if (body.kind === "meta")
      this.#pendingLongName = cString(body.data);
  }
  #startBody(size, body) {
    this.#pad = Math.ceil(size / BLOCK) * BLOCK - size;
    if (body && size > 0)
      this.#body = body;
    else if (body)
      this.#finishBody(body);
  }
  #onHeader(header) {
    if (header.every((b) => b === 0)) {
      this.#terminated = true;
      return;
    }
    verifyChecksum(header);
    const size = octal(header.subarray(124, 136), "size");
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === "g")
      return this.#startBody(size, { kind: "skip", left: size });
    if (type === "x" || type === "L") {
      if (size > MAX_META_BYTES)
        throw new ArchiveError("tar metadata record is too large");
      return this.#startBody(size, { kind: "meta", type, data: new Uint8Array(size), got: 0 });
    }
    const isDir = type === "5";
    const isFile = type === "0" || type === "\x00" || type === "7";
    const isLink = type === "2";
    if (!isDir && !isFile && !isLink)
      throw new ArchiveError(`unsupported archive entry type ${JSON.stringify(type)} (hard links, devices and fifos are rejected)`);
    const prefix = header.subarray(257, 262).every((b, i) => b === "ustar".charCodeAt(i)) ? cString(header.subarray(345, 500)) : "";
    const name = cString(header.subarray(0, 100));
    const rawPath = this.#pendingPax?.get("path") ?? this.#pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
    const linkname = this.#pendingPax?.get("linkpath") ?? cString(header.subarray(157, 257));
    this.#pendingPax = undefined;
    this.#pendingLongName = undefined;
    if (++this.#entries > this.#limits.maxEntries) {
      throw new ArchiveError(`${TOO_LARGE} more than ${this.#limits.maxEntries} files, over the file-count limit`);
    }
    const { top: entryTop, rel } = splitEntryPath(rawPath, isDir);
    this.#top ??= entryTop;
    if (entryTop !== this.#top)
      throw new ArchiveError("archive must contain a single top-level directory");
    if (rel.length === 0) {
      if (!isDir)
        throw new ArchiveError("top-level archive entry must be a directory");
      return this.#startBody(size, { kind: "skip", left: size });
    }
    if (this.#enough) {
      const key = rel.length > 1 || isDir ? `${rel[0]}/` : rel[0];
      if (byteOrder(key, this.#earlyKey) < 0 || isLink && EARLY_LINK.test(rel.join("/")))
        this.#enough = undefined;
      else if (byteOrder(key, LAST_EARLY_KEY) > 0)
        this.#askEnough();
      this.#earlyKey = key;
    }
    const target = resolve2(this.#root, ...rel);
    if (!target.startsWith(this.#root + sep2))
      throw new ArchiveError(`archive path escapes destination: ${rawPath}`);
    const umask = process.umask(18);
    try {
      if (isDir) {
        mkdirSync(target, { recursive: true, mode: 493 });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (isLink) {
        if (linkname === "" || linkname.length > MAX_PATH || /[\u0000]/.test(linkname))
          throw new ArchiveError(`invalid symlink target: ${rawPath}`);
        mkdirSync(dirname2(target), { recursive: true, mode: 493 });
        this.#links.push({ target, linkname });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (size > this.#limits.maxFileBytes) {
        throw new ArchiveError(`${TOO_LARGE} ${rawPath} is ${megabytes(size)} MB, over the ${megabytes(this.#limits.maxFileBytes)} MB per-file limit`);
      }
      this.#bytes += size;
      if (this.#bytes > this.#limits.maxUnpackedBytes)
        throw new ArchiveError(unpackedCap(this.#limits));
      mkdirSync(dirname2(target), { recursive: true, mode: 493 });
      const executable = (octal(header.subarray(100, 108), "mode") & 73) !== 0;
      const fd = openSync2(target, "wx", executable ? 493 : 420);
      this.#startBody(size, { kind: "file", fd, left: size, path: rawPath });
    } catch (e) {
      if (e instanceof ArchiveError)
        throw e;
      throw new ArchiveError(`cannot extract ${rawPath}: ${e.message}`);
    } finally {
      process.umask(umask);
    }
  }
}

// runner/src/source.ts
import { Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";
class SourceError extends Error {
}
var OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
var REPO = /^[A-Za-z0-9._-]{1,100}$/;
var SHA = /^[0-9a-f]{40}$/;
var FETCH_TIMEOUT_MS = 180000;
var EARLY_BYTES = 64 * 1024 * 1024;
function parseRepoRef(repo, sha) {
  const [owner, name, ...extra] = repo.split("/");
  if (!owner || !name || extra.length > 0 || !OWNER.test(owner) || !REPO.test(name) || name === "." || name === "..") {
    throw new SourceError(`invalid repository reference: ${JSON.stringify(repo)}`);
  }
  if (!SHA.test(sha))
    throw new SourceError("sha must be a full 40-character lowercase hex commit id");
  return { owner, name, sha };
}
function abortedError(signal) {
  const reason = signal.reason;
  return new SourceError(reason?.name === "TimeoutError" ? "source download aborted at the job budget" : "source download aborted");
}
async function* chunks(reader, signal) {
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted)
      onAbort();
    for (;; ) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (signal?.aborted)
        throw abortedError(signal);
      if (done)
        return;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
var PROXY_VARIABLES = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"];
var PLAIN_PROXY = /^((https?|socks(4a?|5h?)?):\/{1,3})?([a-z0-9._-]+|\[[0-9a-f:.]+\])(:[0-9]*)?\/?$/i;
function requestErrorText(error) {
  const { code, name, message } = error;
  if (PROXY_VARIABLES.every((variable) => PLAIN_PROXY.test(process.env[variable] || "none")))
    return message;
  const kind = [code, name].find((text) => typeof text === "string" && /^\w{1,60}$/.test(text)) ?? "unknown error";
  return `${kind} (withheld: the source proxy's address may hold a login)`;
}
async function fetchArchive(cfg, ref, destDir, signal, enough) {
  if (signal?.aborted)
    throw abortedError(signal);
  const url = `${cfg.archiveBase}/${ref.owner}/${ref.name}/tar.gz/${ref.sha}`;
  const maxBytes = cfg.limits.maxArchiveBytes;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout, headers: { "user-agent": "openci-runner" } });
  } catch (e) {
    if (signal?.aborted)
      throw abortedError(signal);
    throw new SourceError(`source download failed: ${requestErrorText(e)}`);
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new SourceError(`source download returned HTTP ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  const tooLarge = declared > maxBytes ? new SourceError(`${TOO_LARGE} ${megabytes(declared)} MB compressed, over the ${megabytes(maxBytes)} MB download limit`) : null;
  if (tooLarge && !enough) {
    await res.body.cancel().catch(() => {});
    throw tooLarge;
  }
  const reader = res.body.getReader();
  const extractor = new TarExtractor(destDir, cfg.limits, enough && (() => {
    if (enough())
      return true;
    if (tooLarge)
      throw tooLarge;
    return false;
  }));
  const readCap = tooLarge ? Math.min(maxBytes, EARLY_BYTES) : maxBytes;
  let received = 0;
  const capped = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.byteLength;
      if (received > readCap)
        done(tooLarge ?? new SourceError(`${TOO_LARGE} more than ${megabytes(maxBytes)} MB compressed, over the download limit`));
      else
        done(null, chunk);
    }
  });
  const sink = new Writable({
    write(chunk, _encoding, done) {
      try {
        extractor.push(chunk);
        done();
      } catch (e) {
        done(e);
      }
    }
  });
  try {
    await pipeline(Readable.from(chunks(reader, signal)), capped, createGunzip(), sink);
    extractor.end();
    if (tooLarge)
      throw tooLarge;
    return true;
  } catch (e) {
    if (signal?.aborted)
      throw abortedError(signal);
    if (e instanceof EnoughArchive)
      return false;
    if (tooLarge)
      throw tooLarge;
    if (e instanceof SourceError || e instanceof ArchiveError)
      throw e;
    const code = e.code;
    if (typeof code === "string" && code.startsWith("Z_"))
      throw new ArchiveError(`archive is not valid gzip: ${e.message}`);
    throw new SourceError(`source download failed: ${requestErrorText(e)}`);
  } finally {
    extractor.abort();
    await reader.cancel().catch(() => {});
  }
}

// runner/src/protocol.ts
var encoder = new TextEncoder;
function wholeCodePointEnd(log, end) {
  if (end <= 0 || end >= log.length)
    return end;
  const last = log.charCodeAt(end - 1);
  const next = log.charCodeAt(end);
  const splitsPair = last >= 55296 && last <= 56319 && next >= 56320 && next <= 57343;
  return splitsPair ? end - 1 : end;
}

// runner/src/toolchain.ts
import { existsSync as existsSync2 } from "fs";
import { join as join3 } from "path";
var SANDBOX_GO_ROOT = "/opt/go";
var SANDBOX_NODE_ROOT = "/opt/node";
var SANDBOX_PYTHON_ROOT = "/opt/python";
var RUNTIME_SPECS = {
  go: { variable: "OPENCI_GOROOT", executable: "go" },
  node: { variable: "OPENCI_NODE_ROOT", executable: "node" },
  python: { variable: "OPENCI_PYTHON_ROOT", executable: "python3" }
};
var ELF_LOADER_PATH = "/lib64/ld-linux-x86-64.so.2";
var LOADER_NAME = "ld-linux-x86-64.so.2";
function toolchain(mountPoint, hostRoot, env) {
  const elfLoader = ["lib", "lib64"].map((dir) => join3(hostRoot, dir, LOADER_NAME)).find((path) => existsSync2(path)) ?? null;
  const libraries = elfLoader ? { LD_LIBRARY_PATH: `${mountPoint}/lib:${mountPoint}/lib64` } : {};
  return { hostRoot, mountPoint, elfLoader, env: { PATH: `${mountPoint}/bin`, ...libraries, ...env } };
}
function goToolchain(goRoot, limits) {
  return toolchain(SANDBOX_GO_ROOT, goRoot, {
    GOROOT: SANDBOX_GO_ROOT,
    GOCACHE: "/tmp/gocache",
    GOPATH: "/tmp/gopath",
    GOENV: "off",
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
    GOSUMDB: "off",
    GO111MODULE: "on",
    CGO_ENABLED: "0",
    GOMAXPROCS: String(limits.cpus),
    GOMEMLIMIT: String(Math.floor(limits.memoryBytes * 0.75))
  });
}
function nodeToolchain(nodeRoot) {
  return toolchain(SANDBOX_NODE_ROOT, nodeRoot, {});
}
function pythonToolchain(pythonRoot) {
  return toolchain(SANDBOX_PYTHON_ROOT, pythonRoot, {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PYTHONPATH: "/work/src:/work"
  });
}
function toolchainFor(ecosystem, root, limits) {
  switch (ecosystem) {
    case "go":
      return goToolchain(root, limits);
    case "node":
      return nodeToolchain(root);
    case "python":
      return pythonToolchain(root);
  }
}

// runner/src/project.ts
var GO_TEST_ARGV = [`${SANDBOX_GO_ROOT}/bin/go`, "test", "-count=1", "./..."];
var NODE_EMPTY_FILES_LINE = "# openci-empty-files ";
var NODE_REPORTER_SOURCE = `
import { relative } from "node:path";
import { tap } from "node:test/reporters";
export default async function* reporter(source) {
  const filesWithTests = new Set();
  const passing = [];
  async function* spy() {
    for await (const event of source) {
      const data = event.data ?? {};
      if (event.type === "test:summary" && typeof data.file === "string") filesWithTests.add(data.file);
      if (event.type === "test:pass" && typeof data.file === "string" && typeof data.name === "string") passing.push(data);
      yield event;
    }
  }
  yield* tap(spy());
  const emptyFiles = passing.filter((data) => !filesWithTests.has(data.file) && data.name === relative(process.cwd(), data.file)).length;
  yield "${NODE_EMPTY_FILES_LINE}" + emptyFiles + "\\n";
}
`;
var NODE_TEST_ARGV = [
  `${SANDBOX_NODE_ROOT}/bin/node`,
  "--test",
  `--test-reporter=data:text/javascript;base64,${Buffer.from(NODE_REPORTER_SOURCE).toString("base64")}`
];
var PYTHON_PASSED_LINE = "# openci-python-passed ";
var PYTHON_DISCOVER = `
import os, sys, unittest
sys.path[:0] = ["/work/src", "/work"]
class Result(unittest.TextTestResult):
    passed, current, ok = 0, None, False
    def startTest(self, test):
        super().startTest(test)
        self.current, self.ok = test, False
    def addSuccess(self, test):
        super().addSuccess(test)
        self.ok = True
    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        self.ok = self.ok or err is None
    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        if test is self.current: self.ok = False
    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.ok = False
    def stopTest(self, test):
        super().stopTest(test)
        self.passed += self.ok
suite = unittest.TestSuite(unittest.TestLoader().discover(start) for start in sys.argv[1:])
runner = unittest.TextTestRunner(resultclass=Result)
result = runner.run(suite)
with open(count_to, "w") as count: count.write(str(result.passed))
sys.exit(not result.wasSuccessful())
`;
var PYTHON_DISCOVER_PARENT = `
import os, subprocess, sys, tempfile
script, mode, *starts = sys.argv[1:]
groups = [[start] for start in starts] if mode == "apart" else [starts]
passed, failed = 0, False
for group in groups:
    keep = ()
    try: r, to = tempfile.mkstemp()
    except OSError:
        r, to = os.pipe()
        keep = (to,)
    code = subprocess.call([sys.executable, "-I", "-c", "count_to = %r" % to + script, *group], stdout=2, pass_fds=keep)
    if keep:
        os.close(to)
        os.set_blocking(r, False)
    try: count = os.read(r, 32)
    except BlockingIOError: count = b""
    os.close(r)
    if not keep and os.path.exists(to): os.unlink(to)
    passed += int(count or 0)
    failed = failed or code != 0 or not count
sys.stderr.write("\\n${PYTHON_PASSED_LINE}%d\\n" % passed)
sys.exit(failed)
`;
var PYTHON_TEST_DIRS = ["src", "tests"];
var isNodeTestFile = (path) => !path.includes("node_modules/") && (/^test\/[^/]+\.(?:c|m)?js$/.test(path) || /(^|\/)(?:[^/]+[._-]test|test-[^/]+|test)\.(?:c|m)?js$/.test(path));
var isNestedNodeTestFile = (path) => !path.includes("node_modules/") && /(^|\/)test\/.+\.(?:c|m)?js$/.test(path);
var isTypeScriptNodeTestFile = (path) => !path.includes("node_modules/") && !/(^|\/)\./.test(path) && (/(^|\/)(?:[^/]+[._-]test|test-[^/]+|test)\.(?:c|m)?ts$/.test(path) || /(^|\/)test\/.+\.(?:c|m)?ts$/.test(path));
var pythonTestDirs = (files) => PYTHON_TEST_DIRS.filter((dir) => files.some(({ path }) => path.startsWith(`${dir}/`) && /^test[^/]*\.py$/.test(path.slice(dir.length + 1))));
function pythonArgv(files, dirs) {
  const python = [`${SANDBOX_PYTHON_ROOT}/bin/python3`, "-I", "-c"];
  const paths = new Set(files.map(({ path }) => path));
  const collides = [...paths].some((path) => /^src\/test\w*\.py$/.test(path) && paths.has(path.replace("src/", "tests/")));
  return [...python, PYTHON_DISCOVER_PARENT, PYTHON_DISCOVER, collides ? "apart" : "together", ...dirs];
}
function detectProject(files) {
  if (files.some(({ path }) => path === "go.mod"))
    return { ecosystem: "go", argv: GO_TEST_ARGV };
  const hasPackageJson = files.some(({ path }) => path === "package.json");
  if (hasPackageJson && files.some(({ path }) => isNodeTestFile(path)))
    return { ecosystem: "node", argv: NODE_TEST_ARGV };
  const dirs = pythonTestDirs(files);
  if (dirs.length > 0)
    return { ecosystem: "python", argv: pythonArgv(files, dirs) };
  if (hasPackageJson && files.some(({ path }) => isNestedNodeTestFile(path))) {
    return { ecosystem: "node", argv: NODE_TEST_ARGV, preferDerived: true };
  }
  if (hasPackageJson && files.some(({ path }) => isTypeScriptNodeTestFile(path))) {
    return { ecosystem: "node", argv: NODE_TEST_ARGV, preferDerived: true };
  }
  return null;
}
var lastCount = (pattern, log) => {
  const matches = [...log.matchAll(pattern)];
  return Number(matches[matches.length - 1]?.[1] ?? 0);
};
function passedTests(ecosystem, log) {
  switch (ecosystem) {
    case "go":
      return null;
    case "node":
      return lastCount(/^# pass (\d+)$/gm, log) - lastCount(/^# openci-empty-files (\d+)$/gm, log);
    case "python":
      return lastCount(/^# openci-python-passed (\d+)$/gm, log);
  }
}

// runner/src/sandbox.ts
import { closeSync as closeSync3, mkdirSync as mkdirSync3, mkdtempSync, openSync as openSync3, readFileSync as readFileSync4, rmSync, statfsSync } from "fs";
import { availableParallelism } from "os";

// runner/src/logcapture.ts
function utf8CharLength(lead) {
  if (lead < 128)
    return 1;
  if (lead >= 192 && lead < 224)
    return 2;
  if (lead >= 224 && lead < 240)
    return 3;
  if (lead >= 240 && lead < 248)
    return 4;
  return 1;
}
function completeUtf8PrefixLength(buf) {
  let i = buf.length - 1;
  while (i >= 0 && buf.length - i < 4) {
    const byte = buf[i];
    if (byte === undefined || (byte & 192) !== 128)
      break;
    i -= 1;
  }
  const lead = buf[i];
  if (lead === undefined)
    return buf.length;
  return buf.length - i < utf8CharLength(lead) ? i : buf.length;
}
function utf8TailStart(buf) {
  let i = 0;
  while (i < buf.length) {
    const byte = buf[i];
    if (byte === undefined || (byte & 192) !== 128)
      break;
    i += 1;
  }
  return i;
}

class LogCapture {
  total = 0;
  head = [];
  headBytes = 0;
  tail = Buffer.alloc(0);
  headMax;
  tailMax;
  constructor(max) {
    this.headMax = Math.floor(max / 2);
    this.tailMax = max - this.headMax;
  }
  push(chunk) {
    this.total += chunk.byteLength;
    let rest = chunk;
    if (this.headBytes < this.headMax) {
      const take = Math.min(this.headMax - this.headBytes, rest.byteLength);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.byteLength > 0) {
      this.tail = Buffer.concat([this.tail, rest]);
      if (this.tail.byteLength > this.tailMax)
        this.tail = this.tail.subarray(this.tail.byteLength - this.tailMax);
    }
  }
  text() {
    const dropped = this.total - this.headBytes - this.tail.byteLength;
    if (dropped === 0)
      return Buffer.concat([...this.head, this.tail]).toString("utf8");
    const head = Buffer.concat(this.head);
    const marker = `
[... ${dropped} bytes of output truncated ...]
`;
    return head.subarray(0, completeUtf8PrefixLength(head)).toString("utf8") + marker + this.tail.subarray(utf8TailStart(this.tail)).toString("utf8");
  }
}

// runner/src/procfs.ts
import { readdirSync as readdirSync2, readFileSync as readFileSync3, writeFileSync } from "fs";
function listProcesses() {
  const children = new Map;
  for (const entry of readdirSync2("/proc")) {
    if (!/^\d+$/.test(entry))
      continue;
    try {
      const stat = readFileSync3(`/proc/${entry}/stat`, "latin1");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const siblings = children.get(ppid);
      if (siblings)
        siblings.push(Number(entry));
      else
        children.set(ppid, [Number(entry)]);
    } catch {
      continue;
    }
  }
  return children;
}
function descendants(root) {
  const children = listProcesses();
  const found = [];
  const queue = [root];
  for (let pid = queue.pop();pid !== undefined; pid = queue.pop()) {
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}
function kernelNumber(file, name) {
  const match = name.exec(readFileSync3(file, "utf8"));
  if (!match)
    throw new Error(`${file} has no ${name.source}`);
  return Number(match[1]);
}
var readMachineMemory = (proc) => ({
  availableBytes: () => (kernelNumber(`${proc}/meminfo`, /^MemAvailable:\s+(\d+) kB/m) + kernelNumber(`${proc}/meminfo`, /^SwapFree:\s+(\d+) kB/m)) * 1024,
  oomKills: () => kernelNumber(`${proc}/vmstat`, /^oom_kill (\d+)/m)
});
var machineMemory = readMachineMemory("/proc");
function killFirstWhenOutOfMemory(pid) {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, "1000");
  } catch (e) {
    const code = e.code;
    if (code !== "ENOENT" && code !== "ESRCH")
      throw e;
  }
}
function residentBytes(pid) {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync3(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}
function sigkill(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
}

// runner/src/rootfs.ts
import { chmodSync, copyFileSync, existsSync as existsSync3, mkdirSync as mkdirSync2, readdirSync as readdirSync3, realpathSync as realpathSync3, symlinkSync as symlinkSync2, writeFileSync as writeFileSync2 } from "fs";
import { basename as basename2, join as join4 } from "path";

// runner/src/runtime-install.ts
var RUNTIME_INSTALL_SOURCE = String.raw`const fs = require("node:fs");
const eco = process.argv[2];
const spec = String(process.argv[3] || "").trim().toLowerCase().replace(/^v/, "");
const mounted = String(process.argv[4] || "").trim();
const HOME = process.env.HOME || "/root";
const out = (line) => { console.log(line); process.exit(0); };
if (!spec || spec === "?") out("unavailable " + mounted);

const SHA256 = /^[0-9a-f]{64}$/i;
const SHA512 = /^[A-Za-z0-9+/]{64,}={0,2}$/;
const num = (v) => { const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v)); return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null; };
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };

// What the spec asks: exact x.y.z, a minor x.y(.x), a major x(.x), or a keyword of the runtime.
function parseSpec(s) {
  if (/^\d+\.\d+\.\d+$/.test(s)) return { kind: "exact", parts: s.split(".").map(Number) };
  let m = /^(\d+)\.(\d+)(?:\.(?:x|\*))?$/.exec(s);
  if (m) return { kind: "minor", parts: [Number(m[1]), Number(m[2])] };
  m = /^(\d+)(?:\.(?:x|\*))?$/.exec(s);
  if (m) return { kind: "major", parts: [Number(m[1])] };
  if (eco === "node") {
    if (s === "lts/*") return { kind: "lts", name: null };
    m = /^lts\/([a-z]+)$/.exec(s);
    if (m) return { kind: "lts", name: m[1] };
    if (s === "node" || s === "current" || s === "latest") return { kind: "latest" };
  }
  if (eco === "go" && (s === "stable" || s === "oldstable")) return { kind: s };
  if (eco === "bun" && (s === "latest" || s === "canary")) return { kind: s };
  return null;
}
const matches = (p, v) => {
  const q = num(v);
  if (!p || !q) return false;
  if (p.kind === "exact") return cmp(q, p.parts) === 0;
  if (p.kind === "minor") return q[0] === p.parts[0] && q[1] === p.parts[1];
  if (p.kind === "major") return q[0] === p.parts[0];
  return false;
};
const parsed = parseSpec(spec);
if (!parsed) out("unavailable " + mounted);
if (parsed.kind !== "lts" && parsed.kind !== "latest" && parsed.kind !== "stable" && parsed.kind !== "oldstable" && parsed.kind !== "canary") {
  if (matches(parsed, mounted)) out("satisfied " + mounted);
}

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
async function get(url, ms) {
  const options = { redirect: "follow", signal: AbortSignal.timeout(ms || 15000) };
  if (proxy) options.proxy = proxy;
  const res = await fetch(url, options);
  if (!res.ok) throw new Error("HTTP " + res.status + " for " + url);
  return res;
}
async function text(url, ms) { return await (await get(url, ms)).text(); }
async function json(url, ms) { return JSON.parse(await text(url, ms)); }
const MAX_BYTES = 400 * 1024 * 1024;
async function save(url, file) {
  const res = await get(url, 120000);
  const length = Number(res.headers.get("content-length") || 0);
  if (length > MAX_BYTES) throw new Error("archive is too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_BYTES) throw new Error("archive is too large");
  await Bun.write(file, bytes);
}
const hex = (algo, bytes) => new Bun.CryptoHasher(algo).update(bytes).digest("hex");
const base64 = (algo, bytes) => new Bun.CryptoHasher(algo).update(bytes).digest("base64");
function unpack(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const proc = Bun.spawnSync(["tar", "-xzf", file, "-C", dir, "--strip-components=1", "--no-same-owner"], { stdout: "ignore", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error("tar failed: " + proc.stderr.toString().trim().slice(0, 120));
}

async function resolvePython() {
  const sums = await text("https://github.com/astral-sh/python-build-standalone/releases/latest/download/SHA256SUMS");
  let best = null;
  for (const raw of sums.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(cpython-(\d+\.\d+\.\d+)\+\d+-x86_64-unknown-linux-gnu-install_only\.tar\.gz)$/.exec(raw.trim());
    if (!m || !matches(parsed, m[3])) continue;
    if (best === null || cmp(num(m[3]), num(best.version)) > 0) best = { version: m[3], name: m[2], sha256: m[1] };
  }
  if (!best) return null;
  return { version: best.version, url: "https://github.com/astral-sh/python-build-standalone/releases/latest/download/" + best.name, sha256: best.sha256, bin: "bin/python3", args: ["--version"], python: true };
}

async function resolveNode() {
  const list = await json("https://nodejs.org/dist/index.json");
  let best = null;
  for (const entry of list) {
    const m = /^v(\d+\.\d+\.\d+)$/.exec(String(entry.version));
    if (!m) continue;
    if (parsed.kind === "lts") {
      if (!entry.lts) continue;
      if (parsed.name && String(entry.lts).toLowerCase() !== parsed.name) continue;
    } else if (parsed.kind !== "latest" && !matches(parsed, m[1])) continue;
    if (best === null || cmp(num(m[1]), num(best)) > 0) best = m[1];
  }
  if (!best) return null;
  const sums = await text("https://nodejs.org/dist/v" + best + "/SHASUMS256.txt");
  const line = sums.split("\n").map((l) => l.trim()).find((l) => l.endsWith("node-v" + best + "-linux-x64.tar.gz"));
  const sha256 = line?.split(/\s+/)[0] || "";
  if (!SHA256.test(sha256)) return null;
  return { version: best, url: "https://nodejs.org/dist/v" + best + "/node-v" + best + "-linux-x64.tar.gz", sha256, bin: "bin/node", args: ["--version"] };
}

async function resolveGo() {
  const list = await json("https://go.dev/dl/?mode=json&include=all");
  const versions = [];
  for (const entry of list) {
    const m = /^go(\d+\.\d+\.\d+)$/.exec(String(entry.version));
    if (m) versions.push({ version: m[1], stable: !!entry.stable, files: entry.files || [] });
  }
  versions.sort((a, b) => cmp(num(b.version), num(a.version)));
  const stable = versions.filter((v) => v.stable);
  let pick = null;
  if (parsed.kind === "stable") pick = stable[0] || null;
  else if (parsed.kind === "oldstable") {
    const top = stable[0] ? num(stable[0].version) : null;
    pick = top ? stable.find((v) => num(v.version)[0] !== top[0] || num(v.version)[1] !== top[1]) || null : null;
  } else pick = versions.find((v) => matches(parsed, v.version)) || null;
  if (!pick) return null;
  const file = pick.files.find((f) => f.os === "linux" && f.arch === "amd64" && f.kind === "archive" && f.filename === "go" + pick.version + ".linux-amd64.tar.gz");
  if (!file || !SHA256.test(String(file.sha256 || ""))) return null;
  return { version: pick.version, url: "https://go.dev/dl/" + file.filename, sha256: String(file.sha256), bin: "bin/go", args: ["version"] };
}

async function resolveBun() {
  const meta = await json("https://registry.npmjs.org/@oven/bun-linux-x64");
  const tags = meta["dist-tags"] || {};
  const versions = Object.keys(meta.versions || {});
  let pick = null;
  if (parsed.kind === "latest") pick = tags.latest || null;
  else if (parsed.kind === "canary") pick = tags.canary || null;
  else {
    const found = versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && matches(parsed, v));
    found.sort((a, b) => cmp(num(b), num(a)));
    pick = found[0] || null;
  }
  if (!pick || !meta.versions[pick]) return null;
  const dist = meta.versions[pick].dist || {};
  const integrity = String(dist.integrity || "").split(/\s+/).find((token) => token.startsWith("sha512-")) || "";
  const sha512 = integrity.slice(7);
  if (!dist.tarball || !SHA512.test(sha512)) return null;
  return { version: pick, url: dist.tarball, sha512, bin: "bin/bun", args: ["--version"] };
}

try {
  const resolved = eco === "python" ? await resolvePython() : eco === "node" ? await resolveNode() : eco === "go" ? await resolveGo() : eco === "bun" ? await resolveBun() : null;
  if (!resolved) out("unavailable " + mounted);
  // Never install what no published checksum covers: a missing or empty field is not a pass.
  if (!(resolved.sha256 && SHA256.test(resolved.sha256)) && !(resolved.sha512 && SHA512.test(resolved.sha512))) out("unavailable " + mounted);
  if (resolved.version === mounted) out("satisfied " + mounted);
  const file = "/tmp/openci-runtime-" + eco + ".tgz";
  await save(resolved.url, file);
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
  if (resolved.sha256 && hex("sha256", bytes) !== resolved.sha256) throw new Error("sha256 mismatch");
  if (resolved.sha512 && base64("sha512", bytes) !== resolved.sha512) throw new Error("sha512 mismatch");
  const dir = HOME + "/.openci/runtimes/" + eco + "-" + resolved.version;
  fs.rmSync(dir, { recursive: true, force: true });
  unpack(file, dir);
  fs.rmSync(file, { force: true });
  const bin = dir + "/" + resolved.bin;
  if (!fs.existsSync(bin)) throw new Error("no " + resolved.bin + " in the archive");
  if (resolved.python && !fs.existsSync(dir + "/bin/python")) fs.symlinkSync("python3", dir + "/bin/python");
  // As provision.sh does for the mounted Bun: the npm archive has no bunx.
  if (eco === "bun" && !fs.existsSync(dir + "/bin/bunx")) fs.symlinkSync("bun", dir + "/bin/bunx");
  out("installed " + resolved.version + " " + dir);
} catch (error) {
  process.stderr.write("[openci] runtime " + eco + " " + spec + ": " + (error && error.message ? error.message : String(error)) + "\n");
  out("unavailable " + mounted);
}
`;

// runner/src/proxy-relay.ts
import { createServer, isIP } from "net";
import { connect as tlsConnect } from "tls";
var MAX_CONNECTIONS = 256;
var HALF_CLOSE_IDLE_MS = 60000;
var RUN_CONNECTIONS = 32;
var RECEIVING_MS = 1000;
async function startProxyRelay(socketPath, target, extraCa, options = {}) {
  const halfCloseIdleMs = options.halfCloseIdleMs ?? HALF_CLOSE_IDLE_MS;
  const receivingMs = options.receivingMs ?? RECEIVING_MS;
  const live = new Set;
  const upstreams = new Set;
  const waiting = new Map;
  const makeRoom = () => {
    if (upstreams.size < RUN_CONNECTIONS)
      return;
    let longestSilent = null;
    let since = Infinity;
    for (const [drop, lastDataMs] of waiting) {
      if (lastDataMs >= since)
        continue;
      longestSilent = drop;
      since = lastDataMs;
    }
    if (performance.now() - since >= receivingMs)
      longestSilent?.();
  };
  const server = createServer({ allowHalfOpen: true }, (client) => {
    live.add(client);
    let upstream = null;
    let answerTimer = null;
    const clearAnswerTimer = () => {
      if (answerTimer)
        clearTimeout(answerTimer);
      answerTimer = null;
      waiting.delete(abort);
    };
    const release = () => {
      clearAnswerTimer();
      live.delete(client);
      if (upstream) {
        live.delete(upstream);
        upstreams.delete(upstream);
      }
    };
    const abort = () => {
      clearAnswerTimer();
      client.destroy();
      upstream?.destroy();
      release();
    };
    const waitForAnswer = (lastDataMs) => {
      if (!upstream || upstream.destroyed)
        return;
      clearAnswerTimer();
      answerTimer = setTimeout(abort, halfCloseIdleMs);
      waiting.set(abort, lastDataMs);
    };
    client.on("error", abort);
    client.on("end", () => waitForAnswer(-Infinity));
    client.on("close", () => {
      upstream?.destroy();
      release();
    });
    makeRoom();
    let conn;
    try {
      conn = tlsConnect({
        host: target.host,
        port: target.port,
        ...isIP(target.host) ? {} : { servername: target.host },
        ...extraCa ? { ca: extraCa } : {}
      });
    } catch {
      abort();
      return;
    }
    upstream = conn;
    live.add(conn);
    upstreams.add(conn);
    conn.on("data", () => {
      if (answerTimer)
        waitForAnswer(performance.now());
    });
    conn.on("error", abort);
    conn.on("close", () => {
      clearAnswerTimer();
      live.delete(conn);
      upstreams.delete(conn);
      if (!client.destroyed)
        client.end();
    });
    conn.once("secureConnect", () => {
      conn.write(`OPENCI1 ${target.token}
`);
      client.pipe(conn, { end: false });
      conn.pipe(client);
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of live)
        socket.destroy();
    })
  };
}
var PROXY_FORWARDER_SOURCE = `const net = require("node:net");
net.createServer({ allowHalfOpen: true }, (client) => {
  const relay = net.connect("/run/openci-proxy.sock");
  const abort = () => { client.destroy(); relay.destroy(); };
  client.on("error", abort).on("close", abort);
  relay.on("error", abort);
  // A clean relay close ends the client's response and lets the pipe drain the queued bytes.
  relay.on("close", () => { if (!client.destroyed) client.end(); });
  client.pipe(relay);
  relay.pipe(client);
}).listen(Number(process.argv[2]), "127.0.0.1", () => require("node:fs").writeFileSync(process.argv[3], ""));
`;

// runner/src/rootfs.ts
var SANDBOX_HELPERS = "/opt/openci";
var SANDBOX_BUN = "/opt/bun/bin/bun";
var PROXY_SOCKET_PATH = "/run/openci-proxy.sock";
var PROXY_PORT = 3128;
var PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`;
var FORWARDER_READY_FILE = "/run/openci-forwarder.ready";
var HOST_CA_BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"];
var SANDBOX_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
var DEBIAN_LIB_DIR = "usr/lib/x86_64-linux-gnu";
var RUNTIME_MOUNTS = { go: SANDBOX_GO_ROOT, node: SANDBOX_NODE_ROOT, python: SANDBOX_PYTHON_ROOT };
var NESTED_LAYER = ["/usr/bin/unshare", "--user", "--map-root-user", "--mount", "--", "/usr/bin/setpriv", "--bounding-set", "-all,+setfcap,+sys_admin,+net_admin", "--"];
var NO_NESTED_NOTE = "[openci] note: \uC774 \uAE30\uAE30\uB294 \uC911\uCCA9 \uC0CC\uB4DC\uBC15\uC2A4\uB97C \uC9C0\uC6D0\uD558\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4 (this runner does not support nested sandboxes)";
var entryScript = (nestedSandbox) => `#!/bin/bash
if [ -S ${PROXY_SOCKET_PATH} ]; then
  ${SANDBOX_BUN} ${SANDBOX_HELPERS}/forward.js ${PROXY_PORT} ${FORWARDER_READY_FILE} </dev/null >/dev/null 2>&1 &
  for _ in $(seq 100); do [ -e ${FORWARDER_READY_FILE} ] && break; sleep 0.1; done
fi
# bwrap reads its go signal from fd 0 (--block-fd 0) and closes it: a program would get 0 for the next file it opens.
${nestedSandbox ? "" : `echo '${NO_NESTED_NOTE}'
`}exec ${nestedSandbox ? `${NESTED_LAYER.join(" ")} ` : ""}/bin/bash -lc "$1" </dev/null
`;
var run2 = async (argv, signal) => {
  if (signal?.aborted)
    throw new Error(`${argv[0]} aborted`);
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const onAbort = () => {
    proc.kill("SIGKILL");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (signal?.aborted)
      throw new Error(`${argv[0]} aborted`);
    if (code !== 0)
      throw new Error(`${argv[0]} failed: ${err.trim().slice(0, 500)}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};
function shadowHostLibraries(runtimeRoot, mountPoint, rootDir) {
  const debianLibs = join4(rootDir, DEBIAN_LIB_DIR);
  return ["lib", "lib64"].flatMap((dir) => {
    const libDir = join4(runtimeRoot, dir);
    if (!existsSync3(libDir))
      return [];
    return readdirSync3(libDir).filter((name) => existsSync3(join4(debianLibs, name))).map((name) => ({ hostPath: realpathSync3(join4(debianLibs, name)), sandboxPath: `${mountPoint}/${dir}/${name}` }));
  });
}
function buildJobs(cpus, memoryBytes) {
  return Math.max(1, Math.min(cpus, Math.floor(memoryBytes / (2 * 1024 * 1024 * 1024))));
}
function buildJobsEnv(jobs) {
  const n = String(jobs);
  return { CARGO_BUILD_JOBS: n, OMP_NUM_THREADS: n };
}
function sandboxEnv(input, mountPoints, hasCa) {
  const path = [...mountPoints.map((m) => `${m}/bin`), "/opt/bun/bin", "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":");
  const env = {
    PATH: path,
    HOME: "/root",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    TERM: "dumb",
    DEBIAN_FRONTEND: "noninteractive",
    CI: "true",
    GOMAXPROCS: String(input.limits.cpus),
    GOTOOLCHAIN: "local",
    GITHUB_REPOSITORY: input.source.repository,
    GITHUB_SHA: input.source.sha,
    ...buildJobsEnv(buildJobs(input.limits.cpus, input.limits.memoryBytes))
  };
  if (hasCa)
    Object.assign(env, { SSL_CERT_FILE: SANDBOX_CA_BUNDLE, CURL_CA_BUNDLE: SANDBOX_CA_BUNDLE, REQUESTS_CA_BUNDLE: SANDBOX_CA_BUNDLE, GIT_SSL_CAINFO: SANDBOX_CA_BUNDLE });
  if (input.proxySocket) {
    const noProxy = "localhost,127.0.0.1";
    for (const name of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "CARGO_HTTP_PROXY"])
      env[name] = PROXY_URL;
    for (const name of ["no_proxy", "NO_PROXY"])
      env[name] = noProxy;
  }
  return env;
}
async function prepareRootfs(input) {
  const rootDir = join4(input.jobDir, "root");
  const helperDir = join4(input.jobDir, "helpers");
  mkdirSync2(rootDir);
  await run2(["cp", "-a", "--reflink=auto", `${input.rootfs}/.`, rootDir], input.signal);
  mkdirSync2(helperDir);
  writeFileSync2(join4(helperDir, "entry.sh"), entryScript(input.nestedSandbox));
  writeFileSync2(join4(helperDir, "forward.js"), PROXY_FORWARDER_SOURCE);
  writeFileSync2(join4(helperDir, "runtime.js"), RUNTIME_INSTALL_SOURCE);
  chmodSync(join4(helperDir, "entry.sh"), 493);
  mkdirSync2(join4(helperDir, basename2(TOOL_DIR)));
  mkdirSync2(join4(helperDir, basename2(COMPONENT_TOOL_DIR)));
  for (const tool of COMPONENT_TOOLS)
    symlinkSync2(join4("..", basename2(TOOL_DIR), tool), join4(helperDir, basename2(COMPONENT_TOOL_DIR), tool));
  for (const tool of TOOL_LAUNCHERS)
    writeFileSync2(join4(helperDir, basename2(TOOL_DIR), tool), TOOL_LAUNCHER, { mode: 493 });
  mkdirSync2(join4(helperDir, basename2(PACKAGE_TOOL_DIR)));
  for (const tool of PACKAGE_TOOLS)
    writeFileSync2(join4(helperDir, basename2(PACKAGE_TOOL_DIR), tool), PACKAGE_TOOL, { mode: 493 });
  const etc = join4(rootDir, "etc");
  mkdirSync2(join4(etc, "apt/apt.conf.d"), { recursive: true });
  mkdirSync2(join4(etc, "profile.d"), { recursive: true });
  writeFileSync2(join4(etc, "hosts"), `127.0.0.1 localhost
::1 localhost
`);
  const readOnlyMounts = [{ hostPath: realpathSync3(input.bunBinary), sandboxPath: SANDBOX_BUN }, { hostPath: helperDir, sandboxPath: SANDBOX_HELPERS }];
  const mountPoints = [];
  for (const [ecosystem, hostRoot] of Object.entries(input.runtimes)) {
    const mountPoint = RUNTIME_MOUNTS[ecosystem];
    mountPoints.push(mountPoint);
    readOnlyMounts.push({ hostPath: hostRoot, sandboxPath: mountPoint }, ...shadowHostLibraries(hostRoot, mountPoint, rootDir));
  }
  const pathEntries = [...mountPoints.map((m) => `${m}/bin`), "$HOME/.local/bin", "/opt/bun/bin", COMPONENT_TOOL_DIR, "$HOME/.cargo/bin", "$PATH", TOOL_DIR];
  writeFileSync2(join4(etc, "profile.d/00-openci.sh"), `export PATH="${pathEntries.join(":")}"
`);
  const proxyConf = input.proxySocket ? `Acquire::http::Proxy "${PROXY_URL}";
Acquire::https::Proxy "${PROXY_URL}";
` : "";
  writeFileSync2(join4(etc, "apt/apt.conf.d/99openci"), `${proxyConf}APT::Sandbox::User "root";
Acquire::Retries "3";
APT::Get::Assume-Yes "true";
DPkg::Path "${PACKAGE_TOOL_DIR}:/usr/sbin:/usr/bin:/sbin:/bin";
`);
  const caBundle = HOST_CA_BUNDLES.find((path) => existsSync3(path));
  if (caBundle) {
    mkdirSync2(join4(etc, "ssl/certs"), { recursive: true });
    copyFileSync(caBundle, join4(etc, "ssl/certs/ca-certificates.crt"));
  }
  return {
    rootDir,
    helperDir,
    readOnlyMounts,
    proxySocket: input.proxySocket,
    env: sandboxEnv(input, mountPoints, caBundle !== undefined)
  };
}

// runner/src/sandbox.ts
class SandboxUnsupportedError extends Error {
}
var SANDBOX_SRC = "/work";
var DEFAULT_TIMERS = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) => clearTimeout(handle)
};
var SETUP_TIMEOUT_MS = 1e4;
var NESTED_USERNS_REFUSED = /bwrap: Creating new namespace failed|unshare failed: Operation not permitted|write failed \/proc\/self\/uid_map/;
var WATCHDOG_INTERVAL_MS = 250;
var MACHINE_MEMORY_FLOOR_BYTES = 128 * 1024 * 1024;
var DISK_EXHAUSTED_BYTES = 256 * 1024 * 1024;
var CPU_LIMIT_SLACK_SEC = 10;
var NOFILE_LIMIT = 1024;
var ROOTFS_NOFILE_LIMIT = 65536;
var baseArgs = (env, rootIdentity) => [
  "--json-status-fd",
  "3",
  "--block-fd",
  "0",
  "--unshare-user",
  "--unshare-ipc",
  "--unshare-pid",
  "--unshare-net",
  "--unshare-uts",
  "--unshare-cgroup",
  ...rootIdentity ? ["--uid", "0", "--gid", "0", "--cap-add", "CAP_SETFCAP"] : [],
  ...rootIdentity ? [] : ["--disable-userns"],
  "--die-with-parent",
  "--new-session",
  "--hostname",
  "openci",
  "--clearenv",
  ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v])
];
function buildRootfsBwrapArgs(srcDir, argv, rootfs) {
  return [
    ...baseArgs(rootfs.env, true),
    "--bind",
    rootfs.rootDir,
    "/",
    ...rootfs.readOnlyMounts.flatMap((m) => ["--ro-bind", m.hostPath, m.sandboxPath]),
    "--bind",
    srcDir,
    SANDBOX_SRC,
    ...rootfs.proxySocket ? ["--bind", rootfs.proxySocket, PROXY_SOCKET_PATH] : [],
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    SANDBOX_SRC,
    "--",
    ...argv
  ];
}
var PINNED_TMPFS_BYTES = 1024 * 1024 * 1024;
function buildBwrapArgs(cfg, srcDir, argv) {
  const { toolchain } = cfg;
  const env = { HOME: "/tmp/home", TMPDIR: "/tmp", ...toolchain.env };
  return [
    ...baseArgs(env, false),
    "--ro-bind",
    toolchain.hostRoot,
    toolchain.mountPoint,
    ...toolchain.elfLoader ? ["--ro-bind", toolchain.elfLoader, ELF_LOADER_PATH] : [],
    "--ro-bind",
    srcDir,
    SANDBOX_SRC,
    "--size",
    String(Math.min(cfg.limits.tmpBytes, PINNED_TMPFS_BYTES)),
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--remount-ro",
    "/",
    "--chdir",
    SANDBOX_SRC,
    "--",
    ...argv
  ];
}
function cpuLimitSeconds(timeoutSec, parallelism) {
  return timeoutSec * Math.max(1, Math.floor(parallelism)) + CPU_LIMIT_SLACK_SEC;
}
async function applyRlimits(cfg, pids, timeoutSec, commandMode) {
  const { limits } = cfg;
  const cpuLimitSec = cpuLimitSeconds(timeoutSec, Math.max(availableParallelism(), limits.cpus));
  for (const pid of pids) {
    const proc = Bun.spawn([
      cfg.prlimitPath,
      `--pid=${pid}`,
      `--cpu=${cpuLimitSec}`,
      ...commandMode ? [] : [`--as=${limits.memoryBytes * 2}`],
      `--nproc=${limits.maxProcs}`,
      `--nofile=${commandMode ? ROOTFS_NOFILE_LIMIT : NOFILE_LIMIT}`,
      `--fsize=${limits.tmpBytes}`,
      "--core=0"
    ], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0)
      return `prlimit failed for pid ${pid}: ${err.trim()}`;
  }
  return null;
}
function readStatus(statusFile) {
  let childPid = null;
  let exitCode = null;
  let finished = false;
  for (const line of readFileSync4(statusFile, "utf8").split(`
`)) {
    if (!line.trim())
      continue;
    try {
      const doc = JSON.parse(line);
      if (typeof doc["child-pid"] === "number")
        childPid = doc["child-pid"];
      if (typeof doc["exit-code"] === "number") {
        exitCode = doc["exit-code"];
        finished = true;
      }
      if (doc["setup-failed"] === true) {
        exitCode = null;
        finished = true;
      }
    } catch {
      continue;
    }
  }
  return { childPid, exitCode, finished };
}
function freeDiskBytes(path) {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}
function requireToolchain(cfg) {
  if (!cfg.toolchain)
    throw new SandboxUnsupportedError("pinned-runtime mode needs a toolchain");
  return cfg.toolchain;
}
async function runInSandbox(cfg, req) {
  if (req.deadline?.aborted)
    return { outcome: "timeout", exitCode: null, log: "", childStarted: false };
  const capture = new LogCapture(cfg.limits.maxLogBytes);
  const timers = req.timers ?? DEFAULT_TIMERS;
  const aborted = (log, childStarted) => ({ outcome: "aborted", exitCode: null, log, childStarted });
  if (req.signal?.aborted)
    return aborted("", false);
  const { machine } = req;
  const leastAvailable = machine ? Math.max(MACHINE_MEMORY_FLOOR_BYTES, machine.availableBytes() - cfg.limits.memoryBytes) : 0;
  const oomKillsBefore = machine?.oomKills() ?? 0;
  const statusFd = openSync3(req.statusFile, "w");
  let proc;
  const umask = process.umask(18);
  try {
    const args = req.rootfs ? buildRootfsBwrapArgs(req.srcDir, req.argv, req.rootfs) : buildBwrapArgs({ ...cfg, toolchain: requireToolchain(cfg) }, req.srcDir, req.argv);
    proc = Bun.spawn([cfg.bwrapPath, ...args], {
      env: {},
      stdio: ["pipe", "pipe", "pipe", statusFd]
    });
  } finally {
    process.umask(umask);
    closeSync3(statusFd);
  }
  let stopReason = null;
  let childPid = null;
  let abortRequested = false;
  let lowestFreeDisk = Infinity;
  let released = false;
  const resultWritten = () => {
    try {
      return readStatus(req.statusFile).finished;
    } catch {
      return false;
    }
  };
  const stop = (reason) => {
    if (stopReason)
      return;
    if (resultWritten())
      return;
    stopReason = reason;
    for (const pid of new Set([proc.pid, ...descendants(proc.pid), ...childPid ? [childPid] : []]))
      sigkill(pid);
  };
  const notes = new Map;
  const noteOnce = (what, e) => {
    if (!notes.has(what))
      notes.set(what, `
[openci-runner] could not ${what}: ${e instanceof Error ? e.message : String(e)}
`);
  };
  const noteFailedCheck = (e) => noteOnce("check the job's memory and disk", e);
  const onAbort = () => {
    abortRequested = true;
    stop("aborted");
  };
  req.signal?.addEventListener("abort", onAbort, { once: true });
  if (req.signal?.aborted)
    onAbort();
  const onDeadline = () => stop("timeout");
  req.deadline?.addEventListener("abort", onDeadline, { once: true });
  if (req.deadline?.aborted)
    onDeadline();
  const pump = async (stream) => {
    for await (const chunk of stream)
      capture.push(chunk);
  };
  const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  let setupError = null;
  const setupDeadline = Date.now() + SETUP_TIMEOUT_MS;
  while (!stopReason && !exited()) {
    childPid = readStatus(req.statusFile).childPid;
    if (childPid)
      break;
    if (Date.now() > setupDeadline) {
      setupError = "sandbox did not start in time";
      break;
    }
    await Bun.sleep(10);
  }
  let timer;
  let watchdog;
  if (childPid && !stopReason && !setupError) {
    const pids = [...new Set([proc.pid, childPid, ...descendants(proc.pid)])];
    for (const pid of machine ? pids : []) {
      try {
        killFirstWhenOutOfMemory(pid);
      } catch (e) {
        noteOnce("make the kernel choose the job first when memory runs out", e);
      }
    }
    const rlimitError = await applyRlimits(cfg, pids, req.timeoutSec, req.rootfs !== undefined);
    if (rlimitError && !stopReason)
      setupError = rlimitError;
  }
  if (setupError) {
    stop("setup-failed");
  } else if (childPid && !stopReason) {
    timer = timers.setTimeout(() => stop("timeout"), req.timeoutSec * 1000);
    const check = () => {
      if (stopReason || exited() || resultWritten())
        return;
      const overLimit = machine ? machine.availableBytes() < leastAvailable : [proc.pid, ...descendants(proc.pid)].reduce((sum, pid) => sum + residentBytes(pid), 0) > cfg.limits.memoryBytes;
      if (overLimit)
        stop("memory");
      lowestFreeDisk = Math.min(lowestFreeDisk, freeDiskBytes(cfg.workDir));
    };
    watchdog = setInterval(() => {
      try {
        check();
      } catch (e) {
        noteFailedCheck(e);
      }
    }, WATCHDOG_INTERVAL_MS);
    try {
      proc.stdin.write("go");
      released = true;
      await proc.stdin.end();
    } catch (e) {
      if (!stopReason)
        setupError = `sandbox did not accept the start signal: ${e instanceof Error ? e.message : String(e)}`;
      stop("setup-failed");
    }
  }
  await proc.exited;
  let killedByKernel = false;
  try {
    killedByKernel = machine !== undefined && machine.oomKills() > oomKillsBefore;
  } catch (e) {
    noteFailedCheck(e);
  }
  await pumps;
  if (timer !== undefined)
    timers.clearTimeout(timer);
  clearInterval(watchdog);
  req.signal?.removeEventListener("abort", onAbort);
  req.deadline?.removeEventListener("abort", onDeadline);
  lowestFreeDisk = Math.min(lowestFreeDisk, freeDiskBytes(cfg.workDir));
  const log = capture.text() + [...notes.values()].join("");
  const { childPid: finalChildPid, exitCode } = readStatus(req.statusFile);
  const childStarted = released || exitCode !== null;
  if (abortRequested && stopReason === "aborted")
    return aborted(log, childStarted);
  if (setupError)
    return { outcome: "setup-failed", exitCode: null, log: `${setupError}
${log}`, childStarted };
  if (stopReason)
    return { outcome: stopReason, exitCode: null, log, childStarted };
  if (killedByKernel && childStarted && exitCode !== 0)
    return { outcome: "memory", exitCode, log, childStarted };
  if (exitCode === null) {
    if (finalChildPid === null && NESTED_USERNS_REFUSED.test(log))
      return { outcome: "nested-userns", exitCode: proc.exitCode, log, childStarted };
    return { outcome: "setup-failed", exitCode: proc.exitCode, log, childStarted };
  }
  if (exitCode !== 0 && lowestFreeDisk < DISK_EXHAUSTED_BYTES)
    return { outcome: "disk", exitCode, log, childStarted };
  return { outcome: "exited", exitCode, log, childStarted };
}

// runner/src/job.ts
var NOTE = "[openci-runner]";
var MAX_NOTE_CHARS = 200;
function withNote(status, log, note) {
  const line = note.split(`
`)[0];
  const clipped = line.length > MAX_NOTE_CHARS ? `${line.slice(0, wholeCodePointEnd(line, MAX_NOTE_CHARS - 1))}\u2026` : line;
  return { status, log: `${log}${log === "" || log.endsWith(`
`) ? "" : `
`}${NOTE} ${clipped}
` };
}
function toJobResult(result, timeoutSec, memoryBytes) {
  switch (result.outcome) {
    case "exited":
      return { status: result.exitCode === 0 ? "passed" : "failed", log: result.log };
    case "timeout":
      return withNote("failed", result.log, `timed out after ${timeoutSec}s`);
    case "memory":
      return { ...withNote("failed", result.log, `out of memory: the job passed its limit of ${memoryBytes} bytes or used up what the runner had left`), limit: "memory" };
    case "disk":
      return { ...withNote("failed", result.log, "the runner's disk filled up"), limit: "disk" };
    case "nested-userns":
      return { ...withNote("failed", result.log, "user namespaces are blocked on this host"), limit: "nested-userns" };
    case "aborted":
      return withNote("error", result.log, "worker aborted the job");
    case "setup-failed":
      return withNote("error", result.log, "sandbox setup failed");
  }
}

// runner/src/budget.ts
var budgetSpent = (budgetSec, elapsedSec, phase) => withNote("error", "", `${TOO_LARGE} ${phase} took ${Math.round(elapsedSec)}s of the ${budgetSec}s job budget`);

// runner/src/command-job.ts
import { join as join5 } from "path";

// runner/src/direct-net.ts
import { lookup } from "dns/promises";
import { isIP as isIP2, isIPv4, isIPv6, connect, createServer as createServer2 } from "net";
import { networkInterfaces } from "os";
var DENY_PORTS = new Set([25, 465, 587, 2525, 3333, 3334, 3335, 4444, 5555, 7777, 8888, 9999, 14433, 14444, 45560, 45700]);
var DENY_DOMAINS = [
  "nanopool.org",
  "supportxmr.com",
  "minexmr.com",
  "moneroocean.stream",
  "hashvault.pro",
  "herominers.com",
  "2miners.com",
  "f2pool.com",
  "nicehash.com",
  "unmineable.com",
  "c3pool.com",
  "xmrpool.eu",
  "minergate.com",
  "ethermine.org",
  "viabtc.com",
  "antpool.com",
  "poolin.com",
  "kryptex.network",
  "zpool.ca",
  "mining-dutch.nl"
];
var DEFAULT_MAX_CONNECTIONS = 256;
var DEFAULT_MAX_BYTES = 32 * 1024 ** 3;
var DEFAULT_IDLE_MS = 300000;
var DEFAULT_CONNECT_TIMEOUT_MS = 30000;
var GRACEFUL_END_MS = 5000;
var HALF_CLOSE_IDLE_MS2 = 60000;
var MAX_HEAD_BYTES = 16 * 1024;
function v4Bytes(ip) {
  return ip.split(".").map(Number);
}
function inV4(b, base, bits) {
  const target = v4Bytes(base);
  let left = bits;
  for (let i = 0;i < 4 && left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 255 : 255 << 8 - left & 255;
    if (((b[i] ?? 0) & mask) !== ((target[i] ?? 0) & mask))
      return false;
  }
  return true;
}
var V4_BLOCKED = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];
function v6Bytes(raw) {
  let text = raw.split("%")[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (!isIPv4(dotted[1]))
      return null;
    const [a, b, c, d] = v4Bytes(dotted[1]);
    text = text.slice(0, dotted.index) + (a << 8 | b).toString(16) + ":" + (c << 8 | d).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2)
    return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0)
    return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g))
      return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 255);
  }
  return out.length === 16 ? out : null;
}
function inV6(b, prefix, bits) {
  for (let i = 0;i * 8 < bits; i++) {
    const left = bits - i * 8;
    const mask = left >= 8 ? 255 : 255 << 8 - left & 255;
    if (((b[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask))
      return false;
  }
  return true;
}
var g = (...groups) => groups.flatMap((n) => [n >> 8, n & 255]);
var V6_BLOCKED = [
  [g(0), 8],
  [g(100, 65435), 32],
  [g(256), 64],
  [g(256, 0, 0, 1), 64],
  [g(24320), 16],
  [g(8193), 23],
  [g(8193, 3512), 32],
  [g(8194), 16],
  [g(16383), 20],
  [g(64512), 7],
  [g(65152), 10],
  [g(65216), 10],
  [g(65280), 8]
];
function blockedV4(b) {
  return V4_BLOCKED.some(([base, bits]) => inV4(b, base, bits));
}
function blockedAddress(ip) {
  if (isIPv4(ip))
    return blockedV4(v4Bytes(ip));
  if (isIPv6(ip)) {
    const b = v6Bytes(ip);
    if (!b)
      return true;
    const tail = b.slice(12);
    const mapped = b.slice(0, 10).every((n) => n === 0) && b[10] === 255 && b[11] === 255;
    const compatible = b.slice(0, 12).every((n) => n === 0);
    if (mapped)
      return blockedV4(tail);
    if (compatible)
      return tail.every((n) => n === 0) || tail.join(".") === "0.0.0.1" || blockedV4(tail);
    return V6_BLOCKED.some(([prefix, bits]) => inV6(b, prefix, bits));
  }
  return false;
}
function addressKey(ip) {
  const text = ip.split("%")[0].trim();
  if (isIPv4(text))
    return `4:${v4Bytes(text).join(".")}`;
  if (!isIPv6(text))
    return null;
  const b = v6Bytes(text);
  if (!b)
    return null;
  const mapped = b.slice(0, 10).every((n) => n === 0) && b[10] === 255 && b[11] === 255;
  return mapped ? `4:${b.slice(12).join(".")}` : `6:${b.join(".")}`;
}
function hostAddressMatcher(addresses) {
  const keys = new Set;
  for (const address of addresses) {
    const key = addressKey(address);
    if (key !== null)
      keys.add(key);
  }
  return (ip) => {
    const key = addressKey(ip);
    return key !== null && keys.has(key);
  };
}
function interfaceAddresses() {
  const out = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? [])
      if (entry?.address)
        out.push(entry.address);
  }
  return out;
}
function addressRefusal(ip, hostBlocked) {
  if (hostBlocked(ip))
    return "runner host address";
  return blockedAddress(ip) ? "private or metadata address" : null;
}
function deniedTarget(host, port) {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return "bad port";
  if (DENY_PORTS.has(port))
    return `port ${port} is blocked`;
  if (DENY_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`)))
    return "mining pool";
  if (isIP2(name) && blockedAddress(name))
    return "private or metadata address";
  return null;
}
function parseHostPort(text, defaultPort) {
  const m = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/.exec(text) ?? /^([^:\s/]+)(?::(\d+))?$/.exec(text);
  return m ? { host: m[1], port: m[2] ? Number(m[2]) : defaultPort } : null;
}
async function startDirectNet(socketPath, options = {}) {
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const halfCloseIdleMs = Math.min(idleMs, options.halfCloseIdleMs ?? HALF_CLOSE_IDLE_MS2);
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const resolveHost = options.resolve ?? (async (host) => (await lookup(host)).address);
  const hostBlocked = hostAddressMatcher(options.hostAddresses ?? interfaceAddresses());
  const injectedBlock = options.isBlocked;
  const addressRefused = injectedBlock ? (ip) => injectedBlock(ip) ? "private or metadata address" : null : (ip) => addressRefusal(ip, hostBlocked);
  const live = new Set;
  let active = 0;
  let totalBytes = 0;
  const open = async (host, port, allowHalfOpen) => {
    const why = deniedTarget(host, port);
    if (why)
      return why;
    let address;
    try {
      address = isIP2(host) ? host : await resolveHost(host);
    } catch {
      return "name does not resolve";
    }
    const refused = addressRefused(address);
    if (refused)
      return refused;
    return await new Promise((resolve) => {
      const socket = connect({ host: address, port, allowHalfOpen });
      live.add(socket);
      let settled = false;
      let timer;
      const settle = (result, destroySocket) => {
        if (settled)
          return;
        settled = true;
        if (timer)
          clearTimeout(timer);
        if (destroySocket) {
          live.delete(socket);
          socket.destroy();
        }
        resolve(result);
      };
      timer = setTimeout(() => settle("connection failed", true), connectTimeoutMs);
      timer.unref?.();
      socket.once("connect", () => settle(socket, false));
      socket.once("error", () => settle("connection failed", true));
      socket.once("close", () => {
        if (!settled)
          settle("connection failed", true);
        else if (socket.destroyed)
          live.delete(socket);
      });
    });
  };
  const server = createServer2({ allowHalfOpen: true }, (client) => {
    if (active >= maxConnections) {
      client.on("error", () => {});
      client.destroy();
      return;
    }
    active++;
    live.add(client);
    let closed = false;
    let refused = false;
    let clientPaused = false;
    let clientEnded = false;
    let upstream = null;
    let head = Buffer.alloc(0);
    let idleTimer = null;
    let graceTimer = null;
    const finish = () => {
      if (closed)
        return;
      closed = true;
      if (idleTimer)
        clearTimeout(idleTimer);
      if (graceTimer)
        clearTimeout(graceTimer);
      idleTimer = null;
      graceTimer = null;
      live.delete(client);
      if (upstream) {
        live.delete(upstream);
        upstream.destroy();
        upstream = null;
      }
      client.destroy();
      active--;
    };
    const touch = () => {
      if (closed)
        return;
      if (idleTimer)
        clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, clientEnded ? halfCloseIdleMs : idleMs);
      idleTimer.unref?.();
    };
    const refuse = (why) => {
      if (closed || refused)
        return;
      refused = true;
      client.end(`HTTP/1.1 403 Forbidden\r
Content-Type: text/plain\r
Connection: close\r
\r
OpenCI runner: ${why}
`);
      client.resume();
      graceTimer = setTimeout(finish, GRACEFUL_END_MS);
      graceTimer.unref?.();
    };
    const account = (n) => {
      totalBytes += n;
      if (totalBytes > maxBytes) {
        finish();
        return false;
      }
      return true;
    };
    const onClientTunnelData = (chunk) => {
      if (closed || refused || client.destroyed || !upstream)
        return;
      touch();
      if (!account(chunk.length))
        return;
      if (!upstream.write(chunk)) {
        clientPaused = true;
        client.pause();
      }
    };
    const onUpstreamData = (chunk) => {
      if (closed || client.destroyed)
        return;
      touch();
      if (!account(chunk.length))
        return;
      if (!client.write(chunk))
        upstream?.pause();
    };
    client.on("error", finish).on("close", finish);
    if (totalBytes >= maxBytes) {
      refuse("byte limit exceeded");
      return;
    }
    touch();
    const onData = (chunk) => {
      if (closed || refused || client.destroyed)
        return;
      touch();
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf(`\r
\r
`);
      if (end < 0) {
        if (head.length > MAX_HEAD_BYTES)
          refuse("request head too large");
        return;
      }
      if (end + 4 > MAX_HEAD_BYTES) {
        refuse("request head too large");
        return;
      }
      client.off("data", onData).off("end", finish);
      client.on("end", () => {
        clientEnded = true;
        touch();
        if (method === "CONNECT")
          upstream?.end();
      });
      clientPaused = true;
      client.pause();
      const lines = head.subarray(0, end).toString("latin1").split(`\r
`);
      const [method = "", target = "", version = "HTTP/1.1"] = (lines[0] ?? "").split(" ");
      const rest = head.subarray(end + 4);
      (async () => {
        let s;
        let initial = null;
        if (method === "CONNECT") {
          const hp = parseHostPort(target, 443);
          if (!hp)
            return refuse("bad CONNECT target");
          const opened = await open(hp.host, hp.port, true);
          if (typeof opened === "string") {
            if (!closed && !refused)
              refuse(opened);
            return;
          }
          s = opened;
        } else {
          let url;
          try {
            url = new URL(target);
          } catch {
            return refuse("only absolute-form proxy requests are accepted");
          }
          if (url.protocol !== "http:")
            return refuse("only http:// URLs without CONNECT");
          const opened = await open(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80), false);
          if (typeof opened === "string") {
            if (!closed && !refused)
              refuse(opened);
            return;
          }
          s = opened;
          const headers = lines.slice(1).filter((l) => !/^(proxy-[a-z-]+|connection|keep-alive):/i.test(l));
          initial = Buffer.concat([
            Buffer.from(`${method} ${url.pathname}${url.search} ${version}\r
${[...headers, "Connection: close"].join(`\r
`)}\r
\r
`, "latin1"),
            rest
          ]);
        }
        if (closed || refused || client.destroyed || s.destroyed) {
          live.delete(s);
          s.destroy();
          return;
        }
        upstream = s;
        s.on("error", finish).on("close", () => {
          if (closed)
            return;
          live.delete(s);
          upstream = null;
          touch();
          client.resume();
          client.end();
        });
        s.on("data", onUpstreamData);
        if (method === "CONNECT")
          s.on("end", () => client.end());
        s.on("drain", () => {
          if (!closed && clientPaused) {
            clientPaused = false;
            client.resume();
          }
        });
        client.on("drain", () => {
          if (!closed)
            upstream?.resume();
        });
        client.on("data", onClientTunnelData);
        let blocked = false;
        if (method === "CONNECT") {
          client.write(`HTTP/1.1 200 Connection established\r
\r
`);
          if (rest.length > 0) {
            touch();
            if (!account(rest.length))
              return;
            blocked = !s.write(rest);
          }
        } else if (initial) {
          touch();
          if (!account(initial.length))
            return;
          blocked = !s.write(initial);
        }
        if (clientEnded && method === "CONNECT")
          s.end();
        if (!blocked && !closed) {
          clientPaused = false;
          client.resume();
        }
      })();
    };
    client.on("data", onData).on("end", finish);
  });
  server.maxConnections = maxConnections;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of [...live])
        socket.destroy();
    })
  };
}

// runner/src/command-job.ts
async function runCommandJob(cfg, job) {
  if (!cfg.rootfs)
    return withNote("error", "", "OPENCI_ROOTFS is not set, so command mode cannot run");
  const proxySocket = cfg.proxy ? join5(job.jobDir, "proxy.sock") : null;
  const prepSignal = job.budget && job.signal ? AbortSignal.any([job.signal, job.budget.signal]) : job.budget?.signal ?? job.signal;
  let relay = null;
  try {
    const rootfs = await prepareRootfs({ jobDir: job.jobDir, rootfs: cfg.rootfs, runtimes: cfg.runtimes, bunBinary: process.execPath, proxySocket, nestedSandbox: cfg.nestedSandbox, source: job.source, limits: cfg.limits, signal: prepSignal });
    if (cfg.proxy && proxySocket)
      relay = cfg.proxy === "direct" ? await startDirectNet(proxySocket) : await startProxyRelay(proxySocket, cfg.proxy);
    let timeoutSec = job.timeoutSec;
    if (job.budget) {
      const spentSec = job.budget.totalSec - job.budget.remainingSec();
      timeoutSec = Math.min(job.timeoutSec, Math.floor(job.budget.totalSec - spentSec));
      if (timeoutSec < 1)
        return budgetSpent(job.budget.totalSec, spentSec, "preparing the sandbox");
    }
    const result = await runInSandbox({ bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits }, { srcDir: job.srcDir, statusFile: join5(job.jobDir, "status.jsonl"), argv: ["/bin/bash", `${SANDBOX_HELPERS}/entry.sh`, job.command], timeoutSec, signal: job.signal, deadline: job.budget?.signal, rootfs, timers: job.timers, machine: machineMemory });
    if (result.outcome === "timeout" && result.childStarted === false && job.budget?.signal.aborted) {
      return budgetSpent(job.budget.totalSec, job.budget.totalSec - job.budget.remainingSec(), "preparing the sandbox");
    }
    return toJobResult(result, timeoutSec, cfg.limits.memoryBytes);
  } catch (e) {
    if (job.budget?.signal.aborted)
      return budgetSpent(job.budget.totalSec, job.budget.totalSec - job.budget.remainingSec(), "preparing the sandbox");
    if (prepSignal?.aborted)
      return withNote("error", "", "worker aborted the job");
    throw e;
  } finally {
    await relay?.stop();
  }
}

// runner/src/job-key.ts
function canonicalValue(value) {
  if (Array.isArray(value))
    return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const object = value;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, canonicalValue(object[key])]));
  }
  return value;
}
function canonicalMatrix(matrix = {}) {
  return JSON.stringify(canonicalValue(matrix));
}
function runJobKey(workflowFile, jobId, matrix = {}) {
  const value = typeof matrix === "string" ? JSON.parse(matrix) : matrix;
  return JSON.stringify([workflowFile, jobId, canonicalValue(value)]);
}

// runner/src/job-input.ts
import { createHash } from "crypto";
class JobInputError extends Error {
}
var MAX_JOB_B64_CHARS = 32768;
var KEYS = new Set(["file", "job", "matrix", "event"]);
var EVENT_KEYS = new Set(["name", "action", "headRef", "baseRef"]);
var isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var hasNul = (text) => text.includes("\x00");
function validateMatrix(value) {
  if (!isObject(value))
    throw new JobInputError("job_b64 matrix must be an object");
  return value;
}
function validateEvent(value) {
  if (!isObject(value))
    throw new JobInputError("job_b64 event must be an object");
  const keys = Object.keys(value);
  if (keys.length !== EVENT_KEYS.size || keys.some((key) => !EVENT_KEYS.has(key))) {
    throw new JobInputError("job_b64 event must have exactly name, action, headRef and baseRef");
  }
  const { name, action, headRef, baseRef } = value;
  if (typeof name !== "string" || !EVENTS.includes(name))
    throw new JobInputError('job_b64 event name must be "pull_request" or "push"');
  for (const [key, text] of Object.entries({ action, headRef, baseRef })) {
    if (typeof text !== "string")
      throw new JobInputError(`job_b64 event ${key} must be a string`);
    if (hasNul(text))
      throw new JobInputError(`job_b64 event ${key} must not contain NUL`);
  }
  return { name, action, headRef, baseRef };
}
function decodeJobB64(b64) {
  if (b64 === undefined || b64 === "")
    return null;
  if (b64.length > MAX_JOB_B64_CHARS)
    throw new JobInputError(`job_b64 must be at most ${MAX_JOB_B64_CHARS} base64 characters`);
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
    throw new JobInputError("job_b64 is not valid base64");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64"));
  } catch {
    throw new JobInputError("job_b64 is not valid UTF-8");
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new JobInputError("job_b64 is not valid JSON");
  }
  if (!isObject(doc))
    throw new JobInputError("job_b64 must be a JSON object");
  const keys = Object.keys(doc);
  if (keys.length !== KEYS.size || keys.some((key) => !KEYS.has(key))) {
    throw new JobInputError("job_b64 must have exactly file, job, matrix and event");
  }
  const { file, job, matrix, event } = doc;
  if (typeof file !== "string" || !WORKFLOW_PATH.test(file) || hasNul(file)) {
    throw new JobInputError("job_b64 file must be a .github/workflows/*.yml or *.yaml path");
  }
  if (typeof job !== "string" || job === "" || hasNul(job))
    throw new JobInputError("job_b64 job must be a non-empty string");
  return { file, job, matrix: validateMatrix(matrix), event: validateEvent(event) };
}
function jobKeyHash(workflowFile, jobId, matrix) {
  return createHash("sha256").update(runJobKey(workflowFile, jobId, matrix), "utf8").digest("hex");
}

// runner/src/scan.ts
import { closeSync as closeSync4, fstatSync as fstatSync2, openSync as openSync4, readFileSync as readFileSync5, readSync as readSync2 } from "fs";
import { basename as basename3, extname, join as join6 } from "path";
var CONTENT_RULES = [
  { rule: "mining:stratum-url", pattern: /stratum2?\+(?:tcp|ssl|tls):\/\//i },
  { rule: "mining:miner-software", pattern: /\b(?:xmrig|cpuminer(?:-multi|-opt)?|cgminer|bfgminer|ethminer|nbminer|phoenixminer|lolminer|minerd|cryptonight|coinhive|coin-hive|cryptoloot|jsecoin)\b/i },
  { rule: "mining:donate-level", pattern: /--donate-level|donate-level/i },
  { rule: "mining:pool-domain", pattern: /\b(?:minexmr|supportxmr|nanopool|f2pool|2miners|hashvault|moneroocean|ethermine|unmineable)\.(?:com|org|net|to|io)\b/i },
  { rule: "mining:monero-address", pattern: /\b4[0-9AB][1-9A-HJ-NP-Za-km-z]{93}\b/ },
  { rule: "proxy:bandwidth-resale", pattern: /\b(?:honeygain|repocket|peer2profit|packetstream|earnapp|traffmonetizer|proxyrack|iproyal)\b/i },
  { rule: "proxy:tunnel-or-proxy-server", pattern: /\b(?:3proxy|shadowsocks|v2ray|xray-core|trojan-go|hysteria2?|frpc|frps|ngrok|rathole|proxychains)\b/i },
  { rule: "proxy:open-proxy-tooling", pattern: /\bopen[\s_-]*proxy[\s_-]*(?:list|scanner|checker)\b|\bproxy[\s_-]*(?:scraper|checker)\b/i },
  { rule: "spam:bulk-sender", pattern: /\b(?:mass|bulk)[\s_-]*(?:e-?mail|mail|sms)[\s_-]*(?:sender|mailer|blaster|spammer)\b/i },
  { rule: "spam:bomber-or-harvester", pattern: /\b(?:e-?mail|sms|mail)[\s_-]*(?:spammer|bomber|bomb|flooder|harvester)\b/i },
  { rule: "spam:spam-tool", pattern: /\bspam[\s_-]*(?:bot|tool|sender|kit)\b|\b(?:fake|bot)[\s_-]*(?:followers|likes|subscribers|views)\b/i }
];
var MINER_FILE_NAME = /(?:^|[_.-])(?:xmrig|minerd|cpuminer)/i;
var DOC_EXTENSIONS = new Set([".md", ".markdown", ".rst", ".txt", ".adoc"]);
var ELF_MAGIC = "\x7FELF";
var BINARY_SNIFF_BYTES = 8000;
var MAX_FINDINGS = 10;
var SCAN_WINDOW_BYTES = 4 << 20;
var SCAN_CARRY_BYTES = 1 << 20;
var SCAN_ACCEPT_BYTES = SCAN_WINDOW_BYTES - 2 * SCAN_CARRY_BYTES;
var SCAN_GC_BYTES = 16 << 20;
var CARRIED_CHARS = 256;
var PENDING_SPAN = 8 << 10;
var WIDE_GAP_SOURCE = "[\\s_-]*";
var SEPARATOR = /[\s_-]/;
var WORD_CHAR = /[A-Za-z0-9_]/;
var LONG_SEPARATOR_RUN = /[\s_-]{3,}/g;
var COMPILED_RULES = CONTENT_RULES.map(({ rule, pattern }) => ({
  rule,
  plain: pattern,
  regex: new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
  wide: pattern.source.includes(WIDE_GAP_SOURCE)
}));
var FIRST_WIDE_RULE = (() => {
  const index = COMPILED_RULES.findIndex((compiled) => compiled.wide);
  return index < 0 ? COMPILED_RULES.length : index;
})();
var WIDE_GAP_RULES = new Set([
  "proxy:open-proxy-tooling",
  "spam:bulk-sender",
  "spam:bomber-or-harvester",
  "spam:spam-tool"
]);
var WIDE_GAP_SHAPE = /^(?:\\b|\[\\s_-\]\*|[A-Za-z0-9?()|:\-])+$/;
var UNBOUNDED_QUANTIFIER = /(?<!\\)(?:\*|\+|\{\d+,\})/;
var WINDOW_EXACT = CONTENT_RULES.every(({ rule, pattern }) => {
  const source = pattern.source;
  const wide = source.includes(WIDE_GAP_SOURCE);
  if (wide && (!WIDE_GAP_RULES.has(rule) || !WIDE_GAP_SHAPE.test(source)))
    return false;
  return !UNBOUNDED_QUANTIFIER.test(source.replaceAll(WIDE_GAP_SOURCE, ""));
});
function compressRuns(text) {
  return text.replace(LONG_SEPARATOR_RUN, (run) => `${run[0]}${run[run.length - 1]}`);
}
function trimPending(compressed) {
  if (compressed.length <= CARRIED_CHARS + 1)
    return compressed;
  let cut = compressed.length - CARRIED_CHARS;
  while (cut < compressed.length && SEPARATOR.test(compressed[cut] ?? ""))
    cut += 1;
  if (cut >= compressed.length)
    return compressed;
  const before = compressed[cut - 1] ?? "";
  return `${WORD_CHAR.test(before) ? "z" : "\x00"}${compressed.slice(cut)}`;
}
function buildPending(prev, text, end) {
  let acc = "";
  let pos = end;
  while (pos > 0) {
    const start = Math.max(0, pos - PENDING_SPAN);
    acc = compressRuns(`${text.slice(start, pos)}${acc}`);
    if (acc.length > CARRIED_CHARS + 1)
      return trimPending(acc);
    pos = start;
  }
  return trimPending(prev === "" ? acc : compressRuns(`${prev}${acc}`));
}
function matchesInRange(regex, text, from, acceptEnd, endsBefore) {
  regex.lastIndex = from;
  for (;; ) {
    const match = regex.exec(text);
    if (match === null || match.index >= acceptEnd)
      return false;
    if (match[0].length === 0 || match.index + match[0].length >= endsBefore) {
      regex.lastIndex = match.index + 1;
      continue;
    }
    return true;
  }
}
function matchWholeFile(root, file) {
  const text = readFileSync5(join6(root, file.path), "latin1");
  if (text.length === 0)
    return null;
  const elfBinary = text.startsWith(ELF_MAGIC);
  if (!elfBinary && (DOC_EXTENSIONS.has(extname(file.path).toLowerCase()) || text.slice(0, BINARY_SNIFF_BYTES).includes("\x00")))
    return null;
  return COMPILED_RULES.find((compiled) => compiled.plain.test(text)) ?? null;
}
function matchContent(root, file) {
  if (!WINDOW_EXACT)
    return matchWholeFile(root, file);
  const fd = openSync4(join6(root, file.path), "r");
  try {
    const size = fstatSync2(fd).size;
    if (size === 0)
      return null;
    const buffer = Buffer.allocUnsafe(Math.min(SCAN_WINDOW_BYTES, size));
    const docExtension = DOC_EXTENSIONS.has(extname(file.path).toLowerCase());
    let best = COMPILED_RULES.length;
    let scannedSinceGc = 0;
    let pending = "";
    const collect = () => {
      scannedSinceGc = 0;
      Bun.gc(true);
    };
    for (let acceptStart = 0;acceptStart < size; acceptStart += SCAN_ACCEPT_BYTES) {
      const readFrom = Math.max(0, acceptStart - SCAN_CARRY_BYTES);
      let filled = 0;
      while (filled < buffer.length) {
        const read = readSync2(fd, buffer, filled, buffer.length - filled, readFrom + filled);
        if (read <= 0)
          break;
        filled += read;
      }
      const text = buffer.toString("latin1", 0, filled);
      const readEnd = readFrom + filled;
      if (acceptStart === 0) {
        const elfBinary = text.startsWith(ELF_MAGIC);
        if (!elfBinary && (docExtension || text.slice(0, BINARY_SNIFF_BYTES).includes("\x00")))
          return null;
      }
      const from = acceptStart - readFrom;
      const lastWindow = readEnd >= size;
      const acceptEnd = lastWindow ? filled : filled - SCAN_CARRY_BYTES;
      const endsBefore = lastWindow ? Number.POSITIVE_INFINITY : text.length;
      const carried = best > FIRST_WIDE_RULE && pending !== "" ? `${pending}${text}` : "";
      if (acceptEnd > from || carried !== "") {
        for (let index = 0;index < best; index += 1) {
          const compiled = COMPILED_RULES[index];
          if (!compiled)
            continue;
          if (compiled.wide && carried !== "") {
            const carriedEndsBefore = lastWindow ? Number.POSITIVE_INFINITY : carried.length;
            if (matchesInRange(compiled.regex, carried, 0, carried.length, carriedEndsBefore))
              best = index;
          } else if (acceptEnd > from && matchesInRange(compiled.regex, text, from, acceptEnd, endsBefore)) {
            best = index;
          }
        }
      }
      if (best === 0 || lastWindow)
        break;
      scannedSinceGc += filled;
      if (scannedSinceGc >= SCAN_GC_BYTES)
        collect();
      if (best > FIRST_WIDE_RULE) {
        const nextReadFrom = acceptStart + SCAN_ACCEPT_BYTES - SCAN_CARRY_BYTES;
        pending = buildPending(pending, text, Math.min(nextReadFrom - readFrom, filled));
      }
    }
    if (scannedSinceGc > 0 && size > SCAN_WINDOW_BYTES)
      collect();
    return COMPILED_RULES[best] ?? null;
  } finally {
    closeSync4(fd);
  }
}
function scanTree(root, files) {
  const findings = [];
  const atCap = () => findings.length >= MAX_FINDINGS;
  for (const file of files) {
    if (atCap())
      break;
    if (MINER_FILE_NAME.test(basename3(file.path)))
      findings.push({ rule: "mining:miner-file-name", path: file.path });
    if (atCap())
      break;
    const hit = matchContent(root, file);
    if (hit)
      findings.push({ rule: hit.rule, path: file.path });
  }
  return findings;
}

// runner/src/test-evidence.ts
function hasTestCommand(commands) {
  return (stepCommands(commands) ?? shellCommands(commands)).some(isTestCommand);
}
var MAX_FILES = 80;
var MAX_FILE_BYTES = 64 * 1024;
var PYTHON_TOOL = /^(?:pytest|nose|hypothesis)(?:\.|$)/;
var PYTHON_BLANK = /(?:\s|;|#[^\n]*)*/y;
var PYTHON_TEXT = /[rRuU]?(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')/y;
var PYTHON_IMPORT = /import[ \t]+([\w., \t]+)|from[ \t]+([\w.]+)[ \t]+import\b(?:[ \t]*\([^)]*\)|[^\n;#]*)/y;
var NODE_TOOL = /^(?:vitest|jest|@jest\/globals|mocha|chai|ava|tape|tap|uvu|jasmine|@playwright\/test|bun:test)(?:\/|$)/;
var NODE_BLANK = /(?:\s|;|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#![^\n]*|"use strict"|'use strict')*/y;
var NODE_IMPORT = /import\b([^'"\x60;()]*)(['"])([^'"\n]+)\2|(?:const|let|var)\s([\w$\s{},:]+)=\s*require\(\s*(['"])([^'"\n]+)\5\s*\)(?:\.\w+)*/y;
var NODE_GLOBAL = /(describe|it|test|jest)(?:\.\w+)*\(/y;
var take = (pattern, text, at) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};
function pythonTool(text) {
  for (let at = 0;; ) {
    at += take(PYTHON_BLANK, text, at)?.[0].length ?? 0;
    const found = take(PYTHON_IMPORT, text, at) ?? take(PYTHON_TEXT, text, at);
    if (found === null)
      return null;
    const tool = (found[1] ?? found[2] ?? "").split(",").map((name) => name.trim().split(/\s/)[0]).find((name) => PYTHON_TOOL.test(name));
    if (tool !== undefined)
      return tool.split(".")[0];
    at += found[0].length;
  }
}
function nodeTool(text) {
  let bound = "";
  for (let at = 0;; ) {
    at += take(NODE_BLANK, text, at)?.[0].length ?? 0;
    const found = take(NODE_IMPORT, text, at);
    if (found === null) {
      const name = take(NODE_GLOBAL, text, at)?.[1];
      return name !== undefined && !bound.split(/[^\w$]+/).includes(name) ? name : null;
    }
    const names = found[1] ?? found[4];
    const module = found[3] ?? found[6];
    if (NODE_TOOL.test(module) && !/^\s*type\b/.test(names))
      return module.split("/").slice(0, module.startsWith("@") ? 2 : 1).join("/");
    bound += names.trim() === "" ? " describe it test jest " : ` ${names} `;
    at += found[0].length;
  }
}
function templateCanTest(plan, files, read) {
  if (plan.ecosystem === "go")
    return true;
  const paths = files.map(({ path }) => path).sort();
  const template = plan.ecosystem === "python" ? pythonFiles(paths, read) : nodeFiles(paths, read);
  return !paths.filter(template.runs).slice(0, MAX_FILES).some(template.fails);
}
function pythonFiles(paths, read) {
  const all = new Set(paths);
  const starts = pythonTestDirs(paths.map((path) => ({ path })));
  const inRepository = (tool) => ["", "src/", "tests/"].some((dir) => all.has(`${dir}${tool}.py`) || paths.some((path) => path.startsWith(`${dir}${tool}/`)));
  return {
    runs: (path) => {
      const parts = path.split("/");
      return starts.includes(parts[0]) && /^test\w*\.py$/.test(parts.at(-1)) && parts.slice(1, -1).every((_, i) => all.has([...parts.slice(0, i + 2), "__init__.py"].join("/")));
    },
    fails: (path) => {
      const tool = pythonTool(read(path, MAX_FILE_BYTES) ?? "");
      return tool !== null && !inRepository(tool);
    }
  };
}
function nodeFiles(paths, read) {
  const all = new Set(paths);
  const installed = new Set(paths.filter((path) => path.includes("node_modules/")).map((path) => path.slice(0, path.indexOf("node_modules/"))));
  const inRepository = (path, tool) => {
    const parts = path.split("/");
    return parts.some((_, i) => {
      const dir = parts.slice(0, i).map((part) => `${part}/`).join("");
      if (installed.has(dir))
        return true;
      const manifest = all.has(`${dir}package.json`) ? read(`${dir}package.json`, MAX_FILE_BYTES) : null;
      return [...(manifest ?? "").matchAll(/"name"\s*:\s*"([^"]+)"/g)].some(([, name]) => name === tool);
    });
  };
  return {
    runs: (path) => !/(?:^|\/)(?:\.|node_modules\/)/.test(path) && /(?:^|\/)(?:test\/.+|[^/]+[._-]test|test-[^/]+|test)\.[cm]?[jt]s$/.test(path),
    fails: (path) => {
      const tool = nodeTool(read(path, MAX_FILE_BYTES) ?? "");
      return tool !== null && !inRepository(path, tool);
    }
  };
}

// runner/src/workflow-jobs.ts
function expressionLookup(matrix, ctx) {
  return (path) => {
    if (path[0] === "matrix")
      return matrixValue(matrix, path.slice(1));
    if (path[0] === "github")
      return githubValue(ctx, path.slice(1));
    return UNKNOWN;
  };
}
function matrixValueTexts(value) {
  if (value === null)
    return [];
  const text = asText(value);
  if (text !== null)
    return text === "" ? [] : [text];
  if (Array.isArray(value))
    return value.flatMap(matrixValueTexts);
  return Object.values(value).flatMap(matrixValueTexts);
}
function readsMatrixContext(raw) {
  return templateSources(raw).some((source) => /\bmatrix\b/.test(withoutQuotedLiterals(source)));
}
function jobEntryName(record, matrix, shown, ctx) {
  const built = (name) => name.length > 100 ? `${name.slice(0, 97)}...` : name;
  const values = Object.values(shown).flatMap(matrixValueTexts);
  const suffix = values.length > 0 ? ` (${values.join(", ")})` : "";
  const raw = asText(record.job.name);
  if (raw !== null && raw.trim() !== "") {
    const name = interpolate(raw, expressionLookup(matrix, ctx)).trim();
    const base = name !== "" ? name : record.id;
    return readsMatrixContext(raw) ? base : built(`${base}${suffix}`);
  }
  return built(`${record.id}${suffix}`);
}

// runner/src/batch-job.ts
var BATCH_USAGE = "usage: bun src/batch.ts owner/repo SHA timeoutSec";
function parseBatchArgs(argv, maxTimeoutSec) {
  const [repo, sha, timeout, ...extra] = argv;
  if (repo === undefined || sha === undefined || timeout === undefined || extra.length > 0)
    throw new SourceError(BATCH_USAGE);
  const timeoutSec = /^[0-9]{1,6}$/.test(timeout) ? Number(timeout) : 0;
  if (timeoutSec < 1 || timeoutSec > maxTimeoutSec)
    throw new SourceError(`timeoutSec must be an integer in 1..${maxTimeoutSec}`);
  return { ref: parseRepoRef(repo, sha), timeoutSec };
}
function testTimeoutSec(requestedSec, jobBudgetSec, elapsedSec) {
  return jobBudgetSec > 0 ? Math.min(requestedSec, Math.floor(jobBudgetSec - elapsedSec)) : requestedSec;
}
var NO_LAYOUT = "no-tests: nothing to run. Add .openci.yml with `command: <shell command>` at the repository root (auto-detection needs go.mod, package.json/Python tests, a Makefile test target, or a repo workflow)";
var ONLY_SENDING = "no-tests: nothing was run: these workflows only deploy, publish or release, which OpenCI never does. To run tests, add .openci.yml with `command: <shell command>` at the repository root";
var GO_REFUSAL_HINT = /module lookup disabled by GOPROXY=off|missing go\.sum entry|requires go >= /;
var GO_PROBE_OFFLINE = /^ERR:"(?:[A-Za-z0-9][A-Za-z0-9._~!/-]*@v[0-9][^\s:"]*: )?(?:module lookup disabled by GOPROXY=off|missing go\.sum entry (?:for (?:module|go\.mod file)|needed to verify package)\b)/m;
var GO_PROBE_FILTER = `{{if .Error}}ERR:{{printf "%q" .Error.Err}}
{{end}}`;
var NEEDS_DOWNLOADS = "no supported test layout: dependencies must be downloaded, which the offline template does not do yet";
var GO_TOOLCHAIN_TOO_NEW = /^go: go\.(?:mod|work) requires go >= \S+ \(running go [^;]+; GOTOOLCHAIN=local\)$/m;
var NEEDS_NEWER_GO = "no supported test layout: go.mod or go.work requires a newer Go than the offline template's pinned toolchain";
async function goProbeRefusal(sandbox, plan, job, startedAt) {
  if (job.signal?.aborted || job.budget?.signal.aborted)
    return null;
  const remaining = Math.min(job.timeoutSec - (performance.now() - startedAt) / 1000, job.budget ? job.budget.remainingSec() : Infinity, 30);
  const timeoutSec = Math.floor(remaining);
  if (timeoutSec < 1)
    return null;
  const probe = await runInSandbox(sandbox, {
    srcDir: job.srcDir,
    statusFile: `${job.statusFile}.probe`,
    argv: [plan.argv[0], "list", "-e", "-deps", "-test", "-f", GO_PROBE_FILTER, "./..."],
    timeoutSec,
    signal: job.signal,
    deadline: job.budget?.signal,
    machine: machineMemory
  });
  if (probe.outcome !== "exited")
    return null;
  if (GO_TOOLCHAIN_TOO_NEW.test(probe.log))
    return "newer-go";
  if (GO_PROBE_OFFLINE.test(probe.log))
    return "downloads";
  return null;
}
var NEEDS_BIGGER = "no supported test layout: needs a bigger runner (the build ran out of memory on this one)";
var GB = 1024 ** 3;
var RUST_COMMAND = /\b(?:cargo|rustup)\b/;
var RUST_PROGRAM = /^(?:.*\/bin\/)?(?:cargo|rustup)$/;
var RUSTUP_INSTALLER = /^https:\/\/sh\.rustup\.rs\b/;
var STARTS_ANOTHER = /^(?:sudo|env|exec|time|timeout|nice|nohup|xargs|xvfb-run|nix|mise|docker)$/;
var callsRust = ([program, ...args]) => RUST_PROGRAM.test(program) || STARTS_ANOTHER.test(program) && args.some((word) => RUST_PROGRAM.test(word)) || /^(?:curl|wget)$/.test(program) && args.some((word) => RUSTUP_INSTALLER.test(word)) || /^(?:ba)?sh$/.test(program) && args.some((word, i) => /^-\w*c$/.test(args[i - 1] ?? "") && shellCommands(word).some(callsRust));
var runsRust = (command) => stepCommands(command)?.some(callsRust) ?? RUST_COMMAND.test(command);
function requiredDiskBytes(command, files, sourceBytes) {
  const rust = runsRust(command) || files.some(({ path }) => path === "Cargo.toml");
  return 2 * GB + 2 * sourceBytes + (rust ? 8 * GB : 0);
}
var NOT_ENOUGH_DISK = "not enough free disk on this OpenCI runner";
var DISK_FILLED = `${NOT_ENOUGH_DISK} (it filled up during the run)`;
var tooLittleDisk = (needed, free) => `${NOT_ENOUGH_DISK} (the job needs about ${Math.ceil(needed / GB)} GB, this one has ${(free / GB).toFixed(1)} GB)`;
var NO_NESTED_SANDBOX = "no supported test layout: this runner cannot start a sandbox for the job (user namespaces are blocked on the host)";
function outOfMemory(result) {
  if (result.status === "passed")
    return result;
  if (result.limit === "memory")
    return { ...withNote("error", result.log, NEEDS_BIGGER), limit: "memory" };
  if (result.limit === "disk")
    return withNote("error", result.log, DISK_FILLED);
  if (result.limit === "nested-userns")
    return withNote("error", result.log, NO_NESTED_SANDBOX);
  return result;
}
function removeJobDir(dir) {
  try {
    rmSync2(dir, { recursive: true, force: true });
  } catch {
    const reopen = (path) => {
      chmodSync2(path, 448);
      for (const entry of readdirSync4(path, { withFileTypes: true }))
        if (entry.isDirectory())
          reopen(join7(path, entry.name));
    };
    reopen(dir);
    rmSync2(dir, { recursive: true, force: true });
  }
}
async function runProject(cfg, plan, root, job) {
  const { budget, ...sandboxJob } = job;
  const sandbox = { bwrapPath: cfg.bwrapPath, prlimitPath: cfg.prlimitPath, workDir: cfg.workDir, limits: cfg.limits, toolchain: toolchainFor(plan.ecosystem, root, cfg.limits) };
  const started = performance.now();
  const sandboxResult = await runInSandbox(sandbox, { ...sandboxJob, argv: plan.argv, deadline: budget?.signal, machine: machineMemory });
  if (sandboxResult.outcome === "timeout" && sandboxResult.childStarted === false && budget?.signal.aborted) {
    return budgetSpent(budget.totalSec, budget.totalSec - budget.remainingSec(), "setting up and running the tests");
  }
  const result = toJobResult(sandboxResult, job.timeoutSec, cfg.limits.memoryBytes);
  const passed = passedTests(plan.ecosystem, result.log);
  if (result.status === "passed" && passed !== null && passed < 1)
    return withNote("failed", result.log, "no passing tests were executed");
  if (sandboxResult.outcome === "exited" && result.status === "failed" && plan.ecosystem === "go" && GO_REFUSAL_HINT.test(result.log)) {
    const refusal = await goProbeRefusal(sandbox, plan, job, started);
    if (refusal === "downloads")
      return withNote("error", result.log, NEEDS_DOWNLOADS);
    if (refusal === "newer-go")
      return withNote("error", result.log, NEEDS_NEWER_GO);
  }
  return result;
}
var clipText = (value, max) => Array.from(value.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, max).join("");
var shown = (value) => JSON.stringify(clipText(value, 80));
function deriveGivenJob(srcDir, files, input, ctx) {
  if (!files.some(({ path }) => path === input.file)) {
    return { ok: false, message: `job_b64: workflow file ${shown(input.file)} is not in the commit` };
  }
  const file = shown(input.file);
  const jobId = shown(input.job);
  const noScript = (detail = "") => ({ ok: false, message: `job_b64: no script could be derived for job ${jobId} in ${file}${detail}` });
  const text = readTreeText(srcDir, input.file, MAX_WORKFLOW_BYTES);
  if (text === null)
    return noScript(": workflow file is too large");
  let workflow;
  try {
    workflow = asObj(parseYaml(text));
  } catch {
    return noScript(": workflow file could not be read");
  }
  if (!workflow)
    return noScript(": workflow file is not a mapping");
  const jobs = asObj(workflow.jobs);
  if (!jobs || !Object.hasOwn(jobs, input.job)) {
    return { ok: false, message: `job_b64: job ${jobId} is not in ${file}` };
  }
  const job = asObj(jobs[input.job]);
  if (!job)
    return noScript(": job is not a mapping");
  const plan = matrixPlan(job, matrixBudget());
  if (plan.kind === "too-large") {
    return { ok: false, message: `job_b64: matrix for job ${jobId} in ${file} is too large to expand` };
  }
  if (plan.kind === "invalid")
    return noScript(`: ${plan.reason}`);
  const wanted = canonicalMatrix(input.matrix);
  const index = plan.combos.findIndex((combo) => canonicalMatrix(combo) === wanted);
  if (index < 0) {
    return { ok: false, message: `job_b64: matrix ${clipText(wanted, 120)} is not a combination of job ${jobId} in ${file}` };
  }
  const matrix = plan.combos[index];
  const shownValues = plan.shown[index] ?? matrix;
  const analysis = analyzeJob({ file: input.file, id: input.job, job, workflow, matrix }, { ...ctx, actions: workflowActions(srcDir, files), readFile: (path, maxBytes) => readTreeText(srcDir, path, maxBytes), pathExists: (path) => hasTreePath(srcDir, path) });
  if (analysis.delivery)
    return { ok: false, message: ONLY_SENDING };
  if (!analysis.derived)
    return noScript();
  let name;
  try {
    name = jobEntryName({ id: input.job, job }, matrix, shownValues, ctx);
  } catch {
    name = input.job;
  }
  return { ok: true, run: { derived: analysis.derived, matrix, name } };
}
function jobScope(run) {
  return {
    ran: clipScopeName(run.name) || clipScopeName(run.derived.job) || "job",
    jobs: 1,
    total: 1,
    more: false,
    notRun: [],
    jobKey: jobKeyHash(run.derived.file, run.derived.job, run.matrix)
  };
}
async function runBatchJob(cfg, req, signal) {
  let jobDir;
  let scanNote = "";
  let chosen = null;
  let gaps = null;
  let runtimeRequests = [];
  let runtimeReport = [];
  const noted = (r) => ({
    ...r,
    log: scanNote + r.log,
    ...chosen && r.status !== "error" ? { scope: { ...chosen, tests: countTests(r.log), ...gaps ? gapReport(r.status, r.log, gaps) : {}, ...runtimeReport.length > 0 ? { runtimes: runtimeReport } : {} } } : {}
  });
  const started = performance.now();
  const elapsedSec = () => (performance.now() - started) / 1000;
  const budget = cfg.jobBudgetSec > 0 ? { signal: AbortSignal.timeout(cfg.jobBudgetSec * 1000), remainingSec: () => cfg.jobBudgetSec - elapsedSec(), totalSec: cfg.jobBudgetSec } : undefined;
  try {
    const dir = jobDir = mkdtempSync2(join7(cfg.workDir, "job-"));
    const srcDir = join7(dir, "src");
    const fetchSignal = signal && budget?.signal ? AbortSignal.any([signal, budget.signal]) : signal ?? budget?.signal;
    const source = { sha: req.ref.sha, repository: `${req.ref.owner}/${req.ref.name}` };
    let script = null;
    const choose = (files, job, own) => {
      const sources = workflowSources(srcDir, files);
      const unread = files.filter(({ path }) => WORKFLOW_PATH.test(path)).length > sources.length;
      chosen = runScope(sources, job, source.repository, own, unread);
    };
    const isSparse = () => {
      const early = listTree(srcDir);
      const unread = [];
      const ctx = { ...source, versionFileUnread: (path) => unread.push(path) };
      if (req.job) {
        if (hasOtherLocalAction(srcDir, early))
          return false;
        const result = deriveGivenJob(srcDir, early, req.job, { ...ctx, event: req.job.event, sparse: true });
        if (!result.ok || !result.run.derived.steps.some(({ detail }) => detail === SPARSE_DETAIL))
          return false;
        if (needsFullArchive(early, unread))
          return false;
        script = result.run.derived.script;
        gaps = result.run.derived.gaps;
        runtimeRequests = result.run.derived.runtimes;
        chosen = jobScope(result.run);
        return true;
      }
      const derived = !req.command && !early.some(({ path }) => path === OPENCI_YML) ? deriveSparseWorkflow(srcDir, early, ctx) : null;
      if (derived && needsFullArchive(early, unread))
        return false;
      if (derived) {
        script = derived.script;
        gaps = derived.gaps;
        runtimeRequests = derived.runtimes;
        choose(early, { file: derived.file, id: derived.job, combo: derived.combo }, "");
      }
      return script !== null;
    };
    try {
      await fetchArchive(cfg, req.ref, srcDir, fetchSignal, cfg.proxy === null ? undefined : isSparse);
    } catch (e) {
      if (budget?.signal.aborted && !signal?.aborted)
        return noted(budgetSpent(cfg.jobBudgetSec, elapsedSec(), "downloading and unpacking"));
      throw e;
    }
    if (script !== null) {
      rmSync2(srcDir, { recursive: true, force: true });
      mkdirSync4(srcDir, { mode: 448 });
    }
    const files = listTree(srcDir);
    const findings = scanTree(srcDir, files);
    scanNote = findings.length > 0 ? `[openci-runner] policy scan findings (recorded, not blocking): ${findings.map((f) => `${f.rule} in ${f.path}`).join("; ")}
` : "";
    if (req.job && script === null) {
      const given = deriveGivenJob(srcDir, files, req.job, { ...source, event: req.job.event });
      if (!given.ok)
        throw new Error(given.message);
      script = given.run.derived.script;
      gaps = given.run.derived.gaps;
      runtimeRequests = given.run.derived.runtimes;
      chosen = jobScope(given.run);
    }
    const explicit = script ?? chooseCommand(srcDir, files, req.command);
    const detected = explicit === null ? detectProject(files) : null;
    const goOnline = detected?.ecosystem === "go" && cfg.proxy !== null && files.some(({ path }) => path === "go.sum") && !files.some(({ path }) => path === "vendor/modules.txt");
    const plan = goOnline ? null : detected;
    const derive = (fits = () => true) => {
      const derived = deriveCommand(srcDir, files, source);
      if (derived === null || !fits(derived))
        return null;
      choose(files, derived.job, "OpenCI's own test command");
      gaps = derived.gaps;
      runtimeRequests = derived.runtimes ?? [];
      return derived.script;
    };
    if (explicit === null)
      choose(files, null, "OpenCI's own test command");
    const beforeTemplate = (plan) => cfg.proxy === null ? null : derive(({ script, job }) => job !== null && (hasTestCommand(script) || !templateCanTest(plan, files, (path, maxBytes) => readTreeText(srcDir, path, maxBytes))));
    const command = explicit ?? (plan && !plan.preferDerived ? beforeTemplate(plan) : derive() ?? (goOnline ? "go test ./..." : null));
    const inCommandMode = async (command, timeoutSec) => {
      const free = freeDiskBytes(cfg.workDir);
      const needed = requiredDiskBytes(command, files, files.reduce((sum, { path }) => sum + statSync3(join7(srcDir, path)).size, 0));
      if (free < needed)
        return withNote("error", "", tooLittleDisk(needed, free));
      const result = await runCommandJob(cfg, { jobDir: dir, srcDir, command, source, timeoutSec, signal, budget });
      if (runtimeRequests.length > 0) {
        const report = readTreeFileNoFollow(join7(dir, "root"), [...RUNNER_TEMP.split("/").filter(Boolean), "openci-runtimes"].join("/"), MAX_RUNTIME_REPORT_BYTES);
        runtimeReport = runtimeNotes(report ?? "", runtimeRequests);
      }
      return result;
    };
    let run;
    if (command !== null) {
      run = (timeoutSec) => inCommandMode(command, timeoutSec);
    } else {
      if (!plan)
        return noted(withNote("error", "", hasDeployment(workflowSources(srcDir, files), { ...source, actions: workflowActions(srcDir, files) }) ? ONLY_SENDING : NO_LAYOUT));
      const root = cfg.runtimes[plan.ecosystem];
      if (!root)
        return noted(withNote("error", "", `${RUNTIME_SPECS[plan.ecosystem].variable} is not set, so ${plan.ecosystem} projects cannot run`));
      run = (timeoutSec) => runProject(cfg, plan, root, { statusFile: join7(dir, "status.jsonl"), srcDir, timeoutSec, signal, budget });
    }
    const elapsed = elapsedSec();
    const timeoutSec = testTimeoutSec(req.timeoutSec, cfg.jobBudgetSec, elapsed);
    if (timeoutSec < 1)
      return noted(budgetSpent(cfg.jobBudgetSec, elapsed, "downloading and unpacking"));
    const result = await run(timeoutSec);
    if (command === null && cfg.proxy && result.status === "error" && result.log.endsWith(`${NEEDS_DOWNLOADS}
`)) {
      const fallback = derive() ?? "go test ./...";
      const left = testTimeoutSec(req.timeoutSec, cfg.jobBudgetSec, elapsedSec());
      if (left >= 1)
        return noted(outOfMemory(await inCommandMode(fallback, left)));
    }
    return noted(outOfMemory(result));
  } catch (e) {
    return noted(withNote("error", "", e.message));
  } finally {
    if (jobDir)
      removeJobDir(jobDir);
  }
}

// runner/src/config.ts
import { accessSync, constants as constants2, existsSync as existsSync4, mkdirSync as mkdirSync5, readFileSync as readFileSync6, realpathSync as realpathSync4, statSync as statSync4 } from "fs";
import { isAbsolute, join as join8 } from "path";
import { tmpdir } from "os";
class ConfigError extends Error {
}
var MB = 1024 * 1024;
function intEnv(env, key, def, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === "")
    return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${key} must be an integer in ${min}..${max}`);
  return n;
}
function parseBase(raw, key) {
  if (raw.includes("?") || raw.includes("#"))
    throw new ConfigError(`${key} must not contain credentials, query or fragment`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${key} is not a valid URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new ConfigError(`${key} must be https (http only for loopback)`);
  if (url.username || url.password || url.search || url.hash)
    throw new ConfigError(`${key} must not contain credentials, query or fragment`);
  return url.href.replace(/\/+$/, "");
}
function requireExecutable(path, key) {
  const invalid = () => new ConfigError(`${key} must be an absolute path to an executable regular file`);
  if (!isAbsolute(path))
    throw invalid();
  let st;
  try {
    st = statSync4(path);
  } catch {
    throw invalid();
  }
  if (!st.isFile())
    throw invalid();
  try {
    accessSync(path, constants2.X_OK);
  } catch {
    throw invalid();
  }
  return path;
}
function prepareWorkDir(path) {
  try {
    mkdirSync5(path, { recursive: true, mode: 448 });
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be created: ${e.message}`);
  }
  let st;
  try {
    st = statSync4(path);
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be inspected: ${e.message}`);
  }
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 63) !== 0) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} must be a directory owned by this user with mode 0700`);
  }
  try {
    return realpathSync4(path);
  } catch (e) {
    throw new ConfigError(`OPENCI_WORK_DIR ${path} cannot be resolved: ${e.message}`);
  }
}
function runtimeRoot(raw, key, executable) {
  if (!isAbsolute(raw) || !existsSync4(join8(raw, "bin", executable))) {
    throw new ConfigError(`${key} must be an absolute runtime root containing bin/${executable}`);
  }
  return realpathSync4(raw);
}
function rootfsDir(raw) {
  if (!isAbsolute(raw) || !existsSync4(join8(raw, "bin", "bash")))
    throw new ConfigError("OPENCI_ROOTFS must be an absolute path to an extracted Debian root containing bin/bash");
  return realpathSync4(raw);
}
function proxyTarget(env) {
  const url = env.OPENCI_PROXY_URL;
  const token = env.OPENCI_PROXY_TOKEN;
  if (!url || !token)
    return null;
  const match = /^tls:\/\/([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/.exec(url);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535)
    throw new ConfigError("OPENCI_PROXY_URL must look like tls://host:port");
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(token))
    throw new ConfigError("OPENCI_PROXY_TOKEN has an invalid format");
  return { host: match[1], port, token };
}
function loadSandboxEnv(env) {
  const uid = process.getuid?.() ?? 0;
  const memoryMb = intEnv(env, "OPENCI_MEM_MB", 2048, 256, 65536);
  return {
    bwrapPath: requireExecutable(env.OPENCI_BWRAP || "/usr/bin/bwrap", "OPENCI_BWRAP"),
    prlimitPath: requireExecutable(env.OPENCI_PRLIMIT || "/usr/bin/prlimit", "OPENCI_PRLIMIT"),
    workDir: prepareWorkDir(env.OPENCI_WORK_DIR || join8(tmpdir(), `openci-runner-${uid}`)),
    archiveBase: parseBase(env.OPENCI_ARCHIVE_BASE || "https://codeload.github.com", "OPENCI_ARCHIVE_BASE"),
    limits: {
      maxArchiveBytes: intEnv(env, "OPENCI_MAX_ARCHIVE_MB", 20, 1, 1024) * MB,
      maxUnpackedBytes: intEnv(env, "OPENCI_MAX_UNPACKED_MB", 100, 1, 4096) * MB,
      maxFileBytes: intEnv(env, "OPENCI_MAX_FILE_MB", 20, 1, 1024) * MB,
      maxEntries: intEnv(env, "OPENCI_MAX_ENTRIES", 5000, 1, 1e5),
      maxTimeoutSec: intEnv(env, "OPENCI_MAX_TIMEOUT_SEC", 600, 1, 10800),
      memoryBytes: memoryMb * MB,
      maxProcs: intEnv(env, "OPENCI_MAX_PROCS", 256, 16, 4096),
      maxLogBytes: intEnv(env, "OPENCI_MAX_LOG_KB", 256, 4, 4096) * 1024,
      tmpBytes: intEnv(env, "OPENCI_TMP_MB", 1024, 64, 20480) * MB,
      cpus: intEnv(env, "OPENCI_CPUS", 4, 1, 64)
    }
  };
}
function loadBatchConfig(env) {
  const runtimes = {};
  for (const [ecosystem, { variable, executable }] of Object.entries(RUNTIME_SPECS)) {
    const raw = env[variable];
    if (raw)
      runtimes[ecosystem] = runtimeRoot(raw, variable, executable);
  }
  return {
    ...loadSandboxEnv(env),
    runtimes,
    jobBudgetSec: intEnv(env, "OPENCI_JOB_BUDGET_SEC", 0, 0, 10800),
    rootfs: env.OPENCI_ROOTFS ? rootfsDir(env.OPENCI_ROOTFS) : null,
    proxy: env.OPENCI_NETWORK === "direct" ? "direct" : proxyTarget(env),
    nestedSandbox: env.OPENCI_NESTED_SANDBOX === "ok"
  };
}

// runner/src/batch.ts
var shutdown = new AbortController;
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.once(sig, () => shutdown.abort());
var report = (result) => Bun.write(Bun.stdout, `${JSON.stringify(result)}
`);
async function run3() {
  try {
    const cfg = loadBatchConfig(process.env);
    const args = parseBatchArgs(process.argv.slice(2), cfg.limits.maxTimeoutSec);
    const command = decodeCommandB64(process.env.OPENCI_COMMAND_B64);
    const job = decodeJobB64(process.env.OPENCI_JOB_B64);
    if (command !== null && job !== null)
      throw new JobInputError("job_b64 and command_b64 cannot both be set");
    return await runBatchJob(cfg, { ...args, command, job }, shutdown.signal);
  } catch (e) {
    return withNote("error", "", e.message);
  }
}
process.once("beforeExit", async () => {
  await report(withNote("error", "", "the runner stopped before the job had a result"));
  process.exit(0);
});
await report(await run3());
process.exit(0);
