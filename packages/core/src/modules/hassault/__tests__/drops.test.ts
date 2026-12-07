import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

import { DropPool, plantedBlinkHz } from '../drops';

describe('DropPool & 3D C4 objective', () => {
  it('accelerates planted C4 LED blink cadence as detonation approaches', () => {
    expect(plantedBlinkHz(35)).toBe(1.0);
    expect(plantedBlinkHz(20)).toBe(1.33);
    expect(plantedBlinkHz(12)).toBe(2.0);
    expect(plantedBlinkHz(6)).toBe(4.0);
    expect(plantedBlinkHz(2)).toBe(8.3);
  });

  it('renders dropped, planted (floor-grounded + dynamic red PointLight), and defused (cyan) C4 states', () => {
    const scene = new THREE.Scene();
    const pool = new DropPool(THREE, scene);
    pool.setDynamicLights(true);

    // Planted C4 sits flush on site floor (z + 0.075) rather than hovering at +0.3
    pool.sync([], { state: 'planted', site: 'A', x: 14, y: 28, z: 2, fuseIn: 4 });
    pool.update(0.05);

    const groups = scene.children.filter((c): c is THREE.Group => (c as THREE.Group).isGroup);
    expect(groups).toHaveLength(1);
    expect(groups[0].position.x).toBe(14);
    expect(groups[0].position.y).toBeCloseTo(2.075, 4);
    expect(groups[0].position.z).toBe(28);

    const lights = scene.children.filter(
      (c): c is THREE.PointLight => (c as THREE.PointLight).isPointLight,
    );
    expect(lights).toHaveLength(1);
    expect(lights[0].visible).toBe(true);
    expect(lights[0].intensity).toBeGreaterThan(0);

    // Defused C4 stays grounded on site, silences dynamic red light, and turns LED cyan
    pool.sync([], { state: 'defused', site: 'A', x: 14, y: 28, z: 2 });
    pool.update(0.05);
    expect(lights[0].intensity).toBe(0);

    // Carried C4 removes floor model
    pool.sync([], { state: 'carried' });
    expect(scene.children.filter((c): c is THREE.Group => (c as THREE.Group).isGroup)).toHaveLength(
      0,
    );

    pool.dispose();
  });

  it('spawns and cleans up dropped floor weapons', () => {
    const scene = new THREE.Scene();
    const pool = new DropPool(THREE, scene);

    pool.sync([{ id: 'd1', slot: 2, x: 5, y: 9, z: 0 }], undefined);
    pool.update(0.1);
    expect(scene.children.filter((c): c is THREE.Group => (c as THREE.Group).isGroup)).toHaveLength(
      1,
    );

    pool.sync([], undefined);
    expect(scene.children.filter((c): c is THREE.Group => (c as THREE.Group).isGroup)).toHaveLength(
      0,
    );
    pool.dispose();
  });
});
