import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../../cli/path.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../fireworks/models.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import { isWindowsUncPath } from "../../io/safe-read.mjs";
import { verifyFireworksApiKey } from "../../keys/verify-api-key.mjs";
import {
  readStoredRateKeyReadOnly,
  resolveRateAccountId,
  resolveStoredRateKeyOutcome,
  UNREAD_KEY_MESSAGE,
} from "../../ratings/hook-auth.mjs";
import {
  DEFAULT_RATE_TIMEOUT_MS,
  formatSubmitMessage,
  INVALID_GATEWAY_MESSAGE,
  MAX_REASON_BYTES,
  normalizeRateReason,
  normalizeSignalsGatewayUrl,
  parseRatePrompt,
  SESSION_ID_RE,
  submitRatingSignal,
  USAGE_MESSAGE,
} from "../../ratings/rate-core.mjs";
import { readFeedbackConfig, recordClaudeSessionRated } from "../../ratings/feedback-store.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";
import { claudeFireworksKeyFrom } from "./env-key.mjs";
import {
  claudeCommandBaseDir,
  claudeCommandPath,
  hasUserOwnedClaudeCommandInDir,
  installManagedClaudeCommand,
  installManagedClaudeCommandWithStatus,
  isClaudeDirName,
  isUserClaudeConfigDir,
  removeManagedClaudeCommand,
  removeManagedClaudeCommandInDir,
  removeManagedClaudeCommandInDirWithStatus,
} from "./managed-command.mjs";

export {
  DEFAULT_RATE_TIMEOUT_MS,
  MAX_REASON_BYTES,
  normalizeRateReason,
  normalizeSignalsGatewayUrl,
  parseRatePrompt,
  submitRatingSignal,
};

const RATE_HOOK_MARKER = "bin/claude-rate-hook.mjs";
export const RATE_COMMAND_MARKER = "<!-- nexus-managed: rate-command -->";
// Compatibility marker preserved in RATE_COMMAND_CONTENT for earlier /rate installers.
const COMPAT_TRIAL_RATE_COMMAND_MARKER = "<!-- managed-by: nexus-claude-trial -->";

export const RATE_COMMAND_FILE = "rate.md";
const RATE_COMMAND_MAX_BYTES = 16 * 1024;
const EXTERNAL_RATE_HOOK_RE = /(?:^|[/\\'"\s])(?:claude-)?rate(?:-reason)?-hook\.m?js(?=$|['"\s])/i;

export const RATE_COMMAND_CONTENT = [
  "---",
  "description: Rate the current session (good or bad, optional reason; handled locally)",
  "argument-hint: good|bad [optional reason]",
  "---",
  RATE_COMMAND_MARKER,
  COMPAT_TRIAL_RATE_COMMAND_MARKER,
  "Record a session rating using `/rate good [reason]` or `/rate bad [reason]`.",
  "Do not include secrets, PII, or proprietary code in optional reasons.",
  "",
].join("\n");

function rateHookScript() {
  return preferDataDirPath(fileURLToPath(new URL("../../../bin/claude-rate-hook.mjs", import.meta.url)));
}

export function claudeRateHookCommand({ settingsPath = "" } = {}) {
  const base = `${shellQuote(stableNodeExec(process.execPath))} ${shellQuote(rateHookScript())}`;
  return settingsPath ? `${base} --settings-path ${shellQuote(path.resolve(settingsPath))}` : base;
}

function isNexusRateHookCommand(hook) {
  return typeof hook?.command === "string"
    && hook.command.replaceAll("\\", "/").includes(RATE_HOOK_MARKER);
}

function isNexusRateHookEntry(entry) {
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
    return false;
  }
  return entry.hooks.some(isNexusRateHookCommand);
}

export function hasNexusRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some(isNexusRateHookEntry);
}

function hasExternalRateHook(entries) {
  return entries.some((entry) => (
    Array.isArray(entry?.hooks)
    && entry.hooks.some((hook) => (
      !isNexusRateHookCommand(hook)
      && typeof hook?.command === "string"
      && EXTERNAL_RATE_HOOK_RE.test(hook.command)
    ))
  ));
}

/**
 * Add or refresh the Nexus-managed UserPromptSubmit `/rate` hook while
 * preserving sibling user hooks and skipping when another rate hook or
 * user-owned `/rate` command exists.
 * @param {Record<string, unknown>} settings
 * @param {{ command?: string, skipIfExternal?: boolean }} [opts]
 */
