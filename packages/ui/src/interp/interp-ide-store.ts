/**
 * Unified IDE Stage Store for the standalone Horrible Interp app.
 *
 * Replaces dashboard `<Workbench />` dock/split placement (`placeFor`) with a
 * single, coherent IDE model:
 * - Center Editor Stage: one flat tab strip of suite tools + companion panels,
 *   with optional side-by-side split between ANY two tabs.
 * - Bottom Drawer: single persistent Terminal / Python REPL panel.
 * - Right Dock: handled via `interpDockStore` (`OrchestratorSidePanel`).
 *
 * Every view request routes to one of those three IDE surfaces — nothing ever
 * spawns into dashboard bottom/side dock strips.
 */
import { useSyncExternalStore } from 'react';
import {
  isSuiteSection,
  resolveView,
  setInterpDockState,
  SUITE_SECTIONS,
  SUITE_VIEW,
  toolForSection,
  VIEW_ALIASES,
  WORKBENCH_VIEW,
  type SuiteSection,
} from '@horrible/core';

export interface IdeSuiteTab {
  id: string;
  kind: 'suite';
  section: SuiteSection;
  title: string;
  icon?: string;
  params?: Record<string, unknown>;
}

export interface IdePanelTab {
  id: string;
  kind: 'panel';
  viewId: string;
  title: string;
  icon?: string;
  section?: string;
  params?: Record<string, unknown>;
}

export type IdeTab = IdeSuiteTab | IdePanelTab;

export type BottomDrawerTab = 'terminal' | 'repl';

export interface InterpIdeState {
  tabs: IdeTab[];
  activeTabId: string;
  splitTabId: string | null;
  splitFraction: number;
  focusedSide: 'primary' | 'split';
  bottomOpen: boolean;
  bottomTab: BottomDrawerTab;
  bottomHeight: number;
}

const STORAGE_KEY = 'interp.ideStage.v1';
const DEFAULT_SPLIT_FRACTION = 0.5;
const MIN_SPLIT_FRACTION = 0.25;
const MAX_SPLIT_FRACTION = 0.75;
const DEFAULT_BOTTOM_HEIGHT = 240;
const MIN_BOTTOM_HEIGHT = 140;
const MAX_BOTTOM_HEIGHT = 540;

export const BOTTOM_TERMINAL_INSTANCE_ID = 'interp-bottom-terminal';
export const BOTTOM_REPL_INSTANCE_ID = 'interp-bottom-repl';
export const ORCHESTRATOR_DOCK_INSTANCE_ID = 'interp-orchestrator-dock';

export function suiteTabId(section: SuiteSection): string {
  return `suite:${section}`;
}

export function panelTabId(viewId: string): string {
  return `panel:${viewId}`;
}

function makeSuiteTab(section: SuiteSection, params?: Record<string, unknown>): IdeSuiteTab {
  const tool = toolForSection(section);
  return {
    id: suiteTabId(section),
    kind: 'suite',
    section,
    title: tool?.label ?? section,
    icon: tool?.glyph,
    ...(params ? { params } : {}),
  };
}

function makePanelTab(
  viewId: string,
  opts?: { title?: string; icon?: string; section?: string; params?: Record<string, unknown> },
): IdePanelTab {
  const decl = resolveView(viewId);
  return {
    id: panelTabId(viewId),
    kind: 'panel',
    viewId,
    title: opts?.title ?? decl?.title ?? viewId,
    icon: opts?.icon ?? decl?.icon,
    ...(opts?.section ? { section: opts.section } : {}),
    ...(opts?.params ? { params: opts.params } : {}),
  };
}

