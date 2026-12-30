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
    """Every course block on `hd_jump` must be open-sky and standable at exact integer
    height, and Stage 02's real duck beams & vent must enforce exact 5c headroom."""
    cmap = mapsource.load_bundled("hd_jump")
    assert cmap is not None
    assert maplint.lint(cmap) == []
    w = physics.World.from_map(cmap)
    platforms = [
        ("Hub_Deck", 112, 112, 4.0),
        ("Spire_L1", 114, 128, 8.0),
        ("Spire_L2", 128, 141, 12.0),
        ("Spire_L3", 141, 128, 17.0),
        ("Spire_L4", 128, 114, 22.0),
        ("Spire_Core", 128, 128, 30.0),
        ("S1_Start", 33, 41, 4.0),
        ("S1_StepUp", 45, 41, 5.0),
        ("S1_Step1", 57, 41, 7.0),
        ("S1_Step2", 71, 41, 10.0),
        ("S1_Step3", 86, 41, 14.0),
        ("S1_Cap5", 86, 25, 19.0),
        ("S1_Gap_6", 103, 41, 14.0),
        ("S1_Gap_8", 121, 41, 14.0),
        ("S1_Gap_10", 141, 41, 14.0),
        ("S1_Gap_12", 164, 41, 14.0),
        ("S2_Start", 182, 32, 4.0),
        ("S2_CJ_1", 199, 34, 9.0),
        ("S2_CJ_2", 217, 34, 14.0),
        ("S2_CJ_3", 217, 55, 19.0),
        ("S2_Duck_Deck", 195, 56, 19.0),
        ("S3_Runway", 183, 91, 6.0),
        ("S3_LJ_12", 213, 92, 6.0),
        ("S3_LJ_15", 213, 125, 6.0),
        ("S3_Strafe_Land", 191, 125, 5.0),
        ("S3_UWrap_Launch", 188, 153, 6.0),
        ("S3_UWrap_Land", 204, 153, 4.0),
        ("S4_Runway", 210, 203, 6.0),
        ("S4_Bhop_1", 167, 203, 7.0),
        ("S4_Bhop_2", 144, 203, 8.0),
        ("S4_Bhop_3", 121, 203, 9.0),
        ("S4_Bhop_Trophy", 92, 203, 9.0),
        ("S8_Combo_Vault", 46, 203, 9.0),
        ("S5_Tower", 35, 124, 22.0),
        ("S5_MidDeck", 57, 147, 14.0),
        ("S5_Launch", 54, 123, 15.0),
        ("S5_Drop1", 68, 123, 12.0),
        ("S5_Drop2", 82, 123, 6.0),
        ("S6_Pad", 35, 82, 4.0),
        ("S6_Vert_7", 56, 82, 11.0),
        ("S6_Vert_16", 76, 82, 20.0),
        ("S6_Vert_26", 93, 82, 30.0),
        ("S6_Horiz_Launch", 115, 77, 16.0),
        ("S6_Horiz_Land", 152, 77, 16.0),
    ]
    for name, x, y, want_z in platforms:
        assert not w.is_solid(x, y), f"{name} ({x}, {y}) is SOLID"
        fl = w.floor_at(x, y)
        cl = w.ceil_at(x, y)
        assert abs(fl - want_z) <= 0.5, f"{name} floor={fl}, want={want_z}"
        assert cl - fl >= 6.0, f"{name} headroom={cl - fl} < 6.0"

    # Real colliding 5c crouch ceilings on Stage 02 (block standing 5.2, pass crouch 4.075)
    for name, x, y, want_f, want_c in [
        ("S2_Duck_Beam_1", 200, 56, 19.0, 24.0),
        ("S2_Duck_Beam_2", 190, 56, 19.0, 24.0),
        ("S2_Vent", 176, 56, 23.0, 28.0),
    ]:
        assert not w.is_solid(x, y), f"{name} is SOLID"
        fl, cl = w.floor_at(x, y), w.ceil_at(x, y)
        assert fl == pytest.approx(want_f), f"{name} floor={fl}, want={want_f}"
        assert cl == pytest.approx(want_c), f"{name} ceil={cl}, want={want_c}"
        assert not physics.can_stand(w, x + 0.5, y + 0.5, fl, physics.STANDING_HEIGHT)
        assert physics.can_stand(w, x + 0.5, y + 0.5, fl, physics.CROUCH_HEIGHT)


