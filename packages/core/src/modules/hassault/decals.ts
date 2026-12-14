/**
 * Bullet marks: where the shots went, still there when you look back.
 *
 * The world used to keep no memory of being shot at. A tracer for 75ms, a blob
 * at the endpoint for 300ms, and then nothing — so a firefight left a room
 * looking exactly as it had before it, and a player had no way to see their own
 * spray on a wall. Since the spray is now a *learnable pattern*
 * (`weapons.py`'s `spray`), the marks are not decoration: they are how you read
 * the pattern you are supposed to be learning.
 *
 * ## Wire face + 3D GLB surface snapping
 *
 * `weapons.raycast_world_face` on the server walks the 1×1 integer cube grid
 * and puts one face index per pellet into the `shot` fx (`FACE_NONE` on a body
 * hit or range timeout). On pure cube maps, `FACE_NORMALS[face]` is already the
 * exact surface normal. On modelled `.glb` maps (`World3D`), the baked integer
 * grid can sit up to 0.5–0.75 cubes off the rendered 3D mesh and cannot express
 * angled walls, stairs, ramps, or per-prop materials (wooden crates, steel
 * containers, bulletproof glass). `DecalSurfaceGrid` casts a short bounded ray
 * segment around the server hit against the map's collidable 3D triangles so
 * every bullet hole snaps flush onto the visible 3D mesh with its true 3D
 * normal and material.
 *
 * ## A ring buffer, not a list
 *
 * `DECAL_MAX` instances are allocated once in a single `InstancedMesh` and
 * reused in order. Nothing is created or destroyed per shot, and the cap holds
 * *by construction*.
 *
 * Takes `three` as a parameter rather than importing it, like `effects.ts` and
 * `viewmodel.ts`, so the lazy-load stays in one place.
 */
import type * as THREE from 'three';

import { FACE_NONE, FACE_NZ, FACE_PZ } from './trace';
import type { CollisionGeometry } from './world3d';

/** How many marks the world remembers. */
export const DECAL_MAX = 256;
/** How long one mark lasts before it starts fading, in seconds. */
export const DECAL_LIFE = 60;
/** How long the fade at the end of that life takes. */
export const DECAL_FADE = 6;
/**
 * How far off the surface a mark sits, in cube units.
 *
 * A decal coplanar with the wall it is on z-fights, which reads as flicker
 * rather than as a bug. Lifted along the surface normal by well under a
 * centimetre of world scale — `polygonOffset` does most of the work and this
 * covers the grazing angles where it does not.
 */
export const DECAL_LIFT = 0.012;
/** The mark's width, in cube units. A cube is roughly 36cm, so this is ~10cm (legible across Mid/A-Long). */
export const DECAL_SIZE = 0.28;
/** Half-window around the grid hit (in cubes) searched when snapping onto a 3D GLB mesh. */
export const DECAL_SNAP_WINDOW = 1.35;

export type DecalKind = 'bullet' | 'knife_slash' | 'knife_stab' | 'blast_scorch' | 'blood_spatter';

export type DecalAtlasKey =
  | DecalKind
  | 'bullet_metal'
  | 'bullet_wood'
  | 'bullet_glass';

/** Per-calibre bullet hole size multiplier so heavy rounds read heavier than 9mm/buckshot. */
export function calibreScale(weaponId: string | undefined): number {
  switch (weaponId) {
    case 'sniper':
    case 'scout':
    case 'hand_cannon':
      return 1.3;
    case 'assault':
    case 'raider':
    case 'lancer':
    case 'lancer_s':
      return 1.05;
    case 'shotgun':
    case 'breacher':
      return 0.78;
    default:
      return 0.92;
  }
}

/**
 * The six faces as unit vectors, in **cube** coordinates.
 *
 * Indexed by the face on the wire, and mirroring `weapons.FACE_NORMALS` on the
 * server and `FACE_NORMALS` in `decals.rs`. Pinned by `browser_parity.rs`.
 */
export const FACE_NORMALS: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export type SurfaceMaterial = 'concrete' | 'metal' | 'wood' | 'glass' | 'default';

export const MATERIAL_TINTS: Record<SurfaceMaterial, number> = {
  concrete: 0xd8d5ce,
  metal: 0xc8d2dc,
  wood: 0xd4ad82,
  glass: 0xdcf4ff,
  default: 0xffffff,
};

/**
 * Convert a 3D triangle material code (`world3d.ts` `surfaceKindToDecalCode`)
 * into a `SurfaceMaterial`.
 */
export function decalCodeToMaterial(code: number): SurfaceMaterial {
  if (code === 1) return 'metal';
  if (code === 2) return 'wood';
  if (code === 3) return 'glass';
  return 'concrete';
}

/**
 * Identify the surface material from cell texture coordinates and hit face.
 */
export function surfaceMaterial(
  world:
    | {
        ssize: number;
        wtex: Uint8Array;
        ftex: Uint8Array;
        ctex: Uint8Array;
        utex?: Uint8Array;
      }
    | null
    | undefined,
  at: [number, number, number],
  face: number,
): SurfaceMaterial {
  if (!world || face === FACE_NONE || face < 0) return 'default';
  const cx = Math.floor(at[0]);
  const cy = Math.floor(at[1]);
  if (cx < 0 || cy < 0 || cx >= world.ssize || cy >= world.ssize) return 'concrete';
  const idx = cy * world.ssize + cx;
  let tex = 0;
  if (face === FACE_PZ) {
    tex = world.ftex[idx] ?? 0;
  } else if (face === FACE_NZ) {
    tex = world.ctex[idx] ?? 0;
  } else {
    tex = world.wtex[idx] ?? 0;
  }

  // Metal: 3 (Default Floor plate), 21 (Steel Deck), 58 (Grated Floor), 89 (Rusted Plate), 131 (Bulkhead), 150 (Catwalk), 233 (Vent)
  if (
    tex === 3 ||
    tex === 21 ||
    tex === 58 ||
    tex === 89 ||
    tex === 131 ||
    tex === 150 ||
    tex === 233
  ) {
    return 'metal';
  }
  // Wood / Composite Panels: 4 (Default Ceiling panel), 33 (Ceiling Panel), 76 (Painted Block), 104 (Tile), 214 (Hazard Stripe)
  if (tex === 4 || tex === 33 || tex === 76 || tex === 104 || tex === 214) {
    return 'wood';
  }
  // Glass: 199 (Glass Panel)
  if (tex === 199) {
    return 'glass';
  }
  // Concrete / Stone: 2, 6, 12, 47, 178
  return 'concrete';
}

