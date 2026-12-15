import { chmod, mkdtemp, readFile, realpath, writeFile, mkdir } from "node:fs/promises";
import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse } from "smol-toml";
import { fireworksInferenceUrl } from "../../../lib/fireworks/residency.mjs";
import {
  CODEX_FIREWORKS_BASE_URL,
  CODEX_PROVIDER_TABLE,
  codexAuthKeyMode,
  codexConfigPath,
  codexDataDir,
  codexStoredAuthRef,
  disableCodexFireworks,
  enableCodexFireworks,
  fireconnectManagedVariant,
  refreshCodexGatewayKey,
  removeCodexSavedProviderKeys,
} from "../../../lib/harnesses/codex/core.mjs";
import {
  CODEX_KEY_EXPORT_MIN_VERSION,
  codexKeyExportBlocker,
  codexKeyExportHome,
  codexKeyExportProblem,
  codexKeyBackInConfigNote,
  codexKeyInConfigNote,
  codexNexusKeyExport,
  codexUsesKeyExport,
  keyExportEntryArgs,
} from "../../../lib/harnesses/codex/key-export.mjs";
import {
  NODE_FINDER_MARKER,
  NODE_FINDER_SCRIPT,
  NODE_FINDER_SHELL,
  nodeFinderArgv,
  nodeFinderHasNode,
} from "../../../lib/system/node-finder.mjs";
import {
  gatewayKeyExportStatus,
  installedCodexVersions,
  planCodexKeyExport,
  runCodexKeyExport,
  withoutShellKeyStoreEnv,
} from "../../../lib/harnesses/codex/key-export-plan.mjs";
import {
  CODEX_KEY_EXPORT_MOVED_NOTE,
  CODEX_KEY_BACK_IN_CONFIG_NOTE,
  CODEX_KEY_EXPORT_MOVED_NOTE as MOVED_NOTE,
  CODEX_KEY_EXPORT_NOTE,
  CODEX_KEY_EXPORT_OLD_CODEX_NOTE,
  CODEX_KEY_EXPORT_ROLLBACK_NOTE,
  codexKeyExportReonReason,
  reapplyCodexOnUpgrade,
} from "../../../lib/harnesses/codex/upgrade-reon.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { configuredCodexUltrafastServer } from "../../../lib/harnesses/codex/ultrafast-patch.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { parseKeyExportArgs } from "../../../bin/nexus-key-export.mjs";
import { FIREWORKS_API_KEY_KEYCHAIN_REF, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { getHarness } from "../../../lib/harness/registry.mjs";
import { LIVE_KEY } from "../../../lib/keys/key-current.mjs";
import { installedCodexDesktopVersions, installedCodexVersion, codexDesktopApps } from "../../../lib/harnesses/codex/stock-models.mjs";
import { codexUltrafastInstall } from "../../../lib/harnesses/codex/ultrafast.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runFireconnect, seedKeychainConfig, TEST_SECRET_STORE_ENV, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

delete process.env.DSH_HOME;

const KEY = "fw_test_key_12345";
const EXPORT = Object.freeze({
  command: "/usr/local/bin/node",
  args: ["/opt/nexus/bin/nexus-key-export.mjs", "--home", "/home/example", "key", "export", "--stored-only"],
});
const providerTable = (raw) => parseToml(raw).tables[CODEX_PROVIDER_TABLE];
const run = (command, args, env) => new Promise((resolve) => {
  execFile(command, args, { env }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
});

describe("Codex key export: config shape", () => {
  it("recognizes only Nexus's own key export with the Fireworks key header", () => {
    const table = (gateway) => ({ requires_openai_auth: true, gateway_oauth: gateway });
    const delivery = { kind: "header", name: "x-fireworks-api-key", scheme: "Bearer" };
    assert.deepEqual(codexNexusKeyExport(table({ credential_export: EXPORT, delivery })), EXPORT);
    assert.deepEqual(
      codexNexusKeyExport(table({ credential_export: EXPORT, delivery: { ...delivery, name: "X-Fireworks-Api-Key" } })),
      EXPORT,
      "header names are case-insensitive",
    );
    assert.equal(codexNexusKeyExport(table({ credential_export: { command: "/usr/bin/mytoken", args: [] }, delivery })), null, "a user's own command");
    assert.equal(codexNexusKeyExport(table({ credential_export: EXPORT, delivery: { kind: "cookie", name: "x" } })), null);
    assert.equal(codexNexusKeyExport(table({ credential_export: EXPORT })), null, "no delivery: Codex would send Authorization");
    assert.equal(codexNexusKeyExport(table(undefined)), null);
    assert.equal(codexNexusKeyExport(undefined), null);
    const wrapper = { command: "/usr/local/bin/my-wrapper", args: ["--vault", "team", "key", "export", "--stored-only"] };
    assert.equal(codexNexusKeyExport(table({ credential_export: wrapper, delivery })), null, "a user's helper ending in the same words");
    const customExecMatchingArgs = { command: "/usr/local/bin/my-helper", args: [...EXPORT.args] };
    assert.equal(codexNexusKeyExport(table({ credential_export: customExecMatchingArgs, delivery })), null, "a custom executable with matching args is not Nexus's");
    const customWinExec = { command: "C:\\tools\\helper.exe", args: ["C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\example", "key", "export", "--stored-only"] };
    assert.equal(codexNexusKeyExport(table({ credential_export: customWinExec, delivery })), null, "a non-node Windows executable is not Nexus's");
    const finderCustomNode = nodeFinderArgv("/usr/local/bin/my-helper", EXPORT.args, { platform: "linux" });
    assert.equal(codexNexusKeyExport(table({ credential_export: finderCustomNode, delivery })), null, "node-finder wrapping a non-node executable is not Nexus's");
    const noHome = { command: "node", args: ["/opt/nexus/bin/nexus-key-export.mjs", "key", "export", "--stored-only"] };
    assert.deepEqual(codexNexusKeyExport(table({ credential_export: noHome, delivery })), noHome);
    const windows = { command: "C:\\node\\node.exe", args: ["C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\example", "key", "export", "--stored-only"] };
    assert.deepEqual(codexNexusKeyExport(table({ credential_export: windows, delivery })), windows);
    const windowsUpper = { ...windows, command: "C:\\node\\NODE.EXE" };
    assert.deepEqual(codexNexusKeyExport(table({ credential_export: windowsUpper, delivery })), windowsUpper);
    const extra = { ...EXPORT, args: [EXPORT.args[0], "--profile", "x", ...EXPORT.args.slice(1)] };
    assert.equal(codexNexusKeyExport(table({ credential_export: extra, delivery })), null, "only the shape Nexus writes");
    assert.equal(codexKeyExportHome(table({ credential_export: EXPORT, delivery })), "/home/example");
    assert.equal(codexKeyExportHome(table({ credential_export: windows, delivery })), "C:\\Users\\example");
    assert.equal(codexKeyExportHome(table({ credential_export: noHome, delivery })), "");
    assert.equal(codexKeyExportHome(table({ credential_export: wrapper, delivery })), "");
    assert.equal(codexKeyExportHome(undefined), "");
    const finderWrapped = nodeFinderArgv("/usr/local/bin/node", [
      "/opt/nexus/bin/nexus-key-export.mjs", "--home", "/home/finder", "key", "export", "--stored-only",
    ], { platform: "linux" });
    assert.equal(codexKeyExportHome(table({ credential_export: finderWrapped, delivery })), "/home/finder");
    const trailingSpace = {
      command: "/usr/local/bin/node",
      args: ["/opt/nexus/bin/nexus-key-export.mjs", "--home", "/home/example ", "key", "export", "--stored-only"],
    };
    assert.equal(codexKeyExportHome(table({ credential_export: trailingSpace, delivery })), "/home/example ");
    const finderTrailingSpace = nodeFinderArgv("/usr/local/bin/node", [
      "/opt/nexus/bin/nexus-key-export.mjs", "--home", "/home/finder ", "key", "export", "--stored-only",
    ], { platform: "linux" });
    assert.equal(codexKeyExportHome(table({ credential_export: finderTrailingSpace, delivery })), "/home/finder ");
  });

  it("recognizes nodejs and versioned Node binaries across direct, node-finder, and planCodexKeyExport", async () => {
    const delivery = { kind: "header", name: "x-fireworks-api-key", scheme: "Bearer" };
    const table = (credential_export) => ({
      requires_openai_auth: true,
      gateway_oauth: { credential_export, delivery },
    });

    const resolvedExampleHome = path.resolve("/home/example");
    const acceptedCommands = [
      { cmd: { command: "/usr/bin/nodejs", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "nodejs", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "/usr/local/bin/node22", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "/usr/local/bin/node-v22.14.0", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "/usr/bin/nodejs22", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "C:\\Program Files\\nodejs\\nodejs.exe", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "C:\\Program Files\\nodejs\\NODEJS.EXE", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: { command: "C:\\tools\\node22.exe", args: [...EXPORT.args] }, home: "/home/example" },
      { cmd: keyExportArgv("/home/example", { execPath: "/usr/bin/nodejs", platform: "linux" }), home: resolvedExampleHome },
      { cmd: keyExportArgv("/home/example", { execPath: "/usr/local/bin/node-v22.14.0", platform: "linux" }), home: resolvedExampleHome },
      { cmd: keyExportArgv("/home/example", { execPath: "C:\\Program Files\\nodejs\\nodejs.exe", platform: "win32" }), home: resolvedExampleHome },
    ];
    for (const { cmd, home: expectedHome } of acceptedCommands) {
      assert.deepEqual(codexNexusKeyExport(table(cmd)), cmd, cmd.command);
      assert.equal(codexUsesKeyExport(table(cmd)), true, cmd.command);
      assert.equal(codexKeyExportHome(table(cmd)), expectedHome, cmd.command);
    }

    const rejectedBins = [
      "/usr/local/bin/node-helper",
      "/usr/local/bin/nodejs-wrapper",
      "/usr/local/bin/node.sh",
      "C:\\tools\\node.cmd",
      "C:\\tools\\node.bat",
      "/usr/local/bin/nodemon",
      "/usr/local/bin/my-node",
      "/bin/sh",
      "/usr/bin/python3",
      "/usr/bin/node-v",
      "/usr/bin/node22.",
    ];
    for (const bin of rejectedBins) {
      const direct = { command: bin, args: [...EXPORT.args] };
      const wrapped = nodeFinderArgv(bin, EXPORT.args, { platform: "linux" });
      assert.equal(codexNexusKeyExport(table(direct)), null, `direct ${bin}`);
      assert.equal(codexUsesKeyExport(table(direct)), false, `direct ${bin}`);
      assert.equal(codexNexusKeyExport(table(wrapped)), null, `finder ${bin}`);
      assert.equal(codexUsesKeyExport(table(wrapped)), false, `finder ${bin}`);
    }

    const nodejsArgv = keyExportArgv("/home/example", { execPath: "/usr/bin/nodejs", platform: "linux" });
    const planned = await planCodexKeyExport({
      home: "/home/example",
      effectiveKey: KEY,
      baseUrl: "https://api.fireworks.ai/inference/v1",
      env: {},
      versions: async () => ({ cli: "0.172.0", app: "", appInstalled: false }),
      argv: () => nodejsArgv,
      runExport: async () => KEY,
      gatewayStatus: async () => "accepted",
    });
    assert.deepEqual(planned, { keyExport: nodejsArgv, blocker: "" });
    assert.deepEqual(codexNexusKeyExport(table(planned.keyExport)), nodejsArgv);
    assert.equal(codexUsesKeyExport(table(planned.keyExport)), true);

    let ranUnrecognized = false;
    let probedUnrecognized = false;
    const unsupported = await planCodexKeyExport({
      home: "/home/example",
      effectiveKey: KEY,
      baseUrl: "https://api.fireworks.ai/inference/v1",
      env: {},
      versions: async () => ({ cli: "0.172.0", app: "", appInstalled: false }),
      argv: () => keyExportArgv("/home/example", { execPath: "/opt/custom/my-runtime", platform: "linux" }),
      runExport: async () => { ranUnrecognized = true; return KEY; },
      gatewayStatus: async () => { probedUnrecognized = true; return "accepted"; },
    });
    assert.deepEqual(unsupported, { keyExport: null, blocker: "unsupported" });
    assert.equal(ranUnrecognized, false);
    assert.equal(probedUnrecognized, false);
  });

  it("goes keyless only when every installed Codex is new enough", () => {
    const env = {};
    assert.equal(codexKeyExportBlocker({ cli: CODEX_KEY_EXPORT_MIN_VERSION, env }), "");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", app: "0.170.1", appInstalled: true, env }), "");
    assert.equal(codexKeyExportBlocker({ cli: "0.168.1", env }), "old");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", app: "0.168.0", appInstalled: true, env }), "old", "the ChatGPT app reads the same config");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", app: "", appInstalled: true, env }), "unknown");
    assert.equal(codexKeyExportBlocker({ app: "0.172.0", appInstalled: true, env }), "", "app only");
    assert.equal(codexKeyExportBlocker({ cliInstalled: true, app: "0.172.0", appInstalled: true, env }), "unknown", "an unreadable command");
    assert.equal(codexKeyExportBlocker({ env }), "unknown", "no Codex found");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", otherApps: ["0.170.0"], env }), "");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", otherApps: ["0.168.0"], env }), "old", "the standalone Codex app reads the same config");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", otherApps: [""], env }), "unknown", "an app whose version can't be read");
    assert.equal(codexKeyExportBlocker({ cli: "0.168.0", otherApps: [""], env }), "old", "an unreadable app never masks a known old one");
    assert.equal(codexKeyExportBlocker({ cli: "0.172.0", env: { NEXUS_CODEX_KEY_EXPORT: "0" } }), "disabled");
    assert.equal(codexKeyInConfigNote("disabled"), "", "an explicit opt-out prints nothing");
    assert.match(codexKeyInConfigNote("old"), /Update Codex/);
  });

  it("plans the export only when the command Codex will run prints the same key", async () => {
    const versions = async () => ({ cli: "0.172.0", app: "", appInstalled: false });
    const argv = () => EXPORT;
    const gatewayStatus = async () => "accepted";
    const ran = [];
    const runExport = async (keyExport) => {
      ran.push(keyExport);
      return KEY;
    };
    const plan = (overrides) => planCodexKeyExport({ home: "/home/example", effectiveKey: KEY, baseUrl: "https://api.fireworks.ai/inference/v1", env: {}, versions, argv, runExport, gatewayStatus, ...overrides });
    assert.deepEqual(await plan(), { keyExport: EXPORT, blocker: "" });
    assert.deepEqual(ran, [EXPORT], "runs the exact argv it writes");
    assert.deepEqual(await plan({ gatewayStatus: async () => "rejected" }), { keyExport: null, blocker: "gateway" }, "a gateway that refuses it keeps the key in config");
    assert.deepEqual(await plan({ gatewayStatus: async () => "unknown" }), { keyExport: null, blocker: "gateway" }, "offline: no move");
    assert.deepEqual(await plan({ gatewayStatus: async () => { throw new Error("boom"); } }), { keyExport: null, blocker: "gateway" });
    assert.deepEqual(await plan({ keyless: true, gatewayStatus: async () => "unknown" }), { keyExport: EXPORT, blocker: "" }, "offline: an existing export stays");
    assert.deepEqual(await plan({ keyless: true, gatewayStatus: async () => { throw new Error("boom"); } }), { keyExport: EXPORT, blocker: "" });
    assert.deepEqual(await plan({ keyless: true, gatewayStatus: async () => "rejected" }), { keyExport: null, blocker: "gateway" }, "a definite refusal reverts");
    let probed = false;
    await plan({ versions: async () => ({ cli: "0.160.0" }), gatewayStatus: async () => { probed = true; return "accepted"; } });
    assert.equal(probed, false, "no network call when Codex can't use it anyway");
    assert.equal(codexKeyInConfigNote("gateway"), "", "no note: the config is what it always was");
    assert.deepEqual(await plan({ runExport: async () => "fw_other_key_99999" }), { keyExport: null, blocker: "unstored" });
    assert.deepEqual(await plan({ runExport: async () => "" }), { keyExport: null, blocker: "unstored" }, "a key store that answers only at a terminal");
    assert.deepEqual(await plan({ runExport: async () => { throw new Error("locked"); } }), { keyExport: null, blocker: "unstored" });
    assert.deepEqual(await plan({ effectiveKey: "" }), { keyExport: null, blocker: "unstored" });
    assert.deepEqual(await plan({ versions: async () => ({ cli: "0.160.0" }) }), { keyExport: null, blocker: "old" });
    assert.deepEqual(await plan({ env: { NEXUS_CODEX_KEY_EXPORT: "0" } }), { keyExport: null, blocker: "disabled" });
    assert.deepEqual(await plan({ defaultConfig: false }), { keyExport: null, blocker: "custom" }, "a --config-path copy keeps its key");
  });

  it("checks the export without key store settings only this shell has", async () => {
    const shellEnv = { PATH: "/usr/bin", KEYRING_FILE_MASTER_KEY: "a".repeat(64), NEXUS_KEY_STORAGE: "file" };
    assert.deepEqual(withoutShellKeyStoreEnv(shellEnv), { PATH: "/usr/bin" });
    assert.deepEqual(
      withoutShellKeyStoreEnv({ PATH: "/usr/bin", TS_KEYRING_BACKEND: "file", XDG_DATA_HOME: "/x", XDG_CONFIG_HOME: "/y", FIRECONNECT_SECRET_BACKEND: "file" }),
      { PATH: "/usr/bin" },
      "the keyring library's selector and the file store's location too",
    );
    const seen = [];
    const runExport = async (_keyExport, { env }) => {
      seen.push(env);
      return env.KEYRING_FILE_MASTER_KEY ? KEY : "";
    };
    // The export drops shell-only settings itself, so the planner reads the
    // key directly, with and without them.
    const reads = [];
    const shellStore = async (_home, env) => {
      reads.push(Boolean(env.KEYRING_FILE_MASTER_KEY));
      return env.KEYRING_FILE_MASTER_KEY ? KEY : "";
    };
    const plan = (env, readStoredWith = shellStore) => planCodexKeyExport({
      home: "/home/example", effectiveKey: KEY, baseUrl: "https://api.fireworks.ai/inference/v1", env,
      versions: async () => ({ cli: "0.172.0" }), argv: () => EXPORT, runExport, gatewayStatus: async () => "accepted",
      readStoredWith,
    });
    assert.deepEqual(await plan(shellEnv), { keyExport: null, blocker: "shellenv" });
    assert.equal(seen[0].KEYRING_FILE_MASTER_KEY, undefined, "first run as Codex started outside the shell would");
    assert.deepEqual(reads, [true, false], "the key opens with the shell's settings, and not without");
    assert.match(codexKeyInConfigNote("shellenv"), /KEYRING_FILE_MASTER_KEY/);
    seen.length = 0;
    reads.length = 0;
    assert.deepEqual(await plan({ PATH: "/usr/bin" }), { keyExport: null, blocker: "unstored" });
    assert.equal(seen.length, 1, "no second run without shell-only settings");
    assert.deepEqual(reads, [], "nothing read without a shell-only setting");
    // A common XDG setting with nothing stored is unstored, not shellenv.
    assert.deepEqual(await plan({ PATH: "/usr/bin", XDG_CONFIG_HOME: "/x" }, async () => ""), { keyExport: null, blocker: "unstored" });
  });

  it("counts every desktop app that shares Codex's config", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "fc-codex-apps-")));
    const home = path.join(root, "home");
    const bundled = path.join(root, "Applications", "Codex.app", "Contents", "Resources", "codex-cli", "bin", "codex");
    await mkdir(path.dirname(bundled), { recursive: true, mode: 0o755 });
    await writeFile(bundled, "#!/bin/sh\n", { mode: 0o755 });
    await mkdir(path.join(home, "Applications", "Codex.app"), { recursive: true, mode: 0o755 });
    const personalChatgpt = path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
    await mkdir(path.dirname(personalChatgpt), { recursive: true, mode: 0o755 });
    await writeFile(personalChatgpt, "#!/bin/sh\n", { mode: 0o755 });
    assert.deepEqual(
      codexDesktopApps(home, { platform: "darwin", root }),
      process.platform === "win32" ? ["", "", ""] : [bundled, "", ""],
      "every copy counts; a per-user bundle is unreadable even when its binary exists",
    );
    await mkdir(path.join(home, "AppData", "Local", "Packages", "OpenAI.Codex_abc123"), { recursive: true });
    const installed = path.join(home, "AppData", "Local", "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(installed, "");
    assert.deepEqual(codexDesktopApps(home, { platform: "win32", root, env: {} }), ["", ""]);
    await mkdir(path.join(home, "AppImages"), { recursive: true });
    await writeFile(path.join(home, "AppImages", "Codex-1.0.AppImage"), "");
    assert.deepEqual(codexDesktopApps(home, { platform: "linux", root, env: { PATH: "" } }), [""]);
    const bin = path.join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "chatgpt"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.deepEqual(
      codexDesktopApps(path.join(root, "nobody"), { platform: "linux", root: path.join(root, "none"), env: { PATH: bin } }),
      [""],
      "a `chatgpt` command counts, unreadable (it is never run)",
    );
    assert.deepEqual(codexDesktopApps(path.join(root, "nobody"), { platform: "linux", root: path.join(root, "none"), env: { PATH: "" } }), []);
    assert.deepEqual(codexDesktopApps("", { platform: "linux", root, env: { PATH: bin } }), []);
    const localAppData = path.join(home, "AppData", "Local");
    const windows = { platform: "win32", root, env: {
      LOCALAPPDATA: process.platform === "win32" ? localAppData : `/${localAppData}`,
    } };
    assert.deepEqual(codexDesktopApps(path.join(root, "nobody"), windows), ["", ""]);
    assert.deepEqual(codexDesktopApps("", windows), []);
    assert.deepEqual(codexDesktopApps("", { platform: "darwin", root }),
      process.platform === "win32" ? [""] : [bundled]);
    const versions = await installedCodexVersions(home, {
      env: {},
      cliVersion: async () => "0.172.0",
      cliCommand: () => "",
      desktopVersions: async () => ["0.168.0", ""],
    });
    assert.deepEqual(versions.otherApps, ["0.168.0", ""]);
    assert.equal(codexKeyExportBlocker({ ...versions, env: {} }), "old", "the known old app decides");
  });

  it("reads trusted desktop versions in an isolated home and reports untrusted versions as unknown", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-export-desktop-version-", async (fixture) => {
      const root = await realpath(fixture);
      t.mock.method(os, "userInfo", () => ({ homedir: root }));
      const previousKey = process.env.FIREWORKS_API_KEY;
      process.env.FIREWORKS_API_KEY = KEY;
      t.after(() => {
        if (previousKey === undefined) delete process.env.FIREWORKS_API_KEY;
        else process.env.FIREWORKS_API_KEY = previousKey;
      });
      const bin = path.join(root, "Applications", "Codex.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, [
        "#!/bin/sh",
        '[ "$1" = "--version" ] && [ "$HOME" = "$CODEX_HOME" ] && [ "$(cd "$HOME" && pwd -P)" = "$(pwd -P)" ] || exit 1',
        '[ ! -e "$HOME/auth.json" ] && [ -z "$FIREWORKS_API_KEY" ] || exit 1',
        'printf "codex-cli 0.172.0\\n"',
      ].join("\n"), { mode: 0o755 });
      await writeFile(path.join(root, "auth.json"), "example-auth");
      const options = { root, platform: "darwin" };
      assert.deepEqual(await installedCodexDesktopVersions(options), ["0.172.0"]);
      await chmod(bin, 0o775);
      assert.deepEqual(await installedCodexDesktopVersions(options), [""]);
      await chmod(bin, 0o755);
      await chmod(path.join(root, "Applications"), 0o775);
      assert.deepEqual(await installedCodexDesktopVersions(options), [""]);
    });
  });

  it("probes the gateway the way Codex sends an exported key, and makes no request it shouldn't", async () => {
    const env = {};
    const seen = [];
    const answer = (status) => async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { ok: status >= 200 && status < 300, status, body: null };
    };
    const base = "https://api.fireworks.ai/inference/v1/";
    assert.equal(await gatewayKeyExportStatus({ baseUrl: base, key: KEY, env, fetchFn: answer(200) }), "accepted");
    assert.deepEqual(seen, [{ url: "https://api.fireworks.ai/inference/v1/models", headers: { "x-fireworks-api-key": `Bearer ${KEY}` } }]);
    seen.length = 0;
    assert.equal(await gatewayKeyExportStatus({ baseUrl: "http://127.0.0.1:1/v1", key: KEY, env, fetchFn: answer(200) }), "unknown", "never sends the key over plain http");
    assert.equal(await gatewayKeyExportStatus({ baseUrl: "https://gateway.example.com/inference/v1", key: KEY, env, fetchFn: answer(200) }), "unknown", "only a Fireworks inference URL gets the key");
    assert.equal(await gatewayKeyExportStatus({ baseUrl: "http://api.fireworks.ai/inference/v1", key: KEY, env, fetchFn: answer(200) }), "unknown");
    assert.equal(await gatewayKeyExportStatus({ baseUrl: base, key: "", env, fetchFn: answer(200) }), "unknown");
    assert.equal(await gatewayKeyExportStatus({ baseUrl: base, key: KEY, env: { NEXUS_TEST: "1" }, fetchFn: answer(200) }), "unknown", "tests make no request");
    assert.equal(seen.length, 0, "no request to another host, over http, without a key, or under NEXUS_TEST");
    assert.equal(await gatewayKeyExportStatus({ baseUrl: "https://us.api.fireworks.ai/inference/v1", key: KEY, env, fetchFn: answer(200) }), "accepted", "a regional Fireworks URL is fine");
    seen.length = 0;
    let redirect = "";
    const redirected = async (_url, init) => {
      redirect = init.redirect;
      return { ok: false, status: 307, body: null };
    };
    assert.equal(await gatewayKeyExportStatus({ baseUrl: base, key: KEY, env, fetchFn: redirected }), "unknown");
    assert.equal(redirect, "manual", "the key never follows a redirect to another origin");
  });

  it("calls the gateway's refusal definite only when it takes the bare key but not the exported form", async () => {
    const env = {};
    const base = "https://api.fireworks.ai/inference/v1";
    const byHeader = (exported, bare) => async (_url, init) => {
      const status = init.headers["x-fireworks-api-key"].startsWith("Bearer ") ? exported : bare;
      return { ok: status >= 200 && status < 300, status, body: null };
    };
    const status = (fetchFn) => gatewayKeyExportStatus({ baseUrl: base, key: KEY, env, fetchFn });
    assert.equal(await status(byHeader(200, 200)), "accepted");
    assert.equal(await status(byHeader(401, 200)), "rejected", "a gateway that reads the header verbatim");
    assert.equal(await status(byHeader(403, 200)), "rejected");
    assert.equal(await status(byHeader(401, 401)), "unknown", "a revoked key is not the gateway's format");
    assert.equal(await status(byHeader(503, 200)), "unknown");
    assert.equal(await status(byHeader(429, 200)), "unknown");
    assert.equal(await status(async () => { throw new Error("offline"); }), "unknown");
    let calls = 0;
    const bareTimesOut = async (_url, init) => {
      calls += 1;
      if (init.headers["x-fireworks-api-key"].startsWith("Bearer ")) return { ok: false, status: 401, body: null };
      throw new DOMException("timed out", "TimeoutError");
    };
    assert.equal(await status(bareTimesOut), "unknown");
    assert.equal(calls, 2);
    const testEnv = (value) => gatewayKeyExportStatus({ baseUrl: base, key: KEY, env: { NEXUS_TEST: "1", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: value } });
    assert.equal(await testEnv("1"), "accepted");
    assert.equal(await testEnv("0"), "rejected");
    assert.equal(await testEnv(undefined), "unknown");
  });

  it("runs the export command like Codex: separate process, no TTY, bounded", async () => {
    const node = process.execPath;
    const script = (body) => ({ command: node, args: ["-e", body] });
    assert.equal(await runCodexKeyExport(script(`process.stdout.write("  ${KEY}\\n")`)), KEY);
    assert.equal(
      await runCodexKeyExport(script(`process.stdout.write(process.stdin.isTTY ? "tty" : "${KEY}")`)),
      KEY,
      "stdin is not a terminal, as under Codex",
    );
    assert.equal(await runCodexKeyExport(script(`process.stdout.write("${KEY}"); process.exit(1)`)), "", "a failing command");
    assert.equal(await runCodexKeyExport(script("setInterval(() => {}, 1000)"), { timeoutMs: 200 }), "", "a hung command");
    assert.equal(await runCodexKeyExport(script('process.stdout.write("x".repeat(100000))'), { maxBytes: 1024 }), "", "too much output");
    assert.equal(await runCodexKeyExport({ command: path.join(os.tmpdir(), "nexus-no-such-command"), args: [] }), "", "a missing command");
  });

  it("builds an argv with no shell quoting, home included, on the lean entry point", () => {
    const { command, args } = keyExportArgv("/home/with space/o'neil", { execPath: "/usr/local/bin/node", platform: "win32" });
    assert.equal(command, "/usr/local/bin/node", "Windows runs Node itself");
    assert.match(args[0], /[/\\]bin[/\\]nexus-key-export\.mjs$/);
    assert.deepEqual(args.slice(1), ["--home", "/home/with space/o'neil", "key", "export", "--stored-only"]);
    const entry = keyExportEntryArgs(...Object.values(keyExportArgv("relative/home", { platform: "linux" })));
    assert.equal(entry[2], path.resolve("relative/home"), "Codex may start in any folder");
  });

  it("elsewhere runs that Node through the node finder, with every value a positional argument", () => {
    const { command, args } = keyExportArgv("/home/with space/o'neil", { execPath: "/usr/local/bin/node", platform: "darwin" });
    assert.equal(command, NODE_FINDER_SHELL);
    assert.equal(args[0], "-c");
    assert.equal(args[1], NODE_FINDER_SCRIPT, "fixed script text: no path is spliced into it");
    assert.equal(args[2], "/usr/local/bin/node", "the recorded Node is $0");
    assert.match(args[3], /[/\\]bin[/\\]nexus-key-export\.mjs$/);
    assert.deepEqual(args.slice(4), ["--home", "/home/with space/o'neil", "key", "export", "--stored-only"]);
    assert.deepEqual(keyExportEntryArgs(command, args), args.slice(3));
    assert.deepEqual(keyExportEntryArgs(EXPORT.command, EXPORT.args), EXPORT.args, "the direct form is its own entry argv");
  });

  it("recognizes both forms as Nexus's, and no other sh -c command", () => {
    const table = (keyExport) => ({
      gateway_oauth: { credential_export: keyExport, delivery: { kind: "header", name: "x-fireworks-api-key", scheme: "Bearer" } },
    });
    const finder = keyExportArgv("/home/example", { execPath: "/usr/local/bin/node", platform: "linux" });
    assert.deepEqual(codexNexusKeyExport(table(finder)), finder);
    assert.deepEqual(codexNexusKeyExport(table(EXPORT)), EXPORT, "configs written before the finder still count");
    const older = { ...finder, args: ["-c", `${NODE_FINDER_MARKER} (an older script)\nexec "$0" "$@"`, ...finder.args.slice(2)] };
    assert.ok(codexNexusKeyExport(table(older)), "any version of the script, so an upgrade can re-point it");
    const foreign = { ...finder, args: ["-c", "exec \"$0\" \"$@\"", ...finder.args.slice(2)] };
    assert.equal(codexNexusKeyExport(table(foreign)), null, "a user's own sh -c is theirs");
    assert.equal(codexNexusKeyExport(table({ ...finder, command: "/bin/bash" })), null);
    assert.equal(codexNexusKeyExport(table({ ...finder, args: finder.args.slice(0, 2) })), null, "no Node: not Nexus's");
  });

  it("the node finder runs the recorded Node, falls back to another when it is gone, and fails cleanly with none", { skip: process.platform === "win32" }, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fc-node-finder-"));
    const realNode = process.execPath;
    const probe = ["-e", "process.stdout.write('ran:' + process.argv.slice(1).join(','))", "a b", "c"];
    const env = { HOME: dir, PATH: "/usr/bin:/bin" };
    const recorded = nodeFinderArgv(realNode, probe, { platform: "linux" });
    const fast = await run(recorded.command, recorded.args, env);
    assert.equal(fast.code, 0, fast.stderr);
    assert.equal(fast.stdout, "ran:a b,c", "arguments pass through untouched");

    // A Node too old for Nexus (here: a fake that fails the version check and
    // prints) is skipped silently: stdout carries only the chosen Node's output.
    const fakeDir = path.join(dir, "fake-bin");
    await mkdir(fakeDir);
    await writeFile(path.join(fakeDir, "node"), "#!/bin/sh\necho fake-node-output\nexit 1\n", { mode: 0o755 });
    const gone = nodeFinderArgv(path.join(dir, "removed/v20.0.0/bin/node"), probe, { platform: "linux" });
    const fallback = await run(gone.command, gone.args, { ...env, PATH: `${fakeDir}:${path.dirname(realNode)}:/usr/bin:/bin` });
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.equal(fallback.stdout, "ran:a b,c");

    // nvm's versions folder is searched even when PATH has no Node (a GUI
    // launch): an empty PATH, and the nvm Node leaves a marker.
    const emptyBin = path.join(dir, "empty-bin");
    await mkdir(emptyBin);
    const nvmBin = path.join(dir, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(nvmBin, { recursive: true });
    const marker = path.join(dir, "nvm-node-ran");
    await writeFile(path.join(nvmBin, "node"), `#!/bin/sh\nprintf x >> ${JSON.stringify(marker)}\nexec ${JSON.stringify(realNode)} "$@"\n`, { mode: 0o755 });
    const viaNvm = await run(gone.command, gone.args, { HOME: dir, PATH: emptyBin });
    assert.equal(viaNvm.code, 0, viaNvm.stderr);
    assert.equal(viaNvm.stdout, "ran:a b,c");
    assert.equal(await readFile(marker, "utf8"), "xx", "nvm's Node passed the version check, then ran the command");

    // No Node anywhere: the same script with its fixed install locations
    // pointed at missing paths, so this runs on hosts that have a system Node.
    const fixed = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
    let isolated = NODE_FINDER_SCRIPT;
    for (const file of fixed) {
      assert.ok(isolated.includes(` ${file}`), `${file} is a fallback`);
      isolated = isolated.replace(` ${file}`, ` ${path.join(dir, "missing", file)}`);
    }
    const none = await run(NODE_FINDER_SHELL, ["-c", isolated, ...gone.args.slice(2)], { HOME: path.join(dir, "empty"), PATH: emptyBin });
    assert.equal(none.code, 127);
    assert.equal(none.stdout, "", "nothing on stdout, where the key would go");
    assert.match(none.stderr, /no Node\.js 22\+ found/);
  });

  it("nodeFinderHasNode checks the recorded Node, PATH, nvm and the fixed locations by file only", () => {
    const has = (files, env, dirs = {}) => nodeFinderHasNode("/gone/node", {
      env,
      isExecutable: (file) => files.includes(file),
      listDir: (dir) => {
        if (dirs[dir]) return dirs[dir];
        throw new Error("ENOENT");
      },
    });
    assert.equal(nodeFinderHasNode("/rec/node", { isExecutable: (file) => file === "/rec/node" }), true);
    assert.equal(has([], { HOME: "/h", PATH: "/a:/b" }), false);
    assert.equal(has(["/b/node"], { HOME: "/h", PATH: "/a:/b" }), true);
    assert.equal(has(["/h/.nvm/versions/node/v24.1.0/bin/node"], { HOME: "/h", PATH: "" }, { "/h/.nvm/versions/node": ["v24.1.0"] }), true);
    assert.equal(has(["/n/versions/node/v22.0.0/bin/node"], { HOME: "/h", NVM_DIR: "/n", PATH: "" }, { "/n/versions/node": ["v22.0.0"] }), true);
    assert.equal(has(["/h/.volta/bin/node"], { HOME: "/h", PATH: "" }), true);
    assert.equal(has(["/usr/local/bin/node"], { PATH: "" }), true);
  });

  it("codexKeyExportProblem names what's gone, by file checks only", () => {
    const finder = keyExportArgv("/home/example", { execPath: "/usr/local/bin/node", platform: "linux" });
    const script = finder.args[3];
    const check = (keyExport, { executables = [], files = [], hasNode = true } = {}) => codexKeyExportProblem(keyExport, {
      isExecutable: (file) => executables.includes(file),
      exists: (file) => files.includes(file),
      hasNode: () => hasNode,
    });
    assert.equal(codexKeyExportProblem(null), "");
    assert.equal(check(finder, { executables: ["/bin/sh"], files: [script] }), "");
    assert.equal(check(finder, { executables: ["/bin/sh"], files: [script], hasNode: false }),
      "Codex can't fetch your Fireworks key from Nexus: no Node.js is installed to run it. Run `nexus codex on` to repair it.");
    assert.match(check(finder, { executables: ["/bin/sh"], files: [] }), /the Nexus script it runs \(.*nexus-key-export\.mjs\) is gone/);
    assert.match(check(finder, { files: [script] }), /\/bin\/sh is missing/);
    assert.equal(check(EXPORT, { executables: [EXPORT.command], files: [EXPORT.args[0]] }), "");
    assert.match(check(EXPORT, { files: [EXPORT.args[0]] }), /the Node it runs \(\/usr\/local\/bin\/node\) is gone/);
  });

  it("the lean entry point accepts only the key export shape", () => {
    assert.equal(parseKeyExportArgs(["--home", "/h", "key", "export", "--stored-only"]), "/h");
    const savedHome = process.env.HOME;
    process.env.HOME = "/home/from-env";
    try {
      assert.equal(parseKeyExportArgs(["key", "export", "--stored-only"]), "/home/from-env");
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
    assert.equal(parseKeyExportArgs(["--home", "/h", "key", "export"]), null, "never the env fallback");
    assert.equal(parseKeyExportArgs(["--home"]), null);
    assert.equal(parseKeyExportArgs(["key", "export", "--openai", "--stored-only"]), null);
  });
});

