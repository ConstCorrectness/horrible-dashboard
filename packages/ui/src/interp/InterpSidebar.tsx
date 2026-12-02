import { useState, useSyncExternalStore } from 'react';
import {
  activeSectionOf,
  layoutStore,
  listPanes,
  NAMED_GLYPHS,
  openSuiteTab,
  registry,
  SUITE_SECTIONS,
  SUITE_VIEW,
  type SuiteSection,
} from '@horrible/core';

interface NavEntry {
  id: string;
  label: string;
  glyph: string;
  suiteSection?: SuiteSection;
  panelId?: string;
}

interface NavGroup {
  id: string;
  title: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  items: NavEntry[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'models',
    title: 'Models & Chat',
    items: [
      { id: 'home', label: 'Home & Playbooks', glyph: 'home', suiteSection: SUITE_SECTIONS.home },
      { id: 'chat', label: 'Chat & Arena', glyph: 'chat', suiteSection: SUITE_SECTIONS.chat },
      {
        id: 'playground',
        label: 'WebGPU Playground',
        glyph: 'playground',
        suiteSection: SUITE_SECTIONS.playground,
      },
      { id: 'hub', label: 'Model Hub (HF)', glyph: 'search', panelId: 'lab.hub' },
      {
        id: 'runtime',
        label: 'Local Server',
        glyph: 'runtime',
        suiteSection: SUITE_SECTIONS.runtime,
      },
    ],
  },
  {
    id: 'arch',
    title: 'Architecture & Pass',
    items: [
      { id: 'model', label: 'Model Explorer', glyph: 'cube', suiteSection: SUITE_SECTIONS.model },
      {
        id: 'attention',
        label: 'Attention Layout',
        glyph: 'attention',
        suiteSection: SUITE_SECTIONS.attention,
      },
      { id: 'traces', label: 'Traces', glyph: 'wave', suiteSection: SUITE_SECTIONS.traces },
      { id: 'stepper', label: 'Layer Stepper', glyph: 'step', suiteSection: SUITE_SECTIONS.stepper },
      { id: 'lens', label: 'Logit & J-Lens', glyph: 'lens', suiteSection: SUITE_SECTIONS.lens },
    ],
  },
  {
    id: 'mech',
    title: 'Mechanistic Lab',
    collapsible: true,
    defaultCollapsed: false,
    items: [
      {
        id: 'neurons',
        label: '3D Neurons',
        glyph: 'neuron',
        suiteSection: SUITE_SECTIONS.neurons,
      },
      { id: 'heads', label: 'Heads', glyph: 'heads', suiteSection: SUITE_SECTIONS.heads },
      {
        id: 'features',
        label: 'SAE Features',
        glyph: 'feature',
        suiteSection: SUITE_SECTIONS.features,
      },
      { id: 'steer', label: 'Steer', glyph: 'steer', suiteSection: SUITE_SECTIONS.steer },
      { id: 'axis', label: 'Assistant Axis', glyph: 'axis', suiteSection: SUITE_SECTIONS.axis },
      {
        id: 'graph',
        label: 'Attribution Graph',
        glyph: 'graph',
        suiteSection: SUITE_SECTIONS.graph,
      },
      {
        id: 'nla',
        label: 'Activation → Words',
        glyph: 'speech',
        suiteSection: SUITE_SECTIONS.nla,
      },
      {
        id: 'design',
        label: 'Model Designer',
        glyph: 'pencil',
        suiteSection: SUITE_SECTIONS.design,
      },
      {
        id: 'library',
        label: 'Artifact Library',
        glyph: 'library',
        suiteSection: SUITE_SECTIONS.library,
      },
    ],
  },
  {
    id: 'train',
    title: 'Train, Data & Eval',
    items: [
      { id: 'training', label: 'Fine-Tuning', glyph: 'runtime', panelId: 'training.notebook' },
      {
        id: 'localtrack',
        label: 'LocalTrack',
        glyph: 'timeline',
        panelId: 'localtrack.workspace',
      },
      { id: 'datasets', label: 'Datasets', glyph: 'layers', panelId: 'datasets.browser' },
      { id: 'evals', label: 'Evals', glyph: 'evals', suiteSection: SUITE_SECTIONS.evals },
      {
        id: 'runs',
        label: 'Runs & Turns',
        glyph: 'timeline',
        suiteSection: SUITE_SECTIONS.runs,
      },
      {
        id: 'context',
        label: 'Prompt Context',
        glyph: 'layers',
        suiteSection: SUITE_SECTIONS.context,
      },
    ],
  },
  {
    id: 'research',
    title: 'Notebooks, Code & Web',
    items: [
      { id: 'notebook', label: 'Notebooks', glyph: 'pencil', panelId: 'notebook.editor' },
      { id: 'editor', label: 'Code Editor', glyph: 'list', panelId: 'editor.buffer' },
      { id: 'files', label: 'Files', glyph: 'list', panelId: 'files.tree' },
      { id: 'papers', label: 'Papers & arXiv', glyph: 'search', panelId: 'research.console' },
      { id: 'kb', label: 'Knowledge Base', glyph: 'library', panelId: 'kb.browse' },
      { id: 'browser', label: 'Web Browser', glyph: 'search', panelId: 'browser.view' },
    ],
  },
];

