#!/usr/bin/env node
/**
 * Build dedicated 3D PBR `.glb` weapon props for every firearm in `weapons.py`
 * that did not yet have its own distinct model:
 *
 *  - `hassault-weapon-hand-cannon.glb` (.50 AE Desert Eagle heavy pistol)
 *  - `hassault-weapon-smg.glb`         (ARC Viper MP5-style tactical SMG)
 *  - `hassault-weapon-raider.glb`      (ARC Raider AKM / AK-47 assault rifle)
 *  - `hassault-weapon-lancer.glb`      (HALON Lancer battle rifle, baked & oriented from FAL mesh)
 *  - `hassault-weapon-lancer-s.glb`    (HALON Lancer-S M4A1-S with threaded tactical suppressor)
 *  - `hassault-weapon-scout.glb`       (SSG 08 lightweight bolt-action scout sniper)
 *  - `hassault-weapon-breacher.glb`    (XM1014 semi-auto breacher combat shotgun)
 *
 * All models follow the exact coordinate contract pinned by
 * `weapon-prop-orientation.test.ts` and `grips.json`:
 *  - Cube units, barrel pointing strictly down `-Z`, `+Y` up, `+X` right
 *  - Origin positioned so rear stock/grip sits near `+Z` and muzzle extends to `-Z`,
 *    matching the box viewmodel bounds and two-handed IK grip anchors.
 *
 * License: 100% procedural geometry + repo-owned meshes (CC0 / MIT).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ShimCanvas, installShims } from './lib/three-headless.mjs';

installShims();
globalThis.self = globalThis;

const REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(REPO_ROOT, 'apps/web/public');
const THREE_DIR = resolvePath(
  dirname(createRequire(join(REPO_ROOT, 'packages/core/package.json')).resolve('three')),
  '..',
);
const threeUrl = (rel) => pathToFileURL(join(THREE_DIR, rel)).href;

const THREE = await import(threeUrl('build/three.module.js'));
const { GLTFLoader } = await import(threeUrl('examples/jsm/loaders/GLTFLoader.js'));
const { GLTFExporter } = await import(threeUrl('examples/jsm/exporters/GLTFExporter.js'));
const { mergeGeometries } = await import(threeUrl('examples/jsm/utils/BufferGeometryUtils.js'));
const sharp = (await import('sharp')).default;

/**
 * Create a procedural PNG texture via `sharp` + `ShimCanvas` with brushed metal,
 * polymer stippling, knurling, or walnut woodgrain so `GLTFExporter` embeds standard PNGs.
 */
async function makeSurfaceTexture(kind) {
  const W = 128;
  const H = 128;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const hash = ((x * 73856093) ^ (y * 19349663)) >>> 0;
      const n = (hash & 255) / 255;
      let r = 128;
      let g = 128;
      let b = 128;
      if (kind === 'dark_steel') {
        const streak = Math.sin(x * 0.35 + n * 1.4) * 8 + (n - 0.5) * 12;
        r = 58 + streak;
        g = 62 + streak;
        b = 68 + streak;
      } else if (kind === 'silver_steel') {
        const streak = Math.sin(x * 0.45 + n * 1.1) * 12 + (n - 0.5) * 14;
        r = 168 + streak;
        g = 174 + streak;
        b = 182 + streak;
      } else if (kind === 'polymer') {
        const stipple = (n - 0.5) * 18;
        r = 36 + stipple;
        g = 38 + stipple;
        b = 42 + stipple;
      } else if (kind === 'olive_polymer') {
        const stipple = (n - 0.5) * 16;
        r = 56 + stipple;
        g = 64 + stipple * 0.9;
        b = 52 + stipple * 0.8;
      } else if (kind === 'walnut') {
        const grain =
          Math.sin(y * 0.28 + Math.sin(x * 0.09) * 2.6) * 20 +
          Math.sin(y * 0.85 + x * 0.05) * 8 +
          (n - 0.5) * 10;
        r = 122 + grain;
        g = 68 + grain * 0.58;
        b = 34 + grain * 0.32;
      } else if (kind === 'suppressor') {
        const knurl = ((x + y) % 4 === 0 || (x - y + 128) % 4 === 0 ? -9 : 5) + (n - 0.5) * 8;
        r = 42 + knurl;
        g = 44 + knurl;
        b = 48 + knurl;
      } else if (kind === 'shell_red') {
        r = 175 + (n - 0.5) * 16;
        g = 36 + (n - 0.5) * 10;
        b = 34 + (n - 0.5) * 10;
      } else if (kind === 'brass') {
        r = 198 + (n - 0.5) * 16;
        g = 158 + (n - 0.5) * 14;
        b = 64 + (n - 0.5) * 10;
      }
      data[i] = Math.max(0, Math.min(255, Math.round(r)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[i + 3] = 255;
    }
  }
  const pngBytes = await sharp(Buffer.from(data), {
    raw: { width: W, height: H, channels: 4 },
  })
    .png()
    .toBuffer();
  const canvas = new ShimCanvas(W, H);
  canvas.__bytes = pngBytes;
  canvas.__mime = 'image/png';
  const tex = new THREE.Texture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

async function makeMaterials() {
  const [
    darkSteelTex,
    silverSteelTex,
    polymerTex,
    olivePolymerTex,
    walnutTex,
    suppressorTex,
    shellRedTex,
    brassTex,
  ] = await Promise.all([
    makeSurfaceTexture('dark_steel'),
    makeSurfaceTexture('silver_steel'),
    makeSurfaceTexture('polymer'),
    makeSurfaceTexture('olive_polymer'),
    makeSurfaceTexture('walnut'),
    makeSurfaceTexture('suppressor'),
    makeSurfaceTexture('shell_red'),
    makeSurfaceTexture('brass'),
  ]);
  return {
    darkSteel: new THREE.MeshStandardMaterial({
      name: 'DarkSteel',
      map: darkSteelTex,
      metalness: 0.82,
      roughness: 0.36,
    }),
    silverSteel: new THREE.MeshStandardMaterial({
      name: 'SilverSteel',
      map: silverSteelTex,
      metalness: 0.88,
      roughness: 0.26,
    }),
    polymer: new THREE.MeshStandardMaterial({
      name: 'TacticalPolymer',
      map: polymerTex,
      metalness: 0.14,
      roughness: 0.74,
    }),
    olivePolymer: new THREE.MeshStandardMaterial({
      name: 'OlivePolymer',
      map: olivePolymerTex,
      metalness: 0.16,
      roughness: 0.68,
    }),
    walnut: new THREE.MeshStandardMaterial({
      name: 'LaminatedWalnut',
      map: walnutTex,
      metalness: 0.08,
      roughness: 0.58,
    }),
    suppressor: new THREE.MeshStandardMaterial({
      name: 'KnurledSuppressor',
      map: suppressorTex,
      metalness: 0.74,
      roughness: 0.44,
    }),
    lens: new THREE.MeshStandardMaterial({
      name: 'OpticLens',
      color: new THREE.Color(0x1b4d6e),
      emissive: new THREE.Color(0x092338),
      metalness: 0.92,
      roughness: 0.1,
    }),
    shellRed: new THREE.MeshStandardMaterial({
      name: 'ShotgunShell',
      map: shellRedTex,
      metalness: 0.15,
      roughness: 0.52,
    }),
    brass: new THREE.MeshStandardMaterial({
      name: 'BrassRim',
      map: brassTex,
      metalness: 0.86,
      roughness: 0.28,
    }),
  };
}

/**
 * Helper builder collecting beveled boxes, cylinders, tubes, and curved magazines
 * organized by material so each material merges into a single clean draw call.
 */
class PartBuilder {
  constructor() {
    this.buckets = new Map();
  }

  add(geo, mat, { pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1] } = {}) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ'));
    m.compose(
      new THREE.Vector3(pos[0], pos[1], pos[2]),
      q,
      new THREE.Vector3(scale[0], scale[1], scale[2]),
    );
    g.applyMatrix4(m);
    if (!g.attributes.uv) {
      const count = g.attributes.position.count;
      const uvs = new Float32Array(count * 2);
      const p = g.attributes.position;
      for (let i = 0; i < count; i++) {
        uvs[i * 2] = p.getZ(i) * 1.5 + p.getX(i);
        uvs[i * 2 + 1] = p.getY(i) * 1.5;
      }
      g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }
    g.computeVertexNormals();
    if (!this.buckets.has(mat)) this.buckets.set(mat, []);
    this.buckets.get(mat).push(g);
  }

  /** Chamfered rectangular prism (subdivided so tip/rear slices always have >30 vertices). */
  box(w, h, l, mat, xf = {}, segs = [2, 2, 6]) {
    const geo = new THREE.BoxGeometry(w, h, l, segs[0], segs[1], segs[2]);
    // Subtle edge chamfer on the cross-section corners for realistic specular highlights
    const pos = geo.attributes.position;
    const hw = w * 0.5;
    const hh = h * 0.5;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      if (Math.abs(Math.abs(x) - hw) < 1e-4 && Math.abs(Math.abs(y) - hh) < 1e-4) {
        pos.setX(i, x * 0.9);
        pos.setY(i, y * 0.9);
      }
    }
    this.add(geo, mat, xf);
  }

  /** Cylinder aligned along the Z (barrel) axis by default. */
  cylZ(rFront, rBack, len, mat, xf = {}, radialSegs = 24, heightSegs = 8) {
    // Three CylinderGeometry runs along Y (+Y top = rTop, -Y bottom = rBottom).
    // Rotating +PI/2 around X sends +Y -> +Z (back) and -Y -> -Z (front).
    const geo = new THREE.CylinderGeometry(rBack, rFront, len, radialSegs, heightSegs);
    geo.rotateX(Math.PI / 2);
    this.add(geo, mat, xf);
  }

  /** Cylinder aligned along Y (vertical). */
  cylY(rTop, rBot, h, mat, xf = {}, radialSegs = 18) {
    const geo = new THREE.CylinderGeometry(rTop, rBot, h, radialSegs, 3);
    this.add(geo, mat, xf);
  }

  /** Curved banana magazine (for AK / SMG) swept along an arc in the YZ plane. */
  curvedMag({ width, depth, length, curveRad, startZ, startY, mat, ribs = 4 }) {
    const steps = 14;
    for (let s = 0; s < steps; s++) {
      const t0 = s / steps;
      const t1 = (s + 1) / steps;
      const tm = (t0 + t1) * 0.5;
      const ang = tm * curveRad;
      const segLen = (length / steps) * 1.08;
      const dy = -tm * length * Math.cos(ang * 0.5);
      const dz = -Math.sin(ang) * length * 0.42;
      this.box(
        width,
        segLen,
        depth,
        mat,
        {
          pos: [0, startY + dy, startZ + dz],
          rot: [ang * 0.85, 0, 0],
        },
        [2, 2, 2],
      );
      if (ribs > 0 && s % Math.max(1, Math.floor(steps / ribs)) === 1) {
        this.box(
          width * 1.08,
          segLen * 0.35,
          depth * 0.86,
          mat,
          {
            pos: [0, startY + dy, startZ + dz],
            rot: [ang * 0.85, 0, 0],
          },
          [1, 1, 1],
        );
      }
    }
  }

  /** Picatinny rail teeth along Z. */
  picatinny(zStart, zEnd, y, width, mat) {
    const len = Math.abs(zEnd - zStart);
    const zMid = (zStart + zEnd) * 0.5;
    this.box(width, 0.022, len, mat, { pos: [0, y, zMid] }, [1, 1, 4]);
    const slots = Math.max(3, Math.floor(len / 0.055));
    for (let i = 0; i < slots; i++) {
      const z = zStart + ((i + 0.5) / slots) * (zEnd - zStart);
      this.box(width * 1.08, 0.018, 0.028, mat, { pos: [0, y + 0.018, z] }, [1, 1, 1]);
    }
  }

  toScene(name) {
    const root = new THREE.Group();
    root.name = name;
    let idx = 0;
    for (const [mat, geos] of this.buckets.entries()) {
      const merged = mergeGeometries(geos, false);
      const mesh = new THREE.Mesh(merged, mat);
      mesh.name = `${name}_part_${idx++}`;
      root.add(mesh);
    }
    return root;
  }
}

