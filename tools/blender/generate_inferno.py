#!/usr/bin/env python3
"""
High-Fidelity Procedural Generator for Tuscan Village (hd_inferno).
Authentic competitive tournament arena on a 70m x 70m footprint:
- Banana: Curved cobblestone alley with wooden car barricade, sandbags, and wall boost.
- Bomb Site B: Open cobblestone square with central sculpted stone fountain, church ruins stone arch, and wine casks.
- Middle & Alt-Mid: Central cobblestone street, boiler room doorway, and T-ramp.
- Apartments / Boiler: Two-story residential villa with wood floor (z=2.8m), balustrades, and balcony overlooking Site A.
- Bomb Site A: Graveyard stone wall, sunken Pit, bicycle cart cover, balcony platform, and CT porch.
- Campanile Bell Tower: Classic Italian bell tower overlooking church ruins with belfry arches and pyramidal terracotta roof.
- T & CT Spawns: Terracotta courtyards with Tuscan cypress trees, trattoria tables, amphoras, and terracotta tile roofs.

Outputs:
  - backend/modules/hassault/maps/hd_inferno.glb
  - apps/web/public/hd_inferno.glb
"""

import os
import sys
import math

try:
    import bpy
    import bmesh
    from mathutils import Vector, Matrix, Euler
except ImportError:
    print(
        "Error: generate_inferno.py must be run from within Blender (e.g. `blender --background --python ...`)"
    )
    sys.exit(1)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cutlayout  # noqa: E402
import inferno_layout  # noqa: E402
import maplib  # noqa: E402  (a sibling, found via the path above)
import props  # noqa: E402


def clear_scene():
    """Remove all default objects, meshes, materials, and collections."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for col in list(bpy.data.collections):
        bpy.data.collections.remove(col)


def get_or_create_collection(name):
    col = bpy.data.collections.get(name)
    if not col:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def create_pbr_material(
    name,
    base_color,
    metallic=0.0,
    roughness=0.7,
    emission_color=None,
    emission_strength=0.0,
    alpha=1.0,
    bump_strength=0.0,
    bump_scale=24.0,
):
    mat = bpy.data.materials.get(name)
    if mat:
        return mat
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    nodes.clear()

    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    bsdf.location = (0, 0)
    bsdf.inputs["Base Color"].default_value = (*base_color[:3], alpha)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness

    if emission_color and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (*emission_color[:3], 1.0)
        elif "Emission" in bsdf.inputs:
            bsdf.inputs["Emission"].default_value = (*emission_color[:3], 1.0)
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = emission_strength

    if alpha < 1.0:
        if "Transmission Weight" in bsdf.inputs:
            bsdf.inputs["Transmission Weight"].default_value = 1.0 - alpha
        elif "Transmission" in bsdf.inputs:
            bsdf.inputs["Transmission"].default_value = 1.0 - alpha
        mat.blend_method = "BLEND"

    if bump_strength > 0.0:
        tex_coord = nodes.new(type="ShaderNodeTexCoord")
        tex_coord.location = (-600, -200)
        noise = nodes.new(type="ShaderNodeTexNoise")
        noise.location = (-400, -200)
        noise.inputs["Scale"].default_value = bump_scale
        noise.inputs["Detail"].default_value = 4.0
        bump = nodes.new(type="ShaderNodeBump")
        bump.location = (-200, -200)
        bump.inputs["Strength"].default_value = bump_strength
        mat.node_tree.links.new(tex_coord.outputs["Generated"], noise.inputs["Vector"])
        mat.node_tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        mat.node_tree.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    out = nodes.new(type="ShaderNodeOutputMaterial")
    out.location = (300, 0)
    mat.node_tree.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def setup_materials():
    mats = {}
    # Tuscan cobblestone & masonry with realistic surface roughness
    mats["cobblestone_street"] = create_pbr_material(
        "mat_inferno_cobblestone_street",
        (0.50, 0.48, 0.45),
        metallic=0.02,
        roughness=0.82,
        bump_strength=0.22,
        bump_scale=16.0,
    )
    mats["cobblestone_dark"] = create_pbr_material(
        "mat_inferno_cobblestone_dark",
        (0.36, 0.35, 0.33),
        metallic=0.02,
        roughness=0.85,
        bump_strength=0.22,
        bump_scale=16.0,
    )
    mats["tuscan_stucco_warm"] = create_pbr_material(
        "mat_inferno_tuscan_stucco_warm",
        (0.86, 0.76, 0.62),
        metallic=0.01,
        roughness=0.88,
        bump_strength=0.18,
        bump_scale=18.0,
    )
    mats["tuscan_stucco_ochre"] = create_pbr_material(
        "mat_inferno_tuscan_stucco_ochre",
        (0.80, 0.60, 0.42),
        metallic=0.01,
        roughness=0.90,
        bump_strength=0.18,
        bump_scale=18.0,
    )
    mats["limestone_carved"] = create_pbr_material(
        "mat_inferno_limestone_carved",
        (0.72, 0.70, 0.66),
        metallic=0.02,
        roughness=0.75,
        bump_strength=0.14,
        bump_scale=24.0,
    )
    mats["terracotta_roof"] = create_pbr_material(
        "mat_terracotta_roof",
        (0.70, 0.32, 0.18),
        metallic=0.0,
        roughness=0.78,
        bump_strength=0.25,
        bump_scale=14.0,
    )

    # Woods & Metals
    mats["italian_cypress_trunk"] = create_pbr_material(
        "mat_inferno_italian_cypress_trunk",
        (0.28, 0.22, 0.18),
        metallic=0.0,
        roughness=0.92,
        bump_strength=0.30,
        bump_scale=10.0,
    )
    mats["italian_cypress_leaves"] = create_pbr_material(
        "mat_italian_cypress_leaves", (0.12, 0.28, 0.10), metallic=0.0, roughness=0.80
    )
    mats["wood_chestnut_aged"] = create_pbr_material(
        "mat_inferno_wood_chestnut_aged",
        (0.34, 0.24, 0.16),
        metallic=0.0,
        roughness=0.72,
        bump_strength=0.28,
        bump_scale=12.0,
    )
    mats["wood_crate"] = create_pbr_material(
        "mat_inferno_wood_crate",
        (0.54, 0.40, 0.26),
        metallic=0.0,
        roughness=0.65,
        bump_strength=0.25,
        bump_scale=14.0,
    )
    mats["wrought_iron"] = create_pbr_material(
        "mat_wrought_iron",
        (0.16, 0.16, 0.18),
        metallic=0.85,
        roughness=0.42,
        bump_strength=0.10,
        bump_scale=32.0,
    )
    mats["fountain_water"] = create_pbr_material(
        "mat_fountain_water",
        (0.20, 0.45, 0.60),
        metallic=0.10,
        roughness=0.10,
        alpha=0.6,
    )
    mats["bronze_bell"] = create_pbr_material(
        "mat_bronze_bell", (0.65, 0.52, 0.28), metallic=0.85, roughness=0.32
    )

    # Fabrics & accents
    mats["sandbag_burlap"] = create_pbr_material(
        "mat_inferno_sandbag_burlap",
        (0.68, 0.60, 0.46),
        metallic=0.0,
        roughness=0.95,
        bump_strength=0.25,
        bump_scale=30.0,
    )
    mats["lantern_brass"] = create_pbr_material(
        "mat_lantern_brass", (0.78, 0.64, 0.24), metallic=0.88, roughness=0.22
    )
    mats["lantern_glow"] = create_pbr_material(
        "mat_lantern_glow",
        (1.0, 0.75, 0.35),
        metallic=0.0,
        roughness=0.10,
        emission_color=(1.0, 0.75, 0.35),
        emission_strength=5.0,
    )
    mats["awning_stripes"] = create_pbr_material(
        "mat_inferno_canopy_crimson", (0.75, 0.22, 0.20), metallic=0.0, roughness=0.85
    )

    # Breakable windows
    mats["glass_window"] = create_pbr_material(
        "mat_glass_window",
        (0.82, 0.92, 0.98),
        metallic=0.05,
        roughness=0.06,
        alpha=0.35,
    )
    mats["window_dark"] = create_pbr_material(
        "mat_inferno_window_dark", (0.09, 0.11, 0.13), metallic=0.25, roughness=0.18
    )

    return mats


def add_box(collection, name, center, size, material):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)

    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center), verts=bm.verts)
    bm.to_mesh(mesh)
    bm.free()

    if material:
        obj.data.materials.append(material)
    return obj


def add_cylinder(collection, name, center, radius, height, material, segments=16):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)

    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=height,
    )
    bmesh.ops.translate(bm, vec=Vector(center), verts=bm.verts)
    bm.to_mesh(mesh)
    bm.free()

    if material:
        obj.data.materials.append(material)
    return obj


def add_arch(collection, name, center, span, height, depth, material, segments=10):
    """Adds a detailed Tuscan Romanesque arched stone portal with voussoirs and keystone."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)

    bm = bmesh.new()
    pillar_w = 0.8
    pillar_h = height - span * 0.5

    # Left pillar with base plinth
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector((pillar_w, depth, pillar_h)), verts=bm.verts)
    bmesh.ops.translate(
        bm,
        vec=Vector((-span * 0.5 - pillar_w * 0.5, 0.0, pillar_h * 0.5)),
        verts=bm.verts,
    )

    # Right pillar
    r_bm = bmesh.new()
    bmesh.ops.create_cube(r_bm, size=1.0)
    bmesh.ops.scale(r_bm, vec=Vector((pillar_w, depth, pillar_h)), verts=r_bm.verts)
    bmesh.ops.translate(
        r_bm,
        vec=Vector((span * 0.5 + pillar_w * 0.5, 0.0, pillar_h * 0.5)),
        verts=r_bm.verts,
    )
    for v in r_bm.verts:
        bm.verts.new(v.co)
    r_bm.free()

    # Arch voussoirs (curved stone segments)
    radius = span * 0.5
    for i in range(segments):
        a0 = math.pi * i / segments
        a1 = math.pi * (i + 1) / segments
        x0 = math.cos(a0) * radius
        z0 = math.sin(a0) * radius + pillar_h
        x1 = math.cos(a1) * radius
        z1 = math.sin(a1) * radius + pillar_h

        seg_bm = bmesh.new()
        bmesh.ops.create_cube(seg_bm, size=1.0)
        seg_len = math.hypot(x1 - x0, z1 - z0)
        bmesh.ops.scale(
            seg_bm, vec=Vector((seg_len * 1.05, depth * 1.05, 0.6)), verts=seg_bm.verts
        )
        ang = math.atan2(z1 - z0, x1 - x0)
        bmesh.ops.rotate(
            seg_bm, matrix=Euler((0.0, -ang, 0.0)).to_matrix(), verts=seg_bm.verts
        )
        bmesh.ops.translate(
            seg_bm,
            vec=Vector(((x0 + x1) * 0.5, 0.0, (z0 + z1) * 0.5)),
            verts=seg_bm.verts,
        )
        for v in seg_bm.verts:
            bm.verts.new(v.co)
        seg_bm.free()

    # Keystone on top
    ks_bm = bmesh.new()
    bmesh.ops.create_cube(ks_bm, size=1.0)
    bmesh.ops.scale(ks_bm, vec=Vector((0.6, depth * 1.2, 0.8)), verts=ks_bm.verts)
    bmesh.ops.translate(ks_bm, vec=Vector((0.0, 0.0, height + 0.3)), verts=ks_bm.verts)
    for v in ks_bm.verts:
        bm.verts.new(v.co)
    ks_bm.free()

    bmesh.ops.translate(bm, vec=Vector(center), verts=bm.verts)
    bm.to_mesh(mesh)
    bm.free()

    if material:
        obj.data.materials.append(material)
    return obj


