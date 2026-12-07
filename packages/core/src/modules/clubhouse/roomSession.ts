/**
 * A live Clubhouse room, owned by the **pane** rather than by a mounted component.
 *
 * `useClubhouseVoice` used to hold the connection in `useRef`s and tear it all down
 * in an unmount cleanup. A pane unmounts far more often than it closes — only the
 * active tab of an area renders, a split re-parents the subtree, and a workspace
 * switch replaces the whole frame — so looking at another tab for four seconds ran
 * the destructive path: closed the `AudioContext`, stopped the mic tracks, killed the
 * VAD interval and STT recorder, left Agora, unsubscribed PubNub, and called
 * `leaveClubhouseChannel()`, which hits the real API so **everyone else in the room
 * sees you leave**.
 *
 * That is the same class of bug as `TerminalPane` killing its PTY on a tab switch,
 * and it has the same fix: `layout/pane-lifetime`. The connection lives here, is
 * created once per pane, and is disposed only when the layout says the pane genuinely
 * closed. The hook attaches and detaches.
 *
 * Because the session outlives the component, **room state lives here too**. If it
 * stayed in `useState`, a remount would show an empty room sitting on top of a live
 * connection — the participant list, the chat backlog and the mute state would all
 * reset while the audio kept playing. Subscribers are notified on change and the hook
 * mirrors into React.
 */
import AgoraRTC, { type IAgoraRTCClient, type ILocalAudioTrack } from 'agora-rtc-sdk-ng';
import type PubNub from 'pubnub';

import type { StripHandle } from '../audio/types';
import { leaveClubhouseChannel, sendChannelMessage, type Channel, type ChannelUser } from './api';
import { ChatSender } from './chatSender';
import type { PcmCapture, UtteranceBuffer } from './liveCapture';
import { publishClubhousePresence, setClubhouseLeaver } from './presence';

export interface LiveUserState {
  userId: number;
  handRaised: boolean;
  isSpeaker: boolean;
  isMuted: boolean;
  isModerator?: boolean;
  name?: string | null;
  username?: string | null;
  photoUrl?: string | null;
}

export interface MergedRoomRoster {
  users: ChannelUser[];
  isCurrentUserSpeaker: boolean;
  moderators: ChannelUser[];
  speakers: ChannelUser[];
  audience: ChannelUser[];
}

/**
 * Merge polled channel details (`baseUsers`) with real-time PubNub/action state
 * (`liveUsers`) and the connected operator's profile (`myProfile`).
 *
 * `baseUsers` is refreshed every 10s by `/get_channel` (and initially seeded from
 * the hallway feed preview, which only lists 3–5 speakers and omits audience
 * members). `liveUsers` updates immediately on PubNub `add_speaker`,
 * `remove_speaker`, `accept_speaker_invite`, `make_moderator`, `join_channel`,
 * `leave_channel`, and local stage actions (`acceptSpeakerInvite`).
 */
