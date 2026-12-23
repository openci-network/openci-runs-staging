"""V3 AC8/AC9/AC10/AC11/AC12 — MCP HTTP transport + bearer token auth."""
from __future__ import annotations

import sys

import pytest
from starlette.testclient import TestClient

from dvr.mcp import http_server


# ---------- token generation ----------

def test_new_token_is_url_safe_and_long_enough() -> None:
    t = http_server.new_token()
    assert isinstance(t, str)
    assert len(t) >= 32
    # token_urlsafe alphabet
    assert all(c.isalnum() or c in "-_" for c in t)


def test_tokens_are_unique() -> None:
    assert http_server.new_token() != http_server.new_token()


# ---------- auth middleware ----------

@pytest.fixture
def fake_client_factory(fake_client):
    return lambda: fake_client


@pytest.fixture
def app(fake_client_factory):
    return http_server.build_app(token="test-token-123", client_factory=fake_client_factory)


def test_health_endpoint_requires_auth(app) -> None:
    with TestClient(app) as client:
        r = client.get("/health")
        assert r.status_code == 401
        assert r.json()["error"] == "unauthorized"
        assert r.json()["errorCode"] == "unauthorized"


def test_health_endpoint_returns_ok_with_correct_bearer(app) -> None:
    with TestClient(app) as client:
        r = client.get("/health", headers={"Authorization": "Bearer test-token-123"})
        assert r.status_code == 200
        assert r.json() == {"ok": True}


def test_wrong_token_rejected(app) -> None:
    with TestClient(app) as client:
        r = client.get("/health", headers={"Authorization": "Bearer wrong-token"})
        assert r.status_code == 401


def test_non_bearer_scheme_rejected(app) -> None:
    with TestClient(app) as client:
        r = client.get("/health", headers={"Authorization": "Basic test-token-123"})
        assert r.status_code == 401


def test_missing_authorization_header_rejected(app) -> None:
    with TestClient(app) as client:
        r = client.get("/health")
        assert r.status_code == 401


def test_sse_endpoint_requires_auth(app) -> None:
    with TestClient(app) as client:
        # GET /sse without auth → 401 (no stream upgrade attempt)
        r = client.get("/sse")
        assert r.status_code == 401


# ---------- 0.0.0.0 warning ----------

def test_serve_http_prints_token_to_stdout(monkeypatch, capsys) -> None:
    """serve_http with print_banner=True writes the token to stdout once."""
    monkeypatch.setattr(
        "dvr.mcp.http_server.uvicorn.run",
        lambda *a, **kw: None,  # don't actually run
    )
    http_server.serve_http(token="fixed-token-abc", host="127.0.0.1", port=50421)
    captured = capsys.readouterr()
    assert "fixed-token-abc" in captured.out
    assert "SECURITY WARNING" not in captured.err


def test_serve_http_warns_on_public_bind(monkeypatch, capsys) -> None:
    monkeypatch.setattr(
        "dvr.mcp.http_server.uvicorn.run",
        lambda *a, **kw: None,
    )
    http_server.serve_http(token="t", host="0.0.0.0", port=50421)
    captured = capsys.readouterr()
    assert "SECURITY WARNING" in captured.err
    assert "0.0.0.0" in captured.err


def test_serve_http_auto_generates_token_when_omitted(monkeypatch, capsys) -> None:
    monkeypatch.setattr(
        "dvr.mcp.http_server.uvicorn.run",
        lambda *a, **kw: None,
    )
    monkeypatch.setattr(
        "dvr.mcp.http_server.new_token",
        lambda: "auto-generated-token",
    )
    http_server.serve_http(host="127.0.0.1", port=50421)
    captured = capsys.readouterr()
    assert "auto-generated-token" in captured.out
