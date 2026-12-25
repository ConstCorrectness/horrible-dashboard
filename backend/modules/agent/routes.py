import asyncio
import logging
import os
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Form, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from backend.modules.agent import providers as P
from backend.modules.agent.models import (
    AgentConfig,
    AgentStatus,
    ChatRequest,
    CompleteRequest,
    DetectedProvider,
    PullRequest,
    RosterAgent,
    RosterResponse,
    VllmSpawnRequest,
)
from backend.modules.agent import unsloth_audio
from backend.modules.agent.model_chat import ModelChatStreamRequest, stream_model_chat
from backend.modules.agent.vllm import vllm_manager
from backend.modules.telemetry.instrument import instrumented_client, tee_stream
from backend import paths

router = APIRouter(prefix="/agent", tags=["agent"])
logger = logging.getLogger(__name__)


def _config_path() -> Path:
    return paths.data_dir() / "agent-config.json"


def _load_config() -> AgentConfig | None:
    path = _config_path()
    if path.is_file():
        return AgentConfig.model_validate_json(path.read_text())
    return None


def _endpoint_for(info: P.ProviderInfo, config: AgentConfig | None) -> str:
    """The endpoint to probe for a provider: the saved one if it's the configured
    provider, else the provider default. ``HORRIBLE_OLLAMA_URL`` still overrides
    the Ollama default for back-compat, and a spawned vLLM advertises its port."""
    # Checked BEFORE the saved endpoint, unlike every other provider: a spawned
    # llama-server picks an ephemeral port when the default one is taken, so a
    # saved `:8080` would point at nothing while the real server sits elsewhere.
    # We are the ones who started it — the live manager is the authority.
    if info.kind == "llamacpp":
        from backend.modules.llamacpp.server import llama_manager

        if llama_manager.running():
            return llama_manager.endpoint
    # Same placement, same reason: a borrowed peer is reached through a tunnel on
    # an ephemeral loopback port, chosen when the lease was granted. A saved
    # endpoint for this provider can only be stale.
    if info.kind == "peer":
        from backend.modules.network.lease import leases

        borrowed = leases.active_borrow("llama")
        if borrowed is not None and borrowed.endpoint:
            return borrowed.endpoint
    # Unsloth Desktop defaults to :8888 (Jupyter Server's port) and steps up to
    # :8889+ whenever :8888 is taken. Follow the live local process's port
    # whenever no remote endpoint was configured, so a saved loopback `:8888`
    # does not route completions into Jupyter while Unsloth sits on `:8889`.
    if info.kind == "unsloth":
        saved = config.endpoint if (config and config.provider == "unsloth") else ""
        if not saved or P.is_loopback_endpoint(saved):
            live = P.discover_unsloth_endpoint()
            if live:
                return live
    if config and config.provider == info.kind and config.endpoint:
        return config.endpoint
    if info.kind == "ollama":
        return os.environ.get("HORRIBLE_OLLAMA_URL", info.default_endpoint)
    if info.kind == "vllm" and vllm_manager.running():
        return vllm_manager.endpoint
    return info.default_endpoint


async def _probe(
    client: httpx.AsyncClient, info: P.ProviderInfo, endpoint: str
) -> DetectedProvider:
    reachable = False
    models: list[str] = []
    try:
        models = await P.list_models(client, info, endpoint)
        reachable = True
    except httpx.HTTPError:
        pass
    # Outside the try, and independent of the key: the catalog is public, and the
    # free list is what onboarding shows *before* a key exists. When the provider
    # was reachable, `list_models` has just filled the catalog cache, so this reuses
    # that fetch rather than making a second one.
    free = await P.free_models(client, info) if info.catalog_url else []
    return DetectedProvider(
        free_models=free,
        kind=info.kind,
        label=info.label,
        endpoint=endpoint,
        reachable=reachable,
        models=models,
        can_pull=info.can_pull,
        can_spawn=info.can_spawn,
        install_url=info.install_url,
        hosted=info.hosted,
        optional_api_key=info.optional_api_key,
        has_api_key=P.api_key_for(info) is not None,
        api_key_url=info.api_key_url,
        key_connector=info.key_connector,
        tier_note=info.tier_note,
    )


