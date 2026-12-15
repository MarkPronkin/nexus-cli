import path from "node:path";
import process from "node:process";
import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { readJsonIfExists, writeJson } from "../../io/json.mjs";
import { readSmallRegularTextNoFollow } from "../../ratings/hook-auth.mjs";
import { readRawIfExists } from "../opencode/core.mjs";
import { withCodexConstantFields } from "./catalog.mjs";
import {
  codexActiveCatalogPath,
  codexConfigPath,
  codexDataDir,
  nexusOwnsCodexFireworks,
  snapshotReferencesFireworksCatalog,
} from "./core.mjs";
import {
  CODEX_CONFIG_MAX_BYTES,
  codexHooksPathFor,
  hasManagedCodexRateHookEvidence,
  hasNexusCodexRateHook,
  inspectCodexHooksFile,
  installCodexRateHookWithStatus,
  isWindowsUncPath,
  removeCodexRateHookWithBestBackup,
  removeCustomCodexRateHooks,
  resolveCodexRateHookOptIn,
} from "./rate-hook.mjs";
import { parseToml } from "./toml.mjs";
import { repairDuplicateCodexHttpHeadersRaw, stripStaleCodexWebSearchDisabledRaw } from "./toml-patch.mjs";

/**
 * Re-stamp the current constant catalog fields, `supports_search_tool`
 * included, onto the Nexus-managed Codex catalog of an enabled
 * Fireworks-routed config.
 * @param {string} home
 * @returns {Promise<boolean>} true when the catalog was updated
 */
export async function migrateCodexCatalogConstantsOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.CODEX)) {
    return false;
  }
  const snapshot = await readRawIfExists(codexConfigPath(home));
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const doc = parseToml(snapshot.raw);
  const catalogPath = codexActiveCatalogPath(home, codexConfigPath(home), doc);
  if (!nexusOwnsCodexFireworks(doc, { configPath: codexConfigPath(home), home })
    || !snapshotReferencesFireworksCatalog(snapshot.raw, catalogPath)) {
    return false;
  }
  const catalog = await readJsonIfExists(catalogPath);
  if (!Array.isArray(catalog?.models)) {
    return false;
  }
  const models = withCodexConstantFields(catalog.models);
  if (JSON.stringify(models) === JSON.stringify(catalog.models)) {
    return false;
  }
  await writeJson(catalogPath, { ...catalog, models }, { mode: 0o600 });
  return true;
}

/**
 * Remove the web_search = "disabled" override written by FireConnect 0.9.6
 * from an enabled Fireworks-routed Codex config. Other web_search values are
 * user-owned and remain unchanged.
 * @param {string} home
 * @returns {Promise<boolean>} true when the file was updated
 */
export async function migrateCodexWebSearchOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.CODEX)) {
    return false;
  }
  const configPath = codexConfigPath(home);
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  if (!nexusOwnsCodexFireworks(parseToml(snapshot.raw), { configPath, home })) {
    return false;
  }
  const migrated = stripStaleCodexWebSearchDisabledRaw(snapshot.raw);
  if (migrated === snapshot.raw) {
    return false;
  }
  await writeFileAtomic(configPath, migrated, { mode: 0o600 });
  return true;
}

/**
 * Write back a config.toml an earlier key rotation left with two
 * `http_headers` definitions, which keeps Codex from starting. Not gated on
 * Codex being enabled: the duplicate sits in the Nexus-owned provider table,
 * and Codex can't load the file either way. Throws when the repair still
 * doesn't parse, leaving the file unchanged.
 * @param {string} home
 * @returns {Promise<boolean>} true when the file was repaired
 */
export async function repairCodexDuplicateHttpHeadersOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const configPath = codexConfigPath(home);
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed) {
    return false;
  }
  const repaired = repairDuplicateCodexHttpHeadersRaw(snapshot.raw);
  if (repaired === snapshot.raw) {
    return false;
  }
  parseToml(repaired);
  await writeFileAtomic(configPath, repaired, { mode: 0o600 });
  return true;
}

