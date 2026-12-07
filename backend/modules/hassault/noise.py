"""Noise: what a player can hear, and what it tells them.

Sound is **information**, and in a shooter it is often better information than
sight — you hear someone behind you before you can look. So it is modelled here as
a real mechanic rather than left to the client's audio mixer: the server decides
who heard what, from its own copy of the world.

### Why the server owns it

Because the alternative leaks. If the server simply broadcast every footstep with
its position and let each client decide whether it was audible, then the *packet*
would contain the position of an enemy two rooms away — and a client that chose to
draw it anyway would have a wall hack made of sound. Audibility is therefore
resolved per recipient, before the send, and what goes on the wire is only what
ears actually give you:

    {kind, volume, bearing, up, weapon}

A **bearing and a loudness**, never an offset. `weapon` rides along on a shot and
is the one exception worth being explicit about: it is not a position and it is
not a fact you could not already have — you can see what someone is holding, and
a gunshot is the loudest thing in the game. What it buys is telling a sniper
round from a shotgun blast two rooms away, which is a real decision (push or
hold) made on information ears genuinely carry. You can tell roughly where and
roughly how far, which is exactly the resolution a player should be working at, and
it is not enough to draw a dot on a map with.

### What the radar may draw from it

Two optional keys turn an envelope entry into a radar blob without turning it
into a position:

- `foe` — the source is on the other side. Without it a teammate's footstep would
  paint a red ping, and the only way for a client to tell would be to compare the
  bearing against teammate positions, which is guessing.
- `est` — how far away it *sounded*, in cubes, quantised to `EST_STEP`. Computed
  from the **perceived** volume, so a footstep behind a wall reads as farther
  away than it is: that is what your ears gave you, and the blob is a drawing of
  your ears, not of the enemy. The quantisation is the point — `volume` alone,
  un-muffled with `occluded`, would resolve distance to a twentieth of a cube.

Gunfire is the one exception that carries an exact origin, and it does not travel
here: `MatchRoom.heard_shots` resolves it per side, like `spotted`, because a shot
is the loudest thing in the game and revealing the shooter is the whole mechanic
(the CoD/Battlefield rule — and, as there, a suppressor opts out).

### Why crouching is the point

The loudest thing in the game is movement, and crouching silences it completely
(`STRIDE_LOUDNESS` is never emitted for a crouched body). That is what makes
AC's crouch speed penalty a *trade* rather than a tax: 40% of your speed buys you
the ability to arrive without being announced. Every other mechanic here exists to
give that trade something to work against — walls muffle rather than block, so
listening rewards patience; and a shot is louder than anything, so firing costs
you your own position.

A player's own noises are deliberately **not** sent back to them. They need no
round trip, the client synthesizes them locally the instant they happen, and a
footstep that arrives 50 ms late does not sound like a footstep.

See docs/modules/hassault.mdx.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from backend.modules.hassault.physics import World
from backend.modules.hassault.weapons import raycast_world

# Audible radius per kind, in cubes: the distance at which the noise fades to
# nothing. Ordered deliberately — a shot carries across a map, a footstep carries
# across a room, and that gap is what makes shooting a decision.
STRIDE_LOUDNESS = 42.0
LAND_LOUDNESS = 55.0
JUMP_LOUDNESS = 30.0
RELOAD_LOUDNESS = 34.0
# Quieter than a reload and much quieter than a footstep: an item makes a small
# sound, and the point of it is that standing on the armour is not free — not
# that it announces you across the map.
PICKUP_LOUDNESS = 26.0
# Breaking the surface. Louder than a footstep and much louder than a pickup:
# water is a slow route, and the price of taking it is that everyone hears you
# get in. Only the *entry* is a noise — swimming itself is quiet, which is what
# makes water worth using once you are already in it.
SPLASH_LOUDNESS = 62.0
HURT_LOUDNESS = 40.0
DINK_LOUDNESS = 48.0
DIE_LOUDNESS = 60.0
# A shot's radius comes from the weapon: a knife is silent, a sniper rifle is not.
#: An explosion, which is the loudest thing in the game and should be — an HE
#: going off is information everybody in the building has earned.
EXPLOSION_LOUDNESS = 160.0
C4_BEEP_LOUDNESS = 75.0

SHOT_LOUDNESS_BASE = 120.0

# Cubes of travel between footsteps at a run. Roughly two strides per body length,
# which is what makes a sprinting player sound like one.
STRIDE_DISTANCE = 4.2

# What a wall does to a noise. Not a block: hearing someone through a wall is most
# of what listening is for, and an occlusion test that silenced them outright would
# turn every corner into a hard mute and reward nobody for paying attention.
WALL_MUFFLE = 0.35

# Below this a noise is not sent at all. Without a floor, every step by every
# player on a 256-cube map is an entry in somebody's packet.
MIN_AUDIBLE = 0.06

#: The resolution of `est`, in cubes. Coarse on purpose: "about 16 away" is a
#: sound; "15.3 away" is a coordinate.
EST_STEP = 8.0


@dataclass(slots=True, frozen=True)
class Noise:
    """One sound made at one place. Produced by the match, filtered per listener."""

    kind: str
    """Who made it, so it can be kept out of their own envelope."""
    source: str
    x: float
    y: float
    z: float
    """Audible radius in cubes."""
    loudness: float
    """Which weapon made it, for a shot. Empty for every other kind — a footstep
    has no weapon, and sending `""` rather than omitting the field would make the
    client special-case a value the wire did not need to carry."""
    weapon: str = ""
    """The source's team, so a listener can be told whether it was a foe. `-1`
    for a noise with no player behind it."""
    source_team: int = -1


def shot_loudness(weapon) -> float:
    """How far a weapon is heard.

    Scaled by damage rather than given its own dial: the weapon that hits hardest
    is the one worth hearing about, and tying the two means a balance change to one
    cannot silently desynchronise it from the other.
    """
    if weapon.kickback <= 0 and weapon.range <= 6.0:
        # The knife. Swinging it is quiet, which is the entire reason to carry one.
        return 8.0
    return SHOT_LOUDNESS_BASE * min(1.0, weapon.damage / 60.0 + 0.35)


def hear(
    world: World,
    listener: tuple[float, float, float],
    noise: Noise,
) -> tuple[float, float, int, bool] | None:
    """`(volume, bearing, up, occluded)` as `listener` perceives `noise`, or `None`.

    `listener` is an **eye** position, not the feet: the ears are on the head, and
    on a map with head-height gaps the difference decides whether a wall is in the
    way at all.

    Volume falls off linearly with distance rather than by inverse square. That is
    not physics, and it is the right call: inverse square spends almost its whole
    range being inaudible, so the useful band — "someone is nearby and I can tell
    roughly how near" — would collapse into the first few cubes.
    """
    lx, ly, lz = listener
    dx = noise.x - lx
    dy = noise.y - ly
    dz = noise.z - lz
    distance = math.sqrt(dx * dx + dy * dy + dz * dz)
    if distance >= noise.loudness:
        return None

    volume = 1.0 - distance / noise.loudness
    occluded = False
    if distance > 1e-6:
        # One ray from the ear to the source. A partial credit test rather than a
        # visibility test: the muffle is a multiplier, so "through a wall" is
        # quieter and still there.
        direction = (dx / distance, dy / distance, dz / distance)
        if raycast_world(world, listener, direction, distance) < distance - 1e-6:
            volume *= WALL_MUFFLE
            occluded = True
    if volume < MIN_AUDIBLE:
        return None

    bearing = math.atan2(dy, dx)
    up = 0
    # A cube and a half of height difference before it is called high or low: below
    # that it is the same floor, and saying otherwise would flicker every step.
    if dz > 1.5:
        up = 1
    elif dz < -1.5:
        up = -1
    return volume, bearing, up, occluded


def estimate(loudness: float, volume: float) -> float:
    """How far away a noise *sounded*, quantised to `EST_STEP`.

    Inverts the linear falloff using the volume the listener actually got —
    muffle included — so a wall makes a noise seem farther, never nearer.
    """
    sounded = max(0.0, loudness * (1.0 - volume))
    return round(sounded / EST_STEP) * EST_STEP


def is_foe(
    noise: Noise, listener_id: str, listener_team: int | None, teams: bool
) -> bool:
    """Whether a noise came from the other side.

    Without teams everybody else is a foe. A noise with no player behind it is
    nobody's foe — it is the world making a sound. A caller that did not say
    who is listening (`listener_team=None`) gets no answer rather than a guess.
    """
    if listener_team is None or not noise.source or noise.source == listener_id:
        return False
    if not teams or listener_team < 0:
        return True
    return noise.source_team != listener_team


def envelope(
    world: World,
    listener: tuple[float, float, float],
    listener_id: str,
    noises: list[Noise],
    listener_team: int | None = None,
    teams: bool = True,
) -> list[dict[str, Any]]:
    """The audible subset of `noises`, in wire form, for one listener.

    Own noises are dropped here: the client makes those sounds itself, without
    waiting for a round trip.
    """
    out: list[dict[str, Any]] = []
    for noise in noises:
        if noise.source == listener_id:
            continue
        heard = hear(world, listener, noise)
        if heard is None:
            continue
        volume, bearing, up, occluded = heard
        entry: dict[str, Any] = {
            "kind": noise.kind,
            "volume": round(volume, 3),
            "bearing": round(bearing, 3),
            "up": up,
        }
        if occluded:
            entry["occluded"] = True
        if noise.weapon:
            entry["weapon"] = noise.weapon
        if is_foe(noise, listener_id, listener_team, teams):
            entry["foe"] = True
        entry["est"] = estimate(noise.loudness, volume)
        out.append(entry)
    return out


def hrtf_spatial_params(
    listener_pos: tuple[float, float, float],
    listener_yaw: float,
    sound_pos: tuple[float, float, float],
) -> dict[str, float]:
    """Calculate HRTF spatial acoustic parameters: azimuth (degrees -180..180),
    elevation (degrees -90..90), and interaural time difference (ITD in ms).
    Head radius approx 0.0875m, speed of sound 343 m/s.
    """
    lx, ly, lz = listener_pos
    sx, sy, sz = sound_pos
    dx = sx - lx
    dy = sy - ly
    dz = sz - lz
    dist = math.sqrt(dx * dx + dy * dy + dz * dz)
    if dist < 1e-6:
        return {"azimuth": 0.0, "elevation": 0.0, "itd_ms": 0.0, "pan": 0.0}

    sound_angle = math.atan2(dy, dx)
    rel_azimuth = (sound_angle - listener_yaw + math.pi) % (2.0 * math.pi) - math.pi
    azimuth_deg = math.degrees(rel_azimuth)

    elevation_rad = math.asin(max(-1.0, min(1.0, dz / dist)))
    elevation_deg = math.degrees(elevation_rad)

    # Woodworth's formula for ITD: (r / c) * (sin(theta) + theta)
    r = 0.0875  # head radius in meters
    c = 343.0  # speed of sound in m/s
    theta = abs(rel_azimuth)
    itd_sec = (r / c) * (math.sin(theta) + theta)
    if rel_azimuth < 0:
        itd_sec = -itd_sec
    itd_ms = itd_sec * 1000.0

    pan = max(-1.0, min(1.0, math.sin(rel_azimuth)))

    return {
        "azimuth": round(azimuth_deg, 2),
        "elevation": round(elevation_deg, 2),
        "itd_ms": round(itd_ms, 3),
        "pan": round(pan, 3),
    }
