import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  FIREWORKS_API_KEY_KEYCHAIN_REF,
  readGlobalConfig,
  writeGlobalConfig,
} from "../config/global-config.mjs";
import {
  deleteSecret,
  detectSecretBackend,
  getLastKeyStoreUndecryptableError,
  getLastSecretReadError,
  getSecret,
  hasSecret,
  setSecret,
} from "./secret-store.mjs";
import { MAC_SECRET_UNREAD, MacKeychainAccessError } from "./macos-security.mjs";
import { plaintextSecretStoreAvailable } from "./plaintext-secret-store.mjs";
import { isKeyStorageForcedNull } from "./storage-env.mjs";
import { cannotStoreKeyMessage, keyStorageSummaryLine } from "./storage-report.mjs";
import { syncBakedKeys } from "./sync.mjs";
import { FIREPASS_KEY_UNSUPPORTED_MESSAGE, isFirePassKey, isFireworksShapedKey } from "./key-type.mjs";
import { apiKeyFingerprint, clearMintedKeyState, readMintedKeyState, writeMintedKeyState } from "./mint-api-key.mjs";
import { clearCreditStandingCache } from "../fireworks/credit-standing.mjs";
import { expireCatalogCache } from "../fireworks/serverless-catalog-cache.mjs";
import { refreshServerlessCatalogCache } from "../fireworks/models.mjs";
import { readSecret } from "../ui/read-secret.mjs";
import { link } from "../ui/term.mjs";
import { printInfo, printNote } from "../cli/messages.mjs";
import { withSpinner } from "../ui/spinner.mjs";
import { verifyFireworksApiKey } from "./verify-api-key.mjs";
import {
  isEnvConfigRef,
  isKeychainConfigRef,
  isLegacyLiteralConfigRef,
  migrateLegacyGlobalApiKey,
} from "./config-ref.mjs";

export {
  isEnvConfigRef,
  isKeychainConfigRef,
  isLegacyLiteralConfigRef,
} from "./config-ref.mjs";

export const NEXUS_KEYS_URL = "https://nexus.fireworks.ai/settings/api-keys";
export const FIREWORKS_KEYS_URL = "https://app.fireworks.ai/settings/users/api-keys";

