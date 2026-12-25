//! Bullet marks: where the shots went, still there when you look back.
//!
//! The browser's `decals.ts`, in this client's terms. Both hold a fixed ring of
//! marks, both snap impacts onto the rendered 3D GLB mesh (`DecalSurfaceGrid`)
//! when available and fall back to the wire face normal on pure cube maps, and
//! `browser_parity.rs` pins the cap, the lifetime and the six face normals.
//!
//! ## Wire face + 3D GLB surface snapping
//!
//! `weapons.raycast_world_face` on the server walks the 1×1 integer cube grid
//! and puts one face index per pellet into the `shot` fx (`FACE_NONE` on a body
//! hit or range timeout). On modelled `.glb` maps (`World3D`), the baked cube
//! grid can sit up to 0.5–0.75 cubes off the visible 3D mesh and cannot express
//! angled walls, ramps, or per-prop materials (wooden crates, steel containers,
//! bulletproof glass). `DecalSurfaceGrid` casts a bounded segment ray around
//! the server hit against `World3D`'s collider triangles so every bullet hole
//! snaps flush onto the visible 3D triangle with its true 3D normal and
//! surface material.
//!
//! ## Why it draws into the volume pass
//!
//! A decal is alpha-blended, must be occluded by anything in front of it, and
//! must not write depth (marks overlap constantly, and a written depth makes the
//! newer one z-fight the older). Those are the exact properties of the
//! translucent volume pipeline (`shader.wgsl` `fs_volume`), where `MODE_DECAL`
//! (`3.0..8.0`) procedurally shades Counter-Strike concrete/plaster craters,
//! metallic punctures, wooden splinters, shattered glass spiderwebs, and knife
//! gouges at arbitrary close-up resolution.

use crate::trace::{FACE_NONE, FACE_NORMALS, FACE_NZ, FACE_PZ};
use crate::world::World;
use crate::world3d::World3D;

/// How many marks the world remembers.
pub const MAX_MARKS: usize = 256;
/// How long one mark lasts before it starts fading, in seconds.
pub const DECAL_LIFE: f32 = 60.0;
/// How long the fade at the end of that life takes.
pub const DECAL_FADE: f32 = 6.0;
/// How far off the surface a mark sits, in cube units. A decal coplanar with its
/// wall z-fights, which reads as flicker rather than as a bug.
pub const DECAL_LIFT: f32 = 0.012;
/// The mark's width, in cube units. A cube is roughly 36cm, so this is ~10cm.
pub const DECAL_SIZE: f32 = 0.28;
/// Half-window around the grid hit (in cubes) searched when snapping onto a 3D GLB mesh.
pub const DECAL_SNAP_WINDOW: f32 = 1.35;

/// Fallback flat crater colour (used by legacy `quads` unit tests).
pub const MARK_COLOR: [f32; 3] = [0.102, 0.102, 0.102];

/// Volume-pass shader sub-modes for procedural Counter-Strike decals (`shader.wgsl`).
pub const DECAL_MODE_CONCRETE: f32 = 3.0;
pub const DECAL_MODE_METAL: f32 = 4.0;
pub const DECAL_MODE_WOOD: f32 = 5.0;
pub const DECAL_MODE_GLASS: f32 = 6.0;
pub const DECAL_MODE_SLASH: f32 = 7.0;
pub const DECAL_MODE_STAB: f32 = 8.0;
pub const DECAL_MODE_SCORCH: f32 = 9.0;
pub const DECAL_MODE_BLOOD: f32 = 10.0;

/// Per-calibre bullet hole size multiplier, mirroring `calibreScale` in `decals.ts`.
pub fn calibre_scale(weapon_id: &str) -> f32 {
    match weapon_id {
        "sniper" | "scout" | "hand_cannon" => 1.30,
        "assault" | "raider" | "lancer" | "lancer_s" => 1.05,
        "shotgun" | "breacher" => 0.78,
        _ => 0.92,
    }
}

/// The kind of mark left on a surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkKind {
    Bullet,
    KnifeSlash,
    KnifeStab,
    BlastScorch,
    BloodSpatter,
}

impl Default for MarkKind {
    fn default() -> Self {
        MarkKind::Bullet
    }
}

/// Surface material category for Counter-Strike impact decals, particles, and audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurfaceMaterial {
    Concrete,
    Metal,
    Wood,
    Glass,
    Default,
}

impl Default for SurfaceMaterial {
    fn default() -> Self {
        SurfaceMaterial::Default
    }
}

impl SurfaceMaterial {
    /// Per-material tint multiplier, matching `MATERIAL_TINTS` / `resolveDecalStyle` in `decals.ts`.
    pub fn tint_rgb(self, kind: MarkKind) -> [f32; 3] {
        match (kind, self) {
            (MarkKind::Bullet, SurfaceMaterial::Metal) => [1.0, 1.0, 1.0],
            (MarkKind::Bullet, SurfaceMaterial::Wood) => [1.0, 1.0, 1.0],
            (MarkKind::Bullet, SurfaceMaterial::Glass) => [0.90, 0.97, 1.0],
            (MarkKind::Bullet, SurfaceMaterial::Concrete) => [0.847, 0.835, 0.808],
            (MarkKind::Bullet, SurfaceMaterial::Default) => [1.0, 1.0, 1.0],
            (MarkKind::BlastScorch | MarkKind::BloodSpatter, _) => [1.0, 1.0, 1.0],
            (_, SurfaceMaterial::Concrete) => [0.847, 0.835, 0.808],
            (_, SurfaceMaterial::Metal) => [0.784, 0.824, 0.863],
            (_, SurfaceMaterial::Wood) => [0.831, 0.678, 0.510],
            (_, SurfaceMaterial::Glass) => [0.863, 0.957, 1.0],
            (_, SurfaceMaterial::Default) => [1.0, 1.0, 1.0],
        }
    }

