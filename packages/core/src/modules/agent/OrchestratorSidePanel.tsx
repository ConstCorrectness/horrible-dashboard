/**
 * Persistent right-hand Orchestrator Agent side panel for the standalone
 * Horrible Interp IDE.
 *
 * Defaults to the full `main` Orchestrator (all tools, delegation, browser use,
 * notebook/code, and interpretability groups) while letting the user switch to
 * any built-in specialist (`interp`, `trainer`, `researcher`, `ml-expert`, `coder`)
 * in place without losing transcripts.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';

import {
  registerInterpDockAskHandler,
  setInterpDockState,
  useInterpDock,
} from '../../interp-dock';
import { revealSection } from '../../layout/controller';
import { registry } from '../../registry';
import { getAgentRoster, type RosterAgent } from './api';
import { ChatWidget } from './ChatWidget';
import { sendInChat } from './openSession';

const FALLBACK_ROSTER: RosterAgent[] = [
  {
    id: 'main',
    name: 'Orchestrator',
    description: 'Full orchestrator with layout, code, browser, and interpretability tools.',
    tool_groups: null,
    default_mode: 'ask',
  },
  {
    id: 'interp',
    name: 'Interpretability guide',
    description: 'Model architecture, activations, SAEs, steering, and lens specialist.',
    tool_groups: ['interp', 'lens', 'llamacpp'],
    default_mode: 'ask',
  },
];

export function OrchestratorSidePanel() {
  const dock = useInterpDock();
  const [roster, setRoster] = useState<RosterAgent[]>(FALLBACK_ROSTER);
  const activeRef = useRef(dock.activeAgentId);
  activeRef.current = dock.activeAgentId;

  useEffect(() => {
    let alive = true;
    void getAgentRoster()
      .then((list) => {
        if (alive && list.length > 0) setRoster(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    registerInterpDockAskHandler((prompt) => {
      setInterpDockState({ open: true });
      sendInChat(prompt, { agentId: activeRef.current || 'main', open: false });
    });
    return () => {
      registerInterpDockAskHandler(null);
    };
  }, []);

  const current = roster.find((a) => a.id === dock.activeAgentId) ?? roster[0];

  return (
    <aside style={styles.root} aria-label="Orchestrator agent side panel">
      <div style={styles.header}>
        <span style={styles.badge}>Agent</span>
        <select
          aria-label="Active agent persona"
          value={dock.activeAgentId}
          style={styles.select}
          title={current?.description}
          onChange={(e) => setInterpDockState({ activeAgentId: e.target.value })}
        >
          {roster.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </select>

        <span style={{ flex: 1 }} />

        <button
          type="button"
          className="interp-dock-btn"
          style={styles.iconBtn}
          title="Open Browser Use panel"
          onClick={() => registry.openPanel('browser.view')}
        >
          Browser
        </button>
        <button
          type="button"
          className="interp-dock-btn"
          style={styles.iconBtn}
          title="Inspect agent turns & wire prompts"
          onClick={() => revealSection('runs', 'interpretability.suite')}
        >
          Turns
        </button>
      </div>

      <div style={styles.body}>
        <ChatWidget key={dock.activeAgentId} agentId={dock.activeAgentId} />
      </div>
    </aside>
  );
}

const styles = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    background: 'var(--bg-raised)',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    height: 38,
    padding: '0 10px',
    borderBottom: '1px solid var(--border)',
    background: 'var(--bg-secondary)',
    flex: 'none',
  },
  badge: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.1em',
    color: 'var(--accent)',
    flex: 'none',
  },
  select: {
    maxWidth: 180,
    padding: '0 0.5rem',
  },
  iconBtn: {
    height: 24,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: 'var(--bg-primary)',
    color: 'var(--text-secondary)',
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    cursor: 'pointer',
    flex: 'none',
  },
  body: {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  },
} satisfies Record<string, CSSProperties>;
