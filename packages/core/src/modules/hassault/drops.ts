/**
 * 3D rendering for floor weapons (`ModeShared.drops`) and the C4 objective
 * (`ModeShared.bomb` in `dropped`, `planted`, and `defused` states).
 *
 * Purely a renderer, like `KitPool`: draws what the authoritative snapshot
 * reports without predicting pickups or state transitions client-side.
 */
import type * as THREE from 'three';

import { computeLocalBox, loadWeaponModel, WEAPON_MODEL_URLS } from './models/weapons';
import type { ModeBomb, ModeDrop } from './net';
import { visualId, weaponIdAt } from './weapon-visuals';

const HOVER = 0.3;
const PLANTED_FLOOR_OFFSET = 0.075;
const BOB = 0.06;
const BOB_SPEED = 2.2;
const SPIN_SPEED = 1.2;
/** Dropped C4 beacon rate (Hz). */
const DROPPED_BLINK_HZ = 1.2;

/** Fallback box lengths/colours while a weapon GLB is loading (or in headless tests). */
const GUN_LENGTH: Record<number, number> = { 2: 0.9, 3: 0.75, 4: 1.25 };
const GUN_COLOUR: Record<number, number> = { 2: 0x4b5563, 3: 0x7c5a3a, 4: 0x3f4f3a };
const FALLBACK_LENGTH = 0.9;
const FALLBACK_COLOUR = 0x4b5563;

interface LiveGun {
  group: THREE.Group;
  pivot: THREE.Group;
  fallback: THREE.Mesh;
  prop: THREE.Object3D | null;
  slot: number;
  disposed: boolean;
}

interface LiveBomb {
  group: THREE.Group;
  satchel: THREE.Group;
  led: THREE.Mesh;
  ledMat: THREE.MeshBasicMaterial;
  screenMat: THREE.MeshBasicMaterial;
  ring: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  state: 'dropped' | 'planted' | 'defused';
  fuseIn: number | undefined;
}

/** Planted C4 blink frequency (Hz) accelerating as detonation approaches. */
export function plantedBlinkHz(fuseIn: number | undefined): number {
  if (fuseIn === undefined) return 1.0;
  if (fuseIn <= 3) return 8.3;
  if (fuseIn <= 8) return 4.0;
  if (fuseIn <= 15) return 2.0;
  if (fuseIn <= 25) return 1.33;
  return 1.0;
}

export class DropPool {
  private readonly three: typeof THREE;
  private readonly scene: THREE.Scene;
  private readonly gunGeoms = new Map<number, THREE.BufferGeometry>();
  private readonly gunMats = new Map<number, THREE.Material>();

  // Shared C4 satchel geometries & materials
  private readonly chargeGeom: THREE.BufferGeometry;
  private readonly chargeMat: THREE.Material;
  private readonly strapGeom: THREE.BufferGeometry;
  private readonly strapMat: THREE.Material;
  private readonly keypadGeom: THREE.BufferGeometry;
  private readonly keypadMat: THREE.Material;
  private readonly screenGeom: THREE.BufferGeometry;
  private readonly wireGeom: THREE.BufferGeometry;
  private readonly wireMat: THREE.Material;
  private readonly ledGeom: THREE.BufferGeometry;
  private readonly ringGeom: THREE.BufferGeometry;

  /** Pre-allocated bomb site PointLight so light count never changes mid-round. */
  private readonly bombLight: THREE.PointLight;
  private dynamicLights = false;

  private guns = new Map<string, LiveGun>();
  private bomb: LiveBomb | null = null;
  private phase = 0;
  private clock = 0;
  private ringPhase = 0;

  constructor(three: typeof THREE, scene: THREE.Scene) {
    this.three = three;
    this.scene = scene;

    this.chargeGeom = new three.BoxGeometry(0.52, 0.14, 0.17);
    this.chargeMat = new three.MeshLambertMaterial({ color: 0x5c6448 });
    this.strapGeom = new three.BoxGeometry(0.1, 0.155, 0.37);
    this.strapMat = new three.MeshLambertMaterial({ color: 0x23272e });
    this.keypadGeom = new three.BoxGeometry(0.24, 0.06, 0.2);
    this.keypadMat = new three.MeshLambertMaterial({ color: 0x181b20 });
    this.screenGeom = new three.BoxGeometry(0.15, 0.015, 0.075);
    this.wireGeom = new three.BoxGeometry(0.18, 0.02, 0.025);
    this.wireMat = new three.MeshBasicMaterial({ color: 0xd93829 });
    this.ledGeom = new three.SphereGeometry(0.042, 8, 6);
    this.ringGeom = new three.RingGeometry(0.26, 0.35, 24);

    this.bombLight = new three.PointLight(0xff2e24, 0, 10, 2);
    this.bombLight.castShadow = false;
    this.bombLight.visible = false;
    this.scene.add(this.bombLight);
  }

