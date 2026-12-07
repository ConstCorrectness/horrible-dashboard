/**
 * Tracers, impacts, ejected brass casings, hit spatter, and transient combat lights.
 *
 * Every shot the server resolves comes back in the snapshot with an origin and
 * one endpoint per pellet, so there is exactly one place that decides where a
 * bullet went and the renderer only draws what it is told.
 */
import type * as THREE from 'three';

import type { SurfaceMaterial } from './decals';

/** Tracer lifetime. Long enough to register, short enough not to draw a web. */
const TRACER_LIFE = 0.075;
const IMPACT_LIFE = 0.3;
/** How long a detonation's light and debris shell last. */
const BLAST_LIFE = 0.5;
/** Fixed transient PointLight pool size — never changes mid-match so shaders never recompile. */
const MAX_TRANSIENT_LIGHTS = 3;

/** The colour a detonation throws. Smoke and fire are tinted like what they
 * become, so the pop and the cloud that follows it read as one event. */
const BLAST_TINT: Record<string, number> = {
  he: 0xffa64d,
  flash: 0xffffff,
  smoke: 0xb9c2cc,
  fire: 0xff7a2a,
};
/** Beyond this, older effects are dropped rather than queued. */
const MAX_LIVE = 192;

/** What an effect is drawn as: each kind is one geometry and one material setup. */
type Kind = 'tracer' | 'impact' | 'particle' | 'brass' | 'shell' | 'core';

interface Spawned {
  object: THREE.Mesh | THREE.Line;
  material: THREE.MeshBasicMaterial | THREE.LineBasicMaterial;
}

interface Live {
  kind: Kind;
  object: THREE.Object3D;
  material: THREE.Material & { opacity: number };
  age: number;
  life: number;
  /** Starting opacity, so the fade is `base * (1 - t)` and not a compounding decay. */
  base: number;
  scale: number;
  velocity?: THREE.Vector3;
  angularVel?: THREE.Vector3;
  drag?: number;
  gravity?: number;
}

interface TransientLight {
  light: THREE.PointLight;
  age: number;
  life: number;
  peak: number;
}

export class EffectsPool {
  private live: Live[] = [];
  private free: Record<Kind, Spawned[]> = {
    tracer: [],
    impact: [],
    particle: [],
    brass: [],
    shell: [],
    core: [],
  };
  private tracerGeo: THREE.BufferGeometry;
  private impactGeo: THREE.BufferGeometry;
  private particleGeo: THREE.BufferGeometry;
  private brassGeo: THREE.BufferGeometry;
  /** A unit sphere, grown to a blast's real radius. */
  private blastGeo: THREE.BufferGeometry;

  private readonly transientLights: TransientLight[] = [];
  private dynamicLights = false;
  private nextLightIdx = 0;

  constructor(
    private readonly three: typeof THREE,
    private readonly scene: THREE.Scene,
  ) {
    this.tracerGeo = new three.BufferGeometry().setFromPoints([
      new three.Vector3(0, 0, 0),
      new three.Vector3(0, 0, 1),
    ]);
    this.impactGeo = new three.SphereGeometry(0.16, 6, 4);
    this.particleGeo = new three.BoxGeometry(0.045, 0.045, 0.045);
    this.brassGeo = new three.BoxGeometry(0.026, 0.026, 0.078);
    this.blastGeo = new three.SphereGeometry(1, 12, 8);

    for (let i = 0; i < MAX_TRANSIENT_LIGHTS; i++) {
      const light = new three.PointLight(0xffb35c, 0, 12, 2);
      light.castShadow = false;
      light.visible = false;
      this.transientLights.push({ light, age: 1, life: 1, peak: 0 });
    }
  }