export interface ProjectedSurfaceHit {
  position: [number, number, number];
  normal: [number, number, number];
  material: SurfaceMaterial;
}

/**
 * Uniform 2D spatial index over a 3D map's structural collider triangles, built
 * once per map load so bullet and knife impacts snap onto the exact rendered
 * GLB surface position, 3D triangle normal, and surface material.
 */
export class DecalSurfaceGrid {
  private readonly vertices: Float32Array;
  private readonly indices: Uint32Array;
  private readonly materials: Uint8Array | undefined;
  private readonly triCount: number;
  private readonly minX: number;
  private readonly minY: number;
  private readonly cellSize = 4.0;
  private readonly cols: number;
  private readonly rows: number;
  private readonly cellOffsets: Uint32Array;
  private readonly cellTris: Uint32Array;
  private readonly seenStamp: Uint32Array;
  private stamp = 1;

  constructor(collision: CollisionGeometry) {
    this.vertices = collision.vertices;
    this.indices = collision.indices;
    this.materials = collision.materials;
    this.triCount = Math.min(collision.triangles, Math.floor(collision.indices.length / 3));

    if (this.triCount <= 0) {
      this.minX = 0;
      this.minY = 0;
      this.cols = 1;
      this.rows = 1;
      this.cellOffsets = new Uint32Array(2);
      this.cellTris = new Uint32Array(0);
      this.seenStamp = new Uint32Array(0);
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const verts = this.vertices;
    const idxs = this.indices;
    const mats = this.materials;

    for (let t = 0; t < this.triCount; t++) {
      if (mats && mats[t] === 255) continue;
      const i0 = idxs[t * 3]! * 3;
      const i1 = idxs[t * 3 + 1]! * 3;
      const i2 = idxs[t * 3 + 2]! * 3;
      const x0 = verts[i0]!,
        y0 = verts[i0 + 1]!;
      const x1 = verts[i1]!,
        y1 = verts[i1 + 1]!;
      const x2 = verts[i2]!,
        y2 = verts[i2 + 1]!;
      if (x0 < minX) minX = x0;
      if (x1 < minX) minX = x1;
      if (x2 < minX) minX = x2;
      if (x0 > maxX) maxX = x0;
      if (x1 > maxX) maxX = x1;
      if (x2 > maxX) maxX = x2;
      if (y0 < minY) minY = y0;
      if (y1 < minY) minY = y1;
      if (y2 < minY) minY = y2;
      if (y0 > maxY) maxY = y0;
      if (y1 > maxY) maxY = y1;
      if (y2 > maxY) maxY = y2;
    }

    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 4;
      maxY = 4;
    }

    this.minX = minX - 0.5;
    this.minY = minY - 0.5;
    this.cols = Math.max(1, Math.min(96, Math.ceil((maxX - this.minX + 0.5) / this.cellSize)));
    this.rows = Math.max(1, Math.min(96, Math.ceil((maxY - this.minY + 0.5) / this.cellSize)));
    const numCells = this.cols * this.rows;
    const counts = new Uint32Array(numCells);

    const cellRange = (t: number): [number, number, number, number] => {
      const i0 = idxs[t * 3]! * 3;
      const i1 = idxs[t * 3 + 1]! * 3;
      const i2 = idxs[t * 3 + 2]! * 3;
      const loX = Math.min(verts[i0]!, verts[i1]!, verts[i2]!);
      const hiX = Math.max(verts[i0]!, verts[i1]!, verts[i2]!);
      const loY = Math.min(verts[i0 + 1]!, verts[i1 + 1]!, verts[i2 + 1]!);
      const hiY = Math.max(verts[i0 + 1]!, verts[i1 + 1]!, verts[i2 + 1]!);
      const c0 = Math.max(0, Math.min(this.cols - 1, Math.floor((loX - this.minX) / this.cellSize)));
      const c1 = Math.max(0, Math.min(this.cols - 1, Math.floor((hiX - this.minX) / this.cellSize)));
      const r0 = Math.max(0, Math.min(this.rows - 1, Math.floor((loY - this.minY) / this.cellSize)));
      const r1 = Math.max(0, Math.min(this.rows - 1, Math.floor((hiY - this.minY) / this.cellSize)));
      return [c0, c1, r0, r1];
    };

    for (let t = 0; t < this.triCount; t++) {
      if (mats && mats[t] === 255) continue;
      const [c0, c1, r0, r1] = cellRange(t);
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * this.cols;
        for (let c = c0; c <= c1; c++) {
          counts[rowBase + c]!++;
        }
      }
    }

    this.cellOffsets = new Uint32Array(numCells + 1);
    for (let i = 0; i < numCells; i++) {
      this.cellOffsets[i + 1] = this.cellOffsets[i]! + counts[i]!;
    }
    this.cellTris = new Uint32Array(this.cellOffsets[numCells]!);
    const cursors = new Uint32Array(this.cellOffsets.subarray(0, numCells));

