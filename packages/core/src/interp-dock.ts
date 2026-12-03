/**
 * Bridge between the Interpretability IDE sections and the standalone shell's
 * right-hand Orchestrator side panel.
 *
 * Lives at `packages/core/src/` root (never inside `modules/`) so `modules/interp`,
 * `modules/agent`, and `packages/ui/src/interp` can coordinate without any
 * cross-module imports.
 */
import { useSyncExternalStore } from 'react';

export interface InterpDockState {
  open: boolean;
  width: number;
  activeAgentId: string;
}

export type InterpDockAskHandler = (prompt: string, subject: string) => void;

export type InterpStageMove =
  | {
      kind: 'open';
      section: string;
      splitWith?: string | null;
      subTab?: string;
      companionSubTab?: string;
      params?: Record<string, unknown>;
    }
  | { kind: 'split'; section: string; companion: string | null }
  | { kind: 'swap' }
  | { kind: 'close'; section: string };

export type InterpStageHandler = (move: InterpStageMove) => string | null;

const STORAGE_KEY = 'interp.agentDock';
const DEFAULT_WIDTH = 420;
const MIN_WIDTH = 300;
const MAX_WIDTH = 860;

function loadState(): InterpDockState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<InterpDockState>;
      return {
        open: typeof parsed.open === 'boolean' ? parsed.open : true,
        width:
          typeof parsed.width === 'number'
            ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, parsed.width))
            : DEFAULT_WIDTH,
        activeAgentId:
          typeof parsed.activeAgentId === 'string' && parsed.activeAgentId.trim()
            ? parsed.activeAgentId.trim()
            : 'main',
      };
    }
  } catch {
    /* ignore blocked storage */
  }
  return { open: true, width: DEFAULT_WIDTH, activeAgentId: 'main' };
}

function saveState(next: InterpDockState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore blocked storage */
  }
}

let state: InterpDockState = loadState();
let askHandler: InterpDockAskHandler | null = null;
let stageHandler: InterpStageHandler | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((fn) => fn());
}

export const interpDockStore = {
  get: (): InterpDockState => state,
  subscribe: (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export function setInterpDockState(patch: Partial<InterpDockState>): void {
  const nextWidth =
    patch.width !== undefined
      ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(patch.width)))
      : state.width;
  state = {
    open: patch.open ?? state.open,
    width: nextWidth,
    activeAgentId: patch.activeAgentId ?? state.activeAgentId,
  };
  saveState(state);
  emit();
}

export function useInterpDock(): InterpDockState {
  return useSyncExternalStore(interpDockStore.subscribe, interpDockStore.get, interpDockStore.get);
}

export function registerInterpDockAskHandler(handler: InterpDockAskHandler | null): void {
  askHandler = handler;
}

export function getInterpDockAskHandler(): InterpDockAskHandler | null {
  return askHandler;
}

export function registerInterpStageHandler(handler: InterpStageHandler | null): void {
  stageHandler = handler;
}

export function getInterpStageHandler(): InterpStageHandler | null {
  return stageHandler;
}
