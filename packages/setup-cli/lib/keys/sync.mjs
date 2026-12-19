import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { userSettingsPath } from "../harnesses/claude/core.mjs";
import { refreshFirerouterClaudeKey, removeClaudeSavedProviderKeys } from "../harnesses/claude/firerouter.mjs";
import { claudeSettingsUseNexusKeyHelper } from "../harnesses/claude/key-helper.mjs";
import { codexBackupPath, codexCatalogPath, codexPrivateCatalogPath, codexConfigPath, codexConfigUsesKeyExport, codexDataDir, readCodexBackup, refreshCodexGatewayKey, removeCodexSavedProviderKeys } from "../harnesses/codex/core.mjs";
import { refreshCodexUltrafastPet } from "../harnesses/codex/ultrafast.mjs";
import {
  assertUnlinkedDeepseekWindowsDirectories,
  deepseekNeedsKeySync,
  deepseekNeedsRestore,
  UnverifiedDeepseekProviderKeysError,
  deepseekLegacyFiles,
  deepseekNexusProfile,
  deepseekPathIdentity,
  isDeepseekProfileClaimedBy,
  isDeepseekUncPath,
  hasUnresolvedDeepseekLegacyKey,
  hasInterruptedDeepseekCredentialWrite,
  readClaimedDeepseekKey,
  refreshDeepseekGatewayKey,
  removeDeepseekSavedProviderKeys,
  removeScopedDeepseekProviderKeys,
  verifiedDeepseekDirectory,
} from "../harnesses/deepseek/core.mjs";
import { DEEPSEEK_HOME_RELATIVE_DIR } from "../harnesses/deepseek/constants.mjs";
import {
  hermesBackupPath,
  hermesConfigPath,
  hermesDataDir,
  hermesEnvPath,
  refreshHermesGatewayKey,
  removeHermesSavedProviderKeys,
} from "../harnesses/hermes/core.mjs";
import {
  droidBackupPath,
  droidDataDir,
  droidHoldsKey,
  droidSettingsPath,
  refreshDroidGatewayKey,
  removeDroidSavedProviderKeys,
} from "../harnesses/droid/core.mjs";
import {
  opencodeConfigPath,
  opencodeBackupPath,
  opencodeDataDir,
  OPENCODE_CONFIG_MAX_BYTES,
  resolveOpencodeBackupLocation,
  opencodeHoldsKey,
  refreshOpencodeGatewayKey,
  removeOpencodeSavedProviderKeys,
} from "../harnesses/opencode/core.mjs";
import {
  piModelsPath,
  refreshPiGatewayKey,
  removePiSavedProviderKeys,
} from "../harnesses/pi/core.mjs";
import { backedUpPiSettingsPaths, managedAzurePiSettingsPaths } from "../harnesses/pi/upgrade-migrations.mjs";
import {
  claudeDesktopHasManagedRoute,
  claudeDesktopProfileIsStale,
  claudeDesktopProfileUsesToken,
  readClaudeDesktopProfileLiteralKey,
  refreshClaudeDesktopGatewayKey,
} from "../harnesses/claude-desktop/profile-lane.mjs";
import {
  chatLanguageModelsPath,
  isVscodeRunning,
  vscodeLocalStatePath,
  refreshVscodeGatewayKey,
  removeVscodeSavedProviderKeys,
} from "../harnesses/vscode/core.mjs";
import {
  refreshCopilotAppGatewayKey,
} from "../harnesses/copilot-app/sqlite.mjs";
import {
  copilotProvidersPath,
  refreshCopilotCliGatewayKey,
  removeCopilotCliSavedProviderKeys,
} from "../harnesses/copilot-cli/config.mjs";
import {
  FIREWORKS_API_KEY_KEYCHAIN_REF,
  readGlobalConfig,
  isEnabledFireworksHarness,
  recordHarnessCustomPath,
  writeGlobalConfig,
} from "../config/global-config.mjs";
import { HARNESS, HARNESS_COMMANDS } from "../harness/id.mjs";
import {
  claudePathsFor,
  codexPathsFor,
  copilotAppPathsFor,
  copilotCliPathsFor,
  deepseekPathsFor,
  deepseekRecoveryInventory,
  deepseekRecoveryTargets,
  deepseekRestoreOverrides,
  droidPathsFor,
  hermesPathsFor,
  opencodePathsFor,
  pathOverrideFlags,
  piPathsFor,
  vscodePathsFor,
} from "../harness/context.mjs";
import { readJsonIfExists } from "../io/json.mjs";
import { readPrivateFileIfExists } from "../io/private-files.mjs";
import { reconcileShellEnvHook } from "../io/shell-env-hook.mjs";
import { printable } from "../ui.mjs";
import { resolveFireworksApiKeyValue, tryReadKeychainSecret } from "./api-key.mjs";
import { isEnvConfigRef, migrateLegacyGlobalApiKey } from "./config-ref.mjs";

/**
 * @param {import("../config/global-config.mjs").HarnessConfigMap} harnesses
 * @param {import("../harness/id.mjs").HarnessId} harnessId
 */
function shouldSyncFireworksHarness(harnesses, harnessId) {
  return isEnabledFireworksHarness(harnesses, harnessId);
}

async function verifiedDeepseekKeySyncIdentity(directory) {
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(directory);
  return deepseekPathIdentity(directory);
}

/**
 * Re-point every **enabled** Fireworks-routed harness config that holds the key
 * as a baked plaintext literal (or legacy env-reference) so a `login`/rotation
 * takes effect without re-running `on`.
 *
 * Codex: only `[model_providers.fireworks-ai]` auth is updated when the active
 * route is the Fireworks gateway (`refreshCodexGatewayKey`).
 *
 * `<harness> on` is the write path when enabling: it resolves the key, writes
 * the literal into the harness config, then marks the harness enabled.
 *
 * Returns user-facing notes per harness updated (or whose update failed).
 * Never throws.
 * @param {string} home
 * @param {string} fireworksKey
 * @returns {Promise<string[]>}
 */
export async function syncBakedKeysAfterStore(home, fireworksKey) {
  return (await syncBakedKeys(home, fireworksKey)).notes;
}

/**
 * {@link syncBakedKeysAfterStore}, plus the enabled harnesses not confirmed
 * to use `fireworksKey` now: ones whose update threw, ones with nothing to
 * re-point at an expected default config (for example, one routed elsewhere),
 * and ones only `<harness> on` writes (Cursor). A
 * rotation keeps the previous key while any is left, since they may still
 * send it.
 * @param {string} home
 * @param {string} fireworksKey
 * @returns {Promise<{ notes: string[], unconfirmed: { label: string, hint: string, why?: string }[] }>}
 */
