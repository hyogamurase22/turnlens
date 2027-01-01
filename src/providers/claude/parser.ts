import type { TokenUsage, TurnRecord } from "../../types.js";
import type { SessionParser } from "../types.js";

interface ClaudeMessageUsage {
  input_new: number;
  cache_creation: number;
  cache_read: number;
  output: number;
  reasoning: number;
  serverWebSearch: number;
  serverWebFetch: number;
}

interface ActiveClaudeTurn {
  turnId: string;
  promptPreview: string;
  model: string | null;
  effort: string | null;
  startedAtMs: number | null;
  lastEventMs: number | null;
  // Deduplicate streaming/multi-block assistant rows by message.id
  messageUsages: Map<string, ClaudeMessageUsage>;
  seenToolIds: Set<string>;
  tools: Map<string, number>;
}

interface ClassifiedUserMessage {
  isNewTurn: boolean;
  preview: string;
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

function emptyMessageUsage(): ClaudeMessageUsage {
  return {
    input_new: 0,
    cache_creation: 0,
    cache_read: 0,
    output: 0,
    reasoning: 0,
    serverWebSearch: 0,
    serverWebFetch: 0,
  };
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function asNonNegativeDurationMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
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

/**
 * Separates turn-boundary detection from preview extraction so image/document-only
 * user messages start a new turn while tool_result-only messages continue the current turn.
 */
function classifyUserContent(content: unknown): ClassifiedUserMessage {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed ? { isNewTurn: true, preview: normalizePromptPreview(trimmed) } : { isNewTurn: false, preview: "" };
  }
  if (!Array.isArray(content) || content.length === 0) {
    return { isNewTurn: false, preview: "" };
  }

  const textParts: string[] = [];
  let hasToolResult = false;
  let hasImage = false;
  let hasOtherNonToolResult = false;

  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const rec = block as Record<string, unknown>;
    const bt = rec.type;
    if (bt === "tool_result") {
      hasToolResult = true;
    } else if (bt === "text") {
      if (typeof rec.text === "string" && rec.text.trim()) {
        textParts.push(rec.text);
      }
    } else if (bt === "image") {
      hasImage = true;
    } else if (typeof bt === "string") {
      hasOtherNonToolResult = true;
    }
  }

  // Tool result messages (even if accompanied by system/reminder text) belong to the ongoing turn
  if (hasToolResult) {
    return { isNewTurn: false, preview: "" };
  }
  if (textParts.length > 0) {
    return { isNewTurn: true, preview: normalizePromptPreview(textParts.join(" ")) };
  }
  if (hasImage) {
    return { isNewTurn: true, preview: "[image]" };
  }
  if (hasOtherNonToolResult) {
    return { isNewTurn: true, preview: "[attachment]" };
  }
  return { isNewTurn: false, preview: "" };
}

function normalizeClaudeToolName(rawName: string): string {
  const name = rawName.trim();
  switch (name) {
    case "Bash":
      return "exec";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return "file_edit";
    case "Read":
      return "read";
    case "Glob":
      return "glob";
    case "Grep":
      return "grep";
    case "WebSearch":
      return "web_search";
    case "WebFetch":
      return "web_fetch";
    case "Agent":
    case "Task":
      return "agent";
    default: {
      if (name.startsWith("mcp__")) {
        const rest = name.slice("mcp__".length);
        const sepIdx = rest.indexOf("__");
        if (sepIdx !== -1) {
          const server = rest.slice(0, sepIdx);
          const tool = rest.slice(sepIdx + 2);
          if (server && tool) return `mcp:${server}/${tool}`;
        }
      }
      return name;
    }
  }
}

export class ClaudeSessionParser implements SessionParser {
  private sessionId: string | null = null;
  private activeTurn: ActiveClaudeTurn | null = null;
  private completedTurnIds = new Set<string>();
  private seenTurnDurationIds = new Set<string>();
  private completedTurns = 0;
  private sessionTokens: TokenUsage = emptyTokens();
  private anonTurnSeq = 0;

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

    if (obj.isSidechain === true) {
      return [];
    }

    if (!this.sessionId) {
      if (typeof obj.sessionId === "string") this.sessionId = obj.sessionId;
      else if (typeof obj.session_id === "string") this.sessionId = obj.session_id;
    }

