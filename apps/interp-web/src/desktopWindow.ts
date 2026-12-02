import {
  desktopBridge,
  desktopInvoke as invoke,
  type BrowserCdpEvent,
  type BrowserWebviewEvent,
  type WebviewBounds,
  type WindowControl,
} from '@horrible/core';

function eventHub<T>(name: string): (listener: (payload: T) => void) => () => void {
  const listeners = new Set<(payload: T) => void>();
  let started = false;
  return (listener) => {
    listeners.add(listener);
    if (!started) {
      started = true;
      desktopBridge()?.listen(name, (payload) => listeners.forEach((fn) => fn(payload as T)));
    }
    return () => {
      listeners.delete(listener);
    };
  };
}

const onWebviewEvent = eventHub<BrowserWebviewEvent>('browser-webview');
const onCdpEvent = eventHub<BrowserCdpEvent>('browser-cdp');

let zoom = 1;
const scaled = (b: WebviewBounds): WebviewBounds =>
  zoom === 1 ? b : { x: b.x * zoom, y: b.y * zoom, width: b.width * zoom, height: b.height * zoom };

export function createDesktopWindowControl(): WindowControl {
  return {
    setZoom: async (factor) => {
      zoom = await invoke<number>('window_set_zoom', { factor });
      return zoom;
    },
    isFullscreen: () => invoke<boolean>('window_is_fullscreen'),
    setFullscreen: (value) => invoke<boolean>('window_set_fullscreen', { value }),
    toggleFullscreen: () => invoke<boolean>('window_toggle_fullscreen'),
    minimize: () => invoke<void>('window_minimize'),
    isMaximized: () => invoke<boolean>('window_is_maximized'),
    toggleMaximize: () => invoke<boolean>('window_toggle_maximize'),
    close: () => invoke<void>('window_close'),
    startResizeDragging: (edge) =>
      invoke<void>('window_start_resize_dragging', { direction: edge }),
    openBrowserWindow: (url) => invoke<void>('browser_open_url', { url }),
    browserWebview: {
      create: (id, url, bounds, popoutId) =>
        invoke<void>('create_browser_webview', {
          id,
          url,
          bounds: scaled(bounds),
          popoutId: popoutId ?? null,
        }),
      attach: (id, popoutId) => invoke<void>('attach_browser_webview', { id, popoutId }),
      updateBounds: (id, bounds) =>
        invoke<void>('update_browser_webview_bounds', { id, bounds: scaled(bounds) }),
      setVisible: (id, visible) => invoke<void>('set_browser_webview_visible', { id, visible }),
      navigate: (id, url) => invoke<void>('navigate_browser_webview', { id, url }),
      close: (id) => invoke<void>('close_browser_webview', { id }),
      allowLocal: (url, id) => invoke<void>('allow_browser_local', { url, id }),
      closeAll: () => invoke<void>('close_all_browser_webviews'),
      onEvent: onWebviewEvent,
      cdp: {
        call: <T>(id: string, method: string, params?: Record<string, unknown>) =>
          invoke<T>('cdp_browser_webview', { id, method, params: params ?? {} }),
        subscribe: (id, event) => invoke<void>('subscribe_browser_webview_cdp', { id, event }),
        onEvent: onCdpEvent,
        openDevtools: (id) => invoke<void>('open_browser_webview_devtools', { id }),
      },
    },
  };
}
