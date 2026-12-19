import { constants, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync } from "node:fs";
import { Buffer } from "node:buffer";
import { lstat, mkdir, open, readdir, readlink, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { writeFileAtomic } from "./atomic-write.mjs";

const PRIVATE_DIR_ERROR = "Cannot secure private files. Check directory ownership, permissions, and symlinks.";

function supportsProcSelfFd(platform) {
  return platform === "linux" && existsSync("/proc/self/fd");
}

function resolveInDirFd(dirFd, dirPath, name, useProcFd) {
  return useProcFd && dirFd !== null ? `/proc/self/fd/${dirFd}/${name}` : path.join(dirPath, name);
}

function resolveWindowsDeferredMigrationJunction(dirPath) {
  if (path.basename(dirPath).toLowerCase() !== ".nexus") return null;
  try {
    const target = path.resolve(path.dirname(dirPath), readlinkSync(dirPath));
    const expected = path.resolve(path.dirname(dirPath), ".fireconnect");
    return target.toLowerCase() === expected.toLowerCase() ? target : null;
  } catch {
    return null;
  }
}

function assertNoSymlinkWindowsChain(boundary, parts, create) {
  let effectiveBoundary = boundary;
  let info;
  try {
    info = lstatSync(effectiveBoundary);
  } catch (error) {
    if (error.code === "ENOENT" && create) {
      try { mkdirSync(effectiveBoundary, { mode: 0o700 }); } catch (mkdirErr) { if (mkdirErr.code !== "EEXIST") throw mkdirErr; }
      info = lstatSync(effectiveBoundary);
    } else {
      throw error;
    }
  }
  if (info.isSymbolicLink()) {
    const verifiedTarget = resolveWindowsDeferredMigrationJunction(effectiveBoundary);
    if (!verifiedTarget) {
      throw new Error(PRIVATE_DIR_ERROR);
    }
    effectiveBoundary = verifiedTarget;
    info = lstatSync(effectiveBoundary);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(PRIVATE_DIR_ERROR);
  }

  let current = effectiveBoundary;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT" && create) {
        try { mkdirSync(current, { mode: 0o700 }); } catch (mkdirErr) { if (mkdirErr.code !== "EEXIST") throw mkdirErr; }
        info = lstatSync(current);
      } else {
        throw error;
      }
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(PRIVATE_DIR_ERROR);
    }
  }
  return current;
}

function validatePrivateLeafStat(info, { platform, uid }) {
  if (!info.isFile()) {
    throw new Error(PRIVATE_DIR_ERROR);
  }
  if (platform !== "win32") {
    if (info.uid !== uid || (info.mode & 0o022) !== 0 || info.nlink > 1) {
      throw new Error(PRIVATE_DIR_ERROR);
    }
  }
}

function applyDirectoryModePolicy(dirFd, info, modePolicy) {
  if (modePolicy === "tighten") {
    if ((info.mode & 0o7777) !== 0o700) fchmodSync(dirFd, 0o700);
  } else if (modePolicy === "strict") {
    if ((info.mode & 0o077) !== 0) throw new Error("Unsafe private directory");
  } else if (modePolicy === "no-write") {
    if ((info.mode & 0o022) !== 0) throw new Error("Unsafe private directory");
  }
}

