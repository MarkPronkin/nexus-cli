import process from "node:process";
import { detectSecretBackend } from "./secret-store.mjs";
import { plaintextSecretStoreAvailable } from "./plaintext-secret-store.mjs";
import { formatKeyStorageOverrideHint, isKeyStorageForcedNull } from "./storage-env.mjs";
import { accent } from "../ui/term.mjs";

/**
 * Backend-aware messages for the commands that store a Fireworks API key
 * (`login`, `configure`): they say where the key actually lives (OS keychain
 * or encrypted-file fallback).
 */

/**
 * @typedef {Awaited<ReturnType<typeof detectSecretBackend>>} SecretBackend
 */

/**
 * The refusal line when no backend can store a key. Names the file backend
 * for headless machines, since env vars are not a credential source.
 * @param {string} [error]  backend detection error, when known
 */
export function cannotStoreKeyMessage(error = "") {
  const reason = error
    ? `Cannot store the API key: ${error}`
    : "Cannot store the API key: no secret storage backend is available.";
  return `${reason}\n`
    + `On headless machines, use the file backend instead: ${formatKeyStorageOverrideHint("file")}`;
}

/**
 * Throw an actionable error if no backend can store a key. Call before
 * `setSecret` so the user sees it instead of a raw storage error.
 * @param {SecretBackend} backend
 * @param {string} [home]
 * @returns {Promise<void>}
 */
export async function assertBackendCanStore(backend, home = process.env.HOME ?? "") {
  if (backend.backend === "unavailable") {
    if (isKeyStorageForcedNull()) {
      throw new Error(cannotStoreKeyMessage(backend.error));
    }
    if (plaintextSecretStoreAvailable(home)) {
      return;
    }
    throw new Error(cannotStoreKeyMessage(backend.error));
  }
}

/**
 * One-line summary of where a key was just stored, or "" for unavailable
 * (the caller should have refused first).
 * @param {SecretBackend} backend
 * @returns {string}
 */
export function storedKeyMessage(backend) {
  if (backend.backend === "keychain") {
    // Harnesses that cannot read the keychain (Claude Code's header, Codex,
    // OpenCode, ...) keep a literal copy in their own config, so don't imply
    // the keychain is the only place the key lives.
    return (
      `Stored Fireworks API key in the OS keychain (${backend.label}). `
      + "Connected harnesses may also save it in their owner-only config files."
    );
  }
  if (backend.backend === "file") {
    const where = backend.location ?? "an encrypted file";
    if (backend.error?.includes("cross-keychain")) {
      return (
        `Stored Fireworks API key in an encrypted file at ${where} `
        + "(AES-256-GCM, 0600). Re-run `nexus update` to restore OS keychain support."
      );
    }
    return (
      `No OS keychain detected; stored Fireworks API key in an encrypted file at ${where} `
      + "(AES-256-GCM, 0600). Install gnome-keyring + secret-service on Linux, then run "
      + "`nexus update` to move it to the OS keychain."
    );
  }
  if (backend.backend === "memory") {
    return "Stored Fireworks API key in the in-memory test store.";
  }
  if (backend.backend === "plaintext") {
    const where = backend.location ?? "~/.nexus/.api-key";
    return (
      `Stored Fireworks API key in a plaintext fallback file at ${where} `
      + "(0600). Secure storage failed; run `nexus update` when keychain access is restored."
    );
  }
  return "";
}

/**
 * Detect the backend and return it with its storage summary line, for
 * commands that branch on the backend after printing the message.
 * @param {string} home
 * @returns {Promise<{ backend: SecretBackend, message: string }>}
 */
export async function keyStorageSummaryLine(home) {
  const backend = await detectSecretBackend(home);
  return { backend, message: storedKeyMessage(backend) };
}

/**
 * Short, masked preview of a key: first 3 + last 4 chars (never the whole key).
 * @param {string} key
 * @returns {string}
 */
function maskKey(key) {
  const k = key?.trim() ?? "";
  if (!k) {
    return "";
  }
  return k.length <= 8 ? "****" : `${k.slice(0, 3)}…${k.slice(-4)}`;
}

/**
 * One line stating which Fireworks credential tools will use. The stored
 * secret is the source of truth; Nexus ignores `FIREWORKS_API_KEY` in the
 * shell, so when it is set the line warns that it has no effect. Returns ""
 * only when there is no key at all.
 * @param {string} storedKey  the key that was just stored (or resolved as stored)
 * @returns {string}
 */
export function activeKeySourceNote(storedKey) {
  const envKey = process.env.FIREWORKS_API_KEY?.trim() ?? "";
  const stored = storedKey?.trim() ?? "";
  if (envKey) {
    return stored
      ? `Note: ${accent("FIREWORKS_API_KEY")} is set in your shell but Nexus ignores it; the stored key (${maskKey(stored)}) is used.`
      : `Note: ${accent("FIREWORKS_API_KEY")} is set in your shell but Nexus ignores it; run ${accent("nexus login")} to store a key.`;
  }
  if (!stored) {
    return "";
  }
  return "This key is now your source of truth: every harness resolves it from here.";
}
