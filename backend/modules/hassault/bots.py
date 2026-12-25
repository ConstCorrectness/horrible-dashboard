"""Bot players.

A bot is not a second kind of entity. It is a `MatchPlayer` whose input happens
to be produced on this machine instead of arriving over a socket: `BotBrain.think`
returns a `Command`, the room enqueues it through the same `enqueue` a browser's
input goes through, and it is validated, budgeted and simulated by exactly the
same code. That is the whole design, and it buys two things worth having — a bot
cannot do anything a player could not (no wall-clipping, no infinite ammo, no
firing faster than time passes), and there is only ever one simulation to debug.

The AI is reactive with a little planning. A bot steers toward something it
wants and probes ahead with the *movement code's own* `can_stand` before
committing — so what it believes it can walk through is precisely what it can
walk through. When the straight line to where it is going is not walkable, and
the map has a waypoint graph (`nav.py`), it follows the graph instead, one
waypoint at a time, still steering and probing between them. Without a graph
it gets lost in complicated geometry sometimes. Either way, when it rounds a
corner and shoots you, it feels like an opponent, which is the point.

Aim is the part that has to be wrong on purpose. A bot can compute the exact
angle to your head every tick; a bot that *uses* it is not difficult, it is
unplayable. So aim is a rate-limited turn toward the target plus a wandering
error term, and the skill levels are mostly settings for those two numbers.

See docs/modules/hassault.mdx.
"""

from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass
from functools import lru_cache
from typing import TYPE_CHECKING

from backend.modules.hassault import grenades, mapsource, nav, physics, weapons
from backend.modules.hassault.modes import Goal
from backend.modules.hassault.weapons import PLAYER_EYE_HEIGHT

if TYPE_CHECKING:
    from backend.modules.hassault.match import Command, MatchPlayer, MatchRoom


@dataclass(frozen=True, slots=True)
class Skill:
    """One difficulty setting.

    `turn_rate` and `aim_error` are what a human actually experiences as
    difficulty; the rest mostly decide how often a bot notices you at all.
    """

    name: str
    """Radians per second the view may turn. A human flick is ~10 rad/s."""
    turn_rate: float
    """Steady-state aim error in radians. At 40 cubes, 0.05 rad is ~2 cubes."""
    aim_error: float
    """Seconds between spotting a target and being able to shoot at it."""
    reaction: float
    view_range: float
    """Half-angle of the cone the bot notices targets in."""
    fov: float
    """How close the aim must be before the trigger is pulled."""
    fire_angle: float
    """Chance per second of a dodge jump while engaging."""
    jumpiness: float
    """How readily the bot crouches to steady a long shot, 0..1.

    Not a separate behaviour so much as an expression of the same trade a player
    makes: crouching narrows its own hitbox and braces its recoil, at the cost of
    most of its speed. So a bot only does it at range, where standing still is
    survivable — and a better bot does it more often.
    """
    poise: float = 0.0


SKILLS: dict[str, Skill] = {
    "easy": Skill(
        name="easy",
        turn_rate=2.2,
        aim_error=0.10,
        reaction=0.65,
        view_range=70.0,
        fov=1.15,
        fire_angle=0.13,
        jumpiness=0.1,
        poise=0.15,
    ),
    "normal": Skill(
        name="normal",
        turn_rate=4.2,
        aim_error=0.045,
        reaction=0.35,
        view_range=110.0,
        fov=1.4,
        fire_angle=0.06,
        jumpiness=0.3,
        poise=0.45,
    ),
    "hard": Skill(
        name="hard",
        turn_rate=7.5,
        aim_error=0.017,
        reaction=0.16,
        view_range=170.0,
        fov=1.6,
        fire_angle=0.028,
        jumpiness=0.6,
        poise=0.8,
    ),
}
DEFAULT_SKILL = "normal"

# Names, so a scoreboard reads like a match rather than like a test fixture.
BOT_NAMES = (
    "Rook",
    "Vex",
    "Marlow",
    "Kestrel",
    "Dobbs",
    "Iona",
    "Sarge",
    "Pike",
    "Nomad",
    "Quill",
    "Bishop",
    "Ferro",
)

# How far ahead the bot checks it can walk. A little over its own diameter (2.2),
# so it commits to a heading only when there is room to actually take a step.
PROBE_AHEAD = 2.6

# Headings tried, in order, when the one it wants is blocked. Symmetric pairs so
# a bot in a corridor does not develop a permanent preference for turning left.
AVOID_OFFSETS = (0.0, 0.45, -0.45, 0.95, -0.95, 1.7, -1.7, math.pi)

# Distances the bot tries to keep from whatever it is shooting at.
CLOSE_RANGE = 11.0
LONG_RANGE = 42.0

# Below this displacement over `STUCK_WINDOW` seconds, a bot that is trying to
# move is considered wedged and picks a new heading.
STUCK_WINDOW = 1.0
STUCK_DISTANCE = 1.5

# How often a bot re-asks whether it can walk straight to where it is going, and
# whether it can skip the waypoint it is heading for. Not every tick: a long
# line is a few hundred `can_stand` samples, and the answer rarely changes in a
# tenth of a second.
LINE_CHECK = 0.5
# How long a planned route is trusted before it is planned again from wherever
# the bot has got to — a fight or a dodge can carry it well off the route.
REPLAN = 3.0
# A waypoint this close counts as reached, if the next one is walkable from
# where the bot stands; this close, whatever.
WAYPOINT_REACHED = 2.5
WAYPOINT_EXACT = 0.8
# A destination that moves less than this keeps the route already planned.
SAME_DESTINATION = 3.0

