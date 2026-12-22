import { boostsModel } from "./frames.mjs";
import { isMissingApiCallError } from "./session.mjs";

export const DEFAULT_FEEDBACK_COOLDOWN_MINUTES = 60;
export const MIN_FEEDBACK_COOLDOWN_MINUTES = 1;
export const MAX_FEEDBACK_COOLDOWN_MINUTES = 1440;
export const DEFAULT_FEEDBACK_MIN_TURNS = 2;
export const DEFAULT_FEEDBACK_MAX_TURNS = 5;
export const DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW = 4;
export const DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK = 3;
export const DEFAULT_RATE_TIP_WINDOW_START_HOUR = 9;
export const DEFAULT_RATE_TIP_WINDOW_END_HOUR = 18;
export const DEFAULT_RATE_TIP_MIN_TURNS = 1;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const FEEDBACK_CONFIG_FILE = ".nexus/config.json";
export const FEEDBACK_STATE_FILE = ".nexus/claude/feedback-state.json";
export const FEEDBACK_STATE_LOCK_FILE = ".nexus/claude/feedback-state.json.lock";
export const FEEDBACK_STATE_LOCK_STALE_MS = 10_000;
export const FEEDBACK_STATE_LOCK_WAIT_MS = 1_500;
export const FEEDBACK_STATE_LOCK_RETRY_MS = 25;
export const FEEDBACK_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const FEEDBACK_MAX_RETAINED_SESSIONS = 200;
export const FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS = 7;
export const FEEDBACK_RATED_FLASH_MS = 3_500;
export const FEEDBACK_ERROR_FLASH_MS = 4_500;
export const FEEDBACK_SUBMIT_TIMEOUT_MS = 5_000;
export const FEEDBACK_RENDER_CLOCK_TIMEOUT_MS = 100;
export const FEEDBACK_WATCH_INTERVAL_MS = 1_500;
export const FEEDBACK_WATCH_MAX_MS = 10 * 60_000;
export const RATE_COMMAND_MARKER = "<!-- nexus-managed: rate-command -->";
const RATE_HOOK_MARKER = "bin/claude-rate-hook.mjs";
const RATE_COMMAND_MAX_BYTES = 16 * 1024;
const EXTERNAL_RATE_HOOK_RE = /(?:^|[/\\'"\s])(?:claude-)?rate(?:-reason)?-hook\.m?js(?=$|['"\s])/i;
export const MAX_FEEDBACK_CONFIG_BYTES = 512 * 1024;
const MAX_FEEDBACK_FILE_BYTES = 128 * 1024;
const MAX_LOCK_FILE_BYTES = 1024;
const LOCK_FUTURE_SKEW_MS = 60_000;
const MAX_RATING_HISTORY_MS = MAX_FEEDBACK_COOLDOWN_MINUTES * 60_000;
const CLOCK_SKEW_RESET_MS = 24 * 60 * 60 * 1000;
const FIREWORKS_GATEWAY_URL = "https://api.fireworks.ai";
const FIREWORKS_GATEWAY_HOST = "api.fireworks.ai";
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const FEEDBACK_BANNER_HEADLINE =
  "✦ How did this Auto session feel?";
export const FEEDBACK_RATE_TIP_HEADLINE =
  "✦ Tip: Rate Nexus Auto anytime with /rate good|bad";
export const FEEDBACK_RATE_TIP_COMPACT =
  "✦ Tip: /rate good|bad";
export const FEEDBACK_PROMPT_HINT = "/rate good|bad";

export function formatFeedbackRatedNotice(grade) {
  const label = grade === "good" || grade === "bad" ? `Rated ${grade}` : "Rating recorded";
  return `✓ ${label}. Thank you for your feedback ($0 tokens)`;
}

export function formatFeedbackSubmitError(result, { allowRateCommand = true } = {}) {
  if (result?.reason === "missing-key") {
    return "Could not record rating: no Fireworks API key found. Run nexus login.";
  }
  if (result?.reason === "rejected") {
    return "Could not record rating: Fireworks API key was rejected. Run nexus login.";
  }
  if (result?.reason === "forbidden") {
    return "Session ratings are not enabled for this account.";
  }
  if (result?.reason === "invalid-gateway") {
    return "Could not send rating: invalid Fireworks gateway URL.";
  }
  return allowRateCommand
    ? "Could not send rating right now. Run /rate good|bad to retry."
    : "Could not send rating right now. Please try again later.";
}

export function showsFeedbackPrompt(entrypoint) {
  const value = typeof entrypoint === "string" ? entrypoint.trim().toLowerCase() : "";
  return value === "" || value === "cli" || value === "claude-desktop" || value === "claude-vscode";
}

export function normalizeFeedbackGatewayUrl(rawUrl, { allowLoopback = false } = {}) {
  const candidate = typeof rawUrl === "string" && rawUrl.trim()
    ? rawUrl.trim()
    : FIREWORKS_GATEWAY_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    const host = parsed.hostname.toLowerCase();
    const isFireworksHttps = parsed.protocol === "https:"
      && !parsed.port
      && (host === FIREWORKS_GATEWAY_HOST || host.endsWith(`.${FIREWORKS_GATEWAY_HOST}`));
    const isLoopbackHttp = allowLoopback
      && parsed.protocol === "http:"
      && (host === "127.0.0.1" || host === "localhost" || host === "::1");
    if (!isFireworksHttps && !isLoopbackHttp) return "";
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return "";
  }
}

export function isRatePromptText(text) {
  return typeof text === "string" && /^\/rate(?:\s|$)/i.test(text.trim());
}

export function isCountableFeedbackTurn(event) {
  if (!event || typeof event !== "object") return true;
  if (typeof event.agentId === "string" && event.agentId.trim()) return false;
  if (event.isAborted === true) return false;
  if (typeof event.reason === "string" && event.reason && event.reason !== "answer") return false;
  if (typeof event.turnId === "string" && event.turnId && !event.usage) return false;
  const usage = event.usage;
  if (usage && typeof usage === "object") {
    const model = typeof usage.model === "string" ? usage.model.trim().toLowerCase() : "";
    if (model === "<synthetic>") return false;
    const output = typeof usage.output_tokens === "number" ? usage.output_tokens : null;
    const input = typeof usage.input_tokens === "number" ? usage.input_tokens : null;
    if (output === 0 && input === 0) return false;
  }
  return true;
}

function parseCooldownValue(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw)
      && raw >= MIN_FEEDBACK_COOLDOWN_MINUTES
      && raw <= MAX_FEEDBACK_COOLDOWN_MINUTES
      ? raw
      : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed)
    && parsed >= MIN_FEEDBACK_COOLDOWN_MINUTES
    && parsed <= MAX_FEEDBACK_COOLDOWN_MINUTES
    ? parsed
    : null;
}

export function normalizeFeedbackSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { enabled: false, cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES };
  }
  const parsedCooldown = parseCooldownValue(raw.cooldownMinutes);
  return {
    enabled: raw.enabled === true,
    cooldownMinutes: parsedCooldown ?? DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  };
}

export function resolveFeedbackCooldownMinutes(settings, env = {}) {
  const envOverride = parseCooldownValue(env?.NEXUS_FEEDBACK_COOLDOWN_MIN);
  if (envOverride !== null) return envOverride;
  return normalizeFeedbackSettings(settings).cooldownMinutes;
}

