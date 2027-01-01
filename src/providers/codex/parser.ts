import type { TokenUsage, TurnRecord } from "../../types.js";
import { isMainThreadMeta } from "./paths.js";

export interface SessionMetaState {
  sessionId: string | null;
  cwd: string | null;
  isMainThread: boolean;
}

interface ActiveTurn {
  turnId: string;
  model: string | null;
  effort: string | null;
  promptPreview: string;
  // Track official and fallback usage separately so event arrival order never double-counts
  primaryApiCalls: number;
  primaryTokens: TokenUsage;
  fallbackApiCalls: number;
  fallbackTokens: TokenUsage;
  tools: Map<string, number>;
}

const PROMPT_PREVIEW_LIMIT = 30;

function emptyTokens(): TokenUsage {
  return {
    input_new: 0,
    cache_creation: 0,
    cache_read: 0,
    output: 0,
    reasoning: 0,
  };
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizePromptPreview(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  const chars = Array.from(singleLine);
  if (chars.length <= PROMPT_PREVIEW_LIMIT) {
    return singleLine;
  }
  return `${chars.slice(0, PROMPT_PREVIEW_LIMIT).join("")}...`;
}

function extractUserMessageText(item: Record<string, unknown>): string {
  const content = item.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string" && text.trim()) {
        parts.push(text);
      }
    }
  }
  return normalizePromptPreview(parts.join(" "));
}

function classifyToolItem(item: Record<string, unknown>): string | null {
  const itemType = item.type;
  if (typeof itemType !== "string") return null;

  switch (itemType) {
    case "CommandExecution":
      return "exec";
    case "FileChange":
      return "file_edit";
    case "McpToolCall": {
      const server = typeof item.server === "string" ? item.server : null;
      const tool = typeof item.tool === "string" ? item.tool : null;
      if (server && tool) return `mcp:${server}/${tool}`;
      if (tool) return `mcp:${tool}`;
      return "mcp";
    }
    case "CollabAgentToolCall":
      return "agent";
    case "WebSearch":
      return "web_search";
    case "Extension": {
      const kind = typeof item.kind === "string" ? item.kind.trim() : "";
      if (!kind) return "extension";
      if (kind === "web.search") return "web_search";
      return kind;
    }
    default:
      return null;
  }
}

function addUsageTo(target: TokenUsage, usage: Record<string, unknown>): void {
  const inputTokens = asNumber(usage.input_tokens);
  const cachedInput = asNumber(usage.cached_input_tokens);
  const cacheWrite = asNumber(usage.cache_write_input_tokens);
  const outputTokens = asNumber(usage.output_tokens);
  const reasoningTokens = asNumber(usage.reasoning_output_tokens);

  // OpenAI usage reports input_tokens inclusive of cached_input_tokens
  target.input_new += Math.max(0, inputTokens - cachedInput);
  target.cache_read += cachedInput;
  target.cache_creation += cacheWrite;
  target.output += outputTokens;
  target.reasoning = (target.reasoning ?? 0) + reasoningTokens;
}

