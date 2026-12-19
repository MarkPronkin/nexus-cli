import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, readFileSync } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  AZURE_API_KEY_ENV,
  AZURE_API_KEY_ENV_REF,
  isAzureApiKeyEnvRef,
  normalizeAzureBaseUrl,
} from "../fireworks/azure-core.mjs";
import { writeJson } from "../io/json.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";
import { readSmallRegularJsonIfExists } from "../io/safe-read.mjs";
import { isFireworksShapedKey } from "../keys/key-type.mjs";
import { HARNESS, HARNESSES } from "../harness/id.mjs";
import { normalizeAutoSettings } from "./auto-providers.mjs";
import { normalizeFeedbackSettings } from "../ratings/feedback-mode.mjs";
import { supportedResidency } from "../fireworks/residency-regions.mjs";

const GLOBAL_CONFIG_RELATIVE_PATH = ".nexus/config.json";
const GLOBAL_CONFIG_LOCK_RELATIVE_PATH = ".nexus/config.json.lock";
const GLOBAL_CONFIG_LOCK_STALE_MS = 10_000;
const GLOBAL_CONFIG_LOCK_WAIT_MS = 5_000;
const GLOBAL_CONFIG_LOCK_RETRY_MS = 15;
const GLOBAL_CONFIG_LOCK_FUTURE_SKEW_MS = 60_000;
const GLOBAL_CONFIG_LOCK_MAX_BYTES = 1024;
export const GLOBAL_CONFIG_MAX_BYTES = 512 * 1024;
export const FIREWORKS_API_KEY_ENV_REF = "{env:FIREWORKS_API_KEY}";
export const ANTHROPIC_API_KEY_ENV_REF = "{env:ANTHROPIC_API_KEY}";
export const OPENAI_API_KEY_ENV_REF = "{env:OPENAI_API_KEY}";
// The keychain ref names the account the key is stored under — SECRET_ACCOUNT
// ("fireworks-api-key") in secret-store.mjs. It's a fixed sentinel, not parsed;
// getSecret() always reads that one account. The `keychain-ref-account-name`
// test guards this string against drift from SECRET_ACCOUNT.
export const FIREWORKS_API_KEY_KEYCHAIN_REF = "{keychain:fireworks-api-key}";

/**
 * Enabled Fireworks-routed harness entry (legacy entries omit `provider`).
 * @param {HarnessConfigMap} harnesses
 * @param {string} harnessId
 */
export function isEnabledFireworksHarness(harnesses, harnessId) {
  const entry = harnesses[harnessId];
  return entry?.enabled === true && entry?.provider !== "azure";
}

/** @typedef {{
 *   enabled: boolean,
 *   provider?: "fireworks"|"azure",
 *   profiles?: Record<string, unknown>,
 *   residency?: "US",
 *   customPaths?: Record<string, string>[],
 *   rateHook?: boolean,
 * }} HarnessConfigEntry */
/** `customPaths`: the file-path overrides (`{ configPath }` for
 * `--config-path`, ...) of each non-default config `on` wrote and `off`
 * hasn't undone, so a key rotation can re-point (or keep the key for) every
 * copy, not just the default one. */
/** @typedef {Record<string, HarnessConfigEntry>} HarnessConfigMap */

export function globalConfigPath(home) {
  return path.join(home, GLOBAL_CONFIG_RELATIVE_PATH);
}

export function globalConfigLockPath(home) {
  return path.join(home, GLOBAL_CONFIG_LOCK_RELATIVE_PATH);
}

