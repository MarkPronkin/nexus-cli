import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  addFireworksProvider,
  buildModelEntry,
  FIRECONNECT_PROVIDER_NAME,
  makeFireconnectSecretId,
  VSCODE_FIREWORKS_MODEL_URL,
} from "../../../lib/harnesses/vscode/core.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  migrateVscodeFirerouterOnUpgrade,
  migrateVscodeResponsesApiType,
  MAX_UPGRADE_PROFILE_BYTES,
  migrateVscodeReasoningEffortOnUpgrade,
  migrateVscodeThinkingOnUpgrade,
  planReasoningEffortBackfill,
  planThinkingBackfill,
  vscodeReasoningEffortMigrationNote,
  vscodeReasoningEffortSkippedNote,
  vscodeThinkingMigrationNote,
  vscodeThinkingSkippedNote,
} from "../../../lib/harnesses/vscode/upgrade-migrations.mjs";
import { pathOverrideFlags } from "../../../lib/harness/context.mjs";
import { MigrationSkippedError } from "../../../lib/system/migration-skip.mjs";
import { appUserDataDir } from "../../../lib/io/user-data-dir.mjs";
import { detectVscodeInstall } from "../../../lib/harnesses/vscode/install.mjs";
import { isolatedProfileEnv, withIsolatedProfileEnv, withTempHome } from "../../helpers.mjs";

/** A non-fireconnect provider (user-managed) to prove ownership scoping. */
function userProvider(name = "MyOther") {
  return {
    name,
    vendor: "customendpoint",
    apiType: "chat-completions",
    apiKey: "${input:chat.lm.secret.user-managed-id}",
    models: [{ id: "other-model", name: "Other", url: "https://other.example", toolCalling: false, vision: false, maxInputTokens: 8000, maxOutputTokens: 2000 }],
  };
}

async function readJson(p) {
  return JSON.parse(await readFile(p, "utf8"));
}

describe("migrateVscodeResponsesApiType", () => {
  const legacyProvider = (secretId) => ({
    name: FIRECONNECT_PROVIDER_NAME,
    vendor: "customendpoint",
    apiType: "responses",
    apiKey: `\${input:${secretId}}`,
    models: [buildModelEntry("accounts/fireworks/routers/glm-latest")],
  });

  it("flips the fireconnect provider to chat-completions, leaving user providers alone", async () => {
    await withTempHome("vscode-migrate-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const secretId = makeFireconnectSecretId();
      await writeFile(vscodePath, `${JSON.stringify([userProvider(), legacyProvider(secretId)])}\n`);

      const migrated = await migrateVscodeResponsesApiType(home, { vscodePath, isRunning: () => false });
      assert.equal(migrated, true);

      const arr = await readJson(vscodePath);
      assert.deepEqual(arr[0], userProvider());
      assert.equal(arr[1].apiType, "chat-completions");
      assert.equal(arr[1].apiKey, `\${input:${secretId}}`);
      assert.equal(arr[1].models[0].id, "glm-latest");
    });
  });

  it("no-ops when the provider is already chat-completions or absent", async () => {
    await withTempHome("vscode-migrate-noop-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const secretId = makeFireconnectSecretId();
      const original = `${JSON.stringify(
        addFireworksProvider([], { secretId, models: [buildModelEntry("accounts/fireworks/routers/glm-latest")] }),
      )}\n`;
      await writeFile(vscodePath, original);

      assert.equal(await migrateVscodeResponsesApiType(home, { vscodePath, isRunning: () => false }), false);
      assert.equal(await readFile(vscodePath, "utf8"), original);

      await writeFile(vscodePath, `${JSON.stringify([userProvider()])}\n`);
      assert.equal(await migrateVscodeResponsesApiType(home, { vscodePath, isRunning: () => false }), false);
    });
  });

  it("skips while VS Code is running", async () => {
    await withTempHome("vscode-migrate-running-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const original = `${JSON.stringify([legacyProvider(makeFireconnectSecretId())])}\n`;
      await writeFile(vscodePath, original);

      await assert.rejects(
        migrateVscodeResponsesApiType(home, { vscodePath, isRunning: () => true }),
        /VS Code is running/,
      );
      assert.equal(await readFile(vscodePath, "utf8"), original);
    });
  });
});

