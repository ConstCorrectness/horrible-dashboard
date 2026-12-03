import {
  Component,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  findPaneAnywhere,
  IconClose,
  IconSplit,
  layoutStore,
  NAMED_GLYPHS,
  NATURAL_COMPANIONS,
  PaneInstanceContext,
  PaneParamsContext,
  PaneWindowContext,
  regionsFor,
  resolveView,
  SectionInstanceContext,
  SUITE_SECTIONS,
  suiteBodyView,
  SUITE_TOOLS,
  toolForSection,
  WORKBENCH_VIEW,
  type PaneState,
  type RegionPosition,
  type RegionState,
} from '@horrible/core';

import { PaneWithRegions } from '../layout/Region';
import {
  activateIdeTab,
  closeIdeSplit,
  closeIdeTab,
  openIdePanel,
  openIdeSuiteTab,
  setFocusedIdeSide,
  setIdeSplitFraction,
  splitIdeWith,
  suiteTabId,
  swapIdeSplit,
  useInterpIdeState,
  type IdePanelTab,
  type IdeSuiteTab,
  type IdeTab,
} from './interp-ide-store';

interface ErrorBoundaryProps {
  label: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

class StageErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="interp-stage-error">
          <strong>{this.props.label} crashed</strong>
          <p>{this.state.error.message}</p>
          <button
            type="button"
            className="interp-stage-retry-btn"
            onClick={() => this.setState({ error: null })}
          >
            Reload View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const SUPPRESSED_REGION_VIEWS = new Set([
  'terminal.instance',
  'repl.console',
  'agent.chat',
  'interp.ask',
]);

function filterRegion(region: RegionState | null | undefined): RegionState {
  if (!region) {
    return { open: false, size: 0, collapsed: false, views: [], activeView: '' };
  }
  const views = region.views.filter((v) => !SUPPRESSED_REGION_VIEWS.has(v));
  if (views.length === 0) {
    return { open: false, size: 0, collapsed: false, views: [], activeView: '' };
  }
  const activeView = views.includes(region.activeView) ? region.activeView : views[0];
  return { ...region, views, activeView };
}

function sanitizePanelRegions(viewId: string, existing?: PaneState['regions']): PaneState['regions'] {
  const base = existing ?? regionsFor(viewId);
  const out: Partial<Record<RegionPosition, RegionState>> = {};
  for (const pos of ['left', 'right', 'bottom'] as const) {
    out[pos] = filterRegion(base?.[pos]);
  }
  return out as PaneState['regions'];
}

function TabIcon({ icon }: { icon?: string }) {
  if (!icon) return null;
  const Glyph = NAMED_GLYPHS[icon];
  if (Glyph) {
    return (
      <span className="interp-tab-glyph" aria-hidden>
        <Glyph />
      </span>
    );
  }
  return (
    <span className="interp-tab-emoji" aria-hidden>
      {icon}
    </span>
  );
}

function SuiteTabBody({
  tab,
  suiteInstanceId,
  baseParams,
}: {
  tab: IdeSuiteTab;
  suiteInstanceId: string;
  baseParams?: Record<string, unknown>;
}) {
  const viewId = suiteBodyView(tab.section);
  const decl = resolveView(viewId);
  const BodyComponent = decl?.component;

  const paneWindow = useMemo(() => ({ win: window, popoutId: null }), []);
  const mergedParams = useMemo(
    () => ({ ...(baseParams ?? {}), ...(tab.params ?? {}) }),
    [baseParams, tab.params],
  );

  if (!BodyComponent) {
    return (
      <div className="interp-stage-empty">
        Section view <code>{viewId}</code> is not registered yet.
      </div>
    );
  }

  return (
    <StageErrorBoundary label={tab.title}>
      <PaneWindowContext.Provider value={paneWindow}>
        <PaneInstanceContext.Provider value={suiteInstanceId}>
          <PaneParamsContext.Provider value={mergedParams}>
            <SectionInstanceContext.Provider value={tab.section}>
              <Suspense fallback={<div className="interp-stage-loading">Loading {tab.title}…</div>}>
                <BodyComponent />
              </Suspense>
            </SectionInstanceContext.Provider>
          </PaneParamsContext.Provider>
        </PaneInstanceContext.Provider>
      </PaneWindowContext.Provider>
    </StageErrorBoundary>
  );
}

function PanelTabBody({ tab }: { tab: IdePanelTab }) {
  const frame = useSyncExternalStore(
    layoutStore.subscribe,
    () => layoutStore.getSnapshot().frame,
    () => layoutStore.getSnapshot().frame,
  );
  const livePane = findPaneAnywhere(frame, tab.id)?.pane;

  const pane = useMemo<PaneState>(() => {
    const regions = sanitizePanelRegions(tab.viewId, livePane?.regions);
    const activeSection = livePane?.activeSection ?? tab.section;
    return {
      instanceId: tab.id,
      viewId: tab.viewId,
      ...(activeSection ? { activeSection } : {}),
      params: { ...(livePane?.params ?? {}), ...(tab.params ?? {}) },
      regions,
    };
  }, [livePane?.activeSection, livePane?.params, livePane?.regions, tab.id, tab.params, tab.section, tab.viewId]);

  const decl = resolveView(tab.viewId);
  if (!decl) {
    return (
      <div className="interp-stage-empty">
        Panel <code>{tab.viewId}</code> is not available in this build.
      </div>
    );
  }

  return (
    <StageErrorBoundary label={tab.title}>
      <PaneWithRegions pane={pane} />
    </StageErrorBoundary>
  );
}

export interface InterpStageProps {
  suiteInstanceId: string;
}

export function InterpStage({ suiteInstanceId }: InterpStageProps) {
  const stage = useInterpIdeState();
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const frame = useSyncExternalStore(
    layoutStore.subscribe,
    () => layoutStore.getSnapshot().frame,
    () => layoutStore.getSnapshot().frame,
  );
  const suitePane = findPaneAnywhere(frame, suiteInstanceId)?.pane;

  const activeTab: IdeTab | undefined =
    stage.tabs.find((t) => t.id === stage.activeTabId) ?? stage.tabs[0];
  const splitTab: IdeTab | undefined = stage.splitTabId
    ? stage.tabs.find((t) => t.id === stage.splitTabId && t.id !== activeTab?.id)
    : undefined;
  const isSplit = Boolean(splitTab);

  const natural =
    activeTab?.kind === 'suite' ? NATURAL_COMPANIONS[activeTab.section] : undefined;
  const isNaturalActive = Boolean(
    natural && splitTab?.kind === 'suite' && splitTab.section === natural.section,
  );

  const startSplitResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canvasRef.current) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const rect = canvasRef.current.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      if (rect.width <= 0) return;
      const frac = (ev.clientX - rect.left) / rect.width;
      setIdeSplitFraction(frac);
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }, []);

  const homeTabId = suiteTabId(SUITE_SECTIONS.home);

  return (
    <div className="interp-stage">
      {/* Unified IDE Tab Strip */}
      <div className="interp-tabbar" role="tablist" aria-label="Open IDE editors">
        <div className="interp-tabbar-tabs">
          {stage.tabs.map((tab) => {
            const label =
              tab.kind === 'suite'
                ? (toolForSection(tab.section)?.label ?? tab.title)
                : (resolveView(tab.viewId)?.title ?? tab.title);
            const icon =
              tab.kind === 'suite'
                ? (toolForSection(tab.section)?.glyph ?? tab.icon)
                : (resolveView(tab.viewId)?.icon ?? tab.icon);
            const isPrimary = tab.id === activeTab?.id;
            const isSplitPane = tab.id === splitTab?.id;
            const isFocused =
              (isPrimary && (!isSplit || stage.focusedSide === 'primary')) ||
              (isSplitPane && stage.focusedSide === 'split');
            const canClose = !(stage.tabs.length === 1 && tab.id === homeTabId);

            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isPrimary || isSplitPane}
                className={`interp-tab${isPrimary || isSplitPane ? ' is-open' : ''}${isFocused ? ' is-focused' : ''}${isSplitPane ? ' is-split' : ''}`}
                title={`${label} — click to open, Shift+Click to open in split view`}
                onClick={(e) => {
                  if (e.shiftKey && tab.id !== activeTab?.id) {
                    splitIdeWith(tab.id);
                    return;
                  }
                  activateIdeTab(tab.id);
                }}
              >
                <TabIcon icon={icon} />
                <span className="interp-tab-label">{label}</span>
                {isSplitPane && <span className="interp-tab-badge">Split</span>}
                {!isPrimary && (
                  <button
                    type="button"
                    className="interp-tab-split-btn"
                    title={isSplitPane ? 'Close from split' : `Split ${label} side-by-side`}
                    aria-label={isSplitPane ? `Close ${label} split` : `Split ${label} side-by-side`}
                    onClick={(e) => {
                      e.stopPropagation();
                      splitIdeWith(tab.id);
                    }}
                  >
                    <IconSplit />
                  </button>
                )}
                {canClose && (
                  <button
                    type="button"
                    className="interp-tab-close"
                    title={`Close ${label}`}
                    aria-label={`Close ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeIdeTab(tab.id);
                    }}
                  >
                    <IconClose />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="interp-tabbar-actions">
          {natural && activeTab?.kind === 'suite' ? (
            <button
              type="button"
              className={`interp-tabbar-btn${isNaturalActive ? ' is-active' : ''}`}
              title={`Toggle natural split with ${natural.label}`}
              onClick={() =>
                openIdeSuiteTab(activeTab.section, {
                  splitWith: isNaturalActive ? null : natural.section,
                })
              }
            >
              <IconSplit />
              <span>Pair: {natural.label}</span>
            </button>
          ) : null}

          <select
            className="interp-tabbar-select"
            aria-label="Split editor beside…"
            value=""
            onChange={(e) => {
              const val = e.target.value;
              if (!val) return;
              if (val.startsWith('suite:')) {
                const sec = val.slice('suite:'.length);
                const tool = SUITE_TOOLS.find((t) => t.section === sec);
                if (tool) openIdeSuiteTab(tool.section, { split: true });
              } else if (val.startsWith('view:')) {
                const viewId = val.slice('view:'.length);
                openIdePanel(viewId, { split: true });
              }
            }}
          >
            <option value="">Split beside…</option>
            <optgroup label="Interpretability Tools">
              {SUITE_TOOLS.filter(
                (t) =>
                  !(activeTab?.kind === 'suite' && activeTab.section === t.section),
              ).map((t) => (
                <option key={t.section} value={`suite:${t.section}`}>
                  {t.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="IDE & Companion Views">
              <option value={`view:${WORKBENCH_VIEW}`}>Code &amp; Files</option>
              <option value="view:lab.hub">Experiment Lab</option>
              <option value="view:datasets.browser">Datasets</option>
              <option value="view:training.notebook">Training Notebook</option>
              <option value="view:browser.view">Research Browser</option>
              <option value="view:notebook.editor">Jupyter Notebook</option>
              <option value="view:kb.browse">Knowledge Base</option>
            </optgroup>
          </select>

          {isSplit && (
            <>
              <button
                type="button"
                className="interp-tabbar-btn"
                title="Swap left and right split editors"
                onClick={swapIdeSplit}
              >
                ⇄
              </button>
              <button
                type="button"
                className="interp-tabbar-btn"
                title="Close split view"
                aria-label="Close split view"
                onClick={closeIdeSplit}
              >
                <IconClose />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Keep-alive Stage Canvas (single editor OR side-by-side resizable split) */}
      <div className="interp-stage-canvas" ref={canvasRef}>
        {stage.tabs.map((tab) => {
          const isPrimary = tab.id === activeTab?.id;
          const isSplitPane = tab.id === splitTab?.id;
          const visible = isPrimary || isSplitPane;
          const side: 'primary' | 'split' = isSplitPane ? 'split' : 'primary';
          const focused =
            (isPrimary && (!isSplit || stage.focusedSide === 'primary')) ||
            (isSplitPane && stage.focusedSide === 'split');
          const order = isPrimary ? 0 : isSplitPane ? 2 : 3;
          const basisPct = isSplit
            ? isPrimary
              ? stage.splitFraction * 100
              : (1 - stage.splitFraction) * 100
            : 100;

          const label =
            tab.kind === 'suite'
              ? (toolForSection(tab.section)?.label ?? tab.title)
              : (resolveView(tab.viewId)?.title ?? tab.title);

          return (
            <div
              key={tab.id}
              className={`interp-stage-slot${visible ? ' is-visible' : ' is-hidden'}${focused ? ' is-focused' : ''}${isSplit ? ' is-split-mode' : ''}`}
              style={{
                order,
                ...(visible
                  ? { display: 'flex', flex: `1 1 ${basisPct}%` }
                  : { display: 'none' }),
              }}
              onMouseDown={() => {
                if (visible) setFocusedIdeSide(side);
              }}
            >
              {isSplit && visible && (
                <div className="interp-split-slot-header">
                  <span className="interp-split-slot-tag">
                    {isPrimary ? 'Left Pane' : 'Right Pane'}
                  </span>
                  <span className="interp-split-slot-title">{label}</span>
                  <div className="interp-split-slot-actions">
                    <button
                      type="button"
                      className="interp-split-slot-btn"
                      title="Swap left/right panes"
                      onClick={(e) => {
                        e.stopPropagation();
                        swapIdeSplit();
                      }}
                    >
                      ⇄
                    </button>
                    <button
                      type="button"
                      className="interp-split-slot-btn"
                      title={isSplitPane ? 'Close right split pane' : 'Close tab'}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isSplitPane) {
                          closeIdeSplit();
                        } else {
                          closeIdeTab(tab.id);
                        }
                      }}
                    >
                      <IconClose />
                    </button>
                  </div>
                </div>
              )}

              <div className="interp-stage-slot-body">
                {tab.kind === 'suite' ? (
                  <SuiteTabBody
                    tab={tab}
                    suiteInstanceId={suiteInstanceId}
                    baseParams={suitePane?.params}
                  />
                ) : (
                  <PanelTabBody tab={tab} />
                )}
              </div>
            </div>
          );
        })}

        {isSplit && (
          <div
            className="interp-split-sash"
            style={{ order: 1 }}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize split editors"
            onPointerDown={startSplitResize}
          />
        )}
      </div>
    </div>
  );
}
