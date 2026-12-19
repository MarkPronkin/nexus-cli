import path from "node:path";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import {
  ANTHROPIC_API_KEY_ENV_REF,
  isEnabledFireworksHarness,
  OPENAI_API_KEY_ENV_REF,
  providerKeyFingerprint,
  readGlobalConfig,
  updateGlobalConfig,
  writeGlobalConfig,
} from "../config/global-config.mjs";
import { savedAutoProviderKeys } from "../config/auto-providers.mjs";
import {
  ANTHROPIC_BYOK_HEADER,
  isAnthropicShapedKey,
  isOpenAIShapedKey,
  OPENAI_BYOK_HEADER,
} from "../firerouter/core.mjs";
import { supportsAnthropicApiKeyFlag, supportsOpenaiApiKeyFlag } from "../firerouter/flag.mjs";
import { HARNESS } from "../harness/id.mjs";
import { listHarnesses } from "../harness/registry.mjs";
import { userSettingsPath } from "../harnesses/claude/core.mjs";
import { readJsonIfExists } from "../io/json.mjs";
import { removeSavedProviderKeysFromHarnesses } from "./sync.mjs";
import { accent, check } from "../ui/term.mjs";
import { readSecret } from "../ui/read-secret.mjs";
import { PROVIDER_KEYS_DOCS_URL } from "../cli/messages.mjs";
import { shellQuote } from "../cli/path.mjs";

/**
 * The Anthropic and OpenAI keys `nexus auto` saves for Nexus Auto, in
 * ~/.nexus/config.json. A saved key fills in only for a provider the harness
 * has no credentials for: `ownSignIn` is the harness whose own sign-in
 * covers that provider (Claude Code's login for Anthropic, Codex's sign-in
 * for OpenAI), so it never gets that provider's saved key.
 */
export const AUTO_PROVIDER_KEYS = Object.freeze({
  anthropic: {
    label: "Anthropic",
    flag: "--anthropic-api-key",
    configField: "anthropicApiKey",
    envRef: ANTHROPIC_API_KEY_ENV_REF,
    envVar: "ANTHROPIC_API_KEY",
    header: ANTHROPIC_BYOK_HEADER,
    shaped: isAnthropicShapedKey,
    shapeHint: "an Anthropic API key (sk-ant-...)",
    ownSignIn: HARNESS.CLAUDE,
    reaches: (harness) => harness.id === HARNESS.CLAUDE_DESKTOP
      || harness.id === HARNESS.CODEX
      || supportsAnthropicApiKeyFlag(harness.firerouter),
  },
  openai: {
    label: "OpenAI",
    flag: "--openai-api-key",
    configField: "openaiApiKey",
    envRef: OPENAI_API_KEY_ENV_REF,
    envVar: "OPENAI_API_KEY",
    header: OPENAI_BYOK_HEADER,
    shaped: isOpenAIShapedKey,
    shapeHint: "an OpenAI API key (sk-..., not sk-ant-...)",
    ownSignIn: HARNESS.CODEX,
    reaches: (harness) => harness.id === HARNESS.CLAUDE_DESKTOP || supportsOpenaiApiKeyFlag(harness.firerouter),
  },
});

/** @typedef {keyof typeof AUTO_PROVIDER_KEYS} AutoKeyProvider */

function listLabels(labels) {
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0];
}

/**
 * Which harnesses send a saved key, which one covers that provider with its
 * own sign-in, and which cannot carry a local key. Harnesses that cannot
 * carry one are still covered by a Provider Key on the account: Provider
 * Keys are harness-agnostic and apply server-side to every harness.
 * @param {AutoKeyProvider} provider
 */
export function autoProviderKeyReach(provider) {
  const { reaches, ownSignIn } = AUTO_PROVIDER_KEYS[provider];
  const harnesses = listHarnesses();
  return {
    sends: harnesses.filter((harness) => harness.id !== ownSignIn && reaches(harness)),
    ownSignIn: harnesses.find(({ id }) => id === ownSignIn) ?? null,
    cannotCarryLocalKey: harnesses.filter((harness) => harness.id !== ownSignIn && !reaches(harness)),
  };
}

