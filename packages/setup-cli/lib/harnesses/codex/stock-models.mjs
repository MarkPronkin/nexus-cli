/**
 * The models stock Codex lists in its picker, as Codex's own catalog rows.
 *
 * `codex debug models` prints the catalog Codex would load, in the same format
 * as `model_catalog_json`. Nexus's `model_catalog_json` replaces that
 * list and stops Codex refreshing it. The probe reads only bundled models
 * from a known installation, with an empty home and no inherited credentials.
 * Visible rows are cached on disk so `--model` checks and catalog pruning
 * read them synchronously.
 */
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { writeFileAtomicSync } from "../../io/atomic-write.mjs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { ensureCacheParent, scopedCacheFilePath } from "../../fireworks/serverless-catalog-cache.mjs";
import { commandFallbackDirs, findCommand } from "../../harness/detect.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { isAbsoluteWindowsPath, windowsSystem32 } from "../../system/win-command.mjs";

const RUN_TIMEOUT_MS = 10_000;
const BUNDLED_BUDGET_MS = 20_000;
// The newest app copy plus one leftover is enough to stand in for a broken one.
const APP_COPIES_TRIED = 2;
// GID 80 is the admin group on every macOS release.
const MACOS_ADMIN_GID = 80;

/** @typedef {{ slug: string, display_name?: string, input_modalities?: string[], [field: string]: unknown }} CodexCatalogRow */

/** @type {CodexCatalogRow[] | null | undefined} undefined until first read */
let snapshot;
/** @type {string | undefined} undefined until first read */
let snapshotVersion;

let skippedUntrusted = 0;
let readRows = false;

/** How many installed Codex binaries the last probe in this process skipped as untrusted. */
export function codexProbeSkippedUntrusted() {
  return skippedUntrusted;
}

export function codexProbeReadRows() {
  return readRows;
}

export const CODEX_PROBE_SKIPPED_NOTE = "Nexus found a Codex install it couldn't verify (file ownership, permissions, or an incomplete install) and "
  + "didn't read its model list, so the GPT models shown may be out of date.";

function cachePath() {
  return scopedCacheFilePath("codex-stock-models.json");
}

/**
 * The rows Codex's picker shows, in catalog order. Hidden rows are Codex
 * internals, not picker entries.
 * @param {unknown} doc a `codex debug models` document (or its `models` array)
 * @returns {CodexCatalogRow[]}
 */
export function parseCodexCatalogModels(doc) {
  const rows = Array.isArray(doc) ? doc : doc?.models;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.filter((row) => row && typeof row.slug === "string" && row.slug && row.visibility !== "hide");
}

function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best-effort cleanup.
  }
}

function trustedOwner(uid) {
  return uid === 0 || uid === process.getuid?.();
}

function installationHome() {
  try {
    return os.userInfo().homedir;
  } catch {
    return "";
  }
}

function trustedWritePermissions(info, platform, userAdminDir = false) {
  if (!(info.mode & 0o022)) return true;
  if (platform !== "darwin" || !info.isDirectory() || info.gid !== MACOS_ADMIN_GID || info.mode & 0o002) return false;
  // macOS admins already have privileged control of root-owned app directories.
  // Homebrew creates its prefix directories owned by the installing user and writable by admin.
  return info.uid === 0 || (userAdminDir && info.uid === process.getuid?.());
}