def add_cypress_tree(collection, name, pos, mats):
    px, py, pz = pos
    # Trunk
    add_cylinder(
        collection,
        f"{name}_trunk",
        (px, py, pz + 1.5),
        radius=0.22,
        height=3.0,
        material=mats["italian_cypress_trunk"],
        segments=8,
    )
    # Tiered dense conical foliage (NonCol so player never snags)
    add_cylinder(
        collection,
        f"{name}_foliage_0_NonCol",
        (px, py, pz + 3.2),
        radius=1.1,
        height=2.8,
        material=mats["italian_cypress_leaves"],
        segments=12,
    )
    add_cylinder(
        collection,
        f"{name}_foliage_1_NonCol",
        (px, py, pz + 5.5),
        radius=0.85,
        height=3.0,
        material=mats["italian_cypress_leaves"],
        segments=12,
    )
    add_cylinder(
        collection,
        f"{name}_foliage_2_NonCol",
        (px, py, pz + 7.8),
        radius=0.55,
        height=2.8,
        material=mats["italian_cypress_leaves"],
        segments=10,
    )
    add_cylinder(
        collection,
        f"{name}_foliage_3_NonCol",
        (px, py, pz + 9.5),
        radius=0.25,
        height=2.0,
        material=mats["italian_cypress_leaves"],
        segments=8,
    )


def add_wine_cask(collection, name, pos, mats, radius=0.55, length=1.2, yaw_deg=0.0):
    """Authentic wooden wine barrel with wrought-iron hoops."""
    px, py, pz = pos
    rad = math.radians(yaw_deg)
    # Main barrel body
    add_cylinder(
        collection,
        f"{name}_Barrel",
        (px, py, pz + radius),
        radius=radius,
        height=length,
        material=mats["wood_chestnut_aged"],
        segments=16,
    )
    # Iron reinforcement hoops (NonCol)
    for hoop_z in [-length * 0.35, -length * 0.15, length * 0.15, length * 0.35]:
        add_cylinder(
            collection,
            f"{name}_Hoop_{int(hoop_z * 100)}_NonCol",
            (px, py, pz + radius + hoop_z),
            radius=radius * 1.03,
            height=0.06,
            material=mats["wrought_iron"],
            segments=16,
        )


