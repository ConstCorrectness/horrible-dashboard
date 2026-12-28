#!/usr/bin/env python3
"""
hd_jump: the Jump Course — a sunlit sky-courtyard movement & trick-jump arena.

Authored in metres at 1 cube = 1/3 m (`C = 1/3`), matching `generate_aim.py`,
inside a 256x256 cube grid (`x: 16..240`, `y: 16..240` open arena).

A shallow water catch basin (`floor = -4 cubes`, `waterlevel = 2.0 cubes`) spans
the outer courtyard so missed jumps splash down harmlessly with zero fall damage,
with wide steel/concrete recovery stairs and ladders back to the central Hub Deck
(`z = 4 cubes`).

Seven physics-calibrated stages ring the central Hub:
  01. Fundamentals: 1.6-cube step-ups, 3 & 4-cube stand-jumps, 8/10/12-cube gaps.
  02. Crouch-Jump & Duck Tunnels: 5-cube ledges (CROUCH_KNEE_TUCK) + low beams.
  03. Longjump & Air-Strafe Bay: 14/17/20-cube gaps + corner wrap-around pillars.
  04. Bhop / Chain-Boost Runway: rhythmic pads spaced for the 0.25s chain window.
  05. Ladder Launch & Drop-Catch Tower: tall climbable ladders + drop ledges.
  06. Shoot-Jump / Recoil Launch Arena: 8 & 11-cube balconies (shotgun/sniper).
  07. The Spire: combined vertical gauntlet up to the z = 36-cube Summit deck.

Run headless on Blender 5.3:

    /opt/blender-5.3/blender --background --factory-startup --python tools/blender/generate_jump.py
"""

import os
import sys

try:
    import bmesh
    import bpy
    from mathutils import Vector
except ImportError:
    print(
        "Error: generate_jump.py must be run from within Blender "
        "(e.g. `/opt/blender-5.3/blender --background --factory-startup --python ...`)"
    )
    sys.exit(1)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import maplib  # noqa: E402

C = 1.0 / 3.0  # 1 cube = 1/3 metre

# Arena extents in cubes
X0, X1 = 16, 240
Y0, Y1 = 16, 240
BASIN_Z = -4.0  # recessed floor under water
HUB_Z = 4.0  # central hub deck top (cubes)
WALL_TOP = 54.0  # tall courtyard perimeter wall (cubes)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for col in list(bpy.data.collections):
        bpy.data.collections.remove(col)


def collection(name):
    col = bpy.data.collections.get(name)
    if not col:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def span_c(col, name, x0, y0, z0, x1, y1, z1, material):
    """Axis-aligned box authored in **cube coordinates** (converted to metres)."""
    cx = (x0 + x1) * 0.5 * C
    cy = (y0 + y1) * 0.5 * C
    cz = (z0 + z1) * 0.5 * C
    sx = abs(x1 - x0) * C
    sy = abs(y1 - y0) * C
    sz = abs(z1 - z0) * C
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    col.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector((sx, sy, sz)), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector((cx, cy, cz)), verts=bm.verts)
    bm.to_mesh(mesh)
    bm.free()
    obj.data.materials.append(material)
    return obj


def add_platform(col, name, x0, y0, x1, y1, z_top, thickness, mats, accent=True):
    """Floating or supported jump block with a crisp safety-orange edge strip."""
    z0 = z_top - thickness
    span_c(col, name, x0, y0, z0, x1, y1, z_top, mats["concrete"])
    if accent:
        # Thin non-colliding top rim strip so every landing edge reads instantly.
        t = 0.35
        span_c(
            col,
            f"{name}_RimS_NonCol",
            x0,
            y0,
            z_top - 0.15,
            x1,
            y0 + t,
            z_top + 0.015,
            mats["orange"],
        )
        span_c(
            col,
            f"{name}_RimN_NonCol",
            x0,
            y1 - t,
            z_top - 0.15,
            x1,
            y1,
            z_top + 0.015,
            mats["orange"],
        )
        span_c(
            col,
            f"{name}_RimW_NonCol",
            x0,
            y0 + t,
            z_top - 0.15,
            x0 + t,
            y1 - t,
            z_top + 0.015,
            mats["orange"],
        )
        span_c(
            col,
            f"{name}_RimE_NonCol",
            x1 - t,
            y0 + t,
            z_top - 0.15,
            x1,
            y1 - t,
            z_top + 0.015,
            mats["orange"],
        )


