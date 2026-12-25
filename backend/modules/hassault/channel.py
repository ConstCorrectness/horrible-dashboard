"""The `hassault` `/ws` channel: joins, input, and snapshots.

Rides the shell's existing shared socket rather than opening a second one. That
is a deliberate revision of the "binary WebSocket first" note in the roadmap, and
the reason is arithmetic: a snapshot of eight players is about 500 bytes of JSON,
so 20 Hz costs ~10 KB/s — nothing on a LAN, which is the only place this runs.
Against that, JSON on the shared socket is readable in the observability panel,
needs no second connection to manage or reconnect, and can be debugged by reading
it. Binary framing is worth reaching for when player counts or tick rates make
the bandwidth real; today it would buy nothing and cost legibility.

Input is **batched**: the client sends one message carrying every command since
its last send, rather than one message per rendered frame. At 60 fps that is the
difference between 60 and ~30 messages a second for the same information.
"""

from __future__ import annotations

import logging
import time
import uuid
from typing import Any

from backend.modules.hassault import account_sync, bots, fabric, ranked
from backend.modules.hassault.cgz import CgzError
from backend.modules.hassault.match import (
    _clamp,
    _num,
    parse_caps,
    parse_command,
    CHANNEL,
    MAX_PLAYERS,
    match_server,
)
from backend.modules.ws import WsConnection

logger = logging.getLogger(__name__)

# Most commands one message may carry. A client that has been stalled for a while
# legitimately has a backlog; one claiming hundreds is either broken or trying
# something, and either way the match server's time budget would throttle it.
MAX_COMMANDS_PER_MESSAGE = 64


def _evt(event: str, data: dict[str, Any]) -> dict[str, Any]:
    return {"channel": CHANNEL, "event": event, "data": data}


