import type { TurnRecord } from "../types.js";

export interface WatchOptions {
  cwd: string;
  all: boolean;
  history: boolean;
  file?: string;
  intervalMs: number;
  sessionsDir?: string;
}

export interface SessionParser {
  feedLine(line: string): TurnRecord[];
}

export interface SessionWatcher {
  start(onTurn: (record: TurnRecord) => void): Promise<void>;
  stop(): void;
}