  /**
   * Enable or disable dynamic transient combat PointLights (muzzle flashes & blasts).
   * Called only on graphics tier updates (`tier.lights > 0`) so material shaders
   * never recompile mid-firefight.
   */
  setDynamicLights(enabled: boolean): void {
    if (this.dynamicLights === enabled) return;
    this.dynamicLights = enabled;
    for (const slot of this.transientLights) {
      slot.light.visible = enabled;
      if (enabled) {
        this.scene.add(slot.light);
      } else {
        slot.light.intensity = 0;
        slot.peak = 0;
        this.scene.remove(slot.light);
      }
    }
  }

  private flashLight(
    pos: THREE.Vector3,
    color: number,
    intensity: number,
    distance: number,
    life: number,
  ): void {
    if (!this.dynamicLights || this.transientLights.length === 0) return;
    const slot = this.transientLights[this.nextLightIdx % this.transientLights.length];
    this.nextLightIdx += 1;
    slot.light.position.copy(pos);
    slot.light.color.setHex(color);
    slot.light.distance = distance;
    slot.light.intensity = intensity;
    slot.age = 0;
    slot.life = Math.max(0.01, life);
    slot.peak = intensity;
  }

  /** Brief warm illumination cast on nearby walls when an unsuppressed firearm fires. */
  muzzleLight(at: [number, number, number]): void {
    const pos = new this.three.Vector3(at[0], at[2], at[1]);
    this.flashLight(pos, 0xffb35c, 3.5, 11, 0.055);
  }

  /**
   * Eject a spinning metallic brass shell casing from the breach (cube coordinates).
   */
  ejectShell(at: [number, number, number], yaw: number, pitch: number): void {
    const three = this.three;
    // Right vector in Three space from cube yaw: forward is (cos yaw, 0, sin yaw),
    // so right is (-sin yaw, 0, cos yaw).
    const fwdX = Math.cos(yaw);
    const fwdZ = Math.sin(yaw);
    const rightX = -Math.sin(yaw);
    const rightZ = Math.cos(yaw);

    const pos = new three.Vector3(
      at[0] + fwdX * 0.42 + rightX * 0.24,
      at[2] - 0.14 + Math.sin(pitch) * 0.2,
      at[1] + fwdZ * 0.42 + rightZ * 0.24,
    );
    const vel = new three.Vector3(
      rightX * (3.2 + Math.random() * 1.4) + fwdX * (0.8 + Math.random() * 0.7),
      1.9 + Math.random() * 1.1,
      rightZ * (3.2 + Math.random() * 1.4) + fwdZ * (0.8 + Math.random() * 0.7),
    );
    const spin = new three.Vector3(
      (Math.random() - 0.5) * 28,
      (Math.random() - 0.5) * 28,
      18 + Math.random() * 16,
    );

    const { object: casing, material: brassMat } = this.spawn('brass', 0xd9b343, 0.96);
    casing.position.copy(pos);
    this.add(casing, brassMat, 0.48, 1.0, vel, 1.4, 26.0, spin);
  }

  /**
   * Crisp crimson blood-mist / Kevlar spark confirmation burst on an enemy body hit.
   */
  bodyImpact(at: [number, number, number], armored = false): void {
    const three = this.three;
    const pos = new three.Vector3(at[0], at[2], at[1]);
    const count = 5;
    for (let i = 0; i < count; i++) {
      const theta = Math.random() * Math.PI * 2;
      const speed = 2.6 + Math.random() * 4.2;
      const vel = new three.Vector3(
        Math.cos(theta) * speed,
        1.2 + Math.random() * 2.6,
        Math.sin(theta) * speed,
      );
      const isSpark = armored && i === 0;
      const color = isSpark ? 0xffe066 : i % 2 === 0 ? 0xd92638 : 0x9e1926;
      const { object: drop, material: mat } = this.spawn('particle', color, 0.92);
      drop.position.copy(pos);
      this.add(drop, mat, 0.2 + Math.random() * 0.08, isSpark ? 1.1 : 1.5, vel, 6.0, 18.0);
    }
  }

