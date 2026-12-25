/**
 * REST client for the HorribleAssault map pipeline. Mirrors
 * `backend/modules/hassault/models.py`; the backend stays the source of truth.
 */
import { ApiError, apiDelete, apiGet, apiPost } from '../../api';
import type { DrillSpec, DrillSummary } from './training-drill';
import type { AgentSpec } from './cosmetics';
import type { ItemRow } from './net';
import { apiUrl } from '../../origin';

export interface MapSummary {
  name: string;
  /** Always `bundled`: the game plays only the maps it ships. Kept because the
   * server and the native client still send and read it. */
  source: string;
  size: number;
}

export interface CatalogStatus {
  /** Every playable map. Zero only if the bundled maps failed to build. */
  map_count: number;
  bundled_count: number;
  message: string | null;
}

export interface MapEntity {
  type: number;
  name: string;
  x: number;
  y: number;
  z: number;
  yaw: number | null;
  attrs: number[];
}

export interface MapInfo {
  name: string;
  title: string;
  magic: string;
  version: number;
  sfactor: number;
  ssize: number;
  cubic_size: number;
  waterlevel: number;
  watercolor: number[];
  maprevision: number;
  ambient: number;
  flags: number;
  timestamp: number;
  entity_count: number;
  entities: MapEntity[];
  spawns: Record<string, number>;
  truncated: boolean;
  legacy_unscaled_attrs: boolean;
  /** Plane names in the order they appear in the /cubes payload. */
  plane_order: string[];
  /**
   * The map's items, already resolved onto the floor by the server.
   *
   * Served rather than derived from `entities`, the `plane_order` precedent:
   * resolving an item's height is a real rule (an entity's `z` is the mapper's
   * eye, not the ground), and a copy of it here would put Train's items
   * somewhere a match's are not.
   */
  items: ItemRow[];
  /** Level format: "cube" (Cube 1 2.5D heightfield) or "gltf" (full 3D mesh). */
  format?: 'cube' | 'gltf';
  /** Optional URL to fetch the level mesh (GLB) when format is "gltf". */
  meshUrl?: string;
  /**
   * The resolved light rig, sky and fog — served so both clients draw one set of
   * numbers. Absent only from a node older than this field; see `atmosphere.ts`.
   */
  atmosphere?: Atmosphere | null;
  /** The map's point lights, in map coordinates (z up). */
  lights?: MapLight[];
}

/** `backend/modules/hassault/atmosphere.py`. Colours are sRGB hex; directions y-up. */
export interface Atmosphere {
  skyZenith: number;
  skyHorizon: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  sunColor: number;
  sunIntensity: number;
  sunDir: [number, number, number];
  fillColor: number;
  fillIntensity: number;
  fillDir: [number, number, number];
  fogColor: number;
  fogDensity: number;
  exposure: number;
  sunDisc: boolean;
}

export interface MapLight {
  x: number;
  y: number;
  z: number;
  radius: number;
  color: number;
  intensity: number;
}

/**
 * One item kind's numbers, served rather than duplicated here.
 *
 * The `interval` / `zoomLevels` / `plane_order` precedent: the HUD draws the
 * label and a respawn countdown, and Train resolves its own ammunition pickups
 * against `respawn` and `mags` — a hardcoded copy would be a timer that says the
 * armour is back before it is.
 */
export interface ItemSpec {
  kind: string;
  name: string;
  respawn: number;
  health: number;
  armour: number;
  armourCap: number;
  /** Reserve rounds per weapon, as a multiple of that weapon's magazine. */
  mags: number;
  nade: string | null;
}

/** How close a body has to get to take something. Served for the same reason. */
export interface ItemReach {
  radius: number;
  below: number;
  above: number;
}

export interface ItemsResponse {
  reach: ItemReach;
  kinds: ItemSpec[];
}

export interface MatchSummary {
  id: string;
  map: string;
  players: number;
  /** How many of `players` are bots. */
  bots: number;
  maxPlayers: number;
  createdAt: number;
}

/**
 * The constants a grenade's flight is integrated with.
 *
 * Served by `GET /api/hassault/throw` so a client can draw the arc a throw would
 * actually take — including the part a player cannot otherwise see, which is
 * that **running and jumping feed the throw** (`throwInherit`). The server has
 * always added the thrower's own velocity; nothing on screen said so.
 *
 * A route of its own rather than a field on `/tacticals`, because reshaping that
 * response would make every already-installed native binary deserialise an empty
 * list and show no grenades at all, with no error anywhere. A 404 here draws no
 * preview: degraded, not broken.
 */
export interface ThrowPhysics {
  /** Cubes per second squared. `physics.GRAVITY`. */
  gravity: number;
  /** Speed a full overhand throw leaves the hand at. */
  throwSpeed: number;
  /** Fraction of that an underhand lob leaves at. */
  lobScale: number;
  /** Fraction of that a medium toss leaves at. */
  mediumScale?: number;
  /** How much of the thrower's own velocity is added. The invisible one. */
  throwInherit: number;
  /** The same for the thrower's *upward* speed — the jump-throw. Absent from a
   * server that predates it, which reads as `throwInherit`. */
  throwInheritUp?: number;
  /** Extra horizontal speed added per unit of rising jump velocity. */
  throwJumpForward?: number;
  /** How far in front of the eye, and below it, a grenade appears. */
  throwForward: number;
  throwDrop: number;
  /** How small a bounce gets before the grenade is treated as settled. */
  restSpeed: number;
  /** The integrator's own step, and how many of them one tick may take. */
  substep: number;
  maxSubsteps: number;
}