@router.get("/status", response_model=AgentStatus)
async def status(refresh: bool = False, agent_id: str | None = None) -> AgentStatus:
    # `refresh=true` drops the cached remote listings first, so a model enabled on
    # the vendor's dashboard a minute ago shows up without waiting out the TTL or
    # restarting the node. Off by default: the settings page and the home page both
    # poll this, and making every poll re-download a few hundred KB is exactly what
    # the cache exists to prevent.
    if refresh:
        P.invalidate_catalogs()
    config = _load_config()
    # `peer` is listed only while a lease is actually held. It is the one provider
    # nobody can install or fix: without a lease it has no endpoint by design, so
    # probing it would put a permanently-unreachable row in a list whose whole
    # purpose is telling the user what they could switch to.
    #
    # `nim` used to be filtered out the same way, and that was wrong for a
    # different reason: unlike `peer` it is a provider anyone can obtain, so hiding
    # it until a key existed meant nothing in the agent settings ever mentioned that
    # this node can talk to NVIDIA at all. It is now an ordinary hosted provider --
    # listed, unreachable, pointing at where to get a key -- and the unauthenticated
    # request the filter was avoiding is prevented by the `MissingApiKey` check in
    # `list_models`, which fires before any dialect branch reaches the network.
    infos = [
        info
        for info in P.PROVIDERS.values()
        if info.kind != "peer" or _endpoint_for(info, config)
    ]
    # The short *connect* timeout is the one that matters. On Windows a connect to a
    # closed loopback port does not fail fast -- the OS retries the refused SYN for
    # ~2s -- so every provider that simply is not running (Ollama, llama.cpp, vLLM
    # on most machines) held this whole response for the full budget, and the
    # home page polls it. A live local server accepts in about a millisecond, or
    # ~250ms via `localhost` when the IPv6 attempt is refused first. Remote
    # listings are unaffected: they pass their own explicit `timeout=`.
    async with instrumented_client(timeout=httpx.Timeout(2, connect=0.75)) as client:
        detected = await asyncio.gather(
            *(_probe(client, info, _endpoint_for(info, config)) for info in infos)
        )
    active_kind = config.provider if config else P.DEFAULT_PROVIDER
    model = config.model if config else None
    if agent_id and config is not None:
        # Where *this agent's* turns go, not where the saved config points. They
        # differ whenever `agent.<id>.provider` or `agent.orchestrator.provider` is
        # set, and a chat that judged readiness by the config refused to send —
        # "can't reach LM Studio" — to an agent whose turns run on OpenRouter.
        from backend.modules.agent import roster

        info, _endpoint = roster.resolve_provider(config, agent_id)
        active_kind = info.kind
        model = roster.agent_setting(agent_id, "model", None) or model
    active = next((d for d in detected if d.kind == active_kind), detected[0])
    return AgentStatus(
        configured=config is not None,
        provider=active_kind if config else None,
        model=model,
        endpoint=active.endpoint,
        reachable=active.reachable,
        available_models=active.models,
        providers=list(detected),
        vllm=vllm_manager.status(),
    )


#: Held so the warm task is not garbage-collected mid-flight -- `asyncio` keeps only
#: a weak reference to a running task, and a dropped one cancels silently.
_warm_task: asyncio.Task[None] | None = None