function httpsUrlFromEnv(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * @param {"nexus"|"platform"|"unknown"|undefined} accountType
 * @param {NodeJS.ProcessEnv} [env]
 */
export function keysUrlFor(accountType, env = process.env) {
  if (accountType === "platform") {
    const webApp = httpsUrlFromEnv(env.NEXUS_WEB_APP_URL);
    return webApp ? `${webApp.origin}/settings/users/api-keys` : FIREWORKS_KEYS_URL;
  }
  return httpsUrlFromEnv(env.NEXUS_KEYS_URL)?.href ?? NEXUS_KEYS_URL;
}

/**
 * @param {string | undefined} webAppUrl
 * @param {string | undefined} keysUrl
 */
export function keysUrlOverrideNote(webAppUrl, keysUrl) {
  const webApp = httpsUrlFromEnv(webAppUrl);
  if (!webApp || webApp.origin === new URL(FIREWORKS_KEYS_URL).origin || httpsUrlFromEnv(keysUrl)) {
    return "";
  }
  return "Note: NEXUS_WEB_APP_URL points at a non-production web app, but NEXUS_KEYS_URL isn't set to an https URL, "
    + "so Nexus API-key links point at production. Set NEXUS_KEYS_URL to that environment's API-keys page.";
}

/**
 * @param {string} home
 */
export async function keysUrlForHome(home) {
  try {
    return keysUrlFor((await readGlobalConfig(home)).accountType);
  } catch {
    return keysUrlFor("nexus");
  }
}

/**
 * @param {import("./verify-api-key.mjs").VerifyResult} result
 * @param {{ interactive?: boolean, keysUrl?: string }} [options]
 */
export function verifyFailureLine(result, { interactive = false, keysUrl = NEXUS_KEYS_URL } = {}) {
  if (result.reason === "rejected") {
    return interactive
      ? `That key didn't work. Check it at ${link(keysUrl)} or paste another.`
      : `That key didn't work. Check it at ${keysUrl}`;
  }
  if (result.reason === "network") {
    return `Couldn't reach the Fireworks API (${result.detail}). Check your connection and try again.`;
  }
  return `The Fireworks API returned an unexpected response (${result.status}). Try again in a moment.`;
}

function assertFireworksKeyShape(key) {
  const trimmed = key?.trim() ?? "";
  if (isFirePassKey(trimmed)) {
    throw new Error(FIREPASS_KEY_UNSUPPORTED_MESSAGE);
  }
  if (!isFireworksShapedKey(trimmed)) {
    throw new Error(
      `That doesn't look like a Fireworks key (expected it to start with fw_). Get one at ${NEXUS_KEYS_URL}`,
    );
  }
  return trimmed;
}

/**
 * @param {string} key
 * @returns {Promise<import("./verify-api-key.mjs").VerifyResult>}
 */
export async function assertFireworksKeyUsable(key) {
  const trimmed = assertFireworksKeyShape(key);
  const result = await verifyFireworksApiKey(trimmed);
  if (!result.ok) {
    throw new Error(verifyFailureLine(result));
  }
  return result;
}

const ON_KEY_VERIFY_TIMEOUT_MS = 5000;

/**
 * Only a definitive 401/403 stops the command; offline or an unexpected status
 * keeps `on` working without network.
 * @param {string} key
 * @param {{ harnessId?: string }} [options]
 */
export async function assertResolvedKeyNotRejected(key, { harnessId = "" } = {}) {
  const result = await verifyFireworksApiKey(key, { timeoutMs: ON_KEY_VERIFY_TIMEOUT_MS });
  if (result.reason !== "rejected") {
    return;
  }
  const rerun = harnessId ? `nexus ${harnessId} on` : "nexus login";
  throw new Error(
    "The Fireworks API rejected your saved Fireworks key (it may have been deleted, revoked or expired). "
      + `Run \`nexus login\` to sign in with a new key, then run: ${rerun}`,
  );
}

/**
 * Entries without `storage` are keychain-backed: their storage is filled in
 * from the detected backend.
 */
const HARNESS_KEY_SOURCE = {
  claude: {
    readsFrom: "X-Fireworks-Api-Key header in settings.json",
  },
  "claude-desktop": {
    readsFrom: "the stored key, via the Nexus loopback shim",
  },
  codex: {
    readsFrom: "x-fireworks-api-key header in config.toml, or fetched by `nexus key export`",
  },
  opencode: {
    readsFrom: "literal apiKey in opencode.json",
  },
  pi: {
    readsFrom: "literal key in auth.json",
  },
  deepseek: {
    readsFrom: "the Nexus DeepSeek profile's credential store",
  },
  hermes: {
    readsFrom: "FIREWORKS_API_KEY in ~/.hermes/.env",
  },
  factory: {
    readsFrom: "literal apiKey on the Nexus rows in ~/.factory/settings.json",
  },
  vscode: {
    readsFrom: "VS Code safeStorage (state.vscdb)",
    storage: "IDE Electron safeStorage (encrypted)",
  },
  cursor: {
    readsFrom: "Cursor SQLite / safeStorage",
    storage: "Cursor Electron safeStorage (secret://, encrypted; legacy plaintext fallback)",
  },
  "copilot-app": {
    readsFrom: "Authorization header on the BYOK provider row",
    storage: "Copilot data.db (owner-only)",
  },
  "copilot-cli": {
    readsFrom: "apiKey in the BYOK provider entry",
    storage: "~/.copilot/providers.json (owner-only)",
  },
};

/**
 * @param {string} harnessId
 */
function harnessKeySourceLabel(harnessId) {
  return HARNESS_KEY_SOURCE[harnessId]?.readsFrom ?? "";
}

/**
 * @param {string} harnessId
 * @param {string} provider
 * @param {{ whenFireworks?: boolean, authMode?: string }} [options]
 */
export function harnessStatusKeySource(harnessId, provider, { whenFireworks = true, authMode } = {}) {
  const routed = whenFireworks
    ? provider === "fireworks"
    : provider !== "none";
  if (!routed) {
    return "";
  }
  if (harnessId === "claude" && authMode === "apiKeyHelper") {
    return "nexus key export hook";
  }
  return harnessKeySourceLabel(harnessId);
}

/**
 * @param {string} stored
 */
export function shouldInstallShellEnvHook(stored) {
  return isKeychainConfigRef(stored);
}

/**
 * The cache lives under the process HOME, so a `home` that isn't it is left
 * alone.
 * @param {string} home
 * @param {string} apiKey
 */
export async function refreshCatalogCacheForHome(home, apiKey) {
  if (path.resolve(home) !== path.resolve(process.env.HOME ?? os.homedir())) {
    return false;
  }
  return await refreshServerlessCatalogCache(apiKey);
}

/**
 * @param {string} home
 * @param {string} apiKey
 * @param {{ backend?: import("./secret-store.mjs").SecretBackend, accountType?: "nexus"|"platform"|"unknown", onNote?: (line: string) => void }} [options]
 *   `onNote` receives baked-key sync notes (default: console.log) — callers
 *   that compose their own success block collect them instead.
 */
export async function persistApiKeyToKeychain(home, apiKey, options = {}) {
  const backend = options.backend ?? await detectSecretBackend(home);
  if (backend.backend === "unavailable" && (isKeyStorageForcedNull() || !plaintextSecretStoreAvailable(home))) {
    throw new Error(cannotStoreKeyMessage(backend.error));
  }
  const trimmed = apiKey?.trim() ?? "";
  // Skip the write when the store already holds this key, to avoid a duplicate
  // keychain round-trip. An unmarked macOS item will be replaced, so do not
  // unlock it to compare.
  const existing = await getSecret(home, { migrateMacItems: false });
  // A read error means a key may exist that rollback cannot put back, so it must not delete.
  const previousUnreadable = existing === MAC_SECRET_UNREAD || (!existing && getLastSecretReadError() !== null);
  const keyChanged = existing === MAC_SECRET_UNREAD
    ? (await readMintedKeyState(home).catch(() => null))?.keyFingerprint !== apiKeyFingerprint(trimmed)
    : !existing || existing.trim() !== trimmed;
  const secretReplaced = keyChanged || existing === MAC_SECRET_UNREAD;
  if (secretReplaced) {
    await setSecret(trimmed, home);
  }
  // Reference the stored key before the slow catalog refresh below.
  let config = null;
  try {
    config = await readGlobalConfig(home);
    await writeGlobalConfig(home, {
      apiKey: FIREWORKS_API_KEY_KEYCHAIN_REF,
      // Unknown replacements cannot inherit the previous credential's kind.
      ...(options.accountType !== undefined || keyChanged
        ? { accountType: options.accountType ?? "unknown" } : {}),
      harnesses: config.harnesses,
    });
    // Record a new mint before the slow catalog refresh, so an interrupted save
    // still leaves `logout` able to revoke it. Clear only on a real change: an
    // idempotent re-store must keep the record so a still-held minted key stays
    // revocable.
    if (options.mintedKey) {
      await writeMintedKeyState(home, { ...options.mintedKey, apiKey: trimmed });
    } else if (keyChanged || await mintedRecordIsForAnotherKey(home, trimmed)) {
      await clearMintedKeyState(home);
    }
  } catch (error) {
    // Only the minted caller revokes its new key; pasted keys belong to the
    // user.
    if (secretReplaced) await restorePreviousKey(home, previousUnreadable ? MAC_SECRET_UNREAD : existing, config);
    throw error;
  }
  if (keyChanged) {
    // The model catalog and credit standing cache belong to the account the old
    // key signed in to: drop both so the next render/on reflects the new key.
    clearCreditStandingCache(home);
    expireCatalogCache(home);
    await refreshCatalogCacheForHome(home, trimmed);
  }
  // After the store succeeds, so no config points at a key that failed to
  // persist. Runs even when the stored key didn't change: baked copies can be
  // stale independently of the keychain.
  const onNote = options.onNote ?? ((line) => console.log(line));
  const { notes, unconfirmed } = await syncBakedKeys(home, trimmed, {
    previousKey: previousUnreadable ? "" : existing ?? "",
  });
  for (const note of notes) {
    onNote(note);
  }
  options.onKeySync?.(unconfirmed);
}

// Best effort. An unread macOS item can't be put back, so it stays replaced.
async function restorePreviousKey(home, previous, config) {
  if (previous === MAC_SECRET_UNREAD) return;
  await (previous ? setSecret(previous, home) : deleteSecret(home)).catch(() => {});
  if (!config) return;
  await writeGlobalConfig(home, {
    apiKey: config.apiKey,
    accountType: config.accountType,
    harnesses: config.harnesses,
  }).catch(() => {});
}

/**
 * A rerun after a sign-in that stored its key but failed later finds that key
 * already stored, so "changed" alone would keep the replaced key's record.
 * Records without a fingerprint predate it and are left alone.
 * @param {string} home
 * @param {string} apiKey
 */
async function mintedRecordIsForAnotherKey(home, apiKey) {
  const record = await readMintedKeyState(home).catch(() => null);
  return Boolean(record?.keyFingerprint) && record.keyFingerprint !== apiKeyFingerprint(apiKey);
}

/**
 * @param {string} home
 * @param {string} apiKey
 * @param {{ backend?: import("./secret-store.mjs").SecretBackend }} [options]
 */
export async function persistApiKeyFromFlag(home, apiKey, options = {}) {
  if (!apiKey?.trim()) {
    return;
  }
  await persistApiKeyToKeychain(home, apiKey.trim(), options);
}

/**
 * @param {string} stored
 * @param {string} [home]
 * @param {{ fresh?: boolean }} [options]
 */
export async function resolveStoredApiKeyValue(stored, home, { fresh = false } = {}) {
  if (!stored) {
    return "";
  }
  // A stored {env:FIREWORKS_API_KEY} ref is dead: fall through to the keychain
  // so a secret beside the legacy ref still resolves.
  if (isEnvConfigRef(stored)) {
    return tryReadKeychainSecret(home, { fresh });
  }
  if (isKeychainConfigRef(stored)) {
    return tryReadKeychainSecret(home, { fresh });
  }
  if (isLegacyLiteralConfigRef(stored) && isFireworksShapedKey(stored)) {
    return stored.trim();
  }
  return "";
}

/**
 * @typedef {"flag" | "stored" | "none"} FireworksKeySource
 * @typedef {{ key: string, source: FireworksKeySource }} FireworksKeyResolution
 */

/**
 * The single precedence definition, shared by every caller: an explicit
 * `--api-key` flag, then the stored credential. `FIREWORKS_API_KEY` is
 * deliberately not a source: `nexus login` is the only key entry.
 * @param {{ apiKey?: string, home?: string, fresh?: boolean }} args
 * @returns {Promise<FireworksKeyResolution>}
 */
export async function resolveFireworksKeyWithSource({
  apiKey = "",
  home = process.env.HOME ?? "",
  fresh = false,
}) {
  const flagKey = apiKey?.trim() ?? "";
  let config = null;
  if (home) {
    const migration = await migrateLegacyGlobalApiKey(home);
    config = { apiKey: migration.apiKey };
  }

  if (flagKey) {
    return { key: flagKey, source: "flag" };
  }

  if (config) {
    const resolved = await resolveStoredApiKeyValue(config.apiKey, home, { fresh });
    if (resolved) {
      return { key: resolved, source: "stored" };
    }
  }

  return { key: "", source: "none" };
}

/**
 * Only asks whether the keychain item exists, so presence checks don't cost the
 * user a keychain prompt.
 * @param {{ apiKey?: string, home?: string }} args
 * @returns {Promise<boolean>}
 */
export async function fireworksKeyPresent({
  apiKey = "",
  home = process.env.HOME ?? "",
}) {
  if (apiKey?.trim()) {
    return true;
  }
  if (!home) {
    return false;
  }
  const stored = (await readGlobalConfig(home)).apiKey;
  if (isKeychainConfigRef(stored)) {
    return hasSecret(home);
  }
  if (isEnvConfigRef(stored)) {
    // A dead env-ref resolves through the keychain (see
    // resolveStoredApiKeyValue); presence checks the same secret.
    return hasSecret(home);
  }
  return isLegacyLiteralConfigRef(stored) && isFireworksShapedKey(stored);
}

/**
 * @param {{ apiKey?: string, home?: string, fresh?: boolean }} args
 */
export async function resolveFireworksApiKeyValue({
  apiKey = "",
  home = process.env.HOME ?? "",
  fresh = false,
}) {
  return (await resolveFireworksKeyWithSource({ apiKey, home, fresh })).key;
}

/**
 * @param {string} home
 * @param {{ input?: { isTTY?: boolean }, readSecretFn?: typeof readSecret, verifyApiKey?: typeof verifyFireworksApiKey }} [options] test seams
 */
export async function promptForFireworksApiKey(home, options = {}) {
  const input = options.input ?? process.stdin;
  if (!input.isTTY || !home) {
    return "";
  }
  const read = options.readSecretFn ?? readSecret;
  const verify = options.verifyApiKey ?? verifyFireworksApiKey;
  printInfo("No Fireworks API key is stored yet — enter one now to finish setup.");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const entered = await read("Fireworks API key (fw_...): ", { allowEmpty: true });
    if (!entered) {
      printNote("No key entered — try again, or press Ctrl+C to cancel.");
      continue;
    }
    if (isFirePassKey(entered)) {
      printNote(FIREPASS_KEY_UNSUPPORTED_MESSAGE);
      continue;
    }
    if (!isFireworksShapedKey(entered)) {
      printNote("That doesn't look like a Fireworks API key (should start with fw_). Try again.");
      continue;
    }
    const result = await withSpinner("Checking your key…", () => verify(entered));
    if (!result.ok) {
      printNote(verifyFailureLine(result, { interactive: true }));
      continue;
    }
    await persistApiKeyToKeychain(home, entered);
    const { message } = await keyStorageSummaryLine(home);
    console.log(message);
    return entered;
  }
  return "";
}