/**
 * One weapon's numbers, as the backend defines them.
 *
 * Fetched rather than hardcoded here. The client needs the fire interval so it
 * does not send input the server will only discard, and a second copy of that
 * constant in TypeScript is a drift trap for no gain — the same reasoning as
 * `plane_order` on `MapInfo`.
 */
export interface WeaponSpec {
  id: string;
  name: string;
  damage: number;
  headMultiplier: number;
  rpm: number;
  /** Seconds between shots, derived from `rpm` server-side so both sides round it identically. */
  interval: number;
  mag: number;
  /** `-1` is unlimited. */
  reserve: number;
  reloadTime: number;
  spread: number;
  pellets: number;
  range: number;
  /** Whether holding the button keeps firing. */
  auto: boolean;
  /**
   * Cubes per second the shot shoves the **shooter**, opposite their aim.
   *
   * AssaultCube's recoil push, and the whole of shoot-jumping: aim at the floor
   * and a shotgun blast reaches ledges a jump cannot. Served rather than
   * hardcoded here because the client has to predict the identical impulse the
   * server is about to apply — two copies of this number is a mispredict on every
   * shot. See `kickVector` in `combat.ts`.
   */
  kickback: number;
  /**
   * Magnifications the scope steps through, in order. Empty means no scope.
   *
   * Served for the same reason `interval` is: these divide both the FOV *and*
   * the mouse sensitivity, so a hardcoded copy here would be an aim that is
   * wrong only while scoped — the hardest kind of wrong to notice.
   */
  zoomLevels: number[];
  /**
   * Cone half-angle while not scoped. Equal to `spread` for every weapon
   * without a scope, so this can be read unconditionally.
   */
  hipfireSpread: number;
  /**
   * The recoil pattern: **absolute** `[yaw, pitch]` offsets from the aim, indexed
   * by how many shots have gone out in this burst. Empty means no pattern.
   *
   * Served, not duplicated, because the server aims the bullets with these exact
   * offsets and the client kicks the camera with them — so the crosshair goes
   * where the rounds go and the pattern is learnable. A second copy here would
   * be a crosshair that lies, which is worse than having no pattern at all.
   *
   * **Absolute, not deltas**, which is the single easiest thing here to get
   * wrong: applying the absolute to a camera that accumulates walks the
   * crosshair away by the running sum, and the weapon is unusable within half a
   * magazine while looking exactly like a tuning problem. See
   * `ShotController.frame`.
   *
   * **Optional**, and not merely for the tests: a guest joining a friend's node
   * over the peer fabric may be talking to a backend older than this field, and
   * the absent case has to mean "no pattern, fall back to noise" rather than
   * being a type error nobody can hit but everybody has to satisfy.
   */
  spray?: [number, number][];
  /** Simulated seconds without firing that resets the pattern to its first shot. */
  sprayReset?: number;
  /**
   * The random cone left once the pattern is doing the aiming. Equal to `spread`
   * for a weapon with no pattern, so this can be read unconditionally — when the
   * server is new enough to send it at all.
   */
  residualSpread?: number;
  /**
   * Distance at which damage starts tapering toward half at `range`. Only the
   * training range reads it, since in a match the server does the falloff.
   * Optional because a backend older than the field does not send it; see
   * `falloffStart` in `training.ts` for the fallback.
   */
  falloffStart?: number;
  /**
   * The accuracy model's inputs (`shotCone` in `trace.ts`). Optional because a
   * backend older than the model sends none, and every default is "no change".
   */
  firstShotSpread?: number | null;
  moveInaccuracy?: number;
  airInaccuracy?: number;
  crouchScale?: number;
  perShotInaccuracy?: number;
  recoveryTime?: number;
  /** The roster (`weapons.py`). Optional: a backend older than it sends none. */
  slot?: 'primary' | 'secondary' | 'melee';
  /** The weapon whose visuals this one borrows. See `weapon-visuals.ts`. */
  model?: string;
  side?: 'any' | 't' | 'ct';
  price?: number;
  killReward?: number;
  penetration?: number;
  armorPen?: number;
  /** Chambers a round; a quick switch cancels it. */
  boltAction?: boolean;
  suppressed?: boolean;
  tagging?: number;
}

/**
 * A friend who could be invited right now.
 *
 * Assembled by the hassault backend from the social roster, so this pane never
 * imports across a module boundary to build it.
 */
export interface Invitee {
  name: string;
  /**
   * Their `@username`, when the roster has resolved one.
   *
   * Empty is a real answer, not a bug: a friend added by friend code before
   * either of you signed in to the game server has no account bound to their
   * person key yet. Served alongside `name` for exactly that reason — prefer this
   * and fall back, rather than rendering an empty row.
   */
  username: string;
  person_id: string;
  friend_code: string;
  /** False means their build predates matches, so an invite would land nowhere. */
  can_play: boolean;
  devices_online: number;
  /** A room on this node they are standing in, and its map — presence beyond
   * online/offline. Empty when they are online but not playing. */
  room: string;
  room_map: string;
}

