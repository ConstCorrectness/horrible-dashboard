/**
 * Client netcode: prediction, reconciliation, and remote-player interpolation.
 *
 * The server is authoritative (`backend/modules/hassault/match.py`), but waiting
 * for it would put a full round trip between pressing W and moving. So the client
 * simulates its own player immediately and corrects afterwards:
 *
 * 1. Each frame produces a **command** with a sequence number, which is applied
 *    locally at once and kept in a pending list.
 * 2. Snapshots carry `ack` — the last command the server consumed from us. Every
 *    pending command at or below it is confirmed and dropped.
 * 3. The remaining commands are **replayed** on top of the authoritative state.
 *    If our prediction was right the replay lands exactly where we already are
 *    and nothing moves.
 *
 * Remote players get the opposite treatment: they are rendered ~100 ms in the
 * past, between two snapshots that have both already arrived, so ordinary jitter
 * never becomes visible motion.
 *
 * Kept free of three and of React so all of it is unit-testable headless.
 */
import {
  applyImpulse,
  KNIFE_SPEED_BOOST,
  step,
  type MoveInput,
  type PlayerState,
} from './player';
import type { World } from './world';

/**
 * The render clock: how far behind the server remote players are drawn, and how
 * that follows the network (`InterpClock`).
 *
 * Ported from the reference `InterpClock` in `scripts/gen_hassault_vectors.py`,
 * and pinned to it by `interp-vectors.json`; `interp.rs` is the other port. The
 * delay was a flat 45 ms: right for nobody, too much on a clean link and too
 * little on a jittery one.
 */
export const INTERP = {
  /** One server tick: the least a body can trail by and still be bracketed. */
  tickMs: 1000 / 60,
  minDelayMs: 25,
  maxDelayMs: 100,
  /** RFC 3550's interarrival-jitter gain, as `NetStats` uses. */
  jitterGain: 1 / 16,
  /** The clock offset is the smallest `local - t` over this window. */
  windowMs: 5000,
  /** ms of lag change per ms: the render clock runs at most 10% slow, 4% fast. */
  easeUp: 0.1,
  easeDown: 0.04,
  /** A change this big is a new clock, not drift, and is taken at once. */
  snapMs: 250,
  /**
   * After the first snapshot (or a snap) the lag follows its target uneased for
   * this long: a connection's first frames often queue, and easing down from
   * one of those would draw every body late for seconds.
   */
  warmupMs: 1000,
  /** Starved: carry on along the last velocity this long, horizontally only. */
  extrapolateMs: 50,
  /** Cubes per second. Faster than a body can move is a teleport: held. */
  extrapolateMaxSpeed: 40,
} as const;

/** Snapshot history kept. Enough to ride out a stall without unbounded growth. */
export const SNAPSHOT_BUFFER_MS = 2000;

/**
 * Position error beyond which the camera is snapped rather than eased.
 *
 * Small errors are smoothed because a constant micro-jitter reads as broken;
 * large ones are not, because easing across a wall shows the player somewhere
 * they are not, for as long as the ease lasts.
 */
export const SNAP_DISTANCE = 2.0;

/** Per-second decay of the visual error offset. 0.001 ≈ gone in ~150 ms. */
const CORRECTION_DECAY = 0.001;

/** A loadout by slot, as weapon indexes. `MatchPlayer.loadout`. */
export interface LoadoutSlots {
  primary: number;
  secondary: number;
  melee: number;
}

export interface Command {
  seq: number;
  forward: number;
  strafe: number;
  jump: boolean;
  crouch: boolean;
  /** Hold to walk: slower and silent. Omitted when false. */
  walk?: boolean;
  yaw: number;
  pitch: number;
  dt: number;
  fire?: boolean;
  altFire?: boolean;
  reload?: boolean;
  /** Slot to switch to, or `-1` for no change. */
  weapon?: number;
  /**
   * Server-clock ms this frame was *rendering* — `SnapshotBuffer.renderTime`.
   *
   * The server rewinds a shot to this instant, so it is what makes hitting a
   * moving target possible without leading them by a body width. It is clamped
   * server-side; see `backend/modules/hassault/weapons.py`.
   */
  viewT?: number;
  /**
   * Zoom step we were scoped to: 0 for none, 1-based into the weapon's
   * `zoomLevels`.
   *
   * Sent with the *shot* rather than as a state change of its own, because what
   * the server does with it is pick the cone for this trigger pull. It is
   * clamped against the weapon actually held — see `clamp_zoom` in
   * `backend/modules/hassault/weapons.py`.
   */
  scoped?: number;
  /**
   * Throw the grenade in `nade` on this frame.
   *
   * A flag on the movement command, exactly like `fire`, and for the same
   * reason: the throw has to carry the yaw, pitch and velocity of the frame it
   * left the hand on. A separate message would arrive with none of them and the
   * grenade would leave in a direction we were no longer looking.
   */
  throw?: boolean;
  /** Grenade slot to throw, or `-1`. */
  nade?: number;
  /** Underhand — a short throw, for putting a smoke at your own feet. */
  lob?: boolean;
  /** Throw power scaling: 1.0 full overhand, 0.72 medium lob, 0.42 underhand. */
  throwPower?: number;
  /** Atomic jump + throw fired from the dedicated Jump-Throw bind (`KeyJ`). */
  jumpThrow?: boolean;
  /** Authoritative noclip flight (honoured by server only in Practice rooms). */
  noclip?: boolean;
  /**
   * Tactical ping / callout.
   *
   * One frame when placed. Edge-triggered, validated and rate-limited server-side.
   */
  ping?: PingIntent;
  /**
   * The action key: plant, defuse, take a flag.
   *
   * **One flag, not three.** All of those are "hold the action key where I am
   * standing", and the server already knows what standing there means — three
   * separate flags would be three ways to claim it meant a different one.
   *
   * Sent raw, with no local guess about whether it means anything here. Only the
   * server knows whether we are the carrier, on a site, and in a live round, and
   * a client filtering on its own copy of that would stop sending the key at
   * exactly the moments its copy was a frame stale.
   */
  use?: boolean;
  /**
   * Buy the catalogue entry at this index.
   *
   * Omitted rather than sent as `-1` when there is nothing to buy: a purchase is
   * one frame in several hundred, and the server reads an absent field the same
   * way. Edge-triggered, unlike `use` — a key read as held would send sixty
   * buys a second, of which the server accepts one and refuses the rest as
   * "already owned", which looks exactly like a menu that does not work.
   */
  buy?: number;
  /**
   * Sell back the catalogue entry at this index, for its full price.
   *
   * Only ever an index the server listed in `ModeSelf.sellable` — see
   * `tradeFor` — and edge-triggered for `buy`'s reason.
   */
  sell?: number;
  /**
   * Drop the bomb if we carry it, and otherwise the gun in hand.
   *
   * Edge-triggered: a key read as held would drop the rifle, then the pistol
   * the server has just refused, sixty times a second.
   */
  drop?: boolean;
}

