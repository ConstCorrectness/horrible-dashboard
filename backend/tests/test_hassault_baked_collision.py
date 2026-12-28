"""Baked collision for the modelled maps, and the jump the lint allows on it."""

import json

import pytest

from backend.modules.hassault import maplint, mapsource, physics


def _ledge_landing(height: int, *, crouch_jump: bool = False) -> float:
    """Run at a ledge of `height`, jump (optionally crouch-tucking mid-air), and report where the body ends up."""
    best = 0.0
    for jump_at in (0.30, 0.35, 0.40, 0.45, 0.50):
        source = {
            "sfactor": 6,
            "brushes": [
                {"op": "room", "rect": [2, 2, 40, 20], "floor": 0, "ceil": 30},
                {"op": "room", "rect": [25, 2, 17, 20], "floor": height, "ceil": 30},
            ],
        }
        world = physics.World.from_map(mapsource.build(source, name="ledge"))
        player = physics.PlayerState(x=10.5, y=10.5, z=0, on_ground=True)
        for i in range(240):
            t = i / 120
            move = physics.MoveInput(
                forward=1,
                jump=jump_at < t < jump_at + 0.05,
                crouch=crouch_jump and t >= jump_at + 0.04,
                dt=1 / 120,
            )
            physics.step(world, player, move, 1 / 120)
        best = max(best, player.z)
    return best


def test_maplint_jump_climb():
    """`STAND_JUMP_CLIMB` (4) and crouch-jump `JUMP_CLIMB` (5) are measured."""
    stand_top = int(maplint.STAND_JUMP_CLIMB)
    assert _ledge_landing(stand_top, crouch_jump=False) == pytest.approx(stand_top)
    assert _ledge_landing(stand_top + 1, crouch_jump=False) == pytest.approx(0.0)

    crouch_top = int(maplint.JUMP_CLIMB)
    assert _ledge_landing(crouch_top, crouch_jump=True) == pytest.approx(crouch_top)
    assert _ledge_landing(crouch_top + 1, crouch_jump=True) == pytest.approx(0.0)


GLB_MAPS = [
    name
    for name in mapsource.bundled_names()
    if json.loads(mapsource.source_path(name).read_text(encoding="utf-8")).get("format")
    == "gltf"
]


@pytest.mark.parametrize("name", GLB_MAPS)
def test_modelled_maps_simulate_their_model(name):
    """A hosted match runs the JSON brushes, never the GLB. They must be the
    bake of the GLB — a hand-drawn sketch there is every prop walk-through online."""
    world = mapsource.load_bundled(name)
    assert world is not None and world.baked_collision


@pytest.mark.parametrize("name", GLB_MAPS)
def test_bake_is_of_the_current_model(name):
    """The grid was baked from the mesh the generator last exported.

    The generator writes the hash of its collision mesh as `collisionSource`, the
    bake the hash of what it read as `collisionBaked`. A map regenerated and not
    re-baked keeps the old grid under the new model — players walking into
    walls that moved, standing on floors that are gone — and nothing else
    notices. A bake from the shipped GLB (`--from-shipped`) fails here too: its
    floors move.
    """
    source = json.loads(mapsource.source_path(name).read_text(encoding="utf-8"))
    assert source.get("collisionSource"), "regenerate the map: no collisionSource"
    assert source.get("collisionBaked") == source["collisionSource"], (
        "re-bake: the grid is not the bake of the current model "
        "(tools/blender/bake_collision.py)"
    )


def test_hd_jump_every_platform_is_standable():
    """Every course block on `hd_jump` must be open-sky and standable in baked collision."""
    cmap = mapsource.load_bundled("hd_jump")
    assert cmap is not None
    w = physics.World.from_map(cmap)
    platforms = [
        ("Hub_Deck", 112, 112, 4.0),
        ("Spire_L1", 114, 128, 7.5),
        ("Spire_L2", 128, 141, 11.5),
        ("Spire_L3", 141, 128, 16.0),
        ("Spire_L4", 128, 114, 20.8),
        ("Spire_Core", 128, 128, 25.5),
        ("S1_Start", 37, 43, 4.0),
        ("S1_Step1", 56, 43, 5.5),
        ("S1_Step2", 72, 43, 8.5),
        ("S1_Step3", 88, 43, 12.5),
        ("S1_Gap_6", 106, 43, 12.5),
        ("S1_Gap_8", 126, 43, 12.5),
        ("S1_Gap_10", 150, 43, 12.5),
        ("S2_Start", 182, 43, 4.0),
        ("S2_CJ_1", 200, 43, 8.8),
        ("S2_CJ_2", 218, 43, 13.6),
        ("S2_CJ_3", 218, 63, 18.4),
        ("S2_Duck_Deck", 193, 63, 18.4),
        ("S3_Runway", 183, 103, 6.0),
        ("S3_LJ_11", 212, 103, 6.0),
        ("S3_LJ_12", 212, 133, 6.0),
        ("S3_Strafe_Land", 184, 135, 6.0),
        ("S4_Start", 210, 200, 6.0),
        ("S4_Pad_0", 184, 200, 6.0),
        ("S4_Pad_1", 166, 200, 6.0),
        ("S4_Pad_2", 147, 200, 6.0),
        ("S4_Pad_3", 127, 200, 6.0),
        ("S4_Pad_4", 106, 200, 6.0),
        ("S4_Finish", 75, 200, 6.0),
        ("S5_Tower", 35, 129, 22.0),
        ("S5_MidDeck", 57, 157, 14.0),
        ("S5_Drop1", 54, 127, 12.0),
        ("S5_Drop2", 74, 127, 8.0),
        ("S6_Pad", 42, 82, 4.0),
        ("S6_Recoil_7", 65, 82, 10.5),
        ("S6_Recoil_14", 87, 82, 18.0),
    ]
    for name, x, y, want_z in platforms:
        assert not w.is_solid(x, y), f"{name} ({x}, {y}) is SOLID"
        fl = w.floor_at(x, y)
        cl = w.ceil_at(x, y)
        assert abs(fl - want_z) <= 1.0, f"{name} floor={fl}, want={want_z}"
        assert cl - fl >= 6.0, f"{name} headroom={cl - fl} < 6.0"
