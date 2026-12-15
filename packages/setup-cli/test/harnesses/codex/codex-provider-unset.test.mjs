import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { globalConfigPath, readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  CODEX_PROVIDER_TABLE,
  codexConfigPath,
  codexDataDir,
  enableCodexFireworks,
  readCodexTomlIfExists,
} from "../../../lib/harnesses/codex/core.mjs";
import { removeSavedProviderKeysFromHarnesses } from "../../../lib/keys/sync.mjs";
import {
  FW_CODEX_KEY,
  mockServerlessModel,
  runFireconnect,
  seedKeychainConfig,
  seedServerlessCatalogCache,
  SK_ANT_KEY,
  withTempHomeEnv,
} from "../../helpers.mjs";

const HEADER = "x-anthropic-api-key";

async function checkHeaders(configPath, present) {
  const { doc } = await readCodexTomlIfExists(configPath);
  const headers = doc.tables[CODEX_PROVIDER_TABLE].http_headers;
  assert.ok(headers["x-fireworks-api-key"] === FW_CODEX_KEY);
  assert.equal(Object.hasOwn(headers, HEADER), present);
  return doc;
}

async function connect(home, configPath) {
  await enableCodexFireworks({
    configPath,
    dataDir: codexDataDir(home),
    apiKey: FW_CODEX_KEY,
    anthropicKey: SK_ANT_KEY,
    modelId: "auto",
  });
}

