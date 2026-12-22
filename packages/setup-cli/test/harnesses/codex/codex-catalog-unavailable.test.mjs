import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CODEX_CATALOG_TOML_REF, CODEX_CATALOG_UNAVAILABLE_MESSAGE, codexCatalogPath, codexConfigPath, codexDataDir,
  disableCodexFireworks, enableCodexFireworks,
} from "../../../lib/harnesses/codex/core.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { runFireconnect, seedKeychainConfig, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const KEY = "fw_test_cataloged_codex_key_000001";
const UNREACHABLE = "http://127.0.0.1:9";
const CATALOG = { models: [{ slug: "example-model", display_name: "Example model" }] };
const USER_CONFIG = 'model = "gpt-example"\n\n[features]\nweb_search = true\n';

function paths(home) {
  return { configPath: codexConfigPath(home), catalogPath: codexCatalogPath(home), dataDir: codexDataDir(home) };
}

const enable = (home, options = {}) => enableCodexFireworks({ ...paths(home), home, apiKey: KEY, ...options });
const failedFetch = { catalog: null, catalogAvailable: false, catalogFetchFailed: true };
const slugs = async (file) => JSON.parse(await readFile(file, "utf8")).models.map((row) => row.slug);

async function tree(dir) {
  if (!existsSync(dir)) return {};
  const out = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = await readFile(file, "utf8");
  }
  return out;
}