def add_campanile_tower(collection, name, pos, mats):
    """Classical Italian Campanile (Bell Tower) at northwest ruins corner."""
    cx, cy, cz = pos
    # Main square shaft rising to 12.0m
    add_box(
        collection,
        "Campanile_Shaft_Lower",
        (cx, cy, cz + 4.0),
        (4.4, 4.4, 8.0),
        mats["tuscan_stucco_ochre"],
    )
    add_box(
        collection,
        "Campanile_Shaft_Upper",
        (cx, cy, cz + 10.0),
        (4.2, 4.2, 4.0),
        mats["tuscan_stucco_warm"],
    )

    # Belfry arches on 4 sides at Z=12.0m to 14.5m
    belfry_h = 2.5
    add_box(
        collection,
        "Campanile_Belfry_Floor",
        (cx, cy, cz + 12.1),
        (4.6, 4.6, 0.3),
        mats["limestone_carved"],
    )
    # 4 corner columns
    for dx in [-1.8, 1.8]:
        for dy in [-1.8, 1.8]:
            add_box(
                collection,
                f"Campanile_Belfry_Col_{dx}_{dy}",
                (cx + dx, cy + dy, cz + 13.5),
                (0.6, 0.6, belfry_h),
                mats["limestone_carved"],
            )

    # Bronze Bell hanging inside Belfry (NonCol)
    add_cylinder(
        collection,
        "Campanile_Bronze_Bell_NonCol",
        (cx, cy, cz + 13.5),
        radius=0.55,
        height=0.9,
        material=mats["bronze_bell"],
        segments=12,
    )

    # Pyramidal terracotta tile roof
    mesh = bpy.data.meshes.new("Campanile_Roof")
    obj = bpy.data.objects.new("Campanile_Roof", mesh)
    collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=4,
        radius1=3.2,
        radius2=0.05,
        depth=3.0,
    )
    bmesh.ops.rotate(
        bm, matrix=Euler((0.0, 0.0, math.pi * 0.25)).to_matrix(), verts=bm.verts
    )
    bmesh.ops.translate(bm, vec=Vector((cx, cy, cz + 16.2)), verts=bm.verts)
    bm.to_mesh(mesh)
    bm.free()
    obj.data.materials.append(mats["terracotta_roof"])


def add_hanging_lantern(collection, name, pos, mats, radius=7.0, intensity=2.0):
    px, py, pz = pos
    maplib.add_light(
        (px, py, pz), color=(255, 190, 120), radius=radius, intensity=intensity
    )
    # Wrought iron wall bracket and lantern body (NonCol)
    add_box(
        collection,
        f"{name}_Bracket_NonCol",
        (px, py, pz + 0.3),
        (0.1, 0.6, 0.1),
        mats["wrought_iron"],
    )
    add_cylinder(
        collection,
        f"{name}_Housing_NonCol",
        (px, py, pz),
        radius=0.2,
        height=0.45,
        material=mats["lantern_brass"],
        segments=8,
    )
    add_cylinder(
        collection,
        f"{name}_Flame_NonCol",
        (px, py, pz),
        radius=0.1,
        height=0.25,
        material=mats["lantern_glow"],
        segments=8,
    )


# ---------------------------------------------------------------------------
# Layout: the map is cut along a few empty lines and the halves spread apart (see
# `cutlayout.py`, and `inferno_layout.py` for the cuts). Every primitive goes through
# the warper; the composites move as one by their anchor point.
# ---------------------------------------------------------------------------
W = cutlayout.Warper(inferno_layout.CUTS)
_w = W.w

add_box = W.box(add_box)
add_cylinder = W.cylinder(add_cylinder)
add_wedge = W.wedge(maplib.add_wedge)
add_boxes = W.boxes(maplib.add_boxes)
add_plinths = W.plinths(maplib.add_plinths)
add_arch = W.composite(add_arch, 2)
add_cypress_tree = W.composite(add_cypress_tree, 2)
add_wine_cask = W.composite(add_wine_cask, 2)
add_campanile_tower = W.composite(add_campanile_tower, 2)
add_hanging_lantern = W.composite(add_hanging_lantern, 2)


def build_inferno_perimeter_and_terrain(col, mats):
    """Ground cobblestone terrain and Tuscan stucco perimeter villa walls."""
    # Main cobblestone paving slab
    add_box(
        col,
        "Terrain_Cobblestone",
        (35.0, 35.0, -0.5),
        (70.0, 70.0, 1.0),
        mats["cobblestone_street"],
    )

    # High Perimeter Tuscan Villa Facades (height 10.0m)
    add_box(
        col,
        "Wall_Perimeter_South",
        (35.0, 4.0, 5.0),
        (62.0, 1.2, 10.0),
        mats["tuscan_stucco_warm"],
    )
    add_box(
        col,
        "Wall_Perimeter_North",
        (35.0, 66.0, 5.0),
        (62.0, 1.2, 10.0),
        mats["tuscan_stucco_warm"],
    )
    add_box(
        col,
        "Wall_Perimeter_East",
        (66.0, 35.0, 5.0),
        (1.2, 62.0, 10.0),
        mats["tuscan_stucco_ochre"],
    )
    add_box(
        col,
        "Wall_Perimeter_West",
        (4.0, 35.0, 5.0),
        (1.2, 62.0, 10.0),
        mats["tuscan_stucco_ochre"],
    )

    # Terracotta roof eaves trim
    add_box(
        col,
        "Roof_Eaves_S",
        (35.0, 4.6, 10.1),
        (62.0, 0.8, 0.3),
        mats["terracotta_roof"],
    )
    add_box(
        col,
        "Roof_Eaves_N",
        (35.0, 65.4, 10.1),
        (62.0, 0.8, 0.3),
        mats["terracotta_roof"],
    )
    add_box(
        col,
        "Roof_Eaves_E",
        (65.4, 35.0, 10.1),
        (0.8, 62.0, 0.3),
        mats["terracotta_roof"],
    )
    add_box(
        col,
        "Roof_Eaves_W",
        (4.6, 35.0, 10.1),
        (0.8, 62.0, 0.3),
        mats["terracotta_roof"],
    )


