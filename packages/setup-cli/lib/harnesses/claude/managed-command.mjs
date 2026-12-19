import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { isWindowsUncPath, readSmallRegularTextNoFollow } from "../../io/safe-read.mjs";

const DEFAULT_COMMAND_MAX_BYTES = 16 * 1024;

function normalizeMarkers(markers) {
  const list = Array.isArray(markers) ? markers : [markers];
  return list.filter((marker) => typeof marker === "string" && marker.length > 0);
}

function hasAnyMarker(content, markers) {
  return normalizeMarkers(markers).some((marker) => content.includes(marker));
}

export function isClaudeDirName(name, platform = process.platform) {
  return platform === "win32" ? name.toLowerCase() === ".claude" : name === ".claude";
}

export function claudeCommandBaseDir(settingsPath, { home = "", env = process.env, platform = process.platform } = {}) {
  if (!settingsPath || isWindowsUncPath(settingsPath, platform)) {
    return "";
  }
  const resolvedSettingsPath = path.resolve(settingsPath);
  if (isWindowsUncPath(resolvedSettingsPath, platform)) {
    return "";
  }
  const settingsDir = path.dirname(resolvedSettingsPath);
  if (isWindowsUncPath(settingsDir, platform)) {
    return "";
  }
  if (isClaudeDirName(path.basename(settingsDir), platform)) {
    return settingsDir;
  }
  const configDir = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
  if (configDir) {
    if (isWindowsUncPath(configDir, platform)) {
      return "";
    }
    const resolvedConfigDir = path.resolve(configDir);
    return isWindowsUncPath(resolvedConfigDir, platform) ? "" : resolvedConfigDir;
  }
  const resolvedHome = (typeof home === "string" && home.trim())
    || (typeof env?.HOME === "string" && env.HOME.trim())
    || (platform === "win32" && typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim())
    || "";
  if (resolvedHome) {
    if (isWindowsUncPath(resolvedHome, platform)) {
      return "";
    }
    const base = path.join(path.resolve(resolvedHome), ".claude");
    return isWindowsUncPath(base, platform) ? "" : base;
  }
  return settingsDir;
}

export function isUserClaudeConfigDir(dir, { home = "", env = process.env, platform = process.platform } = {}) {
  if (!dir || isWindowsUncPath(dir, platform)) {
    return false;
  }
  const resolved = path.resolve(dir);
  if (isWindowsUncPath(resolved, platform)) {
    return false;
  }
  const matches = (candidate) => (
    platform === "win32" ? resolved.toLowerCase() === candidate.toLowerCase() : resolved === candidate
  );
  const configDir = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
  if (configDir && !isWindowsUncPath(configDir, platform)) {
    const resolvedConfigDir = path.resolve(configDir);
    if (!isWindowsUncPath(resolvedConfigDir, platform) && matches(resolvedConfigDir)) {
      return true;
    }
  }
  const resolvedHome = (typeof home === "string" && home.trim())
    || (typeof env?.HOME === "string" && env.HOME.trim())
    || (platform === "win32" && typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim())
    || "";
  if (resolvedHome && !isWindowsUncPath(resolvedHome, platform)) {
    const defaultDir = path.join(path.resolve(resolvedHome), ".claude");
    if (!isWindowsUncPath(defaultDir, platform) && matches(defaultDir)) {
      return true;
    }
  }
  return false;
}

export function claudeCommandPathInDir(settingsDir, fileName, { platform = process.platform } = {}) {
  if (!settingsDir || isWindowsUncPath(settingsDir, platform)) {
    return "";
  }
  const resolved = path.resolve(settingsDir);
  if (isWindowsUncPath(resolved, platform)) {
    return "";
  }
  return path.join(resolved, "commands", fileName);
}

export function claudeCommandPath(settingsPath, fileName, { home = "", env = process.env, platform = process.platform } = {}) {
  const baseDir = claudeCommandBaseDir(settingsPath, { home, env, platform });
  return baseDir ? claudeCommandPathInDir(baseDir, fileName, { platform }) : "";
}

function isTrustedPosixDir(info, uid, { allowSticky = false } = {}) {
  if (typeof uid !== "number") return false;
  const owner = Number(info.uid);
  const mode = Number(info.mode);
  return info.isDirectory()
    && (owner === uid || owner === 0)
    && ((mode & 0o022) === 0 || (allowSticky && (mode & 0o1000) !== 0));
}

function openNoFollowDir(dirPath) {
  return open(
    dirPath,
    fsConstants.O_RDONLY
      | fsConstants.O_DIRECTORY
      | fsConstants.O_NOFOLLOW
      | (fsConstants.O_NONBLOCK ?? 0),
  );
}

async function resolveProcFdPath(fd, expectedDev, expectedIno, platform = process.platform) {
  if (platform !== "linux") return null;
  const procPath = `/proc/self/fd/${fd}`;
  try {
    const st = await stat(procPath, { bigint: true });
    if (st.isDirectory() && st.dev === expectedDev && st.ino === expectedIno) {
      return procPath;
    }
  } catch {
    // procfs unavailable or restricted; fall back to trusted canonical path.
  }
  return null;
}

async function verifyTrustedRealParentPath(dir, uid) {
  if (typeof uid !== "number") {
    return { path: null };
  }
  let hops = 0;
  const walk = async (start, parts) => {
    let current = start;
    for (const name of parts) {
      if (name === "" || name === ".") continue;
      if (name === "..") {
        current = path.dirname(current);
        continue;
      }
      const next = path.join(current, name);
      const info = await lstat(next, { bigint: true });
      if (info.isSymbolicLink()) {
        const owner = Number(info.uid);
        if (owner !== uid && owner !== 0) {
          return { path: null, reason: "untrusted-permissions", untrustedDir: next };
        }
        if (++hops > 40) {
          return { path: null };
        }
        const link = await readlink(next);
        const from = path.isAbsolute(link) ? path.parse(link).root : current;
        if (from !== current) {
          const fromInfo = await lstat(from, { bigint: true });
          if (!isTrustedPosixDir(fromInfo, uid, { allowSticky: true })) {
            return { path: null, reason: "untrusted-permissions", untrustedDir: from };
          }
        }
        const resolvedLink = await walk(from, link.split("/"));
        if (!resolvedLink.path) return resolvedLink;
        current = resolvedLink.path;
      } else {
        if (!isTrustedPosixDir(info, uid, { allowSticky: true })) {
          return { path: null, reason: "untrusted-permissions", untrustedDir: next };
        }
        current = next;
      }
    }
    return { path: current };
  };
  const resolved = path.resolve(dir);
  try {
    const root = path.parse(resolved).root;
    const rootInfo = await lstat(root, { bigint: true });
    if (!isTrustedPosixDir(rootInfo, uid, { allowSticky: true })) {
      return { path: null, reason: "untrusted-permissions", untrustedDir: root };
    }
    const walked = await walk(root, path.relative(root, resolved).split(path.sep));
    if (!walked.path) return walked;
    if (walked.path !== await realpath(resolved)) {
      return { path: null };
    }
    return walked;
  } catch {
    return { path: null };
  }
}

