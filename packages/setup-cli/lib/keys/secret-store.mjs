import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  asKeyStoreUndecryptableError,
  builtinDeletePassword,
  builtinFileStoreAvailable,
  builtinGetPassword,
  isKeyStoreUndecryptableError,
  secretsFilePath,
  storeBuiltinFileSecretVerified,
} from "./builtin-file-secret-store.mjs";
import { ensureCliDependencies } from "../system/ensure-cli-deps.mjs";
import {
  deletePlaintextSecret,
  hasPlaintextSecret,
  plaintextSecretPath,
  plaintextSecretStoreAvailable,
  readPlaintextSecret,
} from "./plaintext-secret-store.mjs";
import {
  clearKeyStorageCache,
  readKeyStorageCache,
  readKeyStorageCacheEntry,
  writeKeyStorageCache,
} from "./storage-cache.mjs";
import {
  effectiveKeyStorageOverride,
  formatKeyStorageOverrideHint,
  readKeyStorageOverride,
} from "./storage-env.mjs";

export { KEY_STORAGE_ENV } from "./storage-env.mjs";
export {
  KEY_STORE_UNDECRYPTABLE,
  KeyStoreUndecryptableError,
  isKeyStoreUndecryptableError,
} from "./builtin-file-secret-store.mjs";

import { writeFileAtomic } from "../io/atomic-write.mjs";
import { KeyringTimeoutError, withKeyringTimeout } from "./keyring-timeout.mjs";
import { macKeychainItemExists } from "./keychain-item-probe.mjs";
import { MAC_SECRET_UNREAD, MacKeychainAccessError, deleteMacSecret, readMacSecret, writeMacSecret } from "./macos-security.mjs";
import { shouldPreferFileBackendOnLinux } from "../config/secret-storage-policy.mjs";
import { fileBackendDetectionResult } from "./secret-backend-detect.mjs";
import { createSecretFallbackHandlers, warnStaleSecretCopy } from "./secret-fallbacks.mjs";

export const SECRET_SERVICE = "FireworksAI";
export const SECRET_ACCOUNT = "fireworks-api-key";

const CROSS_KEYCHAIN_BACKEND_ENV = "TS_KEYRING_BACKEND";

const NATIVE_BACKEND_IDS = ["native-macos", "macos", "native-windows", "windows", "native-linux", "secret-service"];
const MACOS_BACKEND_IDS = ["native-macos", "macos"];
const FILE_BACKEND_ID = "file";
const NULL_BACKEND_ID = "null";

/**
 * macOS prompts on every keychain item access, so reads are cached to prompt at
 * most once per command.
 * @type {Map<string, string | null>}
 */
const secureReadCache = new Map();

function secureCacheKey(resolvedHome, account) {
  return `${resolvedHome}::${account}`;
}

/** @type {Map<string, string> | null} */
let memoryBackend = null;

/** @type {string | null} */
let memoryStoreHomeOverride = null;

let weSetCrossKeychainBackendEnv = false;

let originalCrossKeychainBackendEnv = undefined;

/** @type {Promise<typeof import("cross-keychain") | null> | null} */
let keychainModulePromise = null;

/** @type {typeof import("cross-keychain") | null} */
let keychainModule = null;

/**
 * @param {string} [home]
 * @returns {string}
 */
function resolveHome(home) {
  if (home) {
    return home;
  }
  return process.env.HOME?.trim() ?? "";
}

/**
 * Secure backends read/write via process.env.HOME / XDG, which would
 * cross-contaminate sandboxed `--home` trees with the real user profile.
 * @param {string} resolvedHome
 */
function isHomeOverride(resolvedHome) {
  const resolved = resolvedHome?.trim() ?? "";
  if (!resolved) {
    return false;
  }
  return resolved !== (process.env.HOME?.trim() ?? "");
}

const homeScopedContext = new AsyncLocalStorage();
const homeScopedQueue = { tail: Promise.resolve() };

/**
 * @template T
 * @param {string} resolvedHome
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withHomeScopedEnv(resolvedHome, fn) {
  const parent = homeScopedContext.getStore();
  const queue = parent?.active ? parent : homeScopedQueue;
  const operation = queue.tail.then(() => {
    const scope = { tail: Promise.resolve(), active: true };
    return homeScopedContext.run(scope, async () => {
      try {
        return await runHomeScopedEnv(resolvedHome, async () => {
          try {
            return await fn();
          } finally {
            await scope.tail;
          }
        });
      } finally {
        scope.active = false;
      }
    });
  });
  queue.tail = operation.catch(() => {});
  return operation;
}

async function runHomeScopedEnv(resolvedHome, fn) {
  if (!isHomeOverride(resolvedHome)) {
    return fn();
  }

  const resolved = resolvedHome.trim();
  const savedHome = process.env.HOME;
  const savedXdgData = process.env.XDG_DATA_HOME;
  const savedXdgConfig = process.env.XDG_CONFIG_HOME;

  process.env.HOME = resolved;
  process.env.XDG_DATA_HOME = path.join(resolved, ".local", "share");
  process.env.XDG_CONFIG_HOME = path.join(resolved, ".config");

  keychainModule = null;
  keychainModulePromise = null;
  try {
    keychainModule?.__resetKeyringStateForTests?.();
  } catch {
    // best effort
  }

  try {
    return await fn();
  } finally {
    if (savedHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = savedHome;
    }
    if (savedXdgData === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = savedXdgData;
    }
    if (savedXdgConfig === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = savedXdgConfig;
    }
    keychainModule = null;
    keychainModulePromise = null;
    try {
      keychainModule?.__resetKeyringStateForTests?.();
    } catch {
      // best effort
    }
  }
}

/**
 * @param {string} resolvedHome
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Promise<string | null>}
 */
