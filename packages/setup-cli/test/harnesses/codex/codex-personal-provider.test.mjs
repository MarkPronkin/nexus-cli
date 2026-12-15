import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { ensureAutoCatalogEntry } from "../../../lib/harness/auto-catalog.mjs";
import codex from "../../../lib/harnesses/codex/index.mjs";
import {
  codexBackupPath,
  codexConfigPath,
  codexDataDir,
  disableCodexFireworks,
  enableCodexFireworks,
  refreshCodexGatewayKey,
} from "../../../lib/harnesses/codex/core.mjs";
import { migrateCodexWebSearchOnUpgrade } from "../../../lib/harnesses/codex/upgrade-migrations.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { runFireconnect, withTempHome } from "../../helpers.mjs";

// The user's own provider: same ID, URL and key style as Nexus's, but no
// backup and none of Nexus's markers.
const personal = [
  'model_provider = "fireworks-ai"',
  'model = "example-personal"',
  'web_search = "disabled"',
  "",
  "[model_providers.fireworks-ai]",
  'name = "Mine"',
  'base_url = "https://api.fireworks.ai/inference/v1"',
  'experimental_bearer_token = "fw_example_personal_key"',
  "",
].join("\n");

async function writeConfig(home, raw) {
  const configPath = codexConfigPath(home);
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, raw, { mode: 0o600 });
  return configPath;
}

async function writeBackup(home, configPath) {
  const dataDir = codexDataDir(home);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(codexBackupPath(dataDir, configPath),
    JSON.stringify({ configPath, snapshot: { existed: false, raw: "" } }), { mode: 0o600 });
}

describe("Codex personal Fireworks provider", () => {
  it("key sync leaves a personal provider alone and updates one Nexus backed up", async () => {
    await withTempHome("codex-personal-key-sync", async (home) => {
      const configPath = await writeConfig(home, personal);
      const options = { configPath, fireworksKey: "fw_example_new_key", dataDir: codexDataDir(home), home };
      assert.equal(await refreshCodexGatewayKey(options), false);
      assert.equal(await readFile(configPath, "utf8"), personal);

      await writeBackup(home, configPath);
      assert.equal(await refreshCodexGatewayKey(options), true);
      assert.match(await readFile(configPath, "utf8"), /fw_example_new_key/);
    });
  });

  // Older releases left no backup in these cases, but every shape carries a
  // marker: FireConnect wrote the Nexus picker path, and v0.9 on also sends
  // the attribution header.
  for (const [name, provider] of Object.entries({
    "picker path, bearer": 'model_catalog_json = "~/.codex/fireworks-model-catalog.json"\n',
    "attribution, bearer": "",
  })) {
    it(`key sync rotates an older release's config with no backup (${name})`, async () => {
      await withTempHome("codex-legacy-key-sync", async (home) => {
        const legacy = personal.replace('web_search = "disabled"\n', provider)
          .replace('name = "Mine"', 'name = "Fireworks"')
          + (provider ? "" : 'http_headers = { "X-Title" = "Codex", "HTTP-Referer" = "fireconnect/v0.9.0" }\n');
        const configPath = await writeConfig(home, legacy);
        const options = { configPath, fireworksKey: "fw_example_new_key", dataDir: codexDataDir(home), home };
        assert.equal(await refreshCodexGatewayKey(options), true);
        const raw = await readFile(configPath, "utf8");
        assert.match(raw, /fw_example_new_key/);
        assert.doesNotMatch(raw, /fw_example_personal_key/);
      });
    });
  }

  // Releases before v0.9 sent no attribution header, but always pointed
  // Codex at Nexus's shared picker, so `on` does not snapshot their routing
  // as the user's own and `off` still removes it and its key.
  it("off removes a pre-v0.9 Nexus route that had no backup", async () => {
    await withTempHome("codex-personal-legacy-route", async (home) => {
      const legacy = [
        'model_provider = "fireworks-ai"',
        'model = "accounts/fireworks/models/example"',
        'model_catalog_json = "~/.codex/fireworks-model-catalog.json"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'experimental_bearer_token = "fw_example_legacy_key"',
        "",
      ].join("\n");
      const configPath = await writeConfig(home, legacy);
      const dataDir = codexDataDir(home);
      await enableCodexFireworks({ configPath, dataDir, home, apiKey: "fw_example_legacy_key" });
      await disableCodexFireworks({ configPath, dataDir, home });
      const raw = await readFile(configPath, "utf8").catch(() => "");
      assert.doesNotMatch(raw, /fw_example_legacy_key/);
      assert.notEqual(parseToml(raw).root.model_provider, "fireworks-ai");
    });
  });

  it("never reuses a personal provider's key as Nexus's", async () => {
    await withTempHome("codex-personal-key-reuse", async (home) => {
      const configPath = await writeConfig(home, personal);
      assert.equal(await codex.resolveKey({ home }), "");

      // Signed out, `on` has no key of its own and must not adopt this one
      // (getExistingHarnessKey), so it stops and leaves the config alone.
      const on = await runFireconnect(["codex", "on"], { HOME: home });
      assert.notEqual(on.code, 0, on.stdout);
      assert.equal(await readFile(configPath, "utf8"), personal);

      await writeBackup(home, configPath);
      assert.equal(await codex.resolveKey({ home }), "fw_example_personal_key");
    });
  });

  it("does not count a personal provider as Nexus routing", async () => {
    await withTempHome("codex-personal-routing", async (home) => {
      const configPath = await writeConfig(home, personal);
      assert.equal(await codex.providerStatus({ home }), "fireworks");
      assert.equal(await codex.ownsRouting({ home }), false);
      await writeBackup(home, configPath);
      assert.equal(await codex.ownsRouting({ home }), true);
    });
  });

  it("upgrade migrations and the auto picker skip a personal provider", async () => {
    await withTempHome("codex-personal-upgrade", async (home) => {
      await writeGlobalConfig(home, { harnesses: { codex: { enabled: true, provider: "fireworks" } } });
      const catalogPath = path.join(home, ".codex", "fireworks-model-catalog.json");
      const withCatalog = personal.replace('web_search = "disabled"',
        'web_search = "disabled"\nmodel_catalog_json = "/example/elsewhere.json"');
      const configPath = await writeConfig(home, withCatalog);
      assert.equal(await migrateCodexWebSearchOnUpgrade(home), false);
      assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), false);
      assert.equal(await readFile(configPath, "utf8"), withCatalog);
      await assert.rejects(readFile(catalogPath));
    });
  });

  it("the auto picker never follows a catalog path copied into a Nexus config", async () => {
    await withTempHome("codex-auto-arbitrary-catalog", async (home) => {
      await writeGlobalConfig(home, { harnesses: { codex: { enabled: true, provider: "fireworks" } } });
      const elsewhere = path.join(home, "elsewhere", "catalog.json");
      await mkdir(path.dirname(elsewhere), { recursive: true });
      const original = JSON.stringify({ models: [{ slug: "example-model" }] });
      await writeFile(elsewhere, original);
      await writeConfig(home, personal.replace('web_search = "disabled"', `model_catalog_json = "${elsewhere}"`)
        + 'http_headers = { "HTTP-Referer" = "nexus/unknown" }\n');
      assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), false);
      assert.equal(await readFile(elsewhere, "utf8"), original);
    });
  });
});
