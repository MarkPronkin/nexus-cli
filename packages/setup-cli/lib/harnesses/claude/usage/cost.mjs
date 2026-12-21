/** Shared representation and aggregation for nullable usage costs. */

/** Cost cell for a call whose model has no rate we can look up. */
export const UNPRICED_TEXT = "n/a";

/**
 * Add two costs where either may be unknown.
 *
 * A total containing an unpriceable call is itself unknown. Null therefore
 * wins; treating it as zero would silently understate the total.
 *
 * @param {number | null} a
 * @param {number | null} b
 * @returns {number | null}
 */
function addCost(a, b) {
  return a == null || b == null ? null : a + b;
}

/** @param {Array<number | null>} costs @returns {number | null} */
export function sumCosts(costs) {
  return costs.reduce(addCost, 0);
}

/** New zero-valued usage totals. */
function emptyUsage() {
  return {
    input: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: 0,
    webSearches: 0,
    cost: 0,
  };
}

function numberOrZero(value) {
  return Number.isFinite(value) ? value : 0;
}

function costOrZero(value) {
  return value === undefined ? 0 : value;
}

/**
 * Add the numeric usage fields shared by calls, model tallies, and reports.
 * Metadata on either operand is intentionally ignored.
 */
export function addUsage(a, b) {
  return {
    input: numberOrZero(a?.input) + numberOrZero(b?.input),
    cacheWrite5m: numberOrZero(a?.cacheWrite5m) + numberOrZero(b?.cacheWrite5m),
    cacheWrite1h: numberOrZero(a?.cacheWrite1h) + numberOrZero(b?.cacheWrite1h),
    cacheRead: numberOrZero(a?.cacheRead) + numberOrZero(b?.cacheRead),
    output: numberOrZero(a?.output) + numberOrZero(b?.output),
    webSearches: numberOrZero(a?.webSearches) + numberOrZero(b?.webSearches),
    cost: addCost(costOrZero(a?.cost), costOrZero(b?.cost)),
  };
}

/** @param {object[]} items */
export function sumUsage(items) {
  return items.reduce(addUsage, emptyUsage());
}

/** Canonical wording for the billing-owner split; every surface renders these. */
export const BILLING_LABELS = Object.freeze({
  fireworks: "Fireworks-billed",
  provider: "Billed by your provider (BYOK, Bedrock)",
  combined: "Combined",
});

export const BILLING_OWNERS = Object.freeze(Object.keys(BILLING_LABELS));
// A Google list-rate estimate can be Fireworks-billed (Nexus Auto's Vertex
// route) or the user's own key, and the transcript can't tell which.
const hasOwner = (row) => row.priced !== false && row.cost != null && row.listEstimate !== true;

/**
 * Split rows by who bills them: a row priced at a Fireworks rate is
 * Fireworks-billed, any other priced row is billed by the user's provider.
 * An unpriced row or a Google estimate has no known owner: only `combined` has it.
 */
export function billingTotalsForRows(rows) {
  return {
    fireworks: sumUsage(rows.filter((row) => hasOwner(row) && row.fireworks === true)),
    provider: sumUsage(rows.filter((row) => hasOwner(row) && row.fireworks !== true)),
    combined: sumUsage(rows),
  };
}

/** Add billing totals owner by owner; a missing side counts as empty. */
export function addBillingTotals(a, b) {
  return Object.fromEntries(BILLING_OWNERS.map((owner) => [owner, addUsage(a?.[owner], b?.[owner])]));
}

export const emptyBillingTotals = () => billingTotalsForRows([]);
