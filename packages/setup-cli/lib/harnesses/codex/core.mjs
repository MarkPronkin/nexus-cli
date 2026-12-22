import { ensurePrivateParent, readPrivateFileIfExists } from "../../io/private-files.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { readRawSnapshotIfExists, writeRawSnapshot } from "../../io/raw-snapshot.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  defaultMainModel,
  dropRetiredModelId,
  isAutoInstantModelId,
  shortFireworksModelRef,
  FIREWORKS_OPENAI_BASE_URL,
} from "../../fireworks/model-id.mjs";
import { isFirerouterModelPattern } from "../../fireworks/model-specs.mjs";
import { isModelEnabledOnAccount, isModelInCatalog } from "../../fireworks/model-access.mjs";
import { loadServerlessCatalogFor } from "../../fireworks/model-servability.mjs";
import { writeJson } from "../../io/json.mjs";
import {
  isFireworksShapedKey,
  MISSING_FIREWORKS_API_KEY_MESSAGE,
} from "../../keys/key-type.mjs";
import { readRawIfExists } from "../opencode/core.mjs";
import { parseToml, tomlString } from "./toml.mjs";
import { statements } from "./feature-patch.mjs";
import {
  duplicateProviderHeaders,
  isDuplicateProviderHeadersLine,
  patchCodexProviderAuthRaw,
  patchFireconnectRoutingRaw,
  repairDuplicateCodexHttpHeadersRaw,
  restoreCodexRoutingRaw,
  stripFireconnectRoutingRaw,
} from "./toml-patch.mjs";
import {
  addCodexSelectedModel,
  buildCodexCatalogFromSnapshot,
  codexCatalogContainsModel,
  codexModelExclusionReason,
  codexModelRef,
  codexModelSlug,
  isCodexFireworksPickerRow,
  isCodexOpenaiModelSlug,
  isCodexSignInGptCandidate,
  isCodexStaleFirerouterRow,
  isUnverifiedCodexSignInRow,
  refreshCodexCatalogRows,
  withCodexAutoRows,
  withCodexConstantFields,
  withCodexSignInRows,
} from "./catalog.mjs";
import { readCodexPlanCoverage } from "./plan-coverage.mjs";
import {
  preferLatestAliases,
  prettyModelName,
} from "../../fireworks/models.mjs";
import {
  getServerlessCatalogSnapshot,
} from "../../fireworks/serverless-catalog-cache.mjs";
import { AZURE_API_KEY_ENV } from "../../fireworks/azure-core.mjs";
import { buildFireconnectTelemetryHeaders, hasFireconnectAttributionHeader, mergeFireconnectTelemetryHeaders } from "../../telemetry/request-headers.mjs";
import {
  ANTHROPIC_BYOK_HEADER,
  NEXUS_PROVIDERS_HEADER,
  omitHeaders,
  OPENAI_BYOK_HEADER,
  withoutHeaders,
} from "../../firerouter/core.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { canInstallCodexPet, codexPetDir, installCodexPet, removeCodexPet, selectsCodexPet } from "./pet-patch.mjs";
import {
  CODEX_CONFIG_MAX_BYTES,
  codexHooksPathFor,
  codexRateHookInstallWarning,
  installCodexRateHookWithStatus,
  removeCodexRateHook,
  removeCodexRateHookWithBestBackup,
  removeCustomCodexRateHooks,
} from "./rate-hook.mjs";
import { applyCachedBoostToPet, codexUltrafastCacheWarning } from "./ultrafast.mjs";
import { readSmallRegularTextNoFollow } from "../../io/safe-read.mjs";
import { hasCodexUltrafast } from "./ultrafast-patch.mjs";
import { codexNexusKeyExport, codexUsesKeyExport, isNexusCodexKeyExportArgv } from "./key-export.mjs";
import { FIREWORKS_API_KEY_KEYCHAIN_REF, readGlobalConfig } from "../../config/global-config.mjs";
export { printCodexRestartHint } from "../../cli/messages.mjs";
export { codexUsesKeyExport };

export const CODEX_CONFIG_RELATIVE_PATH = ".codex/config.toml";
export const CODEX_DATA_RELATIVE_DIR = ".nexus/codex";
export const CODEX_CATALOG_RELATIVE_PATH = ".codex/fireworks-model-catalog.json";
export const CODEX_CATALOG_TOML_REF = `~/${CODEX_CATALOG_RELATIVE_PATH}`;
export const CODEX_FIREWORKS_PROVIDER_ID = "fireworks-ai";
export const CODEX_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
export const CODEX_API_KEY_ENV_REF = "{env:FIREWORKS_API_KEY}";
export const CODEX_PROVIDER_TABLE = `model_providers.${CODEX_FIREWORKS_PROVIDER_ID}`;
// Foundry routing written by releases before Codex CLI 0.160 removed
// `wire_api = "chat"`. Nexus no longer writes it, but still owns it so
// `status` reports it and `off`/`uninstall` restore the pre-Nexus config.
export const CODEX_AZURE_PROVIDER_ID = "fireworks-azure";
export const CODEX_AZURE_PROVIDER_TABLE = `model_providers.${CODEX_AZURE_PROVIDER_ID}`;
const CODEX_AZURE_API_KEY_ENV_REF = `{env:${AZURE_API_KEY_ENV}}`;
// In ChatGPT-login mode, Codex signs in with ChatGPT and sends that login as
// Authorization, so the Fireworks key moves to this header. FireRouter can use
// the ChatGPT login for GPT turns.
export const CODEX_CHATGPT_FIREWORKS_KEY_HEADER = "x-fireworks-api-key";
// What a first `codex on` selects: the `auto` mix. FireRouter selections
// are rejected at admission; stored ones are migrated off on re-`on`.
export const CODEX_DEFAULT_MODEL = defaultMainModel();
// Provider-key headers earlier releases wrote into the gateway provider. Codex's
// own sign-in pays for GPT turns now, so `on` removes them.
const CODEX_PROVIDER_KEY_HEADERS = Object.freeze([ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER]);
// Headers `on` rebuilds from the current Nexus settings on every run, so a
// stale value (e.g. after `nexus auto --reset`) must not survive a re-`on`.
const CODEX_REBUILT_HEADERS = Object.freeze([...CODEX_PROVIDER_KEY_HEADERS, NEXUS_PROVIDERS_HEADER]);

export function codexConfigPath(home, configPath = "") {
  return configPath || path.join(home, CODEX_CONFIG_RELATIVE_PATH);
}

export function codexDataDir(home, dataDir = "") {
  return dataDir || path.join(home, CODEX_DATA_RELATIVE_DIR);
}

export function codexCatalogPath(home, catalogPath = "", configPath = "") {
  if (catalogPath) return catalogPath;
  if (!configPath || path.resolve(configPath) === path.resolve(codexConfigPath(home))) {
    return path.join(home, CODEX_CATALOG_RELATIVE_PATH);
  }
  return codexPrivateCatalogPath(configPath);
}

// Two named configs may even live in the same directory.
export function codexPrivateCatalogPath(configPath) {
  return path.resolve(path.dirname(configPath), `fireworks-model-catalog.${configTag(configPath)}.json`);
}

// Only recognize the two paths we can derive ourselves. Status and updates
// must never follow a catalog path copied from an arbitrary TOML file.
export function codexActiveCatalogPath(home, configPath, doc, fallback = codexCatalogPath(home, "", configPath)) {
  const ref = doc.root.model_catalog_json;
  if (ref === CODEX_CATALOG_TOML_REF) return codexCatalogPath(home);
  const isolated = codexPrivateCatalogPath(configPath);
  return ref === isolated ? isolated : fallback;
}

function managedPickerPath(home, configPath, ref) {
  const shared = codexCatalogPath(home);
  if (ref === CODEX_CATALOG_TOML_REF || ref === path.resolve(shared)) return shared;
  const isolated = codexPrivateCatalogPath(configPath);
  return ref === isolated ? isolated : "";
}

const UNREADABLE_PICKER = "Nexus could not safely read the file. Check its permissions, type and size.";

export function codexCatalogWarning(file, reason) {
  return `Warning: Skipped the Codex model catalog at ${JSON.stringify(file)}. ${reason}`;
}