export async function syncBakedKeys(home, fireworksKey, { previousKey, readDesktopServiceKey } = {}) {
  if (!home || !fireworksKey?.trim()) {
    return { notes: [], unconfirmed: [] };
  }
  const { harnesses = {} } = await readGlobalConfig(home);
  const notes = [];
  const unconfirmed = [];
  const recordedDeepseekPaths = harnesses.deepseek?.customPaths ?? [];
  const authorizedDeepseekHomes = new Set();
  const linkedDeepseekHomes = new Set();
  for (const { configPath } of recordedDeepseekPaths) {
    if (!configPath || isDeepseekUncPath(configPath)) continue;
    try {
      const recorded = path.resolve(path.dirname(configPath));
      const directory = verifiedDeepseekDirectory(recorded, { requireTrusted: true });
      (directory === recorded ? authorizedDeepseekHomes : linkedDeepseekHomes).add(await verifiedDeepseekKeySyncIdentity(directory));
    } catch {
      // An unverified alias cannot authorize a credential write.
    }
  }
  let defaultDeepseekHome;
  if (!isDeepseekUncPath(home)) {
    const canonicalHome = path.dirname(deepseekNexusProfile(path.join(home, "settings.yaml")).home);
    defaultDeepseekHome = await verifiedDeepseekKeySyncIdentity(path.join(canonicalHome, DEEPSEEK_HOME_RELATIVE_DIR)).catch(() => undefined);
  }
  const preferredDeepseekBackups = new Map();
  const deepseekInventory = await deepseekRecoveryInventory(home, recordedDeepseekPaths, { keyOnly: true }).catch(() => null);
  let deepseekInventoryUnconfirmed = !deepseekInventory;
  for (const { backups, backupFailures } of deepseekInventory ?? []) {
    if (backupFailures.length || backups.length > 1) {
      deepseekInventoryUnconfirmed = true;
      continue;
    }
    if (backups.length === 0) continue;
    const { settingsPath, dataDir } = backups[0].paths;
    preferredDeepseekBackups.set(path.resolve(settingsPath), dataDir);
  }
  const deepseekSync = { authorizedDeepseekHomes, linkedDeepseekHomes, preferredDeepseekBackups, defaultDeepseekHome,
    enabledDefaultDeepseek: recordedDeepseekPaths.length === 0 && shouldSyncFireworksHarness(harnesses, HARNESS.DEEPSEEK),
    readExpectedCurrentKey: () => previousKey === undefined ? tryReadKeychainSecret(home) : previousKey };
  const desktopSync = {
    desktopFlagEnabled: shouldSyncFireworksHarness(harnesses, HARNESS.CLAUDE_DESKTOP),
    readDesktopServiceKey,
    retiringKey: previousKey !== fireworksKey.trim() ? previousKey : undefined,
  };
  const targets = await keySyncTargets(home, fireworksKey, {}, deepseekSync, true, desktopSync);
  /** Files this run already re-pointed (or tried to), so a second record of one isn't counted twice. */
  const handled = new Set();
  const state = { piTrustRevoked: false, piTrustFailed: false };
  for (const { id, label, hint, file, dedupKey, refresh, readsStoredKey, unresolvedLegacyKey, hasManagedRoute, unconfirmedNote } of targets) {
    if (!(hasManagedRoute ? await hasManagedRoute().catch(() => true) : shouldSyncFireworksHarness(harnesses, id))) {
      if (id === HARNESS.PI && harnesses[HARNESS.PI]?.enabled) {
        try {
          await refresh();
        } catch (error) {
          if (error?.code === "PI_PROJECT_TRUST_REVOKED") {
            state.piTrustRevoked = true;
            notes.push(`Pi routing removed: ${error.message}`);
          } else if (error?.code === "PI_PROJECT_TRUST_FAILED") {
            state.piTrustFailed = true;
            notes.push(`Pi trust check failed: ${error.message}`);
          }
        }
      }
      continue;
    }
    if ((id === HARNESS.CODEX || id === HARNESS.OPENCODE) && harnesses[id]?.customPaths?.length && !await anyExists([file])) continue;
    const handledKey = dedupKey ?? (file ? path.resolve(file) : "");
    if (handledKey) handled.add(handledKey);
    try {
      const legacyUnconfirmed = await unresolvedLegacyKey?.().catch(() => true);
      const refreshed = await refresh({ legacyUnconfirmed });
      if (refreshed) {
        notes.push(`Updated ${label}'s Fireworks settings with this key — restart ${label} to pick it up.`);
      }
      if (legacyUnconfirmed || (!refreshed && !await readsStoredKey?.().catch(() => false))) {
        unconfirmed.push({ label, hint });
        const note = await unconfirmedNote?.().catch(() => "");
        if (note) notes.push(note);
      }
    } catch (error) {
      if (error?.code === "PI_PROJECT_TRUST_REVOKED") {
        if (id === HARNESS.PI) state.piTrustRevoked = true;
        notes.push(`${label} routing removed: ${error.message}`);
      } else {
        if (id === HARNESS.PI && error?.code === "PI_PROJECT_TRUST_FAILED") {
          state.piTrustFailed = true;
          notes.push(`Pi trust check failed: ${error.message}`);
        } else {
          notes.push(`Couldn't update ${label}'s Fireworks settings — re-run ${hint} to use this key there.`);
        }
        unconfirmed.push({ label, hint });
      }
    }
  }
  await syncCustomPathCopies(home, fireworksKey, harnesses, notes, unconfirmed, handled, deepseekSync, state, desktopSync);
  if (deepseekInventoryUnconfirmed) {
    const { label, hint } = targets.find(({ id }) => id === HARNESS.DEEPSEEK);
    notes.push("Couldn't verify DeepSeek recovery backups. Review the original DeepSeek home and backup paths before retiring the previous key.");
    if (!unconfirmed.some((entry) => entry.label === label)) unconfirmed.push({ label, hint });
  }
  const synced = new Set(targets.map(({ id }) => id));
  for (const id of Object.keys(harnesses)) {
    if (!synced.has(id) && shouldSyncFireworksHarness(harnesses, id)) {
      const label = HARNESS_COMMANDS.find((entry) => entry.command === id)?.name ?? id;
      unconfirmed.push({ label, hint: `nexus ${id} on` });
    }
  }
  return { notes, unconfirmed };
}

/**
 * The harnesses whose saved copy of the key a store re-points, and how. Paths
 * come from the same helpers `on` uses, so `overrides` (a harness's recorded
 * `--config-path` and friends) re-point exactly the file `on` wrote.
 * `file` and `also` list every file a target's refresh reads, so a custom
 * copy whose files aren't all regular files can be refused before a read
 * blocks on one.
 * @param {string} home
 * @param {string} fireworksKey
 * @param {Record<string, string>} [overrides]
 * @param {{ authorizedDeepseekHomes: Set<string>, linkedDeepseekHomes: Set<string>, preferredDeepseekBackups: Map<string,string>, defaultDeepseekHome: string, enabledDefaultDeepseek: boolean, readExpectedCurrentKey: () => Promise<string>|string }} deepseekSync
 */
