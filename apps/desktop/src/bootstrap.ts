/**
 * Parameterized Electron desktop shell bootstrapper shared by `horrible-dashboard`
 * (`apps/desktop`) and `horrible-interp` (`apps/interp-desktop`).
 */
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  net,
  protocol,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BackendSupervisor, type BackendSupervisorOptions } from './backend.js';
import { CrashPolicy, crashPageHtml, describeCrash } from './crashPolicy.js';
import { popoutIdOf } from './popoutBounds.js';
import { PopoutWindows, popoutWindowOptions } from './popouts.js';
import { configureAppSession, startBrowserNetwork } from './sessions.js';
import { registerShortcuts, unregisterAllShortcuts } from './shortcuts.js';
import { checkForUpdate, installUpdate } from './updater.js';
import { isWebUrl, type Bounds } from './urls.js';
import { BrowserViews } from './webview.js';
import * as win from './window.js';

export interface DesktopAppConfig {
  appId: string;
  linuxDesktopId: string;
  title: string;
  appScheme: string;
  appHost: string;
  devUrl: string;
  buildDir: string;
  supervisorOptions?: BackendSupervisorOptions;
}

export function startDesktopApp(config: DesktopAppConfig): void {
  const APP_SCHEME = config.appScheme;
  const APP_ORIGIN = `${config.appScheme}://${config.appHost}`;
  const DEV_URL = config.devUrl;

  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox');
  }
  if (process.platform === 'linux') {
    app.commandLine.appendSwitch(
      'enable-features',
      'GlobalShortcutsPortal,WebRTCPipeWireCapturer',
    );
  }

  if (process.platform === 'win32') {
    app.setAppUserModelId(config.appId);
  }
  if (process.platform === 'linux') {
    const userData = app.getPath('userData');
    app.setName(config.linuxDesktopId);
    app.setPath('userData', userData);
  }

  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);

  const packaged = app.isPackaged;
  const pageUrl = packaged ? `${APP_ORIGIN}/index.html` : DEV_URL;
  const pageOrigin = new URL(pageUrl).origin;

  function isAppOrigin(url: string): boolean {
    try {
      return new URL(url).origin === pageOrigin;
    } catch {
      return false;
    }
  }

  const supervisor = new BackendSupervisor(
    packaged ? process.resourcesPath : null,
    config.supervisorOptions,
  );
  let mainWindow: BrowserWindow | null = null;
  let views: BrowserViews | null = null;
  let popouts: PopoutWindows | null = null;

  async function main(): Promise<void> {
    app.on('second-instance', () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    });

    supervisor.start();

    await app.whenReady();
    Menu.setApplicationMenu(null);
    configureAppSession(isAppOrigin);
    await startBrowserNetwork();
    if (packaged) serveUi();
    registerCommands();
    createWindow();
  }

  function serveUi(): void {
    const root = path.join(process.resourcesPath, 'web');
    protocol.handle(APP_SCHEME, async (request) => {
      const { host, pathname } = new URL(request.url);
      if (host !== config.appHost) return new Response('not found', { status: 404 });
      const relative = path.normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
      const file = path.join(root, relative || 'index.html');
      if (file !== root && !file.startsWith(root + path.sep)) {
        return new Response('forbidden', { status: 403 });
      }
      const response = await net.fetch(pathToFileURL(file).toString()).catch(() => null);
      if (response?.ok) return response;
      return net.fetch(pathToFileURL(path.join(root, 'index.html')).toString());
    });
  }

  function windowIcon(): string | undefined {
    if (!packaged) return path.join(config.buildDir, 'icon.png');
    if (process.platform === 'linux') return path.join(process.resourcesPath, 'icon.png');
    return undefined;
  }

  function createWindow(): void {
    const window = new BrowserWindow({
      title: config.title,
      width: 1360,
      height: 860,
      minWidth: 640,
      minHeight: 480,
      frame: false,
      backgroundColor: '#11111b',
      show: false,
      icon: windowIcon(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    mainWindow = window;
    if (process.platform === 'win32' && !packaged) {
      window.setAppDetails({
        appId: config.appId,
        appIconPath: path.join(config.buildDir, 'icon.ico'),
        appIconIndex: 0,
        relaunchCommand: `"${process.execPath}" "${app.getAppPath()}"`,
        relaunchDisplayName: config.title,
      });
    }
    popouts = new PopoutWindows(window, (payload) => {
      if (!window.isDestroyed()) window.webContents.send('popout', payload);
    });
    const windowFor = (popoutId: string | null) =>
      popoutId === null ? window : (popouts?.get(popoutId) ?? null);
    views = new BrowserViews(windowFor, (channel, payload) => {
      if (!window.isDestroyed()) window.webContents.send(channel, payload);
    });

    window.once('ready-to-show', () => window.show());
    window.on('close', () => popouts?.closeAll());
    window.on('closed', () => {
      mainWindow = null;
      views = null;
      popouts = null;
    });

    const wc = window.webContents;
    wc.setWindowOpenHandler(({ url, frameName }) => {
      if (url === 'about:blank' && popoutIdOf(frameName) !== null) {
        return { action: 'allow', overrideBrowserWindowOptions: popoutWindowOptions() };
      }
      if (isWebUrl(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('did-create-window', (child, { frameName }) => {
      const id = popoutIdOf(frameName);
      if (id !== null && popouts) popouts.adopt(id, child);
      else child.close();
    });
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) popouts?.closeAll();
    });
    wc.on('will-navigate', (event, url) => {
      if (isAppOrigin(url)) return;
      event.preventDefault();
      if (isWebUrl(url)) void shell.openExternal(url);
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    if (!packaged) {
      wc.on('before-input-event', (_e, input) => {
        const devtools =
          input.type === 'keyDown' &&
          (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'));
        if (devtools) wc.toggleDevTools();
      });
    }
    const crashes = new CrashPolicy();
    wc.on('render-process-gone', (_e, details) => {
      popouts?.closeAll();
      if (details.reason === 'clean-exit') return;
      console.error(`[desktop] ${describeCrash(details)}`);
      if (window.isDestroyed()) return;
      const decision = crashes.onCrash(Date.now());
      if (decision.action === 'give-up') {
        console.error('[desktop] the UI crashed repeatedly; showing the crash page');
        void window.loadURL(
          `data:text/html;charset=utf-8,${encodeURIComponent(crashPageHtml(details, pageUrl))}`,
        );
        return;
      }
      setTimeout(() => {
        if (!window.isDestroyed()) void loadPage(window);
      }, decision.delayMs);
    });
    let hungAt = 0;
    window.on('unresponsive', () => {
      hungAt = Date.now();
      console.warn('[desktop] the UI stopped responding');
    });
    window.on('responsive', () => {
      if (hungAt) console.warn(`[desktop] the UI responded again after ${Date.now() - hungAt} ms`);
      hungAt = 0;
    });

    void loadPage(window);
  }

  async function loadPage(window: BrowserWindow): Promise<void> {
    const deadline = Date.now() + (packaged ? 0 : 60_000);
    for (;;) {
      try {
        await window.loadURL(pageUrl);
        return;
      } catch (err) {
        if (window.isDestroyed()) return;
        if (Date.now() > deadline) {
          const message = `Could not load the UI from ${pageUrl}: ${String(err)}`;
          console.error(`[desktop] ${message}`);
          void window.loadURL(`data:text/plain;charset=utf-8,${encodeURIComponent(message)}`);
          window.show();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  type Args = Record<string, unknown>;
  type Command = (args: Args, window: BrowserWindow) => unknown;

  const str = (args: Args, key: string): string => {
    const v = args[key];
    if (typeof v !== 'string') throw new Error(`\`${key}\` must be a string`);
    return v;
  };
  const bool = (args: Args, key: string): boolean => {
    const v = args[key];
    if (typeof v !== 'boolean') throw new Error(`\`${key}\` must be a boolean`);
    return v;
  };
  const bounds = (args: Args): Bounds => {
    const b = args.bounds as Partial<Bounds> | undefined;
    if (!b || typeof b !== 'object') throw new Error('`bounds` is required');
    return { x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height) };
  };
  const popoutArg = (args: Args): string | null => {
    const v = args.popoutId;
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string') throw new Error('`popoutId` must be a string or null');
    return v;
  };
  const browserViews = (): BrowserViews => {
    if (!views) throw new Error('the window is gone');
    return views;
  };

  const COMMANDS: Record<string, Command> = {
    backend_status: () => supervisor.getStatus(),

    window_is_fullscreen: (_a, w) => w.isFullScreen(),
    window_set_fullscreen: (a, w) => win.setFullscreen(w, bool(a, 'value')),
    window_toggle_fullscreen: (_a, w) => win.toggleFullscreen(w),
    window_minimize: (_a, w) => w.minimize(),
    window_is_maximized: (_a, w) => w.isMaximized(),
    window_toggle_maximize: (_a, w) => win.toggleMaximize(w),
    window_close: (_a, w) => w.close(),
    window_set_zoom: (a, w) => {
      const factor = win.setZoom(w, Number(a.factor));
      popouts?.setZoom(factor);
      return factor;
    },
    window_start_resize_dragging: () => win.startResizeDragging(),
    browser_open_url: (a) => win.openBrowserWindow(str(a, 'url')),
    open_external: (a) => win.openExternal(str(a, 'url')),
    open_path: (a) => win.openPath(str(a, 'path')),

    create_browser_webview: (a) =>
      browserViews().create(str(a, 'id'), str(a, 'url'), bounds(a), popoutArg(a)),
    attach_browser_webview: (a) => browserViews().attachTo(str(a, 'id'), popoutArg(a)),
    update_browser_webview_bounds: (a) => browserViews().updateBounds(str(a, 'id'), bounds(a)),
    set_browser_webview_visible: (a) => browserViews().setVisible(str(a, 'id'), bool(a, 'visible')),
    navigate_browser_webview: (a) => browserViews().navigate(str(a, 'id'), str(a, 'url')),
    close_browser_webview: (a) => browserViews().close(str(a, 'id')),
    allow_browser_local: (a) =>
      browserViews().allowLocal(str(a, 'url'), typeof a.id === 'string' ? a.id : undefined),
    close_all_browser_webviews: () => browserViews().closeAll(),
    cdp_browser_webview: (a) =>
      browserViews().cdpCall(str(a, 'id'), str(a, 'method'), (a.params as Args | undefined) ?? {}),
    subscribe_browser_webview_cdp: (a) => browserViews().cdpSubscribe(str(a, 'id'), str(a, 'event')),
    open_browser_webview_devtools: (a) => browserViews().openDevtools(str(a, 'id')),

    shortcuts_register: (a, w) => {
      const accelerators = Array.isArray(a.accelerators) ? a.accelerators.map(String) : [];
      return registerShortcuts(accelerators, (accelerator) => {
        if (!w.isDestroyed()) w.webContents.send('global-shortcut', { accelerator });
      });
    },
    shortcuts_unregister_all: () => unregisterAllShortcuts(),

    updater_check: (a) => checkForUpdate(str(a, 'channel')),
    updater_install: (a) => installUpdate(str(a, 'channel'), () => supervisor.shutdown()),
  };

  function registerCommands(): void {
    ipcMain.handle(
      'desktop:invoke',
      async (event: IpcMainInvokeEvent, name: unknown, args: unknown) => {
        try {
          const window = mainWindow;
          if (
            !window ||
            event.sender !== window.webContents ||
            !isAppOrigin(event.senderFrame?.url ?? '')
          ) {
            throw new Error('not allowed from this page');
          }
          const command = typeof name === 'string' ? COMMANDS[name] : undefined;
          if (!command) throw new Error(`unknown command: ${String(name)}`);
          const value = await command((args ?? {}) as Args, window);
          return { ok: true, value: value ?? null };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    );
  }

  app.on('window-all-closed', () => app.quit());

  let quitting = false;
  app.on('will-quit', (event) => {
    unregisterAllShortcuts();
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void supervisor.shutdown().finally(() => app.quit());
  });

  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    void main();
  }
}
