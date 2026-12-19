import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath } from "../config/global-config.mjs";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";
import {
  FEEDBACK_STATE_LOCK_RELATIVE_PATH,
  FEEDBACK_STATE_LOCK_RETRY_MS,
  FEEDBACK_STATE_LOCK_STALE_MS,
  FEEDBACK_STATE_LOCK_WAIT_MS,
  FEEDBACK_STATE_RELATIVE_PATH,
  applyActiveFeedbackNudge,
  applySessionRated,
  normalizeFeedbackSettings,
  normalizeFeedbackState,
} from "./feedback-mode.mjs";

const MAX_FEEDBACK_FILE_BYTES = 128 * 1024;
const MAX_LOCK_FILE_BYTES = 1024;
const LOCK_FUTURE_SKEW_MS = 60_000;

export function feedbackStatePath(home) {
  return path.join(home, FEEDBACK_STATE_RELATIVE_PATH);
}

export function feedbackStateLockPath(home) {
  return path.join(home, FEEDBACK_STATE_LOCK_RELATIVE_PATH);
}

export async function readBoundedRegularJson(
  filePath,
  maxBytes = MAX_FEEDBACK_FILE_BYTES,
  { openFn = open, lstatFn = lstat } = {},
) {
  if (!(maxBytes > 0)) return null;
  let handle;
  try {
    const noFollow = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
    if (!noFollow) {
      const linkInfo = await lstatFn(filePath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return null;
      }
    }
    const flags = fsConstants.O_RDONLY
      | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0))
      | noFollow;
    handle = await openFn(filePath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      return null;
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
      return null;
    }
    const parsed = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isLockStale(info, parsed, clockMs, staleMs) {
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = createdAt || info.mtimeMs;
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > LOCK_FUTURE_SKEW_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function releaseFeedbackLock(lockPath, token) {
  try {
    const info = await lstat(lockPath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const parsed = await readBoundedRegularJson(lockPath, MAX_LOCK_FILE_BYTES);
    if (parsed?.token !== token) return;
    await unlink(lockPath);
  } catch {
    // Best-effort cleanup if the lock was already released or stolen after staleness.
  }
}

async function tryClearStaleLock(lockPath, expectedToken, clock, staleMs) {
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
    const asideParsed = await readBoundedRegularJson(asidePath, MAX_LOCK_FILE_BYTES);
    const sameHolder = !expectedToken || asideParsed?.token === expectedToken;
    if (sameHolder && isLockStale(asideInfo, asideParsed, clock(), staleMs)) {
      await unlink(asidePath).catch(() => {});
      return true;
    }
    // Another process replaced the lock with a fresh one right before our rename: restore it.
    await link(asidePath, lockPath).catch(() => {});
    await unlink(asidePath).catch(() => {});
    return false;
  } catch {
    await unlink(asidePath).catch(() => {});
    return false;
  }
}

export async function withFeedbackStateLock(
  home,
  fn,
  {
    clock = Date.now,
    staleMs = FEEDBACK_STATE_LOCK_STALE_MS,
    waitMs = FEEDBACK_STATE_LOCK_WAIT_MS,
    retryMs = FEEDBACK_STATE_LOCK_RETRY_MS,
  } = {},
) {
  if (!home) return { ok: false, acquired: false };
  const lockPath = feedbackStateLockPath(home);
  const existing = await lstat(lockPath).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
    return { ok: false, acquired: false };
  }
  try {
    ensurePrivateParent(lockPath, { root: path.join(home, ".nexus") });
  } catch {
    return { ok: false, acquired: false };
  }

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
        return { ok: false, acquired: false };
      }
      if (error?.code !== "EEXIST") {
        return { ok: false, acquired: false };
      }
      const info = await lstat(lockPath).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isFile()) {
        return { ok: false, acquired: false };
      }
      const parsed = await readBoundedRegularJson(lockPath, MAX_LOCK_FILE_BYTES);
      if (isLockStale(info, parsed, clock(), staleMs)) {
        const cleared = await tryClearStaleLock(lockPath, typeof parsed?.token === "string" ? parsed.token : "", clock, staleMs);
        if (cleared) continue;
      }
      if (clock() >= deadline) {
        return { ok: false, acquired: false };
      }
      await sleep(retryMs);
      continue;
    }

    try {
      const value = await fn();
      return { ok: true, acquired: true, value };
    } finally {
      await releaseFeedbackLock(lockPath, token);
    }
  }
  return { ok: false, acquired: false };
}

export async function readFeedbackConfig(home) {
  if (!home) return normalizeFeedbackSettings(null);
  const raw = await readBoundedRegularJson(globalConfigPath(home), GLOBAL_CONFIG_MAX_BYTES);
  return normalizeFeedbackSettings(raw?.feedback);
}

export async function readFeedbackState(home) {
  if (!home) return normalizeFeedbackState(null);
  const raw = await readBoundedRegularJson(feedbackStatePath(home));
  return normalizeFeedbackState(raw);
}

export async function writeFeedbackState(home, state) {
  if (!home) return false;
  const target = feedbackStatePath(home);
  const existing = await lstat(target).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) return false;
  ensurePrivateParent(target, { root: path.join(home, ".nexus") });
  const payload = `${JSON.stringify(normalizeFeedbackState(state), null, 2)}\n`;
  await writeFileAtomic(target, payload, { mode: 0o600, dirMode: 0o700 });
  return true;
}

export async function updateFeedbackState(home, mutator, lockOptions) {
  if (!home || typeof mutator !== "function") return false;
  try {
    const result = await withFeedbackStateLock(
      home,
      async () => {
        const current = await readFeedbackState(home);
        const next = await mutator(current);
        if (!next) return false;
        return await writeFeedbackState(home, next);
      },
      lockOptions,
    );
    return Boolean(result.ok && result.acquired && result.value);
  } catch {
    return false;
  }
}

export async function recordClaudeActiveFeedbackNudge(
  home,
  { sessionId, now = Date.now(), cooldownMinutes, lockOptions } = {},
) {
  if (!home || !sessionId) return false;
  return updateFeedbackState(
    home,
    (current) => applyActiveFeedbackNudge(current, {
      sessionId,
      now,
      ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
    }),
    lockOptions,
  );
}

export async function recordClaudeSessionRated(
  home,
  { sessionId, grade = "", now = Date.now(), lockOptions } = {},
) {
  if (!home || !sessionId) return false;
  return updateFeedbackState(
    home,
    (current) => applySessionRated(current, { sessionId, grade, now }),
    lockOptions,
  );
}
