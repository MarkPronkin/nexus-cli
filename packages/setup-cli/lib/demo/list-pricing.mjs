/**
 * Reference list pricing for non-Fireworks providers (USD per 1M tokens).
 *
 * Deliberately dependency-free so the Claude cost engine, the status line and
 * the demo can look up a rate without pulling in any harness's config reader
 * (Codex TOML, Cursor SQLite, VS Code, OpenCode, Pi). Its only dependency is
 * the leaf models.dev list-price cache (lib/pricing/list-price-cache.mjs),
 * which wins on key collisions so refreshed prices beat these bundled rows —
 * the tables below stay as the offline fallback.
 */

import { cachedListRateTable } from "../pricing/list-price-cache.mjs";
import { isFirerouterRouteRef } from "../fireworks/model-id.mjs";
import { LABEL_MAX, sanitizeInline } from "../ui/sanitize.mjs";

const ANTHROPIC_PRICING_URL = "https://www.anthropic.com/pricing";
const OPENAI_PRICING_URL = "https://openai.com/api/pricing/";

/** USD per 1M tokens, list price. Embedded reference — verify at the source URL.
 * Verified 2026-08-30 against https://platform.claude.com/docs/en/about-claude/pricing
 * and https://platform.claude.com/docs/en/build-with-claude/fast-mode.
 * cacheWrite1h / cacheWrite5m are prompt-cache WRITE rates (billed at a premium
 * over base input); cacheRead is the cache HIT/read rate (steep discount). */
const ANTHROPIC_LIST_RATES = {
  // Current flagship (API tab). Sonnet 5 is $2/$10; Anthropic made the launch
  // intro rate permanent on 2026-08-10 (the planned $3/$15 increase was canceled).
  "claude-sonnet-5": { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10, label: "Claude Sonnet 5" },
  "claude-sonnet-4-6": { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15, label: "Claude Sonnet 4.6" },
  "claude-sonnet-4-5": { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15, label: "Claude Sonnet 4.5" },
  "claude-sonnet": { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15, label: "Claude Sonnet" },
  // Opus 5.5 (2026-10-03): $4/$20, cache write $5/$8, cache read $0.20 (5% of
  // input); fast mode 2x across the board. Verified against
  // platform.claude.com/docs/en/about-claude/pricing and models.dev api.json.
  "claude-opus-5-5": {
    input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20, label: "Claude Opus 5.5",
    fast: { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.4, output: 40 },
  },
  // Opus 4.5–4.8 and Opus 5 are all $5/$25. The old $15/$75 was Opus 4.1 / 4 only.
  "claude-opus-5": {
    input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25, label: "Claude Opus 5",
    fast: { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50 },
  },
  "claude-opus-4-8": {
    input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25, label: "Claude Opus 4.8",
    fast: { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50 },
  },
  "claude-opus-4-7": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25, label: "Claude Opus 4.7" },
  "claude-opus-4-6": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25, label: "Claude Opus 4.6" },
  "claude-opus-4-5": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25, label: "Claude Opus 4.5" },
  "claude-opus-4-1": { input: 15, cacheWrite5m: 18.75, cacheWrite1h: 30, cacheRead: 1.5, output: 75, label: "Claude Opus 4.1" },
  "claude-opus-4": { input: 15, cacheWrite5m: 18.75, cacheWrite1h: 30, cacheRead: 1.5, output: 75, label: "Claude Opus 4" },
  // Bare `opus` follows the newest generation (as sonnet/fable do): 5.5.
  "claude-opus": {
    input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20, label: "Claude Opus 5.5",
    fast: { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.4, output: 40 },
  },
  "claude-haiku-4-5": { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5, label: "Claude Haiku 4.5" },
  "claude-haiku-3-5": { input: 0.8, cacheWrite5m: 1, cacheWrite1h: 1.6, cacheRead: 0.08, output: 4, label: "Claude Haiku 3.5" },
  "claude-haiku": { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5, label: "Claude Haiku" },
  // Fable 5 / 5.1 (next-gen long-running agents). 5.1 keeps $10/$50 but drops
  // cache-read to $0.25/Mtok (2026-09-01); legacy Fable 5 stays at $1.00/Mtok.
  "claude-fable-5-1": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 0.25, output: 50, label: "Claude Fable 5.1" },
  "claude-fable-5": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50, label: "Claude Fable 5" },
  "claude-fable": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50, label: "Claude Fable" },
  // Bare `/model` aliases (settings.json `model` may be just "opus"/"sonnet"/"haiku").
  "opus": {
    input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20, label: "Claude Opus 5.5",
    fast: { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.4, output: 40 },
  },
  "sonnet": { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10, label: "Claude Sonnet" },
  "haiku": { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5, label: "Claude Haiku" },
  "fable": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 0.25, output: 50, label: "Claude Fable 5.1" },
};