def add_stairs_x(col, name, x_start, y0, y1, z0, z1, steps, mats):
    """Stairs climbing along +X (negative step count if x_start > x_end)."""
    dx = (2.0 if steps > 0 else -2.0)
    n = abs(steps)
    dz = (z1 - z0) / n
    for i in range(n):
        xa = x_start + i * dx
        xb = xa + dx
        zt = z0 + (i + 1) * dz
        span_c(col, f"{name}_{i}", min(xa, xb), y0, z0 - 2.0, max(xa, xb), y1, zt, mats["steel"])


def add_stairs_y(col, name, x0, x1, y_start, z0, z1, steps, mats):
    """Stairs climbing along +Y (or -Y when steps < 0)."""
    dy = (2.0 if steps > 0 else -2.0)
    n = abs(steps)
    dz = (z1 - z0) / n
    for i in range(n):
        ya = y_start + i * dy
        yb = ya + dy
        zt = z0 + (i + 1) * dz
        span_c(col, f"{name}_{i}", x0, min(ya, yb), z0 - 2.0, x1, max(ya, yb), zt, mats["steel"])


def add_ladder_prop(col, name, x, y, z0, z1, facing_axis, mats):
    """Visual steel ladder frame (`_NonCol` — server `ladder` entity owns climb)."""
    rail_off = 1.15
    if facing_axis in ("+x", "-x"):
        for s in (-rail_off, rail_off):
            span_c(col, f"{name}_Rail_{s:+.0f}_NonCol", x - 0.2, y + s - 0.15, z0, x + 0.2, y + s + 0.15, z1 + 0.8, mats["trim"])
        rz = z0 + 1.2
        idx = 0
        while rz < z1:
            span_c(col, f"{name}_Rung_{idx}_NonCol", x - 0.12, y - rail_off, rz - 0.1, x + 0.12, y + rail_off, rz + 0.1, mats["orange"])
            rz += 2.2
            idx += 1
    else:
        for s in (-rail_off, rail_off):
            span_c(col, f"{name}_Rail_{s:+.0f}_NonCol", x + s - 0.15, y - 0.2, z0, x + s + 0.15, y + 0.2, z1 + 0.8, mats["trim"])
        rz = z0 + 1.2
        idx = 0
        while rz < z1:
            span_c(col, f"{name}_Rung_{idx}_NonCol", x - rail_off, y - 0.12, rz - 0.1, x + rail_off, y + 0.12, rz + 0.1, mats["orange"])
            rz += 2.2
            idx += 1


def add_portal_arch(col, name, x0, y0, x1, y1, z_base, height, mats, color_key="orange"):
    """Open steel gateway frame marking each stage entrance (`_NonCol` top trim)."""
    thick = 1.2
    span_c(col, f"{name}_L_NonCol", x0, y0, z_base, x0 + thick, y0 + thick, z_base + height, mats["trim"])
    span_c(col, f"{name}_R_NonCol", x1 - thick, y1 - thick, z_base, x1, y1, z_base + height, mats["trim"])
    span_c(col, f"{name}_Top_NonCol", x0, y0, z_base + height, x1, y1, z_base + height + 1.2, mats[color_key])


def materials():
    m = maplib.make_material
    return {
        "floor": m("Mat_Jump_Concrete_Floor", (0.58, 0.60, 0.63), roughness=0.82),
        "wall": m("Mat_Jump_Concrete_Wall", (0.72, 0.73, 0.75), roughness=0.88),
        "concrete": m("Mat_Jump_Concrete_Floor_Block", (0.64, 0.66, 0.69), roughness=0.78),
        "steel": m("Mat_Jump_Steel_Catwalk", (0.28, 0.31, 0.36), metallic=0.75, roughness=0.40),
        "trim": m("Mat_Jump_Steel_Trim", (0.18, 0.21, 0.26), metallic=0.82, roughness=0.35),
        "wood": m("Mat_Jump_Wood_Deck", (0.55, 0.39, 0.24), roughness=0.55),
        "orange": m("Mat_Jump_Orange_Edge", (0.94, 0.38, 0.08), roughness=0.42),
        "cyan": m("Mat_Jump_Cyan_Edge", (0.10, 0.72, 0.90), roughness=0.38),
        "lime": m("Mat_Jump_Lime_Edge", (0.22, 0.80, 0.34), roughness=0.42),
        "glow": m(
            "Mat_Jump_Stage_Glow",
            (1.0, 0.85, 0.55),
            emission=(1.0, 0.72, 0.28),
            strength=7.0,
        ),
        "beacon": m(
            "Mat_Jump_Summit_Glow",
            (0.40, 0.92, 1.0),
            emission=(0.25, 0.82, 1.0),
            strength=9.0,
        ),
    }


