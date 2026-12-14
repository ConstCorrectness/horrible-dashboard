"""Clubhouse account onboarding via the unofficial mobile API.

Clubhouse has no public API; like Clubdeck, we speak the reverse-engineered
mobile client protocol (phone number -> SMS code -> token). The client-version
headers below date from public documentation of that protocol and may need
bumping if Clubhouse rejects them. The auth token is stored server-side only
(``$HORRIBLE_DATA_DIR/clubhouse-auth.json``) and never sent to the frontend.
"""

import asyncio
import json
import logging
import os
import platform
import re
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, UploadFile

from backend.modules.clubhouse.models import (
    BlockChannelUserRequest,
    Channel,
    ChannelList,
    ChatPermission,
    ChatPermissionRequest,
    ClubdeckAvailability,
    ClubhouseStatus,
    GifReactionRequest,
    ReactionRequest,
    RoomAudience,
    CompleteAuthRequest,
    CreateChannelRequest,
    FollowingList,
    HandRequest,
    HandraiseSettingsRequest,
    InviteUserRequest,
    JoinChannelResult,
    JoinHouseRequest,
    JoinHouseResult,
    HandraisePermission,
    MakeModeratorRequest,
    MuteRequest,
    RejectSpeakerInviteRequest,
    SendChannelMessageRequest,
    SocialClubDetail,
    SocialClubList,
    SocialClubSummary,
    StartAuthRequest,
    StartAuthResult,
    TokenConnectRequest,
    UninviteSpeakerRequest,
    UpdateBioRequest,
    UpdateNameRequest,
    UpdateTopicRequest,
    UpdateUsernameRequest,
    ChatSettingsRequest,
)
from backend.modules.clubhouse import voice
from backend.modules.telemetry.instrument import instrumented_client
from backend import jsonstore, paths

router = APIRouter(prefix="/clubhouse", tags=["clubhouse"])
logger = logging.getLogger(__name__)

# Wire values for Clubhouse's ``handraise_queue_setting``, read off the 26.08.30
# client's HandraiseQueueSettings enum (serialized as a bare int).  Kept as the
# single place a number is produced so no caller passes one in — see the note on
# HandraisePermission for why an int crossing our own boundary is a hazard.
_HANDRAISE_QUEUE_SETTING = {
    HandraisePermission.open_mic: 0,
    HandraisePermission.locked: 1,
    HandraisePermission.everyone: 2,
    HandraisePermission.followed_by_speakers: 3,
}

# ``set_chat_permission`` takes a bare int too.  These are the values a room
# serves in its own ``chat_permission_options`` (verified live 2026-09-10).
_CHAT_PERMISSION = {
    ChatPermission.everyone: 1,
    ChatPermission.host_followers: 2,
    ChatPermission.trusted_followers: 3,
}

# ``source`` is the client's SourceLocation enum, and it goes on the wire as the
# enum's int *code* -- not its name, and not its ordinal (SEARCH is ordinal 8
# but code 9).  Sending a string is refused: ``/follow`` answered "A valid
# integer is required." for as long as we sent ``"feed"``.
_SOURCE_PROFILE = 4
_SOURCE_CHANNEL = 5

_SECRET_FIELDS = re.compile(r'"(auth_token|refresh_token|access_token)"\s*:\s*"[^"]*"')


def _data_dir() -> Path:
    return paths.data_dir()


def _auth_path() -> Path:
    return _data_dir() / "clubhouse-auth.json"


def _install_device_id() -> str:
    """This install's own device id, generated once, as the mobile client would."""
    path = _data_dir() / "clubhouse-device-id"
    if path.is_file():
        return path.read_text().strip()
    device_id = str(uuid.uuid4()).upper()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(device_id)
    return device_id


def _device_id() -> str:
    """The ``CH-DeviceId`` every request presents.

    Clubhouse issues a session to a device, and a real client never changes its
    device id mid-session -- Clubdeck sends the ``deviceId`` saved beside its
    token.  So a connected session's device id wins on *every* call, including
    the unauthenticated ones and the auth helper, not only the authed routes
    that pass it explicitly.  Otherwise this install's own id.
    """
    path = _auth_path()
    if path.is_file():
        try:
            saved = json.loads(path.read_text()).get("device_id")
        except (ValueError, AttributeError):
            saved = None
        if isinstance(saved, str) and saved:
            return saved
    return _install_device_id()


def _adopt_device_id(device_id: str) -> None:
    """Make ``device_id`` this install's own, so it outlives the session.

    After connecting a session issued to another client's device (Clubdeck's),
    a later sign-in from this machine should present that same device rather
    than a stranger Clubhouse has never seen.
    """
    jsonstore.write_text(_data_dir() / "clubhouse-device-id", device_id)


def _get_helper_path() -> Path | None:
    import platform
    import subprocess

    base_dir = Path(__file__).parent / "auth_helper"

    system = platform.system().lower()
    if system == "windows":
        rid = "win-x64"
        bin_name = "ch-auth-helper.exe"
    elif system == "darwin":
        rid = "osx-arm64" if platform.machine() == "arm64" else "osx-x64"
        bin_name = "ch-auth-helper"
    else:
        rid = "linux-x64"
        bin_name = "ch-auth-helper"

    bin_path = base_dir / "bin" / bin_name
    src_path = base_dir / "Program.cs"
    needs_build = not bin_path.is_file() or (
        src_path.is_file() and bin_path.stat().st_mtime < src_path.stat().st_mtime
    )
    if needs_build:
        bin_path.unlink(missing_ok=True)
        logger.info("Compiling Clubhouse auth helper for %s...", rid)
        base_dir.mkdir(parents=True, exist_ok=True)
        try:
            subprocess.run(
                [
                    "dotnet",
                    "publish",
                    str(base_dir / "ch-auth-helper.csproj"),
                    "-c",
                    "Release",
                    "-r",
                    rid,
                    "--self-contained",
                    "false",
                    "-o",
                    str(base_dir / "bin"),
                ],
                check=True,
                capture_output=True,
            )
        except FileNotFoundError:
            logger.info(
                "dotnet not found on PATH; using direct httpx Clubhouse auth flow"
            )
            return None
        except subprocess.CalledProcessError as err:
            logger.warning(
                "Failed to compile ch-auth-helper (%s); falling back to httpx",
                err.stderr.decode(errors="replace").strip(),
            )
            return None
    return bin_path if bin_path.is_file() else None


# ch-auth-helper exits 1 on every non-2xx and wraps Clubhouse's reply in its own
# error string: ``{"error": "Clubhouse returned status 400: {...}"}`` (Program.cs).
_HELPER_UPSTREAM = re.compile(
    r"^Clubhouse returned status \d+: (\{.*\})\s*$", re.DOTALL
)


def _upstream_reply(err_msg: object) -> dict[str, Any] | None:
    """Clubhouse's own JSON reply out of a helper failure, if it carried one."""
    if not isinstance(err_msg, str):
        return None
    match = _HELPER_UPSTREAM.match(err_msg)
    if not match:
        return None
    try:
        reply = json.loads(match.group(1))
    except ValueError:
        return None
    return reply if isinstance(reply, dict) else None


async def _ch_auth_flow_post(
    action: str, phone_number: str, extra_arg: str, device_id: str
) -> dict[str, Any]:
    """Direct httpx path for ``start`` / ``complete`` when ``ch-auth-helper`` is absent."""
    if action == "start":
        path = "/start_phone_number_auth"
        payload: dict[str, Any] = {"phone_number": phone_number}
    elif action == "complete":
        path = "/complete_phone_number_auth"
        payload = {
            "phone_number": phone_number,
            "verification_code": extra_arg,
        }
    else:
        raise HTTPException(
            status_code=400, detail=f"Authentication failed: Unknown action: {action}"
        )

    try:
        # Plain httpx.AsyncClient (not instrumented_client) so the response to
        # `/complete_phone_number_auth`, which carries the minted `auth_token`
        # and `refresh_token`, never enters the telemetry ring buffer.
        async with httpx.AsyncClient(timeout=15) as client:
            res = await client.post(
                f"{_api_base()}{path}",
                json=payload,
                headers=_auth_flow_headers(device_id),
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Clubhouse unreachable: {exc}"
        ) from exc

    raw_text = res.text.strip()
    logger.info(
        "ch-auth-http [%s] status=%d body=%s",
        action,
        res.status_code,
        _SECRET_FIELDS.sub(r'"\1":"<redacted>"', raw_text),
    )

    try:
        data = res.json()
    except ValueError as err:
        if not res.is_success:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Authentication failed: Clubhouse returned status "
                    f"{res.status_code}: {raw_text[:300]}"
                ),
            ) from err
        raise HTTPException(
            status_code=500, detail="Invalid response from auth helper"
        ) from err

    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Invalid response from auth helper")
    logger.info("ch-auth-http [%s] response keys: %s", action, sorted(data))
    return data


