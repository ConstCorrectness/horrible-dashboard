"""Weapons, hit registration, and lag compensation.

Everything here is server-side and authoritative. The client draws a muzzle flash
and kicks its own crosshair the instant you press the button — that is what makes
a gun feel like a gun — but *whether you hit anything* is decided here, from the
server's own copy of the world and its own record of where everybody was.

### Why a rewind is not optional

A shooter aims at what their screen is showing, and their screen is showing the
past twice over: half a round trip of network delay, plus the ~100 ms of
deliberate interpolation delay the renderer adds so remote players move smoothly
(`INTERP_DELAY_MS` in `net.ts`). On a 60 ms link that is ~130 ms. In 130 ms a
sprinting player covers nearly three cubes — more than their own width. Testing
the shot against *current* positions would mean you have to lead every target by
a body width, which reads as "this game does not register hits".

So the room keeps a short **history** of where everyone was, and a shot is
resolved against the world as the shooter saw it. The client already computes
that instant — `SnapshotBuffer.renderTime` is literally "the server-clock time I
am drawing right now" — so it stamps each shot with it and the server rewinds to
match, rather than the server guessing from a latency estimate it measured on a
different packet.

That means the rewind target is client-supplied, which makes the **clamp** the
security boundary and not a tidiness measure: `view_t` is pinned into
`[now - MAX_REWIND_MS, now]`. Without it a client could ask to be judged against
a position from ten seconds ago and shoot people where they used to be standing.

The cost of lag compensation is the one everybody pays: occasionally you take
damage after stepping behind a wall, because on the shooter's screen you had not
reached it yet. That is the honest trade — one of the two players has to be
wrong, and it should be the one who did not have to aim.

See docs/modules/hassault.mdx.
"""

from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field, replace
from typing import Any

from backend.modules.hassault import hitbox
from backend.modules.hassault.physics import (
    MOVE_SPEED,
    PLAYER_EYE_HEIGHT,
    World,
)

# Total body height. The same figure the collision code reserves headroom for and
# the same one the avatar capsule is built to, so what you see is what you hit.
#
# These three are the *default* body, kept as names because the tests and the
# fixtures were written against them. Shot resolution reads `hitbox.current()`
# instead, so a spec tuned in the lab moves the hitbox without a restart.
BODY_HEIGHT = hitbox.DEFAULT.standing_height

# The top band of the body that counts as a head. Roughly the top of the capsule
# rather than a separate sphere: a second collision volume would have to be
# replicated in the client's avatar to stay honest, and this does not.
#
# A *band* rather than an absolute height, because crouching shortens the body and
# a head band pinned to a standing figure would sit above a crouched player
# entirely — making them unheadshottable, which is not a crouch bonus anyone asked
# for. `HEAD_Z` is kept as the standing case for the tests that name it.
HEAD_BAND = hitbox.DEFAULT.head_band
HEAD_Z = BODY_HEIGHT - HEAD_BAND

# How far back a shot may be judged. Generous enough for a guest playing across
# the fabric (browser → their backend → peer → host is two hops each way), tight
# enough that "shot behind a wall" stays a fifth of a second rather than a
# grudge. Beyond this the shooter simply has to lead.
MAX_REWIND_MS = 500.0

# Position history kept per room. Twice the rewind cap so an interpolated rewind
# always has a frame on each side of its target.
HISTORY_SECONDS = 1.0

MAX_HEALTH = 100
RESPAWN_DELAY = 3.0

# Armour, which exists because the map has always carried `helmet` and `armour`
# entities (see `pickups.py`). Two numbers rather than one: how much you can
# carry, and how much of an incoming hit it eats.
MAX_ARMOUR = 100.0

# The fraction of incoming damage armour absorbs while it lasts, spending itself
# point for point on what it absorbs. Ours, not AC's: their divisor is tuned
# against their weapon damages, and half is the value that keeps the armour worth
# crossing a map for without making the first player to reach it unkillable.
#
# It applies to bullets and blasts, never to a fall: `_fall_damage` goes around
# `_apply_damage` deliberately, and a vest that cushioned a four-storey drop
# would make the shoot-jump free for whoever holds the armour spawn.
ARMOUR_ABSORB = 0.5

# Invulnerability granted on spawning, and dropped the moment you fire. Without
# it, spawn points on small maps are a lottery; without the drop, it is a shield
# you can attack from.
SPAWN_PROTECT = 1.5

# Recoil push while crouched, from AC's `attackphysics`. A braced shot moves you
# less — which makes crouching the accurate option *and* the stable one, two
# incentives pointing the same way instead of a dial to balance.
CROUCH_KICK_SCALE = 0.75
# Airborne recoil transfer multiplier: grounded CS counter-strafing stays planted
# under `GROUND_RESPONSE`, while mid-air jump-shooting converts recoil cleanly
# into extra trick-jump height and horizontal gap speed.
AIR_KICK_BOOST = 1.35


