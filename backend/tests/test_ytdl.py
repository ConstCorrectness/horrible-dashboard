"""Tests for shared yt-dlp download fallback handling."""

from __future__ import annotations

import copy
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.modules import ytdl

YT_URL = "https://www.youtube.com/watch?v=jcXrEe4XThU"


def _make_fake_ytdlp(outcomes: list[object]):
    calls: list[dict] = []

    class FakeYDL:
        def __init__(self, opts):
            self._opts = opts
            calls.append(copy.deepcopy(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def extract_info(self, _url, download):
            assert download is True
            # Simulate yt-dlp mutating js_runtimes in place.
            if "js_runtimes" in self._opts:
                self._opts["js_runtimes"].pop("deno", None)
            outcome = outcomes.pop(0)
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

    return SimpleNamespace(YoutubeDL=FakeYDL), calls


def test_fetch_blocking_succeeds_without_fallback(tmp_path: Path):
    opts = ytdl.base_opts("track1", tmp_path)
    opts["format"] = ytdl.AUDIO_FORMAT
    fake, calls = _make_fake_ytdlp([{"ext": "m4a", "title": "Mix"}])

    info = ytdl.fetch_blocking(fake, YT_URL, opts)

    assert info["ext"] == "m4a"
    assert len(calls) == 1


def test_fetch_blocking_retries_alternate_clients_on_403_and_cleans_partials(
    tmp_path: Path,
):
    partial = tmp_path / "track1.m4a.part"
    partial.write_bytes(b"partial")

    opts = ytdl.base_opts("track1", tmp_path)
    opts["format"] = ytdl.AUDIO_FORMAT
    fake, calls = _make_fake_ytdlp(
        [
            RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden"),
            {"ext": "m4a", "title": "Mix"},
        ]
    )

    info = ytdl.fetch_blocking(fake, YT_URL, opts)

    assert info["ext"] == "m4a"
    assert not partial.exists()
    assert len(calls) == 2
    assert calls[1]["extractor_args"] == {
        "youtube": {"player_client": list(ytdl.FALLBACK_YOUTUBE_CLIENTS)}
    }
    assert "deno" in calls[1]["js_runtimes"]


def test_fetch_blocking_falls_back_to_hls_audio_when_alt_clients_403(tmp_path: Path):
    opts = ytdl.base_opts("track1", tmp_path)
    opts["format"] = ytdl.AUDIO_FORMAT
    err_403 = RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")
    fake, calls = _make_fake_ytdlp([err_403, err_403, {"ext": "mp4", "title": "Mix"}])

    info = ytdl.fetch_blocking(fake, YT_URL, opts)

    assert info["ext"] == "mp4"
    assert len(calls) == 3
    assert calls[2]["format"] == ytdl.HLS_AUDIO_FORMAT
    assert "deno" in calls[2]["js_runtimes"]


def test_fetch_blocking_does_not_retry_non_403_or_non_youtube(tmp_path: Path):
    opts = ytdl.base_opts("track1", tmp_path)
    opts["format"] = ytdl.AUDIO_FORMAT

    fake_500, calls_500 = _make_fake_ytdlp([RuntimeError("HTTP Error 500")])
    with pytest.raises(RuntimeError, match="500"):
        ytdl.fetch_blocking(fake_500, YT_URL, opts)
    assert len(calls_500) == 1

    fake_other, calls_other = _make_fake_ytdlp([RuntimeError("HTTP Error 403: Forbidden")])
    with pytest.raises(RuntimeError, match="403"):
        ytdl.fetch_blocking(fake_other, "https://example.com/audio.mp3", opts)
    assert len(calls_other) == 1


def test_fetch_blocking_reraises_original_403_when_all_fallbacks_fail(tmp_path: Path):
    opts = ytdl.base_opts("track1", tmp_path)
    opts["format"] = ytdl.AUDIO_FORMAT
    original = RuntimeError("original 403: Forbidden")
    fake, calls = _make_fake_ytdlp(
        [
            original,
            RuntimeError("client retry failed"),
            RuntimeError("hls retry failed"),
        ]
    )

    with pytest.raises(RuntimeError) as exc_info:
        ytdl.fetch_blocking(fake, YT_URL, opts)

    assert exc_info.value is original
    assert len(calls) == 3
