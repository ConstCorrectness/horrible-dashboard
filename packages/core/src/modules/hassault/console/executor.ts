/**
 * Client command executor for hAssault Developer Console.
 *
 * Handles client-side CVar assignments, command chaining, history navigation,
 * custom keybinds/aliases, and REST/WebSocket dispatch to backend Python runtime.
 */

import { apiUrl } from '../../../origin';
import { gameServerToken } from '../api';
import { consoleRegistry } from './registry';
import type { ConsoleExecResult } from './types';

/**
 * Who answers for a `room` cvar — a setting the match's host owns rather than
 * each player. The pane registers one while it is mounted, because only it
 * knows whether we are in a server room (ask the server), our own match (set it
 * here) or someone else's (refuse). `value` is undefined for a query.
 */
export type RoomCvarHandler = (
  name: string,
  value: string | undefined,
) => Promise<ConsoleExecResult>;

/**
 * Who runs `bench [map]`: the pane, which owns the renderer and the camera.
 * Client-only — the served definition (`console.py`) exists so the command
 * completes and shows in `help`, but nothing about it reaches the server.
 */
export type BenchHandler = (map: string | undefined) => Promise<ConsoleExecResult>;
export type CheckpointHandler = (
  action: 'save' | 'load' | { warp: string },
) => ConsoleExecResult;

const HISTORY_STORAGE_KEY = 'hassault.console.history';
const BINDS_STORAGE_KEY = 'hassault.console.binds';
const ALIASES_STORAGE_KEY = 'hassault.console.aliases';
const MAX_HISTORY = 100;

export class ConsoleExecutor {
  history: string[] = [];
  historyIndex = -1;
  aliases = new Map<string, string>();
  binds = new Map<string, string>();

  private roomHandler: RoomCvarHandler | null = null;
  private benchHandler: BenchHandler | null = null;
  private checkpointHandler: CheckpointHandler | null = null;

  constructor() {
    this.loadPersistedData();
  }

  /** Install the `bench` handler; returns its removal. */
  setBenchHandler(handler: BenchHandler): () => void {
    this.benchHandler = handler;
    return () => {
      if (this.benchHandler === handler) this.benchHandler = null;
    };
  }

  /** Install the `cp`/`tp` practice checkpoint handler; returns its removal. */
  setCheckpointHandler(handler: CheckpointHandler): () => void {
    this.checkpointHandler = handler;
    return () => {
      if (this.checkpointHandler === handler) this.checkpointHandler = null;
    };
  }

  /** Install the room-cvar handler; returns its removal. */
  setRoomHandler(handler: RoomCvarHandler): () => void {
    this.roomHandler = handler;
    return () => {
      if (this.roomHandler === handler) this.roomHandler = null;
    };
  }

  private loadPersistedData(): void {
    try {
      const rawHist = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (rawHist) this.history = JSON.parse(rawHist);
    } catch {
      // Unreadable or corrupt storage: start with an empty history. Console
      // recall is a convenience, and refusing to open the console because last
      // session's history will not parse would be the worse failure.
    }

    try {
      const rawBinds = localStorage.getItem(BINDS_STORAGE_KEY);
      if (rawBinds) {
        const obj = JSON.parse(rawBinds);
        for (const [k, v] of Object.entries(obj)) this.binds.set(k, String(v));
      }
    } catch {
      // Same: lost binds are re-bindable, an unopenable console is not.
    }

    try {
      const rawAliases = localStorage.getItem(ALIASES_STORAGE_KEY);
      if (rawAliases) {
        const obj = JSON.parse(rawAliases);
        for (const [k, v] of Object.entries(obj)) this.aliases.set(k, String(v));
      }
    } catch {
      // Same again for aliases.
    }
  }