#: Tactical cover waypoints on key competitive maps.
#:
#: A bot roaming on these maps mixes between enemy spawn pressure and holding
#: tactical cover positions (around forklift, pallet racks, and high catwalks),
#: creating realistic defensive anchors rather than mindless bee-lining.
TACTICAL_COVER_NODES: dict[str, list[tuple[float, float, str]]] = {
    "assault": [
        (138.0, 126.0, "forklift_cover"),
        (142.0, 128.0, "forklift_front"),
        (145.0, 115.0, "pallet_rack_east"),
        (130.0, 118.0, "pallet_rack_west"),
        (152.0, 142.0, "hostage_office_door"),
        (160.0, 145.0, "hostage_corner"),
        (135.0, 138.0, "catwalk_ladder"),
        (150.0, 138.0, "catwalk_overlook"),
    ],
    "ac_assault": [
        (138.0, 126.0, "forklift_cover"),
        (142.0, 128.0, "forklift_front"),
        (145.0, 115.0, "pallet_rack_east"),
        (130.0, 118.0, "pallet_rack_west"),
        (152.0, 142.0, "hostage_office_door"),
        (160.0, 145.0, "hostage_corner"),
        (135.0, 138.0, "catwalk_ladder"),
        (150.0, 138.0, "catwalk_overlook"),
    ],
    "hd_inferno": [
        (63.5, 112.5, "banana_car_cover"),
        (54.0, 129.0, "banana_sandbags"),
        (72.5, 185.5, "site_b_fountain"),
        (75.0, 192.0, "site_b_coffins"),
        (126.0, 114.0, "boiler_room_door"),
        (165.0, 150.0, "apts_balcony"),
        (189.0, 156.0, "site_a_pit"),
        (177.0, 186.0, "site_a_default"),
        (192.0, 204.0, "site_a_graveyard"),
    ],
    "hd_mirage": [
        (162.0, 108.0, "site_a_tetris"),
        (169.0, 102.0, "site_a_triple"),
        (141.0, 96.0, "site_a_ticket"),
        (171.0, 150.0, "palace_balcony"),
        (118.0, 192.0, "mid_window_room"),
        (147.0, 150.0, "connector_ramp"),
        (102.0, 144.0, "catwalk_walkway"),
        (66.0, 180.0, "site_b_van"),
        (69.0, 198.0, "site_b_pillar"),
        (51.0, 144.0, "b_apartments"),
    ],
    "hd_dust2": [
        (198.0, 42.0, "long_a_pit"),
        (201.0, 222.0, "site_a_goose"),
        (162.0, 204.0, "site_a_default"),
        (103.0, 150.0, "catwalk_xbox"),
        (101.0, 132.0, "mid_doors"),
        (63.0, 162.0, "upper_b_tunnel"),
        (81.0, 204.0, "site_b_window"),
        (24.0, 222.0, "site_b_back_plat"),
        # The routes added with the larger map. Not the Long ledge itself: bots
        # steer straight at a node and the ledge is reached only up its ramp from
        # the north, so a node on it is one they never arrive at. The ramp's foot.
        (162.0, 168.0, "long_ledge_ramp"),
        (162.0, 102.0, "long_doors"),
        (91.5, 142.5, "lower_dark_door"),
        (95.0, 219.0, "b_doors"),
    ],
    # The rebuilt Assault: both sites at the back of the warehouse, A under the
    # hostage office and B at the workshop, with the alley door into B.
    "hd_assault": [
        (120.0, 147.0, "site_a_under_office"),
        (42.0, 150.0, "site_b_workshop"),
        (27.0, 152.0, "b_alley_door"),
        (54.0, 72.0, "bay1_inside"),
        (69.0, 99.0, "mid_forklift"),
        (117.0, 84.0, "rack_aisle"),
        (132.0, 136.5, "a_east_door"),
        (31.5, 105.0, "west_catwalk"),
    ],
    "hd_bank": [
        (96.0, 102.0, "hall_compass"),
        (95.5, 69.5, "front_door"),
        (40.5, 72.0, "west_side_door"),
        (151.5, 72.0, "east_side_door"),
        (145.5, 142.5, "vault_corridor"),
        (126.9, 150.0, "vault_breach"),
        (159.0, 165.0, "vault_interior"),
        (21.0, 159.0, "site_b_offices"),
        (39.0, 142.5, "b_hall_door"),
        (99.0, 159.0, "rear_corridor"),
    ],
    "hd_office": [
        (51.0, 150.0, "site_a_table_south"),
        (57.0, 186.0, "site_a_north_gap"),
        (22.5, 174.0, "site_a_back"),
        (27.0, 79.5, "site_b_ct_door"),
        (58.5, 22.5, "site_b_south_door"),
        (73.5, 72.0, "b_mid_door"),
        (99.0, 172.5, "mid_a_lane"),
        (99.0, 48.0, "mid_b_lobby"),
        (70.5, 108.0, "elevator_lobby"),
        (159.0, 130.5, "cubicles_aisle"),
    ],
    # The larger Nuke (`tools/blender/nuke_layout.py`). B is a pit reached by its
    # ramp, its north stairs or the vent from A; bots steer straight, so its node
    # is at the ramp's foot, straight down the ramp from its top.
    "hd_nuke": [
        (97.5, 153.0, "site_a_hut"),
        (136.0, 140.0, "site_a_crates"),
        (126.0, 174.0, "site_a_default"),
        (169.5, 147.0, "squeaky_door"),
        (117.0, 103.5, "lobby"),
        (66.0, 21.0, "ramp_top"),
        (66.0, 99.0, "site_b_ramp_foot"),
        (68.0, 168.0, "b_north_door"),
        (198.0, 132.0, "outside_garage"),
        (192.0, 40.0, "t_containers"),
        (49.5, 45.0, "outside_silo"),
    ],
}


BOT_ARCHETYPES = ("entry", "sniper", "anchor", "support", "balanced")

#: What each archetype carries. A bot holds a loadout like anyone else, so
#: a match against bots shows the roster rather than five rifles.
BOT_LOADOUTS: dict[str, dict[str, str]] = {
    "entry": {"primary": "smg", "secondary": "pistol"},
    "sniper": {"primary": "sniper", "secondary": "hand_cannon"},
    "anchor": {"primary": "breacher", "secondary": "pistol"},
    "support": {"primary": "raider", "secondary": "pistol"},
    "balanced": {"primary": "assault", "secondary": "pistol"},
}


# -- team play --------------------------------------------------------------
#
# Each bot used to decide alone: attackers split across the sites by a hash of
# their id, defenders walked to a site and stood on its centre, and a sound was
# investigated by whichever bot happened to hear it. `Tactics` is the team's
# shared head, one per room. Attackers pick one site a round and go together
# (an execute, a split over two approaches, and a lurker); defenders spread
# over hold spots and rotate together on a call. It decides *where*; each
# `BotBrain` still decides how to walk there, what to shoot and when.

#: Seconds into a live round by which the attackers go even if not everybody
#: has reached the staging point — somebody always gets caught on the way.
EXECUTE_BY = 30.0
#: Seconds into the round a lurker holds its spot before joining the site.
LURK_UNTIL = 50.0
#: An attacker this close to its staging point counts as staged.
STAGED = 6.0
#: Something seen or heard this close to a site is a call for that site.
CALL_RADIUS = 40.0
#: How long a call stands, in seconds.
CALL_TTL = 15.0
#: Cover nodes this close to a site are hold spots for its defenders.
HOLD_RADIUS = 32.0
#: How close a bot stands to a lineup's spot before throwing it, and how close
#: its aim has to be, in cubes and radians. A cube off moves the landing about a
#: cube, which a ten-cube smoke forgives.
LINEUP_STAND = 0.8
LINEUP_AIM = 0.02
#: A team goal is re-asked this often, so the plan moving on reaches the bots.
TEAM_GOAL_TTL = 1.0


@dataclass(frozen=True, slots=True)
class Lineup:
    """A grenade thrown from a spot at an angle, declared in the map JSON.

    `lineups: [{"id", "site", "kind", "from": [x, y], "yaw", "pitch", "route",
    "land": [x, y]}]`, angles in degrees with the spawns' convention (0 = +x,
    90 = +y; pitch up is positive). Thrown by an attacker staging for `site`
    along `route`, through the same `Command.throw` a player sends — so where it
    lands is wherever the grenade physics puts it, which
    `tools/hassault_lineups.py` and `test_hassault_bot_teamplay.py` check
    against `land`.
    """

    id: str
    site: str
    kind: str
    x: float
    y: float
    yaw: float
    pitch: float
    route: str
    land: tuple[float, float]
    power: float | None = None
    jump_throw: bool = False
    side: str = "T"
    purpose: str = ""
    throw_style: str = "overhand"
    from_z: float | None = None
    land_z: float | None = None

    @property
    def slot(self) -> int:
        return grenades.GRENADES.index(grenades.BY_ID[self.kind])


@lru_cache(maxsize=32)
def lineups(map_name: str) -> tuple[Lineup, ...]:
    """The map's lineups, or none. Read beside the map, like the nav graph."""
    path = mapsource.source_path(map_name.lower())
    if path is None:
        return ()
    try:
        raw = json.loads(path.read_text(encoding="utf-8")).get("lineups", [])
    except (OSError, ValueError):
        return ()
    out = []
    for row in raw if isinstance(raw, list) else []:
        try:
            if row["kind"] not in grenades.BY_ID:
                continue
            from_coords = row["from"]
            land_coords = row["land"]
            out.append(
                Lineup(
                    id=str(row["id"]),
                    site=str(row["site"]),
                    kind=str(row["kind"]),
                    x=float(from_coords[0]),
                    y=float(from_coords[1]),
                    yaw=math.radians(float(row["yaw"])),
                    pitch=math.radians(float(row["pitch"])),
                    route=str(row.get("route", "")),
                    land=(float(land_coords[0]), float(land_coords[1])),
                    power=float(row["power"]) if "power" in row else None,
                    jump_throw=bool(row.get("jumpThrow", False)),
                    side=str(row.get("side", "T")),
                    purpose=str(row.get("purpose", "")),
                    throw_style=str(row.get("throwStyle", "overhand")),
                    from_z=float(from_coords[2]) if len(from_coords) >= 3 else None,
                    land_z=float(land_coords[2]) if len(land_coords) >= 3 else None,
                )
            )
        except (KeyError, TypeError, ValueError, IndexError):
            continue
    return tuple(out)


@dataclass(slots=True)
class Call:
    """Where the enemy was last seen or heard near a site, for one team."""

    site: str
    x: float
    y: float
    until: float


