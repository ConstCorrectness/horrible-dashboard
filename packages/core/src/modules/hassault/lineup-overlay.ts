/**
 * Practice Mode world overlay for tactical grenade lineups.
 *
 * Draws glowing standing rings at each lineup's `from` cube position and, when
 * the player steps onto a spot, places a world-space aim reticle along the
 * lineup's solved `(yaw, pitch)` bearing so players can repeat CS-style smokes
 * and flashes reliably without memorizing raw degree numbers.
 */
import type * as THREE from 'three';

import type { LineupSpec } from './api';
import { aimVector } from './trace';
import { eyeHeight, type PlayerState } from './player';

export interface ActiveLineupMatch {
  lineup: LineupSpec;
  distance: number;
  yawDiffDeg: number;
  pitchDiffDeg: number;
  aligned: boolean;
}

const SPOT_RADIUS = 1.6;
const ACTIVATE_DIST = 2.6;
const AIM_DIST = 18.0;

function wrapDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d < -180) d += 360;
  return d;
}

export class LineupOverlay {
  private group: THREE.Group;
  private aimRing: THREE.Mesh;
  private aimMat: THREE.MeshBasicMaterial;
  private spots: Array<{ lineup: LineupSpec; mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }> = [];
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];

  constructor(
    private readonly three: typeof THREE,
    private readonly scene: THREE.Scene,
  ) {
    this.group = new three.Group();
    this.group.visible = false;
    scene.add(this.group);

    const aimGeo = new three.RingGeometry(0.28, 0.42, 24);
    this.geometries.push(aimGeo);
    this.aimMat = new three.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.9,
      side: three.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    this.materials.push(this.aimMat);
    this.aimRing = new three.Mesh(aimGeo, this.aimMat);
    this.aimRing.visible = false;
    this.aimRing.renderOrder = 5;
    scene.add(this.aimRing);
  }

  setLineups(lineups: LineupSpec[]): void {
    for (const s of this.spots) {
      this.group.remove(s.mesh);
      s.mat.dispose();
    }
    this.spots = [];
    const ringGeo = new this.three.RingGeometry(SPOT_RADIUS * 0.72, SPOT_RADIUS, 28);
    ringGeo.rotateX(-Math.PI / 2);
    this.geometries.push(ringGeo);

    for (const lu of lineups) {
      const color = lu.kind === 'smoke' ? 0x34d399 : lu.kind === 'flash' ? 0xfbbf24 : 0x60a5fa;
      const mat = new this.three.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.48,
        side: this.three.DoubleSide,
        depthWrite: false,
      });
      const mesh = new this.three.Mesh(ringGeo, mat);
      mesh.position.set(lu.from[0], lu.from[2] + 0.05, lu.from[1]);
      mesh.renderOrder = 1;
      this.group.add(mesh);
      this.spots.push({ lineup: lu, mesh, mat });
    }
  }

  update(enabled: boolean, player: PlayerState | null): ActiveLineupMatch | null {
    this.group.visible = enabled && this.spots.length > 0;
    if (!enabled || !player || this.spots.length === 0) {
      this.aimRing.visible = false;
      return null;
    }

    let nearest: { lineup: LineupSpec; dist: number } | null = null;
    for (const s of this.spots) {
      const dx = player.x - s.lineup.from[0];
      const dy = player.y - s.lineup.from[1];
      const dz = player.z - s.lineup.from[2];
      const dist = Math.hypot(dx, dy);
      const active = dist <= ACTIVATE_DIST && Math.abs(dz) <= 6;
      s.mat.opacity = active ? 0.92 : 0.42;
      if (active && (!nearest || dist < nearest.dist)) {
        nearest = { lineup: s.lineup, dist };
      }
    }

    if (!nearest) {
      this.aimRing.visible = false;
      return null;
    }

    const lu = nearest.lineup;
    const targetYawRad = (lu.yaw * Math.PI) / 180;
    const targetPitchRad = (lu.pitch * Math.PI) / 180;
    const dir = aimVector(targetYawRad, targetPitchRad);
    const ez = eyeHeight(player);
    this.aimRing.position.set(
      player.x + dir[0] * AIM_DIST,
      ez + dir[2] * AIM_DIST,
      player.y + dir[1] * AIM_DIST,
    );
    this.aimRing.lookAt(player.x, ez, player.y);

    const playerYawDeg = (player.yaw * 180) / Math.PI;
    const playerPitchDeg = (player.pitch * 180) / Math.PI;
    const yawDiffDeg = wrapDeg(lu.yaw - playerYawDeg);
    const pitchDiffDeg = lu.pitch - playerPitchDeg;
    const aligned = Math.abs(yawDiffDeg) <= 1.2 && Math.abs(pitchDiffDeg) <= 1.2;
    this.aimMat.color.setHex(aligned ? 0x34d399 : 0x38bdf8);
    this.aimRing.visible = true;

    return {
      lineup: lu,
      distance: nearest.dist,
      yawDiffDeg,
      pitchDiffDeg,
      aligned,
    };
  }

  dispose(): void {
    this.scene.remove(this.group);
    this.scene.remove(this.aimRing);
    for (const s of this.spots) s.mat.dispose();
    this.spots = [];
    for (const g of this.geometries) g.dispose();
    this.geometries = [];
    for (const m of this.materials) m.dispose();
    this.materials = [];
  }
}
