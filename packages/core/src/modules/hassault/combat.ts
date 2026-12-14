/**
 * The client's half of shooting: trigger discipline, weapon selection, recoil.
 *
 * Nothing here decides whether anything was *hit* — that is the server's job and
 * only the server's (`backend/modules/hassault/weapons.py`). What this owns is
 * everything that has to happen on the frame the button goes down, because a gun
 * that waits a round trip to acknowledge the trigger does not feel like a gun:
 * the crosshair kicks, the magazine counts down, and the next command carries
 * `fire: true`.
 *
 * The rate limit here is not a second enforcement of the fire rate. The server
 * enforces it; this exists so a 62 rpm sniper does not send sixty `fire` flags a
 * second for the server to throw away fifty-nine of.
 *
 * Ammo is predicted the same way, and corrected the same way: the count shown is
 * decremented locally on each shot and overwritten by `you.ammo` on the next
 * snapshot. Prediction that is usually right and always corrected, which is the
 * same bargain the movement code makes.
 *
 * Deliberately free of three and of React so all of it is unit-testable headless.
 */
import type { WeaponSpec } from './api';
import { residualSpread, sprayOffset } from './trace';
import type { LoadoutSlots, SelfState, ShotIntent, Vec3 } from './net';
import { visualId } from './weapon-visuals';

/** No shot intent at all — offline, dead, or between matches. */
export const NO_SHOT: ShotIntent = {
  fire: false,
  reload: false,
  weapon: -1,
  viewT: 0,
  scoped: 0,
};

/** Recoil push while crouched, from AC's `attackphysics`. */
export const CROUCH_KICK_SCALE = 0.75;
/** Airborne recoil transfer multiplier for skill-based jump-shoot trick jumps. */
export const AIR_KICK_BOOST = 1.35;

/** Attack interval for knife quick slash (left-click). */
export const KNIFE_SLASH_INTERVAL = 0.32;
/** Attack interval for knife heavy stab (right-click). */
export const KNIFE_STAB_INTERVAL = 0.75;

/**
 * The impulse a shot applies to the **shooter**, in cubes per second.
 *
 * Opposite the aim, which is the entire mechanic: aim at the floor and the push is
 * upward, so a jump plus a well-timed blast reaches ledges a jump cannot.
 * Mirrors `kick_vector` in `backend/modules/hassault/weapons.py` and is computed
 * from the *served* `kickback` number, so the client cannot disagree with the
 * server about how far it just got shoved.
 */
export function kickVector(
  weapon: WeaponSpec | undefined,
  yaw: number,
  pitch: number,
  crouching = false,
  airborne = false,
): Vec3 {
  if (!weapon || weapon.kickback <= 0) return { x: 0, y: 0, z: 0 };
  const push =
    weapon.kickback * (crouching ? CROUCH_KICK_SCALE : 1) * (airborne ? AIR_KICK_BOOST : 1);
  const cp = Math.cos(pitch);
  return {
    x: -cp * Math.cos(yaw) * push,
    y: -cp * Math.sin(yaw) * push,
    z: -Math.sin(pitch) * push,
  };
}

/**
 * Upward kick per shot, in radians, as a function of the weapon.
 *
 * Tied to spread rather than to damage: a weapon that is already imprecise
 * should also be the one that climbs, and the two then reinforce each other
 * instead of being independent dials to balance.
 */
export function recoilKick(weapon: WeaponSpec): number {
  return 0.011 + weapon.spread * 0.85;
}

/**
 * Radians per second the view drifts back down after a burst.
 *
 * Tuned against a whole pattern rather than against a single kick: the rifle's
 * table climbs about 0.086 rad over twenty rounds, and a recovery that took
 * longer than the burst did would leave the crosshair drifting for a second
 * after a fight was over.
 */
const RECOVERY_RATE = 1.6;