    for (let t = 0; t < this.triCount; t++) {
      if (mats && mats[t] === 255) continue;
      const [c0, c1, r0, r1] = cellRange(t);
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * this.cols;
        for (let c = c0; c <= c1; c++) {
          const cell = rowBase + c;
          const pos = cursors[cell]!;
          this.cellTris[pos] = t;
          cursors[cell] = pos + 1;
        }
      }
    }

    this.seenStamp = new Uint32Array(this.triCount);
  }

  /**
   * Snap a grid impact `(origin -> end, face)` onto the closest visible 3D mesh
   * triangle within `±DECAL_SNAP_WINDOW` cubes of `end`.
   */
  project(
    origin: [number, number, number],
    end: [number, number, number],
    face: number,
    fallbackMaterial: SurfaceMaterial = 'concrete',
  ): ProjectedSurfaceHit | null {
    if (face === FACE_NONE || face < 0 || face >= FACE_NORMALS.length) return null;
    const wireNormal = FACE_NORMALS[face]!;
    if (this.triCount <= 0) {
      return { position: end, normal: wireNormal, material: fallbackMaterial };
    }

    const dx = end[0] - origin[0];
    const dy = end[1] - origin[1];
    const dz = end[2] - origin[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-5) {
      return { position: end, normal: wireNormal, material: fallbackMaterial };
    }

    const dirX = dx / dist;
    const dirY = dy / dist;
    const dirZ = dz / dist;
    const tMin = Math.max(0, dist - DECAL_SNAP_WINDOW);
    const tMax = dist + DECAL_SNAP_WINDOW;

    const sx0 = origin[0] + dirX * tMin;
    const sy0 = origin[1] + dirY * tMin;
    const sx1 = origin[0] + dirX * tMax;
    const sy1 = origin[1] + dirY * tMax;

    const c0 = Math.max(
      0,
      Math.min(this.cols - 1, Math.floor((Math.min(sx0, sx1) - 0.05 - this.minX) / this.cellSize)),
    );
    const c1 = Math.max(
      0,
      Math.min(this.cols - 1, Math.floor((Math.max(sx0, sx1) + 0.05 - this.minX) / this.cellSize)),
    );
    const r0 = Math.max(
      0,
      Math.min(this.rows - 1, Math.floor((Math.min(sy0, sy1) - 0.05 - this.minY) / this.cellSize)),
    );
    const r1 = Math.max(
      0,
      Math.min(this.rows - 1, Math.floor((Math.max(sy0, sy1) + 0.05 - this.minY) / this.cellSize)),
    );

    this.stamp = (this.stamp + 1) >>> 0 || 1;
    if (this.stamp === 1) this.seenStamp.fill(0);
    const curStamp = this.stamp;

    const verts = this.vertices;
    const idxs = this.indices;
    const mats = this.materials;

    let bestPrimaryT = Infinity;
    let bestPrimaryTri = -1;
    let bestPrimaryNormal: [number, number, number] = wireNormal;

    let bestSecondaryErr = Infinity;
    let bestSecondaryT = dist;
    let bestSecondaryTri = -1;
    let bestSecondaryNormal: [number, number, number] = wireNormal;

    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let c = c0; c <= c1; c++) {
        const cell = rowBase + c;
        const start = this.cellOffsets[cell]!;
        const stop = this.cellOffsets[cell + 1]!;
        for (let k = start; k < stop; k++) {
          const tri = this.cellTris[k]!;
          if (this.seenStamp[tri] === curStamp) continue;
          this.seenStamp[tri] = curStamp;

          const i0 = idxs[tri * 3]! * 3;
          const i1 = idxs[tri * 3 + 1]! * 3;
          const i2 = idxs[tri * 3 + 2]! * 3;

          const ax = verts[i0]!,
            ay = verts[i0 + 1]!,
            az = verts[i0 + 2]!;
          const e1x = verts[i1]! - ax,
            e1y = verts[i1 + 1]! - ay,
            e1z = verts[i1 + 2]! - az;
          const e2x = verts[i2]! - ax,
            e2y = verts[i2 + 1]! - ay,
            e2z = verts[i2 + 2]! - az;

          const px = dirY * e2z - dirZ * e2y;
          const py = dirZ * e2x - dirX * e2z;
          const pz = dirX * e2y - dirY * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (Math.abs(det) < 1e-7) continue;

          const invDet = 1 / det;
          const tx = origin[0] - ax;
          const ty = origin[1] - ay;
          const tz = origin[2] - az;

          const u = (tx * px + ty * py + tz * pz) * invDet;
          if (u < -1e-4 || u > 1.0001) continue;

          const qx = ty * e1z - tz * e1y;
          const qy = tz * e1x - tx * e1z;
          const qz = tx * e1y - ty * e1x;
          const v = (dirX * qx + dirY * qy + dirZ * qz) * invDet;
          if (v < -1e-4 || u + v > 1.0001) continue;

          const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
          if (t < tMin || t > tMax) continue;

          let nx = e1y * e2z - e1z * e2y;
          let ny = e1z * e2x - e1x * e2z;
          let nz = e1x * e2y - e1y * e2x;
          const nLen = Math.hypot(nx, ny, nz);
          if (nLen < 1e-7) continue;
          nx /= nLen;
          ny /= nLen;
          nz /= nLen;

          // Orient normal toward the shooter (against the incoming ray).
          let cosIncidence = -(nx * dirX + ny * dirY + nz * dirZ);
          if (cosIncidence < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
            cosIncidence = -cosIncidence;
          }
          // Reject near-parallel edge grazes (e.g. doorway jambs parallel to the shot).
          if (cosIncidence < 0.08) continue;

          const wireAlign =
            nx * wireNormal[0] + ny * wireNormal[1] + nz * wireNormal[2];
          if (wireAlign >= 0.12) {
            if (t < bestPrimaryT) {
              bestPrimaryT = t;
              bestPrimaryTri = tri;
              bestPrimaryNormal = [nx, ny, nz];
            }
          } else {
            const err = Math.abs(t - dist);
            if (err <= 0.45 && err < bestSecondaryErr) {
              bestSecondaryErr = err;
              bestSecondaryT = t;
              bestSecondaryTri = tri;
              bestSecondaryNormal = [nx, ny, nz];
            }
          }
        }
      }
    }

    const chosenTri = bestPrimaryTri >= 0 ? bestPrimaryTri : bestSecondaryTri;
    if (chosenTri < 0) {
      return { position: end, normal: wireNormal, material: fallbackMaterial };
    }
    const chosenT = bestPrimaryTri >= 0 ? bestPrimaryT : bestSecondaryT;
    const chosenNormal =
      bestPrimaryTri >= 0 ? bestPrimaryNormal : bestSecondaryNormal;
    const mat =
      mats && chosenTri < mats.length
        ? decalCodeToMaterial(mats[chosenTri]!)
        : fallbackMaterial;

    return {
      position: [
        origin[0] + dirX * chosenT,
        origin[1] + dirY * chosenT,
        origin[2] + dirZ * chosenT,
      ],
      normal: chosenNormal,
      material: mat,
    };
  }
}

