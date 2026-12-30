"""Server-hosted HorribleAssault: the referee, and why it is the trust boundary.

A match used to be simulated only inside a player's own node, which meant that
when you hosted one, your machine decided how many kills you had. Moving the row
to a central database would not have fixed that — it would have filed a
self-reported number somewhere more official-looking. **Storage is not the trust
boundary; simulation is.**

So these tests are about the boundary: that the server runs the same simulation
the clients do, that it will only adjudicate maps everybody has, that it validates
input through the one shared validator, and that what it writes down is its own
account of the match rather than anything a client said.

Async tests run through one `asyncio.run(go())` each, like the rest of the suite:
a single event loop per test, because the match server's tick task lives on it.
"""

from __future__ import annotations

import asyncio
import json
import math

import pytest

from backend.games_server import hassault_rooms, store
from backend.games_server.hassault_rooms import HassaultReferee, SeatConn
from backend.modules.hassault import weapons
from backend.modules.hassault.match import Command


class FakeSocket:
    """Collects what the referee sends, so a test can read the wire."""

    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send_text(self, raw: str) -> None:
        self.sent.append(json.loads(raw))


def seat(name: str = "alice", account: str | None = None) -> SeatConn:
    return SeatConn(FakeSocket(), account or f"acct-{name}", name)


@pytest.fixture
def referee(tmp_path, monkeypatch) -> HassaultReferee:
    """A referee with its own data dir, so the server's store is not the real one."""
    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    return HassaultReferee()


@pytest.fixture
def recorded(monkeypatch) -> list[dict]:
    """Capture what the referee hands `store.record_result`."""
    calls: list[dict] = []

    def fake_record(game_id, table_id, seats, returns, winner, **kw):
        calls.append(
            {
                "game_id": game_id,
                "table_id": table_id,
                "seats": seats,
                "returns": returns,
                "winner": winner,
                "rated": kw.get("rated"),
                "ruleset": kw.get("ruleset"),
            }
        )
        return []

    monkeypatch.setattr(store, "record_result", fake_record)
    return calls


# ---------------------------------------------------------------------------
# Maps
# ---------------------------------------------------------------------------


def test_only_bundled_maps_can_be_adjudicated(referee: HassaultReferee):
    """A map that exists on one player's disk cannot be judged by anybody else —
    and this server has no AssaultCube install to read one from anyway. The
    refusal is explicit so the reason is legible."""
    assert referee.playable("hd_pit")
    assert not referee.playable("ac_desert")
    # Pinned exactly, not as a subset: the point of the assertion is that the
    # adjudicable set is *closed*, so a map appearing here without being added
    # deliberately is exactly what it should catch.
    assert set(referee.maps()) == {
        "hd_aim",
        "hd_assault",
        "hd_atrium",
        "hd_bank",
        "hd_crossing",
        "hd_dust2",
        "hd_facility",
        "hd_inferno",
        "hd_jump",
        "hd_junkflea",
        "hd_mirage",
        "hd_nuke",
        "hd_office",
        "hd_pit",
    }


def test_joining_an_unbundled_map_is_refused(referee: HassaultReferee):
    async def go():
        with pytest.raises(ValueError):
            await referee.join(seat(), "ac_desert")

    asyncio.run(go())


# ---------------------------------------------------------------------------
# The match is really simulated here
# ---------------------------------------------------------------------------


def test_a_join_opens_a_room_and_seats_the_player(referee: HassaultReferee):
    async def go():
        conn = seat("alice")
        welcome = await referee.join(conn, "hd_pit")
        assert welcome["map"] == "hd_pit"
        assert welcome["rated"] is True
        assert welcome["playerId"]
        # And the player is in the server's own room, not a description of one.
        entry = referee.server.player_for(conn)
        assert entry is not None
        room, player = entry
        assert player.name == "alice"
        assert room.map_name == "hd_pit"

    asyncio.run(go())