export function mergeRoomRoster(
  baseUsers: ChannelUser[] | undefined | null,
  liveUsers: LiveUserState[],
  myProfile?: {
    userId: number | null;
    name?: string | null;
    photoUrl?: string | null;
  } | null,
): MergedRoomRoster {
  const base = baseUsers ?? [];
  const liveById = new Map<number, LiveUserState>();
  for (const l of liveUsers) {
    liveById.set(l.userId, l);
  }

  const seenIds = new Set<number>();
  const merged: ChannelUser[] = [];

  for (const u of base) {
    const uid = u.user_id;
    if (uid != null) {
      seenIds.add(uid);
      const live = liveById.get(uid);
      if (live) {
        merged.push({
          ...u,
          name: u.name || live.name || null,
          username: u.username ?? live.username ?? null,
          photo_url: u.photo_url ?? live.photoUrl ?? null,
          is_speaker: live.isSpeaker,
          is_moderator: live.isModerator ?? u.is_moderator ?? false,
        });
        continue;
      }
    }
    merged.push(u);
  }

  const myId = myProfile?.userId ?? null;
  for (const live of liveUsers) {
    if (seenIds.has(live.userId)) continue;
    const isMe = myId != null && live.userId === myId;
    const name = live.name || (isMe ? myProfile?.name || 'Me' : null);
    if (!name && !isMe && !live.isSpeaker) continue;
    seenIds.add(live.userId);
    merged.push({
      user_id: live.userId,
      name: name || 'Speaker',
      username: live.username ?? null,
      photo_url: live.photoUrl ?? (isMe ? (myProfile?.photoUrl ?? null) : null),
      is_speaker: live.isSpeaker,
      is_moderator: live.isModerator ?? false,
    });
  }

  const isCurrentUserSpeaker =
    myId != null
      ? (liveById.get(myId)?.isSpeaker ??
        merged.find((u) => u.user_id === myId)?.is_speaker ??
        false)
      : false;

  const moderators = merged.filter((u) => Boolean(u.is_moderator && u.user_id));
  const speakers = merged.filter((u) => Boolean(u.is_speaker));
  const audience = merged.filter((u) => !u.is_speaker);

  return {
    users: merged,
    isCurrentUserSpeaker,
    moderators,
    speakers,
    audience,
  };
}

export interface ChatComment {
  id: string;
  userName: string;
  /** The sender's user id and `@handle`, when the payload carried them. */
  userId?: number | null;
  username?: string | null;
  userPhoto: string | null;
  text: string;
  timestamp: number;
}

export interface FloatingReaction {
  id: string;
  /** Empty for a GIF, which carries `gifUrl` instead. */
  emoji: string;
  /** An allow-listed https URL (see `reactions.isAllowedGifUrl`). */
  gifUrl?: string;
  x: number;
  y: number;
}

/** The utterance being transcribed while it is still being spoken. */
export interface LiveCaption {
  text: string;
  speakerId: number | null;
}

export interface SpeakerInvite {
  moderatorId: number;
  moderatorName: string;
  moderatorPhoto: string | null;
}

/** Everything a renderer of this room needs. Replaced wholesale on each change. */
export interface RoomState {
  joined: boolean;
  activeChannel: string | null;
  isMuted: boolean;
  handRaised: boolean;
  loading: boolean;
  error: string | null;
  /** Speech pipeline problems (missing `voice` extra, backend down, decode failure). */
  voiceError: string | null;
  comments: ChatComment[];
  activeReactions: FloatingReaction[];
  liveUsers: LiveUserState[];
  speakerInvite: SpeakerInvite | null;
  speakingVolumes: Record<number, number>;
  /**
   * Why chat is unavailable in this room, or `null` when it is available.
   * Clubhouse decides per room; a write it disallows comes back as a bare
   * `cannot send message`, so the composer is disabled up front rather than
   * accepting text it will fail to deliver.
   */
  chatDisabledReason: string | null;
  isClubMember: boolean | null;
  isClubPendingAccept: boolean | null;
  chatPostBlock: unknown | null;
  chatPermission: number | null;
  /** Music or live DJ source playing into the room, or `null`. */
  music: {
    title: string;
    paused: boolean;
    volume?: number;
    mode?: 'file' | 'capture' | 'device';
    monitor?: boolean;
  } | null;
  /** The emoji this room accepts, from the join result; empty until joined. */
  reactionOptions: string[];
  /** Room stage mode (`0` = open stage, `1` = invite only / locked, `2` = everyone, `3` = followed). */
  handraiseQueueSetting: number | null;
  /** Whether traditional `/audience_reply` hand-raises are enabled in this room. */
  isHandraiseEnabled: boolean | null;
  /**
   * The current utterance as transcribed so far, refreshed about once a second
   * while someone is talking and cleared when their finished sentence arrives.
   */
  liveCaption: LiveCaption | null;
}