  blast(at: [number, number, number], radius: number, kind: string): void {
    const three = this.three;
    const position = new three.Vector3(at[0], at[2], at[1]);
    const tint = BLAST_TINT[kind] ?? BLAST_TINT.he;

    const { object: shell, material: shellMat } = this.spawn('shell', tint, 0.5);
    shell.position.copy(position);
    this.add(shell, shellMat, BLAST_LIFE, radius);

    if (kind === 'he' || kind === 'flash') {
      const color = kind === 'flash' ? 0xffffff : 0xffcf7a;
      const { object: core, material: coreMat } = this.spawn('core', color, 0.95);
      core.position.copy(position);
      this.add(core, coreMat, BLAST_LIFE * 0.45, Math.max(1.2, radius * 0.4));
      this.flashLight(
        position,
        color,
        kind === 'flash' ? 9.5 : 7.5,
        Math.max(16, radius * 2.4),
        0.22,
      );
    }
  }

  shot(
    origin: [number, number, number],
    ends: [number, number, number][],
    color: number,
    self: boolean,
  ): void {
    const three = this.three;
    const from = new three.Vector3(origin[0], origin[2], origin[1]);
    if (self) return;
    for (const end of ends) {
      const to = new three.Vector3(end[0], end[2], end[1]);
      const { object: line, material } = this.spawn('tracer', color, 0.8);
      line.position.copy(from);
      const length = from.distanceTo(to);
      if (length > 1e-4) {
        line.quaternion.setFromUnitVectors(
          new three.Vector3(0, 0, 1),
          to.clone().sub(from).divideScalar(length),
        );
      }
      line.scale.set(1, 1, length);
      this.add(line, material, TRACER_LIFE);

      const { object: impact, material: impactMat } = this.spawn('impact', 0xffd9a0, 0.9);
      impact.position.copy(to);
      this.add(impact, impactMat, IMPACT_LIFE, 2.4);
    }
  }

  /** Golden helmet dink spark burst for armored headshots. */
  helmetDink(at: [number, number, number]): void {
    const three = this.three;
    const pos = new three.Vector3(at[0], at[2], at[1]);
    const { object: dinkMesh, material: dinkMat } = this.spawn('impact', 0xffea00, 1.0);
    dinkMesh.position.copy(pos);
    this.add(dinkMesh, dinkMat, 0.22, 4.2);
  }

