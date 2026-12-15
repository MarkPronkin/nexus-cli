/**
 * Strip terminal escapes and control characters from untrusted text before
 * writing it to a TTY (session titles, prompts, model ids, etc.).
 */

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
