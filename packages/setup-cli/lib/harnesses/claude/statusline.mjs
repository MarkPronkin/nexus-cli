/**
 * Claude Code status line: the Fireworks model actually being routed (plus the
 * applied FireRouter routing level when a firerouter slot is active), the last
 * call's generated-token rate, plus a cost computed from Fireworks rates.
 *
 * Claude Code's own `cost.total_cost_usd` prices every call against Anthropic's
 * list, so on a Fireworks gateway it reports a number the user is never billed.
 * The session transcript records the real model id and token usage per API call,
 * so the cost here is recomputed from it with the same engine `claude usage`
 * uses — which prices each call by its own model, and therefore stays correct
 * across a session that switched slots mid-flight.
 */

import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../../cli/path.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";
import { keyExpiresSoon, readMintedKeyState } from "../../keys/mint-api-key.mjs";
import {
  creditKeyFingerprint,
  readActiveCreditIndicator,
  readStoredKeyFingerprint,
} from "../../fireworks/credit-standing.mjs";
import { claudeFireworksKeyFrom, isNexusApiKeyHelper } from "./env-key.mjs";
import {
  appendLatestRouterSuffix,
  lookupModelSpec,
  resolveFireworksModelLabel,
  resolveSpecSlug,
  specShortIdFromModelRef,
} from "../../fireworks/model-specs.mjs";
import { lookupFireworksPricing } from "../../fireworks/pricing.mjs";
import {
  canonicalGoogleModelId,
  canonicalOpenAiModelId,
  dropTrailingQualifier,
  isOpenAiPricedModelId,
  providerListPricing,
  splitCloudLabel,
} from "../../demo/list-pricing.mjs";
import {
  AUTO_MODEL_ID,
  FIREROUTER_MODEL_ID,
  NEXUS_AUTO_MODEL_ID,
  firerouterRouteMembers,
  isAnthropicModelId,
  isAutoModelId,
  isClaudeNativeModel,
  isClosedFirerouterMember,
  isFirerouterModel,
  isFirerouterModelPattern,
  stripContextSuffix,
} from "../../fireworks/model-id.mjs";
import { autoDisplayName, firerouterDisplayName, prettyModelName } from "../../fireworks/models.mjs";
import { stripViaFireworksSuffix } from "../../fireworks/label-suffix.mjs";
import { LOGO_CELLS_STATUS_LINE, besideLogo } from "../../ui/brand-logo.mjs";
import { truecolor } from "../../ui/palette.mjs";
import { terminalTheme } from "../../ui/color.mjs";
import { CLI_COLORS, DATA_COLORS } from "../../ui/tokens.mjs";
import { UNPRICED_TEXT, addUsage } from "./usage/cost.mjs";
import { readUltrafastBadge } from "./ultrafast-badge.mjs";
import {
  formatUsageCost,
  formatUsageCachePct,
} from "./usage/format.mjs";
import {
  claimSessionPriceHealing,
  recordNexusSession,
  maybeSpawnCreditStandingRefresh,
  sessionIdFromTranscript,
  spawnPriceRefresh,
  waitForPricedUsage,
} from "./statusline-refresh.mjs";

/** The helper Claude Code spawns on every status line refresh. */
function statusLineScript() {
  return preferDataDirPath(fileURLToPath(new URL("../../../bin/claude-statusline.mjs", import.meta.url)));
}

/** Substring that identifies a Nexus-managed statusLine command. */
const STATUSLINE_MARKER = "bin/claude-statusline.mjs";

/**
 * Shell command for the `statusLine.command` field.
 *
 * `process.execPath` rather than a bare `node`: Claude Code spawns the status
 * line through a shell whose PATH may not include the Node that runs the CLI
 * (same reason apiKeyHelper embeds it — see keyExportArgv).
 */
export function claudeStatusLineCommand() {
  return `${shellQuote(stableNodeExec(process.execPath))} ${shellQuote(statusLineScript())}`;
}

/**
 * The `statusLine` block Nexus writes into settings.json.
 *
 * No `refreshInterval`: cost and the last call's rate only change when a call
 * completes, and Claude Code already re-runs the command on every assistant
 * message. A timer would re-read the transcript for unchanged numbers.
 */
export function claudeStatusLineSettings() {
  return { type: "command", command: claudeStatusLineCommand() };
}

/**
 * True when `statusLine` is one Nexus wrote (so `on` may replace it and
 * `off` may remove it). A user's own status line matches nothing here and is
 * left alone.
 * @param {unknown} statusLine
 */
export function isFireconnectStatusLine(statusLine) {
  if (!statusLine || typeof statusLine !== "object") {
    return false;
  }
  const command = /** @type {{ command?: unknown }} */ (statusLine).command;
  return typeof command === "string" && command.replaceAll("\\", "/").includes(STATUSLINE_MARKER);
}

