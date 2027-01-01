export interface TokenUsage {
  input_new: number;
  cache_creation: number;
  cache_read: number;
  output: number;
  reasoning?: number;
}

export interface SessionTotals {
  turns: number;
  tokens: TokenUsage;
}

export interface TurnRecord {
  provider: string;
  session_id: string;
  turn: number;
  turn_id: string;
  status: "completed" | "aborted";
  prompt_preview: string;
  model: string | null;
  effort: string | null;
  api_calls: number;
  duration_sec: number;
  tokens: TokenUsage;
  tools: Record<string, number>;
  session_totals: SessionTotals;
}
