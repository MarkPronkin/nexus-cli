/**
 * Canonical pricing for Claude Code usage records.
 *
 * Both transcript reports/statusline and the demo runner call this module.
 * A rate lookup either produces a real provider rate or no cost (`null`); there
 * is deliberately no reference-price fallback.
 */

import { canonicalGoogleModelId, isOpenAiPricedModelId, providerListPricing } from "../../../demo/list-pricing.mjs";
import {
  isAnthropicModelId,
  isClaudeModelAlias,
  shortFireworksModelRef,
} from "../../../fireworks/model-id.mjs";
import {
  lookupFireworksPricing,
  standardPricingForUltrafast,
  ultrafastPricedAtStandard,
} from "../../../fireworks/pricing.mjs";
import { canonicalSpecShortId, foldModelVersion } from "../../../fireworks/model-specs.mjs";
import { hasControlChars } from "../../../ui/sanitize.mjs";
import { stripClaudeCodeContextSuffix } from "../code-context.mjs";

const WEB_SEARCH_PER_1K = 10;
const US_INFERENCE_GEO_MULTIPLIER = 1.1;
const BATCH_DISCOUNT = 0.5;

export function shouldUseStandardUltrafastPrice(tier, proPricing, served, requested, requestedTier) {
  return tier === "ultrafast" && proPricing && requested !== "" && requested !== served && requestedTier !== "ultrafast";
}

export function transcriptRequestedModel(value) {
  if (typeof value !== "string" || hasControlChars(value)) return undefined;
  const model = stripClaudeCodeContextSuffix(value.trim());
  return model && model !== "?" ? model : undefined;
}

function fireworksPriceFor(model, requestedModel) {
  const pricing = lookupFireworksPricing(model);
  if (!pricing) return null;
  const proPricing = pricing.tier === "ultrafast" && ultrafastPricedAtStandard();
  const request = transcriptRequestedModel(requestedModel);
  const requested = foldModelVersion(canonicalSpecShortId(request));
  const requestedPricing = proPricing && request ? (lookupFireworksPricing(request) ?? lookupFireworksPricing(requested)) : null;
  const requestedTier = requestedPricing?.tier === "ultrafast"
    || (proPricing && request && /-ultrafast(?:-us)?(?:-latest)?$/.test(requested))
    ? "ultrafast"
    : requestedPricing?.tier;
  const served = foldModelVersion(canonicalSpecShortId(model));
  const standard = shouldUseStandardUltrafastPrice(pricing.tier, proPricing, served, requested, requestedTier)
    ? standardPricingForUltrafast(model) : null;
  const rates = standard ?? pricing;
  return {
    inputPerMillion: rates.input,
    cacheWrite5mPerMillion: 0,
    cacheWrite1hPerMillion: 0,
    cacheReadPerMillion: rates.cachedInput,
    outputPerMillion: rates.output,
    label: pricing.label,
    source: pricing.source,
    estimated: false,
  };
}

// Only exact list rates may price measured usage.
function listPriceFor(provider, model, extra = {}) {
  const rate = providerListPricing({ provider, modelId: model, ...extra });
  if (!rate || rate.tier === "subscription" || rate.estimated) {
    return null;
  }
  return {
    inputPerMillion: rate.inputPerMillion,
    cacheWrite5mPerMillion: rate.cacheWrite5mPerMillion,
    cacheWrite1hPerMillion: rate.cacheWrite1hPerMillion,
    cacheReadPerMillion: rate.cacheReadPerMillion,
    outputPerMillion: rate.outputPerMillion,
    label: rate.label,
    source: rate.source,
    estimated: rate.estimated,
  };
}

function anthropicPriceFor(model, usage) {
  return listPriceFor("anthropic", model, { speed: usage.speed });
}

/** Total input tokens on a usage payload — what the OpenAI/Google length tiers key off. */
function totalInputTokens(usage = {}) {
  const cacheCreation = usage.cache_creation && typeof usage.cache_creation === "object"
    ? usage.cache_creation
    : null;
  const cacheWrite5m = cacheCreation
    ? numberValue(cacheCreation.ephemeral_5m_input_tokens)
    : numberValue(usage.cache_creation_input_tokens);
  const cacheWrite1h = cacheCreation ? numberValue(cacheCreation.ephemeral_1h_input_tokens) : 0;
  return numberValue(usage.input_tokens)
    + numberValue(usage.cache_read_input_tokens)
    + cacheWrite5m
    + cacheWrite1h;
}