async def warm_model_lists() -> None:
    """Fetch the remote providers' model listings once at startup, off the request
    path, so the first time someone opens the model dropdown it is already filled.

    Only the **remote** providers are warmed, and that is the whole point of the
    distinction: a local server's listing is read fresh on every `/agent/status`
    and is never cached, because `ollama pull` changes it and a stale list would be
    a worse lie than a slow one. What can be slow, and what genuinely does not
    change by the minute, is a listing from the other side of the internet --
    OpenRouter's public catalog and NVIDIA NIM's `/v1/models`.

    Fire-and-forget: it never blocks boot, and every failure is swallowed the same
    way `_probe` swallows one. A provider that could not be reached at startup is
    simply fetched on demand, as it was before this existed.
    """
    config = _load_config()
    infos = [
        info
        for info in P.PROVIDERS.values()
        if info.catalog_url
        or (
            not P.is_loopback_endpoint(_endpoint_for(info, config))
            # A keyless hosted provider has nothing to warm: `list_models` refuses
            # it before the network, so this would only queue a certain failure.
            and (not info.hosted or P.api_key_for(info))
        )
    ]
    if not infos:
        return
    try:
        async with instrumented_client(timeout=P.REMOTE_TIMEOUT) as client:
            await asyncio.gather(
                *(_probe(client, info, _endpoint_for(info, config)) for info in infos),
                return_exceptions=True,
            )
    except Exception:  # pragma: no cover - a warm is never worth failing boot over
        logger.debug("model-list warm failed", exc_info=True)


def start_warm_model_lists() -> None:
    """Kick the warm off from the app lifespan."""
    global _warm_task
    _warm_task = asyncio.create_task(warm_model_lists())


def stop_warm_model_lists() -> None:
    if _warm_task is not None and not _warm_task.done():
        _warm_task.cancel()


class ProviderKeyRequest(BaseModel):
    key: str


def _keyed_provider(kind: str) -> P.ProviderInfo:
    info = P.PROVIDERS.get(kind)
    # Hosted providers, plus the local servers that check a key (Unsloth).
    if info is None or not (info.hosted or info.optional_api_key):
        raise HTTPException(
            status_code=404, detail=f"{kind} is not a provider with an API key"
        )
    if info.key_connector:
        # One home for the credential. NVIDIA's key reaches NIM inference *and* the
        # NGC catalog, so letting it also be written here would leave two copies to
        # rotate and two to leak, and the connector's own verification -- which is
        # what proves a pasted key actually works -- would be skipped.
        raise HTTPException(
            status_code=400,
            detail=(
                f"{info.label}'s key is held by the {info.key_connector} connector; "
                f"connect it there instead."
            ),
        )
    return info


@router.put("/providers/{kind}/key")
def put_provider_key(kind: str, req: ProviderKeyRequest) -> dict[str, bool]:
    """Store the API key for a hosted provider.

    Write-only by design: nothing reads a key back out to the browser, so the
    response says only whether one is now held. The key is Fernet-encrypted in
    `secrets.db` under the provider kind — the same name `providers.api_key_for`
    reads, which is why this route exists instead of the UI posting to the generic
    secrets endpoint and having to know that convention.
    """
    from backend.modules.database.secrets_store import delete_secret, upsert_secret

    info = _keyed_provider(kind)
    value = req.key.strip()
    # An emptied field means "remove it", not "store an empty key" — an empty
    # secret would shadow the environment variable and report as configured.
    if value:
        upsert_secret(info.kind, value)
    else:
        delete_secret(info.kind)
    return {"has_api_key": P.api_key_for(info) is not None}


@router.delete("/providers/{kind}/key")
def delete_provider_key(kind: str) -> dict[str, bool]:
    """Forget a hosted provider's stored key.

    `has_api_key` can still come back true: an environment variable litellm reads
    is not ours to delete, and claiming the provider is now unconfigured when the
    next turn would still succeed is the lie this return value avoids.
    """
    from backend.modules.database.secrets_store import delete_secret

    info = _keyed_provider(kind)
    delete_secret(info.kind)
    return {"has_api_key": P.api_key_for(info) is not None}


@router.put("/config", response_model=AgentConfig)
def put_config(config: AgentConfig) -> AgentConfig:
    if config.provider not in P.PROVIDERS:
        raise HTTPException(
            status_code=422, detail=f"Unknown provider: {config.provider}"
        )
    path = _config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(config.model_dump_json())
    return config


