# OpenCI runs

A public, self-contained GitHub Actions workflow that runs the tests of one public repository
commit inside a network-isolated sandbox and reports the result as a single log line.

Nothing here needs a secret. The workflow has `permissions: contents: read`, never references the
Actions token, and does not check out any repository.

## Contract

Trigger: `workflow_dispatch` only, with four required string inputs.

| Input | Format |
| --- | --- |
| `repo` | `owner/name` of a **public** GitHub repository |
| `sha` | full 40-character lowercase hex commit id |
| `run_id` | UUID |
| `timeout_sec` | integer `1..300` |

The run is named `OpenCI <run_id> <repo>@<sha>`; the single job is named `OpenCI` and runs on
`[self-hosted, fishbowl]` with a 5-minute limit.

The result is exactly one log line:

```
OPENCI_REPORT:<base64 of UTF-8 JSON {"status":"passed|failed|error","log":"..."}>
```

The whole line is at most 8000 bytes; a longer log keeps its beginning and, preferably, its end.
`passed` means the tests passed. `failed` means tests, the build, the timeout or a resource limit
failed. `error` means infrastructure or input problems (invalid input, source rejected, no
sandbox available). The workflow succeeds only for `passed`; the other two statuses fail it.

## What runs

1. `Fetch pinned scripts` downloads the files in [`openci/`](openci) from
   `raw.githubusercontent.com` at the workflow's own `github.sha`, so the scripts are exactly the
   committed ones. No token is used.
2. `run.sh` validates every input against a fixed pattern, provisions pinned toolchains (each
   archive is checked against a SHA-256/SHA-512 pinned in `provision.sh`), picks a sandbox, and runs
   `batch.js` with an empty environment.
3. `batch.js` is the OpenCI runner's `batch.ts` bundled for Bun. It downloads the commit archive
   unauthenticated from `codeload.github.com` (no redirects, size and entry limits, no links or
   path escapes), applies a static policy scan, picks one project type and runs one fixed command in
   the sandbox. There is no shell, no workflow of the tested repository and no dependency install.

| Detected | Command inside the sandbox |
| --- | --- |
| `go.mod` | `go test -count=1 ./...` (Go 1.27) |
| `package.json` and `test/*.js` or `*.test.js` | `node --test --test-reporter=tap` (Node 24, built-in `node:test`) |
| `test*.py` under `src/` or `tests/` | `python3 -I` with `unittest` discovery (Python 3.13) |

Node and Python need at least one passing test. Go follows `go test`.

## Isolation

Tested code only ever runs inside one of these, and both mount the source read-only, have no
network, no credentials and a fixed environment:

1. **bubblewrap** when the host can create user, IPC, PID, network, UTS and cgroup namespaces.
2. **Docker with `--network none`** otherwise, through `docker-shim.sh`: read-only root, source
   mounted read-only, `/tmp` as a size-limited tmpfs, all capabilities dropped, `no-new-privileges`,
   Docker's default seccomp profile, 3 GiB memory (no swap), 2 CPUs, 256 processes. The image is an
   empty local image created with `docker import`; nothing is pulled.

Before the tests start, `sandbox.sh` runs a probe through the chosen backend that checks the
sandbox sees only a loopback interface, cannot connect out and cannot write to the source mount.
If neither backend works, the run ends with `error` and the tests are **not** executed.
There is no unprotected fallback.

The runner host needs `curl`, `tar`, `coreutils`, `util-linux` (`prlimit`), `ldd`, and either `bwrap`
or a Docker daemon the runner user can use (unix socket). Linux x86-64 only.

## Time budget

The job is limited to 5 minutes. After provisioning and the source download, the test timeout is
`min(timeout_sec, remaining budget)`, so a result is always reported before the job is cut off.
Use a `timeout_sec` of about 180 or less if you need the full value to apply.

## Build (maintainers)

`batch.js` is generated from the runner source with `bun dispatch/build.ts` in the OpenCI repository
and is committed here unchanged. That build script is not part of this repository.

## License

No license is granted. The code is published as-is, unlicensed. The pinned toolchains it downloads
keep their own licenses.