    pub fn shader_mode(self, kind: MarkKind) -> f32 {
        match kind {
            MarkKind::KnifeSlash => DECAL_MODE_SLASH,
            MarkKind::KnifeStab => DECAL_MODE_STAB,
            MarkKind::BlastScorch => DECAL_MODE_SCORCH,
            MarkKind::BloodSpatter => DECAL_MODE_BLOOD,
            MarkKind::Bullet => match self {
                SurfaceMaterial::Metal => DECAL_MODE_METAL,
                SurfaceMaterial::Wood => DECAL_MODE_WOOD,
                SurfaceMaterial::Glass => DECAL_MODE_GLASS,
                SurfaceMaterial::Concrete | SurfaceMaterial::Default => DECAL_MODE_CONCRETE,
            },
        }
    }
}

/// Convert a 3D triangle material code (`world3d::material_kind_to_decal_code`)
/// into a `SurfaceMaterial`.
pub fn decal_code_to_material(code: u8) -> SurfaceMaterial {
    match code {
        1 => SurfaceMaterial::Metal,
        2 => SurfaceMaterial::Wood,
        3 => SurfaceMaterial::Glass,
        _ => SurfaceMaterial::Concrete,
    }
}

/// Identify the surface material from cube-grid cell texture IDs and hit face,
/// matching `surfaceMaterial` in `decals.ts`.
pub fn surface_material(world: &World, at: [f32; 3], face: i32) -> SurfaceMaterial {
    if face == FACE_NONE || face < 0 {
        return SurfaceMaterial::Default;
    }
    let cx = at[0].floor() as i32;
    let cy = at[1].floor() as i32;
    if cx < 0 || cy < 0 || cx >= world.ssize || cy >= world.ssize {
        return SurfaceMaterial::Concrete;
    }
    let idx = (cy * world.ssize + cx) as usize;
    let tex = if face == FACE_PZ {
        world.ftex.get(idx).copied().unwrap_or(0)
    } else if face == FACE_NZ {
        world.ctex.get(idx).copied().unwrap_or(0)
    } else {
        world.wtex.get(idx).copied().unwrap_or(0)
    };
    if matches!(tex, 3 | 21 | 58 | 89 | 131 | 150 | 233) {
        SurfaceMaterial::Metal
    } else if matches!(tex, 4 | 33 | 76 | 104 | 214) {
        SurfaceMaterial::Wood
    } else if tex == 199 {
        SurfaceMaterial::Glass
    } else {
        SurfaceMaterial::Concrete
    }
}

/// Snapped 3D surface impact point, unit normal (in cube coords), and material.
#[derive(Debug, Clone, Copy)]
pub struct ProjectedSurfaceHit {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub material: SurfaceMaterial,
}

/// Uniform 2D spatial index over a `World3D`'s structural collider triangles so
/// bullet and knife marks snap flush onto rendered GLB walls, crates, ramps, and doors.
pub struct DecalSurfaceGrid {
    vertices: Vec<[f32; 3]>,
    indices: Vec<[u32; 3]>,
    materials: Vec<u8>,
    min_x: f32,
    min_y: f32,
    cell_size: f32,
    cols: usize,
    rows: usize,
    cell_offsets: Vec<u32>,
    cell_tris: Vec<u32>,
}

impl DecalSurfaceGrid {
    pub fn from_world3d(w3d: &World3D) -> Self {
        let vertices: Vec<[f32; 3]> = w3d.col_vertices.iter().map(|p| [p.x, p.y, p.z]).collect();
        let indices = w3d.col_indices.clone();
        let materials = w3d.col_materials.clone();
        Self::build(vertices, indices, materials)
    }

