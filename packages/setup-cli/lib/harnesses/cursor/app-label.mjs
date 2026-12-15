import { hasFootprint } from "../../io/footprint.mjs";
import os from "node:os";
import path from "node:path";

/**
 * Grok Build is a Cursor build: `Grok Build.app` runs the same `Cursor`
 * executable, keeps the same `Cursor` user-data folder (state.vscdb) and the
 * same "Cursor Safe Storage" keychain item. `nexus cursor` therefore routes it
 * unchanged; only the name the user sees differs.
 */
export const GROK_BUILD_LABEL = "Grok Build";
const CURSOR_LABEL = "Cursor";

/**
 * Every name this app ships under, in display order. The single source for
 * install detection, the running-app guard and the AppImage match, so a new
 * name (an Insiders or Nightly build) can't reach one without the others.
 */
export const CURSOR_APP_BUNDLES = Object.freeze([CURSOR_LABEL, GROK_BUILD_LABEL]);

/**
 * macOS `pgrep -f` ERE for the main process of these bundles.
 * @param {readonly string[]} [names]
 * @returns {string}
 */
export function cursorBundlePattern(names = CURSOR_APP_BUNDLES) {
  return `(${names.join("|")})\\.app/Contents/MacOS/Cursor`;
}

/**
 * AppImage file names for these bundles, any case, with a space in a name
 * also matching `-`, `_` or nothing (`Grok Build`, `grok-build`, `GrokBuild`).
 * @param {readonly string[]} [names]
 * @returns {RegExp}
 */
export function cursorAppImagePattern(names = CURSOR_APP_BUNDLES) {
  const alternatives = names.map((name) => name.toLowerCase().split(" ").join("[-_ ]?"));
  return new RegExp(`^(${alternatives.join("|")}).*\\.appimage$`, "i");
}

/** The account's real home from the user database, not `$HOME` (which tests point at a temp dir). */
function accountHome() {
  try {
    return os.userInfo().homedir || "";
  } catch {
    return "";
  }
}

/**
 * The name to show for the app `nexus cursor` drives: "Grok Build" when that is
 * the only one of the two installed on macOS, else "Cursor". A few local
 * stat/readdir calls that never throw, so it is safe on any hot path. As in
 * install detection, an empty leftover folder isn't an install.
 *
 * The machine-wide `/Applications` only counts when `home` is the account's
 * real home: a run against a temp or `--home` sandbox sees just that sandbox's
 * `Applications`, so specs never read the host's installs.
 * @param {{ platform?: string, home?: string, root?: string }} [opts]
 *   `root` overrides the machine-wide root (tests); it always counts when given.
 * @returns {string}
 */
export function cursorAppLabel({ platform = os.platform(), home = os.homedir(), root } = {}) {
  if (platform !== "darwin") {
    return CURSOR_LABEL;
  }
  try {
    const dirs = [path.join(home || "", "Applications")];
    const systemRoot = root ?? (home && path.resolve(home) === path.resolve(accountHome() || "/nonexistent") ? "/" : "");
    if (systemRoot) {
      dirs.unshift(path.join(systemRoot, "Applications"));
    }
    const has = (name) => dirs.some((dir) => hasFootprint(path.join(dir, `${name}.app`)));
    return has(GROK_BUILD_LABEL) && !has(CURSOR_LABEL) ? GROK_BUILD_LABEL : CURSOR_LABEL;
  } catch {
    return CURSOR_LABEL;
  }
}