function createUntrustedDirError(verb, untrustedPath) {
  const prep = verb === "remove" ? "from" : "into";
  const error = new Error(
    `Refusing to ${verb} managed command ${prep} ${untrustedPath}: directory has untrusted permissions or ownership`,
  );
  error.code = "NEXUS_UNTRUSTED_PERMISSIONS";
  error.untrustedPath = untrustedPath;
  return error;
}

async function resolveSettingsDirSymlinkChainWin32(symlinkPath, { platform, paths }) {
  let current = path.resolve(symlinkPath);
  for (let hops = 0; ; hops += 1) {
    if (isWindowsUncPath(current, platform)) {
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    let info;
    try {
      info = await lstat(current, { bigint: true });
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    if (info.isSymbolicLink()) {
      if (hops >= 40) {
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      let linkTarget;
      try {
        linkTarget = await readlink(current);
      } catch (error) {
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        }
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      if (isWindowsUncPath(linkTarget, platform)) {
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      current = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(path.dirname(current), linkTarget);
      continue;
    }
    if (!info.isDirectory()) {
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    let realSettingsDir;
    try {
      realSettingsDir = await realpath(current);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    if (
      isWindowsUncPath(realSettingsDir, platform)
      || !await isSameDirLstat(realSettingsDir, info.dev, info.ino, { platform })
    ) {
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    return { status: "ok", info, realSettingsDir };
  }
}

async function resolveSettingsDirSymlinkChainPosix(
  symlinkPath,
  effectiveUid,
  { paths, readOnly = false },
) {
  if (typeof effectiveUid !== "number") {
    return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
  }
  let current = path.resolve(symlinkPath);
  for (let hops = 0; ; hops += 1) {
    let info;
    try {
      info = await lstat(current, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return readOnly
          ? { status: "missing-dir", ...paths }
          : { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    const parentDir = path.dirname(current);
    const baseName = path.basename(current);
    let canonicalParent = parentDir;
    if (!readOnly) {
      const parentCheck = baseName && parentDir !== current
        ? await verifyTrustedRealParentPath(parentDir, effectiveUid)
        : { path: null };
      if (!parentCheck.path) {
        return {
          status: "unsafe-dir",
          ...(parentCheck.reason ? { reason: parentCheck.reason, untrustedDir: parentCheck.untrustedDir } : { reason: "symlink-dir" }),
          ...paths,
        };
      }
      canonicalParent = parentCheck.path;
    }
    if (info.isSymbolicLink()) {
      const owner = Number(info.uid);
      if (owner !== effectiveUid && owner !== 0) {
        return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: current, ...paths };
      }
      if (hops >= 40) {
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      let linkTarget;
      try {
        linkTarget = await readlink(current);
      } catch (error) {
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        }
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      current = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(parentDir, linkTarget);
      continue;
    }
    const canonicalSettingsDir = readOnly ? current : path.join(canonicalParent, baseName);
    let handle;
    try {
      handle = await openNoFollowDir(canonicalSettingsDir);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return readOnly
          ? { status: "missing-dir", ...paths }
          : { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
    }
    const targetInfo = await handle.stat({ bigint: true });
    return { status: "ok", handle, info: targetInfo, canonicalSettingsDir };
  }
}

async function isSameDirLstat(
  dirPath,
  expectedDev,
  expectedIno,
  { platform = process.platform, uid, allowSticky = false } = {},
) {
  try {
    const info = await lstat(dirPath, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return false;
    }
    if (info.dev !== expectedDev || info.ino !== expectedIno) {
      return false;
    }
    if (platform !== "win32" && !isTrustedPosixDir(info, uid, { allowSticky })) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ensurePinnedSettingsDirWin32(resolvedSettingsDir, { platform, paths }) {
  const root = path.parse(resolvedSettingsDir).root;
  const parts = path.relative(root, resolvedSettingsDir).split(path.sep).filter(Boolean);
  if (!root || parts.length === 0 || isWindowsUncPath(root, platform)) {
    return { status: "unsafe-dir", ...paths };
  }
  let curInfo;
  try {
    curInfo = await lstat(root, { bigint: true });
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, ...paths };
    }
    return { status: "unsafe-dir", ...paths };
  }
  if (curInfo.isSymbolicLink() || !curInfo.isDirectory()) {
    return { status: "unsafe-dir", ...paths };
  }
  let curPath;
  try {
    curPath = await realpath(root);
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, ...paths };
    }
    return { status: "unsafe-dir", ...paths };
  }
  if (
    isWindowsUncPath(curPath, platform)
    || !await isSameDirLstat(curPath, curInfo.dev, curInfo.ino, { platform })
  ) {
    return { status: "unsafe-dir", ...paths };
  }

  let creating = false;
  for (const part of parts) {
    const nextPath = path.join(curPath, part);
    if (isWindowsUncPath(nextPath, platform)) {
      return { status: "unsafe-dir", ...paths };
    }
    let nextInfo;
    if (!creating) {
      try {
        nextInfo = await lstat(nextPath, { bigint: true });
      } catch (error) {
        if (error?.code === "ENOENT") {
          creating = true;
        } else if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        } else {
          return { status: "unsafe-dir", ...paths };
        }
      }
      if (!creating) {
        if (nextInfo.isSymbolicLink()) {
          if (
            process.platform === "darwin"
            && curPath === "/"
            && Number(nextInfo.uid) === 0
            && (part === "var" || part === "tmp" || part === "etc")
          ) {
            let targetReal;
            let targetInfo;
            try {
              targetReal = await realpath(nextPath);
              targetInfo = await lstat(targetReal, { bigint: true });
            } catch (error) {
              if (error?.code === "EACCES" || error?.code === "EPERM") {
                return { status: "unreadable", error, ...paths };
              }
              return { status: "unsafe-dir", ...paths };
            }
            if (
              isWindowsUncPath(targetReal, platform)
              || targetInfo.isSymbolicLink()
              || !targetInfo.isDirectory()
            ) {
              return { status: "unsafe-dir", ...paths };
            }
            curPath = targetReal;
            curInfo = targetInfo;
            continue;
          }
          return { status: "unsafe-dir", ...paths };
        }
        if (!nextInfo.isDirectory()) {
          return { status: "unsafe-dir", ...paths };
        }
        let nextReal;
        try {
          nextReal = await realpath(nextPath);
        } catch (error) {
          if (error?.code === "EACCES" || error?.code === "EPERM") {
            return { status: "unreadable", error, ...paths };
          }
          return { status: "unsafe-dir", ...paths };
        }
        if (
          isWindowsUncPath(nextReal, platform)
          || !await isSameDirLstat(nextReal, nextInfo.dev, nextInfo.ino, { platform })
        ) {
          return { status: "unsafe-dir", ...paths };
        }
        curPath = nextReal;
        curInfo = nextInfo;
        continue;
      }
    }

    if (!await isSameDirLstat(curPath, curInfo.dev, curInfo.ino, { platform })) {
      return { status: "unsafe-dir", ...paths };
    }
    try {
      await mkdir(nextPath, { mode: 0o700 });
    } catch (mkdirError) {
      if (mkdirError?.code !== "EEXIST") {
        if (mkdirError?.code === "EACCES" || mkdirError?.code === "EPERM") {
          return { status: "unreadable", error: mkdirError, ...paths };
        }
        throw mkdirError;
      }
    }
    try {
      nextInfo = await lstat(nextPath, { bigint: true });
    } catch (retryError) {
      if (retryError?.code === "EACCES" || retryError?.code === "EPERM") {
        return { status: "unreadable", error: retryError, ...paths };
      }
      return { status: "unsafe-dir", ...paths };
    }
    if (nextInfo.isSymbolicLink() || !nextInfo.isDirectory()) {
      return { status: "unsafe-dir", ...paths };
    }
    let nextReal;
    try {
      nextReal = await realpath(nextPath);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", ...paths };
    }
    if (
      isWindowsUncPath(nextReal, platform)
      || !await isSameDirLstat(nextReal, nextInfo.dev, nextInfo.ino, { platform })
      || !await isSameDirLstat(nextPath, nextInfo.dev, nextInfo.ino, { platform })
    ) {
      return { status: "unsafe-dir", ...paths };
    }
    curPath = nextReal;
    curInfo = nextInfo;
  }

  return { status: "ok", info: curInfo, realSettingsDir: curPath };
}

async function ensurePinnedSettingsDirPosix(resolvedSettingsDir, { platform, effectiveUid, paths }) {
  const root = path.parse(resolvedSettingsDir).root;
  const parts = path.relative(root, resolvedSettingsDir).split(path.sep).filter(Boolean);
  if (!root || parts.length === 0 || typeof effectiveUid !== "number") {
    return { status: "unsafe-dir", ...paths };
  }

  let hops = 0;
  const walkFromRoot = async (segments, { allowCreate }) => {
    let curHandle = null;
    try {
      try {
        curHandle = await openNoFollowDir(root);
      } catch (error) {
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        }
        return { status: "unsafe-dir", ...paths };
      }
      let curInfo = await curHandle.stat({ bigint: true });
      if (!isTrustedPosixDir(curInfo, effectiveUid, { allowSticky: true })) {
        await curHandle.close().catch(() => {});
        return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: root, ...paths };
      }
      let curPath = root;
      let curProcPath = await resolveProcFdPath(curHandle.fd, curInfo.dev, curInfo.ino, platform);
      let creating = false;

      for (let i = 0; i < segments.length; i += 1) {
        const part = segments[i];
        if (!part || part === ".") continue;
        const isFinal = allowCreate && i === segments.length - 1;
        const nextLogicalPath = path.join(curPath, part);
        if (
          !curProcPath
          && !await isSameDirLstat(curPath, curInfo.dev, curInfo.ino, { platform, uid: effectiveUid, allowSticky: true })
        ) {
          await curHandle.close().catch(() => {});
          return { status: "unsafe-dir", ...paths };
        }
        const nextOpenPath = curProcPath ? path.join(curProcPath, part) : nextLogicalPath;

        if (!creating) {
          let nextHandle = null;
          try {
            nextHandle = await openNoFollowDir(nextOpenPath);
          } catch (error) {
            if (error?.code === "ENOENT") {
              if (!allowCreate) {
                await curHandle.close().catch(() => {});
                return { status: "unsafe-dir", ...paths };
              }
              creating = true;
            } else if (error?.code === "ELOOP" || error?.code === "ENOTDIR") {
              let linkInfo;
              try {
                linkInfo = await lstat(nextOpenPath, { bigint: true });
              } catch (lstatError) {
                await curHandle.close().catch(() => {});
                if (lstatError?.code === "EACCES" || lstatError?.code === "EPERM") {
                  return { status: "unreadable", error: lstatError, ...paths };
                }
                return { status: "unsafe-dir", ...paths };
              }
              if (!linkInfo.isSymbolicLink() || isFinal) {
                await curHandle.close().catch(() => {});
                return { status: "unsafe-dir", ...paths };
              }
              const owner = Number(linkInfo.uid);
              if (owner !== effectiveUid && owner !== 0) {
                await curHandle.close().catch(() => {});
                return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: nextLogicalPath, ...paths };
              }
              const isTrustedOsSymlink = owner === 0
                && Number(curInfo.uid) === 0
                && (Number(curInfo.mode) & 0o022) === 0
                && (
                  effectiveUid !== 0
                  || (platform === "darwin" && curPath === "/" && (part === "var" || part === "tmp" || part === "etc"))
                );
              if (!isTrustedOsSymlink) {
                await curHandle.close().catch(() => {});
                return { status: "unsafe-dir", ...paths };
              }
              if (++hops > 40) {
                await curHandle.close().catch(() => {});
                return { status: "unsafe-dir", ...paths };
              }
              let linkTarget;
              try {
                linkTarget = await readlink(nextOpenPath);
              } catch (readlinkError) {
                await curHandle.close().catch(() => {});
                if (readlinkError?.code === "EACCES" || readlinkError?.code === "EPERM") {
                  return { status: "unreadable", error: readlinkError, ...paths };
                }
                return { status: "unsafe-dir", ...paths };
              }
              const resolvedTarget = path.isAbsolute(linkTarget)
                ? path.resolve(linkTarget)
                : path.resolve(curPath, linkTarget);
              const targetSegments = path.relative(root, resolvedTarget).split(path.sep).filter(Boolean);
              const resolvedWalk = await walkFromRoot(targetSegments, { allowCreate: false });
              if (resolvedWalk.status !== "ok") {
                await curHandle.close().catch(() => {});
                return resolvedWalk;
              }
              await curHandle.close().catch(() => {});
              curHandle = resolvedWalk.handle;
              curInfo = resolvedWalk.info;
              curPath = resolvedWalk.canonicalPath;
              curProcPath = await resolveProcFdPath(curHandle.fd, curInfo.dev, curInfo.ino, platform);
              continue;
            } else if (error?.code === "EACCES" || error?.code === "EPERM") {
              await curHandle.close().catch(() => {});
              return { status: "unreadable", error, ...paths };
            } else {
              await curHandle.close().catch(() => {});
              return { status: "unsafe-dir", ...paths };
            }
          }

          if (!creating) {
            const nextInfo = await nextHandle.stat({ bigint: true });
            if (!isTrustedPosixDir(nextInfo, effectiveUid, { allowSticky: !isFinal })) {
              await nextHandle.close().catch(() => {});
              await curHandle.close().catch(() => {});
              return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: nextLogicalPath, ...paths };
            }
            await curHandle.close().catch(() => {});
            curHandle = nextHandle;
            curInfo = nextInfo;
            curPath = nextLogicalPath;
            curProcPath = await resolveProcFdPath(curHandle.fd, curInfo.dev, curInfo.ino, platform);
            continue;
          }
        }

        if (
          !curProcPath
          && !await isSameDirLstat(curPath, curInfo.dev, curInfo.ino, { platform, uid: effectiveUid, allowSticky: true })
        ) {
          await curHandle.close().catch(() => {});
          return { status: "unsafe-dir", ...paths };
        }
        try {
          await mkdir(nextOpenPath, { mode: 0o700 });
        } catch (mkdirError) {
          if (mkdirError?.code !== "EEXIST") {
            await curHandle.close().catch(() => {});
            if (mkdirError?.code === "EACCES" || mkdirError?.code === "EPERM") {
              return { status: "unreadable", error: mkdirError, ...paths };
            }
            throw mkdirError;
          }
        }
        let nextHandle = null;
        try {
          nextHandle = await openNoFollowDir(nextOpenPath);
        } catch (retryError) {
          await curHandle.close().catch(() => {});
          if (retryError?.code === "EACCES" || retryError?.code === "EPERM") {
            return { status: "unreadable", error: retryError, ...paths };
          }
          return { status: "unsafe-dir", ...paths };
        }
        const nextInfo = await nextHandle.stat({ bigint: true });
        if (!isTrustedPosixDir(nextInfo, effectiveUid, { allowSticky: false })) {
          await nextHandle.close().catch(() => {});
          await curHandle.close().catch(() => {});
          return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: nextLogicalPath, ...paths };
        }
        await curHandle.close().catch(() => {});
        curHandle = nextHandle;
        curInfo = nextInfo;
        curPath = nextLogicalPath;
        curProcPath = await resolveProcFdPath(curHandle.fd, curInfo.dev, curInfo.ino, platform);
      }

      const finalHandle = curHandle;
      curHandle = null;
      return { status: "ok", handle: finalHandle, info: curInfo, canonicalPath: curPath };
    } catch (error) {
      await curHandle?.close().catch(() => {});
      throw error;
    }
  };

  return walkFromRoot(parts, { allowCreate: true });
}

async function openPinnedCommandDir(
  settingsDir,
  { fileName, create = false, allowSettingsDirSymlink = false, platform = process.platform, uid } = {},
) {
  if (!settingsDir || isWindowsUncPath(settingsDir, platform)) {
    return { status: "unsafe-dir", settingsDir: "", commandsDir: "", target: "" };
  }
  const resolvedSettingsDir = path.resolve(settingsDir);
  if (isWindowsUncPath(resolvedSettingsDir, platform)) {
    return { status: "unsafe-dir", settingsDir: "", commandsDir: "", target: "" };
  }
  const commandsDir = path.join(resolvedSettingsDir, "commands");
  const target = path.join(commandsDir, fileName);
  const paths = { settingsDir: resolvedSettingsDir, commandsDir, target };

  if (platform === "win32") {
    let settingsInfo;
    let realSettingsDir;
    let logicalSettingsDirIsSymlink = false;
    try {
      settingsInfo = await lstat(resolvedSettingsDir, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (!create) {
          return { status: "missing-dir", ...paths };
        }
        const ensured = await ensurePinnedSettingsDirWin32(resolvedSettingsDir, { platform, paths });
        if (ensured.status !== "ok") {
          return ensured;
        }
        settingsInfo = ensured.info;
        realSettingsDir = ensured.realSettingsDir;
      } else if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      } else {
        return { status: "unsafe-dir", ...paths };
      }
    }
    if (settingsInfo.isSymbolicLink()) {
      if (!allowSettingsDirSymlink) {
        return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
      }
      const resolvedLink = await resolveSettingsDirSymlinkChainWin32(resolvedSettingsDir, { platform, paths });
      if (resolvedLink.status !== "ok") {
        return resolvedLink;
      }
      settingsInfo = resolvedLink.info;
      realSettingsDir = resolvedLink.realSettingsDir;
      logicalSettingsDirIsSymlink = true;
    } else if (!settingsInfo.isDirectory()) {
      return { status: "unsafe-dir", ...paths };
    }
    if (!realSettingsDir) {
      try {
        realSettingsDir = await realpath(resolvedSettingsDir);
      } catch (error) {
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        }
        return { status: "unsafe-dir", ...paths };
      }
    }
    if (
      isWindowsUncPath(realSettingsDir, platform)
      || !await isSameDirLstat(realSettingsDir, settingsInfo.dev, settingsInfo.ino, { platform })
    ) {
      return { status: "unsafe-dir", ...paths };
    }
    const canonicalCommandsDir = path.join(realSettingsDir, "commands");
    let commandsInfo;
    try {
      commandsInfo = await lstat(canonicalCommandsDir, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (!create) {
          return { status: "missing-dir", ...paths };
        }
        if (logicalSettingsDirIsSymlink) {
          const rechecked = await resolveSettingsDirSymlinkChainWin32(resolvedSettingsDir, { platform, paths });
          if (
            rechecked.status !== "ok"
            || rechecked.info.dev !== settingsInfo.dev
            || rechecked.info.ino !== settingsInfo.ino
            || rechecked.realSettingsDir !== realSettingsDir
          ) {
            return rechecked.status !== "ok" ? rechecked : { status: "unsafe-dir", ...paths };
          }
        } else if (!await isSameDirLstat(resolvedSettingsDir, settingsInfo.dev, settingsInfo.ino, { platform })) {
          return { status: "unsafe-dir", ...paths };
        }
        if (!await isSameDirLstat(realSettingsDir, settingsInfo.dev, settingsInfo.ino, { platform })) {
          return { status: "unsafe-dir", ...paths };
        }
        try {
          await mkdir(canonicalCommandsDir, { mode: 0o700 });
        } catch (mkdirError) {
          if (mkdirError?.code !== "EEXIST") throw mkdirError;
        }
        try {
          commandsInfo = await lstat(canonicalCommandsDir, { bigint: true });
        } catch (retryError) {
          if (retryError?.code === "EACCES" || retryError?.code === "EPERM") {
            return { status: "unreadable", error: retryError, ...paths };
          }
          return { status: "unsafe-dir", ...paths };
        }
      } else if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      } else {
        return { status: "unsafe-dir", ...paths };
      }
    }
    if (commandsInfo.isSymbolicLink() || !commandsInfo.isDirectory()) {
      return { status: "unsafe-dir", ...paths };
    }
    let realCommandsDir;
    try {
      realCommandsDir = await realpath(canonicalCommandsDir);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      }
      return { status: "unsafe-dir", ...paths };
    }
    if (
      isWindowsUncPath(realCommandsDir, platform)
      || realCommandsDir !== canonicalCommandsDir
      || !await isSameDirLstat(realCommandsDir, commandsInfo.dev, commandsInfo.ino, { platform })
      || !await isSameDirLstat(commandsDir, commandsInfo.dev, commandsInfo.ino, { platform })
    ) {
      return { status: "unsafe-dir", ...paths };
    }
    return {
      status: "ok",
      ...paths,
      baseDir: realCommandsDir,
      canonicalSettingsDir: realSettingsDir,
      canonicalCommandsDir: realCommandsDir,
      logicalSettingsDirIsSymlink,
      settingsDev: settingsInfo.dev,
      settingsIno: settingsInfo.ino,
      commandsDev: commandsInfo.dev,
      commandsIno: commandsInfo.ino,
      pinnedViaProcFd: false,
      effectiveUid: undefined,
      close: async () => {},
    };
  }

  const effectiveUid = uid ?? (process.geteuid?.() ?? process.getuid?.());
  let settingsHandle = null;
  let commandsHandle = null;
  let logicalSettingsDirIsSymlink = false;
  let canonicalSettingsDir = null;
  const closeHandles = async () => {
    await commandsHandle?.close().catch(() => {});
    commandsHandle = null;
    await settingsHandle?.close().catch(() => {});
    settingsHandle = null;
  };

  try {
    try {
      settingsHandle = await openNoFollowDir(resolvedSettingsDir);
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (!create) {
          return { status: "missing-dir", ...paths };
        }
        const ensured = await ensurePinnedSettingsDirPosix(resolvedSettingsDir, { platform, effectiveUid, paths });
        if (ensured.status !== "ok") {
          return ensured;
        }
        settingsHandle = ensured.handle;
      } else if (error?.code === "ELOOP" || error?.code === "ENOTDIR") {
        // On macOS, open(O_DIRECTORY | O_NOFOLLOW) on a symlink returns ENOTDIR instead of ELOOP.
        const linkInfo = await lstat(resolvedSettingsDir, { bigint: true }).catch(() => null);
        if (!linkInfo?.isSymbolicLink()) {
          return { status: "unsafe-dir", ...paths };
        }
        if (!allowSettingsDirSymlink) {
          return { status: "unsafe-dir", reason: "symlink-dir", ...paths };
        }
        const resolvedLink = await resolveSettingsDirSymlinkChainPosix(
          resolvedSettingsDir,
          effectiveUid,
          { paths },
        );
        if (resolvedLink.status !== "ok") {
          return resolvedLink;
        }
        settingsHandle = resolvedLink.handle;
        canonicalSettingsDir = resolvedLink.canonicalSettingsDir;
        logicalSettingsDirIsSymlink = true;
      } else if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error, ...paths };
      } else {
        return { status: "unsafe-dir", ...paths };
      }
    }

    const settingsInfo = await settingsHandle.stat({ bigint: true });
    if (!isTrustedPosixDir(settingsInfo, effectiveUid, { allowSticky: false })) {
      await closeHandles();
      return {
        status: "unsafe-dir",
        reason: "untrusted-permissions",
        untrustedDir: canonicalSettingsDir || resolvedSettingsDir,
        ...paths,
      };
    }

    const settingsProcPath = await resolveProcFdPath(settingsHandle.fd, settingsInfo.dev, settingsInfo.ino, platform);
    let settingsBasePath = settingsProcPath;
    if (!settingsBasePath) {
      if (!canonicalSettingsDir) {
        const parentDir = path.dirname(resolvedSettingsDir);
        const baseName = path.basename(resolvedSettingsDir);
        if (!baseName || parentDir === resolvedSettingsDir) {
          await closeHandles();
          return { status: "unsafe-dir", ...paths };
        }
        const parentCheck = await verifyTrustedRealParentPath(parentDir, effectiveUid);
        if (!parentCheck.path) {
          await closeHandles();
          return {
            status: "unsafe-dir",
            ...(parentCheck.reason ? { reason: parentCheck.reason, untrustedDir: parentCheck.untrustedDir } : {}),
            ...paths,
          };
        }
        canonicalSettingsDir = path.join(parentCheck.path, baseName);
      }
      if (!await isSameDirLstat(canonicalSettingsDir, settingsInfo.dev, settingsInfo.ino, { platform, uid: effectiveUid })) {
        await closeHandles();
        return { status: "unsafe-dir", ...paths };
      }
      settingsBasePath = canonicalSettingsDir;
    }

    const commandsLookup = path.join(settingsBasePath, "commands");
    try {
      commandsHandle = await openNoFollowDir(commandsLookup);
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (!create) {
          await closeHandles();
          return { status: "missing-dir", ...paths };
        }
        if (logicalSettingsDirIsSymlink) {
          const rechecked = await resolveSettingsDirSymlinkChainPosix(
            resolvedSettingsDir,
            effectiveUid,
            { paths },
          );
          if (rechecked.status !== "ok") {
            await closeHandles();
            return rechecked;
          }
          const matches = rechecked.info.dev === settingsInfo.dev
            && rechecked.info.ino === settingsInfo.ino
            && rechecked.canonicalSettingsDir === canonicalSettingsDir;
          await rechecked.handle.close().catch(() => {});
          if (!matches) {
            await closeHandles();
            return { status: "unsafe-dir", ...paths };
          }
        }
        if (!settingsProcPath) {
          const checkOpts = { platform, uid: effectiveUid };
          if (
            (!logicalSettingsDirIsSymlink && !await isSameDirLstat(resolvedSettingsDir, settingsInfo.dev, settingsInfo.ino, checkOpts))
            || !await isSameDirLstat(settingsBasePath, settingsInfo.dev, settingsInfo.ino, checkOpts)
          ) {
            await closeHandles();
            return { status: "unsafe-dir", ...paths };
          }
        }
        try {
          await mkdir(commandsLookup, { mode: 0o700 });
        } catch (mkdirError) {
          if (mkdirError?.code !== "EEXIST") throw mkdirError;
        }
        try {
          commandsHandle = await openNoFollowDir(commandsLookup);
        } catch (retryError) {
          await closeHandles();
          if (retryError?.code === "EACCES" || retryError?.code === "EPERM") {
            return { status: "unreadable", error: retryError, ...paths };
          }
          return { status: "unsafe-dir", ...paths };
        }
      } else {
        await closeHandles();
        if (error?.code === "EACCES" || error?.code === "EPERM") {
          return { status: "unreadable", error, ...paths };
        }
        return { status: "unsafe-dir", ...paths };
      }
    }

    const commandsInfo = await commandsHandle.stat({ bigint: true });
    if (!isTrustedPosixDir(commandsInfo, effectiveUid, { allowSticky: false })) {
      await closeHandles();
      return { status: "unsafe-dir", reason: "untrusted-permissions", untrustedDir: commandsDir, ...paths };
    }

    const commandsProcPath = await resolveProcFdPath(commandsHandle.fd, commandsInfo.dev, commandsInfo.ino, platform);
    let canonicalCommandsDir = null;
    let commandsBasePath = commandsProcPath;
    const pinnedViaProcFd = Boolean(commandsProcPath);
    if (!commandsBasePath) {
      if (!canonicalSettingsDir) {
        const parentDir = path.dirname(resolvedSettingsDir);
        const baseName = path.basename(resolvedSettingsDir);
        const parentCheck = baseName && parentDir !== resolvedSettingsDir
          ? await verifyTrustedRealParentPath(parentDir, effectiveUid)
          : { path: null };
        if (!parentCheck.path) {
          await closeHandles();
          return {
            status: "unsafe-dir",
            ...(parentCheck.reason ? { reason: parentCheck.reason, untrustedDir: parentCheck.untrustedDir } : {}),
            ...paths,
          };
        }
        canonicalSettingsDir = path.join(parentCheck.path, baseName);
      }
      canonicalCommandsDir = path.join(canonicalSettingsDir, "commands");
      const checkOpts = { platform, uid: effectiveUid };
      const realCommands = await realpath(canonicalCommandsDir).catch(() => "");
      if (
        realCommands !== canonicalCommandsDir
        || !await isSameDirLstat(canonicalSettingsDir, settingsInfo.dev, settingsInfo.ino, checkOpts)
        || !await isSameDirLstat(canonicalCommandsDir, commandsInfo.dev, commandsInfo.ino, checkOpts)
      ) {
        await closeHandles();
        return { status: "unsafe-dir", ...paths };
      }
      commandsBasePath = canonicalCommandsDir;
    }

    return {
      status: "ok",
      ...paths,
      baseDir: commandsBasePath,
      canonicalSettingsDir,
      canonicalCommandsDir,
      logicalSettingsDirIsSymlink,
      settingsDev: settingsInfo.dev,
      settingsIno: settingsInfo.ino,
      commandsDev: commandsInfo.dev,
      commandsIno: commandsInfo.ino,
      pinnedViaProcFd,
      effectiveUid,
      close: closeHandles,
    };
  } catch (error) {
    await closeHandles();
    throw error;
  }
}