async def _proxy_ndjson(url: str, payload: dict[str, object]) -> AsyncIterator[str]:
    """Stream a provider's NDJSON responses through to the client line by line."""
    async with instrumented_client(timeout=None) as client:
        async with client.stream("POST", url, json=payload) as res:
            async for line in tee_stream(res, res.aiter_lines()):
                if line:
                    yield line + "\n"


@router.post("/chat")
async def chat(req: ChatRequest) -> StreamingResponse:
    config = _load_config()
    if config is None:
        raise HTTPException(
            status_code=409, detail="Agent not configured — finish onboarding"
        )
    info = P.provider_for(config.provider)
    endpoint = _endpoint_for(info, config)

    async def gen() -> AsyncIterator[str]:
        from backend.modules.otel import tracing as otel_tracing

        # `generate_stream` is the one provider call outside the `traced_chat`
        # chokepoint (it is not a chat call), so it gets its span here.
        with otel_tracing.chat_span(
            provider_kind=str(getattr(info, "kind", "")),
            model=config.model,
            endpoint=endpoint,
            messages=[{"role": "user", "content": req.prompt}],
            params={},
        ) as span:
            async with instrumented_client(timeout=None) as client:
                async for line in P.generate_stream(
                    client, info, endpoint, config.model, req.prompt
                ):
                    yield line
            span.ok()

    return StreamingResponse(gen(), media_type="application/x-ndjson")


@router.post("/model-chat/stream")
async def model_chat_stream(req: ModelChatStreamRequest) -> StreamingResponse:
    """Direct, un-prompted multi-provider streaming for the Model Chat & Arena view."""
    if req.provider not in P.PROVIDERS:
        raise HTTPException(status_code=422, detail=f"Unknown provider: {req.provider}")
    info = P.provider_for(req.provider)
    config = _load_config()
    endpoint = req.endpoint or _endpoint_for(info, config)
    return StreamingResponse(
        stream_model_chat(req, endpoint),
        media_type="application/x-ndjson",
    )


@router.post("/generate")
async def generate(req: ChatRequest) -> dict[str, str]:
    """One complete, non-streamed generation.

    The streaming ``/chat`` route is the wrong shape for a caller that needs the
    whole answer before it can act on it — the Clubhouse voice agent has to hand
    finished text to TTS, so consuming a token stream only to rejoin it adds a
    round of buffering for nothing.
    """
    config = _load_config()
    if config is None:
        raise HTTPException(
            status_code=409, detail="Agent not configured — finish onboarding"
        )
    info = P.provider_for(config.provider)
    endpoint = _endpoint_for(info, config)
    async with instrumented_client(timeout=30) as client:
        try:
            completion = await P.generate(
                client,
                info,
                endpoint,
                config.model,
                req.prompt,
                max_tokens=req.max_tokens,
                temperature=req.temperature,
                system=req.system,
            )
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"completion": completion}


_COMPLETE_SYSTEM = (
    "You are an inline code/text completion engine. Continue the text at the "
    "<CURSOR> marker so it fits naturally between the text before and after it. "
    "Reply with ONLY the raw text to insert — no explanation, no markdown fences, "
    "no repetition of the surrounding text. Keep it short (finish the current line "
    "or statement). When language-server context is provided, prefer the symbols it "
    "lists so the completion actually resolves."
)


def _grounding(req: CompleteRequest) -> str:
    """The LSP-context block for the prompt: the in-scope completion candidates and
    the type/signature at the cursor. Empty when the client sent no grounding."""
    parts: list[str] = []
    if req.completions:
        # Cap the list — a long candidate set bloats the prompt without helping.
        symbols = ", ".join(req.completions[:40])
        parts.append(f"Symbols in scope at the cursor: {symbols}")
    if req.hover:
        parts.append(f"Type/signature at the cursor:\n{req.hover}")
    return ("\n\n" + "\n".join(parts)) if parts else ""


