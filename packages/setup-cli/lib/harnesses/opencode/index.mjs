import { stat } from "node:fs/promises";
import { printOpenCodeRestartHint } from "../../cli/messages.mjs";
import {
  printStructuredHarnessStatus,
  printModelAccessNote,
} from "../../harness/status-display.mjs";
import { defaultMainModel } from "../../fireworks/model-id.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import {
  OPENCODE_API_KEY_ENV_REF,
  OPENCODE_AZURE_PROVIDER_ID,
  OPENCODE_CONFIG_MAX_BYTES,
  disableOpencodeFireworks,
  effectiveOpencodeApiKey,
  enableOpencodeAzure,
  enableOpencodeFireworks,
  hasNexusOpencodeProvider,
  opencodeCurrentModelId,
  opencodeConfiguredFireworksProviderId,
  opencodeAuthKeyMode,
  opencodeProviderStatus,
  opencodeWritableFireworksProviderId,
  readOpencodeBackupIfExists,
} from "./core.mjs";
import { byokEnvFromHeaders } from "../../firerouter/core.mjs";
import {
  DEFAULT_AZURE_MODEL,
  effectiveAzureApiKey,
} from "../../fireworks/azure-core.mjs";
import {
  loadRegisterableModels,
} from "../../fireworks/models.mjs";
import { isFireworksKey } from "../../keys/key-type.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import {
  ensureHomeForHarness,
  opencodePathsFor,
} from "../../harness/context.mjs";
import { finishEnvHarnessOn } from "../../harness/env-hook.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";

function opencodeStoredApiKeyRef(config, id = opencodeConfiguredFireworksProviderId(config)) {
  return config.provider?.[id]?.options?.apiKey ?? "";
}

function opencodeStoredByokHeaders(config) {
  return config.provider?.[opencodeWritableFireworksProviderId(config)]?.options?.headers ?? {};
}
/**
 * Harness-local Fireworks key for OpenCode: the key stored in opencode.json
 * (resolving the {env:FIREWORKS_API_KEY} reference). Returns "" when none.
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
async function opencodeResolveKey(ctx) {
  const { configPath } = opencodePathsFor(ctx);
  const config = await readJsonIfExists(configPath);
  const key = effectiveOpencodeApiKey(opencodeStoredNexusApiKeyRef(config));
  return isFireworksKey(key) ? key.trim() : "";
}

function opencodeStoredNexusApiKeyRef(config) {
  const id = opencodeWritableFireworksProviderId(config);
  return id ? opencodeStoredApiKeyRef(config, id) : "";
}

function opencodeAzureStoredApiKeyRef(config) {
  return config.provider?.[OPENCODE_AZURE_PROVIDER_ID]?.options?.apiKey ?? "";
}

function opencodeAzureStoredBaseUrl(config) {
  return config.provider?.[OPENCODE_AZURE_PROVIDER_ID]?.options?.baseURL ?? "";
}

/** The model OpenCode selects while routed through Fireworks (see HarnessAdapter.configuredModels). */
async function opencodeConfiguredModels(ctx) {
  const { configPath } = opencodePathsFor(ctx);
  const config = await readJsonIfExists(configPath);
  if (opencodeProviderStatus(config) !== "fireworks") {
    return [];
  }
  const model = opencodeCurrentModelId(config);
  return model ? [{ slot: "main", model }] : [];
}

/**
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 * @param {{ baseUrl: string, apiKey: string }} configured
 */