async function inspectManagedCommandInUntrustedDir(
  settingsDir,
  { fileName, markers, maxBytes, allowSettingsDirSymlink = false, platform = process.platform, uid },
) {
  const effectiveUid = uid ?? (process.geteuid?.() ?? process.getuid?.());
  const resolvedSettingsDir = path.resolve(settingsDir);
  let settingsHandle = null;
  let commandsHandle = null;
  const closeHandles = async () => {
    await commandsHandle?.close().catch(() => {});
    commandsHandle = null;
    await settingsHandle?.close().catch(() => {});
    settingsHandle = null;
  };
  try {
    let settingsBasePath = null;
    try {
      settingsHandle = await openNoFollowDir(resolvedSettingsDir);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { status: "missing-dir" };
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error };
      }
      if ((error?.code === "ELOOP" || error?.code === "ENOTDIR") && allowSettingsDirSymlink) {
        const linkInfo = await lstat(resolvedSettingsDir, { bigint: true }).catch(() => null);
        if (!linkInfo?.isSymbolicLink()) {
          return { status: "unsafe-dir" };
        }
        const resolvedLink = await resolveSettingsDirSymlinkChainPosix(
          resolvedSettingsDir,
          effectiveUid,
          { paths: {}, readOnly: true },
        );
        if (resolvedLink.status !== "ok") {
          return { status: resolvedLink.status, ...(resolvedLink.error ? { error: resolvedLink.error } : {}) };
        }
        settingsHandle = resolvedLink.handle;
        settingsBasePath = resolvedLink.canonicalSettingsDir;
      } else {
        return { status: "unsafe-dir" };
      }
    }
    const settingsInfo = await settingsHandle.stat({ bigint: true });
    const settingsProcPath = await resolveProcFdPath(settingsHandle.fd, settingsInfo.dev, settingsInfo.ino, platform);
    const commandsLookup = path.join(settingsProcPath || settingsBasePath || resolvedSettingsDir, "commands");
    try {
      commandsHandle = await openNoFollowDir(commandsLookup);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { status: "missing-dir" };
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        return { status: "unreadable", error };
      }
      return { status: "unsafe-dir" };
    }
    const commandsInfo = await commandsHandle.stat({ bigint: true });
    const commandsProcPath = await resolveProcFdPath(commandsHandle.fd, commandsInfo.dev, commandsInfo.ino, platform);
    const file = await readSmallRegularTextNoFollow(path.join(commandsProcPath || commandsLookup, fileName), maxBytes);
    if (file.status === "missing") {
      return { status: "missing-file" };
    }
    if (file.status === "unreadable") {
      return { status: "unreadable", error: file.error };
    }
    if (file.status !== "ok" || !hasAnyMarker(file.content, markers)) {
      return { status: "unmanaged" };
    }
    return { status: "managed" };
  } finally {
    await closeHandles();
  }
}