/** The combat half of a command, decided by `ShotController` rather than by keys. */
export interface ShotIntent {
  fire: boolean;
  altFire?: boolean;
  reload: boolean;
  weapon: number;
  viewT: number;
  /** Zoom step at the instant of the shot; 0 when not scoped. */
  scoped: number;
}

export interface PlayerRow {
  id: string;
  name: string;
  team: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  ground: boolean;
  stale: boolean;
  rtt: number;
  /** Public: a wounded enemy is what makes a firefight a decision. */
  hp: number;
  alive: boolean;
  weapon: number;
  kills: number;
  assists?: number;
  deaths: number;
  bot: boolean;
  /**
   * Crouch animation, 0 standing to 1 crouched.
   *
   * Public because it changes both what you see and what you can hit: the avatar
   * is drawn to this height and the server rewinds a shot against it. A crouching
   * enemy that still presents a standing hitbox is the kind of disagreement that
   * makes a game feel dishonest.
   */
  crouch: number;
}

/**
 * The movement state a client cannot derive from a snapshot on its own.
 *
 * Momentum made this necessary: with velocity in the simulation, rebasing on the
 * server's *position* alone and replaying leaves the replay running on the
 * client's own velocity, which is precisely the number that was wrong. So the
 * authoritative velocity rides in the private half of the envelope — it is
 * nobody else's business, and it would be sixteen extra numbers per packet in
 * the shared rows.
 *
 * `sinceLanded` is a **duration**, not a timestamp: the simulated clocks on the
 * two sides start whenever each side started and have no relation to each other,
 * so the only transferable form of "when did this body last land" is how long ago.
 */
export interface MoveState {
  /**
   * Our position at full precision. The shared row rounds to three decimals,
   * which can put a rebased body over a cell line from where the server has it —
   * and the replay then lifts it onto whatever column stands there. Absent from
   * a server older than the field, which then rebases on the row.
   */
  pos?: [number, number, number];
  /** The room's live knife boost (`gameplay.knife_speed_boost`). */
  knifeBoost?: number;
  vel: [number, number, number];
  /** Seconds airborne, which is what the gravity ramp reads. */
  air: number;
  crouch: number;
  crouchedInAir: boolean;
  /** Seconds since the last landing — the chain-boost window is measured from it. */
  sinceLanded: number;
  /** True while tactical freeze-time holds horizontal spawn movement. */
  frozen?: boolean;
}

/** One thing this player just heard. See `backend/modules/hassault/noise.py`. */
export interface NoiseEvent {
  /** `step`, `land`, `jump`, `shot`, `reload`, `hurt`, `die`. */
  kind: string;
  /** 0..1 after distance falloff and wall muffling. */
  volume: number;
  /** World bearing to the source, in radians. Deliberately **not** an offset:
   * a bearing and a loudness is what ears give you, and it is all the wire says. */
  bearing: number;
  /** -1 below, 0 level, 1 above. */
  up: number;
  /** Which weapon made it — shots only, absent on every other kind. Enough to
   * tell a sniper round from a shotgun blast two rooms away, which is a real
   * decision; not enough to locate either. */
  weapon?: string;
  occluded?: boolean;
  /** The source is on the other side. Absent for a teammate, and from a server
   * that predates the radar's sound pings. */
  foe?: boolean;
  /** How far away it *sounded*, in cubes, quantised server-side to 8. Muffled
   * through a wall reads farther: a distance band for the radar's blob, not a
   * coordinate (see `noise.estimate`). */
  est?: number;
}

/**
 * An unsuppressed shot somebody on our side heard. The **origin** of the shot,
 * frozen there, with its age — never the shooter's live position. Resolved per
 * side on the server (`MatchRoom.heard_by_side`), the gunfire half of the radar.
 */
export interface HeardRow {
  id: string;
  x: number;
  y: number;
  /** Seconds since the shot, on the server's clock. */
  age: number;
}

