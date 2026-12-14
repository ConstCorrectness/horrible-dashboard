/**
 * Bullet marks.
 *
 * The pool itself needs three, so what is tested headless is everything that
 * decides *where* a mark goes and *whether* one goes at all — which is where the
 * failures are. A mark on the wrong face is inside its wall, and a mark drawn
 * for `FACE_NONE` is a hole in mid-air; neither throws, and neither is visible
 * enough to report itself.
 */
import { describe, expect, it } from 'vitest';
import { ShaderLib } from 'three';

import {
  DECAL_ATLAS_TILES,
  DECAL_FADE,
  DECAL_LIFE,
  DECAL_MAX,
  DECAL_TILE,
  DecalSurfaceGrid,
  FACE_NORMALS,
  MATERIAL_TINTS,
  calibreScale,
  decalOpacity,
  decalShader,
  drawBlastScorchTile,
  drawBloodSpatterTile,
  drawDecalAtlas,
  drawGlassImpactTile,
  drawImpactTile,
  drawMetalImpactTile,
  drawSlashTile,
  drawStabTile,
  drawWoodImpactTile,
  resolveDecalStyle,
  surfaceMaterial,
} from '../decals';
import { surfaceKindToDecalCode } from '../world3d';
import {
  FACE_NONE,
  FACE_NX,
  FACE_NY,
  FACE_NZ,
  FACE_PX,
  FACE_PY,
  FACE_PZ,
} from '../trace';

const SIZE = 32;

describe('the face table', () => {
  it('has one unit normal per face, in the wire’s own order', () => {
    // Indexed by the integer the server puts on the wire, so the order is not a
    // convention this file may choose — it is `weapons.FACE_NORMALS`.
    expect(FACE_NORMALS).toHaveLength(6);
    expect(FACE_NORMALS[FACE_PX]).toEqual([1, 0, 0]);
    expect(FACE_NORMALS[FACE_NX]).toEqual([-1, 0, 0]);
    expect(FACE_NORMALS[FACE_PY]).toEqual([0, 1, 0]);
    expect(FACE_NORMALS[FACE_NY]).toEqual([0, -1, 0]);
    expect(FACE_NORMALS[FACE_PZ]).toEqual([0, 0, 1]);
    expect(FACE_NORMALS[FACE_NZ]).toEqual([0, 0, -1]);
    for (const n of FACE_NORMALS) {
      expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 12);
    }
  });

  it('cannot be indexed by FACE_NONE', () => {
    // Negative rather than a sixth value precisely so a caller that forgets to
    // check gets `undefined` rather than a mark quietly facing +x.
    expect(FACE_NONE).toBeLessThan(0);
    expect(FACE_NORMALS[FACE_NONE]).toBeUndefined();
  });
});

describe('the impact tile', () => {
  it('is empty at the rim', () => {
    // A decal with a visible edge reads as a sticker rather than as damage.
    const tile = drawImpactTile(SIZE);
    const half = SIZE / 2;
    const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
    expect(alpha(0, half)).toBe(0);
    expect(alpha(SIZE - 1, half)).toBe(0);
    expect(alpha(half, 0)).toBe(0);
    expect(alpha(half, SIZE - 1)).toBe(0);
  });

  it('is opaque at the crater', () => {
    const tile = drawImpactTile(SIZE);
    const half = SIZE / 2;
    expect(tile[(half * SIZE + half) * 4 + 3]).toBe(255);
  });

  it('is darkest at the crater and pale at its rim', () => {
    // What makes a hole read as a hole rather than as a dark circle.
    const tile = drawImpactTile(SIZE);
    const half = SIZE / 2;
    const value = (px: number, py: number) => tile[(py * SIZE + px) * 4];
    const centre = value(half, half);
    // ~0.38 of the radius out, inside the pale rim band.
    const rim = value(half + Math.round(half * 0.38), half);
    expect(rim).toBeGreaterThan(centre);
  });

  it('is deterministic', () => {
    expect(Array.from(drawImpactTile(SIZE))).toEqual(Array.from(drawImpactTile(SIZE)));
  });
});