async function verifyPinnedStateBeforeMutate(pinned, pinnedTarget, expectedFileIdentity, platform) {
  const dirCheckOpts = { platform, uid: pinned.effectiveUid };
  if (pinned.logicalSettingsDirIsSymlink) {
    if (platform === "win32") {
      const rechecked = await resolveSettingsDirSymlinkChainWin32(pinned.settingsDir, { platform, paths: {} });
      if (
        rechecked.status !== "ok"
        || rechecked.info.dev !== pinned.settingsDev
        || rechecked.info.ino !== pinned.settingsIno
        || rechecked.realSettingsDir !== pinned.canonicalSettingsDir
        || !await isSameDirLstat(pinned.canonicalSettingsDir, pinned.settingsDev, pinned.settingsIno, dirCheckOpts)
        || !await isSameDirLstat(path.join(pinned.canonicalSettingsDir, "commands"), pinned.commandsDev, pinned.commandsIno, dirCheckOpts)
      ) {
        return false;
      }
    } else {
      const rechecked = await resolveSettingsDirSymlinkChainPosix(
        pinned.settingsDir,
        pinned.effectiveUid,
        { paths: {} },
      );
      if (rechecked.status !== "ok") {
        return false;
      }
      const matches = rechecked.info.dev === pinned.settingsDev
        && rechecked.info.ino === pinned.settingsIno
        && rechecked.canonicalSettingsDir === pinned.canonicalSettingsDir
        && isTrustedPosixDir(rechecked.info, pinned.effectiveUid, { allowSticky: false });
      await rechecked.handle.close().catch(() => {});
      if (
        !matches
        || !await isSameDirLstat(pinned.canonicalSettingsDir, pinned.settingsDev, pinned.settingsIno, dirCheckOpts)
        || !await isSameDirLstat(path.join(pinned.canonicalSettingsDir, "commands"), pinned.commandsDev, pinned.commandsIno, dirCheckOpts)
      ) {
        return false;
      }
    }
  } else if (
    !await isSameDirLstat(pinned.settingsDir, pinned.settingsDev, pinned.settingsIno, dirCheckOpts)
    || !await isSameDirLstat(pinned.commandsDir, pinned.commandsDev, pinned.commandsIno, dirCheckOpts)
  ) {
    return false;
  }
  if (pinned.pinnedViaProcFd) {
    try {
      const procStat = await stat(pinned.baseDir, { bigint: true });
      if (
        !procStat.isDirectory()
        || procStat.dev !== pinned.commandsDev
        || procStat.ino !== pinned.commandsIno
        || !isTrustedPosixDir(procStat, pinned.effectiveUid, { allowSticky: false })
      ) {
        return false;
      }
    } catch {
      return false;
    }
  } else {
    if (
      !pinned.canonicalSettingsDir
      || !pinned.canonicalCommandsDir
      || !await isSameDirLstat(pinned.canonicalSettingsDir, pinned.settingsDev, pinned.settingsIno, dirCheckOpts)
      || !await isSameDirLstat(pinned.canonicalCommandsDir, pinned.commandsDev, pinned.commandsIno, dirCheckOpts)
    ) {
      return false;
    }
  }
  try {
    const fileInfo = await lstat(pinnedTarget, { bigint: true });
    if (!expectedFileIdentity.existed) {
      return false;
    }
    return !fileInfo.isSymbolicLink()
      && fileInfo.isFile()
      && fileInfo.dev === expectedFileIdentity.dev
      && fileInfo.ino === expectedFileIdentity.ino;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return !expectedFileIdentity.existed;
    }
    return false;
  }
}