/** The half of our own state nobody else is sent. */
export interface SelfState {
  hp: number;
  alive: boolean;
  weapon: number;
  ammo: number;
  /** `-1` is unlimited. */
  reserve: number;
  reloading: boolean;
  reloadingEmpty?: boolean;
  /**
   * How far into the spray pattern the **server** thinks we are.
   *
   * Adopted rather than counted locally, exactly as `ammo` is: predicted on the
   * frame we fire, corrected on the next snapshot. Without it a shot the server
   * refused — rate limit, empty magazine, dead — would kick our camera for a
   * bullet that never left, and leave us one step out of phase with the pattern
   * for the rest of the magazine.
   *
   * Optional, because a peer on the fabric may be running an older backend.
   */
  sprayIndex?: number;
  /** Weapon indexes in hand, by the mode's rule. Absent from an older server,
   * which means everything is held. */
  held?: number[];
  /** The loadout by slot: what keys 1, 2 and 3 select. */
  slots?: LoadoutSlots;
  reloadIn: number;
  respawnIn: number;
  protected: boolean;
  kills: number;
  deaths: number;
  /**
   * Bombs planted or defused, flags captured.
   *
   * Beside `kills` rather than inside `mode`, because it is a player counter and
   * not a mode's own state — every mode replaces the mode blob wholesale, so one
   * of them would eventually forget to pass it on. Optional so an older server
   * that never sends it reads as zero rather than `NaN`.
   */
  objectives?: number;
  /**
   * Present only once the server's AFK timer has warned us: seconds until it
   * removes us from the match. Absent is "you are fine" — see
   * `backend/modules/hassault/afk.py`. Optional because older servers have none.
   */
  afk?: { kickIn: number };
  mag: number;
  /** Hitmarkers since the last snapshot. Drained server-side, so each is sent once. */
  hits: {
    victim: string;
    damage: number;
    head: boolean;
    killed: boolean;
    armour?: boolean;
    wallbang?: boolean;
    dink?: boolean;
  }[];
  /**
   * Damage taken since the last snapshot, as bearings to whoever dealt it.
   * Drained server-side like `hits`, so each arrives once. Drawn as the arrows
   * around the crosshair (`damage-arrows.ts`). Optional: older servers send none.
   */
  hurt?: { bearing: number; amount: number }[];
  /** Unarmored aim-punch flinch in radians, drained server-side per tick. */
  aimPunch?: number;
  /** Per-life combat damage breakdown, surfaced ONLY while dead. */
  combat?: {
    given: { name: string; damage: number; hits: number; head: number }[];
    taken: { name: string; damage: number; hits: number; head: number }[];
  };
  /** True while freeze-time holds spawn movement (Defuse `FREEZE`). */
  frozen?: boolean;
  /** What prediction rebases on. Absent only from a server older than momentum. */
  move?: MoveState;
  /** Audible noises since the last snapshot, drained server-side. */
  noise?: NoiseEvent[];
  /** Health lost to the last landing, so the HUD can say why. */
  fell?: number;
  /** What we are carrying, keyed by grenade id. Private, like `ammo`. */
  nades?: Record<string, number>;
  /**
   * Armour left, which absorbs part of every hit until it is spent.
   *
   * Private, unlike `hp` in the shared rows: how much protection somebody is
   * carrying is exactly what you would like to know before starting a fight.
   */
  armour?: number;
  /** Whether head armour (helmet) is equipped alongside the vest. */
  helmet?: boolean;
  /**
   * Items picked up since the last snapshot, drained server-side like `hits`.
   *
   * Carries the amounts that *actually applied* — a health pack taken at 90 gave
   * ten — so the HUD never prints a number the health bar disagrees with.
   */
  picked?: PickedItem[];
  /**
   * How white a flashbang has left *our* screen, 0..1, as of this snapshot.
   *
   * Resolved per player on the server, because it depends on where we were
   * looking and whether a wall or a smoke was in the way — see
   * `grenades.flash_effect`. A client that computed its own would make not being
   * blinded a setting.
   */
  flash?: number;
  /**
   * The flash we are under, as the server's `flash_alpha` inputs: its peak and
   * the **seconds left** of its hold and fade. `flashbang.ts` runs the curve
   * from these at frame rate, so the fade is smooth at a 20 Hz tick.
   */
  flashPeak?: number;
  flashHold?: number;
  flashFade?: number;
  flashFadeTotal?: number;
  /** Flashes that landed on us since the last snapshot, drained server-side.
   * The one trigger for the afterimage and the ringing. */
  flashed?: { peak: number; hold: number; fade: number }[];
  /** What our own flashes did: counts and the longest blind, never who. */
  flashAssists?: { enemies: number; allies: number; longest: number }[];
  /**
   * Enemy ids our team can currently see, for the radar.
   *
   * Teammates are deliberately *not* in this list: they are always shown, so
   * saying so every tick would be a per-player id list that never changes.
   */
  spotted?: string[];
  /** Gunfire our side heard — see `HeardRow`. Absent from an older server. */
  heard?: HeardRow[];
  /**
   * Tactical pings / callouts visible to our team.
   *
   * Private: enemies never receive our team's tactical coordinates or callouts.
   */
  pings?: PingRow[];
  /** The mode's answer for us. Absent when the server has no mode. */
  mode?: ModeSelf;
}

export type PingKind = 'spotted' | 'watch' | 'utility' | 'danger';

export interface PingIntent {
  kind: PingKind;
  x: number;
  y: number;
  z: number;
}

export interface PingRow {
  id: string;
  owner: string;
  ownerName: string;
  kind: PingKind;
  x: number;
  y: number;
  z: number;
  created: number;
  ttl: number;
}

/** One item lying on the map. Sent once, with the welcome: placements never move. */
export interface ItemRow {
  id: number;
  /** `clips` | `ammo` | `grenade` | `health` | `helmet` | `armour`. */
  kind: string;
  x: number;
  y: number;
  z: number;
}

/** What one pickup gave us. Only the fields that applied are present. */
export interface PickedItem {
  item: number;
  kind: string;
  health?: number;
  armour?: number;
  /** Whether head armour (helmet) is equipped alongside the vest. */
  helmet?: boolean;
  rounds?: number;
  nade?: string;
}

/** A grenade in the air. Public — it is a thing on everybody's screen. */
export interface NadeRow {
  id: string;
  /** `he` | `flash` | `smoke` | `fire`. */
  kind: string;
  owner: string;
  team: number;
  x: number;
  y: number;
  z: number;
  /** Seconds of fuse left, for the tick that gets louder as it runs out. */
  fuse: number;
}

/** A smoke cloud or a patch of fire: an effect that persists in a place. */
export interface ZoneRow {
  id: string;
  /** `smoke` | `fire`. */
  kind: string;
  x: number;
  y: number;
  z: number;
  r: number;
  /** Seconds left, so a cloud can thin as it dies rather than vanishing. */
  left: number;
  duration: number;
  /**
   * Seconds left of an HE blast's clearing, when one is open. A duration, never
   * a moment: the server's clock is `time.monotonic()`, which this side cannot
   * read, and comparing it with `Date.now()` left cleared smokes opaque.
   */
  clearedFor?: number;
  /** Bullet channels carved through smoke: [x, y, z, remainingSec, radius]. */
  channels?: [number, number, number, number, number?][];
  /** The cloud's lobes, in cube coordinates. Part of the shape that blocks
   * sight (`Zone.spheres`), so they are drawn too. */
  nodes?: { x: number; y: number; z: number; r: number }[];
}

/** A shot somebody took, batched into the snapshot rather than sent as it happened. */
export interface ShotFx {
  kind: 'shot';
  id: string;
  weapon: number;
  origin: [number, number, number];
  /** One endpoint per pellet — a wall, a body, or the end of its range. */
  ends: [number, number, number][];
  /**
   * Which surface each pellet stopped against, parallel to `ends`.
   *
   * An index into `FACE_NORMALS`, or `FACE_NONE` (`-1`) for a pellet that hit a
   * body or simply ran out of range. Taken from the server rather than derived
   * here because the server already knows it at the moment its ray returns, and
   * a client working it out again would be a copy whose only job is to agree
   * about the exact point the server chose — a half-cube disagreement puts a
   * bullet mark inside a wall, invisible and silent.
   *
   * **Optional**, because a peer on the fabric may be running a backend older
   * than this field. An absent list means "no marks", never "mark everything".
   */
  faces?: number[];
  /**
   * Whether *any* pellet reached a body.
   *
   * Superseded by the per-pellet `faces` for anything to do with debris: a
   * shotgun that lands one pellet in a body and seven in a wall is `hit: true`,
   * and gating wall dust on this used to lose all seven.
   */
  hit: boolean;
  /** Whether alt fire was active (e.g. knife heavy stab). */
  alt?: boolean;
  /** True when fired through an integral or attached suppressor. */
  suppressed?: boolean;
  /** Exit coordinates where penetrating rounds punched out the back of thin cover. */
  exits?: [number, number, number][];
  /** Outward face indices parallel to `exits`. */
  exitFaces?: number[];
}

