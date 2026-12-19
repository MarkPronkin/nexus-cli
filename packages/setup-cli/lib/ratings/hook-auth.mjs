/**
 * Shared read-only credential, account, and bounded-file helpers used by
 * stateless CLI `/rate` hooks (Claude Code and Codex).
 */

import process from "node:process";

import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath } from "../config/global-config.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";
import { readSmallRegularTextNoFollow } from "../io/safe-read.mjs";
import {
  isEnvConfigRef,
  isKeychainConfigRef,
  isLegacyLiteralConfigRef,
} from "../keys/api-key.mjs";
import { isFireworksShapedKey } from "../keys/key-type.mjs";
import { MAC_SECRET_UNREAD, MacKeychainAccessError } from "../keys/macos-security.mjs";
import {
  accountIdOfUserName,
  apiKeyFingerprint,
  mintedKeyStatePath,
} from "../keys/mint-api-key.mjs";
import { plaintextSecretPath } from "../keys/plaintext-secret-store.mjs";
import { getLastSecretReadError, getSecretReadOnly } from "../keys/secret-store.mjs";
import { readKeyStorageCacheEntry } from "../keys/storage-cache.mjs";
import { verifyFireworksApiKey } from "../keys/verify-api-key.mjs";
import { ACCOUNT_ID_RE } from "./rate-core.mjs";

const MINTED_KEY_STATE_MAX_BYTES = 16 * 1024;

export const UNREAD_KEY_MESSAGE =
  "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.";

