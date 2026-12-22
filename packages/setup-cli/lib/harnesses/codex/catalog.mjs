import { isDeepStrictEqual } from "node:util";
import { autoTagline, firerouterTagline } from "../../firerouter/core.mjs";
import {
  MODEL_API_OVERRIDES as MODEL_OVERRIDES,
  DEFAULT_FIREWORKS_MODEL_LIMITS,
  DEFAULT_MODEL_CAPABILITIES,
  lookupFireworksModelLimits,
  lookupModelSpec,
  resolveFireworksModelLabel,
} from "../../fireworks/model-specs.mjs";
import { reasoningConfigFor } from "../../fireworks/reasoning.mjs";
import { autoDisplayName, buildServerlessCatalogSnapshot, firerouterDisplayName, prettyModelName } from "../../fireworks/models.mjs";
import {
  AUTO_MODEL_ID,
  NEXUS_AUTO_MODEL_ID,
  FIREROUTER_MODEL_ID,
  FIREROUTER_ROUTER_ID,
  canonicalAutoModelId,
  fireworksModelSlug,
  isAutoModelId,
  isFirerouterModelPattern,
  isFirerouterModel,
  isGemini4NeonModelId,
  shortFireworksModelRef,
} from "../../fireworks/model-id.mjs";
import { rowSupportsImageInput } from "../../fireworks/vision.mjs";
import { planModelList } from "../../harness/catalog-refresh.mjs";
import { cachedListRateTable } from "../../pricing/list-price-cache.mjs";
import { codexPlanCoverageOf } from "./plan-coverage.mjs";
import { cachedCodexStockModels, cachedCodexStockVersion } from "./stock-models.mjs";

export { MODEL_OVERRIDES };

// Codex sorts its picker by priority and keeps catalog order for ties:
// stock Codex's GPT rows keep their own priorities, and Fireworks rows follow.
const CODEX_FIREWORKS_PRIORITY = 99;

export const CODEX_CONSTANT_FIELDS = {
  shell_type: "shell_command",
  visibility: "list",
  supported_in_api: true,
  // Fireworks gateway serves /v1/responses over HTTP SSE only — it has no
  // websocket upgrade — so Codex must not try websockets first. With true,
  // Codex desktop attempts wss, retries ("Reconnecting 5/5"), then fails the
  // turn with "stream disconnected before completion: stream closed before
  // response.completed".
  prefer_websockets: false,
  support_verbosity: true,
  default_verbosity: "low",
  supports_reasoning_summaries: true,
  default_reasoning_summary: "none",
  experimental_supported_tools: [],
  base_instructions: "",
  truncation_policy: { mode: "tokens", limit: 10000 },
  minimal_client_version: "0.0.1",
  // With true, Codex withholds MCP and app tools from the request and exposes
  // them only through the client-executed `tool_search` tool, which every model
  // Nexus routes to now serves: GPT natively, Claude and open models
  // through FireRouter and the Fireworks Responses API.
  supports_search_tool: true,
};

// Windows-only additions to CODEX_CONSTANT_FIELDS. Codex's native patch tool
// edits files without going through the Windows shell; other platforms keep
// Codex's default of shell edits.
export const CODEX_WINDOWS_FIELDS = Object.freeze({
  apply_patch_tool_type: "freeform",
});

/**
 * The constant fields for a generated row on this platform.
 * @param {NodeJS.Platform} [platform]
 */
export function codexConstantFields(platform = process.platform) {
  return platform === "win32" ? { ...CODEX_CONSTANT_FIELDS, ...CODEX_WINDOWS_FIELDS } : CODEX_CONSTANT_FIELDS;
}

// The constants every row needs to work through the Fireworks gateway. Stock
// Codex's own GPT rows get only these, keeping the rest of Codex's row,
// tool search included.
export const CODEX_TRANSPORT_FIELDS = Object.freeze({
  prefer_websockets: CODEX_CONSTANT_FIELDS.prefer_websockets,
});

/**
 * Stock Codex's tool search setting for one of its rows, else Nexus's default.
 * @param {unknown} slug
 * @param {Array<{ slug: string, supports_search_tool?: unknown }> | null} stock
 */
function stockSupportsSearchTool(slug, stock) {
  const native = stock?.find((row) => row.slug === slug)?.supports_search_tool;
  return typeof native === "boolean" ? native : CODEX_CONSTANT_FIELDS.supports_search_tool;
}

/**
 * Re-stamp this platform's constant fields onto catalog rows written by an earlier
 * release, so a changed value reaches rows that `codex on` keeps as-is
 * (`--model` re-runs, offline re-runs, router rows the API no longer lists).
 * Stock Codex's rows, the only ones with base
 * instructions, get just the transport fields and stock Codex's own tool
 * search setting. Key order is preserved, so unchanged rows serialize
 * byte-for-byte.
 * @template {Record<string, unknown>} T
 * @param {T[]} models
 * @param {Array<{ slug: string }> | null} [stock] stock Codex's catalog rows
 * @returns {T[]}
 */