export interface KillFx {
  kind: 'kill';
  victim: string;
  victimName: string;
  killer: string;
  killerName: string;
  weapon: string;
  head: boolean;
  nutshot?: boolean;
  smoke?: boolean;
  airborne?: boolean;
  wallbang?: boolean;
  noscope?: boolean;
  blind?: boolean;
  backstab?: boolean;
  killerTeam?: number;
  victimTeam?: number;
  assister?: string;
  assisterName?: string;
  assisterTeam?: number;
}

export interface SpawnFx {
  kind: 'spawn';
  id: string;
}

/** A grenade going off. The client turns this into light, sound and debris. */
export interface DetonateFx {
  kind: 'detonate';
  /** `he` | `flash` | `smoke` | `fire`. */
  nade: string;
  id: string;
  at: [number, number, number];
  radius: number;
}

/**
 * An item leaving the map.
 *
 * Public, unlike what it gave: the item visibly disappears from a floor
 * everybody can see, so withholding it would only mean drawing something that is
 * not there. Who took it is deliberately absent — the sound and the hole are the
 * information, and a name would make an item a tracker.
 */
export interface PickupFx {
  kind: 'pickup';
  item: number;
  /** The item kind, so the effect can be coloured without a lookup. */
  what: string;
}

/**
 * Something happened to the objective.
 *
 * One shape for the whole family rather than a variant each, because what a
 * client does with all of them is the same: say what happened, briefly, in one
 * place. `team` is whose it is about and `by` is who did it — both optional,
 * since "the flag returned itself" has neither.
 */
export interface ObjectiveFx {
  kind:
    | 'flag_take'
    | 'flag_drop'
    | 'flag_return'
    | 'capture'
    | 'bomb_planted'
    | 'bomb_defused'
    | 'bomb_exploded'
    | 'kit_drop'
    | 'kit_pickup'
    | 'bomb_drop'
    | 'bomb_pickup'
    | 'round_start'
    | 'round_live'
    | 'round_end'
    | 'eliminated'
    | 'time_out'
    | 'half'
    | 'match_over';
  team?: number;
  by?: string;
  byName?: string;
  /** A site id for a plant, a round number for a round start. */
  detail?: string;
  ninja?: boolean;
  clutch?: boolean;
  clutchTime?: number;
  hasKit?: boolean;
}

export interface NadeThrowFx {
  kind: 'nade_throw';
  id: string;
  owner: string;
  nadeKind: string;
  origin: [number, number, number];
  land: [number, number, number];
  bounces: Array<{ x: number; y: number; z: number; kind?: string }>;
}

export type Fx = ShotFx | KillFx | SpawnFx | DetonateFx | PickupFx | ObjectiveFx | NadeThrowFx;

/**
 * One thing the buy menu can sell.
 *
 * **The index into `ModeInfo.catalog` is `Command.buy`**, so no client invents
 * an id or a price. A second copy of a price is a menu that offers a purchase
 * the server then refuses, with the money still there and nothing saying why.
 */
export interface BuyItem {
  id: string;
  name: string;
  /** `weapon` | `armour` | `nade` | `kit`. */
  kind: string;
  slot: number;
  price: number;
  /** `any`, `t` or `ct`: who may buy it. Absent from an older server (`any`). */
  side?: string;
  /** Its menu group (`buy-menu.ts`): `secondary`, `primary`, `gear`, `grenade`. */
  category?: string;
}

/** A bomb site or a flag stand, already resolved onto the floor server-side. */
export interface ModeSite {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
}

export interface ModeFlag {
  team: number;
  /** `home` | `carried` | `dropped`. */
  state?: string;
  x: number;
  y: number;
  z: number;
  /** Player id of the carrier, while carried. */
  by?: string;
  /** Seconds until a dropped flag takes itself home. */
  returnIn?: number;
}

/**
 * A mode's static configuration, from the welcome.
 *
 * Every number here is one the server decided and no client may re-derive — a
 * plant time, a fuse, a site's position. The `planeOrder` precedent: a second
 * copy of a served number is a HUD that disagrees with the simulation about
 * what is happening.
 */
export interface ModeInfo {
  id: string;
  name: string;
  /**
   * What the number in `scores` counts. Rendered verbatim, so a mode that
   * counts something new needs no change in any client.
   */
  scoreLabel: string;
  /**
   * The mode wire version. Compared against `SUPPORTED_MODE_V` once, because
   * nothing else would report a mismatch: an unknown key inside this blob is
   * simply absent on an older client, and the symptom is a pane that renders
   * none of the mode and says nothing about why.
   */
  v?: number;
  teams?: boolean;
  config?: {
    roundsToWin?: number;
    capturesToWin?: number;
    halfAt?: number;
    plantTime?: number;
    defuseTime?: number;
    defuseTimeStandard?: number;
    defuseTimeKit?: number;
    fuseTime?: number;
    startMoney?: number;
    lossReward?: number;
    lossStreakBonus?: number;
    helmetUpgradePrice?: number;
  };
  /**
   * What can be bought, in the order a menu lists it. Absent for a mode with no
   * economy, which is how every mode but defuse arrives.
   */
  catalog?: BuyItem[];
  sites?: ModeSite[];
  stands?: ModeFlag[];
}

export interface ModeBomb {
  /**
   * `carried` | `dropped` | `planted` | `defused`. Absent when the mode has no
   * bomb. `x`/`y`/`z` are set while `dropped`, `planted` or `defused`.
   */
  state?: string;
  carrier?: string;
  site?: string;
  x?: number;
  y?: number;
  z?: number;
  fuseIn?: number;
  ninja?: boolean;
  clutch?: boolean;
  clutchTime?: number;
  by?: string;
  byName?: string;
  hasKit?: boolean;
}

export interface ModeKit {
  id: string;
  x: number;
  y: number;
  z: number;
}

/**
 * A gun somebody dropped. No ammunition: how full it is belongs to whoever picks
 * it up, and arrives in their own envelope.
 */
