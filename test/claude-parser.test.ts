import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ClaudeSessionParser } from "../src/providers/claude/parser.js";

function feedLines(parser: ClaudeSessionParser, events: unknown[]) {
  const emitted = [];
  for (const ev of events) {
    emitted.push(...parser.feedLine(typeof ev === "string" ? ev : JSON.stringify(ev)));
  }
  return emitted;
}

describe("ClaudeSessionParser", () => {
  it("deduplicates assistant usage by message.id and aggregates tools + server_tool_use", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      {
        type: "user",
        isSidechain: false,
        isMeta: false,
        uuid: "u-1",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "claude-s1",
        cwd: "/w",
        message: { role: "user", content: "Claude Code の\nパーサーをテストして" },
      },
      // Same message.id emitted twice (thinking row + tool_use row) -> must count as 1 API call
      {
        type: "assistant",
        isSidechain: false,
        sessionId: "claude-s1",
        timestamp: "2026-12-28T00:00:02.000Z",
        effort: "low",
        perTurnEffort: "high",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [{ type: "thinking", thinking: "" }],
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 20000,
            output_tokens: 300,
            output_tokens_details: { thinking_tokens: 100 },
            server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
          },
        },
      },
      {
        type: "assistant",
        isSidechain: false,
        sessionId: "claude-s1",
        timestamp: "2026-12-28T00:00:03.000Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [
            { type: "tool_use", id: "toolu-1", name: "Bash", input: {} },
            { type: "tool_use", id: "toolu-2", name: "Edit", input: {} },
            { type: "tool_use", id: "toolu-3", name: "mcp__notion__notion-fetch", input: {} },
            // Duplicate tool_use id should be ignored
            { type: "tool_use", id: "toolu-1", name: "Bash", input: {} },
          ],
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 20000,
            output_tokens: 300,
            output_tokens_details: { thinking_tokens: 100 },
            server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
          },
        },
      },
      // tool_result user row must not start a new turn
      {
        type: "user",
        isSidechain: false,
        isMeta: false,
        uuid: "u-tool-res",
        sessionId: "claude-s1",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu-1", content: "ok" }],
        },
      },
      // Second API call
      {
        type: "assistant",
        isSidechain: false,
        sessionId: "claude-s1",
        timestamp: "2026-12-28T00:00:08.000Z",
        message: {
          id: "msg-2",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "完了しました" }],
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 25000,
            output_tokens: 120,
          },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        isSidechain: false,
        durationMs: 8450,
        sessionId: "claude-s1",
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    const rec = records[0];
    assert.equal(rec.provider, "claude");
    assert.equal(rec.session_id, "claude-s1");
    assert.equal(rec.turn, 1);
    assert.equal(rec.model, "claude-sonnet-5-5");
    assert.equal(rec.effort, "high");
    assert.equal(rec.api_calls, 2);
    assert.equal(rec.duration_sec, 8.5);
    assert.equal(rec.prompt_preview, "Claude Code の パーサーをテストして");
    assert.deepEqual(rec.tokens, {
      input_new: 15,
      cache_creation: 6000,
      cache_read: 45000,
      output: 420,
      reasoning: 100,
    });
    assert.deepEqual(rec.tools, {
      exec: 1,
      file_edit: 1,
      "mcp:notion/notion-fetch": 1,
      web_search: 2,
      web_fetch: 1,
    });
  });

  it("ignores synthetic, sidechain, and isMeta events and flushes unfinished turn on next user message", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      "null",
      "{bad",
      {
        type: "user",
        isMeta: true,
        isSidechain: false,
        uuid: "u-meta",
        sessionId: "claude-s2",
        message: { role: "user", content: "meta" },
      },
      {
        type: "user",
        isMeta: false,
        isSidechain: false,
        uuid: "u-1",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "claude-s2",
        message: { role: "user", content: "1つ目の発話" },
      },
      {
        type: "assistant",
        isSidechain: false,
        timestamp: "2026-12-28T00:00:04.200Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, output_tokens: 50 },
        },
      },
      {
        type: "assistant",
        isSidechain: false,
        message: {
          id: "msg-syn",
          model: "<synthetic>",
          content: [{ type: "text", text: "synthetic" }],
          usage: { input_tokens: 9999, output_tokens: 9999 },
        },
      },
      {
        type: "assistant",
        isSidechain: true,
        message: {
          id: "msg-side",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "side" }],
          usage: { input_tokens: 8888, output_tokens: 8888 },
        },
      },
      // Next user message without prior turn_duration -> flushes turn 1
      {
        type: "user",
        isMeta: false,
        isSidechain: false,
        uuid: "u-2",
        timestamp: "2026-12-28T00:00:10.000Z",
        sessionId: "claude-s2",
        message: { role: "user", content: "2つ目の発話" },
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].turn, 1);
    assert.equal(records[0].api_calls, 1);
    assert.equal(records[0].duration_sec, 4.2);
    assert.equal(records[0].tokens.input_new, 100);
    assert.equal(records[0].tokens.output, 50);
  });

  it("matches ground truth metrics on anonymized real Claude Code session fixture", () => {
    const fixturePath = path.resolve("test/fixtures/claude-session-anonymized.jsonl");
    const lines = fs.readFileSync(fixturePath, "utf8").split("\n");
    const parser = new ClaudeSessionParser();
    const records = [];
    for (const line of lines) {
      records.push(...parser.feedLine(line));
    }

    assert.equal(records.length, 2);

    assert.equal(records[0].provider, "claude");
    assert.equal(records[0].turn, 1);
    assert.equal(records[0].api_calls, 3);
    assert.equal(records[0].duration_sec, 22.1);
    assert.equal(records[0].tokens.input_new, 6);
    assert.equal(records[0].tokens.cache_creation, 22128);
    assert.equal(records[0].tokens.cache_read, 123554);
    assert.equal(records[0].tokens.output, 1391);
    assert.deepEqual(records[0].tools, { exec: 2 });

    assert.equal(records[1].turn, 2);
    assert.equal(records[1].api_calls, 2);
    assert.equal(records[1].duration_sec, 8.4);
    assert.equal(records[1].tokens.input_new, 4);
    assert.equal(records[1].tokens.cache_creation, 1614);
    assert.equal(records[1].tokens.cache_read, 99130);
    assert.equal(records[1].tokens.output, 703);
    assert.deepEqual(records[1].tools, { exec: 1 });
    assert.equal(records[1].session_totals.turns, 2);
    assert.equal(records[1].session_totals.tokens.cache_read, 222684);
    assert.equal(records[1].session_totals.tokens.output, 2094);
  });

  it("preserves prior fields on partial message.id updates and accepts explicit zero corrections", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      {
        type: "user",
        isSidechain: false,
        isMeta: false,
        uuid: "u-1",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "s-part",
        message: { role: "user", content: "部分更新テスト" },
      },
      {
        type: "assistant",
        isSidechain: false,
        timestamp: "2026-12-28T00:00:01.000Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 50,
            output_tokens: 1,
            server_tool_use: { web_search_requests: 2 },
          },
        },
      },
      // Partial update: omits input_tokens and server_tool_use, updates output_tokens=9 and explicitly corrects cache_creation to 0
      {
        type: "assistant",
        isSidechain: false,
        timestamp: "2026-12-28T00:00:02.000Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [],
          usage: {
            cache_creation_input_tokens: 0,
            output_tokens: 9,
          },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-1",
        timestamp: "2026-12-28T00:00:03.000Z",
        durationMs: 3000,
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].api_calls, 1);
    assert.equal(records[0].tokens.input_new, 100);
    assert.equal(records[0].tokens.cache_creation, 0);
    assert.equal(records[0].tokens.output, 9);
    assert.deepEqual(records[0].tools, { web_search: 2 });
  });

  it("ignores delayed or duplicate turn_duration across next user prompt and skips synthetic-only turns", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      {
        type: "user",
        uuid: "u-A",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "s-dup",
        message: { role: "user", content: "発話A" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:02.000Z",
        message: {
          id: "msg-A",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-A",
        timestamp: "2026-12-28T00:00:03.000Z",
        durationMs: 3000,
      },
      {
        type: "user",
        uuid: "u-B",
        timestamp: "2026-12-28T00:00:10.000Z",
        sessionId: "s-dup",
        message: { role: "user", content: "発話B" },
      },
      // Duplicate / stale turn_duration from turn A arriving after user B
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-A",
        timestamp: "2026-12-28T00:00:03.000Z",
        durationMs: 3000,
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-A-stale-no-dup-uuid",
        timestamp: "2026-12-28T00:00:05.000Z",
        durationMs: 3000,
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:12.000Z",
        message: {
          id: "msg-B",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "ok B" }],
          usage: { input_tokens: 30, output_tokens: 40 },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-B",
        timestamp: "2026-12-28T00:00:13.000Z",
        durationMs: 3000,
      },
      // Synthetic-only turn should not emit a 0-call turn
      {
        type: "user",
        uuid: "u-C",
        timestamp: "2026-12-28T00:00:20.000Z",
        sessionId: "s-dup",
        message: { role: "user", content: "合成のみ" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:21.000Z",
        message: {
          id: "msg-syn",
          model: "<synthetic>",
          content: [{ type: "text", text: "local" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-C",
        timestamp: "2026-12-28T00:00:22.000Z",
        durationMs: 100,
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 2);
    assert.equal(records[0].prompt_preview, "発話A");
    assert.equal(records[0].api_calls, 1);
    assert.equal(records[1].prompt_preview, "発話B");
    assert.equal(records[1].api_calls, 1);
  });

  it("handles image-only prompts, tool_result+text continuation, prototype tool names, and invalid numbers", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      {
        type: "user",
        uuid: "u-img",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "s-edge",
        message: {
          role: "user",
          content: [{ type: "image", source: { type: "base64", data: "..." } }],
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:02.000Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [
            { type: "tool_use", id: "t1", name: "constructor", input: {} },
            { type: "tool_use", id: "t2", name: "__proto__", input: {} },
          ],
          usage: {
            input_tokens: -100,
            cache_creation_input_tokens: 1.5,
            cache_read_input_tokens: 50,
            output_tokens: 25,
          },
        },
      },
      // Mixed tool_result + text must stay in the same turn
      {
        type: "user",
        uuid: "u-tr",
        timestamp: "2026-12-28T00:00:03.000Z",
        sessionId: "s-edge",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "ok" },
            { type: "text", text: "reminder" },
          ],
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-1",
        timestamp: "2026-12-28T00:00:04.000Z",
        durationMs: -500,
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].prompt_preview, "[image]");
    assert.equal(records[0].duration_sec, 0);
    assert.equal(records[0].tokens.input_new, 0);
    assert.equal(records[0].tokens.cache_creation, 0);
    assert.equal(records[0].tokens.cache_read, 50);
    assert.equal(records[0].tokens.output, 25);
    assert.equal(records[0].tools["constructor"], 1);
    assert.equal(Object.prototype.hasOwnProperty.call(records[0].tools, "__proto__"), true);
    assert.equal(Object.getOwnPropertyDescriptor(records[0].tools, "__proto__")?.value, 1);
  });

  it("ignores whitespace-only or missing-text text blocks without splitting turns", () => {
    const parser = new ClaudeSessionParser();
    const events = [
      {
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-28T00:00:00.000Z",
        sessionId: "s-blank",
        message: { role: "user", content: "本物の発話" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:01.000Z",
        message: {
          id: "msg-1",
          model: "claude-sonnet-5-5",
          content: [],
          usage: { input_tokens: 10, output_tokens: 10 },
        },
      },
      {
        type: "user",
        uuid: "u-ws",
        timestamp: "2026-12-28T00:00:02.000Z",
        sessionId: "s-blank",
        message: { role: "user", content: [{ type: "text", text: "   \n\t  " }] },
      },
      {
        type: "user",
        uuid: "u-missing-text",
        timestamp: "2026-12-28T00:00:03.000Z",
        sessionId: "s-blank",
        message: { role: "user", content: [{ type: "text" }] },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T00:00:04.000Z",
        message: {
          id: "msg-2",
          model: "claude-sonnet-5-5",
          content: [],
          usage: { input_tokens: 20, output_tokens: 30 },
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "td-1",
        timestamp: "2026-12-28T00:00:05.000Z",
        durationMs: 5000,
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].prompt_preview, "本物の発話");
    assert.equal(records[0].api_calls, 2);
    assert.equal(records[0].tokens.input_new, 30);
    assert.equal(records[0].tokens.output, 40);
  });
});
