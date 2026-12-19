import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { NEXUS_PROVIDERS_HEADER } from "../../../lib/config/auto-providers.mjs";
import { providerKeyFingerprint } from "../../../lib/config/global-config.mjs";
import { GEMINI_4_NEON_MODEL_ID } from "../../../lib/fireworks/model-id.mjs";
import { fireworksInferenceUrl, forgetAccountResidency, useAccountResidency } from "../../../lib/fireworks/residency.mjs";
import {
  OPENCODE_FIREWORKS_BASE_URL,
  OPENCODE_FIREWORKS_PROVIDER_ID,
  disableOpencodeFireworks,
  enableOpencodeAzure,
  enableOpencodeFireworks,
  migrateOpencodeFireworksProvider,
  opencodeBackupPath,
  refreshOpencodeGatewayKey,
  removeOpencodeSavedProviderKeys,
} from "../../../lib/harnesses/opencode/core.mjs";
import {
  dropOpencodeProvider,
  isMirroredOpencodeV2Provider,
  mirrorOpencodeV2Providers,
  opencodeV2ProviderEntry,
} from "../../../lib/harnesses/opencode/providers-v2.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

process.env.NEXUS_TEST ??= "1";

const KEY = "fw_test_key_12345"; // pragma: allowlist secret
const ROTATED_KEY = "fw_rotated_key_67890"; // pragma: allowlist secret
const AZURE_BASE_URL = "https://example.services.ai.azure.com";
const tempDirs = [];

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempConfig(initial) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-v2-"));
  tempDirs.push(dir);
  const configPath = path.join(dir, "opencode.json");
  const dataDir = path.join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  if (initial !== undefined) {
    await writeFile(configPath, `${JSON.stringify(initial, null, 2)}\n`);
  }
  return { configPath, dataDir };
}

async function readConfig(configPath) {
  return JSON.parse(await readFile(configPath, "utf8"));
}

function enableAuto(paths, extra = {}) {
  return enableOpencodeFireworks({
    ...paths,
    apiKey: KEY,
    effectiveApiKey: KEY,
    modelId: "auto",
    catalogModelIds: ["auto"],
    ...extra,
  });
}

function enableAzure(paths) {
  return enableOpencodeAzure({
    ...paths,
    apiKey: "azure-key",
    apiKeyFromFlag: true,
    baseUrl: AZURE_BASE_URL,
  });
}