/**
 * Add the managed status line, preserving a user's own.
 *
 * A stale Nexus command (absolute helper path from a previous install
 * location) is refreshed: after an upgrade/reinstall the old path no longer
 * exists, so keeping it would silently break the line.
 * @param {Record<string, unknown>} settings
 * @returns {Record<string, unknown>}
 */
export function withClaudeStatusLine(settings) {
  const current = claudeStatusLineSettings();
  if (Object.hasOwn(settings, "statusLine")) {
    if (!isFireconnectStatusLine(settings.statusLine)) {
      return settings;
    }
    if (settings.statusLine.command === current.command) {
      return settings;
    }
  }
  return { ...settings, statusLine: current };
}

/**
 * Remove the managed status line. Returns `{ settings, changed }` like the
 * sibling strip helpers in core.mjs so callers don't diff before and after.
 * @param {Record<string, unknown>} settings
 * @returns {{ settings: Record<string, unknown>, changed: boolean }}
 */
export function stripClaudeStatusLine(settings) {
  if (!isFireconnectStatusLine(settings?.statusLine)) {
    return { settings, changed: false };
  }
  const next = { ...settings };
  delete next.statusLine;
  return { settings: next, changed: true };
}

// Raw ANSI escapes (stdout is a pipe, not a TTY). Every SGR must end with `m`.
const BRAND_HEX = (CLI_COLORS[terminalTheme()] ?? CLI_COLORS.dark).primary;
const COLOR = process.env.NO_COLOR ? null : {
  bold: "\x1b[1m",
  primary: "\x1b[39m",
  secondary: "\x1b[2m\x1b[39m",
  accent: truecolor(BRAND_HEX),
  reset: "\x1b[0m",
};

// Data colors for bar segments and swatches only; text uses COLOR tokens above.
const SERIES_COLORS = Object.freeze([
  DATA_COLORS.teal,
  DATA_COLORS.coral,
  DATA_COLORS.green,
  DATA_COLORS.peach,
  DATA_COLORS.rose,
  DATA_COLORS.deepGreen,
  DATA_COLORS.blush,
  DATA_COLORS.sky,
  DATA_COLORS.amber,
  DATA_COLORS.flare,
].map(truecolor));

/** @param {keyof typeof COLOR} name @param {string} text */
function paint(name, text) {
  return COLOR ? `${COLOR[name]}${text}${COLOR.reset}` : String(text);
}