describe("Codex key export: on, refresh, off", () => {
  it("does not start a login shell for key export or the Ultrafast footer", { skip: process.platform === "win32" }, async (t) => {
    await withTempHomeEnv("codex-no-login-profile-", async (fixture) => {
      const home = await realpath(fixture);
      t.mock.method(os, "userInfo", () => ({ homedir: home, shell: "/bin/sh", username: "example-user" }));
      const env = { HOME: home, PATH: home };
      const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("unexpected subprocess"); });
      syncBuiltinESMExports();
      try {
        const cliVersion = t.mock.fn(async () => "0.172.0");
        assert.deepEqual(await installedCodexVersions(home, { env, cliVersion, cliCommand: () => "", desktopVersions: async () => [] }),
          { cliVersions: ["0.172.0"], otherApps: [] });
        assert.deepEqual(cliVersion.mock.calls[0].arguments, [{ env, command: "" }]);
        assert.equal(await codexUltrafastInstall({ env }), null);
        assert.equal(spawn.mock.callCount(), 0);
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });

  it("keeps the key in config.toml when the detected Codex version is unknown", { skip: process.platform === "win32" }, async (t) => {
    await withTempHomeEnv("codex-key-export-unknown-", async (fixture) => {
      const home = await realpath(fixture);
      t.mock.method(os, "userInfo", () => ({ homedir: home }));
      for (const dir of [".local", "project"]) {
        const bin = path.join(home, dir, "bin");
        await mkdir(bin, { recursive: true, mode: 0o755 });
        await writeFile(path.join(bin, "codex"), [
          "#!/bin/sh",
          'printf "codex-cli 0.172.0\\n"',
        ].join("\n"), { mode: 0o755 });
      }
      const env = { PATH: path.join(home, "project", "bin") };
      const resolverOptions = { platform: "linux", root: home };
      const versions = (dir) => installedCodexVersions(dir, {
        env,
        cliVersion: (options) => installedCodexVersion({ ...options, resolverOptions }),
        desktopVersions: async () => [],
      });
      const runExport = t.mock.fn(async () => KEY);
      assert.equal(await installedCodexVersion({ env, resolverOptions }), "0.172.0", "trusted install is readable");
      assert.deepEqual(await versions(home), { cliVersions: [""], otherApps: [] });
      const { keyExport, blocker } = await planCodexKeyExport({
        home, env, effectiveKey: KEY, baseUrl: "https://example.com", versions, runExport,
      });
      assert.equal(blocker, "unknown");
      assert.equal(keyExport, null);
      assert.equal(runExport.mock.callCount(), 0);

      const configPath = codexConfigPath(home);
      await enableCodexFireworks({ configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto", keyExport });
      const raw = await readFile(configPath, "utf8");
      assert.equal(codexStoredAuthRef(parseToml(raw)), KEY);
      assert.equal(codexNexusKeyExport(providerTable(raw)), null);
    });
  });

  it("writes no key into config.toml, and off restores it byte-for-byte", async () => {
    await withTempHomeEnv("codex-key-export-on", async (home) => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const original = '# mine\nmodel = "gpt-6"\n\n[tui]\nanimations = true\n';
      await writeFile(configPath, original);
      const result = await enableCodexFireworks({
        configPath,
        dataDir: codexDataDir(home),
        apiKey: KEY,
        effectiveApiKey: KEY,
        modelId: "auto",
        keyExport: EXPORT,
      });
      assert.equal(result.apiKeyMode, "keychain");
      const raw = await readFile(configPath, "utf8");
      assert.ok(!raw.includes(KEY), "the key is not in config.toml");
      assert.doesNotThrow(() => parse(raw), "Codex can parse it");
      const table = providerTable(raw);
      assert.equal(table.requires_openai_auth, true, "Codex keeps its own sign-in");
      assert.deepEqual(codexNexusKeyExport(table), EXPORT);
      assert.deepEqual({ ...table.gateway_oauth.delivery }, { kind: "header", name: "x-fireworks-api-key", scheme: "Bearer" });
      assert.ok(!Object.keys(table.http_headers ?? {}).some((name) => name.toLowerCase() === "x-fireworks-api-key"),
        "Codex refuses the delivery header in http_headers too");
      const doc = parseToml(raw);
      assert.equal(fireconnectManagedVariant(doc), "fireworks");
      assert.equal(codexStoredAuthRef(doc), FIREWORKS_API_KEY_KEYCHAIN_REF);
      assert.equal(codexAuthKeyMode(codexStoredAuthRef(doc)), "keychain");

      // A login or rotation has nothing to rewrite: Codex fetches the new key.
      assert.equal(await refreshCodexGatewayKey({ configPath, fireworksKey: "fw_rotated_key_67890" }), false);
      assert.equal(await readFile(configPath, "utf8"), raw);

      await disableCodexFireworks({ configPath, dataDir: codexDataDir(home), wasEnabled: true });
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  it("a key rotation counts Codex as using the new key, with nothing to rewrite", async () => {
    await withTempHomeEnv("codex-key-export-sync-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { codex: { enabled: true, provider: "fireworks" } } });
      const configPath = codexConfigPath(home);
      await enableCodexFireworks({ configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto", keyExport: EXPORT });
      const before = await readFile(configPath, "utf8");
      const { notes, unconfirmed } = await syncBakedKeys(home, "fw_rotated_key_67890");
      assert.deepEqual(unconfirmed.filter(({ label }) => label === "Codex"), []);
      assert.ok(!notes.some((note) => note.includes("Codex")));
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("a key refresh leaves a user's own gateway_oauth alone", async () => {
    await withTempHomeEnv("codex-key-export-user-oauth-", async (home) => {
      const configPath = codexConfigPath(home);
      await enableCodexFireworks({ configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto" });
      const own = 'gateway_oauth = { credential_export = { command = "/usr/local/bin/my-token", args = [] }, '
        + 'delivery = { kind = "header", name = "x-team-token", scheme = "Bearer" } }';
      const raw = await readFile(configPath, "utf8");
      assert.ok(raw.includes("requires_openai_auth = true\n"));
      await writeFile(configPath, raw.replace("requires_openai_auth = true\n", `requires_openai_auth = true\n${own}\n`));
      assert.equal(await refreshCodexGatewayKey({ configPath, fireworksKey: "fw_rotated_key_67890" }), true);
      const after = await readFile(configPath, "utf8");
      assert.ok(after.includes("fw_rotated_key_67890"));
      assert.ok(after.includes(own), "not Nexus's, so not removed");
      assert.doesNotThrow(() => parse(after));
    });
  });

  it("moves a key already in the header out of the config on re-on", async () => {
    await withTempHomeEnv("codex-key-export-reon", async (home) => {
      const configPath = codexConfigPath(home);
      const base = { configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto" };
      await enableCodexFireworks(base);
      assert.ok((await readFile(configPath, "utf8")).includes(KEY), "today's literal mode");
      await enableCodexFireworks({ ...base, keyExport: EXPORT });
      const raw = await readFile(configPath, "utf8");
      assert.ok(!raw.includes(KEY));
      assert.deepEqual(codexNexusKeyExport(providerTable(raw)), EXPORT);
    });
  });

  it("keeps the export when saved provider keys are removed", async () => {
    await withTempHomeEnv("codex-key-export-byok", async (home) => {
      const configPath = codexConfigPath(home);
      await enableCodexFireworks({
        configPath,
        dataDir: codexDataDir(home),
        apiKey: KEY,
        effectiveApiKey: KEY,
        modelId: "auto",
        anthropicKey: "sk-ant-api03-example",
        keyExport: EXPORT,
      });
      assert.equal(await removeCodexSavedProviderKeys({ configPath, headerNames: ["x-anthropic-api-key"] }), true);
      const raw = await readFile(configPath, "utf8");
      assert.ok(!raw.includes("sk-ant-api03-example"));
      assert.deepEqual(codexNexusKeyExport(providerTable(raw)), EXPORT);
      assert.equal(raw.match(/gateway_oauth/g).length, 1, "written once");
      assert.doesNotThrow(() => parse(raw));
    });
  });
});

describe("Codex key export: upgrade", () => {
  const literalTable = { requires_openai_auth: true, http_headers: { "x-fireworks-api-key": KEY } };
  const supportedVersions = async () => ({ cli: "0.172.0" });
  const keyless = (exportCommand) => ({
    requires_openai_auth: true,
    gateway_oauth: { credential_export: exportCommand, delivery: { kind: "header", name: "x-fireworks-api-key", scheme: "Bearer" } },
  });

  it("moves a literal key once Codex supports the export", async () => {
    let probedBase = "";
    const plan = async ({ effectiveKey, baseUrl }) => {
      probedBase = baseUrl;
      return { keyExport: effectiveKey === KEY ? EXPORT : null, blocker: "" };
    };
    const table = { ...literalTable, base_url: "https://us.api.fireworks.ai/inference/v1" };
    assert.equal(await codexKeyExportReonReason(table, "/home/example", { plan, argv: () => EXPORT }), CODEX_KEY_EXPORT_NOTE);
    assert.equal(probedBase, table.base_url, "checks the gateway Codex actually uses");
    const oldGateway = async () => ({ keyExport: null, blocker: "gateway" });
    assert.equal(await codexKeyExportReonReason(literalTable, "/home/example", { plan: oldGateway, argv: () => EXPORT }), "", "a gateway that refuses it: nothing to do");
    const blocked = async () => ({ keyExport: null, blocker: "old" });
    assert.equal(await codexKeyExportReonReason(literalTable, "/home/example", { plan: blocked, argv: () => EXPORT }), "");
  });

  it("re-points an export whose Nexus command moved, and leaves a current one alone", async () => {
    const plan = async () => { throw new Error("not consulted"); };
    const deps = { plan, argv: () => EXPORT, storedKey: async () => KEY, gatewayStatus: async () => "accepted", versions: supportedVersions };
    assert.equal(await codexKeyExportReonReason(keyless(EXPORT), "/home/example", deps), "");
    const moved = { ...EXPORT, args: ["/old/bin/nexus-key-export.mjs", ...EXPORT.args.slice(1)] };
    assert.equal(await codexKeyExportReonReason(keyless(moved), "/home/example", deps), CODEX_KEY_EXPORT_MOVED_NOTE);
  });

  it("moves an export written before the node finder onto it, and re-points a changed recorded Node", async () => {
    const plan = async () => { throw new Error("not consulted"); };
    const finder = keyExportArgv("/home/example", { execPath: "/usr/local/bin/node", platform: "linux" });
    const direct = keyExportArgv("/home/example", { execPath: "/usr/local/bin/node", platform: "win32" });
    const deps = { plan, argv: () => finder, storedKey: async () => KEY, gatewayStatus: async () => "accepted", versions: supportedVersions };
    assert.equal(await codexKeyExportReonReason(keyless(direct), "/home/example", deps), CODEX_KEY_EXPORT_MOVED_NOTE, "direct Node → finder");
    assert.equal(await codexKeyExportReonReason(keyless(finder), "/home/example", deps), "");
    const otherNode = keyExportArgv("/home/example", { execPath: "/home/example/.nvm/versions/node/v22.1.0/bin/node", platform: "linux" });
    assert.equal(await codexKeyExportReonReason(keyless(otherNode), "/home/example", deps), CODEX_KEY_EXPORT_MOVED_NOTE, "the upgrade's Node becomes the recorded one");
  });

  it("an upgrade never puts the key back into config.toml silently", async (t) => {
    const previousVersion = process.env.NEXUS_TEST_CODEX_VERSION;
    process.env.NEXUS_TEST_CODEX_VERSION = "0.172.0";
    t.after(() => {
      if (previousVersion === undefined) delete process.env.NEXUS_TEST_CODEX_VERSION;
      else process.env.NEXUS_TEST_CODEX_VERSION = previousVersion;
    });
    await withTempHomeEnv("codex-key-export-silent-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { codex: { enabled: true, provider: "fireworks" } } });
      const configPath = codexConfigPath(home);
      const base = { configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto" };
      await enableCodexFireworks({ ...base, keyExport: EXPORT }); // an export whose Nexus path moved
      // The re-on can't re-point it (say the export no longer prints the key) and writes the header.
      const notes = await reapplyCodexOnUpgrade(home, { run: async () => { await enableCodexFireworks(base); } });
      assert.deepEqual(notes, [CODEX_KEY_BACK_IN_CONFIG_NOTE], "not the re-point note, and not silent");
      assert.notEqual(MOVED_NOTE, CODEX_KEY_BACK_IN_CONFIG_NOTE);
    });
  });

  it("writes the key back after a Codex downgrade", async () => {
    const plan = async () => { throw new Error("not consulted"); };
    const deps = { plan, argv: () => EXPORT, storedKey: async () => KEY, gatewayStatus: async () => "accepted" };
    assert.equal(await codexKeyExportReonReason(keyless(EXPORT), "/home/example", { ...deps, versions: async () => ({ cli: "0.168.0" }) }), CODEX_KEY_EXPORT_OLD_CODEX_NOTE);
    assert.equal(await codexKeyExportReonReason(keyless(EXPORT), "/home/example", { ...deps, versions: async () => ({ cli: "0.172.0" }) }), "");
    const versions = (home) => installedCodexVersions(home, {
      env: {},
      cliCommand: () => "/example/cli/codex",
      cliVersion: async ({ command }) => command === "/example/cli/codex" ? "0.168.0" : "",
      desktopVersions: async () => [],
    });
    assert.equal(await codexKeyExportReonReason(keyless(EXPORT), "/home/example", { ...deps, versions }), CODEX_KEY_EXPORT_OLD_CODEX_NOTE);
  });

  it("restores literal auth when any detected Codex version is unknown", async () => {
    const reason = (versions) => codexKeyExportReonReason(keyless(EXPORT), "/home/example", {
      argv: () => EXPORT,
      storedKey: async () => KEY,
      gatewayStatus: async () => "accepted",
      versions: async () => versions,
    });
    assert.equal(await reason({}), CODEX_KEY_BACK_IN_CONFIG_NOTE);
    assert.equal(await reason({ cliVersions: ["0.172.0", ""] }), CODEX_KEY_BACK_IN_CONFIG_NOTE);
    assert.equal(await reason({ cliVersions: ["0.172.0"], otherApps: [""] }), CODEX_KEY_BACK_IN_CONFIG_NOTE);
  });

  it("writes the key back only when the gateway definitely refuses an exported key", async () => {
    const table = { ...keyless(EXPORT), base_url: "https://us.api.fireworks.ai/inference/v1" };
    const plan = async () => { throw new Error("not consulted"); };
    const seen = [];
    const reason = (overrides) => codexKeyExportReonReason(table, "/home/example", {
      plan,
      argv: () => EXPORT,
      versions: supportedVersions,
      storedKey: async () => KEY,
      gatewayStatus: async (probe) => {
        seen.push(probe);
        return "rejected";
      },
      ...overrides,
    });
    assert.equal(await reason(), CODEX_KEY_EXPORT_ROLLBACK_NOTE);
    assert.deepEqual(seen, [{ baseUrl: table.base_url, key: KEY }], "probes the gateway Codex uses with the stored key");
    assert.equal(await reason({ gatewayStatus: async () => "unknown" }), "", "offline or unsure keeps the export");
    assert.equal(await reason({ gatewayStatus: async () => "accepted" }), "");
    assert.equal(await reason({ gatewayStatus: async () => { throw new Error("boom"); } }), "");
    assert.equal(await reason({ storedKey: async () => "" }), "", "nothing to probe with");
    assert.equal(await reason({ storedKey: async () => { throw new Error("locked"); } }), "");
  });

  it("an upgrade puts the key back into config.toml when the gateway refuses the export, and moves it out again later", async () => {
    await withTempHome("codex-key-export-rollback-", async (home) => {
      const saved = Object.fromEntries(["HOME", "FIREWORKS_API_KEY", "NEXUS_TEST_CODEX_VERSION", "NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT", "NEXUS_CODEX_ULTRAFAST"]
        .map((name) => [name, process.env[name]]));
      const setEnv = (values) => {
        for (const [name, value] of Object.entries(values)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      };
      setEnv({ HOME: home, FIREWORKS_API_KEY: undefined, NEXUS_TEST_CODEX_VERSION: "0.172.0", NEXUS_CODEX_ULTRAFAST: undefined });
      try {
        await seedKeychainConfig(home, KEY);
        await writeGlobalConfig(home, { harnesses: { codex: { enabled: true, provider: "fireworks" } } });
        const configPath = codexConfigPath(home);
        await enableCodexFireworks({ configPath, dataDir: codexDataDir(home), apiKey: KEY, effectiveApiKey: KEY, modelId: "auto" });
        assert.ok((await readFile(configPath, "utf8")).includes(KEY), "today's literal header");

        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_EXPORT_NOTE], "runs the real export command, then moves the key out");
        const keyless = await readFile(configPath, "utf8");
        assert.ok(!keyless.includes(KEY));
        assert.deepEqual(codexNexusKeyExport(providerTable(keyless)), keyExportArgv(home));
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [], "a current export the gateway takes is left alone");

        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: undefined });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [], "an unsure gateway is not a reason to revert");
        assert.ok(!(await readFile(configPath, "utf8")).includes(KEY));

        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "0" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_EXPORT_ROLLBACK_NOTE]);
        const reverted = await readFile(configPath, "utf8");
        assert.ok(reverted.includes(KEY), "the literal header is back");
        assert.equal(codexNexusKeyExport(providerTable(reverted)), null);
        assert.doesNotThrow(() => parse(reverted));

        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_EXPORT_NOTE], "once accepted, the key moves out again");
        assert.ok(!(await readFile(configPath, "utf8")).includes(KEY));

        // A note only for what `on` actually did: here it changed nothing.
        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "0" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home, { run: async () => {} }), []);
        assert.ok(!(await readFile(configPath, "utf8")).includes(KEY));

        // A Codex downgrade puts the key back, even with a healthy gateway.
        setEnv({ NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1", NEXUS_TEST_CODEX_VERSION: "0.168.0" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_EXPORT_OLD_CODEX_NOTE]);
        assert.ok((await readFile(configPath, "utf8")).includes(KEY), "a literal header the old Codex can use");

        setEnv({ NEXUS_TEST_CODEX_VERSION: "0.172.0" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_EXPORT_NOTE]);
        const footer = configuredCodexUltrafastServer(await readFile(configPath, "utf8"));
        assert.ok(footer, "the exported-key config had the Nexus footer");
        setEnv({ NEXUS_TEST_CODEX_VERSION: "" });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_KEY_BACK_IN_CONFIG_NOTE]);
        const versionUnknown = await readFile(configPath, "utf8");
        assert.ok(versionUnknown.includes(KEY));
        assert.equal(codexNexusKeyExport(providerTable(versionUnknown)), null);
        assert.equal(configuredCodexUltrafastServer(versionUnknown), footer);
      } finally {
        setEnv(saved);
      }
    });
  });
});

describe("Codex key export: CLI", () => {

  it("codex on leaves the key out of config.toml and the configured command prints it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-cli-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.172.0", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    const on = await runFireconnect(["codex", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const raw = await readFile(codexConfigPath(home), "utf8");
    assert.ok(!raw.includes(KEY), "no key in config.toml");
    const exportCommand = codexNexusKeyExport(providerTable(raw));
    assert.ok(exportCommand, "Codex is pointed at nexus key export");

    // What Codex runs (no shell), with a stripped environment like Codex's.
    const exported = await run(exportCommand.command, exportCommand.args, { ...TEST_SECRET_STORE_ENV, HOME: home, PATH: "/usr/bin:/bin" });
    assert.equal(exported.code, 0);
    assert.equal(exported.stdout.trim(), KEY);

    const status = await runFireconnect(["codex", "status", "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.keyInConfig, false);
    assert.equal(payload.hasAuthToken, true);
    assert.equal(payload.authMode, "keychain");
    assert.equal(payload.keyFetchProblem, "");
    assert.equal(await getHarness("codex").keyInUse({ home, json: false }), LIVE_KEY);
  });

  it("a removed Node version doesn't break the export, and status says when nothing can run it", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-node-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.172.0", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    assert.equal((await runFireconnect(["codex", "on"], env)).code, 0);
    const configPath = codexConfigPath(home);
    const raw = await readFile(configPath, "utf8");
    const configured = codexNexusKeyExport(providerTable(raw));
    assert.equal(configured.command, NODE_FINDER_SHELL);

    // nvm/fnm/Volta removed the Node that ran `on`: another one runs the export.
    const removedNode = path.join(home, ".nvm/versions/node/v22.0.0/bin/node");
    const withRemovedNode = raw.replace(JSON.stringify(configured.args[2]), JSON.stringify(removedNode));
    assert.notEqual(withRemovedNode, raw);
    await writeFile(configPath, withRemovedNode);
    const moved = codexNexusKeyExport(providerTable(withRemovedNode));
    const fallbackPath = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
    const exported = await run(moved.command, moved.args, { ...TEST_SECRET_STORE_ENV, HOME: home, PATH: fallbackPath });
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(exported.stdout.trim(), KEY);
    assert.equal(JSON.parse((await runFireconnect(["codex", "status", "--json"], env)).stdout).keyFetchProblem, "");

    // The Nexus script itself is gone: both status commands say so.
    await writeFile(configPath, raw.replace(JSON.stringify(configured.args[3]), JSON.stringify(path.join(home, "gone/nexus-key-export.mjs"))));
    const status = await runFireconnect(["codex", "status", "--json"], env);
    assert.match(JSON.parse(status.stdout).keyFetchProblem, /the Nexus script it runs .* is gone\. Run `nexus codex on` to repair it\./);
    const text = await runFireconnect(["codex", "status"], env);
    assert.match(text.stdout, /Codex can't fetch your Fireworks key from Nexus/);
    const global = await runFireconnect(["status", "--json"], env);
    const codexEntry = JSON.parse(global.stdout).perHarness.find((h) => h.id === "codex");
    assert.match(codexEntry.keyFetchProblem, /is gone/);
    assert.match((await runFireconnect(["status"], env)).stdout, /codex: Codex can't fetch your Fireworks key/);

    // `on` repairs it.
    assert.equal((await runFireconnect(["codex", "on"], env)).code, 0);
    assert.equal(JSON.parse((await runFireconnect(["codex", "status", "--json"], env)).stdout).keyFetchProblem, "");
  });

  it("a gateway that doesn't accept an exported key keeps today's config, without a note", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-gateway-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.172.0" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    const on = await runFireconnect(["codex", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    assert.doesNotMatch(on.stdout, /config\.toml/);
    const raw = await readFile(codexConfigPath(home), "utf8");
    assert.ok(raw.includes(KEY), "today's literal header");
    assert.equal(codexNexusKeyExport(providerTable(raw)), null);
    const status = JSON.parse((await runFireconnect(["codex", "status", "--json"], env)).stdout);
    assert.equal(status.keyInConfig, true);
    assert.equal(status.authMode, "literal");

    // Once the gateway accepts it, the next `on` moves the key out.
    const later = await runFireconnect(["codex", "on"], { ...env, NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" });
    assert.equal(later.code, 0, later.stderr);
    const moved = await readFile(codexConfigPath(home), "utf8");
    assert.ok(!moved.includes(KEY));
    assert.ok(codexNexusKeyExport(providerTable(moved)));

    // An `on` that can't reach the gateway keeps the export; only a refusal reverts it.
    const offline = await runFireconnect(["codex", "on"], env);
    assert.equal(offline.code, 0, offline.stderr);
    assert.ok(!(await readFile(codexConfigPath(home), "utf8")).includes(KEY), "offline: still keyless");
    // A change of Fireworks region must not put the literal key back on disk either.
    const regional = moved.replace(CODEX_FIREWORKS_BASE_URL, fireworksInferenceUrl(CODEX_FIREWORKS_BASE_URL, "US"));
    assert.ok(regional !== moved);
    await writeFile(codexConfigPath(home), regional);
    const reon = await runFireconnect(["codex", "on"], env);
    assert.equal(reon.code, 0, reon.stderr);
    assert.ok(codexNexusKeyExport(providerTable(await readFile(codexConfigPath(home), "utf8"))));
    const refused = await runFireconnect(["codex", "on"], { ...env, NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "0" });
    assert.equal(refused.code, 0, refused.stderr);
    assert.ok((await readFile(codexConfigPath(home), "utf8")).includes(KEY), "refused: the literal header is back");
    assert.ok(refused.stdout.includes(codexKeyBackInConfigNote("gateway")), "going back to the literal header is never silent");
  });

  it("an older Codex keeps the key in config.toml and says why", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-old-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.168.0", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    const on = await runFireconnect(["codex", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /older than 0\.169\.0/);
    const raw = await readFile(codexConfigPath(home), "utf8");
    assert.ok(raw.includes(KEY));
    assert.equal(codexNexusKeyExport(providerTable(raw)), null);
  });

  it("NEXUS_CODEX_KEY_EXPORT=0 keeps today's config without a note", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-optout-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.172.0", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1", NEXUS_CODEX_KEY_EXPORT: "0" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    const on = await runFireconnect(["codex", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    assert.doesNotMatch(on.stdout, /config\.toml/);
    assert.ok((await readFile(codexConfigPath(home), "utf8")).includes(KEY));
  });

  it("opting out of a keyless config says the key is back in config.toml", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-key-export-optout-back-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CODEX_VERSION: "0.172.0", NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT: "1" };
    assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
    assert.equal((await runFireconnect(["codex", "on"], env)).code, 0);
    assert.ok(!(await readFile(codexConfigPath(home), "utf8")).includes(KEY));
    const optOut = await runFireconnect(["codex", "on"], { ...env, NEXUS_CODEX_KEY_EXPORT: "0" });
    assert.equal(optOut.code, 0, optOut.stderr);
    assert.ok((await readFile(codexConfigPath(home), "utf8")).includes(KEY));
    assert.match(optOut.stdout, /config\.toml again: NEXUS_CODEX_KEY_EXPORT=0/);
  });
});