  /** Toggle dynamic PointLight visibility on graphics tier changes only. */
  setDynamicLights(enabled: boolean): void {
    if (this.dynamicLights === enabled) return;
    this.dynamicLights = enabled;
    this.bombLight.visible = enabled;
    if (!enabled) this.bombLight.intensity = 0;
  }

  sync(drops: ModeDrop[] | undefined, bomb: ModeBomb | undefined): void {
    const seen = new Set<string>();
    for (const drop of drops ?? []) {
      seen.add(drop.id);
      let live = this.guns.get(drop.id);
      if (!live) {
        live = this.createGun(drop.slot);
        this.guns.set(drop.id, live);
      }
      live.group.position.set(drop.x, drop.z + HOVER, drop.y);
    }
    for (const [id, live] of this.guns) {
      if (!seen.has(id)) {
        this.removeGun(live);
        this.guns.delete(id);
      }
    }

    const activeState =
      bomb &&
      (bomb.state === 'dropped' || bomb.state === 'planted' || bomb.state === 'defused') &&
      bomb.x !== undefined &&
      bomb.y !== undefined
        ? bomb.state
        : null;

    if (!activeState || !bomb) {
      if (this.bomb) {
        this.scene.remove(this.bomb.group);
        this.disposeBombInstance(this.bomb);
        this.bomb = null;
      }
      this.bombLight.intensity = 0;
      return;
    }

    if (!this.bomb) {
      this.bomb = this.createBomb(activeState);
    }

    this.bomb.state = activeState;
    this.bomb.fuseIn = bomb.fuseIn;

    const bx = bomb.x ?? 0;
    const by = bomb.y ?? 0;
    const bz = bomb.z ?? 0;
    const yOffset = activeState === 'dropped' ? HOVER : PLANTED_FLOOR_OFFSET;
    this.bomb.group.position.set(bx, bz + yOffset, by);
    this.bombLight.position.set(bx, bz + 0.45, by);

    if (activeState !== 'dropped') {
      this.bomb.satchel.position.y = 0;
      this.bomb.satchel.rotation.y = 0;
    }
  }

  update(dt: number): void {
    this.phase += dt * BOB_SPEED;
    this.clock += dt;
    const dy = Math.sin(this.phase) * BOB;
    const rot = dt * SPIN_SPEED;

    for (const gun of this.guns.values()) {
      gun.pivot.position.y = dy;
      gun.pivot.rotation.y += rot;
    }

    if (!this.bomb) {
      this.bombLight.intensity = 0;
      return;
    }

    if (this.bomb.state === 'dropped') {
      this.bomb.satchel.position.y = dy;
      this.bomb.satchel.rotation.y += rot * 0.6;
      const lit = (this.clock * DROPPED_BLINK_HZ) % 1 < 0.45;
      this.bomb.led.visible = lit;
      this.bomb.ledMat.color.setHex(0xff5a36);
      this.bomb.screenMat.color.setHex(0x2e1f12);
      this.bomb.ring.visible = false;
      this.bombLight.intensity = 0;
    } else if (this.bomb.state === 'planted') {
      const hz = plantedBlinkHz(this.bomb.fuseIn);
      const cycle = (this.clock * hz) % 1;
      const lit = cycle < 0.42;
      this.bomb.led.visible = true;
      this.bomb.ledMat.color.setHex(lit ? 0xff2e24 : 0x450d0a);
      this.bomb.screenMat.color.setHex(lit ? 0x3b1212 : 0x16291e);

      // Expanding floor pulse ring synchronized to the C4 beep cadence
      this.ringPhase = cycle;
      const ringScale = 1 + this.ringPhase * 2.4;
      this.bomb.ring.visible = true;
      this.bomb.ring.scale.set(ringScale, ringScale, 1);
      this.bomb.ringMat.opacity = 0.55 * (1 - this.ringPhase);

      if (this.dynamicLights) {
        this.bombLight.color.setHex(0xff2e24);
        this.bombLight.intensity = lit ? 3.4 : 0.25;
      }
    } else {
      // Defused: steady cyan safe state
      this.bomb.led.visible = true;
      this.bomb.ledMat.color.setHex(0x38bdf8);
      this.bomb.screenMat.color.setHex(0x103445);
      this.bomb.ring.visible = false;
      this.bombLight.intensity = 0;
    }
  }

  dispose(): void {
    for (const gun of this.guns.values()) this.removeGun(gun);
    this.guns.clear();
    if (this.bomb) {
      this.scene.remove(this.bomb.group);
      this.disposeBombInstance(this.bomb);
      this.bomb = null;
    }
    this.scene.remove(this.bombLight);
    this.bombLight.dispose();
    for (const geom of this.gunGeoms.values()) geom.dispose();
    for (const mat of this.gunMats.values()) mat.dispose();
    this.chargeGeom.dispose();
    this.chargeMat.dispose();
    this.strapGeom.dispose();
    this.strapMat.dispose();
    this.keypadGeom.dispose();
    this.keypadMat.dispose();
    this.screenGeom.dispose();
    this.wireGeom.dispose();
    this.wireMat.dispose();
    this.ledGeom.dispose();
    this.ringGeom.dispose();
  }