export function withClaudeRateHook(
  settings,
  { command = claudeRateHookCommand(), skipIfExternal = false } = {},
) {
  const rawHooks = settings?.hooks;
  if (rawHooks !== undefined && (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks))) {
    return settings;
  }
  const existing = rawHooks?.UserPromptSubmit;
  if (existing !== undefined && !Array.isArray(existing)) {
    return settings;
  }
  const entries = existing ?? [];
  const hasManaged = entries.some(isNexusRateHookEntry);
  if (skipIfExternal || hasExternalRateHook(entries)) {
    return hasManaged ? stripClaudeRateHook(settings).settings : settings;
  }

  const managedHook = { type: "command", command, timeout: 5 };
  const nextEntries = [];
  let placed = false;
  let changed = false;
  for (const entry of entries) {
    if (!isNexusRateHookEntry(entry)) {
      nextEntries.push(entry);
      continue;
    }
    const nextHooks = [];
    let entryChanged = false;
    for (const hook of entry.hooks) {
      if (!isNexusRateHookCommand(hook)) {
        nextHooks.push(hook);
        continue;
      }
      if (placed) {
        entryChanged = true;
        continue;
      }
      placed = true;
      const same = hook.type === "command"
        && hook.command === command
        && hook.timeout === 5
        && Object.keys(hook).length === 3;
      if (same) {
        nextHooks.push(hook);
      } else {
        nextHooks.push(managedHook);
        entryChanged = true;
      }
    }
    if (entryChanged) {
      changed = true;
      if (nextHooks.length > 0) {
        nextEntries.push({ ...entry, hooks: nextHooks });
      }
    } else {
      nextEntries.push(entry);
    }
  }
  if (!placed) {
    nextEntries.push({ hooks: [managedHook] });
    changed = true;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    hooks: {
      ...(rawHooks ?? {}),
      UserPromptSubmit: nextEntries,
    },
  };
}

/**
 * Remove only Nexus-managed `/rate` hook commands, preserving sibling user
 * hooks and group metadata.
 * @param {Record<string, unknown>} settings
 * @returns {{ settings: Record<string, unknown>, changed: boolean }}
 */
export function stripClaudeRateHook(settings) {
  const rawHooks = settings?.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) {
    return { settings, changed: false };
  }
  const entries = rawHooks.UserPromptSubmit;
  if (!Array.isArray(entries) || !entries.some(isNexusRateHookEntry)) {
    return { settings, changed: false };
  }
  const remaining = [];
  for (const entry of entries) {
    if (!isNexusRateHookEntry(entry)) {
      remaining.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter((hook) => !isNexusRateHookCommand(hook));
    if (keptHooks.length > 0) {
      remaining.push({ ...entry, hooks: keptHooks });
    }
  }
  const nextHooks = { ...rawHooks };
  if (remaining.length > 0) {
    nextHooks.UserPromptSubmit = remaining;
  } else {
    delete nextHooks.UserPromptSubmit;
  }
  const next = { ...settings };
  if (Object.keys(nextHooks).length > 0) {
    next.hooks = nextHooks;
  } else {
    delete next.hooks;
  }
  return { settings: next, changed: true };
}

export function claudeRateCommandPath(settingsPath, opts) {
  return claudeCommandPath(settingsPath, RATE_COMMAND_FILE, opts);
}

/**
 * Legacy pre-extraction `/rate` command base dir beside a custom `--settings-path`
 * outside `.claude`, or `""` when it matches the current command base dir.
 */
export function legacyClaudeRateCommandBaseDir(settingsPath, { home = "", env = process.env } = {}) {
  if (!settingsPath || isWindowsUncPath(settingsPath)) return "";
  const resolvedSettings = path.resolve(settingsPath);
  if (isWindowsUncPath(resolvedSettings)) return "";
  const settingsDir = path.dirname(resolvedSettings);
  if (isWindowsUncPath(settingsDir) || isClaudeDirName(path.basename(settingsDir))) {
    return "";
  }
  const currentBase = claudeCommandBaseDir(settingsPath, { home, env });
  const currentDir = currentBase ? path.resolve(currentBase) : "";
  return settingsDir === currentDir ? "" : settingsDir;
}

/**
 * True when `commands/rate.md` already exists and is not Nexus-managed, so
 * setup avoids installing a hook that would intercept the user's slash command.
 */
