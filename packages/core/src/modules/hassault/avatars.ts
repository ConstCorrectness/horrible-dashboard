/**
 * Remote-player avatars: articulated humanoid character models, animations, and nameplates.
 *
 * Uses `CharacterModel` and `CharacterAnimator` to render natural low-poly tactical operators
 * with breathing sway, multi-directional locomotion, dynamic crouching, airborne tucking,
 * aim pitch looking, weapon props, and muzzle flashes.
 *
 * Strictly respects canonical collision dimensions (r=1.1, h=5.2) ensuring 100% hitbox invariance.
 */
import type * as THREE from 'three';

import { agentFor, lookKey, skinFor, type Cosmetics } from './cosmetics';
import { currentHitbox } from './hitbox';
import {
  CharacterAnimator,
  CharacterModel,
  loadOperator,
  OPERATOR_CT_URL,
  OPERATOR_T_URL,
  type OperatorAsset,
} from './models';
import type { PlayerRow } from './net';
import { PLAYER_ABOVE_EYE, PLAYER_EYE_HEIGHT } from './world';
import { weaponIdAt } from './weapon-visuals';

/**
 * The debug hitbox, and the band inside it that takes the head multiplier.
 */
const HITBOX_COLOR = 0x33f2d9;
const HEAD_BAND_COLOR = 0xffc740;

/**
 * The avatar's rotation about Three's Y for a player at `yaw`.
 *
 * Mixamo characters face **+Z** in model space, and a +Z-facing object turned
 * by θ about Y faces (sin θ, cos θ) in Three's (x, z). Setting that equal to the
 * cube heading (cos yaw, sin yaw) gives θ = π/2 − yaw.
 *
 * Not the camera's `-yaw - π/2`: that is for a -Z forward, which the box rig
 * this model replaced had and the operator does not. Reusing it drew every
 * remote player facing exactly away from where they were looking. The native
 * client pins the same thing as `FACING_OFFSET` in `character.rs`.
 */
export function avatarRotationY(yaw: number): number {
  return Math.PI / 2 - yaw;
}

interface Avatar {
  group: THREE.Group;
  model: CharacterModel;
  animator: CharacterAnimator;
  /** The agent it was built wearing (`cosmetics.lookKey`). */
  lookKey: string;
  dispose: () => void;
  /** The row `sync` placed it at, waiting for `animate`. */
  row: PlayerRow | null;
  /** Frame time `sync` has seen since the last `animate`. */
  dt: number;
}

/** A standing body's height, feet to crown, in cube units. */
const BODY_HEIGHT = PLAYER_EYE_HEIGHT + PLAYER_ABOVE_EYE;
/**
 * The sphere a body is tested against the view with: centred half way up, and
 * as wide as the body is tall, so a death clip that lays it out flat in any
 * direction, or a rifle held out at arm's length, is still inside it.
 */
const BODY_RADIUS = BODY_HEIGHT;

interface Hitbox {
  group: THREE.Group;
  body: THREE.LineSegments;
  head: THREE.LineSegments;
  dispose: () => void;
}

/**
 * Manages the set of avatar objects in a scene, keyed by player id.
 *
 * `sync` is called every frame with whatever the interpolator produced, and
 * diffs against what is already in the scene — creating, moving and disposing as
 * membership changes. `animate` then poses the bodies, once the camera has been
 * placed for the frame: it skips the animation of every body outside the view
 * (`CharacterAnimator.update`), which nobody can see and nothing else reads —
 * hitboxes are the server's.
 */
export class AvatarPool {
  private avatars = new Map<string, Avatar>();
  /**
   * The debug hitboxes, if enabled via `draw.hitboxes`.
   */
  private hitboxes = new Map<string, Hitbox>();
  private showHitboxes = false;
  private hiddenId: string | null = null;

  /**
   * The operator GLB, once it has arrived.
   *
   * Avatars cannot be built before it does, so `sync` draws none until it
   * resolves and then picks up on the next frame. A match that starts while the
   * model is still downloading is missing its bodies for a moment rather than
   * throwing — and hitboxes, which need no asset, keep drawing throughout.
   */
  private assetCT: OperatorAsset | null = null;
  private assetT: OperatorAsset | null = null;
  private assetFailed = false;

  constructor(
    private readonly three: typeof THREE,
    private readonly scene: THREE.Scene,
  ) {
    const ct = loadOperator(OPERATOR_CT_URL)
      .then((asset) => {
        this.assetCT = asset;
      })
      .catch((err) => {
        this.assetFailed = true;
        console.error('hassault: CT operator model failed to load; players will not be drawn', err);
      });

    const t = loadOperator(OPERATOR_T_URL)
      .then((asset) => {
        this.assetT = asset;
      })
      .catch((err) => {
        console.warn('hassault: T operator model failed to load; will fall back to CT', err);
      });
    this.loaded = Promise.all([ct, t]).then(() => undefined);
  }