  private persistHistory(): void {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.history.slice(-MAX_HISTORY)));
    } catch {
      // Quota exceeded, or storage denied (private mode, embedded webview). The
      // in-memory history still works for this session; only persistence is lost.
    }
  }

  private persistBinds(): void {
    try {
      const obj = Object.fromEntries(this.binds.entries());
      localStorage.setItem(BINDS_STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // As above — the bind is live, it just will not survive a reload.
    }
  }

  private persistAliases(): void {
    try {
      const obj = Object.fromEntries(this.aliases.entries());
      localStorage.setItem(ALIASES_STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // As above.
    }
  }

  recordHistory(cmd: string): void {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      this.persistHistory();
    }
    this.historyIndex = this.history.length;
  }

  historyPrev(): string | null {
    if (this.history.length === 0) return null;
    if (this.historyIndex > 0) {
      this.historyIndex -= 1;
      return this.history[this.historyIndex];
    }
    return this.history[0];
  }

  historyNext(): string | null {
    if (this.history.length === 0) return null;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      return this.history[this.historyIndex];
    }
    this.historyIndex = this.history.length;
    return '';
  }

  bind(key: string, command: string): void {
    this.binds.set(key.toLowerCase(), command);
    this.persistBinds();
  }

  unbind(key: string): void {
    this.binds.delete(key.toLowerCase());
    this.persistBinds();
  }

  alias(name: string, command: string): void {
    this.aliases.set(name.toLowerCase(), command);
    this.persistAliases();
  }

  async execute(
    rawCommand: string,
    context?: { room?: string; player?: string },
  ): Promise<ConsoleExecResult> {
    const line = rawCommand.trim();
    if (!line) {
      return { ok: true, command: '', output: [], affected_cvars: {} };
    }

    this.recordHistory(line);

    // Expand alias if first token matches
    const firstToken = line.split(/\s+/)[0]?.toLowerCase();
    let expandedLine = line;
    if (firstToken && this.aliases.has(firstToken)) {
      expandedLine = line.replace(new RegExp(`^${firstToken}`, 'i'), this.aliases.get(firstToken)!);
    }

    // Handle Client-only special commands (bind, unbind, alias, clear)
    const rawTokens = expandedLine.split(/\s+/);
    const tokens = [...rawTokens];
    // Normalize `cvar=val` and `cvar = val` before lookup
    if (tokens.length >= 1 && tokens[0].includes('=') && !tokens[0].includes('(')) {
      const eqIdx = tokens[0].indexOf('=');
      const lhs = tokens[0].slice(0, eqIdx).trim();
      const rhs = tokens[0].slice(eqIdx + 1).trim();
      if (lhs) {
        tokens.splice(0, 1, lhs, ...(rhs ? [rhs] : []));
      }
    } else if (tokens.length >= 3 && tokens[1] === '=') {
      tokens.splice(1, 1);
    }
    // Normalize common shorthand aliases (`play.*` -> `player.*`, bare `god` -> `player.god 1`)
    if (tokens[0]?.toLowerCase().startsWith('play.')) {
      tokens[0] = `player.${tokens[0].slice(5)}`;
    } else if (tokens[0]?.toLowerCase() === 'god') {
      tokens[0] = 'player.god';
      if (tokens.length === 1) tokens.push('1');
    }

    const lowerHead = tokens[0]?.toLowerCase();
    if (lowerHead === 'cp' || lowerHead === 'checkpoint') {
      if (!this.checkpointHandler) {
        return {
          ok: false,
          command: line,
          output: [],
          error: 'No active match for checkpoints.',
          affected_cvars: {},
        };
      }
      return this.checkpointHandler('save');
    }
    if (lowerHead === 'tp' || lowerHead === 'gocheck') {
      if (!this.checkpointHandler) {
        return {
          ok: false,
          command: line,
          output: [],
          error: 'No active match for checkpoints.',
          affected_cvars: {},
        };
      }
      return this.checkpointHandler('load');
    }
    if (lowerHead === 'stage' || lowerHead === 'warp') {
      if (!this.checkpointHandler) {
        return {
          ok: false,
          command: line,
          output: [],
          error: 'No active match for stage warps.',
          affected_cvars: {},
        };
      }
      return this.checkpointHandler({ warp: tokens.slice(1).join(' ') });
    }
    const cmd = tokens[0].toLowerCase();

    if (cmd === 'bind' && tokens.length >= 3) {
      const key = tokens[1];
      const boundCmd = tokens
        .slice(2)
        .join(' ')
        .replace(/^["']|["']$/g, '');
      this.bind(key, boundCmd);
      return {
        ok: true,
        command: line,
        output: [`[bind] Bound '${key}' to "${boundCmd}"`],
        affected_cvars: {},
      };
    }

    if (cmd === 'unbind' && tokens.length >= 2) {
      const key = tokens[1];
      this.unbind(key);
      return {
        ok: true,
        command: line,
        output: [`[unbind] Unbound key '${key}'`],
        affected_cvars: {},
      };
    }

    if (cmd === 'alias' && tokens.length >= 3) {
      const aliasName = tokens[1];
      const aliasTarget = tokens
        .slice(2)
        .join(' ')
        .replace(/^["']|["']$/g, '');
      this.alias(aliasName, aliasTarget);
      return {
        ok: true,
        command: line,
        output: [`[alias] Created alias '${aliasName}' = "${aliasTarget}"`],
        affected_cvars: {},
      };
    }

    // `bench`, `bench hd_dust2`, `bench()`, `bench('hd_dust2')`: the pane flies
    // the camera, so the pane answers. Without a pane there is nothing to fly.
    if (cmd === 'bench' || cmd.startsWith('bench(')) {
      const arg = expandedLine
        .replace(/^bench\s*\(?\s*/i, '')
        .replace(/\s*\)?\s*$/, '')
        .replace(/^["']|["']$/g, '');
      if (!this.benchHandler) {
        return {
          ok: false,
          command: line,
          output: [],
          error: 'bench runs in the game: load a map first',
          affected_cvars: {},
        };
      }
      const res = await this.benchHandler(arg || undefined);
      return { ...res, command: line };
    }

    // A room setting: whoever holds the room decides, so the pane answers.
    const targetCvar = consoleRegistry.cvars.get(tokens[0]);
    if (targetCvar && targetCvar.flags.includes('room') && this.roomHandler) {
      const assigns = tokens.length === 2 || (tokens.length === 3 && tokens[1] === '=');
      if (tokens.length === 1 || assigns) {
        const valStr = tokens.length === 1 ? undefined : tokens[tokens.length - 1];
        const res = await this.roomHandler(targetCvar.name, valStr);
        return { ...res, command: line };
      }
    }

    // Check if it's a client CVar assignment or query
    if (targetCvar && targetCvar.flags.includes('client') && !tokens[0].includes('(')) {
      if (tokens.length === 1) {
        return {
          ok: true,
          command: line,
          output: [
            `"${targetCvar.name}" is "${targetCvar.current_value}" (default "${targetCvar.default_value}") - ${targetCvar.description}`,
          ],
          affected_cvars: {},
          result_data: targetCvar.current_value,
        };
      }
      if (tokens.length >= 2) {
        const valStr = tokens.slice(1).join(' ').replace(/^["']|["']$/g, '');
        const ok = consoleRegistry.set(targetCvar.name, valStr);
        if (ok) {
          // `set` coerces in place, so the definition already holds the new value —
          // reading it back through `get` only reintroduced an `undefined` that
          // cannot happen on this branch.
          const newVal = targetCvar.current_value;
          // Mirror `player.noclip` to the server when inside a room so the server
          // authorizes flight on its authoritative simulation too.
          if (targetCvar.name === 'player.noclip' && context?.room) {
            try {
              const headers: Record<string, string> = { 'Content-Type': 'application/json' };
              const token = gameServerToken();
              if (token) headers.Authorization = `Bearer ${token}`;
              await fetch(apiUrl('/api/hassault/console/exec'), {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  command: `${targetCvar.name} = ${newVal ? 'True' : 'False'}`,
                  room_id: context.room,
                  player_id: context.player || null,
                }),
              });
            } catch {
              // Offline or unreachable backend: local noclip override still stands.
            }
          }
          return {
            ok: true,
            command: line,
            output: [`${targetCvar.name} = ${newVal}`],
            affected_cvars: { [targetCvar.name]: newVal },
            result_data: newVal,
          };
        }
      }
    }

    // Dispatch to Backend REST /api/hassault/console/exec
    try {
      // On the game server the console is the room creator's (or an admin's),
      // so it goes as the account; a node's own console needs no token.
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const token = gameServerToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(apiUrl('/api/hassault/console/exec'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          command: expandedLine,
          room_id: context?.room || null,
          player_id: context?.player || null,
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        // A refusal's `detail` is written for the player; show it as is.
        let detail: unknown = null;
        try {
          detail = (JSON.parse(errText) as { detail?: unknown }).detail;
        } catch {
          // not JSON: fall through to the raw body
        }
        return {
          ok: false,
          command: line,
          output: [],
          error: typeof detail === 'string' ? detail : `Server HTTP ${res.status}: ${errText}`,
          affected_cvars: {},
        };
      }

      const data = (await res.json()) as ConsoleExecResult;

      // Sync any affected CVars locally
      if (data.affected_cvars) {
        for (const [k, v] of Object.entries(data.affected_cvars)) {
          consoleRegistry.set(k, v);
        }
      }

      return data;
    } catch (err) {
      return {
        ok: false,
        command: line,
        output: [],
        error: `Network Error: ${err instanceof Error ? err.message : String(err)}`,
        affected_cvars: {},
      };
    }
  }
}

export const consoleExecutor = new ConsoleExecutor();
