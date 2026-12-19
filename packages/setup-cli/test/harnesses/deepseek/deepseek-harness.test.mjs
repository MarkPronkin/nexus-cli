import fs from "node:fs";
import { chmod, mkdtemp, readFile, mkdir, realpath, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import { resolveDeepseekLaunchCommand } from "../../../lib/harnesses/deepseek/launch-command.mjs";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekCurrentModelId,
  deepseekEffectiveFireworksState,
  deepseekEnvPath,
  deepseekHomePatchPath,
  deepseekNexusProfile,
  deepseekDataDir,
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  migrateDeepseekFirerouterModel,
  migrateDeepseekProfile,
  deepseekSettingsPath,
  buildDeepseekFireworksModelEntry,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  stripDeepseekProfilePatchEntries,
  upsertEnvAssignment,
  readDeepseekSettingsIfExists,
  readDeepseekCredentialsIfExists,
  readClaimedDeepseekKey,
  readDeepseekProviderHeaders,
  readDeepseekProfilePatch,
  readNexusDeepseekKey,
  refreshDeepseekGatewayKey,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { globalConfigPath, readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { runLogoutCommand } from "../../../lib/cli/commands/login.mjs";
import { deepseekProfileMigrationFailure, migrateDeepseekFirerouterOnUpgrade, migrateDeepseekProfileOnUpgrade } from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { listHarnessIdsToRestore } from "../../../lib/harness/registry.mjs";
import { engineOn } from "../../../lib/harness/engine.mjs";
import { deepseekPathsFor, pathOverrideFlags, shellQuote } from "../../../lib/harness/context.mjs";
import { lookupFireworksModelLimits } from "../../../lib/fireworks/model-specs.mjs";
import { fireworksInferenceUrl } from "../../../lib/fireworks/residency.mjs";
import { persistApiKeyToKeychain } from "../../../lib/keys/api-key.mjs";
import { writeMintedKeyState } from "../../../lib/keys/mint-api-key.mjs";
import { resetSecretStoreForTests } from "../../../lib/keys/secret-store.mjs";
import { removeSavedProviderKeysFromHarnesses, syncBakedKeys } from "../../../lib/keys/sync.mjs";
import {
  runFireconnect as invokeNexus,
  seedKeychainConfig,
  withTempHomeEnv,
} from "../../helpers.mjs";

function runFireconnect(args, env) {
  return invokeNexus(args, {
    ...env,
    HERMES_HOME: path.join(env.HOME, ".hermes"),
    COPILOT_HOME: path.join(env.HOME, ".copilot"),
    COPILOT_PROVIDERS_CONFIG: "",
  });
}

function mockAccountHomeOptions(home) {
  const source = `import os from "node:os"; os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

async function mockPosixLaunchOptions(root, home) {
  const runtime = path.join(root, "runtime", "node");
  await mkdir(path.dirname(runtime));
  const hostNode = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  await writeFile(runtime, `#!/bin/sh\nexec ${hostNode} "$@"\n`, { mode: 0o700 });
  const source = `
    import os from "node:os";
    import fs from "node:fs/promises";
    import path from "node:path";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });
    process.execPath = ${JSON.stringify(runtime)};
    const ancestors = new Set();
    for (let dir = path.dirname(${JSON.stringify(root)}); ; dir = path.dirname(dir)) {
      ancestors.add(dir);
      if (dir === path.dirname(dir)) break;
    }
    const lstat = fs.lstat;
    fs.lstat = async (file, options) => {
      const info = await lstat(file, options);
      if (ancestors.has(file) && info.isDirectory()) {
        info.uid = 0;
        info.mode = (info.mode & ~0o7777) | 0o1777;
      }
      return info;
    };
    const execFile = childProcess.execFile;
    childProcess.execFile = (command, args, options, callback) => {
      if (command !== "/bin/ls" || args[0] !== "-lbde") return execFile(command, args, options, callback);
      const local = args.slice(1).filter(file => !ancestors.has(file));
      const outside = "drwxrwxrwt 1 root wheel 0 Jan 1 00:00 test-ancestor\\n".repeat(args.length - 1 - local.length);
      if (!local.length) return callback(null, outside, "");
      return execFile(command, [args[0], ...local], options, (error, stdout, stderr) =>
        callback(error, outside + stdout, stderr));
    };
    syncBuiltinESMExports();
  `;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

async function writeLaunchPackage(bin, source = "", { link = path.join(bin, "dsh") } = {}) {
  const script = path.join(bin, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, source, { mode: 0o700 });
  await writeFile(path.resolve(script, "../../package.json"), "{}\n");
  await symlink(path.relative(path.dirname(link), script), link);
  return script;
}

delete process.env.DSH_HOME;

const tmpRoot = await realpath(os.tmpdir());

async function withLaunchRuntime(t, root) {
  const runtime = path.join(root, "test-runtime");
  await mkdir(runtime);
  const execPath = path.join(runtime, "node");
  await writeFile(execPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const original = Object.getOwnPropertyDescriptor(process, "execPath");
  Object.defineProperty(process, "execPath", { ...original, value: execPath });
  t.after(() => Object.defineProperty(process, "execPath", original));
}

const isolatedEnv = ["HOME", "HERMES_HOME", "COPILOT_HOME", "COPILOT_PROVIDERS_CONFIG"];
const originalEnv = Object.fromEntries(isolatedEnv.map((name) => [name, process.env[name]]));
let isolatedHome;
before(async () => {
  isolatedHome = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-test-home-"));
  for (const name of isolatedEnv) delete process.env[name];
  process.env.HOME = isolatedHome;
});
after(async () => {
  for (const name of isolatedEnv) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
  if (isolatedHome) await rm(isolatedHome, { recursive: true, force: true });
});

async function readProfileConfig(home, id) {
  const { entries } = await readDeepseekProfilePatch(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath);
  return entries.find((entry) => entry.id === id).config;
}

async function profileSettings(home) {
  const { entries } = await readDeepseekProfilePatch(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath);
  return Object.fromEntries(entries.map((entry) => [entry.id, entry.config]));
}

describe("buildDeepseekFireworksModelEntry catalog metadata", () => {
  it("registers firerouter with shared catalog limits", () => {
    const entry = buildDeepseekFireworksModelEntry("firerouter", "FireRouter");
    const limits = lookupFireworksModelLimits("firerouter");

    assert.equal(entry.id, "firerouter");
    assert.equal(entry.contextWindow, limits.contextWindow);
    assert.equal(entry.maxTokens, limits.maxTokens);
    assert.equal(entry.contextWindow, 1_048_575);
    assert.deepEqual(entry.input, ["text", "image"]);
    assert.equal(entry.reasoning, true);
  });

  it("registers serverless models with shared catalog limits", () => {
    const entry = buildDeepseekFireworksModelEntry("deepseek-v4-flash", "DeepSeek V4 Flash");
    const limits = lookupFireworksModelLimits("deepseek-v4-flash");

    assert.equal(entry.id, "deepseek-v4-flash");
    assert.equal(entry.contextWindow, limits.contextWindow);
    assert.equal(entry.maxTokens, limits.maxTokens);
  });

  it("names auto Nexus Auto when no name is given", () => {
    assert.equal(buildDeepseekFireworksModelEntry("auto").name, "Nexus Auto");
  });
});

describe("patchDeepseekFireworksSettings catalog metadata", () => {
  it("wires the deepseek wrapper into settings.yaml model rows", () => {
    const patched = patchDeepseekFireworksSettings({}, { modelId: "firerouter" });
    const entry = patched["llm-pi-ai"].providers.fireworks.models[0];
    assert.equal(entry.id, "firerouter");
    assert.equal(entry.contextWindow, 1_048_575);
    assert.deepEqual(entry.input, ["text", "image"]);
  });

  it("carries per-provider headers and drops them again without", () => {
    // dsh's llm-pi-ai provider profile carries a `headers` dict that is
    // sent on every request for that provider.
    const headers = { "x-nexus-providers": "fireworks", "X-Title": "DeepSeek Harness" };
    const patched = patchDeepseekFireworksSettings({}, { modelId: "auto", headers });
    assert.deepEqual(patched["llm-pi-ai"].providers.fireworks.headers, headers);

    const entries = patchDeepseekProfilePatchEntries([], { modelId: "auto", headers });
    const llmEntry = entries.find((entry) => entry.id === "llm-pi-ai");
    assert.deepEqual(llmEntry.config.providers.fireworks.headers, headers);

    const without = patchDeepseekFireworksSettings(patched, { modelId: "auto" });
    assert.equal(without["llm-pi-ai"].providers.fireworks.headers, undefined);
  });
});

describe("deepseek harness integration", () => {
  it("reports a second disconnect as unchanged when user profile files remain", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-repeat-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_repeat_off" });
    const root = path.join(deepseekNexusProfile(paths.settingsPath).dir, "cordis.yml");
    await writeFile(root, "[]\n", { mode: 0o600 });
    assert.equal(await disableDeepseekFireworks(paths), "restored");
    assert.equal(await disableDeepseekFireworks(paths), "unchanged");
    assert.equal(await readFile(root, "utf8"), "[]\n");
  });

  it("keeps the default DeepSeek home enabled when disconnecting an ambient home", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home };
    const ambient = { ...env, DSH_HOME: path.join(home, "ambient") };
    await seedKeychainConfig(home, "fw_test_ambient_off");
    for (const selected of [env, ambient]) {
      const on = await runFireconnect(["deepseek", "on"], selected);
      assert.equal(on.code, 0, on.stderr);
    }
    const off = await runFireconnect(["deepseek", "off"], ambient);
    assert.equal(off.code, 0, off.stderr);
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek.enabled, true);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_ambient_off");
  });

  it("still migrates the ambient DeepSeek profile after disconnecting the standard home", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-standard-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const standard = path.join(home, ".dsh", "settings.yaml");
    const ambientDir = path.join(home, "ambient");
    const ambient = path.join(ambientDir, "settings.yaml");
    const env = { HOME: home, DSH_HOME: ambientDir };
    const key = "fw_test_standard_off";
    await seedKeychainConfig(home, key);
    for (const args of [["deepseek", "on", "--config-path", standard], ["deepseek", "on"]]) {
      const on = await runFireconnect(args, env);
      assert.equal(on.code, 0, on.stderr);
    }
    const off = await runFireconnect(["deepseek", "off", "--config-path", standard], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek.enabled, true);
    const { patchPath } = deepseekNexusProfile(ambient);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    await writeFile(patchPath, stringify(entries));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = ambientDir;
    try {
      assert.equal(await migrateDeepseekFirerouterOnUpgrade(home), true);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
    assert.equal(await readNexusDeepseekKey(ambient), key);
  });

  it("reconnects a claimed profile with retained credentials options", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_retained_credentials";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const entries = parse(await readFile(profile.patchPath, "utf8"));
    entries.find(({ id }) => id === "credentials").disabled = false;
    await writeFile(profile.patchPath, stringify(entries));
    assert.equal(await disableDeepseekFireworks(paths), "restored");
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", disabled: false,
    });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", disabled: false, config: { path: profile.credentialsPath },
    });
  });

  it("reconnects a claimed profile with retained credentials configuration and implicit enabled state", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-config-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_retained_config";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const entries = parse(await readFile(profile.patchPath, "utf8"));
    const credentials = entries.find(({ id }) => id === "credentials");
    delete credentials.disabled;
    credentials.config.otherOpt = true;
    await writeFile(profile.patchPath, stringify(entries));
    await disableDeepseekFireworks(paths);
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", config: { otherOpt: true },
    });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials").config, {
      otherOpt: true, path: profile.credentialsPath,
    });
  });

  it("does not claim an unverified profile that contains only a DeepSeek root", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unowned-root-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const root = path.join(profile.dir, "cordis.yml");
    const original = "# user configured root\n[]\n";
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(root, original);
    await assert.rejects(enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_unowned_root",
    }), /already has files/);
    assert.equal(await readFile(root, "utf8"), original);
    for (const file of [profile.ownerPath, profile.manifestPath, profile.credentialsPath, profile.patchPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
  });

  it("disconnects or retries an interrupted first profile claim", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retry-claim-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const pending = path.join(profile.dir, "..nexus-managed.0123456789ab.tmp");
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(pending, "nex", { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(pending), { code: "ENOENT" });
    await writeFile(pending, "nexus\n", { mode: 0o600 });
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retried_claim",
    });
    assert.equal(await readFile(profile.ownerPath, "utf8"), "nexus\n");
    await assert.rejects(readFile(pending), { code: "ENOENT" });
  });

  for (const nested of [false, true]) it(`retains unrecorded legacy DeepSeek backups on uninstall until explicit disconnect (${nested ? "nested" : "default"} data directory)`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrecorded-uninstall-"));
    const settingsPath = path.join(home, "old-dsh-home", "settings.yaml");
    const dataDir = nested ? path.join(deepseekDataDir(home), "old", "backups") : deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const config = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const legacyEnvPath = deepseekEnvPath(deepseekCredentialsPath(home, { settingsPath }));
    const rawEnv = "FIREWORKS_API_KEY=fw_test_unrecorded_uninstall\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, config);
    await writeFile(legacyEnvPath, rawEnv);
    await writeFile(backupPath, backup);
    assert.deepEqual((await readGlobalConfig(home)).harnesses, {});
    const blocked = await runFireconnect(["uninstall", "--force"], env);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /Unrestored DeepSeek backups remain/);
    assert.match(blocked.stderr, /original --config-path/);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    assert.equal(await readFile(legacyEnvPath, "utf8"), rawEnv);
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath,
      ...(nested ? ["--data-dir", dataDir] : [])], env);
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(legacyEnvPath), { code: "ENOENT" });
    const retry = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(retry.code, 0, retry.stderr);
  });

  it("keeps unresolved DeepSeek backups when uninstall partially restores the profiles", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-partial-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    for (const args of [[], ["--config-path", configPath]]) {
      const on = await runFireconnect(["deepseek", "on", ...args], env);
      assert.equal(on.code, 0, on.stderr);
    }
    await mkdir(dataDir, { recursive: true });
    const backup = deepseekBackupPath(dataDir, configPath);
    await writeFile(backup, "{");
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.notEqual(uninstall.code, 0);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    assert.equal(await readFile(backup, "utf8"), "{");
    assert.equal(await readNexusDeepseekKey(configPath), "");
    const { harnesses } = await readGlobalConfig(home);
    assert.deepEqual(harnesses.deepseek.customPaths, [{ configPath }]);
    await unlink(backup);
    const retry = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(retry.code, 0, retry.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("disconnects the default DeepSeek profile but retains unreadable custom path records on uninstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-malformed-config-"));
    const settingsPath = deepseekSettingsPath(home);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_scoped" });
    const file = globalConfigPath(home);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{");
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(file, "utf8"), "{");
  });

  for (const unreadable of [false, true]) it(`uninstall disconnects the standard profile despite an ambient failure (${unreadable ? "unreadable" : "readable"} tracking)`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-ambient-failure-"));
    const ambient = path.join(home, "ambient");
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_standard",
    });
    const file = globalConfigPath(home);
    if (unreadable) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{");
    }
    await mkdir(ambient);
    await writeFile(path.join(ambient, ".credentials.yaml"), "[invalid\n");
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /Nexus cannot safely read/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(path.join(ambient, ".credentials.yaml"), "utf8"), "[invalid\n");
    if (unreadable) assert.equal(await readFile(file, "utf8"), "{");
  });

  it("uninstall disconnects DeepSeek when only a custom path is configured", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-custom-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on", "--config-path", configPath], env);
    assert.equal(on.code, 0, on.stderr);
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((await deepseekEffectiveFireworksState(configPath)).provider, null);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("does not fill a reclaimed DeepSeek profile's missing key from a legacy backup on upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reclaimed-migration-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({
      settingsPath, credentialsPath, dataDir: deepseekDataDir(otherHome), installationHome: otherHome,
      effectiveApiKey: "fw_test_foreign_upgrade_claim",
    });
    const profile = deepseekNexusProfile(settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const scopedCredentials = await readFile(profile.credentialsPath, "utf8");
    await unlink(profile.credentialsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const legacyKey = "FIREWORKS_API_KEY=fw_test_stale_upgrade_backup\n";
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, legacyKey);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /claimed by another Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), legacyKey);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await writeFile(profile.credentialsPath, scopedCredentials, { mode: 0o600 });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /claimed by another Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), scopedCredentials);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), legacyKey);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("ignores a foreign profile's shared key on upgrade without a legacy backup", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-without-backup-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_foreign_without_backup";
    await enableDeepseekFireworks({ ...paths, installationHome: otherHome, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const shared = `SIBLING_KEY=${key}\n`;
    await writeFile(envPath, shared);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), false);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
    assert.equal(await readFile(envPath, "utf8"), shared);
  });

  it("rechecks the claim before filling a missing scoped key during migration", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-migration-claim-changed-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    await enableDeepseekFireworks({ ...paths, installationHome: otherHome, effectiveApiKey: "fw_test_previous_claim" });
    const profile = deepseekNexusProfile(settingsPath);
    const foreignMarker = await readFile(profile.ownerPath, "utf8");
    await writeFile(profile.ownerPath, "nexus\n");
    await unlink(profile.credentialsPath);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_legacy_after_claim_change\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfile({
      ...paths, installationHome: home,
      beforeWriteProfile: () => writeFile(profile.ownerPath, foreignMarker),
    }), /no longer claimed by this Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), foreignMarker);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("blocks legacy migration and launch when a sibling ref resolves to the scoped key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-alias-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const key = "fw_test_shared_alias";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    const shared = `version: 1\nrefs:\n  FIREWORKS_API_KEY: &key ${key}\n  SIBLING_KEY: *key\n`;
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(credentialsPath, shared);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(credentialsPath, "utf8"), shared);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await writeFile(credentialsPath, `SIBLING_KEY: ${key}\n`);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath, home), /still in shared DeepSeek credentials/);
  });

  for (const reconnect of [false, true]) {
    it(`accepts a removed shared ref rather than replaying it from a snapshot (reconnect: ${reconnect})`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-removed-shared-ref-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const { settingsPath, credentialsPath, dataDir } = paths;
      const key = "fw_test_removed_shared_ref";
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      const shared = `version: 1\nrefs:\n  FIREWORKS_API_KEY: ${key}\n  USER_REF: unrelated-value\n`;
      await writeFile(credentialsPath, shared, { mode: 0o600 });
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        settingsSnapshot: { existed: false, raw: "" },
        credentialsSnapshot: { existed: true, raw: `version: 1\nrefs:\n  SIBLING_REF: ${key}\n  USER_REF: unrelated-value\n` },
      }));
      if (reconnect) await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
      else assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(settingsPath), key);
      assert.deepEqual(parse(await readFile(credentialsPath, "utf8")).refs, { USER_REF: "unrelated-value" });
    });
  }

  it("blocks a scoped key present under a different shared dotenv name", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alternate-dotenv-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const key = "fw_test_alternate_dotenv_before";
    const next = "fw_test_alternate_dotenv_next";
    const shared = `export SIBLING_KEY='${key}' # note\nSIBLING_NEXT=${next}\n`;
    const envPath = deepseekEnvPath(credentialsPath);
    const conflict = /still in shared DeepSeek credentials/;
    const opts = { ...paths, installationHome: home, effectiveApiKey: key };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(envPath, shared);
    await assert.rejects(enableDeepseekFireworks(opts), conflict);
    await unlink(envPath);
    await enableDeepseekFireworks(opts);
    await writeFile(envPath, shared);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath, home), conflict);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, installationHome: home, fireworksKey: next }), conflict);
    const legacy = `${shared}FIREWORKS_API_KEY=${key}\n`;
    const missing = { existed: false, raw: "" };
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, legacy);
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), conflict);
    assert.equal(await readFile(envPath, "utf8"), legacy);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("checks prototype-named dotenv refs without rejecting unrelated values", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-proto-dotenv-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const key = "fw_test_proto_dotenv";
    const opts = { ...paths, installationHome: home, effectiveApiKey: key };
    await mkdir(path.dirname(envPath), { recursive: true });
    const unrelated = "export __proto__='unrelated-value' # note\n";
    await writeFile(envPath, unrelated);
    await enableDeepseekFireworks(opts);
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath, home), profile.home);
    assert.equal(await readFile(envPath, "utf8"), unrelated);
    const shared = `export __proto__='${key}' # note\n`;
    await writeFile(envPath, shared);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath, home), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(envPath, "utf8"), shared);
  });

  it("does not reuse a foreign profile's credentials for launch or reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const owner = path.join(home, "owner");
    await mkdir(owner);
    const { settingsPath, credentialsPath } = deepseekPathsFor({ home, configPath: path.join(home, "shared", "settings.yaml") });
    const original = "fw_test_foreign_reconnect";
    await enableDeepseekFireworks({
      settingsPath, credentialsPath, dataDir: deepseekDataDir(owner), installationHome: owner,
      effectiveApiKey: original, headers: { "x-anthropic-api-key": "test-foreign-provider-credential" },
    });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const args = ["--config-path", settingsPath];
    assert.equal(await resolveDeepseekLaunchHome(settingsPath, owner), deepseekNexusProfile(settingsPath).home);
    const launch = await runFireconnect(["deepseek", "launch", ...args], env);
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /Run nexus deepseek on before launching/);
    const noKey = await runFireconnect(["deepseek", "on", ...args], env);
    assert.notEqual(noKey.code, 0);
    assert.match(noKey.stderr, /Fireworks API key/i);
    assert.ok(!(await readGlobalConfig(home)).apiKey);
    assert.equal(await readNexusDeepseekKey(settingsPath), original);
    const replacement = "fw_test_local_reconnect";
    await seedKeychainConfig(home, replacement);
    const on = await runFireconnect(["deepseek", "on", ...args], env);
    assert.equal(on.code, 0, on.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), replacement);
    assert.equal((await readDeepseekProviderHeaders({ settingsPath }))["x-anthropic-api-key"], undefined);
  });

  it("leaves a reclaimed DeepSeek profile untouched during provider-key unset and uninstall", async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reclaimed-cleanup-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const [home, otherHome] = ["original", "current"].map((name) => path.join(root, name));
    await Promise.all([mkdir(home), mkdir(otherHome)]);
    const settingsPath = path.join(root, "shared", "settings.yaml");
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    for (const installationHome of [home, otherHome]) {
      await enableDeepseekFireworks({
        settingsPath, credentialsPath, installationHome, dataDir: deepseekDataDir(installationHome),
        effectiveApiKey: "fw_test_reclaimed_cleanup", headers: { "x-anthropic-api-key": "test-provider-key" },
      });
      await writeGlobalConfig(installationHome, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath: settingsPath }] } } });
    }
    const { patchPath, credentialsPath: scopedPath, ownerPath } = deepseekNexusProfile(settingsPath);
    const files = [patchPath, scopedPath, ownerPath];
    const readProfile = () => Promise.all(files.map((file) => readFile(file, "utf8")));
    const before = await readProfile();
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    for (const args of [["auto", "--unset", "anthropic-api-key"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await readProfile(), before);
    }
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath], { ...env, HOME: otherHome });
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(scopedPath), { code: "ENOENT" });
  });

  it("uninstall restores the recorded DeepSeek home after DSH_HOME is cleared", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-env-uninstall-"));
    const dshHome = path.join(home, "external-dsh");
    const configPath = path.join(dshHome, "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_dsh_home");
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: dshHome });
    assert.equal(on.code, 0, on.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
    assert.equal(await readNexusDeepseekKey(configPath), "fw_test_dsh_home");
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("deduplicates a verified temp-root alias and recovers its canonical backup", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-tmp-alias-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = path.join(root, "account");
    const dshHome = path.join(root, "deepseek");
    const alias = path.join(root, "var");
    const intermediate = path.join(root, "private");
    await mkdir(home);
    await mkdir(dshHome);
    await mkdir(intermediate);
    await symlink(root, path.join(intermediate, "var"), "dir");
    await symlink(path.join(intermediate, "var"), alias, "dir");
    const settingsPath = path.join(dshHome, "settings.yaml");
    const dataDir = path.join(root, "data");
    await mkdir(dataDir);
    const key = "fw_test_tmp_alias";
    await seedKeychainConfig(home, key);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const aliasedEnv = { ...env, DSH_HOME: path.join(alias, "deepseek") };
    const onAlias = await runFireconnect(["deepseek", "on", "--data-dir", path.join(alias, "data")], aliasedEnv);
    assert.equal(onAlias.code, 0, onAlias.stderr);
    const onCanonical = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], { ...env, DSH_HOME: dshHome });
    assert.equal(onCanonical.code, 0, onCanonical.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath, dataDir }]);
    const envPath = path.join(dshHome, ".env");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    const unsafe = { ...aliasedEnv, DSH_HOME: path.join(alias, "deepseek") };
    await chmod(intermediate, 0o777);
    const refused = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], unsafe);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Cannot verify a trusted DeepSeek home or backup directory reached through an alias/);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    await chmod(intermediate, 0o700);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = aliasedEnv.DSH_HOME;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    const off = await runFireconnect(["deepseek", "off", "--data-dir", path.join(alias, "data")], aliasedEnv);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths ?? [], []);
  });

  it("uninstall finds the default DeepSeek profile when DSH_HOME points elsewhere", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-uninstall-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_default_uninstall",
    });
    const uninstall = await runFireconnect(["uninstall", "--force"], {
      HOME: home, FIREWORKS_API_KEY: "", DSH_HOME: path.join(home, "external-dsh"),
    });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("uninstall uses the recorded backup when DSH_HOME names the same home", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-recorded-backup-"));
    const dshHome = path.join(home, "dsh");
    const configPath = path.join(dshHome, "settings.yaml");
    const envPath = path.join(dshHome, ".env");
    const dataDir = path.join(home, "legacy-backups");
    const missing = { existed: false, raw: "" };
    await mkdir(dshHome);
    await mkdir(dataDir);
    await writeFile(configPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_recorded\n");
    await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath, dataDir }],
    } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: dshHome, FIREWORKS_API_KEY: "" });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  });

  it("preserves a user Fireworks route added after the Nexus profile was disconnected", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-user-route-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const run = async (...args) => {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("deepseek", "on");
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await run("deepseek", "off");
    const userPatch = patchDeepseekProfilePatchEntries([theme], { modelId: "glm-fast-latest" });
    await writeFile(profile.patchPath, stringify(userPatch));
    const reconnect = await runFireconnect(["deepseek", "on"], env);
    assert.notEqual(reconnect.code, 0);
    assert.match(reconnect.stderr, /user-managed Fireworks route/);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, userPatch);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    await run("uninstall", "--force");
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, userPatch);
  });

  it("does not overwrite a custom model or credential path on reconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-routes-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_custom_route");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    for (const [id, custom, error] of [
      ["agent-default-model", { provider: "deepseek-official", model: "deepseek-flash" }, /custom default model/],
      ["credentials", { path: path.join(home, "user-credentials.yaml") }, /custom credential path/],
    ]) {
      const raw = stringify(entries.map((entry) => entry.id === id ? { ...entry, config: custom } : entry));
      await writeFile(profile.patchPath, raw);
      const reconnect = await runFireconnect(["deepseek", "on"], env);
      assert.notEqual(reconnect.code, 0);
      assert.match(reconnect.stderr, error);
      assert.equal(await readFile(profile.patchPath, "utf8"), raw);
    }
  });

  it("does not adopt a user-created credentials plugin without a path", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-user-credentials-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    await writeFile(path.join(profile.dir, "keep-user-file"), "keep");
    const off = () => runFireconnect(["deepseek", "off"], env);
    assert.equal((await off()).code, 0);
    const userPatch = stringify([{ id: "credentials" }]);
    await writeFile(profile.patchPath, userPatch);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), /custom credential path/);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal((await off()).code, 0);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
  });

  it("does not report reconnect success with an explicitly disabled credentials entry", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disabled-credential-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    entries.find(({ id }) => id === "credentials").disabled = true;
    const raw = stringify(entries);
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(profile.patchPath, raw);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), /at most one enabled credentials entry/);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
  });

  it("does not launch or confirm rotation when the profile points to a different credential file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-credential-drift-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const alternative = path.join(home, "user-credential.yaml");
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(alternative, key, { mode: 0o600 });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    entries.find(({ id }) => id === "credentials").config.path = alternative;
    await writeFile(profile.patchPath, stringify(entries));
    const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /does not use its verified credential path/);
    const { unconfirmed } = await syncBakedKeys(home, "fw_test_rotation");
    assert.ok(unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
    assert.equal(await readFile(alternative, "utf8"), key);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
  });

  it("refuses setup, launch and rotation when another provider references the scoped credential", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-consumer-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    const route = entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks;
    entries.push({
      id: "other-llm",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { custom: { ...route, baseURL: "https://example.invalid/v1" } } },
    });
    const raw = stringify(entries);
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(profile.patchPath, raw);
    const error = /credential is referenced by an unverified provider/;
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath), error);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_rotation" }), error);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), error);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
  });

  it("revalidates the POSIX profile and credential path after mkdir, before claiming the profile", { skip: process.platform === "win32" }, async (t) => {
    const cases = [
      ["directory", (profile) => chmod(profile.dir, 0o750), /profile directories must not be accessible/],
      ["credential", async (profile) => {
        await writeFile(profile.credentialsPath, "# Existing credentials\n");
        await chmod(profile.credentialsPath, 0o644);
      }, /credential file must not be accessible/],
      ["patch", (profile) => writeFile(profile.patchPath, "# Changed patch\n", { mode: 0o600 }), /profile patch changed during setup/],
    ];
    for (const [name, afterMkdir, error] of cases) {
      await t.test(name, async (subtest) => {
        const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-created-profile-"));
        subtest.after(() => rm(home, { recursive: true, force: true }));
        const settingsPath = deepseekSettingsPath(home);
        const profile = deepseekNexusProfile(settingsPath);
        const originalMkdir = mkdir;
        const mocked = subtest.mock.method(fs.promises, "mkdir", async (dir, options) => {
          const result = await originalMkdir(dir, options);
          if (dir === profile.dir) await afterMkdir(profile);
          return result;
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(enableDeepseekFireworks({
            settingsPath, credentialsPath: deepseekCredentialsPath(home),
            dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_revalidate",
          }), error);
          await assert.rejects(readFile(profile.ownerPath), { code: "ENOENT" });
          if (name === "credential") {
            assert.equal(await readFile(profile.credentialsPath, "utf8"), "# Existing credentials\n");
          } else {
            await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
          }
        } finally {
          mocked.mock.restore();
          syncBuiltinESMExports();
        }
      });
    }
  });

  it("refuses to launch or rotate credentials in a group-writable Nexus profile", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-profile-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const options = {
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    };
    await enableDeepseekFireworks(options);
    const before = await readFile(profile.credentialsPath, "utf8");
    for (const dir of [path.dirname(profile.home), profile.home, path.dirname(profile.dir), profile.dir]) {
      const { mode } = await stat(dir);
      await chmod(dir, 0o770);
      try {
        const error = /profile directories must be owned by you/;
        const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
        assert.notEqual(launch.code, 0);
        assert.match(launch.stderr, error);
        await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), error);
        await assert.rejects(enableDeepseekFireworks(options), error);
        assert.equal(await readFile(profile.credentialsPath, "utf8"), before);
      } finally {
        await chmod(dir, mode & 0o777);
      }
    }
  });

  it("blocks uninstall when an unregistered profile was marked but cannot be verified", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-unsafe-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_uninstall_unverified",
    });
    await chmod(profile.dir, 0o770);
    try {
      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(uninstall.code, 0);
      assert.match(uninstall.stderr, /profile directories must be owned by you/);
      assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_uninstall_unverified/);
    } finally {
      await chmod(profile.dir, 0o700);
    }
  });

  it("does not launch or rotate with a writable routing file in a private directory", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_private_dir",
    });
    await chmod(profile.patchPath, 0o660);
    try {
      const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(launch.code, 0);
      assert.match(launch.stderr, /profile files must be owned by you/);
      await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), /profile files must be owned by you/);
      assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_private_dir/);
    } finally {
      await chmod(profile.patchPath, 0o600);
    }
  });

  it("retains ownership across off and reconnect when DeepSeek created its runtime root", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-runtime-root-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const setup = () => enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_runtime_root",
    });
    await setup();
    const root = path.join(profile.dir, "cordis.yml");
    await writeFile(root, "# Created by DeepSeek\n");
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(root, "utf8"), "# Created by DeepSeek\n");
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_after_disconnect")).unconfirmed, []);
    const userPatch = "# My DeepSeek notes\n";
    await writeFile(profile.patchPath, userPatch, { mode: 0o600 });
    const offAgain = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(offAgain.code, 0, offAgain.stderr);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
    await setup();
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_runtime_root");
  });

  it("refuses to use or refresh a Nexus profile whose Fireworks endpoint changed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-endpoint-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    patch.entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.invalid/v1";
    await writeFile(profile.patchPath, stringify(patch.entries));
    assert.equal((await deepseekEffectiveFireworksState(settingsPath)).provider, null);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), false);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_original");
  });

  it("refuses readable scoped credentials and directories even for an unchanged key", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-private-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const fireworksKey = "fw_test_private_profile";
    const setup = () => enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: fireworksKey,
    });
    await setup();
    for (const [file, mode, original] of [[profile.dir, 0o755, 0o700], [profile.credentialsPath, 0o644, 0o600]]) {
      await chmod(file, mode);
      try {
        await assert.rejects(setup(), /must not be accessible to other users/);
        await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey }), /must not be accessible to other users/);
        const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
        assert.notEqual(launch.code, 0);
        assert.match(launch.stderr, /must not be accessible to other users/);
      } finally {
        await chmod(file, original);
      }
    }
  });

  it("does not print malformed scoped YAML in launch diagnostics", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-yaml-diagnostics-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_yaml_diagnostics",
    });
    for (const file of [profile.patchPath, profile.credentialsPath]) {
      const original = await readFile(file, "utf8");
      await writeFile(file, "invalid: [synthetic-credential-in-malformed-yaml\n");
      const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(launch.code, 0);
      assert.match(launch.stderr, /malformed YAML/);
      assert.doesNotMatch(launch.stderr, /synthetic-credential-in-malformed-yaml/);
      await writeFile(file, original);
    }
  });

  it("removes interrupted scoped writes on disconnect without removing unrelated temporary files", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-write-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_interrupted_write",
    });
    const temp = [profile.credentialsPath, profile.patchPath]
      .map((file) => path.join(profile.dir, `.${path.basename(file)}.0123456789ab.tmp`));
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    for (const file of [...temp, unrelated]) await writeFile(file, "fixture\n", { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    for (const file of temp) await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
  });

  it("removes an abandoned scoped credential on reconnect before confirming key rotation", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-write-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_before_interruption" });
    const stale = path.join(profile.dir, `.${path.basename(profile.credentialsPath)}.0123456789ab.tmp`);
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    await writeFile(stale, "NEXUS_DSH_FIREWORKS_API_KEY: fw_test_before_interruption\n", { mode: 0o600 });
    await writeFile(unrelated, "fixture\n", { mode: 0o600 });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_reconnect" });
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_after_reconnect", { previousKey: "fw_test_reconnect" })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_after_reconnect");
  });

  it("removes interrupted patch copies on reconnect and during provider-key unset without a live patch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    const enable = () => enableDeepseekFireworks({
      ...paths,
      effectiveApiKey: "fw_test_interrupted_patch",
      headers: { "x-anthropic-api-key": "test-interrupted-provider-key" },
    });
    await enable();
    const raw = await readFile(profile.patchPath, "utf8");
    assert.match(raw, /test-interrupted-provider-key/);
    const stale = path.join(profile.dir, `.${path.basename(profile.patchPath)}.0123456789ab.tmp`);
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    await writeFile(unrelated, "fixture\n", { mode: 0o600 });
    await writeFile(stale, raw, { mode: 0o600 });
    await enable();
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    await writeFile(stale, raw, { mode: 0o600 });
    await unlink(profile.patchPath);
    const unset = () => removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    const result = await unset();
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.updated, ["DeepSeek Harness"]);
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    await unlink(profile.ownerPath);
    await writeFile(stale, raw, { mode: 0o600 });
    assert.ok((await unset()).failed.some(({ id }) => id === "deepseek"));
    assert.equal(await readFile(stale, "utf8"), raw);
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
  });

  it("reports an interrupted unclaimed patch on disconnect and uninstall without deleting it", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-interruption-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_unmarked_interruption",
      headers: { "x-anthropic-api-key": "test-abandoned-provider-key" },
    });
    const raw = await readFile(profile.patchPath, "utf8");
    assert.match(raw, /test-abandoned-provider-key/);
    const stale = path.join(profile.dir, `.${path.basename(profile.patchPath)}.0123456789ab.tmp`);
    await writeFile(stale, raw, { mode: 0o600 });
    for (const file of [profile.ownerPath, profile.patchPath, profile.credentialsPath, profile.manifestPath]) await unlink(file);
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ownership could not be verified/);
      assert.doesNotMatch(result.stderr, /test-abandoned-provider-key/);
      assert.equal(await readFile(stale, "utf8"), raw);
    }
  });

  it("reports an unmarked scoped credential on disconnect and uninstall without deleting it", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_unmarked",
    });
    await unlink(profile.ownerPath);
    await unlink(profile.patchPath);
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ownership could not be verified/);
      assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_unmarked");
    }
  });

  it("reports retained provider keys in an unmarked scoped patch on uninstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-provider-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const raw = stringify(patchDeepseekProfilePatchEntries([], {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-unmarked" },
    }));
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.patchPath, raw, { mode: 0o600 });
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
    assert.doesNotMatch(uninstall.stderr, /sk-test-unmarked/);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
  });

  it("refuses to launch or rotate a Fireworks route in an unclaimed Nexus profile", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unclaimed-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    await unlink(profile.ownerPath);
    assert.equal(await readClaimedDeepseekKey(settingsPath), "");
    const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /Run nexus deepseek on before launching/);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), false);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_original");
  });

  it("rejects relative homes before resolving DeepSeek launch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-relative-home-"));
    const launch = await runFireconnect(["deepseek", "launch", "--home", "relative-home"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /DeepSeek launch requires an absolute home path/);
  });

  it("rejects an explicit API key on launch instead of using the configured key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-api-key-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_configured",
    });
    const launch = await runFireconnect(["deepseek", "launch", "--api-key", "fw_test_explicit"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /--api-key isn't a deepseek launch option/);
    assert.doesNotMatch(launch.stderr, /fw_test_explicit/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_configured");
  });

  it("launches the Windows npm installation when its directory is not on PATH", { skip: process.platform !== "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-win-npm-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const appData = path.join(home, "AppData", "Roaming");
    const npm = path.join(appData, "npm");
    const script = path.join(npm, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, 'console.log(JSON.stringify([process.argv.slice(2), process.env.DSH_HOME]));\n');
    await writeFile(path.resolve(script, "../../package.json"), "{}\n");
    const env = { HOME: home, APPDATA: appData, PATH: "", FIREWORKS_API_KEY: "", NODE_OPTIONS: mockAccountHomeOptions(home) };
    const missingShim = await runFireconnect(["deepseek", "launch"], env);
    assert.notEqual(missingShim.code, 0);
    assert.match(missingShim.stderr, /No trusted DeepSeek Harness installation found/);
    await writeFile(path.join(npm, "dsh.cmd"), "@exit /b 99\r\n");
    const launch = await runFireconnect(["deepseek", "launch"], env);
    assert.equal(launch.code, 0, launch.stderr);
    assert.deepEqual(JSON.parse(launch.stdout), [["--profile", "nexus"], deepseekNexusProfile(settingsPath).home]);
  });

  it("preserves custom manifests on disconnect but refuses to reconnect or launch with one", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const run = async (verb) => {
      const result = await runFireconnect(["deepseek", verb], env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("on");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const manifest = JSON.parse(await readFile(profile.manifestPath, "utf8"));
    manifest.dependencies = { "example-plugin": "1.0.0" };
    const customizedManifest = JSON.stringify(manifest);
    await writeFile(profile.manifestPath, customizedManifest);
    const manifestError = /does not have its expected plugin manifest/;
    const settingsPath = deepseekSettingsPath(home);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath), manifestError);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_unsafe_rotation" }), manifestError);
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await run("off");
    assert.equal(await readFile(profile.manifestPath, "utf8"), customizedManifest);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, [theme]);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    const refused = await runFireconnect(["deepseek", "on"], env);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, manifestError);
    assert.equal(await readFile(profile.manifestPath, "utf8"), customizedManifest);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    await unlink(profile.manifestPath);
    await run("on");
    assert.ok((await readDeepseekProfilePatch(profile.patchPath)).entries.some(({ id }) => id === "theme"));
  });

  it("preserves profile-local provider keys when reconnect repairs a missing manifest", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-manifest-repair-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const localKey = "sk-test-deepseek-local";
    await enableDeepseekFireworks({
      ...paths, effectiveApiKey: "fw_test_manifest_repair", headers: { "x-openai-api-key": localKey },
    });
    const expected = await readFile(profile.manifestPath, "utf8");
    await unlink(profile.manifestPath);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), /does not have its expected plugin manifest/);
    const on = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    assert.equal(await readFile(profile.manifestPath, "utf8"), expected);
    assert.equal((await readDeepseekProviderHeaders(paths))["x-openai-api-key"], localKey);
  });

  it("does not accept a forged marker as authorization for a foreign plugin manifest", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-manifest-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.ownerPath, "nexus\n", { mode: 0o600 });
    const manifest = JSON.stringify({ dsh: { profile: { bundles: ["foreign-plugin"] } } });
    await writeFile(profile.manifestPath, manifest, { mode: 0o600 });
    await assert.rejects(enableDeepseekFireworks({
      settingsPath, dataDir: deepseekDataDir(home), credentialsPath: deepseekCredentialsPath(home),
      effectiveApiKey: "fw_test_foreign_manifest",
    }), /does not have its expected plugin manifest/);
    assert.equal(await readFile(profile.manifestPath, "utf8"), manifest);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("reconnects an old customized Nexus profile after uninstall and reinstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reinstall-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const key = "fw_test_key_12345";
    const run = async (...args) => {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
    };
    await seedKeychainConfig(home, key);
    await run("deepseek", "on");
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const profile = deepseekNexusProfile(settingsPath);
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({ nexusProfile: true }));
    await unlink(profile.ownerPath).catch(() => {});

    await run("uninstall", "--force");
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, [theme]);
    await seedKeychainConfig(home, key);
    await run("deepseek", "on");
    assert.ok((await readDeepseekProfilePatch(profile.patchPath)).entries.some(({ id }) => id === "theme"));
  });

  it("reconnects when scoped credential records are the only retained profile data", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-scoped-reconnect-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const run = async (verb) => {
      const result = await runFireconnect(["deepseek", verb], env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("on");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const records = { example: { kind: "token", value: "example-value" } };
    await writeFile(profile.credentialsPath, stringify({
      version: 1, refs: { NEXUS_DSH_FIREWORKS_API_KEY: "fw_test_key_12345" }, records,
    }));
    await run("off");
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    await run("on");
    assert.deepEqual(parse(await readFile(profile.credentialsPath, "utf8")).records, records);
  });

  it("removes only the Nexus credential and preserves unrelated empty refs on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-credential-placeholders-"));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_removed" });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, "version: 1\nrefs:\n  NEXUS_DSH_FIREWORKS_API_KEY: fw_test_removed\n  OTHER_KEY: '' # supplied later\n  NULL_KEY:\n");
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const raw = await readFile(profile.credentialsPath, "utf8");
    assert.deepEqual(parse(raw), { version: 1, refs: { OTHER_KEY: "", NULL_KEY: null } });
    assert.match(raw, /# supplied later/);
  });

  it("preserves standalone comments when disconnect removes all scoped patch entries", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-comments-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_patch_comments" });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const before = await readFile(patchPath, "utf8");
    await writeFile(patchPath, `# keep this note\n${before}# and this note\n`);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), "# keep this note\n# and this note\n");
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("keeps the existing claim when reconnect fails to edit an aliased credential", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-failed-reclaim-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "second-installation");
    await mkdir(otherHome);
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const old = "fw_test_failed_reclaim";
    const paths = { settingsPath, credentialsPath };
    await enableDeepseekFireworks({ ...paths, dataDir, installationHome: home, effectiveApiKey: old });
    const profile = deepseekNexusProfile(settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const original = await readFile(profile.credentialsPath, "utf8");
    const edited = `version: 1\nrefs:\n  USER_KEY: &user ${old}\n  NEXUS_DSH_FIREWORKS_API_KEY: *user\n`;
    await writeFile(profile.credentialsPath, edited);
    await assert.rejects(enableDeepseekFireworks({
      ...paths, dataDir: deepseekDataDir(otherHome), installationHome: otherHome, effectiveApiKey: "fw_test_failed_reclaim_next",
    }), /it aliases another credential/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), edited);
    await writeFile(profile.credentialsPath, original);
    assert.equal(await refreshDeepseekGatewayKey({
      settingsPath, installationHome: home, expectedCurrentKey: old, fireworksKey: "fw_test_repaired_reclaim",
    }), true);
  });

  it("disconnects a scoped store with aliased refs and Nexus credential aliases", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-aliased-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const key = "fw_test_scoped_alias";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: key });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, [
      "version: 1", "template: &template", `  NEXUS_DSH_FIREWORKS_API_KEY: &scoped ${key}`,
      "  DEPENDENT_KEY: *scoped # kept as a placeholder", "  OTHER_KEY: &other user-value", "  OTHER_ALIAS: *other",
      "refs: *template", "",
    ].join("\n"));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const raw = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!raw.includes(key));
    assert.match(raw, /# kept as a placeholder/);
    assert.deepEqual(parse(raw).refs, { DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
  });

  it("rotates aliased scoped credentials without leaving the previous key on disk", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotate-aliases-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const key = "fw_test_alias_before";
    const rotated = "fw_test_alias_after";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: key });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, [
      "version: 1", "template: &template", `  NEXUS_DSH_FIREWORKS_API_KEY: &scoped ${key}`,
      "  DEPENDENT_KEY: *scoped", "  OTHER_KEY: &other user-value", "  OTHER_ALIAS: *other", "  EMPTY_KEY: ''",
      "refs: *template", "records:", "  scoped: *scoped", "",
    ].join("\n"));
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: rotated, expectedCurrentKey: key }), true);
    const updated = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!updated.includes(key));
    assert.doesNotMatch(updated, /\*scoped/);
    assert.deepEqual(parse(updated).refs, {
      NEXUS_DSH_FIREWORKS_API_KEY: rotated, DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value", EMPTY_KEY: "",
    });
    assert.equal(parse(updated).records.scoped, null);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const cleaned = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!cleaned.includes(key) && !cleaned.includes(rotated));
    assert.deepEqual(parse(cleaned).refs, { DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value", EMPTY_KEY: "" });
    assert.equal(parse(cleaned).records.scoped, null);
  });

  it("updates an aliased scoped ref name without keeping a top-level key copy", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotate-alias-name-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const old = "fw_test_alias_name_before";
    const next = "fw_test_alias_name_after";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: old });
    const profile = deepseekNexusProfile(settingsPath);
    for (const rotate of [true, false]) {
      await writeFile(profile.credentialsPath, [
        "version: 1", "refName: &refName NEXUS_DSH_FIREWORKS_API_KEY", `keyValue: &keyValue ${old}`,
        "refs:", "  *refName : *keyValue", "  OTHER_KEY: *keyValue", "  USER_KEY: user-value", "",
      ].join("\n"));
      if (rotate) {
        assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: next, expectedCurrentKey: old }), true);
        const updated = await readFile(profile.credentialsPath, "utf8");
        assert.ok(!updated.includes(old));
        assert.match(updated, /\*refName/);
        assert.deepEqual(parse(updated).refs, { NEXUS_DSH_FIREWORKS_API_KEY: next, OTHER_KEY: null, USER_KEY: "user-value" });
      }
      const off = await runFireconnect(["deepseek", "off"], { HOME: home });
      assert.equal(off.code, 0, off.stderr);
      const cleaned = await readFile(profile.credentialsPath, "utf8");
      assert.ok(!cleaned.includes(next) && !cleaned.includes(old));
      assert.deepEqual(parse(cleaned).refs, { OTHER_KEY: null, USER_KEY: "user-value" });
      if (rotate) await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: old });
    }
  });

  it("rejects an explicit firerouter selection", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-manual-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect([
        "deepseek",
        "on",
        "--model",
        "accounts/fireworks/routers/firerouter"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /is no longer supported/);
    const { settings } = await readDeepseekSettingsIfExists(deepseekSettingsPath(home));
    assert.equal(deepseekCurrentModelId(settings), null);
  });

  it("rejects bare firerouter without a forwardable Anthropic key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-refused-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "firerouter"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /is no longer supported/);
    const { settings } = await readDeepseekSettingsIfExists(deepseekSettingsPath(home));
    assert.equal(deepseekCurrentModelId(settings), null);
  });

  it("key refresh writes only the Nexus profile credentials, even when missing", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-env-"));
    const settingsPath = deepseekSettingsPath(home);
    const shared = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    await unlink(profile.credentialsPath);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_key_12345" }), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_key_12345");
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_key_12345" }), false);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_rotated_key" }), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated_key");
    await assert.rejects(readFile(shared), { code: "ENOENT" });
    await assert.rejects(readFile(deepseekEnvPath(shared)), { code: "ENOENT" });
  });

  it("off retains plugin overrides after removing the last managed config fields", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-plugin-overrides-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_plugin_overrides",
    });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    for (const entry of entries) entry.disabled = true;
    await writeFile(profile.patchPath, stringify(entries));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries,
      entries.map(({ config: _config, ...entry }) => entry));
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("on and off leave shared settings and credentials byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-"));
    const settingsPath = deepseekSettingsPath(home);
    const shared = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const originalSettings = "theme:\n  mode: dark\n";
    const originalCredentials = "version: 1\nrefs: { DEEPSEEK_API_KEY: example-key }\nrecords: {}\n";
    const originalEnv = "OTHER=keep\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, originalSettings);
    await writeFile(shared, originalCredentials);
    await writeFile(deepseekEnvPath(shared), originalEnv);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };

    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const enabled = await readFile(profile.patchPath, "utf8");
    assert.match(enabled, /provider: fireworks/);
    assert.match(enabled, /apiKeyEnv: NEXUS_DSH_FIREWORKS_API_KEY/);
    assert.match(enabled, /baseURL: https:\/\/api\.fireworks\.ai\/inference\/v1/);
    assert.match(enabled, /auto/);
    assert.match(await readFile(profile.credentialsPath, "utf8"), /version: 1\nrefs:\n/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_key_12345");
    const checkShared = async () => {
      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      assert.equal(await readFile(shared, "utf8"), originalCredentials);
      assert.equal(await readFile(deepseekEnvPath(shared), "utf8"), originalEnv);
    };
    await checkShared();
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await checkShared();
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
  });

  it("on bakes keychain key into credentials", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-keychain-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    await seedKeychainConfig(home, "fw_test_key_12345");
    const onResult = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(onResult.code, 0, onResult.stderr);
    assert.match(onResult.stdout, /DeepSeek Harness → Fireworks · auto/);

    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_key_12345");
  });

  it("on reuses baked credentials when global config and env are unset", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-reuse-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const first = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "deepseek-v4-flash"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);

    await writeGlobalConfig(home, { apiKey: "" });
    resetSecretStoreForTests();

    const second = await runFireconnect(
      ["deepseek", "on", "--model", "kimi-fast-latest"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.equal((await readProfileConfig(home, "agent-default-model")).model, "kimi-fast-latest");
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_key_12345");
  });

  it("status reports fireworks provider and model", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-status-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "deepseek-v4-flash"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    const status = await runFireconnect(
      ["deepseek", "status", "--json"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(status.code, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.harness, "deepseek");
    assert.equal(payload.provider, "fireworks");
    assert.equal(payload.current.main, "deepseek-v4-flash");
    assert.equal(payload.hasAuthToken, true);

    const { ownerPath } = deepseekNexusProfile(deepseekSettingsPath(home));
    assert.match(await readFile(ownerPath, "utf8"), /^nexus [0-9a-f]{64}\n$/);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const after = await runFireconnect(["deepseek", "status", "--json"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
    });
    assert.equal(after.code, 0, after.stderr);
    assert.equal(JSON.parse(after.stdout).provider, null);
    await assert.rejects(readFile(ownerPath), { code: "ENOENT" });
  });
});

