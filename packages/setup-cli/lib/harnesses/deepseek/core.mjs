import { ensurePrivateParent } from "../../io/private-files.mjs";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, lstat, stat, unlink } from "node:fs/promises";
import { constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { isAlias, isMap, isSeq, parseDocument, stringify, visit } from "yaml";
import {
  defaultMainModel,
  dropRetiredModelId,
  isGemini4NeonModelId,
  isRetiredModelId,
  normalizeModelId,
  shortFireworksModelRef,
} from "../../fireworks/model-id.mjs";
import { isAutoModelId, resolveFireworksCatalog } from "../../fireworks/model-specs.mjs";
import { autoDisplayName, prettyModelName, warmServerlessPricingCache } from "../../fireworks/models.mjs";
import { resolveManagedDisplayName } from "../../fireworks/model-display.mjs";
import { planModelList } from "../../harness/catalog-refresh.mjs";
import { writeJson } from "../../io/json.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { ANTHROPIC_BYOK_HEADER, omitHeaders, OPENAI_BYOK_HEADER } from "../../firerouter/core.mjs";
import { MISSING_FIREWORKS_API_KEY_MESSAGE } from "../../keys/key-type.mjs";
import { deepseekPosixWritableByOthers } from "./posix-permissions.mjs";
import {
  DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID,
  DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN,
  DEEPSEEK_API_KEY_ENV,
  DEEPSEEK_DATA_RELATIVE_DIR,
  DEEPSEEK_DEFAULT_MODEL_NS,
  DEEPSEEK_FIREWORKS_BASE_URL,
  DEEPSEEK_FIREWORKS_PROVIDER_ID,
  DEEPSEEK_HOME_RELATIVE_DIR,
  DEEPSEEK_LLM_PI_AI_ENTRY_ID,
  DEEPSEEK_LLM_PI_AI_NS,
  DEEPSEEK_LLM_PI_AI_PLUGIN,
  DEEPSEEK_PROFILE_PATCH_FILENAME,
  DEEPSEEK_PROFILE_ROOT_FILENAME,
  DEEPSEEK_PROFILES_DIRNAME,
} from "./constants.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { assertPrivateDeepseekWindowsAcl } from "./windows-acl.mjs";
import { assertNoDeepseekMacAclGrants, verifyDeepseekMacAliasAcl } from "./macos-acl.mjs";

export {
  DEEPSEEK_API_KEY_ENV,
  DEEPSEEK_DATA_RELATIVE_DIR,
  DEEPSEEK_FIREWORKS_BASE_URL,
  DEEPSEEK_FIREWORKS_PROVIDER_ID,
} from "./constants.mjs";

export const DEEPSEEK_NEXUS_PROFILE = "nexus";
const MAX_DEEPSEEK_FILE_BYTES = 16 * 1024 * 1024;
const NEXUS_CREDENTIAL_REF = "NEXUS_DSH_FIREWORKS_API_KEY";
const PROVIDER_KEY_HEADERS = [ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER];
const NEXUS_PROFILE_MANIFEST = {
  name: "dsh-profile-nexus",
  private: true,
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
};

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/** Resolve DeepSeek Harness home: `$DSH_HOME`, else `~/.dsh`. */
function deepseekHomePath(home) {
  const fromEnv = process.env.DSH_HOME?.trim();
  return fromEnv || path.join(home, DEEPSEEK_HOME_RELATIVE_DIR);
}

export function deepseekSettingsPath(home, settingsPath = "") {
  return settingsPath || path.join(deepseekHomePath(home), "settings.yaml");
}

/**
 * Credentials sit beside settings when `--config-path` overrides settings.
 * @param {string} home
 * @param {{ settingsPath?: string, credentialsPath?: string }} [opts]
 */
export function deepseekCredentialsPath(home, opts = {}) {
  if (opts.credentialsPath) {
    return opts.credentialsPath;
  }
  if (opts.settingsPath) {
    return path.join(path.dirname(opts.settingsPath), ".credentials.yaml");
  }
  return path.join(deepseekHomePath(home), ".credentials.yaml");
}

/**
 * Launch-time fallback dsh reads on every boot, including profiles like
 * `headless` that disable the managed-credentials plugin: the `.env` beside
 * the credentials document is its last resolution layer.
 * @param {string} credentialsPath
 */
export function deepseekEnvPath(credentialsPath) {
  return path.join(path.dirname(credentialsPath), ".env");
}

export function deepseekDataDir(home, dataDir = "") {
  return dataDir || path.join(home, DEEPSEEK_DATA_RELATIVE_DIR);
}

export function deepseekBackupPath(dataDir, settingsPath) {
  const key = createHash("sha256").update(path.resolve(settingsPath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `settings-backup.${key}.json`);
}

export async function hasDeepseekSettingsBackups(dataDir) {
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(dataDir);
  const directories = [dataDir];
  while (directories.length) {
    const dir = directories.pop();
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (/^settings-backup\.[0-9a-f]{16}\.json$/.test(entry.name)) return true;
      if (entry.isDirectory()) directories.push(path.join(dir, entry.name));
    }
  }
  return false;
}

export function deepseekNexusProfile(settingsPath) {
  assertNotDeepseekUncPath(settingsPath);
  const home = path.join(verifiedDeepseekDirectory(path.dirname(settingsPath)), "nexus");
  const dir = path.join(home, DEEPSEEK_PROFILES_DIRNAME, DEEPSEEK_NEXUS_PROFILE);
  return {
    home,
    dir,
    manifestPath: path.join(dir, "package.json"),
    patchPath: path.join(dir, DEEPSEEK_PROFILE_PATCH_FILENAME),
    credentialsPath: path.join(dir, ".credentials.yaml"),
    ownerPath: path.join(dir, ".nexus-managed"),
  };
}

export function isDeepseekUncPath(file) {
  return process.platform === "win32" && /^[\\/]{2}/.test(file);
}

export function deepseekPathIdentity(file) {
  if (process.platform === "win32" && !isDeepseekUncPath(file)) {
    try {
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if ((info?.isFile() || info?.isDirectory()) && info.ino) return `win:${info.dev}:${info.ino}`;
    } catch {
      // An unreadable path cannot establish identity with a different spelling.
    }
  }
  return file;
}

export function assertNotDeepseekUncPath(file) {
  if (isDeepseekUncPath(file)) {
    throw new Error("DeepSeek requires a local Windows path; UNC paths are not supported.");
  }
}

export function deepseekDirectoryIdentity(dir) {
  if (process.platform === "win32") return dir;
  try {
    return realpathSync.native(dir);
  } catch (error) {
    if (["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(error.code)) return dir;
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(dir);
    return parent === dir ? dir : path.join(deepseekDirectoryIdentity(parent), path.basename(dir));
  }
}

export function verifiedDeepseekDirectory(directory, { requireTrusted = false } = {}) {
  const original = path.resolve(directory);
  const canonical = deepseekDirectoryIdentity(original);
  if (original === canonical) return original;
  const root = path.parse(original).root;
  const uid = process.geteuid();
  const files = new Set([root]);
  let current = root;
  let parts = original.slice(root.length).split(path.sep);
  let links = 0;
  const unsafe = () => {
    if (requireTrusted) throw new Error("Cannot verify a trusted DeepSeek home or backup directory reached through an alias.");
    return original;
  };
  try {
    while (parts.length) {
      const part = parts.shift();
      if (!part || part === ".") continue;
      if (part === "..") {
        current = path.dirname(current);
        continue;
      }
      const entry = path.join(current, part);
      const info = lstatSync(entry, { throwIfNoEntry: false });
      if (!info) {
        if (deepseekPosixWritableByOthers(lstatSync(current), current)) return unsafe();
        if (parts.includes("..")) return unsafe();
        current = path.join(entry, ...parts);
        break;
      }
      if (files.size >= 256 || (info.uid !== 0 && info.uid !== uid)) return unsafe();
      files.add(entry);
      if (info.isSymbolicLink()) {
        if (++links > 40) return unsafe();
        const target = readlinkSync(entry);
        if (path.isAbsolute(target)) current = root;
        parts = [...target.split(path.sep), ...parts];
      } else {
        if (!info.isDirectory() || ((entry === canonical || !(info.mode & 0o1000)) && deepseekPosixWritableByOthers(info, entry))) return unsafe();
        current = entry;
      }
    }
    if (current !== canonical || deepseekDirectoryIdentity(original) !== current) return unsafe();
    const destination = lstatSync(canonical, { throwIfNoEntry: false });
    if (destination && (!destination.isDirectory() || destination.uid !== uid)) return unsafe();
    if (process.platform === "darwin" && !verifyDeepseekMacAliasAcl([...files])) return unsafe();
    return canonical;
  } catch {
    return unsafe();
  }
}

async function assertNexusProfileDirectory(profile, { required = false } = {}) {
  const sharedHome = path.dirname(profile.home);
  const ancestors = [sharedHome];
  while (path.dirname(ancestors[0]) !== ancestors[0]) ancestors.unshift(path.dirname(ancestors[0]));
  const windows = process.platform === "win32";
  const aclTargets = [];
  let profileExists = false;
  for (const dir of [...ancestors, profile.home, path.dirname(profile.dir), profile.dir]) {
    const info = await lstat(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info) {
      if (required) throw new Error("The Nexus DeepSeek profile directory disappeared.");
      break;
    }
    if (!info.isDirectory()) throw new Error("The Nexus DeepSeek profile path is not a directory.");
    profileExists = dir === profile.dir;
    const ancestor = dir !== sharedHome && ancestors.includes(dir);
    aclTargets.push({ path: dir, kind: ancestor ? "ancestor" : dir === sharedHome ? "shared" : "private" });
    if (windows) continue;
    const allowRoot = ancestors.includes(dir);
    const sticky = ancestor && (info.mode & 0o1000) !== 0;
    if ((info.uid !== process.geteuid() && !(allowRoot && info.uid === 0))
      || (!sticky && deepseekPosixWritableByOthers(info, dir))) {
      throw new Error("The Nexus DeepSeek profile directories must be owned by you and not writable by other users.");
    }
    if (!allowRoot && (info.mode & 0o077)) {
      throw new Error("The Nexus DeepSeek profile directories must not be accessible to other users.");
    }
  }
  if (profileExists) {
    for (const file of [profile.credentialsPath, profile.patchPath, profile.manifestPath, profile.ownerPath,
      path.join(profile.dir, DEEPSEEK_PROFILE_ROOT_FILENAME)]) {
      const info = await lstat(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!info) continue;
      if (!info.isFile()) throw new Error("DeepSeek configuration must be a regular file.");
      aclTargets.push({ path: file, kind: "private" });
      if (windows) continue;
      if (info.uid !== process.geteuid() || deepseekPosixWritableByOthers(info, file)) {
        throw new Error("The Nexus DeepSeek profile files must be owned by you and not writable by other users.");
      } else if (file === profile.credentialsPath && (info.mode & 0o077)) {
        throw new Error("The Nexus DeepSeek credential file must not be accessible to other users.");
      }
    }
  }
  if (windows) await assertPrivateDeepseekWindowsAcl(aclTargets);
  if (process.platform === "darwin") await assertNoDeepseekMacAclGrants(aclTargets.map(({ path: file }) => file));
}

/**
 * @param {string} raw
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function parseYamlMapping(raw, label) {
  if (!raw.trim()) {
    return {};
  }
  const data = parseDeepseekYaml(raw, `DeepSeek Harness ${label}`);
  if (data === null || data === undefined) {
    return {};
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`DeepSeek Harness ${label} must be a mapping`);
  }
  return /** @type {Record<string, unknown>} */ (data);
}

function parseDeepseekSettings(raw) {
  return parseYamlMapping(raw, "settings.yaml");
}

/**
 * Credentials parse covering both layouts: the pre-release flat mapping
 * (`FIREWORKS_API_KEY: <key>` at the top level — what older Nexus builds and
 * dsh <=0.1.7 wrote) and the version-1 document dsh 0.2+ manages
 * (`version: 1` with env refs nested under `refs:`). `records:` entries are
 * scoped record credentials, not env refs — `apiKeyEnv` lookups only ever
 * consult `refs`, so they stay untouched here.
 */
export function parseDeepseekCredentials(raw) {
  const doc = parseYamlMapping(raw, ".credentials.yaml");
  const refs = doc.version === 1 ? (asPlainObject(doc.refs) ?? {}) : doc;
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(refs)) {
    if (typeof value === "string" && value.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Render the version-1 credentials document dsh 0.2+ reads natively. Flat
 * documents upgrade in place: every existing env-name key folds under `refs:`.
 * A `records:` section survives verbatim; unknown top-level keys are dropped
 * because dsh warns-and-ignores them anyway.
 * @param {string} existingRaw raw file contents (may be empty)
 * @param {Record<string, string>} credentials env ref name -> value
 */
function serializeDeepseekCredentials(existingRaw, credentials) {
  /** @type {Record<string, unknown>} */
  const next = { version: 1, refs: credentials };
  if (existingRaw.trim()) {
    try {
      const doc = parseYamlMapping(existingRaw, ".credentials.yaml");
      if (doc.version === 1 && doc.records !== undefined) {
        next.records = doc.records;
      }
    } catch {
      // Unparseable user document — replace rather than guess at merging it.
    }
  }
  return serializeYaml(next);
}

/** Upsert one `NAME=value` line in dotenv text, preserving every other line. */
export function upsertEnvAssignment(raw, name, value) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  const idx = lines.findIndex((line) => re.test(line));
  const line = `${name}=${value}`;
  if (idx >= 0) {
    lines[idx] = line;
  } else {
    lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

/** The value of the first `NAME=value` line in dotenv text, or "" when absent. */
export function readEnvAssignment(raw, name) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=(.*)$`);
  for (const line of raw.split(/\r\n?|\n/)) {
    const match = re.exec(line);
    if (match) {
      return match[1].trim().replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  return "";
}

/** Drop every `NAME=` / `export NAME=` line; empty output means delete the file. */
export function stripEnvAssignment(raw, name) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  return deepseekEnvLines(raw).filter((line) => !re.test(line)).join("");
}

function deepseekEnvLines(raw) {
  return raw.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? [];
}

function deepseekEnvAssignments(raw, name) {
  const matched = [];
  const lines = deepseekEnvLines(raw);
  for (let i = 0; i < lines.length; i++) {
    const line = i === 0 ? lines[i].replace(/^\uFEFF/, "") : lines[i];
    const assignment = /^[ \t]*(?:export[ \t]+)?([^#=\r\n]+?)\s*=[ \t]*/.exec(line);
    if (!assignment) continue;
    const start = i;
    const variable = assignment[1].trim();
    const value = line.slice(assignment[0].length);
    const quote = value[0];
    if (quote === "'" || quote === '"' || quote === "`") {
      if (value.indexOf(quote, 1) < 0) {
        do {
          i++;
        } while (i < lines.length && !lines[i].includes(quote));
        if (i === lines.length || variable === name) {
          throw new Error("Cannot verify a multiline or unterminated assignment in the shared DeepSeek environment file. Review it before retrying.");
        }
      }
    }
    if (name === undefined || variable === name) {
      matched.push({ index: start, line: line + lines.slice(start + 1, i + 1).join(""), variable });
    }
  }
  return matched;
}

function readLegacyDeepseekEnvKey(raw) {
  const lines = deepseekEnvAssignments(raw, DEEPSEEK_API_KEY_ENV);
  if (lines.length > 1) {
    throw new Error("Cannot verify ownership of multiple Fireworks assignments in the shared DeepSeek environment file. Review them and remove stale Nexus entries before retrying.");
  }
  const line = lines[0]?.line.trim().replace(/^export\s+/, "");
  if (!line) return "";
  return parseEnv(line)[DEEPSEEK_API_KEY_ENV] ?? "";
}

function fireworksProvider(settings) {
  const providers = asPlainObject(asPlainObject(settings[DEEPSEEK_LLM_PI_AI_NS])?.providers);
  return asPlainObject(providers?.[DEEPSEEK_FIREWORKS_PROVIDER_ID]);
}

function hasScopedProviderKeys(entries, headerNames = PROVIDER_KEY_HEADERS) {
  return [...patchFireworksProviders(entries, { allowUnverified: true })].some((provider) =>
    omitHeaders(provider.headers, headerNames));
}

function assertNoUnverifiedScopedProviderKeys(entries, headerNames) {
  if (hasScopedProviderKeys(entries, headerNames)) {
    throw new UnverifiedDeepseekProviderKeysError("the Nexus DeepSeek profile");
  }
}

export async function removeScopedDeepseekProviderKeys(settingsPath, headerNames, installationHome) {
  const profile = deepseekNexusProfile(settingsPath);
  if (!await mayExist(profile.dir)) return false;
  await assertNexusProfileDirectory(profile);
  const marker = (await readDeepseekRegularFile(profile.ownerPath)).raw;
  if (isForeignDeepseekProfileMarker(marker, installationHome)) return false;
  const owned = NEXUS_PROFILE_MARKER.test(marker);
  if (!owned && (await readDeepseekProfileDirectory(profile)).some((file) => isDeepseekWriteTemp(file, profile.patchPath))) {
    throw new UnverifiedDeepseekProviderKeysError("an interrupted write to the Nexus DeepSeek profile");
  }
  const removedInterrupted = owned && await removeInterruptedDeepseekWrites(profile, [profile.patchPath]);
  const patch = await readDeepseekProfilePatch(profile.patchPath);
  let changed = false;
  for (const provider of patchFireworksProviders(patch.entries, { allowUnverified: true })) {
    if (owned && isScopedFireworksRoute(provider)) {
      changed = removeProviderHeaders(provider, headerNames) || changed;
    }
  }
  if (changed) {
    await writeFileAtomic(profile.patchPath, serializeProfilePatch(patch.entries), { mode: 0o600 });
  }
  assertNoUnverifiedScopedProviderKeys(patch.entries, headerNames);
  return changed || removedInterrupted;
}

/**
 * Remove the named provider-key headers from the Nexus profile and attributed legacy routes.
 * @param {{ settingsPath: string, credentialsPath?: string, dataDir: string, headerNames: string[], scoped?: boolean }} opts
 * @returns {Promise<boolean>}
 */
export async function removeDeepseekSavedProviderKeys({
  settingsPath, credentialsPath = deepseekCredentialsPath("", { settingsPath }), dataDir, headerNames, scoped = true,
}) {
  const backup = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  let changed = await recordDeepseekProviderKeyUnset(backup, deepseekBackupPath(dataDir, settingsPath), headerNames);
  if (scoped) changed = await removeScopedDeepseekProviderKeys(settingsPath, headerNames) || changed;
  let unverified = false;
  const snapshot = backup.settingsSnapshot;
  let priorSettings;
  let unreadableBackup = false;
  try {
    priorSettings = snapshot && fireworksProvider(parseDeepseekSettings(snapshot.raw ?? ""));
  } catch {
    unreadableBackup = true;
  }
  const legacySettings = await readDeepseekSettingsIfExists(settingsPath);
  for (const file of [settingsPath, `${settingsPath}.imported`]) {
    const current = file === settingsPath ? legacySettings : await readDeepseekSettingsIfExists(file);
    let provider = fireworksProvider(current.settings);
    if (!omitHeaders(provider?.headers, headerNames)) continue;
    if (priorSettings !== undefined && (file === settingsPath
      || (!legacySettings.existed && (await readLegacyImportedSettings(settingsPath, snapshot, current)).verified))
      && ownsLegacySettings(current.settings, snapshot)) {
      const filtered = filterDeepseekRecoverySettings(current.settings, changedHeaderNames(provider, priorSettings, headerNames));
      if (filtered !== current.settings) {
        await writeVerifiedDeepseekFile(file, editLegacyMapping(current.raw, current.settings, filtered));
        provider = fireworksProvider(filtered);
        changed = true;
      }
    }
    if (omitHeaders(provider.headers, headerNames)) unverified = true;
  }
  for (const file of await recoverableDeepseekPatchPaths(settingsPath, backup, { allowMissing: true })) {
    const patch = await readDeepseekProfilePatch(file);
    const snapshot = backup.profilePatchSnapshots?.[path.resolve(file)];
    const providers = [...patchFireworksProviders(patch.entries, { allowUnverified: true })];
    let priorEntries;
    try {
      priorEntries = snapshot?.existed ? parseDeepseekPatch(snapshot.raw, file) : [];
    } catch {
      unreadableBackup = true;
      continue;
    }
    const priorProviders = [...patchFireworksProviders(priorEntries, { allowUnverified: true })];
    if (!providers.some((provider) => omitHeaders(provider.headers, headerNames))) continue;
    if (providers.length !== 1 || priorProviders.length > 1) {
      unverified = true;
      continue;
    }
    const [provider] = providers;
    const [prior] = priorProviders;
    if (snapshot && ownedLegacyPatchRoute(patch.entries, priorEntries)?.provider === provider) {
      const before = structuredClone(patch.entries);
      if (removeProviderHeaders(provider, changedHeaderNames(provider, prior, headerNames))) {
        await writeVerifiedDeepseekFile(file, editDeepseekPatchPreservingFormat(patch.raw, before, patch.entries));
        changed = true;
      }
    }
    if (omitHeaders(provider.headers, headerNames)) unverified = true;
  }
  if (unreadableBackup) throw new UnverifiedDeepseekProviderKeysError("an unreadable DeepSeek recovery snapshot");
  if (unverified) throw new UnverifiedDeepseekProviderKeysError();
  return changed;
}

async function recordDeepseekProviderKeyUnset(backup, backupPath, headerNames) {
  const prior = deepseekUnsetProviderHeaders(backup);
  const added = headerNames.filter((name) => !prior.includes(name));
  if (!added.length) return false;
  const mightReplay = (snapshot, readProviders) => {
    if (!snapshot?.existed) return false;
    try {
      return readProviders(snapshot.raw).some((provider) => omitHeaders(provider?.headers, added));
    } catch {
      return true;
    }
  };
  if (!mightReplay(backup.settingsSnapshot, (raw) => [fireworksProvider(parseDeepseekSettings(raw))])
    && !Object.entries(backup.profilePatchSnapshots ?? {}).some(([file, snapshot]) =>
      mightReplay(snapshot, (raw) => [...patchFireworksProviders(parseDeepseekPatch(raw, file), { allowUnverified: true })]))) {
    return false;
  }
  await writeVerifiedDeepseekFile(backupPath, `${JSON.stringify({ ...backup, unsetProviderHeaders: [...prior, ...added] }, null, 2)}\n`);
  return true;
}

function deepseekUnsetProviderHeaders(backup) {
  if (!Object.hasOwn(backup, "unsetProviderHeaders")) return [];
  if (!Array.isArray(backup.unsetProviderHeaders)
    || backup.unsetProviderHeaders.some((name) => typeof name !== "string")) {
    throw new Error("Invalid DeepSeek recovery provider-key removals; Nexus retained the backup.");
  }
  return backup.unsetProviderHeaders;
}

function changedHeaderNames(provider, prior, names) {
  const original = new Map(Object.entries(asPlainObject(prior?.headers) ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  return Object.entries(asPlainObject(provider.headers) ?? {})
    .filter(([name, value]) => names.includes(name.toLowerCase()) && original.get(name.toLowerCase()) !== value)
    .map(([name]) => name);
}

function removeProviderHeaders(provider, names) {
  const headers = omitHeaders(provider?.headers, names);
  if (!headers) return false;
  if (Object.keys(headers).length) provider.headers = headers;
  else delete provider.headers;
  return true;
}

export function isManagedFireworksProvider(settings) {
  const provider = fireworksProvider(settings);
  if (!provider
    || provider.apiKeyEnv !== DEEPSEEK_API_KEY_ENV
    || provider.api !== "openai-completions"
    || !isFireworksInferenceUrl(provider.baseURL, DEEPSEEK_FIREWORKS_BASE_URL)) {
    return false;
  }
  return asPlainObject(settings[DEEPSEEK_DEFAULT_MODEL_NS])?.provider
    === DEEPSEEK_FIREWORKS_PROVIDER_ID;
}

/** @returns {string | null} */
export function deepseekCurrentModelId(settings) {
  if (!isManagedFireworksProvider(settings)) {
    return null;
  }
  const model = asPlainObject(settings[DEEPSEEK_DEFAULT_MODEL_NS])?.model;
  return typeof model === "string" && model.trim()
    ? shortFireworksModelRef(model)
    : null;
}

export async function readDeepseekSettingsIfExists(settingsPath) {
  const snapshot = await readDeepseekRegularFile(settingsPath);
  return {
    ...snapshot,
    settings: parseDeepseekSettings(snapshot.raw),
  };
}

export async function readDeepseekCredentialsIfExists(credentialsPath) {
  const snapshot = await readDeepseekRegularFile(credentialsPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return { existed: false, raw: "", credentials: /** @type {Record<string, string>} */ ({}) };
  }
  return {
    existed: true,
    raw: snapshot.raw,
    credentials: parseDeepseekCredentials(snapshot.raw),
  };
}

/**
 * DeepSeek Harness provider.models row from the canonical Fireworks catalog.
 * @param {string} modelId
 * @param {string} name
 */
export function buildDeepseekFireworksModelEntry(modelId, name) {
  const slug = shortFireworksModelRef(normalizeModelId(modelId));
  const { limits, cost, input } = resolveFireworksCatalog(slug);
  return {
    id: slug,
    name: name || (isAutoModelId(slug) ? autoDisplayName(slug) : prettyModelName(slug)) || slug,
    reasoning: true,
    input,
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
    ...(cost ? { cost } : {}),
  };
}

/** Short gateway slug DeepSeek stores (`auto`, `<family>-latest`) for any id spelling. */
function deepseekModelSlug(modelId) {
  return shortFireworksModelRef(normalizeModelId(String(modelId ?? "")));
}

/**
 * provider.models rows for the picker: `modelIds` in their order, as short
 * slugs, deduplicated. The selection is always present (first when missing),
 * so changing the selection never reorders the picker. A row in `keptRows`
 * (by slug) is written back as it is, so a list kept without a fresh catalog
 * keeps the capabilities and limits recorded when it was served; every other
 * row is built from the catalog.
 * @param {string} slug the selected model
 * @param {string[] | undefined} modelIds
 * @param {string} [modelName] display name for the selected model
 * @param {Map<string, Record<string, unknown>>} [keptRows]
 */
function deepseekProviderModels(slug, modelIds, modelName, keptRows = new Map()) {
  const listed = (modelIds ?? []).map(deepseekModelSlug);
  const ids = [...new Set((listed.includes(slug) ? listed : [slug, ...listed]).filter(Boolean))];
  return ids.map((id) => {
    const kept = keptRows.get(id);
    if (kept) {
      return structuredClone(kept);
    }
    return buildDeepseekFireworksModelEntry(
      id,
      id === slug ? modelName : resolveManagedDisplayName(id),
    );
  });
}

/**
 * The Fireworks provider's model rows by short slug, in their order. Rows
 * without a string id are dropped (dsh rejects them anyway).
 * @param {unknown} provider
 * @returns {Map<string, Record<string, unknown>>}
 */
function providerModelRows(provider) {
  const rows = new Map();
  const models = asPlainObject(provider)?.models;
  for (const row of Array.isArray(models) ? models : []) {
    const plain = asPlainObject(row);
    const id = typeof plain?.id === "string" ? deepseekModelSlug(plain.id) : "";
    if (id && !rows.has(id)) {
      rows.set(id, { ...plain, id });
    }
  }
  return rows;
}

/**
 * The Fireworks provider in a patch entry list, if Nexus routes through it.
 * @param {unknown[]} entries
 */
function patchFireworksProvider(entries, credentialRef, options) {
  for (const provider of patchFireworksProviders(entries, options)) {
    if (!credentialRef || provider.apiKeyEnv === credentialRef) return provider;
  }
  return null;
}

function* patchFireworksProviders(entries, { allowUnverified = false } = {}) {
  for (const rawEntry of entries) {
    const provider = patchEntryFireworksProvider(rawEntry);
    if (provider && (allowUnverified || isManagedDeepseekRoute(provider))) yield provider;
  }
}

function patchEntryFireworksProvider(entry) {
  if (!isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)) return null;
  return asPlainObject(asPlainObject(asPlainObject(entry.config)?.providers)?.[DEEPSEEK_FIREWORKS_PROVIDER_ID]);
}

export class UnverifiedDeepseekProviderKeysError extends Error {
  constructor(profile) {
    super(profile
      ? `Cannot verify ownership of provider-key headers in ${profile}. Review it, remove stale copies, and rotate the affected provider keys before retrying.`
      : "Cannot verify ownership of legacy DeepSeek provider-key headers. Review the shared settings and patches, remove stale copies, and rotate the affected provider keys before retrying.");
  }
}

function isManagedDeepseekRoute(provider) {
  return provider?.apiKeyEnv === NEXUS_CREDENTIAL_REF
    || (provider?.apiKeyEnv === DEEPSEEK_API_KEY_ENV
    && provider.api === "openai-completions"
    && isFireworksInferenceUrl(provider.baseURL, DEEPSEEK_FIREWORKS_BASE_URL));
}

/**
 * Persist short gateway slugs (`kimi-k2p5`, `firerouter`, …) — not full
 * `accounts/fireworks/...` resource ids. Catalog limits come from the shared
 * serverless/static helpers via {@link buildDeepseekFireworksModelEntry}.
 * `modelIds` lists the picker's models; the selection is always among them.
 * @param {Record<string, unknown>} settings
 * @param {{ modelId: string, modelName?: string, modelIds?: string[], keptRows?: Map<string, Record<string, unknown>>, headers?: Record<string, string> }} opts
 */
export function patchDeepseekFireworksSettings(settings, { modelId, modelName, modelIds, keptRows, headers = {} }) {
  const slug = shortFireworksModelRef(normalizeModelId(modelId));
  const next = structuredClone(settings);
  const llm = asPlainObject(next[DEEPSEEK_LLM_PI_AI_NS]) ?? {};
  const providers = asPlainObject(llm.providers) ?? {};

  providers[DEEPSEEK_FIREWORKS_PROVIDER_ID] = {
    displayName: "Fireworks",
    apiKeyEnv: DEEPSEEK_API_KEY_ENV,
    api: "openai-completions",
    baseURL: fireworksInferenceUrl(DEEPSEEK_FIREWORKS_BASE_URL, activeAccountResidency("deepseek")),
    // dsh's llm-pi-ai provider profile carries per-provider request
    // headers (`headers` dict in its schema); rebuilt wholesale here,
    // so a later `on` without them removes them again.
    ...(Object.keys(headers).length ? { headers } : {}),
    models: deepseekProviderModels(slug, modelIds, modelName, keptRows),
  };
  llm.providers = providers;
  next[DEEPSEEK_LLM_PI_AI_NS] = llm;
  next[DEEPSEEK_DEFAULT_MODEL_NS] = {
    provider: DEEPSEEK_FIREWORKS_PROVIDER_ID,
    model: slug,
  };
  return next;
}

function stripDeepseekFireworksSettings(settings) {
  const next = { ...settings };
  const originalLlm = asPlainObject(settings[DEEPSEEK_LLM_PI_AI_NS]);
  if (originalLlm) {
    const llm = { ...originalLlm };
    const providers = asPlainObject(originalLlm.providers);
    if (providers) {
      const { [DEEPSEEK_FIREWORKS_PROVIDER_ID]: _fireworks, ...remaining } = providers;
      if (Object.keys(remaining).length) llm.providers = remaining;
      else delete llm.providers;
    }
    if (Object.keys(llm).length) next[DEEPSEEK_LLM_PI_AI_NS] = llm;
    else delete next[DEEPSEEK_LLM_PI_AI_NS];
  }
  const defaults = asPlainObject(settings[DEEPSEEK_DEFAULT_MODEL_NS]);
  if (defaults?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID) {
    const { provider: _provider, model: _model, ...remaining } = defaults;
    if (Object.keys(remaining).length) next[DEEPSEEK_DEFAULT_MODEL_NS] = remaining;
    else delete next[DEEPSEEK_DEFAULT_MODEL_NS];
  }
  return next;
}

/**
 * dsh 0.1.7+ treats `$DSH_HOME/settings.yaml` as a legacy document: on the
 * first boot of a profile it imports the sections into that profile's
 * `cordis.patch.yml` — asynchronously, after the loader has settled — so the
 * boot performing the import still resolves the built-in default model
 * (provider route `deepseek-official`) and fails with MISSING_CREDENTIAL for
 * anyone without a DeepSeek key. It also imports into only the profile that
 * boots first, so profiles created later never see the route.
 *
 * dsh 0.2+ applies a home-level `$DSH_HOME/cordis.patch.yml` over every
 * profile, including ones that don't exist yet, so the route lives there.
 * Existing profile patches and settings.yaml are still written for dsh
 * releases that predate the home layer. A profile without the llm-pi-ai /
 * agent-default-model entries (`sdk-minimal`) logs a skipped-patch warning
 * for the home layer; dsh has no optional-patch form to avoid it.
 * @param {string} settingsPath
 */
export function deepseekProfilesDir(settingsPath) {
  return path.join(path.dirname(settingsPath), DEEPSEEK_PROFILES_DIRNAME);
}

/**
 * @param {string} settingsPath
 * @returns {string} the home-level patch layer dsh applies over every profile.
 */
export function deepseekHomePatchPath(settingsPath) {
  return path.join(path.dirname(settingsPath), DEEPSEEK_PROFILE_PATCH_FILENAME);
}

/**
 * Every patch file Nexus routes through: the home layer, then each
 * existing profile's own layer.
 * @param {string} settingsPath
 * @returns {Promise<string[]>}
 */
export async function deepseekPatchPaths(settingsPath, options) {
  const profilePatches = (await listDeepseekProfileDirs(settingsPath, options))
    .map((dir) => path.join(dir, DEEPSEEK_PROFILE_PATCH_FILENAME));
  return [deepseekHomePatchPath(settingsPath), ...profilePatches];
}

async function recoverableDeepseekPatchPaths(settingsPath, backup, { trackedOnly = false, allowMissing = false } = {}) {
  const tracked = [];
  const profileRoot = path.resolve(deepseekProfilesDir(settingsPath));
  for (const [file, original] of Object.entries(backup.profilePatchSnapshots ?? {})) {
    if (file !== path.resolve(file)) throw new Error("Invalid DeepSeek patch path in legacy backup.");
    if (file !== path.resolve(deepseekHomePatchPath(settingsPath))) {
      const dir = path.dirname(file);
      if (path.dirname(dir) !== profileRoot || path.basename(file) !== DEEPSEEK_PROFILE_PATCH_FILENAME) {
        throw new Error("Invalid DeepSeek patch path in legacy backup.");
      }
      for (const parent of [profileRoot, dir]) {
        const info = await lstatIfPresent(parent);
        if (!info) break;
        if (!info.isDirectory()) throw new Error(`Cannot safely reach backed-up DeepSeek patch ${displayDeepseekPath(file)}. Restore its original directory and retry.`);
      }
    }
    const info = await lstatIfPresent(file);
    if ((info && !info.isFile()) || (!info && original?.existed && !allowMissing)) {
      throw new Error(`Cannot safely restore backed-up DeepSeek patch ${displayDeepseekPath(file)}. Restore the original patch path and retry; Nexus retained the backup.`);
    }
    tracked.push(file);
  }
  if (trackedOnly) return tracked;
  const discovered = await deepseekPatchPaths(settingsPath, { requireRoot: false, strict: true });
  return [...new Set([...tracked, ...discovered.map((file) => path.resolve(file))])];
}

async function lstatIfPresent(file, options) {
  assertNotDeepseekUncPath(file);
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(path.dirname(file));
  return lstat(file, options).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

/**
 * Profile dirs that exist on disk (identified by the `cordis.yml` root dsh
 * writes at profile init). Sorted for deterministic snapshots.
 * @param {string} settingsPath
 * @returns {Promise<string[]>}
 */
async function listDeepseekProfileDirs(settingsPath, { requireRoot = true, strict = false } = {}) {
  assertNotDeepseekUncPath(settingsPath);
  const profilesDir = deepseekProfilesDir(settingsPath);
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(path.dirname(profilesDir));
  let names;
  try {
    if (!(await lstat(profilesDir)).isDirectory()) {
      if (strict) throw new Error("The DeepSeek profiles path must be a directory, not a symlink.");
      return [];
    }
    names = await readdir(profilesDir);
  } catch (error) {
    if (strict && error.code !== "ENOENT") throw error;
    return [];
  }
  const dirs = [];
  for (const name of names.sort()) {
    const dir = path.join(profilesDir, name);
    try {
      const dirStat = await lstat(dir);
      if (!dirStat.isDirectory()) {
        continue;
      }
      if (requireRoot) await stat(path.join(dir, DEEPSEEK_PROFILE_ROOT_FILENAME));
      dirs.push(dir);
    } catch (error) {
      if (strict && error.code !== "ENOENT") throw error;
      // Not an initialized profile (or unreadable) — skip.
    }
  }
  return dirs;
}

/**
 * @param {string} patchPath
 * @returns {Promise<{ existed: boolean, raw: string, entries: unknown[] }>}
 */
export async function readDeepseekProfilePatch(patchPath) {
  const snapshot = await readDeepseekRegularFile(patchPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return { existed: snapshot.existed, raw: snapshot.raw, entries: [] };
  }
  return { ...snapshot, entries: parseDeepseekPatch(snapshot.raw, patchPath) };
}

async function readDeepseekRegularFile(filePath, { privateFile = false, trustedBackup = false, trustedLegacyCredential = false } = {}) {
  assertNotDeepseekUncPath(filePath);
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(path.dirname(filePath));
  let file;
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) throw new Error("DeepSeek configuration must be a regular file.");
    const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
    file = await open(filePath, constants.O_RDONLY | flags);
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
      throw new Error("DeepSeek configuration must be a regular file.");
    }
    if (privateFile && (opened.uid !== process.geteuid() || (opened.mode & 0o077))) {
      throw new Error("The Nexus DeepSeek credential file must be a private regular file owned by you.");
    }
    if (trustedBackup && process.platform !== "win32"
      && (opened.uid !== process.geteuid() || deepseekPosixWritableByOthers(opened, filePath))) {
      throw new Error("The DeepSeek backup must be owned by you and not writable by other users.");
    }
    if (trustedLegacyCredential && process.platform !== "win32"
      && (opened.uid !== process.geteuid() || deepseekPosixWritableByOthers(opened, filePath))) {
      throw new Error("The legacy DeepSeek credential store must be owned by you and not writable by other users.");
    }
    const tooLarge = () => new Error(`DeepSeek configuration exceeds the ${MAX_DEEPSEEK_FILE_BYTES / 1024 / 1024} MiB limit: ${displayDeepseekPath(filePath)}.`);
    if (opened.size > MAX_DEEPSEEK_FILE_BYTES) throw tooLarge();
    let offset = 0;
    const chunks = [];
    let buffer = Buffer.allocUnsafe(Math.min(Math.max(opened.size + 1, 1), 64 * 1024));
    while (offset <= MAX_DEEPSEEK_FILE_BYTES) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, MAX_DEEPSEEK_FILE_BYTES + 1 - offset), offset);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead));
      offset += bytesRead;
      buffer = Buffer.allocUnsafe(64 * 1024);
    }
    if (offset > MAX_DEEPSEEK_FILE_BYTES) throw tooLarge();
    return { existed: true, raw: Buffer.concat(chunks, offset).toString("utf8") };
  } catch (error) {
    if (error.code === "ENOENT" && !file) return { existed: false, raw: "" };
    throw error;
  } finally {
    await file?.close();
  }
}