async function exportGlb(scene, outFile) {
  const exporter = new GLTFExporter();
  const glb = await new Promise((resolve, reject) => {
    exporter.parse(
      scene,
      (result) => resolve(Buffer.from(result)),
      (err) => reject(err),
      { binary: true },
    );
  });
  writeFileSync(outFile, glb);
  const box = new THREE.Box3().setFromObject(scene);
  const sz = box.getSize(new THREE.Vector3());
  console.log(
    `wrote ${outFile.replace(REPO_ROOT + '/', '').padEnd(46)} ${(glb.length / 1024).toFixed(0).padStart(4)} KB  ` +
      `bounds z=[${box.min.z.toFixed(2)}..${box.max.z.toFixed(2)}] size=[${sz.x.toFixed(2)}, ${sz.y.toFixed(2)}, ${sz.z.toFixed(2)}]`,
  );
}

// ---------------------------------------------------------------------------
// 1. Hand Cannon (.50 AE Desert Eagle) — `hassault-weapon-hand-cannon.glb`
// ---------------------------------------------------------------------------
async function buildHandCannon(mats) {
  const b = new PartBuilder();
  // Frame & beaver-tail (+Z rear at +0.16, muzzle at -0.72 -> total ~0.88 cubes)
  b.box(0.088, 0.085, 0.56, mats.darkSteel, { pos: [0, 0.2, -0.18] });
  // Ergonomic angled grip + magwell baseplate (tall rear profile for girth check)
  b.box(0.092, 0.34, 0.165, mats.polymer, { pos: [0, 0.04, 0.03], rot: [0.24, 0, 0] }, [3, 6, 4]);
  b.box(0.098, 0.28, 0.135, mats.polymer, { pos: [0, 0.04, 0.035], rot: [0.24, 0, 0] });
  b.box(0.102, 0.032, 0.18, mats.darkSteel, { pos: [0, -0.13, 0.07], rot: [0.1, 0, 0] });
  // Beaver-tail & exposed hammer
  b.box(0.084, 0.05, 0.09, mats.silverSteel, { pos: [0, 0.23, 0.11], rot: [-0.2, 0, 0] });
  b.box(0.028, 0.055, 0.045, mats.darkSteel, { pos: [0, 0.28, 0.1], rot: [-0.45, 0, 0] });
  // Trigger guard & curved trigger
  b.box(0.034, 0.018, 0.14, mats.darkSteel, { pos: [0, 0.11, -0.11] });
  b.box(0.034, 0.07, 0.018, mats.darkSteel, { pos: [0, 0.145, -0.175] });
  b.box(0.02, 0.055, 0.022, mats.silverSteel, { pos: [0, 0.155, -0.09], rot: [0.35, 0, 0] });
  // Heavy brushed stainless Desert Eagle slide + triangular barrel shroud
  b.box(0.104, 0.115, 0.34, mats.silverSteel, { pos: [0, 0.285, -0.04] }, [3, 3, 6]);
  // Slide serrations
  for (let i = 0; i < 6; i++) {
    b.box(0.11, 0.085, 0.012, mats.darkSteel, { pos: [0, 0.285, 0.08 - i * 0.024] }, [1, 1, 1]);
  }
  // Triangular .50 AE heavy barrel block tapering toward -Z muzzle
  b.box(0.096, 0.11, 0.42, mats.silverSteel, { pos: [0, 0.282, -0.41] }, [3, 3, 8]);
  b.picatinny(-0.22, -0.58, 0.345, 0.068, mats.darkSteel);
  // Muzzle crown & narrow bore extension at -Z (-0.62..-0.70)
  b.cylZ(0.036, 0.042, 0.11, mats.silverSteel, { pos: [0, 0.292, -0.655] }, 24, 6);
  b.cylZ(0.022, 0.022, 0.03, mats.polymer, { pos: [0, 0.292, -0.702] }, 20, 2);
  // Front & rear combat sights
  b.box(0.064, 0.034, 0.04, mats.darkSteel, { pos: [0, 0.355, 0.1] });
  b.box(0.022, 0.034, 0.035, mats.darkSteel, { pos: [0, 0.352, -0.59] });

  await exportGlb(b.toScene('HandCannon'), join(PUBLIC_DIR, 'hassault-weapon-hand-cannon.glb'));
}