@router.post("/complete")
async def complete(req: CompleteRequest) -> dict[str, str]:
    """Return one short fill-in completion for the editor's inline autosuggest."""
    config = _load_config()
    if config is None:
        raise HTTPException(
            status_code=409, detail="Agent not configured — finish onboarding"
        )
    info = P.provider_for(config.provider)
    endpoint = _endpoint_for(info, config)
    lang = f" The language is {req.language}." if req.language else ""
    prompt = (
        f"{_COMPLETE_SYSTEM}{lang}{_grounding(req)}\n\n"
        f"{req.prefix}<CURSOR>{req.suffix}\n\n"
        "Text to insert at <CURSOR>:"
    )
    async with instrumented_client(timeout=20) as client:
        try:
            completion = await P.generate(client, info, endpoint, config.model, prompt)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"completion": completion}


@router.post("/complete/stream")
async def complete_stream(req: CompleteRequest) -> StreamingResponse:
    """Stream fill-in-the-middle completion tokens for inline autosuggest."""
    from backend.modules.llamacpp.server import llama_manager

    if llama_manager.running() and llama_manager._ready:
        endpoint = llama_manager.endpoint

        async def llama_gen():
            async with instrumented_client(timeout=10) as client:
                async for chunk in P.infill_stream(
                    client,
                    endpoint,
                    req.prefix,
                    req.suffix,
                    dialect="llamacpp",
                    model=llama_manager.alias,
                ):
                    yield chunk

        return StreamingResponse(llama_gen(), media_type="application/x-ndjson")

    config = _load_config()
    if config is None:
        raise HTTPException(
            status_code=409, detail="Agent not configured — finish onboarding"
        )
    info = P.provider_for(config.provider)
    endpoint = _endpoint_for(info, config)

    async def provider_gen():
        async with instrumented_client(timeout=15) as client:
            async for chunk in P.infill_stream(
                client,
                endpoint,
                req.prefix,
                req.suffix,
                dialect=info.dialect,
                model=config.model,
            ):
                yield chunk

    return StreamingResponse(provider_gen(), media_type="application/x-ndjson")


@router.post("/pull")
async def pull(req: PullRequest) -> StreamingResponse:
    config = _load_config()
    info = P.provider_for(config.provider if config else None)
    if not info.can_pull:
        raise HTTPException(
            status_code=400, detail=f"{info.label} does not support pulling models"
        )
    endpoint = _endpoint_for(info, config)
    return StreamingResponse(
        _proxy_ndjson(f"{endpoint}/api/pull", {"model": req.model, "stream": True}),
        media_type="application/x-ndjson",
    )


@router.get("/vllm/status")
def vllm_status() -> dict[str, Any]:
    return vllm_manager.status()


@router.post("/vllm/spawn")
def vllm_spawn(req: VllmSpawnRequest) -> dict[str, Any]:
    try:
        return vllm_manager.spawn(req.model, req.port)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/vllm/stop")
def vllm_stop() -> dict[str, Any]:
    return vllm_manager.stop()


@router.get("/roster", response_model=RosterResponse)
def roster() -> RosterResponse:
    """The agent roster: built-ins plus plugin-contributed agents. The chat
    widget's picker and the settings page read this."""
    from backend.modules.agent.roster import list_agents

    return RosterResponse(
        agents=[
            RosterAgent(
                id=spec.id,
                name=spec.name,
                description=spec.description,
                tool_groups=spec.tool_groups,
                default_mode=spec.default_mode,
            )
            for spec in list_agents()
        ]
    )