  /**
   * Surface-aware ballistic impact spatter: dust puffs for stone/concrete, bright ricochet
   * sparks for metal, splinter flecks for wood, and glittering shards for glass.
   */
  impactSpatter(
    at: [number, number, number],
    normal: [number, number, number],
    material: SurfaceMaterial = 'default',
  ): void {
    const three = this.three;
    const pos = new three.Vector3(at[0], at[2], at[1]);
    const norm = new three.Vector3(normal[0], normal[2], normal[1]).normalize();

    const up = Math.abs(norm.y) < 0.9 ? new three.Vector3(0, 1, 0) : new three.Vector3(1, 0, 0);
    const tangent = new three.Vector3().crossVectors(norm, up).normalize();
    const bitangent = new three.Vector3().crossVectors(norm, tangent).normalize();

    if (material === 'metal') {
      const count = 5;
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const spread = 0.3 + Math.random() * 0.9;
        const vel = norm
          .clone()
          .multiplyScalar(6 + Math.random() * 8)
          .addScaledVector(tangent, Math.cos(theta) * spread * 10)
          .addScaledVector(bitangent, Math.sin(theta) * spread * 10);

        const sparkColor = Math.random() > 0.3 ? 0xffea55 : 0xffaa22;
        const { object: spark, material: sparkMat } = this.spawn('particle', sparkColor, 1.0);
        spark.position.copy(pos);
        this.add(spark, sparkMat, 0.16 + Math.random() * 0.08, 1.2, vel, 2.0, 32.0);
      }
    } else if (material === 'wood') {
      const count = 4;
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const spread = 0.2 + Math.random() * 0.6;
        const vel = norm
          .clone()
          .multiplyScalar(4 + Math.random() * 5)
          .addScaledVector(tangent, Math.cos(theta) * spread * 6)
          .addScaledVector(bitangent, Math.sin(theta) * spread * 6);

        const woodColor = Math.random() > 0.5 ? 0x8a5a2e : 0xbfa073;
        const { object: splinter, material: woodMat } = this.spawn('particle', woodColor, 0.9);
        splinter.position.copy(pos);
        this.add(splinter, woodMat, 0.22 + Math.random() * 0.08, 1.0, vel, 4.0, 22.0);
      }
    } else if (material === 'glass') {
      const count = 5;
      for (let i = 0; i < count; i++) {
        const vel = norm
          .clone()
          .multiplyScalar(5 + Math.random() * 7)
          .addScaledVector(tangent, (Math.random() - 0.5) * 8)
          .addScaledVector(bitangent, (Math.random() - 0.5) * 8);

        const { object: shard, material: glassMat } = this.spawn('particle', 0xe0f4fc, 0.95);
        shard.position.copy(pos);
        this.add(shard, glassMat, 0.18 + Math.random() * 0.06, 0.9, vel, 3.0, 25.0);
      }
    } else {
      const count = 4;
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const spread = 0.2 + Math.random() * 0.7;
        const vel = norm
          .clone()
          .multiplyScalar(2.5 + Math.random() * 3.5)
          .addScaledVector(tangent, Math.cos(theta) * spread * 4)
          .addScaledVector(bitangent, Math.sin(theta) * spread * 4);

        const dustColor = Math.random() > 0.5 ? 0xcccccc : 0xa6a6a6;
        const { object: dust, material: dustMat } = this.spawn('particle', dustColor, 0.85);
        dust.position.copy(pos);
        this.add(dust, dustMat, 0.24 + Math.random() * 0.08, 1.8, vel, 9.0, 8.0);
      }
    }
  }

  /**
   * Dramatic crystalline glass shatter burst when a breakable window is breached.
   */
  glassShatter(at: [number, number, number], normal?: [number, number, number]): void {
    const three = this.three;
    const pos = new three.Vector3(at[0], at[2], at[1]);
    const norm = normal
      ? new three.Vector3(normal[0], normal[2], normal[1]).normalize()
      : new three.Vector3(0, 0, 1);

    const helper = Math.abs(norm.y) < 0.9 ? new three.Vector3(0, 1, 0) : new three.Vector3(1, 0, 0);
    const tangent = new three.Vector3().crossVectors(norm, helper).normalize();
    const bitangent = new three.Vector3().crossVectors(norm, tangent).normalize();

    const shardCount = 28;
    for (let i = 0; i < shardCount; i++) {
      const outDir = Math.random() > 0.4 ? 1 : -1;
      const speed = 4.0 + Math.random() * 8.5;
      const vel = norm
        .clone()
        .multiplyScalar(outDir * (2.0 + Math.random() * 5.0))
        .addScaledVector(tangent, (Math.random() - 0.5) * speed)
        .addScaledVector(bitangent, (Math.random() - 0.5) * speed + 2.5);

      const glassColor = Math.random() > 0.5 ? 0xeaf7ff : 0xd2edfc;
      const { object: shard, material: glassMat } = this.spawn('particle', glassColor, 0.92);
      shard.position.copy(pos).addScaledVector(vel, 0.02);
      const scale = 0.8 + Math.random() * 1.6;
      this.add(shard, glassMat, 0.35 + Math.random() * 0.25, scale, vel, 2.5, 24.0);
    }
  }

  /** A fresh-looking effect of `kind`: reused if one is free, built if not. */
  private spawn(kind: Kind, color: number, opacity: number): Spawned {
    const three = this.three;
    let entry = this.free[kind].pop();
    if (!entry) {
      if (kind === 'tracer') {
        const material = new three.LineBasicMaterial({ transparent: true });
        entry = { object: new three.Line(this.tracerGeo, material), material };
      } else {
        const blast = kind === 'shell' || kind === 'core';
        const material = new three.MeshBasicMaterial({
          transparent: true,
          wireframe: kind === 'shell',
          depthWrite: !blast,
        });
        const geometry =
          kind === 'impact'
            ? this.impactGeo
            : kind === 'brass'
              ? this.brassGeo
              : blast
                ? this.blastGeo
                : this.particleGeo;
        entry = { object: new three.Mesh(geometry, material), material };
      }
      entry.object.userData.effectKind = kind;
    }
    entry.material.color.setHex(color);
    entry.material.opacity = opacity;
    entry.object.position.set(0, 0, 0);
    entry.object.quaternion.identity();
    entry.object.scale.set(1, 1, 1);
    return entry;
  }

  private add(
    object: THREE.Object3D,
    material: THREE.Material & { opacity: number },
    life: number,
    scale = 1,
    velocity?: THREE.Vector3,
    drag?: number,
    gravity?: number,
    angularVel?: THREE.Vector3,
  ): void {
    this.scene.add(object);
    this.live.push({
      kind: object.userData.effectKind as Kind,
      object,
      material,
      age: 0,
      life,
      base: material.opacity,
      scale,
      velocity,
      angularVel,
      drag,
      gravity,
    });
    while (this.live.length > MAX_LIVE) this.retire(this.live.shift()!);
  }

  /** Age everything by `dt`, fading and retiring as it goes. */
  update(dt: number): void {
    for (const slot of this.transientLights) {
      if (slot.peak > 0) {
        slot.age += dt;
        const t = slot.age / slot.life;
        if (t >= 1) {
          slot.light.intensity = 0;
          slot.peak = 0;
        } else {
          slot.light.intensity = slot.peak * (1 - t) * (1 - t);
        }
      }
    }

    for (let i = this.live.length - 1; i >= 0; i--) {
      const entry = this.live[i];
      entry.age += dt;
      const t = entry.age / entry.life;
      if (t >= 1) {
        this.retire(entry);
        this.live.splice(i, 1);
        continue;
      }
      if (entry.velocity) {
        entry.object.position.addScaledVector(entry.velocity, dt);
        if (entry.gravity) entry.velocity.y -= entry.gravity * dt;
        if (entry.drag) entry.velocity.multiplyScalar(Math.max(0, 1 - entry.drag * dt));
      }
      if (entry.angularVel) {
        entry.object.rotation.x += entry.angularVel.x * dt;
        entry.object.rotation.y += entry.angularVel.y * dt;
        entry.object.rotation.z += entry.angularVel.z * dt;
      }
      entry.material.opacity = entry.base * (1 - t);
      if (entry.scale !== 1) {
        const s = 1 + (entry.scale - 1) * t;
        entry.object.scale.setScalar(s);
      }
    }
  }

  private retire(entry: Live): void {
    this.scene.remove(entry.object);
    this.free[entry.kind].push({
      object: entry.object as Spawned['object'],
      material: entry.material as Spawned['material'],
    });
  }

  dispose(): void {
    for (const entry of this.live) this.retire(entry);
    this.live = [];
    for (const slot of this.transientLights) {
      this.scene.remove(slot.light);
      slot.light.dispose();
    }
    this.transientLights.length = 0;
    for (const list of Object.values(this.free)) {
      for (const { material } of list) material.dispose();
      list.length = 0;
    }
    this.tracerGeo.dispose();
    this.impactGeo.dispose();
    this.particleGeo.dispose();
    this.brassGeo.dispose();
    this.blastGeo.dispose();
  }

  get size(): number {
    return this.live.length;
  }
}