export function isFeedbackSilencedByEnv(env = {}) {
  return env?.NEXUS_RATINGS === "0" || env?.NEXUS_RATE_REMINDER === "0";
}

export function pickFeedbackTurnTarget({
  minTurns = DEFAULT_FEEDBACK_MIN_TURNS,
  maxTurns = DEFAULT_FEEDBACK_MAX_TURNS,
  random = Math.random,
} = {}) {
  const low = Math.max(1, Math.floor(minTurns));
  const high = Math.max(low, Math.floor(maxTurns));
  const raw = typeof random === "function" ? random() : Math.random();
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return low + Math.floor(clamped * (high - low + 1));
}

export function isValidLocalDayKey(value) {
  return typeof value === "string" && DAY_KEY_RE.test(value);
}

function normalizeLocalDayKey(value) {
  return isValidLocalDayKey(value) ? value : "";
}

export function isValidRateTipWindowHour(hour) {
  return (
    Number.isInteger(hour)
    && hour >= DEFAULT_RATE_TIP_WINDOW_START_HOUR
    && hour < DEFAULT_RATE_TIP_WINDOW_END_HOUR
  );
}

function normalizeRateTipWindowHour(value) {
  return isValidRateTipWindowHour(value) ? value : null;
}

export function localDayKeyFromMs(now = Date.now()) {
  const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function localHourFromMs(now = Date.now()) {
  const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? -1 : d.getHours();
}

export function isWithinRateTipWindow(now, day, hour) {
  if (typeof now !== "number" || !Number.isFinite(now)) return false;
  if (!isValidLocalDayKey(day) || !isValidRateTipWindowHour(hour)) return false;
  return localDayKeyFromMs(now) === day && localHourFromMs(now) === hour;
}

export function isRateTipPromptActive(prompt, now) {
  if (!prompt || prompt.status !== "tip") return false;
  return isWithinRateTipWindow(now, prompt.tipWindowDay, prompt.tipWindowHour);
}

export async function readBoundedClockNow(
  readNow,
  { timeoutMs = FEEDBACK_RENDER_CLOCK_TIMEOUT_MS, after } = {},
) {
  if (typeof readNow !== "function" || !(timeoutMs > 0)) return null;
  const schedule = after ?? ((ms, fn) => {
    const id = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(id) };
  });
  return await new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        timer?.cancel?.();
      } catch {}
      resolve(typeof value === "number" && Number.isFinite(value) ? value : null);
    };
    try {
      timer = schedule(timeoutMs, () => finish(null));
    } catch {
      finish(null);
      return;
    }
    if (settled) {
      try {
        timer?.cancel?.();
      } catch {}
      return;
    }
    let pending;
    try {
      pending = readNow();
    } catch {
      finish(null);
      return;
    }
    Promise.resolve(pending).then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

export async function resolveVisibleFeedbackPrompt(
  prompt,
  {
    hasSurvey = false,
    isWorking = false,
    bannerShowing = false,
    bannerNow = 0,
    clockNow,
    after,
    timeoutMs = FEEDBACK_RENDER_CLOCK_TIMEOUT_MS,
  } = {},
) {
  if (!prompt) return null;
  if (prompt.status !== "tip") return prompt;
  if (hasSurvey || isWorking || bannerShowing) return null;
  const promptNow = typeof bannerNow === "number" && Number.isFinite(bannerNow) && bannerNow > 0
    ? bannerNow
    : await readBoundedClockNow(clockNow, { timeoutMs, after });
  return isRateTipPromptActive(prompt, promptNow) ? prompt : null;
}

export function msUntilRateTipWindowEnd(now, day, hour) {
  if (!isWithinRateTipWindow(now, day, hour)) return 0;
  const d = new Date(now);
  const nextHour = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour + 1, 0, 0, 0).getTime();
  return Number.isFinite(nextHour) ? Math.max(0, nextHour - now) : 0;
}

export function pickRateTipWindowHour({ random = Math.random } = {}) {
  const span = DEFAULT_RATE_TIP_WINDOW_END_HOUR - DEFAULT_RATE_TIP_WINDOW_START_HOUR;
  const raw = typeof random === "function" ? random() : Math.random();
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return DEFAULT_RATE_TIP_WINDOW_START_HOUR + Math.floor(clamped * span);
}

function nonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeGrade(value) {
  return value === "good" || value === "bad" ? value : "";
}

function normalizeRatedTimestamps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const ts = nonNegInt(item);
    if (ts > 0) out.push(ts);
  }
  out.sort((a, b) => a - b);
  return out.slice(-FEEDBACK_MAX_RETAINED_SESSIONS);
}

function pruneRatedTimestamps(timestamps, now = Date.now()) {
  const kept = [];
  for (const item of timestamps ?? []) {
    const ts = nonNegInt(item);
    if (ts <= 0) continue;
    const elapsed = now - ts;
    if ((elapsed >= 0 && elapsed <= MAX_RATING_HISTORY_MS) || (elapsed < 0 && -elapsed <= CLOCK_SKEW_RESET_MS)) {
      kept.push(ts);
    }
  }
  kept.sort((a, b) => a - b);
  return kept.slice(-FEEDBACK_MAX_RETAINED_SESSIONS);
}

function recentRatedTimestamps(timestamps, { now, windowMs }) {
  const recent = [];
  for (const item of timestamps ?? []) {
    const ts = nonNegInt(item);
    if (ts <= 0) continue;
    const elapsed = now - ts;
    if ((elapsed >= 0 && elapsed < windowMs) || (elapsed < 0 && -elapsed <= CLOCK_SKEW_RESET_MS)) {
      recent.push(ts);
    }
  }
  recent.sort((a, b) => a - b);
  return recent;
}

function upsertShownDay(days, day) {
  return [...days.filter((item) => item !== day), day];
}

function normalizeRateTipShownDays(raw, scalarDay, lastRateTipAt) {
  let deduped = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isValidLocalDayKey(item)) {
        deduped = upsertShownDay(deduped, item);
      }
    }
  }
  const explicit = normalizeLocalDayKey(scalarDay);
  const seed = explicit
    || (deduped.length === 0 && lastRateTipAt > 0 ? normalizeLocalDayKey(localDayKeyFromMs(lastRateTipAt)) : "");
  const merged = seed && !deduped.includes(seed) ? [...deduped, seed] : deduped;
  return merged.slice(-FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
}

function upsertRateTipWindow(windows, day, hour) {
  return [...windows.filter((entry) => entry.day !== day), { day, hour }];
}

function lookupRateTipWindowHour(windows, day) {
  const found = windows.find((entry) => entry.day === day);
  return found ? found.hour : null;
}

function normalizeRateTipWindows(raw, scalarDay, scalarHour) {
  let deduped = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (isValidLocalDayKey(item.day) && isValidRateTipWindowHour(item.hour)) {
        deduped = upsertRateTipWindow(deduped, item.day, item.hour);
      }
    }
  }
  const rawDay = normalizeLocalDayKey(scalarDay);
  const rawHour = normalizeRateTipWindowHour(scalarHour);
  const merged = rawDay !== "" && rawHour !== null && lookupRateTipWindowHour(deduped, rawDay) === null
    ? [...deduped, { day: rawDay, hour: rawHour }]
    : deduped;
  return merged.slice(-FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
}

