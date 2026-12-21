/**
 * Disk-cached Anthropic/OpenAI/Google list prices sourced from models.dev. Each row
 * also keeps the model's context window, image support, and family, which the
 * Codex catalog reads for the OpenAI models its sign-in can use.
 *
 * `lib/demo/list-pricing.mjs` keeps a hardcoded rate table as the offline
 * fallback, but new models (e.g. Claude Opus 5.5, launched after that table was
 * last verified) would otherwise price at an estimated reference rate. This
 * module refreshes those rates from https://models.dev/api.json — which
 * already carries per-model cost, fast-mode, and long-context tiers — and
 * persists them on the shared catalog TTL so the Claude cost engine, status
 * line, and demo pricing all resolve offline after a single networked run.
 *
 * Reads are synchronous (in-memory snapshot, lazy-loaded from disk) because
 * every consumer (statusline, usage meter) runs on hot paths that must never
 * block on the network. Refreshes are explicit and best-effort: `model list`,
 * harness `on` paths, and the OpenCode models.dev refresh all call
 * {@link refreshListPriceCache} without awaiting fresh data.
 */

import { Buffer } from "node:buffer";
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { writeFileAtomicSync } from "../io/atomic-write.mjs";
import { catalogTtlMs, ensureCacheParent, scopedCacheFilePath } from "../fireworks/serverless-catalog-cache.mjs";
import { LABEL_MAX, sanitizeInline } from "../ui/sanitize.mjs";
import { fetchModelsDevApi } from "./models-dev.mjs";

/** Where cached rows claim their rates came from. */
const MODELS_DEV_PRICING_SOURCE = "https://models.dev";

// Freshness shares the serverless catalog TTL (1h, overridable for tests via
// NEXUS_CATALOG_TTL_MS): one knob for every catalog read, so list prices
// go stale — and refresh — on exactly the same cadence.

/**
 * One USD-per-1M rate from a models.dev cost block: `fallback` when absent,
 * NaN when present but not a finite, non-negative number. Never throws.
 */
function rateField(value, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === "string" && value.trim() === "") {
    return Number.NaN;
  }
  const rate = typeof value === "number" || typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(rate) && rate >= 0 ? rate : Number.NaN;
}

/** Longest model label kept from models.dev: a name, not a paragraph. */
/**
 * A models.dev name made safe for a terminal row: control sequences stripped,
 * whitespace (newlines included) folded to single spaces, length capped at
 * the shared label limit.
 * @param {unknown} text
 * @returns {string}
 */
export function cleanListPriceLabel(text) {
  // Anything but a string or number (e.g. an object read from a hand-edited
  // cache file) is no label: converting it could throw on the render path.
  if (typeof text !== "string" && typeof text !== "number") {
    return "";
  }
  return sanitizeInline(String(text), LABEL_MAX);
}

/**
 * models.dev providers whose rows the cache keeps. The status line's price
 * healing keys its once-per-session claims on this list, so adding a provider
 * lets sessions that gave up on its models before try once more.
 */
export const LIST_PRICE_PROVIDERS = Object.freeze(["anthropic", "openai", "google"]);

/**
 * Provider-level derivation rules (documented multipliers, not per-model
 * statics) applied when a models.dev cost block omits a field:
 * - cache reads bill at 0.1x input on every provider;
 * - Anthropic 5m cache writes at 1.25x input, 1h writes at 2x input;
 * - OpenAI has a single automatic cache billed at 1.25x input, so both write
 *   fields carry one rate (mirrors the hardcoded table's convention);
 * - Google's implicit cache has no write charge of its own, so a write always
 *   bills as input, whatever `cache_write` says.
 */
function deriveBaseRow(cost, { provider }) {
  // A missing input or output rate drops the row like an invalid one: 0 would
  // price those tokens as free, a negative would subtract from the spend.
  const input = rateField(cost?.input, Number.NaN);
  const output = rateField(cost?.output, Number.NaN);
  const cacheRead = rateField(cost?.cache_read, input * 0.1);
  const cacheWrite = provider === "google" ? input : rateField(cost?.cache_write, input * 1.25);
  if ([input, output, cacheRead, cacheWrite].some(Number.isNaN) || !(input > 0 || output > 0)) {
    return null;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite5m: cacheWrite,
    cacheWrite1h: provider === "anthropic" ? input * 2 : cacheWrite,
  };
}