def test_a_loadout_on_the_join_arms_the_first_spawn(referee: HassaultReferee):
    # A guest has no stored loadout, and one sent after the welcome waits a
    # life: picking the sniper and joining used to spawn you with the rifle.
    from backend.modules.hassault import weapons

    sniper = weapons.WEAPONS.index(weapons.WEAPON_BY_ID["sniper"])

    async def go():
        conn = seat("alice")
        conn.is_guest = True
        await referee.join(conn, "hd_pit", loadout={"primary": "sniper"})
        _room, player = referee.server.player_for(conn)
        assert sniper in player.held
        assert player.weapon == sniper

    asyncio.run(go())


def test_two_players_share_a_room_on_the_same_map(referee: HassaultReferee):
    async def go():
        a, b = seat("alice"), seat("bob")
        first = await referee.join(a, "hd_pit")
        second = await referee.join(b, "hd_pit")
        assert first["room"] == second["room"], "the second player opened their own"

    asyncio.run(go())


def test_a_new_join_opens_its_own_room(referee: HassaultReferee):
    """The desktop's "open an online room": a room to share, not a seat in
    whatever is already running on that map."""

    async def go():
        a, b, c = seat("alice"), seat("bob"), seat("carol")
        first = await referee.join(a, "hd_pit")
        second = await referee.join(b, "hd_pit", new=True)
        assert first["room"] != second["room"]
        # And it is a real room others can follow by id.
        third = await referee.join(c, "hd_pit", second["room"])
        assert third["room"] == second["room"]

    asyncio.run(go())


def test_a_new_room_still_counts_against_the_cap(referee: HassaultReferee, monkeypatch):
    monkeypatch.setenv("HASSAULT_MAX_ROOMS", "1")

    async def go():
        await referee.join(seat("alice"), "hd_pit")
        with pytest.raises(ValueError, match="full"):
            await referee.join(seat("bob"), "hd_pit", new=True)

    asyncio.run(go())


def test_the_display_name_never_decides_the_account(referee: HassaultReferee):
    """The match knows a nameplate; the ladder needs an account. Keeping the
    mapping on the connection is what stops a player naming themselves into
    somebody else's row."""

    async def go():
        conn = SeatConn(FakeSocket(), "acct-real", "someone-else")
        await referee.join(conn, "hd_pit")
        assert conn.account_id == "acct-real"

    asyncio.run(go())


def test_input_goes_through_the_shared_validator(referee: HassaultReferee):
    """The same `parse_command` a browser's input goes through on a node. A
    second, laxer one on the path that happens to be rated is exactly where a gap
    appears — in the one place nobody looks."""

    async def go():
        conn = seat()
        await referee.join(conn, "hd_pit")
        _, player = referee.server.player_for(conn)

        referee.apply_input(
            conn,
            {
                "commands": [
                    # An analogue axis of 50 is the obvious way to ask to move
                    # fifty times as fast; the validator clamps it to 1.
                    {"seq": 1, "forward": 50, "dt": 0.016},
                    # No sequence number: dropped entirely.
                    {"forward": 1, "dt": 0.016},
                ]
            },
        )
        queued = list(player.queue)
        assert len(queued) == 1, "an unnumbered command was accepted"
        assert queued[0].forward == 1.0

    asyncio.run(go())