export interface MatchInvite {
  /**
   * `lobby`: `room` is a lobby on the host's node, to gather in before a match.
   * `match`: `room` is a match already running there. Absent from older senders,
   * which only ever invited to matches.
   */
  kind?: 'lobby' | 'match';
  room: string;
  map: string;
  /** The inviting node id — authenticated by the fabric, unlike `hostName`. */
  host: string;
  /**
   * Who invited you, as `@username` — a **person**, not a machine.
   *
   * This used to be the sender's node name, so an invite from a friend read
   * "horribleComputer invited you": the invite is assembled on the fabric side,
   * where only the device label is in scope, and the account username the rest of
   * the app keys on was never joined in. The backend resolves it against the
   * roster first and the sender's stamp second (`fabric._invite_display_name`).
   */
  hostName: string;
  /** Which of their machines it came from — a secondary detail, since an invite
   * fans out to every device a person has online. */
  hostDevice?: string;
  /** The inviting person, when the roster knows them. Used for per-person mutes. */
  personId?: string;
  ts: number;
  /** When it stops being joinable. A room does not outlive the process hosting
   * it, so an invite has a shelf life rather than sitting there forever. */
  expiresAt?: number;
}

/**
 * One row of the server browser.
 *
 * `host` is the empty string for a match on this node and a node id for a
 * friend's — which is exactly what `join` wants, so a row is joinable without the
 * pane having to know which kind it is looking at.
 */
export interface BrowseMatch extends MatchSummary {
  host: string;
  hostName: string;
}

/**
 * The `host` of a room on the game server rather than on a node — where web
 * players are. Mirrors `ranked.ONLINE_HOST`; joining with it routes through the
 * node's server proxy, and joining with it and no room opens a new online room.
 */
export const ONLINE_HOST = '@server';

/** Someone reachable: a friend on the roster, wherever they happen to be. */
export interface BrowsePlayer {
  name: string;
  person_id: string;
  friend_code: string;
  /** A room id when one of their devices is playing in a match hosted here. */
  room: string;
  can_play: boolean;
  devices_online: number;
}

/**
 * A refresh of the server browser. `peers_asked`/`peers_answered` differ when a
 * friend's node was asked and didn't reply in time — the list is then partial,
 * and saying so beats quietly showing less than there is.
 */
export interface ServerBrowse {
  matches: BrowseMatch[];
  players: BrowsePlayer[];
  peers_asked: number;
  peers_answered: number;
}

/**
 * One grenade's numbers, served rather than duplicated here.
 *
 * The `interval` / `zoomLevels` / `plane_order` precedent: the HUD reads the
 * carry count and the name, and the renderer draws a cloud at `radius` — a
 * hardcoded copy of that would be a smoke drawn a different size from the one
 * actually blocking sight on the server.
 *
 * The list arrives in **slot order**, and the wire carries a slot index rather
 * than an id, so the order is load-bearing: see `NADE_ACTIONS` in `controls.ts`.
 */
export interface TacticalSpec {
  id: string;
  name: string;
  type: 'smoke' | 'flash' | 'he' | 'fire';
  fuseTime: number;
  /** Detonates on contact instead of on the fuse — the incendiary. */
  impact: boolean;
  radius: number;
  duration: number;
  maxDamage: number;
  damagePerSecond: number;
  bounceDamping: number;
  /** Horizontal rolling friction per second while on the floor. */
  friction?: number;
  /** How many you spawn with. */
  carried: number;
}

export interface LaunchNativeOptions {
  /**
   * What was pressed. `train` is not a match at all — the client stays off the
   * socket, because the server's roomless join is join-*or*-create and would seat
   * a learner in whatever firefight is already on that map. `host` opens one and
   * fields `bots`; `join` enters one that exists. `edit` is the map designer —
   * also no socket, and it opens a draft rather than a map (see `blank`).
   */
  /** `ranked` opens a match the game server adjudicates; the rest are local. */
  mode?: 'train' | 'practice' | 'host' | 'join' | 'ranked' | 'duel' | 'edit';
  /** A specific room; empty means "any match on this map, or open one". */
  room_id?: string;
  map_name: string;
  /** A friend's node id, when the room is on their machine. */
  host?: string;
  /** `mode: 'edit'` only: start the draft from solid rock instead of seeding it
   * from `map_name`. Mirrors the native client's `--new`. */
  blank?: boolean;
  /** A wire label only — the node plays you as your account's username. */
  username?: string;
  fullscreen?: boolean;
  raw_input?: boolean;
  max_fps?: number;
  /** Bots to field. `host` only — `add_bot` is host-only on the channel. */
  bots?: number;
  bot_skill?: string;
  /** `train` only: start this aim drill (`drills.py`) instead of the free range. */
  drill?: string;
}

export interface LaunchNativeResult {
  /**
   * How far the launch has got: `starting`, `building`, `launched`, `failed`,
   * or `idle` (only from the status route — "nothing has been launched", which
   * is not the same fact as a launch that failed).
   *
   * A launch is a **job on the node**, not a request: an edited client is
   * compiled before it is started, and a cold build of that crate is minutes.
   * The POST answers `building` rather than not answering, and
   * `nativeLaunchStatus` hands the same job back to a pane that has been
   * unmounted and remounted in the meantime — which is what a tab switch does.
   */
  phase?: 'idle' | 'starting' | 'building' | 'launched' | 'failed';
  launched: boolean;
  pid?: number;
  connect_args: string[];
  message?: string;
  /** The route compiled the client before starting it, and how long that took.
   * Served rather than read out of `message`: the pane is unresponsive for the
   * duration and a build is the one launch measured in minutes. */
  rebuilt?: boolean;
  build_seconds?: number;
  /** It started a build older than its own source — only reachable with
   * `hassault.autoBuildNative` off. Worth saying loudly: this is the failure
   * that reads as "my change did not work". */
  stale?: boolean;
}