// A custom or unsafe picker is opaque. Preserve its pin and reference so
// provider repairs can proceed without reading or replacing the picker.
export async function readCodexUpgradeCatalog(home, configPath, doc) {
  const ref = doc.root.model_catalog_json;
  if (typeof ref !== "string" || !ref.trim()) return {};
  const managedPath = managedPickerPath(home, configPath, ref);
  if (!managedPath) return { preservedRef: ref };
  const snapshot = await readUpgradeCatalogSnapshot(managedPath);
  if (!snapshot) {
    return { managedPath, preservedRef: ref, skipReason: UNREADABLE_PICKER };
  }
  const parsed = parseManagedCodexCatalog(snapshot);
  // Tiny rows can expand substantially when stamped with model metadata.
  if (parsed.catalog?.models.length > CODEX_CATALOG_MAX_ROWS) {
    return { managedPath, preservedRef: ref, skipReason: `The file exceeds the upgrade limit of ${CODEX_CATALOG_MAX_ROWS} models.` };
  }
  return { managedPath, snapshot, ...parsed };
}

function catalogForBackup(home, configPath, catalogPath, backup) {
  if (!backup.snapshot || !catalogPath) return catalogPath;
  if (backup.catalogPath === "") return "";
  if (backup.catalogPath === codexPrivateCatalogPath(configPath)) return backup.catalogPath;
  if (home && backup.catalogPath === path.resolve(codexCatalogPath(home))) return backup.catalogPath;
  return catalogPath;
}

function codexCatalogRef(home, catalogPath) {
  return home && catalogPath && path.resolve(catalogPath) !== path.resolve(codexCatalogPath(home))
    ? path.resolve(catalogPath)
    : CODEX_CATALOG_TOML_REF;
}

/** A short tag for one Codex config, so files for several `CODEX_HOME`s don't collide. */
function configTag(configPath) {
  return createHash("sha256").update(path.resolve(configPath)).digest("hex").slice(0, 16);
}

export function codexBackupPath(dataDir, configPath) {
  return path.join(dataDir, `config-backup.${configTag(configPath)}.json`);
}

// Use the same checks at discovery and when actually reading the snapshot.
// Include the full path below HOME for default and nested custom data dirs.
export function readCodexBackup(backupPath, home) {
  const dataDir = path.dirname(path.resolve(backupPath));
  const relative = home && path.relative(home, dataDir);
  const root = home && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".." ? home : dataDir;
  const raw = readPrivateFileIfExists(backupPath, { root });
  if (raw === null) return null;
  try {
    const backup = JSON.parse(raw);
    if (backup && typeof backup === "object" && !Array.isArray(backup)) return backup;
  } catch {
    // Do not expose JSON content in parse errors.
  }
  throw new Error(`Invalid Codex backup at ${backupPath}.`);
}

/**
 * Where the Ultra-fast status server caches the last boost status for the
 * Codex config at `configPath`. In Nexus's own data folder, not the pet
 * folder: `off` deletes the pet folder, and the cache must survive an
 * `off` then `on` so `on` can put the boost pet in place before Codex starts.
 */
export function codexUltrafastCachePath(dataDir, configPath) {
  // Absolute: Codex starts the server in its own working folder.
  return path.resolve(dataDir, `ultrafast-status.${configTag(configPath)}.json`);
}

function emptyTomlDoc() {
  return { root: {}, tables: {} };
}

function readTomlDoc(raw) {
  if (!raw.trim()) {
    return emptyTomlDoc();
  }
  return parseToml(raw);
}

/**
 * Parse config.toml. A file that is invalid only inside Nexus's tables (a key
 * defined twice, which Codex reports as "duplicate key") is repaired in memory:
 * - `"headers"`: the provider defines `http_headers` both inline and as a
 *   sub-table, as an earlier key rotation left it. The sub-table is dropped;
 *   the inline line holds the key Nexus wrote last, and the saved model stays.
 * - `"stripped"`: any other duplicate. Nexus's tables are removed, so only
 *   `on` and `off`, which rewrite them, can use the result.
 * @param {string} configPath
 * @param {string} raw
 * @returns {{
 *   raw: string,
 *   doc: { root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> },
 *   repair: "headers" | "stripped" | null,
 * }}
 */
function readCodexConfigDoc(configPath, raw) {
  try {
    return { raw, doc: readTomlDoc(raw), repair: null };
  } catch (error) {
    const headersRepaired = repairDuplicateCodexHttpHeadersRaw(raw);
    if (headersRepaired !== raw) {
      try {
        return { raw: headersRepaired, doc: readTomlDoc(headersRepaired), repair: "headers" };
      } catch {
        // Fall through to removing every Nexus table.
      }
    }
    try {
      const stripped = stripFireconnectRoutingRaw(raw, { stripRootRouting: true });
      return { raw: stripped, doc: readTomlDoc(stripped), repair: "stripped" };
    } catch {
      throw new Error(`${configPath} is not valid TOML: ${error.message}. Fix that line, then re-run this command.`);
    }
  }
}

/**
 * {@link readCodexConfigDoc} for callers that patch the provider table in place
 * (key rotation, saved-key removal). Those need the table, so a file only
 * `on` can repair is an error.
 * @param {string} configPath
 * @param {string} raw
 */
function readCodexConfigDocForPatch(configPath, raw) {
  const read = readCodexConfigDoc(configPath, raw);
  if (read.repair === "stripped") {
    throw new Error(`${configPath} defines Nexus's Fireworks settings twice. Run 'nexus codex on' to repair it.`);
  }
  return read;
}

/**
 * Throw unless `raw` parses: Codex and the ChatGPT app refuse to start on an
 * invalid config.toml.
 * @param {string} configPath
 * @param {string} raw
 */
function assertCodexConfigWritable(configPath, raw) {
  try {
    parseToml(raw);
  } catch (error) {
    throw new Error(
      `Left ${configPath} unchanged: the update would make it invalid TOML (${error.reason ?? error.message}). `
      + `Remove the fireworks-ai entries under model_providers from that file, then re-run 'nexus codex on'.`,
    );
  }
}

/**
 * @param {string} configPath
 * @param {string} raw
 * @param {{ mode?: number }} [options]
 */
async function writeCodexConfig(configPath, raw, options) {
  assertCodexConfigWritable(configPath, raw);
  await writeFileAtomic(configPath, raw, options);
}

/**
 * The Fireworks key a ChatGPT-login provider table carries in its headers, or ""
 * when the table is not in that mode.
 * @param {Record<string, unknown> | undefined} table
 */
export function codexChatgptLoginFireworksKey(table) {
  if (!table || table.requires_openai_auth !== true) {
    return "";
  }
  const headers = table.http_headers && typeof table.http_headers === "object"
    ? table.http_headers
    : {};
  const entry = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === CODEX_CHATGPT_FIREWORKS_KEY_HEADER,
  );
  return typeof entry?.[1] === "string" ? entry[1].trim() : "";
}

/**
 * Whether the Codex config at `configPath` routes to Fireworks with Nexus's
 * key export, so Codex reads the stored key itself. Never rejects.
 * @param {string} configPath
 */
export async function codexConfigUsesKeyExport(configPath) {
  try {
    const { doc } = await readCodexTomlIfExists(configPath);
    return fireconnectManagedVariant(doc) === "fireworks" && codexUsesKeyExport(doc.tables[CODEX_PROVIDER_TABLE]);
  } catch {
    return false;
  }
}

/**
 * Whether the provider table is in Codex's ChatGPT-login mode with the
 * Fireworks key either in its header or fetched by Nexus's key export.
 * @param {Record<string, unknown> | undefined} table
 */
export function codexChatgptLoginTable(table) {
  return Boolean(codexChatgptLoginFireworksKey(table)) || codexUsesKeyExport(table);
}

// A provider ID alone cannot establish that its headers belong to Fireworks.
export function codexGatewayTable(doc, destination = "") {
  const table = doc.tables[CODEX_PROVIDER_TABLE];
  if (!isFireworksInferenceUrl(table?.base_url, CODEX_FIREWORKS_BASE_URL)) return undefined;
  if (destination && table.base_url !== destination) return undefined;
  return table;
}

// Reading a legacy provider and owning it are different decisions. A user can
// configure the same inference URL, env_key or bearer without ever running Nexus.
function ownsCodexGateway(doc) {
  const table = codexGatewayTable(doc);
  if (!table) return false;
  if (codexUsesKeyExport(table) || hasFireconnectAttributionHeader(table.http_headers)) return true;
  const nexusFooter = doc.tables.tui?.status_line_provider?.server === "fireworks-nexus"
    && doc.tables["mcp_servers.fireworks-nexus"];
  return Boolean(isManagedProviderTable(table) && (doc.root.model_catalog_json === CODEX_CATALOG_TOML_REF || nexusFooter));
}

// A URL edit cannot make an existing Nexus credential safe to leave behind.
// Recognize the installation separately from the stricter header reuse check.
function disconnectCodexGateway(doc, hasBackup = false) {
  const provider = doc.tables[CODEX_PROVIDER_TABLE];
  return ownsCodexGateway(doc) || Boolean(provider && (
    codexNexusKeyExport(provider)
    || (codexChatgptLoginTable(provider) && hasFireconnectAttributionHeader(provider.http_headers))
    || (hasBackup && codexGatewayTable(doc) && codexChatgptLoginTable(provider))
  ));
}

