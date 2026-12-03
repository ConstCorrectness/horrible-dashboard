// @vitest-environment happy-dom
/**
 * Unified 5-part Horrible Interp IDE stage & routing tests.
 *
 * Ensures that opening tools, panels, terminals, REPLs, and orchestrator chat
 * inside the standalone Horrible Interp workbench routes cleanly to the IDE's
 * center tabs/split stage, bottom drawer, or right orchestrator dock — never
 * into dashboard bottom/side docks.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@horrible/core', async () => {
  const dock = await import('../../../interp-dock');
  const controller = await import('../../../layout/controller');
  const reg = await import('../../../registry');
  const ideManifest = await import('../../ide/manifest');
  const ids = await import('../ids');
  const stageMod = await import('../stage');
  const tools = await import('../tools');
  return {
    isSuiteSection: stageMod.isSuiteSection,
    resolveView: controller.resolveView,
    setInterpDockState: dock.setInterpDockState,
    SUITE_SECTIONS: ids.SUITE_SECTIONS,
    SUITE_VIEW: ids.SUITE_VIEW,
    toolForSection: tools.toolForSection,
    VIEW_ALIASES: controller.VIEW_ALIASES,
    WORKBENCH_VIEW: ideManifest.WORKBENCH_VIEW,
    registry: reg.registry,
  };
});

import {
  getInterpStageHandler,
  interpDockStore,
  registerInterpStageHandler,
  setInterpDockState,
  type InterpStageMove,
} from '../../../interp-dock';
import { SUITE_SECTIONS, SUITE_VIEW } from '../ids';
import { closeSuiteTab, openSuiteTab, splitSuiteWith, swapSuiteSplit } from '../stage';
import {
  BOTTOM_REPL_INSTANCE_ID,
  BOTTOM_TERMINAL_INSTANCE_ID,
  ORCHESTRATOR_DOCK_INSTANCE_ID,
  closeIdeSplit,
  closeIdeTab,
  interpIdeStore,
  openIdePanel,
  openIdeSuiteTab,
  panelTabId,
  resetInterpIdeStoreForTest,
  suiteTabId,
  swapIdeSplit,
} from '../../../../../ui/src/interp/interp-ide-store';

describe('Horrible Interp IDE stage delegation', () => {
  afterEach(() => {
    registerInterpStageHandler(null);
  });

  it('delegates openSuiteTab, splitSuiteWith, swapSuiteSplit, and closeSuiteTab when registered', () => {
    const moves: InterpStageMove[] = [];
    registerInterpStageHandler((move) => {
      moves.push(move);
      return 'handled';
    });

    expect(
      openSuiteTab(SUITE_SECTIONS.lens, { splitWith: SUITE_SECTIONS.model }),
    ).toBe('handled');
    splitSuiteWith('any-suite-id', SUITE_SECTIONS.heads);
    swapSuiteSplit('any-suite-id');
    closeSuiteTab('any-suite-id', SUITE_SECTIONS.lens);

    expect(moves).toEqual([
      {
        kind: 'open',
        section: SUITE_SECTIONS.lens,
        splitWith: SUITE_SECTIONS.model,
        subTab: undefined,
        companionSubTab: undefined,
        params: undefined,
      },
      { kind: 'split', section: SUITE_SECTIONS.home, companion: SUITE_SECTIONS.heads },
      { kind: 'swap' },
      { kind: 'close', section: SUITE_SECTIONS.lens },
    ]);

    registerInterpStageHandler(null);
    expect(getInterpStageHandler()).toBeNull();
  });
});

describe('Unified IDE stage store routing', () => {
  beforeEach(() => {
    resetInterpIdeStoreForTest();
  });

  it('routes terminal and REPL panels to the single bottom drawer instead of new tabs', () => {
    const initialTabCount = interpIdeStore.get().tabs.length;

    expect(openIdePanel('terminal.instance')).toBe(BOTTOM_TERMINAL_INSTANCE_ID);
    expect(interpIdeStore.get().bottomOpen).toBe(true);
    expect(interpIdeStore.get().bottomTab).toBe('terminal');
    expect(interpIdeStore.get().tabs).toHaveLength(initialTabCount);

    expect(openIdePanel('repl.console')).toBe(BOTTOM_REPL_INSTANCE_ID);
    expect(interpIdeStore.get().bottomOpen).toBe(true);
    expect(interpIdeStore.get().bottomTab).toBe('repl');
    expect(interpIdeStore.get().tabs).toHaveLength(initialTabCount);
  });

  it('routes agent.chat and interp.ask to the right Orchestrator side panel', () => {
    setInterpDockState({ open: false });
    expect(openIdePanel('agent.chat')).toBe(ORCHESTRATOR_DOCK_INSTANCE_ID);
    expect(interpDockStore.get().open).toBe(true);

    setInterpDockState({ open: false });
    expect(openIdePanel('interp.ask')).toBe(ORCHESTRATOR_DOCK_INSTANCE_ID);
    expect(interpDockStore.get().open).toBe(true);
  });

  it('routes suite views, files.tree, and companion panels to center IDE tabs and supports splitting', () => {
    // Open a suite section via SUITE_VIEW
    openIdePanel(SUITE_VIEW, { section: SUITE_SECTIONS.lens });
    expect(interpIdeStore.get().activeTabId).toBe(suiteTabId(SUITE_SECTIONS.lens));

    // Embedded `interp.<section>` also opens in the center stage
    openIdePanel('interp.model', { split: true });
    expect(interpIdeStore.get().splitTabId).toBe(suiteTabId(SUITE_SECTIONS.model));

    // Swapping reverses primary and split tabs without losing either
    swapIdeSplit();
    expect(interpIdeStore.get().activeTabId).toBe(suiteTabId(SUITE_SECTIONS.model));
    expect(interpIdeStore.get().splitTabId).toBe(suiteTabId(SUITE_SECTIONS.lens));

    closeIdeSplit();
    expect(interpIdeStore.get().splitTabId).toBeNull();

    // `files.tree` resolves onto the full Code & Files workbench center tab
    const workbenchTabId = openIdePanel('files.tree');
    expect(workbenchTabId).toBe(panelTabId('ide.workbench'));
    expect(interpIdeStore.get().activeTabId).toBe(panelTabId('ide.workbench'));

    // Any companion view can open side-by-side via `split: true`
    const settingsId = openIdePanel('settings.home', { split: true });
    expect(settingsId).toBe(panelTabId('settings.home'));
    expect(interpIdeStore.get().splitTabId).toBe(panelTabId('settings.home'));

    // Closing tabs falls back cleanly and keeps at least Home open
    openIdeSuiteTab(SUITE_SECTIONS.home);
    for (const tab of [...interpIdeStore.get().tabs]) {
      closeIdeTab(tab.id);
    }
    expect(interpIdeStore.get().tabs).toHaveLength(1);
    expect(interpIdeStore.get().activeTabId).toBe(suiteTabId(SUITE_SECTIONS.home));
  });
});

describe('IDE shell stylesheet collision & row-layout guards', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const uiRoot = join(here, '..', '..', '..', '..', '..', 'ui', 'src');
  const shellCss = readFileSync(join(uiRoot, 'interp', 'interp-shell.css'), 'utf8');
  const globalStylesCss = readFileSync(join(uiRoot, 'styles.css'), 'utf8');

  it('defines zero .interp-* class collisions with global packages/ui/src/styles.css', () => {
    const shellClasses = [...new Set(shellCss.match(/\.(interp-[a-zA-Z0-9_-]+)/g) ?? [])].map(
      (s) => s.slice(1),
    );
    expect(shellClasses.length).toBeGreaterThan(10);
    const collisions = shellClasses.filter((cls) =>
      new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])`).test(globalStylesCss),
    );
    expect(collisions).toEqual([]);
  });

  it('explicitly locks horizontal flex-direction row on .interp-ide-main and .interp-stage-canvas', () => {
    expect(shellCss).toMatch(/\.interp-ide-main\s*\{[^}]*flex-direction:\s*row\b/s);
    expect(shellCss).toMatch(/\.interp-stage-canvas\s*\{[^}]*flex-direction:\s*row\b/s);
  });
});
