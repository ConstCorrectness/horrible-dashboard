/**
 * One player's operator: the skinned Mixamo character, plus the props the GLB
 * does not carry.
 *
 * Replaced a rig built out of 48 box primitives parented into hand-written
 * joint groups. That rig could only be posed, never deformed — each limb was a
 * rigid box pivoting about a `Group` — so the Mixamo clips had nothing to bind
 * to and the motion had to be written by hand in trigonometry. This is a real
 * `SkinnedMesh` on a real skeleton, so `CharacterAnimator` plays clips instead
 * of computing poses.
 *
 * Constrained to the canonical cylinder (r=1.1, h=5.2) the same way its
 * predecessor was: the GLB is scaled to `standingHeight` at build time by
 * `scripts/build_hassault_character.mjs`, so what is drawn matches what a shot
 * is resolved against.
 */

import type * as THREE from 'three';

import { DEFAULT_HITBOX } from '../hitbox';
import {
  CHARACTER_FLOOR,
  instantiateOperator,
  type OperatorAsset,
  type OperatorInstance,
} from './operator';
import { buildMuzzleFlash, buildWeaponProps, createNameplateTexture } from './props';
import { resolveAvatarSkin, type AvatarSkinPalette } from './skins';
import { computeLocalBox, loadWeaponModel, PROP_ENV_INTENSITY } from './weapons';
import type { AgentLook } from '../cosmetics';
import { paletteFor, type WeaponSkin } from '../viewmodel';
import { visualSlot } from '../weapon-visuals';

const STANDING_HEIGHT = DEFAULT_HITBOX.standingHeight;

/** Wire weapon order matching `backend/modules/hassault/weapons.py` indices `0..11`. */
const WIRE_WEAPON_IDS = [
  'knife',
  'pistol',
  'assault',
  'shotgun',
  'sniper',
  'hand_cannon',
  'smg',
  'raider',
  'lancer',
  'lancer_s',
  'scout',
  'breacher',
] as const;

/** Base procedural fallback prop index (0..4) for each wire slot (0..11). */
const WIRE_FALLBACK_BASE_SLOT = [0, 1, 2, 3, 4, 1, 2, 2, 2, 2, 4, 3] as const;

/**
 * The bone a weapon is held in, and how the prop sits in that hand.
 *
 * Mixamo's hand bone points down the fingers with Y up the back of the hand, so
 * a weapon modelled down +Z needs rotating into it. These were dialled in
 * against `rifle_aiming_idle`, which is the pose a player is in most of the time.
 */
const GRIP_BONE = 'RightHand';
/** Offset from `RightHand` wrist pivot into the palm, stated in **cube units**. */
const GRIP_CUBE_POSITION: readonly [number, number, number] = [0.0, 0.05, 0.24];
const GRIP_ROTATION: readonly [number, number, number] = [-Math.PI / 2, 0, Math.PI / 2];

/**
 * Scale a weapon prop (authored in cube units) to match a 5.2-cube (1.8 m) operator.
 *
 * Mixamo's rig is authored in centimetres and scaled down (~0.025–0.0285) on the
 * armature root above `RightHand`. Dividing by `hand`'s inherited world scale
 * keeps the held weapon at true cube dimensions (~2.2 cubes / ~77 cm for a rifle)
 * instead of shrinking 35x into a sub-pixel speck inside the fist.
 */
const GRIP_CUBE_SCALE = 0.92;

/** An unskinned prop's body. */
const BARE_METAL = 0x27272a;

/** `#rrggbb` to an integer, or the fallback. */
function hexOr(value: string, fallback: number): number {
  const hex = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  return hex ? parseInt(hex[1], 16) : fallback;
}

export class CharacterModel {
  /** What `avatars.ts` positions. Everything else hangs off it. */
  readonly rootGroup: THREE.Group;
  readonly instance: OperatorInstance;
  /** Bones by sanitised Mixamo name — `Hips`, `Spine1`, `RightHand`. */
  readonly bones: ReadonlyMap<string, THREE.Bone>;
  readonly weaponSocket: THREE.Group;
  readonly nameplate: THREE.Sprite;
  readonly muzzleFlash: THREE.Mesh;
  readonly contactShadow: THREE.Mesh;

