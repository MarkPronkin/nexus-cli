import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
  DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  DEFAULT_FEEDBACK_MAX_TURNS,
  DEFAULT_FEEDBACK_MIN_TURNS,
  DEFAULT_RATE_TIP_WINDOW_END_HOUR,
  DEFAULT_RATE_TIP_WINDOW_START_HOUR,
  FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS,
  FEEDBACK_MAX_RETAINED_SESSIONS,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_RATE_TIP_COMPACT,
  FEEDBACK_RATE_TIP_HEADLINE,
  FEEDBACK_SESSION_TTL_MS,
  MAX_FEEDBACK_COOLDOWN_MINUTES,
  MIN_FEEDBACK_COOLDOWN_MINUTES,
  applyActiveFeedbackNudge,
  applyRateTipShown,
  applySessionRated,
  assignDailyRateTipWindow,
  evaluateActiveFeedbackNudge,
  evaluateRateTip,
  formatRateTipHour,
  formatRateTipWindowLabel,
  isFeedbackSilencedByEnv,
  isValidLocalDayKey,
  isValidRateTipWindowHour,
  localDayKeyFromMs,
  localHourFromMs,
  normalizeFeedbackSettings,
  normalizeFeedbackState,
  parseFeedbackCooldownMinutes,
  pickFeedbackTurnTarget,
  pickRateTipWindowHour,
  pruneFeedbackSessions,
  resolveFeedbackCooldownMinutes,
  summarizeFeedbackActivity,
} from "../../lib/ratings/feedback-mode.mjs";
import {
  feedbackStateLockPath,
  feedbackStatePath,
  readBoundedRegularJson,
  readFeedbackConfig,
  readFeedbackState,
  recordClaudeActiveFeedbackNudge,
  recordClaudeSessionRated,
  withFeedbackStateLock,
} from "../../lib/ratings/feedback-store.mjs";
import {
  GLOBAL_CONFIG_MAX_BYTES,
  globalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
} from "../../lib/config/global-config.mjs";
import { withTempHome } from "../helpers.mjs";

const BASE_NOW = Date.parse("2026-06-15T14:00:00Z");

describe("feedback-mode settings, cooldown parsing, and random turn target", () => {
  it("defaults to off with 60-minute cooldown window on missing or malformed config", () => {
    for (const bad of [null, undefined, "", 42, [], { enabled: "true", cooldownMinutes: "bad" }]) {
      assert.deepEqual(normalizeFeedbackSettings(bad), {
        enabled: false,
        cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
      });
    }
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 30 }), {
      enabled: true,
      cooldownMinutes: 30,
    });
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 0 }), {
      enabled: true,
      cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    });
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 2000 }), {
      enabled: true,
      cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    });
  });

  it("parses whole-number cooldown minutes in [1, 1440] and rejects invalid values", () => {
    assert.equal(parseFeedbackCooldownMinutes("1"), MIN_FEEDBACK_COOLDOWN_MINUTES);
    assert.equal(parseFeedbackCooldownMinutes(" 45 "), 45);
    assert.equal(parseFeedbackCooldownMinutes(MAX_FEEDBACK_COOLDOWN_MINUTES), MAX_FEEDBACK_COOLDOWN_MINUTES);
    for (const bad of ["", "0", "-5", "1441", "30.5", "abc", "10m", NaN, Infinity, null]) {
      assert.throws(() => parseFeedbackCooldownMinutes(bad), /--cooldown must be a whole number/);
    }
  });

  it("prefers valid NEXUS_FEEDBACK_COOLDOWN_MIN env override and ignores invalid values", () => {
    const settings = { enabled: true, cooldownMinutes: 90 };
    assert.equal(resolveFeedbackCooldownMinutes(settings, {}), 90);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "15" }), 15);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "0" }), 90);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "invalid" }), 90);
  });

  it("honors NEXUS_RATINGS=0 and NEXUS_RATE_REMINDER=0 kill switches", () => {
    assert.equal(isFeedbackSilencedByEnv({}), false);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATINGS: "1", NEXUS_RATE_REMINDER: "1" }), false);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATINGS: "0" }), true);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATE_REMINDER: "0" }), true);
  });

  it("picks a uniform random turn target in [2, 5] with a 4/window answered cap", () => {
    assert.equal(DEFAULT_FEEDBACK_MIN_TURNS, 2);
    assert.equal(DEFAULT_FEEDBACK_MAX_TURNS, 5);
    assert.equal(DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW, 4);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0 }), 2);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.25 }), 3);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.5 }), 4);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.75 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.999999 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => 1 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => -0.5 }), 2);
  });
});

