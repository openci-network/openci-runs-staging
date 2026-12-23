# OpenCI runs

A public, self-contained GitHub Actions workflow that runs the tests of one public repository
commit inside a sandbox and reports the result as a single log line.

Nothing here needs a secret. The workflow has `permissions: contents: read`, never references the
Actions token, and does not check out any repository.

## Contract

Trigger: `workflow_dispatch` only, with four required and five optional string inputs.

| Input | Format |
| --- | --- |
| `repo` | `owner/name` of a **public** GitHub repository |
| `sha` | full 40-character lowercase hex commit id |
| `run_id` | UUID |
| `timeout_sec` | integer `1..10800` |
| `command_b64` | optional: base64 of a shell command (at most 4096 bytes, at most 8192 base64 characters) |
| `job_b64` | optional: base64 of UTF-8 JSON `{"file": ".github/workflows/ci.yml", "job": "test", "matrix": {...}, "event": {"name": "pull_request", "action": "...", "headRef": "...", "baseRef": "..."}}` (event name is `pull_request` or `push`) selecting exactly one workflow job and matrix combination (at most 32768 base64 characters); the runner never falls back to another job, `.openci.yml`, layout detection or the offline Go template. A server may send it only after this `ci.yml` is published, because GitHub rejects an undeclared input with 422 |
| `proxy_token` | optional: opaque token, `[A-Za-z0-9._-]`, at most 256 characters; masked in the job log |
| `runner_label` | optional: one more runner label, for jobs that need a bigger machine |
| `visibility` | optional: `public` when nothing of the job is private, neither the repository nor a secret; otherwise `private` or `unknown`. On a runner that keeps its files in memory, a job with any value but `public`, or with none, is not moved to a disk and ends with a clear `error` when the memory is too small. With the Docker fallback, Docker still keeps the job's root image in its own storage, usually on a disk. |

The run is named `OpenCI <run_id> <repo>@<sha>`; the single job is named `OpenCI` and runs on
`[self-hosted, fishbowl]` with a 181-minute workflow limit.

The result is exactly one log line:

```
OPENCI_REPORT:<base64 of UTF-8 JSON {"status":"passed|failed|error","log":"..."[, "limit":"memory"]}>
```

The whole line is at most 8000 bytes; a longer log keeps its beginning and, preferably, its end.
`passed` means the tests passed. `failed` means tests, the build, the timeout or a resource limit
failed. `error` means infrastructure or input problems (invalid input, source rejected, no
sandbox available). The workflow succeeds only for `passed`; the other two statuses fail it.
`limit` is present only when the runner itself observed the memory limit (the sandbox RSS
watchdog) and is then `"memory"`; any other or missing value is omitted, so old runner lines keep
the exact old report shape. An `error` report with `limit: "memory"` still means the runner ran
the job, so its seconds are billed even though the status stays `error` (the screen and check stay
gray "needs a bigger runner"). Nested-userns limits, setup/download failures and unstarted jobs
carry no limit and are not billed.

The job log also carries runner-side diagnostic lines that are not part of `OPENCI_REPORT` and
never enter the customer report: `openci: bwrap=<already-present|installed|skipped|failed>` after
the bubblewrap check/install, and `openci: sandbox=<bwrap|docker> host_userns=<ok|blocked> uid=<uid>`
after the sandbox is chosen.

## What runs

1. `Fetch pinned scripts` downloads the files in [`openci/`](openci) from
   `raw.githubusercontent.com` at the workflow's own `github.sha`, so the scripts are exactly the
   committed ones. No token is used.
2. `run.sh` validates every input against a fixed pattern, provisions pinned toolchains (each
   archive is checked against a SHA-256/SHA-512 pinned in `provision.sh`), picks a sandbox, and runs
   `batch.js` with an empty environment.
3. `batch.js` is the OpenCI runner's `batch.ts` bundled for Bun. It downloads the commit archive
   unauthenticated from `codeload.github.com` (no redirects, size and entry limits, no links or
   path escapes), applies a static policy scan, and runs the selected command in the sandbox. Without
   a caller or `.openci.yml` command it derives a script from the repository workflow, then tries the
   pinned Go, Node and Python templates, then wider detection (derived scripts and wider detection run
   in command mode, described below). Without network access the templates come before the workflow. A Node layout found only under a nested `test/` directory
   is new to detection and keeps that order: the derived script runs first and the pinned template
   only when nothing was derived. With network access, a Go module with a `go.sum` and no
   `vendor/modules.txt` skips the Go template: it runs the derived script, or `go test ./...`, in
   command mode.

| Detected | Command inside the sandbox |
| --- | --- |
| `go.mod` | `go test -count=1 ./...` (Go 1.27) |
| `package.json` and a Node test file (a `.js`/`.mjs`/`.cjs` file under any `test/` directory at any depth, or `*.test`, `*-test`, `*_test`, `test-*`, `test` with `.js`/`.mjs`/`.cjs`, outside `node_modules`) | `node --test --test-reporter=<TAP reporter wrapper counting empty files>` (Node 24, built-in `node:test`) |
| `test*.py` under `src/` or `tests/` | `python3 -I` with `unittest` discovery (Python 3.13) |

Node and Python need at least one passing test. Go follows `go test`. For Node, the TAP reporter wrapper
counts the points Node adds for test files that ran no tests, and only those points are discounted.

### Command mode

A command replaces the detection above. The `command_b64` input wins; otherwise `.openci.yml` at the
repository root is used:

```yaml
command: make test   # string, at most 4096 bytes
image: debian        # optional; the only value
```