@router.get("/tool-groups")
def tool_groups() -> dict[str, Any]:
    """Every loadable tool group, with its blurb and tool count.

    The same catalog the model gets from `list_tool_groups`, built by the same
    function, so the picker in the skills editor cannot drift from what
    `use_skill`'s `allowed-tools` will actually resolve against. Groups are how a
    skill activates capability, and until this existed the field was free text —
    you typed a group name and found out whether it was real by watching an agent
    turn fail to load it.

    It reads the **richest** manifest any connected browser has pushed, for the
    reason the evals sweep does: a second window still registering its panes would
    otherwise hand back a shorter catalog than the one the user is looking at.
    With nothing connected the frontend-contributed groups are simply absent —
    backend groups (including every connected MCP server) are still listed, which
    is the honest answer rather than an error.
    """
    from backend.modules.agent.orchestrator import _group_catalog
    from backend.modules.ws import _active_connections

    best: list[dict[str, Any]] = []
    for conn in list(_active_connections):
        tools = getattr(conn, "agent_tools", None) or []
        if len(tools) > len(best):
            best = list(tools)

    class _Shim:
        """`_group_catalog` only ever reads `agent_tools` off the connection."""

        agent_tools = best

    groups = _group_catalog(_Shim())  # type: ignore[arg-type]
    return {"groups": groups, "connected": bool(_active_connections)}


@router.get("/tts")
async def tts(
    text: str,
    voice: str = "en-US-ChristopherNeural",
    rate: str = "+0%",
    pitch: str = "+0Hz",
    volume: str = "+0%",
) -> Response:
    """Speak ``text`` as MP3 audio.

    Lazy-imported and 503s rather than 500s when the ``voice`` extra is missing:
    speech synthesis is optional (``uv sync --extra voice``), and every other
    agent route works without it.

    A voice named ``unsloth:<id>`` is a voice cloned in Unsloth Desktop, spoken
    there as WAV. It needs no ``voice`` extra and nothing leaves the machine.
    ``pitch`` and ``volume`` are Edge-only and ignored for it."""
    if unsloth_audio.is_unsloth_voice(voice):
        try:
            wav = await unsloth_audio.speak(text, voice, rate=rate)
        except unsloth_audio.UnslothAudioError as exc:
            raise HTTPException(status_code=exc.status, detail=exc.detail) from exc
        return Response(content=wav, media_type="audio/wav")
    try:
        from backend.modules.agent.edge_tts_service import (
            TTSSynthesisError,
            edge_tts_service,
        )
    except ImportError as exc:
        raise HTTPException(
            status_code=503,
            detail="Text-to-speech unavailable — install it with `uv sync --extra voice`",
        ) from exc

    try:
        audio_bytes = await edge_tts_service.generate_audio(
            text, voice=voice, rate=rate, pitch=pitch, volume=volume
        )
    except TTSSynthesisError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return Response(content=audio_bytes, media_type="audio/mpeg")


@router.get("/tts/voices")
async def list_tts_voices() -> list[dict[str, Any]]:
    """List available TTS voices: voices cloned in Unsloth first (when it is
    running), then Edge's neural voices."""
    cloned: list[dict[str, Any]] = list(await unsloth_audio.tts_voice_options())
    try:
        from backend.modules.agent.edge_tts_service import edge_tts_service

        return cloned + await edge_tts_service.list_voices()
    except ImportError:
        from backend.modules.agent.edge_tts_service import POPULAR_VOICES

        return cloned + POPULAR_VOICES


# --- Unsloth saved (cloned) voices --------------------------------------------
# A proxy, not a copy: the voices live in Unsloth, and the browser reaches them
# through here because the key does not leave the backend.


def _unsloth_http(exc: "unsloth_audio.UnslothAudioError") -> HTTPException:
    return HTTPException(status_code=exc.status, detail=exc.detail)


@router.get("/voices/unsloth")
async def list_unsloth_voices() -> dict[str, Any]:
    """Saved voices, plus whether Unsloth answered. 200 either way: "not running"
    is a state the settings page shows, not a failure."""
    endpoint = unsloth_audio.endpoint()
    try:
        voices = await unsloth_audio.list_voices()
    except unsloth_audio.UnslothAudioError as exc:
        return {
            "reachable": False,
            "endpoint": endpoint,
            "voices": [],
            "error": exc.detail,
        }
    return {"reachable": True, "endpoint": endpoint, "voices": voices, "error": None}


