import { useEffect, useState } from 'react';
import { apiUrl } from '@horrible/core';
import {
  orderedNativeBuilds,
  parseDownloadCatalog,
  type NativeBuild,
  type NativePlatform,
} from '../download';

export interface StagedNativeEntry {
  platform: NativePlatform;
  build: NativeBuild;
}

/**
 * The native client builds this server has for download (ordered with the
 * visitor's OS first), or an empty list while asking / when none are staged.
 */
export function useNativeDownloads(): StagedNativeEntry[] {
  const [builds, setBuilds] = useState<StagedNativeEntry[]>([]);

  useEffect(() => {
    let live = true;
    fetch(apiUrl('/download/info'), { credentials: 'omit' })
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => {
        if (live) setBuilds(orderedNativeBuilds(parseDownloadCatalog(info)));
      })
      .catch(() => {
        /* no button */
      });
    return () => {
      live = false;
    };
  }, []);

  return builds;
}

export function useNativeDownload(): NativeBuild | null {
  const builds = useNativeDownloads();
  return builds[0]?.build ?? null;
}
