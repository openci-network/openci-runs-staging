"""V3 AC4/AC5/AC6/AC7 — config.toml loader, sources, show/init."""
from __future__ import annotations

import json
from pathlib import Path

import jsonschema
import pytest

from dvr import config as cfg
from dvr.commands import config as config_cmd
from dvr.errors import ValidationError

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "src" / "dvr" / "schemas" / "config.json"


def _schemas() -> dict:
    return json.loads(SCHEMA_PATH.read_text())


@pytest.fixture
def isolated_home(monkeypatch, tmp_path: Path) -> Path:
    """Point DVR_HOME at a temp dir so loader uses a fresh `~/.dvr`."""
    home = tmp_path / "dvr_home"
    home.mkdir()
    monkeypatch.setenv("DVR_HOME", str(home))
    return home


@pytest.fixture
def isolated_cwd(monkeypatch, tmp_path: Path) -> Path:
    """Change cwd to a temp dir so project-local config lookups are isolated."""
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.chdir(project)
    return project


# ---------- defaults ----------

def test_builtin_defaults_when_nothing_exists(isolated_home: Path, isolated_cwd: Path) -> None:
    loaded = cfg.load_config()
    assert loaded.get("defaults", "marker_color") == "Blue"
    assert loaded.get("defaults", "marker_duration") == 1
    assert loaded.source_of("defaults", "marker_color") == "builtin"
    assert loaded.file_exists == {"user": False, "project": False}


def test_user_layer_overrides_builtin(isolated_home: Path, isolated_cwd: Path) -> None:
    user_cfg = isolated_home / "config.toml"
    user_cfg.write_text('[defaults]\nmarker_color = "Red"\n', encoding="utf-8")
    loaded = cfg.load_config()
    assert loaded.get("defaults", "marker_color") == "Red"
    assert loaded.source_of("defaults", "marker_color") == "user"


def test_project_layer_overrides_user(isolated_home: Path, isolated_cwd: Path) -> None:
    (isolated_home / "config.toml").write_text(
        '[defaults]\nmarker_color = "Red"\nbin = "FromUser"\n', encoding="utf-8"
    )
    (isolated_cwd / ".dvr").mkdir()
    (isolated_cwd / ".dvr" / "config.toml").write_text(
        '[defaults]\nmarker_color = "Green"\n', encoding="utf-8"
    )
    loaded = cfg.load_config()
    assert loaded.get("defaults", "marker_color") == "Green"
    assert loaded.source_of("defaults", "marker_color") == "project"
    # bin only set in user layer; should still surface
    assert loaded.get("defaults", "bin") == "FromUser"
    assert loaded.source_of("defaults", "bin") == "user"


def test_cli_overrides_everything(isolated_home: Path, isolated_cwd: Path) -> None:
    (isolated_cwd / ".dvr").mkdir()
    (isolated_cwd / ".dvr" / "config.toml").write_text(
        '[defaults]\nmarker_color = "Green"\n', encoding="utf-8"
    )
    loaded = cfg.load_config(cli_overrides={"defaults": {"marker_color": "Yellow"}})
    assert loaded.get("defaults", "marker_color") == "Yellow"
    assert loaded.source_of("defaults", "marker_color") == "cli"


# ---------- default_for ----------

def test_default_for_returns_cli_override_when_present(isolated_home, isolated_cwd) -> None:
    assert cfg.default_for("defaults", "marker_color", override="Red") == "Red"


def test_default_for_falls_back_to_config(isolated_home: Path, isolated_cwd: Path) -> None:
    (isolated_home / "config.toml").write_text(
        '[defaults]\npreset = "MyPreset"\n', encoding="utf-8"
    )
    assert cfg.default_for("defaults", "preset", override=None) == "MyPreset"


# ---------- error path ----------

def test_malformed_toml_raises(isolated_home: Path, isolated_cwd: Path) -> None:
    (isolated_home / "config.toml").write_text("not = valid = toml = !!", encoding="utf-8")
    with pytest.raises(cfg.ConfigError):
        cfg.load_config()


# ---------- show command ----------

def test_show_returns_schema_valid_payload(isolated_home: Path, isolated_cwd: Path) -> None:
    out = config_cmd.show_config()
    jsonschema.validate(out, _schemas()["$defs"]["ShowResult"])
    assert out["files"]["user"]["exists"] is False
    assert out["files"]["project"]["exists"] is False
    assert out["effective"]["defaults"]["marker_color"] == "Blue"
    assert out["sources"]["defaults.marker_color"] == "builtin"


# ---------- init command ----------

def test_init_writes_sample(isolated_home: Path, isolated_cwd: Path) -> None:
    out = config_cmd.init_config()
    jsonschema.validate(out, _schemas()["$defs"]["InitResult"])
    target = isolated_cwd / ".dvr" / "config.toml"
    assert target.exists()
    assert "marker_color" in target.read_text()
    # sample is loadable as TOML and merges cleanly
    loaded = cfg.load_config()
    assert loaded.file_exists["project"] is True


def test_init_refuses_overwrite_without_force(isolated_home: Path, isolated_cwd: Path) -> None:
    config_cmd.init_config()
    with pytest.raises(ValidationError):
        config_cmd.init_config()


def test_init_force_overwrites(isolated_home: Path, isolated_cwd: Path) -> None:
    config_cmd.init_config()
    config_cmd.init_config(force=True)
    target = isolated_cwd / ".dvr" / "config.toml"
    assert target.exists()


# ---------- render submit integration with config default preset ----------

def test_render_submit_uses_config_default_preset(isolated_home: Path, isolated_cwd: Path, fake_client) -> None:
    from dvr.commands import project as proj_cmd
    from dvr.commands import render
    from dvr.jobs.store import JobStore

    (isolated_home / "config.toml").write_text(
        '[defaults]\npreset = "H.264 Master"\n', encoding="utf-8"
    )
    proj_cmd.new_project(fake_client, "demo")
    store = JobStore(path=isolated_cwd / "jobs.json")

    # The pure function still requires explicit preset; the CLI layer reads
    # config.default_for. Test that helper directly here.
    assert cfg.default_for("defaults", "preset", override=None) == "H.264 Master"

    out = render.submit_render(
        fake_client,
        preset=cfg.default_for("defaults", "preset"),
        output="/tmp/x.mp4",
        store=store,
    )
    assert out["preset"] == "H.264 Master"
