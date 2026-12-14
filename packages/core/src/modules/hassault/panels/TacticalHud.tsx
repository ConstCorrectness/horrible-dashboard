/**
 * CS2-style Tactical HUD for HorribleAssault, styled in the Kombai dark-slate
 * aesthetic (rgb(22, 24, 29) surface, 1px border, inset top shadow, tabular mono).
 *
 * Replaces the overlapping Crossfire header, center-screen skull badges, and
 * bottom-corner debug dump with:
 * - `TacticalTopBar`: 5v5 living-operator pips per team, MM:SS round clock or
 *   accelerating C4 fuse + site A/B badge, HALON vs ARC scores, and objective banners.
 * - `VitalityHud`: HP with smooth white/crimson damage-lag trail, Kevlar vs
 *   Kevlar+Helmet shield icon, integrated $Money & Buy Window pill, and the
 *   emerald bhop / movement speed skill pill (`18.0 c/s`).
 * - `WeaponDockHud`: Active weapon SVG silhouette, SUPPRESSED pill, AMMO / RESERVE,
 *   per-round magazine bullet pips, circular reload dial, vertical CS slot stack
 *   (1 Primary, 2 Secondary, 3 Knife, 6–9 Grenades, C4 / KIT), and round kill pips.
 * - `HitConfirmReticle`: 4-tick diagonal hit confirmation (white body, gold dink,
 *   crimson kill) around the crosshair without obscuring sightlines.
 */
import { useEffect, useRef, useState } from 'react';

import { RollingNumber } from '../../../DataList';
import type { TacticalSpec, WeaponSpec } from '../api';
import type { ModeInfo, ModeSelf, ModeShared, PlayerRow, SelfState } from '../net';
import { MOVE_SPEED } from '../player';
import type { ObjectiveNote } from '../session';
import type { WeaponSkin } from '../viewmodel';
import { visualId } from '../weapon-visuals';
import { WeaponSilhouette } from './WeaponSilhouettes';

/** The roster fields a HUD reads; satisfied by both `PlayerRow` and `MatchPeer`. */
type PeerRow = Pick<PlayerRow, 'id' | 'name' | 'team' | 'alive' | 'hp' | 'kills' | 'deaths' | 'rtt' | 'bot'> & {
  assists?: number;
};

const SURFACE = 'rgba(22, 24, 29, 0.90)';
const BORDER = 'var(--border)';
const INSET_SHADOW = 'inset 0 1px 0 rgba(255, 255, 255, 0.05), 0 8px 24px rgba(0, 0, 0, 0.42)';
const FONT_UI = 'var(--font-sans, "Geist", "Inter", system-ui, sans-serif)';
const FONT_MONO = 'var(--font-mono, "Geist Mono", "JetBrains Mono", ui-monospace, monospace)';

/** Team 0 = ARC (warm amber), Team 1 = HALON (steel blue). */
const TEAM_ARC = 'rgb(229, 169, 59)';
const TEAM_HALON = 'rgb(88, 166, 255)';

const dollars = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