async function keySyncTargets(home, fireworksKey, overrides, { authorizedDeepseekHomes, linkedDeepseekHomes, preferredDeepseekBackups, defaultDeepseekHome, enabledDefaultDeepseek, readExpectedCurrentKey }, includeDeepseek, { desktopFlagEnabled, readDesktopServiceKey, retiringKey }) {
  const ctx = { home, ...overrides };
  const deepseek = deepseekPathsFor(ctx);
  deepseek.dataDir = preferredDeepseekBackups.get(path.resolve(deepseek.settingsPath)) ?? deepseek.dataDir;
  const deepseekProfile = !includeDeepseek || isDeepseekUncPath(deepseek.settingsPath) ? null : deepseekNexusProfile(deepseek.settingsPath);
  const deepseekHome = deepseekProfile && await verifiedDeepseekKeySyncIdentity(path.dirname(deepseekProfile.home)).catch(() => undefined);
  const recordedDeepseek = deepseekHome && authorizedDeepseekHomes.has(deepseekHome);
  const defaultDeepseek = deepseekHome && deepseekHome === defaultDeepseekHome;
  const eligibleDeepseek = recordedDeepseek || defaultDeepseek || linkedDeepseekHomes.has(deepseekHome);
  return [
    {
      id: HARNESS.CLAUDE,
      label: "Claude Code",
      hint: "nexus claude",
      file: claudePathsFor(ctx).settingsPath,
      refresh: () => refreshFirerouterClaudeKey({ settingsPath: claudePathsFor(ctx).settingsPath, fireworksKey }),
      // Nexus's apiKeyHelper fetches the stored key itself: nothing to re-point.
      readsStoredKey: () => claudeSettingsUseNexusKeyHelper({ ...claudePathsFor(ctx), home: ctx.home }),
      // That check reads the files `overrides` name, so it holds for a custom copy too.
      readsStoredKeyAtPath: true,
    },
    {
      id: HARNESS.CODEX,
      label: "Codex",
      hint: "nexus codex on",
      file: codexPathsFor(ctx).configPath,
      refresh: async () => {
        const { configPath, dataDir } = codexPathsFor(ctx);
        const changed = await refreshCodexGatewayKey({ configPath, fireworksKey, dataDir, home: ctx.home });
        // The pet and footer cache follow the account the key belongs to. With
        // the key export there is nothing to rewrite, but Codex now uses this key.
        if (changed || await codexConfigUsesKeyExport(configPath)) {
          await refreshCodexUltrafastPet({ configPath, apiKey: fireworksKey });
        }
        return changed;
      },
      // Codex fetches the stored key itself through `nexus key export`.
      readsStoredKey: () => codexConfigUsesKeyExport(codexPathsFor(ctx).configPath),
      readsStoredKeyAtPath: true,
    },
    (() => {
      const basePiPaths = piPathsFor(ctx);
      const piPaths = {
        ...basePiPaths,
        ...(typeof ctx.authPath === "string" && ctx.authPath ? { authPath: ctx.authPath } : {}),
        ...(typeof ctx.modelsPath === "string" && ctx.modelsPath ? { modelsPath: ctx.modelsPath } : {}),
      };
      return {
        id: HARNESS.PI,
        label: "Pi",
        hint: "nexus pi on",
        file: piPaths.authPath,
        dedupKey: `${path.resolve(piPaths.authPath)}\0${path.resolve(piPaths.settingsPath)}`,
        also: [piPaths.modelsPath],
        refresh: () => refreshPiGatewayKey({
          authPath: piPaths.authPath,
          settingsPath: piPaths.settingsPath,
          modelsPath: piPaths.modelsPath,
          dataDir: piPaths.dataDir,
          home: ctx.home,
          fireworksKey,
          retiringKey,
        }),
        // Same-directory alternate Pi settings share auth.json: when the canonical
        // pass already rotated auth.json, a safe second settings check returns false
        // because the key is already written and should be confirmed, not unconfirmed.
        readsStoredKey: async () => {
          const auth = await readJsonIfExists(piPaths.authPath).catch(() => ({}));
          return auth?.fireworks?.managedBy === "fireconnect" && auth?.fireworks?.key === fireworksKey;
        },
        readsStoredKeyAtPath: true,
      };
    })(),
    {
      id: HARNESS.OPENCODE,
      label: "OpenCode",
      hint: "nexus opencode on",
      file: opencodePathsFor(ctx).configPath,
      refresh: () => refreshOpencodeGatewayKey({ configPath: opencodePathsFor(ctx).configPath, fireworksKey }),
      readsStoredKey: () => opencodeHoldsKey(opencodePathsFor(ctx).configPath, fireworksKey),
      readsStoredKeyAtPath: true,
    },
    {
      id: HARNESS.DEEPSEEK,
      label: "DeepSeek Harness",
      hint: "nexus deepseek on",
      file: deepseekProfile?.patchPath,
      also: deepseekProfile ? [deepseekProfile.credentialsPath] : [],
      assertProbePaths: process.platform === "win32" ? async () => {
        await assertUnlinkedDeepseekWindowsDirectories(deepseekProfile?.dir ?? deepseek.settingsPath);
        await assertUnlinkedDeepseekWindowsDirectories(deepseek.dataDir);
      } : undefined,
      legacyFiles: () => deepseekLegacyFiles(deepseek),
      unresolvedLegacyKey: async () => await hasInterruptedDeepseekCredentialWrite(deepseek.settingsPath)
        || await hasUnresolvedDeepseekLegacyKey(deepseek),
      refresh: async ({ legacyUnconfirmed }) => eligibleDeepseek
        ? refreshDeepseekGatewayKey({
          settingsPath: deepseek.settingsPath, fireworksKey, profile: deepseekProfile, installationHome: home,
          preserveSharedCurrentKey: legacyUnconfirmed,
          ...(recordedDeepseek || (defaultDeepseek && (enabledDefaultDeepseek
            || await isDeepseekProfileClaimedBy(deepseek.settingsPath, home)))
            ? {} : { expectedCurrentKey: (await readExpectedCurrentKey())?.trim() ?? "" }),
        }) : false,
      hasManagedRoute: () => deepseekNeedsKeySync(deepseek),
      readsStoredKey: async () => eligibleDeepseek
        && await readClaimedDeepseekKey(deepseek.settingsPath, { profile: deepseekProfile, installationHome: home }) === fireworksKey.trim(),
      readsStoredKeyAtPath: true,
    },
    {
      id: HARNESS.HERMES,
      label: "Hermes Agent",
      hint: "nexus hermes on",
      file: hermesPathsFor(ctx).configPath,
      also: [
        hermesEnvPath(hermesPathsFor(ctx).configPath),
        hermesBackupPath(hermesPathsFor(ctx).dataDir, hermesPathsFor(ctx).configPath),
      ],
      // The backup there records a checksum the refresh keeps in step.
      refresh: () => refreshHermesGatewayKey({
        configPath: hermesPathsFor(ctx).configPath,
        dataDir: hermesPathsFor(ctx).dataDir,
        fireworksKey,
      }),
    },
    {
      id: HARNESS.FACTORY,
      label: "Factory Droid",
      hint: "nexus factory on",
      file: droidPathsFor(ctx).settingsPath,
      also: [droidBackupPath(droidPathsFor(ctx).dataDir, droidPathsFor(ctx).settingsPath)],
      // The backup there records a checksum the refresh keeps in step.
      refresh: () => refreshDroidGatewayKey({
        settingsPath: droidPathsFor(ctx).settingsPath,
        dataDir: droidPathsFor(ctx).dataDir,
        fireworksKey,
      }),
      // Rows already holding the new key are confirmed, not "couldn't update".
      readsStoredKey: () => droidHoldsKey(droidPathsFor(ctx).settingsPath, fireworksKey, { home: ctx.home }),
      readsStoredKeyAtPath: true,
    },
    {
      id: HARNESS.COPILOT_APP,
      label: "Copilot app",
      hint: "nexus copilot-app on",
      file: copilotAppPathsFor(ctx).dbPath,
      refresh: () => refreshCopilotAppGatewayKey({ dbPath: copilotAppPathsFor(ctx).dbPath, fireworksKey }),
    },
    {
      id: HARNESS.COPILOT_CLI,
      label: "Copilot CLI",
      hint: "nexus copilot-cli on",
      file: copilotCliPathsFor(ctx).providersPath,
      refresh: () => refreshCopilotCliGatewayKey({ providersPath: copilotCliPathsFor(ctx).providersPath, fireworksKey }),
    },
    {
      id: HARNESS.VSCODE,
      label: "VS Code",
      hint: "nexus vscode on",
      file: vscodePathsFor(ctx).vscodePath,
      also: [vscodePathsFor(ctx).stateDbPath, vscodeLocalStatePath({ vscodePath: vscodePathsFor(ctx).vscodePath })],
      refresh: () => refreshVscodeGatewayKey({ vscodePath: vscodePathsFor(ctx).vscodePath, fireworksKey }),
    },
    {
      id: HARNESS.CLAUDE_DESKTOP,
      label: "Claude Desktop",
      hint: "nexus claude-desktop on",
      refresh: () => refreshClaudeDesktopGatewayKey({ home, fireworksKey, readServiceKey: readDesktopServiceKey, allowLiteral: desktopFlagEnabled }),
      // A token profile holds no key: the local proxy reads the stored one,
      // but only accepts a token bound to it. A legacy profile holds the key.
      readsStoredKey: async () => await claudeDesktopProfileUsesToken(home, { key: fireworksKey })
        || await readClaudeDesktopProfileLiteralKey(home) === fireworksKey.trim(),
      hasManagedRoute: () => claudeDesktopHasManagedRoute(home, desktopFlagEnabled, retiringKey),
      // A quit and reopen can't fix a token bound to the old key.
      unconfirmedNote: async () => (await claudeDesktopProfileIsStale(home, fireworksKey)
        ? "Couldn't update Claude Desktop for this key, so it will keep failing until you run "
          + "`nexus claude-desktop on`, then quit and reopen Claude Desktop."
        : ""),
    },
  ];
}