async def handle(conn: WsConnection, msg: dict[str, Any]) -> None:
    event = msg.get("event")
    data = msg.get("data") or {}
    if not isinstance(data, dict):
        return

    if event == "join":
        map_name = str(data.get("map") or "")
        room_id = str(data.get("room") or "") or None
        mode = str(data.get("mode") or "") or None
        host = str(data.get("host") or "")

        # Identity is the account's username, never `data["name"]` — a name the
        # client picks is a label anyone can type, and this is the one place that
        # decides who a player *is*. The check sits above both branches on purpose:
        # the remote branch below returns before `match_server.join` is ever
        # reached, so a gate placed there would leave cross-node play wide open.
        # It also sits above `_leave_any`, so a refused join can't evict someone
        # from the match they are already in.
        #
        # There is deliberately no fallback to a typed name for a signed-out node:
        # one was added for the standalone web client's dev loop, and it would have
        # let any signed-out node on the LAN — or across the fabric — play under
        # whatever label it sent. (It never ran: it raised `NameError` on the
        # first signed-out join.) A guest mode would need its own opt-in, not a
        # hole in this check.
        name = _signed_in_username()
        if name is None:
            await conn.send_json(
                _evt(
                    "error",
                    {
                        "message": "sign in and choose a username to play",
                        "code": "not_signed_in",
                    },
                )
            )
            return

        # Leaving whatever we were in first is what makes "join" idempotent from
        # the browser's point of view, local or remote.
        await _leave_any(conn)
        # What this client can read (`match.parse_caps`): kept on the socket
        # for a room here, forwarded for one on the game server. A friend's
        # node is not told, so its rooms send this client the full rows.
        caps = parse_caps(data)

        if bool(data.get("ranked")):
            # **A rated match, simulated by the game server.** The room is not on
            # this node at all — see `ranked.py` for why the node proxies rather
            # than handing the client its token. The welcome arrives later, from
            # the server, over the same relay.
            #
            # Checked before `host`: a join cannot be both, and "ranked on a
            # friend's node" is not a thing — a friend's node has no more
            # authority over a result than this one does.
            await ranked.join(conn, map_name, caps=caps)
            return

        if host == ranked.ONLINE_HOST:
            # A room on the game server, picked out of the browser (or opened
            # there, with no room id) — where web players are. Same proxy as
            # ranked; only which room differs.
            await ranked.join(
                conn, map_name, room_id or None, new=not room_id, mode=mode, caps=caps
            )
            return

        if host:
            # A match on a friend's node: our backend proxies for this browser.
            # The welcome arrives later, over the fabric.
            if not room_id:
                await conn.send_json(
                    _evt("error", {"message": "a remote match needs a room id"})
                )
                return
            binding = fabric.bind_remote(conn, host, room_id, uuid.uuid4().hex[:12])
            from backend.modules.settings.routes import get_value

            _, look = await account_sync.local_look()
            try:
                await fabric.send_remote_join(
                    binding, name, get_value("hassault.loadout", None), look
                )
            except KeyError:
                fabric.unbind_remote(conn)
                await conn.send_json(
                    _evt("error", {"message": "that friend's machine is not connected"})
                )
            return

        loadouts, look = await account_sync.local_look()
        conn.wire_caps = caps
        try:
            room, player = await match_server.join(
                conn, map_name, name, room_id, mode, loadouts=loadouts, cosmetics=look
            )
        except (LookupError, ValueError, CgzError) as exc:
            await conn.send_json(_evt("error", {"message": str(exc)}))
            return
        if not room.host_id and not player.is_bot:
            room.host_id = player.id
        payload = room.state_payload()
        payload["playerId"] = player.id
        await conn.send_json(_evt("welcome", payload))
        dj_track = getattr(match_server, "_dj_track", None)
        if dj_track is not None:
            await conn.send_json(_evt("dj_track", dj_track))

    elif event == "leave":
        await _leave_any(conn)
        await conn.send_json(_evt("left_ok", {}))

    elif event == "input":
        if ranked.session_for(conn) is not None:
            # Forwarded untouched, like the fabric's: the *server* validates,
            # because the server is the one being lied to. A second check here
            # would be a copy of the rules with no authority behind it.
            await ranked.relay_input(conn, data if isinstance(data, dict) else {})
            return
        binding = fabric.remote_for(conn)
        if binding is not None:
            # Forwarded verbatim: the host validates, because the host is the one
            # being lied to. Re-validating here would be a second implementation
            # of the same rules with no authority behind it.
            commands = data.get("commands")
            if isinstance(commands, list):
                await fabric.send_remote_input(
                    binding, commands[:MAX_COMMANDS_PER_MESSAGE], data.get("rtt")
                )
            return
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, player = entry
        commands = data.get("commands")
        if not isinstance(commands, list):
            return
        for raw in commands[:MAX_COMMANDS_PER_MESSAGE]:
            command = parse_command(raw)
            if command is not None:
                room.enqueue(player, command)
        rtt = data.get("rtt")
        if isinstance(rtt, (int, float)):
            player.rtt_ms = _clamp(_num(rtt), 0.0, 60_000.0)

    elif event == "duel_queue":
        # Rated duels are the game server's (`hassault_rooms.queue_duel`): the
        # node only opens the proxied session, as it does for a ranked join.
        await _leave_any(conn)
        await ranked.queue_duel(conn)

    elif event == "duel_cancel":
        await ranked.cancel_duel(conn)
        await conn.send_json(_evt("duel_queue", {"queued": False}))

    elif event == "loadout":
        if ranked.session_for(conn) is not None:
            # The game server reads the stored loadout at join; this is a pick
            # made since. It validates, as it does everything else.
            await ranked.relay_loadout(conn, data if isinstance(data, dict) else {})
            return
        # A guest on a friend's node keeps the stored loadout it joined with:
        # there is no fabric message for a mid-match change.
        entry = match_server.player_for(conn)
        if entry is not None:
            room, player = entry
            chosen = room.set_loadout(player, data)
            await conn.send_json(_evt("loadout", chosen))

    elif event == "respawn":
        if ranked.session_for(conn) is not None:
            await ranked.relay_respawn(conn)
            return
        binding = fabric.remote_for(conn)
        if binding is not None:
            await fabric.send_remote_input(binding, [], None, respawn=True)
            return
        entry = match_server.player_for(conn)
        if entry is not None:
            room, player = entry
            room.respawn(player)

    elif event in ("add_bot", "remove_bot"):
        # Host-only, deliberately. A guest's socket is bound to a `RemoteMatch`,
        # not to a local room, and there is no fabric message for "change the
        # roster of someone else's match" — adding one would mean a friend could
        # reshape a match you are hosting from a pane you cannot see.
        if fabric.remote_for(conn) is not None or ranked.session_for(conn) is not None:
            # A ranked room has no host to ask, which is the point of it: a match
            # whose roster a player could reshape is not one their result should
            # count for.
            await conn.send_json(
                _evt("error", {"message": "only the host can add or remove bots"})
            )
            return
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, _ = entry
        if event == "add_bot":
            count = int(_clamp(_num(data.get("count"), 1.0), 1.0, float(MAX_PLAYERS)))
            skill = str(data.get("skill") or bots.DEFAULT_SKILL)
            added = bots.add_bots(room, count, skill)
            await match_server.broadcast_event(
                room, "roster", {"room": room.id, "added": [b.name for b in added]}
            )
        else:
            who = str(data.get("id") or "")
            if who and who in room.players and room.players[who].is_bot:
                room.remove(who)
                removed = 1
            else:
                removed = room.remove_bots(
                    int(_clamp(_num(data.get("count"), 1.0), 1.0, float(MAX_PLAYERS)))
                )
            await match_server.broadcast_event(
                room, "roster", {"room": room.id, "removed": removed}
            )

    elif event == "invite":
        # Invite a friend to a match hosted here. `who` is a person — a name or
        # friend code — because nobody remembers a 16-character node id.
        who = str(data.get("who") or "")
        room_id = str(data.get("room") or "")
        result = await invite_friend(who, room_id)
        await conn.send_json(
            _evt("invite_sent" if result.get("ok") else "error", result)
        )

    elif event == "invites":
        await conn.send_json(_evt("invites", {"invites": fabric.live_invites()}))

    elif isinstance(event, str) and event.startswith("lobby_"):
        await _handle_lobby(conn, event, data)

    elif event == "room_set":
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, player = entry
        if room.host_id and room.host_id != player.id:
            await conn.send_json(
                _evt(
                    "room_settings_refused",
                    {"message": "only the host can change room settings"},
                )
            )
            return
        key = str(data.get("key") or "")
        val = bool(data.get("value"))
        if hasattr(room.settings, key) and isinstance(
            getattr(room.settings, key), bool
        ):
            setattr(room.settings, key, val)
            await match_server.broadcast_event(
                room, "room_settings", room.room_settings_payload()
            )
        else:
            await conn.send_json(
                _evt(
                    "room_settings_refused", {"message": f"unknown room setting: {key}"}
                )
            )

    elif event == "rethrow_nade":
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, player = entry
        if not room.settings.practice and not room.settings.infinite_nades:
            return
        room.rethrow_last(player)

    elif event == "clear_nades":
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, player = entry
        if not room.settings.practice and not room.settings.infinite_nades:
            return
        if room.host_id and room.host_id != player.id:
            return
        room.clear_utility()

    elif event == "ping":
        # Echo the client's own clock reading back untouched: it measures the
        # round trip against it, and reinterpreting it here would only add error.
        await conn.send_json(
            _evt("pong", {"t": data.get("t"), "serverT": round(time.time() * 1000)})
        )

    elif event == "list":
        await conn.send_json(_evt("matches", {"matches": match_server.listing()}))

    elif event == "console_exec":
        from backend.modules.hassault.console import (
            ConsoleExecRequest,
            console_registry,
        )

        cmd = str(data.get("command") or "")
        req_id = data.get("reqId")
        entry = match_server.player_for(conn)
        room_id = entry[0].id if entry else str(data.get("room") or "")
        player_id = entry[1].id if entry else None

        req = ConsoleExecRequest(
            command=cmd,
            room_id=room_id or None,
            player_id=player_id,
            client_context=data.get("context") or {},
        )
        res = await console_registry.execute(req)
        await conn.send_json(
            _evt(
                "console_res",
                {
                    "reqId": req_id,
                    "ok": res.ok,
                    "command": res.command,
                    "output": res.output,
                    "error": res.error,
                    "affectedCvars": res.affected_cvars,
                    "resultData": res.result_data,
                },
            )
        )

    elif event == "chat":
        # One path for every sender — see `chat.post`. The text is cleaned and
        # limited there, never here: a second, laxer copy of the rules is how a
        # message that one path refuses gets in through another.
        from backend.modules.hassault import chat

        raw = data.get("text")
        is_team = bool(data.get("team", False))
        binding = fabric.remote_for(conn)
        if binding is not None:
            # A match on a friend's node: their server is the one that decides,
            # and the echo comes back over the fabric like any other event.
            await fabric.send_remote_chat(binding, raw, is_team)
            return
        if ranked.session_for(conn) is not None:
            # A ranked room lives on the game server; it decides the same way.
            await ranked.relay_chat(conn, raw, is_team)
            return
        entry = match_server.player_for(conn)
        if entry is None:
            return
        room, player = entry
        refused = await chat.post(room, player, raw, is_team)
        if refused and refused != "empty":
            await conn.send_json(_evt("chat_refused", {"reason": refused}))

    elif event == "voice":
        transmitting = bool(data.get("transmitting", False))
        entry = match_server.player_for(conn)
        if entry is not None:
            room, player = entry
            payload = {
                "playerId": player.id,
                "playerName": player.name,
                "team": player.team,
                "transmitting": transmitting,
            }
            # Radio is team comms
            await match_server.broadcast_event(
                room, "voice", payload, exclude=player.id, team=player.team
            )


