"""User and project configuration loaded from TOML.

Precedence (highest wins):

  1. CLI flag (handled per-command; not in this module)
  2. project-local `<cwd>/.dvr/config.toml`
  3. user-global `~/.dvr/config.toml`
  4. built-in defaults (`BUILTIN_DEFAULTS`)

Reading is best-effort: missing files are not errors, malformed TOML raises
ConfigError with a helpful hint.
"""
from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Mapping

# tomllib is stdlib on py3.11+. py3.10 falls back to the tomli backport,
# declared as a conditional dependency in pyproject.toml.
if sys.version_info >= (3, 11):
    import tomllib  # type: ignore[import-not-found]
else:  # pragma: no cover - exercised only on py3.10 CI
    import tomli as tomllib  # type: ignore[import-not-found]


# ---------- defaults ----------

BUILTIN_DEFAULTS: dict[str, Any] = {
    "defaults": {
        "output_format": None,        # None → respect TTY / DVR_OUTPUT
        "bin": None,                  # None → current bin
        "preset": None,               # None → no implicit preset
        "marker_color": "Blue",
        "marker_duration": 1,
    }
}


SourceLayer = Literal["cli", "project", "user", "builtin"]


class ConfigError(Exception):
    """Raised for malformed config files (parse errors, type errors)."""


# ---------- paths ----------

def user_config_path() -> Path:
    base = Path(os.environ.get("DVR_HOME", str(Path.home() / ".dvr")))
    return base / "config.toml"


def project_config_path(cwd: Path | None = None) -> Path:
    return (cwd or Path.cwd()) / ".dvr" / "config.toml"


# ---------- load / merge ----------

@dataclass
class LoadedConfig:
    """The fully merged config, plus an exact source map for every field."""

    effective: dict[str, Any] = field(default_factory=dict)
    sources: dict[str, SourceLayer] = field(default_factory=dict)
    files: dict[str, dict[str, Any]] = field(
        default_factory=lambda: {"user": {}, "project": {}, "cli": {}}
    )
    file_exists: dict[str, bool] = field(
        default_factory=lambda: {"user": False, "project": False}
    )

    def get(self, section: str, key: str, default: Any = None) -> Any:
        return self.effective.get(section, {}).get(key, default)

    def source_of(self, section: str, key: str) -> SourceLayer:
        return self.sources.get(f"{section}.{key}", "builtin")


def _read_toml(path: Path) -> dict[str, Any]:
    try:
        with path.open("rb") as fh:
            return tomllib.load(fh)
    except FileNotFoundError:
        return {}
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"failed to parse {path}: {exc}") from exc


def load_config(
    *,
    user_path: Path | None = None,
    project_path: Path | None = None,
    cli_overrides: Mapping[str, Any] | None = None,
) -> LoadedConfig:
    """Resolve config with the documented precedence and remember each field's source.

    `cli_overrides` should be a `{"section": {"key": value}}`-shaped dict.
    """
    user_path = user_path or user_config_path()
    project_path = project_path or project_config_path()

    user_data = _read_toml(user_path)
    project_data = _read_toml(project_path)
    cli_data = dict(cli_overrides or {})

    loaded = LoadedConfig(
        files={"user": user_data, "project": project_data, "cli": cli_data},
        file_exists={"user": user_path.exists(), "project": project_path.exists()},
    )

    # Merge in order builtin → user → project → cli; later wins, track who wrote.
    for layer, data in (
        ("builtin", BUILTIN_DEFAULTS),
        ("user", user_data),
        ("project", project_data),
        ("cli", cli_data),
    ):
        for section, fields in (data or {}).items():
            if not isinstance(fields, dict):
                continue
            sect = loaded.effective.setdefault(section, {})
            for key, value in fields.items():
                sect[key] = value
                loaded.sources[f"{section}.{key}"] = layer  # type: ignore[assignment]

    return loaded


# ---------- helpers used by other modules ----------

def default_for(section: str, key: str, *, override: Any = None) -> Any:
    """One-shot default resolution.

    Commands call this like:
        preset = default_for("defaults", "preset", override=cli_preset)
    If `override` is not None, returns it (CLI flag wins). Otherwise looks
    through project → user → builtin layers.
    """
    if override is not None:
        return override
    return load_config().get(section, key)


# ---------- init template ----------

SAMPLE_TOML = """\
# davinci-resolve-cli — user / project config
#
# Field precedence (highest wins):
#   1. CLI flag
#   2. <cwd>/.dvr/config.toml   (commit this to your repo)
#   3. ~/.dvr/config.toml       (your personal defaults)
#   4. built-in defaults
#
# Run `dvr config show` to see which layer each effective value came from.

[defaults]
# Default --format for commands that print structured output.
# One of "table" / "json" / "yaml", or omit to respect TTY autodetection / DVR_OUTPUT.
# output_format = "json"

# Default --bin for media import / media list. Omit to operate on the current bin.
# bin = "Master"

# Default --preset for render submit. Omit to require an explicit --preset.
# preset = "H.264 Master"

# Default --color and --duration for timeline marker add.
marker_color = "Blue"
marker_duration = 1
"""


def write_sample(path: Path | None = None, *, force: bool = False) -> Path:
    """Write SAMPLE_TOML to `path` (default: <cwd>/.dvr/config.toml). Returns the path."""
    target = path or project_config_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and not force:
        raise ConfigError(
            f"{target} already exists. Use force=True (or `--force` on the CLI) to overwrite."
        )
    target.write_text(SAMPLE_TOML, encoding="utf-8")
    return target