/**
 * Harnesses whose per-config backup records the file it snapshotted. A
 * backup exists while Nexus is connected at that file, so it also finds a
 * custom path connected before `customPaths` was recorded.
 */
const BACKED_UP_CONFIGS = {
  [HARNESS.CODEX]: { dataDir: codexDataDir, configPath: codexConfigPath },
  [HARNESS.OPENCODE]: { dataDir: (home) => opencodeDataDir(home, ""), configPath: opencodeConfigPath },
  [HARNESS.HERMES]: { dataDir: hermesDataDir, configPath: hermesConfigPath },
  [HARNESS.FACTORY]: { dataDir: droidDataDir, configPath: droidSettingsPath },
};

async function isRegularFile(file) {
  return (await stat(file).catch(() => null))?.isFile() === true;
}

async function anyExists(files) {
  for (const file of files) {
    // lstat: a dangling symlink still counts as something there. Only "no
    // such file" means gone: any other error (EACCES on an unreadable
    // folder, say) may hide a file that still holds the old key.
    const missing = await lstat(file).then(() => false, (error) => ["ENOENT", "ENOTDIR"].includes(error?.code));
    if (!missing) return true;
  }
  return false;
}

function sameOverrides(a, b) {
  const key = (overrides) => JSON.stringify(Object.entries(overrides).sort());
  return key(a) === key(b);
}

async function anyNonRegularFile(files, inspect = stat) {
  for (const file of files) {
    if (!file) continue;
    const info = await inspect(file).catch(() => null);
    if (info && !info.isFile()) return true;
  }
  return false;
}

// A backup holds the whole original config as an escaped string, so it can
// be about twice the largest config cleanup accepts.
const OPENCODE_BACKUP_MAX_BYTES = 64 * 1024 * 1024;

function ownedByUser(info) {
  return typeof process.getuid !== "function" || info.uid === process.getuid();
}

/**
 * The configs OpenCode backups say Nexus is connected at. A backup counts
 * only when the validated read restore uses accepts it (root-anchored, no
 * symlinks, the user's own private file) and it is named for the config it
 * records; `incomplete` marks one that couldn't be read or checked, and
 * `unreadable` names each such backup file.
 * @param {string} home
 * @returns {Promise<{ configs: string[], incomplete: boolean, unreadable: string[] }>}
 */
async function opencodeBackedUpConfigs(home) {
  const configs = [];
  const unreadable = [];
  let incomplete = false;
  const dir = opencodeDataDir(home, "");
  const names = await readdir(dir).catch((error) => {
    if (error.code !== "ENOENT") incomplete = true;
    return [];
  });
  for (const name of names) {
    if (!/^config-backup\.[0-9a-f]{16}\.json$/.test(name)) continue;
    let raw;
    try {
      const { backupPath, root } = resolveOpencodeBackupLocation(dir, undefined, { filename: name, home });
      raw = readPrivateFileIfExists(backupPath, { root, maxBytes: OPENCODE_BACKUP_MAX_BYTES });
    } catch {
      incomplete = true;
      unreadable.push(name);
      continue;
    }
    if (raw === null) continue;
    let backup = null;
    try {
      backup = JSON.parse(raw);
    } catch {
      backup = null;
    }
    const configPath = backup?.configPath;
    const isObject = backup && typeof backup === "object" && !Array.isArray(backup);
    if (isObject && typeof configPath === "string" && path.isAbsolute(configPath)
      && path.basename(opencodeBackupPath(dir, configPath)) === name) {
      configs.push(path.resolve(configPath));
    } else if (!(isObject && configPath === undefined
      && path.basename(opencodeBackupPath(dir, opencodeConfigPath(home, ""))) === name)) {
      // Only a default-config backup may omit configPath (written before it
      // was recorded); any other backup names a config this can't check.
      incomplete = true;
      unreadable.push(name);
    }
  }
  return { configs, incomplete, unreadable };
}