  /** Whether the operator model is in hand. Surfaced for the boot overlay. */
  get ready(): boolean {
    return this.assetCT !== null;
  }

  /** Whether the model gave up loading, so a caller can say so rather than wait. */
  get failed(): boolean {
    return this.assetFailed;
  }

  /**
   * Draw (or stop drawing) the exact volume a shot is resolved against.
   */
  setHitboxes(on: boolean): void {
    if (this.showHitboxes === on) return;
    this.showHitboxes = on;
    if (!on) {
      for (const box of this.hitboxes.values()) box.dispose();
      this.hitboxes.clear();
    }
  }

  private createHitbox(): Hitbox {
    const three = this.three;
    const group = new three.Group();
    const unit = new three.BoxGeometry(1, 1, 1);
    const edges = new three.EdgesGeometry(unit);

    const bodyMat = new three.LineBasicMaterial({ color: HITBOX_COLOR });
    const headMat = new three.LineBasicMaterial({ color: HEAD_BAND_COLOR });
    const body = new three.LineSegments(edges, bodyMat);
    const head = new three.LineSegments(edges, headMat);
    group.add(body);
    group.add(head);
    this.scene.add(group);

    return {
      group,
      body,
      head,
      dispose: () => {
        this.scene.remove(group);
        unit.dispose();
        edges.dispose();
        bodyMat.dispose();
        headMat.dispose();
      },
    };
  }

  /**
   * Put each debug hitbox where the server would rewind a shot to.
   */
  private syncHitboxes(rows: PlayerRow[], seen: Set<string>): void {
    const spec = currentHitbox();
    const drawable = spec.shape === 'cylinder';
    for (const row of rows) {
      if (!drawable || row.alive === false) continue;
      let box = this.hitboxes.get(row.id);
      if (!box) {
        box = this.createHitbox();
        this.hitboxes.set(row.id, box);
      }
      const crouch = row.crouch ?? 0;
      const height = spec.standingHeight + (spec.crouchHeight - spec.standingHeight) * crouch;
      const width = spec.radius * 2;

      // Cube (x, y, height) -> Three (x, height, z)
      box.group.position.set(row.x, row.z, row.y);
      box.body.scale.set(width, height, width);
      box.body.position.y = height / 2;

      const band = Math.min(spec.headBand, height);
      box.head.scale.set(width, band, width);
      box.head.position.y = height - band / 2;
    }
    for (const [id, box] of this.hitboxes) {
      if (seen.has(id)) continue;
      box.dispose();
      this.hitboxes.delete(id);
    }
  }

  private create(row: PlayerRow, asset: OperatorAsset): Omit<Avatar, 'lookKey' | 'row' | 'dt'> {
    // Meshes receive shadow but never cast: the scene's shadow map is rendered
    // once per map and holds static world geometry only (see
    // `HorribleAssaultPanel`), so a casting avatar would leave its shadow
    // standing where it used to be — whereas *receiving* against a static map is
    // exact, and is what stops a player crossing a shaded doorway staying lit
    // like a cutout. `instantiateOperator` sets the flag as it walks the clone.
    const model = new CharacterModel(
      this.three,
      asset,
      row.team,
      row.name,
      agentFor(this.looks[row.id], row.team),
    );
    const animator = new CharacterAnimator(this.three, model, asset);
    const group = model.rootGroup;
    this.scene.add(group);

    return {
      group,
      model,
      animator,
      dispose: () => {
        this.scene.remove(group);
        animator.dispose();
        model.dispose();
      },
    };
  }

