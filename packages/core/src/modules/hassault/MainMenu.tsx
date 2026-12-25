/**
 * The main menu: the game's front door, and where Escape → *Exit to menu* returns.
 *
 * Replaces what used to be a single **Deploy** button. That button was fine while
 * the only thing to do was walk around a map, but the game now has matches on other
 * people's machines, bots, a friends roster and four screens of settings — and a
 * game that drops you straight into a level has nowhere to put any of it. So this
 * is a real menu: pick a map, start something, find something, or change how it
 * plays.
 *
 * It renders **over the live scene**, like the sign-in screen does: the map behind
 * it is the one you are about to play, still orbiting (see `backdrop.ts`). That is
 * the whole reason the boot sequence finishes the world *before* asking anything —
 * the menu is a layer on a game, not a screen in front of one.
 *
 * Layout is a section list on the left and the section's panel on the right, which
 * is what every game of this kind does, and for a good reason: the actions people
 * came for stay one click deep no matter how much settings grow.
 *
 * See docs/modules/hassault.mdx.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';

import type {
  ClientInstallEvent,
  Invitee,
  MapSummary,
  MatchInvite,
  NativeClientStatus,
  SessionInfo,
} from './api';
import { installNativeClient, nativeClientStatus } from './api';
import { openExternal } from '../../external';
import { useAccount } from '../../useAccount';
import { webClientUrl } from './web-client';
import { useNativeLaunch } from './native-launch';
import type { DrillStats, DrillSummary } from './training-drill';
import type { WeaponSpec } from './api';
import type { Loadouts } from './loadout';
import { LoadoutSideRow } from './panels/LoadoutPanel';
import { SIDES, type AgentSpec, type Side } from './cosmetics';
import type { DuelRating } from './api';
import { describeControls, type Bindings } from './controls';
import {
  ControlsPanel,
  CrosshairPanel,
  FriendsPanel,
  ServerBrowserPanel,
  SettingsPanel,
  styles as panel,
} from './menu-panels';
import { LobbyPanel, type LobbyControls } from './LobbyPanel';
import { ArmoryMarketplace } from './panels/ArmoryMarketplace';
import type { MatchPeer } from './session';

export type MenuSection =
  | 'play'
  | 'lobby'
  | 'armory'
  | 'servers'
  | 'friends'
  | 'settings'
  | 'crosshair'
  | 'controls';

/**
 * Labels only — deliberately no descriptions.
 *
 * A hint under every item is explanation where the reader came for an action, and
 * it is also redundant: the panel one click away *is* the explanation, and it is
 * the accurate one. `GameMenu`'s `TABS` never had hints, so this is the two menus
 * converging rather than a style choice made twice.
 */
const SECTIONS: { id: MenuSection; label: string }[] = [
  { id: 'play', label: 'Play' },
  { id: 'lobby', label: 'Lobby' },
  { id: 'armory', label: 'Armor & Skins' },
  { id: 'servers', label: 'Servers' },
  { id: 'friends', label: 'Friends' },
  { id: 'settings', label: 'Settings' },
  { id: 'crosshair', label: 'Crosshair' },
  { id: 'controls', label: 'Controls' },
];