function openPrivateParentFd(
  filePath,
  {
    create = true,
    chmod = true,
    modePolicy,
    root,
    platform = process.platform,
    uid = process.getuid?.(),
  } = {},
) {
  const effectivePolicy = modePolicy ?? (chmod ? "tighten" : "strict");
  const parent = path.dirname(path.resolve(filePath));
  const boundary = root ? path.resolve(root) : parent;
  const relative = path.relative(boundary, parent);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Invalid private directory boundary");
  const parts = relative.split(path.sep).filter(Boolean);
  if (platform === "win32") {
    try {
      if (create) mkdirSync(path.dirname(boundary), { recursive: true, mode: 0o700 });
      const resolvedParent = assertNoSymlinkWindowsChain(boundary, parts, create);
      return { dirFd: null, parentPath: resolvedParent, hasWritableDir: false };
    } catch (error) {
      if (error.code === "ENOENT" && !create) throw error;
      throw new Error(PRIVATE_DIR_ERROR, { cause: error });
    }
  }
  if (create) mkdirSync(path.dirname(boundary), { recursive: true, mode: 0o700 });
  const useProcFd = supportsProcSelfFd(platform);
  const openFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let dirFd = null;
  let currentPath = boundary;
  let hasWritableDir = false;
  try {
    if (create) {
      try { mkdirSync(boundary, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    dirFd = openSync(boundary, openFlags);
    let info = fstatSync(dirFd);
    if (!info.isDirectory() || info.uid !== uid) throw new Error("Unsafe private directory");
    if ((info.mode & 0o022) !== 0) hasWritableDir = true;
    applyDirectoryModePolicy(dirFd, info, effectivePolicy);

    for (const part of parts) {
      const nextTarget = resolveInDirFd(dirFd, currentPath, part, useProcFd);
      if (create) {
        try { mkdirSync(nextTarget, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      const nextFd = openSync(nextTarget, openFlags);
      try {
        info = fstatSync(nextFd);
        if (!info.isDirectory() || info.uid !== uid) throw new Error("Unsafe private directory");
        if ((info.mode & 0o022) !== 0) hasWritableDir = true;
        applyDirectoryModePolicy(nextFd, info, effectivePolicy);
      } catch (error) {
        closeSync(nextFd);
        throw error;
      }
      closeSync(dirFd);
      dirFd = nextFd;
      currentPath = path.join(currentPath, part);
    }
    return { dirFd, parentPath: currentPath, hasWritableDir };
  } catch (error) {
    if (dirFd !== null) closeSync(dirFd);
    if (error.code === "ENOENT" && !create) throw error;
    throw new Error(PRIVATE_DIR_ERROR, { cause: error });
  }
}

export async function writePrivateFileAtomic(filePath, data, { root, platform = process.platform, uid = process.getuid?.(), ...options } = {}) {
  const resolved = path.resolve(filePath);
  const useProcFd = supportsProcSelfFd(platform);
  const { dirFd, parentPath } = openPrivateParentFd(resolved, { root, platform, uid });
  try {
    const targetPath = resolveInDirFd(dirFd, parentPath, path.basename(resolved), useProcFd);
    await writeFileAtomic(targetPath, data, { mode: 0o600, ...options });
  } finally {
    if (dirFd !== null) closeSync(dirFd);
  }
}

export function ensurePrivateParent(filePath, options = {}) {
  const { dirFd } = openPrivateParentFd(filePath, options);
  if (dirFd !== null) closeSync(dirFd);
}

/**
 * Read a private regular file after validating every directory from `root` to
 * its parent (no symlinks, owned by `uid`, not group/world-writable when the
 * file exists) and opening the leaf without following symlinks via the
 * validated directory fd when supported. Rejects group/world-writable (`0o022`)
 * or multi-linked (`nlink > 1`) leaf files while preserving restore
 * compatibility for pre-existing `0644` backups created by older CLI versions.
 * Returns null when the parent directory or file does not exist, without
 * modifying directory permissions. With `maxBytes`, throws instead of reading
 * past that many bytes, even if the file grows while it is read.
 */
export function readPrivateFileIfExists(filePath, { root, platform = process.platform, uid = process.getuid?.(), maxBytes } = {}) {
  const resolved = path.resolve(filePath);
  const name = path.basename(resolved);
  const useProcFd = supportsProcSelfFd(platform);
  let dirFd = null;
  let fileFd = null;
  try {
    let parentPath;
    let hasWritableDir;
    try {
      ({ dirFd, parentPath, hasWritableDir } = openPrivateParentFd(resolved, {
        create: false,
        modePolicy: "none",
        root,
        platform,
        uid,
      }));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const targetPath = path.join(parentPath, name);
    if (platform === "win32") {
      let leafInfo;
      try {
        leafInfo = lstatSync(targetPath);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw new Error(PRIVATE_DIR_ERROR, { cause: error });
      }
      if (leafInfo.isSymbolicLink() || !leafInfo.isFile()) {
        throw new Error(PRIVATE_DIR_ERROR);
      }
    }
    const target = resolveInDirFd(dirFd, parentPath, name, useProcFd);
    const flags = constants.O_RDONLY | (platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      fileFd = openSync(target, flags);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error(PRIVATE_DIR_ERROR, { cause: error });
    }
    if (platform !== "win32" && hasWritableDir) {
      throw new Error(PRIVATE_DIR_ERROR);
    }
    const leaf = fstatSync(fileFd);
    validatePrivateLeafStat(leaf, { platform, uid });
    if (maxBytes === undefined) return readFileSync(fileFd, "utf8");
    if (leaf.size > maxBytes) throw new Error(`${resolved} is larger than ${maxBytes} bytes`);
    const chunks = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - length));
      const read = readSync(fileFd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      length += read;
      if (length > maxBytes) throw new Error(`${resolved} is larger than ${maxBytes} bytes`);
    }
    return Buffer.concat(chunks, length).toString("utf8");
  } finally {
    if (fileFd !== null) closeSync(fileFd);
    if (dirFd !== null) closeSync(dirFd);
  }
}

/**
 * Revalidate the full directory chain and leaf file (regular, no symlinks,
 * owned by `uid`, no group/world-writable directories, non-group/world-writable
 * single-link leaf on POSIX), read its content directly from the validated file
 * descriptor, then run `fn` with `{ entryPath, dirPath, name, content }`
 * anchored to the validated directory fd on Linux.
 */
export async function withValidatedPrivateFile(filePath, fn, { root, platform = process.platform, uid = process.getuid?.() } = {}) {
  const resolved = path.resolve(filePath);
  const name = path.basename(resolved);
  const useProcFd = supportsProcSelfFd(platform);
  let dirFd = null;
  let fileFd = null;
  try {
    const { dirFd: openedDirFd, parentPath } = openPrivateParentFd(resolved, {
      create: false,
      modePolicy: "no-write",
      root,
      platform,
      uid,
    });
    dirFd = openedDirFd;
    const targetPath = path.join(parentPath, name);
    if (platform === "win32") {
      let leafInfo;
      try {
        leafInfo = lstatSync(targetPath);
      } catch (error) {
        if (error.code === "ENOENT") throw error;
        throw new Error(PRIVATE_DIR_ERROR, { cause: error });
      }
      if (leafInfo.isSymbolicLink() || !leafInfo.isFile()) {
        throw new Error(PRIVATE_DIR_ERROR);
      }
    }
    const entryPath = resolveInDirFd(dirFd, parentPath, name, useProcFd);
    const flags = constants.O_RDONLY | (platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      fileFd = openSync(entryPath, flags);
    } catch (error) {
      if (error.code === "ENOENT") throw error;
      throw new Error(PRIVATE_DIR_ERROR, { cause: error });
    }
    validatePrivateLeafStat(fstatSync(fileFd), { platform, uid });
    const content = readFileSync(fileFd, "utf8");
    closeSync(fileFd);
    fileFd = null;
    const dirPath = useProcFd && dirFd !== null ? `/proc/self/fd/${dirFd}` : parentPath;
    return await fn({ entryPath, dirPath, name, content });
  } finally {
    if (fileFd !== null) closeSync(fileFd);
    if (dirFd !== null) closeSync(dirFd);
  }
}

export async function copyPrivateTree(source, destination, { sourceSymlink = "reject" } = {}) {
  const resolvedSource = sourceSymlink === "follow" ? await realpath(source) : source;
  const modes = [];
  await copyTreeEntry(resolvedSource, destination, sourceSymlink === "preserve", modes, "");
  return modes;
}

async function copyTreeEntry(source, destination, allowSymlink, modes, relative) {
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    if (!allowSymlink) throw new Error("Cannot back up a symbolic root.");
    await symlink(path.resolve(path.dirname(source), await readlink(source)), destination);
    return;
  }
  if (info.isDirectory()) {
    modes.push([relative, info.mode & 0o7777]);
    await mkdir(destination, { mode: 0o700 });
    for (const name of await readdir(source)) {
      await copyTreeEntry(path.join(source, name), path.join(destination, name), true, modes, path.join(relative, name));
    }
    return;
  }
  let input;
  let output;
  try {
    input = await open(source, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    const opened = await input.stat();
    if (!opened.isFile()) throw new Error("Cannot back up a special file.");
    modes.push([relative, opened.mode & 0o7777]);
    output = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
    await output.writeFile(await input.readFile());
  } finally {
    await output?.close();
    await input?.close();
  }
}

export async function restoreTreeModes(directory, modes) {
  if (process.platform === "win32") return;
  const byPath = new Map(modes.filter((entry) => Array.isArray(entry) && typeof entry[0] === "string"
    && Number.isInteger(entry[1]) && entry[1] >= 0 && entry[1] <= 0o7777));
  async function visit(file, relative) {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const name of await readdir(file)) await visit(path.join(file, name), path.join(relative, name));
    }
    if (!byPath.has(relative)) return;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      | (info.isDirectory() ? constants.O_DIRECTORY : 0));
    try {
      const opened = await handle.stat();
      if (!opened.isDirectory() && !opened.isFile()) throw new Error("Cannot restore special file permissions.");
      await handle.chmod(byPath.get(relative));
    } finally {
      await handle.close();
    }
  }
  await visit(directory, "");
}
