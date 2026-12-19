import process from "node:process";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { dispatchHarnessCommand } from "../../harness/types.mjs";
import { getHarness } from "../../harness/registry.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import { AUTO_PROVIDER_KEYS } from "../../keys/auto-provider-keys.mjs";
import { PROVIDER_KEYS_DOCS_URL } from "../messages.mjs";
import { checkHarnessInstall } from "../../harness/detect.mjs";
import { isAbsoluteWindowsPath } from "../../system/win-command.mjs";
import { NODE_CODE_LOADING_ENV } from "../../system/node-finder.mjs";
import { HARNESS_PATH_FLAGS } from "../parse-args.mjs";
import { FILE_CONFIG_HARNESS_SET, HARNESS } from "../../harness/id.mjs";
import { assertNotFirerouterModelId } from "../../fireworks/model-id.mjs";
import { deepseekPathsFor, shellQuote } from "../../harness/context.mjs";
import {
  DEEPSEEK_NEXUS_PROFILE,
  resolveDeepseekLaunchHome,
} from "../../harnesses/deepseek/core.mjs";
import { resolveDeepseekLaunchCommand } from "../../harnesses/deepseek/launch-command.mjs";

const IDE_HARNESSES = new Set([HARNESS.CURSOR, HARNESS.VSCODE, HARNESS.CODEX, HARNESS.COPILOT_APP]);

const DEEPSEEK_TRANSPORT_OVERRIDES = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
  "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF",
]);

// What pays for a provider in the harness whose own sign-in covers it, so a
// key saved with `nexus auto` never goes there.
const OWN_SIGN_IN_HINT = Object.freeze({
  [HARNESS.CLAUDE]: "Claude Code's own login covers Claude turns: run `claude login`, or export "
    + "ANTHROPIC_API_KEY for Claude Code to use.",
  [HARNESS.CODEX]: "Codex's own sign-in covers GPT turns: run `codex login`, or sign Codex in with an "
    + "OpenAI key using `codex login --with-api-key`.",
});

