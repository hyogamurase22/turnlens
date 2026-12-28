import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeWatcher } from "../src/providers/claude/watcher.js";
import type { TurnRecord } from "../src/types.js";

function makeClaudeTurnLines(sessionId: string, cwd: string, turnIdx: number, prompt: string): string {
  const events = [
    {
      type: "user",
      isSidechain: false,
      isMeta: false,
      uuid: `u-${turnIdx}`,
      sessionId,
      cwd,
      message: { role: "user", content: prompt },
    },
    {
      type: "assistant",
      isSidechain: false,
      sessionId,
      cwd,
      message: {
        id: `msg-${turnIdx}`,
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 40 },
      },
    },
    {
      type: "system",
      subtype: "turn_duration",
      isSidechain: false,
      durationMs: 1200,
      sessionId,
      cwd,
    },
  ];
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("ClaudeWatcher", () => {
  let tmpDir: string;
  let projectsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnlens-claude-test-"));
    projectsDir = path.join(tmpDir, "projects");
    fs.mkdirSync(path.join(projectsDir, "-proj-a"), { recursive: true });
    fs.mkdirSync(path.join(projectsDir, "-proj-a", "s1", "subagents"), { recursive: true });
    fs.mkdirSync(path.join(projectsDir, "-proj-b"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("watches matching cwd sessions, skips subagents, and emits appended turns", async () => {
    const mainFile = path.join(projectsDir, "-proj-a", "s1.jsonl");
    const subFile = path.join(projectsDir, "-proj-a", "s1", "subagents", "agent-1.jsonl");
    const otherFile = path.join(projectsDir, "-proj-b", "s2.jsonl");

    fs.writeFileSync(mainFile, makeClaudeTurnLines("s1", "/proj/a", 1, "既存ターン"));
    fs.writeFileSync(subFile, makeClaudeTurnLines("sub1", "/proj/a", 1, "サブエージェント"));
    fs.writeFileSync(otherFile, makeClaudeTurnLines("s2", "/proj/b", 1, "別プロジェクト"));

    const emitted: TurnRecord[] = [];
    const watcher = new ClaudeWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir: projectsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 0);

    fs.appendFileSync(mainFile, makeClaudeTurnLines("s1", "/proj/a", 2, "新しいターン"));
    fs.appendFileSync(subFile, makeClaudeTurnLines("sub1", "/proj/a", 2, "サブ追記"));
    fs.appendFileSync(otherFile, makeClaudeTurnLines("s2", "/proj/b", 2, "別追記"));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].provider, "claude");
    assert.equal(emitted[0].turn, 2);
    assert.equal(emitted[0].prompt_preview, "新しいターン");
  });

  it("discovers cwd even when it appears after line 30", async () => {
    const deepFile = path.join(projectsDir, "-proj-a", "s-deep.jsonl");
    const snapshots = Array.from({ length: 35 }, (_, i) =>
      JSON.stringify({ type: "file-history-snapshot", index: i }),
    ).join("\n");
    fs.writeFileSync(deepFile, `${snapshots}\n${makeClaudeTurnLines("s-deep", "/proj/a", 1, "36行目以降")}`);

    const emitted: TurnRecord[] = [];
    const watcher = new ClaudeWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir: projectsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-deep");
    assert.equal(emitted[0].prompt_preview, "36行目以降");
  });

  it("retries snapshot-only files until cwd arrives and tracks cwd-less files under --all", async () => {
    const newFile = path.join(projectsDir, "-proj-a", "s-late-cwd.jsonl");
    fs.writeFileSync(newFile, JSON.stringify({ type: "file-history-snapshot", index: 0 }) + "\n");

    const emitted: TurnRecord[] = [];
    const watcher = new ClaudeWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir: projectsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 0);

    // Append real turns containing cwd=/proj/a
    fs.appendFileSync(newFile, makeClaudeTurnLines("s-late-cwd", "/proj/a", 1, "遅延cwdテスト"));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-late-cwd");
    assert.equal(emitted[0].prompt_preview, "遅延cwdテスト");

    // Under --all, a file without cwd at all is still tracked
    const noCwdFile = path.join(projectsDir, "-proj-a", "s-nocwd.jsonl");
    const noCwdEvents = [
      { type: "user", uuid: "u-1", sessionId: "s-nocwd", message: { role: "user", content: "cwdなし" } },
      { type: "assistant", message: { id: "m-1", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 5, output_tokens: 5 } } },
      { type: "system", subtype: "turn_duration", uuid: "td-1", durationMs: 500 },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";
    fs.writeFileSync(noCwdFile, noCwdEvents);

    const emittedAll: TurnRecord[] = [];
    const watcherAll = new ClaudeWatcher({
      cwd: "/proj/other",
      all: true,
      history: true,
      intervalMs: 60_000,
      sessionsDir: projectsDir,
    });
    await watcherAll.start((rec) => emittedAll.push(rec));
    watcherAll.stop();

    assert.ok(emittedAll.some((r) => r.session_id === "s-nocwd" && r.prompt_preview === "cwdなし"));
  });
});
