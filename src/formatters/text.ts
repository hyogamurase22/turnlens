import type { TurnRecord } from "../types.js";

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtTools(tools: Record<string, number>): string {
  const entries = Object.entries(tools).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });
  if (entries.length === 0) {
    return "none";
  }
  return entries.map(([name, count]) => `${name} x${count}`).join(" | ");
}

export function formatTurnText(record: TurnRecord): string {
  const statusPart = record.status === "aborted" ? " | aborted" : "";
  const callLabel = record.api_calls === 1 ? "1 call" : `${record.api_calls} calls`;
  const promptPart = record.prompt_preview ? ` "${record.prompt_preview}"` : "";
  const header = `[Turn #${record.turn} | ${record.provider} | ${callLabel} | ${record.duration_sec.toFixed(1)}s${statusPart}]${promptPart}`;

  const tokensLine = `Tokens  : in ${fmtInt(record.tokens.input_new)} | cache_w ${fmtInt(record.tokens.cache_creation)} | cache_r ${fmtInt(record.tokens.cache_read)} | out ${fmtInt(record.tokens.output)}`;
  const toolsLine = `Tools   : ${fmtTools(record.tools)}`;

  const st = record.session_totals;
  const turnLabel = st.turns === 1 ? "1 turn" : `${st.turns} turns`;
  const sessionLine = `Session : ${turnLabel} | in ${fmtInt(st.tokens.input_new)} | cache_r ${fmtInt(st.tokens.cache_read)} | out ${fmtInt(st.tokens.output)}`;

  return [header, tokensLine, toolsLine, sessionLine].join("\n");
}