describe('decalOpacity', () => {
  it('stays fully legible for most of a mark’s life', () => {
    // A mark that begins fading immediately is a mark that is never quite
    // readable, and reading a whole magazine's worth off a wall is the point.
    expect(decalOpacity(0)).toBe(1);
    expect(decalOpacity(DECAL_LIFE - DECAL_FADE)).toBe(1);
  });

  it('fades to nothing by the end of its life', () => {
    expect(decalOpacity(DECAL_LIFE - DECAL_FADE / 2)).toBeCloseTo(0.5, 6);
    expect(decalOpacity(DECAL_LIFE)).toBe(0);
    expect(decalOpacity(DECAL_LIFE * 10)).toBe(0);
  });

  it('never rises', () => {
    let previous = Infinity;
    for (let t = 0; t <= DECAL_LIFE + 1; t += 0.25) {
      const o = decalOpacity(t);
      expect(o).toBeLessThanOrEqual(previous);
      previous = o;
    }
  });
});

describe('the pool’s budget', () => {
  it('remembers a magazine’s worth of shots', () => {
    // The cap is a fixed ring buffer, so it holds by construction rather than by
    // a trim that has to run after every push. It has to be comfortably more
    // than one magazine or a player cannot see their own spray.
    expect(DECAL_MAX).toBeGreaterThanOrEqual(64);
    expect(DECAL_LIFE).toBeGreaterThan(DECAL_FADE);
  });
});

/**
 * A minimal fake world whose `wtex`, `ftex`, and `ctex` arrays can be filled
 * with specific texture ids per cell to test surface material detection.
 */
function fakeWorld(ssize: number) {
  return {
    ssize,
    wtex: new Uint8Array(ssize * ssize),
    ftex: new Uint8Array(ssize * ssize),
    ctex: new Uint8Array(ssize * ssize),
  };
}

describe('surfaceMaterial', () => {
  it('returns metal for known metal texture ids on a wall', () => {
    const world = fakeWorld(16);
    // Metal texture ids: 3, 21, 58, 89, 131, 150, 233
    for (const texId of [3, 21, 58, 89, 131, 150, 233]) {
      world.wtex[3 * 16 + 5] = texId;
      expect(surfaceMaterial(world, [5.5, 3.5, 1], FACE_PX)).toBe('metal');
    }
  });

  it('returns wood for known wood texture ids on a wall', () => {
    const world = fakeWorld(16);
    for (const texId of [4, 33, 76, 104, 214]) {
      world.wtex[4 * 16 + 7] = texId;
      expect(surfaceMaterial(world, [7.5, 4.5, 1], FACE_NX)).toBe('wood');
    }
  });

  it('returns glass for glass texture id', () => {
    const world = fakeWorld(16);
    world.wtex[2 * 16 + 1] = 199;
    expect(surfaceMaterial(world, [1.5, 2.5, 1], FACE_PY)).toBe('glass');
  });

  it('returns concrete for any other texture id', () => {
    const world = fakeWorld(16);
    // Texture ids 2, 6, 12, 47, 178 are explicitly concrete; 0 (default) also maps there
    for (const texId of [0, 2, 6, 12, 47, 178]) {
      world.wtex[5 * 16 + 5] = texId;
      expect(surfaceMaterial(world, [5.5, 5.5, 1], FACE_PX)).toBe('concrete');
    }
  });

  it('reads ftex for floor face (FACE_PZ)', () => {
    const world = fakeWorld(16);
    world.ftex[3 * 16 + 3] = 21; // metal
    world.wtex[3 * 16 + 3] = 0; // concrete on wall
    expect(surfaceMaterial(world, [3.5, 3.5, 1], FACE_PZ)).toBe('metal');
  });

  it('reads ctex for ceiling face (FACE_NZ)', () => {
    const world = fakeWorld(16);
    world.ctex[6 * 16 + 6] = 4; // wood
    world.wtex[6 * 16 + 6] = 0; // concrete on wall
    expect(surfaceMaterial(world, [6.5, 6.5, 2], FACE_NZ)).toBe('wood');
  });

  it('returns default for FACE_NONE', () => {
    const world = fakeWorld(16);
    expect(surfaceMaterial(world, [1, 1, 1], FACE_NONE)).toBe('default');
  });

  it('returns default for a null world', () => {
    expect(surfaceMaterial(null, [1, 1, 1], FACE_PX)).toBe('default');
  });

  it('returns concrete for out-of-bounds coordinates', () => {
    const world = fakeWorld(8);
    expect(surfaceMaterial(world, [-1, 0, 1], FACE_PX)).toBe('concrete');
    expect(surfaceMaterial(world, [0, 9, 1], FACE_PX)).toBe('concrete');
  });
});

