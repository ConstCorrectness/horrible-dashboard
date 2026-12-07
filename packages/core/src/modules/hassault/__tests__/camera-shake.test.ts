import { describe, expect, it } from 'vitest';

import { CameraShake } from '../camera-shake';
import { createPlayer } from '../player';

describe('CameraShake', () => {
  it('produces transient render offsets for shots, aim-punch damage, and blasts without mutating PlayerState', () => {
    const player = createPlayer(10, 20, 0, 1.25);
    player.pitch = -0.15;
    const origYaw = player.yaw;
    const origPitch = player.pitch;

    const shake = new CameraShake();
    expect(shake.sample(0.016)).toEqual({ pitch: 0, yaw: 0, roll: 0 });

    shake.addShot(45, false);
    const afterShot = shake.sample(0.016);
    expect(Math.abs(afterShot.pitch) + Math.abs(afterShot.yaw)).toBeGreaterThan(0);

    // Unarmored aim-punch produces noticeably larger pitch flinch than armored micro-flinch
    const armoredShake = new CameraShake();
    armoredShake.addDamage(25, 0.004);
    const armoredSample = armoredShake.sample(0.016);

    const unarmoredShake = new CameraShake();
    unarmoredShake.addDamage(25, 0.065);
    const unarmoredSample = unarmoredShake.sample(0.016);
    expect(Math.abs(unarmoredSample.pitch)).toBeGreaterThan(Math.abs(armoredSample.pitch) * 3);

    // Nearby HE blast shakes camera; distant blast beyond 2.2x radius is ignored
    const blastShake = new CameraShake();
    blastShake.addBlast(30, 8);
    expect(blastShake.sample(0.016)).toEqual({ pitch: 0, yaw: 0, roll: 0 });
    blastShake.addBlast(3, 8);
    const nearBlast = blastShake.sample(0.016);
    expect(Math.abs(nearBlast.pitch) + Math.abs(nearBlast.roll)).toBeGreaterThan(0);

    // Settles cleanly back to zero
    for (let i = 0; i < 120; i++) {
      blastShake.sample(0.02);
    }
    expect(blastShake.sample(0.02)).toEqual({ pitch: 0, yaw: 0, roll: 0 });

    // Authoritative player view angles remain untouched
    expect(player.yaw).toBe(origYaw);
    expect(player.pitch).toBe(origPitch);
  });

  it('suppresses all camera shake when prefers-reduced-motion is enabled', () => {
    const shake = new CameraShake();
    shake.setReducedMotion(true);
    shake.addShot(90, false);
    shake.addDamage(60, 0.085);
    shake.addBlast(1, 10);
    expect(shake.sample(0.016)).toEqual({ pitch: 0, yaw: 0, roll: 0 });
  });
});
