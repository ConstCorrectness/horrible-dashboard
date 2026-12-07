/**
 * Pure render-copy camera shake and trauma spring.
 *
 * Ported from the native client's camera-shake layer (`camera_shake.rs`):
 * weapon recoil micro-vibration, unarmored aim-punch / hit trauma, and nearby
 * grenade detonation shockwaves add rotational impulses that are composed onto
 * `camera.rotation` **at render time only**.
 *
 * CRITICAL INVARIANT: `CameraShake` never touches `player.yaw` or `player.pitch`,
 * so commands sent on the wire and server-side hit/accuracy math remain 100%
 * deterministic and unaffected by visual screen shake.
 */

export interface ShakeAngles {
  pitch: number;
  yaw: number;
  roll: number;
}

const ZERO_SHAKE: ShakeAngles = { pitch: 0, yaw: 0, roll: 0 };

/** Maximum rotational offsets in radians so shake stays crisp and never nauseating. */
const MAX_TRAUMA_PITCH = 0.032;
const MAX_TRAUMA_YAW = 0.024;
const MAX_TRAUMA_ROLL = 0.038;

/** Aim-punch spring stiffness and damping (underdamped punch-and-return like CS). */
const PUNCH_STIFFNESS = 135.0;
const PUNCH_DAMPING = 18.0;

export class CameraShake {
  private trauma = 0;
  private phase = 0;
  private punchPitch = 0;
  private punchVelPitch = 0;
  private punchRoll = 0;
  private punchVelRoll = 0;
  private reducedMotion = false;

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) this.reset();
  }

  reset(): void {
    this.trauma = 0;
    this.punchPitch = 0;
    this.punchVelPitch = 0;
    this.punchRoll = 0;
    this.punchVelRoll = 0;
  }

  /** Micro-impulse when firing a weapon (scaled by damage / kick). */
  addShot(damage: number, suppressed = false): void {
    if (this.reducedMotion) return;
    const heft = Math.max(0.15, Math.min(1.0, damage / 95));
    const scale = suppressed ? 0.55 : 1.0;
    this.trauma = Math.min(0.45, this.trauma + 0.08 * heft * scale);
    this.punchVelPitch += 0.32 * heft * scale;
  }

  /**
   * Incoming bullet/explosion damage and authoritative unarmored `aimPunch`
   * (radians, ~0.045–0.085 rad unarmored, ~0.004 rad armored).
   */
  addDamage(amount: number, aimPunchRad = 0): void {
    if (this.reducedMotion) return;
    const frac = Math.max(0, Math.min(1, amount / 65));
    this.trauma = Math.min(1.0, this.trauma + 0.22 * frac + aimPunchRad * 2.5);
    // Upward flinch kick on aim-punch + slight alternating roll
    const kick = Math.max(aimPunchRad, frac * 0.012);
    this.punchPitch += kick * 0.65;
    this.punchVelPitch += kick * 6.5;
    const sign = Math.sin(this.phase * 7.3) >= 0 ? 1 : -1;
    this.punchVelRoll += sign * kick * 3.8;
  }

  /** Shockwave rumble from a nearby HE or flash detonation. */
  addBlast(distance: number, radius: number): void {
    if (this.reducedMotion || radius <= 0) return;
    const reach = radius * 2.2;
    if (distance >= reach) return;
    const falloff = 1 - distance / reach;
    const strength = falloff * falloff;
    this.trauma = Math.min(1.0, this.trauma + 0.72 * strength);
    this.punchVelPitch += 0.45 * strength;
  }

  /**
   * Advance by `dt` seconds and return render-only angle offsets `{ pitch, yaw, roll }`.
   */
  sample(dt: number): ShakeAngles {
    if (this.reducedMotion) return ZERO_SHAKE;
    const step = Math.max(0, Math.min(0.05, dt));
    if (
      this.trauma <= 1e-4 &&
      Math.abs(this.punchPitch) <= 1e-4 &&
      Math.abs(this.punchVelPitch) <= 1e-4 &&
      Math.abs(this.punchRoll) <= 1e-4 &&
      Math.abs(this.punchVelRoll) <= 1e-4
    ) {
      this.reset();
      return ZERO_SHAKE;
    }

    this.phase += step * 42.0;
    this.trauma = Math.max(0, this.trauma - step * 2.6);

    // Integrate damped spring for aim-punch flinch
    const accP = -PUNCH_STIFFNESS * this.punchPitch - PUNCH_DAMPING * this.punchVelPitch;
    this.punchVelPitch += accP * step;
    this.punchPitch += this.punchVelPitch * step;

    const accR = -PUNCH_STIFFNESS * this.punchRoll - PUNCH_DAMPING * this.punchVelRoll;
    this.punchVelRoll += accR * step;
    this.punchRoll += this.punchVelRoll * step;

    // Quadratic trauma envelope (GDC trauma^2 feel)
    const env = this.trauma * this.trauma;
    const vibPitch = Math.sin(this.phase * 1.7) * MAX_TRAUMA_PITCH * env;
    const vibYaw = Math.cos(this.phase * 1.3 + 0.9) * MAX_TRAUMA_YAW * env;
    const vibRoll = Math.sin(this.phase * 2.1 + 1.8) * MAX_TRAUMA_ROLL * env;

    return {
      pitch: this.punchPitch + vibPitch,
      yaw: vibYaw,
      roll: this.punchRoll + vibRoll,
    };
  }
}
