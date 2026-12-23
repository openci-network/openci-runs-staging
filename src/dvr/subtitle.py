"""Subtitle parsing and serialization — pure functions, no Resolve dependency.

Supports the two formats users actually carry around:

- **`.srt`** — SubRip. Comma-separated milliseconds, integer cue indices, blank lines
  between cues.
- **`.vtt`** — WebVTT. Dot-separated milliseconds, optional cue identifiers, a
  `WEBVTT` header.

Anything else (`.ass` / `.ssa` / `.fcpxml` / `.itt`) raises `UnsupportedSubtitleFormat`
at the I/O boundary with a list of supported extensions.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

SUPPORTED_EXTENSIONS = (".srt", ".vtt")


class SubtitleParseError(ValueError):
    """Raised when a subtitle file's content is malformed."""


class UnsupportedSubtitleFormat(ValueError):
    """Raised when the file extension isn't in SUPPORTED_EXTENSIONS."""


@dataclass(frozen=True)
class SubtitleCue:
    start_ms: int          # inclusive, milliseconds
    end_ms: int            # exclusive, milliseconds
    text: str              # may contain newlines; surrounding whitespace trimmed
    index: int | None = None  # optional integer label (1-based in SRT; usually None in VTT)

    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms


# ---------- timestamp helpers ----------

_SRT_TS = re.compile(r"^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})$")
_VTT_TS = re.compile(r"^(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{3})$")


def _parse_srt_ts(s: str) -> int:
    m = _SRT_TS.match(s.strip())
    if not m:
        raise SubtitleParseError(f"invalid SRT timestamp: {s!r}")
    h, mn, sec, ms = (int(x) for x in m.groups())
    return ((h * 3600 + mn * 60 + sec) * 1000) + ms


def _parse_vtt_ts(s: str) -> int:
    m = _VTT_TS.match(s.strip())
    if not m:
        raise SubtitleParseError(f"invalid VTT timestamp: {s!r}")
    h_raw, mn, sec, ms = m.groups()
    h = int(h_raw) if h_raw is not None else 0
    return ((h * 3600 + int(mn) * 60 + int(sec)) * 1000) + int(ms)


def _format_srt_ts(ms: int) -> str:
    if ms < 0:
        raise ValueError("negative timestamp")
    total_s, frac = divmod(ms, 1000)
    h, rem = divmod(total_s, 3600)
    m, s = divmod(rem, 60)
    return f"{h:02d}:{m:02d}:{s:02d},{frac:03d}"


def _format_vtt_ts(ms: int) -> str:
    if ms < 0:
        raise ValueError("negative timestamp")
    total_s, frac = divmod(ms, 1000)
    h, rem = divmod(total_s, 3600)
    m, s = divmod(rem, 60)
    return f"{h:02d}:{m:02d}:{s:02d}.{frac:03d}"


# ---------- format detection ----------

def detect_format(path: str | Path) -> str:
    """Returns 'srt' or 'vtt' based on the file extension. Raises otherwise."""
    suffix = Path(path).suffix.lower()
    if suffix == ".srt":
        return "srt"
    if suffix == ".vtt":
        return "vtt"
    raise UnsupportedSubtitleFormat(
        f"unsupported subtitle format: {suffix!r} (supported: {', '.join(SUPPORTED_EXTENSIONS)})"
    )


# ---------- parsers ----------