    pub fn build(vertices: Vec<[f32; 3]>, indices: Vec<[u32; 3]>, materials: Vec<u8>) -> Self {
        let tri_count = indices.len();
        let cell_size = 4.0f32;
        if tri_count == 0 {
            return Self {
                vertices,
                indices,
                materials,
                min_x: 0.0,
                min_y: 0.0,
                cell_size,
                cols: 1,
                rows: 1,
                cell_offsets: vec![0, 0],
                cell_tris: Vec::new(),
            };
        }

        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;

        for (t, tri) in indices.iter().enumerate() {
            if materials.get(t).copied() == Some(255) {
                continue;
            }
            for &vi in tri {
                if let Some(v) = vertices.get(vi as usize) {
                    min_x = min_x.min(v[0]);
                    max_x = max_x.max(v[0]);
                    min_y = min_y.min(v[1]);
                    max_y = max_y.max(v[1]);
                }
            }
        }
        if !min_x.is_finite() {
            min_x = 0.0;
            min_y = 0.0;
            max_x = 4.0;
            max_y = 4.0;
        }

        let min_x = min_x - 0.5;
        let min_y = min_y - 0.5;
        let cols = (((max_x - min_x + 0.5) / cell_size).ceil() as usize).clamp(1, 96);
        let rows = (((max_y - min_y + 0.5) / cell_size).ceil() as usize).clamp(1, 96);
        let num_cells = cols * rows;
        let mut counts = vec![0u32; num_cells];

        let cell_range = |tri: &[u32; 3]| -> (usize, usize, usize, usize) {
            let v0 = vertices[tri[0] as usize];
            let v1 = vertices[tri[1] as usize];
            let v2 = vertices[tri[2] as usize];
            let lo_x = v0[0].min(v1[0]).min(v2[0]);
            let hi_x = v0[0].max(v1[0]).max(v2[0]);
            let lo_y = v0[1].min(v1[1]).min(v2[1]);
            let hi_y = v0[1].max(v1[1]).max(v2[1]);
            let c0 = (((lo_x - min_x) / cell_size).floor() as isize).clamp(0, cols as isize - 1)
                as usize;
            let c1 = (((hi_x - min_x) / cell_size).floor() as isize).clamp(0, cols as isize - 1)
                as usize;
            let r0 = (((lo_y - min_y) / cell_size).floor() as isize).clamp(0, rows as isize - 1)
                as usize;
            let r1 = (((hi_y - min_y) / cell_size).floor() as isize).clamp(0, rows as isize - 1)
                as usize;
            (c0, c1, r0, r1)
        };

        for (t, tri) in indices.iter().enumerate() {
            if materials.get(t).copied() == Some(255) {
                continue;
            }
            let (c0, c1, r0, r1) = cell_range(tri);
            for r in r0..=r1 {
                let row_base = r * cols;
                for c in c0..=c1 {
                    counts[row_base + c] += 1;
                }
            }
        }

        let mut cell_offsets = vec![0u32; num_cells + 1];
        for i in 0..num_cells {
            cell_offsets[i + 1] = cell_offsets[i] + counts[i];
        }
        let mut cell_tris = vec![0u32; cell_offsets[num_cells] as usize];
        let mut cursors = cell_offsets[..num_cells].to_vec();

        for (t, tri) in indices.iter().enumerate() {
            if materials.get(t).copied() == Some(255) {
                continue;
            }
            let (c0, c1, r0, r1) = cell_range(tri);
            for r in r0..=r1 {
                let row_base = r * cols;
                for c in c0..=c1 {
                    let cell = row_base + c;
                    let pos = cursors[cell] as usize;
                    cell_tris[pos] = t as u32;
                    cursors[cell] += 1;
                }
            }
        }

        Self {
            vertices,
            indices,
            materials,
            min_x,
            min_y,
            cell_size,
            cols,
            rows,
            cell_offsets,
            cell_tris,
        }
    }

