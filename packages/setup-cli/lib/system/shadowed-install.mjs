import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { DATA_DIRNAME } from "./data-dir.mjs";
import { COMMAND, LAUNCHER_ENTRY_SOURCE } from "./launchers.mjs";
import { versionIsNewer } from "./update-cache.mjs";

const INSTALL_COMMAND = "curl -fsSL https://nexus.fireworks.ai/install.sh | bash";
const PACKAGE_SUBDIR = path.join("packages", "setup-cli");
const LAUNCHER_READ_BYTES = 8192;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
/**
 * A double-quoted, single-quoted or bare path ending in the CLI entry point,
 * as launchers write it. Each quoted form allows the other quote inside, so a
 * home such as /home/o'neil keeps its whole path.
 */
const LAUNCHER_ENTRY_PATHS = new RegExp(
  String.raw`"([^"\r\n]*${LAUNCHER_ENTRY_SOURCE})"|'([^'\r\n]*${LAUNCHER_ENTRY_SOURCE})'|([^\s"']*${LAUNCHER_ENTRY_SOURCE})`,
  "g",
);
const ENTRY_NAMES = new Set(["nexus.mjs", "fireconnect.mjs"]);

/** The `packages/setup-cli` directory this process is running from. */
export function runningPackageDir() {
  return fileURLToPath(new URL("../..", import.meta.url));
}

function realpathOrNull(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
}

/**
 * Up to `maxBytes` of a regular file, or "" for anything else. Opens without
 * blocking and checks the open descriptor, so a pipe or device in place of
 * the file cannot stall the CLI.
 */
function readRegularFile(file, maxBytes, { whole = false } = {}) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile() || (whole && stats.size > maxBytes)) {
      return "";
    }
    const buffer = Buffer.alloc(Math.min(maxBytes, stats.size));
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing to release.
      }
    }
  }
}

/** A package's manifest, read as a bounded regular file, or null. */
function readManifest(packageDir) {
  try {
    const manifest = JSON.parse(readRegularFile(path.join(packageDir, "package.json"), MANIFEST_MAX_BYTES, { whole: true }));
    return manifest && typeof manifest === "object" ? manifest : null;
  } catch {
    return null;
  }
}

function readVersion(packageDir) {
  const version = readManifest(packageDir)?.version;
  return typeof version === "string" && VERSION_PATTERN.test(version) ? version : "";
}

/** The file a dependency's manifest says it loads from, relative to its dir. */
function dependencyEntry(manifest) {
  let { exports } = manifest;
  if (exports && typeof exports === "object" && "." in exports) {
    exports = exports["."];
  }
  while (exports && typeof exports === "object" && !Array.isArray(exports)) {
    exports = exports.import ?? exports.node ?? exports.default ?? exports.require;
  }
  if (typeof exports === "string") {
    return exports;
  }
  return typeof manifest.main === "string" ? manifest.main : "index.js";
}

/**
 * True when every runtime dependency of `manifest` is installed under
 * `packageDir` with the file it loads from. Only `dependencies` count, as for
 * the CLI's own dependency check: npm may leave an optional dependency out of
 * a complete install, and the CLI declares no peer dependencies. Manifests are
 * read bounded, so a swapped or oversized one can't stall the check.
 */