async function readDeepseekBackup({ settingsPath, credentialsPath, dataDir }) {
  assertNotDeepseekUncPath(settingsPath);
  assertNotDeepseekUncPath(credentialsPath);
  assertNotDeepseekUncPath(dataDir);
  const backupPath = deepseekBackupPath(dataDir, settingsPath);
  const info = await lstatIfPresent(backupPath);
  if (!info) return {};
  if (!info.isFile()) throw new Error("DeepSeek configuration must be a regular file.");
  const windows = process.platform === "win32";
  const parent = path.dirname(path.resolve(backupPath));
  const targets = [];
  for (const dir of directoryChain(parent)) {
    const metadata = await lstat(dir);
    const ancestor = dir !== parent;
    if (!metadata.isDirectory() || (!windows
      && ((metadata.uid !== process.geteuid() && !(ancestor && metadata.uid === 0))
        || (!(ancestor && (metadata.mode & 0o1000)) && deepseekPosixWritableByOthers(metadata, dir))))) {
      throw new Error("Cannot verify a trusted DeepSeek backup directory. Review the original backup path and its permissions before retrying.");
    }
    targets.push({ path: dir, kind: ancestor ? "ancestor" : "private" });
  }
  if (windows) await assertPrivateDeepseekWindowsAcl([...targets, { path: path.resolve(backupPath), kind: "private" }]);
  if (process.platform === "darwin") await assertNoDeepseekMacAclGrants([...targets.map(({ path: file }) => file), path.resolve(backupPath)]);
  const { existed, raw } = await readDeepseekRegularFile(backupPath, { trustedBackup: true });
  if (!existed) return {};
  let backup;
  try {
    backup = asPlainObject(JSON.parse(raw));
  } catch {
    throw new Error(`${backupPath} is not valid JSON`);
  }
  if (!backup) throw new Error(`${backupPath} is not a DeepSeek backup object`);
  for (const [field, expected] of Object.entries({ settingsPath, credentialsPath })) {
    if (Object.hasOwn(backup, field) && (typeof backup[field] !== "string" || backup[field] !== path.resolve(expected))) {
      throw new Error(`DeepSeek backup target does not match its recorded ${field}: ${JSON.stringify(backupPath)}. Use the original paths to restore it.`);
    }
  }
  return backup;
}

