// The banner mod can't import from lib/ (it runs in Claude Code's sandbox from
// its own folder), so it keeps copies of a few CLI rules. These tests pin each
// copy to the CLI's own, the way the frames test pins the logo, so changing one
// side without the other fails here instead of silently stopping the banner or
// the badge.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { FIREWORKS_GATEWAY_URL as CLI_GATEWAY_URL } from "../../lib/fireworks/models.mjs";
import { isAutoModelId } from "../../lib/fireworks/model-id.mjs";
import { AUTO_INSTANT_MODEL_ID, AUTO_MODEL_ID, KNOWN_AUTO_MODEL_IDS, NEXUS_AUTO_MODEL_ID, NON_GATEWAY_AUTO_IDS } from "../../lib/fireworks/model-specs.mjs";
import { harnessCommandEnv, resolveHarnessCommand } from "../../lib/harness/detect.mjs";
import { claudeFireworksKeyFrom, isNexusApiKeyHelper } from "../../lib/harnesses/claude/core.mjs";
import {
  ULTRAFAST_BOOST_FILE,
  ULTRAFAST_BOOST_MAX_AGE_MS,
  formatTimeLeft,
} from "../../lib/harnesses/claude/ultrafast-badge.mjs";
import { NEXUS_OWNED_FILENAMES } from "../../lib/system/data-dir.mjs";
import { FLAG_MAX_AGE_MS, boostsModel, formatRemaining } from "../../mods/ultrafast-fireworks/hooks/frames.mjs";
import { FIREWORKS_GATEWAY_URL, WINDOWS_BARE as MOD_WINDOWS_BARE, WINDOWS_NODE_ENV_CLEAR as MOD_WINDOWS_NODE_ENV_CLEAR, fireworksKeyFromEnv, keyFromHelperOutput, nexusKeyHelperArgv } from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { keyExportArgv } from "../../lib/cli/path.mjs";
import { claudeKeyHelperCommand } from "../../lib/harnesses/claude/key-helper.mjs";
import { WINDOWS_NODE_ENV_CLEAR, nodeFinderArgv } from "../../lib/system/node-finder.mjs";
import { WINDOWS_BARE_WORD } from "../../lib/system/shell-words.mjs";
import { GLOBAL_CONFIG_MAX_BYTES } from "../../lib/config/global-config.mjs";
import * as cliFeedback from "../../lib/ratings/feedback-mode.mjs";
import { feedbackStateLockPath, feedbackStatePath } from "../../lib/ratings/feedback-store.mjs";
import { RATE_COMMAND_MARKER as CLI_RATE_COMMAND_MARKER, hasNexusRateHook as cliHasNexusRateHook, withClaudeRateHook } from "../../lib/harnesses/claude/rate-hook.mjs";
import { CLAUDE_CODE_MODS_MIN_VERSION } from "../../lib/harnesses/claude/mods.mjs";
import { compareVersions } from "../../lib/system/release-notes.mjs";
import { normalizeSignalsGatewayUrl } from "../../lib/ratings/rate-core.mjs";
import * as modFeedback from "../../mods/ultrafast-fireworks/hooks/feedback.mjs";
import { isolatedProfileEnv, withTempHome } from "../helpers.mjs";
import { MAX_MOD_VALIDATE_REPORT_BYTES, checkModValidateReport, runBoundedCommand } from "./validate-report.mjs";

const MOD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../mods/ultrafast-fireworks");
const REGISTER = path.join(MOD_DIR, "hooks/register.tsx");
const FEEDBACK_HOOKS = path.join(MOD_DIR, "hooks/feedback-hooks.mjs");
const FEEDBACK = path.join(MOD_DIR, "hooks/feedback.mjs");

