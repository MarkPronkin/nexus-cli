import process from "node:process";
import { verifyFireworksApiKey } from "../keys/verify-api-key.mjs";
import { FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS, isDefiniteRefusal, readBoundedJson } from "./gateway-fetch.mjs";
import { isThirdPartyModelId } from "./model-specs.mjs";
import { FIREWORKS_GATEWAY_URL } from "./models.mjs";

const PAGE_SIZE = 1000;
// A catalog larger than this is a paging loop, not a model list.
const MAX_PAGES = 20;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** @typedef {{ id: string, shortId: string, displayName: string, kind: "serverless", thirdParty: true, vendor: string, contextLength: number | null }} ThirdPartyCatalogEntry */

// Gateway text reaches the terminal and harness config files.
const printable = (value) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim() : "");

/** @param {import("./models.mjs").CatalogEntry} entry */
export function isThirdPartyCatalogEntry(entry) {
  return entry?.thirdParty === true;
}

/**
 * Catalog rows for the provider models an account can route, one per model
 * id. A model reachable through several providers (a direct key and Bedrock)
 * is one row, with the largest context any of them reports. `[1m]` variants
 * add no row: harnesses that use the suffix add it themselves. Ids of other providers are left out: a picker row for
 * one could only fail.
 * @param {object[]} rows `thirdPartyModels` from the gateway
 * @returns {ThirdPartyCatalogEntry[]}
 */
export function thirdPartyCatalogEntries(rows) {
  const bound = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ row, raw: String(row?.modelId ?? row?.model_id ?? "").trim() }))
    // A `[1m]` variant says nothing about its base id, so it adds no row.
    .filter(({ row, raw }) => row?.bound === true && isThirdPartyModelId(raw) && !/\[1m\]$/i.test(raw));
  const byId = new Map();
  for (const { row, raw: id } of bound) {
    const existing = byId.get(id);
    const contextLength = Number(row.contextLength ?? row.context_length);
    const known = Number.isFinite(contextLength) && contextLength > 0 ? contextLength : null;
    if (existing) {
      if (known && (!existing.contextLength || known > existing.contextLength)) {
        existing.contextLength = known;
      }
      continue;
    }
    const displayName = printable(row.displayName ?? row.display_name);
    byId.set(id, {
      id,
      shortId: id,
      displayName: displayName || id,
      kind: "serverless",
      thirdParty: true,
      vendor: printable(row.vendor),
      contextLength: known,
    });
  }
  return [...byId.values()];
}

/**
 * The provider models `apiKey`'s account can route right now (a connected
 * key, plus a route on Bedrock). `[]` is a definite answer, including an
 * account without the feature; `null` means the lookup got no answer, so the
 * caller keeps what it already has. Never throws.
 * @param {string} apiKey
 * @param {{ timeoutMs?: number, gatewayUrl?: string }} [options] bounds the whole lookup; 0 keeps the gateway default.
 * @returns {Promise<ThirdPartyCatalogEntry[] | null>}
 */
export async function fetchBoundThirdPartyModels(apiKey, { timeoutMs = 0, gatewayUrl = "" } = {}) {
  // Specs stay offline, like the plan lookup; one that covers provider models
  // opts in and answers from the mock gateway.
  if (process.env.NEXUS_THIRD_PARTY_MODELS === "0"
    || (process.env.NEXUS_TEST === "1" && process.env.NEXUS_TEST_THIRD_PARTY_MODELS !== "1")) {
    return [];
  }
  try {
    const base = (gatewayUrl?.trim() || process.env.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL)
      .replace(/\/+$/, "");
    // One budget for the whole lookup, pages included, so it never outlasts
    // a single catalog request.
    const budgetMs = timeoutMs > 0 ? timeoutMs : FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS;
    const deadline = Date.now() + budgetMs;
    const remaining = () => deadline - Date.now();
    const verified = await verifyFireworksApiKey(apiKey, { gatewayUrl: base, timeoutMs: budgetMs, quiet: true });
    const accountId = String(verified?.accountId ?? "").trim().replace(/^accounts\//, "");
    if (!verified?.ok || !accountId) {
      if (verified?.ok || isDefiniteRefusal(verified?.status)) {
        return [];
      }
      return noAnswer(`key check ${verified?.status ?? "failed"}`);
    }
    const rows = [];
    let pageToken = "";
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (remaining() <= 0) {
        return noAnswer("timed out");
      }
      const query = new URLSearchParams({ boundOnly: "true", pageSize: String(PAGE_SIZE) });
      if (pageToken) {
        query.set("pageToken", pageToken);
      }
      const response = await fetch(
        `${base}/v1/accounts/${encodeURIComponent(accountId)}/thirdPartyModels?${query}`,
        {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
          signal: AbortSignal.timeout(remaining()),
        },
      );
      if (!response.ok) {
        return isDefiniteRefusal(response.status) ? [] : noAnswer(`HTTP ${response.status}`);
      }
      const body = await readBoundedJson(response, MAX_PAGE_BYTES);
      if (!body || typeof body !== "object") {
        return noAnswer("unreadable response");
      }
      rows.push(...(Array.isArray(body?.thirdPartyModels) ? body.thirdPartyModels : []));
      pageToken = body?.nextPageToken ?? "";
      if (!pageToken) {
        return thirdPartyCatalogEntries(rows);
      }
    }
    return noAnswer("too many pages");
  } catch (error) {
    return noAnswer(error?.name || "request failed");
  }
}

/** One line on stderr with NEXUS_DEBUG=1, so lost picker rows can be told from an account without any. */
function noAnswer(reason) {
  try {
    if (process.env.NEXUS_DEBUG === "1") {
      process.stderr.write(`[nexus] provider model lookup got no answer: ${reason}\n`);
    }
  } catch {
    // Diagnostics must never break the catalog.
  }
  return null;
}
