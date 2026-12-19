import process from "node:process";

import {
  claudeCommandPath,
  installManagedClaudeCommand,
  installManagedClaudeCommandWithStatus,
  removeManagedClaudeCommand,
  removeManagedClaudeCommandInDir,
  removeManagedClaudeCommandInDirWithStatus,
} from "./managed-command.mjs";

export const RETRY_COMMAND_FILE = "retry.md";
export const RETRY_COMMAND_MARKER = "# nexus-managed: retry-command";

export const RETRY_COMMAND_CONTENT = [
  "---",
  RETRY_COMMAND_MARKER,
  "description: Redo the last response carefully",
  "argument-hint: [optional guidance]",
  "---",
  "Re-examine my previous request and your last response, fix any mistakes or gaps, and redo the task carefully. $ARGUMENTS",
  "",
].join("\n");

export function claudeRetryCommandPath(settingsPath, opts) {
  return claudeCommandPath(settingsPath, RETRY_COMMAND_FILE, opts);
}

/**
 * Write `~/.claude/commands/retry.md` without overwriting symlinks or
 * user-owned files, returning whether the file changed and whether it is
 * Nexus-managed afterward.
 */
export async function installClaudeRetryCommandWithStatus(
  settingsPath,
  { home = "", env = process.env } = {},
) {
  return installManagedClaudeCommandWithStatus(settingsPath, {
    fileName: RETRY_COMMAND_FILE,
    markers: RETRY_COMMAND_MARKER,
    content: RETRY_COMMAND_CONTENT,
    home,
    env,
  });
}

/**
 * Write `~/.claude/commands/retry.md` without overwriting symlinks or
 * user-owned files.
 */
export async function installClaudeRetryCommand(
  settingsPath,
  { home = "", env = process.env } = {},
) {
  return installManagedClaudeCommand(settingsPath, {
    fileName: RETRY_COMMAND_FILE,
    markers: RETRY_COMMAND_MARKER,
    content: RETRY_COMMAND_CONTENT,
    home,
    env,
  });
}

export async function removeClaudeRetryCommandInDirWithStatus(
  settingsDir,
  { requireManagedRead = false, allowSettingsDirSymlink = false } = {},
) {
  return removeManagedClaudeCommandInDirWithStatus(settingsDir, {
    fileName: RETRY_COMMAND_FILE,
    markers: RETRY_COMMAND_MARKER,
    requireManagedRead,
    allowSettingsDirSymlink,
  });
}

export async function removeClaudeRetryCommandInDir(
  settingsDir,
  { requireManagedRead = false, allowSettingsDirSymlink = false } = {},
) {
  return removeManagedClaudeCommandInDir(settingsDir, {
    fileName: RETRY_COMMAND_FILE,
    markers: RETRY_COMMAND_MARKER,
    requireManagedRead,
    allowSettingsDirSymlink,
  });
}

/**
 * Remove `~/.claude/commands/retry.md` only when it is a regular Nexus-managed
 * file inside a non-symlinked `commands` directory.
 */
export async function removeClaudeRetryCommand(
  settingsPath,
  { requireManagedRead = false, home = "", env = process.env } = {},
) {
  return removeManagedClaudeCommand(settingsPath, {
    fileName: RETRY_COMMAND_FILE,
    markers: RETRY_COMMAND_MARKER,
    requireManagedRead,
    home,
    env,
  });
}
