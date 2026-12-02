"""Tests for the standalone Horrible Interp FastAPI app and model-chat streaming."""

from __future__ import annotations

import json
from typing import Any

from fastapi.testclient import TestClient

from backend import origins
from backend.interp_app import app
from backend.modules.agent import providers as P


def test_interp_app_health_and_module_scope(monkeypatch) -> None:
    monkeypatch.setenv("HORRIBLE_APP_PROFILE", "interp")
    with TestClient(app) as client:
        health = client.get("/api/health")
        assert health.status_code == 200
        body = health.json()
        assert body["status"] == "ok"
        assert body["app"] == "horrible-interp"
        assert body["profile"] == "interp"

        # Included standalone IDE surfaces
        assert client.get("/api/interp/library/catalog").status_code == 200
        assert client.get("/api/llamacpp/models").status_code == 200
        assert client.get("/api/browser/engine").status_code == 200
        assert client.get("/api/agent/roster").status_code == 200

        # Excluded dashboard consumer/gaming surfaces
        assert client.get("/api/games/catalog").status_code == 404
        assert client.get("/api/clubhouse/status").status_code == 404
        assert client.get("/api/hassault/maps").status_code == 404


def test_interp_origins_allow_standalone_desktop_and_vite() -> None:
    assert "app://horrible-interp" in origins.UI_ORIGINS
    assert "http://localhost:5174" in origins.UI_ORIGINS
    assert origins.ws_origin_allowed("app://horrible-interp", "127.0.0.1:8010")
    assert origins.ws_origin_allowed("http://localhost:5174", "127.0.0.1:8010")


def test_model_chat_stream_normalizes_think_tags_and_meta(monkeypatch) -> None:
    async def fake_chat_stream(
        client: Any,
        info: P.ProviderInfo,
        endpoint: str,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        on_delta: P.DeltaSink,
        temperature: float | None = None,
        tool_choice: str | None = None,
        context_size: int | None = None,
        max_tokens: int | None = None,
        top_p: float | None = None,
    ) -> P.ChatResult:
        extractor = P.ThinkingExtractor(on_delta)
        for chunk in ("<think>check", " layer 12</think>", "Final answer."):
            await extractor.feed_content(chunk)
        reasoning, content = await extractor.flush()
        return P.ChatResult(
            assistant_message={
                "role": "assistant",
                "content": content,
                "reasoning_content": reasoning,
            },
            tool_calls=[],
            content=content,
            usage=P.Usage(tokens_in=12, tokens_out=8),
        )

    monkeypatch.setattr(P, "chat_stream", fake_chat_stream)

    with TestClient(app) as client:
        res = client.post(
            "/api/agent/model-chat/stream",
            json={
                "provider": "ollama",
                "model": "qwen3:0.6b",
                "messages": [{"role": "user", "content": "Hello"}],
                "thinking": True,
                "top_logprobs": 0,
            },
        )
    assert res.status_code == 200
    events = [json.loads(line) for line in res.text.strip().splitlines() if line]
    reasoning_text = "".join(e["delta"] for e in events if e.get("type") == "reasoning")
    content_text = "".join(e["delta"] for e in events if e.get("type") == "content")
    meta = [e for e in events if e.get("type") == "meta"]

    assert reasoning_text == "check layer 12"
    assert content_text == "Final answer."
    assert len(meta) == 1
    assert meta[0]["promptTokens"] == 12
    assert meta[0]["completionTokens"] == 8


def test_model_chat_stream_rejects_unknown_provider() -> None:
    with TestClient(app) as client:
        res = client.post(
            "/api/agent/model-chat/stream",
            json={
                "provider": "not-a-provider",
                "model": "x",
                "messages": [{"role": "user", "content": "hi"}],
            },
        )
    assert res.status_code == 422