function deriveFastRow(cost, { provider }) {
  return deriveBaseRow(cost, { provider });
}

/**
 * Prompt length past which the long-context tier applies when models.dev names
 * the tier without a size: OpenAI tiers at 272K, Google at 200K.
 */
const DEFAULT_LONG_THRESHOLD = { openai: 272_000, google: 200_000 };

const RATE_KEYS = ["input", "output", "cache_read", "cache_write"];

// The cache is read synchronously on the status line, so a runaway download
// must not grow it without bound. Real provider tables are far smaller.
const MAX_ROWS_PER_PROVIDER = 1000;
const MAX_MODEL_KEY_LENGTH = 128;

/** Whether a tier block carries any rate field at all (an empty one is no tier). */
function hasAnyRate(block) {
  return Boolean(block) && typeof block === "object" && RATE_KEYS.some((key) => block[key] != null);
}

/**
 * Long-context tier: an explicit context-tier row wins, the legacy flat field
 * otherwise. Returns null when the cost block names no tier (or an empty one),
 * the tier's rates with its threshold when they read cleanly, and
 * `{ unpriced: true, threshold }` when the tier is there but incomplete or
 * invalid: long prompts then stay unpriced while short ones keep their rate,
 * instead of borrowing the standard rate or pricing output at 0.
 */
function deriveLongTier(cost, { provider }) {
  const tiers = Array.isArray(cost?.tiers) ? cost.tiers : [];
  const contextual = tiers.find((tier) => tier?.tier?.type === "context");
  // A context row may name only the size and leave the rates to the legacy field.
  const block = hasAnyRate(contextual) ? contextual : cost?.context_over_200k;
  const rawSize = contextual?.tier?.size;
  // Only a number or numeric string: Number() on a crafted object can throw.
  const size = typeof rawSize === "number" || typeof rawSize === "string" ? Number(rawSize) : Number.NaN;
  const sized = Number.isFinite(size) && size > 0;
  if (!hasAnyRate(block)) {
    // A context tier with a real size but no rates anywhere still marks long
    // prompts as priced differently: leave them unpriced, not standard-rate.
    return sized ? { unpriced: true, threshold: size } : null;
  }
  const threshold = sized ? size : DEFAULT_LONG_THRESHOLD[provider];
  const row = deriveBaseRow(block, { provider });
  return row ? { ...row, threshold } : { unpriced: true, threshold };
}

function toCachedRow(model, { provider, key }) {
  const base = deriveBaseRow(model?.cost, { provider });
  if (!base) {
    return null;
  }
  const fastCost = model?.experimental?.modes?.fast?.cost;
  const fast = fastCost ? deriveFastRow(fastCost, { provider }) : null;
  const row = {
    // Labels reach the terminal (status line, meter) as one short row cell.
    // The object key is remote text too, so the last fallback is cleaned as well.
    label: cleanListPriceLabel(model?.name) || cleanListPriceLabel(model?.id) || cleanListPriceLabel(key),
    ...base,
    source: MODELS_DEV_PRICING_SOURCE,
  };
  const contextWindow = Number(model?.limit?.context);
  if (Number.isFinite(contextWindow) && contextWindow > 0) {
    row.contextWindow = contextWindow;
  }
  const inputs = model?.modalities?.input;
  if (Array.isArray(inputs)) {
    row.imageInput = inputs.includes("image");
  }
  const family = cleanListPriceLabel(model?.family);
  if (family) {
    row.family = family;
  }
  if (fast) {
    row.fast = fast;
  }
  if (DEFAULT_LONG_THRESHOLD[provider]) {
    const long = deriveLongTier(model?.cost, { provider });
    if (long) {
      row.long = long;
    }
  }
  return row;
}