export function normalizeFeedbackState(raw) {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const sessions = {};
  if (record.sessions && typeof record.sessions === "object" && !Array.isArray(record.sessions)) {
    for (const [id, entry] of Object.entries(record.sessions)) {
      if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const nudgedAt = nonNegInt(entry.nudgedAt);
      const ratedAt = nonNegInt(entry.ratedAt);
      const grade = normalizeGrade(entry.grade);
      if (nudgedAt > 0 || ratedAt > 0) {
        sessions[id] = { nudgedAt, ratedAt, grade };
      }
    }
  }
  const lastRateTipAt = nonNegInt(record.lastRateTipAt);
  const rateTipShownDays = normalizeRateTipShownDays(record.rateTipShownDays, record.lastRateTipDay, lastRateTipAt);
  const rateTipWindows = normalizeRateTipWindows(record.rateTipWindows, record.rateTipWindowDay, record.rateTipWindowHour);
  const latestWindow = rateTipWindows.at(-1) ?? null;
  return {
    ratedTimestamps: normalizeRatedTimestamps(record.ratedTimestamps),
    consecutiveIgnored: nonNegInt(record.consecutiveIgnored),
    backoffUntil: nonNegInt(record.backoffUntil),
    lastRateTipAt,
    lastRateTipDay: rateTipShownDays.at(-1) ?? "",
    rateTipShownDays,
    rateTipWindowDay: latestWindow ? latestWindow.day : "",
    rateTipWindowHour: latestWindow ? latestWindow.hour : null,
    rateTipWindows,
    sessions,
  };
}

export function pruneFeedbackSessions(sessions, now = Date.now()) {
  const entries = [];
  for (const [id, entry] of Object.entries(sessions ?? {})) {
    if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const lastTouched = Math.max(nonNegInt(entry.nudgedAt), nonNegInt(entry.ratedAt));
    if (lastTouched <= 0) continue;
    if (now - lastTouched > FEEDBACK_SESSION_TTL_MS) continue;
    entries.push([id, {
      nudgedAt: nonNegInt(entry.nudgedAt),
      ratedAt: nonNegInt(entry.ratedAt),
      grade: normalizeGrade(entry.grade),
    }, lastTouched]);
  }
  entries.sort((a, b) => b[2] - a[2]);
  const kept = {};
  for (const [id, entry] of entries.slice(0, FEEDBACK_MAX_RETAINED_SESSIONS)) {
    kept[id] = entry;
  }
  return kept;
}

function activeBackoffRemainingMs(backoffUntil, now) {
  if (!(backoffUntil > 0) || now >= backoffUntil) return 0;
  const remaining = backoffUntil - now;
  return remaining <= CLOCK_SKEW_RESET_MS ? remaining : 0;
}

export function evaluateActiveFeedbackNudge({
  settings,
  state,
  sessionId,
  isAutoSession,
  completedTurns,
  now = Date.now(),
  env = {},
  minTurns = DEFAULT_FEEDBACK_MIN_TURNS,
  answersPerWindow = DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
}) {
  const cfg = normalizeFeedbackSettings(settings);
  if (!cfg.enabled) return { shouldNudge: false, reason: "disabled", remainingMs: 0 };
  if (isFeedbackSilencedByEnv(env)) return { shouldNudge: false, reason: "silenced", remainingMs: 0 };
  if (!isAutoSession) return { shouldNudge: false, reason: "not-auto", remainingMs: 0 };
  if (!sessionId || typeof sessionId !== "string") return { shouldNudge: false, reason: "no-session", remainingMs: 0 };
  if (!Number.isFinite(completedTurns) || completedTurns < minTurns) {
    return { shouldNudge: false, reason: "below-min-turns", remainingMs: 0 };
  }

  const norm = normalizeFeedbackState(state);
  const backoffRemainingMs = activeBackoffRemainingMs(norm.backoffUntil, now);
  if (backoffRemainingMs > 0) {
    return { shouldNudge: false, reason: "ignore-backoff", remainingMs: backoffRemainingMs };
  }

  const windowMs = resolveFeedbackCooldownMinutes(cfg, env) * 60_000;
  const recent = recentRatedTimestamps(norm.ratedTimestamps, { now, windowMs });
  if (recent.length >= answersPerWindow) {
    const cutoff = recent[recent.length - answersPerWindow] ?? 0;
    const remainingMs = cutoff > now ? windowMs : Math.max(1, (cutoff + windowMs) - now);
    return { shouldNudge: false, reason: "cooldown", remainingMs };
  }

  return { shouldNudge: true, reason: "eligible", remainingMs: 0 };
}

export function applyActiveFeedbackNudge(
  state,
  {
    sessionId,
    now = Date.now(),
    cooldownMinutes = DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    ignoreBackoffStreak = DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  },
) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const backoffExpired = norm.backoffUntil > 0 && activeBackoffRemainingMs(norm.backoffUntil, ts) === 0;
  const prevIgnored = backoffExpired ? 0 : norm.consecutiveIgnored;
  const consecutiveIgnored = prevIgnored + 1;
  const parsedWindow = parseCooldownValue(cooldownMinutes) ?? DEFAULT_FEEDBACK_COOLDOWN_MINUTES;
  const windowMs = parsedWindow * 60_000;
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const sessions = hasSession
    ? pruneFeedbackSessions(
      {
        ...norm.sessions,
        [sessionId]: { ...existing, nudgedAt: ts },
      },
      ts,
    )
    : pruneFeedbackSessions(norm.sessions, ts);
  return {
    ratedTimestamps: pruneRatedTimestamps(norm.ratedTimestamps, ts),
    consecutiveIgnored,
    backoffUntil: consecutiveIgnored >= ignoreBackoffStreak
      ? ts + windowMs
      : (backoffExpired ? 0 : norm.backoffUntil),
    lastRateTipAt: norm.lastRateTipAt,
    lastRateTipDay: norm.lastRateTipDay,
    rateTipShownDays: norm.rateTipShownDays,
    rateTipWindowDay: norm.rateTipWindowDay,
    rateTipWindowHour: norm.rateTipWindowHour,
    rateTipWindows: norm.rateTipWindows,
    sessions,
  };
}

export function applyFeedbackRated(state, { sessionId, grade = "", now = Date.now() }) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const nextSessions = hasSession
    ? pruneFeedbackSessions(
      {
        ...norm.sessions,
        [sessionId]: {
          ...existing,
          ratedAt: ts,
          grade: normalizeGrade(grade),
        },
      },
      ts,
    )
    : pruneFeedbackSessions(norm.sessions, ts);
  return {
    ratedTimestamps: pruneRatedTimestamps([...norm.ratedTimestamps, ts], ts),
    consecutiveIgnored: 0,
    backoffUntil: 0,
    lastRateTipAt: norm.lastRateTipAt,
    lastRateTipDay: norm.lastRateTipDay,
    rateTipShownDays: norm.rateTipShownDays,
    rateTipWindowDay: norm.rateTipWindowDay,
    rateTipWindowHour: norm.rateTipWindowHour,
    rateTipWindows: norm.rateTipWindows,
    sessions: nextSessions,
  };
}

