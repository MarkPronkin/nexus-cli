import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { MigrationSkippedError } from "../../system/migration-skip.mjs";
import { isRetiredModelId, shortFireworksModelRef } from "../../fireworks/model-id.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { pathOverrideFlags } from "../../harness/context.mjs";
import { sanitize } from "../../ui/sanitize.mjs";
import {
  chatLanguageModelsPath,
  findFireconnectProvider,
  isVscodeRunning,
  backfillVscodeReasoningEffort,
  backfillVscodeThinking,
  isVscodeFireworksRow,
  readChatLanguageModels,
  vscodeProfilePaths,
  writeChatLanguageModels,
} from "./core.mjs";

/**
 * Flip the fireconnect-owned provider's `apiType` from `"responses"` to
 * `"chat-completions"` — the upgrade migration for installs configured when
 * direct Fireworks routing used the Responses wire. No-ops (returns `false`)
 * when there is no nexus provider, when it is already chat-completions
 * (Azure included), or when VS Code is running (its exit rewrite would
 * discard the edit). The secret store is untouched: the `apiKey` reference
 * and the `state.vscdb` row stay as they are.
 * @param {string} home
 * @param {{ vscodePath?: string, isRunning?: () => boolean }} [options]
 * @returns {Promise<boolean>} whether the file was rewritten
 */
export async function migrateVscodeResponsesApiType(home, {
  vscodePath = "",
  isRunning = isVscodeRunning,
} = {}) {
  const jsonPath = vscodePath || chatLanguageModelsPath({ home });
  const arr = await readChatLanguageModels(jsonPath);
  const provider = findFireconnectProvider(arr);
  if (!provider || provider.apiType !== "responses") {
    return false;
  }
  if (isRunning()) {
    throw new MigrationSkippedError("VS Code is running");
  }
  await writeChatLanguageModels(
    jsonPath,
    arr.map((p) => (p === provider ? { ...p, apiType: "chat-completions" } : p)),
  );
  return true;
}

/**
 * Remove FireRouter rows from the fireconnect provider's model list on
 * upgrade — VS Code has no Nexus-owned active selection, so the picker rows
 * are the whole FireRouter footprint. No-ops without a Nexus provider, when
 * no row names a FireRouter route, or while VS Code is running.
 * @param {string} home
 * @param {{ vscodePath?: string, isRunning?: () => boolean }} [options]
 * @returns {Promise<boolean>} whether the file was rewritten
 */
export async function migrateVscodeFirerouterOnUpgrade(home, {
  vscodePath = "",
  isRunning = isVscodeRunning,
} = {}) {
  if (!home) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.VSCODE)) {
    return false;
  }
  const jsonPath = vscodePath || chatLanguageModelsPath({ home });
  const arr = await readChatLanguageModels(jsonPath);
  const provider = findFireconnectProvider(arr);
  if (!provider) {
    return false;
  }
  const models = (provider.models ?? []).filter(
    (model) => !isRetiredModelId(shortFireworksModelRef(model?.id ?? "")),
  );
  if (models.length === (provider.models ?? []).length) {
    return false;
  }
  if (isRunning()) {
    throw new MigrationSkippedError("VS Code is running");
  }
  await writeChatLanguageModels(
    jsonPath,
    arr.map((p) => (p === provider ? { ...p, models } : p)),
  );
  return true;
}

/**
 * Every `chatLanguageModels.json` a VS Code upgrade migration should visit:
 * the detected default plus both standard profiles (Stable and Insiders)
 * while VS Code is connected (Fireworks or Microsoft Foundry: the provider
 * recorded for the harness says nothing about each file, and each file is
 * checked row by row), and every `--vscode-path` a past `on` recorded.
 *
 * Each profile carries the flags `nexus vscode` needs to rewrite it: none
 * for the detected default, `--vscode-path` for the other standard profile,
 * and the recorded overrides (`--data-dir` included) for a custom path.
 * @param {string} home
 * @returns {Promise<Array<{ path: string, overrides: Record<string, string> }>>}
 */
async function vscodeUpgradeProfiles(home) {
  const { harnesses } = await readGlobalConfig(home);
  const entry = harnesses[HARNESS.VSCODE];
  const detected = path.resolve(chatLanguageModelsPath({ home }));
  const profiles = new Map();
  if (entry?.enabled) {
    for (const profilePath of vscodeProfilePaths(detected, home)) {
      profiles.set(profilePath, profilePath === detected ? {} : { vscodePath: profilePath });
    }
  }
  for (const overrides of entry?.customPaths ?? []) {
    if (typeof overrides?.vscodePath !== "string" || !overrides.vscodePath) {
      continue;
    }
    const profilePath = path.resolve(overrides.vscodePath);
    // A recorded entry wins over the synthesized standard-profile one when it
    // carries more than the path (a `--data-dir`), so the hint keeps it.
    const extra = Object.keys(overrides).some((field) => field !== "vscodePath");
    if (!profiles.has(profilePath) || extra) {
      profiles.set(profilePath, { ...overrides, vscodePath: profilePath });
    }
  }
  return [...profiles].map(([profilePath, overrides]) => ({ path: profilePath, overrides }));
}

