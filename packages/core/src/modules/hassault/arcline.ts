/**
 * Drawing the predicted throw.
 *
 * The arithmetic is `arc.ts`, which is deliberately free of three so it can be
 * tested headless. This is the thin part that puts it on screen, split out for
 * the same reason `effects.ts` and `decals.ts` are: it is the only other place
 * that touches three's object graph, and it takes the module as a parameter so
 * the lazy-load stays in one place.
 *
 * The geometry is allocated **once** at `MAX_POINTS` points and rewritten in
 * place every frame — a line rebuilt sixty times a second from a fresh
 * `BufferGeometry` is sixty allocations and sixty disposals a second, for a
 * shape that is only ever the same maximum length.
 */
import type * as THREE from 'three';

import { ARC_BOUNCE_SAMPLES, ARC_SAMPLES, type ThrowArc } from './arc';

/** The line itself. Warm, so it reads against grey geometry and blue water. */
const ARC_COLOR = 0xffcf7a;
/** The landing marker. Brighter than the line, because it is the answer. */
const MARK_COLOR = 0xfff0c8;
/** Bounce tick color — cyan markers along the trajectory. */
const BOUNCE_COLOR = 0x67e8f9;
/** The marker's radius, in cube units — about a body's width. */
const MARK_RADIUS = 0.55;
const MAX_POINTS = Math.max(ARC_SAMPLES, ARC_BOUNCE_SAMPLES) + 2;
const MAX_BOUNCES = 12;

export class ArcLine {
  private line: THREE.Line;
  private positions: Float32Array;
  private geometry: THREE.BufferGeometry;
  private mark: THREE.Mesh;
  private markGeo: THREE.BufferGeometry;
  private bounceGeo: THREE.BufferGeometry;
  private bouncePositions: Float32Array;
  private bouncePoints: THREE.Points;
  private effectRing: THREE.Mesh;
  private effectGeo: THREE.BufferGeometry;
  private materials: THREE.Material[] = [];

