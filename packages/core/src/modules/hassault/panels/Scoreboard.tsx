/**
 * Counter-Strike Split Scoreboard (Tab overlay) in Kombai dark-slate styling.
 *
 * - Split HALON (CT / Team 1) and ARC (T / Team 0) tables in team modes, or a
 *   unified FFA table in Deathmatch / Aim / AWP.
 * - Teammate-only economy & equipment visibility: reads `$money`, `KIT`, and
 *   `HELM` strictly from `mine.teammates` (per-recipient private state) and C4
 *   from `state.bomb.carrier` (for allies), NEVER exposing opponent purses or kits.
 * - Displays team loss-bonus streak pips ($1400 → $3400) from `state.lossStreak`.
 */
import type { ModeInfo, ModeSelf, ModeShared, PlayerRow } from '../net';

/** The roster fields a HUD reads; satisfied by both `PlayerRow` and `MatchPeer`. */
type PeerRow = Pick<PlayerRow, 'id' | 'name' | 'team' | 'alive' | 'hp' | 'kills' | 'deaths' | 'rtt' | 'bot'> & {
  assists?: number;
};

const SURFACE = 'rgba(22, 24, 29, 0.94)';
const BORDER = 'var(--border)';
const FONT_UI = 'var(--font-sans, "Geist", "Inter", system-ui, sans-serif)';
const FONT_MONO = 'var(--font-mono, "Geist Mono", "JetBrains Mono", ui-monospace, monospace)';

const TEAM_ARC = 'rgb(229, 169, 59)';
const TEAM_HALON = 'rgb(88, 166, 255)';

export interface ScoreboardProps {
  mapName: string;
  mode: ModeInfo | null;
  state: ModeShared | null;
  mine: ModeSelf | null | undefined;
  scores: number[];
  peers: PeerRow[];
  selfId: string;
  hostId?: string;
}