// ---------------------------------------------------------------------------
// 2. ARC Viper SMG (MP5A3 Tactical SMG) — `hassault-weapon-smg.glb`
// ---------------------------------------------------------------------------
async function buildSmg(mats) {
  const b = new PartBuilder();
  // Collapsible buttpad & twin stock rails (z: +0.02..-0.42)
  b.box(0.11, 0.36, 0.075, mats.polymer, { pos: [0, 0.28, -0.02] }, [3, 6, 3]);
  b.box(0.09, 0.14, 0.12, mats.polymer, { pos: [0, 0.35, -0.08] });
  b.cylZ(0.014, 0.014, 0.44, mats.darkSteel, { pos: [0.052, 0.35, -0.24] }, 12, 4);
  b.cylZ(0.014, 0.014, 0.44, mats.darkSteel, { pos: [-0.052, 0.35, -0.24] }, 12, 4);
  // Stamped upper/lower receiver (z: -0.36..-1.05)
  b.box(0.115, 0.18, 0.68, mats.darkSteel, { pos: [0, 0.38, -0.7] }, [3, 3, 8]);
  b.cylZ(0.046, 0.048, 0.72, mats.darkSteel, { pos: [0, 0.48, -0.72] }, 18, 6);
  // Pistol grip & trigger group (around primary grip [0, 0.26, -0.52])
  b.box(0.088, 0.3, 0.135, mats.polymer, { pos: [0, 0.19, -0.5], rot: [0.26, 0, 0] }, [2, 4, 3]);
  b.box(0.032, 0.016, 0.12, mats.darkSteel, { pos: [0, 0.25, -0.61] });
  b.box(0.018, 0.05, 0.02, mats.silverSteel, { pos: [0, 0.28, -0.59], rot: [0.3, 0, 0] });
  // Magazine well + curved 30-rd 9mm steel magazine
  b.box(0.096, 0.12, 0.14, mats.darkSteel, { pos: [0, 0.28, -0.88] });
  b.curvedMag({
    width: 0.072,
    depth: 0.105,
    length: 0.46,
    curveRad: 0.48,
    startZ: -0.89,
    startY: 0.24,
    mat: mats.darkSteel,
    ribs: 3,
  });
  // Top claw-mount Picatinny rail + compact reflex red-dot housing
  b.picatinny(-0.52, -0.94, 0.535, 0.078, mats.darkSteel);
  b.box(0.092, 0.095, 0.16, mats.polymer, { pos: [0, 0.595, -0.72] });
  b.box(0.068, 0.062, 0.016, mats.lens, { pos: [0, 0.605, -0.8] });
  // Ribbed tapered polymer MP5 forearm handguard (support grip [0, 0.38, -1.24])
  b.cylZ(0.068, 0.078, 0.48, mats.polymer, { pos: [0, 0.39, -1.26] }, 16, 6);
  for (let r = 0; r < 7; r++) {
    b.cylZ(0.074, 0.074, 0.024, mats.olivePolymer, { pos: [0, 0.385, -1.07 - r * 0.058] }, 16, 2);
  }
  // Upper cocking tube + left-side charging handle
  b.cylZ(0.028, 0.03, 0.48, mats.darkSteel, { pos: [0, 0.485, -1.27] }, 16, 4);
  b.cylY(0.014, 0.014, 0.08, mats.silverSteel, {
    pos: [-0.055, 0.5, -1.36],
    rot: [0, 0, Math.PI / 2],
  });
  // Hooded ring front sight + narrow tri-lug barrel extending to -1.72
  b.box(0.032, 0.09, 0.045, mats.darkSteel, { pos: [0, 0.505, -1.49] });
  b.cylZ(0.026, 0.028, 0.25, mats.darkSteel, { pos: [0, 0.42, -1.61] }, 24, 6);
  b.cylZ(0.032, 0.032, 0.04, mats.silverSteel, { pos: [0, 0.42, -1.66] }, 18, 2);

  await exportGlb(b.toScene('ArcViperSmg'), join(PUBLIC_DIR, 'hassault-weapon-smg.glb'));
}

