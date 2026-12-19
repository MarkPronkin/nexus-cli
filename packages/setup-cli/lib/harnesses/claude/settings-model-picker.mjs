import { isDeepStrictEqual } from "node:util";
import { CLAUDE_CODE_1M_SUFFIX, claudeCodeModelId, stripClaudeCodeContextSuffix } from "./code-context.mjs";
import {
  GEMINI_4_NEON_MODEL_ID,
  isAnthropicModelId,
  isAutoModelId,
  isClaudeModelAlias,
  isClaudeNativeModel,
  isFirerouterModel,
  isGemini4NeonModelId,
  normalizeModelId,
  shortFireworksModelRef,
} from "../../fireworks/model-id.mjs";
import {
  THIRD_PARTY_PICKER_DESCRIPTION,
  fireworksModelPickerDescription,
  fireworksModelPickerName,
} from "./picker-labels.mjs";

/** Marker on settings.modelPicker so `off` can remove Nexus rows only. */
const FIRECONNECT_MODEL_PICKER_MANAGED_KEY = "fireconnectManaged";
export const INVALID_MODEL_PICKER_MESSAGE =
  "Claude Code's modelPicker must be an object whose options are rows with a non-empty model string. "
  + "Nexus CLI did not change it.";

/**
 * @param {unknown} modelPicker
 * @returns {boolean}
 */
export function isFireconnectModelPicker(modelPicker) {
  return Boolean(
    modelPicker
    && typeof modelPicker === "object"
    && !Array.isArray(modelPicker)
    && modelPicker[FIRECONNECT_MODEL_PICKER_MANAGED_KEY] === true,
  );
}

/** Validate the picker before `on` appends Nexus rows to its options list. */
export function validateClaudeModelPicker(settings) {
  if (!Object.hasOwn(settings, "modelPicker")) {
    return;
  }
  const picker = settings.modelPicker;
  const valid = picker
    && typeof picker === "object"
    && !Array.isArray(picker)
    && (picker.options === undefined || (
      Array.isArray(picker.options)
      && picker.options.every((row) => (
        row
        && typeof row === "object"
        && !Array.isArray(row)
        && typeof row.model === "string"
        && row.model.trim()
      ))
    ));
  if (!valid) {
    throw new Error(INVALID_MODEL_PICKER_MESSAGE);
  }
}

/**
 * @param {string} modelId bare or full Fireworks slug
 * @returns {{ model: string, label: string, description: string }}
 */
function fireconnectModelPickerOption(modelId) {
  const tagged = shortFireworksModelRef(claudeCodeModelId(modelId));
  return {
    model: tagged,
    label: fireworksModelPickerName(modelId),
    description: fireworksModelPickerDescription(modelId),
  };
}

/**
 * Build Claude Code `modelPicker.options` for the registerable catalog.
 * @param {string[]} registerableIds bare slugs / router ids (in display order)
 * @returns {{ model: string, label: string, description: string }[]}
 */
export function buildFireconnectModelPickerOptions(registerableIds = []) {
  const seen = new Set();
  /** @type {{ model: string, label: string, description: string }[]} */
  const options = [];
  for (const id of registerableIds) {
    const normalized = typeof id === "string"
      ? shortFireworksModelRef(normalizeModelId(id))
      : "";
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    options.push(fireconnectModelPickerOption(normalized));
  }
  return options;
}

/** Canonical picker-row id: bare slug, `[1m]` stripped, full refs shortened. */
function pickerRowId(row) {
  return typeof row?.model === "string"
    ? shortFireworksModelRef(normalizeModelId(row.model))
    : "";
}

/** Claude's own rows: concrete `claude-*` ids and the tier aliases. */
function isClaudePickerRow(id) {
  return Boolean(id) && (isAnthropicModelId(id) || isClaudeModelAlias(id));
}

export function isClaudeNeonPickerModel(model) {
  return isGemini4NeonModelId(stripClaudeCodeContextSuffix(model));
}

