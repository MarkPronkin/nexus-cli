import process from "node:process";
import { readGlobalConfig, writeGlobalConfig } from "../../config/global-config.mjs";
import {
  DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
  DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  DEFAULT_FEEDBACK_MAX_TURNS,
  DEFAULT_FEEDBACK_MIN_TURNS,
  DEFAULT_RATE_TIP_INTERVAL_MINUTES,
  FEEDBACK_MODE_SUMMARY,
  summarizeFeedbackActivity,
} from "../../ratings/feedback-mode.mjs";
import { readFeedbackState } from "../../ratings/feedback-store.mjs";
import { accent } from "../../ui/term.mjs";
import { printNote, printSuccess } from "../messages.mjs";

function formatCooldownLabel(minutes) {
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

function formatRemainingMinutes(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return formatCooldownLabel(minutes);
}

function buildFeedbackPayload(activity) {
  return {
    enabled: activity.enabled,
    cooldownMinutes: activity.cooldownMinutes,
    effectiveCooldownMinutes: activity.effectiveCooldownMinutes,
    ...(activity.cooldownEnvOverride !== null ? { cooldownEnvOverride: activity.cooldownEnvOverride } : {}),
    silencedByEnv: activity.silencedByEnv,
    harness: "claude",
    cadence: {
      minTurns: activity.minTurns,
      maxTurns: activity.maxTurns,
      answersPerWindow: activity.answersPerWindow,
      ignoreBackoffStreak: activity.ignoreBackoffStreak,
      rateTipIntervalMinutes: activity.rateTipIntervalMinutes,
    },
    window: {
      answered: activity.answeredInWindow,
      consecutiveIgnored: activity.consecutiveIgnored,
      backoffActive: activity.backoffActive,
      backoffRemainingMs: activity.backoffRemainingMs,
      cooldownRemainingMs: activity.cooldownRemainingMs,
      rateTipRemainingMs: activity.rateTipRemainingMs,
    },
  };
}

function printFeedbackStatus(activity) {
  console.log("Nexus Feedback Mode");
  console.log(`  ${FEEDBACK_MODE_SUMMARY}`);
  console.log("");
  console.log(`  Status:           ${activity.enabled ? "on" : "off"}`);
  console.log(`  Cooldown window:  ${formatCooldownLabel(activity.cooldownMinutes)} (after ${activity.answersPerWindow} answered)`);
  if (activity.cooldownEnvOverride !== null) {
    console.log(`  Env override:     NEXUS_FEEDBACK_COOLDOWN_MIN=${activity.cooldownEnvOverride} (${formatCooldownLabel(activity.effectiveCooldownMinutes)})`);
  }
  if (activity.silencedByEnv) {
    console.log("  Env kill switch:  active (NEXUS_RATINGS=0 or NEXUS_RATE_REMINDER=0)");
  }
  console.log(
    `  Cadence:          every ${activity.minTurns}-${activity.maxTurns} random Auto turns, no gap until ${activity.answersPerWindow} answered per ${formatCooldownLabel(activity.effectiveCooldownMinutes)}, pauses after ${activity.ignoreBackoffStreak} ignored`,
  );
  console.log(
    `  Hourly /rate tip: dismiss-only /rate good|bad tip every ${formatCooldownLabel(activity.rateTipIntervalMinutes)} on all Nexus Auto sessions`,
  );
  if (activity.enabled) {
    const windowParts = [`${activity.answeredInWindow}/${activity.answersPerWindow} answered in current window`];
    if (activity.backoffActive) {
      windowParts.push(`paused ${formatRemainingMinutes(activity.backoffRemainingMs)} after ${activity.ignoreBackoffStreak} ignored (resets on next /rate)`);
    } else if (activity.cooldownRemainingMs > 0) {
      windowParts.push(`cooldown ${formatRemainingMinutes(activity.cooldownRemainingMs)} remaining`);
    }
    console.log(`  Activity:         ${windowParts.join(", ")}`);
  }
  console.log("");
  if (activity.enabled) {
    console.log(`  Tune cooldown:    ${accent("nexus feedback --cooldown <minutes>")}`);
    console.log(`  Turn off:         ${accent("nexus feedback off")}`);
  } else {
    console.log(`  Turn on:          ${accent("nexus feedback on")}`);
    console.log(`  Custom cooldown:  ${accent("nexus feedback on --cooldown <minutes>")}`);
    console.log("  Manual /rate always works even while feedback mode is off.");
  }
}

export async function runFeedbackCommand(ctx, subcommand = "", { env = process.env, now = Date.now() } = {}) {
  const home = ctx.home || (env.HOME ?? "");
  if (!home) {
    throw new Error("HOME is not set; pass --home or set HOME");
  }

  const wantsCooldown = Boolean(ctx.cooldownFromFlag);
  if (wantsCooldown && (subcommand === "off" || subcommand === "status")) {
    throw new Error(
      `--cooldown cannot be used with \`nexus feedback ${subcommand}\`. Run: nexus feedback --help`,
    );
  }

  const config = await readGlobalConfig(home);

  if (subcommand === "on") {
    const alreadyOn = config.feedback.enabled;
    const previousCooldown = config.feedback.cooldownMinutes;
    const written = await writeGlobalConfig(home, {
      feedback: wantsCooldown
        ? { enabled: true, cooldownMinutes: ctx.cooldownMinutes }
        : { enabled: true },
    });
    const nextCooldown = written.feedback.cooldownMinutes;
    const cooldownChanged = wantsCooldown && nextCooldown !== previousCooldown;
    const state = await readFeedbackState(home);
    const activity = summarizeFeedbackActivity(state, {
      settings: written.feedback,
      now,
      env,
    });
    if (ctx.json) {
      console.log(JSON.stringify(buildFeedbackPayload(activity), null, 2));
      return;
    }
    if (alreadyOn && !cooldownChanged) {
      printSuccess(`Feedback mode is already on (cooldown window: ${formatCooldownLabel(nextCooldown)}).`);
    } else {
      printSuccess(`Feedback mode enabled (cooldown window: ${formatCooldownLabel(nextCooldown)}).`);
    }
    console.log(`  Claude Code will prompt every ${DEFAULT_FEEDBACK_MIN_TURNS}-${DEFAULT_FEEDBACK_MAX_TURNS} random turns on Nexus Auto sessions (1: Good, 2: Bad, 0: Dismiss).`);
    console.log(`  Anti-fatigue: no cooldown until ${DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW} answered per ${formatCooldownLabel(activity.effectiveCooldownMinutes)}; pauses after ${DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK} ignored.`);
    console.log(`  Tune anytime: ${accent("nexus feedback --cooldown <minutes>")} | Turn off: ${accent("nexus feedback off")}`);
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  if (subcommand === "off") {
    const wasOn = config.feedback.enabled;
    const written = await writeGlobalConfig(home, {
      feedback: { enabled: false },
    });
    const state = await readFeedbackState(home);
    const activity = summarizeFeedbackActivity(state, {
      settings: written.feedback,
      now,
      env,
    });
    if (ctx.json) {
      console.log(JSON.stringify(buildFeedbackPayload(activity), null, 2));
      return;
    }
    printSuccess(wasOn ? "Feedback mode disabled." : "Feedback mode is already off.");
    console.log(`  Active rating surveys are off. All Nexus Auto sessions still show a dismiss-only /rate tip every ${formatCooldownLabel(DEFAULT_RATE_TIP_INTERVAL_MINUTES)} unless NEXUS_RATE_REMINDER=0.`);
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  if (wantsCooldown) {
    if (!config.feedback.enabled) {
      throw new Error(
        `Feedback mode is off. Enable it with a custom cooldown: nexus feedback on --cooldown ${ctx.cooldownMinutes}`,
      );
    }
    const written = await writeGlobalConfig(home, {
      feedback: { cooldownMinutes: ctx.cooldownMinutes },
    });
    const state = await readFeedbackState(home);
    const activity = summarizeFeedbackActivity(state, {
      settings: written.feedback,
      now,
      env,
    });
    if (ctx.json) {
      console.log(JSON.stringify(buildFeedbackPayload(activity), null, 2));
      return;
    }
    printSuccess(`Feedback mode cooldown set to ${formatCooldownLabel(ctx.cooldownMinutes)}.`);
    if (activity.cooldownEnvOverride !== null) {
      console.log(`  Note: NEXUS_FEEDBACK_COOLDOWN_MIN=${activity.cooldownEnvOverride} overrides this in the current shell.`);
    }
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  const state = await readFeedbackState(home);
  const activity = summarizeFeedbackActivity(state, {
    settings: config.feedback,
    now,
    env,
  });
  if (ctx.json) {
    console.log(JSON.stringify(buildFeedbackPayload(activity), null, 2));
    return;
  }
  printFeedbackStatus(activity);
}