@dataclass(frozen=True, slots=True)
class Weapon:
    """One weapon's numbers.

    Served to the browser by `GET /api/hassault/weapons` rather than duplicated
    in TypeScript. The client needs the fire interval (so it does not send input
    the server will only throw away), the magazine size and the name — and a
    second copy of those constants is a drift trap for no gain, the same reason
    `plane_order` is reported rather than hardcoded.
    """

    id: str
    name: str
    damage: float
    """Multiplier applied to a hit above `HEAD_Z`."""
    head_multiplier: float
    """Rounds per minute. The server enforces it; the client only avoids spamming."""
    rpm: float
    mag: int
    """Rounds held in reserve; `-1` is unlimited.

    There are no ammo pickups on the map yet — the entities are parsed but not
    placed — so a finite reserve on *everything* would end a long match with
    everybody standing around empty. The sidearm is therefore bottomless and the
    rest are not, which keeps ammo a real resource without letting a match reach
    a state it cannot leave. Dying refills you, which is its own small mercy.
    """
    reserve: int
    reload_time: float
    """Cone half-angle in radians, applied per pellet."""
    spread: float
    pellets: int
    """Beyond this the shot simply stops; nothing is hit past it."""
    range: float
    """Distance at which damage starts tapering, down to half at `range`."""
    falloff_start: float
    """Whether holding the button keeps firing."""
    auto: bool
    """Cubes per second the shot shoves the *shooter*, opposite their aim.

    AssaultCube's `attackphysics` does exactly this —
    `owner->vel.add(vec(unitv).mul(recoil/dist))` with a negative recoil — and it
    is the whole of shoot-jumping: aim at the floor and the push is upward. It is
    served to the browser rather than duplicated in TypeScript because the client
    has to predict the same impulse the server is about to apply, and two copies
    of that number is a mispredict on every shot.

    Held on the big, slow weapons and near-zero on the fast ones, which is what
    keeps it a technique rather than a flight mode: an automatic firing at 700 rpm
    loses more to gravity between shots than each shot gives back.
    """
    kickback: float
    """Magnifications the scope steps through, in order. Empty means no scope.

    Served rather than hardcoded in TypeScript for the same reason `interval` is:
    the client divides both its FOV *and* its mouse sensitivity by the current
    magnification, and a second copy of these numbers would show up as an aim
    that is subtly wrong only while scoped.
    """
    zoom_levels: tuple[float, ...] = ()
    """Cone half-angle while *not* scoped, for a weapon that has a scope.

    `None` — every weapon without a scope — means the weapon aims identically
    either way, and `spread` is simply what it uses. Kept as its own number
    rather than a multiplier on `spread` because the two answer different
    questions: `spread` is how precise the weapon is when aimed properly, and
    this is how much it punishes you for not bothering. Scaling one from the
    other would tie a balance knob to a fix for a balance problem.
    """
    hipfire_spread: float | None = None
    """The recoil pattern, as **absolute** `(yaw, pitch)` offsets from the aim,
    indexed by how many shots have gone out in this burst.

    Empty — every weapon but the rifle — means "no pattern": the index never
    advances and the full random cone applies, which is exactly the behaviour
    that existed before this.

    **Absolute, not per-shot deltas.** A spray pattern is a *shape on a wall* that
    a player memorises and learns to counter by hand; the shape is the sequence of
    positions, and storing increments would put the shape one integration away
    from anything anybody can read. Both clients convert to a delta when they
    apply it to the camera (`spray[i] - spray[i-1]`), which is the single easiest
    thing in this feature to get wrong: applying the absolute walks the crosshair
    away by the running sum, and a rifle becomes unusable within half a magazine
    while looking exactly like a tuning problem.

    Indexed with `min(index, len - 1)`, so a burst longer than the table holds at
    its last entry rather than wrapping — a pattern that restarted mid-magazine
    would be unlearnable.

    Served on `GET /api/hassault/weapons`, because the client applies the identical
    offsets to its camera so the crosshair goes where the bullets go. A second
    copy in TypeScript would be a crosshair that lies, which is worse than no
    pattern at all.
    """
    spray: tuple[tuple[float, float], ...] = ()
    """Simulated seconds without firing that resets the pattern to its first shot.

    Long enough that a controlled burst chains, short enough that letting go and
    re-acquiring gives you the top of the pattern back — which is the trade the
    whole mechanic is made of.
    """
    spray_reset: float = 0.35
    """The random cone left once a pattern is doing the work.

    `None` means "unchanged" — a weapon with no pattern keeps its full cone.

    **Deliberately not zero for a weapon that has one.** A fully deterministic
    direction makes the rifle a laser at two hundred cubes and erases the sniper;
    a residual is what keeps a pattern *counterable* rather than *solved*.
    """
    residual_spread: float | None = None

    # -- the accuracy model (see `shot_cone`) ------------------------------------
    #
    # Every default is "no change", so a weapon nobody has tuned fires exactly as
    # it did before the model existed.

    """The cone of a shot fired **at rest**: after `recovery_time` without
    firing. `None` keeps the weapon's own cone. A tap is a different shot from a
    spam, which is the whole of first-shot accuracy."""
    first_shot_spread: float | None = None
    """Radians added at full running speed. Zero at or under `ACCURATE_SPEED`,
    rising linearly to this at `MOVE_SPEED`, so stopping (or walking) is what
    buys the shot. Counter-strafing's braking finally has an accuracy payoff."""
    move_inaccuracy: float = 0.0
    """Radians added while off the ground. A jump-shot is a gamble, not a tech."""
    air_inaccuracy: float = 0.0
    """Multiplier on the base cone when fully crouched, interpolated through the
    crouch animation. Below 1 is steadier."""
    crouch_scale: float = 1.0
    """Radians added to a shot fired straight after another, fading to nothing
    over `recovery_time`. A pattern weapon's recoil is its pattern; this is for
    the ones without, so spamming a pistol is not the same as tapping it."""
    per_shot_inaccuracy: float = 0.0
    """Seconds without firing for the weapon to settle: bloom gone, and the next
    shot is a first shot again."""
    recovery_time: float = 0.35

    # -- the roster (see `SLOTS` and `loadout_for`) -------------------------------

    """Which slot it is carried in: `primary`, `secondary` or `melee`. A player
    holds one of each, so this is also what the number keys select."""
    slot: str = "primary"
    """The weapon whose visuals this one borrows: its view model, prop, sound
    and HUD silhouette. Empty means itself. The roster outgrew the model set,
    and a gun with no model of its own still has to be drawn as *something*."""
    model: str = ""
    """`any`, or the side that may buy and pick it: `t` (ARC) or `ct` (HALON).
    Only modes with sides read it."""
    side: str = "any"
    """Price in a buy mode, and the money a kill with it pays."""
    price: int = 0
    kill_reward: int = 300
    """How much of a wall a shot carries through (`resolve_shot`'s
    `penetration`). Zero stops at the first surface."""
    penetration: float = 0.0
    """Share of armour's protection the round ignores. A body-shot sniper that
    armour saved would not be the weapon its price says it is."""
    armor_pen: float = 0.0
    """Chambers a round between shots, which a quick switch cancels (the
    "QQ" rule in `_handle_combat`)."""
    bolt_action: bool = False
    """Built-in acoustic suppressor (HALON Lancer-S): quieter report, omitted
    from enemy gunfire radar, and no bright muzzle flash."""
    suppressed: bool = False
    """Fraction of horizontal velocity damped on a non-lethal bullet hit
    (CS-style tagging). Unhit movement is untouched."""
    tagging: float = 0.25
    """Buy menu group (`secondary`, `smg`, `rifle`, `heavy`). Derived from
    `slot` / `id` if left empty."""
    buy_category: str = ""

    @property
    def visual(self) -> str:
        """The id the clients draw this weapon as."""
        return self.model or self.id

    @property
    def category(self) -> str:
        """Buy menu category (`secondary`, `smg`, `rifle`, `heavy`, or `melee`)."""
        if self.buy_category:
            return self.buy_category
        if self.slot == "melee":
            return "melee"
        if self.slot == "secondary":
            return "secondary"
        if self.id in ("smg", "p90"):
            return "smg"
        if self.id in ("shotgun", "breacher", "scout", "sniper", "m249"):
            return "heavy"
        return "rifle"

    @property
    def interval(self) -> float:
        return 60.0 / self.rpm

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "damage": self.damage,
            "headMultiplier": self.head_multiplier,
            "rpm": self.rpm,
            "interval": round(self.interval, 4),
            "mag": self.mag,
            "reserve": self.reserve,
            "reloadTime": self.reload_time,
            "spread": self.spread,
            "pellets": self.pellets,
            "range": self.range,
            "auto": self.auto,
            "kickback": self.kickback,
            "zoomLevels": list(self.zoom_levels),
            # Reported as a real number rather than `null`, so the client has one
            # unconditional "what cone is this shot using" rule instead of a
            # special case that only the sniper ever exercises.
            "hipfireSpread": (
                self.spread if self.hipfire_spread is None else self.hipfire_spread
            ),
            # The recoil pattern, so both clients kick the camera by the same
            # offsets the server aims the bullets with. Rounded hard: these are
            # radians of a few thousandths, and the digits past the fifth are
            # noise the wire would carry for every weapon on every fetch.
            "spray": [[round(y, 5), round(p, 5)] for y, p in self.spray],
            "sprayReset": self.spray_reset,
            # A real number rather than `null`, same as `hipfireSpread`: one
            # unconditional "what cone is left" rule beats a special case only
            # the rifle exercises.
            "residualSpread": (
                self.spread if self.residual_spread is None else self.residual_spread
            ),
            # Served for the training range, which does the falloff arithmetic
            # itself because it has no server to ask. Both clients guessed it as
            # a third of the range, which is wrong for every gun in the table.
            "falloffStart": self.falloff_start,
            # The accuracy model's inputs. Served so the training range and the
            # dynamic crosshair evaluate the same cone the server fires.
            "firstShotSpread": self.first_shot_spread,
            "moveInaccuracy": self.move_inaccuracy,
            "airInaccuracy": self.air_inaccuracy,
            "crouchScale": self.crouch_scale,
            "perShotInaccuracy": self.per_shot_inaccuracy,
            "recoveryTime": self.recovery_time,
            # The roster. `model` is always concrete on the wire, so a client
            # draws `weapon.model` and never has to know the fallback rule.
            "slot": self.slot,
            "category": self.category,
            "model": self.visual,
            "side": self.side,
            "price": self.price,
            "killReward": self.kill_reward,
            "penetration": self.penetration,
            "armorPen": self.armor_pen,
            "boltAction": self.bolt_action,
            "suppressed": self.suppressed,
            "tagging": self.tagging,
        }


@dataclass(frozen=True, slots=True)
class TacticalUtility:
    """Tactical utility grenade or device (Smoke, Flashbang, HE Frag)."""

    id: str
    name: str
    type: str  # "smoke" | "flash" | "he"
    fuse_time: float  # Seconds before detonation
    radius: float  # Effective radius in cubes
    duration: float  # Effect duration in seconds (e.g. smoke cloud lifetime)
    max_damage: float  # Peak damage at epicenter
    bounce_damping: float = 0.55  # Velocity preservation on wall/floor bounce

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "type": self.type,
            "fuseTime": self.fuse_time,
            "radius": self.radius,
            "duration": self.duration,
            "maxDamage": self.max_damage,
            "bounceDamping": self.bounce_damping,
        }


TACTICALS: tuple[TacticalUtility, ...] = (
    TacticalUtility(
        id="smoke",
        name="Smoke Grenade",
        type="smoke",
        fuse_time=1.7,
        radius=10.5,
        duration=18.0,
        max_damage=0.0,
        bounce_damping=0.5,
    ),
    TacticalUtility(
        id="flashbang",
        name="Flashbang",
        type="flash",
        fuse_time=1.6,
        radius=34.0,
        duration=6.0,
        max_damage=10.0,
        bounce_damping=0.6,
    ),
    TacticalUtility(
        id="he_grenade",
        name="HE Frag Grenade",
        type="he",
        fuse_time=1.9,
        radius=11.5,
        duration=0.0,
        max_damage=140.0,
        bounce_damping=0.55,
    ),
)


@dataclass(frozen=True, slots=True)
class WeaponAttachment:
    """Modular weapon attachment (Optics, Muzzle devices, Extended magazines)."""

    id: str
    name: str
    slot: str  # "optic" | "muzzle" | "mag"
    description: str
    zoom_mult: float = 1.0
    recoil_mult: float = 1.0
    noise_mult: float = 1.0
    spread_mult: float = 1.0
    mag_mult: float = 1.0
    reload_mult: float = 1.0
    flash_hidden: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "slot": self.slot,
            "description": self.description,
            "zoomMult": self.zoom_mult,
            "recoilMult": self.recoil_mult,
            "noiseMult": self.noise_mult,
            "spreadMult": self.spread_mult,
            "magMult": self.mag_mult,
            "reloadMult": self.reload_mult,
            "flashHidden": self.flash_hidden,
        }