def test_a_shot_is_resolved_by_the_server(referee: HassaultReferee):
    """The point of the whole module: damage happens *here*, from geometry this
    process owns, not from a number a client reported."""

    async def go():
        a, b = seat("alice"), seat("bob")
        await referee.join(a, "hd_pit")
        await referee.join(b, "hd_pit")
        room, shooter = referee.server.player_for(a)
        _, victim = referee.server.player_for(b)

        victim.protected_until = 0.0
        # A victim and a shooter twelve (or eight) cubes apart on one floor with a
        # clear line between them. Searched over every spawn rather than taken
        # from the victim's own: spawns are random (room ids are), and some sit
        # on a ledge with no clear line in any of the directions tried, which
        # left the shooter behind a wall about a third of the time.
        world = room.world

        def clear_pair():
            for spawn in room.spawns:
                vx, vy = spawn.x + 0.5, spawn.y + 0.5
                floor = world.floor_at(int(vx), int(vy))
                eye = floor + 4.5
                for dx, dy in (
                    (-12, 0),
                    (12, 0),
                    (0, -12),
                    (0, 12),
                    (-8, 0),
                    (8, 0),
                    (0, -8),
                    (0, 8),
                ):
                    sx, sy = vx + dx, vy + dy
                    if world.floor_at(int(sx), int(sy)) != floor:
                        continue
                    reach = math.hypot(dx, dy)
                    clear = weapons.raycast_world(
                        world, (sx, sy, eye), (-dx / reach, -dy / reach, 0.0), reach
                    )
                    if clear >= reach - 1.5:
                        return (vx, vy, float(floor)), (sx, sy)
            raise AssertionError("no spawn on hd_pit has a clear line to shoot along")

        (vx, vy, vz), (sx, sy) = clear_pair()
        victim.state.x, victim.state.y, victim.state.z = vx, vy, vz
        victim.state.on_ground = True
        shooter.state.x, shooter.state.y = sx, sy
        shooter.state.z = victim.state.z
        shooter.state.on_ground = True
        shooter.weapon = weapons.WEAPONS.index(weapons.WEAPON_BY_ID["assault"])
        shooter.ammo[shooter.weapon] = 30
        shooter.budget = 1.0
        yaw = math.atan2(
            victim.state.y - shooter.state.y, victim.state.x - shooter.state.x
        )
        room.enqueue(
            shooter,
            Command(
                seq=1,
                forward=0.0,
                strafe=0.0,
                jump=False,
                yaw=yaw,
                pitch=0.0,
                dt=1 / 60,
                fire=True,
            ),
        )
        room.simulate(1 / 60)

        assert victim.health < 100.0
        assert shooter.damage_dealt > 0

    asyncio.run(go())


# ---------------------------------------------------------------------------
# What it writes down
# ---------------------------------------------------------------------------


def test_chat_in_a_rated_room_goes_through_the_shared_rules(referee: HassaultReferee):
    """Ranked chat used to be dropped on the node, since the room is not there.
    It now runs `chat.post` here, the node's own path, against this server's
    rooms. So the text is cleaned, and every seat, the sender included, gets
    the one stamped copy."""

    async def go():
        a, b = seat("alice"), seat("bob")
        await referee.join(a, "hd_pit")
        await referee.join(b, "hd_pit")
        refused = await referee.chat(a, {"text": "  gg ‮👍🏽  ", "team": False})
        assert refused is None
        for conn in (a, b):
            lines = [m for m in conn.websocket.sent if m.get("event") == "chat"]
            assert len(lines) == 1, conn.display_name
            line = lines[0]["data"]
            assert line["text"] == "gg 👍🏽"
            assert line["id"] and line["senderName"] == "alice"
        assert await referee.chat(a, {"text": "   "}) == "empty"
        # Not seated: nothing to say it in, and nothing is sent.
        assert await referee.chat(seat("carol"), {"text": "hi"}) is None

    asyncio.run(go())


def test_leaving_records_the_session_as_the_servers_own_word(
    referee: HassaultReferee, recorded: list[dict]
):
    async def go():
        conn = seat("alice")
        await referee.join(conn, "hd_pit")
        _, player = referee.server.player_for(conn)
        player.kills = 4
        player.deaths = 1
        player.head_kills = 2
        player.damage_dealt = 700.0

        result = await referee.leave(conn)
        assert result is not None
        # The flag the node reads to decide whether this may ever count.
        assert result["authority"] == "server"
        assert result["kills"] == 4

        assert len(recorded) == 1
        entry = recorded[0]
        assert entry["game_id"] == hassault_rooms.GAME_ID
        assert entry["seats"] == ["acct-alice"]
        # **Unrated on purpose**: `record_result` applies ELO to two seats facing
        # each other, and a free-for-all people come and go from is not that
        # shape. Inventing a rating for it here is the very thing this module
        # exists to stop.
        assert entry["rated"] is False
        assert entry["ruleset"]["kills"] == 4
        assert entry["ruleset"]["damageDealt"] == 700

    asyncio.run(go())