class Tactics:
    """One room's shared bot plan. See the comment above `EXECUTE_BY`."""

    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed)
        #: Seconds of room time, advanced by `hear`.
        self.clock = 0.0
        #: Which round the plan below is for: `(round, attackers)`.
        self.key: tuple[int, int] | None = None
        self.site: str | None = None
        self.style = "execute"
        #: Attacker bot id -> "execute" | "lurk".
        self.roles: dict[str, str] = {}
        #: Attacker bot id -> where it waits for the group before the site.
        self.stage: dict[str, tuple[float, float]] = {}
        #: Bot id -> the lineup it throws on the way.
        self.lineup: dict[str, Lineup] = {}
        #: Lineup ids thrown (or given up on) this round.
        self.thrown: set[str] = set()
        self.lurk: tuple[float, float] | None = None
        self.go = False
        #: Defender bot id -> (x, y, site id) it holds, and its site's anchor.
        self.holds: dict[str, tuple[float, float, str]] = {}
        self.anchors: set[str] = set()
        self.calls: dict[int, Call] = {}
        #: Last tick's noises, kept past the broadcast that empties
        #: `room.noises` — bots think at the *top* of the next tick, by which
        #: time the room's own list is always empty.
        self.heard: list = []

    # -- information --------------------------------------------------------

    def report(self, room: MatchRoom, team: int, x: float, y: float) -> None:
        """`team` saw or heard an enemy at `(x, y)`: a call if it is near a site."""
        sites = getattr(room.mode, "sites", None) or []
        near = min(sites, key=lambda s: math.hypot(s.x - x, s.y - y), default=None)
        if near is None or math.hypot(near.x - x, near.y - y) > CALL_RADIUS:
            return
        self.calls[team] = Call(near.id, x, y, self.clock + CALL_TTL)

    def call(self, team: int) -> Call | None:
        c = self.calls.get(team)
        return c if c is not None and c.until > self.clock else None

    # -- the round plan -----------------------------------------------------

    def plan(self, room: MatchRoom, state, sites) -> None:
        """Make this round's plan once, when the round changes."""
        key = (state.round, state.attackers)
        if key == self.key:
            return
        self.key = key
        self.thrown.clear()
        self.calls.clear()
        self.go = False
        self.roles.clear()
        self.stage.clear()
        self.lineup.clear()
        self.holds.clear()
        self.anchors.clear()
        self.lurk = None
        if not sites:
            return
        name = _map_name(room)
        team_bots = {
            t: sorted(
                (
                    p
                    for p in room.players.values()
                    if p.brain is not None and p.team == t
                ),
                key=lambda p: p.id,
            )
            for t in (0, 1)
        }
        attackers = team_bots.get(state.attackers, [])
        defenders = team_bots.get(1 - state.attackers, [])

        target = self.rng.choice(sites)
        self.site = target.id
        mine = [lu for lu in lineups(name) if lu.site == target.id and lu.side == "T"]
        routes = sorted({lu.route for lu in mine})
        self.rng.shuffle(routes)
        self.style = (
            "split"
            if len(routes) >= 2 and len(attackers) >= 4 and self.rng.random() < 0.4
            else "execute"
        )
        movers = list(attackers)
        others = [s for s in sites if s.id != target.id]
        snipers = [p for p in movers if p.brain.archetype == "sniper"]
        if snipers and len(attackers) >= 3 and others:
            lurker = snipers[0]
            movers.remove(lurker)
            self.roles[lurker.id] = "lurk"
            self.lurk = self._lurk_spot(name, others[0], target)
        taken: dict[str, int] = {}
        for i, p in enumerate(movers):
            self.roles[p.id] = "execute"
            route = (
                routes[i % 2]
                if self.style == "split"
                else (routes[0] if routes else "")
            )
            group = [lu for lu in mine if lu.route == route]
            if not group:
                continue
            k = taken.get(route, 0)
            taken[route] = k + 1
            if k < len(group):
                self.lineup[p.id] = group[k]
            spot = group[min(k, len(group) - 1)]
            self.stage[p.id] = (spot.x, spot.y)

        # Defenders: spread over the sites, anchors first, then over each
        # site's hold spots — its centre and the cover nodes round it.
        order = sorted(defenders, key=lambda p: (p.brain.archetype != "anchor", p.id))
        per_site: dict[str, list] = {s.id: [] for s in sites}
        for i, p in enumerate(order):
            per_site[sites[i % len(sites)].id].append(p)
        cover = TACTICAL_COVER_NODES.get(name, [])
        for site in sites:
            spots = [plant_spot(room, site)] + [
                (x, y)
                for x, y, _ in cover
                if math.hypot(x - site.x, y - site.y) <= HOLD_RADIUS
            ]
            self.rng.shuffle(spots)
            for k, p in enumerate(per_site[site.id]):
                x, y = spots[k % len(spots)]
                self.holds[p.id] = (x, y, site.id)
                if k == 0:
                    self.anchors.add(p.id)

    def _lurk_spot(self, name: str, other, target) -> tuple[float, float]:
        """A cover node near the site not being hit, to catch the rotation."""
        cover = [
            (x, y)
            for x, y, _ in TACTICAL_COVER_NODES.get(name, [])
            if math.hypot(x - target.x, y - target.y) > HOLD_RADIUS
        ]
        if not cover:
            return (other.x, other.y)
        cover.sort(key=lambda c: math.hypot(c[0] - other.x, c[1] - other.y))
        return self.rng.choice(cover[:2])

    def update(self, room: MatchRoom, round_t: float) -> None:
        """Whether the attackers go: everybody staged and the utility out, or
        `EXECUTE_BY`."""
        if self.go:
            return
        if round_t >= EXECUTE_BY:
            self.go = True
            return
        staged = True
        for bot_id, (x, y) in self.stage.items():
            p = room.players.get(bot_id)
            if p is None or not p.alive:
                continue
            if math.hypot(p.state.x - x, p.state.y - y) > STAGED:
                staged = False
                break
        pending = [
            lu
            for bot_id, lu in self.lineup.items()
            if lu.id not in self.thrown
            and (p := room.players.get(bot_id)) is not None
            and p.alive
        ]
        self.go = staged and not pending


def tactics(room: MatchRoom) -> Tactics:
    """The room's shared plan, made on first use."""
    t = getattr(room, "bot_tactics", None)
    if t is None:
        t = Tactics(room.rng.randrange(1 << 30))
        room.bot_tactics = t
    return t


def hear(room: MatchRoom, elapsed: float) -> None:
    """End of a room tick: what each team heard, before the broadcast empties it.

    A noise near a site that a living bot of the other team was in earshot of
    becomes that team's call, which is how a defender two rooms away rotates
    on a teammate's footsteps rather than on its own ears alone.
    """
    if not any(p.brain is not None for p in room.players.values()):
        return
    t = tactics(room)
    t.clock += elapsed
    t.heard = list(room.noises)
    for n in t.heard:
        if n.source_team < 0:
            continue
        for p in room.players.values():
            if (
                p.brain is not None
                and p.alive
                and p.team != n.source_team
                and math.hypot(p.state.x - n.x, p.state.y - n.y) <= n.loudness
            ):
                t.report(room, p.team, n.x, n.y)
                break


