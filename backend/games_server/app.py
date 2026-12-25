"""Standalone game-server app. Run separately from a node's own backend:

    uv run uvicorn backend.games_server.app:app --port 9200

A node connects one authenticated socket per account to `/game-ws` and speaks the
`{"type": ...}` protocol in `models.py`. The `GameHub` is process-global so every
connection shares the same lobby of tables.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import (
    FastAPI,
    Header,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel

from backend.games_engine.base import list_games
from backend.games_server import auth, store
from backend.games_server.hub import GameHub

logger = logging.getLogger(__name__)


@asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    store.init_db()  # accounts + ratings + results + task bank
    from backend.games_server import task_bank

    task_bank.ensure_builtin()  # load the bundled bug-hunt starter set
    hub.town.start_loop()  # AgentTown's world clock (tick cadence from env)
    hub.matchmaker.start_loop()  # ranked queue sweep
    yield
    hub.matchmaker.stop_loop()
    hub.town.stop_loop()


app = FastAPI(title="horrible-dashboard game server", lifespan=_lifespan)


def _web_origins() -> list[str]:
    """Browser origins allowed to call this server's HTTP routes
    (`GAMES_WEB_ORIGINS`, comma-separated).

    Empty by default: every existing client is a node's backend, which is not a
    browser and needs no CORS. The standalone web client is a browser on some
    other origin (Vercel, say), and without an entry here every `fetch` it makes
    fails before reaching a route — while a websocket, which CORS does not
    govern, would connect fine, so the failure looks like a broken map loader.
    """
    raw = os.environ.get("GAMES_WEB_ORIGINS", "")
    return [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]


# No credentials, ever: the web client signs in with a bearer token it holds and
# attaches itself (`/auth/local/*`, `/auth/{provider}/web/*`, `/me`,
# `/account/handle`), so POST and `Authorization` have to be allowed. That is still
# nothing a page on another origin could ride — there are no cookies here for a
# browser to attach on someone's behalf, and a token has to be sent deliberately.
app.add_middleware(
    CORSMiddleware,
    allow_origins=_web_origins(),
    allow_origin_regex=os.environ.get("GAMES_WEB_ORIGIN_REGEX") or None,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
    allow_credentials=False,
)

# One lobby shared by every connection to this process. (AgentTown's tick cadence
# is env-tunable via TOWN_TICK_SECONDS — see town.py.)
hub = GameHub()


@app.get("/health")
def health() -> dict[str, object]:
    return {"status": "ok", "games": [g.id for g in list_games()]}


@app.get("/games")
def games() -> dict[str, object]:
    return {
        "games": [
            {
                "id": g.id,
                "name": g.name,
                "min_players": g.min_players,
                "max_players": g.max_players,
            }
            for g in list_games()
        ]
    }


@app.get("/leaderboard")
def leaderboard(game_id: str = "tictactoe", limit: int = 50) -> dict[str, object]:
    return {"game_id": game_id, "entries": store.leaderboard(game_id, limit)}


@app.get("/challenges/leaderboard")
def challenge_leaderboard(
    game_id: str = "tictactoe", limit: int = 50
) -> dict[str, object]:
    return {"game_id": game_id, "entries": store.challenge_leaderboard(game_id, limit)}


# ---- replays ----------------------------------------------------------------


def _viewer(authorization: str | None) -> str | None:
    """Resolve an optional `Authorization: Bearer <token>` to an account id (JWT or
    dev token — same resolution as `/game-ws` auth)."""
    if not authorization or not authorization.lower().startswith("bearer "):
        return None
    resolved = auth.resolve_token(authorization[7:].strip())
    return resolved["account_id"] if resolved else None


@app.get("/replays")
def replays_index(
    game_id: str | None = None,
    scope: str = "public",
    limit: int = 50,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Replay summaries: `scope=public` is the public replay browser; `scope=mine`
    lists the caller's own matches (participants always see theirs)."""
    if scope == "mine":
        viewer = _viewer(authorization)
        if viewer is None:
            return {"replays": [], "error": "sign in required"}
        entries = store.list_replays(
            game_id=game_id, account_id=viewer, limit=min(limit, 200)
        )
    else:
        entries = store.list_replays(
            game_id=game_id, public_only=True, limit=min(limit, 200)
        )
    return {"replays": entries}


