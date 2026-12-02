import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  agentModule,
  agentpediaModule,
  auditKeymap,
  bootFailed,
  bootReady,
  bootStep,
  BROWSER_CAPABILITIES,
  browserModule,
  codeModule,
  databaseModule,
  datasetsModule,
  desktopCapabilities,
  detectPlatform,
  discoverModule,
  docsModule,
  docviewerModule,
  editorModule,
  evalsModule,
  explorerModule,
  filesModule,
  flowModule,
  getSetting,
  gitModule,
  githubModule,
  hardwareModule,
  ideModule,
  initAgentManifestSync,
  initAgentRelay,
  initApprovalListener,
  initBackendOrigin,
  initCapabilities,
  initGraphicsQuality,
  initKeymapHost,
  initKeymapPreset,
  initTheme,
  initWebmlRelay,
  installCrossWindowObservers,
  installExternalLinkBridge,
  installGlobalShortcuts,
  interpretabilityModule,
  interpSuiteModule,
  isDesktopShell,
  kbModule,
  keymapModule,
  labModule,
  libraryModule,
  llamacppModule,
  loadKeymapOverrides,
  loadPlugins,
  loadSettings,
  localtrackModule,
  marketplaceModule,
  mcpModule,
  notebookModule,
  observabilityModule,
  registry,
  replModule,
  researchModule,
  scratchModule,
  searchModule,
  setGlobalShortcuts,
  setSetting,
  settingsModule,
  setWindowControl,
  skillsModule,
  storageModule,
  terminalModule,
  THEME_SETTING_KEY,
  trainingModule,
  trajectoriesModule,
  updatesModule,
  visualizerModule,
  webmlModule,
} from '@horrible/core';
import { InterpIdeRoot } from '@horrible/ui';

import { resolveBackendOrigin } from './desktopBackend';
import { createDesktopGlobalShortcuts } from './desktopShortcuts';
import { createDesktopWindowControl } from './desktopWindow';

async function boot(): Promise<void> {
  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root element');

  const reactRoot = createRoot(root);
  const desktop = isDesktopShell();

  reactRoot.render(
    <StrictMode>
      <InterpIdeRoot appTitle="Horrible Interp" />
    </StrictMode>,
  );

  if (desktop) {
    const origin = await bootStep('backend', 'Starting Horrible Interp backend', resolveBackendOrigin);
    if (origin) initBackendOrigin(origin);
  }

  const platform = detectPlatform();
  initKeymapHost({ platform, host: desktop ? 'desktop' : 'browser' });

  if (desktop) {
    initCapabilities(desktopCapabilities());
    installCrossWindowObservers();
    const control = createDesktopWindowControl();
    setWindowControl(control);
    void control.browserWebview?.closeAll().catch(() => {});
    setGlobalShortcuts(createDesktopGlobalShortcuts());
    installExternalLinkBridge();
  } else {
    initCapabilities(BROWSER_CAPABILITIES);
  }

  await bootStep('modules', 'Registering Interpretability IDE modules', () => {
    registry.register(agentModule);
    registry.register(scratchModule);
    registry.register(mcpModule);
    registry.register(skillsModule);
    registry.register(browserModule);
    registry.register(hardwareModule);
    registry.register(storageModule);
    registry.register(updatesModule);
    registry.register(interpretabilityModule);
    registry.register(labModule);
    registry.register(discoverModule);
    registry.register(evalsModule);
    registry.register(trajectoriesModule);
    registry.register(agentpediaModule);
    registry.register(llamacppModule);
    registry.register(observabilityModule);
    registry.register(marketplaceModule);
    registry.register(settingsModule);
    registry.register(keymapModule);
    registry.register(editorModule);
    registry.register(explorerModule);
    registry.register(filesModule);
    registry.register(codeModule);
    registry.register(gitModule);
    registry.register(githubModule);
    registry.register(terminalModule);
    registry.register(ideModule);
    registry.register(replModule);
    registry.register(databaseModule);
    registry.register(libraryModule);
    registry.register(docviewerModule);
    registry.register(kbModule);
    registry.register(researchModule);
    registry.register(searchModule);
    registry.register(trainingModule);
    registry.register(datasetsModule);
    registry.register(localtrackModule);
    registry.register(docsModule);
    registry.register(notebookModule);
    registry.register(webmlModule);
    registry.register(interpSuiteModule);
    registry.register(visualizerModule);
    registry.register(flowModule);
  });

  const settingsLoaded = bootStep('settings', 'Loading settings', loadSettings);
  const keymapLoaded = bootStep('keymap', 'Loading keybindings', loadKeymapOverrides);

  await bootStep('plugins', 'Loading plugins', loadPlugins);
  await settingsLoaded;

  if (!getSetting<string>(THEME_SETTING_KEY)) {
    void setSetting(THEME_SETTING_KEY, 'unsloth');
  }
  initTheme();
  initGraphicsQuality();

  await keymapLoaded;
  initKeymapPreset();
  if (import.meta.env.DEV) auditKeymap();
  installGlobalShortcuts();

  await bootStep('services', 'Connecting local runtimes & agent relay', () => {
    initAgentManifestSync();
    initAgentRelay();
    initWebmlRelay();
    initApprovalListener();
  });

  bootReady();
}

void boot().catch((err: unknown) => {
  console.error('[interp-boot] failed', err);
  const detailText = err instanceof Error ? (err.stack ?? err.message) : String(err);
  bootFailed(detailText);
  const root = document.getElementById('root');
  if (root && (!root.firstChild || root.querySelector('[data-static-splash]'))) {
    root.innerHTML =
      '<pre style="padding:16px;color:var(--danger,salmon);white-space:pre-wrap;font:13px/1.5 monospace">' +
      `Boot failed:\n${detailText.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c)}</pre>`;
  }
});