    /// Snap a grid impact `(origin -> end, face)` onto the closest visible 3D mesh
    /// triangle within `±DECAL_SNAP_WINDOW` cubes of `end`.
    pub fn project(
        &self,
        origin: [f32; 3],
        end: [f32; 3],
        face: i32,
        fallback_material: SurfaceMaterial,
    ) -> Option<ProjectedSurfaceHit> {
        if face == FACE_NONE || face < 0 || (face as usize) >= FACE_NORMALS.len() {
            return None;
        }
        let wire_normal = FACE_NORMALS[face as usize];
        if self.indices.is_empty() {
            return Some(ProjectedSurfaceHit {
                position: end,
                normal: wire_normal,
                material: fallback_material,
            });
        }

        let dx = end[0] - origin[0];
        let dy = end[1] - origin[1];
        let dz = end[2] - origin[2];
        let dist = (dx * dx + dy * dy + dz * dz).sqrt();
        if dist < 1e-5 {
            return Some(ProjectedSurfaceHit {
                position: end,
                normal: wire_normal,
                material: fallback_material,
            });
        }

        let dir = [dx / dist, dy / dist, dz / dist];
        let t_min = (dist - DECAL_SNAP_WINDOW).max(0.0);
        let t_max = dist + DECAL_SNAP_WINDOW;

        let sx0 = origin[0] + dir[0] * t_min;
        let sy0 = origin[1] + dir[1] * t_min;
        let sx1 = origin[0] + dir[0] * t_max;
        let sy1 = origin[1] + dir[1] * t_max;

        let c0 = (((sx0.min(sx1) - 0.05 - self.min_x) / self.cell_size).floor() as isize)
            .clamp(0, self.cols as isize - 1) as usize;
        let c1 = (((sx0.max(sx1) + 0.05 - self.min_x) / self.cell_size).floor() as isize)
            .clamp(0, self.cols as isize - 1) as usize;
        let r0 = (((sy0.min(sy1) - 0.05 - self.min_y) / self.cell_size).floor() as isize)
            .clamp(0, self.rows as isize - 1) as usize;
        let r1 = (((sy0.max(sy1) + 0.05 - self.min_y) / self.cell_size).floor() as isize)
            .clamp(0, self.rows as isize - 1) as usize;

        let mut best_primary_t = f32::INFINITY;
        let mut best_primary_tri: Option<usize> = None;
        let mut best_primary_normal = wire_normal;

        let mut best_secondary_err = f32::INFINITY;
        let mut best_secondary_t = dist;
        let mut best_secondary_tri: Option<usize> = None;
        let mut best_secondary_normal = wire_normal;

        for r in r0..=r1 {
            let row_base = r * self.cols;
            for c in c0..=c1 {
                let cell = row_base + c;
                let start = self.cell_offsets[cell] as usize;
                let stop = self.cell_offsets[cell + 1] as usize;
                for &tri_u32 in &self.cell_tris[start..stop] {
                    let tri_idx = tri_u32 as usize;
                    let tri = self.indices[tri_idx];
                    let a = self.vertices[tri[0] as usize];
                    let b = self.vertices[tri[1] as usize];
                    let cv = self.vertices[tri[2] as usize];

                    let e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                    let e2 = [cv[0] - a[0], cv[1] - a[1], cv[2] - a[2]];

                    let pvec = [
                        dir[1] * e2[2] - dir[2] * e2[1],
                        dir[2] * e2[0] - dir[0] * e2[2],
                        dir[0] * e2[1] - dir[1] * e2[0],
                    ];
                    let det = e1[0] * pvec[0] + e1[1] * pvec[1] + e1[2] * pvec[2];
                    if det.abs() < 1e-7 {
                        continue;
                    }
                    let inv_det = 1.0 / det;
                    let tvec = [origin[0] - a[0], origin[1] - a[1], origin[2] - a[2]];
                    let u = (tvec[0] * pvec[0] + tvec[1] * pvec[1] + tvec[2] * pvec[2]) * inv_det;
                    if !(-1e-4..=1.0001).contains(&u) {
                        continue;
                    }
                    let qvec = [
                        tvec[1] * e1[2] - tvec[2] * e1[1],
                        tvec[2] * e1[0] - tvec[0] * e1[2],
                        tvec[0] * e1[1] - tvec[1] * e1[0],
                    ];
                    let v = (dir[0] * qvec[0] + dir[1] * qvec[1] + dir[2] * qvec[2]) * inv_det;
                    if v < -1e-4 || u + v > 1.0001 {
                        continue;
                    }
                    let t = (e2[0] * qvec[0] + e2[1] * qvec[1] + e2[2] * qvec[2]) * inv_det;
                    if t < t_min || t > t_max {
                        continue;
                    }

                    let mut n = [
                        e1[1] * e2[2] - e1[2] * e2[1],
                        e1[2] * e2[0] - e1[0] * e2[2],
                        e1[0] * e2[1] - e1[1] * e2[0],
                    ];
                    let n_len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
                    if n_len < 1e-7 {
                        continue;
                    }
                    n[0] /= n_len;
                    n[1] /= n_len;
                    n[2] /= n_len;

                    let mut cos_inc = -(n[0] * dir[0] + n[1] * dir[1] + n[2] * dir[2]);
                    if cos_inc < 0.0 {
                        n = [-n[0], -n[1], -n[2]];
                        cos_inc = -cos_inc;
                    }
                    if cos_inc < 0.08 {
                        continue;
                    }

                    let wire_align =
                        n[0] * wire_normal[0] + n[1] * wire_normal[1] + n[2] * wire_normal[2];
                    if wire_align >= 0.12 {
                        if t < best_primary_t {
                            best_primary_t = t;
                            best_primary_tri = Some(tri_idx);
                            best_primary_normal = n;
                        }
                    } else {
                        let err = (t - dist).abs();
                        if err <= 0.45 && err < best_secondary_err {
                            best_secondary_err = err;
                            best_secondary_t = t;
                            best_secondary_tri = Some(tri_idx);
                            best_secondary_normal = n;
                        }
                    }
                }
            }
        }

        let (chosen_tri, chosen_t, chosen_normal) = if let Some(tri) = best_primary_tri {
            (tri, best_primary_t, best_primary_normal)
        } else if let Some(tri) = best_secondary_tri {
            (tri, best_secondary_t, best_secondary_normal)
        } else {
            return Some(ProjectedSurfaceHit {
                position: end,
                normal: wire_normal,
                material: fallback_material,
            });
        };

        let material = self
            .materials
            .get(chosen_tri)
            .copied()
            .map(decal_code_to_material)
            .unwrap_or(fallback_material);

        Some(ProjectedSurfaceHit {
            position: [
                origin[0] + dir[0] * chosen_t,
                origin[1] + dir[1] * chosen_t,
                origin[2] + dir[2] * chosen_t,
            ],
            normal: chosen_normal,
            material,
        })
    }
}

/// Resolve a surface impact against an optional `DecalSurfaceGrid`, falling back
/// to the cube-grid face normal and `surface_material`.
pub fn resolve_surface_impact(
    grid: Option<&DecalSurfaceGrid>,
    world: &World,
    origin: [f32; 3],
    end: [f32; 3],
    face: i32,
) -> Option<ProjectedSurfaceHit> {
    if face == FACE_NONE || face < 0 || (face as usize) >= FACE_NORMALS.len() {
        return None;
    }
    let fallback = surface_material(world, end, face);
    if let Some(g) = grid {
        g.project(origin, end, face, fallback)
    } else {
        Some(ProjectedSurfaceHit {
            position: end,
            normal: FACE_NORMALS[face as usize],
            material: fallback,
        })
    }
}

