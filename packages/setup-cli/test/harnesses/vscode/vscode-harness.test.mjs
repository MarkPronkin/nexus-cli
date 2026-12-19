import { readFile, writeFile, mkdir } from "node:fs/promises";
import { chmodSync, readdirSync, statSync, unlinkSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  VSCODE_FIREWORKS_MODEL_URL,
  FIRECONNECT_PROVIDER_NAME,
  addFireworksProvider,
  buildModelEntry,
  computeVscodeModels,
  buildAzureModelEntry,
  fireconnectSecretId,
  fireconnectSecretIds,
  fireworksProviderStatus,
  isFireconnectProvider,
  makeFireconnectSecretId,
  prettyModelName,
  removeFireconnectProvider,
  readVscodeBackup,
  vscodeDataDir,
  withVscodeReasoningEffort,
  withVscodeThinking,
  writeVscodeBackup,
} from "../../../lib/harnesses/vscode/core.mjs";
import { detectVscodeInstall } from "../../../lib/harnesses/vscode/install.mjs";
import vscode from "../../../lib/harnesses/vscode/index.mjs";
import { FIRECONNECT_REFERER, isolatedProfileEnv, runCli, runCliJson, supportsVscodeSqlite, withIsolatedProfileEnv, withTempHome, withTempHomeEnv, itIfSqlite, mockServerlessModelRows } from "../../helpers.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import { setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { ensureItemTable, readItemTableValue, writeItemTableValue } from "../../../lib/harnesses/vscode/vscdb-sqlite.mjs";
import { appUserDataDir } from "../../../lib/io/user-data-dir.mjs";
import { isHarnessEnabled, setHarnessEnabled } from "../../../lib/config/global-config.mjs";

const hasVscodeSqlite = await supportsVscodeSqlite();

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

/**
 * The application-scoped state.vscdb that sits beside chatLanguageModels.json
 * (`<dir>/globalStorage/state.vscdb`) — where VS Code stores secrets.
 */
function stateDbFor(vscodePath) {
  return path.join(path.dirname(vscodePath), "globalStorage", "state.vscdb");
}

/**
 * Read the `secret://<secretId>` row from a temp state.vscdb. Returns undefined
 * when the DB or row is absent. With NEXUS_VSCODE_SECRET_PLAINTEXT the
 * stored value is the raw key (no OS crypto), so this equals the API key.
 */
function readStateSecret(vscodePath, secretId) {
  const dbPath = stateDbFor(vscodePath);
  if (!existsSync(dbPath)) {
    return undefined;
  }
  const r = spawnSync("sqlite3", [dbPath, `SELECT value FROM ItemTable WHERE key='secret://${secretId}';`], {
    encoding: "utf8",
  });
  if (r.status !== 0) {
    return undefined;
  }
  const out = (r.stdout || "").replace(/\n$/, "");
  return out === "" ? undefined : out;
}

