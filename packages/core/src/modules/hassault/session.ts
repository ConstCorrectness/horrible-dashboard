/**
 * The `hassault` `/ws` channel, as a small stateful object the pane can drive.
 *
 * Split from `net.ts` on purpose: everything in `net.ts` is pure and unit-tested
 * headless, and importing the shell's socket module would open a real WebSocket
 * at import time, which is exactly what breaks a node test run.
 */
import { reportActivity } from './activity';
import type { MatchInvite } from './api';
import { parseCosmetics, parseCosmeticsMap, type Cosmetics } from './cosmetics';
import { clearInviteNotification } from './invite-notify';
import { subscribeChannel, sendChannel } from '../../ws';
import {
  PingTracker,
  Predictor,
  RosterCache,
  SnapshotBuffer,
  SUPPORTED_MODE_V,
  WIRE_CAPS,
  type Command,
  type DetonateFx,
  type Fx,
  type ItemRow,
  type ModeInfo,
  type ModeShared,
  type MoveState,
  type NoiseEvent,
  type SelfState,
  type ShotFx,
  type Snapshot,
} from './net';
import { NetStats } from './net-stats';

export interface MatchPeer {
  id: string;
  name: string;
  team: number;
  rtt: number;
  stale: boolean;
  hp: number;
  alive: boolean;
  kills: number;
  deaths: number;
  bot: boolean;
  /** Crouch animation, 0..1 — the avatar is drawn to this height. */
  crouch: number;
}

export type KillFeedTeam = 'CT' | 'T' | 'FFA';

/** One event in the kill feed, with full CS2 / CS:GO visual and modifier depth. */
export interface KillNote {
  id: number;
  text: string;
  mine: boolean;
  ts: number;
  killerName: string;
  killerTeam: KillFeedTeam;
  assisterName?: string;
  assisterTeam?: KillFeedTeam;
  victimName: string;
  victimTeam: KillFeedTeam;
  weaponId: string;
  isHeadshot: boolean;
  isWallbang: boolean;
  isThroughSmoke: boolean;
  isNoScope: boolean;
  isAirborne: boolean;
  isBlind: boolean;
  isNutshot: boolean;
  isBackstab?: boolean;
  isLocalPlayerInvolved: boolean;
}

/** How long a kill stays on the feed (6.0s default duration). */
const KILL_TTL_MS = 6000;
/**
 * How long the kill card deck stays up after the *latest* kill in it.
 *
 * Aged as a streak rather than card by card, so the tier numbering (I, II, III)
 * of the cards still showing never shifts under the player. Without it the deck
 * only cleared on death or a round boundary — never, in a deathmatch.
 */
export const ROUND_KILL_TTL_MS = 6000;

export interface SessionState {
  status: 'idle' | 'joining' | 'joined' | 'error';
  room: string;
  map: string;
  playerId: string;
  peers: MatchPeer[];
  error: string;
  rtt: number;
  /** Our own health, ammo and hitmarkers — never sent to anyone else. */
  you: SelfState | null;
  /** Kills per team, indexed by team number. */
  scores: number[];
  killfeed: KillNote[];
  /** Consecutive kills by the local player this round/life for the CS2 kill card deck. */
  roundKills: KillNote[];
  /**
   * The node hosting this match, empty when it is our own.
   *
   * Only a label for the UI: a remote match is driven through exactly the same
   * events, because our backend proxies for us and hands the browser the same
   * `welcome` and `snapshot` frames it would produce locally.
   */
  host: string;
  /** Whether this match is being adjudicated by the game server. A rated result
   * is the only kind anything comparative may ever be built on — see
   * `backend/games_server/hassault_rooms.py`. */
  ranked: boolean;
  /**
   * The room's host-controlled practice aids (`ROOM_SETTINGS` in
   * `backend/games_server/hassault_rooms.py`), and who the host is. `null` when
   * the server keeps none — a node-hosted room, where the host is whoever runs it
   * and the settings are their own console's.
   */
  roomSettings: Record<string, boolean> | null;
  hostId: string;
  /** The server's answer to the last refused `setRoomSetting`, for the console. */
  roomNotice: string;
  /** Invitations from friends, newest first. */
  invites: MatchInvite[];
  /**
   * Items lying on this map, from the welcome. Placements never move, so they
   * arrive once; which of them are currently *gone* rides in every snapshot.
   */
  items: ItemRow[];
  /** Ids of items currently taken, from the last snapshot. */
  itemsOut: number[];
  /**
   * Which mode this room is running, and its static configuration.
   *
   * `null` means the server sent none, which is a different claim from
   * "deathmatch": a pane that defaulted it would draw a round clock reading zero
   * over a game that has no rounds.
   */
  mode: ModeInfo | null;
  /** Its public state, from the last snapshot that carried one. */
  modeState: ModeShared | null;
  /**
   * The banner for the last objective event, and when it arrived.
   *
   * Held here rather than in the pane because the events arrive on the socket
   * and a component that missed one while unmounted would silently skip it —
   * the same argument the kill feed makes for living here.
   */
  objective: ObjectiveNote | null;
  /**
   * The lobby we are sitting in, or `null`.
   *
   * Independent of the match: a lobby outlives the match it starts, so leaving
   * the match (or `reset`) keeps it — that is what puts you back with the same
   * party afterwards. See `backend/modules/hassault/lobby.py`.
   */
  lobby: LobbyState | null;
  /** The last thing the lobby refused, shown in the lobby rather than the match. */
  lobbyError: string;
  /** This match's chat, oldest first, as the *server* sent it — never a local echo. */
  chat: ChatLine[];
  /** Why the last message was refused ("slow down"), cleared by the next accepted one. */
  chatNotice: string;
  /**
   * Teammates holding their radio key right now, player id → name, from the
   * server's `voice` relay. The indicator, not the audio: it is what lets a team
   * see who is talking when two voices arrive at once.
   */
  radio: Record<string, string>;
  /** Voice participation state per player in the active match room (`lobby_voice` events). */
  matchVoice: Record<string, { on: boolean; muted: boolean }>;
  /** Server-wide Clubhouse DJ track triggered via `!song` in chat. */
  djTrack: DjTrackState | null;
  /**
   * How each player looks, by player id (`cosmetics.ts`): the welcome's copy,
   * then each `joined` and `cosmetics` event. A player missing here is drawn
   * as the team default, which is also what an older server means.
   */
  cosmetics: Record<string, Cosmetics>;
  /** Where we stand in the rated duel queue, while queued; `null` otherwise. */
  duelQueue: DuelQueueStatus | null;
  /**
   * The last rated duel's result, from the server's `rating_update`. Survives
   * leaving the room, like the lobby: it is read in the menu afterwards.
   */
  ratingUpdate: RatingUpdate | null;
}