export async function inspectManagedClaudeCommandInDir(
  settingsDir,
  { fileName, markers, maxBytes = DEFAULT_COMMAND_MAX_BYTES, allowSettingsDirSymlink = false, platform = process.platform, uid },
) {
  const pinned = await openPinnedCommandDir(settingsDir, {
    fileName,
    create: false,
    allowSettingsDirSymlink,
    platform,
    uid,
  });
  if (pinned.status !== "ok") {
    return pinned;
  }
  try {
    const pinnedTarget = path.join(pinned.baseDir, fileName);
    const file = await readSmallRegularTextNoFollow(pinnedTarget, maxBytes);
    if (file.status === "missing") {
      return { status: "missing-file", settingsDir: pinned.settingsDir, commandsDir: pinned.commandsDir, target: pinned.target };
    }
    if (file.status === "unreadable") {
      return { status: "unreadable", error: file.error, settingsDir: pinned.settingsDir, commandsDir: pinned.commandsDir, target: pinned.target };
    }
    if (file.status !== "ok" || !hasAnyMarker(file.content, markers)) {
      return { status: "unmanaged", settingsDir: pinned.settingsDir, commandsDir: pinned.commandsDir, target: pinned.target };
    }
    return { status: "managed", content: file.content, settingsDir: pinned.settingsDir, commandsDir: pinned.commandsDir, target: pinned.target };
  } finally {
    await pinned.close();
  }
}

