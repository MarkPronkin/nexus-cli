import { readPrivateFileIfExists, withValidatedPrivateFile, writePrivateFileAtomic } from "../../io/private-files.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  AZURE_API_KEY_ENV_REF,
  AZURE_OPENAI_COMPATIBLE_NPM,
  AZURE_PROVIDER_LABEL,
  DEFAULT_AZURE_MODEL,
  effectiveAzureApiKey,
  lookupAzureFoundryModelLimits,
  normalizeAzureBaseUrl,
} from "../../fireworks/azure-core.mjs";
import {
  AUTO_MODEL_ID,
  defaultMainModel,
  canonicalAutoModelId,
  dropRetiredModelId,
  fireworksModelSlug,
  fullFireworksResourceId,
  isAutoModelId,
  isAutoInstantModelId,
  isFirerouterModelPattern,
  isGemini4NeonModelId,
  isRetiredModelId,
  isThirdPartyModelId,
  normalizeModelId,
  NEXUS_AUTO_MODEL_ID,
  shortFireworksModelRef,
  FIREWORKS_OPENAI_BASE_URL,
} from "../../fireworks/model-id.mjs";
import { hasModelReasoningLevels, reasoningConfigFor } from "../../fireworks/reasoning.mjs";
import { resolveManagedDisplayName } from "../../fireworks/model-display.mjs";
import { planModelList } from "../../harness/catalog-refresh.mjs";
import { resolveFireworksCatalog } from "../../fireworks/model-specs.mjs";
import { lookupFireworksPricing } from "../../fireworks/pricing.mjs";
import {
  assumedModelsDevListed,
  hasRichFireworksLimits,
  opencodeModalitiesField,
} from "./catalog-policy.mjs";
import {
  modelsDevRegistryStatus,
  refreshModelsDevFireworksRegistry,
} from "../../fireworks/models-dev-registry.mjs";
import { lookupCachedContextLength } from "../../fireworks/serverless-catalog-cache.mjs";
import { readJsonIfExists, writeJson } from "../../io/json.mjs";
import { readRawSnapshotIfExists, writeRawSnapshot } from "../../io/raw-snapshot.mjs";
import { ANTHROPIC_BYOK_HEADER, NEXUS_PROVIDERS_HEADER, OPENAI_BYOK_HEADER, RETIRED_ROUTING_PREFERENCE_HEADER, omitHeaders } from "../../firerouter/core.mjs";
import {
  isFireworksShapedKey,
  MISSING_FIREWORKS_API_KEY_MESSAGE,
} from "../../keys/key-type.mjs";
import { AUTO_PROVIDER_KEY_HEADERS } from "../../config/auto-providers.mjs";
import { isHarnessEnabled, providerKeyFingerprint, readGlobalConfig } from "../../config/global-config.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { hasFireconnectAttributionHeader, mergeFireconnectTelemetryHeaders } from "../../telemetry/request-headers.mjs";
import { dropOpencodeProvider, isMirroredOpencodeV2Provider, mirrorOpencodeV2Providers, opencodeV1RoutedModelMetadata } from "./providers-v2.mjs";
import { installOpencodePlugin, removeOpencodePlugin } from "./nexus-plugin.mjs";
import {
  FIREWORKS_PROVIDER_ID,
  FIREWORKS_PROVIDER_IDS,
  LEGACY_FIREWORKS_PROVIDER_IDS,
  NATIVE_FIREWORKS_PROVIDER_ID,
  readConfigFile,
  remapRetiredFireworksProviderId,
} from "./nexus-plugin/ultrafast.mjs";
import { DATA_DIRNAME, LEGACY_DATA_DIRNAME } from "../../system/data-dir.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";

function validateOpencodeBackup(backup, configPath, backupPath) {
  if (!isPlainOpencodeObject(backup) || backup.snapshot === undefined) {
    return false;
  }
  // Refuse to restore a snapshot taken for a different config file.
  if (backup.configPath !== undefined) {
    if (typeof backup.configPath !== "string" || backup.configPath !== path.resolve(configPath)) {
      throw new Error(
        `Backup at ${backupPath} was taken for ${backup.configPath}, not ${configPath}; refusing to restore.`,
      );
    }
  }
  if (!isPlainOpencodeObject(backup.snapshot) || typeof backup.snapshot.existed !== "boolean") {
    throw new Error(`Backup at ${backupPath} has an invalid snapshot; refusing to restore.`);
  }
  if (backup.snapshot.existed && typeof backup.snapshot.raw !== "string") {
    throw new Error(`Backup at ${backupPath} has an invalid snapshot payload; refusing to restore.`);
  }
  return true;
}

/**
 * Restore a raw config snapshot from a backup (or delete the config when the
 * snapshot recorded that it didn't exist), then remove the backup. Returns true
 * when it restored, false when the backup carried no snapshot.
 * @param {{ configPath: string, backupPath: string, backup: { snapshot?: import("../../io/raw-snapshot.mjs").RawSnapshot, configPath?: string }, root?: string }} args
 */