/** USD per 1M tokens, list price. Embedded reference — verify at the source URL.
 * Verified 2026-07-06 against https://openai.com/api/pricing/.
 * GPT-5.5 / 5.6 / 6-Astra short tiers + the 272K long-context tier verified
 * against developers.openai.com pricing (2026-08-02; Astra 2026-09-03):
 * above 272K input tokens the full
 * request bills at ~2x input/cache and 1.5x output. OpenAI prompt-cache reads
 * bill at 0.1x input and cache writes at 1.25x input on these models (single
 * automatic cache — no 5m/1h TTL split, so both write fields carry one rate).
 * Older rows without explicit cache fields keep the legacy 0.5x cached-input
 * fallback. */
const OPENAI_LONG_CONTEXT_INPUT_TOKENS = 272_000;

const OPENAI_LIST_RATES = {
  // GPT-6 Astra (OpenAI 2026-09-03). Short-context rates below; the `long`
  // tier applies to the FULL request once input exceeds 272K tokens.
  // Aliases (gpt-6 / gpt6 / astra) live in
  // OPENAI_ALIASES so there is one rate row to keep correct.
  "gpt-6-astra": {
    input: 10, cacheRead: 1.0, cacheWrite5m: 12.5, cacheWrite1h: 12.5, output: 50,
    label: "GPT-6 Astra",
    long: { input: 20, cacheRead: 2.0, cacheWrite5m: 25, cacheWrite1h: 25, output: 75 },
  },
  // GPT-5.6 family (sol / terra / luna trade price for quality) and the base
  // 5.6, all with the same 272K long-context tiering as Astra. Sol was
  // $5/$30 before 2026-10-03 (it carried GPT-5.5's rates); models.dev lists
  // $4/$20 — verified again against the OpenAI pricing card.
  "gpt-5.6-sol": {
    input: 4, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 5, output: 20,
    label: "GPT-5.6 Sol",
    long: { input: 8, cacheRead: 0.8, cacheWrite5m: 10, cacheWrite1h: 10, output: 30 },
  },
  "gpt-5.6": {
    input: 4, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 5, output: 20,
    label: "GPT-5.6",
    long: { input: 8, cacheRead: 0.8, cacheWrite5m: 10, cacheWrite1h: 10, output: 30 },
  },
  "gpt-5.6-terra": {
    input: 2, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 2.5, output: 12,
    label: "GPT-5.6 Terra",
    long: { input: 4, cacheRead: 0.4, cacheWrite5m: 5.0, cacheWrite1h: 5.0, output: 18 },
  },
  "gpt-5.6-luna": {
    input: 0.2, cacheRead: 0.02, cacheWrite5m: 0.25, cacheWrite1h: 0.25, output: 1.2,
    label: "GPT-5.6 Luna",
    long: { input: 0.4, cacheRead: 0.04, cacheWrite5m: 0.5, cacheWrite1h: 0.5, output: 1.8 },
  },
  // GPT-6 family (2026-09/10): sol / luna siblings of Astra; 6.1-sol is the
  // refresh. Same 272K long tiering. Verified against models.dev api.json
  // (2026-10-03).
  "gpt-6.1-sol": {
    input: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 2.5, output: 10,
    label: "GPT-6.1 Sol",
    long: { input: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 5, output: 15 },
  },
  "gpt-6-sol": {
    input: 2, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 2.5, output: 10,
    label: "GPT-6 Sol",
    long: { input: 4, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 5, output: 15 },
  },
  "gpt-6-luna": {
    input: 0.1, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.125, output: 0.5,
    label: "GPT-6 Luna",
    long: { input: 0.2, cacheRead: 0.02, cacheWrite5m: 0.25, cacheWrite1h: 0.25, output: 0.75 },
  },
  "gpt-5.5-pro": {
    input: 30, output: 180, label: "GPT-5.5 Pro",
    long: { input: 60, output: 270 },
  },
  // Current flagships.
  "gpt-5.5": {
    input: 5, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 6.25, output: 30,
    label: "GPT-5.5",
    long: { input: 10, cacheRead: 1.0, cacheWrite5m: 12.5, cacheWrite1h: 12.5, output: 45 },
  },
  "gpt-5.4": { input: 2.5, output: 15, label: "GPT-5.4" },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, label: "GPT-5.4 mini" },
  "gpt-5": { input: 1.25, output: 10, label: "GPT-5" },
  "gpt-4o": { input: 2.5, output: 10, label: "GPT-4o" },
  "gpt-4.1": { input: 2, output: 8, label: "GPT-4.1" },
  "gpt-4o-mini": { input: 0.15, output: 0.6, label: "GPT-4o mini" },
  "o3": { input: 2, output: 8, label: "o3" },
};

