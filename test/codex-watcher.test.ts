import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexWatcher } from "../src/providers/codex/watcher.js";
import type { TurnRecord } from "../src/types.js";

function makeSessionLines(sessionId: string, cwd: string, turnId: string, prompt: string, threadSource = "user"): string {
  const events = [
    { type: "session_meta", payload: { session_id: sessionId, cwd, thread_source: threadSource } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "turn_context", payload: { turn_id: turnId, model: "gpt-5.4", cwd } },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: turnId,
        item: { type: "UserMessage", content: [{ type: "text", text: prompt }] },
      },
    },
    {
      type: "token_usage_record",
      payload: {
        turn_id: turnId,
        model: "gpt-5.4",
        usage: { input_tokens: 1000, cached_input_tokens: 500, cache_write_input_tokens: 0, output_tokens: 100 },
      },
    },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId, duration_ms: 1500 } },
  ];
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function makeTurnLines(turnId: string, prompt: string): string {
  const events = [
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: turnId,
        item: { type: "UserMessage", content: [{ type: "text", text: prompt }] },
      },
    },
    {
      type: "token_usage_record",
      payload: {
        turn_id: turnId,
        model: "gpt-5.4",
        usage: { input_tokens: 2000, cached_input_tokens: 1000, cache_write_input_tokens: 0, output_tokens: 200 },
      },
    },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId, duration_ms: 2500 } },
  ];
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("CodexWatcher", () => {
  let tmpDir: string;
  let sessionsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnlens-test-"));
    sessionsDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(path.join(sessionsDir, "2026", "12", "26"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("skips pre-existing turns by default and emits newly appended turns (including split lines)", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-00-00-s1.jsonl");
    fs.writeFileSync(file, makeSessionLines("s1", "/proj/a", "t1", "既存ターン"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });

    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 0);

    // Append turn 2 in two chunks (simulating partial write without trailing newline)
    const turn2 = makeTurnLines("t2", "新しいターン");
    const splitAt = turn2.length - 10;
    fs.appendFileSync(file, turn2.slice(0, splitAt));
    await watcher.pollOnce();
    assert.equal(emitted.length, 0);

    fs.appendFileSync(file, turn2.slice(splitAt));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].turn, 2);
    assert.equal(emitted[0].prompt_preview, "新しいターン");
    assert.equal(emitted[0].session_totals.turns, 2);
  });

  it("emits pre-existing turns when history=true", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-00-00-s1.jsonl");
    fs.writeFileSync(file, makeSessionLines("s1", "/proj/a", "t1", "過去ターン"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });

    await watcher.start((rec) => emitted.push(rec));
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].turn, 1);
    assert.equal(emitted[0].prompt_preview, "過去ターン");
  });

  it("follows new sessions in the same cwd, ignores other cwd unless all=true, and ignores subagents", async () => {
    const emittedCwd: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emittedCwd.push(rec));

    // New session in same cwd
    const fSame = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-05-00-s2.jsonl");
    fs.writeFileSync(fSame, makeSessionLines("s2", "/proj/a", "t1", "同じプロジェクト"));

    // New session in different cwd (should be ignored)
    const fOther = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-05-01-s3.jsonl");
    fs.writeFileSync(fOther, makeSessionLines("s3", "/proj/b", "t1", "別プロジェクト"));

    // New subagent session in same cwd (should be ignored)
    const fSub = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-05-02-s4.jsonl");
    fs.writeFileSync(fSub, makeSessionLines("s4", "/proj/a", "t1", "サブエージェント", "subagent"));

    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emittedCwd.length, 1);
    assert.equal(emittedCwd[0].session_id, "s2");

    // With all=true and history=true, both s2 and s3 are included, still excluding subagent s4
    const emittedAll: TurnRecord[] = [];
    const watcherAll = new CodexWatcher({
      cwd: "/proj/a",
      all: true,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcherAll.start((rec) => emittedAll.push(rec));
    watcherAll.stop();

    const ids = emittedAll.map((r) => r.session_id).sort();
    assert.deepEqual(ids, ["s2", "s3"]);
  });

  it("handles UTF-8 multibyte split writes without corruption", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-10-00-utf8.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-utf8", "/proj/a", "t1", "最初"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));

    const turn2Buf = Buffer.from(makeTurnLines("t2", "日本語マルチバイト分割テスト"), "utf8");
    const targetByteIdx = turn2Buf.indexOf(Buffer.from("日本語", "utf8")) + 1; // mid-character split
    fs.appendFileSync(file, turn2Buf.subarray(0, targetByteIdx));
    await watcher.pollOnce();
    assert.equal(emitted.length, 0);

    fs.appendFileSync(file, turn2Buf.subarray(targetByteIdx));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].prompt_preview, "日本語マルチバイト分割テスト");
  });

  it("resets tracking when a log file is truncated and recreated", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-20-00-trunc.jsonl");
    fs.writeFileSync(
      file,
      makeSessionLines("s-trunc", "/proj/a", "t1", "長い最初のプロンプトメッセージでファイルサイズを大きくする") +
        makeTurnLines("t2", "2ターン目"),
    );

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 0);

    // Truncate and write a smaller new session
    fs.writeFileSync(file, makeSessionLines("s-trunc-new", "/proj/a", "t-new", "再作成後"));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-trunc-new");
    assert.equal(emitted[0].turn, 1);
    assert.equal(emitted[0].prompt_preview, "再作成後");
  });

  it("matches cwd strictly so child project directories are excluded by default", async () => {
    const fChild = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-30-00-child.jsonl");
    fs.writeFileSync(fChild, makeSessionLines("s-child", "/proj/a/other-repo", "t1", "別リポジトリ"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    watcher.stop();

    assert.equal(emitted.length, 0);
  });

  it("detects file replacement with same-sized or larger files via inode change", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-40-00-rep.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-rep-1", "/proj/a", "t1", "AAAA"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 0);

    // Replace via atomic rename with an exact same-sized file (new inode)
    const tmpSame = `${file}.tmp1`;
    fs.writeFileSync(tmpSame, makeSessionLines("s-rep-2", "/proj/a", "t2", "BBBB"));
    fs.renameSync(tmpSame, file);
    await watcher.pollOnce();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-rep-2");
    assert.equal(emitted[0].prompt_preview, "BBBB");

    // Replace via atomic rename with a larger file (new inode)
    const tmpLarger = `${file}.tmp2`;
    fs.writeFileSync(
      tmpLarger,
      makeSessionLines("s-rep-3", "/proj/a", "t3", "より大きいファイルに置き換えた場合のプロンプト"),
    );
    fs.renameSync(tmpLarger, file);
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].session_id, "s-rep-3");
    assert.equal(emitted[1].turn, 1);
  });

  it("propagates unexpected errors thrown by onTurn callback instead of swallowing them", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-50-00-err.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-err", "/proj/a", "t1", "エラー検証"));

    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });

    try {
      await assert.rejects(
        () =>
          watcher.start(() => {
            throw new Error("callback boom");
          }),
        /callback boom/,
      );
    } finally {
      watcher.stop();
    }
  });

  it("tracks concurrent appends across multiple sessions independently", async () => {
    const f1 = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-00-00-m1.jsonl");
    const f2 = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-00-01-m2.jsonl");
    fs.writeFileSync(f1, makeSessionLines("m1", "/proj/a", "t1", "セッション1初回"));
    fs.writeFileSync(f2, makeSessionLines("m2", "/proj/a", "t1", "セッション2初回"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));

    fs.appendFileSync(f1, makeTurnLines("t2", "セッション1追加"));
    fs.appendFileSync(f2, makeTurnLines("t2", "セッション2追加"));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 2);
    const bySession = new Map(emitted.map((r) => [r.session_id, r]));
    assert.equal(bySession.get("m1")?.session_totals.turns, 2);
    assert.equal(bySession.get("m2")?.session_totals.turns, 2);
    assert.equal(bySession.get("m1")?.prompt_preview, "セッション1追加");
    assert.equal(bySession.get("m2")?.prompt_preview, "セッション2追加");
  });

  it("handles JSONL lines larger than the 64KB read chunk size", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-10-00-big.jsonl");
    const hugePrompt = "あ".repeat(40_000); // ~120KB in UTF-8
    fs.writeFileSync(file, makeSessionLines("s-big", "/proj/a", "t1", hugePrompt));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-big");
    assert.equal(emitted[0].prompt_preview, `${"あ".repeat(30)}...`);
  });

  it("recovers subsequent turns on the next poll after an onTurn callback throws", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-20-00-rec.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-rec", "/proj/a", "tF", "ターンF"));

    const emitted: string[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => {
      if (rec.turn_id === "tG") {
        throw new Error("boom on G");
      }
      emitted.push(rec.turn_id);
    });
    assert.deepEqual(emitted, ["tF"]);

    // Append turns G and H together; G throws, next poll must still emit H
    fs.appendFileSync(file, makeTurnLines("tG", "ターンG") + makeTurnLines("tH", "ターンH"));
    await assert.rejects(() => watcher.pollOnce(), /boom on G/);
    await watcher.pollOnce();
    watcher.stop();

    assert.deepEqual(emitted, ["tF", "tH"]);
  });

  it("stops tracking when a file is truncated and overwritten with another project's session", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-30-00-cross.jsonl");
    fs.writeFileSync(
      file,
      makeSessionLines("s-a", "/proj/a", "t1", "プロジェクトAのとても長いプロンプトでサイズを稼ぐ") +
        makeTurnLines("t2", "2ターン目"),
    );

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: false,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));

    // In-place truncate (same inode) with a shorter session from /proj/b
    fs.writeFileSync(file, makeSessionLines("s-b", "/proj/b", "t1", "別"));
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 0);
  });

  it("re-evaluates previously ignored path when replaced with a matching project session", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-40-00-reinc.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-a1", "/proj/a", "t1", "初回A"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 1);

    // Replace with project B -> becomes ignored
    const tmpB = `${file}.tmpB`;
    fs.writeFileSync(tmpB, makeSessionLines("s-b1", "/proj/b", "t1", "別B"));
    fs.renameSync(tmpB, file);
    await watcher.pollOnce();
    assert.equal(emitted.length, 1);

    // Replace again with project A -> must recover and emit
    const tmpA2 = `${file}.tmpA2`;
    fs.writeFileSync(tmpA2, makeSessionLines("s-a2", "/proj/a", "t1", "復帰A"));
    fs.renameSync(tmpA2, file);
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].session_id, "s-a2");
    assert.equal(emitted[1].prompt_preview, "復帰A");
  });

  it("discards stale state on 0-byte truncate and does not mix sessions when rewritten larger", async () => {
    const file = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T10-50-00-zero.jsonl");
    fs.writeFileSync(file, makeSessionLines("s-a", "/proj/a", "t1", "A初回"));

    const emitted: TurnRecord[] = [];
    const watcher = new CodexWatcher({
      cwd: "/proj/a",
      all: false,
      history: true,
      intervalMs: 60_000,
      sessionsDir,
    });
    await watcher.start((rec) => emitted.push(rec));
    assert.equal(emitted.length, 1);

    // Truncate to 0 bytes and poll while empty
    fs.truncateSync(file, 0);
    await watcher.pollOnce();

    // Rewrite same file with a larger session from another project /proj/b
    fs.writeFileSync(
      file,
      makeSessionLines("s-b", "/proj/b", "t1", "プロジェクトBのとても長いプロンプトで元より大きくする") +
        makeTurnLines("t2", "B2ターン目"),
    );
    await watcher.pollOnce();
    watcher.stop();

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].session_id, "s-a");
  });
});