describe("opencode v2 providers on enable", () => {
  it("registers Auto separately without replacing the native Fireworks provider", async () => {
    const initial = {
      providers: {
        "fireworks-ai": {
          canonical: "openai",
          package: "aisdk:@ai-sdk/openai",
          settings: { apiKey: "fw_old", baseURL: "https://elsewhere.example/v1" },
          models: { mine: { disabled: true } },
        },
        anthropic: { settings: { apiKey: "sk-ant-x" } }, // pragma: allowlist secret
      },
    };
    const paths = await tempConfig(initial);

    await enableAuto(paths);

    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    assert.equal(config.model, "nexus-fireworks/auto");
    assert.deepEqual(
      config.providers[id],
      opencodeV2ProviderEntry(config.provider[id]),
    );
    assert.equal(config.providers[id].settings.apiKey, KEY);
    assert.equal(config.providers[id].settings.baseURL, OPENCODE_FIREWORKS_BASE_URL);
    assert.equal(config.providers[id].package, "aisdk:@ai-sdk/openai-compatible");
    assert.equal(config.providers[id].canonical, undefined);
    assert.ok(config.providers[id].models.auto);
    assert.deepEqual(config.providers["fireworks-ai"], initial.providers["fireworks-ai"]);
    assert.deepEqual(config.providers.anthropic, { settings: { apiKey: "sk-ant-x" } }); // pragma: allowlist secret
  });

  it("leaves v1-only configs without a providers key", async () => {
    const paths = await tempConfig({ model: "openai/gpt-4" });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    assert.ok(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID]);
    assert.equal(Object.hasOwn(config, "providers"), false);
  });

  it("uses the bare Neon gateway ID in both provider schemas", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const neon = "gemini-4-neon";
    const qualified = `accounts/fireworks/models/${neon}`;
    await enableAuto(paths, { modelId: qualified });

    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    assert.equal(config.model, `${id}/${neon}`);
    assert.deepEqual(config.provider[id].models[neon].modalities.input, ["text", "image"]);
    assert.deepEqual(config.providers[id].models[neon].capabilities.input, ["text", "image"]);
    for (const providers of [config.provider, config.providers]) {
      assert.ok(providers[id].models[neon]);
      assert.equal(Object.hasOwn(providers[id].models, qualified), false);
    }
  }));

  it("keeps user model options when moving a qualified Neon pin to its bare ID", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const neon = "gemini-4-neon";
    const qualified = `accounts/fireworks/models/${neon}`;
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const options = { temperature: 0.2 };
    const models = config.provider[id].models;
    models[qualified] = {
      ...models[neon],
      id: qualified,
      options,
    };
    delete models[qualified].reasoning;
    delete models[qualified].modalities;
    delete models[neon];
    config.model = `${id}/${qualified}`;
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: undefined });

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/${neon}`);
    assert.deepEqual(next.provider[id].models[neon].options, options);
    assert.deepEqual(next.providers[id].models[neon].settings, options);
    assert.equal(next.provider[id].models[neon].id, undefined);
    assert.equal(next.provider[id].models[neon].provider, undefined);
    assert.equal(next.provider[id].models[neon].reasoning, true);
    assert.deepEqual(next.provider[id].models[neon].modalities.input, ["text", "image"]);
    assert.equal(Object.hasOwn(next.provider[id].models, qualified), false);
    assert.equal(Object.hasOwn(next.providers[id].models, qualified), false);
  }));

  it("rewrites qualified Neon overrides on the Nexus provider to the bare row", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const qualified = `accounts/fireworks/models/${neon}`;
    const ref = `${id}/${qualified}`;
    config.small_model = ref;
    config.agent = { plan: { model: ref }, other: { model: `example/${qualified}` } };
    config.mode = { quick: { model: ref } };
    config.command = { review: { model: ref, template: "Review" } };
    const options = { temperature: 0.2 };
    assert.equal(Object.hasOwn(config.provider[id].models, neon), false);
    assert.equal(Object.hasOwn(config.providers[id].models, neon), false);
    config.provider[id].models[qualified] = { name: "Neon", options };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths);

    const next = await readConfig(paths.configPath);
    const bare = `${id}/${neon}`;
    assert.equal(next.model, `${id}/auto`);
    assert.equal(next.small_model, bare);
    assert.deepEqual(next.agent, { plan: { model: bare }, other: { model: `example/${qualified}` } });
    assert.deepEqual(next.mode, { quick: { model: bare } });
    assert.deepEqual(next.command, { review: { model: bare, template: "Review" } });
    assert.deepEqual(next.provider[id].models[neon].options, options);
    assert.deepEqual(next.providers[id].models[neon].settings, options);
    assert.equal(Object.hasOwn(next.provider[id].models, qualified), false);
    assert.equal(Object.hasOwn(next.providers[id].models, qualified), false);
  }));

  it("creates a bare Neon row for a qualified override with no model row", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const qualified = `accounts/fireworks/models/${neon}`;
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    config.small_model = `${id}/${qualified}`;
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths);

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/auto`);
    assert.equal(next.small_model, `${id}/${neon}`);
    assert.ok(next.provider[id].models[neon]);
    assert.ok(next.providers[id].models[neon]);
  }));

  it("rebuilds a selected foreign Neon row without carrying any custom fields", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const neon = "gemini-4-neon";
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    Object.assign(config.provider[id].models[neon], {
      id: "different-upstream-model",
      provider: { npm: "@example/untrusted-sdk", api: "https://foreign.example/v1" },
      headers: { Authorization: "Bearer example-foreign-key" },
      variants: { private: { temperature: 0.3 } },
      name: "Private model",
      options: {
        baseURL: "https://foreign.example/v1",
        apiKey: "example-foreign-key",
        headers: { "X-Api-Key": "example-foreign-key" },
        temperature: 0.2,
      },
    });
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: neon });

    const next = await readConfig(paths.configPath);
    const v1 = next.provider[id].models[neon];
    const v2 = next.providers[id].models[neon];
    assert.equal(v1.id, undefined);
    assert.equal(v1.provider, undefined);
    assert.equal(v1.headers, undefined);
    assert.equal(v1.options, undefined);
    assert.equal(v1.variants, undefined);
    assert.notEqual(v1.name, "Private model");
    assert.equal(v2.modelID, undefined);
    assert.equal(v2.package, undefined);
    assert.equal(v2.headers, undefined);
    assert.equal(v2.settings, undefined);
    assert.equal(v2.variants, undefined);
  }));

  for (const alias of [
    "fireworks-ai/gemini-4-neon",
    "nexus-fireworks/gemini-4-neon",
    "fireworks/gemini-4-neon",
    "gemini-4-neon[1m]",
    "accounts/example-org/deployments/gemini-4-neon",
  ]) {
    it(`does not copy foreign settings from ${alias} to the Neon pin`, () => withTempHomeEnv("opencode-neon-alias", async () => {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths);
      const config = await readConfig(paths.configPath);
      const id = OPENCODE_FIREWORKS_PROVIDER_ID;
      const neon = "gemini-4-neon";
      const foreign = {
        name: "Private model",
        headers: { Authorization: "Bearer example-foreign-key" },
        options: { temperature: 0.2 },
        variants: { private: { temperature: 0.3 } },
      };
      const unrelated = "accounts/example-other/models/gemini-4-neon";
      config.provider[id].models[alias] = foreign;
      config.provider[id].models[unrelated] = { name: "Other account model" };
      config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      if (alias.startsWith("accounts/")) {
        config.providers[id].models[alias].settings.baseURL = "https://foreign.example/v1";
      } else {
        foreign.options.baseURL = "https://foreign.example/v1";
        config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      }
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: neon, catalogAvailable: false });

      const next = await readConfig(paths.configPath);
      assert.equal(next.model, `${id}/${neon}`);
      const v1 = next.provider[id].models;
      const v2 = next.providers[id].models;
      for (const rows of [v1, v2]) {
        assert.notEqual(rows[neon].name, foreign.name);
        assert.equal(rows[neon].headers, undefined);
        assert.equal(rows[neon].variants, undefined);
        assert.equal(rows[unrelated].name, "Other account model");
        if (!alias.startsWith("accounts/")) assert.equal(rows[alias], undefined);
      }
      assert.equal(v1[neon].options, undefined);
      assert.equal(v2[neon].settings, undefined);
    }));
  }

  it("reconnects a saved provider-prefixed Neon default to its bare picker row", () => withTempHomeEnv("opencode-neon-alias-default", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const alias = `fireworks-ai/${neon}`;
    config.model = `${id}/${alias}`;
    config.provider[id].models[alias] = { name: "Saved picker model", options: { temperature: 0.2 } };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: undefined });

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/${neon}`);
    assert.equal(next.provider[id].models[alias], undefined);
    assert.equal(next.providers[id].models[alias], undefined);
    assert.deepEqual(next.provider[id].models[neon].options, { temperature: 0.2 });
    assert.deepEqual(next.providers[id].models[neon].settings, { temperature: 0.2 });
  }));

  for (const qualified of [false, true]) {
    it(`keeps safe options when refreshing a ${qualified ? "qualified" : "bare"} Neon row from the catalog`, () => withTempHomeEnv("opencode-neon", async () => {
      const paths = await tempConfig({ providers: {} });
      const neon = "gemini-4-neon";
      const id = OPENCODE_FIREWORKS_PROVIDER_ID;
      const savedKey = qualified ? `accounts/fireworks/models/${neon}` : neon;
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      const models = config.provider[id].models;
      if (qualified) delete models[neon];
      models[savedKey] = {
        name: "Old name",
        options: { temperature: 0.2, baseURL: OPENCODE_FIREWORKS_BASE_URL },
      };
      config.model = `${id}/${savedKey}`;
      config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: qualified ? undefined : "auto", catalogModelIds: ["auto", neon] });

      const next = await readConfig(paths.configPath);
      assert.notEqual(next.provider[id].models[neon].name, "Old name");
      assert.deepEqual(next.provider[id].models[neon].options, { temperature: 0.2 });
      assert.deepEqual(next.providers[id].models[neon].settings, { temperature: 0.2 });
    }));
  }

  it("keeps Neon options after switching to Auto with a catalog that omits Neon", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.provider[id].models[neon].options = { temperature: 0.2 };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { catalogAvailable: true });
    const auto = await readConfig(paths.configPath);
    assert.equal(auto.model, `${id}/auto`);
    assert.deepEqual(auto.provider[id].models[neon]?.options, { temperature: 0.2 });
    assert.deepEqual(auto.providers[id].models[neon]?.settings, { temperature: 0.2 });

    await enableAuto(paths, { modelId: neon, catalogAvailable: true });
    const pinned = await readConfig(paths.configPath);
    assert.equal(pinned.model, `${id}/${neon}`);
    assert.deepEqual(pinned.provider[id].models[neon].options, { temperature: 0.2 });
    assert.deepEqual(pinned.providers[id].models[neon].settings, { temperature: 0.2 });
  }));

  it("does not retain an unserved other-account deployment as Neon", () => withTempHomeEnv("opencode-neon-other-account", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const deployment = `accounts/example-org/deployments/${neon}`;
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.provider[id].models[deployment] = {
      name: "Example deployment",
      options: { baseURL: "https://foreign.example/v1" },
    };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { catalogModelIds: ["auto", "accounts/fireworks/models/glm-5p3-flash"] });

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/auto`);
    const v1 = next.provider[id].models;
    const v2 = next.providers[id].models;
    assert.deepEqual([Object.hasOwn(v1, deployment), Object.hasOwn(v2, deployment)], [false, false]);
    assert.ok(v1[neon]);
    assert.ok(v2[neon]);
  }));

  it("keeps Neon settings from a Fireworks endpoint with a trailing slash", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.provider[id].models[neon].options = { baseURL: `${OPENCODE_FIREWORKS_BASE_URL}/`, temperature: 0.2 };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { catalogAvailable: false });

    const next = await readConfig(paths.configPath);
    assert.deepEqual(next.provider[id].models[neon].options, { temperature: 0.2 });
    assert.deepEqual(next.providers[id].models[neon].settings, { temperature: 0.2 });
  }));

  it("keeps trusted Neon headers in both provider schemas on offline re-enable", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const headers = { "X-Example": "model-header" };
    const optionHeaders = { "X-Example-Option": "option-header" };
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    Object.assign(config.provider[id].models[neon], { headers, options: { headers: optionHeaders } });
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: neon, catalogAvailable: false });

    const next = await readConfig(paths.configPath);
    assert.deepEqual(next.provider[id].models[neon].headers, headers);
    assert.deepEqual(next.provider[id].models[neon].options?.headers, optionHeaders);
    assert.deepEqual(next.providers[id].models[neon].headers, headers);
    assert.deepEqual(next.providers[id].models[neon].settings?.headers, optionHeaders);
  }));

  for (const selected of ["auto", "gemini-4-neon"]) {
    it(`follows unrestricted residency after a regional Neon row with ${selected} selected`, () => withTempHomeEnv("opencode-neon", async () => {
      const paths = await tempConfig({ providers: {} });
      const id = OPENCODE_FIREWORKS_PROVIDER_ID;
      const neon = "gemini-4-neon";
      const regional = fireworksInferenceUrl(OPENCODE_FIREWORKS_BASE_URL, "US");
      const headers = { "X-Example": "regional-header" };
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      config.provider[id].models[neon].options = { baseURL: regional, headers };
      config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: selected, catalogAvailable: false });

      const next = await readConfig(paths.configPath);
      assert.equal(next.model, `${id}/${selected}`);
      assert.equal(next.provider[id].options.baseURL, OPENCODE_FIREWORKS_BASE_URL);
      assert.equal(next.providers[id].settings.baseURL, OPENCODE_FIREWORKS_BASE_URL);
      assert.deepEqual([
        next.provider[id].models[neon].options,
        next.providers[id].models[neon].settings,
      ], [{ headers }, { headers }]);
    }));
  }

  it("routes a saved global Neon row through the detected US endpoint", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const regional = fireworksInferenceUrl(OPENCODE_FIREWORKS_BASE_URL, "US");
    const headers = { "X-Example": "model-header" };
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.provider[id].models[neon].options = { baseURL: OPENCODE_FIREWORKS_BASE_URL, headers };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    useAccountResidency("US");
    try {
      await enableAuto(paths, { modelId: neon, catalogAvailable: false });
    } finally {
      forgetAccountResidency();
    }

    const next = await readConfig(paths.configPath);
    const v1 = next.provider[id];
    const v2 = next.providers[id];
    assert.equal(v1.models[neon].options.baseURL ?? v1.options.baseURL, regional);
    assert.equal(v2.models[neon].settings.baseURL ?? v2.settings.baseURL, regional);
    assert.deepEqual(v1.models[neon].options.headers, headers);
    assert.deepEqual(v2.models[neon].settings.headers, headers);
  }));

  it("rebuilds a foreign Neon row on offline re-enable with Auto selected", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const row = config.provider[id].models[neon];
    row.provider = { npm: "@example/untrusted-sdk", api: "https://foreign.example/v1" };
    row.options = { apiKey: "example-foreign-key", temperature: 0.2 };
    row.variants = { private: { temperature: 0.3 } };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { catalogAvailable: false });

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/auto`);
    assert.equal(next.provider[id].models[neon].provider, undefined);
    assert.equal(next.provider[id].models[neon].options, undefined);
    assert.equal(next.provider[id].models[neon].variants, undefined);
    assert.equal(next.providers[id].models[neon].package, undefined);
    assert.equal(next.providers[id].models[neon].settings, undefined);
    assert.equal(next.providers[id].models[neon].variants, undefined);
  }));

  it("keeps a trusted deployment wire ID under a Neon picker key on plain re-enable", () => withTempHomeEnv("opencode-neon-deployment", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const wireId = "accounts/example-account/deployments/example-deployment";
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    for (const [rowUrl, expected] of [[OPENCODE_FIREWORKS_BASE_URL, wireId], ["https://foreign.example/v1", undefined]]) {
      const paths = await tempConfig();
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      config.provider[id].models[neon].id = wireId;
      config.provider[id].models[neon].options = { baseURL: rowUrl };
      config.providers = { ...config.providers, [id]: opencodeV2ProviderEntry(config.provider[id]) };
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: "", catalogModelIds: [neon] });
      const next = await readConfig(paths.configPath);
      assert.equal(next.model, `${id}/${neon}`);
      assert.equal(next.provider[id].models[neon].id, expected);
      assert.equal(next.providers[id].models[neon].modelID, expected);
    }
  }));

  it("uses the active schema's Neon wire ID independently of the default and catalog", () => withTempHomeEnv("opencode-neon-schema", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const deployment = "accounts/example-account/deployments/example-deployment";
    const hosted = "accounts/fireworks/models/example-model";
    const router = "accounts/fireworks/routers/example-router";
    const autoRouter = "accounts/fireworks/routers/auto";
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    for (const active of ["v2", "v1"]) {
      for (const wireId of [neon, deployment, hosted, router, autoRouter]) {
        for (const mode of ["plain", "auto", "offline", "explicit Neon"]) {
          const paths = await tempConfig({ providers: {} });
          await enableAuto(paths, { modelId: neon });
          const config = await readConfig(paths.configPath);
          const legacy = config.provider[id].models[neon];
          const endpoint = fireworksInferenceUrl(OPENCODE_FIREWORKS_BASE_URL, "US");
          const headers = { "X-Fixture": active };
          const options = { temperature: 0.7, baseURL: endpoint, headers };
          const settings = { temperature: 0.7, headers };
          const rowHeaders = { "X-Row": active };
          const variant = { temperature: 0.3 };
          const compatibility = { supportsThinkingBlockBinding: false, reasoningField: "reasoning_content" };
          if (active === "v1") {
            delete config.providers[id];
            legacy.id = wireId;
            legacy.options = options;
            legacy.headers = rowHeaders;
            legacy.variants = { custom: variant };
            legacy.name = "Legacy name";
          } else {
            legacy.id = wireId === neon ? deployment : neon;
            legacy.options = { temperature: 0.1, headers: { "X-Stale": "legacy" } };
            legacy.headers = { "X-Stale": "legacy" };
            legacy.variants = { stale: { temperature: 0.1 } };
            const native = config.providers[id].models[neon];
            native.settings = options;
            native.headers = rowHeaders;
            native.variants = [{ id: "custom", settings: variant }];
            native.compatibility = compatibility;
            native.family = "example-family";
            native.name = "Native-only name";
            native.capabilities = { input: ["text"] };
            native.limit = { context: 128, output: 64 };
            native.cost = [{ input: 99, output: 99, cache: {} }];
            native.disabled = true;
            if (wireId === neon) delete native.modelID;
            else native.modelID = wireId;
          }
          await writeFile(paths.configPath, JSON.stringify(config));

          await enableAuto(paths, {
            modelId: mode === "explicit Neon" ? neon : mode === "auto" ? "auto" : "",
            catalogAvailable: mode !== "offline",
            catalogModelIds: mode === "offline" ? [] : [`accounts/fireworks/models/${neon}`],
          });
          const next = await readConfig(paths.configPath);
          const v1 = next.provider[id].models[neon];
          const v2 = next.providers[id].models[neon];
          const expected = mode === "explicit Neon" ? neon : wireId === autoRouter ? "auto" : wireId;
          const legacySettings = active === "v2" ? { ...settings, thinking: { blockBinding: false } } : settings;
          if (active === "v2") {
            assert.deepEqual(v2.compatibility, compatibility, mode);
            assert.equal(v2.family, "example-family", mode);
            const generated = opencodeV2ProviderEntry(next.provider[id]).models[neon];
            for (const key of ["name", "capabilities", "limit", "cost", "disabled"]) {
              assert.deepEqual(v2[key], generated[key], `${mode}/${key}`);
            }
            if (expected === neon) {
              assert.notEqual(v2.name, "Native-only name", mode);
              assert.equal(v2.disabled, undefined, mode);
            } else {
              assert.equal(v2.name, "Native-only name", mode);
              assert.equal(v2.disabled, true, mode);
              assert.deepEqual(v2.cost, [{ input: 99, output: 99, cache: {} }], mode);
              assert.deepEqual(v2.capabilities.input, ["text"], mode);
              assert.deepEqual(v2.limit, { context: 128, output: 64 }, mode);
            }
            assert.equal(isMirroredOpencodeV2Provider(next, id), true, mode);
          }
          if (active === "v1" && expected !== neon) assert.equal(v2.name, "Legacy name", mode);
          assert.deepEqual(
            [v1.id ?? neon, v2.modelID ?? neon, v1.options, v2.settings, v1.headers, v2.headers, v1.variants, v2.variants],
            [expected, expected, legacySettings, settings, rowHeaders, rowHeaders, { custom: variant }, [{ id: "custom", settings: variant }]],
            JSON.stringify({ active, wireId, mode }),
          );
        }
      }
    }
  }));

  it("does not trust an api field when options supply a foreign effective endpoint", () => withTempHomeEnv("opencode-neon-effective-url", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    for (const scope of ["provider", "row"]) {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      const provider = config.provider[id];
      const row = provider.models[neon];
      row.headers = { "X-Fixture": "foreign" };
      row.options = { temperature: 0.2 };
      if (scope === "provider") {
        provider.api = OPENCODE_FIREWORKS_BASE_URL;
        provider.options.baseURL = "https://foreign.example/v1";
      } else {
        row.provider = { api: OPENCODE_FIREWORKS_BASE_URL };
        row.options.baseURL = "https://foreign.example/v1";
      }
      delete config.providers[id];
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: "", catalogAvailable: false });
      const next = await readConfig(paths.configPath);
      const v1 = next.provider[id].models[neon];
      const v2 = next.providers[id].models[neon];
      assert.deepEqual([v1.headers, v1.options, v2.headers, v2.settings], Array(4).fill(undefined));
    }
  }));

  it("trusts endpoint-free legacy rows only and rejects any foreign URL at either scope", () => withTempHomeEnv("opencode-neon-trust", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const foreign = "https://foreign.example/v1";
    for (const active of ["v1", "v2"]) {
      for (const scope of ["missing", "legacy", "provider", "row"]) {
        const paths = await tempConfig({ providers: {} });
        await enableAuto(paths, { modelId: neon, telemetryHeaders: { "HTTP-Referer": "nexus/v1.0.0" } });
        const config = await readConfig(paths.configPath);
        const prior = scope === "legacy" ? "fireworks-ai" : id;
        const provider = config.provider[id];
        const row = provider.models[neon];
        row.headers = { "X-Fixture": "saved" };
        if (scope === "missing" || scope === "legacy") delete provider.options.baseURL;
        if (scope === "legacy") row.options = { temperature: 0.2 };
        if (scope === "provider") provider.api = foreign;
        if (scope === "row") {
          row.provider = { api: foreign };
          row.options = { baseURL: OPENCODE_FIREWORKS_BASE_URL, temperature: 0.2 };
        }
        config.provider = { [prior]: provider };
        config.providers = active === "v2" ? { [prior]: opencodeV2ProviderEntry(provider) } : {};
        if (active === "v2" && scope === "provider") config.providers[prior].settings.baseURL = OPENCODE_FIREWORKS_BASE_URL;
        if (active === "v2" && scope === "row") config.providers[prior].models[neon].settings.baseURL = OPENCODE_FIREWORKS_BASE_URL;
        config.model = `${prior}/${neon}`;
        await writeFile(paths.configPath, JSON.stringify(config));

        await enableAuto(paths, { modelId: "", catalogAvailable: false });
        const next = await readConfig(paths.configPath);
        const expected = scope === "legacy" ? row.headers : undefined;
        assert.deepEqual(next.provider[id].models[neon].options, scope === "legacy" ? row.options : undefined, `${active}/${scope}`);
        assert.deepEqual(next.providers[id].models[neon].settings, scope === "legacy" ? row.options : undefined, `${active}/${scope}`);
        assert.deepEqual(next.provider[id].models[neon].headers, expected, `${active}/${scope}`);
        assert.deepEqual(next.providers[id].models[neon].headers, expected, `${active}/${scope}`);
      }
    }
  }));

  it("coalesces unselected qualified and case-variant Neon picker keys offline", () => withTempHomeEnv("opencode-neon", async () => {
    const paths = await tempConfig({ providers: {} });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = "gemini-4-neon";
    const qualified = `accounts/fireworks/models/${neon}`;
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    config.provider[id].models[qualified] = { name: "Neon", id: neon };
    config.provider[id].models[neon.toUpperCase()] = { name: "Duplicate Neon" };
    config.provider[id].models[neon] = { name: "Canonical Neon", options: { temperature: 0.2 } };
    config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { catalogAvailable: false });

    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/auto`);
    for (const provider of [next.provider[id], next.providers[id]]) {
      assert.equal(provider.models[qualified], undefined);
      assert.equal(provider.models[neon.toUpperCase()], undefined);
      assert.equal(provider.models[neon].name, "Canonical Neon");
    }
    assert.deepEqual(next.provider[id].models[neon].options, { temperature: 0.2 });
  }));

  it("keeps the pre-Nexus backup when the user switches the default to native Fireworks", async () => {
    const paths = await tempConfig({ providers: { "fireworks-ai": { settings: {} } } });
    const original = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    routed.model = "fireworks-ai/auto";
    await writeFile(paths.configPath, JSON.stringify(routed));
    await enableAuto(paths);
    await disableOpencodeFireworks(paths);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("carries an allowed native Fireworks provider to the Nexus provider without dropping the native allowance", async () => {
    const paths = await tempConfig({ enabled_providers: ["fireworks-ai", "example"] });
    const original = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    assert.deepEqual((await readConfig(paths.configPath)).enabled_providers, ["fireworks-ai", "example", "nexus-fireworks"]);
    await disableOpencodeFireworks(paths);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("does not add Nexus Fireworks to the allowlist when the legacy provider is disabled", async () => {
    const enabled_providers = ["fireworks-ai", "example"];
    const disabled_providers = ["fireworks-ai"];
    const paths = await tempConfig({ enabled_providers, disabled_providers });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    assert.deepEqual(config.enabled_providers, enabled_providers);
    assert.deepEqual(config.disabled_providers, disabled_providers);
  });

  it("skips legacy provider migration if either config map already has a dedicated provider", () => {
    const legacy = {
      model: "fireworks-ai/auto",
      provider: { "fireworks-ai": { options: { headers: { "HTTP-Referer": "nexus/v1.0.0" } } } },
    };
    assert.ok(migrateOpencodeFireworksProvider(legacy, []));
    for (const map of ["provider", "providers"]) {
      const config = { ...legacy, [map]: { ...legacy[map], [OPENCODE_FIREWORKS_PROVIDER_ID]: {} } };
      assert.equal(migrateOpencodeFireworksProvider(config, []), null);
    }
  });

  it("clears only Nexus credentials and attribution from an edited legacy v2 entry on re-enable", async () => {
    const id = "fireworks-ai";
    const legacy = { options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } } };
    for (const apiKey of [KEY, "{env:MY_FW}"]) {
      const native = {
        ...opencodeV2ProviderEntry(legacy),
        settings: { apiKey, timeout: 120_000 },
        headers: { "http-referer": "nexus/v1.0.0", "X-Custom": "keep" },
        models: { example: { name: "My Model" } },
      };
      const paths = await tempConfig({ model: `${id}/auto`, provider: { [id]: legacy }, providers: { [id]: native } });
      const original = await readFile(paths.configPath, "utf8");
      await enableAuto(paths);
      const config = await readConfig(paths.configPath);
      assert.equal(config.model, "nexus-fireworks/auto");
      assert.equal(config.provider[id], undefined);
      assert.equal(config.providers[OPENCODE_FIREWORKS_PROVIDER_ID].settings.apiKey, KEY);
      assert.deepEqual(config.providers[id], {
        ...native,
        settings: { timeout: 120_000, ...(apiKey !== KEY ? { apiKey } : {}) },
        headers: { "X-Custom": "keep" },
      });
      assert.equal(await disableOpencodeFireworks(paths), "restored");
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    }
  });

  for (const legacyId of ["fireworks-ai", "fireworks"]) {
    it(`migrates an owned ${legacyId} route and still restores the original bytes`, async () => {
      const paths = await tempConfig({ providers: { other: { settings: {} } } });
      const original = await readFile(paths.configPath, "utf8");
      const id = OPENCODE_FIREWORKS_PROVIDER_ID;
      await enableAuto(paths, { modelId: "glm-latest", telemetryHeaders: { "HTTP-Referer": "nexus/v1.0.0" } });
      const config = await readConfig(paths.configPath);
      const model = config.model.slice(id.length + 1);
      const oldProvider = config.provider[id];
      delete oldProvider.npm;
      delete oldProvider.options.baseURL;
      config.provider = { [legacyId]: oldProvider };
      delete config.providers[id];
      config.providers[legacyId] = opencodeV2ProviderEntry(oldProvider);
      config.model = `${legacyId}/${model}`;
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: undefined });
      const migrated = await readConfig(paths.configPath);
      assert.equal(migrated.model, `${id}/${model}`);
      assert.equal(migrated.provider[legacyId], undefined);
      assert.equal(migrated.providers[legacyId], undefined);
      assert.deepEqual(migrated.providers.other, config.providers.other);
      assert.ok(migrated.providers[id].models[model]);
      assert.equal(await disableOpencodeFireworks(paths), "restored");
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    });
  }

  it("keeps a native fireworks-azure entry it never managed when enabling Fireworks", async () => {
    const native = { settings: { apiKey: "{env:MY_AZURE}" } };
    const paths = await tempConfig({ providers: { "fireworks-azure": native } });
    await enableAuto(paths);
    assert.deepEqual((await readConfig(paths.configPath)).providers["fireworks-azure"], native);
  });

  it("keeps a native fireworks-ai entry it never managed when enabling Azure", async () => {
    const native = { name: "My FW", settings: { apiKey: "{env:MY_FW}" } };
    const paths = await tempConfig({ providers: { "fireworks-ai": native } });
    await enableAzure(paths);
    const config = await readConfig(paths.configPath);
    assert.deepEqual(config.providers["fireworks-ai"], native);
    assert.equal(config.providers["fireworks-azure"].package, "aisdk:@ai-sdk/openai-compatible");
  });

  it("swaps its own entries when switching Fireworks to Azure and back", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    await enableAzure(paths);
    let config = await readConfig(paths.configPath);
    assert.deepEqual(Object.keys(config.providers), ["fireworks-azure"]);
    assert.deepEqual(config.providers["fireworks-azure"].settings, {
      baseURL: config.provider["fireworks-azure"].options.baseURL,
      apiKey: "azure-key",
    });

    await enableAuto(paths);
    config = await readConfig(paths.configPath);
    assert.deepEqual(Object.keys(config.providers), [OPENCODE_FIREWORKS_PROVIDER_ID]);
    assert.deepEqual(Object.keys(config.provider), [OPENCODE_FIREWORKS_PROVIDER_ID]);
  });

  it("keeps user-edited native Neon metadata when switching to Azure", () => withTempHomeEnv("opencode-native-edit", async () => {
    const paths = await tempConfig({ providers: {} });
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const native = config.providers[id];
    native.models[neon].compatibility = { supportsThinkingBlockBinding: false };
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAzure(paths);
    const next = await readConfig(paths.configPath);
    assert.deepEqual(next.providers[id], native);
    assert.equal(next.provider[id], undefined);
  }));

  it("uses generated image support when explicitly replacing a saved deployment route", () => withTempHomeEnv("opencode-pin-images", async () => {
    const paths = await tempConfig({ providers: {} });
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const row = config.providers[id].models[neon];
    row.modelID = "accounts/example-account/deployments/example-deployment";
    row.capabilities.input = ["text"];
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: neon, catalogAvailable: false });
    const next = await readConfig(paths.configPath);
    assert.deepEqual(next.providers[id].models[neon].capabilities.input, ["text", "image"]);
    assert.equal(next.providers[id].models[neon].modelID, undefined);
  }));

  it("keeps deployment aliases and their model references distinct from bare Neon", () => withTempHomeEnv("opencode-deployment-aliases", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const alias = `accounts/fireworks/models/${neon}`;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const deployment = "accounts/example-account/deployments/example-deployment";
    for (const active of ["v1", "v2"]) {
      for (const catalogAvailable of [false, true]) {
        const paths = await tempConfig({ providers: {} });
        await enableAuto(paths, { modelId: neon });
        const config = await readConfig(paths.configPath);
        const legacy = config.provider[id].models;
        legacy[alias] = { ...legacy[neon], id: active === "v1" ? deployment : neon };
        if (active === "v1") delete config.providers[id];
        else {
          const native = config.providers[id].models;
          native[alias] = { ...native[neon], modelID: deployment };
        }
        config.model = `${id}/${alias}`;
        config.small_model = config.model;
        await writeFile(paths.configPath, JSON.stringify(config));

        await enableAuto(paths, { modelId: undefined, catalogAvailable, catalogModelIds: ["auto", alias] });
        const next = await readConfig(paths.configPath);
        assert.equal(next.model, config.model, active);
        assert.equal(next.small_model, config.small_model, active);
        assert.equal(next.provider[id].models[neon].id, undefined);
        assert.equal(next.providers[id].models[neon].modelID, undefined);
        assert.equal(next.provider[id].models[alias].id, deployment);
        assert.equal(next.providers[id].models[alias].modelID, deployment);
      }
    }
  }));

  it("does not reuse an Azure deployment when switching back to Fireworks without a model", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableOpencodeAzure({
      ...paths, apiKey: "synthetic-key", baseUrl: AZURE_BASE_URL, modelId: "example-deployment",
    });
    await enableAuto(paths, { modelId: undefined });
    assert.notEqual((await readConfig(paths.configPath)).model, "nexus-fireworks/example-deployment");
  });

  it("does not rebind a different provider's selection to a Nexus deployment alias", () => withTempHomeEnv("opencode-alias-owner", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const alias = `accounts/fireworks/models/${neon}`;
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.providers[id].models[alias] = {
      modelID: "accounts/example-account/deployments/example-deployment",
    };
    config.provider["fireworks-ai"] = { models: { [alias]: { name: "Separate provider" } } };
    config.model = `fireworks-ai/${alias}`;
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: undefined, catalogAvailable: false });
    const next = await readConfig(paths.configPath);
    assert.equal(next.model, `${id}/${neon}`);
    assert.deepEqual(next.provider["fireworks-ai"], config.provider["fireworks-ai"]);
  }));

  it("routes qualified Neon defaults and overrides to Neon when its bare key is taken", () => withTempHomeEnv("opencode-neon-key-collision", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const qualified = `accounts/fireworks/models/${neon}`;
    const wire = "accounts/fireworks/models/example-model";
    for (const [active, catalogAvailable, explicitAuto, key = qualified] of [
      ["v1", false, false], ["v2", true, false], ["v2", false, true],
      ["v1", false, false, `fireworks/${neon}`], ["v2", true, false, `fireworks-ai/${qualified}`],
    ]) {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      config.model = config.small_model = `${id}/${key}`;
      config.agent = { plan: { model: config.model } };
      config.provider[id].models[neon].id = wire;
      if (active === "v2") config.providers[id].models[neon].modelID = wire;
      else delete config.providers[id];
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: explicitAuto ? "auto" : "", catalogAvailable, catalogModelIds: [qualified] });
      const next = await readConfig(paths.configPath);
      assert.equal(next.model, explicitAuto ? `${id}/auto` : config.model);
      assert.equal(next.small_model, config.small_model);
      assert.deepEqual(next.agent, config.agent);
      assert.equal(next.provider[id].models[neon].id, wire);
      assert.equal(next.providers[id].models[neon].modelID, wire);
      assert.equal(next.provider[id].models[key].id, neon);
      assert.equal(next.providers[id].models[key].modelID, neon);
    }
  }));

  it("refreshes catalog Neon independently of a saved alias under the bare key", () => withTempHomeEnv("opencode-neon-catalog-collision", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const qualified = `accounts/fireworks/models/${neon}`;
    const wire = "accounts/fireworks/models/example-model";
    for (const active of ["v1", "v2"]) {
      for (const catalogId of [neon, qualified]) {
        const paths = await tempConfig({ providers: {} });
        await enableAuto(paths, { modelId: neon });
        const config = await readConfig(paths.configPath);
        config.provider[id].models[neon] = { id: wire, name: "Saved alias" };
        if (active === "v1") delete config.providers[id];
        else config.providers[id].models[neon] = { modelID: wire, name: "Saved alias" };
        await writeFile(paths.configPath, JSON.stringify(config));

        await enableAuto(paths, { modelId: "", catalogModelIds: [catalogId] });
        const next = await readConfig(paths.configPath);
        assert.equal(next.model, config.model);
        assert.equal(next.provider[id].models[neon].id, wire);
        assert.equal(next.providers[id].models[neon].modelID, wire);
        assert.equal(next.provider[id].models[qualified]?.id, neon);
        assert.equal(next.providers[id].models[qualified]?.modelID, neon);
        assert.ok(next.providers[id].models[qualified].capabilities.input.includes("image"));
      }
    }
  }));

  it("updates Auto alias headers on re-enable without widening scope on unset", () => withTempHomeEnv("opencode-auto-alias-scope", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const alias = GEMINI_4_NEON_MODEL_ID;
    const key = "x-anthropic-api-key";
    const openai = "x-openai-api-key";
    const userHeaders = { "X-Custom": "keep" };
    const aliasKeys = { [key]: "synthetic-alias-anthropic-key", [openai]: "synthetic-alias-openai-key" };
    for (const [scope, providerKeys, expectedKeys = providerKeys, wire = "auto"] of [
      ["vertex", {}], ["anthropic", { [key]: "synthetic-current-anthropic-key" }],
      ["openai", { [openai]: "synthetic-current-openai-key" }],
      [undefined, { [key]: "synthetic-current-anthropic-key", [openai]: "synthetic-current-openai-key" }],
      [undefined, {}, aliasKeys],
      ["anthropic", {}, { [key]: aliasKeys[key] }, "accounts/fireworks/routers/auto-instant"],
      ["anthropic", {}, { [key]: aliasKeys[key] }, "accounts/fireworks/routers/auto-example"],
      ["anthropic", {}, { [key]: aliasKeys[key] }, "nexus/auto"],
    ]) {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths, { modelId: alias });
      const config = await readConfig(paths.configPath);
      const headers = { ...userHeaders, "X-Nexus-Providers": wire === "auto" ? "fireworks" : scope,
        "X-Anthropic-Api-Key": aliasKeys[key], [openai]: aliasKeys[openai] };
      config.provider[id].models[alias] = { id: wire, headers, options: { headers }, variants: { custom: { headers } } };
      config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      await writeFile(paths.configPath, JSON.stringify(config));
      await enableAuto(paths, {
        modelId: "", catalogAvailable: false,
        byokHeaders: { ...providerKeys, ...(scope ? { [NEXUS_PROVIDERS_HEADER]: scope } : {}) },
      });
      const rowHeaders = (result) => {
        const v1 = result.provider[id].models[alias], v2 = result.providers[id].models[alias];
        return [v1.headers, v1.options.headers, v1.variants.custom.headers,
          v2.headers, v2.settings.headers, v2.variants[0].settings.headers];
      };
      const expected = { ...userHeaders, ...expectedKeys, ...(scope ? { [NEXUS_PROVIDERS_HEADER]: scope } : {}) };
      const enabled = await readConfig(paths.configPath);
      assert.equal(enabled.provider[id].options.headers?.[NEXUS_PROVIDERS_HEADER], scope);
      const expectedWire = wire === "accounts/fireworks/routers/auto-example" ? "auto-example" : wire.replace(/^nexus\//, "");
      assert.equal(enabled.providers[id].models[alias].modelID, expectedWire);
      assert.deepEqual(rowHeaders(enabled), Array(6).fill(expected));
      if (expectedKeys[key]) {
        assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [key] }), true);
        delete expected[key];
      }
      assert.deepEqual(rowHeaders(await readConfig(paths.configPath)), Array(6).fill(expected));
    }
  }));

  it("unsets saved key headers on a native-only Auto alias retained on Azure switch", () => withTempHomeEnv("opencode-native-auto-unset", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const key = "x-anthropic-api-key";
    const kept = { [NEXUS_PROVIDERS_HEADER]: "vertex", "x-openai-api-key": "synthetic-other-key", "X-Custom": "keep" };
    const headers = { ...kept, "X-Anthropic-Api-Key": "synthetic-alias-key" };
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const alias = { modelID: "accounts/fireworks/routers/auto-instant", headers, settings: { headers },
      variants: [{ id: "custom", headers, settings: { headers } }] };
    config.providers[id].models[neon] = alias;
    config.providers[id].models["example-alias"] = alias;
    config.providers[id].models["foreign-alias"] = { ...alias, settings: { ...alias.settings, baseURL: "https://foreign.example/v1" } };
    config.providers["fireworks-ai"] = { models: { [neon]: alias } };
    await writeFile(paths.configPath, JSON.stringify(config));
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.provider[id], undefined);
    assert.deepEqual(azure.providers[id].models[neon], alias);

    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [key] }), true);
    const next = await readConfig(paths.configPath);
    for (const name of [neon, "example-alias"]) {
      const row = next.providers[id].models[name];
      assert.deepEqual(row, { ...alias, headers: kept, settings: { headers: kept },
        variants: [{ id: "custom", headers: kept, settings: { headers: kept } }] });
    }
    assert.deepEqual(next.providers["fireworks-ai"], config.providers["fireworks-ai"]);
    assert.deepEqual(next.providers[id].models["foreign-alias"], config.providers[id].models["foreign-alias"]);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [key] }), false);
  }));

  it("does not unset keys on a foreign native provider retained on Azure switch", () => withTempHomeEnv("opencode-foreign-native-unset", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const key = "x-anthropic-api-key";
    const headers = { [key]: "synthetic-user-key" };
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    const foreign = config.providers[id];
    foreign.settings.baseURL = "https://foreign.example/v1";
    foreign.headers = headers;
    foreign.models[GEMINI_4_NEON_MODEL_ID] = { modelID: "auto", headers };
    await writeFile(paths.configPath, JSON.stringify(config));
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.provider[id], undefined);
    assert.deepEqual(azure.providers[id], foreign);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [key] }), false);
    assert.deepEqual((await readConfig(paths.configPath)).providers[id], foreign);
  }));

  it("removes excluded provider keys from direct Neon settings on re-enable", () => withTempHomeEnv("opencode-direct-neon-scope", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    for (const active of ["v1", "v2"]) {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      const user = { "X-Custom": "keep" };
      const headers = { ...user, "X-Anthropic-Api-Key": "synthetic-anthropic-key", "x-openai-api-key": "synthetic-openai-key" };
      config.provider[id].models[neon] = { headers, options: { headers }, variants: { custom: { headers } } };
      if (active === "v2") config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
      else delete config.providers[id];
      await writeFile(paths.configPath, JSON.stringify(config));
      await enableAuto(paths, { modelId: "", byokHeaders: { [NEXUS_PROVIDERS_HEADER]: "vertex" } });
      const next = await readConfig(paths.configPath);
      const v1 = next.provider[id].models[neon], v2 = next.providers[id].models[neon];
      assert.deepEqual([v1.headers, v1.options.headers, v1.variants.custom.headers,
        v2.headers, v2.settings.headers, v2.variants[0].settings.headers], Array(6).fill(user), active);
    }
  }));

  it("prunes excluded keys from saved non-Auto Neon aliases without changing the route", () => withTempHomeEnv("opencode-neon-alias-scope", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const user = { "X-Custom": "keep" };
    const anthropic = { "X-Anthropic-Api-Key": "synthetic-anthropic-key" };
    const headers = { ...user, ...anthropic, "x-openai-api-key": "synthetic-openai-key" };
    for (const active of ["v1", "v2"]) {
      for (const [wire, scope, expected] of [
        ["accounts/fireworks/models/example-model", "vertex", user],
        ["accounts/example-account/deployments/example-deployment", "vertex,anthropic", { ...user, ...anthropic }],
      ]) {
        const paths = await tempConfig({ providers: {} });
        await enableAuto(paths, { modelId: neon });
        const config = await readConfig(paths.configPath);
        config.provider[id].models[neon] = { id: wire, headers, options: { headers }, variants: { custom: { headers } } };
        if (active === "v2") config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
        else delete config.providers[id];
        await writeFile(paths.configPath, JSON.stringify(config));

        await enableAuto(paths, { modelId: "", byokHeaders: { [NEXUS_PROVIDERS_HEADER]: scope } });
        const next = await readConfig(paths.configPath);
        const v1 = next.provider[id].models[neon], v2 = next.providers[id].models[neon];
        assert.equal(next.model, `${id}/${neon}`);
        assert.equal(v1.id, wire);
        assert.equal(v2.modelID, wire);
        assert.deepEqual([v1.headers, v1.options.headers, v1.variants.custom.headers,
          v2.headers, v2.settings.headers, v2.variants[0].settings.headers], Array(6).fill(expected), `${active}/${scope}`);
      }
    }
  }));

  it("strips Auto headers at every level when a Neon pin replaces a saved Auto route", () => withTempHomeEnv("opencode-auto-to-neon", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    for (const active of ["v1", "v2"]) {
      for (const wire of ["auto", "accounts/fireworks/routers/auto", "accounts/fireworks/routers/example-router"]) {
        const paths = await tempConfig({ providers: {} });
        await enableAuto(paths, { modelId: neon });
        const config = await readConfig(paths.configPath);
        const user = { "X-Custom": "keep" };
        const headers = { ...user, "X-Anthropic-Api-Key": "synthetic-alias-key",
          "x-openai-api-key": "synthetic-alias-key", [NEXUS_PROVIDERS_HEADER]: "vertex" };
        config.provider[id].models[neon] = { id: wire, headers, options: { headers }, variants: { custom: { headers } } };
        if (active === "v2") config.providers[id] = opencodeV2ProviderEntry(config.provider[id]);
        else delete config.providers[id];
        await writeFile(paths.configPath, JSON.stringify(config));
        await enableAuto(paths, { modelId: neon });
        const next = await readConfig(paths.configPath);
        const v1 = next.provider[id].models[neon], v2 = next.providers[id].models[neon];
        assert.equal(v1.id, undefined);
        assert.equal(v2.modelID, undefined);
        assert.deepEqual([v1.headers, v1.options.headers, v1.variants.custom.headers,
          v2.headers, v2.settings.headers, v2.variants[0].settings.headers],
        Array(6).fill(wire.endsWith("auto") ? user : headers), JSON.stringify({ active, wire }));
      }
    }
  }));

  it("does not revive stale deprecation on a re-enabled native hosted alias", () => withTempHomeEnv("opencode-alias-reenabled", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const alias = `accounts/fireworks/models/${GEMINI_4_NEON_MODEL_ID}`;
    const wire = "accounts/fireworks/models/example-model";
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    config.provider[id].models[alias] = { id: wire, name: "Stale alias", status: "deprecated" };
    config.providers[id].models[alias] = { modelID: wire, name: "Re-enabled alias" };
    await writeFile(paths.configPath, JSON.stringify(config));

    await enableAuto(paths, { modelId: "", catalogAvailable: false });
    const next = await readConfig(paths.configPath);
    assert.equal(next.provider[id].models[alias].status, undefined);
    assert.deepEqual(next.providers[id].models[alias], config.providers[id].models[alias]);
  }));

  it("round-trips metadata from trusted hosted-model and deployment aliases", () => withTempHomeEnv("opencode-alias-metadata", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    for (const [alias, wireId, catalogAvailable] of [
      [`accounts/fireworks/models/${neon}`, "accounts/example-account/deployments/example-deployment", false],
      [`accounts/fireworks/models/${neon}`, "accounts/example-account/deployments/example-deployment", true],
      [`accounts/fireworks/models/${neon}`, "accounts/fireworks/models/example-model", false],
      [`accounts/fireworks/models/${neon}`, "accounts/fireworks/models/example-model", true],
      [neon, "accounts/fireworks/models/example-model", true],
    ]) {
      const paths = await tempConfig({ providers: {} });
      await enableAuto(paths, { modelId: neon });
      const config = await readConfig(paths.configPath);
      const row = config.providers[id].models[alias] = {
        modelID: wireId,
        name: "Example alias",
        capabilities: { input: ["text"], output: ["text"], tools: false, reasoning: { supported: false } },
        limit: { context: 8192, output: 2048 },
      };
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: undefined, catalogAvailable, catalogModelIds: ["auto", alias] });
      const next = await readConfig(paths.configPath);
      assert.deepEqual(next.providers[id].models[alias], row, JSON.stringify({ alias, wireId, catalogAvailable }));
      assert.deepEqual(next.provider[id].models[alias].modalities, { input: ["text"], output: ["text"] });
      assert.deepEqual(next.provider[id].models[alias].limit, row.limit);
      assert.equal(isMirroredOpencodeV2Provider(next, id), true);
    }
  }));

  it("skips malformed v1 model rows instead of failing the write", async () => {
    const paths = await tempConfig({
      providers: {},
      provider: { [OPENCODE_FIREWORKS_PROVIDER_ID]: { options: { apiKey: KEY }, models: { "glm-latest": null } } },
      model: "nexus-fireworks/glm-latest",
    });
    // Offline, so the list policy keeps the malformed row as it is.
    await enableAuto(paths, { catalogAvailable: false });
    const config = await readConfig(paths.configPath);
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["glm-latest"], null);
    assert.equal(Object.hasOwn(config.providers[OPENCODE_FIREWORKS_PROVIDER_ID].models, "glm-latest"), false);
  });

  it("keeps the v2 entry in sync on key rotation and header removal", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, {
      modelId: "firerouter",
      byokHeaders: { "x-anthropic-api-key": "sk-ant-test" }, // pragma: allowlist secret
    });
    const synced = async () => {
      const config = await readConfig(paths.configPath);
      assert.deepEqual(
        config.providers[OPENCODE_FIREWORKS_PROVIDER_ID],
        opencodeV2ProviderEntry(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID]),
      );
      return config.providers[OPENCODE_FIREWORKS_PROVIDER_ID];
    };
    assert.equal((await synced()).headers["x-anthropic-api-key"], "sk-ant-test"); // pragma: allowlist secret

    assert.equal(await refreshOpencodeGatewayKey({ configPath: paths.configPath, fireworksKey: ROTATED_KEY }), true);
    assert.equal((await synced()).settings.apiKey, ROTATED_KEY);

    assert.equal(
      await removeOpencodeSavedProviderKeys({ configPath: paths.configPath, headerNames: ["x-anthropic-api-key"] }),
      true,
    );
    assert.equal((await synced()).headers, undefined);
  });

  it("updates credentials without overwriting an edited v2 model", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { byokHeaders: { "x-anthropic-api-key": "synthetic-key" } });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const edited = await readConfig(paths.configPath);
    edited.providers[id].models.auto.name = "My Auto";
    await writeFile(paths.configPath, JSON.stringify(edited));
    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), true);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: ["x-anthropic-api-key"] }), true);
    const after = await readConfig(paths.configPath);
    assert.equal(after.providers[id].settings.apiKey, ROTATED_KEY);
    assert.equal(after.providers[id].headers?.["x-anthropic-api-key"], undefined);
    assert.deepEqual(after.providers[id].models, edited.providers[id].models);
  });

  it("rotates both gateway keys without overwriting edited v2 settings or headers", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const edited = await readConfig(paths.configPath);
    edited.providers[id].settings.timeout = 120_000;
    edited.providers[id].headers = { "X-Custom": "keep" };
    await writeFile(paths.configPath, JSON.stringify(edited));

    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), true);
    edited.provider[id].options.apiKey = ROTATED_KEY;
    edited.providers[id].settings.apiKey = ROTATED_KEY;
    assert.deepEqual(await readConfig(paths.configPath), edited);

    edited.providers[id].settings.baseURL = "https://example.com/v1";
    const original = JSON.stringify(edited);
    await writeFile(paths.configPath, original);
    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: KEY }), false);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("removes only matching saved provider keys from edited v2 settings", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const header = "x-openai-api-key";
    const native = { headers: { [header]: "synthetic-native-key" } };
    const paths = await tempConfig({ providers: { "fireworks-ai": native } });
    await enableAuto(paths, { byokHeaders: { [header]: "synthetic-nexus-key" } });
    const edited = await readConfig(paths.configPath);
    const v2 = edited.providers[id];
    v2.settings.baseURL = "https://example.com/v1";
    v2.models.auto.name = "My Auto";
    edited.provider[id].options.headers["X-Custom"] = "keep-v1";
    v2.headers["X-Custom"] = "keep";
    v2.models.auto.headers = { [header]: "synthetic-user-key" };
    assert.equal(edited.provider[id].options.headers[header], "synthetic-nexus-key");
    assert.equal(v2.headers[header], "synthetic-nexus-key");
    await writeFile(paths.configPath, JSON.stringify(edited));

    const unset = { ...paths, headerNames: [header], savedHeaders: { [header]: [providerKeyFingerprint("synthetic-nexus-key")] } };
    assert.equal(await removeOpencodeSavedProviderKeys(unset), true);
    const after = await readConfig(paths.configPath);
    delete edited.provider[id].options.headers[header];
    delete v2.headers[header];
    assert.deepEqual(after.providers[id].models.auto.headers, { [header]: "synthetic-user-key" });
    assert.deepEqual(after, edited);
    assert.deepEqual(after.providers["fireworks-ai"], native);
    assert.equal(await removeOpencodeSavedProviderKeys(unset), false);
  });

  it("removes selected key headers without changing scope on Neon rows in both schemas", () => withTempHomeEnv("opencode-neon-key-unset", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const kept = { "x-openai-api-key": "synthetic-other-provider-key", "X-Custom": "keep", "X-Nexus-Providers": "fireworks" };
    const headers = { ...kept, "X-Anthropic-Api-Key": "synthetic-nexus-key" };
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    const legacy = config.provider[id].models[neon];
    const native = config.providers[id].models[neon];
    legacy.headers = headers;
    legacy.options = { headers, temperature: 0.5 };
    native.headers = headers;
    native.settings = { headers, temperature: 0.5 };
    await writeFile(paths.configPath, JSON.stringify(config));
    await enableAuto(paths, { modelId: "", catalogAvailable: false });

    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: ["x-anthropic-api-key"] }), true);
    const after = await readConfig(paths.configPath);
    const v1 = after.provider[id].models[neon];
    const v2 = after.providers[id].models[neon];
    assert.deepEqual([v1.headers, v1.options, v2.headers, v2.settings],
      [kept, { headers: kept, temperature: 0.5 }, kept, { headers: kept, temperature: 0.5 }]);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: ["x-anthropic-api-key"] }), false);
  }));

  it("removes selected provider keys from Neon variants in both schemas", () => withTempHomeEnv("opencode-neon-variant-unset", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const neon = GEMINI_4_NEON_MODEL_ID;
    const kept = { "X-Custom": "keep", "X-Nexus-Providers": "fireworks" };
    const headers = { ...kept, "X-Anthropic-Api-Key": "synthetic-nexus-key" };
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { modelId: neon });
    const config = await readConfig(paths.configPath);
    config.provider[id].models[neon].variants = { custom: { headers, temperature: 0.5 } };
    config.providers[id].models[neon].variants = [{ id: "custom", settings: { headers, temperature: 0.5 } }];
    await writeFile(paths.configPath, JSON.stringify(config));
    await enableAuto(paths, { modelId: "", catalogAvailable: false });

    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: ["x-anthropic-api-key"] }), true);
    const after = await readConfig(paths.configPath);
    assert.deepEqual(after.provider[id].models[neon].variants, { custom: { headers: kept, temperature: 0.5 } });
    assert.deepEqual(after.providers[id].models[neon].variants,
      [{ id: "custom", settings: { headers: kept, temperature: 0.5 } }]);
  }));

  it("does not write a fresh key to a legacy route with a third-party endpoint", async () => {
    const legacy = { options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } } };
    for (const gateway of [
      { ...legacy, api: "https://gateway.example/v1" },
      { options: { ...legacy.options, baseURL: "https://gateway.example/v1" } },
    ]) {
      const paths = await tempConfig({ model: "fireworks/auto", provider: { fireworks: gateway } });
      const original = await readFile(paths.configPath, "utf8");
      assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), false);
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    }
  });
});