/** @param {AutoKeyProvider} provider */
export function printAutoProviderKeyReach(provider) {
  const { sends, ownSignIn, cannotCarryLocalKey } = autoProviderKeyReach(provider);
  const labels = (list) => list.map(({ label }) => label).join(", ");
  console.log(`  Nexus Auto sends it from ${labels(sends)}.`);
  if (ownSignIn) {
    console.log(`  ${ownSignIn.label} uses its own sign-in for these turns, so Nexus doesn't send it there.`);
  }
  if (cannotCarryLocalKey.length) {
    console.log(`  A Provider Key on your Fireworks account covers every harness, including ${labels(cannotCarryLocalKey)} (${PROVIDER_KEYS_DOCS_URL}).`);
  }
}

/**
 * Validate and save provider keys from `--anthropic-api-key` /
 * `--openai-api-key`. Throws before writing anything when a key has the
 * wrong shape.
 * @param {string} home
 * @param {Partial<Record<AutoKeyProvider, string>>} keys
 * @returns {Promise<AutoKeyProvider[]>} providers saved
 */
export async function saveAutoProviderKeys(home, keys) {
  /** @type {Record<string, string>} */
  const update = {};
  const saved = [];
  for (const [provider, value] of Object.entries(keys)) {
    const key = value?.trim() ?? "";
    if (!key) continue;
    const { flag, configField, shaped, shapeHint } = AUTO_PROVIDER_KEYS[/** @type {AutoKeyProvider} */ (provider)];
    if (!shaped(key)) {
      throw new Error(`${flag} must be ${shapeHint}.`);
    }
    update[configField] = key;
    saved.push(/** @type {AutoKeyProvider} */ (provider));
  }
  if (saved.length) {
    await writeGlobalConfig(home, update);
  }
  return saved;
}

/**
 * Which providers have a key saved for Nexus Auto (never the key itself).
 * @param {object} config global config
 */
export function savedAutoProviderKeyStatus(config) {
  const { anthropicKey, openaiKey } = savedAutoProviderKeys(config);
  return { anthropic: Boolean(anthropicKey), openai: Boolean(openaiKey) };
}

async function claudeSignsInWithAnthropicKey(home, harnesses) {
  if (!isEnabledFireworksHarness(harnesses, HARNESS.CLAUDE)) {
    return false;
  }
  const settings = await readJsonIfExists(userSettingsPath(home)).catch(() => ({}));
  return isAnthropicShapedKey(settings?.env?.ANTHROPIC_API_KEY ?? "");
}

/**
 * Prompt for a provider key given as a bare flag (`nexus auto
 * --anthropic-api-key` with no value), so the key never lands in shell
 * history or the process list. Non-TTY callers keep the old error.
 * @param {"anthropic"|"openai"} provider
 * @param {{ isTTY?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function promptForProviderKey(provider, { isTTY = process.stdin.isTTY } = {}) {
  const { flag, label } = AUTO_PROVIDER_KEYS[provider];
  if (!isTTY) {
    throw new Error(`${flag} requires a value`);
  }
  return (await readSecret(`Paste your ${label} API key: `)).trim();
}

/**
 * The `nexus auto --unset` command to rerun, with `--home` when it isn't
 * the shell's home.
 * @param {string} home
 * @param {AutoKeyProvider[]} providers
 * @param {string} [platform]
 */
