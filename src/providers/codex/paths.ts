import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionMetaInfo {
  sessionId: string;
  cwd: string | null;
  isMainThread: boolean;
}

export function getCodexSessionsDir(override?: string): string {
  if (override) {
    return path.resolve(override);
  }
  if (process.env.CODEX_SESSIONS_DIR) {
    return path.resolve(process.env.CODEX_SESSIONS_DIR);
  }
  return path.join(os.homedir(), ".codex", "sessions");
}

export function listSessionFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(fullPath);
      }
    }
  }

  return results.sort();
}

export function isMainThreadMeta(payload: Record<string, unknown>): boolean {
  const threadSource = payload.thread_source;
  if (typeof threadSource === "string") {
    return threadSource === "user";
  }
  const source = payload.source;
  if (source !== undefined && typeof source !== "string") {
    return false;
  }
  return true;
}

export function readSessionMeta(filePath: string): SessionMetaInfo | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    // Read enough bytes to cover the first line (session_meta can contain base_instructions)
    const chunks: Buffer[] = [];
    const bufSize = 65536;
    let totalRead = 0;
    const maxBytes = 512 * 1024;

    while (totalRead < maxBytes) {
      const buf = Buffer.allocUnsafe(bufSize);
      const bytesRead = fs.readSync(fd, buf, 0, bufSize, totalRead);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx !== -1) {
        chunks.push(slice.subarray(0, nlIdx));
        break;
      }
      chunks.push(slice);
      totalRead += bytesRead;
    }

    const firstLine = Buffer.concat(chunks).toString("utf8").trim();
    if (!firstLine) return null;

    const obj = JSON.parse(firstLine) as { type?: unknown; payload?: Record<string, unknown> };
    if (obj.type !== "session_meta" || !obj.payload || typeof obj.payload !== "object") {
      return null;
    }

    const sessionId =
      typeof obj.payload.session_id === "string"
        ? obj.payload.session_id
        : typeof obj.payload.id === "string"
          ? obj.payload.id
          : path.basename(filePath, ".jsonl");
    const cwd = typeof obj.payload.cwd === "string" ? obj.payload.cwd : null;

    return {
      sessionId,
      cwd,
      isMainThread: isMainThreadMeta(obj.payload),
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

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isCwdMatch(sessionCwd: string | null, targetCwd: string): boolean {
  if (!sessionCwd) {
    return false;
  }
  return canonicalizePath(sessionCwd) === canonicalizePath(targetCwd);
}