describe("feedback-mode active survey state machine", () => {
  const onSettings = { enabled: true, cooldownMinutes: 60 };

  it("blocks when disabled, silenced, non-Auto, missing session, or below turn target", () => {
    const base = {
      settings: onSettings,
      state: normalizeFeedbackState(null),
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 4,
      minTurns: 4,
      now: BASE_NOW,
    };
    assert.equal(evaluateActiveFeedbackNudge({ ...base, settings: { enabled: false, cooldownMinutes: 60 } }).reason, "disabled");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, env: { NEXUS_RATINGS: "0" } }).reason, "silenced");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, env: { NEXUS_RATE_REMINDER: "0" } }).reason, "silenced");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, isAutoSession: false }).reason, "not-auto");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, sessionId: "" }).reason, "no-session");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, completedTurns: 0 }).reason, "below-min-turns");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, completedTurns: 3 }).reason, "below-min-turns");
    assert.deepEqual(evaluateActiveFeedbackNudge(base), { shouldNudge: true, reason: "eligible", remainingMs: 0 });
  });

  it("has no cooldown between individual surveys until 4 are answered in the rolling window, with no daily cap", () => {
    let state = normalizeFeedbackState(null);
    let t = BASE_NOW;

    // First 4 answered surveys have zero cooldown gap between them (even 30 seconds apart in the same session).
    for (let i = 1; i <= DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW; i += 1) {
      const check = evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-1",
        isAutoSession: true,
        completedTurns: 3,
        now: t,
      });
      assert.equal(check.shouldNudge, true, `survey #${i}`);
      state = applyActiveFeedbackNudge(state, { sessionId: "sess-1", now: t, cooldownMinutes: 60 });
      state = applySessionRated(state, { sessionId: "sess-1", grade: i % 2 ? "good" : "bad", now: t + 5_000 });
      t += 30_000;
    }

    // 5th survey within the 60-minute rolling window enters cooldown until the oldest of the 4 ages out.
    const blocked = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 5,
      now: BASE_NOW + 20 * 60_000,
    });
    assert.equal(blocked.shouldNudge, false);
    assert.equal(blocked.reason, "cooldown");
    assert.equal(blocked.remainingMs, (BASE_NOW + 5_000 + 60 * 60_000) - (BASE_NOW + 20 * 60_000));

    // Tuning --cooldown down reacts immediately.
    const tuned = evaluateActiveFeedbackNudge({
      settings: { enabled: true, cooldownMinutes: 15 },
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 3,
      now: BASE_NOW + 20 * 60_000,
    });
    assert.equal(tuned.shouldNudge, true);

    // Once the oldest of the 4 rolls past 60 minutes, surveys resume (no daily cap!).
    const resumed = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 3,
      now: BASE_NOW + 5_000 + 60 * 60_000,
    });
    assert.equal(resumed.shouldNudge, true);

    // Answering 8 ratings across 2 hours continues cleanly with no daily cap.
    t = BASE_NOW + 62 * 60_000;
    for (let i = 5; i <= 8; i += 1) {
      assert.equal(
        evaluateActiveFeedbackNudge({
          settings: onSettings,
          state,
          sessionId: "sess-2",
          isAutoSession: true,
          completedTurns: 3,
          now: t,
        }).shouldNudge,
        true,
      );
      state = applySessionRated(state, { sessionId: "sess-2", grade: "good", now: t });
      t += 60_000;
    }
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-2",
        isAutoSession: true,
        completedTurns: 3,
        now: t,
      }).reason,
      "cooldown",
    );
  });

  it("pauses for one cooldown window after 3 consecutive ignored surveys and resets on rating or expiry", () => {
    let state = normalizeFeedbackState(null);
    let t = BASE_NOW;
    for (let i = 1; i <= DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK; i += 1) {
      assert.equal(
        evaluateActiveFeedbackNudge({
          settings: { enabled: true, cooldownMinutes: 60 },
          state,
          sessionId: `sess-${i}`,
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 3,
          now: t,
        }).shouldNudge,
        true,
      );
      state = applyActiveFeedbackNudge(state, { sessionId: `sess-${i}`, now: t, cooldownMinutes: 60 });
      t += 60_000;
    }
    assert.equal(state.consecutiveIgnored, DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK);
    const lastNudgeAt = BASE_NOW + 2 * 60_000;
    assert.equal(state.backoffUntil, lastNudgeAt + 60 * 60_000);

    const backedOff = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-4",
      isAutoSession: true,
      completedTurns: 4,
      minTurns: 2,
      now: lastNudgeAt + 10 * 60_000,
    });
    assert.equal(backedOff.shouldNudge, false);
    assert.equal(backedOff.reason, "ignore-backoff");
    assert.equal(backedOff.remainingMs, 50 * 60_000);

    // Rating immediately clears ignore backoff.
    const afterRate = applySessionRated(state, { sessionId: "sess-3", grade: "good", now: lastNudgeAt + 11 * 60_000 });
    assert.equal(afterRate.consecutiveIgnored, 0);
    assert.equal(afterRate.backoffUntil, 0);
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterRate,
        sessionId: "sess-4",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: lastNudgeAt + 12 * 60_000,
      }).shouldNudge,
      true,
    );

    // Without rating, backoff expires after one window and resets ignore streak on the next nudge.
    const afterExpiry = lastNudgeAt + 60 * 60_000;
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-5",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: afterExpiry,
      }).shouldNudge,
      true,
    );
    const nextNudge = applyActiveFeedbackNudge(state, { sessionId: "sess-5", now: afterExpiry, cooldownMinutes: 60 });
    assert.equal(nextNudge.consecutiveIgnored, 1);
    assert.equal(nextNudge.backoffUntil, 0);
  });

  it("handles small backward clock skew defensively and self-heals huge clock jumps", () => {
    let state = normalizeFeedbackState(null);
    for (let i = 0; i < 4; i += 1) {
      state = applySessionRated(state, { sessionId: "s", grade: "good", now: BASE_NOW + i * 1000 });
    }
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "s",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: BASE_NOW - 10_000,
      }).reason,
      "cooldown",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "s",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: BASE_NOW - 48 * 60 * 60_000,
      }).shouldNudge,
      true,
    );
  });

  it("prunes expired sessions and caps retained sessions to 200", () => {
    const sessions = {
      expired: { nudgedAt: BASE_NOW - FEEDBACK_SESSION_TTL_MS - 1000, ratedAt: 0, grade: "" },
    };
    for (let i = 0; i < FEEDBACK_MAX_RETAINED_SESSIONS + 25; i += 1) {
      sessions[`s-${i}`] = { nudgedAt: BASE_NOW - i * 1000, ratedAt: 0, grade: "" };
    }
    const pruned = pruneFeedbackSessions(sessions, BASE_NOW);
    assert.equal(pruned.expired, undefined);
    assert.equal(Object.keys(pruned).length, FEEDBACK_MAX_RETAINED_SESSIONS);
    assert.ok(pruned["s-0"]);
    assert.equal(pruned[`s-${FEEDBACK_MAX_RETAINED_SESSIONS + 10}`], undefined);
  });
});