/**
 * Every OpenCode config provider-key cleanup must visit: the default one, the
 * recorded --config-path ones, and those its backups name.
 * @param {string} home
 * @param {Record<string, string>[]} [customPaths]
 */
async function opencodeCleanupTargets(home, customPaths = []) {
  const files = new Set([path.resolve(opencodeConfigPath(home, ""))]);
  for (const overrides of Array.isArray(customPaths) ? customPaths : []) {
    if (typeof overrides?.configPath === "string" && overrides.configPath) files.add(path.resolve(overrides.configPath));
  }
  const { configs, incomplete } = await opencodeBackedUpConfigs(home);
  for (const configPath of configs) files.add(configPath);
  return { files: [...files], incomplete };
}

/**
 * The file to rewrite for an OpenCode config, through a symlink to its
 * target, or null when there is none. Anything but the user's own regular
 * file of a sane size throws, so a named pipe can't block cleanup and a link
 * can't redirect it into someone else's file.
 * @param {string} file
 */
async function opencodeCleanupFile(file) {
  const info = await lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  const target = info.isSymbolicLink() ? await realpath(file) : file;
  const targetInfo = await stat(target);
  if (!targetInfo.isFile() || !ownedByUser(targetInfo) || targetInfo.size > OPENCODE_CONFIG_MAX_BYTES) {
    throw new Error(`${file} is not a regular OpenCode config this user owns`);
  }
  return target;
}

/**
 * The non-default configs a harness's backups say Nexus is connected at.
 * Never throws.
 * @param {string} home
 * @param {string} harnessId
 * @returns {Promise<Record<string, string>[]>}
 */
async function backedUpCustomConfigs(home, harnessId, opencodeScan) {
  if (harnessId === HARNESS.PI) {
    const defaultPiPaths = piPathsFor({ home });
    const defaultSettings = path.resolve(defaultPiPaths.settingsPath);
    const defaultDataDir = path.resolve(defaultPiPaths.dataDir);
    const backedUp = await backedUpPiSettingsPaths(home).catch(() => []);
    const managedAzure = await managedAzurePiSettingsPaths(home).catch(() => []);
    const merged = new Map();
    for (const entry of [...managedAzure, ...backedUp]) {
      const resolvedSettings = path.resolve(entry.settingsPath);
      if (resolvedSettings === defaultSettings) continue;
      if (!merged.has(resolvedSettings)) {
        merged.set(resolvedSettings, {
          settingsPath: resolvedSettings,
          ...(entry.authPath ? { authPath: entry.authPath } : {}),
          ...(entry.modelsPath ? { modelsPath: entry.modelsPath } : {}),
          ...(entry.dataDir && path.resolve(entry.dataDir) !== defaultDataDir ? { dataDir: entry.dataDir } : {}),
        });
      }
    }
    return [...merged.values()];
  }
  if (harnessId === HARNESS.OPENCODE) {
    const defaultConfig = path.resolve(opencodeConfigPath(home, ""));
    const { configs } = opencodeScan ?? await opencodeBackedUpConfigs(home);
    return [...new Set(configs)].filter((configPath) => configPath !== defaultConfig).map((configPath) => ({ configPath }));
  }
  const layout = BACKED_UP_CONFIGS[harnessId];
  if (!layout) return [];
  const dir = layout.dataDir(home);
  const defaultConfig = path.resolve(layout.configPath(home, ""));
  const names = await readdir(dir).catch(() => []);
  const found = [];
  for (const name of names) {
    if (!/^config-backup\.[0-9a-f]{16}\.json$/.test(name)) continue;
    // Only a regular file: reading a named pipe would block sign-in.
    if (!await isRegularFile(path.join(dir, name))) continue;
    const backup = await readJsonIfExists(path.join(dir, name)).catch(() => ({}));
    const configPath = backup?.configPath;
    if (typeof configPath === "string" && path.isAbsolute(configPath) && path.resolve(configPath) !== defaultConfig) {
      found.push({ configPath: path.resolve(configPath) });
    }
  }
  return found;
}

/**
 * The non-default configs each harness may be connected at, as path
 * overrides: the ones `on` recorded (`customPaths`) and the ones its backups
 * name. Uninstall restores each, as key sync re-points each. Never throws.
 * @param {string} home
 * @param {import("../config/global-config.mjs").HarnessConfigMap} harnesses
 * @returns {Promise<{ harnessId: string, overrides: Record<string, string> }[]>}
 */
export async function harnessCustomConfigs(home, harnesses = {}) {
  const found = [];
  const ids = new Set([...Object.keys(harnesses ?? {}), ...Object.keys(BACKED_UP_CONFIGS), HARNESS.PI]);
  for (const id of ids) {
    const recorded = harnesses?.[id]?.customPaths;
    const seen = new Set();
    for (const overrides of [...(Array.isArray(recorded) ? recorded : []), ...await backedUpCustomConfigs(home, id)]) {
      if (!overrides || typeof overrides !== "object" || Object.keys(overrides).length === 0) continue;
      const key = JSON.stringify(Object.entries(overrides).sort());
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ harnessId: id, overrides });
    }
  }
  return found;
}

/**
 * Every config file a harness is connected at: its default one, the paths
 * `on` recorded (`customPaths`), and any its backups name (custom paths
 * connected before `customPaths` was recorded). Shared with logout, so the
 * key-copy note and key sync agree on which files exist. Never throws.
 * @param {string} home
 * @param {string} harnessId one of BACKED_UP_CONFIGS
 * @param {Record<string, string>[]} [customPaths]
 * @returns {Promise<string[]>}
 */
export async function connectedConfigFiles(home, harnessId, customPaths = []) {
  const layout = BACKED_UP_CONFIGS[harnessId];
  if (!layout) return [];
  const files = [layout.configPath(home, "")];
  for (const overrides of [...(Array.isArray(customPaths) ? customPaths : []), ...await backedUpCustomConfigs(home, harnessId)]) {
    if (typeof overrides?.configPath === "string" && overrides.configPath) files.push(layout.configPath(home, overrides.configPath));
  }
  return [...new Set(files.map((file) => path.resolve(file)))];
}

/**
 * Re-point each non-default config a harness is connected at: the paths `on`
 * recorded plus any its backups name. A copy that can't be confirmed to hold
 * `fireworksKey` afterwards is reported in `unconfirmed`, so a rotation keeps
 * the previous key. Never throws.
 * @param {string} home
 * @param {string} fireworksKey
 * @param {import("../config/global-config.mjs").HarnessConfigMap} harnesses
 * @param {string[]} notes
 * @param {{ label: string, hint: string }[]} unconfirmed
 * @param {Set<string>} handled files already re-pointed this run
 * @param {{ authorizedDeepseekHomes: Set<string>, preferredDeepseekBackups: Map<string,string> }} deepseekSync
 */
