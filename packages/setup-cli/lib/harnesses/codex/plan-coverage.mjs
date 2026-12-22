/**
 * Which GPT models the Codex sign-in serves, from Codex's own
 * `$CODEX_HOME/models_cache.json`: the list Codex fetched from OpenAI for the
 * signed-in account. A model missing from it is refused by the sign-in, so a
 * turn on it through Nexus is billed by Fireworks.
 *
 * Codex stops refreshing that file once `model_catalog_json` is set, so it
 * reflects the account as of the last fetch before `nexus codex on`; a plan or
 * sign-in change shows up after `off` and `on`.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { compareVersions } from "../../system/release-notes.mjs";
import { codexDebug, codexVersionCore, codexVersionFull } from "./stock-models.mjs";

/** @typedef {{ slugs: Set<string>, clientVersion: string }} CodexPlanCoverage */

// Codex writes about half a megabyte; anything far larger is not its list.
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * The file's text, read without following a symlink, blocking on a FIFO, or
 * reading past MAX_BYTES. Throws on anything that isn't a small regular file.
 * @param {string} file
 */
function readSmallRegularFile(file) {
  if (process.platform === "win32") {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
  }
  const fd = openSync(file, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
    if (info.size > MAX_BYTES) throw Object.assign(new Error("too large"), { code: "EFBIG" });
    const chunks = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_BYTES + 1 - length));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      length += read;
      if (length > MAX_BYTES) throw Object.assign(new Error("too large"), { code: "EFBIG" });
    }
    return Buffer.concat(chunks, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} codexDir the directory holding the Codex config being edited
 * @returns {CodexPlanCoverage | null} null when there is no usable list
 */
export function readCodexPlanCoverage(codexDir) {
  if (!codexDir) return null;
  let text;
  try {
    text = readSmallRegularFile(path.join(codexDir, "models_cache.json"));
  } catch (error) {
    if (error?.code !== "ENOENT") codexDebug(`codex plan coverage: models_cache.json unreadable (${error?.code ?? "error"}); no GPT billing note`);
    return null;
  }
  try {
    const doc = JSON.parse(text);
    const slugs = new Set((Array.isArray(doc?.models) ? doc.models : [])
      .map((row) => row?.slug)
      .filter((slug) => typeof slug === "string" && slug));
    if (!slugs.size) {
      codexDebug("codex plan coverage: models_cache.json lists no models; no GPT billing note");
      return null;
    }
    return { slugs, clientVersion: codexVersionFull(doc?.client_version) };
  } catch {
    codexDebug("codex plan coverage: models_cache.json is not valid JSON; no GPT billing note");
    return null;
  }
}

/**
 * "covered", "uncovered", or "unknown". A model missing from a list fetched by
 * an older Codex than the bundled list came from may just be newer than the
 * fetch, so it is unknown rather than uncovered. Versions with one x.y.z but
 * different prerelease tags count as different builds, so also unknown.
 * @param {string} slug
 * @param {CodexPlanCoverage | null | undefined} coverage
 * @param {string} stockVersion the Codex version the bundled list came from
 */
export function codexPlanCoverageOf(slug, coverage, stockVersion) {
  if (!coverage) return "unknown";
  if (coverage.slugs.has(slug)) return "covered";
  const stock = codexVersionFull(stockVersion);
  const client = codexVersionFull(coverage.clientVersion);
  const stockCore = codexVersionCore(stock);
  const clientCore = codexVersionCore(client);
  if (!stockCore || !clientCore) return "unknown";
  const order = compareVersions(clientCore, stockCore);
  return order > 0 || (order === 0 && client === stock) ? "uncovered" : "unknown";
}