/**
 * The one keychain read shared by export, `on` and stored-key resolution. A
 * leftover Fire Pass key reads as missing, so callers fall through to `login`.
 * @param {string} home
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function tryReadKeychainSecret(home, { fresh = false } = {}) {
  const secret = (await getSecret(home, { fresh }))?.trim() ?? "";
  const error = getLastSecretReadError();
  if (!secret && error instanceof MacKeychainAccessError) throw error;
  return isFirePassKey(secret) ? "" : secret;
}

// Lives in a lean module so a harness fetching the key per session doesn't
// load the whole CLI; re-exported for existing callers.
export { exportFireworksApiKey } from "./export-key.mjs";

/**
 * Reads stay non-throwing; commands that need the key call this after
 * resolving nothing, to explain the miss instead of reporting no key.
 * @returns {import("./secret-store.mjs").KeyStoreUndecryptableError | null}
 */
export function keyStoreUnreadableError() {
  return getLastKeyStoreUndecryptableError();
}

/**
 * Stops a sign-in before it creates a key that could not be stored. Any other
 * probe failure is left for the store step to report.
 * @param {string} home
 */
export async function assertKeyStoreReadable(home) {
  try {
    await hasSecret(home);
  } catch {
    return;
  }
  const unreadable = keyStoreUnreadableError();
  if (unreadable) throw unreadable;
}

