export interface TokenUsage {
  input_new: number;
  cache_creation: number;
  cache_read: number;
  output: number;
  reasoning?: number;
}

export interface CostEstimate {
  tokens: number | null;
  tools: number;
  total: number | null;
}

export interface SessionTotals {
  turns: number;
  tokens: TokenUsage;
  estimated_cost_usd: number | null;
}

export interface TurnRecord {
  provider: string;
  session_id: string;
  turn: number;
  turn_id: string;
  status: "completed" | "aborted";
  prompt_preview: string;
  model: string | null;
  api_calls: number;
  duration_sec: number;
  tokens: TokenUsage;
  tools: Record<string, number>;
  estimated_cost_usd: CostEstimate;
  session_totals: SessionTotals;
}
