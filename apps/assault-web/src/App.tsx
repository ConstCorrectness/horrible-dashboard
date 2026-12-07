import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { lockEscape, unlockEscape } from '@horrible/core';
import { chooseGuest, guestChosen, useGuestSession } from './hooks/useGuestSession';
import { OnboardingGate } from './components/OnboardingGate';
import { accountName, applySocketIdentity, useAuth } from './auth';
import { Landing } from './components/Landing';
import { DeploySplash } from './components/DeploySplash';
import { CreateMatchDialog } from './components/CreateMatchDialog';
import { SignInDialog } from './components/SignInDialog';
import { ShareRoomModal } from './components/ShareRoomModal';
import { MobileWarningBanner } from './components/MobileWarningBanner';

type AppView = 'browser' | 'deploy' | 'playing';

/**
 * The game itself: three.js, the Rapier physics wasm and the renderer — about
 * 4 MB of script, which the landing page needs none of.
 *
 * Loaded lazily so the landing page arrives in a fraction of that, and then
 * **prefetched** once the page is idle (below), so pressing Quick Play does not
 * start the download — by then it has usually finished.
 */
const loadPanel = () => import('@horrible/core/hassault-panel');
const HorribleAssaultPanel = lazy(() =>
  loadPanel().then((m) => ({ default: m.HorribleAssaultPanel })),
);

const DEFAULT_MAP = 'hd_dust2';

function parseLocationParams(): { room: string | null; map: string; mode?: string } {
  let room: string | null = null;
  let map = DEFAULT_MAP;
  let mode: string | undefined;

  // Check URL hash first (#room=abc&map=hd_dust2)
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash) {
    const params = new URLSearchParams(hash);
    if (params.get('room')) room = params.get('room');
    if (params.get('map')) map = params.get('map') || map;
    if (params.get('mode')) mode = params.get('mode') || undefined;
  }

  // Fallback to query string (?room=abc&map=hd_dust2)
  if (!room) {
    const search = new URLSearchParams(window.location.search);
    if (search.get('room')) room = search.get('room');
    if (search.get('map')) map = search.get('map') || map;
  }

  return { room, map, mode };
}