  sync(rows: PlayerRow[], dt = 0.016): void {
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      const isT = row.team === 1;
      const asset = isT ? (this.assetT ?? this.assetCT) : (this.assetCT ?? this.assetT);
      if (!asset) continue;

      const look = this.looks[row.id];
      const key = lookKey(agentFor(look, row.team));
      let avatar = this.avatars.get(row.id);
      if (avatar && avatar.lookKey !== key) {
        // A new agent, or a side swap: the wash is baked into the operator's
        // materials, so it is rebuilt. Once a match, not once a frame.
        avatar.dispose();
        this.avatars.delete(row.id);
        avatar = undefined;
      }
      if (!avatar) {
        avatar = { ...this.create(row, asset), lookKey: key, row: null, dt: 0 };
        this.avatars.set(row.id, avatar);
      }

      // A dead player stays drawn so the death animation can play out. The rig
      // this replaced had no death clip to run, so hiding the body on the frame
      // it died was all there was; now hiding it would cut the kill short.
      // When spectating a teammate in first person, hide that teammate's 3P body
      // so the operator mesh never clips the spectator camera.
      avatar.group.visible = row.id !== this.hiddenId;

      // Position in Three.js coordinates: Cube (x, y, height) -> Three (x, height, z)
      avatar.group.position.set(row.x, row.z, row.y);

      avatar.group.rotation.y = avatarRotationY(row.yaw);

      // Clip selection, crossfades, aim pitch, weapon and stale fade: in
      // `animate`, once the camera is placed. The time adds up if a frame
      // syncs without animating, so no clip loses it.
      avatar.row = row;
      avatar.dt += dt;
      avatar.model.setWeaponSkin(skinFor(look, row.team, weaponIdAt(row.weapon ?? -1)));
    }

    for (const [id, avatar] of this.avatars) {
      if (seen.has(id)) continue;
      avatar.dispose();
      this.avatars.delete(id);
    }

    if (this.showHitboxes) this.syncHitboxes(rows, seen);
  }

  /**
   * Settles once both operator loads have (either way), so a caller can wait
   * for the bodies before compiling them.
   */
  readonly loaded: Promise<void>;

  /**
   * One body per loaded operator, never added to the scene, for `prewarm` to
   * compile: the first player to appear otherwise compiles the operator's
   * programs on the frame they do. The caller disposes it.
   */
  warmupBodies(): { roots: THREE.Object3D[]; dispose: () => void } {
    const rows: PlayerRow[] = [];
    if (this.assetCT) rows.push({ id: 'warmup-ct', team: 0, x: 0, y: 0, z: 0, yaw: 0 } as PlayerRow);
    if (this.assetT) rows.push({ id: 'warmup-t', team: 1, x: 0, y: 0, z: 0, yaw: 0 } as PlayerRow);
    const made = rows.map((row) => {
      const asset = row.team === 1 ? this.assetT! : this.assetCT!;
      const model = new CharacterModel(this.three, asset, row.team, '', agentFor(undefined, row.team));
      return model;
    });
    return {
      roots: made.map((m) => m.rootGroup),
      dispose: () => {
        for (const m of made) m.dispose();
      },
    };
  }

  /** The view test's sphere, reused every frame. */
  private sphere: THREE.Sphere | null = null;

  /**
   * Pose every body `sync` placed, against this frame's `view`. Without a view
   * every body animates, as before.
   */
  animate(view?: THREE.Frustum): void {
    const sphere = (this.sphere ??= new this.three.Sphere());
    for (const avatar of this.avatars.values()) {
      const row = avatar.row;
      if (!row) continue;
      sphere.center.set(row.x, row.z + BODY_HEIGHT * 0.5, row.y);
      sphere.radius = BODY_RADIUS;
      const inView = !view || view.intersectsSphere(sphere);
      avatar.animator.update(avatar.dt, row, inView);
      avatar.row = null;
      avatar.dt = 0;
    }
  }

  /** How each player looks, by id: the session's copy (`cosmetics.ts`). */
  private looks: Record<string, Cosmetics> = {};

  setLooks(looks: Record<string, Cosmetics>): void {
    this.looks = looks;
  }

  /**
   * A shot left this player's weapon.
   *
   * Driven from the snapshot's `fx`, which is the only place a client learns
   * that somebody else fired — `PlayerRow` carries no trigger state, because a
   * shot is an event and a row is a position. Silently ignores an id with no
   * avatar: our own shots arrive here too and we do not draw ourselves.
   */
  /** Hide one player's 3P operator while spectating through their eyes. */
  setHiddenId(id: string | null): void {
    if (this.hiddenId === id) return;
    if (this.hiddenId) {
      const prev = this.avatars.get(this.hiddenId);
      if (prev) prev.group.visible = true;
    }
    this.hiddenId = id;
    if (id) {
      const next = this.avatars.get(id);
      if (next) next.group.visible = false;
    }
  }

  fired(id: string, suppressed = false): void {
    this.avatars.get(id)?.animator.triggerRecoil(suppressed);
  }

  dispose(): void {
    for (const avatar of this.avatars.values()) avatar.dispose();
    this.avatars.clear();
    for (const box of this.hitboxes.values()) box.dispose();
    this.hitboxes.clear();
  }

  get size(): number {
    return this.avatars.size;
  }
}
