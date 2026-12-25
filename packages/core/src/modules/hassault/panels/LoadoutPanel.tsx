/**
 * What you carry, and the aim range's controls: the two pickers the pause menu
 * needs as much as the main menu does.
 *
 * Renders interactive clickable weapon-icon cards (`WeaponSilhouette`) for
 * each team's Primary & Secondary slots instead of `<select>` dropdowns, while
 * keeping the same `LoadoutSideRow` / `LoadoutPanel` / `RangePanel` props.
 */
import { useState, type ReactNode } from 'react';

import type { WeaponSpec } from '../api';
import { SIDES, type Side } from '../cosmetics';
import { DEFAULT_LOADOUT, weaponsInSlot, type LoadoutChoice, type Loadouts } from '../loadout';
import { styles as panel } from '../menu-panels';
import type { DrillStatus } from '../training';
import type { DrillSummary } from '../training-drill';
import { WeaponSilhouette } from './WeaponSilhouettes';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const SLOTS = ['primary', 'secondary'] as const;
type LoadoutSlot = (typeof SLOTS)[number];

function sideColors(side?: Side): { base: string; accent: string; chip: string } {
  if (side === 't') return { base: '#57432a', accent: '#f59e0b', chip: 'rgba(245,158,11,0.16)' };
  if (side === 'ct') return { base: '#2c4157', accent: '#38bdf8', chip: 'rgba(56,189,248,0.16)' };
  return { base: '#334155', accent: '#60a5fa', chip: 'rgba(96,165,250,0.16)' };
}

function resolveSpec(
  offered: WeaponSpec[],
  slot: LoadoutSlot,
  wanted: string | undefined,
): WeaponSpec | undefined {
  if (wanted) {
    const match = offered.find((w) => w.id === wanted);
    if (match) return match;
  }
  return offered.find((w) => w.id === DEFAULT_LOADOUT[slot]) ?? offered[0];
}