def build_shell_and_hub(col, mats):
    t = 4.0
    # Basin floor at z = -4 cubes
    span_c(col, "Basin_Floor", X0 - t, Y0 - t, BASIN_Z - 2.0, X1 + t, Y1 + t, BASIN_Z, mats["floor"])
    # Outer perimeter walls
    span_c(col, "Wall_West", X0 - t, Y0 - t, BASIN_Z, X0, Y1 + t, WALL_TOP, mats["wall"])
    span_c(col, "Wall_East", X1, Y0 - t, BASIN_Z, X1 + t, Y1 + t, WALL_TOP, mats["wall"])
    span_c(col, "Wall_South", X0, Y0 - t, BASIN_Z, X1, Y0, WALL_TOP, mats["wall"])
    span_c(col, "Wall_North", X0, Y1, BASIN_Z, X1, Y1 + t, WALL_TOP, mats["wall"])

    # Horizontal architectural reveal bands along walls (pure visual depth)
    for z in (12, 24, 36):
        span_c(col, f"Band_W_{z}_NonCol", X0, Y0, z, X0 + 0.35, Y1, z + 0.8, mats["trim"])
        span_c(col, f"Band_E_{z}_NonCol", X1 - 0.35, Y0, z, X1, Y1, z + 0.8, mats["trim"])
        span_c(col, f"Band_S_{z}_NonCol", X0, Y0, z, X1, Y0 + 0.35, z + 0.8, mats["trim"])
        span_c(col, f"Band_N_{z}_NonCol", X0, Y1 - 0.35, z, X1, Y1, z + 0.8, mats["trim"])

    # Central Hub Deck (104..152, 104..152, top z = 4)
    span_c(col, "Hub_Deck", 104, 104, BASIN_Z, 152, 152, HUB_Z, mats["floor"])
    # Wood inlay compass ring at center
    span_c(col, "Hub_Inlay_NonCol", 116, 116, HUB_Z, 140, 140, HUB_Z + 0.04, mats["wood"])
    # Wide recovery stairs out of water on all 4 cardinal sides
    add_stairs_y(col, "Hub_Stairs_S", 122, 134, 92, BASIN_Z, HUB_Z, 6, mats)
    add_stairs_y(col, "Hub_Stairs_N", 122, 134, 164, BASIN_Z, HUB_Z, -6, mats)
    add_stairs_x(col, "Hub_Stairs_W", 92, 122, 134, BASIN_Z, HUB_Z, 6, mats)
    add_stairs_x(col, "Hub_Stairs_E", 164, 122, 134, BASIN_Z, HUB_Z, -6, mats)


def build_stage_01_fundamentals(col, mats):
    """South lane (x: 40..104, y: 24..64): step-ups, stand jumps, 8/10/12 gaps."""
    add_platform(col, "S1_Start", 28, 30, 46, 56, HUB_Z, 8.0, mats)
    add_portal_arch(col, "S1_Portal", 44, 30, 45.2, 56, HUB_Z, 9.0, mats, "lime")
    # Step-ups & standing vertical jumps (1.6, 3.0, 4.0 cubes)
    add_platform(col, "S1_Step1", 50, 36, 62, 50, HUB_Z + 1.6, 9.6, mats)
    add_platform(col, "S1_Step2", 66, 36, 78, 50, HUB_Z + 4.6, 12.6, mats)
    add_platform(col, "S1_Step3", 82, 36, 94, 50, HUB_Z + 8.6, 16.6, mats)
    # Horizontal gap blocks: 8, 10, 12 cube gaps
    add_platform(col, "S1_Gap_8", 102, 36, 114, 50, HUB_Z + 8.6, 3.0, mats)
    add_platform(col, "S1_Gap_10", 124, 36, 136, 50, HUB_Z + 8.6, 3.0, mats)
    add_platform(col, "S1_Gap_12", 148, 36, 164, 50, HUB_Z + 8.6, 3.0, mats)
    add_stairs_y(col, "S1_Start_Stairs", 34, 42, 56, BASIN_Z, HUB_Z, 6, mats)


