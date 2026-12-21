import process from "node:process";
import { isFireworksShapedKey } from "../keys/key-type.mjs";
import {
  DEFAULT_FIREWORKS_MODEL_LIMITS,
  lookupFireworksModelLimits,
  lookupModelSpec,
} from "./model-specs.mjs";

// Foundry model ids are the catalog Model ID chosen at deploy time, so
// --model must match the deployment name.
// Catalog: https://ai.azure.com/catalog/models?source=fireworks
export const DEFAULT_AZURE_MODEL = "FW-GLM-5.2";

/**
 * Foundry catalog Model IDs with a matching Fireworks serverless spec for
 * context/pricing metadata. Omit Foundry-only models and serverless-only slugs.
 * @see https://learn.microsoft.com/en-us/azure/foundry/how-to/fireworks/enable-fireworks-models#available-catalog-models
 */
export const AZURE_FOUNDRY_SUPPORTED_MODELS = {
  "FW-GLM-5.2": "glm-5p2",
  "FW-GLM-5.1": "glm-5p1",
  "FW-DeepSeek-V4-Flash": "deepseek-v4-flash",
  "FW-DeepSeek-V4-Pro": "deepseek-v4-pro",
  "FW-MiniMax-M2.5": "minimax-m2p5",
  "FW-Kimi-K2.5": "kimi-k2p5",
  "FW-Kimi-K2.6": "kimi-k2p6",
  "FW-Kimi-K2.7-Code": "kimi-k2p7-code",
  "FW-GPT-OSS-120B": "gpt-oss-120b",
};

/**
 * @param {string} deploymentName
 * @returns {string | null}
 */
export function azureFoundryDeploymentToSlug(deploymentName) {
  if (!deploymentName || typeof deploymentName !== "string") {
    return null;
  }
  return AZURE_FOUNDRY_SUPPORTED_MODELS[deploymentName.trim()] ?? null;
}

/**
 * @param {string} deploymentName
 * @returns {string | null}
 */
export function resolveAzureFoundryModelSlug(deploymentName) {
  const slug = azureFoundryDeploymentToSlug(deploymentName);
  if (!slug || !lookupModelSpec(slug)) {
    return null;
  }
  return slug;
}

export function lookupAzureFoundryModelLimits(deploymentName) {
  const slug = resolveAzureFoundryModelSlug(deploymentName);
  if (!slug) {
    return DEFAULT_FIREWORKS_MODEL_LIMITS;
  }
  return lookupFireworksModelLimits(slug);
}

export const AZURE_OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";

export const AZURE_PROVIDER_LABEL = "Fireworks on Microsoft Foundry";

/**
 * Azure endpoint precedence, shared by every harness's `on --azure`: an explicit
 * `--base-url` wins, then the endpoint from `nexus configure`, then the
 * endpoint already stored from a previous `on --azure`.
 * @param {{ baseUrl?: string, baseUrlFromFlag?: boolean }} ctx
 * @param {{ baseUrl?: string }} configured
 * @param {string} storedBaseUrl
 * @returns {string}
 */
export function resolveAzureBaseUrl(ctx, configured, storedBaseUrl) {
  return ctx.baseUrlFromFlag ? ctx.baseUrl : (configured.baseUrl || storedBaseUrl);
}

export const AZURE_API_KEY_ENV = "AZURE_API_KEY";
export const AZURE_API_KEY_ENV_REF = `{env:${AZURE_API_KEY_ENV}}`;

export const MISSING_AZURE_BASE_URL_MESSAGE =
  "No Azure endpoint found. Pass --base-url with your Microsoft Foundry project endpoint "
  + "(e.g. https://<resource>.services.ai.azure.com).";

export const MISSING_AZURE_API_KEY_MESSAGE =
  "No Azure API key found. Run `nexus configure --provider azure --api-key <key>` "
  + `or export ${AZURE_API_KEY_ENV} with your Foundry key.`;

const FIREWORKS_KEY_AS_AZURE_MESSAGE =
  "The Azure API key cannot be a Fireworks key (fw_...). "
  + "Use the endpoint key from Microsoft Foundry.";

