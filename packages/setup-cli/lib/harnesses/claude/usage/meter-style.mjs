/**
 * Colour codes and text measurement for the live cost meter.
 *
 * The SGR values are module-level `let`s because colour is decided per run:
 * `runUsageMeter` checks the stream's TTY-ness, `--plain`, and NO_COLOR, then
 * calls `applyMeterStyle` once. Importers see the result through ES module
 * live bindings, so renderers interpolate `GOLD` directly. The values are
 * empty until `applyMeterStyle` runs; tests that render a Dashboard directly
 * call it themselves.
 */

import { METER } from "../../../ui/palette.mjs";

export let COLOR = false;
export let sgr = (_c) => "";
/** Reset. */
export let R = "";
/** Bold. */
export let B = "";
/** Dim. */
export let D = "";
export let ACCENT = "";
export let GOLD = "";
export let GHOST = "";
export let GREEN = "";
export let RED = "";
/** Per-model colour cycle, indexed by first-seen order. */
export const PALETTE = METER.modelPalette;

/** @param {boolean} enabled */
export function applyMeterStyle(enabled) {
  COLOR = enabled;
  sgr = (c) => (COLOR ? `\x1b[${c}m` : "");
  R = sgr(0);
  B = sgr("1");
  D = sgr("2");
  ACCENT = COLOR ? METER.accent : "";
  GOLD = COLOR ? METER.gold : "";
  GHOST = COLOR ? METER.ghost : "";
  GREEN = COLOR ? METER.green : "";
  RED = COLOR ? METER.red : "";
}

/** Spinner frames, indexed by poll tick. */
export const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export const [H, V, TL, TR, BL, BR] = ["─", "│", "╭", "╮", "╰", "╯"];

/** Printable width, ignoring SGR escapes. */
export function vislen(s) {
  let out = 0;
  for (let i = 0; i < s.length;) {
    if (s[i] === "\x1b") {
      const j = s.indexOf("m", i);
      i = j === -1 ? i + 1 : j + 1;
    } else {
      out += 1;
      i += 1;
    }
  }
  return out;
}

/** Trim a plain-text line to width, so a narrow pane can't break the frame. */
export const clip = (t, w) => (t.length <= w ? t : `${t.slice(0, Math.max(0, w - 1))}…`);

/**
 * Trim a line that contains colour escapes to `w` printable columns.
 *
 * `clip` counts escape bytes as visible, so on a coloured line it cuts too
 * early and can slice an escape in half. This copies escapes through without
 * spending width, then resets so the colour can't bleed into the next line.
 */
export function clipAnsi(s, w) {
  let out = "";
  let seen = 0;
  for (let i = 0; i < s.length;) {
    if (s[i] === "\x1b") {
      const j = s.indexOf("m", i);
      const end = j === -1 ? s.length : j + 1;
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (seen >= w) return `${out}${R}`;
    out += s[i];
    seen += 1;
    i += 1;
  }
  return out;
}
