"""Horrible Interp standalone backend: the Interpretability IDE & Model Lab brain."""

from __future__ import annotations

import asyncio
import logging
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

# Isolate app storage and disable the cross-app module bus by default so
# Horrible Interp can run side-by-side with horrible-dashboard without locks.
# Guarded off under pytest collection so importing this module doesn't leak into
# dashboard path tests.
if "pytest" not in sys.modules:
    os.environ.setdefault("HORRIBLE_APP_PROFILE", "interp")
    os.environ.setdefault("HORRIBLE_BUS", "off")

# Auto-enable full browser engine if Playwright is installed and not explicitly disabled.
if "HORRIBLE_ENABLE_SERVER_BROWSER" not in os.environ:
    try:
        import playwright  # noqa: F401

        os.environ["HORRIBLE_ENABLE_SERVER_BROWSER"] = "1"
    except ImportError:
        pass

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from backend import hosted, origins, parent_watch, paths
from backend.kernel.module_manager import module_manager
from backend.modules.agent import browser_provider
from backend.modules.agent import providers as agent_providers
from backend.modules.agent import router as agent_router
from backend.modules.agent import routes as agent_routes
from backend.modules.agent.orchestrator import handle_agent_message
from backend.modules.agentpedia import (
    register_agent_tools as register_agentpedia_tools,
)
from backend.modules.agentpedia import router as agentpedia_router
from backend.modules.artifacts import router as artifacts_router
from backend.modules.arxiv import register_arxiv_tools
from backend.modules.arxiv import router as arxiv_router
from backend.modules.browser import router as browser_router
from backend.modules.browser.session import browser_manager
from backend.modules.chat import router as chat_router
from backend.modules.code import handle_code_message, push_code_events
from backend.modules.code import router as code_router
from backend.modules.connectors import github_router as github_connector_router
from backend.modules.connectors import google_router as google_connector_router
from backend.modules.connectors import (
    huggingface_router as huggingface_connector_router,
)
from backend.modules.connectors import register_connectors
from backend.modules.connectors import router as connectors_router
from backend.modules.database import router as database_router
from backend.modules.datasets import register_agent_tools as register_datasets_tools
from backend.modules.datasets import router as datasets_router
from backend.modules.datasets import subscribe_datasets_conn
from backend.modules.discover import router as discover_router
from backend.modules.docs import router as docs_router
from backend.modules.docviewer import router as docviewer_router
from backend.modules.docviewer.agent_tools import (
    register_agent_tools as register_docviewer_tools,
)
from backend.modules.docviewer.broadcast import push_docviewer_events
from backend.modules.evals import register_agent_tools as register_evals_tools
from backend.modules.evals import router as evals_router
from backend.modules.files import router as files_router
from backend.modules.files.watcher import push_file_events
from backend.modules.git import router as git_router
from backend.modules.hardware import router as hardware_router
from backend.modules.interp import router as interp_router
from backend.modules.interpretability import (
    register_agent_tools as register_model_designer_tools,
)
from backend.modules.interpretability import router as interpretability_router
from backend.modules.kb import router as kb_router
from backend.modules.kb.agent_tools import register_agent_tools as register_kb_tools
from backend.modules.kb.broadcast import push_kb_events
from backend.modules.keymap import router as keymap_router
from backend.modules.library import (
    queue_handlers as _library_queue_handlers,  # noqa: F401
)
from backend.modules.library import push_library_events
from backend.modules.library import router as library_router
from backend.modules.llamacpp import router as llamacpp_router
from backend.modules.llamacpp.agent_tools import register_llamacpp_tools
from backend.modules.llamacpp.dash_facade import (
    register_dash_facade as register_lens_facade,
)
from backend.modules.llamacpp.locus import push_lens_events
from backend.modules.llamacpp.server import llama_manager
from backend.modules.llamacpp.trace_catalog import sync as sync_trace_catalog
from backend.modules.localtrack import (
    register_agent_tools as register_localtrack_tools,
)
from backend.modules.localtrack import router as localtrack_router
from backend.modules.localtrack import stream as localtrack_stream
from backend.modules.lsp import LspManager
from backend.modules.lsp import router as lsp_router
from backend.modules.mcp import router as mcp_router
from backend.modules.mcp import server as mcp_export
from backend.modules.mcp.client import manager as mcp_manager
from backend.modules.notebook import handle_notebook_message, notebook_manager
from backend.modules.notebook import router as notebook_router
from backend.modules.otel import grpc_server as otel_grpc
from backend.modules.otel import materialize as otel_materialize
from backend.modules.otel import tracing as otel_tracing
from backend.modules.otel.export import configure as configure_otel_export
from backend.modules.otel.export import register as register_otel_connector
from backend.modules.otel.opik import configure as configure_opik_export
from backend.modules.otel.opik import register as register_opik_connector
from backend.modules.otel.routes import router as otel_router
from backend.modules.otel.store import init_otel_db
from backend.modules.plugins import router as plugins_router
from backend.modules.plugins.modules_routes import router as modules_router
from backend.modules.repl import ReplManager
from backend.modules.research import register_research_tools
from backend.modules.research import router as research_router
from backend.modules.research.broadcast import push_research_events
from backend.modules.research.runner import research_runner
from backend.modules.search import init_search_db, register_search_tools
from backend.modules.search import router as search_router
from backend.modules.search.broadcast import push_crawl_events
from backend.modules.search.crawl import (
    queue_handlers as _crawl_queue_handlers,  # noqa: F401
)
from backend.modules.secrets import router as secrets_router
from backend.modules.settings import router as settings_router
from backend.modules.skills import router as skills_router
from backend.modules.symdex import push_symdex_events
from backend.modules.symdex import register_agent_tools as register_symdex_tools
from backend.modules.symdex import router as symdex_router
from backend.modules.tasks import queue
from backend.modules.telemetry import drain as telemetry_drain
from backend.modules.telemetry import push_telemetry
from backend.modules.telemetry import router as telemetry_router
from backend.modules.telemetry.instrument import (
    observes_ws_frame,
    record_ws_frame,
    telemetry_middleware,
)
from backend.modules.terminal import TerminalManager
from backend.modules.terminal import router as terminal_router
from backend.modules.training import register_agent_tools as register_training_tools
from backend.modules.training import router as training_router
from backend.modules.training import subscribe_training_conn
from backend.modules.training.kernels import (
    handle_training_message,
    training_kernels,
)
from backend.modules.trajectories import init_trajectories_db
from backend.modules.trajectories import (
    register_agent_tools as register_trajectories_tools,
)
from backend.modules.trajectories import router as trajectories_router
from backend.modules.trajectories import store as trajectories_store
from backend.modules.trajectories import stream as trajectories_stream
from backend.modules.workspace import router as workspace_router
from backend.modules.ws import WsConnection, set_ws_send_observer
from backend.sdk import load_plugins
from backend.sdk import registry as plugin_registry
from backend.version import app_version