def test_leaving_twice_records_once(referee: HassaultReferee, recorded: list[dict]):
    """A polite `leave` followed by the socket closing is the normal shape, and
    the disconnect path calls this again. The second call must find nothing."""

    async def go():
        conn = seat()
        await referee.join(conn, "hd_pit")
        assert await referee.leave(conn) is not None
        assert await referee.leave(conn) is None
        assert len(recorded) == 1

    asyncio.run(go())


def test_a_store_failure_does_not_break_the_disconnect(
    referee: HassaultReferee, monkeypatch
):
    """The same guard `hub.py` puts around its own result write: a database
    hiccup must not leave a room holding a player who is not there."""

    def boom(*a, **k):
        raise RuntimeError("store is down")

    monkeypatch.setattr(store, "record_result", boom)

    async def go():
        conn = seat()
        await referee.join(conn, "hd_pit")
        assert await referee.leave(conn) is not None
        assert referee.server.player_for(conn) is None

    asyncio.run(go())


# ---------------------------------------------------------------------------
# Over the wire
# ---------------------------------------------------------------------------


@pytest.fixture
def server(tmp_path, monkeypatch):
    """The real app, with dev auth on and its own data dir."""
    from fastapi.testclient import TestClient

    monkeypatch.setenv("HORRIBLE_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("GAMES_ALLOW_DEV_AUTH", "1")
    from backend.games_server.app import app

    return TestClient(app)


def test_the_map_list_is_served(server):
    assert server.get("/hassault/maps").json()["maps"] == [
        "hd_aim",
        "hd_assault",
        "hd_atrium",
        "hd_bank",
        "hd_crossing",
        "hd_dust2",
        "hd_facility",
        "hd_inferno",
        "hd_jump",
        "hd_junkflea",
        "hd_mirage",
        "hd_nuke",
        "hd_office",
        "hd_pit",
    ]


def test_an_unauthenticated_socket_never_reaches_a_room(server):
    """Closed before `accept` where possible: a socket with no account has
    nothing to record a result against, and a rated room is the last place to
    discover that."""
    from starlette.websockets import WebSocketDisconnect

    with pytest.raises(WebSocketDisconnect):
        with server.websocket_connect("/hassault-ws?token=") as ws:
            ws.receive_text()


def test_a_join_over_the_wire_is_welcomed_as_rated(server):
    with server.websocket_connect("/hassault-ws?token=acct-rob") as ws:
        ws.send_text(
            json.dumps(
                {
                    "channel": "hassault",
                    "event": "join",
                    # The name on the wire is ignored — identity is the token —
                    # exactly as `channel.py` ignores it on a node.
                    "data": {"map": "hd_pit", "name": "imposter"},
                }
            )
        )
        msg = json.loads(ws.receive_text())
        assert msg["event"] == "welcome"
        assert msg["data"]["rated"] is True
        assert msg["data"]["map"] == "hd_pit"


def test_the_wire_refuses_a_map_only_one_player_has(server):
    with server.websocket_connect("/hassault-ws?token=acct-rob") as ws:
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "ac_desert"}}
            )
        )
        for _ in range(8):
            msg = json.loads(ws.receive_text())
            if msg["event"] == "error":
                assert msg["data"]["code"] == "join_refused"
                assert "bundled" in msg["data"]["message"]
                return
        raise AssertionError("the server never refused an install-only map")


def test_traffic_on_another_channel_is_not_ours(server):
    """The envelope carries a channel because a node's socket is shared. This one
    is not, but speaking the same wire means the same rule — and a client that
    multiplexes must not be able to drive a match by accident."""
    with server.websocket_connect("/hassault-ws?token=acct-rob") as ws:
        ws.send_text(json.dumps({"channel": "telemetry", "event": "join", "data": {}}))
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        assert json.loads(ws.receive_text())["event"] == "welcome"