/**
 * Fail on parsed flags the selected harness/command cannot use. The parser is
 * intentionally shared, but silently ignoring a valid-looking option is worse
 * than an immediate command-specific recovery message.
 * @param {{ harnessId: string, verb: string, noun?: string }} route
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
function validateHarnessOptions(route, ctx) {
  const { harnessId, verb, noun = "" } = route;
  const isOn = verb === "on" && !noun;
  const onboardingMode = ctx.onboardingMode ?? "auto";
  const claudeAliases = [ctx.opus, ctx.sonnet, ctx.haiku, ctx.fable, ctx.subagent];

  if (isOn) {
    // FireRouter routes are retired as a selection: reject any `firerouter*`
    // pattern the user is asking to store, on every harness, before keys are
    // persisted or any config is written. Stored FireRouter selections from
    // earlier releases are handled by the upgrade/re-`on` migration instead.
    const supplied = harnessId === HARNESS.CLAUDE
      ? [
        ["--model", ctx.main],
        ["--opus", ctx.opus],
        ["--sonnet", ctx.sonnet],
        ["--haiku", ctx.haiku],
        ["--fable", ctx.fable],
        ["--subagent", ctx.subagent],
      ]
      : [["--model", ctx.main]];
    for (const [flag, modelId] of supplied) {
      assertNotFirerouterModelId(modelId ?? "", flag);
    }
  }

  if (isOn && harnessId !== HARNESS.CLAUDE && /\[1m\]$/i.test(ctx.main?.trim() ?? "")) {
    throw new Error("[1m] model suffixes are only supported by Claude Code.");
  }

  if (ctx.provider && !ctx.azure) {
    throw new Error(
      "--provider is configure-only. For a one-off harness switch, use --azure; "
        + "to change the default, run: nexus configure --provider <fireworks|azure>",
    );
  }
  if (ctx.azure && harnessId === HARNESS.CLAUDE) {
    throw new Error("Claude does not support Azure mode; omit --azure to use the Fireworks gateway.");
  }
  // Codex rejects --azure itself with a migration hint. Elsewhere, an adapter
  // without Azure support would take the Fireworks path with the Azure key,
  // storing it as the Fireworks key, so stop before any key handling.
  if (ctx.azure && harnessId !== HARNESS.CODEX && !getHarness(harnessId)?.azure) {
    throw new Error(
      `${getHarness(harnessId)?.label ?? harnessId} does not support Azure mode; `
        + "omit --azure to use the Fireworks gateway.",
    );
  }
  if (ctx.baseUrlFromFlag && harnessId !== HARNESS.CLAUDE && !ctx.azure) {
    throw new Error("--base-url on this harness requires --azure.");
  }
  if (ctx.force && !IDE_HARNESSES.has(harnessId)) {
    throw new Error("--force is only supported for Cursor, VS Code, the Copilot app, and Codex.");
  }
  if (onboardingMode === "prompt" && harnessId === HARNESS.CLAUDE && isOn) {
    throw new Error(
      "--interactive is not supported for Claude Code. Use `--model <id>` to choose a Fireworks "
        + "model and add it to the /model picker.",
    );
  }
  if (onboardingMode !== "auto" && !(harnessId === HARNESS.CLAUDE && isOn)) {
    const flag = onboardingMode === "prompt" ? "--interactive" : "--non-interactive";
    throw new Error(`${flag} applies only to \`nexus claude on\`.`);
  }
  if (ctx.experimentalRate !== undefined && !(harnessId === HARNESS.CODEX && isOn)) {
    const flag = ctx.experimentalRate ? "--experimental-rate" : "--no-experimental-rate";
    throw new Error(`${flag} applies only to \`nexus codex on\`.`);
  }
  if (claudeAliases.some(Boolean) && !(harnessId === HARNESS.CLAUDE && isOn)) {
    throw new Error("--opus/--sonnet/--haiku/--fable/--subagent apply only to `nexus claude on`.");
  }
  if (ctx.main && !isOn) {
    throw new Error("--model applies only to `<harness> on`.");
  }
  if (ctx.search) {
    throw new Error("--search applies only to `nexus model list`.");
  }
  if (ctx.refresh) {
    throw new Error("--refresh applies only to `nexus model list`.");
  }
  // `claude live --session` is still accepted so old invocations reach the retirement notice.
  const usageHarness = harnessId === HARNESS.CLAUDE || harnessId === HARNESS.CODEX;
  const sessionAllowed = !noun && ((usageHarness && verb === "usage")
    || (harnessId === HARNESS.CLAUDE && verb === "live"));
  if (ctx.session && !sessionAllowed) {
    throw new Error("--session applies only to `nexus claude usage` and `nexus codex usage`.");
  }
  const hasUsageOption = Boolean(ctx.days || ctx.lastN || ctx.verbose || ctx.plain);
  if (hasUsageOption && !(usageHarness && verb === "usage" && !noun)) {
    throw new Error("--days/--last-n/--verbose/--plain apply only to `nexus claude usage` and `nexus codex usage`.");
  }
  if (ctx.nexusOnly && !(harnessId === HARNESS.CLAUDE && verb === "usage" && !noun)) {
    throw new Error("--nexus-only applies only to `nexus claude usage`.");
  }
  if (verb === "live" && harnessId !== HARNESS.CLAUDE) {
    throw new Error("`nexus <harness> live` is supported only for Claude Code.");
  }
  const jsonSupported = verb === "status"
    || verb === "usage";
  if (ctx.json && !jsonSupported) {
    throw new Error("--json is supported by status and usage.");
  }

  if (ctx.settingsPath && harnessId !== HARNESS.CLAUDE && harnessId !== HARNESS.PI) {
    throw new Error("--settings-path is supported only by Claude and Pi.");
  }
  if (ctx.configPath && !FILE_CONFIG_HARNESS_SET.has(harnessId)) {
    throw new Error("--config-path is supported only by OpenCode, Codex, Pi, DeepSeek Harness, Hermes Agent, and Factory Droid.");
  }
  if (ctx.dbPath && harnessId !== HARNESS.CURSOR && harnessId !== HARNESS.COPILOT_APP) {
    throw new Error("--db-path is supported only by Cursor and the Copilot app.");
  }
  if (ctx.vscodePath && harnessId !== HARNESS.VSCODE) {
    throw new Error("--vscode-path is supported only by VS Code.");
  }
  if (ctx.providersPath && harnessId !== HARNESS.COPILOT_CLI) {
    throw new Error("--providers-path is supported only by the Copilot CLI.");
  }
  if (ctx.unsetAnthropicKey || ctx.unsetOpenaiKey) {
    throw new Error("To clear a saved provider key, run `nexus auto --unset openai-api-key` (or `--unset anthropic-api-key`).");
  }
  if (ctx.anthropic || ctx.openai || ctx.storedOnly || ctx.withToken || ctx.revoke || ctx.paste || ctx.browser || ctx.noOpen || ctx.signup || ctx.selectAccount || ctx.account) {
    throw new Error("This option belongs to a global login/logout/key command, not a harness command.");
  }

  // Provider keys for Nexus Auto are saved once with `nexus auto`, not per
  // harness command.
  for (const [fromFlag, flag, provider] of [
    [ctx.anthropicKeyFromFlag, "--anthropic-api-key", "anthropic"],
    [ctx.openaiKeyFromFlag, "--openai-api-key", "openai"],
  ]) {
    if (!fromFlag) {
      continue;
    }
    const { ownSignIn, reaches } = AUTO_PROVIDER_KEYS[provider];
    if (ownSignIn === harnessId) {
      throw new Error(`${flag} isn't a harness option. ${OWN_SIGN_IN_HINT[harnessId]}`);
    }
    if (!reaches(getHarness(harnessId))) {
      throw new Error(
        `${flag} isn't a harness option, and ${getHarness(harnessId).label ?? harnessId} can't carry provider keys. `
          + `Add a Provider Key on your Fireworks account instead: ${PROVIDER_KEYS_DOCS_URL}.`,
      );
    }
    throw new Error(
      `${flag} isn't a harness option. Save the key once with \`nexus auto ${flag} <key>\`, `
        + `then run \`nexus ${harnessId}\` again.`,
    );
  }
}

export async function finalizeClaudeOnOutcome(
  outcome,
  {
    persistAnthropicKey,
    persistOpenaiKey,
  } = {},
) {
  if (outcome?.cancelled) {
    process.exitCode = 1;
    return false;
  }
  await persistAnthropicKey?.();
  await persistOpenaiKey?.();
  return true;
}

/**
 * Refuse `on` for a harness that isn't installed on this machine, before any
 * key is persisted or config written. "Installed" is any sign of the tool:
 * its command, its app, its editor extension, or data only it writes (see
 * `harnessInstallSpecs`). Skipped when the harness is already in the global
 * config (a re-apply), when a path flag points the harness's own config
 * elsewhere (`--data-dir` only moves Nexus's backups, so it doesn't count),
 * and with `--skip-install-check`.
 * @param {import("../../harness/types.mjs").HarnessAdapter} adapter
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 * @param {string} home
 */