export class ShotController {
  weapons: WeaponSpec[] = [];
  /** The slot we believe we are holding. Corrected from `you.weapon`. */
  slot = 0;
  /** What is in hand and the loadout by slot, from the last `you`. `null`
   * from an older server, where every weapon is held and keys pick indexes. */
  heldWeapons: number[] | null = null;
  slots: LoadoutSlots | null = null;
  /** Predicted magazine, so the HUD counts down on the frame you fire. */
  ammo = 0;
  /**
   * Zoom step: 0 unscoped, otherwise 1-based into the weapon's `zoomLevels`.
   *
   * Client-owned, like the view angles and for the same reason — it changes what
   * you can see and how far the mouse moves you, both of which are already
   * yours. The server reads it only to pick a shot's cone, and clamps it.
   */
  scoped = 0;
  /**
   * How far into the spray pattern we are.
   *
   * Predicted on the frame we fire and **adopted from `you.sprayIndex`** on the
   * next snapshot, exactly as `ammo` is. That correction is what removes the
   * whole class of index drift: a shot the server refused would otherwise leave
   * us one step ahead of the pattern for the rest of the magazine, kicking the
   * camera for bullets that never left.
   */
  sprayIndex = 0;

  /**
   * Whether the trigger is disabled because something else is in your hand.
   *
   * One flag rather than a guard at three call sites, and it deliberately sits
   * *after* the reconciliation half of `frame`: the slot, the scope clamp, the
   * ammo and the reload correction are the server's word about what you are
   * holding and must land whether or not you can currently shoot it. Skipping
   * them would leave the HUD describing a weapon you put away two seconds ago.
   */
  private blocked = false;

  private held = false;
  private heldAlt = false;
  /** Semi-automatic weapons need the button released between shots. */
  private triggerUsed = false;
  /**
   * A press seen since the last frame. A click can go down and up between two
   * frames, and `held` alone would never see it — the shot just vanished, most
   * noticeably on a sniper where every click is a deliberate single.
   */
  private clicked = false;
  private lastFireMs = -Infinity;
  private wantReload = false;
  private wantSlot = -1;
  /** Kick not yet recovered, so recovery cannot pull the view below where it started. */
  private owed = 0;
  private pendingKick = 0;
  private pendingYawKick = 0;

  /** Camera view-punch spring state (GoldSrc v_punchangle equivalent) */
  punchPitch = 0;
  punchPitchVel = 0;
  punchYaw = 0;
  punchYawVel = 0;

  /** Apply an instantaneous rotational punch impulse to camera */
  punch(pitchKick: number, yawKick = 0): void {
    this.punchPitchVel += pitchKick;
    this.punchYawVel += yawKick;
  }

  /** Step the view punch damped harmonic oscillator */
  updatePunch(dt: number): { pitch: number; yaw: number } {
    const springK = 32.0; // Spring stiffness
    const damping = 18.0; // Critically damped decay
    this.punchPitchVel += (-springK * this.punchPitch - damping * this.punchPitchVel) * dt;
    this.punchPitch += this.punchPitchVel * dt;
    this.punchYawVel += (-springK * this.punchYaw - damping * this.punchYawVel) * dt;
    this.punchYaw += this.punchYawVel * dt;
    return { pitch: this.punchPitch, yaw: this.punchYaw };
  }

  setWeapons(specs: WeaponSpec[], slot: number): void {
    this.weapons = specs;
    this.slot = Math.max(0, Math.min(specs.length - 1, slot));
    this.ammo = this.weapon?.mag ?? 0;
  }

  get weapon(): WeaponSpec | undefined {
    return this.weapons[this.slot];
  }

  get isKnife(): boolean {
    return visualId(this.weapon) === 'knife';
  }

  /**
   * Block or unblock the trigger. Set while a grenade is in hand.
   *
   * Cosmetic to the wire: nothing here changes the slot the server thinks you
   * hold. That is the whole reason it exists rather than `select`-ing something
   * else — `select` puts `weapon: n` on the wire and `_handle_combat` **cancels
   * an in-flight reload** on a switch, so equipping a grenade would silently
   * abort a reload and cost a real switch delay.
   */
  setBlocked(blocked: boolean): void {
    this.blocked = blocked;
    // Releasing here as well: a trigger left held while the grenade came up
    // would fire on the frame the weapon came back.
    if (blocked) {
      this.clicked = false;
      this.release();
      this.releaseAlt();
    }
  }

