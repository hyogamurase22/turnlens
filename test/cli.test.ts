import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI_PATH = path.resolve("dist/src/cli.js");
const CODEX_FIXTURE_PATH = path.resolve("test/fixtures/codex-session-anonymized.jsonl");
const CLAUDE_FIXTURE_PATH = path.resolve("test/fixtures/claude-session-anonymized.jsonl");

describe("CLI E2E", () => {
  let tmpDir: string;
  let sessionsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnlens-cli-e2e-"));
    sessionsDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(path.join(sessionsDir, "2026", "12", "26"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stays resident in watch mode, emits appended turns after startup, and exits cleanly on SIGINT", async () => {
    const projectDir = path.join(tmpDir, "proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T09-00-00-e2e.jsonl");
    const initial = [
      { type: "session_meta", payload: { session_id: "s-e2e", cwd: projectDir, thread_source: "user" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4", cwd: projectDir } },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t1",
          model: "gpt-5.4",
          usage: { input_tokens: 1000, cached_input_tokens: 500, cache_write_input_tokens: 0, output_tokens: 100 },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";
    fs.writeFileSync(sessionFile, initial);

    const child = spawn(process.execPath, [CLI_PATH, "--provider", "codex", "--interval", "50"], {
      cwd: projectDir,
      env: { ...process.env, CODEX_SESSIONS_DIR: sessionsDir },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let exitedEarly = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", () => {
      exitedEarly = true;
    });

    // Wait deterministically for startup banner emitted after initial sync completes
    const startDeadline = Date.now() + 3000;
    while (!stderr.includes("watching codex sessions") && !exitedEarly && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(exitedEarly, false, "CLI should stay resident in watch mode");
    assert.match(stderr, /watching codex sessions/);
    assert.equal(stdout, "");

    const turn2 = [
      { type: "event_msg", payload: { type: "task_started", turn_id: "t2" } },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t2",
          item: { type: "UserMessage", content: [{ type: "text", text: "リアルタイム追記テスト" }] },
        },
      },
      {
        type: "token_usage_record",
        payload: {
          turn_id: "t2",
          model: "gpt-5.4",
          usage: { input_tokens: 3000, cached_input_tokens: 2000, cache_write_input_tokens: 0, output_tokens: 250 },
        },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t2", duration_ms: 2300 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";
    fs.appendFileSync(sessionFile, turn2);

    const deadline = Date.now() + 3000;
    while (!stdout.includes("Session :") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.kill("SIGINT");
    });

    assert.equal(exitCode, 0);
    assert.match(stdout, /\[Turn #2 \| codex \| gpt-5\.4 \| 1 call \| 2\.3s\] "リアルタイム追記テスト"/);
    assert.match(stdout, /Session : 2 turns/);
  });

  it("outputs JSONL accurately for Codex and Claude fixtures via auto-detection", () => {
    const codexRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--file", CODEX_FIXTURE_PATH, "--history", "--once", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(codexRes.status, 0);
    const codexLines = codexRes.stdout.trim().split("\n").filter(Boolean);
    assert.equal(codexLines.length, 2);
    assert.equal(JSON.parse(codexLines[0]).provider, "codex");
    assert.equal(JSON.parse(codexLines[0]).tokens.input_new, 4648);

    const claudeRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--file", CLAUDE_FIXTURE_PATH, "--history", "--once", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(claudeRes.status, 0);
    const claudeLines = claudeRes.stdout.trim().split("\n").filter(Boolean);
    assert.equal(claudeLines.length, 2);
    assert.equal(JSON.parse(claudeLines[0]).provider, "claude");
    assert.equal(JSON.parse(claudeLines[0]).api_calls, 3);
    assert.equal(JSON.parse(claudeLines[0]).tokens.cache_creation, 22128);
  });

  it("exits with code 1 when --provider is invalid", () => {
    const res = spawnSync(process.execPath, [CLI_PATH, "--provider", "unknown", "--once"], {
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Error: --provider/);
  });

  it("re-detects provider on an initially empty --file in watch mode and errors on unknown --file with --once", async () => {
    const emptyFile = path.join(tmpDir, "late-codex.jsonl");
    fs.writeFileSync(emptyFile, "");

    const onceRes = spawnSync(process.execPath, [CLI_PATH, "--file", emptyFile, "--once"], {
      encoding: "utf8",
    });
    assert.equal(onceRes.status, 1);
    assert.match(onceRes.stderr, /Unable to detect provider format/);

    const child = spawn(process.execPath, [CLI_PATH, "--file", emptyFile, "--interval", "50"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const startDeadline = Date.now() + 3000;
    while (!stderr.includes("watching auto-detect sessions") && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(stderr, /watching auto-detect sessions/);

    // Write a Codex session into the previously empty file
    const codexContent = fs.readFileSync(CODEX_FIXTURE_PATH, "utf8");
    fs.writeFileSync(emptyFile, codexContent);

    const deadline = Date.now() + 3000;
    while (!stdout.includes("[Turn #2 | codex") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.kill("SIGINT");
    });
    assert.equal(exitCode, 0);
    assert.match(stdout, /\[Turn #1 \| codex/);
    assert.match(stdout, /\[Turn #2 \| codex/);
  });

  it("watches both Codex and Claude Code simultaneously with --provider all", async () => {
    const projectDir = path.join(tmpDir, "both-proj");
    const claudeDir = path.join(tmpDir, "claude-projects", "-both-proj");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const codexFile = path.join(sessionsDir, "2026", "12", "26", "rollout-2026-12-26T11-00-00-both.jsonl");
    const claudeFile = path.join(claudeDir, "c-both.jsonl");
    fs.writeFileSync(
      codexFile,
      JSON.stringify({ type: "session_meta", payload: { session_id: "cx-1", cwd: projectDir, thread_source: "user" } }) + "\n",
    );
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({ type: "file-history-snapshot", cwd: projectDir, sessionId: "cl-1" }) + "\n",
    );

    const child = spawn(process.execPath, [CLI_PATH, "--provider", "all", "--interval", "50"], {
      cwd: projectDir,
      env: {
        ...process.env,
        CODEX_SESSIONS_DIR: sessionsDir,
        CLAUDE_PROJECTS_DIR: path.join(tmpDir, "claude-projects"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const startDeadline = Date.now() + 3000;
    while (!stderr.includes("watching Codex & Claude Code sessions") && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    fs.appendFileSync(
      codexFile,
      [
        { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
        { type: "token_usage_record", payload: { turn_id: "t1", model: "gpt-5.4", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    fs.appendFileSync(
      claudeFile,
      [
        { type: "user", uuid: "u1", timestamp: "2026-12-28T00:00:00.000Z", sessionId: "cl-1", cwd: projectDir, message: { role: "user", content: "Claude発話" } },
        { type: "assistant", timestamp: "2026-12-28T00:00:01.000Z", message: { id: "m1", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 15 } } },
        { type: "system", subtype: "turn_duration", uuid: "td1", timestamp: "2026-12-28T00:00:02.000Z", durationMs: 2000 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    const deadline = Date.now() + 3000;
    while ((!stdout.includes("| codex |") || !stdout.includes("| claude |")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.kill("SIGINT");
    });

    assert.equal(exitCode, 0);
    assert.match(stdout, /\[Turn #1 \| codex \|/);
    assert.match(stdout, /\[Turn #1 \| claude \|/);
  });

  it("auto-detects provider even when the first JSONL line exceeds 256KB", () => {
    const hugeMetaFile = path.join(tmpDir, "huge-meta-codex.jsonl");
    const events = [
      {
        type: "session_meta",
        payload: {
          session_id: "s-huge",
          cwd: "/w",
          thread_source: "user",
          base_instructions: { text: "x".repeat(280_000) },
        },
      },
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "token_usage_record", payload: { turn_id: "t1", model: "gpt-5.4", usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 10 } } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", duration_ms: 1000 } },
    ];
    fs.writeFileSync(hugeMetaFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "--file", hugeMetaFile, "--history", "--once", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0);
    const rec = JSON.parse(res.stdout.trim());
    assert.equal(rec.provider, "codex");
    assert.equal(rec.session_id, "s-huge");
    assert.equal(rec.tokens.input_new, 50);
  });

  it("exits with code 1 when --file does not exist or is a directory", () => {
    const missing = spawnSync(
      process.execPath,
      [CLI_PATH, "--file", path.join(tmpDir, "missing.jsonl"), "--once"],
      { encoding: "utf8" },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Error:/);

    const dirRes = spawnSync(process.execPath, [CLI_PATH, "--file", tmpDir, "--once"], {
      encoding: "utf8",
    });
    assert.equal(dirRes.status, 1);
    assert.match(dirRes.stderr, /Error:/);
  });

  it("exits with code 1 when --interval is invalid or exceeds 32-bit timer limit", () => {
    for (const bad of ["500abc", "50.9", "-10", "10", "2147483648"]) {
      const res = spawnSync(process.execPath, [CLI_PATH, "--interval", bad, "--once"], {
        encoding: "utf8",
      });
      assert.equal(res.status, 1, `expected failure for --interval ${bad}`);
    }
  });
});