function parseDeepseekPatch(raw, patchPath) {
  const label = `DeepSeek profile patch ${displayDeepseekPath(patchPath)}`;
  const entries = parseDeepseekYaml(raw, label);
  if (entries === null || entries === undefined) {
    return [];
  }
  if (!Array.isArray(entries)) {
    throw new Error(`${label} must be a list of entries`);
  }
  return entries;
}

function parseDeepseekYaml(raw, label) {
  let hasMerge = false;
  try {
    const doc = parseDocument(raw);
    if (!doc.errors.length) {
      visit(doc, {
        Pair(_key, { key }) {
          if ((key?.type === "PLAIN" && key.source === "<<") || key?.tag === "tag:yaml.org,2002:merge") {
            hasMerge = true;
            return visit.BREAK;
          }
        },
      });
      if (!hasMerge) return doc.toJS();
    }
  } catch {
    // Parser diagnostics can contain the raw credential.
  }
  if (hasMerge) throw new Error(`Cannot verify ${label} with YAML merge keys. Expand the merged mappings and retry.`);
  throw new Error(`Invalid ${label}: malformed YAML`);
}

function displayDeepseekPath(file) {
  return JSON.stringify(file).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, (ch) =>
    `\\u${ch.codePointAt(0).toString(16).padStart(4, "0")}`);
}

/** Match a patch entry by loader id or plugin name (dsh writes both). */
function isProfilePatchEntry(entry, id, plugin) {
  if (!asPlainObject(entry)) {
    return false;
  }
  return entry.id === id || entry.name === plugin;
}

/**
 * Upsert the fireworks provider route + default model into a profile patch
 * entry list. Existing entries (and other providers under llm-pi-ai) are
 * preserved; missing entries are appended in the shape dsh's legacy-settings
 * import writes.
 * @param {unknown[]} entries
 * @param {{ modelId: string, modelName?: string, modelIds?: string[], keptRows?: Map<string, Record<string, unknown>>, headers?: Record<string, string>, apiKeyEnv?: string, previousBaseURL?: unknown }} opts
 * @returns {Record<string, unknown>[]}
 */
export function patchDeepseekProfilePatchEntries(entries, { modelId, modelName, modelIds, keptRows, headers = {}, apiKeyEnv = DEEPSEEK_API_KEY_ENV, previousBaseURL }) {
  const slug = shortFireworksModelRef(normalizeModelId(modelId));
  const residency = activeAccountResidency("deepseek");
  const baseURL = !residency && isFireworksInferenceUrl(previousBaseURL, DEEPSEEK_FIREWORKS_BASE_URL)
    ? previousBaseURL
    : fireworksInferenceUrl(DEEPSEEK_FIREWORKS_BASE_URL, residency);
  const fireworksProvider = {
    displayName: "Fireworks",
    apiKeyEnv,
    api: "openai-completions",
    baseURL,
    ...(Object.keys(headers).length ? { headers } : {}),
    models: deepseekProviderModels(slug, modelIds, modelName, keptRows),
  };
  /** @type {Record<string, unknown>[]} */
  const next = entries.map((entry) => structuredClone(asPlainObject(entry) ?? {}));

  let llmEntry = next.find((entry) => (
    isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)
  ));
  if (!llmEntry) {
    llmEntry = { id: DEEPSEEK_LLM_PI_AI_ENTRY_ID, name: DEEPSEEK_LLM_PI_AI_PLUGIN, config: {} };
    next.push(llmEntry);
  }
  const llmConfig = asPlainObject(llmEntry.config) ?? {};
  const providers = asPlainObject(llmConfig.providers) ?? {};
  providers[DEEPSEEK_FIREWORKS_PROVIDER_ID] = fireworksProvider;
  llmConfig.providers = providers;
  llmEntry.config = llmConfig;

  let defaultEntry = next.find((entry) => apiKeyEnv === NEXUS_CREDENTIAL_REF
    ? entry.id === DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID
    : isProfilePatchEntry(entry, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN));
  if (!defaultEntry) {
    defaultEntry = { id: DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, name: DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN, config: {} };
    next.push(defaultEntry);
  }
  defaultEntry.config = {
    ...(asPlainObject(defaultEntry.config) ?? {}),
    provider: DEEPSEEK_FIREWORKS_PROVIDER_ID,
    model: slug,
  };
  return next;
}

/**
 * Remove only the entries Nexus owns from a profile patch: the
 * fireworks provider under llm-pi-ai (dropping the entry when nothing else
 * remains) and the agent-default-model entry only when it still points at the
 * fireworks provider. Never touches a user's own deepseek-official default.
 * @param {unknown[]} entries
 * @returns {{ entries: unknown[], changed: boolean }}
 */
export function stripDeepseekProfilePatchEntries(entries, credentialRef) {
  if (!patchFireworksProvider(entries, credentialRef)) return { entries, changed: false };
  const defaultIndex = credentialRef === NEXUS_CREDENTIAL_REF
    ? entries.findIndex((entry) => entry?.id === DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID)
    : entries.findIndex((entry) =>
      isProfilePatchEntry(entry, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN));
  /** @type {unknown[]} */
  const next = [];
  let changed = false;
  for (const [index, rawEntry] of entries.entries()) {
    const entry = asPlainObject(rawEntry);
    if (!entry) {
      next.push(rawEntry);
      continue;
    }
    if (isProfilePatchEntry(entry, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN)) {
      if (index === defaultIndex && asPlainObject(entry.config)?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID) {
        const { provider: _provider, model: _model, ...config } = entry.config;
        next.push(...retainDeepseekPatchEntry(entry, config));
        changed = true;
        continue;
      }
      next.push(entry);
      continue;
    }
    if (isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)) {
      const config = asPlainObject(entry.config);
      const providers = asPlainObject(config?.providers);
      if (!providers || !Object.hasOwn(providers, DEEPSEEK_FIREWORKS_PROVIDER_ID)
        || (credentialRef && providers[DEEPSEEK_FIREWORKS_PROVIDER_ID]?.apiKeyEnv !== credentialRef)) {
        next.push(entry);
        continue;
      }
      const nextProviders = { ...providers };
      delete nextProviders[DEEPSEEK_FIREWORKS_PROVIDER_ID];
      const nextConfig = { ...(config ?? {}) };
      if (Object.keys(nextProviders).length > 0) {
        nextConfig.providers = nextProviders;
      } else {
        delete nextConfig.providers;
      }
      next.push(...retainDeepseekPatchEntry(entry, nextConfig));
      changed = true;
      continue;
    }
    next.push(entry);
  }
  return { entries: next, changed };
}

