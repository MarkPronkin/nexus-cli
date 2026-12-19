import path from "node:path";
import process from "node:process";
import { isWindowsUncPath } from "../io/safe-read.mjs";
import {
  resolveDataDir,
  userSettingsPath,
} from "../harnesses/claude/core.mjs";
import {
  codexConfigPath,
  codexCatalogPath,
  codexDataDir,
} from "../harnesses/codex/core.mjs";
import {
  assertNotDeepseekUncPath,
  assertUnlinkedDeepseekWindowsDirectories,
  DeepseekProfileClaimSkipError,
  deepseekBackupMayExist,
  deepseekCredentialsPath,
  deepseekDataDir,
  deepseekDirectoryIdentity,
  deepseekNexusProfile,
  deepseekPathIdentity,
  deepseekSettingsPath,
  isDeepseekUncPath,
  isDeepseekProfileClaimedBy,
  unverifiedLegacyDeepseekReason,
  verifiedDeepseekDirectory,
} from "../harnesses/deepseek/core.mjs";
import { DEEPSEEK_HOME_RELATIVE_DIR } from "../harnesses/deepseek/constants.mjs";
import { hermesConfigPath, hermesDataDir } from "../harnesses/hermes/core.mjs";
import { droidDataDir, droidSettingsPath } from "../harnesses/droid/core.mjs";
import {
  opencodeConfigPath,
  opencodeDataDir,
} from "../harnesses/opencode/core.mjs";
import {
  piAuthPath,
  piDataDir,
  piModelsPath,
  piSettingsPath,
} from "../harnesses/pi/core.mjs";
import { cursorStateDbPath, cursorDataDir } from "../harnesses/cursor/core.mjs";
import { chatLanguageModelsPath, vscodeDataDir, vscodeStateDbPath } from "../harnesses/vscode/core.mjs";
import { copilotDataDir } from "../harnesses/copilot-app/core.mjs";
import { copilotDataDbPath } from "../harnesses/copilot-app/sqlite.mjs";
import {
  copilotCliDataDir,
  copilotProvidersPath,
  copilotSettingsPath,
} from "../harnesses/copilot-cli/config.mjs";

/** @typedef {import("./types.mjs").HarnessContext} HarnessContext */

/**
 * @param {HarnessContext} ctx
 */