/**
 * Harnesses store the reference in different shapes: OpenCode and Codex use
 * `{env:AZURE_API_KEY}`, Pi uses `$AZURE_API_KEY` or `${AZURE_API_KEY}`. All
 * mean "no secret on disk": env-ref configs must NOT be chmod'd to 0600.
 * @param {string} key
 */
export function isAzureApiKeyEnvRef(key) {
  if (typeof key !== "string" || !key) {
    return false;
  }
  return key === AZURE_API_KEY_ENV_REF
    || key === `$${AZURE_API_KEY_ENV}`
    || key === `\${${AZURE_API_KEY_ENV}}`;
}

export function assertAzureApiKey(apiKey) {
  const effective = isAzureApiKeyEnvRef(apiKey)
    ? process.env[AZURE_API_KEY_ENV]?.trim() ?? ""
    : apiKey;
  if (isFireworksShapedKey(effective)) {
    throw new Error(FIREWORKS_KEY_AS_AZURE_MESSAGE);
  }
}

function validatedAzureKeyResult(apiKey, apiKeyFromFlag, reusedExistingKey) {
  assertAzureApiKey(apiKey);
  return { apiKey, apiKeyFromFlag, reusedExistingKey };
}

/**
 * @param {string} url
 */
export function isAzureBaseUrl(url) {
  return typeof url === "string" && /\.azure\.com(?::\d+)?(\/|$)/i.test(url.trim());
}

/**
 * Foundry's OpenAI-compatible API always lives at the resource root
 * (`https://<resource>.services.ai.azure.com/openai/v1`), never under the
 * project path, so an Azure host is reduced to its origin. Other hosts
 * (custom gateways, APIM proxies) keep their path and get an `/openai/v1`
 * suffix.
 *
 * @param {string} endpoint
 * @returns {string}
 */
export function normalizeAzureBaseUrl(endpoint) {
  const raw = String(endpoint ?? "").trim();
  if (!raw) {
    return "";
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }

  if (parsed && isAzureBaseUrl(raw)) {
    return `${parsed.origin}/openai/v1`;
  }

  let url = raw.replace(/\/+$/, "");
  if (/\/openai\/v\d+$/i.test(url)) {
    return url;
  }
  url = url.replace(/\/models$/i, "").replace(/\/openai$/i, "");
  return `${url}/openai/v1`;
}

/**
 * `configure` outranks the harness-stored key so `nexus configure --api-key`
 * rotates the credential of an already-enabled harness on its next `on`.
 *
 * @param {{
 *   apiKey?: string,
 *   apiKeyFromFlag?: boolean,
 *   configuredApiKey?: string,
 *   getExistingKey?: () => Promise<string>,
 * }} args
 * @returns {Promise<{ apiKey: string, apiKeyFromFlag: boolean, reusedExistingKey: boolean }>}
 */
export async function resolveAzureOnApiKey({
  apiKey = "",
  apiKeyFromFlag = false,
  configuredApiKey = "",
  getExistingKey,
} = {}) {
  if (apiKeyFromFlag && apiKey.trim()) {
    return validatedAzureKeyResult(apiKey.trim(), true, false);
  }

  if (configuredApiKey && !isAzureApiKeyEnvRef(configuredApiKey)) {
    return validatedAzureKeyResult(configuredApiKey.trim(), true, false);
  }

  if (getExistingKey) {
    const existing = (await getExistingKey()) ?? "";
    if (existing) {
      return validatedAzureKeyResult(
        existing,
        !isAzureApiKeyEnvRef(existing),
        true,
      );
    }
  }

  if (process.env[AZURE_API_KEY_ENV]?.trim()) {
    return validatedAzureKeyResult(AZURE_API_KEY_ENV_REF, false, false);
  }

  throw new Error(MISSING_AZURE_API_KEY_MESSAGE);
}

/**
 * @param {string} storedKey
 */
export function effectiveAzureApiKey(storedKey) {
  if (!storedKey) {
    return "";
  }
  if (storedKey === AZURE_API_KEY_ENV_REF) {
    return process.env[AZURE_API_KEY_ENV]?.trim() ?? "";
  }
  return storedKey;
}