function defaultState(): InterpIdeState {
  const home = makeSuiteTab(SUITE_SECTIONS.home);
  return {
    tabs: [home],
    activeTabId: home.id,
    splitTabId: null,
    splitFraction: DEFAULT_SPLIT_FRACTION,
    focusedSide: 'primary',
    bottomOpen: false,
    bottomTab: 'terminal',
    bottomHeight: DEFAULT_BOTTOM_HEIGHT,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeTab(raw: unknown): IdeTab | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'suite' && isSuiteSection(obj.section)) {
    const tool = toolForSection(obj.section);
    return {
      id: suiteTabId(obj.section),
      kind: 'suite',
      section: obj.section,
      title: typeof obj.title === 'string' && obj.title ? obj.title : (tool?.label ?? obj.section),
      icon: typeof obj.icon === 'string' ? obj.icon : tool?.glyph,
      ...(obj.params && typeof obj.params === 'object'
        ? { params: obj.params as Record<string, unknown> }
        : {}),
    };
  }
  if (obj.kind === 'panel' && typeof obj.viewId === 'string' && obj.viewId) {
    return {
      id: panelTabId(obj.viewId),
      kind: 'panel',
      viewId: obj.viewId,
      title: typeof obj.title === 'string' && obj.title ? obj.title : obj.viewId,
      ...(typeof obj.icon === 'string' ? { icon: obj.icon } : {}),
      ...(typeof obj.section === 'string' ? { section: obj.section } : {}),
      ...(obj.params && typeof obj.params === 'object'
        ? { params: obj.params as Record<string, unknown> }
        : {}),
    };
  }
  return null;
}

function loadState(): InterpIdeState {
  const fallback = defaultState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<InterpIdeState>;
    const tabs: IdeTab[] = [];
    const seen = new Set<string>();
    if (Array.isArray(parsed.tabs)) {
      for (const item of parsed.tabs) {
        const tab = sanitizeTab(item);
        if (tab && !seen.has(tab.id)) {
          seen.add(tab.id);
          tabs.push(tab);
        }
      }
    }
    if (tabs.length === 0) return fallback;
    const activeTabId =
      typeof parsed.activeTabId === 'string' && seen.has(parsed.activeTabId)
        ? parsed.activeTabId
        : tabs[0].id;
    const splitTabId =
      typeof parsed.splitTabId === 'string' &&
      seen.has(parsed.splitTabId) &&
      parsed.splitTabId !== activeTabId
        ? parsed.splitTabId
        : null;
    const bottomTab: BottomDrawerTab = parsed.bottomTab === 'repl' ? 'repl' : 'terminal';
    return {
      tabs,
      activeTabId,
      splitTabId,
      splitFraction:
        typeof parsed.splitFraction === 'number'
          ? clamp(parsed.splitFraction, MIN_SPLIT_FRACTION, MAX_SPLIT_FRACTION)
          : DEFAULT_SPLIT_FRACTION,
      focusedSide: splitTabId && parsed.focusedSide === 'split' ? 'split' : 'primary',
      bottomOpen: typeof parsed.bottomOpen === 'boolean' ? parsed.bottomOpen : false,
      bottomTab,
      bottomHeight:
        typeof parsed.bottomHeight === 'number'
          ? clamp(Math.round(parsed.bottomHeight), MIN_BOTTOM_HEIGHT, MAX_BOTTOM_HEIGHT)
          : DEFAULT_BOTTOM_HEIGHT,
    };
  } catch {
    return fallback;
  }
}

function saveState(next: InterpIdeState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage errors in restricted environments */
  }
}

let state: InterpIdeState = loadState();
const listeners = new Set<() => void>();

function setState(next: InterpIdeState): void {
  state = next;
  saveState(state);
  listeners.forEach((fn) => fn());
}

