import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { ensurePrivateParent, writePrivateFileAtomic } from "../../io/private-files.mjs";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  defaultMainModel,
  dropRetiredModelId,
  fullFireworksResourceId,
  isAutoModelId,
  isFirerouterModelPattern,
  isGemini4NeonModelId,
  isRetiredModelId,
  normalizeModelId,
  shortFireworksModelRef,
  FIREWORKS_OPENAI_BASE_URL,
} from "../../fireworks/model-id.mjs";
import { resolveManagedDisplayName } from "../../fireworks/model-display.mjs";
import { readJsonIfExists, writeJson } from "../../io/json.mjs";
import { omitHeaders } from "../../firerouter/core.mjs";
import { readSmallRegularFile } from "../../harness/owned-asset-dir.mjs";
import {
  isFireworksShapedKey,
  MISSING_FIREWORKS_API_KEY_MESSAGE,
} from "../../keys/key-type.mjs";
import { getLastSecretReadError, getSecretReadOnly } from "../../keys/secret-store.mjs";
import { readRawIfExists } from "../opencode/core.mjs";
import {
  AZURE_API_KEY_ENV,
  AZURE_PROVIDER_LABEL,
  DEFAULT_AZURE_MODEL,
  lookupAzureFoundryModelLimits,
  MISSING_AZURE_API_KEY_MESSAGE,
  MISSING_AZURE_BASE_URL_MESSAGE,
  normalizeAzureBaseUrl,
} from "../../fireworks/azure-core.mjs";
import {
  AUTO_MODEL_ID,
  fireworksInputModalities,
  isUsRouterRef,
  lookupFireworksModelCost,
  lookupFireworksModelLimits,
} from "../../fireworks/model-specs.mjs";
import { readGlobalConfig, setHarnessState } from "../../config/global-config.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { piKnownFireworksModelIds } from "./pi-catalog.mjs";
import { piProjectTrustIssue } from "./pi-version.mjs";
import { installPiExtension, removePiExtension } from "./nexus-extension.mjs";
import { isModelIdValidationApplicable } from "../../fireworks/model-access.mjs";
import { catalogWithAutomaticAuto, registerableModelIds } from "../../fireworks/models.mjs";
import {
  catalogKeyFingerprint,
  getServerlessCatalogSnapshot,
  readCatalogCache,
} from "../../fireworks/serverless-catalog-cache.mjs";
import { activeAccountResidency, fireworksInferenceUrl } from "../../fireworks/residency.mjs";

const PI_SETTINGS_RELATIVE_PATH = ".pi/agent/settings.json";
const PI_MODELS_RELATIVE_PATH = ".pi/agent/models.json";
export const PI_DATA_RELATIVE_DIR = ".nexus/pi";
export const PI_API_KEY_ENV_REF = "$FIREWORKS_API_KEY";
const PI_PROVIDER = "fireworks";
// The base URL Pi's built-in fireworks provider uses. Nexus only writes
// `baseUrl` when the account's residency needs another host.
const PI_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
const PI_MANAGED_BY = "fireconnect";
// Pi routes Foundry through a distinct custom provider (openai-completions) so
// it never collides with the built-in Fireworks provider.
export const PI_AZURE_PROVIDER = "fireworks-azure";
export const PI_AZURE_API_KEY_ENV_REF = `$${AZURE_API_KEY_ENV}`;
const NEXUS_PROVIDERS = [PI_PROVIDER, PI_AZURE_PROVIDER];
// Appended to a user's own `enabledModels`: Pi starts on the first scoped
// model when `defaultModel` falls outside it. `**` because ids contain `/`.
const PI_FIREWORKS_SCOPE = "fireworks/**";
const PI_AZURE_SCOPE = `${PI_AZURE_PROVIDER}/**`;
// A plan limited to the auto mix: Pi's own Fireworks catalog lists models the
// plan refuses, so the picker is scoped to the auto mix.
const PI_PLAN_SCOPE = `${PI_PROVIDER}/${fullFireworksResourceId(AUTO_MODEL_ID)}`;
// Written instead of PI_PLAN_SCOPE when the user has no scope of their own, so
// every other provider stays in the picker. Pi matches a pattern against
// `provider/id` and the bare id, and Fireworks ids start with `accounts/`. One
// pattern, since Pi warns at startup about a pattern that matches no model.
const PI_PLAN_AND_OTHER_PROVIDERS_SCOPE = `{${PI_PLAN_SCOPE},!(${PI_PROVIDER}|accounts)/**}`;
const NEXUS_SCOPE = [
  PI_FIREWORKS_SCOPE,
  PI_AZURE_SCOPE,
  PI_PLAN_SCOPE,
  PI_PLAN_AND_OTHER_PROVIDERS_SCOPE,
  "fireworks/accounts/fireworks/routers/*",
];

export function piSettingsPath(home, settingsPath = "") {
  return settingsPath || path.join(home, PI_SETTINGS_RELATIVE_PATH);
}

export function piAuthPath(home, authPath = "", settingsPath = "") {
  if (authPath) {
    return authPath;
  }
  if (settingsPath) {
    return path.join(path.dirname(settingsPath), "auth.json");
  }
  return path.join(home, ".pi/agent/auth.json");
}

export function piModelsPath(home, settingsPath = "") {
  if (settingsPath) {
    return path.join(path.dirname(settingsPath), "models.json");
  }
  return path.join(home, PI_MODELS_RELATIVE_PATH);
}

export function piDataDir(home, dataDir = "") {
  return dataDir || path.join(home, PI_DATA_RELATIVE_DIR);
}

function isNexusAuth(auth) {
  return auth?.[PI_PROVIDER]?.managedBy === PI_MANAGED_BY;
}

function matchesStoredPiKey(auth, key) {
  return auth?.[PI_PROVIDER]?.type === "api_key" && typeof key === "string"
    && key.trim() !== "" && auth[PI_PROVIDER].key === key.trim();
}

export function resolvePiApiKeyValue(key) {
  return key === PI_API_KEY_ENV_REF || key === "${FIREWORKS_API_KEY}"
    ? "" // env is not a credential source
    : key;
}

/**
 * Resolve Pi's Azure key reference ($AZURE_API_KEY / ${AZURE_API_KEY}) to the
 * real environment value. Pi uses the shell `$VAR` interpolation syntax, not the
 * `{env:VAR}` form that azure-core's `effectiveAzureApiKey` understands.
 * @param {string} key
 */
export function resolvePiAzureApiKeyValue(key) {
  if (!key) {
    return "";
  }
  if (key === PI_AZURE_API_KEY_ENV_REF || key === `\${${AZURE_API_KEY_ENV}}`) {
    return process.env[AZURE_API_KEY_ENV]?.trim() ?? "";
  }
  return key;
}

export function piAuthKeyMode(key) {
  if (!key) {
    return "missing";
  }
  return key === PI_API_KEY_ENV_REF || key === "${FIREWORKS_API_KEY}" ? "env-reference" : "literal";
}

/**
 * @param {string} key
 * @returns {"literal" | "env-reference" | "missing"}
 */
export function piAzureAuthKeyMode(key) {
  if (!key) {
    return "missing";
  }
  return key === PI_AZURE_API_KEY_ENV_REF || key === `\${${AZURE_API_KEY_ENV}}`
    ? "env-reference"
    : "literal";
}

export function piProviderStatus(settings) {
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : "";
  if (settings.defaultProvider === PI_AZURE_PROVIDER && model) {
    return "azure";
  }
  if (settings.defaultProvider === PI_PROVIDER && model) {
    return "fireworks";
  }
  if (settings.defaultProvider === PI_PROVIDER
    || settings.defaultProvider === PI_AZURE_PROVIDER) {
    return "custom";
  }
  return "default";
}

/**
 * BYOK header stored on the Nexus-managed fireworks provider (where the
 * firerouter-as-model config keeps x-anthropic-api-key).
 * @param {{ providers?: Record<string, { headers?: Record<string,string> }> }} modelsConfig
 * @returns {Record<string, string>}
 */
export function piStoredByokHeaders(modelsConfig) {
  return modelsConfig?.providers?.[PI_PROVIDER]?.headers ?? {};
}

/**
 * Drop saved provider keys from the Fireworks provider's `headers` in Pi's
 * `models.json`, after `nexus auto --unset anthropic-api-key` / `--unset openai-api-key`.
 * @param {{ modelsPath: string, headerNames: string[] }} opts
 * @returns {Promise<boolean>} whether models.json changed
 */
export async function removePiSavedProviderKeys({ modelsPath, headerNames }) {
  const modelsConfig = await readJsonFile(modelsPath);
  const provider = modelsConfig?.providers?.[PI_PROVIDER];
  const headers = omitHeaders(provider?.headers, headerNames);
  if (!headers) {
    return false;
  }
  const { headers: _dropped, ...rest } = provider;
  const next = {
    ...modelsConfig,
    providers: {
      ...modelsConfig.providers,
      [PI_PROVIDER]: Object.keys(headers).length ? { ...rest, headers } : rest,
    },
  };
  await writeJson(modelsPath, next, { mode: 0o600 });
  return true;
}

const MAX_PI_SETTINGS_BYTES = 1024 * 1024;