/**
 * The thinking backfill for one file. On the Nexus provider, Fireworks
 * gateway rows with no `thinking` key gain `thinking: true` (each row is
 * checked on its own `url`, so Microsoft Foundry and other rows are never
 * marked, whatever order they're in).
 *
 * Copilot only replays reasoning on Chat Completions, so a provider an older
 * Nexus left on the Responses API moves to `chat-completions` when all its
 * rows are Fireworks rows, even if they're already marked; this covers the
 * profiles {@link migrateVscodeResponsesApiType} doesn't visit. A provider
 * with a Foundry or user row beside them keeps its protocol (it's per
 * provider) and is reported in `stillResponses` instead.
 * @param {unknown[]} arr
 * @returns {{ next: unknown[] | null, stillResponses: boolean }}
 *   `next` is `null` when nothing changes
 */
export function planThinkingBackfill(arr) {
  const provider = findFireconnectProvider(arr);
  if (!provider) {
    return { next: null, stillResponses: false };
  }
  const rows = Array.isArray(provider.models) ? provider.models : [];
  const models = rows.map(backfillVscodeThinking);
  const marked = models.some((model, index) => model !== rows[index]);
  const hasFireworksRows = rows.some(isVscodeFireworksRow);
  const onResponses = provider.apiType === "responses" && hasFireworksRows;
  const moveOffResponses = onResponses && rows.every(isVscodeFireworksRow);
  if (!marked && !moveOffResponses) {
    return { next: null, stillResponses: onResponses };
  }
  return {
    next: arr.map((p) => (p === provider
      ? { ...p, ...(moveOffResponses ? { apiType: "chat-completions" } : {}), models }
      : p)),
    stillResponses: onResponses && !moveOffResponses,
  };
}

/** Largest `chatLanguageModels.json` the upgrade reads (a real one is a few KB). */
export const MAX_UPGRADE_PROFILE_BYTES = 4 * 1024 * 1024;

/**
 * Read one profile for the upgrade. A symlink is followed and its target is
 * what gets written back, so a linked profile stays linked. `null` for a
 * missing file; throws for anything that isn't a regular file (a FIFO would
 * block `open`) or is over {@link MAX_UPGRADE_PROFILE_BYTES}.
 * @param {string} jsonPath
 * @returns {Promise<{ target: string, arr: unknown[] } | null>}
 */
