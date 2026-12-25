"""The authoritative match server.

The server owns every player's position. Clients predict locally so movement
feels instant, but what the server simulates is what happened; a client that
disagrees is corrected. This is the standard prediction/reconciliation shape, and
the three pieces that make it work are:

**Every input carries a sequence number.** The client keeps each command it sent
until the server acknowledges it. Snapshots carry `ack` — the last command the
server consumed *from that client* — so the client knows exactly which of its own
predictions are still unconfirmed and can replay just those.

**The server advances a player only on that player's own commands**, each with
the `dt` the client measured, rather than ticking everyone by wall-clock. A
client whose frames are 8 ms and one whose frames are 33 ms then travel the same
distance per second, and — much more importantly — the server integrates exactly
the same sequence of steps the client predicted with, so a correct prediction
reconciles to zero error instead of to a small permanent jitter.

**Client-supplied `dt` is spent from a replenishing budget.** Trusting the client
for `dt` is trusting it for speed, so each player earns simulated time at real
time (plus a jitter allowance) into a small reservoir. Bursts after a stall are
absorbed; a client that simply claims time faster than it passes runs the
reservoir dry and is throttled to real time. It is a cap on the exploit, not a
lie detector — this is a game you host for friends, not a public ladder.

Combat rides the same rails. Firing is a **flag on a movement command**, not a
message of its own, so a shot arrives with the exact view angles and sequence
number of the frame it happened on; and the rate limiter is spent from that same
budget, so nobody's rifle fires faster than time passes. Hit registration itself
lives in `weapons.py`, which also explains the rewind. Bots (`bots.py`) enqueue
commands through the identical path — they are players whose input happens to be
generated here, which is what stops "bots" becoming a second simulation.

See docs/modules/hassault.mdx.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import random
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Awaitable, Callable

from backend.modules.hassault import (
    afk,
    assets,
    bots,
    grenades,
    modes,
    noise,
    physics,
    pickups,
    results,
    weapons,
)
from backend.modules.hassault.cgz import CgzError
from backend.modules.hassault.modes import GameMode, objectives
from backend.modules.hassault.modes.objectives import Objectives
from backend.modules.hassault.noise import Noise
from backend.modules.hassault.physics import MoveInput, PlayerState, World
from backend.modules.hassault.weapons import (
    MAX_HEALTH,
    SPAWN_PROTECT,
    PositionHistory,
)

if TYPE_CHECKING:
    from backend.modules.hassault.bots import BotBrain
    from backend.modules.ws import WsConnection

logger = logging.getLogger(__name__)

CHANNEL = "hassault"

#: Placeholders `snapshot_template` puts where the per-recipient fields go, so
#: the shared body of a tick is serialised once instead of once per player. They
#: are deliberately not anything a name, room id or weapon could be: a collision
#: would not corrupt a frame (the split fails and the caller falls back to
#: `send_json`) but it would silently give up the saving.
_ACK_HOLE = "\x00hassault:ack\x00"
_YOU_HOLE = "\x00hassault:you\x00"

# Snapshots per second. 60 Hz (raised from the classic 20 Hz in df9a9838) lets
# the clients draw remote players ~45 ms in the past instead of ~100 ms, which
# is most of what peeker's advantage is made of. It costs bandwidth linearly,
# which is why the per-tick payload is kept to what actually moves.
SNAPSHOT_HZ = 60
TICK_INTERVAL = 1.0 / SNAPSHOT_HZ

#: `time.time()` minus `time.monotonic()`, taken once at import.
_WIRE_EPOCH = time.time() - time.monotonic()


def wire_clock() -> float:
    """Seconds since the Unix epoch, read off the monotonic clock.

    The clock the wire's `t`, the lag-compensation history and a shot's rewind
    are all on. It was `time.time()`, which an NTP correction can step
    backwards or forwards mid-match: snapshots then arrive out of order by their
    own timestamps, and a rewind lands on the wrong instant. Still epoch-based,
    so a client's offset estimate and a replay's timestamps read as before.
    """
    return time.monotonic() + _WIRE_EPOCH


#: Row fields that change only on a join, a team switch, a kill or a death.
#: A client that declares the `roster` capability gets them in `roster`, sent
#: on change, instead of in every row of every tick (`MatchServer._broadcast`).
ROSTER_FIELDS = ("name", "team", "kills", "assists", "deaths", "bot")
#: What a client puts in `join.caps` to receive the slim rows.
CAP_ROSTER = "roster"
#: Every wire capability this server understands.
WIRE_CAPS = frozenset({CAP_ROSTER})


def parse_caps(data: dict[str, Any]) -> frozenset[str]:
    """The capabilities a `join` declares, keeping only ones this server knows.

    Opt-in per connection so an older client, which sends none, keeps the
    full rows it can read.
    """
    caps = data.get("caps")
    if not isinstance(caps, list):
        return frozenset()
    return frozenset(c for c in caps if isinstance(c, str) and c in WIRE_CAPS)


# Simulated seconds a player may bank against real time. Roughly four frames:
# enough to absorb a stutter or a burst of coalesced commands, far too little to
# be worth exploiting.
BUDGET_CEILING = 0.25
# Jitter allowance on the earn rate. A client's clock and ours disagree slightly
# and its `dt` measurements are noisy; without a little headroom an honest client
# would be throttled by rounding.
BUDGET_EARN_RATE = 1.1

# Commands held for a player who is behind. Beyond this the oldest are dropped:
# an unbounded queue turns a lagging client into unbounded memory, and stale
# movement commands are worthless anyway by the time they would be simulated.
MAX_QUEUED_COMMANDS = 64

# No commands for this long and a player is shown as stale rather than silently
# standing still — the distinction matters when you are wondering whether to
# shoot at someone.
STALE_AFTER = 2.0

MAX_PLAYERS = 16
MAX_NAME_LEN = 24

# Effects carried in one snapshot. A tick's worth of shots from sixteen players
# is a handful; a number far past that is a client repeating itself, and the
# packet is not the place to find out.
MAX_FX_PER_TICK = 64

# Hitmarkers held for one player between snapshots. Eight pellets of a shotgun on
# two bodies is the realistic worst case.
MAX_PENDING_HITS = 24

# Noises produced in one tick, before the room stops recording them. Sixteen
# players cannot make many more than this in 50 ms, and the cap is what stops a
# pathological case turning into a per-recipient audibility sweep of unbounded size.
MAX_NOISE_PER_TICK = 48

#: Simulated seconds between throws. Long enough that a held key is one grenade
#: rather than the whole pouch, short enough that a smoke-then-flash entry is
#: still a thing you can do.
THROW_COOLDOWN = 0.9
PRACTICE_THROW_COOLDOWN = 0.35

#: Grenades allowed in the air per room, and zones alive at once. Both are the
#: same kind of bound as `MAX_FX_PER_TICK`: the packet carries all of them, and
#: eight players who all found the throw key should cost a bounded amount.
MAX_LIVE_GRENADES = 24
MAX_LIVE_ZONES = 16

#: How far a player paints an enemy for their team's radar. Generous — the point
#: of a radar is to share what somebody already saw, not to make spotting a skill
#: of its own — but finite, so the far side of a big map is still dark.
SPOT_RANGE = 90.0

#: Half-angle of the cone that counts as looking at somebody. Wider than a screen
#: (which is about 0.65 rad half-angle at 75° FOV) because peripheral awareness is
#: real and a radar that only paints what is dead centre is a radar nobody trusts.
SPOT_FOV = 1.35

#: How long a gunshot keeps its shooter's origin on the other side's radar. The
#: CoD/Battlefield rule: firing an unsuppressed weapon is the loudest thing in the
#: game, and a few seconds of "a shot came from there" is what it costs you.
#: Frozen at the origin rather than tracking the shooter: the sound came from
#: where they *were*, and a dot that followed them would be a wall hack on a timer.
HEARD_SECONDS = 2.5


@dataclass(slots=True)
class HeardShot:
    """One unsuppressed shot, kept for `HEARD_SECONDS` so the radar can show it."""

    shooter: str
    team: int
    x: float
    y: float
    z: float
    loudness: float
    at: float


# How long an empty room is kept before it is retired. A room opened for a friend
# who has not clicked the invite yet is empty and must survive; a room everyone
# has left is ~590 KB of map planes and should not.
EMPTY_GRACE = 60.0


#: Ticks kept in the rolling performance window. ~3 s at 60 Hz — long
#: enough that one slow tick does not read as a trend, short enough that the
#: numbers still describe the match you are in rather than the one you left.
TICK_WINDOW = 200


class TickStats:
    """Where the `TICK_INTERVAL` of a tick actually goes.

    The loop already sleeps the *remainder* of `TICK_INTERVAL` rather than a flat
    interval, precisely so the rate does not sag silently under load. That makes
    the headroom real but invisible: nothing reported whether a tick was using
    2 ms of its budget or 45. This reports it.

    Deliberately a fixed-length window rather than an all-time mean: an average
    over an hour hides the ten seconds when the room filled up, which is the only
    part anyone wants to see.
    """

    __slots__ = ("simulate_ms", "broadcast_ms", "tick_bytes", "skipped_sends")

    def __init__(self) -> None:
        self.simulate_ms: deque[float] = deque(maxlen=TICK_WINDOW)
        self.broadcast_ms: deque[float] = deque(maxlen=TICK_WINDOW)
        # Bytes actually put on the wire for one tick, summed across recipients.
        # Only recorded on the pre-serialised path, where the string is in hand:
        # measuring the dict path would mean serialising a second time to weigh
        # the result, which is the very cost being measured.
        self.tick_bytes: deque[int] = deque(maxlen=TICK_WINDOW)
        # Snapshots not sent because the socket was still writing the last one.
        # Lifetime count: any number above zero names a client the server was
        # outrunning.
        self.skipped_sends = 0

    def record(self, simulate_ms: float, broadcast_ms: float) -> None:
        self.simulate_ms.append(simulate_ms)
        self.broadcast_ms.append(broadcast_ms)

    def report(self) -> dict[str, Any]:
        """The window, or `None`s if no tick has been measured yet.

        Absent numbers are reported as `None` rather than `0`: a room that has
        not ticked and a room whose ticks are free are not the same fact, and
        this module has the hardware probe's rule about that.
        """

        def stat(window: deque[float] | deque[int]) -> dict[str, Any]:
            if not window:
                return {"mean": None, "max": None, "samples": 0}
            return {
                "mean": round(sum(window) / len(window), 3),
                "max": round(max(window), 3),
                "samples": len(window),
            }

        return {
            "budgetMs": round(TICK_INTERVAL * 1000, 1),
            "simulateMs": stat(self.simulate_ms),
            "broadcastMs": stat(self.broadcast_ms),
            # Summed across every recipient of one tick, so this is what the
            # room costs the uplink `SNAPSHOT_HZ` times a second.
            "tickBytes": stat(self.tick_bytes),
            "skippedSends": self.skipped_sends,
        }


@dataclass(slots=True)
class Ping:
    """A tactical ping / callout placed by a player in 3D world space.

    Private to teammates: enemy packets never receive teammate pings.
    """

    id: str
    owner: str
    owner_name: str
    team: int
    kind: str
    x: float
    y: float
    z: float
    created: float
    ttl: float = 5.0

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "owner": self.owner,
            "ownerName": self.owner_name,
            "kind": self.kind,
            "x": round(self.x, 3),
            "y": round(self.y, 3),
            "z": round(self.z, 3),
            "created": round(self.created, 3),
            "ttl": round(self.ttl, 2),
        }


@dataclass(slots=True)
class Command:
    """One client input frame.

    The combat fields ride here rather than in messages of their own so that a
    shot carries the sequence number and view angles of the exact frame it was
    fired on, and so the fabric — which forwards commands verbatim — needed no
    changes at all to carry weapons across the peer wire.
    """

    seq: int
    forward: float
    strafe: float
    jump: bool
    yaw: float
    pitch: float
    dt: float
    crouch: bool = False
    #: Hold to walk: slower, and silent. See `physics.WALK_SPEED_SCALE`.
    walk: bool = False
    fire: bool = False
    alt_fire: bool = False
    reload: bool = False
    """Weapon slot to switch to, or `-1` for no change."""
    weapon: int = -1
    """Server-clock ms the client was *rendering* when it fired. See `weapons.py`
    — this is what the shot is rewound to, clamped."""
    view_t: float | None = None
    """Zoom step the client says it was scoped to: 0 for none, 1-based into the
    weapon's `zoom_levels`.

    Client-owned like the view angles, and for the same reason — the scope only
    changes what the player can see and how far the mouse moves them, both of
    which already live on their machine. What the server does with it is decide
    the shot's cone, so it is clamped against the weapon actually held rather
    than believed. See `weapons.clamp_zoom`.
    """
    scoped: int = 0
    """Throw the grenade in `nade` this frame.

    A flag on a movement command for exactly the reason firing is one: a throw
    has to carry the yaw, pitch and velocity of the frame it left the hand on, and
    a separate message would arrive with none of them — the grenade would leave in
    a direction the player was no longer looking. It also meant the peer fabric,
    which forwards commands verbatim, carried grenades across the wire with no
    changes at all.
    """
    throw: bool = False
    """Which grenade slot the throw uses. `-1` is no selection."""
    nade: int = -1
    """Underhand: a short throw, for putting a smoke at your own feet."""
    lob: bool = False
    """Fractional throw power: 1.0 overhand, 0.72 medium, 0.42 underhand."""
    throw_power: float | None = None
    """Frame-exact atomic jump+throw combo (guarantees `JUMP_SPEED` inheritance)."""
    jump_throw: bool = False
    """Practice-only fly toggle; ignored unless the room is in practice/cheats."""
    noclip: bool = False
    """Hold the action key: plant, defuse, take a flag, return one.

    **One flag, not three.** All of those are "hold the action key where I am
    standing", and the mode already knows what standing there means — three
    separate flags would be three ways for a client to claim it meant a different
    one. A flag on the movement command rather than its own message, for the
    reason `fire` and `throw` are: it crosses the peer fabric with no fabric
    changes at all, because `fabric.handle_input` forwards commands verbatim.

    Held, not pressed. Progress accrues from this command's own `dt`, so a client
    cannot plant faster than time passes — and releasing it *resets* rather than
    pauses, or walking away and back would finish a plant instantly.
    """
    use: bool = False
    """Buy the catalogue entry at this index, or `-1` for none.

    **A field on the command rather than a `/ws` event of its own**, and the
    reason is the fabric. `fabric.handle_input` forwards commands *verbatim*, as
    does `channel.py` for the remote and ranked paths, so a `Command` field
    crosses the peer wire, the ranked relay and the console with no changes at
    all — the property `throw` already relies on. A new event would need a
    `channel.py` branch, a `fabric.py` send and handle pair, a new frame kind, a
    guest-side normaliser and a `ranked.py` relay: five touch points, four of
    them security boundaries, for something that costs nine bytes here.

    `-1` and not `0`, the same shape as `weapon` and `nade` and for the same
    reason: a default of zero names the first catalogue entry, which would make
    every movement command a request to buy a rifle.
    """
    buy: int = -1
    """Tactical ping / callout coordinates and kind: (x, y, z, kind)."""
    ping: tuple[float, float, float, str] | None = None
    """Drop the bomb if carrying it, and otherwise the weapon in hand.

    Only a gun from the mode's catalogue can be dropped — never the knife or the
    pistol — and only by a living player; deathmatch ignores it, since everybody
    there already holds everything. The bomb comes first because handing it to a
    teammate is what a carrier means by the key. See `Defuse._drop`.

    A field on the command for the same reason `buy` is: the fabric forwards
    commands verbatim, so a field here crosses every wire with no changes.
    """
    drop: bool = False
    """Sell back the catalogue entry at this index for a full refund, or `-1`.

    Only honoured during the freeze phase, and only for items bought during *this*
    freeze. The shape matches `buy`: an index into the served catalogue.
    """
    sell: int = -1
    """Gunsmith attachments dict: slot -> attachment id, e.g. {'optic': 'red_dot', 'barrel': 'suppressor'}."""
    attachments: dict[str, str] | None = None
    """Fractional sub-tick timestamp in [0.0, 1.0) indicating exact input timing within server tick."""
    subtick: float = 0.0


@dataclass(slots=True)
class MatchPlayer:
    id: str
    name: str
    team: int
    state: PlayerState
    conn: Any = None
    queue: deque[Command] = field(default_factory=deque)
    # The snapshot send still in flight to this player, if any. A socket that
    # is still writing last tick's frame is skipped this tick rather than
    # holding up everyone else's (`MatchServer._broadcast`).
    send_task: Any = None
    # The `roster` version this player was last sent; -1 for none yet.
    roster_sent: int = -1
    last_ping_at: float = -999.0
    attachments: dict[str, str] = field(default_factory=dict)
    # Last command sequence the simulation has actually consumed. Sent back as
    # `ack` so the client knows what to replay.
    ack: int = 0
    # Highest sequence ever seen, used to drop duplicates and reorders. Distinct
    # from `ack`, which only moves when a command is simulated.
    high_seq: int = 0
    budget: float = 0.0
    #: How far through a held action this player is, 0..1, and which one.
    #:
    #: Spent from `command.dt` in `mode.on_command`, so it is bounded by the same
    #: replenishing budget movement is: a client cannot plant faster than time
    #: passes. On the wall clock instead, a stuttering client would plant *more
    #: slowly* than a smooth one, and nothing would say so.
    #:
    #: Reset — never paused — by releasing the key, leaving the volume, dying,
    #: firing or switching weapons. Pausing gives you the classic "walk away,
    #: walk back, it finishes instantly" bug.
    action_progress: float = 0.0
    action_kind: str = ""
    #: What this player has to spend, in a mode with an economy.
    #:
    #: On `MatchPlayer` and not in a dict the mode keeps, for the reason `base`
    #: gives: a mode-side dict keyed by player id leaks its entries when `remove`
    #: fires, and `private_view` is already the per-player drain point.
    money: int = 0
    #: Weapon slots bought for this round, and grenade slots, and everything
    #: else — armour today.
    #:
    #: Three sets rather than one, because they index three different tables and
    #: a single set would need its members tagged to say which. They are cleared
    #: by whoever owns the round, never by `reset_loadout`: what you bought
    #: survives dying, and only a new round takes it away.
    owned: set[int] = field(default_factory=set)
    owned_nades: set[int] = field(default_factory=set)
    owned_extras: set[str] = field(default_factory=set)
    #: Catalogue indices this player *paid for* this round and still holds.
    #:
    #: Separate from `owned`, which says what you have and not how you came by
    #: it: a rifle picked up off a teammate's drop is owned but was never bought,
    #: and refunding it would turn one purchase into two players' money. Dropping
    #: or selling removes an entry; a thrown grenade stays in it and is refused by
    #: `Defuse._sellable` instead, which checks that what was sold is still held.
    purchased: set[int] = field(default_factory=set)
    paid_prices: dict[int, int] = field(default_factory=dict)
    #: Whether this player is allowed to fly through geometry (`player.noclip`).
    noclip: bool = False
    #: Objectives completed: flags captured, bombs planted or defused.
    #:
    #: On `MatchPlayer` rather than in a dict the mode keeps, for the reason
    #: `base` gives: a mode-side dict keyed by player id leaks its entries when
    #: `remove` fires, and `private_view` is already the per-player drain point.
    #: It is also what stops a pure-objective player's match filing as "nothing
    #: happened" — see `results.is_recordable`.
    objectives: int = 0
    last_command_at: float = field(default_factory=time.monotonic)
    joined_at: float = field(default_factory=time.monotonic)
    rtt_ms: float = 0.0

    # -- combat -------------------------------------------------------------
    health: float = MAX_HEALTH
    god: bool = False
    #: Absorbs `weapons.ARMOUR_ABSORB` of every incoming hit until it is spent.
    #: **Private**, unlike health: how much protection somebody is carrying is
    #: exactly what you would like to know before starting a fight, and the
    #: public health number already says how the fight is going.
    armour: float = 0.0
    has_helmet: bool = False
    alive: bool = True
    weapon: int = weapons.DEFAULT_WEAPON
    ammo: dict[int, int] = field(default_factory=dict)
    reserve: dict[int, int] = field(default_factory=dict)
    kills: int = 0
    assists: int = 0
    deaths: int = 0
    recent_damagers: list[tuple[str, str, int, float, float]] = field(
        default_factory=list
    )
    #: Per-life combat damage ledger (`opponent_id -> [name, dmg, hits, headshots]`),
    #: reset on respawn and surfaced in `private_view` ONLY while dead so live enemy
    #: health is never leaked mid-fight.
    life_given: dict[str, list[Any]] = field(default_factory=dict)
    life_taken: dict[str, list[Any]] = field(default_factory=dict)
    #: Damage this player has actually landed, in hit points. **Applied** damage,
    #: not rolled: a 90-damage sniper round into a body with 20 left counts 20.
    #: Overkill would make the number a description of the weapon rather than of
    #: the match, and it is the one stat a player can check against the health
    #: bars they watched go down.
    damage_dealt: float = 0.0
    #: Kills whose final hit landed in the head band. **Kills, not hits**, because
    #: the debrief divides this by `kills` to show a percentage, and counting hits
    #: there would print numbers over 100%.
    head_kills: int = 0
    #: Kills of *human* players, by `"side:weapon id"`, for StatTrak: a counter
    #: on a skin counts people, and the side picks which equipped skin it was.
    human_kills: dict[str, int] = field(default_factory=dict)
    nutshot_kills: int = 0
    first_bloods: int = 0
    total_spent: float = 0.0
    # Simulated seconds this player has been advanced by. Fire rate and reloads
    # are measured on this clock, not the wall clock: commands arrive in batches,
    # and gating on real time would silently halve a fast weapon's rate. It is
    # bounded by the same budget as movement, so it cannot outrun real time.
    sim_time: float = 0.0
    last_fire_at: float = -999.0
    #: `time.monotonic()` of the last shot. `last_fire_at` is on the simulated
    #: clock, which is the right one for fire rate and the wrong one for "was
    #: this player loud within the last second", which PVS culling asks.
    last_fire_time: float = 0.0
    #: Whether the last simulated command held walk. Silences footsteps.
    walking: bool = False
    #: What this player chose to carry, `{slot: weapon index}`. Applied at the
    #: next spawn (`reset_loadout`), never mid-life: a loadout change is a
    #: decision about the next fight, not a way out of this one.
    loadout: dict[str, int] = field(default_factory=weapons.loadout_for)
    #: The loadout per side, `{t: {...}, ct: {...}}`, when one was chosen. The
    #: active `loadout` is re-picked from it by team at every spawn, so a side
    #: swap carries the other side's guns from the next life.
    loadouts: dict[str, dict[str, int]] | None = None
    #: How this player looks to everyone else (`cosmetics.py`): an agent and
    #: weapon skins per side. Sent in the welcome, `joined` and `cosmetics`
    #: events, never in a snapshot.
    cosmetics: dict[str, Any] | None = None
    #: Weapon indexes in hand. A switch to anything else is refused, which
    #: is what makes a loadout a loadout. Modes may answer differently
    #: (`GameMode.holds`): defuse holds what was bought.
    held: set[int] = field(default_factory=set)
    #: How many shots into the current burst this player is.
    #:
    #: Indexes the weapon's spray pattern (`weapons.ASSAULT_SPRAY`). Reset when
    #: the trigger has been off for `spray_reset` of **simulated** time, on a
    #: weapon switch, on a reload, and on respawn — every event that is
    #: recognisably "starting again".
    #:
    #: Echoed to that player in their private view so the client can adopt it
    #: rather than keeping a count of its own, exactly as it does with ammo:
    #: predicted locally, corrected authoritatively, which removes the whole
    #: class of index drift.
    spray_index: int = 0
    reload_until: float = -999.0
    reloading_empty: bool = False
    """Wall clock, unlike the two above: a dead player stops sending commands, so
    a respawn measured on their simulated time would never come."""
    respawn_at: float = 0.0
    protected_until: float = 0.0
    # Hitmarker feedback, drained into that player's own snapshot envelope.
    pending_hits: list[dict[str, Any]] = field(default_factory=list)
    #: Damage *taken* since the last envelope: a bearing and an amount, drained
    #: the same way, for the indicator that says which way to turn.
    #:
    #: **A bearing, never a position** — `noise.py`'s rule, and for exactly its
    #: reason. Sending the attacker's coordinates so the client could work the
    #: angle out for itself would hand every player a wall hack that triggers on
    #: being shot at, which is precisely when knowing where somebody is standing
    #: is worth the most.
    pending_hurt: list[dict[str, Any]] = field(default_factory=list)
    pending_aim_punch: float = 0.0
    #: Items picked up since the last envelope, drained the same way and for the
    #: same reason: what an item gave *you* is yours, while the fact that it is
    #: gone from the map is everyone's and rides in the shared view.
    pending_pickups: list[dict[str, Any]] = field(default_factory=list)
    """Cubes travelled since the last footstep. A footstep every `STRIDE_DISTANCE`
    of ground covered, rather than on a timer: a player who is barely moving is
    barely audible, which is what makes creeping forward a real option even
    standing up."""
    stride: float = 0.0
    #: Whether this body was in water at the end of the last step, so *entering*
    #: can be told from *being in*. Only the entry makes a noise — swimming is
    #: quiet, which is what makes water worth using once you are already in it.
    was_wet: bool = False
    """Health the last landing cost, drained into that player's own envelope so
    the HUD can say why the number dropped."""
    last_fall: float = 0.0
    #: What this player is carrying, per grenade slot.
    nades: grenades.Inventory = field(default_factory=grenades.Inventory)
    #: Simulated time of the last throw, so a held button does not empty the
    #: whole pouch in one frame. On `sim_time` like the fire rate, and for the
    #: same reason: commands arrive batched, and a wall clock would let a
    #: stuttering client throw faster than a smooth one.
    last_throw_at: float = -999.0
    last_throw: dict[str, Any] | None = None
    #: The flashbang this player is under: how white at its height, and how
    #: much of its hold and fade is left, in seconds of room time. Per-player
    #: rather than a broadcast effect — see `grenades.flash_effect`. `flash`
    #: (a property below) is how white the screen is *now*.
    flash_peak: float = 0.0
    flash_hold: float = 0.0
    flash_fade: float = 0.0
    flash_fade_total: float = 0.0
    #: Flashes that landed on this player since the last snapshot, drained by
    #: `private_view` like `pending_hits`. The client's one trigger for the
    #: afterimage and the ringing — a value that merely rose between two
    #: snapshots cannot tell a second flash from a late packet.
    pending_flashed: list[dict[str, float]] = field(default_factory=list)
    #: What this player's own flashes did, for the thrower's feedback. Counts
    #: and a duration only — never who or where, by the `noise.py` rule.
    pending_flash_assists: list[dict[str, Any]] = field(default_factory=list)
    # Set for bot players. Also what distinguishes them from a human whose socket
    # happens to be `None` (which is every player in the unit tests).
    brain: BotBrain | None = None
    bot_seq: int = 0
    #: Whether this player has ever shared the room with anybody else.
    #:
    #: A latch, not a query. `result_for` runs at *leave* time and reads
    #: `self.players`, so a host who kicks every bot before quitting would file a
    #: real match as an empty one — `results.is_recordable` would refuse it and
    #: the debrief would never appear. Set once and never cleared, so "there was
    #: a match here" survives everybody else leaving first.
    faced_opponents: bool = False
    #: The AFK timer — see `afk.py`. Seconds of *counted* idle (paused while
    #: dead or in freeze time, never accrued for a bot), whether the warning has
    #: gone out, and the latch that stops a removal being queued twice.
    afk_idle: float = 0.0
    afk_warned: bool = False
    afk_kicked: bool = False
    #: Baselines `afk.is_activity` compares a command against. `afk_aim_ref` is
    #: the previous command's view, `None` after a respawn so a spawn's facing
    #: does not read as the player turning.
    afk_aim_ref: tuple[float, float] | None = None
    afk_aim_travel: float = 0.0
    afk_crouch: bool = False

    @property
    def is_bot(self) -> bool:
        return self.brain is not None

    @property
    def flash(self) -> float:
        """How white this player's screen is right now, 0..1.

        Derived from the effect's remaining durations by the same curve both
        clients draw (`grenades.flash_alpha`), so "how blind is the bot" and
        "how white is my screen" are one answer.
        """
        return grenades.flash_alpha(
            self.flash_peak, self.flash_hold, self.flash_fade, self.flash_fade_total
        )

    @flash.setter
    def flash(self, value: float) -> None:
        """Set a plain fade from `value` to clear, with no hold. For tests and
        for clearing (`flash = 0`); a real flashbang goes through `apply_flash`."""
        value = max(0.0, min(1.0, value))
        self.flash_peak = value
        self.flash_hold = 0.0
        self.flash_fade = grenades.FLASH_FADE_MAX * value
        self.flash_fade_total = self.flash_fade

    def apply_flash(self, effect: grenades.FlashEffect) -> bool:
        """Put this player under a flash, if it is worse than the one they are
        already under. Returns whether it took.

        **Replaced, never added.** Two flashes a second apart are the same white
        screen, not twice as long a one, but the second must not *shorten* the
        first either, so the bigger dose wins.
        """
        if effect.peak <= 0.0:
            return False
        current = self.flash * (self.flash_hold + 0.5 * self.flash_fade)
        if effect.dose <= current:
            return False
        self.flash_peak = effect.peak
        self.flash_hold = effect.hold
        self.flash_fade = effect.fade
        self.flash_fade_total = effect.fade
        return True

    def step_flash(self, dt: float) -> None:
        """Run the hold, then the fade, down by `dt` of room time."""
        if self.flash_peak <= 0.0:
            return
        if self.flash_hold > 0.0:
            spill = dt - self.flash_hold
            self.flash_hold = max(0.0, self.flash_hold - dt)
            if spill <= 0.0:
                return
            dt = spill
        self.flash_fade = max(0.0, self.flash_fade - dt)
        if self.flash_fade <= 0.0:
            self.flash_peak = 0.0
            self.flash_fade_total = 0.0

    def reset_loadout(self) -> None:
        """Full health and full magazines. Called on spawn and on respawn."""
        self.health = MAX_HEALTH
        # No armour on spawn: it is something the map gives you, and starting
        # with it would make the pickup that exists to be fought over a top-up.
        self.armour = 0.0
        self.has_helmet = False
        self.alive = True
        if self.loadouts:
            self.loadout = dict(self.loadouts[weapons.side_of(self.team)])
        self.held = set(self.loadout.values())
        self.weapon = self.loadout["primary"]
        self.ammo = {i: w.mag for i, w in enumerate(weapons.WEAPONS)}
        self.reserve = {i: w.reserve for i, w in enumerate(weapons.WEAPONS)}
        self.reload_until = -999.0
        self.reloading_empty = False
        self.last_fire_at = -999.0
        # A respawn is the clearest "starting again" there is.
        self.spray_index = 0
        self.nades.reset()
        self.last_throw_at = -999.0
        # Dying clears a flash. Being blinded through a respawn would be a
        # punishment for having already been punished.
        self.flash = 0.0
        self.protected_until = time.monotonic() + SPAWN_PROTECT
        # A held action does not survive dying. Anything else and a planter who
        # is killed on the site comes back and finishes from where they left off.
        self.action_progress = 0.0
        self.action_kind = ""
        self.life_given.clear()
        self.life_taken.clear()

    @property
    def protected(self) -> bool:
        return time.monotonic() < self.protected_until

    def snapshot(self, now: float) -> dict[str, Any]:
        """The wire form. Rounded hard — a millimetre of a cube is not a thing
        anyone can see, and the digits are most of the packet."""
        snap = {
            "id": self.id,
            "name": self.name,
            "team": self.team,
            "x": round(self.state.x, 3),
            "y": round(self.state.y, 3),
            "z": round(self.state.z, 3),
            "yaw": round(self.state.yaw, 3),
            "pitch": round(self.state.pitch, 3),
            "ground": self.state.on_ground,
            "stale": (now - self.last_command_at) > STALE_AFTER,
            "rtt": round(self.rtt_ms),
            # Health is public: a wounded enemy is exactly the information that
            # makes a firefight a decision rather than a coin toss, and every
            # shooter since Quake has shown it on the hit feedback anyway.
            "hp": round(self.health),
            "alive": self.alive,
            "weapon": self.weapon,
            "kills": self.kills,
            "assists": self.assists,
            "deaths": self.deaths,
            "bot": self.is_bot,
            # Public, because it changes both what you see and what you can hit:
            # the avatar is drawn to this height and a shot is rewound against it.
            "crouch": round(self.state.crouch, 2),
        }
        # `attachments` is deliberately absent. It was echoed here, so whatever a
        # client put in its command rode every other player's snapshot every
        # tick, and nothing reads it. If attachments ever change what a gun does,
        # the server derives that; the snapshot carries the result, not the ask.
        return snap

    def private_view(self, now: float) -> dict[str, Any]:
        """The half of a player's state only they get to see, and the flush point
        for their hitmarkers.

        Ammo is per-recipient rather than in the shared rows because it is nobody
        else's business how many rounds are left in your magazine — and because it
        would be sixteen extra numbers in every packet for everyone.
        """
        hits = self.pending_hits
        self.pending_hits = []
        flashed = self.pending_flashed
        self.pending_flashed = []
        flash_assists = self.pending_flash_assists
        self.pending_flash_assists = []
        hurt = self.pending_hurt
        self.pending_hurt = []
        aim_punch = self.pending_aim_punch
        self.pending_aim_punch = 0.0
        picked = self.pending_pickups
        self.pending_pickups = []
        fell = self.last_fall
        self.last_fall = 0.0
        weapon = weapons.weapon_at(self.weapon)
        return {
            "hp": round(self.health),
            # What the client's prediction rebases on. Momentum made this
            # necessary: replaying unacknowledged commands on top of the client's
            # own velocity would run the replay on the very number the correction
            # exists to fix. Private rather than in the shared rows because it is
            # nobody else's business and would be sixteen more numbers per packet.
            #
            # `sinceLanded` is a duration, not a timestamp: the two simulated
            # clocks are unrelated, so only "how long ago" transfers.
            "move": {
                # Unrounded, unlike the shared row. The row's three decimals can
                # put a rebased body on the far side of a cell line from where
                # the server has it, and the replay then lifts it onto whatever
                # column is there — a correction past the snap distance, out of
                # nothing but rounding. The owner rebases on this one.
                "pos": [self.state.x, self.state.y, self.state.z],
                "vel": [
                    round(self.state.vel_x, 3),
                    round(self.state.vel_y, 3),
                    round(self.state.vel_z, 3),
                ],
                "air": round(self.state.time_in_air, 3),
                "crouch": round(self.state.crouch, 3),
                "crouchedInAir": self.state.crouched_in_air,
                "sinceLanded": round(max(0.0, self.state.t - self.state.landed_at), 3),
            },
            "fell": round(fell),
            "alive": self.alive,
            "weapon": self.weapon,
            "ammo": self.ammo.get(self.weapon, 0),
            "reserve": self.reserve.get(self.weapon, 0),
            "reloading": self.sim_time < self.reload_until,
            "reloadingEmpty": (self.sim_time < self.reload_until)
            and self.reloading_empty,
            "reloadIn": max(0.0, round(self.reload_until - self.sim_time, 2)),
            # How far into the spray pattern this player is. Echoed so the client
            # can *adopt* it rather than keeping its own count — predicted
            # locally, corrected authoritatively, exactly as ammo is. Without it
            # a client whose shot the server refused (rate, empty, dead) would
            # kick its camera for a bullet that never left, and stay one step out
            # of phase with the pattern for the rest of the magazine.
            "sprayIndex": self.spray_index,
            "respawnIn": (
                0.0 if self.alive else max(0.0, round(self.respawn_at - now, 2))
            ),
            "protected": self.protected,
            "kills": self.kills,
            "deaths": self.deaths,
            # Bombs planted or defused, flags captured. **Here beside the two
            # counters it belongs with, and not inside `you.mode`**, because it
            # is a `MatchPlayer` number rather than a mode-specific one: all
            # three modes replace the mode blob wholesale, so each would have to
            # remember to put it back, and the one that forgot would file a
            # player who defused twice as having done nothing at all.
            #
            # Sent in every mode, including deathmatch where it is always zero —
            # the same bargain `kills` makes. A key present only in some modes is
            # a key every client has to test for.
            "objectives": self.objectives,
            "mag": weapon.mag,
            "hits": hits,
            #: Damage taken, as bearings. Private for the same reason `hits` is:
            #: it is feedback about what just happened to *you*.
            "hurt": hurt,
            "aimPunch": round(aim_punch, 4),
            "armour": round(self.armour),
            "helmet": self.has_helmet,
            #: What you just ran over, with the amounts that actually applied.
            "picked": picked,
            # Private for the same reason ammo is: how much utility somebody has
            # left is exactly the thing you would like to know about them.
            "nades": self.nades.to_dict(),
            # How blind *you* are. Never in the shared rows — a client that was
            # told how blind everyone else is could draw them through the flash.
            # `flash` is the white right now; the other four are what a client
            # needs to run `flash_alpha` itself between snapshots, as seconds
            # *remaining* (the two clocks are unrelated, so only durations
            # transfer).
            "flash": round(self.flash, 3),
            "flashPeak": round(self.flash_peak, 3),
            "flashHold": round(self.flash_hold, 3),
            "flashFade": round(self.flash_fade, 3),
            "flashFadeTotal": round(self.flash_fade_total, 3),
            "flashed": flashed,
            "flashAssists": flash_assists,
            **(
                {
                    "combat": {
                        "given": [
                            {
                                "name": row[0],
                                "damage": round(row[1]),
                                "hits": row[2],
                                "head": row[3],
                            }
                            for row in sorted(
                                self.life_given.values(),
                                key=lambda r: r[1],
                                reverse=True,
                            )[:4]
                        ],
                        "taken": [
                            {
                                "name": row[0],
                                "damage": round(row[1]),
                                "hits": row[2],
                                "head": row[3],
                            }
                            for row in sorted(
                                self.life_taken.values(),
                                key=lambda r: r[1],
                                reverse=True,
                            )[:4]
                        ],
                    }
                }
                if not self.alive and (self.life_given or self.life_taken)
                else {}
            ),
        }


@dataclass
class RoomSettings:
    """Configurable in-game settings for live playtesting and balance iteration."""

    player_max_health: float = 100.0
    damage_scale: float = 1.0
    nade_damage_scale: float = 1.0
    knife_speed_boost: float = physics.KNIFE_SPEED_BOOST
    recoil_scale: float = 1.0
    recoil_push: float = 0.0
    practice: bool = False
    infinite_ammo: bool = False
    infinite_nades: bool = False
    grenade_trajectory: bool = False
    show_lineup_guides: bool = False
    show_hitboxes: bool = False

    def to_bool_map(self) -> dict[str, bool]:
        return {
            "practice": self.practice,
            "infinite_ammo": self.infinite_ammo,
            "infinite_nades": self.infinite_nades,
            "grenade_trajectory": self.grenade_trajectory,
            "show_lineup_guides": self.show_lineup_guides,
            "show_hitboxes": self.show_hitboxes,
        }


@dataclass
class PseudoWeapon:
    id: str
    name: str = ""


def _segment_intersects_zone(
    p0: tuple[float, float, float] | list[float],
    p1: tuple[float, float, float] | list[float],
    zone: Any,
) -> bool:
    vx = p1[0] - p0[0]
    vy = p1[1] - p0[1]
    vz = p1[2] - p0[2]
    seg_len_sq = vx * vx + vy * vy + vz * vz
    if seg_len_sq < 1e-6:
        return zone.contains(p0[0], p0[1], p0[2])
    wx = zone.x - p0[0]
    wy = zone.y - p0[1]
    wz = zone.z - p0[2]
    t = max(0.0, min(1.0, (wx * vx + wy * vy + wz * vz) / seg_len_sq))
    closest_x = p0[0] + t * vx
    closest_y = p0[1] + t * vy
    closest_z = p0[2] + t * vz
    dist_sq = (
        (closest_x - zone.x) ** 2
        + (closest_y - zone.y) ** 2
        + (closest_z - zone.z) ** 2
    )
    return dist_sq <= zone.radius * zone.radius


class MatchRoom:
    """One match on one map. Owns a tick task for as long as anyone is in it."""

    def __init__(
        self,
        room_id: str,
        map_name: str,
        world: World,
        spawns: list,
        items: list | None = None,
        mode: GameMode | None = None,
        objectives: Objectives | None = None,
        record: bool = True,
    ) -> None:
        """Takes a world and its spawns rather than a parsed map, so a test can
        build a room without AssaultCube content — which this repo cannot ship.

        `items` are the map's item entities, already resolved onto the floor by
        `pickups.place`. Optional and defaulting to none for the same reason the
        spawns are passed in: a physics test builds a room out of four numbers,
        and a map with no items is a room where nothing is lying around, not an
        error.

        `mode` defaults to free-for-all deathmatch, which is what this class was
        before modes existed — so a room built without one behaves exactly as it
        did, and every test that constructs a bare `MatchRoom` keeps passing.
        """
        self.id = room_id
        self.map_name = map_name
        self.world = world
        self.spawns = spawns
        #: Items on the map and which of them are currently gone. See pickups.py.
        self.items = pickups.Field(items=list(items or []))
        self.players: dict[str, MatchPlayer] = {}
        self.tick = 0
        self.created_at = time.time()
        # When the room last had a *human* in it. A room created for an invite is
        # empty until the invitee arrives, so "empty" alone cannot mean "retire" —
        # and a room holding only bots is empty in every sense that matters.
        self.empty_since: float | None = time.monotonic()
        # Where everyone was, for rewinding shots. See `weapons.py`.
        self.history = PositionHistory()
        # `roster_version`: the last roster's content, and its version.
        self._roster_key: tuple = ()
        self._roster_version = 0
        # What the mode counts, per team. Kills in deathmatch; rounds or
        # captures elsewhere. Only `mode.on_kill` and `mode.tick` write to it —
        # `_apply_damage` used to, and that was one of the five places this class
        # knew it was playing deathmatch.
        self.scores: list[int] = [0, 0]
        self.mode: GameMode = mode if mode is not None else modes.build()
        self.settings: RoomSettings = RoomSettings()
        self.host_id: str = ""
        self._round_kills: int = 0
        #: Flag stands and bomb sites, already resolved onto the floor. Optional
        #: and empty by default for the same reason `items` is: a room built out
        #: of four numbers in a test has no objectives, and that is not an error.
        self.objectives: Objectives = objectives or Objectives()
        # Effects produced this tick — shots and kills — flushed with the next
        # snapshot rather than sent as they happen. A rifle at 700 rpm would
        # otherwise be its own message stream; batching makes combat cost the
        # tick rate, not the fire rate.
        self.fx: list[dict[str, Any]] = []
        # Noises made this tick, filtered per recipient when the envelopes are
        # built. Deliberately *not* broadcast like `fx`: a shared list carrying
        # every footstep's position would put the location of an enemy two rooms
        # away in the packet, which is a wall hack made of sound. See `noise.py`.
        self.noises: list[Noise] = []
        # Unsuppressed shots of the last `HEARD_SECONDS`, one per shooter. Not
        # cleared per tick like `noises`: a radar dot that lasted one tick would
        # be a flicker, not information. Resolved per side in `heard_by_side`.
        self.heard_shots: list[HeardShot] = []
        # Grenades in the air, and the smoke/fire they leave behind. Both are
        # **public**: a grenade you can see on your screen and a cloud standing in
        # a doorway are visible to everyone, so unlike noise there is nothing to
        # resolve per recipient. What a flashbang did to you is private, and lives
        # in `MatchPlayer.flash` instead.
        self.nades: list[grenades.Grenade] = []
        self.zones: list[grenades.Zone] = []
        # Tactical pings placed in 3D world space. Private to teammates,
        # rate-limited, and pruned on TTL expiration.
        self.pings: list[Ping] = []
        #: Anti-Cheat PVS Fog-of-War packet culling flag.
        self.pvs_culling: bool = False
        self.now: float = 0.0
        #: Rolling tick cost. Per room, not per server: two matches on one node
        #: have separate budgets and averaging them describes neither.
        self.stats = TickStats()
        # Monotonic per room, so an id is stable for a client to interpolate a
        # grenade's arc against between snapshots.
        self._nade_seq = 0
        self._zone_seq = 0
        self._ping_seq = 0
        #: AFK thresholds for this room, and the warnings and removals
        #: `_step_afk` has decided on and the server has not yet carried out.
        self.afk: afk.AfkPolicy = afk.AfkPolicy.from_env()
        self.afk_events: list[tuple[str, MatchPlayer]] = []
        # Seeded per room rather than per shot: reproducible if you know the room
        # and the shot count, which is worth nothing to a cheat and worth a lot
        # when a test needs a shotgun to pattern the same way twice.
        self.rng = random.Random(room_id)
        #: `server.bots.freeze`: bots produce no input while set (see `_think`).
        self.bots_frozen = False
        #: `server.cheats`: allow cheat CVars (noclip, god, etc.) in non-ranked rooms.
        self.cheats_enabled = False
        from backend.modules.hassault.replay import ReplayRecorder

        # `None` when the server hosting the room keeps no replays — the public
        # game server, where nobody could watch one and every room would write a
        # file. Every reader already treats a missing recorder as "not recording".
        self.recorder: ReplayRecorder | None = (
            ReplayRecorder(
                room_id=self.id,
                map_name=self.map_name,
                mode_name=getattr(self.mode, "id", "dm"),
            )
            if record
            else None
        )
        self.mode.attach(self)

    # -- membership ---------------------------------------------------------

    @property
    def humans(self) -> list[MatchPlayer]:
        return [p for p in self.players.values() if not p.is_bot]

    def _balanced_team(self) -> int:
        cla = sum(1 for p in self.players.values() if p.team == 0)
        rvsf = len(self.players) - cla
        return 0 if cla <= rvsf else 1

    def _spawn_state(self, team: int) -> PlayerState:
        """A spawn for `team`, falling back to any spawn, then to the middle.

        Not every map has spawns for both teams (and a few community maps have
        none at all), so each fallback is a real case rather than paranoia.
        """
        options = (
            self.mode.spawn_options(self, team)
            or [e for e in self.spawns if e.attr2 == team]
            or self.spawns
        )
        if not options:
            mid = self.world.ssize / 2
            x, y, z = physics.place_body(self.world, mid, mid)
            return PlayerState(x=x, y=y, z=z, on_ground=True)
        return physics.spawn_at(self.world, self.rng.choice(options))

    def add(
        self,
        name: str,
        conn: Any,
        brain: BotBrain | None = None,
        team: int | None = None,
        loadouts: dict[str, dict[str, int]] | None = None,
        cosmetics: dict[str, Any] | None = None,
    ) -> MatchPlayer:
        chosen = self._balanced_team() if team is None else (1 if team else 0)
        player = MatchPlayer(
            id=uuid.uuid4().hex[:12],
            name=name,
            team=chosen,
            state=self._spawn_state(chosen),
            conn=conn,
            brain=brain,
            loadouts=loadouts,
            cosmetics=cosmetics,
        )
        player.reset_loadout()
        self.mode.outfit(self, player)
        self.players[player.id] = player
        if hasattr(self, "recorder") and self.recorder is not None:
            self.recorder.register_player(
                player.id, player.name, player.team, player.is_bot
            )
        if not player.is_bot:
            self.empty_since = None
        self.mode.on_join(self, player)
        return player

    def result_for(self, player_id: str) -> dict[str, Any] | None:
        """How one player did, as the debrief needs it.

        Read from the simulation's own counters, which is the whole point: every
        number here was produced by a shot that was actually resolved against
        this world. The route used to invent all of them with `random.randint`,
        which made the card a screensaver.

        `won` and `mvp` come from `mode.outcome_for`, because what winning means
        is the one thing every mode disagrees about. The deathmatch rule — and
        the paragraph that used to be here arguing for it — now lives in
        `modes/deathmatch.py` beside the code that implements it. Bots count in
        every mode: losing to one is losing, and a card that quietly excluded
        them would be flattering
        rather than true.

        **Both are gated on the match being recordable at all**, which is the fix
        for the card that congratulated you for opening the pane: alone in a
        room, `best` is `-1` and `0 >= -1`, so every empty session was a
        VICTORY. `results.is_recordable` is the one place that rule lives, and it
        is asked here rather than reimplemented — the same predicate then decides
        whether a row is written (`channel._record_result`) and what the native
        client's own card says.

        `objectives` and `roundsWon` are why this method could not stay as it
        was. Both feed `results.is_recordable` and `results.xp_for`, and without
        them a defuse specialist who planted every round and took no fights was
        recorded as having played nothing.

        `opponents` counts **everyone this player ever shared the room with**,
        not who is still standing in it: this runs at leave time, and a host who
        removes the bots before quitting has still played a match.
        """
        player = self.players.get(player_id)
        if player is None:
            return None
        others = [p for p in self.players.values() if p.id != player_id]
        opponents = len(others) or (1 if player.faced_opponents else 0)
        human_opponents = sum(1 for p in others if not p.is_bot)
        won, mvp = self.mode.outcome_for(self, player)
        recordable = getattr(
            self.mode, "id", ""
        ) != "practice" and results.is_recordable(
            {
                "opponents": opponents,
                "kills": player.kills,
                "deaths": player.deaths,
                "damageDealt": round(player.damage_dealt),
                "objectives": player.objectives,
            }
        )
        rounds_played = max(
            1,
            sum(self.scores)
            if self.mode.id in ("defuse", "retake")
            else max(1, player.kills + player.deaths),
        )
        adr = round(player.damage_dealt / rounds_played, 1)
        hs_rate = round(player.head_kills / max(1, player.kills) * 100.0, 1)
        econ_eff = (
            round(player.damage_dealt / max(1.0, player.total_spent), 2)
            if player.total_spent > 0
            else 1.0
        )
        return {
            "map": self.map_name,
            "room": self.id,
            # What was being played, recorded because it cannot be recovered
            # afterwards: without it every historical row reads as deathmatch,
            # and a 5-3 in rounds is indistinguishable from a 5-3 in kills.
            "mode": self.mode.id,
            "modeName": self.mode.name,
            "name": player.name,
            "kills": player.kills,
            "deaths": player.deaths,
            "headKills": player.head_kills,
            "nutshotKills": player.nutshot_kills,
            "firstBloods": player.first_bloods,
            "damageDealt": round(player.damage_dealt),
            "adr": adr,
            "hsRate": hs_rate,
            "economyEfficiency": econ_eff,
            # Bombs planted or defused, flags captured — the reason this method
            # stopped being able to describe a match by kills alone. A player who
            # defused twice and never fired filed as "not a match".
            "objectives": player.objectives,
            # Rounds their side took. Asked of the mode rather than read off
            # `scores`, which counts kills in deathmatch: reading it directly
            # would pay round XP for a mode that has no rounds.
            "roundsWon": self.mode.rounds_won(self, player),
            "won": recordable and won,
            "mvp": recordable and mvp,
            "recordable": recordable,
            "opponents": opponents,
            # Credits pay less with no human to beat (`hassault_wallet`), and
            # StatTrak counts people, so both are the result's to carry.
            "humanOpponents": human_opponents,
            "humanKills": dict(player.human_kills),
            # Wall clock, so a summary can be told from a stale one. The room's
            # own clock starts when it opens, which is not when this player
            # joined it.
            "playedAt": time.time(),
        }

    def remove(self, player_id: str) -> MatchPlayer | None:
        gone = self.players.pop(player_id, None)
        if gone is not None:
            # After the pop, so a mode counting who is left sees the room it is
            # actually in — and it must not keep its own dict keyed by player id,
            # which is why anything per-player lives on `MatchPlayer`.
            self.mode.on_leave(self, gone)
        if not self.humans:
            self.empty_since = time.monotonic()
        return gone

    def remove_bots(self, count: int | None = None) -> int:
        """Drop bots, newest first — the undo of "add three more" is those three,
        not the ones who have been playing since the match opened.

        Ordered by insertion rather than by `joined_at`: `players` is a dict and
        dicts are ordered, whereas `time.monotonic()` on Windows has a ~16 ms
        granularity that makes two bots added in the same breath indistinguishable.
        """
        bots = [p for p in reversed(list(self.players.values())) if p.is_bot]
        chosen = bots if count is None else bots[: max(0, count)]
        for bot in chosen:
            self.players.pop(bot.id, None)
        if not self.humans:
            self.empty_since = time.monotonic()
        return len(chosen)

    def set_loadout(self, player: MatchPlayer, choice: Any) -> dict[str, int]:
        """Record what `player` wants to carry, from `{slot: weapon id}`.

        Takes effect at their next spawn. Either shape `weapons.loadouts_for`
        reads: one loadout for both sides, or one per side. Validated slot by
        slot and side by side, so a bad pick costs only that slot.
        """
        player.loadouts = weapons.loadouts_for(choice)
        player.loadout = dict(player.loadouts[weapons.side_of(player.team)])
        return player.loadout

    def set_cosmetics(self, player: MatchPlayer, bundle: dict[str, Any]) -> None:
        """Record how `player` looks. The caller broadcasts the change."""
        player.cosmetics = bundle

    def cosmetics_payload(self) -> dict[str, Any]:
        """Every player's bundle that has one, by id: the welcome's copy."""
        return {p.id: p.cosmetics for p in self.players.values() if p.cosmetics}

    def respawn(self, player: MatchPlayer) -> None:
        player.state = self._spawn_state(player.team)
        player.reset_loadout()
        # **Immediately after, never instead of.** `reset_loadout` hands out
        # every weapon with full magazines — right for deathmatch, and exactly
        # what a mode with an economy has to undo. Leave this out and the grant
        # wins with no symptom at all but a buy menu that appears to do nothing:
        # you pay, you spawn, and you are holding the full loadout anyway.
        self.mode.outfit(self, player)
        # Drop queued commands: they were predicted against the old position, and
        # simulating them after a teleport walks the player away from the spawn.
        player.queue.clear()
        # And the damage arrows, which point at a fight that is over and a place
        # this body is no longer standing in. Undrained ones would arrive in the
        # first envelope after the respawn and send a player who has just come
        # back somewhere across the map to look at nothing.
        player.pending_hurt.clear()
        player.pending_aim_punch = 0.0
        # The spawn faces somewhere the client was not looking, and the first
        # command after it would otherwise read to the AFK timer as a turn —
        # resetting every idle player at every defuse round start.
        player.afk_aim_ref = None
        player.afk_aim_travel = 0.0

    # -- simulation ---------------------------------------------------------

    def enqueue(self, player: MatchPlayer, command: Command) -> None:
        # Duplicates and reorders are normal on a lossy link; the sequence number
        # is what makes them cheap to ignore.
        if command.seq <= player.high_seq:
            return
        player.high_seq = command.seq
        player.last_command_at = time.monotonic()
        player.queue.append(command)
        while len(player.queue) > MAX_QUEUED_COMMANDS:
            # Overflow. Dropping the oldest is right — it is the most stale — but
            # dropping it *silently* is not: `ack` only moves when a command is
            # simulated, so a command discarded here would never be acknowledged
            # and the client would replay it on top of every correction for the
            # rest of the match. Its prediction then sits permanently ahead of
            # the server, which is exactly the rubber-banding this queue exists
            # to bound. Acknowledging it says "this one is not coming back".
            #
            # Monotonic by construction: the dropped sequence is lower than
            # anything still queued behind it.
            player.ack = max(player.ack, player.queue.popleft().seq)

    def simulate(self, elapsed: float) -> None:
        """Drain each player's queue, spending from their time budget."""
        now = time.monotonic()
        now_ms = wire_clock() * 1000.0
        self._respawn_due(now)
        self._think(elapsed)
        if len(self.players) > 1:
            for player in self.players.values():
                player.faced_opponents = True

        for player in self.players.values():
            player.budget = min(
                BUDGET_CEILING, player.budget + elapsed * BUDGET_EARN_RATE
            )
            while player.queue:
                command = player.queue[0]
                dt = min(max(command.dt, 0.0), physics.MAX_STEP_DT)
                if dt > player.budget:
                    # Out of credit: leave the command queued and let it run next
                    # tick. Throttling rather than dropping keeps an honest but
                    # stuttering client's movement continuous.
                    break
                player.queue.popleft()
                player.budget -= dt
                player.sim_time += dt
                # Before the angles are applied, so the aim baseline is the last
                # command's. Consumed commands only: a keep-alive that never
                # carries intent never gets here as anything but idle.
                if afk.is_activity(player, command):
                    afk.note_activity(player)
                # View angles are cosmetic on the server but they steer movement,
                # so they are applied before the step, not after.
                player.state.yaw = command.yaw
                player.state.pitch = command.pitch
                if player.alive:
                    frozen = self.mode.movement_frozen(self, player)
                    # Read by `_movement_consequences`: a walk is silent.
                    player.walking = command.walk
                    before = (player.state.x, player.state.y)
                    was_airborne = not player.state.on_ground
                    if frozen:
                        player.state.vel_x = 0.0
                        player.state.vel_y = 0.0
                    if (command.noclip or player.noclip) and (
                        self.settings.practice
                        or self.cheats_enabled
                        or (not getattr(self, "ranked", False) and player.noclip)
                    ):
                        # Authoritative noclip: fly freely along aim vector without collisions
                        # in practice, cheat-enabled, or non-ranked rooms where player.noclip is set.
                        cp = math.cos(command.pitch)
                        fx = math.cos(command.yaw) * cp
                        fy = math.sin(command.yaw) * cp
                        fz = math.sin(command.pitch)
                        sx = -math.sin(command.yaw)
                        sy = math.cos(command.yaw)
                        speed = physics.MOVE_SPEED * 1.8
                        player.state.x += (
                            (fx * command.forward + sx * command.strafe) * speed * dt
                        )
                        player.state.y += (
                            (fy * command.forward + sy * command.strafe) * speed * dt
                        )
                        player.state.z += (
                            (
                                fz * command.forward
                                + (
                                    1.0
                                    if command.jump
                                    else (-1.0 if command.crouch else 0.0)
                                )
                            )
                            * speed
                            * dt
                        )
                        player.state.vel_x = 0.0
                        player.state.vel_y = 0.0
                        player.state.vel_z = 0.0
                        player.state.on_ground = False
                    else:
                        physics.step(
                            self.world,
                            player.state,
                            MoveInput(
                                forward=0.0 if frozen else command.forward,
                                strafe=0.0 if frozen else command.strafe,
                                jump=False
                                if frozen
                                else (command.jump or command.jump_throw),
                                crouch=command.crouch,
                                walk=command.walk,
                                yaw=command.yaw,
                                pitch=command.pitch,
                                dt=dt,
                                seq=command.seq,
                                knife=(player.weapon == 0),
                                knife_boost=self.settings.knife_speed_boost,
                                subtick=command.subtick,
                            ),
                            dt,
                        )
                    self._movement_consequences(player, before, was_airborne, now)
                    self._handle_combat(player, command, now, now_ms)
                self._handle_ping(player, command, now)
                # **Outside the `alive` guard**, unlike combat, and that is the
                # point: what a *dead* player's command is allowed to do is the
                # mode's decision, not this loop's. A buy menu is the case —
                # freeze time is exactly when the next round is decided, and a
                # player waiting to respawn is the one deciding it. Gated here
                # instead, they would press the key and nothing would happen.
                #
                # Still inside the queue drain, so this command's own `dt` has
                # already been spent from the budget and a progress bar accrued
                # from it is bounded by the same clock movement is.
                self.mode.on_command(self, player, command, now)
                # The ack advances even for a dead player's commands: their client
                # is still predicting and still needs to know what was consumed,
                # and a frozen ack makes it replay an ever-growing tail.
                player.ack = command.seq

        self._step_grenades(elapsed, now)
        self._step_pings(now)
        # After the drain, so input consumed this tick has already reset the
        # clock before this tick's idle is added to it.
        self._step_afk(elapsed)
        # After grenades and before the history: a round that ends on this tick
        # has already seen every consequence of the commands in it, and a round
        # reset that teleports everybody happens before the positions those
        # bodies will be rewound to are written down.
        self.mode.tick(self, elapsed, now)
        # Bots hear this tick's noises now, while they still exist: the
        # broadcast empties `noises` before the next tick's `_think` reads it.
        bots.hear(self, elapsed)

        self.history.record(
            now_ms,
            {
                p.id: (p.state.x, p.state.y, p.state.z)
                for p in self.players.values()
                if p.alive
            },
            # Heights too, so a shooter who aimed at a standing head is not told
            # they missed because the target crouched in the meantime.
            {
                p.id: physics.body_height(p.state)
                for p in self.players.values()
                if p.alive
            },
        )

    def _step_afk(self, elapsed: float) -> None:
        """Accrue idle time and queue warnings and removals. See `afk.py`.

        Accrued from the tick's `elapsed` rather than measured against a
        timestamp, which is what makes pausing free: a dead player or a frozen
        round simply adds nothing. The removal itself is the server's to carry
        out (`MatchServer._process_afk`) — it is the layer that knows which
        host's leave path, and which result write, this player belongs to.
        """
        if not self.afk.enabled:
            return
        for player in self.players.values():
            if player.is_bot or player.afk_kicked or not player.alive:
                continue
            if not self.mode.afk_clock_runs(self, player):
                continue
            player.afk_idle += max(0.0, elapsed)
            if not player.afk_warned:
                if player.afk_idle >= self.afk.warn_after:
                    # Clamped to the threshold, so the whole grace window follows
                    # the warning even when a stalled tick jumped past the kick:
                    # nobody is removed without having been told first.
                    player.afk_idle = self.afk.warn_after
                    player.afk_warned = True
                    self.afk_events.append(("warn", player))
            elif player.afk_idle >= self.afk.kick_after:
                player.afk_kicked = True
                self.afk_events.append(("kick", player))

    def afk_kick_in(self, player: MatchPlayer) -> float | None:
        """Seconds until this player is removed, once they have been warned."""
        if not player.afk_warned or not self.afk.enabled:
            return None
        return max(0.0, self.afk.kick_after - player.afk_idle)

    # -- thrown utility -------------------------------------------------------

    def _step_grenades(self, elapsed: float, now: float) -> None:
        """Advance every grenade and zone, and resolve what that produced.

        Ticked on the **room's** clock rather than on any player's simulated time,
        unlike movement and fire rate. That is the right call here and the wrong
        one there: a grenade belongs to nobody once it is thrown, so pacing it by
        its thrower's command stream would freeze it mid-air the moment that
        player's connection stuttered — and stop the fuse with it.
        """
        dt = min(elapsed, physics.MAX_STEP_DT)
        self.now = now

        # Detonations are collected and applied after the walk, not during it:
        # an HE that kills somebody mutates the player table, and a zone created
        # mid-iteration would be stepped in the same tick it was born.
        spent: list[grenades.Grenade] = []
        for nade in self.nades:
            impact = grenades.step_grenade(self.world, nade, dt)
            if nade.fuse <= 0 or (nade.spec.impact and impact):
                nade.detonated = True
                spent.append(nade)
        if spent:
            self.nades = [n for n in self.nades if not n.detonated]
            for nade in spent:
                self._detonate(nade, now)

        if self.zones:
            for zone in self.zones:
                zone.remaining -= dt
                if zone.channels:
                    zone.channels = [c for c in zone.channels if c[4] > now]
                if zone.damage_per_second > 0:
                    self._burn(zone, dt, now)
            self.zones = [z for z in self.zones if z.remaining > 0]

        # The flash fades on the room's clock too, for the same reason: a blinded
        # player who stops sending input must still recover.
        for player in self.players.values():
            player.step_flash(dt)

    def _flash_counts_as_enemy(
        self, nade: grenades.Grenade, player: MatchPlayer
    ) -> bool:
        """Whether a player a flash caught was the thrower's opponent. In a mode
        without teams everybody else is."""
        if not getattr(self.mode, "teams", True) or nade.team < 0:
            return True
        return player.team != nade.team

    def _detonate(self, nade: grenades.Grenade, now: float) -> None:
        """What a grenade does when its fuse runs out.

        Four branches rather than one parameterised effect, because the four
        genuinely resolve differently — see the module docstring in
        `grenades.py`.
        """
        kind = nade.spec.kind
        self.noises.append(
            Noise(
                kind="explosion" if kind == "he" else f"nade_{kind}",
                source=nade.owner,
                x=nade.x,
                y=nade.y,
                z=nade.z,
                loudness=noise.EXPLOSION_LOUDNESS
                if kind == "he"
                else noise.LAND_LOUDNESS,
            )
        )
        self._emit(
            {
                "kind": "detonate",
                "nade": kind,
                "id": nade.id,
                "at": [round(nade.x, 2), round(nade.y, 2), round(nade.z, 2)],
                "radius": nade.spec.radius,
            }
        )

        if kind in ("smoke", "fire"):
            if kind == "smoke":
                # Smoke extinguishes any overlapping fire zones
                for z in self.zones:
                    if z.kind == "fire":
                        dist_sq = (z.x - nade.x) ** 2 + (z.y - nade.y) ** 2
                        if dist_sq <= (nade.spec.radius + z.radius) ** 2:
                            z.remaining = 0.0

            if kind == "fire":
                # Fire detonating inside or overlapping active smoke is extinguished immediately
                in_smoke = any(
                    z.kind == "smoke"
                    and z.cleared_until <= now
                    and ((z.x - nade.x) ** 2 + (z.y - nade.y) ** 2)
                    <= (z.radius + nade.spec.radius) ** 2
                    for z in self.zones
                )
                if in_smoke:
                    return

            if len(self.zones) >= MAX_LIVE_ZONES:
                return
            self._zone_seq += 1
            self.zones.append(
                grenades.Zone(
                    id=f"{self.id}-z{self._zone_seq}",
                    kind=kind,
                    owner=nade.owner,
                    team=nade.team,
                    x=nade.x,
                    y=nade.y,
                    # Lifted off the floor by its own radius, so the cloud is a
                    # ball resting on the ground rather than one half-buried in
                    # it — half a smoke underground is half a smoke.
                    z=nade.z + nade.spec.radius * 0.45,
                    radius=nade.spec.radius,
                    remaining=nade.spec.duration,
                    duration=nade.spec.duration,
                    damage_per_second=nade.spec.damage_per_second,
                    volumetric_nodes=(
                        grenades.generate_volumetric_smoke_nodes(
                            self.world, nade.x, nade.y, nade.z, nade.spec.radius
                        )
                        if kind == "smoke"
                        else []
                    ),
                )
            )
            return

        thrower = self.players.get(nade.owner)
        if kind == "flash":
            enemies = 0
            allies = 0
            longest = 0.0
            for player in self.players.values():
                if not player.alive or player.protected:
                    continue
                effect = grenades.flash_effect(
                    self.world,
                    nade,
                    player.state.x,
                    player.state.y,
                    player.state.z + physics.eye_height(player.state),
                    player.state.yaw,
                    player.state.pitch,
                    self.zones,
                    now,
                )
                # Your own flash blinds you. It is the whole reason a flashbang
                # is a skill rather than a free button, and exempting the thrower
                # would make throwing one into your own doorway strictly correct.
                if not player.apply_flash(effect):
                    continue
                player.pending_flashed.append(
                    {
                        "peak": round(effect.peak, 3),
                        "hold": round(effect.hold, 3),
                        "fade": round(effect.fade, 3),
                    }
                )
                # Only a real blind counts as an assist: a flicker behind
                # somebody's back is not something to congratulate.
                if player.id == nade.owner or effect.peak < 0.9 or effect.hold <= 0:
                    continue
                if self._flash_counts_as_enemy(nade, player):
                    enemies += 1
                else:
                    allies += 1
                longest = max(longest, effect.hold + effect.fade)
            if thrower is not None and (enemies or allies):
                thrower.pending_flash_assists.append(
                    {"enemies": enemies, "allies": allies, "longest": round(longest, 2)}
                )
            return

        # HE. Dispersion clears nearby smoke for 2.5 seconds, matching CS2 mechanic!
        if kind == "he":
            for z in self.zones:
                if z.kind == "smoke":
                    dist_sq = (
                        (z.x - nade.x) ** 2 + (z.y - nade.y) ** 2 + (z.z - nade.z) ** 2
                    )
                    if dist_sq <= (nade.spec.radius + z.radius) ** 2:
                        z.cleared_until = now + 2.5

        # Targets are enemies plus the thrower — friendly fire stays off, as
        # it is for bullets, but a grenade at your own feet is your own fault and
        # the game says so.
        targets: dict[str, tuple[float, float, float]] = {}
        for other in self.players.values():
            if not other.alive or other.protected or other.god:
                continue
            thrower = self.players.get(nade.owner)
            if (
                other.id != nade.owner
                and thrower is not None
                and self.mode.damage_scale(self, thrower, other) <= 0.0
            ):
                continue
            targets[other.id] = (
                other.state.x,
                other.state.y,
                # Centre of mass, not the feet: a grenade level with somebody's
                # ankles on the far side of a low wall would otherwise be traced
                # to a point the wall covers and do nothing.
                other.state.z + physics.body_height(other.state) * 0.5,
            )
        for hit in grenades.resolve_blast(self.world, nade, targets):
            victim = self.players.get(hit.victim)
            if victim is None or not victim.alive:
                continue
            blast_dmg = hit.damage * self.settings.nade_damage_scale
            if thrower is not None and victim.id != thrower.id:
                airborne = not thrower.state.on_ground
                self._apply_damage(
                    victim,
                    thrower,
                    blast_dmg,
                    False,
                    PseudoWeapon(id=nade.spec.kind, name=nade.spec.kind.upper()),
                    now,
                    airborne=airborne,
                )
            else:
                # Blowing yourself up has no killer to credit, exactly like a
                # fall. Routing it through `_apply_damage` would award you a kill
                # on yourself and put you on your own scoreboard line.
                self._fall_damage(victim, blast_dmg, now)

    def _burn(self, zone: grenades.Zone, dt: float, now: float) -> None:
        """Damage over time from a fire, for anybody standing in it."""
        owner = self.players.get(zone.owner)
        for player in self.players.values():
            if not player.alive or player.protected or player.god:
                continue
            if (
                player.id != zone.owner
                and owner is not None
                and self.mode.damage_scale(self, owner, player) <= 0.0
            ):
                continue
            # Feet, not centre: fire is on the floor, and testing a body's middle
            # would let a player wade through the edge of one untouched.
            if not zone.contains(player.state.x, player.state.y, player.state.z + 0.5):
                continue
            amount = zone.damage_per_second * dt * self.settings.nade_damage_scale
            if owner is not None and player.id != owner.id:
                airborne = not owner.state.on_ground
                self._apply_damage(
                    player,
                    owner,
                    amount,
                    False,
                    PseudoWeapon(id="molotov", name="MOLOTOV"),
                    now,
                    airborne=airborne,
                )
            else:
                self._fall_damage(player, amount, now)

    # -- what the radar is allowed to show ------------------------------------

    def spotted_by(self, viewer: MatchPlayer) -> list[str]:
        """Which enemies this player's team can currently see.

        The radar shows teammates unconditionally — that is a radio, and every
        team shooter works that way — but an enemy has to be **seen** by somebody
        on your side. Resolved here rather than in the browser because only the
        server holds the thing the answer depends on: the level's geometry, and
        the smoke standing in it.

        Three conditions, and each is a counter a player can actually use:

        - **Range.** Beyond `SPOT_RANGE` nobody is spotting anybody.
        - **Facing.** A teammate has to be looking roughly at them, so walking
          past somebody with your back turned does not paint them for the team.
        - **Sight.** A wall stops it, and so does a smoke — which is most of the
          reason to throw one, and would be worth nothing if the cloud blocked
          eyes but not the minimap.

        Note this is a **fairness** rule, not an anti-cheat one, and it is worth
        being honest about which: the shared rows already carry every player's
        position, because the renderer needs them the instant somebody steps into
        view. A modified client could always draw a full radar. What this buys is
        that the radar the game ships shows the same thing to everyone, and that
        a smoke does the same job on it that it does on screen.

        **It is a team's answer, not a player's** — see `spotted_for_team`, which
        is where the work happens and why it is not done here.
        """
        return self.spotted_for_team(viewer.team)

    def spotted_for_team(self, team: int) -> list[str]:
        """The radar for one whole team.

        This is the real signature of the question. `spotted_by` reads its viewer
        **only** through `viewer.team`: an enemy is painted when *anybody* on your
        side can see them, so every player on a team gets a list that is not
        merely similar but identical. It was nonetheless recomputed per recipient,
        which at sixteen players meant deriving each team's radar eight times per
        tick from the same positions — and each derivation raycasts every ally
        against every living enemy, so it was the dominant cost in the whole
        broadcast path (about two thirds of it, measured).

        `spotted_by_team` computes this once per team per tick and `_broadcast`
        hands the result down, so the per-recipient multiplier is gone.

        The order of the three tests is load-bearing and already right: the range
        check and the facing cone are arithmetic on numbers we already have, and
        both run **before** `raycast_world` walks the level. Moving the raycast
        earlier would not change a single answer and would cost most of what this
        method spends.
        """
        seen: list[str] = []
        # A blind ally paints nothing: a radar fed by somebody staring at a
        # white screen is a wall hack with a delay.
        allies = [
            p
            for p in self.players.values()
            if p.team == team and p.alive and p.flash < grenades.FLASH_BLIND
        ]
        if not allies:
            return seen
        # Hoisted out of the pair loop: an ally's eye does not move between the
        # enemies it is tested against, and this used to be recomputed once per
        # (ally, enemy) pair.
        ally_eyes = [
            (
                ally,
                weapons.eye_position(
                    ally.state.x,
                    ally.state.y,
                    ally.state.z,
                    physics.eye_height(ally.state),
                ),
            )
            for ally in allies
        ]
        for other in self.players.values():
            if other.team == team or not other.alive:
                continue
            target = weapons.eye_position(
                other.state.x,
                other.state.y,
                other.state.z,
                physics.eye_height(other.state),
            )
            for ally, eye in ally_eyes:
                dx = target[0] - eye[0]
                dy = target[1] - eye[1]
                dz = target[2] - eye[2]
                distance = math.sqrt(dx * dx + dy * dy + dz * dz)
                if distance > SPOT_RANGE:
                    continue
                if distance > 0.1:
                    bearing = math.atan2(dy, dx)
                    delta = abs(
                        (bearing - ally.state.yaw + math.pi) % (2 * math.pi) - math.pi
                    )
                    if delta > SPOT_FOV:
                        continue
                    direction = (dx / distance, dy / distance, dz / distance)
                    reach = weapons.raycast_world(self.world, eye, direction, distance)
                    if reach < distance - 0.5:
                        continue
                if self.smoked(eye, target):
                    continue
                seen.append(other.id)
                break
        return seen

    def spotted_by_team(self) -> dict[int, list[str]]:
        """Every team's radar for this tick, each computed once.

        Built by `_broadcast` and passed to `private_view_for`, the same shape as
        `rows` and `shared_view` — an explicit "compute once, hand it down" rather
        than a cache inside `spotted_for_team` keyed on the tick number. A cache
        would have to answer when it goes stale, and the honest answer is
        "whenever a position changes", which is not something a tick counter
        knows: `simulate` moves everybody *within* one tick value, and a test that
        broadcasts twice without advancing the tick would silently be served the
        first answer.

        Only teams that actually have players get an entry. A team with nobody on
        it has no radar to compute, and `private_view_for` falls back rather than
        assuming a key exists.
        """
        return {
            team: self.spotted_for_team(team)
            for team in {p.team for p in self.players.values()}
        }

    # -- what the radar is allowed to show from gunfire ------------------------

    def _record_heard_shot(self, player: MatchPlayer, loudness: float) -> None:
        """Remember an unsuppressed shot for the other side's radar.

        One entry per shooter: a rifle at 700 rpm is one dot that keeps being
        refreshed, not a trail of them.
        """
        self.heard_shots = [s for s in self.heard_shots if s.shooter != player.id]
        self.heard_shots.append(
            HeardShot(
                shooter=player.id,
                team=player.team,
                x=player.state.x,
                y=player.state.y,
                z=player.state.z,
                loudness=loudness,
                at=time.monotonic(),
            )
        )

    def side_of(self, player: MatchPlayer) -> Any:
        """The key a side's shared radar is filed under.

        The team, when there are teams. In a free-for-all each player is their
        own side, so the key is their id: a team number there would hand one
        player's ears to everybody who happens to share the default team.
        """
        if getattr(self.mode, "teams", True) and player.team >= 0:
            return player.team
        return player.id

    def heard_by_side(self, now: float | None = None) -> dict[Any, list[dict]]:
        """Every side's gunfire radar for this tick, each computed once.

        A shot reaches a side when it came from somebody not on it **and** a
        living member of that side could actually hear it: `noise.hear`, the same
        falloff and the same wall muffle the audio uses. So a shot across the map
        that nobody on your team heard paints nothing, and one through a wall
        still does, because a wall muffles rather than mutes.

        What goes on the wire is the **origin** and the age, never a live
        position. See `HEARD_SECONDS` for why the dot does not follow the shooter.
        """
        now = time.monotonic() if now is None else now
        self.heard_shots = [s for s in self.heard_shots if now - s.at < HEARD_SECONDS]
        sides = {self.side_of(p) for p in self.players.values()}
        if not self.heard_shots:
            return {side: [] for side in sides}
        ears: dict[Any, list[tuple[float, float, float]]] = {}
        for p in self.players.values():
            if not p.alive:
                continue
            ears.setdefault(self.side_of(p), []).append(
                weapons.eye_position(
                    p.state.x, p.state.y, p.state.z, physics.eye_height(p.state)
                )
            )
        shooter_side = {
            s.shooter: (
                self.side_of(self.players[s.shooter])
                if s.shooter in self.players
                else s.team
            )
            for s in self.heard_shots
        }
        out: dict[Any, list[dict]] = {}
        for side in sides:
            rows: list[dict] = []
            for shot in self.heard_shots:
                if shooter_side[shot.shooter] == side:
                    continue
                sound = Noise(
                    kind="shot",
                    source=shot.shooter,
                    x=shot.x,
                    y=shot.y,
                    z=shot.z,
                    loudness=shot.loudness,
                )
                if not any(
                    noise.hear(self.world, ear, sound) for ear in ears.get(side, [])
                ):
                    continue
                rows.append(
                    {
                        "id": shot.shooter,
                        "x": round(shot.x, 2),
                        "y": round(shot.y, 2),
                        "age": round(now - shot.at, 2),
                    }
                )
            out[side] = rows
        return out

    def smoked(
        self, a: tuple[float, float, float], b: tuple[float, float, float]
    ) -> bool:
        """Whether a smoke stands between two points.

        Public because it is not only the renderer's business: the bots' vision
        and the radar both have to ask, or a cloud would be something only humans
        respect. See `grenades.sight_blocked_by`.
        """
        return grenades.sight_blocked_by(self.zones, a, b, now=self.now)

    # -- movement consequences ----------------------------------------------

    def _movement_consequences(
        self,
        player: MatchPlayer,
        before: tuple[float, float],
        was_airborne: bool,
        now: float,
    ) -> None:
        """Noise, fall damage, and anything the body just ran over.

        The three things a step produces besides a position — what it cost you,
        and what it got you.

        Driven from the step that produced it rather than from a timer, so both are
        a function of the same simulated motion the position came from. That is
        also what makes them replay-safe: `fall_speed` is an output of one step,
        and a command simulated once produces its landing once.
        """
        state = player.state

        # Footsteps, by distance covered rather than by time. Crouching makes none
        # at all — which is the whole reason the crouch speed penalty is a trade —
        # and nor does walking, CS's silent move.
        travelled = math.hypot(state.x - before[0], state.y - before[1])
        if state.on_ground and state.crouch <= 0.5 and not player.walking:
            player.stride += travelled
            if player.stride >= noise.STRIDE_DISTANCE:
                player.stride = 0.0
                self._noise(player, "step", noise.STRIDE_LOUDNESS)
        else:
            # Airborne or crouched: no stride accumulates. Reset rather than bank
            # it, or a player could crouch-walk a long way and then pay for all of
            # it with one loud step on standing up.
            player.stride = 0.0

        if was_airborne and state.on_ground:
            # A landing is louder the harder it was, and a hard one hurts. Both
            # are the price of the shoot-jump: vertical travel is available, and
            # it announces you and costs health.
            impact = state.fall_speed
            loudness = noise.LAND_LOUDNESS * min(
                1.0, 0.45 + impact / (physics.JUMP_SPEED * 2)
            )
            self._noise(player, "land", loudness)
            damage = physics.fall_damage(impact)
            if damage > 0:
                self._fall_damage(player, damage, now)
        elif not was_airborne and not state.on_ground and state.vel_z > 0:
            self._noise(player, "jump", noise.JUMP_LOUDNESS)

        # Breaking the surface, in either direction: getting out is as loud as
        # getting in, and a swimmer who could climb out silently would make water
        # a free flank rather than a trade.
        wet = physics.in_water(self.world, state)
        if wet != player.was_wet:
            player.was_wet = wet
            self._noise(player, "splash", noise.SPLASH_LOUDNESS)

        # Items last, and only if the landing did not kill them: a health pack
        # under a lethal drop is not a rescue, and handing one to a corpse would
        # also take it off the map for everybody else.
        if player.alive:
            self._collect(player)

    def _collect(self, player: MatchPlayer) -> None:
        """Take anything this body is standing on, and tell the right people.

        The split is the same one health and ammo already follow: **what it gave
        you is private** and rides in your own envelope, while **the item being
        gone is public** — it disappears off a map everyone can see, so hiding it
        would only mean drawing something that is not there.

        A pickup is also audible. It is not free map control: standing on the
        armour tells anyone nearby roughly where you are, which is what makes
        contesting a spawn a decision rather than a formality.
        """
        for taken in self.items.collect(player):
            if len(player.pending_pickups) < MAX_PENDING_HITS:
                player.pending_pickups.append(taken.to_dict())
            self._emit({"kind": "pickup", "item": taken.item, "what": taken.kind})
            self._noise(player, "pickup", noise.PICKUP_LOUDNESS)

    def _noise(
        self,
        player: MatchPlayer | None,
        kind: str,
        loudness: float,
        weapon: str = "",
        at: tuple[float, float, float] | None = None,
    ) -> None:
        if len(self.noises) >= MAX_NOISE_PER_TICK:
            return
        if at is not None:
            nx, ny, nz = at
            src_id = player.id if player is not None else ""
        elif player is not None:
            nx, ny, nz = player.state.x, player.state.y, player.state.z
            src_id = player.id
        else:
            return
        self.noises.append(
            Noise(
                kind=kind,
                source=src_id,
                x=nx,
                y=ny,
                z=nz,
                loudness=loudness,
                weapon=weapon,
                source_team=player.team if player is not None else -1,
            )
        )

    def _fall_damage(self, player: MatchPlayer, amount: float, now: float) -> None:
        """Damage with nobody to credit it to.

        Kept apart from `_apply_damage` because that one needs an attacker for the
        killfeed, the hitmarker and the score — and a fall has none of those. A
        death here is a death with no kill, which is exactly right.
        """
        if player.god:
            return
        player.health -= amount
        player.last_fall = amount
        if player.health > 0:
            self._noise(player, "hurt", noise.HURT_LOUDNESS)
            return
        player.health = 0
        player.alive = False
        player.deaths += 1
        player.respawn_at = now + self.mode.respawn_delay(self, player)
        player.queue.clear()
        self.mode.on_death(self, player)
        self._noise(player, "die", noise.DIE_LOUDNESS)
        self._emit(
            {
                "kind": "kill",
                "victim": player.id,
                "victimName": player.name,
                # No killer: an empty id is what the feed reads as "the map did it".
                "killer": "",
                "killerName": "",
                "weapon": "fall",
                "head": False,
                "nutshot": False,
                "smoke": False,
                "airborne": False,
                "wallbang": False,
                "noscope": False,
                "blind": False,
                "killerTeam": -1,
                "victimTeam": player.team,
            }
        )

    def _think(self, elapsed: float) -> None:
        """Let every bot produce this tick's input.

        Bots enqueue through `enqueue` like anyone else, so they are validated,
        budgeted and simulated by the same code as a browser — there is exactly
        one simulation, and a bot cannot do anything a player could not.
        """
        if self.bots_frozen:
            # `server.bots.freeze`: no input at all, so a bot stands where it is
            # and does not turn, aim or fire. It is still a body that can be shot.
            return
        for player in self.players.values():
            if player.brain is None:
                continue
            try:
                command = player.brain.think(self, player, elapsed)
            except Exception:
                logger.exception("hassault bot %s failed to think", player.name)
                continue
            if command is not None:
                self.enqueue(player, command)

    def _respawn_due(self, now: float) -> None:
        for player in self.players.values():
            if not player.alive and now >= player.respawn_at:
                # The timer expiring is a *necessary* condition, not a sufficient
                # one. A round-based mode holds the dead out until the next
                # round, and expresses that as one predicate here rather than by
                # pushing `respawn_at` into the future — which would work and
                # would make "when does this player come back" a number nothing
                # owns.
                if not self.mode.may_respawn(self, player, now):
                    continue
                self.respawn(player)
                self._emit({"kind": "spawn", "id": player.id})

    # -- combat -------------------------------------------------------------

    def _handle_combat(
        self, player: MatchPlayer, command: Command, now: float, now_ms: float
    ) -> None:
        if command.attachments is not None:
            player.attachments = command.attachments
        if (
            command.weapon >= 0
            and command.weapon != player.weapon
            and command.weapon < len(weapons.WEAPONS)
            and self.mode.holds(self, player, command.weapon)
        ):
            player.weapon = max(0, min(len(weapons.WEAPONS) - 1, command.weapon))
            # Switching cancels a reload rather than queueing behind it: that is
            # what every player expects the switch to be *for*.
            player.reload_until = -999.0
            player.reloading_empty = False
            # And it puts you back at the top of the pattern. Carrying a spray
            # index across a switch would mean a weapon you just drew firing from
            # halfway down someone else's recoil curve.
            player.spray_index = 0
            # Combat Arms "QQ" quick-switch rechamber cancel for sniper
            w = weapons.weapon_at(player.weapon)
            if w.bolt_action and player.sim_time - player.last_fire_at >= 0.50:
                player.last_fire_at = player.sim_time - w.interval
        # Every frame, not only on the next trigger pull. Resolving it lazily
        # deadlocks anyone who reloads and then waits — including every bot, which
        # stops firing precisely because it is empty.
        self._finish_reload(player)
        if command.reload:
            self._begin_reload(player)
        if command.fire:
            self._fire(player, command, now, now_ms)
        if command.throw or command.jump_throw:
            self._throw(player, command)

    def _throw(self, player: MatchPlayer, command: Command) -> None:
        """Put a grenade in the air, if this player has one and is allowed to.

        The checks are all here rather than trusted from the client for the usual
        reason — a client that decides whether it has a grenade left has infinite
        grenades — but note the *rate* check in particular: `throw` is a flag on
        a movement command, so a client sending 120 commands a second would throw
        120 grenades in a second without it.
        """
        slot = command.nade
        spec = grenades.spec_at(slot)
        if spec is None:
            return
        cooldown = (
            PRACTICE_THROW_COOLDOWN if self.settings.infinite_nades else THROW_COOLDOWN
        )
        if player.sim_time - player.last_throw_at < cooldown:
            return
        if len(self.nades) >= MAX_LIVE_GRENADES:
            return
        if not self.settings.infinite_nades and not player.nades.take(slot):
            return
        player.last_throw_at = player.sim_time
        # Throwing forfeits spawn protection, exactly as firing does: a grenade
        # from inside a shield is the same three-second licence.
        player.protected_until = 0.0

        state = player.state
        origin = grenades.throw_origin(
            state.x,
            state.y,
            state.z + physics.eye_height(state),
            command.yaw,
            command.pitch,
        )
        velocity = grenades.throw_velocity(
            command.yaw,
            command.pitch,
            command.lob,
            (state.vel_x, state.vel_y, state.vel_z),
            power=command.throw_power,
        )
        player.last_throw = {
            "slot": slot,
            "origin": origin,
            "velocity": velocity,
            "yaw": command.yaw,
            "pitch": command.pitch,
            "lob": command.lob,
            "power": command.throw_power,
            "jump_throw": command.jump_throw,
        }
        self._spawn_grenade(player, spec, origin, velocity)

    def _spawn_grenade(
        self,
        player: MatchPlayer,
        spec: grenades.GrenadeSpec,
        origin: tuple[float, float, float],
        velocity: tuple[float, float, float],
    ) -> None:
        self._nade_seq += 1
        nade_id = f"{self.id}-n{self._nade_seq}"
        self.nades.append(
            grenades.Grenade(
                id=nade_id,
                spec=spec,
                owner=player.id,
                team=player.team,
                x=origin[0],
                y=origin[1],
                z=origin[2],
                vx=velocity[0],
                vy=velocity[1],
                vz=velocity[2],
                fuse=spec.fuse,
            )
        )
        self._noise(player, "throw", noise.JUMP_LOUDNESS * 0.8)
        if self.settings.practice or self.settings.grenade_trajectory:
            sim = grenades.simulate_throw_path(self.world, origin, velocity, spec)
            self._emit(
                {
                    "kind": "nade_throw",
                    "id": nade_id,
                    "owner": player.id,
                    "nadeKind": spec.kind,
                    "origin": [
                        round(origin[0], 2),
                        round(origin[1], 2),
                        round(origin[2], 2),
                    ],
                    "land": [
                        round(sim.end_pos[0], 2),
                        round(sim.end_pos[1], 2),
                        round(sim.end_pos[2], 2),
                    ],
                    "bounces": [
                        {
                            "x": round(b.x, 2),
                            "y": round(b.y, 2),
                            "z": round(b.z, 2),
                            "kind": b.kind,
                        }
                        for b in sim.bounces
                    ],
                }
            )

    def rethrow_last(self, player: MatchPlayer) -> bool:
        """Re-throw `player`'s last recorded grenade from its exact origin and velocity."""
        rec = player.last_throw
        if rec is None:
            return False
        spec = grenades.spec_at(int(rec["slot"]))
        if spec is None or len(self.nades) >= MAX_LIVE_GRENADES:
            return False
        self._spawn_grenade(player, spec, rec["origin"], rec["velocity"])
        return True

    def clear_utility(self) -> int:
        """Clear all active flying grenades and smoke/fire zones in the room."""
        cleared = len(self.nades) + len(self.zones)
        self.nades.clear()
        self.zones.clear()
        return cleared

    def _handle_ping(self, player: MatchPlayer, command: Command, now: float) -> None:
        """Process a tactical ping / callout from player command.

        Rate-limited to 0.8s between pings; capped at 3 active pings per player.
        Private to teammates (or owner in FFA).
        """
        if command.ping is None:
            return
        if now - player.last_ping_at < 0.8:
            return

        # Cap active pings per player to 3 (drop oldest if exceeded)
        player_pings = [p for p in self.pings if p.owner == player.id]
        if len(player_pings) >= 3:
            oldest = min(player_pings, key=lambda p: p.created)
            try:
                self.pings.remove(oldest)
            except ValueError:
                pass

        px, py, pz, kind = command.ping
        player.last_ping_at = now
        self._ping_seq += 1
        ping_id = f"{self.id}-p{self._ping_seq}"
        self.pings.append(
            Ping(
                id=ping_id,
                owner=player.id,
                owner_name=player.name,
                team=player.team,
                kind=kind,
                x=px,
                y=py,
                z=pz,
                created=now,
                ttl=5.0,
            )
        )

    def _step_pings(self, now: float) -> None:
        """Prune tactical pings whose TTL has expired."""
        if not self.pings:
            return
        self.pings = [p for p in self.pings if (now - p.created) < p.ttl]

    def _begin_reload(self, player: MatchPlayer) -> None:
        weapon = weapons.weapon_at(player.weapon)
        if weapon.mag <= 0 or player.sim_time < player.reload_until:
            return
        if player.ammo.get(player.weapon, 0) >= weapon.mag:
            return
        if player.reserve.get(player.weapon, 0) == 0:
            return
        is_empty = player.ammo.get(player.weapon, 0) == 0
        reload_duration = weapon.reload_time * 1.25 if is_empty else weapon.reload_time
        player.reload_until = player.sim_time + reload_duration
        player.reloading_empty = is_empty
        # A magazine change is the end of a burst by definition.
        player.spray_index = 0

    def _finish_reload(self, player: MatchPlayer) -> None:
        """Move rounds from the reserve into the magazine, if a reload has run
        its course.

        Driven from `_handle_combat`, so it lands on the first command after the
        reload's simulated time is up rather than on a timer of its own — a
        player's ammo only advances when their own input does, which is the same
        rule the rest of the simulation follows.
        """
        weapon = weapons.weapon_at(player.weapon)
        if weapon.mag <= 0 or player.reload_until <= -900:
            return
        if player.sim_time < player.reload_until:
            return
        player.reload_until = -999.0
        player.reloading_empty = False
        have = player.ammo.get(player.weapon, 0)
        want = weapon.mag - have
        pool = player.reserve.get(player.weapon, -1)
        if pool < 0:
            player.ammo[player.weapon] = weapon.mag
            return
        taken = min(want, pool)
        player.ammo[player.weapon] = have + taken
        player.reserve[player.weapon] = pool - taken

    def _fire(
        self, player: MatchPlayer, command: Command, now: float, now_ms: float
    ) -> None:
        weapon = weapons.weapon_at(player.weapon)
        if player.sim_time < player.reload_until:
            return
        is_knife = getattr(weapon, "id", "") == "knife"
        fire_interval = (
            (0.75 if command.alt_fire else 0.32) if is_knife else weapon.interval
        )
        if player.sim_time - player.last_fire_at < fire_interval:
            return
        if weapon.mag > 0 and not self.settings.infinite_ammo:
            if player.ammo.get(player.weapon, 0) <= 0:
                # Out: start the reload rather than doing nothing, so holding the
                # trigger through an empty magazine behaves the way it does in
                # every other shooter.
                self._begin_reload(player)
                return
            player.ammo[player.weapon] -= 1
        # **Read before `last_fire_at` moves**, because the gap being measured is
        # the one that just ended.
        #
        # `player.sim_time`, never `time.monotonic()`. Commands arrive in batches
        # — `simulate` drains a whole queue per tick — so a wall-clock gate would
        # disagree with the fire-rate check above about how much time passed
        # inside one tick and pin every shot at pattern index 0. `last_throw_at`
        # documents the identical reasoning for grenades.
        since_last_shot = player.sim_time - player.last_fire_at
        if since_last_shot > weapon.spray_reset:
            player.spray_index = 0
        player.last_fire_at = player.sim_time
        # Shooting forfeits spawn protection. Otherwise it is not protection, it
        # is a three-second licence.
        player.protected_until = 0.0

        crouching = player.state.crouch > 0.5
        # From the *current* eye, which crouching lowers — a crouched player whose
        # shots left from standing height would be firing through their own cover.
        origin = weapons.eye_position(
            player.state.x,
            player.state.y,
            player.state.z,
            physics.eye_height(player.state),
        )
        # The recoil pattern, applied **in view angles** so the number added here
        # is bit-for-bit the number the client adds to its camera. Anything else
        # and the crosshair drifts away from where the bullets go, which is the
        # one thing a learnable pattern cannot survive.
        spray_off = weapons.spray_offset(weapon, player.spray_index)
        if self.settings.recoil_scale != 1.0:
            spray_off = (
                spray_off[0] * self.settings.recoil_scale,
                spray_off[1] * self.settings.recoil_scale,
            )
        aim_yaw, aim_pitch = weapons.apply_spray(
            command.yaw,
            command.pitch,
            spray_off,
        )
        direction = weapons.aim_vector(aim_yaw, aim_pitch)

        rewind_to = self.history.clamp(command.view_t, now_ms)
        rewound = self.history.rewind(rewind_to)
        rewound_heights = self.history.rewind_heights(rewind_to)
        targets: dict[str, tuple[float, float, float]] = {}
        heights: dict[str, float] = {}
        for other in self.players.values():
            if other.id == player.id or not other.alive or other.protected:
                continue
            # Whether this is even a legal target is the mode's call. Asked as
            # `> 0` here because `weapons.resolve_shot` is pure geometry and
            # expects the caller to have filtered; `_apply_damage` multiplies by
            # the same number. One rule, two call shapes.
            if self.mode.damage_scale(self, player, other) <= 0.0:
                continue
            live = (other.state.x, other.state.y, other.state.z)
            targets[other.id] = (
                rewound.get(other.id, live) if rewound is not None else live
            )
            heights[other.id] = rewound_heights.get(
                other.id, physics.body_height(other.state)
            )

        pen = weapon.penetration
        result = weapons.resolve_shot(
            self.world,
            weapon,
            origin,
            direction,
            targets,
            self.rng,
            # The accuracy model: the residual cone (scope and pattern applied),
            # then first-shot, crouch, movement, air and bloom, all from this
            # server's own state after the step that carried the shot.
            spread=weapons.shot_cone(
                weapon,
                weapons.ShotContext(
                    speed=math.hypot(player.state.vel_x, player.state.vel_y),
                    airborne=not player.state.on_ground,
                    crouch=player.state.crouch,
                    scoped=command.scoped,
                    since_last_shot=since_last_shot,
                ),
            ),
            rewound_ms=max(0.0, now_ms - rewind_to),
            heights=heights,
            penetration=pen,
        )

        # Recoil shoves the shooter, opposite their aim — AC's `attackphysics`, and
        # the whole of shoot-jumping. Applied here, after the step, which is the
        # order the client's `Predictor` replays it in.
        # The **commanded** angles, not the sprayed ones: the shove is about
        # where the player was pointing, and threading a recoil offset into it
        # would make the shoot-jump drift as a burst went on.
        kick = weapons.kick_vector(
            weapon,
            command.yaw,
            command.pitch,
            crouching,
            airborne=not player.state.on_ground,
        )
        if self.settings.recoil_push > 0.0:
            dx, dy, dz = weapons.aim_vector(command.yaw, command.pitch)
            push = self.settings.recoil_push * (
                weapons.CROUCH_KICK_SCALE if crouching else 1.0
            )
            kick = (kick[0] - dx * push, kick[1] - dy * push, kick[2] - dz * push)
        if kick != (0.0, 0.0, 0.0):
            physics.apply_impulse(player.state, *kick)

        # Firing is the loudest thing you can do, and it is the reason a silenced
        # approach ends the moment you take the shot.
        # The weapon rides along so the listener hears *which* gun: a shot's
        # loudness already comes from the weapon, and its voice does too.
        # A suppressor shortens how far the shot carries, and takes it off the
        # other side's radar entirely, which is the trade the attachment exists
        # for in every shooter that has one.
        noise_mult = weapons.noise_mult_for(player.attachments, weapon)
        loudness = noise.shot_loudness(weapon) * noise_mult
        self._noise(player, "shot", loudness, weapon.id)
        player.last_fire_time = time.monotonic()
        if noise_mult >= 1.0 and not is_knife:
            self._record_heard_shot(player, loudness)

        # Advanced only for a shot that actually went out — every early return
        # above is a trigger pull that produced nothing, and counting those would
        # walk the pattern for a player who never fired.
        player.spray_index += 1

        # CS2 bullet smoke channels: high-velocity bullets carve visibility tunnels through smoke
        if not is_knife and self.zones:
            for end in result.endpoints:
                for z in self.zones:
                    if z.kind == "smoke":
                        vx = end[0] - origin[0]
                        vy = end[1] - origin[1]
                        vz = end[2] - origin[2]
                        seg_sq = vx * vx + vy * vy + vz * vz
                        if seg_sq > 1e-6:
                            wx = z.x - origin[0]
                            wy = z.y - origin[1]
                            wz = z.z - origin[2]
                            t = max(
                                0.0, min(1.0, (wx * vx + wy * vy + wz * vz) / seg_sq)
                            )
                            cx = origin[0] + t * vx
                            cy = origin[1] + t * vy
                            cz = origin[2] + t * vz
                            if (cx - z.x) ** 2 + (cy - z.y) ** 2 + (
                                cz - z.z
                            ) ** 2 <= z.radius**2:
                                z.channels.append((cx, cy, cz, 1.2, now + 0.8))
                                if len(z.channels) > 8:
                                    z.channels.pop(0)

        for hit in result.hits:
            victim = self.players.get(hit.victim)
            if victim is None or not victim.alive:
                continue
            nutshot = getattr(hit, "nutshot", False)
            wallbang = getattr(hit, "wallbang", False)
            shot_origin = result.origin
            victim_pos = (victim.state.x, victim.state.y, victim.state.z + 0.8)
            through_smoke = any(
                z.kind == "smoke"
                and _segment_intersects_zone(shot_origin, victim_pos, z)
                for z in self.zones
            )
            airborne = not player.state.on_ground
            noscope = bool(getattr(weapon, "zoom_levels", ())) and command.scoped == 0
            blind = player.flash > 0.15
            hit_damage = hit.damage
            backstab = False
            if is_knife:
                if command.alt_fire:
                    # Heavy stab: check if victim is hit from rear hemisphere
                    dot_facing = math.cos(command.yaw - victim.state.yaw)
                    dx = victim.state.x - player.state.x
                    dy = victim.state.y - player.state.y
                    dot_pos = math.cos(command.yaw) * dx + math.sin(command.yaw) * dy
                    if dot_facing > 0.40 and dot_pos > 0:
                        backstab = True
                        hit_damage = 150.0
                    else:
                        hit_damage = 70.0
                else:
                    hit_damage = 45.0

            self._apply_damage(
                victim,
                player,
                hit_damage,
                hit.head,
                weapon,
                now,
                nutshot=nutshot,
                through_smoke=through_smoke,
                airborne=airborne,
                wallbang=wallbang,
                noscope=noscope,
                blind=blind,
                backstab=backstab,
                hit_zone=getattr(hit, "hit_zone", "head" if hit.head else "chest"),
            )

        shot_fx: dict[str, Any] = {
            "kind": "shot",
            "id": player.id,
            "weapon": player.weapon,
            "origin": [round(v, 2) for v in result.origin],
            "ends": [[round(v, 2) for v in end] for end in result.endpoints],
            # Which surface each pellet stopped against, parallel to `ends`.
            # One small integer per pellet — a shotgun costs eight, against
            # the twenty-four floats `ends` already carries — and it is the
            # only thing that lets a client orient a bullet mark without
            # re-deriving the world ray it would then have to agree with.
            "faces": list(result.faces),
            # Kept for the clients that read it, but the per-pellet `faces`
            # is strictly better: a shotgun with one pellet in a body and
            # seven in a wall is `hit: true` and used to lose all its wall
            # debris.
            "hit": bool(result.hits),
            "alt": bool(command.alt_fire),
        }
        if result.exits:
            shot_fx["exits"] = [[round(v, 2) for v in pt] for pt in result.exits]
            shot_fx["exitFaces"] = list(result.exit_faces)
        if noise_mult < 1.0 and not is_knife:
            shot_fx["suppressed"] = True
        self._emit(shot_fx)

    def _apply_damage(
        self,
        victim: MatchPlayer,
        attacker: MatchPlayer,
        amount: float,
        head: bool,
        weapon: weapons.Weapon | Any,
        now: float,
        nutshot: bool = False,
        through_smoke: bool = False,
        airborne: bool = False,
        wallbang: bool = False,
        noscope: bool = False,
        blind: bool = False,
        backstab: bool = False,
        hit_zone: str = "chest",
    ) -> None:
        if victim.god:
            return
        # The mode's say on this pairing, and it must be applied to the *amount*
        # as well as used as the filter the three damage sites ask it for.
        #
        # Gating who can be hit without scaling what lands is the half-fix that
        # looks complete: a mode returning 0.0 behaves correctly (nobody is a
        # candidate), so friendly fire being off keeps working and the omission
        # only shows up as a mode asking for *partial* friendly fire and getting
        # all of it. Applied before armour, because armour absorbs a fraction of
        # what actually arrives.
        amount *= self.mode.damage_scale(self, attacker, victim)
        amount *= self.settings.damage_scale
        if amount <= 0.0:
            return

        zone = "head" if head else hit_zone
        # Armour next: legs are unarmored, headshots require a helmet, and
        # torso hits spend vest protection point for point on what they absorb.
        absorbed = 0.0
        armoured_hit = False
        if zone == "legs":
            armoured_hit = False
        elif zone == "head":
            armoured_hit = victim.has_helmet and victim.armour > 0
        else:
            armoured_hit = victim.armour > 0

        if armoured_hit:
            # Some rounds ignore part of a vest (`Weapon.armor_pen`).
            pen = getattr(weapon, "armor_pen", 0.0)
            absorbed = min(victim.armour, amount * weapons.ARMOUR_ABSORB * (1.0 - pen))
            victim.armour -= absorbed
            amount -= absorbed

        dink = bool(head and absorbed > 0.0)
        if dink:
            self._noise(victim, "dink", noise.DINK_LOUDNESS)

        # Before the subtraction: what actually landed is capped by what was
        # left, and reading it afterwards would count the overkill too.
        landed = min(amount, max(0.0, victim.health))
        attacker.damage_dealt += landed
        victim.health -= amount
        if landed > 0 and attacker.id != victim.id:
            victim.recent_damagers.append(
                (attacker.id, attacker.name, attacker.team, landed, now)
            )
            given_row = attacker.life_given.get(victim.id)
            if given_row is None:
                attacker.life_given[victim.id] = [
                    victim.name,
                    landed,
                    1,
                    1 if head else 0,
                ]
            else:
                given_row[0] = victim.name
                given_row[1] += landed
                given_row[2] += 1
                if head:
                    given_row[3] += 1
            taken_row = victim.life_taken.get(attacker.id)
            if taken_row is None:
                victim.life_taken[attacker.id] = [
                    attacker.name,
                    landed,
                    1,
                    1 if head else 0,
                ]
            else:
                taken_row[0] = attacker.name
                taken_row[1] += landed
                taken_row[2] += 1
                if head:
                    taken_row[3] += 1
        killed = victim.health <= 0
        if len(attacker.pending_hits) < MAX_PENDING_HITS:
            hit = {
                "victim": victim.id,
                "damage": round(amount),
                "head": head,
                "killed": killed,
            }
            if wallbang:
                hit["wallbang"] = True
            if absorbed:
                # The shooter is told armour ate some of it, but never how much
                # is left: "that one hit a vest" is feedback about the shot they
                # just took, while the remaining total is the victim's business.
                hit["armour"] = True
            if dink:
                hit["dink"] = True
            attacker.pending_hits.append(hit)

        # Aim-punch: strong flinch when struck unarmored (or unhelmeted in the
        # head), damped by ~92% when protected by Kevlar/Helmet.
        if not killed and landed > 0:
            if armoured_hit:
                punch = 0.005
            elif head:
                punch = 0.065
            else:
                punch = 0.045
            victim.pending_aim_punch = max(victim.pending_aim_punch, punch)

            # Hit tagging: damp victim horizontal velocity on bullet/melee impact
            # while leaving unhit movement (bhops, air-strafe, shoot-jump) intact.
            if (
                isinstance(weapon, weapons.Weapon)
                and getattr(weapon, "id", "") != "knife"
            ):
                tag = max(0.0, min(0.85, float(getattr(weapon, "tagging", 0.25))))
                victim.state.vel_x *= 1.0 - tag
                victim.state.vel_y *= 1.0 - tag

        # And the other half of the same event: the victim is told which way to
        # turn. A bearing and an amount, resolved here because only the server
        # holds both bodies — see `pending_hurt`, and note there is deliberately
        # no wall test. Being shot *is* the evidence that a shot reached you, so
        # muffling the arrow the way `noise.hear` muffles a footstep would hide
        # the direction of the one thing that already proved it has line of fire.
        if len(victim.pending_hurt) < MAX_PENDING_HITS:
            dx = attacker.state.x - victim.state.x
            dy = attacker.state.y - victim.state.y
            if dx * dx + dy * dy > 1e-12:
                victim.pending_hurt.append(
                    {
                        "bearing": round(math.atan2(dy, dx), 4),
                        "amount": round(amount + absorbed),
                    }
                )

        if not killed:
            return

        victim.health = 0
        victim.alive = False
        victim.deaths += 1
        victim.respawn_at = now + self.mode.respawn_delay(self, victim)
        victim.queue.clear()
        # `kills` is a stat and is credited unconditionally, a team kill
        # included. Whether that team kill *scores* is a different question and
        # the mode answers it below, in what it does to `self.scores`.
        attacker.kills += 1
        if (
            not attacker.is_bot
            and not victim.is_bot
            and attacker.id != victim.id
            and attacker.team != victim.team
        ):
            spec = weapon if isinstance(weapon, weapons.Weapon) else None
            if spec is not None:
                key = f"{weapons.side_of(attacker.team)}:{spec.id}"
                attacker.human_kills[key] = attacker.human_kills.get(key, 0) + 1
        if head:
            attacker.head_kills += 1
        if nutshot:
            attacker.nutshot_kills += 1
        if self._round_kills == 0:
            attacker.first_bloods += 1
        self._round_kills += 1
        self.mode.on_kill(self, victim, attacker, head, weapon)
        self.mode.on_death(self, victim)

        # Determine assist (deal >= 40 damage within the last 6.0s, highest damage wins)
        assister_id = ""
        assister_name = ""
        assister_team = -1
        damage_by_player: dict[str, tuple[str, int, float]] = {}
        cutoff = now - 6.0
        for pid, pname, pteam, dmg, t in victim.recent_damagers:
            if t >= cutoff and pid != attacker.id and pid != victim.id:
                prev = damage_by_player.get(pid)
                prev_dmg = prev[2] if prev else 0.0
                damage_by_player[pid] = (pname, pteam, prev_dmg + dmg)

        eligible = [
            (pid, info) for pid, info in damage_by_player.items() if info[2] >= 40.0
        ]
        if eligible:
            eligible.sort(key=lambda x: x[1][2], reverse=True)
            best_pid, (best_name, best_team, _dmg) = eligible[0]
            assister_id = best_pid
            assister_name = best_name
            assister_team = best_team
            if best_pid in self.players:
                self.players[best_pid].assists += 1

        victim.recent_damagers.clear()

        weapon_id = getattr(weapon, "id", str(weapon))
        kill_payload: dict[str, Any] = {
            "kind": "kill",
            "victim": victim.id,
            "victimName": victim.name,
            "killer": attacker.id,
            "killerName": attacker.name,
            "weapon": weapon_id,
            "head": head,
            "nutshot": nutshot,
            "smoke": through_smoke,
            "airborne": airborne,
            "wallbang": wallbang,
            "noscope": noscope,
            "blind": blind,
            "backstab": backstab,
            "killerTeam": attacker.team,
            "victimTeam": victim.team,
        }
        if assister_id:
            kill_payload["assister"] = assister_id
            kill_payload["assisterName"] = assister_name
            kill_payload["assisterTeam"] = assister_team
        self._emit(kill_payload)

    def _emit(self, effect: dict[str, Any]) -> None:
        if len(self.fx) < MAX_FX_PER_TICK:
            self.fx.append(effect)

    # -- wire ---------------------------------------------------------------

    def shared_view(self) -> dict[str, Any]:
        """The half of the tick that is identical for every recipient.

        Built once per tick by `_broadcast` and handed to each envelope, rather
        than recomputed inside it. It used to be rebuilt per player: every
        grenade and every zone in the room re-serialised sixteen times to produce
        sixteen identical lists.
        """
        return {
            # Public, unlike the noise envelope in `private_view_for`: a grenade
            # in the air and a cloud in a doorway are things everybody can see,
            # and withholding one somebody is looking at would be worse than
            # useless.
            "nades": [n.snapshot() for n in self.nades],
            "zones": [z.snapshot() for z in self.zones],
            # Copied, not aliased: `_broadcast` clears `self.fx` once everyone
            # has been sent their copy, and handing out a reference to a list
            # we are about to empty is the kind of thing that works until
            # someone makes the send path yield before serialising.
            "fx": list(self.fx),
            # Which items are currently gone, by id. The complement of the usual
            # state on purpose: a map with sixty items normally has a handful
            # missing, so this is a few numbers per tick rather than sixty. The
            # placements themselves ride once, with the map.
            "itemsOut": self.items.taken_ids(),
            # The mode's public state — a round clock, a bomb, a flag. One key,
            # and `None` for a mode with nothing to say, so a deathmatch tick is
            # four bytes longer rather than carrying an empty object.
            #
            # **Public** is the operative word and the trap: anything per
            # recipient put in here goes to everybody, and nothing raises, warns
            # or breaks the snapshot template — money would simply be
            # world-readable. Per-recipient mode state belongs in
            # `private_view_for` below.
            "mode": self.mode.shared_state(self),
        }

    def private_view_for(
        self,
        player: MatchPlayer,
        spotted: dict[int, list[str]] | None = None,
        heard: dict[Any, list[dict]] | None = None,
    ) -> dict[str, Any]:
        """The half only this player gets.

        **Drains** their hitmarkers, so this is the flush point and must be
        called exactly once per player per tick.

        `spotted` is this tick's radar for every team, from `spotted_by_team`.
        Optional so a caller with one player and no tick around it still works;
        `_broadcast` always passes it, because computing it here would be
        computing each team's answer once per member of that team. `heard` is
        the gunfire half of the radar, from `heard_by_side`, on the same terms.
        """
        you = player.private_view(time.monotonic())
        # The room's live knife boost, beside the momentum it scales: a tuned
        # value the clients predicted with the default would rubber-band every
        # knife-out run.
        you["move"]["knifeBoost"] = self.settings.knife_speed_boost
        if self.mode.movement_frozen(self, player):
            you["move"]["frozen"] = True
        # What is in hand, by the mode's rule, and the chosen loadout by slot,
        # so the number keys select a slot and the HUD lists what you carry.
        you["held"] = [
            i for i in range(len(weapons.WEAPONS)) if self.mode.holds(self, player, i)
        ]
        you["slots"] = self.mode.slots(self, player)
        # Resolved per recipient, here rather than in the shared rows, because
        # audibility is the whole mechanic: a shared list of noises with positions
        # in it would hand every client the location of everyone it cannot hear.
        # Per recipient for the same reason the noise envelope is: it is a
        # different answer for each team, and a shared list would be one team's
        # information sitting in the other's packet.
        # A team with no entry is a team with no living players to see with, so
        # an empty radar is the right answer rather than a missing key.
        you["spotted"] = (
            self.spotted_by(player) if spotted is None else spotted.get(player.team, [])
        )
        # Unsuppressed gunfire somebody on our side heard: an origin and an age.
        you["heard"] = (self.heard_by_side() if heard is None else heard).get(
            self.side_of(player), []
        )
        you["noise"] = noise.envelope(
            self.world,
            weapons.eye_position(
                player.state.x,
                player.state.y,
                player.state.z,
                physics.eye_height(player.state),
            ),
            player.id,
            self.noises,
            listener_team=player.team,
            teams=getattr(self.mode, "teams", True),
        )
        # The mode's answer for *this* player: money, a progress bar, whether
        # they are carrying something. Inside `you`, which is the only part of a
        # snapshot the template rebuilds per recipient — see `snapshot_template`.
        you["mode"] = self.mode.private_state(self, player)
        # Tactical pings: strictly team-private so opponents cannot intercept callouts.
        has_teams = getattr(self.mode, "teams", True)
        you["pings"] = [
            p.snapshot()
            for p in self.pings
            if (
                p.team == player.team
                if has_teams and player.team >= 0
                else p.owner == player.id
            )
        ]
        # Only once warned, so the HUD's countdown is present exactly when there
        # is something to count down — absent is "you are fine".
        kick_in = self.afk_kick_in(player)
        if kick_in is not None:
            you["afk"] = {"kickIn": round(kick_in, 1)}
        return you

    def cull_pvs_snapshot_rows(
        self,
        viewer: MatchPlayer,
        rows: list[dict],
        spotted_by_team: dict[int, list[str]] | None = None,
    ) -> list[dict]:
        """Anti-Cheat PVS Fog-of-War: Cull occluded silent enemy coordinates."""
        if not getattr(self, "pvs_culling", False):
            return rows

        spotted = spotted_by_team.get(viewer.team, []) if spotted_by_team else []
        spotted_set = set(spotted)
        has_teams = getattr(self.mode, "teams", True)
        now = time.monotonic()
        culled = []

        for row in rows:
            pid = row.get("id")
            team = row.get("team")
            if pid == viewer.id or (has_teams and team == viewer.team):
                culled.append(row)
                continue

            if pid in spotted_set:
                culled.append(row)
                continue

            # Check audibility: weapon fire or recent loud sounds
            p_obj = self.players.get(pid)
            is_audible = False
            if p_obj:
                last_fire = getattr(p_obj, "last_fire_time", 0.0)
                if now - last_fire < 1.0:
                    is_audible = True

            if is_audible:
                culled.append(row)
            else:
                sanitized = dict(row)
                sanitized["occluded"] = True
                sanitized["x"] = 0.0
                sanitized["y"] = 0.0
                sanitized["z"] = -100.0
                sanitized["vx"] = 0.0
                sanitized["vy"] = 0.0
                sanitized["vz"] = 0.0
                culled.append(sanitized)

        return culled

    def snapshot_message(
        self,
        now: float,
        rows: list[dict],
        shared: dict[str, Any],
        ack: Any,
        you: Any,
        roster: dict[str, Any] | None = None,
    ) -> dict:
        """The one place the snapshot envelope's shape is written down.

        `roster`, for a recipient on the slim rows, is `{"rv": version}` plus,
        when they have not had this version, `"roster": [...]`.

        `ack` and `you` are parameters rather than looked up because
        `snapshot_template` builds this same envelope with holes where they go
        - see there for why that matters.
        """
        return {
            "channel": CHANNEL,
            "event": "snapshot",
            "data": {
                "room": self.id,
                "tick": self.tick,
                # Server clock in ms, so a client can measure one-way drift and
                # order snapshots without trusting arrival order.
                "t": round(now * 1000),
                "ack": ack,
                "players": rows,
                "you": you,
                "scores": self.scores,
                **(roster or {}),
                **shared,
            },
        }

    def roster_rows(self) -> list[dict[str, Any]]:
        """Every player's `ROSTER_FIELDS`, with their id, in seat order."""
        return [
            {
                "id": p.id,
                "name": p.name,
                "team": p.team,
                "kills": p.kills,
                "assists": p.assists,
                "deaths": p.deaths,
                "bot": p.is_bot,
            }
            for p in self.players.values()
        ]

    def roster_version(self, roster: list[dict[str, Any]]) -> int:
        """The roster's version, bumped whenever its content changes."""
        key = tuple(tuple(r.values()) for r in roster)
        if key != self._roster_key:
            self._roster_key = key
            self._roster_version += 1
        return self._roster_version

    def snapshot_for(
        self,
        player: MatchPlayer,
        now: float,
        rows: list[dict],
        shared: dict[str, Any] | None = None,
    ) -> dict:
        """This player's copy of the tick.

        Note `private_view_for` **drains** their hitmarkers, so this is the flush
        point and must be called once per player per tick.
        """
        return self.snapshot_message(
            now,
            rows,
            self.shared_view() if shared is None else shared,
            player.ack,
            self.private_view_for(player),
        )

    def snapshot_template(
        self,
        now: float,
        rows: list[dict],
        shared: dict[str, Any],
        roster: dict[str, Any] | None = None,
    ) -> tuple[str, str, str]:
        """The tick serialised **once**, split at the two per-recipient holes.

        `players` is most of the packet and is identical for everyone, but it
        sits between `ack` and `you` in the envelope, so every recipient re-ran
        `json.dumps` over all sixteen rows: 256 row serialisations per tick.
        This runs it once and hands back three fragments that a recipient's
        frame is assembled from by concatenation.

        **The layout is not written out by hand.** The holes go through
        `json.dumps` with the rest of the envelope, so key order, separators and
        escaping all come from the encoder rather than from a second copy of the
        envelope's shape that could drift from `snapshot_message`. If a
        sentinel ever collided with real data the split would not find it, and
        the caller falls back to plain `send_json` rather than shipping a
        malformed frame.
        """
        blob = json.dumps(
            self.snapshot_message(now, rows, shared, _ACK_HOLE, _YOU_HOLE, roster)
        )
        # The sentinels are strings, so they arrive quoted; splitting on the
        # quoted form is what lets `ack` be spliced back in as a bare number.
        head, found_ack, rest = blob.partition(json.dumps(_ACK_HOLE))
        mid, found_you, tail = rest.partition(json.dumps(_YOU_HOLE))
        if not found_ack or not found_you:
            raise ValueError("snapshot sentinel collided with payload data")
        return head, mid, tail

    def room_settings_payload(self) -> dict[str, Any]:
        return {
            "settings": self.settings.to_bool_map(),
            "hostId": self.host_id,
        }

    def state_payload(self) -> dict[str, Any]:
        now = time.monotonic()
        return {
            "room": self.id,
            "map": self.map_name,
            "tick": self.tick,
            "snapshotHz": SNAPSHOT_HZ,
            "players": [p.snapshot(now) for p in self.players.values()],
            "scores": self.scores,
            "nades": [n.snapshot() for n in self.nades],
            "zones": [z.snapshot() for z in self.zones],
            "items": self.items.placements(),
            "itemsOut": self.items.taken_ids(),
            # Static configuration plus the current public state, sent once. The
            # same argument `items` makes two lines up: timings, prices and site
            # positions do not change during a match, so paying for them twenty
            # times a second would be paying for nothing.
            #
            # This is also what carries the mode across the peer fabric with no
            # fabric changes at all, because `fabric.handle_join` sends this
            # payload verbatim as a guest's welcome.
            "mode": self.mode.welcome_state(self),
            "roomSettings": self.room_settings_payload(),
            # Who looks like what (`cosmetics.py`), once. Later changes arrive as
            # `joined` and `cosmetics` events; never in a snapshot.
            "cosmetics": self.cosmetics_payload(),
        }