export const EMPTY_ROOM_STATE: RoomState = {
  joined: false,
  activeChannel: null,
  isMuted: false,
  handRaised: false,
  loading: false,
  error: null,
  voiceError: null,
  comments: [],
  activeReactions: [],
  liveUsers: [],
  speakerInvite: null,
  speakingVolumes: {},
  chatDisabledReason: null,
  isClubMember: null,
  isClubPendingAccept: null,
  chatPostBlock: null,
  chatPermission: null,
  music: null,
  reactionOptions: [],
  handraiseQueueSetting: null,
  isHandraiseEnabled: null,
  liveCaption: null,
};

/**
 * The pane's room. Holds the connection resources and the room state; notifies
 * subscribers so any number of mounts can render it.
 */
export class ClubhouseRoomSession {
  // --- connection resources (previously the hook's refs) ---
  audioCtx: AudioContext | null = null;
  agentAudioDest: MediaStreamAudioDestinationNode | null = null;
  /** Everything the agent hears — remote speakers and the operator's mic — summed. */
  sttBus: GainNode | null = null;
  /** The PCM tap on `sttBus` (see `liveCapture`). `null` until built, or after it died. */
  sttCapture: PcmCapture | null = null;
  /** When the tap last delivered frames; a running context with none is a dead tap. */
  sttLastFrameAt = 0;
  /** The utterance being captured, plus its pre-roll. */
  sttUtterance: UtteranceBuffer | null = null;
  /**
   * Finished utterances, transcribed one after another so they reach the agent in
   * the order they were spoken even when a long one is still at the server.
   */
  sttFinals: Promise<void> = Promise.resolve();
  physicalMicStream: MediaStream | null = null;
  micSource: MediaStreamAudioSourceNode | null = null;
  humanGain: GainNode | null = null;
  rtcClient: IAgoraRTCClient | null = null;
  localAudioTrack: ILocalAudioTrack | null = null;
  pubnub: PubNub | null = null;
  pingInterval: ReturnType<typeof setInterval> | null = null;
  volumeInterval: ReturnType<typeof setInterval> | null = null;
  vadInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * The ears watchdog (see `useClubhouseVoice`). Separate from `vadInterval`
   * deliberately: the VAD loop is what *stops* working, so it cannot be the thing
   * that notices.
   */
  earsInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * Rebuild the PCM tap on the current `sttBus`, closed over by the join that set
   * it up. Held on the session because the watchdog runs outside that
   * closure and a room can outlive any one mount.
   */
  restartEars: (() => void) | null = null;
  /** Restarts the watchdog has performed this room, for the pane's health chip. */
  earsRestarts = 0;
  /** When a transcript chunk was last accepted by the server, for the same chip. */
  lastHeardAt = 0;
  /**
   * The level the VAD is actually deciding on, and how many remote tracks are wired
   * into the agent's ears. Plain fields, written by the 50 Hz VAD loop and *pulled*
   * by the pane — never pushed through `patch`, which would re-render a 5000-line
   * pane twenty times a second.
   *
   * These exist because "Microphone listening for room audio…" is unfalsifiable: it
   * says the same thing when the room is quiet, when nobody's audio ever reached the
   * agent, and when the threshold is simply never crossed. The level and the track
   * count tell those three apart.
   */
  earsLevel = 0;
  earsTracks = 0;
  /**
   * Agora's per-uid levels exactly as reported, every 200 ms. Pulled by the VAD
   * loop to attribute speech to the loudest uid; state carries only the bucketed
   * `speakingVolumes` the stage renders (see `volumes.ts`).
   */
  rawVolumes: Record<number, number> = {};