def defuse_goal(room: MatchRoom, me: MatchPlayer, mode) -> Goal | None:
    """Where the team plan puts this bot in a bomb round with no bomb down.

    Called by `Defuse.bot_goal` after the planted and dropped cases, which
    stay every bot's business whatever the plan says.
    """
    state = mode.state
    sites = mode.sites
    if not sites:
        return None
    t = tactics(room)
    t.plan(room, state, sites)
    from backend.modules.hassault.modes import defuse as _defuse

    round_t = (
        _defuse.ROUND_TIME - state.remaining if state.phase == _defuse.LIVE else 0.0
    )
    t.update(room, round_t)
    by_id = {s.id: s for s in sites}
    target = by_id.get(t.site or "", sites[0])

    if me.team == state.attackers:
        px, py = plant_spot(room, target)
        site_goal = Goal(
            x=px,
            y=py,
            z=target.z,
            use=state.bomb.carrier == me.id,
            radius=target.radius * 0.6,
            expires_in=TEAM_GOAL_TTL,
        )
        role = t.roles.get(me.id, "execute")
        # The bomb never lurks: a lurker who picked it up (or was handed it)
        # would hold it at the other site for most of the round.
        if (
            role == "lurk"
            and t.lurk is not None
            and round_t < LURK_UNTIL
            and state.bomb.carrier != me.id
        ):
            others = [s for s in sites if s.id != target.id] or [target]
            return Goal(
                x=t.lurk[0],
                y=t.lurk[1],
                z=target.z,
                radius=3.0,
                hold=True,
                face=(others[0].x, others[0].y),
                expires_in=TEAM_GOAL_TTL,
            )
        stage = t.stage.get(me.id)
        if stage is not None and not t.go:
            lu = t.lineup.get(me.id)
            throwing = lu is not None and lu.id not in t.thrown
            return Goal(
                x=stage[0],
                y=stage[1],
                z=target.z,
                radius=LINEUP_STAND * 0.5 if throwing else STAGED,
                hold=not throwing,
                face=(target.x, target.y),
                expires_in=TEAM_GOAL_TTL,
            )
        return site_goal

    call = t.call(me.team)
    hold = t.holds.get(me.id)
    if call is not None and (
        hold is None or (hold[2] != call.site and me.id not in t.anchors)
    ):
        site = by_id.get(call.site, target)
        px, py = plant_spot(room, site)
        return Goal(
            x=px,
            y=py,
            z=site.z,
            radius=site.radius * 0.6,
            hold=True,
            face=(call.x, call.y),
            expires_in=TEAM_GOAL_TTL,
        )
    if hold is None:
        site = sites[hash(me.id) % len(sites)]
        px, py = plant_spot(room, site)
        return Goal(x=px, y=py, z=site.z, radius=site.radius)
    site = by_id[hold[2]]
    face = _enemy_side(room, me, site)
    return Goal(
        x=hold[0],
        y=hold[1],
        z=site.z,
        radius=2.5,
        hold=True,
        face=face,
        expires_in=TEAM_GOAL_TTL,
    )


def plant_spot(room: MatchRoom, site) -> tuple[float, float]:
    """Where to send a bot for `site`: its nearest walkable point.

    The map's nav graph snaps its `site_<id>` node to the nearest cell a body
    walks onto, and a site's centre is often not one (Office A's is under the
    boardroom table). Sent at the centre, a carrier stopped short of the goal
    radius and stood a step away from planting for the whole round.
    """
    graph = nav.load(_map_name(room))
    if graph is not None:
        for x, y, label in graph.nodes:
            if (
                label == f"site_{site.id}"
                and math.hypot(x - site.x, y - site.y) <= site.radius * 0.8
            ):
                return (x, y)
    return (site.x, site.y)


def _enemy_side(room: MatchRoom, me: MatchPlayer, site) -> tuple[float, float]:
    """Where a defender on `site` should look: towards the enemy spawns.

    By the mode's `spawn_end`: in a bomb round the spawns belong to the
    attacking *role*, not to a team, so a half-time swap moves both."""
    spawn_end = getattr(room.mode, "spawn_end", None)
    end = spawn_end(1 - me.team) if spawn_end else 1 - me.team
    enemy = [
        (s.x + 0.5, s.y + 0.5) for s in room.spawns if getattr(s, "attr2", None) == end
    ]
    if not enemy:
        return (site.x, site.y)
    return (
        sum(e[0] for e in enemy) / len(enemy),
        sum(e[1] for e in enemy) / len(enemy),
    )