export interface MainMenuProps {
  account: SessionInfo | null;
  maps: MapSummary[];
  mapName: string;
  onMapName: (name: string) => void;
  controls: Bindings;
  onControls: (next: Bindings) => void;
  /** Who is in the match we are in, if we are in one. */
  peers: MatchPeer[];
  playerId: string;
  room: string;
  /** In a match we are hosting — the only state an invite makes sense from. */
  hosting: boolean;
  online: boolean;
  invitees: Invitee[];
  invites: MatchInvite[];
  botSkill: string;
  onBotSkill: (skill: string) => void;
  /**
   * Enter the world alone: no match and no server. With a drill id, run that aim
   * drill (`drills.py`); with `null`, the free range's static dummies.
   */
  onTrain: (drill: string | null) => void;
  /** Enter a Practice Utilities room (`mode: 'practice'`, infinite nades & lineup guides). */
  onPractice: () => void;
  /** The served loadout, for the loadout picker. */
  weapons: WeaponSpec[];
  /** What this player chose to carry, per side; `null` is the server's default. */
  loadouts: Loadouts | null;
  onLoadouts: (choice: Loadouts) => void;
  /** The served agents (`GET /agents`), and which one each side wears. */
  agents: AgentSpec[];
  agentChoice: Partial<Record<Side, string>>;
  onAgents: (choice: Partial<Record<Side, string>>) => void;
  /** The aim drills offered on `mapName`. Empty when the backend has none. */
  drills: DrillSummary[];
  /** This browser's best run on each drill, by id. */
  drillBests: Record<string, DrillStats>;
  /** Host a match on `mapName` and enter it, optionally with bots already in. */
  onHost: (bots: number) => void;
  /**
   * Open the map designer — the native client only, seeded from `mapName`, or
   * from solid rock when `blank`. Disabled on the web page, which has no native
   * client to open.
   */
  onEditMap: (blank: boolean) => void;
  /** Join the best match anyone is running, or host one when there is none. */
  onQuickPlay: (bots: number) => void;
  /** Play a match the **game server** adjudicates. */
  onRanked: () => void;
  /** Queue for a rated duel on the game server. */
  onDuel: () => void;
  /** The served duel map; empty when the server runs no duels. */
  duelMap: string;
  /** Our duel rating, when known. */
  duelRating: DuelRating | null;
  /** Maps a rated match can use — bundled only, because a map on one player's
   * disk cannot be judged by anybody else. Empty while it is being fetched, or
   * when the server could not be reached. */
  rankedMaps: string[];
  /** Join a match wherever it is running, and enter the world. */
  onJoin: (room: string, map: string, host: string) => void;
  onInvite: (friendCode: string) => void;
  onDismissInvite: (room: string) => void;
  /** Answer an invite: a lobby invite takes a seat, a match invite joins it. */
  onAcceptInvite: (invite: MatchInvite) => void;
  /** The party gathered before a match — see `LobbyPanel`. */
  lobby: LobbyControls;
  /** Whether a map is loaded and playable at all. */
  ready: boolean;
  error: string | null;
  /**
   * Why the weapon list is missing, when it is missing.
   *
   * Its own field rather than folded into `error`, because it is a different
   * severity: the map still loads and the movement still works, but nothing can
   * shoot. Hosting is blocked on it — a match nobody can fire in wastes
   * everyone's time, not just yours — while training stays open, because
   * practising the movement without a gun is still practising the movement.
   */
  loadoutError: string;
  /**
   * Whether Play, Train and Host open the native window — true in the dashboard,
   * where this menu is a launcher, and false on the web page (`apps/assault-web`),
   * which plays in the page itself.
   */
  nativeClient: boolean;
  /** What the last native launch said, success or reason. */
  nativeStatus: string | null;
}

/**
 * What the Duel row says about our rating, in one line of the menu.
 *
 * `rating` is the server's (`hassault_rating.py`): `rating` and `rd` (its
 * uncertainty, 350 when new), `games`, `wins`, `losses`, `placed` (true after
 * `placementGames`) and `tier` ("Unranked" until placed). `null` means unknown:
 * signed out, or the server could not be asked.
 */
export function duelRatingLabel(rating: DuelRating | null): string {
  // Unknown is an invitation, not an error: the row still works once signed in.
  if (!rating) return 'Rated 1v1. Sign in to play for a rating.';
  const record = `${rating.wins}W ${rating.losses}L`;
  // Before placement the number is mostly its uncertainty, so show progress.
  if (!rating.placed) {
    return `Placement ${rating.games}/${rating.placementGames} · ${record}`;
  }
  return `${rating.tier} · ${Math.round(rating.rating)} · ${record}`;
}