fn mark_seed(at: [f32; 3], slot: usize) -> f32 {
    let n = (at[0] * 127.1 + at[1] * 311.7 + at[2] * 74.7 + slot as f32 * 19.31).sin() * 43758.5453;
    n - n.floor()
}

/// One impact, in cube coordinates.
#[derive(Debug, Clone, Copy)]
struct Mark {
    at: [f32; 3],
    normal: [f32; 3],
    age: f32,
    live: bool,
    kind: MarkKind,
    material: SurfaceMaterial,
    rotation: f32,
    seed: f32,
    scale: f32,
    color: [f32; 3],
}

impl Default for Mark {
    fn default() -> Mark {
        Mark {
            at: [0.0; 3],
            normal: [1.0, 0.0, 0.0],
            age: 0.0,
            live: false,
            kind: MarkKind::Bullet,
            material: SurfaceMaterial::Default,
            rotation: 0.0,
            seed: 0.0,
            scale: 1.0,
            color: MARK_COLOR,
        }
    }
}

/// How opaque a mark is, `age` seconds after it was made.
pub fn decal_opacity(age: f32) -> f32 {
    if age <= DECAL_LIFE - DECAL_FADE {
        1.0
    } else if age >= DECAL_LIFE {
        0.0
    } else {
        (DECAL_LIFE - age) / DECAL_FADE
    }
}

/// A fixed ring of marks. Nothing is allocated per shot and the cap holds by
/// construction rather than by a trim that has to run after every push.
pub struct DecalPool {
    marks: [Mark; MAX_MARKS],
    next: usize,
}

impl Default for DecalPool {
    fn default() -> DecalPool {
        DecalPool {
            marks: [Mark::default(); MAX_MARKS],
            next: 0,
        }
    }
}

impl DecalPool {
    /// Record one standard bullet impact using an axis face index.
    pub fn mark(&mut self, at: [f32; 3], face: i32) {
        self.mark_kind(at, face, MarkKind::Bullet, 0.0, MARK_COLOR);
    }

    /// Record an impact with specific kind, rotation, and color on an axis face.
    pub fn mark_kind(
        &mut self,
        at: [f32; 3],
        face: i32,
        kind: MarkKind,
        rotation: f32,
        color: [f32; 3],
    ) {
        if face == FACE_NONE || face < 0 || face as usize >= FACE_NORMALS.len() {
            return;
        }
        let slot = self.next;
        let seed = mark_seed(at, slot);
        let rot = if kind == MarkKind::KnifeSlash {
            rotation
        } else {
            seed * std::f32::consts::TAU
        };
        self.marks[slot] = Mark {
            at,
            normal: FACE_NORMALS[face as usize],
            age: 0.0,
            live: true,
            kind,
            material: SurfaceMaterial::Concrete,
            rotation: rot,
            seed,
            scale: 1.0,
            color,
        };
        self.next = (slot + 1) % MAX_MARKS;
    }

    /// Record a 3D surface-snapped Counter-Strike decal with arbitrary 3D normal and material.
    pub fn mark_surface(
        &mut self,
        hit: ProjectedSurfaceHit,
        face: i32,
        kind: MarkKind,
        slash_angle: f32,
    ) {
        self.mark_surface_scaled(hit, face, kind, slash_angle, 1.0);
    }

    /// Record a 3D surface-snapped decal with an explicit calibre / blast size multiplier.
    pub fn mark_surface_scaled(
        &mut self,
        hit: ProjectedSurfaceHit,
        face: i32,
        kind: MarkKind,
        slash_angle: f32,
        scale: f32,
    ) {
        if face == FACE_NONE || face < 0 || face as usize >= FACE_NORMALS.len() {
            return;
        }
        let slot = self.next;
        let seed = mark_seed(hit.position, slot);
        let rotation = if kind == MarkKind::KnifeSlash {
            slash_angle
        } else {
            seed * std::f32::consts::TAU
        };
        self.marks[slot] = Mark {
            at: hit.position,
            normal: hit.normal,
            age: 0.0,
            live: true,
            kind,
            material: hit.material,
            rotation,
            seed,
            scale,
            color: hit.material.tint_rgb(kind),
        };
        self.next = (slot + 1) % MAX_MARKS;
    }

    /// Every pellet of one shot, skipping the ones that found no surface.
    pub fn shot(&mut self, ends: &[[f32; 3]], faces: &[i32]) {
        for (i, end) in ends.iter().enumerate() {
            self.mark(*end, faces.get(i).copied().unwrap_or(FACE_NONE));
        }
    }

    /// Age every live mark, retiring the ones that have faded out.
    pub fn update(&mut self, dt: f32) {
        for mark in self.marks.iter_mut() {
            if !mark.live {
                continue;
            }
            mark.age += dt;
            if mark.age >= DECAL_LIFE {
                mark.live = false;
            }
        }
    }

    /// Forget everything (on map change or new round start).
    pub fn clear(&mut self) {
        self.marks = [Mark::default(); MAX_MARKS];
        self.next = 0;
    }

