import type { TurnRecord } from "../types.js";

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtUsd(value: number): string {
  if (value > 0 && value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  return `$${value.toFixed(2)}`;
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
  const header = `[Turn #${record.turn} | ${callLabel} | ${record.duration_sec.toFixed(1)}s${statusPart}]${promptPart}`;

  const tokensLine = `Tokens  : in ${fmtInt(record.tokens.input_new)} | cache_w ${fmtInt(record.tokens.cache_creation)} | cache_r ${fmtInt(record.tokens.cache_read)} | out ${fmtInt(record.tokens.output)}`;
  const toolsLine = `Tools   : ${fmtTools(record.tools)}`;

  let costLine: string;
  if (record.estimated_cost_usd.tokens === null || record.estimated_cost_usd.total === null) {
    costLine = "Cost    : N/A";
  } else if (record.estimated_cost_usd.tools > 0) {
    costLine = `Cost    : token ${fmtUsd(record.estimated_cost_usd.tokens)} + tools ${fmtUsd(record.estimated_cost_usd.tools)} = ${fmtUsd(record.estimated_cost_usd.total)}`;
  } else {
    costLine = `Cost    : ${fmtUsd(record.estimated_cost_usd.total)}`;
  }

  const st = record.session_totals;
  const turnLabel = st.turns === 1 ? "1 turn" : `${st.turns} turns`;
  const sessionCost = st.estimated_cost_usd === null ? "N/A" : fmtUsd(st.estimated_cost_usd);
  const sessionLine = `Session : ${turnLabel} | in ${fmtInt(st.tokens.input_new)} | cache_r ${fmtInt(st.tokens.cache_read)} | out ${fmtInt(st.tokens.output)} | ${sessionCost}`;

  return [header, tokensLine, toolsLine, costLine, sessionLine].join("\n");
}
