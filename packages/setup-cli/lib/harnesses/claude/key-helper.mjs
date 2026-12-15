/**
 * Claude Code's `apiKeyHelper` for `nexus claude on`: Claude Code runs it to
 * get the Fireworks key and sends the output as `x-api-key` and
 * `Authorization: Bearer`, so settings.json holds no key. The command runs
 * `bin/nexus-key-export.mjs` (`key export --stored-only`), which loads only the
 * key store. Claude Code runs a user-settings helper in untrusted folders and
 * in `-p` too, and re-runs it every 5 minutes and after a 401, so a rotated
 * key is picked up without rewriting settings.
 *
 * Opt-in: `NEXUS_CLAUDE_KEY_HELPER=1` (or `=always`, even over a claude.ai
 * sign-in) turns it on, and a later `on` keeps it (an upgrade or `nexus auto`
 * re-runs `on` without the variable) until `=0`. Without it the key stays in
 * the X-Fireworks-Api-Key header as before.
 *
 * The helper outranks every other Claude Code credential except
 * ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, a claude.ai sign-in included (and
 * with it Claude Code turns off claude.ai connectors). So even when opted in
 * `on` keeps the header while Claude Code is signed in to claude.ai or the
 * user has an Anthropic credential of their own: a key or token in the
 * settings, their own apiKeyHelper, or one in the environment `on` runs in.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { keyExportArgv } from "../../cli/path.mjs";
import { exportFireworksApiKey } from "../../keys/export-key.mjs";
import { storedKeyNeedsShellEnv } from "../../keys/shell-env-probe.mjs";
import { SHELL_ONLY_KEY_STORE_ENV, withoutShellKeyStoreEnv } from "../../keys/shell-key-store-env.mjs";
import {
  NODE_FINDER_SHELL,
  WINDOWS_NODE_ENV_CLEAR,
  nodeFinderStrictHasNode,
  parseNodeFinderArgv,
  withoutWindowsNodeEnvClear,
} from "../../system/node-finder.mjs";
import { WINDOWS_BARE_WORD, shellWords, windowsHelperWords } from "../../system/shell-words.mjs";
import {
  claudeFireworksKeyFrom,
  fireworksHostnameFromBaseUrl,
  isNativeClaudeCredential,
  isNexusApiKeyHelper,
} from "./env-key.mjs";

/**
 * `=1` turns the helper on (the header stays while Claude Code is signed in
 * to claude.ai), `=always` turns it on even then, `=0` turns it off; unset
 * keeps the current setup.
 */
export const CLAUDE_KEY_HELPER_ENV = "NEXUS_CLAUDE_KEY_HELPER";

/**
 * Environment variables that make Claude Code authenticate some other way
 * than an API key: a cloud provider, or an Anthropic profile or federation
 * rule. Any of them keeps the key in the header.
 */
const CLAUDE_OTHER_AUTH_ENV = Object.freeze([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
]);

/**
 * Whether `value` turns on CLAUDE_OTHER_AUTH_ENV's `name`: the
 * CLAUDE_CODE_USE_* switches read "0", "false", "no" and "off" as off;
 * the others count when set.
 * @param {string} name
 * @param {unknown} value
 */
function otherAuthSet(name, value) {
  if (typeof value !== "string" || !value.trim()) return false;
  return !name.startsWith("CLAUDE_CODE_USE_") || !/^(?:0|false|no|off)$/iu.test(value.trim());
}

// Generous for a cold Node start on a scanned laptop.
const HELPER_RUN_TIMEOUT_MS = 10_000;
// A key is well under 1 KiB; anything longer is not one.
const HELPER_MAX_OUTPUT_BYTES = 16 * 1024;

/**
 * @typedef {"" | "off" | "disabled" | "anthropic-credential" | "own-helper" | "env-credential" | "claude-login" | "unstored" | "shellenv" | "command" | "unverified"} ClaudeKeyHelperBlocker
 * @typedef {{ command: string, blocker: ClaudeKeyHelperBlocker, signedIn?: boolean }} ClaudeKeyHelperPlan
 */

// Bare in sh, bash, zsh and cmd.exe alike.
const PLAIN_ARG = /^[A-Za-z0-9_@+=:,./-]+$/u;

/**
 * Whether `arg` means the same inside double quotes to a POSIX shell and to
 * cmd.exe: nothing either expands (`$`, backtick, `%`, `!`), no quote, no
 * line break, and no backslash that a POSIX shell would eat (`\\`, or one
 * before the closing quote). Single backslashes, as in `C:\Program Files`,
 * stay literal in both.
 * @param {string} arg
 */
