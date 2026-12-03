import { useMemo, useState } from 'react';
import { NAMED_GLYPHS, SUITE_SECTIONS, WORKBENCH_VIEW, type SuiteSection } from '@horrible/core';

import {
  openIdePanel,
  openIdeSuiteTab,
  panelTabId,
  suiteTabId,
  useInterpIdeState,
} from './interp-ide-store';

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
      { id: 'code', label: 'Code & Files', glyph: 'list', panelId: WORKBENCH_VIEW },
      { id: 'notebook', label: 'Notebooks', glyph: 'pencil', panelId: 'notebook.editor' },
      { id: 'papers', label: 'Papers & arXiv', glyph: 'search', panelId: 'research.console' },
      { id: 'kb', label: 'Knowledge Base', glyph: 'library', panelId: 'kb.browse' },
      { id: 'browser', label: 'Web Browser', glyph: 'search', panelId: 'browser.view' },
    ],
  },
];

export function InterpSidebar({ collapsed }: { collapsed: boolean }) {
  const stage = useInterpIdeState();
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');

  const query = filter.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (!query) return NAV_GROUPS;
    return NAV_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter(
        (item) =>
          item.label.toLowerCase().includes(query) ||
          item.id.toLowerCase().includes(query) ||
          g.title.toLowerCase().includes(query),
      ),
    })).filter((g) => g.items.length > 0);
  }, [query]);

  const activate = (item: NavEntry, shiftKey: boolean) => {
    if (item.suiteSection) {
      openIdeSuiteTab(item.suiteSection, { split: shiftKey });
      return;
    }
    if (item.panelId) {
      openIdePanel(item.panelId, { split: shiftKey });
    }
  };

  const settingsTabId = panelTabId('settings.home');
  const settingsActive =
    stage.activeTabId === settingsTabId || stage.splitTabId === settingsTabId;

  return (
    <nav className="interp-sidebar" data-collapsed={collapsed} aria-label="IDE navigation">
      {!collapsed && (
        <div className="interp-sidebar-filter-wrap">
          <input
            type="text"
            className="interp-sidebar-filter"
            placeholder="Filter tools & views…"
            aria-label="Filter tools and views"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      )}

      <div className="interp-sidebar-scroll">
        {filteredGroups.map((group) => {
          const isFolded = !query && Boolean(folded[group.id] ?? group.defaultCollapsed);
          return (
            <div key={group.id} className="interp-nav-group">
              {!collapsed && (
                <button
                  type="button"
                  className="interp-nav-group-btn"
                  onClick={() => setFolded((prev) => ({ ...prev, [group.id]: !isFolded }))}
                >
                  <span>{group.title}</span>
                  <span>{isFolded ? '+' : '−'}</span>
                </button>
              )}

              {(!isFolded || collapsed) &&
                group.items.map((item) => {
                  const Glyph = NAMED_GLYPHS[item.glyph];
                  const tabId = item.suiteSection
                    ? suiteTabId(item.suiteSection)
                    : item.panelId
                      ? panelTabId(item.panelId)
                      : '';
                  const isPrimary = tabId !== '' && stage.activeTabId === tabId;
                  const isSplit = tabId !== '' && stage.splitTabId === tabId;

                  return (
                    <div key={item.id} className="interp-nav-row">
                      <button
                        type="button"
                        className="interp-nav-btn"
                        data-active={isPrimary || isSplit}
                        data-split={isSplit}
                        title={`${item.label} (Shift+Click to open beside current)`}
                        onClick={(e) => activate(item, e.shiftKey)}
                      >
                        {Glyph ? <Glyph /> : null}
                        {!collapsed && <span>{item.label}</span>}
                      </button>
                      {!collapsed && (
                        <button
                          type="button"
                          className="interp-nav-split"
                          title={`Split ${item.label} side-by-side`}
                          aria-label={`Split ${item.label} side-by-side`}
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
          data-active={settingsActive}
          title="Settings"
          onClick={(e) => openIdePanel('settings.home', { split: e.shiftKey })}
        >
          {NAMED_GLYPHS.list ? <NAMED_GLYPHS.list /> : null}
          {!collapsed && <span>Settings</span>}
        </button>
      </div>
    </nav>
  );
}