ATTACHMENTS: tuple[WeaponAttachment, ...] = (
    WeaponAttachment(
        id="iron_sight",
        name="Iron Sights",
        slot="optic",
        description="Standard factory metallic sights.",
        zoom_mult=1.0,
    ),
    WeaponAttachment(
        id="reflex_sight",
        name="Reflex Holo Sight",
        slot="optic",
        description="Open collimator holographic sight with illuminated red reticle (+25% zoom, -15% spread).",
        zoom_mult=1.25,
        spread_mult=0.85,
    ),
    WeaponAttachment(
        id="acog_scope",
        name="ACOG 4x Combat Scope",
        slot="optic",
        description="Magnified optical scope with ballistic chevron reticle (+150% zoom, -30% spread).",
        zoom_mult=2.5,
        spread_mult=0.70,
    ),
    WeaponAttachment(
        id="standard_muzzle",
        name="Birdcage Flash Hider",
        slot="muzzle",
        description="Standard military flash hider.",
    ),
    WeaponAttachment(
        id="suppressor",
        name="Tactical Suppressor",
        slot="muzzle",
        description="Acoustic silencer (-60% noise radius, eliminates visible muzzle flash).",
        noise_mult=0.40,
        flash_hidden=True,
        recoil_mult=0.95,
    ),
    WeaponAttachment(
        id="compensator",
        name="Recoil Compensator",
        slot="muzzle",
        description="Muzzle gas compensator (-25% vertical/horizontal recoil impulse, -10% spread).",
        recoil_mult=0.75,
        spread_mult=0.90,
    ),
    WeaponAttachment(
        id="standard_mag",
        name="Standard Magazine",
        slot="mag",
        description="Factory ammunition magazine capacity.",
    ),
    WeaponAttachment(
        id="extended_mag",
        name="Extended Quick-Draw Mag",
        slot="mag",
        description="High-capacity magazine (+50% round capacity, +15% reload time).",
        mag_mult=1.50,
        reload_mult=1.15,
    ),
)

ATTACHMENTS_BY_ID: dict[str, WeaponAttachment] = {a.id: a for a in ATTACHMENTS}


def apply_attachments(
    base: Weapon, attachment_ids: list[str] | tuple[str, ...]
) -> Weapon:
    """Derive a modified weapon instance with attachments applied."""
    if not attachment_ids:
        return base

    zoom_m = 1.0
    recoil_m = 1.0
    spread_m = 1.0
    mag_m = 1.0
    reload_m = 1.0

    for att_id in attachment_ids:
        att = ATTACHMENTS_BY_ID.get(att_id)
        if not att:
            continue
        zoom_m *= att.zoom_mult
        recoil_m *= att.recoil_mult
        spread_m *= att.spread_mult
        mag_m *= att.mag_mult
        reload_m *= att.reload_mult

    new_zooms = (
        tuple(round(z * zoom_m, 2) for z in base.zoom_levels)
        if base.zoom_levels
        else ((round(zoom_m, 2),) if zoom_m > 1.05 else ())
    )

    new_spray = tuple(
        (round(yaw * recoil_m, 5), round(pitch * recoil_m, 5))
        for yaw, pitch in base.spray
    )

    return replace(
        base,
        mag=max(1, int(round(base.mag * mag_m))),
        reload_time=round(base.reload_time * reload_m, 2),
        spread=round(base.spread * spread_m, 5),
        kickback=round(base.kickback * recoil_m, 3),
        zoom_levels=new_zooms,
        spray=new_spray,
    )


# The loadout. AssaultCube-flavoured rather than AssaultCube-derived: these are
# tuned against our own movement speed (22 cubes/s, which is not AC's), so
# copying its damage table would produce a different game wearing its numbers.
#
# Order is the slot order — weapon 1 through 5 on the number row.
#: The assault rifle's spray pattern: absolute `(yaw, pitch)` offsets per shot.
#:
#: **Only the rifle has one, and that is a decision rather than an omission.** It
#: is the only `auto: True` weapon in the game. A pattern on a 62 rpm sniper never
#: survives its own reset gate — every shot is the first shot — and one on an
#: 8-pellet shotgun would be fighting a cone twenty times its own size. For the
#: other four, `spray = ()` means the index never advances and the full random
#: cone applies: exactly the behaviour that existed before patterns did.
#:
#: The shape is the classic one and it is chosen to be *learnable*, not to be
#: interesting: a near-vertical climb for the first seven rounds, which is the
#: part a player counters by pulling down, then a lateral wander that has to be
#: fought sideways. Left first, then right, then a shallower drift — so the
#: counter-motion is a shape rather than a direction, and the reward for learning
#: it is real.
#:
#: Twenty entries for a twenty-round magazine, so a full spray never has to hold
#: at the last entry. Radians: the whole pattern spans about 0.09 rad of climb,
#: which at fifty cubes is a couple of bodies' height.
ASSAULT_SPRAY: tuple[tuple[float, float], ...] = (
    (0.0000, 0.0000),
    (0.0006, 0.0140),
    (0.0012, 0.0280),
    (0.0016, 0.0430),
    (0.0010, 0.0580),
    (-0.0015, 0.0720),
    (-0.0050, 0.0840),
    (-0.0110, 0.0940),
    (-0.0180, 0.1010),
    (-0.0240, 0.1050),
    (-0.0280, 0.1070),
    (-0.0260, 0.1080),
    (-0.0180, 0.1090),
    (-0.0080, 0.1100),
    (0.0040, 0.1105),
    (0.0150, 0.1110),
    (0.0240, 0.1115),
    (0.0300, 0.1120),
    (0.0320, 0.1120),
    (0.0260, 0.1125),
    (0.0160, 0.1130),
    (0.0040, 0.1130),
    (-0.0080, 0.1135),
    (-0.0180, 0.1140),
)


def _scaled_spray(
    base: tuple[tuple[float, float], ...], yaw: float, pitch: float, length: int
) -> tuple[tuple[float, float], ...]:
    """`base` scaled per axis and held at its last entry out to `length`.

    The appended automatics share the rifle's *shape* — a climb, then a wander —
    at their own size, and a negative `yaw` mirrors the wander so two rifles
    are not countered with the same hand movement.
    """
    out = [(y * yaw, p * pitch) for y, p in base]
    while len(out) < length:
        out.append(out[-1])
    return tuple((round(y, 5), round(p, 5)) for y, p in out[:length])


VIPER_SPRAY = _scaled_spray(ASSAULT_SPRAY, 0.6, 0.62, 30)
RAIDER_SPRAY = _scaled_spray(ASSAULT_SPRAY, 1.3, 1.25, 30)
LANCER_SPRAY = _scaled_spray(ASSAULT_SPRAY, -0.9, 0.95, 30)
LANCER_S_SPRAY = _scaled_spray(ASSAULT_SPRAY, -0.75, 0.85, 20)
AK47_SPRAY = _scaled_spray(ASSAULT_SPRAY, 1.25, 1.22, 30)
P90_SPRAY = _scaled_spray(ASSAULT_SPRAY, 0.68, 0.58, 50)
FAMAS_SPRAY = _scaled_spray(ASSAULT_SPRAY, -0.82, 0.88, 25)
GALIL_SPRAY = _scaled_spray(ASSAULT_SPRAY, 0.95, 1.0, 35)
M249_SPRAY = _scaled_spray(ASSAULT_SPRAY, 1.15, 1.08, 100)


