import { desktopBridge, desktopInvoke, type GlobalShortcuts } from '@horrible/core';

export function createDesktopGlobalShortcuts(): GlobalShortcuts {
  let unlisten: (() => void) | null = null;
  let handler: (accelerator: string) => void = () => {};

  return {
    async register(accelerators, onTrigger) {
      handler = onTrigger;
      unlisten ??=
        desktopBridge()?.listen('global-shortcut', (payload) => {
          handler((payload as { accelerator: string }).accelerator);
        }) ?? null;
      await desktopInvoke<string[]>('shortcuts_register', { accelerators });
    },
    async unregisterAll() {
      await desktopInvoke<void>('shortcuts_unregister_all');
      unlisten?.();
      unlisten = null;
    },
  };
}