export function MainMenu(props: MainMenuProps) {
  const lobbyId = props.lobby.state?.id ?? '';
  const [section, setSection] = useState<MenuSection>(lobbyId ? 'lobby' : 'play');
  // Taking a seat in a lobby — accepting an invite, or opening one — shows it.
  // Keyed on the id, so it does not yank you back every time the state updates.
  useEffect(() => {
    if (lobbyId) setSection('lobby');
  }, [lobbyId]);

  return (
    <div style={sheet}>
      <div style={header}>
        <div>
          <div style={wordmark}>
            Horrible<span style={{ color: 'var(--accent)' }}>Assault</span>
          </div>
          <div style={{ ...panel.dim, fontFamily: MONO, letterSpacing: '0.12em' }}>
            {props.account?.username ?? '—'}
            {props.online && <span style={panel.badge}>in a match</span>}
          </div>
        </div>
      </div>

      <div style={body}>
        <nav style={nav} aria-label="Main menu">
          {SECTIONS.map((entry) => (
            <button
              key={entry.id}
              onClick={() => setSection(entry.id)}
              style={{ ...navItem, ...(section === entry.id ? navItemActive : null) }}
            >
              <span style={{ fontSize: '0.9rem' }}>{entry.label}</span>
            </button>
          ))}
        </nav>

        <div style={content}>
          {props.error && <div style={panel.error}>{props.error}</div>}
          {props.loadoutError && (
            <div style={panel.error}>
              No weapons loaded — nothing will fire. {props.loadoutError}
            </div>
          )}
          {section === 'play' && <PlaySection {...props} />}
          {section === 'lobby' && (
            <LobbyPanel
              lobby={props.lobby}
              maps={props.maps}
              mapName={props.mapName}
              invitees={props.invitees}
              invites={props.invites}
              onInvite={props.onInvite}
              onAcceptInvite={props.onAcceptInvite}
              canStart={props.ready && props.loadoutError === ''}
            />
          )}
          {section === 'armory' && <ArmoryMarketplace />}
          {section === 'servers' && (
            <ServerBrowserPanel
              maps={props.maps}
              mapName={props.mapName}
              peers={props.peers}
              playerId={props.playerId}
              room={props.room}
              hosting={props.hosting}
              onJoin={props.onJoin}
              onInvite={props.onInvite}
            />
          )}
          {section === 'friends' && (
            <FriendsPanel
              invitees={props.invitees}
              invites={props.invites}
              hosting={props.hosting}
              onInvite={props.onInvite}
              onAccept={props.onAcceptInvite}
              onDismiss={props.onDismissInvite}
            />
          )}
          {section === 'settings' && (
            <>
              <SettingsPanel />
              {props.nativeClient && <NativeClientRow {...props} />}
            </>
          )}
          {section === 'crosshair' && <CrosshairPanel />}
          {section === 'controls' && (
            <ControlsPanel bindings={props.controls} onChange={props.onControls} />
          )}
        </div>
      </div>

      <div style={footer}>{describeControls(props.controls)} · Esc opens the pause menu</div>
    </div>
  );
}

// ---- the native client ------------------------------------------------------

/**
 * Which client a launch would run, and installing the prebuilt one.
 *
 * Shared by the Settings row and the Play section's launcher row, so the two
 * never disagree about whether a client is there.
 */
function useClientInstall() {
  const [installStatus, setInstallStatus] = useState<string | null>(null);
  const [client, setClient] = useState<NativeClientStatus | null>(null);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<ClientInstallEvent | null>(null);

  const refresh = useCallback(() => {
    nativeClientStatus()
      .then(setClient)
      .catch(() => setClient(null));
  }, []);

  useEffect(refresh, [refresh]);

  const install = async () => {
    setInstalling(true);
    setInstallStatus(null);
    setProgress(null);
    try {
      const done = await installNativeClient(setProgress);
      setInstallStatus(
        done.error
          ? done.error
          : done.verified
            ? 'Installed and verified.'
            : 'Installed. GitHub published no digest for this asset, so it could not be verified.',
      );
    } catch (err) {
      setInstallStatus(err instanceof Error ? err.message : 'The install failed.');
    } finally {
      setInstalling(false);
      setProgress(null);
      refresh();
    }
  };

  const pct =
    progress?.status === 'downloading' && progress.total
      ? Math.round(((progress.completed ?? 0) / progress.total) * 100)
      : null;

  return { client, install, installing, progress, pct, installStatus, setInstallStatus };
}

