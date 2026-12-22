/**
 * Billing state for the live cost meter: what a call cost, and what a turn is.
 *
 * Every call is priced by `computeClaudeUsageCost`, the helper behind one-shot
 * `nexus claude usage`, so the live figures and the snapshot cannot disagree.
 */

import { canonicalGoogleModelId, dropTrailingQualifier, isOpenAiPricedModelId, providerListLabel, providerListPricing, splitCloudCopy, splitCloudLabel } from "../../../demo/list-pricing.mjs";
import { fireworksModelSlug } from "../../../fireworks/model-id.mjs";
import { sanitize } from "../../../ui/sanitize.mjs";
import { computeClaudeUsageCost, numberValue } from "./pricing.mjs";

export function pricingUsage(usage) {
  const cache = usage.cache_creation;
  return {
    input_tokens: numberValue(usage.input_tokens),
    output_tokens: numberValue(usage.output_tokens),
    cache_read_input_tokens: numberValue(usage.cache_read_input_tokens),
    cache_creation_input_tokens: numberValue(usage.cache_creation_input_tokens),
    cache_creation: cache && typeof cache === "object" ? {
      ephemeral_5m_input_tokens: numberValue(cache.ephemeral_5m_input_tokens),
      ephemeral_1h_input_tokens: numberValue(cache.ephemeral_1h_input_tokens),
    } : undefined,
    server_tool_use: { web_search_requests: numberValue(usage.server_tool_use?.web_search_requests) },
    speed: usage.speed === "fast" ? "fast" : undefined,
    inference_geo: usage.inference_geo === "us" ? "us" : undefined,
    service_tier: usage.service_tier === "batch" ? "batch" : undefined,
  };
}

// ── pricing one call ─────────────────────────────────────────────────────────

/**
 * Price one API call via the CLI's own cost path, returning the token split
 * with the cost so no renderer re-derives the 5m/1h cache-write breakdown.
 *
 * `estimated` (the id matched no known model, so the rate is a reference) and
 * `cost: null` (no rate at all) both count as unpriced and are excluded: a
 * plausible-looking wrong number is worse than a visible gap.
 *
 * @param {string} model
 * @param {object} usage
 */
export function priceCall(model, usage, requestedModel) {
  const r = computeClaudeUsageCost(model, usage, requestedModel);
  const unpriced = r.estimated || r.cost == null;
  return {
    cost: unpriced ? 0 : r.cost,
    priced: !unpriced,
    label: labelFor(model, r),
    input: r.input,
    cacheRead: r.cacheRead,
    write5m: r.cacheWrite5m,
    write1h: r.cacheWrite1h,
    output: r.output,
  };
}

/**
 * Display label for a served model id. Anthropic ids get a versioned short
 * name ("Opus 5"): the CLI's family-only label ("Claude Opus") would render
 * Opus 5 and Opus 4.8 identically. Fireworks labels ("GLM 5.2") are already
 * versioned and pass through.
 */
export function labelFor(model, priced) {
  if (/claude|opus|sonnet|haiku|fable/i.test(model)) {
    const a = providerListPricing({ provider: "anthropic", modelId: model });
    // Only a concrete list-price row may name the model: the estimated
    // reference row ("Claude Sonnet (reference)") would mislabel an unknown
    // id, so those rows read back their own id instead.
    const reference = !a.estimated && a.label ? a.label : model;
    return anthropicLabel(model, textOr(priced.rates?.label, reference));
  }
  return textOr(priced.rates?.label, fireworksModelSlug(model) ?? model);
}

/**
 * A cloud copy keeps only its name and the provider: "GPT-6 Sol (Latest)
 * (Bedrock)" -> "GPT-6 Sol (Bedrock)", so the fixed-width footer column never
 * has to clip the provider (same compaction as the status line).
 */
export function copyFooterLabel(label) {
  const { base, copy } = splitCloudLabel(label);
  if (!copy) return label;
  return `${dropTrailingQualifier(base)} (${copy})`;
}

/** A cached rate row may carry a non-string label; only text may name a model. */
function textOr(value, fallback) {
  return typeof value === "string" && value ? value : String(fallback ?? "");
}

/**
 * Compact badge for a turn row: "Opus 5" -> "Opus5", "GLM 5.2" -> "GLM5.2".
 * Keeps the version so Opus 5 and Opus 4.8 stay distinct; drops spaces so a
 * multi-model turn reads as one token per model ("GLM5.2+Opus5").
 */
export function badgeName(label) {
  // Badges omit the qualifier and cloud name. The footer keeps the cloud name
  // and retains the qualifier if shortening would make two rows look alike.
  return dropTrailingQualifier(copyFooterLabel(label)).replace(/\s+/g, "").slice(0, BADGE_MAX);
}

/** Longest badge; equals `MODEL_COL` in meter-layout.mjs (modules.test.mjs checks). */
export const BADGE_MAX = 12;

function anthropicLabel(model, fallback) {
  // Order matches resolveTableRow: [1m] tag, cloud-copy suffix, snapshot date.
  const { base, copy } = splitCloudCopy(model.replace(/\[.*?\]$/, ""));
  const m = base.replace(/-\d{8}$/, "").match(/(opus|sonnet|haiku|fable)-(\d+(?:[-.]\d+)?)/i);
  if (!m) return fallback;
  const family = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  return `${family} ${m[2].replace("-", ".")}${copy ? ` (${copy})` : ""}`;
}