/**
 * @param {string} raw models.dev api.json body
 * @returns {{ anthropic?: Record<string, object>, openai?: Record<string, object>, google?: Record<string, object> } | null}
 */
export function parseModelsDevListPrices(raw) {
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") {
    return null;
  }
  const rates = {};
  for (const provider of LIST_PRICE_PROVIDERS) {
    const models = doc[provider]?.models;
    if (!models || typeof models !== "object") {
      continue;
    }
    const table = {};
    let kept = 0;
    for (const [id, model] of Object.entries(models)) {
      if (kept >= MAX_ROWS_PER_PROVIDER) {
        break;
      }
      const key = String(id ?? "").toLowerCase().trim();
      if (!key || key.length > MAX_MODEL_KEY_LENGTH) {
        continue;
      }
      // Rates never throw (`rateField` rejects non-numbers), but a name or id
      // that is an object whose string conversion throws would: that row is
      // dropped alone, and a row with a bad rate already returns null.
      let row = null;
      try {
        row = toCachedRow(model, { provider, key });
      } catch {
        row = null;
      }
      if (row) {
        if (!Object.hasOwn(table, key)) {
          kept += 1;
        }
        table[key] = row;
      }
    }
    if (Object.keys(table).length > 0) {
      rates[provider] = table;
    }
  }
  return Object.keys(rates).length > 0 ? rates : null;
}

/** @type {{ anthropic?: Record<string, object>, openai?: Record<string, object>, google?: Record<string, object> } | null} */
let cachedRates = null;
// The models.dev body is memoized for the process, so a second refresh in the
// same process would re-apply the same download and count as a second try.
let lastAppliedBody = "";
// Mirrors the serverless cache: distinguishes "resolved (even null)" from
// "not yet loaded", so an explicit clear can't resurrect disk data.
let ratesResolved = false;

function cacheFile() {
  return scopedCacheFilePath("list-price-cache.json");
}

// Far above any real cache; a larger file is not one this module wrote.
const CACHE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Read the cache file synchronously without ever blocking: a FIFO or other
 * non-regular file at the path, or an oversized one, reads as no cache.
 */
/**
 * Rates read here can be carried into the next write, so only a file this
 * user owns and nobody else can write counts as the cache.
 */
function isPrivateFile(info) {
  if (process.platform === "win32") {
    return true;
  }
  const ownUid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  return info.uid === ownUid && (info.mode & 0o022) === 0;
}