def _signed_in_username() -> str | None:
    """This node's player identity, or None when signed out / not yet enlisted.

    Reaches into the games module deliberately, and for the same reason
    `invite_friend` below reaches into social: the account lives there — the node
    holds one game-server JWT and one username, shared by the ladder and by this
    game — and duplicating that custody here would mean two accounts to sign into.
    The dependency is one-way and backend-side, so the frontend module boundary is
    untouched: the pane only ever talks to `/api/hassault`.

    Imported inside the function, not at module scope, so a games-module import
    error can never stop this channel from loading.
    """
    from backend.modules.games import server_auth

    return server_auth.signed_in_username()


async def _leave_any(conn: WsConnection) -> None:
    """Leave whichever kind of match this socket is in, local or remote.

    **This is where a match becomes history.** Leaving is the only moment the
    per-player counters are complete and still reachable, so the result is
    written here — from the simulation's own numbers, not from the client's word
    for them, and not (as it was) invented by a watchdog with `random.randint`
    once the process exited.
    """
    if ranked.session_for(conn) is not None:
        # The server writes this one down and tells us; `ranked` records it under
        # `authority="server"`. Nothing local to file.
        await ranked.leave(conn)
        return
    binding = fabric.unbind_remote(conn)
    if binding is not None:
        await fabric.send_remote_leave(binding)
    result = await match_server.leave(conn)
    if result is not None:
        _record_result(result)


