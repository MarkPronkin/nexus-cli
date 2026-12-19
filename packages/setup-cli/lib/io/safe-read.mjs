import { Buffer } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const DEFAULT_SMALL_JSON_MAX_BYTES = 512 * 1024;
export const WINDOWS_LOCAL_DEVICE_DRIVE_RE = /^[\\/]{2}[.?][\\/][A-Za-z]:(?:[\\/]|$)/;

/**
 * True when `value` is a Windows UNC / network share path (excluding local
 * extended-length / device drive paths such as `\\?\C:\...` and `\\.\C:\...`).
 * Always returns `false` off Windows.
 */
export function isWindowsUncPath(value, platform = process.platform) {
  if (platform !== "win32" || typeof value !== "string") return false;
  const trimmed = value.trimStart();
  if (!/^[\\/]{2}/.test(trimmed)) return false;
  return !WINDOWS_LOCAL_DEVICE_DRIVE_RE.test(trimmed);
}

/**
 * Read a small UTF-8 regular file without blocking on non-regular files such
 * as FIFOs. Rejects symlinks by default unless `followSymlinks` is enabled.
 */
export async function readSmallRegularTextNoFollow(
  filePath,
  maxBytes,
  { requireOwnerUid = false, requireOwnerOnlyMode = false, followSymlinks = false } = {},
) {
  if (!filePath || isWindowsUncPath(filePath)) {
    return { status: "unmanaged", reason: "unc-path" };
  }
  let handle;
  try {
    if (!followSymlinks && !fsConstants.O_NOFOLLOW) {
      const linkInfo = await lstat(filePath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return { status: "unmanaged" };
      }
    }
    let openPath = filePath;
    if (followSymlinks && process.platform === "win32") {
      let current = filePath;
      for (let depth = 0; ; depth += 1) {
        const linkInfo = await lstat(current);
        if (!linkInfo.isSymbolicLink()) break;
        if (depth >= 40) {
          return { status: "unmanaged" };
        }
        const target = await readlink(current);
        const next = path.resolve(path.dirname(current), target);
        if (isWindowsUncPath(target) || isWindowsUncPath(next)) {
          return { status: "unmanaged", reason: "unc-path" };
        }
        current = next;
      }
      openPath = current;
    }
    handle = await open(
      openPath,
      fsConstants.O_RDONLY
        | (fsConstants.O_NONBLOCK ?? 0)
        | (followSymlinks ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
    );
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      return { status: "unmanaged" };
    }
    if (requireOwnerUid && process.platform !== "win32" && typeof process.getuid === "function" && Number(info.uid) !== process.getuid()) {
      return { status: "unmanaged" };
    }
    const mode = Number(info.mode);
    if (requireOwnerOnlyMode && process.platform !== "win32" && (mode & 0o077) !== 0) {
      return { status: "unmanaged", reason: "unsafe-mode" };
    }
    if (info.size > BigInt(maxBytes)) {
      return { status: "unmanaged", reason: "too-large" };
    }
    const chunks = [];
    let length = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (length <= maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - length);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, length);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      length += bytesRead;
    }
    if (length > maxBytes) {
      return { status: "unmanaged", reason: "too-large" };
    }
    return {
      status: "ok",
      content: Buffer.concat(chunks, length).toString("utf8"),
      mode: mode & 0o777,
      gid: Number(info.gid),
      dev: info.dev,
      ino: info.ino,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing" };
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error };
    }
    return { status: "unmanaged", error };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Read and parse a small regular JSON object file without blocking on FIFOs /
 * special files. Rejects symlinks by default unless `followSymlinks` is
 * enabled. Returns `{}` on `ENOENT`.
 */
export async function readSmallRegularJsonIfExists(
  filePath,
  maxBytesOrOptions = DEFAULT_SMALL_JSON_MAX_BYTES,
  options = {},
) {
  const isOptionsObj = maxBytesOrOptions !== null && typeof maxBytesOrOptions === "object";
  const resolvedOptions = isOptionsObj ? maxBytesOrOptions : options;
  const maxBytes = isOptionsObj
    ? (resolvedOptions.maxBytes ?? DEFAULT_SMALL_JSON_MAX_BYTES)
    : (maxBytesOrOptions ?? DEFAULT_SMALL_JSON_MAX_BYTES);
  const {
    followSymlinks = false,
    requireOwnerUid = false,
    requireOwnerOnlyMode = false,
  } = resolvedOptions;
  const file = await readSmallRegularTextNoFollow(filePath, maxBytes, {
    followSymlinks,
    requireOwnerUid,
    requireOwnerOnlyMode,
  });
  if (file.status === "missing") {
    return {};
  }
  if (file.status === "unreadable") {
    throw file.error;
  }
  if (file.status !== "ok") {
    const reason = file.reason === "too-large"
      ? `exceeds maximum size of ${maxBytes} bytes`
      : file.reason === "unc-path"
        ? "is a Windows UNC path"
        : "is not a regular file";
    throw new Error(`${filePath} ${reason}`, file.error ? { cause: file.error } : undefined);
  }
  try {
    const parsed = JSON.parse(file.content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${filePath} is not a JSON object`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${filePath} is not valid JSON`, { cause: error });
    }
    throw error;
  }
}