export function withCodexConstantFields(models = [], stock = cachedCodexStockModels()) {
  const constants = codexConstantFields();
  return models.map((row) => {
    if (!row || typeof row !== "object") {
      return row;
    }
    if (row.base_instructions) {
      return { ...row, ...CODEX_TRANSPORT_FIELDS, supports_search_tool: stockSupportsSearchTool(row.slug, stock) };
    }
    const imageFields = isGemini4NeonModelId(row.slug)
      ? codexImageFields(lookupFireworksModelLimits(row.slug).vision)
      : {};
    return { ...row, ...constants, ...imageFields };
  });
}

/**
 * Codex's slug for the `auto` mix, in config.toml's `model` and the catalog.
 * The ChatGPT app treats a model named exactly `auto` as its own Auto
 * feature: it lists it apart at the top of the picker, allows it only in a
 * new chat ("Start a new chat to use Auto.") and hides its effort control.
 * Codex sends the slug to the gateway as the model ID (a catalog row has no
 * separate wire ID), and the gateway serves `nexus/auto` as the `auto` mix,
 * the same ID Cursor sends.
 */
export const CODEX_AUTO_MODEL_SLUG = NEXUS_AUTO_MODEL_ID;

/**
 * The slug Codex uses for a Nexus model ID: `nexus/auto` for the `auto` mix,
 * the ID itself otherwise.
 * @param {string} modelId
 * @returns {string}
 */
export function codexModelSlug(modelId) {
  return canonicalAutoModelId(modelId ?? "") === AUTO_MODEL_ID ? CODEX_AUTO_MODEL_SLUG : modelId;
}

/**
 * The Nexus model ID for a Codex slug: `auto` for `nexus/auto` (and the bare
 * `auto` earlier releases wrote), the short ref otherwise.
 * @param {string} slug
 * @returns {string}
 */
export function codexModelRef(slug) {
  const raw = String(slug ?? "").trim();
  return raw.toLowerCase() === CODEX_AUTO_MODEL_SLUG ? AUTO_MODEL_ID : shortFireworksModelRef(raw);
}

/** Whether a catalog row is the `auto` mix, under its current or an earlier slug. */
function isCodexAutoRow(row) {
  return isAutoModelId(codexModelRef(row?.slug ?? ""));
}

/**
 * Whether a config.toml `model` or catalog slug is the bare `auto` earlier
 * releases wrote, which the ChatGPT app takes for its own Auto.
 * @param {unknown} slug
 */
export function isLegacyCodexAutoSlug(slug) {
  return typeof slug === "string" && canonicalAutoModelId(slug) === AUTO_MODEL_ID;
}

/** Whether an auto row carries an earlier release's label. */
export function isStaleCodexAutoLabel(row) {
  return isCodexAutoRow(row) && row.display_name !== autoDisplayName(codexModelRef(row.slug));
}

/**
 * Whether a GPT row Nexus built itself (no stock Codex row, so no base
 * instructions) carries an earlier release's effort ladder, such as the
 * three-level one before `xhigh` was added.
 */
export function isStaleCodexOpenaiFallbackLadder(row) {
  return typeof row?.slug === "string"
    && !row.base_instructions
    && isCodexOpenaiModelSlug(row.slug)
    && JSON.stringify(row.supported_reasoning_levels) !== JSON.stringify(CODEX_OPENAI_FALLBACK_LEVELS);
}

/** Whether an auto row carries an earlier release's effort ladder. */
export function isStaleCodexAutoLadder(row) {
  return isCodexAutoRow(row)
    && JSON.stringify(row.supported_reasoning_levels)
      !== JSON.stringify(reasoningConfigFor(codexModelRef(row.slug)).levels);
}

/**
 * Bring auto rows an earlier release wrote up to the current slug, label and
 * effort ladder. `codex on` otherwise keeps them verbatim (offline re-runs,
 * `--model` re-runs). A bare `auto` row becomes `nexus/auto`; when both are
 * present, the first is kept.
 * @template {{ slug?: string, display_name?: string, supported_reasoning_levels?: object[] }} T
 * @param {T[]} models
 * @returns {T[]}
 */