async def _run_helper(
    action: str, phone_number: str, extra_arg: str = ""
) -> dict[str, Any]:
    device_id = _device_id()
    bin_path = _get_helper_path()
    if bin_path is None:
        return await _ch_auth_flow_post(action, phone_number, extra_arg, device_id)

    cmd = [str(bin_path), action, phone_number]
    if action == "start":
        cmd.append("")
    elif extra_arg:
        cmd.append(extra_arg)

    cmd.append(device_id)

    # Use subprocess.run in a thread instead of asyncio.create_subprocess_exec
    # because uvicorn's event loop on Windows does not support subprocess transports.
    result = await asyncio.to_thread(subprocess.run, cmd, capture_output=True)
    stdout = result.stdout
    stderr = result.stderr

    # Redacted: a successful ``complete`` prints the session's auth token, and
    # this line used to write it verbatim into ``logs/backend.log``.
    logger.info(
        "ch-auth-helper [%s] exit=%d stdout=%s stderr=%s",
        action,
        result.returncode,
        _SECRET_FIELDS.sub(r'"\1":"<redacted>"', stdout.decode().strip()),
        stderr.decode().strip(),
    )

    if result.returncode != 0:
        err_msg = stderr.decode().strip() or stdout.decode().strip()
        try:
            data = json.loads(stdout.decode())
            if "error" in data:
                err_msg = data["error"]
        except Exception:
            pass
        # A rejection Clubhouse explained goes back to the route, which reads its
        # ``error_message``.  Raising here on the exit code alone is what kept
        # ``start_auth``'s attestation-gate message from ever being reached.
        upstream = _upstream_reply(err_msg)
        if upstream is not None:
            return upstream
        raise HTTPException(status_code=400, detail=f"Authentication failed: {err_msg}")

    try:
        data = json.loads(stdout.decode())
        logger.info("ch-auth-helper [%s] response keys: %s", action, sorted(data))
        return data
    except json.JSONDecodeError as err:
        raise HTTPException(
            status_code=500, detail="Invalid response from auth helper"
        ) from err


def _api_base() -> str:
    return os.environ.get("HORRIBLE_CLUBHOUSE_API", "https://www.clubhouseapi.com/api")


def _auth_flow_headers(device_id: str | None = None) -> dict[str, str]:
    """Headers for ``/start_phone_number_auth`` and ``/complete_phone_number_auth``.

    Clubdeck keeps two profiles in memory: its regular ``profile`` for normal API
    calls, and ``clubdeckProfile`` used *only* on ``requestMobileAuth`` and
    ``completeMobileAuth``.  That auth profile sends ``User-Agent:
    clubhouse/android/clubdeck/2578`` (decrypted at startup from Clubdeck's
    ``release/version.json`` and scrubbed before writing ``profile.json``), which
    Clubhouse exempts from the Android Play Integrity / reCAPTCHA
    ``AttestationRequest`` gate on ``/start_phone_number_auth``.

    Room and authenticated routes must still use ``_headers`` (the current Android
    client version/build), because Clubhouse gates in-room actions on a current
    mobile build.
    """
    return {
        "Accept": "application/json",
        "Accept-Language": "en-US;q=1",
        "CH-Languages": "en-US",
        "CH-Locale": "en_US",
        "CH-AppVersion": "24.01.02",
        "CH-AppBuild": "3375",
        "CH-DeviceId": device_id or _device_id(),
        "CH-UserID": "(null)",
        "User-Agent": "clubhouse/android/clubdeck/2578",
    }


def _headers(device_id: str | None = None) -> dict[str, str]:
    # The 26.12.03 client's own values for authenticated/room calls. ``CH-AppBuild``
    # is the numeric build, not the version string: sending "26.07.07" in both was
    # tolerated until 2026-09-10, when Clubhouse began answering "Please upgrade your
    # app". Read both off the new APK when bumping; note that `/start_phone_number_auth`
    # and `/complete_phone_number_auth` use `_auth_flow_headers` (and the matching
    # constants in `Program.cs`) instead so they take Clubdeck's attestation exemption.
    #
    # Bumped from 26.08.30/1038152 on 2026-09-20, which by then was refusing
    # `/mute_speaker`, `/become_speaker` and `/audience_reply` outright (161, 46 and
    # 21 times in one session) while leaving sign-in and chat working — the gate is
    # per feature, so a stale pair reads as a pane with dead buttons.
    #
    # Bumped from 26.09.16/1038456 to 26.11.12/1039311 on 2026-11-17, and again to
    # 26.11.19/1039414 on 2026-11-25 after 26.11.12/1039311 began failing `/audience_reply`
    # ("We're rolling out new room changes! Please upgrade your app...") and self
    # `/mute_speaker` ("Sorry, they need to update their app before this feature will
    # work on them!") inside live rooms (`com.clubhouse.app` 26.11.19, versionCode
    # `1039414`). `aapt` on the 26.08.30 APK returns `versionCode='1038152'
    # versionName='26.08.30'` — the pair read out of the interceptor by hand — which
    # establishes that the manifest versionName/versionCode are the two wire values.
    #
    # Bumped from 26.11.19/1039414 to 26.12.03/1039546 on 2026-12-09: the
    # photo-history upload (`/update_photo` with `file` + `full_file` parts) is still
    # refused under 26.11.19 with "Clubhouse now has photo histories with full size
    # uploads. Please update your app". The manifest pair came off the XAPK's
    # manifest.json; `1039546` occurs 3 times across classes{,2,3}.dex (once in
    # classes2.dex beside `CH-AppBuild`) and `1039414` 0 times.
    app_version, app_build = "26.12.03", "1039546"
    return {
        "Accept": "application/json",
        "Accept-Language": "en-US",
        "CH-Languages": "en-US",
        "CH-Locale": "en_US",
        "CH-AppBuild": app_build,
        "CH-AppVersion": app_version,
        "CH-DeviceId": device_id or _device_id(),
        "User-Agent": f"clubhouse/android/{app_build}",
    }


def _auth_headers(
    token: str, user_id: int, device_id: str | None = None
) -> dict[str, str]:
    return {
        **_headers(device_id),
        "Authorization": f"Token {token}",
        "CH-UserID": str(user_id),
    }


#: Clubhouse's phrasings for "this client is too old", which it applies per feature
#: rather than at sign-in — so an account works, rooms open, and only *some buttons*
#: stop.
#:
#: The wording is actively misleading on the self-directed calls. `/mute_speaker`
#: answers "**they** need to update **their** app", which reads as a problem with the
#: person you are muting; on a self-mute "they" is us. Relayed verbatim it sends
#: whoever debugs it to look at the other user, or at the UI, and the actual fix — two
#: constants in `_headers` — is nowhere in view.
_UPGRADE_GATE = re.compile(
    r"(?:update|upgrade)\s+(?:your|their)\s+app|please\s+upgrade", re.I
)

#: Where the fix lives, said once so every gated button says the same thing.
_UPGRADE_FIX = (
    "this node's Clubhouse client-version headers are stale — bump CH-AppVersion "
    "and CH-AppBuild in backend/modules/clubhouse/routes.py (_headers), reading "
    "both off a current Android APK (keep _auth_flow_headers and Program.cs "
    "separate on Clubdeck's auth profile)"
)


def _raise_for_upstream(res: httpx.Response, path: str) -> None:
    """Relay an upstream error as an HTTPException carrying Clubhouse's message.

    ``should_leave: true`` on an error is Clubhouse saying the account is not in
    that room -- ``get_channel`` answers it for a room we never joined, were
    moved out of, or that has ended.  Room reads all require membership, so
    that becomes a 409 saying so, rather than a bare ``Invalid request.`` that
    reads like a malformed payload and sends whoever debugs it the wrong way.
    """
    if res.status_code < 400:
        return
    # Cloudflare's "Application temporarily unavailable" page: Clubhouse's edge
    # is refusing to pass the request to its Django app at all (a recurring,
    # intermittent gate on the authenticated path -- `me`, `get_feed_v3`, join,
    # send).  It is not our payload and not the token: surfaced as a raw 502 of
    # HTML it reads like a bug on our side, so map it to a clean 503.  In
    # particular token-connect must NOT treat a token as invalid here -- `/me`
    # never actually checked it.
    if (
        res.status_code in (502, 503, 504)
        and "temporarily unavailable" in res.text.lower()
    ):
        logger.warning("Clubhouse edge unavailable (503) for %s", path)
        raise HTTPException(
            status_code=503,
            detail="Clubhouse is temporarily unavailable — its API edge is "
            "refusing requests right now (this is on Clubhouse's side, not your "
            "account or token). Try again in a little while.",
        )
    message = res.text[:300]
    should_leave = False
    try:
        body = res.json()
        message = body.get("error_message") or message
        should_leave = body.get("should_leave") is True
    except (ValueError, AttributeError):
        pass
    status_code = res.status_code if 400 <= res.status_code < 500 else 502
    logger.warning("Clubhouse API error for %s: %s %s", path, status_code, message)
    if "photo histories" in message.lower():
        # `/update_photo`'s own refusal. It reads like the version gate but is not
        # one: it persisted with the current 26.12.03 headers, the client's full
        # User-Agent and both `file` + `full_file` parts (2026-12-09), so pointing at
        # `_headers` here would send whoever debugs it after the wrong fix.
        raise HTTPException(
            status_code=status_code,
            detail="Clubhouse refused the photo upload. Its photo-history check "
            "rejects this node's uploads even with current version headers; change "
            "the picture in the Clubhouse app for now. "
            f"(Clubhouse said: {message})",
        )
    if _UPGRADE_GATE.search(message):
        # Named rather than relayed. This gate is why a working account still has a
        # dead mute button, a dead hand-raise and a dead join-stage all at once, and
        # nothing in Clubhouse's own wording connects those three to one cause.
        raise HTTPException(
            status_code=status_code,
            detail=f"Clubhouse rejected this as an out-of-date client: {_UPGRADE_FIX}. "
            f"(Clubhouse said: {message})",
        )
    if should_leave:
        raise HTTPException(
            status_code=409,
            detail=f"Clubhouse: not in this room ({message}) -- join it first",
        )
    raise HTTPException(status_code=status_code, detail=f"Clubhouse: {message}")