export function claudePathsFor(ctx) {
  return {
    settingsPath: userSettingsPath(ctx.home, ctx.settingsPath),
    dataDir: resolveDataDir({ home: ctx.home, dataDir: ctx.dataDir }),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function opencodePathsFor(ctx) {
  return {
    configPath: opencodeConfigPath(ctx.home, ctx.configPath),
    dataDir: opencodeDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function codexPathsFor(ctx, platform = process.platform) {
  if (!ctx.configPath && ctx.codexHome && (isWindowsUncPath(ctx.codexHome, platform)
    || isWindowsUncPath(path.resolve(ctx.codexHome), platform))) {
    throw new Error("CODEX_HOME must be a local directory. Use --config-path to select a network path explicitly.");
  }
  const configPath = codexConfigPath(ctx.home, ctx.configPath
    || (ctx.codexHome && path.resolve(ctx.codexHome, "config.toml")));
  return {
    configPath,
    dataDir: codexDataDir(ctx.home, ctx.dataDir),
    catalogPath: codexCatalogPath(ctx.home, ctx.catalogPath, configPath),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function piPathsFor(ctx) {
  const settingsPath = piSettingsPath(ctx.home, ctx.settingsPath || ctx.configPath);
  return {
    settingsPath,
    authPath: piAuthPath(ctx.home, "", settingsPath),
    modelsPath: piModelsPath(ctx.home, settingsPath),
    dataDir: piDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function cursorPathsFor(ctx) {
  return {
    dbPath: cursorStateDbPath({ home: ctx.home, dbPath: ctx.dbPath }),
    dataDir: cursorDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function vscodePathsFor(ctx) {
  return {
    vscodePath: chatLanguageModelsPath({ home: ctx.home, vscodePath: ctx.vscodePath }),
    stateDbPath: vscodeStateDbPath({ home: ctx.home, vscodePath: ctx.vscodePath }),
    dataDir: vscodeDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function copilotAppPathsFor(ctx) {
  return {
    dbPath: copilotDataDbPath({ home: ctx.home, dbPath: ctx.dbPath }),
    dataDir: copilotDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * The CLI harness's paths live in its own data dir so its backup can never
 * collide with the desktop harness's.
 * @param {HarnessContext} ctx
 */
export function copilotCliPathsFor(ctx) {
  return {
    providersPath: copilotProvidersPath({ home: ctx.home, providersPath: ctx.providersPath }),
    settingsPath: copilotSettingsPath({ home: ctx.home }),
    dataDir: copilotCliDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function deepseekPathsFor(ctx) {
  const settingsPath = deepseekSettingsPath(ctx.home, ctx.configPath);
  return {
    settingsPath,
    credentialsPath: deepseekCredentialsPath(ctx.home, { settingsPath }),
    dataDir: deepseekDataDir(ctx.home, ctx.dataDir),
  };
}

export function deepseekEnvironmentPathOverride(ctx) {
  if (!process.env.DSH_HOME?.trim()) return null;
  const ambient = path.resolve(deepseekSettingsPath(ctx.home));
  const usual = path.resolve(ctx.home, DEEPSEEK_HOME_RELATIVE_DIR, "settings.yaml");
  if (ambient === usual || path.resolve(deepseekPathsFor(ctx).settingsPath) !== ambient) return null;
  return { configPath: ambient, ...(ctx.dataDir ? { dataDir: path.resolve(ctx.dataDir) } : {}) };
}

export function canonicalDeepseekPaths(paths) {
  const { settingsPath, credentialsPath, dataDir } = paths;
  for (const file of [settingsPath, credentialsPath, dataDir]) assertNotDeepseekUncPath(file);
  const directory = verifiedDeepseekDirectory(path.dirname(settingsPath), { requireTrusted: true });
  const configPath = path.join(directory, path.basename(settingsPath));
  return {
    settingsPath: configPath,
    credentialsPath: deepseekCredentialsPath("", { settingsPath: configPath }),
    dataDir: verifiedDeepseekDirectory(dataDir, { requireTrusted: true }),
  };
}

export async function assertNoDeepseekAliasBackup(raw, paths) {
  if (path.resolve(raw.settingsPath) !== paths.settingsPath
    && await deepseekBackupMayExist(paths.dataDir, raw.settingsPath)) {
    throw new Error("Cannot verify a legacy DeepSeek home reached through an alias: its backup was recorded against the alias and may belong to a previous target. Recover using the original backup and a verified home.");
  }
}

export function deepseekCanonicalPathOverride(settingsPath, overrides, profile = deepseekNexusProfile(settingsPath)) {
  const canonical = path.join(path.dirname(profile.home), path.basename(settingsPath));
  return canonical === path.resolve(settingsPath) ? {} : { ...overrides, configPath: canonical };
}

export function deepseekRestoreOverrides(home, recorded = [], { includeAmbient = true } = {}) {
  const candidates = [...(includeAmbient ? [{}] : []), { configPath: path.join(home, DEEPSEEK_HOME_RELATIVE_DIR, "settings.yaml") }, ...recorded];
  const seen = new Set();
  return candidates.filter((overrides) => {
    const { settingsPath, dataDir } = deepseekPathsFor({ home, ...overrides });
    const id = JSON.stringify([path.resolve(settingsPath), path.resolve(dataDir)]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function deepseekSettingsIdentity(file) {
  const identity = deepseekPathIdentity(file);
  return JSON.stringify([deepseekPathIdentity(path.dirname(file)), identity === file ? path.basename(file) : identity]);
}

async function assertDeepseekSettingsIdentityPath(file) {
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(path.dirname(file));
}

export async function deepseekRecoveryInventory(home, recorded, { onClaimSkip, keyOnly = false } = {}) {
  const byHome = new Map();
  const knownSettings = new Set();
  const seenBackups = new Set();
  try {
    const canonicalHome = verifiedDeepseekDirectory(home, { requireTrusted: true });
    const settingsPath = path.join(canonicalHome, DEEPSEEK_HOME_RELATIVE_DIR, "settings.yaml");
    await assertDeepseekSettingsIdentityPath(settingsPath);
    knownSettings.add(deepseekSettingsIdentity(settingsPath));
  } catch {
    // The inventory below reports the untrusted default path explicitly.
  }
  for (const overrides of deepseekRestoreOverrides(home, recorded, { includeAmbient: false })) {
    const raw = deepseekPathsFor({ home, ...overrides });
    try {
      const { settingsPath } = canonicalDeepseekPaths(raw);
      if (path.resolve(raw.settingsPath) === settingsPath) {
        await assertDeepseekSettingsIdentityPath(settingsPath);
        knownSettings.add(deepseekSettingsIdentity(settingsPath));
      }
    } catch {
      // The inventory below reports the failure for this path explicitly.
    }
  }
  const unbackedUnverified = [];
  let potentialOverlap;
  for (const overrides of deepseekRestoreOverrides(home, recorded)) {
    const raw = deepseekPathsFor({ home, ...overrides });
    let paths = raw;
    let pathError;
    let uncheckedWindowsParent = false;
    try {
      paths = canonicalDeepseekPaths(raw);
      uncheckedWindowsParent = process.platform === "win32";
      await assertDeepseekSettingsIdentityPath(paths.settingsPath);
      uncheckedWindowsParent = false;
    } catch (error) {
      pathError = error;
    }
    const unc = [paths.settingsPath, paths.credentialsPath, paths.dataDir].some(isDeepseekUncPath);
    const alias = path.resolve(raw.settingsPath) !== paths.settingsPath;
    let directory = path.dirname(paths.settingsPath);
    if (pathError && !unc) {
      try {
        directory = deepseekDirectoryIdentity(path.resolve(directory));
      } catch {
        // A resolution failure cannot establish overlap with another home.
      }
    }
    const key = pathError ? (unc ? paths.settingsPath : directory) : deepseekPathIdentity(directory);
    const candidate = {
      overrides: {
        ...overrides,
        ...(alias ? { configPath: paths.settingsPath } : {}),
        ...(path.resolve(raw.dataDir) !== paths.dataDir ? { dataDir: paths.dataDir } : {}),
      },
      paths,
      ambient: !overrides.configPath,
    };
    const entry = byHome.get(key) ?? { fallbacks: new Map(), backups: [], backupFailures: [] };
    const name = pathError ? undefined : deepseekSettingsIdentity(paths.settingsPath);
    const known = knownSettings.has(name);
    if (known && !pathError && !entry.fallbacks.has(name)) entry.fallbacks.set(name, candidate);
    try {
      if (pathError) {
        if (uncheckedWindowsParent && await deepseekBackupMayExist(paths.dataDir, paths.settingsPath).catch(() => true)) {
          potentialOverlap ??= candidate;
        }
        throw pathError;
      }
      if (alias) await assertNoDeepseekAliasBackup(raw, paths);
      if (await deepseekBackupMayExist(paths.dataDir, paths.settingsPath)) {
        const id = JSON.stringify([paths.settingsPath, paths.dataDir]);
        if (!seenBackups.has(id)) entry.backups.push(candidate);
        seenBackups.add(id);
      } else if (!known) {
        unbackedUnverified.push({ key, name, candidate, alias });
      }
    } catch (error) {
      entry.backupFailures.push({ candidate, error });
    }
    if (entry.fallbacks.size || entry.backups.length || entry.backupFailures.length) byHome.set(key, entry);
  }
  for (const { key, name, candidate, alias } of unbackedUnverified) {
    if (byHome.get(key)?.fallbacks.has(name)) continue;
    const { settingsPath, credentialsPath } = candidate.paths;
    const reason = await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath, { keyOnly });
    const entry = byHome.get(key) ?? { fallbacks: new Map(), backups: [], backupFailures: [] };
    const claimed = await isDeepseekProfileClaimedBy(settingsPath, home).catch((error) => {
      if (error instanceof DeepseekProfileClaimSkipError) onClaimSkip?.(error);
      return false;
    });
    if (claimed) {
      entry.fallbacks.set(name, candidate);
      byHome.set(key, entry);
    }
    if (reason) {
      const homeDescription = alias ? "A linked" : "An unregistered";
      entry.backupFailures.push({ candidate, error: new Error(`${homeDescription} DeepSeek home may still contain legacy credentials: ${reason}. Review the shared files, remove stale copies, and rotate affected keys before retrying.`) });
      byHome.set(key, entry);
    }
  }
  if (potentialOverlap) {
    for (const entry of byHome.values()) {
      if (!entry.backups.length || entry.backupFailures.length) continue;
      entry.backupFailures.push({
        candidate: entry.backups[0],
        error: new Error(`Cannot replay a DeepSeek backup while the backup for ${JSON.stringify(potentialOverlap.paths.settingsPath)} may target the same home through an unverified Windows directory. Restore the original paths or resolve the backups individually.`),
      });
    }
  }
  return [...byHome.values()];
}

export function deepseekRecoveryTargets({ fallbacks, backups, backupFailures }) {
  if (backupFailures.length) {
    throw new AggregateError(backupFailures.map(({ error }) => error), backupFailures.map(({ candidate, error }) =>
      `Couldn't verify DeepSeek recovery for ${JSON.stringify(candidate.paths.settingsPath)} (backup directory ${JSON.stringify(candidate.paths.dataDir)}): ${error.message}`).join("; "));
  }
  if (backups.length > 1) {
    throw new Error("Multiple DeepSeek backups target the same shared home. Use the original --config-path and --data-dir to resolve them individually.");
  }
  const [backed] = backups;
  const backedName = backed && deepseekSettingsIdentity(backed.paths.settingsPath);
  return [...backups, ...[...fallbacks].filter(([name]) => name !== backedName).map(([, target]) => target)];
}

/**
 * @param {HarnessContext} ctx
 */
export function hermesPathsFor(ctx) {
  return {
    configPath: hermesConfigPath(ctx.home, ctx.configPath),
    dataDir: hermesDataDir(ctx.home, ctx.dataDir),
  };
}

/**
 * @param {HarnessContext} ctx
 */
export function droidPathsFor(ctx) {
  return {
    settingsPath: droidSettingsPath(ctx.home, ctx.configPath),
    dataDir: droidDataDir(ctx.home, ctx.dataDir),
  };
}

/** Per-harness path-override fields + the flag to suggest in the error message. */
const HOME_VALIDATION = {
  claude: { fields: ["settingsPath"], flag: "--settings-path" },
  "claude-desktop": { fields: [], flag: "--home" },
  opencode: { fields: ["configPath"], flag: "--config-path" },
  codex: { fields: ["configPath"], flag: "--config-path" },
  pi: { fields: ["settingsPath", "configPath"], flag: "--settings-path" },
  cursor: { fields: ["dbPath"], flag: "--db-path" },
  "copilot-app": { fields: ["dbPath"], flag: "--db-path" },
  "copilot-cli": { fields: ["providersPath"], flag: "--providers-path" },
  vscode: { fields: ["vscodePath"], flag: "--vscode-path" },
  copilot: { fields: ["dbPath"], flag: "--db-path" },
  deepseek: { fields: ["configPath"], flag: "--config-path" },
  hermes: { fields: ["configPath"], flag: "--config-path" },
  factory: { fields: ["configPath"], flag: "--config-path" },
};

/** The flag that sets each path-override field, for "re-run" hints. */
const PATH_OVERRIDE_FLAGS = {
  configPath: "--config-path",
  settingsPath: "--settings-path",
  dbPath: "--db-path",
  providersPath: "--providers-path",
  vscodePath: "--vscode-path",
  dataDir: "--data-dir",
};

/**
 * The file-path overrides `ctx` sets for `harnessId` (`--config-path` and
 * friends), as absolute paths; empty when the harness uses its defaults.
 * @param {Partial<HarnessContext>} ctx
 * @param {string} harnessId
 * @returns {Record<string, string>}
 */
export function harnessPathOverrides(ctx, harnessId) {
  if (harnessId === "codex" && ctx.codexHome && !ctx.configPath) {
    ctx = { ...ctx, configPath: codexPathsFor(ctx).configPath };
  }
  const fields = HOME_VALIDATION[harnessId]?.fields ?? [];
  const set = (field) => typeof ctx[field] === "string" && ctx[field];
  const overrides = fields.filter(set);
  // `--data-dir` goes with the file it backs up (a key refresh may update
  // the backup there), but alone it doesn't make a separate config.
  if (overrides.length && set("dataDir")) overrides.push("dataDir");
  return Object.fromEntries(overrides.map((field) => [field, path.resolve(ctx[field])]));
}

/**
 * `ctx` with every path override for `harnessId` cleared: its default config.
 * @template {Partial<HarnessContext>} T
 * @param {T} ctx
 * @param {string} harnessId
 * @returns {T}
 */
export function withoutPathOverrides(ctx, harnessId) {
  const fields = [...(HOME_VALIDATION[harnessId]?.fields ?? []), "dataDir"];
  if (harnessId === "codex" && ctx.codexHome) fields.push("codexHome");
  return { ...ctx, ...Object.fromEntries(fields.map((field) => [field, ""])) };
}

const WINDOWS_UNSAFE_SHELL_CHARS = /[\u0000-\u001f\u007f-\u009f&|<>^%"!`$]/;
const WINDOWS_UNQUOTED_SAFE = /^[A-Za-z0-9_.:/\\-]+$/;

export function isSafeWindowsShellArg(value) {
  return typeof value === "string"
    && value.length > 0
    && !WINDOWS_UNSAFE_SHELL_CHARS.test(value)
    && !value.endsWith("\\");
}

/**
 * Shell-quote a path for a copy-paste hint: single quotes on POSIX, double
 * quotes on Windows (or `null` when a Windows value contains shell
 * metacharacters that cannot be safely quoted for cmd.exe/PowerShell).
 * @param {string} value
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
export function shellQuote(value, { platform = process.platform } = {}) {
  if (platform === "win32") {
    if (!isSafeWindowsShellArg(value)) {
      return null;
    }
    return WINDOWS_UNQUOTED_SAFE.test(value) ? value : `"${value}"`;
  }
  return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The flags that reproduce `overrides`, e.g. `--config-path /work/config.toml`.
 * On Windows, returns `""` when any override value contains shell
 * metacharacters so callers fall back to bare recovery commands.
 * @param {Record<string, string>} overrides
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
export function pathOverrideFlags(overrides, { platform = process.platform } = {}) {
  const entries = Object.entries(overrides).filter(([field]) => PATH_OVERRIDE_FLAGS[field]);
  const parts = [];
  for (const [field, value] of entries) {
    if (typeof value !== "string" || !value) {
      continue;
    }
    const quoted = shellQuote(value, { platform });
    if (quoted === null) {
      return "";
    }
    parts.push(`${PATH_OVERRIDE_FLAGS[field]} ${quoted}`);
  }
  return parts.join(" ");
}

export function codexModelSwitchTarget(ctx, model) {
  const flags = [];
  const defaultHome = process.env.HOME || "";
  // Even --home "$HOME" overrides CODEX_HOME. Omitting it can send the
  // recovery command to a different profile.
  const overridesCodexHome = !ctx.configPath && !ctx.codexHome && process.env.CODEX_HOME?.trim();
  if (ctx.home && (overridesCodexHome || !defaultHome || path.resolve(ctx.home) !== path.resolve(defaultHome))) {
    flags.push("--home");
  }
  if (ctx.configPath) flags.push("--config-path");
  if (ctx.dataDir) flags.push("--data-dir");
  const safeModel = /^[\w][\w./-]*$/.test(model);
  const target = `\`nexus codex on --model ${safeModel ? model : "MODEL"}\``;
  const options = flags.length ? ` with the same ${flags.map((flag) => `\`${flag}\``).join(", ")} values` : "";
  return target + options + (safeModel ? "" : ", replacing MODEL with your chosen model");
}

/**
 * @param {HarnessContext} ctx
 * @param {"claude" | "opencode" | "codex" | "pi" | "cursor" | "vscode" | "copilot" | "deepseek" | "hermes" | "factory"} harnessId
 */
export function ensureHomeForHarness(ctx, harnessId) {
  const req = HOME_VALIDATION[harnessId] ?? HOME_VALIDATION.claude;
  const hasOverride = req.fields.some((field) => ctx[field]);
  if (!hasOverride && !ctx.home) {
    throw new Error(`HOME is not set; pass --home or ${req.flag}`);
  }
}
