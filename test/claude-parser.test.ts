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
});
