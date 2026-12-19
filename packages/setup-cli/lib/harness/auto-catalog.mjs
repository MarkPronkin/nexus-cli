import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";

import {
  isEnabledFireworksHarness,
  readGlobalConfig,
} from "../config/global-config.mjs";
import {
  copilotAppPathsFor,
  copilotCliPathsFor,
  cursorPathsFor,
} from "./context.mjs";
import { HARNESS, HARNESSES } from "./id.mjs";
import { readJsonIfExists } from "../io/json.mjs";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { shortFireworksModelRef } from "../fireworks/model-id.mjs";
import { buildFireconnectTelemetryHeaders } from "../telemetry/request-headers.mjs";
import {
  copilotModelIds,
  describeCopilotAppModels,
  describeCopilotModels,
} from "../harnesses/copilot-shared.mjs";
import {
  findFireconnectProvider as findCopilotProvider,
  insertCopilotProviderModel,
  isCopilotRunning,
  listCopilotProviderModels,
} from "../harnesses/copilot-app/sqlite.mjs";
import { buildCliModels, readCopilotCliState } from "../harnesses/copilot-cli/config.mjs";
import {
  APPLICATION_USER_KEY,
  CURSOR_AUTO_MODEL_ID,
  addUserModel,
  cursorProviderStatus,
  fireconnectRegisteredModels,
  readCursorState,
} from "../harnesses/cursor/core.mjs";
import { applyCursorWrites, isCursorRunning } from "../harnesses/cursor/sqlite.mjs";
import {
  codexCatalogWarning,
  codexConfigPath,
  nexusOwnsCodexFireworks,
  readCodexUpgradeCatalog,
  writeCodexCatalogFile,
} from "../harnesses/codex/core.mjs";
import { parseToml } from "../harnesses/codex/toml.mjs";
import {
  buildCodexAutoCatalogEntry,
  codexCatalogContainsModel,
} from "../harnesses/codex/catalog.mjs";
import { isChatGptRunning } from "../harnesses/codex/ide-running.mjs";
import {
  buildOpencodeModelEntry,
  opencodeAutoModelKey,
  opencodeConfigPath,
  opencodeWritableFireworksProviderId,
  readRawIfExists,
  withOpencodeReasoningEffort,
  writeOpencodeConfig,
} from "../harnesses/opencode/core.mjs";
import { readConfigFile } from "../harnesses/opencode/nexus-plugin/ultrafast.mjs";
import {
  buildModelEntry,
  chatLanguageModelsPath,
  findFireconnectProvider as findVscodeProvider,
  isVscodeRunning,
  readChatLanguageModels,
  writeChatLanguageModels,
} from "../harnesses/vscode/core.mjs";
import { withFireconnectRequestHeaders } from "../harnesses/vscode/request-headers.mjs";

/**
 * Ensure the `auto` mix is registered in one harness's picker catalog.
 *
 * Single entry point for the auto backfill: `nexus update` (via the
 * forward migrations) and any other caller switch on the harness id here.
 * Every branch is key-independent (static spec, no network), skips running
 * IDEs, and never touches the active model selection.
 * Claude is separately handled and DeepSeek has no catalog, so both no-op.
 * Unknown ids throw, like the harness registry.
 *
 * @param {string} harnessId one of {@link HARNESSES}
 * @param {string} home
 * @param {{ isRunning?: () => boolean, onWarning?: (note: string) => void }} [opts]
 *   Override the running-IDE guard or collect catalog warnings as upgrade notes.
 * @returns {Promise<boolean>} true when that harness's catalog was updated
 */
export async function ensureAutoCatalogEntry(harnessId, home, opts = {}) {
  switch (harnessId) {
    case HARNESS.CLAUDE:
    case HARNESS.DEEPSEEK:
    case HARNESS.PI:
      // Claude and Pi are separately handled (Pi by refreshPiCatalog);
      // DeepSeek has no catalog.
      return false;
    case HARNESS.OPENCODE:
    case HARNESS.CODEX:
    case HARNESS.CURSOR:
    case HARNESS.VSCODE:
    case HARNESS.COPILOT_APP:
    case HARNESS.COPILOT_CLI:
      break;
    default:
      throw new Error(`Unknown harness: ${harnessId}. Choose one of: ${HARNESSES.join(", ")}`);
  }
  // Upgrade only touches harnesses that are actually on. Each branch below
  // additionally verifies its own managed config before writing anything.
  if (!(await enabledFireworksHarness(home, harnessId))) {
    return false;
  }
  switch (harnessId) {
    case HARNESS.OPENCODE:
      return ensureOpencodeAuto(home);
    case HARNESS.CODEX:
      return ensureCodexAuto(home, opts);
    case HARNESS.CURSOR:
      return ensureCursorAuto(home, opts);
    case HARNESS.VSCODE:
      return ensureVscodeAuto(home, opts);
    case HARNESS.COPILOT_APP:
      return ensureCopilotAppAuto(home, opts);
    default:
      return ensureCopilotCliAuto(home);
  }
}

/**
 * Single gate for the upgrade backfill: the harness must be flagged on
 * (and not on Azure). Returns the harness map for branches that need more
 * than the flag (Pi's managed-id record), null otherwise.
 */
async function enabledFireworksHarness(home, harnessId) {
  if (!home) {
    return null;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, harnessId)) {
    return null;
  }
  return harnesses;
}

