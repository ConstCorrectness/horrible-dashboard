import asyncio
import json
import logging
import subprocess

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.app import app
from backend.modules.clubhouse import routes

FAKE_PROFILE = {
    "user_id": 4242,
    "username": "horrible",
    "name": "Horrible",
    "photo_url": "https://example.com/p.jpg",
}


@pytest.fixture
def client(tmp_path, monkeypatch) -> TestClient:
    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    # Process-global like the upstream account it mirrors; a join in one test
    # must not make the next test's sign-out try to leave it.
    monkeypatch.setattr(routes, "_joined_channel", None)
    return TestClient(app)


def _connect(tmp_path) -> None:
    (tmp_path / "clubhouse-auth.json").write_text(
        json.dumps({"auth_token": "T", "user_id": 4242, "device_id": "D"})
    )


def test_channels_requires_connection(client: TestClient) -> None:
    assert client.get("/api/clubhouse/channels").status_code == 409


def test_channels_returns_parsed_rooms(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/get_feed_v3", "T", 4242, "D")
        return {
            "items": [
                {
                    "channel": {
                        "channel": "abc",
                        "topic": "Late night code",
                        "num_speakers": 2,
                        "num_all": 9,
                        "social_club": {"name": "Builders"},
                        "users": [{"user_id": 1, "name": "Ada", "is_speaker": True}],
                    }
                }
            ],
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    body = client.get("/api/clubhouse/channels").json()
    assert body["channels"][0]["topic"] == "Late night code"
    assert body["channels"][0]["club"]["name"] == "Builders"
    assert body["channels"][0]["users"][0]["name"] == "Ada"


def test_following_returns_users(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_get(path, token, user_id, device_id=None, params=None):
        # get_following was removed upstream; get_cofollows replaces it and is a
        # GET with query params, not a POST body.
        assert path == "/get_cofollows"
        assert params["user_id"] == 4242
        return {"users": [{"user_id": 7, "username": "bob", "name": "Bob"}]}

    monkeypatch.setattr(routes, "_ch_authed_get", fake_get)
    body = client.get("/api/clubhouse/following").json()
    assert body["users"][0]["username"] == "bob"


def test_channels_surfaces_feed_failure(client, tmp_path, monkeypatch) -> None:
    """A dead feed must not render as an empty room list."""
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        raise HTTPException(status_code=502, detail="Clubhouse: unavailable")

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.get("/api/clubhouse/channels")
    assert res.status_code == 502


def test_channels_keeps_partial_pages(client, tmp_path, monkeypatch) -> None:
    """Page one succeeding and a later page failing keeps what we already have."""
    _connect(tmp_path)
    calls: list[int] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        calls.append(1)
        if len(calls) > 1:
            raise HTTPException(status_code=502, detail="Clubhouse: unavailable")
        return {
            "items": [{"channel": {"channel": "abc", "topic": "Still here"}}],
            "next_cursor": "c2",
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    body = client.get("/api/clubhouse/channels").json()
    assert [c["topic"] for c in body["channels"]] == ["Still here"]


def test_notifications_use_activities_cursor(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_get(path, token, user_id, device_id=None, params=None):
        assert path == "/get_activities"
        assert params == {"next_cursor": "abc"}
        return {"activities": [{"notification_id": 1}], "next_cursor": "def"}

    monkeypatch.setattr(routes, "_ch_authed_get", fake_get)
    body = client.get("/api/clubhouse/notifications?next_cursor=abc").json()
    assert body["notifications"] == [{"notification_id": 1}]
    assert body["next_cursor"] == "def"


@pytest.mark.parametrize(
    ("enabled", "permission", "expected"),
    [
        (True, "everyone", 2),
        (True, "followed_by_speakers", 3),
        (True, "open_mic", 0),
        # Disabled is not a flag any more — it is the LOCKED value.
        (False, "everyone", 1),
    ],
)
def test_handraise_settings_map_to_wire_ints(
    client, tmp_path, monkeypatch, enabled, permission, expected
) -> None:
    """The old API's 1 meant "everyone"; here it means LOCKED, so the mapping
    must be explicit rather than a passed-through number."""
    _connect(tmp_path)
    sent: dict[str, object] = {}

    async def fake_post(path, payload, token, user_id, device_id=None):
        sent.update({"path": path, **payload})
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-room/handraise_settings",
        json={"is_enabled": enabled, "handraise_permission": permission},
    )
    assert res.status_code == 200
    assert sent["path"] == "/update_handraise_queue_setting"
    assert sent["handraise_queue_setting"] == expected


def test_handraise_queue_reads_queue(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_get(path, token, user_id, device_id=None, params=None):
        assert path == "/get_handraise_queue"
        assert params == {"channel": "my-room"}
        return {"handraises": [{"user_id": 9, "name": "Ada"}]}

    monkeypatch.setattr(routes, "_ch_authed_get", fake_get)
    body = client.get("/api/clubhouse/channels/my-room/handraise_queue").json()
    assert body["handraises"][0]["name"] == "Ada"


def _mock_ch(monkeypatch, responses: dict[str, dict]) -> list[tuple[str, dict]]:
    calls: list[tuple[str, dict]] = []

    async def fake_run_helper(
        action: str, phone_number: str, extra_arg: str = ""
    ) -> dict:
        path = (
            "/start_phone_number_auth"
            if action == "start"
            else "/complete_phone_number_auth"
        )
        payload = {"phone_number": phone_number}
        if action == "complete":
            payload["verification_code"] = extra_arg
        calls.append((path, payload))
        return responses[path]

    monkeypatch.setattr(routes, "_run_helper", fake_run_helper)
    return calls


def test_status_disconnected_by_default(client: TestClient) -> None:
    res = client.get("/api/clubhouse/status")
    assert res.status_code == 200
    assert res.json()["connected"] is False


def test_start_auth_passes_phone_through(client: TestClient, monkeypatch) -> None:
    calls = _mock_ch(monkeypatch, {"/start_phone_number_auth": {"success": True}})
    res = client.post(
        "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}
    assert calls == [("/start_phone_number_auth", {"phone_number": "+15551234567"})]


def test_start_auth_rejects_bad_phone(client: TestClient) -> None:
    res = client.post("/api/clubhouse/auth/start", json={"phone_number": "555-1234"})
    assert res.status_code == 422


def test_start_auth_succeeds_even_if_rc_token_present(
    client: TestClient, monkeypatch
) -> None:
    calls = _mock_ch(
        monkeypatch,
        {
            "/start_phone_number_auth": {
                "success": True,
                "send_rc_token": True,
            }
        },
    )
    res = client.post(
        "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}
    assert calls == [("/start_phone_number_auth", {"phone_number": "+15551234567"})]


def test_start_auth_fails_if_api_reports_failure(
    client: TestClient, monkeypatch
) -> None:
    calls = _mock_ch(
        monkeypatch,
        {
            "/start_phone_number_auth": {
                "success": False,
                "error_message": "Too many attempts",
            }
        },
    )
    res = client.post(
        "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
    )
    assert res.status_code == 400
    assert "Too many attempts" in res.json()["detail"]
    assert calls == [("/start_phone_number_auth", {"phone_number": "+15551234567"})]


def test_complete_auth_persists_and_never_leaks_token(
    client: TestClient, monkeypatch
) -> None:
    _mock_ch(
        monkeypatch,
        {
            "/complete_phone_number_auth": {
                "auth_token": "SECRET-TOKEN",
                "refresh_token": "SECRET-REFRESH",
                "user_profile": FAKE_PROFILE,
            }
        },
    )
    res = client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "1234"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["connected"] is True
    assert body["username"] == "horrible"
    assert "SECRET" not in res.text

    status = client.get("/api/clubhouse/status")
    assert status.json()["connected"] is True
    assert "SECRET" not in status.text


def test_complete_auth_wrong_code_is_400(client: TestClient, monkeypatch) -> None:
    _mock_ch(monkeypatch, {"/complete_phone_number_auth": {"success": False}})
    res = client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "0000"},
    )
    assert res.status_code == 400


def test_start_auth_attestation_gate_points_to_token_connect(
    client: TestClient, monkeypatch
) -> None:
    async def fake_run_helper(action, phone, extra=""):
        return {
            "success": False,
            "is_blocked": False,
            "error_message": "login did not pass token validation!",
        }

    monkeypatch.setattr(routes, "_run_helper", fake_run_helper)
    res = client.post(
        "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "Auth token" in detail
    assert "attestation" in detail.lower()


def test_complete_auth_unverified_code_says_so(client: TestClient, monkeypatch) -> None:
    # A refused code comes back as success:true + is_verified:false, with no token.
    _mock_ch(
        monkeypatch,
        {
            "/complete_phone_number_auth": {
                "success": True,
                "is_verified": False,
                "number_of_attempts_remaining": 3,
            }
        },
    )
    res = client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "123456"},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "3 attempts left" in detail
    assert "request a new one" in detail
    assert client.get("/api/clubhouse/status").json()["connected"] is False


def test_headers_match_the_current_client() -> None:
    headers = routes._headers("D")
    # CH-AppBuild is the numeric build, never the dotted version string.
    assert headers["CH-AppBuild"].isdigit()
    assert headers["User-Agent"] == f"clubhouse/android/{headers['CH-AppBuild']}"
    assert headers["CH-AppVersion"] != headers["CH-AppBuild"]


def test_connect_with_token_validates_and_stores(
    client: TestClient, monkeypatch
) -> None:
    calls: list[tuple] = []

    async def fake_authed_post(path, payload, token, user_id, device_id=None):
        calls.append((path, payload, token, user_id, device_id))
        return {"user_profile": FAKE_PROFILE}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_authed_post)
    res = client.post(
        "/api/clubhouse/auth/token",
        json={"auth_token": "TKN", "user_id": 4242, "device_id": "DEV-1"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["connected"] is True
    assert body["username"] == "horrible"
    assert "TKN" not in res.text  # token never echoed back
    # Validated against /get_profile, NOT /me: Cloudflare rate-blocks /me, and
    # connect must not depend on the one route that is intermittently 503.
    assert calls == [("/get_profile", {"user_id": 4242}, "TKN", 4242, "DEV-1")]

    status = client.get("/api/clubhouse/status")
    assert status.json()["connected"] is True


def _write_clubdeck_profile(monkeypatch, tmp_path, data: dict) -> None:
    profile = tmp_path / "clubdeck-profile.json"
    profile.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setenv("HORRIBLE_CLUBDECK_PROFILE", str(profile))


CLUBDECK_PROFILE = {
    "token": "CD-TOKEN",
    "userId": 2125780680,
    "deviceId": "CLUBDECK-DEVICE",
    "user": {"username": "horribleguru", "name": "Horrible Program"},
}


def test_clubdeck_availability_absent(client, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("HORRIBLE_CLUBDECK_PROFILE", str(tmp_path / "nope.json"))
    body = client.get("/api/clubhouse/auth/clubdeck").json()
    assert body["available"] is False
    assert "isn't installed" in body["reason"]


def test_clubdeck_availability_signed_out(client, tmp_path, monkeypatch) -> None:
    # File present (Clubdeck installed) but no token -> signed out, a distinct state.
    _write_clubdeck_profile(monkeypatch, tmp_path, {"user": {"username": "x"}})
    body = client.get("/api/clubhouse/auth/clubdeck").json()
    assert body["available"] is False
    assert "not signed in" in body["reason"]


def test_clubdeck_availability_previews_without_leaking_token(
    client, tmp_path, monkeypatch
) -> None:
    _write_clubdeck_profile(monkeypatch, tmp_path, CLUBDECK_PROFILE)
    res = client.get("/api/clubhouse/auth/clubdeck")
    assert res.json() == {
        "available": True,
        "username": "horribleguru",
        "name": "Horrible Program",
        "reason": None,
    }
    assert "CD-TOKEN" not in res.text  # the token is never in the availability reply


def test_import_clubdeck_connects_with_its_session(
    client, tmp_path, monkeypatch
) -> None:
    _write_clubdeck_profile(monkeypatch, tmp_path, CLUBDECK_PROFILE)
    calls: list[tuple] = []

    async def fake_authed_post(path, payload, token, user_id, device_id=None):
        calls.append((path, payload, token, user_id, device_id))
        return {"user_profile": FAKE_PROFILE}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_authed_post)
    res = client.post("/api/clubhouse/auth/import-clubdeck")
    assert res.status_code == 200
    assert res.json()["connected"] is True
    assert "CD-TOKEN" not in res.text
    # Clubdeck's own token, user id and device id are what get used.
    assert calls == [
        (
            "/get_profile",
            {"user_id": 2125780680},
            "CD-TOKEN",
            2125780680,
            "CLUBDECK-DEVICE",
        )
    ]
    stored = json.loads((tmp_path / "clubhouse-auth.json").read_text())
    assert stored["device_id"] == "CLUBDECK-DEVICE"
    # The device is adopted so a later sign-in from here presents the same one.
    assert (tmp_path / "clubhouse-device-id").read_text().strip() == "CLUBDECK-DEVICE"


def test_import_clubdeck_without_a_session_is_404(
    client, tmp_path, monkeypatch
) -> None:
    monkeypatch.setenv("HORRIBLE_CLUBDECK_PROFILE", str(tmp_path / "nope.json"))
    res = client.post("/api/clubhouse/auth/import-clubdeck")
    assert res.status_code == 404
    assert "Clubdeck" in res.json()["detail"]


def test_connect_with_token_rejects_bad_token(client: TestClient, monkeypatch) -> None:
    from fastapi import HTTPException

    async def fake_authed_post(path, payload, token, user_id, device_id=None):
        raise HTTPException(status_code=401, detail="Clubhouse: unauthorized")

    monkeypatch.setattr(routes, "_ch_authed_post", fake_authed_post)
    res = client.post(
        "/api/clubhouse/auth/token", json={"auth_token": "bad", "user_id": 1}
    )
    assert res.status_code == 401
    assert client.get("/api/clubhouse/status").json()["connected"] is False


def test_disconnect(client: TestClient, monkeypatch) -> None:
    _mock_ch(
        monkeypatch,
        {
            "/complete_phone_number_auth": {
                "auth_token": "T",
                "user_profile": FAKE_PROFILE,
            }
        },
    )
    client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "1234"},
    )
    res = client.delete("/api/clubhouse/auth")
    assert res.json()["connected"] is False
    assert client.get("/api/clubhouse/status").json()["connected"] is False


def _record_posts(monkeypatch, *, fail: set[str] = frozenset()) -> list[tuple]:
    """Fake every authed POST, recording (path, payload, token) in call order."""
    calls: list[tuple] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        calls.append((path, payload, token))
        if path in fail:
            raise HTTPException(status_code=400, detail="Clubhouse: nope")
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    return calls


def test_sign_out_leaves_the_joined_room_before_forgetting_the_token(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    calls = _record_posts(monkeypatch)
    client.post("/api/clubhouse/channels/room-1/join")

    res = client.delete("/api/clubhouse/auth")

    assert res.json()["connected"] is False
    # The leave went out with the token that sign-out then deleted.
    assert calls[-1] == ("/leave_channel", {"channel": "room-1"}, "T")
    assert not (tmp_path / "clubhouse-auth.json").exists()


def test_sign_out_after_an_explicit_leave_does_not_leave_again(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    calls = _record_posts(monkeypatch)
    client.post("/api/clubhouse/channels/room-1/join")
    client.post("/api/clubhouse/channels/room-1/leave")
    before = len(calls)

    client.delete("/api/clubhouse/auth")

    assert len(calls) == before


def test_sign_out_survives_a_failed_leave(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)
    _record_posts(monkeypatch, fail={"/leave_channel"})
    client.post("/api/clubhouse/channels/room-1/join")

    res = client.delete("/api/clubhouse/auth")

    assert res.status_code == 200
    assert client.get("/api/clubhouse/status").json()["connected"] is False


def test_sign_out_drops_the_rooms_voice_agent_memory(
    client, tmp_path, monkeypatch
) -> None:
    from backend.modules.clubhouse import voice

    _connect(tmp_path)
    _record_posts(monkeypatch)
    client.post("/api/clubhouse/channels/room-1/join")
    voice.session_for("room-1")

    client.delete("/api/clubhouse/auth")

    assert "room-1" not in voice._sessions


def test_join_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/join_channel", "T", 4242, "D")
        assert payload == {"channel": "my-channel"}
        return {
            "success": True,
            "channel_id": 999,
            "channel": "my-channel",
            "token": "AGORA-RTC-TOKEN",
            "rtm_token": "AGORA-RTM-TOKEN",
            "pubnub_token": "PN-TOKEN",
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/my-channel/join")
    assert res.status_code == 200
    body = res.json()
    assert body["success"] is True
    assert body["channel"] == "my-channel"
    assert body["token"] == "AGORA-RTC-TOKEN"
    assert body["rtm_token"] == "AGORA-RTM-TOKEN"
    assert body["pubnub_token"] == "PN-TOKEN"
    assert body["user_id"] == 4242


def test_leave_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/leave_channel", "T", 4242, "D")
        assert payload == {"channel": "my-channel"}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/my-channel/leave")
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_active_ping(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/active_ping", "T", 4242, "D")
        assert payload == {"channel": "my-channel"}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/my-channel/ping")
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_reaction_forwards_any_real_emoji(client, tmp_path, monkeypatch) -> None:
    # Any genuine emoji is allowed, not only the room's offered options.
    _connect(tmp_path)

    sent: list[dict] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert path == "/emoji_reaction"
        sent.append(payload)
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/reaction", json={"emoji": "🎉"}
    )
    assert res.status_code == 200
    assert sent == [{"channel": "my-channel", "emoji": "🎉"}]


def test_reaction_forwards_short_text(client, tmp_path, monkeypatch) -> None:
    # Custom text reactions are allowed: any short single-line string, trimmed.
    _connect(tmp_path)

    sent: list[dict] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        sent.append(payload)
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/reaction", json={"emoji": "  gg wp "}
    )
    assert res.status_code == 200
    assert sent == [{"channel": "my-channel", "emoji": "gg wp"}]


@pytest.mark.parametrize(
    "emoji",
    ["", "   ", "x" * 65, "line one\nline two", "\u202eevil", "a\u2028b"],
)
def test_reaction_rejects_empty_long_or_control(
    client, tmp_path, monkeypatch, emoji
) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        raise AssertionError("an invalid reaction must never reach Clubhouse")

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/reaction", json={"emoji": emoji}
    )
    assert res.status_code == 422


def test_gif_reaction_forwards_giphy_id(client, tmp_path, monkeypatch) -> None:
    # GIFs go to Clubhouse's dedicated /gif_reaction endpoint, by Giphy id.
    _connect(tmp_path)

    sent: list[tuple[str, dict]] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        sent.append((path, payload))
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/gif-reaction",
        json={"giphy_id": "eA0ISBY2td31e"},
    )
    assert res.status_code == 200
    assert sent == [
        ("/gif_reaction", {"channel": "my-channel", "giphy_id": "eA0ISBY2td31e"})
    ]


def test_gif_reaction_includes_target_when_directed(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)

    sent: list[tuple[str, dict]] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        sent.append((path, payload))
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/gif-reaction",
        json={"giphy_id": "eA0ISBY2td31e", "target_user_id": 760006201},
    )
    assert res.status_code == 200
    assert sent == [
        (
            "/gif_reaction",
            {
                "channel": "my-channel",
                "giphy_id": "eA0ISBY2td31e",
                "target_user_id": 760006201,
            },
        )
    ]


def test_gif_reaction_rejects_url_or_text(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        raise AssertionError("a non-Giphy-id must never reach Clubhouse")

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/gif-reaction",
        json={"giphy_id": "https://evil.example/track.gif"},
    )
    assert res.status_code == 422


def test_mute_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        # `/mute_speaker`, not `/update_is_muted`: the latter is gone upstream and
        # answers 404, so the mute button silently did nothing.
        assert (path, token, user_id, device_id) == ("/mute_speaker", "T", 4242, "D")
        # `user_id` is required: without it upstream answers 400 "User id is
        # required." and the mute button silently did nothing.
        assert payload == {
            "channel": "my-channel",
            "is_muted": True,
            "user_id": 4242,
        }
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/mute", json={"is_muted": True}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_hand_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/audience_reply", "T", 4242, "D")
        assert payload == {
            "channel": "my-channel",
            "raise_hands": True,
            "unraise_hands": False,
        }
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/hand", json={"raise_hands": True}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_accept_speaker(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == (
            "/become_speaker",
            "T",
            4242,
            "D",
        )
        # accept_speaker_invite was removed upstream; become_speaker takes the
        # channel alone — you accept the stage, not a particular moderator's
        # invitation, so no user id is carried at all.
        assert payload == {"channel": "my-channel"}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/my-channel/accept_speaker", json={"user_id": 12345}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_create_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/create_channel", "T", 4242, "D")
        # The 26.08.30 shape, verified live: ``source`` is an int code, there is
        # no ``topic`` field, and chat must be switched on at creation or the
        # host cannot post in their own room.
        assert payload == {
            "is_private": False,
            "privacy_level": "public",
            "source": 5,
            "is_chat_enabled": True,
            "chat_permission": 1,
            "handraise_queue_setting": 2,
        }
        return {
            "success": True,
            "channel_id": 111,
            "channel": "new-channel",
            "token": "AGORA-TOKEN",
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels", json={"audience": "public"})
    assert res.status_code == 200
    assert res.json()["channel"] == "new-channel"
    assert res.json()["user_id"] == 4242


def test_create_channel_titles_the_room_afterwards(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    calls = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        calls.append((path, payload))
        if path == "/create_channel":
            return {"success": True, "channel": "new-channel", "token": "T"}
        # A title refused in the room's first moment must not fail the create.
        raise HTTPException(status_code=400, detail="Clubhouse: Invalid operation")

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels", json={"topic": " Hello ", "audience": "friend"}
    )
    assert res.status_code == 200
    assert calls[0][1]["is_private"] is True
    assert calls[0][1]["privacy_level"] == "friend"
    assert calls[1] == (
        "/set_channel_title",
        {"channel": "new-channel", "title": "Hello"},
    )


def test_create_channel_rejects_retired_privacy(client, tmp_path) -> None:
    _connect(tmp_path)
    # Upstream refuses these with '"x" is not a valid choice'; refuse them here.
    for audience in ("private", "social", "house"):
        res = client.post("/api/clubhouse/channels", json={"audience": audience})
        assert res.status_code == 422


def test_follow_user(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/follow", "T", 4242, "D")
        # An int code: the string "feed" was refused with "A valid integer is
        # required.", so following someone silently never worked.
        assert payload == {"user_id": 99, "source": 4}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/users/99/follow")
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_unfollow_user(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/unfollow", "T", 4242, "D")
        assert payload == {"user_id": 99, "source": 4}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/users/99/unfollow")
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_invite_user(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == (
            "/invite_to_existing_channel",
            "T",
            4242,
            "D",
        )
        assert payload == {"channel": "my-chan", "user_id": 77}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/my-chan/invite", json={"user_id": 77})
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_search_users(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/search_users", "T", 4242, "D")
        assert payload == {
            "query": "alice",
            "followers_only": False,
            "following_only": False,
            "cofollows_only": False,
        }
        return {"users": [{"user_id": 100, "name": "Alice"}]}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.get("/api/clubhouse/users/search?query=alice")
    assert res.status_code == 200
    assert res.json()["users"][0]["name"] == "Alice"


def test_uninvite_speaker(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == (
            "/uninvite_speaker",
            "T",
            4242,
            "D",
        )
        assert payload == {"channel": "test-room", "user_id": 999}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/test-room/uninvite_speaker", json={"user_id": 999}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_make_moderator(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/make_moderator", "T", 4242, "D")
        assert payload == {"channel": "test-room", "user_id": 999}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/channels/test-room/make_moderator", json={"user_id": 999}
    )
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_block_from_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == (
            "/block_from_channel",
            "T",
            4242,
            "D",
        )
        assert payload == {"channel": "test-room", "user_id": 999}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/test-room/block", json={"user_id": 999})
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_end_channel(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, token, user_id, device_id) == ("/end_channel", "T", 4242, "D")
        assert payload == {"channel": "test-room"}
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/test-room/end")
    assert res.status_code == 200
    assert res.json() == {"success": True}


def test_chat_backlog_reads_oldest_first(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_get(path, token, user_id, device_id=None, params=None):
        assert path == "/get_channel_messages"
        assert params == {"channel": "room"}
        # Upstream's default page: the latest messages, newest first.
        return {
            "messages": [{"message": "newest"}, {"message": "older"}],
            "next_cursor": "c",
        }

    monkeypatch.setattr(routes, "_ch_authed_get", fake_get)
    body = client.get("/api/clubhouse/channels/room/chat").json()
    assert [m["message"] for m in body["comments"]] == ["older", "newest"]
    assert body["next_cursor"] == "c"


def test_room_read_outside_the_room_is_a_409() -> None:
    # What ``get_channel`` answers for a room we are not in; relayed as a 400 it
    # read like a malformed payload for months.
    res = httpx.Response(
        400,
        json={
            "should_leave": True,
            "error_message": "Invalid request.",
            "success": False,
        },
    )
    with pytest.raises(HTTPException) as err:
        routes._raise_for_upstream(res, "/get_channel")
    assert err.value.status_code == 409
    assert "not in this room" in err.value.detail


def test_cloudflare_unavailable_becomes_clean_503() -> None:
    # Clubhouse's edge refusing the request (recurring on the authed path) must
    # not read as our bug, and token-connect must not reject a token /me never
    # actually checked.
    html = (
        "<!DOCTYPE html><html><head><title>Application unavailable</title></head>"
        "<body><h1>Application temporarily unavailable</h1></body></html>"
    )
    res = httpx.Response(503, text=html)
    with pytest.raises(HTTPException) as err:
        routes._raise_for_upstream(res, "/me")
    assert err.value.status_code == 503
    assert "temporarily unavailable" in err.value.detail.lower()


def test_upstream_error_keeps_status_and_message() -> None:
    res = httpx.Response(
        400, json={"success": False, "error_message": "cannot send message"}
    )
    with pytest.raises(HTTPException) as err:
        routes._raise_for_upstream(res, "/send_channel_message")
    assert (err.value.status_code, err.value.detail) == (
        400,
        "Clubhouse: cannot send message",
    )


def test_the_version_gate_is_named_not_relayed() -> None:
    """Clubhouse gates features on the client version *per feature*, so an account
    works, rooms open, and only some buttons stop — mute, hand-raise, join-stage.

    Its own wording hides that. `/mute_speaker` answers "**they** need to update
    **their** app", which on a self-mute means us and reads like a problem with the
    person being muted; relayed verbatim it sends whoever debugs it to the UI or to
    the other user, and never to the two constants that are actually wrong.
    """
    res = httpx.Response(
        400,
        text="Sorry, they need to update their app before this feature will work on them!",
    )
    with pytest.raises(HTTPException) as err:
        routes._raise_for_upstream(res, "/mute_speaker")
    assert err.value.status_code == 400
    assert "out-of-date client" in err.value.detail
    assert "CH-AppVersion" in err.value.detail
    # Clubhouse's own words are kept too — the gate's phrasing is how you recognise
    # it in a bug report a year from now.
    assert "update their app" in err.value.detail


def test_the_gate_is_recognised_in_its_other_phrasing() -> None:
    res = httpx.Response(
        400,
        json={
            "success": False,
            "error_message": (
                "We're rolling out new room changes! Please upgrade your app on the "
                "App Store"
            ),
        },
    )
    with pytest.raises(HTTPException) as err:
        routes._raise_for_upstream(res, "/audience_reply")
    assert "out-of-date client" in err.value.detail


def test_an_ordinary_refusal_is_not_mistaken_for_the_version_gate() -> None:
    """The gate check runs on every error, so it must not fire on the many
    refusals that merely mention a room, an app or an update."""
    for message in [
        "cannot send message",
        "A moderator moved you to the audience.",
        "Less is more! Please wait a bit and try again.",
    ]:
        res = httpx.Response(400, json={"success": False, "error_message": message})
        with pytest.raises(HTTPException) as err:
            routes._raise_for_upstream(res, "/x")
        assert err.value.detail == f"Clubhouse: {message}"


def test_handraise_queue_for_a_listener_is_403(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_get(path, token, user_id, device_id=None, params=None):
        raise HTTPException(status_code=400, detail="Clubhouse: Invalid request.")

    monkeypatch.setattr(routes, "_ch_authed_get", fake_get)
    res = client.get("/api/clubhouse/channels/room/handraise_queue")
    assert res.status_code == 403
    assert "moderator" in res.json()["detail"]


def test_chat_permission_maps_to_wire_ints(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)
    sent = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        sent.append((path, payload))
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    for name in ("everyone", "host_followers", "trusted_followers"):
        res = client.post(
            "/api/clubhouse/channels/room/chat_permission",
            json={"chat_permission": name},
        )
        assert res.status_code == 200
    # The values a room serves in its own ``chat_permission_options``.
    assert [p["chat_permission"] for _, p in sent] == [1, 2, 3]
    assert {path for path, _ in sent} == {"/set_chat_permission"}


def test_reaction_and_audience(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        if path == "/emoji_reaction":
            assert payload == {"channel": "room", "emoji": "🔥"}
            return {"success": True, "display_time_s": 4}
        assert (path, payload) == ("/get_channel_audience", {"channel": "room"})
        return {"users": [{"user_id": 7, "name": "Ann", "skintone": 3}]}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/channels/room/reaction", json={"emoji": "🔥"})
    assert res.json()["success"] is True
    users = client.get("/api/clubhouse/channels/room/audience").json()["users"]
    assert users == [
        {
            "user_id": 7,
            "name": "Ann",
            "username": None,
            "photo_url": None,
            "is_speaker": None,
            "is_moderator": False,
        }
    ]


def test_profile_by_username_strips_at(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert (path, payload) == ("/get_profile", {"username": "horrible"})
        return {"user_profile": FAKE_PROFILE}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.get("/api/clubhouse/users/by-username/@horrible")
    assert res.json()["user_id"] == 4242


def test_helper_log_never_carries_the_token(tmp_path, monkeypatch, caplog) -> None:
    stdout = json.dumps(
        {
            "success": True,
            "auth_token": "SECRET-TOKEN",
            "refresh_token": "SECRET-REFRESH",
            "user_profile": FAKE_PROFILE,
        }
    ).encode()
    monkeypatch.setattr(routes, "_get_helper_path", lambda: tmp_path / "helper")
    monkeypatch.setattr(
        routes.subprocess,
        "run",
        lambda cmd, **_: subprocess.CompletedProcess(cmd, 0, stdout, b""),
    )
    with caplog.at_level(logging.INFO, logger=routes.logger.name):
        data = asyncio.run(routes._run_helper("complete", "+15551234567", "1234"))
    assert data["auth_token"] == "SECRET-TOKEN"
    assert "SECRET" not in caplog.text


def _fake_helper(
    monkeypatch, tmp_path, returncode: int, stdout: dict
) -> list[list[str]]:
    cmds: list[list[str]] = []
    monkeypatch.setattr(routes, "_get_helper_path", lambda: tmp_path / "helper")

    def fake_run(cmd, **_):
        cmds.append(cmd)
        return subprocess.CompletedProcess(
            cmd, returncode, json.dumps(stdout).encode(), b""
        )

    monkeypatch.setattr(routes.subprocess, "run", fake_run)
    return cmds


def _helper_rejection(status: int, reply: dict) -> dict:
    """What ch-auth-helper prints on a non-2xx: exit 1, the reply wrapped."""
    return {
        "success": False,
        "error": f"Clubhouse returned status {status}: {json.dumps(reply)}",
    }


def test_start_auth_attestation_gate_survives_the_real_helper_exit(
    client, tmp_path, monkeypatch
) -> None:
    # _run_helper used to raise a generic "Authentication failed" on the exit
    # code, so start_auth's steer to token-connect never ran against the real
    # helper -- only against a mocked _run_helper that returned the reply.
    reply = {
        "success": False,
        "is_blocked": False,
        "error_message": "login did not pass token validation!",
    }
    _fake_helper(monkeypatch, tmp_path, 1, _helper_rejection(400, reply))
    res = client.post(
        "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "Auth token" in detail
    assert "Authentication failed" not in detail


def test_complete_auth_relays_clubhouse_message_from_helper_failure(
    client, tmp_path, monkeypatch
) -> None:
    reply = {"success": False, "error_message": "Too many attempts"}
    _fake_helper(monkeypatch, tmp_path, 1, _helper_rejection(429, reply))
    res = client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "1234"},
    )
    assert res.status_code == 400
    assert "Too many attempts" in res.json()["detail"]


def test_helper_failure_without_a_clubhouse_reply_still_raises(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    _fake_helper(
        monkeypatch,
        tmp_path,
        1,
        {"success": False, "error": "Clubhouse returned status 503: <html>down</html>"},
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(routes._run_helper("start", "+15551234567"))
    assert "Authentication failed" in exc.value.detail


def test_connected_session_device_id_wins_everywhere(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    (tmp_path / "clubhouse-device-id").write_text("INSTALL")
    _connect(tmp_path)  # a session issued to device "D"
    # Unauthenticated calls and the auth helper too, not just authed routes.
    assert routes._headers()["CH-DeviceId"] == "D"
    cmds = _fake_helper(monkeypatch, tmp_path, 0, {"success": True})
    asyncio.run(routes._run_helper("start", "+15551234567"))
    assert cmds[0][-1] == "D"


def test_install_device_id_when_disconnected_is_stable(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    first = routes._headers()["CH-DeviceId"]
    assert routes._headers()["CH-DeviceId"] == first
    assert (tmp_path / "clubhouse-device-id").read_text().strip() == first


def test_connect_with_token_adopts_its_device_id(client, tmp_path, monkeypatch) -> None:
    (tmp_path / "clubhouse-device-id").write_text("INSTALL")

    async def fake_authed_post(path, payload, token, user_id, device_id=None):
        return {"user_profile": FAKE_PROFILE}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_authed_post)
    res = client.post(
        "/api/clubhouse/auth/token",
        json={"auth_token": "TKN", "user_id": 4242, "device_id": "DEV-1"},
    )
    assert res.status_code == 200
    stored = json.loads((tmp_path / "clubhouse-auth.json").read_text())
    assert stored["device_id"] == "DEV-1"
    # It outlives the session: signing in again from here presents that device.
    client.delete("/api/clubhouse/auth")
    assert routes._headers()["CH-DeviceId"] == "DEV-1"


def test_every_sign_in_records_the_device_it_used(
    client, tmp_path, monkeypatch
) -> None:
    (tmp_path / "clubhouse-device-id").write_text("INSTALL")
    seen: list[str | None] = []

    async def fake_authed_post(path, payload, token, user_id, device_id=None):
        seen.append(device_id)
        return {"user_profile": FAKE_PROFILE}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_authed_post)
    client.post(
        "/api/clubhouse/auth/token", json={"auth_token": "TKN", "user_id": 4242}
    )
    assert seen == ["INSTALL"]
    stored = json.loads((tmp_path / "clubhouse-auth.json").read_text())
    assert stored["device_id"] == "INSTALL"

    client.delete("/api/clubhouse/auth")
    _mock_ch(
        monkeypatch,
        {
            "/complete_phone_number_auth": {
                "auth_token": "SECRET-TOKEN",
                "user_profile": FAKE_PROFILE,
            }
        },
    )
    res = client.post(
        "/api/clubhouse/auth/complete",
        json={"phone_number": "+15551234567", "verification_code": "1234"},
    )
    assert res.status_code == 200
    stored = json.loads((tmp_path / "clubhouse-auth.json").read_text())
    assert stored["device_id"] == "INSTALL"


def test_update_bio(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert path == "/update_bio"
        assert payload["bio"] == "New bio here"
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post("/api/clubhouse/me/bio", json={"bio": "New bio here"})
    assert res.status_code == 200
    assert res.json() == {"success": True}


JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
FULL_JPEG = b"\xff\xd8\xff\xe1" + b"\x01" * 128


def test_update_photo_forwards_both_parts_and_saves_url(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    seen = {}

    async def fake_upload(path, parts, token, user_id, device_id=None):
        seen.update(path=path, parts=parts)
        assert (token, user_id, device_id) == ("T", 4242, "D")
        return {"success": True}

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert path == "/get_profile"
        assert payload == {"user_id": 4242}
        return {"user_profile": {"photo_url": "https://cdn.example/new.jpg"}}

    monkeypatch.setattr(routes, "_ch_authed_upload", fake_upload)
    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    res = client.post(
        "/api/clubhouse/me/photo",
        files={
            "file": ("avatar.jpg", JPEG, "image/jpeg"),
            "full_file": ("full.jpg", FULL_JPEG, "image/jpeg"),
        },
    )
    assert res.status_code == 200
    assert res.json() == {
        "success": True,
        "photo_url": "https://cdn.example/new.jpg",
        "photo_key": None,
    }
    # The 26.12.03 client's two parts: the crop as `file`, the original as `full_file`.
    assert seen == {
        "path": "/update_photo",
        "parts": {
            "file": ("avatar.jpg", JPEG, "image/jpeg"),
            "full_file": ("full.jpg", FULL_JPEG, "image/jpeg"),
        },
    }
    stored = json.loads((tmp_path / "clubhouse-auth.json").read_text())
    assert stored["photo_url"] == "https://cdn.example/new.jpg"
    assert stored["auth_token"] == "T"
    assert client.get("/api/clubhouse/status").json()["photo_url"] == (
        "https://cdn.example/new.jpg"
    )


def test_update_photo_without_full_file_sends_avatar_as_both(
    client, tmp_path, monkeypatch
) -> None:
    """`file` alone is refused upstream, so a lone avatar still goes out as two parts."""
    _connect(tmp_path)
    seen = {}

    async def fake_upload(path, parts, token, user_id, device_id=None):
        seen.update(parts)
        return {"success": True, "photo_url": "https://cdn.example/a.jpg", "photo_key": "4242#1"}

    monkeypatch.setattr(routes, "_ch_authed_upload", fake_upload)
    res = client.post(
        "/api/clubhouse/me/photo", files={"file": ("x", JPEG, "image/jpeg")}
    )
    assert res.json() == {
        "success": True,
        "photo_url": "https://cdn.example/a.jpg",
        "photo_key": "4242#1",
    }
    assert seen["file"][1] == JPEG
    assert seen["full_file"][1] == JPEG


def test_update_photo_uses_url_from_upload_reply(client, tmp_path, monkeypatch) -> None:
    _connect(tmp_path)

    async def fake_upload(*args, **kwargs):
        return {"success": True, "photo_url": "https://cdn.example/direct.jpg"}

    async def fail_post(*args, **kwargs):
        raise AssertionError("profile should not be re-read")

    monkeypatch.setattr(routes, "_ch_authed_upload", fake_upload)
    monkeypatch.setattr(routes, "_ch_authed_post", fail_post)
    res = client.post(
        "/api/clubhouse/me/photo", files={"file": ("x", JPEG, "image/jpeg")}
    )
    assert res.json()["photo_url"] == "https://cdn.example/direct.jpg"


@pytest.mark.parametrize("bad_part", ["file", "full_file"])
def test_update_photo_rejects_non_image(client, tmp_path, monkeypatch, bad_part) -> None:
    _connect(tmp_path)

    async def fake_upload(*args, **kwargs):
        raise AssertionError("must not reach Clubhouse")

    monkeypatch.setattr(routes, "_ch_authed_upload", fake_upload)
    files = {
        "file": ("a.jpg", JPEG, "image/jpeg"),
        "full_file": ("f.jpg", FULL_JPEG, "image/jpeg"),
    }
    files[bad_part] = ("x.jpg", b"GIF89a....", "image/jpeg")
    res = client.post("/api/clubhouse/me/photo", files=files)
    assert res.status_code == 415


def test_photo_history_refusal_is_not_blamed_on_version_headers(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    upstream = httpx.Response(
        400,
        json={
            "success": False,
            "error_message": "Clubhouse now has photo histories with full size "
            "uploads. Please update your app to change your profile pic.",
        },
    )

    async def fake_upload(path, *args, **kwargs):
        routes._raise_for_upstream(upstream, path)

    monkeypatch.setattr(routes, "_ch_authed_upload", fake_upload)
    res = client.post(
        "/api/clubhouse/me/photo", files={"file": ("x.jpg", JPEG, "image/jpeg")}
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "refused the photo upload" in detail
    assert "_headers" not in detail


def test_update_photo_requires_connection(client) -> None:
    res = client.post(
        "/api/clubhouse/me/photo", files={"file": ("x.jpg", JPEG, "image/jpeg")}
    )
    assert res.status_code == 409


def test_authed_upload_sends_multipart_with_room_headers(monkeypatch) -> None:
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["headers"] = request.headers
        captured["body"] = request.content
        return httpx.Response(200, json={"success": True})

    real_client = httpx.AsyncClient

    def fake_client(**kwargs):
        return real_client(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(routes, "instrumented_client", fake_client)
    res = asyncio.run(
        routes._ch_authed_upload(
            "/update_photo",
            {
                "file": ("avatar.jpg", JPEG, "image/jpeg"),
                "full_file": ("full.jpg", FULL_JPEG, "image/jpeg"),
            },
            "T",
            4242,
            "D",
        )
    )
    assert res == {"success": True}
    assert captured["url"].endswith("/update_photo")
    assert captured["headers"]["content-type"].startswith("multipart/form-data")
    assert captured["headers"]["authorization"] == "Token T"
    assert captured["headers"]["ch-userid"] == "4242"
    assert captured["headers"]["ch-deviceid"] == "D"
    assert b'name="file"; filename="avatar.jpg"' in captured["body"]
    assert b'name="full_file"; filename="full.jpg"' in captured["body"]


def test_auth_flow_headers_use_clubdeck_exemption() -> None:
    headers = routes._auth_flow_headers("DEV-X")
    assert headers["User-Agent"] == "clubhouse/android/clubdeck/2578"
    assert headers["CH-AppVersion"] == "24.01.02"
    assert headers["CH-AppBuild"] == "3375"
    assert headers["CH-UserID"] == "(null)"
    assert headers["CH-DeviceId"] == "DEV-X"


def test_get_helper_path_returns_none_when_dotnet_missing(monkeypatch) -> None:
    def missing_dotnet(*_args, **_kwargs):
        raise FileNotFoundError(2, "No such file or directory", "dotnet")

    monkeypatch.setattr(routes.subprocess, "run", missing_dotnet)
    assert routes._get_helper_path() is None


def test_run_helper_httpx_fallback_uses_clubdeck_headers_and_redacts_token(
    client, tmp_path, monkeypatch, caplog
) -> None:
    (tmp_path / "clubhouse-device-id").write_text("INSTALL-DEV")
    monkeypatch.setattr(routes, "_get_helper_path", lambda: None)
    seen: list[tuple[str, dict, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode())
        seen.append((request.url.path, dict(request.headers), body))
        if request.url.path.endswith("/start_phone_number_auth"):
            return httpx.Response(
                200,
                json={"success": True, "send_rc_token": True, "num_digits": 6},
            )
        return httpx.Response(
            200,
            json={
                "success": True,
                "is_verified": True,
                "auth_token": "SECRET-FALLBACK-TOKEN",
                "refresh_token": "SECRET-FALLBACK-REFRESH",
                "user_profile": FAKE_PROFILE,
            },
        )

    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        routes.httpx,
        "AsyncClient",
        lambda **kw: real_async_client(transport=httpx.MockTransport(handler), **kw),
    )

    with caplog.at_level(logging.INFO, logger=routes.logger.name):
        start_res = client.post(
            "/api/clubhouse/auth/start", json={"phone_number": "+15551234567"}
        )
        assert start_res.status_code == 200
        assert start_res.json() == {"success": True}

        comp_res = client.post(
            "/api/clubhouse/auth/complete",
            json={"phone_number": "+15551234567", "verification_code": "123456"},
        )
        assert comp_res.status_code == 200
        assert comp_res.json()["connected"] is True

    assert len(seen) == 2
    for _path, hdrs, _body in seen:
        assert hdrs["user-agent"] == "clubhouse/android/clubdeck/2578"
        assert hdrs["ch-appversion"] == "24.01.02"
        assert hdrs["ch-appbuild"] == "3375"
        assert hdrs["ch-userid"] == "(null)"
        assert hdrs["ch-deviceid"] == "INSTALL-DEV"
    assert "SECRET-FALLBACK" not in caplog.text


def test_join_channel_returns_normalized_roster_and_accept_speaker_returns_tokens(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        if path == "/join_channel":
            return {
                "success": True,
                "channel": "room-stage",
                "topic": "Late Night Stage",
                "token": "agora-listener-tkn",
                "pubnub_token": "pn-listener-tkn",
                "pubnub_enable": True,
                "social_club": {"name": "Tech House"},
                "users": [
                    {
                        "user_id": 1,
                        "name": "Host",
                        "username": "host",
                        "photo_url": None,
                        "is_speaker": True,
                        "is_moderator": True,
                    },
                    {
                        "user_id": 4242,
                        "name": "Horrible",
                        "username": "horrible",
                        "photo_url": None,
                        "is_speaker": False,
                        "is_moderator": False,
                    },
                ],
            }
        assert (path, payload) == ("/become_speaker", {"channel": "room-stage"})
        return {
            "success": True,
            "token": "agora-speaker-tkn",
            "pubnub_token": "pn-speaker-tkn",
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    join_res = client.post("/api/clubhouse/channels/room-stage/join")
    assert join_res.status_code == 200
    body = join_res.json()
    assert body["topic"] == "Late Night Stage"
    assert body["club"] == {
        "social_club_id": None,
        "name": "Tech House",
        "photo_url": None,
    }
    assert body["num_speakers"] == 1
    assert body["num_all"] == 2
    assert len(body["users"]) == 2
    assert body["users"][1]["user_id"] == 4242
    assert body["users"][1]["is_speaker"] is False

    accept_res = client.post("/api/clubhouse/channels/room-stage/accept_speaker")
    assert accept_res.status_code == 200
    assert accept_res.json()["token"] == "agora-speaker-tkn"
    assert accept_res.json()["pubnub_token"] == "pn-speaker-tkn"


def test_accept_speaker_channel_routed_to_queue_returns_queued_success(
    client, tmp_path, monkeypatch
) -> None:
    """In Open Stage rooms with auto-mod (`must_request_stage: true`), Clubhouse
    answers `/become_speaker` with HTTP 400 + `error_code: channel_routed_to_queue`
    when routing the request to the host. That must return a clean `queued: True`
    200 response rather than raising an error."""
    _connect(tmp_path)

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            return False

        async def post(self, url, json=None, headers=None):
            assert url.endswith("/become_speaker")
            assert json == {"channel": "open-stage-room"}
            assert headers["CH-AppVersion"] == "26.12.03"
            assert headers["CH-AppBuild"] == "1039546"
            return httpx.Response(
                400,
                json={
                    "success": False,
                    "error_message": "Your request was sent to the host",
                    "error_code": "channel_routed_to_queue",
                },
            )

    monkeypatch.setattr(routes, "instrumented_client", lambda **_kw: FakeClient())
    res = client.post("/api/clubhouse/channels/open-stage-room/accept_speaker")
    assert res.status_code == 200
    assert res.json() == {
        "success": True,
        "queued": True,
        "message": "Your request was sent to the host",
    }


def test_channels_paginates_with_next_cursor_and_topics(
    client, tmp_path, monkeypatch
) -> None:
    """`/get_feed_v3` expects `next_cursor` (not `cursor`) in the request body;
    sending `cursor` repeated page 1 six times and capped the feed at 12 rooms."""
    _connect(tmp_path)
    payloads: list[dict] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert path == "/get_feed_v3"
        payloads.append(dict(payload))
        if not payload.get("next_cursor"):
            return {
                "items": [{"channel": {"channel": "r1", "topic": "Page 1 Room"}}],
                "available_topics": [
                    {"key": "science_technology", "display_name": "tech"}
                ],
                "next_cursor": "cur-2",
            }
        assert payload["next_cursor"] == "cur-2"
        return {
            "items": [{"channel": {"channel": "r2", "topic": "Page 2 Room"}}],
            "next_cursor": "cur-3",
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    body = client.get(
        "/api/clubhouse/channels?pages=2&topic_key=science_technology"
    ).json()
    assert [c["channel"] for c in body["channels"]] == ["r1", "r2"]
    assert body["next_cursor"] == "cur-3"
    assert body["available_topics"] == [
        {"key": "science_technology", "display_name": "tech"}
    ]
    assert payloads == [
        {"topic_key": "science_technology"},
        {"next_cursor": "cur-2", "topic_key": "science_technology"},
    ]


def test_search_channels_scans_pages_and_ranks_matches(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        assert path == "/get_feed_v3"
        if not payload.get("next_cursor"):
            return {
                "items": [
                    {"channel": {"channel": "aaa11111", "topic": "Cooking pasta"}}
                ],
                "next_cursor": "p2",
            }
        return {
            "items": [
                {
                    "channel": {
                        "channel": "mJWB9Dro",
                        "topic": "Let's Talk APIs & LLMs",
                        "num_all": 42,
                        "users": [
                            {"user_id": "7", "name": "Ada Lovelace", "username": "ada"}
                        ],
                    }
                }
            ],
            "next_cursor": None,
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    body = client.get(
        "/api/clubhouse/channels/search?query=llm%20ada&max_pages=2"
    ).json()
    assert [c["channel"] for c in body["channels"]] == ["mJWB9Dro"]
    assert body["channels"][0]["users"][0]["user_id"] == 7


def test_search_users_normalizes_string_ids_and_pins_exact_handle(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)

    async def fake_post(path, payload, token, user_id, device_id=None):
        if path == "/get_profile":
            assert payload == {"username": "horriblecoder"}
            return {
                "user_profile": {
                    "user_id": 1470591015,
                    "name": "Horrible Coder",
                    "username": "horriblecoder",
                    "notification_type": 2,
                    "follows_me": True,
                    "num_followers": 99,
                }
            }
        assert path == "/search_users"
        assert payload["query"] == "horriblecoder"
        return {
            "users": [
                {
                    "user_id": "1470591015",
                    "name": "Horrible Coder",
                    "username": "horriblecoder",
                },
                {"user_id": "888", "name": "Other User", "username": "other"},
            ],
            "count": 2,
            "next": None,
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)
    body = client.get("/api/clubhouse/users/search?query=%40horriblecoder").json()
    assert [u["user_id"] for u in body["users"]] == [1470591015, 888]
    assert body["users"][0]["is_following"] is True
    assert body["users"][0]["follows_me"] is True
    assert body["has_next"] is False


def test_social_club_id_is_stringified_and_chat_block_passes_through(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    house_id = 7453960827273782416

    async def fake_post(path, payload, token, user_id, device_id=None):
        if path == "/get_feed_v3":
            return {
                "items": [
                    {
                        "channel": {
                            "channel": "ma4wpKrK",
                            "topic": "House room",
                            "social_club": {
                                "social_club_id": house_id,
                                "name": "Reasonable Doubt",
                                "photo_url": "https://example.com/h.jpg",
                            },
                        }
                    }
                ]
            }
        if path == "/get_channel":
            return {
                "channel": "ma4wpKrK",
                "topic": "House room",
                "social_club": {
                    "social_club_id": house_id,
                    "name": "Reasonable Doubt",
                    "photo_url": "https://example.com/h.jpg",
                },
                "is_chat_enabled": True,
                "is_room_chat_available": True,
                "chat_permission": 3,
                "chat_post_block": {"message": "Join this House to chat"},
                "user_capabilities": {"can_post_to_chat": False},
                "is_club_member": False,
                "is_club_follower": False,
                "is_club_admin": False,
                "is_club_pending_accept": False,
            }
        assert path == "/join_channel"
        return {
            "success": True,
            "channel": "ma4wpKrK",
            "token": "agora-tok",
            "social_club": {
                "social_club_id": house_id,
                "name": "Reasonable Doubt",
                "photo_url": "https://example.com/h.jpg",
            },
            "is_chat_enabled": True,
            "is_room_chat_available": True,
            "chat_permission": 3,
            "chat_post_block": "Join this House to chat",
            "user_capabilities": {"can_post_to_chat": False},
            "is_club_member": False,
        }

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)

    feed = client.get("/api/clubhouse/channels").json()
    assert feed["channels"][0]["club"]["social_club_id"] == str(house_id)
    assert feed["channels"][0]["club"]["photo_url"] == "https://example.com/h.jpg"

    details = client.get("/api/clubhouse/channels/ma4wpKrK").json()
    assert details["club"]["social_club_id"] == str(house_id)
    assert details["is_club_member"] is False
    assert details["chat_post_block"] == {"message": "Join this House to chat"}

    joined = client.post("/api/clubhouse/channels/ma4wpKrK/join").json()
    assert joined["club"]["social_club_id"] == str(house_id)
    assert joined["is_club_member"] is False
    assert joined["chat_post_block"] == "Join this House to chat"


def test_houses_list_detail_join_leave_and_waitlist(
    client, tmp_path, monkeypatch
) -> None:
    _connect(tmp_path)
    house_id = 7453960827273782416
    calls: list[tuple[str, dict]] = []

    async def fake_post(path, payload, token, user_id, device_id=None):
        calls.append((path, payload))
        if path == "/get_user_social_clubs":
            assert payload == {"user_id": 4242}
            return {
                "social_clubs": [
                    {
                        "social_club_id": house_id,
                        "name": "Big Bitcoin And Stuff",
                        "slug": "big-bitcoin-and-stuff",
                        "num_members": 15666,
                        "num_live_channels": 1,
                        "is_membership_open": True,
                        "waitlist_enabled": False,
                        "viewer_is_waitlisted": False,
                    }
                ],
                "next_cursor": "cur-2",
            }
        if path == "/get_social_club":
            return {
                "social_club": {
                    "social_club_id": house_id,
                    "name": "Big Bitcoin And Stuff",
                    "slug": "big-bitcoin-and-stuff",
                    "num_members": 15666,
                    "num_live_channels": 1,
                    "is_membership_open": True,
                    "waitlist_enabled": False,
                    "viewer_is_waitlisted": False,
                },
                "permissions": {
                    "is_club_member": False,
                    "is_club_admin": False,
                    "is_club_leader": False,
                    "can_join_waitlist": False,
                },
                "items": [
                    {
                        "channel": {
                            "channel": "xe6VV1Ld",
                            "topic": "Bitcoin live",
                            "num_speakers": 2,
                            "num_all": 10,
                            "users": [],
                        }
                    }
                ],
            }
        return {"success": True}

    monkeypatch.setattr(routes, "_ch_authed_post", fake_post)

    listed = client.get("/api/clubhouse/houses").json()
    assert listed["houses"][0]["social_club_id"] == str(house_id)
    assert listed["next_cursor"] == "cur-2"

    by_id = client.get(f"/api/clubhouse/houses/{house_id}").json()
    assert by_id["social_club_id"] == str(house_id)
    assert by_id["is_member"] is False
    assert by_id["live_channels"][0]["channel"] == "xe6VV1Ld"
    assert calls[-1] == ("/get_social_club", {"social_club_id": house_id})

    by_slug = client.get("/api/clubhouse/houses/big-bitcoin-and-stuff").json()
    assert by_slug["name"] == "Big Bitcoin And Stuff"
    assert calls[-1] == (
        "/get_social_club",
        {"social_club_slug": "big-bitcoin-and-stuff"},
    )

    join_open = client.post(f"/api/clubhouse/houses/{house_id}/join", json={}).json()
    assert join_open == {"success": True, "waitlisted": False, "message": None}
    assert calls[-1] == ("/join_social_club", {"social_club_id": house_id})

    join_waitlist = client.post(
        f"/api/clubhouse/houses/{house_id}/join",
        json={"waitlist": True, "answer": "Interested in Bitcoin"},
    ).json()
    assert join_waitlist == {"success": True, "waitlisted": True, "message": None}
    assert calls[-1] == (
        "/join_social_club_waitlist",
        {"social_club_id": house_id, "answer": "Interested in Bitcoin"},
    )

    assert client.post(f"/api/clubhouse/houses/{house_id}/leave").json() == {
        "success": True
    }
    assert calls[-1] == ("/leave_social_club", {"social_club_id": house_id})

    assert client.post(f"/api/clubhouse/houses/{house_id}/leave_waitlist").json() == {
        "success": True
    }
    assert calls[-1] == ("/leave_social_club_waitlist", {"social_club_id": house_id})

    bad = client.post("/api/clubhouse/houses/not-a-number/join", json={})
    assert bad.status_code == 400