  /**
   * Every chat post this room makes, from the agent and from the person typing —
   * spaced, retried on a rate limit, and (for the agent) never repeated. On the
   * session so the spacing survives a remount, and so leaving the room can drop
   * whatever is still queued for it.
   */
  // Looked up at send time, not construction: a session is built long before the
  // first message, and tests build one against an `api` mock without this export.
  chatSender = new ChatSender((channel, text) => sendChannelMessage(channel, text));

  // --- agent audio ---
  agentAudioSource: AudioBufferSourceNode | null = null;
  isAgentSpeaking = false;
  agentTtsAbort: AbortController | null = null;

  /**
   * Music the agent is playing into the room (see `useClubhouseVoice.playRoomMusic`).
   * The nodes live here, with the rest of the connection, so a remount does not
   * orphan a song that is still playing to the room.
   */
  music: {
    el: HTMLAudioElement | null;
    stream?: MediaStream | null;
    source: AudioNode;
    gain: GainNode;
    strip: StripHandle | null;
    /** The level to return to after ducking under the agent's voice. */
    volume: number;
    /** Whether the channel was muted before the music opened it. */
    wasMuted: boolean;
    mode?: 'file' | 'capture' | 'device';
    monitor?: boolean;
  } | null = null;
  /** Bridge gain node wiring the Audio Mixer's `CLUBHOUSE_DJ` bus into `agentAudioDest`. */
  djBusGain: GainNode | null = null;
  djBusUnsubscribe: (() => void) | null = null;

  myProfile: { name: string; photoUrl: string | null; userId: number | null } | null = null;
  /** Whether the connected account is currently on stage as a speaker in this room. */
  isSpeaker = false;
  /** Whether `localAudioTrack` has been published on `rtcClient` under a speaker token. */
  isTrackPublished = false;
  /** Timestamp (`Date.now()`) when the account was last promoted to speaker, so an
   *  in-flight `/get_channel` poll started before promotion does not overwrite it. */
  promotedAt = 0;
  /** Coalesces concurrent stage-upgrade calls (PubNub `add_speaker` + `/become_speaker`). */
  speakerUpgradePromise: Promise<void> | null = null;

  /**
   * The room's full details as last polled (`getClubhouseChannelDetails`): every
   * speaker and the whole audience.
   *
   * On the session because a remount otherwise starts from nothing, and the first
   * thing to arrive was the room list's entry for this room — a *preview* of a
   * handful of names with no audience. The stage dropped from eight speakers to
   * five and the audience vanished until the next poll, ten seconds later.
   */
  roomDetails: Channel | null = null;

  /**
   * The current mount's callbacks, reassigned on every render.
   *
   * The connection outlives any one mount, so its PubNub listeners and STT recorder
   * must not close over the handlers from the render that opened the room — after a
   * remount those belong to a dead component and their `setState` calls go nowhere.
   * Reading through the session means the live connection always calls the handlers
   * of whatever is mounted now, and calls nothing when nothing is.
   */
  handlers: {
    onTranscribe?: (
      text: string,
      speakerName?: string,
      speakerId?: number | null,
      partial?: boolean,
    ) => void;
    onBargeIn?: () => void;
    onSpeakerInvite?: (invite: SpeakerInvite) => void;
    onHandRaise?: (userId: number, userName: string) => void;
    onVoiceError?: (message: string) => void;
    onMusicEnded?: () => void;
  } = {};

  /** Distinct speech-pipeline failures already reported, so a per-chunk failure
   *  raises one alarm rather than one every few seconds. */
  reportedVoiceErrors = new Set<string>();

  state: RoomState = EMPTY_ROOM_STATE;
  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState = (): RoomState => this.state;

  /** Replace part of the state and notify. Identity changes so `useSyncExternalStore`
   *  sees it; that is why every field is copied rather than mutated in place. */
  patch(next: Partial<RoomState>): void {
    this.state = { ...this.state, ...next };
    this.notify();
  }

  private notify(): void {
    if (this === appSession) publishPresence(this.state);
    for (const listener of this.listeners) listener();
  }