  press(): void {
    this.held = true;
    this.clicked = true;
  }

  release(): void {
    this.held = false;
    this.triggerUsed = false;
  }

  pressAlt(): void {
    this.heldAlt = true;
  }

  releaseAlt(): void {
    this.heldAlt = false;
    this.triggerUsed = false;
  }

  requestReload(): void {
    this.wantReload = true;
  }

  previousSlot: number = 0;

  /** Select a slot. Out-of-range numbers are ignored rather than clamped: they
   * come from a key the player pressed, and `6` means nothing, not "the last one". */
  /**
   * A number key: 1 primary, 2 secondary, 3 knife, the CS layout. Against a
   * server too old to send `slots`, key N is weapon N as it always was.
   */
  selectKey(key: number): void {
    if (!this.slots) {
      this.select(key - 1);
      return;
    }
    const order = [this.slots.primary, this.slots.secondary, this.slots.melee];
    const index = order[key - 1];
    if (index !== undefined) this.select(index);
  }

  private holds(index: number): boolean {
    return this.heldWeapons === null || this.heldWeapons.includes(index);
  }

  select(slot: number): void {
    if (slot >= 0 && slot < this.weapons.length && slot !== this.slot && this.holds(slot)) {
      this.previousSlot = this.slot;
      this.wantSlot = slot;
      this.slot = slot;
      // A switch does not carry a *held* trigger with it. With the button up there
      // is nothing to carry, and marking it used anyway would eat the first click
      // after every switch, since only a release clears it.
      this.triggerUsed = this.held;
      // Nor does it carry the scope. Coming out of a switch still zoomed would
      // leave you at 4× holding a shotgun, and the FOV is the one piece of state
      // here you cannot see the cause of.
      this.scoped = 0;
      // Combat Arms "QQ" quick-switch rechamber cancel for sniper
      const targetWeapon = this.weapons[slot];
      const bolt = targetWeapon?.boltAction ?? targetWeapon?.id === 'sniper';
      if (targetWeapon && bolt && performance.now() - this.lastFireMs >= 500) {
        this.lastFireMs = performance.now() - targetWeapon.interval * 1000;
      }
    }
  }

  /** Quick switch (QQ) toggling between current and previous weapon slot */
  quickSwitch(): void {
    let target = this.previousSlot;
    if (target === this.slot) {
      target = this.slot === 0 ? 1 : 0;
    }
    if (target >= 0 && target < this.weapons.length) {
      this.select(target);
    }
  }

  /**
   * Step the scope: none → each magnification in turn → none.
   *
   * A cycle rather than a hold, because the zoom levels are discrete: holding a
   * button to stay at 2× and a *different* gesture to reach 4× is two controls
   * for one axis. Weapons without a scope ignore this entirely rather than
   * consuming the click, so the button stays free to mean something else later.
   */
  cycleScope(): void {
    // The right button is the toss while a grenade is up. A scope that still
    // stepped would leave a sniper zoomed at 4x with a grenade in hand.
    if (this.blocked) return;
    const levels = this.weapon?.zoomLevels ?? [];
    if (levels.length === 0) return;
    this.scoped = this.scoped >= levels.length ? 0 : this.scoped + 1;
  }

  /** Current magnification: 1 when unscoped, so callers can divide by it blind. */
  magnification(): number {
    if (this.scoped <= 0) return 1;
    return this.weapon?.zoomLevels?.[this.scoped - 1] ?? 1;
  }

  /** Drop the scope — death, a menu, leaving a match. */
  unscope(): void {
    this.scoped = 0;
  }

