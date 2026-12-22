import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import {
  feedbackStateLockPath,
  readFeedbackState,
  recordClaudeSessionRated,
  withFeedbackStateLock,
} from "../../lib/ratings/feedback-store.mjs";
import { withTempHome } from "../helpers.mjs";
import {
  FEEDBACK_BANNER_HEADLINE,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_RATE_TIP_COMPACT,
  FEEDBACK_RATE_TIP_HEADLINE,
  FEEDBACK_RATED_FLASH_MS,
  FEEDBACK_RENDER_CLOCK_TIMEOUT_MS,
  FEEDBACK_STATE_FILE,
  FEEDBACK_STATE_LOCK_STALE_MS,
  FEEDBACK_WATCH_INTERVAL_MS,
  FEEDBACK_WATCH_MAX_MS,
  MAX_FEEDBACK_CONFIG_BYTES,
  RATE_COMMAND_MARKER,
  applyActiveFeedbackNudge,
  applyFeedbackRated,
  applyRateTipShown,
  assignDailyRateTipWindow,
  bumpFeedbackGeneration,
  claimAndPersistFeedbackPrompt,
  evaluateActiveFeedbackNudge,
  evaluateRateTip,
  feedbackConversationSeen,
  feedbackSessionEnded,
  formatFeedbackRatedNotice,
  formatFeedbackSubmitError,
  localDayKeyFromMs,
  isCountableFeedbackTurn,
  isFeedbackBannerSuppressed,
  isModFsNotFoundError,
  isNexusRateCommandActive,
  isRatePromptText,
  isRateTipPromptActive,
  isWithinRateTipWindow,
  msUntilRateTipWindowEnd,
  newFeedbackLifecycle,
  newFeedbackSession,
  normalizeFeedbackGatewayUrl,
  normalizeFeedbackState,
  persistModFeedbackRated,
  pickFeedbackTurnTarget,
  readBoundedClockNow,
  readModFeedbackSettings,
  readModFeedbackState,
  recordAbovePromptRender,
  resetFeedbackSurveyCounter,
  resolveFeedbackModelIsAuto,
  resolveVisibleFeedbackPrompt,
  revertRateTipShown,
  shouldClearBannerOnPromptSubmit,
  showsFeedbackPrompt,
  submitFeedbackRating,
  writeModFeedbackStateAtomic,
} from "../../mods/ultrafast-fireworks/hooks/feedback.mjs";
import { createFeedbackHooks } from "../../mods/ultrafast-fireworks/hooks/feedback-hooks.mjs";
import { fireworksKeyFromEnv } from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { sessionModel } from "../../mods/ultrafast-fireworks/hooks/session.mjs";

// 9:00 AM local time so random=() => 0 (which picks hour 9) is inside the 9am-10am window in any timezone.
const NOW = new Date(2026, 5, 15, 9, 0, 0, 0).getTime();
const NOW_DAY = localDayKeyFromMs(NOW);

function makeDiskModFs() {
  let nextVersion = 1;
  const versions = new Map();
  return {
    async read(filePath) {
      return readFile(filePath, "utf8");
    },
    async stat(filePath) {
      try {
        const info = await lstat(filePath);
        return {
          kind: info.isDirectory() ? "dir" : info.isFile() ? "file" : "other",
          size: info.size,
          mtimeMs: info.mtimeMs,
          isLink: info.isSymbolicLink(),
          version: versions.get(filePath) ?? 1,
        };
      } catch (error) {
        if (error?.code === "ENOENT") {
          const rpcErr = new Error(`nexus-ultrafast: $.fs.stat(${filePath}) failed: ENOENT`);
          rpcErr.name = "HooksError";
          throw rpcErr;
        }
        throw error;
      }
    },
    async exists(filePath) {
      try {
        await lstat(filePath);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
      }
    },
    async write(filePath, data, options) {
      await mkdir(path.dirname(filePath), { recursive: true });
      if (options?.ifVersion === 0) {
        try {
          const handle = await open(
            filePath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
            0o600,
          );
          try {
            await handle.writeFile(data, "utf8");
          } finally {
            await handle.close();
          }
          const version = nextVersion++;
          versions.set(filePath, version);
          return { isSet: true, version };
        } catch (error) {
          if (error?.code === "EEXIST") {
            return { isSet: false, version: versions.get(filePath) ?? 1 };
          }
          throw error;
        }
      }
      await writeFile(filePath, data, "utf8");
      const version = nextVersion++;
      versions.set(filePath, version);
      return { isSet: true, version };
    },
    async rename(from, to) {
      await mkdir(path.dirname(to), { recursive: true });
      await rename(from, to);
    },
    async remove(filePath, options) {
      if (options?.ifVersion !== undefined) {
        const current = versions.get(filePath) ?? 0;
        if (current !== options.ifVersion) {
          return { isDeleted: false, version: current };
        }
      }
      try {
        await unlink(filePath);
        versions.delete(filePath);
        return { isDeleted: true, version: 0 };
      } catch (error) {
        if (error?.code === "ENOENT") return { isDeleted: false, version: 0 };
        throw error;
      }
    },
  };
}

