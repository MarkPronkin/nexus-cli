/**
 * Column geometry and value formatting for the live cost meter.
 *
 * The header, turn rows, footer rows, the agents pane, and the footer's
 * right-align anchor all derive from `TOKEN_COLUMNS`, so a width is defined in
 * one place.
 */

import { formatUsageCost, roundCachePct, usageCacheHitRatio } from "./format.mjs";

// ── value formatting ─────────────────────────────────────────────────────────

/** A `formatUsageCost` cost, right-aligned in its column. */
export const money = (v, w = COST_COL) => formatUsageCost(v).padStart(w);

/** Token count as a short magnitude: 1234 -> "1.2k", 2.3e6 -> "2.3M". */
export function tok(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * Cache-hit share of prompt tokens for one tally: read / (input + read +
 * write). Returns unpadded text; the column table owns alignment.
 */
export function cachePct(t) {
  const ratio = usageCacheHitRatio({
    input: t.input,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
  });
  if (ratio == null) return "—";
  return `${roundCachePct(ratio)}%`;
}

// ── column geometry ──────────────────────────────────────────────────────────

/** Widest string `tok()` can produce, e.g. "235.8M". */
const TOK_WIDTH = 6;

/**
 * The numeric columns: heading, minimum data width, and how to read a Tally.
 * Each column is as wide as the wider of its heading and its data.
 *
 * Headings are short because every column here is one the prompt text does
 * not get: `uncached` / `cached` are Fireworks' billing pair, and `write` is
 * Anthropic's cache-creation bucket.
 */
export const TOKEN_COLUMNS = [
  { head: "uncached", data: TOK_WIDTH, read: (t) => tok(t.input) },
  { head: "cached", data: TOK_WIDTH, read: (t) => tok(t.cacheRead) },
  { head: "write", data: TOK_WIDTH, read: (t) => tok(t.cacheWrite) },
  // "100%" is 4; the em-dash placeholder is 1.
  { head: "cache%", data: 4, read: (t) => cachePct(t) },
  { head: "out", data: TOK_WIDTH, read: (t) => tok(t.output) },
].map((c) => ({ ...c, width: Math.max(c.head.length, c.data) }));

/** Printable width of the numeric block, including its single-space gutters. */
export const TOKEN_COLUMNS_WIDTH = TOKEN_COLUMNS.reduce((n, c) => n + c.width, 0)
  + (TOKEN_COLUMNS.length - 1);

/**
 * Model badge column — 12 fits full Fireworks and OpenAI badges ("GLM5.3Fast",
 * "GPT-6.2Sol", "nexus/auto") as well as Claude's ("Opus4.6"). Keep equal to
 * `BADGE_MAX` in meter-model.mjs, which can't import from this module.
 */
export const MODEL_COL = 12;

/**
 * Footer model-name column: full priced labels ("GLM 5.3 Fast (Latest)"), so
 * wider than the turn-badge column.
 */
export const FOOTER_MODEL_COL = 22;

/** Cost column — wide enough for "$1234.5678". */
export const COST_COL = 10;

/** Turn-number column, e.g. " 7" or "28". */
const TURN_NO_WIDTH = 2;

/**
 * Everything left of the model badge on a header or turn row: gutter, status
 * glyph, turn number, then one space rather than two, to leave the prompt
 * text a column. The header's `#` sits over the number.
 */
export const TURN_NO_PREFIX = `    ${"#".padStart(TURN_NO_WIDTH)} `;

/** Footer share column ("100%"). */
export const SHARE_COL = 5;

/** Gutter + coloured dot that opens a footer model row, before its label. */
const FOOTER_LABEL_INDENT = 4;

/** Width of the footer label block (dot + model name) before numeric columns. */
export const FOOTER_LABEL_BLOCK = FOOTER_LABEL_INDENT + FOOTER_MODEL_COL;

/** Widest the elastic share bar is allowed to get. */
export const BAR_MAX = 22;

/** The numeric block's headings, right-aligned in their columns. */
export const tokenHeadings = () => TOKEN_COLUMNS
  .map((c) => c.head.padStart(c.width))
  .join(" ");

/** One Tally rendered across the numeric block, aligned under `tokenHeadings`. */
export const tokenCells = (t) => TOKEN_COLUMNS
  .map((c) => c.read(t).padStart(c.width))
  .join(" ");