async def _ch_authed_post(
    path: str,
    payload: dict[str, Any],
    token: str,
    user_id: int,
    device_id: str | None = None,
) -> dict[str, Any]:
    """POST to an authenticated Clubhouse endpoint; tests monkeypatch this seam."""
    try:
        async with instrumented_client(timeout=15) as client:
            res = await client.post(
                f"{_api_base()}{path}",
                json=payload,
                headers=_auth_headers(token, user_id, device_id),
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Clubhouse unreachable: {exc}"
        ) from exc
    if path == "/become_speaker" and res.status_code == 400:
        # In Open Stage rooms (`handraise_queue_setting: 0`) where auto-mod
        # requires host approval (`user_capabilities.auto_mod.must_request_stage`),
        # `/become_speaker` routes the caller into the host's stage queue and
        # answers HTTP 400 `{"success": false, "error_message": "Your request was
        # sent to the host", "error_code": "channel_routed_to_queue"}`. That is a
        # queued stage request, not a failure.
        try:
            body = res.json()
        except ValueError:
            body = None
        if (
            isinstance(body, dict)
            and body.get("error_code") == "channel_routed_to_queue"
        ):
            msg = body.get("error_message") or "Your request was sent to the host"
            logger.info("Clubhouse routed /become_speaker to host queue: %s", msg)
            return {
                "success": True,
                "queued": True,
                "message": msg,
            }
    _raise_for_upstream(res, path)
    return res.json()