/**
 * Tile edge in pixels. 96×96 gives crisp close-range spall, metal bevels, and
 * radial masonry cracks when inspecting spray patterns up close while keeping
 * the 8-tile strip compact (`768 × 96`, ~295 KB). Note `96` is 3 × 32, so
 * we use `64` (power of two: `64 × 8 = 512`) so every mip level stays exact!
 */
const SIZE = 64;

/** Deterministic hash in [0, 1), so a mark's cracks are the same every run. */
function hash(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

/** Smooth resolution-independent 2D value noise in [0, 1]. */
function smoothNoise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Counter-Strike concrete / plaster / masonry bullet crater tile:
 * - Deep near-black ballistic entry cavity at the centre
 * - Pale chipped plaster/concrete spall rim with irregular multi-lobed aggregate breakup
 * - Jagged radial masonry cracks
 * - Subtle gunpowder scorch halo fading cleanly to zero before the border
 */
export function drawImpactTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.94) continue;

      const angle = Math.atan2(dy, dx);
      const chipNoise =
        smoothNoise(dx * 5.2 + 3.1, dy * 5.2 + 7.4) * 0.65 +
        smoothNoise(dx * 11.5 - 2.3, dy * 11.5 + 1.9) * 0.35;
      const rWarp = r + (chipNoise - 0.5) * 0.11;

      // 1. Deep ballistic entry bore
      const core = 1 - smoothstep(0.18, 0.28, rWarp);
      // 2. Chipped concrete/plaster spall crater lip (peaks around r ~ 0.36..0.42)
      const spallInner = smoothstep(0.22, 0.31, rWarp);
      const spallOuter = 1 - smoothstep(0.42, 0.58, rWarp);
      const spall = spallInner * spallOuter * (0.72 + 0.28 * chipNoise);
      // 3. Soft powder scorch / dust halo
      const scorch =
        smoothstep(0.2, 0.34, r) * (1 - smoothstep(0.48, 0.82, r)) * 0.42;

      // 4. Radial masonry fracture cracks (5 irregular spokes with angular jitter)
      const warpAngle = angle + (smoothNoise(dx * 4.5, dy * 4.5) - 0.5) * 0.38;
      const spokeA = Math.pow(Math.abs(Math.cos(warpAngle * 2.5 + 0.4)), 18);
      const spokeB = Math.pow(Math.abs(Math.cos(warpAngle * 3.5 - 1.1)), 24);
      const crackMask =
        Math.max(spokeA, spokeB * 0.85) *
        smoothstep(0.22, 0.32, r) *
        (1 - smoothstep(0.55, 0.91, r));

      let alpha = Math.max(core, spall * 0.94, scorch, crackMask * 0.72);
      // Clean fade before the quad edge so no sticker border ever shows
      alpha *= 1 - smoothstep(0.84, 0.94, r);

      // Directional bevel highlight (upper-left bright spall, lower-right shadow)
      const bevel = clamp01((-dx * 0.65 - dy * 0.75) * 0.5 + 0.5);
      const spallLuma = 162 + bevel * 44 + (chipNoise - 0.5) * 24;
      const crackLuma = 28;
      const scorchLuma = 46;
      const coreLuma = 16;

      let luma = scorchLuma;
      if (spall > 0.05) {
        luma = scorchLuma + (spallLuma - scorchLuma) * clamp01(spall * 1.25);
      }
      if (crackMask > 0.15) {
        luma = luma + (crackLuma - luma) * clamp01(crackMask * 1.3);
      }
      if (core > 0.02) {
        luma = luma + (coreLuma - luma) * core;
      }

      const i = (py * size + px) * 4;
      const v = Math.round(Math.max(0, Math.min(255, luma)));
      out[i] = v;
      out[i + 1] = Math.round(Math.max(0, Math.min(255, v * 0.99)));
      out[i + 2] = Math.round(Math.max(0, Math.min(255, v * 0.96)));
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

/**
 * Counter-Strike sheet-metal / steel bullet puncture tile:
 * - Crisp circular dark puncture hole
 * - Bright cold-rolled silver steel dented lip with strong directional specular highlight
 * - Tight dark lead/heat wipe ring (no masonry radial cracks)
 */
export function drawMetalImpactTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.86) continue;

      const dentJitter = (smoothNoise(dx * 7.5 + 5.1, dy * 7.5 - 2.7) - 0.5) * 0.035;
      const rw = r + dentJitter;

      const core = 1 - smoothstep(0.18, 0.25, rw);
      const lip = smoothstep(0.19, 0.26, rw) * (1 - smoothstep(0.36, 0.46, rw));
      const leadHalo = smoothstep(0.32, 0.4, rw) * (1 - smoothstep(0.46, 0.68, rw)) * 0.55;

      let alpha = Math.max(core, lip * 0.96, leadHalo);
      alpha *= 1 - smoothstep(0.74, 0.86, r);

      // Metallic anisotropic specular sheen across the rolled dent lip
      const spec = Math.pow(clamp01((-dx * 0.7 - dy * 0.7) * 0.5 + 0.5), 1.4);
      const lipR = 150 + spec * 92;
      const lipG = 160 + spec * 90;
      const lipB = 174 + spec * 81;

      let red = 40;
      let green = 44;
      let blue = 50;
      if (lip > 0.02) {
        const w = clamp01(lip * 1.25);
        red = red + (lipR - red) * w;
        green = green + (lipG - green) * w;
        blue = blue + (lipB - blue) * w;
      }
      if (core > 0.02) {
        red = red + (12 - red) * core;
        green = green + (14 - green) * core;
        blue = blue + (18 - blue) * core;
      }

      const i = (py * size + px) * 4;
      out[i] = Math.round(Math.max(0, Math.min(255, red)));
      out[i + 1] = Math.round(Math.max(0, Math.min(255, green)));
      out[i + 2] = Math.round(Math.max(0, Math.min(255, blue)));
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