function tieredListPriceFor(provider, model, usage) {
  return listPriceFor(provider, model, { inputTokens: totalInputTokens(usage) });
}

// Classify the model first: providerListPricing can return a reference rate for unknown IDs.
function priceFor(model, usage, requestedModel) {
  const fireworksPrice = fireworksPriceFor(model, requestedModel);
  if (fireworksPrice) {
    return { ...fireworksPrice, fireworks: true };
  }
  if (isAnthropicModelId(model) || isClaudeModelAlias(model)) {
    const price = anthropicPriceFor(model, usage);
    return price ? { ...price, fireworks: false } : null;
  }
  if (isOpenAiPricedModelId(model)) {
    const price = tieredListPriceFor("openai", model, usage);
    return price ? { ...price, fireworks: false } : null;
  }
  // A published list rate, not a Fireworks one: `listEstimate` adds the `~`.
  if (canonicalGoogleModelId(model)) {
    const price = tieredListPriceFor("google", model, usage);
    return price ? { ...price, fireworks: false, listEstimate: true } : null;
  }
  return null;
}

export function numberValue(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Price one Claude Code usage record from real Fireworks serverless or
 * Anthropic/OpenAI/Google list rates.
 *
 * Unknown rates preserve usage but return `cost: null`, never a reference
 * guess; `listEstimate` marks a Google list-rate estimate.
 *
 * @param {string} model
 * @param {object} usage
 */
export function computeClaudeUsageCost(model, usage = {}, requestedModel) {
  const price = priceFor(model, usage, requestedModel);
  const input = numberValue(usage.input_tokens);
  const cacheRead = numberValue(usage.cache_read_input_tokens);
  const output = numberValue(usage.output_tokens);
  const cacheCreation = usage.cache_creation && typeof usage.cache_creation === "object"
    ? usage.cache_creation
    : null;
  const cacheWrite5m = cacheCreation
    ? numberValue(cacheCreation.ephemeral_5m_input_tokens)
    : numberValue(usage.cache_creation_input_tokens);
  const cacheWrite1h = cacheCreation ? numberValue(cacheCreation.ephemeral_1h_input_tokens) : 0;
  const webSearches = numberValue(usage.server_tool_use?.web_search_requests);

  if (!price) {
    return {
      model,
      displayModel: shortFireworksModelRef(model),
      fireworks: false,
      priced: false,
      input,
      cacheWrite5m,
      cacheWrite1h,
      cacheRead,
      output,
      webSearches,
      cost: null,
      estimated: false,
      listEstimate: false,
      rates: null,
    };
  }

  let tokenCost = (
    input * price.inputPerMillion
    + cacheWrite5m * price.cacheWrite5mPerMillion
    + cacheWrite1h * price.cacheWrite1hPerMillion
    + cacheRead * price.cacheReadPerMillion
    + output * price.outputPerMillion
  ) / 1_000_000;

  // Anthropic's US-residency, batch and web-search terms are not in a Google row.
  const anthropicTerms = price.listEstimate !== true;
  if (anthropicTerms && usage.inference_geo === "us") {
    tokenCost *= US_INFERENCE_GEO_MULTIPLIER;
  }
  if (anthropicTerms && usage.service_tier === "batch") {
    tokenCost *= BATCH_DISCOUNT;
  }

  return {
    model,
    displayModel: shortFireworksModelRef(model),
    fireworks: price.fireworks,
    priced: true,
    input,
    cacheWrite5m,
    cacheWrite1h,
    cacheRead,
    output,
    webSearches,
    cost: tokenCost + (anthropicTerms ? (webSearches / 1000) * WEB_SEARCH_PER_1K : 0),
    estimated: price.estimated,
    listEstimate: price.listEstimate === true,
    rates: {
      inputPerMillion: price.inputPerMillion,
      cacheWrite5mPerMillion: price.cacheWrite5mPerMillion,
      cacheWrite1hPerMillion: price.cacheWrite1hPerMillion,
      cacheReadPerMillion: price.cacheReadPerMillion,
      outputPerMillion: price.outputPerMillion,
      webSearchPer1k: anthropicTerms ? WEB_SEARCH_PER_1K : 0,
      label: price.label,
      source: price.source,
      estimated: price.estimated,
      listEstimate: price.listEstimate === true,
    },
  };
}