export async function inspectManagedClaudeCommand(
  settingsPath,
  { fileName, markers, maxBytes = DEFAULT_COMMAND_MAX_BYTES, home = "", env = process.env, platform = process.platform, uid },
) {
  const baseDir = claudeCommandBaseDir(settingsPath, { home, env, platform });
  return inspectManagedClaudeCommandInDir(baseDir, {
    fileName,
    markers,
    maxBytes,
    allowSettingsDirSymlink: isUserClaudeConfigDir(baseDir, { home, env, platform }),
    platform,
    uid,
  });
}

export async function hasUserOwnedClaudeCommandInDir(
  settingsDir,
  { fileName, markers, maxBytes = DEFAULT_COMMAND_MAX_BYTES, treatUnreadableAsOwned = true, allowSettingsDirSymlink = false, platform = process.platform, uid },
) {
  if (!settingsDir || isWindowsUncPath(settingsDir, platform)) return false;
  const inspected = await inspectManagedClaudeCommandInDir(settingsDir, {
    fileName,
    markers,
    maxBytes,
    allowSettingsDirSymlink,
    platform,
    uid,
  });
  if (inspected.status === "unmanaged") {
    return true;
  }
  if (inspected.status === "unreadable") {
    return treatUnreadableAsOwned;
  }
  if (inspected.status === "unsafe-dir") {
    // Dotfiles-linked commands/ directory: only treat as user-owned if a
    // non-managed command file actually exists inside it.
    if (!inspected.target || isWindowsUncPath(inspected.target, platform)) {
      return false;
    }
    const file = await readSmallRegularTextNoFollow(inspected.target, maxBytes);
    if (file.status === "missing") return false;
    if (file.status === "unreadable") return treatUnreadableAsOwned;
    return file.status !== "ok" || !hasAnyMarker(file.content, markers);
  }
  return false;
}

