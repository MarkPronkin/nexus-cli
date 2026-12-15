/**
 * The Fireworks Nexus extension for Pi (nexus-extension/index.js): the footer
 * line naming the model Nexus Auto served. Pi auto-discovers
 * `<agent dir>/extensions/<name>/index.js`, so installing is a file copy:
 * settings.json is untouched and `off` keeps its byte-for-byte restore.
 * `off` deletes the folder.
 */

import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  canInstallOwnedDir,
  installOwnedDir,
  isNexusOwnedDir,
  readSmallRegularFile,
  removeOwnedDir,
} from "../../harness/owned-asset-dir.mjs";

const PI_EXTENSION_DIRNAME = "fireworks-nexus";
const EXTENSION_ASSET_DIR = fileURLToPath(new URL("./nexus-extension/", import.meta.url));
const MOD_HOOKS_DIR = fileURLToPath(new URL("../../../mods/ultrafast-fireworks/hooks/", import.meta.url));
const OPENCODE_PLUGIN_DIR = fileURLToPath(new URL("../opencode/nexus-plugin/", import.meta.url));
const RATINGS_DIR = fileURLToPath(new URL("../../ratings/", import.meta.url));
/**
 * What the folder holds: a name from nexus-extension/, or a `[source, name]`
 * pair. The Ultra-fast boost check is the Claude Code mod's rewards.mjs and
 * the OpenCode plugin's ultrafast.mjs (with the attribution.mjs it imports),
 * so all three harnesses decide the same way. The entry point goes last, so
 * an install that stops partway never leaves a new index.js without them.
 */
const EXTENSION_FILES = [
  [path.join(MOD_HOOKS_DIR, "rewards.mjs"), "rewards.mjs"],
  [path.join(OPENCODE_PLUGIN_DIR, "attribution.mjs"), "attribution.mjs"],
  [path.join(OPENCODE_PLUGIN_DIR, "ultrafast.mjs"), "ultrafast.mjs"],
  [path.join(RATINGS_DIR, "rate-core.mjs"), "rate-core.mjs"],
  "index.js",
];
/** Pi runs this code on launch: only its owner may change the folder. */
const PI_EXTENSION_DIR_MODE = 0o700;

/** `~/.pi/agent/extensions/fireworks-nexus` for the settings.json at `settingsPath`. */
export function piExtensionDir(settingsPath) {
  return path.join(path.dirname(settingsPath), "extensions", PI_EXTENSION_DIRNAME);
}

/** The deepest part of `dir` that exists (a symlink counts, even a dangling one); Nexus creates the rest. */
function deepestExisting(dir) {
  let current = dir;
  for (;;) {
    try {
      lstatSync(current);
      return current;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    }
    const up = path.dirname(current);
    if (up === current) throw new Error("no folder of the path exists");
    current = up;
  }
}

/**
 * A folder whose entries nobody else can rename or replace: owned by this
 * user or root, and not writable by group or others, unless it is sticky
 * (like /tmp), where others can't move entries they don't own.
 */
function isTrustedDir(info, uid, { allowSticky = true } = {}) {
  return info.isDirectory()
    && (info.uid === uid || info.uid === 0)
    && ((info.mode & 0o022) === 0 || (allowSticky && (info.mode & 0o1000) !== 0));
}

/**
 * Whether every component of `dir`, root first, passes isTrustedDir, walked
 * the way the kernel resolves it: each symlink on the way must be owned by
 * this user or root (in a sticky folder its owner could replace it), and its
 * target is walked the same way from the real folder that holds it. The
 * folder it lands on gets no sticky exemption: another user could create the
 * missing folder Nexus is about to make inside.
 * Returns the real path, or null when untrusted.
 */
function trustedRealPath(dir, uid) {
  let hops = 0;
  const walk = (start, written) => {
    let current = start;
    for (const name of written) {
      if (name === "" || name === ".") continue;
      // `current` has no symlinks left, so its parent is just its dirname.
      if (name === "..") { current = path.dirname(current); continue; }
      const next = path.join(current, name);
      const info = lstatSync(next);
      if (info.isSymbolicLink()) {
        if ((info.uid !== uid && info.uid !== 0) || ++hops > 40) return null;
        const link = readlinkSync(next);
        const from = path.isAbsolute(link) ? path.parse(link).root : current;
        if (from !== current && !isTrustedDir(lstatSync(from), uid)) return null;
        current = walk(from, link.split(/[\\/]+/));
        if (current === null) return null;
      } else if (isTrustedDir(info, uid)) {
        current = next;
      } else {
        return null;
      }
    }
    return current;
  };
  const root = path.parse(dir).root;
  if (!isTrustedDir(lstatSync(root), uid)) return null;
  const real = walk(root, path.relative(root, dir).split(path.sep));
  return real !== null && isTrustedDir(lstatSync(real), uid, { allowSticky: false }) ? real : null;
}

