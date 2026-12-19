import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildFireworksSettings,
  hasLegacyAnthropicMainEnv,
  mappingFromSettings,
  userSettingsPath,
} from "../../../lib/harnesses/claude/core.mjs";
import { CLAUDE_LEGACY_ANTHROPIC_MODEL_WARNING } from "../../../lib/harnesses/claude/index.mjs";
import { FIREWORKS_BASE_URL, GEMINI_4_NEON_MODEL_ID } from "../../../lib/fireworks/model-id.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import { cacheServerlessCatalogSnapshot, setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModelRows, runFireconnect, seedKeychainConfig, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const FIREWORKS_KEY = "fw_claude_matrix_key_000000000000";

/** Persist the alias catalog a spawned CLI child resolves kimi-fast-latest through. */
function seedCatalogFor(home, extraModels = []) {
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([
      ...mockServerlessModelRows({
        name: "accounts/fireworks/models/kimi-k3",
        displayName: "Kimi K3",
        input_modalities: ["text", "image"],
        aliases: ["accounts/fireworks/routers/kimi-fast-latest"],
      }),
      ...extraModels,
    ]));
  } finally {
    process.env.HOME = prevHome;
    setServerlessCatalogSnapshot(null);
  }
}
const KIMI_MODEL = "kimi-fast-latest";
const KIMI_MODEL_STORED = `${KIMI_MODEL}[1m]`;