function isWithin(parent, file) {
  if (!parent) return false;
  const relative = path.relative(parent, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function canonicalOrEmpty(dir) {
  try {
    return dir ? realpathSync(dir) : "";
  } catch {
    return "";
  }
}

function trustedAncestry(anchor, platform, adminPrefix = "") {
  const root = path.parse(anchor).root;
  let dir = root;
  for (const part of ["", ...path.relative(root, anchor).split(path.sep).filter(Boolean)]) {
    dir = path.join(dir, part);
    const info = lstatSync(dir);
    if (!info.isDirectory() || !trustedOwner(info.uid)) return false;
    // A sticky directory still protects the next component if it has a trusted owner.
    if (!(info.mode & 0o1000) && !trustedWritePermissions(info, platform, isWithin(adminPrefix, dir))) return false;
  }
  return true;
}

const MACOS_READ_ACL_PERMISSIONS = new Set([
  "read", "list", "search", "execute", "readattr", "readextattr", "readsecurity",
]);

function trustedMacosAcls(file) {
  const paths = [file];
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    paths.push(dir);
    if (path.dirname(dir) === dir) break;
  }
  const output = execFileSync("/bin/ls", ["-ledqn", "--", ...paths], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    timeout: 1000,
  });
  let listed = 0;
  let needsEntry = false;
  for (const line of output.trimEnd().split("\n")) {
    const mode = /^[d-][rwxstST-]{9}([+@]?)\s/.exec(line);
    if (mode) {
      if (needsEntry) return false;
      listed++;
      needsEntry = mode[1] === "+";
      continue;
    }
    const entry = /^\s+\d+: .+ (allow|deny) ([a-z_,]+)$/.exec(line);
    if (!listed || !entry) return false;
    if (entry[1] === "allow" && !entry[2].split(",").every((permission) => MACOS_READ_ACL_PERMISSIONS.has(permission))) {
      return false;
    }
    needsEntry = false;
  }
  return listed === paths.length && !needsEntry;
}

function trustedFile(file, anchor, platform, executable = true, homebrewPrefix = "") {
  if (!path.isAbsolute(anchor) || !path.isAbsolute(file)) return "";
  try {
    const adminPrefix = canonicalOrEmpty(homebrewPrefix);
    const relative = path.relative(anchor, file);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return "";
    let expected = realpathSync(anchor);
    if (platform !== "win32" && !trustedAncestry(expected, platform, adminPrefix)) return "";
    for (const part of relative.split(path.sep)) {
      expected = path.join(expected, part);
      const actual = realpathSync(expected);
      if (path.relative(expected, actual)) return "";
      if (platform !== "win32") {
        const info = statSync(actual);
        if (!trustedOwner(info.uid) || !trustedWritePermissions(info, platform, isWithin(adminPrefix, actual))) return "";
      }
    }
    if (!statSync(expected).isFile()) return "";
    if (executable && platform !== "win32") accessSync(expected, constants.X_OK);
    if (process.platform === "darwin" && !trustedMacosAcls(expected)) return "";
    return expected;
  } catch {
    return "";
  }
}

function homebrewCodex(file, prefix, root) {
  try {
    const target = realpathSync(file);
    const cask = path.join(realpathSync(root), path.relative(root, prefix), "Caskroom", "codex");
    return trustedFile(target, cask, "darwin", true, prefix);
  } catch {
    return "";
  }
}

/**
 * Codex's standalone installer links `~/.local/bin/codex` to
 * `~/.codex/packages/standalone/current/bin/codex`, and `current` to one
 * release under `releases/`. Trust the link only when its real target lies
 * under that `releases` folder and passes the same owner and permission
 * checks as any other install; a link to anywhere else stays untrusted.
 */
function standaloneCodex(file, home, platform) {
  try {
    const target = realpathSync(file);
    const releases = path.join(realpathSync(home), ".codex", "packages", "standalone", "releases");
    return trustedFile(target, releases, platform);
  } catch {
    return "";
  }
}