export function Scoreboard({
  mapName,
  mode,
  state,
  mine,
  scores,
  peers,
  selfId,
  hostId,
}: ScoreboardProps) {
  const myTeam = peers.find((p) => p.id === selfId)?.team ?? 0;
  const hasTeams =
    mode?.teams !== false && mode?.id !== 'dm' && mode?.id !== 'aim' && mode?.id !== 'awp';
  const hasEconomy = mode?.id === 'defuse';
  const baseLoss = mode?.config?.lossReward ?? 1400;
  const streakStep = mode?.config?.lossStreakBonus ?? 500;

  const sortRows = (rows: PeerRow[]) =>
    [...rows].sort(
      (a, b) => b.kills - a.kills || (b.assists ?? 0) - (a.assists ?? 0) || a.deaths - b.deaths,
    );

  // Own team first, opposing team second.
  const teamOrder = myTeam === 1 ? [1, 0] : [0, 1];

  return (
    <div
      data-testid="tactical-scoreboard"
      style={{
        position: 'absolute',
        left: '50%',
        top: '11%',
        transform: 'translateX(-50%)',
        width: 'min(680px, calc(100% - 32px))',
        background: SURFACE,
        border: `1px solid ${BORDER}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.05), 0 18px 48px rgba(0, 0, 0, 0.65)',
        borderRadius: 8,
        padding: '12px 16px',
        pointerEvents: 'none',
        zIndex: 30,
        fontFamily: FONT_UI,
        color: 'var(--text)',
      }}
    >
      {/* Match Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingBottom: 10,
          marginBottom: 10,
          borderBottom: `1px solid ${BORDER}`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 13, fontWeight: 800, letterSpacing: '0.1em' }}>
            {(mode?.name || 'Deathmatch').toUpperCase()}
          </span>
          <span
            style={{
              fontFamily: FONT_MONO,
              fontSize: 11,
              padding: '2px 8px',
              borderRadius: 999,
              background: 'rgba(255, 255, 255, 0.06)',
              color: 'rgba(255, 255, 255, 0.72)',
            }}
          >
            {mapName}
          </span>
        </div>
        <div
          style={{
            fontFamily: FONT_MONO,
            fontSize: 11,
            color: 'rgba(255, 255, 255, 0.55)',
            letterSpacing: '0.08em',
          }}
        >
          {state?.round
            ? `ROUND ${state.round}${mode?.config?.roundsToWin ? ` · FIRST TO ${mode.config.roundsToWin}` : ''}`
            : `${peers.length} OPERATORS`}
        </div>
      </div>

      {hasTeams ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {teamOrder.map((team) => {
            const isAllyTeam = team === myTeam;
            const color = team === 1 ? TEAM_HALON : TEAM_ARC;
            const label = team === 1 ? 'HALON' : 'ARC';
            const attacking = state?.attackers !== undefined ? state.attackers === team : undefined;
            const streak = state?.lossStreak?.[team] ?? 0;
            const nextLossBonus = baseLoss + Math.min(4, streak) * streakStep;
            const rows = sortRows(peers.filter((p) => p.team === team));

            return (
              <div key={team}>
                {/* Team Strip */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '4px 8px',
                    borderRadius: 5,
                    background:
                      team === 1 ? 'rgba(88, 166, 255, 0.09)' : 'rgba(229, 169, 59, 0.09)',
                    borderLeft: `3px solid ${color}`,
                    marginBottom: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 800,
                        letterSpacing: '0.12em',
                        color,
                      }}
                    >
                      {label}
                    </span>
                    {attacking !== undefined && (
                      <span
                        style={{
                          fontFamily: FONT_MONO,
                          fontSize: 10,
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: 'rgba(255, 255, 255, 0.06)',
                          color: 'rgba(255, 255, 255, 0.72)',
                        }}
                      >
                        {attacking ? 'ATTACK (T)' : 'DEFEND (CT)'}
                      </span>
                    )}
                    {hasEconomy && state?.lossStreak && (
                      <span
                        title={`Next loss bonus: $${nextLossBonus}`}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          marginLeft: 4,
                          fontFamily: FONT_MONO,
                          fontSize: 10,
                          color: 'rgba(255, 255, 255, 0.55)',
                        }}
                      >
                        {[0, 1, 2, 3].map((pip) => (
                          <i
                            key={pip}
                            style={{
                              width: 5,
                              height: 5,
                              borderRadius: '50%',
                              background:
                                pip < streak ? color : 'rgba(255, 255, 255, 0.16)',
                            }}
                          />
                        ))}
                        <span style={{ marginLeft: 3 }}>${nextLossBonus}</span>
                      </span>
                    )}
                  </div>
                  <span
                    style={{
                      fontFamily: FONT_MONO,
                      fontSize: 16,
                      fontWeight: 800,
                      color: 'rgb(255, 255, 255)',
                    }}
                  >
                    {scores[team] ?? 0}
                  </span>
                </div>

                <TableRows
                  rows={rows}
                  selfId={selfId}
                  hostId={hostId}
                  color={color}
                  showEconomy={hasEconomy}
                  isAllyTeam={isAllyTeam}
                  mine={mine}
                  bombCarrierId={state?.bomb?.state === 'carried' ? state.bomb.carrier : ''}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <TableRows
          rows={sortRows(peers)}
          selfId={selfId}
          hostId={hostId}
          color="rgb(88, 166, 255)"
          showEconomy={false}
          isAllyTeam={false}
          mine={mine}
          bombCarrierId=""
        />
      )}
    </div>
  );
}

function TableRows({
  rows,
  selfId,
  hostId,
  color,
  showEconomy,
  isAllyTeam,
  mine,
  bombCarrierId,
}: {
  rows: PeerRow[];
  selfId: string;
  hostId?: string;
  color: string;
  showEconomy: boolean;
  isAllyTeam: boolean;
  mine: ModeSelf | null | undefined;
  bombCarrierId?: string;
}) {
  const gridTemplate = showEconomy
    ? '18px minmax(140px, 1fr) 84px 72px 36px 36px 36px 56px'
    : '18px minmax(160px, 1fr) 40px 40px 40px 58px';

  return (
    <div>
      {/* Column Header */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: gridTemplate,
          gap: 6,
          padding: '2px 8px 4px',
          fontFamily: FONT_MONO,
          fontSize: 10,
          letterSpacing: '0.1em',
          color: 'rgba(255, 255, 255, 0.42)',
        }}
      >
        <span />
        <span>OPERATOR</span>
        {showEconomy && <span style={{ textAlign: 'right' }}>GEAR</span>}
        {showEconomy && <span style={{ textAlign: 'right' }}>CASH</span>}
        <span style={{ textAlign: 'right' }}>K</span>
        <span style={{ textAlign: 'right' }}>A</span>
        <span style={{ textAlign: 'right' }}>D</span>
        <span style={{ textAlign: 'right' }}>PING</span>
      </div>

      {rows.map((p) => {
        const isSelf = p.id === selfId;
        const allyInfo = isAllyTeam ? mine?.teammates?.[p.id] : undefined;
        const money =
          isAllyTeam && allyInfo
            ? `$${allyInfo.money.toLocaleString('en-US')}`
            : isSelf && mine?.money !== undefined
              ? `$${mine.money.toLocaleString('en-US')}`
              : '—';
        const hasC4 = isAllyTeam && bombCarrierId === p.id;
        const hasKit = isAllyTeam && (allyInfo?.hasKit || (isSelf && mine?.hasKit));
        const hasHelmet = isAllyTeam && allyInfo?.helmet;
        const hasVest = isAllyTeam && (allyInfo?.armour ?? 0) > 0;

        return (
          <div
            key={p.id}
            style={{
              display: 'grid',
              gridTemplateColumns: gridTemplate,
              gap: 6,
              alignItems: 'center',
              padding: '4px 8px',
              borderRadius: 4,
              background: isSelf ? 'rgba(88, 166, 255, 0.12)' : 'transparent',
              opacity: p.alive ? 1 : 0.48,
              fontFamily: FONT_MONO,
              fontSize: 12,
            }}
          >
            <span style={{ color: p.alive ? color : 'rgba(255,255,255,0.3)', fontSize: 10 }}>
              {p.alive ? '●' : '✕'}
            </span>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                overflow: 'hidden',
                fontFamily: FONT_UI,
                fontWeight: isSelf ? 700 : 500,
              }}
            >
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {p.name}
              </span>
              {isSelf && (
                <span
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 9,
                    padding: '1px 5px',
                    borderRadius: 999,
                    background: 'rgba(88, 166, 255, 0.22)',
                    color: 'rgb(121, 192, 255)',
                  }}
                >
                  YOU
                </span>
              )}
              {p.bot && (
                <span
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 9,
                    padding: '1px 5px',
                    borderRadius: 999,
                    background: 'rgba(255, 255, 255, 0.08)',
                    color: 'rgba(255, 255, 255, 0.6)',
                  }}
                >
                  BOT
                </span>
              )}
              {hostId && p.id === hostId && !p.bot && (
                <span
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 9,
                    padding: '1px 5px',
                    borderRadius: 999,
                    background: 'rgba(229, 169, 59, 0.18)',
                    color: 'rgb(251, 191, 36)',
                  }}
                >
                  HOST
                </span>
              )}
            </div>

            {showEconomy && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'flex-end',
                  gap: 3,
                  fontSize: 9,
                  fontWeight: 700,
                }}
              >
                {hasC4 && <span style={{ color: 'rgb(251, 191, 36)' }}>C4</span>}
                {hasKit && <span style={{ color: 'rgb(56, 189, 248)' }}>KIT</span>}
                {hasHelmet ? (
                  <span style={{ color: 'rgb(121, 192, 255)' }}>H+V</span>
                ) : hasVest ? (
                  <span style={{ color: 'rgba(121, 192, 255, 0.7)' }}>V</span>
                ) : null}
              </div>
            )}

            {showEconomy && (
              <span
                data-testid={`cash-${p.id}`}
                style={{
                  textAlign: 'right',
                  color: isAllyTeam ? 'rgb(126, 231, 135)' : 'rgba(255, 255, 255, 0.25)',
                }}
              >
                {money}
              </span>
            )}

            <span style={{ textAlign: 'right', fontWeight: 700 }}>{p.kills}</span>
            <span style={{ textAlign: 'right', color: 'rgba(255, 255, 255, 0.65)' }}>
              {p.assists ?? 0}
            </span>
            <span style={{ textAlign: 'right', color: 'rgba(255, 255, 255, 0.65)' }}>
              {p.deaths}
            </span>
            <span
              style={{
                textAlign: 'right',
                fontSize: 11,
                color: p.bot ? 'rgba(255, 255, 255, 0.38)' : 'rgba(255, 255, 255, 0.62)',
              }}
            >
              {p.bot ? 'BOT' : `${Math.round(p.rtt)} ms`}
            </span>
          </div>
        );
      })}
    </div>
  );
}
