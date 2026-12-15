/**
 * A folder Nexus installs beside a harness's config (the Codex pet, the
 * OpenCode sidebar plugin), marked so Nexus only ever replaces or deletes a
 * folder it created. A folder at the same path that Nexus can't identify as
 * its own belongs to the user and is left alone.
 */

import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

export const OWNED_MARKER = ".nexus-owned";
const MARKER_TEXT = "Installed by Nexus. `nexus <harness> off` removes this folder.\n";
const POSIX_SEP_BUF = Buffer.from("/");
const OWNED_MARKER_BUF = Buffer.from(OWNED_MARKER, "utf8");
const STAGED_MARKER_PREFIX_BUF = Buffer.from(`.${OWNED_MARKER}.nexus-`, "utf8");
const STAGED_MARKER_SUFFIX_BUF = Buffer.from(".tmp", "utf8");

function joinPosixBuf(parent, entry) {
  const parentBuf = Buffer.isBuffer(parent) ? parent : Buffer.from(parent, "utf8");
  const entryBuf = Buffer.isBuffer(entry) ? entry : Buffer.from(entry, "utf8");
  if (parentBuf.length > 0 && parentBuf[parentBuf.length - 1] === 0x2f) {
    return Buffer.concat([parentBuf, entryBuf]);
  }
  return Buffer.concat([parentBuf, POSIX_SEP_BUF, entryBuf]);
}

function isOwnedMarkerEntry(entry) {
  return Buffer.isBuffer(entry) ? entry.equals(OWNED_MARKER_BUF) : entry === OWNED_MARKER;
}

function isStagedMarkerEntry(entry) {
  if (!Buffer.isBuffer(entry)) return STAGED_MARKER.test(entry);
  if (entry.length <= STAGED_MARKER_PREFIX_BUF.length + STAGED_MARKER_SUFFIX_BUF.length) {
    return false;
  }
  if (
    !entry.subarray(0, STAGED_MARKER_PREFIX_BUF.length).equals(STAGED_MARKER_PREFIX_BUF)
    || !entry.subarray(entry.length - STAGED_MARKER_SUFFIX_BUF.length).equals(STAGED_MARKER_SUFFIX_BUF)
  ) {
    return false;
  }
  for (let i = STAGED_MARKER_PREFIX_BUF.length; i < entry.length - STAGED_MARKER_SUFFIX_BUF.length; i += 1) {
    if (entry[i] >= 0x80) return false;
  }
  return STAGED_MARKER.test(entry.toString("ascii"));
}

/** Whether `dir` holds a regular (non-symlink) `.nexus-owned` marker file. */
function hasOwnedMarker(dir) {
  try {
    return lstatSync(path.join(dir, OWNED_MARKER)).isFile();
  } catch {
    return false;
  }
}

/**
 * True when `dir` is Nexus's: it carries the marker, or `recognize` positively
 * identifies Nexus's own files in it (a folder an earlier build installed
 * before the marker existed).
 * @param {string} dir
 * @param {(dir: string) => boolean} [recognize]
 */
export function isNexusOwnedDir(dir, recognize) {
  if (hasOwnedMarker(dir)) {
    return true;
  }
  try {
    return Boolean(recognize?.(dir));
  } catch {
    return false;
  }
}

/** @param {string} dir */
function isEmptyDir(dir) {
  try {
    const entries = process.platform === "win32"
      ? readdirSync(dir)
      : readdirSync(dir, { encoding: "buffer" });
    return entries.length === 0;
  } catch {
    return false;
  }
}

/**
 * Whether `dir` holds nothing but a staged ownership marker: what a first
 * install leaves when it stops while writing the marker, its first write.
 * Each file must carry the marker's Nexus-specific temp name and be a regular
 * file whose bytes are the marker text (or the start of it, if the write
 * stopped partway). Such a folder is Nexus's to take over or remove; one with
 * anything else in it stays the user's.
 */
function holdsOnlyStagedMarker(dir) {
  try {
    const entries = process.platform === "win32"
      ? readdirSync(dir)
      : readdirSync(dir, { encoding: "buffer" });
    return entries.length > 0 && entries.every((entry) => {
      if (!isStagedMarkerEntry(entry)) return false;
      const entryPath = Buffer.isBuffer(entry) ? joinPosixBuf(dir, entry) : path.join(dir, entry);
      const content = readSmallRegularFile(entryPath, MARKER_TEXT.length);
      return content !== null && MARKER_TEXT.startsWith(content.toString("utf8"));
    });
  } catch {
    return false;
  }
}

