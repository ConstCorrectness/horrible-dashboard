import { useEffect, useRef, useState } from 'react';
import {
  clearModelLocus,
  getLlamaStatus,
  hasCapability,
  openSuiteTab,
  registry,
  setInterpDockState,
  setSetting,
  SUITE_SECTIONS,
  THEME_SETTING_KEY,
  THEMES,
  useEngineState,
  useInterpDock,
  useModelLocus,
  useThemeId,
  type LlamaStatus,
} from '@horrible/core';

import { useAppFullscreen } from '../hooks/useAppFullscreen';
import { WindowControls } from '../layout/WindowChrome';

export function InterpTopBar({
  appTitle,
  sidebarCollapsed,
  terminalOpen,
  onToggleSidebar,
  onToggleTerminal,
  onOpenPalette,
}: {
  appTitle: string;
  sidebarCollapsed: boolean;
  terminalOpen: boolean;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onOpenPalette: () => void;
}) {
  const nativeChrome = hasCapability('chrome.workspaceTabs');
  const { fullscreen } = useAppFullscreen();
  const webml = useEngineState();
  const locus = useModelLocus();
  const dock = useInterpDock();
  const themeId = useThemeId();

  const [llama, setLlama] = useState<LlamaStatus | null>(null);
  const [themeOpen, setThemeOpen] = useState(false);
  const themeWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      void getLlamaStatus()
        .then((s) => {
          if (alive) setLlama(s);
        })
        .catch(() => undefined);
    };
    poll();
    const id = setInterval(poll, 6000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (!themeOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (themeWrapRef.current && !themeWrapRef.current.contains(e.target as Node)) {
        setThemeOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [themeOpen]);

  const llamaTone = llama?.ready ? 'ok' : llama?.running ? 'warn' : 'idle';
  const modelText = llama?.ready
    ? llama.model || llama.modelPath?.split(/[\\/]/).pop() || 'llama.cpp ready'
    : webml.kind === 'ready'
      ? `WebGPU: ${webml.model.split('/').pop() ?? webml.model}`
      : llama?.running
        ? 'llama.cpp loading…'
        : 'No local model loaded';

  const locusParts: string[] = [];
  if (locus.traceId) locusParts.push(locus.traceId.slice(0, 10));
  if (locus.layer !== undefined) locusParts.push(locus.layer === -1 ? 'emb' : `L${locus.layer}`);
  if (locus.stage) locusParts.push(locus.stage);
  if (locus.position !== undefined) locusParts.push(`@${locus.position}`);

  return (
    <header className="interp-topbar">
      <button
        type="button"
        className="interp-top-btn"
        onClick={onToggleSidebar}
        title={sidebarCollapsed ? 'Expand sidebar (Mod+B)' : 'Collapse sidebar (Mod+B)'}
      >
        {sidebarCollapsed ? '»' : '«'}
      </button>

      <span className="interp-brand">
        <span className="interp-brand-dot" aria-hidden="true" />
        <span>{appTitle}</span>
      </span>

      <button
        type="button"
        className="interp-top-btn"
        onClick={() => openSuiteTab(SUITE_SECTIONS.runtime)}
        title="Configure local llama.cpp GGUF weights and VRAM offload"
      >
        <span className="interp-top-status-dot" data-tone={llamaTone} aria-hidden="true" />
        <span>{modelText}</span>
      </button>

      {locusParts.length > 0 && (
        <button
          type="button"
          className="interp-top-btn"
          data-active="true"
          onClick={() => clearModelLocus()}
          title="Active shared Model Locus — click to clear"
        >
          <span>Locus: {locusParts.join(' · ')}</span>
          <span>×</span>
        </button>
      )}

      <div
        className="interp-topbar-drag"
        {...(nativeChrome && !fullscreen ? { 'data-app-drag-region': '' } : {})}
      />

      <div ref={themeWrapRef} className="interp-theme-wrap">
        <button
          type="button"
          className="interp-top-btn"
          data-active={themeOpen}
          onClick={() => setThemeOpen((v) => !v)}
          title="Switch theme"
        >
          <span>◐ Theme</span>
        </button>
        {themeOpen && (
          <div className="interp-theme-popover" role="menu" aria-label="Select theme">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="menuitemradio"
                aria-checked={themeId === t.id}
                className="interp-theme-item"
                data-active={themeId === t.id}
                onClick={() => {
                  void setSetting(THEME_SETTING_KEY, t.id);
                  setThemeOpen(false);
                }}
              >
                <span className="interp-theme-title">{t.title}</span>
                <span className="interp-theme-desc">{t.description}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <button
        type="button"
        className="interp-top-btn"
        onClick={() => registry.openPanel('browser.view')}
        title="Open embedded Web Browser"
      >
        Browser
      </button>

      <button
        type="button"
        className="interp-top-btn"
        data-active={terminalOpen}
        onClick={onToggleTerminal}
        title="Toggle bottom Terminal / REPL drawer (Mod+J)"
      >
        Terminal
      </button>

      <button
        type="button"
        className="interp-top-btn"
        onClick={onOpenPalette}
        title="Command Palette (Mod+K)"
      >
        ⌘K
      </button>

      <button
        type="button"
        className="interp-top-btn"
        data-active={dock.open}
        onClick={() => setInterpDockState({ open: !dock.open })}
        title="Toggle right-hand Orchestrator Agent panel (Mod+Shift+A)"
      >
        Orchestrator
      </button>

      {nativeChrome && <WindowControls />}
    </header>
  );
}
