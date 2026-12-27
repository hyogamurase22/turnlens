import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export { isCwdMatch, listJsonlFiles } from "../paths.js";

export interface ClaudeSessionMetaInfo {
  sessionId: string;
  cwd: string | null;
  isMainThread: boolean;
}

export function getClaudeProjectsDir(override?: string): string {
  if (override) {
    return path.resolve(override);
  }
  if (process.env.CLAUDE_PROJECTS_DIR) {
    return path.resolve(process.env.CLAUDE_PROJECTS_DIR);
  }
  return path.join(os.homedir(), ".claude", "projects");
}

export function isClaudeSubagentPath(filePath: string): boolean {
  const parts = filePath.split(path.sep);
  if (parts.includes("subagents")) {
    return true;
  }
  const base = path.basename(filePath);
  return base.startsWith("agent-");
}

export function readClaudeSessionMeta(filePath: string): ClaudeSessionMetaInfo | null {
  if (isClaudeSubagentPath(filePath)) {
    return {
      sessionId: path.basename(filePath, ".jsonl"),
      cwd: null,
      isMainThread: false,
    };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    // Scan up to 256KB / 30 lines because early lines may be snapshots without cwd
    const maxBytes = 256 * 1024;
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;

    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    let sessionId: string | null = null;
    let cwd: string | null = null;
    let isSidechain = false;

    const limit = Math.min(lines.length, 30);
    for (let i = 0; i < limit; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;

      if (obj.isSidechain === true) {
        isSidechain = true;
      }
      if (!sessionId) {
        if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
        else if (typeof obj.session_id === "string") sessionId = obj.session_id;
      }
      if (!cwd && typeof obj.cwd === "string") {
        cwd = obj.cwd;
      }
      if (sessionId && cwd) {
        break;
      }
    }

    if (!cwd && !isSidechain) {
      return null;
    }

    return {
      sessionId: sessionId ?? path.basename(filePath, ".jsonl"),
      cwd,
      isMainThread: !isSidechain,
    };
  } catch {
    return null;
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
