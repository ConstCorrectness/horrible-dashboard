/**
 * Persistent module-level store for the Interpretability IDE's Direct Model Chat
 * & Side-by-Side Arena ("Model Battle") section.
 *
 * Lives in-memory across section switches so running comparisons, streaming
 * `<think>` reasoning traces, and per-token probability strips never reset when
 * you inspect a layer in Stepper or Lens and come back.
 */
import { useSyncExternalStore } from 'react';

import type { TokenStep } from '../../../token-strip/TokenStrip';

export interface ArenaTurnMeta {
  ttftMs?: number;
  thinkingMs?: number;
  tokensPerSecond?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
}

export interface ArenaMessage {
  id: string;
  role: 'user' | 'assistant';
  promptText?: string;
  content: string;
  reasoning: string;
  streaming?: boolean;
  error?: string;
  logprobs?: TokenStep[];
  meta?: ArenaTurnMeta;
  modelLabel?: string;
  provider?: string;
  ggufPath?: string;
}

export interface ArenaSlot {
  id: 'A' | 'B';
  provider: string;
  model: string;
  ggufPath: string;
  messages: ArenaMessage[];
  busy: boolean;
}

export interface ChatArenaState {
  mode: 'single' | 'arena';
  systemPrompt: string;
  temperature: number;
  topP: number;
  maxTokens: number;
  thinking: boolean;
  topLogprobs: number;
  slots: [ArenaSlot, ArenaSlot];
}

let nextMsgId = 1;
export function genArenaId(prefix = 'msg'): string {
  nextMsgId += 1;
  return `${prefix}-${Date.now()}-${nextMsgId}`;
}

let state: ChatArenaState = {
  mode: 'single',
  systemPrompt: '',
  temperature: 0.7,
  topP: 0.95,
  maxTokens: 2048,
  thinking: true,
  topLogprobs: 5,
  slots: [
    { id: 'A', provider: 'llamacpp', model: '', ggufPath: '', messages: [], busy: false },
    { id: 'B', provider: 'ollama', model: '', ggufPath: '', messages: [], busy: false },
  ],
};

const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((fn) => fn());
}

export const chatArenaStore = {
  get: (): ChatArenaState => state,
  subscribe: (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export function useChatArena(): ChatArenaState {
  return useSyncExternalStore(chatArenaStore.subscribe, chatArenaStore.get, chatArenaStore.get);
}

export function setArenaConfig(patch: Partial<Omit<ChatArenaState, 'slots'>>): void {
  state = { ...state, ...patch };
  emit();
}

export function setSlotConfig(
  slotIndex: 0 | 1,
  patch: Partial<Pick<ArenaSlot, 'provider' | 'model' | 'ggufPath' | 'busy'>>,
): void {
  const slots: [ArenaSlot, ArenaSlot] = [{ ...state.slots[0] }, { ...state.slots[1] }];
  slots[slotIndex] = { ...slots[slotIndex], ...patch };
  state = { ...state, slots };
  emit();
}

export function appendSlotMessage(slotIndex: 0 | 1, msg: ArenaMessage): void {
  const slots: [ArenaSlot, ArenaSlot] = [{ ...state.slots[0] }, { ...state.slots[1] }];
  slots[slotIndex] = {
    ...slots[slotIndex],
    messages: [...slots[slotIndex].messages, msg],
  };
  state = { ...state, slots };
  emit();
}

export function updateSlotMessage(
  slotIndex: 0 | 1,
  msgId: string,
  updater: (prev: ArenaMessage) => ArenaMessage,
): void {
  const slots: [ArenaSlot, ArenaSlot] = [{ ...state.slots[0] }, { ...state.slots[1] }];
  slots[slotIndex] = {
    ...slots[slotIndex],
    messages: slots[slotIndex].messages.map((m) => (m.id === msgId ? updater(m) : m)),
  };
  state = { ...state, slots };
  emit();
}

export function clearArenaMessages(): void {
  const slots: [ArenaSlot, ArenaSlot] = [
    { ...state.slots[0], messages: [], busy: false },
    { ...state.slots[1], messages: [], busy: false },
  ];
  state = { ...state, slots };
  emit();
}