/** One player in a room, as `GET /matches/{room}` lists it. */
export interface RosterPlayer {
  name: string;
  team: string;
  alive: boolean;
  kills: number;
  deaths: number;
  bot: boolean;
  rtt_ms: number;
  remote: boolean;
}

export interface MatchRoster {
  room: string;
  map: string;
  mode: string;
  scoreLabel: string;
  scores: Record<string, number>;
  players: RosterPlayer[];
  capacity: number;
}

export interface ModeSpec {
  id: string;
  name: string;
  scoreLabel: string;
  teams: boolean;
}

export type BotSkill = 'easy' | 'normal' | 'hard';

/** Open a match without joining it — the Server pane's Host. */
export function createMatch(map: string, mode = 'dm'): Promise<MatchSummary> {
  return apiPost<MatchSummary>('/hassault/matches', { map, mode });
}

export function getMatchRoster(room: string): Promise<MatchRoster> {
  return apiGet<MatchRoster>(`/hassault/matches/${encodeURIComponent(room)}`);
}

export function addBots(room: string, count: number, skill: BotSkill): Promise<unknown> {
  return apiPost(`/hassault/matches/${encodeURIComponent(room)}/bots`, { count, skill });
}

/** Remove bots, newest first; no `count` removes them all. */
export function removeBots(room: string, count?: number): Promise<unknown> {
  const q = count === undefined ? '' : `?count=${count}`;
  return apiDelete(`/hassault/matches/${encodeURIComponent(room)}/bots${q}`);
}

export function inviteToMatch(room: string, who: string): Promise<unknown> {
  return apiPost(`/hassault/matches/${encodeURIComponent(room)}/invite`, { who });
}

export function listModes(): Promise<ModeSpec[]> {
  return apiGet<ModeSpec[]>('/hassault/modes');
}

export function listMatches(): Promise<MatchSummary[]> {
  return apiGet<MatchSummary[]>('/hassault/matches');
}

/** Matches and players, here and on friends' nodes. Slower than `listMatches`:
 * it waits on the peer fan-out, so it is a refresh button, not a poll. */
export function browseServers(): Promise<ServerBrowse> {
  return apiGet<ServerBrowse>('/hassault/browse');
}

export function listWeapons(): Promise<WeaponSpec[]> {
  return apiGet<WeaponSpec[]>('/hassault/weapons');
}

export function getItems(): Promise<ItemsResponse> {
  return apiGet<ItemsResponse>('/hassault/items');
}

export function listTacticals(): Promise<TacticalSpec[]> {
  return apiGet<TacticalSpec[]>('/hassault/tacticals');
}

/**
 * The constants a grenade's flight is integrated with.
 *
 * Separate from `listTacticals` on purpose — see `ThrowPhysics`. A caller that
 * cannot reach it draws no trajectory preview rather than integrating with
 * zeros, which would draw a straight line into the floor.
 */
export function getThrowPhysics(): Promise<ThrowPhysics> {
  return apiGet<ThrowPhysics>('/hassault/throw');
}

/**
 * Maps a **rated** match can be played on.
 *
 * The game server's own answer, proxied by this node — not a local filter on
 * `source === 'bundled'`. The two agree today, and the server's is the one that
 * decides: a map added on either side then needs no matching change on the other.
 * An empty list means the server could not be reached, which is a reason to grey
 * Ranked out rather than to let a join fail at the socket.
 */
export async function getRankedMaps(): Promise<string[]> {
  return (await getRankedInfo()).maps;
}

/** The rated maps, and the map every rated duel is fought on (empty from a
 * server too old to run duels). */
export async function getRankedInfo(): Promise<{ maps: string[]; duelMap: string }> {
  const res = await apiGet<{ maps?: string[]; duelMap?: string }>('/hassault/ranked/maps');
  return { maps: res.maps ?? [], duelMap: res.duelMap ?? '' };
}

/** A duel rating, as the game server keeps it (`hassault_rating.py`). */
export interface DuelRating {
  rating: number;
  rd: number;
  games: number;
  wins: number;
  losses: number;
  draws?: number;
  placed: boolean;
  placementGames: number;
  tier: string;
  tierNumber: number;
}

/** Our own duel rating, through the node (which proxies the server). */
export function getMyRating(): Promise<DuelRating> {
  return apiGet<DuelRating>('/hassault/ranked/rating');
}

export function launchNativeFps(opts: LaunchNativeOptions): Promise<LaunchNativeResult> {
  return apiPost<LaunchNativeResult>('/hassault/launch_native', opts);
}

/**
 * Where this node's launch has got to, if one is running.
 *
 * Read on mount as well as while polling. That is the whole of the tab-switch
 * fix: a pane is unmounted when its tab loses focus, taking the promise it was
 * awaiting with it, and without this the remounted pane shows an idle button
 * over a `cargo build` still running behind it.
 */
export function nativeLaunchStatus(): Promise<LaunchNativeResult> {
  return apiGet<LaunchNativeResult>('/hassault/launch_native/status');
}