function changeCount(counts, key, delta) {
  const count = (counts.get(key) ?? 0) + delta;
  if (count) counts.set(key, count);
  else counts.delete(key);
}

/**
 * Per-model bookkeeping: which bucket a served id aggregates under, and which
 * ids the CLI could not price.
 */
export class ModelIndex {
  constructor() {
    this.bucketOf = new Map();   // served id -> footer bucket key
    this.unpricedCounts = new Map();
  }

  get unpriced() {
    return new Set(this.unpricedCounts.keys());
  }

  track(model, priced, delta) {
    if (!priced.priced) changeCount(this.unpricedCounts, model, delta);
  }

  /**
   * Record a priced call and return its bucket key. Buckets on the label, so
   * "glm-5p2" and "accounts/fireworks/models/glm-5p2" (both appear in real
   * logs) share one footer row and colour.
   */
  bucket(model, priced) {
    if (this.bucketOf.has(model)) return this.bucketOf.get(model);
    if (priced.priced) { this.bucketOf.set(model, priced.label); return priced.label; }
    try {
      const provider = isOpenAiPricedModelId(model) ? "openai" : canonicalGoogleModelId(model) ? "google" : null;
      const label = provider ? providerListLabel({ provider, modelId: model }) : null;
      return label != null ? labelFor(model, { rates: { label } }) : model;
    } catch { return model; }
  }
}

// ── accumulating calls ───────────────────────────────────────────────────────

/** Running token and cost totals for a turn, a model, or a whole session. */
export class Tally {
  constructor() {
    this.input = 0;
    this.cacheRead = 0;
    this.write5m = 0;
    this.write1h = 0;
    this.output = 0;
    this.cost = 0;
  }

  /** Add one `priceCall` result. */
  add(priced) {
    this.input += priced.input;
    this.cacheRead += priced.cacheRead;
    this.write5m += priced.write5m;
    this.write1h += priced.write1h;
    this.output += priced.output;
    this.cost += priced.cost;
  }

  /**
   * Back out a previously added call. Claude Code repeats a message.id across
   * content-block records and only the last carries real usage, so the meter
   * counts an early all-zero payload and revises it when the real one arrives.
   */
  remove(priced) {
    this.input -= priced.input;
    this.cacheRead -= priced.cacheRead;
    this.write5m -= priced.write5m;
    this.write1h -= priced.write1h;
    this.output -= priced.output;
    this.cost -= priced.cost;
  }

  get cacheWrite() {
    return this.write5m + this.write1h;
  }
}

const MAX_PENDING_REQUESTS = 1024;
/** One user prompt and every API call made answering it. */
export class Turn {
  constructor(no, prompt) {
    this.no = no;
    this.prompt = prompt;
    this.tally = new Tally();
    this.modelCounts = new Map();
    this.pendingRequests = new Map();
    this.unpricedCount = 0;
    this.calls = 0;
    this.done = false;
    // `done`: a later prompt superseded this turn. `settled`: the model stopped
    // talking; without it an idle session's last turn would spin until the
    // next prompt.
    this.settled = false;
  }

  /** Nothing more is coming for this turn. */
  get finished() {
    return this.done || this.settled;
  }

  get models() {
    return [...this.modelCounts.keys()];
  }

  get hasUnpriced() {
    return this.unpricedCount > 0;
  }

  track(bucket, priced, delta) {
    changeCount(this.modelCounts, bucket, delta);
    if (!priced.priced) this.unpricedCount += delta;
  }

  requestFor(id, requested, hasUsage) {
    if (!id) return requested;
    if (hasUsage) {
      const pending = this.pendingRequests.get(id);
      this.pendingRequests.delete(id);
      return requested ?? pending;
    }
    if (requested) {
      const pending = this.pendingRequests;
      if (!pending.has(id) && pending.size >= MAX_PENDING_REQUESTS) pending.delete(pending.keys().next().value);
      pending.set(id, requested);
    }
    return requested;
  }
}

/**
 * Stop reasons that end a turn, from Anthropic's stop-reason reference. The
 * unlisted ones continue it: `tool_use` (yielding to run a tool) and
 * `pause_turn` (a server-tool loop hit its iteration limit).
 */
const SETTLED_STOP_REASONS = new Set([
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "refusal",
  "model_context_window_exceeded",
]);

/**
 * Whether an assistant record's `stop_reason` means the model is done talking.
 *
 * A missing or null stop_reason is a streaming record that has not landed yet:
 * "still going", or the spinner would flicker off mid-turn. An unrecognised
 * value reads the same way, so a future continuation reason never reads as idle.
 */
export function isSettledStopReason(reason) {
  return typeof reason === "string" && SETTLED_STOP_REASONS.has(reason);
}

// ── reading the log ──────────────────────────────────────────────────────────

/** The user-visible text of a user record, or null if it isn't a real prompt. */
export function promptText(rec) {
  const content = rec.message?.content;
  let text;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // A tool_result record is the harness talking to itself, not a new turn.
    if (content.some((b) => b?.type === "tool_result")) return null;
    text = content
      .map((b) => (b?.type === "text" ? b.text : b?.type === "command_name" ? `[cmd:${b.command_name}]` : ""))
      .join(" ");
  } else {
    return null;
  }
  text = sanitize(text);
  text = text.split(/\s+/).filter(Boolean).join(" ");
  if (!text) return null;
  if (/^<(local-command-caveat|command-name|local-command-stdout|command-message|command-args|system-reminder)>/.test(text.trimStart())) {
    return null;
  }
  return text;
}