async function readProfileForUpgrade(jsonPath) {
  let target;
  try {
    target = await realpath(jsonPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  const info = await stat(target);
  if (!info.isFile()) {
    throw new Error("not a regular file");
  }
  if (info.size > MAX_UPGRADE_PROFILE_BYTES) {
    throw new Error("too large");
  }
  return { target, arr: await readChatLanguageModels(target) };
}

/**
 * Mark the Fireworks gateway rows Nexus wrote `thinking: true` on upgrade,
 * so VS Code Copilot sends each earlier turn's reasoning back (see
 * {@link withVscodeThinking}) without waiting for the next `nexus vscode`.
 * Applies {@link planThinkingBackfill} to every profile
 * {@link migrateVscodeProfilesOnUpgrade} visits; an explicit `thinking` value
 * and rows pointing elsewhere stay as written.
 * @param {string} home
 * @param {{ isRunning?: () => boolean }} [options]
 * @returns {Promise<false | VscodeThinkingResult>} `false` when there is
 *   nothing to do or report
 */
export function migrateVscodeThinkingOnUpgrade(home, options = {}) {
  return migrateVscodeProfilesOnUpgrade(home, planThinkingBackfill, options);
}

/**
 * The effort-tier backfill for one file: on the Nexus provider, Fireworks
 * gateway rows with no `supportsReasoningEffort` key gain the model's tiers
 * and starting tier (see {@link backfillVscodeReasoningEffort}). A row that
 * already lists tiers and rows pointing elsewhere stay as written.
 * @param {unknown[]} arr
 * @returns {{ next: unknown[] | null, stillResponses: boolean }}
 *   `next` is `null` when nothing changes
 */
export function planReasoningEffortBackfill(arr) {
  const provider = findFireconnectProvider(arr);
  const rows = Array.isArray(provider?.models) ? provider.models : [];
  const models = rows.map(backfillVscodeReasoningEffort);
  if (!models.some((model, index) => model !== rows[index])) {
    return { next: null, stillResponses: false };
  }
  return { next: arr.map((p) => (p === provider ? { ...p, models } : p)), stillResponses: false };
}

/**
 * Give the Fireworks gateway rows Nexus wrote their effort tiers on upgrade,
 * so VS Code Chat shows an Effort Level picker for them without waiting for
 * the next `nexus vscode`. Same profiles and guarantees as
 * {@link migrateVscodeThinkingOnUpgrade}.
 * @param {string} home
 * @param {{ isRunning?: () => boolean }} [options]
 * @returns {Promise<false | VscodeThinkingResult>}
 */
export function migrateVscodeReasoningEffortOnUpgrade(home, options = {}) {
  return migrateVscodeProfilesOnUpgrade(home, planReasoningEffortBackfill, options);
}

/**
 * Apply `plan` to every path {@link vscodeUpgradeProfiles} lists.
 * Each profile stands alone: one that can't be read or written is reported
 * in `failed`, one whose provider must stay on Responses in
 * `stillResponses`, and neither stops the others. Nothing is written while
 * VS Code is running (its exit rewrite would discard the edit); the
 * {@link MigrationSkippedError} then carries the same two lists, so the skip
 * note still names them. Re-running is a no-op for every profile already
 * done, so a crash between two writes heals on the next run.
 * @param {string} home
 * @param {(arr: unknown[]) => { next: unknown[] | null, stillResponses: boolean }} plan
 * @param {{ isRunning?: () => boolean }} [options]
 * @returns {Promise<false | VscodeThinkingResult>} `false` when there is
 *   nothing to do or report
 */
async function migrateVscodeProfilesOnUpgrade(home, plan, {
  isRunning = isVscodeRunning,
} = {}) {
  if (!home) {
    return false;
  }
  const profiles = await vscodeUpgradeProfiles(home);
  const paths = profiles.map((profile) => profile.path);
  // The re-run command for each profile, carried into the result and the
  // skip error so the notes can name it (see rerunHint).
  const commands = Object.fromEntries(profiles.map((profile) => [profile.path, rerunHint(profile.overrides)]));
  const pending = [];
  const failed = [];
  const stillResponses = [];
  const seen = new Set();
  // Scan first, keeping only paths: the file is re-read right before its own
  // write, so an edit made meanwhile (say `nexus auto --unset` removing a key
  // from a row's headers) is never overwritten with a stale copy.
  for (const jsonPath of paths) {
    try {
      const profile = await readProfileForUpgrade(jsonPath);
      // Two recorded paths can name one file (a link); edit it once.
      if (!profile || seen.has(profile.target)) {
        continue;
      }
      seen.add(profile.target);
      const planned = plan(profile.arr);
      if (planned.stillResponses) {
        stillResponses.push(jsonPath);
      }
      if (planned.next) {
        pending.push(jsonPath);
      }
    } catch {
      failed.push(jsonPath);
    }
  }
  if (pending.length && isRunning()) {
    throw Object.assign(new MigrationSkippedError("VS Code is running"), { pending, failed, stillResponses, commands });
  }
  let updated = 0;
  const dropResponses = (jsonPath) => {
    const index = stillResponses.indexOf(jsonPath);
    if (index >= 0) {
      stillResponses.splice(index, 1);
    }
  };
  for (const jsonPath of pending) {
    // The scan's verdict for this file is replaced by the plan made on the
    // fresh read, so a file that changed in between is reported as it is now.
    dropResponses(jsonPath);
    try {
      const profile = await readProfileForUpgrade(jsonPath);
      const planned = profile ? plan(profile.arr) : { next: null, stillResponses: false };
      if (planned.next) {
        await writeChatLanguageModels(profile.target, planned.next);
      }
      if (planned.stillResponses) {
        stillResponses.push(jsonPath);
      } else if (planned.next) {
        updated += 1;
      }
    } catch {
      failed.push(jsonPath);
    }
  }
  return updated || failed.length || stillResponses.length
    ? { updated, failed, stillResponses, commands }
    : false;
}

/**
 * @typedef {{ updated: number, failed: string[], stillResponses: string[], commands?: Record<string, string> }} VscodeThinkingResult
 *   `commands` maps each visited path to its re-run hint
 */

/** A path made safe to print: no terminal escapes, controls or line breaks. */
function printablePath(value) {
  return sanitize(value).replace(/[\t\r\n]+/g, " ");
}

/**
 * A copy-pasteable re-run command for one profile: bare `nexus vscode` for
 * the detected default (no quoting to get wrong in any shell), else the
 * profile's override flags shell-quoted by the shared helper. A path with
 * control characters or line breaks can't be shown both safely and exactly,
 * so it gets a hint without a command.
 * @param {Record<string, string>} overrides
 * @returns {string}
 */
function rerunHint(overrides) {
  const hasControl = Object.values(overrides).some((value) => /[\u0000-\u001f\u007f-\u009f]/.test(value));
  const flags = hasControl ? "" : pathOverrideFlags(overrides);
  if (hasControl || (Object.keys(overrides).length > 0 && !flags)) {
    return "run `nexus vscode --vscode-path` with that file's path";
  }
  return `run \`nexus vscode${flags ? ` ${flags}` : ""}\``;
}

/** The hint for a path the result names, falling back to `--vscode-path`. */
function hintFor(commands, profilePath) {
  return commands?.[profilePath] ?? rerunHint({ vscodePath: profilePath });
}

/** What a profile the thinking migration couldn't update is still missing. */
const THINKING_MISSING = "still drops earlier reasoning";
/** What a profile the effort migration couldn't update is still missing. */
const EFFORT_MISSING = "has no Effort Level picker for the Fireworks models";

/**
 * The per-profile lines for {@link VscodeThinkingResult}'s two lists.
 * @param {Pick<VscodeThinkingResult, "failed" | "stillResponses" | "commands">} result
 * @param {string} [missing] what VS Code Chat lacks in a profile that failed
 * @returns {string[]}
 */
function profileProblemNotes({ failed = [], stillResponses = [], commands = {} }, missing = THINKING_MISSING) {
  return [
    ...failed.map((profilePath) => `Couldn't update ${printablePath(profilePath)}, so VS Code Chat there ${missing} — fix or remove that file, then ${hintFor(commands, profilePath)}.`),
    ...stillResponses.map((profilePath) => `${printablePath(profilePath)} still uses the Responses API, where VS Code Chat doesn't send earlier reasoning back — ${hintFor(commands, profilePath)} to move it to Chat Completions.`),
  ];
}

/**
 * The upgrade note for {@link migrateVscodeThinkingOnUpgrade}'s result. The
 * success line only counts profiles that now replay reasoning; each other
 * profile gets its own line with a re-run command naming its path, so a
 * custom `--vscode-path` profile is the one `nexus vscode` rewrites.
 * @param {VscodeThinkingResult} result
 * @returns {string}
 */
export function vscodeThinkingMigrationNote(result) {
  return [
    ...(result.updated
      ? ["VS Code Chat now sends earlier reasoning back to the Fireworks models Nexus added (rows that set `thinking` keep their setting) — restart VS Code to pick it up."]
      : []),
    ...profileProblemNotes(result),
  ].join(" ");
}

/**
 * The skip note: quit VS Code, then a re-run command for each profile that
 * still needs the change (so a custom or Insiders profile names its own
 * path), plus any profile problems found before the skip.
 * @param {unknown} error the {@link MigrationSkippedError} the migration threw
 * @returns {string}
 */
export function vscodeThinkingSkippedNote(error, missing = THINKING_MISSING) {
  const { pending = [], commands = {} } = /** @type {any} */ (error) ?? {};
  const rerun = pending.length
    ? `quit VS Code, then ${[...new Set(pending.map((profilePath) => hintFor(commands, profilePath)))].join("; ")} to apply it.`
    : "quit VS Code, then run `nexus vscode` to apply it.";
  return [
    `Didn't update VS Code's Fireworks models while VS Code is open — the update continues; ${rerun}`,
    ...profileProblemNotes(/** @type {any} */ (error) ?? {}, missing),
  ].join(" ");
}

/**
 * The upgrade note for {@link migrateVscodeReasoningEffortOnUpgrade}'s result.
 * @param {VscodeThinkingResult} result
 * @returns {string}
 */
export function vscodeReasoningEffortMigrationNote(result) {
  return [
    ...(result.updated
      ? ["VS Code Chat now has an Effort Level picker for the Fireworks models Nexus added. Restart VS Code to pick it up."]
      : []),
    ...profileProblemNotes(result, EFFORT_MISSING),
  ].join(" ");
}

/**
 * The skip note for {@link migrateVscodeReasoningEffortOnUpgrade}.
 * @param {unknown} error the {@link MigrationSkippedError} the migration threw
 * @returns {string}
 */
export function vscodeReasoningEffortSkippedNote(error) {
  return vscodeThinkingSkippedNote(error, EFFORT_MISSING);
}