/**
 * Counter-Strike wooden crate / door bullet hole tile:
 * - Dark entry bore surrounded by warm raw splintered pine/cedar fibers
 * - Elongated horizontal tear streaks following the wood grain
 */
export function drawWoodImpactTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.94) continue;

      // Wood splinters tear much further along the horizontal grain (dx) than across it (dy)
      const grainNoise = smoothNoise(dx * 3.5 + 9.2, dy * 18.0 + 4.1);
      const rGrain = Math.hypot(dx * 0.72, dy * 1.18) + (grainNoise - 0.5) * 0.16;

      const core = 1 - smoothstep(0.16, 0.25, Math.hypot(dx * 0.92, dy * 1.06));
      const splinter =
        smoothstep(0.18, 0.27, rGrain) *
        (1 - smoothstep(0.42, 0.68, rGrain)) *
        (0.65 + 0.35 * grainNoise);
      // Sharp individual wood splinter spikes along ±x
      const streak =
        (1 - smoothstep(0.0, 0.22, Math.abs(dy))) *
        smoothstep(0.2, 0.32, Math.abs(dx)) *
        (1 - smoothstep(0.48, 0.88, Math.abs(dx))) *
        stepMask(grainNoise, 0.52);

      let alpha = Math.max(core, splinter * 0.95, streak * 0.82);
      alpha *= 1 - smoothstep(0.84, 0.94, r);

      const fiberBright = 0.75 + 0.35 * grainNoise;
      let red = 196 * fiberBright;
      let green = 148 * fiberBright;
      let blue = 92 * fiberBright;

      // Charred inner wood ring right around the bullet bore
      const charRing = smoothstep(0.15, 0.22, r) * (1 - smoothstep(0.24, 0.33, r));
      red = red * (1 - charRing * 0.55);
      green = green * (1 - charRing * 0.6);
      blue = blue * (1 - charRing * 0.65);

      if (core > 0.02) {
        red = red + (20 - red) * core;
        green = green + (14 - green) * core;
        blue = blue + (10 - blue) * core;
      }

      const i = (py * size + px) * 4;
      out[i] = Math.round(Math.max(0, Math.min(255, red)));
      out[i + 1] = Math.round(Math.max(0, Math.min(255, green)));
      out[i + 2] = Math.round(Math.max(0, Math.min(255, blue)));
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

function stepMask(val: number, edge: number): number {
  return smoothstep(edge - 0.08, edge + 0.08, val);
}

/**
 * Counter-Strike bulletproof / window glass bullet impact tile:
 * - Frosted white crushed-glass halo around a dark central punch-through
 * - Crisp radiating spiderweb cracks + concentric stress rings
 */
export function drawGlassImpactTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.95) continue;

      const angle = Math.atan2(dy, dx);
      const jitter = (smoothNoise(dx * 8.0 + 1.7, dy * 8.0 - 3.4) - 0.5) * 0.22;
      const hole = 1 - smoothstep(0.11, 0.17, r);
      const frost = smoothstep(0.11, 0.18, r) * (1 - smoothstep(0.28, 0.44, r + jitter * 0.25));

      // Radiating spiderweb cracks (9 primary spokes + finer secondary spokes)
      const web1 = Math.pow(Math.abs(Math.cos((angle + jitter * 0.4) * 4.5 + 0.2)), 26);
      const web2 = Math.pow(Math.abs(Math.cos((angle - jitter * 0.3) * 7.0 - 0.9)), 34);
      // Concentric fracture ring arcs
      const ring1 =
        (1 - smoothstep(0.0, 0.035, Math.abs(r - 0.46 + jitter * 0.12))) * 0.65;
      const ring2 =
        (1 - smoothstep(0.0, 0.03, Math.abs(r - 0.68 + jitter * 0.14))) * 0.48;

      const web =
        Math.max(web1, web2 * 0.8, ring1, ring2) *
        smoothstep(0.15, 0.24, r) *
        (1 - smoothstep(0.68, 0.94, r));

      let alpha = Math.max(hole * 0.92, frost * 0.9, web * 0.85);
      alpha *= 1 - smoothstep(0.86, 0.95, r);

      const frostR = 224;
      const frostG = 242;
      const frostB = 252;
      let red = frostR;
      let green = frostG;
      let blue = frostB;
      if (hole > 0.02) {
        red = red + (24 - red) * hole;
        green = green + (32 - green) * hole;
        blue = blue + (40 - blue) * hole;
      }

      const i = (py * size + px) * 4;
      out[i] = Math.round( red );
      out[i + 1] = Math.round( green );
      out[i + 2] = Math.round( blue );
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

/**
 * One knife slash tile: an elongated tapered gouge, simulating a blade cutting
 * into plaster, wood, or metal with micro-fractures along its flanks.
 */
