import { unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";
import { readSmallRegularTextNoFollow } from "../io/safe-read.mjs";

/** @typedef {"keychain" | "file" | "plaintext"} CachedKeyStorage */

const CACHE_RELATIVE_PATH = ".nexus/key-storage.json";
const LEGACY_CACHE_RELATIVE_PATH = ".nexus/secret-backend.json";
const MAX_STORAGE_CACHE_BYTES = 64 * 1024;

/** When set, ignore ~/.nexus/key-storage.json and re-probe secure storage. */
export const REPROBE_KEY_STORAGE_ENV = "NEXUS_REPROBE_KEY_STORAGE";
const LEGACY_REPROBE_KEY_STORAGE_ENV = "FIRECONNECT_REPROBE_SECRET_BACKEND";

/**
 * @typedef {{ storage: CachedKeyStorage, reason: string }} KeyStorageCacheEntry
 */

/** @type {Map<string, KeyStorageCacheEntry>} */
const processCache = new Map();

/**
 * @param {string} home
 * @returns {string}
 */
function cachePath(home) {
  return path.join(home, CACHE_RELATIVE_PATH);
}

/**
 * @param {string} home
 * @returns {string}
 */
function legacyCachePath(home) {
  return path.join(home, LEGACY_CACHE_RELATIVE_PATH);
}

/**
 * @returns {boolean}
 */
export function reprobeKeyStorageEnvSet() {
  return Boolean(
    process.env[REPROBE_KEY_STORAGE_ENV]?.trim()
    || process.env[LEGACY_REPROBE_KEY_STORAGE_ENV]?.trim(),
  );
}

async function readBoundedCacheFile(filePath) {
  const file = await readSmallRegularTextNoFollow(filePath, MAX_STORAGE_CACHE_BYTES);
  if (file.status === "ok") {
    return file.content;
  }
  if (file.status === "missing") {
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
  }
  if (file.error) {
    throw file.error;
  }
  return null;
}

/**
 * @param {string} home
 * @returns {Promise<string | null>}
 */
async function readCacheFileContents(home) {
  for (const filePath of [cachePath(home), legacyCachePath(home)]) {
    try {
      const content = await readBoundedCacheFile(filePath);
      if (content !== null) {
        return content;
      }
      return null;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === "ENOENT" || code === "ELOOP") {
        continue;
      }
      throw error;
    }
  }
  return null;
}

/**
 * @param {string} home
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<KeyStorageCacheEntry | null>}
 */
export async function readKeyStorageCacheEntry(home, { fresh = false } = {}) {
  if (!home) {
    return null;
  }
  if (reprobeKeyStorageEnvSet()) {
    return null;
  }
  if (fresh) processCache.delete(home);
  if (processCache.has(home)) {
    return processCache.get(home) ?? null;
  }
  const raw = await readCacheFileContents(home);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const storage = parsed?.storage ?? parsed?.backend;
    if (storage === "keychain" || storage === "file" || storage === "plaintext") {
      const entry = {
        storage,
        reason: typeof parsed?.reason === "string" ? parsed.reason.trim() : "",
      };
      processCache.set(home, entry);
      return entry;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

/**
 * @param {string} home
 * @returns {Promise<CachedKeyStorage | null>}
 */
export async function readKeyStorageCache(home) {
  const entry = await readKeyStorageCacheEntry(home);
  return entry?.storage ?? null;
}

/**
 * @param {string} home
 * @param {CachedKeyStorage} storage
 * @param {string} [reason]
 */
export async function writeKeyStorageCache(home, storage, reason = "") {
  if (!home) {
    return;
  }
  processCache.set(home, { storage, reason: reason.trim() });
  ensurePrivateParent(cachePath(home));
  await writeFileAtomic(
    cachePath(home),
    `${JSON.stringify({
      storage,
      reason: reason || undefined,
      updatedAt: new Date().toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  try {
    await unlink(legacyCachePath(home));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * @param {string} [home]
 */
export async function clearKeyStorageCache(home) {
  if (home) {
    processCache.delete(home);
    for (const filePath of [cachePath(home), legacyCachePath(home)]) {
      try {
        await unlink(filePath);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
          throw error;
        }
      }
    }
    return;
  }
  processCache.clear();
}
