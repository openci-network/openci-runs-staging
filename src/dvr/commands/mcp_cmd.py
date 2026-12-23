"""`dvr mcp` — start a stdio MCP server (default) or an HTTP/SSE server (`--http`)."""
from __future__ import annotations

import typer

from ..mcp.server import serve_stdio

app = typer.Typer(help="MCP server. Default stdio; pass --http for HTTP/SSE transport.")


@app.callback(invoke_without_command=True)
def mcp_serve(
    http: bool = typer.Option(False, "--http", help="Serve over HTTP/SSE instead of stdio."),
    port: int = typer.Option(50421, "--port", help="HTTP port (only with --http)."),
    host: str = typer.Option(
        "127.0.0.1",
        "--host",
        help="Bind host (only with --http). Use 0.0.0.0 for remote access — warning will be printed.",
    ),
) -> None:
    """Start the MCP server.

    Default transport is stdio (each command instance hosts one client; auth-less
    because stdio is implicitly local-trust). Pass `--http` to start an HTTP/SSE
    server gated by a per-process bearer token printed once to stdout.
    """
    if http:
        from ..mcp.http_server import serve_http
        serve_http(host=host, port=port)
    else:
        serve_stdio()
