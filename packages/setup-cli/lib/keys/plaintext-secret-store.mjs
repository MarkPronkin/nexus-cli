import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";

const PLAINTEXT_RELATIVE_PATH = ".nexus/.api-key";
const PLAINTEXT_READ_ONLY_MAX_BYTES = 4096;

async function readBoundedUtf8FromHandle(handle, maxBytes) {
  const info = await handle.stat();
  if (info.size > maxBytes) {
    throw new Error("Plaintext credential file is too large");
  }
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const toRead = Math.min(4096, maxBytes + 1 - total);
    const chunk = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(chunk, 0, toRead, total);
    if (bytesRead === 0) break;
    chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (total > maxBytes) {
    throw new Error("Plaintext credential file is too large");
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * @param {string} home
 * @returns {string | null}
 */
export function plaintextSecretPath(home) {
  const resolved = home?.trim() ?? "";
  return resolved ? path.join(resolved, PLAINTEXT_RELATIVE_PATH) : null;
}

/**
 * @param {string} home
 * @returns {boolean}
 */
export function plaintextSecretStoreAvailable(home) {
  return Boolean(plaintextSecretPath(home));
}

async function openPlaintextSecret(filePath, { readOnly = false } = {}) {
  ensurePrivateParent(filePath, { create: false, chmod: !readOnly });
  if (process.platform !== "win32" && !readOnly) {
    const directory = await open(path.dirname(filePath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await directory.chmod(0o700); } finally { await directory.close(); }
  }
  if (process.platform === "win32" || !constants.O_NOFOLLOW) {
    const linkInfo = await lstat(filePath);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw new Error("Unsafe plaintext credential file");
    }
  }
  const handle = await open(filePath, constants.O_RDONLY
    | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Unsafe plaintext credential file");
    if (process.platform !== "win32") {
      if (info.uid !== process.getuid()) throw new Error("Unsafe plaintext credential file");
      if (readOnly) {
        if ((info.mode & 0o077) !== 0) throw new Error("Unsafe plaintext credential file");
      } else {
        await handle.chmod(0o600);
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * @param {string} home
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Promise<string | null>}
 */
export async function readPlaintextSecret(home, { readOnly = false } = {}) {
  const filePath = plaintextSecretPath(home);
  if (!filePath) {
    return null;
  }
  try {
    const handle = await openPlaintextSecret(filePath, { readOnly });
    try {
      const content = readOnly
        ? await readBoundedUtf8FromHandle(handle, PLAINTEXT_READ_ONLY_MAX_BYTES)
        : await handle.readFile("utf8");
      return content.trim() || null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * @param {string} home
 * @param {string} value
 */
export async function writePlaintextSecret(home, value) {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    throw new Error("API key is required");
  }
  const filePath = plaintextSecretPath(home);
  if (!filePath) {
    throw new Error("HOME is not set; cannot use the plaintext secret fallback");
  }
  try {
    if (!(await lstat(filePath)).isSymbolicLink()) {
      const handle = await openPlaintextSecret(filePath);
      await handle.close();
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  ensurePrivateParent(filePath);
  await writeFileAtomic(filePath, `${trimmed}\n`, { mode: 0o600 });
}

/**
 * @param {string} home
 */
export async function deletePlaintextSecret(home) {
  const filePath = plaintextSecretPath(home);
  if (!filePath) {
    return;
  }
  try {
    ensurePrivateParent(filePath, { create: false });
    await unlink(filePath);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * @param {string} home
 * @returns {Promise<boolean>}
 */
export async function hasPlaintextSecret(home) {
  const value = await readPlaintextSecret(home);
  return Boolean(value?.trim());
}
