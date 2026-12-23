"""`dvr config show / init` — surface the configuration system to users."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import typer

from .. import config as cfg
from ..errors import ValidationError
from ..output import emit, resolve_format

app = typer.Typer(help="Read and initialize dvr's TOML configuration files.")


def show_config() -> dict[str, Any]:
    user_path = cfg.user_config_path()
    project_path = cfg.project_config_path()
    loaded = cfg.load_config(user_path=user_path, project_path=project_path)
    return {
        "effective": loaded.effective,
        "sources": loaded.sources,
        "files": {
            "user": {"path": str(user_path), "exists": loaded.file_exists["user"]},
            "project": {"path": str(project_path), "exists": loaded.file_exists["project"]},
        },
    }


def init_config(*, force: bool = False, path: Optional[Path] = None) -> dict[str, Any]:
    target = path or cfg.project_config_path()
    if target.exists() and not force:
        raise ValidationError(
            f"{target} already exists",
            hint="Pass --force to overwrite, or edit the existing file by hand.",
        )
    written = cfg.write_sample(target, force=True)
    return {"ok": True, "path": str(written), "wrote": True}


@app.command("show")
def cli_show(fmt: Optional[str] = typer.Option(None, "--format", "-f")) -> None:
    """Print the effective config and where each value came from."""
    emit(show_config(), resolve_format(fmt))


@app.command("init")
def cli_init(
    force: bool = typer.Option(False, "--force", help="Overwrite existing file"),
    fmt: Optional[str] = typer.Option(None, "--format", "-f"),
) -> None:
    """Write a commented sample config to ./.dvr/config.toml."""
    emit(init_config(force=force), resolve_format(fmt))