function retainDeepseekPatchEntry({ config: _config, ...entry }, config) {
  if (Object.keys(config).length) return [{ ...entry, config }];
  return Object.keys(entry).some((name) => name !== "id" && name !== "name") ? [entry] : [];
}

/**
 * Nexus-managed state in a profile patch, if any.
 * @param {unknown[]} entries
 * @returns {{ provider: "fireworks" | null, model: string | null }}
 */
function deepseekProfilePatchFireworksState(entries) {
  for (const rawEntry of entries) {
    const entry = asPlainObject(rawEntry);
    if (!entry || !isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)) {
      continue;
    }
    const providers = asPlainObject(asPlainObject(entry.config)?.providers);
    const provider = asPlainObject(providers?.[DEEPSEEK_FIREWORKS_PROVIDER_ID]);
    if (!isManagedDeepseekRoute(provider)) {
      continue;
    }
    let model = null;
    for (const other of entries) {
      const candidate = asPlainObject(other);
      if (!candidate || !isProfilePatchEntry(candidate, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN)) {
        continue;
      }
      const config = asPlainObject(candidate.config);
      if (config?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID && typeof config.model === "string") {
        model = config.model.trim() || null;
      }
    }
    return { provider: "fireworks", model };
  }
  return { provider: null, model: null };
}

/**
 * Effective routing state of the verified Nexus profile.
 * @param {string} settingsPath
 * @returns {Promise<{ provider: "fireworks" | null, model: string | null, baseUrl?: string }>}
 */
export async function deepseekEffectiveFireworksState(settingsPath, installationHome) {
  return effectiveDeepseekProfileState(deepseekNexusProfile(settingsPath), installationHome);
}

async function effectiveDeepseekProfileState(profile, installationHome) {
  const route = await readClaimedDeepseekRoute(profile, { installationHome });
  if (!route) return { provider: null, model: null };
  const { patch, provider } = route;
  const credentials = patch.entries.filter((entry) => entry?.id === "credentials");
  if (credentials.length !== 1 || credentials[0].disabled === true
    || !await matchesNexusCredentialPath(profile, asPlainObject(credentials[0].config)?.path)) {
    throw new Error("The Nexus DeepSeek profile does not use its verified credential path. Restore the Nexus credential configuration before launching or rotating the key.");
  }
  return { ...deepseekProfilePatchFireworksState(patch.entries), baseUrl: provider.baseURL };
}

async function matchesNexusCredentialPath(profile, candidate) {
  const expected = profile.credentialsPath;
  if (candidate === expected) return true;
  if (process.platform !== "win32" || typeof candidate !== "string"
    || candidate.toLowerCase() !== expected.toLowerCase()) return false;
  const options = { bigint: true };
  const [left, right] = await Promise.all([lstatIfPresent(expected, options), lstatIfPresent(candidate, options)]);
  return Boolean(left?.isFile() && right?.isFile() && left.ino && left.dev === right.dev && left.ino === right.ino);
}

async function readClaimedDeepseekRoute(profile, { allowMissingManifest = false, installationHome } = {}) {
  if (!await mayExist(profile.ownerPath)) return null;
  await assertNexusProfileDirectory(profile);
  if (!await hasNexusProfileMarker(profile, installationHome)) return null;
  await assertNoDeepseekHomeOverrides(profile);
  const patch = await readDeepseekProfilePatch(profile.patchPath);
  const provider = patchFireworksProvider(patch.entries);
  if (!isScopedFireworksRoute(provider)) return null;
  await assertNexusProfileManifest(profile, { allowMissing: allowMissingManifest });
  assertScopedDeepseekConsumers(patch.entries);
  return { patch, provider };
}

function isScopedFireworksRoute(provider) {
  return provider?.apiKeyEnv === NEXUS_CREDENTIAL_REF
    && provider.api === "openai-completions"
    && isFireworksInferenceUrl(provider.baseURL, DEEPSEEK_FIREWORKS_BASE_URL);
}

function assertScopedDeepseekConsumers(entries) {
  for (const entry of entries) {
    if (!isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)) continue;
    for (const [name, provider] of Object.entries(asPlainObject(entry.config?.providers) ?? {})) {
      if (provider?.apiKeyEnv === NEXUS_CREDENTIAL_REF
        && (name !== DEEPSEEK_FIREWORKS_PROVIDER_ID || !isScopedFireworksRoute(provider))) {
        throw new Error("The Nexus DeepSeek credential is referenced by an unverified provider. Remove that reference before connecting, launching, or rotating the key.");
      }
    }
  }
}

export async function readNexusDeepseekKey(settingsPath) {
  const profile = deepseekNexusProfile(settingsPath);
  await assertNexusProfileDirectory(profile);
  return readScopedDeepseekKey(profile);
}

async function readScopedDeepseekKey(profile) {
  const { raw } = await readDeepseekRegularFile(profile.credentialsPath);
  const credentials = parseDeepseekCredentials(raw);
  return credentials[NEXUS_CREDENTIAL_REF]?.trim() ?? "";
}

export async function readClaimedDeepseekKey(settingsPath, { profile = deepseekNexusProfile(settingsPath), installationHome } = {}) {
  const marker = await readVerifiedDeepseekProfileMarker(profile);
  if (!NEXUS_PROFILE_MARKER.test(marker) || isForeignDeepseekProfileMarker(marker, installationHome)) return "";
  return readScopedDeepseekKey(profile).catch((error) => {
    throw new DeepseekProfileClaimSkipError(profile, "because it could not read its credential store.", error);
  });
}

export async function resolveDeepseekLaunchHome(settingsPath, installationHome) {
  const profile = deepseekNexusProfile(settingsPath);
  if (!(await effectiveDeepseekProfileState(profile, installationHome)).provider) return "";
  const key = await readScopedDeepseekKey(profile);
  if (!key) return "";
  await assertDeepseekKeysNotShared(deepseekCredentialsPath("", { settingsPath }), () => key);
  return profile.home;
}

async function assertDeepseekKeysNotShared(credentialsPath, ...readKeys) {
  const [stored, env] = await Promise.all([
    readDeepseekCredentialsIfExists(credentialsPath),
    readDeepseekRegularFile(deepseekEnvPath(credentialsPath)),
  ]);
  const sharedKeys = deepseekSharedKeys(stored.credentials, env.raw);
  if (!sharedKeys.size) return;
  for (const readKey of readKeys) assertDeepseekKeyAbsent(sharedKeys, await readKey());
}

function deepseekSharedKeys(credentials, env) {
  const keys = new Set();
  const add = (key) => {
    if (key?.trim()) keys.add(key.trim());
  };
  for (const key of Object.values(credentials)) add(key);
  for (const { line, variable } of deepseekEnvAssignments(env)) {
    const assignment = line.trim().replace(/^export\s+/, "");
    const parseName = variable === "__proto__" ? "value" : variable;
    const parsedEnv = parseEnv(parseName === variable ? assignment : assignment.replace(/^__proto__/, parseName));
    const parsed = Object.hasOwn(parsedEnv, parseName) ? parsedEnv[parseName] : undefined;
    if (parsed !== undefined && !parsed.trim()) continue;
    if (variable === DEEPSEEK_API_KEY_ENV) add(readEnvAssignment(line, DEEPSEEK_API_KEY_ENV));
    add(parsed);
  }
  return keys;
}

function retainedLegacyDeepseekKeys(legacy, backup) {
  const { stored, storedKey, priorStored } = legacy;
  const credentials = { ...stored.credentials };
  if (storedKey !== priorStored) delete credentials[DEEPSEEK_API_KEY_ENV];
  const env = legacyDeepseekEnvUpdate(legacy, backup)?.raw ?? legacy.env.raw;
  return deepseekSharedKeys(credentials, env);
}

function assertDeepseekKeyAbsent(sharedKeys, key) {
  if (key && sharedKeys.has(key.trim())) {
    throw new Error("The Nexus Fireworks key is still in shared DeepSeek credentials. Run nexus deepseek off with the original --data-dir and DeepSeek home, or remove the stale copy and revoke or rotate the exposed key before continuing.");
  }
}

export async function readDeepseekProviderHeaders({ settingsPath, installationHome }) {
  const route = await readClaimedDeepseekRoute(deepseekNexusProfile(settingsPath), { allowMissingManifest: true, installationHome });
  return asPlainObject(route?.provider.headers) ?? {};
}

function serializeYaml(doc) {
  if (Object.keys(doc).length === 0) {
    return "";
  }
  return `${stringify(doc, { lineWidth: 0 }).trimEnd()}\n`;
}

/** Patch files are a top-level entry list; an empty list must stay `[]`. */
function serializeProfilePatch(entries) {
  if (entries.length === 0) {
    return "[]\n";
  }
  return `${stringify(entries, { lineWidth: 0 }).trimEnd()}\n`;
}

export async function enableDeepseekFireworks({
  settingsPath,
  installationHome,
  profile = deepseekNexusProfile(settingsPath),
  credentialsPath,
  dataDir,
  effectiveApiKey: effectiveApiKeyInput = "",
  modelId,
  residency,
  headers = {},
  savedProviderHeaders,
  catalogModelIds = [],
  catalogAvailable = catalogModelIds.length > 0,
}) {
  assertNotDeepseekUncPath(dataDir);
  const effectiveApiKey = effectiveApiKeyInput.trim();
  if (!effectiveApiKey) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }

  await assertNexusProfileDirectory(profile);
  const backupPath = deepseekBackupPath(dataDir, settingsPath);
  const backup = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  const cleanLegacy = hasLegacyDeepseekBackup(backup);
  if (cleanLegacy) {
    const legacy = await readLegacyDeepseekCredentials(settingsPath, credentialsPath, backup);
    assertDeepseekKeyAbsent(retainedLegacyDeepseekKeys(legacy, backup), effectiveApiKey);
  } else {
    await assertDeepseekKeysNotShared(credentialsPath, () => effectiveApiKey);
  }
  const patch = await readDeepseekProfilePatch(profile.patchPath);
  const existingRoute = deepseekProfilePatchFireworksState(patch.entries);
  const legacy = cleanLegacy
    ? await assertLegacyDeepseekProviderKeysPreserved(settingsPath, backup, headers, savedProviderHeaders) : null;
  const previousLegacy = existingRoute.provider ? null : legacy;
  const previousProvider = patchFireworksProvider(patch.entries) ?? previousLegacy?.provider;
  const currentRows = providerModelRows(previousProvider);
  const storedModel = shortFireworksModelRef(normalizeModelId(
    modelId || dropRetiredModelId(existingRoute.model ?? previousLegacy?.model ?? "") || defaultMainModel(),
  ));

  await warmServerlessPricingCache(effectiveApiKey);
  const modelIds = planModelList({
    currentIds: [...currentRows.keys()],
    freshIds: catalogModelIds.map(deepseekModelSlug).filter(Boolean),
    catalogAvailable,
    freshInstall: currentRows.size === 0,
    selectedId: storedModel,
    keepUnserved: (id) => (isAutoModelId(id) && !isRetiredModelId(id)) || isGemini4NeonModelId(id),
  }).filter((id) => id === storedModel || !isRetiredModelId(id));

  await writeNexusProfile(profile, backup, patch, effectiveApiKey, {
    modelId: storedModel,
    modelIds,
    keptRows: catalogAvailable ? new Map() : currentRows,
    previousBaseURL: residency === undefined ? previousProvider?.baseURL : undefined,
    headers,
  }, installationHome);
  if (cleanLegacy) {
    await cleanLegacyDeepseek({ settingsPath, credentialsPath, backupPath, backup });
  } else {
    const reason = await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath);
    if (reason) {
      console.error(`Warning: DeepSeek still has ${reason} but no Nexus snapshot proves ownership. The shared files were left unchanged. Recover with the original --data-dir and DeepSeek home if available; otherwise review the shared files, remove stale copies, and rotate affected keys.`);
    }
  }

  return {
    model: storedModel,
    modelsAdded: modelIds,
    modelSpec: `${DEEPSEEK_FIREWORKS_PROVIDER_ID}:${storedModel}`,
    authMode: "literal",
    apiKeyMode: "literal",
  };
}

/**
 * A provider's rows minus retired ones: a migration has no catalog, so it
 * keeps the rest of the picker exactly as written.
 * @param {unknown} provider
 */
function supportedProviderModelRows(provider) {
  return new Map([...providerModelRows(provider)].filter(([id]) => !isRetiredModelId(id)));
}

/**
 * Move a Nexus-routed DeepSeek install off FireRouter without a key or a
 * snapshot: rewrite only the model in the settings layer and every patch
 * layer whose Fireworks default names a FireRouter route, preserving each
 * layer's headers and entries. Credentials and backups are untouched, so
 * `off` still restores the pre-`on` originals.
 * @param {{ settingsPath: string }} args
 * @returns {Promise<boolean>} true when any layer was rewritten
 */
export async function migrateDeepseekFirerouterModel({ settingsPath, profileOnly = false, installationHome }) {
  const settingsSnap = profileOnly ? null : await readDeepseekSettingsIfExists(settingsPath);
  // Migrate each layer on its own: the effective model comes from whichever
  // layer wins, so gating on it left retired models behind in the layers
  // that lose (a current settings layer over a retired patch, or vice versa).
  const target = defaultMainModel();
  let changed = false;
  if (settingsSnap && isManagedFireworksProvider(settingsSnap.settings)
    && isRetiredModelId(deepseekCurrentModelId(settingsSnap.settings) ?? "")) {
    const provider = fireworksProvider(settingsSnap.settings);
    const keptRows = supportedProviderModelRows(provider);
    await writeVerifiedDeepseekFile(settingsPath, serializeYaml(patchDeepseekFireworksSettings(settingsSnap.settings, {
      modelId: target,
      modelIds: [...keptRows.keys()],
      keptRows,
      headers: asPlainObject(provider?.headers) ?? {},
    })));
    changed = true;
  }
  const profile = profileOnly ? deepseekNexusProfile(settingsPath) : null;
  if (profile) {
    await assertNexusProfileDirectory(profile);
    if (!await hasNexusProfileMarker(profile, installationHome)) return false;
  }
  const patchPaths = profile ? [profile.patchPath] : await deepseekPatchPaths(settingsPath);
  for (const patchPath of patchPaths) {
    let patch;
    try {
      patch = await readDeepseekProfilePatch(patchPath);
    } catch {
      continue; // Unparseable user patch — leave it alone (same rule as `on`).
    }
    const state = deepseekProfilePatchFireworksState(patch.entries);
    if (state.provider !== "fireworks" || !isRetiredModelId(state.model ?? "")) {
      continue;
    }
    const [provider, ...otherProviders] = patchFireworksProviders(patch.entries, { allowUnverified: true });
    if (!provider || otherProviders.length || !(profileOnly ? isScopedFireworksRoute(provider)
      : provider.apiKeyEnv === DEEPSEEK_API_KEY_ENV && isManagedDeepseekRoute(provider))) continue;
    const keptRows = supportedProviderModelRows(provider);
    await writeVerifiedDeepseekFile(patchPath,
      serializeProfilePatch(patchDeepseekProfilePatchEntries(patch.entries, {
        modelId: target,
        modelIds: [...keptRows.keys()],
        keptRows,
        headers: asPlainObject(provider.headers) ?? {},
        apiKeyEnv: provider.apiKeyEnv,
        previousBaseURL: provider.baseURL,
      })));
    changed = true;
  }
  return changed;
}

/**
 * Re-bake only the dedicated profile's key after login or rotation.
 */
export async function refreshDeepseekGatewayKey({
  settingsPath, fireworksKey, profile = deepseekNexusProfile(settingsPath), preserveSharedCurrentKey = false, expectedCurrentKey, installationHome,
}) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  if ((await effectiveDeepseekProfileState(profile)).provider !== "fireworks") {
    return false;
  }
  await assertDeepseekKeysNotShared(deepseekCredentialsPath("", { settingsPath }), () => key,
    ...(preserveSharedCurrentKey ? [() => readScopedDeepseekKey(profile)] : []));
  return writeNexusCredentials(profile, key, expectedCurrentKey, installationHome);
}

