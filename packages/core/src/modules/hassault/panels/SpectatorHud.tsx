/**
 * First-Person Teammate Spectator Banner (shown when eliminated in a match).
 *
 * Replaces the full-screen red "DOWN" overlay with an unobstructed tactical
 * bottom spectator card showing the followed teammate's callsign, live HP,
 * held weapon, cycle hints (`LMB / SPACE`), and next-round buy status.
 */
import type { WeaponSpec } from '../api';
import type { ModeInfo, ModeSelf, ModeShared, PlayerRow } from '../net';

const SURFACE = 'rgba(22, 24, 29, 0.92)';
const BORDER = 'var(--border)';
const FONT_UI = 'var(--font-sans, "Geist", "Inter", system-ui, sans-serif)';
const FONT_MONO = 'var(--font-mono, "Geist Mono", "JetBrains Mono", ui-monospace, monospace)';

export interface SpectatorHudProps {
  target: PlayerRow | null;
  targetWeapon: WeaponSpec | undefined;
  respawnIn: number;
  mode: ModeInfo | null;
  state: ModeShared | null;
  mine: ModeSelf | null | undefined;
  buyKeyLabel?: string;
}

export function SpectatorHud({
  target,
  targetWeapon,
  respawnIn,
  mode,
  state,
  mine,
  buyKeyLabel = 'B',
}: SpectatorHudProps) {
  const roundBased = mode?.id === 'defuse' || mode?.id === 'retake' || mode?.id === 'duel';
  const hp = Math.max(0, Math.round(target?.hp ?? 0));

  return (
    <div
      data-testid="spectator-hud"
      style={{
        position: 'absolute',
        left: '50%',
        bottom: 24,
        transform: 'translateX(-50%)',
        minWidth: 320,
        background: SURFACE,
        border: `1px solid ${BORDER}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.05), 0 12px 32px rgba(0, 0, 0, 0.55)',
        borderRadius: 8,
        padding: '10px 16px',
        pointerEvents: 'none',
        zIndex: 15,
        fontFamily: FONT_UI,
        color: 'var(--text)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
        }}
      >
        <div>
          <div
            style={{
              fontFamily: FONT_MONO,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: '0.14em',
              color: target ? 'rgb(121, 192, 255)' : 'rgb(248, 81, 73)',
            }}
          >
            {target ? 'SPECTATING TEAMMATE' : 'ELIMINATED'}
          </div>
          <div style={{ fontSize: 16, fontWeight: 700, marginTop: 2 }}>
            {target ? target.name : roundBased ? 'Waiting for round end…' : 'Respawning…'}
          </div>
          {targetWeapon && (
            <div
              style={{
                fontFamily: FONT_MONO,
                fontSize: 11,
                color: 'rgba(255, 255, 255, 0.58)',
                marginTop: 1,
              }}
            >
              {targetWeapon.name}
            </div>
          )}
        </div>

        {target ? (
          <div style={{ textAlign: 'right', fontFamily: FONT_MONO }}>
            <div
              style={{
                fontSize: 22,
                fontWeight: 800,
                color: hp <= 28 ? 'rgb(248, 81, 73)' : 'rgb(63, 185, 80)',
                lineHeight: 1,
              }}
            >
              {hp} <span style={{ fontSize: 11, opacity: 0.6 }}>HP</span>
            </div>
            <div style={{ fontSize: 10, color: 'rgba(255, 255, 255, 0.5)', marginTop: 4 }}>
              {target.kills}K / {target.deaths}D
            </div>
          </div>
        ) : (
          !roundBased && (
            <div
              style={{
                fontFamily: FONT_MONO,
                fontSize: 16,
                fontWeight: 800,
                color: 'rgb(251, 191, 36)',
              }}
            >
              {Math.max(0, Math.ceil(respawnIn))}s
            </div>
          )
        )}
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          marginTop: 8,
          paddingTop: 6,
          borderTop: `1px solid ${BORDER}`,
          fontFamily: FONT_MONO,
          fontSize: 10,
          color: 'rgba(255, 255, 255, 0.52)',
          letterSpacing: '0.08em',
        }}
      >
        <span>{target ? 'MOUSE1 / SPACE · CYCLE TEAMMATE' : 'TAB · SCOREBOARD'}</span>
        {mine?.canBuy ? (
          <span style={{ color: 'rgb(126, 231, 135)' }}>[{buyKeyLabel}] BUY FOR NEXT ROUND</span>
        ) : !roundBased ? (
          <span>RESPAWN IN {Math.max(0, Math.ceil(respawnIn))}S</span>
        ) : (
          <span>{state?.phase === 'post' ? 'NEXT ROUND STARTING' : 'ROUND IN PROGRESS'}</span>
        )}
      </div>
    </div>
  );
}