def build_banana(col, mats):
    """Curved Banana alleyway, car barricade, sandbags, and wall boost."""
    # Banana dividing east wall (separating Banana from Mid)
    add_box(
        col,
        "Wall_Banana_East",
        (26.0, 26.0, 4.5),
        (1.2, 28.0, 9.0),
        mats["tuscan_stucco_warm"],
    )
    # Curved outer wall
    add_box(
        col,
        "Wall_Banana_West",
        (12.0, 28.0, 4.5),
        (1.2, 24.0, 9.0),
        mats["tuscan_stucco_ochre"],
    )

    # Banana Car Barricade at (18.0, 28.0)
    add_box(
        col,
        "Banana_Car_Chassis",
        (18.0, 28.0, 0.5),
        (3.6, 1.8, 1.0),
        mats["wrought_iron"],
    )
    add_box(
        col,
        "Banana_Car_Cabin",
        (17.5, 28.0, 1.3),
        (2.0, 1.6, 0.8),
        mats["wood_chestnut_aged"],
    )
    # Rubber wheels (NonCol)
    for wx in [16.8, 19.2]:
        for wy in [27.0, 29.0]:
            add_cylinder(
                col,
                f"Car_Wheel_{wx}_{wy}_NonCol",
                (wx, wy, 0.4),
                radius=0.4,
                height=0.25,
                material=mats["wrought_iron"],
                segments=12,
            )

    # Sandbags cluster at (15.0, 34.0)
    add_box(
        col,
        "Banana_Sandbags_1",
        (15.0, 34.0, 0.4),
        (2.4, 0.9, 0.8),
        mats["sandbag_burlap"],
    )
    add_box(
        col,
        "Banana_Sandbags_2",
        (15.0, 34.0, 1.0),
        (1.8, 0.7, 0.5),
        mats["sandbag_burlap"],
    )

    # Wall Boost Wooden Cart (1.2m = 4-cube stand jump) + 5-cube crouch-jump off-angle crate
    add_box(
        col, "Banana_Boost_Cart", (24.5, 32.0, 0.6), (1.4, 2.2, 1.2), mats["wood_crate"]
    )
    add_box(
        col,
        "Banana_Boost_Crate",
        (24.5, 33.8, 0.8),
        (1.2, 1.2, 1.6),
        mats["wood_crate"],
    )


def build_site_b(col, mats):
    """Bomb Site B cobblestone square with central sculpted stone fountain, church ruins arch, and wine casks."""
    # B Site perimeter walls
    add_box(
        col,
        "SiteB_North_Wall",
        (18.0, 62.0, 4.5),
        (26.0, 1.2, 9.0),
        mats["tuscan_stucco_warm"],
    )
    add_box(
        col,
        "SiteB_West_Wall",
        (6.0, 50.0, 4.5),
        (1.2, 24.0, 9.0),
        mats["tuscan_stucco_ochre"],
    )

    # Central Sculpted Stone Fountain at (18.0, 50.0)
    # Octagonal stepped basin wall
    add_cylinder(
        col,
        "Fountain_Basin_Outer",
        (18.0, 50.0, 0.4),
        radius=2.6,
        height=0.8,
        material=mats["limestone_carved"],
        segments=24,
    )
    add_cylinder(
        col,
        "Fountain_Water",
        (18.0, 50.0, 0.65),
        radius=2.3,
        height=0.3,
        material=mats["fountain_water"],
        segments=24,
    )
    # Center pillar and bowl
    add_cylinder(
        col,
        "Fountain_Pillar",
        (18.0, 50.0, 1.2),
        radius=0.5,
        height=1.6,
        material=mats["limestone_carved"],
        segments=16,
    )
    add_cylinder(
        col,
        "Fountain_Bowl",
        (18.0, 50.0, 2.0),
        radius=1.1,
        height=0.4,
        material=mats["limestone_carved"],
        segments=16,
    )

    # Church / Ruins Stone Archway at (14.0, 56.0)
    add_arch(
        col,
        "Ruins_Church_Arch",
        (14.0, 56.0, 0.0),
        span=4.2,
        height=4.6,
        depth=1.6,
        material=mats["limestone_carved"],
    )

    # Campanile Bell Tower
    add_campanile_tower(col, "Campanile", (10.0, 58.0, 0.0), mats)

    # Wine Casks cluster (22.0, 52.0)
    add_wine_cask(col, "SiteB_Cask_1", (22.0, 51.5, 0.0), mats, radius=0.55, length=1.2)
    add_wine_cask(col, "SiteB_Cask_2", (22.0, 53.0, 0.0), mats, radius=0.55, length=1.2)
    add_wine_cask(
        col, "SiteB_Cask_Top", (22.0, 52.25, 0.9), mats, radius=0.50, length=1.1
    )

    # Construction Ramp connecting B Site to CT
    add_wedge(
        col,
        "SiteB_CT_Ramp",
        (25.0, 57.0, 0.6),
        (4.0, 6.0, 1.2),
        mats["cobblestone_street"],
        "+y",
    )
    # Site B New Box 4-cube crate boost
    add_box(
        col,
        "SiteB_NewBox_Boost",
        (14.5, 48.0, 0.65),
        (1.3, 1.3, 1.3),
        mats["wood_crate"],
    )


def build_middle_and_alt_mid(col, mats):
    """Middle street, Alt-Mid, boiler room entrance, and T-ramp."""
    # Mid dividing east wall
    add_box(
        col,
        "Wall_Mid_East",
        (42.0, 26.0, 4.5),
        (1.2, 32.0, 9.0),
        mats["tuscan_stucco_warm"],
    )

    # Boiler Room doorway portal at (36.0, 30.0)
    add_arch(
        col,
        "Arch_Boiler_Door",
        (36.0, 30.0, 0.0),
        span=2.8,
        height=3.6,
        depth=1.2,
        material=mats["limestone_carved"],
    )

    # T-Ramp ascending from T Spawn into Mid
    # A hump, up from T and down into mid: it was a 1 m block you had to jump.
    add_wedge(
        col,
        "Mid_TRamp_Up",
        (34.0, 16.0, 0.5),
        (6.0, 4.0, 1.0),
        mats["cobblestone_street"],
        "+y",
    )
    add_wedge(
        col,
        "Mid_TRamp_Down",
        (34.0, 20.0, 0.5),
        (6.0, 4.0, 1.0),
        mats["cobblestone_street"],
        "-y",
    )

    # Hay cart cover in Alt-Mid at (32.0, 24.0)
    add_box(
        col,
        "AltMid_Cart_Bed",
        (32.0, 24.0, 0.6),
        (2.0, 3.2, 1.2),
        mats["wood_chestnut_aged"],
    )


def build_apartments(col, mats):
    """Two-story residential villa apartments with wood floors and Site A balcony."""
    # Ground floor walls of Apartments (X: 34..46, Y: 32..46, Z: 0..5.6)
    add_box(
        col,
        "Apts_Outer_Wall_W",
        (34.0, 38.0, 2.8),
        (1.2, 14.0, 5.6),
        mats["tuscan_stucco_ochre"],
    )
    add_box(
        col,
        "Apts_Outer_Wall_N",
        (40.0, 46.0, 2.8),
        (12.0, 1.2, 5.6),
        mats["tuscan_stucco_warm"],
    )

    # 2nd floor wooden floor slab (Z = 2.8m)
    add_box(
        col,
        "Apts_Second_Floor_Slab",
        (40.0, 39.0, 2.8),
        (10.0, 12.0, 0.3),
        mats["wood_chestnut_aged"],
    )

    # Balcony overlooking Site A at (46.0, 42.0, Z=2.8m); north half open for Haystack self-boost
    add_box(
        col,
        "Apts_Balcony_Floor",
        (47.0, 42.0, 2.8),
        (3.0, 4.0, 0.3),
        mats["wood_chestnut_aged"],
    )
    add_box(
        col,
        "Apts_Balcony_Railing",
        (48.4, 41.05, 3.4),
        (0.1, 2.1, 1.0),
        mats["wrought_iron"],
    )
    # Haystack crouch-jump self-boost (1.60m = 5 cubes -> 2.8m Balcony = 8 cubes)
    add_box(
        col,
        "Apts_Haystack_Boost",
        (49.2, 42.6, 0.8),
        (1.5, 1.5, 1.6),
        mats["wood_crate"],
    )

    # Classical balusters along south half of balcony (NonCol)
    for bi in range(4):
        by = 40.3 + bi * 0.55
        add_cylinder(
            col,
            f"Balcony_Baluster_{bi}_NonCol",
            (48.4, by, 3.35),
            radius=0.06,
            height=0.8,
            material=mats["limestone_carved"],
            segments=8,
        )

    # Internal apartment stairs leading from ground to 2nd floor
    add_wedge(
        col,
        "Apts_Interior_Stairs",
        (37.0, 34.0, 1.4),
        (3.0, 4.0, 2.8),
        mats["wood_chestnut_aged"],
        "+y",
    )


