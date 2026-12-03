/**
 * Standalone Horrible Interp IDE shell:
 * 5-part IDE workbench (Top Bar · Left Collapsible Sidebar · Center Keep-Alive
 * Multi-Tab & Split Stage · Bottom Terminal/REPL Drawer · Right Orchestrator
 * Agent Panel · Bottom Status Bar).
 *
 * Does NOT mount dashboard `<Workbench />` or call `framePersistence.hydrate()`
 * so panels never spawn into floating/bottom dashboard docks.
 */
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  activeSectionOf,
  bootStore,
  canZoom,
  closeTransientChrome,
  DEFAULT_ESCAPE_HOLD_MS,
  dialogsStore,
  DOCK_SIDES,
  findPaneAnywhere,
  getSetting,
  hasCapability,
  installFrameController,
  installKeymap,
  installUpdate,
  installZoom,
  interpDockStore,
  isPresenting,
  isSuiteSection,
  layoutStore,
  listPanes,
  minibuffer,
  onExternalOpenFailed,
  openFramePane,
  OrchestratorSidePanel,
  presentFocusedPane,
  presentPane,
  regionsFor,
  registerInterpStageHandler,
  registry,
  resetZoom,
  setInterpDockState,
  setPaneSection,
  setShellView,
  startAutoUpdateChecks,
  SUITE_SECTIONS,
  SUITE_VIEW,
  SymbolSearchModal,
  toastsStore,
  toggleAppFullscreen,
  toggleRegion,
  useInterpDock,
  windowControl,
  zoomIn,
  zoomOut,
  type RegionPosition,
} from '@horrible/core';

import { ApprovalPrompts } from '../ApprovalPrompts';
import { CaptureHud } from '../CaptureHud';
import { Dialogs } from '../Dialogs';
import { Spotlight } from '../Spotlight';
import { Toasts } from '../Toasts';
import { BootSplash } from '../desktop/BootSplash';
import { ConnectorDialog } from '../home/ConnectorDialog';
import { Minibuffer } from '../layout/Minibuffer';
import { PaneHost } from '../layout/PaneHost';
import { WindowResizeHandles } from '../layout/WindowChrome';
import { ContextMenuLayer } from '../overlay/ContextMenu';
import { InterpSidebar } from './InterpSidebar';
import { InterpStage } from './InterpStage';
import { InterpStatusBar } from './InterpStatusBar';
import { InterpTopBar } from './InterpTopBar';
import {
  BOTTOM_REPL_INSTANCE_ID,
  BOTTOM_TERMINAL_INSTANCE_ID,
  closeIdeTab,
  interpIdeStore,
  openIdePanel,
  openIdeSuiteTab,
  setBottomPanel,
  suiteTabId,
  swapIdeSplit,
  toggleBottomPanel,
  useInterpIdeState,
} from './interp-ide-store';
import '../styles.css';
import '../desktop/desktop.css';
import '../desktop/oobe.css';
import '../overlay/docs.css';
import '../layout/frame.css';
import './interp-shell.css';

const SIDEBAR_KEY = 'interp.sidebarCollapsed';
const FALLBACK_SUITE_INSTANCE_ID = 'interp-suite-primary';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(v: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_KEY, v ? '1' : '0');
  } catch {
    /* ignore blocked storage */
  }
}

function focusedIdePaneId(): string | null {
  const stage = interpIdeStore.get();
  const active =
    stage.focusedSide === 'split' && stage.splitTabId
      ? stage.tabs.find((t) => t.id === stage.splitTabId)
      : stage.tabs.find((t) => t.id === stage.activeTabId);
  if (active?.kind === 'panel') return active.id;
  const suitePane = listPanes(layoutStore.getSnapshot().frame).find(
    (p) => p.pane.viewId === SUITE_VIEW,
  )?.pane;
  return suitePane?.instanceId ?? null;
}

