import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI_PATH = path.resolve("dist/src/cli.js");
const FIXTURE_PATH = path.resolve("test/fixtures/codex-session-anonymized.jsonl");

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

    const child = spawn(process.execPath, [CLI_PATH, "--interval", "50"], {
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
    while (!stderr.includes("watching Codex sessions") && !exitedEarly && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(exitedEarly, false, "CLI should stay resident in watch mode");
    assert.match(stderr, /watching Codex sessions/);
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
    assert.match(stdout, /\[Turn #2 \| 1 call \| 2\.3s\] "リアルタイム追記テスト"/);
    assert.match(stdout, /Session : 2 turns/);
  });

  it("outputs JSONL accurately for --file --history --once --json", () => {
    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "--file", FIXTURE_PATH, "--history", "--once", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0);
    const lines = res.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    const t1 = JSON.parse(lines[0]);
    const t2 = JSON.parse(lines[1]);
    assert.equal(t1.api_calls, 5);
    assert.equal(t1.tokens.input_new, 4648);
    assert.equal(t2.api_calls, 6);
    assert.equal(t2.session_totals.turns, 2);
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
