import { readFile } from "node:fs/promises";
import path from "node:path";
import { runHarnessCommand } from "../../cli/commands/harness.mjs";
import { parseCli } from "../../cli/parse-args.mjs";
import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { autoProviderKeysInScope } from "../../config/auto-providers.mjs";
import { codexModelSwitchTarget } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { isRetiredModelId } from "../../fireworks/model-id.mjs";
import {
  isLegacyCodexAutoSlug,
  isStaleCodexAutoLabel,
  isStaleCodexAutoLadder,
  isStaleCodexOpenaiFallbackLadder,
  isUnverifiedCodexSignInRow,
  hasStaleCodexBundledMetadata,
  missingCodexSignInRows,
} from "./catalog.mjs";
import {
  CODEX_DEFAULT_MODEL,
  CODEX_PROVIDER_TABLE,
  readCodexUpgradeCatalog,
  codexChatgptLoginFireworksKey,
  codexChatgptLoginTable,
  codexConfigPath,
  codexConfigUsesKeyExport,
  codexCurrentModelId,
  nexusOwnsCodexFireworks,
  nexusOwnsUnparsedCodexConfig,
  readCodexTomlIfExists,
} from "./core.mjs";
import { codexUltrafastInstall } from "./ultrafast.mjs";
import { readCodexPlanCoverage } from "./plan-coverage.mjs";
import { keyExportArgv } from "../../cli/path.mjs";
import { exportFireworksApiKey } from "../../keys/export-key.mjs";
import { gatewayKeyExportStatus, installedCodexVersions, planCodexKeyExport } from "./key-export-plan.mjs";
import { CODEX_KEY_EXPORT_MIN_VERSION, codexKeyExportBlocker, codexNexusKeyExport, sameCodexKeyExport } from "./key-export.mjs";
import { canPatchCodexUltrafast, configuredCodexUltrafastCacheFile, configuredCodexUltrafastServer, stripCodexUltrafastRaw } from "./ultrafast-patch.mjs";

export const CODEX_SIGN_IN_UPGRADE_NOTE =
  "Switched Codex to its own sign-in: config.toml now sets requires_openai_auth = true and sends "
  + "your Fireworks key in the x-fireworks-api-key header, so your ChatGPT plan or the OpenAI key "
  + "you sign Codex in with pays for GPT turns. Run `codex login` if Codex asks you to sign in, "
  + "then restart Codex.";

export const CODEX_KEY_EXPORT_NOTE =
  "Removed your Fireworks key from Codex's config.toml: Codex now gets it from Nexus's key store "
  + "through `nexus key export` when it needs it. Restart Codex to pick it up.";

export const CODEX_KEY_EXPORT_MOVED_NOTE =
  "Pointed Codex's Fireworks key lookup at the updated Nexus. Restart Codex to pick it up.";

export const CODEX_KEY_EXPORT_OLD_CODEX_NOTE =
  `Your Codex is older than ${CODEX_KEY_EXPORT_MIN_VERSION} and can't fetch your Fireworks key from Nexus's `
  + "key store, so your Fireworks key is saved in Codex's config.toml again. Update Codex, then run "
  + "`nexus codex on` to keep it only in Nexus's key store. Restart Codex to pick it up.";

export const CODEX_KEY_BACK_IN_CONFIG_NOTE =
  "Your Fireworks key is saved in Codex's config.toml again: Codex couldn't be set up to fetch it "
  + "from Nexus's key store. Run `nexus codex on` to see why. Restart Codex to pick it up.";

export const CODEX_KEY_EXPORT_ROLLBACK_NOTE =
  "The Fireworks gateway no longer accepts your key the way Codex fetches it from Nexus's key store, "
  + "so your Fireworks key is saved in Codex's config.toml again. A later Nexus upgrade or "
  + "`nexus codex on` moves it back out once the gateway accepts it. Restart Codex to pick it up.";

export const CODEX_ENV_PROVIDER_KEYS_NOTE =
  "Removed the ANTHROPIC_API_KEY / OPENAI_API_KEY references an earlier FireConnect wrote into "
  + "Codex's config.toml: Nexus CLI no longer sends keys from your environment. To let Nexus Auto "
  + "use your Anthropic key in Codex, run `nexus auto --anthropic-api-key <key>`. Restart Codex to "
  + "pick it up.";

export const CODEX_SAVED_ANTHROPIC_KEY_NOTE =
  "Added the Anthropic key you saved for Nexus Auto to Codex, so auto can use Anthropic models "
  + "there. Codex's own sign-in still pays for GPT turns. Restart Codex to pick it up.";