export function autoUnsetRetryCommand(home, providers, platform = process.platform) {
  const flags = providers.map((provider) => `--unset ${AUTO_PROVIDER_KEYS[provider].flag.slice(2)}`).join(" ");
  const resolved = path.resolve(home);
  if (process.env.HOME && resolved === path.resolve(process.env.HOME)) return accent(`nexus auto ${flags}`);
  // Control characters could rewrite the terminal line. Command Prompt
  // ignores POSIX quoting and expands % and ! inside double quotes;
  // PowerShell expands $ and ` there and ends the string at a smart quote.
  const unsafe = /[\p{Cc}\p{Cf}]/u.test(resolved) || (platform === "win32" && /["\u201C\u201D\u201E%!^&|<>$`]/.test(resolved));
  if (unsafe) return `${accent(`nexus auto ${flags}`)} with the same --home`;
  const quoted = platform === "win32" ? `"${resolved}"` : shellQuote(resolved);
  return accent(`nexus auto --home ${quoted} ${flags}`);
}

/**
 * Providers with something for unset to clear: a saved key, or the
 * fingerprint of one whose harness copies weren't all removed yet.
 * @param {object} config global config
 * @returns {AutoKeyProvider[]}
 */
export function autoProviderKeysToClear(config) {
  const saved = savedAutoProviderKeyStatus(config);
  return /** @type {AutoKeyProvider[]} */ (Object.keys(AUTO_PROVIDER_KEYS)).filter((provider) =>
    saved[provider] || config.pendingProviderKeyCleanup?.[AUTO_PROVIDER_KEYS[provider].header]?.length);
}

/**
 * Clear each captured key, but only while the config still holds it (a key
 * saved meanwhile stays, unless `any`), and record its fingerprint so
 * OpenCode cleanup, now or on a retry, can still recognize copies of it.
 * @param {string} home
 * @param {AutoKeyProvider[]} providers
 * @param {Partial<Record<AutoKeyProvider, string>>} captured
 * @param {{ any?: boolean, pending?: Record<string, string[]> }} [options] any: clear
 *   whatever key is saved now (logout); pending: what the config held when read
 * @returns {Promise<{ pending: Record<string, string[]>, cleared: Set<string>, replaced: Set<string> }>}
 */
export async function clearSavedAutoProviderKeys(home, providers, captured, { any = false, pending: known = {} } = {}) {
  let pending = { ...known };
  let cleared = new Set();
  let replaced = new Set();
  // A cleanup-only retry writes nothing here, so it must not wait on the lock.
  if (!any && !Object.keys(captured).length) return { pending, cleared, replaced };
  await updateGlobalConfig(home, (current) => {
    pending = { ...current.pendingProviderKeyCleanup };
    cleared = new Set();
    replaced = new Set();
    const patch = {};
    const remember = (header, value) => {
      pending[header] = [...new Set([...(pending[header] ?? []), providerKeyFingerprint(value)])];
    };
    for (const provider of providers) {
      const { configField, envRef, header } = AUTO_PROVIDER_KEYS[provider];
      const value = captured[provider];
      const now = current[configField]?.trim() ?? "";
      const literal = now && now !== envRef ? now : "";
      if (value) remember(header, value);
      if (literal && (any || literal === value)) {
        remember(header, literal);
        patch[configField] = "";
        cleared.add(provider);
      } else if (value && literal) {
        replaced.add(provider);
      } else if (value) {
        cleared.add(provider);
      }
    }
    return { ...patch, pendingProviderKeyCleanup: pending };
  });
  return { pending, cleared, replaced };
}

async function settlePendingProviderKeyCleanup(home, settled) {
  await updateGlobalConfig(home, (current) => {
    const pending = Object.fromEntries(Object.entries(current.pendingProviderKeyCleanup)
      .map(([header, digests]) => [header, digests.filter((digest) => !settled[header]?.includes(digest))]));
    return { pendingProviderKeyCleanup: pending };
  });
}

/**
 * Clear saved provider keys from the global config and from every harness
 * that holds a copy.
 * @param {string} home
 * @param {AutoKeyProvider[]} providers
 * @param {{ stderr?: boolean, any?: boolean }} [options] stderr keeps stdout free
 *   for --json; any clears whatever key is saved by the time of the write (logout)
 * @returns {Promise<{ complete: boolean, problems: string[] }>} complete: no
 *   harness copy was left behind; problems: what was left and how to finish
 *   it, as plain text
 */
export async function unsetAutoProviderKeys(home, providers, { stderr = false, any = false } = {}) {
  const say = stderr ? console.error : console.log;
  // A damaged global config must not prevent cleanup of independently
  // discoverable copies. Leave it untouched and report partial failure.
  const config = await readGlobalConfig(home).catch(() => null);
  const captured = {};
  for (const provider of config ? providers : []) {
    const { configField, envRef } = AUTO_PROVIDER_KEYS[provider];
    const stored = config[configField]?.trim() ?? "";
    if (stored && stored !== envRef) captured[provider] = stored;
  }
  const { pending, cleared, replaced } = config
    ? await clearSavedAutoProviderKeys(home, any ? Object.keys(AUTO_PROVIDER_KEYS) : providers, captured,
      { any, pending: config.pendingProviderKeyCleanup })
    : { pending: {}, cleared: new Set(), replaced: new Set() };
  // Logout also takes a provider whose first key was saved while it waited.
  if (any) providers = /** @type {AutoKeyProvider[]} */ ([...new Set([...providers, ...cleared])]);
  for (const provider of config ? providers : []) {
    const { label, envVar } = AUTO_PROVIDER_KEYS[provider];
    say(cleared.has(provider) ? `${check()} Removed the saved ${label} key.`
      : replaced.has(provider) ? `Kept the ${label} key saved while this ran.`
        : `No saved ${label} key to remove.`);
    if (process.env[envVar]?.trim()) {
      say(`Note: ${envVar} is still set in your environment. Nexus CLI doesn't send it, but tools that read it directly still can until you unset it.`);
    }
  }

  // A key saved while this ran now owns the harness copies under its header;
  // its predecessor's fingerprint stays pending for a later unset.
  const scrubbed = providers.filter((provider) => !replaced.has(provider));
  const headerNames = scrubbed.map((provider) => AUTO_PROVIDER_KEYS[provider].header);
  const savedHeaders = Object.fromEntries(headerNames.filter((header) => pending[header]?.length)
    .map((header) => [header, pending[header]]));
  const hasEvidence = Object.keys(savedHeaders).length > 0;
  const { updated, failed, skipped } = headerNames.length
    ? await removeSavedProviderKeysFromHarnesses(home, headerNames, {
      includeDisabled: true,
      skipRunningIdes: true,
      opencodeSavedHeaders: hasEvidence ? savedHeaders : undefined,
    })
    : { updated: [], failed: [], skipped: [] };
  const opencodeFailed = failed.some(({ id }) => id === HARNESS.OPENCODE);
  if (hasEvidence && !opencodeFailed) {
    // A fingerprint left behind only costs a harmless match on the next unset.
    await settlePendingProviderKeyCleanup(home, savedHeaders).catch(() => {});
  }

  const retry = autoUnsetRetryCommand(home, scrubbed);
  if (updated.length) {
    const keys = providers.length === 1 ? `the saved ${AUTO_PROVIDER_KEYS[providers[0]].label} key` : "saved keys";
    const names = listLabels(updated);
    say(`Removed ${keys} from ${names}. Restart ${updated.length === 1 ? names : "them"} to pick that up.`);
  }
  const problems = [];
  for (const { id, label, recovery, unreadableBackup } of failed) {
    problems.push(id === HARNESS.OPENCODE && hasEvidence
      ? unreadableBackup
        ? `Removed every ${label} copy Nexus could find, but an ${label} backup couldn't be read, so a config it names may still hold one. Once that backup can be read, run ${retry} again.`
        : `Couldn't update ${label}'s settings. Once they can be read and written, run ${retry} again.`
      : `Couldn't update ${label}'s settings. ${recovery ?? `Run ${accent(`nexus ${id} off`)}, then turn it on again.`}`);
  }
  for (const { label } of skipped) {
    problems.push(`${label} is open, so its saved key copy is still there — quit ${label}, then run ${retry} again.`);
  }
  for (const problem of problems) say(problem);
  if (!config) {
    throw new Error("Couldn't read the global config. Saved keys may remain there or in unlisted profiles. Repair the file and retry removal.");
  }
  if (providers.includes("anthropic") && await claudeSignsInWithAnthropicKey(home, config.harnesses)) {
    say("Claude Code still signs in with the Anthropic key in its own settings; Nexus CLI leaves that alone.");
  }
  return { complete: !problems.length, problems: problems.map((problem) => stripVTControlCharacters(problem)) };
}