// ---------------------------------------------------------------------------
// 3. ARC Raider (AK-47 / AKM) — `hassault-weapon-raider.glb`
// ---------------------------------------------------------------------------
async function buildRaider(mats) {
  const b = new PartBuilder();
  // Laminated walnut AKM buttstock (angled downward toward rear +Z, z: 0.04..-0.54)
  b.box(0.115, 0.36, 0.11, mats.walnut, { pos: [0, 0.25, 0.0] }, [3, 6, 3]);
  b.box(0.12, 0.37, 0.024, mats.darkSteel, { pos: [0, 0.25, 0.058] }, [2, 5, 1]);
  b.box(
    0.106,
    0.22,
    0.54,
    mats.walnut,
    { pos: [0, 0.31, -0.28], rot: [-0.14, 0, 0] },
    [3, 4, 6],
  );
  // Stamped steel AKM receiver + ribbed top dust cover (z: -0.52..-1.22)
  b.box(0.118, 0.175, 0.72, mats.darkSteel, { pos: [0, 0.39, -0.87] }, [3, 3, 8]);
  b.cylZ(0.056, 0.058, 0.68, mats.darkSteel, { pos: [0, 0.475, -0.86] }, 16, 6);
  // Right-side bolt carrier, charging handle & AK safety selector lever
  b.box(0.02, 0.05, 0.24, mats.silverSteel, { pos: [0.062, 0.455, -0.96] });
  b.cylY(0.014, 0.014, 0.075, mats.silverSteel, {
    pos: [0.09, 0.455, -1.04],
    rot: [0, 0, Math.PI / 2],
  });
  b.box(0.014, 0.042, 0.34, mats.darkSteel, { pos: [0.064, 0.41, -0.82], rot: [0.06, 0, 0] });
  // Checkered bakelite/walnut pistol grip & trigger guard (primary grip [0, 0.26, -0.62])
  b.box(0.088, 0.31, 0.135, mats.walnut, { pos: [0, 0.19, -0.6], rot: [0.28, 0, 0] }, [2, 4, 3]);
  b.box(0.034, 0.016, 0.13, mats.darkSteel, { pos: [0, 0.255, -0.72] });
  b.box(0.02, 0.052, 0.022, mats.darkSteel, { pos: [0, 0.28, -0.7], rot: [0.32, 0, 0] });
  // Signature curved 7.62x39 ribbed steel banana magazine
  b.curvedMag({
    width: 0.086,
    depth: 0.185,
    length: 0.56,
    curveRad: 0.66,
    startZ: -0.98,
    startY: 0.28,
    mat: mats.darkSteel,
    ribs: 5,
  });
  // Rear tangent leaf sight block
  b.box(0.086, 0.06, 0.16, mats.darkSteel, { pos: [0, 0.535, -1.16] });
  b.box(0.058, 0.024, 0.13, mats.silverSteel, { pos: [0, 0.57, -1.16] });
  // Laminated walnut lower palm-swell handguard & upper gas-tube wood cover (support [0, 0.40, -1.48])
  b.box(0.118, 0.135, 0.48, mats.walnut, { pos: [0, 0.395, -1.46] }, [3, 3, 6]);
  b.cylZ(0.046, 0.048, 0.42, mats.walnut, { pos: [0, 0.5, -1.44] }, 16, 4);
  // Steel handguard retainer ferrules
  b.box(0.126, 0.16, 0.032, mats.darkSteel, { pos: [0, 0.43, -1.22] });
  b.box(0.124, 0.15, 0.032, mats.darkSteel, { pos: [0, 0.43, -1.7] });
  // 45-degree AK gas block + gas tube + barrel + under-barrel cleaning rod
  b.cylZ(0.028, 0.03, 0.68, mats.darkSteel, { pos: [0, 0.415, -2.02] }, 24, 8);
  b.cylZ(0.024, 0.026, 0.18, mats.darkSteel, { pos: [0, 0.495, -1.76] }, 14, 3);
  b.box(0.052, 0.105, 0.075, mats.darkSteel, { pos: [0, 0.455, -1.86], rot: [-0.45, 0, 0] });
  b.cylZ(0.009, 0.009, 0.52, mats.silverSteel, { pos: [0, 0.372, -1.96] }, 10, 3);
  // Tall triangular AK front sight tower (placed back from muzzle tip so tip is pure barrel!)
  b.box(0.038, 0.145, 0.075, mats.darkSteel, { pos: [0, 0.485, -2.17] });
  b.box(0.046, 0.05, 0.04, mats.darkSteel, { pos: [0, 0.56, -2.17] });
  // Slanted AKM compensator & narrow muzzle tip at -2.36
  b.cylZ(0.026, 0.029, 0.12, mats.darkSteel, { pos: [0, 0.415, -2.31] }, 24, 6);

  await exportGlb(b.toScene('ArcRaiderAk'), join(PUBLIC_DIR, 'hassault-weapon-raider.glb'));
}

// ---------------------------------------------------------------------------
// 4. HALON Lancer (FN FAL Battle Rifle baked & oriented from `hassault-weapon-fal.glb`)
// ---------------------------------------------------------------------------
async function buildLancer(mats) {
  const raw = readFileSync(join(PUBLIC_DIR, 'hassault-weapon-fal.glb'));
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const gltf = await new Promise((res, rej) => new GLTFLoader().parse(ab, '', res, rej));

  gltf.scene.updateMatrixWorld(true);
  const geos = [];
  gltf.scene.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    const src = obj.geometry;
    const g = (src.index ? src.toNonIndexed() : src.clone()).clone();
    // Drop skinning attributes so it exports as a clean static rigid weapon prop
    g.deleteAttribute('skinIndex');
    g.deleteAttribute('skinWeight');
    if (obj.isSkinnedMesh && obj.skeleton) {
      obj.skeleton.pose();
      obj.updateMatrixWorld(true);
      const pos = g.attributes.position;
      const v = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        obj.applyBoneTransform(i, v);
        v.applyMatrix4(obj.matrixWorld);
        pos.setXYZ(i, v.x, v.y, v.z);
      }
    } else {
      g.applyMatrix4(obj.matrixWorld);
    }
    geos.push(g);
  });

  const merged = mergeGeometries(geos, false);
  merged.computeBoundingBox();
  const sz = merged.boundingBox.getSize(new THREE.Vector3());
  // Determine which axis is longest in FAL_Rifle (measured: Y = 2.30, Z = 0.42, X = 0.13)
  // Rotate so longest axis lies along Z, barrel pointing down -Z, top (+height) pointing +Y.
  if (sz.y > sz.z && sz.y > sz.x) {
    merged.rotateX(-Math.PI / 2);
  }
  merged.computeBoundingBox();
  // Verify barrel direction: narrower slice must be at min.z (-Z); flip 180 around Y if reversed.
  const pos = merged.attributes.position;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const win = (maxZ - minZ) * 0.05;
  const girthAt = (z0, z1) => {
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const z = pos.getZ(i);
      if (z < z0 || z > z1) continue;
      const x = pos.getX(i);
      const y = pos.getY(i);
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    return Math.hypot(x1 - x0, y1 - y0);
  };
  if (girthAt(minZ, minZ + win) > girthAt(maxZ - win, maxZ)) {
    merged.rotateY(Math.PI);
  }
  // Ensure upright (+Y is top of rifle where sights sit, -Y is pistol grip / magazine)
  merged.computeBoundingBox();
  const midY = (merged.boundingBox.min.y + merged.boundingBox.max.y) * 0.5;
  let aboveCount = 0;
  let belowCount = 0;
  for (let i = 0; i < pos.count; i++) {
    if (pos.getY(i) > midY) aboveCount++;
    else belowCount++;
  }
  // Rifle receivers pack most vertices in the upper half; if upside down, roll PI around Z.
  if (belowCount > aboveCount * 1.6) {
    merged.rotateZ(Math.PI);
  }

  // Scale to 2.34 cubes length and align rear stock to z = +0.04, bottom to y = 0.0
  merged.computeBoundingBox();
  const curLen = merged.boundingBox.max.z - merged.boundingBox.min.z;
  const s = 2.34 / Math.max(curLen, 1e-4);
  merged.scale(s, s, s);
  merged.computeBoundingBox();
  const cx = (merged.boundingBox.min.x + merged.boundingBox.max.x) * 0.5;
  merged.translate(-cx, -merged.boundingBox.min.y, 0.04 - merged.boundingBox.max.z);
  merged.computeVertexNormals();

  // Generate clean planar UVs for brushed gunmetal PBR texture
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uvs[i * 2] = pos.getZ(i) * 1.4;
    uvs[i * 2 + 1] = pos.getY(i) * 1.4 + pos.getX(i);
  }
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  const root = new THREE.Group();
  root.name = 'HalonLancerFal';
  const rifleMesh = new THREE.Mesh(merged, mats.darkSteel);
  rifleMesh.name = 'HalonLancerBody';
  root.add(rifleMesh);

  // Add tactical top optic rail + holographic sight housing to distinguish CT Lancer silhouette
  const extras = new PartBuilder();
  extras.picatinny(-0.55, -1.05, 0.56, 0.072, mats.olivePolymer);
  extras.box(0.088, 0.085, 0.18, mats.olivePolymer, { pos: [0, 0.61, -0.78] });
  extras.box(0.064, 0.056, 0.014, mats.lens, { pos: [0, 0.62, -0.87] });
  const extraScene = extras.toScene('HalonLancerOptic');
  for (const child of [...extraScene.children]) root.add(child);

  await exportGlb(root, join(PUBLIC_DIR, 'hassault-weapon-lancer.glb'));
}