  /** Set one field. The `useState` setter's plain-value form. */
  set<K extends keyof RoomState>(key: K, value: RoomState[K]): void {
    this.patch({ [key]: value } as Partial<RoomState>);
  }

  /** Update one field from its previous value — the `setX(prev => …)` form. */
  update<K extends keyof RoomState>(key: K, fn: (prev: RoomState[K]) => RoomState[K]): void {
    const prev = this.state[key];
    const next = fn(prev);
    // An updater that hands back what it was given changed nothing; notifying
    // anyway re-renders every mount of the room for no visible difference.
    if (Object.is(next, prev)) return;
    this.patch({ [key]: next } as Partial<RoomState>);
  }

  updateLiveUser(userId: number, patch: Partial<Omit<LiveUserState, 'userId'>>): void {
    const existing = this.state.liveUsers.find((u) => u.userId === userId);
    this.patch({
      liveUsers: existing
        ? this.state.liveUsers.map((u) => (u.userId === userId ? { ...u, ...patch } : u))
        : [
            ...this.state.liveUsers,
            { userId, handRaised: false, isSpeaker: false, isMuted: false, ...patch },
          ],
    });
  }

  removeLiveUser(userId: number): void {
    this.patch({ liveUsers: this.state.liveUsers.filter((u) => u.userId !== userId) });
  }

  reportVoiceError(message: string, notify?: (m: string) => void): void {
    if (this.reportedVoiceErrors.has(message)) return;
    this.reportedVoiceErrors.add(message);
    this.patch({ voiceError: message });
    notify?.(message);
  }

  clearVoiceError(): void {
    if (this.state.voiceError != null || this.reportedVoiceErrors.size > 0) {
      this.reportedVoiceErrors.clear();
      this.patch({ voiceError: null });
    }
  }

  /**
   * Serialize the joins and teardowns so two of them cannot interleave.
   *
   * Switching rooms is teardown-then-build, and both halves await. Clicking a second
   * room before the first switch finished used to run the two builds concurrently,
   * which produces exactly the orphaned-loop damage `joinRoom`'s teardown exists to
   * prevent — the second build's `teardown` runs while the first is still installing
   * its intervals, so it tears down nothing and the first's survive.
   *
   * A rejected task must not wedge the chain, hence the swallowed `catch` on the
   * stored promise; the caller still sees the rejection through the returned one.
   */
  serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.work.then(task, task);
    this.work = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private work: Promise<void> = Promise.resolve();

