import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, truncate, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OPENCODE_AZURE_PROVIDER_ID,
  OPENCODE_API_KEY_ENV_REF,
  OPENCODE_CONFIG_MAX_BYTES,
  OPENCODE_FIREWORKS_PROVIDER_ID,
  opencodeBackupPath,
  opencodeConfigPath,
  opencodeConfiguredFireworksProviderId,
  opencodeDataDir,
  retireOpencodeModelOverrides,
  shouldSnapshotOpencodeConfig,
} from "../../../lib/harnesses/opencode/core.mjs";
import { opencodeV2ProviderEntry } from "../../../lib/harnesses/opencode/providers-v2.mjs";
import opencode from "../../../lib/harnesses/opencode/index.mjs";
import { readJsonIfExists } from "../../../lib/io/json.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import {
  cacheServerlessCatalogSnapshot,
  setServerlessCatalogSnapshot,
} from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import {
  FIRECONNECT_REFERER,
  GLM_FAST_LATEST,
  mockServerlessModelRows,
} from "../../helpers.mjs";
import { harnessTestArgs, isolatedChildHome, seedOnCommandCatalog, withTempHome } from "../../helpers.mjs";

const CLI = path.join(import.meta.dirname, "..", "..", "..", "bin", "nexus.mjs");

function runFireconnect(args, env = {}) {
  return new Promise((resolve, reject) => {
    if (args.includes("on")) { seedOnCommandCatalog(env.HOME, args); }
    const child = spawn(process.execPath, [CLI, ...harnessTestArgs(args)], {
      env: {
        ...process.env,
        NEXUS_SECRET_STORE: "memory",
        ANTHROPIC_API_KEY: "sk-ant-test-12345", // pragma: allowlist secret
        NEXUS_TEST: "1",
        ...env,
        HOME: isolatedChildHome(env),
        FIREWORKS_API_KEY: env.FIREWORKS_API_KEY ?? "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", reject);
  });
}

/**
 * Persist a flat-row catalog snapshot into `home`'s scoped cache so a spawned
 * CLI resolves API-reported router aliases offline. `seedOnCommandCatalog`
 * skips its empty default when a snapshot is already present.
 */
function seedServerlessCatalogRows(home, rows) {
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot(rows));
  } finally {
    process.env.HOME = prevHome;
    // Don't leak the seed into this process's in-memory snapshot.
    setServerlessCatalogSnapshot(null);
  }
}