def test_a_server_room_takes_a_mode_but_never_rates_it():
    """A join may name a mode now (P6: defuse runs here), and that changes no
    rating: `_record` writes every server room's row `rated=False` with the mode
    in its ruleset, because a room people join and leave one at a time is not
    two seats facing each other. A rated mode is a duel queue, not a flag.
    """
    import inspect

    from backend.games_server.hassault_rooms import HassaultReferee
    from backend.modules.hassault import modes

    assert "mode" in inspect.signature(HassaultReferee.join).parameters
    source = inspect.getsource(HassaultReferee._record)
    assert "rated=False" in source and '"mode": result.get("mode"' in source
    # A join that names none is still deathmatch.
    assert modes.build(modes.DEFAULT_MODE).id == "dm"


def test_chat_over_the_wire_is_echoed_by_the_server(server):
    with server.websocket_connect("/hassault-ws?token=acct-rob") as ws:
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        assert json.loads(ws.receive_text())["event"] == "welcome"
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "chat", "data": {"text": "héllo 🎯"}}
            )
        )
        for _ in range(200):
            msg = json.loads(ws.receive_text())
            if msg["event"] == "chat":
                assert msg["data"]["text"] == "héllo 🎯"
                break
        else:
            pytest.fail("the chat line never came back")


def test_guest_can_connect_and_join_without_token(server):
    """An anonymous web player can connect with ?guest=1&name=Rookie and play."""
    with server.websocket_connect("/hassault-ws?guest=1&name=Rookie") as ws:
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        welcome = json.loads(ws.receive_text())
        assert welcome["event"] == "welcome"
        assert welcome["data"]["map"] == "hd_pit"
        assert welcome["data"]["rated"] is False  # unrated/casual for guests


def test_public_active_rooms_endpoint(server):
    """GET /api/hassault/rooms returns the list of active rooms without auth."""
    # Connect a player to open a room
    with server.websocket_connect("/hassault-ws?guest=1&name=LobbyHost") as ws:
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        welcome = json.loads(ws.receive_text())
        assert welcome["event"] == "welcome"

        res = server.get("/api/hassault/rooms")
        assert res.status_code == 200
        data = res.json()
        assert "rooms" in data
        assert any(r["map"] == "hd_pit" for r in data["rooms"])


def test_voice_signaling_routed_between_room_peers(server):
    """Lobby voice and WebRTC signals route between players in the same match."""
    with server.websocket_connect("/hassault-ws?guest=1&name=Alice") as ws1:
        ws1.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        w1 = json.loads(ws1.receive_text())
        assert w1["event"] == "welcome"
        room_id = w1["data"]["room"]
        alice_id = w1["data"]["playerId"]

        with server.websocket_connect("/hassault-ws?guest=1&name=Bob") as ws2:
            ws2.send_text(
                json.dumps(
                    {
                        "channel": "hassault",
                        "event": "join",
                        "data": {"map": "hd_pit", "room": room_id},
                    }
                )
            )
            w2 = json.loads(ws2.receive_text())
            assert w2["event"] == "welcome"
            bob_id = w2["data"]["playerId"]

            # Alice should receive Bob's joined event amidst regular snapshots
            for _ in range(50):
                msg = json.loads(ws1.receive_text())
                if msg["event"] == "joined":
                    break
            else:
                pytest.fail("Alice never received Bob's joined event")

            # Alice sends WebRTC signal to Bob
            ws1.send_text(
                json.dumps(
                    {
                        "channel": "hassault",
                        "event": "lobby_signal",
                        "data": {
                            "to": bob_id,
                            "signal": {"type": "offer", "sdp": "fake"},
                        },
                    }
                )
            )
            for _ in range(50):
                bob_msg = json.loads(ws2.receive_text())
                if bob_msg["event"] == "lobby_signal":
                    assert bob_msg["data"]["from"] == alice_id
                    assert bob_msg["data"]["signal"]["sdp"] == "fake"
                    break
            else:
                pytest.fail("Bob never received lobby_signal")


