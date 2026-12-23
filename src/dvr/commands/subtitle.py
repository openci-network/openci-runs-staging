"""`dvr subtitle ...` — subtitle file ↔ Resolve timeline bridge.

Currently goes through `MediaPool.ImportMedia([srt_path])` → `AppendToTimeline`
(the same path Resolve's "Import Subtitle…" UI uses). Export reads cues back
from the timeline's subtitle track and writes a file.

`.srt` and `.vtt` are the only supported formats. The parsers live in
`dvr.subtitle` (pure functions, no Resolve dependency) so they're easy to
unit-test and reuse outside this module.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import typer

from .. import subtitle as _sub
from ..errors import ApiCallFailed, NotFound, ValidationError
from ..output import emit, resolve_format
from ..resolve import ResolveClient
from ..timecode import frame_to_timecode
from . import _client as client_mod

app = typer.Typer(help="Import / export subtitle files (.srt / .vtt).")


def _current_project_or_raise(client: ResolveClient):
    proj = client.project_manager().GetCurrentProject()
    if proj is None:
        raise ValidationError("no project is currently open")
    return proj


def _resolve_target_timeline(proj, timeline_name: Optional[str]):
    if timeline_name in (None, "", "cur", "current"):
        tl = proj.GetCurrentTimeline()
        if tl is None:
            raise ValidationError("no timeline is currently selected")
        return tl
    count = int(proj.GetTimelineCount() or 0)
    for i in range(1, count + 1):
        tl = proj.GetTimelineByIndex(i)
        if tl is not None and tl.GetName() == timeline_name:
            return tl
    raise NotFound("Timeline", timeline_name)


def _validate_format(path: str) -> str:
    try:
        return _sub.detect_format(path)
    except _sub.UnsupportedSubtitleFormat as exc:
        raise ValidationError(
            str(exc),
            hint=f"Supported subtitle formats: {', '.join(_sub.SUPPORTED_EXTENSIONS)}.",
        ) from exc


# ---------- pure helpers ----------

def import_subtitle(
    client: ResolveClient,
    path: str,
    *,
    timeline_name: Optional[str] = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Parse the subtitle file, then import it into the active timeline."""
    fmt = _validate_format(path)
    p = Path(path).expanduser()
    if not p.exists():
        raise ValidationError(f"subtitle file does not exist: {path}")
    cues = _sub.load(p)
    if not cues:
        raise ValidationError(
            f"no cues found in {path}",
            hint="The file parsed cleanly but contained zero subtitle cues.",
        )

    proj = _current_project_or_raise(client)
    _resolve_target_timeline(proj, timeline_name)  # ensure a timeline is open

    if dry_run:
        return {
            "dryRun": True,
            "planned": [
                {
                    "action": "subtitle.import",
                    "path": str(p),
                    "format": fmt,
                    "cuesPlanned": len(cues),
                }
            ],
        }

    mp = proj.GetMediaPool()
    items = mp.ImportMedia([str(p)]) or []
    if not items:
        raise ApiCallFailed(
            "MediaPool.ImportMedia",
            path,
            hint="Resolve refused the subtitle file. Confirm it is well-formed "
            "and that you have write access to the media pool.",
        )
    clip = items[0]
    appended = mp.AppendToTimeline([clip])
    if not appended:
        raise ApiCallFailed(
            "MediaPool.AppendToTimeline",
            path,
            hint="The subtitle clip imported into the media pool but could not "
            "be appended to the current timeline. Make sure a timeline is open.",
        )
    clip_id = clip.GetMediaId() if hasattr(clip, "GetMediaId") else None

    return {
        "ok": True,
        "path": str(p),
        "format": fmt,
        "cuesImported": len(cues),
        "clipId": clip_id,
    }


def export_subtitle(
    client: ResolveClient,
    *,
    output: str,
    timeline_name: Optional[str] = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Read subtitle items off the timeline's subtitle track and write a file."""
    fmt = _validate_format(output)
    proj = _current_project_or_raise(client)
    tl = _resolve_target_timeline(proj, timeline_name)

    fps_str = tl.GetSetting("timelineFrameRate") or "24"
    try:
        fps = float(fps_str)
    except (TypeError, ValueError):
        fps = 24.0

    cues: list[_sub.SubtitleCue] = []
    track_count = int(tl.GetTrackCount("subtitle") or 0)
    for idx in range(1, track_count + 1):
        items = tl.GetItemListInTrack("subtitle", idx) or []
        for item in items:
            start_frame = int(item.GetStart() or 0)
            end_frame = int(item.GetEnd() or 0)
            start_ms = int(round(start_frame * 1000 / fps))
            end_ms = int(round(end_frame * 1000 / fps))
            name = item.GetName() if hasattr(item, "GetName") else ""
            cues.append(
                _sub.SubtitleCue(
                    start_ms=start_ms,
                    end_ms=end_ms,
                    text=name or f"[clip at {frame_to_timecode(start_frame, fps)}]",
                )
            )
    cues.sort(key=lambda c: c.start_ms)

    if dry_run:
        return {
            "dryRun": True,
            "planned": [
                {
                    "action": "subtitle.export",
                    "output": str(output),
                    "format": fmt,
                    "cuesPlanned": len(cues),
                }
            ],
        }

    if not cues:
        raise ValidationError(
            f"timeline '{tl.GetName()}' has no subtitle items",
            hint="Import subtitles first (`dvr subtitle import ...`) or check that "
            "the subtitle track has clips on it.",
        )

    _sub.save(cues, output)
    return {
        "ok": True,
        "path": str(Path(output).expanduser()),
        "format": fmt,
        "cuesExported": len(cues),
    }


# ---------- typer wrappers ----------

@app.command("import")
def cli_import(
    path: str,
    timeline: Optional[str] = typer.Option(None, "--timeline", "-t"),
    dry_run: bool = typer.Option(False, "--dry-run"),
    fmt: Optional[str] = typer.Option(None, "--format", "-f"),
) -> None:
    """Import an .srt or .vtt file into the active timeline's subtitle track."""
    emit(import_subtitle(client_mod.get(), path, timeline_name=timeline, dry_run=dry_run), resolve_format(fmt))


@app.command("export")
def cli_export(
    output: str = typer.Option(..., "--output", "-o"),
    timeline: Optional[str] = typer.Option(None, "--timeline", "-t"),
    dry_run: bool = typer.Option(False, "--dry-run"),
    fmt: Optional[str] = typer.Option(None, "--format", "-f"),
) -> None:
    """Export the timeline's subtitle track to .srt or .vtt (format inferred from --output)."""
    emit(export_subtitle(client_mod.get(), output=output, timeline_name=timeline, dry_run=dry_run), resolve_format(fmt))