async function readPlaintextSecretIfAvailable(resolvedHome, { readOnly = false } = {}) {
  if (!plaintextSecretStoreAvailable(resolvedHome)) {
    return null;
  }
  try {
    const plaintext = await readPlaintextSecret(resolvedHome, { readOnly });
    if (plaintext?.trim()) {
      lastReadError = null;
      return plaintext;
    }
  } catch (error) {
    lastReadError = /** @type {Error} */ (error);
  }
  return null;
}

function memoryStorePath(home, account = SECRET_ACCOUNT) {
  const suffix = account === SECRET_ACCOUNT ? "" : `-${account}`;
  return path.join(resolveHome(home), ".nexus", `.secret-memory${suffix}`);
}

async function loadMemoryStoreFromDisk(home, account = SECRET_ACCOUNT) {
  const filePath = memoryStorePath(home, account);
  if (!filePath) {
    return;
  }
  try {
    const value = (await readFile(filePath, "utf8")).trim();
    if (!memoryBackend) {
      useMemorySecretStore();
    }
    if (value) {
      memoryBackend.set(memoryKey(account), value);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

async function persistMemoryStoreToDisk(home, account = SECRET_ACCOUNT) {
  const filePath = memoryStorePath(home, account);
  if (!filePath || !memoryBackend) {
    return;
  }
  const value = memoryBackend.get(memoryKey(account)) ?? "";
  await mkdir(path.dirname(filePath), { recursive: true });
  if (value) {
    await writeFileAtomic(filePath, value, { mode: 0o600 });
  } else {
    try {
      await unlink(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

async function ensureMemoryStoreLoaded(home, account = SECRET_ACCOUNT) {
  if (useMemoryStore()) {
    const resolvedHome = resolveHome(home);
    if (!memoryBackend || memoryStoreHomeOverride !== resolvedHome) {
      memoryBackend = new Map();
      memoryStoreHomeOverride = resolvedHome;
    }
    await loadMemoryStoreFromDisk(home, account);
  }
}

export function useMemorySecretStore() {
  memoryBackend = new Map();
  memoryStoreHomeOverride = null;
}

export function resetSecretStoreForTests() {
  memoryBackend = null;
  memoryStoreHomeOverride = null;
  keychainModule = null;
  keychainModulePromise = null;
  fallbackHandlers = null;
  lastReadError = null;
  lastUndecryptableError = null;
  secureReadCache.clear();
  void clearKeyStorageCache();
  if (weSetCrossKeychainBackendEnv) {
    if (originalCrossKeychainBackendEnv === undefined) {
      delete process.env[CROSS_KEYCHAIN_BACKEND_ENV];
    } else {
      process.env[CROSS_KEYCHAIN_BACKEND_ENV] = originalCrossKeychainBackendEnv;
    }
    weSetCrossKeychainBackendEnv = false;
    originalCrossKeychainBackendEnv = undefined;
  }
  // Reset cross-keychain's module-level cache (always exported) so a changed
  // XDG_DATA_HOME / NEXUS_KEY_STORAGE is honored on the next op.
  try {
    if (keychainModule?.__resetKeyringStateForTests) {
      keychainModule.__resetKeyringStateForTests();
    }
  } catch {
    // ignore — best effort for test isolation
  }
}

function memoryKey(account = SECRET_ACCOUNT) {
  return `${SECRET_SERVICE}/${account}`;
}

async function memoryGet(account = SECRET_ACCOUNT) {
  return memoryBackend?.get(memoryKey(account)) ?? null;
}

async function memorySet(value, account = SECRET_ACCOUNT) {
  if (!memoryBackend) {
    throw new Error("Memory secret store is not active");
  }
  memoryBackend.set(memoryKey(account), value);
}

async function memoryDelete(account = SECRET_ACCOUNT) {
  memoryBackend?.delete(memoryKey(account));
}

async function memoryHas(account = SECRET_ACCOUNT) {
  return memoryBackend?.has(memoryKey(account)) ?? false;
}

/**
 * `allowDepInstall` is false on read-only hot paths like `/rate` hooks.
 * @param {{ allowDepInstall?: boolean }} [options]
 * @returns {Promise<typeof import("cross-keychain") | null>}
 */
async function loadKeychainModule({ allowDepInstall = true } = {}) {
  if (keychainModule) {
    return keychainModule;
  }
  if (!allowDepInstall) {
    return keychainModulePromise ?? loadKeychainModuleAttempt(false, { allowDepInstall: false });
  }
  if (!keychainModulePromise) {
    keychainModulePromise = loadKeychainModuleAttempt(false, { allowDepInstall: true });
  }
  return keychainModulePromise;
}

/**
 * @param {boolean} [retried]
 * @param {{ allowDepInstall?: boolean }} [options]
 * @returns {Promise<typeof import("cross-keychain") | null>}
 */
async function loadKeychainModuleAttempt(retried = false, { allowDepInstall = true } = {}) {
  try {
    const mod = await import("cross-keychain");
    keychainModule = mod;
    return mod;
  } catch {
    if (allowDepInstall && !retried && ensureCliDependencies()) {
      keychainModulePromise = null;
      return loadKeychainModuleAttempt(true, { allowDepInstall });
    }
    keychainModule = null;
    return null;
  }
}

/**
 * @returns {boolean}
 */
function useBuiltinFileFallback() {
  return !keychainModule && builtinFileStoreAvailable();
}

/**
 * @param {string} [home]
 * @returns {Promise<"keychain" | "file">}
 */
async function secureBackendKind(home, { allowDepInstall = true, readOnly = false } = {}) {
  const keychain = await loadKeychainModule({ allowDepInstall });
  if (!keychain) {
    return "file";
  }
  const forced = effectiveKeyStorageOverride();
  if (forced === FILE_BACKEND_ID) {
    return "file";
  }
  if (forced === "keychain") {
    return "keychain";
  }
  // Same rule ensureBackendEnv applies: SSH/WSL writes go to the file backend.
  if (!forced && await withHomeScopedEnv(resolveHome(home), () => prefersFileBackend({ readOnly }))) {
    return "file";
  }
  let backends = [];
  try {
    backends = await keychain.listBackends();
  } catch {
    backends = [];
  }
  return pickNativeBackendId(backends) ? "keychain" : "file";
}

/**
 * True when the encrypted file holds the key on Linux. A file this session
 * can't read counts too, so the desktop reports the file error instead of
 * reading (or starting) a keychain copy the file may have replaced.
 */
async function linuxFileKeyPresent({ readOnly = false } = {}) {
  if (process.platform !== "linux" || effectiveKeyStorageOverride() || !builtinFileStoreAvailable()) {
    return false;
  }
  try {
    return Boolean((await builtinGetPassword(SECRET_SERVICE, SECRET_ACCOUNT, { readOnly }))?.trim());
  } catch {
    try {
      statSync(secretsFilePath());
      return true;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT";
    }
  }
}

async function prefersFileBackend({ readOnly = false } = {}) {
  return shouldPreferFileBackendOnLinux()
    || shouldPreferFileBackendOnLinux({ fileKeyPresent: await linuxFileKeyPresent({ readOnly }) });
}

/**
 * Delete the OS keychain's copy, also where reads and writes use the
 * encrypted file. False when a keychain copy may be left: over SSH on a
 * machine with a keychain (out of reach from here), or the delete failed
 * (locked, unavailable).
 * @param {any} keychain
 * @param {string} [account]
 */
async function deleteKeychainCopy(keychain, account = SECRET_ACCOUNT) {
  const forced = effectiveKeyStorageOverride();
  try {
    if (!forced && process.platform === "linux") {
      const nativeId = pickNativeBackendId(await keychain.listBackends());
      if (!nativeId) {
        return true;
      }
      if (shouldPreferFileBackendOnLinux()) {
        return false;
      }
      // cross-keychain keeps the backend it loaded first (the file, once the
      // desktop moved), so reset it around the native delete.
      const previous = process.env[CROSS_KEYCHAIN_BACKEND_ENV];
      applyCrossKeychainBackend(nativeId);
      keychain.setKeyring?.(null);
      try {
        await withKeyringTimeout(keychain.deletePassword(SECRET_SERVICE, account), "deletePassword");
      } finally {
        if (previous) applyCrossKeychainBackend(previous);
        keychain.setKeyring?.(null);
      }
      return true;
    } else {
      if (forced === FILE_BACKEND_ID || forced === NULL_BACKEND_ID) {
        return true;
      }
      await ensureBackendEnv(keychain);
    }
    if (await usesMacSecurity(keychain)) {
      await deleteMacSecret(SECRET_SERVICE, account);
      return true;
    }
    await withKeyringTimeout(
      keychain.deletePassword(SECRET_SERVICE, account),
      "deletePassword",
    );
    return true;
  } catch (error) {
    return /not found/i.test(/** @type {Error} */ (error)?.message ?? "");
  }
}

async function usesMacSecurity(keychain) {
  const backend = process.env[CROSS_KEYCHAIN_BACKEND_ENV]
    || pickNativeBackendId(await keychain.listBackends());
  return MACOS_BACKEND_IDS.includes(backend);
}

/**
 * @param {string} value
 * @param {string} [home]
 */
async function storeSecretInSecureBackend(value, home, account = SECRET_ACCOUNT) {
  const trimmed = value?.trim() ?? "";
  const resolvedHome = resolveHome(home);
  await withHomeScopedEnv(resolvedHome, async () => {
    const keychain = await loadKeychainModule();
    if (!keychain) {
      if (useBuiltinFileFallback()) {
        await storeBuiltinFileSecretVerified(SECRET_SERVICE, account, trimmed);
        lastReadError = null;
        lastUndecryptableError = null;
        secureReadCache.set(secureCacheKey(resolvedHome, account), trimmed);
        return;
      }
      throw new Error(
        "Nexus CLI's secret-storage module (cross-keychain) could not be loaded "
          + "and the encrypted-file fallback is unavailable (set HOME or XDG_DATA_HOME).",
      );
    }

    try {
      await ensureBackendEnv(keychain);
      if (await usesMacSecurity(keychain)) {
        await writeMacSecret(SECRET_SERVICE, account, trimmed);
      } else {
        await withKeyringTimeout(
          keychain.setPassword(SECRET_SERVICE, account, trimmed),
          "setPassword",
        );
      }
    } catch (error) {
      throw friendlySecretError(error, home);
    }

    // Readback catches backends that accept a write yet store nothing
    // (locked/null backend, read-only file). A native keychain write is
    // authoritative and re-reading triggers a second OS prompt, so skip it
    // there.
    if ((await secureBackendKind(home)) !== "keychain") {
      let readback = null;
      try {
        readback = await withKeyringTimeout(
          keychain.getPassword(SECRET_SERVICE, account),
          "getPassword",
        );
      } catch (error) {
        throw friendlySecretError(error, home);
      }
      if (!readback || readback.trim() !== trimmed) {
        const where = secretsFilePath() ?? "the keychain";
        throw new Error(
          `Storage verification failed: the key could not be read back from ${where}. `
            + "The keychain may be locked or the chosen backend is read-only.",
        );
      }
    }
    lastReadError = null;
    lastUndecryptableError = null;
    // Prime the read cache so later reads in this command need no keychain
    // access.
    secureReadCache.set(secureCacheKey(resolvedHome, account), trimmed);
  });
}

/**
 * True once a store fell back to the encrypted file because the OS keychain
 * could not hold the key. That keychain is then left alone: asking it again
 * finds nothing (the key is in the file) until a reprobe moves it back.
 * @param {string} resolvedHome
 */
async function fileFallbackCommitted(resolvedHome) {
  return builtinFileStoreAvailable()
    && (await readKeyStorageCacheEntry(resolvedHome))?.storage === FILE_BACKEND_ID;
}

/**
 * @param {string} [home]
 * @returns {Promise<string | null | typeof MAC_SECRET_UNREAD>}
 */
async function readSecretFromSecureBackend(
  home,
  account = SECRET_ACCOUNT,
  { migrateMacItems = true, allowDepInstall = true, readOnly = false } = {},
) {
  const resolvedHome = resolveHome(home);
  const cacheKey = secureCacheKey(resolvedHome, account);
  // Only successful reads are cached, so a transient read error is never
  // memoized as "no key".
  if (secureReadCache.has(cacheKey)) {
    lastReadError = null;
    return secureReadCache.get(cacheKey);
  }
  return withHomeScopedEnv(resolvedHome, async () => {
    const readBuiltinFile = async () => {
      if (builtinFileStoreAvailable()) {
        lastReadError = null;
        try {
          const value = await builtinGetPassword(SECRET_SERVICE, account, { readOnly });
          lastUndecryptableError = null;
          secureReadCache.set(cacheKey, value ?? null);
          return value;
        } catch (error) {
          lastReadError = error;
          if (isKeyStoreUndecryptableError(error)) lastUndecryptableError = error;
          return null;
        }
      }
      lastReadError = new Error("cross-keychain module unavailable");
      return null;
    };
    const keychain = await fileFallbackCommitted(resolvedHome)
      ? null
      : await loadKeychainModule({ allowDepInstall });
    if (!keychain) {
      return readBuiltinFile();
    }
    if (readOnly) {
      const forced = effectiveKeyStorageOverride();
      if (forced === NULL_BACKEND_ID) {
        return null;
      }
      const useFile = forced === FILE_BACKEND_ID
        || (!forced && await prefersFileBackend({ readOnly: true }))
        || (!forced && !pickNativeBackendId(await keychain.listBackends().catch(() => [])));
      if (useFile) {
        return readBuiltinFile();
      }
    }

    try {
      await ensureBackendEnv(keychain, { readOnly });
      const macSecurity = await usesMacSecurity(keychain);
      const value = macSecurity
        ? await readMacSecret(SECRET_SERVICE, account, { migrate: migrateMacItems })
        : await withKeyringTimeout(
          keychain.getPassword(SECRET_SERVICE, account),
          "getPassword",
        );
      lastReadError = null;
      lastUndecryptableError = null;
      if (value === MAC_SECRET_UNREAD) return value;
      secureReadCache.set(cacheKey, value ?? null);
      return value;
    } catch (error) {
      const read = /** @type {Error} */ (asKeyStoreUndecryptableError(error));
      lastReadError = read;
      if (isKeyStoreUndecryptableError(read)) lastUndecryptableError = read;
      return null;
    }
  });
}

/**
 * null when the key may live elsewhere or the probe cannot answer; callers
 * then read instead.
 * @param {string} resolvedHome
 * @returns {Promise<boolean | null>}
 */
async function probeMacKeychainItem(resolvedHome, account) {
  return withHomeScopedEnv(resolvedHome, async () => {
    if (await fileFallbackCommitted(resolvedHome)) {
      return null;
    }
    const keychain = await loadKeychainModule();
    if (!keychain || (await secureBackendKind(resolvedHome)) !== "keychain") {
      return null;
    }
    try {
      await ensureBackendEnv(keychain);
    } catch {
      return null;
    }
    let backendId = process.env[CROSS_KEYCHAIN_BACKEND_ENV];
    if (!backendId) {
      try {
        backendId = pickNativeBackendId(await keychain.listBackends());
      } catch {
        return null;
      }
    }
    if (!MACOS_BACKEND_IDS.includes(backendId ?? "")) {
      return null;
    }
    return macKeychainItemExists(SECRET_SERVICE, account);
  });
}

/**
 * @param {string} [home]
 * @returns {Promise<boolean>}
 */
async function hasSecretInSecureBackend(home, account = SECRET_ACCOUNT) {
  const resolvedHome = resolveHome(home);
  const cacheKey = secureCacheKey(resolvedHome, account);
  if (!secureReadCache.has(cacheKey)) {
    const exists = await probeMacKeychainItem(resolvedHome, account);
    if (exists !== null) {
      lastReadError = null;
      return exists;
    }
  }
  const value = await readSecretFromSecureBackend(home, account);
  return Boolean(value?.trim());
}

/**
 * @param {string} [home]
 */
async function deleteSecretFromSecureBackend(home, account = SECRET_ACCOUNT) {
  const resolvedHome = resolveHome(home);
  secureReadCache.delete(secureCacheKey(resolvedHome, account));
  return withHomeScopedEnv(resolvedHome, async () => {
    // Delete from both stores unconditionally: a write that fell back to the
    // file after the keychain accepted (then failed readback) leaves a copy
    // in each, and deleting only the cached backend resurrects the other
    // once the storage cache is cleared. A failed delete is reported.
    let fileCleared = true;
    if (builtinFileStoreAvailable()) {
      try {
        await builtinDeletePassword(SECRET_SERVICE, account);
      } catch {
        fileCleared = false;
      }
    }
    const keychain = await loadKeychainModule();
    if (!keychain) {
      return fileCleared;
    }
    return (await deleteKeychainCopy(keychain, account)) && fileCleared;
  });
}

/**
 * @param {string} home
 * @param {"keychain" | "file" | "plaintext"} storage
 * @param {string} [reason]
 * @param {{ required?: boolean }} [options]
 */
async function persistKeyStorageCache(home, storage, reason = "", options = {}) {
  const { required = false } = options;
  try {
    await writeKeyStorageCache(home, storage, reason);
    return;
  } catch {
    await clearKeyStorageCache(home);
    try {
      await writeKeyStorageCache(home, storage, reason);
      return;
    } catch (error) {
      await clearKeyStorageCache(home);
      if (required) {
        throw error;
      }
    }
  }
}

/**
 * Cleanup is best-effort and must not throw.
 * @param {string} resolvedHome
 * @param {string} [home]
 */
async function finalizeSecureSecretWrite(resolvedHome, home) {
  const kind = await secureBackendKind(home);
  try {
    await persistKeyStorageCache(resolvedHome, kind);
  } catch {
    await clearKeyStorageCache(resolvedHome);
  }
  try {
    await deletePlaintextSecret(resolvedHome);
  } catch {
    warnStaleSecretCopy();
  }
}

/** @type {ReturnType<typeof createSecretFallbackHandlers> | null} */
let fallbackHandlers = null;

function getFallbackHandlers() {
  if (!fallbackHandlers) {
    fallbackHandlers = createSecretFallbackHandlers({
      resolveHome,
      withHomeScopedEnv,
      persistKeyStorageCache,
      clearKeyStorageCache,
      deleteSecretFromSecureBackend,
      primeSecureReadCache: (resolvedHome, account, value) => {
        secureReadCache.set(secureCacheKey(resolvedHome, account), value);
      },
      clearLastReadError: () => {
        lastReadError = null;
      },
      secretService: SECRET_SERVICE,
      secretAccount: SECRET_ACCOUNT,
    });
  }
  return fallbackHandlers;
}

function isTestSecretStoreContext() {
  return process.env.NEXUS_TEST === "1";
}

function useMemoryStore() {
  if (memoryBackend !== null) {
    return true;
  }
  return process.env.NEXUS_SECRET_STORE === "memory" && isTestSecretStoreContext();
}

/**
 * Lets `detectSecretBackend` distinguish "no key stored" from "backend broken".
 * @type {Error | null}
 */
let lastReadError = null;

/**
 * @returns {Error | null}
 */
export function getLastSecretReadError() {
  return lastReadError;
}

/**
 * Unlike `lastReadError`, cleared only when the encrypted store itself is
 * decrypted or written, so a later unrelated successful read can't hide it.
 * @type {import("./builtin-file-secret-store.mjs").KeyStoreUndecryptableError | null}
 */
let lastUndecryptableError = null;

/**
 * @returns {import("./builtin-file-secret-store.mjs").KeyStoreUndecryptableError | null}
 */
export function getLastKeyStoreUndecryptableError() {
  return lastUndecryptableError;
}

/**
 * @returns {string}
 */
function keychainFileDataRoot() {
  if (process.env.XDG_DATA_HOME) {
    return path.join(process.env.XDG_DATA_HOME, "keyring");
  }
  if (process.platform === "win32") {
    const root = process.env.LOCALAPPDATA || process.env.ProgramData || process.env.HOME || "";
    return root ? path.join(root, "Keyring") : "";
  }
  const home = process.env.HOME?.trim() ?? "";
  return home ? path.join(home, ".local", "share", "keyring") : "";
}

/**
 * @param {string} id
 * @returns {string}
 */
function nativeBackendLabel(id) {
  if (id === "native-macos" || id === "macos") return "macOS Keychain";
  if (id === "native-windows" || id === "windows") return "Windows Credential Manager";
  if (id === "native-linux" || id === "secret-service") return "Secret Service (libsecret)";
  return "OS keychain";
}

/**
 * @param {{ id: string, priority?: number }[]} backends
 * @returns {string | null}
 */
function pickNativeBackendId(backends) {
  const native = backends.filter((b) => NATIVE_BACKEND_IDS.includes(b.id));
  if (!native.length) {
    return null;
  }
  native.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  return native[0].id;
}

/**
 * The Nexus override always wins over a pre-existing `TS_KEYRING_BACKEND`.
 * @param {typeof import("cross-keychain")} keychain
 */
async function ensureBackendEnv(keychain, { readOnly = false } = {}) {
  const forced = effectiveKeyStorageOverride();
  if (!forced && await prefersFileBackend({ readOnly })) {
    applyCrossKeychainBackend(FILE_BACKEND_ID);
    return;
  }
  if (!forced) {
    return;
  }
  if (forced === FILE_BACKEND_ID) {
    applyCrossKeychainBackend(FILE_BACKEND_ID);
    return;
  }
  if (forced === NULL_BACKEND_ID) {
    applyCrossKeychainBackend(NULL_BACKEND_ID);
    return;
  }
  if (forced === "keychain") {
    let backends = [];
    try {
      backends = await keychain.listBackends();
    } catch {
      backends = [];
    }
    const nativeId = pickNativeBackendId(backends);
    if (!nativeId) {
      throw new Error(
        `${formatKeyStorageOverrideHint("keychain")} but no OS keychain was detected on this system. `
          + "Unset it to allow the encrypted-file fallback, or install a keychain (gnome-keyring + secret-service on Linux).",
      );
    }
    applyCrossKeychainBackend(nativeId);
    return;
  }
  // Unknown value: ignore silently rather than break storage.
}

/**
 * @param {string} id
 */
function applyCrossKeychainBackend(id) {
  if (!weSetCrossKeychainBackendEnv) {
    originalCrossKeychainBackendEnv = process.env[CROSS_KEYCHAIN_BACKEND_ENV];
  }
  process.env[CROSS_KEYCHAIN_BACKEND_ENV] = id;
  weSetCrossKeychainBackendEnv = true;
}

/**
 * @param {unknown} error
 * @param {string} home
 * @returns {Error}
 */
function friendlySecretError(error, home) {
  const err = /** @type {Error & { code?: string, name?: string } } */ (error);
  const name = err?.name ?? "";
  const code = err?.code ?? "";
  const dataRoot = keychainFileDataRoot();

  // cross-keychain's file backend reports a master-key mismatch as a bare
  // AES-GCM failure; name the cause and the recovery instead.
  const undecryptable = asKeyStoreUndecryptableError(error);
  if (isKeyStoreUndecryptableError(undecryptable)) {
    return undecryptable;
  }
  if (name === "KeyringLockedError") {
    return new Error(
      "The OS keychain is locked. Unlock it (e.g. sign in to your desktop session / unlock the keyring) and re-run `nexus configure`.",
    );
  }
  if (name === "NoKeyringError" || name === "InitError") {
    return new Error(
      "No OS keychain is available and the encrypted-file fallback could not be initialized. "
        + "Set HOME and ensure ~/.local/share is writable (or set XDG_DATA_HOME), or install a keychain (gnome-keyring + secret-service on Linux).",
    );
  }
  if (name === "PasswordSetError") {
    return new Error(
      "Could not write the API key to the secret store (the keychain rejected the write). "
        + "Check keychain permissions and re-run `nexus configure`.",
    );
  }
  if (code === "EACCES" || code === "EROFS") {
    const where = dataRoot || "~/.local/share/keyring";
    return new Error(
      `Could not write the secret store: ${code} on ${where}. `
        + `Make the directory writable (or set XDG_DATA_HOME / ${formatKeyStorageOverrideHint("file")} to a writable location).`,
    );
  }
  if (code === "ENOSPC") {
    return new Error("Could not write the secret store: the disk is full (ENOSPC).");
  }
  if (code === "ENOENT" || code === "ENAMETOOLONG") {
    return new Error(
      `Could not initialize the secret store (${code}). HOME=${home || "(unset)"}. `
        + "Set HOME to a writable directory and re-run `nexus configure`.",
    );
  }
  if (err instanceof KeyringTimeoutError || name === "KeyringTimeoutError") {
    return new Error(
      "The OS keychain did not respond in time (common on SSH without an unlocked keyring). "
        + `Use ${formatKeyStorageOverrideHint("file")} to store keys in an encrypted file instead.`,
    );
  }
  const detail = err?.message ? ` ${err.message}` : "";
  return new Error(`Could not store the API key in the secret store.${detail}`);
}

/**
 * @param {string} [home]
 * @returns {Promise<{
 *   backend: "keychain" | "file" | "memory" | "plaintext" | "unavailable",
 *   label: string,
 *   location?: string,
 *   forced?: boolean,
 *   error?: string,
 * }>}
 */
export async function detectSecretBackend(home = process.env.HOME ?? "") {
  if (useMemoryStore()) {
    return {
      backend: "memory",
      label: "In-memory test store",
      location: memoryStorePath(home),
    };
  }

  const cached = await readKeyStorageCache(home);
  if (
    cached === "plaintext"
    && plaintextSecretStoreAvailable(home)
    && await hasPlaintextSecret(home)
  ) {
    return {
      backend: "plaintext",
      label: "Plaintext file (0600, last-resort fallback)",
      location: plaintextSecretPath(home) ?? undefined,
      error: "Secure storage failed earlier; using ~/.nexus/.api-key. Run `nexus update` to move the key to the OS keychain.",
    };
  }

  const keychain = await loadKeychainModule();
  if (!keychain) {
    if (builtinFileStoreAvailable()) {
      return fileBackendDetectionResult(secretsFilePath(), {
        error: "The cross-keychain secret module could not be loaded; using the built-in encrypted-file fallback. Reinstall Nexus CLI (`nexus update`) to restore full keychain support.",
      });
    }
    return {
      backend: "unavailable",
      label: "Unavailable",
      error: "The cross-keychain secret module could not be loaded. Reinstall Nexus CLI (`nexus update`).",
    };
  }

  const forced = effectiveKeyStorageOverride();
  const explicit = readKeyStorageOverride();
  if (!forced && cached === FILE_BACKEND_ID && builtinFileStoreAvailable()) {
    return fileBackendDetectionResult(secretsFilePath(), {
      error: "The OS keychain could not store the key, so Nexus CLI uses the encrypted file. Run `nexus update` once the keychain works to move the key there.",
    });
  }
  // Prefer cross-keychain's own data root so the reported location matches
  // where its file backend actually writes (it uses os.homedir()/XDG, which can
  // differ from the process.env.HOME fallback in keychainFileDataRoot).
  let dataRoot = "";
  try {
    dataRoot = typeof keychain.dataRoot === "function" ? keychain.dataRoot() : "";
  } catch {
    dataRoot = "";
  }
  if (!dataRoot) {
    dataRoot = keychainFileDataRoot();
  }
  const fileLocation = dataRoot ? path.join(dataRoot, "secrets.json") : null;

  if (forced === FILE_BACKEND_ID) {
    return fileBackendDetectionResult(fileLocation, {
      forced: explicit === FILE_BACKEND_ID,
      unavailableError: `${formatKeyStorageOverrideHint("file")} but HOME is not set and XDG_DATA_HOME is unset. Set HOME or XDG_DATA_HOME to a writable path.`,
    });
  }
  if (forced === NULL_BACKEND_ID) {
    return {
      backend: "unavailable",
      label: "Disabled (null backend)",
      forced: true,
      error: `${formatKeyStorageOverrideHint("null")} disables secret storage. Unset it to store a key.`,
    };
  }

  let backends = [];
  try {
    backends = await keychain.listBackends();
  } catch {
    backends = [];
  }
  const nativeId = pickNativeBackendId(backends);
  const hasFile = backends.some((b) => b.id === FILE_BACKEND_ID);

  if (forced === "keychain") {
    if (!nativeId) {
      return {
        backend: "unavailable",
        label: "Unavailable",
        forced: true,
        error: `${formatKeyStorageOverrideHint("keychain")} but no OS keychain was detected. Unset it to allow the encrypted-file fallback.`,
      };
    }
    return {
      backend: "keychain",
      label: nativeBackendLabel(nativeId),
      forced: true,
    };
  }

  // auto — SSH/WSL remote Linux uses encrypted file instead of libsecret.
  if (shouldPreferFileBackendOnLinux()) {
    return fileBackendDetectionResult(fileLocation);
  }
  if (nativeId) {
    return {
      backend: "keychain",
      label: nativeBackendLabel(nativeId),
    };
  }
  if (hasFile) {
    return fileBackendDetectionResult(fileLocation);
  }
  if (plaintextSecretStoreAvailable(home) && await hasPlaintextSecret(home)) {
    return {
      backend: "plaintext",
      label: "Plaintext file (0600, last-resort fallback)",
      location: plaintextSecretPath(home) ?? undefined,
      error: "Secure storage is unavailable; reading from ~/.nexus/.api-key.",
    };
  }
  return {
    backend: "unavailable",
    label: "Unavailable",
    error: "No secret storage backend is available. Set HOME / XDG_DATA_HOME to a writable path, or install a keychain (gnome-keyring + secret-service on Linux).",
  };
}

/**
 * @param {string} [home]
 * @param {{ fresh?: boolean, migrateMacItems?: boolean, allowDepInstall?: boolean, readOnly?: boolean }} [options]
 * @returns {Promise<string | null | typeof MAC_SECRET_UNREAD>}
 */
export async function getSecret(
  home,
  { fresh = false, migrateMacItems = true, allowDepInstall = true, readOnly = false } = {},
) {
  if (useMemoryStore()) {
    if (fresh && memoryBackend) {
      memoryBackend.delete(memoryKey(SECRET_ACCOUNT));
    }
    await ensureMemoryStoreLoaded(home);
    return memoryGet();
  }

  const resolvedHome = resolveHome(home);
  if (fresh) secureReadCache.delete(secureCacheKey(resolvedHome, SECRET_ACCOUNT));
  const homeOverride = isHomeOverride(resolvedHome);
  const cacheEntry = await readKeyStorageCacheEntry(resolvedHome, { fresh });
  if (cacheEntry?.storage === "plaintext") {
    try {
      const plaintext = await readPlaintextSecret(resolvedHome, { readOnly });
      if (plaintext?.trim()) {
        lastReadError = null;
        return plaintext;
      }
    } catch (error) {
      lastReadError = /** @type {Error} */ (error);
    }
    if (!readOnly) {
      await clearKeyStorageCache(resolvedHome);
    }
    if (cacheEntry.reason) {
      return null;
    }
  }

  if (homeOverride) {
    const plaintext = await readPlaintextSecretIfAvailable(resolvedHome, { readOnly });
    if (plaintext) {
      return plaintext;
    }
  }

  const secure = await readSecretFromSecureBackend(home, SECRET_ACCOUNT, {
    migrateMacItems: readOnly ? false : migrateMacItems,
    allowDepInstall: readOnly ? false : allowDepInstall,
    readOnly,
  });
  if (secure === MAC_SECRET_UNREAD) return migrateMacItems && !readOnly ? null : secure;
  if (secure?.trim()) {
    lastReadError = null;
    return secure;
  }
  if (lastReadError instanceof MacKeychainAccessError) {
    return null;
  }

  if (!homeOverride) {
    const plaintext = await readPlaintextSecretIfAvailable(resolvedHome, { readOnly });
    if (plaintext) {
      return plaintext;
    }
  }

  return null;
}

/**
 * Strictly read-only for hot paths like `/rate` hooks: never installs
 * dependencies, mutates macOS Keychain ACLs, clears storage caches, chmods
 * credential files, or creates encrypted-store key files.
 * @param {string} [home]
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<string | null | typeof MAC_SECRET_UNREAD>}
 */
export async function getSecretReadOnly(home, { fresh = false } = {}) {
  return getSecret(home, {
    fresh,
    migrateMacItems: false,
    allowDepInstall: false,
    readOnly: true,
  });
}

/**
 * @param {string} value
 * @param {string} [home]
 */
export async function setSecret(value, home) {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    throw new Error("API key is required");
  }

  if (useMemoryStore()) {
    await ensureMemoryStoreLoaded(home);
    await memorySet(trimmed);
    await persistMemoryStoreToDisk(home);
    return;
  }

  const resolvedHome = resolveHome(home);
  const outcome = await getFallbackHandlers().storeSecretWithFallbacks(
    trimmed,
    home,
    storeSecretInSecureBackend,
  );
  if (outcome === "secure") {
    await finalizeSecureSecretWrite(resolvedHome, home);
    if (!effectiveKeyStorageOverride() && !shouldPreferFileBackendOnLinux()
      && (await secureBackendKind(home)) === "file") {
      // A Linux desktop that moved to the encrypted file: drop the
      // keychain copy it no longer reads.
      await withHomeScopedEnv(resolvedHome, async () => {
        const keychain = await loadKeychainModule();
        if (keychain && !(await deleteKeychainCopy(keychain))) {
          warnStaleSecretCopy(new Error("keychain copy not deleted"));
        }
      });
    }
  }
}

/**
 * @param {string} [home]
 * @returns {Promise<boolean>}
 */
export async function hasSecret(home) {
  if (useMemoryStore()) {
    await ensureMemoryStoreLoaded(home);
    return memoryHas();
  }

  const resolvedHome = resolveHome(home);
  const homeOverride = isHomeOverride(resolvedHome);
  const cacheEntry = await readKeyStorageCacheEntry(resolvedHome);
  if (cacheEntry?.storage === "plaintext") {
    try {
      if (await hasPlaintextSecret(resolvedHome)) {
        lastReadError = null;
        return true;
      }
    } catch (error) {
      lastReadError = /** @type {Error} */ (error);
    }
    await clearKeyStorageCache(resolvedHome);
    if (cacheEntry.reason) {
      return false;
    }
  }

  if (homeOverride && plaintextSecretStoreAvailable(resolvedHome)) {
    try {
      if (await hasPlaintextSecret(resolvedHome)) {
        lastReadError = null;
        return true;
      }
    } catch (error) {
      lastReadError = /** @type {Error} */ (error);
    }
  }

  if (await hasSecretInSecureBackend(home)) {
    return true;
  }
  if (lastReadError instanceof MacKeychainAccessError) {
    return false;
  }

  if (!homeOverride && plaintextSecretStoreAvailable(resolvedHome)) {
    try {
      if (await hasPlaintextSecret(resolvedHome)) {
        lastReadError = null;
        return true;
      }
    } catch (error) {
      lastReadError = /** @type {Error} */ (error);
    }
  }

  return false;
}

/**
 * @param {string} [home]
 */
export async function deleteSecret(home) {
  if (useMemoryStore()) {
    await ensureMemoryStoreLoaded(home);
    if (memoryBackend) {
      await memoryDelete();
    }
    await persistMemoryStoreToDisk(home);
    return true;
  }

  const resolvedHome = resolveHome(home);
  const keychainCleared = await deleteSecretFromSecureBackend(home);
  await deletePlaintextSecret(resolvedHome);
  await clearKeyStorageCache(resolvedHome);
  return keychainCleared;
}

/**
 * The copy is removed only once the key reads back without it; otherwise it is
 * restored, so the key is never left without a copy.
 * @param {string} resolvedHome
 * @param {string} key
 * @returns {Promise<boolean>} true when the copy was removed
 */
export async function retireFileFallbackCopy(resolvedHome, key) {
  await withHomeScopedEnv(resolvedHome, () => builtinDeletePassword(SECRET_SERVICE, SECRET_ACCOUNT)).catch(warnStaleSecretCopy);
  secureReadCache.clear();
  if ((await readSecretFromSecureBackend(resolvedHome))?.trim() === key) {
    return true;
  }
  await withHomeScopedEnv(resolvedHome, () => storeBuiltinFileSecretVerified(SECRET_SERVICE, SECRET_ACCOUNT, key));
  await persistKeyStorageCache(resolvedHome, FILE_BACKEND_ID, "The OS keychain did not keep the key.", { required: true });
  secureReadCache.clear();
  return false;
}

/**
 * An encrypted store the current master key cannot decrypt is never replaced by
 * plaintext here; it comes back as `keyStoreError`.
 * @param {string} [home]
 * @returns {Promise<{ migrated: boolean, movedFrom?: "plaintext" | "file" | null, backend: Awaited<ReturnType<typeof detectSecretBackend>>, keyStoreError?: import("./builtin-file-secret-store.mjs").KeyStoreUndecryptableError }>}
 */
export async function reprobeKeyStorage(home = process.env.HOME ?? "") {
  const resolvedHome = resolveHome(home);
  if (!resolvedHome) {
    return {
      migrated: false,
      backend: {
        backend: "unavailable",
        label: "Unavailable",
        error: "HOME is not set.",
      },
    };
  }

  const plaintextKey = (await readPlaintextSecret(resolvedHome))?.trim() ?? "";
  let fileFallbackKey = "";
  if (await fileFallbackCommitted(resolvedHome)) {
    fileFallbackKey = (await readSecretFromSecureBackend(resolvedHome))?.trim() ?? "";
    if (isKeyStoreUndecryptableError(lastReadError)) {
      // The committed file store holds the key but the current master key
      // can't open it. Keep the storage choice pointing at that file: moving
      // to a now-available OS keychain would leave the key stranded even after
      // the previous master key is restored.
      return {
        migrated: false,
        movedFrom: null,
        backend: await detectSecretBackend(resolvedHome),
        keyStoreError: lastReadError,
      };
    }
  }
  await clearKeyStorageCache(resolvedHome);
  // Reprobe re-selects the backend and may migrate the key; drop cached reads so
  // the fresh backend choice isn't shadowed by a stale in-process value.
  secureReadCache.clear();
  keychainModule = null;
  keychainModulePromise = null;

  const carriedKey = plaintextKey || fileFallbackKey;
  if (carriedKey) {
    let outcome;
    try {
      outcome = await getFallbackHandlers().storeSecretWithFallbacks(
        carriedKey,
        resolvedHome,
        storeSecretInSecureBackend,
        { quiet: !plaintextKey },
      );
    } catch (error) {
      if (!isKeyStoreUndecryptableError(error)) throw error;
      // The encrypted store needs its previous master key back. Leave a
      // plaintext key where it is (re-recording that choice) so it stays
      // readable, and report the cause instead of failing the update.
      if (plaintextKey) {
        await persistKeyStorageCache(
          resolvedHome,
          "plaintext",
          "The encrypted key store can't be decrypted with the current master key.",
        );
      }
      return {
        migrated: false,
        movedFrom: null,
        backend: await detectSecretBackend(resolvedHome),
        keyStoreError: error,
      };
    }
    let movedFrom = plaintextKey && outcome !== "plaintext" ? "plaintext" : null;
    if (outcome === "secure") {
      await finalizeSecureSecretWrite(resolvedHome, resolvedHome);
      if (fileFallbackKey && (await readKeyStorageCache(resolvedHome)) !== FILE_BACKEND_ID
          && await retireFileFallbackCopy(resolvedHome, fileFallbackKey)) {
        movedFrom ??= "file";
      }
    }
    return {
      migrated: Boolean(movedFrom),
      movedFrom,
      backend: await detectSecretBackend(resolvedHome),
    };
  }

  const backend = await detectSecretBackend(resolvedHome);
  if (backend.backend === "keychain" || backend.backend === "file") {
    await writeKeyStorageCache(resolvedHome, backend.backend);
  }
  return { migrated: false, backend };
}
