/**
 * DVR CLI Bridge — Workflow Integration plugin client.
 *
 * Polls http://localhost:50420/inbox for tasks issued by the `dvr` CLI,
 * executes them via the DaVinci Resolve JS API, and POSTs the result back
 * to /result. The CLI tears down its temporary HTTP server as soon as it
 * receives the result.
 *
 * Protocol (see src/dvr/wi_client.py for the server side):
 *   GET  /ping   → { ok: true }
 *   GET  /inbox  → 200 { id, method, params } | 204 (no task)
 *   POST /result body { id, result } or { id, error, hint? }
 */

const BRIDGE_PORT = 50420;
const POLL_INTERVAL_MS = 400;

const dot = document.getElementById("dot");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");

function log(line) {
  const ts = new Date().toISOString().slice(11, 19);
  logEl.textContent += `[${ts}] ${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setLive() { dot.className = "dot live"; statusEl.textContent = "Connected — task in flight"; }
function setIdle() { dot.className = "dot idle"; statusEl.textContent = "Idle — polling localhost:50420…"; }
function setError(msg) { dot.className = "dot error"; statusEl.textContent = msg; }

let resolve = null;
try {
  // WorkflowIntegration is injected by Resolve into the page context.
  resolve = WorkflowIntegration.GetResolve();
  log("Resolve bridge acquired (version " + resolve.GetVersionString() + ")");
} catch (e) {
  log("WorkflowIntegration.GetResolve() failed: " + e);
  setError("Resolve bridge unavailable");
}

// ----- task handlers -----

function withProjectTimeline(handler) {
  if (!resolve) return { error: "resolve_unavailable" };
  const pm = resolve.GetProjectManager();
  const proj = pm.GetCurrentProject();
  if (!proj) return { error: "no_project_open" };
  const tl = proj.GetCurrentTimeline();
  if (!tl) return { error: "no_timeline_selected" };
  return handler(proj, tl);
}

function tcToFrames(tc, fps) {
  // HH:MM:SS:FF
  const m = /^(\d{1,2}):(\d{2}):(\d{2})[:;](\d{1,2})$/.exec(tc.trim());
  if (!m) throw new Error("invalid timecode: " + tc);
  const fpsInt = Math.round(fps);
  const f = parseInt(m[4], 10);
  if (f >= fpsInt) throw new Error("frame >= fps: " + tc);
  return ((+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])) * fpsInt + f;
}

const handlers = {
  ping: function () {
    return { result: { ok: true, version: resolve ? resolve.GetVersionString() : null } };
  },
  "timeline.cut": function (params) {
    return withProjectTimeline(function (proj, tl) {
      try {
        const fps = parseFloat(tl.GetSetting("timelineFrameRate")) || 24;
        const frame = tcToFrames(params.at, fps);
        // Resolve's scripting surface (Python and JS alike) does not expose
        // a razor / SplitClip primitive — see docs/wi-research.md. We drop a
        // red marker at the cut point so users / agents can locate it, then
        // they finish with the "B" keyboard shortcut in Resolve. This is
        // documented honest placeholder behavior, not a bug.
        const ok = tl.AddMarker(frame, "Red", "dvr-cut", "cut proposal", 1);
        return ok ? { result: { ok: true, frame: frame, placeholder: true, note: "Resolve does not expose a razor API; a red 'dvr-cut' marker was added at the requested timecode. Press 'B' in Resolve to perform the actual razor cut. See docs/wi-research.md." } }
                  : { error: "AddMarker returned false (frame likely outside timeline)" };
      } catch (e) {
        return { error: String(e) };
      }
    });
  },
  "timeline.move": function (params) {
    return withProjectTimeline(function (proj, tl) {
      // Resolve's scripting surface does not expose a clip-move primitive.
      // See docs/wi-research.md for the API scan. Deferred to v0.4+ pending
      // a real API.
      return { error: "timeline.move is not implementable on Resolve's current scripting surface (no JS or Python API exposes a TimelineItem move primitive). Tracked for v0.4+; see docs/wi-research.md." };
    });
  }
};

// ----- poll loop -----

async function pollOnce() {
  let resp;
  try {
    resp = await fetch(`http://localhost:${BRIDGE_PORT}/inbox`, { cache: "no-store" });
  } catch (e) {
    // CLI not running; that's normal — try again later.
    setIdle();
    return;
  }
  if (resp.status === 204) { setIdle(); return; }
  if (!resp.ok) { setError("inbox responded " + resp.status); return; }

  setLive();
  const task = await resp.json();
  log("→ " + task.method + " " + JSON.stringify(task.params));

  const handler = handlers[task.method];
  let payload;
  if (!handler) {
    payload = { id: task.id, error: "unknown_method", hint: "method: " + task.method };
  } else {
    try {
      const r = handler(task.params || {});
      if (r && r.error) payload = { id: task.id, error: r.error, hint: r.hint };
      else              payload = { id: task.id, result: r ? r.result : null };
    } catch (e) {
      payload = { id: task.id, error: String(e) };
    }
  }
  log("← " + (payload.error ? "error: " + payload.error : "ok"));
  try {
    await fetch(`http://localhost:${BRIDGE_PORT}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    log("POST /result failed: " + e);
  }
  setIdle();
}

setInterval(pollOnce, POLL_INTERVAL_MS);
setIdle();
log("Bridge started, polling every " + POLL_INTERVAL_MS + "ms");