export function ownsCodexRouting(doc) {
  return fireconnectManagedVariant(doc) === "azure"
    || (doc.root.model_provider === CODEX_FIREWORKS_PROVIDER_ID && ownsCodexGateway(doc));
}

/**
 * Whether the Fireworks routing in the Codex config at `configPath` is
 * Nexus's: Nexus holds a backup of that config, or the config carries
 * Nexus's own markers (ownsCodexRouting). A personal `fireworks-ai` provider
 * with the same URL and key style has neither, so key sync, upgrades and
 * the auto picker leave it alone. Only Nexus writes the backup file, so one
 * that exists but cannot be read still counts. Never throws.
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 * @param {{ configPath: string, dataDir?: string, home?: string }} paths
 */
export function nexusOwnsCodexFireworks(doc, paths) {
  return fireconnectManagedVariant(doc) === "fireworks" && (ownsCodexRouting(doc) || hasCodexBackup(paths));
}

/**
 * Whether Nexus holds a backup of the Codex config at `configPath`. Only
 * Nexus writes that file, so one that exists but cannot be read counts.
 * Never throws.
 * @param {{ configPath: string, dataDir?: string, home?: string }} paths
 */
export function hasCodexBackup({ configPath, dataDir = "", home = "" }) {
  if (!configPath || (!dataDir && !home)) return false;
  try {
    return readCodexBackup(codexBackupPath(codexDataDir(home, dataDir), configPath), home)?.snapshot !== undefined;
  } catch {
    return true;
  }
}

/**
 * {@link nexusOwnsCodexFireworks} for a config.toml that only parses once
 * Nexus's tables are removed (a "stripped" repair), so its markers are gone
 * from the parsed result: Nexus's backup, or Nexus's attribution header or
 * key-export command in any one statement of the raw file. Statements, not
 * lines, so an example inside a multiline string stays data. Never throws.
 * @param {string} raw the file as read, before the repair
 * @param {{ configPath: string, dataDir?: string, home?: string }} paths
 */
export function nexusOwnsUnparsedCodexConfig(raw, paths) {
  if (hasCodexBackup(paths)) return true;
  // The same headers line the stripped repair skips: read its pairs instead.
  const skipped = [];
  const recoverAssignment = (header, line, error) => (
    isDuplicateProviderHeadersLine(header, line, error) && skipped.push(line) > 0
  );
  try {
    return statements(String(raw ?? ""), { recoverAssignment }).some(({ doc }) => (
      [doc.root, ...Object.values(doc.tables)].some((value) => (
        hasFireconnectAttributionHeader(value) || isNexusCodexKeyExportArgv(value)
      ))
    )) || skipped.some((line) => hasFireconnectAttributionHeader(duplicateProviderHeaders(line)));
  } catch {
    return false;
  }
}

function isManagedProviderTable(table) {
  return table
    && isFireworksInferenceUrl(table.base_url, CODEX_FIREWORKS_BASE_URL)
    && (table.env_key === "FIREWORKS_API_KEY"
      || typeof table.experimental_bearer_token === "string"
      || codexChatgptLoginTable(table));
}

/**
 * `headers` with the Fireworks key header set to `key`, dropping any other
 * casing of the name so it is sent once.
 * @param {unknown} headers
 * @param {string} key
 */
function withChatgptLoginFireworksKey(headers, key) {
  return {
    ...withoutHeaders(headers, [CODEX_CHATGPT_FIREWORKS_KEY_HEADER]),
    [CODEX_CHATGPT_FIREWORKS_KEY_HEADER]: key,
  };
}

/**
 * Which Nexus-managed provider, if any, owns routing in this doc. The
 * `firerouter` model is served on the normal Fireworks gateway provider, so it
 * reports "fireworks" with model `firerouter` — not a distinct variant.
 * "azure" is only ever a legacy Foundry routing (see CODEX_AZURE_PROVIDER_ID).
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 * @returns {"fireworks" | "azure" | null}
 */
export function fireconnectManagedVariant(doc) {
  if (doc.root.model_provider === CODEX_FIREWORKS_PROVIDER_ID
    && typeof doc.root.model === "string"
    && doc.root.model.trim().length > 0
    && isManagedProviderTable(doc.tables[CODEX_PROVIDER_TABLE])) {
    return "fireworks";
  }
  if (doc.root.model_provider === CODEX_AZURE_PROVIDER_ID
    && doc.tables[CODEX_AZURE_PROVIDER_TABLE]) {
    return "azure";
  }
  return null;
}

/**
 * Nexus owns routing when root model_provider points at one of our
 * provider tables (Fireworks gateway or legacy Azure/Foundry).
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function fireconnectManaged(doc) {
  return fireconnectManagedVariant(doc) !== null;
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexCurrentModelId(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (!variant) {
    return null;
  }
  const model = doc.root.model;
  if (typeof model !== "string") {
    return null;
  }
  if (variant === "azure") {
    // Foundry deployment names are used verbatim — no accounts/ prefix.
    return model;
  }
  // Codex names the auto mix `nexus/auto`; Nexus reports it as `auto`.
  return codexModelRef(model);
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexStoredAuthRef(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (!variant) {
    return "";
  }
  const provider = variant === "azure"
    ? doc.tables[CODEX_AZURE_PROVIDER_TABLE]
    : doc.tables[CODEX_PROVIDER_TABLE];
  const bearer = provider.experimental_bearer_token;
  if (typeof bearer === "string" && bearer.trim()) {
    return bearer.trim();
  }
  if (variant === "fireworks") {
    const headerKey = codexChatgptLoginFireworksKey(provider);
    if (headerKey) {
      return headerKey;
    }
    if (codexUsesKeyExport(provider)) {
      return FIREWORKS_API_KEY_KEYCHAIN_REF;
    }
  }
  if (variant === "azure" && provider.env_key === AZURE_API_KEY_ENV) {
    return CODEX_AZURE_API_KEY_ENV_REF;
  }
  if (provider.env_key === "FIREWORKS_API_KEY") {
    return CODEX_API_KEY_ENV_REF;
  }
  return "";
}

/**
 * @param {string} storedRef
 */
export function effectiveCodexApiKey(storedRef) {
  if (!storedRef) {
    return "";
  }
  if (storedRef === CODEX_API_KEY_ENV_REF) {
    return ""; // env is not a credential source
  }
  if (storedRef === FIREWORKS_API_KEY_KEYCHAIN_REF) {
    return ""; // fetched from the key store by Codex itself; never read here
  }
  if (storedRef === CODEX_AZURE_API_KEY_ENV_REF) {
    return process.env[AZURE_API_KEY_ENV]?.trim() ?? "";
  }
  return storedRef;
}

/**
 * @param {string} storedRef
 * @returns {"literal" | "env-reference" | "keychain" | "missing"}
 */