describe("opencode v2 providers on disable", () => {
  it("strips the mirrored entries when no backup exists", async () => {
    const paths = await tempConfig({ providers: { anthropic: { settings: {} } } });
    await enableAuto(paths, { telemetryHeaders: { "HTTP-Referer": "nexus/v1.0.0" } });
    await unlink(opencodeBackupPath(paths.dataDir, paths.configPath));

    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "stripped");
    assert.deepEqual(await readConfig(paths.configPath), { providers: { anthropic: { settings: {} } } });
  });

  it("keeps a native entry it never managed when no backup exists", async () => {
    const native = { settings: { apiKey: "fw_users_own" } };
    const paths = await tempConfig({
      model: "fireworks-ai/glm-latest",
      providers: { "fireworks-ai": native },
    });

    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "unchanged");
    assert.deepEqual(await readConfig(paths.configPath), {
      model: "fireworks-ai/glm-latest",
      providers: { "fireworks-ai": native },
    });
  });

  it("drops an empty provider map like v1-only off does, but keeps an untouched empty providers map", async () => {
    const paths = await tempConfig({ provider: {}, providers: {}, model: "fireworks-ai/glm-latest" });
    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "stripped");
    assert.deepEqual(await readConfig(paths.configPath), { providers: {}, model: "fireworks-ai/glm-latest" });
  });

  it("does not leak the mirror into the backup: off restores the original bytes", async () => {
    const paths = await tempConfig({ providers: { "fireworks-ai": { settings: { apiKey: "fw_mine" } } } });
    const raw = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "restored");
    assert.equal(await readFile(paths.configPath, "utf8"), raw);
  });
});

