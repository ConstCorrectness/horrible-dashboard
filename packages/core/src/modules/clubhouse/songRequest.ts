export interface SongSearchCandidate {
  source?: string;
  ref?: string;
  title?: string;
  artist?: string;
  url?: string;
  track_id?: string | null;
}

export interface DownloadedTrack {
  id: string;
  title: string;
  artist: string;
  status: string;
  error?: string | null;
}

export const MAX_SEARCH_CANDIDATE_ATTEMPTS = 3;

export function pickCandidatesToTry(
  candidates: SongSearchCandidate[] | undefined,
  ytId: string,
  _cleanQuery: string,
): SongSearchCandidate[] {
  if (ytId) {
    return [
      candidates?.[0] ?? {
        source: 'youtube',
        ref: ytId,
        url: `https://www.youtube.com/watch?v=${ytId}`,
      },
    ];
  }
  return (candidates ?? []).slice(0, MAX_SEARCH_CANDIDATE_ATTEMPTS);
}

export function formatCandidateTitle(
  cand: SongSearchCandidate | undefined,
  fallback: string,
): string {
  if (!cand) return fallback;
  if (cand.artist && cand.title) return `${cand.artist} - ${cand.title}`;
  return cand.title || fallback;
}

export async function resolveFirstPlayableTrack(opts: {
  candidates: SongSearchCandidate[];
  ytId: string;
  cleanQuery: string;
  startDownload: (cand: SongSearchCandidate) => Promise<DownloadedTrack>;
  pollTrack: (trackId: string) => Promise<DownloadedTrack | null>;
  onDownloading?: (displayTitle: string, attemptIndex: number) => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
}): Promise<{ track: DownloadedTrack; displayTitle: string }> {
  const {
    candidates,
    cleanQuery,
    startDownload,
    pollTrack,
    onDownloading,
    pollIntervalMs = 1200,
    timeoutMs = 180_000,
  } = opts;

  let lastError: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    const displayTitle = formatCandidateTitle(cand, cleanQuery);
    try {
      let track = await startDownload(cand);
      if (track.status !== 'ready') {
        onDownloading?.(displayTitle, i);
        const deadline = Date.now() + timeoutMs;
        while (track.status !== 'ready' && Date.now() < deadline) {
          if (track.status === 'failed') {
            throw new Error(track.error || 'Track download failed.');
          }
          await new Promise((r) => setTimeout(r, pollIntervalMs));
          const updated = await pollTrack(track.id);
          if (updated) {
            track = updated;
          }
        }
      }
      if (track.status !== 'ready') {
        throw new Error(`Timed out downloading "${displayTitle}".`);
      }
      return { track, displayTitle };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(lastError ? String(lastError) : 'Track download failed.');
}
