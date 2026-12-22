import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import { mkdir, readFile, rename, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import process from "node:process";
import { beforeEach, describe, it } from "node:test";

import { finalizeInstallOrUpgrade } from "../../../lib/system/finalize-install.mjs";
import { runHarnessForwardMigrations } from "../../../lib/system/forward-migrations.mjs";
import { ensureAutoCatalogEntry } from "../../../lib/harness/auto-catalog.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { CODEX_CATALOG_MAX_BYTES, CODEX_CATALOG_TOML_REF, codexBackupPath, codexCatalogPath, codexConfigPath, codexDataDir, disableCodexFireworks, enableCodexFireworks, writeCodexCatalogFile } from "../../../lib/harnesses/codex/core.mjs";
import { clearListPriceCache, setListPriceCacheRates } from "../../../lib/pricing/list-price-cache.mjs";
import {
  CODEX_AUTO_EFFORT_NOTE,
  CODEX_BUNDLED_METADATA_NOTE,
  CODEX_GPT_EFFORT_NOTE,
  CODEX_AUTO_RENAME_NOTE,
  CODEX_AUTO_SLUG_NOTE,
  CODEX_DUPLICATE_KEY_REPAIR_NOTE,
  CODEX_ENV_PROVIDER_KEYS_NOTE,
  CODEX_IMAGE_GENERATION_NOTE,
  CODEX_SAVED_ANTHROPIC_KEY_NOTE,
  CODEX_FIREROUTER_MIGRATION_NOTE,
  CODEX_SIGN_IN_UPGRADE_NOTE,
  CODEX_UNVERIFIED_SIGN_IN_ROWS_NOTE,
  CODEX_UPGRADE_REON_FAILURE,
  reapplyCodexOnUpgrade,
} from "../../../lib/harnesses/codex/upgrade-reon.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { CODEX_GPT_FIREWORKS_BILLED_NOTE, buildCodexCatalogEntry, buildCodexOpenaiCatalogEntry, codexOpenaiModelIds, withCodexSignInRows } from "../../../lib/harnesses/codex/catalog.mjs";
import { setCodexStockModelsForTests } from "../../../lib/harnesses/codex/stock-models.mjs";
import { migrateCodexCatalogConstantsOnUpgrade } from "../../../lib/harnesses/codex/upgrade-migrations.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import { cacheServerlessCatalogSnapshot, setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModel, seedKeychainConfig, withTempHome } from "../../helpers.mjs";

const KEY = "fw_codex_sign_in_upgrade_key_0000";

// What a release before Codex's sign-in mode wrote for `codex on --model firerouter`.
const LEGACY_CONFIG = [
  'model_provider = "fireworks-ai"',
  'model = "firerouter"',
  "",
  "[model_providers.fireworks-ai]",
  'name = "Fireworks"',
  'base_url = "https://api.fireworks.ai/inference/v1"',
  'wire_api = "responses"',
  `experimental_bearer_token = "${KEY}"`,
  "requires_openai_auth = false",
  'http_headers = { "X-Title" = "Codex", "HTTP-Referer" = "fireconnect/v0.9.7" }',
  'env_http_headers = { "x-anthropic-api-key" = "ANTHROPIC_API_KEY", "x-openai-api-key" = "OPENAI_API_KEY" }',
  "",
  "[features]",
  "web_search = true",
  "",
].join("\n");

/** Run `fn` with this home as HOME and no Fireworks key in the environment. */
async function inHome(home, fn) {
  const saved = { HOME: process.env.HOME, FIREWORKS_API_KEY: process.env.FIREWORKS_API_KEY };
  process.env.HOME = home;
  delete process.env.FIREWORKS_API_KEY;
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

async function seedLegacyCodex(home, { enabled = true } = {}) {
  await seedKeychainConfig(home, KEY);
  await writeGlobalConfig(home, {
    harnesses: { codex: { enabled, provider: "fireworks" } },
  });
  await mkdir(path.dirname(codexConfigPath(home)), { recursive: true });
  await writeFile(codexConfigPath(home), LEGACY_CONFIG);
}

describe("reapplyCodexOnUpgrade", () => {
  beforeEach((t) => {
    t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  });

  for (const [problem, contents] of [
    ["malformed JSON", '{"models":'],
    ["non-array models", '{"models":{}}'],
  ]) {
    it(`rebuilds the managed catalog with ${problem} on offline re-on`, async () => {
      await withTempHome("codex-rebuild-catalog-", async (home) => inHome(home, async () => {
        setCodexStockModelsForTests(null);
        try {
          const [model] = codexOpenaiModelIds();
          const configPath = codexConfigPath(home);
          const catalogPath = codexCatalogPath(home);
          await mkdir(path.dirname(configPath), { recursive: true });
          await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
            `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${model}"`));
          await writeFile(catalogPath, contents);

          await enableCodexFireworks({ configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY });

          const config = parseToml(await readFile(configPath, "utf8"));
          assert.equal(config.root.model_catalog_json, CODEX_CATALOG_TOML_REF);
          assert.equal(config.root.model, model);
          const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
          assert.ok(Array.isArray(catalog.models));
          assert.ok(catalog.models.some((row) => row.slug === model));
        } finally {
          setCodexStockModelsForTests(undefined);
        }
      }));
    });
  }

  for (const upgrade of [true, false]) {
    it(`removes saved unverified GPT rows on ${upgrade ? "upgrade" : "offline re-on"}`, async () => {
      await withTempHome("codex-unverified-gpt-", async (home) => {
        await seedLegacyCodex(home);
        const active = { slug: "gpt-example-bundled", base_instructions: "Bundled model." };
        const stale = { slug: "gpt-example-account-only", base_instructions: "Previously available." };
        const staleFallback = buildCodexOpenaiCatalogEntry("gpt-99-sol", {}, null);
        const [shippedId] = codexOpenaiModelIds(null);
        const shippedFallback = buildCodexOpenaiCatalogEntry(shippedId, {}, null);
        const servedSlug = "gpt-example-fireworks";
        const savedCacheDir = process.env.NEXUS_CACHE_DIR;
        process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
        setCodexStockModelsForTests([active]);
        try {
          const snapshot = buildServerlessCatalogSnapshot([
            mockServerlessModel(),
            mockServerlessModel({ name: `accounts/fireworks/models/${servedSlug}` }),
          ]);
          await inHome(home, () => cacheServerlessCatalogSnapshot(snapshot, { apiKey: KEY }));
          await inHome(home, () => reapplyCodexOnUpgrade(home));
          const configPath = codexConfigPath(home);
          const catalogPath = codexCatalogPath(home);
          const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
          catalog.models.push(buildCodexOpenaiCatalogEntry(stale.slug, {}, [stale]), staleFallback, shippedFallback);
          await writeFile(catalogPath, JSON.stringify(catalog));
          const raw = await readFile(configPath, "utf8");
          await writeFile(configPath, raw.replace(/^model = .*$/m, `model = "${stale.slug}"`));
          if (upgrade) {
            const recovery = "Kept your Codex model selection, but Nexus couldn't verify access. To switch, run `nexus codex on --model auto`.";
            assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [
              CODEX_UNVERIFIED_SIGN_IN_ROWS_NOTE,
              recovery,
            ]);
            assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
            const pruned = JSON.parse(await readFile(catalogPath, "utf8"));
            assert.ok(!pruned.models.some((row) => row.slug === stale.slug));
            const configured = await readFile(configPath, "utf8");
            assert.equal(parseToml(configured).tables.features.image_generation, false);
            await writeFile(configPath, configured.replace(/^image_generation =.*\n/m, ""));
            assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [
              CODEX_IMAGE_GENERATION_NOTE,
              recovery,
            ]);
            assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
          } else {
            const options = { configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY };
            await assert.rejects(() => enableCodexFireworks({ ...options, modelId: stale.slug }), /gpt-example-account-only/);
            await enableCodexFireworks(options);
          }
          const { root } = parseToml(await readFile(configPath, "utf8"));
          assert.equal(root.model, stale.slug, "only consent or an explicit --model changes the pin");
          assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
          const models = JSON.parse(await readFile(catalogPath, "utf8")).models;
          assert.ok(models.some((row) => row.slug === active.slug));
          assert.ok(!models.some((row) => row.slug === stale.slug));
          assert.ok(!models.some((row) => row.slug === staleFallback.slug));
          assert.ok(models.some((row) => row.slug === shippedFallback.slug));
          assert.ok(models.some((row) => row.slug === servedSlug));
        } finally {
          setCodexStockModelsForTests(undefined);
          setServerlessCatalogSnapshot(null);
          if (savedCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
          else process.env.NEXUS_CACHE_DIR = savedCacheDir;
        }
      });
    });
  }

  it("does not re-admit an unverified GPT pin after another config prunes the shared picker", async () => {
    await withTempHome("codex-shared-picker-", async (home) => inHome(home, async () => {
      const slug = "gpt-example-account-only";
      const configPath = codexConfigPath(home);
      const alternate = path.join(path.dirname(configPath), "alternate.toml");
      const catalogPath = codexCatalogPath(home);
      const active = { slug: "gpt-example-bundled", base_instructions: "Bundled model." };
      setCodexStockModelsForTests([active]);
      try {
        const managed = (model) => LEGACY_CONFIG.replace(/^model = .*$/m,
          `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${model}"`);
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, managed(active.slug));
        await writeFile(alternate, managed(slug));
        await writeFile(catalogPath, JSON.stringify({ models: [active, { slug, base_instructions: "Saved model." }] }));

        const options = { catalogPath, dataDir: codexDataDir(home), apiKey: KEY };
        await enableCodexFireworks({ ...options, configPath });
        assert.equal(await readFile(alternate, "utf8"), managed(slug));
        assert.ok(!JSON.parse(await readFile(catalogPath, "utf8")).models.some((row) => row.slug === slug));

        const alternateOptions = { ...options, configPath: alternate };
        await assert.rejects(() => enableCodexFireworks({ ...alternateOptions, modelId: slug }), {
          message: /Nexus couldn't verify current access to "gpt-example-account-only"\. A saved Codex picker entry doesn't establish access\./,
        });
        const declined = await enableCodexFireworks(alternateOptions);
        assert.equal(declined.unverifiedSelection, true);
        const { root } = parseToml(await readFile(alternate, "utf8"));
        assert.equal(root.model, slug);
        assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);

        await enableCodexFireworks({ ...alternateOptions, modelId: "auto" });
        assert.equal(parseToml(await readFile(alternate, "utf8")).root.model, "nexus/auto");
      } finally {
        setCodexStockModelsForTests(undefined);
      }
    }));
  });

  it("requires an explicit switch to Auto when the managed picker is unreadable, online or offline", async () => {
    await withTempHome("codex-unreadable-picker-", async (home) => inHome(home, async () => {
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      const slug = "gpt-example-account-only";
      const original = LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${slug}"`);
      await mkdir(catalogPath, { recursive: true });
      const marker = path.join(catalogPath, "untouched");
      await writeFile(marker, "picker directory");
      for (const [catalog, catalogAvailable] of [[null, false], [{ models: [] }, false], [{ models: [] }, true]]) {
        await writeFile(configPath, original);
        const options = {
          configPath, catalogPath, catalog, catalogAvailable, dataDir: codexDataDir(home), apiKey: KEY,
          beforeWrite: async () => {},
        };
        for (const modelId of [undefined, "gpt-example-other"]) {
          await assert.rejects(enableCodexFireworks({ ...options, modelId }), /couldn't read the managed Codex picker.*nexus codex on --model auto/);
          assert.equal(await readFile(configPath, "utf8"), original);
        }
        const result = await enableCodexFireworks({ ...options, modelId: "auto" });
        assert.equal(result.catalogWritten, false);
        const { root } = parseToml(await readFile(configPath, "utf8"));
        assert.equal(root.model, "nexus/auto");
        assert.equal(root.model_catalog_json, undefined);
        assert.equal(await readFile(marker, "utf8"), "picker directory");
      }
    }));
  });

  it("requires a picker backup on first enable so off can restore the original picker", async () => {
    await withTempHome("codex-picker-backup-", async (home) => inHome(home, async () => {
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      const options = { configPath, catalogPath, dataDir: codexDataDir(home) };
      const original = `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "original-model"\n`;
      const originalPicker = '{"models":[{"slug":"original-model"}]}\n';
      await mkdir(catalogPath, { recursive: true });
      await writeFile(configPath, original);
      for (const catalogAvailable of [false, true]) {
        await assert.rejects(enableCodexFireworks({ ...options, apiKey: KEY, modelId: "auto", catalogAvailable }), { code: "EISDIR" });
        assert.equal(await readFile(configPath, "utf8"), original);
      }

      await rename(catalogPath, `${catalogPath}.unreadable`);
      await writeFile(catalogPath, originalPicker);
      await enableCodexFireworks({
        ...options, apiKey: KEY, modelId: "auto", catalog: { models: [] }, catalogAvailable: true,
      });
      assert.notEqual(await readFile(catalogPath, "utf8"), originalPicker);
      assert.equal(await disableCodexFireworks(options), "restored");
      assert.equal(await readFile(configPath, "utf8"), original);
      assert.equal(await readFile(catalogPath, "utf8"), originalPicker);
    }));
  });

  it("warns when re-on drops a picker reference without an explicit model switch", async (t) => {
    await withTempHome("codex-dropped-picker-", async (home) => inHome(home, async () => {
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "nexus/auto"`));
      const log = t.mock.method(console, "log", () => {});
      await enableCodexFireworks({ configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY });
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model_catalog_json, undefined);
      assert.ok(log.mock.calls.some(({ arguments: [line] }) => line.includes("Warning: Nexus removed model_catalog_json")));
    }));
  });

  it("accepts a GPT model verified by the offline Fireworks catalog even without a picker row", async () => {
    await withTempHome("codex-offline-fireworks-gpt-", async (home) => inHome(home, async () => {
      const slug = "gpt-example-fireworks";
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "nexus/auto"`));
      await writeFile(catalogPath, '{"models":[]}');
      const catalogSnapshot = buildServerlessCatalogSnapshot([
        mockServerlessModel({ name: `accounts/fireworks/models/${slug}` }),
      ]);
      const catalog = { models: [{ slug }] };

      await enableCodexFireworks({
        configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY,
        modelId: slug, catalog, catalogSnapshot, catalogAvailable: false,
      });
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model, slug);
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok(JSON.parse(await readFile(catalogPath, "utf8")).models.some((row) => row.slug === slug));
    }));
  });

  it("does not let a missing picker bypass GPT verification on a later on", async () => {
    await withTempHome("codex-missing-picker-", async (home) => inHome(home, async () => {
      const slug = "gpt-example-account-only";
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${slug}"`));
      const options = { configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY };
      const result = await enableCodexFireworks(options);
      assert.equal(result.unverifiedSelection, true);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model, slug);
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok(!JSON.parse(await readFile(catalogPath, "utf8")).models.some((row) => row.slug === slug));

      await assert.rejects(() => enableCodexFireworks({ ...options, modelId: slug }),
        /Nexus couldn't verify current access/);
      await assert.rejects(() => enableCodexFireworks({ ...options, catalogPath: "", modelId: slug }),
        /Nexus couldn't verify current access/);
    }));
  });

  it("keeps GPT-OSS selectable offline without a Fireworks catalog snapshot", async () => {
    await withTempHome("codex-offline-gpt-oss-", async (home) => inHome(home, async () => {
      const modelId = "gpt-oss-120b";
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "nexus/auto"`));
      await writeFile(catalogPath, JSON.stringify({
        models: [buildCodexCatalogEntry({ name: modelId, displayName: "GPT-OSS 120B" })],
      }));
      const options = { configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY };
      const result = await enableCodexFireworks({ ...options, modelId });
      assert.equal(result.unverifiedSelection, false);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model, modelId);
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok(JSON.parse(await readFile(catalogPath, "utf8")).models.some((row) => row.slug === modelId));

      const noPicker = await enableCodexFireworks({ ...options, modelId, catalogPath: "" });
      assert.equal(noPicker.unverifiedSelection, false);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, modelId);
    }));
  });

  it("keeps a Fireworks GPT row and its effort override when selected offline", async () => {
    await withTempHome("codex-offline-fireworks-row-", async (home) => inHome(home, async () => {
      const modelId = "gpt-example-fireworks";
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${modelId}"`));
      const row = { ...buildCodexCatalogEntry({ name: modelId }), default_reasoning_level: "high" };
      await writeFile(catalogPath, JSON.stringify({ models: [row] }));

      const options = { configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY };
      const catalogSnapshot = buildServerlessCatalogSnapshot([mockServerlessModel()]);
      await assert.rejects(() => enableCodexFireworks({ ...options, modelId, catalogSnapshot }),
        /Nexus couldn't verify current access to "gpt-example-fireworks"/);
      const result = await enableCodexFireworks({ ...options, modelId });
      assert.equal(result.unverifiedSelection, false);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model, modelId);
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.deepEqual(JSON.parse(await readFile(catalogPath, "utf8")).models.find((entry) => entry.slug === modelId), row);
    }));
  });

  it("preserves and backs up settings saved during the quit prompt", async () => {
    await withTempHome("codex-quit-settings-", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, 'approval_policy = "on-request"\n');
      const updated = 'approval_policy = "never"\n';
      await enableCodexFireworks({
        configPath, dataDir, apiKey: KEY, modelId: "auto",
        beforeWrite: () => writeFile(configPath, updated),
      });
      assert.match(await readFile(configPath, "utf8"), /^approval_policy = "never"$/m);
      assert.equal(await disableCodexFireworks({ configPath, dataDir }), "restored");
      assert.equal(await readFile(configPath, "utf8"), updated);
    });
  });

  it("prunes saved sign-in rows on a keyless upgrade even if another account's cache lists them", async () => {
    await withTempHome("codex-keyless-old-picker-", async (home) => inHome(home, async () => {
      const saved = Object.fromEntries(["NEXUS_CACHE_DIR", "NEXUS_TEST_CODEX_VERSION", "NEXUS_CODEX_ULTRAFAST"]
        .map((name) => [name, process.env[name]]));
      process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
      process.env.NEXUS_TEST_CODEX_VERSION = "0.172.0";
      process.env.NEXUS_CODEX_ULTRAFAST = "0";
      setCodexStockModelsForTests(null);
      try {
        await seedLegacyCodex(home);
        const slug = "gpt-example-account-only";
        const configPath = codexConfigPath(home);
        const catalogPath = codexCatalogPath(home);
        await enableCodexFireworks({
          configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY, modelId: "auto",
          keyExport: keyExportArgv(home), catalog: { models: [] },
        });
        const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        catalog.models.push(buildCodexOpenaiCatalogEntry(slug, {}, null));
        await writeFile(catalogPath, JSON.stringify(catalog));
        cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([
          mockServerlessModel({ name: `accounts/fireworks/models/${slug}` }),
        ]), { apiKey: "fw_test_other_account_0000000000" });
        setServerlessCatalogSnapshot(null);
        let runs = 0;
        const notes = await reapplyCodexOnUpgrade(home, { run: async () => { runs++; } });
        assert.deepEqual(notes, [CODEX_UNVERIFIED_SIGN_IN_ROWS_NOTE]);
        assert.equal(runs, 1);
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        setCodexStockModelsForTests(undefined);
        setServerlessCatalogSnapshot(null);
      }
    }));
  });

  it("makes an accepted replacement available and pins it before pruning the old picker row", async () => {
    await withTempHome("codex-picker-switch-", async (home) => inHome(home, async () => {
      const slug = "gpt-example-account-only";
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      const model = async () => parseToml(await readFile(configPath, "utf8")).root.model;
      const slugs = async () => JSON.parse(await readFile(catalogPath, "utf8")).models.map((row) => row.slug);
      const run = () => enableCodexFireworks({ configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY, modelId: "auto" });
      const rename = fs.promises.rename;
      let failAt = configPath;
      setCodexStockModelsForTests(null);
      try {
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, LEGACY_CONFIG.replace(/^model = .*$/m,
          `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${slug}"`));
        await writeFile(catalogPath, JSON.stringify({ models: [{ slug, base_instructions: "Saved model." }] }));
        fs.promises.rename = async (from, to) => {
          if (to === failAt) throw new Error("interrupted migration");
          return rename(from, to);
        };
        syncBuiltinESMExports();

        await assert.rejects(run, /interrupted migration/);
        assert.equal(await model(), slug);
        assert.deepEqual(await slugs(), [slug, "nexus/auto"]);
        failAt = catalogPath;
        await assert.rejects(run, /interrupted migration/);
        assert.equal(await model(), "nexus/auto");
        assert.ok((await slugs()).includes("nexus/auto"));
        failAt = "";
        await run();
        assert.ok(!(await slugs()).includes(slug));
      } finally {
        fs.promises.rename = rename;
        syncBuiltinESMExports();
        setCodexStockModelsForTests(undefined);
      }
    }));
  });

  it("backfills the image preference from a cached catalog and converges", async () => {
    await withTempHome("codex-image-upgrade-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const configPath = codexConfigPath(home);
        const current = await readFile(configPath, "utf8");
        await writeFile(configPath, current.replace(/^image_generation = false # nexus: image_generation\n/m, ""));
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_IMAGE_GENERATION_NOTE]);
        assert.equal(parseToml(await readFile(configPath, "utf8")).tables.features.image_generation, false);
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  for (const [scenario, change, note, model] of [
    ["a missing preference", (raw) => raw.replace(/^image_generation = false # nexus: image_generation\n/m, ""),
      CODEX_IMAGE_GENERATION_NOTE, "auto"],
    ["a duplicate provider key", (raw) => raw.replace("[model_providers.fireworks-ai]",
      '[model_providers.fireworks-ai]\nname = "Duplicate"'), CODEX_DUPLICATE_KEY_REPAIR_NOTE, "custom-model"],
    ["a duplicate key with an excluded pin", (raw) => raw.replace("[model_providers.fireworks-ai]",
      '[model_providers.fireworks-ai]\nname = "Duplicate"'), CODEX_DUPLICATE_KEY_REPAIR_NOTE, "minimax-example"],
  ]) {
    it(`keeps the custom picker and its pin when repairing ${scenario}`, async () => {
      await withTempHome("codex-custom-picker-", async (home) => inHome(home, async () => {
        await seedLegacyCodex(home);
        await cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()]));
        try {
          await reapplyCodexOnUpgrade(home);
          const configPath = codexConfigPath(home);
          const custom = path.join(home, "custom.json");
          const managed = codexCatalogPath(home);
          const current = await readFile(configPath, "utf8");
          const picker = JSON.stringify({ models: [{ slug: model }] });
          await writeFile(custom, picker);
          await writeFile(managed, '{"models":[]}');
          await writeFile(configPath, change(current
            .replace(JSON.stringify(CODEX_CATALOG_TOML_REF), JSON.stringify(custom))
            .replace(/^model = .*$/m, `model = "${model}"`)));

          assert.deepEqual(await reapplyCodexOnUpgrade(home), [note]);
          const repaired = parseToml(await readFile(configPath, "utf8"));
          assert.equal(repaired.tables.features.image_generation, false);
          assert.equal(repaired.root.model_catalog_json, custom);
          assert.equal(repaired.root.model, model);
          assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
          assert.equal(await readFile(custom, "utf8"), picker);
          assert.equal(await readFile(managed, "utf8"), '{"models":[]}');
          await disableCodexFireworks({ home, configPath, catalogPath: managed, dataDir: codexDataDir(home) });
          assert.equal(await readFile(managed, "utf8"), '{"models":[]}');
          assert.equal(await readFile(custom, "utf8"), picker);
        } finally {
          setServerlessCatalogSnapshot(null);
        }
      }));
    });
  }

  it("keeps the custom picker and its retired pin through a cold offline repair", async (t) => {
    await withTempHome("codex-cold-picker-", async (home) => inHome(home, async () => {
      setServerlessCatalogSnapshot(null);
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const custom = path.join(home, "custom.json");
      const model = parseToml(LEGACY_CONFIG).root.model;
      const picker = JSON.stringify({ models: [{ slug: model }, { slug: "auto" }] });
      await writeFile(custom, picker);
      await writeFile(configPath, `model_catalog_json = ${JSON.stringify(custom)}\n${LEGACY_CONFIG}`);

      const warn = t.mock.method(console, "warn", () => {});
      assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), false);
      assert.equal(warn.mock.callCount(), 0);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_SIGN_IN_UPGRADE_NOTE]);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model_catalog_json, custom);
      assert.equal(root.model, model);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      assert.equal(await readFile(custom, "utf8"), picker);
      assert.equal(fs.existsSync(codexCatalogPath(home)), false);
    }));
  });

  it("repairs conflicting root pins without losing the unambiguous custom picker", async () => {
    await withTempHome("codex-duplicate-pin-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const custom = path.join(home, "custom.json");
      await writeFile(configPath, `model_catalog_json = ${JSON.stringify(custom)}\nmodel = "other"\n${LEGACY_CONFIG}`);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model_catalog_json, custom);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      assert.equal(fs.existsSync(custom), false);
    }));
  });

  it("keeps the unique custom choice when a generated reference is duplicated beside it", async () => {
    await withTempHome("codex-conflict-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const custom = path.join(home, "custom.json");
      const lines = [custom, CODEX_CATALOG_TOML_REF].map((ref) => `model_catalog_json = ${JSON.stringify(ref)}\n`);
      for (const pair of [lines, lines.toReversed()]) {
        await writeFile(configPath, pair.join("") + LEGACY_CONFIG);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
        const { root } = parseToml(await readFile(configPath, "utf8"));
        assert.equal(root.model_catalog_json, custom);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      }
    }));
  });

  it("backs up picker edits made while resolving upgrade options", async () => {
    await withTempHome("codex-late-edit-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      const dataDir = codexDataDir(home);
      const line = `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n`;
      await writeFile(configPath, line + line + LEGACY_CONFIG);
      await writeFile(catalogPath, '{"models":[{"slug":"auto"}]}');
      const edited = '{"models":[{"slug":"auto","context_window":12345}]}';
      await enableCodexFireworks({
        home, configPath, catalogPath, dataDir, apiKey: KEY, preserveCustomCodexCatalog: true,
        resolveConfigOptions: async () => {
          await writeFile(catalogPath, edited);
          return {};
        },
      });
      const picker = JSON.parse(await readFile(catalogPath, "utf8"));
      assert.ok(picker.models.some((row) => row.context_window === 12345));
      await disableCodexFireworks({ home, configPath, catalogPath, dataDir });
      assert.equal(await readFile(catalogPath, "utf8"), edited);
    }));
  });

  it("repairs duplicate keys without expanding a picker with too many rows", async () => {
    await withTempHome("codex-row-limit-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const line = `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n`;
      await writeFile(configPath, line + line + LEGACY_CONFIG);
      const raw = JSON.stringify({ models: Array(5000).fill({}) });
      await writeFile(codexCatalogPath(home), raw);
      const [note, warning] = await reapplyCodexOnUpgrade(home);
      assert.equal(note, CODEX_DUPLICATE_KEY_REPAIR_NOTE);
      assert.match(warning, /upgrade limit/);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.equal(await migrateCodexCatalogConstantsOnUpgrade(home), false);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      assert.equal(await readFile(codexCatalogPath(home), "utf8"), raw);
    }));
  });

  it("repairs duplicate root catalog keys for a managed picker", async () => {
    await withTempHome("codex-duplicate-catalog-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const line = `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n`;
      await writeFile(configPath, line + line + LEGACY_CONFIG);
      await writeFile(codexCatalogPath(home), '{"models":[{"slug":"auto"}]}');
      assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      const { models } = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
      assert.ok(models.some((row) => row.slug === root.model));
      assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
    }));
  });

  for (const duplicate of [false, true]) {
    it(`repairs ${duplicate ? "duplicate keys" : "legacy headers"} without rewriting an oversized picker`, async () => {
      await withTempHome("codex-large-picker-", async (home) => inHome(home, async () => {
        await seedLegacyCodex(home);
        const configPath = codexConfigPath(home);
        const managed = codexCatalogPath(home);
        const config = duplicate ? LEGACY_CONFIG.replace("[model_providers.fireworks-ai]",
          '[model_providers.fireworks-ai]\nname = "Duplicate"') : LEGACY_CONFIG;
        await writeFile(configPath, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n${config}`);
        await writeFile(managed, "");
        await truncate(managed, CODEX_CATALOG_MAX_BYTES + 1);

        const [note, warning] = await reapplyCodexOnUpgrade(home);
        assert.equal(note, duplicate ? CODEX_DUPLICATE_KEY_REPAIR_NOTE : CODEX_SIGN_IN_UPGRADE_NOTE);
        assert.ok(warning.includes(JSON.stringify(managed)));
        assert.match(warning, /safely read/);
        const { root, tables } = parseToml(await readFile(configPath, "utf8"));
        assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
        assert.equal(tables["model_providers.fireworks-ai"].env_http_headers, undefined);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
        assert.equal(fs.statSync(managed).size, CODEX_CATALOG_MAX_BYTES + 1);
      }));
    });
  }

  it("applies the saved picker group when it differs from the new file's group", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-picker-group-", async (home) => {
      const catalogPath = codexCatalogPath(home);
      await mkdir(path.dirname(catalogPath), { recursive: true });
      const handle = await fs.promises.open(catalogPath, "w", 0o600);
      const info = await handle.stat().finally(() => handle.close());
      const gid = info.gid === 0 ? 1 : 0;
      const chown = t.mock.method(Object.getPrototypeOf(handle), "chown", async () => {});
      await writeCodexCatalogFile(catalogPath, { models: [] }, { mode: 0o640, gid });
      assert.equal(chown.mock.callCount(), 1);
      assert.deepEqual(chown.mock.calls[0].arguments, [info.uid, gid]);
    });
  });

  it("preserves group access through the catalog migrations, repair and disconnect", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-picker-mode-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const catalogPath = codexCatalogPath(home);
      const line = `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n`;
      await writeFile(configPath, line + LEGACY_CONFIG);
      await writeFile(catalogPath, '{"models":[{"slug":"example-model"}]}');
      await fs.promises.chmod(catalogPath, 0o640);
      const before = await fs.promises.stat(catalogPath);
      const checkAccess = async () => {
        const after = await fs.promises.stat(catalogPath);
        assert.equal(after.gid, before.gid);
        assert.equal(after.mode & 0o777, before.mode & 0o777);
      };
      assert.equal(await migrateCodexCatalogConstantsOnUpgrade(home), true);
      await checkAccess();
      assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), true);
      await checkAccess();
      const original = await readFile(catalogPath, "utf8");
      await writeFile(configPath, line + line + LEGACY_CONFIG);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      await checkAccess();
      await disableCodexFireworks({ home, configPath, catalogPath, dataDir: codexDataDir(home) });
      await checkAccess();
      assert.equal(await readFile(catalogPath, "utf8"), original);
    }));
  });

  for (const contents of ["[]", '{"models":']) {
    it(`rebuilds an invalid managed picker containing ${contents}`, async (t) => {
      await withTempHome("codex-invalid-picker-", async (home) => inHome(home, async () => {
        await seedLegacyCodex(home);
        await reapplyCodexOnUpgrade(home);
        const configPath = codexConfigPath(home);
        const raw = await readFile(configPath, "utf8");
        const config = contents === "[]" ? raw : raw.replace(/^image_generation = .*\n/m, "");
        await writeFile(configPath, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n${config}`);
        await writeFile(codexCatalogPath(home), contents);
        const warn = t.mock.method(console, "warn", () => {});
        assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), false);
        assert.equal(warn.mock.callCount(), 1);
        assert.match(warn.mock.calls[0].arguments[0], /Codex model catalog.*invalid/i);
        assert.ok(warn.mock.calls[0].arguments[0].includes(JSON.stringify(codexCatalogPath(home))));
        assert.equal(await migrateCodexCatalogConstantsOnUpgrade(home), false);
        await reapplyCodexOnUpgrade(home);
        const { models } = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
        const { root, tables } = parseToml(await readFile(configPath, "utf8"));
        assert.equal(tables.features.image_generation, false);
        assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
        assert.ok(models.some((row) => row.slug === root.model));
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      }));
    });
  }

  it("reports a skipped picker only once across Auto backfill and the quiet repair", async (t) => {
    await withTempHome("codex-skip-warning-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      await writeFile(codexConfigPath(home), `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n${LEGACY_CONFIG}`);
      await writeFile(codexCatalogPath(home), JSON.stringify({ models: Array(5000).fill({}) }));
      const logged = [];
      const warn = t.mock.method(console, "warn", () => {});
      const { notes } = await finalizeInstallOrUpgrade({
        home,
        log: (line) => logged.push(line),
        ensureDeps: () => {},
        rename: async () => [],
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        migrate: (h) => runHarnessForwardMigrations(h, { autoCatalog: { isRunning: () => false } }),
        reconcile: async () => [],
        claudeKeyHelper: async () => [],
        providerKeys: async () => [],
      });
      assert.ok(notes.includes(CODEX_SIGN_IN_UPGRADE_NOTE));
      const warnings = logged.filter((line) => line.includes("upgrade limit"));
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes(JSON.stringify(codexCatalogPath(home))));
      assert.equal(warn.mock.callCount(), 0);
    }));
  });

  it("repairs legacy headers without following a symlinked picker", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-linked-picker-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const target = path.join(home, "custom.json");
      const contents = '{"models":[{"slug":"custom-model"}]}';
      await writeFile(target, contents);
      await fs.promises.symlink(target, codexCatalogPath(home));
      await writeFile(configPath, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n${LEGACY_CONFIG}`);

      const warn = t.mock.method(console, "warn", () => {});
      assert.equal(await ensureAutoCatalogEntry("codex", home, { isRunning: () => false }), false);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /Codex model catalog.*read/i);
      assert.ok(warn.mock.calls[0].arguments[0].includes(JSON.stringify(codexCatalogPath(home))));
      assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_SIGN_IN_UPGRADE_NOTE, warn.mock.calls[0].arguments[0]]);
      const { root, tables } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(tables["model_providers.fireworks-ai"].env_http_headers, undefined);
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      assert.equal(await fs.promises.readlink(codexCatalogPath(home)), target);
      assert.equal(await readFile(target, "utf8"), contents);
    }));
  });

  it("keeps a custom pin saved while Codex quits instead of an earlier upgrade default", async () => {
    await withTempHome("codex-late-picker-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const custom = path.join(home, "custom.json");
      const updated = LEGACY_CONFIG.replace(/^model = .*$/m, `model_catalog_json = ${JSON.stringify(custom)}\nmodel = "custom-model"`);
      await enableCodexFireworks({
        home, configPath, dataDir: codexDataDir(home), catalogPath: codexCatalogPath(home),
        apiKey: KEY, modelId: "auto", preserveCustomCodexCatalog: true,
        beforeWrite: () => writeFile(configPath, updated),
      });
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model_catalog_json, custom);
      assert.equal(root.model, "custom-model");
    }));
  });

  it("refreshes a tilde-referenced picker with a relative home", async () => {
    await withTempHome("codex-relative-home-", async (home) => inHome(home, async () => {
      await seedLegacyCodex(home);
      await cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()]));
      try {
        await reapplyCodexOnUpgrade(home);
        const relative = path.relative(process.cwd(), home);
        const catalogPath = codexCatalogPath(home);
        await writeFile(catalogPath, '{"models":[{"slug":"auto"}]}');
        assert.deepEqual(await reapplyCodexOnUpgrade(relative), [CODEX_AUTO_SLUG_NOTE]);
        const { models } = JSON.parse(await readFile(catalogPath, "utf8"));
        assert.ok(!models.some((row) => row.slug === "auto"));
        const { root } = parseToml(await readFile(codexConfigPath(home), "utf8"));
        assert.ok(models.some((row) => row.slug === root.model));
        assert.deepEqual(await reapplyCodexOnUpgrade(relative), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    }));
  });

  it("does not upgrade an explicit image preference", async () => {
    await withTempHome("codex-image-upgrade-user-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const configPath = codexConfigPath(home);
        const raw = (await readFile(configPath, "utf8")).replace("image_generation = false # nexus: image_generation", "image_generation = true");
        await writeFile(configPath, raw);
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
        assert.equal(await readFile(configPath, "utf8"), raw);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("re-runs codex on so an earlier config uses Codex's sign-in, then leaves it alone", async () => {
    await withTempHome("codex-sign-in-upgrade-", async (home) => {
      await seedLegacyCodex(home);

      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, [CODEX_SIGN_IN_UPGRADE_NOTE]);

      const raw = await readFile(codexConfigPath(home), "utf8");
      const doc = parseToml(raw);
      const table = doc.tables["model_providers.fireworks-ai"];
      assert.equal(table.requires_openai_auth, true);
      assert.equal(table.experimental_bearer_token, undefined);
      assert.equal(table.http_headers["x-fireworks-api-key"], KEY);
      assert.equal(table.env_http_headers, undefined);
      assert.doesNotMatch(raw, /x-openai-api-key|x-anthropic-api-key/);
      assert.equal(doc.root.model, "nexus/auto", "the legacy FireRouter selection drops to auto");
      assert.match(raw, /\[features\]\nweb_search = true/);

      const again = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(again, []);
      assert.equal(await readFile(codexConfigPath(home), "utf8"), raw);
    });
  });

  it("drops an env x-fireworks-api-key when on writes the key into the config", async () => {
    await withTempHome("codex-literal-env-key-", async (home) => inHome(home, async () => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, LEGACY_CONFIG.replace(
        /^env_http_headers = .*$/m,
        'env_http_headers = { "x-fireworks-api-key" = "FIREWORKS_API_KEY", "X-Team" = "TEAM" }',
      ));

      await enableCodexFireworks({ configPath, dataDir: codexDataDir(home), apiKey: KEY });

      const table = parseToml(await readFile(configPath, "utf8")).tables["model_providers.fireworks-ai"];
      assert.equal(table.http_headers["x-fireworks-api-key"], KEY);
      assert.deepEqual({ ...table.env_http_headers }, { "X-Team": "TEAM" });
    }));
  });

  it("drops leftover env_http_headers provider keys from a sign-in config, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-env-keys-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8")).replace(
          "[model_providers.fireworks-ai]\n",
          '[model_providers.fireworks-ai]\nenv_http_headers = { "x-anthropic-api-key" = "ANTHROPIC_API_KEY" }\n',
        ),
      );
      assert.match(await readFile(configPath, "utf8"), /env_http_headers/);

      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, [CODEX_ENV_PROVIDER_KEYS_NOTE]);
      const raw = await readFile(configPath, "utf8");
      assert.doesNotMatch(raw, /ANTHROPIC_API_KEY|x-anthropic-api-key/);
      assert.equal(parseToml(raw).tables["model_providers.fireworks-ai"].http_headers["x-fireworks-api-key"], KEY);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
  });

  it("repairs a config.toml that defines the provider headers twice, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-duplicate-key-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8")).replace(
          "[model_providers.fireworks-ai]\n",
          `[model_providers.fireworks-ai.http_headers]\nx-fireworks-api-key = "${KEY}"\n\n[model_providers.fireworks-ai]\n`,
        ),
      );
      assert.throws(() => parseToml(readFileSync(configPath, "utf8")), /redefine/);

      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      const raw = await readFile(configPath, "utf8");
      assert.equal(parseToml(raw).tables["model_providers.fireworks-ai"].http_headers["x-fireworks-api-key"], KEY);
      assert.match(raw, /\[features\]\nweb_search = true/);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
  });

  it("repairs any other duplicate key in Nexus's provider, never in a personal one", async () => {
    const duplicate = (raw) => raw.replace(
      "[model_providers.fireworks-ai]\n",
      '[model_providers.fireworks-ai]\nname = "Duplicate"\nname = "Duplicate"\n',
    );
    await withTempHome("codex-upgrade-reon-duplicate-stripped-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      const nexus = duplicate(await readFile(configPath, "utf8"));
      assert.match(nexus, /HTTP-Referer/);
      // No backup: ownership must come from the attribution header itself.
      assert.equal(fs.existsSync(codexBackupPath(codexDataDir(home), configPath)), false);
      await writeFile(configPath, nexus);
      assert.throws(() => parseToml(readFileSync(configPath, "utf8")), /redefine|duplicate/i);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      const repaired = parseToml(await readFile(configPath, "utf8"));
      assert.equal(repaired.root.model_provider, "fireworks-ai");
      assert.ok(repaired.tables["model_providers.fireworks-ai"]);
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
    // The repeat inside one inline headers line: that line never parses, so
    // its attribution is read pair by pair.
    await withTempHome("codex-upgrade-reon-duplicate-inline-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      const valid = await readFile(configPath, "utf8");
      const line = valid.split("\n").find((text) => text.startsWith("http_headers = {") && text.includes("HTTP-Referer"));
      assert.ok(line, valid);
      await writeFile(configPath, valid.replace(line, line.replace("{", '{ "X-Example" = "a", "X-Example" = "b",')));
      assert.equal(fs.existsSync(codexBackupPath(codexDataDir(home), configPath)), false);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_DUPLICATE_KEY_REPAIR_NOTE]);
      const repaired = parseToml(await readFile(configPath, "utf8"));
      assert.equal(repaired.root.model_provider, "fireworks-ai");
      assert.ok(repaired.tables["model_providers.fireworks-ai"]);
    });
    await withTempHome("codex-upgrade-reon-duplicate-personal-", async (home) => {
      await seedLegacyCodex(home);
      const configPath = codexConfigPath(home);
      const personal = duplicate([
        'model_provider = "fireworks-ai"',
        'model = "accounts/example/models/personal"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'env_key = "FIREWORKS_API_KEY"',
        'http_headers = { "X-Title" = "Personal" }',
        "",
      ].join("\n"));
      await writeFile(configPath, personal);
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      assert.equal(await readFile(configPath, "utf8"), personal);

      // An example of Nexus's header inside a multiline string is data.
      const example = 'developer_instructions = """\nhttp_headers = { "HTTP-Referer" = "nexus/v1.0.0" }\n"""\n' + personal;
      await writeFile(configPath, example);
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      assert.equal(await readFile(configPath, "utf8"), example);

      // So is one in a comment after a headers line that repeats a key.
      const commented = personal.replace('http_headers = { "X-Title" = "Personal" }',
        'http_headers = { "X-Title" = "a", "X-Title" = "b" } # { "HTTP-Referer" = "nexus/v1.0.0" }');
      assert.notEqual(commented, personal);
      await writeFile(configPath, commented);
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      assert.equal(await readFile(configPath, "utf8"), commented);
    });
  });

  it("adds the Anthropic key saved for Nexus Auto, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-saved-key-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      await writeGlobalConfig(home, { anthropicApiKey: "sk-ant-example-0000" });

      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, [CODEX_SAVED_ANTHROPIC_KEY_NOTE]);
      const table = parseToml(await readFile(codexConfigPath(home), "utf8")).tables["model_providers.fireworks-ai"];
      assert.equal(table.http_headers["x-anthropic-api-key"], "sk-ant-example-0000");
      assert.equal(table.http_headers["x-openai-api-key"], undefined);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
  });

  it("moves a saved firerouter/astra to auto, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-astra-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8"))
          .replace(/^model = "nexus\/auto"$/m, 'model = "firerouter/astra"')
          .replace(/^model = /m, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = `),
      );
      // 0.9.8 and 0.9.9 wrote the FireRouter row with the Astra slug.
      await writeFile(codexCatalogPath(home), JSON.stringify({
        models: [{ slug: "firerouter/astra", display_name: "FireRouter" }],
      }));

      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, [CODEX_FIREROUTER_MIGRATION_NOTE]);
      const raw = await readFile(configPath, "utf8");
      const doc = parseToml(raw);
      assert.equal(doc.root.model, "nexus/auto");
      assert.equal(doc.tables["model_providers.fireworks-ai"].requires_openai_auth, true);
      const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
      assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      assert.equal(await readFile(configPath, "utf8"), raw);
    });
  });

  it("drops an earlier release's FireRouter row after the user switched models", async () => {
    await withTempHome("codex-upgrade-reon-astra-row-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8"))
          .replace(/^model = "nexus\/auto"$/m, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "glm-latest"`),
      );
      await writeFile(codexCatalogPath(home), JSON.stringify({
        models: [{ slug: "firerouter/astra", display_name: "FireRouter" }, { slug: "glm-latest", display_name: "GLM" }],
      }));

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_FIREROUTER_MIGRATION_NOTE]);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, "glm-latest");
      const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
      assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);
      assert.ok(slugs.includes("glm-latest"));

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
  });

  it("moves a firerouter/astra saved by an earlier release to auto on upgrade", async () => {
    await withTempHome("codex-upgrade-reon-explicit-astra-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => reapplyCodexOnUpgrade(home));
      const configPath = codexConfigPath(home);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8"))
          .replace(/^model = "nexus\/auto"$/m, `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "firerouter/astra"`)
          .replace(/"HTTP-Referer" = "fireconnect\/[^"]*"/, '"HTTP-Referer" = "fireconnect/v0.9.9"'),
      );
      await writeFile(codexCatalogPath(home), JSON.stringify({
        models: withCodexSignInRows([{ slug: "firerouter/astra", display_name: "FireRouter · Astra" }]),
      }));

      // Only a firerouter model named in the current run is honored; a
      // selection saved by an earlier release is carried over, so the
      // upgrade drops it like any other FireRouter usage.
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_FIREROUTER_MIGRATION_NOTE]);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, "nexus/auto");
      const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
      assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);

      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
    });
  });

  it("refreshes the picker for a new bundled model, but not for pricing alone", async () => {
    await withTempHome("codex-upgrade-reon-gpt-", async (home) => {
      await seedLegacyCodex(home);
      // What the upgrade's model-source refresh leaves behind.
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const slugs = async () => JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
        assert.ok(!(await slugs()).includes("gpt-99-sol"));

        setListPriceCacheRates({
          openai: { "gpt-99-sol": { family: "gpt-sol", label: "GPT-99 Sol", contextWindow: 1_000_000 } },
        });
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
        assert.ok(!(await slugs()).includes("gpt-99-sol"));

        setCodexStockModelsForTests([{ slug: "gpt-99-sol", base_instructions: "Bundled model." }]);
        const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
        assert.deepEqual(notes, ["Added gpt-99-sol to Codex's model list. Restart Codex to pick it up."]);
        assert.ok((await slugs()).includes("gpt-99-sol"));
        assert.equal(parseToml(await readFile(codexConfigPath(home), "utf8")).root.model, "nexus/auto");

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setCodexStockModelsForTests(null);
        clearListPriceCache();
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("renames an earlier release's Auto row to Nexus Auto, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-auto-label-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const catalogPath = codexCatalogPath(home);
        const autoRow = async () => JSON.parse(await readFile(catalogPath, "utf8")).models.find((row) => row.slug === "nexus/auto");
        const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        catalog.models = catalog.models.map((row) => (row.slug === "nexus/auto" ? { ...row, display_name: "Auto" } : row));
        await writeFile(catalogPath, JSON.stringify(catalog));

        // The upgrade runs the catalog-constants migration first; a label-only change must reach the re-on.
        assert.equal(await inHome(home, () => migrateCodexCatalogConstantsOnUpgrade(home)), false);
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_AUTO_RENAME_NOTE]);
        assert.equal((await autoRow()).display_name, "Nexus Auto");

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("moves an earlier release's bare auto to nexus/auto in config.toml and the picker, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-auto-slug-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const configPath = codexConfigPath(home);
        const catalogPath = codexCatalogPath(home);
        // What a release before the nexus/auto slug wrote: `auto` in both files.
        await writeFile(configPath, (await readFile(configPath, "utf8")).replace(/^model = "nexus\/auto"$/m, 'model = "auto"'));
        const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        catalog.models = catalog.models.map((row) => (row.slug === "nexus/auto"
          ? { ...row, slug: "auto", auto_review_model_override: "auto" }
          : row));
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_AUTO_SLUG_NOTE]);
        assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, "nexus/auto");
        const rows = JSON.parse(await readFile(catalogPath, "utf8")).models;
        assert.deepEqual(rows.map((row) => row.slug).filter((slug) => slug.endsWith("auto")), ["nexus/auto"]);
        const autoRow = rows.find((row) => row.slug === "nexus/auto");
        assert.equal(autoRow.auto_review_model_override, "nexus/auto");
        assert.equal(autoRow.display_name, "Nexus Auto");

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("gives an earlier release's three-level Auto row xhigh and max, then leaves it alone", async () => {
    await withTempHome("codex-upgrade-reon-auto-effort-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const catalogPath = codexCatalogPath(home);
        const autoRow = (catalog) => catalog.models.find((row) => row.slug === "nexus/auto");
        const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        autoRow(catalog).supported_reasoning_levels.splice(3);
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.equal(await inHome(home, () => migrateCodexCatalogConstantsOnUpgrade(home)), false);
        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_AUTO_EFFORT_NOTE]);
        const upgraded = autoRow(JSON.parse(await readFile(catalogPath, "utf8")));
        assert.deepEqual(upgraded.supported_reasoning_levels.map((level) => level.effort), ["low", "medium", "high", "xhigh", "max"]);

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("replaces stale metadata for an unchanged bundled sign-in model on upgrade", async () => {
    await withTempHome("codex-stale-sign-in-metadata-", async (home) => inHome(home, async () => {
      const bundled = {
        slug: "gpt-example-bundled",
        base_instructions: "Bundled model.",
        context_window: 100_000,
        supported_reasoning_levels: [
          { effort: "medium", description: "Medium effort" },
          { effort: "high", description: "High effort" },
        ],
        default_reasoning_level: "medium",
        input_modalities: ["text", "image"],
        supports_image_detail_original: true,
        web_search_tool_type: "text_and_image",
      };
      setCodexStockModelsForTests([bundled]);
      try {
        await seedLegacyCodex(home);
        const catalogPath = codexCatalogPath(home);
        await enableCodexFireworks({
          configPath: codexConfigPath(home), catalogPath, dataDir: codexDataDir(home), apiKey: KEY,
          modelId: "auto", catalog: { models: [] },
        });
        let catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        let row = catalog.models.find((row) => row.slug === bundled.slug);
        assert.equal(row.nexus_bundled_default_reasoning_level, "medium");
        setCodexStockModelsForTests([{ ...bundled, default_reasoning_level: "high" }]);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        row = catalog.models.find((row) => row.slug === bundled.slug);
        assert.equal(row.default_reasoning_level, "high");
        assert.equal(row.nexus_bundled_default_reasoning_level, "high");
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);

        // A legacy stock row must not turn an old bundled default into an override.
        delete row.nexus_bundled_default_reasoning_level;
        await writeFile(catalogPath, JSON.stringify(catalog));
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        row = catalog.models.find((row) => row.slug === bundled.slug);
        assert.equal(row.nexus_user_default_reasoning_level, undefined);
        assert.equal(row.nexus_bundled_default_reasoning_level, "high");
        delete row.nexus_bundled_default_reasoning_level;
        setCodexStockModelsForTests([bundled]);
        await writeFile(catalogPath, JSON.stringify(catalog));
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        row = catalog.models.find((row) => row.slug === bundled.slug);
        assert.equal(row.default_reasoning_level, "medium");
        assert.equal(row.nexus_bundled_default_reasoning_level, "medium");
        assert.equal(row.nexus_user_default_reasoning_level, undefined);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);

        row.default_reasoning_level = "high";
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.deepEqual(await reapplyCodexOnUpgrade(home), [], "a custom default alone is not stale");
        row.input_modalities = ["text"];
        row.supports_image_detail_original = false;
        row.web_search_tool_type = "text";
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE], "image changes alone trigger a refresh");
        catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        row = catalog.models.find((row) => row.slug === bundled.slug);
        assert.deepEqual(row.input_modalities, bundled.input_modalities);
        assert.equal(row.supports_image_detail_original, bundled.supports_image_detail_original);
        assert.equal(row.web_search_tool_type, bundled.web_search_tool_type);
        assert.equal(row.default_reasoning_level, "high");

        row.context_window = 200_000;
        row.supported_reasoning_levels = [{ effort: "xhigh", description: "Extra high effort" }];
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        const refreshed = JSON.parse(await readFile(catalogPath, "utf8")).models.find((row) => row.slug === bundled.slug);
        assert.equal(refreshed.context_window, bundled.context_window);
        assert.deepEqual(refreshed.supported_reasoning_levels, bundled.supported_reasoning_levels);
        assert.equal(refreshed.default_reasoning_level, "high");
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);

        setCodexStockModelsForTests([{ ...bundled, default_reasoning_level: "high" }]);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        const matched = JSON.parse(await readFile(catalogPath, "utf8")).models.find((row) => row.slug === bundled.slug);
        assert.equal(matched.nexus_bundled_default_reasoning_level, "high");
        assert.equal(matched.nexus_user_default_reasoning_level, "high");
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);

        setCodexStockModelsForTests([bundled]);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        const changed = JSON.parse(await readFile(catalogPath, "utf8")).models.find((row) => row.slug === bundled.slug);
        assert.equal(changed.nexus_bundled_default_reasoning_level, "medium");
        assert.equal(changed.default_reasoning_level, "high");

        setCodexStockModelsForTests([{
          ...bundled,
          supported_reasoning_levels: bundled.supported_reasoning_levels.filter(({ effort }) => effort !== "high"),
        }]);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        const withoutHigh = JSON.parse(await readFile(catalogPath, "utf8")).models.find((row) => row.slug === bundled.slug);
        assert.deepEqual(withoutHigh.supported_reasoning_levels.map(({ effort }) => effort), ["medium"]);
        assert.equal(withoutHigh.default_reasoning_level, bundled.default_reasoning_level);
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      } finally {
        setCodexStockModelsForTests(undefined);
        setServerlessCatalogSnapshot(null);
      }
    }));
  });

  it("labels a GPT row the Codex account list lacks, from codex on and on upgrade", async () => {
    await withTempHome("codex-plan-coverage-wiring-", async (home) => inHome(home, async () => {
      const row = (slug) => ({
        slug,
        description: `${slug} from stock Codex.`,
        base_instructions: "Bundled model.",
        context_window: 100_000,
        supported_reasoning_levels: [{ effort: "medium", description: "Medium effort" }],
        default_reasoning_level: "medium",
      });
      setCodexStockModelsForTests([row("gpt-9-sol"), row("gpt-9-astra")], "9.2.0");
      try {
        await seedLegacyCodex(home);
        const configPath = codexConfigPath(home);
        const accountList = path.join(path.dirname(configPath), "models_cache.json");
        await writeFile(accountList, JSON.stringify({ client_version: "9.2.0", models: [{ slug: "gpt-9-sol" }] }));
        const catalogPath = codexCatalogPath(home);
        await enableCodexFireworks({
          configPath, catalogPath, dataDir: codexDataDir(home), apiKey: KEY, modelId: "auto", catalog: { models: [] },
        });
        const described = async () => Object.fromEntries(JSON.parse(await readFile(catalogPath, "utf8")).models
          .filter((model) => model.slug.startsWith("gpt-9-")).map((model) => [model.slug, model.description]));
        assert.deepEqual(await described(), {
          "gpt-9-sol": "gpt-9-sol from stock Codex.",
          "gpt-9-astra": `${CODEX_GPT_FIREWORKS_BILLED_NOTE} gpt-9-astra from stock Codex.`,
        });
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);

        await writeFile(accountList, JSON.stringify({ client_version: "9.2.0", models: [{ slug: "gpt-9-sol" }, { slug: "gpt-9-astra" }] }));
        assert.deepEqual(await reapplyCodexOnUpgrade(home), [CODEX_BUNDLED_METADATA_NOTE]);
        assert.equal((await described())["gpt-9-astra"], "gpt-9-astra from stock Codex.");
        assert.deepEqual(await reapplyCodexOnUpgrade(home), []);
      } finally {
        setCodexStockModelsForTests(undefined);
      }
    }));
  });

  it("gives an earlier release's three-level fallback GPT rows xhigh, then leaves them alone", async () => {
    await withTempHome("codex-upgrade-reon-gpt-effort-", async (home) => {
      await seedLegacyCodex(home);
      await inHome(home, () => cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([mockServerlessModel()])));
      try {
        await inHome(home, () => reapplyCodexOnUpgrade(home));
        const catalogPath = codexCatalogPath(home);
        const gptRows = (catalog) => catalog.models.filter((row) => row.slug.startsWith("gpt-") && !row.base_instructions);
        const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
        assert.ok(gptRows(catalog).length, "fallback GPT rows are present without a stock list");
        for (const row of gptRows(catalog)) row.supported_reasoning_levels.splice(3);
        await writeFile(catalogPath, JSON.stringify(catalog));

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), [CODEX_GPT_EFFORT_NOTE]);
        for (const row of gptRows(JSON.parse(await readFile(catalogPath, "utf8")))) {
          assert.deepEqual(row.supported_reasoning_levels.map((level) => level.effort), ["low", "medium", "high", "xhigh"], row.slug);
        }

        assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home)), []);
      } finally {
        setServerlessCatalogSnapshot(null);
      }
    });
  });

  it("leaves a disabled Codex untouched", async () => {
    await withTempHome("codex-sign-in-upgrade-off-", async (home) => {
      await seedLegacyCodex(home, { enabled: false });
      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home));
      assert.deepEqual(notes, []);
      assert.equal(await readFile(codexConfigPath(home), "utf8"), LEGACY_CONFIG);
    });
  });

  it("runs codex on --force quietly, and only for a config from before the sign-in", async () => {
    await withTempHome("codex-sign-in-upgrade-route-", async (home) => {
      await seedLegacyCodex(home);
      const runs = [];
      const run = async (route, ctx) => {
        runs.push({ route, force: ctx.force, quiet: ctx.quiet, home: ctx.home });
      };
      await inHome(home, () => reapplyCodexOnUpgrade(home, { run }));
      assert.equal(runs.length, 1);
      assert.equal(runs[0].route.harnessId, "codex");
      assert.equal(runs[0].route.verb, "on");
      assert.deepEqual([runs[0].force, runs[0].quiet, runs[0].home], [true, true, home]);

      await inHome(home, () => reapplyCodexOnUpgrade(home));
      runs.length = 0;
      assert.deepEqual(await inHome(home, () => reapplyCodexOnUpgrade(home, { run })), []);
      assert.equal(runs.length, 0);
    });
  });

  it("returns a fix-it note instead of throwing when the re-on fails", async () => {
    await withTempHome("codex-sign-in-upgrade-fail-", async (home) => {
      await seedLegacyCodex(home);
      const run = async () => {
        throw new Error("boom");
      };
      const notes = await inHome(home, () => reapplyCodexOnUpgrade(home, { run }));
      assert.deepEqual(notes, [CODEX_UPGRADE_REON_FAILURE]);
    });
  });
});