function npmCodexAtPrefix(prefix, platform, anchor = prefix, homebrewPrefix = "") {
  const cpu = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const targetOs = { linux: "unknown-linux-musl", darwin: "apple-darwin", win32: "pc-windows-msvc" }[platform];
  if (!cpu || !targetOs) return null;
  const modules = path.join(prefix, platform === "win32" ? "" : "lib", "node_modules");
  const pkg = path.join(modules, "@openai", "codex");
  const launcher = trustedFile(path.join(pkg, "bin", "codex.js"), anchor, platform, false, homebrewPrefix);
  if (!launcher) return null;
  const canonicalPkg = path.dirname(path.dirname(launcher));
  const platformPackage = `codex-${platform}-${process.arch}`;
  const canonicalAnchor = realpathSync(anchor);
  let vendor = path.join(canonicalPkg, "vendor");
  const metadata = [path.join(canonicalPkg, "node_modules"), path.dirname(path.dirname(canonicalPkg))]
    .map((dir) => path.join(dir, "@openai", platformPackage, "package.json"))
    .find(existsSync);
  if (metadata) {
    if (!trustedFile(metadata, canonicalAnchor, platform, false, homebrewPrefix)) return null;
    vendor = path.join(path.dirname(metadata), "vendor");
  }
  const exe = platform === "win32" ? "codex.exe" : "codex";
  const candidates = ["bin", "codex"].map((dir) => path.join(vendor, `${cpu}-${targetOs}`, dir, exe)).filter(existsSync);
  const bin = candidates.length === 1 && trustedFile(candidates[0], canonicalAnchor, platform, true, homebrewPrefix);
  return bin ? { bin, launcher } : null;
}

function npmCodexLauncher(prefix, platform) {
  return path.join(prefix, platform === "win32" ? "" : "lib", "node_modules", "@openai", "codex", "bin", "codex.js");
}

export function installedNpmCodexCommand(installPrefix, platform = process.platform) {
  if (process.platform === "win32" || !path.isAbsolute(installPrefix)) return null;
  return npmCodexAtPrefix(installPrefix, platform);
}

function installedCodexCommands(home, { platform = process.platform, root = path.parse(home).root, installPrefix } = {}, skipped = []) {
  // Node's POSIX mode and ownership checks cannot establish trust in a Windows ACL.
  if (process.platform === "win32") return [];
  const bins = [];
  const brewDirs = new Set([path.join(root, "opt", "homebrew", "bin"), path.join(root, "usr", "local", "bin")]);
  const nodePrefix = path.dirname(path.dirname(process.execPath));
  const nvmRoot = path.join(home, ".nvm", "versions", "node");
  if (installPrefix !== undefined) {
    const npm = installedNpmCodexCommand(installPrefix, platform);
    if (!npm && path.isAbsolute(installPrefix) && existsSync(npmCodexLauncher(installPrefix, platform))) skipped.push(installPrefix);
    return [npm].filter(Boolean);
  }
  if (platform !== "win32" && path.dirname(nodePrefix) === nvmRoot) {
    const npm = npmCodexAtPrefix(nodePrefix, platform, home);
    if (npm) bins.push(npm);
    else if (existsSync(npmCodexLauncher(nodePrefix, platform))) skipped.push(nodePrefix);
  }
  for (const dir of commandFallbackDirs(home, { platform, root, env: {} })) {
    const relative = path.relative(home, dir);
    const anchor = !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) ? home : root;
    const file = path.join(dir, platform === "win32" ? "codex.exe" : "codex");
    const brewPrefix = platform === "darwin" && brewDirs.has(dir) ? path.dirname(dir) : "";
    const native = trustedFile(file, anchor, platform, true, brewPrefix)
      || (brewPrefix ? homebrewCodex(file, brewPrefix, root) : "")
      || (anchor === home ? standaloneCodex(file, home, platform) : "");
    if (native) bins.push({ bin: native });
    const npm = npmCodexAtPrefix(platform === "win32" ? dir : path.dirname(dir), platform, anchor, brewPrefix);
    if (npm) bins.push(npm);
    if (!native && !npm && existsSync(file)) skipped.push(file);
  }
  return bins;
}