@router.post("/voices/unsloth", status_code=201)
async def create_unsloth_voice(
    file: UploadFile,
    name: str = Form(...),
    transcript: str | None = Form(None),
    language: str | None = Form(None),
) -> dict[str, Any]:
    """Save a recording as a cloned voice. A transcript of what was said gives the
    clone a better match."""
    if not name.strip():
        raise HTTPException(status_code=400, detail="Give the voice a name.")
    try:
        return await unsloth_audio.create_voice(
            await file.read(),
            filename=file.filename or "voice",
            content_type=file.content_type,
            name=name,
            transcript=transcript,
            language=language,
        )
    except unsloth_audio.UnslothAudioError as exc:
        raise _unsloth_http(exc) from exc


@router.delete("/voices/unsloth/{voice_id}")
async def delete_unsloth_voice(voice_id: str) -> dict[str, bool]:
    try:
        await unsloth_audio.delete_voice(voice_id)
    except unsloth_audio.UnslothAudioError as exc:
        raise _unsloth_http(exc) from exc
    return {"removed": True}


@router.get("/voices/unsloth/{voice_id}/audio")
async def unsloth_voice_audio(voice_id: str) -> Response:
    """The voice's reference clip, so the settings page can play it back."""
    try:
        data, media_type = await unsloth_audio.voice_audio(voice_id)
    except unsloth_audio.UnslothAudioError as exc:
        raise _unsloth_http(exc) from exc
    return Response(content=data, media_type=media_type)


@router.post("/stt")
async def stt(file: UploadFile, language: str | None = None) -> dict[str, str]:
    """Transcribe an uploaded audio chunk (WebM/Opus) to text.

    Same optionality as :func:`tts` — Whisper pulls in torch, which is far too
    heavy to make every install pay for.

    A transcription that *fails* answers 200 with an empty ``text`` and an ``error``
    saying why, rather than the bare ``{"text": ""}`` it used to. Both shapes are the
    same 200 to the caller, and callers transcribe silence constantly — the Clubhouse
    room agent posts a chunk every few seconds whether or not anyone spoke — so a
    failure must not be an error status, but it must not be *indistinguishable from
    silence* either. It was: a machine with a broken decoder (no ffmpeg on PATH, a
    corrupt chunk, a model that would not load) produced an agent that sat in a room
    hearing nothing and never said why, which is the single most common report of
    "the voice agent doesn't work"."""
    from backend.modules.network import borrow

    audio_bytes = await file.read()
    decision = borrow.route("voice")

    if decision.local:
        from backend.modules.agent.stt_service import stt_service

        try:
            return {
                "text": await stt_service.transcribe(audio_bytes, language=language),
                "ranOn": "local",
            }
        except Exception as exc:
            logger.warning("STT transcription error: %s", exc)
            return {
                "text": "",
                "ranOn": "local",
                "error": str(exc) or type(exc).__name__,
            }

    if decision.where == "peer":
        endpoint, decision = await borrow.acquire("voice")
        if endpoint:
            try:
                async with httpx.AsyncClient(timeout=120) as client:
                    params = {"language": language} if language else None
                    res = await client.post(
                        f"{endpoint}/api/agent/stt",
                        params=params,
                        files={"file": ("audio.webm", audio_bytes)},
                    )
                    res.raise_for_status()
                    # Which node produced this is part of the answer, not a
                    # detail: a borrowed transcript that looks local is how a user
                    # comes to believe their laptop has Whisper installed.
                    return {**res.json(), "ranOn": decision.node_id or "peer"}
            except Exception as exc:  # noqa: BLE001
                logger.info("STT via peer failed: %s", exc)

    # 503 with an install hint, as before -- now also naming the borrow attempt
    # when there was one, so "why did it not use my desktop" has an answer.
    detail = f"Speech-to-text unavailable — {decision.reason}"
    if decision.install:
        detail = f"{detail}. Install it with `{decision.install}`"
    raise HTTPException(status_code=503, detail=detail)