  private createGun(slot: number): LiveGun {
    const three = this.three;
    const group = new three.Group();
    const pivot = new three.Group();
    const fallback = new three.Mesh(this.gunGeom(slot), this.gunMat(slot));
    fallback.castShadow = false;
    pivot.add(fallback);
    group.add(pivot);
    this.scene.add(group);

    const live: LiveGun = {
      group,
      pivot,
      fallback,
      prop: null,
      slot,
      disposed: false,
    };

    const exactId = weaponIdAt(slot);
    const modelId = exactId && exactId in WEAPON_MODEL_URLS ? exactId : visualId(slot);
    void loadWeaponModel(modelId)
      .then((asset) => {
        if (!asset || live.disposed) return;
        const clone = asset.prototype.clone(true);
        const box = computeLocalBox(three, clone);
        if (!box.isEmpty()) {
          const size = new three.Vector3();
          const center = new three.Vector3();
          box.getSize(size);
          box.getCenter(center);
          const longest = Math.max(size.x, size.y, size.z, 1e-3);
          const targetLen = GUN_LENGTH[slot] ?? FALLBACK_LENGTH;
          const scale = (targetLen * 1.2) / longest;
          clone.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
          clone.scale.setScalar(scale);
        }
        // Lay the firearm flat on its side on the floor so its silhouette reads clearly
        const wrap = new three.Group();
        wrap.rotation.z = Math.PI / 2;
        wrap.add(clone);
        pivot.add(wrap);
        live.prop = wrap;
        live.fallback.visible = false;
      })
      .catch(() => {
        // Keep procedural fallback box if GLB is unavailable
      });

    return live;
  }

  private removeGun(live: LiveGun): void {
    live.disposed = true;
    this.scene.remove(live.group);
  }

  private createBomb(state: 'dropped' | 'planted' | 'defused'): LiveBomb {
    const three = this.three;
    const group = new three.Group();
    const satchel = new three.Group();

    const blockA = new three.Mesh(this.chargeGeom, this.chargeMat);
    blockA.position.set(0, 0, -0.095);
    const blockB = new three.Mesh(this.chargeGeom, this.chargeMat);
    blockB.position.set(0, 0, 0.095);

    const strapL = new three.Mesh(this.strapGeom, this.strapMat);
    strapL.position.set(-0.16, 0, 0);
    const strapR = new three.Mesh(this.strapGeom, this.strapMat);
    strapR.position.set(0.16, 0, 0);

    const keypad = new three.Mesh(this.keypadGeom, this.keypadMat);
    keypad.position.set(0, 0.09, 0);

    const screenMat = new three.MeshBasicMaterial({ color: 0x16291e });
    const screen = new three.Mesh(this.screenGeom, screenMat);
    screen.position.set(-0.02, 0.122, -0.03);

    const wire = new three.Mesh(this.wireGeom, this.wireMat);
    wire.position.set(0.05, 0.085, 0.09);

    const ledMat = new three.MeshBasicMaterial({ color: 0xff2e24 });
    const led = new three.Mesh(this.ledGeom, ledMat);
    led.position.set(0.08, 0.135, 0.04);

    satchel.add(blockA, blockB, strapL, strapR, keypad, screen, wire, led);
    group.add(satchel);

    const ringMat = new three.MeshBasicMaterial({
      color: 0xff2e24,
      transparent: true,
      opacity: 0.45,
      side: three.DoubleSide,
      depthWrite: false,
    });
    const ring = new three.Mesh(this.ringGeom, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = -0.05;
    ring.visible = false;
    group.add(ring);

    this.scene.add(group);
    return {
      group,
      satchel,
      led,
      ledMat,
      screenMat,
      ring,
      ringMat,
      state,
      fuseIn: undefined,
    };
  }

  private disposeBombInstance(b: LiveBomb): void {
    b.ledMat.dispose();
    b.screenMat.dispose();
    b.ringMat.dispose();
  }

  private gunGeom(slot: number): THREE.BufferGeometry {
    let geom = this.gunGeoms.get(slot);
    if (!geom) {
      geom = new this.three.BoxGeometry(0.12, 0.16, GUN_LENGTH[slot] ?? FALLBACK_LENGTH);
      this.gunGeoms.set(slot, geom);
    }
    return geom;
  }

  private gunMat(slot: number): THREE.Material {
    let mat = this.gunMats.get(slot);
    if (!mat) {
      mat = new this.three.MeshLambertMaterial({ color: GUN_COLOUR[slot] ?? FALLBACK_COLOUR });
      this.gunMats.set(slot, mat);
    }
    return mat;
  }
}