async function readBoundedLockJson(lockPath) {
  let handle;
  try {
    const noFollow = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
    if (!noFollow) {
      const info = await lstat(lockPath);
      if (info.isSymbolicLink() || !info.isFile()) return null;
    }
    const flags = fsConstants.O_RDONLY
      | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0))
      | noFollow;
    handle = await open(lockPath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > GLOBAL_CONFIG_LOCK_MAX_BYTES) return null;
    const buf = Buffer.allocUnsafe(GLOBAL_CONFIG_LOCK_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, GLOBAL_CONFIG_LOCK_MAX_BYTES + 1, 0);
    if (bytesRead > GLOBAL_CONFIG_LOCK_MAX_BYTES) return null;
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isConfigLockStale(info, parsed, clockMs, staleMs) {
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = createdAt || info.mtimeMs;
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > GLOBAL_CONFIG_LOCK_FUTURE_SKEW_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function releaseGlobalConfigLock(lockPath, token) {
  try {
    const info = await lstat(lockPath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const parsed = await readBoundedLockJson(lockPath);
    if (parsed?.token !== token) return;
    await unlink(lockPath);
  } catch {
    // Best-effort cleanup if the lock was already released or reclaimed after staleness.
  }
}

async function tryClearStaleConfigLock(lockPath, expectedToken, clock, staleMs) {
  const asidePath = `${lockPath}.stale.${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockPath, asidePath);
  } catch {
    return false;
  }
  try {
    const asideInfo = await lstat(asidePath);
    if (asideInfo.isSymbolicLink() || !asideInfo.isFile()) {
      return false;
    }
    const asideParsed = await readBoundedLockJson(asidePath);
    const sameHolder = !expectedToken || asideParsed?.token === expectedToken;
    if (sameHolder && isConfigLockStale(asideInfo, asideParsed, clock(), staleMs)) {
      await unlink(asidePath).catch(() => {});
      return true;
    }
    await link(asidePath, lockPath).catch(() => {});
    await unlink(asidePath).catch(() => {});
    return false;
  } catch {
    await unlink(asidePath).catch(() => {});
    return false;
  }
}

export async function withGlobalConfigLock(
  home,
  fn,
  {
    clock = Date.now,
    staleMs = GLOBAL_CONFIG_LOCK_STALE_MS,
    waitMs = GLOBAL_CONFIG_LOCK_WAIT_MS,
    retryMs = GLOBAL_CONFIG_LOCK_RETRY_MS,
  } = {},
) {
  const lockPath = globalConfigLockPath(home);
  const existing = await lstat(lockPath).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
    throw new Error(`Refusing to use non-regular config lockfile: ${lockPath}`);
  }
  ensurePrivateParent(lockPath);

  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
    | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW);
  const deadline = clock() + Math.max(0, waitMs);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, waitMs) / Math.max(1, retryMs)) + 8);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let handle;
    let created = false;
    try {
      handle = await open(lockPath, openFlags, 0o600);
      created = true;
      await handle.writeFile(`${JSON.stringify({ token, createdAt: clock() })}\n`, "utf8");
      await handle.close();
      handle = null;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (created) {
        await unlink(lockPath).catch(() => {});
        throw error;
      }
      if (error?.code !== "EEXIST") {
        throw error;
      }
      const info = await lstat(lockPath).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`Refusing to use non-regular config lockfile: ${lockPath}`);
      }
      const parsed = await readBoundedLockJson(lockPath);
      if (isConfigLockStale(info, parsed, clock(), staleMs)) {
        const cleared = await tryClearStaleConfigLock(
          lockPath,
          typeof parsed?.token === "string" ? parsed.token : "",
          clock,
          staleMs,
        );
        if (cleared) continue;
      }
      if (clock() >= deadline) {
        throw new Error(`Timed out waiting for config lock: ${lockPath}`);
      }
      await sleep(retryMs);
      continue;
    }

    try {
      return await fn();
    } finally {
      await releaseGlobalConfigLock(lockPath, token);
    }
  }
  throw new Error(`Timed out waiting for config lock: ${lockPath}`);
}

/**
 * Sync resolver for env ref only (legacy callers/tests).
 * Prefer resolveStoredApiKeyValue() for keychain-aware resolution.
 * @param {string} stored
 */
export function resolveStoredApiKey(stored) {
  if (!stored) {
    return "";
  }
  if (stored === FIREWORKS_API_KEY_ENV_REF) {
    // env is not a credential source; the ref is dead
    return "";
  }
  if (stored === FIREWORKS_API_KEY_KEYCHAIN_REF) {
    return "";
  }
  if (isFireworksShapedKey(stored)) {
    return stored.trim();
  }
  return stored.trim();
}

/**
 * @param {string} stored
 */
export function resolveStoredAnthropicApiKey(stored) {
  if (!stored) {
    return "";
  }
  if (stored === ANTHROPIC_API_KEY_ENV_REF) {
    return process.env.ANTHROPIC_API_KEY?.trim() ?? "";
  }
  return stored.trim();
}

/**
 * @param {string} stored
 */
export function resolveStoredOpenaiApiKey(stored) {
  if (!stored) {
    return "";
  }
  if (stored === OPENAI_API_KEY_ENV_REF) {
    return process.env.OPENAI_API_KEY?.trim() ?? "";
  }
  return stored.trim();
}

/**
 * @param {HarnessConfigMap} harnesses
 * @returns {string[]}
 */
export function listRegisteredHarnesses(harnesses) {
  return Object.keys(harnesses);
}

/**
 * @param {HarnessConfigMap} harnesses
 * @returns {string[]}
 */
export function listEnabledHarnesses(harnesses) {
  return Object.entries(harnesses)
    .filter(([, entry]) => entry.enabled === true)
    .map(([id]) => id);
}

const PATH_OVERRIDE_FIELDS = new Set(["configPath", "settingsPath", "dbPath", "providersPath", "vscodePath", "dataDir"]);

/** One override set's fields, sorted, so equal sets compare equal. */
function customPathKey(overrides) {
  return JSON.stringify(Object.entries(overrides).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * @param {unknown} value
 * @returns {Record<string, string>[] | undefined}
 */
function normalizeCustomPaths(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const overrides = Object.fromEntries(Object.entries(item)
      .filter(([field, file]) => PATH_OVERRIDE_FIELDS.has(field) && typeof file === "string" && path.isAbsolute(file)));
    const key = customPathKey(overrides);
    if (Object.keys(overrides).length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(overrides);
  }
  return out.length ? out : undefined;
}

/**
 * Whether a harness already has a record of the config `overrides` names.
 * @param {string} home
 * @param {string} harnessId
 * @param {Record<string, string>} overrides
 */
export async function hasHarnessCustomPath(home, harnessId, overrides) {
  const key = customPathKey(overrides);
  return ((await readGlobalConfig(home)).harnesses[harnessId]?.customPaths ?? [])
    .some((item) => customPathKey(item) === key);
}

/**
 * Remember (`connected`) or forget the non-default config a harness's
 * `on`/`off` just wrote, identified by its path overrides. No-op for none.
 * @param {string} home
 * @param {string} harnessId
 * @param {Record<string, string>} overrides absolute paths, from `harnessPathOverrides`
 * @param {boolean} connected
 */
export async function recordHarnessCustomPath(home, harnessId, overrides, connected) {
  if (Object.keys(overrides).length === 0) return;
  await withGlobalConfigLock(home, async () => {
    const config = await readGlobalConfig(home);
    const key = customPathKey(overrides);
    const others = (config.harnesses[harnessId]?.customPaths ?? []).filter((item) => customPathKey(item) !== key);
    await setHarnessStateUnlocked(home, harnessId, { customPaths: connected ? [...others, overrides] : others });
  });
}

/**
 * @param {unknown} entry
 * @returns {HarnessConfigEntry}
 */
function normalizeHarnessEntry(entry) {
  if (entry && typeof entry === "object" && !Array.isArray(entry) && ("enabled" in entry || entry.rateHook === true)) {
    const provider = entry.provider === "azure" || entry.provider === "fireworks"
      ? entry.provider
      : undefined;
    const profiles = entry.profiles && typeof entry.profiles === "object"
      && !Array.isArray(entry.profiles)
      ? entry.profiles
      : undefined;
    // The account residency the harness's endpoint was last written for;
    // absent means the global endpoint.
    const residency = supportedResidency(entry.residency) || undefined;
    const customPaths = normalizeCustomPaths(entry.customPaths);
    const rateHook = entry.rateHook === true;
    return {
      enabled: entry.enabled === true,
      ...(provider ? { provider } : {}),
      ...(profiles ? { profiles } : {}),
      ...(residency ? { residency } : {}),
      ...(customPaths ? { customPaths } : {}),
      ...(rateHook ? { rateHook } : {}),
    };
  }
  return { enabled: false };
}

/**
 * @param {unknown} raw
 * @returns {HarnessConfigMap}
 */
function normalizeHarnessMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  /** @type {HarnessConfigMap} */
  const map = {};
  for (const [harnessId, entry] of Object.entries(raw)) {
    // `copilot` was one harness that configured both Copilot products; it is
    // now two (copilot-app / copilot-cli). Re-home its entry on the app rather
    // than dropping it, so an existing user doesn't look "off" with no
    // explanation. The split CLI write stays as it was.
    const id = harnessId === "copilot" ? HARNESS.COPILOT_APP : harnessId;
    // Drop retired/unknown harness ids (e.g. the legacy `deepagents` entry
    // from the plugin era) so the config map stays in sync with the current
    // roster. Known ids are preserved verbatim through normalizeHarnessEntry.
    if (!HARNESSES.includes(id)) continue;
    map[id] = normalizeHarnessEntry(entry);
  }
  return map;
}

/**
 * @param {unknown} raw
 * @returns {{ baseUrl: string, apiKey: string }}
 */
function normalizeAzureSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { baseUrl: "", apiKey: "" };
  }
  const record = /** @type {Record<string, unknown>} */ (raw);
  return {
    baseUrl: typeof record.baseUrl === "string" ? normalizeAzureBaseUrl(record.baseUrl) : "",
    apiKey: typeof record.apiKey === "string" ? record.apiKey : "",
  };
}

/**
 * @param {unknown} raw
 * @returns {"azure" | "fireworks"}
 */
function normalizeProvider(raw) {
  return raw === "azure" ? "azure" : "fireworks";
}

/** @typedef {"nexus" | "platform" | "unknown"} AccountType */

/** @returns {AccountType} */
function normalizeAccountType(value) {
  return value === "nexus" || value === "platform" ? value : "unknown";
}

/**
 * Configs written before `accountType` existed only mark Nexus accounts.
 * @returns {AccountType}
 */
function readAccountType(existing) {
  const explicit = normalizeAccountType(existing.accountType);
  if (explicit !== "unknown") return explicit;
  return existing.nexusAccount === true ? "nexus" : "unknown";
}

/**
 * Non-secret evidence of a saved provider key: unset clears the key but keeps
 * this until every harness copy is gone, so a retry can still recognize a
 * copy on a user-edited endpoint.
 * @param {string} value
 */
export function providerKeyFingerprint(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @returns {Record<string, string[]>} header name (lowercase) → fingerprints */
function normalizePendingProviderKeyCleanup(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const pending = {};
  for (const [header, digests] of Object.entries(value)) {
    if (!/^x-[a-z0-9-]+$/.test(header) || !Array.isArray(digests)) continue;
    const kept = [...new Set(digests.filter((digest) => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)))];
    if (kept.length) pending[header] = kept;
  }
  return pending;
}

/**
 * Drop the oldest pending fingerprints a write can't fit under
 * GLOBAL_CONFIG_MAX_BYTES, which readGlobalConfig would otherwise reject.
 * @param {{ pendingProviderKeyCleanup?: Record<string, string[]> }} payload
 */
function fitPendingProviderKeyCleanup(payload) {
  const pending = payload.pendingProviderKeyCleanup;
  if (!pending) return;
  const size = () => Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`);
  let excess = size() - GLOBAL_CONFIG_MAX_BYTES;
  while (excess > 0 && Object.keys(pending).length) {
    // Each fingerprint line costs at least 64 bytes.
    let drop = Math.ceil(excess / 64);
    for (const header of Object.keys(pending)) {
      const take = Math.min(drop, pending[header].length);
      pending[header] = pending[header].slice(take);
      drop -= take;
      if (!pending[header].length) delete pending[header];
      if (!drop) break;
    }
    excess = size() - GLOBAL_CONFIG_MAX_BYTES;
  }
  if (!Object.keys(pending).length) delete payload.pendingProviderKeyCleanup;
}

/**
 * Read `~/.nexus/config.json` (following symlinks, rejecting non-regular files
 * such as FIFOs, and enforcing `readSmallRegularJsonIfExists`'s 512 KiB
 * small-file cap).
 * @param {string} home
 */
export async function readGlobalConfig(home) {
  const existing = await readSmallRegularJsonIfExists(globalConfigPath(home), {
    maxBytes: GLOBAL_CONFIG_MAX_BYTES,
    followSymlinks: true,
  });
  const accountType = readAccountType(existing);
  return {
    apiKey: typeof existing.apiKey === "string" ? existing.apiKey : "",
    anthropicApiKey: typeof existing.anthropicApiKey === "string" ? existing.anthropicApiKey : "",
    openaiApiKey: typeof existing.openaiApiKey === "string" ? existing.openaiApiKey : "",
    pendingProviderKeyCleanup: normalizePendingProviderKeyCleanup(existing.pendingProviderKeyCleanup),
    // Remembered enterprise SSO account (not a secret — just the org slug),
    // so `login` can reuse it instead of re-asking every time.
    ssoAccountId: typeof existing.ssoAccountId === "string" ? existing.ssoAccountId : "",
    // Which kind of account the stored key belongs to (not a secret):
    // "nexus", "platform", or "unknown". Picks which site the CLI's key
    // links open. `nexusAccount` is the older boolean form, still written.
    accountType,
    nexusAccount: accountType === "nexus",
    provider: normalizeProvider(existing.provider),
    azure: normalizeAzureSettings(existing.azure),
    auto: normalizeAutoSettings(existing.auto),
    feedback: normalizeFeedbackSettings(existing.feedback),
    harnesses: normalizeHarnessMap(existing.harnesses),
    _exists: Object.keys(existing).length > 0,
  };
}

/**
 * @param {string} home
 */
export async function readProviderSettings(home) {
  const config = await readGlobalConfig(home);
  return {
    provider: config.provider,
    azure: {
      baseUrl: config.azure.baseUrl,
      apiKey: config.azure.apiKey === AZURE_API_KEY_ENV_REF
        ? (process.env[AZURE_API_KEY_ENV] ? AZURE_API_KEY_ENV_REF : "")
        : config.azure.apiKey,
    },
  };
}

/**
 * Synchronous provider read for sites that can't await (the parser is sync).
 * Mirrors the `provider` field of readProviderSettings.
 * @param {string} home
 * @returns {"azure" | "fireworks"}
 */
export function readConfiguredProviderSync(home) {
  try {
    const raw = JSON.parse(readFileSync(globalConfigPath(home), "utf8"));
    return normalizeProvider(raw?.provider);
  } catch {
    return "fireworks";
  }
}

/**
 * Merge and write `~/.nexus/config.json` (reading the existing file through
 * `readSmallRegularJsonIfExists` with the same 512 KiB small-file cap).
 * @param {string} home
 * @param {{
 *   apiKey?: string,
 *   anthropicApiKey?: string,
 *   openaiApiKey?: string,
 *   pendingProviderKeyCleanup?: Record<string, string[]>,
 *   ssoAccountId?: string,
 *   accountType?: AccountType,
 *   nexusAccount?: boolean,
 *   provider?: "azure" | "fireworks",
 *   azure?: { baseUrl?: string, apiKey?: string },
 *   auto?: { providers?: string[] | null },
 *   feedback?: { enabled?: boolean, cooldownMinutes?: number },
 *   harnesses?: HarnessConfigMap,
 * }} config
 */
async function writeGlobalConfigUnlocked(home, config) {
  const filePath = globalConfigPath(home);
  const existing = await readSmallRegularJsonIfExists(filePath, {
    maxBytes: GLOBAL_CONFIG_MAX_BYTES,
    followSymlinks: true,
  });
  const existingAzure = normalizeAzureSettings(existing.azure);
  const existingFeedback = normalizeFeedbackSettings(existing.feedback);
  const apiKey = config.apiKey !== undefined ? config.apiKey : (existing.apiKey ?? "");
  const anthropicApiKey = config.anthropicApiKey !== undefined
    ? config.anthropicApiKey
    : (existing.anthropicApiKey ?? "");
  const openaiApiKey = config.openaiApiKey !== undefined
    ? config.openaiApiKey
    : (existing.openaiApiKey ?? "");
  const pendingProviderKeyCleanup = normalizePendingProviderKeyCleanup(config.pendingProviderKeyCleanup !== undefined
    ? config.pendingProviderKeyCleanup
    : existing.pendingProviderKeyCleanup);
  const ssoAccountId = config.ssoAccountId !== undefined
    ? config.ssoAccountId
    : (typeof existing.ssoAccountId === "string" ? existing.ssoAccountId : "");
  const accountType = config.accountType !== undefined
    ? normalizeAccountType(config.accountType)
    : config.nexusAccount !== undefined
      ? (config.nexusAccount === true ? "nexus" : "unknown")
      : readAccountType(existing);
  const provider = config.provider !== undefined
    ? normalizeProvider(config.provider)
    : normalizeProvider(existing.provider);
  const azure = config.azure !== undefined
    ? {
      baseUrl: config.azure.baseUrl !== undefined
        ? normalizeAzureBaseUrl(config.azure.baseUrl)
        : existingAzure.baseUrl,
      apiKey: config.azure.apiKey !== undefined ? config.azure.apiKey : existingAzure.apiKey,
    }
    : existingAzure;
  const harnesses = config.harnesses !== undefined
    ? config.harnesses
    : normalizeHarnessMap(existing.harnesses);
  const auto = config.auto !== undefined
    ? normalizeAutoSettings(config.auto)
    : normalizeAutoSettings(existing.auto);
  const hasFeedback = config.feedback !== undefined || existing.feedback !== undefined;
  const feedback = config.feedback !== undefined
    ? normalizeFeedbackSettings({
      ...existingFeedback,
      ...config.feedback,
    })
    : existingFeedback;
  const payload = {
    apiKey,
    anthropicApiKey,
    openaiApiKey,
    ...(Object.keys(pendingProviderKeyCleanup).length ? { pendingProviderKeyCleanup } : {}),
    ssoAccountId,
    nexusAccount: accountType === "nexus",
    ...(accountType === "unknown" ? {} : { accountType }),
    provider,
    azure,
    auto,
    ...(hasFeedback ? { feedback } : {}),
    harnesses,
  };
  fitPendingProviderKeyCleanup(payload);
  const hasLiteralKey = (payload.apiKey && payload.apiKey !== FIREWORKS_API_KEY_ENV_REF && payload.apiKey !== FIREWORKS_API_KEY_KEYCHAIN_REF)
    || (payload.anthropicApiKey && payload.anthropicApiKey !== ANTHROPIC_API_KEY_ENV_REF)
    || (payload.openaiApiKey && payload.openaiApiKey !== OPENAI_API_KEY_ENV_REF)
    || (payload.azure.apiKey && !isAzureApiKeyEnvRef(payload.azure.apiKey));
  ensurePrivateParent(filePath);
  await writeJson(filePath, payload, { mode: hasLiteralKey ? 0o600 : undefined });
  return payload;
}

export function writeGlobalConfig(home, config) {
  return withGlobalConfigLock(home, () => writeGlobalConfigUnlocked(home, config));
}

/**
 * Read, decide and write under one lock, so the decision can't act on a
 * value another process replaced in between.
 * @param {string} home
 * @param {(config: Awaited<ReturnType<typeof readGlobalConfig>>) => Parameters<typeof writeGlobalConfig>[1] | null} decide
 *   returns the fields to write, or null to write nothing
 */
export function updateGlobalConfig(home, decide) {
  return withGlobalConfigLock(home, async () => {
    const current = await readGlobalConfig(home);
    const patch = decide(current);
    return patch ? writeGlobalConfigUnlocked(home, patch) : null;
  });
}

async function setHarnessStateUnlocked(home, harnessId, patch) {
  const config = await readGlobalConfig(home);
  const existing = config.harnesses[harnessId] ?? { enabled: false };
  const harnesses = {
    ...config.harnesses,
    [harnessId]: normalizeHarnessEntry({
      ...existing,
      ...patch,
    }),
  };
  await writeGlobalConfigUnlocked(home, { harnesses });
}

/**
 * @param {string} home
 * @param {string} harnessId
 * @param {boolean} enabled
 * @param {"fireworks"|"azure"|""} [provider]
 */
export async function setHarnessEnabled(home, harnessId, enabled, provider = "", { residency, rateHook } = {}) {
  const patch = {
    enabled,
    ...(provider === "fireworks" || provider === "azure" ? { provider } : {}),
    // Only `on` passes it; "" clears a residency the harness was written for.
    ...(residency !== undefined ? { residency } : {}),
    ...(typeof rateHook === "boolean" ? { rateHook } : {}),
  };
  await setHarnessState(home, harnessId, patch);
}

/**
 * @param {string} home
 * @param {string} harnessId
 * @param {Partial<HarnessConfigEntry>} patch
 */
export async function setHarnessState(home, harnessId, patch) {
  await withGlobalConfigLock(home, () => setHarnessStateUnlocked(home, harnessId, patch));
}

/**
 * @param {string} home
 * @param {string} harnessId
 */
export async function isHarnessEnabled(home, harnessId) {
  const config = await readGlobalConfig(home);
  return config.harnesses[harnessId]?.enabled === true;
}

/**
 * @param {string} home
 */
export async function discoverHarnessesForUninstall(home) {
  const config = await readGlobalConfig(home);
  return listRegisteredHarnesses(config.harnesses);
}