class BotBrain:
    """One bot's mind. Ticked once per server tick by `MatchRoom._think`."""

    def __init__(
        self,
        skill: str = DEFAULT_SKILL,
        seed: int | None = None,
        archetype: str = "balanced",
    ) -> None:
        self.skill = SKILLS.get(skill, SKILLS[DEFAULT_SKILL])
        self.rng = random.Random(seed)
        self.archetype = archetype if archetype in BOT_ARCHETYPES else "balanced"
        self.target_id: str | None = None
        self.seen_at = 0.0
        self.retarget_in = 0.0
        # Wandering aim error, in radians, re-drawn slowly rather than every tick:
        # per-tick noise averages out to a perfect shot at 20 Hz.
        self.error_yaw = 0.0
        self.error_pitch = 0.0
        self.error_in = 0.0
        self.strafe_dir = 1.0
        self.strafe_in = 0.0
        self.roam: tuple[float, float] | None = None
        self.roam_in = 0.0
        self.investigate: tuple[float, float] | None = None
        self.investigate_in = 0.0
        self.throw_in = 2.0 + self.rng.random() * 4.0
        #: Where the last target was when this bot last saw it. What a blinded
        #: bot backs away from, since it can no longer see what to shoot at.
        self.last_seen: tuple[float, float] | None = None
        #: Seconds left looking away from a flash this bot threw, and which way.
        #: A bot that throws a flash and keeps staring at it blinds itself, which
        #: is what bots did for as long as flashes had no effect on them.
        self.avert_in = 0.0
        self.avert_yaw = 0.0
        #: The objective the mode wants this bot on, and how long it may chase it.
        #:
        #: The timeout is not politeness. Bots stick on concave geometry, and a
        #: goal with no expiry parks a whole team against a wall for the match —
        #: which reads as "the mode is broken" rather than "the pathing is dumb".
        #: When it lapses the bot falls back to roaming, which is always
        #: available.
        self.goal: Goal | None = None
        self.goal_in = 0.0
        self.switch_in = 0.0
        self.stuck_in = STUCK_WINDOW
        self.last_pos = (0.0, 0.0)
        self.moved = 0.0
        self.avoid_bias = 0.0
        self.buy_in = 0.0
        #: Waypoints to `route_to`, nearest first, from the map's graph. Empty
        #: while the straight line is walkable or the map has no graph.
        self.route: list[tuple[float, float]] = []
        self.route_to: tuple[float, float] | None = None
        self.route_in = 0.0
        self.line_in = 0.0
        self.direct = True

    # -- perception ---------------------------------------------------------

    def _visible(self, room: MatchRoom, me: MatchPlayer, other: MatchPlayer) -> bool:
        """Whether `other` is in front of `me`, in range, and not behind a wall.

        Uses the same `raycast_world` weapons use, so a bot never shoots at
        something it could not have hit — and never fails to see something it
        could.
        """
        # A white screen shows nothing. Asked here, where the bot decides what it
        # can see, rather than in the aim — the same reason the smoke is: a flash
        # that only humans have to respect is not a mechanic.
        if me.flash >= grenades.FLASH_BLIND:
            return False
        dx = other.state.x - me.state.x
        dy = other.state.y - me.state.y
        distance = math.hypot(dx, dy)
        if distance > self.skill.view_range:
            return False
        if distance > 0.1:
            bearing = math.atan2(dy, dx)
            if abs(_wrap(bearing - me.state.yaw)) > self.skill.fov:
                return False
        eye = weapons.eye_position(me.state.x, me.state.y, me.state.z)
        target = weapons.eye_position(other.state.x, other.state.y, other.state.z)
        vx, vy, vz = target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]
        length = math.sqrt(vx * vx + vy * vy + vz * vz)
        if length < 1e-6:
            return True
        reach = weapons.raycast_world(
            room.world, eye, (vx / length, vy / length, vz / length), length
        )
        # Half a cube of slack: the ray ends *at* the target, and a heightfield
        # cell it grazes on the way should not count as cover.
        if reach < length - 0.5:
            return False
        # A smoke is cover too. Asked here rather than only in the renderer,
        # because a cloud that only humans have to respect is not a mechanic —
        # it is a handicap: a bot would keep shooting straight through the one
        # thing a player threw to stop being shot.
        return not room.smoked(eye, target)

    def _acquire(
        self, room: MatchRoom, me: MatchPlayer, dt: float
    ) -> MatchPlayer | None:
        current = room.players.get(self.target_id or "")
        if current is not None and (
            not current.alive
            or current.team == me.team
            or not self._visible(room, me, current)
        ):
            current = None
            self.target_id = None

        self.retarget_in -= dt
        if current is not None and self.retarget_in > 0:
            return current

        self.retarget_in = 0.3
        best: MatchPlayer | None = None
        best_distance = math.inf
        for other in room.players.values():
            if other.id == me.id or other.team == me.team or not other.alive:
                continue
            if not self._visible(room, me, other):
                continue
            distance = math.hypot(
                other.state.x - me.state.x, other.state.y - me.state.y
            )
            if distance < best_distance:
                best, best_distance = other, distance

        if best is None:
            return current
        if best.id != self.target_id:
            self.target_id = best.id
            # A sighting is the team's, not just this bot's: near a site it is a
            # call the others rotate on.
            tactics(room).report(room, me.team, best.state.x, best.state.y)
            # The reaction delay is charged from the moment of acquisition, so a
            # bot that walks into the open is shootable before it shoots.
            self.seen_at = 0.0
        return best

    # -- steering -----------------------------------------------------------

    def _clear_ahead(self, room: MatchRoom, me: MatchPlayer, heading: float) -> bool:
        return physics.can_stand(
            room.world,
            me.state.x + math.cos(heading) * PROBE_AHEAD,
            me.state.y + math.sin(heading) * PROBE_AHEAD,
            me.state.z,
        )

    def _steer(self, room: MatchRoom, me: MatchPlayer, wanted: float) -> float:
        """The nearest heading to `wanted` the bot can actually walk.

        `avoid_bias` makes it try the same side first for a moment after an
        avoidance, so it commits to going *round* an obstacle rather than
        oscillating in front of it.
        """
        offsets = AVOID_OFFSETS
        if self.avoid_bias < 0:
            offsets = tuple(-o for o in AVOID_OFFSETS)
        for offset in offsets:
            heading = wanted + offset
            if self._clear_ahead(room, me, heading):
                if offset:
                    self.avoid_bias = 1.0 if offset > 0 else -1.0
                return heading
        return wanted + math.pi

    def _toward(
        self, room: MatchRoom, me: MatchPlayer, x: float, y: float, dt: float
    ) -> float:
        """The heading to walk to reach `(x, y)`: straight there, or along the graph.

        Straight whenever the line is walkable, so a bot in the open moves exactly
        as it always did. Only when it is not, and the map has a graph, does the
        bot plan a route and head for its next waypoint. Every `LINE_CHECK` it
        also checks whether it can already walk to the waypoint after that one,
        and skips ahead if so, so it cuts corners rather than touching every node.
        """
        graph = nav.load(_map_name(room))
        if graph is None:
            return math.atan2(y - me.state.y, x - me.state.x)
        here = (me.state.x, me.state.y)
        if math.hypot(x - here[0], y - here[1]) < WAYPOINT_REACHED * 2:
            # Close enough to steer the rest: the point itself may be one no
            # body fits at (a door's frame, a site under its table).
            return math.atan2(y - me.state.y, x - me.state.x)
        if (
            self.route_to is None
            or math.hypot(x - self.route_to[0], y - self.route_to[1]) > SAME_DESTINATION
        ):
            self.route_to = (x, y)
            self.route = []
            self.line_in = 0.0
        self.line_in -= dt
        self.route_in -= dt
        if self.line_in <= 0:
            self.line_in = LINE_CHECK
            self.direct = nav.walkable(room.world, *here, x, y)
            if self.direct:
                self.route = []
            elif not self.route or self.route_in <= 0:
                self.route = nav.path(room.world, graph, here, (x, y)) or []
                self.route_in = REPLAN
            elif len(self.route) > 1 and nav.walkable(
                room.world, *here, *self.route[1]
            ):
                self.route.pop(0)
        # A waypoint is passed when the bot is near it *and* can walk on from
        # here: some are gateways a step wide (Dust II's one-cube strip up to
        # B), and popping one from 2.5 cubes off left the bot below a ledge it
        # could not climb, walking at it for the rest of the round.
        while len(self.route) > 1:
            gap = math.hypot(self.route[0][0] - here[0], self.route[0][1] - here[1])
            if gap >= WAYPOINT_REACHED or (
                gap > WAYPOINT_EXACT
                and not nav.walkable(room.world, *here, *self.route[1])
            ):
                break
            self.route.pop(0)
        if (
            len(self.route) == 1
            and not self.direct
            and math.hypot(x - self.route[0][0], y - self.route[0][1])
            > SAME_DESTINATION
            and math.hypot(self.route[0][0] - here[0], self.route[0][1] - here[1])
            < WAYPOINT_REACHED
        ):
            # At the end of a route that stops short (the nearest node to a goal
            # no walk ends at): steer straight on and let a wedge's hop do the
            # rest, rather than stand on the node until the goal expires.
            return math.atan2(y - me.state.y, x - me.state.x)
        tx, ty = self.route[0] if self.route and not self.direct else (x, y)
        return math.atan2(ty - me.state.y, tx - me.state.x)

    def _objective(self, room: MatchRoom, me: MatchPlayer, dt: float) -> Goal | None:
        """What the mode wants of this bot, cached until it expires.

        Cached rather than asked twice a tick, because it *is* asked from two
        places — where to walk, and whether to hold the action key — and those
        two disagreeing about which objective is being pursued is a bot that
        walks to one site while trying to plant on another.

        A mode with no opinion is re-asked in a second rather than every tick:
        `bot_goal` walks the room, and deathmatch will keep saying no.
        """
        self.goal_in -= dt
        if self.goal is None or self.goal_in <= 0:
            self.goal = room.mode.bot_goal(room, me)
            self.goal_in = self.goal.expires_in if self.goal else 1.0
        return self.goal

    def _pick_roam(self, room: MatchRoom, me: MatchPlayer) -> None:
        """Somewhere to go when there is nobody to fight.

        Spawn points, because they are the only positions in the file that are
        known to be standable and are spread across the playable area — a random
        cell is usually inside a wall.

        **Enemy** spawns first. A bot that wanders uniformly is nearly useless on
        a 256-cube map: four of them will happily spend a minute never meeting,
        which is what "add some bots" is supposed to prevent. Heading for the
        other side's spawns funnels both teams into the middle, and it is map
        knowledge rather than player knowledge — the bot is not tracking anyone,
        it is walking towards where the enemy comes from.
        """
        # Check if bot has an active tactical squad command
        cmd = getattr(me, "squad_command", None)
        if cmd:
            cmd_type = cmd.get("type", "")
            tx, ty, _ = cmd.get("target", (me.state.x, me.state.y, me.state.z))
            if cmd_type == "HOLD":
                self.roam = (me.state.x, me.state.y)
                self.roam_in = 6.0
                return
            elif cmd_type in ("BREACH", "COVER", "REGROUP", "SMOKE"):
                self.roam = (tx, ty)
                self.roam_in = 6.0
                return

        enemy = 1 - me.team
        tactical_pts = TACTICAL_COVER_NODES.get(_map_name(room), [])
        valid_tactical = [
            (pt[0], pt[1])
            for pt in tactical_pts
            if math.hypot(pt[0] - me.state.x, pt[1] - me.state.y) > 8
        ]
        # 45% chance to patrol/hold a tactical cover node (forklift, racks, catwalk)
        if valid_tactical and self.rng.random() < 0.45:
            self.roam = self.rng.choice(valid_tactical)
            self.roam_in = 9.0
            return

        options = [
            (s.x + 0.5, s.y + 0.5)
            for s in room.spawns
            if getattr(s, "attr2", None) == enemy
            and math.hypot(s.x - me.state.x, s.y - me.state.y) > 8
        ]
        if not options:
            # Deathmatch spawns (AC marks them `attr2 == 100`) and maps with no
            # team spawns at all both land here.
            options = [
                (s.x + 0.5, s.y + 0.5)
                for s in room.spawns
                if math.hypot(s.x - me.state.x, s.y - me.state.y) > 12
            ]
        if options:
            self.roam = self.rng.choice(options)
        else:
            angle = self.rng.random() * math.tau
            span = 20.0
            self.roam = (
                me.state.x + math.cos(angle) * span,
                me.state.y + math.sin(angle) * span,
            )
        self.roam_in = 12.0

    # -- weapons ------------------------------------------------------------

    @staticmethod
    def _has_rounds(me: MatchPlayer, index: int) -> bool:
        weapon = weapons.weapon_at(index)
        if weapon.mag <= 0:
            return True  # the knife never runs out
        reserve = me.reserve.get(index, 0)
        return me.ammo.get(index, 0) > 0 or reserve != 0

    def _choose_weapon(self, me: MatchPlayer, distance: float, dt: float) -> int:
        """Pick a weapon for the range, but not more often than every couple of
        seconds — a bot that reconsiders every tick spends the match switching.

        The dry-weapon case skips the timer entirely. Waiting two seconds to
        notice you are holding an empty rifle is exactly the moment you die, and
        it is also how a bot ends a long match standing still pulling a trigger
        that does nothing.
        """
        dry = not self._has_rounds(me, me.weapon)
        self.switch_in -= dt
        if self.switch_in > 0 and not dry:
            return -1
        # From what is in hand, never the whole table: a switch to anything
        # else is refused. The primary unless it is the wrong tool for the
        # range — a scoped rifle up close, a shotgun at distance — then the
        # sidearm.
        primary = me.loadout.get("primary", weapons.DEFAULT_WEAPON)
        secondary = me.loadout.get("secondary", 1)
        kind = weapons.weapon_at(primary).visual
        wrong_tool = (kind == "sniper" and distance < 16) or (
            kind == "shotgun" and distance > 40
        )
        index = secondary if wrong_tool else primary
        if not self._has_rounds(me, index):
            # Second choice is whatever still has rounds, nearest slot first, so
            # a bot out of rifle ammo falls back to the sidearm rather than to
            # the knife.
            index = next(
                (
                    i
                    for i in sorted(
                        me.held or range(len(weapons.WEAPONS)),
                        key=lambda i: -weapons.WEAPONS[i].range,
                    )
                    if self._has_rounds(me, i)
                ),
                me.weapon,
            )
        if index == me.weapon:
            return -1
        self.switch_in = 2.5
        return index

    # -- the tick -----------------------------------------------------------

    def think(self, room: MatchRoom, me: MatchPlayer, dt: float) -> Command | None:
        from backend.modules.hassault.match import Command

        if not me.alive:
            # Nothing to say while dead. The room respawns on its own clock.
            self.target_id = None
            # And the goal goes with it: a respawned bot is somewhere else
            # entirely, and the mode's answer for where it should be now is
            # almost certainly different.
            self.goal = None
            return None
        dt = max(1e-3, min(dt, physics.MAX_STEP_DT))

        target = self._acquire(room, me, dt)
        yaw, pitch = me.state.yaw, me.state.pitch
        fire = False
        reload_now = False
        use = False
        switch = -1
        distance = math.inf

        self.error_in -= dt
        if self.error_in <= 0:
            self.error_in = 0.25 + self.rng.random() * 0.35
            self.error_yaw = self.rng.gauss(0.0, self.skill.aim_error)
            self.error_pitch = self.rng.gauss(0.0, self.skill.aim_error * 0.6)

        # Half-blind: the target is visible but the aim wanders, up to seven
        # times the bot's own error at the edge of `FLASH_BLIND`.
        dazed = _clamp(
            (me.flash - grenades.FLASH_DAZED)
            / (grenades.FLASH_BLIND - grenades.FLASH_DAZED),
            0.0,
            1.0,
        )
        blur = 1.0 + 6.0 * dazed

        if target is not None:
            self.seen_at += dt
            self.last_seen = (target.state.x, target.state.y)
            dx = target.state.x - me.state.x
            dy = target.state.y - me.state.y
            distance = math.hypot(dx, dy)
            # Aim at the chest rather than the feet or the head: the head is a
            # 1-cube band, and a bot that aims for it with any error at all
            # mostly shoots over people.
            dz = (target.state.z + PLAYER_EYE_HEIGHT * 0.75) - (
                me.state.z + PLAYER_EYE_HEIGHT
            )
            wanted_yaw = math.atan2(dy, dx) + self.error_yaw * blur
            wanted_pitch = (
                math.atan2(dz, max(distance, 0.001)) + self.error_pitch * blur
            )
            limit = self.skill.turn_rate * dt
            yaw = me.state.yaw + _clamp(_wrap(wanted_yaw - me.state.yaw), -limit, limit)
            pitch = me.state.pitch + _clamp(
                wanted_pitch - me.state.pitch, -limit, limit
            )
            pitch = _clamp(pitch, -1.5, 1.5)

            switch = self._choose_weapon(me, distance, dt)
            weapon = weapons.weapon_at(switch if switch >= 0 else me.weapon)
            # Measured against where the bot *thinks* it is aiming, error and
            # all — so it pulls the trigger with confidence and then misses by
            # `error_yaw`. Subtracting the error back out here would produce the
            # opposite and much worse behaviour: a bot that simply holds fire
            # until it is perfectly on target, and so never misses.
            aim_off = abs(_wrap(wanted_yaw - yaw))
            if me.ammo.get(me.weapon, 0) <= 0 and weapon.mag > 0:
                reload_now = True
            elif (
                self.seen_at >= self.skill.reaction
                and aim_off <= self.skill.fire_angle
                and distance <= weapon.range * 0.85
            ):
                fire = True
        else:
            self.seen_at = 0.0
            # Reload in the quiet, which is when a human does it too.
            weapon = weapons.weapon_at(me.weapon)
            if weapon.mag > 0 and me.ammo.get(me.weapon, 0) < weapon.mag * 0.4:
                reload_now = True
            # Acoustic perception: listen to nearby noises
            self.investigate_in -= dt
            if self.investigate_in <= 0:
                self.investigate = None
            if self.investigate is None and hasattr(room, "noises"):
                # The room's own list is empty by the time a bot thinks on a
                # live server (the broadcast clears it after the tick that made
                # it), so last tick's noises come from the team's `heard`.
                for noise in [*room.noises, *tactics(room).heard]:
                    if noise.source != me.id:
                        other_p = room.players.get(noise.source)
                        if other_p and other_p.team != me.team and other_p.alive:
                            dist_noise = math.hypot(
                                noise.x - me.state.x, noise.y - me.state.y
                            )
                            if dist_noise <= noise.loudness:
                                self.investigate = (noise.x, noise.y)
                                self.investigate_in = 2.5 + self.rng.random() * 1.5
                                break

        # -- where to walk --------------------------------------------------
        #: Holding a spot (the team plan's `Goal.hold`) or lining up a throw:
        #: no movement keys, look at `face`.
        stand = False
        walk = False
        face: tuple[float, float] | None = None
        self.strafe_in -= dt
        if self.strafe_in <= 0:
            self.strafe_in = 0.7 + self.rng.random() * 1.1
            self.strafe_dir = -self.strafe_dir

        # The bomb carrier keeps walking its objective through a fight it is not
        # in close: the duel steering below advances on a far target, and on an
        # open map that walked the bomb away from the site for a minute at a time
        # (measured on Inferno: five of nine rounds timed out with the carrier
        # alive and trading shots 100+ cubes from either site). It still aims
        # and fires — this only changes its feet.
        carrying = getattr(getattr(room.mode, "state", None), "bomb", None)
        carrying = carrying is not None and carrying.carrier == me.id
        if target is not None and not (carrying and distance > CLOSE_RANGE):
            bearing = math.atan2(
                target.state.y - me.state.y, target.state.x - me.state.x
            )
            # Cover-seeking / retreat under fire or while reloading
            if reload_now or getattr(me, "health", 100.0) < 35:
                wanted_heading = bearing + math.pi + self.strafe_dir * 0.8
            elif distance < CLOSE_RANGE:
                wanted_heading = bearing + math.pi + self.strafe_dir * 0.6
            elif distance > LONG_RANGE:
                wanted_heading = bearing + self.strafe_dir * 0.35
            else:
                wanted_heading = bearing + self.strafe_dir * 1.15
        elif me.flash >= grenades.FLASH_BLIND and self.last_seen is not None:
            # Blind, with somebody last seen out there: back away from where
            # they were rather than walk on to an objective through them. What a
            # flashed player does, and what makes a flash worth throwing at a
            # bot — one that kept walking its route would barely notice.
            wanted_heading = (
                math.atan2(
                    self.last_seen[1] - me.state.y, self.last_seen[0] - me.state.x
                )
                + math.pi
                + self.strafe_dir * 0.5
            )
        else:
            goal = self._objective(room, me, dt)
            if goal is not None:
                gap = math.hypot(goal.x - me.state.x, goal.y - me.state.y)
                if gap <= goal.radius:
                    self.goal_in = 0.0
                    if goal.hold:
                        stand = True
                        face = goal.face
                if gap < 3.0 and goal.radius < 1.0:
                    # Closing on a lineup spot: walk, so it stops on it.
                    walk = True
                wanted_heading = self._toward(room, me, goal.x, goal.y, dt)
            elif self.investigate is not None:
                # Steer towards investigated sound source
                if (
                    math.hypot(
                        self.investigate[0] - me.state.x,
                        self.investigate[1] - me.state.y,
                    )
                    < 2.5
                ):
                    self.investigate = None
                    self._pick_roam(room, me)
                    assert self.roam is not None
                    wanted_heading = self._toward(room, me, *self.roam, dt)
                else:
                    wanted_heading = self._toward(room, me, *self.investigate, dt)
            else:
                self.roam_in -= dt
                if self.roam is None or self.roam_in <= 0:
                    self._pick_roam(room, me)
                assert self.roam is not None
                if math.hypot(self.roam[0] - me.state.x, self.roam[1] - me.state.y) < 4:
                    self._pick_roam(room, me)
                wanted_heading = self._toward(room, me, *self.roam, dt)

        # **Outside the fight/roam branch on purpose.** A bot standing on the
        # objective holds the action key whether or not it can see somebody:
        # planting is a commitment, and one that breaks off every time an enemy
        # appears never plants at all. Measured — on the larger of the two defuse
        # maps every round timed out with the bomb still in a bot's hands until
        # this moved out of the `else`.
        objective = self._objective(room, me, dt)
        if objective is not None and objective.use:
            gap = math.hypot(objective.x - me.state.x, objective.y - me.state.y)
            use = use or gap <= objective.radius

        # -- a lineup -------------------------------------------------------
        #
        # On the spot of the grenade the team plan gave it: stop, turn to the
        # lineup's angle and throw it through `Command.throw`, like a player.
        lineup: Lineup | None = None
        if target is None and me.flash < grenades.FLASH_BLIND:
            plan = tactics(room)
            lu = plan.lineup.get(me.id)
            if (
                lu is not None
                and lu.id not in plan.thrown
                and math.hypot(lu.x - me.state.x, lu.y - me.state.y) <= LINEUP_STAND
            ):
                if me.nades.has(lu.slot):
                    lineup = lu
                    stand = True
                else:
                    # Nothing to throw: the group goes without it.
                    plan.thrown.add(lu.id)

        heading = self._steer(room, me, wanted_heading)
        self.avoid_bias *= 0.9

        # -- stuck detection ------------------------------------------------
        self.stuck_in -= dt
        self.moved += math.hypot(
            me.state.x - self.last_pos[0], me.state.y - self.last_pos[1]
        )
        self.last_pos = (me.state.x, me.state.y)
        jump = False
        if stand:
            # Standing still on purpose is not being wedged.
            self.stuck_in = STUCK_WINDOW
            self.moved = 0.0
        if self.stuck_in <= 0:
            if self.moved < STUCK_DISTANCE:
                # Wedged on geometry the probe was happy with — a lip, a corner,
                # a doorway it keeps clipping. Turn hard and try a hop.
                heading += self.rng.choice((-1.0, 1.0)) * (1.2 + self.rng.random())
                self.roam = None
                self.route = []
                jump = True
            self.stuck_in = STUCK_WINDOW
            self.moved = 0.0

        if target is not None and self.rng.random() < self.skill.jumpiness * dt:
            jump = True

        # -- crouch ---------------------------------------------------------
        #
        # Only at range, and never while jumping. This is the same trade a player
        # makes rather than a bot-only trick: a narrower hitbox and a braced shot
        # for most of its speed, which is survivable at forty cubes and suicide at
        # ten. Producing it here means it goes through `enqueue` like everything
        # else — a bot crouches by pressing the key, not by editing its own state.
        crouch = (
            target is not None
            and not jump
            and distance > LONG_RANGE * 0.6
            and self.rng.random() < self.skill.poise
        )

        # -- look where you are going ---------------------------------------
        #
        # With a target, `yaw` was already turned toward it above and the body
        # walks in whatever direction the strafe pattern asked for. With *no*
        # target there was nothing turning `yaw` at all, so a roaming bot kept
        # the yaw it spawned with for the whole match: it slid to its roam point
        # sideways or backwards, facing one fixed direction forever. That reads
        # from the outside as a model that cannot rotate rather than as an aim
        # bug, because every bot spawns level and most spawn facing the same way.
        #
        # So an untargeted bot turns toward where it is walking, rate-limited by
        # the same `turn_rate` its aim is — a bot that snapped instantly to each
        # new roam point would be the other tell — and levels its pitch off, so
        # one that lost a target while looking down does not roam staring at the
        # floor.
        #
        # After `heading` is final, deliberately: the stuck detector turns it
        # hard, and turning to face a heading the bot then abandons is what
        # produces the twitch.
        if target is None:
            limit = self.skill.turn_rate * dt
            if lineup is not None:
                yaw = yaw + _clamp(_wrap(lineup.yaw - yaw), -limit, limit)
                pitch = pitch + _clamp(lineup.pitch - pitch, -limit, limit)
            elif stand and face is not None:
                look = math.atan2(face[1] - me.state.y, face[0] - me.state.x)
                yaw = yaw + _clamp(_wrap(look - yaw), -limit, limit)
                pitch = pitch - _clamp(pitch, -limit, limit)
            else:
                yaw = yaw + _clamp(_wrap(heading - yaw), -limit, limit)
                pitch = pitch - _clamp(pitch, -limit, limit)
        if me.flash < grenades.FLASH_BLIND and target is None:
            self.last_seen = None

        # Movement is expressed in the player's own frame, so a bot that is aiming
        # one way and walking another — which is most of a firefight — needs the
        # heading rotated into it.
        relative = _wrap(heading - yaw)
        forward = 0.0 if stand else math.cos(relative)
        strafe = 0.0 if stand else math.sin(relative)

        # -- scope ----------------------------------------------------------
        #
        # A bot that picked a scoped weapon picked it *for the range*, so it uses
        # the scope for the same reason a player would. Without this the hip-fire
        # penalty would land entirely on the bots — `_choose_weapon` hands them
        # the sniper past `LONG_RANGE` and they would then fire it through a cone
        # twenty-seven times too wide, which reads as the bots getting worse
        # rather than as the scope being a mechanic.
        #
        # The second step is kept for genuinely long shots. It costs a bot
        # nothing to be at 4× — it has no screen to lose peripheral vision on —
        # so tying it to distance keeps the bot's zoom a consequence of the same
        # judgement a player makes instead of a free maximum.
        held = weapons.weapon_at(me.weapon)
        scoped = 0
        if held.zoom_levels and target is not None:
            scoped = 2 if distance > LONG_RANGE * 1.5 else 1

        # -- economy buy ----------------------------------------------------
        buy_item = -1
        self.buy_in -= dt
        if self.buy_in <= 0:
            self.buy_in = 0.5 + self.rng.random() * 0.4
            mode_state = getattr(room.mode, "state", None)
            can_buy = getattr(room.mode, "can_buy", None)
            index_of = getattr(room.mode, "catalog_index", None)
            # Asked of the mode, by id: the catalogue is built from the weapon
            # table, so its indexes are the mode's business, not a bot's. (This
            # used to read a `buy_open` flag no mode had, so bots never bought.)
            if can_buy and index_of and hasattr(me, "money") and can_buy(room, me):
                owned_weapons = getattr(me, "owned", set())
                owned_extras = getattr(me, "owned_extras", set())
                has_primary = any(
                    weapons.WEAPONS[slot].slot == "primary" for slot in owned_weapons
                )
                has_sidearm_upgrade = any(
                    weapons.WEAPONS[slot].slot == "secondary" and slot != 1
                    for slot in owned_weapons
                )
                side = weapons.side_of(getattr(me, "team", 0))
                round_no = getattr(mode_state, "round", 0)
                is_pistol_round = round_no in (1, 5) and me.money <= 1200
                # The grenade the team plan has this bot throw comes first once
                # there is a gun, or when there is no money for one anyway.
                planned = tactics(room).lineup.get(me.id)
                if (
                    planned is not None
                    and not me.nades.has(planned.slot)
                    and (has_primary or me.money < 1250)
                    and index_of(planned.kind) >= 0
                    and me.money >= 300
                ):
                    buy_item = index_of(planned.kind)
                elif is_pistol_round:
                    if (
                        me.money >= 650
                        and getattr(me, "armour", 0) < 100
                        and not has_sidearm_upgrade
                        and self.rng.random() < 0.7
                    ):
                        buy_item = index_of("vest")
                    elif me.money >= 700 and not has_sidearm_upgrade:
                        buy_item = index_of("hand_cannon")
                    elif (
                        me.money >= 400
                        and "defuser" not in owned_extras
                        and getattr(me, "team", 0)
                        != getattr(mode_state, "attackers", 0)
                    ):
                        buy_item = index_of("defuser")
                elif not has_primary:
                    rifle_id = (
                        "raider"
                        if side == "t"
                        else ("lancer_s" if self.rng.random() < 0.5 else "lancer")
                    )
                    rifle_price = weapons.WEAPON_BY_ID[rifle_id].price
                    if (
                        me.money >= 5750
                        and self.skill.name in ("hard", "expert")
                        and self.rng.random() < 0.30
                    ):
                        buy_item = index_of("sniper")
                    elif me.money >= rifle_price:
                        buy_item = index_of(rifle_id)
                    elif me.money >= 2700:
                        buy_item = index_of("assault")
                    elif me.money >= 1700 and self.rng.random() < 0.45:
                        buy_item = index_of("scout")
                    elif me.money >= 1800 and self.rng.random() < 0.4:
                        buy_item = index_of("shotgun")
                    elif side == "t" and me.money >= 1250:
                        buy_item = index_of("smg")
                    elif (
                        me.money >= 700 and not has_sidearm_upgrade and me.money < 1900
                    ):
                        buy_item = index_of("hand_cannon")
                elif (
                    getattr(me, "armour", 0) >= 100
                    and not getattr(me, "has_helmet", False)
                    and me.money >= 350
                ):
                    buy_item = index_of("armour")
                elif (
                    me.money >= 1000
                    and "armour" not in owned_extras
                    and getattr(me, "armour", 0) < 100
                ):
                    buy_item = index_of("armour")
                elif me.money >= 650 and getattr(me, "armour", 0) < 100:
                    buy_item = index_of("vest")
                elif (
                    me.money >= 400
                    and "defuser" not in owned_extras
                    and getattr(me, "team", 0) != getattr(mode_state, "attackers", 0)
                ):
                    buy_item = index_of("defuser")
                elif me.money >= 300 and not getattr(me, "owned_nades", set()):
                    buy_item = index_of("smoke" if self.rng.random() < 0.5 else "he")

        # -- tactical utility throw -----------------------------------------
        throw = False
        throw_nade = -1
        self.throw_in -= dt
        if self.throw_in <= 0 and target is not None:
            if 10.0 < distance < 38.0 and self.rng.random() < 0.12:
                counts = getattr(me.nades, "counts", {})
                # Not the one the team plan has this bot carry to a lineup.
                plan = tactics(room)
                kept = plan.lineup.get(me.id)
                reserved = kept.slot if kept and kept.id not in plan.thrown else -1
                for slot_idx in (1, 2, 0):  # Flashbang, Smoke, Frag
                    if slot_idx != reserved and counts.get(slot_idx, 0) > 0:
                        throw = True
                        throw_nade = slot_idx
                        self.throw_in = 6.0 + self.rng.random() * 4.0
                        break
            if throw and grenades.spec_at(throw_nade) is not None:
                spec = grenades.spec_at(throw_nade)
                assert spec is not None
                if spec.kind == "flash":
                    # Lobbed high so it arcs in over the target rather than
                    # flying flat at eye height, and then the bot turns its back
                    # on it until it has gone off.
                    pitch = _clamp(pitch + 0.45, -1.5, 1.5)
                    self.avert_in = spec.fuse + 0.25
                    self.avert_yaw = yaw + math.pi

        throw_power: float | None = None
        throw_jump = False
        if (
            lineup is not None
            and not throw
            and abs(_wrap(lineup.yaw - yaw)) <= LINEUP_AIM
            and abs(lineup.pitch - pitch) <= LINEUP_AIM
            and math.hypot(me.state.vel_x, me.state.vel_y) < 1.0
        ):
            # Aimed and settled: the angle is the lineup's to within
            # `LINEUP_AIM`, and the body nearly still, since a throw inherits
            # some of the thrower's velocity.
            throw = True
            throw_nade = lineup.slot
            throw_power = lineup.power
            throw_jump = lineup.jump_throw
            tactics(room).thrown.add(lineup.id)
            if lineup.kind == "flash":
                spec = grenades.BY_ID["flash"]
                self.avert_in = spec.fuse + 0.25
                self.avert_yaw = yaw + math.pi

        # -- look away from your own flash ----------------------------------
        #
        # After the throw block, because the throw itself must leave along the
        # aim it was given; every tick after it turns away and looks at the
        # floor, which together put the bang in the "behind you" band.
        if self.avert_in > 0 and not throw:
            self.avert_in -= dt
            limit = self.skill.turn_rate * dt
            yaw = yaw + _clamp(_wrap(self.avert_yaw - yaw), -limit, limit)
            pitch = pitch + _clamp(-1.3 - pitch, -limit, limit)
            fire = False

        me.bot_seq += 1
        return Command(
            seq=me.bot_seq,
            forward=_clamp(forward, -1.0, 1.0),
            strafe=_clamp(strafe, -1.0, 1.0),
            jump=jump,
            crouch=crouch,
            yaw=yaw,
            pitch=pitch,
            dt=dt,
            fire=fire,
            reload=reload_now,
            weapon=switch,
            scoped=scoped,
            throw=throw,
            jump_throw=throw_jump,
            nade=throw_nade,
            throw_power=throw_power,
            walk=walk,
            use=use,
            buy=buy_item,
            # No rewind: a bot's input is produced here, on this tick, so the
            # world it "saw" is the world as it is.
            view_t=None,
        )