describe("VS Code Windows install detection", () => {
  it("finds a user-scope Insiders-only install with a versioned product.json", async () => {
    await withTempHome("vscode-win-insiders-", async (home) => {
      const env = {
        ProgramFiles: path.join(home, "Program Files"),
        "ProgramFiles(x86)": path.join(home, "Program Files (x86)"),
        LOCALAPPDATA: path.join(home, "Local"),
      };
      const programs = path.join(env.LOCALAPPDATA, "Programs");
      const resources = path.join(programs, "Microsoft VS Code Insiders", "22d53a1ff6", "resources", "app");
      await mkdir(resources, { recursive: true });
      const productJson = path.join(resources, "product.json");
      const nameLong = "Visual Studio Code - Insiders";
      await writeFile(productJson, JSON.stringify({ nameLong }));
      const options = { platform: "win32", env, home };
      assert.deepEqual(detectVscodeInstall(undefined, options), {
        variant: "insiders", folder: "Code - Insiders", productJson, nameLong,
      });

      const stableResources = path.join(programs, "Microsoft VS Code", "resources", "app");
      await mkdir(stableResources, { recursive: true });
      await writeFile(path.join(stableResources, "product.json"), "{}");
      assert.equal(detectVscodeInstall(undefined, options)?.variant, "stable");
    });
  });

  it("finds a machine-wide Windows install with a versioned product.json", async () => {
    await withTempHome("vscode-win-system-", async (home) => {
      const env = {
        ProgramFiles: path.join(home, "Program Files"),
        "ProgramFiles(x86)": path.join(home, "Program Files (x86)"),
        LOCALAPPDATA: path.join(home, "Local"),
      };
      const resources = path.join(env.ProgramFiles, "Microsoft VS Code", "8a14f0cc1b", "resources", "app");
      await mkdir(resources, { recursive: true });
      const productJson = path.join(resources, "product.json");
      await writeFile(productJson, "{}");
      assert.equal(detectVscodeInstall(undefined, { platform: "win32", env, home })?.productJson, productJson);
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Unit tests — pure transforms (no I/O)                                       */
/* -------------------------------------------------------------------------- */

describe("vscode-core pure transforms", () => {
  it("buildModelEntry produces the VS Code schema shape with per-model limits", () => {
    // The alias resolves from the API-reported `aliases` on the GLM 5.2 row.
    setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([
      ...mockServerlessModelRows({
        aliases: ["accounts/fireworks/routers/glm-fast-latest"],
        context_length: 1_048_575,
      }),
    ]));
    try {
      const m = buildModelEntry("accounts/fireworks/routers/glm-fast-latest");
      assert.equal(m.id, "glm-fast-latest");
      assert.equal(m.name, "GLM Fast Latest");
      assert.equal(m.url, VSCODE_FIREWORKS_MODEL_URL);
      assert.equal(m.toolCalling, true);
      assert.equal(m.vision, false);
      assert.equal(m.maxInputTokens, 1_048_575);
      assert.equal(m.maxOutputTokens, 131072);
    } finally {
      setServerlessCatalogSnapshot(null);
    }
    const other = buildModelEntry("accounts/fireworks/models/some-other");
    assert.equal(other.toolCalling, true);
    assert.equal(other.vision, false);
    assert.equal("maxInputTokens" in other, false);
    assert.equal("maxOutputTokens" in other, false);
  });

  it("buildModelEntry marks every Fireworks gateway row thinking: true", async () => {
    // VS Code Copilot only echoes earlier reasoning (`reasoning_content`) on
    // Chat Completions when the row says `thinking: true`.
    await withTempHomeEnv("vscode-thinking-rows-", () => {
      for (const ref of [
        "accounts/fireworks/models/deepseek-v4-flash",
        "accounts/fireworks/models/example-model",
        "accounts/fireworks/routers/glm-latest",
        "accounts/fireworks/routers/example-router-latest",
        "accounts/fireworks/routers/firerouter",
        "firerouter/opus",
        "auto",
      ]) {
        assert.equal(buildModelEntry(ref).thinking, true, ref);
      }
    });
  });

  it("buildAzureModelEntry leaves Microsoft Foundry rows without the thinking flag", () => {
    const m = buildAzureModelEntry("test-deployment", "https://example-resource.services.ai.azure.com/openai/v1");
    assert.equal("thinking" in m, false);
    assert.equal("supportsReasoningEffort" in m, false);
  });

  it("buildModelEntry lists each model's effort tiers from the shared reasoning table", async () => {
    await withTempHomeEnv("vscode-effort-rows-", () => {
      setServerlessCatalogSnapshot(null);
      for (const [ref, efforts] of [
        ["accounts/fireworks/models/deepseek-v4p1-flash", ["low", "medium", "high", "max"]],
        ["accounts/fireworks/models/glm-5p3", ["low", "medium", "high", "max"]],
        ["accounts/fireworks/models/example-model", ["low", "medium", "high"]],
        ["accounts/fireworks/routers/glm-latest", ["low", "medium", "high"]],
        ["auto", ["low", "medium", "high", "xhigh", "max"]],
      ]) {
        const row = buildModelEntry(ref);
        assert.deepEqual(row.supportsReasoningEffort, efforts, ref);
        assert.equal(row.defaultReasoningEffort, "high", ref);
      }
    });
  });

  it("withVscodeReasoningEffort reads the tiers from a row's short id and starts the picker on High", async () => {
    await withTempHomeEnv("vscode-effort-short-id-", () => {
      const row = { id: "deepseek-v4p1-flash", name: "DeepSeek", requestHeaders: { "X-Title": "VS Code Chat" } };
      assert.deepEqual(withVscodeReasoningEffort(row), {
        ...row,
        supportsReasoningEffort: ["low", "medium", "high", "max"],
        defaultReasoningEffort: "high",
      });
    });
  });

  it("withVscodeThinking sets the flag without dropping other fields", () => {
    const row = { id: "glm-latest", name: "GLM", requestHeaders: { "X-Title": "VS Code Chat" } };
    assert.deepEqual(withVscodeThinking(row), { ...row, thinking: true });
    const marked = { ...row, thinking: true };
    assert.equal(withVscodeThinking(marked), marked);
    assert.equal(withVscodeThinking({ ...row, thinking: false }).thinking, true);
  });

  it("computeVscodeModels backfills thinking and effort tiers only on Fireworks rows it keeps verbatim when offline", async () => {
    await withTempHomeEnv("vscode-offline-backfill-", () => {
      const legacy = { id: "glm-latest", name: "GLM Latest", url: VSCODE_FIREWORKS_MODEL_URL, toolCalling: true, vision: false };
      assert.deepEqual(
        computeVscodeModels({ models: [legacy] }, "glm-latest", [], false),
        [{ ...legacy, thinking: true, supportsReasoningEffort: ["low", "medium", "high"], defaultReasoningEffort: "high" }],
      );
      // An explicit value is the row's own choice.
      const optedOut = { ...legacy, thinking: false, supportsReasoningEffort: ["high"] };
      assert.deepEqual(computeVscodeModels({ models: [optedOut] }, "glm-latest", [], false), [optedOut]);
      // A row still pointing at Microsoft Foundry (switching off Azure with no
      // catalog) never gains the flag.
      const foundry = { ...legacy, id: "test-deployment", url: "https://example-resource.services.ai.azure.com/openai/v1" };
      const kept = computeVscodeModels({ models: [foundry] }, "test-deployment", [], false);
      assert.deepEqual(kept, [foundry]);
    });
  });

  it("computeVscodeModels keeps an explicit thinking value when the catalog re-renders a row", async () => {
    await withTempHomeEnv("vscode-thinking-optout-refresh-", () => {
      const optedOut = { id: "glm-latest", name: "old", url: VSCODE_FIREWORKS_MODEL_URL, toolCalling: true, vision: false, thinking: false };
      const models = computeVscodeModels(
        { models: [optedOut] },
        "glm-latest",
        ["accounts/fireworks/routers/glm-latest"],
        true,
      );
      assert.equal(models[0].thinking, false);
      assert.notEqual(models[0].name, "old");
    });
  });

  it("computeVscodeModels keeps an explicit effort tier list when the catalog re-renders a row", async () => {
    await withTempHomeEnv("vscode-effort-explicit-refresh-", () => {
      const base = { id: "glm-latest", name: "old", url: VSCODE_FIREWORKS_MODEL_URL, toolCalling: true, vision: false };
      const catalog = ["accounts/fireworks/routers/glm-latest"];
      const narrowed = { ...base, supportsReasoningEffort: ["low"] };
      const [kept] = computeVscodeModels({ models: [narrowed] }, "glm-latest", catalog, true);
      assert.deepEqual(kept.supportsReasoningEffort, ["low"]);
      assert.equal("defaultReasoningEffort" in kept, false);
      assert.notEqual(kept.name, "old");
      const withDefault = { ...base, supportsReasoningEffort: ["low", "high"], defaultReasoningEffort: "low" };
      const [keptDefault] = computeVscodeModels({ models: [withDefault] }, "glm-latest", catalog, true);
      assert.deepEqual(keptDefault.supportsReasoningEffort, ["low", "high"]);
      assert.equal(keptDefault.defaultReasoningEffort, "low");
    });
  });

  it("computeVscodeModels replaces a stale Nexus-written tier list when the catalog re-renders a row", async () => {
    await withTempHomeEnv("vscode-effort-stale-refresh-", () => {
      setServerlessCatalogSnapshot(null);
      const stale = {
        id: "deepseek-v4p1-flash",
        name: "old",
        url: VSCODE_FIREWORKS_MODEL_URL,
        supportsReasoningEffort: ["low", "medium", "high"],
      };
      const [row] = computeVscodeModels(
        { models: [stale] },
        "deepseek-v4p1-flash",
        ["accounts/fireworks/models/deepseek-v4p1-flash"],
        true,
      );
      assert.deepEqual(row.supportsReasoningEffort, ["low", "medium", "high", "max"]);
      assert.equal(row.defaultReasoningEffort, "high");
    });
  });

  it("computeVscodeModels re-renders kept rows with thinking when the catalog is available", async () => {
    await withTempHomeEnv("vscode-thinking-refresh-", () => {
      const legacy = {
        id: "glm-latest",
        name: "old",
        url: VSCODE_FIREWORKS_MODEL_URL,
        toolCalling: true,
        vision: false,
        requestHeaders: { "X-Title": "VS Code Chat" },
      };
      const models = computeVscodeModels(
        { models: [legacy] },
        "glm-latest",
        ["accounts/fireworks/routers/glm-latest"],
        true,
      );
      assert.equal(models.length, 1);
      assert.equal(models[0].thinking, true);
      assert.deepEqual(models[0].requestHeaders, legacy.requestHeaders);
    });
  });

  it("keeps a previously registered Neon picker row when the refreshed catalog omits it", () => withTempHomeEnv("vscode-neon-refresh-", () => {
    const pin = "gemini-4-neon";
    const first = computeVscodeModels(null, pin, ["glm-latest"], true);
    const next = computeVscodeModels({ models: first }, "auto", ["glm-latest"], true);
    assert.ok(next.some(({ id }) => id === pin));
  }));

  it("does not copy foreign request headers onto a retained Neon row rebuilt for Fireworks", () => withTempHomeEnv("vscode-neon-headers-", () => {
    const pin = "gemini-4-neon";
    const requestHeaders = { "X-Example-Credential": "fixture-only" };
    const first = computeVscodeModels(null, pin, ["glm-latest"], true);
    const neon = first.find(({ id }) => id === pin);
    const rebuilt = (url) => computeVscodeModels({
      models: [{ ...neon, url, requestHeaders }],
    }, "auto", ["glm-latest"], true).find(({ id }) => id === pin);

    const foreign = rebuilt("https://foreign.example/v1");
    assert.equal(foreign.url, neon.url);
    assert.equal(foreign.requestHeaders, undefined);
    assert.deepEqual(rebuilt(neon.url).requestHeaders, requestHeaders);
  }));

  it("rebuilds foreign Neon rows even without a fresh catalog", () => withTempHomeEnv("vscode-neon-offline-", () => {
    const pin = "gemini-4-neon";
    const fresh = buildModelEntry(pin);
    const foreign = {
      ...fresh, url: "https://foreign.example/v1", requestHeaders: { "X-Example": "private" },
      name: "Foreign model", thinking: !fresh.thinking,
    };
    for (const selected of [pin, "auto"]) {
      const next = computeVscodeModels({ models: [foreign] }, selected, ["glm-latest"], false);
      assert.deepEqual(next.find(({ id }) => id === pin), fresh);
    }
  }));

  it("computeVscodeModels drops retired rows even when the catalog is unavailable", () => {
    const existing = {
      models: [buildModelEntry("firerouter"), buildModelEntry("auto"), buildModelEntry("firerouter/opus")],
    };
    const models = computeVscodeModels(existing, "auto", [], false);
    assert.deepEqual(models.map((m) => m.id), ["auto"]);
  });

  it("buildModelEntry enables vision for firerouter", () => {
    const m = buildModelEntry("accounts/fireworks/routers/firerouter");
    assert.equal(m.id, "firerouter");
    assert.equal(m.vision, true);
    assert.equal(m.maxInputTokens, 1_048_575);
    assert.equal(m.maxOutputTokens, 131_072);
  });

  it("buildModelEntry registers auto under its bare slug with vision", () => {
    const m = buildModelEntry("auto");
    assert.equal(m.id, "auto");
    assert.equal(m.name, "Nexus Auto");
    assert.equal(m.vision, true);
    assert.equal(m.toolCalling, true);
    assert.equal(m.maxInputTokens, 1_048_575);
    assert.equal(m.maxOutputTokens, 131_072);
  });

  it("buildModelEntry registers auto-* under the variant slug with shared limits", () => {
    const m = buildModelEntry("auto-instant");
    assert.equal(m.id, "auto-instant");
    assert.equal(m.name, "Nexus Auto Instant");
    assert.equal(m.vision, true);
    assert.equal(m.maxInputTokens, 1_048_575);
  });

  it("buildAzureModelEntry sets maxInputTokens from the mapped Fireworks spec", () => {
    const m = buildAzureModelEntry("FW-GLM-5.2", "https://example.services.ai.azure.com/openai/v1");
    assert.equal(m.id, "FW-GLM-5.2");
    assert.equal(m.maxInputTokens, 1_048_575);
    assert.equal(m.maxOutputTokens, 131_072);
    assert.equal(m.vision, false);
  });

  it("addFireworksProvider keeps the provider's settings, where VS Code stores Effort Level picks", async () => {
    await withTempHomeEnv("vscode-provider-settings-", () => {
      const secretId = makeFireconnectSecretId();
      const glm = buildModelEntry("accounts/fireworks/routers/glm-latest");
      const fresh = addFireworksProvider([], { secretId, models: [glm] });
      assert.equal(Object.hasOwn(fresh[0], "settings"), false);
      const settings = { "glm-latest": { reasoningEffort: "max" } };
      const again = addFireworksProvider([{ ...fresh[0], settings }], { secretId, models: [glm] });
      assert.deepEqual(again[0].settings, settings);
    });
  });

  it("addFireworksProvider appends a fireconnect-owned provider", () => {
    const secretId = makeFireconnectSecretId();
    const a = addFireworksProvider([], { secretId, models: [buildModelEntry("accounts/fireworks/routers/glm-latest")] });
    assert.equal(a.length, 1);
    assert.equal(a[0].name, FIRECONNECT_PROVIDER_NAME);
    assert.equal(a[0].vendor, "customendpoint");
    assert.equal(a[0].apiType, "chat-completions"); // default (direct Fireworks and Azure)
    assert.equal(a[0].apiKey, `\${input:${secretId}}`);
    assert.equal(fireconnectSecretId(a[0].apiKey), secretId);
    assert.equal(isFireconnectProvider(a[0]), true);
    // An explicit apiType override is still honored.
    const b = addFireworksProvider([], { secretId, models: [buildModelEntry("accounts/fireworks/routers/glm-latest")], apiType: "responses" });
    assert.equal(b[0].apiType, "responses");
  });

  it("addFireworksProvider replaces an existing fireconnect provider, leaves others alone", () => {
    const secretId = makeFireconnectSecretId();
    const other = userProvider();
    const a = addFireworksProvider([other], { secretId, models: [buildModelEntry("accounts/fireworks/routers/glm-latest")] });
    const a2 = addFireworksProvider(a, { secretId: makeFireconnectSecretId(), models: [buildModelEntry("accounts/fireworks/models/deepseek-v4-flash")] });
    assert.equal(a2.length, 2); // user provider + 1 fireconnect provider
    assert.equal(isFireconnectProvider(a2[0]), false); // user provider untouched
    const fw = a2.find(isFireconnectProvider);
    assert.equal(fw.models.length, 1);
    assert.equal(fw.models[0].id, "deepseek-v4-flash");
  });

  it("ownership: only fw- secret ids are fireconnect-owned", () => {
    assert.equal(isFireconnectProvider(userProvider()), false);
    assert.equal(fireconnectSecretId("${input:chat.lm.secret.user-xyz}"), null);
    assert.equal(fireconnectSecretId("fw_literals_are_not_owned"), null);
    assert.equal(isFireconnectProvider({ apiKey: "${input:chat.lm.secret.fw-abcd}" }), true);
  });

  it("removeFireconnectProvider only removes fireconnect-owned entries", () => {
    const a = addFireworksProvider([userProvider()], { secretId: makeFireconnectSecretId(), models: [buildModelEntry("accounts/fireworks/routers/glm-latest")] });
    const next = removeFireconnectProvider(a);
    assert.equal(next.length, 1);
    assert.equal(isFireconnectProvider(next[0]), false);
    assert.equal(fireworksProviderStatus(next), "none");
  });

  it("fireconnectSecretIds lists every fw- secret referenced", () => {
    const id1 = makeFireconnectSecretId();
    const a = addFireworksProvider([userProvider()], { secretId: id1, models: [buildModelEntry("accounts/fireworks/routers/glm-latest")] });
    assert.deepEqual(fireconnectSecretIds(a), [id1]);
  });

  it("prettyModelName renders human-readable names", () => {
    assert.equal(prettyModelName("accounts/fireworks/routers/glm-latest"), "GLM Latest");
    assert.equal(prettyModelName("accounts/fireworks/models/glm-5p2"), "GLM 5.2");
    assert.equal(prettyModelName("accounts/fireworks/models/deepseek-v4-flash"), "Deepseek V4 Flash");
    assert.equal(prettyModelName(""), "(unset)");
  });
});

/* -------------------------------------------------------------------------- */
/* Integration tests — CLI against a temp chatLanguageModels.json + the sibling */
/* state.vscdb. NEXUS_VSCODE_SECRET_PLAINTEXT bypasses the OS safeStorage  */
/* crypto (the secret is stored verbatim), so these run headless / on CI with   */
/* no keychain prompt. `--force` downgrades the running-VS-Code guard to a warn  */
/* so the suite passes whether or not VS Code happens to be open.               */
/* -------------------------------------------------------------------------- */

describe("vscode harness integration", () => {
  const secretEnv = () => ({ NEXUS_VSCODE_SECRET_PLAINTEXT: "1" });

  for (const platform of ["win32", "linux", "darwin"]) {
    const scope = platform === "win32" ? "fails on" : "ignores";
    it(`${platform}: off ${scope} malformed JSON in the other standard profile`, async () => {
      await withTempHome("vscode-off-malformed-profile-", async (home) => {
        const env = isolatedProfileEnv(home);
        const selected = detectVscodeInstall(undefined, { env, home })?.folder || "Code";
        const other = selected === "Code" ? "Code - Insiders" : "Code";
        const modelsPath = (folder) => path.join(appUserDataDir(home, folder, { env }), "User", "chatLanguageModels.json");
        const selectedPath = modelsPath(selected);
        const otherPath = modelsPath(other);
        const malformed = '[{"apiKey":"${input:chat.lm.secret.fw-abcdef}"}';
        const original = JSON.stringify([userProvider()]);
        await mkdir(path.dirname(otherPath), { recursive: true });
        await writeFile(otherPath, malformed);
        await writeVscodeBackup(vscodeDataDir(home), selectedPath, { fileExisted: true, fileRaw: original, secretIds: [] });
        await setHarnessEnabled(home, "vscode", true, "fireworks");

        await withIsolatedProfileEnv(home, async () => {
          const off = vscode.off({ home, platform, force: true, quiet: true });
          if (platform === "win32") {
            await assert.rejects(off, { message: `${otherPath} is not valid JSON` });
          } else {
            assert.equal(await off, "restored");
          }
        });
        assert.equal(await isHarnessEnabled(home, "vscode"), platform === "win32");
        assert.equal(await readFile(selectedPath, "utf8"), original);
        assert.equal(await readFile(otherPath, "utf8"), malformed);
      });
    });
  }

  it("win32: off restores an Insiders profile after Stable becomes the default install", { skip: process.platform !== "win32" || !hasVscodeSqlite }, async () => {
    await withTempHome("vscode-off-profile-switch-", async (home) => {
      const env = isolatedProfileEnv(home);
      const windowsRoots = [
        path.join(env.ProgramFiles, "Microsoft VS Code Insiders"),
        path.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "abcdef1234"),
      ];
      for (const root of windowsRoots) {
        const productDir = path.join(root, "resources", "app");
        await mkdir(productDir, { recursive: true });
        await writeFile(path.join(productDir, "product.json"), "{}");
      }

      const modelsPath = (folder) => path.join(appUserDataDir(home, folder, { env }), "User", "chatLanguageModels.json");
      const insidersPath = modelsPath("Code - Insiders");
      const stablePath = modelsPath("Code");
      const original = JSON.stringify([userProvider()], null, "\t") + "\n";
      const stableRaw = JSON.stringify([userProvider("Stable provider")]);
      const secretId = "chat.lm.secret.fw-abcdef";
      const storageKey = `secret://${secretId}`;
      const dataDir = vscodeDataDir(home);
      await mkdir(path.dirname(insidersPath), { recursive: true });
      await mkdir(path.dirname(stablePath), { recursive: true });
      await writeFile(stablePath, stableRaw);
      await writeVscodeBackup(dataDir, insidersPath, { fileExisted: true, fileRaw: original, secretIds: [secretId] });
      const managed = { apiKey: `\${input:${secretId}}` };
      await writeFile(insidersPath, JSON.stringify([managed]));
      await ensureItemTable(stateDbFor(insidersPath));
      await writeItemTableValue(stateDbFor(insidersPath), storageKey, "test-value");

      const explicit = await runCli(["vscode", "off", "--vscode-path", stablePath, "--force"], { home, env });
      assert.equal(explicit.code, 0, explicit.stderr);
      assert.equal(await readItemTableValue(stateDbFor(insidersPath), storageKey), "test-value");

      const off = await runCli(["vscode", "off", "--force"], { home, env });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(insidersPath, "utf8"), original);
      assert.equal(await readItemTableValue(stateDbFor(insidersPath), storageKey), "");
      assert.equal((await readVscodeBackup(dataDir, insidersPath)).snapshot, undefined);
      assert.equal(await readFile(stablePath, "utf8"), stableRaw);

      await writeFile(insidersPath, JSON.stringify([userProvider(), managed]));
      await writeItemTableValue(stateDbFor(insidersPath), storageKey, "test-value");
      const strip = await runCli(["vscode", "off", "--force"], { home, env });
      assert.equal(strip.code, 0, strip.stderr);
      assert.deepEqual(await readJson(insidersPath), [userProvider()]);
      assert.equal(await readItemTableValue(stateDbFor(insidersPath), storageKey), "");
    });
  });

  itIfSqlite("on writes the provider, the ${input:...} reference, and stores the key", async () => {
    await withTempHome("vscode-on-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const dbPath = stateDbFor(vscodePath);
      await ensureItemTable(dbPath);
      if (process.platform !== "win32") chmodSync(dbPath, 0o644);
      const r = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);

      if (process.platform !== "win32") assert.equal(statSync(dbPath).mode & 0o777, 0o600);

      const arr = await readJson(vscodePath);
      assert.equal(arr.length, 1);
      const provider = arr[0];
      assert.equal(provider.name, FIRECONNECT_PROVIDER_NAME);
      assert.equal(provider.vendor, "customendpoint");
      // Direct Fireworks gateway uses the chat-completions API in VS Code Chat.
      assert.equal(provider.apiType, "chat-completions");
      assert.match(provider.apiKey, /^\$\{input:chat\.lm\.secret\.fw-[0-9a-f]+\}$/);
      assert.equal(provider.models[0].id, "auto");
      assert.equal(provider.models[0].requestHeaders["User-Agent"], undefined);
      assert.equal(provider.models[0].requestHeaders["X-Title"], "VS Code Chat");
      assert.equal(
        provider.models[0].requestHeaders["HTTP-Referer"],
        FIRECONNECT_REFERER,
      );
      assert.equal(provider.models[0].requestHeaders["X-FireRouter-Harness"], undefined);
      assert.equal(provider.models[0].requestHeaders["Fireworks-Use-Case"], undefined);
      assert.equal(provider.models[0].url, VSCODE_FIREWORKS_MODEL_URL);

      // The key is stored in state.vscdb under secret://<secretId>, NOT a
      // keychain entry — this is what VS Code Chat actually reads.
      const secretId = fireconnectSecretId(provider.apiKey);
      assert.equal(readStateSecret(vscodePath, secretId), "fw_test_key_12345");
    });
  });

  itIfSqlite("on preserves a user-managed provider and off restores the original file + deletes the secret", async () => {
    await withTempHome("vscode-off-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await mkdir(path.dirname(vscodePath), { recursive: true });
      const original = JSON.stringify([userProvider()], null, "\t") + "\n";
      await writeFile(vscodePath, original);

      const onR = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.equal(onR.code, 0, `stderr: ${onR.stderr}`);
      const enabled = await readJson(vscodePath);
      assert.equal(enabled.length, 2); // user provider + fireconnect provider
      assert.ok(enabled.some(isFireconnectProvider));
      assert.ok(enabled.some((p) => !isFireconnectProvider(p)));
      const secretId = fireconnectSecretIds(enabled)[0];
      assert.equal(readStateSecret(vscodePath, secretId), "fw_test_key_12345");

      const offR = await runCli(
        ["vscode", "off", "--vscode-path", vscodePath, "--force"],
        { home, env: secretEnv() },
      );
      assert.equal(offR.code, 0, `stderr: ${offR.stderr}`);
      assert.equal(await readFile(vscodePath, "utf8"), original); // restored byte-for-byte
      assert.equal(readStateSecret(vscodePath, secretId), undefined);
    });
  });

  it("repeat on updates telemetry without replacing model request headers", async () => {
    await withTempHome("vscode-headers-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await mkdir(path.dirname(vscodePath), { recursive: true });
      const original = `${JSON.stringify([userProvider()])}\n`;
      await writeFile(vscodePath, original);

      const first = await (await runCli(["login", "--api-key", "fw_cataloged_v1_adversarial000000"], { home, env: secretEnv() }), await runCli([
          "vscode", "on",
          "--model", "deepseek-v4-flash", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.equal(first.code, 0, first.stderr);
      let models = await readJson(vscodePath);
      const provider = models.find(isFireconnectProvider);
      const existingModel = provider.models[0];
      assert.ok(existingModel);
      const modelId = existingModel.id;
      existingModel.requestHeaders["X-User-Trace"] = "keep";
      existingModel.requestHeaders["User-Agent"] = "custom-vscode/1.0";
      existingModel.requestHeaders["X-FireRouter-Harness"] = "vscode";
      existingModel.requestHeaders["Fireworks-Use-Case"] = "coding";
      existingModel.requestHeaders["HTTP-Referer"] =
        "fireconnect/v0.7.0";
      await writeFile(vscodePath, `${JSON.stringify(models, null, 2)}\n`);

      const repeat = await runCli(
        ["vscode", "on", "--vscode-path", vscodePath, "--force"],
        { home, env: secretEnv() },
      );
      assert.equal(repeat.code, 0, repeat.stderr);
      models = await readJson(vscodePath);
      const migratedModel = models.find(isFireconnectProvider).models
        .find((model) => model.id === modelId);
      assert.ok(migratedModel, JSON.stringify(models.find(isFireconnectProvider).models));
      assert.equal(migratedModel.id, modelId);
      const headers = migratedModel.requestHeaders;
      assert.equal(headers["X-User-Trace"], "keep");
      assert.equal(headers["User-Agent"], "custom-vscode/1.0");
      assert.equal(headers["X-Title"], "VS Code Chat");
      assert.equal(
        headers["HTTP-Referer"],
        FIRECONNECT_REFERER,
      );
      assert.equal(headers["X-FireRouter-Harness"], undefined);
      assert.equal(headers["Fireworks-Use-Case"], undefined);

      const off = await runCli(
        ["vscode", "off", "--vscode-path", vscodePath, "--force"],
        { home, env: secretEnv() },
      );
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(vscodePath, "utf8"), original);
    });
  });

  itIfSqlite("re-running on marks rows an older Nexus wrote without thinking", async () => {
    await withTempHome("vscode-on-thinking-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const login = await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() });
      assert.equal(login.code, 0, login.stderr);
      const first = await runCli(["vscode", "on", "--model", "glm-latest", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() });
      assert.equal(first.code, 0, first.stderr);
      // Simulate an install written before the flag existed.
      const legacy = (await readJson(vscodePath)).map((p) => (isFireconnectProvider(p)
        ? { ...p, models: p.models.map(({ thinking, ...rest }) => rest) }
        : p));
      await writeFile(vscodePath, `${JSON.stringify(legacy)}\n`);

      const again = await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() });
      assert.equal(again.code, 0, again.stderr);
      const provider = (await readJson(vscodePath)).find(isFireconnectProvider);
      assert.equal(provider.apiType, "chat-completions");
      assert.ok(provider.models.length > 0);
      for (const model of provider.models) {
        assert.equal(model.thinking, true, model.id);
      }
    });
  });

  it("on --model selects the requested model", async () => {
    await withTempHome("vscode-main-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const r = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--model", "deepseek-v4-flash", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      const arr = await readJson(vscodePath);
      assert.equal(arr[0].models[0].id, "deepseek-v4-flash");
    });
  });

  it("rejects --model firerouter in VS Code", async () => {
    await withTempHome("vscode-on-firerouter-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const on = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" } }), await runCli(["vscode", "on", "--model", "firerouter", "--vscode-path", vscodePath, "--force"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" } }));
      assert.notEqual(on.code, 0);
      assert.match(on.stderr, /is no longer supported/);
    });
  });

  it("rejects --model firerouter with an Anthropic BYOK flag in VS Code", async () => {
    const anthropicKey = "sk-ant-vscode-firerouter-12345";
    await withTempHome("vscode-on-firerouter-byok-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const on = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" } }), await runCli([
          "vscode", "on",
          "--model", "firerouter",
          "--anthropic-api-key", anthropicKey,
          "--vscode-path", vscodePath,
          "--force"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" } }));
      assert.notEqual(on.code, 0);
      assert.match(on.stderr, /is no longer supported/);
    });
  });

  it("rejects --model firerouter with an OpenAI BYOK flag in VS Code", async () => {
    const openaiKey = "sk-proj-vscode-firerouter-12345";
    await withTempHome("vscode-on-firerouter-openai-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      const on = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" } }), await runCli([
          "vscode", "on",
          "--model", "firerouter",
          "--openai-api-key", openaiKey,
          "--vscode-path", vscodePath,
          "--force"], { home, env: { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" } }));
      assert.notEqual(on.code, 0);
      assert.match(on.stderr, /is no longer supported/);
    });
  });

  it("status --json reports provider, model url, and registered models", async () => {
    await withTempHome("vscode-status-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      const legacy = await readJson(vscodePath);
      const provider = legacy.find(isFireconnectProvider);
      provider.models = [{
        ...provider.models[0],
        id: "accounts/fireworks/routers/glm-fast-latest",
      }];
      await writeFile(vscodePath, `${JSON.stringify(legacy, null, "\t")}\n`);
      const r = await runCliJson(["vscode", "status", "--vscode-path", vscodePath, "--json"], { home, env: secretEnv() });
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      assert.equal(r.json.harness, "vscode");
      assert.equal(r.json.provider, "fireworks");
      assert.equal(r.json.modelUrl, VSCODE_FIREWORKS_MODEL_URL);
      assert.equal(r.json.hasKey, true);
      assert.deepEqual(r.json.registeredModels, ["accounts/fireworks/routers/glm-fast-latest"]);
    });
  });

  it("status works against a missing file (read-only, no throw)", async () => {
    await withTempHome("vscode-missing-", async (home) => {
      const vscodePath = path.join(home, "does-not-exist.json");
      const r = await runCliJson(["vscode", "status", "--vscode-path", vscodePath, "--json"], { home, env: secretEnv() });
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      assert.equal(r.json.provider, "none");
      assert.equal(r.json.hasKey, false);
    });
  });

  itIfSqlite("off with no backup strips fireconnect-managed provider only", async () => {
    await withTempHome("vscode-strip-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      const enabled = await readJson(vscodePath);
      const secretId = fireconnectSecretIds(enabled)[0];

      // Inject a user-managed provider alongside, then remove the backup to
      // simulate a no-backup state.
      const withUser = [...enabled, userProvider()];
      await writeFile(vscodePath, JSON.stringify(withUser, null, "\t") + "\n");
      const backupDir = vscodeDataDir(home);
      for (const f of readdirSync(backupDir)) {
        if (f.startsWith("vscode-backup.")) unlinkSync(path.join(backupDir, f));
      }

      const r = await runCli(["vscode", "off", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() });
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      const after = await readJson(vscodePath);
      assert.equal(after.length, 1);
      assert.equal(isFireconnectProvider(after[0]), false); // user provider kept
      assert.equal(readStateSecret(vscodePath, secretId), undefined);
    });
  });

  itIfSqlite("re-running on preserves models added via on --model", async () => {
    await withTempHome("vscode-reon-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      // Keep this sequence independent of automatic FireRouter registration.
      const env = { ...secretEnv(), FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" };
      await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env }));
      await runCli(["vscode", "on", "--model", "deepseek-v4-flash", "--vscode-path", vscodePath, "--force"], { home, env });

      // Re-run on (e.g. to rotate the key) without --model.
      const r = await (await runCli(["login", "--api-key", "fw_test_key_99999"], { home, env }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      const arr = await readJson(vscodePath);
      const ids = arr.find(isFireconnectProvider).models.map((m) => m.id);
      assert.deepEqual(ids.sort(), ["auto", "deepseek-v4-flash"]);
      // Key was rotated in place under the same secretId.
      const secretId = fireconnectSecretIds(arr)[0];
      assert.equal(readStateSecret(vscodePath, secretId), "fw_test_key_99999");
    });
  });

  it("on treats a non-array chatLanguageModels.json as empty", async () => {
    await withTempHome("vscode-nonarr-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await mkdir(path.dirname(vscodePath), { recursive: true });
      await writeFile(vscodePath, JSON.stringify({ not: "an array" }, null, "\t") + "\n");

      const r = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      const arr = await readJson(vscodePath);
      assert.ok(Array.isArray(arr));
      assert.equal(arr.find(isFireconnectProvider).models[0].id, "auto");
    });
  });

  it("on rejects an invalid JSON file with a clear error", async () => {
    await withTempHome("vscode-badjson-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await mkdir(path.dirname(vscodePath), { recursive: true });
      await writeFile(vscodePath, "{ broken json,,,");

      const r = await (await runCli(["login", "--api-key", "fw_test_key_12345"], { home, env: secretEnv() }), await runCli(["vscode", "on", "--vscode-path", vscodePath, "--force"], { home, env: secretEnv() }));
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /not valid JSON/);
    });
  });
});
