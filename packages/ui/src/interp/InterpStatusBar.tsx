import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  clearModelLocus,
  getLlamaStatus,
  IconClose,
  interpretabilityStore,
  setInterpDockState,
  SUITE_SECTIONS,
  THEMES,
  useEngineState,
  useInterpDock,
  useModelLocus,
  useThemeId,
  type LlamaStatus,
  type ModelLocus,
} from '@horrible/core';

import {
  openIdeSuiteTab,
  swapIdeSplit,
  toggleBottomPanel,
  useInterpIdeState,
} from './interp-ide-store';

function shortModel(name: string | undefined | null): string {
  if (!name) return 'none';
  const tail = name.replace(/^gguf:[^/]+\/[^/]+\//, '').replace(/^node-gguf:/, '');
  const base = tail.split(/[\\/]/).pop() ?? tail;
  return base.length > 26 ? `${base.slice(0, 24)}…` : base;
}

function locusSummary(locus: ModelLocus): string {
  const parts: string[] = [];
  if (locus.layer !== undefined) parts.push(locus.layer === -1 ? 'emb' : `L${locus.layer}`);
  if (locus.stage) parts.push(locus.stage);
  if (locus.position !== undefined) parts.push(`@${locus.position}`);
  if (locus.step !== undefined) parts.push(`step ${locus.step}`);
  if (locus.traceId) parts.push(`trace ${locus.traceId.slice(0, 8)}`);
  return parts.join(' · ');
}

export function InterpStatusBar({ onOpenThemes }: { onOpenThemes?: () => void }) {
  const stage = useInterpIdeState();
  const dock = useInterpDock();
  const themeId = useThemeId();
  const webml = useEngineState();
  const locus = useModelLocus();
  const arch = useSyncExternalStore(
    interpretabilityStore.subscribe,
    interpretabilityStore.getArchitecture,
  );
  const [llama, setLlama] = useState<LlamaStatus | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      void getLlamaStatus()
        .then((s) => alive && setLlama(s))
        .catch(() => undefined);
    };
    poll();
    const id = window.setInterval(poll, 5000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  const llamaTone = llama?.ready ? 'ok' : llama?.running ? 'warn' : 'idle';
  const webmlTone = webml.kind === 'ready' ? 'ok' : webml.kind === 'loading' ? 'warn' : 'idle';
  const archTone = arch && !arch.error ? 'ok' : 'idle';
  const activeTab = stage.tabs.find((t) => t.id === stage.activeTabId);
  const splitTab = stage.splitTabId ? stage.tabs.find((t) => t.id === stage.splitTabId) : undefined;
  const where = locusSummary(locus);
  const themeTitle = THEMES.find((t) => t.id === themeId)?.title ?? themeId;

  return (
    <footer className="interp-statusbar" aria-label="IDE status bar">
      <div className="interp-statusbar-group">
        <button
          type="button"
          className="interp-status-item"
          title={arch?.sourceDetail || 'Inspect active model architecture'}
          onClick={() => openIdeSuiteTab(SUITE_SECTIONS.model)}
        >
          <span className={`interp-status-dot is-${archTone}`} aria-hidden />
          <span className="interp-status-label">Model</span>
          <span>{shortModel(arch?.model)}</span>
        </button>

        <button
          type="button"
          className="interp-status-item"
          title="Open local llama.cpp server & GGUF weights"
          onClick={() => openIdeSuiteTab(SUITE_SECTIONS.runtime)}
        >
          <span className={`interp-status-dot is-${llamaTone}`} aria-hidden />
          <span className="interp-status-label">llama.cpp</span>
          <span>
            {llama?.ready
              ? shortModel(llama.modelPath || llama.model || 'serving')
              : llama?.running
                ? 'loading…'
                : 'idle'}
          </span>
        </button>

        <button
          type="button"
          className="interp-status-item"
          title="Open WebGPU playground"
          onClick={() => openIdeSuiteTab(SUITE_SECTIONS.playground)}
        >
          <span className={`interp-status-dot is-${webmlTone}`} aria-hidden />
          <span className="interp-status-label">WebGPU</span>
          <span>
            {webml.kind === 'ready'
              ? shortModel(webml.model)
              : webml.kind === 'loading'
                ? 'loading…'
                : 'idle'}
          </span>
        </button>

        {where ? (
          <span className="interp-status-locus">
            <button
              type="button"
              className="interp-status-item is-accent"
              title="Inspect shared model locus in Logit & J-Lens"
              onClick={() => openIdeSuiteTab(SUITE_SECTIONS.lens)}
            >
              <span className="interp-status-label">Locus</span>
              <span>{where}</span>
            </button>
            <button
              type="button"
              className="interp-status-clear"
              title="Clear shared model locus"
              aria-label="Clear shared model locus"
              onClick={() => clearModelLocus()}
            >
              <IconClose />
            </button>
          </span>
        ) : null}
      </div>

      <div className="interp-statusbar-group">
        {splitTab ? (
          <button
            type="button"
            className="interp-status-item is-accent"
            title="Swap left and right split editors"
            onClick={swapIdeSplit}
          >
            Split: {activeTab?.title ?? ''} ⇄ {splitTab.title}
          </button>
        ) : (
          <span className="interp-status-meta">
            {stage.tabs.length} {stage.tabs.length === 1 ? 'tab' : 'tabs'}
          </span>
        )}

        <button
          type="button"
          className={`interp-status-item${stage.bottomOpen && stage.bottomTab === 'terminal' ? ' is-accent' : ''}`}
          title="Toggle bottom Terminal drawer (⌘J)"
          onClick={() => toggleBottomPanel('terminal')}
        >
          Terminal <kbd className="interp-status-kbd">⌘J</kbd>
        </button>

        <button
          type="button"
          className={`interp-status-item${stage.bottomOpen && stage.bottomTab === 'repl' ? ' is-accent' : ''}`}
          title="Toggle bottom Python REPL drawer"
          onClick={() => toggleBottomPanel('repl')}
        >
          REPL
        </button>

        <button
          type="button"
          className={`interp-status-item${dock.open ? ' is-accent' : ''}`}
          title="Toggle right Orchestrator Agent panel (⌘⇧A)"
          onClick={() => setInterpDockState({ open: !dock.open })}
        >
          Orchestrator <kbd className="interp-status-kbd">⌘⇧A</kbd>
        </button>

        {onOpenThemes ? (
          <button
            type="button"
            className="interp-status-item"
            title="Switch IDE color theme"
            onClick={onOpenThemes}
          >
            {themeTitle}
          </button>
        ) : (
          <span className="interp-status-meta">{themeTitle}</span>
        )}
      </div>
    </footer>
  );
}