def build_site_a(col, mats):
    """Bomb Site A with Graveyard stone wall, sunken Pit, bicycle cart, and porch."""
    # Graveyard stone boundary wall at (56.0, 56.0)
    add_box(
        col,
        "Graveyard_Wall_W",
        (54.0, 56.0, 1.5),
        (0.8, 8.0, 3.0),
        mats["limestone_carved"],
    )
    add_box(
        col,
        "Graveyard_Wall_N",
        (58.0, 60.0, 1.5),
        (8.0, 0.8, 3.0),
        mats["limestone_carved"],
    )

    # Sunken Pit at (54.0, 44.0, Z = -1.2m)
    add_box(
        col,
        "SiteA_Pit_Floor",
        (54.0, 44.0, -0.6),
        (6.0, 6.0, 1.2),
        mats["cobblestone_street"],
    )
    add_wedge(
        col,
        "SiteA_Pit_Ramp",
        (54.0, 48.0, -0.6),
        (4.0, 3.0, 1.2),
        mats["cobblestone_street"],
        "+y",
    )

    # Moto / Bicycle Cart Cover at (48.0, 52.0)
    add_box(
        col,
        "SiteA_Bicycle_Cart",
        (48.0, 52.0, 0.6),
        (1.4, 2.4, 1.2),
        mats["wood_crate"],
    )

    # Default A Plant Boxes at (50.0, 50.0)
    add_box(
        col,
        "SiteA_Default_Boxes_1",
        (50.0, 50.0, 0.6),
        (1.2, 1.2, 1.2),
        mats["wood_crate"],
    )
    add_box(
        col,
        "SiteA_Default_Boxes_2",
        (50.0, 51.3, 0.6),
        (1.2, 1.2, 1.2),
        mats["wood_crate"],
    )
    add_box(
        col,
        "SiteA_Default_Boxes_Top",
        (50.0, 50.0, 1.7),
        (1.1, 1.1, 1.0),
        mats["wood_crate"],
    )

    # Porch entrance from CT spawn
    add_arch(
        col,
        "SiteA_CT_Porch_Arch",
        (48.0, 58.0, 0.0),
        span=3.6,
        height=4.2,
        depth=1.4,
        material=mats["limestone_carved"],
    )


def build_spawns_and_props(col, mats):
    """T and CT Spawns, Tuscan cypress trees, amphoras, and lanterns."""
    # T Spawn Cypress trees
    add_cypress_tree(col, "T_Cypress_1", (26.0, 8.0, 0.0), mats)
    add_cypress_tree(col, "T_Cypress_2", (38.0, 8.0, 0.0), mats)

    # CT Spawn Cypress trees
    add_cypress_tree(col, "CT_Cypress_1", (32.0, 62.0, 0.0), mats)
    add_cypress_tree(col, "CT_Cypress_2", (44.0, 62.0, 0.0), mats)

    # Site A Exterior Cypress tree
    add_cypress_tree(col, "SiteA_Cypress", (62.0, 48.0, 0.0), mats)

    # Terracotta wine amphoras / urns. Solid: a 0.9 m jar is cover, and as NonCol a
    # crouching body hid inside one, and the jar vanished from its own view.
    for ax, ay in [(28.0, 12.0), (28.8, 12.2), (36.0, 12.0), (52.0, 56.0)]:
        add_cylinder(
            col,
            f"Amphora_{int(ax * 10)}",
            (ax, ay, 0.45),
            radius=0.35,
            height=0.9,
            material=mats["terracotta_roof"],
            segments=12,
        )

    # Wrought iron hanging wall lanterns
    add_hanging_lantern(col, "Lantern_Boiler", (34.8, 30.0, 3.2), mats)
    add_hanging_lantern(col, "Lantern_SiteB", (18.0, 46.0, 2.8), mats)
    add_hanging_lantern(col, "Lantern_SiteA", (48.0, 56.0, 3.0), mats)

    # Breakable windows overlooking key alleys (tactical glass penetration)
    add_box(
        col,
        "Window_Glass_Campanile_1",
        (12.0, 48.0, 4.2),
        (0.12, 1.8, 1.4),
        mats["glass_window"],
    )
    add_box(
        col,
        "Window_Glass_Campanile_2",
        (16.0, 48.0, 4.2),
        (0.12, 1.8, 1.4),
        mats["glass_window"],
    )
    add_box(
        col,
        "Window_Glass_Apartment_1",
        (36.0, 36.0, 3.8),
        (1.8, 0.12, 1.4),
        mats["glass_window"],
    )
    add_box(
        col,
        "Window_Glass_Apartment_2",
        (42.0, 36.0, 3.8),
        (1.8, 0.12, 1.4),
        mats["glass_window"],
    )
    add_box(
        col,
        "Window_Glass_Church",
        (52.0, 48.0, 3.5),
        (0.12, 2.0, 1.4),
        mats["glass_window"],
    )


def build_layout_revision(col, mats):
    """Layout over the original blockout.

    - The east street was a 24 m field from T spawn to A. A house now stands in
      it, so A is approached by two alleys — Short (x 43-52) and Long (x 60-65)
      — that each have corners to clear.
    - Mid gets a well to fight around rather than an open street.
    """
    add_box(
        col,
        "East_House",
        (56.0, 25.0, 3.5),
        (8.0, 10.0, 7.0),
        mats["tuscan_stucco_ochre"],
    )
    add_wedge(
        col,
        "East_House_Roof_NonCol",
        (56.0, 25.0, 7.6),
        (8.6, 10.6, 1.2),
        mats["terracotta_roof"],
        "+x",
    )
    add_box(
        col,
        "East_Low_Wall",
        (47.5, 34.0, 0.6),
        (4.0, 0.7, 1.2),
        mats["limestone_carved"],
    )
    add_cylinder(
        col,
        "Mid_Well",
        (30.0, 38.0, 0.5),
        radius=1.0,
        height=1.0,
        material=mats["limestone_carved"],
        segments=14,
    )
    # The beam clears a standing eye on the rim (1.0 + 1.5 m): at 2.3 m a body
    # standing up on the well passed its eye through it.
    add_box(
        col,
        "Mid_Well_Beam_NonCol",
        (30.0, 38.0, 2.67),
        (2.4, 0.14, 0.14),
        mats["wood_chestnut_aged"],
    )
    # The posts are solid: a body could stand in a NonCol post, and it vanished.
    for px in (29.0, 31.0):
        add_box(
            col,
            f"Mid_Well_Post_{int(px * 10)}",
            (px, 38.0, 1.8),
            (0.14, 0.14, 1.6),
            mats["wood_chestnut_aged"],
        )