async function syncCustomPathCopies(
  home,
  fireworksKey,
  harnesses,
  notes,
  unconfirmed,
  handled,
  deepseekSync,
  state,
  desktopSync,
) {
  const ids = new Set([...Object.keys(harnesses), ...Object.keys(BACKED_UP_CONFIGS), HARNESS.PI, HARNESS.DEEPSEEK]);
  for (const id of ids) {
    if (id === HARNESS.PI && state.piTrustRevoked) continue;
    let recordedCustomPaths = harnesses[id]?.customPaths ?? [];
    if (id === HARNESS.PI && state.piTrustFailed) {
      const freshConfig = await readGlobalConfig(home).catch(() => null);
      recordedCustomPaths = freshConfig?.harnesses?.[HARNESS.PI]?.customPaths ?? [];
    }
    const managedAzureSettings = id === HARNESS.PI
      ? new Set(
        (await managedAzurePiSettingsPaths(home).catch(() => []))
          .map((entry) => (typeof entry?.settingsPath === "string" ? path.resolve(entry.settingsPath) : ""))
          .filter(Boolean),
      )
      : new Set();
    // Not skipped when the harness's default config is on Azure: a recorded
    // copy elsewhere can still hold the Fireworks key.
    const seen = new Set();
    const known = id === HARNESS.DEEPSEEK ? deepseekRestoreOverrides(home).slice(1) : [];
    // A backup that couldn't be read may name a config this sync can't see:
    // report it unconfirmed so rotation keeps the previous key.
    const opencodeScan = id === HARNESS.OPENCODE ? await opencodeBackedUpConfigs(home) : undefined;
    if (opencodeScan?.incomplete) {
      const dir = printable(opencodeDataDir(home, ""));
      const files = opencodeScan.unreadable.map((name) => printable(name)).join(", ");
      // Never suggest deleting the backup: `off` restores the config from it.
      const entry = {
        label: "OpenCode",
        hint: `nexus opencode on --config-path for the config an unreadable backup in ${dir} names, once that backup can be read (keep it: nexus opencode off restores from it)`,
        why: files
          ? `An OpenCode backup in ${dir} (${files}) couldn't be read, so Nexus couldn't check the config it names. Keep that backup: nexus opencode off restores the config from it.`
          : `The OpenCode backup folder ${dir} couldn't be read, so Nexus couldn't check the configs its backups name.`,
      };
      const existing = unconfirmed.findIndex(({ label }) => label === entry.label);
      if (existing === -1) unconfirmed.push(entry);
      else unconfirmed[existing] = entry;
    }
    const copies = [...recordedCustomPaths, ...known, ...await backedUpCustomConfigs(home, id, opencodeScan)]
      .filter((overrides) => {
        const key = JSON.stringify(Object.entries(overrides).sort());
        return !seen.has(key) && seen.add(key);
      });
    for (const overrides of copies) {
      if (id === HARNESS.PI && state.piTrustRevoked) break;
      const target = (await keySyncTargets(home, fireworksKey, overrides, deepseekSync, id === HARNESS.DEEPSEEK, desktopSync)).find((candidate) => candidate.id === id);
      const label = target?.label ?? HARNESS_COMMANDS.find((entry) => entry.command === id)?.name ?? id;
      const flags = pathOverrideFlags(overrides);
      const baseHint = target?.hint ?? `nexus ${id} on`;
      const hint = id === HARNESS.DEEPSEEK && process.platform === "win32"
        ? "nexus deepseek on with the original --config-path and, if used, --data-dir"
        : printable(flags ? `${baseHint} ${flags}` : baseHint);
      const file = printable(Object.values(overrides)[0]);
      if (!target) {
        unconfirmed.push({ label, hint });
        continue;
      }
      try {
        await target.assertProbePaths?.();
      } catch {
        unconfirmed.push({ label, hint });
        continue;
      }
      // Pi keys by (authPath, settingsPath) so alternate settings files sharing
      // the same auth file still run their own trust checks.
      const key = target.dedupKey ?? (target.file ? path.resolve(target.file) : "");
      if (key && handled.has(key)) {
        if (target.unresolvedLegacyKey && await target.unresolvedLegacyKey().catch(() => true)) {
          unconfirmed.push({ label, hint });
        }
        continue;
      }
      if (key) handled.add(key);
      let legacyFiles;
      let legacyUnconfirmed = false;
      try {
        legacyFiles = await target.legacyFiles?.();
        legacyUnconfirmed = Boolean(await target.unresolvedLegacyKey?.());
      } catch {
        legacyUnconfirmed = true;
      }
      const files = [target.file, ...(target.also ?? []), ...(legacyFiles ?? [])].filter(Boolean);
      // None of its files exist (the project was deleted, say): no copy of
      // the key is left there. Drop the record, rather than keep every
      // rotation's old key for it, and say so.
      if (files.length > 0 && !await anyExists(files)) {
        const recorded = recordedCustomPaths.some((item) => sameOverrides(item, overrides));
        const deepseek = recorded && id === HARNESS.DEEPSEEK && deepseekPathsFor({ home, ...overrides });
        if (legacyUnconfirmed || (deepseek
          && await hasInterruptedDeepseekCredentialWrite(deepseek.settingsPath).catch(() => true))) {
          unconfirmed.push({ label, hint });
          continue;
        }
        if (deepseek && await deepseekNeedsRestore(deepseek).catch(() => true)) continue;
        if (recorded) {
          await recordHarnessCustomPath(home, id, overrides, false).catch(() => {});
          notes.push(`Forgot ${label}'s config at ${file}: the file is gone.`);
        }
        continue;
      }
      // Only regular files (or none, which the refresh reports): a named pipe
      // at a recorded path, or next to it, would block sign-in on its read.
      if (await anyNonRegularFile(files, target.assertProbePaths ? lstat : stat)) {
        unconfirmed.push({ label, hint });
        continue;
      }
      if (!legacyUnconfirmed && target.hasManagedRoute && !await target.hasManagedRoute().catch(() => true)) {
        continue;
      }
      try {
        if (await target.refresh({ legacyUnconfirmed })) {
          notes.push(`Updated ${label}'s Fireworks settings in ${file} with this key — restart ${label} to pick it up.`);
          if (legacyUnconfirmed) unconfirmed.push({ label, hint });
        } else {
          const recorded = recordedCustomPaths.some((item) => sameOverrides(item, overrides));
          const authJson = id === HARNESS.PI ? await readJsonIfExists(target.file).catch(() => ({})) : null;
          const settingsKey = typeof overrides.settingsPath === "string" && overrides.settingsPath
            ? path.resolve(overrides.settingsPath)
            : "";
          const piAzureTrustOnly = id === HARNESS.PI
            && !recorded
            && Boolean(settingsKey && managedAzureSettings.has(settingsKey))
            && authJson?.fireworks?.managedBy !== "fireconnect";
          if (legacyUnconfirmed || (!piAzureTrustOnly && !(target.readsStoredKeyAtPath && await target.readsStoredKey?.().catch(() => false)))) {
            unconfirmed.push({ label, hint });
          }
        }
      } catch (error) {
        if (error?.code === "PI_PROJECT_TRUST_REVOKED") {
          if (id === HARNESS.PI) state.piTrustRevoked = true;
          const supersededPrefix = `Updated ${label}'s Fireworks settings `;
          for (let i = notes.length - 1; i >= 0; i -= 1) {
            if (notes[i].startsWith(supersededPrefix)) {
              notes.splice(i, 1);
            }
          }
          notes.push(`${label} routing in ${file} removed: ${error.message}`);
        } else {
          if (id === HARNESS.PI && error?.code === "PI_PROJECT_TRUST_FAILED") {
            state.piTrustFailed = true;
            const freshConfig = await readGlobalConfig(home).catch(() => null);
            recordedCustomPaths = freshConfig?.harnesses?.[HARNESS.PI]?.customPaths ?? [];
            notes.push(`Pi trust check failed in ${file}: ${error.message}`);
          } else {
            notes.push(`Couldn't update ${label}'s Fireworks settings in ${file} — re-run ${hint} to use this key there.`);
          }
          unconfirmed.push({ label, hint });
        }
      }
    }
  }
}