/** Whether `dir` itself is a symlink (dangling or not). */
function isSymlink(dir) {
  try {
    return lstatSync(dir).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether {@link installOwnedDir} would write here: nothing there yet, an empty
 * folder, or one that is already Nexus's. Never a symlink: writes and the
 * mode change would land wherever it points.
 * @param {string} dir
 * @param {(dir: string) => boolean} [recognize]
 */
export function canInstallOwnedDir(dir, recognize) {
  if (isSymlink(dir)) return false;
  return !existsSync(dir) || isNexusOwnedDir(dir, recognize) || isEmptyDir(dir) || holdsOnlyStagedMarker(dir);
}

/** Larger than any file Nexus ships in an owned folder. Exported for the Pi catalog test. */
export const MAX_OWNED_FILE_BYTES = 256 * 1024;

/**
 * `file`'s bytes when it is a regular file of at most `maxBytes`, else null.
 * Opened once, non-blocking and without following a symlink, and checked on
 * that handle, so a FIFO, device, link or huge file in an owned folder (which
 * other tools can write) can't hang or flood `on`, `off` or an upgrade.
 * @param {string} file
 * @param {number} [maxBytes]
 * @returns {Buffer | null}
 */
export function readSmallRegularFile(
  file,
  maxBytes = MAX_OWNED_FILE_BYTES,
  {
    noFollowFlag = fsConstants.O_NOFOLLOW ?? 0,
    lstatFn = lstatSync,
    openFn = openSync,
    fstatFn = fstatSync,
  } = {},
) {
  let fd = -1;
  try {
    const preStat = lstatFn(file, { bigint: true });
    if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.size > maxBytes) return null;
    fd = openFn(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (noFollowFlag || 0));
    const info = fstatFn(fd, { bigint: true });
    if (!info.isFile() || info.size > maxBytes) return null;
    if (!noFollowFlag) {
      if (preStat.dev !== info.dev || preStat.ino !== info.ino) return null;
      const postStat = lstatFn(file, { bigint: true });
      if (
        postStat.isSymbolicLink()
        || !postStat.isFile()
        || postStat.dev !== info.dev
        || postStat.ino !== info.ino
      ) {
        return null;
      }
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    return length > maxBytes ? null : buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** One line on stderr with NEXUS_DEBUG=1; silent otherwise. */
function debug(message, error) {
  if (process.env.NEXUS_DEBUG === "1") {
    process.stderr.write(`[nexus] ${message}: ${error?.message ?? error}\n`);
  }
}

/**
 * Create or refresh `dir` with `files`, in order: a name copied from
 * `sourceDir`, a `[source, name]` pair for a file kept elsewhere (a path
 * relative to `sourceDir`, or absolute), or `{ name, contents }` for a file
 * written from text. Each lands atomically (see replaceAtomically), and temp
 * files an earlier, interrupted install left are removed first. The marker is
 * written right after the folder, so an install that stops partway is still
 * recognized (and removed) as Nexus's; an empty folder left by a stop before
 * the marker is safe to take over. Refuses a non-empty folder Nexus can't
 * identify. Best effort: returns false on any failure, never throws.
 *
 * `mode` (e.g. 0o700, for code the harness auto-loads) is set on the folders
 * this creates and enforced on an existing one, before anything is written
 * into it, so the process umask can't leave the files replaceable by others.
 * A symlink at `dir` is refused, before and after the mkdir, so the mode
 * change and the writes never land outside it.
 * @param {string} dir
 * @param {string} sourceDir
 * @param {(string | [string, string] | { name: string, contents: string })[]} files
 * @param {{ recognize?: (dir: string) => boolean, mode?: number }} [options]
 */
export async function installOwnedDir(dir, sourceDir, files, { recognize, mode } = {}) {
  try {
    if (!canInstallOwnedDir(dir, recognize)) {
      debug(`left ${dir} alone`, "it exists and was not installed by Nexus");
      return false;
    }
    await mkdir(dir, { recursive: true, ...(mode === undefined ? {} : { mode }) });
    // Checked again after mkdir: a symlink put there since is never followed.
    if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
    if (mode !== undefined) await chmod(dir, mode);
    await replaceOwnedFile(path.join(dir, OWNED_MARKER), MARKER_TEXT);
    await removeStaleTemps(dir);
    for (const file of files) {
      if (file && typeof file === "object" && !Array.isArray(file)) {
        await replaceOwnedFile(path.join(dir, file.name), file.contents);
        continue;
      }
      const [source, name] = Array.isArray(file) ? file : [file, file];
      await replaceWithCopy(path.resolve(sourceDir, source), path.join(dir, name));
    }
    return true;
  } catch (error) {
    debug(`could not install ${dir}`, error);
    return false;
  }
}

/**
 * Put new content at `dest` without ever writing through what is there: the
 * content goes to a fresh, exclusively created file beside it, which is then
 * renamed over `dest` (replacing a file, or a symlink itself, never its
 * target). If writing fails, `dest` is left as it was and the temp file is
 * removed.
 * @param {string} dest
 * @param {(temp: string) => Promise<void>} write creates `temp` exclusively
 */
async function replaceAtomically(dest, write) {
  const temp = path.join(path.dirname(dest), `.${path.basename(dest)}.nexus-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    await write(temp);
    await rename(temp, dest);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Temp files replaceAtomically names: `.<name>.nexus-<pid>-<hex>.tmp`. */
const TEMP_FILE = /^\..+\.nexus-\d+-[0-9a-f]{12}\.tmp$/;
/** A staged ownership marker: the temp name of `.nexus-owned`. */
const STAGED_MARKER = /^\.\.nexus-owned\.nexus-\d+-[0-9a-f]{12}\.tmp$/;

/** Remove temp files a stopped install left in `dir`. */
async function removeStaleTemps(dir) {
  for (const name of readdirSync(dir)) {
    if (TEMP_FILE.test(name)) await rm(path.join(dir, name), { force: true });
  }
}

/** Copy `source` to `dest`; see {@link replaceAtomically}. */
async function replaceWithCopy(source, dest) {
  await replaceAtomically(dest, (temp) => copyFile(source, temp, fsConstants.COPYFILE_EXCL));
}

/**
 * Write `text` to `dest` in a folder Nexus owns, the same way as
 * {@link installOwnedDir} copies: never through a symlink at `dest`, and a
 * failed write leaves what was there.
 * @param {string} dest
 * @param {string} text
 */
async function replaceOwnedFile(dest, text) {
  await replaceAtomically(dest, async (temp) => {
    const handle = await open(
      temp,
      fsConstants.O_WRONLY
        | fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW),
      0o666,
    );
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
  });
}

const DIR_CHANGED_ERROR_FRAGMENT = "directory changed or became a symlink";
const UNSAFE_CLEANUP_PATH_FRAGMENT = "cannot safely remove directory via unpinned path";

function dirChangedError(dir) {
  return new Error(`Refusing to modify ${dir}: ${DIR_CHANGED_ERROR_FRAGMENT} during cleanup`);
}

function unsafeCleanupPathError(dir, reason) {
  return new Error(`Refusing to modify ${dir}: ${UNSAFE_CLEANUP_PATH_FRAGMENT} (${reason})`);
}

function openNoFollowDir(dirPath) {
  return openSync(
    dirPath,
    fsConstants.O_RDONLY
      | fsConstants.O_DIRECTORY
      | fsConstants.O_NOFOLLOW
      | (fsConstants.O_NONBLOCK ?? 0),
  );
}

function resolveProcFdPath(fd, expectedDev, expectedIno, platform = process.platform) {
  if (platform !== "linux") return null;
  const procPath = `/proc/self/fd/${fd}`;
  try {
    const st = statSync(procPath, { bigint: true });
    if (st.isDirectory() && st.dev === expectedDev && st.ino === expectedIno) {
      return procPath;
    }
  } catch {
    // procfs unavailable or restricted; fall back to path verified against pinned fd.
  }
  return null;
}

function formatPosixMode(mode) {
  return `0o${(Number(mode) & 0o7777).toString(8).padStart(3, "0")}`;
}

function formatShellPath(filePath) {
  return /^[A-Za-z0-9_./:@+-]+$/.test(filePath)
    ? filePath
    : `'${filePath.replaceAll("'", "'\\''")}'`;
}

/**
 * Whether a POSIX directory cannot have entries renamed or replaced by another
 * local user: owned by the current effective user or root, and not writable by
 * group or others (unless sticky, e.g. /tmp, where others cannot rename entries
 * they do not own).
 */
function isTrustedPosixDir(info, uid, { allowSticky = true } = {}) {
  if (typeof uid !== "number") return false;
  const owner = Number(info.uid);
  const mode = Number(info.mode);
  return info.isDirectory()
    && (owner === uid || owner === 0)
    && ((mode & 0o022) === 0 || (allowSticky && (mode & 0o1000) !== 0));
}

function describeUntrustedPosixDir(targetPath, info, uid, { allowSticky = true, label = "directory" } = {}) {
  if (isTrustedPosixDir(info, uid, { allowSticky })) return null;
  if (typeof uid !== "number") {
    return `${label} ${targetPath} cannot be verified because the current user id is unavailable`;
  }
  if (!info.isDirectory()) {
    return `${label} ${targetPath} is not a directory`;
  }
  const owner = Number(info.uid);
  const mode = Number(info.mode);
  const modeStr = formatPosixMode(mode);
  const foreignOwner = owner !== uid && owner !== 0;
  const writableByOthers = (mode & 0o022) !== 0 && !(allowSticky && (mode & 0o1000) !== 0);
  const shellPath = formatShellPath(targetPath);
  if (foreignOwner && writableByOthers) {
    return `${label} ${targetPath} is owned by uid ${owner} (expected uid ${uid} or root) and has mode ${modeStr} (group/other-writable); fix ownership/permissions (e.g. chmod go-w ${shellPath}) or remove the folder manually`;
  }
  if (foreignOwner) {
    return `${label} ${targetPath} is owned by uid ${owner} (expected uid ${uid} or root); fix ownership or remove the folder manually`;
  }
  const stickyNote = (mode & 0o1000) !== 0 && !allowSticky ? "; sticky bit does not exempt the target directory" : "";
  return `${label} ${targetPath} has mode ${modeStr} (group/other-writable${stickyNote}); run \`chmod go-w ${shellPath}\` and retry`;
}

/**
 * Walk every component of `dir` from root, following symlinks the way the
 * kernel resolves them, and verify that every ancestor directory and traversed
 * symlink is owned by `uid` or root and not writable by others (allowing sticky
 * ancestors like `/tmp`). Returns `{ path, reason }`: canonical real path when
 * trusted, else `path: null` with a diagnostic naming the offending ancestor
 * and remedy.
 */
function verifyTrustedRealParentPath(dir, uid) {
  if (typeof uid !== "number") {
    return { path: null, reason: "current user id is unavailable" };
  }
  let hops = 0;
  const walk = (start, parts) => {
    let current = start;
    for (const name of parts) {
      if (name === "" || name === ".") continue;
      if (name === "..") {
        current = path.dirname(current);
        continue;
      }
      const next = path.join(current, name);
      const info = lstatSync(next);
      if (info.isSymbolicLink()) {
        if (info.uid !== uid && info.uid !== 0) {
          return {
            path: null,
            reason: `ancestor symlink ${next} is owned by uid ${info.uid} (expected uid ${uid} or root); fix its ownership or remove the folder manually`,
          };
        }
        if (++hops > 40) {
          return { path: null, reason: `too many symlink hops while resolving ancestor ${next}` };
        }
        const link = readlinkSync(next);
        const from = path.isAbsolute(link) ? path.parse(link).root : current;
        if (from !== current) {
          const fromIssue = describeUntrustedPosixDir(from, lstatSync(from), uid, { label: "ancestor" });
          if (fromIssue) return { path: null, reason: fromIssue };
        }
        const resolvedLink = walk(from, link.split("/"));
        if (resolvedLink.path === null) return resolvedLink;
        current = resolvedLink.path;
      } else {
        const issue = describeUntrustedPosixDir(next, info, uid, { label: "ancestor" });
        if (issue) return { path: null, reason: issue };
        current = next;
      }
    }
    return { path: current, reason: null };
  };
  const resolved = path.resolve(dir);
  try {
    const root = path.parse(resolved).root;
    const rootIssue = describeUntrustedPosixDir(root, lstatSync(root), uid, { label: "ancestor" });
    if (rootIssue) return { path: null, reason: rootIssue };
    const walked = walk(root, path.relative(root, resolved).split(path.sep));
    if (walked.path === null) return walked;
    if (walked.path !== realpathSync(resolved)) {
      return { path: null, reason: `ancestor path ${resolved} changed while verifying permissions` };
    }
    return { path: walked.path, reason: null };
  } catch (error) {
    return {
      path: null,
      reason: `could not verify ancestor permissions for ${resolved}: ${error?.message ?? error}`,
    };
  }
}

function safeRecognize(dir, recognize) {
  try {
    return Boolean(recognize?.(dir));
  } catch {
    return false;
  }
}

function assertSameOwnedDir(dir, expectedDev, expectedIno, { platform = process.platform, trustedUid = null, lstatFn = lstatSync } = {}) {
  if (platform === "win32") {
    const current = lstatFn(dir, { bigint: true });
    if (
      current.isSymbolicLink()
      || !current.isDirectory()
      || current.dev !== expectedDev
      || current.ino !== expectedIno
    ) {
      throw dirChangedError(dir);
    }
    return;
  }
  let fd = -1;
  try {
    fd = openNoFollowDir(dir);
    const current = fstatSync(fd, { bigint: true });
    if (!current.isDirectory() || current.dev !== expectedDev || current.ino !== expectedIno) {
      throw dirChangedError(dir);
    }
    if (trustedUid !== null && !isTrustedPosixDir(current, trustedUid, { allowSticky: false })) {
      const displayDir = Buffer.isBuffer(dir) ? dir.toString("utf8") : dir;
      throw unsafeCleanupPathError(
        displayDir,
        describeUntrustedPosixDir(displayDir, current, trustedUid, { allowSticky: false, label: "directory" })
          ?? "directory became writable by or owned by another user during cleanup",
      );
    }
  } catch (error) {
    if (error?.code === "ENOTDIR" || error?.code === "ELOOP" || error?.code === "EMLINK") {
      throw dirChangedError(dir);
    }
    throw error;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

function assertSameEntryIdentity(entryPath, expectedInfo, { directory = false, symlink = false } = {}, lstatFn = lstatSync) {
  const current = lstatFn(entryPath, { bigint: true });
  if (symlink) {
    if (!current.isSymbolicLink() || current.dev !== expectedInfo.dev || current.ino !== expectedInfo.ino) {
      throw dirChangedError(entryPath);
    }
    return;
  }
  if (
    current.isSymbolicLink()
    || (directory ? !current.isDirectory() : current.isDirectory())
    || current.dev !== expectedInfo.dev
    || current.ino !== expectedInfo.ino
  ) {
    throw dirChangedError(entryPath);
  }
}

/**
 * Explicit non-recursive entry removal for Windows: verifies root/parent
 * directory identity and entry identity (non-symlink, matching `(dev, ino)`)
 * before every `readdir`, `unlink`, and `rmdir`, and removes file/directory
 * symlinks or NTFS junctions without recursing into their targets.
 */
export async function removeTreeEntryWin32(parentOpDir, name, verifyRoot, ops = {}) {
  const {
    lstatFn = lstatSync,
    readdirFn = readdir,
    unlinkFn = unlink,
    rmdirFn = rmdir,
  } = ops;
  verifyRoot();
  const target = path.join(parentOpDir, name);
  let info;
  try {
    info = lstatFn(target, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    verifyRoot();
    try {
      assertSameEntryIdentity(target, info, { symlink: true }, lstatFn);
      await unlinkFn(target);
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (error?.code !== "EPERM" && error?.code !== "EISDIR" && error?.code !== "EACCES") {
        throw error;
      }
      // Directory symlinks and NTFS junctions on Windows are removed via rmdir without following the target.
      verifyRoot();
      try {
        assertSameEntryIdentity(target, info, { symlink: true }, lstatFn);
        await rmdirFn(target);
        return;
      } catch (rmdirError) {
        if (rmdirError?.code === "ENOENT") return;
        throw rmdirError;
      }
    }
  }
  if (!info.isDirectory()) {
    verifyRoot();
    try {
      assertSameEntryIdentity(target, info, { directory: false }, lstatFn);
      await unlinkFn(target);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    return;
  }
  const verifySub = () => {
    verifyRoot();
    assertSameOwnedDir(target, info.dev, info.ino, { platform: "win32", lstatFn });
  };
  verifySub();
  let children;
  try {
    children = await readdirFn(target);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const child of children) {
    await removeTreeEntryWin32(target, child, verifySub, ops);
  }
  verifySub();
  try {
    await rmdirFn(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function formatEntryName(name) {
  return Buffer.isBuffer(name) ? name.toString("utf8") : name;
}

async function removeTreeEntryPinned(parentOpDir, name, verifyRoot, { platform = process.platform, trustedUid = null, displayParent = null } = {}) {
  verifyRoot();
  if (platform === "win32") {
    await removeTreeEntryWin32(parentOpDir, name, verifyRoot);
    return;
  }
  const target = joinPosixBuf(parentOpDir, name);
  const displayTarget = displayParent !== null ? path.join(displayParent, formatEntryName(name)) : formatEntryName(target);
  try {
    await unlink(target);
    return;
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (error?.code !== "EISDIR" && error?.code !== "EPERM") throw error;
    let subFd = -1;
    try {
      subFd = openNoFollowDir(target);
    } catch (openError) {
      if (openError?.code === "ENOENT") return;
      if (openError?.code === "ENOTDIR" || openError?.code === "ELOOP" || openError?.code === "EMLINK") {
        throw error;
      }
      if (openError?.code === "EACCES" || openError?.code === "EPERM") {
        verifyRoot();
        let targetInfo;
        try {
          targetInfo = lstatSync(target, { bigint: true });
        } catch (statError) {
          if (statError?.code === "ENOENT") return;
          throw openError;
        }
        if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) {
          throw error;
        }
        verifyRoot();
        try {
          await rmdir(target);
          return;
        } catch (rmdirError) {
          if (rmdirError?.code === "ENOENT") return;
          const wrapped = new Error(
            `Could not remove unreadable subdirectory ${displayTarget}: ${rmdirError?.message ?? rmdirError}`,
            { cause: rmdirError },
          );
          if (rmdirError?.code !== undefined) {
            wrapped.code = rmdirError.code;
          }
          throw wrapped;
        }
      }
      throw openError;
    }
    try {
      const subInfo = fstatSync(subFd, { bigint: true });
      const subPinnedDir = resolveProcFdPath(subFd, subInfo.dev, subInfo.ino, platform);
      if (!subPinnedDir && !isTrustedPosixDir(subInfo, trustedUid, { allowSticky: false })) {
        const subPath = Buffer.isBuffer(target) ? target.toString("utf8") : target;
        throw unsafeCleanupPathError(
          subPath,
          describeUntrustedPosixDir(subPath, subInfo, trustedUid, { allowSticky: false, label: "subdirectory" })
            ?? "subdirectory is writable by or owned by another user",
        );
      }
      const subOpDir = subPinnedDir ?? target;
      const verifySub = () => {
        verifyRoot();
        assertSameOwnedDir(target, subInfo.dev, subInfo.ino, {
          platform,
          trustedUid: subPinnedDir ? null : trustedUid,
        });
      };
      verifySub();
      const children = await readdir(subOpDir, { encoding: "buffer" });
      for (const child of children) {
        await removeTreeEntryPinned(subOpDir, child, verifySub, { platform, trustedUid, displayParent: displayTarget });
      }
      verifySub();
    } finally {
      closeSync(subFd);
    }
    verifyRoot();
    try {
      await rmdir(target);
    } catch (rmdirError) {
      if (rmdirError?.code !== "ENOENT") throw rmdirError;
    }
  }
}

/**
 * Delete `dir` only when Nexus created it. Removes all non-marker entries
 * inside `dir` before removing `.nexus-owned` last and then the now-empty
 * directory (`rmdir`), so an error or crash partway through leaves
 * `.nexus-owned` intact and a retried `off` or `uninstall` still recognizes
 * and finishes removing the folder. On POSIX, opens `dir` with
 * `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` to pin its `(dev, ino)` across cleanup
 * (anchoring child operations and `rmdir` through `/proc/self/fd` on Linux; on
 * non-Linux POSIX or when procfs is unavailable, where Node's `node:fs` lacks
 * `*at` syscalls, fails closed unless every ancestor, traversed symlink, the
 * root folder, and each subdirectory is owned by the current user/root and not
 * group/world-writable, operating on the canonical symlink-free path and
 * re-verifying no-follow identity before every step). On Windows, traverses
 * non-recursively and verifies non-symlink `(dev, ino)` identity before every
 * `readdir`, `unlink`, and `rmdir`.
 * Throws when deletion fails once ownership is established, so `off` stops
 * before it restores the config and can be run again; returns false when there
 * is nothing of Nexus's to delete or when the initial lookup cannot inspect
 * `dir` (ENOENT/ENOTDIR silent; EACCES/EPERM and existing unrecognized folders
 * logged under NEXUS_DEBUG=1).
 * @param {string} dir
 * @param {{ recognize?: (dir: string) => boolean, removeEntry?: typeof rm, platform?: string, uid?: number }} [options]
 */
export async function removeOwnedDir(dir, { recognize, removeEntry, platform = process.platform, uid } = {}) {
  let dirFd = -1;
  let parentFd = -1;
  let expectedDev;
  let expectedIno;
  let pinnedDir = null;
  let pinnedParent = null;
  let canonicalDir = null;
  let trustedParent = null;
  let hasTrustedRoot = false;
  let parentTrustReason = null;
  let rootTrustReason = null;
  const resolvedDir = path.resolve(dir);
  const parentDir = path.dirname(resolvedDir);
  const baseName = path.basename(resolvedDir);
  const effectiveUid = uid ?? (process.geteuid?.() ?? process.getuid?.());

  try {
    if (platform === "win32") {
      let info;
      try {
        info = lstatSync(dir, { bigint: true });
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return false;
        }
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          debug(`skipped removing ${dir}`, error);
          return false;
        }
        throw error;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return false;
      }
      if (!baseName || parentDir === resolvedDir) {
        return false;
      }
      expectedDev = info.dev;
      expectedIno = info.ino;
      try {
        const realParent = realpathSync(parentDir);
        const candidate = path.join(realParent, baseName);
        assertSameOwnedDir(candidate, expectedDev, expectedIno, { platform });
        canonicalDir = candidate;
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return false;
        }
        throw error;
      }
    } else {
      try {
        dirFd = openNoFollowDir(dir);
      } catch (error) {
        if (
          error?.code === "ENOENT"
          || error?.code === "ENOTDIR"
          || error?.code === "ELOOP"
          || error?.code === "EMLINK"
        ) {
          return false;
        }
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          let statInfo;
          try {
            statInfo = lstatSync(dir, { bigint: true });
          } catch (statError) {
            if (statError?.code === "ENOENT" || statError?.code === "ENOTDIR") {
              return false;
            }
            if (statError?.code === "EACCES" || statError?.code === "EPERM") {
              debug(`skipped removing ${dir}`, error);
              return false;
            }
            throw statError;
          }
          if (statInfo.isSymbolicLink() || !statInfo.isDirectory()) {
            return false;
          }
          if (hasOwnedMarker(dir) || safeRecognize(dir, recognize)) {
            debug(`could not open ${dir} to remove it`, error);
            throw error;
          }
          debug(`skipped removing ${dir}`, error);
          return false;
        }
        throw error;
      }
      const info = fstatSync(dirFd, { bigint: true });
      if (!info.isDirectory()) {
        return false;
      }
      expectedDev = info.dev;
      expectedIno = info.ino;
      pinnedDir = resolveProcFdPath(dirFd, expectedDev, expectedIno, platform);
      if (pinnedDir && baseName && parentDir !== resolvedDir) {
        try {
          parentFd = openSync(
            parentDir,
            fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | (fsConstants.O_NONBLOCK ?? 0),
          );
          const pInfo = fstatSync(parentFd, { bigint: true });
          const candidateParent = resolveProcFdPath(parentFd, pInfo.dev, pInfo.ino, platform);
          if (candidateParent) {
            const entryInfo = lstatSync(path.join(candidateParent, baseName), { bigint: true });
            if (
              !entryInfo.isSymbolicLink()
              && entryInfo.isDirectory()
              && entryInfo.dev === expectedDev
              && entryInfo.ino === expectedIno
            ) {
              pinnedParent = candidateParent;
            }
          }
        } catch {
          // Best effort: fall back to trusted canonical parent path if parent is execute-only or unpinnable.
        }
      }
      if (!pinnedDir || !pinnedParent) {
        if (baseName && parentDir !== resolvedDir) {
          const parentTrust = verifyTrustedRealParentPath(parentDir, effectiveUid);
          trustedParent = parentTrust.path;
          parentTrustReason = parentTrust.reason;
        } else {
          parentTrustReason = `cannot resolve parent directory of ${resolvedDir}`;
        }
        if (trustedParent !== null) {
          const candidate = path.join(trustedParent, baseName);
          if (!pinnedDir) {
            rootTrustReason = describeUntrustedPosixDir(candidate, info, effectiveUid, {
              allowSticky: false,
              label: "directory",
            });
            hasTrustedRoot = rootTrustReason === null;
            if (hasTrustedRoot) {
              try {
                assertSameOwnedDir(candidate, expectedDev, expectedIno, { platform, trustedUid: effectiveUid });
              } catch (error) {
                if (error?.code === "ENOENT") return false;
                throw error;
              }
              canonicalDir = candidate;
            }
          } else {
            canonicalDir = candidate;
          }
        }
      }
    }

    const opDir = pinnedDir ?? canonicalDir ?? dir;
    const verifyTarget = pinnedDir ? dir : (canonicalDir ?? dir);
    const unpinnedPosixUid = platform !== "win32" && !pinnedDir ? effectiveUid : null;
    const verifyRoot = () => assertSameOwnedDir(verifyTarget, expectedDev, expectedIno, {
      platform,
      trustedUid: unpinnedPosixUid,
    });
    const hasMarker = hasOwnedMarker(opDir);
    const ownedByRecognize = !hasMarker && safeRecognize(opDir, recognize);
    const stagedOnly = !hasMarker && !ownedByRecognize && holdsOnlyStagedMarker(opDir);
    if (!hasMarker && !ownedByRecognize && !stagedOnly) {
      debug(`skipped removing ${dir}`, `missing ${OWNED_MARKER} and not recognized as Nexus-owned`);
      return false;
    }
    if (platform !== "win32") {
      if (!pinnedDir && !hasTrustedRoot) {
        const detail = parentTrustReason
          ?? rootTrustReason
          ?? "the directory or an ancestor is writable by or owned by another user";
        throw unsafeCleanupPathError(
          dir,
          `descriptor-anchored cleanup (/proc/self/fd) is unavailable and ${detail}`,
        );
      }
      if (pinnedDir && !pinnedParent && !canonicalDir) {
        const detail = parentTrustReason
          ?? "an ancestor is writable by or owned by another user";
        throw unsafeCleanupPathError(
          dir,
          `parent directory descriptor could not be pinned and ${detail}`,
        );
      }
    }
    if (ownedByRecognize) {
      verifyRoot();
      try {
        await replaceOwnedFile(path.join(opDir, OWNED_MARKER), MARKER_TEXT);
      } catch (error) {
        if (error?.message?.includes(DIR_CHANGED_ERROR_FRAGMENT)) {
          throw error;
        }
        verifyRoot();
        if (!hasOwnedMarker(opDir)) {
          throw error;
        }
      }
    }
    let entries;
    try {
      verifyRoot();
      entries = platform === "win32"
        ? await readdir(opDir)
        : await readdir(opDir, { encoding: "buffer" });
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      throw error;
    }
    const deferred = [];
    const removeChild = async (entry) => {
      if (typeof removeEntry === "function") {
        verifyRoot();
        let entryPath;
        if (Buffer.isBuffer(entry)) {
          const decoded = entry.toString("utf8");
          entryPath = Buffer.from(decoded, "utf8").equals(entry)
            ? path.join(opDir, decoded)
            : joinPosixBuf(opDir, entry);
        } else {
          entryPath = path.join(opDir, entry);
        }
        await removeEntry(entryPath, { recursive: true, force: true });
      } else {
        await removeTreeEntryPinned(opDir, entry, verifyRoot, { platform, trustedUid: unpinnedPosixUid, displayParent: dir });
      }
    };
    for (const entry of entries) {
      if (isOwnedMarkerEntry(entry) || (stagedOnly && isStagedMarkerEntry(entry))) {
        deferred.push(entry);
        continue;
      }
      await removeChild(entry);
    }
    for (const entry of deferred) {
      await removeChild(entry);
    }
    try {
      verifyRoot();
      if (dirFd >= 0) {
        closeSync(dirFd);
        dirFd = -1;
      }
      const rmdirTarget = pinnedParent ? path.join(pinnedParent, baseName) : (canonicalDir ?? dir);
      await rmdir(rmdirTarget);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return true;
  } finally {
    if (dirFd >= 0) closeSync(dirFd);
    if (parentFd >= 0) closeSync(parentFd);
  }
}