  constructor(
    // Not kept: everything is built here and then only moved or rewritten in
    // place, so holding the module would be a field nothing reads.
    three: typeof THREE,
    private readonly scene: THREE.Scene,
  ) {
    this.positions = new Float32Array(MAX_POINTS * 3);
    this.geometry = new three.BufferGeometry();
    this.geometry.setAttribute('position', new three.BufferAttribute(this.positions, 3));
    const lineMat = new three.LineBasicMaterial({
      color: ARC_COLOR,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });
    this.materials.push(lineMat);
    this.line = new three.Line(this.geometry, lineMat);
    this.line.visible = false;
    this.line.renderOrder = 1;
    scene.add(this.line);

    this.markGeo = new three.RingGeometry(MARK_RADIUS * 0.72, MARK_RADIUS, 24);
    this.markGeo.rotateX(-Math.PI / 2);
    const markMat = new three.MeshBasicMaterial({
      color: MARK_COLOR,
      transparent: true,
      opacity: 0.65,
      side: three.DoubleSide,
      depthWrite: false,
    });
    this.materials.push(markMat);
    this.mark = new three.Mesh(this.markGeo, markMat);
    this.mark.visible = false;
    this.mark.renderOrder = 1;
    scene.add(this.mark);

    this.bouncePositions = new Float32Array(MAX_BOUNCES * 3);
    this.bounceGeo = new three.BufferGeometry();
    this.bounceGeo.setAttribute('position', new three.BufferAttribute(this.bouncePositions, 3));
    const bounceMat = new three.PointsMaterial({
      color: BOUNCE_COLOR,
      size: 0.45,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    });
    this.materials.push(bounceMat);
    this.bouncePoints = new three.Points(this.bounceGeo, bounceMat);
    this.bouncePoints.visible = false;
    this.bouncePoints.renderOrder = 2;
    scene.add(this.bouncePoints);

    this.effectGeo = new three.RingGeometry(0.95, 1.0, 40);
    this.effectGeo.rotateX(-Math.PI / 2);
    const effectMat = new three.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.38,
      side: three.DoubleSide,
      depthWrite: false,
    });
    this.materials.push(effectMat);
    this.effectRing = new three.Mesh(this.effectGeo, effectMat);
    this.effectRing.visible = false;
    this.effectRing.renderOrder = 1;
    scene.add(this.effectRing);
  }

  /** Draw one predicted throw, in **cube** coordinates. */
  show(arc: ThrowArc): void {
    const points = arc.points;
    const count = Math.min(points.length, MAX_POINTS);
    for (let i = 0; i < count; i++) {
      const p = points[i]!;
      // Cube (x, y, height) -> three (x, height, z).
      this.positions[i * 3] = p[0];
      this.positions[i * 3 + 1] = p[2];
      this.positions[i * 3 + 2] = p[1];
    }
    this.geometry.setDrawRange(0, count);
    this.geometry.attributes.position!.needsUpdate = true;
    this.geometry.computeBoundingSphere();
    this.line.visible = count >= 2;
    this.bouncePoints.visible = false;
    this.effectRing.visible = false;

    if (arc.contact && arc.landed) {
      this.mark.position.set(arc.contact[0], arc.contact[2] + 0.02, arc.contact[1]);
      this.mark.visible = true;
    } else {
      this.mark.visible = false;
    }
  }

  /** Draw a multi-bounce tactical throw trajectory with bounce markers and effect radius. */
  showBounces(arc: ThrowArc, effectRadius = 0): void {
    const points = arc.points;
    const count = Math.min(points.length, MAX_POINTS);
    for (let i = 0; i < count; i++) {
      const p = points[i]!;
      this.positions[i * 3] = p[0];
      this.positions[i * 3 + 1] = p[2];
      this.positions[i * 3 + 2] = p[1];
    }
    this.geometry.setDrawRange(0, count);
    this.geometry.attributes.position!.needsUpdate = true;
    this.geometry.computeBoundingSphere();
    this.line.visible = count >= 2;

    const bounces = arc.bounces ?? [];
    const bounceCount = Math.min(bounces.length, MAX_BOUNCES);
    for (let i = 0; i < bounceCount; i++) {
      const b = bounces[i]!;
      this.bouncePositions[i * 3] = b.pos[0];
      this.bouncePositions[i * 3 + 1] = b.pos[2] + 0.04;
      this.bouncePositions[i * 3 + 2] = b.pos[1];
    }
    this.bounceGeo.setDrawRange(0, bounceCount);
    this.bounceGeo.attributes.position!.needsUpdate = true;
    this.bounceGeo.computeBoundingSphere();
    this.bouncePoints.visible = bounceCount > 0;

    if (arc.endPos) {
      this.mark.position.set(arc.endPos[0], arc.endPos[2] + 0.03, arc.endPos[1]);
      this.mark.visible = true;
      if (effectRadius > 0.5) {
        this.effectRing.position.set(arc.endPos[0], arc.endPos[2] + 0.025, arc.endPos[1]);
        this.effectRing.scale.set(effectRadius, 1, effectRadius);
        this.effectRing.visible = true;
      } else {
        this.effectRing.visible = false;
      }
    } else {
      this.mark.visible = false;
      this.effectRing.visible = false;
    }
  }

  /** Stop drawing. Called on every frame with no grenade in hand. */
  hide(): void {
    this.line.visible = false;
    this.mark.visible = false;
    this.bouncePoints.visible = false;
    this.effectRing.visible = false;
  }

  get visible(): boolean {
    return this.line.visible;
  }

  dispose(): void {
    this.scene.remove(this.line);
    this.scene.remove(this.mark);
    this.scene.remove(this.bouncePoints);
    this.scene.remove(this.effectRing);
    this.geometry.dispose();
    this.markGeo.dispose();
    this.bounceGeo.dispose();
    this.effectGeo.dispose();
    for (const material of this.materials) material.dispose();
    this.materials = [];
  }
}