describe("Claude main model storage", () => {
  it("honors /model picker choice because main no longer lives in env", async () => {
    await withTempHome("claude-model-picker-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };

      await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));

      let settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.model = `${KIMI_MODEL}[1m]`;
      await writeFile(settingsPath, JSON.stringify(settings, null, 2));

      settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(mappingFromSettings(settings).main, "kimi-fast-latest");
      assert.equal(settings.env.ANTHROPIC_MODEL, undefined);
    });
  });

  it("--model adds to the picker and pins that model as the default", async () => {
    await withTempHome("claude-model-flag-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };

      const enabled = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on", "--model", "kimi-fast-latest"], env));
      assert.equal(enabled.code, 0, enabled.stderr);
      let settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, KIMI_MODEL_STORED);
      assert.ok(
        settings.modelPicker?.options?.some((row) => row.model === KIMI_MODEL_STORED),
        settings.modelPicker?.options?.map((row) => row.model).join(", "),
      );

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, KIMI_MODEL_STORED);
      assert.ok(settings.modelPicker?.options?.some((row) => row.model === KIMI_MODEL_STORED));
    });
  });

  it("re-on keeps a Neon pin outside the serverless catalog", async () => {
    await withTempHome("claude-neon-pin-", async (home) => {
      seedCatalogFor(home);
      const env = { HOME: home, NEXUS_GATEWAY_URL: "http://127.0.0.1:9" };
      const model = "gemini-4-neon";
      await seedKeychainConfig(home, FIREWORKS_KEY);
      const enabled = await runFireconnect(["claude", "on", "--model", model], env);
      assert.equal(enabled.code, 0, enabled.stderr);
      assert.doesNotMatch(enabled.stdout, /Text-only:/);
      const settingsPath = userSettingsPath(home);
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).model, model);

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, model);
      assert.ok(settings.modelPicker?.options?.some((row) => row.model === model));
    });
  });

  it("re-on writes a saved qualified Neon default as a bare picker ID", async () => {
    await withTempHome("claude-neon-qualified-pin-", async (home) => {
      seedCatalogFor(home);
      await seedKeychainConfig(home, FIREWORKS_KEY);
      const settingsPath = userSettingsPath(home);
      const model = "gemini-4-neon";
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ model: `accounts/fireworks/models/${model}` }));

      const reon = await runFireconnect(["claude", "on"], { HOME: home, NEXUS_GATEWAY_URL: "http://127.0.0.1:9" });
      assert.equal(reon.code, 0, reon.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, model);
      assert.ok(settings.modelPicker.options.some((row) => row.model === model));
    });
  });

  it("re-on keeps registered Neon in the picker after switching to Auto", async () => {
    await withTempHome("claude-retain-neon-", async (home) => {
      seedCatalogFor(home);
      const env = { HOME: home, NEXUS_GATEWAY_URL: "http://127.0.0.1:9" };
      const neon = "gemini-4-neon";
      await seedKeychainConfig(home, FIREWORKS_KEY);
      const pinned = await runFireconnect(["claude", "on", "--model", neon], env);
      assert.equal(pinned.code, 0, pinned.stderr);
      const settingsPath = userSettingsPath(home);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.ok(settings.modelPicker.options.some((row) => row.model === neon));
      const auto = settings.modelPicker.options.find((row) => /^auto(?:\[1m\])?$/.test(row.model)).model;
      await writeFile(settingsPath, JSON.stringify({ ...settings, model: auto }));

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      const next = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(next.model, auto);
      assert.ok(next.modelPicker.options.some((row) => row.model === neon));
    });
  });

  it("re-on keeps a catalog-tagged Neon default after the catalog omits Neon", async () => {
    await withTempHome("claude-neon-context-pin-", async (home) => {
      const env = { HOME: home, NEXUS_GATEWAY_URL: "http://127.0.0.1:9" };
      const model = "gemini-4-neon";
      const taggedModel = `${model}[1m]`;
      seedCatalogFor(home, mockServerlessModelRows({
        name: `accounts/fireworks/models/${model}`,
        context_length: 1_048_576,
      }));
      await seedKeychainConfig(home, FIREWORKS_KEY);
      const enabled = await runFireconnect(["claude", "on", "--model", taggedModel], env);
      assert.equal(enabled.code, 0, enabled.stderr);
      const settingsPath = userSettingsPath(home);
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).model, taggedModel);

      seedCatalogFor(home);
      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, taggedModel);
      assert.deepEqual(settings.modelPicker.options.map((row) => row.model)
        .filter((id) => id === model || id === taggedModel), [taggedModel]);
    });
  });

  it("uses the explicit bare Neon pin instead of a saved context tag", () => withTempHomeEnv("claude-neon-explicit-", async () => {
    const model = GEMINI_4_NEON_MODEL_ID;
    const taggedModel = `${model}[1m]`;
    const { settings } = buildFireworksSettings({
      model: taggedModel,
      modelPicker: { fireconnectManaged: true, options: [{ model: taggedModel }] },
    }, {
      apiKey: FIREWORKS_KEY,
      registerablePickerIds: ["glm-latest"],
      selectedPickerModel: model,
      catalogServed: true,
    });
    assert.equal(settings.model, model);
    assert.deepEqual(settings.modelPicker.options.map((row) => row.model)
      .filter((id) => id === model || id === taggedModel), [model]);
  }));

  it("applies the same Neon context rule to the picker and default", async () => {
    const neon = GEMINI_4_NEON_MODEL_ID;
    const tagged = `${neon}[1m]`;
    const auto = "auto";
    for (const [selected, window, saved, expectedDefault, expectedRow, firstConnect = false, userRows] of [
      [neon, 1_048_576, tagged, tagged, tagged],
      [tagged, 131_072, neon, neon, neon],
      [neon, null, tagged, neon, neon],
      [tagged, null, neon, tagged, tagged],
      [null, 131_072, tagged, neon, neon],
      [null, 1_048_576, neon, tagged, tagged],
      [null, null, tagged, tagged, tagged],
      [null, null, tagged, neon, neon, true],
      [tagged, null, auto, tagged, tagged, true, [neon, tagged]],
      [neon, 1_048_576, auto, tagged, tagged, true, [neon, tagged]],
      [auto, null, tagged, `${auto}[1m]`, tagged],
      [KIMI_MODEL, null, tagged, KIMI_MODEL_STORED, tagged],
    ]) {
      await withTempHome("claude-neon-context-rule-", async (home) => {
        const env = { HOME: home, NEXUS_GATEWAY_URL: "http://127.0.0.1:9" };
        seedCatalogFor(home, window ? mockServerlessModelRows({
          name: `accounts/fireworks/models/${neon}`,
          context_length: window,
        }) : []);
        await seedKeychainConfig(home, FIREWORKS_KEY);
        const settingsPath = userSettingsPath(home);
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({
          model: saved,
          modelPicker: { fireconnectManaged: !firstConnect, options: (userRows ?? [firstConnect
            ? neon : !selected && window ? `accounts/fireworks/models/${saved}` : saved]).map((model) => ({ model })) },
        }));
        const args = selected ? ["--model", selected] : [];
        const enabled = await runFireconnect(["claude", "on", ...args], env);
        assert.equal(enabled.code, 0, enabled.stderr);
        const settings = JSON.parse(await readFile(settingsPath, "utf8"));
        const label = JSON.stringify({ selected, window, saved, firstConnect });
        assert.ok(settings.modelPicker.options.some((row) => row.model === settings.model), label);
        assert.deepEqual({
          model: settings.model,
          rows: settings.modelPicker.options.map((row) => row.model)
            .filter((id) => id === neon || id === tagged),
        }, { model: expectedDefault, rows: userRows ?? [expectedRow] }, label);
      });
    }
  });

  it("re-on keeps a /model Enter default that the picker serves", async () => {
    // Regression: Claude Code saves the /model Enter selection as the top-level
    // `model` (the default for new sessions). A re-`on` used to delete it
    // unconditionally, silently dropping new sessions back to Opus.
    await withTempHome("claude-model-keep-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };

      const enabled = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));
      assert.equal(enabled.code, 0, enabled.stderr);

      // Simulate the user's /model Enter: picker row saved as top-level model.
      let settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.model = KIMI_MODEL_STORED;
      await writeFile(settingsPath, JSON.stringify(settings, null, 2));

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, KIMI_MODEL_STORED, "user's saved default survives re-on");
    });
  });

  it("re-on does not protect a retired auto-instant saved default", async () => {
    await withTempHome("claude-model-retired-default-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };
      const enabled = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));
      assert.equal(enabled.code, 0, enabled.stderr);

      let settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.model = "auto-instant";
      await writeFile(settingsPath, JSON.stringify(settings, null, 2));

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      settings = JSON.parse(await readFile(settingsPath, "utf8"));
      const pickerIds = (settings.modelPicker?.options ?? []).map((row) => row.model ?? "");
      assert.ok(!pickerIds.some((id) => String(id).includes("auto-instant")), pickerIds.join(","));
      assert.equal(settings.model, "auto[1m]");
    });
  });

  it("re-on appends to a marker-stripped picker without duplicates", async () => {
    await withTempHome("claude-picker-reclaim-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };
      const first = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));
      assert.equal(first.code, 0, first.stderr);

      const drifted = JSON.parse(await readFile(settingsPath, "utf8"));
      delete drifted.modelPicker.fireconnectManaged;
      const driftedRaw = `${JSON.stringify(drifted, null, 2)}\n`;
      await writeFile(settingsPath, driftedRaw);

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      const merged = JSON.parse(await readFile(settingsPath, "utf8"));
      const ids = merged.modelPicker.options.map((row) => row.model);
      assert.equal(ids.length, new Set(ids).size);
      assert.equal(merged.modelPicker.fireconnectManaged, undefined);
    });
  });

  it("status reports picker rows after the marker is stripped, excluding claude-* rows", async () => {
    await withTempHome("claude-status-picker-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };
      const first = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));
      assert.equal(first.code, 0, first.stderr);

      const drifted = JSON.parse(await readFile(settingsPath, "utf8"));
      delete drifted.modelPicker.fireconnectManaged;
      drifted.modelPicker.options.push({ model: "claude-sonnet-4-6", label: "Mine" });
      await writeFile(settingsPath, JSON.stringify(drifted, null, 2));

      const status = await runFireconnect(["claude", "status", "--json"], env);
      assert.equal(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.ok(payload.registeredModels.some((id) => id.startsWith("auto")), payload.registeredModels.join(","));
      assert.ok(!payload.registeredModels.some((id) => id.includes("claude-sonnet")), "claude row is not a Nexus registration");
    });
  });

  it("fresh on preserves existing picker rows and appends the serverless catalog", async () => {
    await withTempHome("claude-picker-conflict-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `${JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [{ model: "claude-sonnet-4-6", label: "Mine" }],
        },
      }, null, 2)}\n`;
      await writeFile(settingsPath, original);

      const result = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], {
          HOME: home,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        }), await runFireconnect(["claude", "on"], {
          HOME: home,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        }));
      assert.equal(result.code, 0, result.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.modelPicker.options[0].model, "claude-sonnet-4-6");
      assert.ok(settings.modelPicker.options.some((row) => row.model === "auto[1m]"));
      assert.equal(settings.modelPicker.fireconnectManaged, undefined);
    });
  });

  it("already-routed setup without state appends without duplicates", async () => {
    await withTempHome("claude-picker-no-state-", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `${JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: false,
          options: [{ model: "auto[1m]", label: "Auto" }],
        },
        env: {
          ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
          ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${FIREWORKS_KEY}`,
        },
      }, null, 2)}\n`;
      await writeFile(settingsPath, original);

      const result = await runFireconnect(["claude", "on"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      });
      assert.equal(result.code, 0, result.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      const ids = settings.modelPicker.options.map((row) => row.model);
      assert.equal(ids.length, new Set(ids).size);
      assert.equal(settings.modelPicker.fireconnectManaged, undefined);
    });
  });

  it("re-on still drops a stale pin the picker can't serve", async () => {
    await withTempHome("claude-model-drop-", async (home) => {
      seedCatalogFor(home);
      const settingsPath = userSettingsPath(home);
      const env = {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      };

      const enabled = await (await runFireconnect(["login", "--api-key", FIREWORKS_KEY], env), await runFireconnect(["claude", "on"], env));
      assert.equal(enabled.code, 0, enabled.stderr);

      let settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.model = "deepseek-v3[1m]";
      await writeFile(settingsPath, JSON.stringify(settings, null, 2));

      const reon = await runFireconnect(["claude", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.model, "auto[1m]", "unservable pin is replaced by the auto default");
    });
  });

});

