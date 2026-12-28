import type { TurnRecord } from "../../types.js";
import { JsonlDirectoryWatcher } from "../jsonl-watcher.js";
import type { SessionWatcher, WatchOptions } from "../types.js";
import { ClaudeSessionParser } from "./parser.js";
import { getClaudeProjectsDir, isCwdMatch, readClaudeSessionMeta } from "./paths.js";

export class ClaudeWatcher implements SessionWatcher {
  private readonly inner: JsonlDirectoryWatcher;

  constructor(options: WatchOptions) {
    this.inner = new JsonlDirectoryWatcher(options, {
      rootDir: getClaudeProjectsDir(options.sessionsDir),
      createParser: () => new ClaudeSessionParser(),
      shouldTrackFile: (filePath, opts) => {
        const meta = readClaudeSessionMeta(filePath);
        if (!meta) return "retry";
        if (!meta.isMainThread) return "ignore";
        if (!opts.all && !meta.cwd) return "retry";
        if (!opts.all && !isCwdMatch(meta.cwd, opts.cwd)) return "ignore";
        return "track";
      },
    });
  }

  start(onTurn: (record: TurnRecord) => void): Promise<void> {
    return this.inner.start(onTurn);
  }

  pollOnce(): Promise<void> {
    return this.inner.pollOnce();
  }

  stop(): void {
    this.inner.stop();
  }
}
