"""Whether a map is *playable*, asked of a map that is not on disk yet.

Every check here already existed — as assertions in
`backend/tests/test_hassault_bundled.py`, run over the three bundled maps. That
is the right place for them and they stay there, but it is the wrong *shape* for
an editor: a mapper dragging a room wider needs to be told, while they are
looking at it, that they have just severed the gallery from the rest of the map.
So the checks move here and the tests call this instead. One definition, two
audiences.

**A finding names cells, not just a problem.** `cells` is what lets a client paint
the failure onto the floor it happens on, which is the whole reason a live
validator beats a test run: "37 cells are cut off" is a number, and the same
thing drawn in red is an answer.

Severity splits on one question — would the map still work?

- `error`: it would not. The writer would refuse it, or a player would be stuck
  in rock, or half the map is unreachable.
- `warn`: it works and it is probably a mistake. Too few spawns to fill a match,
  an item resting on a spawn point.

Nothing here is advisory-only styling. A map with no findings is one the bundled
suite would accept, which is deliberately a high bar: these three maps are the
worked examples, and an editor that let you save something worse than them would
make the bar decorative.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from backend.modules.hassault import physics, pickups
from backend.modules.hassault.modes import objectives
from backend.modules.hassault.cgz import (
    MAXTYPE,
    SEMISOLID,
    SOLID,
    CgzMap,
    DEFAULT_CEIL,
    DEFAULT_FLOOR,
)

#: Enough spawns to fill a match without two players sharing one.
MIN_SPAWNS = 8
#: Chebyshev cells between the two nearest spawns. Closer is a telefrag.
MIN_SPAWN_SEPARATION = 4
#: A map with fewer items makes pickups too rare to matter.
MIN_ITEMS = 4
#: Ground pickups are Halo 3-style health packs only (no extra ground shield/armour).
REQUIRED_ITEM_KINDS = frozenset({"health"})

#: What a SOLID record can store. Everything else must be its `sqrdefault`, or
#: `cgz._encode_record` refuses the cube — caught here rather than at export,
#: because "your map cannot be saved" is the worst possible time to learn it.
_SOLID_DEFAULTS = (0, 16, DEFAULT_FLOOR, DEFAULT_CEIL, 0)


@dataclass(slots=True)
class Finding:
    """One thing wrong with a map, and where."""

    code: str
    severity: str  # "error" | "warn"
    message: str
    #: Cells this is about, as `[x, y]` pairs. Capped — see `_cap`.
    cells: list[list[int]] = field(default_factory=list)
    #: How many cells there really were, when `cells` was capped.
    cell_count: int = 0
    #: Index into the document's `entities`, when the finding is about one.
    entity: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "severity": self.severity,
            "message": self.message,
            "cells": self.cells,
            "cellCount": self.cell_count or len(self.cells),
            "entity": self.entity,
        }


#: A finding is drawn, not printed, so a client needs the cells — but a map with
#: a broken border has ~500 of them and a truncated payload is no less useful for
#: pointing at the problem.
_CELL_CAP = 512


def _cap(cells: list[tuple[int, int]]) -> tuple[list[list[int]], int]:
    return [[x, y] for x, y in cells[:_CELL_CAP]], len(cells)


def _plural(count: int, word: str) -> str:
    """`3 cells` / `1 cell`. A validator that says "1 cells are" reads as a bug in
    the validator, which is exactly the wrong thing to be wondering about."""
    return f"{count} {word}" if count == 1 else f"{count} {word}s"


def _are(count: int) -> str:
    return "is" if count == 1 else "are"


def _standable(world: physics.World) -> set[tuple[int, int]]:
    """Cells a player's body actually fits in, standing on that cell's floor."""
    return {
        (cx, cy)
        for cy in range(world.ssize)
        for cx in range(world.ssize)
        if not world.is_solid(cx, cy)
        and physics.can_stand(world, cx + 0.5, cy + 0.5, world.floor_at(cx, cy))
    }


#: The highest ledge a standing running jump lands on, in cubes.
STAND_JUMP_CLIMB = 4.0
#: The highest ledge a crouch-jump lands on, in cubes (measured by
#: `test_maplint_jump_climb`: 4 cubes standing, 5 cubes crouched in air, 6 fails).
JUMP_CLIMB = 5.0


def _reachable(
    world: physics.World,
    start: tuple[int, int],
    cells: set[tuple[int, int]],
    climb: float = physics.STEP_HEIGHT,
) -> set[tuple[int, int]]:
    """Flood fill on foot: a step up costs nothing below `STEP_HEIGHT`, and any
    drop is free — which is what walking (and falling) can actually do.

    With a `climb` above the step height (a jump), a ledge is also crossed *two*
    cells at a time: a 2.2-wide body cannot stand in the cell hugging a ledge it
    cannot step onto, so that cell is never standable and a one-cell fill would
    never see the ledge at all — in either direction. Crouch-passable cells
    (real 5c duck beams/vents) act as pass-through edges when jumping is on.
    """
    reach = (1, 2) if climb > physics.STEP_HEIGHT else (1,)
    # With jumping on, a ladder is a way up too: its foot and its top are joined.
    links: dict[tuple[int, int], list[tuple[int, int]]] = {}
    if climb > physics.STEP_HEIGHT:
        for ladder in world.ladders:
            near = [
                (int(ladder.x) + dx, int(ladder.y) + dy)
                for dx in range(-3, 4)
                for dy in range(-3, 4)
                if (int(ladder.x) + dx, int(ladder.y) + dy) in cells
            ]
            feet = [
                c
                for c in near
                if abs(world.floor_at(*c) - ladder.base) <= physics.STEP_HEIGHT
            ]
            heads = [c for c in near if abs(world.floor_at(*c) - ladder.top) <= climb]
            for a in feet:
                links.setdefault(a, []).extend(heads)
            for b in heads:
                links.setdefault(b, []).extend(feet)
    crouch_h = physics.CROUCH_HEIGHT
    seen = {start}
    queue = deque([start])
    while queue:
        cx, cy = queue.popleft()
        for linked in links.get((cx, cy), ()):
            if linked not in seen:
                seen.add(linked)
                queue.append(linked)
        here = world.floor_at(cx, cy)
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            for k in reach:
                neighbour = (cx + dx * k, cy + dy * k)
                if k == 2 and world.is_solid(cx + dx, cy + dy):
                    continue
                if neighbour in seen:
                    continue
                if neighbour not in cells:
                    if climb <= physics.STEP_HEIGHT or not world.in_bounds(*neighbour):
                        continue
                    if world.is_solid(*neighbour):
                        continue
                    nf = world.floor_at(*neighbour)
                    if nf - here > climb:
                        continue
                    if not physics.can_stand(
                        world, neighbour[0] + 0.5, neighbour[1] + 0.5, nf, crouch_h
                    ):
                        continue
                    seen.add(neighbour)
                    queue.append(neighbour)
                    continue
                if world.floor_at(*neighbour) - here > climb:
                    continue
                seen.add(neighbour)
                queue.append(neighbour)
    return seen & cells


def _raised_islands(
    world: physics.World, unreached: set[tuple[int, int]], reached: set[tuple[int, int]]
) -> set[tuple[int, int]]:
    """Unreached cells that sit above ground someone does reach.

    A baked world's crate tops and wall tops are standable — they have open sky —
    but you only get there by jumping, if at all. They are what the model looks
    like, not a gallery whose stairs were forgotten, so a map with baked collision
    is not failed for them. A region with no reached ground below it (a sealed
    room, the far side of the perimeter) is still reported.
    """
    components: list[list[tuple[int, int]]] = []
    seen: set[tuple[int, int]] = set()
    for start in unreached:
        if start in seen:
            continue
        component, queue = [], deque([start])
        seen.add(start)
        while queue:
            cx, cy = queue.popleft()
            component.append((cx, cy))
            here = world.floor_at(cx, cy)
            for n in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                # Walkable connectivity: a wall top and the ground past the
                # wall touch, but they are not one place.
                if (
                    n in unreached
                    and n not in seen
                    and abs(world.floor_at(*n) - here) <= physics.STEP_HEIGHT
                ):
                    seen.add(n)
                    queue.append(n)
        components.append(component)

    # "Beside" reaches three cells: a body is 2.2 wide, so the cells hugging a
    # crate are themselves unstandable and the nearest reached floor is one or
    # two out. Repeated to a fixed point, so a pillar cap standing on a wall
    # top counts as the wall top does.
    islands: set[tuple[int, int]] = set()
    grown = True
    while grown:
        grown = False
        for component in components:
            if component[0] in islands:
                continue
            if any(
                (n in reached or n in islands)
                and world.floor_at(*n) < world.floor_at(cx, cy)
                for cx, cy in component
                for n in (
                    (cx + dx, cy + dy) for dx in range(-3, 4) for dy in range(-3, 4)
                )
            ):
                islands.update(component)
                grown = True
    return islands


# ---- the checks -------------------------------------------------------------------


def _check_border(cmap: CgzMap, out: list[Finding]) -> None:
    """The engine guarantees a solid border and the physics leans on it — out of
    bounds reads as solid, which is the only thing keeping a player on the map."""
    ssize = 1 << cmap.sfactor
    broken = [
        (x, y)
        for y in range(ssize)
        for x in range(ssize)
        if (x == 0 or y == 0 or x == ssize - 1 or y == ssize - 1)
        and cmap.type[y * ssize + x] != SOLID
    ]
    if broken:
        cells, count = _cap(broken)
        out.append(
            Finding(
                code="border.open",
                severity="error",
                message=(
                    f"{_plural(count, 'cell')} on the map border {_are(count)} not solid; a "
                    "brush has reached the outer ring and players can leave the world"
                ),
                cells=cells,
                cell_count=count,
            )
        )


def _check_writable(cmap: CgzMap, out: list[Finding]) -> None:
    """Would `write_cgz` accept this? Asked here so a map that cannot be exported
    says so while you are building it, not when you press save."""
    ssize = 1 << cmap.sfactor
    illegal: list[tuple[int, int]] = []
    semisolid: list[tuple[int, int]] = []
    lossy: list[tuple[int, int]] = []
    for index in range(ssize * ssize):
        ctype = cmap.type[index]
        cell = (index % ssize, index // ssize)
        if ctype == SEMISOLID:
            semisolid.append(cell)
        elif not 0 <= ctype < MAXTYPE:
            illegal.append(cell)
        elif ctype == SOLID:
            floor = cmap.floor[index]
            ceil = cmap.ceil[index]
            stored = (
                floor - 256 if floor > 127 else floor,
                ceil - 256 if ceil > 127 else ceil,
                cmap.ftex[index],
                cmap.ctex[index],
                cmap.tag[index],
            )
            if stored != _SOLID_DEFAULTS or cmap.utex[index] != cmap.wtex[index]:
                lossy.append(cell)

    for cells, code, message in (
        (
            illegal,
            "cube.type",
            "cells carry a cube type the format has no encoding for",
        ),
        (
            semisolid,
            "cube.semisolid",
            "cells are SEMISOLID, which is a mipmap artifact and is never stored",
        ),
        (
            lossy,
            "cube.solid_lossy",
            "solid cells carry a floor, ceiling, texture or tag that a SOLID record "
            "cannot store; the writer would refuse them",
        ),
    ):
        if cells:
            capped, count = _cap(cells)
            out.append(
                Finding(
                    code=code,
                    severity="error",
                    message=f"{count} {message}",
                    cells=capped,
                    cell_count=count,
                )
            )


def _check_spawns(cmap: CgzMap, sim: physics.World, out: list[Finding]) -> None:
    spawns = cmap.spawns()
    if not spawns:
        out.append(
            Finding(
                code="spawn.none",
                severity="error",
                message="the map has no playerstart; nobody can enter it",
            )
        )
        return
    if len(spawns) < MIN_SPAWNS:
        out.append(
            Finding(
                code="spawn.few",
                severity="warn",
                message=(
                    f"only {len(spawns)} spawns; a full match wants at least "
                    f"{MIN_SPAWNS}"
                ),
                cells=[[s.x, s.y] for s in spawns],
            )
        )

    # `spawn_at` resolves the height the body would actually rest at, so this is
    # asking the same question the first frame of a match asks.
    stuck: list[tuple[int, int]] = []
    for spawn in spawns:
        state = physics.spawn_at(sim, spawn)
        if not physics.can_stand(sim, state.x, state.y, state.z):
            stuck.append((spawn.x, spawn.y))
    if stuck:
        cells, count = _cap(stuck)
        out.append(
            Finding(
                code="spawn.blocked",
                severity="error",
                message=(
                    f"{_plural(count, 'spawn')} {_are(count)} inside something; a player "
                    "landing there cannot move"
                ),
                cells=cells,
                cell_count=count,
            )
        )

    # Two spawns in one cell is two players telefragged on the first frame; near
    # neighbours are the softer version of the same thing.
    crowded: list[tuple[int, int]] = []
    for a in spawns:
        others = [b for b in spawns if b is not a]
        if not others:
            continue
        nearest = min(max(abs(a.x - b.x), abs(a.y - b.y)) for b in others)
        if nearest < MIN_SPAWN_SEPARATION:
            crowded.append((a.x, a.y))
    if crowded:
        cells, count = _cap(crowded)
        out.append(
            Finding(
                code="spawn.crowded",
                severity="warn",
                message=(
                    f"{_plural(count, 'spawn')} {_are(count)} within {MIN_SPAWN_SEPARATION} "
                    "cells of another; players will land on top of each other"
                ),
                cells=cells,
                cell_count=count,
            )
        )


def _check_reachable(
    cmap: CgzMap, sim: physics.World, out: list[Finding]
) -> set[tuple[int, int]]:
    """Every standable cell connects to every other one.

    This is the check that catches a raised gallery whose stairs do not reach it,
    or a room walled off by an off-by-one rect — neither of which fails anything
    else. It is also the reason this module exists: drawn on the floor, it is the
    difference between a map you can debug and a map you can only test.

    Returns the reachable set, which the item checks reuse.
    """
    cells = _standable(sim)
    if not cells:
        out.append(
            Finding(
                code="world.sealed",
                severity="error",
                message="there is nowhere on this map a player can stand",
            )
        )
        return set()

    spawns = cmap.spawns()
    if not spawns:
        return cells

    first = physics.spawn_at(sim, spawns[0])
    # A baked world is the GLB's geometry, crates and all, built to AssaultCube's
    # proportions: a crate is climbed by jumping onto it. A drawn world is held to
    # the stricter on-foot rule, which is what catches a gallery whose stairs were
    # forgotten.
    climb = JUMP_CLIMB if cmap.baked_collision else physics.STEP_HEIGHT
    reached = _reachable(sim, (int(first.x), int(first.y)), cells, climb)
    unreached = cells - reached
    if cmap.baked_collision:
        unreached -= _raised_islands(sim, unreached, reached)
    cut = sorted(unreached)
    if cut:
        capped, count = _cap(cut)
        out.append(
            Finding(
                code="world.cutoff",
                severity="error",
                message=(
                    f"{_plural(count, 'standable cell')} cannot be walked to from the first "
                    "spawn; part of the map is sealed off"
                ),
                cells=capped,
                cell_count=count,
            )
        )
    return reached


def _check_items(
    cmap: CgzMap,
    sim: physics.World,
    reached: set[tuple[int, int]],
    out: list[Finding],
) -> None:
    placed = pickups.place(sim, cmap.entities)
    kinds = {item.kind for item in placed}

    if len(placed) < MIN_ITEMS:
        out.append(
            Finding(
                code="item.few",
                severity="warn",
                message=f"only {len(placed)} items; a map wants at least {MIN_ITEMS}",
            )
        )
    missing = sorted(REQUIRED_ITEM_KINDS - kinds)
    if missing:
        out.append(
            Finding(
                code="item.kinds",
                severity="warn",
                message=f"the map carries no {', '.join(missing)}",
            )
        )

    # `place` resolves an item onto the floor beneath it, so an item is never
    # *floating*; what it can be is resting inside a pillar, or in a sealed room.
    # Either is invisible until somebody spends a match hunting for an armour.
    buried = [
        (int(i.x), int(i.y))
        for i in placed
        if not physics.can_stand(sim, i.x, i.y, i.z)
    ]
    if buried:
        cells, count = _cap(buried)
        out.append(
            Finding(
                code="item.buried",
                severity="error",
                message=f"{_plural(count, 'item')} {_are(count)} inside something solid",
                cells=cells,
                cell_count=count,
            )
        )
    stranded = [
        (int(i.x), int(i.y)) for i in placed if (int(i.x), int(i.y)) not in reached
    ]
    if stranded:
        cells, count = _cap(stranded)
        out.append(
            Finding(
                code="item.stranded",
                severity="error",
                message=f"{_plural(count, 'item')} cannot be walked to",
                cells=cells,
                cell_count=count,
            )
        )

    # An item within reach of a spawn is a free pickup for whoever died last,
    # which turns dying into a resupply.
    spawns = [physics.spawn_at(sim, s) for s in cmap.spawns()]
    on_spawn = [
        (int(i.x), int(i.y))
        for i in placed
        if any(pickups.in_reach(i, s.x, s.y, s.z) for s in spawns)
    ]
    if on_spawn:
        cells, count = _cap(on_spawn)
        out.append(
            Finding(
                code="item.on_spawn",
                severity="warn",
                message=(
                    f"{_plural(count, 'item')} {_are(count)} within pickup reach of a spawn; "
                    "dying would be a resupply"
                ),
                cells=cells,
                cell_count=count,
            )
        )


def _check_ladders(sim: physics.World, out: list[Finding]) -> None:
    """A ladder is only a route if climbing it ends with you standing somewhere.

    The failure is quiet and specific: the body is 2.2 cubes wide, so a ladder
    flush against the lip it serves is already stood on by anyone at its foot,
    and one set too far back drops you before the ledge. Both look fine in the
    source, so this climbs each one the way a player would and insists on
    arriving.
    """
    for ladder in sim.ladders:
        arrived = False
        # Either side: a mapper decides which way a ladder faces by where they
        # put it, and this asks only that *one* approach works.
        for sign in (1.0, -1.0):
            state = physics.PlayerState(
                x=ladder.x,
                y=ladder.y - sign,
                z=ladder.base,
                yaw=math.pi / 2 if sign > 0 else -math.pi / 2,
            )
            for _ in range(600):
                physics.step(
                    sim, state, physics.MoveInput(forward=1.0, dt=1 / 60), 1 / 60
                )
                if state.on_ground and state.z >= ladder.top - physics.STEP_HEIGHT:
                    arrived = True
                    break
            if arrived:
                break
        if not arrived:
            out.append(
                Finding(
                    code="ladder.dead_end",
                    severity="error",
                    message=(
                        f"the ladder at ({ladder.x:.0f}, {ladder.y:.0f}) spans "
                        f"{ladder.base:.0f} to {ladder.top:.0f} and cannot be "
                        "climbed to anywhere you can stand"
                    ),
                    cells=[[int(ladder.x), int(ladder.y)]],
                )
            )


def _check_water(sim: physics.World, out: list[Finding]) -> None:
    """The one water slip nothing else notices.

    A plane *below* every floor is how a map says it has no water — every
    official map ships one — so that is not an error. A plane above every floor
    is: the map becomes a swimming pool, nobody can jump, and the source looks
    completely ordinary.
    """
    floors = [
        sim.floor_at(x, y)
        for y in range(sim.ssize)
        for x in range(sim.ssize)
        if not sim.is_solid(x, y)
    ]
    if floors and max(floors) <= sim.waterlevel:
        out.append(
            Finding(
                code="water.floods",
                severity="error",
                message=(
                    f"the water level ({sim.waterlevel:.0f}) is above every floor; "
                    "the whole map is underwater"
                ),
            )
        )


def _check_objectives(
    cmap: CgzMap,
    sim: physics.World,
    reached: set[tuple[int, int]],
    out: list[Finding],
) -> None:
    """Flags and bomb sites, for the modes this map says it supports.

    **Every rule here is conditional on `cmap.modes`.** A deathmatch map failing
    "no bomb sites" would make the whole lint advisory, and an advisory lint is
    one nobody reads — which would cost more than these checks are worth. A map
    read from a real `.cgz` declares no modes at all and is checked for none of
    this, correctly: a community map has no idea what a bomb site is.
    """
    declared = set(cmap.modes or [])
    if not declared:
        return

    placed = objectives.place(sim, cmap)
    spawns = cmap.spawns()

    # Team balance matters to every mode with sides, not only to the objective
    # ones — a 6-2 split is a map that plays as a handicap match.
    if declared & {"tdm", "ctf", "defuse"}:
        cla = sum(1 for s in spawns if not s.attr2)
        rvsf = len(spawns) - cla
        if not cla or not rvsf or abs(cla - rvsf) > 1:
            out.append(
                Finding(
                    code="spawn.unbalanced",
                    severity="warn",
                    message=(
                        f"team spawns are {cla} to {rvsf}; a mode with sides wants "
                        "them even"
                    ),
                    cells=[[s.x, s.y] for s in spawns],
                )
            )

    if "ctf" in declared:
        teams = sorted(f.team for f in placed.flags)
        if teams != [0, 1]:
            out.append(
                Finding(
                    code="flag.count",
                    severity="error",
                    message=(
                        f"capture the flag needs one ctf_flag per team; this map has "
                        f"{len(placed.flags)}"
                    ),
                    cells=[[int(f.x), int(f.y)] for f in placed.flags],
                )
            )
        for flag in placed.flags:
            # The same question `_check_spawns` asks, and for the same reason: a
            # flag inside geometry is one nobody can take.
            if not physics.can_stand(sim, flag.x, flag.y, flag.z):
                out.append(
                    Finding(
                        code="flag.blocked",
                        severity="error",
                        message="a flag stand is inside something; it cannot be reached",
                        cells=[[int(flag.x), int(flag.y)]],
                    )
                )
            elif reached and (int(flag.x), int(flag.y)) not in reached:
                out.append(
                    Finding(
                        code="flag.reach",
                        severity="error",
                        message="a flag stand cannot be walked to from the first spawn",
                        cells=[[int(flag.x), int(flag.y)]],
                    )
                )

    if "defuse" in declared:
        if not placed.sites:
            out.append(
                Finding(
                    code="site.none",
                    severity="error",
                    message=(
                        "defuse is declared but the map has no objectives.sites; a "
                        "round could never end"
                    ),
                )
            )
        for site in placed.sites:
            if reached and (int(site.x), int(site.y)) not in reached:
                out.append(
                    Finding(
                        code="site.reach",
                        severity="error",
                        message=(
                            f"site {site.id} cannot be walked to from the first spawn"
                        ),
                        cells=[[int(site.x), int(site.y)]],
                    )
                )
            # Planting inside a spawn is not a round. The margin is the site's own
            # radius plus an item's reach, which is roughly "you would be taking
            # fire from people arriving".
            near = [
                s
                for s in spawns
                if (s.x - site.x) ** 2 + (s.y - site.y) ** 2
                < (site.radius + pickups.PICKUP_RADIUS) ** 2
            ]
            if near:
                out.append(
                    Finding(
                        code="site.near_spawn",
                        severity="error",
                        message=(
                            f"site {site.id} is on top of a spawn; planting there is "
                            "not a round"
                        ),
                        cells=[[int(site.x), int(site.y)]],
                    )
                )


def lint(cmap: CgzMap) -> list[Finding]:
    """Every playability check, over a built map. Errors first, then warnings.

    Order within a severity is the order the checks run, which is roughly cheap
    to expensive — but the sort is what a reader sees, and a reader wants the
    thing that breaks the map at the top.
    """
    out: list[Finding] = []
    _check_border(cmap, out)
    _check_writable(cmap, out)

    sim = physics.World.from_map(cmap)
    _check_spawns(cmap, sim, out)
    reached = _check_reachable(cmap, sim, out)
    _check_items(cmap, sim, reached, out)
    _check_objectives(cmap, sim, reached, out)
    _check_ladders(sim, out)
    _check_water(sim, out)

    return sorted(out, key=lambda f: 0 if f.severity == "error" else 1)