// ---- the native client's own installation ------------------------------------

/**
 * Where the native client would come from if it were launched right now.
 *
 * Mirrors `models.NativeClientStatus`. `source` is served rather than worked out
 * here on purpose: the three tiers are resolved in Python, and a second copy of
 * that ordering in TypeScript is a second chance to get it backwards — which
 * would show an install button over a local build that is about to win anyway.
 */
export interface NativeClientStatus {
  /** `setting` | `build` | `download` | `none`. */
  source: 'setting' | 'build' | 'download' | 'none';
  binary: string | null;
  version: string;
  installed: boolean;
  /** Whether GitHub published a digest for the installed asset. Meaningless when
   * `installed` is false — an unverified install is a fact worth showing, not an
   * error. */
  verified: boolean;
  installed_size_bytes?: number | null;
  /** A checkout is present, so building is an option too. */
  has_crate: boolean;
}

export function nativeClientStatus(): Promise<NativeClientStatus> {
  return apiGet<NativeClientStatus>('/hassault/client/status');
}

export function removeNativeClient(version = ''): Promise<{ removed: boolean }> {
  return apiPost<{ removed: boolean }>('/hassault/client/remove', { version });
}

/** One progress event from `client_install.install_client`. */
export interface ClientInstallEvent {
  status?: 'resolving' | 'downloading' | 'verifying' | 'done';
  error?: string;
  asset?: string;
  total?: number;
  completed?: number;
  version?: string;
  verified?: boolean;
}

/**
 * Download the prebuilt client, reporting progress as it goes.
 *
 * NDJSON rather than a plain POST for the same reason `llamacpp/install` is: this
 * is tens of megabytes over somebody's connection, and a request that merely takes
 * a minute to return is indistinguishable from one that has hung.
 *
 * Resolves with the terminal event. A stream that ends with neither `done` nor an
 * `error` is reported as one rather than resolving quietly — a truncated install
 * that says nothing is exactly the state `install_client` deletes its directory to
 * avoid leaving behind.
 */