function reconcileNeonPickerModel(settings, next, registerableIds, selectedPickerModel, refresh) {
  const saved = settings.modelPicker?.options?.filter((row) => isClaudeNeonPickerModel(row.model)) ?? [];
  const savedDefault = isClaudeNeonPickerModel(settings.model) ? settings.model : "";
  const explicit = isClaudeNeonPickerModel(selectedPickerModel);
  const catalogModel = registerableIds.some(isClaudeNeonPickerModel);
  if (!explicit && !catalogModel && !saved.length && !savedDefault) return next;

  const tagged = (id) => stripClaudeCodeContextSuffix(id) !== id;
  const bare = (id) => tagged(id) ? `${GEMINI_4_NEON_MODEL_ID}${CLAUDE_CODE_1M_SUFFIX}` : GEMINI_4_NEON_MODEL_ID;
  const savedRows = [];
  for (const row of saved) {
    const normalized = row.model === bare(row.model) ? row : { ...row, model: bare(row.model) };
    if (!savedRows.some((prior) => isDeepStrictEqual(prior, normalized))) savedRows.push(normalized);
  }
  const preserveRows = savedRows.length > 0 && (explicit
    ? !isFireconnectModelPicker(settings.modelPicker)
    : !refresh || savedRows.length > 1);
  const model = catalogModel
    ? claudeCodeModelId(GEMINI_4_NEON_MODEL_ID)
    : (explicit ? tagged(selectedPickerModel) : tagged(savedDefault) || savedRows.some((row) => tagged(row.model)))
      ? `${GEMINI_4_NEON_MODEL_ID}${CLAUDE_CODE_1M_SUFFIX}`
      : GEMINI_4_NEON_MODEL_ID;
  const options = next.modelPicker?.options ?? [];
  const first = options.findIndex((row) => isClaudeNeonPickerModel(row.model));
  const row = (catalogModel ? undefined : savedRows.find((row) => row.model === model) ?? savedRows[0] ?? options[first])
    ?? fireconnectModelPickerOption(GEMINI_4_NEON_MODEL_ID);
  const modelRow = row.model === model ? row : { ...row, model };
  const replacements = preserveRows
    ? savedRows : [modelRow];
  let rows;
  if (preserveRows) {
    const remaining = [...replacements];
    rows = options.flatMap((row) => {
      if (!isClaudeNeonPickerModel(row.model)) return [row];
      const index = remaining.findIndex((candidate) => isDeepStrictEqual(candidate, { ...row, model: bare(row.model) }));
      return index < 0 ? [] : remaining.splice(index, 1);
    });
    if (explicit && !rows.some((row) => row.model === model)) rows.push(modelRow);
  } else {
    rows = options.filter((row) => !isClaudeNeonPickerModel(row.model));
    rows.splice(first < 0 ? rows.length : first, 0, ...replacements);
  }
  const defaultModel = savedDefault && preserveRows && !explicit
    ? (savedRows.find((row) => row.model === bare(savedDefault)) ?? savedRows[0]).model
    : model;
  if (rows.length === options.length && rows.every((row, index) => row === options[index])
    && (!(savedDefault || explicit) || next.model === defaultModel)) return next;
  return {
    ...next,
    ...(savedDefault || explicit ? { model: defaultModel } : {}),
    modelPicker: { ...next.modelPicker, options: rows },
  };
}

/**
 * Merge Nexus rows into the picker. Model ids are canonicalized first, so
 * full, short, bare, and `[1m]` forms dedupe.
 *
 * Default (first connect, or a picker Nexus does not manage): preserve every
 * existing row and append only the missing Nexus rows, so a user-authored
 * picker is never rewritten.
 *
 * With `refresh` (a Fireworks-routed re-`on`, or the upgrade migration on a
 * managed picker) the contract is: `claude-*` rows are Claude's and are kept
 * verbatim; every other row is Nexus territory and is rebuilt from the
 * current serverless catalog — delisted rows are pruned, newly served rows
 * are added, and kept rows are re-rendered with fresh labels, pricing, and
 * context tags. Ids the caller passes as `protectedIds` (this run's
 * `--model`) survive the rebuild even though the catalog does not list
 * them; `firerouter/*` rows never do — FireRouter selections are retired,
 * so a refresh prunes them like any other delisted row.
 *
 * `catalogServed` says a fresh fetch returned a non-empty catalog, so a
 * refresh may prune even when that catalog holds only the `auto` mix.
 *
 * @param {Record<string, unknown>} settings
 * @param {string[]} registerableIds
 * @param {{ refresh?: boolean, protectedIds?: string[], catalogServed?: boolean, selectedPickerModel?: string }} [opts]
 * @returns {Record<string, unknown>}
 */
export function withFireconnectModelPicker(settings, registerableIds, { selectedPickerModel = "", ...opts } = {}) {
  const next = mergeFireconnectModelPicker(settings, registerableIds, opts);
  return reconcileNeonPickerModel(settings, next, registerableIds, selectedPickerModel, opts.refresh);
}

