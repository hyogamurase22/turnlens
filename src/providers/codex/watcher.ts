import type { TurnRecord } from "../../types.js";
import { JsonlDirectoryWatcher } from "../jsonl-watcher.js";
import type { SessionWatcher, WatchOptions } from "../types.js";
import { CodexSessionParser } from "./parser.js";
import { getCodexSessionsDir, isCwdMatch, readSessionMeta } from "./paths.js";

export class CodexWatcher implements SessionWatcher {
  private readonly inner: JsonlDirectoryWatcher;

  constructor(options: WatchOptions) {
    this.inner = new JsonlDirectoryWatcher(options, {
      rootDir: getCodexSessionsDir(options.sessionsDir),
      createParser: () => new CodexSessionParser(),
      shouldTrackFile: (filePath, opts) => {
        const meta = readSessionMeta(filePath);
        if (!meta) return "retry";
        if (!meta.isMainThread) return "ignore";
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
