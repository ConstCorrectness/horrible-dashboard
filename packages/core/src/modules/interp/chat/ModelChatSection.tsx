/**
 * Model Chat & Arena ("Model Battle"): direct, un-prompted chat with local
 * llama.cpp, Unsloth, Ollama, LM Studio, or hosted models inside the
 * Interpretability IDE, with live streaming `<think>` reasoning traces,
 * top-K token probability strips, side-by-side battles, and 1-click handoffs
 * into Traces/Stepper, Logit Lens, Persona Axis, and the Orchestrator agent.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react';

import { apiGet, apiPost, streamNdjson } from '../../../api';
import { IconChevron, IconSend, IconSplit, IconStop, IconTrash } from '../../../glyphs';
import { setModelLocus } from '../../../model-locus';
import { TokenStrip, type TokenStep } from '../../../token-strip/TokenStrip';
import { askInterp } from '../ask';
import { SUITE_SECTIONS } from '../ids';
import { openSuiteTab } from '../stage';
import { SuiteFrame } from '../SuiteFrame';
import {
  appendSlotMessage,
  clearArenaMessages,
  genArenaId,
  setArenaConfig,
  setSlotConfig,
  updateSlotMessage,
  useChatArena,
  type ArenaMessage,
  type ArenaSlot,
} from './chat-arena-state';

interface DetectedProviderInfo {
  kind: string;
  label: string;
  reachable: boolean;
  models: string[];
  hosted?: boolean;
  has_api_key?: boolean;
}

interface AgentStatusResponse {
  providers: DetectedProviderInfo[];
  provider: string;
  model: string | null;
}

interface CatalogModel {
  path: string;
  name: string;
  origin: string;
  sizeBytes: number;
  architecture?: string;
  quantization?: string;
}

interface LlamaStatusInfo {
  running: boolean;
  ready: boolean;
  model?: string | null;
  modelPath?: string | null;
}

function toTokenStep(raw: Record<string, unknown>): TokenStep | null {
  if (typeof raw.token !== 'string' || typeof raw.prob !== 'number') return null;
  const topRaw = Array.isArray(raw.top) ? raw.top : [];
  const topk = topRaw
    .filter(
      (x): x is { token: string; prob: number } =>
        Boolean(x) &&
        typeof (x as { token?: unknown }).token === 'string' &&
        typeof (x as { prob?: unknown }).prob === 'number',
    )
    .map((x) => ({ token: x.token, p: x.prob }));
  let entropy = 0;
  for (const alt of topk) {
    if (alt.p > 1e-9) entropy -= alt.p * Math.log2(alt.p);
  }
  return { token: raw.token, p: raw.prob, entropy, topk };
}

function ReasoningBlock({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(Boolean(streaming));
  const [wasStreaming, setWasStreaming] = useState(Boolean(streaming));
  if (Boolean(streaming) !== wasStreaming) {
    setWasStreaming(Boolean(streaming));
    if (!streaming) setOpen(false);
  }
  if (!text) return null;
  return (
    <div style={styles.reasonBox}>
      <button
        type="button"
        className="interp-mini-action"
        style={styles.reasonToggle}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <IconChevron className="hd-icon" data-open={open} />
        <span>{streaming ? 'Thinking…' : `Reasoning trace (${text.length} chars)`}</span>
      </button>
      {open && <pre style={styles.reasonPre}>{text}</pre>}
    </div>
  );
}

function SlotColumn({
  slot,
  slotIndex,
  providers,
  catalog,
  llama,
  startingLlama,
  tracingId,
  onStartGguf,
  onTraceAndStep,
  onOpenLens,
  onOpenAxis,
}: {
  slot: ArenaSlot;
  slotIndex: 0 | 1;
  providers: DetectedProviderInfo[];
  catalog: CatalogModel[];
  llama: LlamaStatusInfo | null;
  startingLlama: boolean;
  tracingId: string | null;
  onStartGguf: (path: string) => void;
  onTraceAndStep: (msg: ArenaMessage, ggufPath: string) => void;
  onOpenLens: () => void;
  onOpenAxis: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeProv = providers.find((p) => p.kind === slot.provider);
  const provModels = activeProv?.models ?? [];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [slot.messages]);

  const effectiveGguf = slot.ggufPath || llama?.modelPath || catalog[0]?.path || '';

  return (
    <div style={styles.slotCol}>
      <div style={styles.slotHeader}>
        <span style={styles.slotBadge}>Model {slot.id}</span>
        <select
          aria-label={`Model ${slot.id} provider`}
          value={slot.provider}
          style={styles.select}
          onChange={(e) => {
            const nextKind = e.target.value;
            const nextProv = providers.find((p) => p.kind === nextKind);
            setSlotConfig(slotIndex, {
              provider: nextKind,
              model: nextProv?.models[0] ?? '',
            });
          }}
        >
          {providers.map((p) => (
            <option key={p.kind} value={p.kind}>
              {p.label}
              {p.reachable || (p.hosted && p.has_api_key) ? '' : ' (offline)'}
            </option>
          ))}
        </select>

        {slot.provider === 'llamacpp' && !llama?.ready && catalog.length > 0 ? (
          <div style={styles.inlineRow}>
            <select
              aria-label={`Model ${slot.id} local GGUF`}
              value={effectiveGguf}
              style={{ ...styles.select, maxWidth: 240 }}
              onChange={(e) => setSlotConfig(slotIndex, { ggufPath: e.target.value })}
            >
              {catalog.map((m) => (
                <option key={m.path} value={m.path}>
                  [{m.origin}] {m.name} ({m.quantization || 'GGUF'})
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={startingLlama || !effectiveGguf}
              onClick={() => onStartGguf(effectiveGguf)}
            >
              {startingLlama ? 'Starting…' : 'Load GGUF'}
            </button>
          </div>
        ) : provModels.length > 0 ? (
          <select
            aria-label={`Model ${slot.id} name`}
            value={slot.model || provModels[0]}
            style={{ ...styles.select, maxWidth: 260 }}
            onChange={(e) => setSlotConfig(slotIndex, { model: e.target.value })}
          >
            {provModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            aria-label={`Model ${slot.id} id`}
            placeholder="model id…"
            value={slot.model}
            style={{ ...styles.input, width: 180 }}
            onChange={(e) => setSlotConfig(slotIndex, { model: e.target.value })}
          />
        )}

        {slot.provider === 'llamacpp' && llama?.ready && (
          <span style={styles.readyChip}>
            serving {llama.model || llama.modelPath?.split(/[\\/]/).pop()}
          </span>
        )}
      </div>

      <div ref={scrollRef} style={styles.transcript}>
        {slot.messages.length === 0 ? (
          <div style={styles.empty}>
            Send a prompt below to inspect live reasoning traces, token probabilities, or trace
            layers forward.
          </div>
        ) : (
          slot.messages.map((msg) => (
            <div
              key={msg.id}
              style={msg.role === 'user' ? styles.userBubble : styles.assistantCard}
            >
              <div style={styles.msgHead}>
                <span style={styles.msgRole}>
                  {msg.role === 'user' ? 'Prompt' : msg.modelLabel || slot.model || slot.provider}
                </span>
                {msg.meta && (
                  <span style={styles.msgMeta}>
                    {msg.meta.tokensPerSecond ? `${msg.meta.tokensPerSecond} tok/s` : ''}
                    {msg.meta.ttftMs ? ` · TTFT ${msg.meta.ttftMs}ms` : ''}
                    {msg.meta.thinkingMs ? ` · think ${(msg.meta.thinkingMs / 1000).toFixed(1)}s` : ''}
                  </span>
                )}
              </div>

              {msg.reasoning && <ReasoningBlock text={msg.reasoning} streaming={msg.streaming} />}

              {msg.error ? (
                <div style={styles.errorText}>{msg.error}</div>
              ) : (
                <div style={styles.msgBody}>
                  {msg.content || (msg.streaming ? 'Generating…' : '')}
                </div>
              )}

              {msg.logprobs && msg.logprobs.length > 0 && (
                <div style={styles.stripWrap}>
                  <TokenStrip steps={msg.logprobs} />
                </div>
              )}

              {msg.role === 'assistant' && !msg.streaming && !msg.error && (
                <div style={styles.handoffBar}>
                  <button
                    type="button"
                    className="interp-mini-action"
                    style={styles.handoffBtn}
                    disabled={!effectiveGguf || tracingId === msg.id}
                    onClick={() => onTraceAndStep(msg, effectiveGguf)}
                    title={
                      effectiveGguf
                        ? 'Record a llama.cpp activation trace for this prompt and open Stepper'
                        : 'Select or load a local GGUF first'
                    }
                  >
                    <IconSplit />
                    {tracingId === msg.id ? 'Tracing…' : 'Trace & Step'}
                  </button>
                  <button
                    type="button"
                    className="interp-mini-action"
                    style={styles.handoffBtn}
                    onClick={onOpenLens}
                  >
                    Logit Lens
                  </button>
                  <button
                    type="button"
                    className="interp-mini-action"
                    style={styles.handoffBtn}
                    onClick={onOpenAxis}
                  >
                    Persona Axis
                  </button>
                  <button
                    type="button"
                    className="interp-mini-action"
                    style={styles.handoffBtn}
                    onClick={() =>
                      askInterp(
                        `Model Chat (${msg.modelLabel || slot.provider}) reply to "${(msg.promptText || '').slice(0, 120)}"`,
                      )
                    }
                  >
                    Ask Orchestrator
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function ModelChatSection() {
  const arena = useChatArena();
  const [providers, setProviders] = useState<DetectedProviderInfo[]>([]);
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [llama, setLlama] = useState<LlamaStatusInfo | null>(null);
  const [draft, setDraft] = useState('');
  const [showParams, setShowParams] = useState(false);
  const [startingLlama, setStartingLlama] = useState(false);
  const [tracingId, setTracingId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const abortRefs = useRef<[AbortController | null, AbortController | null]>([null, null]);

  const refreshRuntimes = useCallback(async () => {
    try {
      const [status, modelsRes, llamaRes] = await Promise.all([
        apiGet<AgentStatusResponse>('/agent/status'),
        apiGet<{ models: CatalogModel[] }>('/llamacpp/models').catch(() => ({ models: [] })),
        apiGet<LlamaStatusInfo>('/llamacpp/status').catch(() => null),
      ]);
      setProviders(status.providers);
      setCatalog(modelsRes.models ?? []);
      setLlama(llamaRes);

      const current = arena.slots;
      ([0, 1] as const).forEach((idx) => {
        const slot = current[idx];
        const p = status.providers.find((x) => x.kind === slot.provider);
        if (p && !slot.model && p.models[0]) {
          setSlotConfig(idx, { model: p.models[0] });
        }
        if (slot.provider === 'llamacpp' && llamaRes?.modelPath && !slot.ggufPath) {
          setSlotConfig(idx, { ggufPath: llamaRes.modelPath });
        }
      });
    } catch (err) {
      setNotice(String(err));
    }
  }, [arena.slots]);

  useEffect(() => {
    void refreshRuntimes();
  }, [refreshRuntimes]);

  const anyBusy = arena.slots[0].busy || (arena.mode === 'arena' && arena.slots[1].busy);

  const handleStartGguf = async (path: string) => {
    setStartingLlama(true);
    setNotice('');
    try {
      await apiPost('/llamacpp/start', { modelPath: path, contextSize: 2048 });
      await refreshRuntimes();
    } catch (err) {
      setNotice(`Could not start llama-server: ${String(err)}`);
    } finally {
      setStartingLlama(false);
    }
  };

  const runSlot = async (slotIndex: 0 | 1, promptText: string) => {
    const slot = arena.slots[slotIndex];
    const provInfo = providers.find((p) => p.kind === slot.provider);
    const resolvedModel =
      slot.model || provInfo?.models[0] || (slot.provider === 'llamacpp' ? llama?.model || 'local' : '');
    if (!resolvedModel) {
      appendSlotMessage(slotIndex, {
        id: genArenaId('err'),
        role: 'assistant',
        content: '',
        reasoning: '',
        error: `No model selected or running for ${slot.provider}.`,
      });
      return;
    }

    const history = slot.messages
      .filter((m) => !m.error)
      .map((m) => ({ role: m.role, content: m.content }));
    const payloadMessages = [
      ...(arena.systemPrompt.trim()
        ? [{ role: 'system' as const, content: arena.systemPrompt.trim() }]
        : []),
      ...history,
      { role: 'user' as const, content: promptText },
    ];

    appendSlotMessage(slotIndex, {
      id: genArenaId('usr'),
      role: 'user',
      content: promptText,
      reasoning: '',
    });
    const assistantId = genArenaId('ast');
    appendSlotMessage(slotIndex, {
      id: assistantId,
      role: 'assistant',
      promptText,
      content: '',
      reasoning: '',
      streaming: true,
      modelLabel: resolvedModel,
      provider: slot.provider,
      ggufPath: slot.ggufPath || llama?.modelPath || '',
      logprobs: [],
    });

    const ctrl = new AbortController();
    abortRefs.current[slotIndex] = ctrl;
    setSlotConfig(slotIndex, { busy: true });

    try {
      await streamNdjson(
        '/agent/model-chat/stream',
        {
          provider: slot.provider,
          model: resolvedModel,
          messages: payloadMessages,
          temperature: arena.temperature,
          top_p: arena.topP,
          max_tokens: arena.maxTokens,
          thinking: arena.thinking,
          top_logprobs: arena.topLogprobs,
        },
        (ev) => {
          const kind = ev.type;
          if (kind === 'reasoning' && typeof ev.delta === 'string') {
            updateSlotMessage(slotIndex, assistantId, (prev) => ({
              ...prev,
              reasoning: prev.reasoning + ev.delta,
            }));
          } else if (kind === 'content' && typeof ev.delta === 'string') {
            updateSlotMessage(slotIndex, assistantId, (prev) => ({
              ...prev,
              content: prev.content + ev.delta,
            }));
          } else if (kind === 'logprobs' && Array.isArray(ev.tokens)) {
            const parsed = ev.tokens
              .map((t) => (t && typeof t === 'object' ? toTokenStep(t as Record<string, unknown>) : null))
              .filter((x): x is TokenStep => x !== null);
            if (parsed.length > 0) {
              updateSlotMessage(slotIndex, assistantId, (prev) => ({
                ...prev,
                logprobs: [...(prev.logprobs ?? []), ...parsed],
              }));
            }
          } else if (kind === 'meta') {
            updateSlotMessage(slotIndex, assistantId, (prev) => ({
              ...prev,
              meta: {
                ttftMs: typeof ev.ttftMs === 'number' ? ev.ttftMs : undefined,
                thinkingMs: typeof ev.thinkingMs === 'number' ? ev.thinkingMs : undefined,
                tokensPerSecond: typeof ev.tokensPerSecond === 'number' ? ev.tokensPerSecond : null,
                promptTokens: typeof ev.promptTokens === 'number' ? ev.promptTokens : null,
                completionTokens:
                  typeof ev.completionTokens === 'number' ? ev.completionTokens : null,
              },
            }));
          } else if (kind === 'error' && typeof ev.error === 'string') {
            updateSlotMessage(slotIndex, assistantId, (prev) => ({
              ...prev,
              error: ev.error as string,
            }));
          }
        },
        ctrl.signal,
      );
    } catch (err) {
      if (!ctrl.signal.aborted) {
        updateSlotMessage(slotIndex, assistantId, (prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    } finally {
      abortRefs.current[slotIndex] = null;
      setSlotConfig(slotIndex, { busy: false });
      updateSlotMessage(slotIndex, assistantId, (prev) => ({ ...prev, streaming: false }));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const promptText = draft.trim();
    if (!promptText || anyBusy) return;
    setDraft('');
    setNotice('');
    if (arena.mode === 'arena') {
      await Promise.all([runSlot(0, promptText), runSlot(1, promptText)]);
    } else {
      await runSlot(0, promptText);
    }
  };

  const handleStop = () => {
    abortRefs.current[0]?.abort();
    abortRefs.current[1]?.abort();
  };

  const handleTraceAndStep = async (msg: ArenaMessage, ggufPath: string) => {
    const prompt = (msg.promptText || '').trim();
    if (!prompt || !ggufPath) return;
    setTracingId(msg.id);
    setNotice('');
    let traceId = '';
    try {
      await streamNdjson(
        '/llamacpp/traces',
        {
          modelPath: ggufPath,
          prompt,
          maxTokens: 8,
          capture: [],
          attention: true,
          fidelity: 'fp16',
        },
        (ev) => {
          if (typeof ev.traceId === 'string') traceId = ev.traceId;
          if (typeof ev.error === 'string') setNotice(ev.error);
        },
      );
      if (traceId) {
        setModelLocus({ traceId, layer: 0, position: 0 }, 'agent');
        openSuiteTab(SUITE_SECTIONS.chat, { splitWith: SUITE_SECTIONS.stepper });
      }
    } catch (err) {
      setNotice(`Trace failed: ${String(err)}`);
    } finally {
      setTracingId(null);
    }
  };

  const orderedProviders = useMemo(() => {
    const copy = [...providers];
    copy.sort((a, b) => Number(b.reachable) - Number(a.reachable));
    return copy;
  }, [providers]);

  return (
    <SuiteFrame title="Chat & Arena">
      <div style={styles.toolbar}>
        <div style={styles.modeGroup} role="group" aria-label="Chat mode">
          <button
            type="button"
            className="interp-mini-action"
            style={arena.mode === 'single' ? styles.modeActive : styles.modeBtn}
            onClick={() => setArenaConfig({ mode: 'single' })}
          >
            Single Chat
          </button>
          <button
            type="button"
            className="interp-mini-action"
            style={arena.mode === 'arena' ? styles.modeActive : styles.modeBtn}
            onClick={() => setArenaConfig({ mode: 'arena' })}
          >
            Side-by-Side Arena
          </button>
        </div>

        <label style={styles.checkLabel}>
          <input
            type="checkbox"
            checked={arena.thinking}
            onChange={(e) => setArenaConfig({ thinking: e.target.checked })}
          />
          <span>Reasoning</span>
        </label>

        <label style={styles.checkLabel}>
          <input
            type="checkbox"
            checked={arena.topLogprobs > 0}
            onChange={(e) => setArenaConfig({ topLogprobs: e.target.checked ? 5 : 0 })}
          />
          <span>Token probs</span>
        </label>

        <button
          type="button"
          className="interp-mini-action"
          style={styles.toolBtn}
          onClick={() => setShowParams((v) => !v)}
        >
          {showParams ? 'Hide params' : 'Sampling & system'}
        </button>

        <button
          type="button"
          className="interp-mini-action"
          style={styles.toolBtn}
          onClick={() => void refreshRuntimes()}
        >
          Refresh models
        </button>

        <span style={{ flex: 1 }} />

        <button
          type="button"
          className="interp-mini-action"
          style={styles.toolBtn}
          onClick={clearArenaMessages}
          title="Clear transcript"
        >
          <IconTrash />
          Clear
        </button>
      </div>

      {showParams && (
        <div style={styles.paramsBar}>
          <label style={styles.paramField}>
            <span style={styles.paramLabel}>Temp</span>
            <input
              type="number"
              step={0.1}
              min={0}
              max={2}
              value={arena.temperature}
              style={{ ...styles.input, width: 68 }}
              onChange={(e) => setArenaConfig({ temperature: Number(e.target.value) || 0 })}
            />
          </label>
          <label style={styles.paramField}>
            <span style={styles.paramLabel}>Top-P</span>
            <input
              type="number"
              step={0.05}
              min={0}
              max={1}
              value={arena.topP}
              style={{ ...styles.input, width: 68 }}
              onChange={(e) => setArenaConfig({ topP: Number(e.target.value) || 0.95 })}
            />
          </label>
          <label style={styles.paramField}>
            <span style={styles.paramLabel}>Max tokens</span>
            <input
              type="number"
              step={128}
              min={32}
              max={16384}
              value={arena.maxTokens}
              style={{ ...styles.input, width: 84 }}
              onChange={(e) => setArenaConfig({ maxTokens: Number(e.target.value) || 2048 })}
            />
          </label>
          <textarea
            aria-label="System prompt"
            rows={2}
            placeholder="Optional system prompt…"
            value={arena.systemPrompt}
            style={styles.systemArea}
            onChange={(e) => setArenaConfig({ systemPrompt: e.target.value })}
          />
        </div>
      )}

      {notice && <div style={styles.notice}>{notice}</div>}

      <div style={styles.columns}>
        <SlotColumn
          slot={arena.slots[0]}
          slotIndex={0}
          providers={orderedProviders}
          catalog={catalog}
          llama={llama}
          startingLlama={startingLlama}
          tracingId={tracingId}
          onStartGguf={(p) => void handleStartGguf(p)}
          onTraceAndStep={(m, g) => void handleTraceAndStep(m, g)}
          onOpenLens={() =>
            openSuiteTab(SUITE_SECTIONS.chat, { splitWith: SUITE_SECTIONS.lens })
          }
          onOpenAxis={() =>
            openSuiteTab(SUITE_SECTIONS.chat, { splitWith: SUITE_SECTIONS.axis })
          }
        />
        {arena.mode === 'arena' && (
          <SlotColumn
            slot={arena.slots[1]}
            slotIndex={1}
            providers={orderedProviders}
            catalog={catalog}
            llama={llama}
            startingLlama={startingLlama}
            tracingId={tracingId}
            onStartGguf={(p) => void handleStartGguf(p)}
            onTraceAndStep={(m, g) => void handleTraceAndStep(m, g)}
            onOpenLens={() =>
              openSuiteTab(SUITE_SECTIONS.chat, { splitWith: SUITE_SECTIONS.lens })
            }
            onOpenAxis={() =>
              openSuiteTab(SUITE_SECTIONS.chat, { splitWith: SUITE_SECTIONS.axis })
            }
          />
        )}
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} style={styles.composer}>
        <textarea
          aria-label="Prompt"
          rows={2}
          placeholder={
            arena.mode === 'arena'
              ? 'Send a prompt to both models simultaneously…'
              : 'Send a prompt directly to the selected model…'
          }
          value={draft}
          style={styles.promptInput}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit(e as unknown as FormEvent);
            }
          }}
        />
        {anyBusy ? (
          <button type="button" onClick={handleStop} title="Stop generation">
            <IconStop />
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!draft.trim()} title="Send prompt">
            <IconSend />
            Send
          </button>
        )}
      </form>
    </SuiteFrame>
  );
}

const styles = {
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 10,
    padding: '6px 12px',
    borderBottom: '1px solid var(--border)',
    background: 'var(--bg-secondary)',
    flex: 'none',
  },
  modeGroup: {
    display: 'inline-flex',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    overflow: 'hidden',
  },
  modeBtn: {
    height: 24,
    padding: '0 10px',
    border: 'none',
    borderRadius: 0,
    background: 'transparent',
    color: 'var(--text-secondary)',
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
  },
  modeActive: {
    height: 24,
    padding: '0 10px',
    border: 'none',
    borderRadius: 0,
    background: 'var(--accent)',
    color: 'var(--accent-contrast)',
    fontSize: 11.5,
    fontWeight: 700,
    cursor: 'pointer',
  },
  checkLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    fontSize: 11.5,
    color: 'var(--text-secondary)',
    cursor: 'pointer',
  },
  toolBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: 'var(--bg-primary)',
    color: 'var(--text-secondary)',
    fontSize: 11,
    cursor: 'pointer',
    ['--icon-size' as string]: '12px',
  },
  paramsBar: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 12,
    padding: '8px 12px',
    borderBottom: '1px solid var(--border)',
    background: 'var(--bg-primary)',
    flex: 'none',
  },
  paramField: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  paramLabel: {
    fontSize: 11,
    color: 'var(--text-secondary)',
    fontFamily: 'var(--font-mono)',
  },
  input: {
    padding: '0 0.6rem',
  },
  select: {
    padding: '0 0.5rem',
  },
  systemArea: {
    flex: '1 1 260px',
    minHeight: 34,
    padding: '6px 8px',
    fontSize: 12,
    resize: 'vertical',
  },
  notice: {
    padding: '6px 12px',
    borderBottom: '1px solid var(--border)',
    background: 'color-mix(in srgb, var(--warn) 10%, transparent)',
    color: 'var(--text-primary)',
    fontSize: 11.5,
    flex: 'none',
  },
  columns: {
    display: 'flex',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  slotCol: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    borderRight: '1px solid var(--border)',
  },
  slotHeader: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    padding: '6px 12px',
    borderBottom: '1px solid var(--border)',
    background: 'var(--bg-primary)',
    flex: 'none',
  },
  slotBadge: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    color: 'var(--accent)',
  },
  inlineRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  readyChip: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    color: 'var(--success)',
    padding: '2px 6px',
    borderRadius: 'var(--radius-sm)',
    background: 'color-mix(in srgb, var(--success) 12%, transparent)',
  },
  transcript: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    padding: 12,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  empty: {
    margin: 'auto',
    maxWidth: 420,
    textAlign: 'center',
    color: 'var(--text-secondary)',
    fontSize: 12.5,
    lineHeight: 1.5,
  },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '88%',
    padding: '8px 12px',
    borderRadius: 'var(--radius-lg)',
    border: '1px solid var(--border)',
    background: 'var(--bg-elevated)',
  },
  assistantCard: {
    alignSelf: 'stretch',
    padding: '10px 12px',
    borderRadius: 'var(--radius-lg)',
    border: '1px solid var(--border)',
    background: 'var(--bg-raised)',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  msgHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  msgRole: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    fontWeight: 700,
    color: 'var(--text-secondary)',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
  },
  msgMeta: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    color: 'var(--text-dim)',
  },
  reasonBox: {
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: 'var(--bg-inset)',
    overflow: 'hidden',
  },
  reasonToggle: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    width: '100%',
    height: 24,
    padding: '0 8px',
    border: 'none',
    background: 'transparent',
    color: 'var(--text-secondary)',
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    textAlign: 'left',
    cursor: 'pointer',
    ['--icon-size' as string]: '12px',
  },
  reasonPre: {
    margin: 0,
    padding: '8px 10px',
    borderTop: '1px solid var(--border)',
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    lineHeight: 1.45,
    color: 'var(--text-secondary)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  msgBody: {
    fontSize: 13,
    lineHeight: 1.55,
    color: 'var(--text-primary)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  errorText: {
    fontSize: 12,
    color: 'var(--danger)',
    fontFamily: 'var(--font-mono)',
  },
  stripWrap: {
    paddingTop: 4,
    borderTop: '1px solid var(--border)',
  },
  handoffBar: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    paddingTop: 6,
    borderTop: '1px solid var(--border)',
  },
  handoffBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 22,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: 'var(--bg-primary)',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    cursor: 'pointer',
    ['--icon-size' as string]: '11px',
  },
  composer: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: 8,
    padding: '8px 12px',
    borderTop: '1px solid var(--border)',
    background: 'var(--bg-secondary)',
    flex: 'none',
  },
  promptInput: {
    flex: 1,
    minHeight: 42,
    maxHeight: 160,
    padding: '8px 10px',
    fontSize: 13,
    resize: 'vertical',
  },
} satisfies Record<string, CSSProperties>;