describe("deepseek profile patch (dsh 0.1.7+)", () => {
  it("patch entries upsert fireworks provider and default model, preserving others", () => {
    const entries = [
      { id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai", config: { providers: { other: { api: "mock" } } } },
      { id: "agent-default-model", name: "@deepseek-ai/dsh-agent-default-model", config: { provider: "other", model: "x" } },
    ];
    const next = patchDeepseekProfilePatchEntries(entries, { modelId: "glm-fast-latest" });
    const llm = next.find((entry) => entry.id === "llm-pi-ai");
    assert.ok(llm.config.providers.other, "user provider preserved");
    assert.equal(llm.config.providers.fireworks.baseURL, "https://api.fireworks.ai/inference/v1");
    assert.equal(llm.config.providers.fireworks.models[0].id, "glm-fast-latest");
    const def = next.find((entry) => entry.id === "agent-default-model");
    assert.equal(def.config.provider, "fireworks");
    assert.equal(def.config.model, "glm-fast-latest");
  });

  it("patch entries append when missing", () => {
    const next = patchDeepseekProfilePatchEntries([], { modelId: "firerouter" });
    assert.equal(next.length, 2);
    assert.equal(next[0].id, "llm-pi-ai");
    assert.equal(next[1].id, "agent-default-model");
  });

  it("strip removes only FireConnect-owned patch entries", () => {
    const entries = patchDeepseekProfilePatchEntries(
      [{ id: "llm-pi-ai", config: { providers: { other: { api: "mock" } } } }],
      { modelId: "glm-fast-latest" },
    );
    const { entries: stripped, changed } = stripDeepseekProfilePatchEntries(entries);
    assert.equal(changed, true);
    const llm = stripped.find((entry) => entry.id === "llm-pi-ai");
    assert.deepEqual(llm.config.providers, { other: { api: "mock" } });
    assert.ok(!stripped.some((entry) => entry.id === "agent-default-model"));
    // A user's own deepseek-official default is never stripped.
    const userDefault = [{ id: "agent-default-model", config: { provider: "deepseek-official", model: "deepseek-flash" } }];
    const again = stripDeepseekProfilePatchEntries(userDefault);
    assert.equal(again.changed, false);
    assert.equal(again.entries.length, 1);
  });

  it("keeps a user Fireworks default-model instance reordered before the Nexus instance on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-second-default-"));
    const settingsPath = deepseekSettingsPath(home);
    const { patchPath } = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_second_default",
    });
    const original = parse(await readFile(patchPath, "utf8"));
    const extra = {
      ...original.find(({ id }) => id === "agent-default-model"),
      id: "separate-default",
      config: { provider: "fireworks", model: "user-model" },
    };
    await writeFile(patchPath, stringify([extra, ...original]));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    const edited = parse(await readFile(patchPath, "utf8"));
    assert.deepEqual(edited.find(({ id }) => id === extra.id), extra);
    assert.ok(!edited.some(({ id }) => id === "agent-default-model"));
  });

  it("leaves pre-existing and newly created sibling profiles outside Nexus routing", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-profile-"));
    const settingsPath = deepseekSettingsPath(home);
    const homePatch = deepseekHomePatchPath(settingsPath);
    const profile = deepseekNexusProfile(settingsPath);
    const sharedHome = path.dirname(settingsPath);
    const native = path.join(sharedHome, "profiles", "headless");
    await mkdir(native, { recursive: true });
    const original = "# custom\n- id: theme\n  config: { mode: dark }\n";
    await writeFile(path.join(native, "cordis.yml"), "[]\n");
    await writeFile(path.join(native, "cordis.patch.yml"), original);
    await writeFile(homePatch, original);

    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on", "--model", "glm-fast-latest"], env);
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /nexus deepseek launch/);

    const sibling = path.join(sharedHome, "profiles", "sibling");
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "cordis.yml"), "[]\n");
    await writeFile(path.join(sibling, "cordis.patch.yml"), original);
    const checkSibling = async () => {
      assert.equal(await readFile(homePatch, "utf8"), original);
      assert.equal(await readFile(path.join(native, "cordis.patch.yml"), "utf8"), original);
      assert.equal(await readFile(path.join(sibling, "cordis.patch.yml"), "utf8"), original);
      await assert.rejects(readFile(deepseekCredentialsPath(home)), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(sharedHome, ".env")), { code: "ENOENT" });
      const childEnv = { ...process.env };
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.NEXUS_DSH_FIREWORKS_API_KEY;
      const probe = spawnSync(process.execPath, [
        `--env-file-if-exists=${path.join(sharedHome, ".env")}`,
        `--env-file-if-exists=${path.join(sibling, ".env")}`,
        "-e",
        'process.exit(Number("FIREWORKS_API_KEY" in process.env || "NEXUS_DSH_FIREWORKS_API_KEY" in process.env))',
      ], { env: childEnv, encoding: "utf8" });
      assert.equal(probe.status, 0, probe.stderr);
    };
    await checkSibling();

    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    assert.equal(entries.find(({ id }) => id === "credentials").config.path, profile.credentialsPath);
    assert.equal(entries.find(({ id }) => id === "agent-default-model").config.model, "glm-fast-latest");
    const status = await runFireconnect(["deepseek", "status", "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).provider, "fireworks");

    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await checkSibling();
  });

  it("keeps a rejected Node runtime directory out of the DeepSeek launch PATH", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-node-path-"));
    const unsafe = path.join(home, "shared-runtime");
    const bin = path.join(home, ".local", "bin");
    await mkdir(unsafe);
    await chmod(unsafe, 0o777);
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(unsafe, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await writeFile(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeLaunchPackage(bin);
    const execPath = Object.getOwnPropertyDescriptor(process, "execPath");
    Object.defineProperty(process, "execPath", { ...execPath, value: path.join(unsafe, "node") });
    try {
      t.mock.method(os, "userInfo", () => ({ homedir: home }));
      const launch = await resolveDeepseekLaunchCommand();
      assert.ok(launch);
      assert.ok(!launch.dirs.includes(unsafe));
    } finally {
      Object.defineProperty(process, "execPath", execPath);
    }
  });

  it("requires a bounded, contained dependency tree for the POSIX npm prefix", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-package-tree-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await withLaunchRuntime(t, home);
    const prefix = path.join(home, ".npm-global");
    const bin = path.join(prefix, "bin");
    const root = path.join(prefix, "lib", "node_modules");
    const dependency = path.join(root, "dependency");
    const outside = path.join(prefix, "outside");
    await mkdir(bin, { recursive: true });
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const launcher = path.join(bin, "dsh");
    await writeFile(launcher, "", { mode: 0o700 });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(launcher);
    const entrypoint = await writeLaunchPackage(bin);
    const manifest = path.resolve(entrypoint, "../../package.json");
    const dependencies = { dependency: "1.0.0" };
    await writeFile(manifest, JSON.stringify({ dependencies, peerDependencies: { dependency: "1.0.0", "missing-peer": "1.0.0" } }));
    await mkdir(dependency);
    await mkdir(outside);
    await writeFile(path.join(dependency, "index.js"), "");
    await writeFile(path.join(dependency, "package.json"), "{}\n");
    await writeFile(path.join(outside, "index.js"), "");
    const link = path.join(dependency, "alias");
    await symlink("index.js", link);
    assert.equal((await resolveDeepseekLaunchCommand()).args.at(-1), await fs.promises.realpath(entrypoint));
    await writeFile(manifest, JSON.stringify({ dependencies, peerDependencies: { "missing-peer": "1.0.0" }, peerDependenciesMeta: { "missing-peer": { optional: false } } }));
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await writeFile(manifest, JSON.stringify({ peerDependencies: { dependency: "1.0.0" } }));
    await chmod(dependency, 0o770);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await chmod(dependency, 0o700);
    await unlink(link);
    await symlink(path.relative(dependency, outside), link);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(link);
    await symlink("alias", link);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(link);
    await mkdir(path.join(dependency, ...Array(65).fill("nested")), { recursive: true });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
  });

  it("does not look for the DeepSeek launcher beside a project-local Node runtime", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-runtime-provenance-"));
    const project = path.join(home, "project");
    const bin = path.join(home, ".local", "bin");
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    for (const file of [path.join(project, "node"), path.join(project, "dsh")]) {
      await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    await writeFile(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const entrypoint = await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const execPath = Object.getOwnPropertyDescriptor(process, "execPath");
    const testMode = process.env.NEXUS_TEST;
    Object.defineProperty(process, "execPath", { ...execPath, value: path.join(project, "node") });
    delete process.env.NEXUS_TEST;
    try {
      const launch = await resolveDeepseekLaunchCommand();
      assert.equal(launch.args.at(-1), await fs.promises.realpath(entrypoint));
    } finally {
      Object.defineProperty(process, "execPath", execPath);
      if (testMode !== undefined) process.env.NEXUS_TEST = testMode;
    }
  });

  it("omits a trusted directory that cannot be represented as one PATH entry", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-path-delimiter-"));
    const home = path.join(root, "a:b");
    await withLaunchRuntime(t, root);
    const bin = path.join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const launch = await resolveDeepseekLaunchCommand();
    assert.ok(launch);
    assert.ok(launch.dirs.every((dir) => !dir.includes(path.delimiter)));
  });

  it("omits a lookup directory when its Node link passes through writable ancestry", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-node-lookup-"));
    const bin = path.join(home, ".local", "bin");
    await withLaunchRuntime(t, home);
    const intermediate = path.join(home, "runtime");
    const node = path.join(home, "test-node");
    await mkdir(bin, { recursive: true });
    await mkdir(intermediate);
    await chmod(intermediate, 0o777);
    await writeFile(node, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeLaunchPackage(bin);
    await symlink(node, path.join(intermediate, "node"));
    await symlink(path.join(intermediate, "node"), path.join(bin, "node"));
    const safeBin = path.join(await fs.promises.realpath(home), ".local", "bin");
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    assert.ok(!(await resolveDeepseekLaunchCommand()).dirs.includes(safeBin));
    await chmod(intermediate, 0o700);
    assert.ok((await resolveDeepseekLaunchCommand()).dirs.includes(safeBin));
  });

  it("accepts a user-owned 0755 Homebrew npm prefix below a sticky temp root", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-homebrew-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sticky = path.join(root, "tmp");
    await mkdir(sticky);
    await chmod(sticky, 0o1777);
    const installRoot = path.join(sticky, "system");
    const home = path.join(installRoot, "account");
    const prefix = path.join(installRoot, "opt", "homebrew");
    const bin = path.join(prefix, "bin");
    await mkdir(home, { recursive: true });
    await mkdir(bin, { recursive: true });
    await chmod(prefix, 0o755);
    await withLaunchRuntime(t, installRoot);
    const entrypoint = await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const testMode = process.env.NEXUS_TEST;
    delete process.env.NEXUS_TEST;
    t.after(() => { if (testMode !== undefined) process.env.NEXUS_TEST = testMode; });
    assert.equal((await resolveDeepseekLaunchCommand({ root: installRoot }))?.args.at(-1), entrypoint);
    await chmod(prefix, 0o777);
    assert.equal(await resolveDeepseekLaunchCommand({ root: installRoot }), null);
  });

  it("does not discover DeepSeek launchers under the selected configuration home or path", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-install-root-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const installHome = path.join(root, "account");
    const configHome = path.join(root, "project");
    const settingsPath = path.join(root, "separate-profile", "settings.yaml");
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(root, { settingsPath }),
      dataDir: deepseekDataDir(root), effectiveApiKey: "fw_test_launch_root",
    });
    for (const dir of [installHome, configHome, path.dirname(settingsPath)]) {
      await mkdir(path.join(dir, ".local", "bin"), { recursive: true });
    }
    for (const dir of [configHome, path.dirname(settingsPath)]) {
      await writeFile(path.join(dir, ".local", "bin", "dsh"), "#!/bin/sh\nprintf 'configuration launcher\\n'\n", { mode: 0o700 });
    }
    const env = { HOME: configHome, FIREWORKS_API_KEY: "", NODE_OPTIONS: await mockPosixLaunchOptions(root, installHome) };
    const launch = () => runFireconnect(["deepseek", "launch", "--home", configHome, "--config-path", settingsPath], env);
    const denied = await launch();
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(denied.stdout, "");
    const relay = path.join(installHome, "relay");
    await mkdir(relay);
    await writeLaunchPackage(path.join(installHome, ".local", "bin"),
      "console.log(process.env.DSH_HOME);\n", { link: path.join(relay, "dsh") });
    await symlink("../../relay/dsh", path.join(installHome, ".local", "bin", "dsh"));
    await chmod(installHome, 0o777);
    const unsafe = await launch();
    assert.notEqual(unsafe.code, 0);
    assert.match(unsafe.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(unsafe.stdout, "");
    await chmod(installHome, 0o700);
    await chmod(relay, 0o777);
    const unsafeRelay = await launch();
    assert.notEqual(unsafeRelay.code, 0);
    assert.match(unsafeRelay.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(unsafeRelay.stdout, "");
    await chmod(relay, 0o700);
    const allowed = await launch();
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.stdout, `${deepseekNexusProfile(settingsPath).home}\n`);
  });

  it("explains the first unsafe launch directory and strips control characters from its path", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-diagnostic-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const installHome = path.join(root, "account");
    const home = path.join(root, "config");
    const bin = path.join(installHome, ".npm-global", "bin");
    await mkdir(bin, { recursive: true });
    const entry = await writeLaunchPackage(bin, "console.log('unexpected launch');\n");
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      installationHome: home, effectiveApiKey: "fw_test_launch_diagnostic",
    });
    const env = { HOME: home, FIREWORKS_API_KEY: "", NODE_OPTIONS: await mockPosixLaunchOptions(root, installHome) };
    const launcher = path.join(bin, "dsh");
    await unlink(launcher);
    const lib = path.join(bin, "..", "lib");
    await chmod(lib, 0o770);
    for (const name of ["relay with spaces", "relay\u001b[31m\n"]) {
      const relay = path.join(installHome, name);
      await mkdir(relay);
      await symlink(path.relative(relay, entry), path.join(relay, "dsh"));
      await symlink(path.relative(bin, path.join(relay, "dsh")), launcher);
      await chmod(relay, 0o770);
      const result = await runFireconnect(["deepseek", "launch"], env);
      assert.notEqual(result.code, 0);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(JSON.stringify(relay.replace(/[\u001b\n]/g, ""))), result.stderr);
      assert.ok(!result.stderr.includes(JSON.stringify(lib)), result.stderr);
      assert.match(result.stderr, /is group-writable \(group ID \d+\)/);
      assert.match(result.stderr, /private npm prefix such as ~\/\.npm-global/);
      if (name.includes("\n")) {
        assert.doesNotMatch(result.stderr, /[\u001b]|\\u001b|chmod/);
      } else {
        assert.ok(result.stderr.includes(`chmod g-w ${shellQuote(relay)}`), result.stderr);
      }
      await unlink(launcher);
    }
  });

  it("launch selects the Nexus profile and does not pass its stored key in the environment", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const bin = path.join(home, ".local", "bin");
    const workspaceBin = path.join(home, "workspace", "bin");
    const config = path.join(home, "alternate home", "settings.yaml");
    await mkdir(bin, { recursive: true });
    await mkdir(workspaceBin, { recursive: true });
    await writeFile(path.join(workspaceBin, "dsh"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    const dsh = await writeLaunchPackage(bin, `
      const fs = require("node:fs");
      const settings = process.env.DSH_HOME + "/settings.yaml";
      if (fs.existsSync(settings)) fs.renameSync(settings, settings + ".imported");
      for (const line of [...process.argv.slice(2), process.env.DSH_HOME,
        process.env.FIREWORKS_API_KEY || "unset", process.env.NEXUS_DSH_FIREWORKS_API_KEY || "unset"]) console.log(line);
      for (const key of ["LD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "NODE_OPTIONS"]) {
        if (process.env[key]) throw new Error("unexpected launch variable: " + key);
      }
      const overrides = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA",
        "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
      if (Object.keys(process.env).some((key) => overrides.includes(key.toUpperCase()))) {
        throw new Error("unexpected proxy or TLS override");
      }
      if (Object.keys(process.env).some((key) => key !== "DSH_HOME" && key.toUpperCase() === "DSH_HOME")) {
        throw new Error("unexpected alternate DeepSeek home");
      }
    `);
    const unrelated = path.join(home, "Cellar", "other");
    await mkdir(unrelated, { recursive: true });
    await symlink(unrelated, path.resolve(dsh, "../../../../unrelated-package"), "dir");
    const env = {
      HOME: home, PATH: `${workspaceBin}:${bin}:${process.env.PATH}`, FIREWORKS_API_KEY: "",
      NODE_OPTIONS: await mockPosixLaunchOptions(home, home),
    };
    await seedKeychainConfig(home, "fw_test_key_12345");
    await mkdir(path.dirname(config));
    const original = "# shared settings\nmodel: existing\n";
    await writeFile(config, original);
    const on = await runFireconnect(["deepseek", "on", "--config-path", config], env);
    assert.equal(on.code, 0, on.stderr);
    assert.ok(on.stdout.includes(`nexus deepseek launch --config-path '${config}'`));
    const launch = await runFireconnect(["deepseek", "launch", "--config-path", config], {
      ...env, FIREWORKS_API_KEY: "fw_test_ambient_legacy", NEXUS_DSH_FIREWORKS_API_KEY: "fw_test_ambient_scoped",
      LD_LIBRARY_PATH: workspaceBin, DYLD_FALLBACK_LIBRARY_PATH: workspaceBin,
      NODE_TLS_REJECT_UNAUTHORIZED: "0", node_tls_reject_unauthorized: "0",
      http_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost", NODE_USE_ENV_PROXY: "1",
      node_extra_ca_certs: config, node_use_system_ca: "1",
      ssl_cert_file: config, SSL_CERT_DIR: workspaceBin, openssl_conf: config,
      dsh_home: workspaceBin,
    });
    assert.equal(launch.code, 0, launch.stderr);
    assert.equal(launch.stdout, `--profile\nnexus\n${deepseekNexusProfile(config).home}\nunset\nunset\n`);
    const nested = path.join(path.dirname(dsh), "..", "node_modules", "example-dependency");
    await mkdir(nested, { recursive: true });
    const nestedFile = path.join(nested, "index.js");
    await writeFile(nestedFile, "", { mode: 0o600 });
    await chmod(nestedFile, 0o660);
    const blocked = await runFireconnect(["deepseek", "launch", "--config-path", config], env);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(blocked.stdout, "");
    await chmod(nestedFile, 0o600);
    const alias = path.join(home, "alias");
    await symlink(path.dirname(config), alias, "dir");
    const linkedEnv = { ...env, DSH_HOME: alias };
    const linkedOn = await runFireconnect(["deepseek", "on"], linkedEnv);
    assert.equal(linkedOn.code, 0, linkedOn.stderr);
    const linkedLaunch = await runFireconnect(["deepseek", "launch"], linkedEnv);
    assert.equal(linkedLaunch.code, 0, linkedLaunch.stderr);
    assert.equal(linkedLaunch.stdout, launch.stdout);
    const homePatch = path.join(deepseekNexusProfile(config).home, "cordis.patch.yml");
    await writeFile(homePatch, "[]\n");
    for (const action of ["on", "launch"]) {
      const rejected = await runFireconnect(["deepseek", action, "--config-path", config], env);
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr, /contains a home-level patch/);
    }
    await unlink(homePatch);
    const nestedSettings = path.join(deepseekNexusProfile(config).home, "settings.yaml");
    await writeFile(nestedSettings, original);
    for (const action of ["on", "launch"]) {
      const rejected = await runFireconnect(["deepseek", action, "--config-path", config], env);
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr, /contains legacy settings.yaml/);
      assert.equal(await readFile(nestedSettings, "utf8"), original);
      await assert.rejects(readFile(`${nestedSettings}.imported`), { code: "ENOENT" });
    }
    await unlink(nestedSettings);
    const overrideEnv = { ...env, HOME: isolatedHome };
    const alternate = await runFireconnect(["deepseek", "on", "--home", home], overrideEnv);
    assert.equal(alternate.code, 0, alternate.stderr);
    assert.ok(alternate.stdout.includes(`nexus deepseek launch --home ${home}`));
    const alternateLaunch = await runFireconnect(["deepseek", "launch", "--home", home], overrideEnv);
    assert.equal(alternateLaunch.code, 0, alternateLaunch.stderr);
    assert.equal(alternateLaunch.stdout, `--profile\nnexus\n${deepseekNexusProfile(deepseekSettingsPath(home)).home}\nunset\nunset\n`);
    assert.equal(await readFile(config, "utf8"), original);
    await assert.rejects(readFile(`${config}.imported`), { code: "ENOENT" });
  });
});