    /// How many marks are currently on the world.
    pub fn len(&self) -> usize {
        self.marks.iter().filter(|m| m.live).count()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Emit textured/procedural Counter-Strike decal vertices for `fs_volume`:
    /// `push(render_position, [local_u, local_v, seed], [r, g, b, alpha], shader_mode)`.
    pub fn vertices(&self, mut push: impl FnMut([f32; 3], [f32; 3], [f32; 4], f32)) {
        for mark in self.marks.iter() {
            if !mark.live {
                continue;
            }
            let alpha = decal_opacity(mark.age);
            if alpha <= 0.0 {
                continue;
            }
            let n = mark.normal;
            let (u, v) = basis(n);
            let cos_r = mark.rotation.cos();
            let sin_r = mark.rotation.sin();
            let u_rot = [
                u[0] * cos_r - v[0] * sin_r,
                u[1] * cos_r - v[1] * sin_r,
                u[2] * cos_r - v[2] * sin_r,
            ];
            let v_rot = [
                u[0] * sin_r + v[0] * cos_r,
                u[1] * sin_r + v[1] * cos_r,
                u[2] * sin_r + v[2] * cos_r,
            ];

            let (hw, hl) = match mark.kind {
                MarkKind::KnifeSlash => (
                    DECAL_SIZE * 0.225 * mark.scale,
                    DECAL_SIZE * 0.75 * mark.scale,
                ),
                MarkKind::KnifeStab => (
                    DECAL_SIZE * 0.375 * mark.scale,
                    DECAL_SIZE * 0.375 * mark.scale,
                ),
                MarkKind::BlastScorch => {
                    let h = DECAL_SIZE * 3.75 * mark.scale * (0.9 + mark.seed * 0.2);
                    (h, h)
                }
                MarkKind::BloodSpatter => {
                    let h = DECAL_SIZE * 1.2 * mark.scale * (0.85 + mark.seed * 0.3);
                    (h, h)
                }
                MarkKind::Bullet => {
                    let h = DECAL_SIZE * 0.5 * mark.scale * (0.92 + mark.seed * 0.16);
                    (h, h)
                }
            };

            let centre = [
                mark.at[0] + n[0] * DECAL_LIFT,
                mark.at[1] + n[1] * DECAL_LIFT,
                mark.at[2] + n[2] * DECAL_LIFT,
            ];
            let corner = |su: f32, sv: f32| {
                let p = [
                    centre[0] + u_rot[0] * su * hw + v_rot[0] * sv * hl,
                    centre[1] + u_rot[1] * su * hw + v_rot[1] * sv * hl,
                    centre[2] + u_rot[2] * su * hw + v_rot[2] * sv * hl,
                ];
                ([p[0], p[2], p[1]], [su, sv, mark.seed])
            };

            let c0 = corner(-1.0, -1.0);
            let c1 = corner(1.0, -1.0);
            let c2 = corner(1.0, 1.0);
            let c3 = corner(-1.0, 1.0);

            let tint = mark.material.tint_rgb(mark.kind);
            let rgba = [tint[0], tint[1], tint[2], alpha];
            let mode = mark.material.shader_mode(mark.kind);

            for (pos, uv_seed) in [c0, c1, c2, c0, c2, c3] {
                push(pos, uv_seed, rgba, mode);
            }
        }
    }

    /// Two triangles per mark, lifted off their surface and squared to it.
    ///
    /// Preserved for headless geometry unit tests (`(position, color, alpha)`).
    pub fn quads(&self, mut push: impl FnMut([f32; 3], [f32; 3], f32)) {
        for mark in self.marks.iter() {
            if !mark.live {
                continue;
            }
            let alpha = decal_opacity(mark.age);
            if alpha <= 0.0 {
                continue;
            }
            let n = mark.normal;
            let (u, v) = basis(n);
            let centre = [
                mark.at[0] + n[0] * DECAL_LIFT,
                mark.at[1] + n[1] * DECAL_LIFT,
                mark.at[2] + n[2] * DECAL_LIFT,
            ];

            let (a, b, c, d) = match mark.kind {
                MarkKind::KnifeSlash => {
                    let cos_r = mark.rotation.cos();
                    let sin_r = mark.rotation.sin();
                    let u_rot = [
                        u[0] * cos_r - v[0] * sin_r,
                        u[1] * cos_r - v[1] * sin_r,
                        u[2] * cos_r - v[2] * sin_r,
                    ];
                    let v_rot = [
                        u[0] * sin_r + v[0] * cos_r,
                        u[1] * sin_r + v[1] * cos_r,
                        u[2] * sin_r + v[2] * cos_r,
                    ];
                    let hw = DECAL_SIZE * 0.225;
                    let hl = DECAL_SIZE * 0.75;
                    let corner = |su: f32, sv: f32| {
                        [
                            centre[0] + u_rot[0] * su * hw + v_rot[0] * sv * hl,
                            centre[1] + u_rot[1] * su * hw + v_rot[1] * sv * hl,
                            centre[2] + u_rot[2] * su * hw + v_rot[2] * sv * hl,
                        ]
                    };
                    (
                        corner(-1.0, -1.0),
                        corner(1.0, -1.0),
                        corner(1.0, 1.0),
                        corner(-1.0, 1.0),
                    )
                }
                MarkKind::KnifeStab => {
                    let h = DECAL_SIZE * 0.375;
                    let corner = |su: f32, sv: f32| {
                        [
                            centre[0] + u[0] * su * h + v[0] * sv * h,
                            centre[1] + u[1] * su * h + v[1] * sv * h,
                            centre[2] + u[2] * su * h + v[2] * sv * h,
                        ]
                    };
                    (
                        corner(-1.0, 0.0),
                        corner(0.0, -1.0),
                        corner(1.0, 0.0),
                        corner(0.0, 1.0),
                    )
                }
                MarkKind::BlastScorch => {
                    let h = DECAL_SIZE * 3.75 * mark.scale;
                    let corner = |su: f32, sv: f32| {
                        [
                            centre[0] + u[0] * su * h + v[0] * sv * h,
                            centre[1] + u[1] * su * h + v[1] * sv * h,
                            centre[2] + u[2] * su * h + v[2] * sv * h,
                        ]
                    };
                    (
                        corner(-1.0, -1.0),
                        corner(1.0, -1.0),
                        corner(1.0, 1.0),
                        corner(-1.0, 1.0),
                    )
                }
                MarkKind::BloodSpatter => {
                    let h = DECAL_SIZE * 1.2 * mark.scale;
                    let corner = |su: f32, sv: f32| {
                        [
                            centre[0] + u[0] * su * h + v[0] * sv * h,
                            centre[1] + u[1] * su * h + v[1] * sv * h,
                            centre[2] + u[2] * su * h + v[2] * sv * h,
                        ]
                    };
                    (
                        corner(-1.0, -1.0),
                        corner(1.0, -1.0),
                        corner(1.0, 1.0),
                        corner(-1.0, 1.0),
                    )
                }
                MarkKind::Bullet => {
                    let h = DECAL_SIZE * 0.5;
                    let corner = |su: f32, sv: f32| {
                        [
                            centre[0] + u[0] * su * h + v[0] * sv * h,
                            centre[1] + u[1] * su * h + v[1] * sv * h,
                            centre[2] + u[2] * su * h + v[2] * sv * h,
                        ]
                    };
                    (
                        corner(-1.0, -1.0),
                        corner(1.0, -1.0),
                        corner(1.0, 1.0),
                        corner(-1.0, 1.0),
                    )
                }
            };
            for p in [a, b, c, a, c, d] {
                push([p[0], p[2], p[1]], mark.color, alpha);
            }
        }
    }
}

/// Two unit vectors spanning the tangent plane perpendicular to `n`.
///
/// Exact on the six cardinal grid faces, and constructs a clean orthonormal
/// basis via cross product on angled 3D GLB walls, stairs, ramps, and crates.
fn basis(n: [f32; 3]) -> ([f32; 3], [f32; 3]) {
    if n[0].abs() > 0.9999 {
        return ([0.0, 1.0, 0.0], [0.0, 0.0, 1.0]);
    }
    if n[1].abs() > 0.9999 {
        return ([1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
    }
    if n[2].abs() > 0.9999 {
        return ([1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
    }
    let up = if n[2].abs() < 0.9 {
        [0.0, 0.0, 1.0]
    } else {
        [1.0, 0.0, 0.0]
    };
    let ux = up[1] * n[2] - up[2] * n[1];
    let uy = up[2] * n[0] - up[0] * n[2];
    let uz = up[0] * n[1] - up[1] * n[0];
    let u_len = (ux * ux + uy * uy + uz * uz).sqrt().max(1e-6);
    let u = [ux / u_len, uy / u_len, uz / u_len];
    let v = [
        n[1] * u[2] - n[2] * u[1],
        n[2] * u[0] - n[0] * u[2],
        n[0] * u[1] - n[1] * u[0],
    ];
    (u, v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trace::{FACE_NX, FACE_PX, FACE_PZ};

    #[test]
    fn a_body_hit_leaves_no_mark() {
        let mut pool = DecalPool::default();
        pool.mark([1.0, 2.0, 3.0], FACE_NONE);
        assert!(pool.is_empty());
    }

    #[test]
    fn an_out_of_range_face_is_refused_rather_than_indexed() {
        let mut pool = DecalPool::default();
        pool.mark([0.0; 3], 99);
        pool.mark([0.0; 3], -7);
        assert!(pool.is_empty());
    }

    #[test]
    fn a_shot_with_no_faces_marks_nothing() {
        let mut pool = DecalPool::default();
        pool.shot(&[[1.0, 1.0, 1.0], [2.0, 2.0, 2.0]], &[]);
        assert!(pool.is_empty());
    }

    #[test]
    fn each_pellet_gets_its_own_face() {
        let mut pool = DecalPool::default();
        pool.shot(
            &[[1.0, 0.0, 0.0], [2.0, 0.0, 0.0], [3.0, 0.0, 0.0]],
            &[FACE_NX, FACE_NONE, FACE_PZ],
        );
        assert_eq!(pool.len(), 2);
    }

    #[test]
    fn the_ring_retires_the_oldest_rather_than_growing() {
        let mut pool = DecalPool::default();
        for i in 0..MAX_MARKS * 3 {
            pool.mark([i as f32, 0.0, 0.0], FACE_NX);
        }
        assert_eq!(pool.len(), MAX_MARKS);
    }

    #[test]
    fn a_mark_stays_legible_and_then_goes() {
        assert_eq!(decal_opacity(0.0), 1.0);
        assert_eq!(decal_opacity(DECAL_LIFE - DECAL_FADE), 1.0);
        assert!((decal_opacity(DECAL_LIFE - DECAL_FADE * 0.5) - 0.5).abs() < 1e-5);
        assert_eq!(decal_opacity(DECAL_LIFE), 0.0);

        let mut pool = DecalPool::default();
        pool.mark([0.0; 3], FACE_NX);
        pool.update(DECAL_LIFE + 0.1);
        assert!(pool.is_empty());
    }

    #[test]
    fn a_mark_comes_out_in_render_coordinates() {
        let mut pool = DecalPool::default();
        pool.mark([10.0, 20.0, 30.0], FACE_PZ);
        let mut out = Vec::new();
        pool.quads(|p, _, _| out.push(p));
        assert_eq!(out.len(), 6);
        for p in out {
            assert!((p[0] - 10.0).abs() <= DECAL_SIZE, "x moved: {p:?}");
            assert!((p[1] - (30.0 + DECAL_LIFT)).abs() < 1e-4, "height: {p:?}");
            assert!((p[2] - 20.0).abs() <= DECAL_SIZE, "depth: {p:?}");
        }
    }

    #[test]
    fn a_mark_is_lifted_off_its_own_surface() {
        let mut pool = DecalPool::default();
        pool.mark([5.0, 5.0, 0.0], FACE_PZ);
        let mut heights = Vec::new();
        pool.quads(|p, _, _| heights.push(p[1]));
        assert_eq!(heights.len(), 6);
        for z in heights {
            assert!((z - DECAL_LIFT).abs() < 1e-6, "mark sat at {z}");
        }
    }

    #[test]
    fn a_mark_lies_flat_in_its_own_face() {
        let mut pool = DecalPool::default();
        pool.mark([5.0, 5.0, 3.0], FACE_NX);
        let mut xs = Vec::new();
        pool.quads(|p, _, _| xs.push(p[0]));
        let lo = xs.iter().copied().fold(f32::MAX, f32::min);
        let hi = xs.iter().copied().fold(f32::MIN, f32::max);
        assert!((hi - lo).abs() < 1e-6, "the mark has depth: {lo} to {hi}");
    }

    #[test]
    fn a_mark_is_the_size_it_says_it_is() {
        let mut pool = DecalPool::default();
        pool.mark([5.0, 5.0, 0.0], FACE_PZ);
        let mut xs = Vec::new();
        pool.quads(|p, _, _| xs.push(p[0]));
        let lo = xs.iter().copied().fold(f32::MAX, f32::min);
        let hi = xs.iter().copied().fold(f32::MIN, f32::max);
        assert!((hi - lo - DECAL_SIZE).abs() < 1e-6);
    }

    #[test]
    fn a_knife_slash_and_stab_produce_geometry() {
        let mut pool = DecalPool::default();
        pool.mark_kind(
            [5.0, 5.0, 1.0],
            FACE_PX,
            MarkKind::KnifeSlash,
            0.785,
            [0.8, 0.8, 0.8],
        );
        pool.mark_kind(
            [5.0, 5.0, 2.0],
            FACE_PX,
            MarkKind::KnifeStab,
            0.0,
            [0.5, 0.5, 0.5],
        );
        assert_eq!(pool.len(), 2);
        let mut count = 0;
        pool.quads(|_, _, _| count += 1);
        assert_eq!(count, 12);
    }

    #[test]
    fn a_new_map_forgets_the_last_one() {
        let mut pool = DecalPool::default();
        pool.mark([0.0; 3], FACE_NX);
        pool.clear();
        assert!(pool.is_empty());
    }

    #[test]
    fn surface_grid_snaps_onto_angled_3d_crate_and_skips_invisible_clips() {
        // Invisible clip wall at x=9.5 (code 255) in front of a 45° wooden crate face (code 2).
        let vertices = vec![
            // Invisible clip at x=9.5
            [9.5, 4.0, 0.0],
            [9.5, 6.0, 0.0],
            [9.5, 6.0, 4.0],
            [9.5, 4.0, 4.0],
            // Angled wooden crate face from (9.7, 4.0) to (10.3, 6.0)
            [9.7, 4.0, 0.0],
            [10.3, 6.0, 0.0],
            [10.3, 6.0, 4.0],
            [9.7, 4.0, 4.0],
        ];
        let indices = vec![[0, 1, 2], [0, 2, 3], [4, 5, 6], [4, 6, 7]];
        let materials = vec![255, 255, 2, 2];
        let grid = DecalSurfaceGrid::build(vertices, indices, materials);
        let hit = grid
            .project(
                [5.0, 5.0, 2.0],
                [10.0, 5.0, 2.0],
                FACE_NX,
                SurfaceMaterial::Concrete,
            )
            .expect("projected hit");
        assert_eq!(hit.material, SurfaceMaterial::Wood);
        assert!((hit.position[0] - 10.0).abs() < 1e-4);
        // Normal points back toward shooter (-x, +y) for the 45° crate face, not axis (-1, 0, 0).
        assert!(hit.normal[0] < -0.9);
        assert!(hit.normal[1].abs() > 0.25);
    }
}