function WeaponIconButton({
  spec,
  slot,
  side,
  label,
  open,
  onClick,
}: {
  spec: WeaponSpec | undefined;
  slot: LoadoutSlot;
  side?: Side;
  label: string;
  open: boolean;
  onClick: () => void;
}) {
  const colors = sideColors(side);
  const iconId = spec?.id ?? spec?.model ?? (slot === 'primary' ? 'assault' : 'pistol');
  return (
    <button
      type="button"
      className="loadout-slot-card"
      aria-label={label}
      aria-expanded={open}
      onClick={onClick}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: '0.2rem',
        width: 148,
        padding: '0.38rem 0.55rem',
        borderRadius: 6,
        background: open ? '#1e2433' : '#16181D',
        border: open ? `1px solid ${colors.accent}` : '1px solid #262934',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)',
        color: '#f1f5f9',
        cursor: 'pointer',
        textAlign: 'left',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontFamily: MONO, fontSize: '0.62rem' }}>
        <span style={{ color: colors.accent, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
          {slot}
        </span>
        <span style={{ color: 'var(--text-dim, #94a3b8)' }}>{open ? 'Close ▲' : 'Swap ▾'}</span>
      </div>
      <div style={{ height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <WeaponSilhouette
          weaponId={iconId}
          baseColor={colors.base}
          accentColor={colors.accent}
          patternType="anodized"
          patternSeed={iconId.length * 17}
          floatValue={0.04}
          style={{ filter: 'none' }}
        />
      </div>
      <div
        style={{
          fontSize: '0.74rem',
          fontWeight: 600,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {spec?.name ?? DEFAULT_LOADOUT[slot]}
      </div>
    </button>
  );
}

function WeaponPickerTray({
  offered,
  slot,
  side,
  selectedId,
  onPick,
}: {
  offered: WeaponSpec[];
  slot: LoadoutSlot;
  side?: Side;
  selectedId: string | undefined;
  onPick: (id: string) => void;
}) {
  const colors = sideColors(side);
  return (
    <div
      role="listbox"
      aria-label={`${side ? side.toUpperCase() : 'Range'} ${slot} choices`}
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(136px, 1fr))',
        gap: '0.45rem',
        padding: '0.55rem',
        background: '#11141a',
        border: '1px solid #262934',
        borderRadius: 6,
      }}
    >
      {offered.map((w) => {
        const active = w.id === selectedId;
        return (
          <button
            key={w.id}
            type="button"
            className="loadout-pick-card"
            role="option"
            aria-selected={active}
            onClick={() => onPick(w.id)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'stretch',
              gap: '0.25rem',
              padding: '0.45rem 0.55rem',
              borderRadius: 5,
              background: active ? 'rgba(59, 130, 246, 0.14)' : '#16181D',
              border: active ? `1px solid ${colors.accent}` : '1px solid #262934',
              color: '#f1f5f9',
              cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontFamily: MONO, fontSize: '0.6rem' }}>
              <span style={{ color: 'var(--text-dim, #94a3b8)' }}>
                {w.damage} DMG · {w.rpm} RPM
              </span>
              {active && <span style={{ color: colors.accent, fontWeight: 700 }}>ACTIVE</span>}
            </div>
            <div style={{ height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <WeaponSilhouette
                weaponId={w.id}
                baseColor={colors.base}
                accentColor={colors.accent}
                patternType="anodized"
                patternSeed={w.id.length * 19}
                floatValue={0.04}
                style={{ filter: 'none' }}
              />
            </div>
            <div style={{ fontSize: '0.73rem', fontWeight: active ? 700 : 500 }}>{w.name}</div>
          </button>
        );
      })}
    </div>
  );
}

/** One side's clickable primary and secondary gun-icon slots, plus optional controls. */
export function LoadoutSideRow({
  side,
  weapons,
  loadouts,
  onLoadouts,
  children,
}: {
  side: Side;
  weapons: WeaponSpec[];
  loadouts: Loadouts | null;
  onLoadouts: (next: Loadouts) => void;
  children?: ReactNode;
}) {
  const [openSlot, setOpenSlot] = useState<LoadoutSlot | null>(null);
  const chosen = loadouts?.[side];

  return (
    <div style={{ ...panel.row, flexDirection: 'column', alignItems: 'stretch', gap: '0.55rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.6rem', flexWrap: 'wrap' }}>
        <div style={panel.rowMain}>
          <span>{side === 't' ? 'Loadout · T (ARC)' : 'Loadout · CT (HALON)'}</span>
          <span style={panel.dim}>Click Primary or Secondary to swap weapon.</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
          {SLOTS.map((slot) => {
            const offered = weaponsInSlot(weapons, slot, side);
            const active = resolveSpec(offered, slot, chosen?.[slot]);
            return (
              <WeaponIconButton
                key={slot}
                spec={active}
                slot={slot}
                side={side}
                label={`${side.toUpperCase()} ${slot} weapon`}
                open={openSlot === slot}
                onClick={() => setOpenSlot((cur) => (cur === slot ? null : slot))}
              />
            );
          })}
          {children}
        </div>
      </div>
      {openSlot && (
        <WeaponPickerTray
          offered={weaponsInSlot(weapons, openSlot, side)}
          slot={openSlot}
          side={side}
          selectedId={resolveSpec(weaponsInSlot(weapons, openSlot, side), openSlot, chosen?.[openSlot])?.id}
          onPick={(id) => {
            onLoadouts({ ...loadouts, [side]: { ...chosen, [openSlot]: id } });
            setOpenSlot(null);
          }}
        />
      )}
    </div>
  );
}

/** The pause menu's Loadout tab. */
export function LoadoutPanel(props: {
  weapons: WeaponSpec[];
  loadouts: Loadouts | null;
  onLoadouts: (next: Loadouts) => void;
}) {
  if (!props.weapons.some((w) => w.slot)) {
    return <div style={panel.dim}>The server has not sent its weapons yet.</div>;
  }
  return (
    <div style={panel.rows}>
      <div style={panel.notice}>
        Applies at your next spawn, in every mode without a buy menu. Arenas hand everyone the same
        guns.
      </div>
      {SIDES.map((side) => (
        <LoadoutSideRow
          key={side}
          side={side}
          weapons={props.weapons}
          loadouts={props.loadouts}
          onLoadouts={props.onLoadouts}
        />
      ))}
    </div>
  );
}

export interface RangePanelProps {
  /** The drills this map offers (`drills.py`): moving targets, scored runs. */
  drills: DrillSummary[];
  /** The drill Start begins; `''` is free practice. */
  drill: string;
  onDrill: (id: string) => void;
  /** The running or last-run drill, if any. */
  status: DrillStatus | null;
  weapons: WeaponSpec[];
  /** The range's own guns. It has no sides, so every gun is on offer. */
  gun: LoadoutChoice;
  onGun: (next: LoadoutChoice) => void;
  /** Start `drill` from its countdown (or free practice, for `''`). */
  onStart: () => void;
  /** Stop any drill and go back to the free range. */
  onFree: () => void;
}

/**
 * The pause menu's Range tab: pick a drill and a gun, then Start. Restart is
 * Start again on the drill that is running — a fresh countdown and a clean
 * score — so it is the same button, named for what it will do.
 */
export function RangePanel(props: RangePanelProps) {
  const [openSlot, setOpenSlot] = useState<LoadoutSlot | null>(null);
  const running = props.status !== null && props.status.phase !== 'done';
  const selected = props.drills.find((d) => d.id === props.drill);
  const restart = running && props.status?.id === props.drill;
  return (
    <div style={panel.rows}>
      <div style={panel.row}>
        <div style={panel.rowMain}>
          <span>Drill</span>
          <span style={panel.dim}>
            {selected
              ? selected.description
              : 'Still dummies on the spawn points. No clock, no score.'}
          </span>
        </div>
        <select
          value={props.drill}
          onChange={(e) => props.onDrill(e.target.value)}
          aria-label="Drill"
          style={{ width: 180, padding: '0 0.4rem' }}
        >
          <option value="">Free practice</option>
          {props.drills.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </div>

      <div style={{ ...panel.row, flexDirection: 'column', alignItems: 'stretch', gap: '0.55rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.6rem', flexWrap: 'wrap' }}>
          <div style={panel.rowMain}>
            <span>Gun</span>
            <span style={panel.dim}>Swaps at once. A run in progress keeps its clock.</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
            {SLOTS.map((slot) => {
              const offered = weaponsInSlot(props.weapons, slot);
              const active = resolveSpec(offered, slot, props.gun[slot]);
              return (
                <WeaponIconButton
                  key={slot}
                  spec={active}
                  slot={slot}
                  label={`Range ${slot} weapon`}
                  open={openSlot === slot}
                  onClick={() => setOpenSlot((cur) => (cur === slot ? null : slot))}
                />
              );
            })}
          </div>
        </div>
        {openSlot && (
          <WeaponPickerTray
            offered={weaponsInSlot(props.weapons, openSlot)}
            slot={openSlot}
            selectedId={resolveSpec(weaponsInSlot(props.weapons, openSlot), openSlot, props.gun[openSlot])?.id}
            onPick={(id) => {
              props.onGun({ ...props.gun, [openSlot]: id });
              setOpenSlot(null);
            }}
          />
        )}
      </div>

      <div style={{ ...panel.row, borderBottom: 'none', paddingTop: '0.7rem' }}>
        <div style={panel.rowMain}>
          {props.status && (
            <span style={{ fontFamily: MONO, fontSize: '0.74rem', color: 'var(--text-dim)' }}>
              {props.status.name} · {props.status.phase}
              {running ? ` · ${Math.ceil(props.status.remaining)}s` : ''}
            </span>
          )}
        </div>
        {running && <button onClick={props.onFree}>Stop</button>}
        <button
          onClick={props.onStart}
          style={{
            background: 'var(--accent)',
            color: 'var(--bg)',
            fontWeight: 700,
            letterSpacing: '0.14em',
            textTransform: 'uppercase',
          }}
        >
          {restart ? 'Restart' : 'Start'}
        </button>
      </div>
    </div>
  );
}