// ---------------------------------------------------------------------------
// 5. HALON Lancer-S (Silenced M4A1-S) — `hassault-weapon-lancer-s.glb`
// ---------------------------------------------------------------------------
async function buildLancerSilenced(mats) {
  // High-detail silenced M4A1-S carbine with integrated carry-handle / rail + long knurled suppressor
  const b = new PartBuilder();
  // Crane SOPMOD collapsible buttstock (z: +0.04..-0.54)
  b.box(0.12, 0.36, 0.07, mats.polymer, { pos: [0, 0.3, 0.0] }, [3, 6, 3]);
  b.box(0.135, 0.16, 0.44, mats.olivePolymer, { pos: [0, 0.39, -0.24] }, [3, 3, 5]);
  b.cylZ(0.042, 0.042, 0.52, mats.darkSteel, { pos: [0, 0.41, -0.28] }, 16, 4);
  // AR-15 / M4A1-S forged upper & lower receiver (z: -0.50..-1.16)
  b.box(0.112, 0.185, 0.66, mats.darkSteel, { pos: [0, 0.39, -0.83] }, [3, 3, 8]);
  // Classic M4A1-S removable carry handle & aperture rear sight
  b.box(0.068, 0.04, 0.48, mats.darkSteel, { pos: [0, 0.555, -0.78] });
  b.box(0.068, 0.075, 0.08, mats.darkSteel, { pos: [0, 0.51, -0.58] });
  b.box(0.068, 0.075, 0.08, mats.darkSteel, { pos: [0, 0.51, -0.98] });
  // Forward assist & brass deflector on right side
  b.cylZ(0.018, 0.02, 0.08, mats.silverSteel, { pos: [0.062, 0.43, -0.62], rot: [0, -0.25, 0] });
  // Ergonomic A2 pistol grip & trigger guard (primary grip [0, 0.28, -0.56])
  b.box(0.088, 0.31, 0.135, mats.polymer, { pos: [0, 0.18, -0.58], rot: [0.27, 0, 0] }, [2, 4, 3]);
  b.box(0.034, 0.016, 0.13, mats.darkSteel, { pos: [0, 0.255, -0.7] });
  b.box(0.018, 0.052, 0.02, mats.silverSteel, { pos: [0, 0.28, -0.68], rot: [0.3, 0, 0] });
  // STANAG 20-round M4A1-S box magazine (sleeker, slightly shorter curve than 30-rd)
  b.curvedMag({
    width: 0.078,
    depth: 0.165,
    length: 0.38,
    curveRad: 0.22,
    startZ: -0.98,
    startY: 0.28,
    mat: mats.silverSteel,
    ribs: 3,
  });
  // Quad-rail RIS handguard + rail covers (support grip [0, 0.44, -1.50])
  b.cylZ(0.072, 0.076, 0.62, mats.darkSteel, { pos: [0, 0.425, -1.47] }, 16, 6);
  b.picatinny(-1.18, -1.75, 0.505, 0.068, mats.darkSteel);
  b.box(0.158, 0.07, 0.44, mats.olivePolymer, { pos: [0, 0.425, -1.46] });
  // A-frame front sight post (z: -1.86)
  b.box(0.036, 0.15, 0.09, mats.darkSteel, { pos: [0, 0.5, -1.86], rot: [0.15, 0, 0] });
  // Barrel + stepped QD collar + long knurled M4A1-S tactical suppressor (-1.95..-2.68)
  b.cylZ(0.026, 0.028, 0.28, mats.darkSteel, { pos: [0, 0.425, -1.9] }, 20, 4);
  b.cylZ(0.044, 0.038, 0.08, mats.silverSteel, { pos: [0, 0.425, -2.06] }, 24, 3);
  // Main knurled silencer canister tapering subtly at the -Z front endcap
  b.cylZ(0.052, 0.054, 0.54, mats.suppressor, { pos: [0, 0.425, -2.37] }, 28, 10);
  b.cylZ(0.038, 0.052, 0.05, mats.darkSteel, { pos: [0, 0.425, -2.665] }, 24, 4);

  await exportGlb(b.toScene('HalonLancerSilenced'), join(PUBLIC_DIR, 'hassault-weapon-lancer-s.glb'));
}

// ---------------------------------------------------------------------------
// 6. Scout (SSG 08 Lightweight Bolt-Action Sniper) — `hassault-weapon-scout.glb`
// ---------------------------------------------------------------------------
async function buildScout(mats) {
  const b = new PartBuilder();
  // Skeletonized tactical polymer stock + elevated cheek riser (z: +0.04..-0.65)
  b.box(0.11, 0.38, 0.075, mats.polymer, { pos: [0, 0.27, 0.0] }, [3, 6, 3]);
  b.box(0.096, 0.14, 0.52, mats.olivePolymer, { pos: [0, 0.35, -0.28] }, [3, 3, 5]);
  b.box(0.088, 0.09, 0.5, mats.olivePolymer, { pos: [0, 0.14, -0.28], rot: [0.14, 0, 0] });
  b.box(0.105, 0.075, 0.28, mats.polymer, { pos: [0, 0.44, -0.24] });
  // Pistol grip & trigger guard (primary grip [0.02, 0.26, -0.62])
  b.box(0.086, 0.29, 0.13, mats.polymer, { pos: [0, 0.18, -0.6], rot: [0.24, 0, 0] }, [2, 4, 3]);
  b.box(0.032, 0.016, 0.13, mats.darkSteel, { pos: [0, 0.245, -0.72] });
  // Machined cylindrical bolt-action receiver + right-side bolt handle & tactical knob
  b.cylZ(0.054, 0.056, 0.62, mats.darkSteel, { pos: [0, 0.41, -0.86] }, 20, 6);
  b.box(0.108, 0.13, 0.96, mats.olivePolymer, { pos: [0, 0.34, -1.04] }, [3, 3, 8]);
  b.cylY(0.013, 0.013, 0.11, mats.silverSteel, {
    pos: [0.08, 0.39, -0.7],
    rot: [0, 0, Math.PI / 2.3],
  });
  b.cylY(0.026, 0.022, 0.045, mats.polymer, {
    pos: [0.13, 0.37, -0.7],
    rot: [0, 0, Math.PI / 2.3],
  });
  // Flush detachable 10-round scout box magazine
  b.box(0.076, 0.16, 0.22, mats.polymer, { pos: [0, 0.22, -0.96], rot: [0.06, 0, 0] });
  // Dual scope rings + slim medium-power SSG 08 optical scope
  b.picatinny(-0.62, -1.16, 0.475, 0.066, mats.darkSteel);
  b.box(0.072, 0.075, 0.045, mats.darkSteel, { pos: [0, 0.52, -0.74] });
  b.box(0.072, 0.075, 0.045, mats.darkSteel, { pos: [0, 0.52, -1.04] });
  b.cylZ(0.04, 0.04, 0.54, mats.darkSteel, { pos: [0, 0.555, -0.9] }, 20, 6);
  b.cylZ(0.056, 0.04, 0.16, mats.darkSteel, { pos: [0, 0.555, -1.24] }, 20, 4);
  b.cylZ(0.048, 0.04, 0.11, mats.darkSteel, { pos: [0, 0.555, -0.58] }, 20, 3);
  b.cylZ(0.05, 0.05, 0.012, mats.lens, { pos: [0, 0.555, -1.32] }, 18, 1);
  // Folded bipod legs under forend (support grip [0, 0.32, -1.42])
  b.cylZ(0.014, 0.014, 0.36, mats.darkSteel, { pos: [0.052, 0.28, -1.58] }, 10, 3);
  b.cylZ(0.014, 0.014, 0.36, mats.darkSteel, { pos: [-0.052, 0.28, -1.58] }, 10, 3);
  // Long free-floated fluted stainless/blued match barrel tapering cleanly to -2.60
  b.cylZ(0.025, 0.036, 1.44, mats.silverSteel, { pos: [0, 0.41, -1.88] }, 24, 10);
  b.cylZ(0.031, 0.031, 0.09, mats.darkSteel, { pos: [0, 0.41, -2.57] }, 24, 5);

  await exportGlb(b.toScene('ScoutRifle'), join(PUBLIC_DIR, 'hassault-weapon-scout.glb'));
}

