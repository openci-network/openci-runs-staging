# Workflow Integration API research — what `dvr timeline cut / move` can actually do

> Status: **deferred to v0.4+** (until DaVinci Resolve exposes a razor-cut or
> clip-move primitive). v0.2 introduced the WI bridge plumbing and placeholder
> behavior; v0.3 confirms the underlying Resolve API does not yet exist.

## Why this page exists

The "WI bridge cut/move" item was in scope for v0.3. Before implementing the JS
side I dumped Resolve's exposed API surface to confirm the primitives we'd need
even exist. This file records the search and the conclusion so we don't redo it
every release.

## What was searched

DaVinci Resolve 19.1.4 Studio (macOS, May 2026 build).

1. **`grep` across the `.app` bundle** for `SplitClip / RazorAtCursor /
   RipplePaste / MoveClip / InsertClip` — **zero hits.**
2. **`grep` over `DaVinciResolveScript.py`** (the bridging module shipped with
   Resolve) — only the dynamic-loader plumbing is there; the real surface is
   bound at runtime from the native lib.
3. **Resolve's official scripting README** at
   `/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/README.txt`
   — this is the canonical, exhaustive list of API methods. Searched it for
   any verb related to cutting / moving / inserting at a frame.

## What we found

| Operation | Available API? | Notes |
|-----------|----------------|-------|
| Append a clip to end of timeline | ✅ `MediaPool.AppendToTimeline(...)` | works in v0.2 already |
| Insert at the playhead | ✅ audio only — `Timeline.InsertAudioToCurrentTrackAtPlayhead` | not useful for razor cut |
| Insert a generator | ✅ `Timeline.InsertGeneratorIntoTimeline(...)` etc. | generators only, not arbitrary clips |
| Move a MediaPoolItem between **bins** | ✅ `MediaPool.MoveClips([clips], targetFolder)` | bin move, **not** timeline move |
| **Razor-cut at a timecode** | ❌ no method exposed |
| **Move a TimelineItem to a different start frame** | ❌ no method exposed |
| **Ripple delete / overwrite / rolling edit** | ❌ no method exposed |
| Add a marker (color/name/note) | ✅ `Timeline.AddMarker(...)` | the v0.2 placeholder implementation uses this |

Also worth noting (v0.4+ candidates that the same scan surfaced):
- `Timeline.CreateSubtitlesFromAudio(...)` — auto-transcription
- `Timeline.GetClipsInTimeline(...)` — read-side enrichment
- `Project.GetCurrentRenderMode` family — render mode introspection

## The conclusion for v0.3

The WI plugin (JS, runs inside Resolve's CEF) is bound to the **same API
surface** the Python module sees — there is no hidden "JS-only" set of editing
primitives. So the WI bridge architecture is correct and useful, but `cut` and
`move` cannot land until Resolve adds the primitives upstream.

We do **not** add UI keystroke injection (AppleScript on macOS, SendKeys on
Windows) as a fallback. That path:

- breaks the moment the user moves focus to another app mid-command,
- conflicts with whatever the user types while a command runs,
- needs platform-specific code for every OS we support,
- and the resulting "cut" is silently non-atomic with the rest of the API
  (no way to query whether it actually happened).

The cost-to-reliability ratio doesn't pay for itself for a CLI whose entire
brand is "structured, scriptable, predictable."

## What stays in v0.3

- `dvr install-wi` and the WI plugin bundle — kept; this is the right place
  to land the cut/move work as soon as the API exists.
- `dvr timeline cut --at <TC>` and `dvr timeline move --clip <id> --to <TC>` —
  kept as commands so that CI/script authors don't have to rewire their
  pipelines when the real implementation lands. **Behavior is honest:**
  - `cut` drops a red "dvr-cut" marker at the cut point and returns
    `{ ok: true, note: "placeholder marker added; …" }`. The user can
    follow up with the keyboard "B" shortcut in Resolve to perform the
    actual razor cut.
  - `move` returns a structured `{ error: "deferred to v0.4 …" }` payload
    (which the CLI surfaces as a `wi_error`). No UI side effects.
- `dvr doctor` reports WI bridge reachability the same way it always has.

## Revisit triggers

Re-run the scan whenever:

- Blackmagic ships a major Resolve release (20.0, 21.0, …)
- A new "Developer/Scripting/README.txt" appears with verbs around
  "Split", "Razor", "Cut", or "Move" applied to a `Timeline` object
- Community projects (e.g. the resolve-script subreddit, BMD forum) report
  a working razor implementation against a public API

Once those primitives exist, the work is straightforward:

1. Update `wi-plugin/server.js` `timeline.cut` and `timeline.move` handlers to
   call them via `WorkflowIntegration.GetResolve()` chain.
2. Promote the placeholder behavior to real behavior in the response payload.
3. Add the integration test that was waiting on this.
4. CHANGELOG note: `cut/move` now actually cut/move.