export function drawSlashTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const len = Math.abs(dy);
      if (len >= 0.88) continue;

      // Taper width from center (0.28) to ends (0.02)
      const taper = Math.sqrt(Math.max(0, 1 - (len / 0.88) ** 2));
      const widthLimit = 0.28 * taper;
      const dist = Math.abs(dx);
      if (dist >= widthLimit) continue;

      // Jitter edge to look like jagged sheared material
      const edgeJitter = (smoothNoise(dx * 10.0, dy * 10.0) - 0.5) * 0.08 * taper;
      const normalizedDist = (dist + edgeJitter) / widthLimit;
      if (normalizedDist > 1) continue;

      // Groove is dark near center, lighter displaced rim toward outer edge
      const inGroove = normalizedDist < 0.42;
      const rim = !inGroove && normalizedDist < 0.88;
      const value = Math.round(inGroove ? 20 : rim ? 186 : 85);
      const alpha = Math.max(0, Math.min(1, 1 - normalizedDist ** 2));

      const i = (py * size + px) * 4;
      out[i] = value;
      out[i + 1] = value;
      out[i + 2] = value;
      out[i + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

/**
 * One knife stab tile: a deep puncturing diamond gouge with fractured displaced edges.
 */
export function drawStabTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      const diamond = Math.abs(dx) + Math.abs(dy);
      if (diamond >= 0.85 || r >= 0.95) continue;

      // Deep puncture core
      const core = diamond < 0.32;
      // Displaced chipped perimeter
      const rim = !core && diamond < 0.62;
      // Radial micro-fractures extending along cardinal diagonals
      const fracture = (Math.abs(dx) < 0.12 || Math.abs(dy) < 0.12) && diamond < 0.78;

      let alpha = core ? 1.0 : rim ? 0.88 : fracture ? 0.55 : 0.0;
      if (diamond >= 0.75) alpha *= Math.max(0, (0.85 - diamond) / 0.1);

      const value = Math.round(core ? 18 : rim ? 182 : 90);
      const i = (py * size + px) * 4;
      out[i] = value;
      out[i + 1] = value;
      out[i + 2] = value;
      out[i + 3] = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
    }
  }
  return out;
}

/**
 * HE grenade / Molotov blast scorch crater tile:
 * - Charred soot starburst center with radial blast rays
 * - Fades cleanly to zero before the quad rim so no sticker border ever shows
 */
export function drawBlastScorchTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.94) continue;
      const angle = Math.atan2(dy, dx);
      const rays =
        0.5 +
        0.5 * Math.sin(angle * 7 + 0.7) * Math.cos(angle * 3 - 0.4) +
        (smoothNoise(dx * 5.0 + 2.1, dy * 5.0 - 1.4) - 0.5) * 0.45;
      const rw = r - (rays - 0.5) * 0.22;
      const core = 1 - smoothstep(0.18, 0.52, rw);
      const soot = (1 - smoothstep(0.32, 0.88, rw)) * 0.65;
      let alpha = Math.max(core * 0.92, soot);
      alpha *= 1 - smoothstep(0.8, 0.94, r);
      const luma = 14 + (1 - core) * 26;
      const i = (py * size + px) * 4;
      out[i] = Math.round(luma * 1.05);
      out[i + 1] = Math.round(luma * 0.96);
      out[i + 2] = Math.round(luma * 0.88);
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

/**
 * Behind-target directional hit spatter decal tile:
 * - Organic dark crimson droplets clustered off-center with fine mist fade
 */
export function drawBloodSpatterTile(size = SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = (px + 0.5 - half) / half;
      const dy = (py + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 0.94) continue;
      const n1 = smoothNoise(dx * 6.5 + 4.3, dy * 6.5 - 3.1);
      const n2 = smoothNoise(dx * 13.0 - 1.7, dy * 13.0 + 5.9);
      const blob = 1 - smoothstep(0.16, 0.55, r + (n1 - 0.5) * 0.34);
      const droplets = smoothstep(0.64, 0.78, n2) * (1 - smoothstep(0.45, 0.9, r));
      let alpha = Math.max(blob * 0.86, droplets * 0.72);
      alpha *= 1 - smoothstep(0.82, 0.94, r);
      const shade = 0.55 + n1 * 0.45;
      const i = (py * size + px) * 4;
      out[i] = Math.round(118 * shade);
      out[i + 1] = Math.round(14 * shade);
      out[i + 2] = Math.round(16 * shade);
      out[i + 3] = Math.round(clamp01(alpha) * 255);
    }
  }
  return out;
}

/** Which atlas tile each kind of mark is drawn from. */
export const DECAL_TILE: Record<DecalAtlasKey, number> = {
  bullet: 0,
  knife_slash: 1,
  knife_stab: 2,
  bullet_metal: 3,
  bullet_wood: 4,
  bullet_glass: 5,
  blast_scorch: 6,
  blood_spatter: 7,
};
/**
 * Tiles across the atlas: all 8 power-of-two slots filled (4 bullet material
 * variants, 2 knife marks, HE/Molotov blast scorch, and wall hit spatter) so
 * every tile boundary lands on an exact texel boundary at every mip level.
 */
export const DECAL_ATLAS_TILES = 8;

/**
 * Every kind of mark in one strip, `DECAL_ATLAS_TILES` tiles wide, so the whole
 * pool is one material and one draw. Laid out row by row exactly as each tile
 * is on its own, so a tile reads the same out of the atlas as it did alone.
 */
export function drawDecalAtlas(size = SIZE): Uint8Array {
  const width = size * DECAL_ATLAS_TILES;
  const out = new Uint8Array(width * size * 4);
  const tiles: [DecalAtlasKey, Uint8Array][] = [
    ['bullet', drawImpactTile(size)],
    ['knife_slash', drawSlashTile(size)],
    ['knife_stab', drawStabTile(size)],
    ['bullet_metal', drawMetalImpactTile(size)],
    ['bullet_wood', drawWoodImpactTile(size)],
    ['bullet_glass', drawGlassImpactTile(size)],
    ['blast_scorch', drawBlastScorchTile(size)],
    ['blood_spatter', drawBloodSpatterTile(size)],
  ];
  for (const [kind, tile] of tiles) {
    const x0 = DECAL_TILE[kind] * size;
    for (let py = 0; py < size; py++) {
      out.set(
        tile.subarray(py * size * 4, (py + 1) * size * 4),
        (py * width + x0) * 4,
      );
    }
  }
  return out;
}

