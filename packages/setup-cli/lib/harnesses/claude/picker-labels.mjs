import {
  SERVING_TIER_LABELS,
  appendLatestRouterSuffix,
  lookupModelSpec,
  resolveFireworksModelLabel,
} from "../../fireworks/model-specs.mjs";
import {
  formatAnthropicStylePerMtok,
  FIREWORKS_PRICING_DOCS_URL,
  lookupFireworksPricing,
} from "../../fireworks/pricing.mjs";
import { autoDisplayName, firerouterDisplayName, prettyModelName } from "../../fireworks/models.mjs";
import { stripViaFireworksSuffix } from "../../fireworks/label-suffix.mjs";
import { isAutoModelId, isFirerouterModelPattern } from "../../fireworks/model-id.mjs";
import { lookupCatalogEntryById } from "../../fireworks/serverless-catalog-cache.mjs";
import { isThirdPartyCatalogEntry } from "../../fireworks/third-party-models.mjs";
import { autoTagline, firerouterTagline } from "../../firerouter/core.mjs";

function thirdPartyEntry(modelId) {
  const entry = lookupCatalogEntryById(String(modelId ?? ""));
  return isThirdPartyCatalogEntry(entry) ? entry : null;
}

/**
 * Human-readable label for Fireworks models in Claude Code's subscription picker.
 * Prefer catalog/spec labels over raw slugs.
 * @param {string} modelId
 * @returns {string}
 */
export function fireworksModelPickerName(modelId) {
  if (isAutoModelId(modelId)) {
    return autoDisplayName(modelId);
  }
  // A firerouter compound pins its own targets (firerouter/astra, or
  // multi-member slugs like firerouter/claude-opus-5/kimi-k3), so it reads
  // through the canonical display helper shared with the statusline and other
  // harnesses — never the bare spec label, which would duplicate rows.
  if (isFirerouterModelPattern(modelId)) {
    return firerouterDisplayName(modelId);
  }
  const thirdParty = thirdPartyEntry(modelId);
  if (thirdParty) {
    return thirdParty.displayName;
  }
  const liveLabel = resolveFireworksModelLabel(modelId);
  if (liveLabel) {
    return stripViaFireworksSuffix(liveLabel);
  }
  const spec = lookupModelSpec(modelId);
  if (spec?.label) {
    return stripViaFireworksSuffix(appendLatestRouterSuffix(modelId, spec.label));
  }
  const pricing = lookupFireworksPricing(modelId);
  const label = pricing?.label ?? prettyModelName(modelId);
  return stripViaFireworksSuffix(appendLatestRouterSuffix(modelId, label));
}

export const THIRD_PARTY_PICKER_DESCRIPTION = "Provider model connected to your Fireworks account.";

/**
 * Claude /model subtitle: short blurb + Anthropic-style "$in/$out per Mtok" when known.
 * The row `label` carries the model name (like built-in Opus/Sonnet rows).
 */
export function fireworksModelPickerDescription(modelId) {
  if (isAutoModelId(modelId)) {
    return autoTagline(modelId);
  }
  if (isFirerouterModelPattern(modelId)) {
    return firerouterTagline(modelId);
  }
  if (thirdPartyEntry(modelId)) {
    return THIRD_PARTY_PICKER_DESCRIPTION;
  }
  const pricing = lookupFireworksPricing(modelId);
  const perMtok = formatAnthropicStylePerMtok(pricing);
  if (!perMtok) {
    return `Fireworks serverless. Rates: ${FIREWORKS_PRICING_DOCS_URL}`;
  }
  const tierLabel = SERVING_TIER_LABELS[pricing.tier];
  const tierNote = tierLabel ? ` · ${tierLabel} tier` : "";
  return `Fireworks serverless${tierNote} · ${perMtok}`;
}

/**
 * Human-readable name + pricing blurb for a Claude Code alias slot env prefix
 * (e.g. ANTHROPIC_DEFAULT_OPUS_MODEL -> ..._NAME / ..._DESCRIPTION).
 * @param {string} modelId
 * @param {string} envPrefix
 * @returns {Record<string, string>}
 */
export function fireworksModelDisplayFields(modelId, envPrefix) {
  const description = fireworksModelPickerDescription(modelId);
  return {
    [`${envPrefix}_NAME`]: fireworksModelPickerName(modelId),
    [`${envPrefix}_DESCRIPTION`]: description,
  };
}