def build_dressing_and_lights(col, mats):
    """Trim, shutters, washing, lamps; merged per material. Then the sky."""
    walls = [
        ((26.0, 26.0, 4.5), (1.2, 28.0, 9.0)),
        ((12.0, 28.0, 4.5), (1.2, 24.0, 9.0)),
        ((42.0, 26.0, 4.5), (1.2, 32.0, 9.0)),
        ((18.0, 62.0, 4.5), (26.0, 1.2, 9.0)),
        ((56.0, 25.0, 3.5), (8.0, 10.0, 7.0)),
    ]
    add_plinths(
        col,
        "Trim_Plinths_NonCol",
        walls,
        mats["cobblestone_dark"],
        height=0.6,
        proud=0.1,
    )
    # Terracotta coping along the tops of the lane walls.
    add_boxes(
        col,
        "Trim_Coping_NonCol",
        [
            (
                (cx, cy, cz + sz / 2 + 0.12),
                (sx + 0.5, sy + 0.5, 0.24) if sx < sy else (sx + 0.5, sy + 0.5, 0.24),
            )
            for (cx, cy, cz), (sx, sy, sz) in walls[:4]
        ],
        mats["terracotta_roof"],
    )

    # A closed pair of shutters every 7 m along both faces of the lane walls.
    shutters = []
    for x, y0, y1 in ((26.0, 14.0, 38.0), (42.0, 12.0, 40.0), (12.0, 18.0, 38.0)):
        y = y0
        while y <= y1:
            for side in (-1, 1):
                shutters.append(((x + side * 0.64, y, 4.6), (0.06, 1.2, 1.6)))
            y += 7.0
    add_boxes(col, "Shutters_NonCol", shutters, mats["wood_chestnut_aged"])

    # Washing strung across Banana, well above head height.
    lines, cloth = [], []
    for i, y in enumerate((18.0, 25.0, 32.0)):
        z = 6.2 + (i % 2) * 0.5
        lines.append(((19.0, y, z), (13.6, 0.03, 0.03)))
        for k in range(4):
            cloth.append(((14.5 + k * 3.0, y, z - 0.45), (0.9, 0.03, 0.8)))
    add_boxes(col, "Washing_Lines_NonCol", lines, mats["wrought_iron"])
    add_boxes(col, "Washing_Cloth_NonCol", cloth, mats["awning_stripes"])

    # Awnings over Boiler and the A porch.
    add_boxes(
        col,
        "Awnings_NonCol",
        [
            ((36.0, 31.0, 4.4), (3.6, 1.4, 0.05)),
            ((48.0, 57.0, 5.0), (4.2, 1.4, 0.05)),
            ((56.0, 19.6, 3.2), (3.0, 1.2, 0.05)),
        ],
        mats["awning_stripes"],
    )

    # Sconces: Banana's walls, under the apartments, the campanile door.
    for i, y in enumerate((17.0, 24.0, 31.0, 38.0)):
        add_hanging_lantern(
            col,
            f"Lantern_Banana_W_{i}",
            (12.9, y, 3.0),
            mats,
            radius=6.0,
            intensity=1.8,
        )
    for i, y in enumerate((20.5, 34.5)):
        add_hanging_lantern(
            col,
            f"Lantern_Banana_E_{i}",
            (25.1, y, 3.0),
            mats,
            radius=6.0,
            intensity=1.8,
        )
    add_hanging_lantern(
        col, "Lantern_Apts_1", (40.0, 36.0, 2.3), mats, radius=6.0, intensity=1.8
    )
    add_hanging_lantern(
        col, "Lantern_Apts_2", (40.0, 43.0, 2.3), mats, radius=6.0, intensity=1.8
    )
    add_hanging_lantern(
        col, "Lantern_Campanile", (12.8, 55.4, 3.2), mats, radius=6.0, intensity=1.8
    )
    add_hanging_lantern(
        col, "Lantern_EastHouse", (51.4, 25.0, 3.0), mats, radius=6.0, intensity=1.8
    )

    maplib.set_atmosphere("golden_hour")


# Where the clutter gathers, in the authored (pre-cut) frame so each zone stretches
# with the map: (x0, y0, x1, y1), density, vignette weights, lane direction or None.
_COURT = {"jars": 4, "sacks": 3, "crates": 2, "barrels": 1}
_WORK = {"crates": 4, "barrels": 3, "jars": 1, "sacks": 1}
_ZONES = [
    ((5, 5, 66, 14), 1.1, _COURT, None),  # the T courtyard
    (
        (12, 14, 26, 40),
        0.7,
        {"crates": 3, "sacks": 3, "barrels": 2, "jars": 1},
        (0.0, 1.0),
    ),  # Banana
    ((26, 14, 43, 40), 0.5, _WORK, (0.0, 1.0)),  # the middle street
    (
        (5, 40, 31, 62),
        0.9,
        {"barrels": 4, "crates": 3, "jars": 2, "sacks": 1},
        None,
    ),  # B: the casks
    (
        (43, 14, 65, 40),
        0.7,
        {"crates": 3, "barrels": 2, "jars": 2, "sacks": 2},
        None,
    ),  # the east alleys
    (
        (43, 40, 65, 62),
        0.8,
        {"crates": 4, "barrels": 2, "jars": 2, "sacks": 1},
        None,
    ),  # A
    ((5, 56, 66, 65), 0.8, _COURT, None),  # the CT courtyard
]
_DRESS_SEED = 20261008
# Anything with one of these in its name is a way through: no clutter within 2 m.
_WAYS = ("Arch", "Door", "Portal", "Window", "Stairs", "Ramp", "Porch")
# What each kind of prop is made of, by this map's own material keys.
_PROP_MATERIALS = {
    "crate": "wood_crate",
    "barrel_wood": "wood_chestnut_aged",
    "barrel_iron": "wrought_iron",
    "sack": "sandbag_burlap",
    "jar": "terracotta_roof",
    "rubble": "cobblestone_dark",
}