async function writeNexusCredentials(profile, key, expectedCurrentKey, installationHome) {
  const { credentialsPath } = profile;
  if (process.platform !== "win32") await assertNexusProfileDirectory(profile, { required: true });
  await assertNexusProfileManifest(profile);
  const { raw } = await readDeepseekRegularFile(credentialsPath, { privateFile: process.platform !== "win32" });
  const credentials = parseDeepseekCredentials(raw);
  if (credentials[NEXUS_CREDENTIAL_REF] === key) return false;
  if (expectedCurrentKey !== undefined && (!expectedCurrentKey || credentials[NEXUS_CREDENTIAL_REF] !== expectedCurrentKey)) return false;
  const updated = editScopedDeepseekCredentialRef(raw, key);
  if (parseDeepseekCredentials(updated)[NEXUS_CREDENTIAL_REF] !== key) {
    throw new Error("Cannot safely update the Nexus DeepSeek credential reference.");
  }
  if (installationHome) {
    const marker = (await readDeepseekRegularFile(profile.ownerPath)).raw;
    if (marker !== "nexus\n" && marker !== nexusProfileMarker(installationHome)) {
      throw new Error("The DeepSeek profile is no longer claimed by this Nexus installation.");
    }
  }
  await writeFileAtomic(credentialsPath, updated, { mode: 0o600 });
  return true;
}

async function writeDeepseekBackup(backupPath, backup) {
  ensurePrivateParent(backupPath);
  await writeJson(backupPath, backup, { mode: 0o600 });
  await chmod(backupPath, 0o600);
}

async function writeNexusProfile(profile, backup, previousPatch, key, route, installationHome) {
  await assertNexusProfileDirectory(profile);
  await assertNoDeepseekHomeOverrides(profile);
  await mkdir(profile.dir, { recursive: true, mode: 0o700 });
  await assertNexusProfileDirectory(profile, { required: true });
  const patch = await readDeepseekProfilePatch(profile.patchPath);
  if (patch.existed !== previousPatch.existed || patch.raw !== previousPatch.raw) {
    throw new Error("The Nexus DeepSeek profile patch changed during setup. Retry setup.");
  }
  const manifestExists = await assertNexusProfileManifest(profile, { allowMissing: true });
  assertScopedDeepseekConsumers(patch.entries);
  for (const entry of patch.entries) {
    if (!isProfilePatchEntry(entry, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN)) continue;
    const provider = asPlainObject(asPlainObject(entry.config)?.providers)?.[DEEPSEEK_FIREWORKS_PROVIDER_ID];
    if (provider && provider.apiKeyEnv !== NEXUS_CREDENTIAL_REF) {
      throw new Error("The Nexus DeepSeek profile has a user-managed Fireworks route. Move it to another profile before reconnecting Nexus.");
    }
  }
  const hasManagedRoute = Boolean(patchFireworksProvider(patch.entries, NEXUS_CREDENTIAL_REF));
  const owned = await hasNexusProfileMarker(profile);
  const credentialEntries = patch.entries.filter((entry) => entry?.id === "credentials");
  if (credentialEntries.length > 1 || credentialEntries[0]?.disabled === true) {
    throw new Error("The Nexus DeepSeek profile must have at most one enabled credentials entry. Repair the credentials configuration before reconnecting Nexus.");
  }
  for (const entry of patch.entries) {
    const config = asPlainObject(entry?.config);
    if (isProfilePatchEntry(entry, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN)
      && (config?.provider !== undefined || config?.model !== undefined)
      && !(hasManagedRoute && config.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID)) {
      throw new Error("The Nexus DeepSeek profile has a custom default model. Move that setting to another profile before reconnecting Nexus.");
    }
    if (entry?.id === "credentials") {
      const retainedOptions = owned && entry.disabled !== true && config?.path === undefined
        && (entry.config === undefined || config) && retainDeepseekPatchEntry(entry, config ?? {}).length > 0;
      if (!retainedOptions && !await matchesNexusCredentialPath(profile, config?.path)) {
        throw new Error("The Nexus DeepSeek profile has a custom credential path. Move that setting to another profile before reconnecting Nexus.");
      }
    }
  }
  if (!owned && backup.nexusProfile !== true) {
    const files = await readdir(profile.dir);
    if (files.length && !await removeInterruptedProfileClaim(profile, files)) {
      throw new Error('DeepSeek Harness already has files in its "nexus" profile. Move them before running nexus deepseek on.');
    }
  }
  if (!owned) await writeNexusProfileMarker(profile, installationHome);
  if (!manifestExists) {
    await writeJson(profile.manifestPath, NEXUS_PROFILE_MANIFEST, { mode: 0o600 });
  }
  await writeNexusCredentials(profile, key);
  const entries = patchDeepseekProfilePatchEntries(patch.entries, { ...route, apiKeyEnv: NEXUS_CREDENTIAL_REF });
  const credentials = entries.find((entry) => entry.id === "credentials");
  if (credentials) {
    credentials.config = { ...asPlainObject(credentials.config), path: profile.credentialsPath };
  } else {
    entries.push({ id: "credentials", config: { path: profile.credentialsPath } });
  }
  await writeFileAtomic(profile.patchPath, serializeProfilePatch(entries), { mode: 0o600 });
  await removeInterruptedDeepseekWrites(profile, [profile.credentialsPath, profile.patchPath]);
  if (owned && installationHome) await writeNexusProfileMarker(profile, installationHome);
}

async function assertNexusProfileManifest(profile, { allowMissing = false } = {}) {
  const manifest = await readDeepseekRegularFile(profile.manifestPath);
  if (!manifest.existed && allowMissing) return false;
  if (manifest.existed) {
    try {
      if (isDeepStrictEqual(JSON.parse(manifest.raw), NEXUS_PROFILE_MANIFEST)) return true;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error("The Nexus DeepSeek profile does not have its expected plugin manifest. Move custom plugins to another profile before connecting, launching, or rotating the key.");
}

async function assertNoDeepseekHomeOverrides(profile) {
  for (const [name, description] of [
    [DEEPSEEK_PROFILE_PATCH_FILENAME, "a home-level patch"],
    ["settings.yaml", "legacy settings.yaml"],
  ]) {
    try {
      await lstat(path.join(profile.home, name));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`The isolated Nexus DeepSeek home contains ${description}. Move it before connecting or launching Nexus.`);
  }
}

const NEXUS_PROFILE_MARKER = /^nexus(?: [0-9a-f]{64})?\n$/;

function nexusProfileMarker(home) {
  if (!home) return "nexus\n";
  const identity = deepseekPathIdentity(verifiedDeepseekDirectory(home, { requireTrusted: true }));
  return `nexus ${createHash("sha256").update(identity).digest("hex")}\n`;
}

async function hasNexusProfileMarker(profile, installationHome) {
  const marker = (await readDeepseekRegularFile(profile.ownerPath)).raw;
  return NEXUS_PROFILE_MARKER.test(marker) && !isForeignDeepseekProfileMarker(marker, installationHome);
}

function isForeignDeepseekProfileMarker(marker, installationHome) {
  return Boolean(installationHome && NEXUS_PROFILE_MARKER.test(marker)
    && marker !== "nexus\n" && marker !== nexusProfileMarker(installationHome));
}

export async function isForeignDeepseekProfile(settingsPath, home) {
  const profile = deepseekNexusProfile(settingsPath);
  await assertNexusProfileDirectory(profile);
  return isForeignDeepseekProfileMarker((await readDeepseekRegularFile(profile.ownerPath)).raw, home);
}

export async function isDeepseekProfileClaimedBy(settingsPath, home) {
  const profile = deepseekNexusProfile(settingsPath);
  return await readVerifiedDeepseekProfileMarker(profile) === nexusProfileMarker(home);
}

export class DeepseekProfileClaimSkipError extends Error {
  constructor(profile, reason, cause) {
    super(`Nexus left the DeepSeek profile at ${displayDeepseekPath(profile.dir)} in place ${reason}`, { cause });
  }
}

async function readVerifiedDeepseekProfileMarker(profile) {
  try {
    await assertNexusProfileDirectory(profile);
  } catch (error) {
    const reason = error.message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
    throw new DeepseekProfileClaimSkipError(profile, `because its ownership or permissions could not be verified: ${reason}`, error);
  }
  try {
    return (await readDeepseekRegularFile(profile.ownerPath)).raw;
  } catch (error) {
    throw new DeepseekProfileClaimSkipError(profile, "because it could not read its owner marker.", error);
  }
}

async function writeNexusProfileMarker(profile, home) {
  const marker = nexusProfileMarker(home);
  if ((await readDeepseekRegularFile(profile.ownerPath)).raw !== marker) {
    await writeFileAtomic(profile.ownerPath, marker, { mode: 0o600 });
  }
}

async function removeDeepseekFile(filePath) {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function replaceDeepseekFile(filePath, raw) {
  if (raw) {
    await writeFileAtomic(filePath, raw, { mode: 0o600 });
  } else {
    await removeDeepseekFile(filePath);
  }
}

function directoryChain(directory) {
  const dirs = [directory];
  while (path.dirname(dirs[0]) !== dirs[0]) dirs.unshift(path.dirname(dirs[0]));
  return dirs;
}

export async function assertUnlinkedDeepseekWindowsDirectories(directory) {
  assertNotDeepseekUncPath(directory);
  for (const dir of directoryChain(path.resolve(directory))) {
    const info = await lstat(dir).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) break;
    if (!info.isDirectory()) throw new Error("Cannot verify a private Windows directory for DeepSeek through a linked or non-directory component.");
  }
}

async function verifyLegacyDeepseekPosixDirectories(parent) {
  const dirs = [];
  for (const dir of directoryChain(parent)) {
    const info = await lstatIfPresent(dir);
    if (!info) break;
    if (!info?.isDirectory() || (info.uid !== 0 && info.uid !== process.geteuid())
      || (!(dir !== parent && (info.mode & 0o1000)) && deepseekPosixWritableByOthers(info, dir))) {
      const platform = process.platform === "darwin" ? "macOS" : "Linux";
      throw new Error(`Cannot verify a trusted ${platform} destination for legacy DeepSeek configuration. Review the directory ownership and permissions; Nexus retained the backup.`);
    }
    dirs.push(dir);
  }
  if (process.platform === "darwin") await assertNoDeepseekMacAclGrants(dirs);
  return dirs.at(-1) === parent;
}

async function assertLegacyDeepseekWindowsDirectory(parent, files = []) {
  const targets = directoryChain(parent).map((dir) => ({ path: dir, kind: dir === parent ? "private" : "ancestor" }));
  for (const { path: dir } of targets) {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Cannot verify a private Windows directory for legacy DeepSeek configuration.");
  }
  await assertPrivateDeepseekWindowsAcl([...targets, ...files.map((file) => ({ path: file, kind: "private" }))]);
}

async function assertTrustedLegacyDeepseekRouteFile(file, raw) {
  const resolved = path.resolve(file);
  const parent = path.dirname(resolved);
  if (process.platform === "win32") await assertLegacyDeepseekWindowsDirectory(parent, [resolved]);
  else if (!await verifyLegacyDeepseekPosixDirectories(parent)) {
    throw new Error("The legacy DeepSeek route directory disappeared before recovery.");
  }
  if (process.platform === "darwin") await assertNoDeepseekMacAclGrants([resolved]);
  const trusted = await readDeepseekRegularFile(resolved, { trustedBackup: true }).catch(() => null);
  if (!trusted?.existed || trusted.raw !== raw) {
    throw new Error(`Cannot verify a trusted legacy DeepSeek route in ${displayDeepseekPath(file)}. Review its ownership and permissions; Nexus retained the backup.`);
  }
}

async function writeVerifiedDeepseekFile(file, raw) {
  const parent = path.dirname(path.resolve(file));
  if (process.platform === "win32") {
    await assertLegacyDeepseekWindowsDirectory(parent);
  } else if (process.platform === "darwin" || process.platform === "linux") {
    if (!await verifyLegacyDeepseekPosixDirectories(parent)) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      if (!await verifyLegacyDeepseekPosixDirectories(parent)) {
        throw new Error("The DeepSeek destination directory disappeared during recovery.");
      }
    }
  }
  await writeFileAtomic(file, raw, { mode: 0o600 });
}

async function replaceLegacyDeepseekFile(file, raw) {
  if (raw) await writeVerifiedDeepseekFile(file, raw);
  else {
    const parent = path.dirname(path.resolve(file));
    if (process.platform === "win32") await assertLegacyDeepseekWindowsDirectory(parent);
    else if ((process.platform === "linux" || process.platform === "darwin")
      && !await verifyLegacyDeepseekPosixDirectories(parent)) return;
    await removeDeepseekFile(file);
  }
}

function ownsLegacySettings(settings, snapshot) {
  if (!snapshot) return false;
  const prior = fireworksProvider(parseDeepseekSettings(snapshot.raw ?? ""));
  const provider = fireworksProvider(settings);
  return provider?.apiKeyEnv === DEEPSEEK_API_KEY_ENV && isManagedDeepseekRoute(provider)
    && !isDeepStrictEqual(prior, provider);
}

async function readLegacyImportedSettings(settingsPath, snapshot, archive) {
  const file = path.resolve(`${settingsPath}.imported`);
  const imported = archive ?? await readDeepseekSettingsIfExists(file);
  if (!imported.existed) return imported;
  if (imported.raw === snapshot.raw) return { ...imported, verified: true };
  if (!ownsLegacySettings(imported.settings, snapshot)) return imported;
  if (snapshot.existed) {
    const unrelated = (settings) => {
      const copy = stripDeepseekFireworksSettings(settings);
      delete copy[DEEPSEEK_DEFAULT_MODEL_NS];
      return copy;
    };
    const current = unrelated(imported.settings);
    const anchors = Object.entries(unrelated(parseDeepseekSettings(snapshot.raw ?? "")));
    if (!anchors.length || !anchors.every(([name, value]) => isDeepStrictEqual(current[name], value))) return imported;
  }
  try {
    await assertTrustedLegacyDeepseekRouteFile(file, imported.raw);
    return { ...imported, verified: true };
  } catch {
    return imported;
  }
}

function patchEntryIdentity(entry) {
  return entry?.id ?? entry?.name;
}

function legacyPatchSlot(entries, prior, id, plugin) {
  const original = prior.find((entry) => isProfilePatchEntry(entry, id, plugin));
  const identity = original ? patchEntryIdentity(original) : id;
  const sameSlot = (entry) => isProfilePatchEntry(entry, id, plugin) && patchEntryIdentity(entry) === identity;
  const matches = entries.filter(sameSlot);
  const priorMatches = prior.filter(sameSlot);
  const ambiguous = matches.length > 1 || priorMatches.length > 1;
  const entry = ambiguous ? null : matches[0] ?? null;
  return { entry, original, ambiguous, matches, priorMatches };
}

function ownedLegacyPatchRoute(entries, prior) {
  const slot = legacyPatchSlot(entries, prior, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN);
  const provider = patchEntryFireworksProvider(slot.entry);
  return provider?.apiKeyEnv === DEEPSEEK_API_KEY_ENV && isManagedDeepseekRoute(provider)
    && !isDeepStrictEqual(provider, patchEntryFireworksProvider(slot.original)) ? { ...slot, provider } : null;
}

async function readLegacyDeepseekRoute(settingsPath, backup) {
  for await (const route of legacyDeepseekRoutes(settingsPath, backup)) return route;
  return null;
}

async function* legacyDeepseekRoutes(settingsPath, backup) {
  const patchPaths = backup.profilePatchSnapshots ? await recoverableDeepseekPatchPaths(settingsPath, backup) : [];
  let archivedRoute;
  if (backup.settingsSnapshot) {
    const live = await readDeepseekSettingsIfExists(settingsPath);
    const current = live.existed ? live : await readLegacyImportedSettings(settingsPath, backup.settingsSnapshot);
    const { settings } = current;
    if ((live.existed || current.verified) && ownsLegacySettings(settings, backup.settingsSnapshot)) {
      const route = { provider: fireworksProvider(settings), model: deepseekCurrentModelId(settings) };
      if (live.existed) {
        await assertTrustedLegacyDeepseekRouteFile(settingsPath, live.raw);
        yield route;
      } else archivedRoute = route;
    }
  }
  for (const patchPath of patchPaths) {
    const snapshot = backup.profilePatchSnapshots?.[path.resolve(patchPath)];
    if (!snapshot) continue;
    let patch;
    let route;
    try {
      patch = await readDeepseekProfilePatch(patchPath);
      const prior = snapshot.existed ? parseDeepseekPatch(snapshot.raw, patchPath) : [];
      const owned = ownedLegacyPatchRoute(patch.entries, prior);
      if (!owned) continue;
      const { entry } = legacyPatchSlot(patch.entries, prior, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN);
      route = { provider: owned.provider, model: deepseekProfilePatchFireworksState([owned.entry, entry]).model };
    } catch {
      continue;
    }
    await assertTrustedLegacyDeepseekRouteFile(patchPath, patch.raw);
    yield route;
  }
  if (archivedRoute) yield archivedRoute;
}

export async function readLegacyDeepseekKey({ settingsPath, credentialsPath, dataDir }, backup, { refuseUnattributedKey = false } = {}) {
  backup ??= await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  if (!await readLegacyDeepseekRoute(settingsPath, backup)) return "";
  const { stored, env, envPath, storedKey, envKey, priorStored, priorEnv } =
    await readLegacyDeepseekCredentials(settingsPath, credentialsPath, backup);
  const fromStore = storedKey && storedKey !== priorStored;
  const key = fromStore ? storedKey.trim() : envKey !== priorEnv ? envKey : "";
  if (!key) {
    if (refuseUnattributedKey && (storedKey || envKey || priorStored || priorEnv)) {
      throw new Error("Cannot verify the legacy DeepSeek route uses the signed-in Nexus account. Use nexus deepseek on with the intended key or disconnect explicitly.");
    }
    return "";
  }
  const file = path.resolve(fromStore ? credentialsPath : envPath);
  const parent = path.dirname(file);
  if (process.platform === "win32") await assertLegacyDeepseekWindowsDirectory(parent, [file]);
  else {
    if (!await verifyLegacyDeepseekPosixDirectories(parent)) {
      throw new Error("The legacy DeepSeek credential directory disappeared before migration.");
    }
    if (process.platform === "darwin") await assertNoDeepseekMacAclGrants([file]);
  }
  const checked = await readDeepseekRegularFile(file, { trustedLegacyCredential: true });
  if (!checked.existed || checked.raw !== (fromStore ? stored.raw : env.raw)) {
    throw new Error("The legacy DeepSeek credential store changed before migration. Review it before retrying.");
  }
  return key;
}

function hasLegacyDeepseekBackup(backup) {
  return ["settingsSnapshot", "credentialsSnapshot", "envSnapshot", "profilePatchSnapshots"]
    .some((name) => backup[name] !== undefined);
}

export async function deepseekLegacyFiles({ settingsPath, credentialsPath, dataDir }) {
  const backup = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  return [
    ...(backup.settingsSnapshot ? [settingsPath, `${settingsPath}.imported`] : []),
    ...(backup.credentialsSnapshot ? [credentialsPath] : []),
    ...(backup.envSnapshot ? [deepseekEnvPath(credentialsPath)] : []),
    ...await recoverableDeepseekPatchPaths(settingsPath, backup, { trackedOnly: true }),
  ];
}

export async function hasUnresolvedDeepseekLegacyKey({ settingsPath, credentialsPath, dataDir }) {
  const snapshot = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  if (!hasLegacyDeepseekBackup(snapshot)) {
    return Boolean(await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath, { keyOnly: true }));
  }
  const { storedKey, envKey, priorStored, priorEnv } =
    await readLegacyDeepseekCredentials(settingsPath, credentialsPath, snapshot);
  return Boolean((storedKey && storedKey !== priorStored) || (envKey && envKey !== priorEnv));
}