/**
 * The `codex` the ChatGPT app ships, or "". The app puts no `codex` on PATH,
 * so an app-only installation needs its own lookup for bundled models.
 * @param {string} home
 * @param {{ platform?: string, root?: string }} [options] `root` prefixes /Applications, as in detect.mjs
 */
export function chatgptAppCodexCommand(home, options = {}) {
  return chatgptAppCodexCommands(home, options)[0] ?? "";
}

/**
 * The trusted `codex` bundled with the ChatGPT app on macOS, if present.
 * Windows probing is disabled until installation ACLs can be verified.
 * @param {string} home
 * @param {{ platform?: string, root?: string }} [options]
 * @returns {string[]}
 */
export function chatgptAppCodexCommands(home, { platform = process.platform, root = "/" } = {}, skipped = []) {
  if (process.platform === "win32") return [];
  if (platform === "win32") return windowsAppCodexCommands(home);
  if (platform !== "darwin") return [];
  const candidate = path.join(root, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
  const bin = trustedFile(candidate, root, platform);
  if (!bin && existsSync(candidate)) skipped.push(candidate);
  return bin ? [bin] : [];
}

// A finished extraction dir is named by a hex hash; `.staging-*` dirs are
// copies still in progress.
const WINDOWS_APP_CODEX_DIR_RE = /^[0-9a-f]+$/i;

/**
 * The Windows app's runnable `codex.exe` copies, most recently written first.
 * The app is the `OpenAI.Codex` Store package, and nothing outside the package
 * may run the `codex.exe` in its WindowsApps folder. So on launch the app
 * extracts a copy to %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe and
 * runs that one. An update extracts a new <hash> dir and prunes the old one,
 * which can survive holding just an older codex.exe: the current build comes
 * first, and the older ones back it up.
 *
 * Ordered by each copy's last-write time on purpose, not by `--version`
 * (which would start every copy): Windows' CopyFile keeps the source file's
 * time, so this is build order. After a rollback a leftover newer build sorts
 * first, which is also what the version rule would pick.
 * @param {string} home
 * @returns {string[]}
 */
function windowsAppCodexCommands(home) {
  try {
    const localAppData = path.join(home, "AppData", "Local");
    const binDir = path.join(localAppData, "OpenAI", "Codex", "bin");
    const copies = [];
    const entries = readdirSync(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !WINDOWS_APP_CODEX_DIR_RE.test(entry.name)) continue;
      const file = trustedFile(path.join(binDir, entry.name, "codex.exe"), home, "win32");
      if (!file) continue;
      try {
        const info = statSync(file);
        if (info.isFile()) copies.push({ file, mtimeMs: info.mtimeMs });
      } catch {
        // A pruned or half-written dir; try the others.
      }
    }
    if (!copies.length) {
      // Tell "installed, but no copy we recognize" apart from "not installed".
      debug(`codex model probe: ChatGPT app bin dir has ${entries.length} entries, none usable`);
    }
    // Ties keep a fixed order (by folder name) so runs agree.
    return copies
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0))
      .map((copy) => copy.file);
  } catch {
    // The app isn't installed, or hasn't been launched since it was.
    return [];
  }
}

/**
 * The desktop apps that read Codex's config.toml: the bundled `codex`
 * of each, or "" for one installed whose binary can't be trusted or located.
 * macOS: the standalone Codex app and every ChatGPT
 * app copy (/Applications and ~/Applications). Windows: the OpenAI Store
 * packages and Codex's own installer path. Linux: the `chatgpt` command and
 * ChatGPT or Codex AppImages and /opt installs. Mirrors the Codex install
 * rules in detect.mjs. Never throws.
 * @param {string} home
 * @param {{ platform?: string, root?: string, env?: NodeJS.ProcessEnv }} [options] `root` prefixes system folders, as in detect.mjs
 * @returns {string[]}
 */