describe("migrateVscodeFirerouterOnUpgrade", () => {
  const providerWith = (models) => ({
    name: FIRECONNECT_PROVIDER_NAME,
    vendor: "customendpoint",
    apiType: "chat-completions",
    apiKey: `\${input:${makeFireconnectSecretId()}}`,
    models,
  });

  async function seed(home, vscodePath, models, { enabled = true } = {}) {
    await writeGlobalConfig(home, {
      harnesses: { vscode: { enabled, provider: "fireworks" } },
    });
    await writeFile(vscodePath, `${JSON.stringify([userProvider(), providerWith(models)])}\n`);
  }

  it("drops FireRouter rows and keeps everything else, then no-ops", async () => {
    await withTempHome("vscode-firerouter-migrate-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await seed(home, vscodePath, [
        buildModelEntry("firerouter"),
        buildModelEntry("accounts/fireworks/routers/glm-latest"),
        buildModelEntry("firerouter/opus"),
      ]);

      assert.equal(await migrateVscodeFirerouterOnUpgrade(home, { vscodePath, isRunning: () => false }), true);
      const arr = await readJson(vscodePath);
      assert.deepEqual(arr[0], userProvider());
      assert.deepEqual(arr[1].models.map((m) => m.id), ["glm-latest"]);

      assert.equal(await migrateVscodeFirerouterOnUpgrade(home, { vscodePath, isRunning: () => false }), false);
    });
  });

  it("skips while running and when the harness is off", async () => {
    await withTempHome("vscode-firerouter-migrate-off-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await seed(home, vscodePath, [buildModelEntry("firerouter")]);
      const original = await readFile(vscodePath, "utf8");
      await assert.rejects(
        migrateVscodeFirerouterOnUpgrade(home, { vscodePath, isRunning: () => true }),
        /VS Code is running/,
      );
      assert.equal(await readFile(vscodePath, "utf8"), original);

      await seed(home, vscodePath, [buildModelEntry("firerouter")], { enabled: false });
      assert.equal(await migrateVscodeFirerouterOnUpgrade(home, { vscodePath, isRunning: () => false }), false);
    });
  });
});

/** The report fields of a thinking-migration result (`commands` checked separately). */
function reported(result) {
  return result && { updated: result.updated, failed: result.failed, stillResponses: result.stillResponses };
}

