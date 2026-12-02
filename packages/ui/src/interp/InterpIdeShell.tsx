/**
 * Standalone Horrible Interp IDE shell:
 * Unsloth-inspired 4-zone workbench (Top Bar · Left Sidebar · Multi-Tab Split
 * Stage + Bottom Terminal/REPL Drawer · Right Orchestrator Agent Side Panel).
 */
import { useEffect, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import {
  bootStore,
  canZoom,
  closeTransientChrome,
  DEFAULT_ESCAPE_HOLD_MS,
  dialogsStore,
  getSetting,
  hasCapability,
  installKeymap,
  installZoom,
  isPresenting,
  onExternalOpenFailed,
  OrchestratorSidePanel,
  presentPane,
  registry,
  resetZoom,
  setInterpDockState,
  setShellView,
  startAutoUpdateChecks,
  SymbolSearchModal,
  toastsStore,
  toggleAppFullscreen,
  useInterpDock,
  windowControl,
  zoomIn,
  zoomOut,
  installUpdate,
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
import { installFrameShell, openPaneWhenReady } from '../layout/install';
import { ContextMenuLayer } from '../overlay/ContextMenu';
import { Workbench } from '../workbench/Workbench';
import { InterpSidebar } from './InterpSidebar';
import { InterpTopBar } from './InterpTopBar';
import '../styles.css';
import '../layout/frame.css';
import './interp-shell.css';

const SIDEBAR_KEY = 'interp.sidebarCollapsed';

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

export function InterpIdeShell({ appTitle }: { appTitle: string }) {
  const dock = useInterpDock();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readCollapsed);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState<'terminal' | 'repl'>('terminal');
  const [chordHint, setChordHint] = useState<string | null>(null);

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

    installFrameShell();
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
          run: () => setTerminalOpen((v) => !v),
        },
        {
          id: 'interpShell.toggleOrchestrator',
          title: 'View: Toggle Orchestrator Agent side panel',
          run: () => setInterpDockState({ open: !dock.open }),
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
    registry.setPanelOpener(openPaneWhenReady);
    // Guarantee the Interpretability IDE opens immediately on startup.
    openPaneWhenReady('interpretability.suite');
    return uninstallZoom;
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

  return (
    <div className="interp-shell">
      {hasCapability('chrome.workspaceTabs') && <WindowResizeHandles />}
      <InterpTopBar
        appTitle={appTitle}
        sidebarCollapsed={sidebarCollapsed}
        terminalOpen={terminalOpen}
        onToggleSidebar={toggleSidebar}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      <div className="interp-body">
        <InterpSidebar collapsed={sidebarCollapsed} />

        <div className="interp-center-col">
          <div className="interp-stage-wrap">
            <Workbench appTitle={appTitle} />
          </div>

          {terminalOpen && (
            <section className="interp-bottom-drawer" aria-label="Terminal and Python REPL">
              <div className="interp-bottom-bar">
                <button
                  type="button"
                  className="interp-bottom-tab"
                  data-active={bottomTab === 'terminal'}
                  onClick={() => setBottomTab('terminal')}
                >
                  Terminal
                </button>
                <button
                  type="button"
                  className="interp-bottom-tab"
                  data-active={bottomTab === 'repl'}
                  onClick={() => setBottomTab('repl')}
                >
                  Python dash REPL
                </button>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="interp-bottom-tab"
                  onClick={() => setTerminalOpen(false)}
                >
                  Hide
                </button>
              </div>
              <div className="interp-bottom-body">
                {bottomTab === 'terminal' ? (
                  <PaneHost
                    pane={{ instanceId: 'interp-drawer-terminal', viewId: 'terminal.instance' }}
                  />
                ) : (
                  <PaneHost pane={{ instanceId: 'interp-drawer-repl', viewId: 'repl.console' }} />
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
