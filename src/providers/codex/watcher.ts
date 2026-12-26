import fs from "node:fs";
import path from "node:path";
import type { TurnRecord } from "../../types.js";
import type { SessionWatcher, WatchOptions } from "../types.js";
import { CodexSessionParser } from "./parser.js";
import { getCodexSessionsDir, isCwdMatch, listSessionFiles, readSessionMeta } from "./paths.js";

interface TrackedFile {
  filePath: string;
  dev: number;
  ino: number;
  offset: number;
  remainderChunks: Buffer[];
  parser: CodexSessionParser;
  needsMetaCheck: boolean;
}

interface IgnoredFileState {
  dev: number;
  ino: number;
  size: number;
}

const READ_CHUNK_BYTES = 64 * 1024;
const DISCOVERY_INTERVAL_MS = 3000;

export class CodexWatcher implements SessionWatcher {
  private readonly options: WatchOptions;
  private readonly sessionsDir: string;
  private readonly tracked = new Map<string, TrackedFile>();
  private readonly ignored = new Map<string, IgnoredFileState>();
  private onTurn: ((record: TurnRecord) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private lastDiscoveryAt = 0;

  constructor(options: WatchOptions) {
    this.options = options;
    this.sessionsDir = getCodexSessionsDir(options.sessionsDir);
  }

  async start(onTurn: (record: TurnRecord) => void): Promise<void> {
    this.onTurn = onTurn;

    if (this.options.file) {
      const target = path.resolve(this.options.file);
      const stat = fs.statSync(target);
      if (!stat.isFile()) {
        throw new Error(`Not a regular file: ${this.options.file}`);
      }
      fs.accessSync(target, fs.constants.R_OK);
    }

    await this.scanFiles(true, true);

    if (this.options.intervalMs > 0) {
      this.timer = setInterval(() => {
        const shouldDiscover = Date.now() - this.lastDiscoveryAt >= DISCOVERY_INTERVAL_MS;
        void this.pollInternal(shouldDiscover).catch((err) => {
          process.stderr.write(`turnlens poll error: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      }, this.options.intervalMs);
    }
  }

  async pollOnce(): Promise<void> {
    await this.pollInternal(true);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async pollInternal(discoverNewFiles: boolean): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.scanFiles(false, discoverNewFiles);
    } finally {
      this.polling = false;
    }
  }

  private shouldTrackFile(filePath: string): "track" | "ignore" | "retry" {
    if (this.options.file) {
      return "track";
    }
    const meta = readSessionMeta(filePath);
    if (!meta) {
      return "retry";
    }
    if (!meta.isMainThread) {
      return "ignore";
    }
    if (!this.options.all && !isCwdMatch(meta.cwd, this.options.cwd)) {
      return "ignore";
    }
    return "track";
  }

  private async scanFiles(isInitial: boolean, discoverNewFiles: boolean): Promise<void> {
    if (discoverNewFiles) {
      this.lastDiscoveryAt = Date.now();
      const candidateFiles = this.options.file
        ? [path.resolve(this.options.file)]
        : listSessionFiles(this.sessionsDir);

      for (const filePath of candidateFiles) {
        if (this.tracked.has(filePath)) continue;

        let stat: fs.Stats;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }

        const prevIgnored = this.ignored.get(filePath);
        if (prevIgnored) {
          const changed =
            stat.dev !== prevIgnored.dev ||
            stat.ino !== prevIgnored.ino ||
            stat.size < prevIgnored.size;
          if (!changed) {
            prevIgnored.size = stat.size;
            continue;
          }
          this.ignored.delete(filePath);
        }

        const decision = this.shouldTrackFile(filePath);
        if (decision === "retry") continue;
        if (decision === "ignore") {
          this.ignored.set(filePath, { dev: stat.dev, ino: stat.ino, size: stat.size });
          continue;
        }

        const state: TrackedFile = {
          filePath,
          dev: stat.dev,
          ino: stat.ino,
          offset: 0,
          remainderChunks: [],
          parser: new CodexSessionParser(),
          needsMetaCheck: false,
        };
        this.tracked.set(filePath, state);
        this.readDelta(state, !isInitial || this.options.history);
      }
    }

    for (const [filePath, state] of Array.from(this.tracked.entries())) {
      const keep = this.readDelta(state, !isInitial || this.options.history);
      if (!keep) {
        this.tracked.delete(filePath);
      }
    }
  }

  /** Returns false if the file should no longer be tracked after replacement or truncation. */
  private readDelta(state: TrackedFile, emit: boolean): boolean {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(state.filePath);
    } catch {
      return true;
    }

    const replaced = stat.dev !== state.dev || stat.ino !== state.ino;
    const truncated = stat.size < state.offset;

    if (replaced || truncated) {
      // Discard stale state immediately so a 0-byte truncate followed by a larger rewrite never mixes sessions
      state.dev = stat.dev;
      state.ino = stat.ino;
      state.offset = 0;
      state.remainderChunks = [];
      state.parser = new CodexSessionParser();
      state.needsMetaCheck = !this.options.file;
    }

    if (state.needsMetaCheck) {
      const decision = this.shouldTrackFile(state.filePath);
      if (decision === "ignore") {
        this.ignored.set(state.filePath, { dev: stat.dev, ino: stat.ino, size: stat.size });
        return false;
      }
      if (decision === "retry") {
        return true;
      }
      state.needsMetaCheck = false;
    }

    if (stat.size <= state.offset) {
      return true;
    }

    // Isolate file I/O errors so parser / callback exceptions are never swallowed
    let fd: number;
    try {
      fd = fs.openSync(state.filePath, "r");
    } catch {
      return true;
    }

    try {
      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

      while (state.offset < stat.size) {
        const chunkBaseOffset = state.offset;
        const toRead = Math.min(READ_CHUNK_BYTES, stat.size - chunkBaseOffset);
        let bytesRead: number;
        try {
          bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, chunkBaseOffset);
        } catch {
          break;
        }
        if (bytesRead <= 0) break;

        const slice = Buffer.from(chunkBuf.subarray(0, bytesRead));
        let lineStart = 0;

        while (lineStart < slice.length) {
          const nlIdx = slice.indexOf(0x0a, lineStart);
          if (nlIdx === -1) break;

          const segment = slice.subarray(lineStart, nlIdx);
          lineStart = nlIdx + 1;

          let lineBuf: Buffer;
          if (state.remainderChunks.length > 0) {
            state.remainderChunks.push(segment);
            lineBuf = Buffer.concat(state.remainderChunks);
            state.remainderChunks = [];
          } else {
            lineBuf = segment;
          }

          // Commit offset per line before invoking callbacks so a callback failure never drops subsequent lines
          state.offset = chunkBaseOffset + lineStart;

          const line = lineBuf.toString("utf8");
          const records = state.parser.feedLine(line);
          if (emit && this.onTurn) {
            for (const rec of records) {
              this.onTurn(rec);
            }
          }
        }

        if (lineStart < slice.length) {
          state.remainderChunks.push(slice.subarray(lineStart));
          state.offset = chunkBaseOffset + bytesRead;
        }
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }

    return true;
  }
}