_LOG_DIR = paths.log_dir()
_LOG_DIR.mkdir(parents=True, exist_ok=True)
_LOG_PATH = _LOG_DIR / "backend.log"
_LOG_ROTATE_BYTES = 50 * 1024 * 1024


def _rotate_log_at_startup(path: Path) -> None:
    try:
        if path.stat().st_size < _LOG_ROTATE_BYTES:
            return
        path.replace(path.with_name(path.name + ".1"))
    except OSError:
        pass


_rotate_log_at_startup(_LOG_PATH)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [%(process)d] %(name)s: %(message)s",
    handlers=[logging.FileHandler(_LOG_PATH), logging.StreamHandler()],
)

try:
    import faulthandler

    _CRASH_LOG = open(_LOG_PATH, "a", encoding="utf-8")  # noqa: SIM115
    faulthandler.enable(file=_CRASH_LOG, all_threads=True)
except OSError:
    pass

parent_watch.start()

set_ws_send_observer(record_ws_frame, wants=observes_ws_frame)

APP_VERSION = app_version()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await plugin_registry.run_startup()
    await module_manager.start()
    queue.start()
    init_search_db()
    init_trajectories_db()
    trajectories_store.seed_default_capture()
    await asyncio.to_thread(sync_trace_catalog)
    localtrack_stream.init_loop()
    trajectories_stream.init_loop()
    init_otel_db()
    otel_materialize.start()
    await asyncio.to_thread(configure_otel_export)
    await asyncio.to_thread(configure_opik_export)
    await otel_grpc.start()
    telemetry_drain.start()
    research_runner.start()
    agent_routes.start_warm_model_lists()
    _warm = asyncio.create_task(asyncio.to_thread(agent_providers.warm_litellm))
    _warm.add_done_callback(lambda t: t.cancelled() or t.exception())
    await mcp_manager.start_enabled()
    try:
        async with mcp_export.session_lifespan():
            yield
    finally:
        from backend.modules.training.metrics import finish_all as _finish_training

        _finish_training()
        research_runner.stop()
        agent_routes.stop_warm_model_lists()
        await telemetry_drain.stop()
        await otel_materialize.stop()
        await otel_grpc.stop()
        otel_tracing.shutdown()
        queue.stop()
        await mcp_manager.stop_all()
        await module_manager.stop()
        await plugin_registry.run_shutdown()
        await training_kernels.shutdown_all()
        await notebook_manager.shutdown_all()
        llama_manager.stop()
        from backend.modules.interp.worker import worker as interp_worker

        interp_worker.stop()


