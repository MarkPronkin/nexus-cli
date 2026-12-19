import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { parseCli } from "../../../lib/cli/parse-args.mjs";
import { codexModelSwitchTarget } from "../../../lib/harness/context.mjs";
import { readGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  CODEX_CATALOG_TOML_REF, codexBackupPath, codexCatalogPath, codexConfigPath, codexDataDir, enableCodexFireworks,
} from "../../../lib/harnesses/codex/core.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import {
  FW_CODEX_KEY, mockServerlessModel, runFireconnect, seedKeychainConfig, seedServerlessCatalogCache, withTempHomeEnv,
} from "../../helpers.mjs";

async function fixture(home) {
  await seedKeychainConfig(home, FW_CODEX_KEY);
  seedServerlessCatalogCache(home, [mockServerlessModel({ id: "accounts/fireworks/models/example-model", displayName: "Example model" })]);
  const customHome = path.join(home, "other profile");
  await mkdir(customHome);
  const custom = path.join(customHome, "config.toml");
  const cli = async (args, env = {}) => {
    const result = await runFireconnect(args, { HOME: home, NEXUS_CODEX_MODEL_PROBE: "0", ...env });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  return { cli, custom, env: { CODEX_HOME: customHome } };
}

const root = async (file) => parseToml(await readFile(file, "utf8")).root;

// Recreate a custom profile from a release that placed every picker under
// ~/.codex. The default may already be using that same picker.
async function legacyCustom(home, custom, cli) {
  await cli(["codex", "on", "--config-path", custom]);
  const privatePath = (await root(custom)).model_catalog_json;
  const shared = codexCatalogPath(home);
  await mkdir(path.dirname(shared), { recursive: true });
  if (!existsSync(shared)) await writeFile(shared, await readFile(privatePath));
  await unlink(privatePath);
  const backupPath = codexBackupPath(codexDataDir(home), custom);
  const backup = JSON.parse(await readFile(backupPath, "utf8"));
  backup.catalogPath = shared;
  await writeFile(backupPath, JSON.stringify(backup));
  await writeFile(custom, (await readFile(custom, "utf8")).replace(/^model_catalog_json = .*$/m,
    `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"`));
  return shared;
}

describe("Codex config and model catalog scope", () => {
  it("keeps the Nexus picker attached when pinning Neon outside the serverless catalog", async () => {
    await withTempHomeEnv("codex-neon-picker", async (home) => {
      const { cli, custom } = await fixture(home);
      const on = ["codex", "on", "--config-path", custom];
      const env = { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" };
      await cli(on, env);
      const originalCatalog = (await root(custom)).model_catalog_json;
      assert.ok(path.isAbsolute(originalCatalog));

      await cli([...on, "--model", "gemini-4-neon"], env);
      const config = await root(custom);
      assert.equal(config.model, "gemini-4-neon");
      assert.equal(config.model_catalog_json, originalCatalog);
      const { models } = JSON.parse(await readFile(originalCatalog, "utf8"));
      assert.ok(models.some(({ slug }) => slug === "gemini-4-neon"));
      assert.deepEqual(models.find(({ slug }) => slug === "gemini-4-neon").input_modalities, ["text", "image"]);
      assert.ok(models.some(({ slug }) => slug === "example-model"));
    });
  });

  it("keeps explicit --home in recovery hints when it overrides CODEX_HOME", async () => {
    await withTempHomeEnv("codex-hint", async (home) => {
      const saved = process.env.CODEX_HOME;
      try {
        process.env.CODEX_HOME = path.join(home, "other");
        const hint = (...args) => codexModelSwitchTarget(parseCli(["codex", "status", ...args]).ctx, "auto");
        assert.match(hint("--home", home), /--home/);
        assert.doesNotMatch(hint(), /--home/);
      } finally {
        if (saved === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = saved;
      }
    });
  });

  it("reuses a legacy custom picker offline after backup loss", async () => {
    await withTempHomeEnv("codex-offline-picker", async (home) => {
      const { custom, cli } = await fixture(home);
      const shared = await legacyCustom(home, custom, cli);
      const dataDir = codexDataDir(home);
      await unlink(codexBackupPath(dataDir, custom));
      await enableCodexFireworks({
        home, configPath: custom, dataDir, apiKey: FW_CODEX_KEY,
        catalogPath: codexCatalogPath(home, "", custom), catalogAvailable: false,
      });
      assert.equal((await root(custom)).model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok(JSON.parse(await readFile(shared, "utf8")).models.length);
    });
  });

  it("uses CODEX_HOME for the alias, status, reactivation and off, behind explicit paths", async () => {
    await withTempHomeEnv("codex-env", async (home) => {
      const { cli, custom, env } = await fixture(home);
      const original = 'model = "example-original-model"\n';
      await writeFile(custom, original);
      await cli(["chatgpt", "on", "--model", "example-model"], env);
      assert.equal(existsSync(codexConfigPath(home)), false);
      const catalog = (await root(custom)).model_catalog_json;
      assert.ok(path.isAbsolute(catalog) && existsSync(catalog));
      assert.deepEqual((await readGlobalConfig(home)).harnesses.codex.customPaths, [{ configPath: custom }]);
      await cli(["codex", "on"], env);
      const status = JSON.parse(await cli(["codex", "status", "--json"], env));
      assert.equal(status.current.main, "example-model");
      assert.equal(status.modelCatalog.path, catalog);
      const rows = JSON.parse(await cli(["harnesses", "--json"], env)).harnesses;
      assert.equal(rows.find(({ id }) => id === "codex").connected, true);
      for (const flags of [["--home", home], ["--config-path", codexConfigPath(home)]]) {
        const other = JSON.parse(await cli(["codex", "status", "--json", ...flags], env));
        assert.equal(other.provider, "default");
      }
      await cli(["codex", "off"], env);
      assert.equal(await readFile(custom, "utf8"), original);
      assert.equal(existsSync(catalog), false);
      assert.equal(existsSync(codexConfigPath(home)), false);
    });
  });

  for (const customFirst of [true, false]) {
    it(`keeps the second picker when turning off the ${customFirst ? "custom" : "default"} config first`, async () => {
      await withTempHomeEnv("codex-two-homes", async (home) => {
        const { cli, custom } = await fixture(home);
        const flags = ["--config-path", custom];
        const [first, second] = customFirst ? [flags, []] : [[], flags];
        const [a, b] = customFirst ? [custom, codexConfigPath(home)] : [codexConfigPath(home), custom];
        const picker = async (config) => {
          const ref = (await root(config)).model_catalog_json;
          return ref === CODEX_CATALOG_TOML_REF ? codexCatalogPath(home) : ref;
        };
        await cli(["codex", "on", ...first]);
        const firstPicker = await picker(a);
        await cli(["codex", "on", ...second]);
        const secondPicker = await picker(b);
        assert.notEqual(firstPicker, secondPicker);
        const saved = await readFile(secondPicker, "utf8");
        await cli(["codex", "off", ...first]);
        assert.equal(existsSync(firstPicker), false);
        assert.equal(await picker(b), secondPicker);
        assert.equal(await readFile(secondPicker, "utf8"), saved);
        await cli(["codex", "off", ...second]);
        assert.equal(existsSync(secondPicker), false);
      });
    });
  }

  it("protects a legacy shared catalog referenced by a recorded custom config", async () => {
    await withTempHomeEnv("codex-legacy-shared", async (home) => {
      const { cli, custom } = await fixture(home);
      await cli(["codex", "on"]);
      const flags = ["--config-path", custom];
      const shared = await legacyCustom(home, custom, cli);
      await cli(["codex", "off"]);
      assert.ok(existsSync(shared));
      await cli(["codex", "on", ...flags]);
      assert.equal((await root(custom)).model_catalog_json, CODEX_CATALOG_TOML_REF);
      await cli(["codex", "off", ...flags]);
      assert.equal(existsSync(shared), false);
    });
  });

  for (const reactivate of [false, true]) {
    it(`recovers a personal catalog while a legacy peer is connected (re-on: ${reactivate})`, async () => {
      await withTempHomeEnv("codex-recover-shared", async (home) => {
        const { cli, custom } = await fixture(home);
        const config = codexConfigPath(home);
        const original = '{"models":[{"slug":"example-personal"}]}\n';
        await mkdir(path.dirname(config), { recursive: true });
        await writeFile(config, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "example-personal"\n`);
        await writeFile(codexCatalogPath(home), original);
        await cli(["codex", "on"]);
        const shared = await legacyCustom(home, custom, cli);
        const live = await readFile(shared, "utf8");
        assert.notEqual(live, original);
        if (reactivate) await cli(["codex", "on"]);
        await cli(["codex", "off"]);
        const recovered = (await root(config)).model_catalog_json;
        assert.ok(path.isAbsolute(recovered));
        assert.equal(await readFile(recovered, "utf8"), original);
        assert.equal(await readFile(shared, "utf8"), live);
        assert.equal((await root(custom)).model_catalog_json, CODEX_CATALOG_TOML_REF);
        await cli(["codex", "off", "--config-path", custom]);
        assert.equal(await readFile(recovered, "utf8"), original);
      });
    });
  }

  it("isolates a new default from a legacy peer across status, re-on and backup loss", async () => {
    await withTempHomeEnv("codex-isolate-default", async (home) => {
      const { cli, custom } = await fixture(home);
      const shared = await legacyCustom(home, custom, cli);
      const live = '{"models":[{"slug":"example-legacy"}]}\n';
      await writeFile(shared, live);
      const config = codexConfigPath(home);
      await cli(["codex", "on"]);
      const isolated = (await root(config)).model_catalog_json;
      assert.ok(path.isAbsolute(isolated) && existsSync(isolated));
      assert.equal(await readFile(shared, "utf8"), live);
      const status = JSON.parse(await cli(["codex", "status", "--json"]));
      assert.equal(status.modelCatalog.path, isolated);
      await cli(["codex", "on"]);
      assert.equal((await root(config)).model_catalog_json, isolated);
      await unlink(codexBackupPath(codexDataDir(home), config));
      await cli(["codex", "off"]);
      assert.equal(existsSync(isolated), false);
      assert.equal(await readFile(shared, "utf8"), live);
    });
  });

  it("does not restore or remove a catalog when the direct activation had none", async () => {
    await withTempHomeEnv("codex-absent-catalog", async (home) => {
      const { cli } = await fixture(home);
      await enableCodexFireworks({
        configPath: codexConfigPath(home), dataDir: codexDataDir(home), apiKey: FW_CODEX_KEY, home,
      });
      const original = '{"models":[]}\n';
      await writeFile(codexCatalogPath(home), original);
      await cli(["codex", "off"]);
      assert.equal(await readFile(codexCatalogPath(home), "utf8"), original);
    });
  });

  it("removes a custom picker reference when the backup is missing", async () => {
    await withTempHomeEnv("codex-missing-backup", async (home) => {
      const { cli, custom, env } = await fixture(home);
      await cli(["codex", "on"], env);
      const catalog = (await root(custom)).model_catalog_json;
      await unlink(codexBackupPath(codexDataDir(home), custom));
      await cli(["codex", "off"], env);
      assert.equal((await root(custom)).model_catalog_json, undefined);
      assert.equal(existsSync(catalog), false);
    });
  });

  for (const legacy of [false, true]) {
    it(`removes a dormant picker on reconnect after a provider switch (legacy: ${legacy})`, async () => {
      await withTempHomeEnv("codex-switch-orphan", async (home) => {
        const { cli, custom, env } = await fixture(home);
        if (!legacy) await cli(["codex", "on"], env);
        const catalog = legacy ? await legacyCustom(home, custom, cli) : (await root(custom)).model_catalog_json;
        assert.ok(existsSync(catalog));
        await unlink(codexBackupPath(codexDataDir(home), custom));
        await writeFile(custom, (await readFile(custom, "utf8"))
          .replace('model_provider = "fireworks-ai"', 'model_provider = "openai"'));
        await cli(["codex", "on"], env);
        await cli(["codex", "off"], env);
        assert.equal((await root(custom)).model_provider, "openai");
        assert.equal((await root(custom)).model_catalog_json, undefined);
        assert.equal(existsSync(catalog), false);
      });
    });
  }

  it("a second off leaves a restored user catalog alone", async () => {
    await withTempHomeEnv("codex-repeat-off", async (home) => {
      const { cli } = await fixture(home);
      const catalog = codexCatalogPath(home);
      const original = '{"models":[]}\n';
      await mkdir(path.dirname(catalog), { recursive: true });
      await writeFile(catalog, original);
      await cli(["codex", "on"]);
      await cli(["codex", "off"]);
      await cli(["codex", "off"]);
      assert.equal(await readFile(catalog, "utf8"), original);
      await cli(["codex", "on"]);
      await cli(["uninstall", "--force"]);
      assert.equal(await readFile(catalog, "utf8"), original);
    });
  });
});