export function formatTacticalClock(seconds: number): string {
  const clamped = Math.max(0, seconds);
  if (clamped < 10) return clamped.toFixed(1);
  const total = Math.floor(clamped);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export interface TacticalTopBarProps {
  online: boolean;
  mode: ModeInfo | null;
  state: ModeShared | null;
  mine: ModeSelf | null | undefined;
  scores: number[];
  peers: PeerRow[];
  selfId: string;
  myTeam: number;
  objective: ObjectiveNote | null;
}

export function TacticalTopBar({
  online,
  mode,
  state,
  mine,
  scores,
  peers,
  selfId,
  myTeam,
  objective,
}: TacticalTopBarProps) {
  if (!online) return null;

  const hasTeams = mode?.teams !== false && mode?.id !== 'dm' && mode?.id !== 'aim' && mode?.id !== 'awp';
  const bomb = state?.bomb;
  const planted = bomb?.state === 'planted';
  const defused = bomb?.state === 'defused';
  const fuseIn = bomb?.fuseIn ?? 0;
  const fuseTotal = mode?.config?.fuseTime ?? 35;
  const phase = state?.phase ?? '';
  const scoreLabel = (mode?.scoreLabel || 'SCORE').toUpperCase();

  // Put HALON (CT / team 1) on left or viewer's team on left? CS2 puts your own team on the left!
  const leftTeam = myTeam === 1 ? 1 : 0;
  const rightTeam = 1 - leftTeam;
  const leftColor = leftTeam === 1 ? TEAM_HALON : TEAM_ARC;
  const rightColor = rightTeam === 1 ? TEAM_HALON : TEAM_ARC;
  const leftName = leftTeam === 1 ? 'HALON' : 'ARC';
  const rightName = rightTeam === 1 ? 'HALON' : 'ARC';
  const leftScore = scores[leftTeam] ?? 0;
  const rightScore = scores[rightTeam] ?? 0;

  const leftPeers = peers.filter((p) => p.team === leftTeam);
  const rightPeers = peers.filter((p) => p.team === rightTeam);

  const urgentBomb = planted && fuseIn <= 10;
  const criticalBomb = planted && fuseIn <= 5;
  const clockColor = criticalBomb
    ? 'rgb(248, 81, 73)'
    : planted
      ? 'rgb(245, 158, 11)'
      : defused
        ? 'rgb(56, 189, 248)'
        : phase === 'freeze'
          ? 'rgb(121, 192, 255)'
          : 'var(--text-strong)';

  return (
    <div
      data-testid="tactical-top-bar"
      style={{
        position: 'absolute',
        top: 10,
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 6,
        pointerEvents: 'none',
        zIndex: 14,
        fontFamily: FONT_UI,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {/* Left Team Living Operator Pips */}
        {hasTeams && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {[...leftPeers]
              .sort((a, b) => Number(b.alive) - Number(a.alive))
              .slice(0, 8)
              .map((p) => (
                <OperatorPip
                  key={p.id}
                  peer={p}
                  color={leftColor}
                  isSelf={p.id === selfId}
                />
              ))}
          </div>
        )}

        {/* Center Score + Clock Card */}
        <div
          style={{
            display: 'flex',
            alignItems: 'stretch',
            background: SURFACE,
            border: `1px solid ${planted ? 'rgba(245, 158, 11, 0.55)' : BORDER}`,
            boxShadow: INSET_SHADOW,
            borderRadius: 6,
            overflow: 'hidden',
          }}
        >
          {hasTeams && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '4px 12px',
                borderRight: `1px solid ${BORDER}`,
                background: 'rgba(255, 255, 255, 0.02)',
              }}
            >
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: '0.12em',
                  color: leftColor,
                }}
              >
                {leftName}
              </span>
              <span
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 18,
                  fontWeight: 800,
                  color: 'rgb(255, 255, 255)',
                  minWidth: 18,
                  textAlign: 'center',
                }}
              >
                {leftScore}
              </span>
            </div>
          )}

          {/* Clock / Bomb Fuse */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              minWidth: 108,
              padding: '3px 14px',
              position: 'relative',
            }}
          >
            {planted ? (
              <>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontFamily: FONT_MONO,
                    fontSize: 16,
                    fontWeight: 800,
                    color: clockColor,
                    letterSpacing: '0.06em',
                    textShadow: urgentBomb ? '0 0 10px rgba(248, 81, 73, 0.65)' : undefined,
                  }}
                >
                  <span>C4 {formatTacticalClock(fuseIn)}</span>
                  {bomb?.site && (
                    <span
                      style={{
                        fontSize: 10,
                        padding: '1px 5px',
                        borderRadius: 999,
                        background: 'rgba(248, 81, 73, 0.22)',
                        color: 'rgb(255, 161, 152)',
                      }}
                    >
                      {bomb.site}
                    </span>
                  )}
                </div>
                <div
                  style={{
                    width: '100%',
                    height: 2,
                    background: 'rgba(255, 255, 255, 0.1)',
                    borderRadius: 1,
                    marginTop: 2,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(0, Math.min(100, (fuseIn / Math.max(1, fuseTotal)) * 100))}%`,
                      height: '100%',
                      background: clockColor,
                    }}
                  />
                </div>
              </>
            ) : defused ? (
              <div
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 12,
                  fontWeight: 800,
                  letterSpacing: '0.12em',
                  color: 'rgb(56, 189, 248)',
                }}
              >
                {bomb?.ninja
                  ? 'NINJA DEFUSE'
                  : bomb?.clutch
                    ? `${bomb.clutchTime?.toFixed(2)}s CLUTCH`
                    : 'DEFUSED'}
              </div>
            ) : phase ? (
              <>
                <div
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 17,
                    fontWeight: 800,
                    color: clockColor,
                    lineHeight: 1.1,
                    letterSpacing: '0.05em',
                  }}
                >
                  {formatTacticalClock(state?.phaseIn ?? 0)}
                </div>
                <div
                  style={{
                    fontSize: 9,
                    fontWeight: 700,
                    letterSpacing: '0.14em',
                    color: phase === 'freeze' ? 'rgb(121, 192, 255)' : 'rgba(255, 255, 255, 0.5)',
                    textTransform: 'uppercase',
                  }}
                >
                  {state?.round ? `R${state.round} · ` : ''}
                  {phase === 'freeze'
                    ? 'BUY / FREEZE'
                    : mine
                      ? mine.attacking
                        ? 'ATTACK'
                        : 'DEFEND'
                      : phase}
                </div>
              </>
            ) : (
              <>
                <div
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 13,
                    fontWeight: 700,
                    color: 'var(--text)',
                    letterSpacing: '0.1em',
                  }}
                >
                  {mode?.name?.toUpperCase() || 'MATCH'}
                </div>
                <div
                  style={{
                    fontSize: 9,
                    letterSpacing: '0.14em',
                    color: 'rgba(255, 255, 255, 0.48)',
                  }}
                >
                  {peers.filter((p) => p.alive).length} ALIVE · {scoreLabel}
                </div>
              </>
            )}
          </div>

          {hasTeams && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '4px 12px',
                borderLeft: `1px solid ${BORDER}`,
                background: 'rgba(255, 255, 255, 0.02)',
              }}
            >
              <span
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 18,
                  fontWeight: 800,
                  color: 'rgb(255, 255, 255)',
                  minWidth: 18,
                  textAlign: 'center',
                }}
              >
                {rightScore}
              </span>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: '0.12em',
                  color: rightColor,
                }}
              >
                {rightName}
              </span>
            </div>
          )}
        </div>

        {/* Right Team Living Operator Pips */}
        {hasTeams && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {[...rightPeers]
              .sort((a, b) => Number(b.alive) - Number(a.alive))
              .slice(0, 8)
              .map((p) => (
                <OperatorPip
                  key={p.id}
                  peer={p}
                  color={rightColor}
                  isSelf={p.id === selfId}
                />
              ))}
          </div>
        )}
      </div>

      {/* Sub-banners: Bomb / Flag / Objective Status */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
        {mine?.carrying && (
          <StatusPill color="rgb(251, 191, 36)" bg="rgba(251, 191, 36, 0.14)">
            {bomb?.state ? 'YOU CARRY THE C4 — PLANT AT SITE A OR B' : 'YOU CARRY THE ENEMY FLAG'}
          </StatusPill>
        )}
        {mine?.attacking && bomb?.state === 'dropped' && (
          <StatusPill color="rgb(251, 191, 36)" bg="rgba(251, 191, 36, 0.14)">
            C4 DROPPED — RECOVER THE BOMB
          </StatusPill>
        )}
        {(state?.flags ?? []).map((flag) => {
          const isOurs = flag.team === myTeam;
          const what =
            flag.state === 'carried'
              ? 'TAKEN'
              : flag.state === 'dropped'
                ? `DROPPED ${formatTacticalClock(flag.returnIn ?? 0)}`
                : 'HOME';
          return (
            <StatusPill
              key={flag.team}
              color={flag.state === 'home' ? 'rgb(126, 231, 135)' : 'rgb(248, 81, 73)'}
              bg="rgba(22, 24, 29, 0.85)"
            >
              {isOurs ? 'OUR FLAG' : 'ENEMY FLAG'} · {what}
            </StatusPill>
          );
        })}
        {objective && (
          <StatusPill
            color={objective.mine ? 'rgb(126, 231, 135)' : 'rgb(245, 158, 11)'}
            bg="rgba(22, 24, 29, 0.92)"
          >
            {objective.text}
          </StatusPill>
        )}
      </div>
    </div>
  );
}

function OperatorPip({
  peer,
  color,
  isSelf,
}: {
  peer: PeerRow;
  color: string;
  isSelf: boolean;
}) {
  const alive = peer.alive;
  return (
    <div
      title={`${peer.name}${alive ? ` (${peer.hp} HP)` : ' (DOWN)'}`}
      style={{
        width: 22,
        height: 24,
        borderRadius: 4,
        background: alive ? SURFACE : 'rgba(14, 15, 19, 0.65)',
        border: `1px solid ${isSelf ? 'rgb(255, 255, 255)' : alive ? color : 'var(--border)'}`,
        boxShadow: alive ? `inset 0 -2px 0 ${color}` : undefined,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        opacity: alive ? 1 : 0.38,
      }}
    >
      {alive ? (
        <svg width="11" height="11" viewBox="0 0 16 16" fill={color} aria-hidden="true">
          <circle cx="8" cy="4.5" r="2.7" />
          <path d="M3 13.5c0-2.6 2.2-4.4 5-4.4s5 1.8 5 4.4v1H3v-1z" />
        </svg>
      ) : (
        <span style={{ fontFamily: FONT_MONO, fontSize: 10, color: 'rgba(255,255,255,0.45)' }}>
          ✕
        </span>
      )}
    </div>
  );
}

function StatusPill({
  children,
  color,
  bg,
}: {
  children: React.ReactNode;
  color: string;
  bg: string;
}) {
  return (
    <div
      style={{
        padding: '2px 10px',
        borderRadius: 999,
        background: bg,
        border: `1px solid ${BORDER}`,
        fontFamily: FONT_MONO,
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '0.12em',
        color,
      }}
    >
      {children}
    </div>
  );
}

// ---- Bottom-Left Vitality, Kevlar/Helmet, Economy & Movement Skill Card ----

export interface VitalityHudProps {
  you: SelfState | null;
  speed: number;
  crouch: number;
  onGround: boolean;
  frozen?: boolean;
  buyKeyLabel?: string;
  jumpPeak?: { speed: number; gain: number } | null;
}

export function VitalityHud({
  you,
  speed,
  crouch,
  onGround,
  frozen = false,
  buyKeyLabel = 'B',
  jumpPeak = null,
}: VitalityHudProps) {
  const hp = Math.max(0, Math.round(you?.hp ?? 100));
  const armour = Math.max(0, Math.round(you?.armour ?? 0));
  const hasHelmet = you?.helmet === true;
  const mine = you?.mode;

  // Damage-lag bar: holds previous HP briefly, then decays smoothly to current HP.
  const [lagHp, setLagHp] = useState(hp);
  const prevHpRef = useRef(hp);
  useEffect(() => {
    if (hp >= prevHpRef.current) {
      prevHpRef.current = hp;
      setLagHp(hp);
      return undefined;
    }
    prevHpRef.current = hp;
    const timer = globalThis.setTimeout(() => {
      setLagHp(hp);
    }, 220);
    return () => globalThis.clearTimeout(timer);
  }, [hp]);

  const lowHp = hp <= 28;
  const hpColor = lowHp ? 'rgb(248, 81, 73)' : 'var(--text-strong)';
  const hpBarColor = lowHp ? 'rgb(248, 81, 73)' : 'rgb(63, 185, 80)';
  const bhopBoosted = speed > MOVE_SPEED + 0.5;

  return (
    <div
      data-testid="vitality-hud"
      style={{
        position: 'absolute',
        left: 16,
        bottom: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        pointerEvents: 'none',
        zIndex: 12,
        fontFamily: FONT_UI,
      }}
    >
      {/* Economy Purse + Buy Window Pill (Defuse) */}
      {mine && mine.money !== undefined && (
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            alignSelf: 'flex-start',
            gap: 8,
            padding: '4px 10px',
            borderRadius: 6,
            background: SURFACE,
            border: `1px solid ${mine.canBuy ? 'rgba(63, 185, 80, 0.45)' : BORDER}`,
            boxShadow: INSET_SHADOW,
            fontFamily: FONT_MONO,
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: mine.canBuy ? 'rgb(63, 185, 80)' : 'rgba(255, 255, 255, 0.28)',
            }}
          />
          <span
            style={{
              fontSize: 15,
              fontWeight: 800,
              color: mine.canBuy ? 'rgb(126, 231, 135)' : 'var(--text)',
              letterSpacing: '0.04em',
            }}
          >
            <RollingNumber value={mine.money} format={dollars} />
          </span>
          {mine.canBuy && (
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                padding: '1px 6px',
                borderRadius: 999,
                background: 'rgba(63, 185, 80, 0.16)',
                color: 'rgb(126, 231, 135)',
                letterSpacing: '0.1em',
              }}
            >
              [{buyKeyLabel}] BUY {Math.ceil(mine.buyIn ?? 0)}S
            </span>
          )}
        </div>
      )}

      {/* Main Chamfered HP + Armor Card */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          padding: '8px 14px',
          minWidth: 224,
          background: SURFACE,
          border: `1px solid ${lowHp ? 'rgba(248, 81, 73, 0.55)' : BORDER}`,
          boxShadow: INSET_SHADOW,
          clipPath: 'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 0 100%)',
        }}
      >
        {/* HP Block */}
        <div style={{ flex: 1, minWidth: 112 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: hpBarColor }}>+</span>
            <span
              style={{
                fontFamily: FONT_MONO,
                fontSize: 28,
                fontWeight: 800,
                lineHeight: 1,
                color: hpColor,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {hp}
            </span>
            {you?.protected && (
              <span
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 9,
                  padding: '1px 5px',
                  borderRadius: 999,
                  background: 'rgba(88, 166, 255, 0.18)',
                  color: 'rgb(121, 192, 255)',
                  letterSpacing: '0.08em',
                }}
              >
                SHIELD
              </span>
            )}
          </div>
          {/* Smooth HP Bar + Damage-Lag Trail */}
          <div
            style={{
              position: 'relative',
              height: 5,
              marginTop: 6,
              background: 'rgba(255, 255, 255, 0.09)',
              borderRadius: 2,
              overflow: 'hidden',
            }}
          >
            <div
              data-testid="hp-damage-lag"
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: `${Math.min(100, lagHp)}%`,
                background: 'rgba(248, 81, 73, 0.78)',
                transition: 'width 0.55s cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            />
            <div
              style={{
                position: 'relative',
                height: '100%',
                width: `${Math.min(100, hp)}%`,
                background: hpBarColor,
                transition: 'width 0.08s linear',
              }}
            />
          </div>
        </div>

        {/* Kevlar / Helmet Block */}
        <div
          style={{
            paddingLeft: 12,
            borderLeft: `1px solid ${BORDER}`,
            minWidth: 74,
            opacity: armour > 0 ? 1 : 0.36,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <ArmorShieldIcon helmet={hasHelmet && armour > 0} />
            <span
              style={{
                fontFamily: FONT_MONO,
                fontSize: 21,
                fontWeight: 800,
                lineHeight: 1,
                color: armour > 0 ? 'rgb(121, 192, 255)' : 'rgba(255, 255, 255, 0.5)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {armour}
            </span>
          </div>
          <div
            style={{
              fontFamily: FONT_MONO,
              fontSize: 9,
              letterSpacing: '0.1em',
              color: hasHelmet && armour > 0 ? 'rgb(121, 192, 255)' : 'rgba(255, 255, 255, 0.45)',
              marginTop: 4,
            }}
          >
            {armour <= 0 ? 'NO VEST' : hasHelmet ? 'KEVLAR+HELM' : 'KEVLAR'}
          </div>
        </div>
      </div>

      {/* Compact Movement Skill Pill (preserves chain-jump / shoot-jump velocity feedback) */}
      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          alignSelf: 'flex-start',
          gap: 6,
          padding: '2px 8px',
          borderRadius: 999,
          background: 'rgba(22, 24, 29, 0.72)',
          border: `1px solid ${bhopBoosted ? 'rgba(126, 231, 135, 0.42)' : BORDER}`,
          fontFamily: FONT_MONO,
          fontSize: 11,
          color: bhopBoosted ? 'rgb(126, 231, 135)' : 'rgba(255, 255, 255, 0.62)',
        }}
      >
        <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
          {speed.toFixed(1)}
        </span>
        <span style={{ opacity: 0.48 }}>c/s</span>
        {bhopBoosted && (
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: 'rgb(126, 231, 135)',
              letterSpacing: '0.08em',
            }}
          >
            · BOOST
          </span>
        )}
        {frozen && (
          <span style={{ fontSize: 9, fontWeight: 700, color: 'rgb(121, 192, 255)' }}>· FREEZE</span>
        )}
        {crouch > 0.5 && (
          <span style={{ fontSize: 9, fontWeight: 700, color: 'rgb(165, 214, 255)' }}>· CROUCH</span>
        )}
        {!onGround && !frozen && (
          <span style={{ fontSize: 9, opacity: 0.65 }}>· AIR</span>
        )}
        {jumpPeak && (
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: 'rgb(121, 192, 255)',
              letterSpacing: '0.06em',
            }}
          >
            · PEAK {jumpPeak.speed.toFixed(1)}
            {jumpPeak.gain >= 2.0 ? ` +${jumpPeak.gain.toFixed(1)}h` : ''}
          </span>
        )}
      </div>
    </div>
  );
}

function ArmorShieldIcon({ helmet }: { helmet: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="rgb(88, 166, 255)"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <path
        d="M8 1.5L2.5 3.8v4.1c0 3.5 2.4 5.8 5.5 6.8 3.1-1 5.5-3.3 5.5-6.8V3.8L8 1.5z"
        fill="rgba(88, 166, 255, 0.22)"
      />
      {helmet && (
        <path
          d="M5.2 6.8a2.8 2.8 0 0 1 5.6 0v1.1H5.2V6.8z"
          fill="rgb(121, 192, 255)"
          stroke="none"
        />
      )}
    </svg>
  );
}

// ---- Bottom-Right Active Weapon, Magazine Strip & CS Equipment Stack ----

export interface WeaponDockHudProps {
  you: SelfState | null;
  weapon: WeaponSpec | undefined;
  weapons: WeaponSpec[];
  skin?: WeaponSkin | null;
  tacticals: TacticalSpec[];
  nadeCounts: Readonly<Record<string, number>>;
  nadeEquipped: boolean;
  selectedNade: number;
  roundKillCount: number;
}

export function WeaponDockHud({
  you,
  weapon,
  weapons,
  skin,
  tacticals,
  nadeCounts,
  nadeEquipped,
  selectedNade,
  roundKillCount,
}: WeaponDockHudProps) {
  if (!you || !weapon) return null;

  const held = you.held ?? null;
  const slots = you.slots;
  const holdsSlot = (idx: number | undefined): idx is number =>
    idx !== undefined && idx >= 0 && (held === null || held.includes(idx));

  const primarySpec = holdsSlot(slots?.primary) ? weapons[slots!.primary] : undefined;
  const secondarySpec = holdsSlot(slots?.secondary) ? weapons[slots!.secondary] : undefined;
  const meleeSpec = holdsSlot(slots?.melee) ? weapons[slots!.melee] : weapons[0];

  const isReloading = you.reloading;
  const reloadTotal = (weapon.reloadTime || 2.0) * (you.reloadingEmpty ? 1.25 : 1.0);
  const reloadPct = isReloading
    ? Math.max(0, Math.min(1, 1 - (you.reloadIn ?? 0) / Math.max(0.1, reloadTotal)))
    : 0;

  const maxPips = Math.min(30, Math.max(0, weapon.mag));
  const filledPips =
    weapon.mag > 0 ? Math.round((Math.max(0, you.ammo) / weapon.mag) * maxPips) : 0;
  const lowAmmo = weapon.mag > 0 && you.ammo <= Math.max(3, Math.ceil(weapon.mag * 0.25));

  return (
    <div
      data-testid="weapon-dock-hud"
      style={{
        position: 'absolute',
        right: 16,
        bottom: 16,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 6,
        pointerEvents: 'none',
        zIndex: 12,
        fontFamily: FONT_UI,
      }}
    >
      {/* Round Multi-Kill Tally Pips (replaces center-screen Crossfire skulls) */}
      {roundKillCount > 0 && (
        <div
          data-testid="round-kill-tally"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '2px 8px',
            borderRadius: 999,
            background: 'rgba(22, 24, 29, 0.85)',
            border: `1px solid ${roundKillCount >= 5 ? 'rgba(251, 191, 36, 0.55)' : BORDER}`,
          }}
        >
          {Array.from({ length: Math.min(5, roundKillCount) }).map((_, i) => (
            <span
              key={i}
              style={{
                color: roundKillCount >= 5 ? 'rgb(251, 191, 36)' : 'rgb(248, 81, 73)',
                fontSize: 11,
                lineHeight: 1,
              }}
            >
              ◆
            </span>
          ))}
          <span
            style={{
              fontFamily: FONT_MONO,
              fontSize: 10,
              fontWeight: 700,
              color: roundKillCount >= 5 ? 'rgb(251, 191, 36)' : 'var(--text)',
              letterSpacing: '0.08em',
              marginLeft: 2,
            }}
          >
            {roundKillCount >= 5 ? 'ACE' : `${roundKillCount}K`}
          </span>
        </div>
      )}

      {/* Vertical CS Equipment Slot Stack */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
        {primarySpec && (
          <SlotRow
            keyNum="1"
            label={primarySpec.name}
            active={!nadeEquipped && you.weapon === slots?.primary}
          />
        )}
        {secondarySpec && (
          <SlotRow
            keyNum="2"
            label={secondarySpec.name}
            active={!nadeEquipped && you.weapon === slots?.secondary}
          />
        )}
        {meleeSpec && (
          <SlotRow
            keyNum="3"
            label={meleeSpec.name}
            active={!nadeEquipped && you.weapon === (slots?.melee ?? 0)}
          />
        )}
        {/* Carried Grenades (keys 6..9) */}
        {tacticals.some((t) => (nadeCounts[t.id] ?? 0) > 0) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {tacticals.map((t, idx) => {
              const count = nadeCounts[t.id] ?? 0;
              if (count <= 0) return null;
              const active = nadeEquipped && selectedNade === idx;
              return (
                <span
                  key={t.id}
                  style={{
                    padding: '2px 7px',
                    borderRadius: 4,
                    background: active ? 'rgba(88, 166, 255, 0.22)' : 'rgba(22, 24, 29, 0.78)',
                    border: `1px solid ${active ? 'rgb(88, 166, 255)' : BORDER}`,
                    fontFamily: FONT_MONO,
                    fontSize: 10,
                    fontWeight: 700,
                    color: active ? 'rgb(255, 255, 255)' : 'rgba(255, 255, 255, 0.72)',
                    letterSpacing: '0.08em',
                  }}
                >
                  {idx + 6} {t.id.toUpperCase()}
                </span>
              );
            })}
          </div>
        )}
        {/* Objective Gear Badges (C4 / Defusal Kit) */}
        {(you.mode?.carrying || you.mode?.hasKit) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {you.mode?.carrying && (
              <span
                style={{
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'rgba(245, 158, 11, 0.18)',
                  border: '1px solid rgba(245, 158, 11, 0.45)',
                  fontFamily: FONT_MONO,
                  fontSize: 10,
                  fontWeight: 700,
                  color: 'rgb(251, 191, 36)',
                  letterSpacing: '0.1em',
                }}
              >
                C4 EXPLOSIVE
              </span>
            )}
            {you.mode?.hasKit && (
              <span
                style={{
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'rgba(56, 189, 248, 0.16)',
                  border: '1px solid rgba(56, 189, 248, 0.42)',
                  fontFamily: FONT_MONO,
                  fontSize: 10,
                  fontWeight: 700,
                  color: 'rgb(56, 189, 248)',
                  letterSpacing: '0.1em',
                }}
              >
                DEFUSE KIT
              </span>
            )}
          </div>
        )}
      </div>

      {/* Main Active Weapon Card */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '8px 14px',
          minWidth: 238,
          background: SURFACE,
          border: `1px solid ${lowAmmo ? 'rgba(248, 81, 73, 0.45)' : BORDER}`,
          boxShadow: INSET_SHADOW,
          clipPath: 'polygon(10px 0, 100% 0, 100% 100%, 0 100%, 0 10px)',
        }}
      >
        {/* Weapon Silhouette */}
        <div style={{ width: 84, height: 36, opacity: 0.92, flexShrink: 0 }}>
          <WeaponSilhouette
            weaponId={visualId(weapon)}
            baseColor={skin?.baseColor ?? '#6E7681'}
            accentColor={skin?.accentColor ?? '#C9D1D9'}
            patternType={skin?.patternType ?? 'solid'}
            patternSeed={skin?.patternSeed ?? 100}
            floatValue={skin?.floatValue ?? 0.08}
          />
        </div>

        {/* Name, Ammo Digits & Magazine Strip */}
        <div style={{ flex: 1, textAlign: 'right' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 6,
            }}
          >
            {weapon.suppressed && (
              <span
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 9,
                  fontWeight: 700,
                  padding: '1px 5px',
                  borderRadius: 999,
                  background: 'rgba(121, 192, 255, 0.16)',
                  color: 'rgb(121, 192, 255)',
                  letterSpacing: '0.08em',
                }}
              >
                SILENCED
              </span>
            )}
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'rgba(255, 255, 255, 0.68)',
                textTransform: 'uppercase',
              }}
            >
              {skin?.name ? `${weapon.name} · ${skin.name}` : weapon.name}
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
              marginTop: 2,
            }}
          >
            {isReloading && (
              <ReloadDial progress={reloadPct} />
            )}
            <div style={{ fontFamily: FONT_MONO, fontVariantNumeric: 'tabular-nums' }}>
              <span
                style={{
                  fontSize: 27,
                  fontWeight: 800,
                  lineHeight: 1,
                  color: lowAmmo ? 'rgb(248, 81, 73)' : 'rgb(255, 255, 255)',
                }}
              >
                {weapon.mag > 0 ? you.ammo : '—'}
              </span>
              {weapon.mag > 0 && (
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'rgba(255, 255, 255, 0.45)',
                    marginLeft: 5,
                  }}
                >
                  / {you.reserve < 0 ? '∞' : you.reserve}
                </span>
              )}
            </div>
          </div>

          {/* Per-Round Magazine Bullet Strip */}
          {maxPips > 0 && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 2,
                marginTop: 5,
              }}
            >
              {Array.from({ length: maxPips }).map((_, i) => {
                const lit = i < filledPips;
                return (
                  <span
                    key={i}
                    style={{
                      width: maxPips > 20 ? 2 : 3,
                      height: 6,
                      borderRadius: 1,
                      background: !lit
                        ? 'rgba(255, 255, 255, 0.12)'
                        : lowAmmo
                          ? 'rgb(248, 81, 73)'
                          : 'var(--text)',
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SlotRow({
  keyNum,
  label,
  active,
}: {
  keyNum: string;
  label: string;
  active: boolean;
}) {
  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 7,
        padding: '2px 8px',
        borderRadius: 4,
        background: active ? 'rgba(22, 24, 29, 0.92)' : 'rgba(22, 24, 29, 0.55)',
        border: `1px solid ${active ? 'rgba(88, 166, 255, 0.5)' : 'rgba(38, 41, 52, 0.7)'}`,
        opacity: active ? 1 : 0.64,
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: active ? 700 : 500,
          color: active ? 'rgb(255, 255, 255)' : 'rgba(255, 255, 255, 0.75)',
          letterSpacing: '0.05em',
        }}
      >
        {label}
      </span>
      <span
        style={{
          fontFamily: FONT_MONO,
          fontSize: 10,
          fontWeight: 700,
          color: active ? 'rgb(121, 192, 255)' : 'rgba(255, 255, 255, 0.45)',
        }}
      >
        {keyNum}
      </span>
    </div>
  );
}

function ReloadDial({ progress }: { progress: number }) {
  const r = 8;
  const c = 2 * Math.PI * r;
  const dash = c * Math.max(0, Math.min(1, progress));
  return (
    <svg width="20" height="20" viewBox="0 0 22 22" aria-label="Reloading">
      <circle
        cx="11"
        cy="11"
        r={r}
        fill="none"
        stroke="rgba(255, 255, 255, 0.16)"
        strokeWidth="2.4"
      />
      <circle
        cx="11"
        cy="11"
        r={r}
        fill="none"
        stroke="rgb(251, 191, 36)"
        strokeWidth="2.4"
        strokeDasharray={`${dash.toFixed(2)} ${c.toFixed(2)}`}
        transform="rotate(-90 11 11)"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ---- Crisp 4-Tick CS Hit / Dink / Kill Crosshair Marker ----

export function HitConfirmReticle({
  hit,
  dink,
  killed,
}: {
  hit: boolean;
  dink: boolean;
  killed: boolean;
}) {
  if (!hit && !killed) return null;
  const color = killed ? 'rgb(248, 81, 73)' : dink ? 'rgb(251, 191, 36)' : 'rgb(255, 255, 255)';
  const len = killed ? 8 : dink ? 7 : 5;
  const gap = dink || killed ? 7 : 6;
  return (
    <svg
      data-testid="hit-confirm-reticle"
      width="44"
      height="44"
      viewBox="-22 -22 44 44"
      style={{
        position: 'absolute',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'none',
        zIndex: 13,
        filter: dink || killed ? `drop-shadow(0 0 4px ${color})` : undefined,
      }}
    >
      {[
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ].map(([sx, sy], i) => (
        <line
          key={i}
          x1={sx * gap}
          y1={sy * gap}
          x2={sx * (gap + len)}
          y2={sy * (gap + len)}
          stroke={color}
          strokeWidth={dink || killed ? 2.1 : 1.6}
          strokeLinecap="round"
        />
      ))}
    </svg>
  );
}

/**
 * Counter-Strike post-death combat damage breakdown (`84 in 3 hits given / 112 in 1 hit taken`).
 * Only rendered when dead so live enemy health is never leaked mid-fight.
 */
export function CombatBreakdownCard({
  combat,
  alive,
}: {
  combat: SelfState['combat'];
  alive: boolean;
}) {
  if (alive || !combat || (combat.given.length === 0 && combat.taken.length === 0)) {
    return null;
  }
  return (
    <div
      data-testid="combat-breakdown"
      style={{
        position: 'absolute',
        left: 16,
        bottom: 92,
        minWidth: 260,
        maxWidth: 340,
        padding: '8px 12px',
        borderRadius: 6,
        background: SURFACE,
        border: `1px solid ${BORDER}`,
        boxShadow: INSET_SHADOW,
        fontFamily: FONT_MONO,
        fontSize: 11,
        pointerEvents: 'none',
        zIndex: 15,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      {combat.given.length > 0 && (
        <div>
          <div
            style={{
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: '0.14em',
              color: 'rgb(126, 231, 135)',
              marginBottom: 3,
            }}
          >
            DAMAGE GIVEN
          </div>
          {combat.given.map((row) => (
            <div
              key={`g-${row.name}`}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 10,
                color: 'rgba(255, 255, 255, 0.88)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {row.name}
              </span>
              <span style={{ color: 'rgb(126, 231, 135)', whiteSpace: 'nowrap' }}>
                {row.damage} in {row.hits}
                {row.head > 0 ? ` (${row.head} HS)` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {combat.taken.length > 0 && (
        <div
          style={
            combat.given.length > 0
              ? { borderTop: `1px solid ${BORDER}`, paddingTop: 5 }
              : undefined
          }
        >
          <div
            style={{
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: '0.14em',
              color: 'rgb(248, 81, 73)',
              marginBottom: 3,
            }}
          >
            DAMAGE TAKEN
          </div>
          {combat.taken.map((row) => (
            <div
              key={`t-${row.name}`}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 10,
                color: 'rgba(255, 255, 255, 0.88)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {row.name}
              </span>
              <span style={{ color: 'rgb(248, 81, 73)', whiteSpace: 'nowrap' }}>
                {row.damage} in {row.hits}
                {row.head > 0 ? ` (${row.head} HS)` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
