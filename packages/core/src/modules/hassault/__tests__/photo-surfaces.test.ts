/**
 * The photographed surfaces: which materials get them, that every image the table
 * promises exists, and how the loader dresses a material.
 *
 * The loader takes a fetch function, so none of this touches the network or a
 * canvas: a texture here is an empty `THREE.Texture`, which is all the loader
 * sets properties on.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  classifySurface,
  isPhotoKind,
  PHOTO_FALLBACK,
  PHOTO_KINDS,
  PHOTO_NORMAL_SCALE,
  photoTexturePath,
} from '../glb-surfaces';
import {
  applyPhotoMaps,
  loadPhotoMaps,
  restoreGeneratedSurfaces,
  upgradePhotoSurfaces,
} from '../photo-surfaces';
import { drawGlbSurfaceTile } from '../textures3d';
import vectors from './glb-surface-vectors.json';

const PUBLIC = fileURLToPath(new URL('../../../../../../apps/web/public', import.meta.url));

const fakeFetch = async () => new THREE.Texture();

function material(name: string): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ name, roughness: 0.55 });
  return m;
}

function world(...names: string[]): THREE.Group {
  const root = new THREE.Group();
  for (const n of names) root.add(new THREE.Mesh(new THREE.BoxGeometry(), material(n)));
  return root;
}

afterEach(() => vi.restoreAllMocks());

describe('photo surface kinds', () => {
  it('are exactly the twenty promised, each with a stand-in', () => {
    // Nine for the desert and Italian maps, five for Nuke's concrete and steel,
    // six for Office's, Bank's and Assault's interiors and yard.
    expect(PHOTO_KINDS).toHaveLength(25);
    for (const kind of PHOTO_KINDS) {
      expect(isPhotoKind(kind)).toBe(true);
      expect(PHOTO_FALLBACK[kind], kind).toBeTruthy();
      expect(PHOTO_NORMAL_SCALE[kind], kind).toBeGreaterThan(0);
      // The stand-in has to draw: it is what the Low tier shows.
      expect(drawGlbSurfaceTile(kind), kind).not.toBeNull();
    }
    expect(isPhotoKind('masonry')).toBe(false);
  });

  it('have all three images on disk', () => {
    for (const kind of PHOTO_KINDS) {
      for (const channel of ['c', 'n', 'r'] as const) {
        expect(
          existsSync(`${PUBLIC}${photoTexturePath(kind, channel)}`),
          `${kind} ${channel}`,
        ).toBe(true);
      }
    }
  });

  it("match the stretched maps' own materials and no other map's", () => {
    expect(classifySurface('mat_dust2_sandstone_ochre')).toBe('sandstone');
    expect(classifySurface('mat_dust2_sandstone_light')).toBe('limewash');
    expect(classifySurface('mat_dust2_limestone_paving')).toBe('paving');
    expect(classifySurface('mat_dust2_desert_sand')).toBe('dunesand');
    expect(classifySurface('mat_dust2_wood_cedar_weathered')).toBe('cedar');
    expect(classifySurface('mat_dust2_wood_crate')).toBe('souk_crate');
    expect(classifySurface('mat_dust2_metal_iron_rusted')).toBe('rust_iron');
    expect(classifySurface('mat_dust2_sack_burlap')).toBe('burlap');
    expect(classifySurface('mat_dust2_moorish_tile_gold')).toBe('glaze');
    // Mirage's own, by its own infix.
    expect(classifySurface('mat_mirage_sandstone_ochre')).toBe('sandstone');
    expect(classifySurface('mat_mirage_sandstone_light')).toBe('limewash');
    expect(classifySurface('mat_mirage_moorish_plaster_warm')).toBe('limewash');
    expect(classifySurface('mat_mirage_sandstone_paving')).toBe('paving');
    expect(classifySurface('mat_mirage_cedar_wood')).toBe('cedar');
    expect(classifySurface('mat_mirage_wood_crate')).toBe('souk_crate');
    expect(classifySurface('mat_mirage_canopy_indigo')).toBe('burlap');
    expect(classifySurface('mat_mirage_mosaic_tile_blue')).toBe('glaze');
    expect(isPhotoKind(classifySurface('mat_mirage_palm_fronds'))).toBe(false);
    // Inferno's own.
    expect(classifySurface('mat_inferno_cobblestone_street')).toBe('paving');
    expect(classifySurface('mat_inferno_cobblestone_dark')).toBe('paving');
    expect(classifySurface('mat_inferno_tuscan_stucco_warm')).toBe('limewash');
    expect(classifySurface('mat_inferno_tuscan_stucco_ochre')).toBe('sandstone');
    expect(classifySurface('mat_inferno_limestone_carved')).toBe('sandstone');
    expect(classifySurface('mat_inferno_wood_chestnut_aged')).toBe('cedar');
    expect(classifySurface('mat_inferno_italian_cypress_trunk')).toBe('cedar');
    expect(classifySurface('mat_inferno_wood_crate')).toBe('souk_crate');
    expect(classifySurface('mat_inferno_sandbag_burlap')).toBe('burlap');
    expect(classifySurface('mat_inferno_canopy_crimson')).toBe('burlap');
    expect(isPhotoKind(classifySurface('mat_inferno_italian_cypress_leaves'))).toBe(false);
    expect(isPhotoKind(classifySurface('mat_inferno_terracotta_roof'))).toBe(false);
    // Nuke's own.
    expect(classifySurface('mat_nuke_concrete_wall')).toBe('cast_concrete');
    expect(classifySurface('mat_nuke_concrete_dark')).toBe('cast_concrete');
    expect(classifySurface('mat_nuke_concrete_floor')).toBe('slab_concrete');
    expect(classifySurface('mat_nuke_container_green')).toBe('corrugated');
    expect(classifySurface('mat_nuke_steel_dark')).toBe('painted_metal');
    expect(classifySurface('mat_nuke_pipe_yellow')).toBe('painted_metal');
    expect(classifySurface('mat_nuke_steel_grate')).toBe('tread_plate');
    expect(classifySurface('mat_nuke_wood_crate')).toBe('souk_crate');
    expect(classifySurface('mat_nuke_sandbag')).toBe('burlap');
    expect(isPhotoKind(classifySurface('mat_nuke_hazard_yellow'))).toBe(false);
    expect(isPhotoKind(classifySurface('mat_nuke_reactor_glow_cyan'))).toBe(false);
    // Office's, Bank's and Assault's own.
    expect(classifySurface('mat_office_carpet_tile')).toBe('carpet_tile');
    expect(classifySurface('mat_office_marble_floor')).toBe('polished_marble');
    expect(classifySurface('mat_office_wall_drywall')).toBe('wall_plaster');
    expect(classifySurface('Mat_Bank_Marble_White')).toBe('polished_marble');
    expect(classifySurface('Mat_Bank_Brick_Commercial_Red')).toBe('red_brick');
    expect(classifySurface('Mat_Bank_Asphalt_Street')).toBe('yard_asphalt');
    expect(classifySurface('Mat_Bank_Plaster_Ceiling')).toBe('wall_plaster');
    expect(classifySurface('Mat_Assault_Asphalt')).toBe('yard_asphalt');
    expect(classifySurface('Mat_Assault_Office_Floor')).toBe('ceramic_tile');
    expect(classifySurface('Mat_Assault_Brick_Base')).toBe('red_brick');
    expect(classifySurface('Mat_Assault_Container_Red')).toBe('corrugated');
    expect(classifySurface('Mat_Assault_Steel_Catwalk')).toBe('tread_plate');
    expect(isPhotoKind(classifySurface('mat_office_fluorescent'))).toBe(false);
    expect(isPhotoKind(classifySurface('Mat_Bank_Fluorescent_Troffer_Glow'))).toBe(false);
    // G7: the big surfaces left on a generated tile, and Facility's and Junk Flea's own.
    expect(classifySurface('mat_office_ceiling_tile')).toBe('ceiling_tile');
    expect(classifySurface('mat_office_stainless')).toBe('brushed_steel');
    expect(classifySurface('mat_office_black_metal')).toBe('painted_metal');
    expect(classifySurface('Mat_Bank_Limestone_Facade')).toBe('limestone_block');
    expect(classifySurface('Mat_Bank_Perimeter_Concrete')).toBe('cast_concrete');
    expect(classifySurface('Mat_Bank_Mahogany_Dark')).toBe('polished_wood');
    expect(classifySurface('Mat_Assault_Warehouse_Roof')).toBe('corrugated');
    expect(classifySurface('Mat_Facility_Concrete_Bunker_Dark')).toBe('cast_concrete');
    expect(classifySurface('Mat_Facility_Steel_Diamond_Plate')).toBe('tread_plate');
    expect(classifySurface('Mat_Junkflea_Gravel_Mud_Wet')).toBe('wet_mud');
    expect(classifySurface('Mat_Junkflea_Container_Blue')).toBe('corrugated');
    expect(isPhotoKind(classifySurface('Mat_Facility_Coolant_Fluid_Glow'))).toBe(false);
    expect(isPhotoKind(classifySurface('Mat_Junkflea_Water_Slick_Detail'))).toBe(false);
    // Mirage and the rest reuse these names, minus the infix, and must not change.
    for (const other of [
      'mat_sandstone_ochre',
      'mat_wood_crate',
      'mat_canopy_crimson',
      'mat_palm_bark',
      'mat_cobblestone_street',
      'mat_tuscan_stucco_warm',
      'mat_concrete_wall',
      'mat_container_red',
      'mat_steel_grate',
      'mat_marble_floor',
      'mat_carpet_tile',
      'Mat_Marble_White',
      'Mat_Brick_Commercial_Red',
      'Mat_Office_Floor',
      'Mat_Asphalt',
    ]) {
      expect(isPhotoKind(classifySurface(other)), other).toBe(false);
    }
  });

  it('are given to no material in any other bundled map', () => {
    const rows = (vectors as { classify?: Array<{ name: string; kind: string }> }).classify ?? [];
    expect(rows.length).toBeGreaterThan(100);
    for (const row of rows) {
      if (isPhotoKind(row.kind)) {
        const lower = row.name.toLowerCase();
        expect(
          lower.includes('dust2_') ||
            lower.includes('mirage_') ||
            lower.includes('inferno_') ||
            lower.includes('nuke_') ||
            lower.includes('office_') ||
            lower.includes('bank_') ||
            lower.includes('assault_') ||
            lower.includes('facility_') ||
            lower.includes('junkflea_') ||
            lower.includes('aim_') ||
            lower.includes('jump_'),
          row.name,
        ).toBe(true);
      }
    }
  });
});

describe('loading and applying', () => {
  it('sets colour on the albedo only, and takes roughness from the map', async () => {
    const maps = await loadPhotoMaps(THREE, 'sandstone', fakeFetch);
    expect(maps.map.colorSpace).toBe(THREE.SRGBColorSpace);
    // Data, not colour: decoded as sRGB these would brighten every normal.
    expect(maps.normalMap.colorSpace).toBe(THREE.NoColorSpace);
    expect(maps.roughnessMap.colorSpace).toBe(THREE.NoColorSpace);
    for (const t of [maps.map, maps.normalMap, maps.roughnessMap]) {
      expect(t.wrapS).toBe(THREE.RepeatWrapping);
      expect(t.wrapT).toBe(THREE.RepeatWrapping);
    }
    const m = material('mat_dust2_sandstone_ochre');
    applyPhotoMaps(m, 'sandstone', maps, 8);
    expect(m.map).toBe(maps.map);
    expect(m.normalMap).toBe(maps.normalMap);
    expect(m.roughnessMap).toBe(maps.roughnessMap);
    // three multiplies the map by `roughness`: 1 means "the map says".
    expect(m.roughness).toBe(1);
    expect(m.normalScale.x).toBe(PHOTO_NORMAL_SCALE.sandstone);
    expect(maps.map.anisotropy).toBe(8);
  });

  it('fetches a kind once however many materials use it', async () => {
    const fetchTexture = vi.fn(fakeFetch);
    // Cedar: no other test loads it, and the loader caches per kind.
    const root = world('mat_dust2_wood_cedar_weathered', 'mat_dust2_palm_bark');
    expect(await upgradePhotoSurfaces(THREE, root, 4, fetchTexture)).toBe(2);
    // Three images for one kind, not six.
    expect(fetchTexture).toHaveBeenCalledTimes(3);
  });

  it('leaves other maps and the generated surfaces alone', async () => {
    const plain = material('mat_wood_crate');
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), plain));
    const fetchTexture = vi.fn(fakeFetch);
    expect(await upgradePhotoSurfaces(THREE, root, 4, fetchTexture)).toBe(0);
    expect(fetchTexture).not.toHaveBeenCalled();
    expect(plain.normalMap).toBeNull();
    expect(plain.roughness).toBe(0.55);
  });

  it('upgrades a material once', async () => {
    const root = world('mat_dust2_wood_crate');
    expect(await upgradePhotoSurfaces(THREE, root, 4, fakeFetch)).toBe(1);
    expect(await upgradePhotoSurfaces(THREE, root, 4, fakeFetch)).toBe(0);
  });

  it('keeps the generated tile when the images fail, and tries again later', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = world('mat_dust2_metal_iron_rusted');
    const m = (root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const before = m.map;
    const failing = async () => {
      throw new Error('404');
    };
    expect(await upgradePhotoSurfaces(THREE, root, 4, failing)).toBe(0);
    expect(m.map).toBe(before);
    expect(m.normalMap).toBeNull();
    expect(m.roughness).toBe(0.55);
    // The failure was not cached.
    expect(await upgradePhotoSurfaces(THREE, root, 4, fakeFetch)).toBe(1);
  });
});

describe('uploading the photo maps ahead of their first draw', () => {
  it('uploads each map once its anisotropy is final and before any material samples it', async () => {
    // A copy of the namespace is a fresh loader cache, so no other test's load
    // of this kind is reused.
    const three = { ...THREE } as typeof THREE;
    const root = world('mat_dust2_wood_crate', 'mat_mirage_wood_crate');
    const materials = root.children.map(
      (c) => (c as THREE.Mesh).material as THREE.MeshStandardMaterial,
    );
    const seen: { anisotropy: number; inUse: boolean; version: number }[] = [];
    const upload = vi.fn(async (t: THREE.Texture) => {
      seen.push({
        anisotropy: t.anisotropy,
        inUse: materials.some((m) => m.map === t || m.normalMap === t || m.roughnessMap === t),
        version: t.version,
      });
    });
    expect(await upgradePhotoSurfaces(three, root, 8, fakeFetch, upload)).toBe(2);
    // One kind, three maps, uploaded once each however many materials share them.
    expect(upload).toHaveBeenCalledTimes(3);
    expect(seen.every((s) => s.anisotropy === 8 && !s.inUse)).toBe(true);
    // Applying the maps afterwards does not flag them for a second upload.
    const after = [materials[0].map!, materials[0].normalMap!, materials[0].roughnessMap!];
    expect(after.map((t) => t.version)).toEqual(seen.map((s) => s.version));
  });
});

describe('turning the photographed surfaces off', () => {
  it('puts the generated tile back, and turning them on again re-applies the photos', async () => {
    const root = world('mat_dust2_sandstone_ochre');
    const mesh = root.children[0] as THREE.Mesh;
    const m = mesh.material as THREE.MeshStandardMaterial;
    const tile = new THREE.Texture();
    m.map = tile;
    m.roughness = 0.55;

    expect(await upgradePhotoSurfaces(THREE, root, 4, fakeFetch)).toBe(1);
    expect(m.map).not.toBe(tile);
    expect(m.normalMap).not.toBeNull();

    expect(restoreGeneratedSurfaces(root)).toBe(1);
    expect(m.map).toBe(tile);
    expect(m.normalMap).toBeNull();
    expect(m.roughness).toBe(0.55);
    // Nothing left to restore.
    expect(restoreGeneratedSurfaces(root)).toBe(0);

    expect(await upgradePhotoSurfaces(THREE, root, 4, fakeFetch)).toBe(1);
    expect(m.map).not.toBe(tile);
  });
});