describe("daily dismiss-only /rate tip", () => {
  const onSettings = { enabled: true, cooldownMinutes: 60 };
  const offSettings = { enabled: false, cooldownMinutes: 60 };
  const day1 = "2026-06-15";
  const day2 = "2026-06-16";

  it("picks a uniform random 1-hour window in [9, 17] and validates local day/hour keys", () => {
    assert.equal(DEFAULT_RATE_TIP_WINDOW_START_HOUR, 9);
    assert.equal(DEFAULT_RATE_TIP_WINDOW_END_HOUR, 18);
    assert.equal(pickRateTipWindowHour({ random: () => 0 }), 9);
    assert.equal(pickRateTipWindowHour({ random: () => 0.5 }), 13);
    assert.equal(pickRateTipWindowHour({ random: () => 0.999999 }), 17);
    assert.equal(pickRateTipWindowHour({ random: () => 1 }), 17);
    assert.equal(pickRateTipWindowHour({ random: () => -0.5 }), 9);
    assert.equal(isValidLocalDayKey("2026-06-15"), true);
    assert.equal(isValidLocalDayKey("2026-6-15"), false);
    assert.equal(isValidLocalDayKey(""), false);
    assert.equal(isValidLocalDayKey("2026-04-16\n"), false);
    assert.equal(isValidLocalDayKey("2026-04-16\r\n"), false);
    assert.equal(isValidLocalDayKey("2026-04-16\r"), false);
    assert.equal(isValidLocalDayKey("2026-04-16\u2028"), false);
    assert.equal(isValidRateTipWindowHour(8), false);
    assert.equal(isValidRateTipWindowHour(9), true);
    assert.equal(isValidRateTipWindowHour(17), true);
    assert.equal(isValidRateTipWindowHour(18), false);
    const localSample = new Date(2026, 5, 15, 14, 30, 0, 0).getTime();
    assert.equal(localDayKeyFromMs(localSample), "2026-06-15");
    assert.equal(localHourFromMs(localSample), 14);
  });

  it("requires feedback mode on and fires at most once per day during the day's randomly assigned 1-hour window (9am-6pm)", () => {
    const empty = normalizeFeedbackState(null);
    const assigned = assignDailyRateTipWindow(empty, { localDay: day1, random: () => 0.5 });
    assert.equal(assigned.changed, true);
    assert.equal(assigned.state.rateTipWindowDay, day1);
    assert.equal(assigned.state.rateTipWindowHour, 13);

    // Assigning again on the same day keeps the already-picked hour stable.
    const reassigned = assignDailyRateTipWindow(assigned.state, { localDay: day1, random: () => 0 });
    assert.equal(reassigned.changed, false);
    assert.equal(reassigned.state.rateTipWindowHour, 13);

    // Feedback off (explicit or default/omitted) always disables the daily tip.
    assert.equal(
      evaluateRateTip({
        settings: offSettings,
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }).reason,
      "disabled",
    );
    assert.equal(
      evaluateRateTip({
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }).reason,
      "disabled",
    );

    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: assigned.state,
        isAutoSession: false,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }).reason,
      "not-auto",
    );
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 0,
        localDay: day1,
        localHour: 13,
      }).reason,
      "below-min-turns",
    );
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
        env: { NEXUS_RATE_REMINDER: "0" },
      }).reason,
      "silenced",
    );
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
        env: { NEXUS_RATINGS: "0" },
      }).reason,
      "silenced",
    );

    // Outside 9am-6pm, unassigned, or wrong hour of the day never shows.
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: empty,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }).reason,
      "outside-window",
    );
    for (const wrongHour of [0, 8, 9, 12, 14, 17, 18, 23]) {
      assert.equal(
        evaluateRateTip({
          settings: onSettings,
          state: assigned.state,
          isAutoSession: true,
          completedTurns: 1,
          localDay: day1,
          localHour: wrongHour,
        }).reason,
        "outside-window",
        `hour=${wrongHour}`,
      );
    }

    // Eligible inside the assigned 1-hour window.
    assert.deepEqual(
      evaluateRateTip({
        settings: onSettings,
        state: assigned.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }),
      { shouldShow: true, reason: "eligible", remainingMs: 0 },
    );

    // Once shown today, never shows again on the same local day.
    const shown = applyRateTipShown(assigned.state, { now: BASE_NOW, localDay: day1 });
    assert.equal(shown.lastRateTipAt, BASE_NOW);
    assert.equal(shown.lastRateTipDay, day1);
    assert.deepEqual(
      evaluateRateTip({
        settings: onSettings,
        state: shown,
        isAutoSession: true,
        completedTurns: 2,
        localDay: day1,
        localHour: 13,
      }),
      { shouldShow: false, reason: "shown-today", remainingMs: 0 },
    );

    // Next local day gets a fresh random window and becomes eligible during that hour.
    const nextDay = assignDailyRateTipWindow(shown, { localDay: day2, random: () => 0 });
    assert.equal(nextDay.changed, true);
    assert.equal(nextDay.state.rateTipWindowDay, day2);
    assert.equal(nextDay.state.rateTipWindowHour, 9);
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: nextDay.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day2,
        localHour: 13,
      }).reason,
      "outside-window",
    );
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: nextDay.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day2,
        localHour: 9,
      }).shouldShow,
      true,
    );
  });

  it("backfills lastRateTipDay from legacy lastRateTipAt on upgrade", () => {
    const todayAt10 = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();
    const yesterdayAt10 = new Date(2026, 5, 14, 10, 0, 0, 0).getTime();
    const todayKey = localDayKeyFromMs(todayAt10);
    const yesterdayKey = localDayKeyFromMs(yesterdayAt10);

    const legacySameDay = normalizeFeedbackState({
      lastRateTipAt: todayAt10,
      rateTipWindowDay: todayKey,
      rateTipWindowHour: 13,
    });
    assert.equal(legacySameDay.lastRateTipDay, todayKey);
    assert.deepEqual(legacySameDay.rateTipShownDays, [todayKey]);
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: { lastRateTipAt: todayAt10, rateTipWindowDay: todayKey, rateTipWindowHour: 13 },
        isAutoSession: true,
        completedTurns: 1,
        localDay: todayKey,
        localHour: 13,
      }).reason,
      "shown-today",
    );
    assert.equal(
      summarizeFeedbackActivity(
        { lastRateTipAt: todayAt10 },
        { settings: onSettings, now: todayAt10 + 60_000, localDay: todayKey },
      ).rateTipShownToday,
      true,
    );

    const legacyPrevDay = normalizeFeedbackState({
      lastRateTipAt: yesterdayAt10,
      rateTipWindowDay: todayKey,
      rateTipWindowHour: 13,
    });
    assert.equal(legacyPrevDay.lastRateTipDay, yesterdayKey);
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: legacyPrevDay,
        isAutoSession: true,
        completedTurns: 1,
        localDay: todayKey,
        localHour: 13,
      }).shouldShow,
      true,
    );
    assert.equal(
      summarizeFeedbackActivity(
        { lastRateTipAt: yesterdayAt10 },
        { settings: onSettings, now: todayAt10, localDay: todayKey },
      ).rateTipShownToday,
      false,
    );
  });

  it("preserves recent tip days and assigned windows when revisiting an earlier date and bounds history", () => {
    let state = normalizeFeedbackState(null);
    state = assignDailyRateTipWindow(state, { localDay: day1, windowHour: 13 }).state;
    state = applyRateTipShown(state, { now: BASE_NOW, localDay: day1 });
    state = assignDailyRateTipWindow(state, { localDay: day2, windowHour: 9 }).state;
    state = applyRateTipShown(state, { now: BASE_NOW + 86_400_000, localDay: day2 });

    const revisitAssign = assignDailyRateTipWindow(state, { localDay: day1, windowHour: 17 });
    assert.equal(revisitAssign.changed, false);
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: revisitAssign.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 13,
      }).reason,
      "shown-today",
    );
    const revisitSummary = summarizeFeedbackActivity(revisitAssign.state, {
      settings: onSettings,
      now: BASE_NOW,
      localDay: day1,
    });
    assert.equal(revisitSummary.rateTipShownToday, true);
    assert.equal(revisitSummary.rateTipWindowHour, 13);

    let unshownState = normalizeFeedbackState(null);
    unshownState = assignDailyRateTipWindow(unshownState, { localDay: day1, windowHour: 15 }).state;
    unshownState = assignDailyRateTipWindow(unshownState, { localDay: day2, windowHour: 10 }).state;
    const revisitUnshown = assignDailyRateTipWindow(unshownState, { localDay: day1, windowHour: 11 });
    assert.equal(revisitUnshown.changed, false);
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: revisitUnshown.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 11,
      }).reason,
      "outside-window",
    );
    assert.equal(
      evaluateRateTip({
        settings: onSettings,
        state: revisitUnshown.state,
        isAutoSession: true,
        completedTurns: 1,
        localDay: day1,
        localHour: 15,
      }).shouldShow,
      true,
    );

    let bounded = normalizeFeedbackState(null);
    for (let i = 1; i <= FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS + 3; i += 1) {
      const dayKey = `2026-06-${String(i).padStart(2, "0")}`;
      bounded = assignDailyRateTipWindow(bounded, { localDay: dayKey, windowHour: 9 + (i % 9) }).state;
      bounded = applyRateTipShown(bounded, { now: BASE_NOW + i * 86_400_000, localDay: dayKey });
    }
    assert.equal(bounded.rateTipShownDays.length, FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
    assert.equal(bounded.rateTipWindows.length, FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
    assert.equal(bounded.rateTipShownDays[0], "2026-06-04");
    assert.equal(bounded.rateTipWindows[0].day, "2026-06-04");
  });

  it("formats rate-tip hours and window labels from bounds constants", () => {
    assert.equal(formatRateTipHour(0), "12am");
    assert.equal(formatRateTipHour(9), "9am");
    assert.equal(formatRateTipHour(12), "12pm");
    assert.equal(formatRateTipHour(13), "1pm");
    assert.equal(formatRateTipHour(18), "6pm");
    assert.equal(formatRateTipHour(23), "11pm");
    assert.equal(formatRateTipWindowLabel(), "9am-6pm");
    assert.equal(formatRateTipWindowLabel(13, 14), "1pm-2pm");
    assert.equal(formatRateTipWindowLabel(9, 18, { separator: " and " }), "9am and 6pm");
  });
});