/** Build the atlas texture. A `DataTexture`, so this module runs headless. */
export function createDecalAtlas(
  three: typeof THREE,
  size = SIZE,
): THREE.DataTexture {
  const texture = new three.DataTexture(
    drawDecalAtlas(size),
    size * DECAL_ATLAS_TILES,
    size,
    three.RGBAFormat,
  );
  texture.magFilter = three.LinearFilter;
  texture.minFilter = three.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = three.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * How opaque a mark is, `age` seconds after it was made.
 *
 * Flat for most of its life and then fading, rather than decaying from the
 * start: a mark that begins fading immediately is a mark that is never quite
 * legible, and legibility over a whole magazine is the entire point.
 */
export function decalOpacity(age: number): number {
  if (age <= DECAL_LIFE - DECAL_FADE) return 1;
  if (age >= DECAL_LIFE) return 0;
  return (DECAL_LIFE - age) / DECAL_FADE;
}

/**
 * The pool's shader: `MeshBasicMaterial`, so fog, tone mapping and colour space
 * are three's own, plus two numbers per instance — how opaque the mark is and
 * which atlas tile it is. The tint is three's own `instanceColor`.
 */
export function decalShader(shader: {
  vertexShader: string;
  fragmentShader: string;
}): void {
  shader.vertexShader = shader.vertexShader
    .replace(
      'void main() {',
      'attribute vec2 decalAttr;\nvarying float vDecalAlpha;\nvoid main() {',
    )
    .replace(
      '#include <uv_vertex>',
      [
        '#include <uv_vertex>',
        '#ifdef USE_MAP',
        `  vMapUv.x = (vMapUv.x + decalAttr.y) / ${DECAL_ATLAS_TILES}.0;`,
        '#endif',
        '  vDecalAlpha = decalAttr.x;',
      ].join('\n'),
    );
  shader.fragmentShader = shader.fragmentShader
    .replace('void main() {', 'varying float vDecalAlpha;\nvoid main() {')
    .replace(
      '#include <alphamap_fragment>',
      '#include <alphamap_fragment>\n  diffuseColor.a *= vDecalAlpha;',
    );
}

interface Mark {
  age: number;
  live: boolean;
}

/**
 * Resolve which atlas tile and instance tint colour a mark should use.
 */
export function resolveDecalStyle(
  tintOrMaterial: number | SurfaceMaterial,
  kind: DecalKind,
): { tile: number; hex: number } {
  if (typeof tintOrMaterial === 'number') {
    return { tile: DECAL_TILE[kind], hex: tintOrMaterial };
  }
  if (kind === 'bullet') {
    if (tintOrMaterial === 'metal') {
      return { tile: DECAL_TILE.bullet_metal, hex: 0xffffff };
    }
    if (tintOrMaterial === 'wood') {
      return { tile: DECAL_TILE.bullet_wood, hex: 0xffffff };
    }
    if (tintOrMaterial === 'glass') {
      return { tile: DECAL_TILE.bullet_glass, hex: 0xe6f7ff };
    }
    if (tintOrMaterial === 'concrete') {
      return { tile: DECAL_TILE.bullet, hex: MATERIAL_TINTS.concrete };
    }
    return { tile: DECAL_TILE.bullet, hex: 0xffffff };
  }
  if (kind === 'blast_scorch' || kind === 'blood_spatter') {
    return { tile: DECAL_TILE[kind], hex: 0xffffff };
  }
  return {
    tile: DECAL_TILE[kind],
    hex: MATERIAL_TINTS[tintOrMaterial] ?? 0xffffff,
  };
}

/**
 * Every mark in the world, as **one** `InstancedMesh`.
 *
 * Still a ring buffer: slot `next` is overwritten by the next mark, oldest
 * first, so the cap holds by construction.
 */
export class DecalPool {
  private marks: Mark[] = [];
  private next = 0;
  private surfaceGrid: DecalSurfaceGrid | null = null;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly atlas: THREE.DataTexture;
  private readonly material: THREE.MeshBasicMaterial;
  private readonly mesh: THREE.InstancedMesh;
  /** Per slot: opacity, then atlas tile. */
  private readonly attr: THREE.InstancedBufferAttribute;
  private readonly color: THREE.Color;
  private readonly scratch: THREE.Object3D;
  private readonly unitZ: THREE.Vector3;
  private readonly tmpNormal: THREE.Vector3;
  /** A slot nobody is using: every vertex at the origin, so nothing rasterises. */
  private readonly empty: THREE.Matrix4;
  /**
   * The six axis orientations, built once, with `setFromUnitVectors` used when
   * snapping onto arbitrary 3D GLB normals (angled walls, stairs, ramps, crates).
   */
  private orientations: THREE.Quaternion[];

  constructor(
    three: typeof THREE,
    private readonly scene: THREE.Scene,
  ) {
    this.geometry = new three.PlaneGeometry(1, 1);
    this.atlas = createDecalAtlas(three);
    this.color = new three.Color();
    this.scratch = new three.Object3D();
    this.unitZ = new three.Vector3(0, 0, 1);
    this.tmpNormal = new three.Vector3();
    this.empty = new three.Matrix4().makeScale(0, 0, 0);

    this.orientations = FACE_NORMALS.map((n) => {
      const to = new three.Vector3(n[0], n[2], n[1]);
      return new three.Quaternion().setFromUnitVectors(this.unitZ, to);
    });

    this.material = new three.MeshBasicMaterial({
      map: this.atlas,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    this.material.onBeforeCompile = decalShader;
    this.material.customProgramCacheKey = () => 'hassault-decal-v2';

    this.mesh = new three.InstancedMesh(
      this.geometry,
      this.material,
      DECAL_MAX,
    );
    this.attr = new three.InstancedBufferAttribute(
      new Float32Array(DECAL_MAX * 2),
      2,
    );
    this.attr.setUsage(three.DynamicDrawUsage);
    this.geometry.setAttribute('decalAttr', this.attr);
    this.mesh.instanceMatrix.setUsage(three.DynamicDrawUsage);
    this.color.setHex(0xffffff);
    for (let i = 0; i < DECAL_MAX; i++) {
      this.mesh.setMatrixAt(i, this.empty);
      this.mesh.setColorAt(i, this.color);
    }
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    scene.add(this.mesh);

    this.marks = Array.from({ length: DECAL_MAX }, () => ({
      age: 0,
      live: false,
    }));
  }

  /**
   * Bind the active 3D map's collision geometry so bullet and blade marks snap
   * flush onto rendered GLB walls, angled crates, ramps, and doors.
   */
  setCollision(collision: CollisionGeometry | null | undefined): void {
    this.surfaceGrid = collision ? new DecalSurfaceGrid(collision) : null;
  }

  /**
   * Resolve the 3D surface hit point, normal, and material for an impact ray.
   * Returns `null` when `face === FACE_NONE` (body hit or range timeout).
   */
  projectImpact(
    origin: [number, number, number],
    end: [number, number, number],
    face: number,
    fallbackMaterial: SurfaceMaterial = 'concrete',
  ): ProjectedSurfaceHit | null {
    if (face === FACE_NONE || face < 0 || face >= FACE_NORMALS.length) {
      return null;
    }
    if (this.surfaceGrid) {
      return this.surfaceGrid.project(origin, end, face, fallbackMaterial);
    }
    return {
      position: end,
      normal: FACE_NORMALS[face]!,
      material: fallbackMaterial,
    };
  }

  /**
   * Clear every live mark (on map switch or new round reset).
   */
  clear(): void {
    let anyLive = false;
    for (let i = 0; i < this.marks.length; i++) {
      const entry = this.marks[i]!;
      if (entry.live) anyLive = true;
      entry.live = false;
      entry.age = 0;
      this.attr.setX(i, 0);
      this.mesh.setMatrixAt(i, this.empty);
    }
    this.next = 0;
    if (anyLive) {
      this.attr.needsUpdate = true;
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Record one impact, in **cube** coordinates — the axes the netcode speaks.
   *
   * When `normalOverride` is supplied (from 3D GLB mesh projection), the decal
   * aligns flush to that exact 3D triangle normal instead of the 6 grid axes.
   */
  mark(
    at: [number, number, number],
    face: number,
    tintOrMaterial: number | SurfaceMaterial = 'default',
    kind: DecalKind = 'bullet',
    slashAngle = 0,
    normalOverride?: [number, number, number],
    scaleMult = 1,
  ): void {
    if (face === FACE_NONE || face < 0 || face >= FACE_NORMALS.length) return;
    const slot = this.next;
    this.next = (this.next + 1) % DECAL_MAX;

    const normal = normalOverride ?? FACE_NORMALS[face]!;
    const o = this.scratch;
    // Cube (x, y, height) -> three (x, height, z), lifted off the surface along
    // its own normal so it does not z-fight the wall it is on.
    o.position.set(
      at[0] + normal[0] * DECAL_LIFT,
      at[2] + normal[2] * DECAL_LIFT,
      at[1] + normal[1] * DECAL_LIFT,
    );
    if (normalOverride) {
      this.tmpNormal.set(normal[0], normal[2], normal[1]).normalize();
      o.quaternion.setFromUnitVectors(this.unitZ, this.tmpNormal);
    } else {
      o.quaternion.copy(this.orientations[face]!);
    }

    const seed = hash(at[0] * 13.7 + at[2] * 5.3, at[1] * 17.9 + slot * 0.37);
    if (kind === 'knife_slash') {
      o.rotateZ(slashAngle);
      o.scale.set(DECAL_SIZE * 0.45 * scaleMult, DECAL_SIZE * 1.5 * scaleMult, 1);
    } else if (kind === 'knife_stab') {
      o.rotateZ(seed * Math.PI * 2);
      o.scale.set(DECAL_SIZE * 0.75 * scaleMult, DECAL_SIZE * 0.75 * scaleMult, 1);
    } else if (kind === 'blast_scorch') {
      const sizeScale = DECAL_SIZE * 7.5 * scaleMult * (0.9 + seed * 0.2);
      o.rotateZ(seed * Math.PI * 2);
      o.scale.set(sizeScale, sizeScale, 1);
    } else if (kind === 'blood_spatter') {
      const sizeScale = DECAL_SIZE * 2.4 * scaleMult * (0.85 + seed * 0.3);
      o.rotateZ(seed * Math.PI * 2);
      o.scale.set(sizeScale, sizeScale, 1);
    } else {
      // Bullet hole: spun about its own normal with slight organic calibre jitter
      // (±8%), so a 30-round spray wall never reads as identical cloned stamps.
      const sizeScale = DECAL_SIZE * scaleMult * (0.92 + seed * 0.16);
      o.rotateZ(seed * Math.PI * 2);
      o.scale.set(sizeScale, sizeScale, 1);
    }
    o.updateMatrix();
    this.mesh.setMatrixAt(slot, o.matrix);
    this.mesh.instanceMatrix.needsUpdate = true;

    const { tile, hex } = resolveDecalStyle(tintOrMaterial, kind);
    this.mesh.setColorAt(slot, this.color.setHex(hex));
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;

    this.attr.setXY(slot, 1, tile);
    this.attr.needsUpdate = true;
    const entry = this.marks[slot]!;
    entry.age = 0;
    entry.live = true;
  }

  /** Age every live mark, fading and retiring as it goes. */
  update(dt: number): void {
    let faded = false;
    let retired = false;
    for (let i = 0; i < this.marks.length; i++) {
      const entry = this.marks[i]!;
      if (!entry.live) continue;
      entry.age += dt;
      const opacity = decalOpacity(entry.age);
      if (opacity <= 0) {
        entry.live = false;
        this.attr.setX(i, 0);
        this.mesh.setMatrixAt(i, this.empty);
        faded = true;
        retired = true;
        continue;
      }
      // Flat for most of a mark's life, so most frames upload nothing.
      if (opacity !== this.attr.getX(i)) {
        this.attr.setX(i, opacity);
        faded = true;
      }
    }
    if (faded) this.attr.needsUpdate = true;
    if (retired) this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** How many marks are currently on the world. For tests and the debug HUD. */
  get size(): number {
    return this.marks.reduce((n, m) => n + (m.live ? 1 : 0), 0);
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.material.dispose();
    this.geometry.dispose();
    this.atlas.dispose();
    this.surfaceGrid = null;
    this.marks = [];
  }
}