function doubleQuotable(arg) {
  return !/["$`%!\r\n]/u.test(arg) && !arg.includes("\\\\") && !arg.endsWith("\\");
}

/** @param {string} arg */
function posixQuote(arg) {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * The export through the strict node finder: Claude Code runs the helper in
 * any project folder, whose settings can set session variables.
 * @param {string} home
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
function strictKeyExportArgv(home, options = {}) {
  return keyExportArgv(home, { ...options, strict: true });
}

/**
 * The apiKeyHelper command string for `home`: the lean export script run by
 * the absolute Node, so it works without `node` on PATH. Outside Windows it
 * goes through the node finder (see node-finder.mjs), so removing that Node
 * version doesn't break Claude Code; on Windows it starts with
 * WINDOWS_NODE_ENV_CLEAR. Claude Code hands the string to a shell, so each
 * argument is quoted to read the same in sh and cmd.exe where it can be, and
 * POSIX-quoted otherwise. "" when a path can't be quoted for Windows (the
 * caller keeps the key in settings.json then).
 * @param {string} home
 * @param {{ argv?: typeof keyExportArgv, platform?: NodeJS.Platform }} [deps]
 */
export function claudeKeyHelperCommand(home, { argv = strictKeyExportArgv, platform = process.platform } = {}) {
  const { command, args } = argv(home, { platform });
  const words = [command, ...args];
  if (words.some((word) => !word)) return "";
  // cmd.exe splits a bare word at = , ; and reads / as a switch, so on
  // Windows only WINDOWS_BARE_WORD stays bare; the rest is double-quoted.
  const bare = platform === "win32" ? WINDOWS_BARE_WORD : PLAIN_ARG;
  if (words.every((word) => bare.test(word) || doubleQuotable(word))) {
    const quoted = words.map((word) => (bare.test(word) ? word : `"${word}"`)).join(" ");
    return platform === "win32" ? `${WINDOWS_NODE_ENV_CLEAR}${quoted}` : quoted;
  }
  return platform === "win32" ? "" : words.map((word) => (PLAIN_ARG.test(word) ? word : posixQuote(word))).join(" ");
}

/**
 * The parts of an apiKeyHelper command string: its Node, the export's
 * arguments (entry script first), whether it goes through the node finder,
 * and the finder script's text (WINDOWS_NODE_ENV_CLEAR for the Windows form,
 * "" for the direct one). null for an empty or unreadable command.
 * @param {unknown} command
 * @returns {{ finder: boolean, script: string, node: string, entry: string[] } | null}
 */
export function claudeKeyHelperParts(command) {
  const text = typeof command === "string" ? command.trim() : "";
  // The Windows form: WINDOWS_NODE_ENV_CLEAR, then Node and its arguments.
  const windows = withoutWindowsNodeEnvClear(text);
  const words = windows !== null ? windowsHelperWords(windows) : shellWords(text);
  if (!words?.length) return null;
  if (windows !== null) return { finder: false, script: WINDOWS_NODE_ENV_CLEAR, node: words[0], entry: words.slice(1) };
  const finder = parseNodeFinderArgv(words[0], words.slice(1));
  // parseNodeFinderArgv checked words[1] is "-c" and words[2] the script.
  return finder
    ? { finder: true, script: words[2], node: finder.node, entry: finder.args }
    : { finder: false, script: "", node: words[0], entry: words.slice(1) };
}

/** For status, when Nexus's helper is set up but the key store is empty. */
export const CLAUDE_KEY_HELPER_NO_STORED_KEY =
  "Nexus's key store holds no Fireworks key, so Claude Code can't get one. Run `nexus login`.";

/**
 * Why Claude Code can't run Nexus's apiKeyHelper `command` on this machine,
 * or "": its shell, its Nexus script, or every Node it could use is gone.
 * File checks only. For status. `harness` and `repair` name another harness
 * that runs the same helper (Factory Droid).
 * @param {string} command
 * @param {{ isExecutable?: (file: string) => boolean, exists?: (file: string) => boolean, hasNode?: typeof nodeFinderStrictHasNode, harness?: string, repair?: string }} [deps]
 */
export function claudeKeyHelperProblem(command, {
  isExecutable = isExecutableFile,
  exists = existsSync,
  hasNode = nodeFinderStrictHasNode,
  harness = "Claude Code",
  repair = "nexus claude on",
} = {}) {
  const parts = claudeKeyHelperParts(command);
  // Only the lean exporter `on` writes: an older `nexus … key export` helper
  // has no script to check here.
  if (!parts || !/(?:^|[\\/])nexus-key-export\.mjs$/u.test(parts.entry[0] ?? "")) return "";
  let reason = "";
  if (parts.finder && !isExecutable(NODE_FINDER_SHELL)) {
    reason = `${NODE_FINDER_SHELL} is missing`;
  } else if (!parts.finder && !isExecutable(parts.node)) {
    reason = `the Node it runs (${parts.node}) is gone`;
  } else if (!parts.entry[0] || !exists(parts.entry[0])) {
    reason = `the Nexus script it runs (${parts.entry[0] ?? ""}) is gone`;
  } else if (parts.finder && !hasNode(parts.node, { args: parts.entry, isExecutable })) {
    reason = "no Node.js is installed to run it";
  }
  return reason
    ? `${harness} can't fetch your Fireworks key from Nexus: ${reason}. Run \`${repair}\` to repair it.`
    : "";
}

/** @param {string} file */
function isExecutableFile(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run an apiKeyHelper command string as Claude Code does: through the shell,
 * no TTY (stdin ignored), bounded time and output. Resolves its trimmed
 * stdout (the key: never logged), or "" on any failure. Never rejects. On a
 * timeout or too much output the whole process group is killed (outside
 * Windows), so a child the shell started can't keep this process alive.
 * @param {string} command
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number, maxBytes?: number, spawnFn?: typeof spawn }} [options]
 * @returns {Promise<string>}
 */
export function runClaudeKeyHelper(command, {
  env = process.env,
  timeoutMs = HELPER_RUN_TIMEOUT_MS,
  maxBytes = HELPER_MAX_OUTPUT_BYTES,
  spawnFn = spawn,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let child;
    const group = process.platform !== "win32";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value === "" && child) {
        try {
          if (group && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill();
        } catch {
          // Already gone.
        }
        child.stdout?.destroy();
        child.unref?.();
      }
      resolve(value);
    };
    try {
      child = spawnFn(command, {
        shell: true,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        // Its own process group, so a timeout can stop everything it started.
        detached: group,
      });
    } catch {
      finish("");
      return;
    }
    const chunks = [];
    let size = 0;
    timer = setTimeout(() => finish(""), timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) finish("");
      else chunks.push(chunk);
    });
    child.on("error", () => finish(""));
    child.on("close", (code) => finish(code === 0 ? Buffer.concat(chunks).toString("utf8").trim() : ""));
  });
}