async function ensureOpencodeAuto(home) {
  const resolvedPath = opencodeConfigPath(home);
  const raw = await readConfigFile(resolvedPath).catch((error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  });
  if (!raw.trim()) {
    return false;
  }
  const config = JSON.parse(raw);
  const id = opencodeWritableFireworksProviderId(config);
  if (!id || id === "fireworks") {
    return false;
  }
  const provider = config.provider[id];
  const models = { ...(provider.models ?? {}) };
  if (Object.keys(models).some((id) => opencodeAutoModelKey(id) === "auto")) {
    return false;
  }
  const storedApiKey = provider.options?.apiKey;
  await writeOpencodeConfig(resolvedPath, {
    ...config,
    provider: {
      ...config.provider,
      [id]: {
        ...provider,
        models: { auto: withOpencodeReasoningEffort("auto", buildOpencodeModelEntry("auto"), provider.npm), ...models },
      },
    },
  }, { mode: typeof storedApiKey === "string" && storedApiKey ? 0o600 : undefined, providerIds: [id] });
  return true;
}

async function ensureCodexAuto(home, { isRunning = isChatGptRunning, onWarning = console.warn } = {}) {
  if (isRunning()) {
    return false;
  }
  const resolvedConfigPath = codexConfigPath(home);
  const snapshot = await readRawIfExists(resolvedConfigPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const doc = parseToml(snapshot.raw);
  if (!nexusOwnsCodexFireworks(doc, { configPath: resolvedConfigPath, home })) {
    return false;
  }
  // A fresh offline install may have no catalog. An Auto-only file would
  // displace Codex's default picker until the next networked connection.
  const { managedPath: resolvedCatalogPath, catalog, snapshot: picker, exists, skipReason } =
    await readCodexUpgradeCatalog(home, resolvedConfigPath, doc);
  if (!catalog) {
    if (skipReason || exists) {
      const reason = skipReason || "The file is invalid. Expected a JSON object with a models array.";
      onWarning(codexCatalogWarning(resolvedCatalogPath, reason));
    }
    return false;
  }
  if (codexCatalogContainsModel(catalog, "auto")) {
    return false;
  }
  const nextRows = [buildCodexAutoCatalogEntry("auto"), ...catalog.models];
  await mkdir(path.dirname(resolvedCatalogPath), { recursive: true, mode: 0o700 });
  await writeCodexCatalogFile(resolvedCatalogPath, { ...catalog, models: nextRows }, picker);
  return true;
}

async function ensureCursorAuto(home, { isRunning = isCursorRunning } = {}) {
  const resolvedDbPath = cursorPathsFor({ home }).dbPath;
  if (!existsSync(resolvedDbPath)) {
    return false;
  }
  if (isRunning()) {
    return false;
  }
  const { blob, openAIKey } = await readCursorState(resolvedDbPath, { keychain: false });
  if (cursorProviderStatus(blob, openAIKey) !== "fireworks") {
    return false;
  }
  const toShortRef = (id) => shortFireworksModelRef(String(id ?? ""));
  if (fireconnectRegisteredModels(blob).map(toShortRef).includes(CURSOR_AUTO_MODEL_ID)
    || (blob?.aiSettings?.userAddedModels ?? []).map(toShortRef).includes(CURSOR_AUTO_MODEL_ID)) {
    return false;
  }
  const next = addUserModel(blob, "auto");
  await applyCursorWrites(resolvedDbPath, [
    { op: "set", key: APPLICATION_USER_KEY, value: JSON.stringify(next) },
  ]);
  return true;
}

async function ensureVscodeAuto(home, { isRunning = isVscodeRunning } = {}) {
  const jsonPath = chatLanguageModelsPath({ home });
  const arr = await readChatLanguageModels(jsonPath);
  const provider = findVscodeProvider(arr);
  if (!provider) {
    return false;
  }
  const ids = (provider.models ?? []).map((model) => shortFireworksModelRef(model?.id));
  if (ids.includes("auto")) {
    return false;
  }
  if (isRunning()) {
    return false;
  }
  // Only the new row gets headers. Existing models keep theirs as written by
  // `on`, so an upgrade can't drop a BYOK key.
  const autoEntry = withFireconnectRequestHeaders(buildModelEntry("auto"), {
    telemetryHeaders: buildFireconnectTelemetryHeaders(HARNESS.VSCODE),
  });
  const models = [autoEntry, ...(provider.models ?? [])];
  await writeChatLanguageModels(
    jsonPath,
    arr.map((p) => (p === provider ? { ...p, models } : p)),
  );
  return true;
}

async function ensureCopilotAppAuto(home, { isRunning = isCopilotRunning } = {}) {
  const resolvedDbPath = copilotAppPathsFor({ home }).dbPath;
  if (!existsSync(resolvedDbPath)) {
    return false;
  }
  if (isRunning()) {
    return false;
  }
  const provider = await findCopilotProvider(resolvedDbPath);
  if (!provider) {
    return false;
  }
  const ids = copilotModelIds(
    (await listCopilotProviderModels(resolvedDbPath, provider.id)).map((model) => model.model_id),
  );
  if (ids.includes("auto")) {
    return false;
  }
  const [auto] = describeCopilotAppModels(["auto"]);
  await insertCopilotProviderModel(resolvedDbPath, { providerId: provider.id, model: auto });
  return true;
}

async function ensureCopilotCliAuto(home) {
  const resolvedPath = copilotCliPathsFor({ home }).providersPath;
  const config = await readJsonIfExists(resolvedPath);
  const state = await readCopilotCliState(resolvedPath);
  if (!state.configured) {
    return false;
  }
  if (copilotModelIds(state.models).includes("auto")) {
    return false;
  }
  if (!Array.isArray(config.models)) {
    return false;
  }
  const [auto] = buildCliModels(describeCopilotModels(["auto"]));
  await writeFileAtomic(resolvedPath, `${JSON.stringify({ ...config, models: [...config.models, auto] }, null, 2)}\n`);
  await chmod(resolvedPath, 0o600).catch(() => {});
  return true;
}
