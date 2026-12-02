import { desktopInvoke } from '@horrible/core';

interface BackendStatus {
  state: 'starting' | 'ready' | 'failed' | 'unavailable';
  origin: string | null;
  error: string | null;
}

const WEDGED_SUPERVISOR_TIMEOUT_MS = 180_000;

export async function resolveBackendOrigin(): Promise<string | null> {
  const deadline = Date.now() + WEDGED_SUPERVISOR_TIMEOUT_MS;
  for (;;) {
    try {
      const status = await desktopInvoke<BackendStatus>('backend_status');
      if (status.state === 'ready') return status.origin;
      if (status.state === 'failed' || status.state === 'unavailable') {
        if (status.error) console.error('[backend]', status.state, status.error);
        return null;
      }
    } catch (err) {
      console.error('[backend] backend_status failed', err);
      return null;
    }
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