app = FastAPI(title="horrible-interp", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(origins.UI_ORIGINS),
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Accept-Ranges"],
)
app.middleware("http")(telemetry_middleware)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "app": "horrible-interp",
        "profile": paths.app_profile(),
        "version": APP_VERSION,
    }


@app.get("/api/host")
def host_info(request: Request) -> dict[str, object]:
    return {"profile": hosted.profile(), "account": hosted.hub_user(request.scope)}


@app.get("/api/paths")
def resolved_paths() -> dict[str, object]:
    return paths.describe_roots()


app.include_router(agent_router, prefix="/api")
app.include_router(workspace_router, prefix="/api")
app.include_router(database_router, prefix="/api")
app.include_router(library_router, prefix="/api")
app.include_router(docviewer_router, prefix="/api")
app.include_router(kb_router, prefix="/api")
app.include_router(evals_router, prefix="/api")
app.include_router(trajectories_router, prefix="/api")
app.include_router(otel_router, prefix="/api")
app.include_router(artifacts_router, prefix="/api")
app.include_router(research_router, prefix="/api")
app.include_router(search_router, prefix="/api")
app.include_router(arxiv_router, prefix="/api")
app.include_router(discover_router, prefix="/api")
app.include_router(interpretability_router, prefix="/api")
app.include_router(agentpedia_router, prefix="/api")
app.include_router(interp_router, prefix="/api")
app.include_router(hardware_router, prefix="/api")
app.include_router(terminal_router, prefix="/api")
app.include_router(llamacpp_router, prefix="/api")
app.include_router(connectors_router, prefix="/api")
app.include_router(google_connector_router, prefix="/api")
app.include_router(github_connector_router, prefix="/api")
app.include_router(huggingface_connector_router, prefix="/api")
app.include_router(browser_router, prefix="/api")
app.include_router(chat_router, prefix="/api")
app.include_router(files_router, prefix="/api")
app.include_router(notebook_router, prefix="/api")
app.include_router(docs_router, prefix="/api")
app.include_router(telemetry_router, prefix="/api")
app.include_router(plugins_router, prefix="/api")
app.include_router(modules_router, prefix="/api")
app.include_router(settings_router, prefix="/api")
app.include_router(keymap_router, prefix="/api")
app.include_router(secrets_router, prefix="/api")
app.include_router(training_router, prefix="/api")
app.include_router(datasets_router, prefix="/api")
app.include_router(lsp_router, prefix="/api")
app.include_router(mcp_router, prefix="/api")
app.include_router(skills_router, prefix="/api")
mcp_export.mount(app)
app.include_router(code_router, prefix="/api")
app.include_router(git_router, prefix="/api")
app.include_router(symdex_router, prefix="/api")
app.include_router(localtrack_router)