describe("mappingFromSettings", () => {
  it("reads legacy ANTHROPIC_MODEL when top-level model is absent", () => {
    const mapping = mappingFromSettings({
      env: { ANTHROPIC_MODEL: "glm-fast-latest[1m]" },
    });
    assert.equal(mapping.main, "glm-fast-latest");
  });

  it("prefers top-level model over legacy ANTHROPIC_MODEL", () => {
    const mapping = mappingFromSettings({
      model: "kimi-fast-latest[1m]",
      env: { ANTHROPIC_MODEL: "glm-fast-latest[1m]" },
    });
    assert.equal(mapping.main, "kimi-fast-latest");
  });

  it("strips Claude Code context suffixes from all slots", () => {
    const mapping = mappingFromSettings({
      model: "firerouter[1m]",
      env: {
        ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-fast-latest[1m]",
        CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-v4-flash",
      },
    });
    assert.equal(mapping.main, "firerouter");
    assert.equal(mapping.opus, "glm-fast-latest");
    assert.equal(mapping.subagent, "deepseek-v4-flash");
  });

  // A bare `/model` picker alias (opus/sonnet/haiku/fable) is the user's own
  // picker choice — it resolves at request time through the alias's env slot,
  // which the slot rows report separately. It is NOT a Nexus model pin,
  // so it must read as native (unpinned) main, never as a Fireworks model id
  // that `claude status` would surface as a bogus "main -> opus" override row.
  for (const alias of ["opus", "sonnet", "haiku", "fable"]) {
    it(`treats bare /model alias ${alias} as unpinned native main`, () => {
      const mapping = mappingFromSettings({
        model: `${alias}[1m]`,
        env: {
          ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
          ANTHROPIC_DEFAULT_OPUS_MODEL: "firerouter[1m]",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash-latest[1m]",
        },
      });
      assert.equal(mapping.main, "claude-default");
      assert.equal(mapping.opus, "firerouter");
      assert.equal(mapping.haiku, "deepseek-flash-latest");
    });
  }

  it("still reads a concrete top-level model (not an alias) as main", () => {
    const mapping = mappingFromSettings({
      model: "kimi-fast-latest[1m]",
      env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "firerouter[1m]" },
    });
    assert.equal(mapping.main, "kimi-fast-latest");
  });

  it("detects legacy main env on Fireworks-routed settings", () => {
    assert.equal(hasLegacyAnthropicMainEnv({
      model: "kimi-fast-latest[1m]",
      env: {
        ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
        ANTHROPIC_MODEL: "firerouter[1m]",
      },
    }), true);
  });

  it("status warns when legacy ANTHROPIC_MODEL is still present", async () => {
    await withTempHome("claude-legacy-status-", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        model: "kimi-fast-latest[1m]",
        env: {
          ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
          ANTHROPIC_MODEL: "firerouter[1m]",
          ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_claude_matrix_key_000000000000",
        },
      }, null, 2));

      const status = await runFireconnect(["claude", "status"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      });
      assert.equal(status.code, 0, status.stderr);
      assert.match(status.stdout, new RegExp(CLAUDE_LEGACY_ANTHROPIC_MODEL_WARNING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });
  });
});
