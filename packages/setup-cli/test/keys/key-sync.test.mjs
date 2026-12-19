import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { syncBakedKeys, syncBakedKeysAfterStore } from "../../lib/keys/sync.mjs";
import { piAuthPath } from "../../lib/harnesses/pi/core.mjs";
import { userSettingsPath } from "../../lib/harnesses/claude/core.mjs";
import { OPENCODE_FIREWORKS_BASE_URL, opencodeConfigPath, opencodeDataDir } from "../../lib/harnesses/opencode/core.mjs";
import { resolveOpencodeRateAuth } from "../../lib/harnesses/opencode/nexus-plugin/rate.mjs";
import { mirrorOpencodeV2Providers } from "../../lib/harnesses/opencode/providers-v2.mjs";
import { revokeReplacedKey } from "../../lib/auth/login/flows.mjs";
import { writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { claudeDesktopDataDir } from "../../lib/harnesses/claude-desktop/core.mjs";
import { thirdPartyDir } from "../../lib/harnesses/claude-desktop/lineup.mjs";
import { setSecret } from "../../lib/keys/secret-store.mjs";
import {
  addFireworksProvider,
  buildAzureModelEntry,
  buildModelEntry,
  chatLanguageModelsPath,
  isVscodeRunning,
  makeFireconnectSecretId,
  refreshVscodeGatewayKey,
  vscodeStateDbPath,
  writeChatLanguageModels,
} from "../../lib/harnesses/vscode/core.mjs";
import { aesEncrypt, linuxSecretServiceReachable } from "../../lib/harnesses/vscode/safestorage.mjs";
import {
  ensureItemTable,
  readItemTableValue,
  writeItemTableValue,
} from "../../lib/harnesses/vscode/vscdb-sqlite.mjs";
import { IS_WINDOWS, itIfSqlite, runCli, withTempHome } from "../helpers.mjs";

delete process.env.DSH_HOME;

const NEW_KEY = "fw_fresh_key_000000000000000000000";

async function enableHarnessesForSync(home, ids) {
  await writeGlobalConfig(home, {
    harnesses: Object.fromEntries(ids.map((id) => [id, { enabled: true, provider: "fireworks" }])),
  });
}

function startMockGatewayForKey(key) {
  const server = createServer((req, res) => {
    if (req.url !== "/verifyApiKey") {
      res.writeHead(404);
      res.end();
      return;
    }
    const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (auth === key) {
      res.writeHead(200, {
        "x-fireworks-developer-email": "dev@example.com",
        "x-fireworks-account-id": "acct-test",
      });
    } else {
      res.writeHead(401);
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function writeJsonFile(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2));
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writeDesktopProfile(home, { port = 8799, baseUrl = `http://127.0.0.1:${port}` } = {}) {
  const data = {
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayApiKey: "fw_stale_desktop_00000000000000000",
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    inferenceModels: [{ name: "claude-sonnet-4-5" }],
    coworkEgressAllowedHosts: ["*"],
  };
  const filePath = path.join(thirdPartyDir(home), "configLibrary", "profile-under-test.json");
  await writeJsonFile(filePath, data);
  await writeJsonFile(path.join(claudeDesktopDataDir(home), "profile-state.json"), {
    enabled: true, lane: "profile", port, profileId: "profile-under-test",
  });
  return { path: filePath, data };
}

describe("syncBakedKeysAfterStore", () => {
  it("re-bakes Claude's custom header", async () => {
    await withTempHome("key-sync-", async (home) => {
      await enableHarnessesForSync(home, ["claude"]);
      await writeJsonFile(userSettingsPath(home), {
        env: {
          ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference",
          ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_stale\nx-routing-preference: 3",
        },
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.equal(notes.length, 1, notes.join("\n"));
      assert.match(notes[0], /Claude Code/);

      const claude = await readJson(userSettingsPath(home));
      assert.equal(
        claude.env.ANTHROPIC_CUSTOM_HEADERS,
        `X-Fireworks-Api-Key: ${NEW_KEY}\nx-routing-preference: 3`,
      );

      // Second run: everything matches — no rewrites, no notes.
      assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
    });
  });

  it("re-bakes the gateway literal key for OpenCode (nexus-fireworks) and Pi (auth.json)", async () => {
    await withTempHome("key-sync-gateway-", async (home) => {
      await enableHarnessesForSync(home, ["opencode", "pi"]);
      // Direct/firerouter gateway configs store the Fireworks key as a plaintext
      // literal, not a legacy header. A login must refresh those too.
      await writeJsonFile(opencodeConfigPath(home, ""), {
        provider: {
          "nexus-fireworks": {
            options: { baseURL: "https://api.fireworks.ai/inference/v1", apiKey: "fw_stale_gateway_00000000000000000" },
            models: { "fireworks-ai/accounts/fireworks/models/glm-4p6": { name: "glm" } },
          },
        },
      });
      await writeJsonFile(piAuthPath(home), {
        fireworks: { type: "api_key", key: "fw_stale_gateway_00000000000000000", managedBy: "fireconnect" },
        other: { type: "api_key", key: "user-owned" }, // unmanaged — untouched
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.equal(notes.filter((n) => /Pi|OpenCode/.test(n)).length, 2, notes.join("\n"));

      const opencode = await readJson(opencodeConfigPath(home, ""));
      assert.equal(opencode.provider["nexus-fireworks"].options.apiKey, NEW_KEY);
      assert.equal(opencode.provider["nexus-fireworks"].options.baseURL, "https://api.fireworks.ai/inference/v1");

      const auth = await readJson(piAuthPath(home));
      assert.equal(auth.fireworks.key, NEW_KEY);
      assert.equal(auth.fireworks.managedBy, "fireconnect");
      assert.equal(auth.other.key, "user-owned");

      // Idempotent: nothing to change on a second run.
      assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
    });
  });

  for (const hasV2 of [false, true]) {
    it(`confirms an already-current OpenCode config ${hasV2 ? "with" : "without"} a v2 mirror without rewriting it`, async () => {
      await withTempHome("key-sync-opencode-current-", async (home) => {
        await enableHarnessesForSync(home, ["opencode"]);
        const configPath = opencodeConfigPath(home, "");
        const options = { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY };
        await writeJsonFile(configPath, {
          model: "nexus-fireworks/example-model",
          provider: { "nexus-fireworks": { options } },
          ...(hasV2 ? { providers: { "nexus-fireworks": { settings: options } } } : {}),
        });
        const before = await readFile(configPath, "utf8");

        assert.deepEqual(await syncBakedKeys(home, ` ${NEW_KEY} `), { notes: [], unconfirmed: [] });
        assert.equal(await readFile(configPath, "utf8"), before);
      });
    });
  }

  it("confirms an already-current OpenCode key at a model endpoint with a trailing slash", async () => {
    await withTempHome("key-sync-opencode-model-slash-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const id = "nexus-fireworks";
      const config = mirrorOpencodeV2Providers({
        model: `${id}/example-model`,
        provider: {
          [id]: {
            options: { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY },
            models: { "example-model": { provider: { api: `${OPENCODE_FIREWORKS_BASE_URL}/` } } },
          },
        },
        providers: {},
      }, [id]);
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY), { notes: [], unconfirmed: [] });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("leaves OpenCode unconfirmed when a backup is too large to read, without reading it", async () => {
    await withTempHome("key-sync-opencode-huge-backup-", async (home) => {
      await mkdir(opencodeDataDir(home), { recursive: true });
      const handle = await open(path.join(opencodeDataDir(home), "config-backup.0123456789abcdef.json"), "w", 0o600);
      await handle.truncate(65 * 1024 * 1024);
      await handle.close();
      await enableHarnessesForSync(home, ["opencode"]);
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      const opencode = unconfirmed.filter((entry) => entry.label === "OpenCode");
      assert.equal(opencode.length, 1, JSON.stringify(unconfirmed));
      assert.match(opencode[0].hint, /^nexus opencode on --config-path for the config an unreadable backup in .+ names, once that backup can be read \(keep it: nexus opencode off restores from it\)$/);
      assert.doesNotMatch(opencode[0].hint, /remov/);
    });
  });

  it("leaves OpenCode unconfirmed when a backup holds JSON that isn't an object", async () => {
    await withTempHome("key-sync-opencode-array-backup-", async (home) => {
      await mkdir(opencodeDataDir(home), { recursive: true });
      await writeFile(path.join(opencodeDataDir(home), "config-backup.0123456789abcdef.json"), "[]", { mode: 0o600 });
      const { unconfirmed } = await syncBakedKeys(home, NEW_KEY);
      assert.ok(unconfirmed.some((entry) => entry.label === "OpenCode" && entry.why), JSON.stringify(unconfirmed));
    });
  });

  it("does not confirm an already-current OpenCode key when the selected model overrides the endpoint", async () => {
    await withTempHome("key-sync-opencode-model-endpoint-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const id = "nexus-fireworks";
      const config = mirrorOpencodeV2Providers({
        model: `${id}/example-model`,
        provider: {
          [id]: {
            options: { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY },
            models: { "example-model": { provider: { api: "https://proxy.example.test/v1" } } },
          },
        },
        providers: {},
      }, [id]);
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY), {
        notes: [],
        unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
      });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("does not confirm an OpenCode key while a v2-only Nexus provider still uses the previous key", async () => {
    await withTempHome("key-sync-opencode-v2-only-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const previousKey = "fw_test_previous_key_000000000000";
      const options = { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY };
      const config = {
        model: "nexus-fireworks/example-model",
        provider: { "nexus-fireworks": { options } },
        providers: {
          "nexus-fireworks": { settings: options },
          "fireworks-ai": {
            headers: { "HTTP-Referer": "nexus/v1.0.0" },
            settings: { ...options, apiKey: previousKey },
          },
        },
      };
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");
      const auth = await resolveOpencodeRateAuth({
        pluginDir: path.join(path.dirname(configPath), "plugins", "fireworks-nexus"),
        providerId: "fireworks-ai",
        env: {},
        read: (file) => path.basename(file) === "nexus-config.json"
          ? JSON.stringify({ configFile: path.basename(configPath) })
          : readFile(file, "utf8"),
      });
      assert.equal(auth.apiKey, previousKey);

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY, { previousKey }), {
        notes: [],
        unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
      });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("does not confirm the selected legacy OpenCode provider while a v2-only nexus-fireworks entry holds the previous key", async () => {
    await withTempHome("key-sync-opencode-v2-only-canonical-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const id = "fireworks-ai";
      const previousKey = "fw_test_previous_key_000000000000";
      const config = mirrorOpencodeV2Providers({
        model: `${id}/example-model`,
        provider: {
          [id]: {
            options: {
              baseURL: OPENCODE_FIREWORKS_BASE_URL,
              apiKey: NEW_KEY,
              headers: { "HTTP-Referer": "nexus/v1.0.0" },
            },
          },
        },
        providers: {
          "nexus-fireworks": { settings: { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: previousKey } },
        },
      }, [id]);
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY, { previousKey }), {
        notes: [],
        unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
      });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("does not confirm an OpenCode key when the selected model still uses the previous key", async () => {
    await withTempHome("key-sync-opencode-model-key-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const id = "nexus-fireworks";
      const previousKey = "fw_test_previous_key_000000000000";
      const config = mirrorOpencodeV2Providers({
        model: `${id}/example-model`,
        provider: {
          [id]: {
            options: { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY },
            models: { "example-model": { options: { apiKey: previousKey } } },
          },
        },
        providers: {},
      }, [id]);
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY, { previousKey }), {
        notes: [],
        unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
      });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  it("does not confirm an OpenCode key while a legacy provider header still holds the previous key", async () => {
    await withTempHome("key-sync-opencode-header-key-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const id = "nexus-fireworks";
      const previousKey = "fw_test_previous_key_000000000000";
      const config = mirrorOpencodeV2Providers({
        model: `${id}/example-model`,
        provider: {
          [id]: {
            options: {
              baseURL: OPENCODE_FIREWORKS_BASE_URL,
              apiKey: NEW_KEY,
              headers: { "X-Fireworks-Api-Key": previousKey },
            },
          },
        },
        providers: {},
      }, [id]);
      await writeJsonFile(configPath, config);
      const before = await readFile(configPath, "utf8");

      assert.deepEqual(await syncBakedKeys(home, NEW_KEY, { previousKey }), {
        notes: [],
        unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
      });
      assert.equal(await readFile(configPath, "utf8"), before);
    });
  });

  for (const [label, row, selectModel] of [
    ["a small model key", (apiKey) => ({ options: { apiKey } }), (id) => ({ small_model: `${id}/extra` })],
    ["a selected model header", (apiKey) => ({ headers: { "X-Fireworks-Api-Key": apiKey } }), (id) => ({ model: `${id}/extra` })],
    ["a model Authorization header with a Bearer key", (apiKey) => ({ headers: { Authorization: `Bearer ${apiKey}` } }), (id) => ({ model: `${id}/extra` })],
  ]) {
    it(`does not confirm an OpenCode key while ${label} still holds the previous key`, async () => {
      await withTempHome("key-sync-opencode-model-credential-", async (home) => {
        await enableHarnessesForSync(home, ["opencode"]);
        const configPath = opencodeConfigPath(home, "");
        const id = "nexus-fireworks";
        const previousKey = "fw_test_previous_key_000000000000";
        const config = mirrorOpencodeV2Providers({
          model: `${id}/example-model`,
          ...selectModel(id),
          provider: {
            [id]: {
              options: { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY },
              models: { extra: row(previousKey) },
            },
          },
          providers: {},
        }, [id]);
        await writeJsonFile(configPath, config);
        const before = await readFile(configPath, "utf8");

        assert.deepEqual(await syncBakedKeys(home, NEW_KEY, { previousKey }), {
          notes: [],
          unconfirmed: [{ label: "OpenCode", hint: "nexus opencode on" }],
        });
        assert.equal(await readFile(configPath, "utf8"), before);
      });
    });
  }

  it("keeps the previous key while the OpenCode v2 mirror still uses it", async () => {
    await withTempHome("key-sync-opencode-stale-mirror-", async (home) => {
      await enableHarnessesForSync(home, ["opencode"]);
      const configPath = opencodeConfigPath(home, "");
      const previousKey = "fw_test_previous_key_000000000000";
      const options = { baseURL: OPENCODE_FIREWORKS_BASE_URL, apiKey: NEW_KEY };
      await writeJsonFile(configPath, {
        model: "nexus-fireworks/example-model",
        provider: { "nexus-fireworks": { options } },
        providers: { "nexus-fireworks": { settings: { ...options, apiKey: previousKey } } },
      });
      const before = await readFile(configPath, "utf8");

      const { notes, unconfirmed } = await syncBakedKeys(home, NEW_KEY, { previousKey });
      assert.deepEqual(notes, []);
      assert.deepEqual(unconfirmed, [{ label: "OpenCode", hint: "nexus opencode on" }]);
      assert.equal(await readFile(configPath, "utf8"), before);
      let revoked = false;
      const result = await revokeReplacedKey({ kind: "ours", keyId: "example-key", keysUrl: "https://example.test" }, {
        idToken: "example-token",
        newKeyWorks: true,
        stillUsing: unconfirmed,
      }, { revoke: async () => { revoked = true; return { ok: true }; } });
      assert.equal(result.outcome, "kept");
      assert.equal(revoked, false);
    });
  });

  it("login re-points the applied Claude Desktop profile at the new key", async () => {
    const { server, url } = await startMockGatewayForKey(NEW_KEY);
    try {
      await withTempHome("key-sync-desktop-", async (home) => {
        await mkdir(path.join(home, ".nexus"), { recursive: true });
        await enableHarnessesForSync(home, ["claude-desktop"]);
        const profile = await writeDesktopProfile(home, { port: 8800 });
        // The child's HOME is the temp home, so an inherited XDG_CONFIG_HOME would move Desktop's dir outside it.
        const env = { NEXUS_GATEWAY_URL: url, XDG_CONFIG_HOME: "" };

        const result = await runCli(["login", "--api-key", NEW_KEY], { home, env });
        assert.equal(result.code, 0, `stderr: ${result.stderr}`);
        assert.match(result.stdout, /Updated Claude Desktop's Fireworks settings with this key — restart Claude Desktop/);
        assert.deepEqual(await readJson(profile.path), { ...profile.data, inferenceGatewayApiKey: NEW_KEY });
        // POSIX permission bits; Windows reports every writable file as 0o666.
        if (!IS_WINDOWS) assert.equal((await stat(profile.path)).mode & 0o777, 0o600);

        const again = await runCli(["login", "--api-key", NEW_KEY], { home, env });
        assert.equal(again.code, 0, `stderr: ${again.stderr}`);
        assert.doesNotMatch(again.stdout, /Updated Claude Desktop/);
        assert.match(again.stdout, /background shim can't unlock key storage/);
      });
    } finally {
      server.close();
    }
  });

  it("leaves the Claude Desktop profile alone for an unstored key or a profile Nexus didn't write", async () => {
    await withTempHome("key-sync-desktop-skip-", async (home) => {
      await enableHarnessesForSync(home, ["claude-desktop"]);
      const nexus = await writeDesktopProfile(home);
      assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
      assert.deepEqual(await readJson(nexus.path), nexus.data);

      await setSecret(NEW_KEY, home);
      const user = await writeDesktopProfile(home, { baseUrl: "https://gateway.example.com" });
      assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
      assert.deepEqual(await readJson(user.path), user.data);
    });
  });

  it("skips harnesses that are disabled in global config", async () => {
    await withTempHome("key-sync-disabled-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: {
          opencode: { enabled: false, provider: "fireworks" },
          pi: { enabled: true, provider: "fireworks" },
        },
      });
      await writeJsonFile(opencodeConfigPath(home, ""), {
        provider: {
          "fireworks-ai": {
            options: { apiKey: "fw_stale_gateway_00000000000000000" },
            models: {},
          },
        },
      });
      await writeJsonFile(piAuthPath(home), {
        fireworks: { type: "api_key", key: "fw_stale_gateway_00000000000000000", managedBy: "fireconnect" },
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Pi/);

      const opencode = await readJson(opencodeConfigPath(home, ""));
      assert.equal(opencode.provider["fireworks-ai"].options.apiKey, "fw_stale_gateway_00000000000000000");
      const auth = await readJson(piAuthPath(home));
      assert.equal(auth.fireworks.key, NEW_KEY);
    });
  });

  it("re-bakes legacy env-reference gateway keys to literals on login sync", async () => {
    await withTempHome("key-sync-envref-", async (home) => {
      await enableHarnessesForSync(home, ["opencode", "pi"]);
      await writeJsonFile(opencodeConfigPath(home, ""), {
        provider: { "nexus-fireworks": { options: { apiKey: "{env:FIREWORKS_API_KEY}" }, models: {} } },
      });
      await writeJsonFile(piAuthPath(home), {
        fireworks: { type: "api_key", key: "$FIREWORKS_API_KEY", managedBy: "fireconnect" },
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.equal(notes.filter((n) => /Pi|OpenCode/.test(n)).length, 2, notes.join("\n"));
      assert.equal(
        (await readJson(opencodeConfigPath(home, ""))).provider["nexus-fireworks"].options.apiKey,
        NEW_KEY,
      );
      assert.equal((await readJson(piAuthPath(home))).fireworks.key, NEW_KEY);
    });
  });

  itIfSqlite("re-keys VS Code's secret storage and leaves an Azure provider alone", { skip: isVscodeRunning() && "VS Code is running" }, async () => {
    const saved = {
      plaintext: process.env.NEXUS_VSCODE_SECRET_PLAINTEXT,
      xdg: process.env.XDG_CONFIG_HOME,
    };
    process.env.NEXUS_VSCODE_SECRET_PLAINTEXT = "1";
    delete process.env.XDG_CONFIG_HOME;
    try {
      await withTempHome("key-sync-vscode-", async (home) => {
        await enableHarnessesForSync(home, ["vscode"]);
        const vscodePath = chatLanguageModelsPath({ home });
        const stateDbPath = vscodeStateDbPath({ vscodePath });
        const secretId = makeFireconnectSecretId();
        const writeProvider = (models) => writeChatLanguageModels(
          vscodePath,
          addFireworksProvider([], { secretId, models }),
        );
        await ensureItemTable(stateDbPath);
        await writeItemTableValue(stateDbPath, `secret://${secretId}`, "fw_stale_gateway_00000000000000000");
        await writeProvider([buildModelEntry("accounts/fireworks/models/test-model")]);
        if (!IS_WINDOWS) assert.equal((await stat(vscodePath)).mode & 0o077, 0, "key-bearing VS Code config is owner-only");

        const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
        assert.equal(notes.length, 1, notes.join("\n"));
        assert.match(notes[0], /VS Code/);
        assert.equal(await readItemTableValue(stateDbPath, `secret://${secretId}`), NEW_KEY);
        assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);

        await writeItemTableValue(stateDbPath, `secret://${secretId}`, "azure-key");
        await writeProvider([buildAzureModelEntry("my-deployment", "https://example.openai.azure.com/openai/v1")]);
        assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
        assert.equal(await readItemTableValue(stateDbPath, `secret://${secretId}`), "azure-key");
      });
    } finally {
      for (const [name, value] of [["NEXUS_VSCODE_SECRET_PLAINTEXT", saved.plaintext], ["XDG_CONFIG_HOME", saved.xdg]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  itIfSqlite("leaves an undecryptable keyring-encrypted VS Code secret untouched", {
    skip: (process.platform !== "linux" && "Linux safeStorage only")
      || (linuxSecretServiceReachable() && "a Secret Service could decrypt the probe")
      || (isVscodeRunning() && "VS Code is running"),
  }, async () => {
    const saved = {
      plaintext: process.env.NEXUS_VSCODE_SECRET_PLAINTEXT,
      xdg: process.env.XDG_CONFIG_HOME,
    };
    delete process.env.NEXUS_VSCODE_SECRET_PLAINTEXT;
    delete process.env.XDG_CONFIG_HOME;
    try {
      await withTempHome("key-sync-vscode-keyring-", async (home) => {
        await enableHarnessesForSync(home, ["vscode"]);
        const vscodePath = chatLanguageModelsPath({ home });
        const stateDbPath = vscodeStateDbPath({ vscodePath });
        const secretId = makeFireconnectSecretId();
        const keyringBlob = JSON.stringify(aesEncrypt("fw_keyring_key_0000000000000000000", "keyring-only-pw", "v11", 1));
        await ensureItemTable(stateDbPath);
        await writeItemTableValue(stateDbPath, `secret://${secretId}`, keyringBlob);
        await writeChatLanguageModels(
          vscodePath,
          addFireworksProvider([], { secretId, models: [buildModelEntry("accounts/fireworks/models/test-model")] }),
        );

        await assert.rejects(
          refreshVscodeGatewayKey({ vscodePath, stateDbPath, fireworksKey: NEW_KEY }),
          /could not decrypt/i,
        );
        const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
        assert.equal(notes.length, 1, notes.join("\n"));
        assert.match(notes[0], /Couldn't update VS Code/);
        assert.equal(await readItemTableValue(stateDbPath, `secret://${secretId}`), keyringBlob);
      });
    } finally {
      for (const [name, value] of [["NEXUS_VSCODE_SECRET_PLAINTEXT", saved.plaintext], ["XDG_CONFIG_HOME", saved.xdg]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("login propagates a stored key to other enabled harness baked configs", async () => {
    const { server, url } = await startMockGatewayForKey(NEW_KEY);
    try {
      await withTempHome("key-sync-login-", async (home) => {
        await mkdir(path.join(home, ".nexus"), { recursive: true });
        await enableHarnessesForSync(home, ["pi"]);
        await writeJsonFile(piAuthPath(home), {
          fireworks: { type: "api_key", key: "fw_stale_gateway_00000000000000000", managedBy: "fireconnect" },
        });

        const result = await runCli(["login", "--api-key", NEW_KEY], {
          home,
          env: { NEXUS_GATEWAY_URL: url },
        });
        assert.equal(result.code, 0, `stderr: ${result.stderr}`);
        assert.match(result.stdout, /Updated Pi's Fireworks settings/);

        const auth = await readJson(piAuthPath(home));
        assert.equal(auth.fireworks.key, NEW_KEY);
      });
    } finally {
      server.close();
    }
  });

  it("syncs harnesses with legacy enabled entries that omit provider", async () => {
    await withTempHome("key-sync-legacy-enabled-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { pi: { enabled: true } },
      });
      await writeJsonFile(piAuthPath(home), {
        fireworks: { type: "api_key", key: "fw_stale_gateway_00000000000000000", managedBy: "fireconnect" },
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Pi/);
      assert.equal((await readJson(piAuthPath(home))).fireworks.key, NEW_KEY);
    });
  });

  it("does not refresh the retired websearch MCP", async () => {
    await withTempHome("key-sync-websearch-mcp-", async (home) => {
      const { WEBSEARCH_MCP_SERVER_NAME, WEBSEARCH_MCP_URL, claudeJsonPath } =
        await import("../../lib/system/websearch-state.mjs");
      await writeJsonFile(claudeJsonPath(home), {
        mcpServers: {
          [WEBSEARCH_MCP_SERVER_NAME]: {
            type: "http",
            url: WEBSEARCH_MCP_URL,
            headers: { Authorization: "Bearer ${FIREWORKS_API_KEY}" },
          },
        },
      });

      const notes = await syncBakedKeysAfterStore(home, NEW_KEY);
      assert.deepEqual(notes, []);

      const claudeJson = await readJson(claudeJsonPath(home));
      assert.equal(
        claudeJson.mcpServers[WEBSEARCH_MCP_SERVER_NAME].headers.Authorization,
        "Bearer ${FIREWORKS_API_KEY}",
      );
    });
  });

  it("does nothing on a machine with no router configs", async () => {
    await withTempHome("key-sync-empty-", async (home) => {
      assert.deepEqual(await syncBakedKeysAfterStore(home, NEW_KEY), []);
    });
  });

  it("ignores empty input", async () => {
    assert.deepEqual(await syncBakedKeysAfterStore("", NEW_KEY), []);
    await withTempHome("key-sync-nokey-", async (home) => {
      assert.deepEqual(await syncBakedKeysAfterStore(home, "  "), []);
    });
  });
});
