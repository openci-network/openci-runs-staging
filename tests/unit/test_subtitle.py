"""V3 AC1/AC2/AC3 — subtitle parsing, serialization, import/export."""
from __future__ import annotations

import json
from pathlib import Path

import jsonschema
import pytest

from dvr import subtitle as sub
from dvr.commands import project as proj_cmd
from dvr.commands import subtitle as sub_cmd
from dvr.commands import timeline as tl_cmd
from dvr.errors import ApiCallFailed, ValidationError

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "src" / "dvr" / "schemas" / "subtitle.json"


def _schemas() -> dict:
    return json.loads(SCHEMA_PATH.read_text())


# ---------- timestamp helpers ----------

@pytest.mark.parametrize("ts,expected", [
    ("00:00:00,000", 0),
    ("00:00:01,500", 1500),
    ("00:01:00,000", 60_000),
    ("01:00:00,000", 3_600_000),
    ("00:00:00.000", 0),       # tolerate dot in SRT
])
def test_parse_srt_ts_ok(ts: str, expected: int) -> None:
    assert sub._parse_srt_ts(ts) == expected


@pytest.mark.parametrize("bad", ["x", "00:00:00", "00:00:00:000", ""])
def test_parse_srt_ts_invalid(bad: str) -> None:
    with pytest.raises(sub.SubtitleParseError):
        sub._parse_srt_ts(bad)


@pytest.mark.parametrize("ts,expected", [
    ("00:00:00.000", 0),
    ("00:00.500", 500),       # no hour part
    ("01:23:45.678", 5_025_678),
])
def test_parse_vtt_ts_ok(ts: str, expected: int) -> None:
    assert sub._parse_vtt_ts(ts) == expected


def test_format_srt_and_vtt_ts() -> None:
    assert sub._format_srt_ts(3_661_234) == "01:01:01,234"
    assert sub._format_vtt_ts(3_661_234) == "01:01:01.234"


# ---------- detect_format ----------

@pytest.mark.parametrize("path,expected", [
    ("a.srt", "srt"), ("foo.SRT", "srt"),
    ("a.vtt", "vtt"), ("foo.VTT", "vtt"),
])
def test_detect_format_ok(path: str, expected: str) -> None:
    assert sub.detect_format(path) == expected


@pytest.mark.parametrize("path", ["a.ass", "a.ssa", "a.fcpxml", "a.txt", "a"])
def test_detect_format_unsupported(path: str) -> None:
    with pytest.raises(sub.UnsupportedSubtitleFormat):
        sub.detect_format(path)


# ---------- parse_srt ----------

SRT_TWO_CUES = """1
00:00:01,000 --> 00:00:04,000
Hello world

2
00:00:05,000 --> 00:00:09,500
Second line
spans two
"""


def test_parse_srt_two_cues() -> None:
    cues = sub.parse_srt(SRT_TWO_CUES)
    assert len(cues) == 2
    assert cues[0] == sub.SubtitleCue(start_ms=1000, end_ms=4000, text="Hello world", index=1)
    assert cues[1].text == "Second line\nspans two"
    assert cues[1].index == 2


def test_parse_srt_missing_arrow_raises() -> None:
    with pytest.raises(sub.SubtitleParseError):
        sub.parse_srt("1\n00:00:01,000 00:00:02,000\nbad")


def test_parse_srt_handles_crlf_and_extra_blank_lines() -> None:
    raw = SRT_TWO_CUES.replace("\n", "\r\n").replace("\r\n\r\n", "\r\n\r\n\r\n")
    cues = sub.parse_srt(raw)
    assert len(cues) == 2


# ---------- parse_vtt ----------

VTT_TWO_CUES = """WEBVTT

00:00:01.000 --> 00:00:04.000
Hello world

NOTE this is a comment

intro
00:00:05.000 --> 00:00:09.500 align:start
Second line
"""


def test_parse_vtt_two_cues_with_note_and_identifier() -> None:
    cues = sub.parse_vtt(VTT_TWO_CUES)
    assert len(cues) == 2
    assert cues[0].start_ms == 1000
    assert cues[1].text == "Second line"


# ---------- round-trip ----------

def test_srt_round_trip() -> None:
    cues_in = sub.parse_srt(SRT_TWO_CUES)
    text = sub.dump_srt(cues_in)
    cues_out = sub.parse_srt(text)
    assert [c.start_ms for c in cues_in] == [c.start_ms for c in cues_out]
    assert [c.end_ms for c in cues_in] == [c.end_ms for c in cues_out]
    assert [c.text for c in cues_in] == [c.text for c in cues_out]


def test_vtt_round_trip() -> None:
    cues_in = sub.parse_vtt(VTT_TWO_CUES)
    text = sub.dump_vtt(cues_in)
    cues_out = sub.parse_vtt(text)
    assert [(c.start_ms, c.end_ms, c.text) for c in cues_in] == [
        (c.start_ms, c.end_ms, c.text) for c in cues_out
    ]


# ---------- load/save IO ----------