export async function deepseekNeedsKeySync(paths) {
  const profile = deepseekNexusProfile(paths.settingsPath);
  if (await deepseekBackupMayExist(paths.dataDir, paths.settingsPath)) {
    for (const file of await deepseekLegacyFiles(paths)) {
      if (await mayExist(file)) return true;
    }
  }
  const hasMarker = await mayExist(profile.ownerPath);
  if (await mayExist(profile.credentialsPath) && await readNexusDeepseekKey(paths.settingsPath)) {
    return true;
  }
  if (hasMarker && await mayExist(profile.patchPath) && (await effectiveDeepseekProfileState(profile)).provider) return true;
  return await hasInterruptedDeepseekCredentialWrite(paths.settingsPath) || await hasUnresolvedDeepseekLegacyKey(paths);
}

const UNVERIFIED_PROVIDER_HEADERS = "a legacy Fireworks route with saved provider keys";

async function deepseekLegacyNeedsRecovery(settingsPath, credentialsPath) {
  return Boolean(await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath));
}

export async function unverifiedLegacyDeepseekReason(settingsPath, credentialsPath, options) {
  try {
    return await readUnverifiedLegacyDeepseekReason(settingsPath, credentialsPath, options);
  } catch {
    return "shared configuration or credentials Nexus cannot safely read";
  }
}

async function readUnverifiedLegacyDeepseekReason(settingsPath, credentialsPath, { keyOnly = false } = {}) {
  const [stored, env] = await Promise.all([
    readDeepseekCredentialsIfExists(credentialsPath),
    readDeepseekRegularFile(deepseekEnvPath(credentialsPath)),
  ]);
  const hasSharedKey = Boolean(stored.credentials[DEEPSEEK_API_KEY_ENV]
    || deepseekEnvLines(env.raw).some((line) => readEnvAssignment(line, DEEPSEEK_API_KEY_ENV)));
  if (keyOnly && !hasSharedKey) return "";
  let providerHeaders = false;
  const reason = (provider) => {
    if (!keyOnly && omitHeaders(provider?.headers, PROVIDER_KEY_HEADERS)
      && (provider.apiKeyEnv !== DEEPSEEK_API_KEY_ENV || !hasSharedKey)) return UNVERIFIED_PROVIDER_HEADERS;
    if (provider?.apiKeyEnv !== DEEPSEEK_API_KEY_ENV) return "";
    if (hasSharedKey) return isManagedDeepseekRoute(provider)
      ? "a legacy Fireworks route and shared key" : "a custom Fireworks route and shared key";
    return "";
  };
  for (const file of [settingsPath, `${settingsPath}.imported`]) {
    const settings = await readDeepseekSettingsIfExists(file);
    const found = reason(fireworksProvider(settings.settings));
    if (found && found !== UNVERIFIED_PROVIDER_HEADERS) return found;
    if (found) providerHeaders = true;
  }
  const profiles = await lstatIfPresent(deepseekProfilesDir(settingsPath));
  if (hasSharedKey && profiles?.isSymbolicLink()) return "a shared Fireworks key and a linked profiles directory";
  for (const file of await deepseekPatchPaths(settingsPath, { requireRoot: false, strict: true })) {
    const patch = await readDeepseekProfilePatch(file);
    for (const provider of patchFireworksProviders(patch.entries, { allowUnverified: true })) {
      const found = reason(provider);
      if (found && found !== UNVERIFIED_PROVIDER_HEADERS) return found;
      if (found) providerHeaders = true;
    }
  }
  return !keyOnly && providerHeaders ? UNVERIFIED_PROVIDER_HEADERS : "";
}

export async function deepseekNeedsRestore({ settingsPath, profile = deepseekNexusProfile(settingsPath), credentialsPath, dataDir }) {
  if (await deepseekBackupMayExist(dataDir, settingsPath)) return true;
  return await deepseekScopedNeedsRestore(settingsPath, profile) || deepseekLegacyNeedsRecovery(settingsPath, credentialsPath);
}

async function deepseekScopedNeedsRestore(settingsPath, profile = deepseekNexusProfile(settingsPath)) {
  if (await mayExist(profile.ownerPath) || await mayExist(profile.credentialsPath)
    || await hasInterruptedDeepseekProfileWrite(profile, [profile.credentialsPath, profile.patchPath]).catch(() => true)) return true;
  if (await mayExist(profile.patchPath)) {
    await assertNexusProfileDirectory(profile);
    if (hasScopedProviderKeys((await readDeepseekProfilePatch(profile.patchPath)).entries)) return true;
  }
  return false;
}

async function mayExist(file) {
  assertNotDeepseekUncPath(file);
  if (process.platform === "win32") await assertUnlinkedDeepseekWindowsDirectories(path.dirname(file));
  return lstat(file).then(() => true, (error) => !["ENOENT", "ENOTDIR"].includes(error.code));
}

export function deepseekBackupMayExist(dataDir, settingsPath) {
  return mayExist(deepseekBackupPath(dataDir, settingsPath));
}

async function readLegacyDeepseekCredentials(settingsPath, credentialsPath, backup) {
  const envPath = deepseekEnvPath(credentialsPath);
  const [stored, env] = await Promise.all([
    readDeepseekCredentialsIfExists(credentialsPath),
    readDeepseekRegularFile(envPath),
  ]);
  const storedKey = stored.credentials[DEEPSEEK_API_KEY_ENV];
  const envKey = readLegacyDeepseekEnvKey(env.raw);
  const priorStored = backup.credentialsSnapshot?.raw
    ? parseDeepseekCredentials(backup.credentialsSnapshot.raw)[DEEPSEEK_API_KEY_ENV] : undefined;
  const priorEnv = envKey ? readLegacyDeepseekEnvKey(backup.envSnapshot?.raw ?? "") : "";

  if ((storedKey && !backup.credentialsSnapshot) || (envKey && !backup.envSnapshot)) {
    throw new Error("Cannot verify Nexus wrote a shared DeepSeek key without a snapshot of its store. Review that key and remove it if it was written by Nexus, then retry.");
  }
  if (envKey && envKey !== priorEnv && storedKey && envKey !== storedKey && storedKey !== priorStored) {
    throw new Error(`Cannot verify Nexus owns the differing Fireworks key in the shared DeepSeek environment file at ${envPath}. Review that entry and remove it if it was written by Nexus, then retry.`);
  }
  if ((priorStored && storedKey && storedKey !== priorStored)
    || (priorEnv && envKey && envKey !== priorEnv)) {
    throw new Error("Cannot verify Nexus owns a replacement Fireworks key in the shared DeepSeek credentials. Review the shared key copies and restore the originals or remove Nexus-written entries before retrying.");
  }
  if (((storedKey && storedKey !== priorStored) || (envKey && envKey !== priorEnv))
    && !await readLegacyDeepseekRoute(settingsPath, backup)) {
    throw new Error("Cannot verify Nexus wrote the shared DeepSeek key: the backup has no matching legacy route. Review the shared key before retrying.");
  }
  return { envPath, stored, env, storedKey, envKey, priorStored, priorEnv };
}

function legacyDeepseekEnvUpdate({ env, envKey, priorEnv }, backup) {
  if (!envKey) return;
  const priorRaw = backup.envSnapshot.raw ?? "";
  if (env.raw !== priorRaw && backup.envSnapshot.existed
    && env.raw === upsertEnvAssignment(priorRaw, DEEPSEEK_API_KEY_ENV, envKey)) {
    return { raw: priorRaw, restore: true };
  }
  if (envKey === priorEnv) return;
  const [{ index }] = deepseekEnvAssignments(env.raw, DEEPSEEK_API_KEY_ENV);
  const rest = deepseekEnvLines(env.raw).filter((_, i) => i !== index).join("");
  const originalLine = deepseekEnvAssignments(priorRaw, DEEPSEEK_API_KEY_ENV)[0]?.line;
  const updated = priorEnv ? `${rest}${rest && !/[\r\n]$/.test(rest) ? "\n" : ""}${originalLine}` : rest;
  return { raw: index === 0 && updated && env.raw.startsWith("\uFEFF") ? `\uFEFF${updated}` : updated };
}