export function assignDailyRateTipWindow(
  state,
  { now = Date.now(), localDay = localDayKeyFromMs(now), windowHour = null, random = Math.random } = {},
) {
  const norm = normalizeFeedbackState(state);
  const dayKey = normalizeLocalDayKey(localDay);
  if (!dayKey) return { state: norm, changed: false };
  if (lookupRateTipWindowHour(norm.rateTipWindows, dayKey) !== null) {
    return { state: norm, changed: false };
  }
  const chosenHour = windowHour !== null && windowHour !== undefined
    ? normalizeRateTipWindowHour(windowHour)
    : pickRateTipWindowHour({ random });
  if (chosenHour === null) return { state: norm, changed: false };
  const rateTipWindows = upsertRateTipWindow(norm.rateTipWindows, dayKey, chosenHour)
    .slice(-FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
  return {
    state: {
      ...norm,
      rateTipWindowDay: dayKey,
      rateTipWindowHour: chosenHour,
      rateTipWindows,
    },
    changed: true,
  };
}

export function evaluateRateTip({
  settings,
  state,
  isAutoSession,
  completedTurns,
  now = Date.now(),
  localDay = localDayKeyFromMs(now),
  localHour = localHourFromMs(now),
  env = {},
  minTurns = DEFAULT_RATE_TIP_MIN_TURNS,
}) {
  const cfg = normalizeFeedbackSettings(settings);
  if (!cfg.enabled) return { shouldShow: false, reason: "disabled", remainingMs: 0 };
  if (isFeedbackSilencedByEnv(env)) return { shouldShow: false, reason: "silenced", remainingMs: 0 };
  if (!isAutoSession) return { shouldShow: false, reason: "not-auto", remainingMs: 0 };
  if (!Number.isFinite(completedTurns) || completedTurns < minTurns) {
    return { shouldShow: false, reason: "below-min-turns", remainingMs: 0 };
  }

  const dayKey = normalizeLocalDayKey(localDay);
  if (!dayKey) return { shouldShow: false, reason: "outside-window", remainingMs: 0 };

  const norm = normalizeFeedbackState(state);
  if (norm.rateTipShownDays.includes(dayKey)) {
    return { shouldShow: false, reason: "shown-today", remainingMs: 0 };
  }

  if (
    !isValidRateTipWindowHour(localHour)
    || lookupRateTipWindowHour(norm.rateTipWindows, dayKey) !== localHour
  ) {
    return { shouldShow: false, reason: "outside-window", remainingMs: 0 };
  }

  return { shouldShow: true, reason: "eligible", remainingMs: 0 };
}

export function applyRateTipShown(
  state,
  { now = Date.now(), localDay = localDayKeyFromMs(now) } = {},
) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const dayKey = normalizeLocalDayKey(localDay);
  const rateTipShownDays = dayKey
    ? upsertShownDay(norm.rateTipShownDays, dayKey).slice(-FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS)
    : norm.rateTipShownDays;
  return {
    ratedTimestamps: pruneRatedTimestamps(norm.ratedTimestamps, ts),
    consecutiveIgnored: norm.consecutiveIgnored,
    backoffUntil: norm.backoffUntil,
    lastRateTipAt: ts,
    lastRateTipDay: dayKey || norm.lastRateTipDay,
    rateTipShownDays,
    rateTipWindowDay: norm.rateTipWindowDay,
    rateTipWindowHour: norm.rateTipWindowHour,
    rateTipWindows: norm.rateTipWindows,
    sessions: pruneFeedbackSessions(norm.sessions, ts),
  };
}

export function revertRateTipShown(
  state,
  { dayKey, claimedAt = 0, prevLastRateTipAt = 0, prevRateTipShownDays = [] } = {},
) {
  const norm = normalizeFeedbackState(state);
  const targetDay = normalizeLocalDayKey(dayKey);
  const normalizedClaimedAt = nonNegInt(claimedAt);
  const hasClaimedDay = Boolean(targetDay && norm.rateTipShownDays.includes(targetDay));
  const matchesClaimedAt = normalizedClaimedAt > 0 && norm.lastRateTipAt === normalizedClaimedAt;
  if (!hasClaimedDay && !matchesClaimedAt) {
    return { state: norm, changed: false };
  }
  if (hasClaimedDay && norm.lastRateTipDay === targetDay && normalizedClaimedAt > 0 && !matchesClaimedAt) {
    return { state: norm, changed: false };
  }
  let rateTipShownDays = hasClaimedDay
    ? norm.rateTipShownDays.filter((day) => day !== targetDay)
    : norm.rateTipShownDays;
  if (hasClaimedDay && Array.isArray(prevRateTipShownDays) && prevRateTipShownDays.length > 0) {
    const missingPrev = prevRateTipShownDays.filter(
      (day) => day !== targetDay && isValidLocalDayKey(day) && !rateTipShownDays.includes(day),
    );
    if (missingPrev.length > 0) {
      rateTipShownDays = [...missingPrev, ...rateTipShownDays].slice(-FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
    }
  }
  const lastRateTipDay = rateTipShownDays.at(-1) ?? "";
  let lastRateTipAt = norm.lastRateTipAt;
  if (matchesClaimedAt) {
    lastRateTipAt = nonNegInt(prevLastRateTipAt);
  } else if (
    hasClaimedDay
    && rateTipShownDays.length === 0
    && lastRateTipAt > 0
    && localDayKeyFromMs(lastRateTipAt) === targetDay
  ) {
    lastRateTipAt = nonNegInt(prevLastRateTipAt);
  }
  return {
    state: {
      ...norm,
      lastRateTipAt,
      lastRateTipDay,
      rateTipShownDays,
    },
    changed: true,
  };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    return String(headers.get(name) ?? headers.get(lower) ?? "").trim();
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v ?? "").trim();
  }
  return "";
}

function fetchWithTimeout(rawFetch, url, init, timeoutMs, after) {
  if (!(timeoutMs > 0)) return Promise.reject(new Error("timeout"));
  const schedule = after ?? ((ms, fn) => {
    const id = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(id) };
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      try { timer?.cancel?.(); } catch {}
      fn(value);
    };
    try {
      timer = schedule(timeoutMs, () => done(reject, Object.assign(new Error("timeout"), { isTimeout: true })));
    } catch {
      done(reject, Object.assign(new Error("timeout"), { isTimeout: true }));
      return;
    }
    Promise.resolve()
      .then(() => rawFetch(url, init))
      .then(
        (res) => done(resolve, res),
        (err) => done(reject, err),
      );
  });
}

function makeEventId(sessionId, now) {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {}
  return `${sessionId}-${Math.floor(now)}-${Math.random().toString(36).slice(2, 10)}`;
}

