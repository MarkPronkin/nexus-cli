import os from "node:os";
import path from "node:path";
import process from "node:process";
import { rm } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { grpcWebCall, pbDecode, pbField, pbForEachField, pbString, pbStringAt, pbUint } from "../auth/grpc-web.mjs";
import { readJsonIfExists, writeJson } from "../io/json.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";

export const GATEWAY_GRPC_WEB_URL = process.env.NEXUS_GATEWAY_GRPC_WEB_URL?.trim()
  || "https://gateway.fireworks.ai/web/gateway.Gateway";

export const BROWSER_SSO_UNSUPPORTED_HINT =
  "(Teams that sign in with custom SSO: run nexus login --account <account-id>.)";

export const BROWSER_SIGNIN_NO_ACCOUNT_FAILURE =
  `Your sign-in worked, but no Fireworks account is associated with it. ${BROWSER_SSO_UNSUPPORTED_HINT}`;

/**
 * Labels creation origin, not where a copied key is later used. At most 64 of
 * [a-z0-9-], which the web app's sign-in requires.
 */
export function mintedKeyName(hostname = os.hostname(), client = process.env.NEXUS_CLIENT) {
  const origin = client === "desktop" ? "desktop" : "cli";
  const host = hostname.split(".")[0].toLowerCase().replace(/[^a-z0-9-]/g, "-") || "unknown-host";
  return `nexus-${origin}-${host}`.slice(0, 64);
}

/**
 * @typedef {Object} MintResult
 * @property {boolean} ok
 * @property {string} key        The fw_ key ("" on failure).
 * @property {string} keyId      Key id, for future revocation.
 * @property {string} userName   accounts/{account}/users/{user} the key belongs to.
 * @property {string} failure    One-line reason for the terminal ("" when ok).
 * @property {string} [expiresAt] ISO time the key expires, when known.
 */

const failed = (failure) => ({ ok: false, key: "", keyId: "", userName: "", failure });

const GRPC_PERMISSION_DENIED = 7;
const SSO_REQUIRED_DETAIL = /\bsso\b|single sign-on|\bsaml\b|identity provider/i;

