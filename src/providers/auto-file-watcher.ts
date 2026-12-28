import fs from "node:fs";
import path from "node:path";
import type { TurnRecord } from "../types.js";
import { ClaudeWatcher } from "./claude/watcher.js";
import { CodexWatcher } from "./codex/watcher.js";
import type { SessionWatcher, WatchOptions } from "./types.js";

export type DetectedProvider = "codex" | "claude" | "unknown";

const DETECT_MAX_BYTES = 256 * 1024;

export function detectFileProvider(filePath: string): DetectedProvider {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return "unknown";

    fd = fs.openSync(filePath, "r");
    const toRead = Math.min(DETECT_MAX_BYTES, stat.size);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return "unknown";

    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const t = obj.type;

      if (
        t === "session_meta" ||
        t === "turn_context" ||
        t === "token_usage_record" ||
        t === "event_msg" ||
        t === "response_item"
      ) {
        return "codex";
      }
      if (
        t === "user" ||
        t === "assistant" ||
        (t === "system" && typeof obj.subtype === "string") ||
        t === "file-history-snapshot" ||
        t === "permission-mode"
      ) {
        return "claude";
      }
    }
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Watches a single --file path with 3-state provider detection (codex / claude / unknown).
 * When the file is initially empty or mid-write, retries detection until a known format appears.
 */
export class AutoFileWatcher implements SessionWatcher {
  private readonly options: WatchOptions;
  private readonly filePath: string;
  private delegate: SessionWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private _detectedProvider: DetectedProvider = "unknown";

  constructor(options: WatchOptions) {
    if (!options.file) {
      throw new Error("AutoFileWatcher requires options.file");
    }
    this.options = options;
    this.filePath = path.resolve(options.file);
  }

  get detectedProvider(): DetectedProvider {
    return this._detectedProvider;
  }

  async start(onTurn: (record: TurnRecord) => void): Promise<void> {
    const stat = fs.statSync(this.filePath);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${this.options.file}`);
    }
    fs.accessSync(this.filePath, fs.constants.R_OK);

    const detected = detectFileProvider(this.filePath);
    if (detected !== "unknown") {
      await this.attachDelegate(detected, onTurn, this.options.history);
      return;
    }

    if (this.options.intervalMs <= 0) {
      throw new Error(`Unable to detect provider format for file: ${this.options.file} (use --provider codex|claude)`);
    }

    this.timer = setInterval(() => {
      const next = detectFileProvider(this.filePath);
      if (next !== "unknown") {
        this.clearDetectTimer();
        // File became readable after startup, so emit newly written turns from the start
        void this.attachDelegate(next, onTurn, true).catch((err) => {
          process.stderr.write(`turnlens watcher error: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      }
    }, this.options.intervalMs);
  }

  stop(): void {
    this.clearDetectTimer();
    if (this.delegate) {
      this.delegate.stop();
      this.delegate = null;
    }
  }

  private clearDetectTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async attachDelegate(
    provider: "codex" | "claude",
    onTurn: (record: TurnRecord) => void,
    history: boolean,
  ): Promise<void> {
    this._detectedProvider = provider;
    const opts: WatchOptions = { ...this.options, history };
    this.delegate = provider === "codex" ? new CodexWatcher(opts) : new ClaudeWatcher(opts);
    await this.delegate.start(onTurn);
  }
}