def build_stage_02_crouch(col, mats):
    """Southeast (x: 172..228, y: 24..72): 5-cube crouch-jump ledges + low duck beams."""
    add_platform(col, "S2_Start", 174, 30, 190, 56, HUB_Z, 8.0, mats)
    add_stairs_x(col, "S2_Start_Stairs", 164, 38, 48, BASIN_Z, HUB_Z, 5, mats)
    # Three 5-cube crouch-jump ledges (unreachable standing!)
    add_platform(col, "S2_CJ_1", 194, 34, 210, 52, HUB_Z + 5.0, 13.0, mats)
    add_platform(col, "S2_CJ_2", 214, 34, 230, 52, HUB_Z + 10.0, 18.0, mats)
    add_platform(col, "S2_CJ_3", 214, 58, 230, 76, HUB_Z + 15.0, 23.0, mats)
    # Low crouch-duck beam (4.2 cubes above deck — CROUCH_HEIGHT clearance)
    add_platform(col, "S2_Duck_Deck", 184, 58, 210, 76, HUB_Z + 15.0, 3.0, mats)
    span_c(col, "S2_Duck_Beam_1", 198, 58, HUB_Z + 19.2, 202, 76, HUB_Z + 26.0, mats["orange"])
    span_c(col, "S2_Duck_Beam_2", 188, 58, HUB_Z + 19.2, 192, 76, HUB_Z + 26.0, mats["orange"])


def build_stage_03_longjump_strafe(col, mats):
    """East lane (x: 176..230, y: 92..164): 14/17/20 cube longjumps + air-strafe pillars."""
    add_platform(col, "S3_Runway", 174, 92, 192, 114, HUB_Z + 4.0, 12.0, mats)
    add_stairs_x(col, "S3_Stairs", 160, 98, 108, BASIN_Z, HUB_Z + 4.0, 7, mats)
    # 14-cube longjump gap
    add_platform(col, "S3_LJ_14", 206, 94, 224, 112, HUB_Z + 4.0, 3.0, mats)
    # 17-cube gap returning north-west
    add_platform(col, "S3_LJ_17", 206, 129, 224, 146, HUB_Z + 4.0, 3.0, mats)
    # Corner air-strafe wrap-around pillar between two ledges
    span_c(col, "S3_Strafe_Pillar", 195, 135, BASIN_Z, 202, 152, HUB_Z + 22.0, mats["trim"])
    add_platform(col, "S3_Strafe_Land", 174, 132, 190, 150, HUB_Z + 4.0, 3.0, mats)


def build_stage_04_bhop(col, mats):
    """North runway (x: 68..210, y: 184..220): rhythmic chain-boost pads + 22-cube trophy gap."""
    add_platform(col, "S4_Start", 198, 186, 222, 214, HUB_Z + 6.0, 14.0, mats)
    add_stairs_y(col, "S4_Stairs", 206, 216, 174, BASIN_Z, HUB_Z + 6.0, 6, mats)
    # Five rhythmic bhop pads spaced for the 250ms chain window
    pad_xs = [180, 160, 140, 120, 100]
    for i, px in enumerate(pad_xs):
        add_platform(col, f"S4_Pad_{i}", px, 194, px + 8, 206, HUB_Z + 6.0, 3.0, mats)
    # 22-cube trophy landing deck (requires chain boost speed)
    add_platform(col, "S4_Finish", 52, 188, 78, 212, HUB_Z + 6.0, 14.0, mats)
    span_c(col, "S4_Finish_Beacon_NonCol", 62, 197, HUB_Z + 6.0, 68, 203, HUB_Z + 12.0, mats["cyan"])


def build_stage_05_ladders(col, mats):
    """West tower (x: 24..64, y: 112..172): twin climbable ladders + drop-catch ledges."""
    add_platform(col, "S5_Tower", 26, 118, 44, 140, 24.0, 28.0, mats)
    add_platform(col, "S5_MidDeck", 48, 148, 66, 166, 16.0, 20.0, mats)
    add_platform(col, "S5_Drop1", 48, 120, 60, 134, 12.0, 16.0, mats)
    add_platform(col, "S5_Drop2", 68, 120, 80, 134, 8.0, 12.0, mats)
    # Ladder frames match entities in hd_jump.json (x=44, y=129) and (x=47, y=156)
    add_ladder_prop(col, "S5_Ladder_A", 44.5, 129.0, BASIN_Z, 24.0, "+x", mats)
    add_ladder_prop(col, "S5_Ladder_B", 47.5, 156.0, BASIN_Z, 16.0, "-x", mats)


