"""How long it takes to walk from each team's spawns to each bomb site.

    uv run python tools/hassault_route_times.py hd_dust2 [path/to/map.json ...]

Shortest walking path over the baked cube grid, with the playability lint's own
rules for what a body can stand in and step onto (`maplint._standable`), so this
measures the map the server simulates, not the model. Eight-way moves, a diagonal
costing root two and only taken when both cells beside it are open. Distances are
in cubes; a cube is a third of a metre and a player runs at `MOVE_SPEED` cubes a
second, so the time is the fastest the fight can begin at a site, not a typical
round: it ignores crouching, stairs' slope, and any path that has to be walked
round something in the way.

Give it several JSONs to compare maps (the committed one, an older revision from
`git show HEAD:<path>`). Also prints how many *different* routes a team has to a
site: the shortest path, then the shortest one that stays at least `SEPARATION`
cubes from every cell of the ones already found. A map is more tactical the
more of these there are, and the closer in length.
"""

import heapq
import json
import math
import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from backend.modules.hassault import maplint, mapsource, physics  # noqa: E402

#: Cells a second route must keep from the ones already taken, in cubes.
SEPARATION = 14
#: A route this much longer than the shortest is still worth taking.
SLACK = 1.6

DIRS = [
    (1, 0, 1.0),
    (-1, 0, 1.0),
    (0, 1, 1.0),
    (0, -1, 1.0),
    (1, 1, math.sqrt(2)),
    (1, -1, math.sqrt(2)),
    (-1, 1, math.sqrt(2)),
    (-1, -1, math.sqrt(2)),
]


def load(path):
    with open(path, encoding="utf-8") as f:
        source = json.load(f)
    cmap = mapsource.build(source, name=os.path.basename(path))
    return source, cmap, physics.World.from_map(cmap)


#: What a jump costs on top of the cells it crosses, in cubes of running: the
#: time to leave the ground and land, at the speed a body runs.
JUMP_COST = 3.0
#: A 5-cube crouch-jump slows momentum cleanly vs a 4-cube stand jump.
CROUCH_JUMP_COST = JUMP_COST + 1.5


def _ladder_links(world, cells, climb):
    """Map `(x, y)` cells at ladder feet/heads to adjacent reachable cells."""
    links = defaultdict(list)
    for ladder in world.ladders:
        near = [
            (int(ladder.x) + dx, int(ladder.y) + dy)
            for dx in (-2, -1, 0, 1, 2)
            for dy in (-2, -1, 0, 1, 2)
            if (int(ladder.x) + dx, int(ladder.y) + dy) in cells
        ]
        feet = [
            c
            for c in near
            if abs(world.floor_at(*c) - ladder.base) <= physics.STEP_HEIGHT
        ]
        heads = [c for c in near if abs(world.floor_at(*c) - ladder.top) <= climb]
        span = max(1.0, ladder.top - ladder.base)
        climb_cost = span * (physics.MOVE_SPEED / physics.LADDER_SPEED)
        for a in feet:
            for b in heads:
                links[a].append((b, climb_cost))
                links[b].append((a, span * 0.6))
    return links


def dijkstra(world, cells, starts, blocked=frozenset(), max_jump=None):
    """Distance in cubes from the nearest of `starts` to every standable cell.

    Walks, steps up to `STEP_HEIGHT`, jumps up to `max_jump` (defaulting to
    `maplint.JUMP_CLIMB` = 5 cubes crouch-jump; `STAND_JUMP_CLIMB` = 4 cubes),
    and climbs ladders. Drops off ledges two cells at a time.
    """
    climb = maplint.JUMP_CLIMB if max_jump is None else max_jump
    ladders = _ladder_links(world, cells, climb)
    dist = {s: 0.0 for s in starts if s in cells}
    prev = {}
    heap = [(0.0, s) for s in dist]
    heapq.heapify(heap)
    while heap:
        d, cur = heapq.heappop(heap)
        if d > dist.get(cur, 1e18):
            continue
        cx, cy = cur
        here = world.floor_at(cx, cy)
        moves = list(ladders.get(cur, ()))
        for dx, dy, cost in DIRS:
            nxt = (cx + dx, cy + dy)
            if nxt not in cells or nxt in blocked:
                continue
            rise = world.floor_at(*nxt) - here
            if dx and dy:
                if rise > physics.STEP_HEIGHT:
                    continue
                if (cx + dx, cy) not in cells or (cx, cy + dy) not in cells:
                    continue
                moves.append((nxt, cost))
            elif rise <= physics.STEP_HEIGHT:
                moves.append((nxt, cost))
            elif rise <= climb:
                jcost = (
                    CROUCH_JUMP_COST if rise > maplint.STAND_JUMP_CLIMB else JUMP_COST
                )
                moves.append((nxt, cost + jcost))
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            near, far = (cx + dx, cy + dy), (cx + dx * 2, cy + dy * 2)
            if (
                near in cells
                or far not in cells
                or far in blocked
                or world.is_solid(*near)
            ):
                continue
            rise = world.floor_at(*far) - here
            if physics.STEP_HEIGHT < rise <= climb:
                jcost = (
                    CROUCH_JUMP_COST if rise > maplint.STAND_JUMP_CLIMB else JUMP_COST
                )
                moves.append((far, 2.0 + jcost))
            elif rise < -physics.STEP_HEIGHT:
                # Off a ledge: the cell at its foot is never standable (the body
                # would overlap the ledge), but walking off it lands two cells out.
                moves.append((far, 2.0))
        for nxt, cost in moves:
            nd = d + cost
            if nd < dist.get(nxt, 1e18):
                dist[nxt] = nd
                prev[nxt] = cur
                heapq.heappush(heap, (nd, nxt))
    return dist, prev


