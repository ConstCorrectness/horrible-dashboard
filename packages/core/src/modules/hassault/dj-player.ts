/**
 * Browser Clubhouse DJ audio player for server-wide `!song` playback.
 */
import { apiUrl } from '../../origin';
import { mixer } from '../audio/engine';
import type { StripHandle } from '../audio/types';
import type { DjTrackState } from './session';

mixer.declareStrip({ id: 'hassault-dj', label: 'Clubhouse DJ' });

class HassaultDjPlayer {
  private audio: HTMLAudioElement | null = null;
  private strip: StripHandle | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private trackId = '';
  private muted = false;
  private volume = 0.45;
  private pendingUnlock = false;

  sync(track: DjTrackState | null): void {
    if (typeof Audio === 'undefined') return;
    if (!track) {
      this.stop();
      return;
    }
    const key = `${track.id}:${track.url}:${track.startedAt}`;
    if (key === this.trackId && this.audio) {
      return;
    }
    this.stop();
    this.trackId = key;
    const resolved = /^https?:\/\//i.test(track.url) ? track.url : apiUrl(track.url);
    const el = new Audio(resolved);
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.loop = false;
    el.muted = this.muted;
    el.volume = this.muted ? 0 : this.volume;

    try {
      this.strip = mixer.connectStrip('hassault-dj');
      const ctx = this.strip.context;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      this.sourceNode = ctx.createMediaElementSource(el);
      this.gainNode = ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.sourceNode.connect(this.gainNode);
      this.gainNode.connect(this.strip.input);
      // Routed through WebAudio strip rather than direct element speaker output.
      el.volume = 1;
    } catch {
      // Fallback to native HTMLAudioElement volume when WebAudio media-element routing is unavailable.
      this.strip?.release();
      this.strip = null;
      this.sourceNode = null;
      this.gainNode = null;
    }

    el.addEventListener(
      'loadedmetadata',
      () => {
        if (this.audio !== el) return;
        const elapsed = Math.max(0, (Date.now() - track.startedAt) / 1000);
        if (elapsed > 1 && Number.isFinite(el.duration) && elapsed < el.duration - 1) {
          try {
            el.currentTime = elapsed;
          } catch {
            /* stream not seekable yet */
          }
        }
      },
      { once: true },
    );

    this.audio = el;
    void el.play().catch(() => {
      this.armUnlock();
    });
  }

  private armUnlock(): void {
    if (this.pendingUnlock || typeof window === 'undefined') return;
    this.pendingUnlock = true;
    const resume = () => {
      this.pendingUnlock = false;
      window.removeEventListener('pointerdown', resume);
      window.removeEventListener('keydown', resume);
      if (this.strip?.context.state === 'suspended') {
        void this.strip.context.resume().catch(() => {});
      }
      if (this.audio && this.audio.paused) {
        void this.audio.play().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resume, { once: true });
    window.addEventListener('keydown', resume, { once: true });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.strip) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : this.volume, this.strip.context.currentTime);
    } else if (this.audio) {
      this.audio.muted = muted;
      this.audio.volume = muted ? 0 : this.volume;
    }
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.45));
    if (this.gainNode && this.strip) {
      this.gainNode.gain.setValueAtTime(
        this.muted ? 0 : this.volume,
        this.strip.context.currentTime,
      );
    } else if (this.audio) {
      this.audio.volume = this.muted ? 0 : this.volume;
    }
  }

  stop(): void {
    this.trackId = '';
    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
    try {
      this.sourceNode?.disconnect();
      this.gainNode?.disconnect();
    } catch {
      /* ignore already-disconnected nodes */
    }
    this.sourceNode = null;
    this.gainNode = null;
    this.strip?.release();
    this.strip = null;
  }
}

export const djPlayer = new HassaultDjPlayer();