def build_natural_dressing(col, mats):
    """Clutter laid out against the finished map rather than typed in.

    Plans on everything already built (so it must run last among the builders),
    keeps clear of spawns, bomb sites, doorways, stairs and lamps, and places
    vignettes where a place gets cluttered: against walls, in corners, and a few
    pieces of cover in the open streets. See `props.py`.
    """
    import json
    import random

    with open(
        os.path.join(
            maplib.REPO_ROOT,
            "backend",
            "modules",
            "hassault",
            "maps",
            "hd_inferno.json",
        ),
        encoding="utf-8",
    ) as f:
        placed = json.load(f)
    plan = W.plan(
        props,
        extent=(4.0, 4.0, 78.0, 82.0),
        domain=(5.0, 77.0, 5.0, 81.0),
        placed=placed,
        ways=_WAYS,
        sunk=("SiteA_Pit",),
    )
    zone_of = W.zone_of(_ZONES, (0.5, _WORK, None))
    rng = random.Random(_DRESS_SEED)
    vignettes = props.dress(plan, rng, zone_of, lane_budget=8)
    counts = props.emit(vignettes, col, mats, _PROP_MATERIALS)
    tally = {}
    for name, _ in vignettes:
        tally[name] = tally.get(name, 0) + 1
    print("dressing:", tally, counts)
    if os.environ.get("HASSAULT_INFERNO_PLAN"):
        with open(os.environ["HASSAULT_INFERNO_PLAN"], "w") as f:
            json.dump(
                [
                    [n, [[p.kind, p.x, p.y, p.size[0], p.size[1], p.yaw] for p in ps]]
                    for n, ps in vignettes
                ],
                f,
            )