const DEFAULT_ANTHROPIC_RATE = { input: 2, output: 10, label: "Claude Sonnet (reference)" };
const DEFAULT_OPENAI_RATE = { input: 2.5, output: 10, label: "GPT-4o (reference)" };

/** Short ids that name a table row without being one (gpt-6 / gpt6 / astra). */
const OPENAI_ALIASES = {
  "gpt-6": "gpt-6-astra",
  gpt6: "gpt-6-astra",
  astra: "gpt-6-astra",
};

const hasOwn = (object, key) => Object.hasOwn(object, key);

/**
 * FireRouter's cloud-copy id suffixes and the label each appends to its rate
 * label. Exact suffixes only.
 */
export const CLOUD_COPY_SUFFIXES = Object.freeze({
  "-bedrock": "Bedrock",
  "-foundry": "Foundry",
});

/** Cloud names a rate label can carry in parentheses, e.g. "(Bedrock)". */
export const CLOUD_COPY_LABELS = Object.freeze(Object.values(CLOUD_COPY_SUFFIXES));

/**
 * Split a trailing cloud-copy suffix off an id (case-insensitive).
 * @param {string} id
 * @returns {{ base: string, copy: string | null, suffix: string | null }}
 */
export function splitCloudCopy(id) {
  const text = String(id ?? "");
  const lower = text.toLowerCase();
  for (const [suffix, copy] of Object.entries(CLOUD_COPY_SUFFIXES)) {
    if (lower.endsWith(suffix)) {
      return { base: text.slice(0, text.length - suffix.length), copy, suffix };
    }
  }
  return { base: text, copy: null, suffix: null };
}

/**
 * Resolve an id to its rate-table key, or null when it names no known row.
 * Exact id first, then the last `/`-separated segment (provider prefixes like
 * `openai/gpt-6-astra` and router paths like `firerouter/astra` carry the
 * model id last), then explicit aliases. Each candidate is also tried without
 * Claude Code's `[1m]` context tag, without a trailing `-bedrock` / `-foundry`
 * cloud-copy suffix, and without an Anthropic snapshot date (`-YYYYMMDD`), all
 * of which real transcript ids carry. FireRouter names an AWS Bedrock or Azure
 * Foundry copy of a model `<direct model>-bedrock` / `-foundry`, and the
 * transcript records that id; the copy bills at the direct model's list rates,
 * so it resolves to the direct model's row and `copy` reports which cloud.
 * Only those exact suffixes strip. Deliberately NOT substring matching:
 * `gpt-5.6` must not inherit `gpt-5` rates and `o3-mini` must not inherit `o3`
 * — an unknown id stays unpriced (or estimated-reference upstream) rather than
 * borrowing a shorter key's dollars. Only own keys count, so ids like
 * `constructor` never resolve to inherited `Object.prototype` members.
 * @param {string} modelId
 * @param {Record<string, any>} table
 * @param {Record<string, string>} [aliases]
 * @returns {{ key: string, copy: string | null } | null}
 */