function dependenciesInstalled(packageDir, manifest) {
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const dir = path.join(packageDir, "node_modules", name);
    const dependency = readManifest(dir);
    if (!dependency) {
      return false;
    }
    // An entry that points outside the dependency's own folder says nothing
    // about whether that dependency is installed.
    const entry = path.resolve(dir, dependencyEntry(dependency));
    const inside = path.relative(dir, entry);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) {
      return false;
    }
    try {
      if (!statSync(entry).isFile()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * The package directory a `nexus` command on PATH runs: a link to the entry
 * point (npm global, `npm link`) or a launcher script that names it.
 *
 * @param {string} file
 * @returns {string | null} real path of the package directory
 */
function packageDirOfCommand(file) {
  const real = realpathOrNull(file);
  if (!real) {
    return null;
  }
  let entry = real;
  if (!ENTRY_NAMES.has(path.basename(real))) {
    // Comments do not run, so a path in one says nothing about the target.
    const code = readRegularFile(real, LAUNCHER_READ_BYTES).replace(/^\s*#.*$/gm, "");
    // A launcher that names more than one entry point could run any of them,
    // so it is not attributed to one copy.
    const named = new Set();
    for (const match of code.matchAll(LAUNCHER_ENTRY_PATHS)) {
      named.add(realpathOrNull(match[1] ?? match[2] ?? match[3]));
    }
    entry = named.size === 1 ? [...named][0] : null;
  }
  if (!entry || !ENTRY_NAMES.has(path.basename(entry))) {
    return null;
  }
  return path.dirname(path.dirname(entry));
}

const MAX_LINK_HOPS = 40;

/** Owned by `uid` or root, and not writable by group or others. */
function isTrustedNode(info, uid) {
  return (info.uid === uid || info.uid === 0) && (info.mode & 0o022) === 0;
}

/** As `isTrustedNode`, but a sticky directory others may write is allowed. */
function isTrustedDir(info, uid) {
  return isTrustedNode(info, uid) || ((info.uid === uid || info.uid === 0) && (info.mode & 0o1000) !== 0);
}

/**
 * Follow `parts` from the real directory `start` the way the kernel does: each
 * link is expanded where it sits, and `..` steps up from what came before it.
 * Every directory passed through must be trusted (a sticky one like `/tmp`
 * too, since no one else can replace an entry of ours in it), and every link
 * owned by the user or root. Returns the real path reached, or null.
 */
function walkTrusted(start, parts, uid, hops) {
  let current = start;
  for (const name of parts) {
    if (name === "" || name === ".") {
      continue;
    }
    if (name === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, name);
    const info = lstatSync(next);
    if (info.isSymbolicLink()) {
      if ((info.uid !== uid && info.uid !== 0) || ++hops.count > MAX_LINK_HOPS) {
        return null;
      }
      const link = readlinkSync(next);
      const resolved = walkTrusted(path.isAbsolute(link) ? path.parse(link).root : current, link.split("/"), uid, hops);
      if (resolved === null) {
        return null;
      }
      current = resolved;
      continue;
    }
    if (info.isDirectory() && !isTrustedDir(info, uid)) {
      return null;
    }
    current = next;
  }
  return current;
}

/**
 * True when no other local user can change what `file` runs. The path is
 * walked from the root exactly as the shell names it, through every folder
 * and every link hop (the PATH directory's own links and the launcher's, one
 * after another), and must land on the file the kernel resolves: a regular
 * file owned by the user or root that no one else can write.
 */
function isProtectedLauncher(file) {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (typeof uid !== "number" || !path.isAbsolute(file)) {
    return false;
  }
  try {
    const root = path.parse(file).root;
    if (!isTrustedDir(lstatSync(root), uid)) {
      return false;
    }
    const real = walkTrusted(root, file.slice(root.length).split("/"), uid, { count: 0 });
    if (real === null || real !== realpathSync.native(file)) {
      return false;
    }
    const target = lstatSync(real);
    return target.isFile() && isTrustedNode(target, uid);
  } catch {
    return false;
  }
}

function isRunnableFile(file) {
  try {
    if (!statSync(file).isFile()) {
      return false;
    }
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The first two `nexus` commands a shell would find on PATH: the one it starts
 * now, and the one it would start once the first is removed. `null` when a
 * relative or empty PATH entry (the current directory) supplies either, since
 * that changes with where the shell is.
 *
 * @param {Record<string, string | undefined>} environment
 * @returns {string[] | null}
 */
export function nexusCommandsOnPath(environment = process.env, { cwd = "" } = {}) {
  const found = [];
  const seen = new Set();
  for (const entry of (environment.PATH ?? "").split(":")) {
    // A relative or empty entry is looked up from `cwd` when given (specs pass
    // their fixture), else from this process's directory, as a shell would.
    const dir = cwd && !path.isAbsolute(entry) ? `${cwd}/${entry || "."}` : entry;
    // Joined the way a shell does, without resolving `..`, which would name a
    // different directory when the entry goes through a link.
    const file = `${(dir || ".").replace(/\/+$/, "")}/${COMMAND}`;
    // The same directory listed twice, directly or through a link, is one launcher.
    const key = realpathOrNull(dir || ".");
    if (!key || seen.has(key) || !isRunnableFile(file)) {
      continue;
    }
    if (!path.isAbsolute(entry)) {
      return null;
    }
    seen.add(key);
    found.push(file);
    if (found.length === 2) {
      break;
    }
  }
  return found;
}

/**
 * True when `home` names the HOME this shell runs with, so a shadowing copy
 * found there is the one the shell starts. Compared as absolute paths, so
 * `--home "$HOME/"` still counts.
 *
 * @param {string | undefined} home
 * @param {Record<string, string | undefined>} [environment]
 */
export function isShellHome(home, environment = process.env) {
  const shellHome = environment.HOME ?? "";
  return Boolean(home && shellHome) && path.resolve(home) === path.resolve(shellHome);
}

/**
 * Detect that this process runs from a copy `nexus update` never touches,
 * while a newer copy, the one it does update, is installed in `~/.nexus/cli`.
 * Not attempted on Windows, where the usual update message is kept. Never throws.
 *
 * @param {{
 *   home?: string,
 *   environment?: Record<string, string | undefined>,
 *   platform?: NodeJS.Platform,
 *   runningDir?: string,
 *   cwd?: string,
 * }} [options]
 * @returns {{
 *   runningDir: string,
 *   runningVersion: string,
 *   managedDir: string,
 *   managedVersion: string,
 *   shadowPath: string,
 *   next: "installed" | "unverified" | "other" | "none",
 * } | null}
 */
export function detectShadowedInstall({
  home = process.env.HOME ?? "",
  environment = process.env,
  platform = process.platform,
  runningDir = runningPackageDir(),
  cwd = "",
} = {}) {
  try {
    if (!home || platform === "win32") {
      return null;
    }
    const managedDir = path.join(home, DATA_DIRNAME, "cli", PACKAGE_SUBDIR);
    const managedReal = realpathOrNull(managedDir);
    const managedManifest = managedReal ? readManifest(managedReal) : null;
    const managedVersion = typeof managedManifest?.version === "string" && VERSION_PATTERN.test(managedManifest.version)
      ? managedManifest.version
      : "";
    const runningReal = realpathOrNull(runningDir);
    if (!managedVersion || !managedReal || !runningReal || managedReal === runningReal) {
      return null;
    }
    // A manifest without its entry point is a broken install, not one to switch to.
    if (!statSync(path.join(managedReal, "bin", `${COMMAND}.mjs`)).isFile()) {
      return null;
    }
    // Nor is one whose dependencies an interrupted update never installed:
    // the update the user would otherwise be offered is what repairs it.
    if (!dependenciesInstalled(managedReal, managedManifest)) {
      return null;
    }
    // Only an older running copy is worth removing: when ~/.nexus/cli is the
    // one behind, a normal update fixes it and removing this copy would downgrade.
    const runningVersion = readVersion(runningReal);
    if (!runningVersion || !versionIsNewer(managedVersion, runningVersion)) {
      return null;
    }

    // Only the first `nexus` on PATH is what a shell starts. When that is not
    // this copy, something else starts it (an alias, a function, `node`).
    const [first, second] = nexusCommandsOnPath(environment, { cwd }) ?? [];
    const shadowPath = first && packageDirOfCommand(first) === runningReal ? first : "";
    let next = "none";
    if (second) {
      // A launcher only names its target, so one another user could rewrite
      // is not vouched for: the user is told to check it instead.
      if (packageDirOfCommand(second) !== managedReal) {
        next = "other";
      } else {
        next = isProtectedLauncher(second) ? "installed" : "unverified";
      }
    }

    return {
      runningDir: runningReal,
      runningVersion,
      managedDir: path.dirname(path.dirname(managedReal)),
      managedVersion,
      shadowPath,
      // What a shell starts once `shadowPath` is removed.
      next,
    };
  } catch {
    return null;
  }
}

function printable(value) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

/** Characters every common shell passes through unquoted and unchanged. */
const PLAIN_PATH = /^\/[\w@%+=:,./-]*$/;

/**
 * The command that removes the `nexus` on PATH that starts this copy. "" when
 * there is none, or when its path would need quoting, which differs by shell.
 *
 * @param {NonNullable<ReturnType<typeof detectShadowedInstall>>} shadow
 */
export function shadowFixCommand(shadow) {
  return PLAIN_PATH.test(shadow.shadowPath) ? `rm ${shadow.shadowPath}` : "";
}

/**
 * What to tell the user instead of offering an update that cannot reach the
 * copy they are running.
 *
 * @param {NonNullable<ReturnType<typeof detectShadowedInstall>>} shadow
 * @returns {string[]}
 */
export function shadowedInstallLines(shadow) {
  // A path with characters that cannot be shown is not named: the text on
  // screen could match a different file.
  const shown = printable(shadow.shadowPath) === shadow.shadowPath ? shadow.shadowPath : "";
  const lines = [
    `This \`${COMMAND}\` runs from a copy that \`${COMMAND} update\` does not update:`,
    `  Running:   ${shown || printable(shadow.runningDir)} (v${shadow.runningVersion})`,
    `  Installed: ${printable(shadow.managedDir)} (v${shadow.managedVersion})`,
  ];
  if (!shown) {
    lines.push(`Run \`type -a ${COMMAND}\` to see what your shell starts for \`${COMMAND}\`.`);
    return lines;
  }
  const fix = shadowFixCommand(shadow);
  if (fix) {
    lines.push("Remove that copy, then open a new terminal:", `  ${fix}`);
  } else {
    lines.push("Delete the file shown as Running, then open a new terminal.");
  }
  if (shadow.next === "none") {
    lines.push(
      `No other \`${COMMAND}\` is on your PATH. Reinstall to add it:`,
      `  ${INSTALL_COMMAND}`,
    );
  } else if (shadow.next === "unverified") {
    lines.push(
      `The \`${COMMAND}\` that comes next on your PATH runs the installed copy, but another user could change it. Run \`type -a ${COMMAND}\` to check it.`,
    );
  } else if (shadow.next === "other") {
    lines.push(
      `Another \`${COMMAND}\` that is not the installed copy comes next on your PATH. Run \`type -a ${COMMAND}\` to see it.`,
    );
  }
  return lines;
}

/**
 * After an update: say so when this process still runs an older copy.
 *
 * @param {ReturnType<typeof detectShadowedInstall>} shadow
 * @param {(text: string) => void} [write]
 */
export function writeShadowedInstallAfterUpdate(shadow, write = (text) => process.stderr.write(text)) {
  if (shadow) {
    write(`\n${shadowedInstallLines(shadow).join("\n")}\n\n`);
  }
}