function fingerprintText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(16)}`;
}

export async function submitFeedbackRating({
  fetch: rawFetch,
  key,
  sessionId,
  grade,
  gatewayUrl = "",
  allowLoopback = false,
  now = Date.now(),
  clock = Date.now,
  cache = null,
  timeoutMs = FEEDBACK_SUBMIT_TIMEOUT_MS,
  after,
  eventId = "",
}) {
  const trimmedKey = typeof key === "string" ? key.trim() : "";
  if (!trimmedKey) return { ok: false, reason: "missing-key", status: 0 };
  if ((grade !== "good" && grade !== "bad") || !SESSION_ID_RE.test(String(sessionId ?? ""))) {
    return { ok: false, reason: "invalid-input", status: 0 };
  }
  const base = normalizeFeedbackGatewayUrl(gatewayUrl, { allowLoopback });
  if (!base) return { ok: false, reason: "invalid-gateway", status: 0 };

  const readClock = typeof clock === "function" ? clock : Date.now;
  try {
    const wallStart = await readClock();
    const remaining = async () => {
      const current = await readClock();
      const elapsed = Number.isFinite(current) && Number.isFinite(wallStart)
        ? Math.max(0, current - wallStart)
        : 0;
      return Math.max(1, timeoutMs - elapsed);
    };
    const print = fingerprintText(`${base}\n${trimmedKey}`);
    let accountId = cache && cache.fingerprint === print && ACCOUNT_ID_RE.test(cache.accountId ?? "")
      ? cache.accountId
      : "";
    let verifiedAccount = false;
    if (!accountId) {
      verifiedAccount = true;
      const verified = await fetchWithTimeout(
        rawFetch,
        `${base}/verifyApiKey`,
        {
          method: "GET",
          redirect: "manual",
          headers: { Authorization: `Bearer ${trimmedKey}` },
        },
        Math.max(1, timeoutMs),
        after,
      );
      if (verified?.status === 401 || verified?.status === 403) {
        if (cache) {
          cache.fingerprint = undefined;
          cache.accountId = undefined;
        }
        return { ok: false, reason: "rejected", status: verified.status };
      }
      accountId = headerValue(verified?.headers, "x-fireworks-account-id").replace(/^accounts\//, "");
      if (!verified?.ok || !ACCOUNT_ID_RE.test(accountId)) {
        return { ok: false, reason: "http", status: verified?.status ?? 0 };
      }
      if (cache) {
        cache.fingerprint = print;
        cache.accountId = accountId;
      }
    }

    const res = await fetchWithTimeout(
      rawFetch,
      `${base}/v1/accounts/${encodeURIComponent(accountId)}/signals:batch`,
      {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": trimmedKey,
        },
        body: JSON.stringify({
          signals: [{
            session_id: sessionId,
            external_event_id: eventId || makeEventId(sessionId, now),
            grade,
          }],
        }),
      },
      verifiedAccount ? await remaining() : Math.max(1, timeoutMs),
      after,
    );
    if (res?.ok || res?.status === 409) {
      return { ok: true, status: res.status };
    }
    if (res?.status === 401) {
      if (cache) {
        cache.fingerprint = undefined;
        cache.accountId = undefined;
      }
      return { ok: false, reason: "rejected", status: res.status };
    }
    if (res?.status === 403) {
      return { ok: false, reason: "forbidden", status: res.status };
    }
    return { ok: false, reason: "http", status: res?.status ?? 0 };
  } catch (error) {
    return { ok: false, reason: error?.isTimeout ? "timeout" : "network", status: 0 };
  }
}

export function newFeedbackSession(random) {
  return {
    conversationId: "",
    autoTurns: 0,
    turnsSinceSurvey: 0,
    nextSurveyTurns: pickFeedbackTurnTarget({ random }),
  };
}

export function resetFeedbackSurveyCounter(session, random) {
  session.turnsSinceSurvey = 0;
  session.nextSurveyTurns = pickFeedbackTurnTarget({ random });
}

export function feedbackConversationSeen(session, id, random) {
  const value = typeof id === "string" ? id.trim() : "";
  if (!value) return false;
  const changed = session.conversationId !== "" && session.conversationId !== value;
  session.conversationId = value;
  if (changed) {
    session.autoTurns = 0;
    resetFeedbackSurveyCounter(session, random);
  }
  return changed;
}

export function feedbackSessionEnded(session, reason, random) {
  if (reason !== "clear" && reason !== "resume") return false;
  session.conversationId = "";
  session.autoTurns = 0;
  resetFeedbackSurveyCounter(session, random);
  return true;
}

export function resolveFeedbackModelIsAuto({
  model = "",
  why = "",
  userSettingsModel = "",
  envModel = "",
} = {}) {
  if (why === "ok") return boostsModel(model);
  if (why !== "unavailable") return false;
  // Older Claude Code builds without `$.session.model()` fall back to the highest-precedence configured model.
  const configured = String(envModel ?? "").trim() || String(userSettingsModel ?? "").trim();
  return boostsModel(configured);
}

function isNexusRateHookCommand(hook) {
  return typeof hook?.command === "string"
    && hook.command.replaceAll("\\", "/").includes(RATE_HOOK_MARKER);
}

export function hasNexusRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some((entry) => (
    entry && typeof entry === "object" && Array.isArray(entry.hooks)
    && entry.hooks.some(isNexusRateHookCommand)
  ));
}

export function hasExternalRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some((entry) => (
    Array.isArray(entry?.hooks)
    && entry.hooks.some((hook) => (
      !isNexusRateHookCommand(hook)
      && typeof hook?.command === "string"
      && EXTERNAL_RATE_HOOK_RE.test(hook.command)
    ))
  ));
}

export function isModFsNotFoundError(error) {
  if (!error) return false;
  if (typeof error === "object" && error.code === "ENOENT") return true;
  const message = typeof error === "string"
    ? error
    : typeof error?.message === "string"
      ? error.message
      : "";
  return / failed: ENOENT$/.test(message) || /^ENOENT(?::|\b)/.test(message);
}

async function safeStat(fs, filePath) {
  if (typeof fs?.stat !== "function") return { supported: false, info: null, error: null };
  try {
    return { supported: true, info: (await fs.stat(filePath)) ?? null, error: null };
  } catch (error) {
    if (isMissingApiCallError(error, "stat")) return { supported: false, info: null, error: null };
    if (isModFsNotFoundError(error)) return { supported: true, info: null, error: null };
    return { supported: true, info: null, error };
  }
}

async function safeExists(fs, filePath) {
  if (typeof fs?.exists !== "function") return { supported: false, exists: false, error: null };
  try {
    return { supported: true, exists: Boolean(await fs.exists(filePath)), error: null };
  } catch (error) {
    if (isMissingApiCallError(error, "exists")) return { supported: false, exists: false, error: null };
    return { supported: true, exists: false, error };
  }
}

async function safeRead(fs, filePath) {
  try {
    const content = await fs.read(filePath);
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

async function safeRemove(fs, filePath, options) {
  if (typeof fs?.remove !== "function") return;
  try {
    await (options ? fs.remove(filePath, options) : fs.remove(filePath));
  } catch {}
}

function joinSubpath(base, suffix) {
  const clean = typeof base === "string" ? base.trim().replace(/[\\/]+$/, "") : "";
  return clean ? `${clean}/${suffix}` : "";
}

function normalizeComparePath(filePath) {
  const slashes = filePath.replaceAll("\\", "/");
  return slashes.startsWith("//")
    ? `//${slashes.slice(2).replace(/\/+/g, "/")}`
    : slashes.replace(/\/+/g, "/");
}