function mergeFireconnectModelPicker(settings, registerableIds, {
  refresh = false,
  protectedIds = [],
  catalogServed = false,
} = {}) {
  if (!Object.hasOwn(settings, "modelPicker")) {
    const options = buildFireconnectModelPickerOptions([
      ...registerableIds,
      ...protectedIds,
    ]);
    if (!options.length) {
      return settings;
    }
    return {
      ...settings,
      modelPicker: {
        [FIRECONNECT_MODEL_PICKER_MANAGED_KEY]: true,
        replaceBuiltInOptions: false,
        options,
      },
    };
  }
  validateClaudeModelPicker(settings);
  const existing = settings.modelPicker;
  const existingOptions = existing.options ?? [];

  if (!refresh) {
    const options = buildFireconnectModelPickerOptions([
      ...registerableIds,
      ...protectedIds,
    ]);
    if (!options.length) {
      return settings;
    }
    const present = new Set(existingOptions.map(pickerRowId).filter(Boolean));
    const missing = [];
    for (const row of options) {
      const id = pickerRowId(row);
      if (!id || present.has(id)) {
        continue;
      }
      present.add(id);
      missing.push(row);
    }
    if (!missing.length) {
      return settings;
    }
    return {
      ...settings,
      modelPicker: {
        ...existing,
        options: [...existingOptions, ...missing],
      },
    };
  }

  // A catalog with no served rows is never a reason to prune. Live callers
  // synthesize the `auto` row when the catalog is non-empty (and older ones
  // synthesized bare `firerouter`), so emptiness must be judged after
  // removing those gateway specials: an unreachable or vacant catalog
  // leaves the picker untouched. A freshly served catalog of only `auto`
  // is the account's real list, so `catalogServed` lets it prune.
  const hasServedCatalogRow = registerableIds.some((id) => {
    const normalized = typeof id === "string"
      ? shortFireworksModelRef(normalizeModelId(id))
      : "";
    return Boolean(normalized) && !isFirerouterModel(normalized) && !isAutoModelId(normalized);
  });
  if (!hasServedCatalogRow && !catalogServed) {
    return settings;
  }
  const keptClaudeRows = [];
  const keptIds = new Set();
  for (const row of existingOptions) {
    const id = pickerRowId(row);
    if (!id || keptIds.has(id)) {
      continue;
    }
    // A provider row Nexus wrote is rebuilt from the catalog like any managed
    // row, so it leaves once the account can no longer route it.
    if (isClaudePickerRow(id) && row?.description !== THIRD_PARTY_PICKER_DESCRIPTION) {
      keptIds.add(id);
      keptClaudeRows.push(row);
    }
  }
  const savedNeonRows = existingOptions.filter((row) => isClaudeNeonPickerModel(row.model));
  const extraIds = protectedIds
    .map((id) => (typeof id === "string"
      ? shortFireworksModelRef(normalizeModelId(id))
      : ""))
    // A concrete claude-* protection (this run's --model, the saved default)
    // is rendered like any other protected row; tier aliases and the native
    // sentinel name Claude's own rows and are never synthesized.
    .filter((id) => id && !isClaudeModelAlias(id) && !isClaudeNativeModel(id));
  const refreshed = buildFireconnectModelPickerOptions([
    ...registerableIds,
    ...extraIds,
  ]).filter((row) => !keptIds.has(pickerRowId(row)) && !(savedNeonRows.length && isClaudeNeonPickerModel(row.model)));
  if (!refreshed.length && !keptClaudeRows.length && !savedNeonRows.length) {
    return settings;
  }
  // Claude rows lead the picker, including a protected claude-* row rendered
  // for the first time — otherwise it would jump segments on the next refresh.
  const refreshedClaudeRows = refreshed.filter((row) => isClaudePickerRow(pickerRowId(row)));
  const refreshedFireworksRows = refreshed.filter((row) => !isClaudePickerRow(pickerRowId(row)));
  const options = [...keptClaudeRows, ...refreshedClaudeRows, ...refreshedFireworksRows, ...savedNeonRows];
  if (JSON.stringify(options) === JSON.stringify(existingOptions)) {
    return settings;
  }
  return {
    ...settings,
    modelPicker: {
      ...existing,
      options,
    },
  };
}

/**
 * @param {Record<string, unknown>} settings
 * @returns {{ settings: Record<string, unknown>, changed: boolean }}
 */
export function stripFireconnectModelPicker(settings) {
  if (!isFireconnectModelPicker(settings?.modelPicker)) {
    return { settings, changed: false };
  }
  const next = { ...settings };
  delete next.modelPicker;
  return { settings: next, changed: true };
}