describe('MATERIAL_TINTS', () => {
  it('has a tint for every expected material', () => {
    for (const mat of ['concrete', 'metal', 'wood', 'glass', 'default'] as const) {
      expect(MATERIAL_TINTS[mat]).toBeTypeOf('number');
      expect(MATERIAL_TINTS[mat]).toBeGreaterThan(0);
    }
  });

  it('distinguishes metal from concrete', () => {
    expect(MATERIAL_TINTS.metal).not.toBe(MATERIAL_TINTS.concrete);
  });
});

describe('the knife slash tile', () => {
  it('is empty at the borders', () => {
    const tile = drawSlashTile(SIZE);
    const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
    expect(alpha(0, 0)).toBe(0);
    expect(alpha(SIZE - 1, 0)).toBe(0);
    expect(alpha(0, SIZE - 1)).toBe(0);
    expect(alpha(SIZE - 1, SIZE - 1)).toBe(0);
  });

  it('has an elongated aspect ratio with opaque core along the central vertical axis', () => {
    const tile = drawSlashTile(SIZE);
    const half = SIZE / 2;
    const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
    // Center of slash is opaque
    expect(alpha(half, half)).toBeGreaterThan(200);
    // Across the width, falls off rapidly
    expect(alpha(half + 8, half)).toBe(0);
    // Along the length, remains visible further out
    expect(alpha(half, half + 8)).toBeGreaterThan(0);
  });

  it('is deterministic', () => {
    expect(Array.from(drawSlashTile(SIZE))).toEqual(Array.from(drawSlashTile(SIZE)));
  });
});

describe('the knife stab tile', () => {
  it('is empty at the corners', () => {
    const tile = drawStabTile(SIZE);
    const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
    expect(alpha(0, 0)).toBe(0);
    expect(alpha(SIZE - 1, 0)).toBe(0);
    expect(alpha(0, SIZE - 1)).toBe(0);
    expect(alpha(SIZE - 1, SIZE - 1)).toBe(0);
  });

  it('is opaque at the puncture point', () => {
    const tile = drawStabTile(SIZE);
    const half = SIZE / 2;
    const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
    expect(alpha(half, half)).toBe(255);
  });

  it('is darkest at the center with a paler chipped rim', () => {
    const tile = drawStabTile(SIZE);
    const half = SIZE / 2;
    const value = (px: number, py: number) => tile[(py * SIZE + px) * 4];
    const center = value(half, half);
    const rim = value(half + 5, half);
    expect(rim).toBeGreaterThan(center);
  });

  it('is deterministic', () => {
    expect(Array.from(drawStabTile(SIZE))).toEqual(Array.from(drawStabTile(SIZE)));
  });
});