/**
 * Match each Codex config to its own backup, even after a provider switch.
 * The default directory belongs to Codex. Other data dirs may also hold
 * snapshots from other harnesses, which use the same filename convention.
 * Keep failures separate so unset can still scrub other verified copies.
 */
export async function codexRecoveryInventory(home, customPaths = []) {
  const defaultDir = path.resolve(codexDataDir(home));
  const customBackups = new Map();
  const configs = new Map();
  const failed = [];
  const recorded = Array.isArray(customPaths) ? customPaths : [];
  for (const entry of [{ configPath: codexConfigPath(home) }, ...recorded]) {
    if (!entry?.configPath) continue;
    const configPath = path.resolve(entry.configPath);
    const dataDir = path.resolve(codexDataDir(home, entry.dataDir));
    if (dataDir !== defaultDir) {
      // A custom data dir can be shared. Only inspect the exact backup
      // associated with this recorded config, never other profiles in it.
      customBackups.set(codexBackupPath(dataDir, configPath), configPath);
    }
    configs.set(configPath, { configPath, dataDir, hasBackup: false });
  }
  const shared = path.resolve(codexCatalogPath(home));
  const names = await readdir(defaultDir).catch((error) => {
    if (error.code !== "ENOENT") failed.push(defaultDir);
    return [];
  });
  const files = names.filter((name) => /^config-backup\.[0-9a-f]{16}\.json$/.test(name))
    .map((name) => path.join(defaultDir, name));
  for (const file of [...files, ...customBackups.keys()]) {
    const dataDir = path.dirname(file);
    try {
      const backup = readCodexBackup(file, home);
      if (backup === null) {
        if (!customBackups.has(file)) failed.push(file);
        continue;
      }
      const { configPath, snapshot, catalogPath } = backup;
      if (typeof configPath !== "string" || !path.isAbsolute(configPath)
        || codexBackupPath(dataDir, configPath) !== file
        || (customBackups.has(file) && customBackups.get(file) !== configPath)
        || configs.get(configPath)?.hasBackup
        || (catalogPath && catalogPath !== shared && catalogPath !== codexPrivateCatalogPath(configPath))
        || typeof snapshot?.existed !== "boolean" || typeof snapshot.raw !== "string") {
        failed.push(file);
        continue;
      }
      configs.set(configPath, { configPath, dataDir, hasBackup: true });
    } catch (error) {
      if (error.code !== "ENOENT") failed.push(file);
    }
  }
  return { configs: [...configs.values()], failed };
}

class CodexProviderCleanupError extends Error {}

/** Keep going after a failed write so one stale path cannot strand other copies. */
async function removeCodexProviderKeysEverywhere(home, harnesses, headerNames) {
  const entry = harnesses?.[HARNESS.CODEX];
  const { configs, failed } = await codexRecoveryInventory(home, entry?.customPaths);
  let removed = false;
  for (const { configPath, hasBackup } of configs) {
    // The default config can outlive both the backup and global entry.
    // The remover independently verifies ownership before writing.
    try {
      // A recorded config may since have become a pipe or a symlink.
      if (await anyNonRegularFile([configPath], lstat)) {
        failed.push(configPath);
        continue;
      }
      removed = await removeCodexSavedProviderKeys({ configPath, headerNames, hasBackup }) || removed;
    } catch {
      failed.push(configPath);
    }
  }
  if (failed.length) {
    throw new CodexProviderCleanupError(
      `Check ${failed.map(printable).join(", ")} for remaining headers. Remove any leftover saved keys there and restart Codex.`,
    );
  }
  return removed;
}

/**
 * Run removeDroidSavedProviderKeys on the default Droid settings and every
 * custom path `on` recorded or a backup names, each with the data dir that
 * holds its backup so the backup's checksum stays in step. A file that isn't
 * a regular file is skipped by the remover's own check (it throws), and one
 * failure doesn't stop the rest; any failure is rethrown after the others ran.
 */