#: How long a broadcast waits for its sends before moving on: half a tick.
SEND_WAIT = TICK_INTERVAL / 2


def _slim(row: dict[str, Any]) -> dict[str, Any]:
    """A snapshot row without its `ROSTER_FIELDS`."""
    return {k: v for k, v in row.items() if k not in ROSTER_FIELDS}


async def _send_frame(conn: Any, frame: str | dict[str, Any]) -> None:
    """One snapshot to one socket, as its own task (`MatchServer._broadcast`).

    Never cancelled from outside: a websocket write abandoned halfway leaves a
    torn frame on the stream, which is worse than a late one. Errors are
    swallowed for the reason the old inline send swallowed them: a dead socket
    is the `/ws` loop's to notice.
    """
    try:
        if isinstance(frame, str):
            await conn.send_text(frame)
        else:
            await conn.send_json(frame)
    except Exception:
        pass


class MatchServer:
    """Process-global registry of rooms, and the tick loop that drives them."""

    def __init__(self, record_replays: bool = True) -> None:
        #: Whether rooms opened here record a replay. See `MatchRoom.recorder`.
        self.record_replays = record_replays
        self.rooms: dict[str, MatchRoom] = {}
        # Which room each connection's player is in, so a socket closing can be
        # cleaned up without searching every room.
        self.membership: dict[int, tuple[str, str]] = {}
        self._task: asyncio.Task[None] | None = None
        #: How an AFK player is taken out, given their connection. `None` is a
        #: plain `leave`. A host that files results on leaving sets its own, so a
        #: removal goes down exactly the path a disconnect does: the node's
        #: channel records it under the account, the game server's referee
        #: records it under `authority="server"` and tells the player's node.
        self.kick_handler: Callable[[Any], Awaitable[Any]] | None = None

    # -- rooms --------------------------------------------------------------

    def create(
        self,
        map_name: str,
        room_id: str | None = None,
        mode: str | None = None,
    ) -> MatchRoom:
        """Open a room on `map_name` in `mode`.

        An unknown mode raises out of `modes.build` rather than falling back to
        deathmatch: a silent substitution would open a room that looks right and
        plays as something else, and since the client renders whatever the
        welcome describes, nothing anywhere would report it.
        """
        cgz = assets.load_map(map_name)
        if cgz is None:
            raise LookupError(f"no map named {map_name!r}")
        rid = room_id or uuid.uuid4().hex[:8]
        world = World.from_map(cgz)
        game_mode = modes.build(mode)
        placed = objectives.place(world, cgz)
        # Before the room exists, so a map that cannot host this mode is a
        # refusal rather than a room nobody can finish a round in.
        objectives.check_playable(game_mode.id, placed)
        room = MatchRoom(
            rid,
            map_name,
            world,
            cgz.spawns(),
            pickups.place(world, cgz.entities),
            mode=game_mode,
            objectives=placed,
            record=self.record_replays,
        )
        self.rooms[rid] = room
        # Start ticking even though the room is empty: the tick loop is also what
        # retires it, so a room opened for an invite nobody accepts would
        # otherwise hold its map planes until some unrelated match began.
        try:
            self.ensure_running()
        except RuntimeError:
            # No running loop (a synchronous caller in a test). The next join
            # starts the loop anyway.
            pass
        return room

    def get(self, room_id: str) -> MatchRoom | None:
        return self.rooms.get(room_id)

    def find_or_create(self, map_name: str, mode: str | None = None) -> MatchRoom:
        """The first room on `map_name` **in `mode`** with space, else a new one.

        "Join a map" is what a player actually wants; explicit room ids exist for
        the friends-list invite path, which hands one over.

        Keyed on the pair and not on the map alone. Matching by map would drop
        somebody who asked for a deathmatch into the middle of a stranger's
        defuse round, holding a HUD for a different game — and it would look like
        a successful join from every angle.
        """
        want = mode or modes.DEFAULT_MODE
        for room in self.rooms.values():
            if (
                room.map_name == map_name
                and room.mode.id == want
                and len(room.players) < MAX_PLAYERS
            ):
                return room
        return self.create(map_name, mode=mode)

    def listing(self) -> list[dict[str, Any]]:
        return [
            {
                "id": room.id,
                "map": room.map_name,
                # The mode belongs in the browse row for the same reason the map
                # does: it decides whether a player wants this room at all.
                # NOTE these keys must also be declared on `MatchSummary` in
                # `models.py` — a Pydantic response model drops what it does not
                # declare, silently, and the browser would show every match as
                # deathmatch.
                "mode": room.mode.id,
                "modeName": room.mode.name,
                "players": len(room.players),
                "bots": sum(1 for p in room.players.values() if p.is_bot),
                "maxPlayers": MAX_PLAYERS,
                "createdAt": room.created_at,
            }
            for room in self.rooms.values()
        ]

    # -- lifecycle ----------------------------------------------------------

    def ensure_running(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        """Fixed-rate loop: simulate, broadcast, retire empty rooms.

        Sleeps the remainder of the interval rather than a flat `TICK_INTERVAL`,
        so the tick rate does not silently sag under load.
        """
        last = time.monotonic()
        try:
            while self.rooms:
                started = time.monotonic()
                elapsed = started - last
                last = started
                for room in list(self.rooms.values()):
                    # Bots alone do not keep a room alive, and there is nobody to
                    # simulate for: a match with no humans in it is a screensaver.
                    if not room.humans:
                        if (started - (room.empty_since or started)) > EMPTY_GRACE:
                            if hasattr(room, "recorder") and room.recorder is not None:
                                room.recorder.finish()
                            self.rooms.pop(room.id, None)
                        continue
                    room.tick += 1
                    # Measured rather than assumed: `TICK_INTERVAL` minus these
                    # two is the headroom, and the sleep below hides it by
                    # design. `perf_counter` because this is a duration, not a
                    # point in time.
                    sim_started = time.perf_counter()
                    room.simulate(elapsed)
                    await self._process_afk(room)
                    sent_started = time.perf_counter()
                    await self._broadcast(room)
                    finished = time.perf_counter()
                    room.stats.record(
                        (sent_started - sim_started) * 1000,
                        (finished - sent_started) * 1000,
                    )
                await asyncio.sleep(
                    max(0.0, TICK_INTERVAL - (time.monotonic() - started))
                )
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("hassault match loop failed")

    async def _broadcast(self, room: MatchRoom) -> None:
        now = wire_clock()
        mono = time.monotonic()
        # One shared list of rows, but a per-player envelope: `ack`, `you` and the
        # hitmarkers differ per recipient, and `ack` is the field prediction
        # depends on.
        rows = [p.snapshot(mono) for p in room.players.values()]
        # Everything else that is the same for everyone — grenades, zones, the
        # tick's effects — built once here rather than inside each envelope.
        shared = room.shared_view()

        # Authoritative match replay recording
        if hasattr(room, "recorder") and room.recorder is not None:
            room.recorder.record_tick(
                tick=room.tick,
                timestamp=now,
                players=rows,
                shared={
                    "fx": list(room.fx),
                    "nades": shared.get("nades", []),
                    "zones": shared.get("zones", []),
                    "mode": shared.get("mode"),
                },
                scores=room.scores,
            )
        # The radar, once per team rather than once per player. It is the same
        # list for everyone on a side, and deriving it raycasts every ally against
        # every living enemy — which made it the most expensive thing in this
        # method by a wide margin when it ran per recipient.
        spotted = room.spotted_by_team()
        # Gunfire on the radar, also once per side: each shot is tested against
        # every living ear, so per recipient it would be the same multiplier.
        heard = room.heard_by_side()
        # And serialised once. `players` is most of the packet and identical for
        # every recipient, so this is the difference between sixteen dumps of
        # sixteen rows and one. `None` if the split failed, which sends everyone
        # down the ordinary dict path.
        template = self._template_or_none(room, now, rows, shared)
        # The same tick on the slim rows, for clients that declared `roster`
        # (`ROSTER_FIELDS` sent on change, not every tick). Two templates,
        # built only if someone needs them: one carrying this roster version,
        # one with only its number.
        roster = room.roster_rows()
        version = room.roster_version(roster)
        slim_rows = [_slim(row) for row in rows]
        slim_templates: dict[bool, tuple[str, str, str] | None] = {}

        def roster_meta(with_roster: bool) -> dict[str, Any]:
            return {"rv": version, "roster": roster} if with_roster else {"rv": version}

        # Only meaningful on the pre-serialised path — see `TickStats.tick_bytes`
        # for why the dict path is not weighed.
        sent_bytes = 0
        pvs_active = getattr(room, "pvs_culling", False)
        started: list[asyncio.Task[None]] = []
        for player in list(room.players.values()):
            conn = player.conn
            if conn is None:
                continue
            if player.send_task is not None and not player.send_task.done():
                # Still writing last tick's frame. Skipped *before* the private
                # view is built, because building it drains their hitmarkers:
                # those ride the next frame that does go out.
                room.stats.skipped_sends += 1
                continue
            try:
                # `private_view_for` drains this player's hitmarkers, so it is
                # called exactly once per player per tick that is sent.
                you = room.private_view_for(player, spotted, heard)
                slim = CAP_ROSTER in getattr(conn, "wire_caps", ())
                with_roster = slim and player.roster_sent != version
                send_text = getattr(conn, "send_text", None)
                frame: str | dict
                if not pvs_active and send_text is not None:
                    if slim:
                        if with_roster not in slim_templates:
                            slim_templates[with_roster] = self._template_or_none(
                                room, now, slim_rows, shared, roster_meta(with_roster)
                            )
                        parts = slim_templates[with_roster]
                    else:
                        parts = template
                else:
                    parts = None
                if parts is not None:
                    head, mid, tail = parts
                    frame = f"{head}{player.ack}{mid}{json.dumps(you)}{tail}"
                    sent_bytes += len(frame)
                else:
                    player_rows = (
                        room.cull_pvs_snapshot_rows(player, rows, spotted)
                        if pvs_active
                        else rows
                    )
                    if slim:
                        player_rows = [_slim(row) for row in player_rows]
                    frame = room.snapshot_message(
                        now,
                        player_rows,
                        shared,
                        player.ack,
                        you,
                        roster_meta(with_roster) if slim else None,
                    )
                if slim:
                    # Marked as it is handed to the socket: the wire is ordered
                    # and reliable, and a send that fails is a socket that is
                    # gone, whose player will be a new one with -1 if they return.
                    player.roster_sent = version
                task = asyncio.create_task(_send_frame(conn, frame))
                player.send_task = task
                started.append(task)
            except Exception:
                # A dead socket is the /ws loop's problem; dropping the player
                # here would race its own disconnect handling.
                pass
        if started:
            # Every socket at once, not one after another: one slow client
            # used to hold the whole room's tick while its socket drained. Up to
            # half a tick is waited for; a send still going after that finishes
            # on its own, and its player is skipped until it has.
            await asyncio.wait(started, timeout=SEND_WAIT)
        if sent_bytes:
            room.stats.tick_bytes.append(sent_bytes)
        # Cleared after everyone has been sent this tick's copy, not as they are
        # produced — a bot has no socket and would otherwise consume the effects
        # nobody ever saw.
        room.fx.clear()
        # Same for noises, and for a second reason: every recipient's envelope is
        # built from this one list, so it cannot be emptied until the last of them
        # has had their audibility resolved against it.
        room.noises.clear()

    @staticmethod
    def _template_or_none(
        room: MatchRoom,
        now: float,
        rows: list[dict],
        shared: dict[str, Any],
        roster: dict[str, Any] | None = None,
    ) -> tuple[str, str, str] | None:
        """The pre-serialised tick, or `None` to fall back to `send_json`.

        Two reasons to fall back. A sentinel collision (`snapshot_template`
        raises) is the unlikely one. The routine one is **this frame being
        observed**: `WsConnection.send_json` hands every outbound frame to the
        `/ws` observer as a dict, and the observability panel's whole job is
        showing what actually went out. A pre-serialised frame has no dict to
        give it, and rebuilding one would cost more than the saving — so a
        watched frame takes the plain path. Legibility on this socket is worth
        more than the bytes, which is why the wire is JSON at all.

        Asked **per event**, not "is an observer registered": `app.py` registers
        one unconditionally at import, so a global check would be permanently
        true and would quietly make this whole path dead code. Today the answer
        is no, because `snapshot` is on the observer's skip list — it is the
        largest repeated payload on the socket and every tick looks like the
        last. If that list ever changes, this correctly goes back to the plain
        path instead of silently starving the panel.
        """
        from backend.modules.ws import is_observed

        if is_observed(CHANNEL, "snapshot"):
            return None
        try:
            return room.snapshot_template(now, rows, shared, roster)
        except ValueError:
            logger.warning("hassault snapshot template split failed; sending plain")
            return None

    async def broadcast_event(
        self,
        room: MatchRoom,
        event: str,
        data: dict[str, Any],
        exclude: str = "",
        team: int | None = None,
    ) -> None:
        message = {"channel": CHANNEL, "event": event, "data": data}
        for player in list(room.players.values()):
            if player.id == exclude or player.conn is None:
                continue
            if team is not None and player.team != team:
                continue
            try:
                await player.conn.send_json(message)
            except Exception:
                pass

    async def _process_afk(self, room: MatchRoom) -> None:
        """Carry out the warnings and removals `room._step_afk` queued.

        The warning goes to that player alone, twice over: an `afk_warning`
        event for the HUD's countdown and a chat line from the server, which
        every client already renders — the native one included, which knows
        nothing of the event. A removal is announced to the room in chat.
        """
        from backend.modules.hassault import chat

        events, room.afk_events = room.afk_events, []
        for kind, player in events:
            if room.players.get(player.id) is not player:
                continue
            if kind == "warn":
                kick_in = room.afk_kick_in(player) or 0.0
                await self._send_to(
                    player,
                    "afk_warning",
                    {
                        "kickIn": round(kick_in, 1),
                        "warnAfter": room.afk.warn_after,
                        "kickAfter": room.afk.kick_after,
                    },
                )
                await self._send_to(
                    player,
                    "chat",
                    self._server_line(chat, player, afk.warning_text(kick_in)),
                )
                continue
            await self._send_to(
                player,
                "afk_kicked",
                {"room": room.id, "idle": round(player.afk_idle, 1)},
            )
            logger.info(
                "hassault: removing %s from %s for being AFK (%.0fs)",
                player.name,
                room.id,
                player.afk_idle,
            )
            await self.kick(room, player)
            await self.broadcast_event(
                room,
                "chat",
                self._server_line(chat, player, afk.kicked_text(player.name)),
            )

    @staticmethod
    def _server_line(chat: Any, player: MatchPlayer, text: str) -> dict[str, Any]:
        return chat.message(
            sender_id="",
            sender_name=afk.SENDER,
            team=player.team,
            is_team=False,
            text=text,
        )

    @staticmethod
    async def _send_to(player: MatchPlayer, event: str, data: dict[str, Any]) -> None:
        if player.conn is None:
            return
        try:
            await player.conn.send_json(
                {"channel": CHANNEL, "event": event, "data": data}
            )
        except Exception:
            pass

    async def kick(self, room: MatchRoom, player: MatchPlayer) -> None:
        """Take `player` out of `room` through the host's own leave path.

        A player with no connection on record (a test's, or one whose socket is
        already half torn down) is removed from the room directly, since there
        is no membership entry for a leave to find.
        """
        conn = player.conn
        if conn is None or self.membership.get(id(conn)) != (room.id, player.id):
            room.remove(player.id)
            await self.broadcast_event(
                room, "left", {"room": room.id, "playerId": player.id}
            )
            return
        try:
            if self.kick_handler is not None:
                await self.kick_handler(conn)
            else:
                await self.leave(conn)
        except Exception:
            logger.exception("hassault: AFK removal failed; removing directly")
            self.membership.pop(id(conn), None)
            if room.players.get(player.id) is player:
                room.remove(player.id)

    # -- membership ---------------------------------------------------------

    async def join(
        self,
        conn: WsConnection,
        map_name: str,
        name: str,
        room_id: str | None = None,
        mode: str | None = None,
        loadouts: dict[str, dict[str, int]] | None = None,
        cosmetics: dict[str, Any] | None = None,
    ) -> tuple[MatchRoom, MatchPlayer]:
        await self.leave(conn)
        if room_id:
            # An explicit id wins over `mode`: it names *this* match, and what
            # mode that match is running is the room's answer, not the joiner's.
            # An invite is an invite to a game already in progress.
            room = self.get(room_id)
            if room is None:
                raise LookupError(f"no match {room_id!r}")
        else:
            room = self.find_or_create(map_name, mode)
        if len(room.players) >= MAX_PLAYERS:
            raise ValueError("that match is full")
        player = room.add(
            name[:MAX_NAME_LEN] or "player",
            conn,
            loadouts=loadouts,
            cosmetics=cosmetics,
        )
        self.membership[id(conn)] = (room.id, player.id)
        self.ensure_running()
        joined: dict[str, Any] = {
            "room": room.id,
            "player": player.snapshot(time.monotonic()),
        }
        if player.cosmetics:
            joined["cosmetics"] = player.cosmetics
        await self.broadcast_event(room, "joined", joined, player.id)
        return room, player

    async def update_cosmetics(
        self, room: MatchRoom, player: MatchPlayer, bundle: dict[str, Any]
    ) -> None:
        """Change how `player` looks, and tell the room, them included."""
        room.set_cosmetics(player, bundle)
        await self.broadcast_event(
            room, "cosmetics", {"playerId": player.id, "cosmetics": bundle}
        )

    async def leave(self, conn: WsConnection) -> dict[str, Any] | None:
        """Take this socket out of its room, returning how its player did.

        The result is read **before** the removal, which is the only order that
        works: `remove` drops the `MatchPlayer` and with it every counter the
        debrief is made of. Returned rather than recorded here because this layer
        has no idea who the account is — the channel does, and it is the caller.
        """
        entry = self.membership.pop(id(conn), None)
        if entry is None:
            return None
        room_id, player_id = entry
        room = self.rooms.get(room_id)
        if room is None:
            return None
        result = room.result_for(player_id)
        room.remove(player_id)
        await self.broadcast_event(
            room, "left", {"room": room.id, "playerId": player_id}
        )
        return result

    def player_for(self, conn: WsConnection) -> tuple[MatchRoom, MatchPlayer] | None:
        entry = self.membership.get(id(conn))
        if entry is None:
            return None
        room = self.rooms.get(entry[0])
        if room is None:
            return None
        player = room.players.get(entry[1])
        return (room, player) if player else None

    async def shutdown(self) -> None:
        if self._task is not None:
            self._task.cancel()
            self._task = None
        self.rooms.clear()
        self.membership.clear()


match_server = MatchServer()


def map_error(exc: Exception) -> str:
    """A message worth showing a player, for the map-loading failures."""
    if isinstance(exc, CgzError):
        return f"that map cannot be read: {exc}"
    return str(exc)


# ---------------------------------------------------------------------------
# Wire validation
#
# **One validator, used by every caller.** This lived in `channel.py`, which made
# it reachable only by a browser on this node — and the moment a second entry
# point appeared (a peer over the fabric, then the game server hosting a rated
# match) the temptation was a second copy. A laxer second implementation of these
# clamps is precisely where a gap appears, and it appears in the one place nobody
# is looking: the path that is not the common one.
# ---------------------------------------------------------------------------


def _num(value: Any, default: float = 0.0) -> float:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    # NaN and infinities survive JSON and poison every downstream comparison, so
    # they are rejected here rather than at the first surprising position.
    return out if out == out and abs(out) != float("inf") else default


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _parse_attachments(raw: Any) -> dict[str, str] | None:
    """`{slot: attachment_id}`, keeping only real catalogue entries in their own
    slot.

    Length caps on each key and value used to be the only bound, so a command
    could carry any number of entries. Keyed by slot against the catalogue, the
    dict can hold at most one entry per slot that exists.
    """
    if not isinstance(raw, dict):
        return None
    out: dict[str, str] = {}
    for slot, att_id in raw.items():
        att = weapons.ATTACHMENTS_BY_ID.get(str(att_id))
        if att is not None and att.slot == str(slot):
            out[att.slot] = att.id
    return out


def parse_command(raw: Any) -> Command | None:
    if not isinstance(raw, dict):
        return None
    seq = raw.get("seq")
    if not isinstance(seq, int) or seq <= 0:
        return None
    weapon = raw.get("weapon")
    view_t = raw.get("viewT")
    ping_raw = raw.get("ping")
    ping_val: tuple[float, float, float, str] | None = None
    if isinstance(ping_raw, dict):
        kind = str(ping_raw.get("kind", ""))
        if kind in ("spotted", "watch", "utility", "danger"):
            px = _num(ping_raw.get("x"))
            py = _num(ping_raw.get("y"))
            pz = _num(ping_raw.get("z"))
            if (
                -500.0 <= px <= 500.0
                and -500.0 <= py <= 500.0
                and -200.0 <= pz <= 200.0
            ):
                ping_val = (px, py, pz, kind)
    return Command(
        seq=seq,
        # Clamped rather than trusted: the analogue axes are the obvious place to
        # ask for a value of 50 and move fifty times as fast.
        forward=_clamp(_num(raw.get("forward")), -1.0, 1.0),
        strafe=_clamp(_num(raw.get("strafe")), -1.0, 1.0),
        jump=bool(raw.get("jump")),
        crouch=bool(raw.get("crouch")),
        walk=bool(raw.get("walk")),
        yaw=_num(raw.get("yaw")),
        pitch=_clamp(_num(raw.get("pitch")), -1.5708, 1.5708),
        dt=_clamp(_num(raw.get("dt")), 0.0, 0.25),
        fire=bool(raw.get("fire")),
        alt_fire=bool(raw.get("alt_fire") or raw.get("altFire")),
        reload=bool(raw.get("reload")),
        # `-1` means "no change", so an absent or nonsensical slot leaves the
        # weapon alone rather than silently arming the knife.
        weapon=(
            int(_clamp(_num(weapon, -1.0), -1.0, float(len(weapons.WEAPONS) - 1)))
            if isinstance(weapon, (int, float))
            else -1
        ),
        # Left as `None` when absent: the shot is then judged live, which is the
        # right answer for a client that did not say what it was looking at.
        # Range-checking is `PositionHistory.clamp`'s job — it is the only place
        # that knows the current time, and it is the security boundary.
        view_t=_num(view_t) if isinstance(view_t, (int, float)) else None,
        # Floored to a non-negative step. The upper bound is *not* applied here:
        # it depends on the weapon this command turns out to be applied to, which
        # only the simulation knows — see `weapons.clamp_zoom`.
        scoped=max(0, int(_num(raw.get("scoped")))),
        throw=bool(raw.get("throw")),
        jump_throw=bool(raw.get("jumpThrow") or raw.get("jump_throw")),
        noclip=bool(raw.get("noclip")),
        use=bool(raw.get("use")),
        # Floored to `-1` for anything absent or nonsensical, so a bad value buys
        # nothing rather than picking an entry. The *upper* bound is deliberately
        # not applied here: the catalogue belongs to the mode, and this parser
        # does not know which mode the command lands in — the same division
        # `scoped` documents.
        buy=int(_clamp(_num(raw.get("buy"), -1.0), -1.0, 63.0)),
        # The same floor and the same unapplied upper bound as `buy`, for the
        # same reason: the catalogue is the mode's.
        sell=int(_clamp(_num(raw.get("sell"), -1.0), -1.0, 63.0)),
        drop=bool(raw.get("drop")),
        # `-1` for absent or out of range, which `grenades.spec_at` reads as "no
        # grenade" — the same shape as `weapon`, and for the same reason: a
        # nonsensical slot must do nothing rather than pick one.
        nade=(
            int(
                _clamp(
                    _num(raw.get("nade"), -1.0), -1.0, float(len(grenades.GRENADES) - 1)
                )
            )
            if isinstance(raw.get("nade"), (int, float))
            else -1
        ),
        lob=bool(raw.get("lob")),
        throw_power=(
            float(
                _clamp(
                    _num(
                        raw.get("throwPower")
                        if raw.get("throwPower") is not None
                        else raw.get("throw_power")
                    ),
                    0.2,
                    grenades.MAX_THROW_POWER,
                )
            )
            if raw.get("throwPower") is not None or raw.get("throw_power") is not None
            else None
        ),
        ping=ping_val,
        attachments=_parse_attachments(raw.get("attachments")),
        subtick=_clamp(_num(raw.get("subtick")), 0.0, 0.999),
    )