describe('the decal atlas', () => {
  it('holds each tile exactly as drawn alone, in its own slot', () => {
    const atlas = drawDecalAtlas(SIZE);
    const width = SIZE * DECAL_ATLAS_TILES;
    const tiles = {
      bullet: drawImpactTile(SIZE),
      knife_slash: drawSlashTile(SIZE),
      knife_stab: drawStabTile(SIZE),
      bullet_metal: drawMetalImpactTile(SIZE),
      bullet_wood: drawWoodImpactTile(SIZE),
      bullet_glass: drawGlassImpactTile(SIZE),
    } as const;
    for (const [kind, tile] of Object.entries(tiles) as [keyof typeof tiles, Uint8Array][]) {
      const x0 = DECAL_TILE[kind] * SIZE;
      for (let py = 0; py < SIZE; py++) {
        const row = atlas.subarray((py * width + x0) * 4, (py * width + x0 + SIZE) * 4);
        expect(Array.from(row)).toEqual(Array.from(tile.subarray(py * SIZE * 4, (py + 1) * SIZE * 4)));
      }
    }
  });

  it('is a power of two wide, so mips never blend one tile into the next', () => {
    // Every tile boundary on a texel boundary at every mip level.
    const width = SIZE * DECAL_ATLAS_TILES;
    expect(width & (width - 1)).toBe(0);
    expect(new Set(Object.values(DECAL_TILE)).size).toBe(Object.keys(DECAL_TILE).length);
    for (const tile of Object.values(DECAL_TILE)) expect(tile).toBeLessThan(DECAL_ATLAS_TILES);
  });
});

describe('the decal shader patch', () => {
  it('finds every hook it needs in three’s own basic shader', () => {
    // `onBeforeCompile` edits are string replaces: if a three upgrade renames a
    // chunk, the replace silently does nothing and every mark draws at full
    // opacity from the first atlas tile. This fails instead.
    const shader = {
      vertexShader: ShaderLib.basic.vertexShader,
      fragmentShader: ShaderLib.basic.fragmentShader,
    };
    decalShader(shader);
    expect(shader.vertexShader).toContain('attribute vec2 decalAttr;');
    expect(shader.vertexShader).toContain(`vMapUv.x = (vMapUv.x + decalAttr.y) / ${DECAL_ATLAS_TILES}.0;`);
    expect(shader.vertexShader).toContain('vDecalAlpha = decalAttr.x;');
    expect(shader.fragmentShader).toContain('varying float vDecalAlpha;');
    expect(shader.fragmentShader).toContain('diffuseColor.a *= vDecalAlpha;');
  });
});

describe('material-specific Counter-Strike bullet hole tiles', () => {
  it('draws distinct empty-bordered metal, wood, and glass impact tiles', () => {
    for (const draw of [drawMetalImpactTile, drawWoodImpactTile, drawGlassImpactTile]) {
      const tile = draw(SIZE);
      const alpha = (px: number, py: number) => tile[(py * SIZE + px) * 4 + 3];
      expect(alpha(0, 0)).toBe(0);
      expect(alpha(SIZE - 1, 0)).toBe(0);
      expect(alpha(0, SIZE - 1)).toBe(0);
      expect(alpha(SIZE - 1, SIZE - 1)).toBe(0);
      expect(alpha(SIZE / 2, SIZE / 2)).toBeGreaterThan(200);
      expect(Array.from(tile)).toEqual(Array.from(draw(SIZE)));
    }
  });

  it('routes bullet marks to material-specific atlas tiles', () => {
    expect(resolveDecalStyle('concrete', 'bullet').tile).toBe(DECAL_TILE.bullet);
    expect(resolveDecalStyle('metal', 'bullet').tile).toBe(DECAL_TILE.bullet_metal);
    expect(resolveDecalStyle('wood', 'bullet').tile).toBe(DECAL_TILE.bullet_wood);
    expect(resolveDecalStyle('glass', 'bullet').tile).toBe(DECAL_TILE.bullet_glass);
    expect(resolveDecalStyle('metal', 'knife_slash').tile).toBe(DECAL_TILE.knife_slash);
  });

  it('classifies GLB surface kinds into concrete, metal, wood, and glass codes', () => {
    expect(surfaceKindToDecalCode('souk_crate')).toBe(2);
    expect(surfaceKindToDecalCode('cedar')).toBe(2);
    expect(surfaceKindToDecalCode('vault_steel')).toBe(1);
    expect(surfaceKindToDecalCode('container')).toBe(1);
    expect(surfaceKindToDecalCode('glass')).toBe(3);
    expect(surfaceKindToDecalCode('sandstone')).toBe(0);
    expect(surfaceKindToDecalCode('red_brick')).toBe(0);
  });
});