def parse_srt(text: str) -> list[SubtitleCue]:
    """Parse an SRT-formatted string into a list of cues.

    Forgiving about blank-line count between cues and trailing whitespace; strict
    about timestamp shape and cue-index integers.
    """
    # Normalize line endings.
    blocks = re.split(r"\r?\n\r?\n+", text.strip().replace("\r\n", "\n"))
    cues: list[SubtitleCue] = []
    for block in blocks:
        if not block.strip():
            continue
        lines = block.strip().split("\n")
        idx: int | None = None
        if lines and re.fullmatch(r"\d+", lines[0].strip()):
            try:
                idx = int(lines[0].strip())
            except ValueError:
                idx = None
            lines = lines[1:]
        if not lines:
            raise SubtitleParseError(f"cue block missing timestamp: {block!r}")
        ts_line = lines[0]
        m = re.match(r"^(.+?)\s*-->\s*(.+?)$", ts_line)
        if not m:
            raise SubtitleParseError(f"missing --> in SRT cue: {ts_line!r}")
        start = _parse_srt_ts(m.group(1))
        end = _parse_srt_ts(m.group(2))
        text_lines = lines[1:]
        cues.append(SubtitleCue(start_ms=start, end_ms=end, text="\n".join(text_lines).strip(), index=idx))
    return cues


def parse_vtt(text: str) -> list[SubtitleCue]:
    """Parse a WebVTT-formatted string into a list of cues.

    Ignores NOTE / STYLE / REGION blocks; tolerates missing WEBVTT header (some
    tools emit chunks without it). Strict about timestamp shape.
    """
    text = text.replace("\r\n", "\n")
    # Strip optional WEBVTT header (and any header metadata until first blank line).
    if text.lstrip().startswith("WEBVTT"):
        _, _, rest = text.partition("\n\n")
        text = rest
    blocks = re.split(r"\n\n+", text.strip())
    cues: list[SubtitleCue] = []
    for block in blocks:
        if not block.strip():
            continue
        lines = block.strip().split("\n")
        # Skip NOTE / STYLE / REGION blocks.
        first = lines[0].strip()
        if first.startswith(("NOTE", "STYLE", "REGION")):
            continue
        # Optional cue identifier line (anything without '-->'). Discard it.
        if "-->" not in lines[0] and len(lines) > 1:
            lines = lines[1:]
        if not lines:
            raise SubtitleParseError(f"VTT cue block missing timestamp: {block!r}")
        ts_line = lines[0]
        m = re.match(r"^(\S.*?)\s*-->\s*(\S.*?)(?:\s+.*)?$", ts_line)
        if not m:
            raise SubtitleParseError(f"missing --> in VTT cue: {ts_line!r}")
        start = _parse_vtt_ts(m.group(1))
        end = _parse_vtt_ts(m.group(2))
        text_lines = lines[1:]
        cues.append(SubtitleCue(start_ms=start, end_ms=end, text="\n".join(text_lines).strip()))
    return cues


# ---------- serializers ----------

def dump_srt(cues: Iterable[SubtitleCue]) -> str:
    """Serialize cues to SRT. Cue indices are 1-based and regenerated (input index ignored)."""
    out: list[str] = []
    for i, cue in enumerate(cues, start=1):
        out.append(str(i))
        out.append(f"{_format_srt_ts(cue.start_ms)} --> {_format_srt_ts(cue.end_ms)}")
        out.append(cue.text)
        out.append("")  # blank separator
    return "\n".join(out).rstrip() + "\n"


def dump_vtt(cues: Iterable[SubtitleCue]) -> str:
    """Serialize cues to WebVTT. No cue identifiers emitted."""
    out: list[str] = ["WEBVTT", ""]
    for cue in cues:
        out.append(f"{_format_vtt_ts(cue.start_ms)} --> {_format_vtt_ts(cue.end_ms)}")
        out.append(cue.text)
        out.append("")
    return "\n".join(out).rstrip() + "\n"


# ---------- unified IO ----------

def load(path: str | Path) -> list[SubtitleCue]:
    fmt = detect_format(path)
    text = Path(path).expanduser().read_text(encoding="utf-8")
    if fmt == "srt":
        return parse_srt(text)
    return parse_vtt(text)


def save(cues: Iterable[SubtitleCue], path: str | Path) -> None:
    fmt = detect_format(path)
    out = dump_srt(cues) if fmt == "srt" else dump_vtt(cues)
    p = Path(path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(out, encoding="utf-8")