export function InterpSidebar({ collapsed }: { collapsed: boolean }) {
  const frame = useSyncExternalStore(
    layoutStore.subscribe,
    () => layoutStore.getSnapshot().frame,
    () => layoutStore.getSnapshot().frame,
  );
  const [folded, setFolded] = useState<Record<string, boolean>>({});

  const suitePane = listPanes(frame).find((p) => p.pane.viewId === SUITE_VIEW)?.pane;
  const activeSuiteSection = suitePane ? activeSectionOf(suitePane) : null;
  const focusedPane = listPanes(frame).find((p) => p.pane.instanceId === frame.focusedInstanceId)?.pane;

  const activate = (item: NavEntry, shiftKey: boolean) => {
    if (item.suiteSection) {
      if (shiftKey && activeSuiteSection && activeSuiteSection !== item.suiteSection) {
        openSuiteTab(activeSuiteSection as SuiteSection, { splitWith: item.suiteSection });
      } else {
        openSuiteTab(item.suiteSection);
      }
      return;
    }
    if (item.panelId) {
      registry.openPanel(item.panelId);
    }
  };

  return (
    <nav className="interp-sidebar" data-collapsed={collapsed} aria-label="IDE navigation">
      <div className="interp-sidebar-scroll">
        {NAV_GROUPS.map((group) => {
          const isFolded = Boolean(folded[group.id] ?? group.defaultCollapsed);
          return (
            <div key={group.id} className="interp-nav-group">
              {!collapsed &&
                (group.collapsible ? (
                  <button
                    type="button"
                    className="interp-nav-group-btn"
                    onClick={() => setFolded((prev) => ({ ...prev, [group.id]: !isFolded }))}
                  >
                    <span>{group.title}</span>
                    <span>{isFolded ? '+' : '−'}</span>
                  </button>
                ) : (
                  <div className="interp-nav-group-btn" style={{ cursor: 'default' }}>
                    <span>{group.title}</span>
                  </div>
                ))}

              {(!group.collapsible || !isFolded || collapsed) &&
                group.items.map((item) => {
                  const Glyph = NAMED_GLYPHS[item.glyph];
                  const isActive = item.suiteSection
                    ? focusedPane?.viewId === SUITE_VIEW && activeSuiteSection === item.suiteSection
                    : focusedPane?.viewId === item.panelId;
                  return (
                    <div key={item.id} className="interp-nav-row">
                      <button
                        type="button"
                        className="interp-nav-btn"
                        data-active={isActive}
                        title={
                          item.suiteSection
                            ? `${item.label} (Shift+Click to split beside current)`
                            : item.label
                        }
                        onClick={(e) => activate(item, e.shiftKey)}
                      >
                        {Glyph ? <Glyph /> : null}
                        {!collapsed && <span>{item.label}</span>}
                      </button>
                      {!collapsed && item.suiteSection && (
                        <button
                          type="button"
                          className="interp-nav-split"
                          title={`Pair ${item.label} side-by-side`}
                          onClick={() => activate(item, true)}
                        >
                          ⊞
                        </button>
                      )}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>

      <div className="interp-sidebar-foot">
        <button
          type="button"
          className="interp-nav-btn"
          data-active={focusedPane?.viewId === 'settings.home'}
          title="Settings"
          onClick={() => registry.openPanel('settings.home')}
        >
          {NAMED_GLYPHS.list ? <NAMED_GLYPHS.list /> : null}
          {!collapsed && <span>Settings</span>}
        </button>
      </div>
    </nav>
  );
}
