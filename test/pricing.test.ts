import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { estimateTurnCost, lookupModelPricing } from "../src/pricing.js";

describe("pricing", () => {
  it("matches known models by exact name or date snapshot, but rejects unknown variants", () => {
    const exact = lookupModelPricing("gpt-5.4");
    assert.ok(exact !== null);
    assert.ok(exact.inputPerMillion > 0);

    const dated = lookupModelPricing("gpt-5.4-2026-01-01");
    assert.deepEqual(dated, exact);

    assert.equal(lookupModelPricing("gpt-5.4-mini"), null);
    assert.equal(lookupModelPricing("gpt-5.9"), null);
    assert.equal(lookupModelPricing("gpt-5-unknown"), null);
  });

  it("calculates token and tool costs in USD", () => {
    const cost = estimateTurnCost(
      "gpt-5.4",
      {
        input_new: 1_000_000,
        cache_creation: 0,
        cache_read: 1_000_000,
        output: 1_000_000,
      },
      { web_search: 2, exec: 3 },
    );

    assert.ok(cost.tokens !== null && cost.tokens > 0);
    assert.equal(cost.tools, 0.02);
    assert.equal(cost.total, Number((cost.tokens + cost.tools).toFixed(6)));
  });

  it("returns null token/total cost for unknown models without throwing", () => {
    const cost = estimateTurnCost(
      "unknown-future-model-x",
      {
        input_new: 1000,
        cache_creation: 0,
        cache_read: 2000,
        output: 500,
      },
      { web_search: 1 },
    );

    assert.equal(cost.tokens, null);
    assert.equal(cost.tools, 0.01);
    assert.equal(cost.total, null);
  });
});
