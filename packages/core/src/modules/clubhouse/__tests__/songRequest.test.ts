import { describe, expect, it, vi } from 'vitest';

import {
  formatCandidateTitle,
  MAX_SEARCH_CANDIDATE_ATTEMPTS,
  pickCandidatesToTry,
  resolveFirstPlayableTrack,
  type DownloadedTrack,
  type SongSearchCandidate,
} from '../songRequest';

describe('songRequest helpers', () => {
  it('picks up to 3 candidates for text searches and 1 for an explicit ytId', () => {
    const many: SongSearchCandidate[] = [
      { ref: 'a', title: 'A' },
      { ref: 'b', title: 'B' },
      { ref: 'c', title: 'C' },
      { ref: 'd', title: 'D' },
    ];

    expect(pickCandidatesToTry(many, '', 'mix')).toHaveLength(MAX_SEARCH_CANDIDATE_ATTEMPTS);
    expect(pickCandidatesToTry(many, '', 'mix').map((c) => c.ref)).toEqual(['a', 'b', 'c']);
    expect(pickCandidatesToTry(many, 'explicit123', 'explicit123')).toEqual([many[0]]);
    expect(pickCandidatesToTry(undefined, 'explicit123', 'explicit123')).toEqual([
      {
        source: 'youtube',
        ref: 'explicit123',
        url: 'https://www.youtube.com/watch?v=explicit123',
      },
    ]);
    expect(pickCandidatesToTry([], '', 'mix')).toEqual([]);
  });

  it('formats candidate titles with artist when present', () => {
    expect(formatCandidateTitle({ artist: 'DJ', title: 'Mix' }, 'fallback')).toBe('DJ - Mix');
    expect(formatCandidateTitle({ title: 'Mix' }, 'fallback')).toBe('Mix');
    expect(formatCandidateTitle(undefined, 'fallback')).toBe('fallback');
  });

  it('falls back to the next candidate when the first fails with HTTP 403', async () => {
    const candidates: SongSearchCandidate[] = [
      { ref: 'bad1', title: 'Bad Mix' },
      { ref: 'good2', artist: 'Rock 3', title: 'Arabic Mix Lebanon' },
    ];
    const onDownloading = vi.fn();

    const startDownload = vi.fn(async (cand: SongSearchCandidate): Promise<DownloadedTrack> => ({
      id: `id-${cand.ref}`,
      title: cand.title || '',
      artist: cand.artist || '',
      status: 'downloading',
    }));

    const pollTrack = vi.fn(async (trackId: string): Promise<DownloadedTrack> => {
      if (trackId === 'id-bad1') {
        return {
          id: trackId,
          title: 'Bad Mix',
          artist: '',
          status: 'failed',
          error: 'ERROR: unable to download video data: HTTP Error 403: Forbidden',
        };
      }
      return {
        id: trackId,
        title: 'Arabic Mix Lebanon',
        artist: 'Rock 3',
        status: 'ready',
      };
    });

    const result = await resolveFirstPlayableTrack({
      candidates,
      ytId: '',
      cleanQuery: 'lebanese mix',
      startDownload,
      pollTrack,
      onDownloading,
      pollIntervalMs: 0,
    });

    expect(result.track.id).toBe('id-good2');
    expect(result.displayTitle).toBe('Rock 3 - Arabic Mix Lebanon');
    expect(startDownload).toHaveBeenCalledTimes(2);
    expect(onDownloading).toHaveBeenNthCalledWith(1, 'Bad Mix', 0);
    expect(onDownloading).toHaveBeenNthCalledWith(2, 'Rock 3 - Arabic Mix Lebanon', 1);
  });

  it('rethrows the error when every candidate fails', async () => {
    const candidates: SongSearchCandidate[] = [
      { ref: 'bad1', title: 'Bad 1' },
      { ref: 'bad2', title: 'Bad 2' },
    ];

    await expect(
      resolveFirstPlayableTrack({
        candidates,
        ytId: '',
        cleanQuery: 'lebanese mix',
        startDownload: async (cand) => ({
          id: `id-${cand.ref}`,
          title: cand.title || '',
          artist: '',
          status: 'failed',
          error: `403 for ${cand.ref}`,
        }),
        pollTrack: async () => null,
        pollIntervalMs: 0,
      }),
    ).rejects.toThrow('403 for bad2');
  });
});