/** Whether `child` is `parent` or inside it (a name like `..foo` counts as inside). */
function isInside(parent, child) {
  const inside = path.relative(parent, child);
  return inside === "" || (inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside));
}

/**
 * Whether Nexus may put code Pi auto-loads at the extension folder: no one
 * else can rename or replace any folder on the way to it, so nobody else can
 * put their own code where Pi loads it. Fails closed (no extension, no footer
 * line) whenever that can't be shown.
 *
 * POSIX: every existing folder up to the root, walked through each symlink
 * as the kernel resolves it, must pass trustedRealPath (each symlink's owner and
 * target are checked too; the deepest existing folder may not be sticky). A
 * dangling symlink on the path refuses: mkdir would follow it. Missing
 * folders are fine: Nexus creates them owner-only.
 *
 * Windows has no POSIX owner or mode bits, so only a folder inside the
 * user's own profile qualifies: its default ACL keeps other users out. Any
 * other location (a custom `--settings-path` elsewhere) gets no extension.
 * @param {string} settingsPath
 * @param {{ platform?: string, uid?: number, home?: string }} [system] for tests
 */
export function arePiExtensionParentsPrivate(settingsPath, system = {}) {
  const platform = system.platform ?? process.platform;
  const extensions = path.join(path.resolve(path.dirname(settingsPath)), "extensions");
  try {
    const existing = deepestExisting(extensions);
    // Throws for a dangling symlink, which refuses below.
    const real = realpathSync(existing);
    if (platform === "win32") {
      // Both the path as written and where it leads: a junction elsewhere could be retargeted.
      // Each is compared with the profile in the same form, written or real,
      // so a profile reached through a link (macOS /var → /private/var) still matches.
      const home = system.home ?? os.homedir();
      return isInside(path.resolve(home).toLowerCase(), existing.toLowerCase())
        && isInside(realpathSync(home).toLowerCase(), real.toLowerCase());
    }
    const uid = system.uid ?? process.getuid?.();
    if (typeof uid !== "number") return false;
    // Backstop, not a fixture-testable path: the walk and realpath agree unless
    // a folder changed between them or the walk has a bug. Keep the comparison.
    return trustedRealPath(existing, uid) === real;
  } catch {
    return false;
  }
}

/**
 * Copy the extension next to Pi's settings, in an owner-only folder (Pi
 * auto-loads it, so a group-writable umask must not let others swap the
 * code), and only below folders others can't write to (see
 * arePiExtensionParentsPrivate). Best effort: a failed or refused copy means
 * no footer line, never a failed `on`. Returns whether it is in place.
 * @param {string} settingsPath
 * @param {{ explain?: boolean }} [options] say why a refused copy was skipped
 */
export async function installPiExtension(settingsPath, { explain = false } = {}) {
  if (!arePiExtensionParentsPrivate(settingsPath)) {
    if (explain || process.env.NEXUS_DEBUG === "1") {
      process.stderr.write(`Skipped Pi's footer extension: ${piExtensionDir(settingsPath)} isn't in a folder only you can change.\n`);
    }
    return false;
  }
  return installOwnedDir(piExtensionDir(settingsPath), EXTENSION_ASSET_DIR, EXTENSION_FILES, {
    mode: PI_EXTENSION_DIR_MODE,
  });
}

/**
 * Remove the extension folder, only if Nexus created it. A failed delete
 * throws, so `off` stops with Pi still routed and can be run again.
 * @param {string} settingsPath
 */
export async function removePiExtension(settingsPath) {
  return removeOwnedDir(piExtensionDir(settingsPath));
}

/**
 * Whether the folder is missing, or Nexus's with files other than this
 * release's, or open to anyone but its owner; never when an install would
 * be refused (a folder Nexus didn't create, a symlink, or a parent others
 * can write to), so an upgrade doesn't report it as a failure each time.
 * Installed files are read through the shared bounded, non-blocking,
 * no-follow reader, so a FIFO, symlink or huge file in the folder can't
 * hang or flood an upgrade.
 */
export function isPiExtensionStale(settingsPath) {
  const dir = piExtensionDir(settingsPath);
  if (!canInstallOwnedDir(dir) || !arePiExtensionParentsPrivate(settingsPath)) return false;
  if (!isNexusOwnedDir(dir)) return true;
  // Windows has no POSIX mode bits to enforce: only the files count there.
  if (process.platform !== "win32") {
    try {
      if ((lstatSync(dir).mode & 0o777) !== PI_EXTENSION_DIR_MODE) return true;
    } catch {
      return true;
    }
  }
  return EXTENSION_FILES.some((file) => {
    const [source, name] = Array.isArray(file) ? file : [file, file];
    try {
      const have = readSmallRegularFile(path.join(dir, name));
      return !have?.equals(readFileSync(path.resolve(EXTENSION_ASSET_DIR, source)));
    } catch {
      return true;
    }
  });
}