function codexCandidateDataDirs(home, entry) {
  const defaultConfigPath = path.resolve(codexConfigPath(home));
  const defaultDataDir = path.resolve(codexDataDir(home));
  const candidateDataDirs = new Map([[defaultConfigPath, defaultDataDir]]);
  for (const overrides of entry?.customPaths ?? []) {
    if (
      typeof overrides?.configPath !== "string"
      || !overrides.configPath.trim()
      || isWindowsUncPath(overrides.configPath)
    ) {
      continue;
    }
    const resolvedConfig = path.resolve(overrides.configPath);
    if (isWindowsUncPath(resolvedConfig)) {
      continue;
    }
    const hasSafeDataDir = typeof overrides?.dataDir === "string"
      && overrides.dataDir.trim()
      && !isWindowsUncPath(overrides.dataDir);
    const recordedDataDir = hasSafeDataDir
      ? path.resolve(overrides.dataDir)
      : defaultDataDir;
    const effectiveDataDir = isWindowsUncPath(recordedDataDir) ? defaultDataDir : recordedDataDir;
    if (!candidateDataDirs.has(resolvedConfig) || effectiveDataDir !== defaultDataDir) {
      candidateDataDirs.set(resolvedConfig, effectiveDataDir);
    }
  }
  return { defaultConfigPath, defaultDataDir, candidateDataDirs };
}

function ambientHomeDir(env = process.env) {
  return env?.HOME?.trim()
    || (process.platform === "win32" ? env?.USERPROFILE?.trim() || "" : "");
}

async function isFireworksRoutedCodexConfig(configPath, { dataDir = "", home = "" } = {}) {
  if (!configPath) {
    return { routed: false };
  }
  if (isWindowsUncPath(configPath)) {
    return { routed: false, reason: "config-unsafe" };
  }
  const file = await readSmallRegularTextNoFollow(configPath, CODEX_CONFIG_MAX_BYTES);
  if (file.status === "missing") {
    return { routed: false };
  }
  if (file.status === "unreadable") {
    return { routed: false, reason: "config-unreadable" };
  }
  if (file.status !== "ok") {
    return { routed: false, reason: file.reason === "too-large" ? "config-too-large" : "config-unsafe" };
  }
  if (!file.content.trim()) {
    return { routed: false };
  }
  try {
    return { routed: nexusOwnsCodexFireworks(parseToml(file.content), { configPath, dataDir, home }) };
  } catch {
    const repaired = repairDuplicateCodexHttpHeadersRaw(file.content);
    if (repaired === file.content) {
      return { routed: false, reason: "config-invalid-toml" };
    }
    try {
      return { routed: nexusOwnsCodexFireworks(parseToml(repaired), { configPath, dataDir, home }) };
    } catch {
      return { routed: false, reason: "config-invalid-toml" };
    }
  }
}

/**
 * Re-point a managed Codex `/rate` hook whose helper path is stale after an
 * install move or upgrade. Unmanaged user hooks are left untouched.
 * @param {string} home
 * @returns {Promise<boolean>} true when at least one hooks.json was updated
 */
export async function migrateCodexRateHookPathOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const entry = (await readGlobalConfig(home).catch(() => null))?.harnesses?.[HARNESS.CODEX];
  const { defaultDataDir, candidateDataDirs } = codexCandidateDataDirs(home, entry);
  const ambientHome = ambientHomeDir(process.env);
  const ambientDefaultConfigPath = ambientHome ? path.resolve(codexConfigPath(ambientHome)) : "";
  let changed = false;
  let failed = false;
  for (const [configPath, targetDataDir] of candidateDataDirs) {
    try {
      const inspected = await inspectCodexHooksFile(configPath);
      if (inspected.status === "unreadable" || inspected.status === "too-large") {
        if (await hasManagedCodexRateHookEvidence(configPath, {
          dataDir: targetDataDir,
          fallbackDataDir: defaultDataDir,
          inspected,
        })) {
          failed = true;
        }
        continue;
      }
      if (inspected.status !== "ok" || !hasNexusCodexRateHook(inspected.doc)) {
        continue;
      }
      const res = await installCodexRateHookWithStatus(configPath, {
        passConfigPathArg: !ambientDefaultConfigPath || configPath !== ambientDefaultConfigPath,
        dataDir: targetDataDir,
      });
      if (res.status === "installed") {
        changed = true;
      } else if (
        res.status === "skipped"
        && (res.reason === "unreadable" || res.reason === "too-large" || res.reason === "corrupt" || res.reason === "unsafe")
      ) {
        failed = true;
      }
    } catch {
      failed = true;
    }
  }
  if (failed) {
    throw new Error("Could not update every Codex /rate hook path");
  }
  return changed;
}