async function readGlobalConfigApiKeyReadOnly(home) {
  const filePath = globalConfigPath(home);
  const file = await readSmallRegularTextNoFollow(filePath, GLOBAL_CONFIG_MAX_BYTES);
  if (file.status !== "ok") return "";
  try {
    const parsed = JSON.parse(file.content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    return typeof parsed.apiKey === "string" ? parsed.apiKey : "";
  } catch {
    return "";
  }
}

function normalizeStoredKeyFailureReason(reason) {
  if (reason === "unread" || reason === "unsafe" || reason === "unreadable") {
    return reason;
  }
  return "missing";
}

async function readSecureStoreKeyReadOnly(home) {
  // Avoid getSecret's plaintext-cache cleanup side effect when key-storage
  // points at plaintext; read ~/.nexus/.api-key strictly read-only instead.
  const cacheEntry = await readKeyStorageCacheEntry(home).catch(() => null);
  if (cacheEntry?.storage === "plaintext") {
    const plaintextFile = plaintextSecretPath(home);
    if (plaintextFile) {
      let safe = true;
      let parentMissing = false;
      try {
        ensurePrivateParent(plaintextFile, { create: false, chmod: false });
      } catch (error) {
        if (error?.code === "ENOENT") {
          parentMissing = true;
        } else {
          safe = false;
        }
      }
      if (!safe) {
        return { ok: false, reason: "unsafe", apiKey: "" };
      }
      if (!parentMissing) {
        const file = await readSmallRegularTextNoFollow(plaintextFile, 4096, {
          requireOwnerUid: true,
          requireOwnerOnlyMode: true,
        });
        if (file.status === "ok") {
          const trimmed = file.content.trim();
          if (isFireworksShapedKey(trimmed)) {
            return { ok: true, apiKey: trimmed };
          }
        } else if (file.status === "unreadable") {
          return { ok: false, reason: "unreadable", apiKey: "" };
        } else if (file.status !== "missing") {
          return { ok: false, reason: "unsafe", apiKey: "" };
        }
      }
    }
    if (cacheEntry.reason) {
      return { ok: false, reason: "missing", apiKey: "" };
    }
  }
  const secret = await getSecretReadOnly(home).catch(() => "");
  if (secret === MAC_SECRET_UNREAD) {
    return { ok: false, reason: "unread", apiKey: "", accessDenied: false };
  }
  if (!secret && getLastSecretReadError() instanceof MacKeychainAccessError) {
    return { ok: false, reason: "unread", apiKey: "", accessDenied: true };
  }
  if (typeof secret !== "string") return { ok: false, reason: "missing", apiKey: "" };
  const trimmed = secret.trim();
  return isFireworksShapedKey(trimmed)
    ? { ok: true, apiKey: trimmed }
    : { ok: false, reason: "missing", apiKey: "" };
}

export async function readStoredRateKeyStatusReadOnly({ home, allowMissingConfigRef = false }) {
  if (!home) return { ok: false, reason: "missing", apiKey: "" };
  const stored = await readGlobalConfigApiKeyReadOnly(home);
  if (allowMissingConfigRef) {
    // Like exportFireworksApiKey, a usable secure store wins and Keychain access denial
    // never falls back; unlike it, an unsafe or unreadable plaintext store fails closed
    // instead of repairing/falling through or falling back to legacy config.apiKey.
    const storeResult = await readSecureStoreKeyReadOnly(home);
    if (storeResult.ok) {
      return storeResult;
    }
    if (storeResult.accessDenied) {
      return { ok: false, reason: "unread", apiKey: "" };
    }
    if (storeResult.reason === "unsafe" || storeResult.reason === "unreadable") {
      return { ok: false, reason: storeResult.reason, apiKey: "" };
    }
    if (stored && isLegacyLiteralConfigRef(stored) && isFireworksShapedKey(stored)) {
      return { ok: true, apiKey: stored.trim() };
    }
    return { ok: false, reason: normalizeStoredKeyFailureReason(storeResult.reason), apiKey: "" };
  }
  if (!stored) return { ok: false, reason: "missing", apiKey: "" };
  if (isLegacyLiteralConfigRef(stored) && isFireworksShapedKey(stored)) {
    return { ok: true, apiKey: stored.trim() };
  }
  if (isKeychainConfigRef(stored) || isEnvConfigRef(stored)) {
    const storeResult = await readSecureStoreKeyReadOnly(home);
    return storeResult.ok
      ? storeResult
      : { ok: false, reason: normalizeStoredKeyFailureReason(storeResult.reason), apiKey: "" };
  }
  return { ok: false, reason: "missing", apiKey: "" };
}

export async function readStoredRateKeyReadOnly({ home }) {
  const result = await readStoredRateKeyStatusReadOnly({ home });
  return result.ok ? result.apiKey : "";
}

export async function resolveStoredRateKeyOutcome(
  home,
  { resolveStoredKey = readStoredRateKeyReadOnly, timeoutMs, allowMissingConfigRef = false },
) {
  const lookup = resolveStoredKey === readStoredRateKeyReadOnly
    ? (opts) => readStoredRateKeyStatusReadOnly({ ...opts, allowMissingConfigRef })
    : resolveStoredKey;
  const raced = await raceWithDeadline(
    Promise.resolve().then(() => lookup({ home })),
    timeoutMs,
  );
  if (raced.timedOut) {
    return { ok: false, reason: "timeout", apiKey: "" };
  }
  const value = raced.value;
  if (value === MAC_SECRET_UNREAD) {
    return { ok: false, reason: "unread", apiKey: "" };
  }
  if (value && typeof value === "object") {
    if (value.ok && typeof value.apiKey === "string" && value.apiKey.trim()) {
      return { ok: true, apiKey: value.apiKey.trim() };
    }
    return {
      ok: false,
      reason: normalizeStoredKeyFailureReason(value.reason),
      apiKey: "",
    };
  }
  const storedKey = typeof value === "string" ? value.trim() : "";
  return storedKey
    ? { ok: true, apiKey: storedKey }
    : { ok: false, reason: "missing", apiKey: "" };
}

async function readMintedKeyStateNonBlocking(home) {
  const filePath = mintedKeyStatePath(home);
  if (!filePath) return null;
  const file = await readSmallRegularTextNoFollow(filePath, MINTED_KEY_STATE_MAX_BYTES);
  if (file.status !== "ok") return null;
  try {
    const state = JSON.parse(file.content);
    if (!state || typeof state !== "object" || Array.isArray(state)) return null;
    if (typeof state.keyId !== "string" || !state.keyId || typeof state.userName !== "string" || !state.userName) {
      return null;
    }
    return {
      keyId: state.keyId,
      userName: state.userName,
      ...(typeof state.keyFingerprint === "string" ? { keyFingerprint: state.keyFingerprint } : {}),
    };
  } catch {
    return null;
  }
}

export async function raceWithDeadline(promise, timeoutMs) {
  if (!(timeoutMs > 0)) {
    promise.catch(() => {});
    return { timedOut: true, value: undefined };
  }
  let timer;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ timedOut: false, value }),
        () => ({ timedOut: false, value: "" }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true, value: undefined }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolveRateAccountId(
  home,
  apiKey,
  { gatewayUrl, timeoutMs, fetchFn = fetch, verifyKey = verifyFireworksApiKey, env = process.env },
) {
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  if (home) {
    const cacheBudget = timeoutMs > 0 ? Math.min(timeoutMs, 250) : 250;
    const raced = await raceWithDeadline(readMintedKeyStateNonBlocking(home), cacheBudget);
    const minted = !raced.timedOut ? raced.value : null;
    if (minted?.keyFingerprint && minted.keyFingerprint === apiKeyFingerprint(apiKey)) {
      const cachedAccount = accountIdOfUserName(minted.userName);
      if (ACCOUNT_ID_RE.test(cachedAccount)) {
        return { ok: true, accountId: cachedAccount };
      }
    }
  }
  if (env?.NEXUS_TEST === "1" && fetchFn === fetch && verifyKey === verifyFireworksApiKey) {
    return { ok: false, reason: "network", status: 0 };
  }
  const remaining = deadline > 0 ? deadline - Date.now() : 0;
  if (!(remaining > 0)) {
    return { ok: false, reason: "timeout", status: 0 };
  }
  const noRedirectFetch = (url, init = {}) => fetchFn(url, { ...init, redirect: "error" });
  const verified = await verifyKey(apiKey, {
    gatewayUrl,
    timeoutMs: remaining,
    quiet: true,
    fetchFn: noRedirectFetch,
  });
  if (!verified?.ok || !ACCOUNT_ID_RE.test(verified.accountId ?? "")) {
    return { ok: false, reason: verified?.reason || "network", status: verified?.status ?? 0 };
  }
  return { ok: true, accountId: verified.accountId };
}