async def _afk_kick(conn: Any) -> None:
    """Remove an AFK player from a match hosted here (`MatchServer.kick_handler`).

    A browser on this node leaves the way a disconnect would, result filed. A
    friend's player is dropped through the fabric's own path, which forgets the
    proxy too — and files nothing, since their session is not this account's.
    """
    if isinstance(conn, fabric.PeerPlayerConn):
        await fabric.drop_hosted_conn(conn)
        return
    result = await match_server.leave(conn)
    if result is not None:
        _record_result(result)


match_server.kick_handler = _afk_kick


def _record_result(result: dict[str, Any]) -> None:
    """File a finished match under the signed-in account.

    A node is one account, so there is nothing to disambiguate — and if it is
    signed into none, there is nobody to file it under. Swallowing the failure is
    deliberate: a disconnect handler that raised on a database write would leave
    the room holding a player who is not there.
    """
    from backend.modules.hassault import results

    # Not every leave is a match. Opening the pane, deploying and pressing Menu
    # used to write a row — which then showed as a VICTORY, because a lone player
    # outscores `default=-1`. The gate is `results.is_recordable` rather than a
    # condition spelled out here, so the rule that decides whether a row exists
    # is the same one `result_for` used to decide `won`.
    if not results.is_recordable(result):
        logger.debug("hassault: nothing to record for this session")
        return

    account_id = results.current_account_id()
    try:
        # No rating here: a rating is the game server's, moved only by a
        # rated duel it ran (`games_server/hassault_rating.py`).
        results.record(account_id, result)
    except Exception:
        logger.exception("hassault: could not record the match result")


