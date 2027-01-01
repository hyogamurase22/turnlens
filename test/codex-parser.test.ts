import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CodexSessionParser } from "../src/providers/codex/parser.js";

function feedLines(parser: CodexSessionParser, events: unknown[]) {
  const emitted = [];
  for (const ev of events) {
    emitted.push(...parser.feedLine(typeof ev === "string" ? ev : JSON.stringify(ev)));
  }
  return emitted;
}

describe("CodexSessionParser", () => {
  it("aggregates multiple API calls and tools within one user turn", () => {
    const parser = new CodexSessionParser();
    const events = [
      {
        type: "session_meta",
        payload: {
          session_id: "sess-1",
          cwd: "/workspace/demo",
          thread_source: "user",
          source: "cli",
        },
      },
      {
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      },
      {
        type: "turn_context",
        payload: { turn_id: "turn-1", model: "gpt-5.4", effort: "high", cwd: "/workspace/demo" },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: {
            type: "UserMessage",
            content: [{ type: "text", text: "テストを書いて\nパーサーを実装してください" }],
          },
        },
      },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "turn-1",
          model: "gpt-5.4",
          usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            cache_write_input_tokens: 0,
            output_tokens: 200,
            reasoning_output_tokens: 50,
            total_tokens: 10200,
          },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: { type: "CommandExecution", command: ["ls"] },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: { type: "CommandExecution", command: ["npm", "test"] },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: { type: "FileChange", changes: {} },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: { type: "McpToolCall", server: "notion", tool: "fetch" },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: { type: "Extension", kind: "web.search" },
        },
      },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "turn-1",
          model: "gpt-5.4",
          usage: {
            input_tokens: 12000,
            cached_input_tokens: 9000,
            cache_write_input_tokens: 500,
            output_tokens: 300,
            reasoning_output_tokens: 100,
            total_tokens: 12300,
          },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-1",
          duration_ms: 14250,
        },
      },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);

    const rec = records[0];
    assert.equal(rec.provider, "codex");
    assert.equal(rec.session_id, "sess-1");
    assert.equal(rec.turn, 1);
    assert.equal(rec.turn_id, "turn-1");
    assert.equal(rec.status, "completed");
    assert.equal(rec.model, "gpt-5.4");
    assert.equal(rec.effort, "high");
    assert.equal(rec.api_calls, 2);
    assert.equal(rec.duration_sec, 14.3);
    assert.equal(rec.prompt_preview, "テストを書いて パーサーを実装してください");
    assert.deepEqual(rec.tokens, {
      input_new: 5000,
      cache_creation: 500,
      cache_read: 17000,
      output: 500,
      reasoning: 150,
    });
    assert.deepEqual(rec.tools, {
      exec: 2,
      file_edit: 1,
      "mcp:notion/fetch": 1,
      web_search: 1,
    });
    assert.equal(rec.session_totals.turns, 1);
    assert.equal(rec.session_totals.tokens.input_new, 5000);
    assert.equal(rec.session_totals.tokens.output, 500);
  });

  it("accumulates session_totals across multiple turns and handles aborted turns", () => {
    const parser = new CodexSessionParser();
    const events = [
      { type: "session_meta", payload: { session_id: "sess-2", cwd: "/w", thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t1",
          model: "gpt-5.4",
          usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 100 },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 2000 } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t2" } },
      { type: "turn_context", payload: { turn_id: "t2", model: "gpt-5.4" } },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t2",
          model: "gpt-5.4",
          usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 0, output_tokens: 50 },
        },
      },
      { type: "event_msg", payload: { type: "turn_aborted", turn_id: "t2", duration_ms: 1100 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 2);
    assert.equal(records[0].turn, 1);
    assert.equal(records[1].turn, 2);
    assert.equal(records[1].status, "aborted");
    assert.equal(records[1].session_totals.turns, 2);
    assert.equal(records[1].session_totals.tokens.input_new, 1300);
    assert.equal(records[1].session_totals.tokens.cache_read, 1700);
    assert.equal(records[1].session_totals.tokens.output, 150);
  });

  it("falls back to event_msg.token_count when token_usage_record is absent", () => {
    const parser = new CodexSessionParser();
    const events = [
      { type: "session_meta", payload: { session_id: "sess-old", cwd: "/w", source: "cli" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 5000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 250,
              reasoning_output_tokens: 40,
            },
          },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 3500 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].api_calls, 1);
    assert.equal(records[0].tokens.input_new, 1000);
    assert.equal(records[0].tokens.cache_read, 4000);
    assert.equal(records[0].tokens.output, 250);
  });

  it("truncates long prompt previews and ignores malformed JSON lines", () => {
    const parser = new CodexSessionParser();
    const longPrompt = "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめも";
    const events = [
      "{not valid json",
      "",
      { type: "session_meta", payload: { session_id: "sess-3", cwd: "/w", thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: { type: "UserMessage", content: [{ type: "text", text: longPrompt }] },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 500 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.ok(records[0].prompt_preview.endsWith("..."));
    assert.ok(records[0].prompt_preview.length <= 33);
  });

  it("identifies non-main threads from session_meta", () => {
    const sub = new CodexSessionParser();
    sub.feedLine(
      JSON.stringify({
        type: "session_meta",
        payload: { session_id: "sub-1", cwd: "/w", thread_source: "subagent" },
      }),
    );
    assert.equal(sub.meta.isMainThread, false);

    const guardian = new CodexSessionParser();
    guardian.feedLine(
      JSON.stringify({
        type: "session_meta",
        payload: { session_id: "g-1", cwd: "/w", thread_source: "guardian_review" },
      }),
    );
    assert.equal(guardian.meta.isMainThread, false);

    const main = new CodexSessionParser();
    main.feedLine(
      JSON.stringify({
        type: "session_meta",
        payload: { session_id: "m-1", cwd: "/w", thread_source: "user" },
      }),
    );
    assert.equal(main.meta.isMainThread, true);
  });

  it("does not double count when token_count arrives before token_usage_record", () => {
    const parser = new CodexSessionParser();
    const events = [
      { type: "session_meta", payload: { session_id: "s-ord", cwd: "/w", thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 100,
            },
            total_token_usage: { input_tokens: 1000, output_tokens: 100 },
          },
        },
      },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t1",
          model: "gpt-5.4",
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 100,
          },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].api_calls, 1);
    assert.equal(records[0].tokens.input_new, 1000);
    assert.equal(records[0].tokens.output, 100);
  });

  it("ignores duplicate completion events and non-object JSON lines", () => {
    const parser = new CodexSessionParser();
    const events = [
      "null",
      "123",
      "[]",
      '"just a string"',
      { type: "session_meta", payload: { session_id: "s-dup", cwd: "/w", thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t1",
          model: "gpt-5.4",
          usage: { input_tokens: 500, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 50 },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    assert.equal(records[0].session_totals.turns, 1);
  });

  it("matches ground truth metrics on anonymized real Codex session fixture", () => {
    const fixturePath = path.resolve("test/fixtures/codex-session-anonymized.jsonl");
    const lines = fs.readFileSync(fixturePath, "utf8").split("\n");
    const parser = new CodexSessionParser();
    const records = [];
    for (const line of lines) {
      records.push(...parser.feedLine(line));
    }

    assert.equal(records.length, 2);

    assert.equal(records[0].turn, 1);
    assert.equal(records[0].api_calls, 5);
    assert.equal(records[0].duration_sec, 18.9);
    assert.equal(records[0].tokens.input_new, 4648);
    assert.equal(records[0].tokens.cache_read, 72030);
    assert.equal(records[0].tokens.output, 545);
    assert.deepEqual(records[0].tools, { exec: 12 });

    assert.equal(records[1].turn, 2);
    assert.equal(records[1].api_calls, 6);
    assert.equal(records[1].duration_sec, 36.0);
    assert.equal(records[1].tokens.input_new, 11752);
    assert.equal(records[1].tokens.cache_read, 126345);
    assert.equal(records[1].tokens.output, 1144);
    assert.deepEqual(records[1].tools, { exec: 13 });
    assert.equal(records[1].session_totals.turns, 2);
    assert.equal(records[1].session_totals.tokens.input_new, 16400);
    assert.equal(records[1].session_totals.tokens.cache_read, 198375);
    assert.equal(records[1].session_totals.tokens.output, 1689);
  });

  it("handles legacy WebSearch, Extension variants, missing kind, and prototype-like names safely", () => {
    const parser = new CodexSessionParser();
    const events = [
      { type: "session_meta", payload: { session_id: "s-ext", cwd: "/w", thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "WebSearch", query: "legacy" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension", kind: "web.search" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension", kind: "foo.bar" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension", kind: "foo_bar" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension", kind: "constructor" } },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "t1", item: { type: "Extension", kind: "__proto__" } },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
    ];

    const records = feedLines(parser, events);
    assert.equal(records.length, 1);
    const tools = records[0].tools;
    assert.equal(tools["web_search"], 2);
    assert.equal(tools["foo.bar"], 1);
    assert.equal(tools["foo_bar"], 1);
    assert.equal(tools["extension"], 1);
    assert.equal(tools["constructor"], 1);
    assert.equal(Object.prototype.hasOwnProperty.call(tools, "__proto__"), true);
    assert.equal(Object.getOwnPropertyDescriptor(tools, "__proto__")?.value, 1);
  });
});