// Refused rather than carried into harness configs and headers: whitespace,
// quotes, backslashes, control characters, and braces or `$` (OpenCode expands
// `{env:VAR}` and `{file:path}` in its config, which would send that variable
// or file as the key).
const MINTED_KEY_RE = /^fw_[\x21-\x7e]+$/;
const MINTED_KEY_UNSAFE = /["'\\`{}$]/;

/** @param {unknown} key */
export function isSafeMintedKey(key) {
  return typeof key === "string" && MINTED_KEY_RE.test(key) && !MINTED_KEY_UNSAFE.test(key);
}

/**
 * With more than one account the caller must pick: minting under the wrong one
 * is silent, and the CLI would still report success.
 * @param {string} idToken
 * @param {{ baseUrl?: string, signal?: AbortSignal }} [options]  `signal` aborts the call.
 * @returns {Promise<{ ok: boolean, accountNames: string[], nexusAccountNames: string[], failure: string }>}
 */
const MAX_LIST_ACCOUNTS_PAGES = 20;
const MAX_PAGE_TOKEN_BYTES = 1024;

export async function listAccountsForIdToken(idToken, { baseUrl = GATEWAY_GRPC_WEB_URL, signal } = {}) {
  let accounts;
  try {
    accounts = await grpcWebCall(baseUrl, "ListAccounts", Buffer.alloc(0), idToken, { signal });
  } catch (error) {
    return { ok: false, accountNames: [], nexusAccountNames: [], failure: `Couldn't reach the Fireworks API (${error?.message ?? "network error"}).` };
  }
  if (accounts.status !== 0 || !accounts.message) {
    return { ok: false, accountNames: [], nexusAccountNames: [], failure: rpcFailureLine("looking up your account", accounts) };
  }
  try {
    return {
      ok: true,
      accountNames: allResourceNames(accounts.message),
      nexusAccountNames: nexusResourceNames(accounts.message),
      failure: "",
    };
  } catch {
    return {
      ok: false,
      accountNames: [],
      nexusAccountNames: [],
      failure: "The Fireworks API returned a malformed account lookup response.",
    };
  }
}

/**
 * @param {string} idToken
 * @param {string} accountName  e.g. "accounts/acme"
 * @param {{ baseUrl?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, found: boolean, isNexus: boolean, failure: string }>}
 */
export async function findAccountForIdToken(idToken, accountName, { baseUrl = GATEWAY_GRPC_WEB_URL, signal } = {}) {
  const seenTokens = new Set();
  let pageToken = "";
  for (let page = 0; page < MAX_LIST_ACCOUNTS_PAGES; page += 1) {
    const request = pageToken ? pbString(3, pageToken) : Buffer.alloc(0);
    let accounts;
    try {
      accounts = await grpcWebCall(baseUrl, "ListAccounts", request, idToken, { signal });
    } catch (error) {
      return { ok: false, found: false, isNexus: false, failure: `Couldn't reach the Fireworks API (${error?.message ?? "network error"}).` };
    }
    if (accounts.status !== 0 || !accounts.message) {
      return { ok: false, found: false, isNexus: false, failure: rpcFailureLine("looking up your account", accounts) };
    }
    let names;
    let isNexus = false;
    let nextPageToken = "";
    try {
      names = allResourceNames(accounts.message);
      if (names.includes(accountName)) {
        isNexus = nexusResourceNames(accounts.message).includes(accountName);
      } else {
        nextPageToken = pbStringAt(pbDecode(accounts.message), 2);
      }
    } catch {
      return {
        ok: false,
        found: false,
        isNexus: false,
        failure: "The Fireworks API returned a malformed account lookup response.",
      };
    }
    if (names.includes(accountName)) {
      return {
        ok: true,
        found: true,
        isNexus,
        failure: "",
      };
    }
    if (!nextPageToken) {
      return { ok: true, found: false, isNexus: false, failure: "" };
    }
    if (Buffer.byteLength(nextPageToken, "utf8") > MAX_PAGE_TOKEN_BYTES) {
      return { ok: false, found: false, isNexus: false, failure: "Couldn't finish looking up your accounts (oversized page token)." };
    }
    if (seenTokens.has(nextPageToken)) {
      return { ok: false, found: false, isNexus: false, failure: "Couldn't finish looking up your accounts (repeated page token)." };
    }
    seenTokens.add(nextPageToken);
    pageToken = nextPageToken;
  }
  return { ok: false, found: false, isNexus: false, failure: "Couldn't finish looking up your accounts (too many pages)." };
}

/**
 * @param {string} idToken
 * @param {string} accountName  e.g. "accounts/acme"
 * @param {{ email?: string, baseUrl?: string, keyName?: string, ssoSignIn?: boolean, nexusScoped?: boolean }} [options]
 *   `ssoSignIn` sets an explicit 7-day expiry and keeps a refusal from
 *   pointing back at the SSO path it already took.
 * @returns {Promise<MintResult>}
 */
export async function mintApiKeyForAccount(idToken, accountName, {
  email = "",
  baseUrl = GATEWAY_GRPC_WEB_URL,
  keyName = mintedKeyName(),
  ssoSignIn = false,
  nexusScoped = false,
} = {}) {
  const usersRequest = Buffer.concat([
    pbString(1, accountName),
    ...(email ? [pbString(4, `email="${email}"`)] : []),
  ]);
  let users;
  try {
    users = await grpcWebCall(baseUrl, "ListUsers", usersRequest, idToken);
  } catch (error) {
    return failed(`Couldn't reach the Fireworks API (${error?.message ?? "network error"}).`);
  }
  // A bare denial is the gateway's non-member answer; denials with a message
  // (SSO enforcement, role limits) fall through so the reason is shown.
  if (users.status === GRPC_PERMISSION_DENIED && !users.detail) {
    return failed(`You signed in, but you're not a member of "${accountName.replace(/^accounts\//, "")}" yet — ask your account admin to add you.`);
  }
  if (users.status !== 0 || !users.message) {
    return failed(rpcFailureLine("looking up your user", users, { ssoSignIn }));
  }
  let userNames;
  try {
    userNames = firstResourceNames(users.message, email ? 1 : 2);
  } catch {
    return failed("The Fireworks API returned a malformed user lookup response.");
  }
  if (userNames.length === 0) {
    return failed(`Couldn't find your user in ${accountName}.`);
  }
  if (!email && userNames.length > 1) {
    // Without an email claim (some SSO/federated sign-ins omit it) the
    // ListUsers filter is skipped and every user in the account comes back.
    // Picking the first would mint a key under whoever the server lists
    // first — possibly not the caller — so refuse instead.
    return failed(
      `Your sign-in didn't say which of ${accountName}'s users you are, so no key was created. Ask your account admin to check your user on that account.`,
    );
  }
  return createApiKey(idToken, userNames[0], {
    baseUrl,
    keyName,
    ssoSignIn,
    nexusScoped,
    nowMs: boundedServerNowMs(users.serverTimeMs),
  });
}

/**
 * @param {string} idToken
 * @param {{ email?: string, baseUrl?: string, keyName?: string }} [options]
 * @returns {Promise<MintResult>}
 */
export async function mintApiKeyFromIdToken(idToken, options = {}) {
  const listed = await listAccountsForIdToken(idToken, { baseUrl: options.baseUrl ?? GATEWAY_GRPC_WEB_URL });
  if (!listed.ok) {
    return failed(listed.failure);
  }
  const accountName = listed.accountNames[0] ?? "";
  if (!accountName) {
    return failed(BROWSER_SIGNIN_NO_ACCOUNT_FAILURE);
  }
  return mintApiKeyForAccount(idToken, accountName, options);
}

/**
 * @param {string | { apiKey: string }} auth
 * @param {string} userName  accounts/{account}/users/{user}
 * @param {{ baseUrl?: string, keyName?: string, timeoutMs?: number, ssoSignIn?: boolean, nexusScoped?: boolean, nowMs?: number }} [options]
 * @returns {Promise<MintResult>}
 */
export async function createApiKey(auth, userName, {
  baseUrl = GATEWAY_GRPC_WEB_URL,
  keyName = mintedKeyName(),
  timeoutMs = 0,
  ssoSignIn = false,
  nexusScoped = false,
  nowMs = Date.now(),
} = {}) {
  const apiKey = [pbString(2, keyName)];
  if (ssoSignIn) {
    const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const expiresAtSeconds = Math.floor(baseMs / 1000) + 7 * 24 * 3600;
    apiKey.push(pbField(9, pbUint(1, expiresAtSeconds)));
  }
  if (nexusScoped) {
    apiKey.push(pbField(11, Buffer.concat([pbString(1, "fireworks.ai/key-scope"), pbString(2, "nexus")])));
  }
  const createRequest = Buffer.concat([
    pbString(1, userName),
    pbField(2, Buffer.concat(apiKey)),
  ]);
  let created;
  try {
    created = await grpcWebCall(baseUrl, "CreateApiKey", createRequest, auth, { timeoutMs });
  } catch (error) {
    return failed(unreachableLine(error));
  }
  if (created.status !== 0 || !created.message) {
    return failed(rpcFailureLine("creating an API key", created, { ssoSignIn }));
  }
  let keyId = "";
  let key = "";
  let expiryField;
  try {
    pbForEachField(created.message, (field, wireType, value) => {
      if (wireType !== 2 || !Buffer.isBuffer(value)) return;
      if (field === 1 && !keyId) keyId = value.toString("utf8");
      else if (field === 3 && !key) key = value.toString("utf8"); // ApiKey.key — plaintext, only on create
      else if (field === 9 && expiryField === undefined) expiryField = value;
    });
  } catch {
    // Keep any complete keyId/key already decoded before a truncated trailing
    // field so the caller can verify, store, or revoke it instead of stranding
    // the newly created key on the account.
  }
  if (!key) {
    return failed("Fireworks created a key but didn't return its value.");
  }
  if (!isSafeMintedKey(key)) {
    return failed("The control plane returned a malformed API key; nothing was stored.");
  }
  const expiresAt = ssoSignIn ? decodeKeyExpiry(expiryField) : "";
  const notes = ssoSignIn && !expiresAt
    ? ["Fireworks did not return a valid expire_time for the new SSO API key; expiry won't be shown in nexus status."]
    : [];
  return {
    ok: true,
    key,
    keyId,
    userName,
    failure: "",
    ...(expiresAt ? { expiresAt } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

// Ignore gateway Date headers skewed >1h from local time so a future-dated
// header cannot extend the requested 7-day SSO key lifetime.
const MAX_SERVER_CLOCK_SKEW_MS = 60 * 60 * 1000;

function boundedServerNowMs(serverTimeMs, localNowMs = Date.now()) {
  if (!Number.isFinite(serverTimeMs)) return localNowMs;
  if (Math.abs(serverTimeMs - localNowMs) > MAX_SERVER_CLOCK_SKEW_MS) return localNowMs;
  return serverTimeMs;
}

// google.protobuf.Timestamp has only two varint fields (seconds, nanos), at most 22 bytes.
const MAX_TIMESTAMP_BYTES = 64;

/** @param {Buffer | number | undefined} field */
function decodeKeyExpiry(field) {
  if (!Buffer.isBuffer(field) || field.length === 0 || field.length > MAX_TIMESTAMP_BYTES) return "";
  try {
    let seconds;
    let nanos;
    pbForEachField(field, (num, wireType, value) => {
      if (num === 1 && wireType === 0 && seconds === undefined) seconds = value;
      else if (num === 2 && wireType === 0 && nanos === undefined) nanos = value;
    });
    const resolvedNanos = nanos ?? 0;
    if (typeof seconds !== "number" || seconds <= 0 || seconds > 253402300799
      || typeof resolvedNanos !== "number" || resolvedNanos < 0 || resolvedNanos >= 1e9) return "";
    return new Date(seconds * 1000 + Math.floor(resolvedNanos / 1e6)).toISOString();
  } catch {
    return "";
  }
}

/**
 * Never with an API key: a key may not delete a key.
 * @param {string} auth
 * @param {{ keyId: string, userName: string, baseUrl?: string, timeoutMs?: number }} args
 * @returns {Promise<{ ok: boolean, failure: string }>}
 */
export async function deleteApiKey(auth, { keyId, userName, baseUrl = GATEWAY_GRPC_WEB_URL, timeoutMs = 0 }) {
  if (typeof auth !== "string" || !auth.trim()) {
    return { ok: false, failure: "a sign-in is needed to delete a key" };
  }
  const request = Buffer.concat([pbString(1, userName), pbString(2, keyId)]);
  let result;
  try {
    result = await grpcWebCall(baseUrl, "DeleteApiKey", request, auth, { timeoutMs });
  } catch (error) {
    // Same wording as createApiKey's unreachableLine, as a clause: callers
    // put it inside their own sentence.
    return {
      ok: false,
      failure: error?.name === "TimeoutError"
        ? "timed out reaching the Fireworks control plane"
        : `couldn't reach the Fireworks control plane (${error?.message ?? "network error"})`,
    };
  }
  if (result.status !== 0) {
    return { ok: false, failure: result.detail ? `the control plane refused: ${result.detail}` : `the control plane refused (status ${result.status})` };
  }
  return { ok: true, failure: "" };
}

/**
 * The key is checked before anything else, so a refresh only ever names a live
 * key. Nothing here deletes a key.
 * @param {{
 *   previous: { keyId: string, userName: string, displayName: string, keyFingerprint?: string, expiresAt?: string } | null,
 *   storedKey: string,
 *   verify: (key: string) => Promise<{ ok: boolean, reason: string }>,
 *   checked?: { ok: boolean, reason: string } | null,
 *   rotate?: boolean,
 *   now?: number,
 * }} options
 * @returns {Promise<{ action: "keep" | "refresh" | "signin", rejected: boolean, expiring: boolean, check?: { ok: boolean, reason: string } }>}
 */
export async function planCliKeyAction({ previous, storedKey, verify, checked = null, rotate = false, now = Date.now() }) {
  const ours = Boolean(previous?.keyFingerprint && storedKey
    && previous.keyFingerprint === apiKeyFingerprint(storedKey));
  if (!ours) {
    return { action: "signin", rejected: false, expiring: false };
  }
  const expiresMs = previous.expiresAt ? Date.parse(previous.expiresAt) : NaN;
  if (Number.isFinite(expiresMs) && expiresMs <= now) {
    // Already expired: there's no live key for a refresh to delete.
    return { action: "signin", rejected: true, expiring: false };
  }
  const check = checked ?? await verify(storedKey);
  if (!check.ok && check.reason === "rejected") {
    return { action: "signin", rejected: true, expiring: false, check };
  }
  const expiring = keyExpiresSoon(previous.expiresAt, now);
  if (rotate || expiring) {
    return { action: "refresh", rejected: false, expiring, check };
  }
  return { action: "keep", rejected: false, expiring: false, check };
}

/**
 * @param {{ key: string, keyId: string, parent: string, expiresAt?: string, previousKeyRevoked?: boolean }} fresh
 * @param {{
 *   previous: { keyId: string, userName: string, displayName: string, expiresAt?: string } | null,
 *   plan: { action: "keep" | "refresh" | "signin", rejected: boolean, expiring: boolean },
 *   storedKey?: string,
 *   refreshed?: boolean,
 *   keysUrl?: string,
 *   otherSignIn?: boolean,
 * }} options
 * `otherSignIn`: the previous key came from a Fireworks Platform or
 * company-SSO sign-in, which the web app can't delete, so it stays active.
 * @returns {{ key: string, keyId: string, expiresAt?: string, reused: false, notes: string[], previousKey?: "deleted" | "kept" | "unknown" }}
 *   `previousKey`: what happened to this machine's previous key, when it is
 *   already known here (a refresh with a confirm step decides it later).
 */
export function settleCliKey(fresh, { previous, plan, storedKey = "", refreshed = true, keysUrl = "", otherSignIn = false, now = Date.now() }) {
  const label = previous ? previous.displayName || previous.keyId : "";
  const where = keysUrl ? ` — revoke it at ${keysUrl}` : "";
  const notes = [];
  const kept = { key: fresh.key, keyId: fresh.keyId, ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}), reused: /** @type {false} */ (false), notes };
  if (!previous) {
    return kept;
  }
  if (plan.action === "refresh") {
    // Only a refresh that ran replaced anything (an older web app can't).
    if (plan.expiring && refreshed) {
      notes.push(`Replaced this machine's previous key (${label}), which expires ${formatExpiry(previous.expiresAt)}.`);
    }
    if (!refreshed) {
      notes.push(`This machine's previous key (${label}) is still active (the web app couldn't replace it)${where}`);
      return { ...kept, previousKey: "kept" };
    }
    if (fresh.previousKeyRevoked === false) {
      notes.push(`Couldn't delete this machine's previous key (${label})${where}`);
      return { ...kept, previousKey: "kept" };
    }
    if (fresh.confirmDeadline) {
      return kept;
    }
    if (fresh.previousKeyRevoked !== true) {
      // A refresh without a confirm step whose reply doesn't say the old key
      // was deleted: never report it as replaced.
      notes.push(`Couldn't confirm that this machine's previous key (${label}) was deleted, so it may still be active${where}`);
      return { ...kept, previousKey: "unknown" };
    }
    return { ...kept, previousKey: "deleted" };
  }
  const samePrincipal = previous.userName === fresh.parent;
  if (keyExpired(previous.expiresAt, now)) {
    notes.push(samePrincipal
      ? `Replaced this machine's previous key (${label}), which expired ${formatExpiry(previous.expiresAt)}.`
      : `The key this machine created under another account (${label}) expired ${formatExpiry(previous.expiresAt)}; it was replaced.`);
    return kept;
  }
  if (otherSignIn) {
    notes.push(`This machine's previous key (${label}) came from a Fireworks Platform or company SSO sign-in, `
      + `which this sign-in can't delete, so it is still active${where}`);
  } else if (plan.rejected && samePrincipal) {
    notes.push(`Replaced this machine's previous key (${label}), which no longer worked.`);
    return kept;
  } else if (plan.rejected) {
    notes.push(`The key this machine created under another account (${label}) no longer worked; it was replaced.`);
    return kept;
  } else if (samePrincipal && !storedKey) {
    notes.push(`This machine's previous key (${label}) wasn't stored here any more, so it wasn't deleted${where}`);
  } else if (samePrincipal) {
    notes.push(`This machine's previous key (${label}) is still active${where}`);
  } else {
    notes.push(`The key this machine created under another account (${label}) is still active${where}`);
  }
  return { ...kept, previousKey: "kept" };
}

/**
 * Keys the web app makes expire (7 days); `nexus status` warns this long
 * before, and a browser sign-in in that window replaces the key.
 */
const KEY_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;

/**
 * @param {unknown} value
 */
export function parseKeyExpireTime(value) {
  if (typeof value !== "string" || !RFC3339.test(value)) return "";
  const ms = Date.parse(value.toUpperCase());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

/**
 * @param {string | undefined} expiresAt
 */
export function keyExpired(expiresAt, now = Date.now()) {
  const ms = expiresAt ? Date.parse(expiresAt) : NaN;
  return Number.isFinite(ms) && ms <= now;
}

/**
 * @param {string | undefined} expiresAt
 */
export function keyExpiresSoon(expiresAt, now = Date.now()) {
  const ms = expiresAt ? Date.parse(expiresAt) : NaN;
  return Number.isFinite(ms) && ms - now <= KEY_EXPIRY_WARNING_MS;
}

export function formatExpiry(expiresAt) {
  return `on ${String(expiresAt).slice(0, 10)}`;
}

/**
 * Holds ids and a one-way fingerprint, never the key.
 * @param {string} home
 */
export function mintedKeyStatePath(home) {
  return path.join(home, ".nexus", "minted-key.json");
}

/**
 * @param {string} home
 * @param {{ keyId: string, userName: string, displayName: string, apiKey?: string, expiresAt?: string }} state
 *   `expiresAt` (ISO) when the web app said when the key expires.
 */
export async function writeMintedKeyState(home, { keyId, userName, displayName, apiKey = "", expiresAt = "" }) {
  const expiresAtIso = parseKeyExpireTime(expiresAt);
  const statePath = mintedKeyStatePath(home);
  ensurePrivateParent(statePath, { root: path.join(home, ".nexus") });
  await writeJson(statePath, {
    keyId,
    userName,
    displayName,
    createdAt: new Date().toISOString(),
    ...(expiresAtIso ? { expiresAt: expiresAtIso } : {}),
    ...(apiKey ? { keyFingerprint: apiKeyFingerprint(apiKey) } : {}),
  }, { mode: 0o600 });
}

/**
 * @param {string} home
 * @returns {Promise<{ keyId: string, userName: string, displayName: string, keyFingerprint?: string, expiresAt?: string } | null>}
 */
export async function readMintedKeyState(home) {
  const state = await readJsonIfExists(mintedKeyStatePath(home));
  const expiresAt = parseKeyExpireTime(state.expiresAt);
  return typeof state.keyId === "string" && state.keyId && typeof state.userName === "string" && state.userName
    ? { keyId: state.keyId, userName: state.userName, displayName: typeof state.displayName === "string" ? state.displayName : "",
      ...(typeof state.keyFingerprint === "string" ? { keyFingerprint: state.keyFingerprint } : {}),
      ...(expiresAt ? { expiresAt } : {}) }
    : null;
}

/**
 * @param {string | undefined} userName
 */
export function accountIdOfUserName(userName) {
  return /^accounts\/([^/]+)\//.exec(userName ?? "")?.[1] ?? "";
}

export function apiKeyFingerprint(apiKey) {
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  return trimmed ? createHash("sha256").update(trimmed).digest("hex") : "";
}

/** @param {string} home */
export async function clearMintedKeyState(home) {
  await rm(mintedKeyStatePath(home), { force: true });
}

/**
 * A key never deletes itself, so there is no API-key form.
 * @param {{ keyId: string, userName: string, idToken: string, baseUrl?: string }} args
 * @returns {Promise<{ ok: boolean, failure: string }>}
 */
export async function revokeMintedKey({ keyId, userName, idToken, baseUrl = GATEWAY_GRPC_WEB_URL }) {
  const token = typeof idToken === "string" ? idToken.trim() : "";
  if (!token) return { ok: false, failure: "a sign-in is needed to revoke this key" };
  return deleteApiKey(token, { keyId, userName, baseUrl });
}

/**
 * @param {Buffer} entry
 */
function firstResourceName(entry) {
  let name = "";
  pbForEachField(entry, (field, wireType, value) => {
    if (field === 1 && wireType === 2 && Buffer.isBuffer(value) && !name) {
      name = value.toString("utf8");
    }
  });
  return name;
}

/**
 * Validates the full reply and each entry in O(1) memory.
 * @param {Buffer} message
 * @param {number} limit
 */
function firstResourceNames(message, limit) {
  const out = [];
  pbForEachField(message, (field, wireType, value) => {
    if (field === 1 && wireType === 2 && Buffer.isBuffer(value)) {
      if (out.length < limit) {
        const name = firstResourceName(value);
        if (name) {
          out.push(name);
        }
      } else {
        pbForEachField(value, () => {});
      }
    }
  });
  return out;
}

/**
 * @param {Buffer} message
 */
function allResourceNames(message) {
  const out = [];
  for (const entry of pbDecode(message).get(1) ?? []) {
    if (Buffer.isBuffer(entry)) {
      const name = pbStringAt(pbDecode(entry), 1);
      if (name) {
        out.push(name);
      }
    }
  }
  return out;
}

/** @param {unknown} error */
function unreachableLine(error) {
  return error?.name === "TimeoutError"
    ? "Timed out reaching the Fireworks control plane."
    : `Couldn't reach the Fireworks control plane (${error?.message ?? "network error"}).`;
}

const ACCOUNT_NEXUS_FIELD = 28;

function nexusResourceNames(message) {
  const out = [];
  for (const entry of pbDecode(message).get(1) ?? []) {
    if (!Buffer.isBuffer(entry)) continue;
    const fields = pbDecode(entry);
    const name = pbStringAt(fields, 1);
    if (name && fields.get(ACCOUNT_NEXUS_FIELD)?.[0] === 1) out.push(name);
  }
  return out;
}

/**
 * @param {string} doing
 * @param {import("../auth/grpc-web.mjs").GrpcWebResult} result
 */
function rpcFailureLine(doing, result, { ssoSignIn = false } = {}) {
  if (result.status === 16) {
    if (ssoSignIn) {
      return `Your sign-in wasn't accepted while ${doing}. Try again.`;
    }
    return `Your browser sign-in wasn't accepted while ${doing}. Try again. `
      + BROWSER_SSO_UNSUPPORTED_HINT;
  }
  // A denial that names SSO is an account that requires its own sign-in:
  // keep the server's reason and point at the SSO sign-in.
  if (result.status === GRPC_PERMISSION_DENIED && !ssoSignIn && SSO_REQUIRED_DETAIL.test(result.detail ?? "")) {
    return `Your sign-in was refused while ${doing} (${result.detail}). ${BROWSER_SSO_UNSUPPORTED_HINT}`;
  }
  return `Something went wrong ${doing}${result.detail ? ` (${result.detail})` : ` (status ${result.status})`}.`;
}