async def _handle_lobby(conn: WsConnection, event: str, data: dict[str, Any]) -> None:
    """Lobby actions: local ones go to `lobby_server`, and a browser sitting in a
    friend's lobby has its actions relayed to their node instead.

    Host-only actions (map, start, invite) are refused for a remote seat here,
    and refused again by `LobbyServer` on the host — the host's check is the one
    with authority, this one just answers without a round trip.
    """
    from backend.modules.hassault.lobby import LobbyError, lobby_server

    remote = fabric.remote_lobby_for(conn)
    try:
        if event == "lobby_state":
            if remote is not None:
                await fabric.send_lobby_op(
                    remote, "join", name=_signed_in_username() or ""
                )
                return
            entry = lobby_server.lobby_for(conn)
            if entry is None:
                await conn.send_json(_evt("lobby_none", {}))
            else:
                await lobby_server.send_state(*entry)
            return

        if event in ("lobby_create", "lobby_join"):
            name = _signed_in_username()
            if name is None:
                raise LobbyError("sign in and choose a username to play")
            await _leave_lobby(conn)
            if event == "lobby_create":
                await lobby_server.create(
                    conn,
                    name,
                    str(data.get("map") or ""),
                    str(data.get("mode") or "") or None,
                )
                return
            lobby_id = str(data.get("lobby") or "")
            host = str(data.get("host") or "")
            if not host:
                await lobby_server.join(conn, lobby_id, name)
                return
            binding = fabric.bind_remote_lobby(conn, host, lobby_id)
            try:
                await fabric.send_lobby_op(binding, "join", name=name)
            except KeyError:
                fabric.unbind_remote_lobby(conn)
                raise LobbyError("that friend's machine is not connected") from None
            return

        if event == "lobby_leave":
            await _leave_lobby(conn)
            await conn.send_json(_evt("lobby_none", {}))
            return

        if remote is not None:
            if event in ("lobby_chat", "lobby_ready", "lobby_voice", "lobby_signal"):
                try:
                    await fabric.send_lobby_op(
                        remote,
                        event.removeprefix("lobby_"),
                        text=str(data.get("text") or ""),
                        ready=bool(data.get("ready")),
                        on=bool(data.get("on")),
                        muted=bool(data.get("muted")),
                        to=str(data.get("to") or ""),
                        signal=data.get("signal"),
                    )
                except KeyError:
                    if event == "lobby_signal":
                        return  # ICE tolerates a lost frame; no need to shout
                    raise LobbyError("the host's machine is not connected") from None
                return
            raise LobbyError("only the host can do that")

        if event == "lobby_chat":
            await lobby_server.chat(conn, str(data.get("text") or ""))
        elif event == "lobby_ready":
            await lobby_server.set_ready(conn, bool(data.get("ready")))
        elif event == "lobby_voice":
            await lobby_server.set_voice(
                conn, bool(data.get("on")), bool(data.get("muted"))
            )
        elif event == "lobby_signal":
            await lobby_server.signal(
                conn, str(data.get("to") or ""), data.get("signal")
            )
        elif event == "lobby_config":
            mode = data.get("mode")
            await lobby_server.configure(
                conn,
                str(data.get("map") or ""),
                str(mode) if isinstance(mode, str) else None,
            )
        elif event == "lobby_start":
            await lobby_server.start(conn)
        elif event == "lobby_invite":
            # Opens a lobby first when there is none, in the same message: sending
            # "create" and then "invite" from the browser is the race that used to
            # drop every invite — the second arrived before the first had a room.
            name = _signed_in_username()
            if name is None:
                raise LobbyError("sign in and choose a username to play")
            lobby = await lobby_server.ensure(
                conn,
                name,
                str(data.get("map") or ""),
                str(data.get("mode") or "") or None,
            )
            entry = lobby_server.lobby_for(conn)
            if entry is None or entry[1].id != lobby.host_id:
                raise LobbyError("only the host can invite")
            result = await invite_friend(str(data.get("who") or ""), lobby.id, "lobby")
            await conn.send_json(
                _evt("invite_sent" if result.get("ok") else "lobby_error", result)
            )
    except LobbyError as exc:
        await conn.send_json(_evt("lobby_error", {"message": str(exc)}))