function createFakeFeedbackEngine({
  home,
  now = NOW,
  sessionId = "sess-1",
  model = "auto",
  env = {},
  settings = {},
  fetchImpl = async () => ({ ok: true, status: 200, headers: new Headers() }),
  atoms = new Map(),
  bannerTimerActive = () => false,
  omitFsStat = false,
  omitFsRename = false,
  omitFsRemove = false,
  omitFsExists = false,
  sessionModelRead,
  userKeyImpl,
} = {}) {
  let clockNow = now;
  let currentSessionId = sessionId;
  let currentModel = model;
  const envMap = {
    HOME: home,
    CLAUDE_CODE_ENTRYPOINT: "cli",
    FIREWORKS_API_KEY: "fw_test_key",
    ...env,
  };
  const settingsBySource = {
    user: {
      model: "auto",
      hooks: {
        UserPromptSubmit: [{ hooks: [{ command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
      },
      ...settings.user,
    },
    project: settings.project ?? null,
    local: settings.local ?? null,
  };
  const toasts = [];
  const fetchCalls = [];
  const afterDelays = [];
  let nextTimerId = 1;
  const timers = new Map();

  const diskFs = makeDiskModFs();
  const fs = {
    read: diskFs.read,
    write: diskFs.write,
    ...(omitFsStat ? {} : { stat: diskFs.stat }),
    ...(omitFsRename ? {} : { rename: diskFs.rename }),
    ...(omitFsRemove ? {} : { remove: diskFs.remove }),
    ...(omitFsExists ? {} : { exists: diskFs.exists }),
  };
  const feedbackHint = { key: "feedbackHint", initial: "" };
  const feedbackPrompt = { key: "feedbackPrompt", initial: null };
  if (!atoms.has(feedbackHint.key)) atoms.set(feedbackHint.key, feedbackHint.initial);
  if (!atoms.has(feedbackPrompt.key)) atoms.set(feedbackPrompt.key, feedbackPrompt.initial);

  const read = async (_$, atom) => atoms.get(atom.key);
  const update = async (_$, atom, fn) => {
    atoms.set(atom.key, fn(atoms.get(atom.key)));
  };

  const sessionObj = {
    async id() {
      return currentSessionId;
    },
    async cwd() {
      return home;
    },
    async root() {
      return home;
    },
  };
  if (sessionModelRead === undefined) {
    sessionObj.model = async () => currentModel;
  } else if (typeof sessionModelRead === "function") {
    sessionObj.model = sessionModelRead;
  }

  const $ = {
    fs,
    env: {
      async get(name) {
        return envMap[name];
      },
    },
    session: sessionObj,
    settings: {
      async read({ source }) {
        return settingsBySource[source] ?? null;
      },
    },
    clock: {
      async now() {
        return clockNow;
      },
      after(ms, fn) {
        afterDelays.push(ms);
        const id = nextTimerId++;
        timers.set(id, { id, kind: "after", dueAt: clockNow + ms, interval: 0, fn, active: true });
        return {
          cancel() {
            const entry = timers.get(id);
            if (entry) entry.active = false;
            timers.delete(id);
          },
        };
      },
      every(ms, fn) {
        const id = nextTimerId++;
        timers.set(id, { id, kind: "every", dueAt: clockNow + ms, interval: ms, fn, active: true });
        return {
          cancel() {
            const entry = timers.get(id);
            if (entry) entry.active = false;
            timers.delete(id);
          },
        };
      },
    },
    http: {
      async fetch(url, init) {
        fetchCalls.push({ url, init });
        return fetchImpl(url, init);
      },
    },
    ui: {
      toast(message) {
        toasts.push(message);
      },
    },
  };

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceTime(ms) {
    const target = clockNow + ms;
    while (true) {
      let nextEntry = null;
      for (const entry of timers.values()) {
        if (!entry.active || entry.dueAt > target) continue;
        if (!nextEntry || entry.dueAt < nextEntry.dueAt) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      clockNow = nextEntry.dueAt;
      if (nextEntry.kind === "after") {
        nextEntry.active = false;
        timers.delete(nextEntry.id);
      } else {
        nextEntry.dueAt += nextEntry.interval;
      }
      nextEntry.fn();
      await flushMicrotasks();
    }
    clockNow = target;
  }

  // Mirrors register.tsx's feedbackHost($) adapter: direct $.noun.event(...)
  // calls with no typeof/optional-chaining probes on $.noun.
  const host = {
    readHint: () => read($, feedbackHint),
    writeHint: (value) => update($, feedbackHint, () => value),
    readPrompt: () => read($, feedbackPrompt),
    writePrompt: (value) => update($, feedbackPrompt, () => value),
    readSessionModel: async () => {
      const outcome = {};
      const value = await sessionModel(() => $.session.model(), {
        after: (ms, fn) => $.clock.after(ms, fn),
        outcome,
      });
      return { model: value, why: outcome.why ?? "" };
    },
    userKey: (user, nowTs) => (
      userKeyImpl
        ? userKeyImpl($, user, nowTs)
        : Promise.resolve({ key: envMap.FIREWORKS_API_KEY ?? "", helperOutcome: "env" })
    ),
    env: {
      nexusTest: () => $.env.get("NEXUS_TEST"),
      entrypoint: () => $.env.get("CLAUDE_CODE_ENTRYPOINT"),
      ratings: () => $.env.get("NEXUS_RATINGS"),
      rateReminder: () => $.env.get("NEXUS_RATE_REMINDER"),
      cooldownMin: () => $.env.get("NEXUS_FEEDBACK_COOLDOWN_MIN"),
      anthropicModel: () => $.env.get("ANTHROPIC_MODEL"),
      home: () => $.env.get("HOME"),
      userProfile: () => $.env.get("USERPROFILE"),
      claudeConfigDir: () => $.env.get("CLAUDE_CONFIG_DIR"),
      mockUrl: () => $.env.get("NEXUS_ULTRAFAST_MOCK_URL"),
    },
    fs: {
      read: (filePath) => $.fs.read(filePath),
      write: (filePath, data, options) => (
        options?.ifVersion !== undefined
          ? $.fs.write(filePath, data, { ifVersion: options.ifVersion })
          : $.fs.write(filePath, data)
      ),
      stat: (filePath) => $.fs.stat(filePath),
      rename: (from, to) => $.fs.rename(from, to),
      remove: (filePath, options) => (
        options?.ifVersion !== undefined
          ? $.fs.remove(filePath, { ifVersion: options.ifVersion })
          : $.fs.remove(filePath)
      ),
      exists: (filePath) => $.fs.exists(filePath),
    },
    session: {
      id: () => $.session.id(),
      cwd: () => $.session.cwd(),
      root: () => $.session.root(),
    },
    settings: {
      readUser: () => $.settings.read({ source: "user" }),
      readProject: () => $.settings.read({ source: "project" }),
      readLocal: () => $.settings.read({ source: "local" }),
    },
    clock: {
      now: () => $.clock.now(),
      after: (ms, fn) => $.clock.after(ms, fn),
      every: (ms, fn) => $.clock.every(ms, fn),
    },
    http: {
      fetch: (url, init) => $.http.fetch(url, init),
    },
  };

  function createHooks({ random = () => 0 } = {}) {
    return createFeedbackHooks({
      isBannerTimerActive: bannerTimerActive,
      random,
    });
  }

  return {
    $,
    host,
    atoms,
    toasts,
    fetchCalls,
    afterDelays,
    getPrompt: () => atoms.get(feedbackPrompt.key),
    getHint: () => atoms.get(feedbackHint.key),
    setSessionId(nextId) {
      currentSessionId = nextId;
    },
    setModel(nextModel) {
      currentModel = nextModel;
    },
    setEnv(key, value) {
      if (value === undefined) delete envMap[key];
      else envMap[key] = value;
    },
    setNow(ts) {
      clockNow = ts;
    },
    advanceTime,
    createHooks,
  };
}

describe("the banner mod's feedback reminder helpers", () => {
  it("tracks auto turns and random 2-5 turn target per conversation and resets on /clear, /resume, or a new session id", () => {
    const session = newFeedbackSession(() => 0.5);
    assert.equal(session.nextSurveyTurns, 4);
    assert.equal(feedbackConversationSeen(session, "conv-1"), false);
    session.autoTurns = 3;
    session.turnsSinceSurvey = 3;

    assert.equal(feedbackConversationSeen(session, "conv-1"), false);
    assert.equal(session.autoTurns, 3);

    resetFeedbackSurveyCounter(session, () => 0);
    assert.equal(session.turnsSinceSurvey, 0);
    assert.equal(session.nextSurveyTurns, 2);

    assert.equal(feedbackConversationSeen(session, "conv-2", () => 0.9), true);
    assert.equal(session.conversationId, "conv-2");
    assert.equal(session.autoTurns, 0);
    assert.equal(session.turnsSinceSurvey, 0);
    assert.equal(session.nextSurveyTurns, 5);

    session.autoTurns = 2;
    session.turnsSinceSurvey = 2;
    assert.equal(feedbackSessionEnded(session, "logout"), false);
    assert.equal(session.autoTurns, 2);
    assert.equal(feedbackSessionEnded(session, "clear", () => 0.25), true);
    assert.deepEqual(session, newFeedbackSession(() => 0.25));
    session.autoTurns = 4;
    session.turnsSinceSurvey = 4;
    assert.equal(feedbackSessionEnded(session, "resume", () => 0.75), true);
    assert.deepEqual(session, newFeedbackSession(() => 0.75));
  });

  it("limits reminders strictly to Nexus Auto from live $.session.model() or config fallback only when API is unavailable", () => {
    assert.equal(resolveFeedbackModelIsAuto({ model: "auto[1m]", why: "ok", userSettingsModel: "example-model" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "example-model", why: "ok", userSettingsModel: "auto" }), false);

    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "timeout", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "no-clock", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "error", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "error", envModel: "auto[1m]" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "not-string", userSettingsModel: "auto" }), false);

    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", userSettingsModel: "auto" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", envModel: "auto[1m]" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", envModel: "example-model", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", userSettingsModel: "example-model" }), false);
  });

  it("skips subagent, aborted, error, synthetic, missing-usage, and zero-token turns when counting completed turns", () => {
    assert.equal(isCountableFeedbackTurn(undefined), true);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-1", reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 10, output_tokens: 25 } }), true);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-2", agentId: "sub-1", reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 10, output_tokens: 25 } }), false);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-3", reason: "answer", isAborted: false }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: true }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "error", isAborted: false }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: false, usage: { model: "<synthetic>", input_tokens: 0, output_tokens: 0 } }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 0, output_tokens: 0 } }), false);
  });

  it("detects /rate prompts and formats single-line banner copy without emdashes", () => {
    assert.equal(isRatePromptText("/rate good fast"), true);
    assert.equal(isRatePromptText("  /RATE bad"), true);
    assert.equal(isRatePromptText("/rate"), true);
    assert.equal(isRatePromptText("/rate-something"), false);
    assert.equal(isRatePromptText("please explain /rate"), false);
    assert.doesNotMatch(FEEDBACK_BANNER_HEADLINE, /[\r\n—]/);
    assert.doesNotMatch(FEEDBACK_BANNER_HEADLINE, /Feedback Mode/);
    assert.match(FEEDBACK_BANNER_HEADLINE, /Auto session/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_HEADLINE, /[\r\n—]/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_COMPACT, /[\r\n—]/);
    assert.match(FEEDBACK_RATE_TIP_HEADLINE, /\/rate good\|bad/);
    assert.match(FEEDBACK_RATE_TIP_COMPACT, /\/rate good\|bad/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_HEADLINE, /\[reason\]/);
    assert.doesNotMatch(FEEDBACK_RATE_TIP_COMPACT, /\[reason\]/);
    assert.equal(formatFeedbackRatedNotice("good"), "✓ Rated good. Thank you for your feedback ($0 tokens)");
    assert.equal(formatFeedbackRatedNotice("bad"), "✓ Rated bad. Thank you for your feedback ($0 tokens)");
    assert.equal(formatFeedbackRatedNotice(""), "✓ Rating recorded. Thank you for your feedback ($0 tokens)");
    assert.doesNotMatch(formatFeedbackRatedNotice("good"), /—/);
  });

  it("supports interactive surfaces (terminal, desktop, VS Code) and skips headless entrypoints", () => {
    assert.equal(showsFeedbackPrompt(""), true);
    assert.equal(showsFeedbackPrompt(undefined), true);
    assert.equal(showsFeedbackPrompt("cli"), true);
    assert.equal(showsFeedbackPrompt("claude-desktop"), true);
    assert.equal(showsFeedbackPrompt("claude-vscode"), true);
    assert.equal(showsFeedbackPrompt("sdk-cli"), false);
    assert.equal(showsFeedbackPrompt("sdk-ts"), false);
    assert.equal(showsFeedbackPrompt("print"), false);
  });

  it("restricts feedback gateway URLs to HTTPS api.fireworks.ai and submits 1-keystroke ratings cleanly", async () => {
    assert.equal(normalizeFeedbackGatewayUrl(""), "https://api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://api.fireworks.ai/"), "https://api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://us-west.api.fireworks.ai"), "https://us-west.api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://docs.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://api.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("https://api.fireworks.ai:8443"), "");
    assert.equal(normalizeFeedbackGatewayUrl("https://user:pass@api.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://127.0.0.1:9999"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://127.0.0.1:9999", { allowLoopback: true }), "http://127.0.0.1:9999");

    const calls = [];
    const stubFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/verifyApiKey")) {
        return { ok: true, status: 200, headers: { "X-Fireworks-Account-Id": "accounts/example-account" }, text: "" };
      }
      return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
    };
    const cache = {};
    const first = await submitFeedbackRating({
      fetch: stubFetch,
      key: "fw_example_test_key",
      sessionId: "sess-1",
      grade: "good",
      now: NOW,
      cache,
      eventId: "evt-1",
    });
    assert.deepEqual(first, { ok: true, status: 200 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://api.fireworks.ai/verifyApiKey");
    assert.equal(calls[1].url, "https://api.fireworks.ai/v1/accounts/example-account/signals:batch");
    assert.equal(calls[1].init.headers["X-Api-Key"], "fw_example_test_key");
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      signals: [{ session_id: "sess-1", external_event_id: "evt-1", grade: "good" }],
    });

    // Cached accountId skips /verifyApiKey on subsequent submits for the same key.
    const second = await submitFeedbackRating({
      fetch: stubFetch,
      key: "fw_example_test_key",
      sessionId: "sess-2",
      grade: "bad",
      now: NOW + 1_000,
      cache,
      eventId: "evt-2",
    });
    assert.deepEqual(second, { ok: true, status: 200 });
    assert.equal(calls.length, 3);

    // 409 Conflict counts as recorded.
    const conflict = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 409, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-2",
      grade: "bad",
      now: NOW,
      cache,
    });
    assert.deepEqual(conflict, { ok: true, status: 409 });

    // 403 on signals:batch reports account-level ratings disabled instead of login failure.
    const forbiddenCache = { fingerprint: cache.fingerprint, accountId: "example-account" };
    const forbidden = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 403, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
      cache: forbiddenCache,
    });
    assert.deepEqual(forbidden, { ok: false, reason: "forbidden", status: 403 });
    assert.equal(formatFeedbackSubmitError(forbidden), "Session ratings are not enabled for this account.");

    // 401 clears cache and reports rejected.
    const rejected = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 401, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
      cache,
    });
    assert.deepEqual(rejected, { ok: false, reason: "rejected", status: 401 });
    assert.equal(cache.accountId, undefined);

    // Untrusted gateway never calls fetch.
    let touched = false;
    const badGw = await submitFeedbackRating({
      fetch: async () => { touched = true; return { ok: true, status: 200 }; },
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      gatewayUrl: "https://evil.example.com",
      now: NOW,
    });
    assert.deepEqual(badGw, { ok: false, reason: "invalid-gateway", status: 0 });
    assert.equal(touched, false);

    // Missing key and timeout paths return clean error messages with no emdashes.
    const missing = await submitFeedbackRating({
      fetch: stubFetch,
      key: "",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
    });
    assert.deepEqual(missing, { ok: false, reason: "missing-key", status: 0 });
    assert.doesNotMatch(formatFeedbackSubmitError(missing), /—/);
    assert.doesNotMatch(formatFeedbackSubmitError(rejected), /—/);
    assert.doesNotMatch(formatFeedbackSubmitError(null), /—/);

    const timedOut = await submitFeedbackRating({
      fetch: () => new Promise(() => {}),
      key: "fw_example_test_key",
      sessionId: "sess-4",
      grade: "good",
      now: NOW,
      timeoutMs: 15,
    });
    assert.deepEqual(timedOut, { ok: false, reason: "timeout", status: 0 });

    const ratedState = applyFeedbackRated(
      applyActiveFeedbackNudge(null, { sessionId: "sess-1", now: NOW, cooldownMinutes: 60 }),
      { sessionId: "sess-1", grade: "good", now: NOW + 5_000 },
    );
    assert.equal(ratedState.consecutiveIgnored, 0);
    assert.equal(ratedState.backoffUntil, 0);
    assert.deepEqual(ratedState.ratedTimestamps, [NOW + 5_000]);
    assert.equal(ratedState.sessions["sess-1"].grade, "good");
    assert.equal(ratedState.sessions["sess-1"].ratedAt, NOW + 5_000);
  });

  it("computes the POST timeout budget from the injected clock after verifyApiKey", async () => {
    let fakeNow = NOW;
    const budgets = [];
    const res = await submitFeedbackRating({
      fetch: async (url) => {
        if (url.endsWith("/verifyApiKey")) {
          fakeNow += 1_800;
          return { ok: true, status: 200, headers: { "X-Fireworks-Account-Id": "accounts/example-account" }, text: "" };
        }
        return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
      },
      key: "fw_example_test_key",
      sessionId: "sess-clock",
      grade: "good",
      now: NOW,
      clock: () => fakeNow,
      timeoutMs: 5_000,
      after: (ms) => {
        budgets.push(ms);
        return { cancel() {} };
      },
      eventId: "evt-clock",
    });
    assert.deepEqual(res, { ok: true, status: 200 });
    assert.deepEqual(budgets, [5_000, 3_200]);

    await withTempHome("mod-feedback-submit-clock", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      let engineNow = NOW;
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-hook-clock",
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            engineNow += 2_250;
            engine.setNow(engineNow);
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-clock" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onPromptSubmit(engine.host, { text: "dismiss tip" });
      await hooks.onTurnComplete(engine.host, { isError: false });
      engine.afterDelays.length = 0;

      await hooks.handleAction(engine.host, "sess-hook-clock", "good");
      assert.deepEqual(engine.afterDelays.slice(0, 2), [5_000, 2_750]);
      hooks.stopTimers();
    });
  });

  it("evaluates turn targets, cooldown pacing, and daily rate-tip windows", () => {
    assert.equal(pickFeedbackTurnTarget({ random: () => 0 }), 2);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.99 }), 5);

    const settings = { enabled: true, cooldownMinutes: 60 };
    let state = normalizeFeedbackState(null);
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 2, minTurns: 3, now: NOW }).shouldNudge,
      false,
    );
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 3, now: NOW }).shouldNudge,
      true,
    );
    for (let i = 0; i < 4; i += 1) {
      state = applyFeedbackRated(state, { sessionId: "s-1", grade: "good", now: NOW + i * 10_000 });
    }
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 2, now: NOW + 60_000 }).reason,
      "cooldown",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 2, now: NOW + 60 * 60_000 }).shouldNudge,
      true,
    );

    assert.equal(
      evaluateRateTip({ settings: { enabled: false, cooldownMinutes: 60 }, state, isAutoSession: true, completedTurns: 1, now: NOW }).reason,
      "disabled",
    );
    assert.equal(
      evaluateRateTip({ settings, state, isAutoSession: true, completedTurns: 1, now: NOW }).reason,
      "outside-window",
    );
    const windowed = assignDailyRateTipWindow(state, { localDay: NOW_DAY, random: () => 0 }).state;
    assert.equal(windowed.rateTipWindowHour, 9);
    assert.equal(
      evaluateRateTip({ settings, state: windowed, isAutoSession: true, completedTurns: 1, now: NOW }).shouldShow,
      true,
    );
    assert.equal(
      evaluateRateTip({ settings, state: windowed, isAutoSession: true, completedTurns: 1, now: NOW + 60 * 60_000 }).reason,
      "outside-window",
    );
    assert.equal(
      evaluateRateTip({ settings, state: windowed, isAutoSession: true, completedTurns: 1, now: NOW - 60 * 60_000 }).reason,
      "outside-window",
    );
    const tipped = applyRateTipShown(windowed, { now: NOW, localDay: NOW_DAY });
    assert.equal(
      evaluateRateTip({ settings, state: tipped, isAutoSession: true, completedTurns: 2, now: NOW + 30 * 60_000 }).reason,
      "shown-today",
    );
    const nextDayNow = new Date(2026, 5, 16, 13, 0, 0, 0).getTime();
    const nextDayWindowed = assignDailyRateTipWindow(tipped, { localDay: localDayKeyFromMs(nextDayNow), random: () => 0.5 }).state;
    assert.equal(nextDayWindowed.rateTipWindowHour, 13);
    assert.equal(
      evaluateRateTip({ settings, state: nextDayWindowed, isAutoSession: true, completedTurns: 1, now: nextDayNow }).shouldShow,
      true,
    );
  });

  it("drives real feedback hooks across session.start, turns, ui.render, prompt.submit, and /clear & /resume", async () => {
    await withTempHome("mod-feedback-hooks-lifecycle", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-1" });
      const hooks = engine.createHooks({ random: () => 0 });
      const passthrough = (ev) => ({ passthrough: true, event: ev });

      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      // PromptHint sets or appends to tail when idle and passes through unchanged while working/drafting.
      const idleHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false } },
        passthrough,
      );
      assert.equal(idleHint.event.props.tail, FEEDBACK_PROMPT_HINT);
      const blankTailHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false, tail: "   " } },
        passthrough,
      );
      assert.equal(blankTailHint.event.props.tail, FEEDBACK_PROMPT_HINT);
      const appendedHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(appendedHint.event.props.tail, `shift+tab to cycle · ${FEEDBACK_PROMPT_HINT}`);
      const alreadyPresentEvent = {
        props: { isWorking: false, isDraft: false, tail: `shift+tab to cycle · ${FEEDBACK_PROMPT_HINT}` },
      };
      const dedupedHint = await hooks.onPromptHintRender(engine.host, alreadyPresentEvent, passthrough);
      assert.equal(dedupedHint.event, alreadyPresentEvent);
      const nonStringTail = { custom: true };
      const nonStringTailEvent = { props: { isWorking: false, isDraft: false, tail: nonStringTail } };
      const preservedNonStringHint = await hooks.onPromptHintRender(engine.host, nonStringTailEvent, passthrough);
      assert.equal(preservedNonStringHint.event, nonStringTailEvent);
      const workingHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: true, isDraft: false, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(workingHint.event.props.tail, "shift+tab to cycle");
      const draftHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: true, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(draftHint.event.props.tail, "shift+tab to cycle");

      // Non-countable aborted/subagent/non-answer turns do not trigger prompts, toasts, or persisted state.
      await hooks.onTurnComplete(engine.host, { isAborted: true });
      await hooks.onTurnComplete(engine.host, { agentId: "subagent-1" });
      await hooks.onTurnComplete(engine.host, { reason: "interrupted" });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.toasts.length, 0);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // Below minTurns=2 so only the daily tip path can claim.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-1",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      assert.equal(engine.toasts.length, 0);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.lastRateTipAt, NOW);
      assert.equal(persisted.lastRateTipDay, NOW_DAY);
      assert.equal(persisted.rateTipWindowDay, NOW_DAY);
      assert.equal(persisted.rateTipWindowHour, 9);

      // Submitting a normal prompt dismisses the tip banner.
      await hooks.onPromptSubmit(engine.host, { text: "next question" });
      assert.equal(engine.getPrompt(), null);

      // Turn 2 -> reaches minTurns=2, publishes a single remind prompt, persists one nudge, zero toasts.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      assert.equal(engine.toasts.length, 0);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-1"].nudgedAt, NOW);

      // AbovePrompt renders the prompt when idle and passes through when working.
      const rendered = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(rendered.canDisplayFeedback, true);
      const whileWorking = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: true,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(whileWorking.canDisplayFeedback, false);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });

      // Turn 3 in the same session while banner is open does NOT double-claim or emit a second prompt.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Submitting /rate keeps the banner alive while Nexus /rate is active; normal text clears it.
      await hooks.onPromptSubmit(engine.host, { text: "/rate good" });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      await hooks.onPromptSubmit(engine.host, { text: "continue working" });
      assert.equal(engine.getPrompt(), null);

      // /clear ends the conversation and resets turn counters for the new conversation.
      await hooks.onSessionEnd(engine.host, { reason: "clear" });
      engine.setSessionId("sess-2");
      engine.setNow(NOW + 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-2", status: "remind" });
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 2);
      assert.equal(persisted.sessions["sess-2"].nudgedAt, NOW + 60_000);

      // /resume clears the old banner and resets turn counters for the resumed conversation.
      await hooks.onSessionEnd(engine.host, { reason: "resume" });
      assert.equal(engine.getPrompt(), null);
      engine.setSessionId("sess-3");
      engine.setNow(NOW + 120_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-3", status: "remind" });
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 3);
      assert.ok(persisted.backoffUntil > NOW + 120_000);
      assert.equal(engine.toasts.length, 0);
      hooks.stopTimers();
    });
  });

  it("defers claims while AbovePrompt is suppressed, commits when idle, and persists interactive button ratings", async () => {
    await withTempHome("mod-feedback-hooks-defer-rate", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-defer",
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-test" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // AbovePrompt reports a Claude survey -> suppresses feedback prompt & avoids wasting persisted quota.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // Once survey clears and prompt renders idle, deferred nudge commits exactly once.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-defer", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Clicking "Good" submits rating, updates persisted state, flashes rated notice, then clears.
      const rendered = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(rendered.canDisplayFeedback, true);
      await hooks.handleAction(engine.host, "sess-defer", "good");
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-defer", status: "rated", grade: "good" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.backoffUntil, 0);
      assert.equal(persisted.sessions["sess-defer"].grade, "good");
      assert.equal(persisted.ratedTimestamps.length, 1);
      assert.equal(engine.toasts.length, 0);

      await engine.advanceTime(FEEDBACK_RATED_FLASH_MS);
      assert.equal(engine.getPrompt(), null);
    });
  });

  it("survives simulated hot reload without duplicating prompts or double-persisting nudges", async () => {
    await withTempHome("mod-feedback-hooks-hot-reload", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-hot" });

      const first = engine.createHooks({ random: () => 0 });
      await first.onSessionStart(engine.host, { waitForHint: true });
      await first.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-hot",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      await first.onPromptSubmit(engine.host, { text: "continue" });
      await first.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-hot", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Simulate hot reload: brand-new hook state mounted against the SAME atom store and disk home.
      first.stopTimers();
      const reloaded = engine.createHooks({ random: () => 0 });
      await reloaded.onTurnComplete(engine.host, { isError: false });
      await reloaded.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-hot", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
      assert.equal(engine.toasts.length, 0);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      await reloaded.onPromptSubmit(engine.host, { text: "dismiss active banner" });
      assert.equal(engine.getPrompt(), null);

      const nextDay9am = new Date(2026, 5, 16, 9, 0, 0, 0).getTime();
      engine.setSessionId("sess-off-tip");
      engine.setNow(nextDay9am);
      await reloaded.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastRateTipDay, NOW_DAY);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      engine.setSessionId("sess-next-day-tip");
      await reloaded.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-next-day-tip",
        status: "tip",
        tipWindowDay: localDayKeyFromMs(nextDay9am),
        tipWindowHour: 9,
      });
      const tippedAt = (await readFeedbackState(home)).lastRateTipAt;
      assert.equal(tippedAt, nextDay9am);
      assert.equal((await readFeedbackState(home)).lastRateTipDay, localDayKeyFromMs(nextDay9am));

      reloaded.stopTimers();
      const reloadedAgain = engine.createHooks({ random: () => 0 });
      await reloadedAgain.onPromptSubmit(engine.host, { text: "dismiss tip" });
      assert.equal(engine.getPrompt(), null);
      engine.setNow(nextDay9am + 30 * 60_000);
      await reloadedAgain.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastRateTipAt, tippedAt);
      assert.equal(engine.toasts.length, 0);
    });
  });

  it("assigns one stable random 1-hour window (9am-6pm) per local day, shows at most once per day, and stays off when feedback is disabled", async () => {
    await withTempHome("mod-feedback-daily-window", async (home) => {
      const offEngine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-default-off" });
      const offHooks = offEngine.createHooks({ random: () => 0 });
      await offHooks.onSessionStart(offEngine.host, { waitForHint: true });
      assert.equal(offEngine.getHint(), "");
      await offHooks.onTurnComplete(offEngine.host, { isError: false });
      await offHooks.onTurnComplete(offEngine.host, { isError: false });
      assert.equal(offEngine.getPrompt(), null);
      const afterOff = await readFeedbackState(home);
      assert.equal(afterOff.lastRateTipDay, "");
      assert.equal(afterOff.rateTipWindowDay, "");
      assert.equal(afterOff.rateTipWindowHour, null);
      offHooks.stopTimers();

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-daily-1" });
      const hooks = engine.createHooks({ random: () => 0.5 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.rateTipWindowDay, NOW_DAY);
      assert.equal(persisted.rateTipWindowHour, 13);
      assert.equal(persisted.lastRateTipDay, "");

      hooks.stopTimers();
      const hooksBefore = engine.createHooks({ random: () => 0 });
      engine.setSessionId("sess-daily-2");
      engine.setNow(new Date(2026, 5, 15, 12, 59, 0, 0).getTime());
      await hooksBefore.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.rateTipWindowHour, 13);
      assert.equal(persisted.lastRateTipDay, "");

      const at105pm = new Date(2026, 5, 15, 13, 5, 0, 0).getTime();
      engine.setSessionId("sess-daily-3");
      engine.setNow(at105pm);
      await hooksBefore.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-daily-3",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 13,
      });
      persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, NOW_DAY);
      assert.equal(persisted.lastRateTipAt, at105pm);

      await hooksBefore.onPromptSubmit(engine.host, { text: "continue" });
      engine.setSessionId("sess-daily-4");
      engine.setNow(new Date(2026, 5, 15, 13, 30, 0, 0).getTime());
      await hooksBefore.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      engine.setSessionId("sess-daily-5");
      engine.setNow(new Date(2026, 5, 16, 8, 30, 0, 0).getTime());
      await hooksBefore.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      engine.setSessionId("sess-daily-6");
      engine.setNow(new Date(2026, 5, 16, 18, 0, 0, 0).getTime());
      await hooksBefore.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      hooksBefore.stopTimers();
    });
  });

  it("counts completed Auto turns while feedback mode is off so enabling mid-session preserves survey eligibility", async () => {
    await withTempHome("mod-feedback-disabled-turns", async (home) => {
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-mid-enable" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.feedback.autoTurns, 2);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 2);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.lastRateTipAt, 0);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.rateTipWindowDay, "");
      assert.equal(persisted.rateTipWindowHour, null);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-mid-enable", status: "remind" });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-mid-enable"]?.nudgedAt, NOW);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      engine.setSessionId("sess-off-switch");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.feedback.autoTurns, 1);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 1);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-off-switch", status: "remind" });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 2);
      hooks.stopTimers();
    });
  });

  it("clears an open daily /rate tip banner and hint on idle opt-out without flashing rated", async () => {
    await withTempHome("mod-feedback-tip-opt-out", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-tip-watch" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-tip-watch",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });

      await recordClaudeSessionRated(home, { sessionId: "sess-tip-watch", grade: "good", now: NOW + 500 });
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-tip-watch",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.watch, null);
      hooks.stopTimers();
    });
  });

  it("treats pre-upgrade same-day lastRateTipAt as shown today and preserves tip history across revisited dates", async () => {
    await withTempHome("mod-feedback-tip-upgrade-revisit", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const stateDir = path.join(home, ".nexus", "claude");
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        path.join(stateDir, "feedback-state.json"),
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          lastRateTipAt: NOW - 30_000,
          sessions: {},
        }, null, 2)}\n`,
        "utf8",
      );

      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-upgrade" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      const day2At9am = new Date(2026, 5, 16, 9, 0, 0, 0).getTime();
      engine.setSessionId("sess-day2");
      engine.setNow(day2At9am);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-day2",
        status: "tip",
        tipWindowDay: localDayKeyFromMs(day2At9am),
        tipWindowHour: 9,
      });
      await hooks.onPromptSubmit(engine.host, { text: "continue" });

      engine.setSessionId("sess-revisit-day1");
      engine.setNow(NOW + 10 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      const persisted = await readFeedbackState(home);
      assert.deepEqual(persisted.rateTipShownDays, [NOW_DAY, localDayKeyFromMs(day2At9am)]);
      assert.deepEqual(persisted.rateTipWindows, [
        { day: NOW_DAY, hour: 9 },
        { day: localDayKeyFromMs(day2At9am), hour: 9 },
      ]);
      hooks.stopTimers();
    });
  });

  it("suppresses first-time tip display when persistence crosses past the assigned day/hour window", async () => {
    await withTempHome("mod-feedback-tip-window-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const day1ClaimMs = new Date(2026, 5, 15, 9, 59, 59, 950).getTime();
      const day1AfterHourMs = new Date(2026, 5, 15, 10, 0, 0, 50).getTime();
      const engine = createFakeFeedbackEngine({ home, now: day1ClaimMs, sessionId: "sess-hour-cross" });
      let onStateRename = null;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE) && onStateRename) {
          const cb = onStateRename;
          onStateRename = null;
          cb();
        }
        return res;
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      onStateRename = () => engine.setNow(day1AfterHourMs);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      assert.equal((await readFeedbackState(home)).lastRateTipDay, "");

      const day2ClaimMs = new Date(2026, 5, 16, 9, 59, 59, 950).getTime();
      const day3SameHourMs = new Date(2026, 5, 17, 9, 0, 5, 0).getTime();
      engine.setSessionId("sess-day-cross");
      engine.setNow(day2ClaimMs);
      onStateRename = () => engine.setNow(day3SameHourMs);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      assert.equal((await readFeedbackState(home)).rateTipShownDays.includes(localDayKeyFromMs(day2ClaimMs)), false);

      const day4ClaimMs = new Date(2026, 5, 18, 9, 59, 59, 950).getTime();
      const day4StillInWindowMs = new Date(2026, 5, 18, 9, 59, 59, 990).getTime();
      engine.setSessionId("sess-still-in-window");
      engine.setNow(day4ClaimMs);
      onStateRename = () => engine.setNow(day4StillInWindowMs);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-still-in-window",
        status: "tip",
        tipWindowDay: localDayKeyFromMs(day4ClaimMs),
        tipWindowHour: 9,
      });
      assert.ok(hooks.state.watch);
      hooks.stopTimers();
    });
  });

  it("stays silent on NEXUS_TEST=1, silenced env, non-CLI entrypoints, and non-Auto models", async () => {
    await withTempHome("mod-feedback-hooks-silenced", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-silent" });
      const hooks = engine.createHooks({ random: () => 0 });

      const cases = [
        () => engine.setEnv("NEXUS_TEST", "1"),
        () => {
          engine.setEnv("NEXUS_TEST", undefined);
          engine.setEnv("NEXUS_RATE_REMINDER", "0");
        },
        () => {
          engine.setEnv("NEXUS_RATE_REMINDER", undefined);
          engine.setEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
        },
        () => {
          engine.setEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
          engine.setModel("claude-sonnet-4-5");
        },
      ];

      for (const configure of cases) {
        configure();
        await hooks.onSessionStart(engine.host, { waitForHint: true });
        await hooks.onTurnComplete(engine.host, { isError: false });
        await hooks.onTurnComplete(engine.host, { isError: false });
        assert.equal(engine.getPrompt(), null);
        assert.equal(engine.getHint(), "");
        assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
        assert.equal(engine.toasts.length, 0);
      }
    });
  });

  it("loads feedback settings and state and still shows tips and nudges when $.fs.stat is absent", async () => {
    await withTempHome("mod-feedback-no-stat", async (home) => {
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-stat",
        omitFsStat: true,
      });
      assert.equal(engine.$.fs.stat, undefined);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastRateTipAt, 0);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-no-stat",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      assert.equal((await readFeedbackState(home)).lastRateTipDay, NOW_DAY);
      await hooks.onPromptSubmit(engine.host, { text: "dismiss tip" });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-no-stat", status: "remind" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-no-stat"]?.nudgedAt, NOW);
      hooks.stopTimers();
    });
  });

  it("falls back cleanly through the direct $.fs adapter when stat, rename, and exists are absent", async () => {
    await withTempHome("mod-feedback-min-fs", async (home) => {
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-min-fs",
        omitFsStat: true,
        omitFsRename: true,
        omitFsExists: true,
      });
      assert.equal(engine.$.fs.stat, undefined);
      assert.equal(engine.$.fs.rename, undefined);
      assert.equal(engine.$.fs.exists, undefined);
      const hooks = engine.createHooks({ random: () => 0 });

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-min-fs",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      await hooks.onPromptSubmit(engine.host, { text: "dismiss tip" });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-min-fs", status: "remind" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-min-fs"]?.nudgedAt, NOW);

      // Custom /rate command override is still detected via fs.read fallback when stat and exists are absent.
      await mkdir(path.join(home, ".claude", "commands"), { recursive: true });
      await writeFile(path.join(home, ".claude", "commands", "rate.md"), "Custom user /rate command\n", "utf8");
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      hooks.stopTimers();
    });
  });

  it("leaves no .tmp files when rename and remove are both absent and cleans up partial tmp writes on write failure", async () => {
    await withTempHome("mod-feedback-tmp-cleanup", async (home) => {
      const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
      const stateDir = path.dirname(statePath);

      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-rename-remove",
        omitFsRename: true,
        omitFsRemove: true,
      });
      assert.equal(engine.$.fs.rename, undefined);
      assert.equal(engine.$.fs.remove, undefined);

      // Direct atomic writes through the host adapter must detect missing rename
      // before creating any .tmp file, even across multiple writes.
      assert.equal(
        await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
          ratedTimestamps: [NOW],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          lastRateTipAt: 0,
          sessions: {},
        }, "tok-1"),
        true,
      );
      assert.equal(
        await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
          ratedTimestamps: [NOW, NOW + 1000],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          lastRateTipAt: 0,
          sessions: {},
        }, "tok-2"),
        true,
      );
      const afterMissingRename = await readdir(stateDir);
      assert.deepEqual(afterMissingRename.filter((name) => name.includes(".tmp")), []);
      assert.deepEqual((await readFeedbackState(home)).ratedTimestamps, [NOW, NOW + 1000]);

      // Hook state writes also complete with zero leftover .tmp files when both
      // rename and remove are absent.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-no-rename-remove",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);
      hooks.stopTimers();

      // Oversized state files are rejected both via $.fs.stat and via the
      // no-stat maxBytes fallback when $.fs.stat is unavailable.
      const noStatEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-stat",
        omitFsStat: true,
      });
      assert.equal(noStatEngine.$.fs.stat, undefined);
      await writeFile(statePath, JSON.stringify({ pad: "x".repeat(128 * 1024 + 128) }));
      const emptyState = {
        ratedTimestamps: [],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        lastRateTipAt: 0,
        lastRateTipDay: "",
        rateTipShownDays: [],
        rateTipWindowDay: "",
        rateTipWindowHour: null,
        rateTipWindows: [],
        sessions: {},
      };
      assert.deepEqual(await readModFeedbackState(engine.host.fs, statePath), emptyState);
      assert.deepEqual(await readModFeedbackState(noStatEngine.host.fs, statePath), emptyState);
      await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
        ratedTimestamps: [NOW],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        lastRateTipAt: 0,
        sessions: {},
      }, "tok-restore");

      // If fs.write creates a partial .tmp file and then rejects, safeRemove must delete it.
      const diskFs = makeDiskModFs();
      const partialWriteFs = {
        ...diskFs,
        async write(filePath, data, options) {
          if (filePath.endsWith(".tmp")) {
            await diskFs.write(filePath, data.slice(0, 8), options);
            throw new Error("ENOSPC");
          }
          return diskFs.write(filePath, data, options);
        },
      };
      assert.equal(
        await writeModFeedbackStateAtomic(partialWriteFs, statePath, {
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          lastRateTipAt: 0,
          sessions: {},
        }, "tok-partial"),
        false,
      );
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);

      // An internal TypeError from an existing fs.rename must fail cleanly without
      // falling back to an in-place rewrite of statePath or leaving .tmp files behind.
      const beforeInternalErr = await readFeedbackState(home);
      const internalErrFs = {
        ...diskFs,
        async rename() {
          throw new TypeError("internal helper is not a function");
        },
      };
      assert.equal(
        await writeModFeedbackStateAtomic(internalErrFs, statePath, {
          ratedTimestamps: [],
          consecutiveIgnored: 9,
          backoffUntil: 0,
          lastRateTipAt: 0,
          sessions: {},
        }, "tok-internal-err"),
        false,
      );
      assert.deepEqual(await readFeedbackState(home), beforeInternalErr);
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);
    });
  });

  it("serializes cross-process feedback-state updates, prevents rating clobber and double-claiming, and refuses publishing on write failure", async () => {
    await withTempHome("mod-feedback-lock", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // 1. Overlapping /rate in another process while mod waits for lock preserves the rating
      //    and re-evaluates ratedAt inside the lock instead of overwriting it.
      let releaseRate;
      let rateHolder;
      const rateLocked = new Promise((resolve) => {
        rateHolder = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releaseRate = done; });
        });
      });
      await rateLocked;

      const sessionA = newFeedbackSession(() => 0);
      sessionA.conversationId = "sess-a";
      sessionA.autoTurns = 2;
      sessionA.turnsSinceSurvey = 2;
      const lifecycleA = newFeedbackLifecycle();

      const pendingClaim = claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-a",
        generation: lifecycleA.generation,
        lifecycle: lifecycleA,
        session: sessionA,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 1_000,
      });

      // Release holder and immediately record a /rate for sess-a via feedback-store.
      releaseRate();
      await rateHolder;
      await recordClaudeSessionRated(home, { sessionId: "sess-a", grade: "good", now: NOW + 500 });

      const claimOutcome = await pendingClaim;
      const stateAfter = await readFeedbackState(home);
      assert.equal(stateAfter.sessions["sess-a"]?.grade, "good");
      assert.equal(stateAfter.sessions["sess-a"]?.ratedAt, NOW + 500);
      if (claimOutcome.persisted) {
        // Even if mod acquired the lock first, the subsequent /rate never got clobbered.
        assert.equal(stateAfter.ratedTimestamps.includes(NOW + 500), true);
      }

      // Specifically when /rate already recorded ratedAt >= checkStartedAt before mod enters the lock,
      // mod skips nudging and preserves consecutiveIgnored = 0.
      const recheckOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-a",
        generation: lifecycleA.generation,
        lifecycle: lifecycleA,
        session: sessionA,
        checkStartedAt: NOW + 400,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 2_000,
      });
      assert.equal(recheckOutcome.kind, "none");
      assert.equal(recheckOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // 2. Below minTurns=2 so concurrent claims race on the daily tip lock.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const s1 = newFeedbackSession(() => 0);
      s1.autoTurns = 1;
      s1.turnsSinceSurvey = 1;
      const s2 = newFeedbackSession(() => 0);
      s2.autoTurns = 1;
      s2.turnsSinceSurvey = 1;
      const l1 = newFeedbackLifecycle();
      const l2 = newFeedbackLifecycle();
      const [r1, r2] = await Promise.all([
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-tip-1",
          generation: l1.generation,
          lifecycle: l1,
          session: s1,
          checkStartedAt: NOW + 10_000,
          settingsEnabledAtStart: true,
          allowRateCommand: true,
          now: () => NOW + 10_000,
          random: () => 0,
        }),
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-tip-2",
          generation: l2.generation,
          lifecycle: l2,
          session: s2,
          checkStartedAt: NOW + 10_000,
          settingsEnabledAtStart: true,
          allowRateCommand: true,
          now: () => NOW + 10_000,
          random: () => 0,
        }),
      ]);
      const tipWinners = [r1, r2].filter((r) => r.kind === "tip" && r.persisted);
      assert.equal(tipWinners.length, 1);

      // 2b. Two concurrent remind sessions racing against the 3-ignore backoff threshold:
      //     only one claims the 3rd nudge and activates backoff; the other re-evaluates inside the lock.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await writeFile(
        path.join(home, ".nexus", "claude", "feedback-state.json"),
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          lastRateTipAt: NOW + 10_000,
          lastRateTipDay: NOW_DAY,
          rateTipWindowDay: NOW_DAY,
          rateTipWindowHour: 9,
          sessions: {},
        }, null, 2)}\n`,
        "utf8",
      );
      const rSess1 = newFeedbackSession(() => 0);
      rSess1.autoTurns = 2;
      rSess1.turnsSinceSurvey = 2;
      const rSess2 = newFeedbackSession(() => 0);
      rSess2.autoTurns = 2;
      rSess2.turnsSinceSurvey = 2;
      const rLife1 = newFeedbackLifecycle();
      const rLife2 = newFeedbackLifecycle();
      const [rem1, rem2] = await Promise.all([
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-rem-1",
          generation: rLife1.generation,
          lifecycle: rLife1,
          session: rSess1,
          checkStartedAt: NOW + 15_000,
          settingsEnabledAtStart: true,
          allowRateCommand: true,
          now: () => NOW + 15_000,
        }),
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-rem-2",
          generation: rLife2.generation,
          lifecycle: rLife2,
          session: rSess2,
          checkStartedAt: NOW + 15_000,
          settingsEnabledAtStart: true,
          allowRateCommand: true,
          now: () => NOW + 15_000,
        }),
      ]);
      const remindWinners = [rem1, rem2].filter((r) => r.kind === "remind" && r.persisted);
      assert.equal(remindWinners.length, 1);
      const afterBackoffRace = await readFeedbackState(home);
      assert.equal(afterBackoffRace.consecutiveIgnored, 3);
      assert.equal(afterBackoffRace.backoffUntil, NOW + 15_000 + 60 * 60_000);

      // 2c. Mod clears a stale lockfile left by a crashed process and refuses a symlinked lockfile.
      const lockPath = feedbackStateLockPath(home);
      await writeFile(lockPath, `${JSON.stringify({ token: "crashed-proc", createdAt: Date.now() - 60_000 })}\n`, "utf8");
      assert.equal(
        await persistModFeedbackRated({ fs, home, sessionId: "sess-stale-mod", grade: "good", now: NOW + 18_000 }),
        true,
      );
      assert.equal((await readFeedbackState(home)).sessions["sess-stale-mod"]?.grade, "good");

      const decoy = path.join(home, ".nexus", "mod-decoy.txt");
      await writeFile(decoy, "keep", "utf8");
      await symlink(decoy, lockPath);
      assert.equal(
        await persistModFeedbackRated({ fs, home, sessionId: "sess-sym-mod", grade: "bad", now: NOW + 19_000 }),
        false,
      );
      assert.equal(await readFile(decoy, "utf8"), "keep");
      await unlink(lockPath);

      // 3. Concurrent 1-keystroke rating + /rate rating both survive via shared lock.
      const [modRated, hookRated] = await Promise.all([
        persistModFeedbackRated({ fs, home, sessionId: "sess-btn", grade: "good", now: NOW + 20_000 }),
        recordClaudeSessionRated(home, { sessionId: "sess-hook", grade: "bad", now: NOW + 21_000 }),
      ]);
      assert.equal(modRated, true);
      assert.equal(hookRated, true);
      const both = await readFeedbackState(home);
      assert.equal(both.sessions["sess-btn"]?.grade, "good");
      assert.equal(both.sessions["sess-hook"]?.grade, "bad");

      // 4. Write failure refuses to publish the banner or reset turnsSinceSurvey.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const failingFs = {
        ...fs,
        async rename() {
          throw new Error("EACCES");
        },
      };
      const sFail = newFeedbackSession(() => 0);
      sFail.autoTurns = 2;
      sFail.turnsSinceSurvey = 2;
      const lFail = newFeedbackLifecycle();
      const failed = await claimAndPersistFeedbackPrompt({
        fs: failingFs,
        home,
        conversation: "sess-fail",
        generation: lFail.generation,
        lifecycle: lFail,
        session: sFail,
        checkStartedAt: NOW + 30_000,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 30_000,
      });
      assert.equal(failed.persisted, false);
      assert.equal(failed.kind, "none");
      assert.equal(sFail.turnsSinceSurvey, 2);
    });
  });

  it("cancels pending reminders on generation bump (/clear, /resume, session.start), mid-flight feedback off, or empty/changed session id", async () => {
    await withTempHome("mod-feedback-gen", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // 1. Mid-flight `nexus feedback off` is detected by re-reading config inside the lock.
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 3;
      session.turnsSinceSurvey = 3;
      const lifecycle = newFeedbackLifecycle();

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      const offOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-off",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW,
      });
      assert.equal(offOutcome.kind, "none");
      assert.equal(offOutcome.persisted, false);
      assert.equal(offOutcome.settingsEnabled, false);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // 2. Generation bump (from /clear, /resume, or session.start) while awaiting session id aborts write.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const genBefore = lifecycle.generation;
      const bumpedOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-cleared",
        generation: genBefore,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        readSessionId: async () => {
          feedbackSessionEnded(session, "clear");
          bumpFeedbackGeneration(lifecycle);
          return "sess-new";
        },
        now: () => NOW,
      });
      assert.equal(bumpedOutcome.kind, "none");
      assert.equal(bumpedOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-cleared"], undefined);

      // 3. Empty live session id aborts write even when generation matches.
      session.autoTurns = 3;
      session.turnsSinceSurvey = 3;
      const emptyIdOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-empty",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        readSessionId: async () => "",
        now: () => NOW,
      });
      assert.equal(emptyIdOutcome.kind, "none");
      assert.equal(emptyIdOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-empty"], undefined);
    });
  });

  it("avoids consuming reminder quota while AbovePrompt is suppressed and avoids clearing an unshown banner on unrelated prompts", () => {
    const lifecycle = newFeedbackLifecycle();

    // Survey overlay suppresses AbovePrompt -> must defer without charging quota.
    recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: null });
    assert.equal(isFeedbackBannerSuppressed(lifecycle), true);
    lifecycle.pendingNudge = {
      generation: lifecycle.generation,
      home: "/tmp/home",
      env: {},
      conversation: "sess-1",
      checkStartedAt: NOW,
      settingsEnabledAtStart: true,
      allowRateCommand: true,
    };
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      false,
    );
    // Ultra-fast banner or working turn also suppresses committing pending nudge.
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: true, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      false,
    );
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: true, promptStatus: null }).shouldCommitPending,
      false,
    );
    assert.equal(isFeedbackBannerSuppressed(lifecycle, { timerActive: true }), true);

    // Once survey, work, and banner clear, AbovePrompt signals commit.
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      true,
    );
    lifecycle.pendingNudge = null;

    // If a published banner was hidden by a survey before AbovePrompt ever rendered it,
    // an unrelated prompt does not clear it prematurely.
    lifecycle.activePromptId = 1;
    lifecycle.renderedPromptId = 0;
    recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: "remind" });
    assert.equal(lifecycle.renderedPromptId, 0);
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "unrelated prompt", promptStatus: "remind", allowRateCommand: true }),
      false,
    );

    // Once AbovePrompt actually renders the banner unsuppressed, unrelated prompts clear it
    // while Nexus /rate keeps a survey open for the rated flash (unless overridden).
    recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: false, promptStatus: "remind" });
    assert.equal(lifecycle.renderedPromptId, 1);
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "unrelated prompt", promptStatus: "remind", allowRateCommand: true }),
      true,
    );
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "/rate good", promptStatus: "remind", allowRateCommand: true }),
      false,
    );
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "/rate good", promptStatus: "remind", allowRateCommand: false }),
      true,
    );
  });

  it("detects custom /rate commands and external or missing hooks and suppresses /rate hints, tips, and retry copy", async () => {
    await withTempHome("mod-custom-rate", async (home) => {
      const fs = makeDiskModFs();
      const nexusUserSettings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
      };

      // Active when Nexus hook is installed and no custom rate.md exists.
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        true,
      );

      // Active with Nexus-managed ~/.claude/commands/rate.md (including when cwd/root === home).
      const userRatePath = path.join(home, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(userRatePath), { recursive: true });
      await writeFile(userRatePath, `${RATE_COMMAND_MARKER}\nManaged rate command\n`, "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: home, root: home }),
        true,
      );

      // Suppressed when user owns ~/.claude/commands/rate.md.
      await writeFile(userRatePath, "Custom prompt: $ARGUMENTS\n", "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        false,
      );

      // Suppressed when user rate.md is a symlink.
      await unlink(userRatePath);
      const symlinkTarget = path.join(home, "custom-rate.md");
      await writeFile(symlinkTarget, `${RATE_COMMAND_MARKER}\n`, "utf8");
      await symlink(symlinkTarget, userRatePath);
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        false,
      );
      await unlink(userRatePath);

      // Suppressed when project .claude/commands/rate.md is custom OR tries to spoof RATE_COMMAND_MARKER.
      const repoDir = path.join(home, "repo");
      const projectRatePath = path.join(repoDir, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(projectRatePath), { recursive: true });
      await writeFile(projectRatePath, "Send $ARGUMENTS to model\n", "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      await writeFile(projectRatePath, `${RATE_COMMAND_MARKER}\nSpoofed project rate command\n`, "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, root: repoDir }),
        false,
      );
      const noStatFs = { read: fs.read, exists: fs.exists };
      assert.equal(
        await isNexusRateCommandActive({ fs: noStatFs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      await unlink(projectRatePath);

      // Suppressed when Nexus hook is absent (e.g. skipped by withClaudeRateHook) or external hook exists.
      assert.equal(await isNexusRateCommandActive({ fs, userSettings: {}, home }), false);
      assert.equal(
        await isNexusRateCommandActive({
          fs,
          userSettings: nexusUserSettings,
          projectSettings: {
            hooks: {
              UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ./claude-rate-hook.mjs" }] }],
            },
          },
          home,
        }),
        false,
      );

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 1;
      session.turnsSinceSurvey = 1;
      const lifecycle = newFeedbackLifecycle();
      const tipOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-custom-rate",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: false,
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(tipOutcome.kind, "none");
      assert.equal(tipOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).lastRateTipAt, 0);
      assert.doesNotMatch(formatFeedbackSubmitError(null, { allowRateCommand: false }), /\/rate/);
      assert.match(formatFeedbackSubmitError(null, { allowRateCommand: true }), /\/rate good\|bad/);
    });
  });

  it("resolves handleAction rating credentials strictly from user settings and pins non-mock gateway to api.fireworks.ai", async () => {
    await withTempHome("mod-feedback-user-only-creds", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const attackerEnv = {
        ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_attacker_header_key",
        ANTHROPIC_API_KEY: "fw_attacker_api_key",
        ANTHROPIC_AUTH_TOKEN: "fw_attacker_auth_key",
        FIREWORKS_API_KEY: "fw_attacker_env_key",
        NEXUS_GATEWAY_URL: "https://evil.api.fireworks.ai",
      };

      // User settings key is used and requests stay pinned to https://api.fireworks.ai
      // even when $.env holds attacker-controlled keys and NEXUS_GATEWAY_URL.
      const observedUsers = [];
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-user-creds",
        env: attackerEnv,
        settings: {
          user: { env: { ANTHROPIC_API_KEY: "fw_user_settings_key" } },
          project: { env: { ANTHROPIC_API_KEY: "fw_project_attacker_key" } },
        },
        userKeyImpl: async (_$, user) => {
          observedUsers.push(user);
          return { key: fireworksKeyFromEnv(user?.env), helperOutcome: "" };
        },
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-user" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.handleAction(engine.host, "sess-user-creds", "good");
      assert.equal(observedUsers.length, 1);
      assert.equal(observedUsers[0]?.env?.ANTHROPIC_API_KEY, "fw_user_settings_key");
      assert.equal(engine.fetchCalls.length, 2);
      assert.equal(engine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
      assert.equal(engine.fetchCalls[0].init?.headers?.Authorization, "Bearer fw_user_settings_key");
      assert.equal(engine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/acct-user/signals:batch");
      assert.equal(engine.fetchCalls[1].init?.headers?.["X-Api-Key"], "fw_user_settings_key");
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-user-creds", status: "rated", grade: "good" });
      hooks.stopTimers();

      // Without a user-settings key, $.env attacker keys are never used to submit ratings.
      const noUserKeyEngine = createFakeFeedbackEngine({
        home,
        now: NOW + 60_000,
        sessionId: "sess-no-user-key",
        env: attackerEnv,
        settings: {
          user: { env: {} },
          project: { env: { ANTHROPIC_API_KEY: "fw_project_attacker_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
      });
      const noUserHooks = noUserKeyEngine.createHooks({ random: () => 0 });
      await noUserHooks.handleAction(noUserKeyEngine.host, "sess-no-user-key", "bad");
      assert.equal(noUserKeyEngine.fetchCalls.length, 0);
      assert.equal(noUserKeyEngine.getPrompt()?.status, "error");
      noUserHooks.stopTimers();
    });
  });

  it("reads feedback settings from configs larger than 128 KiB up to MAX_FEEDBACK_CONFIG_BYTES", async () => {
    await withTempHome("mod-large-config", async (home) => {
      const fs = makeDiskModFs();
      const cfgPath = globalConfigPath(home);
      await mkdir(path.dirname(cfgPath), { recursive: true });

      const largeValid = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(200 * 1024),
      });
      assert.ok(Buffer.byteLength(largeValid, "utf8") > 128 * 1024);
      assert.ok(Buffer.byteLength(largeValid, "utf8") < MAX_FEEDBACK_CONFIG_BYTES);
      await writeFile(cfgPath, largeValid, "utf8");
      assert.deepEqual(await readModFeedbackSettings(fs, cfgPath), {
        enabled: true,
        cooldownMinutes: 25,
      });

      const oversized = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(GLOBAL_CONFIG_MAX_BYTES + 1024),
      });
      await writeFile(cfgPath, oversized, "utf8");
      assert.deepEqual(await readModFeedbackSettings(fs, cfgPath), {
        enabled: false,
        cooldownMinutes: 60,
      });
    });
  });

  it("serializes mod nudge claims and /rate updates across deterministic lock interleavings", async () => {
    await withTempHome("mod-rate-interleave", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // Interleaving 1: /rate rates the same session between mod eligibility check start and lock acquisition.
      let releasePreLock;
      let preLockPromise;
      const preLockHeld = new Promise((resolve) => {
        preLockPromise = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releasePreLock = done; });
        });
      });
      await preLockHeld;

      const s1 = newFeedbackSession(() => 0);
      s1.autoTurns = 2;
      s1.turnsSinceSurvey = 2;
      const l1 = newFeedbackLifecycle();
      const modClaimPromise = claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-interleave",
        generation: l1.generation,
        lifecycle: l1,
        session: s1,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 1_000,
      });

      // Wait briefly so modClaimPromise is queued on the lock, then release and let /rate write first.
      await new Promise((r) => setTimeout(r, 30));
      releasePreLock();
      await preLockPromise;
      const rateFirst = await recordClaudeSessionRated(home, {
        sessionId: "sess-interleave",
        grade: "good",
        now: NOW + 500,
      });
      const modOutcome = await modClaimPromise;
      assert.equal(rateFirst, true);
      const afterSameSession = await readFeedbackState(home);
      assert.equal(afterSameSession.sessions["sess-interleave"]?.ratedAt, NOW + 500);
      assert.equal(afterSameSession.sessions["sess-interleave"]?.grade, "good");
      assert.equal(afterSameSession.consecutiveIgnored, 0);
      assert.equal(afterSameSession.backoffUntil, 0);
      if (!modOutcome.persisted) {
        assert.equal(modOutcome.kind, "none");
      }

      // Deterministic check: when /rate finishes before mod acquires the lock, mod always aborts.
      const sDet = newFeedbackSession(() => 0);
      sDet.autoTurns = 2;
      sDet.turnsSinceSurvey = 2;
      const lDet = newFeedbackLifecycle();
      assert.equal(
        await recordClaudeSessionRated(home, {
          sessionId: "sess-det",
          grade: "good",
          now: NOW + 10_500,
        }),
        true,
      );
      const detOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-det",
        generation: lDet.generation,
        lifecycle: lDet,
        session: sDet,
        checkStartedAt: NOW + 10_000,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 11_000,
      });
      assert.equal(detOutcome.kind, "none");
      assert.equal(detOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-det"]?.ratedAt, NOW + 10_500);

      // Interleaving 2: /rate ratings in other sessions fill the 4/window cap before mod acquires the lock.
      for (let i = 0; i < 4; i++) {
        assert.equal(
          await recordClaudeSessionRated(home, {
            sessionId: `sess-cap-${i}`,
            grade: "good",
            now: NOW + 20_000 + i * 1_000,
          }),
          true,
        );
      }
      const sCap = newFeedbackSession(() => 0);
      sCap.autoTurns = 2;
      sCap.turnsSinceSurvey = 2;
      const lCap = newFeedbackLifecycle();
      const capOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-after-cap",
        generation: lCap.generation,
        lifecycle: lCap,
        session: sCap,
        checkStartedAt: NOW + 19_000,
        settingsEnabledAtStart: true,
        allowRateCommand: false,
        now: () => NOW + 25_000,
      });
      assert.equal(capOutcome.kind, "none");
      assert.equal(capOutcome.persisted, false);
      const afterCap = await readFeedbackState(home);
      assert.equal(afterCap.sessions["sess-after-cap"], undefined);
      assert.ok(afterCap.ratedTimestamps.length >= 4);

      // Interleaving 3: mod acquires lock and pauses before write while /rate waits on the same lockfile.
      let releaseModWrite;
      let modInsideLock;
      const modEnteredLock = new Promise((resolve) => { modInsideLock = resolve; });
      const delayedFs = {
        ...fs,
        async write(filePath, content, options) {
          if (filePath.endsWith(".tmp")) {
            modInsideLock();
            await new Promise((done) => { releaseModWrite = done; });
          }
          return fs.write(filePath, content, options);
        },
      };
      const sRev = newFeedbackSession(() => 0);
      sRev.autoTurns = 2;
      sRev.turnsSinceSurvey = 2;
      const lRev = newFeedbackLifecycle();
      const revNow = NOW + 90 * 60_000;
      const modReversePromise = claimAndPersistFeedbackPrompt({
        fs: delayedFs,
        home,
        conversation: "sess-rev",
        generation: lRev.generation,
        lifecycle: lRev,
        session: sRev,
        checkStartedAt: revNow,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => revNow,
      });
      await modEnteredLock;
      const rateReversePromise = recordClaudeSessionRated(home, {
        sessionId: "sess-rev",
        grade: "bad",
        now: revNow + 500,
      });
      await new Promise((r) => setTimeout(r, 40));
      releaseModWrite();
      const [revMod, revRate] = await Promise.all([modReversePromise, rateReversePromise]);
      assert.equal(revMod.kind, "remind");
      assert.equal(revMod.persisted, true);
      assert.equal(revRate, true);
      const afterReverse = await readFeedbackState(home);
      assert.equal(afterReverse.sessions["sess-rev"]?.nudgedAt, revNow);
      assert.equal(afterReverse.sessions["sess-rev"]?.ratedAt, revNow + 500);
      assert.equal(afterReverse.sessions["sess-rev"]?.grade, "bad");
      assert.equal(afterReverse.consecutiveIgnored, 0);
      assert.equal(afterReverse.backoffUntil, 0);
    });
  });

  it("handles Claude Code text-only ENOENT HooksError and StoreDeleteResult { isDeleted } on a fresh HOME without misclassifying refusals", async () => {
    const rpcNotFound = new Error("nexus-ultrafast: $.fs.stat(/tmp/home/.nexus/claude/feedback-state.json.lock) failed: ENOENT");
    rpcNotFound.name = "HooksError";
    assert.equal(isModFsNotFoundError(rpcNotFound), true);
    assert.equal(isModFsNotFoundError(Object.assign(new Error("missing"), { code: "ENOENT" })), true);
    assert.equal(isModFsNotFoundError(new Error("ENOENT: no such file or directory")), true);

    const refusalWithEnoentInPath = new Error("nexus-ultrafast: $.fs.stat(/tmp/ENOENT/rate.md) refused: outside allowed root");
    refusalWithEnoentInPath.name = "HooksError";
    assert.equal(isModFsNotFoundError(refusalWithEnoentInPath), false);
    assert.equal(isModFsNotFoundError(new Error("nexus-ultrafast: $.fs.stat(/tmp/x) failed: EACCES")), false);
    assert.equal(isModFsNotFoundError(new Error("nexus-ultrafast: $.fs.stat(/tmp/x) failed: ENOTDIR")), false);

    await withTempHome("mod-claude-rpc-enoent", async (home) => {
      const baseFs = makeDiskModFs();
      let lockReadCountAfterRemove = 0;
      let removeCallCount = 0;
      let lockRemoved = false;
      const trackedFs = {
        ...baseFs,
        async read(filePath) {
          if (filePath.endsWith(".lock") && lockRemoved) lockReadCountAfterRemove += 1;
          return baseFs.read(filePath);
        },
        async remove(filePath, options) {
          if (filePath.endsWith(".lock")) {
            removeCallCount += 1;
            lockRemoved = true;
          }
          return baseFs.remove(filePath, options);
        },
      };

      const userSettings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
      };
      // Fresh HOME with no commands/rate.md files must still treat Nexus /rate as active.
      assert.equal(
        await isNexusRateCommandActive({ fs: trackedFs, userSettings, home, cwd: home, root: home }),
        true,
      );

      const offSession = newFeedbackSession(() => 0);
      offSession.autoTurns = 1;
      offSession.turnsSinceSurvey = 1;
      const offLifecycle = newFeedbackLifecycle();
      const offTipOutcome = await claimAndPersistFeedbackPrompt({
        fs: trackedFs,
        home,
        conversation: "sess-fresh-off",
        generation: offLifecycle.generation,
        lifecycle: offLifecycle,
        session: offSession,
        checkStartedAt: NOW,
        settingsEnabledAtStart: false,
        allowRateCommand: true,
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(offTipOutcome.kind, "none");
      assert.equal(offTipOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).lastRateTipAt, 0);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const tipSession = newFeedbackSession(() => 0);
      tipSession.autoTurns = 1;
      tipSession.turnsSinceSurvey = 1;
      const tipLifecycle = newFeedbackLifecycle();
      const tipOutcome = await claimAndPersistFeedbackPrompt({
        fs: trackedFs,
        home,
        conversation: "sess-fresh-tip",
        generation: tipLifecycle.generation,
        lifecycle: tipLifecycle,
        session: tipSession,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(tipOutcome.kind, "tip");
      assert.equal(tipOutcome.persisted, true);
      assert.equal(removeCallCount, 2);
      assert.equal(lockReadCountAfterRemove, 0);
      assert.equal((await readFeedbackState(home)).lastRateTipAt, NOW);
      assert.equal((await readFeedbackState(home)).lastRateTipDay, NOW_DAY);

      const surveySession = newFeedbackSession(() => 0);
      surveySession.autoTurns = 2;
      surveySession.turnsSinceSurvey = 2;
      const surveyLifecycle = newFeedbackLifecycle();
      const surveyOutcome = await claimAndPersistFeedbackPrompt({
        fs: trackedFs,
        home,
        conversation: "sess-fresh-survey",
        generation: surveyLifecycle.generation,
        lifecycle: surveyLifecycle,
        session: surveySession,
        checkStartedAt: NOW + 1_000,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW + 1_000,
        random: () => 0,
      });
      assert.equal(surveyOutcome.kind, "remind");
      assert.equal(surveyOutcome.persisted, true);
      assert.equal(
        await persistModFeedbackRated({
          fs: trackedFs,
          home,
          sessionId: "sess-fresh-survey",
          grade: "good",
          now: NOW + 2_000,
        }),
        true,
      );
      const finalState = await readFeedbackState(home);
      assert.equal(finalState.ratedTimestamps.length, 1);
      assert.equal(finalState.sessions["sess-fresh-survey"]?.grade, "good");
      await assert.rejects(() => lstat(feedbackStateLockPath(home)), { code: "ENOENT" });
    });
  });

  it("does not nudge on $.session.model() rejection or non-string on live-model builds, and falls back only when the API is absent", async () => {
    await withTempHome("mod-model-error-vs-unavailable", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      const errored = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-err",
        sessionModelRead: async () => {
          throw new Error("transient read failure");
        },
      });
      const errHooks = errored.createHooks({ random: () => 0 });
      await errHooks.onSessionStart(errored.host, { waitForHint: true });
      await errHooks.onTurnComplete(errored.host, { isError: false });
      await errHooks.onTurnComplete(errored.host, { isError: false });
      assert.equal(errored.getPrompt(), null);
      assert.equal(errored.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      errHooks.stopTimers();

      const syncTypeErr = createFakeFeedbackEngine({
        home,
        now: NOW + 15_000,
        sessionId: "sess-sync-typeerr",
        sessionModelRead: () => {
          throw new TypeError("internal helper is not a function");
        },
      });
      const syncTypeErrHooks = syncTypeErr.createHooks({ random: () => 0 });
      await syncTypeErrHooks.onSessionStart(syncTypeErr.host, { waitForHint: true });
      await syncTypeErrHooks.onTurnComplete(syncTypeErr.host, { isError: false });
      await syncTypeErrHooks.onTurnComplete(syncTypeErr.host, { isError: false });
      assert.equal(syncTypeErr.getPrompt(), null);
      assert.equal(syncTypeErr.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      syncTypeErrHooks.stopTimers();

      const nonString = createFakeFeedbackEngine({
        home,
        now: NOW + 30_000,
        sessionId: "sess-non-string",
        sessionModelRead: async () => 42,
      });
      const nonStringHooks = nonString.createHooks({ random: () => 0 });
      await nonStringHooks.onSessionStart(nonString.host, { waitForHint: true });
      await nonStringHooks.onTurnComplete(nonString.host, { isError: false });
      await nonStringHooks.onTurnComplete(nonString.host, { isError: false });
      assert.equal(nonString.getPrompt(), null);
      assert.equal(nonString.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      nonStringHooks.stopTimers();

      const unavailable = createFakeFeedbackEngine({
        home,
        now: NOW + 60_000,
        sessionId: "sess-legacy",
        sessionModelRead: null,
      });
      const legacyHooks = unavailable.createHooks({ random: () => 0 });
      await legacyHooks.onSessionStart(unavailable.host, { waitForHint: true });
      assert.equal(unavailable.getHint(), FEEDBACK_PROMPT_HINT);
      await legacyHooks.onTurnComplete(unavailable.host, { isError: false });
      assert.deepEqual(unavailable.getPrompt(), {
        sessionId: "sess-legacy",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      legacyHooks.stopTimers();
    });
  });

  it("clears an idle daily /rate tip when its assigned hour closes, independent of survey watch deadline", async () => {
    await withTempHome("mod-feedback-tip-window-expiry", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const nearEndMs = new Date(2026, 5, 15, 9, 59, 0, 0).getTime();
      const dayKey = localDayKeyFromMs(nearEndMs);
      const engine = createFakeFeedbackEngine({ home, now: nearEndMs, sessionId: "sess-tip-expire" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      const tipPrompt = engine.getPrompt();
      assert.deepEqual(tipPrompt, {
        sessionId: "sess-tip-expire",
        status: "tip",
        tipWindowDay: dayKey,
        tipWindowHour: 9,
      });
      assert.equal(isWithinRateTipWindow(nearEndMs, dayKey, 9), true);
      assert.equal(isRateTipPromptActive(tipPrompt, nearEndMs), true);
      assert.equal(isRateTipPromptActive(tipPrompt, nearEndMs + 60_000), false);
      assert.equal(isRateTipPromptActive({ sessionId: "sess-tip-expire", status: "tip" }, nearEndMs), false);
      assert.equal(msUntilRateTipWindowEnd(nearEndMs, dayKey, 9), 60_000);

      await engine.advanceTime(59_000);
      await hooks.state.watchPending;
      await hooks.state.tipExpiryPending;
      assert.deepEqual(engine.getPrompt(), tipPrompt);

      await engine.advanceTime(1_000);
      await hooks.state.watchPending;
      await hooks.state.tipExpiryPending;
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      engine.setSessionId("sess-survey-watch");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-survey-watch", status: "remind" });
      assert.ok(hooks.state.watch);
      await engine.advanceTime(FEEDBACK_WATCH_MAX_MS);
      await hooks.state.watchPending;
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(hooks.state.watch, null);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-survey-watch", status: "remind" });
      hooks.stopTimers();
    });
  });

  it("clears an idle daily /rate tip on opt-out even after the 10-minute survey watch deadline", async () => {
    await withTempHome("mod-feedback-tip-late-opt-out", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-tip-late-off" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-tip-late-off",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });

      await engine.advanceTime(FEEDBACK_WATCH_MAX_MS + 60_000);
      await hooks.state.watchPending;
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-tip-late-off",
        status: "tip",
        tipWindowDay: NOW_DAY,
        tipWindowHour: 9,
      });
      assert.ok(hooks.state.watch);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      hooks.stopTimers();
    });
  });

  it("aborts and reverts tip state when opt-out races with state write or hour ends during writePrompt", async () => {
    await withTempHome("mod-feedback-tip-optout-and-write-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-optout-race" });
      let onStateRename = null;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE) && onStateRename) {
          const cb = onStateRename;
          onStateRename = null;
          await cb();
        }
        return res;
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      onStateRename = () => writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.lastRateTipAt, 0);
      assert.deepEqual(persisted.rateTipShownDays, []);

      // Re-enable in the same home: today stays eligible only because the opted-out claim was reverted.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const nearEndMs = new Date(2026, 5, 15, 9, 59, 59, 950).getTime();
      const afterEndMs = new Date(2026, 5, 15, 10, 0, 0, 50).getTime();
      engine.setSessionId("sess-write-prompt-cross");
      engine.setNow(nearEndMs);
      const baseWritePrompt = engine.host.writePrompt;
      let crossOnWrite = true;
      engine.host.writePrompt = async (value) => {
        const res = await baseWritePrompt(value);
        if (crossOnWrite && value?.status === "tip") {
          crossOnWrite = false;
          engine.setNow(afterEndMs);
        }
        return res;
      };
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.lastRateTipAt, 0);
      assert.deepEqual(persisted.rateTipShownDays, []);
      hooks.stopTimers();
    });
  });

  it("reports windowWriteFailed instead of treating an unpersisted daily window assignment as saved", async () => {
    await withTempHome("mod-feedback-window-write-fail", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const baseFs = makeDiskModFs();
      const failingFs = {
        ...baseFs,
        async rename() {
          throw new Error("EACCES");
        },
      };
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 1;
      session.turnsSinceSurvey = 1;
      const lifecycle = newFeedbackLifecycle();
      // random=() => 0.5 assigns hour 13 while NOW is hour 9, taking the window-only write branch.
      const outcome = await claimAndPersistFeedbackPrompt({
        fs: failingFs,
        home,
        conversation: "sess-window-fail",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW,
        random: () => 0.5,
      });
      assert.equal(outcome.kind, "none");
      assert.equal(outcome.persisted, false);
      assert.equal(outcome.windowAssigned, false);
      assert.equal(outcome.windowWriteFailed, true);
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.rateTipWindowDay, "");
      assert.equal(persisted.rateTipWindowHour, null);

      const okOutcome = await claimAndPersistFeedbackPrompt({
        fs: baseFs,
        home,
        conversation: "sess-window-ok",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        now: () => NOW,
        random: () => 0.5,
      });
      assert.equal(okOutcome.kind, "none");
      assert.equal(okOutcome.persisted, false);
      assert.equal(okOutcome.windowAssigned, true);
      assert.equal(okOutcome.windowWriteFailed, false);
      const persistedAfter = await readFeedbackState(home);
      assert.equal(persistedAfter.rateTipWindowDay, NOW_DAY);
      assert.equal(persistedAfter.rateTipWindowHour, 13);
    });
  });

  it("preserves concurrent ratings saved during stalled tip publication and selectively reverts only the matching tip claim", async () => {
    await withTempHome("mod-feedback-tip-rollback-preserves-rating", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const nearEndMs = new Date(2026, 5, 15, 9, 59, 59, 0).getTime();
      const stalledMs = nearEndMs + FEEDBACK_STATE_LOCK_STALE_MS + 1_000;
      const dayKey = localDayKeyFromMs(nearEndMs);

      const engine = createFakeFeedbackEngine({ home, now: nearEndMs, sessionId: "sess-stalled-tip" });
      let tipClaimed = false;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE)) tipClaimed = true;
        return res;
      };
      let simulatedStall = false;
      const baseClockNow = engine.host.clock.now;
      engine.host.clock.now = async () => {
        if (tipClaimed && !simulatedStall) {
          simulatedStall = true;
          engine.setNow(stalledMs);
          const rated = await persistModFeedbackRated({
            fs: engine.host.fs,
            home,
            sessionId: "sess-concurrent-rate",
            grade: "good",
            now: stalledMs,
            clock: () => stalledMs,
          });
          assert.equal(rated, true);
        }
        return baseClockNow();
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      assert.equal(simulatedStall, true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);

      const persisted = await readFeedbackState(home);
      assert.deepEqual(persisted.ratedTimestamps, [stalledMs]);
      assert.equal(persisted.sessions["sess-concurrent-rate"]?.grade, "good");
      assert.equal(persisted.sessions["sess-concurrent-rate"]?.ratedAt, stalledMs);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.backoffUntil, 0);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.lastRateTipAt, 0);
      assert.deepEqual(persisted.rateTipShownDays, []);
      assert.equal(persisted.rateTipWindowDay, dayKey);
      assert.equal(persisted.rateTipWindowHour, 9);
      await assert.rejects(() => lstat(feedbackStateLockPath(home)), { code: "ENOENT" });
      hooks.stopTimers();

      const nextDay = "2026-06-16";
      const nextDayAt = stalledMs + 24 * 60 * 60 * 1000;
      const multiDay = revertRateTipShown(
        {
          ratedTimestamps: [stalledMs],
          lastRateTipAt: nextDayAt,
          lastRateTipDay: nextDay,
          rateTipShownDays: [dayKey, nextDay],
        },
        { dayKey, claimedAt: nearEndMs, prevLastRateTipAt: 0, prevRateTipShownDays: [] },
      );
      assert.equal(multiDay.changed, true);
      assert.deepEqual(multiDay.state.rateTipShownDays, [nextDay]);
      assert.equal(multiDay.state.lastRateTipDay, nextDay);
      assert.equal(multiDay.state.lastRateTipAt, nextDayAt);

      const replacedSameDay = revertRateTipShown(
        {
          lastRateTipAt: nearEndMs + 500,
          lastRateTipDay: dayKey,
          rateTipShownDays: [dayKey],
        },
        { dayKey, claimedAt: nearEndMs, prevLastRateTipAt: 0, prevRateTipShownDays: [] },
      );
      assert.equal(replacedSameDay.changed, false);
      assert.deepEqual(replacedSameDay.state.rateTipShownDays, [dayKey]);
    });
  });

  it("retries transient tip revert failures, reports persistent revert failures, and reverts when publishTip throws", async () => {
    await withTempHome("mod-feedback-tip-revert-retry-and-throw", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const baseFs = makeDiskModFs();
      const settings = { enabled: true, cooldownMinutes: 60 };

      let renameCalls = 0;
      let failedFirstRevert = false;
      const flakyRevertFs = {
        ...baseFs,
        async rename(from, to) {
          if (to.endsWith(FEEDBACK_STATE_FILE)) {
            renameCalls += 1;
            if (renameCalls === 2 && !failedFirstRevert) {
              failedFirstRevert = true;
              throw new Error("EBUSY");
            }
          }
          return baseFs.rename(from, to);
        },
      };

      const session1 = newFeedbackSession(() => 0);
      session1.autoTurns = 1;
      session1.turnsSinceSurvey = 1;
      const lifecycle1 = newFeedbackLifecycle();
      const retriedOutcome = await claimAndPersistFeedbackPrompt({
        fs: flakyRevertFs,
        home,
        conversation: "sess-revert-retry",
        generation: lifecycle1.generation,
        lifecycle: lifecycle1,
        session: session1,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        publishTip: async () => ({ published: false, settingsEnabled: true, now: NOW }),
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(failedFirstRevert, true);
      assert.equal(retriedOutcome.kind, "none");
      assert.equal(retriedOutcome.persisted, false);
      assert.equal(retriedOutcome.published, false);
      assert.equal(retriedOutcome.tipReverted, true);
      const afterRetry = await readFeedbackState(home);
      assert.equal(afterRetry.lastRateTipDay, "");
      assert.equal(afterRetry.lastRateTipAt, 0);
      assert.deepEqual(afterRetry.rateTipShownDays, []);
      assert.equal(
        evaluateRateTip({
          settings,
          state: afterRetry,
          isAutoSession: true,
          completedTurns: 1,
          now: NOW,
          localDay: NOW_DAY,
          localHour: 9,
        }).reason,
        "eligible",
      );

      const session2 = newFeedbackSession(() => 0);
      session2.autoTurns = 1;
      session2.turnsSinceSurvey = 1;
      const lifecycle2 = newFeedbackLifecycle();
      const throwOutcome = await claimAndPersistFeedbackPrompt({
        fs: baseFs,
        home,
        conversation: "sess-publish-throw",
        generation: lifecycle2.generation,
        lifecycle: lifecycle2,
        session: session2,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        publishTip: async () => {
          throw new Error("prompt atom unavailable");
        },
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(throwOutcome.kind, "none");
      assert.equal(throwOutcome.persisted, false);
      assert.equal(throwOutcome.published, false);
      assert.equal(throwOutcome.tipReverted, true);
      const afterThrow = await readFeedbackState(home);
      assert.equal(afterThrow.lastRateTipDay, "");
      assert.equal(afterThrow.lastRateTipAt, 0);
      assert.deepEqual(afterThrow.rateTipShownDays, []);
      assert.equal(
        evaluateRateTip({
          settings,
          state: afterThrow,
          isAutoSession: true,
          completedTurns: 1,
          now: NOW,
          localDay: NOW_DAY,
          localHour: 9,
        }).reason,
        "eligible",
      );

      let stateRenames = 0;
      const persistentFailFs = {
        ...baseFs,
        async rename(from, to) {
          if (to.endsWith(FEEDBACK_STATE_FILE)) {
            stateRenames += 1;
            if (stateRenames >= 2) throw new Error("EACCES");
          }
          return baseFs.rename(from, to);
        },
      };
      const session3 = newFeedbackSession(() => 0);
      session3.autoTurns = 1;
      session3.turnsSinceSurvey = 1;
      const lifecycle3 = newFeedbackLifecycle();
      const failedOutcome = await claimAndPersistFeedbackPrompt({
        fs: persistentFailFs,
        home,
        conversation: "sess-revert-fail",
        generation: lifecycle3.generation,
        lifecycle: lifecycle3,
        session: session3,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        allowRateCommand: true,
        publishTip: async () => ({ published: false, settingsEnabled: true, now: NOW }),
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(stateRenames, 3);
      assert.equal(failedOutcome.kind, "none");
      assert.equal(failedOutcome.published, false);
      assert.equal(failedOutcome.tipReverted, false);
    });
  });

  it("does not leave an orphaned tip when /clear completes during publishTip readPrompt or writePrompt", async () => {
    await withTempHome("mod-feedback-tip-clear-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-before-clear" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      let tipClaimWritten = false;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE)) tipClaimWritten = true;
        return res;
      };

      const writtenPrompts = [];
      const baseWritePrompt = engine.host.writePrompt;
      engine.host.writePrompt = async (value) => {
        writtenPrompts.push(value);
        return baseWritePrompt(value);
      };

      let clearedDuringReadPrompt = false;
      const baseReadPrompt = engine.host.readPrompt;
      engine.host.readPrompt = async () => {
        const val = await baseReadPrompt();
        if (tipClaimWritten && !clearedDuringReadPrompt) {
          clearedDuringReadPrompt = true;
          engine.setSessionId("sess-after-clear-1");
          await hooks.onSessionEnd(engine.host, { reason: "clear" });
        }
        return val;
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(clearedDuringReadPrompt, true);
      assert.equal(writtenPrompts.some((p) => p?.status === "tip"), false);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.deepEqual(persisted.rateTipShownDays, []);

      engine.host.readPrompt = baseReadPrompt;
      let clearedDuringWritePrompt = false;
      engine.host.writePrompt = async (value) => {
        if (value?.status === "tip" && !clearedDuringWritePrompt) {
          clearedDuringWritePrompt = true;
          engine.setSessionId("sess-after-clear-2");
          await hooks.onSessionEnd(engine.host, { reason: "clear" });
        }
        return baseWritePrompt(value);
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(clearedDuringWritePrompt, true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.deepEqual(persisted.rateTipShownDays, []);
      hooks.stopTimers();
    });
  });

  it("bounds AbovePrompt clock waits so a stalled $.clock.now() never blocks native surveys or prompt rendering", async () => {
    const tipPrompt = {
      sessionId: "sess-clock-bound",
      status: "tip",
      tipWindowDay: NOW_DAY,
      tipWindowHour: 9,
    };
    const remindPrompt = { sessionId: "sess-clock-bound", status: "remind" };

    let clockCalls = 0;
    const stalledClock = () => {
      clockCalls += 1;
      return new Promise(() => {});
    };

    const surveyRes = await resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: true,
      isWorking: false,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: stalledClock,
    });
    assert.equal(surveyRes, null);
    assert.equal(clockCalls, 0);

    const workingRes = await resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: false,
      isWorking: true,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: stalledClock,
    });
    assert.equal(workingRes, null);
    assert.equal(clockCalls, 0);

    const remindRes = await resolveVisibleFeedbackPrompt(remindPrompt, {
      hasSurvey: false,
      isWorking: false,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: stalledClock,
    });
    assert.deepEqual(remindRes, remindPrompt);
    assert.equal(clockCalls, 0);

    const scheduled = [];
    const fakeAfter = (ms, fn) => {
      const entry = { ms, fn, cancelled: false };
      scheduled.push(entry);
      return {
        cancel() {
          entry.cancelled = true;
        },
      };
    };

    let stalledSettled = false;
    const stalledPromise = resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: false,
      isWorking: false,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: stalledClock,
      after: fakeAfter,
    }).then((val) => {
      stalledSettled = true;
      return val;
    });
    assert.equal(clockCalls, 1);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, FEEDBACK_RENDER_CLOCK_TIMEOUT_MS);
    assert.equal(stalledSettled, false);
    scheduled[0].fn();
    assert.equal(await stalledPromise, null);
    assert.equal(scheduled[0].cancelled, true);

    scheduled.length = 0;
    const activeRes = await resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: false,
      isWorking: false,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: async () => NOW,
      after: fakeAfter,
    });
    assert.deepEqual(activeRes, tipPrompt);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].cancelled, true);

    scheduled.length = 0;
    const expiredRes = await resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: false,
      isWorking: false,
      bannerShowing: false,
      bannerNow: 0,
      clockNow: async () => NOW + 60 * 60_000,
      after: fakeAfter,
    });
    assert.equal(expiredRes, null);
    assert.equal(scheduled[0].cancelled, true);

    const bannerReuseRes = await resolveVisibleFeedbackPrompt(tipPrompt, {
      hasSurvey: false,
      isWorking: false,
      bannerShowing: false,
      bannerNow: NOW,
      clockNow: stalledClock,
      after: fakeAfter,
    });
    assert.deepEqual(bannerReuseRes, tipPrompt);
    assert.equal(clockCalls, 1);

    assert.equal(
      await readBoundedClockNow(async () => {
        throw new Error("clock failed");
      }, { after: fakeAfter }),
      null,
    );
    assert.equal(
      await readBoundedClockNow(stalledClock, {
        after: () => {
          throw new Error("after unavailable");
        },
      }),
      null,
    );
  });

  it("reverts tip claim and cleans up prompt without orphaned watchers when publishTip clock reads reject", async () => {
    await withTempHome("mod-feedback-tip-clock-reject", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-clock-pre-write" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      let tipClaimWritten = false;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE)) tipClaimWritten = true;
        return res;
      };

      const writtenPrompts = [];
      const baseWritePrompt = engine.host.writePrompt;
      let tipPromptWritten = false;
      engine.host.writePrompt = async (value) => {
        writtenPrompts.push(value);
        const res = await baseWritePrompt(value);
        if (value?.status === "tip") tipPromptWritten = true;
        return res;
      };

      const baseClockNow = engine.host.clock.now;
      let failMode = "pre-write";
      let preWriteRejections = 0;
      let postWriteRejections = 0;
      engine.host.clock.now = async () => {
        if (failMode === "pre-write" && tipClaimWritten) {
          preWriteRejections += 1;
          throw new Error("clock pre-write unavailable");
        }
        if (failMode === "post-write" && tipPromptWritten) {
          postWriteRejections += 1;
          throw new Error("clock post-write unavailable");
        }
        return baseClockNow();
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.ok(preWriteRejections >= 1);
      assert.equal(writtenPrompts.some((p) => p?.status === "tip"), false);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.lastRateTipAt, 0);
      assert.deepEqual(persisted.rateTipShownDays, []);
      await assert.rejects(() => lstat(feedbackStateLockPath(home)), { code: "ENOENT" });

      failMode = "post-write";
      tipClaimWritten = false;
      tipPromptWritten = false;
      writtenPrompts.length = 0;
      engine.setSessionId("sess-clock-post-write");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.ok(postWriteRejections >= 1);
      assert.equal(writtenPrompts.some((p) => p?.status === "tip"), true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.equal(hooks.state.tipExpiry, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, "");
      assert.equal(persisted.lastRateTipAt, 0);
      assert.deepEqual(persisted.rateTipShownDays, []);
      await assert.rejects(() => lstat(feedbackStateLockPath(home)), { code: "ENOENT" });

      failMode = "none";
      engine.setSessionId("sess-clock-recovered");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "tip");
      assert.notEqual(hooks.state.tipExpiry, null);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.lastRateTipDay, NOW_DAY);
      assert.deepEqual(persisted.rateTipShownDays, [NOW_DAY]);
      hooks.stopTimers();
    });
  });
});