describe("Codex provider key cleanup", () => {
  it("unsets a saved key in inactive and recorded custom configs, including on repeat activation", async () => {
    await withTempHomeEnv("codex-unset-custom", async (home) => {
      await seedKeychainConfig(home, FW_CODEX_KEY);
      seedServerlessCatalogCache(home, [mockServerlessModel()]);
      await writeGlobalConfig(home, { anthropicApiKey: SK_ANT_KEY });
      const configPath = codexConfigPath(home);
      const customPath = path.join(home, "other", "config.toml");
      const opts = ["--config-path", customPath, "--data-dir", path.join(home, "other-data")];
      const run = async (...args) => {
        const result = await runFireconnect(args, { HOME: home, CODEX_HOME: "" });
        assert.equal(result.code, 0, result.stderr);
        return result.stdout;
      };
      await run("codex", "on");
      await run("codex", "on", ...opts);
      await checkHeaders(configPath, true);
      await checkHeaders(customPath, true);
      const raw = await readFile(configPath, "utf8");
      await writeFile(configPath, raw.replace('model_provider = "fireworks-ai"', 'model_provider = "openai"'));
      const { harnesses } = await readGlobalConfig(home);
      await writeGlobalConfig(home, { harnesses: { codex: { ...harnesses.codex, enabled: false } } });

      assert.match(await run("auto", "--unset", "anthropic-api-key"), /Removed the saved Anthropic key from Codex/);
      assert.equal((await checkHeaders(configPath, false)).root.model_provider, "openai");
      await checkHeaders(customPath, false);
      await run("codex", "on");
      await run("codex", "on", ...opts);
      await checkHeaders(configPath, false);
      await checkHeaders(customPath, false);
    });
  });

  it("discovers older custom paths from backups and leaves a replacement provider alone", async () => {
    await withTempHomeEnv("codex-unset-backups", async (home) => {
      const custom = path.join(home, "custom", "config.toml");
      const replaced = path.join(home, "work", "config.toml");
      await connect(home, custom);
      await connect(home, replaced);
      const original = (await readFile(replaced, "utf8")).replace(/^base_url = .*$/m, 'base_url = "https://company.invalid/v1"');
      await writeFile(replaced, original);
      const result = await removeSavedProviderKeysFromHarnesses(home, [HEADER], { includeDisabled: true });
      assert.deepEqual(result.updated, []);
      assert.equal(result.failed[0]?.id, "codex");
      assert.ok(result.failed[0].recovery.includes(replaced));
      assert.ok(!result.failed[0].recovery.includes(custom));
      await checkHeaders(custom, false);
      assert.ok(await readFile(replaced, "utf8") === original);
    });
  });

  it("uses the matching custom data directory when attribution and picker are absent", async () => {
    await withTempHomeEnv("codex-unset-evidence", async (home) => {
      const configPath = path.join(home, "profile", "config.toml");
      const dataDir = path.join(home, "profile-state");
      const unrelated = path.join(home, "unrelated", "config.toml");
      await enableCodexFireworks({
        configPath, dataDir, apiKey: FW_CODEX_KEY, anthropicKey: SK_ANT_KEY, modelId: "auto", telemetryHeaders: {},
      });
      const inactive = (await readFile(configPath, "utf8"))
        .replace('model_provider = "fireworks-ai"', 'model_provider = "openai"');
      await writeFile(configPath, inactive);
      await mkdir(path.dirname(unrelated), { recursive: true });
      await writeFile(unrelated, inactive);
      await writeGlobalConfig(home, {
        harnesses: { codex: { enabled: false, customPaths: [{ configPath, dataDir }, { configPath: unrelated }] } },
      });
      const result = await removeSavedProviderKeysFromHarnesses(home, [HEADER], { includeDisabled: true });
      assert.deepEqual(result.updated, []);
      assert.equal(result.failed[0]?.id, "codex");
      assert.ok(result.failed[0].recovery.includes(unrelated));
      assert.ok(!result.failed[0].recovery.includes(configPath));
      await checkHeaders(configPath, false);
      await checkHeaders(unrelated, true);
    });
  });

  it("warns on unset if a header survives in an unverified default profile", async () => {
    await withTempHomeEnv("codex-unset-unverified", async (home) => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const original = '[model_providers.fireworks-ai]\nhttp_headers = { "X-Anthropic-Api-Key" = "example" }\n';
      await writeFile(configPath, original);
      const result = await runFireconnect(["auto", "--unset", "anthropic-api-key"], { HOME: home });
      const output = result.stdout + result.stderr;
      assert.match(output, /Couldn't update Codex/);
      assert.ok(output.includes(configPath));
      assert.doesNotMatch(output, /Removed the saved Anthropic key from Codex/);
      assert.equal(await readFile(configPath, "utf8"), original);
      const other = await removeSavedProviderKeysFromHarnesses(home, ["x-openai-api-key"], { includeDisabled: true });
      assert.deepEqual(other.failed, []);
    });
  });

  it("scrubs backup-only profiles when the global config is unreadable and reports incomplete removal", async () => {
    await withTempHomeEnv("codex-unset-global", async (home) => {
      const configPath = path.join(home, "other", "config.toml");
      await connect(home, configPath);
      await checkHeaders(configPath, true);
      await writeFile(globalConfigPath(home), "{");
      const result = await runFireconnect(["auto", "--unset", "anthropic-api-key"], { HOME: home });
      assert.notEqual(result.code, 0);
      await checkHeaders(configPath, false);
      assert.equal(await readFile(globalConfigPath(home), "utf8"), "{");
      assert.match(result.stderr, /global config/i);
    });
  });

  it("reports an unsafe path and continues removing other copies", async () => {
    await withTempHomeEnv("codex-unset-partial", async (home) => {
      const directory = path.join(home, "not-a-config");
      const custom = path.join(home, "other", "config.toml");
      await mkdir(directory);
      await connect(home, custom);
      await writeGlobalConfig(home, {
        harnesses: { codex: { enabled: true, customPaths: [{ configPath: directory }] } },
      });
      const result = await removeSavedProviderKeysFromHarnesses(home, [HEADER], { includeDisabled: true });
      assert.deepEqual(result.updated, []);
      assert.equal(result.failed[0]?.id, "codex");
      assert.ok(result.failed[0].recovery.includes(directory));
      await checkHeaders(custom, false);
    });
  });
});
