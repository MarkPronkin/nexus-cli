/**
 * Records of Claude Code sessions that ran while Nexus routing was on.
 *
 * Transcripts carry no marker of where a request was sent, so
 * `nexus claude usage --nexus-only` cannot classify them after the fact. The
 * Nexus status line, which runs only while routing is on, leaves one file per
 * session here, and usage keeps the transcripts whose session id has one.
 *
 * A record means "the Nexus status line ran in this session", not that every
 * request went through Nexus. Sessions that predate records, or that kept the
 * user's own status line, have none.
 *
 * Node builtins only: the status line imports this on every turn.
 */

import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Records outlive the 7-day price-heal markers they sit beside. */
export const SESSION_RECORD_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** `~/.nexus/statusline-refresh/sessions`, inside the status line's own directory. */
export function sessionRecordDir(home) {
  return path.join(home, ".nexus", "statusline-refresh", "sessions");
}

/** Path of one session's record, or "" when the id is not a session UUID. */
export function sessionRecordPath(home, sessionId) {
  const id = String(sessionId ?? "").toLowerCase();
  return home && SESSION_ID_RE.test(id) ? path.join(sessionRecordDir(home), id) : "";
}

export function isSessionRecordExpired(ageMs) {
  return ageMs > SESSION_RECORD_TTL_MS;
}

function isLiveRecord(file, now) {
  try {
    const info = lstatSync(file);
    return info.isFile() && !isSessionRecordExpired(now - info.mtimeMs);
  } catch {
    return false;
  }
}

/**
 * Whether this session has a record inside the retention window, whether or
 * not cleanup has reached an older one. Total: an unreadable store reads as
 * "no record".
 */
export function hasNexusSessionRecord(home, sessionId, now = Date.now()) {
  const file = sessionRecordPath(home, sessionId);
  return Boolean(file) && isLiveRecord(file, now);
}

/** Every session id with a record inside the retention window, lower-cased. Total: a missing store is empty. */
export function recordedNexusSessionIds(home, now = Date.now()) {
  try {
    const dir = sessionRecordDir(home);
    return new Set(readdirSync(dir).filter((name) => SESSION_ID_RE.test(name) && isLiveRecord(path.join(dir, name), now)));
  } catch {
    return new Set();
  }
}

/**
 * Keep every id by default; with `nexusOnly`, keep the recorded ones in their
 * original order.
 *
 * @param {string[]} sessionIds
 * @param {Set<string>} recorded lower-cased ids
 * @param {boolean} nexusOnly
 */
export function filterNexusSessions(sessionIds, recorded, nexusOnly) {
  return nexusOnly ? sessionIds.filter((id) => recorded.has(String(id).toLowerCase())) : sessionIds;
}
