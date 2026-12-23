# Architecture

A one-page tour of what's between you and DaVinci Resolve when you type `dvr render submit`.

## The big picture

```mermaid
flowchart LR
    Human["Human user<br/>(terminal)"]
    Agent["AI agent<br/>(MCP client)"]
    CLI["dvr CLI<br/>(Typer)"]
    MCP["dvr mcp<br/>(stdio server)"]

    Boot["bootstrap.py<br/>(path discovery)"]
    Resolve_API["DaVinciResolveScript<br/>(Python module)"]
    Resolve["DaVinci Resolve 18+<br/>(running app)"]

    WI_Client["wi_client.py<br/>(localhost HTTP server,<br/>request-scoped)"]
    WI_Plugin["WI plugin<br/>(JS, runs inside Resolve)"]

    JobStore["~/.dvr/jobs.json<br/>(local job state)"]

    Human -->|"argv"| CLI
    Agent -->|"tool calls<br/>(JSON-RPC over stdio)"| MCP
    MCP -->|"reuses pure helpers"| CLI

    CLI --> Boot
    Boot -->|"sys.path + env vars"| Resolve_API
    Resolve_API -->|"in-proc API"| Resolve

    CLI -->|"render.submit/status/wait/cancel"| JobStore

    CLI -->|"timeline.cut / move<br/>(JSON-RPC)"| WI_Client
    WI_Plugin -->|"GET /inbox<br/>POST /result"| WI_Client
    WI_Plugin -->|"WorkflowIntegration.GetResolve()"| Resolve
```

## Layers

### 1. Two entry points, one engine

`dvr` (Typer) and `dvr mcp` (stdio MCP server) share the same business logic — every CLI subcommand is a thin Typer wrapper around a **pure function** in `src/dvr/commands/<domain>.py`. The MCP server in `src/dvr/mcp/tools.py` registers the same pure functions as MCP tools. So:

- A new feature is written once and gets two surfaces for free.
- Tests call the pure functions directly with a `FakeResolve` fixture (`tests/conftest.py`) — they never invoke Typer or MCP.

### 2. Bridge to Resolve via `DaVinciResolveScript`

`bootstrap.py` is the only file that knows where to find DaVinci's `DaVinciResolveScript.py` and `fusionscript.{so,dll}`. It:

1. Picks platform-specific defaults (`/Library/Application Support/Blackmagic Design/...` on macOS, `%PROGRAMDATA%/Blackmagic Design/...` on Windows, `/opt/resolve/...` on Linux).
2. Lets `RESOLVE_SCRIPT_API` / `RESOLVE_SCRIPT_LIB` env vars override.
3. Prepends `<api>/Modules` to `sys.path` and `import`s `DaVinciResolveScript` so its `scriptapp("Resolve")` finds the live instance.
4. Wraps the live handle in `resolve.ResolveClient` (a `Protocol`), which is the only thing command code talks to. Tests substitute the protocol with `FakeResolveClient`.

Everything that DaVinciResolveScript can do (project / media / render / timeline read & most writes) lives in this path — pure synchronous in-process calls.

### 3. The Workflow Integration bridge — for what DaVinciResolveScript can't do

`DaVinciResolveScript` has no public API for razor-cut, clip-move, or several Fusion operations. The escape hatch is a **Workflow Integration plugin**: a small HTML/JS bundle that Resolve loads into its embedded V8, where it can use the `WorkflowIntegration` JS surface (a superset of the Python one for some operations).

But CEF doesn't let the plugin open TCP listeners; it can only act as an HTTP client. So the topology is inverted from the obvious "plugin = server":

- The **CLI** spins up a short-lived `localhost:50420` HTTP server (`wi_client.py`) for the duration of one command.
- The CLI submits a JSON-RPC task to its own `/inbox`.
- The **plugin** is already polling `/inbox` from inside Resolve, picks up the task, runs it via `WorkflowIntegration.GetResolve()`, and POSTs to `/result`.
- The CLI's `/result` handler wakes the main thread, the server shuts down, the command returns.

Handshake timeout (default 5s) gives a clean `wi_unavailable` if the plugin isn't loaded.

### 4. Async render queue via local store

Resolve's `Project.StartRendering()` is synchronous and blocks. To give users an async, scriptable workflow, render operations use a two-layer state machine:

- `Project.AddRenderJob()` is called once at submit time → Resolve owns the actual job state.
- A row is appended to `~/.dvr/jobs.json` with our normalized status (`queued` → `rendering` → `completed`/`failed`/`cancelled`).
- `render status` / `list` reconcile both — Resolve is authoritative for live state, the local store keeps history across Resolve restarts.

### 5. Output and errors are first-class IO

Every CLI command emits structured data through `output.emit(data, fmt)`:

- TTY → `rich` table; non-TTY → JSON; `DVR_OUTPUT` env or `--format` overrides.
- All errors are `DvrError` subclasses → `cli.run()` catches them at the top, prints `{"errorCode", "message", "hint"}` to **stderr** (never stdout), and returns the right exit code.
- That contract is the same one MCP tools serve back to agents (`isError: true` with the structured payload as content).

## File map

```
src/dvr/
  cli.py              — Typer root app + DvrError handler
  bootstrap.py        — DVR Script discovery & connection
  resolve.py          — ResolveClient Protocol + real impl
  output.py           — table / json / yaml renderer + quiet flag
  errors.py           — DvrError taxonomy
  timecode.py         — TC ↔ frame helpers
  wi_client.py        — WI bridge HTTP server (CLI side)
  commands/
    doctor.py project.py media.py render.py timeline.py
    completion.py install_wi.py mcp_cmd.py
    _client.py         — lazy ResolveClient accessor
  mcp/
    server.py tools.py
  jobs/store.py        — ~/.dvr/jobs.json state machine
  schemas/*.json       — JSON Schemas for every command's output

wi-plugin/             — Resolve Workflow Integration bundle
tests/unit/            — 200+ tests against FakeResolve
SKILL.md               — end-user AI agent guide (shipped in the wheel)
```

That's the whole shape. Five command domains, one bridge, two transports (CLI + MCP), one escape hatch (WI), one local store. Future work — `subtitle` import/export, more Fusion / color commands, MCP HTTP transport — slots into this layout without changing the shape.
