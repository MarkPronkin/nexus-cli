/**
 * A command a harness runs without a shell (Codex's credential export) that
 * keeps working after a version manager (nvm, fnm, Volta, asdf, mise) removes
 * the Node it was set up with. The command is
 * `/bin/sh -c <NODE_FINDER_SCRIPT> <node> <args…>`: it execs the recorded
 * Node when it is still there, and only otherwise looks for another Node new
 * enough to run Nexus. The script is fixed text; every path and argument
 * arrives as a positional parameter, and nothing but the chosen Node writes
 * to stdout (the caller reads a secret from it).
 *
 * Claude Code's apiKeyHelper runs in any project folder, whose settings can
 * set session variables, so it uses NODE_FINDER_STRICT_SCRIPT instead: it
 * clears NODE_CODE_LOADING_ENV and falls back only to Nodes under the
 * export's own `--home` and the fixed system places. Factory Droid refuses
 * an apiKeyHelper with a line break, so it gets the same script on one line
 * (NODE_FINDER_STRICT_ONE_LINE_SCRIPT).
 *
 * Pure leaf: Node built-ins only.
 */
import { accessSync, constants, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** Oldest Node major Nexus runs on (package.json engines). */
export const NODE_FINDER_MIN_MAJOR = 22;

/** First line of the script; what marks a `sh -c` command as Nexus's. */
export const NODE_FINDER_MARKER = "# nexus: run with this Node";

/**
 * The marker of the one-line script: a `:` no-op instead of a comment, which
 * would swallow the rest of the line.
 */
const NODE_FINDER_ONE_LINE_MARKER = ": nexus: run with this Node";

export const NODE_FINDER_SHELL = "/bin/sh";

/**
 * Fallbacks after the recorded Node, in order: each PATH entry, then where
 * version managers and package managers put it. `$HOME` is the harness's own.
 */
const FALLBACKS = [
  "\"${NVM_DIR:-$HOME/.nvm}\"/versions/node/*/bin/node",
  "\"$HOME/.volta/bin/node\"",
  "\"$HOME/.local/share/fnm/aliases/default/bin/node\"",
  "\"$HOME/Library/Application Support/fnm/aliases/default/bin/node\"",
  "\"$HOME/.local/share/mise/shims/node\"",
  "\"$HOME/.asdf/shims/node\"",
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "/usr/bin/node",
];

export const NODE_FINDER_SCRIPT = [
  `${NODE_FINDER_MARKER}, or the first Node ${NODE_FINDER_MIN_MAJOR}+ found below when it is gone.`,
  "[ -x \"$0\" ] && exec \"$0\" \"$@\"",
  `ok() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] < ${NODE_FINDER_MIN_MAJOR} ? 1 : 0)' >/dev/null 2>&1; }`,
  "IFS=:; set -f",
  "for d in $PATH; do [ -n \"$d\" ] && ok \"$d/node\" && exec \"$d/node\" \"$@\"; done",
  "unset IFS; set +f",
  `for n in ${FALLBACKS.join(" ")}; do ok "$n" && exec "$n" "$@"; done`,
  `echo "nexus: no Node.js ${NODE_FINDER_MIN_MAJOR}+ found; install Node, then rerun the nexus on command" >&2`,
  "exit 127",
].join("\n");

/**
 * Environment variables that load code into the Node that reads the key
 * store: Node's own (`NODE_OPTIONS=--import …`, `--require …`, NODE_PATH),
 * the dynamic loader's (LD_PRELOAD, DYLD_INSERT_LIBRARIES and their library
 * paths), and the startup files a shell started from it would read
 * (BASH_ENV, ENV). Cleared before Node starts. The shell Claude Code itself
 * starts the command with runs before this; Claude Code keeps a project's
 * settings from setting the shell and loader ones there.
 */
export const NODE_CODE_LOADING_ENV = Object.freeze([
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  // OpenSSL reads these before Node's own code runs: a config can load a
  // provider or engine library into it (bin/nexus-key-export.mjs loads
  // node:crypto through the file store).
  "OPENSSL_CONF",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
]);

/**
 * NODE_FINDER_STRICT_SCRIPT's fallbacks after the recorded Node, in order:
 * nvm's and fnm's Nodes under the home the command's own `--home` names
 * (`$h`), then where package managers put it. Never PATH, HOME or NVM_DIR:
 * a project's settings can set those session variables, so they could point
 * at a workspace Node, which would then read the key store. Nor Volta, mise
 * or asdf shims: each picks its Node from session variables (VOLTA_HOME,
 * MISE_DATA_DIR, …). Without an absolute `--home`, only the fixed system places.
 */
const HOME_FALLBACKS = [
  "\"$h/.nvm\"/versions/node/*/bin/node",
  "\"$h/.local/share/fnm/aliases/default/bin/node\"",
  "\"$h/Library/Application Support/fnm/aliases/default/bin/node\"",
];
const SYSTEM_FALLBACKS = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

const STRICT_SCRIPT_LINES = [
  // A project's settings can set these for the session; any of them would
  // load code into the Node that reads the key store.
  `unset ${NODE_CODE_LOADING_ENV.join(" ")}`,
  "[ -x \"$0\" ] && exec \"$0\" \"$@\"",
  `ok() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] < ${NODE_FINDER_MIN_MAJOR} ? 1 : 0)' >/dev/null 2>&1; }`,
  // The home is the export's own argument ($1 is its script), never $HOME.
  "h=; [ \"$2\" = --home ] && case \"$3\" in /*) h=$3;; esac",
  `[ -n "$h" ] && for n in ${HOME_FALLBACKS.join(" ")}; do ok "$n" && exec "$n" "$@"; done`,
  `for n in ${SYSTEM_FALLBACKS.join(" ")}; do ok "$n" && exec "$n" "$@"; done`,
  `echo "nexus: no Node.js ${NODE_FINDER_MIN_MAJOR}+ found; install Node, then rerun the nexus on command" >&2`,
  "exit 127",
];

export const NODE_FINDER_STRICT_SCRIPT = [
  `${NODE_FINDER_MARKER}, or the first Node ${NODE_FINDER_MIN_MAJOR}+ found below when it is gone.`,
  ...STRICT_SCRIPT_LINES,
].join("\n");

/** NODE_FINDER_STRICT_SCRIPT with no line break, for Factory Droid's apiKeyHelper. */
export const NODE_FINDER_STRICT_ONE_LINE_SCRIPT = [
  `${NODE_FINDER_ONE_LINE_MARKER}, or the first Node ${NODE_FINDER_MIN_MAJOR}+ found below when it is gone`,
  ...STRICT_SCRIPT_LINES,
].join("; ");

/**
 * The start of the command on Windows, where Claude Code runs an apiKeyHelper
 * through cmd.exe and there is no /bin/sh: clears Node's code-loading
 * variables before the Node that follows starts. Verified with Claude Code
 * 2.1.337 on Windows: without it, NODE_OPTIONS from settings reaches that Node.
 */
export const WINDOWS_NODE_ENV_CLEAR = 'set "NODE_OPTIONS=" & set "NODE_PATH=" & set "OPENSSL_CONF=" & set "OPENSSL_MODULES=" & set "OPENSSL_ENGINES=" & ';

/**
 * The rest of `text` after WINDOWS_NODE_ENV_CLEAR, or null when it doesn't
 * start with it or the rest holds `%` or `!`: cmd.exe expands those even
 * inside double quotes (`%USERNAME%`), and Nexus never writes them there.
 * @param {string} text
 */
export function withoutWindowsNodeEnvClear(text) {
  if (!text.startsWith(WINDOWS_NODE_ENV_CLEAR)) return null;
  const rest = text.slice(WINDOWS_NODE_ENV_CLEAR.length);
  return /[%!]/u.test(rest) ? null : rest;
}

/**
 * `{ command, args }` that runs `node args…` through the finder (the strict
 * one with `strict`, on one line with `oneLine` as well); on Windows, where
 * there is no `/bin/sh` and Node installs keep a fixed path, `node` itself.
 * @param {string} node absolute Node binary
 * @param {string[]} args
 * @param {{ platform?: NodeJS.Platform, strict?: boolean, oneLine?: boolean }} [options]
 */
export function nodeFinderArgv(node, args, { platform = process.platform, strict = false, oneLine = false } = {}) {
  if (platform === "win32") return { command: node, args: [...args] };
  const script = !strict ? NODE_FINDER_SCRIPT : oneLine ? NODE_FINDER_STRICT_ONE_LINE_SCRIPT : NODE_FINDER_STRICT_SCRIPT;
  return { command: NODE_FINDER_SHELL, args: ["-c", script, node, ...args] };
}

/** The last segment of a path written on any platform. */
const baseName = (file) => String(file).split(/[\\/]/).pop() ?? "";

/**
 * The Node and its arguments when `{ command, args }` is a finder command
 * Nexus wrote (any version of the script), else null.
 * @param {string} command
 * @param {string[]} args
 * @returns {{ node: string, args: string[] } | null}
 */
export function parseNodeFinderArgv(command, args) {
  if (baseName(command) !== "sh" || !Array.isArray(args) || args.length < 3) return null;
  if (args[0] !== "-c" || typeof args[1] !== "string") return null;
  if (!args[1].startsWith(NODE_FINDER_MARKER) && !args[1].startsWith(NODE_FINDER_ONE_LINE_MARKER)) return null;
  if (typeof args[2] !== "string" || !args[2]) return null;
  return { node: args[2], args: args.slice(3) };
}

/** @param {string} file */
function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the finder would find any Node to run, judged by file checks only
 * (no Node is started, so the version gate isn't applied). For status lines.
 * @param {string} node the recorded Node
 * @param {{ env?: NodeJS.ProcessEnv, isExecutable?: (file: string) => boolean, listDir?: (dir: string) => string[] }} [options]
 */
export function nodeFinderHasNode(node, {
  env = process.env,
  isExecutable = executable,
  listDir = (dir) => readdirSync(dir),
} = {}) {
  if (node && isExecutable(node)) return true;
  const home = env.HOME ?? "";
  const candidates = [];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "node"));
  }
  const nvmDir = env.NVM_DIR || (home ? path.join(home, ".nvm") : "");
  if (nvmDir) {
    try {
      for (const version of listDir(path.join(nvmDir, "versions/node"))) {
        candidates.push(path.join(nvmDir, "versions/node", version, "bin/node"));
      }
    } catch {
      /* no nvm */
    }
  }
  if (home) {
    candidates.push(
      path.join(home, ".volta/bin/node"),
      path.join(home, ".local/share/fnm/aliases/default/bin/node"),
      path.join(home, "Library/Application Support/fnm/aliases/default/bin/node"),
      path.join(home, ".local/share/mise/shims/node"),
      path.join(home, ".asdf/shims/node"),
    );
  }
  candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
  return candidates.some((file) => isExecutable(file));
}

/**
 * {@link nodeFinderHasNode} for NODE_FINDER_STRICT_SCRIPT: `args` are the
 * export's own arguments (script first), whose `--home` names the per-user
 * places, as in the script.
 * @param {string} node the recorded Node
 * @param {{ args?: string[], isExecutable?: (file: string) => boolean, listDir?: (dir: string) => string[] }} [options]
 */
export function nodeFinderStrictHasNode(node, {
  args = [],
  isExecutable = executable,
  listDir = (dir) => readdirSync(dir),
} = {}) {
  if (node && isExecutable(node)) return true;
  const home = args[1] === "--home" && String(args[2] ?? "").startsWith("/") ? args[2] : "";
  const candidates = [];
  if (home) {
    const nvm = path.posix.join(home, ".nvm/versions/node");
    try {
      for (const version of listDir(nvm)) candidates.push(path.posix.join(nvm, version, "bin/node"));
    } catch {
      /* no nvm */
    }
    candidates.push(
      path.posix.join(home, ".local/share/fnm/aliases/default/bin/node"),
      path.posix.join(home, "Library/Application Support/fnm/aliases/default/bin/node"),
    );
  }
  candidates.push(...SYSTEM_FALLBACKS);
  return candidates.some((file) => isExecutable(file));
}