export async function hasUserOwnedClaudeCommand(
  settingsPath,
  { fileName, markers, maxBytes = DEFAULT_COMMAND_MAX_BYTES, treatUnreadableAsOwned = true, home = "", env = process.env, platform = process.platform, uid },
) {
  if (!settingsPath || isWindowsUncPath(settingsPath, platform)) return false;
  const baseDir = claudeCommandBaseDir(settingsPath, { home, env, platform });
  return hasUserOwnedClaudeCommandInDir(baseDir, {
    fileName,
    markers,
    maxBytes,
    treatUnreadableAsOwned,
    allowSettingsDirSymlink: isUserClaudeConfigDir(baseDir, { home, env, platform }),
    platform,
    uid,
  });
}

export async function installManagedClaudeCommandWithStatus(
  settingsPath,
  {
    fileName,
    markers,
    content,
    maxBytes = DEFAULT_COMMAND_MAX_BYTES,
    home = "",
    env = process.env,
    platform = process.platform,
    uid,
    _onBeforeCommit,
  },
) {
  if (!settingsPath || isWindowsUncPath(settingsPath, platform)) {
    return { changed: false, managed: false };
  }
  const baseDir = claudeCommandBaseDir(settingsPath, { home, env, platform });
  if (!baseDir || isWindowsUncPath(baseDir, platform)) {
    return { changed: false, managed: false };
  }
  const pinned = await openPinnedCommandDir(baseDir, {
    fileName,
    create: true,
    allowSettingsDirSymlink: isUserClaudeConfigDir(baseDir, { home, env, platform }),
    platform,
    uid,
  });
  if (pinned.status === "unreadable") {
    throw pinned.error;
  }
  if (pinned.status === "unsafe-dir" && pinned.reason === "untrusted-permissions") {
    const untrustedPath = pinned.untrustedDir || pinned.commandsDir || pinned.settingsDir || baseDir;
    throw createUntrustedDirError("write", untrustedPath);
  }
  if (pinned.status !== "ok") {
    return {
      changed: false,
      managed: false,
      ...(pinned.reason ? { reason: pinned.reason, settingsDir: pinned.settingsDir || baseDir } : {}),
    };
  }
  try {
    const pinnedTarget = path.join(pinned.baseDir, fileName);
    const file = await readSmallRegularTextNoFollow(pinnedTarget, maxBytes);
    if (file.status === "unreadable") {
      throw file.error;
    }
    /** @type {{ existed: boolean, dev?: bigint, ino?: bigint }} */
    let expectedFileIdentity;
    if (file.status === "missing") {
      expectedFileIdentity = { existed: false };
    } else if (file.status === "ok" && hasAnyMarker(file.content, markers)) {
      if (file.content === content) {
        return { changed: false, managed: true };
      }
      expectedFileIdentity = { existed: true, dev: file.dev, ino: file.ino };
    } else {
      return { changed: false, managed: false };
    }

    if (!await verifyPinnedStateBeforeMutate(pinned, pinnedTarget, expectedFileIdentity, platform)) {
      return { changed: false, managed: false };
    }

    const tempPath = path.join(pinned.baseDir, `.${fileName}.${randomBytes(6).toString("hex")}.tmp`);
    let tempHandle = null;
    let createdTemp = false;
    try {
      tempHandle = await open(
        tempPath,
        fsConstants.O_WRONLY
          | fsConstants.O_CREAT
          | fsConstants.O_EXCL
          | (platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
        0o600,
      );
      createdTemp = true;
      await tempHandle.writeFile(content, "utf8");
      if (platform !== "win32") {
        await tempHandle.chmod(0o600);
      }
      await tempHandle.close();
      tempHandle = null;

      if (_onBeforeCommit) {
        await _onBeforeCommit({
          settingsDir: pinned.settingsDir,
          commandsDir: pinned.commandsDir,
          target: pinned.target,
        });
      }

      if (!await verifyPinnedStateBeforeMutate(pinned, pinnedTarget, expectedFileIdentity, platform)) {
        await unlink(tempPath).catch(() => {});
        createdTemp = false;
        return { changed: false, managed: false };
      }

      await rename(tempPath, pinnedTarget);
      createdTemp = false;
      return { changed: true, managed: true };
    } catch (error) {
      await tempHandle?.close().catch(() => {});
      if (createdTemp) {
        await unlink(tempPath).catch(() => {});
      }
      throw error;
    }
  } finally {
    await pinned.close();
  }
}

export async function installManagedClaudeCommand(
  settingsPath,
  opts,
) {
  const result = await installManagedClaudeCommandWithStatus(settingsPath, opts);
  return result.changed;
}

export async function removeManagedClaudeCommandInDirWithStatus(
  settingsDir,
  {
    fileName,
    markers,
    maxBytes = DEFAULT_COMMAND_MAX_BYTES,
    requireManagedRead = false,
    allowSettingsDirSymlink = false,
    platform = process.platform,
    uid,
    _onBeforeCommit,
  },
) {
  if (!settingsDir || isWindowsUncPath(settingsDir, platform)) {
    return { removed: false, verifiedClean: false, status: "unsafe-dir" };
  }
  const pinned = await openPinnedCommandDir(settingsDir, {
    fileName,
    create: false,
    allowSettingsDirSymlink,
    platform,
    uid,
  });
  if (pinned.status === "missing-dir") {
    return { removed: false, verifiedClean: true, status: "missing-dir" };
  }
  if (pinned.status === "unreadable") {
    if (requireManagedRead) {
      throw pinned.error;
    }
    return { removed: false, verifiedClean: false, status: "unreadable" };
  }
  if (pinned.status === "unsafe-dir") {
    if (pinned.reason === "untrusted-permissions" && platform !== "win32") {
      // On umask-002 systems (e.g. ~/.claude at 0o775), a missing or unmarked
      // command file cannot be left behind — inspect read-only before failing
      // closed so `off` and `uninstall` can still unroute settings.json.
      const inspection = await inspectManagedCommandInUntrustedDir(settingsDir, {
        fileName,
        markers,
        maxBytes,
        allowSettingsDirSymlink,
        platform,
        uid,
      });
      if (inspection.status === "missing-dir" || inspection.status === "missing-file" || inspection.status === "unmanaged") {
        return { removed: false, verifiedClean: true, status: inspection.status };
      }
      if (inspection.status === "unreadable") {
        if (requireManagedRead) {
          throw inspection.error;
        }
        return { removed: false, verifiedClean: false, status: "unreadable" };
      }
    }
    if (pinned.reason === "untrusted-permissions" && requireManagedRead) {
      const untrustedPath = pinned.untrustedDir || pinned.commandsDir || pinned.settingsDir || settingsDir;
      throw createUntrustedDirError("remove", untrustedPath);
    }
    return {
      removed: false,
      verifiedClean: false,
      status: "unsafe-dir",
      ...(pinned.reason ? { reason: pinned.reason, untrustedDir: pinned.untrustedDir } : {}),
    };
  }
  if (pinned.status !== "ok") {
    return { removed: false, verifiedClean: false, status: pinned.status };
  }
  try {
    const pinnedTarget = path.join(pinned.baseDir, fileName);
    const file = await readSmallRegularTextNoFollow(pinnedTarget, maxBytes);
    if (file.status === "missing") {
      return { removed: false, verifiedClean: true, status: "missing-file" };
    }
    if (file.status === "unreadable") {
      if (requireManagedRead) {
        throw file.error;
      }
      return { removed: false, verifiedClean: false, status: "unreadable" };
    }
    if (file.status !== "ok" || !hasAnyMarker(file.content, markers)) {
      return { removed: false, verifiedClean: true, status: "unmanaged" };
    }
    const expectedFileIdentity = { existed: true, dev: file.dev, ino: file.ino };

    if (_onBeforeCommit) {
      await _onBeforeCommit({
        settingsDir: pinned.settingsDir,
        commandsDir: pinned.commandsDir,
        target: pinned.target,
      });
    }

    if (!await verifyPinnedStateBeforeMutate(pinned, pinnedTarget, expectedFileIdentity, platform)) {
      if (requireManagedRead) {
        throw new Error(
          `Refusing to remove managed command from ${pinned.commandsDir}: directory or target changed during removal`,
        );
      }
      return { removed: false, verifiedClean: false, status: "swap-aborted" };
    }

    try {
      await unlink(pinnedTarget);
      return { removed: true, verifiedClean: true, status: "removed" };
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { removed: false, verifiedClean: true, status: "missing-file" };
      }
      throw error;
    }
  } finally {
    await pinned.close();
  }
}

export async function removeManagedClaudeCommandInDir(settingsDir, opts) {
  const result = await removeManagedClaudeCommandInDirWithStatus(settingsDir, opts);
  return result.removed;
}

export async function removeManagedClaudeCommand(
  settingsPath,
  {
    fileName,
    markers,
    maxBytes = DEFAULT_COMMAND_MAX_BYTES,
    requireManagedRead = false,
    home = "",
    env = process.env,
    platform = process.platform,
    uid,
    _onBeforeCommit,
  },
) {
  if (!settingsPath || isWindowsUncPath(settingsPath, platform)) {
    return false;
  }
  const baseDir = claudeCommandBaseDir(settingsPath, { home, env, platform });
  if (!baseDir || isWindowsUncPath(baseDir, platform)) {
    return false;
  }
  return removeManagedClaudeCommandInDir(baseDir, {
    fileName,
    markers,
    maxBytes,
    requireManagedRead,
    allowSettingsDirSymlink: isUserClaudeConfigDir(baseDir, { home, env, platform }),
    platform,
    uid,
    _onBeforeCommit,
  });
}