@app.get("/replays/{replay_id}")
def replay_get(
    replay_id: str, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """One replay with its full event log — participants always; others only once
    published. Not-found and not-allowed are indistinguishable on purpose."""
    replay = store.get_replay(replay_id, viewer=_viewer(authorization))
    if replay is None:
        return {"error": "replay not found"}
    return {"replay": replay}


@app.post("/replays/{replay_id}/publish")
def replay_publish(
    replay_id: str, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Open a replay up to the public browser. Participants only."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    if not store.publish_replay(replay_id, viewer):
        return {"error": "replay not found"}
    return {"ok": True}


class _DevicePoll(BaseModel):
    device_code: str


@app.get("/auth/providers")
async def auth_providers() -> dict[str, Any]:
    """Which OAuth providers/flows this server is configured for
    (`{provider: {device, web}}`) — lets a client grey out a sign-in button with an
    explanation instead of opening a popup that immediately fails."""
    return auth.providers_available()


@app.post("/auth/github/start")
async def github_start() -> dict[str, Any]:
    """Begin GitHub device-flow sign-in. Returns the user_code + verification_uri the
    player enters at github.com."""
    try:
        return await auth.github_device_start()
    except ValueError as exc:
        return {"error": str(exc)}


@app.post("/auth/github/poll")
async def github_poll(body: _DevicePoll) -> dict[str, Any]:
    """Poll once for the token. `{pending: true}` until authorized, then `{token, account}`."""
    try:
        return await auth.github_device_poll(body.device_code)
    except Exception as exc:  # network / provider error — report, don't crash
        logger.warning("github poll failed: %s", exc)
        return {"error": str(exc)}


@app.post("/auth/google/start")
async def google_start() -> dict[str, Any]:
    """Begin Google device-flow sign-in (code entered at google.com/device)."""
    try:
        return await auth.google_device_start()
    except ValueError as exc:
        return {"error": str(exc)}


@app.post("/auth/google/poll")
async def google_poll(body: _DevicePoll) -> dict[str, Any]:
    """Poll once for the token. `{pending: true}` until authorized, then `{token, account}`."""
    try:
        return await auth.google_device_poll(body.device_code)
    except Exception as exc:  # network / provider error — report, don't crash
        logger.warning("google poll failed: %s", exc)
        return {"error": str(exc)}


# ---- local (email + password) sign-in ---------------------------------------
#
# These MUST stay above `/auth/{provider}/web/start` below: that route's `provider`
# is a path parameter, FastAPI matches in declaration order, and a `/auth/local/...`
# request would otherwise be swallowed by it. Same hazard the node's routes.py
# documents for its own `/auth/{provider}` block.
#
# Neither body is ever recorded by the observability panel — `/auth/local` is in
# `_REDACT_BODY_PREFIXES` (backend/modules/telemetry/instrument.py), because the
# request carries a plaintext password and the response carries a fresh JWT.


class _LocalSignup(BaseModel):
    email: str
    password: str
    username: str = ""


class _LocalLogin(BaseModel):
    email: str
    password: str


class _SetHandle(BaseModel):
    handle: str


class _EnrollDevice(BaseModel):
    node_id: str
    node_public_key: str
    ts: float
    sig: str


@app.post("/auth/local/signup")
async def local_signup(body: _LocalSignup) -> dict[str, Any]:
    """Create an email+password account. `{token, account}` on success, `{error}`
    with a user-facing message otherwise."""
    try:
        return auth.signup_local(body.email, body.password, body.username)
    except ValueError as exc:
        return {"error": str(exc)}


@app.post("/auth/local/login")
async def local_login(body: _LocalLogin) -> dict[str, Any]:
    """Check an email+password. The failure message is identical for an unknown
    address and a wrong password — on purpose, so this can't confirm who has an
    account here."""
    try:
        return auth.login_local(body.email, body.password)
    except ValueError as exc:
        return {"error": str(exc)}


@app.get("/me")
async def me(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    """The bearer's account, read fresh. The node calls this to learn a handle its
    stored token predates, and to pick up a username changed on another machine."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    return {"account": auth.account_payload(viewer)}


@app.post("/account/handle")
async def set_handle_route(
    body: _SetHandle, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Claim the caller's username — the globally unique `handle` the ladder and
    HorribleAssault both display. One-time: a claimed username cannot change."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    outcome = auth.set_account_handle(viewer, body.handle)
    if outcome == "locked":
        return {"error": "your username is permanent once claimed"}
    if outcome == "taken":
        return {"error": "that username is taken"}
    if outcome == "invalid":
        return {"error": "a username is 3-20 characters of a-z, 0-9, - or _"}
    return {"ok": True, "account": auth.account_payload(viewer)}


@app.post("/account/devices")
async def enroll_device_route(
    body: _EnrollDevice, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Make the calling machine one of the signed-in account's.

    **The account is the identity.** Its person key lives here, so every machine
    signed in to one account gets a certificate from the same key and is the same
    person to friends. Machines used to mint their own keys and bind them to the
    account, and two computers on one account took turns owning its username.

    The bearer proves the account; the signature proves the machine holds the node
    key it names (`store.enroll_challenge`). Returns the certificate, and the
    account's other machines so this one can reach them.
    """
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    outcome, cert = store.enroll_device(
        viewer, body.node_id, body.node_public_key, body.ts, body.sig
    )
    if cert is None:
        return {
            "error": {
                "stale": "this machine's clock is too far off to enroll",
                "unknown-account": "that account no longer exists",
            }.get(outcome, "the machine's proof did not verify")
        }
    others = [
        d
        for d in store.devices_for_person(str(cert["person_id"]))
        if d["node_id"] != body.node_id
    ]
    return {"ok": True, "cert": cert, "devices": others}


@app.delete("/account/devices/{node_id}")
async def remove_device_route(
    node_id: str, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Unlist a machine from the caller's account (sign-out)."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    store.remove_device(viewer, node_id)
    return {"ok": True}


@app.get("/directory/resolve")
async def directory_resolve(handle: str) -> dict[str, Any]:
    """`@handle` → the public directory entry, so a node can add them as a friend.

    Unauthenticated on purpose: a handle is already public (it is on the ladder),
    and requiring sign-in to look one up would mean you cannot be found by someone
    who has not signed in yet — which is exactly the person trying to add you.
    """
    entry = store.account_by_handle(handle)
    return {"entry": entry} if entry else {"error": "no such username"}


@app.get("/directory/search")
async def directory_search(q: str, limit: int = 10) -> dict[str, Any]:
    """Prefix-search usernames. Short queries return nothing rather than everyone."""
    return {
        "results": store.search_handles(q, limit),
        "min_prefix": store.MIN_SEARCH_PREFIX,
    }


class _PersonLookup(BaseModel):
    person_ids: list[str] = []


# ---- profiles: the part other people can see -------------------------------
#
# Your *own* profile still rides the `/game-ws` `profile_get`/`profile_set` frames —
# it is live state you already hold a socket for. Everyone else's is HTTP, and that
# split is the point: a profile you can only read over a game socket is a profile
# you can only read while playing, which is why nobody could see anyone's bio.


class _ProfilePatch(BaseModel):
    """Every field optional and patch-style: absent means "leave it alone".

    Clearing artwork is an explicit empty string, never a null — otherwise "don't
    touch my background" and "remove my background" would be the same request.
    """

    avatar: str | None = None
    bio: str | None = None
    avatar_url: str | None = None
    background_url: str | None = None
    background_id: str | None = None
    status_text: str | None = None
    showcase: list[dict[str, Any]] | None = None


class _CommentBody(BaseModel):
    body: str = ""


class _CardLookup(BaseModel):
    handles: list[str] = []


@app.post("/profiles/cards")
async def profile_cards_route(body: _CardLookup) -> dict[str, Any]:
    """Avatar, level and status for many people at once — what a *list* needs.

    POST rather than GET for the same two reasons as `/directory/people`: a
    roster's worth of names is too long for a query string, and who someone's
    friends are does not belong in a request log.

    Declared before `/profile/{handle}` is irrelevant here (different prefix), but
    it is still batched-only: there is deliberately no way to walk it.
    """
    return {"cards": store.profile_cards(body.handles)}


@app.get("/profile/{handle}")
async def get_profile_route(handle: str) -> dict[str, Any]:
    """Somebody else's profile, by username. Unauthenticated — a profile is public,
    the same way the ladder that shows their rating is."""
    profile = store.profile_by_handle(handle)
    if profile is None:
        return {"error": "no such player"}
    return {"profile": profile}


@app.post("/profile")
async def patch_profile_route(
    body: _ProfilePatch, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Update the caller's own profile."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    return {
        "profile": store.upsert_profile(
            viewer,
            avatar=body.avatar,
            bio=body.bio,
            avatar_url=body.avatar_url,
            background_url=body.background_url,
            background_id=body.background_id,
            status_text=body.status_text,
            showcase=body.showcase,
        )
    }


@app.post("/profile/media")
async def upload_media_route(
    request: Request,
    kind: str = "avatar",
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Upload a profile image. Body is the raw bytes; `Content-Type` declares the
    format and is checked against the bytes themselves.

    Raw body rather than multipart because there is exactly one file and no other
    fields — multipart would add a parser (and a dependency) to carry nothing.
    """
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    if kind not in ("avatar", "background"):
        return {"error": "kind must be 'avatar' or 'background'"}
    mime = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    # Read with the cap in hand: an unbounded `await request.body()` would buffer
    # whatever a caller sends before we ever get to reject it.
    data = b""
    async for chunk in request.stream():
        data += chunk
        if len(data) > store.MEDIA_MAX_BYTES:
            return {"error": f"image is larger than {store.MEDIA_MAX_BYTES // 1024} KB"}
    return store.store_media(viewer, kind, mime, data)


@app.get("/media/{sha}")
async def get_media_route(sha: str) -> Response:
    """Serve a stored image. Content-addressed, so it is immutable and cacheable
    forever — a profile view costs one request the first time and none after."""
    found = store.get_media(sha)
    if found is None:
        return Response(status_code=404)
    data, mime = found
    return Response(
        content=data,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=31536000, immutable", "ETag": sha},
    )


@app.get("/profile/{handle}/comments")
async def list_comments_route(
    handle: str, before: float | None = None
) -> dict[str, Any]:
    """A profile's comment wall, newest first."""
    profile = store.profile_by_handle(handle)
    if profile is None:
        return {"error": "no such player"}
    return {
        "comments": store.list_comments(profile["account_id"], before=before),
        "page": store.COMMENT_PAGE,
    }


@app.post("/profile/{handle}/comments")
async def add_comment_route(
    handle: str, body: _CommentBody, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Leave a comment on someone's wall. Signing in is required — an anonymous
    wall post is a spam vector with no upside."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    profile = store.profile_by_handle(handle)
    if profile is None:
        return {"error": "no such player"}
    comment = store.add_comment(profile["account_id"], viewer, body.body)
    if comment is None:
        return {"error": "comment was empty"}
    return {"comment": comment}


@app.delete("/profile/comments/{comment_id}")
async def hide_comment_route(
    comment_id: str, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    """Hide a comment. The wall's owner or the comment's author may; nobody else."""
    viewer = _viewer(authorization)
    if viewer is None:
        return {"error": "sign in required"}
    if not store.hide_comment(comment_id, viewer):
        return {"error": "not yours to remove"}
    return {"ok": True}


@app.post("/directory/people")
async def directory_people(body: _PersonLookup) -> dict[str, Any]:
    """Fabric `person_id`s → their ladder accounts, for the ones that have one.

    POST rather than GET despite being a read: a roster's worth of person ids is
    both too long for a query string and exactly the kind of thing that should not
    sit in server logs and browser history. Nothing here is secret — it is the same
    public slice `/directory/resolve` serves — but a list of *who someone's friends
    are* is a different disclosure from any single entry in it, and URLs leak by
    default.

    Unauthenticated for the same reason `/directory/resolve` is: the entries are
    public, and the caller is a node reconciling its own roster.
    """
    found = store.accounts_by_person(list(body.person_ids or []))
    return {"people": found, "max": store.MAX_PERSON_LOOKUP}


# ---- web (authorization-code) sign-in --------------------------------------
#
# The redirect flow behind the browser "Sign in" button. A pending login carries
# two secrets, mirroring the device flow: `login_id` is public (it rides in the
# browser URL as the OAuth `state`), while `retrieval_code` is private — only the
# node ever holds it, and only it can pull the minted JWT. So even someone who sees
# the browser URL cannot lift the token.

_WEB_LOGIN_TTL_S = 900  # 15 min, matching the device-code lifetime


class _WebLogin:
    def __init__(self, provider: str) -> None:
        self.provider = provider
        self.login_id = secrets.token_urlsafe(16)
        self.retrieval_code = secrets.token_urlsafe(32)
        self.created_at = time.time()
        # {token, account} on success, {error} on failure, None until the callback.
        self.result: dict[str, Any] | None = None


# login_id -> entry. Process-global (the server is single-process per machine).
_web_logins: dict[str, _WebLogin] = {}


def _purge_web_logins() -> None:
    now = time.time()
    for lid in [
        k for k, v in _web_logins.items() if now - v.created_at > _WEB_LOGIN_TTL_S
    ]:
        _web_logins.pop(lid, None)


def _public_base(request: Request) -> str:
    """The externally-reachable base URL, used to build the OAuth redirect_uri so it
    matches the provider's registered callback. `GAMES_PUBLIC_URL` pins it; otherwise
    we derive it from the request and force https off localhost (Fly terminates TLS,
    so the inbound request scheme can read as http)."""
    env = os.environ.get("GAMES_PUBLIC_URL")
    if env:
        return env.rstrip("/")
    base = str(request.base_url).rstrip("/")
    if "localhost" not in base and "127.0.0.1" not in base:
        base = base.replace("http://", "https://", 1)
    return base


def _web_login_page(message: str) -> HTMLResponse:
    """The tiny page the popup lands on; it reports status and closes itself."""
    safe = message.replace("<", "&lt;").replace(">", "&gt;")
    html = (
        "<!doctype html><html><head><meta charset='utf-8'><title>Sign-in</title></head>"
        "<body style='font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;"
        "display:flex;align-items:center;justify-content:center;height:100vh;margin:0'>"
        f"<div style='text-align:center;max-width:24rem;padding:1rem'><p style='font-size:1.05rem'>{safe}</p>"
        "<p style='color:#8b949e;font-size:0.85rem'>You can close this tab.</p></div>"
        "<script>setTimeout(function(){window.close();},1500);</script>"
        "</body></html>"
    )
    return HTMLResponse(html)


@app.post("/auth/{provider}/web/start")
async def web_start(provider: str, request: Request) -> dict[str, Any]:
    """Begin the redirect flow. Returns the `login_url` to open in the browser and the
    private `retrieval_code` the node polls with."""
    if provider not in ("github", "google"):
        return {"error": f"unknown provider {provider!r}"}
    cfg_error = auth.web_config_error(provider)
    if cfg_error:
        return {"error": cfg_error}
    _purge_web_logins()
    entry = _WebLogin(provider)
    _web_logins[entry.login_id] = entry
    login_url = f"{_public_base(request)}/auth/{provider}/login?lid={entry.login_id}"
    return {
        "login_url": login_url,
        "retrieval_code": entry.retrieval_code,
        "expires_in": _WEB_LOGIN_TTL_S,
    }


@app.get("/auth/{provider}/login")
async def web_login(provider: str, lid: str, request: Request) -> Any:
    """Redirect the browser on to the provider's consent page (302). `lid` is the
    pending login's public id, replayed as the OAuth `state`."""
    entry = _web_logins.get(lid)
    if entry is None or entry.provider != provider:
        return _web_login_page("This sign-in link is invalid or has expired.")
    redirect_uri = f"{_public_base(request)}/auth/{provider}/callback"
    try:
        url = auth.web_authorize_url(provider, entry.login_id, redirect_uri)
    except ValueError as exc:
        return _web_login_page(str(exc))
    return RedirectResponse(url, status_code=302)


@app.get("/auth/{provider}/callback")
async def web_callback(
    provider: str,
    request: Request,
    code: str = "",
    state: str = "",
    error: str = "",
) -> HTMLResponse:
    """The provider's redirect target: exchange the code and stash the result under the
    pending login (keyed by `state`) for the node to retrieve."""
    entry = _web_logins.get(state)
    if entry is None or entry.provider != provider:
        return _web_login_page("Sign-in session not found or expired.")
    if error:
        entry.result = {"error": error}
        return _web_login_page(f"Sign-in was cancelled ({error}).")
    redirect_uri = f"{_public_base(request)}/auth/{provider}/callback"
    try:
        entry.result = await auth.web_exchange(provider, code, redirect_uri)
        name = (entry.result.get("account") or {}).get("display_name") or "you"
        return _web_login_page(f"Signed in as {name}.")
    except Exception as exc:
        logger.warning("web callback exchange failed: %s", exc)
        entry.result = {"error": str(exc)}
        return _web_login_page("Sign-in failed. Return to the app and try again.")


class _WebPoll(BaseModel):
    retrieval_code: str


@app.post("/auth/{provider}/web/poll")
async def web_poll(provider: str, body: _WebPoll) -> dict[str, Any]:
    """The node polls here with its private `retrieval_code`. `{pending: true}` until the
    callback lands, then `{token, account}` (consumed once) or `{error}`."""
    _purge_web_logins()
    for lid, entry in list(_web_logins.items()):
        if entry.provider == provider and secrets.compare_digest(
            entry.retrieval_code, body.retrieval_code
        ):
            if entry.result is None:
                return {"pending": True}
            _web_logins.pop(lid, None)
            return entry.result
    return {"error": "sign-in session not found or expired"}


@app.get("/hassault/maps")
def hassault_maps() -> dict[str, Any]:
    """Maps a rated match can be played on.

    Bundled only, and that is the point rather than a shortfall: a map that exists
    on one player's disk cannot be adjudicated by anybody else.
    """
    from backend.games_server import hassault_rooms

    return {
        "maps": hassault_rooms.referee.maps(),
        # Where rated duels are fought; a client loads it before it queues.
        "duelMap": hassault_rooms.referee.duel_map(),
        # What a room on each map may open in, for the Create match menus.
        "modes": {
            m: hassault_rooms.referee.map_modes(m)
            for m in hassault_rooms.referee.maps()
        },
    }


def _mount_hassault_content() -> None:
    # Imported here rather than at the top: it loads the hassault package, and
    # the relay and the games hub should not depend on it importing cleanly.
    from backend.games_server.hassault_account import router as account_router
    from backend.games_server.hassault_content import router

    app.include_router(router)
    # Account data: settings, inventory, the XP ledger and the one-shot import.
    app.include_router(account_router)
    # Ratings: Glicko-2 from duels this server ran (`hassault_rating.py`).
    from backend.games_server.hassault_rating import router as rating_router

    app.include_router(rating_router)
    # The developer console, for a room's creator or an admin (`hassault_console.py`).
    from backend.games_server.hassault_console import router as console_router

    app.include_router(console_router)
    # Credits, keys, cases and StatTrak (`hassault_wallet.py`).
    from backend.games_server.hassault_wallet import router as wallet_router

    app.include_router(wallet_router)
    # Trades between players and the credit market (`hassault_trading.py`).
    from backend.games_server.hassault_trading import router as trading_router

    app.include_router(trading_router)


_mount_hassault_content()


@app.get("/api/hassault/rooms")
def hassault_rooms_list() -> dict[str, Any]:
    """Active rooms ticking on this server, for the public server browser."""
    from backend.games_server import hassault_rooms

    return {"rooms": hassault_rooms.referee.active_rooms()}


@app.get("/api/hassault/dj/current")
def hassault_dj_current() -> dict[str, Any]:
    """Return the active server-wide Clubhouse DJ track on this game server."""
    from backend.games_server import hassault_rooms

    return {"track": getattr(hassault_rooms.referee.server, "_dj_track", None)}


@app.get("/api/hassault/dj/media/{track_id}")
def hassault_dj_media(track_id: str, request: Request) -> Any:
    """Serve cached Clubhouse DJ audio with HTTP Range support."""
    from fastapi import HTTPException

    from backend.modules.hassault import dj
    from backend.modules.ranged_file import ranged_file_response

    path = dj.media_path(track_id)
    if path is None:
        raise HTTPException(status_code=404, detail="track not found")
    return ranged_file_response(path, request, default_mime="audio/mp4")


@app.get("/api/hassault/rooms/{room_id}")
def hassault_room_detail(room_id: str) -> dict[str, Any]:
    """One room and its roster, for a server browser that shows who is in."""
    from backend.games_server import hassault_rooms

    detail = hassault_rooms.referee.room_detail(room_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="that room has closed")
    return detail


@app.post("/api/hassault/matchmake")
async def hassault_matchmake(request: Request) -> dict[str, Any]:
    """Where to play: the room a search should join, opened if need be.

    The one matchmaking rule (`HassaultReferee.find_match`), for every client.
    The body is `{"map"?, "mode"?}`; the answer is a room in the shape
    `/api/hassault/rooms` lists, plus `opened`. `async` so it runs on the event
    loop the rooms tick on rather than on a worker thread beside it.
    """
    from backend.games_server import hassault_rooms

    try:
        body = await request.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        return hassault_rooms.referee.find_match(
            str(body.get("map") or "") or None,
            str(body.get("mode") or "") or None,
            maps=_map_list(body.get("maps")),
        )
    except (ValueError, LookupError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


def _map_list(raw: Any) -> list[str]:
    """The `maps` of a search body: strings only, and not an unbounded list."""
    if not isinstance(raw, list):
        return []
    return [str(m) for m in raw[:32] if isinstance(m, str) and m]


async def _json_body(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _lobby_call(call: Any) -> dict[str, Any]:
    """Run one lobby verb; a refusal is a 409 carrying the lobby's own words."""
    try:
        return call()
    except (ValueError, LookupError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/hassault/lobbies")
async def hassault_lobby_create(request: Request) -> dict[str, Any]:
    """Open a lobby: a code to share, and this member's token."""
    from backend.games_server import hassault_lobby

    body = await _json_body(request)
    return _lobby_call(lambda: hassault_lobby.book.create(body.get("name")))


@app.post("/api/hassault/lobbies/{code}/join")
async def hassault_lobby_join(code: str, request: Request) -> dict[str, Any]:
    from backend.games_server import hassault_lobby

    body = await _json_body(request)
    return _lobby_call(lambda: hassault_lobby.book.join(code, body.get("name")))


@app.get("/api/hassault/lobbies/{code}")
async def hassault_lobby_state(code: str, token: str = "") -> dict[str, Any]:
    """The lobby as this member sees it. Polled; asking is the heartbeat."""
    from backend.games_server import hassault_lobby

    return _lobby_call(lambda: hassault_lobby.book.state(code, token))


@app.post("/api/hassault/lobbies/{code}/leave")
async def hassault_lobby_leave(code: str, request: Request) -> dict[str, bool]:
    from backend.games_server import hassault_lobby

    body = await _json_body(request)
    return {"left": hassault_lobby.book.leave(code, str(body.get("token") or ""))}


@app.post("/api/hassault/lobbies/{code}/play")
async def hassault_lobby_play(code: str, request: Request) -> dict[str, Any]:
    """The leader looks for one room with a seat for every member."""
    from backend.games_server import hassault_lobby, hassault_rooms

    body = await _json_body(request)
    return _lobby_call(
        lambda: hassault_lobby.book.play(
            code,
            str(body.get("token") or ""),
            hassault_rooms.referee.find_match,
            maps=_map_list(body.get("maps")),
            mode=str(body.get("mode") or "") or None,
        )
    )


@app.websocket("/hassault-ws")
async def hassault_ws(websocket: WebSocket) -> None:
    """A rated or casual HorribleAssault match, simulated **here**.

    The same `MatchServer` the node runs, on a machine no player controls — which
    is what makes the result worth recording. See `hassault_rooms` for why this is
    the trust boundary and storage never was.

    The wire is the node's own `hassault` channel envelope
    (`{channel, event, data}`), so a client speaks one protocol whether the room
    is on its own node or here. Identity comes from the query string: either a
    verified account token, or an anonymous guest session (?guest=1&name=...).
    """
    from backend.games_server import hassault_rooms

    token = websocket.query_params.get("token", "")
    is_guest = websocket.query_params.get("guest") in ("1", "true", "yes")
    guest_name = websocket.query_params.get("name", "").strip()
    session = auth.resolve_token(token) if token else None

    if session is None and is_guest:
        guest_id = f"guest_{uuid.uuid4().hex[:8]}"
        clean_name = guest_name[:16] if guest_name else f"Guest-{guest_id[-4:]}"
        session = {
            "account_id": guest_id,
            "display_name": clean_name,
            "is_guest": True,
        }
    elif session is None:
        await websocket.close(code=1008, reason="sign in to play a rated match")
        return

    await websocket.accept()
    conn = hassault_rooms.SeatConn(
        websocket,
        session["account_id"],
        session["display_name"],
        is_guest=session.get("is_guest", False),
    )
    referee = hassault_rooms.referee
    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(msg, dict) or msg.get("channel") != "hassault":
                continue
            event = str(msg.get("event") or "")
            data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
            if event == "join":
                from backend.modules.hassault.match import parse_caps

                conn.wire_caps = parse_caps(data)
                try:
                    welcome = await referee.join(
                        conn,
                        str(data.get("map") or ""),
                        str(data.get("room") or "") or None,
                        new=bool(data.get("new")),
                        mode=str(data.get("mode") or "") or None,
                        loadout=data.get("loadout"),
                    )
                except (ValueError, LookupError) as exc:
                    await conn.send_json(
                        {
                            "channel": "hassault",
                            "event": "error",
                            "data": {"message": str(exc), "code": "join_refused"},
                        }
                    )
                    continue
                await conn.send_json(
                    {"channel": "hassault", "event": "welcome", "data": welcome}
                )
                dj_track = getattr(referee.server, "_dj_track", None)
                if dj_track is not None:
                    await conn.send_json(
                        {"channel": "hassault", "event": "dj_track", "data": dj_track}
                    )
            elif event == "input":
                referee.apply_input(conn, data)
            elif event == "duel_queue":
                try:
                    status = await referee.queue_duel(conn)
                except ValueError as exc:
                    await conn.send_json(
                        {
                            "channel": "hassault",
                            "event": "error",
                            "data": {"message": str(exc), "code": "duel_refused"},
                        }
                    )
                    continue
                if status.get("queued"):
                    await conn.send_json(
                        {"channel": "hassault", "event": "duel_queue", "data": status}
                    )
            elif event == "duel_cancel":
                referee.cancel_duel(conn)
                await conn.send_json(
                    {
                        "channel": "hassault",
                        "event": "duel_queue",
                        "data": {"queued": False},
                    }
                )
            elif event == "loadout":
                chosen = referee.apply_loadout(conn, data)
                if chosen is not None:
                    await conn.send_json(
                        {"channel": "hassault", "event": "loadout", "data": chosen}
                    )
            elif event in ("add_bot", "remove_bot"):
                # The menu's "host with N bots" and the pane's bot buttons. Was
                # unhandled here, so a room opened from the browser with bots
                # asked for opened with none and nobody was told. Same rule as
                # the console's `server.bots.*`, checked against this socket's
                # own account — which is what lets a guest host add bots too.
                from backend.games_server.hassault_console import socket_bots

                refused = await socket_bots(conn, event, data)
                if refused:
                    # As a refused setting is: a notice, not a match error.
                    await conn.send_json(
                        {
                            "channel": "hassault",
                            "event": "room_settings_refused",
                            "data": {"message": refused},
                        }
                    )
            elif event == "console_exec":
                # The native client's console. Answered on the socket it came
                # in on, for the room that socket is seated in.
                from backend.games_server.hassault_console import socket_console

                await conn.send_json(
                    {
                        "channel": "hassault",
                        "event": "console_res",
                        "data": await socket_console(conn, data),
                    }
                )
            elif event == "room_set":
                refused = await referee.set_room_setting(conn, data)
                if refused:
                    # Not `error`: a client treats that as the match failing,
                    # and a refused setting is only an answer to the console.
                    await conn.send_json(
                        {
                            "channel": "hassault",
                            "event": "room_settings_refused",
                            "data": {"message": refused},
                        }
                    )
            elif event == "ping":
                # Answered here, not by whoever sits in front: the round trip a
                # player feels is to the machine simulating them. The client's
                # clock comes back untouched, as the node's channel does.
                await conn.send_json(
                    {
                        "channel": "hassault",
                        "event": "pong",
                        "data": {
                            # A number or nothing: a public socket should not
                            # echo an arbitrary object back at whoever sent it.
                            "t": t
                            if isinstance(t := data.get("t"), (int, float))
                            else None,
                            "serverT": round(time.time() * 1000),
                        },
                    }
                )
            elif event == "chat":
                refused = await referee.chat(conn, data)
                if refused and refused != "empty":
                    await conn.send_json(
                        {
                            "channel": "hassault",
                            "event": "chat_refused",
                            "data": {"reason": refused},
                        }
                    )
            elif event == "voice":
                # The radio indicator, as the node's channel relays it: team
                # comms, so only teammates learn who is keying the mic.
                entry = referee.server.player_for(conn)
                if entry is not None:
                    room, player = entry
                    await referee.server.broadcast_event(
                        room,
                        "voice",
                        {
                            "playerId": player.id,
                            "playerName": player.name,
                            "team": player.team,
                            "transmitting": bool(data.get("transmitting", False)),
                        },
                        exclude=player.id,
                        team=player.team,
                    )
            elif event in ("lobby_voice", "lobby_signal"):
                entry = referee.server.player_for(conn)
                if entry is not None:
                    room, player = entry
                    if event == "lobby_signal":
                        target_id = str(data.get("to") or "")
                        for p in room.players.values():
                            if p.id == target_id:
                                await p.conn.send_json(
                                    {
                                        "channel": "hassault",
                                        "event": "lobby_signal",
                                        "data": {
                                            "from": player.id,
                                            "signal": data.get("signal"),
                                        },
                                    }
                                )
                                break
                    elif event == "lobby_voice":
                        await referee.server.broadcast_event(
                            room,
                            "lobby_voice",
                            {
                                "from": player.id,
                                "on": bool(data.get("on")),
                                "muted": bool(data.get("muted")),
                            },
                            player.id,
                        )
            elif event == "respawn":
                entry = referee.server.player_for(conn)
                if entry is not None:
                    room, player = entry
                    # The *room* decides — it holds the respawn clock. A client
                    # asking is a request, exactly as it is on a node.
                    room.respawn(player)
            elif event == "leave":
                result = await referee.leave(conn)
                if result is not None:
                    # Sent back before the socket goes: this is how the player's
                    # node learns what happened, and it is the *server's* account
                    # of it — the node records it under `authority="server"`
                    # because it was told, not because it worked anything out.
                    await conn.send_json(
                        {"channel": "hassault", "event": "result", "data": result}
                    )
    except WebSocketDisconnect:
        pass
    finally:
        conn.closed = True
        # Recorded here too: a player who closed the game is a player whose
        # session ended, and the common case is a disconnect rather than a
        # polite `leave`.
        try:
            await referee.leave(conn)
        except Exception:
            logger.exception("hassault: leaving on disconnect failed")


@app.websocket("/game-ws")
async def game_ws(websocket: WebSocket) -> None:
    await websocket.accept()
    session = hub.connect(websocket)
    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if isinstance(msg, dict):
                await hub.handle(session, msg)
    except WebSocketDisconnect:
        pass
    finally:
        await hub.disconnect(session)


# ---- peer relay -----------------------------------------------------------------
#
# The rendezvous broker two dashboards use to reach each other across NATs. Hosted
# here because this is the one public service every node already talks to (sign-in,
# the username directory), so a friend at another house is reachable with no
# port-forward, VPN or second deployment. Registration is proven with the node key,
# frames are pinned to their sender, and relayed envelopes are signed end to end but
# not encrypted. See backend/relay_broker.py and docs/modules/social.mdx.
from backend import relay_broker as _relay_broker  # noqa: E402

app.add_api_websocket_route("/relay-ws", _relay_broker.relay_ws)


@app.get("/relay/health")
def relay_health() -> dict[str, object]:
    return {"status": "ok", "clients": len(_relay_broker._clients)}


# The native client as a file (`/download/hAssault.exe`). Registered before the web
# client below for the reason that mount gives: a mount at `/` matches every path.
from backend.games_server.downloads import router as _downloads_router  # noqa: E402

app.include_router(_downloads_router)


from fastapi.staticfiles import StaticFiles  # noqa: E402


class WebClientFiles(StaticFiles):
    """The browser game's build, with caching that survives a deploy.

    Vite names every bundle by its content (`assets/index-<hash>.js`), so those
    never change and are cached for a year. `index.html` is the one file that
    names them, and with no `Cache-Control` a browser caches it heuristically
    (a tenth of its age since `Last-Modified`): a deploy then kept loading the
    previous bundle names, and the new client did not appear. It is `no-cache`,
    revalidated on every load by its ETag, so a deploy shows at the next one.
    """

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if path.replace(os.sep, "/").startswith("assets/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        elif response.media_type == "text/html":
            response.headers["Cache-Control"] = "no-cache"
        return response


def _mount_web_client() -> None:
    """Serve the standalone browser game (`apps/assault-web` build) at `/`.

    Same origin as the API and `/hassault-ws`, so the client needs no backend URL
    and no CORS entry. Mounted last: a mount at `/` matches every path, and only
    routes registered before it win. Absent in dev (Vite serves the client), so
    skip quietly — the image's COPY is what makes a missing build fail loudly.
    """
    from pathlib import Path

    default = Path(__file__).resolve().parents[2] / "apps" / "assault-web" / "dist"
    web_dir = Path(os.environ.get("GAMES_WEB_DIR") or default)
    if (web_dir / "index.html").is_file():
        app.mount("/", WebClientFiles(directory=web_dir, html=True), name="web")


_mount_web_client()