WEAPONS: tuple[Weapon, ...] = (
    Weapon(
        id="knife",
        name="Knife",
        damage=55,
        head_multiplier=2.0,
        rpm=120,
        mag=0,
        reserve=-1,
        reload_time=0.0,
        spread=0.0,
        pellets=1,
        range=5.0,
        falloff_start=5.0,
        auto=False,
        kickback=0.0,
        slot="melee",
        tagging=0.15,
    ),
    Weapon(
        id="pistol",
        name="Pistol",
        damage=26,
        head_multiplier=4.0,
        rpm=420,
        mag=12,
        reserve=-1,
        reload_time=1.4,
        spread=0.013,
        pellets=1,
        range=140.0,
        falloff_start=60.0,
        auto=False,
        kickback=1.1,
        # Accurate when tapped and standing; a spam or a run-and-gun is not.
        # 1-taps unhelmeted heads on pistol round (104 dmg); 2-taps helmets (52).
        first_shot_spread=0.004,
        move_inaccuracy=0.025,
        air_inaccuracy=0.10,
        crouch_scale=0.85,
        per_shot_inaccuracy=0.02,
        recovery_time=0.30,
        slot="secondary",
        armor_pen=0.0,
        tagging=0.18,
    ),
    Weapon(
        id="assault",
        name="Assault Rifle",
        damage=30,
        head_multiplier=3.8,
        rpm=700,
        mag=20,
        reserve=120,
        reload_time=1.9,
        spread=0.021,
        pellets=1,
        range=200.0,
        falloff_start=80.0,
        auto=True,
        kickback=2.2,
        spray=ASSAULT_SPRAY,
        # About a fifth of the cone the pattern replaces. Not zero — see
        # `Weapon.residual_spread`.
        residual_spread=0.004,
        # The pattern is its recoil, so no bloom; moving is what costs it.
        first_shot_spread=0.0015,
        move_inaccuracy=0.05,
        air_inaccuracy=0.16,
        crouch_scale=0.75,
        price=2700,
        penetration=0.8,
        armor_pen=0.60,
        tagging=0.25,
    ),
    Weapon(
        id="shotgun",
        name="Shotgun",
        damage=14,
        head_multiplier=1.5,
        rpm=68,
        mag=7,
        reserve=40,
        reload_time=2.6,
        spread=0.075,
        pellets=8,
        range=48.0,
        falloff_start=14.0,
        auto=False,
        kickback=11.5,
        # Small next to an 0.075 cone. Enough that a jumping blast is worse, not
        # enough to take the shoot-jump away.
        move_inaccuracy=0.015,
        air_inaccuracy=0.05,
        crouch_scale=0.9,
        recovery_time=1.0,
        price=1800,
        kill_reward=900,
        armor_pen=0.35,
        tagging=0.28,
    ),
    Weapon(
        id="sniper",
        name="Sniper Rifle",
        # A body shot kills (~112 post-armour); a leg shot (0.75x, ~86) spares them.
        damage=115,
        head_multiplier=3.5,
        rpm=62,
        mag=5,
        reserve=25,
        reload_time=2.3,
        spread=0.002,
        pellets=1,
        range=320.0,
        falloff_start=320.0,
        auto=False,
        kickback=9.5,
        # Two steps rather than a continuous zoom: a scope is a decision, and a
        # dial you can leave halfway is not one. 2× to find them, 4× to take the
        # shot across the map that the 320-cube range already permits.
        zoom_levels=(2.0, 4.0),
        # Twenty-seven times its scoped cone. A 72-damage rifle that could be
        # fired accurately from the hip would simply be the best close-quarters
        # weapon as well as the best long-range one; this is what makes the scope
        # the thing you give up mobility for rather than a free magnifier.
        hipfire_spread=0.055,
        # A scoped shot on the move is a miss. The scope is bought with stillness.
        move_inaccuracy=0.08,
        air_inaccuracy=0.20,
        recovery_time=1.0,
        price=4750,
        kill_reward=100,
        penetration=1.25,
        armor_pen=0.95,
        bolt_action=True,
        tagging=0.35,
    ),
    # ---- appended: indexes 0-4 above keep their meaning on the wire --------------
    Weapon(
        id="hand_cannon",
        name="Hand Cannon",
        damage=53,
        head_multiplier=3.5,
        rpm=240,
        mag=7,
        reserve=35,
        reload_time=2.0,
        spread=0.012,
        pellets=1,
        range=160.0,
        falloff_start=50.0,
        auto=False,
        kickback=4.0,
        first_shot_spread=0.004,
        move_inaccuracy=0.04,
        air_inaccuracy=0.14,
        crouch_scale=0.85,
        per_shot_inaccuracy=0.035,
        recovery_time=0.45,
        slot="secondary",
        model="pistol",
        price=700,
        penetration=0.85,
        armor_pen=0.72,
        tagging=0.28,
    ),
    Weapon(
        id="smg",
        name="ARC Viper SMG",
        damage=22,
        head_multiplier=3.2,
        rpm=857,
        mag=30,
        reserve=120,
        reload_time=2.1,
        spread=0.024,
        pellets=1,
        range=120.0,
        falloff_start=30.0,
        auto=True,
        kickback=1.5,
        spray=VIPER_SPRAY,
        residual_spread=0.008,
        first_shot_spread=0.006,
        # The SMG's whole case: it barely cares that you are moving.
        move_inaccuracy=0.015,
        air_inaccuracy=0.12,
        crouch_scale=0.85,
        model="assault",
        price=1250,
        kill_reward=600,
        armor_pen=0.25,
        tagging=0.20,
    ),
    Weapon(
        id="raider",
        name="ARC Raider",
        damage=36,
        head_multiplier=3.6,
        rpm=600,
        mag=30,
        reserve=90,
        reload_time=2.4,
        spread=0.024,
        pellets=1,
        range=200.0,
        falloff_start=70.0,
        auto=True,
        kickback=2.5,
        spray=RAIDER_SPRAY,
        residual_spread=0.005,
        first_shot_spread=0.0015,
        move_inaccuracy=0.065,
        air_inaccuracy=0.18,
        crouch_scale=0.75,
        model="assault",
        side="t",
        price=2700,
        penetration=0.8,
        armor_pen=0.65,
        tagging=0.26,
    ),
    Weapon(
        id="lancer",
        name="HALON Lancer",
        damage=32,
        head_multiplier=3.6,
        rpm=666,
        mag=30,
        reserve=90,
        reload_time=2.0,
        spread=0.020,
        pellets=1,
        range=200.0,
        falloff_start=80.0,
        auto=True,
        kickback=2.2,
        spray=LANCER_SPRAY,
        residual_spread=0.004,
        first_shot_spread=0.0012,
        move_inaccuracy=0.055,
        air_inaccuracy=0.17,
        crouch_scale=0.75,
        model="assault",
        side="ct",
        price=3100,
        penetration=0.8,
        armor_pen=0.58,
        tagging=0.25,
    ),
    Weapon(
        id="lancer_s",
        name="HALON Lancer-S",
        damage=33,
        head_multiplier=3.5,
        rpm=600,
        mag=20,
        reserve=80,
        reload_time=2.2,
        spread=0.017,
        pellets=1,
        range=200.0,
        falloff_start=90.0,
        auto=True,
        kickback=1.9,
        spray=LANCER_S_SPRAY,
        residual_spread=0.003,
        first_shot_spread=0.001,
        move_inaccuracy=0.055,
        air_inaccuracy=0.17,
        crouch_scale=0.75,
        model="assault",
        side="ct",
        price=2900,
        penetration=0.7,
        armor_pen=0.58,
        suppressed=True,
        tagging=0.25,
    ),
    Weapon(
        id="scout",
        name="Scout",
        damage=75,
        head_multiplier=3.4,
        rpm=48,
        mag=10,
        reserve=40,
        reload_time=2.0,
        spread=0.003,
        pellets=1,
        range=300.0,
        falloff_start=300.0,
        auto=False,
        kickback=5.8,
        zoom_levels=(2.0, 4.0),
        hipfire_spread=0.03,
        # Light enough to move with, and famously steady in the air.
        move_inaccuracy=0.04,
        air_inaccuracy=0.03,
        recovery_time=1.0,
        model="sniper",
        price=1700,
        penetration=1.0,
        armor_pen=0.70,
        bolt_action=True,
        tagging=0.22,
    ),
    Weapon(
        id="breacher",
        name="Breacher",
        damage=11,
        head_multiplier=1.5,
        rpm=240,
        mag=8,
        reserve=32,
        reload_time=3.0,
        spread=0.085,
        pellets=6,
        range=40.0,
        falloff_start=12.0,
        auto=True,
        kickback=4.8,
        move_inaccuracy=0.02,
        air_inaccuracy=0.06,
        crouch_scale=0.9,
        recovery_time=1.0,
        model="shotgun",
        price=2000,
        kill_reward=900,
        armor_pen=0.35,
        tagging=0.25,
    ),
    # ---- expanded arsenal: AK-47, P90, FAMAS F1, Galil AR, USP-S, M249 SAW ----
    Weapon(
        id="ak47",
        name="AK-47",
        damage=36,
        head_multiplier=4.0,
        rpm=600,
        mag=30,
        reserve=90,
        reload_time=2.4,
        spread=0.023,
        pellets=1,
        range=200.0,
        falloff_start=72.0,
        auto=True,
        kickback=2.6,
        spray=AK47_SPRAY,
        residual_spread=0.0045,
        first_shot_spread=0.0014,
        move_inaccuracy=0.065,
        air_inaccuracy=0.18,
        crouch_scale=0.72,
        model="assault",
        side="t",
        price=2700,
        penetration=0.85,
        armor_pen=0.775,
        tagging=0.28,
        buy_category="rifle",
    ),
    Weapon(
        id="p90",
        name="P90",
        damage=21,
        head_multiplier=3.2,
        rpm=857,
        mag=50,
        reserve=100,
        reload_time=2.8,
        spread=0.025,
        pellets=1,
        range=125.0,
        falloff_start=32.0,
        auto=True,
        kickback=1.3,
        spray=P90_SPRAY,
        residual_spread=0.008,
        first_shot_spread=0.006,
        move_inaccuracy=0.012,
        air_inaccuracy=0.10,
        crouch_scale=0.85,
        model="assault",
        side="any",
        price=2350,
        kill_reward=300,
        armor_pen=0.69,
        tagging=0.22,
        buy_category="smg",
    ),
    Weapon(
        id="famas",
        name="FAMAS F1",
        damage=28,
        head_multiplier=3.6,
        rpm=750,
        mag=25,
        reserve=100,
        reload_time=2.3,
        spread=0.021,
        pellets=1,
        range=190.0,
        falloff_start=72.0,
        auto=True,
        kickback=2.0,
        spray=FAMAS_SPRAY,
        residual_spread=0.0045,
        first_shot_spread=0.0018,
        move_inaccuracy=0.052,
        air_inaccuracy=0.16,
        crouch_scale=0.76,
        model="assault",
        side="ct",
        price=2050,
        penetration=0.75,
        armor_pen=0.70,
        tagging=0.24,
        buy_category="rifle",
    ),
    Weapon(
        id="galil",
        name="Galil AR",
        damage=30,
        head_multiplier=3.6,
        rpm=666,
        mag=35,
        reserve=105,
        reload_time=2.5,
        spread=0.023,
        pellets=1,
        range=190.0,
        falloff_start=70.0,
        auto=True,
        kickback=2.1,
        spray=GALIL_SPRAY,
        residual_spread=0.005,
        first_shot_spread=0.0020,
        move_inaccuracy=0.058,
        air_inaccuracy=0.17,
        crouch_scale=0.76,
        model="assault",
        side="t",
        price=1800,
        penetration=0.75,
        armor_pen=0.72,
        tagging=0.24,
        buy_category="rifle",
    ),
    Weapon(
        id="usp_s",
        name="USP-S",
        damage=32,
        head_multiplier=4.0,
        rpm=352,
        mag=12,
        reserve=24,
        reload_time=1.7,
        spread=0.010,
        pellets=1,
        range=140.0,
        falloff_start=58.0,
        auto=False,
        kickback=1.0,
        first_shot_spread=0.0025,
        move_inaccuracy=0.022,
        air_inaccuracy=0.09,
        crouch_scale=0.82,
        per_shot_inaccuracy=0.018,
        recovery_time=0.28,
        slot="secondary",
        model="pistol",
        side="any",
        price=200,
        armor_pen=0.505,
        suppressed=True,
        tagging=0.18,
        buy_category="secondary",
    ),
    Weapon(
        id="m249",
        name="M249 SAW",
        damage=32,
        head_multiplier=3.5,
        rpm=750,
        mag=100,
        reserve=200,
        reload_time=4.2,
        spread=0.028,
        pellets=1,
        range=200.0,
        falloff_start=75.0,
        auto=True,
        kickback=2.4,
        spray=M249_SPRAY,
        residual_spread=0.007,
        first_shot_spread=0.0035,
        move_inaccuracy=0.085,
        air_inaccuracy=0.22,
        crouch_scale=0.72,
        model="assault",
        side="any",
        price=5200,
        kill_reward=300,
        penetration=1.10,
        armor_pen=0.80,
        tagging=0.32,
        buy_category="heavy",
    ),
)

