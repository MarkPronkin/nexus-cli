import {
  openSync,
  closeSync,
  unlinkSync,
  statSync,
  renameSync,
  linkSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { ensurePrivateParent } from "../io/private-files.mjs";
import { isReleaseVersion } from "./tarball-update.mjs";
import { promptYesNo } from "../auth/login/prompts.mjs";
import { readLocalVersion } from "./version.mjs";
import {
  detectShadowedInstall,
  isShellHome,
  shadowedInstallLines,
  writeShadowedInstallAfterUpdate,
} from "./shadowed-install.mjs";
import {
  isGitInstall,
  isUpgradePromptSnoozed,
  patchUpdateCache,
  readUpdateCache,
  updateLockPath,
  versionIsNewer,
  waitForUpdateLock,
} from "./update-cache.mjs";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_RETRY_MS = 60 * 60 * 1000;
const PENDING_TTL_MS = 5 * 60 * 1000;
/** How long to suppress the interactive upgrade prompt after the user declines. */
export const UPGRADE_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000;

const UPGRADE_PROMPT = "Update now?";

const SKIP_UPDATE_CHECK_COMMANDS = new Set([
  "update",
  "upgrade",
  "uninstall",
  "version",
  "banner",
  "finalize-install",
]);

export { isUpgradePromptSnoozed } from "./update-cache.mjs";

export function shouldSpawnChecker(cache, now = Date.now()) {
  if (!cache) return true;

  const age = now - (cache.checkedAt ?? 0);
  if (cache.pending) {
    return age >= PENDING_TTL_MS;
  }
  if (cache.fetchFailed) {
    return age >= FAILURE_RETRY_MS;
  }
  if (cache.latestVersion) {
    return age >= CACHE_TTL_MS;
  }
  return age >= FAILURE_RETRY_MS;
}

/**
 * Prompt UI needs a fully interactive terminal: answers on stdin, and both
 * stdout and stderr as TTYs so piping (`nexus … | jq`) stays non-blocking.
 *
 * @param {{ isTTY?: boolean } | null | undefined} input
 * @param {{ isTTY?: boolean } | null | undefined} stdout
 * @param {{ isTTY?: boolean } | null | undefined} output
 */
function isFullyInteractiveTerminal(input, stdout, output) {
  return Boolean(input?.isTTY && stdout?.isTTY && output?.isTTY);
}

/**
 * Whether to ask "Update now?" instead of only printing the tip.
 * Git installs only; requires a fully interactive terminal.
 *
 * @param {{
 *   isTTY?: boolean,
 *   isGitInstall?: boolean,
 *   cache?: Record<string, unknown> | null,
 *   latestVersion?: string,
 *   environment?: Record<string, string | undefined>,
 *   now?: number,
 * }} options
 */
export function shouldPromptUpgrade({
  isTTY = false,
  isGitInstall: gitInstall = false,
  cache = null,
  latestVersion = "",
  environment = process.env,
  now = Date.now(),
} = {}) {
  if (!isTTY || !gitInstall || !latestVersion) {
    return false;
  }
  if (environment.NEXUS_NO_UPDATE_PROMPT === "1") {
    return false;
  }
  return !isUpgradePromptSnoozed(cache, latestVersion, now);
}

function lockAgeMs(home, now = Date.now()) {
  try {
    return now - statSync(updateLockPath(home)).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function hasActiveUpdateLock(home, now = Date.now()) {
  return lockAgeMs(home, now) < PENDING_TTL_MS;
}

function createLock(lockPath) {
  try {
    closeSync(openSync(lockPath, "wx"));
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

export function tryAcquireUpdateLock(home, now = Date.now()) {
  const lockPath = updateLockPath(home);
  try {
    ensurePrivateParent(lockPath);
    if (createLock(lockPath)) return true;
    if (hasActiveUpdateLock(home, now)) return false;
    // Move the stale lock aside and check the file actually moved: if another
    // process replaced it since our check, put its fresh lock back.
    const aside = `${lockPath}.${process.pid}-${randomBytes(4).toString("hex")}`;
    renameSync(lockPath, aside);
    if (now - statSync(aside).mtimeMs < PENDING_TTL_MS) {
      try {
        linkSync(aside, lockPath);
      } finally {
        unlinkSync(aside);
      }
      return false;
    }
    unlinkSync(aside);
    return createLock(lockPath);
  } catch {
    return false;
  }
}

function spawnChecker(home) {
  try {
    const workerPath = fileURLToPath(new URL("./update-checker.mjs", import.meta.url));
    const child = spawn(process.execPath, [workerPath], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, HOME: home },
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Never fail the main process for a background check.
  }
}

function printUpdateTip(localVersion, latestVersion, gitInstall) {
  const upgradeInstruction = gitInstall
    ? "Run: nexus update"
    : "Run: curl -fsSL https://nexus.fireworks.ai/install.sh | bash";
  process.stderr.write(
    `\nNexus update available: v${localVersion} → v${latestVersion}\n`
      + `${upgradeInstruction}\n\n`,
  );
}

function printShadowedInstall(localVersion, latestVersion, shadow) {
  process.stderr.write(
    `\nNexus update available: v${localVersion} → v${latestVersion}\n`
      + `${shadowedInstallLines(shadow).join("\n")}\n\n`,
  );
}

/**
 * @param {{
 *   home: string,
 *   localVersion: string,
 *   latestVersion: string,
 *   prompt?: typeof promptYesNo,
 *   runUpgrade?: () => Promise<void>,
 *   input?: { isTTY?: boolean },
 *   output?: { isTTY?: boolean },
 * }} options
 */
export async function promptAndMaybeUpgrade({
  home,
  localVersion,
  latestVersion,
  prompt = promptYesNo,
  runUpgrade,
  input = process.stdin,
  output = process.stderr,
}) {
  process.stderr.write(
    `\nNexus update available: v${localVersion} → v${latestVersion}\n`,
  );

  let accepted;
  try {
    accepted = await prompt(UPGRADE_PROMPT, {
      stdin: input,
      stdout: output,
      defaultYes: true,
    });
  } catch (error) {
    const wrapped = new Error(error?.message || "Upgrade prompt failed");
    wrapped.code = "ERR_UPGRADE_PROMPT";
    wrapped.cause = error;
    throw wrapped;
  }

  if (!accepted) {
    try {
      // Wait out an in-flight checker so its write cannot race past this
      // patch and drop snooze. patchUpdateCache re-reads on disk so we also
      // keep any newer latestVersion the checker already committed.
      await waitForUpdateLock(home);
      await patchUpdateCache(home, {
        checkedAt: Date.now(),
        latestVersion,
        promptSnoozedUntil: Date.now() + UPGRADE_PROMPT_SNOOZE_MS,
        promptSnoozedVersion: latestVersion,
      });
    } catch {
      // Best-effort snooze — never fail the CLI over cache I/O.
    }
    process.stderr.write("Skipped.\n\n");
    return { upgraded: false, snoozed: true };
  }

  const upgrade = runUpgrade ?? (async () => {
    const { runUpgradeCommand } = await import("../cli/commands/global.mjs");
    await runUpgradeCommand({ home });
  });
  // Upgrade failures must propagate — do not swallow into a tip.
  await upgrade();
  return { upgraded: true, snoozed: false };
}

/**
 * Notify about available updates (tip or interactive prompt) and refresh the
 * background version cache when stale.
 *
 * @param {string} command
 * @param {string} [homeOverride]
 * @param {{
 *   prompt?: typeof promptYesNo,
 *   runUpgrade?: () => Promise<void>,
 *   input?: { isTTY?: boolean },
 *   output?: { isTTY?: boolean },
 *   stdout?: { isTTY?: boolean },
 *   environment?: Record<string, string | undefined>,
 *   now?: number,
 *   detectShadow?: typeof detectShadowedInstall,
 *   cwd?: string,
 * }} [options]
 */
export async function checkForUpdates(command, homeOverride, options = {}) {
  // Never run under test: detached child races temp-dir cleanup and hits network.
  const environment = options.environment ?? process.env;
  if (environment.NEXUS_TEST === "1" || environment.NODE_ENV === "test") return;
  // Explicit opt-out for spawned CLI children that must strip NEXUS_TEST
  // (e.g. tests exercising the real file key backend) but still must not spawn
  // the detached checker into a throwaway HOME.
  if (environment.NEXUS_NO_UPDATE_CHECK === "1") return;
  if (SKIP_UPDATE_CHECK_COMMANDS.has(command)) return;

  const home = homeOverride || environment.HOME || "";
  if (!home) return;

  const localVersion = readLocalVersion();
  const cache = readUpdateCache(home);
  const latestVersion = isReleaseVersion(cache?.latestVersion) ? cache.latestVersion : "";
  const gitInstall = isGitInstall(home);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const stdout = options.stdout ?? process.stdout;
  const now = options.now ?? Date.now();

  if (localVersion && latestVersion && versionIsNewer(latestVersion, localVersion)) {
    // An update only reaches ~/.nexus/cli. When this process runs from another
    // copy, offering one would repeat on every run without changing anything.
    const detectShadow = options.detectShadow ?? detectShadowedInstall;
    // With a `--home` override the update targets that home's install, which
    // says nothing about the copy this shell starts.
    const sameHome = isShellHome(home, environment);
    // When ~/.nexus/cli itself trails the release, the update is still worth
    // offering: it reaches that copy, and the explanation follows it.
    const found = sameHome ? detectShadow({ home, environment, cwd: options.cwd }) : null;
    const shadow = found && !versionIsNewer(latestVersion, found.managedVersion) ? found : null;
    const canPrompt = !shadow && shouldPromptUpgrade({
      isTTY: isFullyInteractiveTerminal(input, stdout, output),
      isGitInstall: gitInstall,
      cache,
      latestVersion,
      environment,
      now,
    });

    if (shadow) {
      // Declining the update quiets this for as long as it quiets the tip.
      if (!isUpgradePromptSnoozed(cache, latestVersion, now)) {
        printShadowedInstall(localVersion, latestVersion, shadow);
      }
    } else if (canPrompt) {
      try {
        const { upgraded } = await promptAndMaybeUpgrade({
          home,
          localVersion,
          latestVersion,
          prompt: options.prompt,
          runUpgrade: options.runUpgrade,
          input,
          output,
        });
        // The update may have just made ~/.nexus/cli newer than this copy.
        if (upgraded && sameHome) {
          writeShadowedInstallAfterUpdate(detectShadow({ home, environment, cwd: options.cwd }));
        }
      } catch (error) {
        // Only fall back to the tip when the Yes/No prompt itself fails.
        if (error?.code === "ERR_UPGRADE_PROMPT") {
          printUpdateTip(localVersion, latestVersion, gitInstall);
        } else {
          throw error;
        }
      }
    } else if (!isUpgradePromptSnoozed(cache, latestVersion, now)) {
      printUpdateTip(localVersion, latestVersion, gitInstall);
    }
  }

  // Re-read cache: decline may have refreshed checkedAt + snooze fields.
  const cacheForSpawn = readUpdateCache(home) ?? cache;
  if (shouldSpawnChecker(cacheForSpawn, now) && tryAcquireUpdateLock(home, now)) {
    spawnChecker(home);
  }
}