// ---------------------------------------------------------------------------
// 7. Breacher (XM1014 / M1014 Semi-Auto Combat Shotgun) — `hassault-weapon-breacher.glb`
// ---------------------------------------------------------------------------
async function buildBreacher(mats) {
  const b = new PartBuilder();
  // Collapsible M1014 rubber buttpad + angled cheek piece + twin steel stock rods (z: +0.04..-0.54)
  b.box(0.12, 0.38, 0.08, mats.polymer, { pos: [0, 0.27, 0.0] }, [3, 6, 3]);
  b.box(0.105, 0.15, 0.3, mats.polymer, { pos: [0, 0.35, -0.18], rot: [-0.08, 0, 0] });
  b.cylZ(0.016, 0.016, 0.5, mats.silverSteel, { pos: [0.044, 0.36, -0.28] }, 12, 4);
  b.cylZ(0.016, 0.016, 0.5, mats.silverSteel, { pos: [-0.044, 0.36, -0.28] }, 12, 4);
  // Pistol grip & trigger guard (primary grip [0, 0.27, -0.55])
  b.box(0.092, 0.31, 0.14, mats.polymer, { pos: [0, 0.18, -0.56], rot: [0.26, 0, 0] }, [2, 4, 3]);
  b.box(0.036, 0.018, 0.13, mats.darkSteel, { pos: [0, 0.255, -0.68] });
  // Anodized semi-auto shotgun receiver + oversized bolt handle (z: -0.50..-1.18)
  b.box(0.126, 0.185, 0.68, mats.darkSteel, { pos: [0, 0.385, -0.84] }, [3, 3, 8]);
  b.picatinny(-0.56, -1.08, 0.488, 0.072, mats.darkSteel);
  b.cylY(0.015, 0.015, 0.08, mats.silverSteel, {
    pos: [0.09, 0.41, -0.88],
    rot: [0, 0, Math.PI / 2],
  });
  // Side-mounted 4-shell tactical carrier saddle (red 12-gauge shells + brass rims!)
  b.box(0.018, 0.11, 0.3, mats.polymer, { pos: [-0.07, 0.385, -0.84] });
  for (let s = 0; s < 4; s++) {
    const sz = -0.73 - s * 0.072;
    b.cylY(0.022, 0.022, 0.125, mats.shellRed, { pos: [-0.085, 0.385, sz] }, 12);
    b.cylY(0.024, 0.024, 0.028, mats.brass, { pos: [-0.085, 0.44, sz] }, 12);
  }
  // Ghost-ring rear sight
  b.box(0.078, 0.048, 0.06, mats.darkSteel, { pos: [0, 0.515, -0.6] });
  // Ergonomic angled polymer semi-auto forend (support grip [0, 0.36, -1.55])
  b.box(0.134, 0.13, 0.64, mats.olivePolymer, { pos: [0, 0.355, -1.52] }, [3, 3, 6]);
  // Heavy 18.5" 12ga barrel extending to -2.44 + under-barrel mag tube ending at -2.22
  // (leaving the final 0.22 cubes as pure narrow 12ga barrel + breacher choke for girth ratio!)
  b.cylZ(0.036, 0.038, 1.28, mats.darkSteel, { pos: [0, 0.43, -1.81] }, 24, 10);
  b.cylZ(0.032, 0.033, 1.04, mats.silverSteel, { pos: [0, 0.345, -1.7] }, 18, 6);
  // Barrel/mag clamp & front blade sight at -2.18
  b.box(0.082, 0.13, 0.045, mats.darkSteel, { pos: [0, 0.39, -2.18] });
  b.box(0.026, 0.055, 0.05, mats.darkSteel, { pos: [0, 0.485, -2.22] });
  // Extended tactical breacher choke at -2.43
  b.cylZ(0.039, 0.039, 0.08, mats.silverSteel, { pos: [0, 0.43, -2.42] }, 24, 4);

  await exportGlb(b.toScene('BreacherShotgun'), join(PUBLIC_DIR, 'hassault-weapon-breacher.glb'));
}

// ---------------------------------------------------------------------------
// 8. AK-47 (Classic 7.62×39mm) — `hassault-weapon-ak47.glb`
// ---------------------------------------------------------------------------
async function buildAk47(mats) {
  const b = new PartBuilder();
  // Iconic sloped laminated walnut stock & stamped steel buttplate (z: +0.06..-0.64)
  b.box(0.09, 0.24, 0.05, mats.darkSteel, { pos: [0, 0.25, 0.04] }, [2, 4, 2]);
  b.box(0.094, 0.21, 0.68, mats.walnut, { pos: [0, 0.28, -0.31], rot: [0.1, 0, 0] }, [3, 4, 8]);
  // Wooden pistol grip (primary grip [0, 0.28, -0.58])
  b.box(0.082, 0.30, 0.13, mats.walnut, { pos: [0, 0.16, -0.59], rot: [0.28, 0, 0] }, [2, 4, 3]);
  b.box(0.032, 0.018, 0.14, mats.darkSteel, { pos: [0, 0.24, -0.71] });
  // Stamped steel receiver & ribbed dust cover (z: -0.60..-1.34)
  b.box(0.115, 0.19, 0.74, mats.darkSteel, { pos: [0, 0.38, -0.97] }, [3, 3, 8]);
  b.box(0.102, 0.065, 0.66, mats.silverSteel, { pos: [0, 0.495, -0.94] }, [3, 2, 8]);
  for (let r = 0; r < 4; r++) {
    b.box(0.108, 0.012, 0.035, mats.darkSteel, { pos: [0, 0.528, -0.72 - r * 0.13] }, [2, 1, 1]);
  }
  // Right-side bolt carrier charging handle
  b.box(0.05, 0.025, 0.075, mats.silverSteel, { pos: [0.075, 0.41, -1.04] });
  // Classic curved 30-rd ribbed steel banana magazine
  b.curvedMag({
    width: 0.072,
    depth: 0.165,
    length: 0.58,
    curveRad: 0.58,
    startZ: -1.16,
    startY: 0.29,
    mat: mats.darkSteel,
    ribs: 5,
  });
  // Lower & upper walnut handguard (support grip [0, 0.36, -1.58])
  b.box(0.112, 0.125, 0.50, mats.walnut, { pos: [0, 0.35, -1.58] }, [3, 3, 6]);
  b.box(0.095, 0.075, 0.46, mats.walnut, { pos: [0, 0.465, -1.58] }, [3, 2, 6]);
  // Rear tangent leaf sight block
  b.box(0.078, 0.06, 0.16, mats.darkSteel, { pos: [0, 0.515, -1.26] });
  // Gas tube + barrel extending cleanly to -2.56 with iconic slant muzzle brake
  b.cylZ(0.026, 0.028, 0.72, mats.darkSteel, { pos: [0, 0.475, -1.86] }, 16, 6);
  b.cylZ(0.028, 0.030, 1.18, mats.darkSteel, { pos: [0, 0.395, -1.94] }, 20, 10);
  // Gas block
  b.box(0.068, 0.12, 0.08, mats.darkSteel, { pos: [0, 0.435, -2.14] });
  // Under-barrel cleaning rod
  b.cylZ(0.008, 0.008, 0.80, mats.silverSteel, { pos: [0, 0.352, -2.02] }, 8, 4);
  // Front sight hood at -2.38
  b.box(0.045, 0.14, 0.07, mats.darkSteel, { pos: [0, 0.47, -2.38] });
  // Slanted muzzle brake
  b.cylZ(0.033, 0.033, 0.10, mats.darkSteel, { pos: [0, 0.395, -2.54], rot: [0.22, 0, 0] }, 18, 4);

  await exportGlb(b.toScene('Ak47Rifle'), join(PUBLIC_DIR, 'hassault-weapon-ak47.glb'));
}