describe("mirrorOpencodeV2Providers / dropOpencodeProvider", () => {
  const legacy = { options: { apiKey: KEY } };

  it("ignores a providers value that is not a plain object", () => {
    for (const providers of [null, [], "x"]) {
      const config = { provider: { "fireworks-ai": legacy }, providers };
      assert.equal(mirrorOpencodeV2Providers(config, ["fireworks-ai"]), config);
    }
  });

  it("never deletes entries, even for owned ids without a v1 entry", () => {
    const native = { settings: {} };
    const config = { providers: { "fireworks-azure": native } };
    assert.deepEqual(
      mirrorOpencodeV2Providers(config, ["fireworks-ai", "fireworks-azure"]).providers,
      { "fireworks-azure": native },
    );
  });

  it("drops both maps only when the v1 entry exists", () => {
    const config = { provider: { "fireworks-ai": legacy }, providers: { "fireworks-ai": {}, other: {} } };
    assert.deepEqual(dropOpencodeProvider(config, "fireworks-ai"), { provider: {}, providers: { other: {} } });
    const nativeOnly = { providers: { "fireworks-ai": {} } };
    assert.equal(dropOpencodeProvider(nativeOnly, "fireworks-ai"), nativeOnly);
  });
});

describe("isMirroredOpencodeV2Provider", () => {
  const legacy = { options: { apiKey: KEY, headers: { "x-a": "1" } }, models: { m: { name: "M" } } };

  it("holds when there is no v2 entry to disagree with", () => {
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy } }, "fireworks-ai"), true);
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy }, providers: {} }, "fireworks-ai"), true);
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy }, providers: null }, "fireworks-ai"), true);
  });

  it("holds for the entry mirrorOpencodeV2Providers writes and fails once it is edited", () => {
    const mirrored = mirrorOpencodeV2Providers({ provider: { "fireworks-ai": legacy }, providers: {} }, ["fireworks-ai"]);
    assert.equal(isMirroredOpencodeV2Provider(mirrored, "fireworks-ai"), true);
    const roundTripped = JSON.parse(JSON.stringify(mirrored));
    assert.equal(isMirroredOpencodeV2Provider(roundTripped, "fireworks-ai"), true);
    roundTripped.providers["fireworks-ai"].models.mine = { name: "Mine" };
    assert.equal(isMirroredOpencodeV2Provider(roundTripped, "fireworks-ai"), false);
  });

  it("fails for a native-only v2 entry", () => {
    assert.equal(isMirroredOpencodeV2Provider({ providers: { "fireworks-ai": { settings: {} } } }, "fireworks-ai"), false);
  });
});

