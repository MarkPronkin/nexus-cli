/**
 * Strip terminal escapes and control characters from untrusted text before
 * writing it to a TTY (session titles, prompts, model ids, etc.).
 */

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * True when `text` contains any ASCII or C1 control character (including
 * escapes, tabs, and line breaks).
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasControlChars(text) {
  return typeof text === "string" && CONTROL_CHARS_RE.test(text);
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function sanitize(text) {
  return String(text ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

/** Longest model label kept from untrusted caches; bounds later label work. */
export const LABEL_MAX = 120;

/**
 * `sanitize` for single-line slots (labels, legends): also collapses every
 * whitespace run, newlines and tabs included, to one space. `maxLength`
 * (optional) truncates the cleaned text so untrusted labels stay bounded.
 * @param {unknown} text
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeInline(text, maxLength = Infinity) {
  const clean = sanitize(text).replace(/\s+/g, " ").trim();
  return clean.length > maxLength ? clean.slice(0, maxLength).trimEnd() : clean;
}

/**
 * Strip terminal escapes and replace any remaining control characters
 * (including tabs and line breaks) so untrusted text stays on one TTY line.
 * @param {unknown} text
 * @param {string} [replacement]
 * @returns {string}
 */
export function sanitizeSingleLine(text, replacement = "?") {
  return sanitize(text).replace(CONTROL_CHARS_GLOBAL_RE, replacement);
}
