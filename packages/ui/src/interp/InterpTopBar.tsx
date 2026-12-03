import { useEffect, useRef, useState } from 'react';
import {
  hasCapability,
  IconSearch,
  IconSplit,
  NATURAL_COMPANIONS,
  setInterpDockState,
  setSetting,
  SUITE_SECTIONS,
  THEME_SETTING_KEY,
  THEMES,
  useInterpDock,
  useThemeId,
  WORKBENCH_VIEW,
} from '@horrible/core';

import { useAppFullscreen } from '../hooks/useAppFullscreen';
import { WindowControls } from '../layout/WindowChrome';
import {
  closeIdeSplit,
  openIdePanel,
  openIdeSuiteTab,
  toggleBottomPanel,
  useInterpIdeState,
} from './interp-ide-store';

export interface InterpTopBarProps {
  appTitle: string;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onOpenPalette: () => void;
  themeMenuOpen?: boolean;
  onThemeMenuOpenChange?: (open: boolean) => void;
}

export function InterpTopBar({
  appTitle,
  sidebarCollapsed,
  onToggleSidebar,
  onOpenPalette,
  themeMenuOpen,
  onThemeMenuOpenChange,
}: InterpTopBarProps) {
  const nativeChrome = hasCapability('chrome.workspaceTabs');
  const { fullscreen } = useAppFullscreen();
  const stage = useInterpIdeState();
  const dock = useInterpDock();
  const themeId = useThemeId();

  const [internalThemeOpen, setInternalThemeOpen] = useState(false);
  const themeWrapRef = useRef<HTMLDivElement | null>(null);

  const isThemeOpen = themeMenuOpen ?? internalThemeOpen;
  const setThemeOpen = (next: boolean) => {
    setInternalThemeOpen(next);
    onThemeMenuOpenChange?.(next);
  };

  useEffect(() => {
    if (!isThemeOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (themeWrapRef.current && !themeWrapRef.current.contains(e.target as Node)) {
        setThemeOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [isThemeOpen]);

  const activeTab = stage.tabs.find((t) => t.id === stage.activeTabId);
  const isSplit = Boolean(stage.splitTabId);

  const handleToggleSplit = () => {
    if (isSplit) {
      closeIdeSplit();
      return;
    }
    if (activeTab?.kind === 'suite') {
      const natural = NATURAL_COMPANIONS[activeTab.section];
      if (natural) {
        openIdeSuiteTab(activeTab.section, { splitWith: natural.section });
        return;
      }
      const fallbackSection =
        activeTab.section === SUITE_SECTIONS.chat ? SUITE_SECTIONS.model : SUITE_SECTIONS.chat;
      openIdeSuiteTab(activeTab.section, { splitWith: fallbackSection });
      return;
    }
    openIdePanel(WORKBENCH_VIEW, { split: true });
  };

  return (
    <header className="interp-topbar">
      <button
        type="button"
        className="interp-top-btn"
        data-active={!sidebarCollapsed}
        onClick={onToggleSidebar}
        title={sidebarCollapsed ? 'Expand navigation sidebar (Mod+B)' : 'Collapse navigation sidebar (Mod+B)'}
      >
        {sidebarCollapsed ? '»' : '«'}
      </button>

      <span className="interp-brand">
        <span className="interp-brand-dot" aria-hidden="true" />
        <span>{appTitle}</span>
      </span>

      <div
        className="interp-topbar-drag"
        {...(nativeChrome && !fullscreen ? { 'data-app-drag-region': '' } : {})}
      />

      <button
        type="button"
        className="interp-command-bar"
        onClick={onOpenPalette}
        title="Search tools, models, files, or run command (Mod+K)"
      >
        <IconSearch />
        <span className="interp-command-bar-text">Search tools, models, files, or command…</span>
        <kbd className="interp-command-bar-kbd">⌘K</kbd>
      </button>

      <div
        className="interp-topbar-drag"
        {...(nativeChrome && !fullscreen ? { 'data-app-drag-region': '' } : {})}
      />

      <button
        type="button"
        className="interp-top-btn"
        data-active={isSplit}
        onClick={handleToggleSplit}
        title={isSplit ? 'Close split editor' : 'Split editor side-by-side'}
      >
        <IconSplit />
        <span>Split</span>
      </button>

      <button
        type="button"
        className="interp-top-btn"
        data-active={stage.bottomOpen}
        onClick={() => toggleBottomPanel()}
        title="Toggle bottom Terminal / REPL drawer (Mod+J)"
      >
        Terminal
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

      <div ref={themeWrapRef} className="interp-theme-wrap">
        <button
          type="button"
          className="interp-top-btn"
          data-active={isThemeOpen}
          onClick={() => setThemeOpen(!isThemeOpen)}
          title="Switch IDE color theme"
        >
          <span>◐ Theme</span>
        </button>
        {isThemeOpen && (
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

      {nativeChrome && <WindowControls />}
    </header>
  );
}
