import {
  defaultMainModel,
  fullFireworksResourceId,
  normalizeModelId,
  shortFireworksModelRef,
  FIREWORKS_OPENAI_BASE_URL,
} from "../fireworks/model-id.mjs";
import { ALL_REASONING_EFFORTS } from "../fireworks/reasoning.mjs";
import { autoDisplayName, prettyModelName } from "../fireworks/models.mjs";
import { isAutoModelId, resolveFireworksCatalog } from "../fireworks/model-specs.mjs";

/**
 * Model selection shared by the two GitHub Copilot harnesses. `copilot-app`
 * (desktop, ~/.copilot/data.db) and `copilot-cli` (~/.copilot/providers.json)
 * share no config format, but offer the same Fireworks models with the same
 * capabilities.
 */

export const COPILOT_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;

/**
 * Reasoning-effort levels published for every registered model: the shared
 * vocabulary ({@link ALL_REASONING_EFFORTS}), not a per-model ladder. The
 * gateway accepts all four on every model Nexus registers, with `max` the
 * strongest. Narrow per model with `reasoningEffortNamesFor` from
 * `../fireworks/reasoning.mjs` only after probing, since that removes a level
 * the gateway would have accepted.
 *
 * Deliberately absent: `none` (the GLM models reject it outright — "GLM-5.3 is
 * a thinking-only model"), `xhigh` (accepted, but sits between `high` and
 * `max` with no distinct behaviour), and `minimal` (absent from Fireworks'
 * `reasoning_effort` enum entirely).
 */
const COPILOT_REASONING_EFFORTS = ALL_REASONING_EFFORTS;

/**
 * Default model id both harnesses register.
 * @returns {string}
 */
export function defaultCopilotModelId() {
  return fullFireworksResourceId(defaultMainModel());
}

/**
 * Resolve a user-supplied `--model` for `on`: normalize Fireworks refs,
 * falling back to the default.
 * @param {string | undefined} modelId
 * @returns {string}
 */
export function resolveCopilotModelId(modelId) {
  return normalizeModelId(modelId || defaultCopilotModelId());
}

/**
 * Describe each model once, from the serverless catalog, for whichever
 * harness is writing. Each consumer takes the fields its format supports:
 * the desktop schema has no vision column.
 *
 * @param {string[]} modelIds  short Fireworks refs
 * @returns {Array<{ id: string, displayName: string, maxPromptTokens: number|null, maxOutputTokens: number|null, vision: boolean }>}
 */
export function describeCopilotModels(modelIds) {
  return modelIds.map((id) => {
    const { limits } = resolveFireworksCatalog(id);
    return {
      id,
      displayName: isAutoModelId(id) ? autoDisplayName(id) : prettyModelName(id) || id,
      maxPromptTokens: limits?.contextWindow ?? null,
      maxOutputTokens: limits?.maxTokens ?? null,
      vision: Boolean(limits?.vision),
    };
  });
}

/** Dedupe + normalize a model list to short refs, dropping empties. */
export function copilotModelIds(ids) {
  return [...new Set(ids.map((id) => shortFireworksModelRef(id)).filter(Boolean))];
}

/**
 * Model rows for the desktop app's provider_models table: the shared
 * description plus the wire id and reasoning-effort menu the app schema
 * requires (without them the picker hides the context readout and the
 * effort control).
 *
 * @param {string[]} modelIds  short Fireworks refs
 */
export function describeCopilotAppModels(modelIds) {
  return describeCopilotModels(modelIds).map((model) => ({
    ...model,
    wireModel: model.id,
    supportedReasoningEfforts: JSON.stringify(COPILOT_REASONING_EFFORTS),
  }));
}