describe("codex on when the model catalog can't be loaded", () => {
  it("refuses a first on with no saved picker, before Codex is stopped or anything is written", async () => {
    await withTempHomeEnv("codex-no-catalog-first", async (home) => {
      const { configPath } = paths(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, USER_CONFIG);
      const before = await tree(home);
      let stopped = 0;

      await assert.rejects(
        enable(home, { ...failedFetch, beforeWrite: () => { stopped += 1; } }),
        { message: CODEX_CATALOG_UNAVAILABLE_MESSAGE },
      );

      assert.equal(stopped, 0);
      assert.deepEqual(await tree(home), before);
    });
  });

  it("refuses on after off removed the picker, then recovers once the catalog loads", async () => {
    await withTempHomeEnv("codex-no-catalog-off-on", async (home) => {
      const { configPath, catalogPath, dataDir } = paths(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, USER_CONFIG);
      await enable(home, { catalog: CATALOG, catalogAvailable: true });
      await disableCodexFireworks({ home, configPath, dataDir, catalogPath });
      assert.equal(await readFile(configPath, "utf8"), USER_CONFIG);
      const before = await tree(home);

      await assert.rejects(enable(home, failedFetch), { message: CODEX_CATALOG_UNAVAILABLE_MESSAGE });
      assert.deepEqual(await tree(home), before);

      await enable(home, { catalog: CATALOG, catalogAvailable: true });
      const { root } = parseToml(await readFile(configPath, "utf8"));
      assert.equal(root.model_provider, "fireworks-ai");
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok((await slugs(catalogPath)).includes("example-model"));
    });
  });

  it("keeps the saved picker on a re-on", async () => {
    await withTempHomeEnv("codex-no-catalog-reon", async (home) => {
      const { configPath, catalogPath } = paths(home);
      await enable(home, { catalog: CATALOG, catalogAvailable: true });
      const saved = await slugs(catalogPath);

      await enable(home, failedFetch);

      assert.deepEqual(await slugs(catalogPath), saved);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model_catalog_json, CODEX_CATALOG_TOML_REF);
    });
  });

  for (const [label, content] of [["malformed", "{not json"], ["empty", JSON.stringify({ models: [] })],
    ["without a named row", JSON.stringify({ models: [{}, null] })],
    ["named only with blanks", JSON.stringify({ models: [{ slug: "   " }, { slug: "\t" }] })]]) {
    it(`refuses a re-on whose saved picker is ${label}, leaving every file in place`, async () => {
      await withTempHomeEnv(`codex-no-catalog-${label}-picker`, async (home) => {
        const { catalogPath } = paths(home);
        await enable(home, { catalog: CATALOG, catalogAvailable: true });
        await writeFile(catalogPath, content);
        const before = await tree(home);
        let stopped = 0;

        await assert.rejects(
          enable(home, { ...failedFetch, beforeWrite: () => { stopped += 1; } }),
          { message: CODEX_CATALOG_UNAVAILABLE_MESSAGE },
        );

        assert.equal(stopped, 0);
        assert.deepEqual(await tree(home), before);
      });
    });
  }

  it("still uses a cached catalog when the refresh failed", async () => {
    await withTempHomeEnv("codex-no-catalog-cached", async (home) => {
      const { catalogPath } = paths(home);

      await enable(home, { catalog: CATALOG, catalogAvailable: false, catalogFetchFailed: true });

      assert.ok((await slugs(catalogPath)).includes("example-model"));
    });
  });

  it("leaves a custom picker in place: untouched on a manual on, kept by an automatic upgrade", async () => {
    await withTempHomeEnv("codex-no-catalog-custom", async (home) => {
      const { configPath, catalogPath } = paths(home);
      const custom = path.join(home, "my-models.json");
      await writeFile(custom, JSON.stringify({ models: [{ slug: "my-model" }] }));
      await enable(home, { catalog: CATALOG, catalogAvailable: true });
      await writeFile(configPath, (await readFile(configPath, "utf8"))
        .replace(/^model_catalog_json = .*$/m, `model_catalog_json = ${JSON.stringify(custom)}`));
      await rm(catalogPath);
      const before = await tree(home);

      await assert.rejects(enable(home, failedFetch), { message: CODEX_CATALOG_UNAVAILABLE_MESSAGE });
      assert.deepEqual(await tree(home), before);

      await enable(home, { ...failedFetch, preserveCustomCodexCatalog: true });
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model_catalog_json, custom);
      assert.deepEqual(await slugs(custom), ["my-model"]);
      assert.equal(existsSync(catalogPath), false);
    });
  });

  it("still lets --model auto recover from a picker Nexus can't read", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async () => {
    await withTempHomeEnv("codex-no-catalog-unreadable", async (home) => {
      const { configPath, catalogPath } = paths(home);
      await enable(home, { catalog: CATALOG, catalogAvailable: true });
      await chmod(catalogPath, 0o000);
      try {
        await assert.rejects(enable(home, failedFetch), /couldn't read the managed Codex picker/);
        await enable(home, { ...failedFetch, modelId: "auto" });
        assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, "nexus/auto");
      } finally {
        await chmod(catalogPath, 0o600);
      }
    });
  });

  it("exits non-zero from the CLI with a cold cache, changes no Codex file, and recovers", async () => {
    await withTempHome("codex-no-catalog-cli", async (home) => {
      await seedKeychainConfig(home, KEY);
      const codexDir = path.dirname(codexConfigPath(home));
      await mkdir(codexDir, { recursive: true });
      await writeFile(codexConfigPath(home), USER_CONFIG);
      const env = { HOME: home, NEXUS_CODEX_MODEL_PROBE: "0", NEXUS_CACHE_DIR: path.join(home, "cold-cache") };
      const before = await tree(codexDir);

      const failed = await runFireconnect(["codex", "on"], { ...env, NEXUS_GATEWAY_URL: UNREACHABLE });
      assert.notEqual(failed.code, 0);
      assert.ok(`${failed.stdout}${failed.stderr}`.includes(CODEX_CATALOG_UNAVAILABLE_MESSAGE));
      assert.doesNotMatch(failed.stdout, /Codex → Fireworks/);
      assert.deepEqual(await tree(codexDir), before);
      const status = await runFireconnect(["codex", "status"], { ...env, NEXUS_GATEWAY_URL: UNREACHABLE });
      assert.match(status.stdout, /Connection: off/);

      const recovered = await runFireconnect(["codex", "on"], env);
      assert.equal(recovered.code, 0, recovered.stderr);
      assert.match(recovered.stdout, /Codex → Fireworks/);
      const { root } = parseToml(await readFile(codexConfigPath(home), "utf8"));
      assert.equal(root.model_catalog_json, CODEX_CATALOG_TOML_REF);
      assert.ok((await slugs(codexCatalogPath(home))).includes("kimi-latest"));

      const reon = await runFireconnect(["codex", "on"], { ...env, NEXUS_GATEWAY_URL: UNREACHABLE, NEXUS_CATALOG_TTL_MS: "1" });
      assert.equal(reon.code, 0, reon.stderr);
      assert.ok((await slugs(codexCatalogPath(home))).includes("kimi-latest"));
    });
  });
});