WEAPON_BY_ID = {w.id: w for w in WEAPONS}
DEFAULT_WEAPON = 2  # the assault rifle, index into WEAPONS

#: The slots a player carries one of each, in the order the number keys select
#: them: 1 primary, 2 secondary, 3 melee.
SLOTS: tuple[str, ...] = ("primary", "secondary", "melee")

#: What a player carries until they pick: the rifle, the pistol, the knife.
DEFAULT_LOADOUT: dict[str, str] = {
    "primary": "assault",
    "secondary": "pistol",
    "melee": "knife",
}


def loadout_for(choice: Any = None, side: str | None = None) -> dict[str, int]:
    """A loadout as `{slot: weapon index}`, from a client's `{slot: id}`.

    Validated rather than trusted, slot by slot: an unknown id, a weapon named
    for the wrong slot (a sniper as a sidearm), or, given a `side`, a weapon the
    other side carries, falls back to that slot's default instead of failing the
    whole choice.
    """
    picked = choice if isinstance(choice, dict) else {}
    out: dict[str, int] = {}
    for slot in SLOTS:
        wanted = WEAPON_BY_ID.get(str(picked.get(slot) or ""))
        if (
            wanted is None
            or wanted.slot != slot
            or (side is not None and wanted.side not in ("any", side))
        ):
            wanted = WEAPON_BY_ID[DEFAULT_LOADOUT[slot]]
        out[slot] = WEAPONS.index(wanted)
    return out


#: The two sides, by team index: ARC (team 0) is `t`, HALON (team 1) is `ct`.
SIDES: tuple[str, ...] = ("t", "ct")


def side_of(team: int) -> str:
    """The side a team plays: `t` for ARC (0), `ct` for HALON (1)."""
    return "ct" if team == 1 else "t"


def loadouts_for(choice: Any = None) -> dict[str, dict[str, int]]:
    """A loadout per side, `{t: {slot: index}, ct: {...}}`.

    Takes the stored `hassault.loadout` in either shape: the per-side
    `{t: {primary, secondary}, ct: {...}}`, or the older flat
    `{primary, secondary}`, which applies to both. A JSON string is parsed
    first, because that is how the setting is kept. Each side is validated for
    that side, so a T rifle in a flat choice is the default rifle on CT.
    """
    if isinstance(choice, str):
        try:
            choice = json.loads(choice) if choice.strip() else None
        except ValueError:
            choice = None
    picked = choice if isinstance(choice, dict) else {}
    per_side = any(isinstance(picked.get(s), dict) for s in SIDES)
    return {
        side: loadout_for(picked.get(side) if per_side else picked, side)
        for side in SIDES
    }


def weapons_in_slot(slot: str) -> list[Weapon]:
    """Every weapon carried in `slot`, in table order — the picker's list."""
    return [w for w in WEAPONS if w.slot == slot]


def weapon_slots() -> list[str]:
    """Every weapon id, in slot order.

    Served rather than written out again wherever a list of weapons is needed —
    the console's `player.give` renders its autocomplete from this. It used to
    carry its own hardcoded list, which offered `carbine` and `subgun` (neither
    has ever been a weapon here) and omitted `assault` (which is one). A console
    that offers a weapon the node has never had is the exact failure the served
    registry exists to prevent.
    """
    return [w.id for w in WEAPONS]


def resolve_slot(query: str) -> int | None:
    """The slot a weapon name or index refers to, or `None`.

    Accepts the `id` (`sniper`), the display name (`Sniper Rifle`) and a bare
    slot number, because all three are things a person reasonably types at a
    console — the id is what the wire uses, the display name is what the HUD
    shows them, and the number is what the weapon keys are labelled with.

    A number outside the table is `None` rather than clamped. `weapon_at` clamps
    because an out-of-range slot arriving on the wire is a typo that must not
    drop a whole input frame; here it is a person asking for a weapon that does
    not exist, and telling them so is the useful answer.
    """
    clean = query.strip().lower()
    if not clean:
        return None
    aliases = {
        "ak": "ak47",
        "ak-47": "ak47",
        "m4": "assault",
        "m4a1": "assault",
        "deagle": "hand_cannon",
        "awp": "sniper",
        "usp": "usp_s",
        "saw": "m249",
        "lmg": "m249",
    }
    clean = aliases.get(clean, clean)
    for index, weapon in enumerate(WEAPONS):
        if clean in (weapon.id.lower(), weapon.name.lower()):
            return index
    try:
        slot = int(clean)
    except ValueError:
        return None
    return slot if 0 <= slot < len(WEAPONS) else None


def weapon_at(index: int) -> Weapon:
    """The weapon in a slot, clamped. An out-of-range slot on the wire is a
    typo or a probe, not a reason to drop the player's whole input frame."""
    return WEAPONS[max(0, min(len(WEAPONS) - 1, index))]


def clamp_zoom(weapon: Weapon, scoped: int) -> int:
    """The zoom step this weapon can actually be at, from a client's claim.

    Clamped rather than trusted, and clamped *here* rather than in the wire
    parser: the parser does not know which weapon the command will be applied
    to, and a player who switches from the sniper to the shotgun mid-flight
    would otherwise carry a zoom level onto a weapon that has no scope — which
    is a request for the shotgun's hip-fire penalty to be silently waived.
    """
    if scoped <= 0:
        return 0
    return min(scoped, len(weapon.zoom_levels))


def effective_spread(weapon: Weapon, scoped: int) -> float:
    """The cone this trigger pull actually uses.

    Note it reads the *clamped* zoom: a weapon with no scope has no zoom levels,
    so `clamp_zoom` has already forced `scoped` to 0 and it gets its hip-fire
    number — which for every weapon but the sniper is simply `spread`.
    """
    if weapon.hipfire_spread is None or clamp_zoom(weapon, scoped) > 0:
        return weapon.spread
    return weapon.hipfire_spread


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------


def aim_vector(yaw: float, pitch: float) -> tuple[float, float, float]:
    """A unit direction from view angles, in cube coordinates.

    Matches the client's camera exactly: `x`/`y` are the grid plane (the same
    `cos(yaw)`, `sin(yaw)` pair movement uses) and `z` is height, with a positive
    pitch looking up.
    """
    cp = math.cos(pitch)
    return (cp * math.cos(yaw), cp * math.sin(yaw), math.sin(pitch))


def eye_position(
    x: float, y: float, z: float, eye: float = PLAYER_EYE_HEIGHT
) -> tuple[float, float, float]:
    """Where a shot leaves from: the eye, not the feet.

    `eye` is a parameter because crouching lowers it, and a crouched player whose
    shots still left from standing height would be firing through their own cover.
    """
    return (x, y, z + eye)


def kick_vector(
    weapon: Weapon,
    yaw: float,
    pitch: float,
    crouching: bool = False,
    airborne: bool = False,
) -> tuple[float, float, float]:
    """The impulse a shot applies to the **shooter**, in cubes per second.

    Opposite the aim, which is the entire mechanic: aim at the floor and the push
    is upward, so a jump plus a well-timed shot reaches ledges a jump cannot.
    AC scales it by 0.75 while crouching (`attackphysics`), and airborne shots
    apply `AIR_KICK_BOOST` so grounded CS counter-strafing stays steady while
    mid-air trick jumps gain crisp height and horizontal speed.

    Derived here rather than in `match.py` so the client can compute the identical
    vector from the served `kickback` number and predict its own recoil.
    """
    if weapon.kickback <= 0:
        return (0.0, 0.0, 0.0)
    dx, dy, dz = aim_vector(yaw, pitch)
    push = weapon.kickback * (CROUCH_KICK_SCALE if crouching else 1.0)
    if airborne:
        push *= AIR_KICK_BOOST
    return (-dx * push, -dy * push, -dz * push)