def _wrap(angle: float) -> float:
    """An angle folded into (-π, π]. Without this a bot turning past π takes the
    long way round — the same bug entity interpolation has on the client."""
    return (angle + math.pi) % math.tau - math.pi


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def add_bots(
    room: MatchRoom,
    count: int = 1,
    skill: str = DEFAULT_SKILL,
    team: int | None = None,
) -> list[MatchPlayer]:
    """Put `count` bots into a room, named and teamed.

    Team defaults to balancing, exactly as a human joining does: with one human
    on team 0, the first bot lands on team 1 and the second back on team 0 — an
    enemy and an ally. Pass `team` to stack them all one way, which is what you
    want for "give me three to shoot at".
    """
    from backend.modules.hassault.match import MAX_PLAYERS

    taken = {p.name for p in room.players.values()}
    # The roster turns over the room's bots, not this call's: counted per call,
    # every bot added one at a time — the menu's "+1 bot", `add_bot` with no
    # count — was archetype 0, so a room filled that way never had a sniper.
    seated = sum(1 for p in room.players.values() if p.is_bot)
    out: list[MatchPlayer] = []
    for i in range(seated, seated + max(0, count)):
        if len(room.players) >= MAX_PLAYERS:
            break
        name = next(
            (f"[bot] {n}" for n in BOT_NAMES if f"[bot] {n}" not in taken),
            f"[bot] {len(room.players)}",
        )
        taken.add(name)
        archetype = BOT_ARCHETYPES[i % len(BOT_ARCHETYPES)]
        brain = BotBrain(
            skill=skill,
            seed=room.rng.randrange(1 << 30),
            archetype=archetype,
        )
        bot = room.add(name, None, brain=brain, team=team)
        # Chosen, then re-issued: `add` already spawned the bot with the
        # default, and a loadout otherwise applies from the next spawn.
        room.set_loadout(bot, BOT_LOADOUTS[archetype])
        bot.reset_loadout()
        room.mode.outfit(room, bot)
        out.append(bot)
    return out


def _map_name(room: MatchRoom) -> str:
    """The room's map name, lowercased: the key for cover nodes and waypoints."""
    name = getattr(room, "map_name", "") or getattr(
        getattr(room, "world", None), "name", ""
    )
    return name.lower()