export function withCodexAutoRows(models = []) {
  const seen = new Set();
  const rows = [];
  for (const row of models) {
    if (!isCodexAutoRow(row)) {
      rows.push(row);
      continue;
    }
    const ref = codexModelRef(row.slug);
    const slug = codexModelSlug(ref);
    if (seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    rows.push({
      ...row,
      slug,
      display_name: autoDisplayName(ref),
      supported_reasoning_levels: reasoningConfigFor(ref).levels,
      ...(Object.hasOwn(row, "auto_review_model_override") ? { auto_review_model_override: slug } : {}),
    });
  }
  return rows;
}

// Auto-compact at 80% of the window, not Codex's 90% default for an unset
// limit: the compaction RPC resends the full history plus instructions/tool
// schemas (~130k tokens of overhead on 1M-token sessions), so at 90% it
// already exceeds the gateway limit and the session can never compact again.
// 80% also passes through Codex's 90% clamp on explicit limits unclamped.
export const CODEX_AUTO_COMPACT_FRACTION = 0.8;

/**
 * Explicit auto-compact threshold for one catalog row. Never 0, which Codex
 * reads as "disable auto-compaction" — unknown windows get null instead.
 * @param {number} contextLength
 * @returns {number | null}
 */
export function codexAutoCompactTokenLimit(contextLength) {
  if (!Number.isFinite(contextLength) || contextLength <= 0) {
    return null;
  }
  return Math.floor(contextLength * CODEX_AUTO_COMPACT_FRACTION);
}

/**
 * Why MiniMax models are omitted from the Codex catalog and rejected on `codex on`.
 * Codex uses the Fireworks Responses API; its client inserts assistant messages
 * between tool_calls and tool_results. MiniMax chat templates require tool_results
 * to immediately follow tool_calls, so those sessions fail at render time.
 */
export const CODEX_MINIMAX_UNSUPPORTED_NOTE = (
  "MiniMax is not supported with Codex: Codex uses the Responses API and may place "
  + "assistant messages between tool_calls and tool_results, but MiniMax's template "
  + "requires tool_results to follow tool_calls directly. Use Claude, OpenCode, or "
  + "another Chat Completions harness for MiniMax."
);

/** @param {string} modelRef */
export function isCodexUnsupportedMiniMaxModel(modelRef) {
  const slug = fireworksModelSlug(modelRef ?? "");
  return slug === "minimax-latest" || slug.startsWith("minimax-");
}

/** @param {string} modelRef @returns {string} */
export function codexModelExclusionReason(modelRef) {
  return isCodexUnsupportedMiniMaxModel(modelRef) ? CODEX_MINIMAX_UNSUPPORTED_NOTE : "";
}

function routerDisplayName(routerId) {
  return resolveFireworksModelLabel(routerId) ?? prettyModelName(routerId);
}

/** First usable context window: 0 means "unknown", so fall through to the next source. */
function firstUsableContextLength(...values) {
  return values.find((value) => Number.isFinite(value) && value > 0)
    ?? DEFAULT_FIREWORKS_MODEL_LIMITS.contextWindow;
}

function effectiveModelFields(model) {
  const overrides = MODEL_OVERRIDES[model.name] ?? {};
  return {
    contextLength: firstUsableContextLength(
      overrides.contextLength,
      model.contextLength,
      model.context_length,
    ),
    supportsImageInput: overrides.supportsImageInput
      ?? rowSupportsImageInput(model),
    supportsTools: overrides.supportsTools
      ?? model.supportsTools
      ?? model.supports_tools
      ?? DEFAULT_MODEL_CAPABILITIES.toolCalling,
  };
}

function codexImageFields(supportsImageInput) {
  return {
    input_modalities: supportsImageInput ? ["text", "image"] : ["text"],
    web_search_tool_type: supportsImageInput ? "text_and_image" : "text",
    supports_image_detail_original: supportsImageInput,
  };
}

export function buildCodexCatalogEntry(model) {
  const { contextLength, supportsImageInput, supportsTools } = effectiveModelFields(model);

  const reasoning = reasoningConfigFor(model.name);
  const reasoningSummaryFormat = reasoning.levels.length > 1 ? "experimental" : "none";
  const slug = fireworksModelSlug(model.name);

  return {
    slug,
    display_name: model.displayName ?? model.name,
    description: model.description ?? "",
    ...codexConstantFields(),
    priority: CODEX_FIREWORKS_PRIORITY,
    // Guardian auto-review defaults to the OpenAI-only `codex-auto-review`
    // model, which the Fireworks gateway has no deployment for (404 on
    // /responses, fail-closed denial). Pin the reviewer to this same servable
    // slug so `approvals_reviewer = "auto_review"` routes through Fireworks.
    // Older Codex clients ignore unknown catalog fields, so this is safe.
    auto_review_model_override: slug,
    ...codexImageFields(supportsImageInput),
    supports_parallel_tool_calls: supportsTools,
    supported_reasoning_levels: reasoning.levels,
    reasoning_summary_format: reasoningSummaryFormat,
    context_window: contextLength,
    max_context_window: contextLength,
    auto_compact_token_limit: codexAutoCompactTokenLimit(contextLength),
  };
}

export function buildCodexCatalogEntryForRouter(routerId, baseModel, displayName) {
  const entry = buildCodexCatalogEntry(baseModel);
  const slug = fireworksModelSlug(routerId);
  return {
    ...entry,
    slug,
    auto_review_model_override: slug,
    display_name: displayName,
  };
}

/**
 * Codex catalog row for firerouter or a selected firerouter* model.
 * Shares FireRouter static metadata (context, vision, tools, tagline).
 * No default effort is set: the row advertises the ladder and Codex applies
 * its own default.
 */
export function buildCodexFirerouterCatalogEntry(modelId = FIREROUTER_ROUTER_ID) {
  const spec = lookupModelSpec(modelId);
  const stored = shortFireworksModelRef(modelId);
  const exact = isFirerouterModel(modelId);
  const slug = exact ? "firerouter" : stored;
  const displayName = exact ? spec?.label ?? autoDisplayName(AUTO_MODEL_ID) : firerouterDisplayName(stored);
  return {
    ...buildCodexCatalogEntry({
      name: FIREROUTER_ROUTER_ID,
      displayName,
      description: firerouterTagline(stored),
      contextLength: spec?.capabilities.contextWindow ?? 0,
      supportsImageInput: spec?.capabilities.vision ?? false,
      supportsTools: spec?.capabilities.toolCalling ?? true,
    }),
    // Path-shaped IDs must keep the full short ref; last-segment slug would collide.
    slug,
    auto_review_model_override: slug,
  };
}

// Shipped defaults for when the bundled Codex picker cannot be read. Pricing
// data can supply metadata for these models, but cannot establish access.
const CODEX_OPENAI_FALLBACK_IDS = Object.freeze(["gpt-6-astra", "gpt-6.1-sol", "gpt-6-luna"]);
const CODEX_OPENAI_FALLBACK_CONTEXT_WINDOW = 1_050_000;
const CODEX_OPENAI_FALLBACK_DEFAULT_EFFORT = "medium";
// Effort tiers for a GPT row built without stock Codex's own row, in Codex's
// wording. Every GPT model stock Codex lists accepts these; `max` and above
// vary by model, so they come only from stock Codex's rows.
const CODEX_OPENAI_FALLBACK_LEVELS = Object.freeze([
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
  { effort: "xhigh", description: "Extra high reasoning depth for complex problems" },
]);

/**
 * GPT models from stock Codex's own catalog, in its picker order (priority).
 * The gateway hands only `gpt-*` IDs to FireRouter, so other rows are left out.
 * @param {Array<{ id: string }> | null} stock
 */
export function bundledCodexGptIds(stock) {
  return (stock ?? [])
    .filter((row) => row.slug.startsWith("gpt-"))
    .toSorted((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .map((row) => row.slug);
}

/**
 * Bundled GPT model IDs, or the shipped fallback IDs if none are bundled.
 * Neither source establishes access to account-specific models.
 * @param {Array<{ slug: string }> | null} [stock] stock Codex's bundled rows
 * @returns {string[]}
 */
export function codexOpenaiModelIds(stock = cachedCodexStockModels()) {
  const fromCodex = bundledCodexGptIds(stock);
  return fromCodex.length ? fromCodex : [...CODEX_OPENAI_FALLBACK_IDS];
}

/**
 * Whether `slug` is one of the OpenAI models Codex's sign-in pays for: a
 * listed one, or a shipped fallback so a model picked from an older list stays on.
 * @param {string} slug
 */
export function isCodexOpenaiModelSlug(slug) {
  if (typeof slug !== "string" || !slug) {
    return false;
  }
  return CODEX_OPENAI_FALLBACK_IDS.includes(slug)
    || bundledCodexGptIds(cachedCodexStockModels()).includes(slug);
}

export function isCodexSignInGptCandidate(slug) {
  return typeof slug === "string" && slug.startsWith("gpt-") && !slug.startsWith("gpt-oss-");
}

function codexSignInDescription(label) {
  return `Every turn on ${label}, paid by your Codex sign-in.`;
}

export const CODEX_GPT_FIREWORKS_BILLED_NOTE = "Billed by Fireworks: your ChatGPT plan doesn't include this model.";

function codexGptDescription(tagline) {
  return tagline ? `${CODEX_GPT_FIREWORKS_BILLED_NOTE} ${tagline}` : CODEX_GPT_FIREWORKS_BILLED_NOTE;
}

function isCodexFallbackSignInDescription(row) {
  return row.description === CODEX_GPT_FIREWORKS_BILLED_NOTE
    || row.description === codexSignInDescription(row.display_name);
}

function isCodexSignInRow(row) {
  return isCodexSignInGptCandidate(row?.slug)
    && (Boolean(row.base_instructions)
      || (Number.isFinite(row.priority) && row.priority !== CODEX_FIREWORKS_PRIORITY)
      || isCodexFallbackSignInDescription(row));
}

/**
 * A sign-in row with the billing note added or dropped to match `coverage`;
 * any other row as it is. For rows the sign-in block doesn't rebuild.
 */
function withCodexBillingNote(row, coverage, stockVersion) {
  if (!isCodexSignInRow(row) || typeof row.description !== "string") return row;
  const uncovered = codexPlanCoverageOf(row.slug, coverage, stockVersion) === "uncovered";
  if (!row.base_instructions && isCodexFallbackSignInDescription(row)) {
    const description = uncovered ? CODEX_GPT_FIREWORKS_BILLED_NOTE : codexSignInDescription(row.display_name);
    return row.description === description ? row : { ...row, description };
  }
  const prefix = `${CODEX_GPT_FIREWORKS_BILLED_NOTE} `;
  const noted = row.description === CODEX_GPT_FIREWORKS_BILLED_NOTE || row.description.startsWith(prefix);
  if (noted === uncovered) return row;
  if (uncovered) return { ...row, description: codexGptDescription(row.description) };
  return { ...row, description: row.description === CODEX_GPT_FIREWORKS_BILLED_NOTE ? "" : row.description.slice(prefix.length) };
}

export function isCodexFireworksPickerRow(row) {
  return row?.priority === CODEX_FIREWORKS_PRIORITY && !isCodexSignInRow(row);
}

export function isUnverifiedCodexSignInRow(row) {
  return isCodexSignInRow(row) && !isCodexOpenaiModelSlug(row.slug);
}

/** `gpt-6.1-sol` -> `GPT-6.1 Sol`, for when models.dev has no name yet. */
function fallbackOpenaiLabel(id) {
  const match = /^gpt-([\d.]+)-(.+)$/.exec(id);
  return match ? `GPT-${match[1]} ${match[2][0].toUpperCase()}${match[2].slice(1)}` : id;
}

/**
 * Stock Codex's own row for `id`, unchanged except for what the Fireworks route
 * needs: the transport fields, a reviewer Fireworks serves, and a copy of the
 * bundled default effort so it can be distinguished from a user override.
 * Without a stock row, one built from models.dev.
 * @param {string} id
 * @param {Record<string, { label?: string, contextWindow?: number, imageInput?: boolean }>} [modelsDev]
 *   models.dev's OpenAI rows, keyed by model ID
 * @param {Array<{ slug: string }> | null} [stock] stock Codex's catalog rows
 * @param {import("./plan-coverage.mjs").CodexPlanCoverage | null} [coverage] the models the sign-in serves
 */
export function buildCodexOpenaiCatalogEntry(
  id,
  modelsDev = cachedListRateTable("openai"),
  stock = cachedCodexStockModels(),
  coverage = null,
) {
  const native = stock?.find((row) => row.slug === id);
  if (native) {
    return {
      ...native,
      ...(codexPlanCoverageOf(id, coverage, cachedCodexStockVersion()) === "uncovered"
        ? { description: codexGptDescription(native.description) } : {}),
      ...CODEX_TRANSPORT_FIELDS,
      ...(typeof native.default_reasoning_level === "string"
        ? { nexus_bundled_default_reasoning_level: native.default_reasoning_level } : {}),
      // Codex's auto-review model isn't served on Fireworks; review with this one.
      auto_review_model_override: id,
    };
  }
  const row = modelsDev[id] ?? {};
  const label = row.label || fallbackOpenaiLabel(id);
  return {
    ...buildCodexCatalogEntry({
      name: id,
      displayName: label,
      description: codexPlanCoverageOf(id, coverage, cachedCodexStockVersion()) === "uncovered"
        ? CODEX_GPT_FIREWORKS_BILLED_NOTE
        : codexSignInDescription(label),
      contextLength: row.contextWindow ?? CODEX_OPENAI_FALLBACK_CONTEXT_WINDOW,
      supportsImageInput: row.imageInput ?? true,
      supportsTools: true,
    }),
    slug: id,
    auto_review_model_override: id,
    supported_reasoning_levels: CODEX_OPENAI_FALLBACK_LEVELS.map((level) => ({ ...level })),
    default_reasoning_level: CODEX_OPENAI_FALLBACK_DEFAULT_EFFORT,
    nexus_bundled_default_reasoning_level: CODEX_OPENAI_FALLBACK_DEFAULT_EFFORT,
  };
}

/**
 * Codex's FireRouter row. Requests name bare `firerouter`, so FireRouter picks
 * the closed model from Codex's sign-in.
 */
const CODEX_FIREROUTER_ROUTE = FIREROUTER_MODEL_ID;

/**
 * Whether a catalog row is labelled "FireRouter" but sends another model ID,
 * as 0.9.8 and 0.9.9 wrote the FireRouter row (`firerouter/astra`). Every other
 * FireRouter route is labelled by name, so the label marks the stale row.
 * @param {{ slug?: string, display_name?: string }} row
 */
export function isCodexStaleFirerouterRow(row) {
  return row?.display_name === "FireRouter"
    && typeof row?.slug === "string"
    && row.slug !== CODEX_FIREROUTER_ROUTE;
}

function refreshedCodexSignInRows(ids, savedModels, modelsDev, stock, coverage) {
  const savedBySlug = new Map(savedModels.map((row) => [row?.slug, row]));
  return ids.map((id) => {
    const row = buildCodexOpenaiCatalogEntry(id, modelsDev, stock, coverage);
    const saved = savedBySlug.get(id);
    const savedDefault = saved?.default_reasoning_level;
    const previousDefault = saved?.nexus_bundled_default_reasoning_level
      ?? (saved && !saved.base_instructions && isCodexFallbackSignInDescription(saved)
        ? CODEX_OPENAI_FALLBACK_DEFAULT_EFFORT : undefined);
    const levels = row.supported_reasoning_levels;
    const savedOverride = savedDefault === saved?.nexus_user_default_reasoning_level;
    if (typeof savedDefault === "string"
      && (savedOverride || (previousDefault !== undefined && savedDefault !== previousDefault))
      && Array.isArray(levels) && levels.some((level) => level?.effort === savedDefault)) {
      if (savedDefault === row.nexus_bundled_default_reasoning_level) {
        row.nexus_user_default_reasoning_level = savedDefault;
      }
      row.default_reasoning_level = savedDefault;
    }
    return row;
  });
}

/**
 * `models` with the OpenAI models Codex's sign-in can use, rebuilt as one
 * block at the top with current metadata and any still-supported effort override; the
 * remaining rows keep their order. No FireRouter row: Nexus no longer puts
 * Codex on FireRouter by default, and a FireRouter row only appears when the
 * user explicitly selects one (`addCodexSelectedModel`).
 * @param {Array<{ slug?: string }>} models
 * @param {Array<{ slug?: string, default_reasoning_level?: string }>} [savedModels]
 * @param {import("./plan-coverage.mjs").CodexPlanCoverage | null} [coverage] the models the sign-in serves
 */
export function withCodexSignInRows(models = [], savedModels = models, coverage = null) {
  const stock = cachedCodexStockModels();
  const modelsDev = cachedListRateTable("openai");
  const block = refreshedCodexSignInRows(codexOpenaiModelIds(stock), savedModels, modelsDev, stock, coverage);
  const blockSlugs = new Set(block.map((row) => row.slug));
  const stockVersion = cachedCodexStockVersion();
  return [...block, ...models.filter((row) => !blockSlugs.has(row?.slug))
    .map((row) => withCodexBillingNote(row, coverage, stockVersion))];
}

/**
 * The bundled or shipped sign-in model IDs that `models` lacks.
 * @param {Array<{ slug?: string }>} models
 * @returns {string[]}
 */
export function missingCodexSignInRows(models = []) {
  const slugs = new Set(models.map((row) => row?.slug));
  return codexOpenaiModelIds().filter((id) => !slugs.has(id));
}

export function hasStaleCodexBundledMetadata(models, coverage = null) {
  const savedBySlug = new Map(models.map((row) => [row?.slug, row]));
  const stock = cachedCodexStockModels();
  const stockVersion = cachedCodexStockVersion();
  const bundledIds = bundledCodexGptIds(stock);
  const bundled = new Set(bundledIds);
  // Rows outside the bundled list (shipped fallbacks, a selected model, rows
  // left after the stock cache is lost): only the billing note is compared,
  // since their labels come from models.dev, which this check doesn't read.
  if (models.some((row) => row && !bundled.has(row.slug) && withCodexBillingNote(row, coverage, stockVersion) !== row)) {
    return true;
  }
  if (!bundledIds.length) return false;
  const block = refreshedCodexSignInRows(bundledIds, models, {}, stock, coverage);
  return withCodexConstantFields(block, stock).some((row) => {
    const saved = savedBySlug.get(row.slug);
    return saved && !isDeepStrictEqual(row, saved);
  });
}


/** Codex catalog row for `auto` / `auto-*`, built from that mix's spec. */
export function buildCodexAutoCatalogEntry(modelId = AUTO_MODEL_ID) {
  const spec = lookupModelSpec(modelId);
  const stored = canonicalAutoModelId(modelId) || shortFireworksModelRef(modelId);
  return {
    ...buildCodexCatalogEntry({
      name: stored,
      displayName: autoDisplayName(stored),
      description: autoTagline(stored),
      contextLength: spec?.capabilities.contextWindow ?? 0,
      supportsImageInput: spec?.capabilities.vision ?? false,
      supportsTools: spec?.capabilities.toolCalling ?? true,
    }),
    slug: codexModelSlug(stored),
    auto_review_model_override: codexModelSlug(stored),
  };
}

function findSnapshotEntry(snapshot, modelId) {
  if (!modelId) {
    return null;
  }
  if (modelId.startsWith("accounts/fireworks/")) {
    return (snapshot?.entries ?? []).find((entry) => entry?.id === modelId) ?? null;
  }
  return (snapshot?.entries ?? []).find((entry) => entry?.shortId === modelId) ?? null;
}

function codexRowMatchesModelId(row, modelId) {
  return codexCatalogContainsModel({ models: [row] }, modelId);
}

/**
 * Re-`on` of a managed catalog, per the shared list policy
 * (lib/harness/catalog-refresh.mjs `planModelList`): prune delisted rows,
 * append rows newly served by serverless, and re-render kept rows from the
 * fresh catalog (display names / context windows drift). `selected` keeps
 * its row even when the catalog no longer lists it. An unavailable catalog
 * (`catalogAvailable: false`) keeps every row as it is.
 * The catalog file is fireconnect-owned, so the picker tracks the live catalog
 * instead of going stale until the next fresh setup or upgrade.
 * Kept rows keep their position; only their metadata is replaced. Rows the
 * fresh catalog does not serve are carried over verbatim: an already-written
 * `default_reasoning_level` may be the user's own override, and nexus cannot
 * tell it apart from its own write, so it is left alone. FireRouter rows are
 * the exception — a plain re-`on` drops them (see `enableCodexFireworks`,
 * which re-adds the row only for an explicit FireRouter selection).
 * @param {Array<{ slug?: string }>} [models]
 * @param {import("../../fireworks/serverless-catalog-cache.mjs").ServerlessCatalogSnapshot | null} [snapshot]
 * @param {Array<{ slug?: string }>} [freshModels]
 * @param {{ catalogAvailable?: boolean, selected?: string }} [options]
 */
export function refreshCodexCatalogRows(models = [], snapshot = null, freshModels = [], {
  catalogAvailable = true,
  selected = "",
} = {}) {
  const freshBySlug = new Map();
  for (const row of freshModels) {
    const slug = typeof row?.slug === "string" ? row.slug : "";
    if (slug && !freshBySlug.has(slug)) {
      freshBySlug.set(slug, row);
    }
  }
  const slugOf = (row) => (typeof row?.slug === "string" ? row.slug : "");
  const currentBySlug = new Map();
  for (const row of models) {
    if (slugOf(row) && !currentBySlug.has(slugOf(row))) {
      currentBySlug.set(slugOf(row), row);
    }
  }
  const slugs = planModelList({
    currentIds: [...currentBySlug.keys()],
    freshIds: [...freshBySlug.keys()],
    catalogAvailable,
    selectedId: selected ? codexModelSlug(selected) : selected,
    keepUnserved: (slug) => (
      !isCodexUnsupportedMiniMaxModel(slug)
      && !isFirerouterModelPattern(slug)
      && (canonicalAutoModelId(codexModelRef(slug)) === AUTO_MODEL_ID
        || isGemini4NeonModelId(slug)
        || isCodexOpenaiModelSlug(slug)
        || Boolean(findSnapshotEntry(snapshot, slug)))
    ),
  });
  // A selection with no row yet is left to addCodexSelectedModel.
  return slugs
    .map((slug) => (catalogAvailable ? freshBySlug.get(slug) : undefined) ?? currentBySlug.get(slug))
    .filter(Boolean);
}

/**
 * Add the selected model without changing existing rows.
 * @param {import("./plan-coverage.mjs").CodexPlanCoverage | null} [coverage] the models the sign-in serves
 */
export function addCodexSelectedModel(models, catalog, modelId, coverage = null) {
  if (models.some((row) => codexRowMatchesModelId(row, modelId))) {
    return models;
  }
  let entry;
  if (isFirerouterModelPattern(modelId)) {
    entry = buildCodexFirerouterCatalogEntry(modelId);
  } else if (isAutoModelId(modelId)) {
    entry = buildCodexAutoCatalogEntry(modelId);
  } else if (isCodexOpenaiModelSlug(modelId)) {
    entry = buildCodexOpenaiCatalogEntry(modelId, undefined, undefined, coverage);
  } else {
    entry = catalog?.models?.find((row) => codexRowMatchesModelId(row, modelId));
    if (!entry && isGemini4NeonModelId(modelId)) {
      entry = {
        ...buildCodexCatalogEntry({
          name: modelId,
          displayName: "Gemini 4 Neon",
          supportsImageInput: lookupFireworksModelLimits(modelId).vision,
        }),
        slug: codexModelRef(modelId),
      };
    }
  }
  return entry ? [...models, entry] : models;
}

const EXCLUDED_KINDS = new Set(["EMBEDDING_MODEL", "FLUMINA_BASE_MODEL"]);

function isCodexSuitable(model) {
  if (isCodexUnsupportedMiniMaxModel(model.name)) {
    return false;
  }
  if (EXCLUDED_KINDS.has(model.kind)) {
    return false;
  }
  const { contextLength, supportsTools } = effectiveModelFields(model);
  if (!supportsTools) {
    return false;
  }
  return contextLength > 0;
}

export function buildCodexCatalog(apiModels) {
  return buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot(apiModels), apiModels);
}

function snapshotModelMetadata(snapshot, modelId) {
  const entry = snapshot.entries.find((candidate) => candidate.id === modelId);
  const inputModalities = snapshot.inputModalitiesById.get(modelId) ?? [];
  const contextLength = snapshot.contextLengthById.get(modelId) ?? 0;
  const supportsTools = snapshot.supportsToolsById.get(modelId)
    ?? DEFAULT_MODEL_CAPABILITIES.toolCalling;
  if (!entry) {
    // The entry row itself can be pruned from the iterated set while the
    // snapshot maps still carry its metadata: preferLatestAliases drops concrete
    // models at or below their alias targets, so offline/stale-cache builds
    // (no rawModels to borrow from) would otherwise lose every alias router.
    // Synthesize from the maps; ids the snapshot never saw stay null.
    if (!snapshot.contextLengthById.has(modelId)
      && !snapshot.inputModalitiesById.has(modelId)
      && !snapshot.supportsToolsById.has(modelId)) {
      return null;
    }
    return {
      name: modelId,
      displayName: prettyModelName(modelId),
      contextLength,
      supportsImageInput: rowSupportsImageInput({ inputModalities }),
      supportsTools,
    };
  }
  return {
    name: modelId,
    displayName: entry.displayName,
    contextLength,
    supportsImageInput: rowSupportsImageInput({ inputModalities }),
    supportsTools,
  };
}

/** Build Codex metadata from the serverless snapshot. */
export function buildCodexCatalogFromSnapshot(snapshot, apiModels) {
  const byName = new Map();
  for (const model of apiModels) {
    const id = model?.name ?? model?.id;
    if (id) {
      byName.set(id, model);
    }
  }

  const models = [];
  for (const entry of snapshot.entries) {
    // The registerable set synthesizes the `auto` mix (see
    // catalogWithAutomaticAuto); it has no serverless row to borrow metadata
    // from, so it gets its static-spec row like an explicit `--model auto`.
    if (isAutoModelId(entry.id) || isAutoModelId(entry.shortId)) {
      models.push(buildCodexAutoCatalogEntry(
        canonicalAutoModelId(entry.shortId) || canonicalAutoModelId(entry.id) || AUTO_MODEL_ID,
      ));
      continue;
    }
    if (entry.id === FIREROUTER_ROUTER_ID) {
      models.push(buildCodexFirerouterCatalogEntry(FIREROUTER_ROUTER_ID));
      continue;
    }
    if (entry.baseModelId) {
      if (isCodexUnsupportedMiniMaxModel(entry.id)
        || isCodexUnsupportedMiniMaxModel(entry.baseModelId)) {
        continue;
      }
      const baseModel = byName.get(entry.baseModelId)
        ?? snapshotModelMetadata(snapshot, entry.baseModelId);
      if (baseModel) {
        // Flat API rows are keyed `id`, not `name`; stamp the resource id on so
        // the catalog entry builder (reasoningConfigFor etc.) sees a model ref.
        models.push(
          buildCodexCatalogEntryForRouter(entry.id, { ...baseModel, name: entry.baseModelId }, routerDisplayName(entry.id)),
        );
      }
      continue;
    }

    const model = byName.get(entry.id) ?? snapshotModelMetadata(snapshot, entry.id);
    if (model && isCodexSuitable({ ...model, name: entry.id })) {
      models.push(buildCodexCatalogEntry({ ...model, name: entry.id, displayName: entry.displayName }));
    }
  }

  return { models };
}

/**
 * Limit interactive picker entries to models present in the Codex metadata catalog.
 * @param {import("../../fireworks/models.mjs").CatalogEntry[]} pickerCatalog
 * @param {{ models: Array<{ slug: string }> } | null} codexCatalog
 */
export function filterPickerCatalogForCodex(pickerCatalog, codexCatalog) {
  if (!pickerCatalog?.length) {
    return pickerCatalog ?? [];
  }
  if (!codexCatalog) {
    return pickerCatalog;
  }
  const slugs = new Set(
    (codexCatalog.models ?? []).map((entry) => fireworksModelSlug(entry.slug)),
  );
  if (slugs.size === 0) {
    return [];
  }
  return pickerCatalog.filter((entry) => slugs.has(fireworksModelSlug(entry.id)));
}

export function codexCatalogContainsModel(catalog, modelId) {
  if (!catalog?.models?.length || !modelId) {
    return false;
  }
  // `nexus/auto` and `auto` both name the auto mix.
  const stored = codexModelRef(modelId);
  return catalog.models.some(
    (entry) => codexModelRef(entry.slug) === stored,
  );
}