async function removeDroidProviderKeysEverywhere(home, harnesses, headerNames) {
  const customPaths = harnesses?.[HARNESS.FACTORY]?.customPaths ?? [];
  const dataDirFor = new Map(customPaths
    .filter((entry) => typeof entry?.configPath === "string" && entry.configPath)
    .map((entry) => [path.resolve(droidSettingsPath(home, entry.configPath)), droidDataDir(home, entry.dataDir || "")]));
  let removed = false;
  let failure = null;
  for (const file of await connectedConfigFiles(home, HARNESS.FACTORY, customPaths)) {
    try {
      removed = await removeDroidSavedProviderKeys({
        settingsPath: file,
        dataDir: dataDirFor.get(file) ?? droidDataDir(home),
        headerNames,
      }) || removed;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) {
    throw failure;
  }
  return removed;
}

/**
 * Remove saved provider keys (`x-anthropic-api-key`, `x-openai-api-key`) from
 * every enabled Fireworks harness that bakes them into its own config, so a
 * repeat `on` can't read them back. Never throws.
 *
 * `skipRunningIdes` leaves an IDE that is open alone (it rewrites its config
 * from memory and would drop the edit), reporting it in `skipped` only when
 * it still holds one of `headerNames`.
 * @param {string} home
 * @param {string[]} headerNames
 * @param {{ skipRunningIdes?: boolean, vscodeRunning?: () => boolean, includeDisabled?: boolean, opencodeSavedHeaders?: Record<string, string[]> }} [options]
 * @returns {Promise<{ updated: string[], failed: { label: string, id: string, recovery?: string, unreadableBackup?: boolean }[], skipped: { label: string, id: string }[] }>}
 */
export async function removeSavedProviderKeysFromHarnesses(home, headerNames, {
  skipRunningIdes = false,
  vscodeRunning = isVscodeRunning,
  includeDisabled = false,
  opencodeSavedHeaders,
} = {}) {
  // Explicit unset can still find independently owned settings when the global
  // config is damaged. Other sync operations must surface the read error.
  const config = await readGlobalConfig(home).catch((error) => {
    if (!includeDisabled) throw error;
    return null;
  });
  const harnesses = config?.harnesses ?? {};
  const targets = [
    {
      id: HARNESS.CLAUDE,
      label: "Claude Code",
      remove: () => removeClaudeSavedProviderKeys({ settingsPath: userSettingsPath(home), headerNames }),
    },
    {
      id: HARNESS.CODEX,
      label: "Codex",
      remove: () => removeCodexProviderKeysEverywhere(home, harnesses, headerNames),
    },
    {
      id: HARNESS.OPENCODE,
      label: "OpenCode",
      remove: async () => {
        let changed = false;
        let failure;
        const { files, incomplete } = await opencodeCleanupTargets(home, harnesses[HARNESS.OPENCODE]?.customPaths);
        for (const file of files) {
          try {
            const configPath = await opencodeCleanupFile(file);
            if (configPath) {
              changed = await removeOpencodeSavedProviderKeys({ configPath, headerNames, savedHeaders: opencodeSavedHeaders }) || changed;
            }
          } catch (error) {
            failure ??= error;
          }
        }
        if (failure) throw failure;
        if (incomplete) throw Object.assign(new Error("An OpenCode backup couldn't be read."), { unreadableBackup: true });
        return changed;
      },
    },
    {
      id: HARNESS.PI,
      label: "Pi",
      remove: () => removePiSavedProviderKeys({ modelsPath: piModelsPath(home), headerNames }),
    },
    {
      id: HARNESS.VSCODE,
      label: "VS Code",
      remove: () => removeVscodeSavedProviderKeys({ filePath: chatLanguageModelsPath({ home }), headerNames }),
      pending: () => removeVscodeSavedProviderKeys({ filePath: chatLanguageModelsPath({ home }), headerNames, dryRun: true }),
      running: vscodeRunning,
    },
    {
      id: HARNESS.COPILOT_CLI,
      label: "Copilot CLI",
      remove: () => removeCopilotCliSavedProviderKeys({ providersPath: copilotProvidersPath({ home }), headerNames }),
    },
    {
      id: HARNESS.DEEPSEEK,
      label: "DeepSeek Harness",
      remove: async () => {
        let changed = false;
        let failure;
        for (const group of await deepseekRecoveryInventory(home, harnesses.deepseek?.customPaths)) {
          const scopedTarget = group.backups[0] ?? group.fallbacks.values().next().value;
          try {
            if (scopedTarget) changed = await removeScopedDeepseekProviderKeys(scopedTarget.paths.settingsPath, headerNames, home) || changed;
          } catch (error) {
            failure ??= error;
          }
          let targets;
          try {
            targets = deepseekRecoveryTargets(group);
          } catch (error) {
            failure ??= error;
            continue;
          }
          for (const { paths } of targets) {
            try {
              changed = await removeDeepseekSavedProviderKeys({ ...paths, headerNames, scoped: false }) || changed;
            } catch (error) {
              if (!failure || error instanceof UnverifiedDeepseekProviderKeysError) failure = error;
            }
          }
        }
        if (failure) throw failure;
        return changed;
      },
    },
    {
      id: HARNESS.HERMES,
      label: "Hermes Agent",
      remove: () => removeHermesSavedProviderKeys({
        configPath: hermesConfigPath(home),
        dataDir: hermesDataDir(home),
        headerNames,
      }),
    },
    {
      id: HARNESS.FACTORY,
      label: "Factory Droid",
      // Every settings file Droid is connected at, not only the default:
      // a custom `--config-path` copy holds the same provider keys.
      remove: () => removeDroidProviderKeysEverywhere(home, harnesses, headerNames),
    },
  ];
  const updated = [];
  const failed = [];
  const skipped = [];
  for (const { id, label, remove, pending, running } of targets) {
    // Unset scrubs any harness Nexus knows about, enabled or not: a baked
    // key copy in a disabled harness's file is still a live credential on
    // disk. Codex backups and DeepSeek migration can establish ownership
    // even without a global config entry.
    const known = includeDisabled && (Object.hasOwn(harnesses, id) || id === HARNESS.CODEX || id === HARNESS.DEEPSEEK
      || (id === HARNESS.OPENCODE && (!config || Boolean(opencodeSavedHeaders))));
    if (!shouldSyncFireworksHarness(harnesses, id) && !known) {
      continue;
    }
    try {
      if (skipRunningIdes && running?.()) {
        if (await pending()) {
          skipped.push({ id, label });
        }
        continue;
      }
      if (await remove()) {
        updated.push(label);
      }
    } catch (error) {
      const hasRecovery = error instanceof UnverifiedDeepseekProviderKeysError || error instanceof CodexProviderCleanupError;
      failed.push({
        id,
        label,
        ...(hasRecovery ? { recovery: error.message } : {}),
        ...(error?.unreadableBackup ? { unreadableBackup: true } : {}),
      });
    }
  }
  return { updated, failed, skipped };
}

/**
 * Post-upgrade key reconciliation: rebake every enabled Fireworks harness
 * config to plaintext literals (including legacy env-reference auth), repair
 * a stale global `{env:FIREWORKS_API_KEY}` ref when keychain holds the secret,
 * and reconcile the shell hook (dropping the legacy Codex provider-key exports).
 *
 * Key-independent harness migrations live in `system/forward-migrations.mjs`.
 * Never throws.
 * @param {string} home
 * @returns {Promise<string[]>}
 */
export async function reconcileHarnessConfigOnUpgrade(home) {
  if (!home) {
    return [];
  }
  const notes = [];
  try {
    await migrateLegacyGlobalApiKey(home);
  } catch {
    // Best-effort: upgrade finalize must not abort after the git reset.
  }
  try {
    const fromKeychain = await tryReadKeychainSecret(home);
    if (fromKeychain) {
      const config = await readGlobalConfig(home);
      if (isEnvConfigRef(config.apiKey)) {
        await writeGlobalConfig(home, { apiKey: FIREWORKS_API_KEY_KEYCHAIN_REF });
      }
    }
  } catch {
    // Best-effort config repair — rebake may still use the keychain secret directly.
  }
  let key = "";
  try {
    key = (await tryReadKeychainSecret(home))?.trim()
      || (await resolveFireworksApiKeyValue({ home }));
  } catch {
    return notes;
  }
  if (key) {
    notes.push(...await syncBakedKeysAfterStore(home, key));
  }
  try {
    await reconcileShellEnvHook(home);
  } catch {
    // Best-effort shell reconcile — never fail upgrade over ~/.bashrc I/O.
  }
  return notes;
}