async def _leave_lobby(conn: WsConnection) -> None:
    from backend.modules.hassault.lobby import lobby_server

    remote = fabric.unbind_remote_lobby(conn)
    if remote is not None:
        try:
            await fabric.send_lobby_op(remote, "leave")
        except KeyError:
            pass
    await lobby_server.leave(conn)


async def invite_friend(who: str, room_id: str, kind: str = "match") -> dict[str, Any]:
    """Invite a person to a match — or, with `kind="lobby"`, a lobby — hosted
    here, resolving them to a live machine.

    Reaches into the social roster deliberately: "invite Rob" has to become "send
    to this node id", and the roster is the only thing that knows the mapping.
    The dependency is one-way and backend-side, so the frontend module boundary
    is untouched — the pane only ever talks to `/api/hassault`.
    """
    from backend.modules.hassault.lobby import lobby_server
    from backend.modules.social import roster, store
    from backend.modules.social.agent_tools import resolve_row

    # Idempotent, and it makes the dependency safe rather than ordered: inviting
    # is reachable from an agent tool, which can run before the peer fabric has
    # started and created these tables.
    store.init_social_db()
    if kind == "lobby":
        lobby = lobby_server.get(room_id)
        if lobby is None:
            return {"error": f"no lobby {room_id!r}"}
        target_id, map_name = lobby.id, lobby.map_name
    else:
        room = match_server.get(room_id)
        if room is None:
            return {"error": f"no match {room_id!r}"}
        target_id, map_name = room.id, room.map_name
    row = await resolve_row(who)
    if row is None:
        return {"error": f"no friend matching {who!r}"}
    if row["status"] != "accepted":
        return {"error": f"{row['display_name']} is not an accepted friend yet"}
    nodes = roster.reachable_nodes(row["person_id"])
    if not nodes:
        return {"error": f"{row['display_name']} has no machine online right now"}

    sent: list[str] = []
    # Every device they have online, because you invite a person and they choose
    # which machine to answer on.
    for node_id in nodes:
        try:
            await fabric.send_invite(node_id, target_id, map_name, kind)
            sent.append(node_id)
        except KeyError:
            continue
    if not sent:
        return {"error": f"could not reach {row['display_name']}"}
    return {
        "ok": True,
        "invited": row["display_name"],
        "room": target_id,
        "kind": kind,
        "nodes": sent,
    }


async def on_disconnect(conn: WsConnection) -> None:
    """Drop this socket's player. Called from the `/ws` teardown path, because a
    player who closed the tab must leave the match, not stand there forever."""
    try:
        await _leave_any(conn)
    except Exception:
        logger.exception("hassault leave on disconnect failed")
    try:
        await _leave_lobby(conn)
    except Exception:
        logger.exception("hassault lobby leave on disconnect failed")