export default function App() {
  const { callsign, setCallsign } = useGuestSession();
  const auth = useAuth();
  const [view, setView] = useState<AppView>('browser');
  const [target, setTarget] = useState<{ room: string | null; map: string; mode?: string }>({
    room: null,
    map: DEFAULT_MAP,
  });
  const [dialog, setDialog] = useState<
    | { kind: 'create' }
    | { kind: 'signin'; step: 'in' | 'handle' }
    | { kind: 'share'; room: string; map: string }
    | null
  >(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isGuest, setIsGuest] = useState(guestChosen);

  // Signed in with a username → the socket carries the token; otherwise the
  // guest callsign. Re-applied whenever either changes.
  const handle = accountName(auth.account);
  // New visitors meet the sign-in gate first. Passed by finishing an account
  // (signed in with a username) or by choosing guest play, which is remembered.
  // Not shown while a stored token is still being checked, so a returning
  // player never sees it flash.
  const gated = !auth.checking && !handle && !isGuest;
  useEffect(() => {
    applySocketIdentity(callsign);
  }, [auth.token, handle, callsign]);

  useEffect(() => {
    // `requestIdleCallback` is missing on Safari; a short timeout is the same
    // intent — after first paint, before anyone has had time to click.
    const prefetch = () => void loadPanel().catch(() => {});
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(prefetch, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = globalThis.setTimeout(prefetch, 500);
    return () => globalThis.clearTimeout(id);
  }, []);

  // A shared link lands on the deploy screen for its room. So does a training
  // link (`#map=hd_dust2&mode=train`): `host` writes that hash so the page is
  // bookmarkable, and a reload of it used to drop back to the landing page. It
  // is also how `scripts/hassault_bench_browser.mjs` opens a map offline.
  useEffect(() => {
    const initial = parseLocationParams();
    if (initial.room) {
      setTarget({ room: initial.room, map: initial.map });
      setView('deploy');
    } else if (initial.mode === 'train') {
      setTarget({ room: null, map: initial.map, mode: 'train' });
      setView('deploy');
    }
  }, []);

  const wantsFullscreenRef = useRef(false);

  /**
   * **The Escape lock follows fullscreen, and nothing else.** Without Keyboard
   * Lock the browser takes Escape first and leaves fullscreen with it; with it a
   * tap reaches the game (its pause menu) and only a press-and-hold leaves.
   * Chromium honours the lock only in script-initiated document fullscreen, so
   * this is the one place that knows when it can hold, and the one owner — the
   * panel does not touch the lock in standalone. Two owners is how it used to be
   * dropped: the panel's cleanup unlocked it on re-render while this re-took it
   * only on the next `fullscreenchange`.
   */
  useEffect(() => {
    const onFullscreenChange = () => {
      const isFs = Boolean(document.fullscreenElement);
      setIsFullscreen(isFs);
      if (isFs) void lockEscape();
      else unlockEscape();
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      unlockEscape();
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        wantsFullscreenRef.current = false;
        await document.exitFullscreen();
      } else {
        wantsFullscreenRef.current = true;
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      }
    } catch {
      // Fullscreen refused (permissions policy, iframe) — the button just does nothing.
    }
  }, []);

  const enterFullscreen = () => {
    wantsFullscreenRef.current = true;
    if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
    document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {
      // Refused (an iframe without allowfullscreen, a permissions policy): the
      // game plays windowed, and the pause menu's Fullscreen can try again.
    });
  };

  /** Holding Escape still leaves fullscreen (the browser's rule, not ours), so
   * Resume puts it back — Resume is a click, which is the gesture it needs. */
  const reEnterFullscreen = useCallback(() => {
    if (
      wantsFullscreenRef.current &&
      !document.fullscreenElement &&
      document.documentElement.requestFullscreen
    ) {
      document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    }
  }, []);

  const onShareRoom = useCallback((room: string, map: string) => {
    setDialog({ kind: 'share', room, map });
  }, []);

  const onToggleFullscreen = useCallback(() => {
    void toggleFullscreen();
  }, [toggleFullscreen]);

  const join = (room: string, map: string, mode?: string) => {
    setTarget({ room, map, mode });
    // Bookmarkable and shareable from the moment you pick it.
    window.location.hash = `room=${encodeURIComponent(room)}&map=${encodeURIComponent(map)}`;
    setView('deploy');
  };

  const host = (map: string, mode = 'dm') => {
    setDialog(null);
    setTarget({ room: null, map, mode });
    window.location.hash =
      `map=${encodeURIComponent(map)}` + (mode !== 'dm' ? `&mode=${encodeURIComponent(mode)}` : '');
    setView('deploy');
  };

  const backToBrowser = () => {
    wantsFullscreenRef.current = false;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    window.location.hash = '';
    setTarget((t) => ({ ...t, room: null }));
    setView('browser');
  };

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', overflow: 'hidden' }}>
      <MobileWarningBanner />

      {gated && (
        <OnboardingGate
          callsign={callsign}
          onCallsignChange={setCallsign}
          onGuest={() => {
            chooseGuest();
            setIsGuest(true);
          }}
          onSignedIn={() => {
            /* the account store updates `handle`, which lifts the gate */
          }}
        />
      )}

      {!gated && view === 'browser' && (
        <Landing
          callsign={callsign}
          onCallsignChange={setCallsign}
          onJoin={join}
          onHost={host}
          onCreate={() => setDialog({ kind: 'create' })}
          onSignIn={() => setDialog({ kind: 'signin', step: 'in' })}
          onChooseHandle={() => setDialog({ kind: 'signin', step: 'handle' })}
        />
      )}

      {!gated && view === 'deploy' && (
        <DeploySplash
          room={target.room}
          map={target.map}
          mode={target.mode}
          callsign={callsign}
          onCallsignChange={setCallsign}
          onDeploy={() => {
            enterFullscreen();
            setView('playing');
          }}
          onCancel={backToBrowser}
        />
      )}

      {!gated && view === 'playing' && (
        <div style={{ width: '100%', height: '100%', position: 'relative' }}>
          <Suspense fallback={<LoadingGame />}>
            <HorribleAssaultPanel
              guestCallsign={handle ?? callsign}
              initialMap={target.map}
              initialRoom={target.room ?? undefined}
              initialMode={target.mode}
              forceWebGl={true}
              standalone={true}
              onShareRoom={onShareRoom}
              onToggleFullscreen={onToggleFullscreen}
              isFullscreen={isFullscreen}
              onResume={reEnterFullscreen}
              onExit={backToBrowser}
            />
          </Suspense>
        </div>
      )}

      {dialog?.kind === 'create' && (
        <CreateMatchDialog
          onLaunch={host}
          onDuel={(duelMap) => host(duelMap, 'duel')}
          canDuel={Boolean(auth.token && auth.account)}
          onSignIn={() => setDialog({ kind: 'signin', step: 'in' })}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'signin' && (
        <SignInDialog initialStep={dialog.step} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'share' && (
        <ShareRoomModal room={dialog.room} map={dialog.map} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

/** Shown only if Deploy is pressed before the prefetch above has finished. */
function LoadingGame() {
  return (
    <div
      className="mono"
      style={{
        position: 'absolute',
        inset: 0,
        display: 'grid',
        placeItems: 'center',
        fontSize: 13,
        letterSpacing: '0.14em',
        textTransform: 'uppercase',
      }}
    >
      Loading game engine…
    </div>
  );
}