def test_the_radio_indicator_reaches_a_teammate(server):
    """`voice` is relayed to the sender's team, so the HUD can show who is talking.

    Three seats, so whatever the balancer does, two of them share a team.
    """

    def join(ws, room=None):
        data = {"map": "hd_pit", **({"room": room} if room else {})}
        ws.send_text(json.dumps({"channel": "hassault", "event": "join", "data": data}))
        welcome = json.loads(ws.receive_text())
        assert welcome["event"] == "welcome"
        return welcome["data"]

    with (
        server.websocket_connect("/hassault-ws?guest=1&name=Alice") as ws1,
        server.websocket_connect("/hassault-ws?guest=1&name=Bob") as ws2,
        server.websocket_connect("/hassault-ws?guest=1&name=Cara") as ws3,
    ):
        first = join(ws1)
        seats = [
            (ws1, first),
            (ws2, join(ws2, first["room"])),
            (ws3, join(ws3, first["room"])),
        ]
        # The welcome does not carry a team; the room does.
        room = hassault_rooms.referee.server.rooms[first["room"]]
        team = {p.id: p.team for p in room.players.values()}
        pair = next(
            (a, b)
            for i, a in enumerate(seats)
            for b in seats[i + 1 :]
            if team[a[1]["playerId"]] == team[b[1]["playerId"]]
        )
        (talker, talker_seat), (listener, _) = pair
        talker.send_text(
            json.dumps(
                {
                    "channel": "hassault",
                    "event": "voice",
                    "data": {"transmitting": True},
                }
            )
        )
        for _ in range(200):
            msg = json.loads(listener.receive_text())
            if msg["event"] == "voice":
                assert msg["data"]["playerId"] == talker_seat["playerId"]
                assert msg["data"]["transmitting"] is True
                break
        else:
            pytest.fail("the teammate never saw the radio indicator")


# ---------------------------------------------------------------------------
# Room settings: the host's practice aids
# ---------------------------------------------------------------------------


def _settings_events(conn: SeatConn) -> list[dict]:
    return [m["data"] for m in conn.websocket.sent if m.get("event") == "room_settings"]


def test_the_welcome_carries_the_room_settings_and_its_host(referee: HassaultReferee):
    async def go():
        a, b = seat("alice"), seat("bob")
        first = await referee.join(a, "hd_pit")
        second = await referee.join(b, "hd_pit")
        assert first["roomSettings"]["settings"] == hassault_rooms.ROOM_SETTINGS
        # The first seat is the host, and the second player is told so.
        assert second["roomSettings"]["hostId"] == first["playerId"]

    asyncio.run(go())


def test_only_the_host_can_change_a_room_setting(referee: HassaultReferee):
    async def go():
        a, b = seat("alice"), seat("bob")
        await referee.join(a, "hd_pit")
        await referee.join(b, "hd_pit")
        refused = await referee.set_room_setting(
            b, {"key": "show_hitboxes", "value": True}
        )
        assert refused and "host" in refused
        room = referee.server.player_for(a)[0]
        assert referee.settings_for(room.id)["show_hitboxes"] is False

        assert (
            await referee.set_room_setting(a, {"key": "show_hitboxes", "value": True})
            is None
        )
        assert referee.settings_for(room.id)["show_hitboxes"] is True
        # Everyone in the room hears it, the host included.
        for conn in (a, b):
            assert _settings_events(conn)[-1]["settings"]["show_hitboxes"] is True

    asyncio.run(go())


def test_an_unknown_or_non_boolean_setting_is_refused(referee: HassaultReferee):
    async def go():
        a = seat("alice")
        await referee.join(a, "hd_pit")
        assert await referee.set_room_setting(
            a, {"key": "server.cheats", "value": True}
        )
        assert await referee.set_room_setting(a, {"key": "show_hitboxes", "value": "1"})

    asyncio.run(go())


def test_the_next_seat_becomes_host_when_the_host_leaves(referee: HassaultReferee):
    async def go():
        a, b = seat("alice"), seat("bob")
        await referee.join(a, "hd_pit")
        second = await referee.join(b, "hd_pit")
        await referee.leave(a)
        assert _settings_events(b)[-1]["hostId"] == second["playerId"]
        assert (
            await referee.set_room_setting(
                b, {"key": "grenade_trajectory", "value": True}
            )
            is None
        )

    asyncio.run(go())


