import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fullFireworksResourceId } from "../../fireworks/model-id.mjs";
import { readSmallRegularFile } from "../../harness/owned-asset-dir.mjs";
import { PI_SCOPES, currentDirOrNull, piPackageDirForBinary, resolvedPiBinary } from "./pi-version.mjs";

/**
 * Pi's bundled catalogs are tens of KB. Read only regular files up to this
 * size, so a replaced or oversized file can't stall `nexus pi on` or fill memory.
 */
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

function readCatalogText(filePath) {
  return readSmallRegularFile(filePath, MAX_CATALOG_BYTES)?.toString("utf8") ?? "";
}

function readJson(filePath) {
  try {
    return JSON.parse(readCatalogText(filePath));
  } catch {
    return null;
  }
}

function overlayIds(settingsPath) {
  const bytes = readSmallRegularFile(path.join(path.dirname(settingsPath), "models-store.json"));
  if (!bytes) return [];
  try {
    const models = JSON.parse(bytes.toString("utf8"))?.fireworks?.models;
    return Array.isArray(models)
      ? models.map((model) => model?.id).filter((id) => typeof id === "string" && id.trim())
      : [];
  } catch {
    return [];
  }
}

/**
 * The pi-coding-agent package directory behind the `pi` that would run.
 * Falls back to an unverified read of that same binary's package when its
 * entrypoint can't be verified; never looks past the winner.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ cwd?: string, home?: string, root?: string }} [options] Working directory for PATH resolution and
 *   the project-local check (default: the process's), the home whose fallback dirs and trust rules apply
 *   (default: `env.HOME`), and the filesystem root for system fallback dirs (default: `/`).
 */
export function piPackageDir(env, { cwd, home, root } = {}) {
  // Read lazily: process.cwd() throws when the working directory was removed,
  // and without one the project-local checks can't run, so there is no Pi.
  cwd ??= currentDirOrNull();
  if (cwd === null) return null;
  home ||= env.HOME || os.homedir();
  const bin = resolvedPiBinary({ env, cwd, home, root });
  if (!bin) return null;
  return piPackageDirForBinary(bin, process.platform, { verifyEntrypoint: true, cwd, env, home, root })
    ?? piPackageDirForBinary(bin, process.platform, { cwd, env, home, root });
}

/** Fireworks ids in the catalog bundled with the installed pi-ai (nested or hoisted). */
function bundledIds(packageDir) {
  const roots = [path.join(packageDir, "node_modules"), path.dirname(path.dirname(packageDir))];
  for (const root of roots) {
    for (const scope of PI_SCOPES) {
      const dist = path.join(root, scope, "pi-ai", "dist");
      const data = readJson(path.join(dist, "providers", "data", "fireworks.json"));
      if (data) {
        return Object.values(data).flatMap((byId) => Object.keys(byId ?? {}))
          .map((key) => key.replace(/^chat:/, ""));
      }
      const generated = readCatalogText(path.join(dist, "models.generated.js"));
      if (generated) {
        return [...generated.matchAll(/"(accounts\/fireworks\/[^"]+)"/g)]
          .map((match) => match[1]);
      }
    }
  }
  return null;
}

/**
 * Fireworks model ids the installed Pi already knows: its bundled catalog plus
 * the pi.dev overlay it caches in `models-store.json`. Null when the install
 * can't be read (or in tests), so callers fall back to rows only Nexus can
 * provide. Filesystem reads only.
 * @param {{ settingsPath: string, env?: NodeJS.ProcessEnv, cwd?: string, home?: string, root?: string }} args
 * @returns {Set<string> | null}
 */
export function piKnownFireworksModelIds({ settingsPath, env = process.env, cwd, home, root }) {
  if (env.NEXUS_TEST) return null;
  try {
    const packageDir = piPackageDir(env, { cwd, home, root });
    const bundled = packageDir ? bundledIds(packageDir) : null;
    if (!bundled) return null;
    return new Set([...bundled, ...overlayIds(settingsPath)].map(fullFireworksResourceId));
  } catch {
    return null;
  }
}