/**
 * @param {string} home
 */
export async function keyStatusSummary(home) {
  const config = await readGlobalConfig(home);
  const keychainPresent = await hasSecret(home);
  const backend = await detectSecretBackend(home);

  /** @type {Array<{ id: string, enabled: boolean, readsFrom: string, storage: string }>} */
  const perHarness = [];
  for (const [id, src] of Object.entries(HARNESS_KEY_SOURCE)) {
    const enabled = config.harnesses[id]?.enabled === true;
    const storage = src.storage
      ? src.storage
      : keychainPresent
        ? backend.label
        : "(no key stored)";
    perHarness.push({
      id,
      enabled,
      readsFrom: src.readsFrom,
      storage,
    });
  }

  // Mask a legacy literal key: only refs and "(unset)" are reported verbatim.
  const rawRef = config.apiKey || "";
  const configRef = isKeychainConfigRef(rawRef) || isEnvConfigRef(rawRef)
    ? rawRef
    : rawRef
      ? "(legacy literal — run `nexus login` to move it into secure storage)"
      : "(unset)";

  return {
    configRef,
    keychainPresent,
    envPresent: Boolean(process.env.FIREWORKS_API_KEY?.trim()),
    backend: backend.backend,
    backendLabel: backend.label,
    location: backend.location ?? null,
    backendError: backend.error ?? null,
    perHarness,
  };
}
