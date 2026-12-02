"""Direct, un-prompted multi-provider chat streaming for the Model Chat & Arena view.

Unlike the agent orchestrator loop, this module sends the user's messages verbatim
(no orchestrator system prompt, no tool schemas) to any configured provider
(`llamacpp`, `unsloth`, `ollama`, `lmstudio`, `vllm`, or hosted APIs), normalizing
`<think>` / `reasoning_content` streams, token logprobs (on OpenAI-dialect servers),
and timing metrics (`ttftMs`, `thinkingMs`, `tokensPerSecond`) into NDJSON lines.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections.abc import AsyncIterator
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from backend.modules.agent import providers as P
from backend.modules.telemetry.instrument import instrumented_client, tee_stream


class ModelChatMessage(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str


class ModelChatStreamRequest(BaseModel):
    provider: str
    model: str
    messages: list[ModelChatMessage]
    endpoint: str | None = None
    temperature: float | None = 0.7
    top_p: float | None = 0.95
    max_tokens: int | None = 2048
    thinking: bool = True
    top_logprobs: int = Field(default=0, ge=0, le=20)


def _ndjson(payload: dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False) + "\n"


def _parse_openai_logprobs(choice: dict[str, Any]) -> list[dict[str, Any]]:
    lp = choice.get("logprobs")
    if not isinstance(lp, dict):
        return []
    items = lp.get("content")
    if not isinstance(items, list):
        return []
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        tok = str(item.get("token") or "")
        logp = float(item.get("logprob") or 0.0)
        top_raw = item.get("top_logprobs") or []
        top: list[dict[str, Any]] = []
        if isinstance(top_raw, list):
            for alt in top_raw:
                if not isinstance(alt, dict):
                    continue
                alt_lp = float(alt.get("logprob") or 0.0)
                top.append(
                    {
                        "token": str(alt.get("token") or ""),
                        "logprob": alt_lp,
                        "prob": math.exp(alt_lp) if alt_lp > -50 else 0.0,
                    }
                )
        out.append(
            {
                "token": tok,
                "logprob": logp,
                "prob": math.exp(logp) if logp > -50 else 0.0,
                "top": top,
            }
        )
    return out


async def _stream_openai_with_logprobs(
    client: httpx.AsyncClient,
    info: P.ProviderInfo,
    endpoint: str,
    req: ModelChatStreamRequest,
    queue: asyncio.Queue[dict[str, Any] | None],
) -> dict[str, Any]:
    """OpenAI-compatible SSE stream requesting per-token top-K logprobs."""
    url = f"{endpoint.rstrip('/')}/v1/chat/completions"
    headers = P.auth_headers(info) or None
    payload: dict[str, Any] = {
        "model": req.model,
        "messages": [m.model_dump() for m in req.messages],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if req.temperature is not None:
        payload["temperature"] = req.temperature
    if req.top_p is not None:
        payload["top_p"] = req.top_p
    if req.max_tokens is not None:
        payload["max_tokens"] = req.max_tokens
    if req.top_logprobs > 0:
        payload["logprobs"] = True
        payload["top_logprobs"] = req.top_logprobs

    async def on_delta(reasoning: str, content: str) -> None:
        if reasoning:
            await queue.put({"type": "reasoning", "delta": reasoning})
        if content:
            await queue.put({"type": "content", "delta": content})

    extractor = P.ThinkingExtractor(on_delta)
    usage = P.Usage()

    async def run_once(body: dict[str, Any]) -> None:
        nonlocal usage
        async with client.stream("POST", url, json=body, headers=headers) as res:
            if res.status_code == 400 and (
                "logprobs" in body or "stream_options" in body
            ):
                err_text = (await res.aread()).decode(errors="replace")
                retried = dict(body)
                if "logprobs" in err_text.lower() or "top_logprobs" in err_text.lower():
                    retried.pop("logprobs", None)
                    retried.pop("top_logprobs", None)
                    await run_once(retried)
                    return
                if "stream_options" in err_text.lower():
                    retried.pop("stream_options", None)
                    await run_once(retried)
                    return
                P.raise_for_status_with_body(res, err_text)
            if res.status_code >= 400:
                err_text = (await res.aread()).decode(errors="replace")
                P.raise_for_status_with_body(res, err_text)
            async for line in tee_stream(res, res.aiter_lines()):
                if not line or not line.startswith("data:"):
                    continue
                data = line[len("data:") :].strip()
                if data == "[DONE]":
                    break
                frame = json.loads(data)
                if isinstance(frame, dict) and frame.get("error"):
                    detail = frame["error"]
                    msg = (
                        detail.get("message")
                        if isinstance(detail, dict)
                        else str(detail)
                    ) or "the provider reported an error mid-stream"
                    raise P.ProviderStreamError(msg)
                if frame.get("usage"):
                    usage = P._usage_from_openai(frame["usage"])
                choice = (frame.get("choices") or [{}])[0]
                delta = choice.get("delta") or {}
                reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                content = delta.get("content")
                toks = _parse_openai_logprobs(choice)
                if toks:
                    await queue.put({"type": "logprobs", "tokens": toks})
                if reasoning and req.thinking:
                    await extractor.feed_reasoning(reasoning)
                if content:
                    if req.thinking:
                        await extractor.feed_content(content)
                    else:
                        await on_delta("", content)

    await run_once(payload)
    if req.thinking:
        await extractor.flush()
    return {
        "promptTokens": usage.tokens_in,
        "completionTokens": usage.tokens_out,
    }


async def stream_model_chat(
    req: ModelChatStreamRequest, endpoint: str
) -> AsyncIterator[str]:
    """Stream normalized NDJSON events (`reasoning`, `content`, `logprobs`, `meta`, `error`)."""
    info = P.provider_for(req.provider)
    queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
    t0 = time.perf_counter()
    first_token_at: float | None = None
    first_reason_at: float | None = None
    last_reason_at: float | None = None
    approx_tokens = 0
    usage_meta: dict[str, Any] = {}
    stream_error: str | None = None

    async def on_delta(reasoning: str, content: str) -> None:
        if reasoning and req.thinking:
            await queue.put({"type": "reasoning", "delta": reasoning})
        if content:
            await queue.put({"type": "content", "delta": content})

    async def worker() -> None:
        nonlocal usage_meta, stream_error
        try:
            async with instrumented_client(timeout=None) as client:
                if info.dialect == "openai" and req.top_logprobs > 0:
                    usage_meta = await _stream_openai_with_logprobs(
                        client, info, endpoint, req, queue
                    )
                else:
                    msgs = [m.model_dump() for m in req.messages]
                    result = await P.chat_stream(
                        client,
                        info,
                        endpoint,
                        req.model,
                        msgs,
                        [],
                        on_delta,
                        temperature=req.temperature,
                        max_tokens=req.max_tokens,
                        top_p=req.top_p,
                    )
                    usage_meta = {
                        "promptTokens": result.usage.tokens_in
                        if result.usage
                        else None,
                        "completionTokens": result.usage.tokens_out
                        if result.usage
                        else None,
                    }
        except Exception as exc:  # noqa: BLE001 — surfaced as NDJSON error event
            stream_error = str(exc) or type(exc).__name__
        finally:
            await queue.put(None)

    task = asyncio.create_task(worker())
    try:
        while True:
            event = await queue.get()
            if event is None:
                break
            now = time.perf_counter()
            if event.get("type") in ("reasoning", "content"):
                if first_token_at is None:
                    first_token_at = now
                if event["type"] == "reasoning":
                    if first_reason_at is None:
                        first_reason_at = now
                    last_reason_at = now
                    approx_tokens += max(1, len(str(event.get("delta", ""))) // 4)
                else:
                    approx_tokens += max(1, len(str(event.get("delta", ""))) // 4)
            yield _ndjson(event)

        if stream_error:
            yield _ndjson({"type": "error", "error": stream_error})
            return

        total_s = max(time.perf_counter() - t0, 1e-3)
        completion_tokens = usage_meta.get("completionTokens") or approx_tokens
        ttft_ms = (
            round((first_token_at - t0) * 1000)
            if first_token_at is not None
            else round(total_s * 1000)
        )
        thinking_ms = (
            round((last_reason_at - first_reason_at) * 1000)
            if first_reason_at is not None and last_reason_at is not None
            else 0
        )
        gen_s = max(
            (time.perf_counter() - first_token_at)
            if first_token_at is not None
            else total_s,
            1e-3,
        )
        yield _ndjson(
            {
                "type": "meta",
                "ttftMs": ttft_ms,
                "thinkingMs": thinking_ms,
                "promptTokens": usage_meta.get("promptTokens"),
                "completionTokens": completion_tokens,
                "tokensPerSecond": round(completion_tokens / gen_s, 1)
                if completion_tokens
                else None,
            }
        )
    finally:
        if not task.done():
            task.cancel()
