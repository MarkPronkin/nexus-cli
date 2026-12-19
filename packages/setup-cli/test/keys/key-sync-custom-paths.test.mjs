import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmod, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { readGlobalConfig, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { pathOverrideFlags, shellQuote } from "../../lib/harness/context.mjs";
import { codexConfigPath } from "../../lib/harnesses/codex/core.mjs";
import { deepseekBackupPath, deepseekDataDir, deepseekNexusProfile, enableDeepseekFireworks, patchDeepseekFireworksSettings } from "../../lib/harnesses/deepseek/core.mjs";
import { opencodeConfigPath } from "../../lib/harnesses/opencode/core.mjs";
import { piAuthPath, piSettingsPath } from "../../lib/harnesses/pi/core.mjs";
import { syncBakedKeys } from "../../lib/keys/sync.mjs";
import { runFireconnect, withTempHome, withTempHomeEnv } from "../helpers.mjs";

// Keep harness config reads inside each test's temporary home.
delete process.env.DSH_HOME;
delete process.env.HERMES_HOME;
delete process.env.COPILOT_HOME;
delete process.env.COPILOT_PROVIDERS_CONFIG;

const OLD_KEY = "fw_test_old_key_1111111111111111";
const NEW_KEY = "fw_test_new_key_2222222222222222";
const deepseekConfigHint = (file) => process.platform === "win32"
  ? "nexus deepseek on with the original --config-path and, if used, --data-dir"
  : `nexus deepseek on --config-path ${shellQuote(file)}`;

/** Sign in with OLD_KEY and connect Codex at the default path and at `customPath`. */
async function connectCodexTwice(home, customPath, extra = []) {
  await mkdir(path.dirname(codexConfigPath(home)), { recursive: true });
  await mkdir(path.dirname(customPath), { recursive: true });
  const env = { HOME: home, FIREWORKS_API_KEY: "" };
  const login = await runFireconnect(["login", "--api-key", OLD_KEY], env);
  assert.equal(login.code, 0, login.stderr);
  for (const args of [["codex", "on"], ["codex", "on", "--config-path", customPath, ...extra]]) {
    const on = await runFireconnect(args, env);
    assert.equal(on.code, 0, on.stderr);
  }
  return env;
}

describe("key sync with a harness connected at a custom config path", () => {
  it("syncs other harnesses when the Windows account home is a UNC path", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("sync-windows-network-home-", async (home) => {
      const networkHome = `/${home}`;
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["opencode", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const configPath = opencodeConfigPath(home);
      assert.match(await readFile(configPath, "utf8"), new RegExp(OLD_KEY));
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      const join = path.join;
      t.mock.method(path, "join", (first, ...parts) => {
        const result = join(first, ...parts);
        return first === networkHome && (parts[0] === "settings.yaml" || parts[0] === ".dsh") ? `/${result}` : result;
      });
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      try {
        await syncBakedKeys(networkHome, NEW_KEY);
        assert.match(await readFile(configPath, "utf8"), new RegExp(NEW_KEY));
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });
  });

  it("re-points the custom copy too, so a rotation can delete the old key", async () => {
    await withTempHome("sync-custom-both", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      const { harnesses } = await readGlobalConfig(home);
      assert.deepEqual(harnesses.codex.customPaths, [{ configPath: customPath }]);

      const { notes, unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      for (const file of [codexConfigPath(home), customPath]) {
        const text = await readFile(file, "utf8");
        assert.match(text, new RegExp(NEW_KEY), file);
        assert.doesNotMatch(text, new RegExp(OLD_KEY), file);
      }
      assert.ok(notes.some((note) => note.includes(customPath)), notes.join("\n"));
    });
  });

  it("does not probe descendants of a rejected Windows DeepSeek parent", { skip: process.platform === "win32" }, async () => {
    await withTempHome("sync-windows-linked-deepseek-", async (home) => {
      const original = path.join(home, "original");
      const linked = path.join(home, "linked & echo injected");
      const configPath = path.join(linked, "settings.yaml");
      await mkdir(original);
      await symlink(original, linked, "dir");
      const customPaths = [{ configPath }];
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths } } });
      const probes = [];
      const methods = ["lstat", "stat"];
      const originals = methods.map((method) => fs[method]);
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      for (const [index, method] of methods.entries()) {
        fs[method] = (file, ...args) => {
          if (String(file).startsWith(linked + path.sep)) probes.push(file);
          return originals[index](file, ...args);
        };
      }
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      try {
        const result = await syncBakedKeys(home, NEW_KEY);
        assert.ok(result.unconfirmed.some(({ hint }) => hint === deepseekConfigHint(configPath)));
        assert.ok(result.unconfirmed.every(({ hint }) => !hint.includes("echo injected")));
        assert.deepEqual(probes, []);
      } finally {
        Object.defineProperty(process, "platform", platform);
        for (const [index, method] of methods.entries()) fs[method] = originals[index];
        syncBuiltinESMExports();
      }
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, customPaths);
    });
  });

  it("confirms a custom-only Codex connection without requiring a default config", async () => {
    await withTempHome("sync-codex-custom-only", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await mkdir(path.dirname(customPath), { recursive: true });
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      const login = await runFireconnect(["login", "--api-key", OLD_KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const on = await runFireconnect(["codex", "on", "--config-path", customPath], env);
      assert.equal(on.code, 0, on.stderr);
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      assert.match(await readFile(customPath, "utf8"), new RegExp(NEW_KEY));
      await assert.rejects(readFile(codexConfigPath(home)), { code: "ENOENT" });
    });
  });

  it("confirms a custom-only OpenCode connection without requiring a default config", async () => {
    await withTempHome("sync-opencode-custom-only", async (home) => {
      const customPath = path.join(home, "work", "opencode.json");
      await mkdir(path.dirname(customPath), { recursive: true });
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      const login = await runFireconnect(["login", "--api-key", OLD_KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const on = await runFireconnect(["opencode", "on", "--config-path", customPath], env);
      assert.equal(on.code, 0, on.stderr);
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      const config = await readFile(customPath, "utf8");
      assert.match(config, new RegExp(NEW_KEY));
      assert.doesNotMatch(config, new RegExp(OLD_KEY));
      await assert.rejects(readFile(opencodeConfigPath(home)), { code: "ENOENT" });
      assert.deepEqual(await syncBakedKeys(home, NEW_KEY), { notes: [], unconfirmed: [] });
      assert.equal(await readFile(customPath, "utf8"), config);
    });
  });

  it("keeps the old key when a custom copy can't be re-pointed, naming the command", async () => {
    await withTempHome("sync-custom-unconfirmed", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      // The custom file no longer routes through Fireworks in a way Nexus can
      // rewrite (here: emptied), so its copy can't be confirmed.
      await writeFile(customPath, "");

      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, [{ label: "Codex", hint: `nexus codex on --config-path ${shellQuote(customPath)}` }]);
    });
  });

  it("off at the custom path forgets it; off at the default still syncs the custom copy", async () => {
    await withTempHome("sync-custom-off", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      const env = await connectCodexTwice(home, customPath);

      const offDefault = await runFireconnect(["codex", "off"], env);
      assert.equal(offDefault.code, 0, offDefault.stderr);
      // `off` at the default clears the harness's enabled flag, but the custom
      // config still holds the key, so it is still synced.
      const afterDefaultOff = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(afterDefaultOff.unconfirmed, []);
      assert.match(await readFile(customPath, "utf8"), new RegExp(NEW_KEY));

      const offCustom = await runFireconnect(["codex", "off", "--config-path", customPath], env);
      assert.equal(offCustom.code, 0, offCustom.stderr);
      assert.equal((await readGlobalConfig(home)).harnesses.codex.customPaths, undefined);
    });
  });

  it("finds a custom path connected before it was recorded, through its backup", async () => {
    await withTempHome("sync-custom-legacy", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      // An install from before `customPaths`: same files, no record.
      const config = await readGlobalConfig(home);
      const { customPaths: _dropped, ...codex } = config.harnesses.codex;
      await writeGlobalConfig(home, { harnesses: { ...config.harnesses, codex } });

      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.match(await readFile(customPath, "utf8"), new RegExp(NEW_KEY));
    });
  });
  it("off at the custom path keeps the default copy in the sync", async () => {
    await withTempHome("sync-custom-off-custom", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      const env = await connectCodexTwice(home, customPath);
      const off = await runFireconnect(["codex", "off", "--config-path", customPath], env);
      assert.equal(off.code, 0, off.stderr);
      // The default config is still routed, so the harness stays enabled.
      assert.equal((await readGlobalConfig(home)).harnesses.codex.enabled, true);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.match(await readFile(codexConfigPath(home), "utf8"), new RegExp(NEW_KEY));
    });
  });

  it("doesn't record or flag a --config-path that names the default file", async () => {
    await withTempHome("sync-custom-is-default", async (home) => {
      await connectCodexTwice(home, codexConfigPath(home));
      assert.equal((await readGlobalConfig(home)).harnesses.codex.customPaths, undefined);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
    });
  });

  it("still syncs a Fireworks copy when the harness's default config is on Azure", async () => {
    await withTempHome("sync-custom-azure-default", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      const config = await readGlobalConfig(home);
      await writeGlobalConfig(home, { harnesses: { ...config.harnesses, codex: { ...config.harnesses.codex, provider: "azure" } } });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.match(await readFile(customPath, "utf8"), new RegExp(NEW_KEY));
    });
  });

  it("rejects an OpenCode custom path swapped to a named pipe before confirmation", { skip: process.platform === "win32" }, async () => {
    await withTempHome("sync-opencode-confirm-fifo-", async (home) => {
      const customPath = path.join(home, "opencode.json");
      assert.equal(spawnSync("mkfifo", [customPath]).status, 0);
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { opencodeHoldsKey } from ${JSON.stringify(new URL("../../lib/harnesses/opencode/core.mjs", import.meta.url).href)};
        const confirmed = await opencodeHoldsKey(process.argv[1], process.argv[2]).catch(() => false);
        console.log(confirmed);
      `, customPath, NEW_KEY], { encoding: "utf8", timeout: 3000 });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      assert.equal(result.stdout.trim(), "false");
    });
  });

  it("reports a named pipe at a recorded path instead of blocking on it", { skip: process.platform === "win32" }, async () => {
    await withTempHome("sync-custom-fifo", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      await rm(customPath);
      assert.equal(spawnSync("mkfifo", [customPath]).status, 0);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, [{ label: "Codex", hint: `nexus codex on --config-path ${shellQuote(customPath)}` }]);
    });
  });

  it("records --data-dir with the config it backs up", async () => {
    await withTempHome("sync-custom-data-dir", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      const dataDir = path.join(home, "work", "nexus-codex");
      await connectCodexTwice(home, customPath, ["--data-dir", dataDir]);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.codex.customPaths, [{ configPath: customPath, dataDir }]);
    });
  });

  it("quotes a path in a re-run hint so nothing in it expands", () => {
    assert.equal(pathOverrideFlags({ configPath: "/work/config.toml" }, { platform: "linux" }), "--config-path /work/config.toml");
    assert.equal(pathOverrideFlags({ configPath: "/x/$(touch pwn)/c.toml" }, { platform: "linux" }), "--config-path '/x/$(touch pwn)/c.toml'");
    assert.equal(pathOverrideFlags({ configPath: "/it's/c" }, { platform: "linux" }), "--config-path '/it'\\''s/c'");
  });

  it("uses Windows double-quoting for metacharacter-free paths and omits flags when cmd.exe metacharacters are present", () => {
    assert.equal(
      pathOverrideFlags({ configPath: "C:\\work\\config.toml" }, { platform: "win32" }),
      "--config-path C:\\work\\config.toml",
    );
    assert.equal(
      pathOverrideFlags({ configPath: "C:\\Users\\Alice Smith\\config.toml" }, { platform: "win32" }),
      '--config-path "C:\\Users\\Alice Smith\\config.toml"',
    );
    assert.equal(
      pathOverrideFlags(
        { settingsPath: "C:\\Users\\Alice Smith\\.claude\\settings.json", dataDir: "C:\\Users\\Alice Smith\\data" },
        { platform: "win32" },
      ),
      '--settings-path "C:\\Users\\Alice Smith\\.claude\\settings.json" --data-dir "C:\\Users\\Alice Smith\\data"',
    );
    for (const bad of [
      "C:\\work\\a&calc\\settings.json",
      "C:\\work\\a|calc\\settings.json",
      "C:\\work\\a<in\\settings.json",
      "C:\\work\\a>out\\settings.json",
      "C:\\work\\a^b\\settings.json",
      "C:\\work\\%TEMP%\\settings.json",
      'C:\\work\\a"b\\settings.json',
      "C:\\work\\!PATH!\\settings.json",
      "C:\\work\\a\rb\\settings.json",
      "C:\\work\\a\nb\\settings.json",
      "C:\\work\\$env\\settings.json",
      "C:\\work\\`id`\\settings.json",
      "C:\\work\\trailing\\",
    ]) {
      assert.equal(shellQuote(bad, { platform: "win32" }), null, `expected null for ${JSON.stringify(bad)}`);
      assert.equal(
        pathOverrideFlags({ settingsPath: bad, dataDir: "C:\\safe\\data" }, { platform: "win32" }),
        "",
        `expected empty flags for ${JSON.stringify(bad)}`,
      );
      assert.equal(
        pathOverrideFlags({ settingsPath: "C:\\safe\\settings.json", dataDir: bad }, { platform: "win32" }),
        "",
        `expected empty flags when dataDir is ${JSON.stringify(bad)}`,
      );
    }
  });
  it("re-points a disabled harness's custom copy that shares the default file (Pi's auth.json)", async () => {
    await withTempHome("sync-custom-pi-shared", async (home) => {
      // Pi keeps one auth.json per directory, so a custom settings file next
      // to the default one shares it. Pi is off at the default path.
      const settingsPath = path.join(path.dirname(piSettingsPath(home, "")), "work.json");
      await mkdir(path.dirname(piAuthPath(home)), { recursive: true });
      await writeFile(piAuthPath(home), JSON.stringify({ fireworks: { type: "api_key", key: OLD_KEY, managedBy: "fireconnect" } }));
      await writeGlobalConfig(home, { harnesses: { pi: { enabled: false, customPaths: [{ settingsPath }] } } });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.equal(JSON.parse(await readFile(piAuthPath(home), "utf8")).fireworks.key, NEW_KEY);
    });
  });

  it("counts two records of one file once", async () => {
    await withTempHome("sync-custom-same-file", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      const config = await readGlobalConfig(home);
      const customPaths = [{ configPath: customPath }, { configPath: customPath, dataDir: path.join(home, ".nexus", "codex") }];
      await writeGlobalConfig(home, { harnesses: { ...config.harnesses, codex: { ...config.harnesses.codex, customPaths } } });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
    });
  });

  // Windows filenames cannot contain control characters (ESC), so the path cannot exist there.
  it("prints a path's control characters as ?, so a filename can't drive the terminal", { skip: process.platform === "win32" && "Windows filenames cannot contain control characters" }, async () => {
    await withTempHome("sync-custom-escape", async (home) => {
      const customPath = path.join(home, "work\u001b[2J", "config.toml");
      await connectCodexTwice(home, customPath);
      await writeFile(customPath, "");
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.equal(unconfirmed.length, 1);
      assert.doesNotMatch(unconfirmed[0].hint, /\u001b/);
      assert.match(unconfirmed[0].hint, /work\?\[2J/);
    });
  });
  it("leaves no record when on fails before routing the custom config", async () => {
    await withTempHome("sync-custom-failed-on", async (home) => {
      await mkdir(path.dirname(codexConfigPath(home)), { recursive: true });
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      // The config's parent is a regular file, so nothing can be written there.
      await writeFile(path.join(home, "blocker"), "");
      const on = await runFireconnect(["codex", "on", "--config-path", path.join(home, "blocker", "config.toml")], env);
      assert.notEqual(on.code, 0);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.customPaths, undefined);
    });
  });
  it("keeps a custom legacy DeepSeek install recorded when no Nexus profile exists yet", async () => {
    await withTempHome("sync-custom-deepseek-legacy", async (home) => {
      const configPath = path.join(home, "work", "settings.yaml");
      const dataDir = deepseekDataDir(home);
      await mkdir(dataDir, { recursive: true });
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, "{}\n");
      await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({
        settingsSnapshot: { existed: false, raw: "" },
      }));
      await writeGlobalConfig(home, {
        harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } },
      });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === deepseekConfigHint(configPath)));
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
    });
  });
  it("retains a custom DeepSeek path when only its recovery backup remains", async () => {
    await withTempHome("sync-custom-deepseek-backup-only", async (home) => {
      const configPath = path.join(home, "deleted", "settings.yaml");
      const dataDir = deepseekDataDir(home);
      await mkdir(dataDir, { recursive: true });
      const backup = deepseekBackupPath(dataDir, configPath);
      const raw = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
      await writeFile(backup, raw);
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } } });
      await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
      assert.equal(await readFile(backup, "utf8"), raw);
    });
  });

  it("retains a custom DeepSeek recovery record for shared credentials without a backup", async () => {
    await withTempHomeEnv("sync-custom-deepseek-no-backup", async (home) => {
      const configPath = path.join(home, "work", "settings.yaml");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      const envPath = path.join(path.dirname(configPath), ".env");
      const env = `FIREWORKS_API_KEY=${OLD_KEY}\n`;
      await writeFile(envPath, env);
      await writeGlobalConfig(home, {
        harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } },
      });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === deepseekConfigHint(configPath)));
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
      assert.equal(await readFile(envPath, "utf8"), env);
    });
  });
  it("retains a custom DeepSeek recovery record for provider headers without holding the Fireworks key", async () => {
    await withTempHomeEnv("sync-custom-deepseek-headers", async (home) => {
      const configPath = path.join(home, "work", "settings.yaml");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, JSON.stringify(patchDeepseekFireworksSettings({}, {
        modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" },
      })));
      await writeGlobalConfig(home, {
        harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } },
      });
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
    });
  });
  it("keeps an interrupted custom DeepSeek credential write in the recovery inventory", async () => {
    await withTempHome("sync-custom-deepseek-interrupted", async (home) => {
      const configPath = path.join(home, "work", "settings.yaml");
      const profile = deepseekNexusProfile(configPath);
      await mkdir(profile.dir, { recursive: true, mode: 0o700 });
      const temp = path.join(profile.dir, "..credentials.yaml.0123456789ab.tmp");
      const raw = `NEXUS_DSH_FIREWORKS_API_KEY: ${OLD_KEY}\n`;
      await writeFile(profile.ownerPath, "nexus\n", { mode: 0o600 });
      await writeFile(temp, raw, { mode: 0o600 });
      await writeGlobalConfig(home, {
        harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } },
      });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === deepseekConfigHint(configPath)));
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
      assert.equal(await readFile(temp, "utf8"), raw);
    });
  });
  it("retains a recorded custom DeepSeek profile that stopped after claiming ownership", async () => {
    await withTempHome("sync-custom-deepseek-claim-only", async (home) => {
      const configPath = path.join(home, "work", "settings.yaml");
      const profile = deepseekNexusProfile(configPath);
      const customPaths = [{ configPath }];
      await mkdir(profile.dir, { recursive: true, mode: 0o700 });
      await writeFile(profile.ownerPath, "nexus\n", { mode: 0o600 });
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths } } });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, customPaths);
    });
  });
  it("blocks key retirement for an interrupted default DeepSeek credential write", async () => {
    await withTempHome("sync-deepseek-interrupted-default", async (home) => {
      const settingsPath = path.join(home, ".dsh", "settings.yaml");
      const profile = deepseekNexusProfile(settingsPath);
      await mkdir(profile.dir, { recursive: true, mode: 0o700 });
      const temp = path.join(profile.dir, "..credentials.yaml.0123456789ab.tmp");
      const raw = `NEXUS_DSH_FIREWORKS_API_KEY: ${OLD_KEY}\n`;
      await writeFile(profile.ownerPath, "nexus\n", { mode: 0o600 });
      await writeFile(temp, raw, { mode: 0o600 });
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, [{
        label: "DeepSeek Harness", hint: "nexus deepseek on",
      }]);
      assert.equal(await readFile(temp, "utf8"), raw);
    });
  });
  it("does not block key retirement for a deleted ambient DeepSeek home with a surviving backup", async () => {
    await withTempHome("sync-deepseek-deleted-ambient", async (home) => {
      const ambient = path.join(home, "deleted");
      const settingsPath = path.join(ambient, "settings.yaml");
      const dataDir = path.join(home, "backups");
      const backup = deepseekBackupPath(dataDir, settingsPath);
      const raw = JSON.stringify({ envSnapshot: { existed: false, raw: "" } });
      const customPaths = [{ configPath: settingsPath, dataDir }];
      await mkdir(dataDir, { recursive: true });
      await writeFile(backup, raw, { mode: 0o600 });
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths } } });
      process.env.DSH_HOME = ambient;
      try {
        assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      } finally {
        delete process.env.DSH_HOME;
      }
      assert.equal(await readFile(backup, "utf8"), raw);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, customPaths);
    });
  });
  it("keeps the original DeepSeek path so uninstall can match an old ownership backup", async () => {
    await withTempHome("sync-custom-deepseek-deleted", async (home) => {
      const configPath = path.join(home, "deleted", "settings.yaml");
      const dataDir = deepseekDataDir(home);
      await mkdir(dataDir, { recursive: true });
      await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({ nexusProfile: true }));
      await writeGlobalConfig(home, {
        harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } },
      });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(unconfirmed, []);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
    });
  });
  it("rotates readable scoped DeepSeek credentials even when the legacy backup is malformed", async () => {
    await withTempHome("sync-custom-deepseek-malformed", async (home) => {
      const configPath = path.join(home, "custom", "settings.yaml");
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on", "--config-path", configPath], env);
      assert.equal(on.code, 0, on.stderr);
      const dataDir = deepseekDataDir(home);
      await mkdir(dataDir, { recursive: true });
      await writeFile(deepseekBackupPath(dataDir, configPath), "{");
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === deepseekConfigHint(configPath)));
      assert.match(await readFile(deepseekNexusProfile(configPath).credentialsPath, "utf8"), new RegExp(NEW_KEY));
    });
  });

  it("keeps retirement unconfirmed when two DeepSeek backups target the same profile", async () => {
    await withTempHome("sync-deepseek-ambiguous-backups", async (home) => {
      const configPath = path.join(home, ".dsh", "settings.yaml");
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const customPaths = ["first", "second"].map((dir) => ({ configPath, dataDir: path.join(home, dir) }));
      const raw = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
      for (const { dataDir } of customPaths) {
        await mkdir(dataDir);
        await writeFile(deepseekBackupPath(dataDir, configPath), raw);
      }
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths } } });

      const { notes, unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(notes.some((note) => note.includes("Couldn't verify DeepSeek recovery backups")));
      assert.deepEqual(unconfirmed, [{ label: "DeepSeek Harness", hint: "nexus deepseek on" }]);
      assert.match(await readFile(deepseekNexusProfile(configPath).credentialsPath, "utf8"), new RegExp(NEW_KEY));
      for (const { dataDir } of customPaths) assert.equal(await readFile(deepseekBackupPath(dataDir, configPath), "utf8"), raw);
    });
  });

  it("does not confirm default DeepSeek rotation when its scoped key lost the ownership marker", async () => {
    await withTempHome("sync-deepseek-unmarked-key", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const credentials = await readFile(profile.credentialsPath, "utf8");
      await unlink(profile.ownerPath);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
      assert.equal(await readFile(profile.credentialsPath, "utf8"), credentials);
    });
  });

  it("does not hold back key retirement for unrelated records in a disconnected DeepSeek profile", async () => {
    await withTempHome("sync-deepseek-remaining-records", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const credentials = await readFile(profile.credentialsPath, "utf8");
      await writeFile(profile.credentialsPath, credentials + "records:\n  example: { kind: token, value: example-token }\n");
      const off = await runFireconnect(["deepseek", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      const remaining = await readFile(profile.credentialsPath, "utf8");
      assert.match(remaining, /example-token/);
      assert.ok(await readFile(profile.ownerPath, "utf8"));
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(!unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
      assert.equal(await readFile(profile.credentialsPath, "utf8"), remaining);
    });
  });

  it("does not confirm default DeepSeek rotation with an unverified shared key", async () => {
    await withTempHome("sync-deepseek-shared-key", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      assert.equal((await runFireconnect(["deepseek", "on"], env)).code, 0);
      const settingsPath = path.join(home, ".dsh", "settings.yaml");
      const dataDir = deepseekDataDir(home);
      await mkdir(dataDir, { recursive: true });
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
      await writeFile(backupPath, backup);
      const shared = path.join(home, ".dsh", ".env");
      await writeFile(shared, `FIREWORKS_API_KEY=${OLD_KEY}\n`);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), new RegExp(OLD_KEY));
      assert.equal(await readFile(shared, "utf8"), `FIREWORKS_API_KEY=${OLD_KEY}\n`);
      assert.equal(await readFile(backupPath, "utf8"), backup);
    });
  });

  it("leaves the scoped DeepSeek credential unchanged when the same key is live and unbacked", async () => {
    await withTempHomeEnv("sync-deepseek-unbacked-shared-key", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      assert.equal((await runFireconnect(["deepseek", "on"], env)).code, 0);
      const settingsPath = path.join(home, ".dsh", "settings.yaml");
      const shared = path.join(home, ".dsh", ".env");
      const raw = `FIREWORKS_API_KEY=${OLD_KEY}\n`;
      await writeFile(shared, raw);
      await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), new RegExp(OLD_KEY));
      assert.equal(await readFile(shared, "utf8"), raw);
    });
  });

  it("uses a recorded snapshot before classifying the ambient shared key as unbacked", async () => {
    await withTempHomeEnv("sync-deepseek-backed-ambient", async (home) => {
      const ambient = path.join(home, "ambient");
      const settingsPath = path.join(ambient, "settings.yaml");
      const dataDir = path.join(home, "backups");
      const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], env);
      assert.equal(on.code, 0, on.stderr);
      const shared = path.join(ambient, ".env");
      const raw = "FIREWORKS_API_KEY=fw_test_preexisting_shared\n";
      await writeFile(shared, raw);
      await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await mkdir(dataDir, { recursive: true });
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        envSnapshot: { existed: true, raw },
      }));
      process.env.DSH_HOME = ambient;
      try {
        assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      } finally {
        delete process.env.DSH_HOME;
      }
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), new RegExp(NEW_KEY));
      assert.equal(await readFile(shared, "utf8"), raw);
    });
  });

  it("does not block key retirement for unreadable DeepSeek settings without a shared Fireworks key", async () => {
    await withTempHome("sync-deepseek-irrelevant-settings-", async (home) => {
      const standard = path.join(home, ".dsh");
      const ambient = path.join(home, "ambient");
      await mkdir(standard);
      await mkdir(ambient);
      await writeFile(path.join(standard, "settings.yaml"), "base: &base {setting: true}\ncustom:\n  <<: *base\n");
      await writeFile(path.join(ambient, "settings.yaml"), "{invalid");
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      process.env.DSH_HOME = ambient;
      try {
        assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
        await writeFile(path.join(ambient, ".env"), `FIREWORKS_API_KEY=${OLD_KEY}\n`);
        assert.ok((await syncBakedKeys(home, NEW_KEY)).unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
        await writeFile(path.join(ambient, ".env"), `USER_SETTING=example\r\nexport FIREWORKS_API_KEY="${OLD_KEY}"\r\n`);
        assert.ok((await syncBakedKeys(home, NEW_KEY)).unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
      } finally {
        delete process.env.DSH_HOME;
      }
    });
  });

  it("does not rotate an unregistered Nexus profile selected by DSH_HOME", async () => {
    await withTempHome("sync-deepseek-unregistered-", async (home) => {
      const otherHome = path.join(home, "other-installation");
      const dataDir = deepseekDataDir(home);
      const standard = path.join(home, ".dsh", "settings.yaml");
      const other = path.join(otherHome, "settings.yaml");
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], { HOME: home, FIREWORKS_API_KEY: "" })).code, 0);
      for (const settingsPath of [standard, other]) {
        await enableDeepseekFireworks({
          settingsPath, dataDir, effectiveApiKey: OLD_KEY,
          credentialsPath: path.join(path.dirname(settingsPath), ".credentials.yaml"),
        });
      }
      const otherCredentials = deepseekNexusProfile(other).credentialsPath;
      const original = await readFile(otherCredentials, "utf8");
      process.env.DSH_HOME = otherHome;
      try {
        const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
        assert.ok(unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
        assert.equal(await readFile(otherCredentials, "utf8"), original);
        assert.match(await readFile(deepseekNexusProfile(standard).credentialsPath, "utf8"), new RegExp(NEW_KEY));
      } finally {
        delete process.env.DSH_HOME;
      }
    });
  });

  it("does not let login in a second Nexus home replace a key written by the first home", async () => {
    await withTempHome("sync-deepseek-first-home", async (first) => {
      await withTempHome("sync-deepseek-second-home", async (second) => {
        const settingsPath = path.join(second, ".dsh", "settings.yaml");
        const env = { HOME: first, DSH_HOME: "", FIREWORKS_API_KEY: "" };
        const secondEnv = { ...env, HOME: second };
        assert.equal((await runFireconnect(["login", "--api-key", NEW_KEY], secondEnv)).code, 0);
        assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
        const on = await runFireconnect(["deepseek", "on", "--config-path", settingsPath], env);
        assert.equal(on.code, 0, on.stderr);
        const credentialsPath = deepseekNexusProfile(settingsPath).credentialsPath;
        const original = await readFile(credentialsPath, "utf8");
        const login = await runFireconnect(["login", "--api-key", "fw_test_new_second_home"], secondEnv);
        assert.equal(login.code, 0, login.stderr);
        assert.equal(await readFile(credentialsPath, "utf8"), original);
      });
    });
  });

  it("confirms the already-current standard DeepSeek key when DSH_HOME points elsewhere", async () => {
    await withTempHome("sync-deepseek-already-current", async (home) => {
      const env = { HOME: home, DSH_HOME: "", FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", NEW_KEY], env)).code, 0);
      const on = await runFireconnect(["deepseek", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      process.env.DSH_HOME = path.join(home, "elsewhere");
      try {
        assert.deepEqual((await syncBakedKeys(home, NEW_KEY)).unconfirmed, []);
      } finally {
        delete process.env.DSH_HOME;
      }
    });
  });

  it("updates the enabled default DeepSeek profile without a usable previous key", async () => {
    await withTempHome("sync-deepseek-login-after-logout", async (home) => {
      const settingsPath = path.join(home, ".dsh", "settings.yaml");
      await enableDeepseekFireworks({
        settingsPath, dataDir: deepseekDataDir(home), effectiveApiKey: OLD_KEY,
        credentialsPath: path.join(path.dirname(settingsPath), ".credentials.yaml"),
      });
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
      const nextKey = "fw_test_followup_sync";
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY, { previousKey: "" })).unconfirmed, []);
      assert.deepEqual((await syncBakedKeys(home, nextKey, { previousKey: nextKey })).unconfirmed, []);
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), /fw_test_followup_sync/);
    });
  });

  it("updates a custom DeepSeek profile through a verified alias only if the old key matches", { skip: process.platform === "win32" }, async () => {
    await withTempHome("sync-deepseek-recorded-alias", async (home) => {
      const directory = path.join(home, "custom");
      const settingsPath = path.join(directory, "settings.yaml");
      const alias = path.join(home, "alias");
      await enableDeepseekFireworks({
        settingsPath, dataDir: deepseekDataDir(home), effectiveApiKey: OLD_KEY,
        credentialsPath: path.join(directory, ".credentials.yaml"),
      });
      await symlink(directory, alias, "dir");
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath: path.join(alias, "settings.yaml") }] } } });
      assert.ok((await syncBakedKeys(home, NEW_KEY, { previousKey: "" })).unconfirmed.length);
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), new RegExp(OLD_KEY));
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY, { previousKey: OLD_KEY })).unconfirmed, []);
      assert.match(await readFile(deepseekNexusProfile(settingsPath).credentialsPath, "utf8"), new RegExp(NEW_KEY));
      const other = path.join(home, "replacement", "settings.yaml");
      await enableDeepseekFireworks({
        settingsPath: other, dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_other_install",
        credentialsPath: path.join(path.dirname(other), ".credentials.yaml"),
      });
      await unlink(alias);
      await symlink(path.dirname(other), alias, "dir");
      assert.ok((await syncBakedKeys(home, "fw_test_third_key", { previousKey: NEW_KEY })).unconfirmed.length);
      assert.match(await readFile(deepseekNexusProfile(other).credentialsPath, "utf8"), /fw_test_other_install/);
    });
  });

  it("does not rotate a recorded DeepSeek profile reclaimed by another Nexus installation", async () => {
    await withTempHome("sync-deepseek-stale-record", async (home) => {
      const otherHome = path.join(home, "other-installation");
      const directory = path.join(home, "shared");
      await mkdir(otherHome, { mode: 0o700 });
      await mkdir(directory, { mode: 0o700 });
      const settingsPath = path.join(await fs.realpath(directory), "settings.yaml");
      const credentialsPath = path.join(path.dirname(settingsPath), ".credentials.yaml");
      for (const installationHome of [home, otherHome]) {
        await enableDeepseekFireworks({
          settingsPath, credentialsPath, installationHome, dataDir: deepseekDataDir(installationHome), effectiveApiKey: OLD_KEY,
        });
        await writeGlobalConfig(installationHome, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath: settingsPath }] } } });
      }
      const profile = deepseekNexusProfile(settingsPath);
      const before = await readFile(profile.credentialsPath, "utf8");
      const result = await syncBakedKeys(home, NEW_KEY, { previousKey: OLD_KEY });
      assert.ok(result.unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
      assert.equal(await readFile(profile.credentialsPath, "utf8"), before);
      assert.deepEqual((await syncBakedKeys(otherHome, NEW_KEY, { previousKey: "" })).unconfirmed, []);
      assert.match(await readFile(profile.credentialsPath, "utf8"), new RegExp(NEW_KEY));
    });
  });

  it("does not authorize a different default key when only a custom DeepSeek home is connected", async () => {
    await withTempHome("sync-deepseek-custom-only", async (home) => {
      const env = { HOME: home, DSH_HOME: "", FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
      const defaultSettings = path.join(home, ".dsh", "settings.yaml");
      const customSettings = path.join(home, "custom", "settings.yaml");
      for (const [settingsPath, effectiveApiKey] of [[defaultSettings, "fw_test_other_install"], [customSettings, OLD_KEY]]) {
        await enableDeepseekFireworks({
          settingsPath, dataDir: deepseekDataDir(home), effectiveApiKey,
          credentialsPath: path.join(path.dirname(settingsPath), ".credentials.yaml"),
        });
      }
      const configPath = path.join(await fs.realpath(path.dirname(customSettings)), "settings.yaml");
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath }] } } });
      assert.ok((await syncBakedKeys(home, NEW_KEY, { previousKey: OLD_KEY })).unconfirmed.length);
      assert.match(await readFile(deepseekNexusProfile(defaultSettings).credentialsPath, "utf8"), /fw_test_other_install/);
      assert.match(await readFile(deepseekNexusProfile(customSettings).credentialsPath, "utf8"), new RegExp(NEW_KEY));
      const on = await runFireconnect(["deepseek", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      assert.deepEqual((await syncBakedKeys(home, NEW_KEY, { previousKey: "" })).unconfirmed, []);
      assert.match(await readFile(deepseekNexusProfile(defaultSettings).credentialsPath, "utf8"), new RegExp(NEW_KEY));
    });
  });
  for (const blocked of ["credentialsPath", "patchPath"]) {
    it(`refuses a custom DeepSeek profile with a named pipe at ${blocked}`, { skip: process.platform === "win32" }, async () => {
      await withTempHome("sync-custom-deepseek-fifo", async (home) => {
        const settingsPath = path.join(home, "work", "dsh", "settings.yaml");
        const env = { HOME: home, FIREWORKS_API_KEY: "" };
        assert.equal((await runFireconnect(["login", "--api-key", OLD_KEY], env)).code, 0);
        const on = await runFireconnect(["deepseek", "on", "--config-path", settingsPath], env);
        assert.equal(on.code, 0, on.stderr);
        const profile = deepseekNexusProfile(settingsPath);
        const homeEnv = path.join(profile.home, ".env");
        assert.equal(spawnSync("mkfifo", [homeEnv]).status, 0);

        const sync = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
          import { syncBakedKeys } from ${JSON.stringify(new URL("../../lib/keys/sync.mjs", import.meta.url).href)};
          console.log(JSON.stringify(await syncBakedKeys(process.env.HOME, ${JSON.stringify(NEW_KEY)})));
        `], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 5000 });
        const regular = sync();
        assert.equal(regular.status, 0, regular.stderr || regular.error?.message);
        const hint = deepseekConfigHint(settingsPath);
        assert.ok(!JSON.parse(regular.stdout).unconfirmed.some((entry) => entry.hint === hint));
        assert.match(await readFile(profile.credentialsPath, "utf8"), new RegExp(NEW_KEY));
        await rm(profile[blocked]);
        assert.equal(spawnSync("mkfifo", [profile[blocked]]).status, 0);
        const fifo = sync();
        assert.equal(fifo.status, 0, fifo.stderr || fifo.error?.message);
        assert.ok(JSON.parse(fifo.stdout).unconfirmed.some((entry) => entry.hint === hint));
      });
    });
  }
  it("forgets a recorded config whose files are gone, instead of keeping every rotation's old key", async () => {
    await withTempHome("sync-custom-gone", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      await rm(path.join(home, "work"), { recursive: true, force: true });

      const first = await syncBakedKeys(home, NEW_KEY);
      assert.deepEqual(first.unconfirmed, []);
      assert.ok(first.notes.includes(`Forgot Codex's config at ${customPath}: the file is gone.`), first.notes.join("\n"));
      assert.equal((await readGlobalConfig(home)).harnesses.codex.customPaths, undefined);
      // The next rotation is clean too, with nothing more to say about it.
      const second = await syncBakedKeys(home, `${NEW_KEY}x`);
      assert.deepEqual(second.unconfirmed, []);
      assert.ok(!second.notes.some((note) => note.startsWith("Forgot")), second.notes.join("\n"));
    });
  });
  it("keeps a recorded config it can't stat, instead of calling it gone", {
    // Root reads through chmod 000, and Windows has no POSIX modes.
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async () => {
    await withTempHome("sync-custom-unreadable", async (home) => {
      const customPath = path.join(home, "work", "codex", "config.toml");
      await connectCodexTwice(home, customPath);
      const locked = path.join(home, "work");
      await chmod(locked, 0o000);
      try {
        const { unconfirmed, notes } = await syncBakedKeys(home, NEW_KEY);
        assert.ok(unconfirmed.some(({ hint }) => hint === `nexus codex on --config-path ${shellQuote(customPath)}`), JSON.stringify(unconfirmed));
        assert.ok(!notes.some((note) => note.startsWith("Forgot")), notes.join("\n"));
      } finally {
        await chmod(locked, 0o755);
      }
      assert.deepEqual((await readGlobalConfig(home)).harnesses.codex.customPaths, [{ configPath: customPath }]);
    });
  });
});