async function cleanLegacyDeepseek({ settingsPath, credentialsPath, backupPath, backup }) {
  if (!hasLegacyDeepseekBackup(backup)) {
    const reason = await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath);
    if (reason) {
      throw new Error(`DeepSeek still has ${reason} but no Nexus snapshot proves ownership. Retry nexus deepseek off with the original DSH_HOME, --config-path, and --data-dir as applicable. If the backup is missing, review the shared settings, credentials, and patches, remove stale copies, and rotate the affected keys before retrying.`);
    }
    return false;
  }
  const unsetHeaders = deepseekUnsetProviderHeaders(backup);
  const patchPaths = await recoverableDeepseekPatchPaths(settingsPath, backup);
  const settings = backup.settingsSnapshot || backup.profilePatchSnapshots
    ? await readDeepseekSettingsIfExists(settingsPath) : { settings: {} };
  const importedSettings = !settings.existed && backup.settingsSnapshot
    ? await readLegacyImportedSettings(settingsPath, backup.settingsSnapshot) : undefined;
  const verifiedImport = importedSettings?.verified;
  const skippedSettingsRestore = !settings.existed && backup.settingsSnapshot?.existed && !verifiedImport;
  let remainingSettingsRaw = settings.raw;
  let restoredArchiveRaw;
  const missingSettingsError = "Did not recreate missing shared DeepSeek settings. The backup was retained; review it before explicitly restoring or discarding its contents.";
  if (skippedSettingsRestore && !await readLegacyDeepseekRoute(settingsPath, backup)) throw new Error(missingSettingsError);
  const legacy = await readLegacyDeepseekCredentials(settingsPath, credentialsPath, backup);
  const { envPath, stored, storedKey, priorStored } = legacy;
  let unresolvedDefault = false;
  if (backup.settingsSnapshot && !skippedSettingsRestore) {
    const original = parseDeepseekSettings(backup.settingsSnapshot.raw ?? "");
    const prior = fireworksProvider(original);
    const imported = importedSettings ?? await readDeepseekSettingsIfExists(`${settingsPath}.imported`);
    const effective = settings.existed ? settings.settings : imported.settings;
    const liveProvider = fireworksProvider(effective);
    const liveDefault = effective[DEEPSEEK_DEFAULT_MODEL_NS];
    unresolvedDefault = liveDefault?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID
      && !isDeepStrictEqual(liveDefault, original[DEEPSEEK_DEFAULT_MODEL_NS])
      && (!liveProvider || (isManagedDeepseekRoute(liveProvider) && isDeepStrictEqual(liveProvider, prior)));
    for (const [current, ambiguous] of [[settings, false], [imported, settings.existed]]) {
      const provider = fireworksProvider(current.settings);
      if (ambiguous) {
        if (provider && changedHeaderNames(provider, prior, PROVIDER_KEY_HEADERS).length) throw new UnverifiedDeepseekProviderKeysError();
      } else if (!ownsLegacySettings(current.settings, backup.settingsSnapshot)) {
        assertLegacyDeepseekRoute(provider, prior);
      }
    }
  } else if (!skippedSettingsRestore && backup.profilePatchSnapshots) {
    const imported = await readDeepseekSettingsIfExists(`${settingsPath}.imported`);
    for (const current of [settings, imported]) {
      if (omitHeaders(fireworksProvider(current.settings)?.headers, PROVIDER_KEY_HEADERS)) {
        throw new UnverifiedDeepseekProviderKeysError();
      }
    }
    const effective = settings.existed ? settings.settings : imported.settings;
    const provider = fireworksProvider(effective);
    unresolvedDefault = effective[DEEPSEEK_DEFAULT_MODEL_NS]?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID
      && (!provider || isManagedDeepseekRoute(provider));
  }

  let changed = false;
  let skippedCredentialRestore = false;
  if (backup.envSnapshot?.existed && backup.envSnapshot.raw && !await mayExist(envPath)) {
    skippedCredentialRestore = true;
  } else {
    const update = legacyDeepseekEnvUpdate(legacy, backup);
    if (update) {
      if (update.restore) await writeVerifiedDeepseekFile(envPath, update.raw);
      else await replaceLegacyDeepseekFile(envPath, update.raw);
      changed = true;
    }
  }
  if (backup.credentialsSnapshot?.existed && backup.credentialsSnapshot.raw && !await mayExist(credentialsPath)) {
    skippedCredentialRestore = true;
  } else if (storedKey) {
    const priorRaw = backup.credentialsSnapshot.raw ?? "";
    const expected = serializeDeepseekCredentials(priorRaw, {
      ...parseDeepseekCredentials(priorRaw), [DEEPSEEK_API_KEY_ENV]: storedKey,
    });
    if (stored.raw !== priorRaw && backup.credentialsSnapshot.existed && stored.raw === expected) {
      await writeVerifiedDeepseekFile(credentialsPath, priorRaw);
      changed = true;
    } else if (storedKey !== priorStored) {
      await removeLegacyDeepseekCredential(credentialsPath, stored.raw, priorStored, backup.credentialsSnapshot.existed);
      changed = true;
    }
  }
  const currentSettings = verifiedImport ? importedSettings : settings;
  const recoverySettingsPath = verifiedImport ? `${settingsPath}.imported` : settingsPath;
  if (ownsLegacySettings(currentSettings.settings, backup.settingsSnapshot)) {
    if (!verifiedImport) await assertTrustedLegacyDeepseekRouteFile(settingsPath, settings.raw);
    const next = stripDeepseekFireworksSettings(currentSettings.settings);
    const original = backup.settingsSnapshot?.raw ? parseDeepseekSettings(backup.settingsSnapshot.raw) : {};
    const replay = filterDeepseekRecoverySettings(original, unsetHeaders);
    const priorProvider = replay[DEEPSEEK_LLM_PI_AI_NS]?.providers?.[DEEPSEEK_FIREWORKS_PROVIDER_ID];
    const priorLlm = asPlainObject(original[DEEPSEEK_LLM_PI_AI_NS]);
    const priorProviders = asPlainObject(priorLlm?.providers);
    if (Object.hasOwn(priorProviders ?? {}, DEEPSEEK_FIREWORKS_PROVIDER_ID)) {
      const llm = next[DEEPSEEK_LLM_PI_AI_NS] ??= {};
      (llm.providers ??= {})[DEEPSEEK_FIREWORKS_PROVIDER_ID] = priorProvider;
    } else if (!priorProviders && Object.hasOwn(priorLlm ?? {}, "providers")) {
      const llm = next[DEEPSEEK_LLM_PI_AI_NS] ??= {};
      if (!Object.hasOwn(llm, "providers")) llm.providers = priorLlm.providers;
    } else if (priorProviders && Object.keys(priorProviders).length === 0) {
      const llm = next[DEEPSEEK_LLM_PI_AI_NS] ??= {};
      llm.providers ??= priorProviders;
    } else if (priorLlm && Object.keys(priorLlm).length === 0) {
      next[DEEPSEEK_LLM_PI_AI_NS] ??= priorLlm;
    } else if (!priorLlm && Object.hasOwn(original, DEEPSEEK_LLM_PI_AI_NS)
      && !Object.hasOwn(next, DEEPSEEK_LLM_PI_AI_NS)) {
      next[DEEPSEEK_LLM_PI_AI_NS] = original[DEEPSEEK_LLM_PI_AI_NS];
    }
    const priorDefault = asPlainObject(original[DEEPSEEK_DEFAULT_MODEL_NS]);
    if (priorDefault && currentSettings.settings[DEEPSEEK_DEFAULT_MODEL_NS]?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID) {
      next[DEEPSEEK_DEFAULT_MODEL_NS] = { ...priorDefault, ...asPlainObject(next[DEEPSEEK_DEFAULT_MODEL_NS]) };
    } else if (!priorDefault && Object.hasOwn(original, DEEPSEEK_DEFAULT_MODEL_NS)
      && !Object.hasOwn(next, DEEPSEEK_DEFAULT_MODEL_NS)
      && currentSettings.settings[DEEPSEEK_DEFAULT_MODEL_NS]?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID) {
      next[DEEPSEEK_DEFAULT_MODEL_NS] = original[DEEPSEEK_DEFAULT_MODEL_NS];
    }
    if (!verifiedImport && Object.keys(next).length && backup.settingsSnapshot.existed && settings.raw === serializeYaml(settings.settings)
      && isDeepStrictEqual(next, replay)) {
      await writeVerifiedDeepseekFile(settingsPath, editLegacyMapping(backup.settingsSnapshot.raw, original, replay));
    } else {
      const raw = editLegacyMapping(currentSettings.raw, currentSettings.settings, next);
      const comments = raw ? [] : currentSettings.raw.match(/^#.*/gm) ?? [];
      remainingSettingsRaw = comments.length ? `${comments.join("\n")}\n` : raw;
      if (verifiedImport) restoredArchiveRaw = remainingSettingsRaw;
      else await replaceLegacyDeepseekFile(recoverySettingsPath, remainingSettingsRaw);
    }
    changed = true;
  }

  for (const patchPath of patchPaths) {
    const original = backup.profilePatchSnapshots?.[path.resolve(patchPath)];
    if (!original) {
      try {
        const patch = await readDeepseekProfilePatch(patchPath);
        if ([...patchFireworksProviders(patch.entries, { allowUnverified: true })].some((provider) =>
          omitHeaders(provider.headers, PROVIDER_KEY_HEADERS))) {
          console.error(`DeepSeek may have copied legacy provider keys into ${displayDeepseekPath(patchPath)}. Nexus left this unverified patch unchanged; review it and rotate any copied keys.`);
        }
      } catch {
        console.error(`Cannot check ${displayDeepseekPath(patchPath)} for copied DeepSeek provider keys. Nexus left this unverified patch unchanged; review it and rotate any copied keys.`);
      }
      continue;
    }
    const current = await readDeepseekRegularFile(patchPath);
    if (!current.existed && original.existed) {
      throw new Error(`The backed-up DeepSeek patch ${displayDeepseekPath(patchPath)} disappeared. Restore the original patch path and retry; Nexus retained the backup.`);
    }
    if (current.raw === original.raw) continue;
    const patch = await readDeepseekProfilePatch(patchPath);
    const prior = original.existed ? parseDeepseekPatch(original.raw, patchPath) : [];
    const route = ownedLegacyPatchRoute(patch.entries, prior);
    const routeSlot = route ?? legacyPatchSlot(patch.entries, prior, DEEPSEEK_LLM_PI_AI_ENTRY_ID, DEEPSEEK_LLM_PI_AI_PLUGIN);
    if (routeSlot.ambiguous && routeSlot.matches.some((entry) => {
      const provider = patchEntryFireworksProvider(entry);
      return provider?.apiKeyEnv === DEEPSEEK_API_KEY_ENV && isManagedDeepseekRoute(provider);
    })) {
      throw new Error("Cannot verify duplicate legacy DeepSeek Fireworks routes. Review the shared patch and retained backup before retrying.");
    }
    for (const entry of patch.entries) {
      const provider = patchEntryFireworksProvider(entry);
      if (!provider || entry === route?.entry) continue;
      const matches = prior.filter((row) => patchEntryIdentity(row) === patchEntryIdentity(entry) && patchEntryFireworksProvider(row));
      const priorProvider = matches.length === 1 ? patchEntryFireworksProvider(matches[0]) : null;
      if (entry === routeSlot.entry) assertLegacyDeepseekRoute(provider, priorProvider);
      else {
        if (changedHeaderNames(provider, priorProvider, PROVIDER_KEY_HEADERS).length) {
          throw new UnverifiedDeepseekProviderKeysError();
        }
        if (priorProvider && provider.apiKeyEnv === DEEPSEEK_API_KEY_ENV && isManagedDeepseekRoute(provider)
          && !isDeepStrictEqual(provider, priorProvider)) {
          throw new Error("Cannot verify a legacy DeepSeek Fireworks route in a different plugin instance. Review the shared patch and retained backup before retrying.");
        }
      }
    }
    if (!route) {
      if (!patchFireworksProvider(patch.entries, undefined, { allowUnverified: true })) {
        const defaults = (entries) => entries.filter((entry) =>
          isProfilePatchEntry(entry, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN)
          && entry.config?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID);
        if (defaults(patch.entries).length && !isDeepStrictEqual(defaults(patch.entries), defaults(prior))) {
          unresolvedDefault = true;
        }
      }
      continue;
    }
    await assertTrustedLegacyDeepseekRouteFile(patchPath, patch.raw);
    const entries = restoreLegacyPatchRouting(patch.entries, prior, route, unsetHeaders);
    if (original?.existed) {
      const replay = prior.map((entry) => {
        const provider = patchEntryFireworksProvider(entry);
        const filtered = filterDeepseekRecoveryProvider(provider, unsetHeaders);
        return filtered === provider ? entry : {
          ...entry, config: { ...entry.config, providers: { ...entry.config.providers, [DEEPSEEK_FIREWORKS_PROVIDER_ID]: filtered } },
        };
      });
      if (patch.raw === serializeProfilePatch(patch.entries) && isDeepStrictEqual(entries, replay)) {
        await writeVerifiedDeepseekFile(patchPath, isDeepStrictEqual(replay, prior)
          ? original.raw : editDeepseekPatchPreservingFormat(original.raw, prior, replay));
        changed = true;
        continue;
      }
    }
    await replaceLegacyDeepseekFile(patchPath, entries.length || original?.existed
      ? editDeepseekPatchPreservingFormat(patch.raw, patch.entries, entries) : "");
    changed = true;
  }

  if (skippedSettingsRestore) throw new Error(missingSettingsError);
  if (importedSettings?.existed && !verifiedImport && ownsLegacySettings(importedSettings.settings, backup.settingsSnapshot)) {
    throw new Error("Cannot verify the imported DeepSeek settings archive. Review its ownership and permissions; Nexus retained the backup.");
  }
  if (unresolvedDefault) {
    throw new Error("Cannot verify a legacy DeepSeek Fireworks default model without an attributable provider change. Review the shared settings and retained backup before retrying.");
  }
  if (skippedCredentialRestore) {
    throw new Error("Did not recreate missing shared DeepSeek credential files. The backup was retained; review it before explicitly restoring or discarding its contents.");
  }
  const snapshotSettings = backup.settingsSnapshot?.raw ?? "";
  const liveComments = new Set((verifiedImport ? importedSettings.raw : remainingSettingsRaw)?.match(/^[ \t]*#.*/gm));
  if ((snapshotSettings.match(/^[ \t]*#.*/gm) ?? []).some((comment) => !liveComments.has(comment))
    && Object.keys(parseDeepseekSettings(snapshotSettings)).length === 0) {
    throw new Error("Did not replay missing comments into shared DeepSeek settings. The backup was retained; review it before explicitly restoring or discarding its contents.");
  }
  if (restoredArchiveRaw !== undefined) await replaceLegacyDeepseekFile(recoverySettingsPath, restoredArchiveRaw);
  if (backup.nexusProfile) await writeDeepseekBackup(backupPath, { nexusProfile: true });
  else await removeDeepseekFile(backupPath);
  return changed;
}

function assertLegacyDeepseekRoute(provider, prior) {
  if (!provider || isDeepStrictEqual(provider, prior)) return;
  if (changedHeaderNames(provider, prior, PROVIDER_KEY_HEADERS).length) throw new UnverifiedDeepseekProviderKeysError();
  if (provider.apiKeyEnv === DEEPSEEK_API_KEY_ENV && !isManagedDeepseekRoute(provider)) {
    throw new Error("Cannot verify ownership of a legacy DeepSeek route with a changed endpoint. Review the shared settings and patches before retrying.");
  }
}

async function removeLegacyDeepseekCredential(credentialsPath, raw, priorStored, existed) {
  await replaceLegacyDeepseekFile(credentialsPath, editDeepseekCredentialRef(raw, DEEPSEEK_API_KEY_ENV, priorStored, existed));
}

function editDeepseekCredentialRef(raw, ref, priorStored, existed) {
  const doc = parseDocument(raw);
  const storedPath = doc.get("version") === 1 ? ["refs", ref] : [ref];
  if (priorStored) doc.setIn(storedPath, priorStored);
  else doc.deleteIn(storedPath);
  return renderDeepseekCredentialsAfterRemoval(doc, existed);
}

function resolveDeepseekCredentialRefs(doc, version) {
  const refs = version === 1 ? doc.get("refs", true) : doc.contents;
  return isAlias(refs) ? refs.resolve(doc) : refs;
}

function editScopedDeepseekCredentialRef(raw, value) {
  const doc = parseDocument(raw);
  const version = doc.toJS()?.version;
  const refs = resolveDeepseekCredentialRefs(doc, version);
  const mapping = isMap(refs) ? refs : doc.createNode({});
  const resolve = (node) => isAlias(node) ? node.resolve(doc) : node;
  const pair = mapping.items.find(({ key }) => resolve(key)?.value === NEXUS_CREDENTIAL_REF);
  const old = resolve(pair?.value);
  if (isAlias(pair?.value)) {
    const source = version === 1 && doc.contents.items.find(({ key, value }) =>
      value === old && !["version", "refs", "records"].includes(resolve(key)?.value));
    if (!source) {
      throw new Error("Cannot safely edit the Nexus DeepSeek credential: it aliases another credential. Separate the credentials and remove stale copies before retrying.");
    }
    old.value = null;
  }
  if (old?.anchor) {
    visit(doc, {
      Alias(_key, alias) {
        if (resolve(alias) === old) {
          const empty = doc.createNode(null);
          empty.comment = alias.comment;
          empty.commentBefore = alias.commentBefore;
          return empty;
        }
      },
    });
  }
  if (value === undefined) {
    if (!pair) throw new Error("Cannot safely remove the Nexus DeepSeek credential reference.");
    mapping.items.splice(mapping.items.indexOf(pair), 1);
    return renderDeepseekCredentialsAfterRemoval(doc, false);
  }
  if (version !== 1) doc.contents = doc.createNode({ version: 1, refs: mapping });
  else if (mapping !== refs) doc.set("refs", mapping);
  if (pair) {
    const replacement = doc.createNode(value);
    replacement.comment = pair.value?.comment;
    replacement.commentBefore = pair.value?.commentBefore;
    pair.value = replacement;
  } else mapping.set(NEXUS_CREDENTIAL_REF, value);
  return doc.toString({ lineWidth: 0 });
}

function renderDeepseekCredentialsAfterRemoval(doc, existed) {
  const remainder = doc.toJS();
  if (remainder.version === 1 && Object.keys(remainder.refs ?? {}).length === 0 && !doc.get("refs", true)?.anchor) {
    doc.delete("refs");
    delete remainder.refs;
  }
  const empty = Object.keys(remainder).length === 0
    || (remainder.version === 1 && Object.keys(remainder).length === 1);
  const rewritten = doc.toString({ lineWidth: 0 });
  return empty && !existed && !/^\s*#/m.test(rewritten) ? "" : rewritten;
}

function editLegacyMapping(raw, before, after) {
  if (isDeepStrictEqual(before, after)) return raw;
  if (Object.keys(after).length === 0) return "";
  try {
    const doc = parseDocument(raw);
    updateYamlMapping(doc, doc.contents, before, after);
    const rewritten = doc.toString({ lineWidth: 0 });
    if (isDeepStrictEqual(parseDeepseekSettings(rewritten), after)) return rewritten;
  } catch {
    // YAML diagnostics may contain credentials.
  }
  throw new Error("Cannot safely rewrite legacy DeepSeek settings. Expand YAML aliases and retry.");
}

function filterDeepseekRecoveryProvider(provider, unsetHeaders) {
  if (!omitHeaders(provider?.headers, unsetHeaders)) return provider;
  const filtered = { ...provider };
  removeProviderHeaders(filtered, unsetHeaders);
  return filtered;
}

function filterDeepseekRecoverySettings(settings, unsetHeaders) {
  const provider = fireworksProvider(settings);
  const filtered = filterDeepseekRecoveryProvider(provider, unsetHeaders);
  if (filtered === provider) return settings;
  const llm = settings[DEEPSEEK_LLM_PI_AI_NS];
  return { ...settings, [DEEPSEEK_LLM_PI_AI_NS]: {
    ...llm, providers: { ...llm.providers, [DEEPSEEK_FIREWORKS_PROVIDER_ID]: filtered },
  } };
}

function updateYamlMapping(doc, node, before, after) {
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(after, name)) {
      node.delete(name);
    } else if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) {
      const child = node.get(name, true);
      if (isMap(child) && asPlainObject(before[name]) && asPlainObject(after[name])) {
        updateYamlMapping(doc, child, before[name], after[name]);
      } else {
        node.set(name, doc.createNode(after[name]));
      }
    }
  }
}

function editDeepseekPatchPreservingFormat(raw, before, after) {
  const doc = parseDocument(raw);
  if (!isSeq(doc.contents)) return serializeProfilePatch(after);
  const remaining = [...after];
  doc.contents.items = doc.contents.items.flatMap((node, i) => {
    const row = before[i];
    let index = remaining.indexOf(row);
    if (index < 0) {
      index = remaining.findIndex((next) =>
        !before.includes(next) && (row?.id ?? row?.name) === (next?.id ?? next?.name));
    }
    if (index < 0) return [];
    const [next] = remaining.splice(index, 1);
    if (isMap(node) && asPlainObject(row) && asPlainObject(next)) updateYamlMapping(doc, node, row, next);
    return [node];
  });
  for (const row of remaining) doc.contents.items.push(doc.createNode(row));
  const rewritten = doc.toString({ lineWidth: 0 });
  if (!isDeepStrictEqual(parseDeepseekPatch(rewritten, "DeepSeek patch"), after)) {
    throw new Error("Cannot safely rewrite the DeepSeek patch. Expand YAML aliases in affected entries and retry.");
  }
  return rewritten;
}

function restoreLegacyPatchRouting(entries, prior, route, unsetHeaders) {
  const defaultModel = legacyPatchSlot(entries, prior, DEEPSEEK_AGENT_DEFAULT_MODEL_ENTRY_ID, DEEPSEEK_AGENT_DEFAULT_MODEL_PLUGIN);
  const selectsFireworks = (entry) => entry.config?.provider === DEEPSEEK_FIREWORKS_PROVIDER_ID;
  if (defaultModel.ambiguous && defaultModel.matches.some(selectsFireworks)
    && !isDeepStrictEqual(defaultModel.matches.filter(selectsFireworks), defaultModel.priorMatches.filter(selectsFireworks))) {
    throw new Error("Cannot verify ownership of duplicate legacy DeepSeek default-model entries. Review the shared patch and retained backup before retrying.");
  }
  return entries.flatMap((entry) => {
    if (entry === route.entry) {
      const priorConfig = asPlainObject(route.original?.config);
      const priorProviders = asPlainObject(priorConfig?.providers);
      const config = { ...entry.config };
      const providers = { ...config.providers };
      if (Object.hasOwn(priorProviders ?? {}, DEEPSEEK_FIREWORKS_PROVIDER_ID)) {
        const provider = priorProviders[DEEPSEEK_FIREWORKS_PROVIDER_ID];
        providers[DEEPSEEK_FIREWORKS_PROVIDER_ID] = filterDeepseekRecoveryProvider(provider, unsetHeaders);
      } else {
        delete providers[DEEPSEEK_FIREWORKS_PROVIDER_ID];
      }
      if (Object.keys(providers).length || priorProviders) config.providers = providers;
      else if (Object.hasOwn(priorConfig ?? {}, "providers")) config.providers = priorConfig.providers;
      else delete config.providers;
      return restoreLegacyPatchEntry(entry, config, route.original);
    }
    if (entry === defaultModel.entry && entry && selectsFireworks(entry)) {
      const { provider: _provider, model: _model, ...config } = entry.config;
      const restored = { ...asPlainObject(defaultModel.original?.config), ...config };
      return restoreLegacyPatchEntry(entry, restored, defaultModel.original);
    }
    return [entry];
  });
}

function restoreLegacyPatchEntry(entry, config, original) {
  if (!original || Object.keys(config).length) return retainDeepseekPatchEntry(entry, config);
  const { config: _config, ...row } = entry;
  return [Object.hasOwn(original, "config") ? { ...row, config: original.config } : row];
}

export async function migrateDeepseekProfile({ settingsPath, installationHome, profile = deepseekNexusProfile(settingsPath), credentialsPath, dataDir, beforeWriteProfile, readSavedProviderHeaders, savedProviderHeaders, readStoredKey }) {
  const backupPath = deepseekBackupPath(dataDir, settingsPath);
  const backup = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  if (!hasLegacyDeepseekBackup(backup)) {
    const changed = await cleanLegacyDeepseek({ settingsPath, credentialsPath, backupPath, backup });
    if (readStoredKey) {
      await assertDeepseekKeysNotShared(credentialsPath, () => readClaimedDeepseekKey(settingsPath, { profile, installationHome }), readStoredKey);
    }
    return changed;
  }
  if (installationHome && await isForeignDeepseekProfile(settingsPath, installationHome)) {
    throw new Error("The DeepSeek profile is claimed by another Nexus installation. Automatic migration stopped; the legacy backup was retained.");
  }
  const credentials = await readLegacyDeepseekCredentials(settingsPath, credentialsPath, backup);
  const retainedKeys = retainedLegacyDeepseekKeys(credentials, backup);
  const routes = legacyDeepseekRoutes(settingsPath, backup);
  const { value: legacy } = await routes.next();
  const active = legacy && (await effectiveDeepseekProfileState(profile)).provider;
  if (legacy) {
    const { storedKey, envKey, priorStored, priorEnv } = credentials;
    if ((active || (storedKey && storedKey !== priorStored) || (envKey && envKey !== priorEnv))
      && ((storedKey && storedKey === priorStored) || (envKey && envKey === priorEnv))) {
      throw new Error("A Fireworks key from before Nexus setup is still in shared DeepSeek credentials. Automatic migration stopped; review and remove the shared copy, or reconnect explicitly with the intended key. The backup was retained.");
    }
  }
  const savedHeaders = legacy && !active ? await readSavedProviderHeaders?.() : undefined;
  if (legacy) await assertLegacyDeepseekProviderKeysPreserved(settingsPath, backup,
    active ? await readDeepseekProviderHeaders({ settingsPath }) : savedHeaders,
    savedProviderHeaders, legacy, routes);
  const scopedKey = active ? await readScopedDeepseekKey(profile)
    : retainedKeys.size ? await readClaimedDeepseekKey(settingsPath, { profile }) : "";
  assertDeepseekKeyAbsent(retainedKeys, scopedKey);
  if (legacy && !(active && scopedKey)) {
    const key = await readLegacyDeepseekKey({ settingsPath, credentialsPath, dataDir }, backup, { refuseUnattributedKey: true });
    if (!key) {
      throw new Error("No Fireworks API key found in the legacy DeepSeek stores. Use nexus deepseek on with the intended key or disconnect explicitly.");
    }
    assertDeepseekKeyAbsent(retainedKeys, key);
    await beforeWriteProfile?.();
    if (active) {
      await writeNexusCredentials(profile, key, undefined, installationHome);
      if (installationHome) await writeNexusProfileMarker(profile, installationHome);
    } else {
      const rows = supportedProviderModelRows(legacy.provider);
      await writeNexusProfile(profile, backup, await readDeepseekProfilePatch(profile.patchPath), key, {
        modelId: dropRetiredModelId(legacy.model ?? "") || defaultMainModel(),
        modelIds: [...rows.keys()],
        keptRows: rows,
        previousBaseURL: legacy.provider.baseURL,
        headers: {
          ...(omitHeaders(legacy.provider.headers, PROVIDER_KEY_HEADERS) ?? asPlainObject(legacy.provider.headers)),
          ...savedHeaders,
        },
      }, installationHome);
    }
  }
  return cleanLegacyDeepseek({ settingsPath, credentialsPath, backupPath, backup });
}

async function assertLegacyDeepseekProviderKeysPreserved(settingsPath, backup, headers, savedHeaders,
  first, routes = legacyDeepseekRoutes(settingsPath, backup)) {
  if (!first) ({ value: first } = await routes.next());
  if (!first) return null;
  const identity = (name, value) => JSON.stringify([name.toLowerCase(), value]);
  const kept = new Set([headers, savedHeaders].flatMap((source) =>
    Object.entries(source ?? {}).map(([name, value]) => identity(name, value))));
  const unset = deepseekUnsetProviderHeaders(backup);
  const remaining = new Set();
  const collect = ({ provider }) => {
    for (const [name, value] of Object.entries(asPlainObject(provider.headers) ?? {})) {
      const normalized = name.toLowerCase();
      const key = identity(name, value);
      if (PROVIDER_KEY_HEADERS.includes(normalized) && !unset.includes(normalized) && value && !kept.has(key)) remaining.add(key);
    }
  };
  collect(first);
  for await (const route of routes) collect(route);
  if (!remaining.size) return first;
  for (const file of await recoverableDeepseekPatchPaths(settingsPath, backup)) {
    if (Object.hasOwn(backup.profilePatchSnapshots ?? {}, path.resolve(file))) continue;
    const patch = await readDeepseekProfilePatch(file).catch(() => null);
    if (!patch) continue;
    for (const provider of patchFireworksProviders(patch.entries)) {
      for (const [name, value] of Object.entries(asPlainObject(provider.headers) ?? {})) {
        remaining.delete(identity(name, value));
      }
    }
    if (!remaining.size) return first;
  }
  throw new Error("DeepSeek would discard a provider key saved only in the legacy route. Save the intended provider key in Nexus and retry. The legacy configuration and backup were retained.");
}

export async function disableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, installationHome, profile = deepseekNexusProfile(settingsPath) }) {
  const backupPath = deepseekBackupPath(dataDir, settingsPath);
  let backup = {};
  let backupError;
  try {
    backup = await readDeepseekBackup({ settingsPath, credentialsPath, dataDir });
  } catch (error) {
    backupError = error;
  }
  const cleanLegacy = async () => {
    if (backupError) throw backupError;
    return cleanLegacyDeepseek({ settingsPath, credentialsPath, backupPath, backup });
  };
  if (!backup.nexusProfile && !await mayExist(profile.home)) return await cleanLegacy() ? "stripped" : "unchanged";
  const marker = await readVerifiedDeepseekProfileMarker(profile);
  if (isForeignDeepseekProfileMarker(marker, installationHome)) {
    const changed = await cleanLegacy();
    const removed = await removeDeepseekFile(backupPath);
    return changed || removed ? "stripped" : "unchanged";
  }
  const owned = NEXUS_PROFILE_MARKER.test(marker);
  if (!owned && backup.nexusProfile !== true && !(await deepseekEffectiveFireworksState(settingsPath)).provider) {
    const files = await readDeepseekProfileDirectory(profile);
    if (files.some((file) => isDeepseekWriteTemp(file, profile.credentialsPath) || isDeepseekWriteTemp(file, profile.patchPath))
      || (await readDeepseekCredentialsIfExists(profile.credentialsPath)).credentials[NEXUS_CREDENTIAL_REF]) {
      throw new Error("The isolated DeepSeek profile may still hold credentials, but its ownership could not be verified. Review the credential file and any interrupted writes, remove stale copies, and rotate the affected keys before retrying.");
    }
    assertNoUnverifiedScopedProviderKeys((await readDeepseekProfilePatch(profile.patchPath)).entries);
    if (files.length) await removeInterruptedProfileClaim(profile, files);
    return await cleanLegacy() ? "stripped" : "unchanged";
  }
  let changed = await removeInterruptedDeepseekWrites(profile);
  let patch;
  let patchError;
  const ownedCredentials = new Set();
  try {
    patch = await readDeepseekProfilePatch(profile.patchPath);
    for (const entry of patch.entries) {
      if (entry?.id === "credentials" && await matchesNexusCredentialPath(profile, entry.config?.path)) {
        ownedCredentials.add(entry.config.path);
      }
    }
  } catch (error) {
    patchError = error;
  }
  const stored = await readDeepseekRegularFile(profile.credentialsPath);
  const credentials = parseDeepseekCredentials(stored.raw);
  if (credentials[NEXUS_CREDENTIAL_REF]) {
    const raw = editScopedDeepseekCredentialRef(stored.raw);
    if (parseDeepseekCredentials(raw)[NEXUS_CREDENTIAL_REF]) {
      throw new Error("Cannot safely remove the Nexus DeepSeek credential reference.");
    }
    await replaceDeepseekFile(profile.credentialsPath, raw);
    changed = true;
  }
  if (patchError) throw patchError;
  for (const provider of patchFireworksProviders(patch.entries, { allowUnverified: true })) {
    if (provider.apiKeyEnv === NEXUS_CREDENTIAL_REF && !isScopedFireworksRoute(provider)) {
      throw new Error("Cannot verify ownership of the edited Fireworks route in the Nexus DeepSeek profile. Review its endpoint and remove stale keys before retrying.");
    }
  }
  const { entries } = stripDeepseekProfilePatchEntries(patch.entries, NEXUS_CREDENTIAL_REF);
  const remaining = entries.flatMap((entry) => {
    if (entry?.id !== "credentials" || !ownedCredentials.has(entry.config?.path)) return [entry];
    const { path: _path, ...config } = entry.config;
    return retainDeepseekPatchEntry(entry, config);
  });
  assertNoUnverifiedScopedProviderKeys(remaining);
  if (!isDeepStrictEqual(remaining, patch.entries)) {
    const comments = remaining.length ? [] : (patch.raw.match(/^#.*$/gm) ?? []);
    await replaceDeepseekFile(profile.patchPath, remaining.length
      ? editDeepseekPatchPreservingFormat(patch.raw, patch.entries, remaining)
      : comments.length ? `${comments.join("\n")}\n` : "");
    changed = true;
  }
  const manifest = await readDeepseekRegularFile(profile.manifestPath);
  try {
    if (manifest.existed && isDeepStrictEqual(JSON.parse(manifest.raw), NEXUS_PROFILE_MANIFEST)) {
      changed = await removeDeepseekFile(profile.manifestPath) || changed;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const retained = await readdir(profile.dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (retained.some((file) => file !== path.basename(profile.ownerPath))) {
    if (!owned) {
      await writeNexusProfileMarker(profile);
      changed = true;
    }
  } else {
    changed = await removeDeepseekFile(profile.ownerPath) || changed;
  }
  changed = await cleanLegacy() || changed;
  changed = await removeDeepseekFile(backupPath) || changed;
  return changed ? "restored" : "unchanged";
}

async function removeInterruptedDeepseekWrites(profile, targets = [profile.credentialsPath, profile.patchPath, profile.ownerPath]) {
  let removed = false;
  for (const file of await readDeepseekProfileDirectory(profile)) {
    if (targets.some((target) => isDeepseekWriteTemp(file, target))) {
      await removeDeepseekFile(path.join(profile.dir, file));
      removed = true;
    }
  }
  return removed;
}

function readDeepseekProfileDirectory(profile) {
  return readdir(profile.dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

export async function hasInterruptedDeepseekCredentialWrite(settingsPath) {
  const profile = deepseekNexusProfile(settingsPath);
  return hasInterruptedDeepseekProfileWrite(profile, [profile.credentialsPath]);
}

async function hasInterruptedDeepseekProfileWrite(profile, targets) {
  const info = await lstatIfPresent(profile.dir);
  if (!info) return false;
  if (!info.isDirectory()) throw new Error("The Nexus DeepSeek profile path is not a directory.");
  return (await readDeepseekProfileDirectory(profile)).some((file) => targets.some((target) => isDeepseekWriteTemp(file, target)));
}

function isDeepseekWriteTemp(file, target) {
  const prefix = `.${path.basename(target)}.`;
  return file.startsWith(prefix) && /^[0-9a-f]{12}\.tmp$/u.test(file.slice(prefix.length));
}

async function removeInterruptedProfileClaim(profile, files) {
  for (const file of files) {
    if (!isDeepseekWriteTemp(file, profile.ownerPath)) return false;
    const filePath = path.join(profile.dir, file);
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > 71
      || (process.platform !== "win32" && (info.uid !== process.geteuid() || (info.mode & 0o077)))) return false;
    const { raw } = await readDeepseekRegularFile(filePath);
    if (!"nexus\n".startsWith(raw) && !/^nexus(?: [0-9a-f]{0,64}| [0-9a-f]{64}\n)$/.test(raw)) return false;
  }
  for (const file of files) await removeDeepseekFile(path.join(profile.dir, file));
  return true;
}