export interface ModeDrop {
  id: string;
  /** Index into the served weapon table. */
  slot: number;
  x: number;
  y: number;
  z: number;
}

/** The mode's public state, every tick. */
export interface ModeShared {
  /**
   * `warmup` | `freeze` | `live` | `post` | `over`, or absent for a mode with
   * no phases at all — which is how deathmatch and capture the flag arrive.
   * Absent rather than a phase called `none`, so there is nothing to draw and
   * no branch to forget.
   */
  phase?: string;
  phaseIn?: number;
  round?: number;
  attackers?: number;
  swapped?: boolean;
  bomb?: ModeBomb;
  kits?: ModeKit[];
  drops?: ModeDrop[];
  flags?: ModeFlag[];
  over?: boolean;
  lossStreak?: [number, number];
  lastWinner?: number;
  remain?: number;
  bombPlanted?: boolean;
  site?: number;
}

/**
 * The mode's answer for *us*, inside `you`.
 *
 * Everything here is per recipient by construction: a progress bar is about one
 * player's own hands. Anything in this interface that arrived in `ModeShared`
 * instead would be world-readable, and nothing on either side would say so.
 */
export interface ModeSelf {
  attacking?: boolean;
  carrying?: boolean;
  /** 0..1 through a held action, and which one. */
  progress?: number;
  progressKind?: string;
  captures?: number;
  hasKit?: boolean;
  defuseTime?: number;
  /**
   * What we have to spend.
   *
   * Per recipient by construction, and the field that makes that matter: in the
   * shared blob it would be every player's purse, world-readable, with nothing
   * on either side raising a word about it.
   */
  money?: number;
  /** Whether a buy now would land — the server's answer, not a phase check. */
  canBuy?: boolean;
  /** Seconds the buy stays open: the freeze, then the buy time of the round. */
  buyIn?: number;
  /** Whether we stand in one of our team's buy zones. */
  inBuyZone?: boolean;
  /** Catalogue indices already owned, so a menu can grey them out. */
  bought?: number[];
  /**
   * Catalogue indices pressing the row would sell back. Not derivable from
   * `bought`: a gun picked up off a teammate is owned and was never paid for.
   * Empty outside the freeze.
   */
  sellable?: number[];
  /** True when full Kevlar is worn without a helmet, enabling the $350 upgrade. */
  helmetUpgrade?: boolean;
  helmetUpgradePrice?: number;
  /** Teammate-only economy & gear visibility (never includes opponents). */
  teammates?: Record<
    string,
    {
      money: number;
      hasKit: boolean;
      helmet: boolean;
      armour: number;
    }
  >;
}

/**
 * The mode wire version this build understands.
 *
 * Kept beside the types it describes rather than in the pane, because it is a
 * property of what this file can parse.
 */
export const SUPPORTED_MODE_V = 1;

/**
 * Wire capabilities this client declares in `join.caps`. The server sends an
 * older client, which declares none, the shape it always did.
 *
 * `roster`: rows without their `RosterEntry` fields, which come in `roster`
 * when they change (`RosterCache`).
 */
export const WIRE_CAPS: readonly string[] = ['roster'];

/** The row fields that change only on a join, a team switch, a kill or a death. */
export type RosterEntry = Pick<
  PlayerRow,
  'id' | 'name' | 'team' | 'kills' | 'assists' | 'deaths' | 'bot'
>;

/**
 * Puts the roster fields back into a slim snapshot's rows.
 *
 * Merged in place as the snapshot arrives, so everything downstream (the
 * interpolation buffer, the scoreboard, the demo recorder) sees the same full
 * rows an older server sends.
 */
export class RosterCache {
  private byId = new Map<string, RosterEntry>();

  merge(snapshot: Snapshot): void {
    if (Array.isArray(snapshot.roster)) {
      this.byId = new Map(snapshot.roster.map((r) => [r.id, r]));
    }
    // No `rv`: a server (or a room) sending full rows, with nothing to fill.
    if (snapshot.rv === undefined) return;
    for (const row of snapshot.players) {
      const r = this.byId.get(row.id);
      if (!r) continue;
      row.name = r.name;
      row.team = r.team;
      row.kills = r.kills;
      if (r.assists !== undefined) row.assists = r.assists;
      row.deaths = r.deaths;
      row.bot = r.bot;
    }
  }

  /** A new room: last room's names must not fill this one's rows. */
  reset(): void {
    this.byId.clear();
  }
}

export interface Snapshot {
  room: string;
  tick: number;
  /** Server clock in ms. */
  t: number;
  ack: number;
  players: PlayerRow[];
  /** Roster version, present when the rows are slim (`RosterCache`). */
  rv?: number;
  /** The roster, on the ticks it changed or that this client lacks it. */
  roster?: RosterEntry[];
  you?: SelfState;
  scores?: number[];
  fx?: Fx[];
  /** Grenades in the air. Public, unlike the noise envelope. */
  nades?: NadeRow[];
  /** Smoke and fire currently standing in the world. */
  zones?: ZoneRow[];
  /**
   * Ids of items currently taken.
   *
   * The complement of the usual state on purpose: a map with sixty items
   * normally has a handful missing, so this is a few numbers per tick rather
   * than sixty. An absent field means "this server does not do items", which is
   * not the same as "every item is here" — hence optional rather than defaulted.
   */
  itemsOut?: number[];
  /**
   * The mode's public state.
   *
   * Optional for the same reason `itemsOut` is, and with the same trap: absent
   * means "this server has no mode to describe", which is not the same as "an
   * empty one". Defaulted, a deathmatch tick would blank a round clock a mode
   * server had just set.
   */
  mode?: ModeShared;
}

/** A three-component offset, in cube units. */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/**
 * Interpolate an angle the short way round.
 *
 * A player turning past π would otherwise spin most of a full circle the wrong
 * way between two snapshots — the one interpolation bug everybody writes once.
 */