  cycle(direction: number): void {
    if (this.weapons.length === 0) return;
    // Through what is in hand only, or the wheel would stop on weapons the
    // server refuses and look broken.
    const ring = this.heldWeapons ?? this.weapons.map((_, i) => i);
    if (ring.length === 0) return;
    const at = Math.max(0, ring.indexOf(this.slot));
    this.select(ring[(at + direction + ring.length) % ring.length]);
  }

  /**
   * The combat half of this frame's command.
   *
   * `you` is the last authoritative word on our own state; when it disagrees
   * with what we predicted — a switch the server rejected, ammo we thought we
   * had — the server wins, exactly as it does for position.
   */
  frame(nowMs: number, viewT: number, you: SelfState | null): ShotIntent {
    const intent: ShotIntent = { fire: false, reload: false, weapon: -1, viewT, scoped: 0 };
    if (this.weapons.length === 0) return intent;
    // One frame's worth of latch: consumed here whether or not we can fire, so a
    // click during a reload does not go off a second later.
    const clicked = this.clicked;
    this.clicked = false;

    if (this.wantSlot >= 0) {
      intent.weapon = this.wantSlot;
      this.wantSlot = -1;
      // A pending switch is ours until the server answers; adopting `you.weapon`
      // now would flip the HUD back for the one round trip it takes to land.
      this.ammo = you && you.weapon === this.slot ? you.ammo : (this.weapon?.mag ?? 0);
    } else if (you) {
      this.slot = you.weapon;
      this.ammo = you.ammo;
    }
    if (you) {
      this.heldWeapons = you.held ?? null;
      this.slots = you.slots ?? null;
    }
    // The server's word on where we are in the pattern. Taken whenever it is on
    // the wire, including through a pending switch — the index is about the
    // trigger, not about which slot the switch settles on.
    if (you && you.sprayIndex !== undefined) this.sprayIndex = you.sprayIndex;

    // Re-clamped every frame against whatever we are *now* holding, because the
    // slot above may have just been overwritten by the server. A switch we did
    // not initiate — a pickup, a correction — must drop the scope for the same
    // reason `select` does, and only this line sees those.
    const levels = this.weapon?.zoomLevels?.length ?? 0;
    if (this.scoped > levels) this.scoped = 0;
    // Dying unscopes. The respawn is somewhere else entirely, and arriving there
    // at 4× is a way to lose a fight you have not started yet.
    if (you && !you.alive) this.scoped = 0;
    intent.scoped = this.scoped;

    if (this.wantReload) {
      this.wantReload = false;
      intent.reload = true;
    }

    const weapon = this.weapon;
    // Everything above this line is the server's word about what we hold, and
    // lands regardless — see `blocked`.
    if (this.blocked) return intent;
    if (!weapon || !you || !you.alive) return intent;
    if (you.reloading) return intent;

    // Knife attack handling:
    // Left-click (held): quick slashing (~0.32s interval)
    // Right-click (heldAlt): heavy stabbing (~0.75s interval)
    if (visualId(weapon) === 'knife') {
      const isAlt = this.heldAlt;
      const attacking = this.held || isAlt || clicked;
      if (!attacking || this.triggerUsed) return intent;

      const interval = isAlt ? KNIFE_STAB_INTERVAL : KNIFE_SLASH_INTERVAL;
      if (nowMs - this.lastFireMs < interval * 1000) return intent;

      this.lastFireMs = nowMs;
      this.triggerUsed = this.held || isAlt;
      intent.fire = true;
      intent.altFire = isAlt;
      return intent;
    }

    if (weapon.mag > 0 && this.ammo <= 0) {
      // Out. Ask for the reload the server is about to start anyway, so the HUD
      // shows it on this frame rather than on the next snapshot.
      if (this.held || clicked) intent.reload = true;
      return intent;
    }
    if (!(this.held || clicked) || (!weapon.auto && this.triggerUsed)) return intent;
    if (nowMs - this.lastFireMs < weapon.interval * 1000) return intent;

    this.lastFireMs = nowMs;
    // A click that already came back up has nothing left to wait for.
    this.triggerUsed = this.held;
    if (weapon.mag > 0) this.ammo -= 1;
    intent.fire = true;

    if (weapon.spray && weapon.spray.length > 0) {
      // **The pattern, as a delta.** The served table is absolute — it is a
      // shape on a wall that a player memorises — but the camera accumulates,
      // so what goes on it is the step from the last shot to this one.
      //
      // Applying the absolute instead is the mistake this comment exists for:
      // the crosshair walks away by the running sum of the whole table, and the
      // weapon becomes unusable within half a magazine while reading exactly
      // like a number somebody tuned badly.
      const here = sprayOffset(weapon, this.sprayIndex);
      const previous =
        this.sprayIndex > 0 ? sprayOffset(weapon, this.sprayIndex - 1) : ([0, 0] as const);
      const dyaw = here[0] - previous[0];
      const dpitch = here[1] - previous[1];
      this.pendingYawKick += dyaw;
      this.pendingKick += dpitch;
      // Only the climb is owed back. Recovery pulls the view down, and giving
      // back the lateral drift too would drag the crosshair sideways after a
      // burst — the one motion a player cannot anticipate.
      this.owed += Math.max(0, here[1] - previous[1]);
      this.sprayIndex += 1;
      this.punch(dpitch * 1.5, dyaw * 1.2);
    } else {
      // No pattern — four of the five weapons, and any server too old to send
      // one. A rifle with *no* recoil would be worse than the noise this
      // replaces, so the old behaviour is kept rather than skipped.
      const kick = recoilKick(weapon);
      const yawKick = (Math.random() - 0.5) * kick * 0.7;
      this.pendingKick += kick;
      this.pendingYawKick += yawKick;
      this.owed += kick;
      this.punch(kick * 1.5, yawKick * 1.2);
    }
    return intent;
  }

