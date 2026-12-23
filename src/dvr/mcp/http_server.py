"""MCP HTTP / SSE transport — wraps the same tool registry as the stdio server,
served over HTTP with bearer-token authentication.

Endpoints (defined by `mcp.server.sse.SseServerTransport`):

- `GET  /sse`        — open an SSE stream; the MCP session lives on this.
- `POST /messages/?session_id=…` — client posts MCP messages here.

On top of those, this module adds:

- A per-process random bearer token, printed to stdout on the very first
  line so the launcher can capture it. Every request must carry
  `Authorization: Bearer <token>`.
- A `Host` warning if the user explicitly binds 0.0.0.0.
- A `/health` endpoint that returns `{"ok": true}` (auth still required).
"""
from __future__ import annotations

import secrets
import sys
from typing import Callable, Optional

import uvicorn
from mcp.server.sse import SseServerTransport
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route

from ..resolve import ResolveClient
from .server import build_server

DEFAULT_PORT = 50421
DEFAULT_HOST = "127.0.0.1"


def new_token() -> str:
    """A fresh URL-safe token. Defined separately so tests can monkeypatch it."""
    return secrets.token_urlsafe(32)


class BearerAuthMiddleware(BaseHTTPMiddleware):
    """Enforces `Authorization: Bearer <token>` on every request."""

    def __init__(self, app, expected_token: str) -> None:
        super().__init__(app)
        self._expected = expected_token

    async def dispatch(self, request: Request, call_next):
        header = request.headers.get("authorization", "")
        if not header.startswith("Bearer ") or header[len("Bearer "):] != self._expected:
            return JSONResponse(
                {"error": "unauthorized", "errorCode": "unauthorized"},
                status_code=401,
            )
        return await call_next(request)


def build_app(
    *,
    token: str,
    client_factory: Optional[Callable[[], ResolveClient]] = None,
) -> Starlette:
    """Returns a Starlette ASGI app gated by the given bearer token."""
    transport = SseServerTransport("/messages/")
    server = build_server(client_factory=client_factory)

    async def handle_sse(request: Request):
        async with transport.connect_sse(
            request.scope, request.receive, request._send
        ) as streams:
            await server.run(streams[0], streams[1], server.create_initialization_options())

    async def health(_request: Request):
        return JSONResponse({"ok": True})

    return Starlette(
        debug=False,
        routes=[
            Route("/sse", endpoint=handle_sse),
            Route("/health", endpoint=health),
            Mount("/messages/", app=transport.handle_post_message),
        ],
        middleware=[Middleware(BearerAuthMiddleware, expected_token=token)],
    )


def serve_http(
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    token: Optional[str] = None,
    print_banner: bool = True,
) -> None:
    """Start the HTTP/SSE MCP server. Blocks until the process is killed."""
    if token is None:
        token = new_token()

    if print_banner:
        sys.stdout.write(f"dvr mcp http transport — bearer token: {token}\n")
        sys.stdout.flush()
        if host != "127.0.0.1" and host != "localhost":
            sys.stderr.write(
                f"SECURITY WARNING: binding to {host}. Anyone on the network can reach "
                "this server if they know the token.\n"
            )
            sys.stderr.flush()

    app = build_app(token=token)
    uvicorn.run(app, host=host, port=port, log_level="warning")