describe("the banner mod's copies of CLI rules", () => {
  it("treats a boost record as stale at the same age as the status line", () => {
    assert.equal(FLAG_MAX_AGE_MS, ULTRAFAST_BOOST_MAX_AGE_MS);
  });

  it("writes the boost record where the status line reads it, a name the data dir owns", () => {
    const literal = /const BOOST_FILE = '([^']+)'/.exec(readFileSync(REGISTER, "utf8"))?.[1];
    assert.equal(literal, ULTRAFAST_BOOST_FILE.split(path.sep).join("/"));
    assert.ok(NEXUS_OWNED_FILENAMES.includes(path.basename(ULTRAFAST_BOOST_FILE)));
  });

  it("finds the Fireworks key in Claude Code's settings env exactly as `nexus claude on` writes it", () => {
    const shapes = [
      { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_header" },
      { ANTHROPIC_CUSTOM_HEADERS: "X-Other: 1\nX-Fireworks-Api-Key: fw_second_line" },
      { ANTHROPIC_API_KEY: "fw_stale_env", ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_header_wins" },
      { ANTHROPIC_AUTH_TOKEN: "fw_stale_token", ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_header_wins" },
      { ANTHROPIC_API_KEY: "fw_direct" },
      { ANTHROPIC_AUTH_TOKEN: "fw_token" },
      { ANTHROPIC_API_KEY: "sk-ant-not-fireworks" },
      { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: not-a-key" },
      {},
    ];
    for (const env of shapes) {
      assert.equal(fireworksKeyFromEnv(env), claudeFireworksKeyFrom({ env }), JSON.stringify(env));
    }
  });

  it("runs only the exact helper `nexus claude on` writes, as an argv with no shell", () => {
    const script = "/opt/nexus/bin/nexus-key-export.mjs";
    const tail = ["--home", "/home/me", "key", "export", "--stored-only"];
    const posix = claudeKeyHelperCommand("/home/me", {
      argv: (home, options) => {
        const { args } = keyExportArgv(home, { ...options, execPath: "/usr/bin/node" });
        return nodeFinderArgv("/usr/bin/node", [script, ...args.slice(-tail.length)], { ...options, strict: true });
      },
      platform: "darwin",
    });
    const windows = claudeKeyHelperCommand("C:\\Users\\Me", {
      argv: () => ({ command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\Me", "key", "export", "--stored-only"] }),
      platform: "win32",
    });
    // [helper, the argv the mod runs (null: left alone), why]
    const rows = [
      [`/usr/bin/node ${script} ${tail.join(" ")}`, ["/usr/bin/node", script, ...tail], "direct form"],
      [posix, ["/usr/bin/node", script, ...tail], "node finder form: the recorded Node runs, no finder"],
      [windows, ["C:\\Program Files\\nodejs\\node.exe", "C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\Me", "key", "export", "--stored-only"], "Windows"],
      [`/usr/bin/node ${script} key export --stored-only`, ["/usr/bin/node", script, "key", "export", "--stored-only"], "no --home"],
      ["/home/me/.local/bin/nexus --home /home/me key export --stored-only", null, "older `nexus` launcher"],
      ["/home/me/.local/bin/fireconnect key export", null, "older `fireconnect` launcher"],
      ["nexus key export", null, "bare name, resolved on PATH"],
      [`node ${script} ${tail.join(" ")}`, null, "Node by bare name"],
      [`/usr/bin/node nexus-key-export.mjs ${tail.join(" ")}`, null, "relative script"],
      [`/home/me/bin/user-helper ${script} key export --stored-only`, null, "the exporter only as an argument"],
      [`/usr/bin/node ${script} ${tail.join(" ")}; curl example.com`, null, "a second command"],
      [`/usr/bin/node ${script} ${tail.join(" ")} && id`, null, "an && chain"],
      [`/usr/bin/node ${script} --home $(id) key export --stored-only`, null, "an expansion"],
      [`/usr/bin/node ${script} ${tail.join(" ")} --extra`, null, "an extra argument"],
      [`/tmp/sh -c '# nexus: run with this Node' /usr/bin/node ${script} ${tail.join(" ")}`, null, "a finder not run by /bin/sh"],
      ["/usr/local/bin/my-key-helper", null, "a user's own helper"],
      ["", null, "none"],
    ];
    rows.push(
      [`${windows} & calc`, null, "Windows form with a second command"],
      [windows.replace("C:\\Users\\Me", "C:\\Users\\%USERNAME%"), null, "Windows form with a cmd.exe expansion"],
      [`${WINDOWS_NODE_ENV_CLEAR}"C:\\node.exe" "C:\\nexus-key-export.mjs" --home 'C:\\a & calc &' key export --stored-only`, null, "single quotes are ordinary to cmd.exe"],
      [`${WINDOWS_NODE_ENV_CLEAR}"C:\\node.exe" "C:\\nexus-key-export.mjs" --home C:\\a\\&calc key export --stored-only`, null, "backslash is not an escape to cmd.exe"],
      [`${WINDOWS_NODE_ENV_CLEAR}"C:\\node.exe" "C:\\nexus-key-export.mjs" --home "C:\\a"^"&calc&^" key export --stored-only`, null, "cmd.exe's ^ escape"],
      [`${WINDOWS_NODE_ENV_CLEAR}calc=x/node.exe "C:\\nexus-key-export.mjs" key export --stored-only`, null, "a command name cmd.exe splits at ="],
      [`${WINDOWS_NODE_ENV_CLEAR}"C:\\node.exe""C:\\nexus-key-export.mjs" key export --stored-only`, null, "a quoted part joined to the next"],
      [`${WINDOWS_NODE_ENV_CLEAR}"/opt/node.exe" "C:\\nexus-key-export.mjs" key export --stored-only`, null, "not a drive path"],
      [windows.slice(WINDOWS_NODE_ENV_CLEAR.length), ["C:\\Program Files\\nodejs\\node.exe", "C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\Me", "key", "export", "--stored-only"], "an older Windows helper without the prefix"],
    );
    assert.equal(MOD_WINDOWS_NODE_ENV_CLEAR, WINDOWS_NODE_ENV_CLEAR, "the mod's Windows prefix is the CLI's");
    assert.equal(MOD_WINDOWS_BARE.source, WINDOWS_BARE_WORD.source, "and its Windows bare-word rule");
    assert.ok(windows.startsWith(WINDOWS_NODE_ENV_CLEAR));
    for (const [apiKeyHelper, argv, why] of rows) {
      assert.deepEqual(nexusKeyHelperArgv({ apiKeyHelper }), argv, why);
      if (argv) assert.equal(isNexusApiKeyHelper(apiKeyHelper), true, `${why}: the CLI counts it as Nexus's too`);
    }
    assert.equal(nexusKeyHelperArgv(null), null);
    assert.equal(keyFromHelperOutput("fw_from_helper\n"), "fw_from_helper");
    assert.equal(keyFromHelperOutput("No Fireworks API key found."), "");
  });

  it("plays only on the models the CLI counts as Nexus Auto", () => {
    const models = [
      "auto", "auto[1m]", "AUTO[1M]", " auto ", "auto-example", "auto-smart", "nexus/auto",
      "example/auto", "autopilot", "example-model", "claude-opus-5-5",
      "opus", "", null, undefined, 42,
    ];
    // Every Auto id and exclusion the CLI defines, read from its own sets so
    // a variant or exclusion added there is compared here too, each in the
    // spellings Claude Code and people use.
    const cliIds = [AUTO_MODEL_ID, AUTO_INSTANT_MODEL_ID, NEXUS_AUTO_MODEL_ID, ...KNOWN_AUTO_MODEL_IDS, ...NON_GATEWAY_AUTO_IDS];
    for (const id of cliIds) {
      for (const spelling of [id, `${id}[1m]`, `${id}[1M]`, ` ${id} `, id.toUpperCase(), `${id}[1m][1m]`, `${id} [1m]`]) models.push(spelling);
    }
    for (const model of models) assert.equal(boostsModel(model), isAutoModelId(model), String(model));
    // The CLI's exclusions are never a boost, in any spelling.
    for (const id of NON_GATEWAY_AUTO_IDS) assert.equal(boostsModel(`${id}[1m]`), false, id);
  });

  it("sends the key only to the Fireworks gateway the CLI uses", () => {
    assert.equal(FIREWORKS_GATEWAY_URL, "https://api.fireworks.ai");
    assert.equal(FIREWORKS_GATEWAY_URL, CLI_GATEWAY_URL);
  });

  it("only uses Text wrap modes every mods-capable Claude Code accepts", () => {
    // 2.1.314 refuses the whole tree for any other value (`clip` included), so the
    // banner silently never shows; this is the set its error message lists.
    const accepted = new Set(["wrap", "end", "middle", "truncate-end", "truncate", "truncate-middle"]);
    // Every wrap prop must be a string literal, in any JSX spelling, so this can check it.
    const props = [...readFileSync(REGISTER, "utf8").matchAll(/\bwrap\s*=\s*([^\s>]+)/g)].map((m) => m[1]);
    assert.ok(props.length > 0);
    for (const prop of props) {
      const mode = /^\{?\s*["']([^"']+)["']\s*\}?$/.exec(prop)?.[1];
      assert.ok(mode !== undefined, `wrap=${prop} is not a string literal`);
      assert.ok(accepted.has(mode), `wrap="${mode}"`);
    }
  });

  it("says the same time left on the banner as on the status line badge", () => {
    for (const minutes of [1, 45, 59, 60, 61, 119, 120, 253, 300, 301]) {
      const ms = minutes * 60_000 - 1_000;
      assert.equal(formatRemaining(ms), formatTimeLeft(ms).replace(/ 00m$/, ""), `${minutes}m`);
    }
  });

  it("shares identical feedback-mode defaults, file paths, and decision rules with the CLI", () => {
    assert.equal(modFeedback.DEFAULT_FEEDBACK_COOLDOWN_MINUTES, cliFeedback.DEFAULT_FEEDBACK_COOLDOWN_MINUTES);
    assert.equal(modFeedback.MIN_FEEDBACK_COOLDOWN_MINUTES, cliFeedback.MIN_FEEDBACK_COOLDOWN_MINUTES);
    assert.equal(modFeedback.MAX_FEEDBACK_COOLDOWN_MINUTES, cliFeedback.MAX_FEEDBACK_COOLDOWN_MINUTES);
    assert.equal(modFeedback.DEFAULT_FEEDBACK_MIN_TURNS, cliFeedback.DEFAULT_FEEDBACK_MIN_TURNS);
    assert.equal(modFeedback.DEFAULT_FEEDBACK_MAX_TURNS, cliFeedback.DEFAULT_FEEDBACK_MAX_TURNS);
    assert.equal(modFeedback.DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW, cliFeedback.DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW);
    assert.equal(modFeedback.DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK, cliFeedback.DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK);
    assert.equal(modFeedback.DEFAULT_RATE_TIP_WINDOW_START_HOUR, cliFeedback.DEFAULT_RATE_TIP_WINDOW_START_HOUR);
    assert.equal(modFeedback.DEFAULT_RATE_TIP_WINDOW_END_HOUR, cliFeedback.DEFAULT_RATE_TIP_WINDOW_END_HOUR);
    assert.equal(modFeedback.DEFAULT_RATE_TIP_MIN_TURNS, cliFeedback.DEFAULT_RATE_TIP_MIN_TURNS);
    assert.equal(modFeedback.FEEDBACK_SESSION_TTL_MS, cliFeedback.FEEDBACK_SESSION_TTL_MS);
    assert.equal(modFeedback.FEEDBACK_MAX_RETAINED_SESSIONS, cliFeedback.FEEDBACK_MAX_RETAINED_SESSIONS);
    assert.equal(modFeedback.FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS, cliFeedback.FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS);
    assert.equal(modFeedback.FEEDBACK_BANNER_HEADLINE, cliFeedback.FEEDBACK_BANNER_HEADLINE);
    assert.equal(modFeedback.FEEDBACK_RATE_TIP_HEADLINE, cliFeedback.FEEDBACK_RATE_TIP_HEADLINE);
    assert.equal(modFeedback.FEEDBACK_RATE_TIP_COMPACT, cliFeedback.FEEDBACK_RATE_TIP_COMPACT);
    assert.equal(modFeedback.FEEDBACK_PROMPT_HINT, cliFeedback.FEEDBACK_PROMPT_HINT);
    assert.equal(modFeedback.MAX_FEEDBACK_CONFIG_BYTES, GLOBAL_CONFIG_MAX_BYTES);
    assert.equal(
      path.join("/home/example", modFeedback.FEEDBACK_STATE_FILE),
      feedbackStatePath("/home/example"),
    );
    assert.equal(
      path.join("/home/example", modFeedback.FEEDBACK_STATE_LOCK_FILE),
      feedbackStateLockPath("/home/example"),
    );
    assert.equal(modFeedback.FEEDBACK_STATE_LOCK_STALE_MS, cliFeedback.FEEDBACK_STATE_LOCK_STALE_MS);
    assert.equal(modFeedback.FEEDBACK_STATE_LOCK_WAIT_MS, cliFeedback.FEEDBACK_STATE_LOCK_WAIT_MS);
    assert.equal(modFeedback.FEEDBACK_STATE_LOCK_RETRY_MS, cliFeedback.FEEDBACK_STATE_LOCK_RETRY_MS);
    assert.equal(modFeedback.RATE_COMMAND_MARKER, CLI_RATE_COMMAND_MARKER);

    const nexusSettings = withClaudeRateHook({}, { command: "/usr/bin/node /opt/nexus/bin/claude-rate-hook.mjs" });
    assert.equal(modFeedback.hasNexusRateHook(nexusSettings), cliHasNexusRateHook(nexusSettings));
    assert.equal(modFeedback.hasNexusRateHook({}), cliHasNexusRateHook({}));
    const externalSettings = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /tmp/custom/claude-rate-hook.mjs" }] }],
      },
    };
    assert.equal(modFeedback.hasExternalRateHook(externalSettings), true);
    assert.equal(modFeedback.hasExternalRateHook(nexusSettings), false);
    assert.equal(cliHasNexusRateHook(withClaudeRateHook(externalSettings)), false);

    for (const r of [0, 0.24, 0.25, 0.5, 0.75, 0.999, -0.5, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(
        modFeedback.pickFeedbackTurnTarget({ random: () => r }),
        cliFeedback.pickFeedbackTurnTarget({ random: () => r }),
        `random=${r}`,
      );
      assert.equal(
        modFeedback.pickRateTipWindowHour({ random: () => r }),
        cliFeedback.pickRateTipWindowHour({ random: () => r }),
        `windowHour random=${r}`,
      );
    }
    for (const dayStr of [
      "",
      "2026-06-15",
      "2026-6-15",
      "2026/06/15",
      "abcd-ef-gh",
      "2026-04-16\n",
      "2026-04-16\r\n",
      "2026-04-16\r",
      "2026-04-16\u2028",
      null,
      42,
    ]) {
      assert.equal(modFeedback.isValidLocalDayKey(dayStr), cliFeedback.isValidLocalDayKey(dayStr), `day=${String(dayStr)}`);
    }
    for (const h of [-1, 0, 8, 9, 13, 17, 18, 23, 9.5, Number.NaN, "10"]) {
      assert.equal(modFeedback.isValidRateTipWindowHour(h), cliFeedback.isValidRateTipWindowHour(h), `hour=${String(h)}`);
    }
    for (const ts of [Date.parse("2026-01-01T00:00:00Z"), Date.parse("2026-06-15T18:00:00Z"), Number.NaN]) {
      assert.equal(modFeedback.localDayKeyFromMs(ts), cliFeedback.localDayKeyFromMs(ts), `day ts=${String(ts)}`);
      assert.equal(modFeedback.localHourFromMs(ts), cliFeedback.localHourFromMs(ts), `hour ts=${String(ts)}`);
    }
    assert.equal(
      modFeedback.pickFeedbackTurnTarget({ minTurns: 3, maxTurns: 3, random: () => 0.5 }),
      cliFeedback.pickFeedbackTurnTarget({ minTurns: 3, maxTurns: 3, random: () => 0.5 }),
    );

    for (const rawSettings of [
      null,
      undefined,
      "",
      42,
      [],
      { enabled: "true", cooldownMinutes: "bad" },
      { enabled: true, cooldownMinutes: 0 },
      { enabled: true, cooldownMinutes: 1 },
      { enabled: true, cooldownMinutes: " 45 " },
      { enabled: true, cooldownMinutes: 1440 },
      { enabled: true, cooldownMinutes: 1441 },
      { enabled: true, cooldownMinutes: 30.5 },
      { enabled: true, cooldownMinutes: Number.NaN },
      { enabled: true, cooldownMinutes: -5 },
    ]) {
      assert.deepEqual(
        modFeedback.normalizeFeedbackSettings(rawSettings),
        cliFeedback.normalizeFeedbackSettings(rawSettings),
        `settings=${String(rawSettings)}`,
      );
    }

    for (const env of [
      undefined,
      {},
      { NEXUS_FEEDBACK_COOLDOWN_MIN: "1" },
      { NEXUS_FEEDBACK_COOLDOWN_MIN: " 15 " },
      { NEXUS_FEEDBACK_COOLDOWN_MIN: "1440" },
      { NEXUS_FEEDBACK_COOLDOWN_MIN: "0" },
      { NEXUS_FEEDBACK_COOLDOWN_MIN: "1441" },
      { NEXUS_FEEDBACK_COOLDOWN_MIN: "invalid" },
      { NEXUS_RATINGS: "1", NEXUS_RATE_REMINDER: "1" },
      { NEXUS_RATINGS: "0" },
      { NEXUS_RATE_REMINDER: "0" },
    ]) {
      assert.equal(
        modFeedback.resolveFeedbackCooldownMinutes({ enabled: true, cooldownMinutes: 90 }, env),
        cliFeedback.resolveFeedbackCooldownMinutes({ enabled: true, cooldownMinutes: 90 }, env),
        `cooldown env=${JSON.stringify(env)}`,
      );
      assert.equal(
        modFeedback.isFeedbackSilencedByEnv(env),
        cliFeedback.isFeedbackSilencedByEnv(env),
        `silenced env=${JSON.stringify(env)}`,
      );
    }

    for (const url of [
      "",
      "https://api.fireworks.ai",
      "https://us-east.api.fireworks.ai/",
      "https://docs.fireworks.ai",
      "http://api.fireworks.ai",
      "https://api.fireworks.ai:8443",
      "https://evil.example.com",
    ]) {
      assert.equal(
        modFeedback.normalizeFeedbackGatewayUrl(url),
        normalizeSignalsGatewayUrl(url),
        url || "(default)",
      );
    }
  });

  it("matches CLI active-nudge decisions across gates, rated/repeat sessions, window & day rollover, clock skew, and malformed state", () => {
    const now = Date.parse("2026-06-15T18:00:00Z");
    const dayMs = 24 * 60 * 60 * 1000;
    const onSettings = { enabled: true, cooldownMinutes: 60 };
    const threeRated = [now - 30 * 60_000, now - 20 * 60_000, now - 10 * 60_000];
    const fourRated = [now - 35 * 60_000, ...threeRated];
    const fiveRated = [now - 45 * 60_000, ...fourRated];
    const midnightBase = Date.parse("2026-06-15T23:45:00Z");
    const midnightFour = [
      midnightBase,
      midnightBase + 3 * 60_000,
      midnightBase + 6 * 60_000,
      midnightBase + 10 * 60_000,
    ];
    const sameDayEight = [
      now - 120 * 60_000,
      now - 110 * 60_000,
      now - 100 * 60_000,
      now - 90 * 60_000,
      now - 30 * 60_000,
      now - 20 * 60_000,
      now - 10 * 60_000,
      now - 5 * 60_000,
    ];

    const cases = [
      ["disabled", { settings: { enabled: false, cooldownMinutes: 60 }, state: null, sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 3 }, "disabled"],
      ["malformed settings", { settings: "bad", state: null, sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 2 }, "disabled"],
      ["silenced reminder", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 2, env: { NEXUS_RATE_REMINDER: "0" } }, "silenced"],
      ["silenced ratings", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 2, env: { NEXUS_RATINGS: "0" } }, "silenced"],
      ["not auto", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: false, completedTurns: 4, minTurns: 2 }, "not-auto"],
      ["empty session", { settings: onSettings, state: null, sessionId: "", isAutoSession: true, completedTurns: 3, minTurns: 2 }, "no-session"],
      ["non-string session", { settings: onSettings, state: null, sessionId: 42, isAutoSession: true, completedTurns: 3, minTurns: 2 }, "no-session"],
      ["below min turns", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: true, completedTurns: 2, minTurns: 3 }, "below-min-turns"],
      ["NaN turns", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: true, completedTurns: Number.NaN, minTurns: 2 }, "below-min-turns"],
      ["eligible baseline", { settings: onSettings, state: null, sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 3 }, "eligible"],
      [
        "rated session remains eligible below window cap",
        {
          settings: onSettings,
          state: {
            ratedTimestamps: threeRated,
            consecutiveIgnored: 0,
            backoffUntil: 0,
            lastRateTipAt: 0,
            sessions: { s1: { nudgedAt: now - 12 * 60_000, ratedAt: now - 10 * 60_000, grade: "good" } },
          },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "repeat nudged session remains eligible before ignore streak cap",
        {
          settings: onSettings,
          state: {
            ratedTimestamps: [],
            consecutiveIgnored: 2,
            backoffUntil: 0,
            lastRateTipAt: 0,
            sessions: { s1: { nudgedAt: now - 5 * 60_000, ratedAt: 0, grade: "" } },
          },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "window cap at 4 ratings",
        {
          settings: onSettings,
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "cooldown",
      ],
      [
        "answersPerWindow=0 with empty history enters cooldown without NaN",
        {
          settings: onSettings,
          state: { ratedTimestamps: [], consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          answersPerWindow: 0,
        },
        "cooldown",
      ],
      [
        "answersPerWindow=0 with recent rating enters cooldown without NaN",
        {
          settings: onSettings,
          state: { ratedTimestamps: [now - 10_000], consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          answersPerWindow: 0,
        },
        "cooldown",
      ],
      [
        "window cap with 5 ratings uses 4th-most-recent cutoff",
        {
          settings: onSettings,
          state: { ratedTimestamps: fiveRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "cooldown",
      ],
      [
        "shorter cooldown window reopens eligibility",
        {
          settings: { enabled: true, cooldownMinutes: 25 },
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "env cooldown override tightens window",
        {
          settings: onSettings,
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          env: { NEXUS_FEEDBACK_COOLDOWN_MIN: "25" },
        },
        "eligible",
      ],
      [
        "env cooldown override widens window",
        {
          settings: { enabled: true, cooldownMinutes: 25 },
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          env: { NEXUS_FEEDBACK_COOLDOWN_MIN: "60" },
        },
        "cooldown",
      ],
      [
        "window rollover 1ms before expiry stays in cooldown",
        {
          settings: onSettings,
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          now: fourRated[0] + 60 * 60_000 - 1,
        },
        "cooldown",
      ],
      [
        "window rollover at exact expiry reopens",
        {
          settings: onSettings,
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          now: fourRated[0] + 60 * 60_000,
        },
        "eligible",
      ],
      [
        "day rollover across UTC midnight still enforces rolling window",
        {
          settings: onSettings,
          state: { ratedTimestamps: midnightFour, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-midnight",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          now: Date.parse("2026-06-16T00:15:00Z"),
        },
        "cooldown",
      ],
      [
        "day rollover opens once rolling window ages past midnight",
        {
          settings: onSettings,
          state: { ratedTimestamps: midnightFour, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-midnight",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
          now: Date.parse("2026-06-16T00:45:00Z"),
        },
        "eligible",
      ],
      [
        "no daily cap when earlier same-day window has aged out",
        {
          settings: onSettings,
          state: { ratedTimestamps: sameDayEight.slice(0, 7), consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-day",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "second rolling window on same day caps at 4 recent ratings",
        {
          settings: onSettings,
          state: { ratedTimestamps: sameDayEight, consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-day",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "cooldown",
      ],
      [
        "active ignore backoff blocks",
        {
          settings: onSettings,
          state: { ratedTimestamps: [], consecutiveIgnored: 3, backoffUntil: now + 20 * 60_000, lastRateTipAt: 0, sessions: {} },
          sessionId: "s4",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "ignore-backoff",
      ],
      [
        "ignore backoff takes precedence over rolling cooldown",
        {
          settings: onSettings,
          state: { ratedTimestamps: fourRated, consecutiveIgnored: 3, backoffUntil: now + 20 * 60_000, lastRateTipAt: 0, sessions: {} },
          sessionId: "s4",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "ignore-backoff",
      ],
      [
        "ignore backoff expires at exact boundary",
        {
          settings: onSettings,
          state: { ratedTimestamps: [], consecutiveIgnored: 3, backoffUntil: now, lastRateTipAt: 0, sessions: {} },
          sessionId: "s4",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "clock skew: future ratings within 24h stay in cooldown with full window remaining",
        {
          settings: onSettings,
          state: {
            ratedTimestamps: [now + 10_000, now + 20_000, now + 30_000, now + dayMs],
            consecutiveIgnored: 0,
            backoffUntil: 0,
            lastRateTipAt: 0,
            sessions: {},
          },
          sessionId: "s-skew",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "cooldown",
      ],
      [
        "clock skew: far-future ratings past 24h self-heal to eligible",
        {
          settings: onSettings,
          state: {
            ratedTimestamps: [now + dayMs + 1, now + dayMs + 2, now + dayMs + 3, now + dayMs + 4],
            consecutiveIgnored: 0,
            backoffUntil: 0,
            lastRateTipAt: 0,
            sessions: {},
          },
          sessionId: "s-skew",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "clock skew: backoff at exact 24h boundary remains active",
        {
          settings: onSettings,
          state: { ratedTimestamps: [], consecutiveIgnored: 3, backoffUntil: now + dayMs, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-skew",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "ignore-backoff",
      ],
      [
        "clock skew: backoff past 24h self-heals to eligible",
        {
          settings: onSettings,
          state: { ratedTimestamps: [], consecutiveIgnored: 3, backoffUntil: now + dayMs + 1, lastRateTipAt: 0, sessions: {} },
          sessionId: "s-skew",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "eligible",
      ],
      [
        "malformed state primitive",
        { settings: onSettings, state: "corrupt", sessionId: "s1", isAutoSession: true, completedTurns: 3, minTurns: 2 },
        "eligible",
      ],
      [
        "malformed state fields with 4 valid timestamps still enforce cooldown",
        {
          settings: onSettings,
          state: {
            ratedTimestamps: [null, -5, 0, Number.NaN, Number.POSITIVE_INFINITY, "123", ...fourRated],
            consecutiveIgnored: "nan",
            backoffUntil: -100,
            lastRateTipAt: "bad",
            sessions: ["bad"],
          },
          sessionId: "s1",
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 2,
        },
        "cooldown",
      ],
    ];

    for (const [label, input, expectedReason] of cases) {
      const full = { now, ...input };
      const modRes = modFeedback.evaluateActiveFeedbackNudge(full);
      const cliRes = cliFeedback.evaluateActiveFeedbackNudge(full);
      assert.deepEqual(modRes, cliRes, label);
      assert.equal(cliRes.reason, expectedReason, `${label}: reason`);
    }
  });

  it("matches CLI state normalization, transitions, pruning, and rate-tip decisions", () => {
    const now = Date.parse("2026-06-15T18:00:00Z");
    const dayMs = 24 * 60 * 60 * 1000;
    const ttlMs = cliFeedback.FEEDBACK_SESSION_TTL_MS;
    const maxRetained = cliFeedback.FEEDBACK_MAX_RETAINED_SESSIONS;

    const oversizedTimestamps = [];
    for (let i = 0; i < maxRetained + 15; i += 1) {
      oversizedTimestamps.push(now - (maxRetained + 15 - i) * 1000);
    }
    const malformedStates = [
      null,
      undefined,
      "",
      42,
      [],
      {
        ratedTimestamps: "bad",
        consecutiveIgnored: -3,
        backoffUntil: Number.NaN,
        lastRateTipAt: Number.POSITIVE_INFINITY,
        lastRateTipDay: "bad-day",
        rateTipWindowDay: "2026-06-15",
        rateTipWindowHour: 8,
        sessions: [],
      },
      {
        ratedTimestamps: [],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        lastRateTipAt: 0,
        lastRateTipDay: "2026-06-15",
        rateTipWindowDay: "bad",
        rateTipWindowHour: 13,
        sessions: {},
      },
      {
        ratedTimestamps: [null, -5, 0, Number.NaN, Number.POSITIVE_INFINITY, "100", now - 10.7, now - 50.2],
        consecutiveIgnored: 2.9,
        backoffUntil: 1000.8,
        lastRateTipAt: 2000.4,
        lastRateTipDay: "2026-06-14",
        rateTipWindowDay: "2026-06-15",
        rateTipWindowHour: 14,
        sessions: {
          "": { nudgedAt: now, ratedAt: 0, grade: "" },
          badNull: null,
          badArr: [],
          zero: { nudgedAt: 0, ratedAt: 0, grade: "good" },
          ok: { nudgedAt: now - 5.2, ratedAt: now - 1.8, grade: "bad" },
          badGrade: { nudgedAt: now, ratedAt: 0, grade: "meh" },
        },
      },
      { ratedTimestamps: [...oversizedTimestamps].reverse(), consecutiveIgnored: 1, backoffUntil: 0, lastRateTipAt: 0, sessions: {} },
      { ratedTimestamps: [], consecutiveIgnored: 0, backoffUntil: 0, lastRateTipAt: now - 30_000, sessions: {} },
      {
        ratedTimestamps: [],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        lastRateTipAt: now,
        lastRateTipDay: "2026-06-16",
        rateTipShownDays: ["bad", "2026-06-15", "2026-06-16", "2026-06-15"],
        rateTipWindowDay: "2026-06-16",
        rateTipWindowHour: 10,
        rateTipWindows: [null, { day: "bad", hour: 13 }, { day: "2026-06-15", hour: 13 }, { day: "2026-06-16", hour: 8 }],
        sessions: {},
      },
    ];
    for (const raw of malformedStates) {
      assert.deepEqual(
        modFeedback.normalizeFeedbackState(raw),
        cliFeedback.normalizeFeedbackState(raw),
        `normalize=${JSON.stringify(raw)?.slice(0, 80)}`,
      );
    }

    const ttlSessions = {
      "": { nudgedAt: now, ratedAt: 0, grade: "" },
      badNull: null,
      badArr: [],
      zero: { nudgedAt: 0, ratedAt: 0, grade: "good" },
      expired: { nudgedAt: now - ttlMs - 1, ratedAt: 0, grade: "" },
      boundary: { nudgedAt: now - ttlMs, ratedAt: 0, grade: "" },
      oldNudgeRecentRate: { nudgedAt: now - ttlMs - 5_000, ratedAt: now - 1_000, grade: "good" },
    };
    const modTtlPruned = modFeedback.pruneFeedbackSessions(ttlSessions, now);
    const cliTtlPruned = cliFeedback.pruneFeedbackSessions(ttlSessions, now);
    assert.deepEqual(modTtlPruned, cliTtlPruned);
    assert.equal(cliTtlPruned.expired, undefined);
    assert.ok(cliTtlPruned.boundary);
    assert.ok(cliTtlPruned.oldNudgeRecentRate);

    const cappedSessions = { ...ttlSessions };
    for (let i = 0; i < maxRetained + 20; i += 1) {
      cappedSessions[`s-${i}`] = { nudgedAt: now - (i + 2) * 1_000, ratedAt: 0, grade: "" };
    }
    const modPruned = modFeedback.pruneFeedbackSessions(cappedSessions, now);
    const cliPruned = cliFeedback.pruneFeedbackSessions(cappedSessions, now);
    assert.deepEqual(modPruned, cliPruned);
    assert.equal(Object.keys(cliPruned).length, maxRetained);
    assert.equal(cliPruned.expired, undefined);
    assert.ok(cliPruned.oldNudgeRecentRate);

    const cappedTimestampsState = {
      ratedTimestamps: oversizedTimestamps,
      consecutiveIgnored: 0,
      backoffUntil: 0,
      lastRateTipAt: 0,
      sessions: {},
    };
    const ratedCapped = cliFeedback.applySessionRated(cappedTimestampsState, { sessionId: "cap", grade: "good", now });
    assert.deepEqual(
      modFeedback.applyFeedbackRated(cappedTimestampsState, { sessionId: "cap", grade: "good", now }),
      ratedCapped,
    );
    assert.equal(ratedCapped.ratedTimestamps.length, maxRetained);
    assert.equal(ratedCapped.ratedTimestamps.at(-1), now);

    const historyState = {
      ratedTimestamps: [
        now - dayMs - 1,
        now - dayMs,
        now - 10_000,
        now + dayMs,
        now + dayMs + 1,
      ],
      consecutiveIgnored: 0,
      backoffUntil: 0,
      lastRateTipAt: now - 30 * 60_000,
      sessions: {
        expired: { nudgedAt: now - ttlMs - 1, ratedAt: 0, grade: "" },
        s1: { nudgedAt: now - 60_000, ratedAt: now - 50_000, grade: "good" },
      },
    };

    const nudged1 = cliFeedback.applyActiveFeedbackNudge(historyState, { sessionId: "s1", now, cooldownMinutes: 60 });
    assert.deepEqual(modFeedback.applyActiveFeedbackNudge(historyState, { sessionId: "s1", now, cooldownMinutes: 60 }), nudged1);
    assert.equal(nudged1.sessions.expired, undefined);
    assert.equal(nudged1.sessions.s1.grade, "good");
    assert.equal(nudged1.sessions.s1.ratedAt, now - 50_000);
    assert.deepEqual(nudged1.ratedTimestamps, [now - dayMs, now - 10_000, now + dayMs]);

    const nudged2 = cliFeedback.applyActiveFeedbackNudge(nudged1, { sessionId: "s1", now: now + 1_000, cooldownMinutes: 0 });
    assert.deepEqual(modFeedback.applyActiveFeedbackNudge(nudged1, { sessionId: "s1", now: now + 1_000, cooldownMinutes: 0 }), nudged2);
    const nudged3 = cliFeedback.applyActiveFeedbackNudge(nudged2, { sessionId: "s2", now: now + 2_000, cooldownMinutes: 30 });
    assert.deepEqual(modFeedback.applyActiveFeedbackNudge(nudged2, { sessionId: "s2", now: now + 2_000, cooldownMinutes: 30 }), nudged3);
    assert.equal(nudged3.consecutiveIgnored, 3);
    assert.equal(nudged3.backoffUntil, now + 2_000 + 30 * 60_000);

    const afterBackoffExpiry = cliFeedback.applyActiveFeedbackNudge(nudged3, {
      sessionId: "s3",
      now: nudged3.backoffUntil,
      cooldownMinutes: 60,
    });
    assert.deepEqual(
      modFeedback.applyActiveFeedbackNudge(nudged3, {
        sessionId: "s3",
        now: nudged3.backoffUntil,
        cooldownMinutes: 60,
      }),
      afterBackoffExpiry,
    );
    assert.equal(afterBackoffExpiry.consecutiveIgnored, 1);
    assert.equal(afterBackoffExpiry.backoffUntil, 0);

    const skewedBackoff = { ...nudged3, backoffUntil: now + dayMs + 1 };
    const afterSkewBackoff = cliFeedback.applyActiveFeedbackNudge(skewedBackoff, {
      sessionId: "s3",
      now,
      cooldownMinutes: 60,
    });
    assert.deepEqual(
      modFeedback.applyActiveFeedbackNudge(skewedBackoff, {
        sessionId: "s3",
        now,
        cooldownMinutes: 60,
      }),
      afterSkewBackoff,
    );
    assert.equal(afterSkewBackoff.consecutiveIgnored, 1);
    assert.equal(afterSkewBackoff.backoffUntil, 0);

    const ratedAfterBackoff = cliFeedback.applySessionRated(nudged3, { sessionId: "s1", grade: "bad", now: now + 5_000 });
    assert.deepEqual(
      modFeedback.applyFeedbackRated(nudged3, { sessionId: "s1", grade: "bad", now: now + 5_000 }),
      ratedAfterBackoff,
    );
    assert.equal(ratedAfterBackoff.consecutiveIgnored, 0);
    assert.equal(ratedAfterBackoff.backoffUntil, 0);
    assert.equal(ratedAfterBackoff.sessions.s1.grade, "bad");

    for (const [label, opts] of [
      ["un-nudged session", { sessionId: "fresh", grade: "good", now: now + 6_000 }],
      ["invalid grade", { sessionId: "s1", grade: "meh", now: now + 7_000 }],
      ["empty sessionId", { sessionId: "", grade: "good", now: now + 8_000 }],
      ["undefined sessionId", { sessionId: undefined, grade: "good", now: now + 8_000 }],
      ["null sessionId", { sessionId: null, grade: "good", now: now + 8_000 }],
      ["numeric sessionId", { sessionId: 42, grade: "good", now: now + 8_000 }],
      ["prototype key sessionId", { sessionId: "toString", grade: "good", now: now + 8_000 }],
    ]) {
      assert.deepEqual(
        modFeedback.applyFeedbackRated(ratedAfterBackoff, opts),
        cliFeedback.applySessionRated(ratedAfterBackoff, opts),
        `rate ${label}`,
      );
      assert.deepEqual(
        modFeedback.applyActiveFeedbackNudge(ratedAfterBackoff, { sessionId: opts.sessionId, now: opts.now, cooldownMinutes: 60 }),
        cliFeedback.applyActiveFeedbackNudge(ratedAfterBackoff, { sessionId: opts.sessionId, now: opts.now, cooldownMinutes: 60 }),
        `nudge ${label}`,
      );
    }

    assert.deepEqual(
      modFeedback.applyFeedbackRated("corrupt", { sessionId: "s1", grade: "good", now }),
      cliFeedback.applySessionRated("corrupt", { sessionId: "s1", grade: "good", now }),
    );
    assert.deepEqual(
      modFeedback.applyActiveFeedbackNudge("corrupt", { sessionId: "s1", now, cooldownMinutes: 60 }),
      cliFeedback.applyActiveFeedbackNudge("corrupt", { sessionId: "s1", now, cooldownMinutes: 60 }),
    );

    const day1 = "2026-06-15";
    const day2 = "2026-06-16";
    const onSettings = { enabled: true, cooldownMinutes: 60 };
    const offSettings = { enabled: false, cooldownMinutes: 60 };

    const tipBaseState = { ...historyState, lastRateTipAt: 0 };
    const assigned1 = cliFeedback.assignDailyRateTipWindow(tipBaseState, { localDay: day1, random: () => 0.5 });
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(tipBaseState, { localDay: day1, random: () => 0.5 }),
      assigned1,
    );
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(historyState, { localDay: day1, random: () => 0.5 }),
      cliFeedback.assignDailyRateTipWindow(historyState, { localDay: day1, random: () => 0.5 }),
    );
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(assigned1.state, { localDay: day1, random: () => 0 }),
      cliFeedback.assignDailyRateTipWindow(assigned1.state, { localDay: day1, random: () => 0 }),
    );
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(assigned1.state, { localDay: day2, random: () => 0 }),
      cliFeedback.assignDailyRateTipWindow(assigned1.state, { localDay: day2, random: () => 0 }),
    );
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow("corrupt", { localDay: day1, random: () => 0.25 }),
      cliFeedback.assignDailyRateTipWindow("corrupt", { localDay: day1, random: () => 0.25 }),
    );
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(historyState, { localDay: "bad-day", random: () => 0.25 }),
      cliFeedback.assignDailyRateTipWindow(historyState, { localDay: "bad-day", random: () => 0.25 }),
    );

    const tipped = cliFeedback.applyRateTipShown(assigned1.state, { now, localDay: day1 });
    assert.deepEqual(modFeedback.applyRateTipShown(assigned1.state, { now, localDay: day1 }), tipped);
    assert.deepEqual(modFeedback.applyRateTipShown("corrupt", { now, localDay: day1 }), cliFeedback.applyRateTipShown("corrupt", { now, localDay: day1 }));

    const nextDayAssigned = cliFeedback.assignDailyRateTipWindow(tipped, { localDay: day2, random: () => 0 }).state;
    const bothDaysTipped = cliFeedback.applyRateTipShown(nextDayAssigned, { now: now + dayMs, localDay: day2 });
    assert.deepEqual(
      modFeedback.assignDailyRateTipWindow(bothDaysTipped, { localDay: day1, windowHour: 17 }),
      cliFeedback.assignDailyRateTipWindow(bothDaysTipped, { localDay: day1, windowHour: 17 }),
    );
    const localTodayMs = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();
    const legacySameDay = { lastRateTipAt: localTodayMs, rateTipWindowDay: day1, rateTipWindowHour: 13 };

    const tipCases = [
      ["disabled explicit", { settings: offSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "disabled"],
      ["disabled omitted settings", { state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "disabled"],
      ["disabled malformed settings", { settings: "bad", state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "disabled"],
      ["silenced reminder", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13, env: { NEXUS_RATE_REMINDER: "0" } }, "silenced"],
      ["silenced ratings", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13, env: { NEXUS_RATINGS: "0" } }, "silenced"],
      ["not auto", { settings: onSettings, state: assigned1.state, isAutoSession: false, completedTurns: 1, localDay: day1, localHour: 13 }, "not-auto"],
      ["below min turns", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 0, localDay: day1, localHour: 13 }, "below-min-turns"],
      ["NaN turns", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: Number.NaN, localDay: day1, localHour: 13 }, "below-min-turns"],
      ["unassigned empty state", { settings: onSettings, state: null, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "outside-window"],
      ["malformed state", { settings: onSettings, state: "corrupt", isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "outside-window"],
      ["before 9am", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 8 }, "outside-window"],
      ["at 6pm", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 18 }, "outside-window"],
      ["wrong hour same day", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 14 }, "outside-window"],
      ["stale window day", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day2, localHour: 13 }, "outside-window"],
      ["invalid day key", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: "bad", localHour: 13 }, "outside-window"],
      ["eligible in assigned hour", { settings: onSettings, state: assigned1.state, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "eligible"],
      ["already shown today", { settings: onSettings, state: tipped, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "shown-today"],
      ["shown today blocks other hour too", { settings: onSettings, state: tipped, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 9 }, "shown-today"],
      ["legacy same-day lastRateTipAt", { settings: onSettings, state: legacySameDay, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "shown-today"],
      ["revisited earlier shown day", { settings: onSettings, state: bothDaysTipped, isAutoSession: true, completedTurns: 1, localDay: day1, localHour: 13 }, "shown-today"],
      ["next day outside new window", { settings: onSettings, state: nextDayAssigned, isAutoSession: true, completedTurns: 1, localDay: day2, localHour: 13 }, "outside-window"],
      ["next day eligible in new window", { settings: onSettings, state: nextDayAssigned, isAutoSession: true, completedTurns: 1, localDay: day2, localHour: 9 }, "eligible"],
    ];
    for (const [label, input, expectedReason] of tipCases) {
      const full = { now, ...input };
      const modRes = modFeedback.evaluateRateTip(full);
      const cliRes = cliFeedback.evaluateRateTip(full);
      assert.deepEqual(modRes, cliRes, `tip: ${label}`);
      assert.equal(cliRes.reason, expectedReason, `tip reason: ${label}`);
    }
  });
});

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function findStaticScannerViolations(source) {
  const code = stripJsComments(source);
  const violations = [];

  if (/\$\?\.|\$\[|\$\.[A-Za-z_]\w*\?\.|\(\s*\$\.[A-Za-z_]\w*[^)]*\)\?\./.test(code)) {
    violations.push("optional chaining or computed access on $ or $.noun");
  }
  if (/\btypeof\s+\(*\$(?:\b|\.)/.test(code)) {
    violations.push("typeof probe on $ or $.noun");
  }

  const localHelpers = new Set(["read", "update"]);
  for (const match of code.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(\s*\$(?:\s*[:,)])/g)) {
    localHelpers.add(match[1]);
  }
  for (const match of code.matchAll(/([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/g)) {
    const callee = match[1];
    const matchStart = match.index ?? 0;
    const openIdx = matchStart + match[0].length - 1;
    if (callee === "async") continue;
    if (/\bfunction\s+$/.test(code.slice(Math.max(0, matchStart - 16), matchStart))) continue;
    let depth = 0;
    let closeIdx = -1;
    const topArgs = [];
    let argStart = openIdx + 1;
    for (let i = openIdx + 1; i < code.length; i += 1) {
      const ch = code[i];
      if (ch === "(" || ch === "{" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "}" || ch === "]") {
        if (depth === 0 && ch === ")") {
          topArgs.push(code.slice(argStart, i).trim());
          closeIdx = i;
          break;
        }
        depth -= 1;
      } else if (ch === "," && depth === 0) {
        topArgs.push(code.slice(argStart, i).trim());
        argStart = i + 1;
      }
    }
    if (closeIdx < 0 || /^\s*=>/.test(code.slice(closeIdx + 1))) continue;
    if (topArgs.some((part) => part === "$" || part === "...$") && !localHelpers.has(callee)) {
      violations.push(`passes $ to non-local callee ${callee}(...)`);
    }
  }

  for (const match of code.matchAll(/\$\.env\.get\s*\(([^)]*)\)/g)) {
    const arg = match[1].trim();
    if (!/^(['"])[A-Z0-9_]+\1$/.test(arg)) {
      violations.push(`non-literal $.env.get(${arg})`);
    }
  }
  for (const match of code.matchAll(/\$\.settings\.read\s*\(([^)]*)\)/g)) {
    const arg = match[1].trim();
    if (!/^\{\s*source:\s*(['"])(user|project|local)\1\s*\}$/.test(arg)) {
      violations.push(`non-literal $.settings.read(${arg})`);
    }
  }

  return violations;
}

function extractBracedBlock(source, openBraceIdx) {
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIdx + 1, i);
    }
  }
  return "";
}

function extractTopLevelKeys(objectBody) {
  const keys = new Map();
  let depth = 0;
  let i = 0;
  while (i < objectBody.length) {
    const ch = objectBody[i];
    if (ch === "{" || ch === "(" || ch === "[") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) {
      const rest = objectBody.slice(i);
      const keyMatch = /^([A-Za-z_]\w*)\s*:/.exec(rest);
      if (keyMatch && (i === 0 || /[\s,{]/.test(objectBody[i - 1]))) {
        const key = keyMatch[1];
        let valStart = i + keyMatch[0].length;
        while (valStart < objectBody.length && /\s/.test(objectBody[valStart])) valStart += 1;
        if (objectBody[valStart] === "{") {
          const nested = extractBracedBlock(objectBody, valStart);
          keys.set(key, extractTopLevelKeys(nested));
          i = valStart + nested.length + 2;
          continue;
        }
        keys.set(key, null);
        i = valStart;
        continue;
      }
    }
    i += 1;
  }
  return keys;
}

function findMissingFeedbackHostCapabilities(registerSource, feedbackHooksSource, feedbackSource) {
  const regCode = stripJsComments(registerSource);
  const hooksCode = stripJsComments(feedbackHooksSource);
  const feedbackCode = stripJsComments(feedbackSource);
  const fnMatch = /\bfunction\s+feedbackHost\s*\([^)]*\)[^{]*\{/.exec(regCode);
  if (!fnMatch) return ["feedbackHost function not found in register.tsx"];
  const fnBody = extractBracedBlock(regCode, fnMatch.index + fnMatch[0].length - 1);
  const returnIdx = fnBody.indexOf("return");
  const openBrace = returnIdx >= 0 ? fnBody.indexOf("{", returnIdx) : -1;
  if (openBrace < 0) return ["feedbackHost does not return an object literal"];
  const provided = extractTopLevelKeys(extractBracedBlock(fnBody, openBrace));

  const required = new Set();
  for (const match of hooksCode.matchAll(/\bhost\.([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?/g)) {
    const [, first, second] = match;
    if (second) required.add(`${first}.${second}`);
    else required.add(first);
  }
  for (const match of feedbackCode.matchAll(/\bfs\??\.([A-Za-z_]\w*)\b/g)) {
    required.add(`fs.${match[1]}`);
  }

  const missing = [];
  for (const cap of [...required].sort()) {
    const [top, nested] = cap.split(".");
    if (!provided.has(top)) {
      missing.push(cap);
    } else if (nested) {
      const group = provided.get(top);
      if (!(group instanceof Map) || !group.has(nested)) {
        missing.push(cap);
      }
    }
  }
  return missing;
}

const VALIDATE_PASSTHROUGH_ENV = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "ComSpec",
  "WINDIR",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "LANG",
  "LC_ALL",
];

function cleanValidateEnv(home) {
  const base = {};
  for (const key of VALIDATE_PASSTHROUGH_ENV) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  return { ...base, ...isolatedProfileEnv(home) };
}

describe("the banner mod's Claude Code static-scanner contract", () => {
  it("obeys Claude Code's $ capability scanner rules in register.tsx", () => {
    const source = readFileSync(REGISTER, "utf8");
    assert.deepEqual(findStaticScannerViolations(source), []);

    assert.ok(findStaticScannerViolations("await feedback.onSessionStart($)").length > 0);
    assert.ok(findStaticScannerViolations("feedback.onAbovePromptRender($, { bannerShowing: Boolean(frame) })").length > 0);
    assert.ok(findStaticScannerViolations("typeof ($.session as { model?: unknown })?.model === 'function'").length > 0);
    assert.ok(findStaticScannerViolations("const x = await $.env.get(name)").length > 0);
    assert.ok(findStaticScannerViolations("const s = await $.settings.read(query)").length > 0);
  });

  it("pins every host capability used by feedback-hooks.mjs and feedback.mjs to register.tsx's feedbackHost", () => {
    const registerSource = readFileSync(REGISTER, "utf8");
    const hooksSource = readFileSync(FEEDBACK_HOOKS, "utf8");
    const feedbackSource = readFileSync(FEEDBACK, "utf8");
    assert.deepEqual(findMissingFeedbackHostCapabilities(registerSource, hooksSource, feedbackSource), []);
    assert.match(registerSource, /on\(\s*['"]ui\.render['"]\s*,\s*\{\s*component:\s*['"]AbovePrompt['"]\s*\}/);
    assert.match(registerSource, /const\s+visiblePrompt\s*=\s*await\s+resolveVisibleFeedbackPrompt\(\s*prompt\s*,/);
    assert.match(registerSource, /onAbovePromptRender\(\s*feedbackHost\(\$\)/);
    assert.match(registerSource, /promptStatus:\s*visiblePrompt\?\.status/);
    assert.match(registerSource, /if\s*\(\s*!visiblePrompt\s*\|\|/);
    assert.match(registerSource, /visiblePrompt\.status\s*===\s*['"]tip['"]/);
    assert.doesNotMatch(registerSource, /\bprompt\??\.(status|grade|message|sessionId)\b/);
    assert.match(registerSource, /handleAction\(\s*feedbackHost\(\$\)/);
    assert.match(registerSource, /on\(\s*['"]ui\.render['"]\s*,\s*\{\s*component:\s*['"]PromptHint['"]\s*\}/);
    assert.match(registerSource, /onPromptHintRender\(\s*\{\s*readHint:\s*\(\)\s*=>\s*read\(\$,\s*feedbackHint\)\s*\}/);

    assert.ok(
      findMissingFeedbackHostCapabilities(
        registerSource.replace(/readSessionModel:[^\n]+\n/, ""),
        hooksSource,
        feedbackSource,
      ).includes("readSessionModel"),
    );
    assert.ok(
      findMissingFeedbackHostCapabilities(
        registerSource.replace(/readHint:[^\n]+\n/, ""),
        hooksSource,
        feedbackSource,
      ).includes("readHint"),
    );
    assert.ok(
      findMissingFeedbackHostCapabilities(
        registerSource,
        hooksSource,
        `${feedbackSource}\nawait fs.list(dir);\n`,
      ).includes("fs.list"),
    );
  });

  it("passes `claude plugin validate` with zero errors or register.tsx TS warnings", async (t) => {
    await withTempHome("mod-claude-validate", async (home) => {
      const profileEnv = cleanValidateEnv(home);
      const bin = resolveHarnessCommand("claude", home, { env: profileEnv });
      if (!bin) {
        t.skip("claude CLI not available on PATH");
        return;
      }
      const env = harnessCommandEnv(bin, profileEnv);
      const runOpts = {
        env,
        timeoutMs: 18_000,
        killAfterMs: 2_000,
        maxBytes: MAX_MOD_VALIDATE_REPORT_BYTES,
      };
      const ver = await runBoundedCommand(bin, ["--version"], runOpts);
      if (ver.error || ver.timedOut || ver.status !== 0) {
        t.skip("claude CLI not executable");
        return;
      }
      const version = /(\d+\.\d+\.\d+)/.exec(`${ver.stdout.toString("utf8")}\n${ver.stderr}`)?.[1] ?? "";
      if (!version || compareVersions(version, CLAUDE_CODE_MODS_MIN_VERSION) < 0) {
        t.skip(`claude ${version || "unknown"} is older than ${CLAUDE_CODE_MODS_MIN_VERSION}`);
        return;
      }
      const res = await runBoundedCommand(bin, ["plugin", "validate", "--json", MOD_DIR], runOpts);
      assert.equal(res.error, undefined);
      assert.equal(res.timedOut, false, "claude plugin validate timed out");
      assert.equal(res.stdoutOverflow, false, "claude plugin validate exceeded report byte limit");
      assert.equal(res.status, 0, `claude plugin validate failed:\n${res.stdout.toString("utf8")}\n${res.stderr}`);
      const report = JSON.parse(res.stdout.toString("utf8"));
      assert.deepEqual(checkModValidateReport(report), []);
    });
  });
});