def spread_vector(
    direction: tuple[float, float, float], spread: float, rng: random.Random
) -> tuple[float, float, float]:
    """Perturb an aim direction inside a cone of half-angle `spread`.

    Sampled uniformly over the cone's *area* (hence the square root) rather than
    uniformly in angle, which would cluster every pellet at the centre and make a
    shotgun behave like a rifle at range.
    """
    if spread <= 0:
        return direction
    dx, dy, dz = direction
    # Any vector not parallel to the aim gives a usable first basis vector.
    ax, ay, az = (0.0, 0.0, 1.0) if abs(dz) < 0.9 else (1.0, 0.0, 0.0)
    ux, uy, uz = (
        dy * az - dz * ay,
        dz * ax - dx * az,
        dx * ay - dy * ax,
    )
    ul = math.sqrt(ux * ux + uy * uy + uz * uz) or 1.0
    ux, uy, uz = ux / ul, uy / ul, uz / ul
    vx, vy, vz = (
        dy * uz - dz * uy,
        dz * ux - dx * uz,
        dx * uy - dy * ux,
    )
    angle = spread * math.sqrt(rng.random())
    phi = rng.random() * math.tau
    sa, ca = math.sin(angle), math.cos(angle)
    ox = ca * dx + sa * (math.cos(phi) * ux + math.sin(phi) * vx)
    oy = ca * dy + sa * (math.cos(phi) * uy + math.sin(phi) * vy)
    oz = ca * dz + sa * (math.cos(phi) * uz + math.sin(phi) * vz)
    length = math.sqrt(ox * ox + oy * oy + oz * oz) or 1.0
    return (ox / length, oy / length, oz / length)


def spray_offset(weapon: Weapon, index: int) -> tuple[float, float]:
    """The absolute `(yaw, pitch)` offset for the `index`-th shot of a burst.

    Held at the last entry past the end of the table rather than wrapping: a
    pattern that restarted mid-magazine would be unlearnable, which defeats the
    only reason it is a pattern.
    """
    if not weapon.spray:
        return (0.0, 0.0)
    return weapon.spray[min(max(index, 0), len(weapon.spray) - 1)]


def apply_spray(
    yaw: float, pitch: float, offset: tuple[float, float]
) -> tuple[float, float]:
    """Add a pattern offset to a shot's view angles.

    **In view angles, not in the direction vector**, which is the whole reason
    this is a function rather than three lines at the call site: the number the
    server adds to the shot has to be bit-for-bit the number the client adds to
    its camera, or the crosshair drifts away from where the bullets go and the
    pattern stops being learnable.

    Pitch is clamped just short of vertical. A pattern is a small climb and can
    never reach it, but a table edited to something silly should bend the aim
    rather than flip it over the pole.
    """
    limit = math.pi / 2 - 1e-4
    return (yaw + offset[0], max(-limit, min(limit, pitch + offset[1])))


def residual_spread(weapon: Weapon, scoped: int = 0) -> float:
    """The random cone a shot still gets once the pattern has aimed it.

    Falls back to `effective_spread` for a weapon with no pattern, so this is the
    one function every caller can ask and there is no branch at the call site.
    """
    if not weapon.spray or weapon.residual_spread is None:
        return effective_spread(weapon, scoped)
    # A scoped weapon with a pattern does not exist yet (only the rifle has one
    # and it has no scope), but the rule is stated rather than assumed: scoping
    # tightens, and it must never *loosen* a cone the pattern already narrowed.
    return min(weapon.residual_spread, effective_spread(weapon, scoped))


#: At or under this horizontal speed a shot pays no movement penalty: about a
#: third of a run, CS's own threshold. Walking (`physics.WALK_SPEED_SCALE`) is
#: above it on purpose, so a walk is steadier than a run but not free.
ACCURATE_SPEED_SCALE = 0.34


@dataclass(frozen=True, slots=True)
class ShotContext:
    """What about the shooter, at the instant of the shot, the cone depends on.

    The server builds it from its own state after the step that carried the
    shot (`MatchRoom._handle_combat`), never from anything the client claims
    except `scoped`, which is clamped per weapon anyway.
    """

    #: Horizontal speed, cubes per second.
    speed: float = 0.0
    airborne: bool = False
    #: The crouch animation, 0 standing to 1 crouched.
    crouch: float = 0.0
    scoped: int = 0
    #: Simulated seconds since this shooter's previous shot; large if none.
    since_last_shot: float = 999.0


def shot_cone(weapon: Weapon, ctx: ShotContext) -> float:
    """The cone this trigger pull uses: the accuracy model, in one place.

    1. The base is `residual_spread` (the scope and the pattern already applied).
    2. At rest, `first_shot_spread` replaces it if tighter.
    3. Crouching scales the base by `crouch_scale`.
    4. Speed above `ACCURATE_SPEED_SCALE * MOVE_SPEED` adds up to
       `move_inaccuracy`; leaving the ground adds `air_inaccuracy`.
    5. A shot inside `recovery_time` of the last adds a fading
       `per_shot_inaccuracy`.

    Pure, and pinned by `accuracy-vectors.json`, because the browser and native
    training ranges evaluate it too, and a range that taught a different cone
    from a match would teach the wrong thing about stopping to shoot.
    """
    base = residual_spread(weapon, ctx.scoped)
    recovering = 0.0
    if weapon.recovery_time > 0.0:
        recovering = max(
            0.0, min(1.0, 1.0 - ctx.since_last_shot / weapon.recovery_time)
        )
    if recovering <= 0.0 and weapon.first_shot_spread is not None:
        base = min(base, weapon.first_shot_spread)
    crouch = max(0.0, min(1.0, ctx.crouch))
    base *= 1.0 + (weapon.crouch_scale - 1.0) * crouch

    accurate = MOVE_SPEED * ACCURATE_SPEED_SCALE
    moving = max(0.0, min(1.0, (ctx.speed - accurate) / (MOVE_SPEED - accurate)))
    cone = base + weapon.move_inaccuracy * moving
    if ctx.airborne:
        cone += weapon.air_inaccuracy
    cone += weapon.per_shot_inaccuracy * recovering
    return cone


#: Which face of the world a shot stopped against, as an index.
#:
#: **The outward normal of the surface hit — the direction pointing back at the
#: shooter.** A ray stepping `+x` that enters a solid has hit that block's `-x`
#: face, so it reports `FACE_NX`. Getting the sign backwards is the failure mode
#: worth naming: nothing errors, and every bullet mark is drawn on the *inside*
#: of the wall it hit, where it cannot be seen.
#:
#: An index rather than a vector because it goes on the wire once per pellet, and
#: a grid has exactly six faces. A shotgun then costs eight small integers a
#: shot, against the twenty-four floats its endpoints already carry.
FACE_PX = 0
FACE_NX = 1
FACE_PY = 2
FACE_NY = 3
FACE_PZ = 4
FACE_NZ = 5
#: No surface: a body, or a shot that reached its range without stopping. Read
#: as an axis by a client that does not check, this would be `+x` — so it is
#: negative rather than a sixth value, which no lookup table can accidentally
#: accept.
FACE_NONE = -1

#: The six faces as unit vectors, in cube coordinates. Mirrored by `FACE_NORMALS`
#: in `decals.ts` and `decals.rs`, and pinned by `browser_parity.rs`.
FACE_NORMALS: tuple[tuple[float, float, float], ...] = (
    (1.0, 0.0, 0.0),
    (-1.0, 0.0, 0.0),
    (0.0, 1.0, 0.0),
    (0.0, -1.0, 0.0),
    (0.0, 0.0, 1.0),
    (0.0, 0.0, -1.0),
)


def raycast_world(
    world: World,
    origin: tuple[float, float, float],
    direction: tuple[float, float, float],
    max_distance: float,
) -> float:
    """Distance along `direction` to the first surface, or `max_distance`.

    A thin wrapper over `raycast_world_face`, which is where the walk lives. Kept
    because most callers — `grenades`, `bots`, the conformance fixture — want the
    distance and nothing else, and threading a face through them would be noise
    at every call site.
    """
    return raycast_world_face(world, origin, direction, max_distance)[0]