/** Blend `hex` toward `toward` (both #RRGGBB); amount is 0..1. */
function blendHex(hex, toward, amount) {
  const parse = (value) => Number.parseInt(value.slice(1), 16);
  const [from, to] = [parse(hex), parse(toward)];
  const channel = (shift) => Math.round(
    (((from >> shift) & 255) * (1 - amount)) + (((to >> shift) & 255) * amount),
  );
  return `#${[16, 8, 0].map((shift) => channel(shift).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Rate intensity rises with speed: brand, bold brand, then bold and brighter
 * (lighter on a dark terminal, darker on a light one). The number is always
 * readable; faster responses gain contrast.
 */
const RATE_TIERS = COLOR ? (() => {
  const theme = terminalTheme();
  const bright = blendHex(BRAND_HEX, theme === "light" ? "#000000" : "#FFFFFF", 0.35);
  return [
    { below: 500, sgr: truecolor(BRAND_HEX) },
    { below: 1_000, sgr: `\x1b[1m${truecolor(BRAND_HEX)}` },
    { below: Number.POSITIVE_INFINITY, sgr: `\x1b[1m${truecolor(bright)}` },
  ];
})() : null;

/** Paint a rate with the tier for its speed; plain text without color. */
function rateTier(tps) {
  // Tier on the displayed magnitude, so a 99.6 that reads "100" is not faint.
  const magnitude = tps >= 10 ? Math.round(tps) : tps;
  return RATE_TIERS?.find((entry) => magnitude < entry.below) ?? RATE_TIERS?.at(-1);
}

function paintRate(tps, text) {
  const tier = rateTier(tps);
  return tier ? `${tier.sgr}${text}${COLOR.reset}` : String(text);
}

/**
 * Five full-height cells, each shaded by how much of it is filled. Partial
 * block glyphs left the rest of their cell blank, which read as a gap; shade
 * density keeps the bar continuous and thick.
 */
const RATE_BAR_WIDTH = 5;
const RATE_BAR_MAX = 2_000;
const RATE_SHADES = ["▒", "▓", "█"];

function rateBar(tps) {
  // Square root, not linear: most real rates sit in the hundreds, and a linear
  // scale left them as a sliver. Full still means RATE_BAR_MAX.
  const ratio = Math.min(1, Math.max(0, tps / RATE_BAR_MAX));
  const filled = Math.sqrt(ratio) * RATE_BAR_WIDTH;
  let filledText = "";
  let emptyCount = 0;
  for (let cell = 0; cell < RATE_BAR_WIDTH; cell += 1) {
    const level = Math.min(1, Math.max(0, filled - cell));
    if (level <= 0) {
      emptyCount += 1;
      continue;
    }
    const shade = RATE_SHADES[
      Math.min(RATE_SHADES.length - 1, Math.floor(level * RATE_SHADES.length))
    ];
    filledText += shade;
  }
  const tier = rateTier(tps);
  const empty = "░".repeat(emptyCount);
  return tier
    ? `${tier.sgr}${filledText}${COLOR.reset}${paint("secondary", empty)}`
    : `${filledText}${empty}`;
}

/** A mark in a series hue: bar segment or swatch, never prose. */
function paintSeries(index, mark) {
  if (!COLOR) {
    return String(mark);
  }
  return `${SERIES_COLORS[index % SERIES_COLORS.length]}${mark}${COLOR.reset}`;
}

function sep() {
  return paint("secondary", "·");
}

/** Join non-empty parts with the dim separator. */
function joinParts(parts) {
  return parts.filter(Boolean).join(` ${sep()} `);
}

/**
 * The bar's fill glyph, doubling as the legend swatch so a legend entry reads as
 * a piece of the bar. Heavy horizontal rule (U+2501): unambiguous single-column
 * width in every terminal, unlike the square/circle glyphs legends usually use,
 * which are East-Asian-ambiguous and can render double-wide and misalign.
 */
const BAR_MARK = "━";

// Multiple rightwards arrows: the slot routed this turn to one of several
// models, rather than pinning one directly. Lone glyph so the status line's
// width goes to the model name.
const ROUTED_MODEL_MARK = "⇉";

/**
 * Stacked bar by spend share (not call count). Width only — no in-bar labels.
 * @param {Array<{ label: string, costShare: number }>} models largest first
 * @param {number} width total bar width in cells
 * @returns {string}
 */
function renderModelBar(models, width) {
  if (models.length === 0) {
    return "";
  }
  const gaps = models.length - 1;
  const inkWidth = Math.max(models.length, width - gaps);
  const widths = models.map((m) => Math.max(1, Math.round(m.costShare * inkWidth)));
  const drift = inkWidth - widths.reduce((sum, w) => sum + w, 0);
  if (drift !== 0) {
    widths[0] = Math.max(1, widths[0] + drift);
  }
  return models
    .map((_, index) => paintSeries(index, BAR_MARK.repeat(widths[index])))
    .join(" ");
}

/** Drop trailing parenthetical qualifiers when they fit the legend width. */
function compactModelLabel(label) {
  // A cloud copy ("(Bedrock)") is the row's identity, so it always stays.
  // Peel one qualifier only: labels come from a cache, so no recursion.
  const { base, copy } = splitCloudLabel(label);
  const compact = dropTrailingQualifier(base);
  return copy ? `${compact} (${copy})` : compact;
}

/** True when `modelId` routes across multiple models per user turn (matches `firerouterTagline`). */
function isPerTurnRouterSlot(modelId) {
  if (isAutoModelId(modelId) || isFirerouterModel(modelId)) return true;
  const members = firerouterRouteMembers(modelId);
  return members.length > 1
    || (members.length === 1 && (isAutoModelId(members[0]) || isClosedFirerouterMember(members[0])));
}

/**
 * Human label for the routed model (mirrors picker naming without importing core.mjs).
 * @param {string} modelId
 * @returns {string}
 */
export function claudeStatusLineModelLabel(modelId) {
  const id = String(modelId ?? "").trim();
  if (!id) {
    return "unknown model";
  }
  if (isAutoModelId(id)) {
    return autoDisplayName(id);
  }
  // FireRouter compounds pin their own targets ("firerouter/astra" is the
  // Astra leg, not the bare router), so they read as the compound the
  // canonical display helper already builds. Bare `firerouter` renders as
  // "FireRouter" through that same helper, unchanged.
  if (isFirerouterModelPattern(id)) {
    return firerouterDisplayName(id);
  }
  const live = resolveFireworksModelLabel(id);
  if (live) {
    return stripViaFireworksSuffix(live);
  }
  const spec = lookupModelSpec(id);
  if (spec?.label) {
    return stripViaFireworksSuffix(appendLatestRouterSuffix(id, spec.label));
  }
  const pricing = lookupFireworksPricing(id);
  if (pricing?.label) {
    return stripViaFireworksSuffix(appendLatestRouterSuffix(id, pricing.label));
  }
  if (isAnthropicModelId(id)) {
    const anthropic = providerListPricing({ provider: "anthropic", modelId: id });
    if (anthropic?.label && !anthropic.estimated) {
      return anthropic.label;
    }
  }
  if (isOpenAiPricedModelId(id)) {
    const openai = providerListPricing({ provider: "openai", modelId: id });
    if (openai?.label && !openai.estimated) {
      return openai.label;
    }
  }
  if (canonicalGoogleModelId(id)) {
    const google = providerListPricing({ provider: "google", modelId: id });
    if (google?.label && !google.estimated) {
      return google.label;
    }
  }
  const shortId = specShortIdFromModelRef(id) || id;
  if (!/(?:^|-)[a-z]?\d+p\d+(?:-|$)/.test(shortId)) {
    return shortId;
  }
  const withoutLatest = shortId.replace(/-latest$/, "");
  const region = withoutLatest.endsWith("-us") ? " (US)" : "";
  const base = withoutLatest.replace(/-us$/, "");
  return appendLatestRouterSuffix(id, `${prettyModelName(base)}${region}`);
}

/**
 * The legend row a call's model id belongs to. List-priced spellings
 * (`astra`, `gpt-6`, `firerouter/astra`, `vendor/model[1m]`) name one
 * rate-table row but distinct spec slugs, so without canonicalization one
 * model renders as two legend rows.
 * @param {string} modelId
 * @returns {string}
 */
function legendModelId(modelId) {
  return canonicalOpenAiModelId(modelId)
    ?? canonicalGoogleModelId(modelId)
    ?? resolveSpecSlug(modelId);
}

async function isFile(filePath) {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Fireworks-accurate usage for the session (parent + subagents).
 * @param {string} transcriptPath
 * @param {{ home?: string }} [opts]
 * @returns {Promise<{ cost: number | null, pricedCost: number, pricedCalls: number, estimated: boolean, lastModel: string, tps: number | null, models: Array<{ label: string, share: number, calls: number, cost: number }>, cachePct: string } | null>}
 */
export async function claudeStatusLineUsage(transcriptPath, { home = process.env.HOME ?? "" } = {}) {
  const target = String(transcriptPath ?? "").trim();
  if (!target || !path.isAbsolute(target) || !await isFile(target)) {
    return null;
  }
  const { readClaudeUsage } = await import("./usage/report.mjs");
  const report = await readClaudeUsage({ home, session: target, includeTiming: true });
  const lastModel = report.currentTurnModel ?? report.rows.at(-1)?.model ?? "";
  const lastResponseModel = report.lastResponseModel ?? report.rows.at(-1)?.model ?? lastModel;
  const allRows = [
    ...report.rows,
    ...(report.subagents ?? []).flatMap((subagent) => subagent.rows),
  ];
  if (allRows.length === 0) {
    return isMaskedResponseModel(lastModel) || isMaskedResponseModel(lastResponseModel)
      ? { cost: null, pricedCost: 0, pricedCalls: 0, estimated: false, lastModel, lastResponseModel, tps: null, models: [], cachePct: "—" }
      : null;
  }
  /** @type {Map<string, { calls: number, cost: number | null, input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number }>} */
  const byModel = new Map();
  for (const row of allRows) {
    const sid = legendModelId(row.model);
    if (!sid) continue;
    const entry = byModel.get(sid)
      ?? {
        calls: 0,
        cost: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
      };
    byModel.set(sid, {
      ...entry,
      ...addUsage(entry, row),
      calls: entry.calls + 1,
    });
  }
  const totalCalls = allRows.length || 1;
  const modelTallies = [...byModel.values()];
  const hasUnpriced = modelTallies.some((entry) => entry.cost == null);
  const totalCost = modelTallies.reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
  const models = [...byModel.entries()]
    .sort((a, b) => (
      hasUnpriced
        ? b[1].calls - a[1].calls
        : (b[1].cost ?? 0) - (a[1].cost ?? 0) || b[1].calls - a[1].calls
    ))
    .map(([sid, entry]) => ({
      id: sid,
      label: claudeStatusLineModelLabel(sid),
      costShare: !hasUnpriced && totalCost > 0
        ? entry.cost / totalCost
        : entry.calls / totalCalls,
      share: entry.calls / totalCalls,
      calls: entry.calls,
      cost: entry.cost,
      cachePct: formatUsageCachePct(entry),
    }));
  return {
    cost: report.grandTotals.cost,
    // The priced part of a total that `cost: null` withholds: the line shows
    // the known spend and marks the gap rather than blanking the session.
    pricedCost: allRows.reduce((sum, row) => sum + (row.cost ?? 0), 0),
    pricedCalls: allRows.filter((row) => row.cost != null).length,
    estimated: report.estimated || allRows.some((row) => row.listEstimate === true),
    lastModel,
    lastResponseModel,
    // The parent transcript's own last call: subagent logs carry their own
    // timing, but the line describes what the user just watched complete.
    tps: typeof report.lastCallDecodeTps === "number" ? report.lastCallDecodeTps : null,
    models,
    cachePct: formatUsageCachePct(report.grandTotals),
  };
}

const MODEL_BAR_WIDTH = 16;

/**
 * The session total as status-line text, one of four shapes:
 * - `$0.1234`: every call priced at a published rate;
 * - `~$0.1234`: every call priced, some at a list-rate estimate;
 * - `$0.1234 + n/a` (or `~$…`): some calls priced, the rest have no rate, so
 *   the figure is the known spend and the gap stays visible;
 * - `cost n/a`: no call priced.
 * @param {{ cost: number | null, pricedCost?: number, pricedCalls?: number, estimated?: boolean }} usage
 * @returns {string}
 */
export function formatStatusLineTotal(usage) {
  const tilde = usage.estimated ? "~" : "";
  const bold = COLOR ? COLOR.bold : "";
  if (usage.cost != null) {
    return `${tilde}${bold}${paint("primary", formatUsageCost(usage.cost))}`;
  }
  if (!(usage.pricedCalls > 0)) {
    return paint("secondary", `cost ${UNPRICED_TEXT}`);
  }
  return `${tilde}${bold}${paint("primary", formatUsageCost(usage.pricedCost ?? 0))}${paint("secondary", ` + ${UNPRICED_TEXT}`)}`;
}

/**
 * The last call's generated-token rate as status-line text, or "" when
 * unmeasured.
 *
 * Compact magnitudes at 1k/1M keep the segment a stable width, so a rate
 * crossing 999 -> 1000 does not shift everything after it. One decimal below
 * 10 so a slow model still reads as a rate rather than rounding to 0. Empty
 * (not "0 tok/s") when the transcript had no timing: the line omits figures it
 * cannot measure rather than making one up.
 * @param {number | null | undefined} tps
 * @returns {string}
 */
export function formatTokensPerSecond(tps) {
  if (typeof tps !== "number" || !Number.isFinite(tps) || !(tps > 0)) {
    return "";
  }
  const shown = tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10;
  if (shown >= 1_000_000) {
    return `${(shown / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (shown >= 1_000) {
    return `${(shown / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return shown > 0 ? String(shown) : "";
}

/** "5h", "45m": the time left on a key in its last day. */
function formatTimeLeft(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

/**
 * A warning for the key browser sign-in stored on this machine: in its last
 * day "key expires in 5h · run nexus login", after it "key expired · run nexus
 * login". Claude Code sends that key to Fireworks as is, and Fireworks only
 * says a rejected key is invalid, so this is where users learn what to do.
 * Reads the local sign-in record only (no keychain, no network); storing any
 * other key clears that record. Unlike `nexus status`, it can't check the
 * record's fingerprint against the key in use, because reading that key could
 * prompt the keychain on every turn. So it skips a record with no fingerprint
 * (written before fingerprints existed), which may describe a key this machine
 * no longer uses. "" otherwise, and on any error.
 * @param {string} home
 * @param {number} [now]
 * @returns {Promise<string>}
 */
export async function claudeStatusLineKeyExpiry(home, now = Date.now(), { short = false, minted } = {}) {
  try {
    const record = minted !== undefined ? minted : (home ? await readMintedKeyState(home) : null);
    const expiresAt = record?.keyFingerprint ? record.expiresAt : "";
    if (!expiresAt || !keyExpiresSoon(expiresAt, now)) {
      return "";
    }
    const left = Date.parse(expiresAt) - now;
    const text = left > 0 ? `key expires in ${formatTimeLeft(left)}` : "key expired";
    if (short) return paint("accent", `⚠ ${text}`);
    return `${paint("accent", `⚠ ${text}`)} ${paint("secondary", "· run")} ${paint("primary", "nexus login")}`;
  } catch {
    return "";
  }
}

function readRegularJsonSync(filePath, maxBytes = 64 * 1024) {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Inspect Claude Code's settings + Nexus provider state without reading the
 * secret store, distinguishing Nexus's own `apiKeyHelper` from a user helper.
 */
function claudeHelperAuthStatusSync(home) {
  if (!home) return { nexusHelper: false, customHelper: false };
  const settings = readRegularJsonSync(path.join(home, ".claude", "settings.json"));
  const helper = settings?.apiKeyHelper;
  if (typeof helper !== "string" || !helper.trim()) {
    return { nexusHelper: false, customHelper: false };
  }
  const state = readRegularJsonSync(path.join(home, ".nexus", "claude", "provider-state.json")) ?? {};
  const nexusHelper = isNexusApiKeyHelper(helper, state);
  return { nexusHelper, customHelper: !nexusHelper };
}

function hasStoredKeyRefSync(home) {
  const config = readRegularJsonSync(path.join(home, ".nexus", "config.json"));
  return typeof config?.apiKey === "string" && config.apiKey.trim() !== "";
}

/**
 * Compact credit indicator for the status line: "using credits" when drawing
 * down own-wallet Nexus credits past a plan cap, "⚠ credits used up" when
 * depleted, and "" otherwise.
 * @param {import("../../fireworks/credit-standing.mjs").ActiveCreditIndicator | null | undefined} indicator
 * @returns {string}
 */
export function formatStatusLineCreditIndicator(indicator) {
  if (!indicator) return "";
  if (indicator.standing === "depleted") {
    return COLOR ? `${COLOR.bold}${COLOR.accent}⚠ credits used up${COLOR.reset}` : "⚠ credits used up";
  }
  if (indicator.standing === "available") {
    return paint("accent", "using credits");
  }
  return "";
}

/**
 * Read the cached Nexus credit standing for the status line (0ms network) and
 * trigger a non-blocking detached background refresh when the cache is stale
 * or missing. Never reads the secret store and never throws.
 * @param {string} home
 * @param {number} [now]
 * @param {{ env?: NodeJS.ProcessEnv, minted?: object | null, spawnFn?: typeof import("node:child_process").spawn }} [opts]
 * @returns {Promise<string>}
 */
export async function claudeStatusLineCreditStanding(
  home,
  now = Date.now(),
  { env = process.env, minted, spawnFn } = {},
) {
  try {
    if (!home || env?.NEXUS_CREDIT_STATUS === "0") {
      return "";
    }
    const headerKey = claudeFireworksKeyFrom({ env });
    if (headerKey) {
      // Active session key wins over any browser mint record so rotated or
      // manually overridden keys validate against the key actually in use.
      const expectedFingerprint = creditKeyFingerprint(headerKey);
      const indicator = readActiveCreditIndicator(home, { expectedFingerprint, now, env });
      maybeSpawnCreditStandingRefresh({ home, expectedFingerprint, now, env, spawnFn });
      return formatStatusLineCreditIndicator(indicator);
    }

    const helper = claudeHelperAuthStatusSync(home);
    if (!helper.nexusHelper) {
      // Never attribute the browser/stored account to a user-defined helper
      // or an unconfigured / non-Fireworks Claude session.
      return "";
    }

    const record = minted !== undefined ? minted : await readMintedKeyState(home).catch(() => null);
    if (record?.keyFingerprint) {
      const expectedFingerprint = record.keyFingerprint;
      const indicator = readActiveCreditIndicator(home, { expectedFingerprint, now, env });
      maybeSpawnCreditStandingRefresh({ home, expectedFingerprint, now, env, spawnFn });
      return formatStatusLineCreditIndicator(indicator);
    }

    if (hasStoredKeyRefSync(home)) {
      // Nexus key-helper mode with a pasted key (no browser mint record):
      // validate against the fingerprint confirmed by the detached worker
      // without touching the secret store on the render path.
      const expectedFingerprint = readStoredKeyFingerprint(home);
      const indicator = expectedFingerprint
        ? readActiveCreditIndicator(home, { expectedFingerprint, now, env })
        : null;
      maybeSpawnCreditStandingRefresh({ home, expectedFingerprint, now, env, spawnFn });
      return formatStatusLineCreditIndicator(indicator);
    }

    return "";
  } catch {
    return "";
  }
}

// Claude Code pads the status line by two columns each side, and the logo
// plus its gap takes nine more. Without COLUMNS, assume a common width.
const STATUS_LINE_INSET = 2 + 2 + [...LOGO_CELLS_STATUS_LINE[0]].length + 1;
const DEFAULT_STATUS_LINE_COLUMNS = 100;

/** Columns the status line's rows can use, from the COLUMNS Claude Code passes. */
export function claudeStatusLineWidth(env = process.env) {
  const columns = Number.parseInt(env.COLUMNS ?? "", 10);
  return (Number.isFinite(columns) && columns > 0 ? columns : DEFAULT_STATUS_LINE_COLUMNS) - STATUS_LINE_INSET;
}

// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[[0-9;]*m/g;

function visibleWidth(text) {
  return [...String(text).replace(SGR, "")].length;
}

/**
 * The two rows, fitted to `width`: the Ultra-fast badge and the key-expiry
 * warning lead the first row while they fit, and any credit-standing tag sits
 * at the end of the first row. When row 1 overflows, the key-expiry warning
 * moves to the front of row 2 (shortened to "⚠ key expires in 14h" if row 2
 * would overflow), then the badge drops its percentage, then the credit tag
 * moves to row 2 so it is not cut off on narrow terminals. Claude Code cuts
 * what still doesn't fit with "…".
 * @param {{ badge: { share: string, left: string } | null, keyExpiry: string, shortKeyExpiry: string, creditStanding?: string, usage: string[], legend: string[], width: number }} parts
 * @returns {[string, string]}
 */
export function fitClaudeStatusLineRows({
  badge,
  keyExpiry,
  shortKeyExpiry,
  creditStanding = "",
  usage,
  legend,
  width,
  barDroppable = false,
  totalFallback = "",
}) {
  const fits = (text) => visibleWidth(text) <= width;
  let compact = false;
  let warningBelow = "";
  let creditBelow = "";
  let dropBar = false;
  // usage[0] is the bar (or slot label), usage[1] the session total.
  let total = usage[1];
  const lead = () => [
    claudeStatusLineUltrafastBadge(badge, { compact }),
    warningBelow ? "" : keyExpiry,
    ...(dropBar ? [] : [usage[0]]),
    total,
  ];
  const rows = () => [
    joinParts([...lead(), ...usage.slice(2), creditBelow ? "" : creditStanding]),
    joinParts([warningBelow, creditBelow, ...legend]),
  ];
  if (!fits(rows()[0]) && keyExpiry) {
    warningBelow = keyExpiry;
    if (!fits(rows()[1])) warningBelow = shortKeyExpiry || keyExpiry;
  }
  if (!fits(rows()[0]) && badge) compact = true;
  if (!fits(rows()[0]) && creditStanding) creditBelow = creditStanding;
  // Last resort: the legend row carries the same per-model breakdown, so the
  // bar goes before the total can be clipped (a clipped `+ n/a` would leave a
  // partial figure reading as the whole bill).
  if (!fits(rows()[0]) && barDroppable) dropBar = true;
  // A partial total (`$X + n/a`) is shown only if all of it is visible: when
  // the row up to and including it still overflows (a badge, a key warning),
  // it gives way to the shorter `cost n/a` rather than lose its gap marker.
  if (totalFallback && !fits(joinParts(lead()))) total = totalFallback;
  return rows();
}

/**
 * "ϟ Ultra-fast 100%, 5h 00m left": the boost's name in orange, the share of
 * its window left in bold, then the time left. "" when no boost is on.
 * @param {{ share: string, left: string } | null} badge
 */
export function claudeStatusLineUltrafastBadge(badge, { compact = false } = {}) {
  if (!badge) return "";
  const name = COLOR ? `${COLOR.bold}${truecolor("#F2A866")}ϟ Ultra-fast\x1b[0m` : "ϟ Ultra-fast";
  const share = badge.share && !compact ? `${COLOR ? COLOR.bold : ""}${paint("primary", badge.share)}${COLOR ? "\x1b[0m" : ""}, ` : "";
  return `${name} ${share}${paint("primary", `${badge.left} left`)}`;
}

/** True when `NEXUS_BLIND=1` (or `true`/`yes`) requests client-side blind status line rendering. */
function isBlindStatusLineEnv(env = process.env) {
  const raw = String(env?.NEXUS_BLIND ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** True when a transcript response model was masked by the router (`auto` / `nexus/auto` / `firerouter`). */
export function isMaskedResponseModel(modelId) {
  const bare = stripContextSuffix(String(modelId ?? "").trim()).toLowerCase();
  return bare === AUTO_MODEL_ID || bare === NEXUS_AUTO_MODEL_ID || bare === FIREROUTER_MODEL_ID;
}

/** True when the session's transcript responses are server-masked for blind evaluation. */
function isServerMaskedBlindUsage(usage) {
  if (!usage) return false;
  const lastModel = String(usage.lastModel ?? "").trim();
  if (lastModel && lastModel !== "?") {
    return isMaskedResponseModel(lastModel);
  }
  const lastResponseModel = String(usage.lastResponseModel ?? "").trim();
  if (lastResponseModel && lastResponseModel !== "?") {
    return isMaskedResponseModel(lastResponseModel);
  }
  return Array.isArray(usage.models)
    && usage.models.length > 0
    && usage.models.every((m) => isMaskedResponseModel(m.id));
}

async function renderBlindStatusLine({ home, env }) {
  const now = Date.now();
  const statusHome = home || env.USERPROFILE || "";
  const minted = home ? await readMintedKeyState(home).catch(() => null) : null;
  const keyExpiry = await claudeStatusLineKeyExpiry(home, now, { minted });
  const creditStanding = await claudeStatusLineCreditStanding(statusHome, now, { env, minted });
  return withStatusLineLogo([
    joinParts([keyExpiry, paint("secondary", "Nexus (blind)"), creditStanding]),
  ]).join("\n");
}

/**
 * Build the two-row status line from Claude Code's stdin payload.
 * @param {{
 *   model?: { id?: string, display_name?: string },
 *   transcript_path?: string,
 * }} input
 * @param {{ home?: string }} [opts]
 * @returns {Promise<string>}
 */
export async function renderClaudeStatusLine(input = {}, { home = process.env.HOME ?? "", env = process.env } = {}) {
  // This line only runs while routing is on; `usage --nexus-only` reads the record.
  recordNexusSession({ home: home || env.USERPROFILE || "", transcriptPath: input.transcript_path ?? "", env });
  if (isBlindStatusLineEnv(env)) {
    return await renderBlindStatusLine({ home, env });
  }
  const slotModelId = input.model?.id ?? "";
  const slotLabel = isClaudeNativeModel(slotModelId)
    ? (input.model?.display_name || "Claude default")
    : claudeStatusLineModelLabel(slotModelId);

  let usage = null;
  try {
    usage = await claudeStatusLineUsage(input.transcript_path ?? "", { home });
  } catch {
    usage = null;
  }
  if (isServerMaskedBlindUsage(usage)) {
    return await renderBlindStatusLine({ home, env });
  }
  if (claimSessionPriceHealing({ home, transcriptPath: input.transcript_path ?? "", usage })) {
    // An unpriced model is in this session: warm the caches in a detached
    // runner and poll for the missing rates within a tight bound, so the line
    // prints dollars when the refresh is quick and never stalls when it is
    // not. Past the bound the runner keeps healing unfollowed and the next
    // turn is priced; the marker bounds the wait to one turn per session.
    // Healing must never break the render: any failure keeps stale usage.
    // (The claimed marker still bounds attempts to one per session.)
    try {
      const child = spawnPriceRefresh({
        home,
        sessionId: sessionIdFromTranscript(input.transcript_path ?? ""),
        env,
      });
    if (child) {
      // A failed heal resolves to null; keep the stale usage so the line
      // degrades to `cost n/a` instead of blanking.
      const healed = await waitForPricedUsage({
        readUsage: () => claudeStatusLineUsage(input.transcript_path ?? "", { home }),
        child,
      });
      if (healed != null) {
        usage = healed;
      }
    }
    } catch {
      // Keep stale usage; the next turn retries via a fresh marker.
    }
  }

  const multi = (usage?.models.length ?? 0) > 1;

  const bar = usage?.models.length
    ? renderModelBar(usage.models, MODEL_BAR_WIDTH)
    : "";
  const rawLabels = usage?.models.map((m) => m.label) ?? [];
  const compact = rawLabels.map(compactModelLabel);
  const labelCounts = new Map();
  for (const label of compact) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  const labels = compact.map((label, index) => (
    labelCounts.get(label) > 1 ? String(rawLabels[index]) : label
  ));

  const lastModel = usage?.lastModel?.trim() ?? "";
  const lastId = lastModel && lastModel !== "?"
    ? legendModelId(lastModel)
    : "";
  const isRouter = isPerTurnRouterSlot(slotModelId);
  const currentIndex = lastId && isRouter
    ? usage.models.findIndex((m) => m.id === lastId)
    : -1;
  // An unbilled latest call (zero usage so far) has no legend row yet: name it
  // from its own id, keeping the qualifier only if the compacted name would
  // collide with a billed legend row.
  const ownLabel = lastId ? claudeStatusLineModelLabel(lastId) : "";
  const routedLabel = currentIndex >= 0
    ? labels[currentIndex]
    : ownLabel && labels.includes(compactModelLabel(ownLabel)) ? ownLabel : compactModelLabel(ownLabel);
  const routedModel = bar && isRouter && routedLabel && (multi || currentIndex === -1)
    ? `${paint("accent", ROUTED_MODEL_MARK)} ${paint("primary", routedLabel)}`
    : "";
  const rate = formatTokensPerSecond(usage?.tps);
  // Gauge, then value: the bar shows relative speed at a glance, the number
  // supplies the measurement, and both gain contrast as the rate rises.
  const tps = rate
    ? `${rateBar(usage.tps)} ${paintRate(usage.tps, rate)} ${paint("primary", "TPS")}`
    : "";
  const now = Date.now();
  // HOME, or USERPROFILE where HOME isn't set (Windows), as the mod writes it.
  const statusHome = home || env.USERPROFILE || "";
  const minted = home ? await readMintedKeyState(home).catch(() => null) : null;
  const keyExpiry = await claudeStatusLineKeyExpiry(home, now, { minted });
  const shortKeyExpiry = keyExpiry ? await claudeStatusLineKeyExpiry(home, now, { short: true, minted }) : "";
  const creditStanding = await claudeStatusLineCreditStanding(statusHome, now, { env, minted });
  const usageParts = [
    bar || paint("secondary", slotLabel),
    usage && formatStatusLineTotal(usage),
    tps,
    routedModel,
  ];

  const legend = usage?.models.map((m, index) => {
    const label = labels[index];
    const cache = m.cachePct && m.cachePct !== "—" ? ` ${m.cachePct} cache` : "";
    const text = multi
      ? `${label} ${formatUsageCost(m.cost)}${cache}`
      : `${label}${cache}`;
    return `${paintSeries(index, BAR_MARK)} ${paint("primary", text)}`;
  }) ?? [];
  // The badge (while the account's Ultra-fast boost is on, recorded by the
  // banner mod) and the key-expiry warning lead, fitted to the terminal.
  const [line1, line2] = fitClaudeStatusLineRows({
    badge: await readUltrafastBadge(statusHome, now),
    keyExpiry,
    shortKeyExpiry,
    creditStanding,
    usage: usageParts,
    legend,
    width: claudeStatusLineWidth(env),
    barDroppable: Boolean(bar),
    totalFallback: usage && usage.cost == null && usage.pricedCalls > 0
      ? paint("secondary", `cost ${UNPRICED_TEXT}`)
      : "",
  });

  return withStatusLineLogo([line1, line2].filter(Boolean)).join("\n");
}

/**
 * Prefix the status line's two rows with the Fireworks symbol: two rows of
 * Braille cell art in the logo gradient, so the line keeps its height. It uses
 * the status-line mark (smaller, with an empty bottom dot row) because users
 * see it all the time.
 *
 * Claude Code strips inline-image escapes from status lines, so cell art is the
 * only way to draw the mark here. Skipped without color (bare dots read as
 * noise).
 * @param {string[]} lines
 * @returns {string[]}
 */
function withStatusLineLogo(lines) {
  if (!COLOR) {
    return lines;
  }
  return besideLogo(lines, { gap: " ", cells: LOGO_CELLS_STATUS_LINE });
}
