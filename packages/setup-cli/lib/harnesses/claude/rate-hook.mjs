import { lstat, mkdir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../../cli/path.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../fireworks/models.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import { verifyFireworksApiKey } from "../../keys/verify-api-key.mjs";
import {
  readSmallRegularTextNoFollow,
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
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";
import { claudeFireworksKeyFrom } from "./env-key.mjs";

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
// Compatibility marker preserved for earlier /rate command installations.
const COMPAT_TRIAL_RATE_COMMAND_MARKER = "<!-- managed-by: nexus-claude-trial -->";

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

export function claudeRateCommandPath(settingsPath) {
  return path.join(path.dirname(path.resolve(settingsPath)), "commands", "rate.md");
}

async function inspectManagedRateCommand(settingsPath) {
  const settingsDir = path.dirname(path.resolve(settingsPath));
  const commandsDir = path.join(settingsDir, "commands");
  const target = path.join(commandsDir, "rate.md");
  try {
    const dirInfo = await lstat(commandsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { status: "unsafe-dir", settingsDir, commandsDir, target };
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing-dir", settingsDir, commandsDir, target };
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, settingsDir, commandsDir, target };
    }
    return { status: "unsafe-dir", settingsDir, commandsDir, target };
  }
  try {
    const [realSettingsDir, realCommandsDir] = await Promise.all([
      realpath(settingsDir),
      realpath(commandsDir),
    ]);
    if (realCommandsDir !== path.join(realSettingsDir, "commands")) {
      return { status: "unsafe-dir", settingsDir, commandsDir, target };
    }
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, settingsDir, commandsDir, target };
    }
    return { status: "unsafe-dir", settingsDir, commandsDir, target };
  }

  const file = await readSmallRegularTextNoFollow(target, RATE_COMMAND_MAX_BYTES);
  if (file.status === "missing") {
    return { status: "missing-file", settingsDir, commandsDir, target };
  }
  if (file.status === "unreadable") {
    return { status: "unreadable", error: file.error, settingsDir, commandsDir, target };
  }
  if (file.status !== "ok" || !file.content.includes(RATE_COMMAND_MARKER)) {
    return { status: "unmanaged", settingsDir, commandsDir, target };
  }
  return { status: "managed", content: file.content, settingsDir, commandsDir, target };
}

/**
 * True when `commands/rate.md` already exists and is not Nexus-managed, so
 * setup avoids installing a hook that would intercept the user's slash command.
 */
export async function hasUserOwnedClaudeRateCommand(settingsPath, { treatUnreadableAsOwned = true } = {}) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unmanaged") {
    return true;
  }
  if (inspected.status === "unreadable") {
    return treatUnreadableAsOwned;
  }
  if (inspected.status === "unsafe-dir") {
    // Dotfiles-linked commands/ directory: only treat as user-owned if a
    // non-managed rate.md actually exists inside it.
    const file = await readSmallRegularTextNoFollow(inspected.target, RATE_COMMAND_MAX_BYTES);
    if (file.status === "missing") return false;
    if (file.status === "unreadable") return treatUnreadableAsOwned;
    return file.status !== "ok" || !file.content.includes(RATE_COMMAND_MARKER);
  }
  return false;
}

/**
 * Write `~/.claude/commands/rate.md` for slash-command autocomplete without
 * overwriting symlinks or user-owned files.
 */
export async function installClaudeRateCommand(settingsPath) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unreadable") {
    throw inspected.error;
  }
  if (inspected.status === "unsafe-dir" || inspected.status === "unmanaged") {
    return false;
  }
  if (inspected.status === "managed" && inspected.content === RATE_COMMAND_CONTENT) {
    return false;
  }
  if (inspected.status === "missing-dir") {
    await mkdir(inspected.commandsDir, { recursive: true, mode: 0o700 });
    const afterDir = await inspectManagedRateCommand(settingsPath);
    if (afterDir.status === "unreadable") {
      throw afterDir.error;
    }
    if (afterDir.status !== "missing-file") {
      return false;
    }
  }
  await writeFileAtomic(inspected.target, RATE_COMMAND_CONTENT, { mode: 0o600 });
  return true;
}

/**
 * Remove `~/.claude/commands/rate.md` only when it is a regular Nexus-managed
 * file inside a non-symlinked `commands` directory. Throws if inspecting a
 * Nexus-managed file hits a permission error (when `requireManagedRead` is set)
 * or removing a verified managed file fails (other than `ENOENT`), so `claude off`
 * never silently strands a managed `/rate` command on an unrouted profile.
 */
export async function removeClaudeRateCommand(settingsPath, { requireManagedRead = false } = {}) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unreadable") {
    if (requireManagedRead) {
      throw inspected.error;
    }
    return false;
  }
  if (inspected.status !== "managed") {
    return false;
  }
  const [dirInfo, fileInfo] = await Promise.all([
    lstat(inspected.commandsDir).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error))),
    lstat(inspected.target).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error))),
  ]);
  if (!dirInfo || !fileInfo) {
    return false;
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory() || fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    return false;
  }
  try {
    await unlink(inspected.target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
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
 * Stateless Claude Code `UserPromptSubmit` hook handler for `/rate`.
 * Returns `null` for normal prompts and `{ decision: "block", reason }` for `/rate`.
 * Never writes to disk and never throws.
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
      || (activeSettingsPath && await hasUserOwnedClaudeRateCommand(activeSettingsPath, { treatUnreadableAsOwned: false }))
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
    return { decision: "block", reason: formatSubmitMessage(result) };
  } catch {
    return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
  }
}