export async function hasCustomRateCommandFile(fs, rateCommandPath, { allowManagedMarker = true } = {}) {
  if (!rateCommandPath || !fs) return false;
  const st = await safeStat(fs, rateCommandPath);
  if (st.error) return true;
  if (st.supported) {
    if (!st.info) return false;
    if (!allowManagedMarker) return true;
    if (st.info.isLink || st.info.kind !== "file" || st.info.size > RATE_COMMAND_MAX_BYTES) {
      return true;
    }
  } else {
    const ex = await safeExists(fs, rateCommandPath);
    if (ex.error) return true;
    if (ex.supported) {
      if (!ex.exists) return false;
      if (!allowManagedMarker) return true;
    } else {
      if (!allowManagedMarker) {
        try {
          const content = await fs.read(rateCommandPath);
          return typeof content === "string";
        } catch (error) {
          return !isModFsNotFoundError(error);
        }
      }
      const content = await safeRead(fs, rateCommandPath);
      if (content === null) return false;
      return !content.includes(RATE_COMMAND_MARKER);
    }
  }
  const content = await safeRead(fs, rateCommandPath);
  return content === null || !content.includes(RATE_COMMAND_MARKER);
}

export async function isNexusRateCommandActive({
  fs,
  userSettings = null,
  projectSettings = null,
  localSettings = null,
  home = "",
  claudeConfigDir = "",
  cwd = "",
  root = "",
} = {}) {
  if (!hasNexusRateHook(userSettings)) return false;
  if (
    hasExternalRateHook(userSettings)
    || hasExternalRateHook(projectSettings)
    || hasExternalRateHook(localSettings)
  ) {
    return false;
  }
  const configDir = typeof claudeConfigDir === "string" && claudeConfigDir.trim()
    ? claudeConfigDir.trim()
    : joinSubpath(home, ".claude");
  const userRatePath = joinSubpath(configDir, "commands/rate.md");
  if (userRatePath && await hasCustomRateCommandFile(fs, userRatePath, { allowManagedMarker: true })) {
    return false;
  }
  const seenCompare = new Set(userRatePath ? [normalizeComparePath(userRatePath)] : []);
  for (const dir of [cwd, root]) {
    const projectRatePath = joinSubpath(dir, ".claude/commands/rate.md");
    if (!projectRatePath) continue;
    const compare = normalizeComparePath(projectRatePath);
    if (seenCompare.has(compare)) continue;
    seenCompare.add(compare);
    if (await hasCustomRateCommandFile(fs, projectRatePath, { allowManagedMarker: false })) {
      return false;
    }
  }
  return true;
}

export function newFeedbackLifecycle() {
  return {
    generation: 0,
    abovePromptSeen: false,
    hasSurvey: false,
    isWorking: false,
    bannerShowing: false,
    activePromptId: 0,
    renderedPromptId: 0,
    pendingNudge: null,
    customRateOverride: false,
  };
}

export function bumpFeedbackGeneration(lifecycle) {
  lifecycle.generation += 1;
  lifecycle.pendingNudge = null;
  lifecycle.activePromptId = 0;
  lifecycle.renderedPromptId = 0;
  return lifecycle.generation;
}

export function isFeedbackBannerSuppressed(lifecycle, { timerActive = false } = {}) {
  return Boolean(
    lifecycle.hasSurvey
    || lifecycle.bannerShowing
    || timerActive
    || (lifecycle.abovePromptSeen && lifecycle.isWorking),
  );
}

export function recordAbovePromptRender(
  lifecycle,
  {
    hasSurvey = false,
    isWorking = false,
    bannerShowing = false,
    promptStatus = null,
  } = {},
) {
  lifecycle.abovePromptSeen = true;
  lifecycle.hasSurvey = Boolean(hasSurvey);
  lifecycle.isWorking = Boolean(isWorking);
  lifecycle.bannerShowing = Boolean(bannerShowing);

  const canDisplayFeedback = !lifecycle.hasSurvey && !lifecycle.isWorking && !lifecycle.bannerShowing;
  if (
    canDisplayFeedback
    && (promptStatus === "remind" || promptStatus === "tip")
    && lifecycle.activePromptId > 0
  ) {
    lifecycle.renderedPromptId = lifecycle.activePromptId;
  }

  const shouldCommitPending = Boolean(
    canDisplayFeedback
    && lifecycle.pendingNudge
    && !promptStatus,
  );
  return { canDisplayFeedback, shouldCommitPending };
}

export function shouldClearBannerOnPromptSubmit(
  lifecycle,
  {
    text = "",
    promptStatus = null,
    allowRateCommand = true,
  } = {},
) {
  if (!promptStatus) return false;
  if (
    (promptStatus === "remind" || promptStatus === "tip")
    && lifecycle.abovePromptSeen
    && lifecycle.activePromptId > 0
    && lifecycle.renderedPromptId !== lifecycle.activePromptId
  ) {
    return false;
  }
  if (allowRateCommand && isRatePromptText(text)) {
    return promptStatus === "tip";
  }
  return true;
}