/** The install's progress, in a word or two. */
function progressLabel(progress: ClientInstallEvent, pct: number | null): string {
  return progress.status === 'downloading'
    ? `Downloading${pct === null ? '' : ` ${pct}%`}`
    : progress.status === 'verifying'
      ? 'Verifying'
      : 'Resolving';
}

/**
 * The native client, an honest description of it, and how to get one.
 *
 * It used to sit in **Play**, next to Train and Host, advertising "native C++ /
 * Vulkan, 1,000Hz+ raw input, sub-tick UDP networking directly to this match
 * server", while being a software framebuffer walking a hardcoded 16x16 grid with
 * no map loading and no networking at all. The copy that replaced it then
 * *understated* it for just as long — "no HUD, no weapon model and no sound" long
 * after `hud.rs`, `viewmodel.rs` and `audio.rs` were written, which reads as a
 * prototype not worth launching. A row that once overstated has to be corrected in
 * both directions, not permanently pessimistic.
 *
 * The other half of this row is **where the binary comes from**, which used to be
 * "wherever `cargo build` put it" and nowhere else. The native window is the only
 * way to play from the dashboard, so that made the way in a Rust toolchain — an
 * instruction a player cannot follow. The three tiers are resolved by the backend and reported by
 * `/client/status`; nothing here re-derives them, because a second copy of that
 * ordering would eventually offer to download a client over a local build that is
 * about to win anyway.
 *
 * See docs/modules/hassault.mdx.
 */