def test_a_refused_setting_over_the_wire_does_not_end_the_match(server):
    """A refusal is its own event: `error` would tell the client the match failed."""
    with server.websocket_connect("/hassault-ws?guest=1&name=Host") as ws:
        ws.send_text(
            json.dumps(
                {"channel": "hassault", "event": "join", "data": {"map": "hd_pit"}}
            )
        )
        assert json.loads(ws.receive_text())["event"] == "welcome"
        ws.send_text(
            json.dumps(
                {
                    "channel": "hassault",
                    "event": "room_set",
                    "data": {"key": "nope", "value": True},
                }
            )
        )
        for _ in range(200):
            msg = json.loads(ws.receive_text())
            assert msg["event"] != "error"
            if msg["event"] == "room_settings_refused":
                break
        else:
            pytest.fail("the refusal never came back")


def test_defuse_rooms_auto_backfill_5v5_tactical_bots_and_retire_for_humans(
    referee: HassaultReferee,
):
    async def go():
        alice = seat("alice")
        bob = seat("bob")
        w1 = await referee.join(alice, "hd_dust2", mode="defuse")
        room = referee.server.rooms[w1["room"]]

        # Immediately populated to 5v5 (1 human + 9 bots, 5 per team) and unrated.
        assert w1["rated"] is False
        assert len(room.players) == 10
        assert len(room.humans) == 1
        assert sum(1 for p in room.players.values() if p.team == 0) == 5
        assert sum(1 for p in room.players.values() if p.team == 1) == 5

        active = next(r for r in referee.active_rooms() if r["id"] == room.id)
        assert active["humans"] == 1 and active["bots"] == 9

        # Matchmaking into defuse picks this room instead of opening a second one.
        matched = referee.find_match(mode="defuse")
        assert matched["id"] == room.id and matched["opened"] is False

        # Second human joins -> 1 bot retires so room remains 5v5 (2 humans + 8 bots).
        w2 = await referee.join(bob, "hd_dust2", room.id)
        assert w2["room"] == room.id
        assert len(room.players) == 10
        assert len(room.humans) == 2
        assert sum(1 for p in room.players.values() if p.team == 0) == 5
        assert sum(1 for p in room.players.values() if p.team == 1) == 5

        # One human leaves -> 1 bot refills so remaining human keeps 5v5.
        await referee.leave(bob)
        assert len(room.players) == 10
        assert len(room.humans) == 1

        # Last human leaves -> all bots retire so empty_since retires the room cleanly.
        await referee.leave(alice)
        assert len(room.players) == 0
        assert room.empty_since is not None

    asyncio.run(go())


def test_practice_guest_can_self_teleport_on_hd_jump_only(referee: HassaultReferee):
    """Guests on Fly can teleport themselves in Practice rooms (checkpoints & stage warps),
    and are refused in DM / non-practice modes."""
    from backend.games_server import hassault_console

    async def go():
        orig_ref = hassault_console.referee
        hassault_console.referee = referee
        try:
            guest = seat("guest-1")
            guest.is_guest = True
            w_prac = await referee.join(guest, "hd_jump", mode="practice")
            res = await hassault_console.socket_console(
                guest, {"reqId": 1, "command": "player.teleport(183, 91, 6)"}
            )
            assert res["ok"] is True, res
            room = referee.server.rooms[w_prac["room"]]
            p = room.players[w_prac["playerId"]]
            assert abs(p.state.x - 183.0) < 2.0 and abs(p.state.y - 91.0) < 2.0
            await referee.leave(guest)

            # In DM mode, player.teleport is strictly refused.
            guest2 = seat("guest-2")
            guest2.is_guest = True
            await referee.join(guest2, "hd_jump", mode="dm")
            refused = await hassault_console.socket_console(
                guest2, {"reqId": 2, "command": "player.teleport(183, 91, 6)"}
            )
            assert refused["ok"] is False
            await referee.leave(guest2)
        finally:
            hassault_console.referee = orig_ref

    asyncio.run(go())
