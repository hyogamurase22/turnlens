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
    estimated_cost_usd: {
      tokens: 0.06,
      tools: 0.02,
      total: 0.08,
    },
    session_totals: {
      turns: 4,
      tokens: {
        input_new: 41200,
        cache_creation: 0,
        cache_read: 160500,
        output: 4920,
      },
      estimated_cost_usd: 0.31,
    },
    ...overrides,
  };
}

describe("formatters", () => {
  it("formats human-readable multi-line turn summary", () => {
    const out = formatTurnText(makeRecord());
    assert.match(out, /\[Turn #4 \| 5 calls \| 14\.2s\] "ログのパーサーを修正してテストを\.\.\."/);
    assert.match(out, /Tokens\s*: in 12,450 \| cache_w 0 \| cache_r 48,200 \| out 1,180/);
    assert.match(out, /Tools\s*: .*exec x3/);
    assert.match(out, /Tools\s*: .*web_search x2/);
    assert.match(out, /Cost\s*: token \$0\.06 \+ tools \$0\.02 = \$0\.08/);
    assert.match(out, /Session\s*: 4 turns \| in 41,200 \| cache_r 160,500 \| out 4,920 \| \$0\.31/);
  });

  it("handles empty tools, aborted status, and unknown model cost gracefully", () => {
    const out = formatTurnText(
      makeRecord({
        status: "aborted",
        tools: {},
        estimated_cost_usd: { tokens: null, tools: 0, total: null },
        session_totals: {
          turns: 1,
          tokens: { input_new: 100, cache_creation: 0, cache_read: 0, output: 10 },
          estimated_cost_usd: null,
        },
      }),
    );
    assert.match(out, /\[Turn #4 \| 5 calls \| 14\.2s \| aborted\]/);
    assert.match(out, /Tools\s*: none/);
    assert.match(out, /Cost\s*: N\/A/);
    assert.match(out, /Session\s*: .*N\/A/);
  });

  it("formats single-line JSONL output", () => {
    const line = formatTurnJson(makeRecord());
    assert.equal(line.includes("\n"), false);
    const parsed = JSON.parse(line);
    assert.equal(parsed.turn, 4);
    assert.equal(parsed.tokens.input_new, 12450);
    assert.equal(parsed.tools.web_search, 2);
    assert.equal(parsed.estimated_cost_usd.total, 0.08);
  });
});