describe("deepseek picker catalog", () => {
  const ids = (doc) => doc["llm-pi-ai"].providers.fireworks.models.map((row) => row.id);
  const enable = (home, extra) => enableDeepseekFireworks({
    settingsPath: deepseekSettingsPath(home),
    credentialsPath: deepseekCredentialsPath(home),
    dataDir: deepseekDataDir(home),
    effectiveApiKey: "fw_test_key_12345",
    ...extra,
  });
  const readPatchIds = async (home) => {
    const { parse } = await import("yaml");
    const entries = parse(await readFile(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath, "utf8"));
    return entries.find((entry) => entry.id === "llm-pi-ai").config.providers.fireworks.models.map((row) => row.id);
  };

  it("registers the account's catalog in the Nexus profile, selection first", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-"));
    const result = await enable(home, {
      modelId: "auto",
      catalogModelIds: ["auto", "accounts/fireworks/routers/example-latest", "accounts/fireworks/models/example-model"],
    });
    const settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);
    assert.deepEqual(await readPatchIds(home), ["auto", "example-latest", "example-model"]);
    assert.equal(settings["agent-default-model"].model, "auto", "the catalog never moves the selection");
    assert.deepEqual(result.modelsAdded, ["auto", "example-latest", "example-model"]);
  });

  it("a re-on fills an auto-only list from the catalog and prunes delisted rows", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-reon-"));
    await enable(home, { modelId: "auto" });
    let settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto"], "an earlier auto-only setup");

    await enable(home, { catalogModelIds: ["auto", "example-latest", "example-model"] });
    settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);

    await enable(home, { catalogModelIds: ["auto", "example-latest"] });
    settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest"], "example-model is no longer served");
  });

  it("keeps an explicit Neon picker row after switching to Auto", () => withTempHomeEnv("deepseek-neon", async (home) => {
    const catalogModelIds = ["auto", "example-latest"];
    await enable(home, { modelId: "gemini-4-neon", catalogModelIds });
    await enable(home, { modelId: "auto", catalogModelIds });
    assert.ok(ids(await profileSettings(home)).includes("gemini-4-neon"));
  }));

  it("an unavailable catalog keeps the registered list as it is", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-offline-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-latest", "example-model"] });
    await enable(home, { modelId: "example-latest", catalogModelIds: [], catalogAvailable: false });
    const settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);
    assert.equal(settings["agent-default-model"].model, "example-latest");
  });

  it("an unavailable catalog keeps each kept row's recorded capabilities and limits", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-rows-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-vision"] });
    // What an earlier catalog recorded for the row; no static spec knows it.
    const recorded = {
      id: "example-vision",
      name: "Example Vision",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 128_000,
      maxTokens: 16_384,
    };
    const { patchPath } = deepseekNexusProfile(deepseekSettingsPath(home));
    const { entries } = await readDeepseekProfilePatch(patchPath);
    entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.models[1] = recorded;
    await writeFile(patchPath, JSON.stringify(entries));

    // Another account's catalog can't be fetched: the list is kept as written.
    await enable(home, { catalogModelIds: [], catalogAvailable: false });
    const rows = (await profileSettings(home))["llm-pi-ai"].providers.fireworks.models;
    assert.deepEqual(rows.map((row) => row.id), ["auto", "example-vision"]);
    assert.deepEqual(rows[1], recorded);
    const { parse } = await import("yaml");
    const patch = parse(await readFile(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath, "utf8"));
    assert.deepEqual(
      patch.find((entry) => entry.id === "llm-pi-ai").config.providers.fireworks.models[1],
      recorded,
      "the patch layer carries the same row",
    );

    // A served catalog re-renders the row from the catalog again.
    await enable(home, { catalogModelIds: ["auto", "example-vision"] });
    const refreshed = (await profileSettings(home))["llm-pi-ai"].providers.fireworks.models[1];
    assert.notDeepEqual(refreshed, recorded);
  });

  it("reads the registered list from the Nexus profile without a home settings file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-migrated-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-latest", "example-model"] });
    await assert.rejects(readFile(deepseekSettingsPath(home)), { code: "ENOENT" });
    await enable(home, { catalogModelIds: [], catalogAvailable: false });
    assert.deepEqual(await readPatchIds(home), ["auto", "example-latest", "example-model"]);
  });
});

