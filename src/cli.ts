#!/usr/bin/env node
import { parseArgs } from "node:util";
import { formatTurnJson } from "./formatters/json.js";
import { formatTurnText } from "./formatters/text.js";
import { CodexWatcher } from "./providers/codex/watcher.js";
import type { TurnRecord } from "./types.js";

const VERSION = "0.1.0";

const HELP_TEXT = `turnlens - Per-turn metrics visualizer for AI coding CLIs

Usage:
  turnlens [options]

Options:
  --all               Watch active sessions across all projects (default: current directory only)
  --json              Output one JSON object per completed turn (JSONL)
  --history           Emit pre-existing turns before tailing new ones
  --once              Emit matched turns once and exit (useful with --history or --file)
  --file <path>       Read a specific Codex session JSONL file
  --interval <ms>     Polling interval in milliseconds (default: 500)
  -h, --help          Show this help message
  -v, --version       Show version
`;

async function main(): Promise<void> {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      process.exit(0);
    }
    throw err;
  });

  const { values } = parseArgs({
    options: {
      all: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      history: { type: "boolean", default: false },
      once: { type: "boolean", default: false },
      file: { type: "string" },
      interval: { type: "string", default: "500" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

const MAX_INTERVAL_MS = 2_147_483_647;

  if (!/^\d+$/.test(values.interval)) {
    process.stderr.write(`Error: --interval must be an integer between 50 and ${MAX_INTERVAL_MS}\n`);
    process.exitCode = 1;
    return;
  }
  const intervalMs = Number.parseInt(values.interval, 10);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > MAX_INTERVAL_MS) {
    process.stderr.write(`Error: --interval must be an integer between 50 and ${MAX_INTERVAL_MS}\n`);
    process.exitCode = 1;
    return;
  }

  const watcher = new CodexWatcher({
    cwd: process.cwd(),
    all: values.all,
    history: values.history,
    file: values.file,
    intervalMs: values.once ? 0 : intervalMs,
  });

  const handleTurn = (record: TurnRecord) => {
    if (values.json) {
      process.stdout.write(`${formatTurnJson(record)}\n`);
    } else {
      process.stdout.write(`${formatTurnText(record)}\n\n`);
    }
  };

  await watcher.start(handleTurn);

  if (!values.json && !values.once) {
    const scope = values.file
      ? `file: ${values.file}`
      : values.all
        ? "all projects"
        : `cwd: ${process.cwd()}`;
    process.stderr.write(`turnlens watching Codex sessions (${scope})...\n\n`);
  }

  if (values.once) {
    watcher.stop();
    return;
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      watcher.stop();
      resolve();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