    const type = obj.type;
    const tsMs = parseTimestampMs(obj.timestamp);

    if (type === "user") {
      if (obj.isMeta === true) return [];
      const message = obj.message;
      if (!message || typeof message !== "object" || Array.isArray(message)) return [];
      const classified = classifyUserContent((message as Record<string, unknown>).content);
      if (!classified.isNewTurn) {
        return [];
      }

      const emitted: TurnRecord[] = [];
      if (this.activeTurn && this.activeTurn.messageUsages.size > 0) {
        const fallbackDurMs =
          this.activeTurn.startedAtMs !== null && this.activeTurn.lastEventMs !== null
            ? Math.max(0, this.activeTurn.lastEventMs - this.activeTurn.startedAtMs)
            : 0;
        const flushed = this.finalizeTurn(fallbackDurMs);
        if (flushed) emitted.push(flushed);
      }

      const turnId =
        typeof obj.uuid === "string"
          ? obj.uuid
          : typeof obj.promptId === "string"
            ? obj.promptId
            : `claude-turn-${++this.anonTurnSeq}`;

      this.activeTurn = {
        turnId,
        promptPreview: classified.preview,
        model: null,
        effort: null,
        startedAtMs: tsMs,
        lastEventMs: tsMs,
        messageUsages: new Map(),
        seenToolIds: new Set(),
        tools: new Map(),
      };
      return emitted;
    }