export async function installNativeClient(
  onEvent: (event: ClientInstallEvent) => void,
  version = '',
): Promise<ClientInstallEvent> {
  const res = await fetch(apiUrl('/api/hassault/client/install'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version }),
  });
  if (!res.ok || !res.body) {
    throw new Error(`could not start the client install: ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // A holder rather than a bare `let`: every write happens inside `consume`, and
  // TypeScript's control-flow analysis cannot see through the closure — it narrows
  // a plain local to `null` and then to `never` at the check below.
  const seen: { last: ClientInstallEvent | null } = { last: null };

  const consume = (line: string) => {
    const text = line.trim();
    if (!text) return;
    let event: ClientInstallEvent;
    try {
      event = JSON.parse(text) as ClientInstallEvent;
    } catch {
      // A half-written line is normal mid-stream; the loop below only calls this
      // on complete ones, so anything unparseable here is genuinely malformed and
      // is worth skipping rather than killing the install over.
      return;
    }
    seen.last = event;
    onEvent(event);
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    // The last element is whatever came after the final newline: a partial line,
    // or '' when the chunk ended cleanly. Either way it is not ready yet.
    buffer = lines.pop() ?? '';
    for (const line of lines) consume(line);
  }
  consume(buffer);

  const terminal = seen.last;
  if (!terminal || (!terminal.error && terminal.status !== 'done')) {
    return { error: 'the install ended without finishing' };
  }
  return terminal;
}

// ---- the account, straight from the game server ---------------------------
//
// In the dashboard and the native client every call below goes to the node, and
// the node — which holds the player's game-server token — proxies the account
// ones to `/api/hassault/account/*` (`backend/modules/hassault/routes.py`). The
// standalone browser game has no node: its page carries the token itself. It
// installs a token source here, and the account calls then go to the game server
// directly, on the server's own paths, with the bearer header.

let serverToken: (() => string | null) | null = null;

/**
 * Send the account calls (inventory, equips, drops, wallet, trades, market)
 * straight to the game server, authenticated by `getToken`. `null` restores the
 * node route. The game server is whatever `apiUrl` resolves to, so a page that
 * set a backend origin (`initBackendOrigin`) reaches it there.
 */
export function routeAccountToGameServer(getToken: (() => string | null) | null): void {
  serverToken = getToken;
}

/** The account's token for the game server's own routes, when they are in use. */
export function gameServerToken(): string | null {
  return serverToken?.() ?? null;
}

/** Whether the account calls are going to the game server directly. */
export function accountRoutedToGameServer(): boolean {
  return serverToken !== null;
}

/** One request to the game server's `/api/hassault{path}`, as the account. */
async function serverCall<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = serverToken?.();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(apiUrl(`/api/hassault${path}`), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit',
  });
  const text = await res.text();
  if (!res.ok) {
    // The server's `detail` is written for the player ("a key costs 250
    // credits"); a bare status is not.
    let message = `${method} ${path} failed: ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      if (typeof parsed.detail === 'string') message = parsed.detail;
    } catch {
      // non-JSON error body — keep the status message
    }
    throw new ApiError(message, res.status);
  }
  return JSON.parse(text) as T;
}

export interface SkinDefinition {
  id: string;
  name: string;
  weaponId: string;
  rarity:
    | 'consumer'
    | 'industrial'
    | 'mil_spec'
    | 'restricted'
    | 'classified'
    | 'covert'
    | 'special';
  rarityColor: string;
  collection: string;
  baseColor: string;
  accentColor: string;
  patternType: string;
  description: string;
}

export interface SkinInstance {
  instanceId: string;
  skinId: string;
  floatValue: number;
  wearName: string;
  patternSeed: number;
  acquiredAt: number;
  isEquipped: boolean;
  /** The sides it is on, where the game server keeps the account. Absent
   * from a node's own inventory, which has one equip per weapon. */
  equippedSides?: ('t' | 'ct')[];
  isTradable: boolean;
  statTrackerKills: number | null;
  definition?: SkinDefinition;
}

export async function listSkinCatalog(): Promise<SkinDefinition[]> {
  if (!serverToken) return apiGet<SkinDefinition[]>('/hassault/skins/catalog');
  try {
    return await serverCall<SkinDefinition[]>('GET', '/skins/catalog');
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw err;
    // A game server from before it served the catalog: every skin that can be
    // earned there is in one of its cases, so their contents are the catalog.
    const seen = new Map<string, SkinDefinition>();
    for (const c of await listCases()) for (const s of c.contents) seen.set(s.id, s);
    return [...seen.values()];
  }
}

export function getSkinInventory(): Promise<SkinInstance[]> {
  if (serverToken) return serverCall<SkinInstance[]>('GET', '/account/inventory');
  return apiGet<SkinInstance[]>('/hassault/skins/inventory');
}

/** Equip an item, for one side or (no `side`) both. */
export function equipSkin(instanceId: string, side?: 't' | 'ct'): Promise<{ ok: boolean }> {
  const query = side ? `&side=${side}` : '';
  if (serverToken) {
    return serverCall(
      'POST',
      `/account/equip?instance_id=${encodeURIComponent(instanceId)}${query}`,
    );
  }
  return apiPost<{ ok: boolean }>(
    `/hassault/skins/equip?instance_id=${encodeURIComponent(instanceId)}${query}`,
    {},
  );
}

/** Take the skin off a weapon for one side, or both. Server-kept accounts only. */
export function unequipSkin(weaponId: string, side?: 't' | 'ct'): Promise<{ ok: boolean }> {
  const query = side ? `&side=${side}` : '';
  if (serverToken) {
    return serverCall('POST', `/account/unequip?weapon_id=${encodeURIComponent(weaponId)}${query}`);
  }
  return apiPost<{ ok: boolean }>(
    `/hassault/skins/unequip?weapon_id=${encodeURIComponent(weaponId)}${query}`,
    {},
  );
}

/** What the care-package banner is allowed to offer, straight from the ledger. */
export interface DropStatus {
  level: number;
  totalXp: number;
  levelProgressPercent: number;
  dropsEarned: number;
  dropsClaimed: number;
  available: number;
  xpPerLevel: number;
  xpToNextDrop: number;
}

export function getDropStatus(): Promise<DropStatus> {
  if (serverToken) return serverCall<DropStatus>('GET', '/account/drops');
  return apiGet<DropStatus>('/hassault/skins/drops');
}

/**
 * Spend one level-up entitlement.
 *
 * Rejects with the server's reason when there is nothing to spend — the button
 * is disabled on `available`, but the gate that matters is the 409, since the
 * count the browser is holding is a copy.
 */
export function claimLevelUpDrop(): Promise<SkinInstance & { remaining: number }> {
  if (serverToken) return serverCall('POST', '/account/claim_drop');
  return apiPost<SkinInstance & { remaining: number }>('/hassault/skins/claim_drop', {});
}

export function executeTradeUp(instanceIds: string[]): Promise<SkinInstance> {
  // The node takes the bare list; the server's route names it.
  if (serverToken) return serverCall('POST', '/account/tradeup', { instanceIds });
  return apiPost<SkinInstance>('/hassault/skins/tradeup', instanceIds);
}

export function listInvitees(): Promise<Invitee[]> {
  return apiGet<Invitee[]>('/hassault/invitees');
}

export function listInvites(): Promise<MatchInvite[]> {
  return apiGet<MatchInvite[]>('/hassault/invites');
}

export function getCatalogStatus(): Promise<CatalogStatus> {
  return apiGet<CatalogStatus>('/hassault/status');
}

export function listMaps(): Promise<MapSummary[]> {
  return apiGet<MapSummary[]>('/hassault/maps');
}

/** One rarity's chance in a case. */
export interface CaseOdds {
  rarity: string;
  /** 0..1. The case's odds sum to one. */
  chance: number;
}

/** A weapon case as served (`cases.py`): what is in it and the odds it rolls at. */
export interface CaseSpec {
  id: string;
  name: string;
  odds: CaseOdds[];
  contents: SkinDefinition[];
}

/** The account's wallet, kept on the game server (`hassault_wallet.py`). */
export interface Wallet {
  balance: number;
  keyPrice: number;
  cases: { instanceId: string; caseId: string; name: string }[];
  keys: number;
  history: { delta: number; kind: string; ref: string; at: number }[];
}

/** Whether this account may trade, and why not (`hassault_trading.py`). */
export interface TradeEligibility {
  accountId: string;
  eligible: boolean;
  reasons: string[];
  level: number;
  serverMatches: number;
}

/** One trade. `give` is what `from` hands over, `want` what `to` does. */
export interface Trade {
  tradeId: string;
  from: string;
  to: string;
  give: string[];
  want: string[];
  /** offered | accepted | done | declined | cancelled | expired | failed */
  state: string;
  reason: string;
  createdAt: number;
  /** When an accepted trade's confirm arms (epoch seconds). */
  armsAt: number | null;
}

/** An item a partner could trade, or one listed on the market. */
export type TradableItem =
  | (SkinInstance & { kind: 'skin' })
  | { instanceId: string; kind: 'case' | 'key'; defId: string };

export interface Listing {
  listingId: string;
  price: number;
  sellerId: string;
  listedAt: number;
  kind: string;
  item: SkinInstance | { instanceId: string; defId: string };
}

export function getTradeEligibility(): Promise<TradeEligibility> {
  if (serverToken) return serverCall('GET', '/account/trade/eligibility');
  return apiGet<TradeEligibility>('/hassault/trade/eligibility');
}

export function getTradeLink(rotate = false): Promise<{ token: string }> {
  if (serverToken) return serverCall('GET', `/account/trade/link?rotate=${rotate}`);
  return apiGet<{ token: string }>(`/hassault/trade/link?rotate=${rotate}`);
}

export function getPartnerItems(partnerId: string, token = ''): Promise<TradableItem[]> {
  const path = `/trade/partner/${encodeURIComponent(partnerId)}?token=${encodeURIComponent(token)}`;
  if (serverToken) return serverCall('GET', `/account${path}`);
  return apiGet<TradableItem[]>(`/hassault${path}`);
}

export function listTrades(): Promise<Trade[]> {
  if (serverToken) return serverCall('GET', '/account/trades');
  return apiGet<Trade[]>('/hassault/trades');
}

export function offerTrade(offer: {
  to: string;
  give: string[];
  want: string[];
  token?: string;
}): Promise<Trade> {
  if (serverToken) return serverCall('POST', '/account/trades', offer);
  return apiPost<Trade>('/hassault/trades', offer);
}

export function actOnTrade(
  tradeId: string,
  action: 'accept' | 'confirm' | 'decline' | 'cancel',
): Promise<Trade> {
  const path = `/trades/${encodeURIComponent(tradeId)}/${action}`;
  if (serverToken) return serverCall('POST', `/account${path}`);
  return apiPost<Trade>(`/hassault${path}`, {});
}

export function listMarket(skinId?: string): Promise<Listing[]> {
  const query = skinId ? `?skin_id=${encodeURIComponent(skinId)}` : '';
  // A public read on the server, so it has no account path.
  if (serverToken) return serverCall('GET', `/market${query}`);
  return apiGet<Listing[]>(`/hassault/market${query}`);
}

export function listForSale(
  instanceId: string,
  price: number,
): Promise<{ listingId: string; price: number; fee: number }> {
  if (serverToken) return serverCall('POST', '/account/market/list', { instanceId, price });
  return apiPost<{ listingId: string; price: number; fee: number }>('/hassault/market/list', {
    instanceId,
    price,
  });
}

export function actOnListing(listingId: string, action: 'buy' | 'cancel'): Promise<unknown> {
  const path = `/market/${encodeURIComponent(listingId)}/${action}`;
  if (serverToken) return serverCall('POST', `/account${path}`);
  return apiPost<unknown>(`/hassault${path}`, {});
}

export function listCases(): Promise<CaseSpec[]> {
  if (serverToken) return serverCall('GET', '/cases');
  return apiGet<CaseSpec[]>('/hassault/cases');
}

export function getWallet(): Promise<Wallet> {
  if (serverToken) return serverCall('GET', '/account/wallet');
  return apiGet<Wallet>('/hassault/wallet');
}

/** Spend credits on a key. Rejects (409) when they do not cover it. */
export function buyCaseKey(): Promise<{ instanceId: string; balance: number }> {
  if (serverToken) return serverCall('POST', '/account/keys/buy');
  return apiPost<{ instanceId: string; balance: number }>('/hassault/wallet/keys/buy', {});
}

/** Open an owned case with a key: the skin it made, inventory-shaped. */
export function openCase(instanceId: string): Promise<SkinInstance & { caseId: string }> {
  if (serverToken) {
    return serverCall('POST', `/account/cases/open?instance_id=${encodeURIComponent(instanceId)}`);
  }
  return apiPost<SkinInstance & { caseId: string }>(
    `/hassault/wallet/cases/open?instance_id=${encodeURIComponent(instanceId)}`,
    {},
  );
}

/** The agents a player may wear, and on which sides (`cosmetics.py`). */
export function listAgents(): Promise<AgentSpec[]> {
  return apiGet<AgentSpec[]>('/hassault/agents');
}

/** The aim drills a player on `map` can start: its own, plus the any-map ones. */
export function listDrills(map: string): Promise<DrillSummary[]> {
  return apiGet<DrillSummary[]>(`/hassault/drills?map=${encodeURIComponent(map)}`);
}

/**
 * One drill, expanded for a run (`drills.expand`). `x`/`y` are where the player
 * stands, which only the any-map drill reads: its targets go on the spawns
 * nearest it.
 */
export function getDrill(id: string, map: string, x: number, y: number): Promise<DrillSpec> {
  const query = `map=${encodeURIComponent(map)}&x=${x.toFixed(2)}&y=${y.toFixed(2)}`;
  return apiGet<DrillSpec>(`/hassault/drills/${encodeURIComponent(id)}?${query}`);
}

export function getMapInfo(name: string): Promise<MapInfo> {
  return apiGet<MapInfo>(`/hassault/maps/${encodeURIComponent(name)}`);
}

/** Reports download progress in bytes. `total` is null when the response didn't
 * say how big it is. */
export type ProgressFn = (loaded: number, total: number | null) => void;

/**
 * The cube grid: nine byte planes concatenated, `ssize * ssize` bytes each.
 *
 * Deliberately not JSON — a 256×256 map is 65 536 cubes across nine fields, which
 * is ~590 000 numbers. Fetched as an ArrayBuffer so the planes become typed array
 * views with no parsing and no copy.
 *
 * Read through a stream reader when `onProgress` is given, so the loading screen
 * shows the real byte count rather than a spinner. `Content-Length` is present
 * (the route builds a materialised `Response`, and nothing gzips it) and is
 * CORS-safelisted, so it survives the Vite dev proxy. Two things this must not
 * assume: that the header exists at all, and that the download takes any time —
 * the route sets `Cache-Control: max-age=3600`, so a warm reload finishes in one
 * frame.
 */
export async function getMapCubes(name: string, onProgress?: ProgressFn): Promise<ArrayBuffer> {
  // Raw fetch rather than `apiGet`, which assumes JSON. `apiUrl` resolves the
  // backend origin but does *not* add the `/api` prefix — `apiGet` does that.
  const res = await fetch(apiUrl(`/api/hassault/maps/${encodeURIComponent(name)}/cubes`), {
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error(`could not load cubes for ${name}: ${res.status}`);

  const header = res.headers.get('content-length');
  const total = header ? Number(header) : null;
  // No callback, or a body that can't be streamed: take the simple path.
  if (!onProgress || !res.body) {
    const buffer = await res.arrayBuffer();
    onProgress?.(buffer.byteLength, total ?? buffer.byteLength);
    return buffer;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }

  // Concatenated rather than returned as chunks: `World` adopts one contiguous
  // buffer as nine plane views, which is the whole reason this isn't JSON.
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // A stream that ended short of the advertised length is a truncated map, and
  // `World` would read past the end of a plane rather than fail.
  if (total !== null && loaded !== total) {
    throw new Error(`map ${name} download was truncated (${loaded} of ${total} bytes)`);
  }
  return out.buffer;
}

// ---- identity ----------------------------------------------------------------

/** Who this node plays as. `enlisted` is having a username — the backend refuses a
 * join without one, so the pane must too. Mirrors `models.SessionInfo`. */
export interface SessionInfo {
  signed_in: boolean;
  account_id: string | null;
  display_name: string | null;
  username: string | null;
  /** Pre-fill for the chooser when `username` is null. A suggestion, not a hold. */
  suggested_username: string;
  enlisted: boolean;
}

/** `refresh` re-reads the account from the game server, which is how a username
 * claimed on another machine shows up here. Slower, so it's opt-in. */
export function getSession(refresh = false): Promise<SessionInfo> {
  return apiGet<SessionInfo>(`/hassault/session${refresh ? '?refresh=true' : ''}`);
}

export interface PostMatchSummary {
  mapName: string;
  won: boolean;
  kills: number;
  deaths: number;
  headshots: number;
  headshotPercent: number;
  damageDealt: number;
  /**
   * Bombs planted or defused, flags captured — the numbers a fight-shaped card
   * could not describe. A defuse specialist can finish a match with zero of
   * everything above this line.
   */
  objectives: number;
  /**
   * Which mode was played (`dm`, `tdm`, `ctf`, `defuse`).
   *
   * Recorded because it cannot be recovered afterwards: a 5-3 in rounds and a
   * 5-3 in kills are the same two numbers. Rows written before modes existed
   * read `dm`, which is what they genuinely were.
   */
  mode: string;
  isMvp: boolean;
  /** How many other players were in the room — bots included. Zero is a solo
   * warm-up, and the card says so rather than calling it a victory. */
  opponents: number;
  xpGained: number;
  currentLevel: number;
  levelProgressPercent: number;
  /** Career XP, summed from the match rows rather than counted separately. */
  totalXp: number;
  earnedDrop: SkinInstance | null;
  timestamp: number;
  /** The row this came from, in `hassault_matches`. */
  matchId: string;
}

export function getProcessStatus(): Promise<{ running: boolean; pid?: number }> {
  return apiGet<{ running: boolean; pid?: number }>('/hassault/match/process_status');
}

export function getLatestMatchSummary(): Promise<PostMatchSummary | null> {
  return apiGet<PostMatchSummary | null>('/hassault/match/latest_summary');
}

export function dismissMatchSummary(): Promise<{ ok: boolean }> {
  return apiPost<{ ok: boolean }>('/hassault/match/dismiss_summary', {});
}

export interface LineupSpec {
  id: string;
  site: string;
  side: 'T' | 'CT';
  kind: 'smoke' | 'flash' | 'he' | 'fire';
  route: string;
  purpose: string;
  throwStyle: 'overhand' | 'medium' | 'underhand' | 'jump_throw';
  jumpThrow: boolean;
  power: number;
  from: [number, number, number];
  yaw: number;
  pitch: number;
  land: [number, number, number];
}

export function fetchMapLineups(mapName: string): Promise<LineupSpec[]> {
  return apiGet<LineupSpec[]>(`/hassault/maps/${encodeURIComponent(mapName)}/lineups`);
}