export function InterpIdeShell({ appTitle }: { appTitle: string }) {
  const stage = useInterpIdeState();
  const dock = useInterpDock();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [themeMenuOpen, setThemeOpenMenu] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readCollapsed);
  const [chordHint, setChordHint] = useState<string | null>(null);
  const [mountedTerminal, setMountedTerminal] = useState(stage.bottomOpen && stage.bottomTab === 'terminal');
  const [mountedRepl, setMountedRepl] = useState(stage.bottomOpen && stage.bottomTab === 'repl');
  const [suiteInstanceId, setSuiteInstanceId] = useState<string>(FALLBACK_SUITE_INSTANCE_ID);

  const syncingLayoutRef = useRef(false);
  const lastSuiteSectionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!stage.bottomOpen) return;
    if (stage.bottomTab === 'terminal') setMountedTerminal(true);
    if (stage.bottomTab === 'repl') setMountedRepl(true);
  }, [stage.bottomOpen, stage.bottomTab]);

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeCollapsed(next);
      return next;
    });
  };

  useEffect(() => {
    document.title = appTitle;
  }, [appTitle]);

  useEffect(
    () =>
      onExternalOpenFailed((url) => {
        toastsStore.add(
          'warning',
          "Couldn't open that link",
          'Copy the address and paste it into a browser.',
          0,
          { copyUrl: url },
        );
      }),
    [],
  );

  useEffect(
    () =>
      startAutoUpdateChecks({
        policy: () => (getSetting<string>('app.autoUpdate') === 'never' ? 'never' : 'notify'),
        channel: () => getSetting<string>('app.releaseChannel') ?? 'stable',
        onUpdate: (info) => {
          toastsStore.add(
            'info',
            `Version ${info.version ?? ''} is available`,
            `Running ${info.currentVersion} on ${info.channel}. Installing updates the app without touching your models or traces.`,
            0,
            {
              action: {
                label: 'Install and restart',
                run: () => {
                  void installUpdate(info.channel).catch((exc: unknown) => {
                    toastsStore.add('error', "Couldn't install the update", String(exc), 0);
                  });
                },
              },
            },
          );
        },
      }),
    [],
  );

  useEffect(() => {
    const canFullscreen = hasCapability('window.fullscreen');
    const nativeFullscreenKey = canFullscreen && windowControl() !== null;
    const nativeZoom = canZoom();
    const uninstallZoom = installZoom();
    const sayZoom = (level: number | null) => {
      if (level !== null) toastsStore.add('info', `Zoom ${Math.round(level * 100)}%`, '', 900);
    };

    installFrameController();

    if (!registry.commands.some((c) => c.id === 'area.fullscreen')) {
      const POSITIONS: readonly RegionPosition[] = ['left', 'right', 'bottom'];
      registry.register({
        id: 'frame',
        title: 'Frame',
        commands: [
          {
            id: 'area.fullscreen',
            title: 'Toggle fullscreen for the focused pane',
            run: () => presentFocusedPane(),
          },
          {
            id: 'minibuffer.open',
            title: 'Minibuffer: Run a command (M-x)',
            run: () => minibuffer.open('/'),
          },
          ...POSITIONS.map((position) => ({
            id: `region.toggle:${position}`,
            title: `Region: Toggle ${position}`,
            run: () => {
              const id = focusedIdePaneId();
              if (id) void toggleRegion(id, position);
            },
          })),
        ],
        keybindings: [
          { key: 'ctrl+space', command: 'area.fullscreen', platforms: ['linux'] },
          { key: 'mod+alt+f', command: 'area.fullscreen', platforms: ['mac', 'win'] },
          { key: 'alt+x', command: 'minibuffer.open', override: true },
          { key: 't', command: 'region.toggle:left' },
          { key: 'n', command: 'region.toggle:right' },
          { key: 'b', command: 'region.toggle:bottom' },
        ],
      });
    }

    if (!registry.commands.some((c) => c.id === 'interpShell.toggleTerminal')) {
      registry.register({
        id: 'interp-shell',
        title: 'IDE Shell',
        commands: [
          {
            id: 'shell.commandPalette',
            title: 'Open command palette',
            run: () => setPaletteOpen(true),
          },
          {
            id: 'interpShell.toggleSidebar',
            title: 'View: Toggle left navigation sidebar',
            run: toggleSidebar,
          },
          {
            id: 'interpShell.toggleTerminal',
            title: 'View: Toggle bottom Terminal / REPL drawer',
            run: () => toggleBottomPanel(),
          },
          {
            id: 'interpShell.toggleOrchestrator',
            title: 'View: Toggle Orchestrator Agent side panel',
            run: () => setInterpDockState({ open: !interpDockStore.get().open }),
          },
          ...(canFullscreen
            ? [
                {
                  id: 'shell.toggleFullscreen',
                  title: 'Window: Toggle fullscreen',
                  run: async () => {
                    await toggleAppFullscreen();
                  },
                },
              ]
            : []),
          ...(nativeZoom
            ? [
                {
                  id: 'shell.zoomIn',
                  title: 'Window: Zoom in',
                  run: async () => sayZoom(await zoomIn()),
                },
                {
                  id: 'shell.zoomOut',
                  title: 'Window: Zoom out',
                  run: async () => sayZoom(await zoomOut()),
                },
                {
                  id: 'shell.zoomReset',
                  title: 'Window: Reset zoom',
                  run: async () => sayZoom(await resetZoom()),
                },
              ]
            : []),
        ],
        keybindings: [
          { key: 'mod+k', command: 'shell.commandPalette' },
          { key: 'mod+b', command: 'interpShell.toggleSidebar' },
          { key: 'mod+j', command: 'interpShell.toggleTerminal' },
          { key: 'mod+shift+a', command: 'interpShell.toggleOrchestrator' },
          ...(nativeFullscreenKey ? [{ key: 'f11', command: 'shell.toggleFullscreen' }] : []),
          ...(nativeZoom
            ? [
                { key: 'mod+=', command: 'shell.zoomIn' },
                { key: 'mod++', command: 'shell.zoomIn' },
                { key: 'mod+-', command: 'shell.zoomOut' },
                { key: 'mod+0', command: 'shell.zoomReset' },
              ]
            : []),
        ],
      });
    }

    // Ensure one headless `interpretability.suite` pane lives in `layoutStore` so
    // section hooks, model-locus sync, and agent context providers stay active.
    let existingSuite = listPanes(layoutStore.getSnapshot().frame).find(
      (p) => p.pane.viewId === SUITE_VIEW,
    )?.pane;
    if (!existingSuite) {
      openFramePane(SUITE_VIEW);
      existingSuite = listPanes(layoutStore.getSnapshot().frame).find(
        (p) => p.pane.viewId === SUITE_VIEW,
      )?.pane;
    }
    const resolvedSuiteId = existingSuite?.instanceId ?? FALLBACK_SUITE_INSTANCE_ID;
    setSuiteInstanceId(resolvedSuiteId);
    lastSuiteSectionRef.current = existingSuite ? (activeSectionOf(existingSuite) ?? null) : null;

    // Route all registry panel opens directly into the unified 5-part IDE stage
    // (never into dashboard docks).
    registry.setPanelOpener((viewId, opts) => {
      const section =
        typeof opts?.params?.section === 'string' ? opts.params.section : undefined;
      openIdePanel(viewId, {
        ...(section ? { section } : {}),
        params: opts?.params,
      });
    });

    // Forward `openSuiteTab`, `splitSuiteWith`, `swapSuiteSplit`, `closeSuiteTab`
    // straight into the unified IDE stage.
    registerInterpStageHandler((move) => {
      if (move.kind === 'open') {
        const sec = isSuiteSection(move.section) ? move.section : SUITE_SECTIONS.home;
        const splitSec =
          move.splitWith === null
            ? null
            : isSuiteSection(move.splitWith)
              ? move.splitWith
              : undefined;
        return openIdeSuiteTab(sec, {
          ...(splitSec !== undefined ? { splitWith: splitSec } : {}),
          params: move.params,
        });
      }
      if (move.kind === 'split') {
        const sec = isSuiteSection(move.section) ? move.section : SUITE_SECTIONS.home;
        const companion = isSuiteSection(move.companion) ? move.companion : null;
        return openIdeSuiteTab(sec, { splitWith: companion });
      }
      if (move.kind === 'swap') {
        swapIdeSplit();
        return interpIdeStore.get().activeTabId;
      }
      if (move.kind === 'close' && isSuiteSection(move.section)) {
        closeIdeTab(suiteTabId(move.section));
      }
      return null;
    });

    // Keep backing Panes in `layoutStore` center so `Region.tsx` & agent context work,
    // while sweeping any pane that ever enters `frame.docks` back into the IDE stage.
    const ensureBackingPanes = () => {
      if (syncingLayoutRef.current) return;
      syncingLayoutRef.current = true;
      try {
        const ide = interpIdeStore.get();
        const frame = layoutStore.getSnapshot().frame;

        // Sync active suite section -> headless SUITE_VIEW pane in layoutStore
        const activeTab = ide.tabs.find((t) => t.id === ide.activeTabId);
        if (activeTab?.kind === 'suite') {
          const suitePane = findPaneAnywhere(frame, resolvedSuiteId)?.pane;
          if (suitePane && activeSectionOf(suitePane) !== activeTab.section) {
            lastSuiteSectionRef.current = activeTab.section;
            setPaneSection(resolvedSuiteId, activeTab.section);
          }
        }

        // Ensure open panel tabs have a backing PaneState in center so Region.tsx
        // collapse/expand and readPaneAgentContext resolve cleanly.
        for (const tab of ide.tabs) {
          if (tab.kind !== 'panel') continue;
          const latestFrame = layoutStore.getSnapshot().frame;
          if (!findPaneAnywhere(latestFrame, tab.id)) {
            layoutStore.dispatch({
              type: 'INSERT_PANE',
              pane: {
                instanceId: tab.id,
                viewId: tab.viewId,
                ...(tab.section ? { activeSection: tab.section } : {}),
                ...(tab.params ? { params: tab.params } : {}),
                regions: regionsFor(tab.viewId),
              },
              target: { kind: 'center' },
              activate: false,
            });
          }
        }
      } finally {
        syncingLayoutRef.current = false;
      }
    };

    ensureBackingPanes();
    const unsubIde = interpIdeStore.subscribe(ensureBackingPanes);

    const unsubLayout = layoutStore.subscribe(() => {
      if (syncingLayoutRef.current) return;
      const frame = layoutStore.getSnapshot().frame;

      // 1. Sweep any dock pane (left/right/bottom) opened by external layout code
      for (const side of DOCK_SIDES) {
        const docked = [...frame.docks[side].area.tabs];
        for (const pane of docked) {
          openIdePanel(pane.viewId, { section: pane.activeSection, params: pane.params });
          syncingLayoutRef.current = true;
          try {
            layoutStore.dispatch({ type: 'REMOVE_PANE', instanceId: pane.instanceId });
          } finally {
            syncingLayoutRef.current = false;
          }
        }
      }

      // 2. Sync external `revealSection(..., SUITE_VIEW)` calls into IDE tabs
      const suitePane = findPaneAnywhere(layoutStore.getSnapshot().frame, resolvedSuiteId)?.pane;
      if (suitePane) {
        const sec = activeSectionOf(suitePane);
        if (sec && sec !== lastSuiteSectionRef.current && isSuiteSection(sec)) {
          lastSuiteSectionRef.current = sec;
          openIdeSuiteTab(sec);
        }
      }

      // 3. Route any stray non-IDE center pane opened directly via `openFramePane`
      const knownPanelIds = new Set(interpIdeStore.get().tabs.map((t) => t.id));
      for (const entry of listPanes(layoutStore.getSnapshot().frame)) {
        if (entry.location.kind !== 'center') continue;
        const p = entry.pane;
        if (p.viewId === SUITE_VIEW) continue;
        if (knownPanelIds.has(p.instanceId)) continue;
        openIdePanel(p.viewId, { section: p.activeSection, params: p.params });
        syncingLayoutRef.current = true;
        try {
          layoutStore.dispatch({ type: 'REMOVE_PANE', instanceId: p.instanceId });
        } finally {
          syncingLayoutRef.current = false;
        }
      }
    });

    return () => {
      unsubIde();
      unsubLayout();
      registerInterpStageHandler(null);
      uninstallZoom();
    };
  }, []);

  useEffect(
    () =>
      installKeymap({
        runCommand: (id) => {
          void registry.runCommand(id).catch((err) => {
            toastsStore.add('error', 'Command failed', String(err), 4000);
          });
        },
        dismissDialog: () => dialogsStore.dismissActive(),
        exitFullscreen: () => {
          if (!isPresenting()) return false;
          presentPane(null);
          return true;
        },
        closeTransient: () => closeTransientChrome(),
        setPendingChord: setChordHint,
        escapeHoldMs: () => Number(getSetting('keymap.escapeHoldMs') ?? DEFAULT_ESCAPE_HOLD_MS),
      }),
    [],
  );

  useEffect(() => setShellView('desktop'), []);

  const onDragDock = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dock.width;
    const onMove = (ev: PointerEvent) => {
      setInterpDockState({ width: startW + (startX - ev.clientX) });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onDragBottom = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = stage.bottomHeight;
    const onMove = (ev: PointerEvent) => {
      setBottomPanel({ height: startH + (startY - ev.clientY) });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div className="interp-shell">
      {hasCapability('chrome.workspaceTabs') && <WindowResizeHandles />}
      <InterpTopBar
        appTitle={appTitle}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        onOpenPalette={() => setPaletteOpen(true)}
        themeMenuOpen={themeMenuOpen}
        onThemeMenuOpenChange={setThemeOpenMenu}
      />

      <div className="interp-ide-main">
        <InterpSidebar collapsed={sidebarCollapsed} />

        <div className="interp-center-col">
          <div className="interp-stage-wrap">
            <InterpStage suiteInstanceId={suiteInstanceId} />
          </div>

          {(mountedTerminal || mountedRepl) && (
            <section
              className="interp-bottom-drawer"
              aria-label="Terminal and Python REPL"
              style={{
                height: stage.bottomHeight,
                display: stage.bottomOpen ? 'flex' : 'none',
              }}
            >
              <div
                className="interp-bottom-sash"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize terminal drawer"
                onPointerDown={onDragBottom}
              />
              <div className="interp-bottom-bar">
                <button
                  type="button"
                  className="interp-bottom-tab"
                  data-active={stage.bottomTab === 'terminal'}
                  onClick={() => setBottomPanel({ open: true, tab: 'terminal' })}
                >
                  Terminal
                </button>
                <button
                  type="button"
                  className="interp-bottom-tab"
                  data-active={stage.bottomTab === 'repl'}
                  onClick={() => setBottomPanel({ open: true, tab: 'repl' })}
                >
                  Python REPL
                </button>
                <span className="interp-bottom-spacer" />
                <button
                  type="button"
                  className="interp-bottom-tab"
                  onClick={() => setBottomPanel({ open: false })}
                >
                  Hide
                </button>
              </div>
              <div className="interp-bottom-body">
                {mountedTerminal && (
                  <div
                    className="interp-bottom-pane"
                    style={{ display: stage.bottomTab === 'terminal' ? 'flex' : 'none' }}
                  >
                    <PaneHost
                      pane={{
                        instanceId: BOTTOM_TERMINAL_INSTANCE_ID,
                        viewId: 'terminal.instance',
                      }}
                    />
                  </div>
                )}
                {mountedRepl && (
                  <div
                    className="interp-bottom-pane"
                    style={{ display: stage.bottomTab === 'repl' ? 'flex' : 'none' }}
                  >
                    <PaneHost
                      pane={{ instanceId: BOTTOM_REPL_INSTANCE_ID, viewId: 'repl.console' }}
                    />
                  </div>
                )}
              </div>
            </section>
          )}
        </div>

        {dock.open && (
          <>
            <div
              className="interp-dock-sash"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize Orchestrator panel"
              onPointerDown={onDragDock}
            />
            <div className="interp-right-dock" style={{ width: dock.width }}>
              <OrchestratorSidePanel />
            </div>
          </>
        )}
      </div>

      <InterpStatusBar onOpenThemes={() => setThemeOpenMenu((v) => !v)} />

      <Minibuffer variant="overlay" />
      {chordHint && <div className="shell-chord-hint">{chordHint}&nbsp;…</div>}
      <CaptureHud />
      <Spotlight open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <SymbolSearchModal />
      <ApprovalPrompts />
      <Toasts />
      <Dialogs />
      <ConnectorDialog />
      <ContextMenuLayer />
    </div>
  );
}

export function InterpIdeRoot({ appTitle }: { appTitle: string }) {
  const { phase } = useSyncExternalStore(bootStore.subscribe, bootStore.getSnapshot);
  if (phase !== 'ready') return <BootSplash />;
  return <InterpIdeShell appTitle={appTitle} />;
}