def build_architectural_detail(col, mats):
    """Rich Tuscan architectural detailing: upper-story shuttered windows with
    pediments & terracotta flower boxes, cantilevered wrought-iron balconies,
    Banana roof eaves & rafters, Church Ruins rose window & nave trusses,
    Graveyard mausoleum & iron fence, and hillside villa horizon skyline.
    All nodes are `_NonCol` and run after `build_natural_dressing`.
    """
    win_mats = {
        "trim": mats["limestone_carved"],
        "pane": mats["window_dark"],
        "shutter": mats["wood_chestnut_aged"],
        "foliage": mats["italian_cypress_leaves"],
    }
    balcony_mats = {
        "deck": mats["wood_chestnut_aged"],
        "rail": mats["wrought_iron"],
    }

    # --- 1. Banana & Mid Lane Upper-Story Tuscan Windows, Rafters & Balconies ---
    maplib.add_window_row(
        col,
        "Banana_West_Upper",
        (12.0, 28.0, 4.5),
        (1.2, 24.0, 9.0),
        "+x",
        z_base=6.1,
        count=4,
        win_size=(1.1, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Banana_East_Upper_W",
        (26.0, 26.0, 4.5),
        (1.2, 28.0, 9.0),
        "-x",
        z_base=6.1,
        count=4,
        win_size=(1.1, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Banana_East_Upper_E",
        (26.0, 26.0, 4.5),
        (1.2, 28.0, 9.0),
        "+x",
        z_base=6.1,
        count=4,
        win_size=(1.1, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Mid_East_Upper_W",
        (42.0, 26.0, 4.5),
        (1.2, 32.0, 9.0),
        "-x",
        z_base=6.1,
        count=5,
        win_size=(1.1, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_balcony(
        col,
        "Banana_West_Balcony",
        (12.6, 22.5, 5.75),
        (4.2, 0.85),
        "+x",
        balcony_mats,
        boxes_fn=add_boxes,
    )
    maplib.add_balcony(
        col,
        "Mid_East_Balcony",
        (41.4, 22.0, 5.75),
        (4.4, 0.85),
        "-x",
        balcony_mats,
        boxes_fn=add_boxes,
    )

    # Exposed chestnut roof rafters under Banana & Mid terracotta coping
    rafters = []
    for y in range(16, 40, 2):
        rafters.append(((12.0, float(y), 8.82), (2.2, 0.16, 0.18)))
        rafters.append(((26.0, float(y), 8.82), (2.2, 0.16, 0.18)))
        rafters.append(((42.0, float(y), 8.82), (2.2, 0.16, 0.18)))
    add_boxes(col, "Lane_Roof_Rafters_NonCol", rafters, mats["wood_chestnut_aged"])

    # --- 2. East_House Full Two-Story Tuscan Villa Facade & Balconies ---
    # East_House: center (56.0, 25.0, 3.5), size (8.0, 10.0, 7.0)
    for z_tier, tier_tag, wh in ((2.4, "T1", 1.35), (4.85, "T2", 1.30)):
        for face_d, cnt in (("-x", 3), ("+x", 3), ("-y", 2), ("+y", 2)):
            maplib.add_window_row(
                col,
                f"EastHouse_{tier_tag}_{face_d.replace('+', 'P').replace('-', 'N')}",
                (56.0, 25.0, 3.5),
                (8.0, 10.0, 7.0),
                face_d,
                z_base=z_tier,
                count=cnt,
                win_size=(1.0, wh),
                mats=win_mats,
                style="tuscan",
                boxes_fn=add_boxes,
            )
    maplib.add_balcony(
        col,
        "EastHouse_Balcony_W",
        (52.0, 25.0, 4.45),
        (4.0, 0.85),
        "-x",
        balcony_mats,
        boxes_fn=add_boxes,
    )
    maplib.add_balcony(
        col,
        "EastHouse_Balcony_S",
        (56.0, 20.0, 4.45),
        (3.6, 0.85),
        "-y",
        balcony_mats,
        boxes_fn=add_boxes,
    )

    # --- 3. Apartments Second-Story Windows, Roof Canopy & Chimney ---
    maplib.add_window_row(
        col,
        "Apts_West_Upper",
        (34.0, 38.0, 2.8),
        (1.2, 14.0, 5.6),
        "-x",
        z_base=3.35,
        count=3,
        win_size=(1.1, 1.35),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Apts_North_Upper",
        (40.0, 46.0, 2.8),
        (12.0, 1.2, 5.6),
        "+y",
        z_base=3.35,
        count=3,
        win_size=(1.1, 1.35),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    apts_roof_wood = []
    for ry in range(33, 46, 2):
        apts_roof_wood.append(((40.0, float(ry), 5.68), (12.4, 0.18, 0.22)))
    add_boxes(
        col, "Apts_Pergola_Beams_NonCol", apts_roof_wood, mats["wood_chestnut_aged"]
    )
    add_boxes(
        col,
        "Apts_Roof_Trim_NonCol",
        [
            ((34.0, 38.0, 5.76), (1.6, 14.4, 0.24)),
            ((40.0, 46.0, 5.76), (12.4, 1.6, 0.24)),
            # East_House chimney stack & terracotta cap
            ((58.2, 27.5, 8.6), (0.9, 0.9, 1.8)),
            ((58.2, 27.5, 9.62), (1.15, 1.15, 0.16)),
        ],
        mats["terracotta_roof"],
    )

    # --- 4. Site B Church Ruins Nave Trusses, Rose Window & Campanile Trim ---
    church_stone = [
        # Church gable wall behind Ruins_Church_Arch
        ((14.0, 61.1, 6.2), (8.4, 0.9, 3.2)),
        # Carved rose window frame in upper church gable
        ((14.0, 60.55, 6.4), (2.2, 0.18, 2.2)),
        # Campanile limestone stringcourses
        ((10.0, 58.0, 4.05), (4.65, 4.65, 0.22)),
        ((10.0, 58.0, 8.05), (4.55, 4.55, 0.22)),
        # Site A Porch loggia entablature & Graveyard chapel monument
        ((48.0, 58.0, 4.65), (4.8, 1.8, 0.45)),
        ((54.0, 56.0, 3.12), (1.05, 8.2, 0.20)),
        ((58.0, 60.0, 3.12), (8.2, 1.05, 0.20)),
    ]
    # Gable buttresses and the graveyard chapel monument stand on the ground, so
    # they are solid; bodies walked through both. The buttresses end short of the
    # y = 60.45 layout cut, which had stretched them across the gap it opens.
    add_boxes(
        col,
        "Church_Buttresses",
        [((9.6, 61.1, 3.8), (0.9, 1.2, 7.6)), ((18.4, 61.1, 3.8), (0.9, 1.2, 7.6))],
        mats["limestone_carved"],
    )
    add_boxes(
        col,
        "Graveyard_Chapel_Monument",
        [((61.5, 57.5, 2.2), (3.2, 2.8, 4.4)), ((61.5, 57.5, 4.58), (3.5, 3.1, 0.28))],
        mats["limestone_carved"],
    )
    church_wood = []
    for ny in (57.2, 59.0, 60.6):
        church_wood.append(((14.0, ny, 5.4), (7.6, 0.20, 0.24)))
    add_boxes(
        col, "Church_Graveyard_Stone_NonCol", church_stone, mats["limestone_carved"]
    )
    add_boxes(col, "Church_Nave_Beams_NonCol", church_wood, mats["wood_chestnut_aged"])
    add_boxes(
        col,
        "Church_Rose_Pane_NonCol",
        [((14.0, 60.62, 6.4), (1.7, 0.06, 1.7))],
        mats["window_dark"],
    )

    # Graveyard wrought-iron fence spikes along top of Graveyard walls
    iron_bars = []
    for gy in range(53, 60):
        iron_bars.append(((54.0, float(gy), 3.55), (0.06, 0.06, 0.65)))
    for gx in range(55, 62):
        iron_bars.append(((float(gx), 60.0, 3.55), (0.06, 0.06, 0.65)))
    iron_bars.append(((54.0, 56.0, 3.82), (0.08, 7.8, 0.06)))
    iron_bars.append(((58.0, 60.0, 3.82), (7.8, 0.08, 0.06)))
    add_boxes(col, "Graveyard_Iron_Fence_NonCol", iron_bars, mats["wrought_iron"])

    # Site B North & West wall upper Tuscan windows
    maplib.add_window_row(
        col,
        "SiteB_North_Upper",
        (18.0, 62.0, 4.5),
        (26.0, 1.2, 9.0),
        "-y",
        z_base=5.8,
        count=4,
        win_size=(1.15, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "SiteB_West_Upper",
        (6.0, 50.0, 4.5),
        (1.2, 24.0, 9.0),
        "+x",
        z_base=5.8,
        count=4,
        win_size=(1.15, 1.45),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )

    # --- 5. Perimeter Villa Windows & Tuscan Hillside Skyline ---
    maplib.add_window_row(
        col,
        "Perimeter_South_Upper",
        (35.0, 4.0, 5.0),
        (62.0, 1.2, 10.0),
        "+y",
        z_base=5.8,
        count=7,
        win_size=(1.2, 1.55),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Perimeter_North_Upper",
        (35.0, 66.0, 5.0),
        (62.0, 1.2, 10.0),
        "-y",
        z_base=5.8,
        count=7,
        win_size=(1.2, 1.55),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )
    maplib.add_window_row(
        col,
        "Perimeter_East_Upper",
        (66.0, 35.0, 5.0),
        (1.2, 62.0, 10.0),
        "-x",
        z_base=5.8,
        count=7,
        win_size=(1.2, 1.55),
        mats=win_mats,
        style="tuscan",
        boxes_fn=add_boxes,
    )

    horizon_specs = [
        {
            "center": (18.0, -3.5, 0.0),
            "size": (15.0, 8.5, 14.5),
            "wall": "tuscan_stucco_warm",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (48.0, -4.0, 0.0),
            "size": (16.0, 9.0, 15.5),
            "wall": "tuscan_stucco_ochre",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (22.0, 73.5, 0.0),
            "size": (14.0, 8.0, 15.0),
            "wall": "tuscan_stucco_ochre",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (50.0, 74.0, 0.0),
            "size": (16.0, 8.5, 14.5),
            "wall": "tuscan_stucco_warm",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (-3.5, 22.0, 0.0),
            "size": (8.5, 15.0, 14.5),
            "wall": "tuscan_stucco_warm",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (-4.0, 50.0, 0.0),
            "size": (8.5, 14.0, 15.5),
            "wall": "tuscan_stucco_ochre",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (73.5, 20.0, 0.0),
            "size": (8.5, 15.0, 15.0),
            "wall": "tuscan_stucco_warm",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
        {
            "center": (74.0, 50.0, 0.0),
            "size": (8.5, 14.0, 16.0),
            "wall": "tuscan_stucco_ochre",
            "trim": "limestone_carved",
            "pane": "window_dark",
            "roof": "terracotta_roof",
            "stories": 4,
        },
    ]
    maplib.add_horizon_buildings(
        col, "Inferno_Horizon", horizon_specs, mats, boxes_fn=add_boxes
    )


def build_inferno_scene():
    clear_scene()
    mats = setup_materials()

    c_terrain = get_or_create_collection("Terrain")
    c_banana = get_or_create_collection("Banana")
    c_site_b = get_or_create_collection("SiteB")
    c_mid = get_or_create_collection("Middle")
    c_apts = get_or_create_collection("Apartments")
    c_site_a = get_or_create_collection("SiteA")
    c_props = get_or_create_collection("Props")

    build_inferno_perimeter_and_terrain(c_terrain, mats)
    build_banana(c_banana, mats)
    build_site_b(c_site_b, mats)
    build_middle_and_alt_mid(c_mid, mats)
    build_apartments(c_apts, mats)
    build_site_a(c_site_a, mats)
    build_spawns_and_props(c_props, mats)
    build_layout_revision(get_or_create_collection("Revision"), mats)
    build_dressing_and_lights(get_or_create_collection("Dressing"), mats)
    build_natural_dressing(
        get_or_create_collection("Clutter"), mats
    )  # last: it plans on all of the above
    build_architectural_detail(get_or_create_collection("Architecture"), mats)

    print("=== Tuscan Citadel (hd_inferno) Built Successfully! ===")
    if os.environ.get("HASSAULT_INFERNO_SCAN"):
        W.dump_scan(os.environ["HASSAULT_INFERNO_SCAN"])


def export_glb():
    """Scale the metre-authored scene to cubes and export it (see maplib)."""
    maplib.export_map_glb("hd_inferno")


if __name__ == "__main__":
    build_inferno_scene()
    export_glb()