describe("feedback-mode prompt hint, tip copy, and summary", () => {
  it("exports concise copy without emdashes", () => {
    assert.equal(FEEDBACK_PROMPT_HINT, "/rate good|bad");
    assert.match(FEEDBACK_RATE_TIP_HEADLINE, /\/rate good\|bad/);
    assert.match(FEEDBACK_RATE_TIP_COMPACT, /\/rate good\|bad/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_HEADLINE, /[\r\n—]/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_COMPACT, /[\r\n—]/);
  });

  it("summarizes rolling window activity cleanly for status output", () => {
    const localNow = new Date(2026, 5, 15, 14, 0, 0, 0).getTime();
    const todayKey = localDayKeyFromMs(localNow);
    let state = normalizeFeedbackState(null);
    state = assignDailyRateTipWindow(state, { localDay: todayKey, random: () => 0.5 }).state;
    state = applySessionRated(state, { sessionId: "s1", grade: "good", now: localNow });
    state = applySessionRated(state, { sessionId: "s1", grade: "bad", now: localNow + 5 * 60_000 });
    state = applySessionRated(state, { sessionId: "s2", grade: "good", now: localNow + 8 * 60_000 });
    state = applySessionRated(state, { sessionId: "s2", grade: "good", now: localNow + 10 * 60_000 });
    state = applyRateTipShown(state, { now: localNow + 10 * 60_000, localDay: todayKey });

    const summary = summarizeFeedbackActivity(state, {
      settings: { enabled: true, cooldownMinutes: 60 },
      now: localNow + 15 * 60_000,
      env: { NEXUS_FEEDBACK_COOLDOWN_MIN: "30" },
    });
    assert.equal(summary.enabled, true);
    assert.equal(summary.cooldownMinutes, 60);
    assert.equal(summary.cooldownEnvOverride, 30);
    assert.equal(summary.effectiveCooldownMinutes, 30);
    assert.equal(summary.answeredInWindow, 4);
    assert.equal(summary.cooldownRemainingMs, 15 * 60_000);
    assert.equal(summary.backoffActive, false);
    assert.equal(summary.rateTipShownToday, true);
    assert.equal(summary.rateTipWindowHour, 13);
    assert.equal(summary.rateTipWindowStartHour, DEFAULT_RATE_TIP_WINDOW_START_HOUR);
    assert.equal(summary.rateTipWindowEndHour, DEFAULT_RATE_TIP_WINDOW_END_HOUR);
  });
});