// ---------------------------------------------------------------------------
// 9. P90 (Bullpup 50-rd PDW) — `hassault-weapon-p90.glb`
// ---------------------------------------------------------------------------
async function buildP90(mats) {
  const b = new PartBuilder();
  // Compact bullpup polymer body (z: +0.02..-1.32)
  b.box(0.135, 0.38, 0.10, mats.polymer, { pos: [0, 0.28, -0.02] }, [3, 6, 3]);
  b.box(0.13, 0.32, 0.96, mats.olivePolymer, { pos: [0, 0.31, -0.54] }, [3, 5, 10]);
  // Ergonomic forward thumbhole bridge & grip
  b.box(0.105, 0.24, 0.18, mats.polymer, { pos: [0, 0.18, -0.78], rot: [0.22, 0, 0] }, [2, 4, 3]);
  b.box(0.115, 0.26, 0.16, mats.olivePolymer, { pos: [0, 0.20, -1.04], rot: [-0.25, 0, 0] }, [2, 4, 3]);
  // Signature horizontal top-mounted 50-round translucent-tinted magazine
  b.box(0.125, 0.072, 0.72, mats.silverSteel, { pos: [0, 0.495, -0.52] }, [3, 2, 8]);
  b.box(0.129, 0.025, 0.06, mats.brass, { pos: [0, 0.495, -0.82] });
  // Elevated integrated optic bridge & reflex housing
  b.box(0.088, 0.14, 0.34, mats.darkSteel, { pos: [0, 0.56, -0.96] }, [2, 3, 5]);
  b.box(0.055, 0.048, 0.02, mats.lens, { pos: [0, 0.57, -1.12] });
  // Side tactical rails
  b.box(0.02, 0.032, 0.22, mats.darkSteel, { pos: [0.078, 0.42, -1.08] });
  b.box(0.02, 0.032, 0.22, mats.darkSteel, { pos: [-0.078, 0.42, -1.08] });
  // Stubby recessed bullpup barrel + conical muzzle booster extending to -1.56
  b.cylZ(0.028, 0.030, 0.44, mats.darkSteel, { pos: [0, 0.38, -1.30] }, 20, 6);
  b.cylZ(0.038, 0.026, 0.10, mats.silverSteel, { pos: [0, 0.38, -1.52] }, 20, 4);

  await exportGlb(b.toScene('P90Pdw'), join(PUBLIC_DIR, 'hassault-weapon-p90.glb'));
}

// ---------------------------------------------------------------------------
// 10. FAMAS F1 (Bullpup Carry-Handle Rifle) — `hassault-weapon-famas.glb`
// ---------------------------------------------------------------------------
async function buildFamas(mats) {
  const b = new PartBuilder();
  // Bullpup polymer buttstock & rear receiver (z: +0.02..-0.80)
  b.box(0.115, 0.34, 0.09, mats.polymer, { pos: [0, 0.27, -0.02] }, [3, 5, 3]);
  b.box(0.11, 0.24, 0.88, mats.polymer, { pos: [0, 0.34, -0.48] }, [3, 4, 8]);
  // Straight 25-round steel magazine tucked behind pistol grip
  b.box(0.072, 0.44, 0.16, mats.darkSteel, { pos: [0, 0.08, -0.30] }, [2, 5, 3]);
  // Pistol grip (primary grip [0, 0.26, -0.82])
  b.box(0.082, 0.28, 0.13, mats.polymer, { pos: [0, 0.16, -0.82], rot: [0.2, 0, 0] }, [2, 4, 3]);
  b.box(0.04, 0.02, 0.18, mats.polymer, { pos: [0, 0.23, -0.96] });
  // Signature tall hollow carry handle spanning receiver
  b.box(0.076, 0.055, 1.02, mats.polymer, { pos: [0, 0.62, -0.78] }, [2, 2, 10]);
  b.box(0.068, 0.18, 0.09, mats.polymer, { pos: [0, 0.53, -0.34], rot: [-0.28, 0, 0] });
  b.box(0.068, 0.18, 0.09, mats.polymer, { pos: [0, 0.53, -1.24], rot: [0.28, 0, 0] });
  b.box(0.045, 0.10, 0.06, mats.darkSteel, { pos: [0, 0.54, -0.78] });
  // Forend + folded side bipod legs (support grip [0, 0.32, -1.32])
  b.box(0.105, 0.16, 0.58, mats.olivePolymer, { pos: [0, 0.34, -1.16] }, [3, 3, 6]);
  b.cylZ(0.015, 0.015, 0.72, mats.silverSteel, { pos: [0.068, 0.42, -1.42] }, 10, 4);
  b.cylZ(0.015, 0.015, 0.72, mats.silverSteel, { pos: [-0.068, 0.42, -1.42] }, 10, 4);
  // Slim French barrel + birdcage flash hider to -2.28
  b.cylZ(0.024, 0.026, 0.86, mats.darkSteel, { pos: [0, 0.38, -1.82] }, 20, 8);
  b.cylZ(0.032, 0.030, 0.12, mats.darkSteel, { pos: [0, 0.38, -2.24] }, 18, 4);

  await exportGlb(b.toScene('FamasF1'), join(PUBLIC_DIR, 'hassault-weapon-famas.glb'));
}