function NativeClientRow(props: MainMenuProps) {
  // The launch is a job on the node, not this component's promise. A build takes
  // minutes and this row is unmounted the moment its tab loses focus, so
  // awaiting it here meant the launch appeared to stop when it had not — see
  // `native-launch.ts`.
  const launcher = useNativeLaunch();
  const launching = launcher.busy;
  const { client, install, installing, progress, pct, installStatus, setInstallStatus } =
    useClientInstall();
  const status = installStatus ?? launcher.message;

  return (
    <div style={{ marginTop: '1rem' }}>
      <h4 style={panel.heading}>Native client</h4>
      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Launch the native client</span>
          <span style={panel.dim}>
            A separate window: the same maps and the same match, rendered on the GPU with raw mouse
            input and no frame cap, with its own HUD, weapon view model and synthesized sound.
          </span>
          <span style={{ ...panel.dim, fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}>
            {describeClientSource(client)}
          </span>
          {progress && (
            <span style={{ ...panel.dim, marginTop: '0.2rem' }}>
              {progressLabel(progress, pct)}
            </span>
          )}
          {status && (
            <span
              style={{
                fontSize: '0.72rem',
                // A pid is the one unambiguous signal it really started; anything
                // else the *finished* route returns is a reason it didn't.
                //
                // A launch still running is neither, and must not be red: a
                // compile can take minutes, and telling somebody in danger red
                // that their build is progressing normally is exactly the wrong
                // reading of the state this row was built to make legible.
                color: launcher.busy
                  ? 'var(--text-secondary)'
                  : status.includes('PID') || status.startsWith('Installed')
                    ? 'var(--success)'
                    : 'var(--danger)',
                marginTop: '0.2rem',
              }}
            >
              {status}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '0.4rem' }}>
          {/* Offered whenever a prebuilt one could be fetched, not only when
              nothing resolves: an install is also how somebody on a checkout
              without a toolchain gets unstuck after deleting `target/`. */}
          <button onClick={install} disabled={installing || launching}>
            {installing ? 'Installing…' : client?.installed ? 'Reinstall' : 'Install'}
          </button>
          <button
            onClick={() => {
              setInstallStatus(null);
              void launcher.launch({
                // The room we are actually in, or none — the client asks the node
                // for a match on this map. `'session_host'` used to go here, which
                // named no room that has ever existed.
                // Explicitly a join, because this row is "open it once and see".
                // Train and Host reach the same route with their own mode.
                mode: 'join',
                room_id: props.room,
                map_name: props.mapName,
                username: props.account?.username || undefined,
                max_fps: 240,
              });
            }}
            disabled={launching || installing}
          >
            {/* A build is minutes and a start is a moment; a button that said
                "Launching…" for both is what read as a hang. */}
            {launcher.result?.phase === 'building'
              ? 'Compiling…'
              : launching
                ? 'Launching…'
                : 'Launch'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Which of the three tiers is about to answer a launch.
 *
 * Worth a line of its own because the tiers are invisible from the outside: a
 * developer running their own build and a player running a download look
 * identical right up until one of them behaves differently, and "which binary is
 * this" is the first question either of them ends up asking.
 */
function describeClientSource(client: NativeClientStatus | null): string {
  if (!client) return 'Client: checking…';
  switch (client.source) {
    case 'setting':
      return 'Client: the binary named in Settings';
    case 'build':
      return 'Client: your local build (a checkout always wins over a download)';
    case 'download':
      return `Client: downloaded v${client.version}${client.verified ? '' : ' (unverified)'}`;
    default:
      return client.has_crate
        ? 'Client: none built. Install the prebuilt one, or run cargo build.'
        : 'Client: not installed yet.';
  }
}

/**
 * Where Play, Train and Host send you, and the other way to play.
 *
 * Replaces the notice that said the game was playing "in this pane — the
 * fallback client". There is no fallback any more: in the dashboard this menu is
 * a launcher, so what a player without a working native client needs is right
 * here — a way to get one, and the browser client, which is the same game
 * against the same server.
 *
 * Opening the browser checks `openExternal`'s answer: a blocked pop-up or a shell
 * without the command fails silently otherwise, and the button would look broken.
 */
function LauncherRow() {
  const { client, install, installing, progress, pct, installStatus } = useClientInstall();
  const { server } = useAccount();
  const web = webClientUrl(server);
  const [openFailed, setOpenFailed] = useState(false);
  const missing = client?.source === 'none';

  return (
    <div style={launcherRow}>
      <div style={panel.rowMain}>
        <span style={launcherTitle}>Plays in the native window</span>
        <span style={{ ...panel.dim, fontFamily: MONO }}>{describeClientSource(client)}</span>
        {progress && (
          <span style={{ ...panel.dim, fontFamily: MONO }}>{progressLabel(progress, pct)}</span>
        )}
        {installStatus && (
          <span
            style={{
              ...panel.dim,
              color: installStatus.startsWith('Installed') ? 'var(--success)' : 'var(--danger)',
            }}
          >
            {installStatus}
          </span>
        )}
        {openFailed && web && (
          <span style={{ ...panel.dim, color: 'var(--danger)' }}>
            The browser did not open. The address is{' '}
            <span style={{ fontFamily: MONO }}>{web}</span>
          </span>
        )}
      </div>
      <div style={{ display: 'flex', gap: '0.4rem' }}>
        {missing && (
          <button onClick={install} disabled={installing}>
            {installing ? 'Installing…' : 'Install native client'}
          </button>
        )}
        <button
          onClick={() => {
            if (!web) return;
            void openExternal(web).then((opened) => setOpenFailed(!opened));
          }}
          disabled={!web}
          title={web ?? 'No game server address yet'}
        >
          Open in browser
        </button>
      </div>
    </div>
  );
}

// ---- play -------------------------------------------------------------------

/** Bot counts offered. Not a number input: nobody wants to type "3". */
const BOT_COUNTS = [0, 1, 3, 5, 7];

/**
 * The things people came here to do, and the map they will do them on.
 *
 * **Train** is deliberately not a match: it is one player on a map with static
 * dummies, which is what learning the movement wants. The chained-jump timing and
 * the shoot-jump are the sort of thing you practise alone.
 *
 * Every row here is a label and its controls, with **no prose underneath**. What a
 * row does is either obvious from its verb or discovered by pressing it, and a
 * paragraph explaining the momentum system to somebody standing at the door is
 * advertising copy in the wrong building. It is not lost — it lives in
 * docs/modules/hassault.mdx, where a reader is actually reading.
 */
function PlaySection(props: MainMenuProps) {
  const [bots, setBots] = useState(3);
  // '' is the free range. Reset when the map changes and the drill is not on it.
  const [drill, setDrill] = useState('');
  const offered = props.drills.some((d) => d.id === drill) ? drill : '';
  const best = offered ? props.drillBests[offered] : undefined;
  const bundled = props.maps.filter((m) => m.source === 'bundled');
  // A rated match needs a map the *server* has. Checked against the server's own
  // list rather than against `source === 'bundled'` locally: the two agree today
  // and the server's answer is the one that decides, so asking it means a map
  // added on either side never needs a matching change on the other.
  const rankedPlayable = props.rankedMaps.includes(props.mapName);
  const chosen = props.maps.find((m) => m.name === props.mapName);

  return (
    <div>
      {props.nativeClient && <LauncherRow />}
      <h4 style={panel.heading}>Map</h4>
      <select
        value={props.mapName}
        onChange={(e) => props.onMapName(e.target.value)}
        // Horizontal padding only: `controls.css` fixes this control's height and
        // strips its vertical padding (the One Height Rule) — see theming.mdx.
        style={{ width: '100%', padding: '0 0.4rem' }}
        aria-label="Map"
      >
        {bundled.map((m) => (
          <option key={m.name} value={m.name}>
            {m.name}
          </option>
        ))}
      </select>
      {chosen && (
        <div style={{ ...panel.dim, marginTop: '0.3rem' }}>
          {/* `size` is the map *file's* byte count, not a grid dimension — the grid
              size only arrives with `MapInfo`, one request later. Saying "cubes"
              here would be confidently wrong. */}
          {(chosen.size / 1024).toFixed(0)} KB · ships with the app
        </div>
      )}

      <h4 style={panel.heading}>Start</h4>
      {/* First, and the only one with an accent, because it is the answer to the
          question most people arrive with. Everything below it is a way of being
          specific about something this decides for you. */}
      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Quick play</span>
        </div>
        <button
          onClick={() => props.onQuickPlay(bots)}
          disabled={!props.ready || props.loadoutError !== ''}
          title={props.loadoutError ? 'No loadout — nothing would be able to fire' : undefined}
          style={primary}
        >
          Play
        </button>
      </div>

      {/* Ranked sits directly under Quick play, and says what it is in the
          subtitle rather than in a badge: the difference between the two is not
          "harder", it is *who kept the score*. A player who does not care can
          ignore the row entirely; one who does needs to know before they play,
          not after. */}
      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Ranked</span>
          <span style={panel.dim}>
            {rankedPlayable
              ? 'Played on the game server, which keeps the score. Bundled maps only.'
              : 'Needs a bundled map and a signed-in account — the server has to know who you are to record a result.'}
          </span>
        </div>
        <button
          onClick={props.onRanked}
          disabled={!props.ready || props.loadoutError !== '' || !rankedPlayable}
          title={
            rankedPlayable
              ? undefined
              : 'Ranked matches run on the game server, which only has the bundled maps'
          }
        >
          Ranked
        </button>
      </div>

      {/* The one rated thing: a duel's result moves two real ratings on the
          server. Below Ranked, which is server-scored but unrated. */}
      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Duel</span>
          <span style={{ ...panel.dim, fontFamily: 'var(--font-mono, monospace)' }}>
            {props.duelMap
              ? duelRatingLabel(props.duelRating)
              : 'Rated 1v1 needs the game server and a signed-in account.'}
          </span>
        </div>
        <button
          onClick={props.onDuel}
          disabled={!props.ready || props.loadoutError !== '' || !props.duelMap}
        >
          Find duel
        </button>
      </div>

      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Train</span>
          {best && (
            <span style={{ ...panel.dim, fontFamily: 'var(--font-mono, monospace)' }}>
              best {best.killsPerMinute.toFixed(1)} kills/min, {Math.round(best.accuracy * 100)}%
              accuracy
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <select
            value={offered}
            onChange={(e) => setDrill(e.target.value)}
            aria-label="Drill"
            title={props.drills.find((d) => d.id === offered)?.description}
            style={{ width: 160, padding: '0 0.4rem' }}
          >
            <option value="">Free practice</option>
            {props.drills.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          {/* Plain, not accented: exactly one thing on this screen should look
              like the thing to press, and Quick play is it. */}
          <button onClick={() => props.onTrain(offered || null)} disabled={!props.ready}>
            Enter
          </button>
        </div>
      </div>

      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Practice Utilities</span>
          <span style={panel.dim}>
            Infinite grenades, bounce trajectory, lineup ghosts, jump-throw [J], rethrow [K], clear [L].
          </span>
        </div>
        <button onClick={props.onPractice} disabled={!props.ready || props.loadoutError !== ''}>
          Practice
        </button>
      </div>

      {/* Before Host on purpose: what you carry is decided before the fight.
          Applied at your next spawn, in every mode without a buy menu. */}
      {props.weapons.some((w) => w.slot) &&
        SIDES.map((side) => {
          const sideAgents = props.agents.filter((a) => a.sides.includes(side));
          return (
            <LoadoutSideRow
              key={side}
              side={side}
              weapons={props.weapons}
              loadouts={props.loadouts}
              onLoadouts={props.onLoadouts}
            >
              {sideAgents.length > 1 && (
                <select
                  value={props.agentChoice[side] ?? sideAgents[0].id}
                  onChange={(e) => props.onAgents({ ...props.agentChoice, [side]: e.target.value })}
                  aria-label={`${side.toUpperCase()} agent`}
                  style={{ width: 132, padding: '0 0.4rem' }}
                >
                  {sideAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              )}
            </LoadoutSideRow>
          );
        })}

      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Host a match</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <select
            value={bots}
            onChange={(e) => setBots(Number(e.target.value))}
            aria-label="Bots"
            style={{ width: 92 }}
          >
            {BOT_COUNTS.map((n) => (
              <option key={n} value={n}>
                {n === 0 ? 'no bots' : `${n} bot${n === 1 ? '' : 's'}`}
              </option>
            ))}
          </select>
          <select
            value={props.botSkill}
            onChange={(e) => props.onBotSkill(e.target.value)}
            aria-label="Bot skill"
            style={{ width: 84 }}
            disabled={bots === 0}
          >
            <option value="easy">easy</option>
            <option value="normal">normal</option>
            <option value="hard">hard</option>
          </select>
          <button
            onClick={() => props.onHost(bots)}
            disabled={!props.ready || props.loadoutError !== ''}
            title={props.loadoutError ? 'No loadout — nothing would be able to fire' : undefined}
          >
            Host
          </button>
        </div>
      </div>

      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Map designer</span>
          <span style={panel.dim}>
            {props.nativeClient
              ? 'Fly the map, drag rooms into shape. Native client only.'
              : 'In the native client, which the desktop app opens.'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <button onClick={() => props.onEditMap(true)} disabled={!props.nativeClient}>
            New
          </button>
          <button
            onClick={() => props.onEditMap(false)}
            disabled={!props.nativeClient || !props.ready}
          >
            Edit
          </button>
        </div>
      </div>

      {props.nativeStatus && (
        <div
          style={{
            ...panel.dim,
            marginTop: '0.5rem',
            // A pid is the one unambiguous signal it really started; everything
            // else the route returns is a reason it did not.
            color: props.nativeStatus.includes('PID') ? 'var(--success)' : 'var(--danger)',
          }}
        >
          {props.nativeStatus}
        </div>
      )}

      {props.invites.length > 0 && (
        <>
          <h4 style={panel.heading}>Waiting for you</h4>
          {props.invites.map((invite) => (
            <div key={invite.room} style={panel.row}>
              <div style={panel.rowMain}>
                <span>
                  <strong>{invite.hostName}</strong> invited you to{' '}
                  {invite.kind === 'lobby' ? 'their lobby on ' : ''}
                  <code>{invite.map}</code>
                </span>
              </div>
              <button onClick={() => props.onAcceptInvite(invite)} style={primary}>
                Join
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ---- styles -----------------------------------------------------------------

const MONO = 'var(--font-mono, "JetBrains Mono", Consolas, monospace)';

/** The launcher row: an accent edge on top, not a box — it is a standing fact
 * about every button below it, not one more action among them. */
const launcherRow: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '0.8rem',
  padding: '0.5rem 0.6rem',
  borderTop: '2px solid var(--accent)',
  background: 'rgba(110,168,254,0.05)',
  marginBottom: '0.4rem',
};

const launcherTitle: CSSProperties = {
  fontSize: '0.72rem',
  fontWeight: 700,
  letterSpacing: '0.14em',
  textTransform: 'uppercase',
};
const HAIR = 'rgba(150,160,190,.22)';

const sheet: CSSProperties = {
  width: 'min(820px, 94%)',
  maxHeight: '92%',
  display: 'flex',
  flexDirection: 'column',
  borderRadius: 10,
  border: `1px solid ${HAIR}`,
  // Blurred rather than opaque, for the same reason the sign-in card is: the map
  // orbiting behind this is the point of rendering the menu over a live scene.
  background: 'rgba(5,6,9,.7)',
  backdropFilter: 'blur(12px) saturate(1.1)',
  WebkitBackdropFilter: 'blur(12px) saturate(1.1)',
  boxShadow: '0 22px 60px rgba(0,0,0,.5)',
  color: 'var(--text)',
  fontSize: '0.82rem',
  overflow: 'hidden',
};

const header: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '0.9rem 1.1rem',
  borderBottom: `1px solid ${HAIR}`,
};

const wordmark: CSSProperties = {
  fontSize: '1.1rem',
  fontWeight: 700,
  letterSpacing: '0.2em',
  textTransform: 'uppercase',
};

const body: CSSProperties = { display: 'flex', minHeight: 0, flex: 1 };

const nav: CSSProperties = {
  width: 190,
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: '0.15rem',
  padding: '0.7rem',
  borderRight: `1px solid ${HAIR}`,
};

const navItem: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  textAlign: 'left',
  padding: '0.5rem 0.55rem',
  borderRadius: 6,
  border: '1px solid transparent',
  background: 'transparent',
  color: 'var(--text)',
  cursor: 'pointer',
};

const navItemActive: CSSProperties = {
  background: 'rgba(110,168,254,0.14)',
  // The full shorthand, not `borderColor`: these objects are spread over
  // `navItem`, which sets `border`, and React warns (rightly) about mixing a
  // shorthand with one of its longhands in the same computed style.
  border: '1px solid var(--accent)',
};

const content: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflowY: 'auto',
  padding: '0.7rem 1.1rem',
};

const footer: CSSProperties = {
  padding: '0.5rem 1.1rem',
  borderTop: `1px solid ${HAIR}`,
  color: 'var(--text-dim)',
  fontSize: '0.72rem',
};

const primary: CSSProperties = {
  background: 'var(--accent)',
  border: '1px solid transparent',
  color: 'var(--accent-contrast)',
  fontWeight: 600,
  padding: '0.35rem 0.9rem',
  borderRadius: 5,
  cursor: 'pointer',
};