def test_load_save_srt(tmp_path: Path) -> None:
    p = tmp_path / "x.srt"
    p.write_text(SRT_TWO_CUES, encoding="utf-8")
    cues = sub.load(p)
    out = tmp_path / "y.srt"
    sub.save(cues, out)
    assert sub.load(out) == cues


def test_save_creates_parent_dir(tmp_path: Path) -> None:
    cues = [sub.SubtitleCue(0, 1000, "hi")]
    sub.save(cues, tmp_path / "nested" / "deep" / "x.vtt")
    assert (tmp_path / "nested" / "deep" / "x.vtt").exists()


# ---------- command layer ----------

@pytest.fixture
def ready(fake_client):
    proj_cmd.new_project(fake_client, "demo")
    tl_cmd.new_timeline(fake_client, "Main")
    return fake_client


def test_import_subtitle_dry_run(ready, tmp_path: Path) -> None:
    f = tmp_path / "x.srt"
    f.write_text(SRT_TWO_CUES, encoding="utf-8")
    out = sub_cmd.import_subtitle(ready, str(f), dry_run=True)
    assert out["dryRun"] is True
    assert out["planned"][0]["action"] == "subtitle.import"
    assert out["planned"][0]["cuesPlanned"] == 2
    jsonschema.validate(out, _schemas()["$defs"]["DryRun"])


def test_import_subtitle_happy_path(ready, tmp_path: Path, fake_resolve) -> None:
    f = tmp_path / "x.srt"
    f.write_text(SRT_TWO_CUES, encoding="utf-8")
    out = sub_cmd.import_subtitle(ready, str(f))
    assert out["ok"] is True
    assert out["format"] == "srt"
    assert out["cuesImported"] == 2
    jsonschema.validate(out, _schemas()["$defs"]["ImportResult"])
    # subtitle clip landed on subtitle track 1 of the current timeline
    proj = fake_resolve.GetProjectManager().GetCurrentProject()
    tl = proj.GetCurrentTimeline()
    items = tl.GetItemListInTrack("subtitle", 1)
    assert len(items) == 1


def test_import_unsupported_format_raises(ready, tmp_path: Path) -> None:
    f = tmp_path / "x.ass"
    f.write_text("dummy", encoding="utf-8")
    with pytest.raises(ValidationError) as exc:
        sub_cmd.import_subtitle(ready, str(f))
    assert exc.value.hint is not None
    assert ".srt" in exc.value.hint and ".vtt" in exc.value.hint


def test_import_missing_file_raises(ready) -> None:
    with pytest.raises(ValidationError):
        sub_cmd.import_subtitle(ready, "/path/that/does/not/exist.srt")


def test_import_empty_file_raises(ready, tmp_path: Path) -> None:
    f = tmp_path / "empty.srt"
    f.write_text("", encoding="utf-8")
    with pytest.raises(ValidationError) as exc:
        sub_cmd.import_subtitle(ready, str(f))
    assert "no cues" in str(exc.value)


def test_import_without_project_raises(fake_client, tmp_path: Path) -> None:
    f = tmp_path / "x.srt"
    f.write_text(SRT_TWO_CUES, encoding="utf-8")
    with pytest.raises(ValidationError):
        sub_cmd.import_subtitle(fake_client, str(f))


def test_export_subtitle_writes_file(ready, tmp_path: Path, fake_resolve) -> None:
    # First import to seed the subtitle track
    src = tmp_path / "in.srt"
    src.write_text(SRT_TWO_CUES, encoding="utf-8")
    sub_cmd.import_subtitle(ready, str(src))
    # Now export to vtt
    dst = tmp_path / "out.vtt"
    out = sub_cmd.export_subtitle(ready, output=str(dst))
    assert out["ok"] is True
    assert out["format"] == "vtt"
    assert out["cuesExported"] == 1   # one media clip => one cue (FakeMediaPool collapses cues to a clip)
    assert dst.exists()
    jsonschema.validate(out, _schemas()["$defs"]["ExportResult"])


def test_export_unsupported_format_raises(ready, tmp_path: Path) -> None:
    with pytest.raises(ValidationError):
        sub_cmd.export_subtitle(ready, output=str(tmp_path / "x.ass"))


def test_export_no_subtitles_raises(ready, tmp_path: Path) -> None:
    with pytest.raises(ValidationError) as exc:
        sub_cmd.export_subtitle(ready, output=str(tmp_path / "x.srt"))
    assert "no subtitle items" in str(exc.value)


def test_export_dry_run(ready, tmp_path: Path) -> None:
    src = tmp_path / "in.srt"
    src.write_text(SRT_TWO_CUES, encoding="utf-8")
    sub_cmd.import_subtitle(ready, str(src))
    out = sub_cmd.export_subtitle(ready, output=str(tmp_path / "out.srt"), dry_run=True)
    assert out["dryRun"] is True
    assert out["planned"][0]["action"] == "subtitle.export"
    jsonschema.validate(out, _schemas()["$defs"]["DryRun"])