function resolveTableRow(modelId, table, aliases = {}) {
  const id = String(modelId ?? "").toLowerCase().trim();
  /** @type {Array<[string, string | null]>} */
  const candidates = [[id, null]];
  const untagged = id.replace(/\[1m\]$/i, "");
  if (untagged !== id) {
    candidates.push([untagged, null]);
  }
  const { base: uncopied, copy } = splitCloudCopy(untagged);
  if (uncopied !== untagged) {
    candidates.push([uncopied, copy]);
  }
  // Anthropic snapshot dates are exactly YYYYMMDD with a real month/day, so
  // `claude-sonnet-5-20250901` resolves to its base row while an id that
  // merely ends in digits (e.g. a future `claude-opus-9`) never strips down
  // to a shorter key's rates.
  const undated = uncopied.replace(/-(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "");
  if (undated !== uncopied) {
    candidates.push([undated, copy]);
  }
  for (const [candidate, candidateCopy] of candidates) {
    if (hasOwn(table, candidate)) {
      return { key: candidate, copy: candidateCopy };
    }
    const slug = candidate.split("/").pop() ?? candidate;
    if (hasOwn(table, slug)) {
      return { key: slug, copy: candidateCopy };
    }
    const aliased = hasOwn(aliases, slug) ? aliases[slug] : hasOwn(aliases, candidate) ? aliases[candidate] : null;
    if (aliased && hasOwn(table, aliased)) {
      return { key: aliased, copy: candidateCopy };
    }
  }
  return null;
}

function strictTableKey(modelId, table, aliases = {}) {
  return resolveTableRow(modelId, table, aliases)?.key ?? null;
}

/**
 * Rate label, with the cloud-copy provider appended: "Claude Opus 5.5 (Bedrock)".
 * Labels come from a downloaded cache, so control characters never pass through.
 */
function copyLabel(label, copy, fallback = "") {
  let clean = typeof label === "string" ? sanitizeInline(label, LABEL_MAX) : "";
  let suffix = splitCloudLabel(clean);
  while (suffix.copy) {
    clean = suffix.base.trimEnd();
    suffix = splitCloudLabel(clean);
  }
  if (!clean && copy) {
    clean = sanitizeInline(fallback, LABEL_MAX);
  }
  return copy && clean ? `${clean} (${copy})` : clean;
}

/**
 * Drop one trailing "(...)" qualifier in linear time: "GPT-6 Sol (Latest)" ->
 * "GPT-6 Sol". Text without a plain trailing group, or that would empty out,
 * comes back unchanged (a regex here goes quadratic on many unmatched "(").
 * @param {string} text
 * @returns {string}
 */
export function dropTrailingQualifier(text) {
  const trimmed = String(text).trimEnd();
  if (!trimmed.endsWith(")")) {
    return text;
  }
  const open = trimmed.lastIndexOf("(");
  if (open < 0 || trimmed.indexOf(")", open) !== trimmed.length - 1) {
    return text;
  }
  return trimmed.slice(0, open).trimEnd() || text;
}

/**
 * Split one trailing cloud qualifier off a label: "GPT-6 Sol (Bedrock)" ->
 * { base: "GPT-6 Sol", copy: "Bedrock" }. Peels at most one, so untrusted
 * labels cannot drive repeated work.
 */
export function splitCloudLabel(label) {
  const text = String(label);
  const copy = CLOUD_COPY_LABELS.find((name) => text.endsWith(` (${name})`)) ?? null;
  return { base: copy ? text.slice(0, -` (${copy})`.length) : text, copy };
}

/**
 * Rate tables merged over the models.dev list-price cache. Cached rows win on
 * key collisions so refreshed prices beat the bundled fallback without adding
 * per-model statics; with an empty cache these are exactly the tables below.
 *
 * The merge is per row, not wholesale: models.dev omits `fast` / `long` for
 * some models, and a cached row that lacks a tier must keep the bundled one
 * rather than silently pricing fast-mode or long-context calls at the
 * standard rate. A tier the cache does carry replaces the bundled tier whole,
 * except a long tier models.dev published unreadably (`unpriced`), which never
 * displaces a verified bundled one.
 */
function mergeRateTables(bundled, cached) {
  const merged = { ...bundled };
  for (const [key, row] of Object.entries(cached)) {
    if (key === "__proto__") {
      continue;
    }
    const base = hasOwn(bundled, key) ? bundled[key] : undefined;
    merged[key] = base
      ? {
        ...base,
        ...row,
        ...(row.fast ?? base.fast ? { fast: row.fast ?? base.fast } : {}),
        ...(longTier(row, base) ? { long: longTier(row, base) } : {}),
      }
      : row;
  }
  return merged;
}

function longTier(row, base) {
  return row.long && !(row.long.unpriced && base.long) ? row.long : base.long;
}

function anthropicRateTable() {
  return mergeRateTables(ANTHROPIC_LIST_RATES, cachedListRateTable("anthropic"));
}

function openAiRateTable() {
  return mergeRateTables(OPENAI_LIST_RATES, cachedListRateTable("openai"));
}

/** Google rates come only from the models.dev cache: there is no bundled table. */
function googleRateTable() {
  return cachedListRateTable("google");
}

/**
 * Whether an id resolves to a real OpenAI list-price row (not the estimated
 * fallback). Single home for OpenAI id matching so the Claude cost engine and
 * the status line classify ids the same way.
 * @param {string} modelId
 * @returns {boolean}
 */
export function isOpenAiPricedModelId(modelId) {
  return strictTableKey(modelId, openAiRateTable(), OPENAI_ALIASES) !== null;
}

/**
 * Canonical OpenAI rate-table key for an id (`astra` -> `gpt-6-astra`), or
 * null when it names no known row. Same normalization as `strictTableKey`,
 * returned as the key rather than a boolean, so callers that bucket by model
 * id can keep alias spellings in one row. A cloud copy keeps its
 * suffix (e.g. `gpt-6-sol-bedrock`) so it stays a separate row from the direct model.
 * @param {string} modelId
 * @returns {string | null}
 */
export function canonicalOpenAiModelId(modelId) {
  const row = resolveTableRow(modelId, openAiRateTable(), OPENAI_ALIASES);
  if (!row) {
    return null;
  }
  const suffix = Object.entries(CLOUD_COPY_SUFFIXES).find(([, copy]) => copy === row.copy)?.[0] ?? "";
  return `${row.key}${suffix}`;
}

/**
 * Canonical Google rate-table key for an id (`vendor/model[1m]` -> `model`),
 * or null when the models.dev cache has no row for it. Doubles as the
 * classifier: non-null means the id has a real Google list price.
 * @param {string} modelId
 * @returns {string | null}
 */
export function canonicalGoogleModelId(modelId) {
  // A Fireworks resource path or FireRouter route never takes a Google row by
  // its last segment: an unpriced router must stay unpriced so the model that
  // actually served it gets looked up.
  if (/^accounts\//i.test(String(modelId ?? "").trim()) || isFirerouterRouteRef(String(modelId ?? ""))) {
    return null;
  }
  return strictTableKey(modelId, googleRateTable());
}

/**
 * Look up list pricing for a provider + model id. Shared by incumbent detection
 * (harness-swap mode) and the Claude cost engine, so both derive cost the
 * same way. `provider` is "anthropic" | "openai" | "google"; anything else
 * returns the not-per-token subscription shape, as does a Google id with no
 * cached row (there is no Google reference rate to fall back on).
 *
 * OpenAI tiers GPT-5.5 / 5.6 / 6-Astra by input length: pass `inputTokens` and
 * requests at or above 272K input resolve to the long-context tier (2x
 * input/cache, 1.5x output, applied to the full request). Omitted (or below
 * threshold) resolves to the short tier, so pre-run estimates without a token
 * count keep the previous behavior. Google tiers the same way, but only once
 * the prompt is strictly longer than the row's threshold (200K by default).
 *
 * @param {{ provider: string, modelId: string, speed?: string, inputTokens?: number | null }} args
 * @returns {{ inputPerMillion: number, outputPerMillion: number, cachedInputPerMillion: number, tier: string, contextTier: string, source: string, label: string, estimated: boolean }}
 */
export function providerListPricing({ provider, modelId, speed = "standard", inputTokens = null }) {
  if (provider === "anthropic") {
    const table = anthropicRateTable();
    const row = resolveTableRow(modelId, table);
    const rate = row ? table[row.key] : null;
    if (rate) {
      const selected = speed === "fast" && rate.fast
        ? { ...rate, ...rate.fast }
        : rate;
      return toRateShape(selected, selected.source ?? ANTHROPIC_PRICING_URL, selected.cacheRead, false, "standard", row.copy, row.key);
    }
    return toRateShape(DEFAULT_ANTHROPIC_RATE, ANTHROPIC_PRICING_URL, 0.2, true);
  }
  if (provider === "openai") {
    return resolveOpenAiRate(modelId, inputTokens)
      ?? toRateShape(DEFAULT_OPENAI_RATE, OPENAI_PRICING_URL, 1.25, true);
  }
  if (provider === "google") {
    const table = googleRateTable();
    const key = strictTableKey(modelId, table);
    const rate = key ? table[key] : null;
    if (hasCleanRates(rate)) {
      const long = rate.long && typeof rate.long === "object" ? rate.long : null;
      const useLong = long
        && Number.isFinite(inputTokens)
        && inputTokens > (isCleanRate(long.threshold) ? long.threshold : 0);
      // An unreadable long tier leaves a long prompt unpriced (below).
      if (!(useLong && (long.unpriced || !hasCleanRates(long)))) {
        const selected = useLong ? { ...rate, ...rate.long } : rate;
        return toRateShape(selected, selected.source, selected.cacheRead, false, useLong ? "long" : "standard");
      }
    }
  }
  // cursor / unknown: not per-token comparable.
  return {
    inputPerMillion: 0,
    outputPerMillion: 0,
    cachedInputPerMillion: 0,
    tier: "subscription",
    source: "",
    label: "subscription (not per-token)",
    estimated: true,
  };
}

const isCleanRate = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function parsePositiveThreshold(raw) {
  const value = typeof raw === "number"
    ? raw
    : typeof raw === "string" && raw.trim() !== ""
      ? Number(raw)
      : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function resolveOpenAiRate(modelId, inputTokens = null, { fallbackToLong = false } = {}) {
  const table = openAiRateTable();
  const row = resolveTableRow(modelId, table, OPENAI_ALIASES);
  const rate = row ? table[row.key] : null;
  if (!rate || typeof rate !== "object") {
    return null;
  }
  const long = rate.long && typeof rate.long === "object" ? rate.long : null;
  const useLong = Boolean(
    long
    && Number.isFinite(inputTokens)
    && inputTokens >= (parsePositiveThreshold(long.threshold) ?? OPENAI_LONG_CONTEXT_INPUT_TOKENS),
  );
  let selected = null;
  let contextTier = "standard";
  if (!useLong && hasCleanRates(rate)) {
    selected = rate;
  } else if ((useLong || fallbackToLong) && long && !long.unpriced) {
    const merged = { ...rate, ...long };
    if (hasCleanRates(merged)) {
      selected = merged;
      contextTier = "long";
    }
  }
  if (!selected) {
    return null;
  }
  return toRateShape(
    selected,
    selected.source ?? OPENAI_PRICING_URL,
    selected.cacheRead ?? selected.input * 0.5,
    false,
    contextTier,
    row.copy,
    row.key,
  );
}

export function providerListLabel({ provider, modelId }) {
  if (provider === "openai") {
    return resolveOpenAiRate(modelId, null, { fallbackToLong: true })?.label ?? null;
  }
  if (provider === "google") {
    const rate = providerListPricing({ provider: "google", modelId });
    return !rate.estimated && rate.tier !== "subscription" ? rate.label : null;
  }
  return null;
}

/** The cache file is read back from disk, so a row is checked before its rates reach arithmetic. */
function hasCleanRates(rate) {
  return Boolean(rate) && typeof rate === "object"
    && isCleanRate(rate.input) && isCleanRate(rate.output)
    && ["cacheRead", "cacheWrite5m", "cacheWrite1h"].every((field) => rate[field] == null || isCleanRate(rate[field]));
}

function toRateShape(rate, source, cachedInput, estimated, contextTier = "standard", copy = null, key = "") {
  return {
    inputPerMillion: rate.input,
    outputPerMillion: rate.output,
    cachedInputPerMillion: cachedInput,
    // Anthropic prompt-cache rates (USD/Mtok). Writes are billed at a premium
    // over base input and differ by TTL; reads at a steep discount. Fireworks
    // rates don't carry these (serverless models don't bill cache writes), so
    // they default to 0 via the demo rate shape's ?? 0 fallbacks.
    cacheWrite1hPerMillion: rate.cacheWrite1h ?? 0,
    cacheWrite5mPerMillion: rate.cacheWrite5m ?? 0,
    cacheReadPerMillion: rate.cacheRead ?? cachedInput ?? 0,
    tier: "list",
    // OpenAI/Google long-context tier ("long") vs every other lookup ("standard").
    contextTier,
    source,
    label: copyLabel(rate.label, copy, key),
    estimated,
  };
}
