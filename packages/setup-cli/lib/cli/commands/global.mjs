import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { lstat, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { npmCommand, safeCommand } from "../../system/win-command.mjs";
import { removeUninstallPaths } from "../../system/windows-uninstall.mjs";
import { assertWindowsUninstallSafe } from "../../system/windows-uninstall-processes.mjs";
import {
  DEFAULT_DATA_DIR,
  providerStatePath,
  removeCustomClaudeCommands,
  removeManagedClaudeCommands,
  resolveDataDir,
  userSettingsPath,
} from "../../harnesses/claude/core.mjs";
import { isWindowsUncPath, readSmallRegularJsonIfExists } from "../../io/safe-read.mjs";
import {
  OPENCODE_DATA_RELATIVE_DIR,
} from "../../harnesses/opencode/core.mjs";
import {
  CODEX_DATA_RELATIVE_DIR,
  codexConfigPath,
  codexDataDir,
} from "../../harnesses/codex/core.mjs";
import { removeCodexRateHookWithBestBackup, removeCustomCodexRateHooks } from "../../harnesses/codex/rate-hook.mjs";
import {
  DEEPSEEK_DATA_RELATIVE_DIR,
} from "../../harnesses/deepseek/constants.mjs";
import { disableDeepseekFireworks, hasDeepseekSettingsBackups, unverifiedLegacyDeepseekReason } from "../../harnesses/deepseek/core.mjs";
import { deepseekCanonicalPathOverride, deepseekEnvironmentPathOverride, deepseekPathsFor, deepseekRecoveryInventory, deepseekRecoveryTargets, deepseekRestoreOverrides } from "../../harness/context.mjs";
import { HERMES_DATA_RELATIVE_DIR } from "../../harnesses/hermes/constants.mjs";
import { DROID_DATA_RELATIVE_DIR } from "../../harnesses/droid/constants.mjs";
import {
  PI_DATA_RELATIVE_DIR,
} from "../../harnesses/pi/core.mjs";
import {
  CURSOR_DATA_RELATIVE_DIR,
  CURSOR_FIREWORKS_ONLY_NOTE,
  cursorFireworksOnlyNote,
} from "../../harnesses/cursor/core.mjs";
import {
  VSCODE_DATA_RELATIVE_DIR,
} from "../../harnesses/vscode/core.mjs";
import {
  LIMITED_NOTE as CLAUDE_DESKTOP_LIMITED_NOTE,
  WORKSPACE_NOTES as CLAUDE_DESKTOP_WORKSPACE_NOTES,
} from "../../harnesses/claude-desktop/core.mjs";
import { COPILOT_DATA_RELATIVE_DIR as COPILOT_APP_DATA_RELATIVE_DIR } from "../../harnesses/copilot-app/core.mjs";
import { COPILOT_CLI_DATA_RELATIVE_DIR } from "../../harnesses/copilot-cli/config.mjs";
import { globalConfigPath, readGlobalConfig } from "../../config/global-config.mjs";
import { getHarness, listHarnessIdsToRestore, listHarnesses } from "../../harness/registry.mjs";
import { isHarnessRouted } from "../../harness/engine.mjs";
import { codexRecoveryInventory, harnessCustomConfigs } from "../../keys/sync.mjs";
import { HARNESS, HARNESS_COMMANDS } from "../../harness/id.mjs";
import { runConfigureCommand } from "./configure.mjs";
import { runAutoCommand } from "./auto.mjs";
import { runFeedbackCommand } from "./feedback.mjs";
import {
  DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
  DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  DEFAULT_FEEDBACK_MAX_TURNS,
  DEFAULT_FEEDBACK_MIN_TURNS,
  FEEDBACK_MODE_SUMMARY,
  MAX_FEEDBACK_COOLDOWN_MINUTES,
  MIN_FEEDBACK_COOLDOWN_MINUTES,
  formatRateTipWindowLabel,
} from "../../ratings/feedback-mode.mjs";
import { runHarnessesCommand } from "./harnesses.mjs";
import { runGlobalModelListCommand } from "./model.mjs";
import { compareVersions, printReleaseNotesAfterUpgrade } from "../../system/release-notes.mjs";
import { cliVersionInfo, readLocalVersion } from "../../system/version.mjs";
import { removeShellEnvHook } from "../../io/shell-env-hook.mjs";
import { runClaudeUpgradePreflight } from "../../system/upgrade.mjs";
import { finalizeInstallOrUpgrade } from "../../system/finalize-install.mjs";
import { runUpgradeFinalize } from "../../system/upgrade-finalize.mjs";
import { downloadCliTarball, fetchLatestVersion, fetchPinnedRelease, isReleaseVersion } from "../../system/tarball-update.mjs";
import { runtimeDepsInstalled } from "../../system/ensure-cli-deps.mjs";
import { COMMAND, ownedLaunchers } from "../../system/launchers.mjs";
import {
  DATA_DIRNAME,
  hasForeignDataDir,
  LEGACY_ASIDE_DIRNAME,
  NEXUS_STRONG_FILENAMES,
  setAsideDirs,
  LEGACY_DATA_DIRNAME,
} from "../../system/data-dir.mjs";
import { deleteSecret } from "../../keys/secret-store.mjs";
import { demoHelpText } from "../../demo/help.mjs";
import { info, printBanner, success } from "../../ui/index.mjs";
import { colorizeHelp, printable } from "../../ui.mjs";
import { accent, check as checkGlyph, red, symbols } from "../../ui/style.mjs";

/**
 * Per-harness Nexus data dir (`~/.nexus/<id>`), holding the
 * snapshot/backup `off` needs to restore. Deleting a harness's dir only after
 * its `off` succeeds keeps restore recoverable if a later step fails.
 * @type {Record<string, string>}
 */
const HARNESS_DATA_DIR = {
  [HARNESS.CLAUDE]: DEFAULT_DATA_DIR,
  [HARNESS.OPENCODE]: OPENCODE_DATA_RELATIVE_DIR,
  [HARNESS.CODEX]: CODEX_DATA_RELATIVE_DIR,
  [HARNESS.PI]: PI_DATA_RELATIVE_DIR,
  [HARNESS.DEEPSEEK]: DEEPSEEK_DATA_RELATIVE_DIR,
  [HARNESS.HERMES]: HERMES_DATA_RELATIVE_DIR,
  [HARNESS.FACTORY]: DROID_DATA_RELATIVE_DIR,
  [HARNESS.CURSOR]: CURSOR_DATA_RELATIVE_DIR,
  [HARNESS.VSCODE]: VSCODE_DATA_RELATIVE_DIR,
  [HARNESS.COPILOT_APP]: COPILOT_APP_DATA_RELATIVE_DIR,
  [HARNESS.COPILOT_CLI]: COPILOT_CLI_DATA_RELATIVE_DIR,
};

const CLI_NAME = COMMAND;

function helpLines(...lines) {
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

function cmdBlock(title, entries) {
  const width = Math.max(14, ...entries.map(([name]) => name.length + 2));
  const body = entries.map(([name, desc]) => `  ${name.padEnd(width)}${desc}`).join("\n");
  return `${title}:\n${body}`;
}

function optBlock(title, entries) {
  const body = entries.map(([flag, desc]) => `  ${flag.padEnd(26)}${desc}`).join("\n");
  return `${title}:\n${body}`;
}

const HARNESS_NAME = Object.fromEntries(HARNESS_COMMANDS.map(({ command, name }) => [command, name]));
const HARNESS_ROWS = Object.entries(HARNESS_NAME);

const OPT_HOME = ["--home <path>", "Override HOME for config resolution."];
const OPT_DATA_DIR = ["--data-dir <path>", "Override backup/state directory."];

const OPT_SKIP_INSTALL_CHECK = ["--skip-install-check", "Turn on even when the harness doesn't look installed."];

/**
 * Options for `<harness> on`. Provider keys for Nexus Auto are not harness
 * options: `nexus auto --anthropic-api-key` / `--openai-api-key` saves them
 * once for every harness that can send them.
 */
function standardOnOpts({ azure = true, modelNote = "" } = {}) {
  const opts = [];
  if (azure) {
    opts.push(
      ["--azure", "Route through Microsoft Foundry endpoint."],
      ["--base-url <url>", "Microsoft Foundry endpoint (with --azure)."],
    );
  }
  opts.push(["--model <id>", `Model to use${modelNote ? ` (${modelNote})` : ""}.`]);
  opts.push(OPT_SKIP_INSTALL_CHECK);
  return opts;
}

function claudeHelp() {
  return helpLines(
    `Usage: ${CLI_NAME} claude [command] [options]`,
    "",
    "Route Claude Code through Fireworks. Bare `nexus claude` runs on.",
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous Claude Code settings."],
      ["status", "Show provider, auth, and model mapping."],
      ["usage", "Pick session → live meter (Tab for the agents pane); snapshot with --json / --last-n."],
      ["demo", "Race two models on a prompt (requires claude on)."],
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", [
      ["--base-url <url>", "Anthropic-compatible gateway URL override."],
      ["--model <id>", "Add a Fireworks model to Claude Code's /model picker (default)."],
      ["--opus <id>", "Pin the Opus tier slot (`native` = Claude default)."],
      ["--sonnet <id>", "Pin the Sonnet tier slot (`native` = Claude default)."],
      ["--haiku <id>", "Pin the Haiku tier slot (`native` = Claude default)."],
      ["--fable <id>", "Pin the Fable tier slot (`native` = Claude default)."],
      ["--subagent <id>", "Pin the subagent model (`native` = Claude default)."],
      ["--non-interactive", "Non-interactive connect (default)."],
      OPT_SKIP_INSTALL_CHECK,
    ]),
    "",
    optBlock("Options for usage", [
      ["--session <id|path>", "Start on one session; Esc still opens the session list."],
      ["--days <N>", "Lookback for the session list, 1-365 (default 3)."],
      ["--last-n <N>", "Snapshot of the latest N parent sessions."],
      ["--nexus-only", "Only sessions that ran while Nexus routing was on. Leaves out sessions from before Nexus recorded them, or run with your own status line."],
      ["--plain", "Plain text summary (no interactive TUI styling)."],
      ["-v, --verbose", "Request-level usage rows and rate details."],
    ]),
    "",
    optBlock("Options for status, usage", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    `Run \`${CLI_NAME} help demo\` for demo-specific options.`,
    "",
    optBlock("Options for all commands", [
      OPT_HOME,
      ["--settings-path <path>", "Explicit Claude Code settings file."],
      OPT_DATA_DIR,
    ]),
    "",
    // Padded to the longest name: these are wider than the option column.
    cmdBlock("Environment for on", [
      ["NEXUS_CLAUDE_KEY_HELPER=1", "Keep the Fireworks key out of settings.json: Claude Code gets it from Nexus's key store. Later runs keep it; =0 puts the key back. While Claude Code is signed in to claude.ai the key stays in settings.json."],
      ["NEXUS_CLAUDE_KEY_HELPER=always", "The same, even while signed in to claude.ai: Claude Code then uses API-key auth and turns off claude.ai connectors."],
    ]),
  );
}

function configHarnessHelp(id, label, {
  configPath,
  configPathNote = "",
  codexNote = "",
  displayId = id,
  force = false,
  usage = false,
  extraOnOpts = [],
  envForOn = [],
} = {}) {
  const onOpts = standardOnOpts({
    azure: Boolean(getHarness(id).azure),
    modelNote: id === "deepseek" ? "default: auto" : id === "hermes" ? "default: Nexus Auto" : id === "factory" ? "default: Nexus Auto; a re-on keeps the current model" : id === "codex" ? "default: auto; a re-on keeps the current model" : "",
  });
  onOpts.push(...extraOnOpts);
  if (force) {
    onOpts.push(["--force", "Write while the ChatGPT app is running (not recommended)."]);
  }
  const allOpts = [
    OPT_HOME,
    [configPath, configPathNote || "Explicit config file path."],
    OPT_DATA_DIR,
  ].filter((row) => row[0]);

  return helpLines(
    `Usage: ${CLI_NAME} ${displayId} [command] [options]`,
    "",
    `Route ${label} through Fireworks. Bare \`${CLI_NAME} ${displayId}\` runs on.`,
    "",
    codexNote,
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous config."],
      ["status", "Show provider, auth, and model."],
      ...(usage ? [["usage", "Pick session → live meter (Tab for the agents pane); snapshot with --json / --last-n."]] : []),
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", onOpts),
    "",
    ...(usage ? [optBlock("Options for usage", [
      ["--session <id|path>", "One session: thread id prefix or rollout path."],
      ["--days <N>", "Lookback for the session list, 1-365 (default 3)."],
      ["--last-n <N>", "Snapshot of the latest N parent sessions."],
      ["--plain", "Plain text summary (no interactive TUI styling)."],
      ["-v, --verbose", "Request-level usage rows and rate details."],
    ]), ""] : []),
    optBlock(usage ? "Options for status, usage" : "Options for status", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    optBlock("Options for all commands", allOpts),
    ...(envForOn.length > 0 ? ["", cmdBlock("Environment for on", envForOn)] : []),
  );
}

function ideHarnessHelp(id, label, { pathFlag, pathDesc, note, displayId = id }) {
  const onOpts = standardOnOpts({ azure: Boolean(getHarness(id).azure) });
  onOpts.push(["--force", `Write while ${label} is running (not recommended).`]);

  return helpLines(
    `Usage: ${CLI_NAME} ${displayId} [command] [options]`,
    "",
    `Route ${label} through Fireworks. Bare \`${CLI_NAME} ${displayId}\` runs on.`,
    "",
    note,
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous settings."],
      ["status", "Show provider, auth, and models."],
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", onOpts),
    "",
    optBlock("Options for status", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    optBlock("Options for all commands", [
      OPT_HOME,
      [pathFlag, pathDesc],
    ]),
  );
}

function mainCommandsHelp() {
  return helpLines(
    "Nexus CLI: use Fireworks models in AI coding tools.",
    "",
    cmdBlock("Get started", [
      ["login", "Sign in to Fireworks."],
      ["claude", "Route Claude Code through Fireworks."],
    ]),
    "",
    cmdBlock("Harnesses", HARNESS_ROWS),
    "",
    cmdBlock("Per harness", [
      ["<harness> on", "Enable Fireworks routing (default)."],
      ["<harness> off", "Restore previous settings."],
      ["<harness> status", "Show provider, auth, and models."],
    ]),
    "",
    cmdBlock("Other", [
      ["status", "Sign-in state, key storage, and each harness (on/off, installed)."],
      ["configure", "Provider (Fireworks or Microsoft Foundry)."],
      ["auto", "Customize the auto router: providers, and Anthropic and OpenAI keys."],
      ["update", "Update Nexus CLI."],
      ["help", "Full command reference."],
      ["help <harness>", "All options for one harness."],
    ]),
  );
}

export function printHelp(topic = "") {
  if (topic === "quick") {
    console.log(colorizeHelp(mainCommandsHelp()));
    return;
  }

  const codexHelpOpts = {
    configPath: "--config-path <path>",
    configPathNote: "Use this config.toml instead of CODEX_HOME or ~/.codex.",
    codexNote: "The Codex CLI and the ChatGPT desktop app share ~/.codex/config.toml by default. "
      + "`nexus codex` and `nexus chatgpt` follow CODEX_HOME when set.\n"
      + "GPT turns are paid by Codex's own sign-in (your ChatGPT plan, or an OpenAI key from "
      + "`codex login --with-api-key`), else by an OpenAI Provider Key on your Fireworks account.",
    force: true,
    usage: true,
    extraOnOpts: [
      ["--experimental-rate", "Install the experimental Codex rating hook (~/.codex/hooks.json; Codex prompts once to trust it)."],
      ["--no-experimental-rate", "Remove the experimental Codex rating hook on `on`."],
    ],
    envForOn: [
      ["NEXUS_CODEX_RATE_HOOK=1", "Same as --experimental-rate (persisted across plain runs; =0 turns it off)."],
    ],
  };
  const harnessHelp = {
    claude: claudeHelp(),
    opencode: configHarnessHelp("opencode", "OpenCode", {
      configPath: "--config-path <path>",
      configPathNote: "Explicit opencode.json path.",
    }),
    codex: configHarnessHelp("codex", HARNESS_NAME.codex, codexHelpOpts),
    // `chatgpt` is an alias for the codex harness; same help, typed name in the usage line.
    chatgpt: configHarnessHelp("codex", HARNESS_NAME.chatgpt, { ...codexHelpOpts, displayId: "chatgpt" }),
    pi: helpLines(
      configHarnessHelp("pi", "Pi", {
        configPath: "--settings-path <path>",
        configPathNote: "Explicit Pi settings.json path.",
      }),
      "",
      "  --config-path <path>      Alias for --settings-path.",
    ),
    cursor: ideHarnessHelp("cursor", "Cursor", {
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit Cursor state.vscdb path.",
      note: "Also routes Grok Build (Cursor's new name; `nexus grok` is the same command). "
        + "Quit Cursor or Grok Build before on/off (Cmd-Q). status is read-only. "
        + `${CURSOR_FIREWORKS_ONLY_NOTE}`,
    }),
    // `grok` is an alias for the cursor harness: Grok Build is Cursor renamed.
    grok: ideHarnessHelp("cursor", "Grok Build", {
      displayId: "grok",
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit state.vscdb path (Grok Build keeps Cursor's).",
      note: "Grok Build is Cursor's new name and shares its settings, so this is the same as `nexus cursor`. "
        + "Quit Grok Build (and Cursor, if it's open) before on/off (Cmd-Q). status is read-only. "
        + cursorFireworksOnlyNote({ command: "grok", label: "Grok Build" }),
    }),
    vscode: ideHarnessHelp("vscode", "VS Code Chat", {
      pathFlag: "--vscode-path <path>",
      pathDesc: "Explicit chatLanguageModels.json path.",
      note: "If VS Code is running, on/off wait for you to quit (press Enter or auto-detect). Restart after. status is read-only.",
    }),
    "copilot-app": ideHarnessHelp("copilot-app", "Copilot app", {
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit Copilot data.db path (default: ~/.copilot/data.db).",
      note: "Adds a Fireworks BYOK provider to the GitHub Copilot desktop app; its built-in "
        + "models keep working. Quit the app before on/off (Cmd-Q). status is read-only. "
        + "For the `copilot` command-line tool, use `nexus copilot-cli`.",
    }),
    "copilot-cli": helpLines(
      configHarnessHelp("copilot-cli", "Copilot CLI", {
        configPath: "--providers-path <path>",
        configPathNote: "Explicit providers.json path (default: ~/.copilot/providers.json).",
      }),
      "",
      "Writes the Fireworks BYOK provider to providers.json and selects it in settings.json.",
      "The CLI addresses BYOK models by a provider-qualified id (fireworks/<model>); a bare",
      "id is rejected. Switch with `copilot --model fireworks/<id>` or `/model`.",
      "For the desktop app, use `nexus copilot-app`.",
    ),
    deepseek: helpLines(configHarnessHelp("deepseek", "DeepSeek Harness (dsh)", {
      configPath: "--config-path <path>",
      configPathNote: "Use the Nexus profile in the directory containing this settings.yaml path.",
    }), "", "Run nexus deepseek launch to open the Nexus profile."),
    hermes: helpLines(
      configHarnessHelp("hermes", "Hermes Agent", {
        configPath: "--config-path <path>",
        configPathNote: "Explicit Hermes config.yaml path (default: $HERMES_HOME/config.yaml or ~/.hermes/config.yaml).",
      }),
      "",
      "Selects Hermes's Fireworks provider with Nexus Auto as the default model, writes the plugin",
      "that lists it, and saves your key as FIREWORKS_API_KEY in the .env next to config.yaml.",
      "Switch models in Hermes with `/model`.",
    ),
    factory: helpLines(
      configHarnessHelp("factory", "Factory Droid", {
        configPath: "--config-path <path>",
        configPathNote: "Explicit Factory settings.json path (default: ~/.factory/settings.json).",
      }),
      "",
      "Adds one custom model per Fireworks model your account can call to Factory's settings.json",
      "(ids `custom:nexus/<model>`, shown under Custom Models) and makes Nexus Auto the default.",
      "Your key is saved on those rows. The Droid CLI and the Factory desktop app share the file.",
      "Switch models in Droid with `/model`, or `droid exec --model custom:nexus/<model>`.",
    ),
    "claude-desktop": helpLines(
      `Usage: ${CLI_NAME} claude-desktop <on|off|status|restart> | mcp <list|add|remove|sync>`,
      "",
      CLAUDE_DESKTOP_LIMITED_NOTE,
      "",
      "Routes Claude Desktop's Chat, Cowork and Code surfaces through Fireworks",
      "via Desktop's third-party inference profile and a loopback gateway",
      "shim (a launchd agent on macOS, a systemd user unit on Linux; both",
      "auto-restart). Connectors are imported from your existing",
      "setup; each needs a one-time re-auth, and some providers (Google, Figma",
      "hosted) need your own OAuth app or a companion local server.",
      "",
      "  on                 enable (idempotent; pre-existing profiles backed up).",
      "  off                restore the previous configuration.",
      "  status             lane health: shim, applied profile, connectors.",
      "  restart            restart the shim when status says it's down.",
      "",
      "  mcp list|add|remove|sync",
      "                     Manage connectors in the 3p profile. sync re-detects",
      "                     from Desktop sessions, the pre-Nexus CLI config, and",
      "                     the org's claude.ai connector registry (via the Claude",
      "                     Code CLI when installed).",
      "",
      "`off` restores only what Nexus CLI changed (profiles, device config,",
      "services) and removes only Nexus CLI-owned artifacts.",
      "Quit and reopen Claude Desktop after on/off.",
      "",
      "What stays with your claude.ai subscription:",
      ...CLAUDE_DESKTOP_WORKSPACE_NOTES.map((note) => `  - ${note}`),
      "",
      "Requirements: macOS or Linux, a stored Fireworks credential",
      "(`nexus login`). Linux support is unofficial: Anthropic documents",
      "third-party mode for macOS and Windows only.",
    ),
    login: helpLines(
      `Usage: ${CLI_NAME} login [options]`,
      "",
      "Sign in to Fireworks through your browser and store this machine's API key in the OS keychain. Without a terminal (CI, scripts), sign in with an API key instead.",
      "",
      optBlock("Options", [
        ["--account <id>", "Enterprise SSO account id."],
        ["--with-token", "Without a terminal only (CI, scripts): read an API key from stdin. Refresh and revoke of that key happen on the API keys page."],
        ["--account-type <kind>", "With --with-token: nexus, platform, or unknown (default)."],
        ["--api-key <key>", "Without a terminal only: sign in with this key."],
        ["--browser", "Skip chooser and sign in through the browser; keeps this machine's key if it still works (--force replaces it)."],
        ["--force", "Skip the replace-key confirmation when already signed in (key rotation)."],
        ["--json", "With --browser: print NDJSON events and one result on stdout (never the key). With no browser and no terminal, fails at once (no_browser); over SSH it prints the URL and waits for the forwarded sign-in port."],
        ["--no-open", "With --browser: don't open a browser; print the sign-in URL."],
        ["--signup", "With --browser: ask the sign-in page to start on sign-up (the page may show log-in, with a create-account link)."],
        ["--select-account <id>", "With --browser: preselect this account on the sign-in page (you can still pick another)."],
        ["--paste-code", "Fallback when you can't forward the sign-in port: the browser shows a code to paste here. Only paste a code from a browser you are using right now."],
        OPT_HOME,
      ]),
    ),
    logout: helpLines(
      `Usage: ${CLI_NAME} logout [options]`,
      "",
      "Clear stored Fireworks credentials (does not unset FIREWORKS_API_KEY in your shell).",
      "",
      optBlock("Options", [
        ["--revoke", "Revoke this machine's key without prompting; you approve it in the browser."],
        ["--paste-code", "With a revoke, when you can't forward the sign-in port: the browser shows a code to paste here. Only paste a code from a browser you are using right now."],
        ["--json", "Print NDJSON on stdout, ending in one result line; never prompts here, and revokes the key browser sign-in created (approve it in the browser that opens; the URL comes as an authorize_url line; if no browser can open, logs out without waiting and warns; over SSH it prints the URL and waits for the forwarded sign-in port)."],
        ["--no-open", "With --json: don't open a browser for the revoke; print its URL (authorize_url) and wait."],
      ]),
    ),
    status: helpLines(
      `Usage: ${CLI_NAME} status [options]`,
      "",
      "Show sign-in state (validated live), machine environment, key storage, per-harness key sources, and whether each harness is on and installed. Exits non-zero when signed out.",
      "",
      optBlock("Options", [
        ["--json", "Machine-readable JSON output."],
        ["-v, --verbose", "Show last credit-standing refresh diagnostic when unavailable."],
        OPT_HOME,
      ]),
    ),
    harnesses: helpLines(
      `Usage: ${CLI_NAME} harnesses [options]`,
      "",
      `Deprecated: \`${CLI_NAME} status\` lists every harness with whether it's on and installed.`,
      "",
      "List every supported harness and whether Nexus CLI has connected it on this machine.",
      "",
      optBlock("Options", [
        ["--json", "Machine-readable JSON output."],
        OPT_HOME,
      ]),
    ),
    configure: helpLines(
      `Usage: ${CLI_NAME} configure [options]`,
      "",
      "Set the default provider. Use `nexus login` for your Fireworks key, and `nexus auto` for Anthropic and OpenAI keys.",
      "",
      optBlock("Options", [
        ["--provider <name>", "fireworks (default) or azure."],
        ["--base-url <url>", "Foundry URL (with --provider azure)."],
        ["--api-key <key>", "Foundry endpoint key (azure only)."],
        ["--anthropic-api-key <key>", "Deprecated: use `nexus auto --anthropic-api-key`."],
        ["--openai-api-key <key>", "Deprecated: use `nexus auto --openai-api-key`."],
        ["--unset <key>", "Deprecated: use `nexus auto --unset <key>`."],
        OPT_HOME,
      ]),
    ),
    auto: helpLines(
      `Usage: ${CLI_NAME} auto [options]`,
      "",
      "Customize the auto router and save the Anthropic and OpenAI keys it may use.",
      "Bare `nexus auto` shows the current settings.",
      "",
      "In the default, Auto-selects the best model for each turn,",
      "based on your setup. Use this command to narrow that down:",
      "for example, to Fireworks-hosted models only. The change is global",
      "(not per harness): run it once, then run `nexus <harness>` again",
      "for each harness you use, so it takes effect there.",
      "",
      "Your account's model restrictions always apply first.",
      "",
      optBlock("Options", [
        ["--providers <list>", "Providers auto may route to, comma-separated: fireworks (Fireworks-hosted models), vertex (Google Vertex AI)."],
        ["--reset", "Remove the extra filter and go back to the default."],
        ["--anthropic-api-key <key>", "Save an Anthropic key so auto can use Anthropic models. Sent from every harness that can carry it; run `nexus <harness>` again to apply."],
        ["--openai-api-key <key>", "Save an OpenAI key so auto can use OpenAI models. Same reach as above."],
        ["--unset <key>", "Clear a saved key (anthropic-api-key or openai-api-key), here and in every harness."],
        ["--json", "Machine-readable output."],
        OPT_HOME,
      ]),
    ),
    feedback: helpLines(
      `Usage: ${CLI_NAME} feedback [on|off|status] [options]`,
      "",
      FEEDBACK_MODE_SUMMARY,
      "Off by default. Manual /rate always works even while feedback mode is off.",
      "",
      cmdBlock("Commands", [
        ["on", "Enable 1-keystroke /rate surveys and daily /rate tips in Claude Code."],
        ["off", "Disable rating surveys and daily /rate tips immediately."],
        ["status", "Show current feedback mode state and window activity (default)."],
      ]),
      "",
      optBlock("Options", [
        ["--cooldown <minutes>", `Cooldown window in minutes after answering ${DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW} ratings, ${MIN_FEEDBACK_COOLDOWN_MINUTES}-${MAX_FEEDBACK_COOLDOWN_MINUTES} (default ${DEFAULT_FEEDBACK_COOLDOWN_MINUTES}). Tunable with \`on\` or bare \`feedback\` while on.`],
        ["--json", "Machine-readable output."],
        OPT_HOME,
      ]),
      "",
      cmdBlock("Anti-fatigue rules", [
        ["Random turns", `Prompts every ${DEFAULT_FEEDBACK_MIN_TURNS}-${DEFAULT_FEEDBACK_MAX_TURNS} random completed turns on Nexus Auto sessions (1: Good, 2: Bad, 0: Dismiss).`],
        ["Hourly cap", `No cooldown between prompts until you answer ${DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW} within --cooldown minutes (default ${DEFAULT_FEEDBACK_COOLDOWN_MINUTES}); no daily cap.`],
        ["Ignore backoff", `After ${DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK} ignored surveys in a row, pauses surveys for --cooldown minutes (resets immediately on /rate).`],
        ["Daily /rate tip", `While feedback mode is on, Nexus Auto sessions also show a dismiss-only /rate good|bad tip at most once per day during a random 1-hour window (${formatRateTipWindowLabel()} local time; silence with NEXUS_RATE_REMINDER=0).`],
      ]),
      "",
      cmdBlock("Environment", [
        ["NEXUS_FEEDBACK_COOLDOWN_MIN", `Override cooldown minutes (${MIN_FEEDBACK_COOLDOWN_MINUTES}-${MAX_FEEDBACK_COOLDOWN_MINUTES}) for this shell.`],
        ["NEXUS_RATE_REMINDER=0", "Silence all feedback reminders for this shell."],
        ["NEXUS_RATINGS=0", "Disable /rate and all feedback reminders for this shell."],
      ]),
      "",
      "Examples:",
      `  ${CLI_NAME} feedback on`,
      `  ${CLI_NAME} feedback on --cooldown 30`,
      `  ${CLI_NAME} feedback --cooldown 90`,
      `  ${CLI_NAME} feedback status --json`,
      `  ${CLI_NAME} feedback off`,
    ),
    demo: demoHelpText(CLI_NAME, { deprecatedTopLevel: true }),
    uninstall: helpLines(
      `Usage: ${CLI_NAME} uninstall`,
      "",
      "Disable all harnesses and remove Nexus CLI (~/.nexus/, CLI launcher).",
    ),
    update: helpLines(
      `Usage: ${CLI_NAME} update`,
      "",
      "Update Nexus CLI (curl/git install only). `upgrade` is an alias.",
    ),
  };
  harnessHelp.upgrade = harnessHelp.update;
  // Factory's CLI is `droid`, so `nexus droid help` shows Factory's help.
  harnessHelp.droid = harnessHelp.factory;

  if (topic && Object.hasOwn(harnessHelp, topic)) {
    console.log(colorizeHelp(harnessHelp[topic]));
    return;
  }

  console.log(colorizeHelp(helpLines(
    "Nexus CLI: use Fireworks models in AI coding tools.",
    "",
    `Usage: ${CLI_NAME} [<harness> [command]] [options]`,
    "",
    cmdBlock("Harnesses", HARNESS_ROWS),
    "",
    cmdBlock("Harness commands", [
      ["on", "Route the harness through Fireworks (default when omitted)."],
      ["off", "Restore previous provider settings."],
      ["status", "Show provider, auth, and models."],
      ["usage", "Claude Code and Codex: session usage report."],
      ["demo", "Claude-only: race two models on a prompt."],
      ["help", "Show harness-specific options."],
    ]),
    "",
    cmdBlock("Global commands", [
      ["login", "Sign in to Fireworks."],
      ["logout", "Clear stored credentials."],
      ["status", "Show sign-in state, environment, key storage, and each harness (on/off, installed)."],
      ["model list", "Browse serverless models."],
      ["models", "Alias for model list."],
      ["configure", "Set the provider (Fireworks or Microsoft Foundry)."],
      ["auto", "Customize the auto router: providers, and Anthropic and OpenAI keys."],
      ["feedback", "Opt-in /rate feedback reminders for Claude Code."],
      ["update", "Update Nexus CLI."],
      ["upgrade", "Alias for update."],
      ["uninstall", "Remove Nexus CLI."],
      ["help", "Show help (`help <topic>` or `<harness> help`)."],
    ]),
    "",
    optBlock("Global options", [
      ["--version, -V", "Print CLI version (--json for machine-readable)."],
      ["--search <q>", "Filter model list."],
      ["--refresh", "Bypass the 1-hour cache and refetch (keeps cached data if offline)."],
      ["--json", "Machine-readable model list output."],
    ]),
    "",
    `Run \`${CLI_NAME} <harness> help\` for every option on that harness.`,
  )));
}

async function readInstalledVersion(installDir) {
  try {
    const raw = await readFile(path.join(installDir, "packages/setup-cli/package.json"), "utf8");
    return JSON.parse(raw).version ?? "";
  } catch {
    return "";
  }
}

/**
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
function runVersionCommand(ctx) {
  const version = readLocalVersion();
  if (!version) {
    throw new Error("Unable to determine Nexus CLI version.");
  }

  if (ctx.json) {
    console.log(JSON.stringify(cliVersionInfo(), null, 2));
    return;
  }

  console.log(`v${version}`);
}

/**
 * Hidden easter-egg entry point — not listed in help. Use for local preview;
 * install.sh uses bin/nexus-banner.mjs directly.
 */
function runBannerCommand() {
  printBanner({ version: readLocalVersion() || undefined });
}

/**
 * Hidden install.sh entry point — not listed in help. Same body as upgrade
 * finalize (deps, key-storage probe, harness migrations, key rebake).
 *
 * @param {{ home?: string }} [ctx]
 */
export async function runFinalizeInstallCommand(ctx = {}) {
  const home = ctx.home || process.env.HOME || "";
  const installDir = home ? path.join(home, DATA_DIRNAME, "cli") : "";
  const result = await finalizeInstallOrUpgrade({ home, installDir });
  if (result.renameBlocked) {
    throw new Error("Finalize stopped: rename or remove ~/.nexus, then run the update again.");
  }
}

/**
 * `npm install` for the runtime dependencies of the install at `setupDir`,
 * matching install.sh: no lifecycle scripts (Nexus's own postinstall is
 * skipped anyway, and a dependency's install script would run code the
 * update did not vet), and npm's own output stays out of the update's `→`
 * steps — its "added N packages" summary is discarded and only errors
 * reach stderr — unless NEXUS_INSTALL_VERBOSE=1.
 *
 * @param {typeof execFileSync} execFile
 * @param {string} setupDir
 */
function installRuntimeDepsWithNpm(execFile, setupDir) {
  const verbose = process.env.NEXUS_INSTALL_VERBOSE === "1";
  const [npmBin, npmArgs, npmOptions] = npmCommand([
    "install", "--omit=dev", "--no-fund", "--no-audit", "--ignore-scripts",
    `--loglevel=${verbose ? "notice" : "error"}`,
  ]);
  execFile(npmBin, npmArgs, {
    cwd: setupDir,
    env: { ...process.env, NEXUS_SKIP_POSTINSTALL_FINALIZE: "1" },
    stdio: verbose ? "inherit" : ["ignore", "ignore", "inherit"],
    ...npmOptions,
  });
}

/**
 * Update path for tarball installs (no .git): check the published version over
 * HTTPS, and when it differs, download the tarball into a staging directory
 * and swap it in — the same staging/swap pattern install.sh uses, so a failed
 * download leaves the existing install untouched. Dependencies are passed
 * through from runUpgradeCommand so tests can fake the network.
 *
 * @param {object} deps Injected by runUpgradeCommand.
 */
async function runTarballUpdate({
  home,
  installDir,
  execFile,
  exists,
  readVersion,
  finalize,
  printNotes,
  preflight,
  getClaudeAdapter,
  input,
  infoFn,
  successFn,
  log,
  runtimeDepsPresent,
  readRemoteVersion,
  downloadTarball,
  renameDir,
  fetchImpl,
}) {
  const before = await readVersion(installDir);
  if (before) {
    infoFn(`Current version: v${before}`);
  }

  infoFn("Checking for updates...");
  const bypassPinning = process.env.NEXUS_TARBALL_URL !== undefined
    || readRemoteVersion !== fetchLatestVersion || downloadTarball !== downloadCliTarball;
  const release = bypassPinning ? null : await fetchPinnedRelease({ fetchImpl });
  const latest = bypassPinning ? await readRemoteVersion({ fetchImpl }) : release?.version;
  if (!isReleaseVersion(latest)) {
    throw new Error(
      "Update failed: could not check the latest Nexus CLI version. "
      + "Check your network, then run the update again.",
    );
  }
  assertNotDowngrade(before, latest);

  const setupDir = path.join(installDir, "packages/setup-cli");
  const installRuntimeDeps = (lockfileChanged) => {
    // Same rule as the git path: reinstall after a lockfile change, and also
    // when package.json deps are missing from an otherwise-current install.
    const missing = exists(setupDir) && !runtimeDepsPresent(setupDir);
    if ((!lockfileChanged && !missing) || !exists(setupDir)) {
      return;
    }
    infoFn("Installing dependencies...");
    try {
      installRuntimeDepsWithNpm(execFile, setupDir);
    } catch (error) {
      throw new Error(`could not install dependencies (${error.message})`);
    }
  };
  const DEPS_FAILED_HINT = "Your previous install was put back; run the update again.";

  if (before && before === latest) {
    infoFn(`Already up to date (v${before}).`);
    try {
      installRuntimeDeps(false);
    } catch (error) {
      throw new Error(`Update failed: ${error.message}. ${DEPS_FAILED_HINT}`);
    }
    await finalize(home, installDir);
    await printNotes({
      home,
      fromVersion: "",
      toVersion: before,
      installDir,
    });
    return;
  }

  // Same preflight as the git path: only pre-0.9.0 installs need Claude-off.
  const claudePreflight = await preflight({
    home,
    adapter: getClaudeAdapter(),
    input,
    installedVersion: before,
  });
  if (!claudePreflight.proceed) {
    infoFn("Update cancelled.");
    return;
  }

  const staging = `${installDir}.download-${randomUUID()}`;
  const lockfileRel = "packages/setup-cli/package-lock.json";
  const readLockfile = async (dir) => {
    try {
      return await readFile(path.join(dir, lockfileRel), "utf8");
    } catch {
      return "";
    }
  };
  const oldLockfile = await readLockfile(installDir);

  infoFn(`Downloading v${latest}...`);
  try {
    await downloadTarball(staging, {
      fetchImpl,
      ...(release ? { url: release.tarballUrl, expectedSha: release.sha }
        : process.env.NEXUS_TARBALL_URL !== undefined ? { url: process.env.NEXUS_TARBALL_URL } : {}),
    });
    if (!exists(path.join(staging, "packages/setup-cli/bin/nexus.mjs"))) {
      throw new Error("download incomplete");
    }
  } catch (error) {
    if (error?.code !== "EEXIST") await rm(staging, { recursive: true, force: true });
    throw new Error(
      `Update failed: could not download the Nexus CLI tarball (${error.message}). `
      + "Your existing install was left in place.",
    );
  }

  let stagedVersion = "";
  try {
    const pkg = JSON.parse(await readFile(path.join(staging, "packages/setup-cli/package.json"), "utf8"));
    if (!isReleaseVersion(pkg?.version)) {
      throw new Error("missing version");
    }
    stagedVersion = pkg.version;
  } catch {
    await rm(staging, { recursive: true, force: true });
    throw new Error(
      "Update stopped: could not read the version of the downloaded release. "
      + "Your existing install was left in place.",
    );
  }
  if (release && stagedVersion !== latest) {
    await rm(staging, { recursive: true, force: true });
    throw new Error("Update stopped: downloaded version does not match the checked metadata. Your existing install was left in place.");
  }
  try {
    assertNotDowngrade(before, stagedVersion);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  const newLockfile = await readLockfile(staging);
  const depsChanged = !oldLockfile || oldLockfile !== newLockfile;

  // The current install steps aside rather than being deleted, so the
  // launcher always has a working target: if the downloaded release can't
  // take its place, or its dependencies won't install, the previous one
  // moves back. It is removed only once the new install is usable.
  const previous = `${installDir}.previous`;
  // Puts cli.previous back and returns the error to throw. When that fails
  // too, nothing usable is left at ~/.nexus/cli, so say so and how to recover.
  const restorePrevious = async (reason, hint) => {
    try {
      await rm(installDir, { recursive: true, force: true });
      await renameDir(previous, installDir);
    } catch (error) {
      return new Error(
        `Update failed: ${reason}, and the previous install could not be put back (${error.message}). `
        + "Reinstall Nexus CLI to repair it:\n  curl -fsSL https://nexus.fireworks.ai/install.sh | bash",
      );
    }
    return new Error(`Update failed: ${reason}. ${hint}`);
  };
  try {
    await rm(previous, { recursive: true, force: true });
    await renameDir(installDir, previous);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw new Error(
      `Update failed: could not move the current install aside (${error.message}). `
      + "Your existing install was left in place.",
    );
  }
  try {
    await renameDir(staging, installDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw await restorePrevious(
      `could not move the downloaded release into place (${error.message})`,
      "Your existing install was left in place.",
    );
  }

  const after = await readVersion(installDir);
  try {
    installRuntimeDeps(depsChanged);
  } catch (error) {
    throw await restorePrevious(error.message, DEPS_FAILED_HINT);
  }
  await rm(previous, { recursive: true, force: true });

  // Finalize runs the rename and the harness migrations the new version
  // needs, so success and the release notes print only after it.
  await finalize(home, installDir);

  if (!claudePreflight.restored) {
    if (before && after && before !== after) {
      successFn(`Updated v${before} → v${after}.`);
    } else {
      successFn(`Nexus CLI updated successfully${after ? ` (v${after})` : ""}.`);
    }
  }

  await printNotes({
    home,
    fromVersion: before,
    toVersion: after,
    installDir,
  });

  if (claudePreflight.restored) {
    log("Update complete. Your original Claude Code settings were restored.");
    log(`To reconnect with Nexus CLI v${after || before || "unknown"}:\n  nexus claude`);
  }
}

/**
 * Dependencies are injectable so the fetch/compare/preflight/reset ordering can
 * be tested without a network or a real installation.
 *
 * @param {{
 *   home?: string,
 *   execFile?: typeof execFileSync,
 *   exists?: typeof existsSync,
 *   readVersion?: typeof readInstalledVersion,
 *   finalize?: typeof runUpgradeFinalize,
 *   printNotes?: typeof printReleaseNotesAfterUpgrade,
 *   preflight?: typeof runClaudeUpgradePreflight,
 *   getClaudeAdapter?: () => { off: (ctx: object) => Promise<void> },
 *   input?: NodeJS.ReadStream | { isTTY?: boolean },
 *   printBannerFn?: typeof printBanner,
 *   infoFn?: typeof info,
 *   successFn?: typeof success,
 *   log?: (...args: unknown[]) => void,
 *   runtimeDepsPresent?: (setupDir: string) => boolean,
 *   dataDirBlocked?: (home: string) => boolean,
 *   readRemoteVersion?: typeof fetchLatestVersion,
 *   downloadTarball?: typeof downloadCliTarball,
 *   renameDir?: typeof rename,
 *   fetchImpl?: typeof fetch,
 * }} [dependencies]
 */
export async function runUpgradeCommand({
  home = process.env.HOME ?? "",
  execFile = execFileSync,
  exists = existsSync,
  readVersion = readInstalledVersion,
  finalize = runUpgradeFinalize,
  printNotes = printReleaseNotesAfterUpgrade,
  preflight = runClaudeUpgradePreflight,
  getClaudeAdapter = () => getHarness(HARNESS.CLAUDE),
  input = process.stdin,
  printBannerFn = printBanner,
  infoFn = info,
  successFn = success,
  log = console.log,
  runtimeDepsPresent = runtimeDepsInstalled,
  dataDirBlocked = hasForeignDataDir,
  readRemoteVersion = fetchLatestVersion,
  downloadTarball = downloadCliTarball,
  renameDir = rename,
  fetchImpl = fetch,
} = {}) {
  if (!home) {
    throw new Error("HOME is not set; update requires HOME to be set.");
  }
  const installDir = path.join(home, DATA_DIRNAME, "cli");

  printBannerFn();

  // The rename to ~/.nexus is part of this update, and a ~/.nexus owned by
  // another program blocks it. Checked before fetch/reset/npm and any
  // "Updated" output, so a blocked update changes nothing (install.sh checks
  // the same).
  if (dataDirBlocked(home)) {
    throw new Error(
      `Update stopped before changing anything: ~/${DATA_DIRNAME} belongs to another program, `
      + `so your FireConnect settings stay in ~/${LEGACY_DATA_DIRNAME}. `
      + `Rename or remove ~/${DATA_DIRNAME}, then run the update again.`,
    );
  }

  if (!exists(installDir)) {
    infoFn("Nothing to update: Nexus CLI was not installed via the curl installer.");
    infoFn("Re-run the installer to get the latest version:");
    infoFn("  curl -fsSL https://nexus.fireworks.ai/install.sh | bash");
    await finalize(home, installDir);
    return;
  }

  // The curl installer downloads a tarball, not a git clone: those installs
  // (no .git) update by re-downloading it.
  if (!exists(path.join(installDir, ".git"))) {
    return runTarballUpdate({
      home,
      installDir,
      execFile,
      exists,
      readVersion,
      finalize,
      printNotes,
      preflight,
      getClaudeAdapter,
      input,
      infoFn,
      successFn,
      log,
      runtimeDepsPresent,
      readRemoteVersion,
      downloadTarball,
      renameDir,
      fetchImpl,
    });
  }

  // On Windows, PATH only: never a git.exe in the current directory.
  const gitCommand = safeCommand("git");
  if (!gitCommand) {
    throw new Error("git was not found on PATH; update needs git. Install it, then run nexus update again.");
  }

  const before = await readVersion(installDir);
  if (before) {
    infoFn(`Current version: v${before}`);
  }

  let beforeHash = "";
  try {
    beforeHash = execFile(gitCommand, ["-C", installDir, "rev-parse", "HEAD"], { stdio: "pipe", encoding: "utf8" }).trim();
  } catch { /* non-fatal */ }

  infoFn("Checking for updates...");
  let targetHash = "";
  try {
    execFile(gitCommand, ["-C", installDir, "fetch", "--depth=1", "origin", "main", "--quiet"], { stdio: "pipe" });
    targetHash = execFile(gitCommand, ["-C", installDir, "rev-parse", "FETCH_HEAD"], {
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
  } catch (error) {
    const detail = error.stderr?.toString().trim() ?? error.message;
    throw new Error(`Update failed: ${detail}`);
  }

  if (!targetHash) {
    throw new Error("Update failed: unable to determine the fetched revision.");
  }
  if (beforeHash !== targetHash) {
    let fetchedVersion;
    try {
      const pkg = execFile(gitCommand, ["-C", installDir, "show", `${targetHash}:packages/setup-cli/package.json`], {
        stdio: "pipe",
        encoding: "utf8",
      });
      const version = JSON.parse(pkg).version;
      if (!isReleaseVersion(version)) {
        throw new Error("missing version");
      }
      fetchedVersion = version;
    } catch {
      throw new Error("Update stopped: could not read the version of the fetched release.");
    }
    assertNotDowngrade(before, fetchedVersion);
  }

  const setupDir = path.join(installDir, "packages/setup-cli");
  const installRuntimeDeps = (lockfileChanged) => {
    // Reinstall after a lockfile change, and also when package.json deps are
    // missing (e.g. yaml added while git still reports no lockfile diff, or an
    // already-current checkout whose node_modules lagged a previous pull).
    const missing = exists(setupDir) && !runtimeDepsPresent(setupDir);
    if ((!lockfileChanged && !missing) || !exists(setupDir)) {
      return;
    }
    infoFn("Installing dependencies...");
    try {
      installRuntimeDepsWithNpm(execFile, setupDir);
    } catch (error) {
      throw new Error(`Update failed: could not install dependencies (${error.message}). Re-run the installer.`);
    }
  };

  if (beforeHash && beforeHash === targetHash) {
    infoFn(`Already up to date${before ? ` (v${before})` : ""}.`);
    installRuntimeDeps(false);
    await finalize(home, installDir);
    await printNotes({
      home,
      fromVersion: "",
      toVersion: before,
      installDir,
    });
    return;
  }

  // The registry was loaded from the currently running revision. Capture that
  // adapter before reset so restoration cannot switch to newly fetched code.
  // Claude-off preflight only applies when upgrading from FireConnect < 0.9.0.
  const oldClaudeAdapter = getClaudeAdapter();
  const claudePreflight = await preflight({
    home,
    adapter: oldClaudeAdapter,
    input,
    installedVersion: before,
  });
  if (!claudePreflight.proceed) {
    infoFn("Update cancelled.");
    return;
  }

  try {
    execFile(gitCommand, ["-C", installDir, "reset", "--hard", targetHash], { stdio: "pipe" });
  } catch (error) {
    const detail = error.stderr?.toString().trim() ?? error.message;
    throw new Error(`Update failed: ${detail}`);
  }

  const afterHash = targetHash;
  const after = await readVersion(installDir);

  // Skip npm when the lockfile is unchanged and every package.json
  // dependency is already on disk.
  const lockfileRel = "packages/setup-cli/package-lock.json";
  let depsChanged = true;
  if (beforeHash && afterHash) {
    try {
      execFile(gitCommand, ["-C", installDir, "diff", "--quiet", beforeHash, afterHash, "--", lockfileRel], { stdio: "ignore" });
      depsChanged = false; // exit 0 => no diff
    } catch {
      depsChanged = true; // non-zero => diff (or git error) => install
    }
  }
  installRuntimeDeps(depsChanged);

  // Finalize runs the rename and the harness migrations the new version
  // needs, so success and the release notes print only after it.
  await finalize(home, installDir);

  if (!claudePreflight.restored) {
    if (before && after && before !== after) {
      successFn(`Updated v${before} → v${after}.`);
    } else {
      successFn(`Nexus CLI updated successfully${after ? ` (v${after})` : ""}.`);
    }
  }

  await printNotes({
    home,
    fromVersion: before,
    toVersion: after,
    installDir,
  });

  if (claudePreflight.restored) {
    log("Update complete. Your original Claude Code settings were restored.");
    log(`To reconnect with Nexus CLI v${after || before || "unknown"}:\n  nexus claude`);
  }
}

async function removePath(pathToRemove) {
  try {
    await rm(pathToRemove, { recursive: true, force: true });
    return null;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    return { path: pathToRemove, message: error.message };
  }
}

/**
 * Restore one harness's pre-Nexus config. Interactive uninstall calls
 * this per harness (without `force`) so Cursor/VS Code get the interactive
 * "quit the IDE" wait via their own `prepareOff`; non-interactive uninstall
 * passes `force: true` to skip the wait (CI/scripts). Errors are collected,
 * not thrown, so one harness failing doesn't abort the rest.
 *
 * `quiet` silences the harness's own restored/unchanged + restart-hint lines
 * (see `engineOff`) so the interactive checklist is the only narration; the
 * outcome is still returned so the checklist can say what actually happened.
 *
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 * @param {string} home
 * @param {string} harnessId
 * @param {boolean} force
 * @param {{ quiet?: boolean }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   outcome?: "restored" | "stripped" | "none",
 *   error?: { harnessId: string, label: string, message: string },
 * }>}
 */
async function restoreHarness(ctx, home, harnessId, force, { quiet = false, overrides = {} } = {}) {
  const adapter = getHarness(harnessId);
  const offCtx = {
    ...customConfigCtx(ctx, home, overrides),
    force,
    quiet,
    restoreAllVscodeProfiles: harnessId === HARNESS.VSCODE,
    removeCustomClaudeCommands: harnessId === HARNESS.CLAUDE,
    removeCustomCodexRateHooks: harnessId === HARNESS.CODEX,
  };
  try {
    let copies = [overrides];
    const restoreFailures = [];
    if (harnessId === HARNESS.DEEPSEEK) {
      let recorded;
      try {
        recorded = (await readGlobalConfig(home)).harnesses.deepseek?.customPaths;
      } catch (error) {
        restoreFailures.push(error.message);
        if (deepseekEnvironmentPathOverride(offCtx)) {
          const { settingsPath, credentialsPath } = deepseekPathsFor(offCtx);
          const reason = await unverifiedLegacyDeepseekReason(settingsPath, credentialsPath);
          if (reason) restoreFailures.push(`The ambient DeepSeek home has ${reason}.`);
        }
        for (const overrides of deepseekRestoreOverrides(home, [], { includeAmbient: false })) {
          try {
            const paths = deepseekPathsFor({ ...offCtx, ...overrides });
            if (!deepseekCanonicalPathOverride(paths.settingsPath, overrides).configPath) {
              await disableDeepseekFireworks({ ...paths, installationHome: home });
            }
          } catch (restoreError) {
            restoreFailures.push(restoreError.message);
          }
        }
        throw new Error(restoreFailures.join("\n"));
      }
      copies = [];
      const claimNotes = new Set();
      const inventory = await deepseekRecoveryInventory(home, recorded, {
        onClaimSkip: (error) => claimNotes.add(error.message),
      });
      for (const note of claimNotes) console.warn(`Note: ${note}`);
      for (const group of inventory) {
        try {
          copies.push(...deepseekRecoveryTargets(group).map(({ overrides }) => overrides));
        } catch (error) {
          restoreFailures.push(error.message);
        }
      }
    }
    let outcome;
    for (const copy of copies) {
      try {
        const restored = await adapter.off({ ...offCtx, ...copy });
        if (outcome === undefined || restored === "restored" || restored === "stripped") outcome = restored;
      } catch (error) {
        if (harnessId !== HARNESS.DEEPSEEK) throw error;
        restoreFailures.push(error.message);
      }
    }
    if (restoreFailures.length) throw new Error(restoreFailures.join("\n"));
    if (harnessId === HARNESS.DEEPSEEK) {
      const { dataDir } = deepseekPathsFor(offCtx);
      if (await hasDeepseekSettingsBackups(dataDir)) {
        throw new Error(`Unrestored DeepSeek backups remain in ${JSON.stringify(dataDir)}. Run nexus deepseek off with the original --config-path and, if used, --data-dir (or the original DSH_HOME), then retry uninstall. If you cannot find the original backup, review the old shared files for stale keys and rotate them.`);
      }
    }
    return { ok: true, outcome };
  } catch (error) {
    // A custom path comes from a flag or a backup file, and the error often
    // repeats it: shown with control characters (terminal escapes) as "?".
    const where = Object.values(overrides)[0];
    return {
      ok: false,
      error: { harnessId, label: adapter.label, message: where ? printable(`${where}: ${error.message}`) : error.message },
    };
  }
}

/** `ctx` pointed at one config of a harness: its default one, or the one `overrides` names. */
function customConfigCtx(ctx, home, overrides = {}) {
  return { ...ctx, home, settingsPath: "", configPath: "", dataDir: "", codexHome: "", ...overrides };
}

/**
 * Harnesses whose backup is keyed to the config it was taken from (it records
 * that config's path), and whose `off` checks that, keeps edits made since
 * `on`, and removes only what Nexus wrote. Uninstall restores their
 * custom-path configs. It leaves every other custom-path config as it is and
 * names it in a note:
 * - Claude, Copilot CLI and the rest keep one backup per data dir, so `off`
 *   at a custom path could restore another config's snapshot over it, and
 *   their routed check can't tell a Nexus setup from the user's own.
 * - Codex uses a separate inventory because an inactive provider table
 *   or a missing config may still have a backup that needs restoring.
 * - OpenCode restores the snapshot taken at `on` without checking
 *   for later edits, which `nexus uninstall` must not discard unasked
 *   (`<harness> off --config-path` still restores it on request).
 * - Pi decides whether a `fireworks` settings file is Nexus's from one
 *   profile per HOME, so a hand-written custom file selecting Pi's own
 *   Fireworks provider would look routed while the default config is on,
 *   and `off` would overwrite its model choice with the default's.
 */
const CUSTOM_PATH_RESTORE_HARNESSES = new Set([
  HARNESS.HERMES,
  HARNESS.FACTORY,
]);

/**
 * The non-default configs uninstall finds still routed: each one `on`
 * recorded or a backup names (lib/keys/sync.mjs, the same list key sync
 * re-points). `restore` holds the ones it restores; `leave` the ones it
 * reports instead (see CUSTOM_PATH_RESTORE_HARNESSES). Listed before anything
 * is restored, since a backup in a harness's default data dir can belong to
 * one of them.
 * @returns {Promise<{
 *   restore: { harnessId: string, overrides: Record<string, string> }[],
 *   leave: { harnessId: string, overrides: Record<string, string> }[],
 *   codex: Awaited<ReturnType<typeof codexRecoveryInventory>>,
 * }>}
 */
async function customConfigsToRestore(ctx, home) {
  const harnesses = await readGlobalConfig(home).then((config) => config.harnesses ?? {}, () => ({}));
  const known = new Set(listHarnesses().map((adapter) => adapter.id));
  const all = await harnessCustomConfigs(home, harnesses);
  const restore = [];
  const leave = [];
  for (const entry of all) {
    if (!known.has(entry.harnessId) || entry.harnessId === HARNESS.DEEPSEEK || entry.harnessId === HARNESS.CODEX) continue;
    if (Object.values(entry.overrides).some((value) => isWindowsUncPath(value))) {
      leave.push({ ...entry, reason: "unc" });
      continue;
    }
    const restorable = CUSTOM_PATH_RESTORE_HARNESSES.has(entry.harnessId);
    if (!restorable && await customConfigHasNonRegularFile(entry.overrides)) {
      leave.push({ ...entry, reason: "non-regular" });
      continue;
    }
    // A deleted config reads as unrouted, but its backup may hold the only
    // copy of the original: `off` puts that back, or does nothing when there
    // is no backup, so a restorable harness's missing config goes to `off`.
    if ((restorable && await customConfigMissing(entry.overrides))
      || await customConfigRouted(getHarness(entry.harnessId), customConfigCtx(ctx, home, entry.overrides))) {
      (restorable ? restore : leave).push(entry);
    }
  }
  const codex = await codexRecoveryInventory(home, harnesses.codex?.customPaths);
  return { restore, leave, codex };
}

async function customConfigHasNonRegularFile(overrides) {
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "dataDir" || typeof value !== "string" || !value) continue;
    const info = await stat(value).catch(() => null);
    if (info && !info.isFile()) return true;
  }
  return false;
}

/** Whether a custom config's file is gone (a dangling link counts as gone). */
async function customConfigMissing(overrides) {
  const file = Object.values(overrides)[0];
  if (typeof file !== "string") return false;
  return stat(file).then(() => false, (error) => error?.code === "ENOENT");
}

/**
 * Whether a custom config may still be routed. Unlike `isHarnessRouted`, a
 * config that can't be read counts as routed: the harness-wide enabled flag
 * that check falls back to speaks for the default config only (a default
 * `off` clears it), and skipping a routed custom config would delete its
 * only backup. Its `off` then reports the problem and uninstall stops.
 */
async function customConfigRouted(adapter, harnessCtx) {
  if (typeof adapter.providerStatus !== "function") {
    return isHarnessRouted(adapter, harnessCtx);
  }
  try {
    const provider = await adapter.providerStatus(harnessCtx);
    if (provider !== "fireworks" && provider !== "azure") {
      return false;
    }
    return typeof adapter.ownsRouting === "function" ? await adapter.ownsRouting(harnessCtx) : true;
  } catch {
    return true;
  }
}

/** One line per custom config uninstall left alone, so its key isn't forgotten. */
function printCustomConfigsLeft(leave) {
  for (const { harnessId, overrides, reason } of leave) {
    const where = printable(Object.values(overrides)[0]);
    const label = getHarness(harnessId).label;
    if (reason === "unc") {
      console.log(
        `Note: ${label} at ${where} is a Windows network path, so Nexus did not inspect or restore it. `
        + "Remove any Fireworks settings from it yourself.",
      );
    } else if (reason === "non-regular") {
      console.log(
        `Note: ${label} at ${where} is not a regular file, so Nexus did not inspect or restore it. `
        + "Remove any Fireworks settings from it yourself.",
      );
    } else {
      console.log(
        `Note: ${label} at ${where} still points at Fireworks. `
        + "Nexus left it as it is, so nothing you changed there is lost: remove the Fireworks settings from it yourself.",
      );
    }
  }
}

/**
 * Restore every config of `harnessId` uninstall found routed: the default
 * one when `includeDefault`, then each custom one. Stops at the first
 * failure, so a backup still needed is never reported as done with.
 */
async function restoreHarnessConfigs(ctx, home, harnessId, force, { quiet = false, includeDefault = true, customs = [] } = {}) {
  let touched = false;
  const jobs = [...(includeDefault ? [{}] : []), ...customs];
  for (const overrides of jobs) {
    const result = await restoreHarness(ctx, home, harnessId, force, { quiet, overrides });
    if (!result.ok) {
      return result;
    }
    touched ||= result.outcome === "restored" || result.outcome === "stripped";
  }
  return { ok: true, outcome: touched ? "restored" : "none" };
}

/**
 * Refuse to install an older version than the one running: a stale mirror or a
 * tampered response must not roll a machine back to a release with known bugs.
 * @param {string} installed
 * @param {string} candidate
 */
function assertNotDowngrade(installed, candidate) {
  if (installed && candidate && compareVersions(candidate, installed) < 0) {
    throw new Error(
      `Update stopped: the available version (v${candidate}) is older than the installed one (v${installed}). `
      + "To install an older version on purpose, re-run the installer.",
    );
  }
}

/**
 * Top-level paths an install owns: the CLI checkout, the launchers, and the
 * data directory, plus a pre-rename ~/.fireconnect an unfinished move left
 * behind. The whole data directory comes last so
 * nothing is left behind (update-check.json, key-storage.json, plaintext
 * .api-key fallback), and after the launchers so a failure removing it doesn't
 * skip them.
 * @param {string} home
 */
async function installFootprint(home) {
  const asideDirs = setAsideDirs(home);
  return [
    path.join(home, DATA_DIRNAME, "cli"),
    ...await ownedLaunchers(home),
    path.join(home, DATA_DIRNAME),
    path.join(home, LEGACY_DATA_DIRNAME),
    ...asideDirs,
  ];
}

function unrecordedLegacyAside(home, recordedAsideDirs = setAsideDirs(home)) {
  const filePath = path.join(home, LEGACY_ASIDE_DIRNAME);
  if (recordedAsideDirs.includes(filePath)) {
    return { looksNexus: false, keyFiles: [] };
  }
  try {
    const info = lstatSync(filePath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { looksNexus: false, keyFiles: [] };
    }
    const entries = readdirSync(filePath);
    const looksNexus = entries.some((entry) => NEXUS_STRONG_FILENAMES.includes(entry)
      || entry.startsWith(".secret-memory-"));
    if (!looksNexus) {
      return { looksNexus: false, keyFiles: [] };
    }
    const keyFiles = [];
    for (const entry of entries) {
      if (entry !== ".api-key" && entry !== ".secret-memory" && !entry.startsWith(".secret-memory-")) {
        continue;
      }
      const keyFile = path.join(filePath, entry);
      try {
        if (lstatSync(keyFile).isFile()) {
          keyFiles.push(keyFile);
        }
      } catch {
        // Ignore entries removed while the directory was inspected.
      }
    }
    return { looksNexus: true, keyFiles };
  } catch {
    return { looksNexus: false, keyFiles: [] };
  }
}

/**
 * Shared tail: remove the shell env hook, stored secret, and the remaining
 * top-level Nexus files (config, CLI launcher, launcher symlink, the
 * final `~/.nexus` sweep). Per-harness data dirs are deleted earlier in
 * the interactive path; in the non-interactive path they're included here.
 *
 * @param {string} home
 * @param {{
 *   skipPerHarnessDirs?: Set<string>,
 *   reportStep?: (label: string) => Promise<void> | void,
 * }} [opts]  `skipPerHarnessDirs`: harness dirs already removed by the
 *   interactive path (the non-interactive path removes all). Interactive runs
 *   only reach this function when every restore succeeded, so the skip set holds
 *   the harnesses that were on; the unskipped entries clean up dirs left behind
 *   by harnesses that were already off. `reportStep`: called after each
 *   cleanup step so the interactive path can tick a checklist.
 * @returns {Promise<{ path: string, message: string }[]>} removal failures
 */
async function removeFireConnectFiles(home, { skipPerHarnessDirs, reportStep, cleanupPaths = removeUninstallPaths } = {}) {
  const aside = unrecordedLegacyAside(home);
  await removeShellEnvHook(home).catch(() => {});
  await reportStep?.("Shell environment hook");

  await deleteSecret(home);
  await reportStep?.("Stored API key");

  const perHarnessDirs = Object.values(HARNESS_DATA_DIR)
    .filter((dir) => !skipPerHarnessDirs?.has(dir));

  const pathsToRemove = [
    ...perHarnessDirs.map((dir) => path.join(home, dir)),
    globalConfigPath(home),
    ...await installFootprint(home),
  ];

  const { failures: removalFailures, deferred } = await cleanupPaths(home, pathsToRemove);
  if (aside.looksNexus) {
    if (aside.keyFiles.length > 0) {
      const keyFileNames = aside.keyFiles.map((keyFile) => path.basename(keyFile)).join(", ");
      console.log(`Left ~/.nexus-pre: it looks like a backup from an older Nexus version and still holds stored keys (${keyFileNames}). Delete it yourself if you don't need it.`);
    } else {
      console.log("Left ~/.nexus-pre: it looks like a backup from an older Nexus version. Delete it yourself if you don't need it.");
    }
  }
  if (deferred.length > 0) {
    console.log("Nexus CLI files and the Windows launcher are scheduled for removal after this process exits.");
  }
  await reportStep?.("Nexus CLI files", deferred.length > 0 ? "after exit" : "removed");
  return removalFailures;
}

/**
 * Uninstall is mostly instant, which makes the checklist flash past in one
 * frame — the user can't tell what was restored. A short beat between steps
 * makes it legible. Interactive runs only; skipped under NEXUS_TEST so
 * suites don't pay for it.
 * @param {boolean} interactive
 * @param {number} [ms]
 */
async function pace(interactive, ms = 220) {
  if (!interactive || process.env.NEXUS_TEST === "1") {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reported when a harness could not be restored, so uninstall stopped before
 * removing Nexus. Harnesses restored earlier in the run stay restored —
 * that is the desired end state for them — so the message says so rather than
 * claiming nothing happened.
 * @param {{ harnessId: string, label: string, message: string }[]} offErrors
 * @param {string[]} restoredLabels  harnesses already restored in this run
 */
function printUninstallAborted(offErrors, restoredLabels, { interactive = true } = {}) {
  console.log("");
  console.log("  Stopped before removing Nexus CLI.");
  console.log("");
  for (const { label, message } of offErrors) {
    console.log(`  ${label} could not be restored:`);
    console.log(`    ${message}`);
  }
  if (restoredLabels.length > 0) {
    console.log("");
    console.log(`  Already restored, and left that way: ${restoredLabels.join(", ")}.`);
  }
  console.log("");
  console.log("  Nexus CLI is still installed and your backups are intact, so it");
  console.log("  is safe to resolve the above and run the same command again:");
  console.log(`    ${accent(`${CLI_NAME} uninstall`)}`);
  console.log("");
  if (!interactive) {
    return;
  }
  console.log("  To skip waiting on an editor (a running editor may overwrite");
  console.log("  the restore):");
  console.log(`    ${accent(`${CLI_NAME} uninstall --force`)}`);
  console.log("");
}

/**
 * Parting message after a clean uninstall. Nexus edits the user's tools,
 * so the important line is "your originals are back" — the send-off is warm
 * but the actionable facts (restart, how to come back) come first.
 * @param {string[]} restoredLabels
 */
function printFarewell(restoredLabels) {
  console.log("");
  if (restoredLabels.length > 0) {
    console.log(`  Your original settings are back in ${restoredLabels.join(", ")}.`);
    console.log("  Restart anything still open to pick them up.");
  } else {
    console.log("  No harness settings were touched, so there is nothing to restore.");
  }
  console.log("");
  console.log("  Sad to see you go! If something pushed you away, we'd like to know:");
  console.log(`    ${accent("https://github.com/fw-ai-external/nexus-cli/issues")}`);
  console.log("");
  console.log("  Reinstall anytime:");
  console.log(`    ${accent("curl -fsSL https://nexus.fireworks.ai/install.sh | bash")}`);
  console.log("");
}

/**
 * Print the final uninstall summary.
 * @param {{ offErrors: { harnessId: string, label: string, message: string }[], removalFailures: { path: string, message: string }[] }} state
 */
function printUninstallSummary({ offErrors, removalFailures }) {
  const hasErrors = offErrors.length > 0 || removalFailures.length > 0;
  if (!hasErrors) {
    console.log("Nexus CLI has been uninstalled. Restart any running harnesses (Claude Code, OpenCode, Codex, Pi, Cursor, VS Code, Copilot, DeepSeek Harness, Hermes Agent, Factory Droid) to fully apply.");
    return;
  }
  for (const { harnessId, label, message } of offErrors) {
    console.error(`Warning: failed to restore ${harnessId}: ${message}`);
    console.error(`Restart ${label} manually to clear any Fireworks settings.`);
  }
  if (removalFailures.length > 0) {
    console.error("Nexus CLI uninstall completed with file removal errors:");
    for (const { path: failedPath, message } of removalFailures) {
      console.error(`  ${failedPath}: ${message}`);
    }
  } else {
    console.log("Nexus CLI files removed. Restart any running harnesses to fully apply.");
  }
  process.exitCode = 1;
}

/**
 * Uninstall Nexus: restore each enabled harness's pre-Nexus
 * config, then remove Nexus's own files.
 *
 * Interactive (TTY, no --force): restore harnesses one by one as a checklist.
 * Cursor/VS Code get the interactive "quit the IDE" wait (their `prepareOff`
 * calls `ensureCursorStopped`/`ensureVscodeStopped`); file-based harnesses
 * restore immediately. Each harness's data dir is deleted right after its
 * `off` succeeds, so a later failure never leaves restore unrecoverable.
 *
 * Non-interactive (no TTY, or --force): force-restore every harness without
 * waiting (CI/scripts), then batch-remove all files unless a restore failed.
 *
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
export async function runUninstallCommand(ctx, { cleanupPaths = removeUninstallPaths, checkProcesses = assertWindowsUninstallSafe } = {}) {
  const home = process.env.HOME ?? "";
  if (!home) {
    throw new Error("HOME is not set; uninstall requires HOME to be set.");
  }
  if (ctx.home && ctx.home !== home) {
    throw new Error("uninstall does not support --home");
  }
  if (ctx.settingsPath || ctx.configPath || ctx.dataDir) {
    throw new Error("uninstall does not support path overrides");
  }

  await checkProcesses(home);

  const offErrors = [];
  const defaultIds = await listHarnessIdsToRestore(ctx, home, {
    onUnverified: ({ id, label }) => offErrors.push({
      harnessId: id,
      label,
      message: "Could not verify routing. Check the harness settings and Nexus configuration before retrying.",
    }),
  });
  // Configs connected with --config-path and the like are restored too, or
  // their keys would outlive the backups uninstall deletes.
  const {
    restore: customConfigs,
    leave: customConfigsLeft,
    codex,
  } = await customConfigsToRestore(ctx, home);
  // A manual switch changes routing status without removing the displaced
  // settings. Always restore verified snapshots, including at the default
  // path. Use the data dir which actually holds the backup exactly once.
  const codexJobs = [];
  for (const { configPath, dataDir, hasBackup } of codex.configs) {
    const isDefault = configPath === path.resolve(codexConfigPath(home));
    if (isDefault && !hasBackup && !defaultIds.includes(HARNESS.CODEX)) continue;
    // Do not read a pipe or replace a symlink at a previously recorded path.
    const safe = await lstat(configPath).then((info) => info.isFile(), (error) => error.code === "ENOENT");
    if (!safe) codex.failed.push(configPath);
    codexJobs.push({ configPath, dataDir });
  }
  const customsFor = (harnessId) => customConfigs
    .filter((entry) => entry.harnessId === harnessId)
    .map((entry) => entry.overrides);
  const harnessIds = listHarnesses()
    .map((adapter) => adapter.id)
    .filter((id) => id === HARNESS.CODEX
      ? codexJobs.length > 0 || codex.failed.length > 0
      : defaultIds.includes(id) || customsFor(id).length > 0);
  const restoreAll = (harnessId, force, opts = {}) => {
    if (harnessId === HARNESS.CODEX && codex.failed.length) {
      return { ok: false, error: {
        harnessId,
        label: "Codex",
        message: `Could not verify Codex recovery files. Check ${codex.failed.map(printable).join(", ")} and retry uninstall.`,
      } };
    }
    return restoreHarnessConfigs(ctx, home, harnessId, force, {
      ...opts,
      includeDefault: harnessId !== HARNESS.CODEX && defaultIds.includes(harnessId),
      customs: harnessId === HARNESS.CODEX ? codexJobs : customsFor(harnessId),
    });
  };
  // Mirrors `ensureIdeStopped`'s own TTY gate: a non-TTY (CI/pipe) or
  // --force restores every harness without asking.
  const interactive = Boolean(process.stdin.isTTY) && !ctx.force;
  const routingUnverified = offErrors.length > 0;

  const removedHarnessDirs = new Set();

  const restoredLabels = [];

  if (interactive) {
    if (harnessIds.length === 0 && !routingUnverified) {
      // No harness is on, but Nexus itself may still be installed (CLI
      // launcher, ~/.nexus, stored key): fall through to file removal unless
      // none of its files are on disk.
      if (!(await installFootprint(home)).some((file) => existsSync(file))) {
        console.log("Nexus CLI is not installed.");
        return;
      }
    }

    console.log("");
    console.log(`  Uninstalling ${accent("Nexus CLI")}`);

    if (harnessIds.length > 0) {
      console.log("");
      console.log("  Restoring your harnesses");
      // Pad labels so the ✓ column lines up regardless of name length.
      const width = Math.max(...harnessIds.map((id) => getHarness(id).label.length));

      for (const harnessId of harnessIds) {
        const adapter = getHarness(harnessId);
        const label = adapter.label.padEnd(width);
        // No spinner: it would collide with `off`'s own stdout lines and the
        // Cursor/VS Code "quit the IDE" prompt. `quiet` silences the harness's
        // restored/restart lines in favor of this checklist; the prompt still prints.
        const result = await restoreAll(harnessId, false, { quiet: true });

        if (result.ok) {
          const touched = result.outcome === "restored" || result.outcome === "stripped";
          console.log(`    ${checkGlyph()} ${label}  ${touched ? "restored" : "wasn't connected"}`);
          if (touched) {
            restoredLabels.push(adapter.label);
          }
          // Delete this harness's data dir now that restore is confirmed, so
          // the backup only goes away once `off` has succeeded.
          const dir = HARNESS_DATA_DIR[harnessId];
          // Codex may still need its hooks backup in the final sweep below.
          if (dir && !routingUnverified && harnessId !== HARNESS.CODEX) {
            await removePath(path.join(home, dir));
            removedHarnessDirs.add(dir);
          }
        } else {
          offErrors.push(result.error);
          // Data dir deliberately kept — see the abort below, which stops
          // before any destructive cleanup so this backup stays usable.
          console.log(`    ${red(symbols.fail)} ${label}  could not be restored — ${result.error.message}`);
        }
        await pace(interactive);
      }
    }
  } else {
    // Non-interactive: force-restore every harness without waiting.
    for (const harnessId of harnessIds) {
      const result = await restoreAll(harnessId, true);
      if (!result.ok) {
        offErrors.push(result.error);
        console.error(`Warning: failed to restore ${harnessId}: ${result.error.message}`);
        console.error(`Restart ${result.error.label} manually to clear any Fireworks settings.`);
      }
    }
  }

  if (offErrors.length === 0 && !codexJobs.some((job) => job.configPath === path.resolve(codexConfigPath(home)))) {
    const defaultConfigPath = codexConfigPath(home);
    const dataDir = codexDataDir(home);
    try {
      await removeCodexRateHookWithBestBackup(defaultConfigPath, { home, dataDir });
      await removeCustomCodexRateHooks(home, {
        defaultConfigPath,
        dataDir,
      });
    } catch (error) {
      const adapter = getHarness(HARNESS.CODEX);
      offErrors.push({ harnessId: HARNESS.CODEX, label: adapter.label, message: error.message });
    }
  }

  if (offErrors.length === 0 && !defaultIds.includes(HARNESS.CLAUDE)) {
    const defaultSettingsPath = userSettingsPath(home);
    const defaultDataDir = resolveDataDir({ home });
    try {
      const [defaultSettings, defaultState] = await Promise.all([
        readSmallRegularJsonIfExists(defaultSettingsPath).catch((error) => (
          error?.code === "EACCES" || error?.code === "EPERM" ? Promise.reject(error) : {}
        )),
        readSmallRegularJsonIfExists(providerStatePath(defaultDataDir)),
      ]);
      await removeManagedClaudeCommands(defaultSettingsPath, defaultSettings, {
        home,
        state: defaultState,
        ignoreSharedSiblings: true,
        recoveryCommand: "nexus uninstall",
      });
      await removeCustomClaudeCommands(home, {
        defaultSettingsPath,
        skipDefaultIfRouted: true,
        recoveryCommand: "nexus uninstall",
      });
    } catch (error) {
      const adapter = getHarness(HARNESS.CLAUDE);
      offErrors.push({ harnessId: HARNESS.CLAUDE, label: adapter.label, message: error.message });
    }
  }

  // A harness that failed to restore is still routed through Fireworks, and
  // its backup under ~/.nexus/<id> is the only way back. Stop before any
  // destructive cleanup so the backup, the config and the CLI survive for a
  // retry (the likely trigger is declining to quit Cursor). Non-interactive
  // and --force runs stop too: they already force past the IDE guard, so a
  // failure there is a real restore error.
  if (offErrors.length > 0) {
    printUninstallAborted(offErrors, restoredLabels, { interactive });
    process.exitCode = 1;
    return;
  }
  printCustomConfigsLeft(customConfigsLeft);

  // Codex off already restored or removed the owned picker. Sweeping it
  // again by filename would delete a user catalog it just restored.
  if (interactive) {
    console.log("");
    console.log("  Cleaning up");
  }

  const cleanupWidth = "Shell environment hook".length;
  await checkProcesses(home);
  const removalFailures = await removeFireConnectFiles(home, {
    cleanupPaths,
    skipPerHarnessDirs: interactive ? removedHarnessDirs : undefined,
    reportStep: interactive
      ? async (label, state = "removed") => {
        console.log(`    ${checkGlyph()} ${label.padEnd(cleanupWidth)}  ${state}`);
        await pace(interactive, 160);
      }
      : undefined,
  });

  if (interactive && removalFailures.length === 0 && offErrors.length === 0) {
    printFarewell(restoredLabels);
    return;
  }

  printUninstallSummary({ offErrors, removalFailures });
}

/**
 * @param {import("../parse-args.mjs").parseCli extends Function ? ReturnType<import("../parse-args.mjs").parseCli> : never} parsed
 */
export async function runGlobalCommand(parsed, { runUpgrade = runUpgradeCommand, detectShadow } = {}) {
  const { command, ctx } = parsed;

  if (command === "help") {
    printHelp(parsed.helpTopic ?? "");
    return;
  }

  if (command === "launcher") {
    const { runLauncherCommand } = await import("./launcher.mjs");
    await runLauncherCommand(ctx);
    return;
  }

  if (command === "login" || command === "logout") {
    const { runLoginCommand, runLogoutCommand } = await import("./login.mjs");
    await (command === "login" ? runLoginCommand(ctx) : runLogoutCommand(ctx));
    return;
  }

  if (command === "status") {
    const { runStatusCommand } = await import("./status.mjs");
    await runStatusCommand(ctx);
    return;
  }

  if (command === "usage-data") {
    const { runUsageDataCommand } = await import("./usage-data.mjs");
    await runUsageDataCommand(ctx);
    return;
  }

  if (command === "harnesses") {
    await runHarnessesCommand(ctx);
    return;
  }

  if (command === "model" && parsed.modelSubcommand === "list") {
    await runGlobalModelListCommand(ctx);
    return;
  }

  if (command === "configure") {
    await runConfigureCommand(ctx);
    return;
  }

  if (command === "auto") {
    await runAutoCommand(ctx);
    return;
  }

  if (command === "feedback") {
    await runFeedbackCommand(ctx, parsed.feedbackSubcommand ?? "");
    return;
  }

  if (command === "key") {
    const { runKeyCommand } = await import("./key.mjs");
    await runKeyCommand(ctx, parsed.keySubcommand);
    return;
  }

  if (command === "update") {
    await runUpgrade();
    const { detectShadowedInstall, writeShadowedInstallAfterUpdate } = await import("../../system/shadowed-install.mjs");
    // `nexus update` always updates HOME's install (it takes no `--home`), so
    // the copy this shell starts is checked against HOME even under `--home`.
    writeShadowedInstallAfterUpdate((detectShadow ?? detectShadowedInstall)());
    return;
  }

  if (command === "banner") {
    runBannerCommand();
    return;
  }

  if (command === "finalize-install") {
    await runFinalizeInstallCommand(ctx);
    return;
  }

  if (command === "version") {
    runVersionCommand(ctx);
    return;
  }

  if (command === "uninstall") {
    await runUninstallCommand(ctx);
    return;
  }

  throw new Error(`Unknown global command: ${command}`);
}