/** @param {unknown} value */
function present(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Whether Claude Code is signed in to claude.ai: a `.claude.json` it reads
 * (`~/.claude.json`, `$CLAUDE_CONFIG_DIR/.claude.json`, or one next to a
 * custom settings file) names the signed-in account (`oauthAccount`). Reads
 * only that account record, never a token. An unreadable file counts as
 * signed in, so the helper never takes over a sign-in nobody could check.
 * @param {string} home
 * @param {{ settingsPath?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function claudeAiLoginPresent(home, { settingsPath = "", env = process.env } = {}) {
  const files = new Set();
  if (home) files.add(path.resolve(home, ".claude.json"));
  if (typeof env.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
    files.add(path.resolve(env.CLAUDE_CONFIG_DIR.trim(), ".claude.json"));
  }
  if (settingsPath) files.add(path.resolve(path.dirname(settingsPath), ".claude.json"));
  for (const file of files) {
    const { status, value: config } = await readJsonStatus(file, CLAUDE_JSON_MAX_BYTES);
    if (status === "unreadable") return true;
    const account = config.oauthAccount;
    if (account && typeof account === "object" && !Array.isArray(account) && Object.keys(account).length > 0) return true;
  }
  return false;
}

/**
 * Whether the user has opted in to the helper: NEXUS_CLAUDE_KEY_HELPER=1,
 * =always or =0 decides; otherwise the choice `on` saved in provider state, or
 * (from a release that didn't save it) whether Nexus's helper is set up now.
 * @param {Record<string, any>} settings live Claude Code settings
 * @param {{ keyHelperOptIn?: boolean, managedApiKeyHelper?: string }} state
 * @param {NodeJS.ProcessEnv} [env]
 */
export function claudeKeyHelperOptIn(settings, state, env = process.env) {
  const choice = env[CLAUDE_KEY_HELPER_ENV];
  if (choice === "1" || choice === "always") return true;
  if (choice === "0") return false;
  if (typeof state?.keyHelperOptIn === "boolean") return state.keyHelperOptIn;
  return isNexusApiKeyHelper(settings?.apiKeyHelper, state);
}

/**
 * Whether the user chose the helper even while Claude Code is signed in to
 * claude.ai (NEXUS_CLAUDE_KEY_HELPER=always), knowing Claude Code then uses
 * API-key auth and turns off claude.ai connectors. `=1`/`=0` clear it;
 * otherwise the choice `on` saved holds.
 * @param {{ keyHelperOverSignIn?: boolean }} state
 * @param {NodeJS.ProcessEnv} [env]
 */
export function claudeKeyHelperOverSignIn(state, env = process.env) {
  const choice = env[CLAUDE_KEY_HELPER_ENV];
  if (choice === "always") return true;
  if (choice === "1" || choice === "0") return false;
  return state?.keyHelperOverSignIn === true;
}

/**
 * Why the helper must not be used whatever the key store holds: not opted in
 * ("off"), opted out ("disabled"), or an Anthropic credential of the user's
 * own that the helper would outrank (see the module comment). "" when none
 * applies. `settings` are the live Claude Code settings: an OAuth token in
 * their env, or the user's own apiKeyHelper, stays through `on`'s write.
 * @param {{
 *   nativeAuth?: { anthropicApiKey?: string, anthropicAuthToken?: string, nativeApiKeyHelper?: unknown },
 *   env?: NodeJS.ProcessEnv,
 *   current?: boolean,
 *   settings?: Record<string, any>,
 *   state?: { managedApiKeyHelper?: string },
 * }} options `current`: opted in already (a helper set up, or the saved choice)
 * @returns {ClaudeKeyHelperBlocker}
 */
export function claudeKeyHelperBlocker({
  nativeAuth = {},
  env = process.env,
  current = false,
  settings = {},
  state = {},
}) {
  const choice = env[CLAUDE_KEY_HELPER_ENV];
  if (choice === "0") return "disabled";
  if (choice !== "1" && choice !== "always" && !current) return "off";
  if (present(nativeAuth.anthropicApiKey) || present(nativeAuth.anthropicAuthToken)) {
    return "anthropic-credential";
  }
  // An OAuth token in the settings env stays through `on`'s write and would
  // outrank the helper. (An ANTHROPIC_API_KEY/AUTH_TOKEN not in `nativeAuth`
  // doesn't: `on` removes it, and says so.)
  if (present(settings?.env?.CLAUDE_CODE_OAUTH_TOKEN)) {
    return "anthropic-credential";
  }
  // Bedrock, Vertex or Foundry, or an Anthropic profile or federation rule:
  // Claude Code authenticates another way, so the header is the safe setup.
  if (CLAUDE_OTHER_AUTH_ENV.some((name) => otherAuthSet(name, env[name]) || otherAuthSet(name, settings?.env?.[name]))) {
    return "anthropic-credential";
  }
  if (nativeAuth.nativeApiKeyHelper !== null && nativeAuth.nativeApiKeyHelper !== undefined) {
    return "own-helper";
  }
  if (present(settings?.apiKeyHelper) && !isNexusApiKeyHelper(settings.apiKeyHelper, state)) {
    return "own-helper";
  }
  if (["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((name) => present(env[name]))) {
    return "env-credential";
  }
  return "";
}

/**
 * The line `on` prints about where the key went, or "" for none: how to opt
 * in, or why an opted-in `on` kept the key in settings.json.
 * @param {ClaudeKeyHelperBlocker} blocker
 */
export function claudeKeyHelperNote(blocker) {
  const kept = "Kept the Fireworks key in Claude Code's settings.json";
  switch (blocker) {
    case "off":
      return "To keep the Fireworks key out of Claude Code's settings.json, run "
        + `\`${CLAUDE_KEY_HELPER_ENV}=1 nexus claude on\`: Claude Code then gets it from Nexus's key store.`;
    case "claude-login":
      return `${kept}: Claude Code is signed in to claude.ai, and Nexus's key lookup would take over from `
        + "that sign-in and turn off its claude.ai connectors. To use it anyway, run "
        + `\`${CLAUDE_KEY_HELPER_ENV}=always nexus claude on\`.`;
    case "anthropic-credential":
    case "own-helper":
    case "env-credential":
      return `${kept}: Nexus's key lookup would override the Anthropic key or apiKeyHelper Claude Code already uses.`;
    case "unstored":
      return `${kept}: Nexus's key store doesn't hold this key. Run \`nexus login\`, then \`nexus claude on\`.`;
    case "shellenv":
      return `${kept}: Nexus's key store only opens with ${SHELL_ONLY_KEY_STORE_ENV.join("/")} settings from this shell, `
        + "which Claude Code started from a desktop launcher wouldn't have.";
    case "unverified":
    case "command":
      return `${kept}: \`nexus key export\` couldn't print it the way Claude Code would run it.`;
    default:
      return "";
  }
}

/** Printed when the helper is set up over a claude.ai sign-in (`=always`). */
export const CLAUDE_KEY_HELPER_OVER_SIGN_IN_NOTE =
  "Claude Code is signed in to claude.ai: with Nexus's key lookup it uses API-key auth for every request, "
  + "and turns off claude.ai connectors. Run `NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on` to keep "
  + "the key in settings.json instead while you're signed in.";

/**
 * Plan the Fireworks key for `claude on`: the helper command, or why the key
 * stays in settings.json. The helper is used only when opted in, nothing
 * would be outranked by it (see the module comment), and `nexus key export
 * --stored-only` returns the key `on` is configuring (not one that only came
 * from `--api-key`, or an unreadable key store). Last, the command must print
 * the key when run the way Claude Code will: a macOS keychain item an older
 * Nexus stored can read at a terminal but not under Claude Code. Never rejects.
 * @param {{
 *   home: string,
 *   effectiveKey: string,
 *   nativeAuth?: { anthropicApiKey?: string, anthropicAuthToken?: string, nativeApiKeyHelper?: unknown },
 *   env?: NodeJS.ProcessEnv,
 *   exportKey?: typeof exportFireworksApiKey,
 *   current?: boolean,
 *   settings?: Record<string, any>,
 *   state?: { managedApiKeyHelper?: string },
 *   command?: typeof claudeKeyHelperCommand,
 *   runHelper?: typeof runClaudeKeyHelper,
 *   loginPresent?: typeof claudeAiLoginPresent,
 *   overSignIn?: boolean,
 *   settingsPath?: string,
 * }} options `overSignIn`: use the helper even while signed in to claude.ai
 *   (`signedIn` in the result says that is what happened) `current`: opted in already (keeps it on); `settings`/`state`:
 *   the live Claude Code settings and provider state (see claudeKeyHelperBlocker)
 * @returns {Promise<ClaudeKeyHelperPlan>}
 */
export async function planClaudeKeyHelper({
  home,
  effectiveKey,
  nativeAuth = {},
  env = process.env,
  exportKey = exportFireworksApiKey,
  current = false,
  settings = {},
  state = {},
  command = claudeKeyHelperCommand,
  runHelper = runClaudeKeyHelper,
  loginPresent = claudeAiLoginPresent,
  overSignIn = false,
  settingsPath = "",
  readStoredWith = undefined,
}) {
  const none = (blocker) => ({ command: "", blocker });
  try {
    const blocker = claudeKeyHelperBlocker({ nativeAuth, env, current, settings, state });
    if (blocker) return none(blocker);
    const signedIn = await loginPresent(home, { settingsPath, env });
    if (signedIn && !overSignIn) return none("claude-login");
    let stored = "";
    try {
      stored = (await exportKey(home, { storedOnly: true }))?.trim() ?? "";
    } catch {
      stored = "";
    }
    if (!home || !stored || stored !== effectiveKey?.trim()) return none("unstored");
    const helper = command(home);
    if (!helper) return none("command");
    // As Claude Code started from a desktop launcher runs it: without the
    // key store settings only this shell has.
    if (await runHelper(helper, { env: withoutShellKeyStoreEnv(env) }) === stored) {
      return signedIn ? { command: helper, blocker: "", signedIn: true } : { command: helper, blocker: "" };
    }
    // The export drops the shell-only settings itself, so a second run with
    // them can't tell: read the key directly, with and without them.
    const shellOnly = await storedKeyNeedsShellEnv({ home, expected: stored, env, readWith: readStoredWith });
    return none(shellOnly ? "shellenv" : "unverified");
  } catch {
    return none("command");
  }
}

// Claude Code settings and provider state are small; anything bigger isn't one.
const MAX_JSON_BYTES = 4 * 1024 * 1024;
// ~/.claude.json keeps every project's history, so it grows much larger.
const CLAUDE_JSON_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A JSON object from `file`, or {} when it is missing, not a regular file (a
 * named pipe would block the read), too big, or not an object.
 * @param {string} file
 */
async function readRegularJson(file, maxBytes = MAX_JSON_BYTES) {
  return (await readJsonStatus(file, maxBytes)).value;
}

/**
 * {@link readRegularJson} that also says why it gave {}: "missing" (no such
 * file), "unreadable" (there but not a regular file, too big, unreadable, or
 * not a JSON object), or "ok". Callers that must fail closed tell the two apart.
 * @param {string} file
 * @param {number} [maxBytes]
 * @returns {Promise<{ status: "ok" | "missing" | "unreadable", value: Record<string, any> }>}
 */
async function readJsonStatus(file, maxBytes = MAX_JSON_BYTES) {
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    const missing = error?.code === "ENOENT" || error?.code === "ENOTDIR";
    return { status: missing ? "missing" : "unreadable", value: {} };
  }
  try {
    if (!info.isFile() || info.size > maxBytes) return { status: "unreadable", value: {} };
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { status: "ok", value: parsed }
      : { status: "unreadable", value: {} };
  } catch {
    return { status: "unreadable", value: {} };
  }
}

/** @param {{ settingsPath: string, dataDir: string }} paths */
async function readClaudeSettingsAndState({ settingsPath, dataDir }) {
  const [settings, state] = await Promise.all([
    readRegularJson(settingsPath),
    readRegularJson(path.join(dataDir, "provider-state.json")),
  ]);
  return { settings, state };
}

/**
 * Whether the Claude Code settings at `settingsPath` get the Fireworks key
 * from Nexus's apiKeyHelper, so a key store has nothing in them to re-point:
 * the helper is Nexus's, they route to Fireworks, no Anthropic key in their
 * env outranks it, and (given `home`) it reads that home's key store. False
 * when either file can't be read.
 * @param {{ settingsPath: string, dataDir: string, home?: string }} paths
 */
export async function claudeSettingsUseNexusKeyHelper(paths) {
  const { settings, state } = await readClaudeSettingsAndState(paths);
  if (!isNexusApiKeyHelper(settings.apiKeyHelper, state)) return false;
  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  // Routed elsewhere, or an Anthropic key in the env that outranks the helper:
  // Claude Code doesn't send what the helper prints to Fireworks.
  if (!fireworksHostnameFromBaseUrl(env.ANTHROPIC_BASE_URL)) return false;
  if (isNativeClaudeCredential(env.ANTHROPIC_API_KEY) || isNativeClaudeCredential(env.ANTHROPIC_AUTH_TOKEN)) {
    return false;
  }
  // A helper for another Nexus home reads that home's key store, not this one.
  const entry = claudeKeyHelperParts(settings.apiKeyHelper)?.entry ?? [];
  const homeAt = entry.indexOf("--home");
  if (paths.home && homeAt >= 0 && entry[homeAt + 1]) {
    return path.resolve(entry[homeAt + 1]) === path.resolve(paths.home);
  }
  return true;
}

/**
 * Whether the Claude Code settings at `settingsPath` hold a usable copy of a
 * Fireworks key, for logout's key-copy note: "none" when they use Nexus's
 * apiKeyHelper and have no Fireworks key in their env, "copy" when they
 * otherwise route through Fireworks or can't be read (they may still hold
 * the key), and "unrouted" when missing or pointed elsewhere.
 * @param {{ settingsPath: string, dataDir: string }} paths
 * @returns {Promise<"none" | "copy" | "unrouted">}
 */
export async function claudeSettingsKeyCopy(paths) {
  const settingsRead = await readJsonStatus(paths.settingsPath);
  if (settingsRead.status === "unreadable") return "copy";
  if (settingsRead.status === "missing") return "unrouted";
  const settings = settingsRead.value;
  const state = await readRegularJson(path.join(paths.dataDir, "provider-state.json"));
  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  const keyInEnv = Boolean(claudeFireworksKeyFrom({ env }));
  if (isNexusApiKeyHelper(settings.apiKeyHelper, state)) return keyInEnv ? "copy" : "none";
  if (keyInEnv) return "copy";
  return fireworksHostnameFromBaseUrl(env.ANTHROPIC_BASE_URL) ? "copy" : "unrouted";
}