export async function restoreOpencodeSnapshot({ configPath, backupPath, backup, root, home, unlinkFile = unlink }) {
  if (!validateOpencodeBackup(backup, configPath, backupPath)) {
    return false;
  }
  const location = root === undefined
    ? resolveOpencodeBackupLocation(path.dirname(backupPath), configPath, {
      filename: path.basename(backupPath),
      home,
    })
    : { backupPath, root };
  const previous = await readRawSnapshotIfExists(configPath);
  return withValidatedPrivateFile(location.backupPath, async ({ entryPath, content }) => {
    let validatedBackup;
    try {
      validatedBackup = JSON.parse(content);
    } catch {
      throw new Error(`${location.backupPath} is not valid JSON`);
    }
    if (!isPlainOpencodeObject(validatedBackup) || !validateOpencodeBackup(validatedBackup, configPath, location.backupPath)) {
      throw new Error(`${location.backupPath} is not a valid OpenCode backup`);
    }
    if (validatedBackup.snapshot.existed) {
      await writeRawSnapshot(configPath, validatedBackup.snapshot);
    } else {
      try {
        await unlink(configPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    try {
      await unlinkFile(entryPath);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") {
        return true;
      }
      try {
        if (previous.existed) {
          await writeRawSnapshot(configPath, previous);
        } else {
          await unlink(configPath).catch((err) => { if (err.code !== "ENOENT") throw err; });
        }
      } catch {
        // Best-effort rollback of configPath if removing the backup failed.
      }
      throw error;
    }
  }, { root: location.root });
}

export const OPENCODE_CONFIG_RELATIVE_PATH = ".config/opencode/opencode.json";
/** The largest OpenCode config Nexus reads for status or key cleanup. */
export const OPENCODE_CONFIG_MAX_BYTES = 16 * 1024 * 1024;
export const OPENCODE_DATA_RELATIVE_DIR = ".nexus/opencode";
export const OPENCODE_API_KEY_ENV_REF = "{env:FIREWORKS_API_KEY}";
export const OPENCODE_FIREWORKS_PROVIDER_ID = FIREWORKS_PROVIDER_ID;
export const OPENCODE_NATIVE_FIREWORKS_PROVIDER_ID = NATIVE_FIREWORKS_PROVIDER_ID;
export const OPENCODE_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
const OPENCODE_FIREWORKS_NPM = "@ai-sdk/openai-compatible";
export const OPENCODE_AZURE_PROVIDER_ID = "fireworks-azure";

/**
 * Every opencode.json write goes through here so a v2 `providers` map can
 * never drift from the managed `provider` entries.
 * @param {string} configPath
 * @param {Record<string, any>} config
 * @param {{ mode?: number, providerIds?: string[] }} [opts]
 */
export async function writeOpencodeConfig(configPath, config, { mode, providerIds = [] } = {}) {
  const next = mirrorOpencodeV2Providers(config, providerIds);
  await writeJson(configPath, next, { mode });
  return next;
}

function isEmptyObject(value) {
  return typeof value === "object" && value !== null && Object.keys(value).length === 0;
}

function dropOwnedOpencodeProvider(config, id) {
  const next = dropOpencodeProvider(config, id);
  return isMirroredOpencodeV2Provider(config, id) || next === config
    ? next
    : { ...next, providers: config.providers };
}

function scrubRetainedLegacyOpencodeProvider(config, original, id) {
  const entry = config.providers?.[id];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return config;
  const legacyKey = original.provider[id].options?.apiKey;
  const { apiKey, ...settings } = entry.settings ?? {};
  const attribution = Object.entries(entry.headers ?? {})
    .filter(([name, value]) => hasFireconnectAttributionHeader({ [name]: value }))
    .map(([name]) => name);
  const headers = omitHeaders(entry.headers, attribution);
  const hasNexusKey = typeof legacyKey === "string" && apiKey === legacyKey;
  if (!hasNexusKey && !headers) return config;
  return {
    ...config,
    providers: {
      ...config.providers,
      [id]: { ...entry, ...(hasNexusKey ? { settings } : {}), ...(headers ? { headers } : {}) },
    },
  };
}

/**
 * Whether Nexus should write a provider.models entry for this model.
 * Anything models.dev already lists is in OpenCode's picker under its full id,
 * so an override would only add a duplicate row. Otherwise FireRouter,
 * `auto` / `auto-*`, `-latest` router aliases, and catalog models need
 * overrides (display name, modalities, limits).
 * @param {string} modelId
 */
export function opencodeNeedsProviderModelOverride(modelId) {
  if (!modelId || typeof modelId !== "string") {
    return false;
  }
  if (isGemini4NeonModelId(modelId)) {
    return true;
  }
  const canonical = fullFireworksResourceId(modelId);
  const registryStatus = modelsDevRegistryStatus(canonical);
  if (registryStatus === "present") {
    return false;
  }
  if (isFirerouterModelPattern(modelId) || isAutoModelId(modelId)) {
    return true;
  }
  const slug = fireworksModelSlug(normalizeModelId(modelId));
  if (slug.endsWith("-latest") || slug.endsWith("-fast-latest")) {
    return true;
  }

  if (!canonical.startsWith("accounts/fireworks/")) {
    return false;
  }

  const limits = resolveFireworksCatalog(modelId).limits;
  if (!hasRichFireworksLimits(limits)) {
    return false;
  }

  if (registryStatus === "absent") {
    return true;
  }

  // Registry unavailable: override serverless-catalog models not assumed on models.dev.
  return Boolean(lookupCachedContextLength(canonical)) && !assumedModelsDevListed(modelId);
}

function isModelsDevDuplicate(id) {
  const canonical = fullFireworksResourceId(id);
  return canonical !== id && !isGemini4NeonModelId(id) && modelsDevRegistryStatus(canonical) === "present";
}

/**
 * Drop short-key rows (written by earlier releases) for models OpenCode now
 * lists from models.dev under their full id; they show up twice in `/models`.
 * @param {Record<string, unknown>} models
 */
export function withoutModelsDevDuplicates(models) {
  return Object.fromEntries(Object.entries(models).filter(([id]) => !isModelsDevDuplicate(id)));
}

/**
 * Model ref written to `config.model` for OpenCode. Router aliases and
 * FireRouter use short gateway slugs; models in models.dev keep their full
 * accounts/fireworks/... ids even though Nexus registers its own row.
 * @param {string} modelId
 * @returns {string}
 */
export function opencodeConfigModelRef(modelId) {
  if (isGemini4NeonModelId(modelId)) return shortFireworksModelRef(modelId).toLowerCase();
  const stored = shortFireworksModelRef(normalizeModelId(modelId));
  if (opencodeNeedsProviderModelOverride(stored)) {
    return stored;
  }
  return fullFireworksResourceId(modelId);
}

export function effectiveOpencodeApiKey(storedKey) {
  if (!storedKey) {
    return "";
  }
  return storedKey === OPENCODE_API_KEY_ENV_REF
    ? "" // env is not a credential source
    : storedKey;
}

export function opencodeConfigPath(home, configPath) {
  if (configPath) {
    return configPath;
  }
  return path.join(home, OPENCODE_CONFIG_RELATIVE_PATH);
}

export function opencodeDataDir(home, dataDir) {
  if (dataDir) {
    return dataDir;
  }
  return path.join(home, OPENCODE_DATA_RELATIVE_DIR);
}

// Backups are keyed by the config file they snapshot, so enabling Fireworks on
// two different opencode.json paths (e.g. via --config-path) can never restore
// one file's content onto the other.
export function opencodeBackupPath(dataDir, configPath) {
  const key = createHash("sha256").update(path.resolve(configPath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `config-backup.${key}.json`);
}

function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isLegacyDataDirCompatibilityLink(legacyRoot, nexusRoot, platform = process.platform) {
  try {
    return lstatSync(legacyRoot).isSymbolicLink()
      && samePath(path.resolve(path.dirname(legacyRoot), readlinkSync(legacyRoot)), path.resolve(nexusRoot), platform);
  } catch {
    return false;
  }
}

export function resolveOpencodeBackupLocation(dataDir, configPath, opts = {}) {
  const { filename, home, platform = process.platform } = typeof opts === "string"
    ? { filename: opts }
    : opts;
  const resolved = path.resolve(dataDir);
  const selectedHome = path.resolve(home || homeFromDataDir(resolved, platform) || process.env.HOME || os.homedir());
  const nexusRoot = path.join(selectedHome, DATA_DIRNAME);
  const legacyRoot = path.join(selectedHome, LEGACY_DATA_DIRNAME);
  const defaultOpencodeDir = path.join(nexusRoot, "opencode");
  const legacyOpencodeDir = path.join(legacyRoot, "opencode");
  let targetDir = resolved;
  let root = resolved;
  if (samePath(resolved, defaultOpencodeDir, platform)) {
    if (platform === "win32" && isLegacyDataDirCompatibilityLink(nexusRoot, legacyRoot, platform)) {
      targetDir = legacyOpencodeDir;
      root = legacyRoot;
    } else {
      root = nexusRoot;
    }
  } else if (samePath(resolved, legacyOpencodeDir, platform)) {
    if (isLegacyDataDirCompatibilityLink(legacyRoot, nexusRoot, platform)) {
      targetDir = defaultOpencodeDir;
      root = nexusRoot;
    } else {
      root = legacyRoot;
    }
  }
  const backupPath = filename
    ? path.join(targetDir, filename)
    : opencodeBackupPath(targetDir, configPath);
  return { backupPath, root };
}

export function readOpencodeBackupIfExists(dataDir, configPath, { home, location } = {}) {
  const { backupPath, root } = location ?? resolveOpencodeBackupLocation(dataDir, configPath, { home });
  const raw = readPrivateFileIfExists(backupPath, { root });
  if (raw === null) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${backupPath} is not valid JSON`);
  }
  if (!isPlainOpencodeObject(parsed)) {
    throw new Error(`${backupPath} is not a valid OpenCode backup`);
  }
  return parsed;
}

// Raw-text snapshot (not parsed JSON) so `off` can restore the user's file
// byte-for-byte, preserving their formatting and key order.
export async function readRawIfExists(filePath) {
  try {
    return { existed: true, raw: await readFile(filePath, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { existed: false, raw: "" };
    }
    throw error;
  }
}

export function opencodeCurrentModelId(config) {
  const modelRef = typeof config.model === "string" ? config.model : "";
  const azurePrefix = `${OPENCODE_AZURE_PROVIDER_ID}/`;
  if (modelRef.startsWith(azurePrefix)) {
    return modelRef.slice(azurePrefix.length);
  }
  const id = opencodeFireworksModelProviderId(config);
  return id ? shortFireworksModelRef(modelRef.slice(id.length + 1)) : null;
}

export function opencodeFireworksModelProviderId(config) {
  return FIREWORKS_PROVIDER_IDS.find((id) => config.model?.startsWith?.(`${id}/`));
}

export function opencodeConfiguredFireworksProviderId(config) {
  return remapRetiredFireworksProviderId(config, opencodeFireworksModelProviderId(config));
}

export function opencodeProviderStatus(config) {
  const azurePrefix = `${OPENCODE_AZURE_PROVIDER_ID}/`;
  const hasAzure = Boolean(config.provider?.[OPENCODE_AZURE_PROVIDER_ID]);
  const model = typeof config.model === "string" ? config.model : "";
  const azureModel = model.startsWith(azurePrefix);
  if (hasAzure && azureModel) {
    return "azure";
  }
  const fireworksId = opencodeConfiguredFireworksProviderId(config);
  if (fireworksId && config.provider?.[fireworksId]) {
    return "fireworks";
  }
  if (hasAzure || azureModel || fireworksId || FIREWORKS_PROVIDER_IDS.some((id) => config.provider?.[id])) {
    return "custom";
  }
  return "default";
}

/**
 * Whether the routing in this opencode.json was written by Nexus, as opposed
 * to the user's own native OpenCode Fireworks provider. `nexus-fireworks` and
 * `fireworks-azure` are Nexus-only ids. On `fireworks-ai` (and retired `fireworks`),
 * every Nexus `on` since the CLI started sending attribution stamps its own
 * `HTTP-Referer` value, which a hand-written provider does not carry.
 *
 * The v2 `providers[id]` entry must also still be the mirror Nexus writes
 * for `provider[id]`. OpenCode v2 prefers `providers[id]`, so a v2 entry the
 * user edited after Nexus wrote the v1 entry is the provider in effect and
 * is theirs: the config counts as user-authored and gets snapshotted, so
 * `off` can put the edit back.
 * @param {Record<string, any>} config
 */
export function isNexusOwnedOpencodeRouting(config) {
  const status = opencodeProviderStatus(config);
  if (status === "azure") {
    return isMirroredOpencodeV2Provider(config, OPENCODE_AZURE_PROVIDER_ID);
  }
  if (status !== "fireworks") {
    return false;
  }
  const id = opencodeConfiguredFireworksProviderId(config);
  return nexusOpencodeProviderIds(config).includes(id) && isMirroredOpencodeV2Provider(config, id);
}

/**
 * Whether opencode.json holds a provider entry Nexus wrote: `nexus-fireworks`,
 * `fireworks-azure`, or a `fireworks-ai` / retired `fireworks` entry carrying
 * this CLI's attribution header. A Fireworks provider the user set up by hand
 * has neither, so `off` and `uninstall` leave it alone.
 * @param {Record<string, any>} config
 */
export function hasNexusOpencodeProvider(config) {
  return nexusOpencodeProviderIds(config).length > 0;
}

/**
 * The provider ids in opencode.json whose entries Nexus wrote (see
 * hasNexusOpencodeProvider). With no backup, `off` removes only these, so a
 * hand-made `fireworks-ai` entry beside a Nexus `fireworks-azure` one stays.
 * @param {Record<string, any>} config
 * @returns {string[]}
 */
function nexusOpencodeProviderIds(config) {
  const ids = [OPENCODE_AZURE_PROVIDER_ID, OPENCODE_FIREWORKS_PROVIDER_ID].filter((id) => config.provider?.[id]);
  return ids.concat(LEGACY_FIREWORKS_PROVIDER_IDS.filter(
    (id) => hasFireconnectAttributionHeader(config.provider?.[id]?.options?.headers),
  ));
}

export function opencodeWritableFireworksProviderId(config) {
  const id = opencodeConfiguredFireworksProviderId(config);
  return id && isNexusOwnedOpencodeRouting(config) ? id : undefined;
}

export function hasEditedLegacyOpencodeRoute(config) {
  const id = opencodeConfiguredFireworksProviderId(config);
  return LEGACY_FIREWORKS_PROVIDER_IDS.includes(id)
    && nexusOpencodeProviderIds(config).includes(id)
    && !isMirroredOpencodeV2Provider(config, id);
}

function opencodeOwnedFireworksProviderId(config) {
  const selected = opencodeConfiguredFireworksProviderId(config);
  const owned = nexusOpencodeProviderIds(config);
  return owned.includes(selected) ? selected : owned.find((id) => id !== OPENCODE_AZURE_PROVIDER_ID);
}

function withOpencodeCredentials(config, id, apiKey) {
  const entry = config.provider[id];
  const provider = { ...entry, options: { ...entry.options, apiKey } };
  const next = { ...config, provider: { ...config.provider, [id]: provider } };
  const v2 = config.providers?.[id];
  if (v2 === undefined) return mirrorOpencodeV2Providers(next, [id]);
  if (!v2 || typeof v2 !== "object" || Array.isArray(v2)
      || (id !== OPENCODE_FIREWORKS_PROVIDER_ID && !hasFireconnectAttributionHeader(v2.headers))) return next;
  return { ...next, providers: { ...config.providers, [id]: { ...v2, settings: { ...v2.settings, apiKey } } } };
}

export function opencodeOffTouches(config, hasBackup, wasEnabled) {
  return wasEnabled || hasBackup || hasNexusOpencodeProvider(config);
}

/**
 * Whether `on` should snapshot the current opencode.json as the config `off`
 * restores. Unrouted configs are snapshotted unless a backup already exists
 * alongside an inactive Nexus provider. Routed ones are only
 * when nothing says Nexus put the routing there: no backup, no enabled flag
 * over a model on a provider entry Nexus wrote, and the routing is not Nexus-owned (the
 * user's own native Fireworks provider, or a v2 entry they edited). A
 * Nexus-routed config whose backup and enabled flag were lost is never
 * snapshotted, so `off` strips it instead of restoring it.
 * @param {{ config: Record<string, any>, hasBackup: boolean, wasGloballyEnabled: boolean }} args
 */
export function shouldSnapshotOpencodeConfig({ config, hasBackup, wasGloballyEnabled }) {
  if (hasBackup && hasNexusOpencodeProvider(config)) return false;
  const status = opencodeProviderStatus(config);
  if (status !== "fireworks" && status !== "azure") {
    return true;
  }
  if (hasBackup) {
    return false;
  }
  // The enabled flag can outlive the routing (e.g. `off` stopped after restoring
  // the file), so it blocks a snapshot only when the model runs on a provider
  // entry Nexus wrote, not on the user's own entry beside one.
  const ours = nexusOpencodeProviderIds(config);
  if (wasGloballyEnabled && ours.some((id) => config.model?.startsWith?.(`${id}/`))) {
    return false;
  }
  return !isNexusOwnedOpencodeRouting(config);
}

/**
 * @param {string} storedRef
 * @returns {"literal" | "env-reference" | "missing"}
 */
export function opencodeAuthKeyMode(storedRef) {
  if (!storedRef) {
    return "missing";
  }
  if (storedRef === OPENCODE_API_KEY_ENV_REF || storedRef === AZURE_API_KEY_ENV_REF) {
    return "env-reference";
  }
  return "literal";
}

/**
 * Build an OpenCode `provider.models` entry for a Fireworks model id.
 * Vision-capable models (including latest router aliases and FireRouter)
 * get image input modalities from the shared Fireworks model specs.
 * Latest router aliases are absent from models.dev, so limit.context/output
 * must be set explicitly or OpenCode falls back to ~128k.
 * @param {string} modelId
 * @returns {{ name: string, limit: { context: number, output: number }, modalities?: { input: string[] } }}
 */
export function buildOpencodeModelEntry(modelId) {
  const normalized = normalizeModelId(modelId);
  const { limits, input } = resolveFireworksCatalog(normalized);
  const pricing = lookupFireworksPricing(normalized);
  return {
    name: resolveManagedDisplayName(normalized),
    limit: {
      context: limits.contextWindow,
      output: limits.maxTokens,
    },
    ...(pricing
      ? {
          cost: {
            input: pricing.input,
            output: pricing.output,
            cache_read: pricing.cachedInput,
          },
        }
      : {}),
    ...(limits.vision ? { modalities: { input } } : {}),
  };
}

/** Auto picker key; resource paths are not gateway Auto model ids. */
export function opencodeAutoModelKey(modelId) {
  return typeof modelId === "string"
    ? canonicalAutoModelId(withoutOpencodeFireworksPrefix(modelId))
    : "";
}

function isModelObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A `variants` value OpenCode loads: object variants, `disabled` boolean when set. */
function isVariantMap(value) {
  return isModelObject(value) && Object.values(value).every((variant) => isModelObject(variant)
    && (variant.disabled === undefined || typeof variant.disabled === "boolean"));
}

/** A `reasoning_options` value OpenCode loads: effort, toggle and budget_tokens entries. */
function isReasoningOptions(value) {
  return Array.isArray(value) && value.every((option) => {
    if (!isModelObject(option)) return false;
    if (option.type === "effort") {
      return Array.isArray(option.values) && option.values.every((effort) => effort === null || typeof effort === "string");
    }
    if (option.type === "budget_tokens") {
      return ["min", "max"].every((key) => option[key] === undefined || Number.isFinite(option[key]));
    }
    return option.type === "toggle";
  });
}

/** Stricter than the shared helpers, which also accept other `auto-*` mixes. */
function isOpencodeAutoRow(modelId, entry) {
  return opencodeAutoModelKey(modelId) === AUTO_MODEL_ID
    && canonicalAutoModelId(entry?.id ?? AUTO_MODEL_ID) === AUTO_MODEL_ID;
}

/** A row-level `provider` OpenCode loads: an object whose `npm` and `api`, when set, are strings. */
function isRowProviderOverride(value) {
  return isModelObject(value) && ["npm", "api"].every((key) => value[key] === undefined || typeof value[key] === "string");
}

/** Bare slug for a picker key or full resource ref, without a provider prefix. */
function opencodeRowSlug(modelId) {
  return typeof modelId === "string"
    ? fireworksModelSlug(withoutOpencodeFireworksPrefix(modelId))
    : "";
}

/** Reasoning-table ladder for a picker key or model ref, if the table lists it. */
function opencodeReasoningLadder(modelId) {
  if (typeof modelId !== "string") return undefined;
  const ref = withoutOpencodeFireworksPrefix(modelId);
  if (!ref) return undefined;
  const candidates = [ref];
  if (!ref.includes("/")) candidates.push(`accounts/fireworks/models/${ref}`);
  candidates.push(fullFireworksResourceId(ref));
  for (const candidate of new Set(candidates)) {
    if (hasModelReasoningLevels(candidate)) {
      return reasoningConfigFor(candidate).levels;
    }
  }
  return undefined;
}

/** OpenCode's built-in openai-compatible effort ladder. */
const GENERIC_OPENCODE_EFFORTS = Object.freeze(["low", "medium", "high"]);

/**
 * Explicit `variants` map for a model whose reasoning-table ladder differs
 * from OpenCode's built-in low/medium/high (e.g. `max`, or Auto's `xhigh`).
 * Rows with the generic ladder stay flag-only, so OpenCode keeps building
 * the same three variants it does today.
 */
function opencodeReasoningVariants(modelId) {
  const levels = opencodeReasoningLadder(modelId);
  if (!Array.isArray(levels) || levels.length === 0) return undefined;
  const efforts = levels.map(({ effort }) => effort);
  if (efforts.length === GENERIC_OPENCODE_EFFORTS.length
      && efforts.every((effort, index) => effort === GENERIC_OPENCODE_EFFORTS[index])) {
    return undefined;
  }
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]));
}

/** Whether a picker key names canonical Auto or a reasoning-table model. */
function isReasoningRowKey(modelId) {
  if (opencodeAutoModelKey(modelId) === AUTO_MODEL_ID) return true;
  const slug = opencodeRowSlug(modelId);
  if (!slug || canonicalAutoModelId(slug) || isFirerouterModelPattern(modelId)) return false;
  return opencodeReasoningLadder(modelId) !== undefined;
}

/**
 * Whether an existing row is one the effort repair may mark: canonical Auto,
 * or a model Nexus's reasoning table lists. A row carrying its own `id` is a
 * remap or a user-authored copy, not the row Nexus wrote (Nexus rows never
 * set `id`); other `auto-*` mixes and FireRouter rows keep their behavior.
 * The two marking predicates differ by provenance, deliberately: repair
 * touches pre-existing rows of unknown origin, so it stays with the table;
 * {@link isAuthoredOpencodeReasoningRow} covers rows Nexus itself writes or
 * the user just selected through Nexus — and the shared reasoning layer
 * already grants every Nexus catalog model an effort ladder on the other
 * harnesses, so a Nexus-authored row carries the flag from the start.
 */
function isOpencodeReasoningRepairRow(modelId, entry) {
  if (isOpencodeAutoRow(modelId, entry)) return true;
  if (!isModelObject(entry) || entry.id !== undefined) return false;
  return isReasoningRowKey(modelId);
}

/**
 * Whether a row Nexus itself is writing (or the model being enabled) may be
 * marked: any catalog row Nexus authors for a model OpenCode's catalog does
 * not carry, not just the reasoning table's current entries, so a model
 * Nexus adds later gets effort controls without a code change here.
 */
function isAuthoredOpencodeReasoningRow(modelId, entry) {
  if (!isModelObject(entry)) return false;
  const slug = opencodeRowSlug(modelId);
  if (!slug || isFirerouterModelPattern(modelId)) return false;
  if (canonicalAutoModelId(slug)) return isOpencodeAutoRow(modelId, entry);
  return entry.id === undefined;
}

export function opencodeRowSdk(entry, providerNpm) {
  const rawNpm = entry.provider?.npm ?? providerNpm ?? "@ai-sdk/openai-compatible";
  return typeof rawNpm === "string"
    ? rawNpm.replace(/^aisdk:/, "").replace(/@[^@/]+$/, "")
    : rawNpm;
}

export function preservedOpencodeEffort(prior) {
  return {
    ...(typeof prior?.reasoning === "boolean" ? { reasoning: prior.reasoning } : {}),
    ...(isReasoningOptions(prior?.reasoning_options) ? { reasoning_options: prior.reasoning_options } : {}),
    ...(isVariantMap(prior?.variants) ? { variants: prior.variants } : {}),
  };
}

function markReasoning(modelId, entry, providerNpm, eligible) {
  if (!isModelObject(entry) || !eligible(modelId, entry)) return entry;
  if (entry.reasoning_options !== undefined || entry.variants !== undefined) return entry;
  // A non-true reasoning flag is the user's choice (off, or malformed); keep it.
  if (entry.reasoning !== undefined && entry.reasoning !== true) return entry;
  if (entry.provider !== undefined && !isRowProviderOverride(entry.provider)) return entry;
  // OpenCode takes the row's SDK from its own provider.npm, then the provider's
  // npm, then models.dev (openai-compatible for fireworks-ai). Other SDKs build
  // differently shaped effort variants, so their rows stay as written.
  // Normalize the spellings config can carry (`aisdk:` prefix, `@version`
  // suffix) before comparing, or a compatible row silently never flags.
  const npm = opencodeRowSdk(entry, providerNpm);
  if (npm !== "@ai-sdk/openai-compatible") return entry;
  const variants = opencodeReasoningVariants(modelId);
  // OpenCode's generic ladder for openai-compatible rows is low/medium/high;
  // write the model's full Nexus ladder (max, Auto's xhigh) when the table
  // lists it. An existing bare `reasoning: true` row (written by older Nexus
  // releases) is upgraded in place to the same ladder.
  if (entry.reasoning === true) {
    return variants ? { ...entry, variants } : entry;
  }
  return { ...entry, reasoning: true, ...(variants ? { variants } : {}) };
}

/**
 * Mark a reasoning row Nexus manages as a reasoning model: OpenCode 1.x
 * then offers its own effort variants and sends the one picked (2.x already
 * does), with no default effort. This covers canonical Auto and any model
 * Nexus adds that OpenCode's catalog does not list — those rows exist only
 * because Nexus wrote them, and without the flag 1.x silently drops the
 * selected effort. Models in the shared reasoning table also get their full
 * effort ladder as `variants` (including `max` and Auto's `xhigh`) because
 * OpenCode's generic openai-compatible ladder stops at `high`. A row with
 * effort controls the user set (`reasoning: false`, `reasoning_options`,
 * `variants`, loadable or not) stays as written: the flag would change the
 * choices OpenCode builds from them.
 * @param {string} modelId
 * @param {unknown} entry
 * @param {unknown} [providerNpm] `npm` of the provider entry holding the row
 */
export function withOpencodeReasoningEffort(modelId, entry, providerNpm) {
  return markReasoning(modelId, entry, providerNpm, isOpencodeReasoningRepairRow);
}

/**
 * {@link withOpencodeReasoningEffort} for a row Nexus is authoring now (or
 * the row of the model being enabled): not limited to the reasoning table,
 * so newly added catalog-missing models are covered as soon as Nexus writes
 * their row.
 * @param {string} modelId
 * @param {unknown} entry
 * @param {unknown} [providerNpm] `npm` of the provider entry holding the row
 */
export function withAuthoredOpencodeReasoningEffort(modelId, entry, providerNpm) {
  return markReasoning(modelId, entry, providerNpm, isAuthoredOpencodeReasoningRow);
}

/**
 * Build an OpenCode `provider.models` entry for a Microsoft Foundry deployment.
 * Foundry deployment names (FW-GLM-5.2, etc.) are absent from models.dev, so
 * limit.context/output must be set from the mapped Fireworks model specs.
 * @param {string} deploymentName
 * @returns {{ name: string, limit: { context: number, output: number }, modalities?: { input: string[] } }}
 */
function buildOpencodeAzureModelEntry(deploymentName) {
  const limits = lookupAzureFoundryModelLimits(deploymentName);
  const entry = {
    name: deploymentName,
    limit: {
      context: limits.contextWindow,
      output: limits.maxTokens,
    },
  };
  const modalities = opencodeModalitiesField(limits);
  if (modalities) {
    entry.modalities = modalities;
  }
  return entry;
}

/** Canonical `provider.models` key — collapses full resource ids and legacy prefixed refs. */
export function opencodeProviderModelKey(modelId) {
  const stored = withoutOpencodeFireworksPrefix(shortFireworksModelRef(normalizeModelId(modelId)));
  // Path-shaped gateway IDs (firerouter/...) must match config.model after the
  // provider prefix; last-segment collapse would orphan the override.
  if (stored.includes("/") && !stored.startsWith("accounts/")) {
    return stored;
  }
  return fireworksModelSlug(stored);
}

function withoutOpencodeFireworksPrefix(ref) {
  const id = FIREWORKS_PROVIDER_IDS.find((id) => ref.toLowerCase().startsWith(`${id}/`));
  return id ? ref.slice(id.length + 1) : ref;
}

function opencodeNeonKey(ref) {
  const bare = normalizeModelId(withoutOpencodeFireworksPrefix(ref));
  return isGemini4NeonModelId(bare) ? opencodeConfigModelRef(bare) : undefined;
}

function opencodeAutoRouteId(wireId) {
  if (typeof wireId === "string" && wireId.trim().toLowerCase() === NEXUS_AUTO_MODEL_ID) return canonicalAutoModelId("auto");
  const routerSlug = typeof wireId === "string" && /^accounts\/fireworks\/routers\/([^/]+)$/i.exec(wireId)?.[1];
  return canonicalAutoModelId(routerSlug || wireId);
}

function homeFromDataDir(dataDir, platform = process.platform) {
  const base = path.basename(dataDir);
  const parentBase = path.basename(path.dirname(dataDir));
  const normalize = (value) => (platform === "win32" ? value.toLowerCase() : value);
  if (normalize(base) !== "opencode" || ![DATA_DIRNAME, LEGACY_DATA_DIRNAME].map(normalize).includes(normalize(parentBase))) {
    return "";
  }
  return path.dirname(path.dirname(dataDir));
}

export function withOpencodeResidencyOptions(options, residency) {
  return {
    ...options,
    baseURL: fireworksInferenceUrl(OPENCODE_FIREWORKS_BASE_URL, residency),
  };
}

// OpenCode reads a `<provider>/<model>` ref from more fields than `model`:
// `small_model`, and the `model` override of each agent, mode and command.
const OPENCODE_MODEL_OVERRIDE_SECTIONS = ["agent", "mode", "command"];

function isPlainOpencodeObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Apply `map` to every model ref in opencode.json except the top-level
 * `model`. `map` returns the ref to write, the same ref to keep it, or
 * undefined to remove it. Returns `config` itself when nothing changed.
 * @param {Record<string, any>} config
 * @param {(ref: string) => string | undefined} map
 */
function mapOpencodeModelOverrides(config, map) {
  let next = config;
  if (typeof config.small_model === "string") {
    const ref = map(config.small_model);
    if (ref !== config.small_model) {
      const { small_model: _old, ...rest } = next;
      next = ref === undefined ? rest : { ...next, small_model: ref };
    }
  }
  for (const section of OPENCODE_MODEL_OVERRIDE_SECTIONS) {
    const entries = config[section];
    if (!isPlainOpencodeObject(entries)) continue;
    let changed = false;
    const mapped = Object.fromEntries(Object.entries(entries).map(([name, entry]) => {
      if (!isPlainOpencodeObject(entry) || typeof entry.model !== "string") return [name, entry];
      const ref = map(entry.model);
      if (ref === entry.model) return [name, entry];
      changed = true;
      const { model: _old, ...rest } = entry;
      return [name, ref === undefined ? rest : { ...entry, model: ref }];
    }));
    if (changed) next = { ...next, [section]: mapped };
  }
  return next;
}

/**
 * The provider an override ref names, read the way OpenCode reads the
 * top-level model (see opencodeConfiguredFireworksProviderId): `fireworks/…`
 * with no `fireworks` entry goes to a configured `fireworks-ai`.
 * @param {Record<string, any>} config
 * @param {string} ref
 */
function opencodeOverrideProviderId(config, ref) {
  const slash = ref.indexOf("/");
  if (slash <= 0) return undefined;
  const id = ref.slice(0, slash);
  return remapRetiredFireworksProviderId(config, id);
}

function opencodeOverrideModelKey(ref) {
  return ref.slice(ref.indexOf("/") + 1);
}

/** Whether `enabled_providers` / `disabled_providers` let OpenCode use `id`. */
function isOpencodeProviderAllowed(config, id) {
  const { enabled_providers: enabled, disabled_providers: disabled } = config;
  return !(Array.isArray(disabled) && disabled.includes(id))
    && !(Array.isArray(enabled) && !enabled.includes(id));
}

/** The ids among `ids` that `before` had a provider entry for and `after` has none for, in either map. */
function removedOpencodeProviderIds(before, after, ids) {
  return ids.filter((id) => (before.provider?.[id] || before.providers?.[id])
    && !after.provider?.[id] && !after.providers?.[id]);
}

/**
 * Move overrides that named a Nexus provider `after` no longer has (one of
 * `fromIds`) onto `nexus-fireworks` (unless the user disabled it), so they
 * keep the Nexus key instead of
 * falling through to OpenCode's built-in Fireworks provider. A provider kept
 * in `after` (an edited v2 entry that is the user's) or one the user
 * disabled keeps its overrides. A key with a row in `rows` (the removed
 * provider's models, which carry over) stays as written, since the row may
 * map a custom name to the upstream model; a retired router name moves to
 * `auto` either way, since Nexus drops rows named after retired routers.
 * Returns the rewritten config and the moved keys; each needs a
 * `nexus-fireworks` row.
 * @param {Record<string, any>} before config before the providers were dropped
 * @param {Record<string, any>} after config after the providers were dropped
 * @param {string[]} fromIds
 * @param {Record<string, any>} [rows]
 */
function retargetOpencodeModelOverrides(before, after, fromIds, rows = {}, pickerKey = opencodeConfigModelRef) {
  if (before.disabled_providers?.includes?.(OPENCODE_FIREWORKS_PROVIDER_ID)) return { config: after, keys: [] };
  const ids = removedOpencodeProviderIds(before, after, fromIds)
    .filter((id) => isOpencodeProviderAllowed(before, id));
  const keys = [];
  const config = mapOpencodeModelOverrides(after, (ref) => {
    if (!ids.includes(opencodeOverrideProviderId(before, ref))) return ref;
    const written = opencodeOverrideModelKey(ref);
    const key = Object.hasOwn(rows, written) && !isRetiredModelId(written)
      ? written
      : pickerKey(dropRetiredModelId(written));
    if (!key) return ref;
    keys.push(key);
    return `${OPENCODE_FIREWORKS_PROVIDER_ID}/${key}`;
  });
  return { config, keys };
}

/** The `provider.models` keys that overrides on `id` select. */
function opencodeOverrideModelKeys(config, id) {
  const keys = [];
  mapOpencodeModelOverrides(config, (ref) => {
    if (opencodeOverrideProviderId(config, ref) === id) keys.push(opencodeOverrideModelKey(ref));
    return ref;
  });
  return keys;
}

/**
 * Point overrides on `id` that select a retired router at `auto`, as the
 * FireRouter migration does for the top-level model.
 * @param {Record<string, any>} config
 * @param {string} id
 */
export function retireOpencodeModelOverrides(config, id) {
  return mapOpencodeModelOverrides(config, (ref) => (
    opencodeOverrideProviderId(config, ref) === id && isRetiredModelId(opencodeOverrideModelKey(ref))
      ? `${id}/${AUTO_MODEL_ID}`
      : ref
  ));
}

function splitOpencodeFireworksProvider(config, legacyIds) {
  const selectedId = opencodeConfiguredFireworksProviderId(config);
  const priorId = config.provider?.[OPENCODE_FIREWORKS_PROVIDER_ID] || !legacyIds.includes(selectedId)
    ? OPENCODE_FIREWORKS_PROVIDER_ID : selectedId;
  const { api: priorApi, env: _env, ...existing } = config.provider?.[priorId] ?? {};
  return { existing, priorId, priorApi, base: legacyIds.reduce(dropOwnedOpencodeProvider, config) };
}

function opencodeFireworksProvider(existing, options, models) {
  return { ...existing, name: "Nexus Fireworks", npm: OPENCODE_FIREWORKS_NPM, options, models };
}

function allowDedicatedOpencodeProvider(config, legacyId) {
  const enabled = config.enabled_providers;
  if (!Array.isArray(enabled) || !enabled.includes(legacyId)
      || enabled.includes(OPENCODE_FIREWORKS_PROVIDER_ID)
      || config.disabled_providers?.includes?.(legacyId)) {
    return config;
  }
  return { ...config, enabled_providers: [...enabled, OPENCODE_FIREWORKS_PROVIDER_ID] };
}

function authoredOpencodeRow(ref, modelId, prior) {
  return withAuthoredOpencodeReasoningEffort(ref, {
    ...buildOpencodeModelEntry(modelId),
    ...preservedOpencodeEffort(prior),
  }, OPENCODE_FIREWORKS_NPM);
}

function withoutOpencodeRowRouting(entry, { keepHeaders = false } = {}) {
  const { id: _id, provider: _provider, headers, options, ...row } = entry;
  const kept = keepHeaders && headers !== undefined ? { ...row, headers } : row;
  if (!isPlainOpencodeObject(options)) return kept;
  const { baseURL: _baseURL, apiKey: _apiKey, headers: optionHeaders, ...settings } = options;
  if (keepHeaders && optionHeaders !== undefined) settings.headers = optionHeaders;
  return Object.keys(settings).length ? { ...kept, options: settings } : kept;
}

function isFireworksOpencodeUrl(url) {
  return typeof url === "string"
    && isFireworksInferenceUrl(url.replace(/\/+$/, ""), OPENCODE_FIREWORKS_BASE_URL);
}

function isFireworksOpencodeModel(row, provider, priorApi, v2Row, v2Provider, priorId) {
  const urls = [
    row?.options?.baseURL, row?.provider?.api, provider?.options?.baseURL, priorApi,
    v2Row?.settings?.baseURL, v2Provider?.settings?.baseURL,
  ].filter((url) => url != null && (typeof url !== "string" || url.trim()));
  const sdk = row?.provider?.npm ?? provider?.npm;
  const v2Sdk = v2Row?.package ?? v2Provider?.package;
  return (urls.length ? urls.every(isFireworksOpencodeUrl) : LEGACY_FIREWORKS_PROVIDER_IDS.includes(priorId))
    && (!sdk || sdk === OPENCODE_FIREWORKS_NPM)
    && (!v2Sdk || v2Sdk === `aisdk:${OPENCODE_FIREWORKS_NPM}`);
}

export function migrateOpencodeFireworksProvider(config, catalogModelIds) {
  const id = opencodeWritableFireworksProviderId(config);
  if (!LEGACY_FIREWORKS_PROVIDER_IDS.includes(id)
      || config.provider?.[OPENCODE_FIREWORKS_PROVIDER_ID]
      || config.providers?.[OPENCODE_FIREWORKS_PROVIDER_ID]) {
    return null;
  }
  const { existing, base: split } = splitOpencodeFireworksProvider(config, [id]);
  const selected = dropRetiredModelId(config.model.slice(opencodeFireworksModelProviderId(config).length + 1));
  if (!selected) return null;
  const { config: base, keys: overrideKeys } = retargetOpencodeModelOverrides(config, split, [id], existing.models ?? {});
  const models = Object.fromEntries(Object.entries(existing.models ?? {}).filter(([ref]) => !isRetiredModelId(ref)));
  for (const [ref, modelId] of [
    [selected, selected],
    [AUTO_MODEL_ID, AUTO_MODEL_ID],
    ...overrideKeys.map((key) => [key, key]),
    ...catalogModelIds.map((modelId) => [opencodeConfigModelRef(modelId), modelId]),
  ]) {
    if (ref && !Object.hasOwn(models, ref)) models[ref] = authoredOpencodeRow(ref, modelId);
  }
  const options = {
    ...withOpencodeResidencyOptions(existing.options, activeAccountResidency(HARNESS.OPENCODE)),
    ...(existing.options?.baseURL ? { baseURL: existing.options.baseURL } : {}),
  };
  return {
    ...allowDedicatedOpencodeProvider(base, id),
    model: `${OPENCODE_FIREWORKS_PROVIDER_ID}/${selected}`,
    provider: {
      ...base.provider,
      [OPENCODE_FIREWORKS_PROVIDER_ID]: opencodeFireworksProvider(existing, options, models),
    },
  };
}

export async function enableOpencodeFireworks({
  configPath,
  dataDir,
  home,
  apiKey,
  effectiveApiKey = "",
  modelId,
  byokHeaders = {},
  telemetryHeaders = {},
  catalogModelIds = [],
  catalogAvailable = catalogModelIds.length > 0,
}) {
  if (!apiKey) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }

  await refreshModelsDevFireworksRegistry();

  const snapshot = await readRawSnapshotIfExists(configPath);
  let config = {};
  if (snapshot.existed && snapshot.raw.trim()) {
    try {
      config = JSON.parse(snapshot.raw);
    } catch {
      throw new Error(`${configPath} is not valid JSON`);
    }
  }

  // Resolve the reference for validation/model policy, but keep the reference
  // on disk so an environment-key rotation takes effect without re-running on.
  const resolvedEffective = effectiveApiKey?.trim()
    || (apiKey === OPENCODE_API_KEY_ENV_REF ? "" : apiKey);
  if (!resolvedEffective?.trim()) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }
  const prefix = `${OPENCODE_FIREWORKS_PROVIDER_ID}/`;
  const currentModelId = opencodeProviderStatus(config) === "azure" ? null : opencodeCurrentModelId(config);

  // A plain re-`on` drops a carried-over FireRouter selection to `auto`;
  // (a FireRouter `--model` is rejected at admission, so `modelId` is never one from the CLI).
  const requestedModel = modelId || dropRetiredModelId(currentModelId) || defaultMainModel();
  const resolvedModel = opencodeNeonKey(requestedModel) ?? normalizeModelId(requestedModel);
  const storedModel = shortFireworksModelRef(resolvedModel);

  const location = resolveOpencodeBackupLocation(dataDir, configPath, { home });
  const { backupPath, root: backupRoot } = location;
  const hasBackup = readOpencodeBackupIfExists(dataDir, configPath, { home, location }).snapshot !== undefined;
  const inferredHome = homeFromDataDir(dataDir);
  const wasGloballyEnabled = inferredHome ? await isHarnessEnabled(inferredHome, HARNESS.OPENCODE) : false;
  if (shouldSnapshotOpencodeConfig({ config, hasBackup, wasGloballyEnabled })) {
    // The snapshot can contain credentials from the user's other providers —
    // keep the backup (and its directory chain up to the Nexus root) private to the owner.
    await writePrivateFileAtomic(
      backupPath,
      `${JSON.stringify({ configPath: path.resolve(configPath), snapshot }, null, 2)}\n`,
      { root: backupRoot },
    );
  }

  const legacyIds = nexusOpencodeProviderIds(config).filter((id) => LEGACY_FIREWORKS_PROVIDER_IDS.includes(id));
  const { existing, priorId, priorApi, base: fireworksBase } = splitOpencodeFireworksProvider(config, legacyIds);
  const priorV2 = config.providers?.[priorId];
  const explicitNeonKey = modelId ? opencodeNeonKey(modelId) : undefined;
  const routedAliases = new Map(Object.entries((priorV2 ? priorV2.models : existing.models) ?? {})
    .filter(([key, row]) => {
      const wireId = priorV2 ? row?.modelID : row?.id;
      return key !== explicitNeonKey && opencodeNeonKey(key)
        && typeof wireId === "string"
        && (opencodeAutoRouteId(wireId) || /^(?:accounts\/[^/]+\/(?:models|deployments|routers)\/)?[\w.-]+$/i.test(wireId))
        && !opencodeNeonKey(wireId)
        && isFireworksOpencodeModel(existing.models?.[key], existing, priorApi, priorV2?.models?.[key], priorV2, priorId);
    }).map(([key, row]) => [key, priorV2 ? row.modelID : row.id]));
  const currentKey = currentModelId && opencodeConfiguredFireworksProviderId(config) === priorId
    && opencodeOverrideModelKey(config.model);
  const neonCatalogKey = (key) => {
    const neon = opencodeNeonKey(key);
    return routedAliases.has(neon) ? `accounts/fireworks/models/${neon}` : neon;
  };
  const neonPickerKey = (key) => {
    const neon = opencodeNeonKey(key);
    return neon && (routedAliases.has(key) || (key !== neon && routedAliases.has(neon)) ? key : neon);
  };
  const selectedKey = !modelId && currentKey && (routedAliases.has(currentKey) || opencodeNeonKey(currentKey))
    ? neonPickerKey(currentKey)
    : neonCatalogKey(resolvedModel) ?? opencodeConfigModelRef(resolvedModel);
  const separated = legacyIds.reduce((next, id) => scrubRetainedLegacyOpencodeProvider(next, config, id), fireworksBase);
  const dropped = dropOwnedOpencodeProvider(separated, OPENCODE_AZURE_PROVIDER_ID);
  // Overrides on a retired router move to `auto`, as the model does.
  const { config: retargeted, keys: overrideKeys } = retargetOpencodeModelOverrides(
    config, dropped, legacyIds, { ...existing.models, ...priorV2?.models },
    (key) => (key && neonPickerKey(key)) || opencodeConfigModelRef(key),
  );
  const neonOverrideAliases = new Map();
  const base = mapOpencodeModelOverrides(
    retireOpencodeModelOverrides(retargeted, OPENCODE_FIREWORKS_PROVIDER_ID),
    (ref) => {
      if (opencodeOverrideProviderId(retargeted, ref) !== OPENCODE_FIREWORKS_PROVIDER_ID) return ref;
      const written = opencodeOverrideModelKey(ref);
      const key = neonPickerKey(written);
      if (!key || key === written) return ref;
      neonOverrideAliases.set(written, key);
      return `${OPENCODE_FIREWORKS_PROVIDER_ID}/${key}`;
    },
  );
  // FireRouter BYOK header (x-anthropic-api-key) lets the gateway pass hard
  // requests through to Anthropic. Drop any stale one when none is supplied
  // (e.g. switching firerouter → a direct model). x-openai-api-key is dropped
  // too, to clean up configs written before OpenAI BYOK was removed.
  // x-fireworks-api-key is dropped because the Fireworks key belongs in
  // options.apiKey, never in a header; stripping it here clears stale keys left
  // in headers by older releases, and the retired routing-preference header
  // goes the same way.
  const byokHeaderNames = [
    "x-anthropic-api-key",
    "x-openai-api-key",
    "x-fireworks-api-key",
    NEXUS_PROVIDERS_HEADER,
    RETIRED_ROUTING_PREFERENCE_HEADER,
  ];
  const priorHeaders = Object.fromEntries(
    Object.entries(existing.options?.headers ?? {}).filter(
      ([name]) => !byokHeaderNames.includes(name.toLowerCase()),
    ),
  );
  const nextHeaders = {
    ...mergeFireconnectTelemetryHeaders(priorHeaders, telemetryHeaders),
    ...(byokHeaders ?? {}),
  };
  const storedApiKey = resolvedEffective;
  const residency = activeAccountResidency("opencode");
  const nextOptions = withOpencodeResidencyOptions(
    { ...(existing.options ?? {}), apiKey: storedApiKey }, residency,
  );
  if (Object.keys(nextHeaders).length > 0) {
    nextOptions.headers = nextHeaders;
  } else {
    delete nextOptions.headers;
  }
  // The registerable set carries bare `auto` (see catalogWithAutomaticAuto);
  // keep it alongside the accounts/ rows so the picker can offer it.
  const catalog = catalogModelIds.filter(
    (id) => typeof id === "string" && (id.startsWith("accounts/") || isAutoModelId(id) || isThirdPartyModelId(id)),
  );
  const buildModels = (ids, priorModels) => {
    /** @type {Record<string, { name: string, modalities?: { input: string[] }, reasoning?: boolean, reasoning_options?: object[], variants?: Record<string, object> }>} */
    const out = {};
    for (const id of ids) {
      const normalized = normalizeModelId(id);
      const stored = neonPickerKey(id) ?? opencodeConfigModelRef(normalized);
      if (stored) {
        const prior = priorModels[stored] ?? priorModels[opencodeProviderModelKey(normalized)];
        // Nexus authors this row, so it carries the reasoning flag unless
        // the carried-over settings or the provider SDK say otherwise.
        out[stored] = authoredOpencodeRow(stored, normalized, prior);
      }
    }
    return out;
  };
  // Shared list policy (lib/harness/catalog-refresh.mjs), in the full
  // resource-id space; this code only translates ids to provider rows. Rows
  // the catalog serves are re-rendered from it (name, context limits, cost
  // all drift), other kept rows stay verbatim.
  const keyOf = (id) => {
    const neon = neonPickerKey(id);
    if (neon) return neon;
    const key = opencodeProviderModelKey(id);
    if (isGemini4NeonModelId(key)) return fullFireworksResourceId(id);
    return key ? fullFireworksResourceId(key) : "";
  };
  const prior = { ...(existing.models ?? {}) };
  const neonRows = (models) => {
    const rows = new Map();
    for (const [alias, row] of Object.entries(models ?? {})) {
      const key = neonPickerKey(alias);
      if (key && (key === alias || !rows.has(key))) rows.set(key, row);
    }
    return rows;
  };
  const legacyNeonRows = neonRows(prior);
  const nativeNeonRows = neonRows(priorV2?.models);
  for (const alias of Object.keys(prior)) {
    const key = neonPickerKey(alias);
    if (key && key !== alias) delete prior[alias];
  }
  const trustedNeonRoutes = new Map();
  for (const key of new Set([...legacyNeonRows.keys(), ...nativeNeonRows.keys()])) {
    const row = legacyNeonRows.get(key);
    const v2Row = nativeNeonRows.get(key);
    const active = priorV2 ? v2Row : row;
    if (isPlainOpencodeObject(active) && isFireworksOpencodeModel(row, existing, priorApi, v2Row, priorV2, priorId)) {
      const wireId = routedAliases.get(key);
      const legacyMetadata = isPlainOpencodeObject(row) && (!wireId || row.id === wireId)
        ? withoutOpencodeRowRouting(row) : {};
      if (priorV2 && wireId) delete legacyMetadata.status;
      const activeRow = priorV2 ? {
        ...legacyMetadata,
        ...(wireId ? opencodeV1RoutedModelMetadata(active) : {}),
        family: active.family,
        interleaved: typeof active.compatibility?.reasoningField === "string"
          ? { field: active.compatibility.reasoningField } : undefined,
        id: active.modelID,
        options: active.compatibility?.supportsThinkingBlockBinding === false
          ? { ...active.settings, thinking: { ...active.settings?.thinking, blockBinding: false } }
          : active.settings,
        headers: active.headers,
        variants: undefined,
        ...(Array.isArray(active.variants) ? {
          variants: Object.fromEntries(active.variants
            .filter((variant) => typeof variant?.id === "string" && isPlainOpencodeObject(variant.settings))
            .map(({ id, settings }) => [id, settings])),
        } : {}),
      } : active;
      const clean = withoutOpencodeRowRouting(activeRow, { keepHeaders: true });
      prior[key] = { ...(wireId ? {} : authoredOpencodeRow(key, key)), ...Object.fromEntries(
        Object.entries(clean).filter(([, value]) => value !== undefined),
      ) };
      trustedNeonRoutes.set(key, {
        headers: clean.headers,
        options: clean.options,
        variants: clean.variants,
        family: clean.family,
        interleaved: clean.interleaved,
        wireId,
        wasAuto: Boolean(opencodeAutoRouteId(activeRow.id)),
      });
    } else {
      prior[key] = authoredOpencodeRow(key, key);
    }
  }
  // Legacy builds wrote several keys for one model (full id, provider
  // prefix, short slug); each is kept or pruned with its model.
  const priorIds = new Set(Object.keys(prior).map(keyOf));
  const served = new Set(catalog.map((id) => neonCatalogKey(id) ?? fullFireworksResourceId(id)));
  const ids = planModelList({
    currentIds: [...priorIds],
    freshIds: [...served],
    catalogAvailable,
    freshInstall: priorIds.size === 0,
    selectedId: routedAliases.has(selectedKey) ? selectedKey : keyOf(storedModel),
    keepUnserved: (id) => routedAliases.has(id) || isGemini4NeonModelId(id) || (isAutoModelId(id) && !isAutoInstantModelId(id)),
  });
  const keep = new Set(ids);
  const models = {
    ...Object.fromEntries(Object.entries(prior).filter(([key]) => keep.has(keyOf(key)))),
    // Fresh entries overwrite kept rows (metadata refresh) and fill the gaps.
    ...buildModels(ids.filter((id) => !routedAliases.has(id)
      && ((catalogAvailable && served.has(id)) || !priorIds.has(id))), prior),
  };
  const selectedNeon = opencodeNeonKey(selectedKey);
  const selectedPrior = models[selectedKey] ?? (selectedNeon ? undefined : (
    models[opencodeProviderModelKey(resolvedModel)] ?? models[keyOf(selectedKey)]
    ?? models[Object.keys(models).find((id) => keyOf(id) === keyOf(selectedKey))]
  ));
  const selectedFullId = keyOf(selectedKey);
  if (selectedFullId !== selectedKey && selectedFullId.startsWith("accounts/")) {
    delete models[selectedFullId];
  }
  for (const [id, entry] of Object.entries(models)) {
    const canonical = !routedAliases.has(id) && isModelsDevDuplicate(id) ? fullFireworksResourceId(id) : id;
    if (id !== canonical) {
      models[canonical] ??= authoredOpencodeRow(canonical, canonical, entry);
      delete models[id];
    }
    if (!routedAliases.has(canonical)) {
      models[canonical] = withOpencodeReasoningEffort(canonical, models[canonical], OPENCODE_FIREWORKS_NPM);
    }
  }
  // The model being enabled may be a catalog-missing model the reasoning
  // table does not list yet; its row is Nexus-managed on this path even
  // when a previous release wrote it without the flag.
  if (!routedAliases.has(selectedKey)) {
    models[selectedKey] = withAuthoredOpencodeReasoningEffort(selectedKey,
      models[selectedKey] ?? authoredOpencodeRow(selectedKey, resolvedModel, selectedPrior),
      OPENCODE_FIREWORKS_NPM);
  }
  // Overrides on this provider keep their row: one the catalog plan pruned
  // comes back from the prior config (it may map a custom name), without a
  // row-level SDK, so the Nexus key only goes to this provider's SDK. Keys
  // just moved off a legacy Nexus provider with no row get a Nexus one.
  const movedKeys = new Set([...overrideKeys.map((key) => neonOverrideAliases.get(key) ?? key), ...neonOverrideAliases.values()]);
  for (const key of new Set([...movedKeys, ...opencodeOverrideModelKeys(base, OPENCODE_FIREWORKS_PROVIDER_ID)])) {
    if (Object.hasOwn(models, key)) continue;
    if (isPlainOpencodeObject(prior[key])) {
      const { provider: _sdk, ...row } = prior[key];
      models[key] = row;
    } else if (movedKeys.has(key) || neonPickerKey(key)) {
      models[key] = authoredOpencodeRow(key, normalizeModelId(key));
    }
  }
  let autoAliasHeaders;
  let excludedProviderHeaders;
  for (const [key, row] of Object.entries(models)) {
    const neon = opencodeNeonKey(key);
    if (neon && isPlainOpencodeObject(row)) {
      const { input } = resolveFireworksCatalog(neon);
      const { headers, options, variants, family, interleaved, wireId: savedWireId = neon, wasAuto } =
        trustedNeonRoutes.get(key) ?? {};
      const autoRouter = opencodeAutoRouteId(savedWireId);
      const wireId = autoRouter && !isAutoInstantModelId(autoRouter) ? autoRouter : savedWireId;
      const clean = withoutOpencodeRowRouting(row, { keepHeaders: true });
      models[key] = {
        ...clean,
        ...(headers ? { headers } : {}),
        ...(options ? { options } : {}),
        ...(variants ? { variants } : {}),
        ...(family !== undefined ? { family } : {}),
        ...(interleaved !== undefined ? { interleaved } : {}),
        ...(wireId === key ? {} : { id: wireId }),
        ...(routedAliases.has(key) ? {} : { modalities: { ...row.modalities, input } }),
      };
      if (autoRouter || !wasAuto) {
        if (!autoAliasHeaders) {
          const current = Object.fromEntries(Object.entries(nextHeaders).map(([name, value]) => [name.toLowerCase(), value]));
          const scope = current[NEXUS_PROVIDERS_HEADER];
          const providers = scope ? scope.toLowerCase().split(",").map((id) => id.trim())
            : home ? (await readGlobalConfig(home)).auto.providers : null;
          excludedProviderHeaders = Object.fromEntries(Object.entries(AUTO_PROVIDER_KEY_HEADERS)
            .filter(([provider]) => providers && !providers.includes(provider))
            .map(([, header]) => [header, ""]));
          autoAliasHeaders = {
            ...Object.fromEntries(Object.values(AUTO_PROVIDER_KEY_HEADERS).map((header) => [header, current[header]])),
            ...excludedProviderHeaders,
            [NEXUS_PROVIDERS_HEADER]: scope ?? "",
          };
        }
        const headersToSync = autoRouter ? autoAliasHeaders : excludedProviderHeaders;
        if (Object.keys(headersToSync).length) {
          models[key] = withOpencodeAutoAliasHeaders(models[key], headersToSync);
        }
      } else {
        models[key] = withOpencodeAutoAliasHeaders(models[key], {
          [NEXUS_PROVIDERS_HEADER]: "", [ANTHROPIC_BYOK_HEADER]: "", [OPENAI_BYOK_HEADER]: "",
        });
      }
    }
  }
  const hasLiteralSecret = Boolean(storedApiKey)
    || Object.keys(byokHeaders ?? {}).length > 0;
  const next = await writeOpencodeConfig(configPath, {
    ...allowDedicatedOpencodeProvider(base, legacyIds.includes("fireworks") && !legacyIds.includes(OPENCODE_NATIVE_FIREWORKS_PROVIDER_ID)
      ? "fireworks" : OPENCODE_NATIVE_FIREWORKS_PROVIDER_ID),
    provider: {
      ...base.provider,
      [OPENCODE_FIREWORKS_PROVIDER_ID]: opencodeFireworksProvider(existing, nextOptions, models),
    },
    model: `${prefix}${selectedKey}`,
  }, { mode: hasLiteralSecret ? 0o600 : undefined, providerIds: [OPENCODE_FIREWORKS_PROVIDER_ID] });
  // The Fireworks sidebar card (OpenCode 2.x). After the config write, so the
  // plugin folder only exists while Nexus routes OpenCode.
  await installOpencodePlugin(configPath);
  return {
    model: next.model,
    modelsAdded: Object.keys(next.provider?.[OPENCODE_FIREWORKS_PROVIDER_ID]?.models ?? {}),
    apiKeyMode: "literal",
  };
}

export async function enableOpencodeAzure({
  configPath,
  dataDir,
  home,
  apiKey,
  apiKeyFromFlag = false,
  baseUrl,
  modelId,
}) {
  if (!apiKey || (apiKey === AZURE_API_KEY_ENV_REF && !effectiveAzureApiKey(apiKey))) {
    throw new Error("No Azure API key found. Run `nexus configure --provider azure --api-key <key>` or export AZURE_API_KEY with your Foundry key.");
  }

  const normalizedBaseUrl = normalizeAzureBaseUrl(baseUrl);
  if (!normalizedBaseUrl) {
    throw new Error(
      "No Azure endpoint found. Pass --base-url with your Microsoft Foundry project endpoint "
      + "(e.g. https://<resource>.services.ai.azure.com).",
    );
  }

  const snapshot = await readRawSnapshotIfExists(configPath);
  let config = {};
  if (snapshot.existed && snapshot.raw.trim()) {
    try {
      config = JSON.parse(snapshot.raw);
    } catch {
      throw new Error(`${configPath} is not valid JSON`);
    }
  }

  const location = resolveOpencodeBackupLocation(dataDir, configPath, { home });
  const { backupPath, root: backupRoot } = location;
  const hasBackup = readOpencodeBackupIfExists(dataDir, configPath, { home, location }).snapshot !== undefined;
  const inferredHome = homeFromDataDir(dataDir);
  const wasGloballyEnabled = inferredHome ? await isHarnessEnabled(inferredHome, HARNESS.OPENCODE) : false;
  if (shouldSnapshotOpencodeConfig({ config, hasBackup, wasGloballyEnabled })) {
    await writePrivateFileAtomic(
      backupPath,
      `${JSON.stringify({ configPath: path.resolve(configPath), snapshot }, null, 2)}\n`,
      { root: backupRoot },
    );
  }

  // Azure traffic doesn't go to Fireworks: drop the "Hosted on Fireworks"
  // sidebar card a Fireworks `on` installed.
  await removeOpencodePlugin(configPath);
  const base = nexusOpencodeProviderIds(config)
    .filter((id) => id !== OPENCODE_AZURE_PROVIDER_ID)
    .reduce(dropOwnedOpencodeProvider, config);
  const existing = base.provider?.[OPENCODE_AZURE_PROVIDER_ID] ?? {};
  const resolvedModel = modelId || opencodeProviderStatus(config) === "azure"
    ? (modelId || opencodeCurrentModelId(config) || DEFAULT_AZURE_MODEL)
    : DEFAULT_AZURE_MODEL;
  const apiKeyValue = apiKeyFromFlag ? apiKey : AZURE_API_KEY_ENV_REF;
  const azureProvider = {
    ...existing,
    npm: AZURE_OPENAI_COMPATIBLE_NPM,
    name: AZURE_PROVIDER_LABEL,
    options: {
      ...(existing.options ?? {}),
      baseURL: normalizedBaseUrl,
      apiKey: apiKeyValue,
    },
    models: {
      ...(existing.models ?? {}),
      [resolvedModel]: buildOpencodeAzureModelEntry(resolvedModel),
    },
  };

  const next = await writeOpencodeConfig(configPath, {
    ...base,
    provider: { ...base.provider, [OPENCODE_AZURE_PROVIDER_ID]: azureProvider },
    model: `${OPENCODE_AZURE_PROVIDER_ID}/${resolvedModel}`,
  }, { mode: apiKeyFromFlag ? 0o600 : undefined, providerIds: [OPENCODE_AZURE_PROVIDER_ID] });
  return {
    model: next.model,
    baseUrl: normalizedBaseUrl,
    apiKeyMode: apiKeyFromFlag ? "literal" : "env-reference",
  };
}

export async function disableOpencodeFireworks({ configPath, dataDir, home, wasEnabled = false }) {
  // The card is Nexus's alone (its own folder), so `off` removes it whatever
  // the config holds, and first: a disable that stops after restoring the
  // config would leave OpenCode unrouted, and `off` / `uninstall` would never
  // come back for it.
  await removeOpencodePlugin(configPath);
  return disableOpencodeFireworksConfig({ configPath, dataDir, home, wasEnabled });
}

async function disableOpencodeFireworksConfig({ configPath, dataDir, home, wasEnabled = false }) {
  const location = resolveOpencodeBackupLocation(dataDir, configPath, { home });
  const { backupPath, root: backupRoot } = location;
  const backup = readOpencodeBackupIfExists(dataDir, configPath, { home, location });
  const config = await readJsonIfExists(configPath);
  const hasBackup = backup.snapshot !== undefined;

  // Nothing here is Nexus's (no backup, no provider entry it wrote): the
  // Fireworks provider and model are the user's own, so leave them.
  if (!opencodeOffTouches(config, hasBackup, wasEnabled)) {
    return "unchanged";
  }

  if (await restoreOpencodeSnapshot({ configPath, backupPath, backup, root: backupRoot })) {
    return "restored";
  }

  // No backup: strip only the entries Nexus wrote (and the model when it
  // points at one of them), and only touch the file if we actually
  // removed something — never create a config that didn't exist, and never
  // re-serialize an unrelated config.
  const { existed } = await readRawIfExists(configPath);
  if (!existed) {
    return "unchanged";
  }
  const liveConfig = await readJsonIfExists(configPath);
  const ours = nexusOpencodeProviderIds(liveConfig);
  let stripped = ours.reduce(dropOwnedOpencodeProvider, liveConfig);
  if (typeof stripped.model === "string" && ours.some((id) => stripped.model.startsWith(`${id}/`))) {
    const { model: _model, ...rest } = stripped;
    stripped = rest;
  }
  if (stripped === liveConfig && !isEmptyObject(liveConfig.provider)) {
    return "unchanged";
  }
  if (isEmptyObject(stripped.provider)) {
    const { provider: _empty, ...rest } = stripped;
    stripped = rest;
  }
  if (stripped.providers !== liveConfig.providers && isEmptyObject(stripped.providers)) {
    const { providers: _empty, ...rest } = stripped;
    stripped = rest;
  }
  await writeJson(configPath, stripped);
  return "stripped";
}

/**
 * Re-bake the gateway provider's `options.apiKey` after a
 * login`/rotation. Converts legacy env-reference auth to a literal. Skips
 * unmanaged providers and Azure routes.
 * @param {{ configPath: string, fireworksKey: string }} opts
 * @returns {Promise<boolean>}
 */
export async function refreshOpencodeGatewayKey({ configPath, fireworksKey }) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const config = await readJsonIfExists(configPath);
  const id = opencodeOwnedFireworksProviderId(config);
  if (!id) return false;
  const gateway = config.provider?.[id];
  const v2 = config.providers?.[id];
  if ([gateway?.api || gateway?.options?.baseURL, v2?.settings?.baseURL]
    .some((endpoint) => endpoint && !isFireworksInferenceUrl(endpoint, OPENCODE_FIREWORKS_BASE_URL))) return false;
  const current = gateway?.options?.apiKey;
  const envReference = opencodeAuthKeyMode(typeof current === "string" ? current : "") === "env-reference";
  const rotatable = typeof current === "string" && isFireworksShapedKey(current) && current !== key;
  if (!envReference && !rotatable) {
    return false;
  }
  await writeOpencodeConfig(configPath, withOpencodeCredentials(config, id, key), { mode: 0o600 });
  return true;
}

function hasDifferentOpencodeFireworksKey(entries, key) {
  const pending = [...entries];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      for (const [candidate] of value.matchAll(/fw_[!-~]*/g)) {
        if (candidate !== key) return true;
      }
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return false;
}

export async function opencodeHoldsKey(configPath, fireworksKey) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const config = await readConfigFile(configPath).then(JSON.parse).catch(() => null);
  if (!isPlainOpencodeObject(config)) return false;
  const id = opencodeWritableFireworksProviderId(config);
  if (!id || nexusOpencodeProviderIds(config).some((other) => other !== id && other !== OPENCODE_AZURE_PROVIDER_ID)) {
    return false;
  }
  if (FIREWORKS_PROVIDER_IDS.some((other) => other !== id && config.providers?.[other]
    && (other === OPENCODE_FIREWORKS_PROVIDER_ID || hasFireconnectAttributionHeader(config.providers[other].headers)))) {
    return false;
  }
  const gateway = config.provider[id];
  const v2 = config.providers?.[id];
  const modelId = opencodeOverrideModelKey(config.model);
  const model = gateway.models?.[modelId];
  const v2ModelSettings = v2?.models?.[modelId]?.settings;
  const endpoints = [
    gateway.api, gateway.options?.baseURL, v2?.settings?.baseURL,
    model?.provider?.api, model?.options?.baseURL, v2ModelSettings?.baseURL,
  ].filter((endpoint) => endpoint !== undefined);
  return gateway.options?.apiKey === key
    && !hasDifferentOpencodeFireworksKey([gateway, v2], key)
    && [model?.options?.apiKey, v2ModelSettings?.apiKey].every((override) => override === undefined || override === key)
    && endpoints.length > 0
    && endpoints.every(isFireworksOpencodeUrl);
}

function withOpencodeAutoAliasHeaders(row, current) {
  const managed = Object.keys(current);
  const sync = (entry) => {
    const userHeaders = omitHeaders(entry?.headers, managed);
    if (!userHeaders) return entry;
    const { headers: _previous, ...rest } = entry;
    const headers = { ...userHeaders };
    for (const [name, value] of Object.entries(entry.headers)) {
      const header = name.toLowerCase();
      if (managed.includes(header) && current[header] === undefined) headers[header] = value;
    }
    for (const [name, value] of Object.entries(current)) {
      if (value) headers[name] = value;
    }
    return Object.keys(headers).length ? { ...rest, headers } : rest;
  };
  return {
    ...sync(row),
    ...(row.options ? { options: sync(row.options) } : {}),
    ...(isPlainOpencodeObject(row.variants) ? {
      variants: Object.fromEntries(Object.entries(row.variants).map(([key, variant]) => [key, sync(variant)])),
    } : {}),
  };
}

function withoutSavedOpencodeHeaders(entry, headerNames, savedHeaders) {
  let headers;
  if (savedHeaders) {
    if (!isPlainOpencodeObject(entry?.headers)) return entry;
    const entries = Object.entries(entry.headers);
    const kept = entries.filter(([name, value]) => {
      const key = name.toLowerCase();
      return !headerNames.includes(key) || !Object.hasOwn(savedHeaders, key) || typeof value !== "string"
        || !savedHeaders[key].includes(providerKeyFingerprint(value));
    });
    if (kept.length === entries.length) return entry;
    headers = Object.fromEntries(kept);
  } else {
    headers = omitHeaders(entry?.headers, headerNames);
    if (!headers) return entry;
  }
  const { headers: _dropped, ...rest } = entry;
  return Object.keys(headers).length ? { ...rest, headers } : rest;
}

function withoutSavedOpencodeVariantHeaders(variants, headerNames, savedHeaders) {
  if (Array.isArray(variants)) {
    const next = variants.map((variant) => {
      const direct = withoutSavedOpencodeHeaders(variant, headerNames, savedHeaders);
      const settings = withoutSavedOpencodeHeaders(variant?.settings, headerNames, savedHeaders);
      return settings === variant?.settings ? direct : { ...direct, settings };
    });
    return next.some((variant, index) => variant !== variants[index]) ? next : variants;
  }
  if (!isPlainOpencodeObject(variants)) return variants;
  const next = Object.entries(variants).map(([key, entry]) => [key, withoutSavedOpencodeHeaders(entry, headerNames, savedHeaders)]);
  return next.some(([key, entry]) => entry !== variants[key]) ? Object.fromEntries(next) : variants;
}

function isTrustedOpencodeKeyTarget(provider, id, schema, row) {
  return schema === "settings"
    ? isFireworksOpencodeModel(undefined, undefined, provider.api, row, provider, id)
    : isFireworksOpencodeModel(row, provider, provider.api, undefined, undefined, id);
}

function scrubOpencodeModelHeaders(provider, id, optionsKey, headerNames, savedHeaders) {
  if (!headerNames.length) return provider;
  let models;
  for (const [key, row] of Object.entries(provider?.models ?? {})) {
    if (!isPlainOpencodeObject(row)) continue;
    const trusted = isTrustedOpencodeKeyTarget(provider, id, optionsKey, row);
    if (!trusted && !savedHeaders) continue;
    const match = trusted ? undefined : savedHeaders;
    const direct = withoutSavedOpencodeHeaders(row, headerNames, match);
    const options = withoutSavedOpencodeHeaders(row[optionsKey], headerNames, match);
    const variants = withoutSavedOpencodeVariantHeaders(row.variants, headerNames, match);
    if (direct === row && options === row[optionsKey] && variants === row.variants) continue;
    models ??= { ...provider.models };
    models[key] = {
      ...direct,
      ...(options === row[optionsKey] ? {} : { [optionsKey]: options }),
      ...(variants === row.variants ? {} : { variants }),
    };
  }
  return models ? { ...provider, models } : provider;
}

/**
 * Drop saved provider keys after `nexus auto --unset`, including headers
 * carried over on Neon rows and Auto aliases.
 * @param {{ configPath: string, headerNames: string[], savedHeaders?: Record<string, string[]> }} opts
 *   savedHeaders: header name → fingerprints of the saved keys a copy may hold
 * @returns {Promise<boolean>} whether opencode.json changed
 */
export async function removeOpencodeSavedProviderKeys({ configPath, headerNames, savedHeaders }) {
  const config = await readJsonIfExists(configPath);
  const providerKeys = headerNames.map((name) => name.toLowerCase())
    .filter((name) => [ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER].includes(name));
  const ids = providerKeys.length ? nexusOpencodeProviderIds(config).filter((id) => id !== OPENCODE_AZURE_PROVIDER_ID)
    : [opencodeOwnedFireworksProviderId(config)];
  let changed = false;
  for (const id of ids) {
    const gateway = config.provider?.[id];
    if (!gateway) continue;
    const trusted = isTrustedOpencodeKeyTarget(gateway, id, "options");
    const legacyPreference = !gateway.api && !gateway.options?.baseURL
      ? headerNames.filter((name) => name.toLowerCase() === RETIRED_ROUTING_PREFERENCE_HEADER)
      : [];
    const options = withoutSavedOpencodeHeaders(gateway.options,
      savedHeaders ? providerKeys : trusted ? headerNames : legacyPreference, trusted ? undefined : savedHeaders);
    const next = scrubOpencodeModelHeaders(options === gateway.options ? gateway : { ...gateway, options },
      id, "options", trusted || savedHeaders ? providerKeys : [], savedHeaders);
    if (next !== gateway) {
      config.provider[id] = next;
      changed = true;
    }
  }
  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    if (providerId !== OPENCODE_FIREWORKS_PROVIDER_ID
      && !(LEGACY_FIREWORKS_PROVIDER_IDS.includes(providerId) && hasFireconnectAttributionHeader(provider?.headers))) continue;
    if (!isPlainOpencodeObject(provider)) continue;
    const trusted = isTrustedOpencodeKeyTarget(provider, providerId, "settings");
    if (!trusted && !savedHeaders) continue;
    const match = trusted ? undefined : savedHeaders;
    const direct = withoutSavedOpencodeHeaders(provider, savedHeaders ? providerKeys : headerNames, match);
    const settings = withoutSavedOpencodeHeaders(provider.settings, providerKeys, match);
    const next = scrubOpencodeModelHeaders(settings === provider.settings ? direct : { ...direct, settings },
      providerId, "settings", providerKeys, savedHeaders);
    if (next !== provider) {
      config.providers[providerId] = next;
      changed = true;
    }
  }
  if (!changed) return false;
  await writeOpencodeConfig(configPath, config, { mode: 0o600 });
  return true;
}