export const CODEX_FIREROUTER_MIGRATION_NOTE =
  "FireRouter is now Nexus Auto: moved Codex to `auto` and removed the FireRouter rows from its "
  + "model list. Restart Codex to pick it up.";

export const CODEX_DUPLICATE_KEY_REPAIR_NOTE =
  "Repaired Codex's config.toml: it defined Nexus's Fireworks settings twice, so Codex and the "
  + "ChatGPT app reported a duplicate key and couldn't load it. Restart Codex to pick it up.";

export const CODEX_AUTO_RENAME_NOTE =
  "Renamed Auto to Nexus Auto in Codex's model list. Restart Codex to pick it up.";

export const CODEX_AUTO_EFFORT_NOTE =
  "Added Extra High and Max effort to Nexus Auto in Codex. Restart Codex to pick it up.";

export const CODEX_GPT_EFFORT_NOTE =
  "Added Extra High effort to the GPT models in Codex. Restart Codex to pick it up.";

export const CODEX_BUNDLED_METADATA_NOTE =
  "Refreshed Codex's model picker with the bundled model settings. Restart Codex to pick it up.";

export const CODEX_UNVERIFIED_SIGN_IN_ROWS_NOTE =
  "Refreshed Codex's model picker to remove saved GPT entries that Nexus can't verify. Restart Codex to pick it up.";

export const CODEX_AUTO_SLUG_NOTE =
  "Nexus Auto now shows in the ChatGPT app's model picker as a regular model, with its effort "
  + "control and usable mid-chat: Codex names it nexus/auto instead of auto, which the app took "
  + "for its own Auto. Restart Codex to pick it up.";

export const CODEX_UPGRADE_REON_FAILURE =
  "Couldn't update Codex's Fireworks settings. Run nexus codex on.";

export const CODEX_ULTRAFAST_NOTE =
  "Added Fireworks Ultra-fast to Codex's footer: it shows when a boost is on and how long it lasts. "
  + "Set NEXUS_CODEX_ULTRAFAST=0 and run nexus codex on to turn it off. Restart Codex to pick it up.";

export const CODEX_ULTRAFAST_MOVED_NOTE =
  "Pointed Codex's Ultra-fast footer at the updated Nexus. Restart Codex to pick it up.";

export const CODEX_IMAGE_GENERATION_NOTE =
  "Disabled Codex image generation unless you already set a preference. Restart Codex to pick it up.";

/**
 * Whether the gateway provider still reads a provider key from the
 * environment (`env_http_headers` naming x-anthropic-api-key or
 * x-openai-api-key), as FireConnect before Codex's sign-in mode wrote.
 * @param {Record<string, any> | undefined} table
 */
function hasEnvProviderKeyHeaders(table) {
  const headers = table?.env_http_headers;
  return Boolean(headers && typeof headers === "object"
    && Object.keys(headers).some((name) => ["x-anthropic-api-key", "x-openai-api-key"].includes(name.toLowerCase())));
}

/** @param {string[]} ids */
function modelsAddedNote(ids) {
  return `Added ${ids.join(", ")} to Codex's model list. Restart Codex to pick ${ids.length > 1 ? "them" : "it"} up.`;
}

/**
 * Why an enabled Codex needs `codex on` again after an upgrade, as the note to
 * print, or "" when its config is current. A config from before Codex's sign-in
 * mode sends the Fireworks key as a bearer token, which Codex prefers over its
 * own sign-in. A config or catalog still using FireRouter moves to `auto`,
 * and one can miss the newest GPT model of a family once the upgrade has
 * refreshed models.dev.
 * @param {string} home
 * @returns {Promise<string>}
 */
