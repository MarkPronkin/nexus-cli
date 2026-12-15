/** Shared cost / cache formatting for the live meter and session/agent pickers. */

import { UNPRICED_TEXT } from "./cost.mjs";

/**
 * Digits for a cost, without a currency sign. Four fixed decimals: a whole
 * session is routinely under a cent ($0.006891 quoted as `$0.01` is 45% high),
 * and the fixed width keeps a column of costs aligned.
 *
 * Zero or less reads `0`; a positive amount too small for four decimals reads
 * as an exponent (`4.0e-5`), never `0`, because that call did cost something.
 *
 * @param {number} cost
 * @returns {string}
 */
export function usageCostDigits(cost) {
  if (cost <= 0) return "0";
  return cost < 0.0001 ? cost.toExponential(1) : cost.toFixed(4);
}

/**
 * A cost with its currency sign. One function for a call, a model and a whole
 * session, so the live meter, the status line, the pickers and the
 * `claude usage` report quote the same figures.
 *
 * `null` (no rate found) reads `n/a`, never `$0`: an unpriced call is not a
 * free call. A free call is `$0`, matching the demo's `formatUsd`.
 *
 * @param {number | null} cost
 * @returns {string}
 */
export function formatUsageCost(cost) {
  if (cost == null) return UNPRICED_TEXT;
  const n = Number(cost);
  if (!Number.isFinite(n)) return "$0";
  return `$${usageCostDigits(n)}`;
}

/**
 * Cache-hit ratio of prompt tokens, or null when there is no prompt.
 *
 * @param {{
 *   input?: number,
 *   cacheRead?: number,
 *   cacheWrite?: number,
 *   cacheWrite5m?: number,
 *   cacheWrite1h?: number,
 * }} totals
 * @returns {number | null}
 */
export function usageCacheHitRatio(totals = {}) {
  const input = Number(totals.input) || 0;
  const cacheRead = Number(totals.cacheRead) || 0;
  const cacheWrite = Number.isFinite(Number(totals.cacheWrite))
    ? Number(totals.cacheWrite)
    : (Number(totals.cacheWrite5m) || 0) + (Number(totals.cacheWrite1h) || 0);
  const prompt = input + cacheRead + cacheWrite;
  if (prompt <= 0) return null;
  return cacheRead / prompt;
}

/**
 * Round a cache-hit ratio to whole percent without inventing 0% or 100%:
 * `Math.round` alone turns 99.85% into "100%" and prints "0%" for a cache
 * that did return tokens. 100% is reserved for `cacheRead === prompt` and 0%
 * for `cacheRead === 0`; everything between clamps to 1..99.
 *
 * @param {number} ratio 0..1
 * @returns {number} whole percent, 0..100
 */
export function roundCachePct(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  if (ratio >= 1) return 100;
  return Math.min(99, Math.max(1, Math.round(ratio * 100)));
}

/**
 * Cache-hit share as a display string (e.g. `90%`, or `—` when unknown).
 *
 * @param {{
 *   input?: number,
 *   cacheRead?: number,
 *   cacheWrite?: number,
 *   cacheWrite5m?: number,
 *   cacheWrite1h?: number,
 * }} totals
 */
export function formatUsageCachePct(totals = {}) {
  const ratio = usageCacheHitRatio(totals);
  if (ratio == null) return "—";
  return `${roundCachePct(ratio)}%`;
}