// ---------------------------------------------------------------------------
// 11. Galil AR (Skeleton-Stock Assault Rifle) — `hassault-weapon-galil.glb`
// ---------------------------------------------------------------------------
async function buildGalil(mats) {
  const b = new PartBuilder();
  // Tubular folding skeleton stock (z: +0.04..-0.60)
  b.box(0.095, 0.30, 0.06, mats.darkSteel, { pos: [0, 0.27, 0.02] }, [2, 5, 2]);
  b.cylZ(0.016, 0.016, 0.62, mats.silverSteel, { pos: [0, 0.39, -0.29] }, 12, 4);
  b.cylZ(0.014, 0.014, 0.60, mats.silverSteel, { pos: [0, 0.18, -0.29], rot: [-0.14, 0, 0] }, 12, 4);
  // Pistol grip (primary grip [0, 0.26, -0.58])
  b.box(0.084, 0.30, 0.13, mats.polymer, { pos: [0, 0.16, -0.59], rot: [0.24, 0, 0] }, [2, 4, 3]);
  // Milled steel receiver (z: -0.60..-1.30)
  b.box(0.118, 0.185, 0.70, mats.darkSteel, { pos: [0, 0.38, -0.95] }, [3, 3, 8]);
  b.box(0.096, 0.055, 0.62, mats.darkSteel, { pos: [0, 0.49, -0.95] }, [2, 2, 6]);
  // Upturned charging handle
  b.cylY(0.014, 0.014, 0.075, mats.silverSteel, { pos: [0.072, 0.45, -1.02] }, 10);
  // Long curved 35-rd steel magazine
  b.curvedMag({
    width: 0.068,
    depth: 0.155,
    length: 0.64,
    curveRad: 0.46,
    startZ: -1.12,
    startY: 0.29,
    mat: mats.darkSteel,
    ribs: 3,
  });
  // Vented olive tactical handguard (support grip [0, 0.36, -1.56])
  b.box(0.118, 0.135, 0.56, mats.olivePolymer, { pos: [0, 0.365, -1.54] }, [3, 3, 6]);
  b.box(0.122, 0.03, 0.44, mats.darkSteel, { pos: [0, 0.425, -1.54] });
  // Barrel, gas tube & muzzle brake extending to -2.48
  b.cylZ(0.022, 0.024, 0.68, mats.darkSteel, { pos: [0, 0.465, -1.84] }, 14, 6);
  b.cylZ(0.026, 0.028, 1.12, mats.darkSteel, { pos: [0, 0.385, -1.90] }, 20, 10);
  b.box(0.044, 0.12, 0.06, mats.darkSteel, { pos: [0, 0.46, -2.28] });
  b.cylZ(0.032, 0.032, 0.10, mats.silverSteel, { pos: [0, 0.385, -2.45] }, 18, 4);

  await exportGlb(b.toScene('GalilAr'), join(PUBLIC_DIR, 'hassault-weapon-galil.glb'));
}

// ---------------------------------------------------------------------------
// 12. USP-S (Tactical Suppressed Sidearm) — `hassault-weapon-usp-s.glb`
// ---------------------------------------------------------------------------
async function buildUspS(mats) {
  const b = new PartBuilder();
  // Polymer lower frame & angled grip (primary grip [0, 0.18, -0.09])
  b.box(0.072, 0.25, 0.115, mats.polymer, { pos: [0, 0.13, -0.08], rot: [0.22, 0, 0] }, [2, 4, 3]);
  b.box(0.068, 0.06, 0.36, mats.polymer, { pos: [0, 0.27, -0.22] }, [2, 2, 5]);
  b.box(0.028, 0.015, 0.11, mats.polymer, { pos: [0, 0.20, -0.21] });
  // Angular HK USP steel slide
  b.box(0.074, 0.095, 0.42, mats.darkSteel, { pos: [0, 0.34, -0.22] }, [3, 3, 6]);
  // Raised tritium suppressor-height sights
  b.box(0.052, 0.032, 0.024, mats.silverSteel, { pos: [0, 0.40, -0.05] });
  b.box(0.022, 0.032, 0.024, mats.silverSteel, { pos: [0, 0.40, -0.40] });
  // Threaded barrel & long matte knurled suppressor extending cleanly to -0.86
  b.cylZ(0.019, 0.019, 0.10, mats.silverSteel, { pos: [0, 0.34, -0.46] }, 16, 4);
  b.cylZ(0.035, 0.035, 0.38, mats.suppressor, { pos: [0, 0.34, -0.68] }, 24, 8);
  b.cylZ(0.036, 0.036, 0.03, mats.darkSteel, { pos: [0, 0.34, -0.86] }, 24, 2);

  await exportGlb(b.toScene('UspSuppressed'), join(PUBLIC_DIR, 'hassault-weapon-usp-s.glb'));
}

// ---------------------------------------------------------------------------
// 13. M249 SAW (Squad Automatic Weapon LMG) — `hassault-weapon-m249.glb`
// ---------------------------------------------------------------------------
async function buildM249(mats) {
  const b = new PartBuilder();
  // Heavy skeletal LMG stock & shoulder brace (z: +0.06..-0.60)
  b.box(0.115, 0.34, 0.08, mats.polymer, { pos: [0, 0.27, 0.02] }, [3, 5, 3]);
  b.box(0.10, 0.14, 0.58, mats.polymer, { pos: [0, 0.33, -0.28] }, [3, 3, 6]);
  b.cylZ(0.018, 0.018, 0.48, mats.darkSteel, { pos: [0, 0.20, -0.26], rot: [-0.14, 0, 0] }, 12, 4);
  // Pistol grip (primary grip [0, 0.25, -0.58])
  b.box(0.088, 0.30, 0.14, mats.polymer, { pos: [0, 0.16, -0.58], rot: [0.24, 0, 0] }, [2, 4, 3]);
  // Heavy boxy receiver & hinged top feed tray cover (z: -0.56..-1.40)
  b.box(0.16, 0.24, 0.84, mats.darkSteel, { pos: [0, 0.39, -0.98] }, [4, 4, 10]);
  b.picatinny(-0.62, -1.30, 0.525, 0.085, mats.darkSteel);
  // Brass belt feed strip hanging from left feed tray
  b.box(0.03, 0.075, 0.14, mats.brass, { pos: [-0.095, 0.38, -1.04], rot: [0, 0, 0.35] });
  // Signature olive 100-round box drum magazine underneath receiver
  b.box(0.185, 0.32, 0.26, mats.olivePolymer, { pos: [0, 0.14, -1.08] }, [4, 5, 5]);
  b.box(0.15, 0.05, 0.22, mats.darkSteel, { pos: [0, 0.30, -1.08] });
  // Ventilated heat shroud & heavy carry handle (support grip [0, 0.34, -1.62])
  b.box(0.145, 0.16, 0.56, mats.darkSteel, { pos: [0, 0.40, -1.64] }, [3, 3, 7]);
  b.box(0.13, 0.06, 0.48, mats.polymer, { pos: [0, 0.29, -1.60] });
  b.box(0.042, 0.12, 0.14, mats.polymer, { pos: [0.05, 0.56, -1.48], rot: [0, 0, -0.25] });
  // Folded under-barrel bipod legs
  b.cylZ(0.018, 0.018, 0.56, mats.darkSteel, { pos: [0.058, 0.26, -1.96] }, 10, 4);
  b.cylZ(0.018, 0.018, 0.56, mats.darkSteel, { pos: [-0.058, 0.26, -1.96] }, 10, 4);
  // Long heavy SAW barrel + gas regulator + birdcage flash hider to -2.66
  b.cylZ(0.032, 0.036, 1.18, mats.darkSteel, { pos: [0, 0.41, -2.06] }, 22, 10);
  b.cylZ(0.026, 0.026, 0.48, mats.silverSteel, { pos: [0, 0.33, -1.98] }, 14, 4);
  b.box(0.052, 0.14, 0.07, mats.darkSteel, { pos: [0, 0.49, -2.42] });
  b.cylZ(0.038, 0.036, 0.12, mats.silverSteel, { pos: [0, 0.41, -2.62] }, 20, 4);

  await exportGlb(b.toScene('M249Saw'), join(PUBLIC_DIR, 'hassault-weapon-m249.glb'));
}

async function main() {
  const mats = await makeMaterials();
  await buildHandCannon(mats);
  await buildSmg(mats);
  await buildRaider(mats);
  await buildLancer(mats);
  await buildLancerSilenced(mats);
  await buildScout(mats);
  await buildBreacher(mats);
  await buildAk47(mats);
  await buildP90(mats);
  await buildFamas(mats);
  await buildGalil(mats);
  await buildUspS(mats);
  await buildM249(mats);
  console.log('hassault: all 13 dedicated weapon GLBs built successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