  private readonly weaponProps: THREE.Group[];
  private readonly skinPalette: AvatarSkinPalette;
  /** The prop materials, shared by every prop: only one is ever shown, so a
   * weapon skin recolours these two rather than one pair per gun. */
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly trimMat: THREE.MeshStandardMaterial;
  private currentSkinKey = '';
  private currentWeaponSlot = -1;
  private currentOpacity = 1;
  private disposed = false;
  /** Each material's own `transparent` flag, so a fade can be undone exactly. */
  private readonly opaqueModes = new Map<THREE.Material, boolean>();
  /** Cloned PBR materials on loaded 3D GLB weapon props, with their original base colors. */
  private readonly glbMaterials: Array<{
    mat: THREE.MeshStandardMaterial;
    baseColor: THREE.Color;
    transparent: boolean;
  }> = [];
  private disposables: { dispose: () => void }[] = [];

  constructor(
    three: typeof THREE,
    asset: OperatorAsset,
    team: number,
    name: string,
    agent?: AgentLook | null,
  ) {
    const base = resolveAvatarSkin(team, agent?.id);
    // The server's colours win over this client's catalogue: an agent this
    // build has never heard of is still drawn the way its wearer chose.
    this.skinPalette = agent
      ? { ...base, armorColor: hexOr(agent.armor, base.armorColor), trimColor: hexOr(agent.trim, base.trimColor) }
      : base;
    this.rootGroup = new three.Group();

    this.instance = instantiateOperator(three, asset, this.skinPalette.armorColor);
    this.rootGroup.add(this.instance.root);
    this.bones = this.instance.bones;
    for (const material of this.instance.materials) {
      this.opaqueModes.set(material, material.transparent);
    }

    // Weapon props live on the hand bone, so the skeleton carries them through
    // every clip for free — a socket parented to the root would need the grip
    // animating by hand, which is exactly the work this rewrite removed.
    const metalMat = new three.MeshStandardMaterial({
      color: BARE_METAL,
      roughness: 0.55,
      metalness: 0.7,
    });
    const trimMat = new three.MeshStandardMaterial({
      color: this.skinPalette.trimColor,
      roughness: 0.7,
      metalness: 0.3,
    });
    this.disposables.push(metalMat, trimMat);
    this.metalMat = metalMat;
    this.trimMat = trimMat;

    this.weaponSocket = new three.Group();
    const hand = this.bones.get(GRIP_BONE);
    this.rootGroup.updateMatrixWorld(true);
    const handWorldScale = hand ? hand.getWorldScale(new three.Vector3()).x : 1;
    const invHandScale = handWorldScale > 1e-5 ? 1 / handWorldScale : 1;

    this.weaponSocket.position.set(
      GRIP_CUBE_POSITION[0] * invHandScale,
      GRIP_CUBE_POSITION[1] * invHandScale,
      GRIP_CUBE_POSITION[2] * invHandScale,
    );
    this.weaponSocket.rotation.set(...GRIP_ROTATION);
    this.weaponSocket.scale.setScalar(GRIP_CUBE_SCALE * invHandScale);

    // Falling back to the root keeps a weapon visible rather than dropping it
    // into the world origin if the rig ever changes its hand bone's name.
    (hand ?? this.rootGroup).add(this.weaponSocket);

    const baseProps = buildWeaponProps(three, metalMat, trimMat, this.disposables);
    this.weaponProps = WIRE_WEAPON_IDS.map((_, slot) => {
      const baseIndex = WIRE_FALLBACK_BASE_SLOT[slot] ?? 2;
      const prop = slot < baseProps.length ? baseProps[slot] : baseProps[baseIndex].clone(true);
      prop.visible = false;
      this.weaponSocket.add(prop);
      return prop;
    });
    this.upgradeWeaponPropsToGlb(three);

    this.muzzleFlash = buildMuzzleFlash(three, this.disposables);
    this.weaponSocket.add(this.muzzleFlash);

    // Grounded contact shadow disc under the operator's feet: static map shadow maps
    // do not cast moving player shadows, so a soft radial disc anchors boots to the floor.
    const shadowGeo = new three.CircleGeometry(0.92, 18);
    const shadowTex = createContactShadowTexture(three);
    const shadowMat = new three.MeshBasicMaterial({
      color: 0x000000,
      ...(shadowTex ? { map: shadowTex } : {}),
      transparent: true,
      opacity: shadowTex ? 0.42 : 0.22,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    this.contactShadow = new three.Mesh(shadowGeo, shadowMat);
    this.contactShadow.rotation.x = -Math.PI / 2;
    this.contactShadow.position.y = 0.02;
    this.rootGroup.add(this.contactShadow);
    this.disposables.push(shadowGeo, shadowMat);
    if (shadowTex) this.disposables.push(shadowTex);

    const nameplateTex = createNameplateTexture(three, name, this.skinPalette.trimColor);
    const nameplateMat = new three.SpriteMaterial({ map: nameplateTex, transparent: true });
    this.nameplate = new three.Sprite(nameplateMat);
    this.nameplate.scale.set(4.5, 1.1, 1);
    this.nameplate.position.y = STANDING_HEIGHT + 0.65;
    this.rootGroup.add(this.nameplate);
    this.disposables.push(nameplateTex, nameplateMat);
  }

  /** Show the prop for a weapon slot, hiding the rest. */
  setWeapon(slot: number): void {
    const target = slot >= 0 && slot < this.weaponProps.length ? slot : visualSlot(slot);
    if (target === this.currentWeaponSlot) return;
    this.currentWeaponSlot = target;
    for (let i = 0; i < this.weaponProps.length; i += 1) {
      this.weaponProps[i].visible = i === target;
    }
  }

  /**
   * Paint the weapon in hand with a skin, or bare metal for `null`.
   *
   * The same arrangement the first-person view model uses (`paletteFor`), so a
   * gun reads as the same skin from both ends of it. Cheap to call every frame:
   * it does nothing unless the skin changed.
   */
  setWeaponSkin(skin: WeaponSkin | null): void {
    const key = skin
      ? `${skin.baseColor}|${skin.accentColor}|${skin.patternType}|${skin.floatValue}`
      : '';
    if (key === this.currentSkinKey) return;
    this.currentSkinKey = key;
    if (!skin) {
      this.metalMat.color.setHex(BARE_METAL);
      this.trimMat.color.setHex(this.skinPalette.trimColor);
      for (const entry of this.glbMaterials) {
        entry.mat.color.copy(entry.baseColor);
        entry.mat.emissive.copy(entry.baseColor).multiplyScalar(CHARACTER_FLOOR);
      }
      return;
    }
    const palette = paletteFor(skin);
    this.metalMat.color.setHex(palette.body);
    this.trimMat.color.setHex(palette.accent);
    for (const entry of this.glbMaterials) {
      entry.mat.color.copy(entry.baseColor).lerp(this.metalMat.color, 0.55);
      entry.mat.emissive.copy(entry.mat.color).multiplyScalar(CHARACTER_FLOOR);
    }
  }

  triggerMuzzleFlash(): void {
    const mat = this.muzzleFlash.material as THREE.MeshBasicMaterial;
    mat.opacity = 0.95;
  }

  decayMuzzleFlash(dt: number): void {
    const mat = this.muzzleFlash.material as THREE.MeshBasicMaterial;
    if (mat.opacity > 0) {
      mat.opacity = Math.max(0, mat.opacity - dt * 18);
    }
  }

  /**
   * Fade the whole operator, for a player whose updates have gone stale.
   *
   * Only touches this instance's own cloned materials. The previous
   * implementation walked the scene graph setting `opacity` on whatever
   * material it found, which with a shared GLB would have faded every player on
   * the field the moment one of them lagged.
   *
   * Restoring means going back to each material's *own* blend mode rather than
   * to opaque: the build classifies eyewear and shoes as genuinely translucent
   * and the body as an alpha mask, so a blanket `transparent = false` on
   * recovery would flatten tinted lenses and fill in the masked body.
   */
  setOpacity(opacity: number): void {
    if (opacity === this.currentOpacity) return;
    this.currentOpacity = opacity;
    const faded = opacity < 1;
    for (const material of this.instance.materials) {
      const original = this.opaqueModes.get(material) ?? false;
      material.opacity = opacity;
      material.transparent = faded || original;
      material.depthWrite = !faded;
    }
    for (const mat of [this.metalMat, this.trimMat]) {
      mat.opacity = opacity;
      mat.transparent = faded;
      mat.depthWrite = !faded;
    }
    for (const entry of this.glbMaterials) {
      entry.mat.opacity = opacity;
      entry.mat.transparent = faded || entry.transparent;
      entry.mat.depthWrite = !faded;
    }
    const plate = this.nameplate.material as THREE.SpriteMaterial;
    plate.opacity = opacity;
    const shadowMat = this.contactShadow.material as THREE.MeshBasicMaterial;
    shadowMat.opacity = (shadowMat.map ? 0.42 : 0.22) * opacity;
  }

  /**
   * Asynchronously replace procedural box props with the real 3D GLB weapons
   * (`WEAPON_MODEL_URLS`). Shipped GLBs point their barrel down `-Z`, while 3P
   * `RightHand` props point down `+Z`, so each clone is rotated 180° around Y
   * and centered onto its procedural slot's local bounds.
   */
  private upgradeWeaponPropsToGlb(three: typeof THREE): void {
    if (typeof document === 'undefined') return;
    WIRE_WEAPON_IDS.forEach((weaponId, slot) => {
      const slotGroup = this.weaponProps[slot];
      if (!slotGroup) return;
      void loadWeaponModel(weaponId)
        .then((loaded) => {
          if (!loaded || this.disposed) return;
          const targetBox = computeLocalBox(three, slotGroup);
          const clone = loaded.prototype.clone(true);
          clone.rotation.y = Math.PI;
          const holder = new three.Group();
          holder.add(clone);
          const modelBox = computeLocalBox(three, holder);
          if (!targetBox.isEmpty() && !modelBox.isEmpty()) {
            const targetCenter = targetBox.getCenter(new three.Vector3());
            const modelCenter = modelBox.getCenter(new three.Vector3());
            holder.position.copy(targetCenter.sub(modelCenter));
          }
          clone.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh) return;
            mesh.receiveShadow = true;
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            const clonedMats = mats.map((m) => {
              const copy = m.clone() as THREE.MeshStandardMaterial;
              this.disposables.push(copy);
              const baseColor = copy.color ? copy.color.clone() : new three.Color(0xffffff);
              if (copy.emissive) {
                copy.emissiveMap = copy.map ?? null;
                copy.emissive.copy(baseColor).multiplyScalar(CHARACTER_FLOOR);
              }
              if ('envMapIntensity' in copy) {
                copy.envMapIntensity = PROP_ENV_INTENSITY;
              }
              if (this.currentSkinKey) {
                copy.color.copy(baseColor).lerp(this.metalMat.color, 0.55);
                if (copy.emissive) {
                  copy.emissive.copy(copy.color).multiplyScalar(CHARACTER_FLOOR);
                }
              }
              if (this.currentOpacity < 1) {
                copy.opacity = this.currentOpacity;
                copy.transparent = true;
                copy.depthWrite = false;
              }
              this.glbMaterials.push({
                mat: copy,
                baseColor,
                transparent: Boolean(m.transparent),
              });
              return copy;
            });
            mesh.material = Array.isArray(mesh.material) ? clonedMats : clonedMats[0];
          });
          for (const boxChild of slotGroup.children) {
            boxChild.visible = false;
          }
          slotGroup.add(holder);
        })
        .catch(() => {
          // Procedural fallback boxes stay visible.
        });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.instance.dispose();
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // Dispose everything else regardless: one geometry that objects to being
        // freed twice must not strand the rest of the model's GPU resources.
      }
    }
    this.disposables = [];
  }
}

function createContactShadowTexture(three: typeof THREE): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0.48)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new three.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}