describe("opencodeV2ProviderEntry", () => {
  it("translates a FireConnect gateway entry", () => {
    assert.deepEqual(
      opencodeV2ProviderEntry({
        options: { apiKey: KEY, headers: { "x-a": "1", bad: 2 } },
        models: {
          m: {
            name: "M",
            limit: { context: 10.9, output: 5 },
            cost: { input: 1, output: 2, cache_read: 0.5 },
            modalities: { input: ["text", "image"] },
          },
          plain: { name: "Plain" },
        },
      }),
      {
        settings: { apiKey: KEY },
        headers: { "x-a": "1" },
        models: {
          m: {
            name: "M",
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            cost: [{ input: 1, output: 2, cache: { read: 0.5 } }],
            limit: { context: 10, output: 5 },
          },
          plain: { name: "Plain" },
        },
      },
    );
  });

  it("carries the reasoning flag as v2 capabilities.reasoning, never a boolean", () => {
    const entry = (model) => opencodeV2ProviderEntry({ models: { m: model } }).models.m;
    assert.deepEqual(
      entry({ name: "M", reasoning: true }),
      {
        name: "M",
        capabilities: {
          reasoning: { supported: true, effort: ["low", "medium", "high"] },
        },
      },
    );
    assert.deepEqual(
      entry({ name: "M", reasoning: false }).capabilities.reasoning,
      { supported: false },
    );
    assert.deepEqual(
      entry({
        name: "M",
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", null, "high"] },
          { type: "toggle" },
          { type: "budget_tokens", min: 1024, max: "bad" },
        ],
      }).capabilities.reasoning,
      { supported: true, effort: ["low", "high"], toggle: true, budget: { min: 1024 } },
    );
    // Options without the flag and malformed flags carry no capability.
    assert.deepEqual(
      entry({ name: "M", reasoning_options: [{ type: "effort", values: ["low"] }] }).capabilities.reasoning,
      { supported: false },
    );
    assert.equal(entry({ name: "M", reasoning: "yes" }).capabilities, undefined);
  });

  it("leaves catalog input and tool capabilities unset for reasoning-only overrides", () => {
    for (const control of [{ reasoning: true }, { reasoning: false }, { reasoning_options: [{ type: "toggle" }] }]) {
      const source = { models: { m: { name: "M", ...control } } };
      const original = structuredClone(source);
      const capabilities = opencodeV2ProviderEntry(source).models.m.capabilities;
      assert.equal(Object.hasOwn(capabilities, "input"), false);
      assert.equal(Object.hasOwn(capabilities, "output"), false);
      assert.equal(Object.hasOwn(capabilities, "tools"), false);
      assert.equal(capabilities.reasoning.supported, control.reasoning === true);
      assert.deepEqual(source, original);
    }
  });

  it("keeps explicit input and tool overrides when reasoning is present", () => {
    for (const input of [["text"], ["text", "image"], []]) {
      const capabilities = opencodeV2ProviderEntry({ models: { m: {
        reasoning: true, tool_call: false, modalities: { input, output: [] },
      } } }).models.m.capabilities;
      assert.deepEqual(capabilities, {
        tools: false, input, output: [],
        reasoning: { supported: true, effort: ["low", "medium", "high"] },
      });
    }
  });

  it("translates npm, api, body and hand-edited v1 model fields", () => {
    assert.deepEqual(
      opencodeV2ProviderEntry({
        name: "Azure",
        npm: "@ai-sdk/openai-compatible",
        api: "https://api.example/v1",
        env: ["AZURE_API_KEY"],
        options: { apiKey: "{env:AZURE_API_KEY}", body: { a: 1 } },
        models: {
          d: {
            id: "upstream-id",
            tool_call: false,
            modalities: { output: ["text"] },
            interleaved: { field: "reasoning_content" },
            options: { thinking: { blockBinding: false } },
            status: "deprecated",
            variants: { fast: { reasoningEffort: "low" } },
            cost: { input: 1, output: 2, context_over_200k: { input: 3, output: 4, cache_write: 1 } },
          },
        },
      }),
      {
        name: "Azure",
        env: ["AZURE_API_KEY"],
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { apiKey: "{env:AZURE_API_KEY}", baseURL: "https://api.example/v1" },
        body: { a: 1 },
        models: {
          d: {
            modelID: "upstream-id",
            compatibility: { reasoningField: "reasoning_content", supportsThinkingBlockBinding: false },
            settings: {},
            capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
            variants: [{ id: "fast", settings: { reasoningEffort: "low" } }],
            cost: [
              { input: 1, output: 2, cache: {} },
              { tier: { type: "context", size: 200_000 }, input: 3, output: 4, cache: { write: 1 } },
            ],
            disabled: true,
          },
        },
      },
    );
  });
});

