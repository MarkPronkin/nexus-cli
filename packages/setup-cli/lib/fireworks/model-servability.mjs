import {
  isModelEnabledOnAccount,
  isModelIdValidationApplicable,
  modelNotAvailableMessage,
} from "./model-access.mjs";
import { loadServerlessCatalog } from "./models.mjs";

function unlistedModel(loaded, modelIds) {
  // Match the shortened ref, not its last segment. A last-segment hit would
  // admit `fireworks/kimi-k3` or `accounts/acme/models/kimi-k3` whenever the
  // public slug is listed.
  return modelIds.find((id) => !isModelEnabledOnAccount(id, loaded.catalog, loaded.accountModelIds ?? []));
}

/**
 * Load the serverless catalog for explicit model choices. When a fresh cache
 * doesn't list one of `modelIds`, ask the gateway once before answering: a
 * cache from an older release has no account list, and the account may have
 * enabled the model since. A failed refresh keeps the cached answer and adds
 * `refreshFailure`, the reason. Throws only when the first load does.
 * @param {string} apiKey
 * @param {string[]} modelIds
 * @param {{ bounded?: boolean }} [options]
 */
export async function loadServerlessCatalogFor(apiKey, modelIds, { bounded = false } = {}) {
  const loaded = await loadServerlessCatalog({ apiKey, bounded });
  const applicable = modelIds.filter(Boolean).filter(isModelIdValidationApplicable);
  if (loaded.source !== "cache" || !applicable.length || !unlistedModel(loaded, applicable)) {
    return loaded;
  }
  const failed = (reason) => ({ ...loaded, refreshFailure: reason || "Fireworks didn't return the model list." });
  return loadServerlessCatalog({ apiKey, refresh: true, bounded: true })
    .then((refreshed) => (refreshed.source === "network" ? refreshed : failed(refreshed.staleReason)))
    .catch((error) => failed(error?.message));
}

/**
 * Throw if any provided model id isn't a real Fireworks serverless model.
 *
 * Checks every applicable id against the account's enabled models: the coding
 * picker catalog plus the non-coding models the account can use. Validation
 * is skipped (no throw) when:
 *   - no id needs validating (all empty / firerouter / custom deployment), or
 *   - the catalog fetch fails (offline) — we can't verify, so we don't block.
 *
 * @param {string[]} modelIds
 * @param {{ apiKey: string }} opts
 * @returns {Promise<void>}
 */
export async function assertRequestedModelsServable(modelIds, { apiKey } = {}) {
  const applicable = modelIds.filter(Boolean).filter(isModelIdValidationApplicable);
  if (applicable.length === 0) return;
  let loaded;
  try {
    loaded = await loadServerlessCatalogFor(apiKey, applicable);
  } catch {
    return; // offline / fetch failed — can't verify, don't block
  }
  const accountModelIds = loaded.accountModelIds ?? [];
  if (!Array.isArray(loaded.catalog) || (loaded.catalog.length === 0 && accountModelIds.length === 0)) return;
  const rejected = unlistedModel(loaded, applicable);
  if (rejected) {
    // The cached list may predate the account enabling it: say the check was partial.
    const refresh = loaded.refreshFailure ? ` Nexus couldn't refresh the model list: ${loaded.refreshFailure}` : "";
    throw new Error(`${modelNotAvailableMessage(rejected)}${refresh}`);
  }
}

/** Single-id convenience wrapper around {@link assertRequestedModelsServable}. */
export function assertRequestedModelServable(modelId, opts) {
  return assertRequestedModelsServable([modelId], opts);
}
