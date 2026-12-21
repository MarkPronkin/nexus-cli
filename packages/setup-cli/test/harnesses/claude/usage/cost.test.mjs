import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BILLING_LABELS,
  addBillingTotals,
  addUsage,
  billingTotalsForRows,
  emptyBillingTotals,
  sumCosts,
  sumUsage,
} from "../../../../lib/harnesses/claude/usage/cost.mjs";

describe("usage totals", () => {
  it("adds every usage field in one canonical operation", () => {
    assert.deepEqual(
      addUsage(
        { input: 1, cacheRead: 2, output: 3, cost: 0.1 },
        { input: 4, cacheWrite5m: 5, cacheWrite1h: 6, webSearches: 7, cost: 0.2 },
      ),
      {
        input: 5,
        cacheWrite5m: 5,
        cacheWrite1h: 6,
        cacheRead: 2,
        output: 3,
        webSearches: 7,
        cost: 0.30000000000000004,
      },
    );
  });

  it("keeps a total unknown when any item is unpriced", () => {
    const totals = sumUsage([
      { input: 10, output: 1, cost: 0.01 },
      { input: 20, output: 2, cost: null },
    ]);
    assert.equal(totals.input, 30);
    assert.equal(totals.output, 3);
    assert.equal(totals.cost, null);
    assert.equal(sumCosts([0.01, null, 0.02]), null);
  });

  it("treats an omitted cost as absent, not unpriced", () => {
    assert.equal(sumUsage([{ input: 10 }]).cost, 0);
    assert.equal(sumCosts([]), 0);
  });

  it("splits priced rows by billing owner and keeps the combined total", () => {
    const split = billingTotalsForRows([
      { fireworks: true, priced: true, input: 100, output: 10, cost: 0.2 },
      { fireworks: false, priced: true, input: 30, output: 3, cost: 0.25 },
      { fireworks: false, priced: true, input: 50, output: 5, cost: 0.3 },
    ]);
    assert.equal(split.fireworks.cost, 0.2);
    assert.equal(split.fireworks.input, 100);
    assert.equal(split.provider.cost, 0.55);
    assert.equal(split.provider.input, 80);
    assert.equal(split.combined.cost, 0.75);
    assert.equal(split.combined.input, 180);
    assert.deepEqual(Object.keys(BILLING_LABELS), Object.keys(split));
  });

  it("keeps an unpriced row out of both owners and leaves combined unknown", () => {
    const split = billingTotalsForRows([
      { fireworks: true, priced: true, input: 100, cost: 0.2 },
      { fireworks: false, priced: false, input: 7, cost: null },
    ]);
    assert.equal(split.fireworks.cost, 0.2);
    assert.equal(split.provider.cost, 0);
    assert.equal(split.provider.input, 0);
    assert.equal(split.combined.cost, null);
    assert.equal(split.combined.input, 107);
  });

  it("keeps a Google list estimate out of both owners but in combined", () => {
    const split = billingTotalsForRows([
      { fireworks: true, priced: true, input: 100, cost: 0.2 },
      { fireworks: false, priced: true, listEstimate: true, input: 50, cost: 0.4 },
      { fireworks: true, priced: true, listEstimate: true, input: 25, cost: 0.8 },
    ]);
    assert.equal(split.fireworks.cost, 0.2);
    assert.equal(split.fireworks.input, 100);
    assert.equal(split.provider.cost, 0);
    assert.equal(split.provider.input, 0);
    assert.ok(Math.abs(split.combined.cost - 1.4) < 1e-12, String(split.combined.cost));
    assert.equal(split.combined.input, 175);
  });

  it("matches the combined cost to within float rounding, not exactly", () => {
    const split = billingTotalsForRows([
      { fireworks: true, priced: true, cost: 0.1 },
      { fireworks: false, priced: true, cost: 0.7 },
      { fireworks: true, priced: true, cost: 0.2 },
    ]);
    assert.ok(Math.abs(split.fireworks.cost + split.provider.cost - split.combined.cost) < 1e-9);
  });

  it("adds billing totals owner by owner from an empty start", () => {
    const one = billingTotalsForRows([{ fireworks: true, priced: true, input: 1, cost: 0.5 }]);
    const two = billingTotalsForRows([{ fireworks: false, priced: true, input: 2, cost: 0.25 }]);
    const sum = addBillingTotals(addBillingTotals(emptyBillingTotals(), one), two);
    assert.equal(sum.fireworks.cost, 0.5);
    assert.equal(sum.provider.cost, 0.25);
    assert.equal(sum.combined.cost, 0.75);
    assert.equal(sum.combined.input, 3);
  });
});
