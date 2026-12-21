import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  commandFallbackDirs,
  findCommand,
} from "../../harness/detect.mjs";
import { readSmallRegularFile } from "../../harness/owned-asset-dir.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { isAbsoluteWindowsPath, windowsPathEntries } from "../../system/win-command.mjs";
import { windowsProgramFilesRoots } from "../../system/windows-install-roots.mjs";

/**
 * First Pi release with per-project trust gating for `.pi/extensions` and
 * other project-local resources (`@earendil-works/pi-coding-agent` 0.79.0).
 * Older releases auto-execute project extensions on launch with access to
 * Pi's credential registry.
 */
export const PI_PROJECT_TRUST_MIN_VERSION = "0.79.0";
const PI_UPGRADE_COMMAND = "npm uninstall -g @mariozechner/pi-coding-agent && npm install -g @earendil-works/pi-coding-agent";

export const PI_SCOPES = ["@earendil-works", "@mariozechner"];
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;

function parsePiVersionParts(output) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/m.exec(String(output ?? ""));
  if (!match) return null;
  return { core: match.slice(1, 4).join("."), prerelease: Boolean(match[4]) };
}

/**
 * Extract the `x.y.z` semver core (preserving a prerelease tag when present)
 * from `package.json` or `pi --version`.
 * @param {unknown} output
 */
export function parsePiVersion(output) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:(-[0-9A-Za-z.-]+))?/m.exec(String(output ?? ""));
  return match ? `${match[1]}.${match[2]}.${match[3]}${match[4] ?? ""}` : "";
}

function readBoundedText(filePath, maxBytes) {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size > maxBytes) {
      return "";
    }
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function readBoundedPackageJson(filePath) {
  const raw = readBoundedText(filePath, MAX_PACKAGE_JSON_BYTES);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPiAgentPackage(pkg) {
  return PI_SCOPES.some((scope) => pkg?.name === `${scope}/pi-coding-agent`);
}

function isAbsoluteEntry(entry, platform) {
  if (!entry) return false;
  if (platform === "win32") {
    return isAbsoluteWindowsPath(entry);
  }
  return path.posix.isAbsolute(entry);
}

function parsePathEntries(env, platform) {
  const delimiter = platform === "win32" ? ";" : ":";
  const matchedWinPathKey = platform === "win32"
    ? Object.keys(env).find((key) => key.toLowerCase() === "path")
    : undefined;
  const hasRawPath = platform === "win32"
    ? matchedWinPathKey !== undefined
    : env.PATH !== undefined;
  const rawPath = platform === "win32"
    ? String(matchedWinPathKey !== undefined ? env[matchedWinPathKey] ?? "" : "")
    : String(env.PATH ?? "");
  const explicitEmptyPosixPath = platform !== "win32" && hasRawPath && rawPath === "";
  const entries = !hasRawPath
    ? []
    : platform === "win32"
      ? windowsPathEntries(env)
      : rawPath === ""
        ? ["."]
        : rawPath
          .split(delimiter)
          .map((entry) => (entry === "" ? "." : entry));
  const pathKey = platform === "win32" ? matchedWinPathKey || "PATH" : "PATH";
  return { pathKey, delimiter, entries, explicitEmptyPosixPath };
}

function hasPosixParentComponent(file, platform) {
  return platform !== "win32" && file.split("/").includes("..");
}

function realPiPath(file, platform) {
  return hasPosixParentComponent(file, platform) ? realpathSync.native(file) : realpathSync(file);
}

function resolvePiExecutable({ env, platform, root, home, cwd }) {
  const { delimiter, entries, explicitEmptyPosixPath } = parsePathEntries(env, platform);
  // On Windows, cmd.exe searches the current directory before PATH, so a
  // project-local `pi.cmd` / `pi.exe` in `cwd` shadows any later PATH Pi.
  if (platform === "win32" && cwd) {
    const localCandidate = findCommand("pi", { env: { ...env, PATH: cwd }, platform });
    if (localCandidate) {
      return { bin: "", rejectedLocation: "the current directory" };
    }
  }
  for (const entry of entries) {
    const isAbsolute = isAbsoluteEntry(entry, platform);
    if (hasPosixParentComponent(entry, platform)) {
      // Let the filesystem resolve parent components; lexical normalization can change the PATH winner.
      const candidate = `${!isAbsolute && cwd ? `${cwd}/` : ""}${entry}/pi`;
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
      } catch {
        continue;
      }
      return isAbsolute ? { bin: candidate } : { bin: "", rejectedLocation: "a relative PATH entry" };
    }
    const searchEntry = !isAbsolute && cwd ? path.resolve(cwd, entry) : entry;
    const candidate = findCommand("pi", { env: { ...env, PATH: searchEntry }, platform });
    if (!candidate) continue;
    // Never skip a relative PATH winner to approve a later absolute Pi.
    if (!isAbsolute) {
      return { bin: "", rejectedLocation: "a relative PATH entry" };
    }
    return { bin: candidate };
  }
  // On POSIX, an explicitly empty PATH (`PATH=""`) searches only the current
  // directory and must never fall back to global install directories.
  if (explicitEmptyPosixPath) {
    return { bin: "" };
  }
  const fallback = commandFallbackDirs(home, { env, platform, root })
    .filter((entry) => isAbsoluteEntry(entry, platform))
    .join(delimiter);
  const bin = fallback
    ? findCommand("pi", { env: { ...env, PATH: fallback }, platform })
    : "";
  return { bin };
}