function makeLockToken() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return `mod-${globalThis.crypto.randomUUID()}`;
    }
  } catch {}
  return `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function parseLockPayload(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_LOCK_FILE_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isModLockStale(info, parsed, clockMs, staleMs) {
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = createdAt || (typeof info?.mtimeMs === "number" ? info.mtimeMs : 0);
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > LOCK_FUTURE_SKEW_MS);
}

async function releaseModFeedbackLock(fs, lockPath, token, lockVersion) {
  const st = await safeStat(fs, lockPath);
  if (st.error || (st.supported && (!st.info || st.info.isLink || st.info.kind !== "file"))) {
    return;
  }
  if (typeof lockVersion === "number" && typeof fs?.remove === "function") {
    try {
      const removed = await fs.remove(lockPath, { ifVersion: lockVersion });
      if (removed && typeof removed === "object" && ("isDeleted" in removed || "deleted" in removed)) {
        return;
      }
    } catch {}
  }
  const parsed = parseLockPayload(await safeRead(fs, lockPath));
  if (parsed?.token !== token) return;
  await safeRemove(fs, lockPath);
}

async function tryClearStaleModLock(fs, lockPath, expectedToken, clock, staleMs) {
  if (typeof fs?.rename !== "function") return false;
  const asidePath = `${lockPath}.stale.${makeLockToken()}`;
  try {
    await fs.rename(lockPath, asidePath);
  } catch {
    return false;
  }
  const asideStat = await safeStat(fs, asidePath);
  if (asideStat.error || (asideStat.supported && (!asideStat.info || asideStat.info.isLink || asideStat.info.kind !== "file"))) {
    return false;
  }
  const asideRaw = await safeRead(fs, asidePath);
  const asideParsed = parseLockPayload(asideRaw);
  const sameHolder = !expectedToken || asideParsed?.token === expectedToken;
  const nowMs = await clock();
  if (sameHolder && isModLockStale(asideStat.info, asideParsed, nowMs, staleMs)) {
    await safeRemove(fs, asidePath);
    return true;
  }
  // Another process replaced the lock right before our rename: restore without overwriting a newer lock.
  if (asideRaw !== null && typeof fs?.write === "function") {
    try {
      await fs.write(lockPath, asideRaw, { ifVersion: 0 });
    } catch {}
  }
  await safeRemove(fs, asidePath);
  return false;
}

export async function withModFeedbackStateLock(
  fs,
  {
    lockPath,
    clock = () => Date.now(),
    sleep,
    staleMs = FEEDBACK_STATE_LOCK_STALE_MS,
    waitMs = FEEDBACK_STATE_LOCK_WAIT_MS,
    retryMs = FEEDBACK_STATE_LOCK_RETRY_MS,
    token = makeLockToken(),
  } = {},
  fn,
) {
  if (!fs || !lockPath || typeof fs.write !== "function" || typeof fn !== "function") {
    return { ok: false, acquired: false };
  }
  const wait = typeof sleep === "function"
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = (await clock()) + Math.max(0, waitMs);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, waitMs) / Math.max(1, retryMs)) + 8);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const pre = await safeStat(fs, lockPath);
    if (pre.error) return { ok: false, acquired: false };
    if (pre.supported && pre.info && (pre.info.isLink || pre.info.kind !== "file")) {
      return { ok: false, acquired: false };
    }

    let acquired = false;
    let lockVersion;
    if (!pre.info) {
      const payload = `${JSON.stringify({ token, createdAt: await clock() })}\n`;
      try {
        const res = await fs.write(lockPath, payload, { ifVersion: 0 });
        if (res && typeof res === "object" && "isSet" in res) {
          acquired = res.isSet === true;
          lockVersion = typeof res.version === "number" ? res.version : undefined;
        } else {
          acquired = parseLockPayload(await safeRead(fs, lockPath))?.token === token;
        }
      } catch {
        acquired = false;
      }
    }

    if (acquired) {
      try {
        const value = await fn();
        return { ok: true, acquired: true, value };
      } finally {
        await releaseModFeedbackLock(fs, lockPath, token, lockVersion);
      }
    }

    const cur = await safeStat(fs, lockPath);
    if (cur.error) return { ok: false, acquired: false };
    if (cur.supported && !cur.info) continue;
    if (cur.supported && (cur.info.isLink || cur.info.kind !== "file")) {
      return { ok: false, acquired: false };
    }
    const parsed = parseLockPayload(await safeRead(fs, lockPath));
    if (isModLockStale(cur.info, parsed, await clock(), staleMs)) {
      const cleared = await tryClearStaleModLock(
        fs,
        lockPath,
        typeof parsed?.token === "string" ? parsed.token : "",
        clock,
        staleMs,
      );
      if (cleared) continue;
    }
    if ((await clock()) >= deadline) {
      return { ok: false, acquired: false };
    }
    try {
      await wait(retryMs);
    } catch {
      return { ok: false, acquired: false };
    }
  }
  return { ok: false, acquired: false };
}

async function readBoundedModJson(fs, filePath, maxBytes = MAX_FEEDBACK_FILE_BYTES) {
  const st = await safeStat(fs, filePath);
  if (st.error) return null;
  if (st.supported) {
    if (!st.info || st.info.isLink || st.info.kind !== "file" || st.info.size > maxBytes) {
      return null;
    }
  }
  const raw = await safeRead(fs, filePath);
  if (!raw || raw.length > maxBytes) return null;
  if (typeof TextEncoder === "function" && new TextEncoder().encode(raw).length > maxBytes) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readModFeedbackSettings(fs, configPath) {
  const raw = await readBoundedModJson(fs, configPath, MAX_FEEDBACK_CONFIG_BYTES);
  return normalizeFeedbackSettings(raw?.feedback);
}

export async function readModFeedbackState(fs, statePath) {
  const raw = await readBoundedModJson(fs, statePath, MAX_FEEDBACK_FILE_BYTES);
  return normalizeFeedbackState(raw);
}

async function readModFeedbackStateStrict(fs, statePath) {
  const st = await safeStat(fs, statePath);
  if (st.error) return { ok: false, missing: false, state: null };
  if (st.supported) {
    if (!st.info) return { ok: true, missing: true, state: normalizeFeedbackState(null) };
    if (st.info.isLink || st.info.kind !== "file" || st.info.size > MAX_FEEDBACK_FILE_BYTES) {
      return { ok: false, missing: false, state: null };
    }
  }
  let raw;
  try {
    raw = await fs.read(statePath);
  } catch (error) {
    if (isModFsNotFoundError(error)) {
      return { ok: true, missing: true, state: normalizeFeedbackState(null) };
    }
    return { ok: false, missing: false, state: null };
  }
  if (typeof raw !== "string" || raw.length > MAX_FEEDBACK_FILE_BYTES) {
    return { ok: false, missing: false, state: null };
  }
  if (typeof TextEncoder === "function" && new TextEncoder().encode(raw).length > MAX_FEEDBACK_FILE_BYTES) {
    return { ok: false, missing: false, state: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, missing: false, state: null };
    }
    return { ok: true, missing: false, state: normalizeFeedbackState(parsed) };
  } catch {
    return { ok: false, missing: false, state: null };
  }
}

const fsRenameSupport = new WeakMap();

export function markFsRenameSupported(fs, supported) {
  if (fs && typeof fs === "object") {
    fsRenameSupport.set(fs, Boolean(supported));
  }
}

export async function writeModFeedbackStateAtomic(fs, statePath, nextState, token = makeLockToken()) {
  if (!fs || !statePath || typeof fs.write !== "function") return false;
  const st = await safeStat(fs, statePath);
  if (st.error) return false;
  if (st.supported && st.info && (st.info.isLink || st.info.kind !== "file")) {
    return false;
  }
  const payload = `${JSON.stringify(normalizeFeedbackState(nextState), null, 2)}\n`;
  if (typeof fs.rename === "function" && fsRenameSupport.get(fs) !== false) {
    const tmpPath = `${statePath}.${token}.tmp`;
    if (fsRenameSupport.get(fs) === undefined) {
      const probePath = `${statePath}.probe.${makeLockToken()}.tmp`;
      try {
        await fs.rename(probePath, probePath);
        fsRenameSupport.set(fs, true);
      } catch (error) {
        fsRenameSupport.set(fs, !isMissingApiCallError(error, "rename"));
      }
    }
    if (fsRenameSupport.get(fs) !== false) {
      let wroteTmp = false;
      try {
        await fs.write(tmpPath, payload);
        wroteTmp = true;
        await fs.rename(tmpPath, statePath);
        return true;
      } catch (error) {
        await safeRemove(fs, tmpPath);
        if (wroteTmp && isMissingApiCallError(error, "rename")) {
          fsRenameSupport.set(fs, false);
        } else {
          return false;
        }
      }
    }
  }
  try {
    await fs.write(statePath, payload);
    return true;
  } catch {
    return false;
  }
}

export async function persistModFeedbackRated({
  fs,
  home,
  sessionId,
  grade = "",
  now = Date.now(),
  clock = () => Date.now(),
  sleep,
  lockOptions,
} = {}) {
  if (!home || !sessionId) return false;
  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const token = makeLockToken();
  const res = await withModFeedbackStateLock(
    fs,
    { lockPath, clock, sleep, token, ...lockOptions },
    async () => {
      const current = await readModFeedbackState(fs, statePath);
      const next = applyFeedbackRated(current, { sessionId, grade, now });
      return await writeModFeedbackStateAtomic(fs, statePath, next, token);
    },
  );
  return Boolean(res.ok && res.acquired && res.value);
}

export async function claimAndPersistFeedbackPrompt({
  fs,
  home,
  env = {},
  conversation,
  generation,
  lifecycle,
  session,
  checkStartedAt = 0,
  settingsEnabledAtStart = false,
  allowRateCommand = true,
  readSessionId,
  publishTip,
  now = () => Date.now(),
  clock = () => Date.now(),
  sleep,
  random,
  lockOptions,
} = {}) {
  if (!home || !conversation || !lifecycle || !session) {
    return { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
  }
  if (lifecycle.generation !== generation) {
    return { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
  }

  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const configPath = `${home}/${FEEDBACK_CONFIG_FILE}`;
  const token = makeLockToken();
  let outcome = { kind: "none", persisted: false, settingsEnabled: settingsEnabledAtStart, now: 0 };
  let pendingTipClaim = null;

  const lockRes = await withModFeedbackStateLock(
    fs,
    { lockPath, clock, sleep, token, ...lockOptions },
    async () => {
      if (lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
        return;
      }
      const liveSessionId = typeof readSessionId === "function"
        ? String((await readSessionId()) ?? "").trim()
        : conversation;
      if (!liveSessionId || liveSessionId !== conversation || lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
        return;
      }

      const freshSettings = await readModFeedbackSettings(fs, configPath);
      const freshState = await readModFeedbackState(fs, statePath);
      const currentNow = await now();
      if (lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      const existingEntry = freshState.sessions[conversation];
      if (existingEntry && checkStartedAt > 0 && existingEntry.ratedAt >= checkStartedAt) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      if (!freshSettings.enabled) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: currentNow };
        return;
      }

      const decision = evaluateActiveFeedbackNudge({
        settings: freshSettings,
        state: freshState,
        sessionId: conversation,
        isAutoSession: true,
        completedTurns: session.turnsSinceSurvey,
        minTurns: session.nextSurveyTurns,
        now: currentNow,
        env,
      });
      if (decision.shouldNudge) {
        if (lifecycle.generation !== generation) {
          outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
          return;
        }
        const cooldownMinutes = resolveFeedbackCooldownMinutes(freshSettings, env);
        const nextState = applyActiveFeedbackNudge(freshState, {
          sessionId: conversation,
          now: currentNow,
          cooldownMinutes,
        });
        const persisted = await writeModFeedbackStateAtomic(fs, statePath, nextState, token);
        outcome = persisted
          ? { kind: "remind", persisted: true, settingsEnabled: freshSettings.enabled, now: currentNow }
          : { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      if (!allowRateCommand || isFeedbackSilencedByEnv(env) || session.autoTurns < DEFAULT_RATE_TIP_MIN_TURNS) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      const dayKey = localDayKeyFromMs(currentNow);
      const localHour = localHourFromMs(currentNow);
      const assigned = assignDailyRateTipWindow(freshState, {
        now: currentNow,
        localDay: dayKey,
        random,
      });
      const tipState = assigned.state;

      const tip = evaluateRateTip({
        settings: freshSettings,
        state: tipState,
        isAutoSession: true,
        completedTurns: session.autoTurns,
        now: currentNow,
        localDay: dayKey,
        localHour,
        env,
      });
      if (!tip.shouldShow || lifecycle.generation !== generation) {
        let windowPersisted = !assigned.changed;
        if (assigned.changed && lifecycle.generation === generation) {
          windowPersisted = await writeModFeedbackStateAtomic(fs, statePath, tipState, token);
        }
        outcome = {
          kind: "none",
          persisted: false,
          settingsEnabled: freshSettings.enabled,
          now: currentNow,
          windowAssigned: windowPersisted && assigned.changed,
          windowWriteFailed: assigned.changed && lifecycle.generation === generation && !windowPersisted,
        };
        return;
      }

      const nextTipState = applyRateTipShown(tipState, { now: currentNow, localDay: dayKey });
      const persisted = await writeModFeedbackStateAtomic(fs, statePath, nextTipState, token);
      if (!persisted) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      const tipClaim = {
        kind: "tip",
        persisted: true,
        settingsEnabled: freshSettings.enabled,
        now: currentNow,
        tipWindowDay: dayKey,
        tipWindowHour: localHour,
      };
      pendingTipClaim = {
        claim: tipClaim,
        rollback: {
          dayKey,
          claimedAt: nextTipState.lastRateTipAt,
          prevLastRateTipAt: tipState.lastRateTipAt,
          prevRateTipShownDays: tipState.rateTipShownDays,
        },
      };
      outcome = tipClaim;
    },
  );

  if (!lockRes.ok || !lockRes.acquired) {
    return { kind: "none", persisted: false, settingsEnabled: settingsEnabledAtStart, now: 0 };
  }

  const readRevertClock = async () => {
    try {
      const ts = await clock();
      if (typeof ts === "number" && Number.isFinite(ts)) return ts;
    } catch {}
    return Date.now();
  };

  const revertTipClaim = async () => {
    if (!pendingTipClaim) return false;
    const attempt = async () => {
      try {
        const revertToken = makeLockToken();
        const revertLock = await withModFeedbackStateLock(
          fs,
          { lockPath, clock: readRevertClock, sleep, token: revertToken, ...lockOptions },
          async () => {
            const current = await readModFeedbackStateStrict(fs, statePath);
            if (!current.ok) return false;
            if (current.missing) return true;
            const reverted = revertRateTipShown(current.state, pendingTipClaim.rollback);
            if (!reverted.changed) return true;
            return await writeModFeedbackStateAtomic(fs, statePath, reverted.state, revertToken);
          },
        );
        return Boolean(revertLock.ok && revertLock.acquired && revertLock.value);
      } catch {
        return false;
      }
    };
    return (await attempt()) || (await attempt());
  };

  if (pendingTipClaim && typeof publishTip === "function") {
    let res;
    if (lifecycle.generation !== generation) {
      res = { published: false, settingsEnabled: pendingTipClaim.claim.settingsEnabled, now: pendingTipClaim.claim.now };
    } else {
      try {
        res = await publishTip(pendingTipClaim.claim, {
          isEnabled: async () => (await readModFeedbackSettings(fs, configPath)).enabled && !isFeedbackSilencedByEnv(env),
        });
      } catch {
        res = { published: false, settingsEnabled: pendingTipClaim.claim.settingsEnabled, now: pendingTipClaim.claim.now };
      }
    }
    if (!res?.published) {
      const reverted = await revertTipClaim();
      const settingsEnabled = res?.settingsEnabled ?? pendingTipClaim.claim.settingsEnabled;
      return {
        kind: "none",
        persisted: false,
        published: false,
        settingsEnabled,
        now: res?.now ?? pendingTipClaim.claim.now,
        tipReverted: reverted,
      };
    }
    outcome = { ...pendingTipClaim.claim, published: true, now: res?.now ?? pendingTipClaim.claim.now };
  }

  if (lifecycle.generation !== generation) {
    if (pendingTipClaim && typeof publishTip !== "function") {
      const reverted = await revertTipClaim();
      return {
        kind: "none",
        persisted: false,
        settingsEnabled: outcome.settingsEnabled,
        now: outcome.now,
        tipReverted: reverted,
      };
    }
    return { kind: "none", persisted: false, settingsEnabled: outcome.settingsEnabled, now: outcome.now };
  }
  if (outcome.persisted && outcome.kind === "remind") {
    resetFeedbackSurveyCounter(session, random);
  }
  return outcome;
}