  /**
   * View-angle delta for this frame: the kick from any shot, plus recovery.
   *
   * Recovery never pulls below where the burst started (`owed` is what is left
   * to give back), so a player who fights the recoil down by hand does not then
   * get dragged further down when they stop.
   */
  recoil(dt: number): { yaw: number; pitch: number } {
    const pitch = this.pendingKick;
    const yaw = this.pendingYawKick;
    this.pendingKick = 0;
    this.pendingYawKick = 0;
    let recovered = 0;
    if (this.owed > 0 && pitch === 0) {
      recovered = Math.min(this.owed, RECOVERY_RATE * dt);
      this.owed -= recovered;
    }
    return { yaw, pitch: pitch - recovered };
  }

  /**
   * The cone the crosshair opens to, in radians — the one the *next* shot would
   * actually use.
   *
   * Through `residualSpread`, the function the range and the server both ask, so
   * an unscoped sniper shows its hip-fire penalty and a patterned weapon is not
   * drawn at its full `spread` (five times its real cone: a crosshair telling you
   * not to take a shot the weapon would have made). Pixels are `crosshair.ts`'s
   * business (`coneGapPx`), shared with the native client so both open the same
   * distance for the same cone.
   *
   * Movement is deliberately not in it yet. The browser used to add its own
   * speed and air bloom here, which the native client never drew and the server
   * never applied: a wider crosshair that changed nothing about where the shot
   * went. The served movement cone (P3) is what will put it back, in both.
   */
  crosshairCone(): number {
    const weapon = this.weapon;
    if (!weapon) return 0;
    return residualSpread(weapon, this.scoped);
  }

  reset(): void {
    this.held = false;
    this.heldAlt = false;
    this.triggerUsed = false;
    this.lastFireMs = -Infinity;
    this.wantReload = false;
    this.wantSlot = -1;
    this.owed = 0;
    this.pendingKick = 0;
    this.pendingYawKick = 0;
    this.scoped = 0;
    this.sprayIndex = 0;
    this.blocked = false;
    this.punchPitch = 0;
    this.punchPitchVel = 0;
    this.punchYaw = 0;
    this.punchYawVel = 0;
  }
}