register_training_tools()
register_datasets_tools()
register_localtrack_tools()
register_llamacpp_tools()
register_lens_facade()
register_model_designer_tools()
register_connectors()
register_symdex_tools()
register_docviewer_tools()
register_kb_tools()
register_evals_tools()
register_trajectories_tools()
register_otel_connector()
register_opik_connector()
register_agentpedia_tools()
register_research_tools()
register_arxiv_tools()
register_search_tools()

load_plugins()
for _mounted in plugin_registry.routers:
    app.include_router(_mounted.router, prefix=f"/api{_mounted.prefix}")


@app.websocket("/ws")
async def ws(websocket: WebSocket) -> None:
    if not origins.ws_origin_allowed(
        websocket.headers.get("origin"), websocket.headers.get("host")
    ):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    await websocket.send_json(
        {"channel": "system", "event": "hello", "version": APP_VERSION}
    )
    conn = WsConnection(websocket)
    from backend.modules.ws import register_connection, unregister_connection

    register_connection(conn)
    browser_provider.current_ws_conn.set(conn)
    terminals = TerminalManager(conn)
    repl = ReplManager(conn)
    lsp = LspManager(conn)
    telemetry_task = asyncio.create_task(push_telemetry(conn))
    files_task = asyncio.create_task(push_file_events(conn))
    library_task = asyncio.create_task(push_library_events(conn))
    docviewer_task = asyncio.create_task(push_docviewer_events(conn))
    kb_task = asyncio.create_task(push_kb_events(conn))
    research_task = asyncio.create_task(push_research_events(conn))
    crawl_task = asyncio.create_task(push_crawl_events(conn))
    code_task = asyncio.create_task(push_code_events(conn))
    symdex_task = asyncio.create_task(push_symdex_events(conn))
    lens_task = asyncio.create_task(push_lens_events(conn))
    training_unsub = subscribe_training_conn(conn)
    datasets_unsub = subscribe_datasets_conn(conn)
    try:
        while True:
            msg = await websocket.receive_json()
            if not isinstance(msg, dict):
                continue
            record_ws_frame("in", msg)
            channel = msg.get("channel")
            if channel == "agent":
                await handle_agent_message(conn, msg)
            elif channel == "terminal":
                await terminals.handle(msg)
            elif channel == "repl":
                await repl.handle(msg)
            elif channel == "lsp":
                await lsp.handle(msg)
            elif channel == "browser":
                await browser_manager.handle(conn, msg)
            elif channel == "training":
                await handle_training_message(conn, msg)
            elif channel == "notebook":
                await handle_notebook_message(conn, msg)
            elif channel == "code":
                await handle_code_message(conn, msg)
            else:
                await plugin_registry.dispatch_ws(conn, str(channel), msg)
    except WebSocketDisconnect:
        pass
    finally:
        unregister_connection(conn)
        browser_provider.drop(conn)
        await terminals.close_all()
        await repl.close_all()
        await lsp.close_all()
        browser_manager.stop_for(conn)
        telemetry_task.cancel()
        files_task.cancel()
        library_task.cancel()
        docviewer_task.cancel()
        kb_task.cancel()
        research_task.cancel()
        crawl_task.cancel()
        code_task.cancel()
        symdex_task.cancel()
        lens_task.cancel()
        training_unsub()
        datasets_unsub()
        training_kernels.detach(conn)
        notebook_manager.detach(conn)
        await plugin_registry.run_ws_disconnect(conn)