    if (type === "assistant") {
      const message = obj.message;
      if (!message || typeof message !== "object" || Array.isArray(message)) return [];
      const msg = message as Record<string, unknown>;
      if (msg.model === "<synthetic>") return [];

      if (!this.activeTurn) {
        this.activeTurn = {
          turnId: `claude-turn-${++this.anonTurnSeq}`,
          promptPreview: "",
          model: null,
          effort: null,
          startedAtMs: tsMs,
          lastEventMs: tsMs,
          messageUsages: new Map(),
          seenToolIds: new Set(),
          tools: new Map(),
        };
      }

      const turn = this.activeTurn;
      if (tsMs !== null) {
        turn.lastEventMs = tsMs;
      }
      if (typeof msg.model === "string") {
        turn.model = msg.model;
      }
      const effortVal =
        typeof obj.perTurnEffort === "string" && obj.perTurnEffort.trim()
          ? obj.perTurnEffort.trim()
          : typeof obj.effort === "string" && obj.effort.trim()
            ? obj.effort.trim()
            : null;
      if (effortVal !== null) {
        turn.effort = effortVal;
      }

      const usage = msg.usage;
      if (usage && typeof usage === "object" && !Array.isArray(usage)) {
        const u = usage as Record<string, unknown>;
        const msgId =
          typeof msg.id === "string"
            ? msg.id
            : typeof obj.requestId === "string"
              ? obj.requestId
              : typeof obj.uuid === "string"
                ? obj.uuid
                : `anon-msg-${turn.messageUsages.size + 1}`;

        const merged = { ...(turn.messageUsages.get(msgId) ?? emptyMessageUsage()) };

        // Update only explicitly present valid non-negative integers so partial updates never wipe prior fields
        const inputNew = asNonNegativeInt(u.input_tokens);
        if (inputNew !== undefined) merged.input_new = inputNew;

        const cacheCreation = asNonNegativeInt(u.cache_creation_input_tokens);
        if (cacheCreation !== undefined) merged.cache_creation = cacheCreation;

        const cacheRead = asNonNegativeInt(u.cache_read_input_tokens);
        if (cacheRead !== undefined) merged.cache_read = cacheRead;

        const outputTokens = asNonNegativeInt(u.output_tokens);
        if (outputTokens !== undefined) merged.output = outputTokens;

        const outDetails =
          u.output_tokens_details && typeof u.output_tokens_details === "object" && !Array.isArray(u.output_tokens_details)
            ? (u.output_tokens_details as Record<string, unknown>)
            : null;
        if (outDetails) {
          const thinking = asNonNegativeInt(outDetails.thinking_tokens);
          if (thinking !== undefined) merged.reasoning = thinking;
        }

        const serverTools =
          u.server_tool_use && typeof u.server_tool_use === "object" && !Array.isArray(u.server_tool_use)
            ? (u.server_tool_use as Record<string, unknown>)
            : null;
        if (serverTools) {
          const ws = asNonNegativeInt(serverTools.web_search_requests);
          if (ws !== undefined) merged.serverWebSearch = ws;
          const wf = asNonNegativeInt(serverTools.web_fetch_requests);
          if (wf !== undefined) merged.serverWebFetch = wf;
        }

        turn.messageUsages.set(msgId, merged);
      }

      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object" || Array.isArray(block)) continue;
          const b = block as Record<string, unknown>;
          if (b.type !== "tool_use" || typeof b.name !== "string") continue;

          const toolId = typeof b.id === "string" ? b.id : null;
          if (toolId) {
            if (turn.seenToolIds.has(toolId)) continue;
            turn.seenToolIds.add(toolId);
          }

          const normalized = normalizeClaudeToolName(b.name);
          turn.tools.set(normalized, (turn.tools.get(normalized) ?? 0) + 1);
        }
      }

      return [];
    }

    if (type === "system" && obj.subtype === "turn_duration") {
      const eventUuid = typeof obj.uuid === "string" ? obj.uuid : null;
      if (eventUuid) {
        if (this.seenTurnDurationIds.has(eventUuid)) return [];
        this.seenTurnDurationIds.add(eventUuid);
      }

      if (!this.activeTurn) return [];

      // Ignore stale/delayed turn_duration events from an earlier turn
      if (tsMs !== null && this.activeTurn.startedAtMs !== null && tsMs < this.activeTurn.startedAtMs) {
        return [];
      }

      // Do not emit empty 0-call turns (e.g., synthetic-only responses or delayed duplicate before any assistant call)
      if (this.activeTurn.messageUsages.size === 0) {
        return [];
      }

      const durationMs = asNonNegativeDurationMs(obj.durationMs);
      const record = this.finalizeTurn(durationMs);
      return record ? [record] : [];
    }

    return [];
  }

  private finalizeTurn(durationMs: number): TurnRecord | null {
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (!turn || this.completedTurnIds.has(turn.turnId)) {
      return null;
    }
    this.completedTurnIds.add(turn.turnId);

    const tokens = emptyTokens();
    let serverSearch = 0;
    let serverFetch = 0;

    for (const u of turn.messageUsages.values()) {
      tokens.input_new += u.input_new;
      tokens.cache_creation += u.cache_creation;
      tokens.cache_read += u.cache_read;
      tokens.output += u.output;
      tokens.reasoning = (tokens.reasoning ?? 0) + u.reasoning;
      serverSearch += u.serverWebSearch;
      serverFetch += u.serverWebFetch;
    }

    if (serverSearch > 0) {
      turn.tools.set("web_search", (turn.tools.get("web_search") ?? 0) + serverSearch);
    }
    if (serverFetch > 0) {
      turn.tools.set("web_fetch", (turn.tools.get("web_fetch") ?? 0) + serverFetch);
    }

    const toolsObj: Record<string, number> = {};
    for (const [name, count] of turn.tools.entries()) {
      Object.defineProperty(toolsObj, name, {
        value: count,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    this.completedTurns += 1;
    this.sessionTokens.input_new += tokens.input_new;
    this.sessionTokens.cache_creation += tokens.cache_creation;
    this.sessionTokens.cache_read += tokens.cache_read;
    this.sessionTokens.output += tokens.output;
    this.sessionTokens.reasoning = (this.sessionTokens.reasoning ?? 0) + (tokens.reasoning ?? 0);

    const durationSec = Math.round((durationMs / 1000) * 10) / 10;

    return {
      provider: "claude",
      session_id: this.sessionId ?? "unknown",
      turn: this.completedTurns,
      turn_id: turn.turnId,
      status: "completed",
      prompt_preview: turn.promptPreview,
      model: turn.model,
      effort: turn.effort,
      api_calls: turn.messageUsages.size,
      duration_sec: durationSec,
      tokens: { ...tokens },
      tools: toolsObj,
      session_totals: {
        turns: this.completedTurns,
        tokens: { ...this.sessionTokens },
      },
    };
  }
}