export function codexDesktopApps(home, { platform = process.platform, root = "/", env = process.env } = {}) {
  if (!home && (platform === "linux" || platform === "win32")) return [];
  const found = [];
  const entries = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  if (platform === "darwin") {
    const systemApps = path.join(root, "Applications");
    const appDirs = new Set([systemApps, ...(home ? [path.join(home, "Applications")] : [])]);
    for (const [apps, name] of [...appDirs]
      .flatMap((dir) => ["Codex.app", "ChatGPT.app"].map((app) => [dir, app]))) {
      const app = path.join(apps, name);
      if (!existsSync(app)) continue;
      if (process.platform === "win32" || apps !== systemApps) {
        found.push("");
        continue;
      }
      const bin = ["codex-cli/bin/codex", "codex", "bin/codex"]
        .map((rel) => path.join(app, "Contents", "Resources", ...rel.split("/")))
        .map((candidate) => trustedFile(candidate, root, platform))
        .find(Boolean);
      found.push(bin ?? "");
    }
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA && isAbsoluteWindowsPath(env.LOCALAPPDATA)
      ? env.LOCALAPPDATA
      : path.join(home, "AppData", "Local");
    for (const name of entries(path.join(localAppData, "Packages"))) {
      if (/^OpenAI\.(Codex|ChatGPT)/i.test(name)) found.push("");
    }
    const installed = path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (existsSync(installed)) found.push("");
    if (!found.length && entries(path.join(localAppData, "OpenAI", "Codex", "bin")).some((name) => WINDOWS_APP_CODEX_DIR_RE.test(name))) {
      found.push("");
    }
  } else if (platform === "linux") {
    // A desktop launcher, not codex: never run it for a version, count it as unreadable.
    if (findCommand("chatgpt", { env, platform })) found.push("");
    for (const dir of [path.join(home, "Applications"), path.join(home, ".local", "bin"), path.join(home, "AppImages"), path.join(root, "opt")]) {
      for (const name of entries(dir)) {
        if (/^(chatgpt|codex).*\.appimage$/i.test(name)) found.push("");
      }
    }
    for (const name of entries(path.join(root, "opt"))) {
      if (/^(chatgpt|codex)$/i.test(name)) found.push("");
    }
  }
  return found;
}

const VERSION_TIMEOUT_MS = 3_000;

/**
 * The `x.y.z` in `codex --version` output (`codex-cli 0.169.0-alpha.11.1`
 * reads as `0.169.0`), or "" when there is none. Compared with the shared
 * `compareVersions` (mirrored in the CLI's internal formal models), so
 * prerelease builds of one version tie.
 * @param {unknown} text
 */
export function codexVersionCore(text) {
  // Capped: the input can come from a file, and the unanchored match rescans long digit runs.
  return /(\d+\.\d+\.\d+)/.exec(String(text ?? "").slice(0, 256))?.[1] ?? "";
}

/**
 * The `x.y.z` with any prerelease tag (`codex-cli 0.169.0-alpha.11.1` reads as
 * `0.169.0-alpha.11.1`), or "" when there is none.
 * @param {unknown} text
 */
export function codexVersionFull(text) {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text ?? "").slice(0, 256))?.[1] ?? "";
}

/** `bin --version`, or "" when it fails or takes too long. Never rejects. */
function readCodexVersion(bin, probeHome) {
  return new Promise((resolve) => {
    try {
      const command = codexStockCommand(["--version"], { bin });
      if (!command) {
        resolve("");
        return;
      }
      execFile(command[0], command[1], {
        env: probeEnv(probeHome),
        cwd: probeHome,
        timeout: VERSION_TIMEOUT_MS,
        killSignal: "SIGKILL",
      }, (error, stdout) => {
        resolve(error ? "" : String(stdout));
      });
    } catch {
      resolve("");
    }
  });
}

/**
 * The version core of the codex at `bin` (e.g. the ChatGPT app's), or "" when
 * it can't be read in time. Never rejects.
 * @param {string} bin
 * @param {{ version?: (bin: string) => Promise<string> }} [options]
 */