export async function assertHarnessInstalled(adapter, ctx, home) {
  if (!home || ctx.skipInstallCheck) {
    return;
  }
  if (Object.values(HARNESS_PATH_FLAGS).some((key) => ctx[key])) {
    return;
  }
  const { state, hint } = checkHarnessInstall(home, adapter.id);
  if (state !== "missing") {
    return;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (harnesses[adapter.id]?.enabled) {
    return;
  }
  throw new Error(
    `${adapter.label} isn't installed (looked for ${hint}). Install ${adapter.label}, `
    + `then run: nexus ${adapter.id}. If it is installed, pass --skip-install-check.`,
  );
}

/**
 * @param {{ harnessId: string, verb: string, noun?: string }} route
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
export async function runHarnessCommand(route, ctx) {
  const adapter = getHarness(route.harnessId);
  const home = ctx.home || process.env.HOME || "";
  // Before resolveOnContext, so a missing install is the first error rather
  // than a model or provider one, and Codex doesn't refresh its models first.
  if (route.verb === "on" && !route.noun) {
    await assertHarnessInstalled(adapter, ctx, home);
  }
  const onCtx = route.verb === "on" && !route.noun && adapter.resolveOnContext
    ? await adapter.resolveOnContext(ctx)
    : ctx;
  try {
    validateHarnessOptions(route, onCtx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      message.includes("Run: nexus")
        ? message
        : `${message} Run: nexus ${route.harnessId} help`,
    );
  }
  if (route.harnessId === HARNESS.DEEPSEEK && route.verb === "launch") {
    if (!(process.platform === "win32" ? isAbsoluteWindowsPath(home) : path.isAbsolute(home))) {
      throw new Error("DeepSeek launch requires an absolute home path. Pass an absolute --home or set HOME to an absolute path.");
    }
    const { settingsPath } = deepseekPathsFor(onCtx);
    const dshHome = await resolveDeepseekLaunchHome(settingsPath, home);
    if (!dshHome) {
      throw new Error("Run nexus deepseek on before launching the Nexus profile.");
    }
    let rejected;
    const launcher = await resolveDeepseekLaunchCommand({
      onRejectedDirectory: (dir, details) => { rejected ??= { dir, ...details }; },
    });
    if (!launcher) {
      const prefix = "No trusted DeepSeek Harness installation found.";
      if (!rejected) throw new Error(`${prefix} Install dsh globally with npm in a protected directory.`);
      const { dir, reason, removeWrite } = rejected;
      const displayPath = dir.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
      const privateInstall = "dsh under a private npm prefix such as ~/.npm-global";
      const quotedDir = shellQuote(dir);
      const fix = removeWrite && dir === displayPath && quotedDir !== null
        ? `Run \`chmod ${removeWrite} ${quotedDir}\` if you own the directory, or install ${privateInstall}.`
        : `Install ${privateInstall}.`;
      throw new Error(`${prefix} ${JSON.stringify(displayPath)} is ${reason}. ${fix}`);
    }
    const { command, args, dirs } = launcher;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => {
      const normalized = name.toUpperCase();
      return !/^(LD_|DYLD_)/.test(normalized)
        && !NODE_CODE_LOADING_ENV.includes(normalized)
        && !DEEPSEEK_TRANSPORT_OVERRIDES.has(normalized)
        && !["PATH", "DSH_HOME", "NEXUS_DSH_FIREWORKS_API_KEY", "FIREWORKS_API_KEY"].includes(normalized);
    }));
    const { status, error, signal } = spawnSync(command, [...args, "--profile", DEEPSEEK_NEXUS_PROFILE], {
      stdio: "inherit",
      env: { ...env, PATH: dirs.join(path.delimiter), DSH_HOME: dshHome },
    });
    if (error) throw error;
    process.exitCode = status ?? (signal ? 1 : 0);
    return;
  }
  const outcome = await dispatchHarnessCommand(adapter, route, onCtx);
  if (
    route.verb === "on"
    && route.harnessId === HARNESS.CLAUDE
    && home
  ) {
    await finalizeClaudeOnOutcome(outcome);
  }
  return outcome;
}
