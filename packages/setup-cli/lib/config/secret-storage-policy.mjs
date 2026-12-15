import process from "node:process";
import { isRemoteContext } from "./remote-context.mjs";
import { readKeyStorageOverride } from "../keys/storage-env.mjs";

/**
 * Secret-storage policy for remote / SSH / WSL sessions. Keys, harness, and
 * environment detection consult it instead of re-deriving the checks.
 */

/**
 * On Linux SSH/WSL, prefer encrypted-file storage over libsecret: Secret
 * Service is often detected (secret-tool installed) but unusable without an
 * unlocked session keyring. A desktop session uses the file too once it holds
 * a key (`fileKeyPresent`), so both sessions on one machine share one copy.
 * @param {{ fileKeyPresent?: boolean }} [opts]
 * @returns {boolean}
 */
export function shouldPreferFileBackendOnLinux({ fileKeyPresent = false } = {}) {
  if (process.platform !== "linux") {
    return false;
  }
  if (readKeyStorageOverride()) {
    return false;
  }
  return isRemoteContext() || fileKeyPresent;
}

/**
 * `detectSecretStorage()` detail when remote context picks the file backend.
 * @returns {string | undefined}
 */
export function remoteSecretStorageDetail() {
  if (!shouldPreferFileBackendOnLinux()) {
    return undefined;
  }
  return "SSH/remote session — using encrypted-file storage instead of the OS keychain";
}