async function codexReonReason(home) {
  const configPath = codexConfigPath(home);
  const { doc, raw = "", repaired, repair } = await readCodexTomlIfExists(configPath);
  // A "stripped" repair drops Nexus's tables and their markers from `doc`, so
  // ownership comes from the backup or the file's own lines.
  if (repair === "stripped") {
    const original = await readFile(configPath, "utf8").catch(() => "");
    return nexusOwnsUnparsedCodexConfig(original, { configPath, home }) ? CODEX_DUPLICATE_KEY_REPAIR_NOTE : "";
  }
  // A personal provider with Nexus's provider ID is not Nexus's to re-`on`,
  // even to repair it.
  if (!nexusOwnsCodexFireworks(doc, { configPath, home })) {
    return "";
  }
  if (repaired) {
    return CODEX_DUPLICATE_KEY_REPAIR_NOTE;
  }
  if (!codexChatgptLoginTable(doc.tables[CODEX_PROVIDER_TABLE])) {
    return CODEX_SIGN_IN_UPGRADE_NOTE;
  }
  const keyExport = await codexKeyExportReonReason(doc.tables[CODEX_PROVIDER_TABLE], home);
  if (keyExport) {
    return keyExport;
  }
  if (hasEnvProviderKeyHeaders(doc.tables[CODEX_PROVIDER_TABLE])) {
    return CODEX_ENV_PROVIDER_KEYS_NOTE;
  }
  if (!Object.hasOwn(doc.tables.features ?? {}, "image_generation") && !Object.hasOwn(doc.root, "features")) {
    return CODEX_IMAGE_GENERATION_NOTE;
  }
  const { anthropicKey } = autoProviderKeysInScope(await readGlobalConfig(home));
  const headers = doc.tables[CODEX_PROVIDER_TABLE]?.http_headers ?? {};
  if (anthropicKey && headers["x-anthropic-api-key"] !== anthropicKey) {
    return CODEX_SAVED_ANTHROPIC_KEY_NOTE;
  }
  const { managedPath, preservedRef, catalog } = await readCodexUpgradeCatalog(home, configPath, doc);
  if (!preservedRef && isRetiredModelId(codexCurrentModelId(doc) ?? "")) {
    return CODEX_FIREROUTER_MIGRATION_NOTE;
  }
  if (!preservedRef && isLegacyCodexAutoSlug(doc.root.model)) {
    return CODEX_AUTO_SLUG_NOTE;
  }
  const ultrafast = await codexUltrafastReonReason(raw);
  if (ultrafast) {
    return ultrafast;
  }
  if (!managedPath || preservedRef) {
    return "";
  }
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  if (models.some((row) => isRetiredModelId(row?.slug ?? ""))) {
    return CODEX_FIREROUTER_MIGRATION_NOTE;
  }
  if (models.some((row) => isLegacyCodexAutoSlug(row?.slug))) {
    return CODEX_AUTO_SLUG_NOTE;
  }
  if (models.some(isUnverifiedCodexSignInRow)) {
    return CODEX_UNVERIFIED_SIGN_IN_ROWS_NOTE;
  }
  const missing = missingCodexSignInRows(models);
  if (missing.length) {
    return modelsAddedNote(missing);
  }
  if (models.some(isStaleCodexAutoLabel)) {
    return CODEX_AUTO_RENAME_NOTE;
  }
  if (models.some(isStaleCodexAutoLadder)) {
    return CODEX_AUTO_EFFORT_NOTE;
  }
  if (hasStaleCodexBundledMetadata(models, readCodexPlanCoverage(path.dirname(configPath)))) {
    return CODEX_BUNDLED_METADATA_NOTE;
  }
  return models.some(isStaleCodexOpenaiFallbackLadder) ? CODEX_GPT_EFFORT_NOTE : "";
}

/**
 * The Fireworks key after an upgrade: move a key still saved in config.toml
 * into Codex's key export once this machine's Codex and the gateway it uses
 * support it (and the key store holds that same key), or re-point an export
 * whose Nexus command moved (a reinstall can change the node or CLI path, and
 * Codex would fail to get the key). A current export is kept unless the
 * gateway definitely refuses an exported key (gatewayKeyExportStatus
 * "rejected"): then Codex would get 401s with no way out, so the re-on writes
 * the key back into the header (its plan sees the same refusal). An unknown
 * gateway response keeps the export only if Codex compatibility is verified.
 * An old or unreadable Codex version triggers a re-on to write the key back.
 * "" otherwise. Never rejects.
 * @param {Record<string, any> | undefined} table the gateway provider table
 * @param {string} home
 * @param {{ plan?: typeof planCodexKeyExport, argv?: typeof keyExportArgv, gatewayStatus?: typeof gatewayKeyExportStatus, storedKey?: (home: string) => Promise<string>, versions?: typeof installedCodexVersions }} [deps]
 */
export async function codexKeyExportReonReason(table, home, {
  plan = planCodexKeyExport,
  argv = keyExportArgv,
  gatewayStatus = gatewayKeyExportStatus,
  storedKey = (dir) => exportFireworksApiKey(dir, { storedOnly: true }),
  versions = installedCodexVersions,
} = {}) {
  try {
    const configured = codexNexusKeyExport(table);
    if (configured) {
      const blocker = await codexUpgradeVersionBlocker(home, versions);
      if (blocker === "old") {
        return CODEX_KEY_EXPORT_OLD_CODEX_NOTE;
      }
      if (blocker === "unknown") {
        return CODEX_KEY_BACK_IN_CONFIG_NOTE;
      }
      if (!sameCodexKeyExport(configured, argv(home))) {
        return CODEX_KEY_EXPORT_MOVED_NOTE;
      }
      return (await keyExportRejected(table, home, { gatewayStatus, storedKey })) ? CODEX_KEY_EXPORT_ROLLBACK_NOTE : "";
    }
    const key = codexChatgptLoginFireworksKey(table);
    if (!key) {
      return "";
    }
    const { keyExport } = await plan({ home, effectiveKey: key, baseUrl: table.base_url });
    return keyExport ? CODEX_KEY_EXPORT_NOTE : "";
  } catch {
    return "";
  }
}