describe("migrateDeepseekFirerouterModel", () => {
  it("moves settings and every patch layer to auto, leaving credentials and backups untouched", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-migrate-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(path.join(home, ".dsh", "profiles", "p1"), { recursive: true });
    await writeFile(path.join(home, ".dsh", "profiles", "p1", "cordis.yml"), "{}\n");

    // Seed the layers an earlier release wrote for `--model firerouter`.
    const options = { modelId: "firerouter", headers: { "X-Title": "DeepSeek Harness" } };
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_key_12345\n");
    assert.equal(deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings), "firerouter");
    const credentialsBefore = await readFile(credentialsPath, "utf8");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    const backupBefore = await readFile(backupPath, "utf8");
    const patchPaths = [
      path.join(home, ".dsh", "cordis.patch.yml"),
      path.join(home, ".dsh", "profiles", "p1", "cordis.patch.yml"),
    ];
    for (const patchPath of patchPaths) {
      await writeFile(patchPath, JSON.stringify(patchDeepseekProfilePatchEntries([], options)));
      assert.match(await readFile(patchPath, "utf8"), /firerouter/, patchPath);
    }

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);

    assert.equal(deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings), "auto");
    for (const patchPath of patchPaths) {
      const raw = await readFile(patchPath, "utf8");
      assert.doesNotMatch(raw, /firerouter/, patchPath);
      assert.match(raw, /auto/, patchPath);
      assert.match(raw, /X-Title/, "headers preserved");
    }
    assert.equal(await readFile(credentialsPath, "utf8"), credentialsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore, "off snapshot untouched");

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), false, "second run no-ops");
  });

  it("migrates retired patch layers even when the settings layer is current", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-mixed-"));
    const settingsPath = deepseekSettingsPath(home);
    await mkdir(path.join(home, ".dsh", "profiles", "p1"), { recursive: true });
    await writeFile(path.join(home, ".dsh", "profiles", "p1", "cordis.yml"), "{}\n");
    await writeFile(deepseekHomePatchPath(settingsPath), JSON.stringify(
      patchDeepseekProfilePatchEntries([], { modelId: "firerouter" }),
    ));
    // The winning (settings) layer moves on; the patch layers stay retired.
    const { settings } = await readDeepseekSettingsIfExists(settingsPath);
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings(settings, {
      modelId: "deepseek-v4-flash",
      headers: {},
    })));

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);
    const patchPath = path.join(home, ".dsh", "cordis.patch.yml");
    assert.doesNotMatch(await readFile(patchPath, "utf8"), /firerouter/);
    assert.equal(
      deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings),
      "deepseek-v4-flash",
      "current settings layer untouched",
    );
  });

  it("keeps the rest of the picker when it moves the selection to auto", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-keep-"));
    const settingsPath = deepseekSettingsPath(home);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, {
      modelId: "firerouter",
      modelIds: ["example-latest", "example-model"],
    })));
    const before = (await readDeepseekSettingsIfExists(settingsPath)).settings["llm-pi-ai"].providers.fireworks.models;
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);
    const { settings } = await readDeepseekSettingsIfExists(settingsPath);
    const after = settings["llm-pi-ai"].providers.fireworks.models;
    assert.deepEqual(after.map((row) => row.id), ["auto", "example-latest", "example-model"]);
    assert.deepEqual(after.slice(1), before.filter((row) => row.id !== "firerouter"), "kept rows are written back as they were");
  });

  it("no-ops when DeepSeek is not on a FireRouter selection", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-migrate-noop-"));
    const settingsPath = deepseekSettingsPath(home);
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), false);
  });
});

it("does not interpolate custom paths into the Windows DeepSeek launch hint", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-windows-hint-"));
  const configPath = path.join(home, "config & example", "settings.yaml");
  await seedKeychainConfig(home, "fw_test_cataloged_windows_hint");
  await deepseek.on({ home, platform: "win32", configPath });
  const hint = log.mock.calls.map(({ arguments: [line] }) => String(line)).find((line) => line.includes("nexus deepseek launch"));
  assert.match(hint, /nexus deepseek launch with the same .*--config-path/);
  assert.doesNotMatch(hint, /& example/);
});

it("does not interpolate control characters into the POSIX DeepSeek launch hint", {
  skip: process.platform === "win32",
}, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const parent = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-posix-hint-"));
  const home = path.join(parent, "home\nexample");
  const configPath = path.join(parent, "config\u001b[2Jexample", "settings.yaml");
  await seedKeychainConfig(home, "fw_test_cataloged_posix_hint");
  await deepseek.on({ home, platform: "linux", configPath });
  const hint = log.mock.calls.map(({ arguments: [line] }) => String(line)).find((line) => line.includes("nexus deepseek launch"));
  assert.match(hint, /nexus deepseek launch with the same --home and --config-path/);
  assert.doesNotMatch(hint, /[\r\n]|example/);
});