def raycast_world_face(
    world: World,
    origin: tuple[float, float, float],
    direction: tuple[float, float, float],
    max_distance: float,
) -> tuple[float, int]:
    """Distance along `direction` to the first surface, and **which face**.

    A grid DDA, because the world *is* a grid: the ray is walked cell by cell,
    and within each cell only two things can stop it — the cell being solid, or
    the ray leaving the gap between that cell's floor and ceiling. That makes a
    shot across a 256-cube map a few hundred cheap steps rather than a scene
    traversal.

    The height test uses the cell's flat floor/ceiling, so a heightfield slope is
    treated as a step. Shots graze slopes they might have clipped by a few
    hundredths of a cube; the alternative is per-triangle intersection against a
    mesh the server does not build.

    **The face is recovered here rather than derived by the clients**, and that
    is the whole reason this function exists in this shape. At the moment the
    walk returns it already knows exactly which of three things stopped the ray:
    the cell it just stepped into was solid (and the step says through which
    face), the ray fell below the floor, or it rose above the ceiling. A client
    working the same thing out from the endpoint would be a fourth and a fifth
    implementation of the world ray whose only job is to agree with this one
    about the exact point *this one* chose — and a disagreement of half a cube
    puts a bullet mark inside a wall, where it is invisible and reports nothing.
    """
    ox, oy, oz = origin
    dx, dy, dz = direction
    cx, cy = math.floor(ox), math.floor(oy)

    if world.is_solid(cx, cy):
        # The muzzle is inside geometry. There is no surface and no direction
        # the ray arrived from, so there is nothing to orient a mark against.
        return 0.0, FACE_NONE

    step_x = 1 if dx > 0 else -1
    step_y = 1 if dy > 0 else -1
    inf = math.inf
    t_delta_x = abs(1.0 / dx) if dx != 0 else inf
    t_delta_y = abs(1.0 / dy) if dy != 0 else inf
    t_max_x = ((cx + 1 - ox) / dx if dx > 0 else (cx - ox) / dx) if dx != 0 else inf
    t_max_y = ((cy + 1 - oy) / dy if dy > 0 else (cy - oy) / dy) if dy != 0 else inf

    t = 0.0
    #: Which face the ray came through to reach the cell being examined. There is
    #: none for the cell the muzzle is in, which is why it starts at `FACE_NONE`
    #: rather than at an axis.
    entered = FACE_NONE
    # Bounded rather than `while True`: a direction of (0, 0, ±1) never leaves its
    # cell, and a loop that only exits on a boundary crossing would never end.
    for _ in range(4 * world.ssize + 8):
        t_exit = min(t_max_x, t_max_y, max_distance)
        floor = world.floor_at(cx, cy)
        ceil = world.ceil_at(cx, cy)
        z_enter = oz + t * dz
        if z_enter < floor or z_enter > ceil or floor >= ceil:
            # Entering a cell whose [floor, ceil] gap does not contain the ray
            # — a crate, a step riser, or a low soffit — stops the shot against
            # the vertical face it crossed through (`FACE_NONE` only in the
            # muzzle's own cell, where there is no entry face).
            return t, entered
        # The ray is linear in z, so the crossing solves directly.
        if dz < 0:
            t_hit = (floor - oz) / dz
            if t <= t_hit <= t_exit:
                # Descending onto a floor: the surface faces up.
                return t_hit, FACE_PZ
        elif dz > 0:
            t_hit = (ceil - oz) / dz
            if t <= t_hit <= t_exit:
                return t_hit, FACE_NZ
        if t_exit >= max_distance:
            return max_distance, FACE_NONE
        if t_max_x < t_max_y:
            cx += step_x
            t = t_max_x
            t_max_x += t_delta_x
            entered = FACE_NX if step_x > 0 else FACE_PX
        else:
            cy += step_y
            t = t_max_y
            t_max_y += t_delta_y
            entered = FACE_NY if step_y > 0 else FACE_PY
        if world.is_solid(cx, cy):
            # Stepping in +x means arriving at the block's -x face — the one
            # pointing back at the shooter.
            return t, entered
    return max_distance, FACE_NONE


def ray_hits_body(
    origin: tuple[float, float, float],
    direction: tuple[float, float, float],
    feet: tuple[float, float, float],
    radius: float | None = None,
    height: float | None = None,
) -> float | None:
    """Distance at which the ray enters a player's cylinder, or `None`.

    The hitbox is the *collision* cylinder — the same radius the movement code
    keeps clear and the same height the avatar capsule is drawn to. Solved as the
    intersection of two intervals (inside the infinite cylinder, inside the
    height slab) so a shot straight up or down is not a special case.

    Both dimensions are nullable rather than defaulted to the module constants: a
    default argument binds at import, so a tuned body would never reach a caller
    that omitted them — the tuning would appear to work everywhere except the one
    place that decides the hit.
    """
    spec = hitbox.current()
    if radius is None:
        radius = spec.radius
    if height is None:
        height = spec.standing_height
    ox, oy, oz = origin
    dx, dy, dz = direction
    fx, fy, fz = feet
    px, py = ox - fx, oy - fy

    a = dx * dx + dy * dy
    c = px * px + py * py - radius * radius
    if a > 1e-9:
        b = 2.0 * (px * dx + py * dy)
        disc = b * b - 4.0 * a * c
        if disc < 0:
            return None
        root = math.sqrt(disc)
        enter = (-b - root) / (2.0 * a)
        exit_ = (-b + root) / (2.0 * a)
    elif c > 0:
        # Travelling vertically and outside the cylinder: never enters it.
        return None
    else:
        enter, exit_ = -math.inf, math.inf

    z0, z1 = fz, fz + height
    if abs(dz) > 1e-9:
        tz0 = (z0 - oz) / dz
        tz1 = (z1 - oz) / dz
        if tz0 > tz1:
            tz0, tz1 = tz1, tz0
    elif oz < z0 or oz > z1:
        return None
    else:
        tz0, tz1 = -math.inf, math.inf

    enter = max(enter, tz0)
    exit_ = min(exit_, tz1)
    if enter > exit_ or exit_ < 0:
        return None
    # A negative entry with a positive exit means the muzzle is already inside
    # them — point blank, which is a hit at zero distance, not a miss.
    return max(enter, 0.0)


def damage_at(weapon: Weapon, distance: float) -> float:
    """Damage after falloff: full out to `falloff_start`, tapering to half at
    `range`. Flat damage across a 200-cube map makes a rifle a sniper."""
    if distance <= weapon.falloff_start or weapon.range <= weapon.falloff_start:
        return weapon.damage
    span = weapon.range - weapon.falloff_start
    t = min(1.0, (distance - weapon.falloff_start) / span)
    return weapon.damage * (1.0 - 0.5 * t)


# ---------------------------------------------------------------------------
# Lag compensation
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class HistoryFrame:
    """Where everyone was at one instant, on the server's own clock."""

    t: float  # milliseconds, the same base as a snapshot's `t`
    positions: dict[str, tuple[float, float, float]] = field(default_factory=dict)
    """Body height per player at that instant, for rewinding a crouch.

    Kept beside the positions rather than folded into them so `record`/`rewind`
    keep their existing shape. It matters for the same reason the positions do: a
    shooter who aimed at a standing head and hit it must not be told they missed
    because the target crouched in the 130 ms since.
    """
    heights: dict[str, float] = field(default_factory=dict)


class PositionHistory:
    """A room's rolling record of player positions, for rewinding a shot.

    Sampled once per tick (`SNAPSHOT_HZ`) and interpolated on read, so a rewind
    lands on the shooter's actual view instant rather than on the nearest tick —
    even 17 ms of quantisation is a visible slice of a body at running speed.
    """

    def __init__(self, seconds: float = HISTORY_SECONDS) -> None:
        self.seconds = seconds
        self.frames: list[HistoryFrame] = []

    def record(
        self,
        t_ms: float,
        positions: dict[str, tuple[float, float, float]],
        heights: dict[str, float] | None = None,
    ) -> None:
        self.frames.append(
            HistoryFrame(t=t_ms, positions=positions, heights=heights or {})
        )
        cutoff = t_ms - self.seconds * 1000.0
        while len(self.frames) > 2 and self.frames[0].t < cutoff:
            self.frames.pop(0)

    def clamp(self, view_t: float | None, now_ms: float) -> float:
        """The instant a shot will actually be judged at.

        This is the security boundary, not a nicety: `view_t` comes from the
        client, and an unclamped one lets a shooter be judged against wherever
        their target was ten seconds ago.
        """
        if view_t is None or not math.isfinite(view_t):
            return now_ms
        return max(now_ms - MAX_REWIND_MS, min(now_ms, view_t))

    def _bracket(self, t_ms: float) -> tuple[HistoryFrame, HistoryFrame, float] | None:
        """The two frames `t_ms` falls between, and how far along it sits.

        Outside the history it is the nearest end, held: the server never
        extrapolates a position it did not record.
        """
        if not self.frames:
            return None
        first, last = self.frames[0], self.frames[-1]
        if t_ms >= last.t:
            return last, last, 0.0
        if t_ms <= first.t:
            return first, first, 0.0
        for i in range(1, len(self.frames)):
            newer = self.frames[i]
            if newer.t >= t_ms:
                older = self.frames[i - 1]
                span = newer.t - older.t
                return older, newer, 0.0 if span <= 0 else (t_ms - older.t) / span
        return last, last, 0.0

    def rewind(self, t_ms: float) -> dict[str, tuple[float, float, float]] | None:
        """Positions at `t_ms`, interpolated in a straight line between ticks.

        `None` means "use the present": with no history there is nothing better
        to say, and refusing the shot would be worse than resolving it live.

        **Linear on purpose, and it has to stay the clients' curve.** Both
        clients draw remote bodies by lerping between the two snapshots around
        their render time (`SnapshotBuffer` in `net.ts` and `interp.rs`), and a
        shot is judged here at that same instant (`viewT`). This used to rewind
        along a Catmull-Rom spline instead, so a strafing body was judged a few
        centimetres from where it was drawn. The `rewinds` cases in
        `physics-vectors.json` hold the three to one curve.
        """
        bracket = self._bracket(t_ms)
        if bracket is None:
            return None
        older, newer, f = bracket
        out: dict[str, tuple[float, float, float]] = {}
        for pid, (x, y, z) in newer.positions.items():
            prev = older.positions.get(pid)
            if prev is None:
                out[pid] = (x, y, z)
                continue
            out[pid] = (
                prev[0] + (x - prev[0]) * f,
                prev[1] + (y - prev[1]) * f,
                prev[2] + (z - prev[2]) * f,
            )
        return out

    def rewind_heights(self, t_ms: float) -> dict[str, float]:
        """Interpolated body heights at `t_ms`. Empty when nothing was recorded,
        which `resolve_shot` reads as "everyone was standing"."""
        bracket = self._bracket(t_ms)
        if bracket is None:
            return {}
        older, newer, f = bracket
        out: dict[str, float] = {}
        for pid, height in newer.heights.items():
            prev = older.heights.get(pid, height)
            out[pid] = prev + (height - prev) * f
        return out

    def clear(self) -> None:
        self.frames.clear()

    def __len__(self) -> int:
        return len(self.frames)