async function codexBinaryVersion(bin, { version = readCodexVersion } = {}) {
  if (!bin) return "";
  let probeHome;
  try {
    probeHome = makeProbeHome();
    return codexVersionCore(await version(bin, probeHome));
  } catch {
    return "";
  } finally {
    if (probeHome) removeDir(probeHome);
  }
}

/** Versions of all detected desktop installs; unreadable installs are "". */
export async function installedCodexDesktopVersions({ env, platform, root } = {}) {
  return Promise.all(codexDesktopApps(installationHome(), { env, platform, root })
    .map((bin) => codexBinaryVersion(bin)));
}

/**
 * The installed `codex` command's version core ("0.171.0"), or "" when there
 * is none or it can't be read in time. Never rejects. Under NEXUS_TEST=1 it
 * reads NEXUS_TEST_CODEX_VERSION instead of running anything.
 * @param {{ env?: NodeJS.ProcessEnv, command?: string, resolverOptions?: object, version?: (bin: string) => Promise<string> }} [options]
 */
export async function installedCodexVersion({ env = process.env, command, resolverOptions, version = readCodexVersion } = {}) {
  if (env.NEXUS_TEST === "1") return codexVersionCore(env.NEXUS_TEST_CODEX_VERSION);
  try {
    const bins = installedCodexCommands(installationHome(), resolverOptions);
    const canonicalCommand = command && realpathSync(command);
    const cli = canonicalCommand ? bins.find(({ bin, launcher }) => bin === canonicalCommand || launcher === canonicalCommand) : bins[0];
    return await codexBinaryVersion(cli?.bin, { version });
  } catch {
    return "";
  }
}

/**
 * Prefer the newer Codex for its bundled models. A tie or unreadable version keeps the command.
 * @param {string} cli the resolved `codex` command, or ""
 * @param {string} app the ChatGPT app's codex, or ""
 * @param {{ version?: (bin: string) => Promise<string>, log?: (line: string) => void }} [options]
 *   `log` gets one line naming the choice and both versions, never a path
 *   (default: stderr with NEXUS_DEBUG=1)
 * @returns {Promise<string>} "" when neither exists
 */
export async function pickCodexProbeCommand(cli, app, { version, log = debug } = {}) {
  // The log only observes the pick; a logger that throws must not change it.
  const note = (line) => {
    try {
      log(line);
    } catch {
      // Ignored: diagnostics never break `codex on`.
    }
  };
  const cliName = cli.includes(`${path.sep}node_modules${path.sep}@openai${path.sep}`) ? "npm codex" : "codex command";
  if (!cli || !app) {
    note(cli || app
      ? `codex model probe: ${cli ? cliName : "ChatGPT app codex"} (only one installed)`
      : "codex model probe: no codex found");
    return cli || app;
  }
  const [cliVersion, appVersion] = (await Promise.all([version(cli), version(app)])).map(codexVersionCore);
  // Only a readable, strictly newer app wins; if the command's version can't
  // be read, keep it (a failed probe still falls back to the app).
  const useApp = Boolean(cliVersion && appVersion) && compareVersions(appVersion, cliVersion) > 0;
  note(`codex model probe: ${useApp ? "ChatGPT app codex" : cliName} `
    + `(command ${cliVersion || "version unreadable"}, app ${appVersion || "version unreadable"})`);
  return useApp ? app : cli;
}

/**
 * `promise`, or `fallback` once `ms` passes; the loser is left to settle unfollowed.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {T} fallback
 */
function withinMs(promise, ms, fallback) {
  if (!(ms > 0)) return Promise.resolve(fallback);
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, fallback);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), expired]).finally(() => clearTimeout(timer));
}

/** One line on stderr with NEXUS_DEBUG=1, as elsewhere in Nexus; silent otherwise. Never throws. */
export function codexDebug(message) {
  debug(message);
}

