import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { runFeedbackCommand } from "../../lib/cli/commands/feedback.mjs";
import { parseCli } from "../../lib/cli/parse-args.mjs";
import {
  readGlobalConfig,
  setHarnessState,
  withGlobalConfigLock,
  writeGlobalConfig,
} from "../../lib/config/global-config.mjs";
import {
  DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  FEEDBACK_MODE_SUMMARY,
} from "../../lib/ratings/feedback-mode.mjs";
import { recordClaudeSessionRated } from "../../lib/ratings/feedback-store.mjs";
import { runFireconnect, withTempHome } from "../helpers.mjs";

describe("nexus feedback argument parsing", () => {
  it("parses feedback subcommands and --cooldown forms", () => {
    assert.equal(parseCli(["feedback"]).command, "feedback");
    assert.equal(parseCli(["feedback"]).feedbackSubcommand, "");
    assert.equal(parseCli(["feedback", "on"]).feedbackSubcommand, "on");
    assert.equal(parseCli(["feedback", "off"]).feedbackSubcommand, "off");
    assert.equal(parseCli(["feedback", "status"]).feedbackSubcommand, "status");

    const withCooldown = parseCli(["feedback", "on", "--cooldown", "30"]);
    assert.equal(withCooldown.command, "feedback");
    assert.equal(withCooldown.feedbackSubcommand, "on");
    assert.equal(withCooldown.ctx.cooldownMinutes, 30);
    assert.equal(withCooldown.ctx.cooldownFromFlag, true);

    const withEquals = parseCli(["feedback", "--cooldown=90"]);
    assert.equal(withEquals.command, "feedback");
    assert.equal(withEquals.feedbackSubcommand, "");
    assert.equal(withEquals.ctx.cooldownMinutes, 90);
    assert.equal(withEquals.ctx.cooldownFromFlag, true);
  });

  it("rejects invalid cooldowns, unknown subcommands, and --cooldown on unrelated commands", () => {
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "0"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "1441"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "-5"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "abc"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown"]), /--cooldown requires a value/);
    assert.throws(() => parseCli(["feedback", "bogus"]), /Unknown feedback command: bogus/);
    assert.throws(() => parseCli(["claude", "on", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["status", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["claude", "demo", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["claude", "demo", "--cooldown=30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["demo", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
  });
});

describe("nexus feedback (CLI)", () => {
  it("shows default off state when nothing is configured", async () => {
    await withTempHome("feedback-default", async (home) => {
      const res = await runFireconnect(["feedback"], { HOME: home });
      assert.equal(res.code, 0, res.stderr);
      assert.ok(res.stdout.includes(FEEDBACK_MODE_SUMMARY));
      assert.match(res.stdout, /Status:\s+off/);
      assert.match(res.stdout, /Cooldown window:\s+60 minutes/);
      assert.match(res.stdout, /Hourly \/rate tip:/);
      assert.match(res.stdout, /nexus feedback on/);
      assert.doesNotMatch(res.stdout, /—/);

      const jsonRes = await runFireconnect(["feedback", "status", "--json"], { HOME: home });
      assert.equal(jsonRes.code, 0, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.enabled, false);
      assert.equal(parsed.cooldownMinutes, DEFAULT_FEEDBACK_COOLDOWN_MINUTES);
      assert.equal(parsed.effectiveCooldownMinutes, DEFAULT_FEEDBACK_COOLDOWN_MINUTES);
      assert.equal(parsed.harness, "claude");
      assert.equal(parsed.cadence.minTurns, 2);
      assert.equal(parsed.cadence.maxTurns, 5);
      assert.equal(parsed.cadence.answersPerWindow, 4);
      assert.equal(parsed.cadence.rateTipIntervalMinutes, 60);
    });
  });

  it("enables, tunes cooldown while on, preserves cooldown across off/on, and keeps unrelated config intact", async () => {
    await withTempHome("feedback-lifecycle", async (home) => {
      await writeGlobalConfig(home, { auto: { providers: ["fireworks"] } });

      const tuneWhileOff = await runFireconnect(["feedback", "--cooldown", "30"], { HOME: home });
      assert.notEqual(tuneWhileOff.code, 0);
      assert.match(tuneWhileOff.stderr, /Feedback mode is off/);
      assert.match(tuneWhileOff.stderr, /nexus feedback on --cooldown 30/);

      const onRes = await runFireconnect(["feedback", "on", "--cooldown", "30"], { HOME: home });
      assert.equal(onRes.code, 0, onRes.stderr);
      assert.match(onRes.stdout, /Feedback mode enabled \(cooldown window: 30 minutes\)/);
      let cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 30 });
      assert.deepEqual(cfg.auto.providers, ["fireworks"]);

      const tuneRes = await runFireconnect(["feedback", "--cooldown", "90"], { HOME: home });
      assert.equal(tuneRes.code, 0, tuneRes.stderr);
      assert.match(tuneRes.stdout, /Feedback mode cooldown set to 90 minutes/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 90 });

      assert.notEqual((await runFireconnect(["feedback", "off", "--cooldown", "30"], { HOME: home })).code, 0);
      assert.notEqual((await runFireconnect(["feedback", "status", "--cooldown", "30"], { HOME: home })).code, 0);

      const offRes = await runFireconnect(["feedback", "off"], { HOME: home });
      assert.equal(offRes.code, 0, offRes.stderr);
      assert.match(offRes.stdout, /Feedback mode disabled/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 90 });

      const reOnRes = await runFireconnect(["feedback", "on"], { HOME: home });
      assert.equal(reOnRes.code, 0, reOnRes.stderr);
      assert.match(reOnRes.stdout, /Feedback mode enabled \(cooldown window: 90 minutes\)/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 90 });
    });
  });

  it("reports rolling window activity and env overrides in status and --json", async () => {
    await withTempHome("feedback-status-activity", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "bad" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });

      const res = await runFireconnect(["feedback", "status", "--json"], {
        HOME: home,
        NEXUS_FEEDBACK_COOLDOWN_MIN: "45",
        NEXUS_RATE_REMINDER: "0",
      });
      assert.equal(res.code, 0, res.stderr);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.enabled, true);
      assert.equal(payload.cooldownMinutes, 60);
      assert.equal(payload.cooldownEnvOverride, 45);
      assert.equal(payload.effectiveCooldownMinutes, 45);
      assert.equal(payload.silencedByEnv, true);
      assert.equal(payload.window.answered, 4);
      assert.ok(payload.window.cooldownRemainingMs > 0);
    });
  });

  it("prints clean help text for `nexus feedback --help` and `nexus help feedback`", async () => {
    await withTempHome("feedback-help", async (home) => {
      const h1 = await runFireconnect(["feedback", "--help"], { HOME: home });
      const h2 = await runFireconnect(["help", "feedback"], { HOME: home });
      assert.equal(h1.code, 0, h1.stderr);
      assert.equal(h2.code, 0, h2.stderr);
      assert.equal(h1.stdout, h2.stdout);
      assert.ok(h1.stdout.includes(FEEDBACK_MODE_SUMMARY));
      assert.match(h1.stdout, /--cooldown <minutes>/);
      assert.match(h1.stdout, /NEXUS_FEEDBACK_COOLDOWN_MIN/);
      assert.match(h1.stdout, /NEXUS_RATE_REMINDER=0/);
      assert.doesNotMatch(h1.stdout, /\n\n\n/);
      assert.doesNotMatch(h1.stdout, /—/);
    });
  });

  it("does not clobber concurrent cooldown or unrelated config updates when running feedback off", async () => {
    await withTempHome("feedback-concurrent-off", async (home) => {
      await writeGlobalConfig(home, {
        feedback: { enabled: true, cooldownMinutes: 60 },
      });

      // Hold the config lock after feedback off has read the initial 60m cooldown,
      // then update cooldown to 45m before releasing so feedback off writes next.
      let releaseLock;
      const lockGate = new Promise((resolve) => {
        releaseLock = resolve;
      });
      let lockHeld;
      const lockAcquired = new Promise((resolve) => {
        lockHeld = resolve;
      });
      const holder = withGlobalConfigLock(home, async () => {
        lockHeld();
        await lockGate;
      });
      await lockAcquired;

      const origLog = console.log;
      console.log = () => {};
      let offPromise;
      try {
        offPromise = runFeedbackCommand({ home, cooldownFromFlag: false }, "off");
        // Give runFeedbackCommand time to finish readGlobalConfig(home) and block on the lock.
        await new Promise((resolve) => setTimeout(resolve, 40));
        // Write cooldownMinutes: 45 directly while holding the lock, then release.
        const cfgPath = path.join(home, ".nexus", "config.json");
        const raw = JSON.parse(await readFile(cfgPath, "utf8"));
        raw.feedback = { enabled: true, cooldownMinutes: 45 };
        await writeFile(cfgPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
        releaseLock();
        await Promise.all([holder, offPromise]);
      } finally {
        console.log = origLog;
      }

      let cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 45 });

      // Cross-process overlapping CLI writes with unrelated config fields stay intact.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 45 } });
      const [cliRes] = await Promise.all([
        runFireconnect(["feedback", "off"], { HOME: home }),
        writeGlobalConfig(home, { auto: { providers: ["fireworks"] }, ssoAccountId: "acme" }),
        setHarnessState(home, "claude", { enabled: true, provider: "fireworks" }),
      ]);
      assert.equal(cliRes.code, 0, cliRes.stderr);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 45 });
      assert.deepEqual(cfg.auto.providers, ["fireworks"]);
      assert.equal(cfg.ssoAccountId, "acme");
      assert.equal(cfg.harnesses.claude?.enabled, true);
    });
  });
});