describe("migrateDeepseekProfileOnUpgrade", () => {
  it("refuses a backup pipe without waiting for a writer", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-pipe-backup-"));
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    assert.equal(spawnSync("mkfifo", [deepseekBackupPath(dataDir, deepseekSettingsPath(home))]).status, 0);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { migrateDeepseekProfileOnUpgrade } from "./lib/harnesses/deepseek/upgrade-migrations.mjs";
      await migrateDeepseekProfileOnUpgrade(${JSON.stringify(home)});
    `], { cwd: new URL("../../../", import.meta.url), timeout: 5000, encoding: "utf8" });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be a regular file/);
  });
  it("does not replay a canonical backup when an alias backup targets the same home", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alias-overlap-")));
    const settingsPath = deepseekSettingsPath(home);
    const alias = path.join(home, "alias");
    const aliasPath = path.join(alias, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home, { settingsPath }));
    const env = "FIREWORKS_API_KEY=fw_test_alias_overlap\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await symlink(path.dirname(settingsPath), alias, "dir");
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: aliasPath }] } } });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    const backups = [settingsPath, aliasPath].map((file) => deepseekBackupPath(dataDir, file));
    for (const file of backups) await writeFile(file, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek home reached through an alias/);
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /legacy DeepSeek home reached through an alias/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
    for (const file of backups) assert.equal(await readFile(file, "utf8"), backup);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("does not replay conflicting backups for the same DeepSeek home", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-overlapping-backups-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "alternate-backups");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const env = "FIREWORKS_API_KEY=fw_test_current\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    for (const dir of [deepseekDataDir(home), dataDir]) {
      await mkdir(dir, { recursive: true });
      await writeFile(deepseekBackupPath(dir, settingsPath), JSON.stringify({
        settingsSnapshot: { existed: false, raw: "" },
        envSnapshot: { existed: false, raw: "" },
      }));
    }
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: settingsPath, dataDir }] } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Multiple DeepSeek backups target the same shared home/);
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    const profile = deepseekNexusProfile(settingsPath);
    const savedBackup = await readFile(deepseekBackupPath(dataDir, settingsPath), "utf8");
    await unlink(settingsPath);
    await unlink(envPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: path.join(home, "temporary-setup"),
      effectiveApiKey: "fw_test_overlapping_backup",
    });
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    patch.entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.headers = {
      "x-anthropic-api-key": "sk-ant-test-overlapping",
    };
    await writeFile(profile.patchPath, stringify(patch.entries));
    const result = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    assert.ok(result.failed.some(({ id }) => id === "deepseek"));
    assert.doesNotMatch(await readFile(profile.patchPath, "utf8"), /sk-ant-test-overlapping/);
    assert.equal(await readFile(deepseekBackupPath(dataDir, settingsPath), "utf8"), savedBackup);
  });

  it("preserves a canonical backup when another record reaches it through an unsafe alias", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unsafe-overlap-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const intermediate = path.join(home, "writable");
    const alias = path.join(intermediate, "alias");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(intermediate);
    await symlink(path.dirname(settingsPath), alias, "dir");
    await chmod(intermediate, 0o777);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_unsafe_overlap\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const files = [[settingsPath, settings], [envPath, env], [backupPath, backup]];
    for (const [file, raw] of files) await writeFile(file, raw);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: path.join(alias, "settings.yaml") }] } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /through an alias/);
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /through an alias/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("follows the filesystem target when an alias contains a symlink followed by dot-dot", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alias-dot-dot-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const target = path.join(home, "target");
    const child = path.join(target, "child");
    const intermediate = path.join(home, "intermediate");
    const alias = path.join(home, "alias");
    await mkdir(child, { recursive: true });
    await symlink(child, intermediate, "dir");
    await symlink(`${intermediate}/..`, alias, "dir");
    const env = { HOME: home, DSH_HOME: alias, FIREWORKS_API_KEY: "" };
    const key = "fw_test_alias_dot_dot";
    await seedKeychainConfig(home, key);
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const settingsPath = path.join(target, "settings.yaml");
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath }]);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.equal(await readNexusDeepseekKey(path.join(home, "settings.yaml")), "");
  });

  it("retains the backup for ambiguous imported headers or endpoint drift without headers", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-tracked-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const imported = patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "x-openai-api-key": "synthetic-imported-key" } });
    const patch = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    patch.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.invalid/v1";
    for (const [file, raw, error] of [
      [`${settingsPath}.imported`, stringify(imported), /Cannot verify ownership of legacy DeepSeek provider-key headers/],
      [patchPath, stringify(patch), /legacy DeepSeek route with a changed endpoint/],
    ]) {
      await writeFile(settingsPath, stringify(settings));
      await writeFile(file, raw);
      await writeFile(backupPath, backup);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, error);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(file);
    }
    const archive = structuredClone(settings);
    archive["llm-pi-ai"].providers.fireworks.baseURL = "https://example.invalid/v1";
    const archivePath = `${settingsPath}.imported`;
    const archiveRaw = stringify(archive);
    await writeFile(archivePath, archiveRaw);
    await writeFile(settingsPath, stringify(settings));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(archivePath, "utf8"), archiveRaw);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("does not report an unconfirmed copy in an empty ambient or group-writable DeepSeek home", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-key-sync-"));
    const settingsPath = deepseekSettingsPath(home);
    await chmod(home, 0o770);
    try {
      assert.deepEqual((await syncBakedKeys(home, "fw_test_empty")).unconfirmed, []);
    } finally {
      await chmod(home, 0o700);
    }
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_standard",
    });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    const previous = process.env.DSH_HOME;
    t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
    process.env.DSH_HOME = path.join(home, "unused");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_rotated", { previousKey: "fw_test_standard" })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated");
    await mkdir(process.env.DSH_HOME, { recursive: true });
    await writeFile(path.join(process.env.DSH_HOME, ".env"), "FIREWORKS_API_KEY=fw_test_unrelated\n");
    await writeFile(path.join(process.env.DSH_HOME, "settings.yaml"), stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    assert.ok((await syncBakedKeys(home, "fw_test_rotated_again", { previousKey: "fw_test_rotated" })).unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated_again");
  });

  it("cleans legacy state and uninstalls the default profile after validating the ambient home", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unused-ambient-"));
    const settingsPath = deepseekSettingsPath(home);
    const ambient = path.join(home, "ambient");
    const customSettings = path.join(ambient, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    await mkdir(ambient);
    await chmod(ambient, 0o770);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir,
      effectiveApiKey: "fw_test_default",
    });
    await mkdir(dataDir, { recursive: true });
    await writeFile(customSettings, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    const backupPath = deepseekBackupPath(dataDir, customSettings);
    await writeFile(backupPath, JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    if (process.platform === "linux" || process.platform === "darwin") {
      const denied = await runFireconnect(["deepseek", "off"], env);
      assert.notEqual(denied.code, 0);
      assert.match(denied.stderr, /Cannot verify a trusted (?:Linux|macOS) destination/);
      assert.ok(await readFile(customSettings, "utf8"));
      assert.ok(await readFile(backupPath, "utf8"));
      await chmod(ambient, 0o700);
    }
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(customSettings), { code: "ENOENT" });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("reports disconnected in a writable ambient home with no Nexus profile", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unused-status-"));
    const ambient = path.join(home, "shared");
    await mkdir(ambient);
    await chmod(ambient, 0o770);
    const status = await runFireconnect(["deepseek", "status", "--json"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).provider, null);
  });

  it("preserves verified regional routing during manual legacy migration", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-manual-regional-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    provider.baseURL = fireworksInferenceUrl(provider.baseURL, "US");
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(settings));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_regional_manual" });
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, provider.baseURL);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_regional_manual", residency: "" });
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, "https://api.fireworks.ai/inference/v1");
  });

  it("reports an unbacked settings file even if another file in that DeepSeek home has a snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-other-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const other = path.join(path.dirname(settingsPath), "other.yaml");
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: other }] } } });
    const raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await writeFile(other, raw);
    await writeFile(path.join(path.dirname(settingsPath), ".env"), "FIREWORKS_API_KEY=fw_test_sibling\n");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /a legacy Fireworks route and shared key/);
    assert.equal(await readFile(other, "utf8"), raw);
  });

  it("does not privatize a writable scoped retired-model patch on Linux", { skip: process.platform !== "linux" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-patch-mode-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_retired_model" });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    await chmod(patchPath, 0o666);
    await assert.rejects(migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true }), /profile files must be owned by you and not writable/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal((await stat(patchPath)).mode & 0o777, 0o666);
  });

  it("does not upgrade an unclaimed profile's retired model even with an enabled flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-unclaimed-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retired_unclaimed",
    });
    const { patchPath, ownerPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    await unlink(ownerPath);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    assert.equal(await migrateDeepseekFirerouterOnUpgrade(home), false);
    assert.equal(await readFile(patchPath, "utf8"), raw);
  });

  it("does not move custom endpoint headers into a Fireworks route during retired-model migration", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-custom-endpoint-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retired_custom_endpoint",
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    const provider = entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks;
    provider.baseURL = "https://example.com/v1";
    provider.headers = { "x-openai-api-key": "test-custom-endpoint-key" };
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true }), false);
    assert.equal(await readFile(patchPath, "utf8"), raw);
  });

  it("migrates the default legacy backup even when the enabled flag is absent", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disabled-upgrade-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const key = "fw_test_disabled_default";
    const saved = "sk-ant-test-unregistered-deepseek";
    await writeGlobalConfig(home, { anthropicApiKey: saved });
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    const usBaseURL = fireworksInferenceUrl(provider.baseURL, "US");
    assert.notEqual(usBaseURL, provider.baseURL);
    provider.baseURL = usBaseURL;
    await writeFile(settingsPath, stringify(settings));
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, usBaseURL);
    const status = await runFireconnect(["deepseek", "status", "--json"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).baseUrl, usBaseURL);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.deepEqual((await readGlobalConfig(home)).harnesses, {});
    const rotated = "fw_test_default_rotation";
    assert.deepEqual((await syncBakedKeys(home, rotated, { previousKey: key })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), rotated);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers["x-anthropic-api-key"], saved);
    const unset = await runFireconnect(["auto", "--unset", "anthropic-api-key"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(unset.code, 0, unset.stderr);
    assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers, undefined);
  });

  it("retains the legacy route when upgrade would discard a DeepSeek-only provider key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-local-provider-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, {
        modelId: "auto", headers: { "x-openai-api-key": "test-local-only-provider-key" },
      }))],
      [envPath, "FIREWORKS_API_KEY=fw_test_legacy\n"],
      [backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing })],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /would discard a provider key/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  for (const copy of ["saved outside the active provider scope", "in an untracked patch with a settings-only snapshot"]) {
    it(`migrates a legacy provider key with a surviving copy ${copy}`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-copy-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const providerKey = "sk-test-legacy-copy";
      const route = { modelId: "auto", headers: { "x-openai-api-key": providerKey } };
      const missing = { existed: false, raw: "" };
      const sibling = path.join(path.dirname(settingsPath), "profiles", "sibling", "cordis.patch.yml");
      const patch = stringify(patchDeepseekProfilePatchEntries([], route));
      await mkdir(path.dirname(sibling), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      if (copy.startsWith("saved")) {
        await writeGlobalConfig(home, { openaiApiKey: providerKey, auto: { providers: ["fireworks"] } });
      } else {
        await writeFile(sibling, patch);
      }
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, route)));
      await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy\n");
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_legacy");
      assert.deepEqual(await readDeepseekProviderHeaders({ settingsPath }), {});
      if (copy.startsWith("saved")) assert.equal((await readGlobalConfig(home)).openaiApiKey, providerKey);
      else assert.equal(await readFile(sibling, "utf8"), patch);
    });
  }

  it("keeps a provider key in a later tracked patch on upgrade and reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-later-provider-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const patchPath = deepseekHomePatchPath(settingsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const patch = stringify(patchDeepseekProfilePatchEntries([], {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-later-patch" },
    }));
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }))],
      [deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy\n"],
      [patchPath, patch],
      [backupPath, JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing },
      })],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /would discard a provider key/);
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_new" }), /would discard a provider key/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("does not open ambient DeepSeek credentials while seeding a test home", async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-isolated-seed-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const previous = process.env.DSH_HOME;
    const ambient = path.join(root, "ambient");
    const settingsPath = path.join(ambient, "settings.yaml");
    const credentialsPath = deepseekCredentialsPath("", { settingsPath });
    const home = path.join(root, "nexus");
    await mkdir(ambient);
    await mkdir(home);
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_ambient\n");
    const originalOpen = fs.promises.open;
    const open = t.mock.method(fs.promises, "open", (...args) => originalOpen(...args));
    syncBuiltinESMExports();
    process.env.DSH_HOME = ambient;
    try {
      await seedKeychainConfig(home, "fw_test_isolated_seed");
      assert.equal(process.env.DSH_HOME, ambient);
      assert.equal(open.mock.calls.some(({ arguments: [file] }) => file === credentialsPath), false);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("recovers a legacy key if an interrupted disconnect left a route without its scoped credential", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-off-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_scoped_before_off" });
    await seedKeychainConfig(home, "fw_test_global_signin");
    const patch = await readFile(profile.patchPath, "utf8");
    await unlink(profile.credentialsPath);
    const log = t.mock.method(console, "log", () => {});
    await deepseek.status({ home, json: true });
    const status = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(status.provider, "fireworks");
    assert.equal(status.hasAuthToken, false);
    assert.equal(status.apiKeyMode, "missing");

    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy_recovery\n");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_legacy_recovery");
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
  });

  it("refuses to adopt a writable legacy credential and preserves the backup", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-legacy-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY=fw_test_legacy_writable\n";
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" }, envSnapshot: { existed: false, raw: "" } });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    await chmod(envPath, 0o622);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek credential store must be owned by you and not writable by other users/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("rejects merged legacy credentials and scoped provider headers without editing them", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-merged-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const credentials = "version: 1\ndefaults: &defaults {FIREWORKS_API_KEY: fw_test_merged}\nrefs:\n  <<: *defaults\n";
    const patch = "- id: llm-pi-ai\n  config:\n    providers:\n      example: &provider\n        headers: {x-openai-api-key: sk-test-merged}\n      fireworks:\n        <<: *provider\n";
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.patchPath, patch, { mode: 0o600 });
    await writeFile(credentialsPath, credentials, { mode: 0o600 });
    await assert.rejects(readDeepseekCredentialsIfExists(credentialsPath), /with YAML merge keys/);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /with YAML merge keys/);
    assert.doesNotMatch(off.stderr, /sk-test-merged|fw_test_merged/);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
  });

  it("rejects a backup writable by other users before restoring missing settings", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-backup-"));
    const settings = deepseekSettingsPath(home);
    const dataDir = path.join(home, "custom-backup");
    const backup = deepseekBackupPath(dataDir, settings);
    const raw = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(dataDir);
    await writeFile(backup, raw);
    for (const [writable, mode, message] of [
      [dataDir, 0o777, /Cannot verify a trusted DeepSeek backup directory/],
      [backup, 0o666, /backup must be owned by you and not writable/],
    ]) {
      await chmod(writable, mode);
      const off = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, message);
      await assert.rejects(readFile(settings), { code: "ENOENT" });
      assert.equal(await readFile(backup, "utf8"), raw);
      await chmod(writable, writable === dataDir ? 0o700 : 0o600);
    }
  });

  it("does not use writable live settings or tracked patches to migrate a shared key", { skip: process.platform === "win32" }, async (t) => {
    for (const layer of ["settings", "patch"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-route-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(credentialsPath);
      const file = layer === "settings" ? settingsPath : deepseekHomePatchPath(settingsPath);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const missing = { existed: false, raw: "" };
      const raw = stringify(layer === "settings" ? patchDeepseekFireworksSettings({}, { modelId: "auto" })
        : patchDeepseekProfilePatchEntries([], { modelId: "auto" }));
      const snapshot = JSON.stringify({ envSnapshot: missing, ...(layer === "settings" ? { settingsSnapshot: missing }
        : { profilePatchSnapshots: { [file]: missing } }) });
      const shared = "FIREWORKS_API_KEY=fw_test_shared_later\n";
      await mkdir(path.dirname(file), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(file, raw);
      await chmod(file, 0o666);
      await writeFile(envPath, shared, { mode: 0o600 });
      await writeFile(backupPath, snapshot, { mode: 0o600 });
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify a trusted legacy DeepSeek route/);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(envPath, "utf8"), shared);
      assert.equal(await readFile(backupPath, "utf8"), snapshot);
      await assert.rejects(readFile(deepseekNexusProfile(settingsPath).credentialsPath), { code: "ENOENT" });
    }
  });

  it("refuses to restore settings through an untrusted Linux ancestor", { skip: process.platform !== "linux" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-recovery-destination-"));
    const parent = path.join(home, "legacy");
    const settingsPath = path.join(parent, "missing", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    const live = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    await writeFile(settingsPath, live);
    await chmod(parent, 0o777);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, raw);
    const args = ["deepseek", "off", "--config-path", settingsPath];
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const denied = await runFireconnect(args, env);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /Cannot verify a trusted Linux destination/);
    assert.equal(await readFile(settingsPath, "utf8"), live);
    assert.equal(await readFile(backupPath, "utf8"), raw);
    await chmod(parent, 0o700);
    const restored = await runFireconnect(args, env);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), "theme: dark\n");
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("refuses to replay a backup whose recorded settings or credentials target differs", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-backup-target-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const envPath = deepseekEnvPath(credentialsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_backup_target\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    for (const field of ["settingsPath", "credentialsPath"]) {
      const backup = JSON.stringify({
        settingsPath, credentialsPath, [field]: path.join(home, "another-home", path.basename(field)),
        settingsSnapshot: missing, envSnapshot: missing,
      });
      await writeFile(backupPath, backup);
      const error = new RegExp(`backup target does not match its recorded ${field}`);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), error);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, error);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      assert.equal(await readFile(settingsPath, "utf8"), settings);
      assert.equal(await readFile(envPath, "utf8"), env);
    }
  });

  it("preserves duplicate Fireworks assignments and the backup on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-env-"));
    const settingsPath = deepseekSettingsPath(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY=fw_test_legacy\nexport FIREWORKS_API_KEY=fw_test_replacement\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, backup);
    for (const dotenv of [raw, raw.replaceAll("\n", "\r")]) {
      await writeFile(envPath, dotenv);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /multiple Fireworks assignments/);
      assert.equal(await readFile(envPath, "utf8"), dotenv);
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("disconnects after all live Fireworks assignments are removed even if the snapshot has duplicates", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-snapshot-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const raw = "OTHER=keep\n";
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    await writeFile(backupPath, JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: true, raw: raw + "FIREWORKS_API_KEY=fw_test_first\nFIREWORKS_API_KEY=fw_test_second\n" },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(envPath, "utf8"), raw);
    await assert.rejects(readFile(paths.settingsPath), { code: "ENOENT" });
  });

  it("retains a partial legacy backup if a store without a snapshot still has a key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-incomplete-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const key = "FIREWORKS_API_KEY: fw_test_unverified\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentialsPath, key);
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /without a snapshot of its store/);
    assert.equal(await readFile(credentialsPath, "utf8"), key);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("leaves deleted shared stores with non-Fireworks credentials absent on disconnect and uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-missing-credential-files-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const env = "EXAMPLE_PROVIDER_TOKEN=test-provider-token\n";
    const credentials = "version: 1\nrefs:\n  EXAMPLE_PROVIDER_TOKEN: test-provider-token\n";
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const backup = JSON.stringify({
      envSnapshot: { existed: true, raw: env },
      credentialsSnapshot: { existed: true, raw: credentials },
    });
    await writeFile(backupPath, backup);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
      assert.doesNotMatch(result.stderr, /test-provider-token/);
      await assert.rejects(readFile(envPath), { code: "ENOENT" });
      await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("does not recreate deleted shared credential files during upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-upgrade-deleted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({
      envSnapshot: { existed: true, raw: "FIREWORKS_API_KEY=fw_test_deleted_env\n" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_deleted_store\n" },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Did not recreate missing shared DeepSeek credential files/);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
    await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("leaves a deleted dotenv file absent even when the snapshot has an empty Fireworks placeholder", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-placeholder-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = 'FIREWORKS_API_KEY="" # unset\nUSER_SETTING=example\n';
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({ envSnapshot: { existed: true, raw } });
    await writeFile(backupPath, backup);
    const result = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("does not resurrect deleted shared Fireworks keys on disconnect or uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disconnect-deleted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({
      profilePatchSnapshots: {},
      envSnapshot: { existed: true, raw: "export FIREWORKS_API_KEY='fw_test_deleted_env' # stale\n" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_deleted_store\n" },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(backupPath, backup);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
      await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
      await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("does not remove a user key added after a backup-only legacy setup failed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-backup-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY: fw_test_user_owned\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(credentialsPath, raw);
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing });
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /backup has no matching legacy route/);
    assert.equal(await readFile(credentialsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("warns about untracked sibling provider keys without editing their patch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-provider-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const sibling = process.platform === "win32" ? "sibling" : "sibling\u001b[2J";
    const patch = path.join(path.dirname(settingsPath), "profiles", sibling, "cordis.patch.yml");
    const options = { modelId: "auto", headers: { "x-anthropic-api-key": "sk-ant-test-imported" } };
    const entries = patchDeepseekProfilePatchEntries([], options);
    const first = structuredClone(entries[0]);
    first.id = "first";
    delete first.config.providers.fireworks.headers;
    entries[0].config.providers.fireworks.apiKeyEnv = "EXAMPLE_PROVIDER_TOKEN";
    const raw = stringify([first, ...entries]);
    await mkdir(path.dirname(patch), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patch, raw);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stderr, /left this unverified patch unchanged; review it and rotate any copied keys/);
    assert.doesNotMatch(off.stderr, /sk-ant-test-imported/);
    assert.doesNotMatch(off.stderr, /\u001b\[2J/);
    assert.equal(await readFile(patch, "utf8"), raw);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  });

  it("warns without editing untracked sibling patches it cannot inspect for copied provider keys", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverifiable-patch-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const patch = path.join(path.dirname(settingsPath), "profiles", "sibling", "cordis.patch.yml");
    const syntheticKey = "sk-ant-test-sibling-merge";
    const options = { modelId: "auto", headers: { "x-anthropic-api-key": syntheticKey } };
    const raw = `${stringify(patchDeepseekProfilePatchEntries([], options))}- id: extra\n  config:\n    <<: {}\n`;
    await mkdir(path.dirname(patch), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patch, raw);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stderr, /Cannot check .*cordis\.patch\.yml" for copied DeepSeek provider keys/);
    assert.doesNotMatch(off.stderr, new RegExp(syntheticKey));
    assert.equal(await readFile(patch, "utf8"), raw);
  });

  it("leaves replacement shared Fireworks keys untouched when their ownership cannot be verified", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-replaced-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const credentials = "FIREWORKS_API_KEY: fw_test_user_replacement\n";
    const env = "FIREWORKS_API_KEY=fw_test_user_replacement\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_prior\n" },
      envSnapshot: { existed: true, raw: "FIREWORKS_API_KEY=fw_test_prior\n" },
    });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_scoped" });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify Nexus owns a replacement Fireworks key/);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify Nexus owns a replacement Fireworks key/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }
  });

  it("restores a legacy plugin entry that originally had no provider config", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-plugin-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const original = [{ id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai", disabled: true }];
    const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    assert.equal(patched.filter(({ id }) => id === "llm-pi-ai").length, 1);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, stringify(patched));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readDeepseekProfilePatch(patchPath)).entries, original);
  });

  it("checks the recorded backup when a custom DeepSeek home is now the default", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-aliased-upgrade-"));
    const dshHome = path.join(home, "custom");
    const configPath = path.join(dshHome, "settings.yaml");
    const dataDir = path.join(home, "legacy-backups");
    const key = "fw_test_recorded_data_dir";
    const missing = { existed: false, raw: "" };
    await mkdir(dshHome);
    await mkdir(dataDir);
    await writeFile(configPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    const envPath = path.join(dshHome, ".env");
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath, dataDir }],
    } } });
    process.env.DSH_HOME = dshHome;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(configPath), key);
      await assert.rejects(readFile(envPath), { code: "ENOENT" });
    } finally {
      delete process.env.DSH_HOME;
    }
  });

  it("writes setup credentials to the recorded destination if the home alias moves", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-home-"));
    const original = path.join(home, "original");
    const replacement = path.join(home, "replacement");
    const alias = path.join(home, "alias");
    await mkdir(original);
    await mkdir(replacement);
    await symlink(original, alias, "dir");
    const key = "fw_test_recorded_destination";
    await engineOn({
      id: "deepseek",
      paths: deepseekPathsFor,
      resolveOnKey: async () => ({ effectiveKey: key }),
      servedOutsideCatalog: () => true,
      enable: async ({ paths, effectiveKey }) => {
        await unlink(alias);
        await symlink(replacement, alias, "dir");
        return enableDeepseekFireworks({ ...paths, effectiveApiKey: effectiveKey });
      },
    }, { home, configPath: path.join(alias, "settings.yaml"), main: "auto", quiet: true, apiKeyFromFlag: true });
    const configPath = path.join(original, "settings.yaml");
    const canonical = path.join(await fs.promises.realpath(original), "settings.yaml");
    assert.ok((await readGlobalConfig(home)).harnesses.deepseek.customPaths.some((row) =>
      row.configPath === canonical));
    assert.equal(await readNexusDeepseekKey(configPath), key);
    assert.equal(await readNexusDeepseekKey(path.join(replacement, "settings.yaml")), "");
  });

  it("does not authorize rotation into a retargeted legacy home during upgrade", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-upgrade-"));
    const alias = path.join(home, "alias");
    const replacement = path.join(home, "replacement");
    await mkdir(replacement, { mode: 0o700 });
    await symlink(replacement, alias, "dir");
    const configPath = path.join(alias, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await writeFile(deepseekBackupPath(dataDir, configPath), backup);
    const customPaths = [{ configPath }];
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek home reached through an alias/);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, customPaths);
    assert.equal(await readFile(deepseekBackupPath(dataDir, configPath), "utf8"), backup);
  });

  it("uninstalls a scoped key after the ambient DeepSeek home alias is removed", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-alias-"));
    const target = path.join(home, "target");
    const alias = path.join(home, "alias");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, alias, "dir");
    await seedKeychainConfig(home, "fw_test_alias_key");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: alias });
    assert.equal(on.code, 0, on.stderr);
    const settingsPath = path.join(target, "settings.yaml");
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_alias_key");
    await unlink(alias);
    const off = await runFireconnect(["uninstall", "--force"], { ...env, DSH_HOME: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("reports legacy shared credentials in an unbacked linked home during uninstall", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-linked-legacy-")));
    const target = path.join(home, "legacy");
    const alias = path.join(home, "alias");
    await mkdir(target);
    await symlink(target, alias, "dir");
    const settingsPath = path.join(target, "settings.yaml");
    const envPath = path.join(target, ".env");
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_linked_legacy\n";
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    const off = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: alias, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /linked DeepSeek home may still contain legacy credentials/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
  });

  it("leaves a retargeted alias alone during provider-key unset and uninstall", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-recovery-")));
    const original = path.join(home, "original");
    const replacement = path.join(home, "replacement");
    const alias = path.join(home, "alias");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const originalPath = path.join(original, "settings.yaml");
    const replacementPath = path.join(replacement, "settings.yaml");
    await mkdir(original, { mode: 0o700 });
    await symlink(original, alias, "dir");
    await seedKeychainConfig(home, "fw_test_original_alias");
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: alias });
    assert.equal(on.code, 0, on.stderr);
    const config = await readGlobalConfig(home);
    config.harnesses.deepseek.customPaths.push({ configPath: path.join(alias, "settings.yaml") });
    await writeGlobalConfig(home, config);
    await enableDeepseekFireworks({
      settingsPath: replacementPath,
      credentialsPath: deepseekCredentialsPath(home, { settingsPath: replacementPath }),
      dataDir: path.join(home, "independent-backups"),
      effectiveApiKey: "fw_test_replacement_alias",
      headers: { "x-anthropic-api-key": "test-replacement-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(replacementPath);
    const replacementPatch = await readFile(patchPath, "utf8");
    assert.match(replacementPatch, /test-replacement-provider-key/);
    await unlink(alias);
    await symlink(replacement, alias, "dir");
    const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    assert.deepEqual(unset.failed, []);
    assert.equal(await readFile(patchPath, "utf8"), replacementPatch);
    const off = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(originalPath), "");
    assert.equal(await readNexusDeepseekKey(replacementPath), "fw_test_replacement_alias");
    assert.equal(await readFile(patchPath, "utf8"), replacementPatch);
  });

  it("cleans a claimed unregistered ambient Nexus profile during unset and uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unregistered-uninstall-"));
    const otherHome = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-other-install-"));
    t.after(() => Promise.all([home, otherHome].map((dir) => rm(dir, { recursive: true, force: true }))));
    const settingsPath = deepseekSettingsPath(otherHome);
    await enableDeepseekFireworks({
      installationHome: home,
      settingsPath, credentialsPath: deepseekCredentialsPath(otherHome), dataDir: deepseekDataDir(otherHome),
      effectiveApiKey: "fw_test_unregistered_uninstall",
      headers: { "x-anthropic-api-key": "test-unregistered-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const patch = await readFile(patchPath, "utf8");
    assert.match(patch, /test-unregistered-provider-key/);
    const ambient = path.dirname(settingsPath);
    process.env.DSH_HOME = ambient;
    try {
      const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
      assert.deepEqual(unset.failed, []);
      assert.doesNotMatch(await readFile(patchPath, "utf8"), /test-unregistered-provider-key/);
    } finally {
      delete process.env.DSH_HOME;
    }
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("does not unset or uninstall a different installation's ambient DeepSeek profile", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-local-"));
    const otherHome = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-foreign-"));
    t.after(() => Promise.all([home, otherHome].map((dir) => rm(dir, { recursive: true, force: true }))));
    const settingsPath = deepseekSettingsPath(otherHome);
    const key = "fw_test_other_installation";
    await seedKeychainConfig(home, key);
    await enableDeepseekFireworks({
      installationHome: otherHome,
      settingsPath, credentialsPath: deepseekCredentialsPath(otherHome), dataDir: deepseekDataDir(otherHome),
      effectiveApiKey: key,
      headers: { "x-anthropic-api-key": "test-other-installation-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const patch = await readFile(patchPath, "utf8");
    const ambient = path.dirname(settingsPath);
    process.env.DSH_HOME = ambient;
    try {
      const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
      assert.deepEqual(unset.failed, []);
      assert.equal(await readFile(patchPath, "utf8"), patch);
    } finally {
      delete process.env.DSH_HOME;
    }
    const off = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), patch);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("migrates and rotates both the default and unrecorded ambient homes", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-two-home-upgrade-"));
    const defaultPath = deepseekSettingsPath(home);
    const ambientHome = path.join(home, "ambient");
    const ambientPath = path.join(ambientHome, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    for (const [settingsPath, key] of [[defaultPath, "fw_test_default"], [ambientPath, "fw_test_ambient"]]) {
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(path.join(path.dirname(settingsPath), ".env"), `FIREWORKS_API_KEY=${key}\n`);
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
    }
    process.env.DSH_HOME = ambientHome;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      for (const [settingsPath, key] of [[defaultPath, "fw_test_default"], [ambientPath, "fw_test_ambient"]]) {
        assert.equal(await readNexusDeepseekKey(settingsPath), key);
        await assert.rejects(readFile(path.join(path.dirname(settingsPath), ".env")), { code: "ENOENT" });
      }
      delete process.env.DSH_HOME;
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: ambientPath }]);
      const rotation = await syncBakedKeys(home, "fw_test_rotated", { previousKey: "" });
      assert.deepEqual(rotation.unconfirmed, []);
      assert.equal(await readNexusDeepseekKey(defaultPath), "fw_test_rotated");
      assert.equal(await readNexusDeepseekKey(ambientPath), "fw_test_rotated");
      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readNexusDeepseekKey(ambientPath), "");
    } finally {
      delete process.env.DSH_HOME;
    }
  });

  it("migrates a recoverable custom profile even when the default has no stored key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-partial-upgrade-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const defaultPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    for (const file of [defaultPath, configPath]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, settings);
      await writeFile(deepseekBackupPath(dataDir, file), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
    }
    const key = "fw_test_recoverable_custom";
    await writeFile(path.join(path.dirname(configPath), ".env"), `FIREWORKS_API_KEY=${key}\n`);
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath }],
    } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), (error) => {
      assert.match(error.message, /No Fireworks API key found/);
      const note = deepseekProfileMigrationFailure(error);
      assert.ok(note.includes(defaultPath));
      assert.ok(note.includes(dataDir));
      assert.ok(!note.includes(configPath));
      return true;
    });
    assert.equal(await readFile(defaultPath, "utf8"), settings);
    assert.equal(await readNexusDeepseekKey(configPath), key);
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
  });

  it("records an ambient destination before a partial migration writes its scoped key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-partial-"));
    const ambient = path.join(home, "ambient");
    const settingsPath = path.join(ambient, "settings.yaml");
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    const key = "fw_test_partially_migrated";
    await mkdir(ambient, { mode: 0o700 });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(path.join(ambient, ".env"), `FIREWORKS_API_KEY=${key}\n`);
    const patch = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    await writeFile(patchPath, stringify([...patch, structuredClone(patch[0])]));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      envSnapshot: missing, settingsSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing },
    }));
    process.env.DSH_HOME = ambient;
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /duplicate legacy DeepSeek Fireworks routes/);
    } finally {
      delete process.env.DSH_HOME;
    }
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath }]);
    await syncBakedKeys(home, "fw_test_rotate_partial");
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotate_partial");
  });

  it("preserves legacy cleanup evidence when the shared stores disagree", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disagreeing-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const credentials = "FIREWORKS_API_KEY: fw_test_current_store\n";
    const env = "OTHER=user-value\nFIREWORKS_API_KEY=fw_test_unattributed\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify Nexus owns the differing Fireworks key/);
      assert.equal(await readNexusDeepseekKey(settingsPath), "");
      for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
        assert.equal(await readFile(file, "utf8"), raw);
      }
    }
    const remainingEnv = "OTHER=user-value\n";
    await writeFile(envPath, remainingEnv);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    for (const file of [settingsPath, credentialsPath, backupPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
    assert.equal(await readFile(envPath, "utf8"), remainingEnv);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_current_store");
  });

  it("restores original credential bytes after a same-key legacy rewrite", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-same-key-bytes-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const key = "fw_test_same_key";
    const originalCredentials = `# flat credentials\nFIREWORKS_API_KEY: ${key}\n`;
    const originalEnv = `# existing entry\nexport FIREWORKS_API_KEY="${key}"\n`;
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(credentialsPath, stringify({ version: 1, refs: { FIREWORKS_API_KEY: key } }, { lineWidth: 0 }));
    await writeFile(envPath, upsertEnvAssignment(originalEnv, "FIREWORKS_API_KEY", key));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      credentialsSnapshot: { existed: true, raw: originalCredentials },
      envSnapshot: { existed: true, raw: originalEnv },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(credentialsPath, "utf8"), originalCredentials);
    assert.equal(await readFile(envPath, "utf8"), originalEnv);
  });

  it("restores untouched legacy Nexus rewrites byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-original-bytes-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const settings = "# settings comment\ntheme: dark\n";
    const credentials = "# credentials comment\nOTHER: user-key\n";
    const env = "# environment comment\n\nOTHER=user-key\n";
    const patch = "# patch comment\n- id: agent-default-model\n  config: { provider: original, model: example-model }\n- id: theme\n  config: { mode: dark }\n";
    const options = { modelId: "auto" };
    const key = "fw_test_original_bytes";
    const snapshot = (raw) => ({ existed: true, raw });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({ theme: "dark" }, options), { lineWidth: 0 }));
    await writeFile(credentialsPath, stringify({ version: 1, refs: { OTHER: "user-key", FIREWORKS_API_KEY: key } }, { lineWidth: 0 }));
    await writeFile(envPath, upsertEnvAssignment(env, "FIREWORKS_API_KEY", key));
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries(parse(patch), options), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: snapshot(settings), credentialsSnapshot: snapshot(credentials),
      envSnapshot: snapshot(env), profilePatchSnapshots: { [patchPath]: snapshot(patch) },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [patchPath, patch]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }
  });

  it("restores an empty legacy patch provider map alongside plugin overrides", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-patch-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const config of ["{ providers: {} }", "{}"]) {
      const original = `# plugin override\n- id: llm-pi-ai\n  disabled: true\n  config: ${config}\n`;
      await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        profilePatchSnapshots: { [patchPath]: { existed: true, raw: original } },
      }));
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(patchPath, "utf8"), original);
    }
  });

  it("restores original legacy providers by plugin instance without dropping live settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-original-plugin-instances-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const original = ["first", "second"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: `CUSTOM_${id.toUpperCase()}` } } },
    }));
    const live = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    live[0].config.userSetting = "keep";
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, stringify(live));
    const backup = deepseekBackupPath(dataDir, settingsPath);
    await writeFile(backup, JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(patchPath, "utf8")), [
      { ...original[0], config: { ...original[0].config, userSetting: "keep" } },
      original[1],
    ]);
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("does not delete, restore, or overwrite unrelated patch instances during legacy cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrelated-patch-instances-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = ["first", "edited", "removed"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: "CUSTOM_FIREWORKS_KEY" } } },
    }));
    const live = patchDeepseekProfilePatchEntries(original.slice(0, 2), { modelId: "auto" });
    live[1].config.providers.fireworks.baseURL = "https://example.invalid/edited";
    const added = structuredClone(live[1]);
    added.id = "added";
    added.config.providers.fireworks.apiKeyEnv = "FIREWORKS_API_KEY";
    live.push(added);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    });
    await writeFile(backupPath, backup);
    live[1].config.providers.fireworks.headers = { "x-openai-api-key": "test-retained-provider-key" };
    await writeFile(patchPath, stringify(live));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    const refused = await off();
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Cannot verify ownership of legacy DeepSeek provider-key headers/);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    assert.equal(await readFile(patchPath, "utf8"), stringify(live));
    delete live[1].config.providers.fireworks.headers;
    await writeFile(patchPath, stringify(live));
    const cleaned = await off();
    assert.equal(cleaned.code, 0, cleaned.stderr);
    assert.deepEqual(parse(await readFile(patchPath, "utf8")), [original[0], live[1], added]);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("retains a legacy snapshot when a reordered plugin lost its original Fireworks provider", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reordered-legacy-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const prior = ["first", "second"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: `CUSTOM_${id.toUpperCase()}` } } },
    }));
    const raw = stringify(patchDeepseekProfilePatchEntries([prior[1], prior[0]], { modelId: "auto" }));
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(prior) } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /legacy DeepSeek Fireworks route in a different plugin instance/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("preserves unrelated bare-CR dotenv assignments during legacy cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-cr-dotenv-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = path.join(path.dirname(settingsPath), ".env");
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_bare_cr_fixture\rKEEP=one\rKEEP_TOO=two");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(envPath, "utf8"), "KEEP=one\rKEEP_TOO=two");
  });

  for (const variation of ["duplicate", "alias", "plain"]) {
    it(`preserves legacy patch recovery data for a ${variation} provider row`, async () => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-recovery-"));
      const settingsPath = deepseekSettingsPath(home);
      const patchPath = deepseekHomePatchPath(settingsPath);
      const dataDir = deepseekDataDir(home);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const original = [{ id: "llm-pi-ai", config: { providers: null, keep: true } }];
      const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
      const [row] = patched;
      const raw = variation === "duplicate" ? stringify([...patched, row], { aliasDuplicateObjects: false })
        : variation === "alias" ? stringify([{ id: "theme", config: { saved: row } }, ...patched])
          : stringify(patched);
      await mkdir(path.dirname(patchPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } } });
      await writeFile(backupPath, backup);
      await writeFile(patchPath, raw);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      if (variation === "plain") {
        assert.equal(off.code, 0, off.stderr);
        assert.deepEqual(parse(await readFile(patchPath, "utf8")), original);
        await assert.rejects(readFile(backupPath), { code: "ENOENT" });
      } else {
        assert.notEqual(off.code, 0);
        assert.match(off.stderr, variation === "duplicate" ? /duplicate legacy DeepSeek Fireworks routes/ : /Expand YAML aliases/);
        assert.equal(await readFile(patchPath, "utf8"), raw);
        assert.equal(await readFile(backupPath, "utf8"), backup);
      }
    });
  }

  it("retains the legacy patch and snapshot when duplicate default-model IDs prevent recovery", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-default-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = [{ id: "agent-default-model", config: { provider: "other", model: "user-model" } }];
    const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    const raw = stringify([...patched, original[0]]);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(patchPath, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /duplicate legacy DeepSeek default-model entries/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("retains patch-only recovery snapshots when settings or the import archive has saved provider keys", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-only-headers-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    const raw = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "test-retained-shared-settings-key" },
    }));
    for (const file of [settingsPath, `${settingsPath}.imported`]) {
      await writeFile(file, raw);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Cannot verify ownership of legacy DeepSeek provider-key headers/);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(file);
    }
  });

  it("reports a live Fireworks default without consuming a patch-only backup", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-only-settings-route-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    const raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(settingsPath, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("restores an original empty legacy provider map byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# intentional empty map\nllm-pi-ai:\n  providers: {}\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("restores an original empty legacy plugin section byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-plugin-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# intentional empty section\nllm-pi-ai: {}\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("retains a legacy backup when the shared profiles directory cannot be listed", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-profiles-"));
    const settingsPath = deepseekSettingsPath(home);
    const profilesDir = path.join(path.dirname(settingsPath), "profiles");
    const patchPath = path.join(profilesDir, "sibling", "cordis.patch.yml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patch = stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" }));
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, patch);
    await writeFile(backupPath, backup);
    await chmod(profilesDir, 0o300);
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /EACCES/);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /EACCES/);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      assert.equal(await readFile(patchPath, "utf8"), patch);
    } finally {
      await chmod(profilesDir, 0o700);
    }
    const retry = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(retry.code, 0, retry.stderr);
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("retains patch snapshots when a tracked patch is missing or its profile is no longer a directory", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dir = path.join(path.dirname(settingsPath), "profiles", "sibling");
    const patchPath = path.join(dir, "cordis.patch.yml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "# My prior settings\n[]\n";
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: original } } });
    await mkdir(dataDir, { recursive: true });
    await mkdir(dir, { recursive: true });
    await writeFile(backupPath, backup);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    for (const change of [
      async () => {},
      () => rm(dir, { recursive: true }),
      () => writeFile(dir, "not a directory"),
    ]) {
      await change();
      const off = await runFireconnect(["deepseek", "off"], env);
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Cannot safely (reach|restore) backed-up DeepSeek patch/);
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
    await unlink(dir);
    if (process.platform !== "win32") {
      const other = path.join(home, "other");
      await mkdir(other);
      const otherPatch = path.join(other, path.basename(patchPath));
      await writeFile(otherPatch, "[]\n");
      await symlink(other, dir);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot safely reach backed-up DeepSeek patch/);
      assert.equal(await readFile(otherPatch, "utf8"), "[]\n");
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(dir);
    }
    await mkdir(dir);
    await writeFile(patchPath, original);
    const retry = await runFireconnect(["deepseek", "off"], env);
    assert.equal(retry.code, 0, retry.stderr);
    assert.equal(await readFile(patchPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("refuses oversized legacy credential files without modifying them or their backup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-large-legacy-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ credentialsSnapshot: { existed: false, raw: "" } });
    await mkdir(dataDir, { recursive: true });
    await mkdir(path.dirname(credentialsPath), { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(credentialsPath, "");
    const size = 16 * 1024 * 1024 + 1;
    await truncate(credentialsPath, size);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /DeepSeek configuration exceeds the 16 MiB limit/);
    assert.equal((await stat(credentialsPath)).size, size);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("disconnects without parsing a legacy patch that on backed up but did not modify", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-invalid-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const raw = "- id: [invalid\n";
    await writeFile(patchPath, raw);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({
      nexusProfile: true,
      profilePatchSnapshots: { [patchPath]: { existed: true, raw } },
    }));
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("moves a legacy profile's routing and key without rewriting unrelated user state", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-upgrade-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const homePatch = deepseekHomePatchPath(settingsPath);
    const oldKey = "fw_test_old_key";
    const original = [{ id: "agent-default-model", config: { provider: "example", model: "example-model" } }];
    const unrelated = { id: "theme", config: { mode: "dark" } };
    const options = { modelId: "glm-fast-latest", headers: {
      "x-example": "keep", "x-anthropic-api-key": "sk-ant-test-old", "x-openai-api-key": "sk-test-old",
    } };
    const siblingPath = path.join(path.dirname(settingsPath), "profiles", "nexus", "cordis.patch.yml");
    const untracked = path.join(path.dirname(settingsPath), "profiles", "untracked");
    await mkdir(path.dirname(siblingPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(untracked, { recursive: true });
    await writeFile(path.join(untracked, "cordis.yml"), "[]\n");
    const untrackedPatch = stringify(patchDeepseekProfilePatchEntries([], { ...options, modelId: "firerouter" }));
    await writeFile(path.join(untracked, "cordis.patch.yml"), untrackedPatch);
    await writeFile(path.join(path.dirname(siblingPath), "cordis.yml"), "[]\n");
    const customSource = "- id: theme\n  config: { mode: !!js dark }\n";
    await writeFile(homePatch, customSource + stringify(patchDeepseekProfilePatchEntries([], options)));
    const legacySibling = patchDeepseekProfilePatchEntries(original, options);
    legacySibling.find(({ id }) => id === "agent-default-model").config.otherSetting = "keep";
    await writeFile(siblingPath, stringify(legacySibling));
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({ theme: "dark" }, options)));
    await writeFile(credentialsPath, stringify({
      version: 1,
      refs: { FIREWORKS_API_KEY: oldKey, OTHER: "keep" },
      records: { example: { kind: "token", value: "example-value" } },
    }));
    await writeFile(envPath, `# configured by user\nOTHER=keep\nFIREWORKS_API_KEY=${oldKey}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
      profilePatchSnapshots: {
        [homePatch]: { existed: true, raw: customSource },
        [siblingPath]: { existed: true, raw: stringify(original) },
      },
    }));
    const savedAnthropic = "sk-ant-test-saved-migration";
    await writeGlobalConfig(home, {
      anthropicApiKey: savedAnthropic,
      harnesses: { deepseek: { enabled: true, provider: "fireworks" } },
    });

    assert.deepEqual(await readDeepseekProviderHeaders({ settingsPath, dataDir }), {});
    await unlink(path.join(path.dirname(siblingPath), "cordis.yml"));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /saved provider keys/);
    assert.equal(await readNexusDeepseekKey(settingsPath), oldKey);
    assert.equal((await readProfileConfig(home, "agent-default-model")).model, options.modelId);
    assert.deepEqual((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers, {
      "x-example": "keep",
      "x-anthropic-api-key": savedAnthropic,
    });
    assert.deepEqual((await readDeepseekProfilePatch(homePatch)).entries, [unrelated]);
    assert.match(await readFile(homePatch, "utf8"), /!!js dark/);
    assert.deepEqual((await readDeepseekProfilePatch(siblingPath)).entries,
      [{ ...original[0], config: { ...original[0].config, otherSetting: "keep" } }]);
    assert.equal(await readFile(path.join(untracked, "cordis.patch.yml"), "utf8"), untrackedPatch);
    assert.deepEqual((await readDeepseekSettingsIfExists(settingsPath)).settings, { theme: "dark" });
    assert.equal(await readFile(envPath, "utf8"), "# configured by user\nOTHER=keep\n");
    const shared = await readFile(credentialsPath, "utf8");
    assert.doesNotMatch(shared, /FIREWORKS_API_KEY/);
    assert.match(shared, /OTHER: keep/);
    assert.match(shared, /records:/);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /saved provider keys/);
    assert.equal(await readFile(path.join(untracked, "cordis.patch.yml"), "utf8"), untrackedPatch);
    assert.equal(await readFile(credentialsPath, "utf8"), shared);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("does not infer ownership from the enabled flag and legacy-looking entries alone", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unowned-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const legacyOptions = { modelId: "firerouter" };
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, legacyOptions))],
      [deepseekHomePatchPath(settingsPath), stringify(patchDeepseekProfilePatchEntries([], legacyOptions))],
      [envPath, "FIREWORKS_API_KEY=fw_test_user_owned\n"],
      [credentialsPath, "FIREWORKS_API_KEY: fw_test_user_owned\n"],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), (error) => {
      assert.match(error.message, /legacy Fireworks route and shared key but no Nexus snapshot/);
      assert.match(deepseekProfileMigrationFailure(error), /remove stale keys and rotate them/);
      return true;
    });
    await unlink(globalConfigPath(home));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /legacy Fireworks route and shared key but no Nexus snapshot/);
      for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    }
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("warns on setup when a legacy shared key remains without an ownership snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-key-on-"));
    const settingsPath = deepseekSettingsPath(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_shared_on\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    await seedKeychainConfig(home, "fw_test_scoped_on");
    const on = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stderr, /legacy Fireworks route and shared key but no Nexus snapshot/);
    assert.match(on.stderr, /rotate affected keys/);
    assert.doesNotMatch(on.stderr, /fw_test_shared_on/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_scoped_on");
  });

  it("reports a shared key referenced only by a custom endpoint without touching either file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-shared-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const entries = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.com/v1";
    const patch = stringify(entries);
    const env = "FIREWORKS_API_KEY=fw_test_custom_shared\n";
    await mkdir(path.dirname(patchPath), { recursive: true });
    await writeFile(patchPath, patch);
    await writeFile(envPath, env);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /custom Fireworks route and shared key/);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /custom Fireworks route and shared key/);
      assert.equal(await readFile(patchPath, "utf8"), patch);
      assert.equal(await readFile(envPath, "utf8"), env);
    }
  });

  for (const kind of ["linked profiles", "shared provider headers", "sibling provider headers"]) it(`refuses legacy disconnect without a backup for ${kind}`, {
    skip: kind === "linked profiles" && process.platform === "win32",
  }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-"));
    const settingsPath = deepseekSettingsPath(home);
    const sharedHome = path.dirname(settingsPath);
    await mkdir(sharedHome, { recursive: true });
    let file;
    let raw;
    if (kind === "linked profiles") {
      const profiles = path.join(home, "other-profiles");
      const sibling = path.join(profiles, "other");
      await mkdir(sibling, { recursive: true });
      await writeFile(path.join(sibling, "cordis.patch.yml"), stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
      await symlink(profiles, path.join(sharedHome, "profiles"), "dir");
      file = deepseekEnvPath(deepseekCredentialsPath(home));
      raw = "FIREWORKS_API_KEY=fw_test_legacy\n";
    } else if (kind === "shared provider headers") {
      file = settingsPath;
      raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" } }));
    } else {
      file = path.join(sharedHome, "profiles", "sibling", "cordis.patch.yml");
      await mkdir(path.dirname(file), { recursive: true });
      raw = stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" } }));
    }
    await writeFile(file, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, kind === "linked profiles" ? /linked profiles directory/ : /saved provider keys/);
    assert.equal(await readFile(file, "utf8"), raw);
  });

  it("does not report a successful disconnect when shared legacy credentials cannot be parsed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-legacy-"));
    const settings = deepseekSettingsPath(home);
    const credentials = deepseekCredentialsPath(home);
    const raw = "FIREWORKS_API_KEY: [synthetic-malformed-key\n";
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentials, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /shared configuration or credentials Nexus cannot safely read/);
    assert.match(off.stderr, /rotate the affected keys/);
    assert.doesNotMatch(off.stderr, /synthetic-malformed-key/);
    assert.equal(await readFile(credentials, "utf8"), raw);
  });

  it("keeps the backup when the legacy default remains after its provider was removed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "agent-default-model: { provider: deepseek, model: deepseek-chat }\n";
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const raw = stringify({ "agent-default-model": { provider: "fireworks", model: "auto" } });
    const backup = JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
      profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, raw);
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("keeps the backup when a tracked patch loses its provider but retains a Fireworks default", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify([{ id: "agent-default-model", config: { provider: "fireworks", model: "auto" } }]);
    const backup = JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: "[]\n" } },
    });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("restores saved null plugin settings byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# explicitly unset\nllm-pi-ai: null\nagent-default-model: null\n";
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("restores saved false plugin settings without discarding unrelated edits", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-scalar-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "llm-pi-ai: false\nagent-default-model: false\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const patched = patchDeepseekFireworksSettings(parse(original), { modelId: "auto" });
    await writeFile(settingsPath, stringify({ ...patched, theme: "dark" }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(settingsPath, "utf8")), { ...parse(original), theme: "dark" });
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("restores a null providers mapping from the legacy snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "# No configured providers\nllm-pi-ai: { providers: null }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  for (const layer of ["settings", "patch"]) it(`restores false providers in a legacy ${layer} with other options`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-false-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const file = layer === "settings" ? settingsPath : deepseekHomePatchPath(settingsPath);
    const config = { providers: false, keep: true };
    const original = layer === "settings" ? { "llm-pi-ai": config } : [{ id: "llm-pi-ai", config }];
    const patched = layer === "settings"
      ? patchDeepseekFireworksSettings(original, { modelId: "auto" })
      : patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    const snapshot = { existed: true, raw: stringify(original) };
    const backup = layer === "settings" ? { settingsSnapshot: snapshot } : { profilePatchSnapshots: { [file]: snapshot } };
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, stringify(patched));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify(backup));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(file, "utf8")), original);
    await assert.rejects(readFile(deepseekBackupPath(dataDir, settingsPath)), { code: "ENOENT" });
  });

  it("retains the original default when the legacy provider did not change", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    const current = stringify(settings);
    settings["llm-pi-ai"].providers.fireworks = Object.fromEntries(Object.entries(provider).reverse());
    settings["agent-default-model"] = { provider: "example", model: "example-model" };
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(settings) } });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, current);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), current);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("retains legacy settings and the backup when removing a route would break a YAML alias", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-settings-anchor-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const raw = stringify({ ...settings, other: settings["llm-pi-ai"].providers });
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /malformed YAML|Expand YAML aliases/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("restores an explicit null Fireworks provider from legacy settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-fireworks-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const original = "# explicit provider override\nllm-pi-ai: { providers: { fireworks: null } }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("restores an explicitly disabled Fireworks provider without discarding unrelated settings", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-false-fireworks-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const original = { "llm-pi-ai": { providers: { fireworks: false } } };
    const live = patchDeepseekFireworksSettings(original, { modelId: "auto" });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify({ ...live, theme: "dark" }));
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(original) } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(settingsPath, "utf8")), { ...original, theme: "dark" });
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("retains the recovery snapshot even when an archive resembles Nexus's imported settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# original choice\ntheme: dark\nagent-default-model: { provider: example, model: example-model }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const archive = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-imported", "x-example": "keep" },
    }));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: original } });
    await writeFile(backupPath, backup);
    const archivePath = `${settingsPath}.imported`;
    await writeFile(archivePath, archive);
    if (process.platform !== "win32") await chmod(archivePath, 0o666);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    assert.doesNotMatch(off.stderr, /sk-test-imported/);
    assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(archivePath, "utf8"), archive);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await unlink(archivePath);
    const offWithoutArchive = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(offWithoutArchive.code, 0);
    assert.match(offWithoutArchive.stderr, /Did not recreate missing shared DeepSeek settings/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("accepts a byte-identical pre-Nexus import without recreating shared settings", async (t) => {
    for (const action of ["off", "uninstall", "upgrade"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-verified-import-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, dataDir } = deepseekPathsFor({ home });
      const original = "# pre-Nexus setting\ntheme: dark\n";
      const archive = `${settingsPath}.imported`;
      const backup = deepseekBackupPath(dataDir, settingsPath);
      await mkdir(path.dirname(archive), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(archive, original);
      await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
      if (action === "upgrade") await migrateDeepseekProfileOnUpgrade(home);
      else {
        const result = await runFireconnect(action === "off" ? ["deepseek", "off"] : ["uninstall", "--force"], { HOME: home });
        assert.equal(result.code, 0, result.stderr);
      }
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(backup), { code: "ENOENT" });
      assert.equal(await readFile(archive, "utf8"), original);
    }
  });

  it("retains a default-only snapshot and an archive with no unchanged settings tying it to Nexus", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambiguous-import-"));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({ theme: "archive" }, { modelId: "auto" }));
    const snapshot = JSON.stringify({ settingsSnapshot: {
      existed: true, raw: "agent-default-model: { provider: example, model: example-model }\n",
    } });
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, raw, { mode: 0o600 });
    await writeFile(backup, snapshot);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    assert.equal(await readFile(archive, "utf8"), raw);
    assert.equal(await readFile(backup, "utf8"), snapshot);
  });

  it("keeps the patched import recoverable if a tracked patch fails cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retry-import-"));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const patch = deepseekHomePatchPath(settingsPath);
    const original = { theme: "dark" };
    const raw = `# live archive comment\n${stringify(patchDeepseekFireworksSettings(original, { modelId: "auto" }))}`;
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, raw, { mode: 0o600 });
    await writeFile(patch, "- id: [invalid\n", { mode: 0o600 });
    await writeFile(backup, JSON.stringify({
      settingsSnapshot: { existed: true, raw: stringify(original) },
      profilePatchSnapshots: { [patch]: { existed: true, raw: "[]\n" } },
    }));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home });
    const failed = await off();
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /DeepSeek profile patch/);
    assert.equal(await readFile(archive, "utf8"), raw);
    await writeFile(patch, "[]\n", { mode: 0o600 });
    const retried = await off();
    assert.equal(retried.code, 0, retried.stderr);
    assert.deepEqual(parse(await readFile(archive, "utf8")), original);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("migrates the current tracked patch model rather than the archived settings model", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-archived-model-"));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const patch = deepseekHomePatchPath(settingsPath);
    const original = { theme: "dark" };
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(`${settingsPath}.imported`, stringify(patchDeepseekFireworksSettings(original, { modelId: "auto" })), { mode: 0o600 });
    await writeFile(patch, stringify(patchDeepseekProfilePatchEntries([], { modelId: "glm-fast-latest" })), { mode: 0o600 });
    await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_archived_model\n", { mode: 0o600 });
    await writeFile(backup, JSON.stringify({
      settingsSnapshot: { existed: true, raw: stringify(original) },
      profilePatchSnapshots: { [patch]: missing },
      envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    const entries = parse(await readFile(deepseekNexusProfile(settingsPath).patchPath, "utf8"));
    assert.equal(entries.find(({ id }) => id === "agent-default-model").config.model, "glm-fast-latest");
  });

  it("strips the owned imported route before forgetting an absent original settings file", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-route-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" });
    await writeFile(archive, stringify(settings));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home });
    const first = await off();
    assert.equal(first.code, 0, first.stderr);
    assert.equal(await readFile(archive, "utf8"), "theme: dark\n");
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_other_profile\n", { mode: 0o600 });
    const second = await off();
    assert.equal(second.code, 0, second.stderr);
    assert.equal(await readFile(credentialsPath, "utf8"), "FIREWORKS_API_KEY: fw_test_other_profile\n");
  });

  it("does not let a writable import authorize deletion of a shared key", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const env = deepseekEnvPath(credentialsPath);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const snapshot = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const imported = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    const shared = "FIREWORKS_API_KEY=fw_test_other_profile\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, imported);
    await chmod(archive, 0o666);
    await writeFile(env, shared, { mode: 0o600 });
    await writeFile(backup, snapshot, { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /the backup has no matching legacy route/);
    assert.equal(await readFile(env, "utf8"), shared);
    assert.equal(await readFile(archive, "utf8"), imported);
    assert.equal(await readFile(backup, "utf8"), snapshot);

    await unlink(env);
    const withoutKey = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(withoutKey.code, 0);
    assert.match(withoutKey.stderr, /Cannot verify the imported DeepSeek settings archive/);
    assert.equal(await readFile(archive, "utf8"), imported);
    assert.equal(await readFile(backup, "utf8"), snapshot);

    await chmod(archive, 0o600);
    const retried = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(retried.code, 0, retried.stderr);
    assert.equal(await readFile(archive, "utf8"), "theme: dark\n");
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("recovers a renamed Nexus-patched preexisting settings file in place", async (t) => {
    for (const action of ["off", "uninstall", "upgrade"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patched-import-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const original = { theme: "dark", "agent-default-model": { provider: "example", model: "example-model" } };
      const archive = `${settingsPath}.imported`;
      const backup = deepseekBackupPath(dataDir, settingsPath);
      const missing = { existed: false, raw: "" };
      const key = "fw_test_imported_archive";
      const header = "sk-test-owned-import";
      const patched = patchDeepseekFireworksSettings(original, {
        modelId: "auto", headers: { "x-openai-api-key": header },
      });
      await mkdir(path.dirname(archive), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(archive, `# keep the archive comment\n${stringify(patched)}`, { mode: 0o600 });
      await writeFile(deepseekEnvPath(credentialsPath), `FIREWORKS_API_KEY=${key}\n`, { mode: 0o600 });
      const providerConfig = { openaiApiKey: header };
      await writeGlobalConfig(home, providerConfig);
      await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(original) }, envSnapshot: missing }));
      if (action === "upgrade") {
        assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
        assert.equal(await readNexusDeepseekKey(settingsPath), key);
      } else {
        const result = await runFireconnect(action === "off" ? ["deepseek", "off"] : ["uninstall", "--force"], { HOME: home });
        assert.equal(result.code, 0, result.stderr);
      }
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
      const result = await readFile(archive, "utf8");
      assert.match(result, /^# keep the archive comment/m);
      assert.deepEqual(parse(result), original);
    }
  });

  it("does not recreate deleted settings containing another provider key on upgrade or reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-deleted-config-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, dataDir } = paths;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-deleted-settings" },
    }));
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    const message = /Did not recreate missing shared DeepSeek settings/;
    for (const recover of [
      () => migrateDeepseekProfileOnUpgrade(home),
      () => enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_reconnect_deleted_settings" }),
    ]) {
      await assert.rejects(recover, message);
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(`${settingsPath}.imported`), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("disconnects independently tracked patches and keys without replaying missing settings", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-tracked-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir, credentialsPath } = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(credentialsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const archivePath = `${settingsPath}.imported`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const archive = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({
      settingsSnapshot: { existed: true, raw: "theme: dark\n" },
      envSnapshot: missing,
      profilePatchSnapshots: { [patchPath]: missing },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archivePath, archive);
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_tracked_import\n");
    await writeFile(backupPath, backup);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    for (const file of [settingsPath, patchPath, envPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
    assert.equal(await readFile(archivePath, "utf8"), archive);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("preserves original and newly added standalone comments when removing the only settings route", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-comments-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const liveComments = "# Original note\n# New note\n";
    const backupComments = "# Original note\n  # A note retained only in the backup\n# api_key: fw_test_deleted_comment\n";
    await writeFile(settingsPath, liveComments + stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: backupComments } }));

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0, off.stderr);
    assert.match(off.stderr, /Did not replay missing comments/);
    assert.equal(await readFile(settingsPath, "utf8"), "# Original note\n# New note\n");
    const retry = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.match(retry.stderr, /Did not replay missing comments/);
    assert.equal(JSON.parse(await readFile(backupPath, "utf8")).settingsSnapshot.raw, backupComments);

    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: backupComments } }));
    const offWithoutLiveComments = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(offWithoutLiveComments.code, 0, offWithoutLiveComments.stderr);
    assert.match(offWithoutLiveComments.stderr, /Did not replay missing comments/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(backupPath, "utf8")).settingsSnapshot.raw, backupComments);
  });

  it("warns about provider keys in a shared route even after the endpoint and credential reference change", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-headers-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath } = deepseekPathsFor({ home });
    const key = "sk-test-edited-shared-route";
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "x-openai-api-key": key } });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    provider.apiKeyEnv = "EXAMPLE_PROVIDER_TOKEN";
    provider.baseURL = "https://example.test/v1";
    const raw = stringify(settings);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, raw);

    await assert.rejects(() => migrateDeepseekProfileOnUpgrade(home), /saved provider keys but no Nexus snapshot/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
  });

  it("preserves the legacy settings snapshot when the import archive is unrelated", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrelated-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const importedPath = `${settingsPath}.imported`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const imported = "theme: light\n";
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(importedPath, imported);
    await writeFile(backupPath, backup);

    await assert.rejects(() => migrateDeepseekProfileOnUpgrade(home),
      /Did not recreate missing shared DeepSeek settings/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(importedPath, "utf8"), imported);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("includes an unmigrated DeepSeek connection in uninstall cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmigrated-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
  });

  it("queues a corrupt DeepSeek backup for per-harness uninstall error handling", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-corrupt-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    await writeFile(deepseekBackupPath(dataDir, settingsPath), "{invalid");
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
  });

  it("migrates a recorded custom DeepSeek home after the default is turned off", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-upgrade-"));
    const settingsPath = path.join(home, "custom", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    const envPath = deepseekEnvPath(credentialsPath);
    const key = "fw_test_custom";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    await writeGlobalConfig(home, {
      harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths: [{ configPath: settingsPath }] } },
    });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("migrates a legacy DeepSeek backup when its unrecorded data dir is supplied again", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-data-dir-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "legacy-state");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const key = "fw_test_legacy_data_dir";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    await seedKeychainConfig(home, key);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy Fireworks route and shared key but no Nexus snapshot/);
    assert.equal(await readFile(envPath, "utf8"), `FIREWORKS_API_KEY=${key}\n`);

    const refused = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), `FIREWORKS_API_KEY=${key}\n`);

    const on = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath, dataDir }]);
  });

  it("finds a recorded data-dir-only backup on upgrade without the original flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-recorded-data-dir-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "legacy-state");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const key = "fw_test_recorded_data_dir";
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, key);
    const on = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], env);
    assert.equal(on.code, 0, on.stderr);
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), deepseekNexusProfile(settingsPath).home);
    const off = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], env);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths ?? [], []);
  });

  it("blocks an already scoped key copied back to shared credentials even with no legacy route", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-copy-"));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_scoped_shared_copy";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const raw = `FIREWORKS_API_KEY: ${key}\n`;
    await writeFile(paths.credentialsPath, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /still in shared DeepSeek credentials/);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(paths.credentialsPath, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
  });

  it("keeps the current scoped key when its proposed replacement is already shared", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotation-shared-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const oldKey = "fw_test_old_scoped";
    const newKey = "fw_test_new_shared";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: oldKey });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const raw = `FIREWORKS_API_KEY=${newKey} # already shared\n`;
    await writeFile(envPath, raw);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath: paths.settingsPath, fireworksKey: newKey }),
      /still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), oldKey);
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath), deepseekNexusProfile(paths.settingsPath).home);
    assert.equal(await readFile(envPath, "utf8"), raw);
  });

  it("does not rotate a scoped key while the same key still has an unresolved legacy copy", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotation-unresolved-copy-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath } = paths;
    const oldKey = "fw_test_legacy_and_scoped";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: oldKey });
    const envPath = deepseekEnvPath(credentialsPath);
    const raw = `FIREWORKS_API_KEY=${oldKey}\n`;
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    const { unconfirmed } = await syncBakedKeys(home, "fw_test_pending_rotation");
    assert.ok(unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
    assert.equal(await readNexusDeepseekKey(settingsPath), oldKey);
    assert.equal(await readFile(envPath, "utf8"), raw);
  });

  it("refuses to scope a key the legacy snapshot would keep shared", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const profile = deepseekNexusProfile(settingsPath);
    const key = "fw_test_retained_shared_key";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const credentials = `FIREWORKS_API_KEY: ${key}\n`;
    const envPath = deepseekEnvPath(credentialsPath);
    const env = `FIREWORKS_API_KEY=${key}\n`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
      credentialsSnapshot: { existed: true, raw: credentials },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    const shared = /still in shared DeepSeek credentials/;
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }

    const newKey = "fw_test_distinct_scoped_key";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: newKey });
    assert.equal(await readNexusDeepseekKey(settingsPath), newKey);
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), profile.home);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  });

  it("blocks shared dotenv keys followed by inline comments without modifying the file", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-dotenv-comment-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const profile = deepseekNexusProfile(paths.settingsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const key = "fw_test_dotenv_comment";
    const shared = /still in shared DeepSeek credentials/;
    const quotedHash = `FIREWORKS_API_KEY="${key}#different" # note\n`;
    await mkdir(path.dirname(envPath), { recursive: true });
    await writeFile(envPath, quotedHash);
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath), profile.home);

    for (const raw of [`FIREWORKS_API_KEY=${key} # note\n`, `export\tFIREWORKS_API_KEY='${key}' # note\r\n`]) {
      await writeFile(envPath, raw);
      await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
      await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), shared);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
      assert.equal(await readFile(envPath, "utf8"), raw);
    }

    const raw = await readFile(envPath, "utf8");
    await mkdir(paths.dataDir, { recursive: true });
    const backup = JSON.stringify({ envSnapshot: { existed: true, raw } });
    await writeFile(backupPath, backup);
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
    assert.equal(await readFile(envPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  for (const withCredentials of [false, true]) {
    it(`migrates a legacy dotenv key with an inline comment ${withCredentials ? "and a matching credential" : "alone"}`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-dotenv-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(paths.credentialsPath);
      const key = "fw_test_legacy_dotenv";
      const missing = { existed: false, raw: "" };
      await mkdir(path.dirname(envPath), { recursive: true });
      await mkdir(paths.dataDir, { recursive: true });
      await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(envPath, `OTHER=keep\r\nexport\tFIREWORKS_API_KEY='${key}' # note\r\n`, { mode: 0o600 });
      if (withCredentials) {
        await writeFile(paths.credentialsPath, `FIREWORKS_API_KEY: ${key}\n`, { mode: 0o600 });
      }
      await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing, credentialsSnapshot: missing,
      }));

      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
      assert.equal(await readFile(envPath, "utf8"), "OTHER=keep\r\n");
      await assert.rejects(readFile(paths.credentialsPath), { code: "ENOENT" });
    });
  }

  it("migrates a BOM-prefixed dotenv export and preserves the remaining text", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-bom-env-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "\uFEFFexport FIREWORKS_API_KEY=fw_test_bom_env\r\nOTHER=keep\r\n", { mode: 0o600 });
    await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), "fw_test_bom_env");
    assert.equal(await readFile(envPath, "utf8"), "\uFEFFOTHER=keep\r\n");
  });

  for (const withKey of [false, true]) {
    it(`does not migrate a dotenv assignment inside an unrelated multiline value (real key: ${withKey})`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-multiline-env-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(paths.credentialsPath);
      const raw = 'OTHER="value\r\nFIREWORKS_API_KEY=fw_test_unrelated_token\r\nend"\r\n';
      const missing = { existed: false, raw: "" };
      await mkdir(path.dirname(envPath), { recursive: true });
      await mkdir(paths.dataDir, { recursive: true });
      await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(envPath, raw + (withKey ? "FIREWORKS_API_KEY=fw_test_actual_key\r\n" : ""), { mode: 0o600 });
      await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
      if (withKey) {
        assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
        assert.equal(await readNexusDeepseekKey(paths.settingsPath), "fw_test_actual_key");
      } else {
        await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /No Fireworks API key found/);
        await assert.rejects(readFile(deepseekNexusProfile(paths.settingsPath).credentialsPath), { code: "ENOENT" });
      }
      assert.equal(await readFile(envPath, "utf8"), raw);
    });
  }

  it("preserves a reformatted preexisting empty credential store when removing the legacy key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reformatted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await mkdir(path.dirname(paths.settingsPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(paths.credentialsPath, "FIREWORKS_API_KEY: fw_test_legacy\n\n# keep this note\n", { mode: 0o600 });
    await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" }, credentialsSnapshot: { existed: true, raw: "{}\n" },
    }));
    await disableDeepseekFireworks(paths);
    const remaining = await readFile(paths.credentialsPath, "utf8");
    assert.deepEqual(parse(remaining), {});
    assert.match(remaining, /# keep this note/);
  });

  it("requires explicit recovery when a legacy dotenv migration would retain a different shared Fireworks key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-mixed-ownership-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const missing = { existed: false, raw: "" };
    const credential = "FIREWORKS_API_KEY: fw_test_prior_store\n";
    const env = "FIREWORKS_API_KEY=fw_test_owned_env # legacy\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
      credentialsSnapshot: { existed: true, raw: credential },
    });
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, settings);
    await writeFile(envPath, env, { mode: 0o600 });
    await writeFile(paths.credentialsPath, credential, { mode: 0o600 });
    await writeFile(backupPath, backup);

    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /A Fireworks key from before Nexus setup is still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(paths.credentialsPath, "utf8"), credential);
    assert.equal(await readFile(paths.settingsPath, "utf8"), settings);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("does not migrate a route to the signed-in account when the legacy keys are unattributed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unchanged-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const credentials = "FIREWORKS_API_KEY: fw_test_existing\n";
    const env = "FIREWORKS_API_KEY=fw_test_existing\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentialsPath, credentials);
    await writeFile(envPath, env);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: true, raw: credentials },
      envSnapshot: { existed: true, raw: env },
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    const settingsBefore = await readFile(settingsPath, "utf8");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backupBefore = await readFile(backupPath, "utf8");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify the legacy DeepSeek route uses the signed-in Nexus account/);
    assert.equal(await readFile(settingsPath, "utf8"), settingsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore);
    await seedKeychainConfig(home, "fw_test_stored");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify the legacy DeepSeek route uses the signed-in Nexus account/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(settingsPath, "utf8"), settingsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(envPath, "utf8"), env);
  });

  it("does not reconnect a keyless legacy route using the signed-in account key during upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-keyless-migration-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing, credentialsSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_deleted_legacy\n");
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_deleted_legacy\n");
    await writeFile(backupPath, backup);
    await unlink(envPath);
    await unlink(credentialsPath);
    await seedKeychainConfig(home, "fw_test_other_account");

    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /No Fireworks API key found/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    await assert.rejects(readFile(deepseekNexusProfile(settingsPath).patchPath), { code: "ENOENT" });
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("warns about a migrated scoped key at logout even without an enabled flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-stored-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(deepseekEnvPath(deepseekCredentialsPath(home)), "FIREWORKS_API_KEY=fw_test_stored\n");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    await seedKeychainConfig(home, "fw_test_stored");
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_stored");
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek?.enabled, undefined);

    const env = { HOME: home, DSH_HOME: path.join(home, "other-deepseek-home"), FIREWORKS_API_KEY: "" };
    const logout = await runFireconnect(["logout"], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.match(logout.stdout, /DeepSeek Harness \(dsh\) still has a copy of the key/);
    assert.match(logout.stdout, /nexus deepseek off/);
    if (process.platform === "win32") {
      assert.ok(logout.stdout.includes(`Settings path: ${JSON.stringify(settingsPath)}`));
      assert.doesNotMatch(logout.stdout, /nexus deepseek off --config-path/);
    } else {
      assert.ok(logout.stdout.includes(`nexus deepseek off ${pathOverrideFlags({ configPath: settingsPath })}`));
    }
    assert.doesNotMatch(logout.stdout, /fw_test_stored/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_stored");
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("shows Windows logout settings paths separately from the disconnect command", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-windows-logout-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const configPath = path.join(home, "workspace & notes", "settings.yaml");
    const dataDir = path.join(home, "data & archives");
    await enableDeepseekFireworks({ ...deepseekPathsFor({ home, configPath, dataDir }), effectiveApiKey: "fw_test_windows_logout" });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath, dataDir }] } } });
    const log = t.mock.method(console, "log", () => {});
    await runLogoutCommand({ home, platform: "win32" }, { tty: false });
    const lines = log.mock.calls.map(({ arguments: [line] }) => String(line));
    const message = lines.find((line) => line.includes("Settings path:"));
    assert.ok(message, lines.join("\n"));
    assert.match(message, /nexus deepseek off.*specify the original --config-path/);
    assert.ok(message.includes(`Settings path: ${JSON.stringify(configPath)}; data directory: ${JSON.stringify(dataDir)}`));
    assert.doesNotMatch(message, /nexus deepseek off --config-path/);
  });

  it("reports an unreadable DeepSeek claim on off, logout, and uninstall without changing the profile", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-claim-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const ambient = path.join(home, "ambient");
    const configPath = path.join(ambient, "settings.yaml");
    const paths = deepseekPathsFor({ home, configPath });
    const profile = deepseekNexusProfile(configPath);
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: "fw_test_unreadable_claim" });
    const credentials = await readFile(profile.credentialsPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const oversized = 16 * 1024 * 1024 + 1;
    await truncate(profile.ownerPath, oversized);
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    const note = /Nexus left the DeepSeek profile at .* in place because it could not read its owner marker\./g;
    const off = await runFireconnect(["deepseek", "off", "--config-path", configPath], env);
    assert.notEqual(off.code, 0);
    assert.equal((off.stderr.match(note) ?? []).length, 1, off.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths: [{ configPath }] } } });
    const logout = await runFireconnect(["logout"], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.equal((logout.stderr.match(note) ?? []).length, 1, logout.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [] } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((uninstall.stderr.match(note) ?? []).length, 1, uninstall.stderr);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal((await stat(profile.ownerPath)).size, oversized);
  });

  it("reports the real refusal when off, logout, or uninstall leaves an unsafe DeepSeek profile in place", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unsafe-claim-"));
    const ambient = path.join(home, "ambient");
    const configPath = path.join(ambient, "settings.yaml");
    const profile = deepseekNexusProfile(configPath);
    t.after(async () => {
      await chmod(profile.dir, 0o700).catch(() => {});
      await rm(home, { recursive: true, force: true });
    });
    await enableDeepseekFireworks({ ...deepseekPathsFor({ home, configPath }), installationHome: home, effectiveApiKey: "fw_test_unsafe_claim" });
    const credentials = await readFile(profile.credentialsPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const marker = await readFile(profile.ownerPath, "utf8");
    await chmod(profile.dir, 0o770);
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    const note = /Nexus left the DeepSeek profile at .* in place .*: The Nexus DeepSeek profile directories must be owned by you and not writable by other users\./g;

    const off = await runFireconnect(["deepseek", "off", "--config-path", configPath], env);
    assert.notEqual(off.code, 0);
    assert.equal((off.stderr.match(note) ?? []).length, 1, off.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } } });
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));
    await runLogoutCommand({ home }, { tty: false });
    const output = events.join("\n");
    assert.equal((output.match(note) ?? []).length, 1, output);
    const completed = events.findIndex((line) => line.startsWith("Not signed in"));
    const warning = events.findIndex((line) => line.includes("Nexus left the DeepSeek profile"));
    assert.ok(completed >= 0 && warning > completed, output);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [] } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((uninstall.stderr.match(note) ?? []).length, 1, uninstall.stderr);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
  });

  it("prints unreadable DeepSeek claim notes only after logout completes", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-notes-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_logout_claim_note";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    await truncate(deepseekNexusProfile(paths.settingsPath).ownerPath, 16 * 1024 * 1024 + 1);
    await persistApiKeyToKeychain(home, key);
    await writeMintedKeyState(home, {
      keyId: "example-key",
      userName: "accounts/example-account/users/example-user",
      displayName: "example-key",
    });
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));
    const matches = (line) => line.includes("because it could not read its owner marker.");
    const attempt = (logOutAnyway) => runLogoutCommand({ home }, {
      tty: true,
      confirm: async (question) => {
        assert.ok(!events.some(matches), "the claim note must not precede a logout prompt");
        return question.startsWith("Revoke it too?") || logOutAnyway;
      },
      revokeKey: async () => ({ ok: false, failure: "revocation failed" }),
    });

    await assert.rejects(attempt(false), /Your stored key and revoke record were kept/);
    assert.ok(!events.some(matches), "an aborted logout must not print the claim note");
    events.length = 0;
    await attempt(true);
    assert.equal(events.filter(matches).length, 1);
    const loggedOut = events.findIndex((line) => line.startsWith("Logged out"));
    assert.ok(loggedOut >= 0 && loggedOut < events.findIndex(matches), events.join("\n"));
  });

  it("warns after logout when a claimed DeepSeek credential store cannot be read", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-store-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const key = "fw_test_logout_store_note";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    const unreadable = "NEXUS_DSH_FIREWORKS_API_KEY: [synthetic-malformed-data\n";
    await writeFile(profile.credentialsPath, unreadable);
    await persistApiKeyToKeychain(home, key);
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));

    await runLogoutCommand({ home }, { tty: false });

    const loggedOut = events.findIndex((line) => line.startsWith("Logged out"));
    const notes = events.filter((line) => line.includes("because it could not read its credential store."));
    assert.equal(notes.length, 1, events.join("\n"));
    assert.ok(loggedOut >= 0 && loggedOut < events.indexOf(notes[0]), events.join("\n"));
    assert.ok(!events.some((line) => line.includes("synthetic-malformed-data")));
    assert.equal(await readFile(profile.credentialsPath, "utf8"), unreadable);
  });

  it("stops reconnect on a transient provider-header read failure without replacing manual keys", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-headers-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const key = "fw_test_reconnect_existing";
    await enableDeepseekFireworks({
      ...paths, installationHome: home, effectiveApiKey: key, headers: { "x-anthropic-api-key": "synthetic-manual-key" },
    });
    const previous = await readFile(profile.patchPath, "utf8");
    assert.match(previous, /synthetic-manual-key/);
    const realOpen = fs.promises.open;
    let failed = false;
    const open = t.mock.method(fs.promises, "open", async (file, ...args) => {
      if (file === profile.patchPath && !failed) {
        failed = true;
        throw new Error("synthetic provider-header read failure");
      }
      return realOpen(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const enable = t.mock.fn();
      await assert.rejects(engineOn({
        id: "deepseek",
        paths: deepseekPathsFor,
        firerouter: deepseek.firerouter,
        readByokEnv: (ctx) => deepseek.readByokEnv(ctx),
        resolveOnKey: async () => ({ effectiveKey: key }),
        enable,
      }, { home, apiKeyFromFlag: true, main: "auto", quiet: true }), /synthetic provider-header read failure/);
      assert.equal(failed, true);
      assert.equal(enable.mock.callCount(), 0);
      assert.equal(await readFile(profile.patchPath, "utf8"), previous);
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("normalizes equivalent logout homes and keeps an explicit home when HOME is unset", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: "fw_test_logout_normalized_home" });
    const log = t.mock.method(console, "log", () => {});
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = home + path.sep;
      await runLogoutCommand({ home }, { tty: false });
      delete process.env.HOME;
      await runLogoutCommand({ home }, { tty: false });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
    const hints = log.mock.calls.map(({ arguments: [line] }) => String(line)).filter((line) => line.includes("To remove the copy:"));
    const flags = pathOverrideFlags({ configPath: paths.settingsPath });
    assert.equal(hints.length, 2);
    assert.ok(hints[0].includes(`nexus deepseek off ${flags}`), hints[0]);
    assert.ok(hints[1].includes(`nexus deepseek off --home ${shellQuote(home)} ${flags}`), hints[1]);
  });

  it("prints a working logout cleanup command for a separately selected Nexus home", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-override-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const owner = path.join(home, "owner home");
    await mkdir(owner);
    const configPath = path.join(home, "shared", "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(owner, "fw_test_logout_with_home");
    const on = await runFireconnect(["deepseek", "on", "--home", owner, "--config-path", configPath], env);
    assert.equal(on.code, 0, on.stderr);
    const logout = await runFireconnect(["logout", "--home", owner], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.ok(logout.stdout.includes(`nexus deepseek off --home '${owner}' ${pathOverrideFlags({ configPath })}`));
    const off = await runFireconnect(["deepseek", "off", "--home", owner, "--config-path", configPath], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });
});