def build_stage_06_shootjump(col, mats):
    """Southwest arena (x: 28..88, y: 66..102): 8 & 11-cube recoil launch balconies."""
    add_platform(col, "S6_Pad", 32, 72, 52, 92, HUB_Z, 8.0, mats)
    add_stairs_y(col, "S6_Stairs", 38, 48, 60, BASIN_Z, HUB_Z, 6, mats)
    # 8-cube recoil launch balcony (unreachable normally; shoot floor w/ shotgun/sniper)
    add_platform(col, "S6_Recoil_8", 56, 72, 74, 92, HUB_Z + 8.0, 16.0, mats)
    # 11-cube high recoil launch balcony
    add_platform(col, "S6_Recoil_11", 78, 72, 94, 92, HUB_Z + 19.0, 27.0, mats)
    span_c(col, "S6_Badge_NonCol", 84, 80, HUB_Z + 19.0, 88, 84, HUB_Z + 22.0, mats["glow"])


def build_stage_07_spire(col, mats):
    """Central Spire rising above Hub Deck (z = 4 -> 36 cubes) with combined jumps."""
    span_c(col, "Spire_Core", 122, 122, HUB_Z, 134, 134, 34.0, mats["trim"])
    add_platform(col, "Spire_L1", 108, 122, 120, 134, 9.0, 2.0, mats)  # 5-cube crouch-jump
    add_platform(col, "Spire_L2", 122, 136, 134, 148, 14.0, 2.0, mats)  # corner strafe + CJ
    add_platform(col, "Spire_L3", 136, 122, 148, 134, 19.0, 2.0, mats)  # corner strafe + CJ
    add_platform(col, "Spire_L4", 122, 108, 134, 120, 24.0, 2.0, mats)  # corner strafe + CJ
    # Ladder on West face from L1 to L4 shortcut
    add_ladder_prop(col, "Spire_Ladder", 121.0, 128.0, 9.0, 24.0, "+x", mats)
    # Final jump / recoil launch up to Summit deck (z = 36)
    add_platform(col, "Spire_Summit", 118, 118, 138, 138, 36.0, 2.0, mats)
    span_c(col, "Spire_Beacon_NonCol", 126, 126, 36.0, 130, 130, 44.0, mats["beacon"])


def build_lights(col, mats):
    """Overhead suspended courtyard lamps for warm accent pools."""
    positions = [
        (128, 128, 46),
        (60, 44, 24),
        (196, 46, 26),
        (206, 120, 24),
        (140, 200, 24),
        (44, 140, 32),
        (60, 82, 28),
    ]
    for i, (x, y, z) in enumerate(positions):
        span_c(col, f"Lamp_{i}_NonCol", x - 1.5, y - 1.5, z, x + 1.5, y + 1.5, z + 0.6, mats["glow"])


def build():
    clear_scene()
    mats = materials()
    build_shell_and_hub(collection("Shell"), mats)
    build_stage_01_fundamentals(collection("Stage_01"), mats)
    build_stage_02_crouch(collection("Stage_02"), mats)
    build_stage_03_longjump_strafe(collection("Stage_03"), mats)
    build_stage_04_bhop(collection("Stage_04"), mats)
    build_stage_05_ladders(collection("Stage_05"), mats)
    build_stage_06_shootjump(collection("Stage_06"), mats)
    build_stage_07_spire(collection("Stage_07"), mats)
    build_lights(collection("Lights"), mats)
    maplib.lights_from_emitters(
        "Mat_Jump_Stage_Glow",
        color=(255, 224, 180),
        radius=40.0,
        intensity=1.6,
        spacing=8.0,
        drop=0.6,
    )
    maplib.set_atmosphere(
        "desert_noon",
        skyZenith=0x2864C8,
        skyHorizon=0xC8DFF2,
        hemiSky=0xCFE4FF,
        hemiGround=0x6A6E74,
        hemiIntensity=1.2,
        sunColor=0xFFF5E6,
        sunIntensity=2.8,
        sunDir=[0.46, 0.78, 0.42],
        fillColor=0xA4C2FF,
        fillIntensity=0.35,
        fillDir=[-0.5, 0.35, -0.6],
        fogColor=0xC8DFF2,
        fogDensity=0.0011,
        exposure=1.02,
        sunDisc=True,
    )


if __name__ == "__main__":
    build()
    maplib.export_map_glb("hd_jump")