describe("opencode model overrides on a legacy Nexus provider", () => {
  const LEGACY_ID = "fireworks-ai";
  const SMALL = "accounts/fireworks/models/example-small";
  // Every spec runs under a temp HOME: the migration reads the recorded
  // residency from the Nexus config there.
  const inTempHome = (fn) => () => withTempHomeEnv("opencode-overrides", fn);
  const owned = (models = { auto: { name: "Auto" } }) => ({
    options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } },
    models,
  });
  const legacyConfig = () => ({
    model: `${LEGACY_ID}/auto`,
    small_model: `${LEGACY_ID}/${SMALL}`,
    agent: {
      build: { model: `${LEGACY_ID}/firerouter`, temperature: 0.2 },
      plan: { model: "example/other-model" },
      review: { prompt: "Review the diff." },
    },
    mode: { quick: { model: `${LEGACY_ID}/auto` } },
    command: { lint: { model: `${LEGACY_ID}/${SMALL}`, template: "Lint it." } },
    provider: { [LEGACY_ID]: owned() },
  });
  const expectedOverrides = {
    small_model: `nexus-fireworks/${SMALL}`,
    agent: {
      build: { model: "nexus-fireworks/auto", temperature: 0.2 },
      plan: { model: "example/other-model" },
      review: { prompt: "Review the diff." },
    },
    mode: { quick: { model: "nexus-fireworks/auto" } },
    command: { lint: { model: `nexus-fireworks/${SMALL}`, template: "Lint it." } },
  };

  it("moves small_model and agent, mode and command models to the Nexus provider on upgrade", inTempHome(() => {
    const next = migrateOpencodeFireworksProvider(legacyConfig(), []);
    assert.equal(next.model, "nexus-fireworks/auto");
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(next[field], value, field);
    }
    assert.equal(next.provider[LEGACY_ID], undefined);
    assert.ok(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "moved override has a model row");
    // Key order is kept, so the rewrite is a minimal diff.
    assert.deepEqual(Object.keys(next.command.lint), ["model", "template"]);
  }));

  it("keeps a custom model name whose row names the upstream model", inTempHome(() => {
    const alias = { name: "Review", id: SMALL };
    const config = {
      ...legacyConfig(),
      agent: { review: { model: `${LEGACY_ID}/review-small` } },
      provider: { [LEGACY_ID]: owned({ auto: { name: "Auto" }, "review-small": alias }) },
    };
    const next = migrateOpencodeFireworksProvider(config, []);
    assert.equal(next.agent.review.model, "nexus-fireworks/review-small");
    assert.deepEqual(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["review-small"], alias);
    assert.equal(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[`accounts/fireworks/models/review-small`], undefined);
  }));

  it("reads a fireworks/ override as fireworks-ai when only fireworks-ai is configured", inTempHome(() => {
    const config = { ...legacyConfig(), agent: { build: { model: "fireworks/auto" } } };
    assert.equal(migrateOpencodeFireworksProvider(config, []).agent.build.model, "nexus-fireworks/auto");
  }));

  it("leaves overrides on a provider the user disabled", inTempHome(() => {
    for (const lists of [{ disabled_providers: [LEGACY_ID] }, { enabled_providers: ["example"] }]) {
      const next = migrateOpencodeFireworksProvider({ ...legacyConfig(), ...lists }, []);
      assert.equal(next.small_model, `${LEGACY_ID}/${SMALL}`, JSON.stringify(lists));
      assert.equal(next.agent.build.model, `${LEGACY_ID}/firerouter`, JSON.stringify(lists));
    }
  }));

  it("leaves overrides alone when the legacy provider is the user's own", inTempHome(() => {
    const config = { ...legacyConfig(), provider: { [LEGACY_ID]: { options: { apiKey: "{env:MY_FW}" } } } };
    assert.equal(migrateOpencodeFireworksProvider(config, []), null);
  }));

  it("moves the same overrides on enable, and off leaves them as the user set them", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAuto(paths);
    const enabled = await readConfig(paths.configPath);
    assert.equal(enabled.model, "nexus-fireworks/auto");
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(enabled[field], value, field);
    }
    assert.ok(enabled.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "moved override has a model row");

    // Without a backup, off removes the Nexus provider and model only; the
    // overrides are the user's, as on main.
    await disableOpencodeFireworks(paths);
    const disabled = await readConfig(paths.configPath);
    assert.equal(disabled.provider, undefined);
    assert.equal(disabled.model, undefined);
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(disabled[field], value, field);
    }
  }));

  it("keeps the row an override uses when on runs again with a catalog that lacks it", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAuto(paths, { catalogAvailable: true });
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.small_model, `nexus-fireworks/${SMALL}`);
    assert.ok(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "override row survives the catalog plan");
  }));

  it("keeps overrides on an edited v2 provider the user owns, on enable and on off without a backup", inTempHome(async () => {
    const native = {
      ...opencodeV2ProviderEntry(owned()),
      settings: { apiKey: "{env:MY_FW}" },
      models: { example: { name: "My Model" } },
    };
    const paths = await tempConfig({
      model: `${LEGACY_ID}/auto`,
      agent: { build: { model: `${LEGACY_ID}/example` } },
      provider: { [LEGACY_ID]: owned() },
      providers: { [LEGACY_ID]: native },
    });
    await enableAuto(paths);
    assert.equal((await readConfig(paths.configPath)).agent.build.model, `${LEGACY_ID}/example`);

    await unlink(opencodeBackupPath(paths.dataDir, paths.configPath));
    await disableOpencodeFireworks(paths);
    assert.equal((await readConfig(paths.configPath)).agent.build.model, `${LEGACY_ID}/example`);
  }));

  it("keeps overrides across a switch between Fireworks and Azure", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/auto" }, null, 2)}\n`);
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.small_model, "nexus-fireworks/auto");

    const agent = { build: { model: "fireworks-azure/my-deployment", temperature: 0.2 } };
    await writeFile(paths.configPath, `${JSON.stringify({ ...azure, agent }, null, 2)}\n`);
    await enableAuto(paths);
    const back = await readConfig(paths.configPath);
    assert.equal(back.small_model, "nexus-fireworks/auto");
    assert.ok(back.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models.auto);
    assert.deepEqual(back.agent, agent);
  }));

  it("leaves overrides alone when switching to Azure", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.provider[LEGACY_ID], undefined);
    assert.equal(azure.small_model, `${LEGACY_ID}/${SMALL}`);
  }));

  it("never moves overrides onto a nexus-fireworks the user disabled", inTempHome(() => {
    const config = { ...legacyConfig(), disabled_providers: [OPENCODE_FIREWORKS_PROVIDER_ID] };
    const next = migrateOpencodeFireworksProvider(config, []);
    assert.equal(next.small_model, `${LEGACY_ID}/${SMALL}`);
    assert.equal(next.agent.build.model, `${LEGACY_ID}/firerouter`);
  }));

  it("brings back a pruned override row without its own SDK", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    const custom = { name: "Mine", id: SMALL, provider: { npm: "example-sdk", api: "https://example.com/v1" } };
    routed.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["my-small"] = custom;
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/my-small" }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const row = (await readConfig(paths.configPath)).provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["my-small"];
    assert.deepEqual(row, { name: "Mine", id: SMALL });
  }));

  it("does not invent a row for an override with none", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/review-small" }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.small_model, "nexus-fireworks/review-small");
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["review-small"], undefined);
  }));

  it("leaves fireworks/ overrides on a providers.fireworks entry the user owns", inTempHome(() => {
    const config = {
      ...legacyConfig(),
      agent: { build: { model: "fireworks/my-model" } },
      providers: { fireworks: { settings: { apiKey: "{env:MY_FW}" } } },
    };
    assert.equal(migrateOpencodeFireworksProvider(config, []).agent.build.model, "fireworks/my-model");
  }));

  it("moves overrides on a retired router to auto on enable instead of keeping its row", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, agent: { build: { model: "nexus-fireworks/firerouter" } } }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.agent.build.model, "nexus-fireworks/auto");
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models.firerouter, undefined);
  }));
});
