import type { CostEstimate, TokenUsage } from "./types.js";

export interface ModelPricing {
  inputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
  outputPerMillion: number;
}

/**
 * Reference API list prices (USD per 1M tokens) for estimation only.
 * Source: OpenAI API Pricing (https://openai.com/api/pricing/)
 * Last reviewed: 2026-12-26
 * Matching rule: exact model name or dated snapshot (`<model>-YYYY-MM-DD`).
 */
const MODEL_PRICING: Record<string, ModelPricing> = {
  "gpt-5.4": { inputPerMillion: 2.5, cacheReadPerMillion: 0.25, cacheWritePerMillion: 2.5, outputPerMillion: 15.0 },
  "gpt-5.3-codex": { inputPerMillion: 1.75, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75, outputPerMillion: 14.0 },
  "gpt-5.2-codex": { inputPerMillion: 1.75, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75, outputPerMillion: 14.0 },
  "gpt-5.2": { inputPerMillion: 1.75, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75, outputPerMillion: 14.0 },
  "gpt-5.1-codex": { inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 },
  "gpt-5-codex": { inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 },
  "gpt-5-mini": { inputPerMillion: 0.25, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.25, outputPerMillion: 2.0 },
  "gpt-5": { inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 },
  "gpt-4.1": { inputPerMillion: 2.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0, outputPerMillion: 8.0 },
  "o4-mini": { inputPerMillion: 1.1, cacheReadPerMillion: 0.275, cacheWritePerMillion: 1.1, outputPerMillion: 4.4 },
  "o3": { inputPerMillion: 2.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0, outputPerMillion: 8.0 },
};

const DATE_SNAPSHOT_RE = /-\d{4}-\d{2}-\d{2}$/;

const TOOL_UNIT_COST_USD: Record<string, number> = {
  web_search: 0.01,
};

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

export function lookupModelPricing(model: string | null): ModelPricing | null {
  if (!model) {
    return null;
  }
  const normalized = model.trim().toLowerCase();
  if (MODEL_PRICING[normalized]) {
    return MODEL_PRICING[normalized];
  }

  if (DATE_SNAPSHOT_RE.test(normalized)) {
    const base = normalized.replace(DATE_SNAPSHOT_RE, "");
    if (MODEL_PRICING[base]) {
      return MODEL_PRICING[base];
    }
  }

  return null;
}

export function estimateTurnCost(
  model: string | null,
  tokens: TokenUsage,
  tools: Record<string, number>,
): CostEstimate {
  let toolCost = 0;
  for (const [name, count] of Object.entries(tools)) {
    const unit = TOOL_UNIT_COST_USD[name];
    if (unit) {
      toolCost += unit * count;
    }
  }
  const roundedTools = roundUsd(toolCost);

  const pricing = lookupModelPricing(model);
  if (!pricing) {
    return {
      tokens: null,
      tools: roundedTools,
      total: null,
    };
  }

  const tokenCost =
    (tokens.input_new / 1_000_000) * pricing.inputPerMillion +
    (tokens.cache_read / 1_000_000) * pricing.cacheReadPerMillion +
    (tokens.cache_creation / 1_000_000) * pricing.cacheWritePerMillion +
    (tokens.output / 1_000_000) * pricing.outputPerMillion;
  const roundedTokens = roundUsd(tokenCost);

  return {
    tokens: roundedTokens,
    tools: roundedTools,
    total: roundUsd(roundedTokens + roundedTools),
  };
}