Any other key is an `error`. The command runs as `/bin/bash -lc <command>` in the same bubblewrap
(or Docker) sandbox, but on a full Debian bookworm-slim root filesystem that is a fresh writable
copy per job, so `apt-get`, `pip` or `cargo` can install into it. The pinned Go, Node, Python and
Bun runtimes are mounted read-only at `/opt/*` and put on `PATH`; the source is writable at `/work`.
Common build tools (git, Rust, Zig, clang, lld, cmake, gcc, make and others) are installed the first time
something calls them. The first `git` call also turns `/work` into a repository at the tested commit, so
`git submodule update --init` works.
Exit code 0 is `passed`, anything else is `failed`; no passing-test count is checked. The job is
uid 0 of its own single-id user namespace, never mapped to host root, and its only capability is
`CAP_SETFCAP` inside that namespace, which nested user namespaces need.

The sandbox has no network interface besides loopback. Commands reach the internet through a forwarder at `127.0.0.1:3128`
(`http_proxy`, `https_proxy`, apt and cargo are configured) and a unix socket to `batch.js` on the runner. `run.sh` sets
`OPENCI_NETWORK=direct`: **a command can reach any public host, not only package registries.** Refused are private, loopback,
link-local and cloud metadata addresses, the runner host's own addresses, the usual mail and mining-pool ports and some known
mining pools. A program that ignores the proxy variables has no way out. Without `OPENCI_NETWORK=direct` commands go through the
OpenCI proxy instead, which only reaches allowlisted package registries and needs `proxy_token`; the token never enters the sandbox.

When there is no command and there is network access, a script derived from the repository's GitHub
Actions workflow runs before the pinned templates, because they install nothing. So that tests are not
replaced by a lint or build job, this needs one of two clear signs: the picked job runs a known test
command, or the imports at the top of a test file name a test tool from outside the runtime. When
neither is certain, the template runs first. Without a workflow, or without network access, the
pinned Go, Node and Python templates run first if they recognise the layout. There are two exceptions. With network access, a Go module with a `go.sum` and no
`vendor/modules.txt` goes straight to the derived script, or to `go test ./...` when nothing was
derived. The other is a Node layout recognised only by a file under a nested `test/`
directory (#383): such trees matched nothing before, so the derived script below still runs first and
the pinned template is the fallback. Otherwise the runner derives a script from the repository's GitHub
Actions workflow
(`.github/workflows/*.yml` triggered by `push` or `pull_request`: one linux job, its `run` steps in
order, known `setup-*` actions mapped to the mounted runtimes or rustup/uv, everything that needs
secrets skipped, and so is every step that pushes, publishes or deploys; when that job's only checkout has a `sparse-checkout` the runner can read, it goes before the pinned templates and
git in the sandbox fetches just those files, whatever the size of the repository), then falls back to wider detection (a `package.json` test script, pytest, Cargo,
Gradle/Maven, a Makefile `test` target, Deno). Both run like a command, with the same
way to the internet. When none of this applies the result is `error` with a note that starts with
`no-tests:`.

## Isolation

Tested code only ever runs inside one of these, and both have no network of their own (command mode
reaches the internet only through the forwarder described above, the pinned templates not at all), no credentials and a fixed environment. The pinned
templates mount the source read-only; command mode (commands and workflow-derived or widened-
detection scripts) uses a per-job writable copy:

1. **bubblewrap** when the host can create user, IPC, PID, network, UTS and cgroup namespaces.
2. **Docker with `--network none`** otherwise, through `docker-shim.sh`: in the pinned templates a
   read-only root and source mount, `/tmp` as a size-limited tmpfs, all capabilities dropped,
   `no-new-privileges`,
   Docker's default seccomp profile, memory (no swap), CPUs and processes limited from the runner's
   resources. The image is an empty local image created with `docker import`; nothing is pulled, and
   the job's `openci-empty:<run>-<attempt>` image is removed when the job ends (also when the
   sandbox probe fails after the import), so images do not accumulate. In
   command mode the Debian root is imported the same way and the container user stays the runner's
   user (root only on rootless Docker), so `apt-get` works only there.

`run.sh` installs bubblewrap with `apt-get` when `bwrap` is missing and the runner has root or
passwordless `sudo`, logging the outcome as `openci: bwrap=<already-present|installed|skipped|failed>`;
if bubblewrap is still unavailable it falls back to Docker.


Before the tests start, `sandbox.sh` runs a probe through the chosen backend that checks the
sandbox sees only a loopback interface, cannot connect out and cannot write to the source mount.
If neither backend works, the run ends with `error` and the tests are **not** executed.
There is no unprotected fallback.

The runner host needs `curl`, `tar`, `coreutils`, `util-linux` (`prlimit`), `ldd`, and either `bwrap`
or a Docker daemon the runner user can use (unix socket). `run.sh` installs `bwrap` with `apt-get`
when it is missing and the runner has root or passwordless `sudo`, then falls back to Docker if
bubblewrap is still unavailable. Linux x86-64 only.

A runner host may reach GitHub through a proxy (`HTTPS_PROXY` or `ALL_PROXY`). Percent-encode special
characters in its user name and password; curl exits with 5 when it cannot parse the address. Unless the address clearly has no
login, a failed download leaves only its exit code in the log.

## Time budget

The workflow is limited to 181 minutes (`timeout-minutes: 181`), and `run.sh` has a 10770-second
budget measured from its own start after the Fetch step. After provisioning and the source
download, the test timeout is `min(timeout_sec, remaining budget)`, so a result is always reported
before the job is cut off. A `timeout_sec` of 10800 gives up to about 10755 seconds of test time.

## Build (maintainers)

`batch.js` is generated from the runner source with `bun dispatch/build.ts` in the OpenCI repository
and is committed here unchanged. That build script is not part of this repository.

## License

No license is granted. The code is published as-is, unlicensed. The pinned toolchains it downloads
keep their own licenses.