export function codexAuthKeyMode(storedRef) {
  if (!storedRef) {
    return "missing";
  }
  if (storedRef === FIREWORKS_API_KEY_KEYCHAIN_REF) {
    return "keychain";
  }
  if (storedRef === CODEX_API_KEY_ENV_REF || storedRef === CODEX_AZURE_API_KEY_ENV_REF) {
    return "env-reference";
  }
  return "literal";
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexProviderStatus(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (variant) {
    return variant;
  }
  if (doc.root.model_provider && doc.root.model_provider !== "openai") {
    return "custom";
  }
  return "default";
}

/**
 * @param {{ snapshot?: { existed: boolean, raw: string }, configPath?: string }} backup
 * @param {string} configPath
 * @param {string} backupPath
 */
function assertBackupMatchesConfig(backup, configPath, backupPath) {
  if (backup.snapshot !== undefined
    && backup.configPath !== undefined
    && backup.configPath !== path.resolve(configPath)) {
    throw new Error(
      `Backup at ${backupPath} was taken for ${backup.configPath}, not ${configPath}; refusing to restore.`,
    );
  }
}

/**
 * @param {{ snapshot?: { existed: boolean, raw: string } }} backup
 */
function backupContainsManagedRouting(backup) {
  return backup.snapshot !== undefined
    && backup.snapshot.existed
    && backup.snapshot.raw.trim()
    && ownsCodexRouting(readTomlDoc(backup.snapshot.raw));
}

export function snapshotReferencesFireworksCatalog(raw, catalogRef = CODEX_CATALOG_TOML_REF) {
  if (!raw.trim()) return false;
  const ref = readTomlDoc(raw).root.model_catalog_json;
  if (typeof ref !== "string") return false;
  return ref.trim() === catalogRef || (ref === CODEX_CATALOG_TOML_REF
    && path.isAbsolute(catalogRef) && catalogRef.endsWith(path.sep + path.normalize(CODEX_CATALOG_RELATIVE_PATH)));
}

// Include custom configs written before per-config pickers. Never try to
// read a pipe, or remove the file when a peer config cannot be checked.
async function catalogReferencedByOtherConfig(catalogPath, configPath, home) {
  if (!catalogPath || !configPath) return false;
  const shared = !home || path.resolve(catalogPath) === path.resolve(codexCatalogPath(home));
  try {
    let configs = [path.join(path.dirname(catalogPath), "config.toml")];
    if (home) {
      const { connectedConfigFiles } = await import("../../keys/sync.mjs");
      const { harnesses } = await readGlobalConfig(home);
      configs = await connectedConfigFiles(home, "codex", harnesses.codex?.customPaths);
    }
    for (const peer of configs) {
      if (path.resolve(peer) === path.resolve(configPath)) continue;
      const file = await readSmallRegularTextNoFollow(peer, CODEX_CONFIG_MAX_BYTES);
      if (file.status === "missing") continue;
      if (file.status !== "ok") return true;
      const ref = readTomlDoc(file.content).root.model_catalog_json;
      if (shared && ref === CODEX_CATALOG_TOML_REF) return true;
      if (typeof ref === "string" && path.resolve(path.dirname(peer), ref) === path.resolve(catalogPath)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function unlinkCatalogIfExists(catalogPath, configPath, home) {
  if (!catalogPath || await catalogReferencedByOtherConfig(catalogPath, configPath, home)) {
    return;
  }
  try {
    await unlink(catalogPath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

// A legacy peer may still depend on the exact bytes of the live picker.
// Keep the user's original beside it, reconnecting their own config to
// the recovered copy without rewriting the peer or consuming its backup.
async function prepareCatalogRestore(catalogPath, saved, backup, configPath, home) {
  if (!saved || !catalogPath) return;
  if (!await catalogReferencedByOtherConfig(catalogPath, configPath, home)) {
    // Keep the active picker intact if the config write fails.
    return () => saved.existed ? writeRawSnapshot(catalogPath, saved)
      : unlinkCatalogIfExists(catalogPath, configPath, home);
  }
  if (!saved.existed) return;
  const recovered = path.resolve(path.dirname(catalogPath), `recovered-model-catalog.${randomUUID()}.json`);
  await mkdir(path.dirname(recovered), { recursive: true });
  await writeFile(recovered, saved.raw, { flag: "wx", mode: 0o600 });
  const original = backup.snapshot;
  const ref = readTomlDoc(original.raw).root.model_catalog_json;
  if ((ref === CODEX_CATALOG_TOML_REF && (!home || path.resolve(catalogPath) === path.resolve(codexCatalogPath(home))))
    || (typeof ref === "string" && path.resolve(path.dirname(configPath), ref) === path.resolve(catalogPath))) {
    const parts = statements(original.raw);
    for (const part of parts) {
      if (part.header) break;
      if (Object.hasOwn(part.doc.root, "model_catalog_json")) {
        part.raw = `model_catalog_json = ${tomlString(recovered)}\n`;
        break;
      }
    }
    const raw = parts.map((part) => part.raw).join("");
    if (readTomlDoc(raw).root.model_catalog_json !== recovered) {
      throw new Error("Couldn't reconnect the original Codex model catalog. The backup has been retained.");
    }
    backup.snapshot = { ...original, raw };
  }
  console.warn(`Another Codex profile may still use the shared picker. Restored the original model catalog to ${JSON.stringify(recovered)}.`);
}

async function restoreConfigFromBackup(backup, configPath, backupPath, catalogPath, home) {
  if (backup.catalogSnapshot && catalogPath && backup.catalogPath !== path.resolve(catalogPath)) {
    throw new Error(
      `Codex backup was taken for catalog ${backup.catalogPath}, not ${catalogPath}; refusing to restore.`,
    );
  }
  const restoreShared = home && catalogPath === codexPrivateCatalogPath(configPath)
    ? await prepareCatalogRestore(codexCatalogPath(home), backup.sharedCatalogSnapshot, backup, configPath, home)
    : undefined;
  const restorePicker = await prepareCatalogRestore(catalogPath, backup.catalogSnapshot, backup, configPath, home);
  if (backup.snapshot.existed) {
    await writeRawSnapshot(configPath, backup.snapshot);
  } else {
    try {
      await unlink(configPath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  await restoreShared?.();
  await restorePicker?.();
  await unlink(backupPath);
}

/**
 * @param {string} configPath
 * @param {string} raw
 * @param {ReturnType<typeof readTomlDoc>} doc
 * @param {boolean} repaired
 * @param {string} catalogPath
 */
async function stripManagedRoutingFromConfig(configPath, raw, doc, repaired, catalogPath) {
  const stripped = repaired ? stripFireconnectRoutingRaw(raw, { stripRootRouting: true })
    : restoreCodexRoutingRaw("", raw, {
      catalogPath,
      gatewayOwned: disconnectCodexGateway(doc),
      backupFree: true,
      azureOwned: fireconnectManagedVariant(doc) === "azure",
    });
  if (stripped !== raw) {
    await writeCodexConfig(configPath, stripped);
    return true;
  }
  return false;
}

export async function writeCodexCatalogFile(catalogPath, catalog, snapshot) {
  await writeJson(catalogPath, catalog, { mode: snapshot?.mode ?? 0o600, gid: snapshot?.gid });
}

export const CODEX_CATALOG_MAX_BYTES = 16 * 1024 * 1024;
const CODEX_CATALOG_MAX_ROWS = 4096;

async function readUpgradeCatalogSnapshot(catalogPath) {
  const file = await readSmallRegularTextNoFollow(catalogPath, CODEX_CATALOG_MAX_BYTES);
  if (file.status === "missing") return { existed: false, raw: "" };
  if (file.status !== "ok") return null;
  return { existed: true, raw: file.content, mode: file.mode, gid: file.gid };
}

function parseManagedCodexCatalog({ existed, raw }) {
  let catalog = null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.models)) catalog = parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { exists: existed, catalog, unreadable: false };
}

function codexCatalogFetchWarning(error) {
  console.log(`Warning: could not generate model catalog: ${error.message}`);
}

function selectedCatalogEntry(snapshot, selectedRef) {
  const hit = snapshot.entries.find((entry) => entry.shortId === selectedRef);
  if (hit) {
    return hit;
  }
  if (!selectedRef || !isModelEnabledOnAccount(selectedRef, [], snapshot.accountModelIds)) {
    return null;
  }
  const id = (snapshot.accountModelIds ?? []).find((candidate) => candidate.includes("/")
    && shortFireworksModelRef(candidate) === selectedRef) ?? selectedRef;
  // The synthesized row carries no model kind: only a model the catalog lists
  // with tool calling (never an embedding or image model) gets one.
  if (snapshot.supportsToolsById?.get(id) !== true) {
    return null;
  }
  return {
    id,
    shortId: selectedRef,
    displayName: prettyModelName(selectedRef),
    kind: "serverless",
  };
}

/**
 * Single API fetch for Codex provider registration and metadata catalog.
 * `selectedWithoutTools` is set when the account enables the requested model
 * outside the coding picker but Codex can't list it (no listed tool calling).
 * @param {string} apiKey
 * @returns {Promise<{ pickerCatalog: import("../../fireworks/models.mjs").CatalogEntry[] | null, codexCatalog: { models: unknown[] } | null, snapshot: import("../../fireworks/serverless-catalog-cache.mjs").ServerlessCatalogSnapshot | null, catalogAvailable: boolean, catalogFetchFailed?: boolean, selectedWithoutTools?: boolean }>}
 */
export async function loadCodexCatalogBundle(apiKey, { modelId = "", keepModelId = "" } = {}) {
  if (!apiKey) {
    return { pickerCatalog: null, codexCatalog: null, snapshot: null, catalogAvailable: false };
  }

  try {
    // ChatGPT sign-in models are never in the Fireworks catalog: don't refetch for them.
    const checked = modelId && !isCodexOpenaiModelSlug(shortFireworksModelRef(modelId)) ? [modelId] : [];
    const loaded = await loadServerlessCatalogFor(apiKey, checked);
    // A plain re-`on` keeps the row for the model already pinned.
    const selectedRef = shortFireworksModelRef(modelId || keepModelId);
    const snapshot = getServerlessCatalogSnapshot();
    if (!snapshot) {
      throw new Error("Serverless catalog snapshot is unavailable.");
    }
    const entries = preferLatestAliases(loaded.catalog);
    const selected = selectedCatalogEntry(snapshot, selectedRef);
    if (selected && !entries.some((entry) => entry.id === selected.id)) {
      entries.push(selected);
    }
    const preferredSnapshot = { ...snapshot, entries };
    const codexCatalog = buildCodexCatalogFromSnapshot(preferredSnapshot, loaded.rawModels);
    const accountOnly = Boolean(modelId) && !isCodexOpenaiModelSlug(selectedRef)
      && !isModelInCatalog(selectedRef, snapshot.entries)
      && isModelEnabledOnAccount(selectedRef, [], snapshot.accountModelIds);
    return {
      pickerCatalog: entries,
      codexCatalog,
      snapshot,
      catalogAvailable: loaded.source !== "stale",
      selectedWithoutTools: accountOnly && !codexCatalogContainsModel(codexCatalog, selectedRef),
    };
  } catch (error) {
    codexCatalogFetchWarning(error);
    return { pickerCatalog: null, codexCatalog: null, snapshot: null, catalogAvailable: false, catalogFetchFailed: true };
  }
}

export const CODEX_CATALOG_UNAVAILABLE_MESSAGE =
  "Couldn't load the Fireworks model list, and there is no usable saved copy, so Codex would show no Fireworks models. "
  + "Nothing was changed. Run the same command again in a moment.";

// An automatic upgrade repairs the provider whatever the picker's state, and
// `--model auto` is the documented way out of a picker Nexus can't read. A
// malformed picker, or one with no named row (a blank name counts as none), is
// no saved copy: keeping it would leave Codex with no Fireworks models.
function assertCodexPickerAvailable({ catalogFetchFailed, preserveCustomCodexCatalog, managedModels = [], managedCatalogUnreadable }) {
  if (!catalogFetchFailed || preserveCustomCodexCatalog || managedCatalogUnreadable
    || managedModels.some((row) => typeof row?.slug === "string" && row.slug.trim())) return;
  throw new Error(CODEX_CATALOG_UNAVAILABLE_MESSAGE);
}

/** The gateway provider's base_url for the active account's residency: what `on` writes. */
export function codexGatewayBaseUrl() {
  return fireworksInferenceUrl(CODEX_FIREWORKS_BASE_URL, activeAccountResidency("codex"));
}

// A stripped repair loses the root routing too. Recover just the picker and
// pin from complete root statements, never from strings or nested tables.
function pickerBeforeRepair(raw, home, configPath) {
  const root = {};
  const customRefs = new Set();
  for (const part of statements(raw, { recoverAssignment: isDuplicateProviderHeadersLine })) {
    if (part.header) break;
    for (const key of ["model_catalog_json", "model_provider", "model"]) {
      if (!Object.hasOwn(part.doc.root, key)) continue;
      const value = part.doc.root[key];
      if (key === "model_catalog_json" && typeof value === "string" && value.trim()
        && !managedPickerPath(home, configPath, value)) {
        customRefs.add(value);
      }
      // Conflicting assignments are ambiguous only for this key.
      root[key] = Object.hasOwn(root, key) && root[key] !== value ? undefined : value;
    }
  }
  // A single user choice takes precedence over a leftover generated line.
  if (customRefs.size === 1) root.model_catalog_json = customRefs.values().next().value;
  return { root };
}

async function readCodexSelection({
  home, configPath, catalogPath, catalogAvailable, catalogSnapshot, modelId, recoveryTarget, preserveCustomCodexCatalog,
}) {
  const original = await readRawSnapshotIfExists(configPath);
  const { raw: currentRaw, doc, repair } = readCodexConfigDoc(configPath, original.raw);
  const snapshot = { ...original, raw: currentRaw };
  const picker = preserveCustomCodexCatalog && repair === "stripped" ? pickerBeforeRepair(original.raw, home, configPath) : doc;
  const upgrade = preserveCustomCodexCatalog ? await readCodexUpgradeCatalog(home, configPath, picker) : null;
  // A live picker can predate per-profile catalogs. Only follow the two
  // paths derived from the home and profile, even if the backup is gone.
  if (upgrade?.managedPath) {
    catalogPath = upgrade.managedPath;
  } else if (!upgrade && home && catalogPath && (fireconnectManaged(doc) || disconnectCodexGateway(doc))) {
    catalogPath = codexActiveCatalogPath(home, configPath, doc, catalogPath);
  }
  // Read an old shared picker for model continuity, but never rebuild it
  // in place while another profile uses it.
  let isolate = !upgrade?.preservedRef && home && catalogPath && path.resolve(catalogPath) === path.resolve(codexCatalogPath(home))
    && await catalogReferencedByOtherConfig(catalogPath, configPath, home);
  let catalogWarning = upgrade?.skipReason && codexCatalogWarning(upgrade.managedPath, upgrade.skipReason);
  let preservedRef = upgrade?.preservedRef;
  let upgradeSnapshot = upgrade?.snapshot;
  if (upgrade && !preservedRef && catalogPath && (isolate || !upgradeSnapshot)) {
    const destination = isolate ? codexPrivateCatalogPath(configPath) : catalogPath;
    upgradeSnapshot = await readUpgradeCatalogSnapshot(destination);
    if (!upgradeSnapshot) {
      catalogWarning = codexCatalogWarning(destination, UNREADABLE_PICKER);
      // Even an unusable destination must not block a provider repair.
      preservedRef = typeof picker.root.model_catalog_json === "string" ? picker.root.model_catalog_json : "";
      isolate = false;
    }
  }
  const referencesManagedCatalog = upgrade ? Boolean(upgrade.managedPath) && preservedRef === undefined
    : catalogPath && snapshotReferencesFireworksCatalog(snapshot.raw, codexCatalogRef(home, catalogPath));
  let active = upgrade ?? {};
  if (!upgrade && referencesManagedCatalog) {
    active = await readRawIfExists(catalogPath).then(parseManagedCodexCatalog).catch((error) => {
      if (fireconnectManaged(doc) && ["EACCES", "EPERM", "EISDIR", "ENOTDIR"].includes(error.code)) {
        if (modelId && codexModelRef(modelId) === CODEX_DEFAULT_MODEL) {
          return { exists: false, catalog: null, unreadable: true };
        }
        throw new Error("Nexus couldn't read the managed Codex picker. Restore access to the picker, or to switch to Auto, run "
          + recoveryTarget + ".", { cause: error });
      }
      throw error;
    });
  }
  const { exists: hasManagedCatalogFile, catalog: managedCatalog, unreadable: managedCatalogUnreadable } = active;
  const managedModels = managedCatalog?.models ?? [];

  // Only reuse the current model when the gateway provider is already active —
  // switching from Foundry must not carry over a Foundry deployment name and
  // mangle it into accounts/fireworks/models/<deployment>.
  const gateway = repair === "stripped" && preservedRef
    ? picker.root.model_provider === CODEX_FIREWORKS_PROVIDER_ID
    : fireconnectManagedVariant(doc) === "fireworks";
  const pin = gateway && typeof picker.root.model === "string" ? picker.root.model : "";
  const currentGatewayModel = codexModelRef(pin);
  // A plain re-`on` (no explicit model) drops a carried-over FireRouter
  // selection to `auto`. A FireRouter `--model` is rejected at admission, so
  // `modelId` is never a FireRouter route from the CLI.
  // Only the owner of a custom picker can choose a replacement row.
  const preservedPin = preservedRef && !modelId && currentGatewayModel;
  const storedModel = shortFireworksModelRef(
    modelId || preservedPin || dropRetiredModelId(currentGatewayModel) || defaultMainModel(),
  );
  const savedFireworksModel = !catalogAvailable && (!modelId || !catalogSnapshot) && managedModels.some((row) =>
    codexModelRef(row?.slug) === storedModel && isCodexFireworksPickerRow(row));
  const unverifiedSelection = Boolean(modelId || currentGatewayModel)
    && isCodexSignInGptCandidate(storedModel)
    && !isCodexOpenaiModelSlug(storedModel)
    && !isModelEnabledOnAccount(storedModel, catalogSnapshot?.entries, catalogSnapshot?.accountModelIds)
    && !savedFireworksModel;
  if (modelId && unverifiedSelection) {
    throw new Error(`Nexus couldn't verify current access to "${storedModel}". A saved Codex picker entry doesn't establish access. `
      + "To switch, run " + recoveryTarget + ".");
  }
  const exclusionReason = codexModelExclusionReason(storedModel);
  if (exclusionReason && !preservedPin) {
    throw new Error(exclusionReason);
  }
  // The custom picker may have only the original spelling (e.g. bare auto).
  const modelSlug = preservedPin ? pin : codexModelSlug(storedModel);
  return { doc, snapshot, preservedRef, modelSlug, isolate, upgradeSnapshot, sourceCatalogPath: catalogPath, originalRaw: original.raw,
    referencesManagedCatalog, hasManagedCatalogFile, managedCatalog, managedModels, managedCatalogUnreadable,
    currentGatewayModel, storedModel, unverifiedSelection, catalogWarning };
}

function isPathWithin(base, target) {
  if (!base || !target) return false;
  const resolvedBase = path.resolve(base);
  if (resolvedBase === path.parse(resolvedBase).root) return false;
  const rel = path.relative(resolvedBase, path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function enableCodexFireworks({
  configPath,
  dataDir,
  home = "",
  apiKey,
  effectiveApiKey = "",
  modelId,
  catalogPath = "",
  preserveCustomCodexCatalog = false,
  catalog = null,
  catalogSnapshot = null,
  catalogAvailable = false,
  catalogFetchFailed = false,
  telemetryHeaders = buildFireconnectTelemetryHeaders("codex"),
  anthropicKey = "",
  ultrafast = null,
  keyExport = null,
  recoveryTarget = "`nexus codex on --model auto`",
  beforeWrite,
  resolveConfigOptions,
  rateHook = false,
}) {
  const resolvedEffective = effectiveApiKey
    || (apiKey === CODEX_API_KEY_ENV_REF ? "" : apiKey);
  if (!resolvedEffective) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }

  // Explicit selections can be rejected before waiting for Codex to quit.
  // Do not reuse that preflight state: Codex can save settings as it exits.
  const backupPath = codexBackupPath(dataDir, configPath);
  // An automatic re-on has no explicit model. Codex may have saved a new
  // selection while quitting, after the command resolved its default.
  if (preserveCustomCodexCatalog) modelId = "";
  const selectionOptions = { home, configPath, catalogAvailable, catalogSnapshot, modelId, recoveryTarget, preserveCustomCodexCatalog };
  const pickerCheck = { catalogFetchFailed: catalogFetchFailed && !catalog, preserveCustomCodexCatalog };
  if (beforeWrite && (modelId || pickerCheck.catalogFetchFailed)) {
    const picker = catalogForBackup(home, configPath, catalogPath, readCodexBackup(backupPath, home) ?? {});
    assertCodexPickerAvailable({ ...pickerCheck, ...await readCodexSelection({ ...selectionOptions, catalogPath: picker }) });
  }
  await beforeWrite?.();
  // Option resolution may wait on the gateway. Capture the selection and
  // its recovery snapshot together after that wait.
  let optionsSource;
  if (preserveCustomCodexCatalog && resolveConfigOptions) {
    optionsSource = (await readRawSnapshotIfExists(configPath)).raw;
    const { doc, raw } = readCodexConfigDoc(configPath, optionsSource);
    ({ anthropicKey, ultrafast, keyExport } = await resolveConfigOptions(doc, raw));
  }
  const existingBackup = readCodexBackup(backupPath, home) ?? {};
  const { doc, snapshot, preservedRef, modelSlug, isolate, upgradeSnapshot, sourceCatalogPath, originalRaw,
    referencesManagedCatalog, hasManagedCatalogFile, managedCatalog,
    managedModels, managedCatalogUnreadable, currentGatewayModel, storedModel, unverifiedSelection, catalogWarning } = await readCodexSelection({
    ...selectionOptions, catalogPath: catalogForBackup(home, configPath, catalogPath, existingBackup),
  });
  if (optionsSource !== undefined && optionsSource !== originalRaw) {
    throw new Error("Codex settings changed during upgrade. Retry the upgrade.");
  }
  assertCodexPickerAvailable({ ...pickerCheck, managedModels, managedCatalogUnreadable });
  catalogPath = isolate ? codexPrivateCatalogPath(configPath) : sourceCatalogPath;
  const catalogRef = preservedRef ?? codexCatalogRef(home, catalogPath);
  if (!preserveCustomCodexCatalog && resolveConfigOptions) {
    ({ anthropicKey, ultrafast, keyExport } = await resolveConfigOptions(doc, snapshot.raw));
  }

  const baseUrl = codexGatewayBaseUrl();
  const providerTable = codexGatewayTable(doc, baseUrl) ?? {};
  // Codex's own sign-in pays for GPT turns, so an OpenAI key never rides
  // along. An Anthropic key (saved with `nexus auto`, or already in this
  // table) does, for Claude turns.
  const droppedKeyHeaders = anthropicKey ? [OPENAI_BYOK_HEADER] : CODEX_PROVIDER_KEY_HEADERS;
  const removedProviderKeys = Boolean(
    omitHeaders(providerTable.http_headers, droppedKeyHeaders)
      || omitHeaders(providerTable.env_http_headers, droppedKeyHeaders),
  );
  const httpHeaders = {
    ...mergeFireconnectTelemetryHeaders(
      withoutHeaders(providerTable.http_headers, CODEX_REBUILT_HEADERS),
      telemetryHeaders,
    ),
    ...(anthropicKey ? { [ANTHROPIC_BYOK_HEADER]: anthropicKey } : {}),
  };
  const routing = {
    providerId: CODEX_FIREWORKS_PROVIDER_ID,
    baseUrl,
    modelId: modelSlug,
    apiKey: resolvedEffective,
    literalAuth: true,
    chatgptLogin: true,
    // With a key export, Codex fetches the key into the same header itself, and
    // refuses a config that also sets it here.
    httpHeaders: keyExport
      ? withoutHeaders(httpHeaders, [CODEX_CHATGPT_FIREWORKS_KEY_HEADER])
      : withChatgptLoginFireworksKey(httpHeaders, resolvedEffective),
    keyExport,
    // Either way Nexus supplies the key header, so an env copy of it would
    // send a second, possibly stale, key.
    envHttpHeaders: withoutHeaders(
      providerTable.env_http_headers,
      [...CODEX_REBUILT_HEADERS, CODEX_CHATGPT_FIREWORKS_KEY_HEADER],
    ),
    pet: canInstallCodexPet(configPath),
  };
  // The Ultra-fast footer (ultrafast-patch.mjs); the server picks the pet's
  // animations only when the pet is Nexus's.
  routing.ultrafast = ultrafast
    ? { ...ultrafast, configPath, petDir: routing.pet ? codexPetDir(configPath) : "", cacheFile: codexUltrafastCachePath(dataDir, configPath) }
    : null;
  // Refuse before the backup or catalog is touched, so a refused `on` leaves
  // nothing behind for `off` to restore.
  assertCodexConfigWritable(
    configPath,
    patchFireconnectRoutingRaw(snapshot.raw, { ...routing, catalogPath: catalogRef }),
  );
  const hasBackup = existingBackup.snapshot !== undefined;
  // Only snapshot pre-Fireconnect config. If routing is already active but the
  // backup file is gone, the original cannot be recovered — re-on must not
  // snapshot the Fireworks config or off would restore routing.
  const shouldSnapshot = !hasBackup && preservedRef === undefined && !ownsCodexRouting(doc);
  const snapshotPicker = () => upgradeSnapshot ?? readRawSnapshotIfExists(catalogPath);

  if (shouldSnapshot) {
    // When the backup is gone after a manual switch, the dormant picker
    // belongs to the routing we strip from the new snapshot. Preserve an
    // unrelated file at the destination, including an isolation target.
    const stripDormant = disconnectCodexGateway(doc);
    const dormantPicker = stripDormant && referencesManagedCatalog && !isolate;
    const catalogSnapshot = catalogPath && !dormantPicker
      ? await snapshotPicker()
      : { existed: false, raw: "" };
    ensurePrivateParent(backupPath);
    await writeJson(backupPath, {
      configPath: path.resolve(configPath),
      // A user can switch providers while Nexus is on and lose the backup.
      // Keep their new selection without snapshotting a dormant key or picker.
      lastWrittenModel: routing.modelId,
      snapshot: stripDormant
        ? { ...snapshot, raw: restoreCodexRoutingRaw("", snapshot.raw, { gatewayOwned: true, catalogPath }) }
        : snapshot,
      catalogPath: catalogPath ? path.resolve(catalogPath) : "",
      catalogSnapshot,
    }, { mode: 0o600 });
  }

  // Match the last pin written by Nexus. A model the user picked along
  // with a new provider takes precedence when disconnecting.
  if (hasBackup && (isolate || existingBackup.lastWrittenModel !== routing.modelId)) {
    assertBackupMatchesConfig(existingBackup, configPath, backupPath);
    if (isolate) {
      existingBackup.sharedCatalogSnapshot = existingBackup.catalogSnapshot;
      existingBackup.catalogPath = catalogPath;
      existingBackup.catalogSnapshot = await snapshotPicker();
    }
    await writeJson(backupPath, { ...existingBackup, lastWrittenModel: routing.modelId }, { mode: 0o600 });
  }

  // FireRouter rows only survive when the selection itself is a FireRouter
  // route (an explicit `--model firerouter...`); every other `on` drops them,
  // stale labelled rows included.
  const keptManagedModels = managedModels.filter(
    (row) => !isCodexStaleFirerouterRow(row)
      && !isUnverifiedCodexSignInRow(row)
      && !isAutoInstantModelId(row?.slug ?? "")
      && (isFirerouterModelPattern(storedModel) || !isFirerouterModelPattern(row?.slug ?? "")),
  );

  const planCoverage = readCodexPlanCoverage(path.dirname(configPath));
  let effectiveCatalogPath = "";
  let catalogWritten = false;
  let catalogModelsWritten = [];
  let catalogToWrite = null;
  if (preservedRef !== undefined) {
    effectiveCatalogPath = preservedRef;
  } else if (catalog && catalogPath && !managedCatalogUnreadable) {
    // Earlier releases' bare `auto` row becomes `nexus/auto` before the
    // refresh, so it isn't kept beside the fresh `nexus/auto` row.
    // Shared list policy: a managed catalog tracks the account's catalog on
    // every `on`, `--model` or not; a fresh install seeds the whole fetched
    // catalog (the file drives the ChatGPT app model dropdown, so a
    // single-row file leaves no menu to pick from). The selected model is
    // appended when the fetched set doesn't have it.
    const models = managedCatalog
      ? refreshCodexCatalogRows(withCodexAutoRows(keptManagedModels), catalogSnapshot, catalog.models ?? [], {
        catalogAvailable,
        selected: storedModel,
      })
      : (catalog.models ?? []);
    const nextCatalog = {
      ...(managedCatalog ?? catalog),
      models: withCodexConstantFields(withCodexAutoRows(withCodexSignInRows(
        addCodexSelectedModel(models, catalog, storedModel, planCoverage),
        keptManagedModels,
        planCoverage,
      ))),
    };
    if ((managedCatalog || nextCatalog.models.length > 0)
      && (!managedCatalog
        || JSON.stringify(nextCatalog.models) !== JSON.stringify(managedModels))) {
      catalogToWrite = nextCatalog;
    }
    if (codexCatalogContainsModel(nextCatalog, storedModel)) {
      effectiveCatalogPath = catalogRef;
      catalogWritten = true;
    }
    catalogModelsWritten = nextCatalog.models.map((entry) => entry.slug).filter(Boolean).map(codexModelRef);
  } else if (hasManagedCatalogFile || (unverifiedSelection && referencesManagedCatalog)) {
    const addSelection = modelId || (preserveCustomCodexCatalog && storedModel === CODEX_DEFAULT_MODEL);
    const signInBase = addSelection
      ? addCodexSelectedModel(keptManagedModels, null, storedModel, planCoverage)
      : keptManagedModels;
    const nextModels = withCodexConstantFields(withCodexAutoRows(withCodexSignInRows(signInBase, signInBase, planCoverage)));
    const nextCatalog = {
      ...managedCatalog,
      models: nextModels,
    };
    if (!managedCatalog || JSON.stringify(nextModels) !== JSON.stringify(managedModels)) {
      catalogToWrite = nextCatalog;
    }
    if (codexCatalogContainsModel(nextCatalog, storedModel)) {
      effectiveCatalogPath = catalogRef;
    }
  }

  // An unchanged picker still needs to exist at its new destination.
  if (isolate && managedCatalog && !catalogToWrite) catalogToWrite = managedCatalog;
  const nextCatalogPath = unverifiedSelection && referencesManagedCatalog ? catalogRef : effectiveCatalogPath;
  const nextRaw = patchFireconnectRoutingRaw(snapshot.raw, { ...routing, catalogPath: nextCatalogPath });
  const switchingFromPrunedRow = !isolate && catalogToWrite && currentGatewayModel && currentGatewayModel !== storedModel
    && managedModels.some((row) => codexModelRef(row?.slug) === currentGatewayModel && isUnverifiedCodexSignInRow(row))
    && !codexCatalogContainsModel(catalogToWrite, currentGatewayModel);
  // Only carry permissions forward for an in-place refresh of the active catalog.
  const pickerPermissions = referencesManagedCatalog && !isolate ? upgradeSnapshot : undefined;
  if (switchingFromPrunedRow) {
    // Keep the old pick until its replacement is pinned, and make the new pick
    // available before changing the pin.
    if (effectiveCatalogPath && !codexCatalogContainsModel(managedCatalog, storedModel)) {
      const replacement = catalogToWrite.models.find((row) => codexModelRef(row?.slug) === storedModel);
      await writeCodexCatalogFile(catalogPath, { ...managedCatalog, models: [...managedModels, replacement] }, pickerPermissions);
    }
  } else if (catalogToWrite) {
    await writeCodexCatalogFile(catalogPath, catalogToWrite, pickerPermissions);
  }
  await mkdir(path.dirname(configPath), { recursive: true });
  if (nextRaw !== originalRaw) {
    await writeCodexConfig(configPath, nextRaw, { mode: 0o600 });
  }
  if (switchingFromPrunedRow) {
    await writeCodexCatalogFile(catalogPath, catalogToWrite, pickerPermissions);
  }
  if (!modelId && fireconnectManaged(doc) && doc.root.model_catalog_json && !nextCatalogPath) {
    console.log("Warning: Nexus removed model_catalog_json because it could not use that picker for the current Codex model.");
  }
  const ultrafastWritten = Boolean(routing.ultrafast) && hasCodexUltrafast(nextRaw);
  // The Fireworks terminal pet, after the config write so its folder only
  // exists while Nexus routes Codex; only when the config selects it (not when
  // the user chose their own pet).
  if (selectsCodexPet(nextRaw)) {
    await installCodexPet(configPath);
    // During a boost, the next Codex shows the boost pet, not the plain one
    // just reinstalled (Codex reads the pet only when it starts). Only with
    // Nexus's footer in the config: its server is what clears the tile when the
    // boost ends, and a config that kept the user's own footer has none.
    if (ultrafastWritten) await applyCachedBoostToPet(codexPetDir(configPath), resolvedEffective, { cacheFile: routing.ultrafast.cacheFile });
  }
  // The server writes its cache with an all-at-once rename, which needs the
  // folder to exist. Best effort: without it the footer still works, uncached.
  if (ultrafastWritten) {
    await mkdir(path.dirname(routing.ultrafast.cacheFile), { recursive: true, mode: 0o700 })
      .catch((error) => console.log(codexUltrafastCacheWarning(routing.ultrafast.cacheFile, error)));
  }
  // Stateless `/rate` hook in ~/.codex/hooks.json, installed after config.toml
  // only when opted in (`--experimental-rate`, `NEXUS_CODEX_RATE_HOOK=1`, or
  // `harnesses.codex.rateHook: true`) so default Codex users do not hit Codex's
  // hook trust prompt (best effort: never fails `on`).
  const ambientHome = process.env.HOME?.trim()
    || (process.platform === "win32" ? process.env.USERPROFILE?.trim() || "" : "");
  const isDefaultCodexConfig = Boolean(ambientHome)
    && path.resolve(configPath) === path.resolve(codexConfigPath(ambientHome));
  let rateHookStatus = "unchanged";
  let rateHookInstalled = false;
  if (rateHook) {
    try {
      const hookResult = await installCodexRateHookWithStatus(configPath, {
        passConfigPathArg: !isDefaultCodexConfig,
        dataDir,
      });
      rateHookStatus = hookResult.status;
      rateHookInstalled = hookResult.installed === true;
      if (hookResult.status === "skipped") {
        console.log(codexRateHookInstallWarning(hookResult.hooksPath, hookResult.reason));
      }
    } catch (error) {
      rateHookStatus = "skipped";
      rateHookInstalled = false;
      console.log(codexRateHookInstallWarning(codexHooksPathFor(configPath), error));
    }
  } else {
    const explicitHome = home?.trim() || "";
    const optOutHome = explicitHome
      || (ambientHome
        && isPathWithin(ambientHome, configPath)
        && (!dataDir || isPathWithin(ambientHome, dataDir))
        ? ambientHome
        : "");
    let removedAny = false;
    const warnRemove = (targetConfigPath, error) => {
      console.log(`Warning: could not remove Codex /rate hook in ${codexHooksPathFor(targetConfigPath)} (${error?.message || error}).`);
    };
    try {
      if (await removeCodexRateHookWithBestBackup(configPath, { home: optOutHome, dataDir })) {
        removedAny = true;
      }
    } catch (error) {
      warnRemove(configPath, error);
    }
    if (optOutHome) {
      const defaultConfigPath = codexConfigPath(optOutHome);
      const defaultDataDir = codexDataDir(optOutHome);
      if (path.resolve(configPath) !== path.resolve(defaultConfigPath)) {
        try {
          if (await removeCodexRateHookWithBestBackup(defaultConfigPath, {
            home: optOutHome,
            dataDir: defaultDataDir,
            extraDataDirs: [dataDir],
          })) {
            removedAny = true;
          }
        } catch (error) {
          warnRemove(defaultConfigPath, error);
        }
      }
      try {
        if (await removeCustomCodexRateHooks(optOutHome, {
          defaultConfigPath,
          dataDir: defaultDataDir,
          extraDataDirs: [dataDir],
          excludeConfigPaths: [configPath],
          onError: warnRemove,
        })) {
          removedAny = true;
        }
      } catch (error) {
        warnRemove(defaultConfigPath, error);
      }
    }
    if (removedAny) {
      rateHookStatus = "removed";
    }
  }

  return {
    model: storedModel,
    modelsAdded: catalogWritten
      ? catalogModelsWritten
      : [storedModel],
    apiKeyMode: keyExport ? "keychain" : "literal",
    catalogWritten,
    removedProviderKeys,
    unverifiedSelection,
    ...(catalogWarning && { catalogWarning }),
    rateHook: Boolean(rateHook),
    rateHookStatus,
    rateHookInstalled,
  };
}

/**
 * Re-bake the gateway `[model_providers.fireworks-ai]` auth after a `login`/rotation.
 * Converts legacy env-reference auth to a literal. Azure (`fireworks-azure`) is skipped.
 * A personal `fireworks-ai` provider (no Nexus backup or markers) is left alone.
 * @param {{ configPath: string, fireworksKey: string, dataDir?: string, home?: string }} opts
 * @returns {Promise<boolean>}
 */
export async function refreshCodexGatewayKey({ configPath, fireworksKey, dataDir = "", home = "" }) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const { raw, doc, repair } = readCodexConfigDocForPatch(configPath, snapshot.raw);
  if (!nexusOwnsCodexFireworks(doc, { configPath, dataDir, home })) {
    return false;
  }
  const nextRaw = refreshedCodexGatewayKeyRaw(raw, doc, key);
  if (nextRaw === null && !repair) {
    return false;
  }
  await writeCodexConfig(configPath, nextRaw ?? raw, { mode: 0o600 });
  return true;
}

/**
 * `raw` with the gateway provider's auth set to `key`, or null when it already
 * holds it or Codex isn't on the gateway.
 * @param {string} raw
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 * @param {string} key
 */
function refreshedCodexGatewayKeyRaw(raw, doc, key) {
  if (fireconnectManagedVariant(doc) !== "fireworks") {
    return null;
  }
  const stored = codexStoredAuthRef(doc);
  const provider = doc.tables[CODEX_PROVIDER_TABLE];
  if (codexUsesKeyExport(provider)) {
    return null; // Codex fetches the current key itself
  }
  if (codexChatgptLoginFireworksKey(provider)) {
    if (stored === key) {
      return null;
    }
    return patchCodexProviderAuthRaw(raw, {
      apiKey: key,
      literalAuth: true,
      chatgptLogin: true,
      httpHeaders: withChatgptLoginFireworksKey(provider.http_headers, key),
    });
  }
  if (codexAuthKeyMode(stored) === "env-reference") {
    return patchCodexProviderAuthRaw(raw, { apiKey: key, literalAuth: true });
  }
  if (!stored || !isFireworksShapedKey(stored) || stored === key) {
    return null;
  }
  return patchCodexProviderAuthRaw(raw, { apiKey: key, literalAuth: true });
}

/**
 * Remove the named provider-key headers from the gateway provider's
 * `http_headers` in config.toml, keeping the Fireworks key and every other
 * header. An inactive Nexus table can supply a key again on the next `on`.
 * @param {{ configPath: string, headerNames: string[], hasBackup?: boolean }} opts
 * @returns {Promise<boolean>}
 */
export async function removeCodexSavedProviderKeys({ configPath, headerNames, hasBackup = false }) {
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const { raw, doc, repair } = readCodexConfigDocForPatch(configPath, snapshot.raw);
  const provider = doc.tables[CODEX_PROVIDER_TABLE];
  const headers = omitHeaders(provider?.http_headers, headerNames);
  if (!codexGatewayTable(doc) || !codexChatgptLoginTable(provider) || (!hasBackup && !ownsCodexGateway(doc))) {
    // The sweep reports the path for manual cleanup. A provider that was
    // replaced may belong to the user, even if its name is unchanged.
    if (headers) throw new Error("Cannot safely remove provider headers from an unverified Codex provider.");
    return false;
  }
  if (!headers) {
    if (repair) {
      await writeCodexConfig(configPath, raw, { mode: 0o600 });
    }
    return false;
  }
  const nextRaw = patchCodexProviderAuthRaw(raw, {
    apiKey: codexStoredAuthRef(doc),
    literalAuth: true,
    chatgptLogin: true,
    httpHeaders: headers,
    keyExport: codexNexusKeyExport(provider),
  });
  // Verify the requested headers are gone before reporting a successful unset.
  if (omitHeaders(readTomlDoc(nextRaw).tables[CODEX_PROVIDER_TABLE]?.http_headers, headerNames)) {
    throw new Error("The Codex config still contains the requested provider headers.");
  }
  await writeCodexConfig(configPath, nextRaw, { mode: 0o600 });
  return true;
}

export async function disableCodexFireworks({ configPath, dataDir, home = "", catalogPath = "" }) {
  // Sidecar assets first: a disable that stops after restoring the config would
  // leave Codex unrouted, and `off` / `uninstall` would never come back for them.
  await removeCodexPet(configPath);
  await removeCodexRateHook(configPath, { dataDir });
  const backupPath = codexBackupPath(dataDir, configPath);
  const backup = readCodexBackup(backupPath, home) ?? {};
  const snapshot = await readRawIfExists(configPath);
  const { raw: currentRaw, doc, repair } = readCodexConfigDoc(configPath, snapshot.raw);
  const repaired = currentRaw !== snapshot.raw;
  const hasBackup = backup.snapshot !== undefined;
  catalogPath = hasBackup ? catalogForBackup(home, configPath, catalogPath, backup)
    : catalogPath && codexActiveCatalogPath(home, configPath, doc, catalogPath);
  const catalogRef = codexCatalogRef(home, catalogPath);

  // The selected endpoint alone cannot prove ownership.
  if (!hasBackup && !repaired && !disconnectCodexGateway(doc) && fireconnectManagedVariant(doc) !== "azure") {
    return "noop";
  }

  assertBackupMatchesConfig(backup, configPath, backupPath);

  if (hasBackup) {
    if (backupContainsManagedRouting(backup)) {
      await unlink(backupPath);
    } else {
      if (snapshot.existed) {
        const original = backup.snapshot;
        const originalRaw = original.existed ? original.raw : "";
        const restored = restoreCodexRoutingRaw(originalRaw, currentRaw, {
          gatewayOwned: disconnectCodexGateway(doc, true),
          lastWrittenModel: backup.lastWrittenModel,
          strippedRepair: repair === "stripped",
          backupFree: false,
          azureOwned: fireconnectManagedVariant(doc) === "azure",
          catalogPath: backup.catalogPath,
        });
        if (restored !== originalRaw) {
          assertCodexConfigWritable(configPath, restored);
          // Keep newly written settings private, even when the old file was shared.
          backup.snapshot = { existed: true, raw: restored, mode: 0o600 };
        }
      }
      await restoreConfigFromBackup(backup, configPath, backupPath, catalogPath, home);
      if (!backup.catalogSnapshot && !snapshotReferencesFireworksCatalog(backup.snapshot.raw, catalogRef)) {
        await unlinkCatalogIfExists(catalogPath, configPath, home);
      }
      return "restored";
    }
  }

  if (!snapshot.existed) {
    await unlinkCatalogIfExists(catalogPath, configPath, home);
    return "noop";
  }

  const stripped = await stripManagedRoutingFromConfig(configPath, snapshot.raw, doc, repaired, catalogPath);
  const currentSnapshot = stripped ? await readRawIfExists(configPath) : snapshot;
  // A surviving custom reference gives us no ownership of the inactive file.
  if (!readTomlDoc(currentSnapshot.raw).root.model_catalog_json) {
    await unlinkCatalogIfExists(catalogPath, configPath, home);
  }
  return stripped ? "stripped" : "noop";
}

export async function readCodexTomlIfExists(configPath) {
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return { existed: false, doc: emptyTomlDoc(), repaired: false, repair: null };
  }
  const { raw, doc, repair } = readCodexConfigDoc(configPath, snapshot.raw);
  return { existed: true, doc, raw, repaired: raw !== snapshot.raw, repair };
}