function readCacheText(file) {
  let fd;
  try {
    // No symlinks: a link could point the cache at a file someone else controls.
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > CACHE_MAX_BYTES || !isPrivateFile(info)) {
      return null;
    }
    // Read through a fixed buffer, not to EOF: the file may grow after fstat.
    const buffer = Buffer.alloc(CACHE_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    return length > CACHE_MAX_BYTES ? null : buffer.toString("utf8", 0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/**
 * @returns {{ cachedAt: number, rates: object | null, partial: boolean } | null}
 */
export function readListPriceCache() {
  const raw = readCacheText(cacheFile());
  if (raw == null) {
    return null;
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || !value.rates || typeof value.rates !== "object") {
      return null;
    }
    const cachedAt = Number.isFinite(value.cachedAt) ? value.cachedAt : 0;
    return { cachedAt, rates: value.rates, partial: value.partial === true };
  } catch {
    return null;
  }
}

/** @returns {object | null} In-memory rates, lazy-loading the disk cache once. */
export function getListPriceRates() {
  if (!ratesResolved) {
    cachedRates = readListPriceCache()?.rates ?? null;
    ratesResolved = true;
  }
  return cachedRates;
}

/**
 * Re-read the persisted rates into memory, so a process polling for a
 * background refresh sees rows another process wrote. A missing/unreadable
 * file keeps the in-memory rates untouched. Total: never throws.
 */
export function reloadListPriceRates() {
  const rates = readListPriceCache()?.rates ?? null;
  if (rates) {
    cachedRates = rates;
  }
  ratesResolved = true;
  return cachedRates;
}

/** @param {"anthropic" | "openai" | "google"} provider @returns {Record<string, object>} */
export function cachedListRateTable(provider) {
  return getListPriceRates()?.[provider] ?? {};
}

/**
 * Set the in-memory rates, optionally persisting them for offline processes.
 * Tests use the memory-only form to avoid touching the disk cache.
 */
export function setListPriceCacheRates(rates, { persist = false } = {}) {
  cachedRates = rates;
  ratesResolved = true;
  if (persist && rates) {
    persistListPriceCache(rates);
  }
  return cachedRates;
}

/** Reset the in-memory rates without touching the disk cache. Safe anywhere. */
export function clearListPriceCache() {
  cachedRates = null;
  ratesResolved = true;
  lastAppliedBody = "";
}

/**
 * Reset the in-memory rates AND delete the persisted cache file. Test-only:
 * call under a temp HOME (or the shared NEXUS_CACHE_DIR isolation) so a
 * spec never erases the developer's warmed snapshot.
 */
export function deletePersistedListPriceCache() {
  clearListPriceCache();
  try {
    rmSync(cacheFile(), { force: true });
  } catch {}
}

/** @returns {boolean} Whether the file was written. */
function persistListPriceCache(rates, cachedAt = Date.now(), partial = false) {
  try {
    const file = cacheFile();
    ensureCacheParent(file);
    const doc = partial ? { cachedAt, rates, partial } : { cachedAt, rates };
    const text = JSON.stringify(doc);
    // A file the reader would refuse must not replace a usable one.
    if (Buffer.byteLength(text, "utf8") > CACHE_MAX_BYTES) {
      return false;
    }
    writeFileAtomicSync(file, text, { mode: 0o600 });
    return true;
  } catch {
    // Best-effort — a failed persist must never break pricing lookups.
    return false;
  }
}

/** Whether the persisted list-price cache is fresh enough to skip a refetch. */
export function isListPriceCacheFresh() {
  const cache = readListPriceCache();
  if (!cache?.rates) {
    return false;
  }
  return Date.now() - cache.cachedAt < catalogTtlMs();
}

/**
 * Best-effort refresh of the list-price cache from models.dev. Never throws:
 * failures keep the prior snapshot (or nothing) in place. Skipped entirely
 * under NEXUS_TEST so specs never touch the network.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<boolean>} True when a usable cache exists afterwards.
 */
export async function refreshListPriceCache({ force = false } = {}) {
  if (process.env.NEXUS_TEST === "1") {
    return isListPriceCacheFresh() || getListPriceRates() !== null;
  }
  if (!force && isListPriceCacheFresh()) {
    return true;
  }
  const body = await fetchModelsDevApi();
  if (body && body === lastAppliedBody) {
    return getListPriceRates() !== null;
  }
  const parsed = parseModelsDevListPrices(body);
  if (!parsed) {
    return getListPriceRates() !== null;
  }
  // A body missing a provider keeps that provider's last good table, so a
  // partial download never erases rates the cache already had. The first
  // partial result is saved as stale so the next refresh retries once; a
  // second one in a row is saved fresh, so a provider gone from models.dev
  // costs at most one extra download per TTL instead of one per command.
  // Re-read disk first: another process may have written newer tables.
  // The retry is pending only while the last partial write is still marked
  // stale; once a window has expired, a new partial result starts a new one.
  const previous = readListPriceCache();
  const retryPending = previous?.partial === true && previous.cachedAt === 0;
  const prior = reloadListPriceRates() ?? {};
  const merged = { ...parsed };
  // Partial whenever a provider is missing from the body, whether or not the
  // cache had it, so a provider that comes back is picked up on the retry.
  const partial = LIST_PRICE_PROVIDERS.some((provider) => !parsed[provider]);
  for (const provider of LIST_PRICE_PROVIDERS) {
    if (!merged[provider] && prior[provider] && typeof prior[provider] === "object") {
      merged[provider] = prior[provider];
    }
  }
  setListPriceCacheRates(merged);
  // Only a body that reached disk counts as applied: a failed write retries.
  if (persistListPriceCache(merged, partial && !retryPending ? 0 : Date.now(), partial)) {
    lastAppliedBody = body;
  }
  return true;
}
