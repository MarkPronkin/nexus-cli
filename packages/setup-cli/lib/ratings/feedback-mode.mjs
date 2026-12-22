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
export const FEEDBACK_STATE_RELATIVE_PATH = ".nexus/claude/feedback-state.json";
export const FEEDBACK_STATE_LOCK_RELATIVE_PATH = ".nexus/claude/feedback-state.json.lock";
export const FEEDBACK_STATE_LOCK_STALE_MS = 10_000;
export const FEEDBACK_STATE_LOCK_WAIT_MS = 1_500;
export const FEEDBACK_STATE_LOCK_RETRY_MS = 25;
export const FEEDBACK_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const FEEDBACK_MAX_RETAINED_SESSIONS = 200;
export const FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS = 7;
const MAX_RATING_HISTORY_MS = MAX_FEEDBACK_COOLDOWN_MINUTES * 60_000;
const CLOCK_SKEW_RESET_MS = 24 * 60 * 60 * 1000;

export const FEEDBACK_MODE_SUMMARY =
  "Opt-in /rate surveys for Nexus Auto sessions in Claude Code.";
export const FEEDBACK_BANNER_HEADLINE =
  "✦ How did this Auto session feel?";
export const FEEDBACK_RATE_TIP_HEADLINE =
  "✦ Tip: Rate Nexus Auto anytime with /rate good|bad";
export const FEEDBACK_RATE_TIP_COMPACT =
  "✦ Tip: /rate good|bad";
export const FEEDBACK_PROMPT_HINT = "/rate good|bad";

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

export function parseFeedbackCooldownMinutes(raw) {
  const parsed = parseCooldownValue(raw);
  if (parsed === null) {
    throw new Error(
      `--cooldown must be a whole number of minutes between ${MIN_FEEDBACK_COOLDOWN_MINUTES} and ${MAX_FEEDBACK_COOLDOWN_MINUTES}.`,
    );
  }
  return parsed;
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

export function pickRateTipWindowHour({ random = Math.random } = {}) {
  const span = DEFAULT_RATE_TIP_WINDOW_END_HOUR - DEFAULT_RATE_TIP_WINDOW_START_HOUR;
  const raw = typeof random === "function" ? random() : Math.random();
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return DEFAULT_RATE_TIP_WINDOW_START_HOUR + Math.floor(clamped * span);
}

export function formatRateTipHour(hour) {
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;
  const suffix = normalized >= 12 ? "pm" : "am";
  const twelveHour = normalized % 12 === 0 ? 12 : normalized % 12;
  return `${twelveHour}${suffix}`;
}

export function formatRateTipWindowLabel(
  startHour = DEFAULT_RATE_TIP_WINDOW_START_HOUR,
  endHour = DEFAULT_RATE_TIP_WINDOW_END_HOUR,
  { separator = "-" } = {},
) {
  return `${formatRateTipHour(startHour)}${separator}${formatRateTipHour(endHour)}`;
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

export function applySessionRated(state, { sessionId, grade = "", now = Date.now() }) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const sessions = hasSession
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
    sessions,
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

export function summarizeFeedbackActivity(
  state,
  {
    settings,
    now = Date.now(),
    localDay = localDayKeyFromMs(now),
    env = {},
    answersPerWindow = DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
    ignoreBackoffStreak = DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  },
) {
  const cfg = normalizeFeedbackSettings(settings);
  const norm = normalizeFeedbackState(state);
  const envCooldown = parseCooldownValue(env?.NEXUS_FEEDBACK_COOLDOWN_MIN);
  const effectiveCooldownMinutes = envCooldown ?? cfg.cooldownMinutes;
  const windowMs = effectiveCooldownMinutes * 60_000;
  const recent = recentRatedTimestamps(norm.ratedTimestamps, { now, windowMs });
  let cooldownRemainingMs = 0;
  if (recent.length >= answersPerWindow) {
    const cutoff = recent[recent.length - answersPerWindow] ?? 0;
    cooldownRemainingMs = cutoff > now ? windowMs : Math.max(1, (cutoff + windowMs) - now);
  }
  const backoffRemainingMs = activeBackoffRemainingMs(norm.backoffUntil, now);
  const backoffActive = backoffRemainingMs > 0;
  const backoffExpired = norm.backoffUntil > 0 && !backoffActive;
  const consecutiveIgnored = backoffExpired ? 0 : norm.consecutiveIgnored;

  const dayKey = normalizeLocalDayKey(localDay);
  const rateTipShownToday = Boolean(dayKey && norm.rateTipShownDays.includes(dayKey));
  const rateTipWindowHour = dayKey
    ? lookupRateTipWindowHour(norm.rateTipWindows, dayKey)
    : null;

  return {
    enabled: cfg.enabled,
    cooldownMinutes: cfg.cooldownMinutes,
    effectiveCooldownMinutes,
    cooldownEnvOverride: envCooldown,
    silencedByEnv: isFeedbackSilencedByEnv(env),
    minTurns: DEFAULT_FEEDBACK_MIN_TURNS,
    maxTurns: DEFAULT_FEEDBACK_MAX_TURNS,
    answersPerWindow,
    ignoreBackoffStreak,
    rateTipWindowStartHour: DEFAULT_RATE_TIP_WINDOW_START_HOUR,
    rateTipWindowEndHour: DEFAULT_RATE_TIP_WINDOW_END_HOUR,
    answeredInWindow: recent.length,
    consecutiveIgnored,
    backoffActive,
    backoffRemainingMs,
    cooldownRemainingMs,
    rateTipShownToday,
    rateTipWindowHour,
  };
}