async function codexUpgradeVersionBlocker(home, versions) {
  try {
    return codexKeyExportBlocker({ ...(await versions(home)) });
  } catch {
    return "unknown";
  }
}

/** Whether the gateway in `table` definitely refuses the stored key as Codex exports it. Never rejects. */
async function keyExportRejected(table, home, { gatewayStatus, storedKey }) {
  let key = "";
  try {
    key = (await storedKey(home))?.trim() ?? "";
  } catch {
    return false;
  }
  if (!key) return false;
  try {
    return (await gatewayStatus({ baseUrl: table?.base_url, key })) === "rejected";
  } catch {
    return false;
  }
}

/**
 * The Ultra-fast footer after an upgrade: re-point it when the server script
 * moved (a reinstall changes the package folder, and Codex would report the
 * status line unavailable) or when an older `on` wrote it without a status
 * cache path (its cache sits in the pet folder, which `off` deletes), or add
 * it for a Codex that supports it and whose config allows it. "" otherwise,
 * so `on` isn't re-run for nothing.
 * @param {string} raw the config text
 */
export async function codexUltrafastReonReason(raw) {
  const configured = configuredCodexUltrafastServer(raw);
  const install = await codexUltrafastInstall({ existing: Boolean(configured) });
  if (configured) {
    const current = configured === install?.serverPath && Boolean(configuredCodexUltrafastCacheFile(raw));
    return install && !current ? CODEX_ULTRAFAST_MOVED_NOTE : "";
  }
  return install && canPatchCodexUltrafast(stripCodexUltrafastRaw(raw)) ? CODEX_ULTRAFAST_NOTE : "";
}

/**
 * Re-run `codex on` the way `nexus codex on --force` does when Codex's
 * config or picker is out of date after an upgrade. `on` keeps the current
 * model, removes stale provider-key headers, rebuilds the GPT rows, and stops
 * Codex's idle background process so the next `codex` loads the result.
 * `--force` never waits on open sessions; the note says to restart Codex
 * instead. Run after the model sources are refreshed. Never throws.
 * @param {string} home
 * @param {{ run?: typeof runHarnessCommand }} [deps]
 * @returns {Promise<string[]>}
 */
export async function reapplyCodexOnUpgrade(home, { run = runHarnessCommand } = {}) {
  if (!home) {
    return [];
  }
  try {
    const { harnesses } = await readGlobalConfig(home);
    if (!isEnabledFireworksHarness(harnesses, HARNESS.CODEX)) {
      return [];
    }
    const reason = await codexReonReason(home);
    if (!reason) {
      return [];
    }
    const configPath = codexConfigPath(home);
    const wasKeyless = await codexConfigUsesKeyExport(configPath);
    const { route, ctx } = parseCli(["--home", home, "codex", "on", "--force"]);
    const result = await run(route, { ...ctx, quiet: true, preserveCustomCodexCatalog: true });
    // `on` checks the export and the gateway again: report a key move only if
    // it happened, and never put the key back into config.toml silently (the
    // quiet re-on prints none of its own notes).
    const nowKeyless = await codexConfigUsesKeyExport(configPath);
    const expectKeyless = {
      [CODEX_KEY_EXPORT_NOTE]: true,
      [CODEX_KEY_EXPORT_MOVED_NOTE]: true,
      [CODEX_KEY_EXPORT_ROLLBACK_NOTE]: false,
      [CODEX_KEY_EXPORT_OLD_CODEX_NOTE]: false,
      [CODEX_KEY_BACK_IN_CONFIG_NOTE]: false,
    }[reason];
    const notes = expectKeyless === undefined || nowKeyless === expectKeyless ? [reason] : [];
    if (wasKeyless && !nowKeyless && expectKeyless !== false) {
      notes.push(CODEX_KEY_BACK_IN_CONFIG_NOTE);
    }
    if (result?.unverifiedSelection) {
      notes.push("Kept your Codex model selection, but Nexus couldn't verify access. "
        + "To switch, run " + codexModelSwitchTarget(ctx, CODEX_DEFAULT_MODEL) + ".");
    }
    if (result?.catalogWarning) {
      notes.push(result.catalogWarning);
    }
    return notes;
  } catch {
    return [CODEX_UPGRADE_REON_FAILURE];
  }
}