export const interpIdeStore = {
  get: (): InterpIdeState => state,
  subscribe: (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export function useInterpIdeState(): InterpIdeState {
  return useSyncExternalStore(interpIdeStore.subscribe, interpIdeStore.get, interpIdeStore.get);
}

function upsertTab(tab: IdeTab): IdeTab[] {
  const existingIdx = state.tabs.findIndex((t) => t.id === tab.id);
  if (existingIdx === -1) return [...state.tabs, tab];
  const existing = state.tabs[existingIdx];
  const mergedParams =
    existing.params || tab.params
      ? { ...(existing.params ?? {}), ...(tab.params ?? {}) }
      : undefined;
  const nextTab: IdeTab =
    tab.kind === 'suite'
      ? { ...tab, ...(mergedParams ? { params: mergedParams } : {}) }
      : {
          ...tab,
          section: tab.section ?? (existing.kind === 'panel' ? existing.section : undefined),
          ...(mergedParams ? { params: mergedParams } : {}),
        };
  const copy = [...state.tabs];
  copy[existingIdx] = nextTab;
  return copy;
}

export interface OpenIdeTabOpts {
  split?: boolean;
  splitWith?: SuiteSection | null;
  params?: Record<string, unknown>;
  section?: string;
}

/** Open or focus a suite section tab inside the unified IDE center stage. */
export function openIdeSuiteTab(section: SuiteSection, opts?: OpenIdeTabOpts): string {
  const tab = makeSuiteTab(section, opts?.params);
  let tabs = upsertTab(tab);

  if (opts?.split) {
    if (tab.id !== state.activeTabId) {
      setState({
        ...state,
        tabs,
        splitTabId: tab.id,
        focusedSide: 'split',
      });
      return tab.id;
    }
  }

  let nextActive = tab.id;
  let nextSplit = state.splitTabId;
  let nextFocused: 'primary' | 'split' = 'primary';

  if (opts && 'splitWith' in opts) {
    if (opts.splitWith && opts.splitWith !== section) {
      const companion = makeSuiteTab(opts.splitWith);
      tabs = upsertTabInList(tabs, companion);
      nextSplit = companion.id;
    } else {
      nextSplit = null;
    }
  } else if (nextSplit === tab.id) {
    // Switching onto a tab already visible in the right split keeps both panes
    // visible and shifts focus to the split pane instead of collapsing it.
    nextActive = state.activeTabId;
    nextFocused = 'split';
  }

  setState({
    ...state,
    tabs,
    activeTabId: nextActive,
    splitTabId: nextSplit && nextSplit !== nextActive ? nextSplit : null,
    focusedSide: nextSplit && nextSplit !== nextActive ? nextFocused : 'primary',
  });
  return tab.id;
}

function upsertTabInList(list: IdeTab[], tab: IdeTab): IdeTab[] {
  const idx = list.findIndex((t) => t.id === tab.id);
  if (idx === -1) return [...list, tab];
  const copy = [...list];
  copy[idx] = tab;
  return copy;
}

/** Open an existing IDE tab id (single click from the tab strip). */
export function activateIdeTab(tabId: string): void {
  if (!state.tabs.some((t) => t.id === tabId)) return;
  if (state.splitTabId === tabId) {
    setState({ ...state, focusedSide: 'split' });
    return;
  }
  setState({
    ...state,
    activeTabId: tabId,
    focusedSide: 'primary',
  });
}

/**
 * Route ANY view open request into the unified 5-part IDE surface.
 * Nothing is ever placed into dashboard `docks`.
 */
export function openIdePanel(viewId: string, opts?: OpenIdeTabOpts): string {
  // 1. Bottom drawer targets (Terminal / Python REPL)
  if (viewId === 'terminal.instance') {
    setBottomPanel({ open: true, tab: 'terminal' });
    return BOTTOM_TERMINAL_INSTANCE_ID;
  }
  if (viewId === 'repl.console') {
    setBottomPanel({ open: true, tab: 'repl' });
    return BOTTOM_REPL_INSTANCE_ID;
  }

  // 2. Right Orchestrator Agent dock targets
  if (viewId === 'agent.chat' || viewId === 'interp.ask') {
    setInterpDockState({ open: true });
    return ORCHESTRATOR_DOCK_INSTANCE_ID;
  }

  // 3. Interpretability Suite view or embedded `interp.<section>` view
  if (viewId === SUITE_VIEW) {
    const sec = isSuiteSection(opts?.section) ? opts.section : SUITE_SECTIONS.home;
    return openIdeSuiteTab(sec, opts);
  }
  if (viewId.startsWith('interp.')) {
    const candidate = viewId.slice('interp.'.length);
    if (isSuiteSection(candidate)) {
      return openIdeSuiteTab(candidate, opts);
    }
  }

  // 4. Retired / merged view aliases
  const alias = VIEW_ALIASES[viewId];
  if (alias) {
    if (alias.kind === 'region') {
      if (alias.regionViewId === 'interp.ask') {
        setInterpDockState({ open: true });
        return ORCHESTRATOR_DOCK_INSTANCE_ID;
      }
      // Route flow library or outline region aliases into Code & Files workbench.
      return openIdePanel(WORKBENCH_VIEW, opts);
    }
    // Note: keep `files.tree` routed to Code & Files workbench in this IDE rather
    // than Explorer's dashboard section so file editing + code + terminal feel native.
    if (viewId === 'files.tree') {
      return openIdePanel(WORKBENCH_VIEW, opts);
    }
    return openIdePanel(alias.viewId, {
      ...opts,
      section: opts?.section ?? alias.section,
    });
  }

  // 5. Companion panels (Lab, Datasets, Training, Notebook, Research, KB, Browser,
  // Code & Files IDE Workbench, Settings, etc.) -> unified Center Editor Stage tab.
  const tab = makePanelTab(viewId, {
    section: opts?.section,
    params: opts?.params,
  });
  const tabs = upsertTab(tab);

  if (opts?.split && tab.id !== state.activeTabId) {
    setState({
      ...state,
      tabs,
      splitTabId: tab.id,
      focusedSide: 'split',
    });
    return tab.id;
  }

  if (state.splitTabId === tab.id) {
    setState({
      ...state,
      tabs,
      focusedSide: 'split',
    });
    return tab.id;
  }

  setState({
    ...state,
    tabs,
    activeTabId: tab.id,
    splitTabId: state.splitTabId === tab.id ? null : state.splitTabId,
    focusedSide: 'primary',
  });
  return tab.id;
}

/** Close a center stage tab by id, keeping at least one tab open. */
export function closeIdeTab(tabId: string): void {
  if (state.tabs.length <= 1) {
    const only = state.tabs[0];
    if (only?.id === suiteTabId(SUITE_SECTIONS.home)) return;
    const home = makeSuiteTab(SUITE_SECTIONS.home);
    setState({
      ...state,
      tabs: [home],
      activeTabId: home.id,
      splitTabId: null,
      focusedSide: 'primary',
    });
    return;
  }

  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const remaining = state.tabs.filter((t) => t.id !== tabId);

  let nextActive = state.activeTabId;
  let nextSplit = state.splitTabId;

  if (tabId === state.activeTabId) {
    nextActive =
      nextSplit && remaining.some((t) => t.id === nextSplit)
        ? nextSplit
        : (remaining[Math.min(idx, remaining.length - 1)]?.id ?? remaining[0].id);
    if (nextSplit === nextActive) nextSplit = null;
  } else if (tabId === nextSplit) {
    nextSplit = null;
  }

  setState({
    ...state,
    tabs: remaining,
    activeTabId: nextActive,
    splitTabId: nextSplit,
    focusedSide: nextSplit ? 'primary' : 'primary',
  });
}

/** Split a specific tab id beside the primary active tab (or toggle off if same). */
export function splitIdeWith(tabId: string): void {
  if (!state.tabs.some((t) => t.id === tabId)) return;
  if (tabId === state.activeTabId) return;
  setState({
    ...state,
    splitTabId: state.splitTabId === tabId ? null : tabId,
    focusedSide: state.splitTabId === tabId ? 'primary' : 'split',
  });
}

/** Close the secondary split pane, keeping the primary pane open. */
export function closeIdeSplit(): void {
  if (!state.splitTabId) return;
  setState({ ...state, splitTabId: null, focusedSide: 'primary' });
}

/** Swap primary and split panes in side-by-side mode. */
export function swapIdeSplit(): void {
  if (!state.splitTabId) return;
  setState({
    ...state,
    activeTabId: state.splitTabId,
    splitTabId: state.activeTabId,
    focusedSide: state.focusedSide === 'primary' ? 'split' : 'primary',
  });
}

export function setIdeSplitFraction(fraction: number): void {
  setState({
    ...state,
    splitFraction: clamp(fraction, MIN_SPLIT_FRACTION, MAX_SPLIT_FRACTION),
  });
}

export function setFocusedIdeSide(side: 'primary' | 'split'): void {
  if (!state.splitTabId && side === 'split') return;
  if (state.focusedSide === side) return;
  setState({ ...state, focusedSide: side });
}

export function setBottomPanel(patch: {
  open?: boolean;
  tab?: BottomDrawerTab;
  height?: number;
}): void {
  const nextHeight =
    patch.height !== undefined
      ? clamp(Math.round(patch.height), MIN_BOTTOM_HEIGHT, MAX_BOTTOM_HEIGHT)
      : state.bottomHeight;
  setState({
    ...state,
    bottomOpen: patch.open ?? state.bottomOpen,
    bottomTab: patch.tab ?? state.bottomTab,
    bottomHeight: nextHeight,
  });
}

export function toggleBottomPanel(tab?: BottomDrawerTab): void {
  if (tab && state.bottomOpen && state.bottomTab !== tab) {
    setBottomPanel({ open: true, tab });
    return;
  }
  setBottomPanel({ open: !state.bottomOpen, ...(tab ? { tab } : {}) });
}

export function resetInterpIdeStoreForTest(): void {
  setState(defaultState());
}
