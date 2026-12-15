import process from "node:process";

/**
 * The CLI's single color policy (ui, term, usage, spinners): honors NO_COLOR,
 * FORCE_COLOR, TERM=dumb, and TTY, per no-color.org. `NO_COLOR=""` still
 * allows color (legacy interactive flows relied on this).
 * @param {{ isTTY?: boolean }} [stream]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function colorsEnabled(stream = process.stdout, env = process.env) {
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") {
    return true;
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM === "dumb") {
    return false;
  }
  return Boolean(stream && stream.isTTY);
}

/**
 * Dark unless `NEXUS_THEME=light`, or `COLORFGBG` reports a light background
 * (bg 7 or 15) and `NEXUS_THEME` doesn't force dark.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {"dark" | "light"}
 */
export function terminalTheme(env = process.env) {
  const forced = String(env.NEXUS_THEME ?? "").trim().toLowerCase();
  if (forced === "light" || forced === "dark") {
    return forced;
  }
  const background = String(env.COLORFGBG ?? "").split(";").at(-1);
  return background === "7" || background === "15" ? "light" : "dark";
}

/**
 * False for macOS Terminal.app unless COLORTERM advertises truecolor: without
 * it, `38;2;R;G;B` is read as separate SGR codes, so a channel of 100-107
 * turns on a bright background that `39` never resets. Callers fall back to
 * the nearest 256-color index.
 *
 * No npm deps, so CI helpers that load `ui` (via model-list) work without
 * `npm ci`.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function truecolorSupported(env = process.env) {
  const colorterm = String(env.COLORTERM ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return true;
  }
  return env.TERM_PROGRAM !== "Apple_Terminal";
}