function isInsidePathCaseInsensitive(candidatePath, parentDir) {
  if (!candidatePath || !parentDir) return false;
  const resolvedCandidate = path.resolve(candidatePath).toLowerCase();
  const resolvedParent = path.resolve(parentDir).toLowerCase();
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isTrustedWindowsMetadataPath(filePath, { env = process.env, home = "" } = {}) {
  const trustedRoots = [
    home,
    env.USERPROFILE,
    env.APPDATA,
    env.LOCALAPPDATA,
    ...windowsProgramFilesRoots(env),
  ].filter((dir) => typeof dir === "string" && dir.trim());
  if (!trustedRoots.length) return false;
  let realTarget = "";
  try {
    realTarget = realpathSync(filePath);
  } catch {
    return false;
  }
  return trustedRoots.some((rootDir) => {
    try {
      const realRoot = realpathSync(rootDir);
      return isInsidePathCaseInsensitive(filePath, rootDir)
        && isInsidePathCaseInsensitive(realTarget, realRoot);
    } catch {
      return false;
    }
  });
}

function isTrustedLocalMetadataPath(filePath, platform, { env = process.env, home = "", allowOwnGroupWrite = true } = {}) {
  if (platform === "win32") {
    return isTrustedWindowsMetadataPath(filePath, { env, home });
  }
  try {
    const stats = statSync(filePath);
    if ((stats.mode & 0o002) !== 0) return false;
    if ((stats.mode & 0o020) !== 0) {
      const sameOwnGroup = allowOwnGroupWrite && typeof process.getuid === "function"
        && typeof process.getgid === "function"
        && stats.uid === process.getuid()
        && stats.gid === process.getgid();
      if (!sameOwnGroup) return false;
    }
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (stats.uid !== uid && stats.uid !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function declaredPiBinPath(pkg, pkgDir) {
  const raw = typeof pkg?.bin === "string" ? pkg.bin : pkg?.bin?.pi;
  if (typeof raw !== "string" || !raw.trim()) return "";
  const resolved = path.resolve(pkgDir, raw);
  const rel = path.relative(pkgDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return resolved;
}

function isInsideDirectory(candidatePath, parentDir) {
  if (!candidatePath || !parentDir) return false;
  try {
    const realCandidate = realpathSync(candidatePath);
    const realParent = realpathSync(parentDir);
    if (realParent === path.parse(realParent).root) return false;
    const rel = path.relative(realParent, realCandidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

const PROJECT_MANIFEST_MARKERS = [
  "package.json",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

function hasEnclosingGitDir(dir, realHome) {
  let current = dir;
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (realHome && current === realHome) break;
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function isGlobalPackageManagerRoot(dir, realHome) {
  if (!realHome) return false;
  const rel = path.relative(realHome, dir).replace(/\\/g, "/").toLowerCase();
  // Rule out dirs outside home first: the .git walk from one would never reach home and stop.
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  if (hasEnclosingGitDir(dir, realHome)) return false;
  return /^(?:\.config\/yarn\/global|\.local\/share\/pnpm\/global(?:\/[^/]+)?|library\/pnpm\/global(?:\/[^/]+)?|appdata\/local\/yarn\/data\/global|appdata\/local\/pnpm\/global(?:\/[^/]+)?|\.bun\/install\/global|\.volta\/tools\/image\/packages\/[^/]+)$/.test(rel);
}

const GLOBAL_TOOL_DIR_NAMES = new Set([
  ".nvm",
  ".asdf",
  ".nodenv",
  ".volta",
  ".fnm",
  ".mise",
  ".bun",
  ".yarn",
  ".npm-global",
  ".local",
]);

const GLOBAL_TOOL_ENV_VARS = [
  "NVM_DIR",
  "VOLTA_HOME",
  "FNM_DIR",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "NODENV_ROOT",
  "MISE_DATA_DIR",
  "BUN_INSTALL",
  "PNPM_HOME",
  "YARN_GLOBAL_FOLDER",
  "NPM_CONFIG_PREFIX",
];

function resolveEnvToolRoots(env, { realHome = "", cwd = "" } = {}) {
  const roots = new Set();
  if (!env || typeof env !== "object") return roots;
  let realCwd = "";
  if (cwd) {
    try {
      realCwd = realpathSync(cwd);
    } catch {
      realCwd = "";
    }
  }
  const candidates = [];
  for (const key of GLOBAL_TOOL_ENV_VARS) {
    const raw = env[key];
    if (typeof raw === "string" && raw.trim() && path.isAbsolute(raw.trim())) {
      candidates.push(raw.trim());
    }
  }
  if (typeof env.APPDATA === "string" && env.APPDATA.trim()) {
    candidates.push(path.join(env.APPDATA.trim(), "npm"));
  }
  if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    candidates.push(
      path.join(env.LOCALAPPDATA.trim(), "Yarn", "Data", "global"),
      path.join(env.LOCALAPPDATA.trim(), "pnpm"),
      path.join(env.LOCALAPPDATA.trim(), "Volta"),
    );
  }
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (!real || real === path.parse(real).root) continue;
      if (realHome && real === realHome) continue;
      if (hasEnclosingGitDir(path.dirname(real), realHome)) continue;
      if (existsSync(path.join(real, ".pi"))) continue;
      if (
        realCwd
        && (isInsideDirectory(realCwd, real) || (realCwd !== realHome && isInsideDirectory(real, realCwd)))
      ) {
        continue;
      }
      roots.add(real);
    } catch {
      // Ignore missing or unreadable env tool roots.
    }
  }
  return roots;
}

function isDedicatedGlobalToolRoot(dir, realHome, envToolRoots) {
  if (!dir) return false;
  if (envToolRoots?.has(dir)) return true;
  const normalized = dir.replace(/\\/g, "/").toLowerCase();
  if (
    normalized === "/opt/homebrew"
    || normalized === "/usr/local"
    || normalized === "/home/linuxbrew/.linuxbrew"
  ) {
    return true;
  }
  if (realHome) {
    const rel = path.relative(realHome, dir).replace(/\\/g, "/");
    const relLower = rel.toLowerCase();
    if (
      GLOBAL_TOOL_DIR_NAMES.has(rel)
      || rel === ".local/share/pnpm"
      || rel === ".local/share/mise"
      || rel === ".config/yarn/global"
      || relLower === "library/pnpm"
      || relLower === "appdata/roaming/npm"
      || relLower === "appdata/local/yarn/data/global"
      || relLower === "appdata/local/pnpm"
      || relLower === "appdata/local/volta"
    ) {
      return true;
    }
  }
  return isGlobalPackageManagerRoot(dir, realHome);
}

function isGlobalToolRoot(dir, realHome, envToolRoots) {
  if (!dir) return false;
  if (realHome && dir === realHome) return true;
  return isDedicatedGlobalToolRoot(dir, realHome, envToolRoots);
}

function isInsideDedicatedGlobalToolRoot(candidatePath, { home = "", env = process.env, cwd = "" } = {}) {
  if (!candidatePath) return false;
  let current;
  try {
    current = realpathSync(candidatePath);
  } catch {
    return false;
  }
  let realHome = "";
  if (home) {
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = "";
    }
  }
  const envToolRoots = resolveEnvToolRoots(env, { realHome, cwd });
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (isDedicatedGlobalToolRoot(current, realHome, envToolRoots)) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function nodeModulesOwnerDir(candidatePath) {
  if (!candidatePath) return "";
  let current;
  try {
    current = realpathSync(candidatePath);
  } catch {
    return "";
  }
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (path.basename(current) === "node_modules") {
      const owner = path.dirname(current);
      return owner && owner !== fsRoot ? owner : "";
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return "";
}

function enclosingWorkspaceRoots(targetPath, {
  home = "", env = process.env, cwd = "", startAboveNodeModules = false, stopAtGlobalToolRoot = true,
  firstMatchOnly = false, ignorePiMarkerAt = "",
} = {}) {
  if (!targetPath) return [];
  let current;
  try {
    current = realpathSync(targetPath);
  } catch {
    return [];
  }
  if (startAboveNodeModules) {
    const owner = nodeModulesOwnerDir(current);
    if (owner) {
      current = owner;
    }
  }
  let realHome = "";
  if (home) {
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = "";
    }
  }
  const envToolRoots = stopAtGlobalToolRoot ? resolveEnvToolRoots(env, { realHome, cwd }) : undefined;
  const roots = [];
  const fsRoot = path.parse(current).root;
  while (current && (current !== fsRoot || !stopAtGlobalToolRoot)) {
    if (stopAtGlobalToolRoot && isGlobalToolRoot(current, realHome, envToolRoots)) break;
    if (existsSync(path.join(current, ".git"))
      || (current !== ignorePiMarkerAt && existsSync(path.join(current, ".pi")))
      || PROJECT_MANIFEST_MARKERS.some((marker) => existsSync(path.join(current, marker)))) {
      roots.push(current);
      if (firstMatchOnly) break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

function isProjectLocalInstall(candidatePath, cwd, { home = "", env = process.env } = {}) {
  if (enclosingWorkspaceRoots(candidatePath, { home, env, cwd, startAboveNodeModules: true }).length > 0) {
    return true;
  }
  if (isInsideDedicatedGlobalToolRoot(candidatePath, { home, env, cwd })) {
    return false;
  }
  if (!cwd) return false;
  if (isInsideDirectory(candidatePath, cwd)) return true;
  const ownerDir = nodeModulesOwnerDir(candidatePath);
  if (ownerDir && isInsideDirectory(cwd, ownerDir)) return true;
  return enclosingWorkspaceRoots(cwd, { home, env }).some((repoRoot) => isInsideDirectory(candidatePath, repoRoot));
}

function hasStandardNpmPackageLayout(pkg, pkgDir) {
  if (path.basename(pkgDir) !== "pi-coding-agent") return false;
  const scopeDir = path.dirname(pkgDir);
  const scope = path.basename(scopeDir);
  if (!PI_SCOPES.includes(scope) || pkg?.name !== `${scope}/pi-coding-agent`) return false;
  return path.basename(path.dirname(scopeDir)) === "node_modules";
}

function matchesDeclaredEntrypoint(pkg, pkgDir, realBin, platform, { cwd = "", env = process.env, home = "" } = {}) {
  if (!hasStandardNpmPackageLayout(pkg, pkgDir)) return false;
  const effectiveHome = home || env?.HOME || env?.USERPROFILE || os.homedir();
  if (
    isProjectLocalInstall(pkgDir, cwd, { home: effectiveHome, env })
    || isProjectLocalInstall(realBin, cwd, { home: effectiveHome, env })
  ) {
    return false;
  }
  const declared = declaredPiBinPath(pkg, pkgDir);
  if (!declared) return false;
  try {
    return realpathSync(declared) === realBin
      && isTrustedLocalMetadataPath(pkgDir, platform, { env, home })
      && isTrustedLocalMetadataPath(path.join(pkgDir, "package.json"), platform, { env, home })
      && isTrustedLocalMetadataPath(realBin, platform, { env, home });
  } catch {
    return false;
  }
}

// releases-v1 POSIX launchers, with and without the installer-managed Node PATH block.
const MANAGED_LAUNCHER_HASHES = new Set([
  "da0c6a49fe94aadc9765cc7afc6ba6b17e553eed0247d0385c160bc188f5cfbb",
  "99142ef3d4cd5ce154cc568c6e915930632808dd7010666e514551c1430ffd3d",
]);

function matchesManagedLauncher(file) {
  const source = readSmallRegularFile(file, 8 * 1024);
  return source !== null && source !== undefined && MANAGED_LAUNCHER_HASHES.has(createHash("sha256").update(source).digest("hex"));
}

function managedPiPackageDir(bin, realBin, { platform, cwd, env, home, onManagedWorkspace }) {
  if (platform === "win32" || !path.isAbsolute(bin)) return null;
  try {
    const effectiveHome = home || env.HOME || os.homedir();
    const realHome = realpathSync(effectiveHome);
    const agent = path.join(realHome, ".pi", "agent");
    if (realBin !== path.join(agent, "bin", "pi")) return null;

    const trustOptions = { env, home: realHome, allowOwnGroupWrite: false };
    const trusted = (target) => {
      for (let dir = target; dir !== realHome; dir = path.dirname(dir)) {
        if (!isTrustedLocalMetadataPath(dir, platform, trustOptions)) return false;
      }
      return isTrustedLocalMetadataPath(realHome, platform, trustOptions);
    };
    const readMetadata = (file, limit) => realpathSync(file) === file && trusted(file)
      ? readSmallRegularFile(file, limit)?.toString("utf8")
      : undefined;
    const binDir = realPiPath(path.dirname(bin), platform);
    const relBinDir = path.relative(effectiveHome, path.dirname(bin));
    const install = path.join(agent, "install");
    if (path.resolve(realHome, relBinDir) !== binDir || !isInsideDirectory(binDir, realHome)) return null;
    const uid = process.getuid?.();
    const verifyChain = (start, end, releaseRoot, direct = false) => {
      let current = start;
      for (let depth = 0; depth < 16; depth += 1) {
        const parent = path.dirname(current);
        if (!isInsideDirectory(parent, realHome) || realpathSync(parent) !== parent || !trusted(parent)
          || hasEnclosingGitDir(parent, realHome)
          || enclosingWorkspaceRoots(parent, { home: realHome, cwd, env, startAboveNodeModules: Boolean(releaseRoot) })
            .some((root) => root !== releaseRoot)) return false;
        const entry = lstatSync(current);
        if (uid === undefined || entry.uid !== uid) return false;
        // POSIX link permissions are not enforced; its containing directory controls replacement.
        if (!entry.isSymbolicLink()) return (depth > 0) !== direct && current === end && entry.isFile() && (entry.mode & 0o022) === 0;
        const target = readlinkSync(current);
        if (/(?:^|\/)\.\.(?:\/|$)/.test(target.replace(/^(?:\.\.\/)+/, ""))) return false;
        current = path.resolve(parent, target);
      }
      return false;
    };
    // With no usable bin dir on PATH, Pi's installer makes the launcher itself
    // the entrypoint and records it as "script" instead of linking to it.
    const entrypoint = path.join(binDir, path.basename(bin));
    const direct = entrypoint === realBin;
    if (!verifyChain(entrypoint, realBin, undefined, direct) || !matchesManagedLauncher(realBin)) return null;
    const [workspaceRoot] = enclosingWorkspaceRoots(realHome, {
      stopAtGlobalToolRoot: false, firstMatchOnly: true, ignorePiMarkerAt: realHome,
    });
    if (workspaceRoot) {
      onManagedWorkspace?.(workspaceRoot);
      return null;
    }
    const manifest = JSON.parse(readMetadata(path.join(install, "managed-install.json"), MAX_PACKAGE_JSON_BYTES) ?? "null");
    if (manifest?.kind !== "pi-managed-install" || manifest.layout !== "releases-v1"
      || typeof manifest.entrypoint?.path !== "string") return null;
    const linked = manifest.entrypoint.type === "symlink";
    if (!linked && !(direct && manifest.entrypoint.type === "script")) return null;
    const recorded = manifest.entrypoint.path.startsWith("~/")
      ? path.join(effectiveHome, manifest.entrypoint.path.slice(2))
      : manifest.entrypoint.path;
    if (!path.isAbsolute(recorded)) return null;
    // Rerunning the installer once a bin dir is on PATH records a link, while an
    // older PATH entry can still reach the launcher itself: the link must lead to it.
    // The marker names the link by the home path the installer saw, as PATH does.
    if (direct && linked
      ? !verifyChain(path.resolve(realHome, path.relative(effectiveHome, recorded)), realBin)
      : path.resolve(recorded) !== path.resolve(bin)) return null;

    const pointer = readMetadata(path.join(install, "current-version"), 256);
    const version = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\n$/.exec(pointer ?? "")?.[1];
    if (!version) return null;
    const releaseRoot = path.join(install, "releases", version);
    const modules = path.join(releaseRoot, "node_modules");
    const pkgDir = path.join(modules, "@earendil-works", "pi-coding-agent");
    const pkg = JSON.parse(readMetadata(path.join(pkgDir, "package.json"), MAX_PACKAGE_JSON_BYTES) ?? "null");
    if (!hasStandardNpmPackageLayout(pkg, pkgDir) || pkg.version !== version) return null;
    const declared = declaredPiBinPath(pkg, pkgDir);
    const releaseBin = path.join(modules, ".bin", "pi");
    if (!declared || realpathSync(declared) !== declared || !trusted(declared) || !statSync(declared).isFile()
      || realpathSync(path.dirname(releaseBin)) !== path.dirname(releaseBin) || !trusted(path.dirname(releaseBin))
      || realpathSync(releaseBin) !== declared || !verifyChain(releaseBin, declared, releaseRoot)) return null;
    accessSync(declared, constants.X_OK);
    return pkgDir;
  } catch {
    return null;
  }
}

const DISTRO_PI_LAUNCHER = '#!/bin/sh\nexport PI_SKIP_VERSION_CHECK=1\nexec /usr/lib/pi-coding-agent/pi "$@"\n';
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

export function acceptsDistroPiMetadata({ protectedPaths, launcher, nativeTarget, packageName }) {
  return protectedPaths === true && launcher === DISTRO_PI_LAUNCHER && nativeTarget === true
    && packageName === "@earendil-works/pi-coding-agent";
}

function isProtectedSystemEntry(file, kind, executable = false) {
  const info = lstatSync(file);
  return info.uid === 0 && (info.mode & 0o022) === 0
    && (kind === "directory" ? info.isDirectory() : info.isFile())
    && (!executable || (info.mode & 0o111) === 0o111);
}

function isElfExecutable(file) {
  const header = Buffer.alloc(ELF_MAGIC.length);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readSync(fd, header, 0, header.length, 0) === header.length && header.equals(ELF_MAGIC);
  } finally {
    closeSync(fd);
  }
}

function distroPiPackageDir(bin, root) {
  const usr = path.join(root, "usr");
  const binDir = path.join(usr, "bin");
  const lib = path.join(usr, "lib");
  const pkgDir = path.join(lib, "pi-coding-agent");
  const pkgPath = path.join(pkgDir, "package.json");
  const target = path.join(pkgDir, "pi");
  const launcherPath = path.join(binDir, "pi");
  const alias = path.join(root, "bin");
  if (bin !== launcherPath && bin !== path.join(alias, "pi")) return null;
  try {
    const protectedPaths = realpathSync(root) === root
      && [root, usr, binDir, lib, pkgDir].every((dir) => isProtectedSystemEntry(dir, "directory"))
      && isProtectedSystemEntry(launcherPath, "file", true)
      && isProtectedSystemEntry(target, "file", true)
      && isProtectedSystemEntry(pkgPath, "file");
    if (!protectedPaths) return null;
    if (bin !== launcherPath) {
      const link = lstatSync(alias);
      if (!link.isSymbolicLink() || link.uid !== 0) return null;
      const destination = readlinkSync(alias);
      if (destination !== "usr/bin" && destination !== binDir) return null;
    }
    const launcher = readSmallRegularFile(launcherPath, DISTRO_PI_LAUNCHER.length)?.toString("utf8");
    const pkg = JSON.parse(readSmallRegularFile(pkgPath, MAX_PACKAGE_JSON_BYTES)?.toString("utf8") ?? "null");
    return acceptsDistroPiMetadata({ protectedPaths, launcher, nativeTarget: isElfExecutable(target), packageName: pkg?.name })
      ? pkgDir : null;
  } catch {
    return null;
  }
}

/**
 * Locate the `@earendil-works/pi-coding-agent` or `@mariozechner/pi-coding-agent`
 * package directory that owns `bin` (via symlink resolution or Windows npm shim layout).
 * When `verifyEntrypoint` is true, requires a standard `node_modules/<scope>/pi-coding-agent`
 * install outside `cwd` (and its enclosing git workspace) whose declared `bin.pi`
 * entrypoint matches `bin` and whose metadata path is trusted on the host OS.
 * The recognized root-owned Linux distro launcher instead uses its fixed system
 * layout to verify the native entrypoint and package metadata.
 * @param {string} bin
 * @param {string} [platform]
 * @param {{ verifyEntrypoint?: boolean, cwd?: string, env?: NodeJS.ProcessEnv, home?: string, root?: string, onManagedWorkspace?: (root: string) => void }} [options]
 */
export function piPackageDirForBinary(
  bin,
  platform = process.platform,
  { verifyEntrypoint = false, cwd = "", env = process.env, home = "", root = "/", onManagedWorkspace } = {},
) {
  if (platform === "linux") {
    const distroPackage = distroPiPackageDir(bin, root);
    if (distroPackage) return distroPackage;
  }
  let realBin = "";
  let current = "";
  try {
    realBin = realPiPath(bin, platform);
    current = path.dirname(realBin);
  } catch {
    current = "";
  }
  if (current) {
    if (platform !== "win32" && path.basename(realBin) === "pi"
      && path.basename(current) === "bin" && path.basename(path.dirname(current)) === "agent"
      && path.basename(path.dirname(path.dirname(current))) === ".pi") {
      return managedPiPackageDir(bin, realBin, { platform, cwd, env, home, onManagedWorkspace });
    }
    for (let depth = 0; depth < 6; depth += 1) {
      const pkg = readBoundedPackageJson(path.join(current, "package.json"));
      if (isPiAgentPackage(pkg)) {
        if (!verifyEntrypoint || matchesDeclaredEntrypoint(pkg, current, realBin, platform, { cwd, env, home })) {
          return current;
        }
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  // Windows npm global shims (`pi.cmd` / `pi`) invoke a sibling `node_modules/<scope>/pi-coding-agent`.
  if (platform === "win32") {
    const shimText = readBoundedText(bin, 8 * 1024);
    const binDir = path.dirname(bin);
    for (const scope of PI_SCOPES) {
      if (!shimText.includes(`${scope}\\pi-coding-agent`) && !shimText.includes(`${scope}/pi-coding-agent`)) {
        continue;
      }
      const pkgDir = path.join(binDir, "node_modules", scope, "pi-coding-agent");
      const pkg = readBoundedPackageJson(path.join(pkgDir, "package.json"));
      if (isPiAgentPackage(pkg)) {
        if (!verifyEntrypoint) return pkgDir;
        const effectiveHome = home || env?.HOME || env?.USERPROFILE || os.homedir();
        if (
          isProjectLocalInstall(pkgDir, cwd, { home: effectiveHome, env })
          || isProjectLocalInstall(bin, cwd, { home: effectiveHome, env })
        ) {
          return null;
        }
        const declared = declaredPiBinPath(pkg, pkgDir);
        const relEntry = declared ? path.relative(pkgDir, declared).replaceAll("\\", "/") : "";
        if (
          relEntry
          && (shimText.includes(relEntry) || shimText.includes(relEntry.replaceAll("/", "\\")))
          && isTrustedLocalMetadataPath(bin, platform, { env, home })
          && isTrustedLocalMetadataPath(pkgDir, platform, { env, home })
          && isTrustedLocalMetadataPath(path.join(pkgDir, "package.json"), platform, { env, home })
          && isTrustedLocalMetadataPath(declared, platform, { env, home })
        ) {
          try {
            return realpathSync(pkgDir);
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

/**
 * The working directory, or null when it was removed (process.cwd() throws
 * then). The project-local checks need it, so lookups fail closed on null.
 */
export function currentDirOrNull() {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

/**
 * The `pi` that would run: the PATH winner (or a standard fallback dir when
 * PATH has none), or "" when the winner is relative or PATH is explicitly empty.
 * Absolute POSIX entries containing `..` keep their spelling for filesystem lookup.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, root?: string, home?: string, cwd?: string }} [options]
 */
export function resolvedPiBinary({
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  cwd = currentDirOrNull(),
} = {}) {
  // Without a working directory the project-local checks can't run: no Pi.
  if (cwd === null) return "";
  return resolvePiExecutable({ env, platform, root, home, cwd }).bin;
}

export function installedPiPackageDir({
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  cwd = currentDirOrNull(),
  onManagedWorkspace,
} = {}) {
  if (cwd === null) return null;
  const { bin } = resolvePiExecutable({ env, platform, root, home, cwd });
  return bin ? piPackageDirForBinary(bin, platform, { verifyEntrypoint: true, cwd, env, home, root, onManagedWorkspace }) : null;
}

/**
 * The installed Pi version for the winning `pi` command on `PATH` (or standard
 * fallback dirs when `PATH` has no `pi`), or "" when it cannot be read, when
 * the winning `PATH` entry is relative, or when the package lives inside `cwd`
 * or its enclosing git workspace.
 * Absolute POSIX entries containing `..` are resolved by the filesystem before
 * checking package metadata; the Linux distro resolver still requires a system path.
 * Pure filesystem metadata lookup: reads the resolved binary's owning
 * `package.json` and never executes `pi` (failing closed when package metadata
 * is unavailable).
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, root?: string, home?: string, cwd?: string, onManagedWorkspace?: (root: string) => void }} [options]
 */
export function installedPiVersion({
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  cwd = currentDirOrNull(),
  onManagedWorkspace,
} = {}) {
  try {
    const pkgDir = installedPiPackageDir({ env, platform, root, home, cwd, onManagedWorkspace });
    return pkgDir ? parsePiVersion(readBoundedPackageJson(path.join(pkgDir, "package.json"))?.version) : "";
  } catch {
    return "";
  }
}

/** Whether `version` enforces per-project trust gating; unknown or prerelease < 0.79.0 counts as no. */
export function piSupportsProjectTrust(version) {
  const parts = parsePiVersionParts(version);
  if (!parts) return false;
  const cmp = compareVersions(parts.core, PI_PROJECT_TRUST_MIN_VERSION);
  if (cmp < 0) return false;
  if (cmp === 0 && parts.prerelease) return false;
  return true;
}

/** Whether Pi's own installer launcher exists but isn't the `pi` this process resolves. */
function managedPiLauncherIsShadowed({ env, platform, root, home, cwd }) {
  if (platform === "win32" || !home) return false;
  try {
    const launcher = path.join(home, ".pi", "agent", "bin", "pi");
    if (!statSync(launcher).isFile()) return false;
    accessSync(launcher, constants.X_OK);
    const { bin: found } = resolvePiExecutable({ env, platform, root, home, cwd });
    return !found || realPiPath(found, platform) !== realpathSync(launcher);
  } catch {
    return false;
  }
}

/**
 * Return an actionable reason why Nexus must not store an API credential in
 * Pi, or "" when Pi enforces per-project trust.
 * @param {{
 *   settings?: Record<string, unknown>,
 *   settingsPath?: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   root?: string,
 *   home?: string,
 *   cwd?: string,
 *   version?: string,
 * }} [options]
 */
export function piProjectTrustIssue({
  settings = {},
  settingsPath = "",
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  cwd = currentDirOrNull(),
  version,
  retryCommand = "nexus pi on",
} = {}) {
  if (settings?.defaultProjectTrust === "always") {
    const where = settingsPath || "~/.pi/agent/settings.json";
    return `Pi's \`defaultProjectTrust\` is set to "always" in ${where}, which automatically runs `
      + "untrusted project extensions with access to Pi's credentials. "
      + `Set \`defaultProjectTrust\` to "ask" or "never" (or remove it), then run \`${retryCommand}\` again.`;
  }
  let managedWorkspace;
  const installed = version !== undefined
    ? parsePiVersion(version)
    : installedPiVersion({ env, platform, root, home, cwd, onManagedWorkspace: (workspace) => { managedWorkspace = workspace; } });
  if (!installed && managedWorkspace) {
    return "Nexus could not trust managed Pi because it found a project marker in or above your home directory: "
      + `${JSON.stringify(managedWorkspace)}. Check for a Git checkout or package manifest there, or use a trusted global Pi installation.`;
  }
  if (!installed && version === undefined && managedPiLauncherIsShadowed({ env, platform, root, home, cwd })) {
    // Installing another Pi here would leave two; the one already installed
    // only needs to be the `pi` this process finds.
    return "Could not determine the installed Pi version. Pi's own installer put `pi` in "
      + "~/.pi/agent/bin, but that is not the `pi` Nexus finds on its PATH, so Nexus can't check it. "
      + `Run \`${retryCommand}\` from a terminal where \`pi\` works.`;
  }
  if (!installed) {
    const lookup = version === undefined && cwd !== null ? resolvePiExecutable({ env, platform, root, home, cwd }) : null;
    if (lookup?.rejectedLocation) {
      return `Could not determine the installed Pi version. Nexus found \`pi\` through ${lookup.rejectedLocation} but cannot trust it. `
        + `Run \`${retryCommand}\` where a verified global Pi is found first on an absolute PATH entry.`;
    }
    if (lookup?.bin) {
      return "Could not determine the installed Pi version. Nexus found `pi` but could not verify its installation. "
        + `Nexus requires a verifiable Pi ${PI_PROJECT_TRUST_MIN_VERSION} or newer before storing a credential in Pi. `
        + `Make sure a verified Pi comes first on PATH. Install or upgrade Pi globally (\`${PI_UPGRADE_COMMAND}\`) if needed, `
        + `then run \`${retryCommand}\` again.`;
    }
    return "Could not determine the installed Pi version. Nexus requires Pi "
      + `${PI_PROJECT_TRUST_MIN_VERSION} or newer (with per-project trust gating) before storing `
      + `a credential in Pi. Install or upgrade Pi (\`${PI_UPGRADE_COMMAND}\`) so \`pi\` is on `
      + `PATH, then run \`${retryCommand}\` again.`;
  }
  if (!piSupportsProjectTrust(installed)) {
    return `Pi ${installed} automatically runs project extensions with access to Pi's credentials. `
      + `Nexus requires Pi ${PI_PROJECT_TRUST_MIN_VERSION} or newer (with per-project trust gating). `
      + `Upgrade Pi (\`${PI_UPGRADE_COMMAND}\`), then run \`${retryCommand}\` again.`;
  }
  return "";
}