/** Now-playing track from the server-wide Clubhouse DJ (`!song` chat command). */
export interface DjTrackState {
  id: string;
  title: string;
  url: string;
  requester: string;
  startedAt: number;
}

/** `duel_queue`: the server's answer while we wait to be paired. */
export interface DuelQueueStatus {
  queued: boolean;
  position?: number;
  waiting?: number;
  /** Seconds waited, by the server's clock. */
  waited?: number;
  rating?: number;
}

/** `rating_update`: a rated duel ended and our rating moved. */
export interface RatingUpdate {
  before: number;
  after: number;
  delta: number;
  won: boolean;
  draw: boolean;
  reason?: string;
  rating?: { tier?: string; placed?: boolean; games?: number; placementGames?: number };
}

/** One chat message, exactly as `backend/modules/hassault/chat.py` stamps it. */
export interface ChatLine {
  id: string;
  /** Server clock, ms — the only clock every recipient shares. */
  ts: number;
  senderId: string;
  senderName: string;
  team: number;
  isTeam: boolean;
  text: string;
  /** Local receipt time (`performance.now()`), for fading only. */
  at: number;
}

/** How many lines the chat box keeps; the server sends no history. */
export const CHAT_KEEP = 100;

/**
 * Read one `chat` event. An older server sends no `id`/`ts`; those lines get a
 * local stand-in id so they still render, and cannot be deduplicated.
 */
export function parseChatLine(data: Record<string, unknown>): ChatLine | null {
  const text = typeof data.text === 'string' ? data.text : '';
  if (!text.trim()) return null;
  const at = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    id: typeof data.id === 'string' && data.id ? data.id : `local-${at}-${Math.random()}`,
    ts: typeof data.ts === 'number' ? data.ts : Date.now(),
    senderId: String(data.senderId ?? ''),
    senderName: String(data.senderName ?? ''),
    team: typeof data.team === 'number' ? data.team : 0,
    isTeam: Boolean(data.isTeam),
    text,
    at,
  };
}

export interface LobbyMember {
  id: string;
  name: string;
  ready: boolean;
  host: boolean;
  remote: boolean;
  /** In the lobby's voice channel. */
  voice: boolean;
  /** Their mic is muted (only meaningful while `voice`). */
  muted: boolean;
}

export interface LobbyChatLine {
  /** Empty for a system line ("kim joined"). */
  from: string;
  memberId: string;
  text: string;
  ts: number;
}

/** The whole lobby, pushed on every change — never patched. */
export interface LobbyState {
  id: string;
  map: string;
  mode: string;
  /** The match this lobby started, while it is still running. */
  room: string;
  revision: number;
  maxPlayers: number;
  members: LobbyMember[];
  chat: LobbyChatLine[];
  /** Which member is us. */
  you: string;
  isHost: boolean;
  /** The node hosting the lobby; empty when it is ours. */
  host: string;
}

/** The host pressed Start: the match to join, and where it runs. */
export interface LobbyStart {
  room: string;
  map: string;
  mode: string;
  host: string;
}

/** One objective banner, already phrased. */
export interface ObjectiveNote {
  id: number;
  text: string;
  /** Whether it was our side's doing, which is the only thing deciding colour. */
  mine: boolean;
  ts: number;
}

/**
 * How long an objective banner stays up.
 *
 * Longer than a hitmarker and shorter than the round it belongs to: a plant is
 * a thing you want to have noticed, and one still up when the next arrives is
 * two sentences fighting for one line.
 */
const OBJECTIVE_TTL_MS = 2600;

/**
 * One line for an objective event, and whether it was ours.
 *
 * Returns `null` for anything that is not one, so `absorb` can use it as the
 * test as well as the phrasing — a second list of the same fourteen kinds is
 * exactly the pair that drifts.
 *
 * `self` decides "ours" for the events that name a player. The ones that only
 * name a team — a round ending, the bomb going off — cannot say which side we
 * are on from an fx alone, so they are phrased neutrally rather than guessed at.
 */
export function objectiveNote(fx: Fx, self: string): { text: string; mine: boolean } | null {
  const by = 'by' in fx ? fx.by : undefined;
  const mine = by !== undefined && by === self;
  switch (fx.kind) {
    case 'flag_take':
      return { text: mine ? 'FLAG TAKEN' : 'OUR FLAG IS OUT', mine };
    case 'flag_drop':
      return { text: 'FLAG DROPPED', mine: false };
    case 'flag_return':
      return { text: 'FLAG RETURNED', mine };
    case 'capture':
      return { text: mine ? 'YOU CAPTURED' : 'FLAG CAPTURED', mine };
    case 'bomb_planted':
      return {
        text: fx.detail ? `BOMB PLANTED AT ${fx.detail.toUpperCase()}` : 'BOMB PLANTED',
        mine: false,
      };
    case 'bomb_defused':
      if (fx.ninja) {
        return { text: 'NINJA DEFUSE!', mine: true };
      }
      if (fx.clutch && typeof fx.clutchTime === 'number') {
        return { text: `${fx.clutchTime.toFixed(2)}s CLUTCH DEFUSE!`, mine: true };
      }
      return { text: 'BOMB DEFUSED', mine: false };
    case 'kit_pickup':
      return { text: mine ? 'DEFUSAL KIT EQUIPPED' : 'DEFUSAL KIT RETRIEVED', mine };
    case 'kit_drop':
      return null;
    case 'bomb_drop':
      return { text: mine ? 'YOU DROPPED THE BOMB' : 'BOMB DROPPED', mine };
    case 'bomb_pickup':
      return { text: mine ? 'YOU HAVE THE BOMB' : 'BOMB PICKED UP', mine };
    case 'bomb_exploded':
      return { text: 'BOMB DETONATED', mine: false };
    case 'round_start':
      return { text: fx.detail ? `ROUND ${fx.detail}` : 'ROUND START', mine: false };
    // Deliberately silent: the phase clock already says LIVE, and a banner that
    // only repeats a readout is one people learn to ignore — including on the
    // events that matter.
    case 'round_live':
      return null;
    case 'round_end':
      return { text: 'ROUND OVER', mine: false };
    case 'eliminated':
      return { text: 'TEAM ELIMINATED', mine: false };
    case 'time_out':
      return { text: 'TIME', mine: false };
    case 'half':
      return { text: 'SWITCHING SIDES', mine: false };
    case 'match_over':
      return { text: 'MATCH OVER', mine: false };
    default:
      return null;
  }
}

