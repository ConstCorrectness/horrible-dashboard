"""Server-wide Clubhouse DJ (`!song <query>` in match chat).

Resolves a track query, YouTube link, or direct audio URL using `yt-dlp`,
caches the downloaded audio inside `data_dir() / "hassault_dj_cache"` (capped
to the most recent tracks), stores the active track on the `MatchServer`, and
broadcasts `dj_track` / `dj_stop` plus chat announcements to every active room
so players across the server hear the same music.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from backend.paths import data_dir

_SONG_CMD_RE = re.compile(r"^[!/](?:song|dj)(?:\s+(.*))?$", re.IGNORECASE)
_STOP_CMD_RE = re.compile(
    r"^[!/](?:stopmusic|song\s+stop|song\s+off|dj\s+stop)$", re.IGNORECASE
)
_YT_ID_RE = re.compile(r"(?:v=|youtu\.be/|/shorts/|/embed/)([A-Za-z0-9_-]{11})")
_TRACK_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{4,64}$")

MAX_CACHED_FILES = 16
_DOWNLOAD_LOCK = asyncio.Lock()


def parse_song_command(text: str) -> tuple[str, str] | None:
    """Parse `!song <query>` or `!song stop` from cleaned chat text."""
    stripped = text.strip()
    if not stripped:
        return None
    if _STOP_CMD_RE.match(stripped):
        return ("stop", "")
    m = _SONG_CMD_RE.match(stripped)
    if not m:
        return None
    arg = (m.group(1) or "").strip()
    if not arg:
        return None
    if arg.lower() in ("stop", "off", "pause", "clear"):
        return ("stop", "")
    return ("play", arg)


def cache_dir() -> Path:
    path = data_dir() / "hassault_dj_cache"
    path.mkdir(parents=True, exist_ok=True)
    return path


def media_path(track_id: str) -> Path | None:
    """Return the cached audio file for `track_id`, if present."""
    if not _TRACK_ID_RE.fullmatch(track_id):
        return None
    root = cache_dir()
    for entry in root.iterdir():
        if entry.is_file() and entry.stem == track_id:
            return entry
    return None


def _prune_cache(root: Path, keep: int = MAX_CACHED_FILES) -> None:
    files = [p for p in root.iterdir() if p.is_file()]
    if len(files) <= keep:
        return
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    for stale in files[keep:]:
        try:
            stale.unlink(missing_ok=True)
        except OSError:
            pass


def _is_direct_audio_url(query: str) -> bool:
    if not re.match(r"^https?://", query, re.IGNORECASE):
        return False
    if re.search(r"youtube\.com|youtu\.be|soundcloud\.com", query, re.IGNORECASE):
        return False
    parsed = urlparse(query)
    return parsed.path.lower().endswith(
        (".mp3", ".ogg", ".wav", ".m4a", ".webm", ".opus", ".aac")
    )


def _resolve_sync(query: str) -> tuple[str, str, str]:
    """Download/locate audio for `query` and return `(track_id, title, url)`."""
    if _is_direct_audio_url(query):
        parsed = urlparse(query)
        name = Path(parsed.path).name or "Audio Stream"
        tid = hashlib.sha1(query.encode("utf-8")).hexdigest()[:16]
        return tid, name, query

    yt_match = _YT_ID_RE.search(query)
    yt_id = yt_match.group(1) if yt_match else ""
    key = yt_id or query.strip().lower()
    track_id = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
    root = cache_dir()

    import yt_dlp  # noqa: PLC0415
    from backend.modules import ytdl  # noqa: PLC0415

    target_url = (
        f"https://www.youtube.com/watch?v={yt_id}"
        if yt_id
        else (
            query
            if re.match(r"^https?://", query, re.IGNORECASE)
            else f"ytsearch1:{query}"
        )
    )

    existing = media_path(track_id)
    meta_opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "js_runtimes": {name: dict(cfg) for name, cfg in ytdl.JS_RUNTIMES.items()},
    }
    title = query
    with yt_dlp.YoutubeDL(meta_opts) as ydl:
        info = ydl.extract_info(target_url, download=False)
        if isinstance(info, dict) and "entries" in info and info["entries"]:
            info = next((e for e in info["entries"] if e), None)
        if not isinstance(info, dict):
            raise ValueError(f"No track found for {query!r}")
        raw_title = str(info.get("title") or query).strip()
        uploader = str(info.get("artist") or info.get("uploader") or "").strip()
        title = (
            f"{uploader} - {raw_title}"
            if uploader and uploader.lower() not in raw_title.lower()
            else raw_title
        )
        # Re-key search queries by exact resolved video id so variants hit cache cleanly.
        resolved_id = str(info.get("id") or "").strip()
        if resolved_id:
            track_id = hashlib.sha1(resolved_id.encode("utf-8")).hexdigest()[:16]
            existing = media_path(track_id)
        if info.get("webpage_url"):
            target_url = str(info["webpage_url"])

    if existing is None:
        dl_opts: dict[str, Any] = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
            "outtmpl": str(root / f"{track_id}.%(ext)s"),
            "max_filesize": 35 * 1024 * 1024,
            "js_runtimes": {name: dict(cfg) for name, cfg in ytdl.JS_RUNTIMES.items()},
        }
        ytdl.fetch_blocking(yt_dlp, target_url, dl_opts)
        _prune_cache(root)

    if media_path(track_id) is None:
        raise ValueError("Audio download did not produce a cached media file")
    return track_id, title[:120], f"/api/hassault/dj/media/{track_id}"


async def _broadcast_system_chat(server: Any, rooms: list[Any], text: str) -> None:
    from backend.modules.hassault import chat

    msg = chat.message(
        sender_id="clubhouse-dj",
        sender_name="Clubhouse DJ",
        team=0,
        is_team=False,
        text=text,
    )
    for r in rooms:
        await server.broadcast_event(r, "chat", msg)


async def handle_command(
    server: Any, room: Any, requester: str, cmd: tuple[str, str]
) -> None:
    """Execute a parsed `!song` command and broadcast server-wide DJ playback."""
    kind, query = cmd
    if kind == "stop":
        server._dj_track = None
        rooms = list(server.rooms.values()) or [room]
        for r in rooms:
            await server.broadcast_event(r, "dj_stop", {})
        await _broadcast_system_chat(
            server, rooms, f"🎧 Clubhouse DJ · Playback stopped ({requester})."
        )
        return

    await _broadcast_system_chat(
        server, [room], f'🎵 Clubhouse DJ searching: "{query}"…'
    )
    async with _DOWNLOAD_LOCK:
        try:
            track_id, title, url = await asyncio.to_thread(_resolve_sync, query)
        except Exception as exc:  # noqa: BLE001
            await _broadcast_system_chat(
                server, [room], f'⚠️ Clubhouse DJ could not play "{query}": {exc}'
            )
            return

    track = {
        "id": track_id,
        "title": title,
        "url": url,
        "requester": requester,
        "startedAt": round(time.time() * 1000),
    }
    server._dj_track = track
    rooms = list(server.rooms.values()) or [room]
    for r in rooms:
        await server.broadcast_event(r, "dj_track", track)
    await _broadcast_system_chat(
        server,
        rooms,
        f"🎧 Clubhouse DJ · Now playing: {title} (requested by {requester})",
    )
