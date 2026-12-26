import fs from "node:fs";
import path from "node:path";
import type { TurnRecord } from "../../types.js";
import type { SessionWatcher, WatchOptions } from "../types.js";
import { CodexSessionParser } from "./parser.js";
import { getCodexSessionsDir, isCwdMatch, listSessionFiles, readSessionMeta } from "./paths.js";

interface TrackedFile {
  filePath: string;
  offset: number;
  remainder: Buffer;
  parser: CodexSessionParser;
}

const READ_CHUNK_BYTES = 64 * 1024;
const DISCOVERY_INTERVAL_MS = 3000;

export class CodexWatcher implements SessionWatcher {
  private readonly options: WatchOptions;
  private readonly sessionsDir: string;
  private readonly tracked = new Map<string, TrackedFile>();
  private readonly ignored = new Set<string>();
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
      // Fail fast when an explicit --file path does not exist or cannot be read
      fs.accessSync(target, fs.constants.R_OK);
    }

    await this.scanFiles(true, true);

    if (this.options.intervalMs > 0) {
      this.timer = setInterval(() => {
        const shouldDiscover = Date.now() - this.lastDiscoveryAt >= DISCOVERY_INTERVAL_MS;
        void this.pollInternal(shouldDiscover);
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

  private async scanFiles(isInitial: boolean, discoverNewFiles: boolean): Promise<void> {
    if (discoverNewFiles) {
      this.lastDiscoveryAt = Date.now();
      const candidateFiles = this.options.file
        ? [path.resolve(this.options.file)]
        : listSessionFiles(this.sessionsDir);

      for (const filePath of candidateFiles) {
        if (this.ignored.has(filePath) || this.tracked.has(filePath)) continue;

        if (!this.options.file) {
          const meta = readSessionMeta(filePath);
          if (!meta) {
            // File may still be initializing; retry on next discovery cycle
            continue;
          }
          if (!meta.isMainThread) {
            this.ignored.add(filePath);
            continue;
          }
          if (!this.options.all && !isCwdMatch(meta.cwd, this.options.cwd)) {
            this.ignored.add(filePath);
            continue;
          }
        }

        const state: TrackedFile = {
          filePath,
          offset: 0,
          remainder: Buffer.alloc(0),
          parser: new CodexSessionParser(),
        };
        this.tracked.set(filePath, state);
        this.readDelta(state, !isInitial || this.options.history);
      }
    }

    for (const state of this.tracked.values()) {
      this.readDelta(state, !isInitial || this.options.history);
    }
  }

  private readDelta(state: TrackedFile, emit: boolean): void {
    let size: number;
    try {
      size = fs.statSync(state.filePath).size;
    } catch {
      return;
    }

    if (size < state.offset) {
      // File was truncated or recreated; reset parser and read from the beginning
      state.offset = 0;
      state.remainder = Buffer.alloc(0);
      state.parser = new CodexSessionParser();
    }

    if (size <= state.offset) {
      return;
    }

    let fd: number | null = null;
    try {
      fd = fs.openSync(state.filePath, "r");
      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

      while (state.offset < size) {
        const toRead = Math.min(READ_CHUNK_BYTES, size - state.offset);
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, state.offset);
        if (bytesRead <= 0) break;
        state.offset += bytesRead;

        const combined =
          state.remainder.length > 0
            ? Buffer.concat([state.remainder, chunkBuf.subarray(0, bytesRead)])
            : Buffer.from(chunkBuf.subarray(0, bytesRead));

        // Split on raw 0x0a byte before UTF-8 decoding to avoid corrupting multibyte chars across chunks
        let lineStart = 0;
        while (lineStart < combined.length) {
          const nlIdx = combined.indexOf(0x0a, lineStart);
          if (nlIdx === -1) break;
          const line = combined.subarray(lineStart, nlIdx).toString("utf8");
          lineStart = nlIdx + 1;

          const records = state.parser.feedLine(line);
          if (emit && this.onTurn) {
            for (const rec of records) {
              this.onTurn(rec);
            }
          }
        }

        state.remainder =
          lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
      }
    } catch {
      return;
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
}