export async function readRegularPiSettings(filePath) {
  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NONBLOCK === "number") flags |= fsConstants.O_NONBLOCK;
  if (typeof fsConstants.O_NOFOLLOW === "number") flags |= fsConstants.O_NOFOLLOW;
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {};
    }
    if (error?.code === "ELOOP" || error?.code === "ENXIO") {
      throw new Error(`Refusing to read non-regular Pi settings file: ${filePath}`);
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(`Refusing to read non-regular Pi settings file: ${filePath}`);
    }
    if (stats.size > MAX_PI_SETTINGS_BYTES) {
      throw new Error(`Refusing to read oversized Pi settings file (> 1 MiB): ${filePath}`);
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PI_SETTINGS_BYTES) {
        throw new Error(`Refusing to read oversized Pi settings file (> 1 MiB): ${filePath}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").trim();
    if (!raw) {
      return {};
    }
    try {
      return JSON.parse(stripJsonComments(raw.replace(/^\uFEFF/, "")));
    } catch {
      throw new Error(`${filePath} is not valid JSON`);
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Return an actionable project-trust issue for `settingsPath` and, when a
 * custom settings path is used, Pi's canonical `~/.pi/agent/settings.json`
 * (probing the installed Pi version at most once).
 */
export async function piProjectTrustIssueForPaths({
  settings,
  settingsPath,
  home = "",
  env = process.env,
  retryCommand = "nexus pi on",
}) {
  const effectiveHome = home || env?.HOME || os.homedir();
  const resolvedSettings = settings === undefined && settingsPath
    ? await readRegularPiSettings(settingsPath)
    : settings;
  if (resolvedSettings?.defaultProjectTrust === "always") {
    return piProjectTrustIssue({
      settings: resolvedSettings,
      settingsPath,
      env,
      home: effectiveHome,
      retryCommand,
    });
  }
  if (effectiveHome) {
    const canonical = piSettingsPath(effectiveHome);
    if (!settingsPath || path.resolve(canonical) !== path.resolve(settingsPath)) {
      const canonicalSettings = await readRegularPiSettings(canonical);
      if (canonicalSettings?.defaultProjectTrust === "always") {
        return piProjectTrustIssue({
          settings: canonicalSettings,
          settingsPath: canonical,
          env,
          home: effectiveHome,
          retryCommand,
        });
      }
    }
  }
  return piProjectTrustIssue({
    settings: resolvedSettings,
    settingsPath,
    env,
    home: effectiveHome,
    retryCommand,
  });
}

async function clearPiConfigAfterRevocation(
  effectiveHome,
  resolvedSettingsPath,
  { keepCanonicalEnabled = false } = {},
) {
  if (!effectiveHome || !resolvedSettingsPath) return;
  const config = await readGlobalConfig(effectiveHome).catch(() => null);
  const entry = config?.harnesses?.[HARNESS.PI];
  if (!entry) return;
  const canonicalSettings = path.resolve(piSettingsPath(effectiveHome));
  const targetSettings = path.resolve(resolvedSettingsPath);
  if (targetSettings === canonicalSettings) {
    if (entry.enabled && !keepCanonicalEnabled) {
      await setHarnessState(effectiveHome, HARNESS.PI, { enabled: false }).catch(() => {});
    }
    return;
  }
  const updates = {};
  if (Array.isArray(entry.customPaths) && entry.customPaths.length > 0) {
    const remaining = entry.customPaths.filter((item) => {
      const itemPath = item?.settingsPath || item?.configPath;
      return !itemPath || path.resolve(itemPath) !== targetSettings;
    });
    if (remaining.length !== entry.customPaths.length) {
      updates.customPaths = remaining;
    }
  }
  if (entry.enabled && !keepCanonicalEnabled) {
    const canonicalAuth = await readJsonFile(piAuthPath(effectiveHome, "", canonicalSettings)).catch(() => ({}));
    const canonicalSettingsObj = await readRegularPiSettings(canonicalSettings).catch(() => ({}));
    const canonicalStillRouted = NEXUS_PROVIDERS.includes(canonicalSettingsObj?.defaultProvider)
      || isNexusAuth(canonicalAuth);
    if (!canonicalStillRouted) {
      updates.enabled = false;
    }
  }
  if (Object.keys(updates).length > 0) {
    await setHarnessState(effectiveHome, HARNESS.PI, updates).catch(() => {});
  }
}

function hasRecordedCustomPiPath(piConfig, { settingsPath = "", authPath = "", home = "" } = {}) {
  if (!Array.isArray(piConfig?.customPaths) || piConfig.customPaths.length === 0) return false;
  const resolvedSettings = settingsPath ? path.resolve(settingsPath) : "";
  const resolvedAuth = authPath ? path.resolve(authPath) : "";
  return piConfig.customPaths.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const rawSettings = entry.settingsPath || entry.configPath || "";
    if (typeof rawSettings === "string" && path.isAbsolute(rawSettings)) {
      const entrySettings = path.resolve(rawSettings);
      if (resolvedSettings && entrySettings === resolvedSettings) return true;
      if (resolvedAuth && path.resolve(piAuthPath(home, "", entrySettings)) === resolvedAuth) return true;
    }
    if (typeof entry.authPath === "string" && path.isAbsolute(entry.authPath) && resolvedAuth) {
      if (path.resolve(entry.authPath) === resolvedAuth) return true;
    }
    return false;
  });
}

function hasAuthSnapshotFireworksOwnership(authSnapshot, isAzureContext) {
  if (!authSnapshot) return false;
  if (typeof authSnapshot.written === "string" && authSnapshot.written.length > 0) {
    return true;
  }
  return !isAzureContext && authSnapshot.written === undefined && authSnapshot.snapshot?.existed === false;
}

function evaluatePiOwnership({
  settings = {},
  auth = {},
  authReadable = true,
  models = {},
  modelsReadable = true,
  authSnapshot = null,
  settingsSnapshot = null,
  modelsSnapshot = null,
  piConfig = null,
  profile = {},
  settingsPath = "",
  authPath = "",
  modelsPath = "",
  home = "",
  ignoreSpeculativeCustomPath = false,
}) {
  const isCanonicalPath = Boolean(
    home
      && settingsPath
      && path.resolve(settingsPath) === path.resolve(piSettingsPath(home)),
  );
  const hasRecordedCustom = ignoreSpeculativeCustomPath
    ? false
    : hasRecordedCustomPiPath(piConfig, { settingsPath, authPath, home });
  const hasAnyCustomPaths = Array.isArray(piConfig?.customPaths) && piConfig.customPaths.length > 0;
  const hasAnyRecordedAzurePaths = (Array.isArray(profile?.managedAzurePaths) && profile.managedAzurePaths.length > 0)
    || (Array.isArray(profile?.managedAzureConfigs) && profile.managedAzureConfigs.length > 0);
  const isCanonicalAzureConfig = isCanonicalPath
    && piConfig?.enabled === true
    && piConfig?.provider === "azure"
    && !hasAnyCustomPaths
    && !hasAnyRecordedAzurePaths;
  const isRecordedAzure = hasRecordedManagedAzurePath(profile, modelsPath);
  const isAzureContext = isRecordedAzure
    || settings?.defaultProvider === PI_AZURE_PROVIDER
    || isCanonicalAzureConfig;
  const hasAuthWriteSnapshot = hasAuthSnapshotFireworksOwnership(authSnapshot, isAzureContext);
  const hasDurableFireworksEvidence = hasAuthWriteSnapshot
    || (Boolean(settingsSnapshot) && !isAzureContext)
    || (hasRecordedCustom && !isAzureContext)
    || (isCanonicalPath && piConfig?.enabled === true && piConfig?.provider !== "azure");
  const hasDurableAzureEvidence = isRecordedAzure
    || Boolean(modelsSnapshot)
    || settings?.defaultProvider === PI_AZURE_PROVIDER
    || isCanonicalAzureConfig;
  const hasManagedFireworks = isNexusAuth(auth) || (
    (Boolean(auth?.[PI_PROVIDER]) && hasDurableFireworksEvidence)
    || (!authReadable && hasDurableFireworksEvidence)
  );
  const hasManagedByok = Boolean(
    (models?.providers?.[PI_PROVIDER]?.headers
      && Object.keys(models.providers[PI_PROVIDER].headers).length > 0
      && (hasManagedFireworks || modelsSnapshot))
    || (!modelsReadable && !isAzureContext && (hasManagedFireworks || hasDurableFireworksEvidence || Boolean(modelsSnapshot))),
  );
  const hasManagedAzure = (Boolean(models?.providers?.[PI_AZURE_PROVIDER]) || !modelsReadable)
    && hasDurableAzureEvidence;
  return {
    isCanonicalPath,
    hasRecordedCustom,
    isRecordedAzure,
    isAzureContext,
    hasAuthWriteSnapshot,
    hasDurableFireworksEvidence,
    hasManagedFireworks,
    hasManagedByok,
    hasManagedAzure,
  };
}

function hasRecordedManagedAzurePath(profile, modelsPath) {
  if (!modelsPath) return false;
  const resolved = path.resolve(modelsPath);
  if (Array.isArray(profile?.managedAzurePaths)
    && profile.managedAzurePaths.some((entry) => typeof entry === "string" && path.resolve(entry) === resolved)) {
    return true;
  }
  if (Array.isArray(profile?.managedAzureConfigs)
    && profile.managedAzureConfigs.some((entry) => typeof entry?.modelsPath === "string" && path.resolve(entry.modelsPath) === resolved)) {
    return true;
  }
  return false;
}

async function recordManagedAzurePath(home, config) {
  const modelsPath = typeof config === "string" ? config : config?.modelsPath;
  if (!home || !modelsPath) return;
  const profile = await readPiProfile(home).catch(() => ({}));
  const resolvedModels = path.resolve(modelsPath);
  const existingPaths = Array.isArray(profile?.managedAzurePaths) ? profile.managedAzurePaths : [];
  const nextPaths = existingPaths.some((entry) => typeof entry === "string" && path.resolve(entry) === resolvedModels)
    ? existingPaths
    : [...existingPaths, resolvedModels];
  const existingConfigs = Array.isArray(profile?.managedAzureConfigs) ? profile.managedAzureConfigs : [];
  let nextConfigs = existingConfigs;
  if (config && typeof config === "object" && typeof config.settingsPath === "string" && config.settingsPath.trim()) {
    const resolvedSettings = path.resolve(config.settingsPath.trim());
    const entry = {
      settingsPath: resolvedSettings,
      ...(typeof config.authPath === "string" && config.authPath.trim() ? { authPath: path.resolve(config.authPath.trim()) } : {}),
      modelsPath: resolvedModels,
      ...(typeof config.dataDir === "string" && config.dataDir.trim() ? { dataDir: path.resolve(config.dataDir.trim()) } : {}),
    };
    const filtered = existingConfigs.filter(
      (item) => !(typeof item?.settingsPath === "string" && path.resolve(item.settingsPath) === resolvedSettings
        && typeof item?.modelsPath === "string" && path.resolve(item.modelsPath) === resolvedModels),
    );
    nextConfigs = [...filtered, entry];
  }
  await writePiProfile(home, {
    ...profile,
    managedAzurePaths: nextPaths,
    ...(nextConfigs.length > 0 ? { managedAzureConfigs: nextConfigs } : {}),
  });
}

async function clearManagedAzurePath(home, modelsPath) {
  if (!home || !modelsPath) return;
  const profile = await readPiProfile(home).catch(() => ({}));
  const resolved = path.resolve(modelsPath);
  const hasPaths = Array.isArray(profile?.managedAzurePaths);
  const hasConfigs = Array.isArray(profile?.managedAzureConfigs);
  if (!hasPaths && !hasConfigs) return;
  const remainingPaths = hasPaths
    ? profile.managedAzurePaths.filter((entry) => typeof entry === "string" && path.resolve(entry) !== resolved)
    : [];
  const remainingConfigs = hasConfigs
    ? profile.managedAzureConfigs.filter((entry) => typeof entry?.modelsPath === "string" && path.resolve(entry.modelsPath) !== resolved)
    : [];
  if ((!hasPaths || remainingPaths.length === profile.managedAzurePaths.length)
    && (!hasConfigs || remainingConfigs.length === profile.managedAzureConfigs.length)) {
    return;
  }
  const next = { ...profile };
  if (remainingPaths.length > 0) {
    next.managedAzurePaths = remainingPaths;
  } else {
    delete next.managedAzurePaths;
  }
  if (remainingConfigs.length > 0) {
    next.managedAzureConfigs = remainingConfigs;
  } else {
    delete next.managedAzureConfigs;
  }
  await writePiProfile(home, next).catch(() => {});
}

export async function inferPiProviderWhenSettingsUnreadable({
  settingsPath = "",
  authPath = "",
  modelsPath = "",
  dataDir = "",
  home = "",
}) {
  const effectiveHome = home || os.homedir();
  const resolvedDataDir = dataDir || piDataDir(effectiveHome);
  let authReadable = true;
  const auth = authPath
    ? await readJsonFile(authPath).catch(() => {
      authReadable = false;
      return {};
    })
    : {};
  let modelsReadable = true;
  const models = modelsPath
    ? await readJsonFile(modelsPath).catch(() => {
      modelsReadable = false;
      return {};
    })
    : {};
  const authSnapshot = authPath
    ? await readSnapshot(resolvedDataDir, authPath, "auth").catch(() => null)
    : null;
  const settingsSnapshot = settingsPath
    ? await readSnapshot(resolvedDataDir, settingsPath, "settings").catch(() => null)
    : null;
  const modelsSnapshot = modelsPath
    ? await readSnapshot(resolvedDataDir, modelsPath, "models").catch(() => null)
    : null;
  const globalConfig = effectiveHome ? await readGlobalConfig(effectiveHome).catch(() => null) : null;
  const piConfig = globalConfig?.harnesses?.[HARNESS.PI];
  const profile = effectiveHome ? await readPiProfile(effectiveHome).catch(() => ({})) : {};
  const ownership = evaluatePiOwnership({
    auth,
    authReadable,
    models,
    modelsReadable,
    authSnapshot,
    settingsSnapshot,
    modelsSnapshot,
    piConfig,
    profile,
    settingsPath,
    authPath,
    modelsPath,
    home: effectiveHome,
  });
  if (ownership.hasManagedFireworks || ownership.hasManagedByok) return "fireworks";
  if (ownership.hasManagedAzure) return "azure";
  return "default";
}

function piSnapshotDataDirs(effectiveHome, resolvedDataDir, resolvedSettingsPath, resolvedModelsPath, piConfig, profile) {
  const candidateDataDirs = [resolvedDataDir];
  if (effectiveHome) {
    const defaultDir = piDataDir(effectiveHome);
    if (defaultDir && path.resolve(defaultDir) !== path.resolve(resolvedDataDir)) {
      candidateDataDirs.push(defaultDir);
    }
    if (Array.isArray(piConfig?.customPaths) && resolvedSettingsPath) {
      for (const item of piConfig.customPaths) {
        const itemSettings = item?.settingsPath || item?.configPath;
        if (typeof itemSettings === "string" && path.isAbsolute(itemSettings)
          && path.resolve(itemSettings) === path.resolve(resolvedSettingsPath)
          && typeof item?.dataDir === "string" && path.isAbsolute(item.dataDir)
          && !candidateDataDirs.some((d) => path.resolve(d) === path.resolve(item.dataDir))) {
          candidateDataDirs.push(path.resolve(item.dataDir));
        }
      }
    }
    if (Array.isArray(profile?.managedAzureConfigs)) {
      for (const item of profile.managedAzureConfigs) {
        const matchesSettings = resolvedSettingsPath
          && typeof item?.settingsPath === "string"
          && path.isAbsolute(item.settingsPath)
          && path.resolve(item.settingsPath) === path.resolve(resolvedSettingsPath);
        const matchesModels = resolvedModelsPath
          && typeof item?.modelsPath === "string"
          && path.isAbsolute(item.modelsPath)
          && path.resolve(item.modelsPath) === path.resolve(resolvedModelsPath);
        if ((matchesSettings || matchesModels)
          && typeof item?.dataDir === "string" && path.isAbsolute(item.dataDir)
          && !candidateDataDirs.some((d) => path.resolve(d) === path.resolve(item.dataDir))) {
          candidateDataDirs.push(path.resolve(item.dataDir));
        }
      }
    }
  }
  return candidateDataDirs;
}

async function revokeManagedPiOnTrustFailure({
  settingsPath = "",
  authPath = "",
  modelsPath = "",
  dataDir = "",
  home = "",
  forceRestoreIfRouted = false,
  ignoreSpeculativeCustomPath = false,
  deferConfigClear = false,
  initialProfile = null,
  alreadyRestoredAuth = false,
  alreadyRestoredModels = false,
  retiringKey,
  unattributedAuthPaths,
}) {
  const effectiveHome = home || os.homedir();
  const resolvedSettingsPath = settingsPath || piSettingsPath(effectiveHome);
  const resolvedAuthPath = authPath || piAuthPath(effectiveHome, "", resolvedSettingsPath);
  const resolvedModelsPath = modelsPath || piModelsPath(effectiveHome, resolvedSettingsPath);
  const resolvedDataDir = dataDir || piDataDir(effectiveHome);

  let settingsReadable = true;
  const settings = resolvedSettingsPath
    ? await readRegularPiSettings(resolvedSettingsPath).catch(() => {
      settingsReadable = false;
      return {};
    })
    : {};
  let authReadable = true;
  const auth = resolvedAuthPath
    ? await readJsonFile(resolvedAuthPath).catch(() => {
      authReadable = false;
      return {};
    })
    : {};
  let modelsReadable = true;
  const models = resolvedModelsPath
    ? await readJsonFile(resolvedModelsPath).catch(() => {
      modelsReadable = false;
      return {};
    })
    : {};
  const globalConfig = effectiveHome ? await readGlobalConfig(effectiveHome).catch(() => null) : null;
  const piConfig = globalConfig?.harnesses?.[HARNESS.PI];
  const profile = initialProfile ?? (effectiveHome ? await readPiProfile(effectiveHome).catch(() => ({})) : {});
  const candidateDataDirs = piSnapshotDataDirs(effectiveHome, resolvedDataDir, resolvedSettingsPath, resolvedModelsPath, piConfig, profile);
  const readSnapshotWithFallback = async (filePath, kind) => {
    if (!filePath) return { snapshot: null, dir: resolvedDataDir };
    for (const dir of candidateDataDirs) {
      const snap = await readSnapshot(dir, filePath, kind).catch(() => null);
      if (snap) return { snapshot: snap, dir };
    }
    return { snapshot: null, dir: resolvedDataDir };
  };
  const { snapshot: authSnapshot, dir: authSnapshotDir } = await readSnapshotWithFallback(resolvedAuthPath, "auth");
  const { snapshot: modelsSnapshot, dir: modelsSnapshotDir } = await readSnapshotWithFallback(resolvedModelsPath, "models");
  const { snapshot: settingsSnapshot, dir: settingsSnapshotDir } = await readSnapshotWithFallback(resolvedSettingsPath, "settings");
  const savedAuthEntry = parseLoose(authSnapshot?.snapshot?.raw)?.[PI_PROVIDER];
  const savedAuth = savedAuthEntry != null;
  const withheldAuthFingerprint = savedPiAuthFingerprint(savedAuthEntry) ?? authSnapshot?.withheldAuthFingerprint;
  const matchesWithheldAuth = (current) => withheldAuthFingerprint !== undefined
    && savedPiAuthFingerprint(current?.[PI_PROVIDER]) === withheldAuthFingerprint;
  const hasWithheldAuth = matchesWithheldAuth(auth);
  const savedModels = hasSavedPiModelCredentials(parseLoose(modelsSnapshot?.snapshot?.raw));
  const redactSnapshots = async () => {
    let withheldCredentials = savedAuth || savedModels;
    let snapshotCleanupFailed = false;
    for (const dir of candidateDataDirs) {
      for (const [filePath, label] of [[resolvedAuthPath, "auth"], [resolvedModelsPath, "models"]]) {
        if (!filePath) continue;
        try {
          if (await redactPiSnapshot(dir, filePath, label)) withheldCredentials = true;
        } catch {
          snapshotCleanupFailed = true;
        }
      }
    }
    return { withheldCredentials, snapshotCleanupFailed };
  };
  const {
    hasAuthWriteSnapshot,
    hasManagedFireworks,
    hasManagedByok,
    hasManagedAzure,
  } = evaluatePiOwnership({
    settings,
    auth,
    authReadable,
    models,
    modelsReadable,
    authSnapshot,
    settingsSnapshot,
    modelsSnapshot,
    piConfig,
    profile,
    settingsPath: resolvedSettingsPath,
    authPath: resolvedAuthPath,
    modelsPath: resolvedModelsPath,
    home: effectiveHome,
    ignoreSpeculativeCustomPath,
  });
  const hasRoutedSettings = forceRestoreIfRouted && (
    NEXUS_PROVIDERS.includes(settings?.defaultProvider)
    || Boolean(settingsSnapshot)
  );
  const retryMarker = piAuthRetryMarker(effectiveHome, resolvedAuthPath);
  const pendingAuth = await hasPiAuthRetryMarker(effectiveHome, resolvedAuthPath);
  const markedAuth = isNexusAuth(auth);
  const unmarkedKey = !markedAuth && auth?.[PI_PROVIDER]?.type === "api_key";
  const compareStoredKey = authSnapshot && authSnapshot.written === undefined && unmarkedKey;
  const resolvedAuthKey = path.resolve(resolvedAuthPath);
  const alreadyUnattributed = unattributedAuthPaths.has(resolvedAuthKey);
  if (!hasManagedFireworks && !hasManagedByok && !hasManagedAzure && !hasRoutedSettings && !pendingAuth
    && !hasWithheldAuth && !alreadyUnattributed && !(compareStoredKey && settingsSnapshot)) {
    const cleanup = await redactSnapshots();
    return { hadManaged: cleanup.snapshotCleanupFailed, revoked: false, settingsPath: resolvedSettingsPath, modelsPath: resolvedModelsPath, ...cleanup };
  }
  const verifyStoredKey = compareStoredKey || (pendingAuth && !markedAuth);
  const storedKey = verifyStoredKey
    ? await getSecretReadOnly(effectiveHome, { fresh: true }).catch(() => undefined)
    : null;
  const keyStoreUnreadable = storedKey === undefined || typeof storedKey === "symbol"
    || (!storedKey && Boolean(getLastSecretReadError()));
  const missingStoredKey = Boolean(compareStoredKey && !keyStoreUnreadable && !storedKey?.trim());
  const matchesLegacyKey = (current) => matchesStoredPiKey(current, storedKey)
    || (compareStoredKey && matchesStoredPiKey(current, retiringKey));
  const unattributedAuth = alreadyUnattributed || Boolean((compareStoredKey || (pendingAuth && unmarkedKey))
    && !keyStoreUnreadable && storedKey?.trim() && !matchesLegacyKey(auth));
  const unverifiedAuth = !unattributedAuth
    && (missingStoredKey || Boolean(verifyStoredKey && keyStoreUnreadable));
  let retryProgressWriteFailed = false;
  if (unattributedAuth) {
    unattributedAuthPaths.add(resolvedAuthKey);
    if (!pendingAuth) {
      try {
        await writePrivateFileAtomic(retryMarker, "", { root: path.dirname(piDataDir(effectiveHome)) });
      } catch {
        retryProgressWriteFailed = true;
      }
    }
  }
  const authPending = unverifiedAuth || unattributedAuth;
  let authRemovalFailed = false;
  if (unverifiedAuth) {
    if (compareStoredKey) {
      try {
        await removeUnverifiedPiAuth(resolvedAuthPath, auth[PI_PROVIDER], retryMarker, effectiveHome);
      } catch {
        authRemovalFailed = true;
      }
    }
  }
  const ownsLiveAuth = (current) => isNexusAuth(current)
    || (compareStoredKey ? matchesLegacyKey(current) : Boolean(current?.[PI_PROVIDER]));
  const verifiedLegacyAuth = compareStoredKey && matchesLegacyKey(auth);

  let restoredAuthFromSnapshot = Boolean(alreadyRestoredAuth);
  if (!authPending && !restoredAuthFromSnapshot && !authReadable && hasManagedFireworks && resolvedAuthPath && hasAuthWriteSnapshot && authSnapshot?.snapshot) {
    try {
      if (authSnapshot.snapshot.existed && typeof authSnapshot.snapshot.raw === "string") {
        await mkdir(path.dirname(resolvedAuthPath), { recursive: true });
        const raw = savedAuth ? JSON.stringify(withoutSavedPiAuth(parseLoose(authSnapshot.snapshot.raw))) : authSnapshot.snapshot.raw;
        await writeFileAtomic(resolvedAuthPath, raw, { mode: authSnapshot.mode || 0o600 });
        restoredAuthFromSnapshot = true;
      } else if (authSnapshot.snapshot.existed === false) {
        try {
          await unlink(resolvedAuthPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        restoredAuthFromSnapshot = true;
      }
    } catch {
      // Leave restoredAuthFromSnapshot false so final verification fails closed.
    }
  }

  let restoredModelsFromSnapshot = Boolean(alreadyRestoredModels);
  if (!restoredModelsFromSnapshot && !modelsReadable && (hasManagedByok || hasManagedAzure || hasManagedFireworks) && resolvedModelsPath && modelsSnapshot?.snapshot) {
    try {
      if (modelsSnapshot.snapshot.existed && typeof modelsSnapshot.snapshot.raw === "string") {
        await mkdir(path.dirname(resolvedModelsPath), { recursive: true });
        const raw = savedModels ? JSON.stringify(withoutSavedPiModelCredentials(parseLoose(modelsSnapshot.snapshot.raw))) : modelsSnapshot.snapshot.raw;
        await writeFileAtomic(resolvedModelsPath, raw, { mode: modelsSnapshot.mode || 0o600 });
        restoredModelsFromSnapshot = true;
      } else if (modelsSnapshot.snapshot.existed === false) {
        try {
          await unlink(resolvedModelsPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        restoredModelsFromSnapshot = true;
      }
    } catch {
      // Leave restoredModelsFromSnapshot false so final verification fails closed.
    }
  }

  let disabledCleanly = false;
  if (settingsReadable) {
    try {
      const outcome = await disablePiFireworks({
        settingsPath: resolvedSettingsPath,
        authPath: resolvedAuthPath,
        modelsPath: resolvedModelsPath,
        dataDir: resolvedDataDir,
        settingsDataDir: settingsSnapshotDir,
        authDataDir: authSnapshotDir,
        modelsDataDir: modelsSnapshotDir,
        skipAuthRestore: authPending || restoredAuthFromSnapshot,
        skipModelsRestore: restoredModelsFromSnapshot,
        mergeLegacySnapshot: true,
        matchesLegacyKey,
        withholdSavedAuth: savedAuth,
        withholdSavedModels: savedModels,
        home: effectiveHome,
      });
      disabledCleanly = outcome?.changed === true;
    } catch {
      // Fall through to ensure managed credentials themselves are still removed.
    }
  }
  if (!disabledCleanly && settingsReadable && resolvedSettingsPath
    && (NEXUS_PROVIDERS.includes(settings?.defaultProvider) || Boolean(settingsSnapshot))) {
    try {
      await restoreFile(settingsSnapshotDir, resolvedSettingsPath, "settings", (current, before, backup) => (
        restorePiSettings(current, settingsSnapshot ? before : (profile.previous ?? {}), backup?.written === undefined)
      ), undefined, { mergeLegacySnapshot: true });
      await removePiExtension(resolvedSettingsPath).catch(() => {});
    } catch {
      // Best-effort route disable when disablePiFireworks failed on malformed sibling files.
    }
  }
  restoredAuthFromSnapshot = restoredAuthFromSnapshot || (disabledCleanly && Boolean(authSnapshot)
    && (isNexusAuth(auth) || (compareStoredKey && ownsLiveAuth(auth))));
  restoredModelsFromSnapshot = restoredModelsFromSnapshot || (disabledCleanly && Boolean(modelsSnapshot));

  if (!authPending && !restoredAuthFromSnapshot && (hasManagedFireworks || verifiedLegacyAuth || hasWithheldAuth) && resolvedAuthPath) {
    const afterAuth = await readJsonFile(resolvedAuthPath).catch(() => ({}));
    if (matchesWithheldAuth(afterAuth) || ((hasManagedFireworks || verifiedLegacyAuth) && ownsLiveAuth(afterAuth))) {
      const { [PI_PROVIDER]: _removed, ...rest } = afterAuth;
      if (Object.keys(rest).length === 0) {
        await unlink(resolvedAuthPath).catch(() => {});
      } else {
        await writeJson(resolvedAuthPath, rest, { mode: 0o600 }).catch(() => {});
      }
    }
  }

  if (!restoredModelsFromSnapshot && (hasManagedFireworks || hasManagedByok) && resolvedModelsPath) {
    const afterModels = await readJsonFile(resolvedModelsPath).catch(() => ({}));
    if (afterModels?.providers?.[PI_PROVIDER]) {
      const { [PI_PROVIDER]: _removedFireworks, ...restProviders } = afterModels.providers;
      const nextModels = { ...afterModels };
      if (Object.keys(restProviders).length === 0) {
        delete nextModels.providers;
      } else {
        nextModels.providers = restProviders;
      }
      if (Object.keys(nextModels).length === 0) {
        await unlink(resolvedModelsPath).catch(() => {});
      } else {
        await writeJson(resolvedModelsPath, nextModels, { mode: 0o600 }).catch(() => {});
      }
    }
  }

  if (!restoredModelsFromSnapshot && hasManagedAzure && resolvedModelsPath) {
    const afterModels = await readJsonFile(resolvedModelsPath).catch(() => ({}));
    if (afterModels?.providers?.[PI_AZURE_PROVIDER]) {
      const { [PI_AZURE_PROVIDER]: _removedAzure, ...restProviders } = afterModels.providers;
      const nextModels = { ...afterModels };
      if (Object.keys(restProviders).length === 0) {
        delete nextModels.providers;
      } else {
        nextModels.providers = restProviders;
      }
      if (Object.keys(nextModels).length === 0) {
        await unlink(resolvedModelsPath).catch(() => {});
      } else {
        await writeJson(resolvedModelsPath, nextModels, { mode: 0o600 }).catch(() => {});
      }
    }
  }

  if (!settingsReadable && (hasManagedFireworks || hasManagedByok) && resolvedSettingsPath) {
    await removePiExtension(resolvedSettingsPath).catch(() => {});
  }

  let finalAuthReadable = true;
  const finalAuth = resolvedAuthPath
    ? await readJsonFile(resolvedAuthPath).catch(() => {
      finalAuthReadable = false;
      return {};
    })
    : {};
  let finalModelsReadable = true;
  const finalModels = resolvedModelsPath
    ? await readJsonFile(resolvedModelsPath).catch(() => {
      finalModelsReadable = false;
      return {};
    })
    : {};
  const stillHasFireworks = (withheldAuthFingerprint !== undefined && (!finalAuthReadable || matchesWithheldAuth(finalAuth)))
    || ((verifiedLegacyAuth || (!restoredAuthFromSnapshot && hasManagedFireworks))
      && (!finalAuthReadable || ownsLiveAuth(finalAuth)));
  const stillHasByok = (hasManagedFireworks || hasManagedByok || savedModels)
    && (!finalModelsReadable || hasPiModelCredentials(finalModels, PI_PROVIDER));
  const stillHasAzure = (hasManagedAzure || savedModels)
    && (!finalModelsReadable || hasPiModelCredentials(finalModels, PI_AZURE_PROVIDER)
      || (!restoredModelsFromSnapshot && Boolean(finalModels?.providers?.[PI_AZURE_PROVIDER])));
  const cleanup = await redactSnapshots();
  if (unverifiedAuth && disabledCleanly && !authRemovalFailed
    && !stillHasFireworks && !stillHasByok && !stillHasAzure && !cleanup.snapshotCleanupFailed) {
    const restored = readRestoredPiRetryConfigs(retryMarker);
    restored.add(piRetryConfigId(resolvedSettingsPath, resolvedModelsPath));
    try {
      await writePrivateFileAtomic(retryMarker, [...restored].join("\n"), { root: path.dirname(piDataDir(effectiveHome)) });
    } catch {
      retryProgressWriteFailed = true;
    }
  }
  if (!authPending && !stillHasFireworks && !stillHasByok && !stillHasAzure && !cleanup.snapshotCleanupFailed) {
    for (const dir of candidateDataDirs) {
      for (const [filePath, label] of [[resolvedAuthPath, "auth"], [resolvedModelsPath, "models"], [resolvedSettingsPath, "settings"]]) {
        if (!filePath) continue;
        await retirePiSnapshot(dir, filePath, label).catch((error) => {
          if (error.code !== "ENOENT") cleanup.snapshotCleanupFailed = true;
        });
      }
    }
    if (!cleanup.snapshotCleanupFailed && pendingAuth) {
      await unlink(retryMarker).catch((error) => {
        if (error.code !== "ENOENT") cleanup.snapshotCleanupFailed = true;
      });
    }
  }
  const revoked = !authPending && !stillHasFireworks && !stillHasByok && !stillHasAzure && !cleanup.snapshotCleanupFailed;
  if (revoked && !deferConfigClear) {
    await clearManagedAzurePath(effectiveHome, resolvedModelsPath);
    await clearPiConfigAfterRevocation(effectiveHome, resolvedSettingsPath);
    await clearPiLegacyOwnership(effectiveHome, candidateDataDirs);
  }
  return {
    hadManaged: true,
    revoked,
    settingsPath: resolvedSettingsPath,
    modelsPath: resolvedModelsPath,
    dataDirs: candidateDataDirs,
    restoredAuthFromSnapshot: restoredAuthFromSnapshot && !stillHasFireworks,
    restoredModelsFromSnapshot,
    unattributedAuth,
    unverifiedAuth,
    missingStoredKey,
    authRemovalFailed,
    unverifiedAuthRemoved: unverifiedAuth && !authRemovalFailed,
    retryProgressWriteFailed,
    ...cleanup,
  };
}

async function discoverSiblingPiConfigs(effectiveHome, alreadyHandled, initialProfile = null) {
  if (!effectiveHome) return [];
  const found = [];
  const handled = new Set(alreadyHandled);
  const bySettings = new Map();
  const add = (candidate, overrides = {}) => {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return;
    const resolved = path.resolve(candidate);
    if (handled.has(resolved)) return;
    const authPath = typeof overrides.authPath === "string" && path.isAbsolute(overrides.authPath) ? path.resolve(overrides.authPath) : "";
    const modelsPath = typeof overrides.modelsPath === "string" && path.isAbsolute(overrides.modelsPath) ? path.resolve(overrides.modelsPath) : "";
    const dataDir = typeof overrides.dataDir === "string" && path.isAbsolute(overrides.dataDir) ? path.resolve(overrides.dataDir) : "";
    const existing = bySettings.get(resolved);
    if (existing) {
      if (!existing.authPath && authPath) existing.authPath = authPath;
      if (!existing.modelsPath && modelsPath) existing.modelsPath = modelsPath;
      if (!existing.dataDir && dataDir) existing.dataDir = dataDir;
      return;
    }
    const entry = {
      settingsPath: resolved,
      authPath,
      modelsPath,
      dataDir,
    };
    bySettings.set(resolved, entry);
    found.push(entry);
  };
  const globalConfig = await readGlobalConfig(effectiveHome).catch(() => null);
  const customPaths = globalConfig?.harnesses?.[HARNESS.PI]?.customPaths;
  if (Array.isArray(customPaths)) {
    for (const item of customPaths) {
      add(item?.settingsPath || item?.configPath, {
        authPath: item?.authPath,
        modelsPath: item?.modelsPath,
        dataDir: item?.dataDir,
      });
    }
  }
  const dataDir = piDataDir(effectiveHome);
  const names = await readdir(dataDir).catch(() => []);
  for (const name of names) {
    if (!/^settings-backup\.[0-9a-f]{16}\.json$/.test(name)) continue;
    const fullPath = path.join(dataDir, name);
    const stats = await stat(fullPath).catch(() => null);
    if (!stats?.isFile()) continue;
    const backup = await readJsonFile(fullPath).catch(() => ({}));
    add(backup?.filePath);
  }
  const profile = initialProfile ?? await readPiProfile(effectiveHome).catch(() => ({}));
  const coveredModels = new Set();
  if (Array.isArray(profile?.managedAzureConfigs)) {
    for (const entry of profile.managedAzureConfigs) {
      if (typeof entry?.modelsPath === "string" && path.isAbsolute(entry.modelsPath)) {
        coveredModels.add(path.resolve(entry.modelsPath));
      }
      if (typeof entry?.settingsPath === "string" && path.isAbsolute(entry.settingsPath)) {
        add(entry.settingsPath, {
          authPath: entry.authPath,
          modelsPath: entry.modelsPath,
          dataDir: entry.dataDir,
        });
      }
    }
  }
  if (Array.isArray(profile?.managedAzurePaths)) {
    for (const modelsPath of profile.managedAzurePaths) {
      if (typeof modelsPath === "string" && path.isAbsolute(modelsPath)) {
        if (coveredModels.has(path.resolve(modelsPath))) continue;
        add(path.join(path.dirname(modelsPath), "settings.json"), { modelsPath });
      }
    }
  }
  return found;
}

/**
 * Verify Pi's project-trust gate against `settingsPath` and, when a custom
 * settings path is used, also against Pi's canonical `~/.pi/agent/settings.json`
 * (which Pi itself reads when loading extensions). When trust fails and Nexus
 * previously stored a managed Fireworks or Azure credential, revoke/restore it
 * so unsafe project extensions cannot read the stale key.
 */
export async function assertPiProjectTrustForPaths(options) {
  let issue = "";
  let checkError = null;
  let resolvedSettings = options.settings;
  try {
    if (resolvedSettings === undefined && options.settingsPath) {
      resolvedSettings = await readRegularPiSettings(options.settingsPath);
    }
    issue = await piProjectTrustIssueForPaths({ ...options, settings: resolvedSettings });
  } catch (error) {
    checkError = error;
  }
  if (issue || checkError) {
    const effectiveHome = options.home || options.env?.HOME || os.homedir();
    const initialProfile = effectiveHome ? await readPiProfile(effectiveHome).catch(() => ({})) : {};
    const canonicalSettings = effectiveHome ? piSettingsPath(effectiveHome) : "";
    const resolvedSettingsPath = options.settingsPath || canonicalSettings;
    const handledSettings = new Set(
      [resolvedSettingsPath, canonicalSettings].filter(Boolean).map((p) => path.resolve(p)),
    );
    const siblingConfigs = await discoverSiblingPiConfigs(effectiveHome, handledSettings, initialProfile);
    const unattributedAuthPaths = new Set();
    const selectedRevocation = await revokeManagedPiOnTrustFailure({
      settingsPath: options.settingsPath,
      authPath: options.authPath,
      modelsPath: options.modelsPath,
      dataDir: options.dataDir,
      home: effectiveHome,
      ignoreSpeculativeCustomPath: Boolean(options.ignoreSpeculativeCustomPath),
      deferConfigClear: true,
      initialProfile,
      retiringKey: options.retiringKey,
      unattributedAuthPaths,
    });
    const selectedAuthPath = options.authPath || (resolvedSettingsPath ? piAuthPath(effectiveHome, "", resolvedSettingsPath) : "");
    const canonicalAuthPath = canonicalSettings ? piAuthPath(effectiveHome, "", canonicalSettings) : "";
    const selectedModelsPath = options.modelsPath || (resolvedSettingsPath ? piModelsPath(effectiveHome, resolvedSettingsPath) : "");
    const canonicalModelsPath = canonicalSettings ? piModelsPath(effectiveHome, canonicalSettings) : "";
    const revokedStoragePaths = new Set();
    const restoredAuthPaths = new Set();
    const restoredModelsPaths = new Set();
    const recordRevokedStorage = (revocation, authP, modelsP) => {
      if (!revocation?.hadManaged) return;
      if (authP) {
        const resolved = path.resolve(authP);
        revokedStoragePaths.add(resolved);
        if (revocation.restoredAuthFromSnapshot) restoredAuthPaths.add(resolved);
      }
      if (modelsP) {
        const resolved = path.resolve(modelsP);
        revokedStoragePaths.add(resolved);
        if (revocation.restoredModelsFromSnapshot) restoredModelsPaths.add(resolved);
      }
    };
    const sharesRevokedStorage = (authP, modelsP) => Boolean(
      (authP && revokedStoragePaths.has(path.resolve(authP)))
      || (modelsP && revokedStoragePaths.has(path.resolve(modelsP))),
    );
    recordRevokedStorage(selectedRevocation, selectedAuthPath, selectedModelsPath);
    const canonicalRevocation = canonicalSettings
      && resolvedSettingsPath
      && path.resolve(canonicalSettings) !== path.resolve(resolvedSettingsPath)
      ? await revokeManagedPiOnTrustFailure({
        settingsPath: canonicalSettings,
        home: effectiveHome,
        forceRestoreIfRouted: sharesRevokedStorage(canonicalAuthPath, canonicalModelsPath),
        deferConfigClear: true,
        initialProfile,
        retiringKey: options.retiringKey,
        unattributedAuthPaths,
        alreadyRestoredAuth: Boolean(canonicalAuthPath && restoredAuthPaths.has(path.resolve(canonicalAuthPath))),
        alreadyRestoredModels: Boolean(canonicalModelsPath && restoredModelsPaths.has(path.resolve(canonicalModelsPath))),
      })
      : { hadManaged: false, revoked: false, settingsPath: canonicalSettings };
    recordRevokedStorage(canonicalRevocation, canonicalAuthPath, canonicalModelsPath);
    const siblingRevocations = [];
    for (const sibling of siblingConfigs) {
      const siblingAuthPath = sibling.authPath || piAuthPath(effectiveHome, "", sibling.settingsPath);
      const siblingModelsPath = sibling.modelsPath || piModelsPath(effectiveHome, sibling.settingsPath);
      const siblingRevocation = await revokeManagedPiOnTrustFailure({
        settingsPath: sibling.settingsPath,
        authPath: sibling.authPath,
        modelsPath: sibling.modelsPath,
        dataDir: sibling.dataDir,
        home: effectiveHome,
        forceRestoreIfRouted: sharesRevokedStorage(siblingAuthPath, siblingModelsPath),
        deferConfigClear: true,
        initialProfile,
        retiringKey: options.retiringKey,
        unattributedAuthPaths,
        alreadyRestoredAuth: Boolean(siblingAuthPath && restoredAuthPaths.has(path.resolve(siblingAuthPath))),
        alreadyRestoredModels: Boolean(siblingModelsPath && restoredModelsPaths.has(path.resolve(siblingModelsPath))),
      });
      recordRevokedStorage(siblingRevocation, siblingAuthPath, siblingModelsPath);
      siblingRevocations.push(siblingRevocation);
    }
    const allRevocations = [selectedRevocation, canonicalRevocation, ...siblingRevocations];
    const remaining = allRevocations.filter((r) => r.hadManaged && !r.revoked);
    const remainingModels = new Set(remaining.filter((r) => r.modelsPath).map((r) => path.resolve(r.modelsPath)));
    const resolvedCanonicalSettings = canonicalSettings ? path.resolve(canonicalSettings) : "";
    const canonicalStillManaged = remaining.some((r) => (
      r.settingsPath
      && resolvedCanonicalSettings
      && path.resolve(r.settingsPath) === resolvedCanonicalSettings
    ));
    for (const r of allRevocations) {
      if (r.revoked) {
        if (r.modelsPath && !remainingModels.has(path.resolve(r.modelsPath))) {
          await clearManagedAzurePath(effectiveHome, r.modelsPath);
        }
        if (r.settingsPath) {
          await clearPiConfigAfterRevocation(effectiveHome, r.settingsPath, {
            keepCanonicalEnabled: canonicalStillManaged,
          });
        }
      }
    }
    const anyRevoked = allRevocations.some((r) => r.revoked);
    const revoked = anyRevoked && remaining.length === 0;
    if (revoked) {
      await clearPiLegacyOwnership(effectiveHome, allRevocations.flatMap((r) => r.dataDirs ?? []));
    }
    const baseMessage = issue || (checkError instanceof Error ? checkError.message : String(checkError));
    const recoveryNotice = allRevocations.some((r) => r.snapshotCleanupFailed)
      ? " Nexus could not clean up Pi recovery snapshots; avoid launching Pi until revocation completes."
      : allRevocations.some((r) => r.withheldCredentials)
        ? " Saved Fireworks credentials were not restored and were removed from recovery snapshots; re-enter them only after verifying Pi project trust."
        : "";
    const removalNotice = allRevocations.some((r) => r.unverifiedAuthRemoved)
      ? " Nexus removed the unverified credential from Pi without making a copy. To use it again, re-enter it only after verifying Pi project trust."
      : "";
    const removalFailure = allRevocations.some((r) => r.authRemovalFailed)
      ? " Nexus could not remove the unverified credential; avoid launching Pi until revocation completes."
      : "";
    const retryProgressNotice = allRevocations.some((r) => r.retryProgressWriteFailed)
      ? " Nexus could not save Pi auth retry progress; complete revocation before re-enabling Nexus routing."
      : "";
    const verificationRetry = allRevocations.some((r) => r.unverifiedAuth && !r.missingStoredKey)
      ? " Revocation is incomplete; restore access to the key store and retry."
      : " Revocation is incomplete; retry to confirm removal.";
    const verificationNotice = allRevocations.some((r) => r.unverifiedAuth)
      ? " Nexus could not verify the unmarked Fireworks credential against its key store."
        + removalNotice + removalFailure + verificationRetry
      : "";
    const attributionNotice = allRevocations.some((r) => r.unattributedAuth)
      ? " Pi auth revocation is incomplete: Nexus left an unmarked Fireworks entry it could not identify."
        + " Explicitly remove it from Pi or rotate it to the current Nexus key, then retry before launching Pi."
      : "";
    const error = new Error(
      (revoked ? `${baseMessage} Existing Nexus Pi routing was removed.` : baseMessage)
        + recoveryNotice + verificationNotice + attributionNotice + retryProgressNotice,
    );
    error.code = revoked ? "PI_PROJECT_TRUST_REVOKED" : "PI_PROJECT_TRUST_FAILED";
    throw error;
  }
  return resolvedSettings ?? {};
}

/**
 * Re-bake the Fireworks key literal in Pi's `auth.json` after a `login`/
 * rotation. Converts legacy env-reference auth to a literal.
 * @param {{
 *   authPath: string,
 *   fireworksKey: string,
 *   retiringKey?: string,
 *   settingsPath?: string,
 *   modelsPath?: string,
 *   dataDir?: string,
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} opts
 * @returns {Promise<boolean>}
 */
export async function refreshPiGatewayKey({
  authPath,
  fireworksKey,
  retiringKey,
  settingsPath = "",
  modelsPath = "",
  dataDir = "",
  home = "",
  env = process.env,
}) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const resolvedSettingsPath = settingsPath || path.join(path.dirname(authPath), "settings.json");
  let auth;
  try {
    auth = await readJsonFile(authPath);
  } catch (error) {
    await assertPiProjectTrustForPaths({
      settingsPath: resolvedSettingsPath,
      authPath,
      modelsPath,
      dataDir,
      home,
      env,
      retiringKey,
    });
    throw error;
  }
  const entry = auth?.[PI_PROVIDER];
  if (entry?.managedBy !== PI_MANAGED_BY) {
    const resolvedModelsPath = modelsPath || (resolvedSettingsPath ? piModelsPath(home, resolvedSettingsPath) : "");
    const resolvedDataDir = dataDir || (home ? piDataDir(home) : "");
    let modelsReadable = true;
    const models = resolvedModelsPath
      ? await readJsonFile(resolvedModelsPath).catch(() => {
        modelsReadable = false;
        return {};
      })
      : {};
    const settings = resolvedSettingsPath
      ? await readRegularPiSettings(resolvedSettingsPath).catch(() => ({}))
      : {};
    const profile = home ? await readPiProfile(home).catch(() => ({})) : {};
    const authSnapshot = resolvedDataDir
      ? await readSnapshot(resolvedDataDir, authPath, "auth").catch(() => null)
      : null;
    const settingsSnapshot = resolvedSettingsPath && resolvedDataDir
      ? await readSnapshot(resolvedDataDir, resolvedSettingsPath, "settings").catch(() => null)
      : null;
    const modelsSnapshot = resolvedModelsPath && resolvedDataDir
      ? await readSnapshot(resolvedDataDir, resolvedModelsPath, "models").catch(() => null)
      : null;
    const globalConfig = home ? await readGlobalConfig(home).catch(() => null) : null;
    const piConfig = globalConfig?.harnesses?.[HARNESS.PI];
    const {
      hasManagedFireworks,
      hasManagedAzure,
      hasManagedByok,
    } = evaluatePiOwnership({
      settings,
      auth,
      models,
      modelsReadable,
      authSnapshot,
      settingsSnapshot,
      modelsSnapshot,
      piConfig,
      profile,
      settingsPath: resolvedSettingsPath,
      authPath,
      modelsPath: resolvedModelsPath,
      home,
    });
    if (hasManagedFireworks || hasManagedAzure || hasManagedByok || await hasPiAuthRetryMarker(home, authPath)) {
      await assertPiProjectTrustForPaths({
        settingsPath: resolvedSettingsPath,
        authPath,
        modelsPath: resolvedModelsPath,
        dataDir: resolvedDataDir,
        home,
        env,
        retiringKey,
      });
      if ((hasManagedFireworks || hasManagedAzure || hasManagedByok)
        && authSnapshot && authSnapshot.written === undefined
        && matchesStoredPiKey(auth, retiringKey)) {
        const next = { ...auth, [PI_PROVIDER]: { ...entry, key } };
        await writeJson(authPath, next, { mode: 0o600 });
        return true;
      }
    }
    return false;
  }
  await assertPiProjectTrustForPaths({
    settingsPath: resolvedSettingsPath,
    authPath,
    modelsPath,
    dataDir,
    home,
    env,
    retiringKey,
  });
  const mode = piAuthKeyMode(typeof entry.key === "string" ? entry.key : "");
  const needsUpdate = mode === "env-reference"
    || (typeof entry.key === "string" && isFireworksShapedKey(entry.key) && entry.key !== key);
  if (!needsUpdate) {
    return false;
  }
  const next = { ...auth, [PI_PROVIDER]: { ...entry, key } };
  await writeJson(authPath, next, { mode: 0o600 });
  return true;
}

export function piAzureCurrentModelId(settings) {
  if (settings.defaultProvider === PI_AZURE_PROVIDER
    && typeof settings.defaultModel === "string"
    && settings.defaultModel) {
    return settings.defaultModel;
  }
  return null;
}

/**
 * Build a Pi models.json entry for a Microsoft Foundry deployment.
 * Foundry deployment names are absent from Pi's built-in catalog, so
 * contextWindow/maxTokens must come from the mapped Fireworks model specs.
 * @param {string} deploymentName
 */
function buildPiAzureModelEntry(deploymentName) {
  const limits = lookupAzureFoundryModelLimits(deploymentName);
  return {
    id: deploymentName,
    input: fireworksInputModalities(limits),
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
  };
}


/*
 * The integration. Nexus owns exactly these keys and nothing else:
 *   auth.json      `fireworks` (the API key)
 *   models.json    `providers.fireworks` (rows for our models Pi's catalog
 *                  lacks, plus headers)
 *                  or `providers["fireworks-azure"]`
 *   settings.json  `defaultProvider` / `defaultModel`
 * `off` deletes those keys and puts back the previous default.
 */

/**
 * Pi ships and refreshes its own Fireworks catalog with per-model `api`,
 * `compat` and `thinkingLevelMap`. A models.json row with the same id
 * replaces Pi's row and drops that tuning. These ids are never in Pi's
 * catalog: the auto mixes, FireRouter, and custom deployments.
 * @param {string} id
 */
export function isPiNexusOnlyModelId(id) {
  const canonical = piFireworksModelId(id);
  return Boolean(canonical) && (isAutoModelId(canonical)
    || isFirerouterModelPattern(canonical)
    || !canonical.startsWith("accounts/fireworks/"));
}

function piFireworksModelId(modelId) {
  const ref = fullFireworksResourceId(modelId);
  return isGemini4NeonModelId(ref) ? shortFireworksModelRef(ref) : ref;
}

/** A models.json row for a model Pi's own catalog doesn't carry. */
export function buildPiCustomFireworksModelEntry(modelId, name) {
  const limits = lookupFireworksModelLimits(modelId);
  const cost = lookupFireworksModelCost(modelId);
  return {
    id: piFireworksModelId(modelId),
    name,
    reasoning: true,
    input: fireworksInputModalities(limits),
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
    ...(cost ? { cost } : {}),
    compat: { sendSessionAffinityHeaders: true },
  };
}

/** Pi accepts `//` comments and trailing commas in its JSON files (its own stripper). */
function stripJsonComments(input) {
  return input
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

export async function readJsonFile(filePath) {
  const snapshot = await readRawIfExists(filePath);
  if (!snapshot.existed || !snapshot.raw.trim()) return {};
  try {
    return JSON.parse(stripJsonComments(snapshot.raw.replace(/^\uFEFF/, "")));
  } catch {
    throw new Error(`${filePath} is not valid JSON`);
  }
}

// With `mode` (key-bearing files) the file is created at that mode from its
// first byte, inside directories Nexus creates owner-only.
async function writeJsonFile(filePath, value, mode) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : {});
}

export async function readPiProfile(home) {
  return home ? ((await readGlobalConfig(home)).harnesses[HARNESS.PI]?.profiles ?? {}) : {};
}

async function writePiProfile(home, profiles) {
  if (home) await setHarnessState(home, HARNESS.PI, { profiles });
}

// Releases through 0.10.0 also kept a state.json.
const LEGACY_FILE = /^state\.json$/;

async function deleteLegacyFiles(dataDir) {
  await unlink(path.join(dataDir, "state.json")).catch(() => {});
}

async function clearPiLegacyOwnership(home, dataDirs) {
  const profile = await readPiProfile(home);
  if (Object.hasOwn(profile, "previous")) {
    const { previous: _previous, ...remaining } = profile;
    await writePiProfile(home, remaining);
  }
  for (const dir of new Set(dataDirs)) await deleteLegacyFiles(dir);
}

/*
 * Like every harness, `on` snapshots each Pi file it edits and `off` restores
 * it byte-for-byte. A later `on` keeps the first snapshot.
 */
export function backupPath(dataDir, filePath, label) {
  const key = createHash("sha256").update(path.resolve(filePath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `${label}-backup.${key}.json`);
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function piAuthRetryMarker(home, authPath) {
  return path.join(piDataDir(home), "auth-revocation", sha256(path.resolve(authPath)));
}

function hasPiAuthRetryMarker(home, authPath) {
  return home && authPath
    ? stat(piAuthRetryMarker(home, authPath)).then((info) => info.isFile(), () => false)
    : false;
}

function piRetryConfigId(settingsPath, modelsPath) {
  return sha256(JSON.stringify([path.resolve(settingsPath), path.resolve(modelsPath)]));
}

function readRestoredPiRetryConfigs(marker) {
  return new Set((readSmallRegularFile(marker)?.toString("utf8") ?? "")
    .split("\n").filter((entry) => /^[0-9a-f]{64}$/.test(entry)));
}

async function removeUnverifiedPiAuth(authPath, credential, retryMarker, home) {
  await writePrivateFileAtomic(retryMarker, "", {
    root: path.dirname(piDataDir(home)),
  });
  const current = await readJsonFile(authPath);
  if (!current?.[PI_PROVIDER]) return;
  if (JSON.stringify(current[PI_PROVIDER]) !== JSON.stringify(credential)) throw new Error("Pi auth changed during revocation");
  await writeJsonFile(authPath, withoutSavedPiAuth(current), 0o600);
}

async function snapshotOnce(dataDir, filePath, label) {
  const dest = backupPath(dataDir, filePath, label);
  if ((await readJsonIfExists(dest)).snapshot !== undefined) return;
  const snapshot = await readRawIfExists(filePath);
  const mode = snapshot.existed ? (await stat(filePath)).mode & 0o777 : undefined;
  ensurePrivateParent(dest);
  await writeJsonFile(dest, { filePath: path.resolve(filePath), snapshot, mode }, 0o600);
}

/** Remember what Nexus last wrote, so `off` can tell whether Pi or the user changed it since. */
async function markWritten(dataDir, filePath, label) {
  const dest = backupPath(dataDir, filePath, label);
  ensurePrivateParent(dest);
  const backup = await readJsonIfExists(dest);
  if (backup.snapshot === undefined) return;
  await writeJsonFile(dest, { ...backup, written: sha256((await readRawIfExists(filePath)).raw ?? "") }, 0o600);
}

async function readSnapshot(dataDir, filePath, label) {
  const backup = await readJsonIfExists(backupPath(dataDir, filePath, label));
  if (backup.snapshot === undefined || (backup.filePath && backup.filePath !== path.resolve(filePath))) {
    return null;
  }
  return backup;
}

async function redactPiSnapshot(dataDir, filePath, label) {
  const backup = await readSnapshot(dataDir, filePath, label);
  const original = parseLoose(backup?.snapshot?.raw);
  const isAuth = label === "auth";
  if (isAuth ? original?.[PI_PROVIDER] == null : !hasSavedPiModelCredentials(original)) return false;
  const redacted = isAuth ? withoutSavedPiAuth(original) : withoutSavedPiModelCredentials(original);
  const dest = backupPath(dataDir, filePath, label);
  const contents = { ...backup, credentialRedacted: true, snapshot: { ...backup.snapshot, raw: JSON.stringify(redacted) } };
  const withheldAuthFingerprint = isAuth ? savedPiAuthFingerprint(original[PI_PROVIDER]) : undefined;
  if (withheldAuthFingerprint) contents.withheldAuthFingerprint = withheldAuthFingerprint;
  await writePrivateFileAtomic(dest, `${JSON.stringify(contents, null, 2)}\n`);
  return true;
}

function savedPiAuthFingerprint(entry) {
  return entry != null && entry.type !== "api_key" ? sha256(JSON.stringify(entry)) : undefined;
}

async function retirePiSnapshot(dataDir, filePath, label) {
  const active = backupPath(dataDir, filePath, label);
  if (!(await readSnapshot(dataDir, filePath, label))?.credentialRedacted) {
    await unlink(active);
    return;
  }
  const archive = path.join(dataDir, "revoked", path.basename(active));
  ensurePrivateParent(archive, { root: dataDir });
  await rename(active, archive);
}

/**
 * Put `filePath` back the way it was before `on`. Byte-for-byte when nothing
 * touched it since Nexus last wrote it (or the snapshot predates that check);
 * otherwise Pi or the user changed it while on (Pi rewrites auth.json on
 * OAuth refresh and /login), so only the keys Nexus owns go back to their
 * pre-`on` values and everything else is kept.
 */
export async function restoreFile(dataDir, filePath, label, revertOwnKeys, mode, {
  mergeLegacySnapshot = false,
  filterSnapshot,
} = {}) {
  const backup = await readSnapshot(dataDir, filePath, label);
  const current = await readRawIfExists(filePath);
  const original = () => {
    const parsed = parseLoose(backup.snapshot.raw);
    return filterSnapshot ? filterSnapshot(parsed) : parsed;
  };
  // A file that vanished while on can only come back from the snapshot.
  const untouched = backup && (!current.existed
    || (!mergeLegacySnapshot && backup.written === undefined)
    || backup.written === sha256(current.raw ?? "")
    || backup.snapshot.raw === current.raw);
  if (backup && untouched) {
    if (backup.snapshot.existed) {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFileAtomic(filePath, filterSnapshot ? JSON.stringify(original()) : backup.snapshot.raw);
      if (backup.mode) await chmod(filePath, backup.mode);
      else if (label === "auth") await chmod(filePath, 0o600);
    } else {
      await unlink(filePath).catch(() => {});
    }
  } else if (current.existed) {
    const before = backup?.snapshot?.existed ? original() : {};
    const merged = revertOwnKeys(await readJsonFile(filePath), before, backup);
    if (mergeLegacySnapshot && backup?.written === undefined && backup?.snapshot.existed === false
      && Object.keys(merged).length === 0) {
      await unlink(filePath).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
      return;
    }
    const mergeMode = mergeLegacySnapshot && label === "models" && backup?.mode !== undefined
      ? ((await stat(filePath)).mode & backup.mode & 0o777)
      : mode;
    await writeJsonFile(filePath, merged, mergeMode);
  }
}

function parseLoose(raw) {
  try {
    return JSON.parse(stripJsonComments(raw.replace(/^\uFEFF/, "")));
  } catch {
    return {};
  }
}

function withoutSavedPiAuth(auth) {
  const { [PI_PROVIDER]: _saved, ...rest } = auth;
  return rest;
}

function hasPiModelCredentials(models, id) {
  const provider = models?.providers?.[id];
  return Boolean(provider?.apiKey || Object.keys(provider?.headers ?? {}).length > 0);
}

function hasSavedPiModelCredentials(models) {
  return NEXUS_PROVIDERS.some((id) => hasPiModelCredentials(models, id));
}

function withoutSavedPiModelCredentials(models) {
  const providers = { ...models.providers };
  for (const id of NEXUS_PROVIDERS) {
    if (!providers[id]) continue;
    const { apiKey: _key, headers: _headers, ...provider } = providers[id];
    providers[id] = provider;
  }
  return { ...models, providers };
}

function withDefaults(settings, { defaultProvider, defaultModel }, scope) {
  const next = { ...settings, defaultProvider, defaultModel };
  if (defaultProvider === undefined) delete next.defaultProvider;
  if (defaultModel === undefined) delete next.defaultModel;
  const own = Array.isArray(next.enabledModels)
    ? next.enabledModels.filter((entry) => !NEXUS_SCOPE.includes(entry))
    : [];
  if (scope === PI_PLAN_SCOPE) {
    next.enabledModels = own.length ? [...own, scope] : [PI_PLAN_AND_OTHER_PROVIDERS_SCOPE];
  } else if (Array.isArray(next.enabledModels)) {
    if (own.length) next.enabledModels = scope ? [...own, scope] : own;
    else delete next.enabledModels;
  }
  return next;
}

// Narrowed only with the default on auto: a default outside the scope makes
// Pi start on the first scoped model, which can be another provider's.
function planLimitsCatalogToAuto(key) {
  if (process.env.NEXUS_PLAN_CATALOG_FILTER === "0" || getServerlessCatalogSnapshot()?.limitedToAuto !== true) {
    return false;
  }
  // The plan is the account's: a catalog fetched with another key than the
  // one Pi sends, or with a key Pi reads from the environment at run time,
  // says nothing about what Pi's key may use.
  const owner = readCatalogCache()?.keyFingerprint;
  return !(owner && (!key || owner !== catalogKeyFingerprint(key)));
}

// Ids served outside the catalog, such as a private deployment, are not the
// plan's to refuse and stay. A US-only router stays too: `auto` carries no
// region guarantee, so the user must be the one to give it up.
function planAllowedDefault(model, key) {
  return planLimitsCatalogToAuto(key) && isModelIdValidationApplicable(String(model ?? ""))
    && !isUsRouterRef(String(model ?? ""))
    ? AUTO_MODEL_ID
    : model;
}

function piFireworksScope(model, key) {
  return planLimitsCatalogToAuto(key) && isAutoModelId(String(model ?? ""))
    ? PI_PLAN_SCOPE
    : PI_FIREWORKS_SCOPE;
}

function restorePiSettings(current, before, recoverLegacyAllowlist) {
  const routed = NEXUS_PROVIDERS.includes(current.defaultProvider);
  const next = withDefaults(current, routed ? before : current);
  const hadNexusScope = Array.isArray(current.enabledModels)
    && current.enabledModels.some((entry) => NEXUS_SCOPE.includes(entry));
  const azureClearedScope = current.defaultProvider === PI_AZURE_PROVIDER && !Object.hasOwn(current, "enabledModels");
  if (recoverLegacyAllowlist && Array.isArray(before.enabledModels) && (hadNexusScope || azureClearedScope)) {
    const allowlist = new Set([...before.enabledModels, ...(next.enabledModels ?? [])]);
    if (!routed && allowlist.size && current.defaultProvider && current.defaultModel) {
      allowlist.add(`${current.defaultProvider}/${current.defaultModel}`);
    }
    next.enabledModels = [...allowlist];
  }
  return next;
}

function withProvider(models, id, entry) {
  const providers = { ...models.providers };
  for (const nexus of NEXUS_PROVIDERS) delete providers[nexus];
  if (entry) providers[id] = entry;
  return { ...models, providers };
}

/**
 * Whether Pi is already routed through Nexus. A `fireworks` default alone
 * isn't enough: users can point Pi at its own Fireworks provider. Nexus's
 * auth entry, or the default Nexus recorded at `on`, marks it as ours.
 */
function isNexusRouted(settings, auth, profile) {
  return settings.defaultProvider === PI_AZURE_PROVIDER
    || isNexusAuth(auth)
    || (settings.defaultProvider === PI_PROVIDER && profile.previous !== undefined);
}

/** Pi's provider status, counting a `fireworks` default only when Nexus set it up. */
export async function piNexusProviderStatus({ settingsPath, authPath, home = "" }) {
  const st = await stat(settingsPath).catch(() => null);
  if (st && !st.isFile()) return "default";
  const settings = await readJsonFile(settingsPath);
  const status = piProviderStatus(settings);
  if (status !== "fireworks") return status;
  return isNexusRouted(settings, await readJsonFile(authPath), await readPiProfile(home)) ? status : "default";
}

async function connectPi({ settingsPath, authPath, modelsPath, dataDir, home }, { provider, entry, model, scope, authEntry, modelsMode }) {
  const settings = await readJsonFile(settingsPath);
  const auth = await readJsonFile(authPath);
  const profile = await readPiProfile(home);
  const pendingAuth = await hasPiAuthRetryMarker(home, authPath);
  const retryMarker = pendingAuth ? piAuthRetryMarker(home, authPath) : "";
  const restoredConfigs = pendingAuth ? readRestoredPiRetryConfigs(retryMarker) : null;
  const retryConfigId = pendingAuth ? piRetryConfigId(settingsPath, modelsPath) : "";
  const resuming = !isNexusAuth(auth) && restoredConfigs?.has(retryConfigId);
  const routed = !resuming && isNexusRouted(settings, auth, profile);
  if (resuming) {
    const config = await readGlobalConfig(home);
    const dirs = piSnapshotDataDirs(home, dataDir, settingsPath, modelsPath, config.harnesses[HARNESS.PI], profile);
    for (const dir of dirs) {
      for (const [file, label] of [[settingsPath, "settings"], [authPath, "auth"], [modelsPath, "models"]]) {
        await retirePiSnapshot(dir, file, label).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
  }
  // Snapshot only a config Nexus isn't already routing, so a re-`on` after a
  // lost data dir can't capture Nexus's own state as the user's.
  if (!routed) {
    await snapshotOnce(dataDir, settingsPath, "settings");
    await snapshotOnce(dataDir, authPath, "auth");
    await snapshotOnce(dataDir, modelsPath, "models");
  }
  if (resuming) {
    // Once the fresh backups exist, a retry after a partial enable must keep them.
    restoredConfigs.delete(retryConfigId);
    await writePrivateFileAtomic(retryMarker, [...restoredConfigs].join("\n"), { root: path.dirname(piDataDir(home)) });
  }
  // The default to put back: the user's own, unless Pi still points at Nexus.
  const previous = routed && NEXUS_PROVIDERS.includes(settings.defaultProvider)
    ? (profile.previous ?? {})
    : { defaultProvider: settings.defaultProvider, defaultModel: settings.defaultModel };
  const resolvedModelsPath = path.resolve(modelsPath);
  const nextAzurePaths = provider === PI_AZURE_PROVIDER
    ? (Array.isArray(profile.managedAzurePaths) ? profile.managedAzurePaths : [])
    : (Array.isArray(profile.managedAzurePaths)
      ? profile.managedAzurePaths.filter((item) => typeof item === "string" && path.resolve(item) !== resolvedModelsPath)
      : []);
  const nextAzureConfigs = provider === PI_AZURE_PROVIDER
    ? (Array.isArray(profile.managedAzureConfigs) ? profile.managedAzureConfigs : [])
    : (Array.isArray(profile.managedAzureConfigs)
      ? profile.managedAzureConfigs.filter((item) => typeof item?.modelsPath === "string" && path.resolve(item.modelsPath) !== resolvedModelsPath)
      : []);
  // Recorded first: it is what marks a rewritten `fireworks` default as ours,
  // so an `on` that dies after the settings write is still found by `off`.
  await writePiProfile(home, {
    ...(nextAzurePaths.length > 0 ? { managedAzurePaths: nextAzurePaths } : {}),
    ...(nextAzureConfigs.length > 0 ? { managedAzureConfigs: nextAzureConfigs } : {}),
    previous,
  });
  await writeJsonFile(settingsPath, withDefaults(settings, { defaultProvider: provider, defaultModel: model }, scope));
  await markWritten(dataDir, settingsPath, "settings");
  if (authEntry) {
    await writeJsonFile(authPath, { ...auth, [PI_PROVIDER]: authEntry }, 0o600);
    await markWritten(dataDir, authPath, "auth");
  }
  await writeJsonFile(modelsPath, withProvider(await readJsonFile(modelsPath), provider, entry), modelsMode);
  await markWritten(dataDir, modelsPath, "models");
  await deleteLegacyFiles(dataDir);
  if (pendingAuth) await unlink(retryMarker).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function enablePiFireworks({
  settingsPath,
  authPath,
  modelsPath,
  dataDir,
  home = "",
  env = process.env,
  apiKey,
  effectiveApiKey = "",
  modelId,
  byokHeaders = {},
  telemetryHeaders = {},
  catalogModelIds = [],
}) {
  // The resolved literal is baked into auth.json and re-baked by
  // refreshPiGatewayKey on login/rotation.
  const key = effectiveApiKey?.trim() || resolvePiApiKeyValue(apiKey ?? "");
  if (!key?.trim()) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }
  const settings = await assertPiProjectTrustForPaths({
    settingsPath,
    authPath,
    modelsPath,
    dataDir,
    home,
    env,
  });
  // A repeat `on` refreshes the key or catalog and keeps the active model —
  // except a FireRouter selection carried over from an earlier `on`, which
  // drops to `auto`. (A FireRouter `--model` is rejected at admission.)
  const current = piProviderStatus(settings) === "fireworks" ? settings.defaultModel : "";
  const kept = modelId ? "" : planAllowedDefault(dropRetiredModelId(current || ""), key);
  const model = piFireworksModelId(normalizeModelId(modelId || kept || defaultMainModel()));
  const headers = { ...telemetryHeaders, ...byokHeaders };
  const priorProvider = (await readJsonFile(modelsPath)).providers?.[PI_PROVIDER];
  await connectPi({ settingsPath, authPath, modelsPath, dataDir, home }, {
    provider: PI_PROVIDER,
    entry: piFireworksProvider(
      [...catalogModelIds, model],
      headers,
      // The same home and env the trust check above used.
      piKnownFireworksModelIds({ settingsPath, env, home }),
      priorProvider,
    ),
    model,
    scope: piFireworksScope(model, key),
    authEntry: { type: "api_key", key, managedBy: PI_MANAGED_BY },
    // FireRouter BYOK headers carry provider keys.
    modelsMode: Object.keys(byokHeaders).length ? 0o600 : undefined,
  });
  // The served-model footer line. After the config writes, so the folder
  // only exists while Nexus routes Pi.
  await installPiExtension(settingsPath, { explain: true });
  return { model, apiKeyMode: piAuthKeyMode(key) };
}

/**
 * Rows for every id in our model list that Pi's own catalog lacks. When the
 * installed Pi can't be read, only ids Pi can never know get a row.
 * @param {string[]} modelIds
 * @param {Record<string, string>} headers
 * @param {Set<string> | null} piKnownIds
 * @param {{ models?: { id?: string }[] }} [priorProvider]
 */
function piFireworksProvider(modelIds, headers, piKnownIds, priorProvider) {
  const retained = Array.isArray(priorProvider?.models)
    ? priorProvider.models.map((row) => row?.id).filter(isGemini4NeonModelId)
    : [];
  const ids = [...new Set([...modelIds, ...retained].filter(Boolean).map(piFireworksModelId))]
    .filter((id) => isPiNexusOnlyModelId(id) || (piKnownIds && !piKnownIds.has(id)));
  const inferenceBaseUrl = fireworksInferenceUrl(PI_FIREWORKS_BASE_URL, activeAccountResidency("pi"));
  return {
    ...(inferenceBaseUrl !== PI_FIREWORKS_BASE_URL ? { baseUrl: inferenceBaseUrl } : {}),
    models: ids.map((id) => buildPiCustomFireworksModelEntry(id, resolveManagedDisplayName(id))),
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/**
 * Route Pi through Fireworks models served on Microsoft Foundry (Azure): a
 * custom `openai-completions` provider pointed at the Foundry resource, with
 * the Azure key (literal from configure, or the `$AZURE_API_KEY` reference).
 */
export async function enablePiAzure({
  settingsPath,
  authPath = "",
  modelsPath,
  dataDir,
  home = "",
  env = process.env,
  apiKey,
  apiKeyFromFlag = false,
  baseUrl,
  modelId = "",
}) {
  const settings = await assertPiProjectTrustForPaths({
    settingsPath,
    authPath: authPath || piAuthPath("", "", settingsPath),
    modelsPath,
    dataDir,
    home,
    env,
    retryCommand: "nexus pi on --azure",
  });
  const normalizedBaseUrl = normalizeAzureBaseUrl(baseUrl);
  if (!normalizedBaseUrl) {
    throw new Error(MISSING_AZURE_BASE_URL_MESSAGE);
  }
  const effectiveApiKey = apiKey === PI_AZURE_API_KEY_ENV_REF
    ? (process.env[AZURE_API_KEY_ENV] ?? "")
    : apiKey;
  if (!effectiveApiKey) {
    throw new Error(MISSING_AZURE_API_KEY_MESSAGE);
  }
  const model = modelId || piAzureCurrentModelId(settings) || DEFAULT_AZURE_MODEL;
  // Azure traffic doesn't go through Nexus Auto: drop the Fireworks extension.
  await removePiExtension(settingsPath);
  await connectPi({
    settingsPath, authPath: authPath || piAuthPath("", "", settingsPath), modelsPath, dataDir, home,
  }, {
    provider: PI_AZURE_PROVIDER,
    entry: {
      name: AZURE_PROVIDER_LABEL,
      baseUrl: normalizedBaseUrl,
      api: "openai-completions",
      authHeader: true,
      apiKey: apiKeyFromFlag ? apiKey : PI_AZURE_API_KEY_ENV_REF,
      models: [buildPiAzureModelEntry(model)],
    },
    model,
    scope: PI_AZURE_SCOPE,
    modelsMode: apiKeyFromFlag ? 0o600 : undefined,
  });
  await recordManagedAzurePath(home, { settingsPath, authPath, modelsPath, dataDir });
  return {
    model,
    baseUrl: normalizedBaseUrl,
    apiKeyMode: apiKeyFromFlag ? "literal" : "env-reference",
  };
}

export async function disablePiFireworks({
  settingsPath,
  authPath,
  modelsPath,
  dataDir,
  settingsDataDir = dataDir,
  authDataDir = dataDir,
  modelsDataDir = dataDir,
  skipAuthRestore = false,
  skipModelsRestore = false,
  mergeLegacySnapshot = false,
  matchesLegacyKey = () => false,
  withholdSavedAuth = false,
  withholdSavedModels = false,
  home = "",
}) {
  // The extension folder is Nexus's alone, so it goes whatever the config
  // holds, and first: an `off` that stops after restoring the config would
  // leave Pi unrouted, and `off` / `uninstall` would never come back for it.
  await removePiExtension(settingsPath);
  const profile = await readPiProfile(home);
  const settings = await readJsonFile(settingsPath);
  const auth = skipAuthRestore ? {} : await readJsonFile(authPath);
  // A Pi the user pointed at Fireworks themselves isn't Nexus's to undo.
  const hasSnapshot = Boolean(await readSnapshot(settingsDataDir, settingsPath, "settings"));
  if (!mergeLegacySnapshot && !hasSnapshot && !isNexusRouted(settings, auth, profile)) {
    return { changed: false };
  }
  const previous = profile.previous ?? {};
  // settings.json and auth.json are what mark Pi as ours, so they go back last,
  // and every snapshot is kept until all three are back: an `off` that dies part
  // way still leaves Pi routed, with the user's originals, for a retry or uninstall.
  if (!skipModelsRestore) {
    await restoreFile(modelsDataDir, modelsPath, "models", (current, before, backup) => {
      let next = withProvider(current);
      for (const id of NEXUS_PROVIDERS) {
        if (before.providers?.[id]) next = { ...next, providers: { ...next.providers, [id]: before.providers[id] } };
      }
      if (mergeLegacySnapshot && backup?.written === undefined && backup?.snapshot.existed === false
        && Object.keys(next.providers).length === 0) delete next.providers;
      return next;
    }, undefined, {
      mergeLegacySnapshot,
      filterSnapshot: withholdSavedModels ? withoutSavedPiModelCredentials : undefined,
    });
  }
  if (!skipAuthRestore) {
    await restoreFile(authDataDir, authPath, "auth", (current, before, backup) => {
      const matchesStoredKey = mergeLegacySnapshot && backup && backup.written === undefined
        && matchesLegacyKey(current);
      if (!isNexusAuth(current) && !matchesStoredKey) return current;
      const { [PI_PROVIDER]: _nexus, ...rest } = current;
      return before[PI_PROVIDER] ? { ...rest, [PI_PROVIDER]: before[PI_PROVIDER] } : rest;
    }, 0o600, {
      mergeLegacySnapshot,
      filterSnapshot: withholdSavedAuth ? withoutSavedPiAuth : undefined,
    });
  }
  await restoreFile(settingsDataDir, settingsPath, "settings", (current, before, backup) => (
    restorePiSettings(current, hasSnapshot ? before : previous, mergeLegacySnapshot && backup?.written === undefined)
  ), undefined, { mergeLegacySnapshot });
  if (mergeLegacySnapshot) return { changed: true };
  for (const [dir, filePath, label] of [
    [modelsDataDir, modelsPath, "models"],
    [authDataDir, authPath, "auth"],
    [settingsDataDir, settingsPath, "settings"],
    [dataDir, modelsPath, "models"],
    [dataDir, authPath, "auth"],
    [dataDir, settingsPath, "settings"],
  ]) {
    if (dir && filePath) {
      await unlink(backupPath(dir, filePath, label)).catch(() => {});
    }
  }
  const remainingAzurePaths = Array.isArray(profile?.managedAzurePaths)
    ? profile.managedAzurePaths.filter((entry) => typeof entry === "string" && path.resolve(entry) !== path.resolve(modelsPath))
    : [];
  const remainingAzureConfigs = Array.isArray(profile?.managedAzureConfigs)
    ? profile.managedAzureConfigs.filter((entry) => typeof entry?.modelsPath === "string" && path.resolve(entry.modelsPath) !== path.resolve(modelsPath))
    : [];
  await writePiProfile(home, {
    ...(remainingAzurePaths.length > 0 ? { managedAzurePaths: remainingAzurePaths } : {}),
    ...(remainingAzureConfigs.length > 0 ? { managedAzureConfigs: remainingAzureConfigs } : {}),
  });
  await deleteLegacyFiles(dataDir);
  return { changed: true };
}

/**
 * Recompute an enabled Pi's Nexus rows from the cached model list and what
 * the installed Pi knows now, without network. Runs on upgrade, which also
 * moves configs from releases through 0.10.0 to this layout: a model Pi has
 * since picked up from pi.dev loses its Nexus row, and a model new to our
 * list gains one.
 * @returns {Promise<boolean>} whether Pi's config changed
 */
export async function refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home = "" }) {
  const modelsSnapshot = modelsPath
    ? await readSnapshot(dataDir, modelsPath, "models").catch(() => null)
    : null;
  const settingsSnapshot = settingsPath
    ? await readSnapshot(dataDir, settingsPath, "settings").catch(() => null)
    : null;
  const authSnapshot = authPath
    ? await readSnapshot(dataDir, authPath, "auth").catch(() => null)
    : null;
  const globalConfig = home ? await readGlobalConfig(home).catch(() => null) : null;
  const piConfig = globalConfig?.harnesses?.[HARNESS.PI];
  const profile = home ? await readPiProfile(home).catch(() => ({})) : {};
  const hasExplicitAzureOwnership = hasRecordedManagedAzurePath(profile, modelsPath);
  const hasRecordedCustom = hasRecordedCustomPiPath(piConfig, { settingsPath, authPath, home });
  const isCanonicalPath = Boolean(
    home
      && settingsPath
      && path.resolve(settingsPath) === path.resolve(piSettingsPath(home)),
  );
  const hasManagedRecord = Boolean(
    modelsSnapshot
      || settingsSnapshot
      || authSnapshot
      || hasExplicitAzureOwnership
      || hasRecordedCustom
      || (isCanonicalPath && piConfig?.enabled === true),
  );
  let auth = {};
  try {
    auth = await readJsonFile(authPath);
  } catch (error) {
    if (hasManagedRecord) {
      await assertPiProjectTrustForPaths({ settingsPath, authPath, modelsPath, dataDir, home });
      throw error;
    }
  }
  let modelsReadable = true;
  const models = await readJsonFile(modelsPath).catch(() => {
    modelsReadable = false;
    return {};
  });
  const ownership = evaluatePiOwnership({
    auth,
    models,
    modelsReadable,
    authSnapshot,
    settingsSnapshot,
    modelsSnapshot,
    piConfig,
    profile,
    settingsPath,
    authPath,
    modelsPath,
    home,
  });
  const hasRetainedFireworks = ownership.hasManagedFireworks || ownership.hasManagedByok;
  const hasRetainedAzure = ownership.hasManagedAzure;
  const hasManagedState = hasRetainedFireworks
    || hasRetainedAzure
    || hasRecordedCustom
    || Boolean(settingsSnapshot || modelsSnapshot || authSnapshot)
    || (isCanonicalPath && piConfig?.enabled === true);

  let settings;
  try {
    settings = await readRegularPiSettings(settingsPath);
  } catch {
    if (!hasManagedState) {
      return false;
    }
    await assertPiProjectTrustForPaths({ settingsPath, authPath, modelsPath, dataDir, home });
    return false;
  }
  const pendingAuth = await hasPiAuthRetryMarker(home, authPath);
  const isFireworksRouted = settings.defaultProvider === PI_PROVIDER && isNexusRouted(settings, auth, pendingAuth ? {} : profile);
  const isAzureRouted = settings.defaultProvider === PI_AZURE_PROVIDER && isNexusRouted(settings, auth, profile);
  if (!isFireworksRouted && !isAzureRouted && !hasRetainedFireworks && !hasRetainedAzure) {
    if (pendingAuth) {
      await assertPiProjectTrustForPaths({ settings, settingsPath, authPath, modelsPath, dataDir, home });
    }
    return false;
  }
  await assertPiProjectTrustForPaths({
    settings,
    settingsPath,
    authPath,
    modelsPath,
    dataDir,
    home,
    retryCommand: isAzureRouted || (hasRetainedAzure && !isFireworksRouted && !hasRetainedFireworks)
      ? "nexus pi on --azure"
      : "nexus pi on",
  });
  if (pendingAuth || !isFireworksRouted) {
    return false;
  }
  const current = models.providers?.[PI_PROVIDER];
  // Without a cached catalog, our list is the rows Nexus already wrote: the
  // ones Pi still lacks stay, the ones Pi now carries go. FireRouter rows
  // never stay — they are retired, catalog or no catalog.
  const snapshot = getServerlessCatalogSnapshot();
  const ourIds = snapshot?.entries?.length
    ? registerableModelIds(catalogWithAutomaticAuto(
      snapshot.entries.filter(
        (entry) => !isRetiredModelId(entry?.shortId ?? "") && !isRetiredModelId(entry?.id ?? ""),
      ),
    ))
    : (current?.models ?? [])
      .map((model) => model.id)
      .filter((id) => !isRetiredModelId(String(id ?? "")));
  // An upgrade also drops a FireRouter default to the `auto` mix. Provider-key
  // headers stay: Nexus Auto reads them now.
  const currentModel = typeof settings.defaultModel === "string"
    ? dropRetiredModelId(settings.defaultModel)
    : settings.defaultModel;
  const piKey = resolvePiApiKeyValue(auth?.[PI_PROVIDER]?.key ?? "");
  const allowed = planAllowedDefault(currentModel, piKey);
  const model = isGemini4NeonModelId(allowed) ? piFireworksModelId(allowed) : allowed;
  const scope = piFireworksScope(model, piKey);
  const entry = piFireworksProvider(
    [...ourIds, model],
    current?.headers ?? {},
    piKnownFireworksModelIds({ settingsPath, home }),
    current,
  );
  const scopeChanged = JSON.stringify(withDefaults(settings, settings, scope)) !== JSON.stringify(settings);
  const legacyFiles = (await readdir(dataDir).catch(() => [])).some((name) => LEGACY_FILE.test(name));
  if (JSON.stringify(entry) === JSON.stringify(current) && !scopeChanged && !legacyFiles
    && model === settings.defaultModel) {
    return false;
  }
  await connectPi({ settingsPath, authPath, modelsPath, dataDir, home }, {
    provider: PI_PROVIDER,
    entry,
    model,
    scope,
  });
  return true;
}