describe("feedback-store persistence", () => {
  it("handles missing or corrupt state safely and persists nudge + rating atomically", async () => {
    await withTempHome("feedback-store", async (home) => {
      assert.deepEqual(await readFeedbackConfig(home), {
        enabled: false,
        cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
      });
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 25 } });
      assert.deepEqual(await readFeedbackConfig(home), { enabled: true, cooldownMinutes: 25 });

      const statePath = feedbackStatePath(home);
      await mkdir(path.dirname(statePath), { recursive: true });
      await writeFile(statePath, "{corrupt json", "utf8");
      assert.deepEqual((await readFeedbackState(home)).ratedTimestamps, []);

      await recordClaudeActiveFeedbackNudge(home, { sessionId: "sess-a", now: BASE_NOW, cooldownMinutes: 25 });
      const afterNudge = await readFeedbackState(home);
      assert.equal(afterNudge.consecutiveIgnored, 1);
      assert.equal(afterNudge.sessions["sess-a"]?.nudgedAt, BASE_NOW);

      await recordClaudeSessionRated(home, { sessionId: "sess-a", grade: "good", now: BASE_NOW + 5000 });
      const afterRate = await readFeedbackState(home);
      assert.equal(afterRate.consecutiveIgnored, 0);
      assert.equal(afterRate.backoffUntil, 0);
      assert.deepEqual(afterRate.ratedTimestamps, [BASE_NOW + 5000]);
      assert.equal(afterRate.sessions["sess-a"]?.grade, "good");
      assert.equal(afterRate.sessions["sess-a"]?.ratedAt, BASE_NOW + 5000);
    });
  });

  it("serializes concurrent feedback-state updates via lockfile, recovers stale locks, and refuses symlinks", async () => {
    await withTempHome("feedback-store-lock", async (home) => {
      // Concurrent ratings and nudges never clobber each other's updates.
      const ops = [
        recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good", now: BASE_NOW + 1_000 }),
        recordClaudeSessionRated(home, { sessionId: "sess-2", grade: "bad", now: BASE_NOW + 2_000 }),
        recordClaudeActiveFeedbackNudge(home, { sessionId: "sess-3", now: BASE_NOW + 3_000, cooldownMinutes: 60 }),
        recordClaudeSessionRated(home, { sessionId: "sess-4", grade: "good", now: BASE_NOW + 4_000 }),
      ];
      const results = await Promise.all(ops);
      assert.deepEqual(results, [true, true, true, true]);
      const merged = await readFeedbackState(home);
      assert.equal(merged.ratedTimestamps.length, 3);
      assert.equal(merged.sessions["sess-1"]?.grade, "good");
      assert.equal(merged.sessions["sess-2"]?.grade, "bad");
      assert.equal(merged.sessions["sess-3"]?.nudgedAt, BASE_NOW + 3_000);
      assert.equal(merged.sessions["sess-4"]?.grade, "good");

      // A stale lock left by a crashed process is cleared safely and the update succeeds.
      const lockPath = feedbackStateLockPath(home);
      await writeFile(lockPath, `${JSON.stringify({ token: "dead-proc", createdAt: Date.now() - 60_000 })}\n`, "utf8");
      const recovered = await recordClaudeSessionRated(home, {
        sessionId: "sess-5",
        grade: "good",
        now: BASE_NOW + 5_000,
      });
      assert.equal(recovered, true);
      assert.equal((await readFeedbackState(home)).sessions["sess-5"]?.grade, "good");

      // A fresh lock held by another process blocks writes until released or timed out.
      let releaseHolder;
      let holderPromise;
      const holderReady = new Promise((resolve) => {
        holderPromise = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releaseHolder = done; });
        });
      });
      await holderReady;
      const timedOut = await recordClaudeSessionRated(home, {
        sessionId: "sess-blocked",
        grade: "bad",
        now: BASE_NOW + 6_000,
        lockOptions: { waitMs: 40, retryMs: 10 },
      });
      assert.equal(timedOut, false);
      releaseHolder();
      await holderPromise;

      // Symlinked lockfile is refused without unlinking or following the target.
      const decoy = path.join(home, ".nexus", "decoy.txt");
      await writeFile(decoy, "keep", "utf8");
      await symlink(decoy, lockPath);
      const blockedBySymlink = await recordClaudeSessionRated(home, {
        sessionId: "sess-sym",
        grade: "good",
        now: BASE_NOW + 7_000,
      });
      assert.equal(blockedBySymlink, false);
      assert.equal(await readFile(decoy, "utf8"), "keep");
    });
  });

  it("readBoundedRegularJson uses O_NOFOLLOW, checks handle.stat(), and bounds growing reads", async () => {
    await withTempHome("feedback-bounded-read", async (home) => {
      const dir = path.join(home, ".nexus");
      await mkdir(dir, { recursive: true });

      const regularPath = path.join(dir, "regular.json");
      await writeFile(regularPath, JSON.stringify({ ok: true }), "utf8");
      assert.deepEqual(await readBoundedRegularJson(regularPath, 1024), { ok: true });

      const oversizedPath = path.join(dir, "oversized.json");
      await writeFile(oversizedPath, JSON.stringify({ pad: "x".repeat(2048) }), "utf8");
      assert.equal(await readBoundedRegularJson(oversizedPath, 1024), null);

      assert.equal(await readBoundedRegularJson(dir, 1024), null);

      if (process.platform !== "win32") {
        const linkPath = path.join(dir, "link.json");
        await symlink(regularPath, linkPath);
        assert.equal(await readBoundedRegularJson(linkPath, 1024), null);
      }

      let observedFlags = 0;
      let totalRead = 0;
      let closed = false;
      const result = await readBoundedRegularJson(regularPath, 100, {
        async openFn(_filePath, flags) {
          observedFlags = flags;
          return {
            async stat() {
              return { isFile: () => true, size: 16 };
            },
            async read(buffer, offset, length) {
              const step = Math.min(length, 40);
              buffer.fill("a", offset, offset + step);
              totalRead += step;
              return { bytesRead: step, buffer };
            },
            async close() {
              closed = true;
            },
          };
        },
      });
      assert.equal(result, null);
      assert.equal(totalRead, 101);
      assert.equal(closed, true);
      if (process.platform !== "win32" && fsConstants.O_NOFOLLOW) {
        assert.ok((observedFlags & fsConstants.O_NOFOLLOW) !== 0);
      }
    });
  });

  it("keeps readGlobalConfig and readFeedbackConfig aligned for configs larger than 128 KiB", async () => {
    await withTempHome("feedback-large-config", async (home) => {
      const cfgPath = globalConfigPath(home);
      await mkdir(path.dirname(cfgPath), { recursive: true });

      const largeValid = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(200 * 1024),
      });
      assert.ok(Buffer.byteLength(largeValid, "utf8") > 128 * 1024);
      assert.ok(Buffer.byteLength(largeValid, "utf8") < GLOBAL_CONFIG_MAX_BYTES);
      await writeFile(cfgPath, largeValid, "utf8");

      const globalCfg = await readGlobalConfig(home);
      const feedbackCfg = await readFeedbackConfig(home);
      assert.deepEqual(globalCfg.feedback, { enabled: true, cooldownMinutes: 25 });
      assert.deepEqual(feedbackCfg, { enabled: true, cooldownMinutes: 25 });

      const oversized = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(GLOBAL_CONFIG_MAX_BYTES + 1024),
      });
      await writeFile(cfgPath, oversized, "utf8");
      await assert.rejects(() => readGlobalConfig(home), /exceeds maximum size/);
      assert.deepEqual(await readFeedbackConfig(home), { enabled: false, cooldownMinutes: 60 });
    });
  });
});