describe("migrateVscodeThinkingOnUpgrade", () => {
  const FOUNDRY_URL = "https://example-resource.services.ai.azure.com/openai/v1";
  const legacyRow = (id, url = VSCODE_FIREWORKS_MODEL_URL) => ({
    id,
    name: id,
    url,
    toolCalling: true,
    vision: false,
    requestHeaders: { "X-Title": "VS Code Chat" },
  });
  const providerWith = (models) => ({
    name: FIRECONNECT_PROVIDER_NAME,
    vendor: "customendpoint",
    apiType: "chat-completions",
    apiKey: `\${input:${makeFireconnectSecretId()}}`,
    models,
  });
  const profilePath = (home, folder) => path.join(
    appUserDataDir(home, folder, { env: isolatedProfileEnv(home) }),
    "User",
    "chatLanguageModels.json",
  );

  async function writeModels(filePath, provider) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, `${JSON.stringify([userProvider(), provider])}\n`);
  }

  /**
   * The standard profile folder VS Code detection picks on this host, and the
   * other one — never assume Stable is the default (an Insiders-only machine
   * detects Insiders).
   */
  const standardFolders = (home) => {
    const detected = detectVscodeInstall(undefined, { env: isolatedProfileEnv(home), home })?.folder || "Code";
    return { detected, other: detected === "Code" ? "Code - Insiders" : "Code" };
  };

  /** Run with the temp home's profile env, so no path resolves to the real one. */
  function inHome(prefix, fn) {
    return withTempHome(prefix, (home) => withIsolatedProfileEnv(home, () => fn(home)));
  }

  it("marks Fireworks rows missing the key and keeps explicit values and other endpoints, then no-ops", async () => {
    await inHome("vscode-thinking-migrate-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      const explicitOff = { ...legacyRow("example-router-latest"), thinking: false };
      const elsewhere = legacyRow("example-other", "https://other.example/v1");
      await writeModels(vscodePath, providerWith([
        legacyRow("example-model"),
        legacyRow("glm-latest"),
        explicitOff,
        elsewhere,
      ]));

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      const arr = await readJson(vscodePath);
      assert.deepEqual(arr[0], userProvider());
      assert.deepEqual(arr[1].models, [
        { ...legacyRow("example-model"), thinking: true },
        { ...legacyRow("glm-latest"), thinking: true },
        explicitOff,
        elsewhere,
      ]);

      const after = await readFile(vscodePath, "utf8");
      assert.equal(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }), false);
      assert.equal(await readFile(vscodePath, "utf8"), after);
    });
  });

  it("covers the Insiders profile and recorded --vscode-path files", async () => {
    await inHome("vscode-thinking-migrate-paths-", async (home) => {
      const insiders = profilePath(home, "Code - Insiders");
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks", customPaths: [{ vscodePath: custom }] } },
      });
      await writeModels(insiders, providerWith([legacyRow("glm-latest")]));
      await writeModels(custom, providerWith([legacyRow("example-model")]));

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 2, failed: [], stillResponses: [] });
      assert.equal((await readJson(insiders))[1].models[0].thinking, true);
      assert.equal((await readJson(custom))[1].models[0].thinking, true);
    });
  });

  it("visits a recorded --vscode-path even when the default profile isn't enabled", async () => {
    await inHome("vscode-thinking-migrate-custom-only-", async (home) => {
      const standard = profilePath(home, "Code");
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: false, provider: "fireworks", customPaths: [{ vscodePath: custom }] } },
      });
      await writeModels(standard, providerWith([legacyRow("glm-latest")]));
      await writeModels(custom, providerWith([legacyRow("example-model")]));
      const standardRaw = await readFile(standard, "utf8");

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      assert.equal(await readFile(standard, "utf8"), standardRaw);
      assert.equal((await readJson(custom))[1].models[0].thinking, true);
    });
  });

  it("no-ops for a Microsoft Foundry provider, a disabled harness, or no provider", async () => {
    await inHome("vscode-thinking-migrate-noop-", async (home) => {
      const vscodePath = profilePath(home, "Code");
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      await writeModels(vscodePath, providerWith([legacyRow("test-deployment", FOUNDRY_URL)]));
      const azure = await readFile(vscodePath, "utf8");
      assert.equal(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }), false);
      assert.equal(await readFile(vscodePath, "utf8"), azure);

      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: false, provider: "fireworks" } } });
      await writeModels(vscodePath, providerWith([legacyRow("glm-latest")]));
      assert.equal(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }), false);

      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      await writeFile(vscodePath, `${JSON.stringify([userProvider()])}\n`);
      assert.equal(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }), false);
    });
  });

  it("reports an unreadable profile and still migrates the others", async () => {
    await inHome("vscode-thinking-migrate-malformed-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const stable = profilePath(home, "Code");
      const insiders = profilePath(home, "Code - Insiders");
      await mkdir(path.dirname(stable), { recursive: true });
      await writeFile(stable, "[{");
      await writeModels(insiders, providerWith([legacyRow("glm-latest")]));

      const result = await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false });
      assert.deepEqual(reported(result), { updated: 1, failed: [path.resolve(stable)], stillResponses: [] });
      assert.equal(await readFile(stable, "utf8"), "[{");
      assert.equal((await readJson(insiders))[1].models[0].thinking, true);
      const note = vscodeThinkingMigrationNote(result);
      assert.match(note, /now sends earlier reasoning back/);
      assert.ok(note.includes(`Couldn't update ${path.resolve(stable)}`), note);
    });
  });

  it("a provider with a non-array models field doesn't stop the other profiles", async () => {
    await inHome("vscode-thinking-migrate-bad-models-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const stable = profilePath(home, "Code");
      const insiders = profilePath(home, "Code - Insiders");
      await writeModels(stable, { ...providerWith([]), models: {} });
      const stableRaw = await readFile(stable, "utf8");
      await writeModels(insiders, providerWith([legacyRow("glm-latest")]));

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      assert.equal(await readFile(stable, "utf8"), stableRaw);
      assert.equal((await readJson(insiders))[1].models[0].thinking, true);
    });
  });

  it("refuses a FIFO without opening it", { skip: process.platform === "win32" }, async () => {
    await inHome("vscode-thinking-migrate-fifo-", async (home) => {
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      await mkdir(path.dirname(custom), { recursive: true });
      const made = spawnSync("mkfifo", [custom]);
      assert.equal(made.status, 0, String(made.stderr));
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: false, provider: "fireworks", customPaths: [{ vscodePath: custom }] } },
      });
      // Opening a FIFO with no writer would block forever; the stat check
      // must reject it first.
      assert.deepEqual(
        reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })),
        { updated: 0, failed: [path.resolve(custom)], stillResponses: [] },
      );
    });
  });

  it("marks Fireworks rows even when a Foundry row comes first", async () => {
    await inHome("vscode-thinking-migrate-mixed-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      const foundry = legacyRow("test-deployment", FOUNDRY_URL);
      await writeModels(vscodePath, providerWith([foundry, legacyRow("glm-latest")]));

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      assert.deepEqual((await readJson(vscodePath))[1].models, [foundry, { ...legacyRow("glm-latest"), thinking: true }]);
    });
  });

  it("visits the standard profiles when VS Code's recorded provider is Microsoft Foundry", async () => {
    await inHome("vscode-thinking-migrate-azure-recorded-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "azure" } } });
      const insiders = profilePath(home, "Code - Insiders");
      await writeModels(insiders, providerWith([legacyRow("glm-latest")]));

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      assert.equal((await readJson(insiders))[1].models[0].thinking, true);
    });
  });

  it("moves a legacy Responses provider to chat-completions along with the flag", async () => {
    await inHome("vscode-thinking-migrate-responses-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const insiders = profilePath(home, "Code - Insiders");
      await writeModels(insiders, { ...providerWith([legacyRow("glm-latest")]), apiType: "responses" });

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      const provider = (await readJson(insiders))[1];
      assert.equal(provider.apiType, "chat-completions");
      assert.equal(provider.models[0].thinking, true);
    });
  });

  it("updates a linked profile's target and keeps the link", { skip: process.platform === "win32" }, async () => {
    await inHome("vscode-thinking-migrate-symlink-", async (home) => {
      const shared = path.join(home, "shared", "chatLanguageModels.json");
      const link = path.join(home, "custom", "chatLanguageModels.json");
      await writeModels(shared, providerWith([legacyRow("glm-latest")]));
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(shared, link);
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: false, provider: "fireworks", customPaths: [{ vscodePath: link }, { vscodePath: shared }] } },
      });

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      assert.equal((await lstat(link)).isSymbolicLink(), true);
      assert.equal((await readJson(shared))[1].models[0].thinking, true);
    });
  });

  it("keeps a mixed Responses provider on Responses and reports it instead of claiming success", async () => {
    await inHome("vscode-thinking-migrate-mixed-responses-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, standardFolders(home).detected);
      const foundry = legacyRow("test-deployment", FOUNDRY_URL);
      await writeModels(vscodePath, { ...providerWith([foundry, legacyRow("glm-latest")]), apiType: "responses" });

      const result = await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false });
      assert.deepEqual(reported(result), { updated: 0, failed: [], stillResponses: [path.resolve(vscodePath)] });
      const provider = (await readJson(vscodePath))[1];
      assert.equal(provider.apiType, "responses");
      assert.deepEqual(provider.models, [foundry, { ...legacyRow("glm-latest"), thinking: true }]);
      const note = vscodeThinkingMigrationNote(result);
      assert.equal(/now sends earlier reasoning back/.test(note), false, note);
      assert.match(note, /still uses the Responses API/);
      // The detected default profile needs no flags (nothing to quote).
      assert.ok(note.includes("run `nexus vscode` to move it to Chat Completions"), note);
    });
  });

  it("moves an all-Fireworks Responses provider off Responses even when every row is already marked", async () => {
    await inHome("vscode-thinking-migrate-premarked-responses-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const insiders = profilePath(home, "Code - Insiders");
      const marked = { ...legacyRow("glm-latest"), thinking: true };
      await writeModels(insiders, { ...providerWith([marked]), apiType: "responses" });

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      const provider = (await readJson(insiders))[1];
      assert.equal(provider.apiType, "chat-completions");
      assert.deepEqual(provider.models, [marked]);
    });
  });

  it("refuses a profile over the size cap without reading it", async () => {
    await inHome("vscode-thinking-migrate-large-", async (home) => {
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      await mkdir(path.dirname(custom), { recursive: true });
      await writeFile(custom, "");
      await truncate(custom, MAX_UPGRADE_PROFILE_BYTES + 1);
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: false, provider: "fireworks", customPaths: [{ vscodePath: custom }] } },
      });
      assert.deepEqual(
        reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false })),
        { updated: 0, failed: [path.resolve(custom)], stillResponses: [] },
      );
    });
  });

  it("the note shell-quotes each failed path in its re-run command", () => {
    const tricky = "/tmp/it's \"$(touch pwned)\" `id`/chatLanguageModels.json";
    const note = vscodeThinkingMigrationNote({ updated: 0, failed: [tricky], stillResponses: [] });
    const flags = pathOverrideFlags({ vscodePath: tricky });
    if (flags) {
      assert.ok(note.includes(`nexus vscode ${flags}`), note);
    } else {
      assert.match(note, /run `nexus vscode --vscode-path` with that file's path/);
    }
    assert.equal(/now sends earlier reasoning back/.test(note), false);
  });

  it("the note gives no command for a path it can't show exactly, and prints no controls", () => {
    const note = vscodeThinkingMigrationNote({
      updated: 0,
      failed: ["/tmp/a\u001b[31mb\nFAKE: done/chatLanguageModels.json"],
      stillResponses: [],
    });
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(note), false, note);
    assert.match(note, /run `nexus vscode --vscode-path` with that file's path/);
    assert.equal(note.includes("--vscode-path '"), false, note);
  });

  it("skips while VS Code is running, leaving every file alone and still naming unreadable ones", async () => {
    await inHome("vscode-thinking-migrate-running-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      const insiders = profilePath(home, "Code - Insiders");
      await writeModels(vscodePath, providerWith([legacyRow("glm-latest")]));
      await mkdir(path.dirname(insiders), { recursive: true });
      await writeFile(insiders, "[{");
      const original = await readFile(vscodePath, "utf8");
      let skipped;
      await assert.rejects(
        migrateVscodeThinkingOnUpgrade(home, { isRunning: () => true }),
        (error) => {
          skipped = error;
          return error instanceof MigrationSkippedError;
        },
      );
      assert.equal(await readFile(vscodePath, "utf8"), original);
      const note = vscodeThinkingSkippedNote(skipped);
      assert.match(note, /while VS Code is open/);
      assert.ok(note.includes(`Couldn't update ${path.resolve(insiders)}`), note);
    });
  });

  it("re-reads each profile before writing, so an edit made during the scan survives", async () => {
    await inHome("vscode-thinking-migrate-reread-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      const withKey = { ...legacyRow("glm-latest"), requestHeaders: { "X-Title": "VS Code Chat", "x-example-key": "test-value" } };
      await writeModels(vscodePath, providerWith([withKey]));
      // isRunning runs between the scan and the writes: remove the header
      // there, the way `nexus auto --unset` would.
      const isRunning = () => {
        const arr = JSON.parse(readFileSync(vscodePath, "utf8"));
        delete arr[1].models[0].requestHeaders["x-example-key"];
        writeFileSync(vscodePath, JSON.stringify(arr));
        return false;
      };

      assert.deepEqual(reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning })), { updated: 1, failed: [], stillResponses: [] });
      const row = (await readJson(vscodePath))[1].models[0];
      assert.equal(row.thinking, true);
      assert.deepEqual(row.requestHeaders, { "X-Title": "VS Code Chat" });
    });
  });

  it("reports a profile by its state at write time when it changes during the scan", async () => {
    await inHome("vscode-thinking-migrate-reread-responses-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const mixedLater = profilePath(home, "Code");
      const fixedLater = profilePath(home, "Code - Insiders");
      const foundry = legacyRow("test-deployment", FOUNDRY_URL);
      // Scanned as all-Fireworks Responses; a Foundry row is added before the write.
      await writeModels(mixedLater, { ...providerWith([legacyRow("glm-latest")]), apiType: "responses" });
      // Scanned as mixed Responses; the Foundry row is gone before the write.
      await writeModels(fixedLater, { ...providerWith([foundry, legacyRow("glm-latest")]), apiType: "responses" });
      const isRunning = () => {
        const a = JSON.parse(readFileSync(mixedLater, "utf8"));
        a[1].models.unshift(foundry);
        writeFileSync(mixedLater, JSON.stringify(a));
        const b = JSON.parse(readFileSync(fixedLater, "utf8"));
        b[1].models.shift();
        writeFileSync(fixedLater, JSON.stringify(b));
        return false;
      };

      assert.deepEqual(
        reported(await migrateVscodeThinkingOnUpgrade(home, { isRunning })),
        { updated: 1, failed: [], stillResponses: [path.resolve(mixedLater)] },
      );
      assert.equal((await readJson(mixedLater))[1].apiType, "responses");
      assert.equal((await readJson(fixedLater))[1].apiType, "chat-completions");
    });
  });

  it("re-run commands keep a recorded --data-dir and name the non-default profile by path", async () => {
    await inHome("vscode-thinking-migrate-hints-", async (home) => {
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      const dataDir = path.join(home, "custom-data");
      const other = profilePath(home, standardFolders(home).other);
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks", customPaths: [{ vscodePath: custom, dataDir }] } },
      });
      for (const filePath of [custom, other]) {
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, "[{");
      }
      const result = await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false });
      const note = vscodeThinkingMigrationNote(result);
      assert.ok(note.includes(`nexus vscode ${pathOverrideFlags({ vscodePath: path.resolve(custom), dataDir })}`), note);
      assert.ok(note.includes(`nexus vscode ${pathOverrideFlags({ vscodePath: path.resolve(other) })}`), note);
    });
  });

  it("a --data-dir recorded for a standard profile survives into its re-run command", async () => {
    await inHome("vscode-thinking-migrate-hints-standard-", async (home) => {
      const other = path.resolve(profilePath(home, standardFolders(home).other));
      const dataDir = path.join(home, "other-data");
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: true, provider: "fireworks", customPaths: [{ vscodePath: other, dataDir }] } },
      });
      await mkdir(path.dirname(other), { recursive: true });
      await writeFile(other, "[{");
      const note = vscodeThinkingMigrationNote(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }));
      assert.ok(note.includes(`nexus vscode ${pathOverrideFlags({ vscodePath: other, dataDir })}`), note);
    });
  });

  it("planThinkingBackfill adds no apiType key to a provider that omits it", () => {
    const { apiType: _omit, ...provider } = providerWith([legacyRow("glm-latest")]);
    const { next } = planThinkingBackfill([provider]);
    assert.equal(Object.hasOwn(next[0], "apiType"), false);
    assert.equal(next[0].models[0].thinking, true);
  });

  it("the skip note gives a re-run command for each profile still pending", async () => {
    await inHome("vscode-thinking-migrate-skip-paths-", async (home) => {
      const custom = path.join(home, "custom", "chatLanguageModels.json");
      await writeGlobalConfig(home, {
        harnesses: { vscode: { enabled: false, provider: "fireworks", customPaths: [{ vscodePath: custom }] } },
      });
      await writeModels(custom, providerWith([legacyRow("glm-latest")]));
      let skipped;
      await assert.rejects(
        migrateVscodeThinkingOnUpgrade(home, { isRunning: () => true }),
        (error) => {
          skipped = error;
          return error instanceof MigrationSkippedError;
        },
      );
      const note = vscodeThinkingSkippedNote(skipped);
      assert.ok(note.includes(`quit VS Code, then run \`nexus vscode ${pathOverrideFlags({ vscodePath: path.resolve(custom) })}\``), note);
    });
  });

  it("leaves rows buildModelEntry wrote alone", async () => {
    await inHome("vscode-thinking-migrate-current-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      await writeModels(profilePath(home, "Code"), providerWith([buildModelEntry("accounts/fireworks/routers/glm-latest")]));
      assert.equal(await migrateVscodeThinkingOnUpgrade(home, { isRunning: () => false }), false);
      assert.equal(await migrateVscodeReasoningEffortOnUpgrade(home, { isRunning: () => false }), false);
    });
  });

  it("gives Fireworks rows missing the key their effort tiers and keeps explicit lists and other endpoints, then no-ops", async () => {
    await inHome("vscode-effort-migrate-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      const explicit = { ...legacyRow("example-model"), thinking: true, supportsReasoningEffort: ["low", "high"] };
      const elsewhere = legacyRow("example-other", "https://other.example/v1");
      const foundry = legacyRow("test-deployment", FOUNDRY_URL);
      await writeModels(vscodePath, providerWith([
        { ...legacyRow("deepseek-v4p1-flash"), thinking: true },
        legacyRow("glm-latest"),
        explicit,
        elsewhere,
        foundry,
      ]));

      assert.deepEqual(reported(await migrateVscodeReasoningEffortOnUpgrade(home, { isRunning: () => false })), { updated: 1, failed: [], stillResponses: [] });
      const arr = await readJson(vscodePath);
      assert.deepEqual(arr[0], userProvider());
      assert.deepEqual(arr[1].models, [
        { ...legacyRow("deepseek-v4p1-flash"), thinking: true, supportsReasoningEffort: ["low", "medium", "high", "max"], defaultReasoningEffort: "high" },
        { ...legacyRow("glm-latest"), supportsReasoningEffort: ["low", "medium", "high"], defaultReasoningEffort: "high" },
        explicit,
        elsewhere,
        foundry,
      ]);

      const after = await readFile(vscodePath, "utf8");
      assert.equal(await migrateVscodeReasoningEffortOnUpgrade(home, { isRunning: () => false }), false);
      assert.equal(await readFile(vscodePath, "utf8"), after);
    });
  });

  it("planReasoningEffortBackfill leaves a file with no Nexus provider alone", () => {
    assert.deepEqual(planReasoningEffortBackfill([userProvider()]), { next: null, stillResponses: false });
  });

  it("the effort notes name the picker and the profiles it couldn't reach", async () => {
    assert.match(vscodeReasoningEffortMigrationNote({ updated: 1, failed: [], stillResponses: [] }), /Effort Level picker/);
    assert.equal(vscodeReasoningEffortMigrationNote({ updated: 0, failed: [], stillResponses: [] }), "");
    const failedNote = vscodeReasoningEffortMigrationNote({ updated: 0, failed: ["/tmp/example/chatLanguageModels.json"], stillResponses: [] });
    assert.match(failedNote, /has no Effort Level picker/);
    assert.equal(failedNote.includes("drops earlier reasoning"), false, failedNote);

    await inHome("vscode-effort-migrate-running-", async (home) => {
      await writeGlobalConfig(home, { harnesses: { vscode: { enabled: true, provider: "fireworks" } } });
      const vscodePath = profilePath(home, "Code");
      await writeModels(vscodePath, providerWith([legacyRow("glm-latest")]));
      const original = await readFile(vscodePath, "utf8");
      let skipped;
      await assert.rejects(
        migrateVscodeReasoningEffortOnUpgrade(home, { isRunning: () => true }),
        (error) => {
          skipped = error;
          return error instanceof MigrationSkippedError;
        },
      );
      assert.equal(await readFile(vscodePath, "utf8"), original);
      assert.match(vscodeReasoningEffortSkippedNote(skipped), /while VS Code is open/);
    });
  });
});
