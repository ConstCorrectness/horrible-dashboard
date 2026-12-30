import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { PaneInstanceContext, useAgentContext } from '../../agent-context';
import { lockSystemKeys, unlockEscape, useCapture } from '../../keymap';
import { usePaneSession } from '../../layout/use-pane-session';
import { setSetting, useSetting } from '../../settings';
import {
  dismissMatchSummary,
  getCatalogStatus,
  getLatestMatchSummary,
  getRankedInfo,
  getMyRating,
  type DuelRating,
  browseServers,
  getMapCubes,
  getMapInfo,
  getProcessStatus,
  getSession,
  getSkinInventory,
  listInvitees,
  listMaps,
  getThrowPhysics,
  listTacticals,
  getItems,
  listWeapons,
  listDrills,
  listAgents,
  getDrill,
  ONLINE_HOST,
  type TacticalSpec,
  type ThrowPhysics,
  type BrowseMatch,
  type CatalogStatus,
  type LaunchNativeOptions,
  type LaunchNativeResult,
  type Invitee,
  type MapInfo,
  type MapSummary,
  type PostMatchSummary,
  type SessionInfo,
  type WeaponSpec,
} from './api';
import { footstepKindForMap, GameAudio } from './audio';
import { FlashLayer } from './flash-layer';
import { AvatarPool } from './avatars';
import { createBackdrop, type Backdrop } from './backdrop';
import { restoreGeneratedSurfaces, upgradePhotoSurfaces } from './photo-surfaces';
import { setSurfaceQuality } from './surface-quality';
import { MatchCompanion } from './panels/MatchCompanion';
import { BuyMenu } from './panels/BuyMenu';
import { MODERATE_BLOOM, PostChain } from './post-chain';
import { BenchRun, benchPath, type BenchResult } from './bench';
import { FrameStats, GpuTimer, type PerfProbe } from './perf-stats';
import { channelTraffic } from '../../ws';
import { DuelQueueBanner, RatingResult } from './panels/DuelPanels';
import { buyGroups, pressBuyKey } from './buy-menu';
import { ModeProgress } from './panels/ModeHud';
import { DefuseProgressRing } from './panels/DefuseProgressRing';
import { KitPool } from './kits';
import { DropPool } from './drops';
import { tradeFor } from './trade';
import { CameraShake } from './camera-shake';
import {
  CombatBreakdownCard,
  HitConfirmReticle,
  TacticalTopBar,
  VitalityHud,
  WeaponDockHud,
} from './panels/TacticalHud';
import { Scoreboard } from './panels/Scoreboard';
import { SpectatorHud } from './panels/SpectatorHud';

/**
 * The number row while the buy menu is held: `Digit1`..`Digit9` pick a group
 * and then a row in it (`buy-menu.ts`), and `Digit0`, the tenth, goes back.
 */
const BUY_KEYS = [
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'Digit7',
  'Digit8',
  'Digit9',
  'Digit0',
];
import { useNativeLaunch } from './native-launch';
import { FlashAssistToast, FlashOverlay, Radar } from './panels/Radar';
import type { FlashAssist, RadarSound } from './panels/Radar';
import {
  OWN_NOISE_RADII,
  RADAR_KEYS,
  readRadarSettings,
  shotRadius,
  SOUND_PING_SECONDS,
} from './radar-view';
import { PostMatchDebrief } from './panels/PostMatchDebrief';
import {
  EMPTY_PROGRESS,
  SIGNED_OUT,
  acceptsGameInput,
  advance,
  bootPhase,
  type BootProgress,
} from './boot';
import { BootOverlay } from './BootOverlay';
import { kickVector, NO_SHOT, ShotController } from './combat';
import {
  codeMap,
  NADE_ACTIONS,
  describeControls,
  keyLabel,
  parseControls,
  serializeControls,
  type Bindings,
  type GameAction,
} from './controls';
import { DeveloperConsole, NetGraphHUD } from './console';
import { ArcLine } from './arcline';
import { simulateThrowBounces, throwOrigin, throwVelocity } from './arc';
import { LineupOverlay, type ActiveLineupMatch } from './lineup-overlay';
import { calibreScale, DecalPool, FACE_NORMALS, surfaceMaterial } from './decals';
import { EffectsPool } from './effects';
import { GameMenu } from './GameMenu';
import { buildWorldMesh } from './geometry';
import { MainMenu } from './MainMenu';
import type { LobbyControls } from './LobbyPanel';
import { lobbyVoice, type VoiceView } from './lobby-voice';
import { djPlayer } from './dj-player';
import { radioSpeakers } from './radio';
import { RadioIndicator } from './RadioIndicator';
import { ChatBox, type ChatChannel } from './ChatBox';
import {
  BRIGHTNESS_KEY,
  clampBrightness,
  CONTROLS_KEY,
  CROUCH_TOGGLE_KEY,
  HUD_SCALE_KEY,
  PUSH_TO_TALK_KEY,
  GRENADE_ARC_KEY,
  grenadeArcAllowed,
  SHOW_HITBOXES_KEY,
  SENSITIVITY_KEY,
  useFov,
  VOLUME_KEY,
} from './menu-panels';
import { coneGapPx, hudUnit } from './crosshair';
import { CrosshairShapes, useCrosshairSpec } from './crosshair-view';
import { DAMAGE_ARROW_LIFE_MS, pushHurt, type DamageArrow } from './damage-arrows';
import { DamageArrows } from './damage-arrows-view';
import type { ItemsResponse, LineupSpec } from './api';
import { fetchMapLineups } from './api';
import type {
  NoiseEvent,
  PickedItem,
  PingIntent,
  PingKind,
  PlayerRow,
  SelfState,
  Vec3,
} from './net';
import { CalloutWheel, getCalloutFromDelta } from './panels/CalloutWheel';
import { TacticalPingsOverlay } from './panels/TacticalPingsOverlay';
import { aimVector, FACE_NONE, raycastWorld, raycastWorldFace } from './trace';
import {
  applyImpulse,
  applyLook,
  clampPitch,
  inWater,
  submerged,
  createPlayer,
  eyeHeight,
  JUMP_SPEED,
  MOVE_SPEED,
  spawnAt,
  step,
  type PlayerState,
} from './player';
import { installReveal, type Reveal } from './reveal';
import { pacedUploads, prewarm } from './prewarm';
import { onJoinRequested, takePendingJoin } from './invite-notify';
import { MatchSession, type SessionState } from './session';
import { createPaneMatch, detachLobbyVoice, disposePaneMatch, resumedMatch } from './pane-match';
import { createDetailTexture, DETAIL_NEUTRAL } from './surfaces';
import { createLadders } from './ladders';
import { ItemPool } from './items';
import { NadePool } from './nades';
import { createWater } from './water';
import type { Atmosphere, MapLight } from './api';
import {
  CUBE_DEFAULT,
  candela,
  createSky,
  lightPosition,
  nearestLights,
  resolveAtmosphere,
  unit,
} from './atmosphere';
import { createMapEnvironment } from './environment';
import { drawnBounds, shadowSphere, type ShadowSphere } from './shadow-fit';
import {
  MAX_LIGHTS,
  SOFT_SHADOW_RADIUS,
  effectiveSpec,
  rendererName,
  resolveTier,
  configureGraphicsStorage,
  noteDeviceHints,
  useGraphicsChoice,
  useGraphicsOverrides,
  type GraphicsChoice,
  type GraphicsOverrides,
  type TierSpec,
} from './graphics';
import { GrenadeController } from './utility';
import {
  HD_JUMP_STAGES,
  JUMP_STAGE_PALETTE,
  activeTechniqueTag,
  checkStageGoal,
  findStageWarp,
  stageAt,
  type JumpStage,
} from './jump-course';
import { TrainingRange, type DrillStatus } from './training';
import { setWeaponTable, visualId, weaponIdAt } from './weapon-visuals';
import {
  LOADOUT_KEY,
  loadoutSlots,
  parseLoadouts,
  serializeLoadouts,
  type LoadoutChoice,
  type Loadouts,
} from './loadout';
import { AGENTS_KEY, parseAgents, serializeAgents, skinFor, type AgentSpec } from './cosmetics';
import { readBests, recordBest, type DrillSpec, type DrillSummary } from './training-drill';
import { DrillCard, DrillClock, RangeHint } from './panels/DrillCard';
import { ReplayBar, ReplayNotice } from './panels/ReplayBar';
import { equippedSkins, WeaponViewModel, type WeaponSkin } from './viewmodel';
import { createPropEnvironment } from './models/weapons';
import { World } from './world';
import { loadWorld3D, type World3D } from './world3d';
import {
  DemoError,
  DemoPlayer,
  DemoRecorder,
  freecamFromView,
  heldWeapon,
  heldZoom,
  parseDemo,
  rowFromSnapshot,
  snapshotFromRow,
  viewFromFreecam,
  type DemoBookmark,
} from './demo';
import { ExportError, ReplayVideoRecorder, replayVideoName, saveVideo } from './replay-export';
import { KillFeed } from './panels/KillFeed';
import { KillCardDeck } from './panels/KillCardDeck';
import {
  broadcastMatchTelemetry,
  onConsoleCommand,
  onMapLoadRequested,
  requestMapEditorInspect,
  takePendingMapLoad,
  type MapCoordinates,
} from './workspace-bus';
import { consoleRegistry } from './console/registry';
import { consoleExecutor } from './console/executor';
import { registry } from '../../registry';

/**
 * three, imported once per page rather than once per mount.
 *
 * The panel is a singleton pane, but it can be closed and reopened, and a dynamic
 * `import()` inside the effect makes the *promise* per-mount even though the
 * module is cached. Hoisting it gives the boot sequence something to await that is
 * already resolved on a second open — a reopened pane shows no renderer stage at
 * all, which is correct: there is nothing left to load.
 */
let threeModule: Promise<typeof import('three')> | null = null;
function loadThree(): Promise<typeof import('three')> {
  if (!threeModule) threeModule = import('three');
  return threeModule;
}

const prefersReducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * How long the world takes to assemble.
 *
 * Deliberately a duration rather than a function of load progress: the map route
 * sets `Cache-Control: max-age=3600`, so a warm reload downloads in one frame and
 * a build tied to bytes would be over before it was visible.
 */
const REVEAL_MS = 2600;

/** A signed-out `SessionInfo`, for when the backend can't be reached at all. */
const SIGNED_OUT_ACCOUNT: SessionInfo = {
  signed_in: false,
  account_id: null,
  display_name: null,
  username: null,
  suggested_username: '',
  enlisted: false,
};

interface Hud {
  fps: number;
  triangles: number;
  x: number;
  y: number;
  z: number;
  onGround: boolean;
  /** Horizontal speed in cubes per second — the number the movement is about. */
  speed: number;
  /** 0..1 crouch, so the HUD can say so. */
  crouch: number;
  /** View yaw, so the noise ring can rotate into screen space. */
  yaw: number;
  /** Distance the last reconciliation had to correct, in cubes. */
  error: number;
  /** Stamina pool (0..100) for sprint & power-slides */
  stamina?: number;
  /** Recent trick-jump / bhop peak horizontal speed and vertical height gain. */
  jumpPeak?: { speed: number; gain: number } | null;
  /** Live movement telemetry strip (`hud.speedometer` or `hd_jump`). */
  showSpeedometer?: boolean;
  /** Remaining bhop chain-boost window in seconds. */
  chainWindow?: number;
  /** Horizontal distance of the last completed jump, in cubes. */
  lastJumpDist?: number | null;
  /** Whether a practice checkpoint is currently saved. */
  hasCheckpoint?: boolean;
  isSprinting?: boolean;
  isSliding?: boolean;
}

const NO_CORRECTION = { x: 0, y: 0, z: 0 };
/** No kick this frame. Hoisted so the frame loop allocates nothing for the
 * overwhelmingly common case of not having fired. */
const NO_KICK: Vec3 = { x: 0, y: 0, z: 0 };

/**
 * Cubes of travel between the player's own footsteps.
 *
 * Mirrors `STRIDE_DISTANCE` in `noise.py`, and deliberately duplicated rather than
 * served: this drives *only* the sound of your own boots, which the server does not
 * send back (it needs no round trip, and a footstep 50 ms late does not sound like
 * one). A drift here makes your own steps land at a slightly different cadence from
 * how others hear them, which is inaudible — whereas a drift in anything the server
 * judges would not be.
 */
const OWN_STRIDE = 7.2;

/** How long a heard noise stays on the direction ring. */
const NOISE_TTL_MS = 900;
/**
 * What to put under the Play buttons for a launch in whatever state it is in.
 *
 * The node's own message wins whenever it has one — it names the pid, the build
 * and its age. This only fills the gap while a job is still running, and the two
 * running phases deliberately read differently: a build is minutes and a start is
 * a moment, and one word for both is what made a compile look like a hang.
 */
function launchMessage(res: LaunchNativeResult): string {
  if (res.message) return res.message;
  if (res.phase === 'building') return 'Compiling the native client — this takes minutes…';
  if (res.phase === 'starting') return 'Starting the native client…';
  return res.launched ? 'Launched' : 'It did not start';
}

/** How long a hitmarker and a damage flash stay on screen. */
/** Stable empties: a fresh literal every render re-runs the radar's effect on
 * frames where nothing actually changed. */
const EMPTY_SPOTTED: readonly string[] = [];
const EMPTY_COUNTS: Readonly<Record<string, number>> = {};

const FLASH_MS = 220;
/** How long a pickup line stays on screen. */
const PICKUP_TTL_MS = 2200;

/**
 * One pickup, in words.
 *
 * Reads the *applied* amounts off the wire rather than the item's spec, so the
 * line and the numbers beside it can never disagree — a health pack taken at 90
 * says "+10 hp".
 */
function describePickup(item: PickedItem): string {
  const parts: string[] = [];
  if (item.health) parts.push(`+${item.health} hp`);
  if (item.armour) parts.push(`+${item.armour} ar`);
  if (item.rounds) parts.push(`+${item.rounds} rounds`);
  if (item.nade) parts.push(`+1 ${item.nade}`);
  return parts.join('  ');
}
/** Team tint used for tracers and the scoreboard: CLA sand, RVSF blue. */
const TEAM_COLORS = [0xd9a441, 0x4c8fd4];
/** The same two, as CSS, for the chat box's names. */
const TEAM_CSS = TEAM_COLORS.map((c) => `#${c.toString(16).padStart(6, '0')}`);

const EMPTY_SESSION: SessionState = {
  status: 'idle',
  room: '',
  ranked: false,
  roomSettings: null,
  hostId: '',
  roomNotice: '',
  map: '',
  playerId: '',
  peers: [],
  error: '',
  rtt: 0,
  you: null,
  scores: [0, 0],
  killfeed: [],
  roundKills: [],
  host: '',
  invites: [],
  mode: null,
  modeState: null,
  objective: null,
  items: [],
  itemsOut: [],
  lobby: null,
  lobbyError: '',
  chat: [],
  chatNotice: '',
  radio: {},
  matchVoice: {},
  djTrack: null,
  cosmetics: {},
  duelQueue: null,
  ratingUpdate: null,
};

interface SceneHandle {
  setMesh: (w: World, w3d?: World3D | null) => number;
  /** Vertical field of view in degrees. A setting, so it has to reach the camera
   * after construction rather than only at it. */
  setFov: (degrees: number) => void;
  /** Apply a graphics level and the player's per-row overrides live: everything
   * but the context's antialias flag, which three only reads at creation. See
   * `graphics.ts`. */
  setGraphics: (choice: GraphicsChoice, overrides: GraphicsOverrides) => void;
  /** Park the render loop, scheduling nothing. Used while the native client owns
   * the GPU; the scene stays resident so `resume` costs one frame. */
  suspend: () => void;
  /** Re-arm the loop, discarding the time spent parked. */
  resume: () => void;
  avatars: AvatarPool;
  /** The gun in your hands. Exposed so the key handler can start an inspect: it
   * is a *local* animation with no command behind it, so there is nothing on the
   * frame loop's side to ask for it. */
  weapon: WeaponViewModel;
  reveal: Reveal;
  backdrop: Backdrop;
  camera: any;
  /** Compile and upload everything the scene holds now (`prewarm.ts`). */
  prewarm: () => Promise<void>;
}

/**
 * How long a map load waits for the operator models before showing the map
 * without having compiled them (`prewarm`). They load in parallel with the map
 * and are usually in by the time it is.
 */
const OPERATOR_WAIT_MS = 2000;

/**
 * How long a map load waits for its photographed surfaces (`upgradePhotos`)
 * before showing the map with the ones that have arrived. On a warm cache they
 * take about a second and a half on Bank.
 */
const PHOTO_WAIT_MS = 3000;

/**
 * HorribleAssault: walk around a real AssaultCube map, rendered in WebGL from the
 * cube grid the backend serves — alone, or in a match against other people on the
 * fabric and against bots.
 *
 * three is lazy-loaded on first render, matching `Avatar3D` — it is a large
 * dependency and most sessions never open this pane.
 *
 * See docs/modules/hassault.mdx.
 */
export interface HorribleAssaultPanelProps {
  /** If set, runs as an anonymous guest under this callsign without requiring login */
  guestCallsign?: string;
  /** Initial map name to load */
  initialMap?: string;
  /** Initial room to join automatically once loaded */
  initialRoom?: string;
  /** The mode to ask for when that first join opens or fills a room (`dm`,
   * `defuse`); ignored when `initialRoom` names one, which runs its own. */
  initialMode?: string;
  /** Force running in WebGL canvas (bypassing native client setting) */
  forceWebGl?: boolean;
  /**
   * No node behind this pane: its origin is the game server itself (the
   * standalone web client, `apps/assault-web`). Everything that means "this
   * node" — the account, the armoury, the friends roster, the native process,
   * the debrief a node files — is skipped rather than asked for and 404ed, and
   * the pane joins a match on load instead of opening the node's main menu.
   */
  standalone?: boolean;
  /** Callback when user shares or copies invite link */
  onShareRoom?: (room: string, map: string) => void;
  /** Fullscreen toggle */
  onToggleFullscreen?: () => void;
  isFullscreen?: boolean;
  /** Callback when user exits to main menu or external browser lobby */
  /** Callback when user resumes play from the pause menu or clicks the canvas */
  onResume?: () => void;
  onExit?: () => void;
}