describe("opencode harness integration", () => {
  it("does not adopt a native Fireworks key when Nexus is not signed in", async () => {
    await withTempHome("opencode-native-key-", async (home) => {
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const initial = JSON.stringify({
        model: "fireworks-ai/auto",
        provider: { "fireworks-ai": { options: { apiKey: "fw_example_native_key" } } },
      });
      await writeFile(configPath, initial);
      assert.equal(await opencode.resolveKey({ home }), "");
      const on = await runFireconnect(["opencode", "on"], { HOME: home });
      assert.notEqual(on.code, 0, on.stdout);
      assert.equal(await readFile(configPath, "utf8"), initial);
    });
  });
  it("does not import BYOK headers from an unmanaged legacy Fireworks route", async () => {
    await withTempHome("opencode-unmanaged-byok-", async (home) => {
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, JSON.stringify({
        model: "fireworks/auto",
        provider: { fireworks: { options: { headers: { "x-openai-api-key": "synthetic-user-key" } } } },
      }));
      assert.deepEqual(await opencode.readByokEnv({ home, main: {} }), {});
    });
  });
  it("on/off round-trip restores opencode.json", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-"));
    const configDir = path.join(home, ".config/opencode");
    await mkdir(configDir, { recursive: true });
    const configPath = opencodeConfigPath(home);
    const original = JSON.stringify({ model: "openai/gpt-4", provider: {} }, null, 2) + "\n";
    await writeFile(configPath, original);

    // Alias routers resolve from API-reported `aliases`; seed the GLM 5.2 row
    // the flat catalog reports for glm-fast-latest.
    seedServerlessCatalogRows(home, [
      ...mockServerlessModelRows({
        aliases: ["accounts/fireworks/routers/glm-fast-latest"],
      }),
    ]);

    const onResult = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect([
        "opencode",
        "on",
        "--model",
        "accounts/fireworks/routers/glm-fast-latest"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(onResult.code, 0);
    assert.match(onResult.stdout, /OpenCode → Fireworks · glm-fast-latest/);
    assert.doesNotMatch(onResult.stdout, /Tip:|Next →|firerouter --anthropic-api-key/);

    const enabled = JSON.parse(await readFile(configPath, "utf8"));
    assert.ok(enabled.provider?.[OPENCODE_FIREWORKS_PROVIDER_ID]);
    assert.equal(enabled.provider?.fireworks, undefined);
    const defaultModel = GLM_FAST_LATEST;
    assert.equal(enabled.model, `${OPENCODE_FIREWORKS_PROVIDER_ID}/${defaultModel}`);
    assert.equal(enabled.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[defaultModel].name, "GLM 5.2 Fast (Latest)");

    const offResult = await runFireconnect(["opencode", "off"], { HOME: home });
    assert.equal(offResult.code, 0);

    const restored = await readFile(configPath, "utf8");
    assert.equal(restored, original);
  });

  it("adds telemetry without replacing user headers and restores them on off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-headers-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      model: "openai/gpt-4",
      provider: {
        [OPENCODE_FIREWORKS_PROVIDER_ID]: {
          options: {
            apiKey: OPENCODE_API_KEY_ENV_REF,
            headers: {
              "X-User-Trace": "keep",
              "User-Agent": "custom-client/1.0",
            },
          },
        },
      },
    })}\n`;
    await writeFile(configPath, original);

    const first = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on", "--model", "glm-fast-latest"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);
    let config = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(config.model, "nexus-fireworks/glm-fast-latest");
    assert.ok(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["glm-fast-latest"]);
    assert.equal(
      config.provider[OPENCODE_FIREWORKS_PROVIDER_ID]
        .models["accounts/fireworks/routers/glm-fast-latest"],
      undefined,
    );
    let headers = config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers;
    assert.equal(headers["X-User-Trace"], "keep");
    assert.equal(headers["User-Agent"], "custom-client/1.0");
    assert.equal(headers["X-Title"], "OpenCode");
    assert.equal(
      headers["HTTP-Referer"],
      FIRECONNECT_REFERER,
    );
    assert.equal(headers["X-FireRouter-Harness"], undefined);
    assert.equal(headers["Fireworks-Use-Case"], undefined);

    headers["User-Agent"] = "fireconnect/0.7.0";
    headers["X-User-After-On"] = "also-keep";
    headers["X-FireRouter-Harness"] = "opencode";
    headers["Fireworks-Use-Case"] = "coding";
    headers["HTTP-Referer"] = "fireconnect/v0.7.0";
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const repeat = await runFireconnect(
      ["opencode", "on"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(repeat.code, 0, repeat.stderr);
    config = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(config.model, "nexus-fireworks/glm-fast-latest");
    headers = config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers;
    assert.equal(headers["X-User-Trace"], "keep");
    assert.equal(headers["X-User-After-On"], "also-keep");
    assert.equal(headers["User-Agent"], undefined);
    assert.equal(headers["X-Title"], "OpenCode");
    assert.equal(
      headers["HTTP-Referer"],
      FIRECONNECT_REFERER,
    );
    assert.equal(headers["X-FireRouter-Harness"], undefined);
    assert.equal(headers["Fireworks-Use-Case"], undefined);

    const off = await runFireconnect(
      ["opencode", "off"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("registers router overrides in the provider but not models.dev catalog entries", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-catalog-"));
    await mkdir(path.join(home, ".config/opencode"), { recursive: true });
    const configPath = opencodeConfigPath(home);
    await writeFile(configPath, JSON.stringify({ model: "openai/gpt-4", provider: {} }, null, 2) + "\n");

    // A seeded catalog resolves offline, so the full set registers
    // deterministically; the vision-capable Kimi K3 row gives kimi-fast-latest
    // its image modalities.
    seedServerlessCatalogRows(home, [
      ...mockServerlessModelRows({
        aliases: [
          "accounts/fireworks/routers/glm-fast-latest",
          "accounts/fireworks/routers/glm-latest",
        ],
      }),
      ...mockServerlessModelRows({
        id: "accounts/fireworks/models/kimi-k3",
        display_name: "Kimi K3",
        aliases: ["accounts/fireworks/routers/kimi-fast-latest"],
        input_modalities: ["text", "image"],
        context_length: 1_040_000,
      }),
    ]);

    const onResult = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(onResult.code, 0, onResult.stderr);

    const enabled = JSON.parse(await readFile(configPath, "utf8"));
    const models = enabled.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models;
    const ids = Object.keys(models);
    // Latest router aliases need provider overrides; models.dev entries do not.
    assert.ok(ids.includes("glm-fast-latest"));
    assert.ok(ids.includes("glm-latest"));
    assert.ok(ids.includes("kimi-fast-latest"));
    assert.deepEqual(
      models["kimi-fast-latest"].modalities,
      { input: ["text", "image"] },
    );
    assert.equal(models["glm-fast-latest"].modalities, undefined);
    assert.ok(!ids.includes("glm-5p2-fast"));
    assert.ok(!ids.includes("kimi-k3-fast"));
    assert.equal(enabled.model, `${OPENCODE_FIREWORKS_PROVIDER_ID}/auto`);

    const offResult = await runFireconnect(["opencode", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    const restored = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(restored.provider[OPENCODE_FIREWORKS_PROVIDER_ID], undefined);
  });

  it("prunes missing models on re-on", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-prune-"));
    await mkdir(path.join(home, ".config/opencode"), { recursive: true });
    const configPath = opencodeConfigPath(home);
    await writeFile(configPath, JSON.stringify({ model: "openai/gpt-4", provider: {} }, null, 2) + "\n");

    // A "cataloged" key gets a live catalog from the mock gateway, so re-on
    // prunes against it instead of trusting the offline set.
    const apiKey = "fw_test_cataloged_v2_key_12345";
    let on = await (await runFireconnect(["login", "--api-key", apiKey], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    // Simulate a model that was registered previously but is no longer in the catalog.
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const staleId = "accounts/fireworks/models/removed-from-catalog";
    config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[staleId] = { name: staleId };
    config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["deepseek-v4-flash"] = { name: "deepseek-v4-flash" };
    await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");

    // Re-on removes entries absent from the current catalog.
    on = await (await runFireconnect(["login", "--api-key", apiKey], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    const models = JSON.parse(await readFile(configPath, "utf8")).provider[OPENCODE_FIREWORKS_PROVIDER_ID].models;
    assert.equal(Object.keys(models).includes(staleId), false, "stale model should be dropped on re-on");
    assert.equal(Object.keys(models).includes("deepseek-v4-flash"), false, "catalog model should not be duplicated");
    assert.ok(Object.keys(models).includes("glm-latest"));
  });

  it("custom --data-dir keeps a single backup across model switches; off restores the original", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-datadir-"));
    const configDir = path.join(home, ".config/opencode");
    await mkdir(configDir, { recursive: true });
    const configPath = opencodeConfigPath(home);
    const customDataDir = path.join(home, "custom-data");
    const original = JSON.stringify({ model: "openai/gpt-4", provider: {} }, null, 2) + "\n";
    await writeFile(configPath, original);
    if (process.platform !== "win32") await chmod(configPath, 0o640);

    const dataDirArg = ["--data-dir", customDataDir];

    const directOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on", ...dataDirArg], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(directOn.code, 0);

    const backupPath = opencodeBackupPath(opencodeDataDir(home, customDataDir), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, original);

    const routerOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["opencode", "on", "--model", "glm-latest", ...dataDirArg], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(routerOn.code, 0);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, original);

    await rm(configDir, { recursive: true });
    const off = await runFireconnect(["opencode", "off", ...dataDirArg], { HOME: home });
    assert.equal(off.code, 0);
    assert.equal(await readFile(configPath, "utf8"), original);
    assert.equal((await readJsonIfExists(backupPath)).snapshot, undefined);
    if (process.platform !== "win32") {
      assert.equal((await stat(configPath)).mode & 0o777, 0o640);
      assert.equal((await stat(configDir)).mode & 0o777, 0o700);
    }
  });

  it("rejects --anthropic-api-key with a FireRouter model and persists nothing", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-firerouter-byok-flag-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const anthropicKey = "sk-ant-opencode-firerouter-12345";

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect([
        "opencode", "on",
        "--model", "firerouter",
        "--anthropic-api-key", anthropicKey], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(on.code, 0);
    assert.match(on.stderr, /is no longer supported/);
    assert.equal(existsSync(configPath), false);
  });

  it("rejects --openai-api-key with a FireRouter model and persists nothing", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-firerouter-openai-flag-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const openaiKey = "sk-proj-opencode-firerouter-12345";

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect([
        "opencode", "on",
        "--model", "firerouter",
        "--openai-api-key", openaiKey], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(on.code, 0);
    assert.match(on.stderr, /is no longer supported/);
    assert.equal(existsSync(configPath), false);
  });

  it("clears a routing-preference header an earlier release wrote, keeping user headers", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-routing-preference-reon-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" };
    const seed = await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env);
    assert.equal(seed.code, 0, seed.stderr);
    const onArgs = ["opencode", "on"];
    const headersOf = async () =>
      JSON.parse(await readFile(configPath, "utf8")).provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers ?? {};

    const first = await runFireconnect(onArgs, env);
    assert.equal(first.code, 0, first.stderr);

    const config = JSON.parse(await readFile(configPath, "utf8"));
    const options = config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options;
    options.headers = { ...(options.headers ?? {}), "x-routing-preference": "5", "X-User-Trace": "keep" };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

    const reon = await runFireconnect(onArgs, env);
    assert.equal(reon.code, 0, reon.stderr);
    const headers = await headersOf();
    assert.equal(headers["x-routing-preference"], undefined);
    assert.equal(headers["X-User-Trace"], "keep");
  });

  it("rejects firerouter/sol as a model selection", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-firerouter-sol-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect(["opencode", "on", "--model", "firerouter/sol"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(on.code, 0);
    assert.match(on.stderr, /--model firerouter\/sol is no longer supported/);
    assert.equal(existsSync(configPath), false);
  });

  it("moves a stored FireRouter selection to auto on plain re-on and keeps its provider key for Nexus Auto", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-firerouter-openai-reen-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const openaiKey = "sk-proj-opencode-reen-12345";

    const first = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);

    // What an earlier release wrote for `--model firerouter --openai-api-key …`.
    const seeded = JSON.parse(await readFile(configPath, "utf8"));
    seeded.model = `${OPENCODE_FIREWORKS_PROVIDER_ID}/firerouter`;
    seeded.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers = {
      ...(seeded.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers ?? {}),
      "x-openai-api-key": openaiKey,
    };
    await writeFile(configPath, `${JSON.stringify(seeded, null, 2)}\n`);

    const second = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.equal(second.code, 0, second.stderr);

    const config = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(config.model, `${OPENCODE_FIREWORKS_PROVIDER_ID}/auto`);
    assert.equal(
      config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers?.["x-openai-api-key"],
      openaiKey,
    );
  });

  it("off without a backup strips Azure routing but preserves user providers", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-strip-azure-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify({
      provider: {
        user: { options: { baseURL: "https://user.example/v1" } },
        [OPENCODE_AZURE_PROVIDER_ID]: {
          options: {
            baseURL: "https://foundry.example/openai/v1",
            apiKey: "az-test",
          },
        },
      },
      model: `${OPENCODE_AZURE_PROVIDER_ID}/FW-GLM-5.2`,
    }, null, 2)}\n`);

    const off = await runFireconnect(["opencode", "off"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
    });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /restored to your previous setup/);
    const after = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(after, {
      provider: {
        user: { options: { baseURL: "https://user.example/v1" } },
      },
    });
  });

  it("off strips an inactive managed provider without touching the user's model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-strip-inactive-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify({
      provider: {
        user: { options: { baseURL: "https://user.example/v1" } },
        [OPENCODE_AZURE_PROVIDER_ID]: {
          options: {
            baseURL: "https://foundry.example/openai/v1",
            apiKey: "az-test",
          },
        },
      },
      model: "user/custom",
    }, null, 2)}\n`);

    const off = await runFireconnect(["opencode", "off"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
    });
    assert.equal(off.code, 0, off.stderr);
    const after = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(after.model, "user/custom");
    assert.deepEqual(after.provider, {
      user: { options: { baseURL: "https://user.example/v1" } },
    });
  });

  it("off reports unchanged and preserves an unrelated config byte-for-byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-off-unchanged-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      provider: { user: { options: { baseURL: "https://user.example/v1" } } },
      model: "user/custom",
    }, null, 2)}\n`;
    await writeFile(configPath, original);

    const off = await runFireconnect(["opencode", "off"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
    });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /was not connected/);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("re-on after Nexus state is lost does not snapshot Nexus routing; off strips it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-lost-state-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = {
      theme: "example-theme",
      provider: { user: { options: { baseURL: "https://user.example/v1" } } },
    };
    await writeFile(configPath, `${JSON.stringify(original, null, 2)}\n`);
    const login = () => runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });

    await login();
    const first = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(first.code, 0, first.stderr);

    // Nexus's data dir (backup + enabled flag) is gone, but opencode.json
    // still carries the routing Nexus wrote.
    await rm(path.join(home, ".nexus"), { recursive: true, force: true });
    await login();
    const reOn = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(reOn.code, 0, reOn.stderr);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot, undefined);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    const after = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(after.provider?.[OPENCODE_FIREWORKS_PROVIDER_ID], undefined);
    assert.deepEqual(after, original);
  });

  it("re-on after Nexus state is lost snapshots a hand-edited v2 providers entry; off restores it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-lost-state-v2-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    // A `providers` map makes `on` mirror its v1 entry into v2.
    await writeFile(configPath, `${JSON.stringify({ providers: {} }, null, 2)}\n`);
    const login = () => runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });

    await login();
    const first = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(first.code, 0, first.stderr);

    // The user edits the v2 entry OpenCode actually reads, then Nexus's
    // data dir (backup + enabled flag) is lost.
    const routed = JSON.parse(await readFile(configPath, "utf8"));
    routed.providers[OPENCODE_FIREWORKS_PROVIDER_ID].models.mine = { name: "Mine" };
    const edited = `${JSON.stringify(routed, null, 4)}\n`;
    await writeFile(configPath, edited);
    await rm(path.join(home, ".nexus"), { recursive: true, force: true });
    await login();
    const reOn = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(reOn.code, 0, reOn.stderr);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, edited);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), edited);
  });

  for (const [label, nexusEntry] of [
    [OPENCODE_AZURE_PROVIDER_ID, { options: { baseURL: "https://foundry.example/openai/v1", apiKey: "az-test" } }],
    ["fireworks", { options: { headers: { "HTTP-Referer": "nexus/v1.0.0" } } }],
  ]) {
    it(`off without a backup removes Nexus's ${label} entry but keeps the user's own fireworks-ai beside it`, async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-mixed-"));
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const own = { options: { apiKey: "{env:FIREWORKS_API_KEY}" } };
      await writeFile(configPath, `${JSON.stringify({
        model: "fireworks-ai/accounts/fireworks/models/example-model",
        provider: { "fireworks-ai": own, [label]: nexusEntry },
      }, null, 2)}\n`);

      const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(off.code, 0, off.stderr);
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
        model: "fireworks-ai/accounts/fireworks/models/example-model",
        provider: { "fireworks-ai": own },
      });
    });
  }

  it("on snapshots the user's own fireworks-ai beside a Nexus fireworks-azure entry despite a stale enabled flag", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-mixed-stale-flag-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      model: "fireworks-ai/accounts/fireworks/models/example-model",
      provider: {
        "fireworks-ai": { options: { apiKey: "{env:FIREWORKS_API_KEY}" } },
        [OPENCODE_AZURE_PROVIDER_ID]: { options: { baseURL: "https://foundry.example/openai/v1", apiKey: "az-test" } },
      },
    }, null, 2)}\n`;
    await writeFile(configPath, original);

    await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });
    await writeGlobalConfig(home, { harnesses: { opencode: { enabled: true } } });
    const on = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, original);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("off leaves the user's own fireworks-ai provider alone when Nexus never turned it on", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-own-off-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: "fireworks-ai/accounts/fireworks/models/example-model",
      provider: { "fireworks-ai": { options: { apiKey: "{env:FIREWORKS_API_KEY}" } } },
    }, null, 2)}\n`;
    await writeFile(configPath, original);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /was not connected/);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("on over the user's own fireworks-ai provider snapshots it despite a stale enabled flag", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-native-stale-flag-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      model: "fireworks-ai/accounts/fireworks/models/example-model",
      provider: { "fireworks-ai": { options: { apiKey: "{env:FIREWORKS_API_KEY}" } } },
    }, null, 2)}\n`;
    await writeFile(configPath, original);

    await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });
    // An earlier `off` restored the file but stopped before clearing the flag.
    await writeGlobalConfig(home, { harnesses: { opencode: { enabled: true } } });
    const on = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, original);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("first on over the user's own fireworks-ai provider snapshots it; off restores it byte-for-byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-native-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    // No Nexus attribution: a provider the user set up by hand. A generic
    // `X-Title` header alone is not a Nexus marker.
    const original = `{
    "model": "fireworks-ai/accounts/fireworks/routers/glm-fast-latest",
    "provider": {
        "fireworks-ai": {
            "options": {
                "apiKey": "{env:FIREWORKS_API_KEY}",
                "headers": { "X-Title": "example-client" }
            }
        }
    }
}
`;
    await writeFile(configPath, original);

    await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });
    const on = await runFireconnect(["opencode", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    assert.equal((await readJsonIfExists(backupPath)).snapshot?.raw, original);

    const off = await runFireconnect(["opencode", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("does not attach provider BYOK when firerouter is auto-cataloged but not selected", async () => {
    const { createServer } = await import("node:http");
    const gateway = await new Promise((resolve) => {
      const server = createServer((req, res) => {
        if (req.url === "/verifyApiKey") {
          res.writeHead(200, {
            "x-fireworks-developer-email": "test@example.com",
            "x-fireworks-account-id": "acct-workspace-byok",
          });
          res.end();
          return;
        }
        if (/^\/v1\/accounts\/[^/]+\/featureFlags$/.test(req.url ?? "")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            featureFlags: [{
              name: "accounts/acct-workspace-byok/featureFlags/enable-workspace-byok",
              value: "true",
            }],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
    try {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-catalog-byok-"));
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], {
          HOME: home,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "sk-ant-should-not-attach-12345",
          NEXUS_GATEWAY_URL: gateway.url,
          NEXUS_GATEWAY_GRPC_WEB_URL: `${gateway.url}/grpc`,
        }), await runFireconnect(["opencode", "on", "--model", "glm-fast-latest"], {
          HOME: home,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "sk-ant-should-not-attach-12345",
          NEXUS_GATEWAY_URL: gateway.url,
          NEXUS_GATEWAY_GRPC_WEB_URL: `${gateway.url}/grpc`,
        }));
      assert.equal(on.code, 0, on.stderr);
      const config = JSON.parse(await readFile(configPath, "utf8"));
      const headers = config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].options.headers ?? {};
      assert.equal(headers["x-anthropic-api-key"], undefined);
    } finally {
      gateway.server.close();
    }
  });
});

// One real config per routing case, so the JS classification
// (`opencodeProviderStatus`, attribution header, v2 mirror) agrees on where a
// snapshot is taken.
describe("shouldSnapshotOpencodeConfig across routing cases", () => {
  const nexusHeaders = { "X-Title": "OpenCode", "HTTP-Referer": FIRECONNECT_REFERER };
  const fireworks = (headers, id = "fireworks-ai") => ({
    model: `${id}/auto`,
    provider: { [id]: { options: { apiKey: OPENCODE_API_KEY_ENV_REF, headers } } },
  });
  const legacy = {
    model: "fireworks/accounts/fireworks/models/example-model",
    provider: { fireworks: { options: { headers: nexusHeaders } } },
  };
  const azure = {
    model: `${OPENCODE_AZURE_PROVIDER_ID}/example-deployment`,
    provider: { [OPENCODE_AZURE_PROVIDER_ID]: { options: { baseURL: "https://example-resource.example.com" } } },
  };
  const withV2 = (config, id, entry) => ({ ...config, providers: { [id]: entry } });
  const fresh = { hasBackup: false, wasGloballyEnabled: false };

  it("classifies each Routing case like the model", () => {
    const cases = [
      // ⟨.fireworks, attributed, mirrored⟩ with no Nexus state: owned, not snapshotted
      [fireworks(nexusHeaders), false],
      [legacy, false],
      [fireworks(undefined, OPENCODE_FIREWORKS_PROVIDER_ID), false],
      // ⟨.fireworks, not attributed, mirrored⟩: the user's own provider, snapshotted
      [fireworks(undefined), true],
      [fireworks({ "X-Title": "example-client" }), true],
      // ⟨.fireworks, attributed, not mirrored⟩: edited v2 entry, snapshotted
      [withV2(fireworks(nexusHeaders), "fireworks-ai", {
        ...opencodeV2ProviderEntry(fireworks(nexusHeaders).provider["fireworks-ai"]),
        models: { mine: { name: "Mine" } },
      }), true],
      // Mixed retired v2 `providers.fireworks` beside attributed v1 `provider["fireworks-ai"]`:
      // `fireworks/auto` must stay on `fireworks` (not remap to `fireworks-ai`) and be snapshotted.
      [{
        model: "fireworks/auto",
        provider: { "fireworks-ai": { options: { apiKey: OPENCODE_API_KEY_ENV_REF, headers: nexusHeaders } } },
        providers: { fireworks: { settings: {} } },
      }, true],
      // ⟨.azure, _, mirrored⟩: Nexus-only id, owned
      [azure, false],
      [withV2(azure, OPENCODE_AZURE_PROVIDER_ID, opencodeV2ProviderEntry(azure.provider[OPENCODE_AZURE_PROVIDER_ID])), false],
      // ⟨.azure, _, not mirrored⟩: snapshotted
      [withV2(azure, OPENCODE_AZURE_PROVIDER_ID, { settings: { baseURL: "https://other.example.com" } }), true],
      // ⟨.default⟩ / ⟨.custom⟩: always snapshotted
      [{}, true],
      [{ model: "user/custom" }, true],
    ];
    for (const [config, expected] of cases) {
      assert.equal(shouldSnapshotOpencodeConfig({ config, ...fresh }), expected, JSON.stringify(config));
    }
  });

  it("a backup blocks a routed re-snapshot, never an unrouted one", () => {
    for (const config of [fireworks(undefined), fireworks(nexusHeaders), azure]) {
      assert.equal(shouldSnapshotOpencodeConfig({ config, hasBackup: true, wasGloballyEnabled: false }), false);
    }
    assert.equal(shouldSnapshotOpencodeConfig({ config: { model: "user/custom" }, hasBackup: true, wasGloballyEnabled: true }), true);
  });

  it("the enabled flag blocks a re-snapshot only of a provider Nexus wrote", () => {
    for (const config of [fireworks(nexusHeaders), azure]) {
      assert.equal(shouldSnapshotOpencodeConfig({ config, hasBackup: false, wasGloballyEnabled: true }), false);
    }
    // ⟨.fireworks, unattributed⟩ with a stale flag: the user's own provider.
    assert.equal(shouldSnapshotOpencodeConfig({ config: fireworks(undefined), hasBackup: false, wasGloballyEnabled: true }), true);
  });

  it("shares retired-provider remapping between top-level models and override refs across v1 and v2 configs", () => {
    // When v2 `providers.fireworks` exists beside v1 `provider["fireworks-ai"]`,
    // `fireworks/...` must stay on `fireworks` and never remap to `fireworks-ai`.
    const withV2Fireworks = {
      model: "fireworks/firerouter",
      small_model: "fireworks/firerouter",
      agent: { build: { model: "fireworks/firerouter" } },
      provider: {
        "fireworks-ai": { options: { apiKey: OPENCODE_API_KEY_ENV_REF, headers: nexusHeaders } },
      },
      providers: {
        fireworks: { settings: { apiKey: "fw_user_v2_fireworks" } },
      },
    };
    assert.equal(opencodeConfiguredFireworksProviderId(withV2Fireworks), "fireworks");
    const unchanged = retireOpencodeModelOverrides(withV2Fireworks, "fireworks-ai");
    assert.equal(unchanged.small_model, "fireworks/firerouter");
    assert.equal(unchanged.agent.build.model, "fireworks/firerouter");
    const retiredOwn = retireOpencodeModelOverrides(withV2Fireworks, "fireworks");
    assert.equal(retiredOwn.small_model, "fireworks/auto");
    assert.equal(retiredOwn.agent.build.model, "fireworks/auto");

    // When only v2 `providers["fireworks-ai"]` is configured without any `fireworks`
    // entry, `fireworks/...` overrides remap to `fireworks-ai` just like top-level models.
    const withV2FireworksAiOnly = {
      model: "fireworks/firerouter",
      small_model: "fireworks/firerouter",
      agent: { build: { model: "fireworks/firerouter" } },
      providers: {
        "fireworks-ai": { headers: nexusHeaders, settings: { apiKey: OPENCODE_API_KEY_ENV_REF } },
      },
    };
    assert.equal(opencodeConfiguredFireworksProviderId(withV2FireworksAiOnly), "fireworks-ai");
    const retiredRemapped = retireOpencodeModelOverrides(withV2FireworksAiOnly, "fireworks-ai");
    assert.equal(retiredRemapped.small_model, "fireworks-ai/auto");
    assert.equal(retiredRemapped.agent.build.model, "fireworks-ai/auto");
  });
});

describe("opencode providerStatus", () => {
  it("throws for a config that is a named pipe instead of blocking on it", { skip: process.platform === "win32" }, async () => {
    await withTempHome("opencode-status-pipe-", async (home) => {
      const configPath = path.join(home, "custom", "opencode.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      execFileSync("mkfifo", [configPath]);
      await assert.rejects(opencode.providerStatus({ home, configPath }), /not a regular OpenCode config/);
    });
  });

  it("throws for a config over the size limit instead of reading it", async () => {
    await withTempHome("opencode-status-large-", async (home) => {
      const configPath = path.join(home, "custom", "opencode.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, "");
      await truncate(configPath, OPENCODE_CONFIG_MAX_BYTES + 1);
      await assert.rejects(opencode.providerStatus({ home, configPath }), /not a regular OpenCode config/);
    });
  });
});