async def _ch_authed_get(
    path: str,
    token: str,
    user_id: int,
    device_id: str | None = None,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """GET an authenticated Clubhouse endpoint; tests monkeypatch this seam."""
    try:
        async with instrumented_client(timeout=15) as client:
            res = await client.get(
                f"{_api_base()}{path}",
                headers=_auth_headers(token, user_id, device_id),
                params=params,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Clubhouse unreachable: {exc}"
        ) from exc
    _raise_for_upstream(res, path)
    return res.json()


def _require_auth() -> dict[str, Any]:
    """Load the stored session or 409 if the account isn't connected."""
    path = _auth_path()
    if not path.is_file():
        raise HTTPException(status_code=409, detail="Clubhouse not connected")
    return json.loads(path.read_text())


async def _ch_post(path: str, payload: dict[str, Any]) -> dict[str, Any]:
    """POST to the Clubhouse API; tests monkeypatch this seam."""
    try:
        async with instrumented_client(timeout=15) as client:
            res = await client.post(
                f"{_api_base()}{path}", json=payload, headers=_headers()
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Clubhouse unreachable: {exc}"
        ) from exc
    _raise_for_upstream(res, path)
    return res.json()


@router.get("/status", response_model=ClubhouseStatus)
def status() -> ClubhouseStatus:
    path = _auth_path()
    if not path.is_file():
        return ClubhouseStatus(connected=False)
    saved = json.loads(path.read_text())
    return ClubhouseStatus(
        connected=True,
        user_id=saved.get("user_id"),
        username=saved.get("username"),
        name=saved.get("name"),
        photo_url=saved.get("photo_url"),
    )


@router.post("/auth/start", response_model=StartAuthResult)
async def start_auth(body: StartAuthRequest) -> StartAuthResult:
    data = await _run_helper("start", body.phone_number)
    if not data.get("success") or data.get("is_blocked"):
        error_msg = (
            data.get("error_message")
            or data.get("error")
            or (
                "This phone number has been blocked by Clubhouse."
                if data.get("is_blocked")
                else "verification gate block"
            )
        )
        # ``login did not pass token validation`` is Clubhouse's attestation gate:
        # the 26.08.30+ client attaches a ``tokens`` -> AttestationRequest
        # (``rc_token`` reCAPTCHA + ``integrity_response`` Play Integrity) to
        # ``start_phone_number_auth``.  ``_auth_flow_headers`` and ``Program.cs``
        # bypass this using Clubdeck's exempted ``clubhouse/android/clubdeck/2578``
        # User-Agent; if Clubhouse ever revokes that exemption and answers with the
        # attestation error again, steer the user to token-connect.
        if "token validation" in error_msg.lower():
            raise HTTPException(
                status_code=400,
                detail="Clubhouse now blocks code requests from anything but its "
                "own app (device-attestation gate), so 'Text me a code' cannot "
                "work here. Use the 'Auth token' tab instead: sign in on the "
                "real Clubhouse app, copy that session's auth token and user id, "
                "and paste them here.",
            )
        raise HTTPException(
            status_code=400,
            detail=f"Clubhouse verification failed: {error_msg}",
        )
    return StartAuthResult(success=True)


@router.post("/auth/complete", response_model=ClubhouseStatus)
async def complete_auth(body: CompleteAuthRequest) -> ClubhouseStatus:
    data = await _run_helper("complete", body.phone_number, body.verification_code)
    if data.get("is_verified") is False and not data.get("auth_token"):
        # Clubhouse answers a refused code with ``success: true`` and
        # ``is_verified: false``.  If the attempts count does not go down between
        # tries, the code is not being checked against a live verification at
        # all -- a code from an earlier "send code", or a client Clubhouse turns
        # away -- which no amount of retyping fixes.
        remaining = data.get("number_of_attempts_remaining")
        left = f" ({remaining} attempts left)" if remaining is not None else ""
        raise HTTPException(
            status_code=400,
            detail=f"Verification failed — Clubhouse did not accept that code{left}. "
            "A code only works for the request that sent it: a code the "
            "Clubhouse app asked for is tied to the app, not to this dashboard. "
            "Use 'Text me a code' to request a new one and enter just that.",
        )
    if not data.get("success") and not data.get("auth_token"):
        error_msg = (
            data.get("error_message") or data.get("error") or "wrong or expired code"
        )
        raise HTTPException(
            status_code=400, detail=f"Verification failed — {error_msg}"
        )
    token = data.get("auth_token")
    if not token:
        raise HTTPException(
            status_code=400, detail="Verification failed — wrong or expired code"
        )

    profile = data.get("user_profile") or {}
    record = {
        "auth_token": token,
        "refresh_token": data.get("refresh_token"),
        # The device the helper signed in as; the session belongs to it.
        "device_id": _device_id(),
        "user_id": profile.get("user_id"),
        "username": profile.get("username"),
        "name": profile.get("name"),
        "photo_url": profile.get("photo_url"),
    }
    jsonstore.write_text(_auth_path(), json.dumps(record))
    return status()


async def _connect_with_token(
    auth_token: str, user_id: int, device_id: str | None
) -> ClubhouseStatus:
    """Validate a token against ``/get_profile`` and persist the session.

    Deliberately **not** ``/me``: Cloudflare intermittently rate-blocks ``/me``
    and ``/get_feed_v3`` (a per-route 503 that has nothing to do with the token
    -- every *other* authed route answers normally), which would make connect
    impossible exactly when the account is otherwise fine.  ``/get_profile`` of
    the account's own id returns the same ``user_profile`` and is not one of the
    shed routes, so a valid token connects even while ``/me`` is throttled.
    """
    # Recorded explicitly either way, so the session's device never drifts with
    # whatever the install id later becomes.
    resolved_device = device_id or _install_device_id()
    data = await _ch_authed_post(
        "/get_profile",
        {"user_id": user_id},
        auth_token,
        user_id,
        resolved_device,
    )
    profile = data.get("user_profile") or {}
    record = {
        "auth_token": auth_token,
        "device_id": resolved_device,
        "user_id": profile.get("user_id") or user_id,
        "username": profile.get("username"),
        "name": profile.get("name"),
        "photo_url": profile.get("photo_url"),
    }
    jsonstore.write_text(_auth_path(), json.dumps(record))
    if device_id:
        _adopt_device_id(device_id)
    return status()


@router.post("/auth/token", response_model=ClubhouseStatus)
async def connect_with_token(body: TokenConnectRequest) -> ClubhouseStatus:
    """Connect using an existing auth token pasted into the widget."""
    return await _connect_with_token(body.auth_token, body.user_id, body.device_id)


def _clubdeck_profile_path() -> Path:
    """Where Clubdeck (an Electron app) keeps its session, per OS.

    Electron's ``app.getPath('userData')`` is ``%APPDATA%\\Clubdeck`` on Windows,
    ``~/Library/Application Support/Clubdeck`` on macOS, and
    ``$XDG_CONFIG_HOME`` or ``~/.config/Clubdeck`` on Linux.  Overridable with
    ``HORRIBLE_CLUBDECK_PROFILE`` (the tests point it at a fixture, and it lets a
    non-standard install work).
    """
    override = os.environ.get("HORRIBLE_CLUBDECK_PROFILE")
    if override:
        return Path(override)
    system = platform.system().lower()
    if system == "windows":
        base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    elif system == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return base / "Clubdeck" / "profile.json"


def _read_clubdeck_session() -> dict[str, Any] | None:
    """Clubdeck's saved ``{token, userId, deviceId}``, or ``None`` if not signed in.

    Reads only the three fields it needs and never logs the token.  A malformed
    or half-written file (Clubdeck rewrites it on every login) reads as "no
    session" rather than raising -- the caller distinguishes absent from
    unreadable via the file's existence, not this return.
    """
    path = _clubdeck_profile_path()
    if not path.is_file():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return None
    if not isinstance(raw, dict):
        return None
    token = raw.get("token")
    user_id = raw.get("userId")
    if not isinstance(token, str) or not token:
        return None
    try:
        user_id = int(user_id)
    except (TypeError, ValueError):
        return None
    device_id = raw.get("deviceId")
    user = raw.get("user") if isinstance(raw.get("user"), dict) else {}
    return {
        "auth_token": token,
        "user_id": user_id,
        "device_id": device_id if isinstance(device_id, str) and device_id else None,
        "username": user.get("username"),
        "name": user.get("name"),
    }


@router.get("/auth/clubdeck", response_model=ClubdeckAvailability)
def clubdeck_availability() -> ClubdeckAvailability:
    """Whether a local Clubdeck session is present, so the widget can offer import.

    Never returns the token -- only whether one exists and whose it is.  The three
    unavailable states are kept distinct (Clubhouse's hardware-probe rule): no
    Clubdeck install, an install that is signed out, and a file we cannot read.
    """
    path = _clubdeck_profile_path()
    if not path.is_file():
        return ClubdeckAvailability(
            available=False, reason="Clubdeck isn't installed on this machine."
        )
    session = _read_clubdeck_session()
    if session is None:
        return ClubdeckAvailability(
            available=False,
            reason="Clubdeck is installed but not signed in — log in there first.",
        )
    return ClubdeckAvailability(
        available=True,
        username=session.get("username"),
        name=session.get("name"),
    )


@router.post("/auth/import-clubdeck", response_model=ClubhouseStatus)
async def import_from_clubdeck() -> ClubhouseStatus:
    """Link the account using the session Clubdeck already has on this machine.

    Clubdeck can still get an SMS dispatched where our own helper is refused by
    the attestation gate, so its live session is the practical way in.  This
    reads the token Clubdeck saved and connects with it -- the same path as the
    Auth-token tab, with nothing to paste.  Backend-only by nature: the browser
    cannot read a file off the user's disk.
    """
    session = _read_clubdeck_session()
    if session is None:
        raise HTTPException(
            status_code=404,
            detail="No Clubdeck session found on this machine. Sign in with "
            "Clubdeck first, then import.",
        )
    return await _connect_with_token(
        session["auth_token"], session["user_id"], session["device_id"]
    )


def _extract_club_data(raw: dict[str, Any]) -> dict[str, Any] | None:
    """Normalize a room's ``social_club`` / ``club`` / ``privacy_settings`` house badge."""
    if isinstance(raw.get("social_club"), dict):
        sc = raw["social_club"]
        sc_id = sc.get("social_club_id")
        return {
            "social_club_id": str(sc_id) if sc_id is not None else None,
            "name": sc.get("name"),
            "photo_url": sc.get("photo_url"),
        }
    if isinstance(raw.get("club"), dict):
        club = raw["club"]
        cid = club.get("social_club_id") or club.get("club_id")
        return {
            "social_club_id": str(cid) if cid is not None else None,
            "name": club.get("name"),
            "photo_url": club.get("photo_url"),
        }
    if (
        isinstance(raw.get("privacy_settings"), dict)
        and raw["privacy_settings"].get("type") == "house"
        and raw["privacy_settings"].get("display_text")
    ):
        return {"name": raw["privacy_settings"].get("display_text")}
    return None


def _parse_channel_data(ch_raw: dict[str, Any]) -> dict[str, Any] | None:
    """Safely extracts normalized room structure from a raw channel dict."""
    if not isinstance(ch_raw, dict):
        return None
    channel_id = ch_raw.get("channel") or ch_raw.get("channel_id")
    if not channel_id:
        return None

    # Map club / house display fallback
    club_data = _extract_club_data(ch_raw)

    # Map users
    users_list = []
    for u in ch_raw.get("users", []) or []:
        if isinstance(u, dict):
            raw_uid = u.get("user_id")
            try:
                uid = int(raw_uid) if raw_uid is not None else None
            except (TypeError, ValueError):
                uid = None
            users_list.append(
                {
                    "user_id": uid,
                    "name": u.get("name"),
                    "username": u.get("username"),
                    "photo_url": u.get("photo_url"),
                    "is_speaker": u.get("is_speaker"),
                    "is_moderator": u.get("is_moderator", False),
                }
            )

    return {
        "channel": str(channel_id),
        "topic": ch_raw.get("topic"),
        "num_speakers": ch_raw.get("num_speakers")
        or len([u for u in users_list if u.get("is_speaker")]),
        "num_all": ch_raw.get("num_all") or len(users_list),
        "club": club_data,
        "users": users_list,
        "url": ch_raw.get("url"),
        "is_trending": bool(
            ch_raw.get("is_active_trending_topic_channel")
            or ch_raw.get("is_trending_topic_channel")
        ),
    }


def _extract_feed_channels(
    raw: dict[str, Any], seen_channels: set[str]
) -> list[dict[str, Any]]:
    """Extract unique normalized rooms from one `/get_feed_v3` response."""
    found: list[dict[str, Any]] = []
    for item in raw.get("items", []) or []:
        if not isinstance(item, dict):
            continue
        if "channel" in item and isinstance(item["channel"], dict):
            parsed = _parse_channel_data(item["channel"])
            if parsed and parsed["channel"] not in seen_channels:
                seen_channels.add(parsed["channel"])
                found.append(parsed)
        if "channels" in item and isinstance(item["channels"], list):
            for sub_ch in item["channels"]:
                parsed = _parse_channel_data(sub_ch)
                if parsed and parsed["channel"] not in seen_channels:
                    seen_channels.add(parsed["channel"])
                    found.append(parsed)
        if "items" in item and isinstance(item["items"], list):
            for sub_item in item["items"]:
                if (
                    isinstance(sub_item, dict)
                    and "channel" in sub_item
                    and isinstance(sub_item["channel"], dict)
                ):
                    parsed = _parse_channel_data(sub_item["channel"])
                    if parsed and parsed["channel"] not in seen_channels:
                        seen_channels.add(parsed["channel"])
                        found.append(parsed)
    return found


def _extract_room_code(query: str) -> str | None:
    """Extract a Clubhouse room ID from a pasted room URL or bare 8-char code."""
    q = query.strip()
    m = re.search(r"clubhouse\.com/room/([A-Za-z0-9]{6,16})(?:[/?:#]|$)", q)
    if m:
        return m.group(1)
    if re.fullmatch(r"[A-Za-z0-9]{8}", q) and any(
        c.isupper() or c.isdigit() for c in q
    ):
        return q
    return None


@router.get("/channels", response_model=ChannelList)
async def channels(
    cursor: str | None = None,
    pages: int = 5,
    topic_key: str | None = None,
) -> dict[str, Any]:
    """Live rooms right now (Clubhouse POST /get_feed_v3).

    ``/get_feed_v3`` returns ~12 rooms per page plus ``next_cursor`` and
    ``available_topics``.  Upstream expects the continuation token under
    ``next_cursor`` in the POST JSON body — sending ``cursor`` was silently
    ignored and returned Page 1 six times in a row (capping the list at 12 rooms).
    """
    auth = _require_auth()

    channels_list: list[dict[str, Any]] = []
    current_cursor = (
        cursor.strip() if isinstance(cursor, str) and cursor.strip() else None
    )
    seen_channels: set[str] = set()
    available_topics: list[dict[str, str]] = []
    bounded_pages = max(1, min(pages, 15))
    clean_topic = (
        topic_key.strip() if isinstance(topic_key, str) and topic_key.strip() else None
    )

    for _ in range(bounded_pages):
        payload: dict[str, Any] = {}
        if current_cursor:
            payload["next_cursor"] = current_cursor
        if clean_topic:
            payload["topic_key"] = clean_topic

        try:
            raw = await _ch_authed_post(
                "/get_feed_v3",
                payload,
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
        except Exception as exc:
            # A failure on the first page means the feed itself is unavailable.
            # Swallowing it returns an empty list, which the pane renders as
            # "no rooms are live" — a different claim, and a false one, with no
            # error anywhere.  Later pages are only ever extra: failing there
            # truncates a result we already have, so keep what we got.
            if not channels_list and not available_topics:
                if isinstance(exc, HTTPException):
                    raise
                raise HTTPException(
                    status_code=502, detail=f"Clubhouse feed unavailable: {exc}"
                ) from exc
            break

        if not available_topics and isinstance(raw.get("available_topics"), list):
            for t in raw["available_topics"]:
                if (
                    isinstance(t, dict)
                    and isinstance(t.get("key"), str)
                    and isinstance(t.get("display_name"), str)
                ):
                    available_topics.append(
                        {"key": t["key"], "display_name": t["display_name"]}
                    )

        channels_list.extend(_extract_feed_channels(raw, seen_channels))

        next_cursor = raw.get("next_cursor") or raw.get("cursor")
        if not next_cursor or next_cursor == current_cursor:
            current_cursor = None
            break
        current_cursor = next_cursor

    return {
        "channels": channels_list,
        "next_cursor": current_cursor,
        "available_topics": available_topics,
    }


@router.get("/channels/search", response_model=ChannelList)
async def search_channels(query: str, max_pages: int = 10) -> dict[str, Any]:
    """Deep-search live Clubhouse rooms across feed pages by topic, house/club,
    speaker name/@username, or pasted room link / room ID.

    Clubhouse has no `/search_channels` route (404) and `/search` rejects room
    object types, so deep room discovery scans `/get_feed_v3` pages via
    `next_cursor` and scores multi-term matches server-side.
    """
    auth = _require_auth()
    q = query.strip()
    if not q:
        return {"channels": [], "next_cursor": None, "available_topics": []}

    room_code = _extract_room_code(q)
    terms = [t for t in q.lower().split() if t]
    if room_code and q.startswith("http"):
        terms = [room_code.lower()]

    seen_channels: set[str] = set()
    scored: list[tuple[int, int, dict[str, Any]]] = []
    current_cursor: str | None = None
    bounded_pages = max(1, min(max_pages, 20))

    for _ in range(bounded_pages):
        payload: dict[str, Any] = {}
        if current_cursor:
            payload["next_cursor"] = current_cursor
        try:
            raw = await _ch_authed_post(
                "/get_feed_v3",
                payload,
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
        except Exception as exc:
            if not seen_channels:
                if isinstance(exc, HTTPException):
                    raise
                raise HTTPException(
                    status_code=502, detail=f"Clubhouse feed unavailable: {exc}"
                ) from exc
            break

        for ch in _extract_feed_channels(raw, seen_channels):
            cid = (ch.get("channel") or "").lower()
            topic = (ch.get("topic") or "").lower()
            club_name = ((ch.get("club") or {}).get("name") or "").lower()
            speaker_names = " ".join(
                f"{u.get('name') or ''} @{u.get('username') or ''}".lower()
                for u in (ch.get("users") or [])
            )
            haystack = f"{cid} {topic} {club_name} {speaker_names}"
            if room_code and cid == room_code.lower():
                scored.append((100, ch.get("num_all") or 0, ch))
                continue
            if all(term in haystack for term in terms):
                score = 0
                for term in terms:
                    if term in topic:
                        score += 10
                    if term in club_name:
                        score += 6
                    if term in speaker_names:
                        score += 4
                scored.append((score, ch.get("num_all") or 0, ch))

        next_cursor = raw.get("next_cursor") or raw.get("cursor")
        if not next_cursor or next_cursor == current_cursor:
            current_cursor = None
            break
        current_cursor = next_cursor

    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return {
        "channels": [item[2] for item in scored],
        "next_cursor": current_cursor,
        "available_topics": [],
    }


@router.get("/following", response_model=FollowingList)
async def following(page_size: int = 50, page: int = 1) -> dict[str, Any]:
    """People the connected account follows (Clubhouse GET /get_cofollows).

    ``get_following`` was removed from the API (it 404s, and the 26.08.30
    client does not reference it); ``get_cofollows`` is its replacement and is
    a GET with query params rather than a POST body.
    """
    auth = _require_auth()
    return await _ch_authed_get(
        "/get_cofollows",
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
        params={"user_id": auth["user_id"], "page": page, "page_size": page_size},
    )


@router.get("/channels/{channel}/chat")
async def get_channel_chat(channel: str) -> dict[str, Any]:
    """Recent chat backlog for a channel, oldest first, so a late joiner sees
    what was said.

    Like every room read it needs membership: asked before ``join_channel`` it
    answers a bare 400, which is why the pane fetches it after the join.
    Chat is not available in every room either (a moderator can disable it),
    and a room with no chat is not an error -- an empty backlog is the right
    answer, so an upstream failure degrades to one rather than failing the join.
    """
    auth = _require_auth()
    try:
        res = await _ch_authed_get(
            "/get_channel_messages",
            auth["auth_token"],
            auth["user_id"],
            auth.get("device_id"),
            {"channel": channel},
        )
        # Upstream's default page is the *latest* messages, newest first; the
        # pane appends live messages below, so the backlog is reversed to read
        # the same way.  ``is_chronological_order=true`` is not the same thing:
        # it pages from the start of the room, handing a late joiner its
        # oldest messages instead of its latest.
        return {
            "comments": list(reversed(res.get("messages") or [])),
            "next_cursor": res.get("next_cursor"),
        }
    except HTTPException as exc:
        logger.info(
            "Clubhouse chat backlog unavailable for %s: %s", channel, exc.detail
        )
        return {"comments": []}


#: The room this node last joined and has not left, so sign-out can leave it.
#: One account is in at most one room upstream (joining a second moves it out of
#: the first), so a single slot is the whole truth.
_joined_channel: str | None = None


@router.delete("/auth", response_model=ClubhouseStatus)
async def disconnect() -> ClubhouseStatus:
    """Sign out: leave the room we are in, then forget the session.

    The leave has to come first -- ``/leave_channel`` needs the token this
    deletes.  Done the other way round, the leave 409s ("not connected") and
    Clubhouse keeps listing the account in the room until its missed
    ``active_ping``s time it out.  The pane leaves before calling this (it owns
    the Agora/PubNub side); this covers every caller that doesn't, such as the
    agent's ``clubhouse.disconnect`` tool.

    There is deliberately no upstream logout: the API has no such route, and
    the token is usually Clubdeck's own session, which revoking would end too.
    """
    global _joined_channel
    channel, _joined_channel = _joined_channel, None
    path = _auth_path()
    if channel and path.is_file():
        try:
            auth = json.loads(path.read_text())
            await _ch_authed_post(
                "/leave_channel",
                {"channel": channel},
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
        except Exception as exc:  # best effort: sign-out must not fail on it
            logger.info("Clubhouse sign-out could not leave %s: %s", channel, exc)
    if channel:
        voice.drop_session(channel)
    path.unlink(missing_ok=True)
    return ClubhouseStatus(connected=False)


@router.get("/channels/{channel}", response_model=Channel)
async def get_channel_details(channel: str) -> dict[str, Any]:
    """Get detailed channel info including all users (Clubhouse POST /get_channel)."""
    auth = _require_auth()
    res = await _ch_authed_post(
        "/get_channel",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )

    # Map social_club / club
    club_data = _extract_club_data(res)

    # Map users
    users_list = []
    for u in res.get("users", []) or []:
        users_list.append(
            {
                "user_id": u.get("user_id"),
                "name": u.get("name"),
                "username": u.get("username"),
                "photo_url": u.get("photo_url"),
                "is_speaker": u.get("is_speaker"),
                "is_moderator": u.get("is_moderator", False),
            }
        )

    return {
        "channel": res.get("channel"),
        "topic": res.get("topic"),
        "num_speakers": res.get("num_speakers"),
        "num_all": res.get("num_all"),
        "club": club_data,
        "users": users_list,
        "handraise_queue_setting": res.get("handraise_queue_setting"),
        "is_handraise_enabled": res.get("is_handraise_enabled"),
        "is_chat_enabled": res.get("is_chat_enabled"),
        "is_room_chat_available": res.get("is_room_chat_available"),
        "chat_permission": res.get("chat_permission"),
        "chat_post_block": res.get("chat_post_block"),
        "user_capabilities": res.get("user_capabilities"),
        "is_club_member": res.get("is_club_member"),
        "is_club_follower": res.get("is_club_follower"),
        "is_club_admin": res.get("is_club_admin"),
        "is_club_pending_accept": res.get("is_club_pending_accept"),
    }


@router.get("/users/search")
async def search_users(
    query: str,
    followers_only: bool = False,
    following_only: bool = False,
    cofollows_only: bool = False,
    page: int = 1,
    page_size: int = 50,
) -> dict[str, Any]:
    """Search Clubhouse users (Clubhouse POST /search_users).

    Normalizes ``user_id`` to ``int`` (upstream ``/search_users`` returns string
    user IDs unlike every other Clubhouse route), supports follower/following/mutual
    scoping and pagination, and when a query starts with ``@handle`` on page 1,
    pins the exact ``/get_profile`` handle match at the top.
    """
    auth = _require_auth()
    raw_query = query.strip()
    if not raw_query:
        return {"users": [], "count": 0, "has_next": False}

    is_explicit_handle = raw_query.startswith("@") and " " not in raw_query
    clean_query = raw_query.lstrip("@") if is_explicit_handle else raw_query
    if not clean_query:
        return {"users": [], "count": 0, "has_next": False}

    payload: dict[str, Any] = {
        "query": clean_query,
        "followers_only": followers_only,
        "following_only": following_only,
        "cofollows_only": cofollows_only,
    }
    if page > 1:
        payload["page"] = page
        payload["page_size"] = max(1, min(page_size, 100))

    raw = await _ch_authed_post(
        "/search_users",
        payload,
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )

    normalized: list[dict[str, Any]] = []
    seen_ids: set[int] = set()

    if (
        is_explicit_handle
        and page == 1
        and not followers_only
        and not following_only
        and not cofollows_only
    ):
        try:
            prof_res = await _ch_authed_post(
                "/get_profile",
                {"username": clean_query},
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
            prof = prof_res.get("user_profile")
            if isinstance(prof, dict) and prof.get("user_id") is not None:
                uid = int(prof["user_id"])
                seen_ids.add(uid)
                notif = prof.get("notification_type")
                normalized.append(
                    {
                        "user_id": uid,
                        "name": prof.get("name"),
                        "username": prof.get("username"),
                        "photo_url": prof.get("photo_url"),
                        "bio": prof.get("bio"),
                        "num_followers": prof.get("num_followers"),
                        "follows_me": prof.get("follows_me"),
                        "is_following": bool(notif and int(notif) > 0)
                        if notif is not None
                        else prof.get("is_following"),
                    }
                )
        except Exception:
            pass

    for u in raw.get("users") or []:
        if not isinstance(u, dict) or u.get("user_id") is None:
            continue
        try:
            uid = int(u["user_id"])
        except (TypeError, ValueError):
            continue
        if uid in seen_ids:
            continue
        seen_ids.add(uid)
        entry: dict[str, Any] = {
            **u,
            "user_id": uid,
        }
        if following_only or cofollows_only:
            entry["is_following"] = True
        normalized.append(entry)

    return {
        "users": normalized,
        "count": raw.get("count")
        if isinstance(raw.get("count"), int)
        else len(normalized),
        "has_next": bool(raw.get("next")),
    }


@router.get("/users/{user_id}")
async def get_user_profile(user_id: int) -> dict[str, Any]:
    """Get detailed user profile (Clubhouse POST /get_profile)."""
    auth = _require_auth()
    res = await _ch_authed_post(
        "/get_profile",
        {"user_id": user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    return res.get("user_profile") or {}


@router.post("/channels/{channel}/join", response_model=JoinChannelResult)
async def join_channel(channel: str) -> dict[str, Any]:
    """Join a live room (Clubhouse POST /join_channel) and retrieve tokens."""
    auth = _require_auth()
    res = await _ch_authed_post(
        "/join_channel",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    global _joined_channel
    _joined_channel = channel
    res["user_id"] = auth["user_id"]
    parsed = _parse_channel_data(res)
    if parsed:
        res["users"] = parsed["users"]
        res["club"] = parsed["club"]
        res["num_speakers"] = parsed["num_speakers"]
        res["num_all"] = parsed["num_all"]
    # Log the full response to help diagnose PubNub issues
    logger.info("join_channel response keys: %s", list(res.keys()))
    logger.info(
        "join_channel pubnub fields: pubnub_enable=%s pubnub_origin=%s pubnub_token_len=%s",
        res.get("pubnub_enable"),
        res.get("pubnub_origin"),
        len(res.get("pubnub_token") or ""),
    )
    # The chat verdict, by value rather than by key: a send that Clubhouse
    # rejects with "cannot send message" is only diagnosable against these.
    logger.info(
        "join_channel chat fields: is_chat_enabled=%s is_room_chat_available=%s "
        "chat_permission=%s chat_permission_options=%s can_post_to_chat=%s "
        "is_club_member=%s chat_post_block=%s",
        res.get("is_chat_enabled"),
        res.get("is_room_chat_available"),
        res.get("chat_permission"),
        res.get("chat_permission_options"),
        (res.get("user_capabilities") or {}).get("can_post_to_chat"),
        res.get("is_club_member"),
        res.get("chat_post_block"),
    )
    return res


@router.post("/channels/{channel}/leave")
async def leave_channel(channel: str) -> dict[str, Any]:
    """Leave a room (Clubhouse POST /leave_channel)."""
    global _joined_channel
    auth = _require_auth()
    if _joined_channel == channel:
        _joined_channel = None
    return await _ch_authed_post(
        "/leave_channel",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/ping")
async def active_ping(channel: str) -> dict[str, Any]:
    """Keep the user session active (Clubhouse POST /active_ping)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/active_ping",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/mute")
async def mute_channel(channel: str, body: MuteRequest) -> dict[str, Any]:
    """Notify Clubhouse of speaker mute/unmute state (Clubhouse POST /mute_speaker)."""
    auth = _require_auth()
    # ``user_id`` is required: without it Clubhouse answers 400 "User id is
    # required."  Mute here is always self-mute, so it is the connected account.
    return await _ch_authed_post(
        "/mute_speaker",
        {
            "channel": channel,
            "is_muted": body.is_muted,
            "user_id": auth["user_id"],
        },
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/hand")
async def hand_channel(channel: str, body: HandRequest) -> dict[str, Any]:
    """Raise or lower hand in a room (Clubhouse POST /audience_reply)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/audience_reply",
        {
            "channel": channel,
            "raise_hands": body.raise_hands,
            "unraise_hands": not body.raise_hands,
        },
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/accept_speaker")
async def accept_speaker(channel: str) -> dict[str, Any]:
    """Come up on stage (Clubhouse POST /become_speaker).

    ``accept_speaker_invite`` was removed (404); the 26.08.30 client pairs
    ``become_speaker`` with the ``reject_speaker_invite`` we already call, and
    both take a plain channel rather than the inviting moderator's id — you
    accept the stage, not a particular person's invitation.
    """
    auth = _require_auth()
    return await _ch_authed_post(
        "/become_speaker",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/invite_speaker")
async def invite_speaker(channel: str, body: InviteUserRequest) -> dict[str, Any]:
    """Invite an audience member to speak (Clubhouse POST /invite_speaker)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/invite_speaker",
        {"channel": channel, "user_id": body.user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels", response_model=JoinChannelResult)
async def create_channel(body: CreateChannelRequest) -> dict[str, Any]:
    """Start a new room (Clubhouse POST /create_channel) and retrieve tokens."""
    auth = _require_auth()
    res = await _ch_authed_post(
        "/create_channel",
        {
            # The 26.08.30 request shape.  ``house`` was sent for "private"
            # before, which needs a social_club_id we never had; and there is
            # no ``topic`` field at all -- a room is titled afterwards.
            "is_private": body.audience is not RoomAudience.public,
            "privacy_level": body.audience.value,
            "source": _SOURCE_CHANNEL,
            # Without this a new room starts with chat off *for its own host*
            # (``can_post_to_chat: false``), so the host's first message is
            # refused with "cannot send message" in a room they just made.
            "is_chat_enabled": True,
            "chat_permission": _CHAT_PERMISSION[ChatPermission.everyone],
            "handraise_queue_setting": _HANDRAISE_QUEUE_SETTING[
                HandraisePermission.everyone
            ],
        },
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    res["user_id"] = auth["user_id"]
    topic = body.topic.strip()
    if topic and res.get("channel"):
        # Best-effort: a room that exists without its title beats a create
        # reported as failed.  Clubhouse can refuse a title in the first moment
        # of a room's life ("Invalid operation"), so this is logged, not raised.
        try:
            await _ch_authed_post(
                "/set_channel_title",
                {"channel": res["channel"], "title": topic},
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
        except HTTPException as exc:
            logger.info("room %s created untitled: %s", res["channel"], exc.detail)
    return res


@router.post("/users/{user_id}/follow")
async def follow_user(user_id: int) -> dict[str, Any]:
    """Follow a user (Clubhouse POST /follow)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/follow",
        {"user_id": user_id, "source": _SOURCE_PROFILE},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/users/{user_id}/unfollow")
async def unfollow_user(user_id: int) -> dict[str, Any]:
    """Unfollow a user (Clubhouse POST /unfollow)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/unfollow",
        {"user_id": user_id, "source": _SOURCE_PROFILE},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/invite")
async def invite_user(channel: str, body: InviteUserRequest) -> dict[str, Any]:
    """Invite a user to the active room (Clubhouse POST /invite_to_existing_channel)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/invite_to_existing_channel",
        {"channel": channel, "user_id": body.user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/send_channel_message")
async def send_channel_message(body: SendChannelMessageRequest) -> dict[str, Any]:
    """Send a message to the active channel.

    Clubhouse refuses a write it does not like with a bare ``cannot send
    message``, naming neither the room nor the reason, so the channel and the
    message length are logged here -- otherwise the failure is undiagnosable
    after the fact.
    """
    auth = _require_auth()
    try:
        return await _ch_authed_post(
            "/send_channel_message",
            {"channel": body.channel, "message": body.message},
            auth["auth_token"],
            auth["user_id"],
            auth.get("device_id"),
        )
    except HTTPException as exc:
        logger.warning(
            "send_channel_message rejected for channel=%s len=%d: %s",
            body.channel,
            len(body.message),
            exc.detail,
        )
        raise


@router.post("/channels/{channel}/handraise_settings")
async def change_handraise_settings(
    channel: str, body: HandraiseSettingsRequest
) -> dict[str, Any]:
    """Change the hand-raise policy for the channel.

    ``update_is_ask_to_join_allowed`` was removed (404).  The replacement folds
    the old enabled-flag and permission into one setting, so "disabled" is not
    a separate boolean any more — it is the LOCKED value.
    """
    auth = _require_auth()
    permission = (
        body.handraise_permission if body.is_enabled else HandraisePermission.locked
    )
    return await _ch_authed_post(
        "/update_handraise_queue_setting",
        {
            "channel": channel,
            "handraise_queue_setting": _HANDRAISE_QUEUE_SETTING[permission],
        },
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.get("/channels/{channel}/handraise_queue")
async def get_handraise_queue(channel: str) -> dict[str, Any]:
    """Who currently has a hand raised (Clubhouse GET /get_handraise_queue).

    GET-only upstream, unlike its POST-shaped sibling.  It is **moderator-only**:
    a moderator gets the list, a listener in the same room gets a bare 400
    ``Invalid request.`` (verified both ways live), so that is relayed as the
    403 it means.  Raising a hand is still ``audience_reply``, which is alive.
    """
    auth = _require_auth()
    try:
        res = await _ch_authed_get(
            "/get_handraise_queue",
            auth["auth_token"],
            auth["user_id"],
            auth.get("device_id"),
            params={"channel": channel},
        )
    except HTTPException as exc:
        if exc.status_code == 400:
            raise HTTPException(
                status_code=403,
                detail="Clubhouse only shows the hand-raise queue to a "
                "moderator of a room you are in",
            ) from exc
        raise
    return {"handraises": res.get("handraises", [])}


@router.post("/channels/{channel}/topic")
async def update_channel_topic(
    channel: str, body: UpdateTopicRequest
) -> dict[str, Any]:
    """Change the room's title."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/set_channel_title",
        {"channel": channel, "title": body.topic},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/chat_settings")
async def update_chat_settings(
    channel: str, body: ChatSettingsRequest
) -> dict[str, Any]:
    """Enable or disable chat in the room."""
    auth = _require_auth()
    endpoint = (
        "/enable_channel_messages" if body.enable_chat else "/disable_channel_messages"
    )
    return await _ch_authed_post(
        endpoint,
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/chat_permission")
async def set_chat_permission(
    channel: str, body: ChatPermissionRequest
) -> dict[str, Any]:
    """Who may write in room chat (Clubhouse POST /set_chat_permission)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/set_chat_permission",
        {"channel": channel, "chat_permission": _CHAT_PERMISSION[body.chat_permission]},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/reaction")
async def send_reaction(channel: str, body: ReactionRequest) -> dict[str, Any]:
    """Float an emoji over the room (Clubhouse POST /emoji_reaction).

    The emoji a room accepts are served on join as ``emoji_reaction_options``.
    """
    auth = _require_auth()
    return await _ch_authed_post(
        "/emoji_reaction",
        {"channel": channel, "emoji": body.emoji},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.get("/giphy/search")
async def giphy_search(q: str, limit: int = 24) -> dict[str, Any]:
    """Proxy Giphy search so no API key or CORS lives in the browser.

    Returns compact results (id + a small preview URL). Needs ``GIPHY_API_KEY`` in the
    environment; without it the picker tells the user to configure one.
    """
    key = os.environ.get("GIPHY_API_KEY")
    if not key:
        raise HTTPException(status_code=503, detail="GIPHY_API_KEY is not configured.")
    q = q.strip()
    if not q:
        return {"results": []}
    params = {
        "api_key": key,
        "q": q,
        "limit": max(1, min(limit, 50)),
        "rating": "pg-13",
    }
    try:
        async with instrumented_client(timeout=10) as client:
            res = await client.get(
                "https://api.giphy.com/v1/gifs/search", params=params
            )
        res.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Giphy search failed: {exc}"
        ) from exc
    results: list[dict[str, Any]] = []
    for g in res.json().get("data", []):
        gid = g.get("id")
        if not isinstance(gid, str):
            continue
        images = g.get("images", {}) or {}
        preview = (
            (images.get("fixed_width_small") or {}).get("url")
            or (images.get("fixed_height_small") or {}).get("url")
            or f"https://media.giphy.com/media/{gid}/giphy.gif"
        )
        results.append({"id": gid, "preview_url": preview})
    return {"results": results}


@router.post("/channels/{channel}/gif-reaction")
async def send_gif_reaction(channel: str, body: GifReactionRequest) -> dict[str, Any]:
    """Float a GIF over the room (Clubhouse POST /gif_reaction).

    Sent by Giphy id, not a URL. ``target_user_id`` aims it at one person; null is
    room-wide. The id is validated upstream so only real Giphy assets are published.
    """
    auth = _require_auth()
    payload: dict[str, Any] = {"channel": channel, "giphy_id": body.giphy_id}
    if body.target_user_id is not None:
        payload["target_user_id"] = body.target_user_id
    return await _ch_authed_post(
        "/gif_reaction",
        payload,
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


def _channel_user(u: dict[str, Any]) -> dict[str, Any]:
    return {
        "user_id": u.get("user_id"),
        "name": u.get("name"),
        "username": u.get("username"),
        "photo_url": u.get("photo_url"),
        "is_speaker": u.get("is_speaker"),
        "is_moderator": u.get("is_moderator", False),
    }


@router.get("/channels/{channel}/audience")
async def get_channel_audience(channel: str) -> dict[str, Any]:
    """The room's listeners (Clubhouse POST /get_channel_audience).

    Membership required, like every room read.
    """
    auth = _require_auth()
    res = await _ch_authed_post(
        "/get_channel_audience",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    return {"users": [_channel_user(u) for u in res.get("users") or []]}


@router.get("/channels/{channel}/users/search")
async def search_channel_users(channel: str, query: str) -> dict[str, Any]:
    """Find someone in the room by name (Clubhouse GET /search_channel_users)."""
    auth = _require_auth()
    res = await _ch_authed_get(
        "/search_channel_users",
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
        params={"channel": channel, "query": query},
    )
    return {"users": [_channel_user(u) for u in res.get("users") or []]}


@router.post("/channels/{channel}/mute_others")
async def mute_other_speakers(channel: str) -> dict[str, Any]:
    """Mute every speaker but yourself (Clubhouse POST /mute_other_speakers)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/mute_other_speakers",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/uninvite_speaker")
async def uninvite_speaker(
    channel: str, body: UninviteSpeakerRequest
) -> dict[str, Any]:
    """Move a speaker back to the audience (Clubhouse POST /uninvite_speaker)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/uninvite_speaker",
        {"channel": channel, "user_id": body.user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/make_moderator")
async def make_moderator(channel: str, body: MakeModeratorRequest) -> dict[str, Any]:
    """Promote a speaker to moderator (Clubhouse POST /make_moderator)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/make_moderator",
        {"channel": channel, "user_id": body.user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/block")
async def block_from_channel(
    channel: str, body: BlockChannelUserRequest
) -> dict[str, Any]:
    """Remove and block a user from the room (Clubhouse POST /block_from_channel)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/block_from_channel",
        {"channel": channel, "user_id": body.user_id},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/end")
async def end_channel(channel: str) -> dict[str, Any]:
    """End the room for everyone (Clubhouse POST /end_channel)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/end_channel",
        {"channel": channel},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/channels/{channel}/reject_speaker")
async def reject_speaker_invite(
    channel: str, body: RejectSpeakerInviteRequest
) -> dict[str, Any]:
    """Reject an invitation to speak (Clubhouse POST /reject_speaker_invite)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/reject_speaker_invite",
        {"channel": channel, "user_id": auth["user_id"]},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


# --- Social, Online Presence, and Followers ---


@router.get("/users/{user_id}/followers")
async def get_followers(
    user_id: int, page_size: int = 50, page: int = 1
) -> dict[str, Any]:
    """List followers of a user (Clubhouse GET /get_followers)."""
    auth = _require_auth()
    return await _ch_authed_get(
        "/get_followers",
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
        params={"user_id": user_id, "page_size": page_size, "page": page},
    )


@router.get("/users/{user_id}/mutuals")
async def get_mutual_follows(
    user_id: int, page_size: int = 50, page: int = 1
) -> dict[str, Any]:
    """People you and a user both follow (Clubhouse GET /get_mutual_cofollows)."""
    auth = _require_auth()
    return await _ch_authed_get(
        "/get_mutual_cofollows",
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
        params={"user_id": user_id, "page": page, "page_size": page_size},
    )


@router.get("/users/by-username/{username}")
async def get_user_profile_by_username(username: str) -> dict[str, Any]:
    """Look a profile up by @handle (Clubhouse POST /get_profile).

    ``get_profile`` takes ``username`` in place of ``user_id``, which is what a
    person actually says aloud or types into chat.
    """
    auth = _require_auth()
    res = await _ch_authed_post(
        "/get_profile",
        {"username": username.lstrip("@")},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    return res.get("user_profile") or {}


@router.get("/notifications")
async def get_notifications(next_cursor: str | None = None) -> dict[str, Any]:
    """Recent activity (Clubhouse GET /get_activities).

    ``get_notifications`` was removed (404).  Its replacement paginates by
    opaque cursor rather than page/page_size, so the page number this route
    used to take has no meaning here and is gone rather than ignored.
    """
    auth = _require_auth()
    res = await _ch_authed_get(
        "/get_activities",
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
        params={"next_cursor": next_cursor} if next_cursor else {},
    )
    return {
        "notifications": res.get("activities", []),
        "next_cursor": res.get("next_cursor"),
    }


# --- Events & Calendar ---


# --- Clubs ---


# --- Profile Management ---


_pending_dj_launch: dict[str, Any] | None = None


@router.post("/dj/launch")
async def dj_launch(body: dict[str, Any]) -> dict[str, Any]:
    """Open or join a Clubhouse room and tell the running dashboard UI to join it
    and load a track into Clubhouse_DJ."""
    from backend.modules.ws import broadcast_event

    global _pending_dj_launch, _joined_channel
    auth = _require_auth()
    topic = str(body.get("topic") or "Jumma Mubarak mix").strip()
    channel = str(body.get("channel") or "").strip()
    track_url = str(
        body.get("track_url") or "/api/music/media/be88b35aebac40bea4186b2d2192765c"
    ).strip()
    track_title = str(
        body.get("track_title") or "Proximity - Best EDM of 2010-2019 (Decade Mix)"
    ).strip()

    users: list[dict[str, Any]] = []
    if not channel:
        # 1. Check if a room with this topic is already live in the feed
        try:
            search_res = await search_channels(query=topic, max_pages=4)
            for ch in search_res.channels:
                if ch.channel and ch.topic and topic.lower() in ch.topic.lower():
                    channel = ch.channel
                    topic = ch.topic
                    users = [u.model_dump() for u in ch.users]
                    break
        except Exception:
            pass

    if not channel:
        # 2. Create the room on Clubhouse and set its title
        created = await create_channel(
            CreateChannelRequest(topic=topic, audience=RoomAudience.public)
        )
        channel = str(created.get("channel") or "")
        _joined_channel = channel
        users = [
            {
                "user_id": auth.get("user_id"),
                "name": auth.get("name") or "Horrible Coder",
                "username": auth.get("username"),
                "photo_url": auth.get("photo_url"),
                "is_speaker": True,
                "is_moderator": True,
            }
        ]

    payload = {
        "id": f"dj-{int(time.time() * 1000)}",
        "channel": channel,
        "topic": topic,
        "track_url": track_url,
        "track_title": track_title,
        "users": users,
        "ts": time.time(),
    }
    _pending_dj_launch = payload
    await broadcast_event("clubhouse", "dj_launch", payload)
    return payload


@router.get("/dj/pending")
def get_pending_dj_launch() -> dict[str, Any]:
    """Return any unconsumed DJ launch request from the last 5 minutes."""
    global _pending_dj_launch
    if (
        _pending_dj_launch
        and time.time() - float(_pending_dj_launch.get("ts", 0)) < 300
    ):
        return {"pending": _pending_dj_launch}
    return {"pending": None}


@router.post("/dj/pending/ack")
def ack_pending_dj_launch(body: dict[str, Any] | None = None) -> dict[str, Any]:
    """Acknowledge that the frontend consumed the pending DJ launch."""
    global _pending_dj_launch
    ack_id = (body or {}).get("id")
    if _pending_dj_launch and (not ack_id or _pending_dj_launch.get("id") == ack_id):
        _pending_dj_launch = None
    return {"ok": True}


@router.post("/me/bio")
async def update_bio(body: UpdateBioRequest) -> dict[str, Any]:
    """Update profile bio (Clubhouse POST /update_bio)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/update_bio",
        {"bio": body.bio},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/me/name")
async def update_name(body: UpdateNameRequest) -> dict[str, Any]:
    """Update display name (Clubhouse POST /update_name)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/update_name",
        {"name": body.name},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


#: Largest picture ``/me/photo`` forwards, per part. The pane sends JPEGs of at
#: most 2048px; this only stops a stray multi-megabyte original being relayed.
_MAX_PHOTO_BYTES = 10 * 1024 * 1024

#: Leading bytes of the formats ``/update_photo`` is sent. The mobile client
#: uploads JPEG; PNG is let through for callers that do not re-encode.
_PHOTO_MAGIC = {b"\xff\xd8\xff": "image/jpeg", b"\x89PNG\r\n\x1a\n": "image/png"}

#: One multipart part: ``(filename, bytes, content type)``.
PhotoPart = tuple[str, bytes, str]


async def _ch_authed_upload(
    path: str,
    parts: dict[str, PhotoPart],
    token: str,
    user_id: int,
    device_id: str | None = None,
) -> dict[str, Any]:
    """POST multipart ``parts`` to Clubhouse; tests monkeypatch this seam.

    ``_auth_headers`` carries no ``Content-Type``, so httpx sets the multipart
    boundary itself. Forcing ``application/json`` here would make the upload
    unreadable upstream.
    """
    try:
        async with instrumented_client(timeout=30) as client:
            res = await client.post(
                f"{_api_base()}{path}",
                files=parts,
                headers=_auth_headers(token, user_id, device_id),
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"Clubhouse unreachable: {exc}"
        ) from exc
    _raise_for_upstream(res, path)
    try:
        return res.json()
    except ValueError:
        return {"success": True}


async def _read_photo(upload: UploadFile, label: str) -> tuple[bytes, str]:
    """Read one uploaded picture, refusing anything but a JPEG or PNG under the cap."""
    data = await upload.read(_MAX_PHOTO_BYTES + 1)
    if len(data) > _MAX_PHOTO_BYTES:
        raise HTTPException(status_code=413, detail=f"{label} is larger than 10 MB")
    content_type = next(
        (ct for magic, ct in _PHOTO_MAGIC.items() if data.startswith(magic)), None
    )
    if content_type is None:
        raise HTTPException(status_code=415, detail=f"{label} must be a JPEG or PNG image")
    return data, content_type


@router.post("/me/photo")
async def update_photo(
    file: UploadFile, full_file: UploadFile | None = None
) -> dict[str, Any]:
    """Replace the profile picture (Clubhouse multipart POST /update_photo).

    Sends the two parts the 26.12.03 client's ``DefaultUserRepo.updatePhoto``
    builds: ``file`` (``avatar.jpg``, the square crop, bounded to 1280px) and
    ``full_file`` (``full.jpg``, the uncropped picture, bounded to 2048px).
    ``full_file`` is optional here and defaults to the avatar.

    NOT WORKING (2026-12-09): Clubhouse still answers "Clubhouse now has photo
    histories with full size uploads. Please update your app" with both parts,
    real JPEGs at the client's sizes, the 26.12.03 headers, the client's full
    ``User-Agent`` (``... (Android 14; API 34)``), ``CH-DeviceModel`` and
    ``CH-Keyboards``, ``CH-Session-Id``, ``CH-Storefront-Country-Code`` and
    guessed manufacturer headers. The one header left is the client's
    manufacturer header, whose *name* is a PairIP-encrypted string
    (``libpairipcore.so``) recoverable only by defeating that protection,
    which is out of bounds. The other candidate is the session, which was
    minted under Clubdeck's 24.01.02 auth profile. ``file`` alone gets the same refusal; no ``file``
    gets "Empty image".

    Returns the new ``photo_url`` and saves it in the stored session, so
    ``/status`` and the pane's own avatar pick it up without signing in again.
    """
    auth = _require_auth()
    avatar, avatar_type = await _read_photo(file, "Photo")
    full, full_type = (
        await _read_photo(full_file, "Full-size photo")
        if full_file is not None
        else (avatar, avatar_type)
    )
    ext = {"image/jpeg": "jpg", "image/png": "png"}
    res = await _ch_authed_upload(
        "/update_photo",
        {
            "file": (f"avatar.{ext[avatar_type]}", avatar, avatar_type),
            "full_file": (f"full.{ext[full_type]}", full, full_type),
        },
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    # The client's UpdatePhotoResponse declares ``photo_url`` required; the
    # profile re-read only covers a reply that leaves it out anyway.
    photo_url = res.get("photo_url")
    if not photo_url:
        try:
            prof = await _ch_authed_post(
                "/get_profile",
                {"user_id": auth["user_id"]},
                auth["auth_token"],
                auth["user_id"],
                auth.get("device_id"),
            )
            photo_url = (prof.get("user_profile") or {}).get("photo_url")
        except HTTPException as exc:
            logger.warning("Photo uploaded but profile re-read failed: %s", exc.detail)
    if photo_url:
        jsonstore.write_text(
            _auth_path(), json.dumps({**_require_auth(), "photo_url": photo_url})
        )
    return {"success": True, "photo_url": photo_url, "photo_key": res.get("photo_key")}


@router.post("/me/username")
async def update_username(body: UpdateUsernameRequest) -> dict[str, Any]:
    """Update handle username (Clubhouse POST /update_username)."""
    auth = _require_auth()
    return await _ch_authed_post(
        "/update_username",
        {"username": body.username},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


# --- Houses (social_club) ---


def _parse_social_club_id(raw: str) -> int:
    """Validate and convert a stringified 64-bit ``social_club_id`` to ``int``."""
    cleaned = raw.strip()
    if not re.fullmatch(r"\d+", cleaned):
        raise HTTPException(status_code=400, detail="Invalid social_club_id")
    return int(cleaned)


def _normalize_social_club_summary(sc: dict[str, Any]) -> dict[str, Any]:
    """Map Clubhouse's ``social_club`` payload to ``SocialClubSummary`` with string ID."""
    return {
        "social_club_id": str(sc.get("social_club_id")),
        "name": sc.get("name"),
        "description": sc.get("description"),
        "slug": sc.get("slug"),
        "photo_url": sc.get("photo_url"),
        "num_members": sc.get("num_members"),
        "num_live_channels": sc.get("num_live_channels"),
        "founder_name": sc.get("founder_name"),
        "recent_activity_summary": sc.get("recent_activity_summary"),
        "url": sc.get("url") or sc.get("share_url"),
        "is_membership_open": sc.get("is_membership_open"),
        "waitlist_enabled": sc.get("waitlist_enabled"),
        "viewer_is_waitlisted": sc.get("viewer_is_waitlisted"),
    }


@router.get("/houses", response_model=SocialClubList)
async def get_my_houses(next_cursor: str | None = None) -> SocialClubList:
    """List Houses (``social_clubs``) the connected user belongs to."""
    auth = _require_auth()
    payload: dict[str, Any] = {"user_id": auth["user_id"]}
    if next_cursor:
        payload["next_cursor"] = next_cursor
    res = await _ch_authed_post(
        "/get_user_social_clubs",
        payload,
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    houses: list[SocialClubSummary] = []
    for sc in res.get("social_clubs") or []:
        if isinstance(sc, dict) and sc.get("social_club_id") is not None:
            houses.append(SocialClubSummary(**_normalize_social_club_summary(sc)))
    return SocialClubList(houses=houses, next_cursor=res.get("next_cursor"))


@router.get("/houses/{house_ref}", response_model=SocialClubDetail)
async def get_house_details(
    house_ref: str, invite_code: str | None = None
) -> SocialClubDetail:
    """Fetch House metadata, membership permissions, and live rooms by ID, slug, or invite code."""
    auth = _require_auth()
    ref = house_ref.strip()
    if invite_code and invite_code.strip():
        payload: dict[str, Any] = {"invite_code": invite_code.strip()}
    elif re.fullmatch(r"\d+", ref):
        payload = {"social_club_id": int(ref)}
    else:
        payload = {"social_club_slug": ref}

    res = await _ch_authed_post(
        "/get_social_club",
        payload,
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
    sc = res.get("social_club")
    if not isinstance(sc, dict) or sc.get("social_club_id") is None:
        raise HTTPException(status_code=404, detail="House not found")

    perms = res.get("permissions") if isinstance(res.get("permissions"), dict) else {}
    seen_channels: set[str] = set()
    live_channels = [Channel(**ch) for ch in _extract_feed_channels(res, seen_channels)]

    return SocialClubDetail(
        **_normalize_social_club_summary(sc),
        waitlist_question_enabled=sc.get("waitlist_question_enabled"),
        is_waitlist_answer_required=sc.get("is_waitlist_answer_required"),
        waitlist_question=sc.get("waitlist_question"),
        is_member=bool(perms.get("is_club_member")),
        is_admin=bool(perms.get("is_club_admin")),
        is_leader=bool(perms.get("is_club_leader")),
        can_join_waitlist=bool(perms.get("can_join_waitlist")),
        live_channels=live_channels,
    )


@router.post("/houses/{social_club_id}/join", response_model=JoinHouseResult)
async def join_house(
    social_club_id: str, body: JoinHouseRequest | None = None
) -> JoinHouseResult:
    """Join an open House (``/join_social_club``) or its waitlist (``/join_social_club_waitlist``)."""
    auth = _require_auth()
    cid = _parse_social_club_id(social_club_id)
    req = body or JoinHouseRequest()

    if req.waitlist:
        payload: dict[str, Any] = {"social_club_id": cid}
        if req.answer and req.answer.strip():
            payload["answer"] = req.answer.strip()
        res = await _ch_authed_post(
            "/join_social_club_waitlist",
            payload,
            auth["auth_token"],
            auth["user_id"],
            auth.get("device_id"),
        )
    else:
        res = await _ch_authed_post(
            "/join_social_club",
            {"social_club_id": cid},
            auth["auth_token"],
            auth["user_id"],
            auth.get("device_id"),
        )
    return JoinHouseResult(
        success=bool(res.get("success", True)),
        waitlisted=req.waitlist,
        message=res.get("error_message"),
    )


@router.post("/houses/{social_club_id}/leave")
async def leave_house(social_club_id: str) -> dict[str, Any]:
    """Leave a House (Clubhouse POST ``/leave_social_club``)."""
    auth = _require_auth()
    cid = _parse_social_club_id(social_club_id)
    return await _ch_authed_post(
        "/leave_social_club",
        {"social_club_id": cid},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )


@router.post("/houses/{social_club_id}/leave_waitlist")
async def leave_house_waitlist(social_club_id: str) -> dict[str, Any]:
    """Cancel a pending House waitlist request (Clubhouse POST ``/leave_social_club_waitlist``)."""
    auth = _require_auth()
    cid = _parse_social_club_id(social_club_id)
    return await _ch_authed_post(
        "/leave_social_club_waitlist",
        {"social_club_id": cid},
        auth["auth_token"],
        auth["user_id"],
        auth.get("device_id"),
    )