export async function hasUserOwnedClaudeRateCommand(
  settingsPath,
  { treatUnreadableAsOwned = true, home = "", env = process.env } = {},
) {
  if (!settingsPath || isWindowsUncPath(settingsPath)) return false;
  const opts = {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    treatUnreadableAsOwned,
  };
  const primaryDir = claudeCommandBaseDir(settingsPath, { home, env });
  if (primaryDir && await hasUserOwnedClaudeCommandInDir(primaryDir, {
    ...opts,
    allowSettingsDirSymlink: isUserClaudeConfigDir(primaryDir, { home, env }),
  })) {
    return true;
  }
  const legacyDir = legacyClaudeRateCommandBaseDir(settingsPath, { home, env });
  return Boolean(legacyDir && await hasUserOwnedClaudeCommandInDir(legacyDir, opts));
}

/**
 * Write `~/.claude/commands/rate.md` for slash-command autocomplete without
 * overwriting symlinks or user-owned files, returning whether the file changed
 * and whether it is Nexus-managed afterward.
 */
export async function installClaudeRateCommandWithStatus(
  settingsPath,
  { home = "", env = process.env } = {},
) {
  return installManagedClaudeCommandWithStatus(settingsPath, {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    content: RATE_COMMAND_CONTENT,
    home,
    env,
  });
}

/**
 * Write `~/.claude/commands/rate.md` for slash-command autocomplete without
 * overwriting symlinks or user-owned files.
 */
export async function installClaudeRateCommand(
  settingsPath,
  { home = "", env = process.env } = {},
) {
  return installManagedClaudeCommand(settingsPath, {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    content: RATE_COMMAND_CONTENT,
    home,
    env,
  });
}

export async function removeClaudeRateCommandInDirWithStatus(
  settingsDir,
  { requireManagedRead = false, allowSettingsDirSymlink = false } = {},
) {
  return removeManagedClaudeCommandInDirWithStatus(settingsDir, {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    requireManagedRead,
    allowSettingsDirSymlink,
  });
}

export async function removeClaudeRateCommandInDir(
  settingsDir,
  { requireManagedRead = false, allowSettingsDirSymlink = false } = {},
) {
  return removeManagedClaudeCommandInDir(settingsDir, {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    requireManagedRead,
    allowSettingsDirSymlink,
  });
}

/**
 * Remove `~/.claude/commands/rate.md` only when it is a regular Nexus-managed
 * file inside a non-symlinked `commands` directory. Throws if inspecting a
 * Nexus-managed file hits a permission error (when `requireManagedRead` is set)
 * or removing a verified managed file fails (other than `ENOENT`), so `claude off`
 * never silently strands a managed `/rate` command on an unrouted profile.
 */
export async function removeClaudeRateCommand(
  settingsPath,
  { requireManagedRead = false, home = "", env = process.env } = {},
) {
  if (!settingsPath) return false;
  const removedPrimary = await removeManagedClaudeCommand(settingsPath, {
    fileName: RATE_COMMAND_FILE,
    markers: RATE_COMMAND_MARKER,
    maxBytes: RATE_COMMAND_MAX_BYTES,
    requireManagedRead,
    home,
    env,
  });
  const legacyDir = legacyClaudeRateCommandBaseDir(settingsPath, { home, env });
  if (!legacyDir) {
    return removedPrimary;
  }
  const removedLegacy = await removeClaudeRateCommandInDir(legacyDir, {
    requireManagedRead: requireManagedRead && !removedPrimary,
  });
  return removedPrimary || removedLegacy;
}

const MAX_SETTINGS_READ_BYTES = 512 * 1024;

