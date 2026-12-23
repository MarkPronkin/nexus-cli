import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { after, before, describe, it } from "node:test";

import { readGlobalConfig, recordHarnessCustomPath, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { FIREWORKS_BASE_URL } from "../../lib/fireworks/model-id.mjs";
import { buildServerlessCatalogSnapshot } from "../../lib/fireworks/models.mjs";
import { readJsonIfExists, writeJson } from "../../lib/io/json.mjs";
import { providerStatePath, resolveDataDir, userSettingsPath } from "../../lib/harnesses/claude/core.mjs";
import {
  RETRY_COMMAND_CONTENT,
  RETRY_COMMAND_MARKER,
  claudeRetryCommandPath,
} from "../../lib/harnesses/claude/retry-command.mjs";
import {
  claudeRetryMigrationFailureNote,
  migrateClaudeRateHookPathOnUpgrade,
  migrateClaudeRetryCommandOnUpgrade,
} from "../../lib/harnesses/claude/upgrade-migrations.mjs";
import { codexCatalogPath, codexConfigPath, codexDataDir } from "../../lib/harnesses/codex/core.mjs";
import {
  CODEX_CONFIG_MAX_BYTES,
  CODEX_RATE_HOOK_ENV,
  codexHooksBackupPath,
  codexHooksPathFor,
  codexRateHookCommand,
  codexRateHookInstallWarning,
  hasNexusCodexRateHook,
  installCodexRateHook,
} from "../../lib/harnesses/codex/rate-hook.mjs";
import { migrateCodexRateHookOptInOnUpgrade } from "../../lib/harnesses/codex/upgrade-migrations.mjs";
import {
  disableOpencodeFireworks,
  opencodeBackupPath,
  opencodeConfigPath,
  opencodeDataDir,
} from "../../lib/harnesses/opencode/core.mjs";
import { installOpencodePlugin, opencodePluginDir } from "../../lib/harnesses/opencode/nexus-plugin.mjs";
import { opencodeV2ProviderEntry } from "../../lib/harnesses/opencode/providers-v2.mjs";
import { piModelsPath, piSettingsPath } from "../../lib/harnesses/pi/core.mjs";
import { chatLanguageModelsPath } from "../../lib/harnesses/vscode/core.mjs";
import { copilotCliPathsFor, pathOverrideFlags } from "../../lib/harness/context.mjs";
import { ensureAutoCatalogEntry } from "../../lib/harness/auto-catalog.mjs";
import {
  HARNESS_FORWARD_MIGRATIONS,
  migrateRetiredRoutingPreferenceNotes,
  runHarnessForwardMigrations,
} from "../../lib/system/forward-migrations.mjs";
import {
  migrateVscodeReasoningEffortOnUpgrade,
  migrateVscodeThinkingOnUpgrade,
} from "../../lib/harnesses/vscode/upgrade-migrations.mjs";
import { warmTestCatalogSnapshot, withTempHome, withTempHomeEnv } from "../helpers.mjs";
import { setServerlessCatalogSnapshot } from "../../lib/fireworks/serverless-catalog-cache.mjs";
import {
  clearModelsDevFireworksRegistry,
  setModelsDevFireworksRegistry,
} from "../../lib/fireworks/models-dev-registry.mjs";

describe("HARNESS_FORWARD_MIGRATIONS", () => {
  it("runs the VS Code effort-tier backfill after the thinking backfill", () => {
    const runs = HARNESS_FORWARD_MIGRATIONS.map((migration) => migration.run);
    const thinking = runs.indexOf(migrateVscodeThinkingOnUpgrade);
    const effort = runs.indexOf(migrateVscodeReasoningEffortOnUpgrade);
    assert.ok(thinking >= 0, "thinking backfill registered");
    assert.ok(effort > thinking, "effort backfill registered after thinking");
  });
});

describe("runHarnessForwardMigrations", () => {
  const ambientDeepseekHome = process.env.DSH_HOME;
  let prevCodexRateHookEnv;

  before(() => {
    delete process.env.DSH_HOME;
    prevCodexRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    warmTestCatalogSnapshot();
  });

  after(() => {
    if (ambientDeepseekHome !== undefined) process.env.DSH_HOME = ambientDeepseekHome;
    setServerlessCatalogSnapshot(null);
    if (prevCodexRateHookEnv === undefined) {
      delete process.env[CODEX_RATE_HOOK_ENV];
    } else {
      process.env[CODEX_RATE_HOOK_ENV] = prevCodexRateHookEnv;
    }
  });

  it("backfills ENABLE_TOOL_SEARCH for an enabled Claude and reports a note", async () => {
    await withTempHome("forward-migrate-claude-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(
        settingsPath,
        `${JSON.stringify({
          env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
        }, null, 2)}\n`,
        { mode: 0o600 },
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /ENABLE_TOOL_SEARCH/.test(n)).length, 1, notes.join("\n"));
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).env.ENABLE_TOOL_SEARCH, "true");
    });
  });

  it("removes a retired CLAUDE_CODE_AUTO_MODE_SERVER=0 pin for an enabled Claude and reports a note", async () => {
    await withTempHome("forward-migrate-claude-ams-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(
        settingsPath,
        `${JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
            ENABLE_TOOL_SEARCH: "true",
            CLAUDE_CODE_AUTO_MODE_SERVER: "0",
          },
        }, null, 2)}\n`,
        { mode: 0o600 },
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /CLAUDE_CODE_AUTO_MODE_SERVER/.test(n)).length, 1, notes.join("\n"));
      const { env } = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(Object.hasOwn(env, "CLAUDE_CODE_AUTO_MODE_SERVER"), false);
    });
  });

  it("does not touch Claude settings when the harness is off", async () => {
    await withTempHome("forward-migrate-claude-off-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { claude: { enabled: false, provider: "fireworks" } },
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `${JSON.stringify({
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      }, null, 2)}\n`;
      await writeFile(settingsPath, original, { mode: 0o600 });

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /ENABLE_TOOL_SEARCH/.test(n)).length, 0, notes.join("\n"));
      assert.equal(await readFile(settingsPath, "utf8"), original);
    });
  });

  it("removes the stale Codex web_search override for an enabled harness", async () => {
    await withTempHome("forward-migrate-codex-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { codex: { enabled: true, provider: "fireworks" } },
      });
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "glm-5p1"',
        'web_search = "disabled"',
        "",
        "[model_providers.fireworks-ai]",
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'experimental_bearer_token = "fw_test_key"',
        'http_headers = { "HTTP-Referer" = "nexus/unknown" }',
        "",
      ].join("\n"), { mode: 0o600 });

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /Codex web search/.test(n)).length, 1, notes.join("\n"));
      assert.doesNotMatch(await readFile(configPath, "utf8"), /^web_search\s*=/m);
    });
  });

  it("preserves a user-set Codex web_search value", async () => {
    await withTempHome("forward-migrate-codex-user-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { codex: { enabled: true, provider: "fireworks" } },
      });
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const original = [
        'model_provider = "fireworks-ai"',
        'model = "glm-5p1"',
        'web_search = "live"',
        "",
        "[model_providers.fireworks-ai]",
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'experimental_bearer_token = "fw_test_key"',
        'http_headers = { "HTTP-Referer" = "nexus/unknown" }',
      ].join("\n");
      await writeFile(configPath, original, { mode: 0o600 });

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /Codex web search/.test(n)).length, 0, notes.join("\n"));
      const migrated = await readFile(configPath, "utf8");
      assert.match(migrated, /^web_search = "live"$/m);
      // No catalog file exists, so the auto backfill leaves the config alone
      // (a fresh offline `on` writes no catalog either).
      assert.doesNotMatch(migrated, /model_catalog_json/);
    });
  });

  it("adds auto only to an existing referenced Codex catalog", async () => {
    // The real guard reads the process list: an open ChatGPT app on the
    // machine running the suite would skip the backfill.
    const notRunning = { autoCatalog: { isRunning: () => false } };
    await withTempHome("forward-migrate-codex-auto-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { codex: { enabled: true, provider: "fireworks" } },
      });
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const managed = (ref) => [
        'model_provider = "fireworks-ai"',
        'model = "glm-5p1"',
        ...(ref ? ['model_catalog_json = "~/.codex/fireworks-model-catalog.json"'] : []),
        "",
        "[model_providers.fireworks-ai]",
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'experimental_bearer_token = "fw_test_key"',
        'http_headers = { "HTTP-Referer" = "nexus/unknown" }',
      ].join("\n");
      const catalogPath = codexCatalogPath(home);

      // Referenced catalog without auto: auto row prepended, ref untouched.
      await writeFile(configPath, managed(true), { mode: 0o600 });
      await writeJson(catalogPath, { models: [{ slug: "glm-5p1" }] });
      const noted = await runHarnessForwardMigrations(home, notRunning);
      assert.ok(noted.includes("Added the auto model to Codex — restart it to pick it up."), noted.join("\n"));
      assert.deepEqual(
        (await readJsonIfExists(catalogPath)).models.map((row) => row.slug),
        ["nexus/auto", "glm-5p1"],
      );

      // No catalog file at all: nothing created, config untouched.
      await rm(catalogPath, { force: true });
      const before = await readFile(configPath, "utf8");
      const silent = await runHarnessForwardMigrations(home, notRunning);
      assert.equal(silent.filter((n) => /auto model to Codex/.test(n)).length, 0, silent.join("\n"));
      assert.equal(await readFile(configPath, "utf8"), before);
      assert.equal(existsSync(catalogPath), false);
    });
  });

  it("reports a failed migration without skipping finalize", async () => {
    await withTempHome("forward-migrate-failure-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{invalid json");

      const notes = await runHarnessForwardMigrations(home);
      assert.ok(
        notes.includes("Couldn't enable MCP tool search for Claude Code — re-run nexus claude on."),
        notes.join("\n"),
      );
    });
  });

  it("reports a corrupt managed config instead of silently skipping it", async () => {
    await withTempHome("forward-migrate-corrupt-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, "{invalid json");

      const notes = await runHarnessForwardMigrations(home);
      assert.ok(
        notes.includes("Couldn't add the auto model to OpenCode — re-run nexus opencode on."),
        notes.join("\n"),
      );
      assert.ok(
        notes.includes("Couldn't update effort settings for OpenCode's Fireworks models. Re-run nexus opencode on."),
        notes.join("\n"),
      );
    });
  });

  it("adds auto to OpenCode and Pi catalogs with one note each", async () => {
    await withTempHome("forward-migrate-auto-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: {
          opencode: { enabled: true, provider: "fireworks" },
          pi: { enabled: true, provider: "fireworks", profiles: { managedModelIds: [] } },
        },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "nexus-fireworks/glm-latest",
          provider: {
            "nexus-fireworks": {
              options: { apiKey: "fw_test_key_12345" },
              models: { "glm-latest": { name: "GLM Latest" } },
            },
          },
        })}\n`,
      );
      await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      await writeFile(
        piSettingsPath(home),
        `${JSON.stringify({
          defaultProvider: "fireworks",
          defaultModel: "accounts/fireworks/routers/glm-latest",
          enabledModels: ["fireworks/accounts/fireworks/routers/*"],
        })}\n`,
      );
      await writeFile(
        path.join(home, ".pi/agent", "auth.json"),
        `${JSON.stringify({ fireworks: { type: "api_key", key: "fw_test_key_12345", managedBy: "fireconnect" } })}\n`,
      );
      await writeFile(
        piModelsPath(home),
        `${JSON.stringify({ providers: { fireworks: { models: [{ id: "accounts/fireworks/routers/glm-latest" }] } } })}\n`,
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.deepEqual(
        notes.filter((n) => /auto model to/.test(n)),
        ["Added the auto model to OpenCode — restart it to pick it up."],
        notes.join("\n"),
      );
      assert.deepEqual(
        notes.filter((n) => /effort settings/.test(n)),
        ["Updated effort settings for OpenCode's Fireworks models. Restart OpenCode to pick them up."],
        notes.join("\n"),
      );
      const opencode = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(opencode.provider["nexus-fireworks"].models["glm-latest"].reasoning, true);
      assert.ok(opencode.provider["nexus-fireworks"].models.auto);
      // The Pi upgrade step rewrites its fireworks provider, which includes auto.
      assert.ok(notes.some((n) => /^Updated Pi.s Fireworks models/.test(n)), notes.join("\n"));
      const piModels = JSON.parse(await readFile(piModelsPath(home), "utf8"));
      assert.deepEqual(piModels.providers.fireworks.models.map((m) => m.id), ["auto"]);
    });
  });

  it("moves OpenCode small_model and agent overrides off FireRouter on upgrade", async () => {
    await withTempHome("forward-migrate-opencode-firerouter-overrides-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "nexus-fireworks/firerouter",
          small_model: "nexus-fireworks/firerouter/opus",
          agent: { build: { model: "nexus-fireworks/firerouter" }, plan: { model: "nexus-fireworks/kimi-latest" } },
          provider: {
            "nexus-fireworks": {
              options: { apiKey: "fw_test_key_12345" },
              models: { firerouter: { name: "FireRouter" }, auto: { name: "Auto" }, "kimi-latest": { name: "Kimi" } },
            },
          },
        })}\n`,
      );

      await runHarnessForwardMigrations(home);
      const migrated = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(migrated.model, "nexus-fireworks/auto");
      assert.equal(migrated.small_model, "nexus-fireworks/auto");
      assert.deepEqual(migrated.agent, {
        build: { model: "nexus-fireworks/auto" },
        plan: { model: "nexus-fireworks/kimi-latest" },
      });
    });
  });

  it("moves an OpenCode override off FireRouter on upgrade when nothing else changes", async () => {
    await withTempHome("forward-migrate-opencode-firerouter-override-only-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "nexus-fireworks/auto",
          small_model: "nexus-fireworks/firerouter/opus",
          provider: {
            "nexus-fireworks": { options: { apiKey: "fw_test_key_12345" }, models: { auto: { name: "Auto" } } },
          },
        })}\n`,
      );

      const notes = await runHarnessForwardMigrations(home);
      // The default model didn't change, so the note doesn't claim it did.
      assert.equal(notes.filter((n) => /moved OpenCode's small model and agent models on FireRouter to `auto`/.test(n)).length, 1, notes.join("\n"));
      assert.equal(notes.filter((n) => /moved OpenCode to `auto`/.test(n)).length, 0, notes.join("\n"));
      const migrated = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(migrated.small_model, "nexus-fireworks/auto");
      assert.equal(migrated.model, "nexus-fireworks/auto");
    });
  });

  it("moves an OpenCode FireRouter selection to auto on upgrade", async () => {
    await withTempHome("forward-migrate-opencode-firerouter-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "fireworks-ai/firerouter/opus",
          provider: {
            "fireworks-ai": {
              options: {
                apiKey: "fw_test_key_12345",
                headers: { "HTTP-Referer": "nexus/v1.0.0", "x-anthropic-api-key": "sk-ant-legacy", "x-openai-api-key": "sk-proj-legacy", "X-User-Trace": "keep" },
              },
              models: { "firerouter/opus": { name: "FireRouter" }, "auto-instant": { name: "Auto Instant" }, "kimi-latest": { name: "Kimi" } },
            },
          },
        })}\n`,
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /FireRouter is now Nexus Auto: moved OpenCode to `auto`/.test(n)).length, 1, notes.join("\n"));
      const migrated = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(migrated.model, "nexus-fireworks/auto");
      // The FireRouter picker row goes with the selection; provider-key
      // headers stay for Nexus Auto.
      // (the `auto` row is the upgrade's own auto backfill).
      assert.equal(migrated.provider["nexus-fireworks"].models["firerouter/opus"], undefined);
      assert.equal(migrated.provider["nexus-fireworks"].models["auto-instant"], undefined);
      assert.ok(migrated.provider["nexus-fireworks"].models.auto);
      assert.ok(migrated.provider["nexus-fireworks"].models["kimi-latest"]);
      assert.deepEqual(migrated.provider["nexus-fireworks"].options.headers, {
        "HTTP-Referer": "nexus/v1.0.0",
        "x-anthropic-api-key": "sk-ant-legacy",
        "x-openai-api-key": "sk-proj-legacy",
        "X-User-Trace": "keep",
      });

      const again = await runHarnessForwardMigrations(home);
      assert.equal(again.filter((n) => /FireRouter is now Nexus Auto: moved OpenCode to `auto`/.test(n)).length, 0, again.join("\n"));
    });
  });

  it("moves an OpenCode selection with the legacy fireworks/ prefix to auto on upgrade", async () => {
    await withTempHome("forward-migrate-opencode-legacy-prefix-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "fireworks/firerouter/opus",
          provider: {
            "fireworks-ai": {
              options: { apiKey: "fw_test_key_12345", headers: { "HTTP-Referer": "nexus/v1.0.0" } },
              models: { "firerouter/opus": { name: "FireRouter" } },
            },
          },
        })}\n`,
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /FireRouter is now Nexus Auto: moved OpenCode to `auto`/.test(n)).length, 1, notes.join("\n"));
      assert.equal(JSON.parse(await readFile(configPath, "utf8")).model, "nexus-fireworks/auto");
    });
  });

  it("moves a Copilot CLI FireRouter selection to auto on upgrade", async () => {
    await withTempHome("forward-migrate-copilot-cli-firerouter-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { "copilot-cli": { enabled: true, provider: "fireworks" } },
      });
      const { providersPath, settingsPath } = copilotCliPathsFor({ home });
      await mkdir(path.dirname(providersPath), { recursive: true });
      await writeJson(providersPath, {
        providers: [{ name: "fireworks", apiKey: "fw_test_key_12345" }],
        models: [
          { id: "firerouter", provider: "fireworks", wireModel: "firerouter", name: "FireRouter" },
          { id: "auto-instant", provider: "fireworks", wireModel: "auto-instant", name: "Auto Instant" },
          { id: "glm-latest", provider: "fireworks", wireModel: "glm-latest", name: "GLM" },
        ],
      });
      await writeJson(settingsPath, { model: "fireworks/firerouter" });

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /FireRouter is now Nexus Auto: moved the Copilot CLI to `auto`/.test(n)).length, 1, notes.join("\n"));
      assert.equal((await readJsonIfExists(settingsPath)).model, "fireworks/auto");
      const ids = (await readJsonIfExists(providersPath)).models.map((model) => model.id);
      assert.ok(!ids.includes("firerouter"), ids.join(","));
      assert.ok(!ids.includes("auto-instant"), ids.join(","));
      assert.ok(ids.includes("auto"), "the upgrade auto backfill registers the new selection");
    });
  });

  it("mirrors a pre-upgrade OpenCode provider into an existing v2 providers map", async () => {
    await withTempHome("forward-migrate-opencode-v2-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { opencode: { enabled: true, provider: "fireworks" } },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        `${JSON.stringify({
          model: "nexus-fireworks/auto",
          provider: {
            "nexus-fireworks": {
              options: { apiKey: "fw_test_key_12345" },
              models: { auto: { name: "Auto", modalities: { input: ["text", "image"] } } },
            },
          },
          providers: { "nexus-fireworks": { settings: { apiKey: "fw_test_key_12345" } } },
        })}\n`,
      );

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /OpenCode v2/.test(n)).length, 1, notes.join("\n"));
      const native = JSON.parse(await readFile(configPath, "utf8")).providers["nexus-fireworks"];
      assert.deepEqual(native.models.auto, {
        name: "Auto",
        capabilities: {
          tools: true, input: ["text", "image"], output: ["text"],
          reasoning: { supported: true, effort: ["low", "medium", "high"] },
        },
        variants: ["low", "medium", "high", "xhigh", "max"].map((effort) => ({
          id: effort,
          settings: { reasoningEffort: effort },
        })),
      });

      const again = await runHarnessForwardMigrations(home);
      assert.equal(again.filter((n) => /OpenCode/.test(n)).length, 0, again.join("\n"));
    });
  });

  async function writeOpencodeUpgradeFixture(home, { enabled = true, config }) {
    await writeGlobalConfig(home, {
      harnesses: { opencode: { enabled, provider: "fireworks" } },
    });
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify(config)}\n`;
    await writeFile(configPath, original);
    return { configPath, original };
  }

  for (const legacyId of ["fireworks-ai", "fireworks"]) {
    it(`moves the owned ${legacyId} route, keeps the original backup and refreshes the existing plugin`, async () => {
      await withTempHome("forward-migrate-opencode-provider-", async (home) => {
        const { configPath } = await writeOpencodeUpgradeFixture(home, {
          config: {
            model: `${legacyId}/accounts/example-account/models/example-model`,
            provider: {
              [legacyId]: {
                options: { apiKey: "synthetic-nexus-key", headers: { "HTTP-Referer": "nexus/v1.0.0" } },
              },
            },
            providers: {
              ...(legacyId === "fireworks" ? { "fireworks-ai": { settings: { apiKey: "{env:MY_FW}" } } } : {}),
            },
          },
        });
        const before = JSON.parse(await readFile(configPath, "utf8"));
        before.providers[legacyId] = opencodeV2ProviderEntry(before.provider[legacyId]);
        await writeFile(configPath, JSON.stringify(before));
        const dataDir = opencodeDataDir(home);
        const original = '{  "model": "example/original" }\r\n';
        const backupPath = opencodeBackupPath(dataDir, configPath);
        await mkdir(path.join(home, ".nexus"), { recursive: true, mode: 0o700 });
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        await writeFile(backupPath, JSON.stringify({ configPath, snapshot: { existed: true, raw: original } }), { mode: 0o600 });
        const backup = await readFile(backupPath, "utf8");
        assert.equal(await installOpencodePlugin(configPath), true);
        const plugin = path.join(opencodePluginDir(configPath), "ultrafast.mjs");
        const shipped = await readFile(plugin, "utf8");
        await writeFile(plugin, "export {};\n");

        const notes = await runHarnessForwardMigrations(home);
        assert.ok(notes.some((n) => /Separated Nexus routing/.test(n)), notes.join("\n"));
        assert.ok(notes.includes("Separated Nexus routing from native Fireworks sign-ins in OpenCode. Restart OpenCode to pick it up."));
        assert.equal(await readFile(plugin, "utf8"), shipped);
        const after = await readFile(configPath, "utf8");
        const config = JSON.parse(after);
        assert.equal(config.model, "nexus-fireworks/accounts/example-account/models/example-model");
        assert.equal(config.provider[legacyId], undefined);
        assert.equal(config.providers[legacyId], undefined);
        const entry = config.provider["nexus-fireworks"];
        assert.equal(entry.npm, "@ai-sdk/openai-compatible");
        assert.equal(entry.options.baseURL, "https://api.fireworks.ai/inference/v1");
        assert.equal(entry.options.apiKey, "synthetic-nexus-key");
        assert.ok(entry.models["accounts/example-account/models/example-model"]);
        assert.ok(entry.models.auto);
        assert.deepEqual(config.providers["nexus-fireworks"], opencodeV2ProviderEntry(entry));
        if (legacyId === "fireworks") {
          assert.deepEqual(config.providers["fireworks-ai"], before.providers["fireworks-ai"]);
        }
        assert.deepEqual(await runHarnessForwardMigrations(home), []);
        assert.equal(await readFile(configPath, "utf8"), after);
        assert.equal(await readFile(backupPath, "utf8"), backup);
        assert.equal(await disableOpencodeFireworks({ configPath, dataDir }), "restored");
        assert.equal(await readFile(configPath, "utf8"), original);
      });
    });
  }

  it("migrates with an empty OpenCode catalog and explains how to restore the model list", async () => {
    setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([]));
    try {
      await withTempHome("forward-migrate-opencode-empty-catalog-", async (home) => {
        const { configPath } = await writeOpencodeUpgradeFixture(home, {
          config: {
            model: "fireworks-ai/auto",
            provider: { "fireworks-ai": { options: { headers: { "HTTP-Referer": "nexus/v1.0.0" } } } },
          },
        });
        const notes = await runHarnessForwardMigrations(home);
        assert.ok(notes.includes(
          "Separated Nexus routing from native Fireworks sign-ins in OpenCode. Restart OpenCode to pick it up. Re-run `nexus opencode on` to restore the full model list.",
        ));
        const config = await readJsonIfExists(configPath);
        assert.equal(config.model, "nexus-fireworks/auto");
        assert.deepEqual(Object.keys(config.provider["nexus-fireworks"].models), ["auto"]);
      });
    } finally {
      warmTestCatalogSnapshot();
    }
  });

  it("does not rewrite native Fireworks with a stale Nexus enabled flag or a user-edited v2 entry", async () => {
    await withTempHome("forward-migrate-opencode-native-only-", async (home) => {
      const config = {
        model: "fireworks-ai/auto",
        provider: { "fireworks-ai": { options: { apiKey: "{env:MY_FW}" } } },
        providers: { "fireworks-ai": { settings: { apiKey: "{env:MY_FW}" } } },
      };
      for (const headers of [undefined, { "HTTP-Referer": "nexus/v1.0.0" }]) {
        config.provider["fireworks-ai"].options.headers = headers;
        const { configPath, original } = await writeOpencodeUpgradeFixture(home, { config });
        const notes = await runHarnessForwardMigrations(home);
        assert.deepEqual(notes, headers ? [
          "Left an OpenCode config with an edited v2 Fireworks provider unchanged. Re-run `nexus opencode on` to separate Nexus routing from native Fireworks sign-ins.",
        ] : []);
        assert.equal(await readFile(configPath, "utf8"), original);
      }
    });
  });

  it("migrates a recorded custom OpenCode config even when another path is malformed", async () => {
    await withTempHome("forward-migrate-opencode-custom-", async (home) => {
      const broken = path.join(home, "broken.json");
      const custom = path.join(home, "custom.json");
      const dataDir = opencodeDataDir(home);
      const original = '{  "model": "example/original" }\r\n';
      await writeGlobalConfig(home, { harnesses: { opencode: {
        enabled: false,
        customPaths: [{ configPath: broken }, { configPath: custom }],
      } } });
      await writeFile(broken, "{");
      await mkdir(path.join(home, ".nexus"), { recursive: true, mode: 0o700 });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeJson(opencodeBackupPath(dataDir, custom), { configPath: custom, snapshot: { existed: true, raw: original } }, { mode: 0o600 });
      await writeFile(custom, JSON.stringify({
        model: "fireworks-ai/auto",
        provider: { "fireworks-ai": { options: { headers: { "HTTP-Referer": "nexus/v1.0.0" } } } },
        providers: {},
      }));
      const notes = await runHarnessForwardMigrations(home);
      assert.ok(notes.some((note) => /Couldn't migrate every OpenCode config/.test(note)), notes.join("\n"));
      assert.equal(await readFile(broken, "utf8"), "{");
      assert.equal((await readJsonIfExists(custom)).model, "nexus-fireworks/auto");
      assert.ok((await readJsonIfExists(custom)).providers["nexus-fireworks"]);
      assert.equal(await disableOpencodeFireworks({ configPath: custom, dataDir }), "restored");
      assert.equal(await readFile(custom, "utf8"), original);
    });
  });

  const managedOpencodeConfig = {
    model: "nexus-fireworks/auto",
    provider: {
      "nexus-fireworks": { options: { apiKey: "fw_test_key_12345" }, models: { auto: { name: "Auto" } } },
    },
  };

  it("repairs v1-only OpenCode effort on upgrade without adding a native providers map", async () => {
    await withTempHome("forward-migrate-opencode-v1-", async (home) => {
      const { configPath } = await writeOpencodeUpgradeFixture(home, { config: managedOpencodeConfig });
      const notes = await runHarnessForwardMigrations(home);
      assert.deepEqual(
        notes.filter((n) => /OpenCode's Fireworks models|auto model to OpenCode/.test(n)),
        ["Updated effort settings for OpenCode's Fireworks models. Restart OpenCode to pick them up."],
        notes.join("\n"),
      );
      const after = await readFile(configPath, "utf8");
      const config = JSON.parse(after);
      assert.deepEqual(config.provider["nexus-fireworks"].models.auto, {
        name: "Auto",
        reasoning: true,
        variants: Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((effort) => [
          effort,
          { reasoningEffort: effort },
        ])),
      });
      assert.equal(config.providers, undefined);
      const again = await runHarnessForwardMigrations(home);
      assert.equal(again.filter((n) => /OpenCode's Fireworks models/.test(n)).length, 0, again.join("\n"));
      assert.equal(await readFile(configPath, "utf8"), after);
    });
  });

  it("leaves an Auto row with the user's variants as written on upgrade, with no note", async () => {
    await withTempHome("forward-migrate-opencode-partial-", async (home) => {
      const variants = Object.fromEntries(["low", "medium", "high"].map((id) => [id, { reasoningEffort: id }]));
      const config = structuredClone(managedOpencodeConfig);
      config.provider["nexus-fireworks"].models.auto.variants = variants;
      const { configPath, original } = await writeOpencodeUpgradeFixture(home, { config });
      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /OpenCode's Fireworks models/.test(n)).length, 0, notes.join("\n"));
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  // The mirror is spelled out rather than written by the code under test, so a
  // writer that drops disabled variants cannot hide the rewrite it causes.
  const userVariants = { fast: { disabled: true }, deep: { reasoningEffort: "high" } };
  const mirroredVariants = [
    { id: "fast", settings: { disabled: true } },
    { id: "deep", settings: { reasoningEffort: "high" } },
  ];
  const autoVariants = Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((effort) => [
    effort,
    { reasoningEffort: effort },
  ]));
  const mirroredAutoVariants = Object.entries(autoVariants).map(([id, settings]) => ({ id, settings }));
  for (const { name, globalProvider, config } of [
    {
      name: "Fireworks",
      globalProvider: "fireworks",
      config: {
        model: "nexus-fireworks/auto",
        provider: {
          "nexus-fireworks": {
            options: { apiKey: "fw_test_key_12345" },
            models: {
              auto: { name: "Auto", reasoning: true, variants: autoVariants },
              "example-model": { name: "Example", variants: userVariants },
            },
          },
        },
        providers: {
          "nexus-fireworks": {
            settings: { apiKey: "fw_test_key_12345" },
            models: {
              auto: {
                name: "Auto",
                capabilities: {
                  reasoning: { supported: true, effort: ["low", "medium", "high"] },
                },
                variants: mirroredAutoVariants,
              },
              "example-model": { name: "Example", variants: mirroredVariants },
            },
          },
        },
      },
    },
    {
      name: "Azure",
      globalProvider: "azure",
      config: {
        model: "fireworks-azure/example-deployment",
        provider: {
          "fireworks-azure": {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://example-resource.services.ai.azure.com/openai/v1", apiKey: "{env:AZURE_API_KEY}" },
            models: { "example-deployment": { name: "example-deployment", variants: userVariants } },
          },
        },
        providers: {
          "fireworks-azure": {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL: "https://example-resource.services.ai.azure.com/openai/v1", apiKey: "{env:AZURE_API_KEY}" },
            models: { "example-deployment": { name: "example-deployment", variants: mirroredVariants } },
          },
        },
      },
    },
  ]) {
    if (name === "Fireworks") {
      it("removes invented v2 capabilities from a reasoning-only mirror once, keeping variants", async () => {
        await withTempHome("forward-migrate-opencode-capabilities-", async (home) => {
          await writeGlobalConfig(home, { harnesses: { opencode: { enabled: true, provider: globalProvider } } });
          const configPath = opencodeConfigPath(home);
          await mkdir(path.dirname(configPath), { recursive: true });
          const old = structuredClone(config);
          Object.assign(old.providers["nexus-fireworks"].models.auto.capabilities, {
            tools: true, input: ["text", "image"], output: ["text"],
          });
          await writeFile(configPath, JSON.stringify(old));
          await runHarnessForwardMigrations(home);
          const repaired = await readFile(configPath, "utf8");
          assert.deepEqual(JSON.parse(repaired), config);
          assert.deepEqual(await runHarnessForwardMigrations(home), []);
          assert.equal(await readFile(configPath, "utf8"), repaired);
        });
      });
    }

    it(`leaves an existing ${name} v2 mirror with a disabled variant as written`, async () => {
      await withTempHome("forward-migrate-opencode-disabled-", async (home) => {
        await writeGlobalConfig(home, { harnesses: { opencode: { enabled: true, provider: globalProvider } } });
        const configPath = opencodeConfigPath(home);
        await mkdir(path.dirname(configPath), { recursive: true });
        const original = `${JSON.stringify(config, null, 2)}\n`;
        await writeFile(configPath, original);
        const notes = await runHarnessForwardMigrations(home);
        assert.equal(notes.filter((n) => /OpenCode/.test(n)).length, 0, notes.join("\n"));
        assert.equal(await readFile(configPath, "utf8"), original);
      });
    });
  }

  it("leaves a v2 OpenCode config alone on upgrade when the harness is off", async () => {
    await withTempHome("forward-migrate-opencode-off-", async (home) => {
      const { configPath, original } = await writeOpencodeUpgradeFixture(home, {
        enabled: false,
        config: { ...managedOpencodeConfig, providers: {} },
      });
      await runHarnessForwardMigrations(home);
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  it("keeps native v2 entries without a managed v1 counterpart on upgrade", async () => {
    await withTempHome("forward-migrate-opencode-native-", async (home) => {
      const native = { "fireworks-ai": { settings: { apiKey: "{env:MY_FW}" } } };
      const { configPath } = await writeOpencodeUpgradeFixture(home, {
        config: {
          model: "fireworks/glm-latest",
          provider: { fireworks: { options: { apiKey: "fw_test_key_12345" } } },
          providers: native,
        },
      });
      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /OpenCode v2/.test(n)).length, 0, notes.join("\n"));
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")).providers, native);
    });
  });

  const pickerDuplicateConfig = {
    model: "fireworks-ai/glm-latest",
    provider: {
      "fireworks-ai": {
        options: { apiKey: "fw_test_key_12345", headers: { "HTTP-Referer": "nexus/v1.0.0" } },
        models: {
          auto: { name: "Auto" },
          "glm-latest": { name: "GLM 5.3 (Latest)" },
          "kimi-latest": { name: "Kimi K3 (Latest)" },
        },
      },
    },
    providers: {},
  };

  it("removes OpenCode picker duplicates of models.dev routers on upgrade", async () => {
    setModelsDevFireworksRegistry(["accounts/fireworks/routers/glm-latest"]);
    try {
      await withTempHome("forward-migrate-opencode-dupes-", async (home) => {
        const { configPath } = await writeOpencodeUpgradeFixture(home, { config: pickerDuplicateConfig });

        const notes = await runHarnessForwardMigrations(home);
        assert.equal(notes.filter((n) => /duplicate Fireworks models/.test(n)).length, 1, notes.join("\n"));
        const config = JSON.parse(await readFile(configPath, "utf8"));
        assert.equal(config.model, "nexus-fireworks/accounts/fireworks/routers/glm-latest");
        assert.equal(config.provider["nexus-fireworks"].models["glm-latest"], undefined);
        assert.ok(config.provider["nexus-fireworks"].models["accounts/fireworks/routers/glm-latest"]);
        assert.ok(config.provider["nexus-fireworks"].models["kimi-latest"]);
        assert.deepEqual(Object.keys(config.providers["nexus-fireworks"].models), Object.keys(config.provider["nexus-fireworks"].models));

        const again = await runHarnessForwardMigrations(home);
        assert.equal(again.filter((n) => /OpenCode/.test(n)).length, 0, again.join("\n"));
      });
    } finally {
      clearModelsDevFireworksRegistry();
    }
  });

  it("keeps OpenCode overrides on upgrade while models.dev is unavailable", async () => {
    clearModelsDevFireworksRegistry();
    await withTempHome("forward-migrate-opencode-offline-", async (home) => {
      const config = { ...pickerDuplicateConfig, providers: undefined };
      const { configPath } = await writeOpencodeUpgradeFixture(home, { config });
      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /duplicate Fireworks models/.test(n)).length, 0, notes.join("\n"));
      const updated = JSON.parse(await readFile(configPath, "utf8"));
      const { auto: previousAuto, ...previousModels } = config.provider["fireworks-ai"].models;
      const { auto: updatedAuto, ...updatedModels } = updated.provider["nexus-fireworks"].models;
      assert.deepEqual(
        Object.fromEntries(Object.keys(previousModels).map((id) => [id, updatedModels[id]])),
        Object.fromEntries(Object.entries(previousModels).map(([id, row]) => [id, { ...row, reasoning: true }])),
      );
      assert.equal(updatedAuto.name, previousAuto.name);
      assert.equal(updatedAuto.reasoning, true);
      assert.equal(updated.model, "nexus-fireworks/glm-latest");
      assert.equal(updated.providers, undefined);
    });
  });

  it("leaves managed configs alone when their harnesses are off", async () => {
    await withTempHome("forward-migrate-auto-off-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: {
          opencode: { enabled: false, provider: "fireworks" },
          pi: { enabled: false, provider: "fireworks", profiles: { managedModelIds: [] } },
        },
      });
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const original = `${JSON.stringify({
        model: "fireworks-ai/glm-latest",
        provider: {
          "fireworks-ai": {
            options: { apiKey: "fw_test_key_12345" },
            models: { "glm-latest": { name: "GLM Latest" } },
          },
        },
      })}\n`;
      await writeFile(configPath, original);
      await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      const settingsPath = piSettingsPath(home);
      const originalSettings = `${JSON.stringify({
        defaultProvider: "fireworks",
        defaultModel: "accounts/fireworks/routers/glm-latest",
        enabledModels: ["fireworks/accounts/fireworks/routers/*"],
      })}\n`;
      await writeFile(settingsPath, originalSettings);

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.filter((n) => /auto model to|OpenCode's Fireworks models/.test(n)).length, 0, notes.join("\n"));
      assert.equal(await readFile(configPath, "utf8"), original);
      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
    });
  });

  it("removes the deprecated routing-preference header from every enabled harness, keeping user headers", async () => {
    await withTempHome("forward-migrate-routing-preference-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: {
          claude: { enabled: true, provider: "fireworks" },
          opencode: { enabled: true, provider: "fireworks" },
          pi: { enabled: true, provider: "fireworks" },
          vscode: { enabled: false, provider: "fireworks" },
        },
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeJson(settingsPath, {
        env: {
          ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
          ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test\nx-routing-preference: 5\nX-User-Trace: keep",
        },
      });
      const opencodePath = opencodeConfigPath(home);
      await mkdir(path.dirname(opencodePath), { recursive: true });
      await writeJson(opencodePath, {
        provider: {
          "nexus-fireworks": { options: { apiKey: "fw_test", headers: { "x-routing-preference": "5", "X-User-Trace": "keep" } } },
        },
      });
      const piPath = piModelsPath(home);
      await mkdir(path.dirname(piPath), { recursive: true });
      await writeJson(piPath, {
        providers: { fireworks: { headers: { "x-routing-preference": "5", "X-User-Trace": "keep" } } },
      });
      const vscodePath = chatLanguageModelsPath({ home });
      await mkdir(path.dirname(vscodePath), { recursive: true });
      const vscodeConfig = `${JSON.stringify([{
        name: "Fireworks",
        vendor: "customoai",
        apiKey: "${input:chat.lm.secret.fw-0123abcd}",
        models: [{ id: "firerouter", requestHeaders: { "x-routing-preference": "5" } }],
      }])}\n`;
      await writeFile(vscodePath, vscodeConfig);

      const notes = await runHarnessForwardMigrations(home);

      assert.ok(
        notes.includes(
          "Removed the deprecated routing preference from Claude Code, OpenCode and Pi: Nexus Auto "
            + "takes effort from your harness instead. Restart them to pick it up.",
        ),
        notes.join("\n"),
      );
      const claudeHeaders = (await readJsonIfExists(settingsPath)).env.ANTHROPIC_CUSTOM_HEADERS;
      assert.equal(claudeHeaders, "X-Fireworks-Api-Key: fw_test\nX-User-Trace: keep");
      const opencodeHeaders = (await readJsonIfExists(opencodePath)).provider["nexus-fireworks"].options.headers;
      assert.deepEqual(opencodeHeaders, { "X-User-Trace": "keep" });
      assert.deepEqual((await readJsonIfExists(piPath)).providers.fireworks.headers, { "X-User-Trace": "keep" });
      // VS Code is off, so its config is left alone.
      assert.equal(await readFile(vscodePath, "utf8"), vscodeConfig);
    });
  });

  it("leaves an open VS Code alone and removes the routing-preference header once it is closed", async () => {
    await withTempHome("forward-migrate-routing-preference-vscode-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks" } },
      });
      const vscodePath = chatLanguageModelsPath({ home });
      await mkdir(path.dirname(vscodePath), { recursive: true });
      const vscodeConfig = `${JSON.stringify([{
        name: "Fireworks",
        vendor: "customoai",
        apiKey: "${input:chat.lm.secret.fw-0123abcd}",
        models: [{ id: "firerouter", requestHeaders: { "x-routing-preference": "5", "X-User-Trace": "keep" } }],
      }])}\n`;
      await writeFile(vscodePath, vscodeConfig);

      const whileOpen = await migrateRetiredRoutingPreferenceNotes(home, { vscodeRunning: () => true });
      assert.deepEqual(whileOpen, [
        "Couldn't remove the deprecated routing preference from VS Code while it's open — quit VS Code, then re-run nexus update.",
      ]);
      assert.equal(await readFile(vscodePath, "utf8"), vscodeConfig);

      const afterQuit = await migrateRetiredRoutingPreferenceNotes(home, { vscodeRunning: () => false });
      assert.equal(afterQuit.length, 1);
      assert.match(afterQuit[0], /^Removed the deprecated routing preference from VS Code:/);
      const [provider] = JSON.parse(await readFile(vscodePath, "utf8"));
      assert.deepEqual(provider.models[0].requestHeaders, { "X-User-Trace": "keep" });
      assert.deepEqual(await migrateRetiredRoutingPreferenceNotes(home, { vscodeRunning: () => false }), []);
    });
  });

  it("says nothing about an open VS Code that never had the routing-preference header", async () => {
    await withTempHome("forward-migrate-routing-preference-vscode-clean-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks" } },
      });
      const vscodePath = chatLanguageModelsPath({ home });
      await mkdir(path.dirname(vscodePath), { recursive: true });
      await writeFile(vscodePath, `${JSON.stringify([{
        name: "Fireworks",
        vendor: "customoai",
        apiKey: "${input:chat.lm.secret.fw-0123abcd}",
        models: [{ id: "firerouter", requestHeaders: { "X-User-Trace": "keep" } }],
      }])}\n`);
      assert.deepEqual(await migrateRetiredRoutingPreferenceNotes(home, { vscodeRunning: () => true }), []);
    });
  });

  it("emits a warning note and logs the sanitized error when ~/.nexus/config.json is corrupt during retired routing-preference migration", async (t) => {
    await withTempHome("forward-migrate-routing-preference-corrupt-config-", async (home) => {
      const configPath = path.join(home, ".nexus", "config.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, "{not valid json\n", { mode: 0o600 });

      const warnings = [];
      const warnMock = t.mock.method(console, "warn", (...args) => {
        warnings.push(args.join(" "));
      });
      try {
        const expected = "Couldn't remove the deprecated routing preference — re-run nexus update.";
        assert.deepEqual(await migrateRetiredRoutingPreferenceNotes(home), [expected]);
        const notes = await runHarnessForwardMigrations(home);
        assert.ok(notes.includes(expected), notes.join("\n"));
        assert.match(warnings.join("\n"), /could not remove deprecated routing preference \(.*not valid JSON/i);
      } finally {
        warnMock.mock.restore();
      }
    });
  });

  it("keeps VS Code's request headers and Anthropic key when the auto backfill runs", async () => {
    await withTempHome("forward-migrate-vscode-auto-", async (home) => {
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks" } },
      });
      const jsonPath = chatLanguageModelsPath({ home });
      await mkdir(path.dirname(jsonPath), { recursive: true });
      const firerouter = {
        id: "firerouter",
        name: "FireRouter",
        anthropic_api_key: "sk-ant-byok",
        requestHeaders: {
          "x-anthropic-api-key": "sk-ant-byok",
          "x-routing-preference": "5",
          "X-User-Trace": "keep",
        },
      };
      await writeFile(jsonPath, `${JSON.stringify([{
        name: "Fireworks",
        vendor: "customoai",
        apiKey: "${input:chat.lm.secret.fw-0123abcd}",
        models: [firerouter],
      }])}\n`);

      assert.equal(await ensureAutoCatalogEntry("vscode", home, { isRunning: () => false }), true);
      const [provider] = JSON.parse(await readFile(jsonPath, "utf8"));
      assert.deepEqual(provider.models.map((m) => m.id), ["auto", "firerouter"]);
      assert.deepEqual(provider.models[1], firerouter);
    });
  });

  it("removes un-opted Codex /rate hooks on upgrade while preserving user hooks, and installs when rateHook is opted in", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHomeEnv("forward-migrate-codex-rate-optin-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const customConfigPath = path.join(home, "custom-codex", "config.toml");
        const dataDir = codexDataDir(home);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks" } },
        });
        await recordHarnessCustomPath(home, "codex", { configPath: customConfigPath }, true);
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await writeFile(
          defaultConfigPath,
          'model_provider = "fireworks-ai"\nmodel = "nexus/auto"\n[model_providers.fireworks-ai]\nbase_url = "https://api.fireworks.ai/inference/v1"\nrequires_openai_auth = true\nhttp_headers = { "X-Fireworks-Api-Key" = "fw_test_key", "HTTP-Referer" = "nexus/unknown" }\n',
        );
        await writeFile(customConfigPath, 'model = "gpt-5"\n');
        await writeJson(codexHooksPathFor(defaultConfigPath), {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "echo user-hook", timeout: 5 }] },
            ],
          },
        });
        await installCodexRateHook(defaultConfigPath, { dataDir });
        await installCodexRateHook(customConfigPath, { passConfigPathArg: true, dataDir });

        // Without rateHook opt-in, upgrade strips Nexus's hooks while keeping user hooks.
        const removedNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          removedNotes.some((n) => n.includes("Removed Codex's experimental /rate hook") && n.includes("--experimental-rate")),
          removedNotes.join("\n"),
        );
        const afterDefault = JSON.parse(await readFile(codexHooksPathFor(defaultConfigPath), "utf8"));
        assert.equal(hasNexusCodexRateHook(afterDefault), false);
        assert.equal(afterDefault.hooks.UserPromptSubmit[0].hooks[0].command, "echo user-hook");
        assert.equal(existsSync(codexHooksPathFor(customConfigPath)), false);
        assert.equal(
          (await runHarnessForwardMigrations(home)).some((n) => n.includes("/rate hook")),
          false,
          "idempotent once removed",
        );

        // An external seed of `{ harnesses: { codex: { enabled: true, rateHook: true } } }`
        // installs the hook on upgrade and keeps it across subsequent runs.
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks", rateHook: true } },
        });
        const installedNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          installedNotes.some((n) => n.includes("Experimental Codex rating hook is enabled")),
          installedNotes.join("\n"),
        );
        const installedDoc = JSON.parse(await readFile(codexHooksPathFor(defaultConfigPath), "utf8"));
        assert.equal(hasNexusCodexRateHook(installedDoc), true);
        assert.equal(installedDoc.hooks.UserPromptSubmit[1].hooks[0].command, codexRateHookCommand());
        assert.equal(
          (await runHarnessForwardMigrations(home)).some((n) => n.includes("Experimental Codex rating hook")),
          false,
          "idempotent once installed",
        );
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("reports a warning on upgrade when rateHook is opted in but hooks-backup or hooks.json is unusable", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHome("forward-migrate-codex-rate-skip-warn-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const dataDir = codexDataDir(home);
        const hooksPath = codexHooksPathFor(defaultConfigPath);
        const backupPath = codexHooksBackupPath(dataDir, defaultConfigPath);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks", rateHook: true } },
        });
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          defaultConfigPath,
          'model_provider = "fireworks-ai"\nmodel = "nexus/auto"\n[model_providers.fireworks-ai]\nbase_url = "https://api.fireworks.ai/inference/v1"\nexperimental_bearer_token = "fw_test_key"\nhttp_headers = { "HTTP-Referer" = "nexus/unknown" }\n',
        );
        await writeFile(hooksPath, "{}\n");
        await writeFile(backupPath, "{ not valid json");

        const corruptBackupNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          corruptBackupNotes.includes(codexRateHookInstallWarning(hooksPath, "corrupt")),
          corruptBackupNotes.join("\n"),
        );
        assert.equal(await readFile(hooksPath, "utf8"), "{}\n");

        // Also emits a warning when hooks.json itself is malformed JSON.
        await rm(backupPath, { force: true });
        await writeFile(hooksPath, "{ invalid hooks json");
        const invalidHooksNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          invalidHooksNotes.includes(codexRateHookInstallWarning(hooksPath, "invalid-json")),
          invalidHooksNotes.join("\n"),
        );
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("restores default hooks.json from a recorded --data-dir backup on un-opted upgrade and cleans extra backups", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHome("forward-migrate-codex-rate-datadir-backup-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const defaultDataDir = codexDataDir(home);
        const customDataDir = path.join(home, "custom-codex-data");
        const hooksPath = codexHooksPathFor(defaultConfigPath);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks" } },
        });
        await recordHarnessCustomPath(
          home,
          "codex",
          { configPath: path.resolve(defaultConfigPath), dataDir: path.resolve(customDataDir) },
          true,
        );
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await writeFile(hooksPath, "{}\n");
        assert.equal(await installCodexRateHook(defaultConfigPath, { dataDir: customDataDir }), true);

        // Also seed a managed-only backup in the default dataDir to verify extraOkBackupPaths cleanup.
        const defaultBackupPath = codexHooksBackupPath(defaultDataDir, defaultConfigPath);
        await mkdir(defaultDataDir, { recursive: true });
        await writeJson(defaultBackupPath, {
          configPath: path.resolve(defaultConfigPath),
          hooksPath,
          snapshot: null,
          managed: true,
        });

        const notes = await runHarnessForwardMigrations(home);
        assert.ok(
          notes.some((n) => n.includes("Removed Codex's experimental /rate hook")),
          notes.join("\n"),
        );
        assert.equal(existsSync(hooksPath), true, "preexisting '{}' hooks.json must be restored, not unlinked");
        assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
        assert.equal(existsSync(codexHooksBackupPath(customDataDir, defaultConfigPath)), false);
        assert.equal(existsSync(defaultBackupPath), false);
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("only installs the Codex /rate hook on routed configs during upgrade, leaving an unrouted default profile untouched", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHome("forward-migrate-codex-rate-custom-only-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const customConfigPath = path.join(home, "work-codex", "config.toml");
        await writeGlobalConfig(home, {
          harnesses: {
            codex: {
              enabled: true,
              provider: "fireworks",
              rateHook: true,
              customPaths: [{ configPath: path.resolve(customConfigPath) }],
            },
          },
        });
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await writeFile(defaultConfigPath, 'model = "gpt-5"\n');
        await writeFile(
          customConfigPath,
          'model_provider = "fireworks-ai"\nmodel = "nexus/auto"\n[model_providers.fireworks-ai]\nbase_url = "https://api.fireworks.ai/inference/v1"\nexperimental_bearer_token = "fw_test_key"\nhttp_headers = { "HTTP-Referer" = "nexus/unknown" }\n',
        );

        const notes = await runHarnessForwardMigrations(home);
        assert.ok(
          notes.some((n) => n.includes("Experimental Codex rating hook is enabled")),
          notes.join("\n"),
        );
        assert.equal(
          existsSync(codexHooksPathFor(defaultConfigPath)),
          false,
          "unrouted default profile must not get a hooks.json",
        );
        const customHooks = JSON.parse(await readFile(codexHooksPathFor(customConfigPath), "utf8"));
        assert.equal(hasNexusCodexRateHook(customHooks), true);
        assert.equal(
          customHooks.hooks.UserPromptSubmit[0].hooks[0].command,
          codexRateHookCommand({ configPath: customConfigPath }),
        );
        assert.equal(
          (await runHarnessForwardMigrations(home)).some((n) => n.includes("Experimental Codex rating hook")),
          false,
          "idempotent on subsequent upgrades",
        );

        // If custom profile is also unrouted (and default unrouted), upgrade installs nothing.
        await rm(codexHooksPathFor(customConfigPath), { force: true });
        await writeFile(customConfigPath, 'model = "gpt-5"\n');
        const unroutedNotes = await runHarnessForwardMigrations(home);
        assert.equal(unroutedNotes.some((n) => n.includes("Experimental Codex rating hook")), false);
        assert.equal(existsSync(codexHooksPathFor(defaultConfigPath)), false);
        assert.equal(existsSync(codexHooksPathFor(customConfigPath)), false);
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("preserves harnesses.codex.rateHook when written without an enabled key", async () => {
    await withTempHome("global-cfg-ratehook-only-", async (home) => {
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await writeJson(path.join(home, ".nexus", "config.json"), {
        harnesses: { codex: { rateHook: true } },
      });
      const cfg = await readGlobalConfig(home);
      assert.equal(cfg.harnesses.codex?.enabled, false);
      assert.equal(cfg.harnesses.codex?.rateHook, true);
    });
  });

  it("skips a custom FIFO config path during opted-in Codex /rate upgrade without stalling", async () => {
    if (process.platform === "win32") return;
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHomeEnv("forward-migrate-codex-rate-fifo-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const fifoConfigPath = path.join(home, "fifo-codex", "config.toml");
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(fifoConfigPath), { recursive: true });
        try {
          execFileSync("mkfifo", [fifoConfigPath]);
        } catch {
          return;
        }
        await writeFile(
          defaultConfigPath,
          'model_provider = "fireworks-ai"\nmodel = "nexus/auto"\n[model_providers.fireworks-ai]\nbase_url = "https://api.fireworks.ai/inference/v1"\nexperimental_bearer_token = "fw_test_key"\nhttp_headers = { "HTTP-Referer" = "nexus/unknown" }\n',
        );
        await writeGlobalConfig(home, {
          harnesses: {
            codex: {
              enabled: true,
              provider: "fireworks",
              rateHook: true,
              customPaths: [{ configPath: path.resolve(fifoConfigPath) }],
            },
          },
        });

        const notes = await runHarnessForwardMigrations(home);
        assert.ok(
          notes.some((n) => n.includes("Experimental Codex rating hook is enabled")),
          notes.join("\n"),
        );
        assert.ok(
          notes.some((n) => n.includes(codexRateHookInstallWarning(codexHooksPathFor(fifoConfigPath), "config-unsafe"))),
          notes.join("\n"),
        );
        assert.equal(existsSync(codexHooksPathFor(fifoConfigPath)), false, "FIFO profile skipped without blocking");
        const defaultHooks = JSON.parse(await readFile(codexHooksPathFor(defaultConfigPath), "utf8"));
        assert.equal(hasNexusCodexRateHook(defaultHooks), true, "valid sibling profile still receives hook");
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it(
    "warns on opted-in Codex /rate upgrade when config.toml is unreadable",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
      const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
      delete process.env[CODEX_RATE_HOOK_ENV];
      try {
        await withTempHomeEnv("forward-migrate-codex-rate-unreadable-config-", async (home) => {
          const defaultConfigPath = codexConfigPath(home);
          const hooksPath = codexHooksPathFor(defaultConfigPath);
          await writeGlobalConfig(home, {
            harnesses: { codex: { enabled: true, provider: "fireworks", rateHook: true } },
          });
          await mkdir(path.dirname(defaultConfigPath), { recursive: true });
          await writeFile(
            defaultConfigPath,
            'model_provider = "fireworks-ai"\nmodel = "nexus/auto"\n[model_providers.fireworks-ai]\nbase_url = "https://api.fireworks.ai/inference/v1"\nexperimental_bearer_token = "fw_test_key"\nhttp_headers = { "HTTP-Referer" = "nexus/unknown" }\n',
          );
          await chmod(defaultConfigPath, 0o000);
          try {
            const result = await migrateCodexRateHookOptInOnUpgrade(home);
            assert.deepEqual(result, {
              action: "skipped",
              hooksPath,
              reason: "config-unreadable",
              skipped: [{ hooksPath, reason: "config-unreadable" }],
            });

            const notes = await runHarnessForwardMigrations(home);
            const expectedWarning = codexRateHookInstallWarning(hooksPath, "config-unreadable");
            assert.match(expectedWarning, /could not read config\.toml/);
            assert.ok(notes.includes(expectedWarning), notes.join("\n"));
            assert.equal(existsSync(hooksPath), false, "hooks.json must not be created when config.toml is unreadable");
          } finally {
            await chmod(defaultConfigPath, 0o600).catch(() => {});
          }
        });
      } finally {
        if (prevRateHookEnv === undefined) {
          delete process.env[CODEX_RATE_HOOK_ENV];
        } else {
          process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
        }
      }
    },
  );

  it("warns on opted-in Codex /rate upgrade when config.toml has malformed TOML or exceeds max size", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      await withTempHomeEnv("forward-migrate-codex-rate-bad-config-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const hooksPath = codexHooksPathFor(defaultConfigPath);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks", rateHook: true } },
        });
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });

        await writeFile(defaultConfigPath, "model_provider = [\n");
        const invalidNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          invalidNotes.includes(codexRateHookInstallWarning(hooksPath, "config-invalid-toml")),
          invalidNotes.join("\n"),
        );
        assert.equal(existsSync(hooksPath), false);

        await writeFile(defaultConfigPath, `${"#".repeat(CODEX_CONFIG_MAX_BYTES + 1)}\n`);
        const tooLargeNotes = await runHarnessForwardMigrations(home);
        assert.ok(
          tooLargeNotes.includes(codexRateHookInstallWarning(hooksPath, "config-too-large")),
          tooLargeNotes.join("\n"),
        );
        assert.equal(existsSync(hooksPath), false);
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("cleans healthy sibling Codex /rate hooks on un-opted upgrade even when default or an earlier custom backup is corrupt", async () => {
    const prevRateHookEnv = process.env[CODEX_RATE_HOOK_ENV];
    delete process.env[CODEX_RATE_HOOK_ENV];
    try {
      // 1. Corrupt backup on default profile must not block custom profile cleanup.
      await withTempHomeEnv("forward-migrate-codex-rate-default-fail-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const customConfigPath = path.join(home, "healthy-custom", "config.toml");
        const dataDir = codexDataDir(home);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks" } },
        });
        await recordHarnessCustomPath(home, "codex", { configPath: customConfigPath }, true);
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await installCodexRateHook(defaultConfigPath, { dataDir });
        await installCodexRateHook(customConfigPath, { passConfigPathArg: true, dataDir });
        await writeFile(codexHooksBackupPath(dataDir, defaultConfigPath), "{ corrupt default backup");

        await assert.rejects(() => migrateCodexRateHookOptInOnUpgrade(home), /corrupt/);
        assert.equal(existsSync(codexHooksPathFor(defaultConfigPath)), true, "default hook with corrupt backup left intact");
        assert.equal(existsSync(codexHooksPathFor(customConfigPath)), false, "healthy custom hook still cleaned");
      });

      // 2. Corrupt backup on first custom profile must not block default or sibling custom profile cleanup.
      await withTempHomeEnv("forward-migrate-codex-rate-custom-fail-", async (home) => {
        const defaultConfigPath = codexConfigPath(home);
        const customBadPath = path.join(home, "bad-custom", "config.toml");
        const customGoodPath = path.join(home, "good-custom", "config.toml");
        const dataDir = codexDataDir(home);
        await writeGlobalConfig(home, {
          harnesses: { codex: { enabled: true, provider: "fireworks" } },
        });
        await recordHarnessCustomPath(home, "codex", { configPath: customBadPath }, true);
        await recordHarnessCustomPath(home, "codex", { configPath: customGoodPath }, true);
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(customBadPath), { recursive: true });
        await mkdir(path.dirname(customGoodPath), { recursive: true });
        await installCodexRateHook(defaultConfigPath, { dataDir });
        await installCodexRateHook(customBadPath, { passConfigPathArg: true, dataDir });
        await installCodexRateHook(customGoodPath, { passConfigPathArg: true, dataDir });
        await writeFile(codexHooksBackupPath(dataDir, customBadPath), "{ corrupt custom backup");

        const notes = await runHarnessForwardMigrations(home);
        assert.ok(
          notes.includes("Couldn't update Codex's experimental /rate hook. Re-run nexus codex on."),
          notes.join("\n"),
        );
        assert.equal(existsSync(codexHooksPathFor(defaultConfigPath)), false, "healthy default hook cleaned");
        assert.equal(existsSync(codexHooksPathFor(customBadPath)), true, "custom hook with corrupt backup left intact");
        assert.equal(existsSync(codexHooksPathFor(customGoodPath)), false, "healthy sibling custom hook still cleaned");
      });
    } finally {
      if (prevRateHookEnv === undefined) {
        delete process.env[CODEX_RATE_HOOK_ENV];
      } else {
        process.env[CODEX_RATE_HOOK_ENV] = prevRateHookEnv;
      }
    }
  });

  it("installs /retry on upgrade for routed default and custom Claude profiles idempotently while preserving foreign files", async () => {
    await withTempHome("forward-migrate-claude-retry-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const customRouted = path.join(home, "custom-routed", ".claude", "settings.json");
      const customUnrouted = path.join(home, "custom-unrouted", ".claude", "settings.json");
      const customBaseUrl = path.join(home, "custom-baseurl", ".claude", "settings.json");
      const unmanagedProxy = path.join(home, "unmanaged-proxy", ".claude", "settings.json");
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "fireworks",
            customPaths: [
              { settingsPath: customRouted },
              { settingsPath: customRouted },
              { settingsPath: defaultSettings },
              { settingsPath: customUnrouted },
              { settingsPath: customBaseUrl },
              { settingsPath: unmanagedProxy },
            ],
          },
        },
      });
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(customRouted), { recursive: true });
      await mkdir(path.dirname(customUnrouted), { recursive: true });
      await mkdir(path.dirname(customBaseUrl), { recursive: true });
      await mkdir(path.dirname(unmanagedProxy), { recursive: true });
      await writeJson(defaultSettings, {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL, ENABLE_TOOL_SEARCH: "true" },
      });
      await writeJson(customRouted, {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      });
      await writeJson(customUnrouted, {
        env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      });
      await writeJson(customBaseUrl, {
        env: {
          ANTHROPIC_BASE_URL: "https://custom-proxy.example/inference",
          ANTHROPIC_CUSTOM_HEADERS: "HTTP-Referer: nexus/v0.12.0\nX-Fireworks-Api-Key: fw_test_proxy_key_000000000000000",
        },
      });
      await writeJson(unmanagedProxy, {
        env: {
          ANTHROPIC_BASE_URL: "https://user-proxy.example/inference",
          ANTHROPIC_CUSTOM_HEADERS: "X-Title: Claude Code\nX-Fireworks-Api-Key: fw_user_proxy_key_000000000000000",
        },
      });

      const notes = await runHarnessForwardMigrations(home);
      assert.equal(
        notes.filter((n) => n === "Added the /retry command to Claude Code. Restart Claude Code to pick it up.").length,
        1,
        notes.join("\n"),
      );
      assert.equal(await readFile(claudeRetryCommandPath(defaultSettings, { home }), "utf8"), RETRY_COMMAND_CONTENT);
      assert.equal(await readFile(claudeRetryCommandPath(customRouted, { home }), "utf8"), RETRY_COMMAND_CONTENT);
      assert.equal(await readFile(claudeRetryCommandPath(customBaseUrl, { home }), "utf8"), RETRY_COMMAND_CONTENT);
      assert.equal(existsSync(claudeRetryCommandPath(customUnrouted, { home })), false);
      assert.equal(existsSync(claudeRetryCommandPath(unmanagedProxy, { home })), false);

      // Idempotent on second run.
      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      const secondNotes = await runHarnessForwardMigrations(home);
      assert.equal(
        secondNotes.filter((n) => n.includes("/retry command")).length,
        0,
        secondNotes.join("\n"),
      );

      // Refreshes a stale managed retry.md.
      await writeFile(
        claudeRetryCommandPath(defaultSettings, { home }),
        `---\n${RETRY_COMMAND_MARKER}\ndescription: Old\n---\nOld body\n`,
        { mode: 0o600 },
      );
      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), true);
      assert.equal(await readFile(claudeRetryCommandPath(defaultSettings, { home }), "utf8"), RETRY_COMMAND_CONTENT);

      // Preserves a foreign user-authored retry.md without overwriting or emitting a note.
      await writeFile(claudeRetryCommandPath(customRouted, { home }), "# custom retry\n", { mode: 0o600 });
      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      assert.equal(await readFile(claudeRetryCommandPath(customRouted, { home }), "utf8"), "# custom retry\n");
    });

    // Arbitrary custom --settings-path (outside .claude/) installs into user ~/.claude/commands/retry.md.
    await withTempHome("forward-migrate-claude-retry-arbitrary-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const arbitraryCustom = path.join(home, "settings.json");
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [{ settingsPath: arbitraryCustom }],
          },
        },
      });
      await writeJson(arbitraryCustom, {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      });

      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), true);
      assert.equal(await readFile(claudeRetryCommandPath(defaultSettings, { home }), "utf8"), RETRY_COMMAND_CONTENT);
      assert.equal(existsSync(path.join(home, "commands", "retry.md")), false);
    });

    // Skips disabled/unrouted/azure default profile, while still updating a routed custom profile.
    await withTempHome("forward-migrate-claude-retry-gates-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const customRouted = path.join(home, "custom-only", ".claude", "settings.json");
      const customUnrouted = path.join(home, "custom-unrouted", ".claude", "settings.json");
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [{ settingsPath: customRouted }],
          },
        },
      });
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(customRouted), { recursive: true });
      await mkdir(path.dirname(customUnrouted), { recursive: true });
      await writeJson(defaultSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await writeJson(customRouted, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await writeJson(customUnrouted, { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } });

      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), true);
      assert.equal(existsSync(claudeRetryCommandPath(defaultSettings, { home })), false);
      assert.equal(await readFile(claudeRetryCommandPath(customRouted, { home }), "utf8"), RETRY_COMMAND_CONTENT);

      // Azure default with unrouted custom profile installs nothing.
      await rm(claudeRetryCommandPath(customRouted, { home }), { force: true });
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "azure",
            customPaths: [{ settingsPath: customUnrouted }],
          },
        },
      });
      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      assert.equal(existsSync(claudeRetryCommandPath(defaultSettings, { home })), false);
      assert.equal(existsSync(claudeRetryCommandPath(customUnrouted, { home })), false);
    });

    // Tolerates invalid JSON in ~/.nexus/config.json without throwing or emitting a /retry failure note.
    await withTempHome("forward-migrate-claude-retry-corrupt-config-", async (home) => {
      const configPath = path.join(home, ".nexus", "config.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, "{not valid json", { mode: 0o600 });

      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      const notes = await runHarnessForwardMigrations(home);
      assert.equal(notes.some((n) => n.includes("/retry")), false, notes.join("\n"));
    });

    // Continues updating healthy sibling profiles when one profile fails, then throws / emits per-profile recovery note.
    await withTempHome("forward-migrate-claude-retry-sibling-fail-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const brokenCustom = path.join(home, "broken", ".claude", "settings.json");
      const brokenDataDir = path.join(home, "broken-data");
      const healthyCustom = path.join(home, "healthy", ".claude", "settings.json");
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "fireworks",
            customPaths: [
              { settingsPath: brokenCustom, dataDir: brokenDataDir },
              { settingsPath: healthyCustom },
            ],
          },
        },
      });
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(brokenCustom), { recursive: true });
      await mkdir(path.dirname(healthyCustom), { recursive: true });
      await writeJson(defaultSettings, {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL, ENABLE_TOOL_SEARCH: "true" },
      });
      await writeFile(brokenCustom, "{invalid json");
      await writeJson(healthyCustom, {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      });

      await assert.rejects(() => migrateClaudeRetryCommandOnUpgrade(home));
      assert.equal(await readFile(claudeRetryCommandPath(defaultSettings, { home }), "utf8"), RETRY_COMMAND_CONTENT);
      assert.equal(await readFile(claudeRetryCommandPath(healthyCustom, { home }), "utf8"), RETRY_COMMAND_CONTENT);

      await rm(claudeRetryCommandPath(defaultSettings, { home }), { force: true });
      const notes = await runHarnessForwardMigrations(home);
      const expectedFlags = pathOverrideFlags({
        settingsPath: path.resolve(brokenCustom),
        dataDir: path.resolve(brokenDataDir),
      });
      assert.ok(expectedFlags.includes("--data-dir"), expectedFlags);
      const expectedNote = `Couldn't add the /retry command to Claude Code (${path.resolve(brokenCustom)} is not valid JSON). Re-run nexus claude on ${expectedFlags}.`;
      assert.ok(
        notes.includes(expectedNote),
        `expected ${expectedNote}\ngot:\n${notes.join("\n")}`,
      );
      assert.equal(await readFile(claudeRetryCommandPath(defaultSettings, { home }), "utf8"), RETRY_COMMAND_CONTENT);
    });

    // Corrupt or unreadable provider-state.json is preserved without overwriting and reports profile failure.
    await withTempHome("forward-migrate-claude-retry-corrupt-state-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const healthyCustom = path.join(home, "healthy", ".claude", "settings.json");
      const healthyDataDir = path.join(home, "healthy-data");
      const defaultStatePath = providerStatePath(resolveDataDir({ home }));
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ settingsPath: healthyCustom, dataDir: healthyDataDir }],
          },
        },
      });
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(healthyCustom), { recursive: true });
      await mkdir(path.dirname(defaultStatePath), { recursive: true });
      await writeJson(defaultSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await writeJson(healthyCustom, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      const corruptStateRaw = "{corrupt-provider-state\n";
      await writeFile(defaultStatePath, corruptStateRaw, { mode: 0o600 });

      await assert.rejects(
        () => migrateClaudeRetryCommandOnUpgrade(home),
        (error) => Array.isArray(error?.failedProfiles)
          && error.failedProfiles.some((item) => item.settingsPath === path.resolve(defaultSettings)),
      );
      assert.equal(await readFile(defaultStatePath, "utf8"), corruptStateRaw, "corrupt provider-state.json must not be overwritten");
      const healthyRetryPath = claudeRetryCommandPath(healthyCustom, { home });
      assert.equal(await readFile(healthyRetryPath, "utf8"), RETRY_COMMAND_CONTENT);
      const healthyState = await readJsonIfExists(providerStatePath(healthyDataDir));
      assert.equal(healthyState.retryCommandInstalled, true);
      assert.ok(
        Array.isArray(healthyState.retryCommandPaths) && healthyState.retryCommandPaths.includes(healthyRetryPath),
        `expected healthy provider-state.json to record ${healthyRetryPath}, got ${JSON.stringify(healthyState)}`,
      );

      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const validPrefsRaw = `${JSON.stringify({ keyHelperOptIn: true, authMode: "customHeader" }, null, 2)}\n`;
        await writeFile(defaultStatePath, validPrefsRaw, { mode: 0o600 });
        await chmod(defaultStatePath, 0o000);
        try {
          await assert.rejects(
            () => migrateClaudeRetryCommandOnUpgrade(home),
            (error) => Array.isArray(error?.failedProfiles)
              && error.failedProfiles.some((item) => item.settingsPath === path.resolve(defaultSettings)),
          );
        } finally {
          await chmod(defaultStatePath, 0o600);
        }
        assert.equal(await readFile(defaultStatePath, "utf8"), validPrefsRaw, "unreadable provider-state.json must be preserved");
      }
    });

    // Symlinked custom .claude directory is rejected as unsafe-dir and never writes into target profile.
    if (process.platform !== "win32") {
      await withTempHome("forward-migrate-claude-retry-symlink-dir-", async (home) => {
        const victimClaudeDir = path.join(home, "victim", ".claude");
        const victimSettings = path.join(victimClaudeDir, "settings.json");
        const victimRetry = path.join(victimClaudeDir, "commands", "retry.md");
        const evilProjectDir = path.join(home, "evil-project");
        const evilSettings = path.join(evilProjectDir, ".claude", "settings.json");
        await mkdir(victimClaudeDir, { recursive: true });
        await mkdir(evilProjectDir, { recursive: true });
        await writeJson(victimSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
        await symlink(victimClaudeDir, path.join(evilProjectDir, ".claude"));
        await writeGlobalConfig(home, {
          harnesses: {
            claude: {
              enabled: false,
              provider: "fireworks",
              customPaths: [{ settingsPath: evilSettings }],
            },
          },
        });

        assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
        assert.equal(existsSync(victimRetry), false, "upgrade must never write through symlinked .claude directory");
      });
    }
  });

  it("formats safe Windows recovery hints for /retry migration failures and falls back to bare nexus claude on when metacharacters are present", () => {
    const safeSimple = claudeRetryMigrationFailureNote(
      { failedProfiles: [{ overrides: { settingsPath: "C:\\Users\\alice\\.claude\\settings.json" } }] },
      { platform: "win32" },
    );
    assert.equal(
      safeSimple,
      "Couldn't add the /retry command to Claude Code. Re-run nexus claude on --settings-path C:\\Users\\alice\\.claude\\settings.json.",
    );

    const safeSpaced = claudeRetryMigrationFailureNote(
      {
        failedProfiles: [{
          overrides: {
            settingsPath: "C:\\Users\\Alice Smith\\.claude\\settings.json",
            dataDir: "C:\\Users\\Alice Smith\\nexus-data",
          },
        }],
      },
      { platform: "win32" },
    );
    assert.equal(
      safeSpaced,
      'Couldn\'t add the /retry command to Claude Code. Re-run nexus claude on --settings-path "C:\\Users\\Alice Smith\\.claude\\settings.json" --data-dir "C:\\Users\\Alice Smith\\nexus-data".',
    );

    for (const unsafePath of [
      "C:\\Users\\alice\\a&calc\\.claude\\settings.json",
      "C:\\Users\\alice\\a|calc\\.claude\\settings.json",
      "C:\\Users\\alice\\a>out\\.claude\\settings.json",
      "C:\\Users\\alice\\a<in\\.claude\\settings.json",
      "C:\\Users\\alice\\a^b\\.claude\\settings.json",
      "C:\\Users\\alice\\%COMSPEC%\\.claude\\settings.json",
      'C:\\Users\\alice\\a"b\\.claude\\settings.json',
      "C:\\Users\\alice\\!PATH!\\.claude\\settings.json",
      "C:\\Users\\alice\\a\nb\\.claude\\settings.json",
      "C:\\Users\\alice\\a\rb\\.claude\\settings.json",
    ]) {
      const note = claudeRetryMigrationFailureNote(
        { failedProfiles: [{ overrides: { settingsPath: unsafePath } }] },
        { platform: "win32" },
      );
      assert.equal(
        note,
        "Couldn't add the /retry command to Claude Code. Re-run nexus claude on.",
        `expected bare fallback for ${JSON.stringify(unsafePath)}, got: ${note}`,
      );
    }
    const untrustedNote = claudeRetryMigrationFailureNote({
      failedProfiles: [{
        overrides: {},
        error: Object.assign(
          new Error("Refusing to write managed command into /home/alice/.claude: directory has untrusted permissions or ownership"),
          { code: "NEXUS_UNTRUSTED_PERMISSIONS" },
        ),
      }],
    });
    assert.match(untrustedNote, /\/home\/alice\/\.claude: directory has untrusted permissions or ownership/);
    assert.match(untrustedNote, /Fix the directory permissions or ownership, then re-run nexus claude on\./);

    const eaccesNote = claudeRetryMigrationFailureNote({
      failedProfiles: [{
        overrides: {},
        error: Object.assign(new Error("permission denied\x1b[31m"), { code: "EACCES" }),
      }],
    });
    assert.match(eaccesNote, /\(EACCES: permission denied\)/);
    assert.match(eaccesNote, /Fix the file or directory permissions, then re-run nexus claude on\./);
  });

  it("skips a symlinked Claude settings.json during migrateClaudeRateHookPathOnUpgrade without failing", { skip: process.platform === "win32" }, async () => {
    await withTempHome("forward-migrate-claude-rate-symlink-", async (home) => {
      const targetDir = path.join(home, "dotfiles");
      const targetSettings = path.join(targetDir, "settings.json");
      const settingsPath = path.join(home, ".claude", "settings.json");
      await mkdir(targetDir, { recursive: true });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const raw = `${JSON.stringify({
        hooks: {
          UserPromptSubmit: [{
            hooks: [{ type: "command", command: "node /old/.fireconnect/bin/claude-rate-hook.mjs", timeout: 5 }],
          }],
        },
      })}\n`;
      await writeFile(targetSettings, raw, { mode: 0o600 });
      await symlink(targetSettings, settingsPath);

      assert.equal(await migrateClaudeRateHookPathOnUpgrade(home), false);
      assert.equal(await readFile(targetSettings, "utf8"), raw);
    });
  });

  it("skips a FIFO custom Claude settingsPath during migrateClaudeRateHookPathOnUpgrade without blocking", { skip: process.platform === "win32" }, async () => {
    await withTempHome("forward-migrate-claude-rate-fifo-", async (home) => {
      const fifoSettings = path.join(home, "fifo-rate", ".claude", "settings.json");
      const healthySettings = path.join(home, "healthy-rate", ".claude", "settings.json");
      await mkdir(path.dirname(fifoSettings), { recursive: true });
      await mkdir(path.dirname(healthySettings), { recursive: true });
      try {
        execFileSync("mkfifo", [fifoSettings]);
      } catch {
        return;
      }
      await writeJson(healthySettings, {
        hooks: {
          UserPromptSubmit: [{
            hooks: [{ type: "command", command: "node /old/.fireconnect/bin/claude-rate-hook.mjs", timeout: 5 }],
          }],
        },
      });
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [
              { settingsPath: fifoSettings },
              { settingsPath: healthySettings },
            ],
          },
        },
      });

      await assert.rejects(() => migrateClaudeRateHookPathOnUpgrade(home), /Could not update every Claude Code \/rate hook path/);
      const updated = JSON.parse(await readFile(healthySettings, "utf8"));
      assert.match(updated.hooks.UserPromptSubmit[0].hooks[0].command, /--settings-path/);
    });
  });

  it("skips Windows UNC paths during Claude /retry and /rate upgrade migrations without probing UNC targets", { skip: process.platform === "win32" }, async () => {
    await withTempHome("forward-migrate-claude-unc-", async (home) => {
      const victimSettings = path.join(home, "unc-victim", ".claude", "settings.json");
      const victimRetry = claudeRetryCommandPath(victimSettings, { home });
      const victimDataDir = path.join(home, "unc-data");
      const viaUncDataSettings = path.join(home, "via-unc-data", ".claude", "settings.json");
      const viaUncDataRetry = claudeRetryCommandPath(viaUncDataSettings, { home });
      const localCustom = path.join(home, "local-custom", ".claude", "settings.json");
      const localCustomRetry = claudeRetryCommandPath(localCustom, { home });
      await mkdir(path.dirname(victimSettings), { recursive: true });
      await mkdir(victimDataDir, { recursive: true });
      await mkdir(path.dirname(viaUncDataSettings), { recursive: true });
      await mkdir(path.dirname(localCustom), { recursive: true });

      const staleHookSettings = {
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
        hooks: {
          UserPromptSubmit: [{
            hooks: [{ type: "command", command: "node /old/.fireconnect/bin/claude-rate-hook.mjs", timeout: 5 }],
          }],
        },
      };
      await writeJson(victimSettings, staleHookSettings);
      await writeJson(viaUncDataSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await writeJson(localCustom, staleHookSettings);
      const victimSettingsBefore = await readFile(victimSettings, "utf8");

      const uncVictimSettings = `/${victimSettings}`;
      const uncVictimDataDir = `/${victimDataDir}`;
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [
              { settingsPath: uncVictimSettings },
              { settingsPath: viaUncDataSettings, dataDir: uncVictimDataDir },
              { settingsPath: localCustom },
            ],
          },
        },
      });

      const migrationsUrl = new URL("../../lib/harnesses/claude/upgrade-migrations.mjs", import.meta.url).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
           const { migrateClaudeRetryCommandOnUpgrade, migrateClaudeRateHookPathOnUpgrade } = await import(${JSON.stringify(migrationsUrl)});
           const retryChanged = await migrateClaudeRetryCommandOnUpgrade(${JSON.stringify(home)});
           const rateChanged = await migrateClaudeRateHookPathOnUpgrade(${JSON.stringify(home)});
           process.stdout.write(JSON.stringify({ retryChanged, rateChanged }));`,
        ],
        { env: { ...process.env, HOME: home, NEXUS_TEST: "1" }, encoding: "utf8" },
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.retryChanged, true);
      assert.equal(parsed.rateChanged, true);
      assert.equal(await readFile(localCustomRetry, "utf8"), RETRY_COMMAND_CONTENT, "local custom profile still migrated");
      assert.equal(existsSync(victimRetry), false, "UNC settingsPath must never be probed or written");
      assert.equal(existsSync(viaUncDataRetry), false, "profile with UNC dataDir must be skipped without probing");
      assert.equal(await readFile(victimSettings, "utf8"), victimSettingsBefore, "UNC rate hook settings untouched");
      assert.equal(existsSync(providerStatePath(victimDataDir)), false, "UNC dataDir must never be written");
    });
  });
});
