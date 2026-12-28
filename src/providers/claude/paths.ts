import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export { isCwdMatch, listJsonlFiles } from "../paths.js";

export interface ClaudeSessionMetaInfo {
  sessionId: string;
  cwd: string | null;
  isMainThread: boolean;
}

const META_SCAN_CHUNK_BYTES = 64 * 1024;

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
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return null;

    fd = fs.openSync(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(META_SCAN_CHUNK_BYTES);
    let offset = 0;
    let remainder: Buffer[] = [];
    let sessionId: string | null = null;
    let cwd: string | null = null;
    let isSidechain = false;
    let sawValidJson = false;

    const inspectLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      sawValidJson = true;
      const obj = parsed as Record<string, unknown>;

      if (obj.isSidechain === true) {
        isSidechain = true;
        return true;
      }
      if (!sessionId) {
        if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
        else if (typeof obj.session_id === "string") sessionId = obj.session_id;
      }
      if (!cwd && typeof obj.cwd === "string") {
        cwd = obj.cwd;
      }
      return Boolean(sessionId && cwd);
    };

    while (offset < stat.size) {
      const toRead = Math.min(META_SCAN_CHUNK_BYTES, stat.size - offset);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      const slice = Buffer.from(chunkBuf.subarray(0, bytesRead));
      let lineStart = 0;
      let done = false;

      while (lineStart < slice.length) {
        const nlIdx = slice.indexOf(0x0a, lineStart);
        if (nlIdx === -1) break;
        const segment = slice.subarray(lineStart, nlIdx);
        lineStart = nlIdx + 1;

        const lineBuf = remainder.length > 0 ? Buffer.concat([...remainder, segment]) : segment;
        remainder = [];
        if (inspectLine(lineBuf.toString("utf8"))) {
          done = true;
          break;
        }
      }

      if (done) break;
      if (lineStart < slice.length) {
        remainder.push(slice.subarray(lineStart));
      }
    }

    if (remainder.length > 0 && !(sessionId && cwd) && !isSidechain) {
      inspectLine(Buffer.concat(remainder).toString("utf8"));
    }

    if (!cwd && !isSidechain) {
      return sawValidJson
        ? {
            sessionId: sessionId ?? path.basename(filePath, ".jsonl"),
            cwd: null,
            isMainThread: true,
          }
        : null;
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
