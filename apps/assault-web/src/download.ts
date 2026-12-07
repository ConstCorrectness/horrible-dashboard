/**
 * The native client builds this server offers for download, as `/download/info` says it.
 *
 * Asked rather than assumed: a deploy only advertises the platform binaries that
 * were actually built and staged, so a missing platform never produces a 404 link.
 * See `backend/games_server/downloads.py`.
 */

export type NativePlatform = 'windows' | 'linux';

export interface NativeBuild {
  /** Server-relative path of the file, always under `/download/`. */
  url: string;
  /** The client's version, or `''` when the server did not say. */
  version: string;
  sizeBytes: number;
}

export interface NativeDownloadCatalog {
  windows: NativeBuild | null;
  linux: NativeBuild | null;
}

function parseEntry(raw: unknown): NativeBuild | null {
  if (!raw || typeof raw !== 'object') return null;
  const { url, version, sizeBytes } = raw as Record<string, unknown>;
  if (typeof url !== 'string' || !/^\/download\/[\w.-]+$/.test(url)) return null;
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  return { url, version: typeof version === 'string' ? version : '', sizeBytes };
}

/**
 * The Windows build out of a `/download/info` answer, or null when there is
 * none to offer. Preserved for callers/tests inspecting Windows specifically.
 */
export function parseDownloadInfo(info: unknown): NativeBuild | null {
  if (!info || typeof info !== 'object') return null;
  return parseEntry((info as { windows?: unknown }).windows);
}

/**
 * All staged native builds (`windows` and `linux`) out of a `/download/info` answer.
 */
export function parseDownloadCatalog(info: unknown): NativeDownloadCatalog {
  if (!info || typeof info !== 'object') {
    return { windows: null, linux: null };
  }
  const obj = info as { windows?: unknown; linux?: unknown };
  return {
    windows: parseEntry(obj.windows),
    linux: parseEntry(obj.linux),
  };
}

/**
 * Order available native builds so the visitor's detected OS comes first when
 * both Windows and Linux binaries are staged on the server.
 */
export function orderedNativeBuilds(
  catalog: NativeDownloadCatalog,
  userAgent?: string,
): Array<{ platform: NativePlatform; build: NativeBuild }> {
  const ua = (
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  ).toLowerCase();
  const prefersLinux = ua.includes('linux') && !ua.includes('android');
  const order: NativePlatform[] = prefersLinux ? ['linux', 'windows'] : ['windows', 'linux'];
  const out: Array<{ platform: NativePlatform; build: NativeBuild }> = [];
  for (const platform of order) {
    const build = catalog[platform];
    if (build) out.push({ platform, build });
  }
  return out;
}