function extractCodexEffort(payload: Record<string, unknown>): string | null {
  for (const key of ["effort", "reasoning_effort"] as const) {
    const val = payload[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  const collab = payload.collaboration_mode;
  if (collab && typeof collab === "object" && !Array.isArray(collab)) {
    const settings = (collab as Record<string, unknown>).settings;
    if (settings && typeof settings === "object" && !Array.isArray(settings)) {
      const re = (settings as Record<string, unknown>).reasoning_effort;
      if (typeof re === "string" && re.trim()) {
        return re.trim();
      }
    }
  }
  return null;
}

export class CodexSessionParser {
  private _meta: SessionMetaState = {
    sessionId: null,
    cwd: null,
    isMainThread: true,
  };
  private turns = new Map<string, ActiveTurn>();
  private completedTurnIds = new Set<string>();
  private currentTurnId: string | null = null;
  private lastModel: string | null = null;
  private lastEffort: string | null = null;
  private completedTurns = 0;
  private sessionTokens: TokenUsage = emptyTokens();
  private lastFallbackTotalKey: string | null = null;

  get meta(): SessionMetaState {
    return { ...this._meta };
  }

  private getOrCreateTurn(turnId: string): ActiveTurn {
    let turn = this.turns.get(turnId);
    if (!turn) {
      turn = {
        turnId,
        model: this.lastModel,
        effort: this.lastEffort,
        promptPreview: "",
        primaryApiCalls: 0,
        primaryTokens: emptyTokens(),
        fallbackApiCalls: 0,
        fallbackTokens: emptyTokens(),
        tools: new Map<string, number>(),
      };
      this.turns.set(turnId, turn);
    }
    return turn;
  }

  feedLine(line: string): TurnRecord[] {
    const trimmed = line.trim();
    if (!trimmed) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const obj = parsed as Record<string, unknown>;
    const type = obj.type;
    const payload = obj.payload;
    if (typeof type !== "string" || !payload || typeof payload !== "object" || Array.isArray(payload)) {
      return [];
    }
    const p = payload as Record<string, unknown>;

    if (type === "session_meta") {
      this._meta = {
        sessionId:
          typeof p.session_id === "string"
            ? p.session_id
            : typeof p.id === "string"
              ? p.id
              : this._meta.sessionId,
        cwd: typeof p.cwd === "string" ? p.cwd : this._meta.cwd,
        isMainThread: isMainThreadMeta(p),
      };
      return [];
    }

    if (type === "turn_context") {
      const turnId = typeof p.turn_id === "string" ? p.turn_id : this.currentTurnId;
      const effort = extractCodexEffort(p);
      if (typeof p.model === "string") {
        this.lastModel = p.model;
      }
      if (effort !== null) {
        this.lastEffort = effort;
      }
      if (turnId && !this.completedTurnIds.has(turnId)) {
        const turn = this.getOrCreateTurn(turnId);
        if (typeof p.model === "string") {
          turn.model = p.model;
        }
        if (effort !== null) {
          turn.effort = effort;
        }
      }
      return [];
    }

    if (type === "token_usage_record") {
      const turnId = typeof p.turn_id === "string" ? p.turn_id : this.currentTurnId;
      if (!turnId || this.completedTurnIds.has(turnId)) return [];
      const turn = this.getOrCreateTurn(turnId);
      if (typeof p.model === "string") {
        turn.model = p.model;
        this.lastModel = p.model;
      }
      const usage = p.usage;
      if (usage && typeof usage === "object" && !Array.isArray(usage)) {
        addUsageTo(turn.primaryTokens, usage as Record<string, unknown>);
        turn.primaryApiCalls += 1;
      }
      return [];
    }

    if (type === "event_msg") {
      const subType = p.type;
      if (subType === "task_started") {
        const turnId = typeof p.turn_id === "string" ? p.turn_id : null;
        if (turnId && !this.completedTurnIds.has(turnId)) {
          this.currentTurnId = turnId;
          this.getOrCreateTurn(turnId);
        }
        return [];
      }

      if (subType === "item_completed") {
        const turnId = typeof p.turn_id === "string" ? p.turn_id : this.currentTurnId;
        const item = p.item;
        if (!turnId || this.completedTurnIds.has(turnId) || !item || typeof item !== "object" || Array.isArray(item)) {
          return [];
        }
        const itemRec = item as Record<string, unknown>;
        const turn = this.getOrCreateTurn(turnId);

        if (itemRec.type === "UserMessage") {
          if (!turn.promptPreview) {
            turn.promptPreview = extractUserMessageText(itemRec);
          }
          return [];
        }

        const toolName = classifyToolItem(itemRec);
        if (toolName) {
          turn.tools.set(toolName, (turn.tools.get(toolName) ?? 0) + 1);
        }
        return [];
      }

      if (subType === "token_count") {
        const turnId = this.currentTurnId;
        if (!turnId || this.completedTurnIds.has(turnId)) return [];
        const turn = this.getOrCreateTurn(turnId);

        const info = p.info;
        if (!info || typeof info !== "object" || Array.isArray(info)) return [];
        const infoRec = info as Record<string, unknown>;
        const totalKey = infoRec.total_token_usage ? JSON.stringify(infoRec.total_token_usage) : null;
        if (totalKey && totalKey === this.lastFallbackTotalKey) {
          return [];
        }
        if (totalKey) {
          this.lastFallbackTotalKey = totalKey;
        }

        const lastUsage = infoRec.last_token_usage;
        if (lastUsage && typeof lastUsage === "object" && !Array.isArray(lastUsage)) {
          addUsageTo(turn.fallbackTokens, lastUsage as Record<string, unknown>);
          turn.fallbackApiCalls += 1;
        }
        return [];
      }

      if (subType === "task_complete" || subType === "turn_aborted") {
        const turnId = typeof p.turn_id === "string" ? p.turn_id : this.currentTurnId;
        if (!turnId || this.completedTurnIds.has(turnId)) return [];

        const turn = this.getOrCreateTurn(turnId);
        this.completedTurnIds.add(turnId);
        this.turns.delete(turnId);
        if (this.currentTurnId === turnId) {
          this.currentTurnId = null;
        }

        const usePrimary = turn.primaryApiCalls > 0;
        const apiCalls = usePrimary ? turn.primaryApiCalls : turn.fallbackApiCalls;
        const tokens = usePrimary ? turn.primaryTokens : turn.fallbackTokens;

        const durationMs = asNumber(p.duration_ms);
        const durationSec = Math.round((durationMs / 1000) * 10) / 10;

        this.completedTurns += 1;
        this.sessionTokens.input_new += tokens.input_new;
        this.sessionTokens.cache_creation += tokens.cache_creation;
        this.sessionTokens.cache_read += tokens.cache_read;
        this.sessionTokens.output += tokens.output;
        this.sessionTokens.reasoning = (this.sessionTokens.reasoning ?? 0) + (tokens.reasoning ?? 0);

        const toolsObj: Record<string, number> = {};
        for (const [name, count] of turn.tools.entries()) {
          Object.defineProperty(toolsObj, name, {
            value: count,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }

        const record: TurnRecord = {
          provider: "codex",
          session_id: this._meta.sessionId ?? "unknown",
          turn: this.completedTurns,
          turn_id: turn.turnId,
          status: subType === "turn_aborted" ? "aborted" : "completed",
          prompt_preview: turn.promptPreview,
          model: turn.model,
          effort: turn.effort,
          api_calls: apiCalls,
          duration_sec: durationSec,
          tokens: { ...tokens },
          tools: toolsObj,
          session_totals: {
            turns: this.completedTurns,
            tokens: { ...this.sessionTokens },
          },
        };

        return [record];
      }
    }

    return [];
  }
}
