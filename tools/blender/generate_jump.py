#!/usr/bin/env python3
"""
hd_jump: the Jump Course — a sunlit sky-courtyard movement & jump training map.

Authored in metres at 1 cube = 1/3 m (`C = 1/3`), matching `generate_aim.py`,
inside a 256x256 cube grid (`x: 16..240`, `y: 16..240` open arena).

Every jump platform is a **solid pillar down to `BASIN_Z` (`-4`)** so the
server's baked heightfield collision matches the rendered top surface on every
block (zero floating slabs turning into overhead ceilings).

Crouch-only duck beams and the crouch-jump vent use `_CrouchCeiling` so
`tools/blender/bake_collision.py` preserves exact `5c` headroom (blocking
`STANDING_HEIGHT = 5.2`, passing `CROUCH_HEIGHT = 4.075`).

A shallow water catch basin (`floor = -4 cubes`, `waterlevel = 2.0 cubes`) spans
the outer courtyard so missed jumps splash down harmlessly with zero fall damage,
with wide steel recovery stairs climbing from the water edge up to each start deck.

Eight physics-calibrated, color-coded skill-gated training stages ring the Hub (`z = 4`):
  01. Fundamentals (lime): +1c auto step-up, +2/+3/+4c verticals (+5c orange cap marker), 6/8/10/12c gaps.
  02. Crouch-Jump & Real Duck (orange): exact +5c ledges, real 5c duck beams, crouch-jump vent.
  03. Knife Boost & Air-Strafe (cyan): 12c warmup, 15c knife-boost LJ, 45° pillar, 90° wall wrap, 180° U-wrap.
  04. Bhop-Only Runway (cyan): 42c cadence-striped runway -> 14c warmup -> 3x 15c/+1c -> 16c trophy deck.
  05. Ladders & Safe-Fall (lime): top release, mid-ladder jump launch, mid-air ladder catch, drop-catch vs water plunge.
  06. Shoot-Jump / Recoil Lab (magenta): +7c Scout, +9c Sniper, +10c Shotgun uncrouched + 22c diagonal gap.
  07. The Spire (mixed -> gold crown): +4/+4 (lime), +5/+5 (orange), +8c crown (gold shoot-jump).
  08. Master Combo Vault (gold): 26c flat gap from S4_Bhop_Trophy (bhop + shotgun shoot-jump!).

Run headless on Blender 5.2+:

    blender --background --factory-startup --python tools/blender/generate_jump.py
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
        "(e.g. `blender --background --factory-startup --python ...`)"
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


def add_platform(col, name, x0, y0, x1, y1, z_top, _thickness, mats, accent=True, rim="orange"):
    """Solid jump block anchored to `BASIN_Z` with a color-coded skill edge strip."""
    span_c(col, name, x0, y0, BASIN_Z, x1, y1, z_top, mats["concrete"])
    if accent:
        t = 0.35
        inset = 0.06
        rz0 = z_top + 0.02
        rz1 = z_top + 0.06
        rim_mat = mats[rim]
        span_c(
            col,
            f"{name}_RS_NonCol",
            x0 + inset,
            y0 + inset,
            rz0,
            x1 - inset,
            y0 + inset + t,
            rz1,
            rim_mat,
        )
        span_c(
            col,
            f"{name}_RN_NonCol",
            x0 + inset,
            y1 - inset - t,
            rz0,
            x1 - inset,
            y1 - inset,
            rz1,
            rim_mat,
        )
        span_c(
            col,
            f"{name}_RW_NonCol",
            x0 + inset,
            y0 + inset + t,
            rz0,
            x0 + inset + t,
            y1 - inset - t,
            rz1,
            rim_mat,
        )
        span_c(
            col,
            f"{name}_RE_NonCol",
            x1 - inset - t,
            y0 + inset + t,
            rz0,
            x1 - inset,
            y1 - inset - t,
            rz1,
            rim_mat,
        )


def add_takeoff_strip(col, name, x0, y0, x1, y1, z_top, mat):
    """High-contrast takeoff lip stripe slightly raised above the block surface."""
    span_c(col, f"{name}_NonCol", x0, y0, z_top + 0.025, x1, y1, z_top + 0.075, mat)


def add_bullseye(col, name, cx, cy, z_top, radius, mat):
    """Flat landing target pad centered on a goal or tricky platform."""
    span_c(
        col,
        f"{name}_NonCol",
        cx - radius,
        cy - radius,
        z_top + 0.025,
        cx + radius,
        cy + radius,
        z_top + 0.07,
        mat,
    )


def add_height_ticks(col, name, x_face, y_center, z_base, z_top, side, mat):
    """Vertical cube-height ruler bars on the front face of a jump block."""
    dx = -0.09 if side == "-x" else 0.09
    xa, xb = (x_face + dx, x_face - 0.01) if side == "-x" else (x_face + 0.01, x_face + dx)
    cubes = int(round(z_top - z_base))
    for i in range(1, cubes + 1):
        zt = z_base + i
        thick = 0.16 if i % 5 == 0 else 0.09
        span_c(
            col,
            f"{name}_T{i}_NonCol",
            xa,
            y_center - 1.2,
            zt - thick,
            xb,
            y_center + 1.2,
            zt,
            mat,
        )


def add_guide_strip(col, name, x0, y0, x1, y1, z_top, mat):
    """Thin color-coded floor guide strip leading from the Hub to a stage."""
    span_c(col, f"{name}_NonCol", x0, y0, z_top + 0.045, x1, y1, z_top + 0.085, mat)


def add_stairs_x(col, name, x_start, y0, y1, z0, z1, steps, mats):
    """Stairs climbing from `z0` at `x_start` toward `+X` (or `-X` when steps < 0)."""
    dx = 2.0 if steps > 0 else -2.0
    n = abs(steps)
    dz = (z1 - z0) / n
    for i in range(n):
        xa = x_start + i * dx
        xb = xa + dx
        zt = z0 + (i + 1) * dz
        span_c(
            col, f"{name}_{i}", min(xa, xb), y0, z0 - 2.0, max(xa, xb), y1, zt, mats["steel"]
        )


def add_stairs_y(col, name, x0, x1, y_start, z0, z1, steps, mats):
    """Stairs climbing from `z0` at `y_start` toward `+Y` (or `-Y` when steps < 0)."""
    dy = 2.0 if steps > 0 else -2.0
    n = abs(steps)
    dz = (z1 - z0) / n
    for i in range(n):
        ya = y_start + i * dy
        yb = ya + dy
        zt = z0 + (i + 1) * dz
        span_c(
            col, f"{name}_{i}", x0, min(ya, yb), z0 - 2.0, x1, max(ya, yb), zt, mats["steel"]
        )


def add_ladder_prop(col, name, x, y, z0, z1, facing_axis, mats):
    """Visual steel ladder frame (`_NonCol` — server `ladder` entity owns climb)."""
    rail_off = 1.15
    if facing_axis in ("+x", "-x"):
        for s in (-rail_off, rail_off):
            span_c(
                col,
                f"{name}_Rail_{s:+.0f}_NonCol",
                x - 0.2,
                y + s - 0.15,
                z0,
                x + 0.2,
                y + s + 0.15,
                z1 + 0.8,
                mats["trim"],
            )
        rz = z0 + 1.2
        idx = 0
        while rz < z1:
            span_c(
                col,
                f"{name}_Rung_{idx}_NonCol",
                x - 0.12,
                y - rail_off,
                rz - 0.1,
                x + 0.12,
                y + rail_off,
                rz + 0.1,
                mats["orange"],
            )
            rz += 2.2
            idx += 1
    else:
        for s in (-rail_off, rail_off):
            span_c(
                col,
                f"{name}_Rail_{s:+.0f}_NonCol",
                x + s - 0.15,
                y - 0.2,
                z0,
                x + s + 0.15,
                y + 0.2,
                z1 + 0.8,
                mats["trim"],
            )
        rz = z0 + 1.2
        idx = 0
        while rz < z1:
            span_c(
                col,
                f"{name}_Rung_{idx}_NonCol",
                x - rail_off,
                y - 0.12,
                rz - 0.1,
                x + rail_off,
                y + 0.12,
                rz + 0.1,
                mats["orange"],
            )
            rz += 2.2
            idx += 1


def add_portal_arch(col, name, x0, y0, x1, y1, z_base, height, mats, color_key="orange", pips=0):
    """Open steel gateway frame marking each stage entrance with stage number pips."""
    thick = 1.2
    span_c(
        col, f"{name}_L_NonCol", x0, y0, z_base, x0 + thick, y0 + thick, z_base + height, mats["trim"]
    )
    span_c(
        col,
        f"{name}_R_NonCol",
        x1 - thick,
        y1 - thick,
        z_base,
        x1,
        y1,
        z_base + height,
        mats["trim"],
    )
    span_c(
        col,
        f"{name}_Top_NonCol",
        x0,
        y0,
        z_base + height,
        x1,
        y1,
        z_base + height + 1.2,
        mats[color_key],
    )
    if pips > 0:
        # Glowing pip bars along the lintel encoding the stage number (1..8).
        dx = abs(x1 - x0)
        dy = abs(y1 - y0)
        for i in range(pips):
            off = (i - (pips - 1) * 0.5) * 1.4
            if dx >= dy:
                cx = (x0 + x1) * 0.5 + off
                cy = (y0 + y1) * 0.5
                span_c(
                    col,
                    f"{name}_P{i}_NonCol",
                    cx - 0.35,
                    cy - 0.72,
                    z_base + height + 1.25,
                    cx + 0.35,
                    cy + 0.72,
                    z_base + height + 2.1,
                    mats[color_key],
                )
            else:
                cx = (x0 + x1) * 0.5
                cy = (y0 + y1) * 0.5 + off
                span_c(
                    col,
                    f"{name}_P{i}_NonCol",
                    cx - 0.72,
                    cy - 0.35,
                    z_base + height + 1.25,
                    cx + 0.72,
                    cy + 0.35,
                    z_base + height + 2.1,
                    mats[color_key],
                )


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
        "magenta": m("Mat_Jump_Magenta_Edge", (0.92, 0.16, 0.62), roughness=0.38),
        "gold": m("Mat_Jump_Gold_Edge", (0.98, 0.78, 0.16), metallic=0.55, roughness=0.30),
        "white": m("Mat_Jump_Stripe_White", (0.93, 0.95, 0.97), roughness=0.50),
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
    span_c(col, "Basin_Floor", X0 - t, Y0 - t, BASIN_Z - 2.0, X1 + t, Y1 + t, BASIN_Z, mats["floor"])
    span_c(col, "Wall_West", X0 - t, Y0 - t, BASIN_Z, X0, Y1 + t, WALL_TOP, mats["wall"])
    span_c(col, "Wall_East", X1, Y0 - t, BASIN_Z, X1 + t, Y1 + t, WALL_TOP, mats["wall"])
    span_c(col, "Wall_South", X0, Y0 - t, BASIN_Z, X1, Y0, WALL_TOP, mats["wall"])
    span_c(col, "Wall_North", X0, Y1, BASIN_Z, X1, Y1 + t, WALL_TOP, mats["wall"])

    for z in (12, 24, 36):
        span_c(col, f"Band_W_{z}_NonCol", X0, Y0, z, X0 + 0.35, Y1, z + 0.8, mats["trim"])
        span_c(col, f"Band_E_{z}_NonCol", X1 - 0.35, Y0, z, X1, Y1, z + 0.8, mats["trim"])
        span_c(col, f"Band_S_{z}_NonCol", X0, Y0, z, X1, Y0 + 0.35, z + 0.8, mats["trim"])
        span_c(col, f"Band_N_{z}_NonCol", X0, Y1 - 0.35, z, X1, Y1, z + 0.8, mats["trim"])

    # Central Hub Deck (104..152, 104..152, top z = 4)
    span_c(col, "Hub_Deck", 104, 104, BASIN_Z, 152, 152, HUB_Z, mats["floor"])
    span_c(col, "Hub_Inlay_NonCol", 116, 116, HUB_Z, 140, 140, HUB_Z + 0.04, mats["wood"])
    # Recovery stairs climbing FROM water (-4) UP TO Hub Deck edges (z = 4)
    add_stairs_y(col, "Hub_Stairs_S", 122, 134, 92, BASIN_Z, HUB_Z, 6, mats)   # 92 -> 104
    add_stairs_y(col, "Hub_Stairs_N", 122, 134, 164, BASIN_Z, HUB_Z, -6, mats)  # 164 -> 152
    add_stairs_x(col, "Hub_Stairs_W", 92, 122, 134, BASIN_Z, HUB_Z, 6, mats)   # 92 -> 104
    add_stairs_x(col, "Hub_Stairs_E", 164, 122, 134, BASIN_Z, HUB_Z, -6, mats)  # 164 -> 152

    # Hub color-coded directional floor guide strips pointing to every stage
    add_guide_strip(col, "Guide_S1_Lime", 104.5, 104.5, 115.5, 106.0, HUB_Z, mats["lime"])
    add_guide_strip(col, "Guide_S2_Orange", 140.5, 104.5, 151.5, 106.0, HUB_Z, mats["orange"])
    add_guide_strip(col, "Guide_S3_Cyan", 148.5, 109.5, 151.5, 113.5, HUB_Z, mats["cyan"])
    add_guide_strip(col, "Guide_S4_Cyan", 126.5, 148.0, 129.5, 151.5, HUB_Z, mats["cyan"])
    add_guide_strip(col, "Guide_S5_Lime", 104.5, 126.5, 108.0, 129.5, HUB_Z, mats["lime"])
    add_guide_strip(col, "Guide_S6_Magenta", 104.5, 108.5, 108.0, 111.5, HUB_Z, mats["magenta"])

    # Color Legend Plinth on south side of Hub showing all 5 skill color tiers
    legend_colors = ("lime", "orange", "cyan", "magenta", "gold")
    for idx, ck in enumerate(legend_colors):
        lx = 119.0 + idx * 3.8
        span_c(
            col,
            f"Legend_{ck}_NonCol",
            lx,
            104.8,
            HUB_Z + 0.05,
            lx + 2.8,
            106.4,
            HUB_Z + 0.14,
            mats[ck],
        )


def build_stage_01_fundamentals(col, mats):
    """South lane (lime): +1c auto step-up, +2/+3/+4c standing jumps, +5c cap marker, 6/8/10/12c gaps."""
    add_platform(col, "S1_Start", 24, 28, 42, 54, HUB_Z, 0, mats, rim="lime")
    add_portal_arch(col, "S1_Portal", 40, 28, 41.2, 54, HUB_Z, 9.0, mats, "lime", pips=1)
    # Climb FROM y=66 (water) UP TO y=54 (S1_Start)
    add_stairs_y(col, "S1_Start_Stairs", 30, 38, 66, BASIN_Z, HUB_Z, -6, mats)
    # +1c auto step-up (<= STEP_HEIGHT 1.6 -> walk straight onto it without jumping!)
    add_platform(col, "S1_StepUp", 42, 34, 48, 48, 5, 0, mats, rim="lime")
    add_takeoff_strip(col, "S1_StepUp_Edge", 47.4, 34.4, 47.9, 47.6, 5, mats["white"])
    # Exact integer standing vertical jumps: +2c, +3c, +4c
    add_platform(col, "S1_Step1", 52, 34, 62, 48, 7, 0, mats, rim="lime")     # +2c from z=5
    add_height_ticks(col, "S1_H1", 52, 41, 5, 7, "-x", mats["white"])
    add_platform(col, "S1_Step2", 66, 34, 76, 48, 10, 0, mats, rim="lime")    # +3c from z=7
    add_height_ticks(col, "S1_H2", 66, 41, 7, 10, "-x", mats["white"])
    add_platform(col, "S1_Step3", 80, 34, 92, 48, 14, 0, mats, rim="lime")    # +4c from z=10
    add_height_ticks(col, "S1_H3", 80, 41, 10, 14, "-x", mats["white"])
    # Orange +5c standing-cap marker block beside S1_Step3 (shows standing jump limit!)
    add_platform(col, "S1_Cap5", 80, 20, 92, 30, 19, 0, mats, rim="orange")   # +5c from z=14
    add_height_ticks(col, "S1_HCap", 80, 25, 14, 19, "-x", mats["orange"])
    # Horizontal gap ruler: 6c, 8c, 10c, 12c flat gaps at z=14
    add_takeoff_strip(col, "S1_G6_TO", 91.3, 34.4, 91.9, 47.6, 14, mats["white"])
    add_platform(col, "S1_Gap_6", 98, 34, 108, 48, 14, 0, mats, rim="lime")     # gap = 6
    add_takeoff_strip(col, "S1_G8_TO", 107.3, 34.4, 107.9, 47.6, 14, mats["white"])
    add_platform(col, "S1_Gap_8", 116, 34, 126, 48, 14, 0, mats, rim="lime")    # gap = 8
    add_takeoff_strip(col, "S1_G10_TO", 125.3, 34.4, 125.9, 47.6, 14, mats["white"])
    add_platform(col, "S1_Gap_10", 136, 34, 146, 48, 14, 0, mats, rim="lime")   # gap = 10
    add_takeoff_strip(col, "S1_G12_TO", 145.3, 34.4, 145.9, 47.6, 14, mats["white"])
    add_platform(col, "S1_Gap_12", 158, 34, 170, 48, 14, 0, mats, rim="lime")   # gap = 12
    add_bullseye(col, "S1_Goal_Pad", 164, 41, 14, 2.2, mats["lime"])


def build_stage_02_crouch(col, mats):
    """Southeast (orange): exact +5c crouch-jump ledges, REAL 5c duck beams & crouch-jump vent."""
    add_platform(col, "S2_Start", 174, 20, 190, 44, HUB_Z, 0, mats, rim="orange")
    add_portal_arch(col, "S2_Portal", 188, 20, 189.2, 44, HUB_Z, 9.0, mats, "orange", pips=2)
    # Climb FROM x=162 (water) UP TO x=174 (S2_Start)
    add_stairs_x(col, "S2_Start_Stairs", 162, 22, 30, BASIN_Z, HUB_Z, 6, mats)
    # Exact +5c integer steps (standing jump caps at +4c; crouch-jump reaches +5c)
    add_platform(col, "S2_CJ_1", 190, 24, 208, 44, 9, 0, mats, rim="orange")   # +5c
    add_height_ticks(col, "S2_H1", 190, 34, 4, 9, "-x", mats["orange"])
    add_platform(col, "S2_CJ_2", 208, 24, 226, 44, 14, 0, mats, rim="orange")  # +5c
    add_height_ticks(col, "S2_H2", 208, 34, 9, 14, "-x", mats["orange"])
    add_platform(col, "S2_CJ_3", 208, 44, 226, 66, 19, 0, mats, rim="orange")  # +5c
    add_platform(col, "S2_Duck_Deck", 180, 46, 208, 66, 19, 0, mats, rim="orange")
    # REAL colliding duck beams (exact 5c headroom above z=19 -> blocks standing 5.2, passes crouch 4.075!)
    span_c(col, "S2_Duck_Beam_1_CrouchCeiling", 198, 46, 24.0, 202, 66, 28.0, mats["orange"])
    span_c(col, "S2_Duck_Beam_2_CrouchCeiling", 188, 46, 24.0, 192, 66, 28.0, mats["orange"])
    # Crouch-jump into elevated 5c vent opening at the end of S2_Duck_Deck (z=19 -> z=23, ceil=28!)
    add_platform(col, "S2_Vent_Floor", 174, 46, 180, 66, 23, 0, mats, rim="orange")
    span_c(col, "S2_Vent_Roof_CrouchCeiling", 174, 46, 28.0, 180, 66, 31.0, mats["trim"])
    add_bullseye(col, "S2_Goal_Pad", 177, 56, 23, 1.8, mats["orange"])


def build_stage_03_longjump_strafe(col, mats):
    """East lane (cyan): 12c warmup, 15c knife-boost LJ, 45° pillar, 90° wall wrap & 180° U-wrap."""
    add_platform(col, "S3_Runway", 174, 82, 192, 100, 6, 0, mats, rim="cyan")
    add_portal_arch(col, "S3_Portal", 190, 82, 191.2, 100, 6, 9.0, mats, "cyan", pips=3)
    # Climb FROM x=162 (water) UP TO x=174 (S3_Runway)
    add_stairs_x(col, "S3_Stairs", 162, 86, 96, BASIN_Z, 6, 6, mats)
    # Warmup 12c gap (standard rifle clears easily)
    add_takeoff_strip(col, "S3_TO_12", 191.3, 82.4, 191.9, 99.6, 6, mats["white"])
    add_platform(col, "S3_LJ_12", 204, 82, 222, 102, 6, 0, mats, rim="cyan")   # gap = 12
    # Knife-boost exclusive 15c gap! (rifle crouch max=14.20 fails; knife crouch max=15.40 passes!)
    add_takeoff_strip(col, "S3_TO_15", 204.4, 101.3, 221.6, 101.9, 6, mats["white"])
    add_platform(col, "S3_LJ_15", 204, 117, 222, 134, 6, 0, mats, rim="cyan")  # gap = 15
    # Bay 3B: Strict 90-deg corner air-strafe wrap-around (4c solid wall blocks any straight jump)
    span_c(col, "S3_Strafe_Wall", 200, 117, BASIN_Z, 204, 134, 26, mats["trim"])
    add_platform(col, "S3_Strafe_Land", 182, 117, 200, 134, 5, 0, mats, rim="cyan")
    add_bullseye(col, "S3_90_Pad", 191, 125.5, 5, 2.0, mats["cyan"])
    # Bay 3C: 180-deg around-the-wall U-wrap (2c divider fin flush with launch/land; jump out & curve back!)
    add_platform(col, "S3_UWrap_Launch", 182, 144, 195, 162, 6, 0, mats, rim="cyan")
    span_c(col, "S3_UWrap_Wall", 195, 144, BASIN_Z, 197, 162, 24, mats["trim"])
    add_platform(col, "S3_UWrap_Land", 197, 144, 212, 162, 4, 0, mats, rim="cyan")
    add_bullseye(col, "S3_UWrap_Pad", 204.5, 153, 4, 2.2, mats["cyan"])
    # Visual guide strip on the S3_UWrap_Launch north edge showing takeoff into Bay 3C
    add_takeoff_strip(col, "S3_UWrap_TO", 194.2, 161.3, 194.9, 161.9, 6, mats["white"])


def build_stage_04_bhop(col, mats):
    """North runway (cyan bhop-only) + Stage 08 Master Combo Vault (gold)."""
    # 42c flat acceleration runway to build 22.5 c/s CHAIN speed
    add_platform(col, "S4_Runway", 186, 192, 228, 214, 6, 0, mats, rim="cyan")
    add_portal_arch(col, "S4_Portal", 188, 192, 189.2, 214, 6, 9.0, mats, "cyan", pips=4)
    # Climb FROM y=180 (water) UP TO y=192 (S4_Runway)
    add_stairs_y(col, "S4_Stairs", 204, 216, 180, BASIN_Z, 6, 6, mats)
    # Bhop cadence stripes painted along the 42c runway
    for idx, rx in enumerate((218, 206, 194)):
        span_c(col, f"S4_Cad_{idx}_NonCol", rx - 0.5, 193.5, 6.03, rx + 0.5, 212.5, 6.07, mats["white"])
    add_takeoff_strip(col, "S4_TO_Edge", 186.2, 192.4, 186.8, 213.6, 6, mats["white"])
    # Three consecutive bhop-only 15c gaps rising +1c each (knife CJ max = 14c!)
    add_platform(col, "S4_Bhop_1", 163, 194, 171, 212, 7, 0, mats, rim="cyan")  # gap=15, dz=+1
    add_platform(col, "S4_Bhop_2", 140, 194, 148, 212, 8, 0, mats, rim="cyan")  # gap=15, dz=+1
    add_platform(col, "S4_Bhop_3", 117, 194, 125, 212, 9, 0, mats, rim="cyan")  # gap=15, dz=+1
    # Bhop-only trophy deck: 16c flat gap (knife CJ max = 15.4c; bhop clears 16c!)
    add_platform(col, "S4_Bhop_Trophy", 84, 190, 101, 216, 9, 0, mats, rim="cyan")
    add_bullseye(col, "S4_Trophy_Pad", 92.5, 203, 9, 2.5, mats["cyan"])
    span_c(col, "S4_Finish_Beacon_NonCol", 90, 200, 9.07, 95, 206, 15, mats["cyan"])
    add_takeoff_strip(col, "S8_TO_Edge", 84.2, 190.4, 84.8, 215.6, 9, mats["gold"])
    # Stage 08 Master Combo Vault: 26c flat gap (bhop=16c max, SG-only=25c max; bhop+SG=27c!)
    add_platform(col, "S8_Combo_Vault", 34, 190, 58, 216, 9, 0, mats, rim="gold")
    add_portal_arch(col, "S8_Portal", 56.5, 190, 57.7, 216, 9, 10.0, mats, "gold", pips=8)
    span_c(col, "S8_Vault_Plinth_NonCol", 41, 198, 9.02, 51, 208, 9.4, mats["gold"])
    span_c(col, "S8_Vault_Beacon_NonCol", 43, 200, 9.4, 49, 206, 18, mats["beacon"])


def build_stage_05_ladders(col, mats):
    """West tower (lime): ladder top release, mid-ladder jump-launch, mid-air catch & safe-fall vs water."""
    add_platform(col, "S5_Tower", 26, 114, 44, 134, 22, 0, mats, rim="lime")
    add_bullseye(col, "S5_Summit_Pad", 35, 124, 22, 2.5, mats["lime"])
    add_platform(col, "S5_MidDeck", 48, 138, 66, 156, 14, 0, mats, rim="lime")
    # Mid-ladder jump-launch platform (offset from Ladder A face, reachable via mid-ladder jump!)
    add_platform(col, "S5_Launch", 49, 117, 59, 129, 15, 0, mats, rim="lime")
    add_platform(col, "S5_Drop1", 63, 117, 73, 129, 12, 0, mats, rim="lime")
    add_platform(col, "S5_Drop2", 77, 117, 87, 129, 6, 0, mats, rim="lime")
    # Climbable ladder props (exact server entities in hd_jump.json)
    add_ladder_prop(col, "S5_Ladder_A", 44.5, 124.0, BASIN_Z, 22, "+x", mats)
    add_ladder_prop(col, "S5_Ladder_B", 47.5, 147.0, BASIN_Z, 14, "-x", mats)
    # Deep water safe-fall target marker on the basin floor north of S5_Tower
    span_c(col, "S5_Plunge_Ring_NonCol", 30, 146, BASIN_Z + 0.05, 40, 156, BASIN_Z + 0.15, mats["cyan"])
    # Entry portal marker above water facing Ladder A
    add_portal_arch(col, "S5_Portal", 48, 138, 49.2, 156, 14, 7.0, mats, "lime", pips=5)


def build_stage_06_shootjump(col, mats):
    """Southwest arena (magenta): vertical recoil tiers (+7 Scout / +9 Sniper / +10 Shotgun) + 22c horiz gap."""
    add_platform(col, "S6_Pad", 26, 72, 44, 92, HUB_Z, 0, mats, rim="magenta")
    add_portal_arch(col, "S6_Portal", 42, 72, 43.2, 92, HUB_Z, 9.0, mats, "magenta", pips=6)
    # Climb FROM y=104 (water) UP TO y=92 (S6_Pad North edge)
    add_stairs_y(col, "S6_Stairs", 28, 38, 104, BASIN_Z, HUB_Z, -6, mats)
    # Vertical shoot-jump exclusive tiers (crouch-jump caps at +5c!)
    # +7c: Scout (8.02), Sniper (10.05), Shotgun (11.28)
    add_platform(col, "S6_Vert_7", 48, 72, 64, 92, 11, 0, mats, rim="magenta")
    add_height_ticks(col, "S6_H7", 48, 82, 4, 11, "-x", mats["magenta"])
    # +9c: Sniper (10.05) & Shotgun (11.28); Scout (8.02) fails!
    add_platform(col, "S6_Vert_16", 68, 72, 84, 92, 20, 0, mats, rim="magenta")
    add_height_ticks(col, "S6_H9", 68, 82, 11, 20, "-x", mats["magenta"])
    # +10c: Shotgun uncrouched (11.28); crouched shotgun (9.54) fails!
    add_platform(col, "S6_Vert_26", 86, 72, 100, 92, 30, 0, mats, rim="magenta")
    add_height_ticks(col, "S6_H10", 86, 82, 20, 30, "-x", mats["magenta"])
    span_c(col, "S6_Vert_Beacon_NonCol", 91, 80, 30.02, 95, 84, 35, mats["glow"])
    # Horizontal diagonal shoot-jump mega-gap: 22c flat (bhop max = 16c; sniper/SG clear 22-24c!)
    add_platform(col, "S6_Horiz_Launch", 108, 68, 122, 86, 16, 0, mats, rim="magenta")
    add_takeoff_strip(col, "S6_Horiz_TO", 121.3, 68.4, 121.9, 85.6, 16, mats["white"])
    add_ladder_prop(col, "S6_Horiz_Ladder", 115.0, 86.5, BASIN_Z, 16, "+y", mats)
    add_platform(col, "S6_Horiz_Land", 144, 68, 160, 86, 16, 0, mats, rim="magenta")
    add_bullseye(col, "S6_Horiz_Pad", 152, 77, 16, 2.2, mats["magenta"])
    span_c(col, "S6_Horiz_Beacon_NonCol", 150, 75, 16.07, 154, 79, 22, mats["glow"])


def build_stage_07_spire(col, mats):
    """Central Spire: lime (+4/+4) -> orange (+5/+5 crouch-jump) -> gold crown (+8 shoot-jump!)."""
    add_platform(col, "Spire_Core", 122, 122, 134, 134, 30, 0, mats, rim="gold")  # +8c crown
    add_platform(col, "Spire_L1", 108, 122, 121, 134, 8, 0, mats, rim="lime")     # +4c stand
    add_height_ticks(col, "Spire_H1", 108, 128, 4, 8, "-x", mats["lime"])
    add_platform(col, "Spire_L2", 122, 135, 134, 148, 12, 0, mats, rim="lime")    # +4c stand
    add_platform(col, "Spire_L3", 135, 122, 148, 134, 17, 0, mats, rim="orange")  # +5c crouch
    add_platform(col, "Spire_L4", 122, 108, 134, 121, 22, 0, mats, rim="orange")  # +5c crouch
    add_bullseye(col, "Spire_Crown_Pad", 128, 128, 30, 2.2, mats["gold"])
    span_c(col, "Spire_Beacon_NonCol", 126, 126, 30.07, 130, 130, 36, mats["beacon"])


def build_lights(col, mats):
    """Overhead suspended courtyard lamps for warm accent pools."""
    positions = [
        (128, 128, 46),
        (60, 44, 24),
        (196, 46, 26),
        (206, 120, 24),
        (140, 200, 24),
        (46, 203, 28),
        (44, 140, 32),
        (60, 82, 34),
        (133, 77, 30),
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