export function lerpAngle(a: number, b: number, t: number): number {
  let diff = (b - a) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

/**
 * Local prediction and its correction against the server.
 *
 * Owns the pending-command list and the sequence counter; the caller owns the
 * `PlayerState` so the render loop can keep using it directly.
 */
export class Predictor {
  private seq = 0;
  private pending: Command[] = [];
  /**
   * Weapon kickback by command sequence.
   *
   * Kept beside the pending list rather than on the `Command` because it must
   * **not** go on the wire: the server derives the shooter's push from its own
   * weapon table, and a client-supplied impulse would be a client-supplied
   * velocity. A replay still has to apply it, though — it is part of what moved
   * us — so it is remembered here and dropped on the same ack.
   */
  private kicks = new Map<number, Vec3>();
  /**
   * The weapon the server will be holding when it steps our *next* command:
   * its row's `weapon` as of the last ack, advanced by every switch we have sent
   * since. `-1` until the first snapshot says.
   *
   * The server's knife boost is `player.weapon == 0` read *before* the
   * command's own switch (`simulate` steps, then `_handle_combat` switches), so
   * this is the only number that predicts it. The HUD's weapon — or a guess off
   * the switch key — is one command early, and rubber-bands every draw.
   */
  private weapon = -1;
  /** The room's tuned boost, from `you.move.knifeBoost`. */
  private knifeBoost = KNIFE_SPEED_BOOST;
  /** True while the server holds spawn translation during freeze time. */
  private frozen = false;
  /** Visual-only offset, decayed to zero, so corrections do not jolt the camera. */
  correction: Vec3 = { x: 0, y: 0, z: 0 };
  /** Last correction magnitude, for the HUD. */
  lastError = 0;

  /**
   * Predict `input` locally and record it for replay. Returns the command so the
   * caller can queue it for the next send.
   *
   * `kick` is the recoil push a shot on this frame produces, applied *after* the
   * step — which is exactly where the server applies it (`simulate` steps, then
   * `_handle_combat` fires). Getting that order wrong mispredicts every shot.
   */
  record(
    world: World,
    player: PlayerState,
    input: MoveInput,
    dt: number,
    shot?: ShotIntent,
    kick?: Vec3,
    thrown?: { throw: boolean; nade: number; lob: boolean; power?: number; jumpThrow?: boolean },
    use?: boolean,
    buy?: number,
    ping?: PingIntent,
    sell?: number,
    drop?: boolean,
  ): Command {
    this.seq += 1;
    // The server clamps dt the same way; recording the unclamped value would
    // make the client replay a step the server never simulated.
    const clamped = Math.min(Math.max(dt, 0), 0.1);
    const command: Command = {
      seq: this.seq,
      forward: input.forward,
      strafe: input.strafe,
      jump: input.jump,
      crouch: input.crouch,
      yaw: player.yaw,
      pitch: player.pitch,
      dt: clamped,
    };
    if (input.walk) command.walk = true;
    if (input.noclip) command.noclip = true;
    // Only when there is something to say. Combat fields ride on movement
    // commands so a shot carries the exact angles of the frame it happened on,
    // but most frames are not shots and an empty field is bytes on the wire
    // sixty times a second.
    if (shot && (shot.fire || shot.reload || shot.weapon >= 0)) {
      if (shot.fire) {
        command.fire = true;
        if (shot.altFire) command.altFire = true;
        command.viewT = shot.viewT;
        // Only on a shot, and only when actually scoped: it decides this pull's
        // cone and nothing else, so on every other frame it would be a number
        // the server reads and discards sixty times a second.
        if (shot.scoped > 0) command.scoped = shot.scoped;
      }
      if (shot.reload) command.reload = true;
      if (shot.weapon >= 0) command.weapon = shot.weapon;
    }
    // Same rule as the combat fields: only on the frame it happened. A throw is
    // an edge, so this is set on exactly one command however long the key is
    // held — see `GrenadeController` in `utility.ts`.
    if (thrown?.throw && thrown.nade >= 0) {
      command.throw = true;
      command.nade = thrown.nade;
      if (thrown.lob) command.lob = true;
      if (thrown.power !== undefined) command.throwPower = thrown.power;
      if (thrown.jumpThrow) {
        command.jumpThrow = true;
        command.jump = true;
      }
    }
    // **Held, not edge-triggered** — the opposite of `throw` directly above,
    // and for the opposite reason. A throw is instantaneous, so a key read as
    // held would send sixty of them a second and the server's cooldown would
    // discard fifty-nine. An action takes *seconds* of continuous input: the
    // server accrues it from each command's own `dt` and resets the moment a
    // command arrives without it, so an edge would send one frame of the several
    // hundred the action needs.
    if (use) command.use = true;
    // Only on the frame it happened, the `throw` rule rather than the `use` one:
    // a purchase is a single decision, and repeating it every frame the key is
    // down would be sixty buys a second.
    if (buy !== undefined && buy >= 0) command.buy = buy;
    // Tactical ping: instantaneous edge trigger on this command
    if (ping) command.ping = ping;
    // Both edges, the `buy` rule: one decision, one frame.
    if (sell !== undefined && sell >= 0) command.sell = sell;
    if (drop) command.drop = true;
    this.pending.push(command);
    if (this.frozen) {
      player.velX = 0;
      player.velY = 0;
    }
    const stepJump = input.jump || Boolean(command.jumpThrow);
    step(
      world,
      player,
      this.withKnife(
        this.frozen ? { ...input, forward: 0, strafe: 0, jump: false } : { ...input, jump: stepJump },
      ),
      clamped,
    );
    if (command.weapon !== undefined && command.weapon >= 0) this.weapon = command.weapon;
    if (kick && (kick.x !== 0 || kick.y !== 0 || kick.z !== 0)) {
      this.kicks.set(command.seq, { ...kick });
      applyImpulse(player, kick.x, kick.y, kick.z);
    }
    return command;
  }

  /**
   * Rebase the local player on an authoritative state and replay what the server
   * has not seen yet.
   *
   * `authoritative` is where the server had us as of `ack`; the commands after it
   * are ours alone and still stand.
   */
  reconcile(
    world: World,
    player: PlayerState,
    authoritative: PlayerRow,
    move: MoveState | null,
    ack: number,
  ): void {
    this.pending = this.pending.filter((c) => c.seq > ack);
    for (const seq of [...this.kicks.keys()]) if (seq <= ack) this.kicks.delete(seq);

    const predictedX = player.x;
    const predictedY = player.y;
    const predictedZ = player.z;

    // The private, unrounded position when the server sends one: the row's is
    // rounded for the wire, and three decimals is enough to cross a cell line.
    const pos = move?.pos;
    player.x = pos ? pos[0] : authoritative.x;
    player.y = pos ? pos[1] : authoritative.y;
    player.z = pos ? pos[2] : authoritative.z;
    player.onGround = authoritative.ground;
    if (move?.knifeBoost !== undefined) this.knifeBoost = move.knifeBoost;
    // Re-anchored on the server's word, so a switch it refused (or a death, or
    // a pickup) does not leave the knife prediction wrong for the rest of the
    // life. The replay below advances it again through our own switches.
    if (typeof authoritative.weapon === 'number') this.weapon = authoritative.weapon;
    // Momentum has to be rebased too. Replaying on top of the client's own
    // velocity would run the replay on the very number the correction exists to
    // fix, and the error would then compound rather than settle. A server too old
    // to send it leaves the predicted velocity alone, which is the best available
    // guess rather than a lie.
    if (move) {
      player.velX = move.vel[0];
      player.velY = move.vel[1];
      player.velZ = move.vel[2];
      player.timeInAir = move.air;
      player.crouch = move.crouch;
      player.crouchedInAir = move.crouchedInAir;
      // A duration, converted against *our* simulated clock — the two clocks are
      // unrelated, so the timestamp itself would be meaningless here.
      player.landedAt = player.t - move.sinceLanded;
      this.frozen = move.frozen === true;
    }
    for (const command of this.pending) {
      // Replay uses each command's *recorded* view angles rather than the
      // player's current ones, or turning mid-correction bends the whole
      // replayed path.
      player.yaw = command.yaw;
      player.pitch = command.pitch;
      if (this.frozen) {
        player.velX = 0;
        player.velY = 0;
      }
      step(
        world,
        player,
        this.withKnife({
          forward: this.frozen ? 0 : command.forward,
          strafe: this.frozen ? 0 : command.strafe,
          jump: this.frozen ? false : (command.jump || Boolean(command.jumpThrow)),
          crouch: command.crouch,
          walk: command.walk ?? false,
          noclip: command.noclip ?? false,
        }),
        command.dt,
      );
      if (command.weapon !== undefined && command.weapon >= 0) this.weapon = command.weapon;
      // Recoil is part of what moved us, so a replay that skips it lands short
      // of where we already drew ourselves.
      const kick = this.kicks.get(command.seq);
      if (kick) applyImpulse(player, kick.x, kick.y, kick.z);
    }
    // Historical landing events replayed during reconciliation already fired when
    // originally predicted; clear fallSpeed so the current frame only hears its own step.
    player.fallSpeed = 0;
    // Restore the live view angles: the camera must follow the mouse, not the
    // last command the server happens to have acknowledged.
    const last = this.pending[this.pending.length - 1];
    if (last) {
      player.yaw = last.yaw;
      player.pitch = last.pitch;
    }

    const dx = predictedX - player.x;
    const dy = predictedY - player.y;
    const dz = predictedZ - player.z;
    const error = Math.hypot(dx, dy, dz);
    this.lastError = error;
    if (error > SNAP_DISTANCE) {
      // Too far to hide. Show the truth immediately.
      this.correction = { x: 0, y: 0, z: 0 };
    } else {
      // Keep drawing where we were, and walk that offset to zero.
      this.correction = { x: dx, y: dy, z: dz };
    }
  }

  /** `input` with the knife flag the server will apply to it. See `weapon`. */
  private withKnife(input: MoveInput): MoveInput {
    return { ...input, knife: this.weapon === 0, knifeBoost: this.knifeBoost };
  }

  /** Decay the visual correction. Call once per rendered frame. */
  decay(dt: number): void {
    const k = Math.pow(CORRECTION_DECAY, dt);
    this.correction.x *= k;
    this.correction.y *= k;
    this.correction.z *= k;
  }

  /** Commands the server has not acknowledged, oldest first. */
  unacked(): Command[] {
    return this.pending;
  }

  reset(): void {
    this.pending = [];
    this.kicks.clear();
    this.weapon = -1;
    this.frozen = false;
    this.correction = { x: 0, y: 0, z: 0 };
    this.lastError = 0;
  }
}

/**
 * The render clock: which server instant remote bodies are drawn at.
 *
 * Server and client clocks are unrelated, so this does not synchronise them. It
 * keeps the smallest `localArrival - serverTimestamp` seen in the last
 * `INTERP.windowMs`: the sample that queued least, which is the best offset
 * estimate available without a clock-sync protocol. Windowed rather than
 * all-time, because a local clock running even slightly fast makes the true
 * offset grow, and an all-time minimum would leave the render clock creeping
 * ahead of the data for the rest of the match.
 *
 * On top of the offset sits the delay: one tick plus twice the interarrival
 * jitter, clamped to `[minDelayMs, maxDelayMs]`. A clean link draws 25 ms
 * behind; a jittery one backs off until the snapshot either side of the drawn
 * instant has usually arrived.
 *
 * Neither is applied at once. The drawn lag moves toward its target at most
 * `easeUp`/`easeDown` ms per ms, so a body never visibly speeds up or slows
 * down when the estimate moves. Only a jump bigger than `snapMs` is taken at
 * once (that is a new clock, not drift), and anything in the first
 * `warmupMs` (a connection's first frames are the ones that queue).
 */
export class InterpClock {
  /** `[localArrival, local - t]`, samples increasing: the head is the minimum. */
  private window: Array<[number, number]> = [];
  private jitter = 0;
  private last: [number, number] | null = null;
  private lag: number | null = null;
  private anchor = 0;
  private target = 0;
  private since = 0;

  push(t: number, local: number): void {
    const sample = local - t;
    while (this.window.length > 0 && this.window[this.window.length - 1][1] >= sample) {
      this.window.pop();
    }
    this.window.push([local, sample]);
    const cutoff = local - INTERP.windowMs;
    while (this.window[0][0] < cutoff) this.window.shift();
    if (this.last) {
      const d = Math.abs(local - this.last[0] - (t - this.last[1]));
      this.jitter += (d - this.jitter) * INTERP.jitterGain;
    }
    this.last = [local, t];
    const delay = Math.min(
      Math.max(INTERP.tickMs + 2 * this.jitter, INTERP.minDelayMs),
      INTERP.maxDelayMs,
    );
    let target = this.window[0][1] + delay;
    const current = this.lagAt(local);
    if (current === null) {
      this.lag = target;
      this.since = local;
    } else if (Math.abs(target - current) > INTERP.snapMs) {
      // A new clock, not a late packet: the step it put into the jitter estimate
      // is not jitter, and keeping it would pin the delay at its ceiling.
      this.jitter = 0;
      target = this.window[0][1] + Math.max(INTERP.tickMs, INTERP.minDelayMs);
      this.lag = target;
      this.since = local;
    } else if (local - this.since < INTERP.warmupMs) {
      this.lag = target;
    } else {
      this.lag = current;
    }
    this.anchor = local;
    this.target = target;
  }

  /** Server-clock instant to draw at `local`, or `null` before any snapshot. */
  renderTime(local: number): number | null {
    const lag = this.lagAt(local);
    return lag === null ? null : local - lag;
  }

  /** How far behind the newest data bodies are drawn, ms. For the net graph. */
  delay(local: number): number | null {
    const lag = this.lagAt(local);
    return lag === null ? null : lag - this.window[0][1];
  }

  reset(): void {
    this.window = [];
    this.jitter = 0;
    this.last = null;
    this.lag = null;
    this.anchor = 0;
    this.target = 0;
    this.since = 0;
  }

  /** The lag at `local`, eased from where the last push left it. Pure. */
  private lagAt(local: number): number | null {
    if (this.lag === null) return null;
    const dt = Math.max(0, local - this.anchor);
    const diff = this.target - this.lag;
    if (diff > 0) return this.lag + Math.min(diff, INTERP.easeUp * dt);
    return this.lag + Math.max(diff, -INTERP.easeDown * dt);
  }
}

/**
 * Snapshot history for everyone who is not us, sampled in the past.
 *
 * `InterpClock` says *when* to draw; this says *where* everyone was then: on the
 * straight line between the two snapshots around that instant. The server
 * rewinds a shot along the same line (`PositionHistory.rewind`), which is the
 * point: the body you aimed at is the body you are judged against.
 */
export class SnapshotBuffer {
  private snapshots: Snapshot[] = [];
  private readonly clock = new InterpClock();

  /**
   * The newest packet, un-interpolated.
   *
   * For the things that are *not* players: grenades and zones have no
   * prediction to reconcile against and no correction to fight, so the newest
   * server truth is simply correct — and their renderer does its own smoothing
   * toward it (`NadePool`). Sampling them through the interpolation buffer would
   * hold a cloud 100 ms in the past for no benefit.
   */
  get latest(): Snapshot | null {
    return this.snapshots.length > 0 ? this.snapshots[this.snapshots.length - 1] : null;
  }

  push(snapshot: Snapshot, localNow: number): void {
    this.clock.push(snapshot.t, localNow);
    this.snapshots.push(snapshot);
    this.snapshots.sort((a, b) => a.t - b.t);
    const cutoff = snapshot.t - SNAPSHOT_BUFFER_MS;
    while (this.snapshots.length > 2 && this.snapshots[0].t < cutoff) this.snapshots.shift();
  }

  /**
   * Server-clock time the renderer should be showing right now. `-Infinity`
   * before the first snapshot, which a caller reads as "no instant yet".
   */
  renderTime(localNow: number): number {
    return this.clock.renderTime(localNow) ?? Number.NEGATIVE_INFINITY;
  }

  /** The current interpolation delay, ms, or `null` before the first snapshot. */
  delayMs(localNow: number): number | null {
    return this.clock.delay(localNow);
  }

  /**
   * Every remote player's position at `localNow`, interpolated.
   *
   * `selfId` is excluded because our own player comes from prediction — drawing
   * the interpolated copy too would render us 100 ms behind ourselves.
   */
  sample(localNow: number, selfId: string): PlayerRow[] {
    const target = this.clock.renderTime(localNow);
    return target === null ? [] : this.sampleAt(target, selfId);
  }

  /** Every remote player at server instant `target`: the curve itself. */
  sampleAt(target: number, selfId: string): PlayerRow[] {
    if (this.snapshots.length === 0) return [];

    let older = this.snapshots[0];
    let newer: Snapshot | null = null;
    for (const snapshot of this.snapshots) {
      if (snapshot.t <= target) older = snapshot;
      else {
        newer = snapshot;
        break;
      }
    }

    if (!newer) return this.extrapolate(older, target, selfId);

    const span = newer.t - older.t;
    const t = span > 0 ? Math.min(1, Math.max(0, (target - older.t) / span)) : 0;
    const byId = new Map(newer.players.map((p) => [p.id, p]));
    return older.players
      .filter((p) => p.id !== selfId)
      .map((from) => {
        const to = byId.get(from.id);
        // Someone present in the older snapshot but not the newer has left;
        // holding their last position is right for this frame — the `left` event
        // is what removes them.
        if (!to) return from;
        return {
          ...to,
          x: from.x + (to.x - from.x) * t,
          y: from.y + (to.y - from.y) * t,
          z: from.z + (to.z - from.z) * t,
          yaw: lerpAngle(from.yaw, to.yaw, t),
          pitch: from.pitch + (to.pitch - from.pitch) * t,
        };
      });
  }

  /**
   * Past the newest snapshot: starved. Each body carries on along its last
   * velocity for up to `INTERP.extrapolateMs`, then holds.
   *
   * Bounded three ways, because a guess is a body drawn where nobody is: in
   * time (50 ms is about one body width at a run), to the horizontal (a falling
   * body carried on would sink into the floor it lands on), and in speed (a
   * respawn between two snapshots reads as a sprint across the map, and is
   * held instead).
   */
  private extrapolate(newest: Snapshot, target: number, selfId: string): PlayerRow[] {
    const rows = newest.players.filter((p) => p.id !== selfId);
    const at = this.snapshots.indexOf(newest);
    const prev = at > 0 ? this.snapshots[at - 1] : null;
    const span = prev ? newest.t - prev.t : 0;
    const ahead = Math.min(target - newest.t, INTERP.extrapolateMs);
    if (!prev || span <= 0 || ahead <= 0) return rows;
    const before = new Map(prev.players.map((p) => [p.id, p]));
    return rows.map((row) => {
      const from = before.get(row.id);
      if (!from) return row;
      const vx = (row.x - from.x) / span;
      const vy = (row.y - from.y) / span;
      if (Math.hypot(vx, vy) * 1000 > INTERP.extrapolateMaxSpeed) return row;
      return { ...row, x: row.x + vx * ahead, y: row.y + vy * ahead };
    });
  }

  clear(): void {
    this.snapshots = [];
    this.clock.reset();
  }

  get size(): number {
    return this.snapshots.length;
  }
}

/** Round-trip time, as a median of recent samples. */
export class PingTracker {
  private samples: number[] = [];

  record(rttMs: number): void {
    this.samples.push(rttMs);
    if (this.samples.length > 8) this.samples.shift();
  }

  /** Median, not mean: one stalled reply should not define the reading. */
  get rtt(): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  reset(): void {
    this.samples = [];
  }
}