async function readActiveClaudeSettings(home, settingsPath = "") {
  const activeSettingsPath = settingsPath || (home ? path.join(home, ".claude", "settings.json") : "");
  if (!activeSettingsPath) {
    return null;
  }
  const info = await stat(activeSettingsPath).catch(() => null);
  if (!info?.isFile() || info.size > MAX_SETTINGS_READ_BYTES) {
    return null;
  }
  const parsed = await readJsonIfExists(activeSettingsPath).catch(() => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

async function resolveRateApiKey(
  home,
  {
    env = process.env,
    settingsPath = "",
    activeSettings,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  } = {},
) {
  // Active session environment wins (covers `claude --settings` overrides).
  const envKey = claudeFireworksKeyFrom({ env });
  if (envKey) {
    return { ok: true, apiKey: envKey };
  }
  const settings = activeSettings !== undefined
    ? activeSettings
    : await readActiveClaudeSettings(home, settingsPath);
  const activeKey = claudeFireworksKeyFrom({ env: settings?.env });
  if (activeKey) {
    return { ok: true, apiKey: activeKey };
  }
  return resolveStoredRateKeyOutcome(home, { resolveStoredKey, timeoutMs });
}

/**
 * Claude Code `UserPromptSubmit` hook handler for `/rate`.
 * Returns `null` for normal prompts and `{ decision: "block", reason }` for `/rate`.
 * Never throws; writes only `feedback-state.json` after a successful rating when
 * opt-in feedback mode is enabled (skipped when `NEXUS_TEST=1`).
 */
export async function executeClaudeRateHook(
  payload,
  {
    home = "",
    settingsPath = "",
    env = process.env,
    fetchFn = fetch,
    verifyKey = verifyFireworksApiKey,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  } = {},
) {
  try {
    if (env?.NEXUS_RATINGS === "0") {
      return null;
    }
    const parsed = parseRatePrompt(payload?.prompt);
    if (!parsed) {
      return null;
    }
    const activeSettingsPath = settingsPath || (home ? path.join(home, ".claude", "settings.json") : "");
    const activeSettings = await readActiveClaudeSettings(home, settingsPath);
    const promptHooks = activeSettings?.hooks?.UserPromptSubmit;
    if (
      (Array.isArray(promptHooks) && hasExternalRateHook(promptHooks))
      || (activeSettingsPath && await hasUserOwnedClaudeRateCommand(activeSettingsPath, { treatUnreadableAsOwned: false, home, env }))
    ) {
      return null;
    }
    if (!parsed.ok) {
      return { decision: "block", reason: USAGE_MESSAGE };
    }
    const sessionId = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
    if (!SESSION_ID_RE.test(sessionId)) {
      return { decision: "block", reason: "Could not record rating: missing session id." };
    }
    const gatewayUrl = normalizeSignalsGatewayUrl(
      env?.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL,
      { allowLoopback: fetchFn !== fetch },
    );
    if (!gatewayUrl) {
      return { decision: "block", reason: INVALID_GATEWAY_MESSAGE };
    }
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const keyResult = await resolveRateApiKey(home, {
      env,
      settingsPath,
      activeSettings,
      resolveStoredKey,
      timeoutMs: deadline - Date.now(),
    });
    if (!keyResult.ok) {
      return {
        decision: "block",
        reason: keyResult.reason === "timeout"
          ? "Could not send rating right now — please try /rate again."
          : keyResult.reason === "unread"
            ? UNREAD_KEY_MESSAGE
            : "Could not record rating: no Fireworks API key found — run `nexus login`.",
      };
    }
    const verifyBudget = deadline - Date.now();
    if (verifyBudget <= 0) {
      return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
    }
    const account = await resolveRateAccountId(home, keyResult.apiKey, {
      gatewayUrl,
      timeoutMs: Math.min(1_200, verifyBudget),
      fetchFn,
      verifyKey,
      env,
    });
    if (!account.ok) {
      const msg = account.reason === "rejected"
        ? "Could not record rating: Fireworks API key was rejected — run `nexus login`."
        : "Could not verify your Fireworks account right now — please try /rate again.";
      return { decision: "block", reason: msg };
    }
    const submitBudget = deadline - Date.now();
    if (submitBudget <= 0) {
      return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
    }
    const result = await submitRatingSignal({
      apiKey: keyResult.apiKey,
      accountId: account.accountId,
      sessionId,
      grade: parsed.grade,
      reason: parsed.reason,
      gatewayUrl,
      timeoutMs: submitBudget,
      fetchFn,
      env,
    });
    let feedbackStateWarning = "";
    if (result.ok && home && env?.NEXUS_TEST !== "1") {
      const feedback = await readFeedbackConfig(home).catch(() => null);
      if (feedback?.enabled) {
        const persisted = await recordClaudeSessionRated(home, { sessionId, grade: parsed.grade })
          .catch(() => false);
        if (!persisted) {
          feedbackStateWarning = " Warning: could not update local feedback state.";
        }
      }
    }
    return { decision: "block", reason: `${formatSubmitMessage(result)}${feedbackStateWarning}` };
  } catch {
    return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
  }
}