def path(prev, goal):
    out = [goal]
    while out[-1] in prev:
        out.append(prev[out[-1]])
    return out


def nearest(cells, x, y):
    return min(cells, key=lambda c: (c[0] - x) ** 2 + (c[1] - y) ** 2)


def teams(source):
    out = defaultdict(list)
    for sp in source["spawns"]:
        out[sp["team"]].append((int(sp["x"]), int(sp["y"])))
    return out


def measure(path_json):
    """`{(team, site id): [seconds of the shortest route, then of each further one]}`.

    A pair with no way there maps to an empty list. Also returns the world and its
    standable cells, so a caller can ask about a place in particular.
    """
    source, cmap, world = load(path_json)
    cells = maplint._standable(world)
    sites = source["objectives"]["sites"]
    out = {}
    for team, spawns in sorted(teams(source).items()):
        starts = [nearest(cells, x, y) for x, y in spawns]
        dist, prev = dijkstra(world, cells, starts)
        for site in sites:
            # The nearest cell of the site that this team can actually get to: the
            # centre may be a crate's top, or a pocket nobody can enter.
            radius = float(site.get("radius", 12)) + 2
            inside = [
                c
                for c in dist
                if (c[0] - site["x"]) ** 2 + (c[1] - site["y"]) ** 2 <= radius * radius
            ]
            if not inside:
                out[(team, site["id"])] = []
                continue
            goal = min(
                inside, key=lambda c: (c[0] - site["x"]) ** 2 + (c[1] - site["y"]) ** 2
            )
            best = dist[goal]
            # Distinct routes: ban a corridor round each path found, and look again.
            banned, found = set(), [best]
            current = path(prev, goal)
            for _ in range(5):
                for cx, cy in current:
                    for dx in range(-SEPARATION, SEPARATION + 1, 2):
                        for dy in range(-SEPARATION, SEPARATION + 1, 2):
                            if dx * dx + dy * dy <= SEPARATION * SEPARATION:
                                banned.add((cx + dx, cy + dy))
                # The ends are shared by every route: leave them open.
                for end in (goal, *starts):
                    for dx in range(-SEPARATION, SEPARATION + 1):
                        for dy in range(-SEPARATION, SEPARATION + 1):
                            banned.discard((end[0] + dx, end[1] + dy))
                d2, p2 = dijkstra(world, cells, starts, frozenset(banned))
                if goal not in d2 or d2[goal] > best * SLACK:
                    break
                found.append(d2[goal])
                current = path(p2, goal)
            out[(team, site["id"])] = [f / physics.MOVE_SPEED for f in found]
    return out, world, cells


def report(label, path_json):
    routes, _, cells = measure(path_json)
    print(f"\n== {label} ({os.path.basename(path_json)}): {len(cells)} standable cells")
    for (team, site), times in routes.items():
        if not times:
            print(f"  team {team} -> {site}: UNREACHABLE")
            continue
        alt = ", ".join(f"{t:.1f}s" for t in times)
        print(
            f"  team {team} -> {site}: {times[0]:4.1f} s"
            f"   routes within {SLACK}x: {len(times)} ({alt})"
        )


if __name__ == "__main__":
    name = sys.argv[1]
    paths = sys.argv[2:] or [
        os.path.join("backend", "modules", "hassault", "maps", f"{name}.json")
    ]
    for p in paths:
        report(os.path.basename(os.path.dirname(p)) or "map", p)