describe('DecalSurfaceGrid 3D GLB surface snapping', () => {
  it('snaps protruding and angled 3D GLB triangles while skipping invisible clip barriers', () => {
    // Invisible clip wall at x=9.4 (code 255) in front of an angled wooden crate face
    // crossing x=9.8 at y=5.0 (code 2 = wood), while the integer grid stopped at x=10.0.
    const vertices = new Float32Array([
      // Invisible clip wall at x=9.4
      9.4, 4.0, 0.0,
      9.4, 6.0, 0.0,
      9.4, 6.0, 4.0,
      9.4, 4.0, 4.0,
      // Angled wooden crate face from (9.5, 4.0) to (10.1, 6.0) -> x=9.8 at y=5.0
      9.5, 4.0, 0.0,
      10.1, 6.0, 0.0,
      10.1, 6.0, 4.0,
      9.5, 4.0, 4.0,
    ]);
    const indices = new Uint32Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const materials = new Uint8Array([255, 255, 2, 2]);
    const grid = new DecalSurfaceGrid({
      vertices,
      indices,
      triangles: 4,
      materials,
    });

    const hit = grid.project([5.0, 5.0, 2.0], [10.0, 5.0, 2.0], FACE_NX, 'concrete');
    expect(hit).not.toBeNull();
    expect(hit!.material).toBe('wood');
    expect(hit!.position[0]).toBeCloseTo(9.8, 4);
    expect(hit!.position[1]).toBeCloseTo(5.0, 4);
    // True 3D angled normal facing back toward shooter (-x, +y), not axis (-1, 0, 0)
    expect(hit!.normal[0]).toBeLessThan(-0.9);
    expect(Math.abs(hit!.normal[1])).toBeGreaterThan(0.25);
    expect(Math.hypot(hit!.normal[0], hit!.normal[1], hit!.normal[2])).toBeCloseTo(1, 5);
  });

  it('never projects a body hit (FACE_NONE) onto a wall behind the target', () => {
    const vertices = new Float32Array([
      10.0, 4.0, 0.0,
      10.0, 6.0, 0.0,
      10.0, 6.0, 4.0,
    ]);
    const grid = new DecalSurfaceGrid({
      vertices,
      indices: new Uint32Array([0, 1, 2]),
      triangles: 1,
      materials: new Uint8Array([0]),
    });
    expect(grid.project([5.0, 5.0, 2.0], [9.5, 5.0, 2.0], FACE_NONE, 'concrete')).toBeNull();
  });
});

describe('calibre scaling and blast/blood battle-scar tiles', () => {
  it('scales heavy rounds larger than rifles and shotgun pellets', () => {
    expect(calibreScale('sniper')).toBeGreaterThan(calibreScale('raider'));
    expect(calibreScale('raider')).toBeGreaterThan(calibreScale('pistol'));
    expect(calibreScale('pistol')).toBeGreaterThan(calibreScale('shotgun'));
  });

  it('fills atlas slots 6 and 7 with clean-rim blast scorch and blood spatter tiles', () => {
    expect(DECAL_TILE.blast_scorch).toBe(6);
    expect(DECAL_TILE.blood_spatter).toBe(7);
    const scorch = drawBlastScorchTile(SIZE);
    const blood = drawBloodSpatterTile(SIZE);
    const half = SIZE / 2;
    expect(scorch[(half * SIZE + half) * 4 + 3]).toBeGreaterThan(180);
    expect(scorch[3]).toBe(0);
    expect(blood[(half * SIZE + half) * 4]).toBeGreaterThan(blood[(half * SIZE + half) * 4 + 2]);
    expect(blood[3]).toBe(0);
  });
});