  /** Stop the room music and drop its nodes. Safe when nothing is playing. */
  stopMusic(): void {
    const music = this.music;
    if (!music) return;
    this.music = null;
    if (music.el) {
      music.el.onended = null;
      music.el.pause();
      music.el.removeAttribute('src');
      music.el.load();
    }
    if (music.stream) {
      for (const track of music.stream.getTracks()) {
        try {
          track.onended = null;
          track.stop();
        } catch {
          /* already stopped */
        }
      }
    }
    for (const node of [music.source, music.gain]) {
      try {
        node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    // Release, never close: the strip's routing is the user's setting.
    music.strip?.release();
    if (this.state.music) this.patch({ music: null });
  }

  /**
   * Tear down every resource and tell Clubhouse we left.
   *
   * Callers: `pane-lifetime`'s dispose (a real pane close), the user's explicit
   * Leave, and `joinRoom` before it builds a new connection. Never an unmount.
   *
   * That last caller is not optional. `joinRoom` used to build straight over a live
   * connection, so switching rooms left the previous room's Agora client, PubNub
   * subscription, ping/volume intervals, MediaRecorder and **VAD loop** all running.
   * The VAD loop is the one that bites: it reads `session.sttRecorder` and
   * `session.sttChunk`, which by then belong to the *new* room, and its idle branch
   * fires on the silence of the room you left — so every ~1.5s it marked the new
   * room's in-flight chunk `discard` and restarted its recorder. Nothing was ever
   * transcribed, and the pane sat on "Microphone listening for room audio…" while
   * people talked. Each switch added another one.
   */
  async teardown(): Promise<void> {
    try {
      await this.#teardown();
    } finally {
      // Unconditionally, and in a `finally`: `leaveRoom` raises `loading` before
      // calling this, and every button in the room -- mute, raise hand, join
      // stage, the chat composer -- is `disabled={voiceLoading}`. A teardown that
      // threw or hung on one of its awaits (an Agora `leave`, the upstream leave
      // call) therefore left the pane showing a room with every control dead and
      // nothing to say why.
      this.state = EMPTY_ROOM_STATE;
      this.roomDetails = null;
      this.rawVolumes = {};
      this.isSpeaker = false;
      this.isTrackPublished = false;
      this.promotedAt = 0;
      this.speakerUpgradePromise = null;
      this.notify();
    }
  }

  async #teardown(): Promise<void> {
    const channel = this.state.activeChannel;

    for (const key of ['pingInterval', 'volumeInterval', 'vadInterval', 'earsInterval'] as const) {
      const handle = this[key];
      if (handle) clearInterval(handle);
      this[key] = null;
    }

    // Before anything awaits: a post still queued for this room must not go out
    // after we have left it (or into the next one).
    this.chatSender.reset();
    this.sttCapture?.stop();
    this.sttCapture = null;
    this.sttUtterance = null;
    this.sttLastFrameAt = 0;
    // Cleared with the tap it rebuilds: left set, the next room's watchdog would
    // call a closure holding the *previous* room's `sttBus` -- the orphaned-loop
    // bug this teardown exists to prevent, wearing a different hat.
    this.restartEars = null;
    this.earsRestarts = 0;
    this.lastHeardAt = 0;
    this.earsLevel = 0;
    this.earsTracks = 0;
    // A song must not keep playing into a room you left, or into the next one.
    this.stopMusic();
    if (this.localAudioTrack) {
      this.localAudioTrack.close();
      this.localAudioTrack = null;
    }
    if (this.physicalMicStream) {
      this.physicalMicStream.getTracks().forEach((t) => t.stop());
      this.physicalMicStream = null;
    }
    // Emphatically **not** `audioCtx.close()`. The context belongs to the audio
    // mixer and is shared by every sound in the app, and `mixer.getContext()`
    // caches it for the life of the page without ever rebuilding a closed one.
    // Closing it here did not tear down a room, it silenced the *whole app*
    // permanently: karaoke, the agent's voice, hassault -- and the next
    // Clubhouse join, whose first `createMediaStreamDestination()` throws
    // `InvalidStateError` on a closed context. Disconnect our own nodes instead;
    // the physical mic stream is stopped above, which drops its source with it.
    if (this.djBusUnsubscribe) {
      this.djBusUnsubscribe();
      this.djBusUnsubscribe = null;
    }
    for (const node of [
      this.micSource,
      this.humanGain,
      this.djBusGain,
      this.agentAudioDest,
      this.sttBus,
    ]) {
      try {
        node?.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    this.audioCtx = null;
    this.agentAudioDest = null;
    this.djBusGain = null;
    this.sttBus = null;
    this.micSource = null;
    this.humanGain = null;
    this.agentAudioSource = null;
    this.isAgentSpeaking = false;

    if (this.rtcClient) {
      // Silence remote speakers explicitly: if `leave()` hangs or throws, their
      // tracks would otherwise keep playing out of the speakers.
      for (const remote of this.rtcClient.remoteUsers ?? []) {
        try {
          remote.audioTrack?.stop();
        } catch {
          /* already stopped */
        }
      }
      try {
        await this.rtcClient.leave();
      } catch (err) {
        console.error('Error leaving Agora:', err);
      }
      this.rtcClient = null;
    }
    if (this.pubnub) {
      try {
        this.pubnub.unsubscribeAll();
      } catch (err) {
        console.error('Error unsubscribing PubNub:', err);
      }
      this.pubnub = null;
    }

    if (channel) {
      try {
        await leaveClubhouseChannel(channel);
      } catch (err) {
        console.warn('Could not notify Clubhouse leave:', err);
      }
    }
  }
}

/** A fresh, unshared session — tests, and nothing else. The app uses `clubhouseSession`. */
export function createRoomSession(): ClubhouseRoomSession {
  return new ClubhouseRoomSession();
}

/**
 * The app's one Clubhouse room.
 *
 * App-wide, not per pane, and the reason is upstream: one account is in at most
 * one room, and joining a second moves it out of the first. The session used to
 * be pane-scoped, and `singleton` only means one per *desktop* — so opening
 * Clubhouse on Desktop 2 built a second, empty session while Desktop 1's call kept
 * playing out of sight. Closing the Desktop 2 window then tore down a session that
 * had never joined anything, and the people kept talking until the app closed.
 *
 * Every Clubhouse pane now renders this one room, and closing any of them leaves
 * it (`useClubhouseVoice`). Unmount still does not: a tab switch or a desktop
 * switch keeps the call, which is the whole point of `pane-lifetime`.
 */
// Held on `globalThis`, not in a module variable: a Vite HMR re-evaluation of this file
// used to reset the variable to null while the old session's Agora client kept
// playing -- a room nothing could reach or leave.
type SessionHolder = { __horribleClubhouseSession__?: ClubhouseRoomSession | null };
const holder = globalThis as SessionHolder;
let appSession: ClubhouseRoomSession | null = holder.__horribleClubhouseSession__ ?? null;

export function clubhouseSession(): ClubhouseRoomSession {
  if (!appSession) {
    appSession = new ClubhouseRoomSession();
    holder.__horribleClubhouseSession__ = appSession;
  }
  // Every call: the presence module may have been re-evaluated and lost the leaver.
  setClubhouseLeaver(leaveClubhouseRoom);
  return appSession;
}

// After an HMR reload, re-adopt a live session so the shell's Leave button works.
if (appSession) setClubhouseLeaver(leaveClubhouseRoom);

/**
 * Leave the app's room, through the same queue as a join so a Leave during a
 * room switch cannot let the half-built connection install itself afterwards.
 * A no-op when not in (or entering) a room, so closing an idle pane changes
 * nothing.
 */
export function leaveClubhouseRoom(): Promise<void> {
  const session = appSession;
  if (!session) return Promise.resolve();
  return session.serialize(async () => {
    const live =
      session.state.joined ||
      session.state.activeChannel !== null ||
      session.rtcClient !== null ||
      session.localAudioTrack !== null ||
      session.music !== null;
    if (!live) return;
    session.patch({ loading: true });
    await session.teardown();
  });
}

function publishPresence(state: RoomState): void {
  publishClubhousePresence({
    joined: state.joined,
    loading: state.loading,
    people: state.liveUsers.length,
    muted: state.isMuted,
  });
}

/** Test-only: forget the app session without tearing it down. */
export function resetClubhouseSessionForTests(): void {
  appSession = null;
  holder.__horribleClubhouseSession__ = null;
  setClubhouseLeaver(null);
}

/**
 * `dispose` for `usePaneSession` — runs when the pane genuinely closes.
 *
 * Fire-and-forget because pane-lifetime's dispose is synchronous; the awaited work
 * is a `leave` call whose result nothing can act on by then anyway.
 */
export function disposeRoomSession(session: ClubhouseRoomSession): void {
  void session.teardown();
}

/** Publishing a mixed track needs Agora's custom-track factory; kept here so the
 *  session module owns every piece of the connection. */
export function createMixedTrack(stream: MediaStream): ILocalAudioTrack {
  return AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: stream.getAudioTracks()[0] });
}