export function HorribleAssaultPanel(props: HorribleAssaultPanelProps = {}) {
  const standalone = props.standalone === true;
  /**
   * The match connection, owned by the pane rather than this mount, so a tab or
   * desktop switch no longer drops you out of the match — see `pane-match.ts`.
   *
   * `null` outside a pane — the standalone assault-web page — where nothing would
   * ever close it, so that keeps the old per-mount lifetime.
   */
  const paneMatch = usePaneSession(createPaneMatch, disposePaneMatch);
  /** Where a remount finds the session: in, or on the way into, a match. */
  const resumed = resumedMatch(paneMatch);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const pendingSpawnRef = useRef<MapCoordinates | null>(null);
  const godModeRef = useRef<boolean>(consoleRegistry.getBool('player.god'));
  const [status, setStatus] = useState<CatalogStatus | null>(null);
  const [maps, setMaps] = useState<MapSummary[]>([]);
  // The resumed match's map before any other: its snapshots are positions in
  // that world, and rendering them against a default map is nonsense.
  const [mapName, setMapName] = useState<string>(resumed?.map || props.initialMap || '');
  const [info, setInfo] = useState<MapInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  // ---- the boot sequence ----------------------------------------------------
  //
  // `progress` is real work completed (see boot.ts), `account` is who this node
  // plays as, and `deployed` is the player having chosen to enter. Together they
  // decide which screen the pane shows.
  const [progress, setProgress] = useState<BootProgress>(EMPTY_PROGRESS);
  const [bytes, setBytes] = useState<{ loaded: number; total: number | null }>({
    loaded: 0,
    total: null,
  });
  const [account, setAccount] = useState<SessionInfo | null>(null);
  // Back in the world after a remount mid-match, at the click-to-play overlay:
  // the server never stopped simulating us, so the menu would be a lie.
  const [deployed, setDeployed] = useState(resumed !== null);

  const effectiveAccount = props.guestCallsign
    ? {
        signed_in: true,
        enlisted: true,
        username: props.guestCallsign,
        display_name: props.guestCallsign,
        account_id: `guest_${props.guestCallsign.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
      }
    : account;

  const phase = bootPhase(progress, effectiveAccount ?? SIGNED_OUT, deployed);
  const playerName = effectiveAccount?.username ?? '';
  const [hud, setHud] = useState<Hud>({
    fps: 0,
    triangles: 0,
    x: 0,
    y: 0,
    z: 0,
    onGround: false,
    speed: 0,
    crouch: 0,
    yaw: 0,
    error: 0,
  });
  const [net, setNet] = useState<SessionState>(() => paneMatch?.snapshot() ?? EMPTY_SESSION);
  const [invitees, setInvitees] = useState<Invitee[]>([]);
  const [weapons, setWeapons] = useState<WeaponSpec[]>([]);
  const [itemTable, setItemTable] = useState<ItemsResponse | null>(null);
  /**
   * Whether our own eye is under the water plane.
   *
   * Its own state rather than a field on `hud`, which updates at 4 Hz: this is
   * the same line the simulation reads to take the jump away, so the screen has
   * to say so on the frame it happens, not a quarter of a second later. Set only
   * on a crossing, so it costs one render per dive rather than one per frame.
   */
  const [underwater, setUnderwater] = useState(false);
  const [smokeBlindness, setSmokeBlindness] = useState(0);
  /** The grenades, in slot order. Served for the same reason the weapons are. */
  const [tacticals, setTacticals] = useState<TacticalSpec[]>([]);
  /**
   * Why there is no loadout, when there is no loadout.
   *
   * This used to be a swallowed `catch`, on the reasoning that movement and the
   * map still work without weapons. They do — but an empty loadout also means
   * `ShotController` bails on every frame, so the game silently becomes one
   * where the trigger does nothing, in a *match*, with nothing anywhere saying
   * why. A gunless game is never a state to enter quietly.
   */
  const [loadoutError, setLoadoutError] = useState('');
  const [botSkill, setBotSkill] = useState('normal');
  const [showScores, setShowScores] = useState(false);
  /** Whether the radar-zoom key is held. */
  const [radarZoom, setRadarZoom] = useState(false);
  /** Whether the buy menu is being held open. Local: only the *menu* is. */
  const [showBuy, setShowBuy] = useState(false);
  /**
   * A purchase to put on the next command, or `-1`.
   *
   * A ref rather than state, and drained by the frame loop: a buy is edge
   * triggered, so re-rendering on it would be a render per purchase for
   * something the render never reads.
   */
  const pendingBuyRef = useRef(-1);
  /** A drop to put on the next command. Edge-triggered, drained like a buy. */
  const pendingDropRef = useRef(false);
  /**
   * `showBuy`, readable from the key handler.
   *
   * The handler is installed once in an effect, so reading the state directly
   * would close over whatever it was when that effect ran — the menu would open
   * and the number row would keep switching weapons. The repo's usual shape for
   * this: state for rendering, a ref for the listener.
   */
  const showBuyRef = useRef(false);
  showBuyRef.current = showBuy;
  const buyPressedAtRef = useRef(0);
  /** The buy menu's open group (`buy-menu.ts`); back to the top when it closes. */
  const [buyGroup, setBuyGroup] = useState<number | null>(null);
  const buyGroupRef = useRef<number | null>(null);
  buyGroupRef.current = buyGroup;
  useEffect(() => {
    if (!showBuy) setBuyGroup(null);
  }, [showBuy]);
  /** Timestamps, compared against `Date.now()` so a stale one simply expires. */
  const [flash, setFlash] = useState({ hit: 0, killed: 0, hurt: 0 });
  /**
   * Our own state while training, in the same shape a snapshot delivers.
   *
   * Pushed from the frame loop only when one of its fields actually changes, not
   * every frame: the magazine moves a dozen times a second at most, and a
   * `setState` per frame would re-render the whole panel sixty times a second to
   * redraw a number that did not move.
   */
  const [localYou, setLocalYou] = useState<SelfState | null>(null);
  /** The aim drills offered on the loaded map (`drills.py`). */
  const [drills, setDrills] = useState<DrillSummary[]>([]);
  /** The drill list has been answered, either way, for the loaded map. */
  const [drillsReady, setDrillsReady] = useState(false);
  /**
   * The running drill's phase and whole seconds left, mirrored out of the range
   * the way `localYou` is: pushed only when one of them changes.
   */
  const [drillStatus, setDrillStatus] = useState<DrillStatus | null>(null);
  const drillKeyRef = useRef('');
  /** Whether the finished run beat this browser's stored best. */
  const [drillBest, setDrillBest] = useState(false);
  /** The drill the pause menu's Range tab will Start; `''` is free practice. */
  const [rangeDrill, setRangeDrill] = useState('');
  /**
   * The range's own guns, or `null` for the T loadout. Sideless — the range has
   * no teams — so the menu offers every gun. A ref as well, because changing it
   * restarts the run from inside the same handler.
   */
  const [rangeGun, setRangeGun] = useState<LoadoutChoice | null>(null);
  const rangeGunRef = useRef<LoadoutChoice | null>(null);
  /**
   * Current zoom step, mirrored out of `ShotController` for the view.
   *
   * The controller owns it — it is read every frame to build the command — but
   * the FOV, the sensitivity divisor and the scope overlay are all React's
   * business, and this is the one line between them.
   */
  const [scoped, setScoped] = useState(0);

  // Match Recording & Replay Suite
  const recorderRef = useRef<DemoRecorder>(new DemoRecorder());
  /** The newest kill-feed id already in the recording (or there before it began). */
  const recordedKillRef = useRef(-1);
  const playerNameRef = useRef(playerName);
  playerNameRef.current = playerName;
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const demoPlayerRef = useRef<DemoPlayer>(new DemoPlayer());
  const [isReplaying, setIsReplaying] = useState(false);
  const isReplayingRef = useRef(false);
  isReplayingRef.current = isReplaying;
  /**
   * What the recorder held and how far they were zoomed, this frame, while a
   * demo is watched from behind their eyes; `null` otherwise (a match, the
   * range, the drone). The hands, the scope and the FOV read this instead of
   * `ShotController`, which during a replay is still the *viewer's* gun.
   */
  const replayViewRef = useRef<{
    weapon: WeaponSpec | undefined;
    scoped: number;
    zoom: number;
    alive: boolean;
  } | null>(null);
  const [replayTime, setReplayTime] = useState(0);
  const [replayDuration, setReplayDuration] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState(1.0);
  const [replayBookmarks, setReplayBookmarks] = useState<DemoBookmark[]>([]);
  const [cleanView, setCleanView] = useState(false);
  const cleanViewRef = useRef(cleanView);
  cleanViewRef.current = cleanView;
  const [freecamActive, setFreecamActive] = useState(false);
  /** The .mp4 export running, if any. The frame loop feeds it every drawn frame. */
  const exportRef = useRef<ReplayVideoRecorder | null>(null);
  /** How far the export is, 0 to 1; `null` when none is running. */
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [exportError, setExportError] = useState('');

  useEffect(() => {
    if (!isRecording) return;
    const timer = setInterval(() => {
      setRecordingSeconds((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isRecording]);

  const startRecording = useCallback(() => {
    if (!recorderRef.current.isRecording()) {
      // The recorder's own id is the one its frames carry for it (the frame loop
      // records `you` under it), so playback starts behind the recorder's eyes.
      const session = sessionRef.current;
      const pov =
        session?.state.status === 'joined' && session.state.playerId
          ? session.state.playerId
          : 'you';
      // Kills already on the feed happened before this recording.
      recordedKillRef.current = Math.max(-1, ...(session?.state.killfeed ?? []).map((k) => k.id));
      recorderRef.current.start(
        info?.name || 'unknown_map',
        { [pov]: playerName || 'Player' },
        pov,
      );
      setIsRecording(true);
      setRecordingSeconds(0);
    }
  }, [info?.name, playerName]);

  const stopAndDownloadRecording = useCallback(() => {
    if (recorderRef.current.isRecording()) {
      const demo = recorderRef.current.stop();
      setIsRecording(false);
      if (demo) {
        // Compact: a minute of frames pretty-printed is several times the size.
        const json = JSON.stringify(demo);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${demo.header.map}_${Date.now()}.hademo`;
        a.click();
        URL.revokeObjectURL(url);
      }
    }
  }, []);

  /** Why the last demo would not load, shown on the replay bar's place. */
  const [replayError, setReplayError] = useState('');

  /**
   * Play a `.hademo`.
   *
   * Leaves any match first — a demo is watched, not played over a live room —
   * loads the demo's own map if another is up (bodies drawn on the wrong
   * geometry are nonsense), and enters the world *without* taking the mouse:
   * the bar is the thing to use, and a captured pointer cannot click it. It
   * used to resume the game, which captured the pointer and left every control
   * on the bar unreachable.
   */
  const loadReplayFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        let demo;
        try {
          demo = parseDemo(String(e.target?.result ?? ''));
        } catch (err) {
          setReplayError(err instanceof DemoError ? err.message : 'This demo could not be read.');
          return;
        }
        setReplayError('');
        sessionRef.current?.leave();
        if (demo.header.map && demo.header.map !== mapName) setMapName(demo.header.map);
        const player = demoPlayerRef.current;
        player.load(demo);
        player.freecam.active = false;
        player.play();
        setFreecamActive(false);
        setIsReplaying(true);
        setReplayDuration(demo.header.durationMs);
        setReplayBookmarks(demo.bookmarks);
        setReplayPlaying(true);
        setReplayTime(0);
        setMenuOpen(false);
        menuOpenRef.current = false;
        setDeployed(true);
        phaseRef.current = 'playing';
        if (document.pointerLockElement) document.exitPointerLock();
      };
      reader.readAsText(file);
    },
    [mapName],
  );

  /**
   * The drone camera on or off. Switched on, it starts exactly where the view
   * already is — it used to start at the map's origin, wherever you had been
   * watching from.
   */
  const toggleFreecam = useCallback(() => {
    const cam = demoPlayerRef.current.freecam;
    if (!cam.active) {
      const p = playerRef.current;
      const view = freecamFromView(p.yaw, p.pitch);
      // A step behind and above the eye: the recorder's body is drawn while the
      // drone flies, and starting at its eye starts inside its head.
      const back = 4;
      cam.setPosition(
        p.x - Math.cos(p.yaw) * back,
        p.y - Math.sin(p.yaw) * back,
        eyeHeight(p) + 1.5,
        view.yaw,
        view.pitch,
        0,
        cam.fov,
      );
    }
    cam.active = !cam.active;
    setFreecamActive(cam.active);
  }, []);
  const toggleFreecamRef = useRef(toggleFreecam);
  toggleFreecamRef.current = toggleFreecam;

  /**
   * Record the demo to an .mp4: from the top, at the bar's speed, as it plays.
   * The frame loop hands each drawn frame to the recorder and finishes the file
   * at the end (`finishExport`).
   */
  const startExport = useCallback(() => {
    if (exportRef.current) return;
    const canvas = mountRef.current?.querySelector('canvas');
    if (!canvas) return;
    let rec: ReplayVideoRecorder;
    try {
      rec = new ReplayVideoRecorder(canvas.width, canvas.height);
    } catch (err) {
      setExportError(
        err instanceof ExportError ? err.message : 'The video export could not start.',
      );
      return;
    }
    setExportError('');
    const demo = demoPlayerRef.current;
    demo.seek(0);
    demo.play();
    exportRef.current = rec;
    setExportProgress(0);
    setReplayPlaying(true);
    setReplayTime(0);
  }, []);

  /** Throw an export away: the bar's Cancel, or leaving the demo mid-export. */
  const cancelExport = useCallback(() => {
    exportRef.current?.cancel();
    exportRef.current = null;
    setExportProgress(null);
  }, []);

  /** The demo reached its end with an export running: the file, saved. */
  function finishExport() {
    const rec = exportRef.current;
    if (!rec) return;
    exportRef.current = null;
    setExportProgress(null);
    const map = demoPlayerRef.current.demo?.header.map ?? '';
    rec
      .stop()
      .then((blob) => saveVideo(blob, replayVideoName(map)))
      .catch((err: unknown) =>
        setExportError(err instanceof ExportError ? err.message : 'The video could not be saved.'),
      );
  }

  // ---- the pause menu and the preferences it edits --------------------------
  const [menuOpen, setMenuOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const consoleOpenRef = useRef(false);
  consoleOpenRef.current = consoleOpen;
  /** The chat input: which channel it is typing to, or `null` when closed. By
   * ref too, because the key handler is built once and must see it open. */
  const [chatChannel, setChatChannel] = useState<ChatChannel | null>(null);
  const chatOpenRef = useRef(false);
  chatOpenRef.current = chatChannel !== null;
  const pushToTalk = useSetting<boolean>(PUSH_TO_TALK_KEY) ?? false;
  useEffect(() => {
    lobbyVoice.setPushToTalk(pushToTalk);
  }, [pushToTalk]);
  const sensitivity = useSetting<number>(SENSITIVITY_KEY) ?? 1;
  const fov = useFov();
  // A ref the render loop reads, so moving the slider mid-match applies on the
  // next frame without rebuilding the scene.
  const brightnessRef = useRef(1);
  /** Bloom and sharpening (`post-chain.ts`): the native client's two machine
   * settings, read live by the render loop. Both 0 skips the chain entirely. */
  const postRef = useRef({ bloom: 0, sharpen: 0 });
  postRef.current = {
    bloom: Number(useSetting<number>('hassault.video.bloom') ?? MODERATE_BLOOM) || 0,
    sharpen: Number(useSetting<number>('hassault.video.sharpen') ?? 0) || 0,
  };
  brightnessRef.current = clampBrightness(useSetting<number>(BRIGHTNESS_KEY));
  const volume = useSetting<number>(VOLUME_KEY) ?? 0.7;
  /** The loadout to carry per side (`loadout.ts`), sent on every welcome. */
  const dashboardLoadoutRaw = useSetting<string>(LOADOUT_KEY);
  const [standaloneLoadoutRaw, setStandaloneLoadoutRaw] = useState<string | undefined>(() => {
    if (!standalone || typeof window === 'undefined') return undefined;
    try {
      return window.localStorage.getItem('hassault.standalone.loadout') ?? undefined;
    } catch {
      return undefined;
    }
  });
  const loadoutRaw = standalone ? (standaloneLoadoutRaw ?? dashboardLoadoutRaw) : dashboardLoadoutRaw;
  const loadoutChoice = useMemo(() => parseLoadouts(loadoutRaw), [loadoutRaw]);
  const saveLoadoutChoice = useCallback(
    (choice: Loadouts) => {
      const serialized = serializeLoadouts(choice);
      if (standalone) {
        setStandaloneLoadoutRaw(serialized);
        try {
          window.localStorage.setItem('hassault.standalone.loadout', serialized);
        } catch {
          // Ignore storage quota or private browsing errors; in-memory state updates live.
        }
        return;
      }
      setSetting(LOADOUT_KEY, serialized);
    },
    [standalone],
  );
  /** The agent per side (`cosmetics.ts`). The server reads it from the account. */
  const agentsRaw = useSetting<string>(AGENTS_KEY);
  const agentChoice = useMemo(() => parseAgents(agentsRaw), [agentsRaw]);
  const [agents, setAgents] = useState<AgentSpec[]>([]);
  const crouchToggle = useSetting<boolean>(CROUCH_TOGGLE_KEY) ?? false;
  /**
   * Whether every way into a match opens the native window rather than this page.
   *
   * Not a setting any more. In the dashboard the pane is a **launcher**: the game
   * is played in the native client, or in the browser client (`apps/assault-web`,
   * which is this same component with `forceWebGl`). Playing inside a dashboard
   * pane was a third client in all but name — a 3D match in a docked, focus-sharing
   * webview that could not own the keyboard — and it is gone. Every `nativeClient`
   * branch below therefore reads "in the dashboard" on one side and "on the web
   * page" on the other.
   */
  const nativeClient = !props.forceWebGl;
  // The practice aids. In a server room the host's `room_settings` decide.
  // Anywhere else (Training, a match on our own node) the console's `server.*`
  // cvars do — and on the desktop the node settings too, which the native
  // client shares and the Settings tab still offers there.
  const hitboxSetting = useSetting<boolean>(SHOW_HITBOXES_KEY) ?? false;
  const arcSetting = useSetting<boolean>(GRENADE_ARC_KEY) ?? false;
  // The radar's CS-style rows, read once per render and clamped to the
  // schema's ranges by the same reader the native fixture pins.
  const radarScale = useSetting<number>(RADAR_KEYS.scale);
  const radarHudScale = useSetting<number>(RADAR_KEYS.hudScale);
  const radarIconScale = useSetting<number>(RADAR_KEYS.iconScale);
  const radarCentered = useSetting<boolean>(RADAR_KEYS.centered);
  const radarRotate = useSetting<boolean>(RADAR_KEYS.rotate);
  const radarFullOnScores = useSetting<boolean>(RADAR_KEYS.fullOnScores);
  const radarSoundPings = useSetting<boolean>(RADAR_KEYS.soundPings);
  const radarSettings = useMemo(() => {
    const bag: Record<string, unknown> = {
      [RADAR_KEYS.scale]: radarScale,
      [RADAR_KEYS.hudScale]: radarHudScale,
      [RADAR_KEYS.iconScale]: radarIconScale,
      [RADAR_KEYS.centered]: radarCentered,
      [RADAR_KEYS.rotate]: radarRotate,
      [RADAR_KEYS.fullOnScores]: radarFullOnScores,
      [RADAR_KEYS.soundPings]: radarSoundPings,
    };
    return readRadarSettings((key) => bag[key]);
  }, [
    radarScale,
    radarHudScale,
    radarIconScale,
    radarCentered,
    radarRotate,
    radarFullOnScores,
    radarSoundPings,
  ]);
  /** Our own last noise, for the radar's how-far-am-I-heard ring. */
  const ownNoiseRef = useRef<{ radius: number; at: number } | null>(null);
  const [localAids, setLocalAids] = useState(() => ({
    hitboxes:
      consoleRegistry.getBool('server.show_hitboxes') || consoleRegistry.getBool('draw.hitboxes'),
    arc: consoleRegistry.getBool('server.grenade_trajectory'),
    ceiling:
      consoleRegistry.getBool('draw.ceiling') || consoleRegistry.getBool('draw.skybox'),
  }));
  /** How much of the served map look this pane draws. The scene is built once,
   * so it reads the choice through a ref, and a change is pushed to it below. */
  configureGraphicsStorage(standalone);
  const [graphicsChoice] = useGraphicsChoice();
  const graphicsOverrides = useGraphicsOverrides();
  const graphicsChoiceRef = useRef(graphicsChoice);
  graphicsChoiceRef.current = graphicsChoice;
  const graphicsOverridesRef = useRef(graphicsOverrides);
  graphicsOverridesRef.current = graphicsOverrides;
  // Keyed by content: the overrides are re-parsed into a new object on every
  // render, and an effect keyed on identity would re-apply the tier each time.
  const overridesKey = JSON.stringify(graphicsOverrides);
  // A changed level or row reaches the built scene live. `auto` re-resolves
  // against the hints the scene took at creation.
  useEffect(() => {
    sceneRef.current?.setGraphics(graphicsChoiceRef.current, graphicsOverridesRef.current);
  }, [graphicsChoice, overridesKey]);
  const storedControls = useSetting<string>(CONTROLS_KEY);
  const controls = useMemo(() => parseControls(storedControls), [storedControls]);
  const codes = useMemo(() => codeMap(controls), [controls]);
  /** Recent noises, for the direction ring and the radar's sound blobs. */
  const [heard, setHeard] = useState<({ id: number } & RadarSound)[]>([]);

  // ---- Native process lifecycle bridge ---------------------------------------
  /** Maps the game server will adjudicate. Empty until fetched, or if it is down. */
  const [rankedMaps, setRankedMaps] = useState<string[]>([]);
  /** Where rated duels are fought (served); empty when the server runs none. */
  const [duelMap, setDuelMap] = useState('');
  /** Our duel rating, through the node; `null` until known or when signed out. */
  const [duelRating, setDuelRating] = useState<DuelRating | null>(null);
  const [nativeRunning, setNativeRunning] = useState(false);
  /** The render loop's copy: it runs outside React and cannot read state. */
  const nativeRunningRef = useRef(false);
  nativeRunningRef.current = nativeRunning;
  const [nativePid, setNativePid] = useState<number | undefined>();
  /** What the last native launch said, shown in the menu next to the buttons.
   * Cleared when that process exits — see the status poll below. */
  const [nativeStatus, setNativeStatus] = useState<string | null>(null);
  /** Whether the previous poll saw a live process, so the exit can be told from
   * the steady state of there never having been one. Without it a failed
   * launch's error message would be wiped by the very next poll. */
  const wasRunning = useRef(false);
  /** The node's launch job — see `native-launch.ts`. Survives this pane. */
  const launcher = useNativeLaunch(!standalone);
  const [postMatchSummary, setPostMatchSummary] = useState<PostMatchSummary | null>(null);

  /**
   * The equipped skin for each weapon, by weapon id.
   *
   * A ref rather than state because the render loop reads it every frame and
   * nothing in React's tree depends on it — and it is a **ref the loop reads
   * live**, not a value captured when the scene was built, so equipping
   * something in the armoury and coming back applies without a remount.
   */
  const skinsRef = useRef<Record<string, WeaponSkin>>({});

  /**
   * Load the equipped skins.
   *
   * Called on mount and again on every deploy: the armoury is a different pane,
   * so the moment a skin can *change* without this pane knowing is the moment
   * between opening it and pressing Play.
   */
  const refreshSkins = useCallback(async () => {
    // No armoury without a node: default colours.
    if (standalone) return;
    try {
      const inventory = await getSkinInventory();
      skinsRef.current = equippedSkins(inventory);
    } catch {
      // A missing armoury is a weapon in its default colours, not a broken
      // match: skins are cosmetic, and failing to play over one would not be.
    }
  }, [standalone]);

  useEffect(() => {
    void refreshSkins();
  }, [refreshSkins]);

  /**
   * The `timestamp` of the last debrief this player closed.
   *
   * **A dismissal has to stick locally**, not only on the server. This poll runs
   * every 1.5s and its request is usually already in flight when the button is
   * pressed, so clearing the state alone lets the older response put the same
   * card straight back — and if the `dismiss` POST fails, or the pane is
   * remounted by a workspace switch, the server still has the summary and hands
   * it over again. Every route to "the victory screen will not go away" runs
   * through trusting the server's copy to be gone; keying on the timestamp we
   * closed means the same match can never be shown twice.
   *
   * **Baselined from the server on mount, not from `0`.** A ref starting at zero
   * means "no match has ever been closed", so *any* undismissed row — one left
   * behind by a failed dismiss, or simply the last match of a previous session —
   * reopened the card the moment the pane was mounted. Docking, undocking or
   * switching workspaces was enough. What the pane actually wants to show is a
   * card earned *while it was open*, so it asks once what is already there and
   * treats all of it as seen.
   *
   * Not clock arithmetic: `played_at` is the backend's `time.time()` and has no
   * relationship to this browser's clock, so "newer than now" would either
   * swallow a real card or replay an old one depending on which way the two
   * machines were skewed.
   */
  const dismissedSummaryAt = useRef(0);
  /**
   * Whether that baseline has landed. The poll is suppressed until it has —
   * otherwise the first interval can win the race against the baseline request
   * and show the stale card exactly once, which is the whole bug wearing a
   * 1.5-second delay.
   */
  const summaryBaselined = useRef(false);

  // Our duel rating: on mount, and again whenever a duel moves it. Through the
  // node, which proxies the server's; a node with no account answers with its
  // frozen local row, and a standalone pane has no node to ask.
  useEffect(() => {
    if (standalone) return undefined;
    let active = true;
    void getMyRating()
      .then((rating) => {
        if (active) setDuelRating(rating);
      })
      .catch(() => {
        if (active) setDuelRating(null);
      });
    return () => {
      active = false;
    };
  }, [standalone, net.ratingUpdate]);

  const closeSummary = useCallback((summary: PostMatchSummary) => {
    dismissedSummaryAt.current = Math.max(dismissedSummaryAt.current, summary.timestamp);
    setPostMatchSummary(null);
    void dismissMatchSummary();
  }, []);

  useEffect(() => {
    // Ranked is a node relaying its account's token; a guest has neither.
    if (standalone) return undefined;
    let active = true;
    // Once, not on a poll: the server's bundled map list changes on a deploy, and
    // a menu that re-asked every few seconds would be spending a round trip to
    // hear the same three names.
    void getRankedInfo()
      .then((info) => {
        if (!active) return;
        setRankedMaps(info.maps);
        setDuelMap(info.duelMap);
      })
      .catch(() => {
        // Unreachable: Ranked greys out, which is the honest signal — better than
        // a button that fails at the socket after the map has loaded.
      });
    return () => {
      active = false;
    };
  }, [standalone]);

  /**
   * Park the pane's render loop for the duration of a native match.
   *
   * The frame callback already declined to *draw* while the native client was
   * up, but it kept re-arming itself, so a webview compositor woke at display
   * rate on the same GPU the game wants exclusively. Parking schedules nothing
   * at all. The scene is not torn down — `resume` is one frame, and the map is
   * back the instant the native window exits, which was the reason the loop was
   * left running in the first place.
   *
   * Keyed on `nativeRunning` rather than done inside `launchNative`, because the
   * flag is also cleared by the status poll below (the process exiting on its
   * own) and by the companion's Exit button — three call sites, one effect.
   */
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    if (nativeRunning) scene.suspend();
    else scene.resume();
    // On unmount the scene effect's own cleanup cancels the frame, so there is
    // nothing to undo here: resuming a loop that is being torn down would only
    // schedule one more callback into a disposed renderer.
  }, [nativeRunning]);

  useEffect(() => {
    // Both halves of this poll are a node's: the native process it spawned and
    // the debrief it filed. Without one it is a pair of 404s every 1.5s, forever.
    if (standalone) return undefined;
    let active = true;
    // Everything the server is already holding counts as seen — see
    // `dismissedSummaryAt`. A failure leaves the pane unbaselined and the poll
    // parked, which is the safe direction: no card at all beats somebody else's.
    void getLatestMatchSummary()
      .then((sum) => {
        if (!active) return;
        dismissedSummaryAt.current = sum?.timestamp ?? 0;
        summaryBaselined.current = true;
      })
      .catch(() => {
        if (active) summaryBaselined.current = true;
      });
    const interval = setInterval(async () => {
      try {
        const [proc, sum] = await Promise.all([getProcessStatus(), getLatestMatchSummary()]);
        if (!active) return;
        // **The launch message belongs to a process that is running.** It used to
        // be set once and never cleared, so "Launched native FPS client (PID:
        // 55508)" sat under the Play buttons for the rest of the session — long
        // after that pid had exited, in green, next to buttons that would launch
        // a different one. The poll already knows the process is gone; this is
        // it acting on that.
        if (wasRunning.current && !proc.running) setNativeStatus(null);
        wasRunning.current = proc.running;
        setNativeRunning(proc.running);
        setNativePid(proc.pid);
        if (!sum) {
          // Cleared server-side — by this pane, another one, or a restart.
          setPostMatchSummary(null);
          return;
        }
        // Gated on the *summary* half only, not on the whole poll: the native
        // process status above has nothing to do with the debrief and should
        // keep updating while the baseline request is in flight.
        if (!summaryBaselined.current) return;
        if (!proc.running && sum.timestamp > dismissedSummaryAt.current) {
          setPostMatchSummary(sum);
        }
      } catch {
        // ignore background poll failures
      }
    }, 1500);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [standalone]);

  // Mutable simulation state, kept out of React: this updates every frame and
  // re-rendering the component 60 times a second would be absurd.
  const worldRef = useRef<World | null>(null);
  const world3dRef = useRef<World3D | null>(null);
  /**
   * The interpolated rows the last frame drew, for the radar.
   *
   * A ref rather than state: these change sixty times a second and the radar is
   * a canvas, so pushing them through React would re-render the whole pane for a
   * blip that moved two pixels. The radar's effect re-runs on `hud` — which does
   * update per frame — and reads the newest rows from here.
   */
  const remoteRowsRef = useRef<PlayerRow[]>([]);
  const playerRef = useRef<PlayerState>(createPlayer(0, 0, 0));
  /** Held *actions*, not codes: the key handler resolves the binding once, and the
   * frame loop then never has to know which key produced a movement. */
  const keysRef = useRef<Set<GameAction>>(new Set());
  const noclipRef = useRef(false);
  const checkpointRef = useRef<{
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
  } | null>(null);
  const completedStagesRef = useRef<Set<string>>(new Set());
  const stageToastRef = useRef<{ stage: JumpStage; ttl: number } | null>(null);
  const [jumpHud, setJumpHud] = useState<{
    speed: number;
    chainWindow: number;
    lastJumpDist: number | null;
    lastJumpGain: number;
    technique: string | null;
    hasCheckpoint: boolean;
    keys: { w: boolean; a: boolean; s: boolean; d: boolean; jmp: boolean; ctl: boolean };
    isJumpMap: boolean;
    stage: JumpStage | null;
    clearedCount: number;
    toastStage: JumpStage | null;
  } | null>(null);
  /** Crouch is its own ref rather than an entry in `keysRef`, because in toggle
   * mode it outlives the keypress that set it. */
  const crouchRef = useRef(false);
  /** Distance covered since our own last footstep sound. */
  const strideRef = useRef(0);
  const sceneRef = useRef<SceneHandle | null>(null);
  const sessionRef = useRef<MatchSession | null>(null);
  /** The pane's frame, GPU and network numbers, for the NetGraph and `bench`. */
  const perfProbeRef = useRef<PerfProbe | null>(null);
  /** A `bench` in flight: the frame loop flies the camera and feeds it. */
  const benchRef = useRef<{ run: BenchRun; done: (r: BenchResult) => void } | null>(null);
  const mapNameRef = useRef(mapName);
  mapNameRef.current = mapName;
  // The map that is on screen: set once its prewarm has let the loading screen
  // go, cleared when a new load starts. `mapName` changes the moment a load
  // starts, so a bench keyed on it alone flew a map that was still hidden and
  // timed its reveal.
  const shownMapRef = useRef<string | null>(null);
  // `bench [map]` in the console and `window.__hassaultBench(map)` for scripted
  // runs: fly the shared camera path (`bench.ts`) over the loaded map and report
  // frame, CPU and GPU percentiles. It flies the map that is loaded rather than
  // loading one, so a number is never polluted by a load in the middle of it.
  useEffect(() => {
    const run = (requested?: string): Promise<BenchResult> => {
      const current = mapNameRef.current;
      const map = requested || current;
      if (!map) return Promise.reject(new Error('no map is loaded'));
      if (map !== current) {
        return Promise.reject(
          new Error(`bench flies the loaded map (${current || 'none'}); load ${map} first`),
        );
      }
      if (shownMapRef.current !== map) return Promise.reject(new Error(`${map} is still loading`));
      if (!perfProbeRef.current) return Promise.reject(new Error('the renderer is not running'));
      const path = benchPath(map);
      if (!path) return Promise.reject(new Error(`no bench path for ${map}`));
      if (benchRef.current) return Promise.reject(new Error('a bench is already running'));
      return new Promise<BenchResult>((resolve) => {
        benchRef.current = {
          run: new BenchRun(map, path, graphicsChoiceRef.current),
          done: resolve,
        };
      });
    };
    const w = window as unknown as { __hassaultBench?: typeof run };
    w.__hassaultBench = run;
    const applyTeleport = (x: number, y: number, z: number, yaw?: number, pitch?: number) => {
      const p = playerRef.current;
      p.x = x;
      p.y = y;
      p.z = z;
      p.velX = 0;
      p.velY = 0;
      p.velZ = 0;
      if (yaw !== undefined) p.yaw = yaw;
      if (pitch !== undefined) p.pitch = pitch;
      if (
        sessionRef.current?.state.status === 'joined' &&
        sessionRef.current?.state.roomSettings?.practice
      ) {
        sessionRef.current.sendConsole(
          `player.teleport(${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`,
        );
      }
    };
    const unhookCp = consoleExecutor.setCheckpointHandler((action) => {
      const p = playerRef.current;
      const canTp =
        sessionRef.current?.state.status !== 'joined' ||
        Boolean(sessionRef.current?.state.roomSettings?.practice) ||
        mapNameRef.current === 'hd_jump';
      if (action === 'save') {
        checkpointRef.current = { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch };
        return {
          ok: true,
          command: 'cp',
          output: [`saved checkpoint (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`],
          affected_cvars: {},
        };
      }
      if (!canTp) {
        return {
          ok: false,
          command: typeof action === 'string' ? 'tp' : 'stage',
          output: [],
          error: 'requires offline or practice mode',
          affected_cvars: {},
        };
      }
      if (typeof action === 'object' && 'warp' in action) {
        if (mapNameRef.current !== 'hd_jump') {
          return {
            ok: false,
            command: `stage ${action.warp}`,
            output: [],
            error: 'stage warps are only available on hd_jump',
            affected_cvars: {},
          };
        }
        const target = findStageWarp(action.warp);
        if (!target) {
          return {
            ok: false,
            command: `stage ${action.warp}`,
            output: [],
            error: `unknown stage '${action.warp}' (try: hub, 1..8)`,
            affected_cvars: {},
          };
        }
        applyTeleport(target.x, target.y, target.z, (target.yaw * Math.PI) / 180, 0);
        return {
          ok: true,
          command: `stage ${action.warp}`,
          output: [`warped to ${target.label}`],
          affected_cvars: {},
        };
      }
      const cp = checkpointRef.current;
      if (!cp) {
        return {
          ok: false,
          command: 'tp',
          output: [],
          error: 'no checkpoint saved (press [ or type cp)',
          affected_cvars: {},
        };
      }
      applyTeleport(cp.x, cp.y, cp.z, cp.yaw, cp.pitch);
      return {
        ok: true,
        command: 'tp',
        output: ['teleported to checkpoint'],
        affected_cvars: {},
      };
    });
    const unhook = consoleExecutor.setBenchHandler(async (map) => {
      try {
        const r = await run(map);
        const gpu = r.gpuP50 == null ? 'gpu n/a' : `gpu p50 ${r.gpuP50} / p99 ${r.gpuP99} ms`;
        return {
          ok: true,
          command: '',
          output: [
            `[bench] ${r.map} (${r.tier}): ${r.frames} frames over ${r.seconds}s, ${r.fps} fps`,
            `[bench] frame p50 ${r.p50} / p95 ${r.p95} / p99 ${r.p99} / max ${r.max} ms`,
            `[bench] cpu p50 ${r.cpuP50} / p99 ${r.cpuP99} ms · ${gpu}`,
            `[bench] draw calls max ${r.drawCallsMax} (mean ${r.drawCallsMean}) · ${Math.round(r.trianglesMax / 1000)}k tris max`,
            ...r.framings.map((f) => `[bench]   ${f.label}: p50 ${f.p50} / p99 ${f.p99} ms`),
          ],
          affected_cvars: {},
          result_data: JSON.stringify(r),
        };
      } catch (e) {
        return {
          ok: false,
          command: '',
          output: [],
          error: e instanceof Error ? e.message : String(e),
          affected_cvars: {},
        };
      }
    });
    return () => {
      unhookCp();
      unhook();
      if (w.__hassaultBench === run) delete w.__hassaultBench;
    };
  }, []);
  const shotsRef = useRef<ShotController | null>(null);
  /** Grenade selection and the throw edge. See `utility.ts`. */
  const nadesRef = useRef<GrenadeController | null>(null);
  /** Offline stand-in for everything a match server would own. See `training.ts`. */
  const rangeRef = useRef<TrainingRange | null>(null);
  /** Last pushed training state, so the frame loop can tell what changed. */
  const localYouRef = useRef<SelfState | null>(null);
  /** Read by the view model, which runs in the same loop and cannot await React. */
  const localReloadingRef = useRef(false);
  /**
   * Whether a grenade was in hand on the previous frame.
   *
   * An edge, not a level: `setBlocked` and `holster` are both things to do *on
   * the change*, and calling `holster` every frame would restart the stow
   * animation sixty times a second and leave the weapon permanently down.
   */
  const nadeHeldRef = useRef(false);
  /**
   * The served throw constants, or `null` while they are in flight or absent.
   *
   * `null` draws no arc at all rather than integrating with zeros — which would
   * be a straight line into the floor, i.e. an aiming aid that is confidently
   * wrong. A peer's node too old to serve `/throw` is a real case.
   */
  const throwPhysicsRef = useRef<ThrowPhysics | null>(null);
  /** Last zoom step pushed to React, so the loop only pushes transitions. */
  const scopedRef = useRef(0);
  const audioRef = useRef<GameAudio | null>(null);
  // The flashbang's white and afterimage. A ref, not state: the render loop
  // moves it every frame and a re-render per frame would cost more than the frame.
  const flashLayer = useRef(new FlashLayer()).current;
  const [flashAssist, setFlashAssist] = useState<FlashAssist | null>(null);
  /** Bots the main menu asked for, waiting for the room to exist. `add_bot` needs a
   * room id, and the room is only ours once the welcome lands. */
  const pendingBotsRef = useRef<{ count: number; skill: string } | null>(null);
  if (sessionRef.current === null) sessionRef.current = paneMatch ?? new MatchSession();
  // The loadout rides the session, which re-sends it on every welcome.
  useEffect(() => {
    sessionRef.current?.setLoadout(loadoutChoice ? { ...loadoutChoice } : null);
  }, [loadoutChoice]);
  if (shotsRef.current === null) shotsRef.current = new ShotController();
  if (nadesRef.current === null) nadesRef.current = new GrenadeController();
  if (rangeRef.current === null) rangeRef.current = new TrainingRange();
  if (audioRef.current === null) audioRef.current = new GameAudio();
  const cameraShakeRef = useRef<CameraShake | null>(null);
  if (cameraShakeRef.current === null) {
    cameraShakeRef.current = new CameraShake();
    cameraShakeRef.current.setReducedMotion(prefersReducedMotion());
  }
  const spectateIdxRef = useRef(0);
  const spectatedPeerKeyRef = useRef('');
  const [spectatedPeer, setSpectatedPeer] = useState<{
    row: PlayerRow;
    weapon: WeaponSpec | undefined;
  } | null>(null);
  const effectsRef = useRef<EffectsPool | null>(null);
  const lastHeldWeaponRef = useRef<string>('');

  // Tactical Ping & Callouts
  const [showCalloutWheel, setShowCalloutWheel] = useState(false);
  const [calloutSelected, setCalloutSelected] = useState<PingKind>('spotted');
  const showCalloutWheelRef = useRef(false);
  showCalloutWheelRef.current = showCalloutWheel;
  const calloutSelectedRef = useRef<PingKind>('spotted');
  calloutSelectedRef.current = calloutSelected;
  const pingHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingDeltaRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pendingPingRef = useRef<PingIntent | undefined>(undefined);
  const knownPingIdsRef = useRef<Set<string>>(new Set());

  // The frame loop is built once and never re-created, so anything it needs to
  // read per-frame from React state has to arrive by ref.
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const hadPointerLockRef = useRef(false);
  // Same for the input handlers, which are installed once: a rebind or a new
  // sensitivity has to reach them without tearing down pointer lock to do it.
  const sensitivityRef = useRef(sensitivity);
  /** The zoom the view is at: the replay's recorder while one is watched, else ours. */
  function viewMagnification(): number {
    return replayViewRef.current?.zoom ?? shotsRef.current?.magnification() ?? 1;
  }
  // Divided by the same magnification the FOV is, so a given mouse movement
  // sweeps the same *distance on screen* whatever the zoom. Without this, 4×
  // multiplies every twitch by four and the scope is unusable at exactly the
  // range it exists for. Recomputed on render, and a zoom change is a render.
  sensitivityRef.current = sensitivity / viewMagnification();
  const codesRef = useRef(codes);
  codesRef.current = codes;
  const crouchToggleRef = useRef(crouchToggle);
  crouchToggleRef.current = crouchToggle;
  // By ref like the rest: the frame loop is built once and cannot read React
  // state, and a toggle has to reach it without tearing the scene down.
  const roomAids = net.status === 'joined' ? net.roomSettings : null;
  const showHitboxes = roomAids
    ? roomAids.show_hitboxes === true
    : localAids.hitboxes || (!standalone && hitboxSetting);
  const grenadeArc = roomAids
    ? roomAids.grenade_trajectory === true
    : localAids.arc || (!standalone && arcSetting);
  const showHitboxesRef = useRef(showHitboxes);
  showHitboxesRef.current = showHitboxes;
  const showCeiling = Boolean(localAids.ceiling);
  const showCeilingRef = useRef(showCeiling);
  showCeilingRef.current = showCeiling;
  const grenadeArcRef = useRef(grenadeArc);
  grenadeArcRef.current = grenadeArc;
  const inPractice = roomAids?.practice === true;
  const showLineups = roomAids ? roomAids.show_lineup_guides === true : Boolean(localAids.arc);
  const showLineupsRef = useRef(showLineups);
  showLineupsRef.current = showLineups;
  const [lineups, setLineups] = useState<LineupSpec[]>([]);
  const lineupsRef = useRef<LineupSpec[]>([]);
  lineupsRef.current = lineups;
  const lineupsDirtyRef = useRef(false);
  const [activeLineup, setActiveLineup] = useState<ActiveLineupMatch | null>(null);
  const activeLineupIdRef = useRef('');
  const [pipActive, setPipActive] = useState(false);
  const pipActiveRef = useRef(false);
  const predictedLandRef = useRef<[number, number, number] | null>(null);

  // `server.show_hitboxes` / `server.grenade_trajectory` typed into the console.
  // In a server room the host asks the server and everyone gets the answer; in
  // Training or our own node's match it is ours to set here; in someone else's
  // node match it is theirs, and their console's.
  useEffect(() => {
    const ROOM_KEYS: Record<string, string> = {
      'server.show_hitboxes': 'show_hitboxes',
      'server.grenade_trajectory': 'grenade_trajectory',
      'server.show_lineup_guides': 'show_lineup_guides',
    };
    const reply = (ok: boolean, text: string, value?: boolean) => ({
      ok,
      command: '',
      output: ok ? [text] : [],
      error: ok ? undefined : text,
      affected_cvars: {},
      result_data: value,
    });
    return consoleExecutor.setRoomHandler(async (name, raw) => {
      const key = ROOM_KEYS[name];
      const session = sessionRef.current;
      const st = session?.state;
      const inServerRoom = st?.status === 'joined' && st.roomSettings != null;
      if (raw === undefined) {
        const value = inServerRoom
          ? st!.roomSettings![key!] === true
          : consoleRegistry.getBool(name);
        return reply(
          true,
          `"${name}" is "${value}"${inServerRoom ? ' (set by the room host)' : ''}`,
          value,
        );
      }
      const on = ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
      if (!key) return reply(false, `${name} is not a room setting`);
      if (inServerRoom && session && st) {
        if (st.playerId !== st.hostId) {
          return reply(false, "Only the room's host can change that.");
        }
        session.setRoomSetting(key, on);
        // The answer comes back over the socket; wait briefly for it so the
        // console prints the server's word, not ours.
        for (let i = 0; i < 30; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          if (session.state.roomNotice) return reply(false, session.state.roomNotice);
          if (session.state.roomSettings?.[key] === on) {
            return reply(true, `${name} = ${on} (for everyone in the room)`, on);
          }
        }
        return reply(false, 'The server did not answer. Try again.');
      }
      if (st?.status === 'joined' && st.host !== '') {
        return reply(false, "This match is on another player's node; its host decides.");
      }
      consoleRegistry.set(name, on);
      return reply(true, `${name} = ${on}`, on);
    });
  }, []);
  /** Pointer-lock state as the *handlers* see it: `document.pointerLockElement`
   * has already been cleared by the time an Escape that released it reaches us. */
  const lockedRef = useRef(false);
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuOpen;
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);

  // Resolved when the scene exists. Replaces polling for `sceneRef.current`: the
  // map load and the renderer load are genuinely concurrent, and awaiting is both
  // exact and instant, where a retry loop was neither.
  const sceneReadyRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  if (sceneReadyRef.current === null) {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    sceneReadyRef.current = { promise, resolve };
  }

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    session.onChange = setNet;
    // Whatever changed between the first render and now, while nothing listened.
    setNet(session.snapshot());
    // Invitations may have arrived while this pane was closed, so ask rather
    // than only listening.
    session.refreshInvites();
    // Same for a lobby: it lives on the server and outlives this pane.
    session.refreshLobby();
    return () => {
      // Detach, never disconnect, when the pane owns the session: this is a tab
      // switch, not a close. `disposePaneMatch` is the close.
      if (paneMatch) session.onChange = () => {};
      else session.disconnect();
    };
    // `paneMatch` is fixed for the life of the pane.
  }, []);

  /** Re-read who we are. Called on mount and after every sign-in or rename. */
  const refreshAccount = useCallback(async (fromServer = false): Promise<SessionInfo> => {
    const info = await getSession(fromServer);
    setAccount(info);
    return info;
  }, []);

  useEffect(() => {
    // A failure here is signed-out, not an error banner: the sign-in screen is
    // already the right answer, and a backend that can't say is not signed in.
    // Standalone, identity is the guest callsign (`effectiveAccount`); there is
    // no node account to read.
    if (standalone) return;
    void refreshAccount().catch(() => setAccount(SIGNED_OUT_ACCOUNT));
  }, [refreshAccount, standalone]);

  // Volume reaches the synth without touching the render loop; at zero it never
  // even builds an AudioContext.
  useEffect(() => {
    audioRef.current?.setVolume(volume);
  }, [volume]);

  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.dispose();
  }, []);

  // Field of view. Applied through the scene handle rather than at construction,
  // because it is a setting and can change while a match is running. The scene may
  // not exist on the first pass — the renderer loads lazily — so this re-runs when
  // it arrives.
  useEffect(() => {
    // Divided by the magnification, which *is* the zoom: a scope narrows the
    // field of view, it does not enlarge anything. `scoped` is in the deps
    // because the magnification is read off the controller, which React does not
    // otherwise watch.
    sceneRef.current?.setFov(fov / viewMagnification());
  }, [fov, scoped, progress.renderer]);

  // The agents on offer. A failure is none offered: everyone wears the team
  // default, which is what an older backend means anyway.
  useEffect(() => {
    let cancelled = false;
    void listAgents()
      .then((list) => {
        if (!cancelled) setAgents(list);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The drills this map offers. A failure is an empty list: Train still works
  // as the free range, which is all a backend older than the route can give.
  useEffect(() => {
    let cancelled = false;
    setDrillsReady(false);
    void listDrills(mapName)
      .then((list) => {
        if (cancelled) return;
        setDrills(list);
        setDrillsReady(true);
        // Start defaults to moving targets: this map's first drill that is not
        // the still-target one, else the any-map strafe. Free practice is the
        // range's still dummies, which is what entering it already gives you.
        const moving =
          list.find((d) => d.map && d.pattern !== 'static') ??
          list.find((d) => d.pattern !== 'static');
        setRangeDrill((was) => (list.some((d) => d.id === was) ? was : (moving?.id ?? '')));
      })
      .catch(() => {
        if (cancelled) return;
        setDrills([]);
        setDrillsReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [mapName]);

  // The loadout, fetched rather than hardcoded: the client needs each weapon's
  // fire interval so it does not send input the server would only discard, and a
  // second copy of those numbers here is a drift trap.
  useEffect(() => {
    let cancelled = false;
    void listWeapons()
      .then((specs) => {
        if (cancelled) return;
        setLoadoutError(specs.length === 0 ? 'The server returned an empty loadout.' : '');
        setWeapons(specs);
        setWeaponTable(specs);
        shotsRef.current?.setWeapons(specs, Math.min(2, specs.length - 1));
        rangeRef.current?.setWeapons(specs, Math.min(2, specs.length - 1));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Surfaced rather than swallowed. The overwhelmingly likely cause is a
        // backend older than the weapons route, which 404s here and then shows
        // up as a game where the trigger does nothing — a symptom that points
        // nowhere near its cause unless something says this happened.
        setLoadoutError(err instanceof Error ? err.message : String(err));
      });
    // The item table, for the same reason the loadout is fetched: Train resolves
    // its own ammunition pickups, and a copy of `respawn`/`mags`/`radius` here
    // would be a range whose items behave differently from a match's. A failure
    // is not surfaced — unlike an empty loadout, which leaves the trigger doing
    // nothing, an absent item table simply means no items on the range.
    void getItems()
      .then((table) => {
        if (cancelled) return;
        setItemTable(table);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  // The grenades, fetched for the same reason the weapons are: the HUD shows a
  // carry count and the renderer draws a cloud at the served radius, and a
  // hardcoded copy of either is a smoke drawn a different size from the one
  // actually blocking sight on the server.
  useEffect(() => {
    let cancelled = false;
    void listTacticals()
      .then((specs) => {
        if (cancelled) return;
        setTacticals(specs);
        nadesRef.current?.setSpecs(specs);
        // The wire carries a *slot index*, so the served order is load-bearing:
        // a reordering on the server would silently turn every smoke key into an
        // HE. Checked rather than trusted, because the failure is invisible.
        const drifted = NADE_ACTIONS.filter(
          (entry, i) => specs[i] !== undefined && specs[i].id !== entry.id,
        );
        if (drifted.length > 0) {
          console.warn(
            '[hassault] grenade slots disagree with the server:',
            specs.map((spec) => spec.id).join(','),
            'expected',
            NADE_ACTIONS.map((n) => n.id).join(','),
          );
        }
      })
      .catch(() => {
        // Deliberately quiet, unlike the loadout: a backend older than this
        // route leaves you with no grenades, which is a smaller game rather than
        // a broken one — the trigger still works.
        if (!cancelled) setTacticals([]);
      });
    // The constants a throw is integrated with, on a route of their own — see
    // `ThrowPhysics` for why they are not a field on `/tacticals`. Failure
    // leaves the ref `null`, which draws no arc rather than a straight line into
    // the floor: an aiming aid that is confidently wrong is worse than none.
    void getThrowPhysics()
      .then((physics) => {
        if (!cancelled) throwPhysicsRef.current = physics;
      })
      .catch(() => {
        // A node too old to serve it. Quiet for the same reason as above.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    nadesRef.current?.setInfiniteNades(Boolean(roomAids?.infinite_nades));
  }, [roomAids?.infinite_nades]);

  useEffect(() => {
    if (!mapName) {
      setLineups([]);
      lineupsDirtyRef.current = true;
      return undefined;
    }
    let cancelled = false;
    void fetchMapLineups(mapName)
      .then((rows) => {
        if (!cancelled) {
          setLineups(rows);
          lineupsDirtyRef.current = true;
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLineups([]);
          lineupsDirtyRef.current = true;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mapName]);

  // Who could be invited. Refreshed on a timer because presence changes without
  // anything in this pane happening — a friend closing their laptop is not an
  // event we would otherwise hear about.
  useEffect(() => {
    // The roster is the node's; a standalone guest shares a link instead.
    if (standalone) return undefined;
    let cancelled = false;
    const load = () => {
      void listInvitees()
        .then((list) => {
          if (!cancelled) setInvitees(list);
        })
        .catch(() => {
          /* the roster is optional here; an empty invite list is a fine answer */
        });
    };
    load();
    const timer = window.setInterval(load, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [standalone]);

  // Bots the menu asked for, sent once the room is actually ours. Keyed off the
  // room id rather than the status, so a *new* room gets its own bots and rejoining
  // the same one does not silently double them.
  useEffect(() => {
    const wanted = pendingBotsRef.current;
    if (!wanted || net.status !== 'joined' || net.host) return;
    pendingBotsRef.current = null;
    sessionRef.current?.addBots(wanted.count, wanted.skill);
  }, [net.status, net.room, net.host]);

  // Hit feedback. Driven off the authoritative `you`, not off pulling the
  // trigger: a hitmarker that appears because you fired is a lie.
  const lastHpRef = useRef(100);
  const [, forceTick] = useState(0);
  const headHitRef = useRef<boolean>(false);
  const dinkHitRef = useRef<boolean>(false);
  // Which way the shots that hurt us came from (`you.hurt`), for the arrows
  // around the crosshair.
  const [damageFrom, setDamageFrom] = useState<readonly DamageArrow[]>([]);

  useEffect(() => {
    const you = net.you;
    if (!you) return;
    const hit = you.hits.length > 0;
    const killed = you.hits.some((h) => h.killed);
    const headHit = you.hits.find((h) => h.head);
    const isDink = Boolean(headHit && (headHit.dink || headHit.armour));
    headHitRef.current = Boolean(headHit);
    dinkHitRef.current = isDink;
    if (headHit) {
      if (isDink) {
        audioRef.current?.own('helmet_dink', 0.95);
      } else {
        audioRef.current?.own('flesh_headshot', 0.85);
      }
    }
    // Distinct audio cue for wallbang penetration kills — the muffled thud
    // confirms you damaged through geometry, which is tactical information.
    if (you.hits.some((h) => h.wallbang)) {
      audioRef.current?.own('impact_wallbang', 0.75);
    }
    if (killed) {
      // The confirmation chord, once per snapshot however many markers carry
      // the kill: a shotgun kill is eight of them, and eight chords is not
      // louder so much as broken. Native's `confirm_kill` makes the same call.
      audioRef.current?.own('kill', 0.7);
    }
    // `pushHurt` hands back the same array when nothing arrived or expired, so
    // a snapshot without damage does not re-render the pane.
    setDamageFrom((prev) => pushHurt(prev, you.hurt, Date.now()));
    const hurtAmount = (you.hurt ?? []).reduce((sum, h) => sum + h.amount, 0);
    const aimPunchRad = you.aimPunch ?? 0;
    if (hurtAmount > 0 || aimPunchRad > 0) {
      cameraShakeRef.current?.addDamage(hurtAmount, aimPunchRad);
    }
    const hurt = you.hp < lastHpRef.current;
    lastHpRef.current = you.hp;
    // Only on an actual event: this effect runs on every emitted snapshot, and
    // setting state unconditionally would re-render the pane for nothing.
    if (!hit && !killed && !hurt) return;
    const at = Date.now();
    setFlash((f) => ({
      hit: hit ? at : f.hit,
      killed: killed ? at : f.killed,
      hurt: hurt ? at : f.hurt,
    }));
  }, [net.you]);

  // The flashbang: the server's numbers seed the layer every snapshot (and a
  // flash that just landed rings and takes the afterimage); the render loop
  // runs it down between them.
  useEffect(() => {
    const you = net.you;
    if (!you) return;
    flashLayer.seed(you, audioRef.current);
    const assists = you.flashAssists;
    if (!assists || assists.length === 0) return;
    const sum = assists.reduce(
      (acc, a) => ({
        enemies: acc.enemies + a.enemies,
        allies: acc.allies + a.allies,
        longest: Math.max(acc.longest, a.longest),
      }),
      { enemies: 0, allies: 0, longest: 0 },
    );
    setFlashAssist({ ...sum, at: Date.now() });
  }, [net.you, flashLayer]);
  useEffect(() => {
    if (!flashAssist) return;
    const done = setTimeout(() => setFlashAssist(null), 2700);
    return () => clearTimeout(done);
  }, [flashAssist]);

  // Multikill fanfare audio stingers for round clutch moments (Double, Triple, Quad, Ace!)
  const lastRoundKillsCountRef = useRef(0);
  useEffect(() => {
    const count = net.roundKills.length;
    if (count > lastRoundKillsCountRef.current) {
      if (count === 2) audioRef.current?.own('multikill_double', 0.9);
      else if (count === 3) audioRef.current?.own('multikill_triple', 0.95);
      else if (count === 4) audioRef.current?.own('multikill_quad', 1.0);
      else if (count >= 5) audioRef.current?.own('multikill_ace', 1.0);
    }
    lastRoundKillsCountRef.current = count;
  }, [net.roundKills]);

  // Objective feedback and clutch/defuse fanfares
  const lastObjectiveIdRef = useRef<number>(0);
  useEffect(() => {
    const obj = net.objective;
    if (!obj || obj.id === lastObjectiveIdRef.current) return;
    lastObjectiveIdRef.current = obj.id;

    if (obj.text.includes('NINJA DEFUSE')) {
      audioRef.current?.clutchFanfare(true);
    } else if (obj.text.includes('CLUTCH DEFUSE') || obj.text.includes('BOMB DEFUSED')) {
      audioRef.current?.clutchFanfare(false);
    } else if (obj.text.includes('DEFUSAL KIT')) {
      audioRef.current?.own('pickup', 0.8);
    }
  }, [net.objective]);

  // Tactical reload multi-phase audio tracking
  const reloadStageRef = useRef<{ wasReloading: boolean; magInFired: boolean; boltFired: boolean }>(
    {
      wasReloading: false,
      magInFired: false,
      boltFired: false,
    },
  );

  // Pickup feedback: the line that says what you just ran over, and its sound.
  //
  // Driven off `you.picked`, which the server drains: an item is reported once,
  // and the amounts in it are the ones that actually applied — a health pack
  // taken at 90 says "+10 hp", not "+25". The sound is synthesised locally
  // rather than waiting for the server to echo it back, exactly like our own
  // footsteps: a pickup noise arriving 50 ms after the pickup sounds like
  // somebody else's.
  const [picked, setPicked] = useState<{ at: number; text: string }[]>([]);
  useEffect(() => {
    const items = net.you?.picked;
    if (!items || items.length === 0) return;
    const at = Date.now();
    audioRef.current?.own('pickup', 0.6);
    setPicked((prev) => [
      ...prev.filter((p) => at - p.at < PICKUP_TTL_MS),
      ...items.map((item) => ({ at, text: describePickup(item) })),
    ]);
  }, [net.you]);

  // Same wall-clock problem the hit flashes have: nothing re-renders when a
  // pickup line simply gets old.
  useEffect(() => {
    if (picked.length === 0) return;
    const remaining = picked[picked.length - 1].at + PICKUP_TTL_MS + 20 - Date.now();
    if (remaining <= 0) {
      setPicked([]);
      return;
    }
    const timer = window.setTimeout(() => setPicked((p) => p.slice(0, 0)), remaining);
    return () => window.clearTimeout(timer);
  }, [picked]);

  // The arrows fade on a CSS animation, but they still have to leave the list
  // when it ends, or a quiet stretch keeps an invisible one mounted until the
  // next snapshot that carries damage.
  useEffect(() => {
    if (damageFrom.length === 0) return;
    const newest = damageFrom[damageFrom.length - 1].at;
    const remaining = newest + DAMAGE_ARROW_LIFE_MS + 20 - Date.now();
    const timer = window.setTimeout(
      () => setDamageFrom((prev) => pushHurt(prev, undefined, Date.now())),
      Math.max(0, remaining),
    );
    return () => window.clearTimeout(timer);
  }, [damageFrom]);

  // Flashes expire by wall clock, so something has to re-render when they do —
  // otherwise the crosshair keeps its hitmarker until the next snapshot that
  // happens to change something else.
  useEffect(() => {
    const newest = Math.max(flash.hit, flash.killed, flash.hurt);
    const remaining = newest + FLASH_MS * 2 + 20 - Date.now();
    if (newest === 0 || remaining <= 0) return;
    const timer = window.setTimeout(() => forceTick((n) => n + 1), remaining);
    return () => window.clearTimeout(timer);
  }, [flash]);

  // ---- discover the install and its maps ------------------------------------------

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const st = await getCatalogStatus();
        if (cancelled) return;
        setStatus(st);
        const list = await listMaps();
        if (cancelled) return;
        setMaps(list);
        setProgress((p) => advance(p, { install: 1 }));
        // Default to a map that ships with the app, so the first thing anyone
        // sees exists on every machine. Falling back to whatever is first keeps
        // the panel usable if the bundled maps somehow failed to build.
        const preferred =
          list.find((m) => m.name === 'hd_assault') ??
          list.find((m) => m.name === 'hd_bank') ??
          list.find((m) => m.name === 'hd_facility') ??
          list.find((m) => m.source === 'bundled') ??
          list[0];
        // Only a *default*: a map already chosen — `initialMap`, or one a join
        // set while this list was in flight — is kept if it exists. Overwriting
        // it unconditionally raced the join, and the loser was the client: it
        // rendered hd_assault while the server simulated the map it had joined.
        if (preferred) {
          setMapName((current) =>
            list.some((m) => m.name === current) ? current : preferred.name,
          );
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Cross-pane workspace bus subscriptions (map load, teleports, cheats, concommands)
  useEffect(() => {
    const pending = takePendingMapLoad();
    if (pending) {
      if (pending.spawn) pendingSpawnRef.current = pending.spawn;
      if (pending.mapName) {
        setMapName(pending.mapName);
        setDeployed(true);
      }
    }

    const unsubMap = onMapLoadRequested((req) => {
      if (req.mapName === mapName) {
        if (req.spawn && playerRef.current) {
          playerRef.current.x = req.spawn.x;
          playerRef.current.y = req.spawn.y;
          playerRef.current.z = req.spawn.z;
          if (req.spawn.yaw != null) playerRef.current.yaw = req.spawn.yaw;
        }
      } else {
        if (req.spawn) pendingSpawnRef.current = req.spawn;
        setMapName(req.mapName);
        setDeployed(true);
      }
    });

    const unsubCvar = consoleRegistry.subscribe((name, val) => {
      if (name === 'player.god') godModeRef.current = Boolean(val);
      if (name === 'player.noclip') noclipRef.current = Boolean(val);
      // The desktop's backend practice macros set `draw.hitboxes`; it stays the
      // node setting there, as it always was.
      if (name === 'draw.hitboxes' && !standalone) void setSetting(SHOW_HITBOXES_KEY, Boolean(val));
      if (name === 'draw.hitboxes' || name === 'server.show_hitboxes') {
        setLocalAids((a) => ({ ...a, hitboxes: Boolean(val) }));
      }
      if (name === 'server.grenade_trajectory') setLocalAids((a) => ({ ...a, arc: Boolean(val) }));
      if (name === 'draw.ceiling' || name === 'draw.skybox') {
        setLocalAids((a) => ({
          ...a,
          ceiling:
            consoleRegistry.getBool('draw.ceiling') || consoleRegistry.getBool('draw.skybox'),
        }));
      }
    });

    const unsubCmd = onConsoleCommand((req) => {
      const parts = req.command.trim().split(/\s+/);
      const cmd = parts[0]?.toLowerCase();
      if (cmd === 'god') {
        const next = !godModeRef.current;
        godModeRef.current = next;
        consoleRegistry.set('player.god', next ? '1' : '0');
      } else if (cmd === 'noclip') {
        const next = !noclipRef.current;
        noclipRef.current = next;
        consoleRegistry.set('player.noclip', next ? '1' : '0');
      } else if (cmd === 'respawn' && playerRef.current && worldRef.current) {
        // The map's own spawn, grounded on the grid as a match grounds it.
        const row = worldRef.current.spawns()[0];
        if (row) {
          const s = spawnAt(worldRef.current, { ...row, yaw: row.yaw ?? null });
          playerRef.current.x = s.x;
          playerRef.current.y = s.y;
          playerRef.current.z = s.z;
        }
      }
    });

    return () => {
      unsubMap();
      unsubCvar();
      unsubCmd();
    };
  }, [mapName]);

  // ---- the three.js scene ---------------------------------------------------------

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    // What the cinematic camera orbits: the loaded map's real extent, filled in
    // by `setMesh`. A sane default so the first frames before any map aren't NaN.
    const bounds = { current: { cx: 64, cz: 64, extent: 64 } };

    void loadThree().then((THREE) => {
      if (disposed || !mountRef.current) return;
      setProgress((p) => advance(p, { renderer: 1 }));

      const scene = new THREE.Scene();
      // The scene itself never moves. Left on, recomposing its matrix every
      // frame marks the world matrix of **every** node below it for an update —
      // 1,557 multiplies a frame on Bank, static map included, which profiled
      // at 15% of the frame's JavaScript. Off, only what moves (and what hangs
      // off something that moves) is recomputed.
      scene.matrixAutoUpdate = false;
      // Slightly blue and slightly lifted off black. Pure `#0d1117` made the fog
      // read as the world dissolving into the panel's background rather than
      // into air, and gave a distant wall nothing to sit against.
      const HORIZON = 0x11161f;
      scene.background = new THREE.Color(HORIZON);
      // Fog hides the far clip plane and, on a 256-cube map, is a big win: it
      // stops the whole world reading as flat untextured colour at distance.
      // Exponential rather than linear — linear fog has a visible start plane
      // that sweeps across walls as you walk toward them, and `Exp2` is what
      // reads as air.
      scene.fog = new THREE.FogExp2(HORIZON, 0.0055);

      const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 600);
      // `antialias` is the one tier knob three only reads here, at creation;
      // `auto` keeps it on, since the tier it resolves to is only known once
      // this context can be asked what GPU it is on.
      const canvasAntialias =
        graphicsOverridesRef.current.antialias ?? graphicsChoiceRef.current !== 'low';
      const renderer = new THREE.WebGLRenderer({
        antialias: canvasAntialias,
        powerPreference: 'high-performance',
      });
      // Bloom and sharpening after the scene, as the native client has them.
      const post = new PostChain(THREE, renderer);
      // The view the avatars are culled against, rebuilt each frame.
      const viewProjection = new THREE.Matrix4();
      const viewFrustum = new THREE.Frustum();
      const hints = {
        devicePixelRatio: window.devicePixelRatio || 1,
        renderer: rendererName(renderer.getContext()),
        cores: navigator.hardwareConcurrency,
      };
      noteDeviceHints(hints);
      let tier: TierSpec = effectiveSpec(
        resolveTier(graphicsChoiceRef.current, hints),
        graphicsOverridesRef.current,
      );
      /** The chain's settings this frame: the bloom only where the tier draws it. */
      const postSettings = () => ({
        bloom: tier.bloom ? postRef.current.bloom : 0,
        sharpen: postRef.current.sharpen,
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, tier.pixelRatio));
      // ACES rather than the default clip: the sun plus a hemisphere light puts
      // lit floors above 1.0, and `NoToneMapping` flattens everything past that
      // into the same white — which is exactly where a bright surface loses the
      // grain the detail texture was added to give it.
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.15;
      // Static geometry and a static sun, so the shadow map is rendered **once
      // per map** rather than once per frame (see `setMesh`). That is the whole
      // reason real shadows are affordable here at all.
      renderer.shadowMap.enabled = true;
      // PCF at every tier; softness is the filter's radius (`softShadows`).
      renderer.shadowMap.type = THREE.PCFShadowMap;
      renderer.shadowMap.autoUpdate = false;
      mountRef.current.appendChild(renderer.domElement);
      renderer.domElement.style.display = 'block';
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      renderer.domElement.style.cursor = 'crosshair';
      // Counted across every pass of a frame (shadow, scene, bloom, sharpen)
      // rather than only the last `render` call: reset by hand once per frame.
      renderer.info.autoReset = false;
      const frameStats = new FrameStats();
      const cpuStats = new FrameStats();
      const gpuTimer = GpuTimer.create(renderer.getContext());
      perfProbeRef.current = {
        frames: frameStats,
        cpu: cpuStats,
        gpuTimed: gpuTimer != null,
        drawCalls: () => renderer.info.render.calls,
        triangles: () => renderer.info.render.triangles,
        net: () => {
          const s = sessionRef.current;
          return s && s.state.status === 'joined' ? s.netStats.view() : null;
        },
        interpDelayMs: () => sessionRef.current?.snapshots.delayMs(performance.now()) ?? null,
      };

      // Hemisphere light alone reads flat; the directional adds enough gradient
      // to tell walls from floors before real textures exist. The colours here
      // are only what the loading screen is lit by: every map re-lights the rig
      // from its served atmosphere in `applyAtmosphere`.
      const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x33302c, 1.55);
      scene.add(hemi);
      const sun = new THREE.DirectionalLight(0xfff2dd, 1.75);
      sun.castShadow = true;
      sun.shadow.mapSize.set(tier.shadowSize, tier.shadowSize);
      // Normal bias, not just a constant one: these surfaces are large flat
      // quads at every angle to the sun, and a constant bias big enough to stop
      // acne on the floors detaches the shadows from the foot of every wall.
      sun.shadow.bias = -0.0004;
      sun.shadow.normalBias = 0.08;
      sun.shadow.radius = tier.softShadows ? SOFT_SHADOW_RADIUS : 1;
      scene.add(sun);
      scene.add(sun.target);
      // A cool fill from behind, at a fraction of the sun's strength. Without
      // it every surface facing away from the sun is lit only by the hemisphere
      // and comes out the same value, which is what makes an unlit wall read as
      // a hole rather than as a wall in shade.
      const fill = new THREE.DirectionalLight(0x9fb6ff, 0.45);
      fill.position.set(-0.5, 0.35, -0.7);
      scene.add(fill);

      // The map's own lamps. A **fixed pool** of the most the High tier draws:
      // the tier's share visible (parked at zero intensity when there is no lamp
      // near enough to fill a slot), the rest hidden. three compiles a light count into
      // every material, so adding or removing lights as the player walks would
      // recompile the world's shaders mid-match. Which lamps fill the pool is
      // re-chosen a few times a second — nearest reach first, as natively.
      const lampPool: import('three').PointLight[] = [];
      for (let i = 0; i < MAX_LIGHTS; i += 1) {
        const lamp = new THREE.PointLight(0xffffff, 0, 1, 2);
        lamp.castShadow = false;
        lamp.visible = i < tier.lights;
        scene.add(lamp);
        lampPool.push(lamp);
      }
      let mapLights: MapLight[] = [];
      let lampClock = 0;
      const placeLamps = (eye: [number, number, number]) => {
        const chosen = nearestLights(mapLights, eye, tier.lights);
        lampPool.forEach((lamp, i) => {
          // Zero intensity is not "off": three shades every *visible* light,
          // whatever its brightness, so a Low tier that only zeroed the pool
          // still paid for all eight (40 fps → 62 on an Intel UHD). Visibility
          // follows the tier's count, which only changes with the tier, so the
          // shader recompile it causes happens there and never mid-walk.
          lamp.visible = i < tier.lights;
          const light = chosen[i];
          if (!light) {
            lamp.intensity = 0;
            return;
          }
          const [x, y, z] = lightPosition(light);
          lamp.position.set(x, y, z);
          lamp.color.setHex(light.color);
          lamp.intensity = candela(light);
          lamp.distance = light.radius;
        });
      };

      // The sky dome, rebuilt per map from its atmosphere. `null` on a sealed
      // cube map, and on the Low tier, where the flat horizon colour stands in.
      let sky: import('three').Mesh | null = null;
      let atmosphere: Atmosphere = CUBE_DEFAULT;
      let skyOpen = false;

      /** Light and surround the scene from a map's served atmosphere. */
      // The served exposure, before the player's brightness multiplies it.
      let baseExposure = 1.15;
      const applyAtmosphere = (a: Atmosphere, open: boolean) => {
        atmosphere = a;
        skyOpen = open;
        hemi.color.setHex(a.hemiSky);
        hemi.groundColor.setHex(a.hemiGround);
        hemi.intensity = a.hemiIntensity;
        sun.color.setHex(a.sunColor);
        sun.intensity = a.sunIntensity;
        fill.color.setHex(a.fillColor);
        fill.intensity = a.fillIntensity;
        const fd = unit(a.fillDir);
        fill.position.set(fd[0], fd[1], fd[2]);
        baseExposure = a.exposure;
        renderer.toneMappingExposure = a.exposure * brightnessRef.current;
        // Open maps show the horizon behind anything the dome does not cover;
        // sealed ones the fog colour, which is what the distance fades into.
        scene.background = new THREE.Color(open ? a.skyHorizon : a.fogColor);
        // The map's own density at every tier: how far you can see is gameplay,
        // not a graphics setting (see graphics.ts).
        scene.fog = new THREE.FogExp2(a.fogColor, a.fogDensity);
        if (sky) {
          scene.remove(sky);
          sky.geometry.dispose();
          (sky.material as import('three').Material).dispose();
          sky = null;
        }
        if (open && tier.sky) {
          sky = createSky(THREE, a);
          scene.add(sky);
        }
      };

      /**
       * Aim the sun along the map's direction, fitted to a sphere around what
       * the map draws (`shadow-fit.ts`, native `shadow.rs` `fit`), and re-bake.
       */
      const aimSun = ({ center, radius }: ShadowSphere) => {
        const d = unit(atmosphere.sunDir);
        const reach = radius * 2;
        sun.position.set(center[0] + d[0] * reach, center[1] + d[1] * reach, center[2] + d[2] * reach);
        sun.target.position.set(center[0], center[1], center[2]);
        sun.target.updateMatrixWorld();
        const cam = sun.shadow.camera;
        cam.left = -radius;
        cam.right = radius;
        cam.top = radius;
        cam.bottom = -radius;
        // Fitted around the map rather than left at 1..far: the depth range is
        // what the shadow's precision is spent on, and a near plane at 1 for a
        // light 170 units away throws most of it away. The sphere is 1 radius
        // either side of the target; 1.4 leaves the margin the bias was tuned
        // with.
        cam.near = Math.max(1, reach - radius * 1.4);
        cam.far = reach + radius * 1.4;
        cam.updateProjectionMatrix();
        // The world is static and so is the sun, so this is the only frame that
        // pays for shadows. `autoUpdate` stays off; anything that moves — the
        // avatars, the weapon in your hands — deliberately does not cast.
        renderer.shadowMap.needsUpdate = true;
      };

      /** Anisotropy on every surface texture of the modelled map, capped by the GPU. */
      const filterSurfaces = (root: import('three').Object3D | null) => {
        if (!root) return;
        const aniso = Math.min(tier.anisotropy, renderer.capabilities.getMaxAnisotropy());
        root.traverse((child) => {
          const m = (child as import('three').Mesh).material as
            | import('three').MeshStandardMaterial
            | import('three').MeshStandardMaterial[]
            | undefined;
          for (const mat of Array.isArray(m) ? m : m ? [m] : []) {
            for (const tex of [mat.map, mat.normalMap, mat.roughnessMap]) {
              if (tex && tex.anisotropy !== aniso) {
                tex.anisotropy = aniso;
                tex.needsUpdate = true;
              }
            }
          }
        });
      };

      let mesh: import('three').Mesh | null = null;
      let world3dGroup: import('three').Group | null = null;

      /**
       * Photographed maps on the modelled map's photo surfaces, once the images
       * arrive. Not on the Low tier, which draws Lambert and has no use for a normal
       * or roughness map; it keeps the generated tiles and never fetches them.
       */
      // Textures that arrive once the map is up (the photo maps, a weapon's
      // model) are uploaded a few milliseconds at a time, rather than all on
      // the first frame that draws them (`pacedUploads`).
      const uploadPaced = pacedUploads(renderer);
      // The upgrade in flight, so `prewarm` can wait for it before the map is shown.
      let photosPending: Promise<unknown> = Promise.resolve();
      const upgradePhotos = () => {
        if (!world3dGroup) return;
        if (tier.lambert || !tier.photos) {
          // Turned off live: the generated tiles go back on, and the images stay
          // cached for when they are turned on again.
          if (restoreGeneratedSurfaces(world3dGroup) > 0) renderer.shadowMap.needsUpdate = true;
          return;
        }
        const aniso = Math.min(tier.anisotropy, renderer.capabilities.getMaxAnisotropy());
        photosPending = upgradePhotoSurfaces(
          THREE,
          world3dGroup,
          aniso,
          undefined,
          uploadPaced,
        ).then((n) => {
          if (n > 0) renderer.shadowMap.needsUpdate = true;
        });
      };
      const detail = createDetailTexture(THREE, renderer.capabilities.getMaxAnisotropy());
      const material = new THREE.MeshLambertMaterial({
        vertexColors: true,
        map: detail,
        // The reciprocal of the tile's neutral value, so a pixel with no grain
        // leaves the surface exactly as `geometry.ts` coloured it. Without this
        // the detail map would darken the entire world by a quarter.
        color: new THREE.Color().setScalar(1 / DETAIL_NEUTRAL),
      });
      // **The single line that makes sun shadows possible in a Cube world.**
      //
      // three defaults `shadowSide` to `BackSide` for a front-sided material, to
      // hide the gap between a shadow and the object casting it. Here that is
      // fatal: a Cube 1 map is a sealed box, every open cell emits a *ceiling*
      // quad facing down, and rendering back faces into the shadow map means the
      // sky lid catches all the light and the entire level sits in shadow. It
      // reads as the lighting simply being broken.
      //
      // Front faces only means a surface casts when it faces the sun. Ceilings
      // face away and drop out; walls and floors cast exactly as they should.
      material.shadowSide = THREE.FrontSide;
      // Patched, not replaced: the build animation runs through the same lit
      // material the finished world uses, so nothing pops when it ends.
      const reveal = installReveal(material);
      const backdrop = createBackdrop(THREE, scene);
      const avatars = new AvatarPool(THREE, scene);
      const effects = new EffectsPool(THREE, scene);
      effects.setDynamicLights(tier.lights > 0);
      effectsRef.current = effects;
      const decals = new DecalPool(THREE, scene);
      const arcLine = new ArcLine(THREE, scene);
      const lineupOverlay = new LineupOverlay(THREE, scene);
      const pipCamera = new THREE.PerspectiveCamera(58, 16 / 10, 0.2, 160);
      // Grenades in the air and the smoke/fire they leave. A renderer only: what
      // it draws is what the snapshot said, never anything it worked out.
      const nadePool = new NadePool(THREE, scene);
      // Items on the floor. Placements come once with the welcome and never
      // move; which of them are currently gone rides in every snapshot.
      const itemPool = new ItemPool(THREE, scene);
      const kitPool = new KitPool(THREE, scene);
      const dropPool = new DropPool(THREE, scene);
      dropPool.setDynamicLights(tier.lights > 0);
      let lastBombBeepTime = 0;
      let lastHeartbeatTime = 0;
      let lastBombState: string | undefined;
      let lastRoundNumber: number | undefined;
      let placedForRoom = '';
      // Whether we were in water last frame, so *entering* can be told from
      // *being in*: only the crossing makes a sound.
      let wasWet = false;
      let wasUnder = false;
      let wasSmoke = 0;
      // The map's water plane and its ladders. Both are static — water is one
      // global height in Cube 1 and a ladder's span never changes — so they are
      // built once from the world and only disposed. An invisible water plane
      // would be the worst kind of bug now that it decides how a body moves.
      let water: ReturnType<typeof createWater> = null;
      let ladders: ReturnType<typeof createLadders> = null;
      // The gun in your hands. Parented to the camera by the constructor, which
      // is also what puts the camera in the scene graph.
      const viewmodel = new WeaponViewModel(THREE, scene, camera);
      // A weapon's model loads when it is first equipped, after the map's
      // prewarm, so it is readied on its own before it replaces the boxes.
      viewmodel.setWarmup((root) =>
        prewarm(
          renderer,
          root,
          camera,
          post.sceneTarget(postSettings(), canvasAntialias),
          scene,
          uploadPaced,
        ),
      );
      // The weapon props are physically-based and metallic, and reflect the
      // hemisphere's own gradient (`createPropEnvironment`) — this exists to
      // stop the gun in your hands rendering as a black silhouette. A modelled
      // map's surfaces take their own map's sky instead (`mapEnvironment`).
      const propEnvironment = createPropEnvironment(THREE, renderer);
      viewmodel.setEnvironment(propEnvironment);
      // The modelled map's image-based light: its own sky above, its ground
      // below (`environment.ts`), rebuilt per map and disposed with it. The
      // native client lights its world from the same function.
      let mapEnvironment: import('three').WebGLRenderTarget | null = null;
      const dropMapEnvironment = () => {
        scene.environment = null;
        mapEnvironment?.dispose();
        mapEnvironment = null;
      };
      if (typeof window !== 'undefined') {
        (window as any).__VM = viewmodel;
        (window as any).__SHOTS = shotsRef.current;
      }

      const setMesh = (world: World, world3d?: World3D | null): number => {
        if (mesh) {
          scene.remove(mesh);
          mesh.geometry.dispose();
          mesh = null;
        }
        if (world3dGroup) {
          scene.remove(world3dGroup);
          world3dGroup = null;
        }
        dropMapEnvironment();
        water?.dispose();
        ladders?.dispose();
        decals.clear();
        decals.setCollision(world3d?.collision ?? null);
        lastRoundNumber = undefined;
        // The map's served light rig, sky, fog and lamps — the same numbers the
        // native window draws. See `atmosphere.ts`.
        mapLights = world.info.lights ?? [];
        const served = resolveAtmosphere(world.info);
        applyAtmosphere(served, !!world3d);
        // Water and ladders belong to the map, not to its format: a modelled
        // map with a water level (facility, junkflea) used to draw none here,
        // while the native client and the physics both had it.
        water = createWater(THREE, scene, world, served);
        ladders = createLadders(THREE, scene, world);

        if (world3d) {
          mapEnvironment = createMapEnvironment(THREE, renderer, served);
          scene.environment = mapEnvironment.texture;
          world3dGroup = world3d.scene;
          world3dGroup.traverse((child) => {
            const m = child as import('three').Mesh;
            if (m.isMesh) {
              m.castShadow =
                m.userData.castShadow !== undefined
                  ? Boolean(m.userData.castShadow)
                  : m.name !== 'World3D_glass';
              m.receiveShadow = true;
            }
          });
          filterSurfaces(world3dGroup);
          setSurfaceQuality(THREE, world3dGroup, tier.lambert, tier.breakup);
          upgradePhotos();
          // The map never moves (a shattered window is hidden, not moved), so
          // its matrices are composed once here rather than every frame. With
          // `scene.matrixAutoUpdate` off (where the scene is made), nothing
          // forces them again.
          world3dGroup.updateMatrixWorld(true);
          world3dGroup.traverse((child) => {
            child.matrixAutoUpdate = false;
          });
          // Hidden until `prewarm` has compiled it: drawn any sooner, the frame
          // that first draws a material waits for its program to link. The
          // map's only caller runs `prewarm` straight after this, which shows it
          // again whatever happens.
          world3dGroup.visible = false;
          scene.add(world3dGroup);

          const cx = world3d.bounds.center[0];
          const cz = world3d.bounds.center[1];
          const extent = world3d.bounds.extent;
          bounds.current = { cx, cz, extent };

          reveal.fit([cx, cz], extent * 1.05, Math.max(extent * 0.6, 1));
          reveal.complete();
          backdrop.fit([cx, cz], extent * 2);
          // The shadow around what is drawn, not around `extent`: that is the
          // playable area, written by hand, and on Junk Flea it was narrower
          // than the map (see `shadow-fit.ts`).
          const drawn = drawnBounds(THREE, world3dGroup);
          aimSun(
            drawn
              ? shadowSphere(drawn.min, drawn.max)
              : { center: [cx, 0, cz], radius: extent * 1.1 },
          );
          return world3d.collision.triangles;
        }

        const data = buildWorldMesh(world);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
        geo.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
        geo.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
        geo.computeBoundingSphere();
        mesh = new THREE.Mesh(geo, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        scene.add(mesh);

        // Frame on the geometry's own bounds, not on `ssize`. A map's grid is
        // mostly empty border — ac_desert's buildings occupy a fraction of its
        // 128 cubes — so orbiting the grid centre at a grid-sized radius puts the
        // level in the far distance, small and off to one side.
        const sphere = geo.boundingSphere;
        const cx = sphere ? sphere.center.x : world.ssize / 2;
        const cz = sphere ? sphere.center.z : world.ssize / 2;
        const extent = Math.max(sphere ? sphere.radius : world.ssize / 2, 8);
        bounds.current = { cx, cz, extent };

        // Aim the build at *this* map. The material outlives a map change, so a
        // reveal left completed would show the next map already assembled.
        reveal.fit([cx, cz], extent * 1.05, Math.max(extent * 0.6, 1));
        backdrop.fit([cx, cz], extent * 2);

        // Aim the sun at *this* map and re-render the shadow map once. The
        // frustum is fitted to the geometry's own bounds rather than to `ssize`
        // for the same reason the camera is: a map's grid is mostly empty
        // border, so a grid-sized shadow camera spends most of its texels on
        // nothing and leaves the level itself blocky.
        aimSun(
          sphere
            ? { center: [sphere.center.x, sphere.center.y, sphere.center.z], radius: Math.max(sphere.radius, 1) }
            : { center: [cx, 0, cz], radius: extent },
        );
        return data.triangles;
      };

      /** A new tier, live. Everything but the context's MSAA, which three fixes
       * at creation — that one takes effect the next time the pane opens. */
      const setGraphics = (choice: GraphicsChoice, overrides: GraphicsOverrides) => {
        tier = effectiveSpec(resolveTier(choice, hints), overrides);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, tier.pixelRatio));
        resize();
        // A uniform: no program changes. The type stays PCF (`TierSpec.softShadows`);
        // it used to be switched here, which three r184 undid at the next shadow
        // render, so every `setGraphics` recompiled every lit material.
        sun.shadow.radius = tier.softShadows ? SOFT_SHADOW_RADIUS : 1;
        if (sun.shadow.mapSize.x !== tier.shadowSize) {
          sun.shadow.mapSize.set(tier.shadowSize, tier.shadowSize);
          // The old map is the old size; three reallocates on the next render.
          sun.shadow.map?.dispose();
          sun.shadow.map = null as never;
          renderer.shadowMap.needsUpdate = true;
        }
        applyAtmosphere(atmosphere, skyOpen);
        filterSurfaces(world3dGroup);
        setSurfaceQuality(THREE, world3dGroup, tier.lambert, tier.breakup);
        upgradePhotos();
        lampPool.forEach((lamp, i) => (lamp.visible = i < tier.lights));
        effects.setDynamicLights(tier.lights > 0);
        dropPool.setDynamicLights(tier.lights > 0);
        renderer.shadowMap.needsUpdate = true;
      };
      const resize = () => {
        const el = mountRef.current;
        if (!el) return;
        const w = el.clientWidth || 1;
        const h = el.clientHeight || 1;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      };
      resize();
      const observer = new ResizeObserver(resize);
      observer.observe(mountRef.current);

      let raf = 0;
      // Whether the loop has been parked (the native client is playing). Parked
      // means *nothing scheduled* — see `suspend` below.
      let suspended = false;
      let last = performance.now();
      const started = last;
      let fpsAccum = 0;
      let fpsFrames = 0;
      let hudAccum = 0;
      let speedAccum = 0;
      let pendingPredictedDecals = 0;
      let jumpTakeoffZ = 0;
      let jumpTakeoffXY: [number, number] | null = null;
      let lastJumpDist: number | null = null;
      let jumpWasGrounded = true;
      let airPeakSpeed = 0;
      let airPeakGain = 0;
      let jumpPeakDisplay: { speed: number; gain: number } | null = null;
      let jumpPeakTtl = 0;
      let remote: PlayerRow[] = [];
      /** Seconds until the replay bar's clock is next told the time. */
      let replayClock = 0;

      const frame = (now: number) => {
        raf = requestAnimationFrame(frame);
        // Capped while a video is exported: a hidden pane draws nothing, and the
        // first frame back would otherwise jump the demo by however long it was
        // hidden — content the file would simply not have.
        const dt = Math.min(exportRef.current ? 0.05 : Infinity, Math.max(0, (now - last) / 1000));
        last = now;
        // The frame's main-thread cost is measured from here, not from `now`:
        // rAF's timestamp is the frame's start, which can predate this callback.
        const workStart = performance.now();

        // Belt and braces for the frame or two between the native client
        // starting and the effect below parking the loop. The real saving is
        // `suspend`, not this: returning here still leaves a callback firing at
        // display rate. `last` is updated above, so this frame's time is spent
        // rather than accumulated.
        if (nativeRunningRef.current) return;

        const world = worldRef.current;
        const player = playerRef.current;
        const session = sessionRef.current;
        const shots = shotsRef.current;
        const online = session != null && session.state.status === 'joined';
        const alive = !online || (session?.state.you?.alive ?? true);
        // A demo being watched: the world is posed from its frames, nothing is
        // simulated, and nothing is sent.
        const replaying = isReplayingRef.current;
        let replayRows: PlayerRow[] | null = null;
        if (!replaying) replayViewRef.current = null;
        if (replaying) {
          const demo = demoPlayerRef.current;
          demo.update(dt);
          const sample = demo.sampleCurrentFrame();
          const pov =
            sample.players.find((p) => p.id === demo.spectatorTargetId) ?? sample.players[0];
          const cam = demo.freecam;
          if (cam.active) {
            const keys = keysRef.current;
            cam.update(dt, {
              forward: (keys.has('forward') ? 1 : 0) - (keys.has('back') ? 1 : 0),
              strafe: (keys.has('right') ? 1 : 0) - (keys.has('left') ? 1 : 0),
              vertical: (keys.has('jump') ? 1 : 0) - (crouchRef.current ? 1 : 0),
              boost: keys.has('sprint'),
            });
          } else if (pov) {
            // Behind the recorded eyes: the player is the camera's anchor, so
            // posing it is all the camera code needs.
            player.x = pov.x;
            player.y = pov.y;
            player.z = pov.z;
            player.yaw = pov.yaw;
            player.pitch = pov.pitch;
            player.crouch = pov.crouch ?? 0;
          }
          const table = shots?.weapons ?? [];
          replayViewRef.current =
            pov && !cam.active
              ? {
                  weapon: heldWeapon(pov, table),
                  scoped: pov.scoped ?? 0,
                  zoom: heldZoom(pov, table),
                  alive: pov.alive ?? pov.hp > 0,
                }
              : null;
          // Through the freecam every body is drawn, the recorder's included;
          // behind its eyes, everybody else.
          replayRows = sample.players.filter((p) => cam.active || p !== pov).map(rowFromSnapshot);
          replayClock -= dt;
          if (replayClock <= 0) {
            replayClock = 0.1;
            setReplayTime(demo.currentTimeMs);
            setReplayPlaying(demo.isPlaying);
            if (exportRef.current) {
              setExportProgress(
                demo.currentTimeMs / Math.max(1, demo.demo?.header.durationMs ?? 1),
              );
            }
          }
        }

        let moving = false;
        let strafe = 0;
        /** Whether a shot left the barrel this frame, for the view model's kick. */
        let fired = false;
        let altFired = false;

        if (world && !replaying) {
          const keys = keysRef.current;
          // A dead player's input is discarded server-side, so predicting
          // movement from it would only be a correction waiting to happen.
          const forward = alive ? (keys.has('forward') ? 1 : 0) - (keys.has('back') ? 1 : 0) : 0;
          strafe = alive ? (keys.has('right') ? 1 : 0) - (keys.has('left') ? 1 : 0) : 0;
          moving = forward !== 0 || strafe !== 0;
          const input = {
            forward,
            strafe,
            jump: alive && keys.has('jump'),
            crouch: alive && crouchRef.current,
            walk: alive && keys.has('walk'),
            // Noclip is available in offline Train, Practice rooms, or when enabled by cheats/console.
            noclip:
              noclipRef.current &&
              (!online ||
                Boolean(session?.state.roomSettings?.practice) ||
                consoleRegistry.getBool('server.cheats') ||
                consoleRegistry.getBool('player.noclip')),
          };
          let wasOnGround = player.onGround;
          let prevX = player.x;
          let prevY = player.y;

          if (online && session && shots) {
            // Correct against the newest snapshot *before* predicting this
            // frame, so the frame we are about to draw is built on the
            // authoritative state rather than on top of a stale error.
            const correction = session.pendingCorrection;
            if (correction) {
              session.predictor.reconcile(
                world,
                player,
                correction.row,
                correction.move,
                correction.ack,
              );
              session.pendingCorrection = null;
              wasOnGround = player.onGround;
              prevX = player.x;
              prevY = player.y;
            }
            // Recoil is a local move on the camera, exactly like the mouse: the
            // server reads whatever angles the resulting command carries.
            const climb = shots.recoil(dt);
            player.yaw += climb.yaw;
            player.pitch = clampPitch(player.pitch + climb.pitch);
            // The instant we are *rendering*, which is what the server rewinds a
            // shot to. Not sent until the buffer has an offset to derive it from.
            const renderT = session.snapshots.renderTime(now);
            const intent = shots.frame(
              now,
              Number.isFinite(renderT) ? renderT : 0,
              session.state.you,
            );
            fired = intent.fire;
            // The shove a shot puts on the shooter, from the *served* kickback
            // number so the client cannot disagree with the server about it.
            // Handed to `record`, which applies it after the step — so a jump
            // on the same frame makes the body airborne before kick applies.
            const airborneAfterStep = !player.onGround || input.jump;
            const kick = fired
              ? kickVector(
                  shots.weapon,
                  player.yaw,
                  player.pitch,
                  player.crouch > 0.5,
                  airborneAfterStep,
                )
              : NO_KICK;
            // Zero-RTT own-shot bullet hole prediction for single-pellet firearms:
            // stamps immediately on trigger pull and deduplicates when `Fx::Shot` arrives.
            if (
              fired &&
              shots.weapon &&
              !(shots.isKnife || shots.slot === 0) &&
              shots.weapon.pellets <= 1
            ) {
              const eyeOrigin: [number, number, number] = [
                player.x,
                player.y,
                eyeHeight(player),
              ];
              const aimDir = aimVector(player.yaw, player.pitch);
              const traced = raycastWorldFace(world, eyeOrigin, aimDir, shots.weapon.range);
              if (traced.face !== FACE_NONE) {
                const hitEnd: [number, number, number] = [
                  eyeOrigin[0] + aimDir[0] * traced.distance,
                  eyeOrigin[1] + aimDir[1] * traced.distance,
                  eyeOrigin[2] + aimDir[2] * traced.distance,
                ];
                const fallbackMat = surfaceMaterial(world, hitEnd, traced.face);
                const projected = decals.projectImpact(
                  eyeOrigin,
                  hitEnd,
                  traced.face,
                  fallbackMat,
                );
                if (projected) {
                  decals.mark(
                    projected.position,
                    traced.face,
                    projected.material,
                    'bullet',
                    0,
                    projected.normal,
                    calibreScale(shots.weapon.id),
                  );
                  effects.impactSpatter(projected.position, projected.normal, projected.material);
                  pendingPredictedDecals += 1;
                }
              }
            }
            // Resolved every frame, not only when a key was pressed: the
            // controller also adopts the server's carry counts here, so a throw
            // the server refused puts the number back on the HUD rather than
            // leaving it one short until the next respawn.
            const thrown = nadesRef.current?.frame(now, session.state.you ?? null);
            if (thrown?.throw && audioRef.current) {
              const nadeId = nadesRef.current?.catalogue[thrown.nade]?.id;
              audioRef.current.callout(
                nadeId === 'flash'
                  ? 'flashbang'
                  : nadeId === 'smoke'
                    ? 'smoke_out'
                    : 'fire_in_the_hole',
              );
            }
            const trade = tradeFor(pendingBuyRef.current, session.state.you?.mode);
            pendingBuyRef.current = -1;
            // Held rather than edge-triggered, unlike `thrown` above: the
            // server accrues progress from each command's own `dt` and resets
            // the moment one arrives without it, so a single edge would be one
            // frame of the several hundred a plant takes.
            session.queue(
              session.predictor.record(
                world,
                player,
                input,
                dt,
                intent,
                kick,
                thrown,
                alive && keys.has('use'),
                // Taken, not read: the next command must not repeat it. Whether
                // the row buys or sells is decided *here*, off the latest
                // envelope's `sellable`, rather than when the key went down.
                trade.buy,
                (() => {
                  const ping = pendingPingRef.current;
                  pendingPingRef.current = undefined;
                  return ping;
                })(),
                trade.sell,
                (() => {
                  const drop = pendingDropRef.current;
                  pendingDropRef.current = false;
                  return alive && drop;
                })(),
              ),
            );
            session.predictor.decay(dt);
          } else {
            // Offline the training range plays the part of the server: it owns
            // ammo, reloads and the dummies, and hands back the same `SelfState`
            // a snapshot would have carried. `ShotController` therefore takes the
            // identical path it takes in a match and needs no offline branch —
            // which is the point, because a trigger that behaves differently in
            // training is a trigger training cannot teach you.
            const range = rangeRef.current;
            const climb = shots?.recoil(dt) ?? { yaw: 0, pitch: 0 };
            player.yaw += climb.yaw;
            player.pitch = clampPitch(player.pitch + climb.pitch);
            range?.update(dt);
            // Read once and shared: `selfState` drains hitmarkers, so calling it
            // again for the HUD would consume the markers the controller was
            // handed and show none of them.
            const self = range?.selfState() ?? null;
            const drill = range?.drillStatus() ?? null;
            const drillKey = drill
              ? `${drill.id}:${drill.phase}:${Math.ceil(drill.remaining)}`
              : '';
            if (drillKey !== drillKeyRef.current) {
              drillKeyRef.current = drillKey;
              setDrillStatus(drill);
              if (drill?.phase === 'done' && drill.stats) {
                setDrillBest(recordBest(drill.id, drill.stats));
                // The card has buttons; a locked pointer cannot reach them.
                if (document.pointerLockElement) document.exitPointerLock?.();
              }
            }
            const intent = shots?.frame(now, 0, self) ?? NO_SHOT;
            // Training has no server to throw at, so the intent is drained and
            // dropped. Draining it matters anyway: without it the press stays
            // queued and the grenade comes out on the frame you deploy into a
            // real match.
            const offlineThrown = nadesRef.current?.frame(now, self);
            if (offlineThrown?.throw && audioRef.current) {
              const nadeId = nadesRef.current?.catalogue[offlineThrown.nade]?.id;
              audioRef.current.callout(
                nadeId === 'flash'
                  ? 'flashbang'
                  : nadeId === 'smoke'
                    ? 'smoke_out'
                    : 'fire_in_the_hole',
              );
            }
            if (intent.reload) range?.requestReload();
            if (intent.weapon >= 0) range?.select(intent.weapon);
            fired = intent.fire;
            altFired = Boolean(intent.altFire);
            localReloadingRef.current = self?.reloading ?? false;
            // Only when something the HUD draws actually moved.
            const prev = localYouRef.current;
            if (
              self &&
              (prev === null ||
                prev.ammo !== self.ammo ||
                prev.reserve !== self.reserve ||
                prev.reloading !== self.reloading ||
                prev.weapon !== self.weapon)
            ) {
              localYouRef.current = self;
              setLocalYou(self);
            }
            if (fired && range && shots) {
              const shot = range.fire(
                world,
                player.x,
                player.y,
                player.z,
                // The eye as an *offset* from the feet, which is what a muzzle
                // position is built from — and which crouching lowers.
                eyeHeight(player) - player.z,
                player.yaw,
                player.pitch,
                intent.scoped,
                Math.random,
                // The accuracy model's inputs, from the body that just stepped.
                {
                  speed: Math.hypot(player.velX, player.velY),
                  airborne: !player.onGround,
                  crouch: player.crouch,
                },
              );
              if (shot) {
                const isKnife = shots.isKnife || shots.slot === 0;
                if (!isKnife) {
                  // Offline training & spray practice: resolve 3D surface hit and
                  // stamp durable Counter-Strike bullet holes onto walls/crates.
                  const scale = calibreScale(shots.weapon?.id);
                  for (let i = 0; i < shot.ends.length; i++) {
                    const end = shot.ends[i]!;
                    const face = shot.faces[i] ?? -1;
                    const fallbackMat = surfaceMaterial(world, end, face);
                    const hit = decals.projectImpact(shot.origin, end, face, fallbackMat);
                    if (hit) {
                      decals.mark(hit.position, face, hit.material, 'bullet', 0, hit.normal, scale);
                      effects.impactSpatter(hit.position, hit.normal, hit.material);
                      const dx = hit.position[0] - player.x;
                      const dy = hit.position[1] - player.y;
                      const bearing = Math.atan2(dx, dy);
                      audioRef.current?.surfaceImpact(hit.material, bearing, player.yaw);
                    }
                  }
                  if (shot.exits && shot.exitFaces) {
                    for (let i = 0; i < shot.exits.length; i++) {
                      const ex = shot.exits[i]!;
                      const ef = shot.exitFaces[i] ?? -1;
                      const exMat = surfaceMaterial(world, ex, ef);
                      decals.mark(ex, ef, exMat, 'bullet', 0, undefined, scale * 0.9);
                      const efNormal = FACE_NORMALS[ef];
                      if (efNormal) effects.impactSpatter(ex, efNormal, exMat);
                    }
                  }
                } else {
                  for (let i = 0; i < shot.ends.length; i++) {
                    const end = shot.ends[i]!;
                    const face = shot.faces[i] ?? -1;
                    const fallbackMat = surfaceMaterial(world, end, face);
                    const hit = decals.projectImpact(shot.origin, end, face, fallbackMat);
                    if (hit) {
                      const slashAngle =
                        Math.PI * 0.25 +
                        Math.sin(hit.position[0] * 17.1 + hit.position[1] * 31.3) * 0.35;
                      decals.mark(
                        hit.position,
                        face,
                        hit.material,
                        altFired ? 'knife_stab' : 'knife_slash',
                        slashAngle,
                        hit.normal,
                      );
                      effects.impactSpatter(hit.position, hit.normal, hit.material);
                      const dx = hit.position[0] - player.x;
                      const dy = hit.position[1] - player.y;
                      const bearing = Math.atan2(dx, dy);
                      audioRef.current?.surfaceImpact(hit.material, bearing, player.yaw);
                    }
                  }
                }
                if (shot.hits.length > 0) {
                  const killed = shot.hits.some((h) => h.killed);
                  const headHit = shot.hits.find((h) => h.head);
                  const wallbangHit = shot.hits.some((h) => h.wallbang);
                  // Range dummies wear no helmet, so a training headshot is never a dink.
                  const isDink = false;
                  headHitRef.current = Boolean(headHit);
                  dinkHitRef.current = isDink;
                  if (headHit) {
                    audioRef.current?.own(isDink ? 'helmet_dink' : 'flesh_headshot', 0.95);
                    if (effects && shot.ends[0]) {
                      effects.helmetDink(shot.ends[0]);
                    }
                  } else if (wallbangHit) {
                    audioRef.current?.own('impact_wallbang', 0.9);
                  }
                  if (killed) {
                    audioRef.current?.own('kill', 0.7);
                  }
                  setFlash((f) => ({
                    ...f,
                    hit: Date.now(),
                    killed: killed ? Date.now() : f.killed,
                  }));
                }
              }
            }
            // The match's own movement on every map, modelled or not: the cube
            // grid a modelled map bakes is what the server steps you against, so
            // it is what Train steps you against too. Practice that moved you
            // differently would teach a jump that fails in a match.
            step(world, player, { ...input, knife: (shots?.slot ?? -1) === 0 }, dt);
            // After the step, matching the order `Predictor.record` uses online
            // and the order the match server fires in. Applied before it, a
            // shoot-jump would land somewhere training never taught you.
            if (fired && shots) {
              const kick = kickVector(
                shots.weapon,
                player.yaw,
                player.pitch,
                player.crouch > 0.5,
                !player.onGround,
              );
              applyImpulse(player, kick.x, kick.y, kick.z);
            }
            // Also after the step, for the same reason the server collects in
            // `_movement_consequences`: you pick something up by having moved
            // onto it, so reading the position from before the step would take
            // an item a frame early and miss one you ran straight through.
            range?.collect(player.x, player.y, player.z);
          }

          // Our own sounds, made here rather than waited for: the server does not
          // send them back, because a footstep that arrives half a round trip late
          // does not sound like a footstep. Cosmetic only — nothing here is input.
          const audio = audioRef.current;
          if (audio && acceptsGameInput(phaseRef.current) && alive) {
            const isVent =
              player.z >= 8.8 &&
              player.z <= 10.6 &&
              player.y >= 27.5 &&
              player.y <= 48.0 &&
              player.x >= 12.0 &&
              player.x <= 36.5;
            // In ventilation duct, even crouch movement scrapes/echoes on sheet metal
            const audibleMove = isVent ? true : player.crouch <= 0.5;
            const stepDist = Math.hypot(player.x - prevX, player.y - prevY);
            if (player.onGround && audibleMove && moving && stepDist > 0.001) {
              strideRef.current += stepDist;
              if (strideRef.current >= OWN_STRIDE) {
                strideRef.current = 0;
                const activeMap = world3dRef.current?.info.name ?? world.info.name ?? '';
                const stepKind = footstepKindForMap(
                  activeMap,
                  player.x,
                  player.y,
                  player.z,
                  isVent,
                );
                audio.own(stepKind, isVent ? 0.65 : 0.52);
                ownNoiseRef.current = { radius: OWN_NOISE_RADII.step, at: Date.now() };
              }
            } else if (!player.onGround || !moving) {
              strideRef.current = 0;
            }
            if (wasOnGround && !player.onGround && player.velZ > 0) {
              audio.own(isVent ? 'step_metal' : 'jump', isVent ? 0.6 : 0.5);
              ownNoiseRef.current = { radius: OWN_NOISE_RADII.jump, at: Date.now() };
            }
            // Breaking the surface, in either direction. Synthesised locally like
            // every other sound we make: the server does not send our own noises
            // back, because one arriving half a round trip late does not sound
            // like the thing that made it.
            const nowWet = world3dRef.current
              ? player.z < world3dRef.current.waterlevel
              : inWater(world, player);
            if (nowWet !== wasWet) {
              wasWet = nowWet;
              audio.own('splash', 0.8);
              ownNoiseRef.current = { radius: OWN_NOISE_RADII.splash, at: Date.now() };
            }
            if (player.fallSpeed > 0) {
              // Louder the harder the landing, which is the audible half of the
              // fall-damage rule: you hear that a drop was expensive.
              audio.own('land', Math.min(1, 0.35 + player.fallSpeed / (JUMP_SPEED * 2)));
              ownNoiseRef.current = { radius: OWN_NOISE_RADII.land, at: Date.now() };
            }
            if (fired) {
              const gun = shotsRef.current?.weapon;
              audio.own('shot', 0.55, gun);
              if (gun) {
                ownNoiseRef.current = {
                  radius: shotRadius(gun.damage, gun.id === 'knife'),
                  at: Date.now(),
                };
              }
            }
          }
        }

        // One line out of the controller, and only on a change: the zoom step
        // drives the FOV, the look sensitivity and the scope overlay, all of
        // which are React's.
        // In a replay the step is the recorder's, and the drone is never scoped.
        const zoomStep = replaying ? (replayViewRef.current?.scoped ?? 0) : (shots?.scoped ?? 0);
        if (zoomStep !== scopedRef.current) {
          scopedRef.current = zoomStep;
          setScoped(zoomStep);
        }

        if (session) {
          session.pump(now);
          // Offline the bodies on the map are the training dummies. They are
          // `PlayerRow`s so they go through the same avatar pool as everybody
          // else — a target that rendered differently from a player would be
          // practice against something the match does not contain.
          remote = replayRows
            ? replayRows
            : online
              ? session.snapshots.sample(now, session.state.playerId)
              : (rangeRef.current?.rows() ?? []);
          // Set before the sync rather than in an effect of its own: the pool
          // builds and frees its wireframes inside `sync`, so the flag has to be
          // in force by the time it runs or the toggle lands a frame late.
          // Build vertical ceiling / skybox clip wireframe grid lazily when toggled on.
          let ceilingLines = scene.getObjectByName('hd-ceiling-grid') as
            | import('three').LineSegments
            | undefined;
          const curWorld = world;
          if (showCeilingRef.current && curWorld) {
            if (!ceilingLines) {
              const positions: number[] = [];
              const colors: number[] = [];
              const stride = 2;
              const ss = curWorld.ssize;
              let maxCeil = -Infinity;
              for (let y = 0; y < ss; y += stride) {
                for (let x = 0; x < ss; x += stride) {
                  if (!curWorld.isSolid(x, y)) {
                    const c = curWorld.ceilAt(x, y);
                    if (c > maxCeil) maxCeil = c;
                  }
                }
              }
              if (Number.isFinite(maxCeil)) {
                for (let y = 0; y < ss; y += stride) {
                  for (let x = 0; x < ss; x += stride) {
                    if (curWorld.isSolid(x, y)) continue;
                    const c = curWorld.ceilAt(x, y);
                    const isSky = c >= maxCeil - 2;
                    const r = isSky ? 0.13 : 0.97;
                    const g = isSky ? 0.83 : 0.44;
                    const b = isSky ? 0.93 : 0.44;
                    const yTop = c - 0.05;
                    if (x + stride < ss && !curWorld.isSolid(x + stride, y)) {
                      const nc = curWorld.ceilAt(x + stride, y);
                      if (Math.abs(nc - c) < 1) {
                        positions.push(x, yTop, y, x + stride, yTop, y);
                      } else {
                        positions.push(x + stride * 0.5, c, y, x + stride * 0.5, nc, y);
                      }
                      colors.push(r, g, b, r, g, b);
                    }
                    if (y + stride < ss && !curWorld.isSolid(x, y + stride)) {
                      const nc = curWorld.ceilAt(x, y + stride);
                      if (Math.abs(nc - c) < 1) {
                        positions.push(x, yTop, y, x, yTop, y + stride);
                      } else {
                        positions.push(x, c, y + stride * 0.5, x, nc, y + stride * 0.5);
                      }
                      colors.push(r, g, b, r, g, b);
                    }
                  }
                }
              }
              const geo = new THREE.BufferGeometry();
              geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
              geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
              const mat = new THREE.LineBasicMaterial({
                vertexColors: true,
                transparent: true,
                opacity: 0.78,
                depthWrite: false,
              });
              ceilingLines = new THREE.LineSegments(geo, mat);
              ceilingLines.name = 'hd-ceiling-grid';
              ceilingLines.frustumCulled = false;
              scene.add(ceilingLines);
            }
            ceilingLines.visible = true;
          } else if (ceilingLines) {
            ceilingLines.visible = false;
          }
          avatars.setHitboxes(showHitboxesRef.current);
          // Who looks like what, from the server (`cosmetics.ts`). Offline the
          // dummies have no bundle and wear the team defaults.
          avatars.setLooks(online ? session.state.cosmetics : {});
          avatars.sync(remote, dt);
          remoteRowsRef.current = remote;
          // One frame per `1 / tickRate`: the view from here, and every body the
          // pool just drew. Not while watching a demo — that would record it.
          const recorder = recorderRef.current;
          if (!replaying && recorder.due()) {
            const you = online ? session.state.you : null;
            recorder.recordFrame([
              {
                id: online && session.state.playerId ? session.state.playerId : 'you',
                name: playerNameRef.current || 'Player',
                team:
                  (online
                    ? session.state.peers.find((p) => p.id === session.state.playerId)?.team
                    : undefined) ?? 0,
                x: player.x,
                y: player.y,
                z: player.z,
                yaw: player.yaw,
                pitch: player.pitch,
                weapon: shots?.slot ?? 0,
                weaponId: shots?.weapon?.id,
                scoped: shots?.scoped ?? 0,
                zoom: shots?.magnification() ?? 1,
                hp: you?.hp ?? 100,
                crouch: player.crouch,
                alive,
              },
              ...remote.map(snapshotFromRow),
            ]);
            // Kills since the last frame, for the bar's frag bookmarks.
            for (const note of session.state.killfeed) {
              if (note.id <= recordedKillRef.current) continue;
              recordedKillRef.current = note.id;
              recorder.recordEvent({
                type: 'kill',
                killer: note.killerName,
                victim: note.victimName,
                weapon: note.weaponId,
                head: note.isHeadshot,
              });
            }
          }
          // Straight off the newest snapshot rather than the interpolated
          // sample: a grenade is not a player, it has no prediction to reconcile
          // with, and `NadePool` does its own smoothing toward the last position
          // it was told about.
          const latest = session.snapshots.latest;
          nadePool.sync(latest?.nades, latest?.zones);
          // Placed from the render loop rather than from the welcome handler:
          // the pool needs the scene, which lives here, and a socket callback is
          // the wrong place to be building geometry. Keyed on the room so
          // rejoining rebuilds and a re-render does not.
          //
          // Offline the range holds the same placements (the server resolved
          // them either way — see `MapInfo.items`), so the pool takes one code
          // path and Train's items sit exactly where a match's do.
          const trainingRange = online ? null : rangeRef.current;
          const itemsKey = online ? `room:${session.state.room}` : 'training';
          if (placedForRoom !== itemsKey) {
            placedForRoom = itemsKey;
            itemPool.place(online ? session.state.items : (trainingRange?.placements() ?? []));
          }
          itemPool.sync(online ? latest?.itemsOut : trainingRange?.takenIds());
          const currentRound = online ? session.state.modeState?.round : undefined;
          if (currentRound !== undefined) {
            if (lastRoundNumber !== undefined && currentRound !== lastRoundNumber) {
              decals.clear();
            }
            lastRoundNumber = currentRound;
          } else {
            lastRoundNumber = undefined;
          }
          kitPool.sync(online ? session.state.modeState?.kits : undefined);
          dropPool.sync(
            online ? session.state.modeState?.drops : undefined,
            online ? session.state.modeState?.bomb : undefined,
          );
          if (session.pendingShots.length > 0) {
            // Teams come from the roster, not from `remote` — that one excludes
            // us, and our own tracer needs a colour too.
            const teamOf = new Map(session.state.peers.map((p) => [p.id, p.team]));
            for (const fx of session.pendingShots) {
              const isKnife = fx.weapon === 0;
              const own = fx.id === session.state.playerId;
              const suppressedShot = Boolean(fx.suppressed);
              if (!isKnife) {
                effects.shot(
                  fx.origin,
                  fx.ends,
                  TEAM_COLORS[teamOf.get(fx.id) ?? 0] ?? 0xffffff,
                  own,
                );
                if (!own && !suppressedShot) {
                  effects.muzzleLight(fx.origin);
                }
                // One mark per pellet that stopped on a surface, projected onto
                // the rendered 3D GLB mesh when available so bullet holes lie
                // flush on angled walls, crates, ramps, doors, and glass.
                const scale = calibreScale(weaponIdAt(fx.weapon));
                const skipPredictedOwn =
                  own && pendingPredictedDecals > 0 && fx.ends.length === 1;
                if (skipPredictedOwn) {
                  pendingPredictedDecals -= 1;
                }
                for (let i = 0; i < fx.ends.length; i++) {
                  const end = fx.ends[i]!;
                  const face = fx.faces?.[i] ?? -1;
                  const fallbackMat = surfaceMaterial(world, end, face);
                  const hit = decals.projectImpact(fx.origin, end, face, fallbackMat);
                  if (hit) {
                    if (!skipPredictedOwn) {
                      decals.mark(hit.position, face, hit.material, 'bullet', 0, hit.normal, scale);
                      effects.impactSpatter(hit.position, hit.normal, hit.material);
                    }
                    const dx = hit.position[0] - player.x;
                    const dy = hit.position[1] - player.y;
                    const bearing = Math.atan2(dx, dy);
                    audioRef.current?.surfaceImpact(hit.material, bearing, player.yaw);
                  } else if (fx.hit) {
                    effects.bodyImpact(end);
                    // Project directional dark-crimson spatter onto any wall/floor within 3.5 cubes behind the target.
                    const bdx = end[0] - fx.origin[0];
                    const bdy = end[1] - fx.origin[1];
                    const bdz = end[2] - fx.origin[2];
                    const blen = Math.hypot(bdx, bdy, bdz);
                    if (world && blen > 1e-4) {
                      const bdir: [number, number, number] = [bdx / blen, bdy / blen, bdz / blen];
                      const backTrace = raycastWorldFace(world, end, bdir, 3.5);
                      if (backTrace.face !== FACE_NONE) {
                        const backEnd: [number, number, number] = [
                          end[0] + bdir[0] * backTrace.distance,
                          end[1] + bdir[1] * backTrace.distance,
                          end[2] + bdir[2] * backTrace.distance,
                        ];
                        const backHit = decals.projectImpact(end, backEnd, backTrace.face, 'default');
                        if (backHit) {
                          decals.mark(
                            backHit.position,
                            backTrace.face,
                            'default',
                            'blood_spatter',
                            0,
                            backHit.normal,
                          );
                        }
                      }
                    }
                  }
                  // CS2 bullet smoke channel: punch a sightline through any
                  // smoke the round penetrated.
                  nadePool.punchSmoke(fx.origin, end);
                }
                if (fx.exits && fx.exitFaces) {
                  for (let i = 0; i < fx.exits.length; i++) {
                    const ex = fx.exits[i]!;
                    const ef = fx.exitFaces[i] ?? -1;
                    const exMat = surfaceMaterial(world, ex, ef);
                    decals.mark(ex, ef, exMat, 'bullet', 0, undefined, scale * 0.9);
                    const efNormal = FACE_NORMALS[ef];
                    if (efNormal) effects.impactSpatter(ex, efNormal, exMat);
                  }
                }
              } else {
                // Knife attacks leave a scratch (slash) or puncture (heavy stab) on surfaces
                for (let i = 0; i < fx.ends.length; i++) {
                  const end = fx.ends[i]!;
                  const face = fx.faces?.[i] ?? -1;
                  const fallbackMat = surfaceMaterial(world, end, face);
                  const hit = decals.projectImpact(fx.origin, end, face, fallbackMat);
                  if (hit) {
                    const isStab = Boolean(fx.alt);
                    const slashAngle =
                      Math.PI * 0.25 +
                      Math.sin(hit.position[0] * 17.1 + hit.position[1] * 31.3) * 0.35;
                    decals.mark(
                      hit.position,
                      face,
                      hit.material,
                      isStab ? 'knife_stab' : 'knife_slash',
                      slashAngle,
                      hit.normal,
                    );
                    effects.impactSpatter(hit.position, hit.normal, hit.material);
                    const dx = hit.position[0] - player.x;
                    const dy = hit.position[1] - player.y;
                    const bearing = Math.atan2(dx, dy);
                    audioRef.current?.surfaceImpact(hit.material, bearing, player.yaw);
                  }
                }
              }
              // Flash and kick the shooter's own avatar. Our body is not drawn
              // (we are inside it), so this only ever lands on someone else.
              avatars.fired(fx.id, suppressedShot);
            }
            session.pendingShots = [];
          }
          if (session.pendingBlasts.length > 0) {
            const audio = audioRef.current;
            for (const blast of session.pendingBlasts) {
              effects.blast(blast.at, blast.radius, blast.nade);
              if (world && (blast.nade === 'he' || blast.nade === 'fire' || blast.nade === 'molotov')) {
                const start: [number, number, number] = [
                  blast.at[0],
                  blast.at[1],
                  blast.at[2] + 0.5,
                ];
                const down = raycastWorldFace(world, start, [0, 0, -1], 5.0);
                if (down.face !== FACE_NONE) {
                  const scorchPos: [number, number, number] = [
                    start[0],
                    start[1],
                    start[2] - down.distance,
                  ];
                  const scorchHit = decals.projectImpact(start, scorchPos, down.face, 'concrete');
                  if (scorchHit) {
                    decals.mark(
                      scorchHit.position,
                      down.face,
                      'default',
                      'blast_scorch',
                      0,
                      scorchHit.normal,
                      blast.nade === 'he' ? 1.0 : 1.15,
                    );
                  }
                }
              }
              const blastDist = Math.hypot(
                blast.at[0] - player.x,
                blast.at[1] - player.y,
                blast.at[2] - player.z,
              );
              cameraShakeRef.current?.addBlast(blastDist, blast.radius);
              // Played from here rather than through the noise envelope, because
              // a detonation is not a noise you might not hear: it is a thing
              // that visibly happened in front of you, and the envelope's job is
              // deciding audibility for things you cannot see.
              audio?.own(blast.nade === 'he' ? 'explosion' : `nade_${blast.nade}`, 1);
            }
            session.pendingBlasts = [];
          }
          if (session.pendingNoise.length > 0) {
            const audio = audioRef.current;
            const listenerYaw = playerRef.current.yaw;
            const loadout = shotsRef.current?.weapons ?? [];
            for (const event of session.pendingNoise) {
              audio?.heard(event, listenerYaw, loadout, event.occluded);
            }
            // Also shown, not only played: a bearing is exactly what the direction
            // ring draws, and a player on headphones and a player on laptop
            // speakers should not be playing different games.
            const at = Date.now();
            // Anchored to where we stood: the radar draws the blob along the
            // bearing from *that* point, not from wherever we walk next.
            const from = { x: playerRef.current.x, y: playerRef.current.y };
            const batch = session.pendingNoise.map((event, i) => ({
              id: at * 100 + i,
              at,
              event,
              from,
            }));
            // Kept for the longer of the two readers: the ring fades in under a
            // second, the radar's blob lingers a little longer.
            const keep = Math.max(NOISE_TTL_MS, SOUND_PING_SECONDS * 1000);
            setHeard((prev) => [...prev.filter((h) => at - h.at < keep), ...batch]);
            session.pendingNoise = [];
          }

          // Tactical callouts: trigger spatial audio chirp for new pings from teammates
          const currentPings = session.state.you?.pings;
          if (currentPings && currentPings.length > 0) {
            const audio = audioRef.current;
            const myId = session.state.playerId;
            for (const ping of currentPings) {
              if (!knownPingIdsRef.current.has(ping.id)) {
                knownPingIdsRef.current.add(ping.id);
                if (ping.owner !== myId && audio) {
                  const bearing = Math.atan2(ping.y - player.y, ping.x - player.x);
                  audio.ping(ping.kind, bearing, player.yaw);
                }
              }
            }
            if (knownPingIdsRef.current.size > 30) {
              const activeIds = new Set(currentPings.map((p) => p.id));
              for (const id of knownPingIdsRef.current) {
                if (!activeIds.has(id)) knownPingIdsRef.current.delete(id);
              }
            }
          }

          const bomb = session.state.modeState?.bomb;
          if (bomb?.state === 'planted' && typeof bomb.fuseIn === 'number') {
            if (lastBombState !== 'planted') {
              lastBombState = 'planted';
              audioRef.current?.callout('bomb_planted', undefined, 0, 0.9);
            }
            const fuse = bomb.fuseIn;
            const beepInterval = fuse > 20 ? 1.0 : fuse > 10 ? 0.5 : fuse > 5 ? 0.25 : 0.125;
            if (now - lastBombBeepTime >= beepInterval * 1000) {
              lastBombBeepTime = now;
              let bearing: number | undefined;
              if (bomb.x !== undefined && bomb.y !== undefined) {
                const dx = bomb.x - player.x;
                const dy = bomb.y - player.y;
                bearing = Math.atan2(dx, dy);
              }
              audioRef.current?.bombBeep(0.85, bearing, player.yaw);
            }

            if (fuse <= 10) {
              const heartInterval = fuse <= 5 ? 0.6 : 1.0;
              if (now - lastHeartbeatTime >= heartInterval * 1000) {
                lastHeartbeatTime = now;
                const intensity = fuse <= 5 ? 1.0 : 0.7;
                audioRef.current?.heartbeat(intensity);
              }
            }
          } else {
            if (bomb?.state === 'defused' && lastBombState === 'planted') {
              audioRef.current?.callout('bomb_defused', undefined, 0, 0.95);
            }
            lastBombState = bomb?.state;
            lastBombBeepTime = 0;
            lastHeartbeatTime = 0;
          }
        }
        effects.update(dt);
        decals.update(dt);
        nadePool.update(dt);
        itemPool.update(dt);
        kitPool.update(dt);
        dropPool.update(dt);

        const elapsed = (now - started) / 1000;
        backdrop.update(elapsed);
        water?.update(elapsed);
        // Outside the audio block on purpose: the tint is not a sound, and a
        // player with the volume at zero still has to be told their head is under.
        if (worldRef.current) {
          const nowUnder = world3dRef.current
            ? playerRef.current.z + 4.5 < world3dRef.current.waterlevel
            : submerged(worldRef.current, playerRef.current);
          if (nowUnder !== wasUnder) {
            wasUnder = nowUnder;
            setUnderwater(nowUnder);
          }
        }

        if (acceptsGameInput(phaseRef.current)) {
          backdrop.setOpacity(0);
          // Resolve first-person teammate spectating when dead in an online match
          let spectateTarget: PlayerRow | null = null;
          if (online && !alive && !replaying && session) {
            const myId = session.state.playerId;
            const myTeamNow = session.state.peers.find((p) => p.id === myId)?.team ?? 0;
            const hasTeams = session.state.mode?.teams !== false;
            const livingAllies = remote.filter(
              (r) => r.alive !== false && (hasTeams ? r.team === myTeamNow : true),
            );
            if (livingAllies.length > 0) {
              const idx =
                ((spectateIdxRef.current % livingAllies.length) + livingAllies.length) %
                livingAllies.length;
              spectateTarget = livingAllies[idx] ?? null;
              if (spectateTarget) {
                const wepSpec = shots?.weapons[spectateTarget.weapon ?? 1];
                const peerEntry = session.state.peers.find((p) => p.id === spectateTarget!.id);
                const mergedRow: PlayerRow = peerEntry
                  ? {
                      ...spectateTarget,
                      name: peerEntry.name || spectateTarget.name,
                      kills: peerEntry.kills,
                      deaths: peerEntry.deaths,
                    }
                  : spectateTarget;
                const key = `${mergedRow.id}:${mergedRow.hp}:${mergedRow.kills}:${mergedRow.deaths}:${wepSpec?.id ?? ''}`;
                if (key !== spectatedPeerKeyRef.current) {
                  spectatedPeerKeyRef.current = key;
                  setSpectatedPeer({
                    row: mergedRow,
                    weapon: wepSpec,
                  });
                }
              }
            } else if (spectatedPeerKeyRef.current !== '') {
              spectatedPeerKeyRef.current = '';
              setSpectatedPeer(null);
            }
            avatars.setHiddenId(spectateTarget?.id ?? null);
          } else {
            avatars.setHiddenId(null);
            if (spectatedPeerKeyRef.current !== '') {
              spectatedPeerKeyRef.current = '';
              setSpectatedPeer(null);
            }
          }

          // Smooth ADS camera zoom transition
          const targetFov = fov / (spectateTarget ? 1 : viewMagnification());
          if (Math.abs(camera.fov - targetFov) > 0.01) {
            camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 14);
            camera.updateProjectionMatrix();
          }
          // Cube (x, y, height) → three (x, height, z). The correction offset is
          // visual only: the simulation stays exactly where the server says.
          const c = online && session ? session.predictor.correction : NO_CORRECTION;

          // Camera landing shock dip (subtle vertical compression on impact)
          const landPhase =
            player.landedAt !== undefined && now - player.landedAt < 0.22
              ? (now - player.landedAt) / 0.22
              : 1;
          const camLandDip =
            landPhase < 1 ? -0.06 * Math.sin(landPhase * Math.PI) * (1.0 - landPhase) : 0;

          if (spectateTarget) {
            const specEye = spectateTarget.z + ((spectateTarget.crouch ?? 0) > 0.5 ? 3.375 : 4.5);
            camera.position.set(spectateTarget.x, specEye, spectateTarget.y);
          } else {
            camera.position.set(
              player.x + c.x,
              eyeHeight(player) + c.z + camLandDip,
              player.y + c.y,
            );
          }
          const camSmoke = nadePool.smokeDensityAt(
            camera.position.x,
            camera.position.y,
            camera.position.z,
          );
          if (Math.abs(camSmoke - wasSmoke) > 0.02) {
            wasSmoke = camSmoke;
            setSmokeBlindness(camSmoke);
          }
          // YXZ so yaw is applied before pitch; the default XYZ order rolls the
          // camera as you look around. Include view-punch spring + pure render-copy
          // CameraShake (never mutating `player.yaw` / `player.pitch`).
          const punch = shots && !spectateTarget ? shots.updatePunch(dt) : { pitch: 0, yaw: 0 };
          const shake = cameraShakeRef.current?.sample(dt) ?? { pitch: 0, yaw: 0, roll: 0 };
          const viewPitch = spectateTarget ? (spectateTarget.pitch ?? 0) : player.pitch;
          const viewYaw = spectateTarget ? spectateTarget.yaw : player.yaw;
          camera.rotation.set(
            viewPitch + punch.pitch + shake.pitch,
            -(viewYaw + punch.yaw + shake.yaw) - Math.PI / 2,
            shake.roll,
            'YXZ',
          );
          if (replaying && demoPlayerRef.current.freecam.active) {
            // The freecam is its own eye: cube (x, y, height) → three (x, height, y).
            const cam = demoPlayerRef.current.freecam;
            const view = viewFromFreecam(cam);
            camera.position.set(cam.x, cam.z, cam.y);
            camera.rotation.set(view.pitch, -view.yaw - Math.PI / 2, view.roll, 'YXZ');
            if (Math.abs(camera.fov - cam.fov) > 0.01) {
              camera.fov = cam.fov;
              camera.updateProjectionMatrix();
            }
          }
          // The weapon rides the camera, so it is updated with it: what it needs
          // is what the camera just did (angles) and what the player just did
          if (fired) {
            if (shots?.isKnife || shots?.slot === 0) {
              if (altFired) {
                viewmodel.stab();
                audioRef.current?.own('knife_stab', 1.0);
              } else {
                viewmodel.slash();
                audioRef.current?.own('knife_slash', 0.85);
              }
            } else {
              const gunSpec = shots?.weapon;
              const isSuppressed = Boolean(gunSpec?.suppressed);
              viewmodel.fire(isSuppressed);
              cameraShakeRef.current?.addShot(gunSpec?.damage ?? 30, isSuppressed);
              const eyePos: [number, number, number] = [
                player.x + c.x,
                player.y + c.y,
                eyeHeight(player) + c.z,
              ];
              effects.ejectShell(eyePos, player.yaw, player.pitch);
              if (!isSuppressed) {
                effects.muzzleLight(eyePos);
              }
            }
          }
          // **What is in your hand this frame.** The trigger is blocked and the
          // weapon stowed while a grenade is up, and both come back the instant
          // it leaves — a throw is one action, not a mode you have to leave.
          //
          // Cosmetic on the wire, deliberately: the alternative (`shots.select`
          // to some other slot) puts `weapon: n` on the next command, and
          // `_handle_combat` cancels an in-flight reload on a switch. Equipping
          // a grenade would then silently abort a reload.
          const nades = nadesRef.current;
          // Behind a demo's eyes: the recorder's gun, not the viewer's.
          const replayView = replayViewRef.current;
          const holdingNade = !replaying && (nades?.equipped ?? false);
          if (holdingNade !== nadeHeldRef.current) {
            nadeHeldRef.current = holdingNade;
            shots?.setBlocked(holdingNade);
          }
          // Pull the pin, wind up, release. Played on the frame the grenade
          // actually left — `justThrew` rather than the key press, so a throw
          // the cooldown refused does not animate one that never happened.
          if (nades?.justThrew) viewmodel.throwNade();
          // **The predicted arc.** Drawn from the *locally predicted* velocity,
          // not from the last snapshot's: the whole reason it exists is to make
          // `THROW_INHERIT` visible — running and jumping feed the throw — and a
          // velocity half a round trip old would lag exactly the movement it is
          // meant to be showing.
          // Opt-in, and only where it is practice: Training or a room we host.
          const throwPhysics = throwPhysicsRef.current;
          // A server room's host has already decided (and never in ranked);
          // elsewhere it is ours only in Training or a match we host.
          const arcAllowed =
            grenadeArcRef.current &&
            !(session?.state.ranked ?? false) &&
            (session?.state.roomSettings != null ||
              grenadeArcAllowed(online, session?.state.host ?? '', false));
          if (holdingNade && arcAllowed && throwPhysics && world) {
            const eyeZ = eyeHeight(player);
            const activeSpec = nades?.selectedSpec;
            const bounced = simulateThrowBounces(
              world,
              throwOrigin(
                player.x + c.x,
                player.y + c.y,
                eyeZ + c.z,
                player.yaw,
                player.pitch,
                throwPhysics,
              ),
              throwVelocity(
                player.yaw,
                player.pitch,
                nades?.pullLob ?? false,
                [player.velX ?? 0, player.velY ?? 0, player.velZ ?? 0],
                throwPhysics,
                nades?.currentPower(),
              ),
              throwPhysics,
              activeSpec
                ? {
                    fuseTime: activeSpec.fuseTime,
                    bounceDamping: activeSpec.bounceDamping,
                    friction: activeSpec.friction ?? 0.3,
                    impact: activeSpec.impact,
                    effectRadius: activeSpec.radius,
                  }
                : { fuseTime: 2.0, bounceDamping: 0.5, friction: 0.3, effectRadius: 0 },
            );
            arcLine.showBounces(bounced, activeSpec?.radius ?? 0);
            predictedLandRef.current =
              bounced.endPos ?? bounced.points[bounced.points.length - 1] ?? null;
          } else {
            arcLine.hide();
            predictedLandRef.current = null;
          }
          if (lineupsDirtyRef.current) {
            lineupsDirtyRef.current = false;
            lineupOverlay.setLineups(lineupsRef.current);
          }
          const matchedLineup = lineupOverlay.update(
            showLineupsRef.current && phaseRef.current === 'playing' && !replaying,
            player,
          );
          const matchKey = matchedLineup
            ? `${matchedLineup.lineup.id}:${matchedLineup.aligned}:${Math.round(matchedLineup.yawDiffDeg * 2)}:${Math.round(matchedLineup.pitchDiffDeg * 2)}`
            : '';
          if (matchKey !== activeLineupIdRef.current) {
            activeLineupIdRef.current = matchKey;
            setActiveLineup(matchedLineup);
          }
          if (shots) (window as any).__SHOTS = shots;
          // Drawn as the base model it borrows; skinned as itself.
          const specWeapon = spectateTarget
            ? shots?.weapons[spectateTarget.weapon ?? 1]
            : undefined;
          const handWeapon = replayView
            ? replayView.weapon
            : spectateTarget
              ? specWeapon
              : shots?.weapon;
          const realWeapon = handWeapon?.id ?? '';
          const baseWeapon = handWeapon ? visualId(handWeapon) : '';
          const heldWeapon =
            !spectateTarget && holdingNade
              ? `nade_${nades?.selectedSpec?.id ?? 'he'}`
              : baseWeapon;
          if (heldWeapon && heldWeapon !== lastHeldWeaponRef.current) {
            if (lastHeldWeaponRef.current !== '') {
              // Weapon switch deploy audio cues matching CS 1.6
              if (heldWeapon === 'knife') {
                audioRef.current?.own('knife_slash', 0.7);
              } else if (heldWeapon === 'pistol' || heldWeapon.startsWith('nade_')) {
                audioRef.current?.own('reload_magin', 0.65);
              } else {
                audioRef.current?.own('reload_bolt', 0.7);
              }
            }
            lastHeldWeaponRef.current = heldWeapon;
          }
          // Online, the server's bundle for the side we are on now: it is what
          // everyone else sees us holding, so a CT-only skin is not shown on T.
          // Offline (or an older server), the inventory's equips as before.
          const activeLookId = spectateTarget?.id ?? session?.state.playerId ?? '';
          const ownLook = online && session ? session.state.cosmetics[activeLookId] : undefined;
          const ownTeam =
            online && session
              ? session.state.peers.find((peer) => peer.id === activeLookId)?.team
              : undefined;
          viewmodel.setWeapon(
            heldWeapon,
            !spectateTarget && holdingNade
              ? (skinsRef.current[heldWeapon] ?? null)
              : ownLook
                ? skinFor(ownLook, ownTeam, realWeapon)
                : (skinsRef.current[realWeapon] ?? null),
            !spectateTarget && holdingNade ? undefined : realWeapon,
          );
          // The reload's *progress*, from the two served numbers: how long it
          // takes (`reloadTime`, on the weapon) and how much is left
          // (`reloadIn`, on the snapshot). `null` when there is no length to
          // measure against, which is a different fact from "just started" — see
          // `ViewModelFrame.reloadProgress`. The range fills both, so a reload
          // dips identically in Train and in a match with no second code path.
          const reloadTime = shots?.weapon?.reloadTime ?? 0;
          const reloadLeft = online
            ? (session?.state.you?.reloadIn ?? 0)
            : (rangeRef.current?.selfState().reloadIn ?? 0);
          const isReloading = online
            ? (session?.state.you?.reloading ?? false)
            : localReloadingRef.current;
          const isReloadingEmpty = online
            ? (session?.state.you?.reloadingEmpty ?? false)
            : shots?.ammo === 0;
          const reloadDurationMultiplier = isReloadingEmpty ? 1.25 : 1.0;
          const effectiveReloadTime = reloadTime * reloadDurationMultiplier;
          const reloadProgress =
            effectiveReloadTime > 0
              ? Math.max(0, Math.min(1, 1 - reloadLeft / effectiveReloadTime))
              : null;

          // Tactical & Dry Reload multi-stage audio cues
          if (isReloading) {
            if (!reloadStageRef.current.wasReloading) {
              reloadStageRef.current.wasReloading = true;
              reloadStageRef.current.magInFired = false;
              reloadStageRef.current.boltFired = false;
              audioRef.current?.own('reload_magout', 0.68);
              audioRef.current?.callout('reloading', undefined, 0, 0.68);
            }
            if (reloadProgress !== null) {
              if (reloadProgress >= 0.44 && !reloadStageRef.current.magInFired) {
                reloadStageRef.current.magInFired = true;
                audioRef.current?.own('reload_magin', 0.75);
              }
              if (isReloadingEmpty && reloadProgress >= 0.72 && !reloadStageRef.current.boltFired) {
                reloadStageRef.current.boltFired = true;
                audioRef.current?.own('reload_bolt', 0.85);
              }
            }
          } else {
            reloadStageRef.current.wasReloading = false;
            reloadStageRef.current.magInFired = false;
            reloadStageRef.current.boltFired = false;
          }

          viewmodel.update(dt, {
            speed: spectateTarget ? 0 : moving ? MOVE_SPEED : 0,
            onGround: spectateTarget ? spectateTarget.ground !== false : player.onGround,
            reloading: !spectateTarget && !holdingNade && isReloading,
            reloadingEmpty: !spectateTarget && !holdingNade && isReloadingEmpty,
            reloadProgress: spectateTarget || holdingNade ? null : reloadProgress,
            yaw: spectateTarget ? spectateTarget.yaw : player.yaw,
            pitch: spectateTarget ? (spectateTarget.pitch ?? 0) : player.pitch,
            strafe: spectateTarget ? 0 : strafe,
            // The drone is nobody's eyes, so nobody's gun is in front of it.
            visible: replaying
              ? (replayView?.alive ?? false)
              : spectateTarget !== null || alive,
            sinceLanded: spectateTarget ? 1 : Math.max(0, player.t - player.landedAt),
            ads: spectateTarget || holdingNade ? 0 : scopedRef.current > 0 ? 1 : 0,
            pinPulled: !spectateTarget && holdingNade && (nades?.pinPulled ?? false),
            throwLob: !spectateTarget && holdingNade && (nades?.pullLob ?? false),
          });
        } else {
          // Before you deploy the camera flies the map rather than standing in
          // it: a slow orbit is what makes the sign-in screen read as a game's
          // front door instead of a form over a frozen screenshot.
          backdrop.setOpacity(1);
          // Close and low: a distant top-down orbit reads as a minimap, not as a
          // place. This sits about level with the rooftops and drifts.
          const { cx, cz, extent } = bounds.current;
          const radius = extent * 1.25;
          const angle = elapsed * 0.055;
          camera.position.set(
            cx + Math.cos(angle) * radius,
            extent * 0.45 + Math.sin(elapsed * 0.19) * extent * 0.06,
            cz + Math.sin(angle) * radius,
          );
          camera.lookAt(cx, extent * 0.1, cz);
          // Nobody is holding it yet: the cinematic camera is not a player.
          viewmodel.update(dt, {
            speed: 0,
            onGround: true,
            reloading: false,
            yaw: 0,
            pitch: 0,
            visible: false,
          });
        }
        // A `bench` flies the camera along the shared path, overriding whatever
        // the game put there this frame; everything after this (sky, lamps,
        // the render) follows the camera, so it is placed before all of it.
        const bench = benchRef.current;
        if (bench) {
          const pose = bench.run.advance(dt);
          if (pose) {
            // Cube (x, y, height) → three (x, height, y), as the freecam does.
            camera.position.set(pose.x, pose.z, pose.y);
            camera.rotation.set(pose.pitch, -pose.yaw - Math.PI / 2, 0, 'YXZ');
          }
        }
        // The dome is centred on the eye, so it is always the backdrop and never
        // something to walk out of.
        sky?.position.copy(camera.position);
        // Which lamps fill the pool, a few times a second: nearest reach first.
        lampClock -= dt;
        if (lampClock <= 0) {
          lampClock = 0.2;
          placeLamps([camera.position.x, camera.position.y, camera.position.z]);
        }
        const exposure = baseExposure * brightnessRef.current;
        if (renderer.toneMappingExposure !== exposure) renderer.toneMappingExposure = exposure;
        // Through the post chain, which is a plain `renderer.render` while bloom
        // and sharpening are both off; on, the scene's MSAA follows the canvas's.
        // Pose the bodies now the camera is placed for this frame, skipping
        // the ones it cannot see (`AvatarPool.animate`). The camera's parent is
        // the scene, whose matrix is the identity.
        camera.updateMatrix();
        viewProjection.copy(camera.matrix).invert().premultiply(camera.projectionMatrix);
        viewFrustum.setFromProjectionMatrix(viewProjection);
        avatars.animate(viewFrustum);
        renderer.info.reset();
        gpuTimer?.begin();
        post.render(scene, camera, postSettings(), canvasAntialias);
        gpuTimer?.end();
        // Grenade Landing Cam PiP inset (upper-right viewport pass when practicing lineups).
        const pipThrow = session?.lastNadeThrow;
        const pipTarget: [number, number, number] | null =
          !cleanViewRef.current &&
          grenadeArcRef.current &&
          phaseRef.current === 'playing' &&
          !replaying &&
          (nadeHeldRef.current ||
            (Boolean(session?.state.roomSettings?.practice) &&
              Boolean(pipThrow && Date.now() - pipThrow.ts < 8000)))
            ? (predictedLandRef.current ?? pipThrow?.land ?? null)
            : null;
        const wantsPip = pipTarget !== null && Boolean(session?.state.roomSettings?.practice || nadeHeldRef.current);
        if (wantsPip !== pipActiveRef.current) {
          pipActiveRef.current = wantsPip;
          setPipActive(wantsPip);
        }
        if (wantsPip && pipTarget) {
          const el = mountRef.current;
          const cssW = el?.clientWidth ?? 0;
          const cssH = el?.clientHeight ?? 0;
          const dpr = renderer.getPixelRatio();
          const pipW = Math.min(220, Math.max(150, Math.round(cssW * 0.2)));
          const pipH = Math.round(pipW * 0.62);
          const x = Math.max(0, cssW - pipW - 16);
          const yBottom = Math.max(0, cssH - pipH - 130);
          if (cssW >= 420 && cssH >= 320 && dpr > 0) {
            pipCamera.aspect = pipW / pipH;
            pipCamera.updateProjectionMatrix();
            pipCamera.position.set(pipTarget[0] + 6, pipTarget[2] + 9.5, pipTarget[1] + 6);
            pipCamera.lookAt(pipTarget[0], pipTarget[2] + 0.4, pipTarget[1]);
            renderer.setScissorTest(true);
            renderer.setScissor(x, yBottom, pipW, pipH);
            renderer.setViewport(x, yBottom, pipW, pipH);
            renderer.clearDepth();
            renderer.render(scene, pipCamera);
            renderer.setScissorTest(false);
            renderer.setViewport(0, 0, cssW, cssH);
          }
        }
        // Straight after the render, in the same frame: the afterimage is a copy
        // of the canvas just drawn, and the drawing buffer is gone by the next task.
        flashLayer.frame(dt, renderer.domElement);
        audioRef.current?.setMuffle(flashLayer.state.alpha);
        // The .mp4 export, fed here for the same reason: the frame is only
        // readable in the task that drew it. The scope is drawn on, since on
        // screen it is DOM over the canvas rather than in it.
        const exporting = exportRef.current;
        if (exporting) {
          const demo = demoPlayerRef.current;
          const live = (demo.isPlaying || demo.ended) && !document.hidden;
          exporting.setActive(live);
          if (live) {
            const view = replayViewRef.current;
            const zoom = !cleanViewRef.current && view && view.scoped > 0 ? view.zoom : 0;
            exporting.frame(renderer.domElement, zoom);
          }
          if (demo.ended) finishExport();
        }

        const cpuMs = performance.now() - workStart;
        frameStats.push(dt * 1000);
        cpuStats.push(cpuMs);
        gpuTimer?.poll((gpuMs) => {
          frameStats.pushGpu(gpuMs);
          benchRef.current?.run.recordGpu(gpuMs);
        });
        if (session) {
          const traffic = channelTraffic('hassault');
          session.netStats.sample(traffic.in, traffic.out, now);
        }
        if (bench) {
          bench.run.size = [renderer.domElement.width, renderer.domElement.height];
          bench.run.record({
            frameMs: dt * 1000,
            cpuMs,
            drawCalls: renderer.info.render.calls,
            triangles: renderer.info.render.triangles,
          });
          if (bench.run.done) {
            benchRef.current = null;
            bench.done(bench.run.result());
          }
        }

        // Track trick-jump / bhop peak horizontal airspeed and vertical apex gain.
        const curHoriz = Math.hypot(player.velX, player.velY);
        if (player.onGround) {
          if (!jumpWasGrounded) {
            if (jumpTakeoffXY) {
              const dist = Math.hypot(player.x - jumpTakeoffXY[0], player.y - jumpTakeoffXY[1]);
              if (dist > 2.0) lastJumpDist = Math.round(dist * 10) / 10;
              jumpTakeoffXY = null;
            }
            if (airPeakSpeed > 19.5 || airPeakGain > 3.6) {
              jumpPeakDisplay = {
                speed: Math.round(airPeakSpeed * 10) / 10,
                gain: Math.round(airPeakGain * 10) / 10,
              };
              jumpPeakTtl = 1.8;
            }
          }
          jumpTakeoffZ = player.z;
          airPeakSpeed = curHoriz;
          airPeakGain = 0;
        } else {
          if (jumpWasGrounded) {
            jumpTakeoffXY = [player.x, player.y];
          }
          if (curHoriz > airPeakSpeed) airPeakSpeed = curHoriz;
          const gain = player.z - jumpTakeoffZ;
          if (gain > airPeakGain) airPeakGain = gain;
          if (airPeakSpeed > 19.5 || airPeakGain > 3.6) {
            jumpPeakDisplay = {
              speed: Math.round(airPeakSpeed * 10) / 10,
              gain: Math.round(airPeakGain * 10) / 10,
            };
            jumpPeakTtl = 1.8;
          }
        }
        jumpWasGrounded = player.onGround;
        if (jumpPeakTtl > 0) {
          jumpPeakTtl -= dt;
          if (jumpPeakTtl <= 0) jumpPeakDisplay = null;
        }

        fpsAccum += dt;
        fpsFrames += 1;
        hudAccum += dt;
        speedAccum += dt;
        const isJumpMap = info?.name === 'hd_jump';
        const showSpeedNow = isJumpMap || consoleRegistry.getBool('hud.speedometer');
        if (isJumpMap) {
          const cleared = checkStageGoal(
            player.x,
            player.y,
            player.z,
            player.onGround,
            completedStagesRef.current,
          );
          if (cleared) {
            completedStagesRef.current.add(cleared.id);
            stageToastRef.current = { stage: cleared, ttl: 2.8 };
          }
          if (stageToastRef.current) {
            stageToastRef.current.ttl -= dt;
            if (stageToastRef.current.ttl <= 0) stageToastRef.current = null;
          }
        }
        if (speedAccum >= 0.05) {
          speedAccum = 0;
          if (!showSpeedNow) {
            setJumpHud((prev) => (prev === null ? prev : null));
          } else {
            const spd = Math.round(Math.hypot(player.velX, player.velY) * 10) / 10;
            const cw = player.onGround
              ? Math.max(0, Math.round((0.25 - (player.t - player.landedAt)) * 100) / 100)
              : 0;
            const holdingSlot = online
              ? session?.state.you?.weapon
              : rangeRef.current?.selfState().weapon;
            const holdingKnife =
              holdingSlot != null && weapons[holdingSlot]?.id === 'knife';
            const tech = activeTechniqueTag({
              speed: spd,
              onGround: player.onGround,
              crouch: player.crouch,
              chainWindow: cw,
              holdingKnife,
              inWater: world ? player.z < world.waterlevel : false,
              onLadder:
                world && world.ladders
                  ? world.ladders.some(
                      (l) =>
                        player.z >= l.base - 1 &&
                        player.z <= l.top &&
                        Math.hypot(l.x - player.x, l.y - player.y) <= 2.0,
                    )
                  : false,
            });
            const kset = keysRef.current;
            setJumpHud({
              speed: spd,
              chainWindow: cw,
              lastJumpDist,
              lastJumpGain: Math.round(airPeakGain * 10) / 10,
              technique: tech,
              hasCheckpoint: Boolean(checkpointRef.current),
              keys: {
                w: kset.has('forward'),
                a: kset.has('left'),
                s: kset.has('back'),
                d: kset.has('right'),
                jmp: kset.has('jump'),
                ctl: crouchRef.current || player.crouch > 0.2,
              },
              isJumpMap,
              stage: isJumpMap ? stageAt(player.x, player.y, player.z) : null,
              clearedCount: completedStagesRef.current.size,
              toastStage: stageToastRef.current?.stage ?? null,
            });
          }
        }
        if (hudAccum >= 0.25) {
          const nextFps = Math.round(fpsFrames / Math.max(fpsAccum, 1e-6));
          const nextX = Math.round(player.x * 10) / 10;
          const nextY = Math.round(player.y * 10) / 10;
          const nextZ = Math.round(player.z * 10) / 10;
          const nextSpeed = Math.round(Math.hypot(player.velX, player.velY) * 10) / 10;
          const nextCrouch = Math.round(player.crouch * 10) / 10;
          const nextYaw = Math.round(player.yaw * 100) / 100;
          const nextErr = Math.round((session ? session.predictor.lastError : 0) * 100) / 100;
          const nextStamina = Math.round(player.stamina ?? 100);
          const nextSprinting = player.isSprinting ?? false;
          const nextSliding = player.isSliding ?? false;
          const nextJumpPeak = jumpPeakDisplay;
          const nextShowSpeed =
            info?.name === 'hd_jump' || consoleRegistry.getBool('hud.speedometer');
          const nextChainWindow = player.onGround
            ? Math.max(0, Math.round((0.25 - (player.t - player.landedAt)) * 100) / 100)
            : 0;
          const nextLastJumpDist = lastJumpDist;
          const nextHasCp = Boolean(checkpointRef.current);
          // What was drawn this frame, across every pass — not the collision
          // mesh's count, which this used to show and which never changed.
          const nextTris = renderer.info.render.triangles;
          setHud((h) => {
            if (
              h.fps === nextFps &&
              h.triangles === nextTris &&
              h.x === nextX &&
              h.y === nextY &&
              h.z === nextZ &&
              h.onGround === player.onGround &&
              h.speed === nextSpeed &&
              h.crouch === nextCrouch &&
              h.yaw === nextYaw &&
              h.error === nextErr &&
              h.stamina === nextStamina &&
              h.isSprinting === nextSprinting &&
              h.isSliding === nextSliding &&
              h.jumpPeak?.speed === nextJumpPeak?.speed &&
              h.jumpPeak?.gain === nextJumpPeak?.gain &&
              h.showSpeedometer === nextShowSpeed &&
              h.chainWindow === nextChainWindow &&
              h.lastJumpDist === nextLastJumpDist &&
              h.hasCheckpoint === nextHasCp
            ) {
              return h;
            }
            return {
              ...h,
              fps: nextFps,
              triangles: nextTris,
              x: nextX,
              y: nextY,
              z: nextZ,
              onGround: player.onGround,
              speed: nextSpeed,
              crouch: nextCrouch,
              yaw: nextYaw,
              error: nextErr,
              stamina: nextStamina,
              isSprinting: nextSprinting,
              isSliding: nextSliding,
              jumpPeak: nextJumpPeak,
              showSpeedometer: nextShowSpeed,
              chainWindow: nextChainWindow,
              lastJumpDist: nextLastJumpDist,
              hasCheckpoint: nextHasCp,
            };
          });
          fpsAccum = 0;
          fpsFrames = 0;
          hudAccum = 0;
        }
      };
      raf = requestAnimationFrame(frame);

      /**
       * Park the render loop entirely.
       *
       * Not the same as skipping the draw. While the native client is playing
       * this scene is invisible behind the companion overlay, but a scheduled
       * `requestAnimationFrame` still wakes the webview's compositor at display
       * rate on the very GPU the game is trying to have to itself. The scene,
       * its geometry and the pools all stay resident, so `resume` puts the map
       * back on the next frame rather than rebuilding it.
       */
      const suspend = () => {
        if (suspended) return;
        suspended = true;
        cancelAnimationFrame(raf);
        raf = 0;
      };

      const resume = () => {
        if (!suspended) return;
        suspended = false;
        // Before re-arming, not after: `now - last` would otherwise be the whole
        // length of the native match. `step` clamps its own `dt`, but the FPS
        // accumulator and `backdrop.update(elapsed)` do not.
        last = performance.now();
        raf = requestAnimationFrame(frame);
      };

      const setFov = (degrees: number) => {
        camera.fov = degrees;
        camera.updateProjectionMatrix();
      };

      sceneRef.current = {
        setMesh,
        setFov,
        setGraphics,
        suspend,
        resume,
        avatars,
        weapon: viewmodel,
        reveal,
        backdrop,
        camera: camera as never,
        prewarm: async () => {
          const target = post.sceneTarget(postSettings(), canvasAntialias);
          // The operators alongside the map: on the range the dummies appear
          // the moment the map does, and the first body drawn would otherwise
          // compile its programs on that frame. Waited for only so long — a
          // slow model download must not hold the map.
          const operators = (async () => {
            const arrived = await Promise.race([
              avatars.loaded.then(() => true),
              new Promise<boolean>((r) => setTimeout(() => r(false), OPERATOR_WAIT_MS)),
            ]);
            if (!arrived) return;
            const bodies = avatars.warmupBodies();
            try {
              for (const body of bodies.roots) await prewarm(renderer, body, camera, target, scene);
            } finally {
              bodies.dispose();
            }
          })();
          // The photo maps too, or they arrive after the reveal and the frame
          // that first draws them uploads every one (Bank: 69 textures, a
          // 300 ms frame). Waited for only so long; ones later than that are
          // still uploaded paced, just not behind the loading screen.
          const map = (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              photosPending,
              new Promise((r) => {
                timer = setTimeout(r, PHOTO_WAIT_MS);
              }),
            ]);
            clearTimeout(timer);
            await prewarm(renderer, scene, camera, target);
          })();
          try {
            await Promise.all([map, operators]);
          } finally {
            // Shown now it has linked (see `setMesh`), and its shadows drawn:
            // the shadow map is redrawn on demand, and the last one was drawn
            // without it.
            if (world3dGroup && !world3dGroup.visible) {
              world3dGroup.visible = true;
              renderer.shadowMap.needsUpdate = true;
            }
          }
        },
      };
      // If a native match is already in flight, this loop is born parked. The
      // effect keyed on `nativeRunning` cannot do it: it ran before this scene
      // existed, so without this a scene rebuilt mid-match would come up armed
      // and stay that way until the native window exited.
      if (nativeRunningRef.current) suspend();

      // Unblocks the map load, which has been waiting rather than polling.
      sceneReadyRef.current?.resolve();

      cleanup = () => {
        cancelAnimationFrame(raf);
        observer.disconnect();
        gpuTimer?.dispose();
        perfProbeRef.current = null;
        benchRef.current = null;
        const ceilingObj = scene.getObjectByName('hd-ceiling-grid') as
          | import('three').LineSegments
          | undefined;
        if (ceilingObj) {
          ceilingObj.geometry.dispose();
          (ceilingObj.material as import('three').Material).dispose();
          scene.remove(ceilingObj);
        }
        avatars.dispose();
        effects.dispose();
        decals.dispose();
        arcLine.dispose();
        lineupOverlay.dispose();
        nadePool.dispose();
        itemPool.dispose();
        kitPool.dispose();
        dropPool.dispose();
        water?.dispose();
        ladders?.dispose();
        viewmodel.dispose();
        backdrop.dispose();
        if (mesh) mesh.geometry.dispose();
        if (world3dGroup) scene.remove(world3dGroup);
        if (sky) {
          sky.geometry.dispose();
          (sky.material as import('three').Material).dispose();
        }
        for (const lamp of lampPool) lamp.dispose();
        dropMapEnvironment();
        material.dispose();
        detail.dispose();
        post.dispose();
        renderer.dispose();
        renderer.domElement.remove();
        sceneRef.current = null;
      };
    });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, []);

  // ---- load the selected map ------------------------------------------------------

  useEffect(() => {
    if (!mapName) return;
    let cancelled = false;
    let revealRaf = 0;
    setError(null);
    // A new map re-runs the download, mesh and build stages. `renderer` and
    // `install` stay done — they are not per-map work.
    setProgress((p) => ({ ...p, map: 0, mesh: 0, reveal: 0 }));
    shownMapRef.current = null;
    setBytes({ loaded: 0, total: null });

    void (async () => {
      try {
        // Sequential, not `Promise.all`: the metadata is cheap and tells us how
        // big the grid should be, which is what makes the byte counter meaningful
        // before the first chunk lands.
        const mapInfo = await getMapInfo(mapName);
        if (cancelled) return;
        const expected = mapInfo.ssize * mapInfo.ssize * 9;
        setBytes({ loaded: 0, total: expected });

        const cubes = await getMapCubes(mapName, (loaded, total) => {
          if (cancelled) return;
          const size = total ?? expected;
          setBytes({ loaded, total: size });
          setProgress((p) => advance(p, { map: size > 0 ? loaded / size : 1 }));
        });
        if (cancelled) return;
        setProgress((p) => advance(p, { map: 1 }));

        const is3D = mapInfo.format === 'gltf';
        let world3d: World3D | null = null;
        if (is3D) {
          const THREE = await loadThree();
          world3d = await loadWorld3D(THREE, mapInfo);
        }
        world3dRef.current = world3d;

        const world = new World(mapInfo, cubes);
        worldRef.current = world;
        setInfo(mapInfo);

        const pendingSpawn = pendingSpawnRef.current;
        pendingSpawnRef.current = null;
        // The map's own spawn entities, which are what the server spawns a match
        // from, modelled map or not.
        const spawn = pendingSpawn ?? world.spawns()[0];

        if (spawn) {
          // A map row is a cell, grounded on the grid exactly as a match grounds
          // it (`spawnAt`); a pending spawn on a modelled map (a teleport) is
          // already exactly where it means.
          playerRef.current =
            pendingSpawn && is3D
              ? createPlayer(spawn.x, spawn.y, spawn.z, ((spawn.yaw ?? 0) * Math.PI) / 180)
              : spawnAt(world, { ...spawn, yaw: spawn.yaw ?? null });
        } else {
          playerRef.current = createPlayer(world.ssize / 2, world.ssize / 2, 0);
        }

        // Await the renderer rather than poll for it. The two loads are genuinely
        // concurrent, and the retry loop this replaces would silently drop the
        // mesh on a machine slow enough to exhaust its attempts.
        await sceneReadyRef.current?.promise;
        if (cancelled) return;
        const scene = sceneRef.current;
        if (!scene) return;

        const triangles = scene.setMesh(world, world3d);
        setHud((h) => ({ ...h, triangles }));
        // Before the loading screen lets go: every program and texture the map
        // needs, so the first look down a new corridor is not a stall.
        await scene.prewarm();
        if (cancelled) return;
        shownMapRef.current = mapName;
        setProgress((p) => advance(p, { mesh: 1 }));

        // The build. Runs on its own clock rather than on load progress: the map
        // is already here by now, and the point of the animation is to show the
        // world arriving, not to stall until it has.
        if (is3D || prefersReducedMotion()) {
          scene.reveal.complete();
          setProgress((p) => advance(p, { reveal: 1 }));
          return;
        }
        const startedAt = performance.now();
        const tick = (now: number) => {
          if (cancelled) return;
          const t = Math.min(1, (now - startedAt) / REVEAL_MS);
          scene.reveal.set(t);
          setProgress((p) => advance(p, { reveal: t }));
          if (t < 1) revealRaf = requestAnimationFrame(tick);
        };
        revealRaf = requestAnimationFrame(tick);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
      cancelAnimationFrame(revealRaf);
    };
  }, [mapName]);

  // Changing map while in a match would put us in a room simulating a different
  // world, so the match is left rather than silently desynced.
  useEffect(() => {
    const session = sessionRef.current;
    if (session && session.state.status === 'joined' && session.state.map !== mapName) {
      session.leave();
    }
  }, [mapName]);

  // ---- input ----------------------------------------------------------------------

  // Guarded on the phase, not on the overlay's visibility. The boot overlay has
  // real inputs in it, and the pre-existing "click to play" layer is deliberately
  // `pointerEvents: none` so clicks fall through to this handler — so without the
  // guard, clicking an email field would grab the pointer instead of focusing it.
  // It must be the handler and not the markup, because Esc during play returns to
  // the unlocked state and re-arms this exact path.
  // Capture is the shell's, not ours: while it is held the keymap resolves only
  // this view's own bindings, so `t`/`n`/`b`/`mod+1..9` stop reaching the frame
  // mid-match. Releasing runs `onRelease` exactly once no matter who triggered it
  // — the Escape ladder, focus moving to another pane, or unmount.
  const capture = useCapture({
    mode: 'full',
    // Escape belongs to the game (its own menu); holding it gives the mouse back
    // where the host allows it. The HUD says which of the two is actually live.
    escape: 'passthrough',
    // Ask for the OS's own chords too — alt+tab, alt+f4 — so a fullscreen match
    // isn't lost to a mistimed thumb. Three gates stand between asking and
    // getting it (Chromium, document fullscreen, and a setting that is off by
    // default), so this is a preference, not a promise; `lockSystemKeys` decides.
    systemKeys: true,
    instanceId: useContext(PaneInstanceContext),
    viewId: 'hassault.play',
    onRelease: () => {
      if (!standalone) unlockEscape();
      if (document.pointerLockElement) document.exitPointerLock?.();
      setLocked(false);
      lockedRef.current = false;
      lastMousePosRef.current = null;
    },
  });
  const requestCapture = capture.request;
  const releaseCapture = capture.release;

  /** Take the mouse and the keyboard. The one path into playing, from a click on
   * the canvas and from the pause menu's Resume alike. */
  const grabInput = useCallback(() => {
    if (!acceptsGameInput(phaseRef.current)) return;
    // In the dashboard nothing is played here, so the only thing the mouse can be
    // wanted for is flying a replay's drone camera. A pane that took pointer lock
    // and the shell's keyboard for anything else would be the in-pane client
    // coming back through a side door.
    if (!standalone && !isReplayingRef.current) return;
    setLocked(true);
    lockedRef.current = true;
    lastMousePosRef.current = null;
    const canvas = mountRef.current?.querySelector('canvas');
    if (canvas) {
      try {
        const locked = canvas.requestPointerLock({ unadjustedMovement: true }) as
          | Promise<void>
          | undefined;
        if (locked && typeof locked.catch === 'function') {
          locked.catch(() => {
            try {
              const fallback = canvas.requestPointerLock() as Promise<void> | undefined;
              if (fallback && typeof fallback.catch === 'function') {
                fallback.catch(() => {});
              }
            } catch {}
          });
        }
      } catch {
        try {
          const fallback = canvas.requestPointerLock() as Promise<void> | undefined;
          if (fallback && typeof fallback.catch === 'function') {
            fallback.catch(() => {});
          }
        } catch {}
      }
      try {
        canvas.focus();
      } catch {}
    }
    requestCapture();
    // Take as much of the keyboard as this host allows. Degrades to the
    // Escape-only lock — which the hold-to-release gesture needs — whenever the
    // system-key gates aren't all open. See lockSystemKeys. Standalone, the page
    // owns the lock (it follows fullscreen in assault-web's App), so a menu
    // round-trip never drops it.
    if (!standalone) void lockSystemKeys();
  }, [requestCapture, standalone]);

  const resumeGame = useCallback(() => {
    setMenuOpen(false);
    menuOpenRef.current = false;
    onResumeRef.current?.();
    grabInput();
  }, [grabInput]);

  const onCanvasClick = useCallback(() => {
    if (isReplayingRef.current && !demoPlayerRef.current.freecam.active) return;
    if (menuOpenRef.current) {
      resumeGame();
      return;
    }
    onResumeRef.current?.();
    grabInput();
  }, [grabInput, resumeGame]);

  /**
   * Open the pause menu, giving the mouse and keyboard back so it can be used.
   *
   * Called from Escape, which arrives by one of two routes depending on the host:
   * with Keyboard Lock the shell's ladder hands the tap to the pane, and without
   * it the ladder releases capture instead and the browser drops pointer lock on
   * its own. Both end here, so the menu opens either way — see `keymap/dispatch`.
   */
  const openMenu = useCallback(() => {
    hadPointerLockRef.current = false;
    setMenuOpen(true);
    menuOpenRef.current = true;
    setLocked(false);
    lockedRef.current = false;
    lastMousePosRef.current = null;
    keysRef.current.clear();
    shotsRef.current?.release();
    // Coming back from the menu at 4× with no memory of having scoped is a
    // disorienting way to resume, and the FOV is the one piece of state here
    // whose cause is invisible.
    shotsRef.current?.unscope();
    setShowScores(false);
    if (document.pointerLockElement) document.exitPointerLock?.();
    releaseCapture();
  }, [releaseCapture]);

  const openMenuRef = useRef(openMenu);
  openMenuRef.current = openMenu;
  const resumeGameRef = useRef(resumeGame);
  resumeGameRef.current = resumeGame;
  const grabInputRef = useRef(grabInput);
  grabInputRef.current = grabInput;
  const onResumeRef = useRef(props.onResume);
  onResumeRef.current = props.onResume;

  useEffect(() => {
    const el = mountRef.current;
    if (!el) return;
    const isLocked = () =>
      (document.pointerLockElement === el.querySelector('canvas') || lockedRef.current) &&
      !menuOpenRef.current &&
      phaseRef.current === 'playing';

    const onPointerLockChange = () => {
      const isDocLocked = document.pointerLockElement === el.querySelector('canvas');
      if (isDocLocked) {
        hadPointerLockRef.current = true;
        setLocked(true);
        lockedRef.current = true;
      } else if (!isDocLocked && !document.pointerLockElement) {
        // The console releases the lock on purpose; only a release nobody asked
        // for (the browser's Escape) is a request for the pause menu.
        if (
          hadPointerLockRef.current &&
          lockedRef.current &&
          !menuOpenRef.current &&
          !consoleOpenRef.current
        ) {
          hadPointerLockRef.current = false;
          openMenuRef.current();
        }
      }
    };
    const onMouseMove = (e: MouseEvent) => {
      if (!isLocked()) return;
      if (showCalloutWheelRef.current) {
        pingDeltaRef.current.x += e.movementX;
        pingDeltaRef.current.y += e.movementY;
        const sel = getCalloutFromDelta(pingDeltaRef.current.x, pingDeltaRef.current.y);
        setCalloutSelected(sel);
      }
      if (demoPlayerRef.current.freecam.active) {
        demoPlayerRef.current.freecam.update(0.016, {
          yawDelta: (e.movementX || 0) * sensitivityRef.current * 0.1,
          pitchDelta: -(e.movementY || 0) * sensitivityRef.current * 0.1,
        });
        return;
      }
      // Raw uncapped pointer-lock mouse deltas (matching GoldSrc / Xash3D calculateMouseEvent)
      let dx = e.movementX ?? 0;
      let dy = e.movementY ?? 0;

      // Only fall back to clientX/Y deltas when pointer lock is not active (e.g. legacy browsers)
      if (!document.pointerLockElement && dx === 0 && dy === 0) {
        if (lastMousePosRef.current) {
          dx = e.clientX - lastMousePosRef.current.x;
          dy = e.clientY - lastMousePosRef.current.y;
        }
      }
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };

      if (dx === 0 && dy === 0) return;

      // Apply look with true 1:1 linearity — no artificial clamp wall!
      applyLook(playerRef.current, dx, dy, sensitivityRef.current);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (!isLocked()) {
        // This listener is on `document`, so it sees every press in the app — the
        // pause menu's buttons included. Re-grabbing the pointer on mousedown
        // there locks it before the click lands, which is why Settings (and
        // anything else in the menu) only worked when the timing was kind. A
        // press re-takes input only when it is on the game surface itself and
        // nothing else owns the mouse; the overlays carry their own onClick.
        if (
          menuOpenRef.current ||
          consoleOpenRef.current ||
          chatOpenRef.current ||
          !(e.target instanceof Node && el.contains(e.target))
        ) {
          return;
        }
        grabInputRef.current();
        return;
      }
      const liveState = sessionRef.current?.state;
      if (
        liveState?.status === 'joined' &&
        liveState.you &&
        !liveState.you.alive &&
        !isReplayingRef.current
      ) {
        if (e.button === 0 || e.button === 2) {
          e.preventDefault();
          spectateIdxRef.current += e.button === 2 ? -1 : 1;
        }
        return;
      }
      // **With a grenade in hand the mouse means throw and toss.** Left is the
      // full overhand throw, right is the short underhand lob — the two the
      // server has always known about, now on the two buttons a hand is already
      // on rather than on `G` and `H`.
      //
      // This is why selecting a grenade *equips* it rather than merely readying
      // one: a global right-click toss would take the scope away from the
      // sniper, whose whole identity is that scope.
      if (nadesRef.current?.equipped) {
        if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
        e.preventDefault();
        const lob = e.button !== 0;
        const fixedPower = e.button === 1 ? 0.72 : undefined;
        if (nadesRef.current.pullPin(lob, fixedPower)) {
          audioRef.current?.own('reload_magout', 0.55);
        }
        return;
      }
      // Right is the scope for firearms, and heavy stab for the knife!
      if (e.button === 2) {
        e.preventDefault();
        if (shotsRef.current?.isKnife) {
          shotsRef.current.pressAlt();
        } else {
          shotsRef.current?.cycleScope();
        }
        return;
      }
      if (e.button !== 0) return;
      e.preventDefault();
      shotsRef.current?.press();
    };
    const onMouseUp = (e: MouseEvent) => {
      if ((e.button === 0 || e.button === 1 || e.button === 2) && nadesRef.current?.pinPulled) {
        nadesRef.current.releasePin();
      }
      if (e.button === 0) shotsRef.current?.release();
      if (e.button === 2 && shotsRef.current?.isKnife) shotsRef.current?.releaseAlt();
    };
    // Pointer lock suppresses the context menu in most browsers, but not all and
    // not on every platform — and one that opens mid-firefight steals the
    // pointer. Cheap insurance for a button the game now uses.
    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onWheel = (e: WheelEvent) => {
      if (!isLocked()) return;
      e.preventDefault();
      if (demoPlayerRef.current.freecam.active) {
        demoPlayerRef.current.freecam.update(0.016, {
          fovDelta: e.deltaY > 0 ? 2.5 : -2.5,
        });
        return;
      }
      nadesRef.current?.holster();
      shotsRef.current?.cycle(e.deltaY > 0 ? 1 : -1);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // The chat input owns the keyboard while it is open — first, before even
      // the console's backquote, or typing ` would open the console and W would
      // walk. Escape closes it here because this listener sees the key before
      // the input does.
      if (chatOpenRef.current) {
        if (e.code === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setChatChannel(null);
        }
        return;
      }
      // Backquote (`) or Tilde (~) opens/closes the developer console
      if (e.code === 'Backquote' || (e.key === '`' && !e.ctrlKey && !e.altKey)) {
        e.preventDefault();
        if (consoleOpenRef.current) {
          setConsoleOpen(false);
          if (!menuOpenRef.current) grabInputRef.current();
        } else {
          // Mark it open *before* letting go of the pointer: the
          // pointerlockchange that follows reads the ref, and would otherwise
          // take the release for an Escape and open the pause menu behind us.
          consoleOpenRef.current = true;
          hadPointerLockRef.current = false;
          setLocked(false);
          lockedRef.current = false;
          keysRef.current.clear();
          if (document.pointerLockElement) document.exitPointerLock?.();
          setConsoleOpen(true);
        }
        return;
      }
      if (consoleOpenRef.current) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setConsoleOpen(false);
          if (!menuOpenRef.current) grabInputRef.current();
        }
        return;
      }

      // Clean View toggle (Ctrl+H / Cmd+H) for zero-HUD cinematic capture
      if (e.code === 'KeyH' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setCleanView((cv) => !cv);
        return;
      }

      // Replay Drone Freecam toggle (F3 or C during replay)
      if (isReplayingRef.current && (e.code === 'F3' || e.code === 'KeyC')) {
        e.preventDefault();
        toggleFreecamRef.current();
        return;
      }

      // Escape (or KeyP as an alternative pause/menu shortcut) is the pause menu,
      // and it is handled while *not* pointer-locked as well as while locked.
      const isInput =
        e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (isInput) {
        if (e.code === 'Escape') {
          e.preventDefault();
          (e.target as HTMLElement).blur();
        }
        return;
      }

      const isMenuKey =
        e.code === 'Escape' ||
        (e.code === 'KeyP' &&
          !codesRef.current.has('KeyP') &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.metaKey);

      if (isMenuKey) {
        if (e.code === 'Escape' && showBuyRef.current) {
          e.preventDefault();
          setShowBuy(false);
          setBuyGroup(null);
          return;
        }
        e.preventDefault();
        if (menuOpenRef.current) resumeGameRef.current();
        else if (phaseRef.current === 'playing') openMenuRef.current();
        return;
      }
      if (!isLocked()) {
        const unlockedAction = codesRef.current.get(e.code);
        if (unlockedAction === 'voice') {
          e.preventDefault();
          if (!e.repeat) {
            lobbyVoice.setTalking(true);
            sessionRef.current?.sendVoice(true);
          }
          keysRef.current.add('voice');
        }
        return;
      }
      // Quick practice checkpoints ([ save / ] load) on offline, Practice, or hd_jump
      if (
        !e.repeat &&
        (e.code === 'BracketLeft' || e.code === 'BracketRight') &&
        (sessionRef.current?.state.status !== 'joined' ||
          Boolean(sessionRef.current?.state.roomSettings?.practice) ||
          mapNameRef.current === 'hd_jump')
      ) {
        e.preventDefault();
        const p = playerRef.current;
        if (e.code === 'BracketLeft') {
          checkpointRef.current = { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch };
        } else if (checkpointRef.current) {
          const cp = checkpointRef.current;
          p.x = cp.x;
          p.y = cp.y;
          p.z = cp.z;
          p.velX = 0;
          p.velY = 0;
          p.velZ = 0;
          p.yaw = cp.yaw;
          p.pitch = cp.pitch;
          if (
            sessionRef.current?.state.status === 'joined' &&
            sessionRef.current?.state.roomSettings?.practice
          ) {
            sessionRef.current.sendConsole(
              `player.teleport(${cp.x.toFixed(2)}, ${cp.y.toFixed(2)}, ${cp.z.toFixed(2)})`,
            );
          }
        }
        return;
      }
      const action = codesRef.current.get(e.code);
      // Only swallow keys the game is actually bound to, so the command palette
      // and every other shortcut keep working when the pointer isn't locked — and
      // an unbound key keeps working even when it is.
      if (!action) return;
      e.preventDefault();
      if (e.repeat) return;
      if (action === 'chatAll' || action === 'chatTeam') {
        // Only in a match: there is nobody to talk to in Train. Movement held at
        // the moment the box opens is released, or you would keep walking while
        // you type.
        if (sessionRef.current?.state.status === 'joined') {
          keysRef.current.clear();
          if (!crouchToggleRef.current) crouchRef.current = false;
          shotsRef.current?.release();
          setChatChannel(action === 'chatTeam' ? 'team' : 'all');
        }
        return;
      }
      if (action === 'voice') {
        lobbyVoice.setTalking(true);
        sessionRef.current?.sendVoice(true);
      }
      if (action === 'noclip') noclipRef.current = !noclipRef.current;
      if (action === 'jumpThrow' && nadesRef.current?.equipped) {
        if (nadesRef.current.jumpThrow()) {
          audioRef.current?.own('reload_magout', 0.6);
        }
      }
      if (action === 'rethrowNade') sessionRef.current?.rethrowNade();
      if (action === 'clearNades') {
        sessionRef.current?.clearNades();
        predictedLandRef.current = null;
      }
      if (action === 'reload') shotsRef.current?.requestReload();
      // An edge, drained by the frame loop onto exactly one command.
      if (action === 'drop') pendingDropRef.current = true;
      // Purely local — see `WeaponViewModel.inspect`. It is never a command, so
      // it needs no server, works in Train, and costs the wire nothing.
      if (action === 'inspect') sceneRef.current?.weapon.inspect();
      if (action === 'ping') {
        if (pingHoldTimerRef.current) clearTimeout(pingHoldTimerRef.current);
        pingDeltaRef.current = { x: 0, y: 0 };
        setCalloutSelected('spotted');
        pingHoldTimerRef.current = setTimeout(() => {
          setShowCalloutWheel(true);
        }, 200);
      }
      if (action === 'scores') setShowScores(true);
      if (action === 'radarZoom') setRadarZoom(true);
      if (action === 'buy') {
        if (showBuyRef.current) {
          setShowBuy(false);
          setBuyGroup(null);
        } else {
          buyPressedAtRef.current = performance.now();
          setShowBuy(true);
        }
        keysRef.current.add(action);
        return;
      }
      // While the menu is open, the number row buys instead of selecting.
      if (showBuyRef.current) {
        const key = BUY_KEYS.indexOf(e.code);
        if (key >= 0) {
          const state = sessionRef.current?.state;
          const team = state?.peers.find((p) => p.id === state.playerId)?.team;
          const next = pressBuyKey(
            buyGroups(state?.mode?.catalog ?? [], team, state?.you?.mode?.attacking === true),
            buyGroupRef.current,
            key === 9 ? 0 : key + 1,
          );
          setBuyGroup(next.open);
          if (next.buy >= 0) {
            pendingBuyRef.current = next.buy;
            if (!keysRef.current.has('buy')) {
              setShowBuy(false);
            }
          }
          keysRef.current.add(action);
          return;
        }
      }
      if (
        action === 'jump' &&
        sessionRef.current?.state.status === 'joined' &&
        sessionRef.current.state.you &&
        !sessionRef.current.state.you.alive &&
        !isReplayingRef.current
      ) {
        spectateIdxRef.current += 1;
        return;
      }
      // Two modes, one ref. In hold mode the key up clears it; in toggle mode
      // nothing does but the next press, which is exactly why crouch cannot live
      // in `keysRef` with the rest of the movement keys.
      if (action === 'crouch') {
        crouchRef.current = crouchToggleRef.current ? !crouchRef.current : true;
      }
      if (action === 'quickswitch') {
        nadesRef.current?.holster();
        shotsRef.current?.quickSwitch();
      }
      if (action.startsWith('weapon')) {
        // A weapon key puts the grenade away — the counterpart of a number key
        // taking one out. Purely cosmetic on the wire: `holster` sets no slot.
        nadesRef.current?.holster();
        // 1 primary, 2 secondary, 3 knife (`ShotController.selectKey`).
        shotsRef.current?.selectKey(Number(action.slice(6)));
      }
      // Selecting **equips**: the weapon goes down and the two mouse buttons
      // become throw and toss. Picking a grenade and choosing the moment are
      // still two decisions — the second one is now a click rather than a
      // second key on the other side of the keyboard.
      const nadeSlot = NADE_ACTIONS.findIndex((n) => n.action === action);
      if (nadeSlot >= 0) nadesRef.current?.equip(nadeSlot);
      // Edge-triggered here, at the key, and not read from `keysRef` in the
      // frame loop: `throw` rides on a movement command, so a held key read as a
      // level would set the flag sixty times a second. `e.repeat` is already
      // filtered above, which is what makes this one press.
      // Still bound, and still working: a player who has rebound the mouse, or
      // simply learned these, should not lose them because the default moved.
      // Only with a grenade in hand, though: `press` drops it otherwise.
      if (action === 'throw') nadesRef.current?.press(false, 1.0);
      if (action === 'lob') nadesRef.current?.press(true, 0.42);
      keysRef.current.add(action);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      // Resolved through the *current* map on the way up too, and tolerant of a
      // rebind mid-press: the action a key added is the action it removes, and a
      // key rebound while held simply leaves its old action stuck until the next
      // release — which `clear()` on unlock and on blur already covers.
      const action = codesRef.current.get(e.code);
      if (!action) return;
      if (action === 'voice') {
        lobbyVoice.setTalking(false);
        sessionRef.current?.sendVoice(false);
      }
      if (action === 'scores') setShowScores(false);
      if (action === 'radarZoom') setRadarZoom(false);
      if (action === 'buy') {
        if (performance.now() - buyPressedAtRef.current > 280) {
          setShowBuy(false);
        }
      }
      if (action === 'crouch' && !crouchToggleRef.current) crouchRef.current = false;
      if (action === 'ping') {
        if (pingHoldTimerRef.current) {
          clearTimeout(pingHoldTimerRef.current);
          pingHoldTimerRef.current = null;
        }
        const wasWheel = showCalloutWheelRef.current;
        setShowCalloutWheel(false);
        const kind: PingKind = wasWheel ? calloutSelectedRef.current : 'spotted';

        const world = worldRef.current;
        const player = playerRef.current;
        const session = sessionRef.current;
        const alive =
          !session || session.state.status !== 'joined' || (session.state.you?.alive ?? true);
        if (world && player && acceptsGameInput(phaseRef.current) && alive) {
          const eyeZ = eyeHeight(player);
          const eye: [number, number, number] = [player.x, player.y, eyeZ];
          const aim = aimVector(player.yaw, player.pitch);
          const hitDist = raycastWorld(world, eye, aim, 120.0);
          const px = eye[0] + aim[0] * hitDist;
          const py = eye[1] + aim[1] * hitDist;
          const pz = eye[2] + aim[2] * hitDist;
          pendingPingRef.current = { kind, x: px, y: py, z: pz };
          audioRef.current?.ping(kind);
        }
      }
      keysRef.current.delete(action);
    };
    const onBlur = () => {
      hadPointerLockRef.current = false;
      setLocked(false);
      lockedRef.current = false;
      lastMousePosRef.current = null;
      keysRef.current.clear();
      // A push-to-talk key released while the window was elsewhere never sends
      // its key-up; without this the mic stays open.
      if (lobbyVoice.current.talking) {
        lobbyVoice.setTalking(false);
        sessionRef.current?.sendVoice(false);
      }
      shotsRef.current?.release();
      if (pingHoldTimerRef.current) {
        clearTimeout(pingHoldTimerRef.current);
        pingHoldTimerRef.current = null;
      }
      setShowCalloutWheel(false);
      // Standing up on blur, in hold mode only: a toggled crouch is a deliberate
      // state and losing it because the window lost focus would be a surprise.
      if (!crouchToggleRef.current) crouchRef.current = false;
    };

    document.addEventListener('pointerlockchange', onPointerLockChange);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('contextmenu', onContextMenu);
    el.addEventListener('wheel', onWheel, { passive: false });
    // Capture phase, deliberately. The shell's dispatcher is also on `window` in
    // the capture phase, and when its Escape ladder consumes the key it calls
    // `stopPropagation` — which stops the event reaching any *other* node, and so
    // would stop a bubble-phase listener here from ever seeing Escape. Two
    // listeners on the same node in the same phase both run, so this one does.
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('contextmenu', onContextMenu);
      el.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (!standalone) unlockEscape();
    };
  }, [standalone]);

  useEffect(() => {
    const canvas = mountRef.current?.querySelector('canvas');
    if (canvas) {
      canvas.style.cursor = locked ? 'none' : 'pointer';
    }
  }, [locked]);

  const respawn = useCallback(() => {
    const session = sessionRef.current;
    // In a match the server owns spawn points; asking it keeps everyone's idea
    // of where we are in agreement.
    if (session && session.state.status === 'joined') {
      session.respawn();
      return;
    }
    const world = worldRef.current;
    if (!world) return;
    const spawns = world.spawns();
    const spawn = spawns[Math.floor(Math.random() * spawns.length)];
    if (spawn) playerRef.current = spawnAt(world, spawn);
  }, []);

  /** Enter the world. The one path from any menu to actually playing. */
  const deploy = useCallback(() => {
    setDeployed(true);
    phaseRef.current = 'playing';
    setMenuOpen(false);
    menuOpenRef.current = false;
    // The armoury is another pane; this is the last moment before the gun is in
    // your hands, so it is the right one to ask what you are carrying.
    void refreshSkins();
    grabInput();
  }, [refreshSkins, grabInput]);

  /**
   * Enter the world alone, on the loaded map.
   *
   * Not a match: no server, and noclip available. This is where the movement is
   * learnable — the chained-jump timing and the shoot-jump are exactly the sort
   * of thing to practise before somebody is aiming at you, and the shoot-jump in
   * particular cannot be practised without a working gun, which is why the range
   * exists (`training.ts`). The dummies stand on the map's own spawn points and
   * do not shoot back.
   */
  /**
   * Hand the press to the native client instead of playing it in here.
   *
   * The mode travels with it, which is the whole of B4: without one, every launch
   * was "a match on this map, or open one", so Train dropped a learner into
   * whatever firefight was already running and the bot count the menu had just
   * collected went nowhere.
   *
   * The pane does not go dark waiting for the 1.5s process poll to notice — the
   * route has already spawned the process and returned its pid by the time this
   * resolves, and a menu that sits there for a second and a half after a
   * successful launch reads as a button that did nothing.
   */
  const launchNative = useCallback(
    (opts: Omit<LaunchNativeOptions, 'map_name'> & { map_name?: string }) => {
      sessionRef.current?.leave();
      // Fire-and-watch, not await. When the client has been edited since it was
      // last built the node compiles it first, which is minutes — and this pane
      // is unmounted the instant its tab loses focus, so a promise awaited here
      // was simply dropped and the launch looked like it had stopped. The job
      // lives on the node now, and `useNativeLaunch` reads it back on mount.
      void launcher.launch({ map_name: mapName, max_fps: 240, ...opts });
    },
    [launcher, mapName],
  );

  /**
   * The launch job's own report, folded into the pane's native-process state.
   *
   * Kept as an effect rather than done inside `launchNative` for the reason the
   * hook exists at all: a launch that finishes while this pane is unmounted is
   * adopted when it comes back, and there is no press to hang that on.
   */
  useEffect(() => {
    const res = launcher.result;
    if (!res) return;
    setNativeStatus(launchMessage(res));
    if (res.launched) {
      setNativeRunning(true);
      setNativePid(res.pid);
      // Armed here rather than waiting for the poll to notice: a client that
      // exits within the poll interval would otherwise never be seen running at
      // all, and its launch message would stay up for the session.
      wasRunning.current = true;
    }
  }, [launcher.result]);

  const train = useCallback(
    (drillId: string | null = null) => {
      if (nativeClient) {
        void launchNative(drillId ? { mode: 'train', drill: drillId } : { mode: 'train' });
        return;
      }
      sessionRef.current?.leave();
      shotsRef.current?.reset();
      const range = rangeRef.current;
      const world = worldRef.current;
      if (range) {
        range.reset();
        range.setWeapons(weapons, Math.min(2, weapons.length - 1));
        // The range has no sides: the gun picked on its Range tab, any gun at
        // all, or else the T pick, validated as T.
        // Default hd_jump training to shotgun + knife so Stage 06/08 shoot-jumps
        // work immediately; mouse wheel still cycles every served weapon.
        const gun = rangeGunRef.current;
        if (gun) {
          range.setLoadout(loadoutSlots(weapons, gun));
        } else if (mapNameRef.current === 'hd_jump') {
          const sgIdx = weapons.findIndex((w) => w.id === 'shotgun');
          const pIdx = weapons.findIndex((w) => w.id === 'pistol');
          const kIdx = weapons.findIndex((w) => w.id === 'knife');
          range.setLoadout({
            primary: sgIdx >= 0 ? sgIdx : 0,
            secondary: pIdx >= 0 ? pIdx : 0,
            melee: kIdx >= 0 ? kIdx : 0,
          });
        } else {
          range.setLoadout(loadoutSlots(weapons, loadoutChoice?.t, 't'));
        }
        // Skip aim-range dummies on hd_jump so the jump course stays clear.
        if (world && mapNameRef.current !== 'hd_jump') {
          range.place(world, playerRef.current.x, playerRef.current.y);
        }
        // The map's own items, exactly where a match would put them: the server
        // resolved these heights, so the range never has to.
        if (itemTable && info) {
          range.placeItems(info.items, itemTable.kinds, itemTable.reach);
        }
      }
      drillKeyRef.current = '';
      setDrillStatus(null);
      setDrillBest(false);
      // A drill station has a place to stand; the any-map drill has none. On a
      // modelled map the station is grounded on the grid, as any spawn is.
      // Skipping the move left you in whatever lane you spawned in — on hd_aim,
      // Close — while the Gallery or Long Lane targets moved in a lane you could
      // not see.
      const standAt = (shooter: DrillSpec['shooter']) => {
        if (!shooter) return;
        const world = worldRef.current;
        // `spawnAt` takes a cell; the shooter is the cell's centre.
        const p =
          world && world3dRef.current
            ? spawnAt(world, { x: shooter.x - 0.5, y: shooter.y - 0.5, z: shooter.z, yaw: null })
            : createPlayer(shooter.x, shooter.y, shooter.z, shooter.yaw);
        p.yaw = shooter.yaw;
        p.onGround = true;
        playerRef.current = p;
      };
      // Free practice on a map with stations: still dummies on the first still
      // drill's posts, so the lane you are in has something in it.
      const station = drillId
        ? null
        : (drills.find((d) => d.map === mapName && d.pattern === 'static') ??
          drills.find((d) => d.map === mapName));
      const wanted = drillId ?? station?.id ?? null;
      if (range && world && wanted) {
        const at = playerRef.current;
        void getDrill(wanted, mapName, at.x, at.y)
          .then((spec) => {
            if (drillId) range.startDrill(spec, world);
            else range.placeOn(spec.targets);
            standAt(spec.shooter);
          })
          .catch((err: unknown) => {
            // Free practice already has the spawn-point dummies to fall back on.
            if (drillId) setError(err instanceof Error ? err.message : String(err));
          });
      }
      deploy();
    },
    [deploy, weapons, nativeClient, launchNative, itemTable, info, mapName, loadoutChoice, drills],
  );

  /**
   * Open the map designer, seeded from the selected map or (`blank`) from solid
   * rock.
   *
   * Native-only: the visual half of the editor (`apps/native-fps/src/editor.rs`)
   * exists only in the native client (real lighting, raw mouse input; see
   * docs/modules/hassault.mdx#the-map-designer), so the web page has no designer
   * and `MainMenu` disables the row there rather than this silently doing nothing.
   */
  const editMap = useCallback(
    (blank: boolean) => {
      if (!nativeClient) return;
      void launchNative({ mode: 'edit', blank });
    },
    [launchNative, nativeClient],
  );

  /**
   * Play a match the **game server** adjudicates.
   *
   * The only difference from `host` is the flag: the node opens the room
   * somewhere else and proxies for us, and every event after the join is the
   * wire this pane already reads. No bots — a match whose roster a player can
   * reshape is not one their result should count for, and the server refuses
   * them anyway.
   */
  const practice = useCallback(() => {
    if (nativeClient) {
      void launchNative({ mode: 'practice' });
      return;
    }
    const session = sessionRef.current;
    if (!session || !mapName) return;
    shotsRef.current?.reset();
    session.join(mapName, playerName, undefined, undefined, false, 'practice');
    deploy();
  }, [mapName, playerName, deploy, nativeClient, launchNative]);

  const ranked = useCallback(() => {
    if (nativeClient) {
      void launchNative({ mode: 'ranked' });
      return;
    }
    const session = sessionRef.current;
    if (!session || !mapName) return;
    shotsRef.current?.reset();
    session.join(mapName, playerName, undefined, undefined, true);
    deploy();
  }, [mapName, playerName, deploy, nativeClient, launchNative]);

  /**
   * Queue for a rated duel. On the served duel map, which is loaded first: the
   * server picks the room, and a client in the wrong world draws nonsense.
   */
  const duel = useCallback(() => {
    if (!duelMap) return;
    if (nativeClient) {
      void launchNative({ mode: 'duel', map_name: duelMap });
      return;
    }
    const session = sessionRef.current;
    if (!session) return;
    setMapName(duelMap);
    shotsRef.current?.reset();
    session.queueDuel(duelMap);
    deploy();
  }, [duelMap, deploy, nativeClient, launchNative]);

  /** Host a match here on the loaded map and enter it, with bots if asked. */
  const host = useCallback(
    (bots: number) => {
      if (nativeClient) {
        // `bot_skill` rides along rather than being read from the setting on the
        // backend: the menu's skill select is the live value, and the setting is
        // only where it happens to be stored.
        void launchNative({ mode: 'host', bots, bot_skill: botSkill });
        return;
      }
      const session = sessionRef.current;
      if (!session || !mapName) return;
      shotsRef.current?.reset();
      // The name is sent for the wire's sake; the backend takes the username from
      // the account and ignores this entirely.
      session.join(mapName, playerName);
      // Queued behind the join rather than sent with it: `add_bot` needs a room to
      // add them to, and the room is only ours once the welcome lands. A retry loop
      // would be the alternative, and this is one message either way.
      if (bots > 0) pendingBotsRef.current = { count: bots, skill: botSkill };
      deploy();
    },
    [mapName, playerName, botSkill, deploy, nativeClient, launchNative],
  );

  /**
   * Invite somebody: into the match we are hosting, or else into our **lobby**,
   * opening one if we are in none.
   *
   * This used to host a match and then invite, which failed twice over. It
   * dropped the inviter into a live map alone, and the invite itself never left
   * the node: `session.invite` refuses unless the status is `joined`, and it was
   * called while still `joining`, so every invite from the menu was silently
   * discarded. A lobby is what "invite Rob" actually wants, and `lobby_invite`
   * opens it and invites in one message, so there is no second step to race.
   */
  const inviteFriend = useCallback(
    (friendCode: string) => {
      const session = sessionRef.current;
      if (!session) return;
      // "Hosting" is: in a match, and it is ours rather than one we joined on
      // somebody else's node — inviting people to *their* room is not ours to do.
      // Read off `net` directly because the `online` binding is declared further
      // down, with the render.
      const hosting = net.status === 'joined' && !net.host && !net.ranked;
      if (hosting && !net.lobby) session.invite(friendCode);
      else session.lobbyInvite(friendCode, net.lobby?.map || mapName);
    },
    [net.status, net.host, net.ranked, net.lobby, mapName],
  );

  /**
   * Join a specific room, wherever it is running.
   *
   * The one path for every way of arriving at one: an invitation a friend pushed, a
   * row picked out of the server browser, and the main menu's own list. `host` empty
   * means it is a match on this node, which is the same thing `join` understands.
   *
   * In the dashboard it hands the room to the native client, like every other way
   * in. This was the one path that still played in the pane whatever the setting
   * said — an accepted invite or a server-browser row skipped the branch Train and
   * Host made.
   */
  const joinRoom = useCallback(
    (room: string, map: string, host: string, mode?: string) => {
      if (nativeClient) {
        void launchNative({ mode: 'join', room_id: room, map_name: map, host });
        return;
      }
      const session = sessionRef.current;
      if (!session) return;
      // Load their map before joining: the snapshots are positions in *that*
      // world, and rendering them against a different one is nonsense.
      setMapName(map);
      shotsRef.current?.reset();
      session.join(map, playerName, room, host, undefined, mode);
      deploy();
    },
    [playerName, deploy, nativeClient, launchNative],
  );

  /**
   * Answer an invite. A lobby invite takes a seat and stays in the menu — the
   * host decides when the match starts; a match invite joins the match.
   */
  const acceptInvite = useCallback(
    (invite: { room: string; map: string; host: string; kind?: 'lobby' | 'match' }) => {
      if (invite.kind === 'lobby') sessionRef.current?.joinLobby(invite.room, invite.host);
      else joinRoom(invite.room, invite.map, invite.host);
    },
    [joinRoom],
  );

  /** Enter a match the lobby started; `joinRoom` picks the client. */
  const enterLobbyMatch = useCallback(
    (room: string, map: string, matchHost: string) => joinRoom(room, map, matchHost),
    [joinRoom],
  );

  // Track local mute toggle for server-wide Clubhouse DJ (`!song` in chat)
  const [djMuted, setDjMuted] = useState(false);
  useEffect(() => {
    djPlayer.sync(net.djTrack);
  }, [net.djTrack]);
  useEffect(() => {
    djPlayer.setMuted(djMuted);
  }, [djMuted]);
  useEffect(() => () => djPlayer.stop(), []);

  // Lobby voice: the engine is a module singleton (voice belongs to the lobby,
  // not to a render), and this pane is its only line to the lobby host.
  const [voice, setVoice] = useState<VoiceView>(lobbyVoice.current);
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    lobbyVoice.sendSignal = (to, signal) => session.lobbySignal(to, signal);
    lobbyVoice.announce = (on, muted) => session.lobbyVoice(on, muted);
    session.onLobbySignal = (from, signal) => void lobbyVoice.accept(from, signal);
    const unsubscribe = lobbyVoice.subscribe(setVoice);
    return () => {
      unsubscribe();
      // A pane-owned session keeps the signalling path open across a tab switch,
      // so the voice mesh can stay up with it; `disposePaneMatch` hangs up on the
      // real close. Without a pane there is no close to wait for, so hang up now:
      // with no path for handshakes, a mesh left running would decay one failed
      // link at a time.
      if (paneMatch) return;
      detachLobbyVoice(session);
    };
    // `paneMatch` is fixed for the life of the pane.
  }, []);
  const effectiveVoiceLobby = useMemo(() => {
    if (net.lobby) return net.lobby;
    if (net.status !== 'joined' || !net.room) return null;
    const modeId = net.mode?.id ?? 'dm';
    const teamOnly = modeId === 'tdm' || modeId === 'defuse' || modeId === 'retake';
    const myTeam = net.peers.find((p) => p.id === net.playerId)?.team;
    const hasMatchPeers = Object.values(net.matchVoice).some((m) => m.on);
    if (!voice.active && !hasMatchPeers) return null;
    const members = [
      {
        id: net.playerId,
        name: net.peers.find((p) => p.id === net.playerId)?.name || 'you',
        ready: false,
        host: false,
        remote: false,
        voice: voice.active,
        muted: voice.muted,
      },
      ...net.peers
        .filter((p) => p.id !== net.playerId && (!teamOnly || myTeam === undefined || p.team === myTeam))
        .map((p) => {
          const mv = net.matchVoice[p.id];
          return {
            id: p.id,
            name: p.name,
            ready: false,
            host: false,
            remote: false,
            voice: Boolean(mv?.on),
            muted: Boolean(mv?.muted),
          };
        }),
    ];
    return {
      id: `match:${net.room}`,
      map: net.map || mapName,
      mode: modeId,
      room: net.room,
      revision: net.peers.length,
      maxPlayers: 16,
      members,
      chat: [],
      you: net.playerId,
      isHost: false,
      host: '',
    };
  }, [net.lobby, net.status, net.room, net.mode?.id, net.peers, net.playerId, net.matchVoice, voice.active, voice.muted, mapName]);

  useEffect(() => {
    lobbyVoice.sync(effectiveVoiceLobby);
  }, [effectiveVoiceLobby]);

  // The host pressed Start: everyone in the lobby — us included — joins the
  // match it opened. Re-bound when the handler changes, never queued.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    session.onLobbyStart = (start) => enterLobbyMatch(start.room, start.map, start.host);
    return () => {
      session.onLobbyStart = () => {};
    };
  }, [enterLobbyMatch]);

  const lobbyControls = useMemo<LobbyControls>(
    () => ({
      state: net.lobby,
      error: net.lobbyError,
      create: () => sessionRef.current?.createLobby(mapName),
      leave: () => sessionRef.current?.leaveLobby(),
      chat: (text) => sessionRef.current?.lobbyChat(text),
      ready: (value) => sessionRef.current?.lobbyReady(value),
      setMap: (map) => sessionRef.current?.lobbyMap(map),
      start: () => sessionRef.current?.lobbyStart(),
      rejoin: () => {
        const lobby = net.lobby;
        if (lobby?.room) enterLobbyMatch(lobby.room, lobby.map, lobby.host);
      },
      voice,
      joinVoice: () => void lobbyVoice.start(),
      leaveVoice: () => lobbyVoice.stop(),
      setMuted: (muted) => lobbyVoice.setMuted(muted),
      setDeafened: (deafened) => lobbyVoice.setDeafened(deafened),
    }),
    [net.lobby, net.lobbyError, mapName, enterLobbyMatch, voice],
  );

  /**
   * Start playing with the least ceremony possible.
   *
   * Joins the fullest joinable match a friend or the LAN is running — fullest
   * because a match with people in it is the one worth joining, and an empty room
   * somebody left open is not — and hosts one only when there is nothing to join.
   * A map this node cannot load is skipped rather than offered and then failed on.
   *
   * Composed entirely from things that already exist: it is `browseServers`,
   * `joinRoom` and `host` in a sensible order, with no new endpoint behind it.
   */
  const quickPlay = useCallback(
    async (bots: number) => {
      let best: BrowseMatch | null = null;
      try {
        const data = await browseServers();
        const known = new Set(maps.map((m) => m.name));
        for (const m of data.matches) {
          if (!known.has(m.map) || m.players >= m.maxPlayers) continue;
          if (m.host === '' && m.id === net.room) continue;
          if (best === null || m.players > best.players) best = m;
        }
      } catch {
        /* No browse, no candidates — hosting is still a perfectly good answer. */
      }
      // `joinRoom` and `host` each branch on `nativeClient` themselves, so quick
      // play does not need to: one place decides what joining and hosting mean.
      if (best) joinRoom(best.id, best.map, best.host);
      else host(bots);
    },
    [maps, net.room, joinRoom, host],
  );

  /**
   * Act on an invite accepted from *outside* the game.
   *
   * The Join button on a shell toast can be pressed with this pane closed, which
   * is the whole point of putting invites on the shell's notification channel —
   * the pane not being mounted was exactly what made them invisible. The action
   * opens the pane and parks the intent; this consumes it once there is a session
   * and a world to join into.
   *
   * Gated on `info` rather than run on mount: joining before the map is loaded
   * would render another world's snapshots against no geometry. The subscription
   * covers the other order — pane already open, toast pressed — where nothing new
   * mounts and only the listener fires.
   */
  useEffect(() => {
    if (info == null) return;
    const parked = takePendingJoin();
    if (parked) acceptInvite(parked);
    return onJoinRequested((join) => {
      takePendingJoin();
      acceptInvite(join);
    });
  }, [info, acceptInvite]);

  /**
   * Leave the world and go back to the main menu.
   *
   * Leaves the match on the way out, deliberately: the main menu is not somewhere
   * you can stand while a server is still simulating your body. It also gives the
   * pointer back, because the menu is a DOM overlay and needs a real mouse.
   */
  const exitToMenu = useCallback(() => {
    // Watching a demo ends here too, whichever way out was taken: the bar's
    // Close, or Leave in the pause menu Escape opens over it.
    const demo = demoPlayerRef.current;
    demo.pause();
    cancelExport();
    demo.freecam.active = false;
    setFreecamActive(false);
    setIsReplaying(false);
    sessionRef.current?.leave();
    shotsRef.current?.reset();
    keysRef.current.clear();
    crouchRef.current = false;
    setMenuOpen(false);
    setShowScores(false);
    setDeployed(false);
    if (document.pointerLockElement) document.exitPointerLock();
    releaseCapture();
    if (!standalone) unlockEscape();
    props.onExit?.();
  }, [releaseCapture, cancelExport, props.onExit, standalone]);

  // If launched with an initial room (e.g. from an invite link in assault-web),
  // join it automatically once the map geometry has loaded.
  const initialJoinedRef = useRef(false);
  // Standalone, a map alone is enough: the page's own buttons already chose to
  // play, and the node's main menu (ranked, the designer, friends) offers
  // nothing a guest can use. An empty room id means "any room on this map with
  // space, else a new one", which is the server's `find_or_create`.
  useEffect(() => {
    if (!info || initialJoinedRef.current) return;
    if (!props.initialRoom && !standalone) return;
    // The range arms the guns it is handed, so it waits for the served table.
    // and for the drill list, whose stations are where its dummies stand.
    if (props.initialMode === 'train' && (weapons.length === 0 || !drillsReady)) return;
    initialJoinedRef.current = true;
    if (props.initialMode === 'train' && !props.initialRoom) {
      // The aim range: the offline training range, not a room. A room on hd_aim
      // is a deathmatch with nobody in it — lanes and no targets — which is what
      // the web page used to open. Its drills, gun and Start are the pause
      // menu's Range tab, and the hint on screen says so.
      train(null);
      return;
    }
    if (props.initialMode === 'duel' && !props.initialRoom) {
      // A duel is not a room to join but a queue: the server pairs two players
      // and opens the room itself, on the served duel map (the page loads it as
      // `initialMap`, since a client in the wrong world draws nonsense).
      const session = sessionRef.current;
      if (!session) return;
      shotsRef.current?.reset();
      session.queueDuel(props.initialMap || mapName);
      deploy();
      return;
    }
    joinRoom(props.initialRoom ?? '', props.initialMap || mapName, '', props.initialMode);
  }, [
    props.initialRoom,
    props.initialMap,
    props.initialMode,
    info,
    mapName,
    joinRoom,
    standalone,
    deploy,
    train,
    weapons.length,
    drillsReady,
  ]);

  // The control map, written straight through to settings so a rebind survives a
  // reload. The scalar preferences are edited by `SettingsPanel` directly; this one
  // is a JSON document, which is why the menus are its only editor.
  const setControls = useCallback((next: Bindings) => {
    void setSetting(CONTROLS_KEY, serializeControls(next));
  }, []);

  // Let the agent see where it is, what map is loaded, who else is here, and how
  // the fight is going.
  useAgentContext(() => ({
    map: info ? { name: info.name, title: info.title, size: info.ssize } : null,
    position: { x: Math.round(hud.x), y: Math.round(hud.y), z: Math.round(hud.z) },
    onGround: hud.onGround,
    triangles: hud.triangles,
    mapCount: status?.map_count ?? 0,
    match:
      net.status === 'joined'
        ? {
            room: net.room,
            rtt: Math.round(net.rtt),
            scores: { CLA: net.scores[0], RVSF: net.scores[1] },
            you: net.you
              ? {
                  health: net.you.hp,
                  alive: net.you.alive,
                  weapon: weapons[net.you.weapon]?.name ?? '',
                  ammo: net.you.ammo,
                  kills: net.you.kills,
                  deaths: net.you.deaths,
                }
              : null,
            players: net.peers.map((p) => ({
              name: p.name,
              team: p.team,
              stale: p.stale,
              bot: p.bot,
              kills: p.kills,
              deaths: p.deaths,
              alive: p.alive,
            })),
          }
        : null,
  }));

  // Broadcast live match telemetry across workspace bus for companion & radar sidecars
  useEffect(() => {
    const isOnline = net.status === 'joined';
    const player = playerRef.current;
    broadcastMatchTelemetry({
      phase: nativeRunning ? 'native' : phase,
      mapName,
      room: net.room || 'local',
      online: isOnline,
      player: player
        ? {
            x: player.x,
            y: player.y,
            z: player.z,
            yaw: player.yaw,
            health: godModeRef.current ? 100 : (net.you?.hp ?? 100),
            armor: net.you?.armour ?? 100,
            weapon: (weapons[net.you?.weapon ?? 0]?.name || 'subgun').toLowerCase(),
            ammo: net.you?.ammo ?? 30,
            carried: net.you?.reserve ?? 90,
            godMode: godModeRef.current,
            noclip: noclipRef.current,
            isSprinting: player.isSprinting,
            isSliding: player.isSliding,
            stamina: player.stamina,
          }
        : null,
      roster: remoteRowsRef.current,
      spotted: net.you?.spotted ?? [],
      roundTime: 0,
      score: { ct: net.scores[0] ?? 0, t: net.scores[1] ?? 0 },
      killEvents: net.killfeed,
      lastUpdated: performance.now(),
    });
  }, [hud, net, phase, nativeRunning, mapName, weapons]);

  // ---- render ---------------------------------------------------------------------

  // The maps ship with the app, so this is reachable only if they failed to build.
  if (status && status.map_count === 0) {
    return (
      <div style={{ padding: '1rem', color: 'var(--text-dim)', fontSize: '0.85rem' }}>
        <h3 style={{ margin: '0 0 0.5rem', color: 'var(--text)' }}>No maps available</h3>
        <p>
          The maps that ship with the game did not load. Check the backend log for the error that
          stopped them.
        </p>
      </div>
    );
  }

  const online = net.status === 'joined';
  // The socket's word in a match, the range's own in training. Same shape either
  // way, so everything downstream — the ammo counter, the reload line, the
  // weapon name — is written once rather than once per mode.
  const you = online ? net.you : localYou;
  const now = Date.now();
  // Our own team, read off the roster rather than tracked separately — the row
  // is already in `peers`, and a second copy is a copy that can be stale.
  const myTeam = net.peers.find((p) => p.id === net.playerId)?.team ?? 0;
  const showHit = now - flash.hit < FLASH_MS;
  const showKilled = now - flash.killed < FLASH_MS * 2;
  const showHurt = now - flash.hurt < FLASH_MS * 2;
  const crosshairCone = shotsRef.current?.crosshairCone() ?? 0;
  const magnification = viewMagnification();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* No toolbar in the browser build: the game is the whole page there, and
          everything this strip does is in the pause menu instead (`match`). */}
      {!standalone && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '0.5rem',
            padding: '0.4rem 0.6rem',
            borderBottom: '1px solid var(--border, #2a2a2a)',
            fontSize: '0.8rem',
            flexShrink: 0,
          }}
        >
          {/* The toolbar is *status*, not setup. Choosing a map, hosting, adding
            bots and inviting people all live in the main menu now — a game that has
            a front door should not also have half of one bolted to its chrome, and
            two ways to start a match is two things to keep in step. */}
          <button onClick={exitToMenu} disabled={phase !== 'playing'} title="Back to the main menu">
            ☰ Menu
          </button>
          {/* The username, shown not typed: it comes from the account, and the
            backend refuses any name the client supplies. Renaming happens on the
            enlist screen, which owns the uniqueness check. */}
          <span
            title="Your username — change it from the sign-in screen"
            style={{
              fontFamily: 'var(--font-mono, monospace)',
              color: 'var(--accent, #6ea8fe)',
              padding: '0 0.2rem',
            }}
          >
            {playerName || '—'}
          </span>
          {info && (
            <span
              style={{
                color: 'var(--text-dim)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              <code>{info.name}</code> · {info.title}
            </span>
          )}
          {!online && phase === 'playing' && (
            <>
              <span style={{ color: 'var(--text-dim)' }}>training</span>
              <button onClick={respawn} disabled={!info} title="Back to a spawn point">
                Respawn
              </button>
            </>
          )}
          {online && (
            <span style={{ color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
              <span style={{ color: '#d9a441' }}>{net.scores[0]}</span>
              {' · '}
              <span style={{ color: '#4c8fd4' }}>{net.scores[1]}</span>
              {' · '}
              {net.peers.length} in · {Math.round(net.rtt)} ms
              {net.host === ONLINE_HOST
                ? ' · online'
                : net.host
                  ? ` · guest on ${net.host.slice(0, 8)}`
                  : ''}
            </span>
          )}
          {phase === 'playing' && (
            <>
              {isRecording ? (
                <button
                  onClick={stopAndDownloadRecording}
                  style={{
                    background: 'rgba(218, 54, 51, 1)',
                    color: 'white',
                    fontWeight: 600,
                    borderRadius: '3px',
                    padding: '2px 8px',
                  }}
                  title="Stop recording and download .hademo match demo"
                >
                  ⏹ Stop REC ({recordingSeconds}s)
                </button>
              ) : (
                <button
                  onClick={startRecording}
                  style={{
                    background: 'rgba(255,255,255,0.08)',
                    borderRadius: '3px',
                    padding: '2px 8px',
                  }}
                  title="Record match demo (.hademo) for montages"
                >
                  ⏺ Record
                </button>
              )}
              <label
                style={{
                  cursor: 'pointer',
                  background: 'rgba(255,255,255,0.08)',
                  padding: '2px 8px',
                  borderRadius: '3px',
                  border: '1px solid rgba(255,255,255,0.15)',
                }}
                title="Load and replay a .hademo recording"
              >
                🎞 Replay
                <input
                  type="file"
                  accept=".hademo,.json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) loadReplayFile(f);
                  }}
                />
              </label>
              <button
                onClick={() => setCleanView((cv) => !cv)}
                style={{
                  background: cleanView ? 'var(--accent, rgba(31, 111, 235, 1))' : 'transparent',
                  color: cleanView ? 'white' : 'inherit',
                  borderRadius: '3px',
                  padding: '2px 8px',
                }}
                title="Toggle Clean Montage View without HUD (Ctrl+H)"
              >
                {cleanView ? '👁 Show HUD' : '🎬 Clean View'}
              </button>
            </>
          )}
          {net.status === 'error' && <span style={{ color: '#f85149' }}>{net.error}</span>}
          <span style={{ marginLeft: 'auto', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
            {hud.fps} fps · {(hud.triangles / 1000).toFixed(0)}k tris
          </span>
        </div>
      )}

      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <div
          ref={mountRef}
          onClick={onCanvasClick}
          style={{
            position: 'absolute',
            inset: 0,
            cursor: locked ? 'none' : 'pointer',
          }}
        />

        {/* Unified Kombai / CS2 Tactical Match Header */}
        {phase === 'playing' && !cleanView && (
          <TacticalTopBar
            online={online}
            mode={net.mode}
            state={net.modeState}
            mine={net.you?.mode}
            scores={net.scores}
            peers={net.peers}
            selfId={net.playerId}
            myTeam={myTeam}
            objective={net.objective}
          />
        )}

        {showHurt && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'none',
              // A vignette rather than a full wash: it says "you are being shot"
              // without hiding the person shooting you.
              boxShadow: 'inset 0 0 120px 30px rgba(220,40,40,0.55)',
            }}
          />
        )}

        {/* Invites, drawn **over the canvas**.
            Not a duplicate of the shell toast: while pointer lock is held the
            shell's chrome is not on screen at all, so the toast that would
            normally carry this is invisible — the same reason Steam draws its
            overlay notification inside the game rather than on the desktop.
            The pointer is captured too, so the buttons here are only reachable
            once Escape gives it back; that is what the hint says, rather than
            offering a button the mouse cannot reach. */}
        {net.invites.length > 0 && (
          <div
            style={{
              position: 'absolute',
              left: 8,
              top: 8,
              display: 'flex',
              flexDirection: 'column',
              gap: '0.35rem',
              zIndex: 2,
            }}
          >
            {net.invites.map((invite) => (
              <div
                key={invite.room}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  background: 'rgba(13,17,23,0.9)',
                  border: '1px solid var(--border, #2a2a2a)',
                  borderRadius: 6,
                  padding: '0.4rem 0.6rem',
                  fontSize: '0.78rem',
                  color: 'var(--text)',
                }}
              >
                <span>
                  <strong>{invite.hostName}</strong> invited you to{' '}
                  {invite.kind === 'lobby' ? 'their lobby on ' : ''}
                  <code>{invite.map}</code>
                  {invite.hostDevice && (
                    <span style={{ color: 'var(--text-dim)' }}> · on {invite.hostDevice}</span>
                  )}
                </span>
                {phase === 'playing' ? (
                  <span style={{ color: 'var(--text-dim)' }}>Esc to answer</span>
                ) : (
                  <>
                    <button onClick={() => acceptInvite(invite)}>Join</button>
                    <button onClick={() => sessionRef.current?.dismissInvite(invite.room)}>
                      Dismiss
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {net.status === 'joined' && !cleanView && (
          <RadioIndicator speakers={radioSpeakers(voice, net.radio, effectiveVoiceLobby)} />
        )}

        {net.status === 'joined' && net.djTrack && !cleanView && (
          <div
            style={{
              position: 'absolute',
              left: 12,
              top: 52,
              zIndex: 3,
              display: 'flex',
              alignItems: 'center',
              gap: '0.45rem',
              background: 'rgba(22, 24, 29, 0.88)',
              border: '1px solid #262934',
              borderRadius: 6,
              padding: '0.28rem 0.55rem',
              fontSize: '0.72rem',
              color: '#f1f5f9',
              boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)',
              pointerEvents: locked ? 'none' : 'auto',
              maxWidth: 'min(360px, 42%)',
            }}
          >
            <span style={{ color: '#34d399', fontWeight: 700, whiteSpace: 'nowrap' }}>
              🎧 Clubhouse DJ
            </span>
            <span
              style={{
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                color: '#cbd5e1',
              }}
              title={
                net.djTrack.requester
                  ? `${net.djTrack.title} · requested by ${net.djTrack.requester}`
                  : net.djTrack.title
              }
            >
              {net.djTrack.title}
            </span>
            {!locked && (
              <button
                type="button"
                className="dj-mute-btn"
                onClick={() => setDjMuted((m) => !m)}
                style={{
                  background: '#1e2433',
                  border: '1px solid #334155',
                  borderRadius: 4,
                  color: djMuted ? '#f87171' : '#e2e8f0',
                  fontSize: '0.68rem',
                  padding: '0.1rem 0.4rem',
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                {djMuted ? 'Muted' : 'Mute'}
              </button>
            )}
          </div>
        )}

        {net.status === 'joined' && !cleanView && (
          <ChatBox
            lines={net.chat}
            channel={chatChannel}
            selfId={net.playerId}
            teamColors={TEAM_CSS}
            notice={net.chatNotice}
            onSend={(text, team) => sessionRef.current?.sendChat(text, team)}
            onClose={() => setChatChannel(null)}
            onChannel={setChatChannel}
          />
        )}

        {online &&
          (net.you?.mode?.progressKind === 'defuse' ? (
            <DefuseProgressRing
              mine={net.you?.mode}
              onWireCut={() => audioRef.current?.defuseWireCut()}
            />
          ) : (
            <ModeProgress mine={net.you?.mode} />
          ))}
        {online && (
          <BuyMenu
            mode={net.mode}
            mine={net.you?.mode}
            team={myTeam}
            held={net.you?.held}
            open={showBuy}
            group={buyGroup}
            onGroup={setBuyGroup}
            onBuy={(index) => {
              pendingBuyRef.current = index;
              setBuyGroup(null);
              if (!keysRef.current.has('buy')) {
                setShowBuy(false);
              }
            }}
          />
        )}
        <DuelQueueBanner queue={net.duelQueue} onCancel={() => sessionRef.current?.cancelDuel()} />
        <RatingResult
          update={net.ratingUpdate}
          onDismiss={() => sessionRef.current?.dismissRating()}
        />

        {online && <KillFeed entries={net.killfeed} />}

        {online && (
          <KillCardDeck
            cards={net.roundKills}
            style={{
              position: 'absolute',
              bottom: '108px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 25,
            }}
          />
        )}

        {online && showScores && (
          <Scoreboard
            mapName={mapName}
            mode={net.mode}
            state={net.modeState}
            mine={net.you?.mode}
            scores={net.scores}
            peers={net.peers}
            selfId={net.playerId}
            hostId={net.hostId}
          />
        )}

        {online && you && !you.alive && !cleanView && (
          <SpectatorHud
            target={spectatedPeer?.row ?? null}
            targetWeapon={spectatedPeer?.weapon}
            respawnIn={you.respawnIn}
            mode={net.mode}
            state={net.modeState}
            mine={net.you?.mode}
            buyKeyLabel={keyLabel(controls.buy[0] ?? 'B')}
          />
        )}

        {/* The server's AFK warning: present only once it has warned us, and gone
            with the next snapshot after any real input. See afk.py. */}
        {online && you?.afk && (
          <div
            role="alert"
            style={{
              position: 'absolute',
              top: '18%',
              left: '50%',
              transform: 'translateX(-50%)',
              pointerEvents: 'none',
              display: 'flex',
              alignItems: 'baseline',
              gap: '0.9rem',
              padding: '0.55rem 1.1rem',
              background: 'rgba(13,17,23,0.82)',
              borderTop: '2px solid #f85149',
              clipPath: 'polygon(10px 0, 100% 0, calc(100% - 10px) 100%, 0 100%)',
              color: 'var(--text, #e6edf3)',
              zIndex: 5,
            }}
          >
            <strong
              style={{
                fontSize: '0.8rem',
                fontWeight: 800,
                letterSpacing: '0.14em',
                textTransform: 'uppercase',
              }}
            >
              AFK — move or be removed
            </strong>
            <span
              style={{
                fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                fontSize: '1.1rem',
                color: '#f85149',
              }}
            >
              {Math.max(0, Math.ceil(you.afk.kickIn))}s
            </span>
          </div>
        )}

        {/* Only once deployed. Before that the boot overlay owns this space, and
            two full-bleed layers would fight — this one is `pointerEvents: none`
            by design, so it would sit invisibly over the sign-in form's buttons
            while still dimming them. */}
        {/* Not while watching a demo: its mouse is free on purpose, for the bar. */}
        {phase === 'playing' && !locked && !menuOpen && !isReplaying && (
          <div
            onClick={onCanvasClick}
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.4rem',
              background: 'rgba(13,17,23,0.72)',
              cursor: 'pointer',
              color: 'var(--text)',
              fontSize: '0.85rem',
              textAlign: 'center',
              zIndex: 10,
            }}
          >
            {error ? (
              <strong style={{ color: '#f85149' }}>{error}</strong>
            ) : (
              <>
                <strong>Click to play</strong>
                {/* The player's own keys, not the shipped ones: this line is a
                    lie the moment anything is rebound. */}
                <span style={{ color: 'var(--text-dim)' }}>
                  {describeControls(controls)} · Esc / P menu · ` console
                </span>
                <span style={{ color: 'var(--text-dim)' }}>
                  Left fire · right scope · wheel or {keyLabel(controls.weapon1[0] ?? '1')}–
                  {keyLabel(controls.weapon5[0] ?? '5')} weapon ·{' '}
                  {keyLabel(controls.reload[0] ?? 'R')} reload
                  {online ? <> · {keyLabel(controls.scores[0] ?? 'Tab')} scores</> : null}
                </span>
                {!online && (
                  <span style={{ color: 'var(--text-dim)' }}>
                    Training — the dummies don&rsquo;t shoot back. Host a match from the menu to
                    fight.
                  </span>
                )}
                {loadoutError && (
                  <span style={{ color: '#f85149' }}>
                    No loadout — the trigger will do nothing. {loadoutError}
                  </span>
                )}
              </>
            )}
          </div>
        )}

        {/* CS:GO Style NetGraph HUD */}
        {phase === 'playing' && <NetGraphHUD rttMs={net.rtt} probe={perfProbeRef} />}

        {/* Developer Console (Overlay) */}
        <DeveloperConsole
          isOpen={consoleOpen}
          onClose={() => {
            setConsoleOpen(false);
            if (!menuOpen) grabInput();
          }}
          roomId={net.room}
          mapName={mapName}
          rttMs={net.rtt}
        />

        {/* The pause menu. Deployed players only: before that the boot overlay owns
            the pane, and Escape there is the shell's business, not the game's. */}
        {phase === 'playing' && menuOpen && (
          <GameMenu
            online={online}
            hosting={online && !net.host}
            room={net.room}
            maps={maps}
            mapName={mapName}
            peers={net.peers}
            playerId={net.playerId}
            invitees={invitees}
            invites={net.invites}
            controls={controls}
            onControls={setControls}
            onJoin={(room, map, host) => {
              joinRoom(room, map, host);
              // Picking a match is a decision to play, so it puts you back in the
              // world rather than leaving you looking at the list you just used.
              resumeGame();
            }}
            onLeave={() => sessionRef.current?.leave()}
            onInvite={inviteFriend}
            onDismissInvite={(room) => sessionRef.current?.dismissInvite(room)}
            onAcceptInvite={(invite) => {
              acceptInvite(invite);
              if (invite.kind !== 'lobby') resumeGame();
            }}
            onResume={resumeGame}
            onExitToMenu={exitToMenu}
            onShare={props.onShareRoom ? () => props.onShareRoom?.(net.room, mapName) : undefined}
            standalone={standalone}
            loadout={{
              weapons,
              loadouts: loadoutChoice,
              onLoadouts: saveLoadoutChoice,
            }}
            range={
              // Offline and not on the way into a room: the training range.
              net.status !== 'idle' || isReplaying
                ? undefined
                : {
                    drills,
                    drill: rangeDrill,
                    onDrill: setRangeDrill,
                    status: drillStatus,
                    weapons,
                    gun: rangeGun ?? loadoutChoice?.t ?? {},
                    onGun: (next) => {
                      rangeGunRef.current = next;
                      setRangeGun(next);
                      // At once, mid-run included: Start is what resets a run.
                      rangeRef.current?.setLoadout(loadoutSlots(weapons, next));
                    },
                    onStart: () => train(rangeDrill || null),
                    onFree: () => train(null),
                  }
            }
            match={
              standalone
                ? {
                    fullscreen: props.isFullscreen ?? false,
                    onToggleFullscreen: () => props.onToggleFullscreen?.(),
                    recording: isRecording,
                    recordingSeconds,
                    onRecord: startRecording,
                    onStopRecording: stopAndDownloadRecording,
                    onReplayFile: loadReplayFile,
                    cleanView,
                    onToggleCleanView: () => setCleanView((cv) => !cv),
                  }
                : undefined
            }
            onOpenStudio={
              standalone
                ? undefined
                : () => {
                    if (playerRef.current) {
                      requestMapEditorInspect({
                        mapName,
                        camera: {
                          x: playerRef.current.x,
                          y: playerRef.current.y,
                          z: playerRef.current.z,
                          yaw: playerRef.current.yaw,
                        },
                        source: 'play',
                      });
                    }
                    registry.openPanel('hassault.studio');
                  }
            }
            onOpenConsole={() => {
              // The browser build has no dock to open a pane in; its console is
              // the in-game overlay that backquote opens.
              if (standalone) {
                setMenuOpen(false);
                menuOpenRef.current = false;
                setConsoleOpen(true);
              } else registry.openPanel('hassault.console');
            }}
          />
        )}

        {nativeRunning && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 100 }}>
            <MatchCompanion
              mapName={mapName}
              room={net.room || 'match_live'}
              pid={nativePid}
              onExitMatch={() => setNativeRunning(false)}
            />
          </div>
        )}

        {/* Never over live gameplay. A summary is only ever produced when a
            *native* match exits, so the pane behind this is a menu — but the
            card outlives the match that made it, and one left over from an
            earlier native game would otherwise sit on top of a browser match
            that is still being played. */}
        {postMatchSummary && phase !== 'playing' && (
          <PostMatchDebrief
            summary={postMatchSummary}
            onDismiss={() => closeSummary(postMatchSummary)}
            onRequeue={() => {
              closeSummary(postMatchSummary);
              host(3);
            }}
          />
        )}

        {/* The aim drill: its clock while it runs, its score once it ends. Train
            only — online there is no range, and `drillStatus` stays null. */}
        {phase === 'playing' &&
          !online &&
          !isReplaying &&
          drillStatus &&
          drillStatus.phase !== 'done' && <DrillClock status={drillStatus} />}
        {phase === 'playing' &&
          net.status === 'idle' &&
          !isReplaying &&
          !drillStatus &&
          !menuOpen &&
          !nativeRunning && (
            <RangeHint drill={drills.find((d) => d.id === rangeDrill)?.name ?? null} />
          )}
        {phase === 'playing' && !online && !isReplaying && drillStatus?.phase === 'done' && (
          <DrillCard
            status={drillStatus}
            best={drillBest}
            onAgain={() => train(drillStatus.id)}
            onFree={() => train(null)}
            onMenu={exitToMenu}
          />
        )}

        {phase !== 'playing' && !nativeRunning && (
          <BootOverlay
            phase={phase}
            progress={progress}
            bytes={bytes}
            mapName={mapName}
            error={error}
            account={account}
            onSignedIn={() => refreshAccount(true)}
            menu={
              <MainMenu
                account={account}
                maps={maps}
                mapName={mapName}
                onMapName={setMapName}
                controls={controls}
                onControls={setControls}
                peers={net.peers}
                playerId={net.playerId}
                room={net.room}
                hosting={online && !net.host}
                online={online}
                invitees={invitees}
                invites={net.invites}
                botSkill={botSkill}
                onBotSkill={setBotSkill}
                onTrain={train}
                onPractice={practice}
                weapons={weapons}
                loadouts={loadoutChoice}
                onLoadouts={saveLoadoutChoice}
                agents={agents}
                agentChoice={agentChoice}
                onAgents={(choice) => setSetting(AGENTS_KEY, serializeAgents(choice))}
                drills={drills}
                drillBests={readBests()}
                onHost={host}
                onEditMap={editMap}
                onQuickPlay={quickPlay}
                onRanked={ranked}
                onDuel={duel}
                duelMap={duelMap}
                duelRating={duelRating}
                rankedMaps={rankedMaps}
                onJoin={joinRoom}
                onInvite={inviteFriend}
                onDismissInvite={(room) => sessionRef.current?.dismissInvite(room)}
                onAcceptInvite={acceptInvite}
                lobby={lobbyControls}
                ready={info != null}
                error={error}
                loadoutError={loadoutError}
                nativeClient={nativeClient}
                nativeStatus={nativeStatus}
              />
            }
          />
        )}

        {/* A demo is watched with the mouse free, so the HUD below never shows;
            the recorder's scope still has to, or a scoped kill plays back as a
            hip-fire one at 4x. */}
        {isReplaying && !locked && !cleanView && scoped > 0 && (
          <ScopeOverlay magnification={magnification} hit={false} killed={false} />
        )}
        {locked && !cleanView && (
          <>
            {scoped > 0 ? (
              <ScopeOverlay magnification={magnification} hit={showHit} killed={showKilled} />
            ) : (
              <Crosshair cone={crosshairCone} hit={showHit} killed={showKilled} />
            )}
            <HitConfirmReticle
              hit={showHit}
              dink={showHit && Boolean(dinkHitRef.current)}
              killed={showKilled}
            />
            {(!online || (you?.alive ?? true)) && (
              <>
                <VitalityHud
                  you={you ?? null}
                  speed={hud.speed}
                  crouch={hud.crouch}
                  onGround={hud.onGround}
                  frozen={Boolean(you?.frozen ?? you?.move?.frozen)}
                  buyKeyLabel={keyLabel(controls.buy[0] ?? 'B')}
                  jumpPeak={hud.jumpPeak ?? null}
                />
                {jumpHud && (
                  <>
                    {/* Zone-aware Jump Coach card (hd_jump only) */}
                    {jumpHud.isJumpMap && (
                      <div
                        style={{
                          position: 'absolute',
                          top: 66,
                          right: 16,
                          width: 268,
                          padding: '10px 12px',
                          background: 'rgba(22, 24, 29, 0.86)',
                          border: `1px solid ${
                            jumpHud.stage
                              ? JUMP_STAGE_PALETTE[jumpHud.stage.color].border
                              : '#262934'
                          }`,
                          borderRadius: 8,
                          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.06)',
                          fontFamily: "'Inter', 'Geist', sans-serif",
                          color: '#e2e8f0',
                          pointerEvents: 'none',
                          zIndex: 24,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            marginBottom: 6,
                          }}
                        >
                          {jumpHud.stage ? (
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                padding: '2px 8px',
                                borderRadius: 999,
                                background: JUMP_STAGE_PALETTE[jumpHud.stage.color].bg,
                                color: JUMP_STAGE_PALETTE[jumpHud.stage.color].hex,
                                fontSize: 10,
                                fontWeight: 700,
                                fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                              }}
                            >
                              <span
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: 999,
                                  background: JUMP_STAGE_PALETTE[jumpHud.stage.color].hex,
                                }}
                              />
                              STAGE {jumpHud.stage.number}
                            </span>
                          ) : (
                            <span
                              style={{
                                padding: '2px 8px',
                                borderRadius: 999,
                                background: 'rgba(148, 163, 184, 0.14)',
                                color: '#cbd5e1',
                                fontSize: 10,
                                fontWeight: 700,
                                fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                              }}
                            >
                              HUB COURTYARD
                            </span>
                          )}
                          <span
                            style={{
                              fontSize: 10,
                              color: '#94a3b8',
                              fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                            }}
                          >
                            {jumpHud.clearedCount} / {HD_JUMP_STAGES.length} CLEARED
                          </span>
                        </div>
                        <div style={{ fontSize: 13, fontWeight: 700, color: '#f8fafc' }}>
                          {jumpHud.stage ? jumpHud.stage.name : 'Choose a Color-Coded Lane'}
                        </div>
                        <div
                          style={{
                            fontSize: 10,
                            color: jumpHud.stage
                              ? JUMP_STAGE_PALETTE[jumpHud.stage.color].hex
                              : '#94a3b8',
                            fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                            marginTop: 2,
                          }}
                        >
                          {jumpHud.stage
                            ? jumpHud.stage.technique
                            : 'Lime · Orange · Cyan · Magenta · Gold'}
                        </div>
                        <div style={{ fontSize: 11, color: '#cbd5e1', marginTop: 6, lineHeight: 1.35 }}>
                          {jumpHud.stage
                            ? jumpHud.stage.hint
                            : 'Follow the colored floor strips or type stage 1..8 in console (~).'}
                        </div>
                        {jumpHud.stage && (
                          <div
                            style={{
                              marginTop: 6,
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              fontSize: 10,
                              color: '#94a3b8',
                              fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                            }}
                          >
                            <span>BEST:</span>
                            <span style={{ color: '#f8fafc' }}>
                              {jumpHud.stage.recommendedWeapon}
                            </span>
                          </div>
                        )}
                        <div
                          style={{
                            marginTop: 8,
                            paddingTop: 6,
                            borderTop: '1px solid #262934',
                            fontSize: 10,
                            color: '#64748b',
                            fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                            display: 'flex',
                            justifyContent: 'space-between',
                          }}
                        >
                          <span>[ Save · ] Load</span>
                          <span>stage 1-8</span>
                        </div>
                      </div>
                    )}
                    {/* Completion toast */}
                    {jumpHud.toastStage && (
                      <div
                        style={{
                          position: 'absolute',
                          top: 86,
                          left: '50%',
                          transform: 'translateX(-50%)',
                          padding: '6px 14px',
                          borderRadius: 999,
                          background: 'rgba(22, 24, 29, 0.92)',
                          border: `1px solid ${JUMP_STAGE_PALETTE[jumpHud.toastStage.color].hex}`,
                          color: JUMP_STAGE_PALETTE[jumpHud.toastStage.color].hex,
                          fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                          fontSize: 12,
                          fontWeight: 700,
                          pointerEvents: 'none',
                          zIndex: 25,
                        }}
                      >
                        CLEARED STAGE {jumpHud.toastStage.number} · {jumpHud.toastStage.name.toUpperCase()}
                      </div>
                    )}
                    {/* 20 Hz Speedometer + CHAIN bar + Input Visualizer */}
                    <div
                      style={{
                        position: 'absolute',
                        bottom: 58,
                        left: '50%',
                        transform: 'translateX(-50%)',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 4,
                        pointerEvents: 'none',
                        zIndex: 24,
                      }}
                    >
                      {/* Compact WASD · JMP · CTL key visualizer */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 3,
                          fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                          fontSize: 9,
                          fontWeight: 700,
                        }}
                      >
                        {(
                          [
                            ['W', jumpHud.keys.w],
                            ['A', jumpHud.keys.a],
                            ['S', jumpHud.keys.s],
                            ['D', jumpHud.keys.d],
                            ['JMP', jumpHud.keys.jmp],
                            ['CTL', jumpHud.keys.ctl],
                          ] as const
                        ).map(([lbl, on]) => (
                          <span
                            key={lbl}
                            style={{
                              padding: lbl.length > 1 ? '1px 5px' : '1px 4px',
                              borderRadius: 3,
                              background: on
                                ? 'rgba(34, 211, 238, 0.25)'
                                : 'rgba(22, 24, 29, 0.65)',
                              border: `1px solid ${on ? '#22d3ee' : '#262934'}`,
                              color: on ? '#22d3ee' : '#64748b',
                            }}
                          >
                            {lbl}
                          </span>
                        ))}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '4px 10px',
                          background: 'rgba(22, 24, 29, 0.84)',
                          border: '1px solid #262934',
                          borderRadius: 6,
                          fontFamily: "'Geist Mono', 'JetBrains Mono', monospace",
                          fontSize: 11,
                          fontVariantNumeric: 'tabular-nums',
                          color: '#e2e8f0',
                          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.06)',
                        }}
                      >
                        <span
                          style={{
                            color:
                              jumpHud.chainWindow > 0
                                ? '#22d3ee'
                                : jumpHud.speed > 18.5
                                  ? '#f59e0b'
                                  : '#f8fafc',
                            fontWeight: 700,
                          }}
                        >
                          SPD {jumpHud.speed.toFixed(1)}
                        </span>
                        {jumpHud.lastJumpDist != null && (
                          <span style={{ color: '#cbd5e1' }}>
                            LJ {jumpHud.lastJumpDist.toFixed(1)}c
                          </span>
                        )}
                        {jumpHud.lastJumpGain > 0.2 && (
                          <span style={{ color: '#a78bfa' }}>
                            +{jumpHud.lastJumpGain.toFixed(1)}z
                          </span>
                        )}
                        {jumpHud.technique && (
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 999,
                              background:
                                jumpHud.technique === 'RECOIL BOOST'
                                  ? 'rgba(236, 72, 153, 0.18)'
                                  : 'rgba(34, 211, 238, 0.16)',
                              color:
                                jumpHud.technique === 'RECOIL BOOST'
                                  ? '#f472b6'
                                  : '#22d3ee',
                              fontWeight: 700,
                              fontSize: 10,
                            }}
                          >
                            {jumpHud.technique}
                          </span>
                        )}
                        {jumpHud.hasCheckpoint && (
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'rgba(34, 197, 94, 0.16)',
                              color: '#4ade80',
                              fontWeight: 700,
                              fontSize: 10,
                            }}
                          >
                            CP
                          </span>
                        )}
                      </div>
                      {/* Live 250ms CHAIN bhop timing bar */}
                      <div
                        style={{
                          width: 140,
                          height: 3,
                          borderRadius: 999,
                          background: 'rgba(38, 41, 52, 0.85)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${Math.min(100, (jumpHud.chainWindow / 0.25) * 100)}%`,
                            height: '100%',
                            background: '#22d3ee',
                          }}
                        />
                      </div>
                    </div>
                  </>
                )}
                <WeaponDockHud
                  you={you ?? null}
                  weapon={you ? weapons[you.weapon] : undefined}
                  weapons={weapons}
                  skin={
                    you && weapons[you.weapon]
                      ? (skinsRef.current[weapons[you.weapon].id] ?? null)
                      : null
                  }
                  tacticals={tacticals}
                  nadeCounts={nadesRef.current?.carried ?? EMPTY_COUNTS}
                  nadeEquipped={Boolean(nadesRef.current?.equipped)}
                  selectedNade={nadesRef.current?.selected ?? 0}
                  roundKillCount={net.roundKills.length}
                />
              </>
            )}
            {online && (
              <CombatBreakdownCard combat={you?.combat} alive={you?.alive ?? true} />
            )}

            {/* Pickup lines, above the bottom-left readout they are about. */}
            {picked.length > 0 && (
              <div
                style={{
                  position: 'absolute',
                  left: 8,
                  bottom: 96,
                  pointerEvents: 'none',
                  fontFamily: 'monospace',
                  fontSize: '0.78rem',
                  letterSpacing: '0.06em',
                  color: '#7ee787',
                  textShadow: '0 1px 2px rgba(0,0,0,0.8)',
                }}
              >
                {picked.map((line) => (
                  <div key={`${line.at}-${line.text}`}>{line.text}</div>
                ))}
              </div>
            )}

            {/* Underwater. A tint rather than a post-process: it has to read as
                "your head is under", and the cheapest honest way to say that is
                to put water between the player and everything else. Drawn below
                the crosshair so aiming still works — swimming is a bad place to
                fight, not a blindfold. */}
            {underwater && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background:
                    'radial-gradient(ellipse at center, rgba(24,86,120,0.28) 0%, rgba(12,46,68,0.62) 100%)',
                }}
              />
            )}

            {smokeBlindness > 0.02 && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background: `radial-gradient(ellipse at center, rgba(185,194,204,${(smokeBlindness * 0.96).toFixed(3)}) 0%, rgba(140,150,165,${(smokeBlindness * 0.99).toFixed(3)}) 100%)`,
                  backdropFilter:
                    smokeBlindness > 0.25
                      ? `blur(${Math.min(10, smokeBlindness * 10).toFixed(1)}px)`
                      : undefined,
                }}
              />
            )}

            <NoiseRing heard={heard} yaw={hud.yaw} />
            <DamageArrows arrows={damageFrom} yaw={hud.yaw} />

            {/* Grenade Landing Cam PiP frame & label */}
            {pipActive && (
              <div
                style={{
                  position: 'absolute',
                  right: 16,
                  top: 130,
                  width: 'clamp(150px, 20vw, 220px)',
                  aspectRatio: '16 / 10',
                  pointerEvents: 'none',
                  border: '1px solid rgba(52, 211, 153, 0.72)',
                  borderRadius: 6,
                  boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                  zIndex: 10,
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: 6,
                    top: 4,
                    padding: '1px 6px',
                    borderRadius: 4,
                    background: 'rgba(22, 24, 29, 0.85)',
                    color: '#6ee7b7',
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.08em',
                  }}
                >
                  NADE LANDING CAM
                </div>
              </div>
            )}

            {/* Practice Utilities shortcut strip */}
            {inPractice && (
              <div
                style={{
                  position: 'absolute',
                  left: 16,
                  top: 190,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  padding: '6px 9px',
                  borderRadius: 6,
                  background: 'rgba(22, 24, 29, 0.88)',
                  border: '1px solid rgba(59, 130, 246, 0.45)',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 10.5,
                  color: 'rgba(235, 242, 255, 0.92)',
                  pointerEvents: 'none',
                  zIndex: 11,
                }}
              >
                <div style={{ color: '#60a5fa', fontWeight: 700, letterSpacing: '0.08em' }}>
                  PRACTICE · INF UTILITY
                </div>
                <div>
                  [{keyLabel(controls.jumpThrow[0] ?? 'KeyJ')}] Jump-Throw · [{keyLabel(controls.rethrowNade[0] ?? 'KeyK')}] Rethrow · [{keyLabel(controls.clearNades[0] ?? 'KeyL')}] Clear
                </div>
                <div>
                  [{keyLabel(controls.noclip[0] ?? 'KeyN')}] Noclip {noclipRef.current ? 'ON' : 'OFF'} · LMB / LMB+RMB / RMB Tiers
                </div>
              </div>
            )}

            {/* Active Lineup alignment card */}
            {activeLineup && (
              <div
                style={{
                  position: 'absolute',
                  left: '50%',
                  bottom: 110,
                  transform: 'translateX(-50%)',
                  padding: '5px 12px',
                  borderRadius: 6,
                  background: 'rgba(22, 24, 29, 0.92)',
                  border: `1px solid ${activeLineup.aligned ? '#34d399' : '#38bdf8'}`,
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 11,
                  color: '#f1f5f9',
                  pointerEvents: 'none',
                  textAlign: 'center',
                  zIndex: 12,
                }}
              >
                <div style={{ fontWeight: 700, color: activeLineup.aligned ? '#34d399' : '#38bdf8' }}>
                  [{activeLineup.lineup.kind.toUpperCase()}] {activeLineup.lineup.route} → {activeLineup.lineup.site} ·{' '}
                  {activeLineup.lineup.throwStyle.replace('_', '-').toUpperCase()}
                  {activeLineup.aligned ? ' · ALIGNED' : ''}
                </div>
                <div style={{ opacity: 0.85, fontSize: 10 }}>{activeLineup.lineup.purpose}</div>
              </div>
            )}

            {/* The radar. Which enemies are on it is `you.spotted`, decided by
                the server — see `MatchRoom.spotted_by`. */}
            {online && (
              <Radar
                world={worldRef.current}
                me={{ x: hud.x, y: hud.y, yaw: hud.yaw }}
                myId={net.playerId}
                myTeam={myTeam}
                rows={remoteRowsRef.current}
                spotted={you?.spotted ?? EMPTY_SPOTTED}
                pings={you?.pings}
                heard={you?.heard}
                sounds={heard}
                sites={net.mode?.sites}
                bomb={net.modeState?.bomb}
                settings={radarSettings}
                scoresHeld={showScores}
                zoomHeld={radarZoom}
                ownNoise={ownNoiseRef.current}
              />
            )}

            {/* Tactical 3D in-world beacons and edge-clamped callout markers */}
            {online && (
              <TacticalPingsOverlay
                pings={you?.pings}
                camera={sceneRef.current?.camera ?? null}
                playerPos={playerRef.current}
                containerRef={mountRef}
              />
            )}

            {/* Esports Callout Radial Wheel */}
            <CalloutWheel active={showCalloutWheel} selected={calloutSelected} />

            {/* Drawn last, over everything including the crosshair — a flash you
                could aim through would not be a flash. */}
            <FlashAssistToast assist={flashAssist} />
            <FlashOverlay layer={flashLayer} />

            {online && you && (you.fell ?? 0) > 0 && (
              <div
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '58%',
                  transform: 'translateX(-50%)',
                  pointerEvents: 'none',
                  fontFamily: 'monospace',
                  fontSize: '0.8rem',
                  color: '#ff9d94',
                }}
              >
                −{you.fell} fall
              </div>
            )}
          </>
        )}

        {isReplaying && (
          <ReplayBar
            map={mapName}
            playing={replayPlaying}
            timeMs={replayTime}
            durationMs={replayDuration}
            speed={replaySpeed}
            bookmarks={replayBookmarks}
            freecam={freecamActive}
            onToggle={() => {
              demoPlayerRef.current.togglePlay();
              setReplayPlaying(demoPlayerRef.current.isPlaying);
              setReplayTime(demoPlayerRef.current.currentTimeMs);
            }}
            onSeek={(t) => {
              demoPlayerRef.current.seek(t);
              setReplayTime(t);
            }}
            onSpeed={(sp) => {
              demoPlayerRef.current.setSpeed(sp);
              setReplaySpeed(sp);
            }}
            onBookmark={(i) => {
              demoPlayerRef.current.seekToBookmark(i);
              setReplayTime(demoPlayerRef.current.currentTimeMs);
            }}
            onFreecam={toggleFreecam}
            onClose={exitToMenu}
            exporting={exportProgress}
            onExport={startExport}
            onCancelExport={cancelExport}
          />
        )}
        {replayError && <ReplayNotice message={replayError} onDismiss={() => setReplayError('')} />}
        {exportError && (
          <ReplayNotice
            title="Video not exported"
            message={exportError}
            onDismiss={() => setExportError('')}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Where the sounds are coming from.
 *
 * A ring of ticks around the crosshair, one per noise heard, at the bearing the
 * server reported and the opacity of its volume. This is not decoration and it is
 * not an accessibility fallback: the noise system is *information* (see
 * `backend/modules/hassault/noise.py`), and information that only exists in the
 * audio mix is information a player on laptop speakers does not have. Showing it
 * means the two are playing the same game.
 *
 * Deliberately coarse — a direction and a loudness, which is exactly what the wire
 * carries. There is no distance in it because there is no distance on the wire.
 */
function NoiseRing({
  heard,
  yaw,
}: {
  heard: { id: number; at: number; event: NoiseEvent }[];
  yaw: number;
}) {
  const now = Date.now();
  const live = heard.filter((h) => now - h.at < NOISE_TTL_MS);
  if (live.length === 0) return null;
  return (
    <div
      style={{
        position: 'absolute',
        left: '50%',
        top: '50%',
        width: 0,
        height: 0,
        pointerEvents: 'none',
      }}
    >
      {live.map(({ id, at, event }) => {
        const age = (now - at) / NOISE_TTL_MS;
        // Bearing relative to where we are facing, then into screen space: a sound
        // dead ahead has to sit at the top of the ring and swing round as we turn.
        const relative = event.bearing - yaw;
        const radius = 78;
        const x = Math.sin(relative) * radius;
        const y = -Math.cos(relative) * radius;
        return (
          <div
            key={id}
            style={{
              position: 'absolute',
              left: x - 3,
              top: y - 3,
              width: 6,
              height: 6,
              borderRadius: '50%',
              // Shots are the loud, urgent ones and read differently on purpose.
              background: event.kind === 'shot' ? '#ffb86b' : '#cfd8ff',
              opacity: Math.max(0, (1 - age) * Math.min(1, event.volume * 1.6)),
              // Above and below get an outline rather than a position: the ring is
              // a compass, and there is no vertical axis on a compass.
              boxShadow: event.up !== 0 ? '0 0 0 2px rgba(255,255,255,0.35)' : undefined,
            }}
          />
        );
      })}
    </div>
  );
}

/**
 * Four ticks around a centre dot, opening with the weapon's spread.
 *
 * The gap is the honest thing to show: it is the cone the server will actually
 * roll pellets inside, so a shotgun looks like a shotgun without anyone having
 * to read the numbers.
 */
/**
 * The sniper's sight picture, drawn in CSS rather than as a texture.
 *
 * A texture would be an asset, and assets here are either someone else's
 * copyright or something to draw by hand — the same rule the maps and the audio
 * follow. Two radial gradients and a few hairlines is all a scope actually is.
 *
 * The vignette is the mechanical half, not decoration: it is what a scope
 * *costs*. Trading peripheral vision for magnification is the decision the
 * weapon is built around, and a zoom with a clear view all round would be a free
 * upgrade rather than a choice.
 */
function ScopeOverlay({
  magnification,
  hit,
  killed,
}: {
  magnification: number;
  hit: boolean;
  killed: boolean;
}) {
  const color = killed ? '#ff6b6b' : hit ? '#ffd166' : 'rgba(220,255,220,0.85)';
  return (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {/* The blacked-out surround. `min(...)` on both axes keeps the sight
          circular in a pane of any shape rather than stretching to an ellipse. */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background:
            'radial-gradient(circle at 50% 50%, rgba(0,0,0,0) min(31vh, 31vw), ' +
            'rgba(0,0,0,0.55) min(33vh, 33vw), rgba(0,0,0,0.97) min(36vh, 36vw))',
        }}
      />
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: 'min(66vh, 66vw)',
          height: 'min(66vh, 66vw)',
          transform: 'translate(-50%, -50%)',
          borderRadius: '50%',
          border: '1px solid rgba(0,0,0,0.85)',
          boxShadow: 'inset 0 0 60px rgba(0,0,0,0.55)',
        }}
      />
      {/* Crosshairs: full-width hairlines with a gap at the centre, so the thing
          being aimed at is never behind the reticle drawing it. */}
      {[
        { left: '50%', top: 0, width: 1, height: '100%', translate: '-50%, 0' },
        { left: 0, top: '50%', width: '100%', height: 1, translate: '0, -50%' },
      ].map((line, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            left: line.left,
            top: line.top,
            width: line.width,
            height: line.height,
            transform: `translate(${line.translate})`,
            background: color,
            opacity: 0.5,
            // The gap. Cut from the middle of the line itself rather than drawn
            // as two elements per axis.
            WebkitMaskImage:
              i === 0
                ? 'linear-gradient(to bottom, #000 44%, transparent 44%, transparent 56%, #000 56%)'
                : 'linear-gradient(to right, #000 44%, transparent 44%, transparent 56%, #000 56%)',
            maskImage:
              i === 0
                ? 'linear-gradient(to bottom, #000 44%, transparent 44%, transparent 56%, #000 56%)'
                : 'linear-gradient(to right, #000 44%, transparent 44%, transparent 56%, #000 56%)',
          }}
        />
      ))}
      {/* The centre dot, which is where the shot goes. */}
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: 3,
          height: 3,
          transform: hit ? 'translate(-50%, -50%) rotate(45deg)' : 'translate(-50%, -50%)',
          borderRadius: '50%',
          background: color,
        }}
      />
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: 'calc(50% + min(23vh, 23vw))',
          transform: 'translateX(-50%)',
          fontFamily: 'monospace',
          fontSize: '0.7rem',
          color: 'rgba(220,255,220,0.65)',
        }}
      >
        {magnification}×
      </div>
    </div>
  );
}

/**
 * The player's reticle: spec v1 from the settings bag, drawn by the same
 * `crosshairRects` the native HUD draws (`crosshair-vectors.json` pins the two).
 *
 * The HUD unit comes from the height of the game view, exactly as the native
 * client's comes from its window — so a share code is the same size in both.
 * The hitmarker is its own layer around the reticle, never a recolour of it.
 */
function Crosshair({ cone, hit, killed }: { cone: number; hit: boolean; killed: boolean }) {
  const spec = useCrosshairSpec();
  const hudScale = useSetting<number>(HUD_SCALE_KEY) ?? 1;
  const anchor = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(() =>
    typeof window === 'undefined' ? 1080 : window.innerHeight,
  );
  useEffect(() => {
    const host = anchor.current?.parentElement;
    if (!host) return;
    const measure = () => setHeight(host.clientHeight || window.innerHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  const unit = hudUnit(height, hudScale);
  return (
    <div
      ref={anchor}
      style={{ position: 'absolute', left: '50%', top: '50%', pointerEvents: 'none' }}
    >
      <CrosshairShapes
        spec={spec}
        coneGap={coneGapPx(cone, unit)}
        unit={unit}
        hit={hit}
        killed={killed}
      />
    </div>
  );
}