export default defineHarnessProfile({
  id: HARNESS.OPENCODE,
  label: "OpenCode",
  configuredModels: opencodeConfiguredModels,
  resolveKey: opencodeResolveKey,
  paths: (ctx) => opencodePathsFor(ctx),
  keyEnvRef: OPENCODE_API_KEY_ENV_REF,
  firerouter: {
    byok: "value",
    autoCatalog: true,
  },
  telemetryHeaders: true,
  readByokEnv: async (_ctx, paths) => byokEnvFromHeaders(
    opencodeStoredByokHeaders(await readJsonIfExists(paths.configPath)),
  ),
  azure: {
    read: async (_ctx, { configPath }) => {
      const config = await readJsonIfExists(configPath);
      return {
        active: opencodeProviderStatus(config) === "azure",
        storedKey: opencodeAzureStoredApiKeyRef(config),
        storedBaseUrl: opencodeAzureStoredBaseUrl(config),
      };
    },
    enable: ({ ctx, paths, apiKey, apiKeyFromFlag, baseUrl }) => enableOpencodeAzure({
      configPath: paths.configPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      apiKey,
      apiKeyFromFlag,
      baseUrl,
      modelId: ctx.main,
    }),
    restart: () => printOpenCodeRestartHint(),
  },
  getExistingHarnessKey: async (_ctx, paths) => {
    const config = await readJsonIfExists(paths.configPath);
    return opencodeStoredNexusApiKeyRef(config);
  },
  enable: async ({
    ctx,
    paths,
    apiKeyRef,
    effectiveKey,
    modelId,
    byokHeaders,
    telemetryHeaders,
  }) => {
    // Register the preferred catalog; firerouter registers only when explicitly requested. A
    // TTL-cached snapshot serves offline; a cold start with no network must
    // fail the `on` rather than register from an empty model list.
    const { ids: catalogModelIds, available: catalogAvailable } = await loadRegisterableModels({
      apiKey: effectiveKey,
    });
    return enableOpencodeFireworks({
      configPath: paths.configPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      apiKey: apiKeyRef,
      effectiveApiKey: effectiveKey,
      modelId,
      byokHeaders,
      telemetryHeaders,
      catalogModelIds,
      catalogAvailable,
    });
  },
  envHookOn: (ctx) => finishEnvHarnessOn(ctx.home, { harnessId: "opencode" }),
  restartHint: () => printOpenCodeRestartHint(),

  disable: ({ ctx, paths, wasEnabled }) => disableOpencodeFireworks({
    configPath: paths.configPath,
    dataDir: paths.dataDir,
    home: ctx.home,
    wasEnabled,
  }),
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OPENCODE);
    const { configPath } = opencodePathsFor(ctx);
    // A named pipe would block the read; a throw counts as routed, so off
    // reports it.
    const info = await stat(configPath).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info && (!info.isFile() || info.size > OPENCODE_CONFIG_MAX_BYTES)) {
      throw new Error(`${configPath} is not a regular OpenCode config`);
    }
    const config = await readJsonIfExists(configPath);
    return opencodeProviderStatus(config);
  },
  async ownsRouting(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OPENCODE);
    const { configPath, dataDir } = opencodePathsFor(ctx);
    let backup;
    try {
      backup = readOpencodeBackupIfExists(dataDir, configPath, { home: ctx.home });
    } catch {
      // Only Nexus writes the backup file, so an unreadable one still marks the routing as Nexus's.
      return true;
    }
    if (backup.snapshot !== undefined) {
      return true;
    }
    return hasNexusOpencodeProvider(await readJsonIfExists(configPath));
  },

  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OPENCODE);
    const config = await readJsonIfExists(opencodePathsFor(ctx).configPath);
    if (opencodeProviderStatus(config) !== "fireworks") {
      return null;
    }
    const storedRef = opencodeStoredApiKeyRef(config);
    // An env reference sends whatever the shell exports: can't tell.
    return opencodeAuthKeyMode(storedRef) === "env-reference" ? null : storedRef || null;
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OPENCODE);
    const { configPath } = opencodePathsFor(ctx);
    const config = await readJsonIfExists(configPath);

    const model = opencodeCurrentModelId(config);
    const fireworksAi = config.provider?.[opencodeConfiguredFireworksProviderId(config)] ?? null;
    const azure = config.provider?.[OPENCODE_AZURE_PROVIDER_ID] ?? null;
    const provider = opencodeProviderStatus(config);
    const storedRef = provider === "azure" ? opencodeAzureStoredApiKeyRef(config) : opencodeStoredApiKeyRef(config);
    const payload = {
      harness: HARNESS.OPENCODE,
      provider,
      baseUrl: provider === "azure" ? (azure?.options?.baseURL ?? null) : (fireworksAi?.options?.baseURL ?? null),
      hasAuthToken: provider === "azure"
        ? Boolean(effectiveAzureApiKey(storedRef))
        : Boolean(effectiveOpencodeApiKey(storedRef)),
      defaults: {
        main: provider === "azure"
          ? DEFAULT_AZURE_MODEL
          : defaultMainModel(),
      },
      current: { main: model },
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.OPENCODE, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.OPENCODE, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: opencodeAuthKeyMode(storedRef),
      model: payload.current.main,
      endpoint: provider === "azure" ? payload.baseUrl : null,
      keySource: harnessStatusKeySource(HARNESS.OPENCODE, provider),
    });
    printModelAccessNote(HARNESS.OPENCODE, payload.modelAccess);
  },

});