function debug(message) {
  try {
    if (process.env.NEXUS_DEBUG === "1") {
      process.stderr.write(`[nexus] ${message}\n`);
    }
  } catch {
    // Diagnostics must never break `codex on`.
  }
}

/**
 * Build a shell-free command for the selected absolute executable.
 */
export function codexStockCommand(args, { bin = "", platform = process.platform } = {}) {
  if (!(platform === "win32" ? isAbsoluteWindowsPath(bin) : path.isAbsolute(bin))) return null;
  if (bin.endsWith(".js")) return null;
  if (platform === "win32" && !/\.exe$/i.test(bin)) return null;
  return [bin, args];
}

function makeProbeHome() {
  return mkdtempSync(path.join(os.tmpdir(), "nexus-codex-models-"));
}

function probeEnv(home) {
  const env = { HOME: home, CODEX_HOME: home, TMPDIR: home };
  if (process.platform === "win32") {
    const system32 = windowsSystem32();
    return { ...env, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, SystemRoot: path.dirname(system32), PATH: system32 };
  }
  return { ...env, PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
}

/** @returns {Promise<CodexCatalogRow[] | null>} */
function runDebugModels(args, probeHome, bin, stockCommand, timeoutMs) {
  const command = stockCommand(["debug", "models", ...args], { bin });
  if (!command) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(command[0], command[1], {
      env: probeEnv(probeHome),
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      cwd: probeHome,
    }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const doc = JSON.parse(stdout);
        const rows = Array.isArray(doc) ? doc : doc?.models;
        resolve(Array.isArray(rows) ? parseCodexCatalogModels(rows) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** @returns {Promise<CodexCatalogRow[]>} Stock Codex's bundled catalog. */
export async function readStockCatalog(options) {
  return (await readStockCatalogResult(options))?.rows ?? [];
}

/** @returns {Promise<{ rows: CodexCatalogRow[], executable: string, version?: string } | null>} */
export async function readStockCatalogResult({
  run = runDebugModels,
  version = readCodexVersion,
  stockCommand = codexStockCommand,
  now = Date.now,
  home = installationHome(),
  resolverOptions,
} = {}) {
  if (process.env.NEXUS_CODEX_MODEL_PROBE === "0") return null;
  let probeHome;
  skippedUntrusted = 0;
  readRows = false;
  try {
    const skipped = [];
    const commands = installedCodexCommands(home, resolverOptions, skipped).map(({ bin }) => bin);
    const apps = resolverOptions?.installPrefix !== undefined
      ? []
      : chatgptAppCodexCommands(home, resolverOptions, skipped).slice(0, APP_COPIES_TRIED);
    skippedUntrusted = skipped.length;
    if (skippedUntrusted) {
      debug(`codex model probe: skipped ${skippedUntrusted} installed codex (failed ownership or permission checks, or incomplete)`);
    }
    if (!commands.length && !apps.length) {
      // Windows installs are never probed, so absence is not established there.
      if (!skippedUntrusted && process.platform !== "win32") debug("codex model probe: no codex found");
      return null;
    }
    probeHome = makeProbeHome();
    const versions = new Map();
    const versionOnce = (bin) => {
      if (!versions.has(bin)) versions.set(bin, version(bin, probeHome));
      return versions.get(bin);
    };
    let ranked = commands;
    if (commands.length > 1) {
      const cores = (await Promise.all(commands.map(versionOnce))).map(codexVersionCore);
      const start = cores[0] ? 0 : 1;
      ranked = commands.slice(0, start).concat(commands.slice(start)
        .map((bin, i) => ({ bin, core: cores[start + i] }))
        .sort((a, b) => Number(Boolean(b.core)) - Number(Boolean(a.core)) || compareVersions(b.core, a.core))
        .map(({ bin }) => bin));
    }
    const cli = ranked[0] ?? "";
    const first = await pickCodexProbeCommand(cli, apps[0] ?? "", { version: versionOnce });
    const bins = [...new Set([first, cli, ...apps, ...ranked].filter(Boolean))];
    const deadline = now() + BUNDLED_BUDGET_MS;
    let empty = null;
    for (const bin of bins) {
      const left = deadline - now();
      if (left <= 0) break;
      const rows = await run(["--bundled"], probeHome, bin, stockCommand, Math.min(RUN_TIMEOUT_MS, left));
      if (!rows) continue;
      if (rows.length) {
        readRows = true;
        const version = codexVersionFull(await withinMs(versionOnce(bin), deadline - now(), ""));
        if (!version) debug("codex model probe: bundled list read, codex version unreadable; GPT plan coverage stays unknown");
        return { rows, executable: bin, version };
      }
      empty ??= { rows, executable: bin };
    }
    return empty;
  } catch {
    return null;
  } finally {
    if (probeHome) removeDir(probeHome);
  }
}

/**
 * Stock Codex's visible catalog rows from the last successful read, or null.
 * Synchronous: reads the disk cache once per process.
 * @returns {CodexCatalogRow[] | null}
 */
export function cachedCodexStockModels() {
  if (snapshot === undefined) {
    try {
      const cached = JSON.parse(readFileSync(cachePath(), "utf8"));
      const rows = cached?.bundled === true ? parseCodexCatalogModels(cached) : [];
      snapshot = rows.length ? rows : null;
      snapshotVersion = snapshot ? codexVersionFull(cached?.codexVersion) : "";
    } catch {
      snapshot = null;
      snapshotVersion = "";
    }
  }
  return snapshot;
}

/** The Codex version `cachedCodexStockModels()` came from, or "" when unknown. */
export function cachedCodexStockVersion() {
  cachedCodexStockModels();
  return snapshotVersion ?? "";
}

/**
 * Re-read stock Codex's catalog and cache it. Best-effort and bounded: a
 * missing Codex, a failed run, or a timeout keeps the previous rows, and so
 * does NEXUS_CODEX_MODEL_PROBE=0, which skips the probe. Never runs Codex
 * under NEXUS_TEST; specs describe the catalog in NEXUS_TEST_CODEX_MODELS (a
 * `codex debug models` document) instead.
 * @param {{ home?: string, resolverOptions?: { platform?: string, root?: string, installPrefix?: string } }} opts
 * @returns {Promise<boolean>} true when fresh rows were cached
 */
export async function refreshCodexStockModels({ home, resolverOptions } = {}) {
  // Kill switch: keep the cached (or fixed) list without running any codex.
  if (process.env.NEXUS_CODEX_MODEL_PROBE === "0") {
    return false;
  }
  let rows = [];
  let version = "";
  try {
    if (process.env.NEXUS_TEST === "1") {
      rows = parseCodexCatalogModels(JSON.parse(process.env.NEXUS_TEST_CODEX_MODELS || "null"));
    } else {
      const result = await readStockCatalogResult({ home, resolverOptions });
      rows = result?.rows ?? [];
      version = result?.version ?? "";
    }
  } catch {
    return false;
  }
  if (!rows.length) {
    return false;
  }
  try {
    writeBundledCodexStockCache(rows, version);
  } catch {
    // The in-memory rows still serve this process.
  }
  snapshot = rows;
  snapshotVersion = version;
  return true;
}

export function writeBundledCodexStockCache(rows, codexVersion = "") {
  const file = cachePath();
  ensureCacheParent(file);
  const doc = { cachedAt: Date.now(), bundled: true, ...(codexVersion ? { codexVersion } : {}), models: rows };
  writeFileAtomicSync(file, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
}

/** Set (or with null, clear) the in-memory rows without touching disk. Tests only. */
export function setCodexStockModelsForTests(rows, codexVersion = "") {
  snapshot = rows;
  snapshotVersion = codexVersion;
}
