import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatTurnText } from "../src/formatters/text.js";
import { formatTurnJson } from "../src/formatters/json.js";
import type { TurnRecord } from "../src/types.js";

function makeRecord(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    provider: "codex",
    session_id: "sess-1",
    turn: 4,
    turn_id: "turn-4",
    status: "completed",
    prompt_preview: "ログのパーサーを修正してテストを...",
    model: "gpt-5.4",
    effort: "medium",
    api_calls: 5,
    duration_sec: 14.2,
    tokens: {
      input_new: 12450,
      cache_creation: 0,
      cache_read: 48200,
      output: 1180,
    },
    tools: {
      web_search: 2,
      exec: 3,
    },
    session_totals: {
      turns: 4,
      tokens: {
        input_new: 41200,
        cache_creation: 0,
        cache_read: 160500,
        output: 4920,
      },
    },
    ...overrides,
  };
}

describe("formatters", () => {
  it("formats human-readable multi-line turn summary", () => {
    const out = formatTurnText(makeRecord());
    assert.match(out, /\[Turn #4 \| codex \| gpt-5\.4 \(medium\) \| 5 calls \| 14\.2s\] "ログのパーサーを修正してテストを\.\.\."/);
    assert.match(out, /Tokens\s*: in 12,450 \| cache_w 0 \| cache_r 48,200 \| out 1,180/);
    assert.match(out, /Tools\s*: exec x3 \| web_search x2/);
    assert.match(out, /Session\s*: 4 turns \| in 41,200 \| cache_r 160,500 \| out 4,920/);
  });

  it("handles empty tools, missing model/effort, and aborted status gracefully", () => {
    const out = formatTurnText(
      makeRecord({
        status: "aborted",
        model: null,
        effort: null,
        tools: {},
        session_totals: {
          turns: 1,
          tokens: { input_new: 100, cache_creation: 0, cache_read: 0, output: 10 },
        },
      }),
    );
    assert.match(out, /\[Turn #4 \| codex \| 5 calls \| 14\.2s \| aborted\]/);
    assert.match(out, /Tools\s*: none/);
    assert.match(out, /Session\s*: 1 turn \| in 100 \| cache_r 0 \| out 10/);

    const modelOnly = formatTurnText(makeRecord({ effort: null }));
    assert.match(modelOnly, /\[Turn #4 \| codex \| gpt-5\.4 \| 5 calls \| 14\.2s\]/);
  });

  it("formats single-line JSONL output", () => {
    const line = formatTurnJson(makeRecord());
    assert.equal(line.includes("\n"), false);
    const parsed = JSON.parse(line);
    assert.equal(parsed.turn, 4);
    assert.equal(parsed.tokens.input_new, 12450);
    assert.equal(parsed.tools.web_search, 2);
  });
});