/**
 * Reconcile the experimental Codex `/rate` hook against the persisted opt-in:
 * remove any Nexus-managed hook left by a prior release when not opted in,
 * or install it on enabled Fireworks-routed configs when opted in.
 * @param {string} home
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{
 *   action: "removed" | "installed" | "skipped",
 *   hooksPath?: string,
 *   reason?: string,
 *   skipped?: Array<{ hooksPath: string, reason: string }>,
 * } | null>}
 */
export async function migrateCodexRateHookOptInOnUpgrade(home, { env = process.env } = {}) {
  if (!home) {
    return null;
  }
  const config = await readGlobalConfig(home).catch(() => null);
  const optedIn = resolveCodexRateHookOptIn({ env, config });
  const defaultConfigPath = codexConfigPath(home);
  const dataDir = codexDataDir(home);
  if (!optedIn) {
    let removedDefault = false;
    let removedCustom = false;
    let hasError = false;
    let firstError;
    try {
      removedDefault = await removeCodexRateHookWithBestBackup(defaultConfigPath, {
        home,
        dataDir,
        globalConfig: config,
      });
    } catch (error) {
      hasError = true;
      firstError = error;
    }
    try {
      removedCustom = await removeCustomCodexRateHooks(home, {
        defaultConfigPath,
        dataDir,
      });
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
    if (hasError) {
      throw firstError;
    }
    return removedDefault || removedCustom ? { action: "removed" } : null;
  }
  if (!config || !isEnabledFireworksHarness(config.harnesses, HARNESS.CODEX)) {
    return null;
  }
  const {
    candidateDataDirs,
  } = codexCandidateDataDirs(home, config.harnesses?.[HARNESS.CODEX]);
  const ambientHome = ambientHomeDir(env);
  const ambientDefaultConfigPath = ambientHome ? path.resolve(codexConfigPath(ambientHome)) : "";
  let installedAny = false;
  const skipped = [];
  for (const [targetConfigPath, targetDataDir] of candidateDataDirs) {
    const routing = await isFireworksRoutedCodexConfig(targetConfigPath, { dataDir: targetDataDir, home });
    if (!routing.routed) {
      if (routing.reason) {
        skipped.push({ hooksPath: codexHooksPathFor(targetConfigPath), reason: routing.reason });
      }
      continue;
    }
    const inspected = await inspectCodexHooksFile(targetConfigPath);
    if (inspected.status !== "missing-dir" && inspected.status !== "missing-file" && inspected.status !== "ok") {
      skipped.push({ hooksPath: inspected.target, reason: inspected.status });
      continue;
    }
    if (hasNexusCodexRateHook(inspected.doc)) {
      continue;
    }
    const res = await installCodexRateHookWithStatus(targetConfigPath, {
      passConfigPathArg: !ambientDefaultConfigPath || targetConfigPath !== ambientDefaultConfigPath,
      dataDir: targetDataDir,
    });
    if (res.status === "installed") {
      installedAny = true;
    } else if (res.status === "skipped") {
      skipped.push({ hooksPath: res.hooksPath, reason: res.reason });
    }
  }
  if (installedAny) {
    return skipped.length > 0 ? { action: "installed", skipped } : { action: "installed" };
  }
  if (skipped.length > 0) {
    return { action: "skipped", hooksPath: skipped[0].hooksPath, reason: skipped[0].reason, skipped };
  }
  return null;
}
