import { useEffect, useState, useSyncExternalStore } from 'react';

import { setSetting, useSetting } from '../../../settings';
import {
  ensureLoaded,
  getInputs,
  getState,
  mixerVersion,
  refreshDevices,
  setInputDevice,
  subscribeMixer,
} from '../../audio/store';
import { keyLabel, parseControls } from '../controls';
import { lobbyVoice, type VoiceView } from '../lobby-voice';
import { PUSH_TO_TALK_KEY, styles as panel } from '../menu-panels';

const CONTROLS_KEY = 'hassault.controls';
const MONO = 'var(--font-mono, ui-monospace, monospace)';

export function VoiceCommsPanel() {
  const [voice, setVoice] = useState<VoiceView>(() => lobbyVoice.current);
  const pushToTalk = useSetting<boolean>(PUSH_TO_TALK_KEY) ?? false;
  const rawControls = useSetting<string>(CONTROLS_KEY);
  const controls = parseControls(rawControls);
  const pttKey = keyLabel(controls.voice[0] ?? 'KeyV');

  useSyncExternalStore(subscribeMixer, mixerVersion, mixerVersion);
  const inputs = getInputs();
  const selectedInputId = getState()?.inputDeviceId ?? '';

  useEffect(() => {
    const unsub = lobbyVoice.subscribe(setVoice);
    void ensureLoaded().catch(() => {});
    return unsub;
  }, []);

  useEffect(() => {
    lobbyVoice.setPushToTalk(pushToTalk);
  }, [pushToTalk]);

  const transmitting = lobbyVoice.transmitting;
  const activeBarWidth = `${Math.round(Math.min(1, voice.micLevel) * 100)}%`;

  return (
    <div
      style={{
        background: '#16181D',
        border: '1px solid #262934',
        borderRadius: 6,
        padding: '0.85rem 1rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.75rem',
        color: '#f1f5f9',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.04)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <h4 style={{ margin: 0, fontSize: '0.88rem', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
            Voice & Microphone
          </h4>
          {voice.active && (
            <span
              style={{
                fontFamily: MONO,
                fontSize: '0.68rem',
                padding: '0.15rem 0.45rem',
                borderRadius: 999,
                background: transmitting
                  ? 'rgba(52, 211, 153, 0.16)'
                  : voice.muted
                    ? 'rgba(248, 113, 113, 0.16)'
                    : 'rgba(148, 163, 184, 0.14)',
                color: transmitting ? '#34d399' : voice.muted ? '#f87171' : '#cbd5e1',
              }}
            >
              {voice.muted
                ? 'MUTED'
                : transmitting
                  ? 'TRANSMITTING'
                  : pushToTalk
                    ? `HOLD [${pttKey}]`
                    : 'OPEN MIC'}
            </span>
          )}
        </div>

        {!voice.active ? (
          <button
            type="button"
            disabled={voice.starting}
            onClick={() => void lobbyVoice.start()}
            style={{
              ...panel.choice,
              ...panel.choiceActive,
              padding: '0 0.75rem',
            }}
          >
            {voice.starting ? 'Opening mic…' : 'Connect Mic'}
          </button>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
            {pushToTalk && !voice.muted && (
              <button
                type="button"
                aria-pressed={voice.talking}
                onPointerDown={() => lobbyVoice.setTalking(true)}
                onPointerUp={() => lobbyVoice.setTalking(false)}
                onPointerLeave={() => lobbyVoice.setTalking(false)}
                onPointerCancel={() => lobbyVoice.setTalking(false)}
                style={{
                  ...panel.choice,
                  ...(voice.talking ? panel.choiceActive : null),
                  padding: '0 0.65rem',
                }}
              >
                {voice.talking ? `Transmitting [${pttKey}]` : `Hold to Test [${pttKey}]`}
              </button>
            )}
            <button
              type="button"
              aria-pressed={voice.muted}
              onClick={() => lobbyVoice.setMuted(!voice.muted)}
              style={{
                ...panel.choice,
                ...(voice.muted ? panel.choiceActive : null),
                padding: '0 0.65rem',
              }}
            >
              {voice.muted ? 'Unmute Mic' : 'Mute Mic'}
            </button>
            <button
              type="button"
              aria-pressed={voice.deafened}
              onClick={() => lobbyVoice.setDeafened(!voice.deafened)}
              style={{
                ...panel.choice,
                ...(voice.deafened ? panel.choiceActive : null),
                padding: '0 0.65rem',
              }}
            >
              {voice.deafened ? 'Undeafen' : 'Deafen'}
            </button>
            <button
              type="button"
              onClick={() => lobbyVoice.stop()}
              style={{ ...panel.choice, padding: '0 0.65rem' }}
            >
              Disconnect
            </button>
          </div>
        )}
      </div>

      {voice.error && (
        <div style={{ fontSize: '0.74rem', color: '#f87171', fontFamily: MONO }}>{voice.error}</div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.75rem' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-dim, #94a3b8)' }}>Activation Mode</span>
          <div style={{ display: 'flex', gap: '0.3rem' }}>
            <button
              type="button"
              aria-pressed={pushToTalk}
              onClick={() => {
                void setSetting(PUSH_TO_TALK_KEY, true).catch(() => {});
                lobbyVoice.setPushToTalk(true);
              }}
              style={{
                ...panel.choice,
                ...(pushToTalk ? panel.choiceActive : null),
                flex: 1,
                padding: '0 0.55rem',
              }}
            >
              Push-To-Talk [{pttKey}]
            </button>
            <button
              type="button"
              aria-pressed={!pushToTalk}
              onClick={() => {
                void setSetting(PUSH_TO_TALK_KEY, false).catch(() => {});
                lobbyVoice.setPushToTalk(false);
              }}
              style={{
                ...panel.choice,
                ...(!pushToTalk ? panel.choiceActive : null),
                flex: 1,
                padding: '0 0.55rem',
              }}
            >
              Open Mic
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-dim, #94a3b8)' }}>Microphone Device</span>
          <div style={{ display: 'flex', gap: '0.3rem', alignItems: 'center' }}>
            <select
              aria-label="Microphone device"
              value={selectedInputId}
              onChange={(e) => {
                const devId = e.target.value;
                void setInputDevice(devId).then(async () => {
                  if (lobbyVoice.current.active) {
                    lobbyVoice.stop();
                    await lobbyVoice.start();
                  }
                });
              }}
              style={{ flex: 1, minWidth: 0, padding: '0 0.45rem' }}
            >
              <option value="">System Default Microphone</option>
              {inputs.map((d, idx) => (
                <option key={d.deviceId || idx} value={d.deviceId}>
                  {d.label || `Microphone ${idx + 1}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void refreshDevices()}
              title="Refresh microphone list"
              style={{ ...panel.choice, padding: '0 0.55rem' }}
            >
              ↻
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-dim, #94a3b8)' }}>
            Input Gain ({Math.round(voice.micGain * 100)}%)
          </span>
          <input
            type="range"
            aria-label="Microphone input gain"
            min="0"
            max="2"
            step="0.05"
            value={voice.micGain}
            onChange={(e) => lobbyVoice.setMicGain(parseFloat(e.target.value))}
            style={{ width: '100%' }}
          />
        </div>
      </div>

      {/* Live Microphone Input Meter */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
        <span style={{ fontFamily: MONO, fontSize: '0.68rem', color: 'var(--text-dim, #94a3b8)', minWidth: 58 }}>
          MIC LVL
        </span>
        <div
          style={{
            flex: 1,
            height: 6,
            borderRadius: 999,
            background: '#0d1016',
            border: '1px solid #262934',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: voice.active ? activeBarWidth : '0%',
              height: '100%',
              background: transmitting ? '#34d399' : '#3b82f6',
              transition: 'width 80ms linear',
            }}
          />
        </div>
      </div>
    </div>
  );
}