@dataclass(slots=True)
class PelletHit:
    """One pellet that reached a body."""

    victim: str
    distance: float
    damage: float
    head: bool
    point: tuple[float, float, float]
    nutshot: bool = False
    wallbang: bool = False
    hit_zone: str = "chest"
    rewind_delta_ms: float = 0.0


@dataclass(slots=True)
class ShotResult:
    origin: tuple[float, float, float]
    """Where each pellet ended up — a wall, a body, or the end of its range."""
    endpoints: list[tuple[float, float, float]]
    """Which surface each pellet stopped against, parallel to `endpoints`.

    `FACE_NONE` for a pellet that hit a body or simply ran out of range — a mark
    is drawn only where there is a surface to draw it on. **Parallel, not
    filtered**, because a shotgun that lands one pellet in a body and seven in a
    wall has to be able to say which was which, and a compacted list loses the
    correspondence.
    """
    faces: list[int]
    hits: list[PelletHit]
    rewound_ms: float
    exits: list[tuple[float, float, float]] = field(default_factory=list)
    exit_faces: list[int] = field(default_factory=list)


def raycast_wallbang_exit(
    world: World,
    origin: tuple[float, float, float],
    direction: tuple[float, float, float],
    wall_dist: float,
    entry_face: int,
    penetration: float,
) -> tuple[tuple[float, float, float], int] | None:
    """Find where a penetrating round exits thin solid cover into open air.

    Marches forward from `wall_dist` up to `wall_dist + penetration` so a
    wallbang through a crate, wooden door, or thin wall corner can stamp an
    exit bullet hole on the far side.
    """
    if penetration <= 0.0 or entry_face == FACE_NONE:
        return None
    ox, oy, oz = origin
    dx, dy, dz = direction
    step = 0.08
    t = wall_dist + step
    max_t = wall_dist + penetration
    prev_cx = math.floor(ox + dx * (wall_dist + 0.02))
    prev_cy = math.floor(oy + dy * (wall_dist + 0.02))
    prev_z = oz + dz * (wall_dist + 0.02)
    while t <= max_t:
        px = ox + dx * t
        py = oy + dy * t
        pz = oz + dz * t
        cx, cy = math.floor(px), math.floor(py)
        if not world.is_solid(cx, cy):
            floor = world.floor_at(cx, cy)
            ceil = world.ceil_at(cx, cy)
            if floor < ceil and floor <= pz <= ceil:
                # Determine outward face normal pointing from cover into the open cell.
                if cx != prev_cx:
                    exit_face = FACE_PX if cx > prev_cx else FACE_NX
                elif cy != prev_cy:
                    exit_face = FACE_PY if cy > prev_cy else FACE_NY
                elif pz > prev_z:
                    exit_face = FACE_PZ
                elif pz < prev_z:
                    exit_face = FACE_NZ
                else:
                    exit_face = entry_face ^ 1
                # Snap slightly back toward the boundary so the decal lies on the exit wall.
                exit_t = max(wall_dist + 0.04, t - step * 0.5)
                return (
                    (ox + dx * exit_t, oy + dy * exit_t, oz + dz * exit_t),
                    exit_face,
                )
        prev_cx, prev_cy, prev_z = cx, cy, pz
        t += step
    return None


def resolve_shot(
    world: World,
    weapon: Weapon,
    origin: tuple[float, float, float],
    direction: tuple[float, float, float],
    targets: dict[str, tuple[float, float, float]],
    rng: random.Random,
    rewound_ms: float = 0.0,
    heights: dict[str, float] | None = None,
    spread: float | None = None,
    penetration: float = 0.0,
) -> ShotResult:
    """Trace one trigger pull against the world and a set of rewound bodies.

    `targets` maps player id to the **feet** position the shot is judged against —
    already rewound by the caller, and already filtered to who can legitimately be
    hit (living, not the shooter, not a teammate). Keeping that policy out of here
    means this function is pure geometry and a test can aim it at one body.

    `heights` is the body height per target, defaulting to standing. Crouching
    genuinely shrinks the hitbox — a crouched enemy that still presented a standing
    one would be the sort of disagreement between what you see and what you hit
    that makes a shooter feel dishonest — and the head band moves down with it,
    since it is defined relative to the top of the body rather than absolutely.

    `spread` overrides the weapon's own cone, which is how a scope reaches this
    function: the caller decides whether the shooter was scoped, because that is
    a fact about the *player* and this is pure geometry aimed at a body.
    """
    # Read the live spec once per trigger pull rather than per pellet: a shotgun
    # firing 20 pellets must resolve every one of them against the *same* body, and
    # a tuning slider moved mid-shot would otherwise split one blast across two
    # different hitboxes.
    _spec = hitbox.current()
    _standing = _spec.standing_height

    endpoints: list[tuple[float, float, float]] = []
    faces: list[int] = []
    hits: list[PelletHit] = []
    exits: list[tuple[float, float, float]] = []
    exit_faces: list[int] = []
    ox, oy, oz = origin
    cone = weapon.spread if spread is None else spread

    for _ in range(max(1, weapon.pellets)):
        pdx, pdy, pdz = spread_vector(direction, cone, rng)
        wall, face = raycast_world_face(world, origin, (pdx, pdy, pdz), weapon.range)

        if penetration > 0.0 and face != FACE_NONE:
            wb_exit = raycast_wallbang_exit(
                world, origin, (pdx, pdy, pdz), wall, face, penetration
            )
            if wb_exit is not None:
                exits.append(wb_exit[0])
                exit_faces.append(wb_exit[1])

        best: tuple[float, str, bool] | None = None
        for pid, feet in targets.items():
            tall = _standing if heights is None else heights.get(pid, _standing)
            distance = ray_hits_body((ox, oy, oz), (pdx, pdy, pdz), feet, height=tall)
            if distance is None:
                continue
            wallbang = distance >= wall
            if wallbang:
                if penetration <= 0.0 or distance > wall + penetration:
                    continue
                if world.is_solid(math.floor(feet[0]), math.floor(feet[1])):
                    continue
            if best is None or distance < best[0]:
                best = (distance, pid, wallbang)

        if best is None:
            endpoints.append((ox + pdx * wall, oy + pdy * wall, oz + pdz * wall))
            faces.append(face)
            continue

        distance, pid, is_wallbang = best
        point = (ox + pdx * distance, oy + pdy * distance, oz + pdz * distance)
        tall = _standing if heights is None else heights.get(pid, _standing)
        # Relative to the top of the body, so a crouched head is where the
        # crouched head actually is.
        head = point[2] >= targets[pid][2] + (tall - _spec.head_band)
        rel_z = point[2] - targets[pid][2]
        nutshot = (not head) and (0.38 * tall <= rel_z <= 0.54 * tall)
        hit_zone = (
            "head"
            if head
            else ("groin" if nutshot else ("chest" if rel_z > 0.54 * tall else "legs"))
        )
        zone_mult = (
            weapon.head_multiplier if head else (0.75 if hit_zone == "legs" else 1.0)
        )
        base_dmg = damage_at(weapon, distance) * zone_mult
        amount = base_dmg * (0.6 if is_wallbang else 1.0)
        hits.append(
            PelletHit(
                victim=pid,
                distance=distance,
                damage=amount,
                head=head,
                point=point,
                nutshot=nutshot,
                wallbang=is_wallbang,
                hit_zone=hit_zone,
                rewind_delta_ms=rewound_ms,
            )
        )
        endpoints.append(point)
        faces.append(FACE_NONE)

    return ShotResult(
        origin=origin,
        endpoints=endpoints,
        faces=faces,
        hits=hits,
        rewound_ms=rewound_ms,
        exits=exits,
        exit_faces=exit_faces,
    )


def noise_mult_for(
    attachments: dict[str, str] | None, weapon: Weapon | Any = None
) -> float:
    """How much a player's fitted attachments (and built-in weapon suppressor)
    scale the sound of a shot.

    The product over every slot, so a second quiet part would compose rather
    than be shadowed. Unknown ids are ignored: `_parse_attachments` already
    drops them, and this is not the place to be stricter than the parser.
    """
    mult = 0.40 if getattr(weapon, "suppressed", False) else 1.0
    for attachment_id in (attachments or {}).values():
        found = ATTACHMENTS_BY_ID.get(attachment_id)
        if found is not None:
            mult *= found.noise_mult
    return mult