def test_hd_jump_skill_gates_are_strict():
    """Verify every skill-gated platform on the REAL baked `hd_jump` grid rejects
    basic jumps and accepts its intended movement technique."""
    import math

    from backend.modules.hassault import weapons

    cmap = mapsource.load_bundled("hd_jump")
    assert cmap is not None
    w = physics.World.from_map(cmap)
    wby_id = {wpn.id: wpn for wpn in weapons.WEAPONS}
    dt = 1.0 / 120.0

    def sim(
        x0,
        y0,
        z0,
        vx,
        vy,
        yaw_deg,
        target_rect,
        *,
        knife=False,
        crouch=False,
        shots=(),
        turn=None,
        turn_rate=0.0,
    ):
        tx0, ty0, tx1, ty1, tz = target_rect
        rad = math.radians(yaw_deg)
        p = physics.PlayerState(
            x=x0, y=y0, z=z0, vel_x=vx, vel_y=vy, vel_z=0.0, yaw=rad, on_ground=True
        )
        physics.step(
            w,
            p,
            physics.MoveInput(forward=1.0, jump=True, crouch=False, knife=knife),
            dt,
        )
        fired = set()
        t = 0.0
        for _ in range(480):
            t += dt
            if turn_rate != 0.0:
                p.yaw += math.radians(turn_rate) * dt
            if turn is not None and t >= turn[0]:
                p.yaw = math.radians(turn[1])
            for idx, (tf, wid, yd, pd) in enumerate(shots):
                if idx not in fired and t >= tf:
                    fired.add(idx)
                    wpn = wby_id[wid]
                    kx, ky, kz = weapons.kick_vector(
                        wpn,
                        math.radians(yd),
                        math.radians(pd),
                        crouching=(p.crouch > 0.5),
                        airborne=True,
                    )
                    p.vel_x += kx
                    p.vel_y += ky
                    p.vel_z += kz
            physics.step(
                w,
                p,
                physics.MoveInput(forward=1.0, jump=False, crouch=crouch, knife=knife),
                dt,
            )
            if p.on_ground:
                return tx0 <= p.x <= tx1 and ty0 <= p.y <= ty1 and p.z >= tz - 0.1
        return False

    # 1. Stage 01: +1c auto step-up without jumping, +4c standing, +5c cap marker
    p_step = physics.PlayerState(x=40.5, y=41.0, z=4.0, vel_x=18.0, yaw=0.0, on_ground=True)
    for _ in range(40):
        physics.step(w, p_step, physics.MoveInput(forward=1.0), dt)
    assert p_step.x >= 42.5 and p_step.z == pytest.approx(5.0)
    assert sim(74.5, 41.0, 10.0, 18.0, 0.0, 0.0, (79.0, 34.0, 92.0, 48.0, 14.0), crouch=False)
    cap5 = (80.0, 20.0, 92.0, 31.2, 19.0)
    assert not sim(86.0, 35.0, 14.0, 0.0, -18.0, -90.0, cap5, crouch=False)
    assert sim(86.0, 35.0, 14.0, 0.0, -18.0, -90.0, cap5, crouch=True)

    # 2. Crouch-jump gate: S2_Start -> S2_CJ_1 (z=4 -> 9, +5c)
    s2_cj1 = (188.8, 24.0, 208.0, 44.0, 9.0)
    assert not sim(188.5, 34.0, 4.0, 18.0, 0.0, 0.0, s2_cj1, crouch=False)
    assert sim(188.5, 34.0, 4.0, 18.0, 0.0, 0.0, s2_cj1, crouch=True)

    # 3. Knife-boost longjump gate: S3_LJ_12 -> S3_LJ_15 (15c flat at z=6)
    s3_lj15 = (204.0, 115.8, 222.0, 134.0, 6.0)
    assert not sim(213.0, 103.0, 6.0, 0.0, 18.0, 90.0, s3_lj15, knife=False, crouch=True)
    assert sim(213.0, 103.0, 6.0, 0.0, 19.8, 90.0, s3_lj15, knife=True, crouch=True)

    # 4. 90-deg corner air-strafe gate: S3_LJ_15 -> S3_Strafe_Land around S3_Strafe_Wall (4c thick)
    s3_land = (182.0, 117.0, 201.0, 134.5, 5.0)
    straight_ok = any(
        sim(
            sx,
            sy,
            6.0,
            -19.8 * math.cos(math.radians(deg)),
            19.8 * math.sin(math.radians(deg)),
            180.0 - deg,
            s3_land,
            knife=True,
            crouch=True,
        )
        for sx in (205.5, 206.5)
        for sy in (132.5, 133.5)
        for deg in range(0, 75, 5)
    )
    assert not straight_ok, "S3 corner air-strafe wall was bypassed by a straight jump"
    strafe_ok = any(
        sim(
            sx,
            134.8,
            6.0,
            -19.8 * math.cos(math.radians(sd)),
            19.8 * math.sin(math.radians(sd)),
            180.0 - sd,
            s3_land,
            knife=True,
            crouch=True,
            turn=(sw, 180.0 + td),
        )
        for sx in (205.5, 206.5, 207.5)
        for sd in (20, 35, 50)
        for td in (45, 60, 75, 90)
        for sw in (0.10, 0.16, 0.22)
    )
    assert strafe_ok, "S3 corner air-strafe should be clearable with a curved strafe"

    # 5. Curved U-wrap gate: S3_UWrap_Launch (z=6) -> S3_UWrap_Land (z=4) around S3_UWrap_Wall
    u_land = (197.0, 144.0, 212.0, 163.1, 4.0)
    assert not any(
        sim(
            193.5,
            163.0,
            6.0,
            19.8 * math.cos(math.radians(d)),
            19.8 * math.sin(math.radians(d)),
            d,
            u_land,
            knife=True,
            crouch=True,
        )
        for d in range(-45, 75, 5)
    )
    assert any(
        sim(
            193.5,
            163.0,
            6.0,
            19.8 * math.cos(math.radians(20)),
            19.8 * math.sin(math.radians(20)),
            20.0,
            u_land,
            knife=True,
            crouch=True,
            turn_rate=rate,
        )
        for rate in (-240.0, -300.0)
    )

    # 6. Bhop-only gate: S4_Runway -> S4_Bhop_1 (gap=15c dz=+1c)
    s4_b1 = (162.0, 194.0, 172.0, 212.0, 7.0)
    assert not sim(185.0, 203.0, 6.0, -19.8, 0.0, 180.0, s4_b1, knife=True, crouch=True)
    assert sim(185.6, 203.0, 6.0, -22.5, 0.0, 180.0, s4_b1, knife=False, crouch=True)

    # 7. Deep water safe-fall plunge from S5_Tower (z=22 -> basin -4, waterlevel=2.0)
    p_plunge = physics.PlayerState(x=35.0, y=151.0, z=22.0, on_ground=False)
    for _ in range(600):
        physics.step(w, p_plunge, physics.MoveInput(), dt)
        if p_plunge.on_ground:
            break
    assert p_plunge.on_ground and physics.fall_damage(p_plunge.fall_speed) == 0.0

    # 8. Vertical shoot-jump weapon tiers: +7c Scout, +9c Sniper (Scout fails!), +10c Shotgun
    s6_v7 = (46.8, 72.0, 64.0, 92.0, 11.0)
    assert not sim(43.0, 82.0, 4.0, 18.0, 0.0, 0.0, s6_v7, crouch=True)
    assert sim(
        43.0, 82.0, 4.0, 18.0, 0.0, 0.0, s6_v7, crouch=True, shots=[(0.02, "scout", 0.0, -89.0)]
    )
    s6_v16 = (66.8, 72.0, 84.0, 92.0, 20.0)
    assert not sim(
        63.0, 82.0, 11.0, 18.0, 0.0, 0.0, s6_v16, crouch=True, shots=[(0.02, "scout", 0.0, -89.0)]
    )
    assert sim(
        63.0, 82.0, 11.0, 18.0, 0.0, 0.0, s6_v16, crouch=True, shots=[(0.02, "sniper", 0.0, -89.0)]
    )
    s6_v26 = (84.8, 72.0, 100.0, 92.0, 30.0)
    assert not sim(83.0, 82.0, 20.0, 18.0, 0.0, 0.0, s6_v26, crouch=True)
    assert sim(
        83.0, 82.0, 20.0, 18.0, 0.0, 0.0, s6_v26, crouch=True, shots=[(0.02, "shotgun", 0.0, -89.0)]
    )

    # 9. Horizontal shoot-jump gate: S6_Horiz_Launch -> S6_Horiz_Land (22c flat at z=16)
    s6_hl = (143.0, 68.0, 160.0, 86.0, 16.0)
    assert not sim(122.9, 77.0, 16.0, 22.5, 0.0, 0.0, s6_hl, knife=True, crouch=True)
    assert sim(
        122.4,
        77.0,
        16.0,
        18.0,
        0.0,
        0.0,
        s6_hl,
        crouch=True,
        shots=[(0.03, "shotgun", 180.0, -35.0)],
    )

    # 10. Master Combo Vault: S4_Bhop_Trophy -> S8_Combo_Vault (26c flat at z=9)
    s8_vault = (34.0, 190.0, 59.0, 216.0, 9.0)
    assert not sim(83.0, 203.0, 9.0, -22.5, 0.0, 180.0, s8_vault, knife=True, crouch=True)
    assert not sim(
        83.0,
        203.0,
        9.0,
        -18.0,
        0.0,
        180.0,
        s8_vault,
        crouch=True,
        shots=[(0.03, "shotgun", 0.0, -35.0)],
    )
    assert sim(
        83.6,
        203.0,
        9.0,
        -22.5,
        0.0,
        180.0,
        s8_vault,
        crouch=True,
        shots=[(0.03, "shotgun", 0.0, -35.0)],
    )