const PING_INTERVAL_MS = 1000;
/**
 * Input send rate. Half the frame rate at 60 fps, which halves the message count
 * for identical information — every command still reaches the server, batched.
 */
const SEND_INTERVAL_MS = 16;

export class MatchSession {
  readonly predictor = new Predictor();
  readonly snapshots = new SnapshotBuffer();
  /** Fills the slim rows' roster fields (`RosterCache`). */
  private readonly roster = new RosterCache();
  /** What the NetGraph shows: snapshot and tick rate, jitter, loss, KB/s. */
  readonly netStats = new NetStats();
  readonly ping = new PingTracker();

  state: SessionState = {
    status: 'idle',
    room: '',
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
    ranked: false,
    roomSettings: null,
    hostId: '',
    roomNotice: '',
    invites: [],
    items: [],
    itemsOut: [],
    mode: null,
    modeState: null,
    objective: null,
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

  /** Fires on any change worth re-rendering the surrounding UI for. */
  onChange: (state: SessionState) => void = () => {};
  /**
   * The lobby host pressed Start. A callback rather than state because it is an
   * instruction to act once — joining the match — not something to render.
   */
  onLobbyStart: (start: LobbyStart) => void = () => {};
  /**
   * A WebRTC handshake frame from another lobby member, for `LobbyVoice`. `from`
   * is stamped by the lobby host from the socket it arrived on, so it is the
   * member it says it is.
   */
  onLobbySignal: (from: string, signal: Record<string, unknown>) => void = () => {};
  /**
   * The most recent authoritative word on us, consumed by the render loop.
   *
   * Carries the private movement block alongside the public row: position comes
   * from the row, momentum from `you.move`, and reconciliation needs both.
   */
  pendingCorrection: {
    row: Snapshot['players'][number];
    move: MoveState | null;
    ack: number;
  } | null = null;
  /**
   * Shots to draw, drained by the render loop.
   *
   * Kept here rather than emitted through `onChange` because tracers are a
   * render-loop concern at 60 fps and React has no business in that path.
   */
  pendingShots: ShotFx[] = [];
  /**
   * Detonations since the last frame read them.
   *
   * Batched like the tracers rather than acted on as they arrive, and for the
   * same reason: they are consumed by the render loop, which is the only thing
   * holding a scene to put a light in.
   */
  pendingBlasts: DetonateFx[] = [];
  /**
   * Noises this player can hear, drained by the render loop.
   *
   * Server-filtered to what is actually audible from where we are — see
   * `backend/modules/hassault/noise.py`. Our *own* noises are deliberately absent
   * and synthesized locally instead: they need no round trip, and a footstep that
   * arrives 50 ms after the step does not sound like a footstep.
   */
  pendingNoise: NoiseEvent[] = [];

  private unsubscribe: (() => void) | null = null;
  private outbox: Command[] = [];
  private lastSend = 0;
  private lastPing = 0;
  private killSeq = 0;

  connect(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = subscribeChannel('hassault', (msg) => this.receive(msg));
  }

  disconnect(): void {
    if (this.state.status === 'joined') sendChannel('hassault', 'leave');
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.reset('idle');
  }

  /**
   * Join a match.
   *
   * Three destinations, one call. With `host` set it is a friend's match on
   * their node; with `ranked` it is a **rated** match simulated by the game
   * server. Both are proxied by our backend, and everything after this point is
   * identical either way — which is the point: the client speaks one protocol
   * and the node decides where the room is.
   */
  join(
    map: string,
    name: string,
    room?: string,
    host?: string,
    ranked?: boolean,
    mode?: string,
  ): void {
    this.connect();
    const invites = this.state.invites;
    this.reset('joining');
    // Invitations outlive a join: the one being accepted may fail, and the
    // others are still valid offers.
    this.state.invites = invites;
    this.state.map = map;
    this.state.host = host ?? '';
    this.state.ranked = ranked ?? false;
    this.emit();
    // `mode` is **ignored by the server when `room` is set**, and that is the
    // right way round: a room id names a match already in progress, and what
    // mode it is running is the room's answer rather than the joiner's. An
    // invite is an invite to a game, not a request to change it. Undefined asks
    // for the server's default, so a caller that knows nothing about modes keeps
    // working unchanged.
    // The loadout rides along so the first spawn carries it; it is also re-sent
    // after the welcome, for a server that reads it only there.
    const loadout = this.loadoutChoice ?? undefined;
    this.roster.reset();
    sendChannel('hassault', 'join', {
      map,
      name,
      room,
      host,
      ranked,
      mode,
      loadout,
      caps: WIRE_CAPS,
    });
  }

  /** Invite a friend to the match we are hosting. */
  invite(who: string): void {
    if (this.state.status !== 'joined' || this.state.host) return;
    sendChannel('hassault', 'invite', { who, room: this.state.room });
  }

  /** Ask the backend for invitations that arrived before this pane was open. */
  refreshInvites(): void {
    this.connect();
    sendChannel('hassault', 'invites');
  }

  dismissInvite(room: string): void {
    const invite = this.state.invites.find((i) => i.room === room);
    this.state.invites = this.state.invites.filter((i) => i.room !== room);
    if (invite) clearInviteNotification(invite.host, invite.room);
    this.emit();
  }

  // ---- chat ------------------------------------------------------------------

  /**
   * Send a chat line to everyone, or to our team. Nothing is added locally: the
   * server echoes it back to us too, cleaned and ordered, and that echo is the
   * line we show — so what we see is what everyone else saw.
   */
  sendChat(text: string, team: boolean): void {
    if (this.state.status !== 'joined' || !text.trim()) return;
    sendChannel('hassault', 'chat', { text, team });
  }

  /** Ask the server to run a console command in the active match room. */
  sendConsole(command: string): void {
    if (this.state.status !== 'joined') return;
    sendChannel('hassault', 'console_exec', { command });
  }

  /** Ask the server to re-throw our last recorded nade in Practice mode. */
  rethrowNade(): void {
    if (this.state.status !== 'joined') return;
    sendChannel('hassault', 'rethrow_nade', {});
  }

  /** Ask the server to clear active smokes/molotovs/grenades in Practice mode. */
  clearNades(): void {
    if (this.state.status !== 'joined') return;
    sendChannel('hassault', 'clear_nades', {});
  }

  /** Ask the server to change a room setting. Only the host's request is
   * honoured; the answer arrives as `room_settings` or `room_settings_refused`. */
  setRoomSetting(key: string, value: boolean): void {
    if (this.state.status !== 'joined') return;
    sendChannel('hassault', 'room_set', { key, value });
  }

  private absorbRoomSettings(raw: unknown): void {
    const payload = (raw ?? null) as { settings?: unknown; hostId?: unknown } | null;
    const settings = payload?.settings;
    if (!settings || typeof settings !== 'object') {
      this.state.roomSettings = null;
      this.state.hostId = '';
      return;
    }
    this.state.roomSettings = Object.fromEntries(
      Object.entries(settings as Record<string, unknown>).map(([k, v]) => [k, v === true]),
    );
    this.state.hostId = String(payload?.hostId ?? '');
  }

  /** Tell teammates we are on the radio (the indicator, not the audio). */
  sendVoice(transmitting: boolean): void {
    if (this.state.status === 'joined') sendChannel('hassault', 'voice', { transmitting });
  }

  // ---- lobby -----------------------------------------------------------------

  /** Open a lobby on this node, hosted by us. */
  createLobby(map: string): void {
    this.connect();
    sendChannel('hassault', 'lobby_create', { map });
  }

  /** Take a seat in a lobby — ours when `host` is empty, else on that node. */
  joinLobby(lobby: string, host: string): void {
    this.connect();
    const invite = this.state.invites.find((i) => i.room === lobby);
    if (invite) {
      this.state.invites = this.state.invites.filter((i) => i.room !== lobby);
      clearInviteNotification(invite.host, invite.room);
    }
    this.state.lobbyError = '';
    this.emit();
    sendChannel('hassault', 'lobby_join', { lobby, host });
  }

  leaveLobby(): void {
    sendChannel('hassault', 'lobby_leave');
    this.state.lobby = null;
    this.emit();
  }

  /** Ask for the lobby we are in — the pane may have mounted after it formed. */
  refreshLobby(): void {
    this.connect();
    sendChannel('hassault', 'lobby_state');
  }

  lobbyChat(text: string): void {
    if (text.trim()) sendChannel('hassault', 'lobby_chat', { text });
  }

  lobbyReady(ready: boolean): void {
    sendChannel('hassault', 'lobby_ready', { ready });
  }

  /** Tell the lobby we joined or left voice, and whether our mic is muted. */
  lobbyVoice(on: boolean, muted: boolean): void {
    sendChannel('hassault', 'lobby_voice', { on, muted });
  }

  /** Send one WebRTC handshake frame to another lobby member. */
  lobbySignal(to: string, signal: Record<string, unknown>): void {
    sendChannel('hassault', 'lobby_signal', { to, signal });
  }

  lobbyMap(map: string): void {
    sendChannel('hassault', 'lobby_config', { map });
  }

  lobbyStart(): void {
    sendChannel('hassault', 'lobby_start');
  }

  /**
   * Invite a friend to our lobby, opening one on `map` if we are in none. One
   * message on purpose — see `lobby_invite` in `channel.py`.
   */
  lobbyInvite(who: string, map: string): void {
    this.connect();
    this.state.lobbyError = '';
    sendChannel('hassault', 'lobby_invite', { who, map });
  }

  leave(): void {
    if (this.state.status !== 'joined') return;
    sendChannel('hassault', 'leave');
    this.reset('idle');
    this.emit();
  }

  /**
   * Queue for a rated duel on the game server, on `map` (the served duel map,
   * which the pane loads first). The server answers `duel_queue` while we wait
   * and sends a `welcome` when it pairs us; guests are refused there.
   */
  queueDuel(map: string): void {
    this.connect();
    const invites = this.state.invites;
    this.reset('joining');
    this.state.invites = invites;
    this.state.map = map;
    this.state.ranked = true;
    this.state.duelQueue = { queued: true, waited: 0 };
    this.emit();
    sendChannel('hassault', 'duel_queue', {});
  }

  /** Close the last duel's result card. */
  dismissRating(): void {
    this.state.ratingUpdate = null;
    this.emit();
  }

  cancelDuel(): void {
    sendChannel('hassault', 'duel_cancel', {});
    this.reset('idle');
    this.emit();
  }

  respawn(): void {
    if (this.state.status === 'joined') sendChannel('hassault', 'respawn');
  }

  /** The loadout to carry, per side (`loadout.ts`), applied at the next spawn.
   * Kept and re-sent on every welcome, so it survives a rejoin. */
  private loadoutChoice: Record<string, unknown> | null = null;

  setLoadout(choice: Record<string, unknown> | null): void {
    this.loadoutChoice = choice;
    if (choice && this.state.status === 'joined') sendChannel('hassault', 'loadout', choice);
  }

  /**
   * Add bots to the match we are hosting.
   *
   * Host-only, and the backend enforces it: a guest's socket is bound to a
   * remote match, and there is no fabric message for reshaping someone else's
   * roster from a pane they cannot see.
   */
  addBots(count = 1, skill = 'normal'): void {
    if (this.state.status !== 'joined' || this.state.host) return;
    sendChannel('hassault', 'add_bot', { count, skill });
  }

  /** Remove bots, newest first. Defaults to one — this is a button, not the
   * agent tool, where omitting the count means "all of them". */
  removeBots(count = 1): void {
    if (this.state.status !== 'joined' || this.state.host) return;
    sendChannel('hassault', 'remove_bot', { count });
  }

  /** Queue a locally-predicted command for the next send. */
  queue(command: Command): void {
    if (this.state.status === 'joined') this.outbox.push(command);
  }

  /**
   * Flush queued input and keep the ping going. Called once per rendered frame;
   * the rate limiting lives here rather than at the call site.
   */
  pump(now: number): void {
    if (this.state.status !== 'joined') return;
    if (this.outbox.length > 0) {
      const urgent = this.outbox.some(
        (c) =>
          c.fire ||
          c.altFire ||
          c.throw ||
          c.reload ||
          c.drop ||
          (c.buy !== undefined && c.buy >= 0) ||
          (c.sell !== undefined && c.sell >= 0) ||
          c.ping !== undefined,
      );
      if (urgent || now - this.lastSend >= SEND_INTERVAL_MS) {
        sendChannel('hassault', 'input', { commands: this.outbox, rtt: this.ping.rtt });
        this.outbox = [];
        this.lastSend = now;
      }
    }
    if (now - this.lastPing >= PING_INTERVAL_MS) {
      sendChannel('hassault', 'ping', { t: Math.round(now) });
      this.lastPing = now;
    }
  }

  private receive(msg: { event?: string; data?: unknown }): void {
    const data = (msg.data ?? {}) as Record<string, unknown>;
    switch (msg.event) {
      case 'welcome': {
        this.state.status = 'joined';
        this.state.room = String(data.room ?? '');
        this.state.map = String(data.map ?? '');
        this.state.playerId = String(data.playerId ?? '');
        this.state.host = String(data.host ?? this.state.host ?? '');
        this.state.peers = this.peersFrom(data.players);
        this.state.scores = Array.isArray(data.scores) ? (data.scores as number[]) : [0, 0];
        // Items arrive with the map and stay for the life of the room. A server
        // that sends none simply has none — an empty list is the honest reading,
        // unlike `itemsOut`, where absent and empty mean different things.
        this.state.items = Array.isArray(data.items) ? (data.items as ItemRow[]) : [];
        this.state.itemsOut = Array.isArray(data.itemsOut) ? (data.itemsOut as number[]) : [];
        // Assigned unconditionally, `null` included: joining a deathmatch room
        // after a capture-the-flag one has to *clear* the flags, or the pane
        // keeps drawing the last match's objectives over this one.
        this.state.mode = (data.mode as ModeInfo | undefined) ?? null;
        // The server spreads the mode's current public state into the welcome
        // beside its static half, so the pane has a real phase on the first
        // frame instead of a blank one until the next snapshot. Joining
        // mid-round otherwise shows a round clock reading zero, which looks
        // exactly like the round having just ended.
        this.state.modeState = (data.mode as ModeShared | undefined) ?? null;
        this.state.cosmetics = parseCosmeticsMap(data.cosmetics);
        this.state.duelQueue = null;
        this.absorbRoomSettings(data.roomSettings);
        if (this.loadoutChoice) sendChannel('hassault', 'loadout', this.loadoutChoice);
        if (this.state.mode && (this.state.mode.v ?? 0) > SUPPORTED_MODE_V) {
          // The one thing that would otherwise fail in silence. An unknown key
          // inside this blob is simply absent to an older build — no error, no
          // warning — so a pane too old for the mode renders none of it and says
          // nothing at all. The version stamp is the only thing to compare.
          console.warn(
            `hassault: this server runs '${this.state.mode.id}' at mode wire ` +
              `version ${this.state.mode.v}, and this build understands ` +
              `${SUPPORTED_MODE_V} — parts of the mode will not be drawn`,
          );
        }
        // The invitation has been taken up; leaving it on screen would invite
        // the same room twice. It is cleared from the notification surfaces too —
        // the toast, the bell and any OS notification are showing the same
        // invite, and joining is an answer to all of them.
        for (const taken of this.state.invites.filter((i) => i.room === this.state.room)) {
          clearInviteNotification(taken.host, taken.room);
        }
        this.state.invites = this.state.invites.filter((i) => i.room !== this.state.room);
        this.emit();
        break;
      }
      case 'invite': {
        const invite = data as unknown as MatchInvite;
        if (!invite.room) return;
        this.state.invites = [
          invite,
          ...this.state.invites.filter((i) => i.room !== invite.room),
        ].slice(0, 5);
        this.emit();
        break;
      }
      case 'invites': {
        const list = Array.isArray(data.invites) ? (data.invites as MatchInvite[]) : [];
        this.state.invites = list.slice(0, 5);
        this.emit();
        break;
      }
      case 'invite_sent': {
        this.state.error = '';
        this.state.lobbyError = '';
        this.emit();
        break;
      }
      case 'lobby': {
        const next = data as unknown as LobbyState;
        if (!next.id || !Array.isArray(next.members)) return;
        const prev = this.state.lobby;
        // Out-of-order pushes are dropped, not shown: a member list that jumps
        // backwards is worse than one that is a moment late.
        if (prev && prev.id === next.id && next.revision < prev.revision) return;
        this.state.lobby = { ...next, host: String(next.host ?? '') };
        this.state.lobbyError = '';
        this.emit();
        break;
      }
      case 'lobby_none':
      case 'lobby_closed': {
        const closing = String(data.id ?? '');
        if (msg.event === 'lobby_closed' && closing && this.state.lobby?.id !== closing) return;
        this.state.lobby = null;
        if (msg.event === 'lobby_closed') this.state.lobbyError = String(data.reason ?? '');
        this.emit();
        break;
      }
      case 'lobby_error': {
        this.state.lobbyError = String(data.message ?? data.error ?? 'the lobby refused that');
        this.emit();
        break;
      }
      case 'chat': {
        const line = parseChatLine(data);
        if (!line) return;
        // Dropped by id, so a frame delivered twice (a reconnect, a relay retry)
        // is one line rather than two.
        if (this.state.chat.some((l) => l.id === line.id)) return;
        this.state.chat = [...this.state.chat, line].slice(-CHAT_KEEP);
        this.state.chatNotice = '';
        this.emit();
        break;
      }
      case 'chat_refused': {
        this.state.chatNotice = String(data.reason ?? 'not sent');
        this.emit();
        break;
      }
      case 'voice': {
        const id = String(data.playerId ?? '');
        if (!id || id === this.state.playerId) return;
        const on = data.transmitting === true;
        if (on === id in this.state.radio) return;
        const radio = { ...this.state.radio };
        if (on) radio[id] = String(data.playerName ?? '') || 'teammate';
        else delete radio[id];
        this.state.radio = radio;
        this.emit();
        break;
      }
      case 'lobby_signal': {
        const from = String(data.from ?? '');
        const signal = data.signal;
        if (from && signal && typeof signal === 'object') {
          this.onLobbySignal(from, signal as Record<string, unknown>);
        }
        break;
      }
      case 'lobby_voice': {
        const from = String(data.from ?? '');
        if (!from || from === this.state.playerId) return;
        const on = data.on === true;
        const muted = data.muted === true;
        const prev = this.state.matchVoice[from];
        if (!on && !prev) return;
        if (on && prev && prev.on === on && prev.muted === muted) return;
        const matchVoice = { ...this.state.matchVoice };
        if (on) matchVoice[from] = { on, muted };
        else delete matchVoice[from];
        this.state.matchVoice = matchVoice;
        this.emit();
        break;
      }
      case 'dj_track': {
        const id = String(data.id ?? '');
        const title = String(data.title ?? '');
        const url = String(data.url ?? '');
        if (!url) return;
        this.state.djTrack = {
          id,
          title: title || 'Clubhouse DJ',
          url,
          requester: String(data.requester ?? ''),
          startedAt: typeof data.startedAt === 'number' ? data.startedAt : Date.now(),
        };
        this.emit();
        break;
      }
      case 'dj_stop': {
        if (!this.state.djTrack) return;
        this.state.djTrack = null;
        this.emit();
        break;
      }
      case 'lobby_start': {
        const room = String(data.room ?? '');
        if (!room) return;
        this.onLobbyStart({
          room,
          map: String(data.map ?? ''),
          mode: String(data.mode ?? ''),
          host: String(data.host ?? ''),
        });
        break;
      }
      case 'snapshot': {
        const snapshot = data as unknown as Snapshot;
        if (!Array.isArray(snapshot.players)) return;
        this.roster.merge(snapshot);
        const arrived = performance.now();
        this.snapshots.push(snapshot, arrived);
        this.netStats.onSnapshot(snapshot.tick, snapshot.t, arrived);
        const mine = snapshot.players.find((p) => p.id === this.state.playerId);
        // Handed to the render loop rather than applied here: reconciliation
        // needs the World, which lives with the renderer, and a socket callback
        // is the wrong place to be stepping physics.
        if (mine) {
          this.pendingCorrection = {
            row: mine,
            move: snapshot.you?.move ?? null,
            ack: snapshot.ack,
          };
        }

        // Drained here rather than through `onChange`: the audio synth and the
        // direction ring are render-loop concerns at 60 fps, exactly like tracers.
        for (const heard of snapshot.you?.noise ?? []) {
          if (this.pendingNoise.length < 32) this.pendingNoise.push(heard);
        }

        for (const fx of snapshot.fx ?? []) this.absorb(fx);
        const peers = this.peersFrom(snapshot.players);
        const you = snapshot.you ?? null;
        let roundKillsDied = false;
        if (you && !you.alive && this.state.roundKills.length > 0) {
          this.state.roundKills = [];
          roundKillsDied = true;
        }
        const feedChanged = this.pruneKillfeed();
        const modeChanged = this.modeChanged(snapshot.mode);
        if (
          feedChanged ||
          roundKillsDied ||
          modeChanged ||
          this.peersChanged(peers) ||
          this.youChanged(you)
        ) {
          this.state.peers = peers;
          const activeIds = new Set(peers.map((p) => p.id));
          if (Object.keys(this.state.matchVoice).some((id) => !activeIds.has(id))) {
            const cleaned: Record<string, { on: boolean; muted: boolean }> = {};
            for (const [id, st] of Object.entries(this.state.matchVoice)) {
              if (activeIds.has(id)) cleaned[id] = st;
            }
            this.state.matchVoice = cleaned;
          }
          this.state.you = you;
          if (Array.isArray(snapshot.scores)) this.state.scores = snapshot.scores;
          // Guarded rather than defaulted: a server that never sends this does
          // not do items, and reading its silence as "every item is back" would
          // pop every taken item into existence once a tick.
          if (Array.isArray(snapshot.itemsOut)) this.state.itemsOut = snapshot.itemsOut;
          // Guarded, not defaulted, exactly like `itemsOut` above: an absent
          // blob means this server has no mode, not that it has an empty one.
          if (snapshot.mode) this.state.modeState = snapshot.mode;
          this.emit();
        } else {
          // Still adopt it — the render loop reads `you.alive` and `modeState` every frame even
          // when nothing in it is worth re-rendering the HUD for.
          this.state.you = you;
          if (snapshot.mode) this.state.modeState = snapshot.mode;
        }
        break;
      }
      case 'roster': {
        // Bots joined or left. Membership itself arrives with the next snapshot;
        // this only exists so the pane reacts within a frame rather than 50 ms.
        break;
      }
      case 'joined':
      case 'left': {
        // Membership is re-derived from the next snapshot; these events only
        // matter for reacting immediately rather than up to 50 ms later — and
        // for the newcomer's look, which no snapshot carries.
        if (msg.event === 'left') {
          const gone = String(data.playerId ?? '');
          this.state.peers = this.state.peers.filter((p) => p.id !== gone);
          // A teammate who drops mid-sentence never sends the key-up.
          if (gone in this.state.radio) {
            const radio = { ...this.state.radio };
            delete radio[gone];
            this.state.radio = radio;
          }
          if (this.state.cosmetics[gone]) {
            const rest = { ...this.state.cosmetics };
            delete rest[gone];
            this.state.cosmetics = rest;
          }
          this.emit();
        } else {
          const id = String((data.player as { id?: unknown } | undefined)?.id ?? '');
          const look = parseCosmetics(data.cosmetics);
          if (id && look) {
            this.state.cosmetics = { ...this.state.cosmetics, [id]: look };
            this.emit();
          }
        }
        break;
      }
      case 'duel_queue': {
        this.state.duelQueue = data.queued ? (data as unknown as DuelQueueStatus) : null;
        this.emit();
        break;
      }
      case 'rating_update': {
        this.state.ratingUpdate = data as unknown as RatingUpdate;
        this.emit();
        break;
      }
      case 'cosmetics': {
        const id = String(data.playerId ?? '');
        const look = parseCosmetics(data.cosmetics);
        if (id && look) {
          this.state.cosmetics = { ...this.state.cosmetics, [id]: look };
          this.emit();
        }
        break;
      }
      case 'pong': {
        const sent = Number(data.t);
        if (Number.isFinite(sent)) {
          this.ping.record(performance.now() - sent);
          this.state.rtt = this.ping.rtt;
          this.emit();
        }
        break;
      }
      case 'room_settings': {
        this.absorbRoomSettings(data);
        this.state.roomNotice = '';
        this.emit();
        break;
      }
      case 'room_settings_refused': {
        this.state.roomNotice = String(data.message ?? 'refused');
        this.emit();
        break;
      }
      case 'error': {
        this.state.status = 'error';
        this.state.error = String(data.message ?? 'match error');
        this.emit();
        break;
      }
      case 'afk_kicked': {
        // The server's AFK timer took us out of the room. The countdown came in
        // `you.afk` and the reason in chat; this is the end of the match for us,
        // shown where any other refusal is.
        this.state.status = 'error';
        this.state.error = 'Removed from the match for being AFK';
        this.state.you = null;
        this.emit();
        break;
      }
      default:
        break;
    }
  }

  /** Fold one batched effect into the state the UI reads. */
  /** Most recent authoritative practice trajectory landed/bounced from `nade_throw` fx. */
  lastNadeThrow: {
    owner: string;
    nadeKind: string;
    origin: [number, number, number];
    land: [number, number, number];
    bounces: Array<{ x: number; y: number; z: number; kind?: string }>;
    ts: number;
  } | null = null;

  private absorb(fx: Fx): void {
    if (fx.kind === 'shot') {
      if (this.pendingShots.length < 64) this.pendingShots.push(fx);
      return;
    }
    if (fx.kind === 'detonate') {
      if (this.pendingBlasts.length < 16) this.pendingBlasts.push(fx);
      return;
    }
    if (fx.kind === 'nade_throw') {
      this.lastNadeThrow = {
        owner: fx.owner,
        nadeKind: fx.nadeKind,
        origin: fx.origin,
        land: fx.land,
        bounces: fx.bounces,
        ts: Date.now(),
      };
      return;
    }
    const note = objectiveNote(fx, this.state.playerId);
    if (note) {
      this.killSeq += 1;
      this.state.objective = { id: this.killSeq, ...note, ts: Date.now() };
      if (
        fx.kind === 'round_start' ||
        fx.kind === 'round_end' ||
        fx.kind === 'half' ||
        fx.kind === 'match_over' ||
        fx.kind === 'eliminated'
      ) {
        this.state.roundKills = [];
      }
      // **The kill feed is cleared on a swap.** Its entries are coloured by
      // whether they were ours, and after the sides change every one from
      // before is coloured for a side that player is no longer on — which reads
      // as the feed having got the kills wrong rather than as the colours
      // meaning something else now.
      if (fx.kind === 'half') this.state.killfeed = [];
      return;
    }
    if (fx.kind !== 'kill') return;
    const me = this.state.playerId;
    const isLocalPlayerInvolved =
      fx.killer === me || fx.victim === me || (Boolean(fx.assister) && fx.assister === me);
    const killerTeam: KillFeedTeam = fx.killerTeam === 1 ? 'CT' : fx.killerTeam === 0 ? 'T' : 'FFA';
    const victimTeam: KillFeedTeam = fx.victimTeam === 1 ? 'CT' : fx.victimTeam === 0 ? 'T' : 'FFA';
    const assisterTeam: KillFeedTeam | undefined = fx.assisterName
      ? fx.assisterTeam === 1
        ? 'CT'
        : fx.assisterTeam === 0
          ? 'T'
          : 'FFA'
      : undefined;

    this.killSeq += 1;
    const killCard: KillNote = {
      id: this.killSeq,
      text: `${fx.killerName || 'World'}${fx.assisterName ? ` + ${fx.assisterName}` : ''} ${fx.head ? '⌖' : '·'} ${fx.victimName}`,
      mine: isLocalPlayerInvolved,
      ts: Date.now(),
      killerName: fx.killerName || (fx.killer ? fx.killer : 'World'),
      killerTeam,
      assisterName: fx.assisterName,
      assisterTeam,
      victimName: fx.victimName || fx.victim,
      victimTeam,
      weaponId: fx.weapon || 'unknown',
      isHeadshot: Boolean(fx.head),
      isWallbang: Boolean(fx.wallbang),
      isThroughSmoke: Boolean(fx.smoke),
      isNoScope: Boolean(fx.noscope),
      isAirborne: Boolean(fx.airborne),
      isBlind: Boolean(fx.blind),
      isNutshot: Boolean(fx.nutshot),
      isBackstab: Boolean(fx.backstab),
      isLocalPlayerInvolved,
    };
    this.state.killfeed = [killCard, ...this.state.killfeed].slice(0, 5);
    if (fx.killer === me) {
      this.state.roundKills = [...this.state.roundKills, killCard];
    }
  }

  /** Drop expired kill notes. Returns whether anything went. */
  private pruneKillfeed(): boolean {
    let changed = false;
    // The objective banner ages on the same tick as the feed, for the same
    // reason: nothing else in this class runs on a clock, and a banner that only
    // cleared when the *next* snapshot happened to change something else would
    // sit on screen through a lull.
    if (this.state.objective && this.state.objective.ts < Date.now() - OBJECTIVE_TTL_MS) {
      this.state.objective = null;
      changed = true;
    }
    const lastRoundKill = this.state.roundKills[this.state.roundKills.length - 1];
    if (lastRoundKill && lastRoundKill.ts <= Date.now() - ROUND_KILL_TTL_MS) {
      this.state.roundKills = [];
      changed = true;
    }
    if (this.state.killfeed.length === 0) return changed;
    const cutoff = Date.now() - KILL_TTL_MS;
    const kept = this.state.killfeed.filter((k) => k.ts > cutoff);
    if (kept.length === this.state.killfeed.length) return changed;
    this.state.killfeed = kept;
    return true;
  }

  private peersFrom(rows: unknown): MatchPeer[] {
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      team: Number(r.team) || 0,
      rtt: Number(r.rtt) || 0,
      stale: Boolean(r.stale),
      hp: Number(r.hp ?? 0),
      alive: r.alive !== false,
      kills: Number(r.kills) || 0,
      deaths: Number(r.deaths) || 0,
      bot: Boolean(r.bot),
      crouch: Number(r.crouch) || 0,
    }));
  }

  /** Whether the roster changed in a way the UI would show. Positions change
   * every snapshot; names and membership almost never do. */
  private peersChanged(next: MatchPeer[]): boolean {
    const prev = this.state.peers;
    if (prev.length !== next.length) return true;
    return next.some((p, i) => {
      const q = prev[i];
      return (
        !q ||
        q.id !== p.id ||
        q.stale !== p.stale ||
        q.alive !== p.alive ||
        q.kills !== p.kills ||
        q.deaths !== p.deaths ||
        Math.abs(q.hp - p.hp) > 0 ||
        Math.abs(q.rtt - p.rtt) > 5
      );
    });
  }

  /**
   * Whether our own state changed enough to redraw the HUD.
   *
   * Deliberately not a deep equality: `reloadIn` and `respawnIn` tick every
   * snapshot, and comparing them would re-render React twenty times a second
   * forever. The countdown is compared at whole seconds, which is the only
   * resolution anything shows it at.
   */
  private modeChanged(next: ModeShared | undefined): boolean {
    if (!next) return false;
    const prev = this.state.modeState;
    if (!prev) return true;
    return (
      prev.phase !== next.phase ||
      prev.round !== next.round ||
      prev.over !== next.over ||
      prev.swapped !== next.swapped ||
      Math.ceil(prev.phaseIn ?? -1) !== Math.ceil(next.phaseIn ?? -1) ||
      Math.ceil(prev.remain ?? -1) !== Math.ceil(next.remain ?? -1) ||
      prev.bomb?.state !== next.bomb?.state ||
      prev.bomb?.site !== next.bomb?.site ||
      Math.ceil(prev.bomb?.fuseIn ?? -1) !== Math.ceil(next.bomb?.fuseIn ?? -1)
    );
  }

  private youChanged(next: SelfState | null): boolean {
    const prev = this.state.you;
    if (!prev || !next) return prev !== next;
    if (next.hits.length > 0) return true;
    return (
      prev.hp !== next.hp ||
      prev.alive !== next.alive ||
      prev.weapon !== next.weapon ||
      prev.ammo !== next.ammo ||
      prev.reserve !== next.reserve ||
      prev.reloading !== next.reloading ||
      prev.protected !== next.protected ||
      prev.kills !== next.kills ||
      prev.deaths !== next.deaths ||
      Math.ceil(prev.respawnIn) !== Math.ceil(next.respawnIn) ||
      Math.ceil(prev.afk?.kickIn ?? -1) !== Math.ceil(next.afk?.kickIn ?? -1)
    );
  }

  private reset(status: SessionState['status']): void {
    this.state = {
      status,
      room: '',
      map: this.state.map,
      playerId: '',
      peers: [],
      error: '',
      rtt: 0,
      you: null,
      scores: [0, 0],
      killfeed: [],
      roundKills: [],
      host: '',
      ranked: false,
      roomSettings: null,
      hostId: '',
      roomNotice: '',
      invites: this.state.invites,
      // A reset is leaving a room: its items, its mode and anything the mode
      // was saying go with it. Carrying a mode across a reset is how a pane
      // ends up drawing the last match's round clock over the next one.
      items: [],
      itemsOut: [],
      mode: null,
      modeState: null,
      objective: null,
      // A lobby is not a room: leaving the match leaves you in the party.
      lobby: this.state.lobby,
      lobbyError: this.state.lobbyError,
      // A match's chat belongs to that match; the lobby has its own.
      chat: [],
      chatNotice: '',
      radio: {},
      matchVoice: {},
      djTrack: this.state.djTrack,
      cosmetics: {},
      duelQueue: null,
      // The last duel's result outlives the room it was played in.
      ratingUpdate: this.state.ratingUpdate,
    };
    this.predictor.reset();
    this.snapshots.clear();
    this.ping.reset();
    this.outbox = [];
    this.pendingCorrection = null;
    this.pendingShots = [];
    this.pendingNoise = [];
    this.pendingBlasts = [];
    // Not every caller emits after a reset (`disconnect` does not), and a friend
    // seeing "In-Game" for a match you closed is exactly the lie to avoid.
    reportActivity(this.state);
  }

  /**
   * The state as `onChange` would deliver it — fresh arrays, so React sees a new
   * value. For a pane remounting onto a session that kept running while it was
   * unmounted: nothing changed *for* it, so nothing would otherwise tell it where
   * the match is.
   */
  snapshot(): SessionState {
    return {
      ...this.state,
      peers: [...this.state.peers],
      invites: [...this.state.invites],
      killfeed: [...this.state.killfeed],
      roundKills: [...this.state.roundKills],
    };
  }

  private emit(): void {
    reportActivity(this.state);
    this.onChange(this.snapshot());
  }
}
