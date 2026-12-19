import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchBoundThirdPartyModels,
  thirdPartyCatalogEntries,
} from "../../lib/fireworks/third-party-models.mjs";
import { isThirdPartyModelId } from "../../lib/fireworks/model-specs.mjs";
import { fullFireworksResourceId, normalizeModelId } from "../../lib/fireworks/model-id.mjs";
import { isModelInCatalog } from "../../lib/fireworks/model-access.mjs";
import { organizeCatalogForDisplay } from "../../lib/fireworks/model-list.mjs";
import {
  loadServerlessCatalog,
  registerableModelIds,
} from "../../lib/fireworks/models.mjs";
import { resolveManagedDisplayName } from "../../lib/fireworks/model-display.mjs";
import { lookupFireworksModelLimits } from "../../lib/fireworks/model-specs.mjs";
import {
  expireCatalogCache,
  setServerlessCatalogSnapshot,
} from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModelRows, withTempHomeEnv } from "../helpers.mjs";

const row = (modelId, extra = {}) => ({ modelId, bound: true, ...extra });

const json = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers({ "x-fireworks-account-id": "acct-test" }),
  json: async () => body,
  text: async () => JSON.stringify(body),
});

/** A gateway that serves the catalog and answers the provider-model lookup with `thirdParty(url)`. */
function gateway(thirdParty, extraFireworksRows = []) {
  const calls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.endsWith("/verifyApiKey")) return json({});
    if (href.includes("/thirdPartyModels")) return thirdParty(new URL(href));
    return json({ object: "list", data: [...mockServerlessModelRows(), ...extraFireworksRows] });
  };
  return { fetchImpl, calls };
}

async function withGateway(fetchImpl, fn) {
  const previous = {
    optIn: process.env.NEXUS_TEST_THIRD_PARTY_MODELS,
    off: process.env.NEXUS_THIRD_PARTY_MODELS,
    debug: process.env.NEXUS_DEBUG,
    fetch: globalThis.fetch,
  };
  process.env.NEXUS_TEST_THIRD_PARTY_MODELS = "1";
  delete process.env.NEXUS_THIRD_PARTY_MODELS;
  delete process.env.NEXUS_DEBUG;
  globalThis.fetch = fetchImpl;
  setServerlessCatalogSnapshot(null);
  try {
    await withTempHomeEnv("third-party", fn);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [name, value] of [
      ["NEXUS_TEST_THIRD_PARTY_MODELS", previous.optIn],
      ["NEXUS_THIRD_PARTY_MODELS", previous.off],
      ["NEXUS_DEBUG", previous.debug],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    setServerlessCatalogSnapshot(null);
  }
}

describe("provider model ids", () => {
  test("only Claude, GPT and Gemini ids count", () => {
    for (const id of ["claude-example-2", "claude-example-1[1m]", "gpt-0-example", "gpt-0.5-example", "gemini-example-1"]) {
      assert.equal(isThirdPartyModelId(id), true, id);
    }
    for (const id of ["claude", "claude-default", "gpt-oss-120b", "grok-example", "auto", "kimi-k3",
      "accounts/fireworks/models/claude-example-2", "accounts/acme/deployments/gpt-0-example", "", null]) {
      assert.equal(isThirdPartyModelId(id), false, String(id));
    }
  });

  test("a provider model has no accounts/fireworks path", () => {
    assert.equal(fullFireworksResourceId("gpt-0-example"), "gpt-0-example");
    assert.equal(fullFireworksResourceId("gemini-example-1"), "gemini-example-1");
    assert.equal(normalizeModelId("claude-example-2[1m]"), "claude-example-2");
    assert.equal(fullFireworksResourceId("gpt-oss-120b"), "accounts/fireworks/models/gpt-oss-120b");
  });
});

describe("thirdPartyCatalogEntries", () => {
  test("keeps bound rows, one per model, and drops what the account can't route", () => {
    const entries = thirdPartyCatalogEntries([
      row("claude-example-2", { providerType: "PROVIDER_TYPE_ANTHROPIC", vendor: "anthropic", displayName: "Claude Example 2", contextLength: 200_000 }),
      row("claude-example-2", { providerType: "PROVIDER_TYPE_BEDROCK", vendor: "anthropic", contextLength: 1_000_000 }),
      row("claude-example-1", { displayName: "Claude Example 1", contextLength: 200_000 }),
      row("claude-example-1[1m]", { contextLength: 1_000_000 }),
      row("claude-example-3[1m]", { contextLength: 1_000_000 }),
      row("gpt-0-example", { bound: false }),
      row("gpt-0-\u001b[2Jexample"),
      row("gemini-example-1", { bound: "true" }),
      row("grok-example"),
      row(""),
      null,
    ]);
    assert.deepEqual(entries.map((entry) => entry.id), ["claude-example-2", "claude-example-1"]);
    assert.deepEqual(entries.map((entry) => entry.contextLength), [1_000_000, 200_000]);
    assert.deepEqual(entries.map((entry) => entry.displayName), ["Claude Example 2", "Claude Example 1"]);
    assert.ok(entries.every((entry) => entry.thirdParty === true && entry.shortId === entry.id));
    assert.deepEqual(thirdPartyCatalogEntries(undefined), []);
  });

  test("a [1m] row listed before its base row never names the entry", () => {
    const entries = thirdPartyCatalogEntries([
      row("claude-example-1[1m]", { contextLength: 1_000_000 }),
      row("claude-example-1", { displayName: "Claude Example 1", contextLength: 200_000 }),
    ]);
    assert.deepEqual(
      entries.map((entry) => [entry.id, entry.displayName, entry.contextLength]),
      [["claude-example-1", "Claude Example 1", 200_000]],
    );
  });

  test("control characters never reach a name", () => {
    const [entry] = thirdPartyCatalogEntries([row("gpt-0-example", { displayName: "GPT\u001b[2J Example\u0007", vendor: "open\u009bai" })]);
    assert.deepEqual([entry.displayName, entry.vendor], ["GPT[2J Example", "openai"]);
  });

  test("reads snake_case rows too", () => {
    const [entry] = thirdPartyCatalogEntries([{ model_id: "gpt-0-example", bound: true, display_name: "GPT Example", context_length: 400_000 }]);
    assert.deepEqual([entry.id, entry.displayName, entry.contextLength], ["gpt-0-example", "GPT Example", 400_000]);
  });
});

describe("fetchBoundThirdPartyModels", () => {
  test("stays offline in specs unless one opts in", async () => {
    const { fetchImpl, calls } = gateway(() => json({ thirdPartyModels: [row("gpt-0-example")] }));
    await withGateway(fetchImpl, async () => {
      delete process.env.NEXUS_TEST_THIRD_PARTY_MODELS;
      assert.deepEqual(await fetchBoundThirdPartyModels("fw_test_key"), []);
      assert.deepEqual(calls, []);
    });
  });

  test("asks for the account's bound rows and follows pages", async () => {
    const { fetchImpl, calls } = gateway((url) => (url.searchParams.get("pageToken")
      ? json({ thirdPartyModels: [row("gpt-0-example")] })
      : json({ thirdPartyModels: [row("claude-example-2")], nextPageToken: "next" })));
    await withGateway(fetchImpl, async () => {
      const entries = await fetchBoundThirdPartyModels("fw_test_key");
      assert.deepEqual(entries.map((entry) => entry.id), ["claude-example-2", "gpt-0-example"]);
      const lookups = calls.filter((href) => href.includes("/thirdPartyModels")).map((href) => new URL(href));
      assert.equal(lookups.length, 2);
      assert.equal(lookups[0].pathname, "/v1/accounts/acct-test/thirdPartyModels");
      assert.equal(lookups[0].searchParams.get("boundOnly"), "true");
      assert.equal(lookups[1].searchParams.get("pageToken"), "next");
    });
  });

  test("a refusal is an account without provider models; no answer is unknown", async () => {
    for (const [status, expected] of [[404, []], [403, []], [400, []], [429, null], [503, null]]) {
      const { fetchImpl } = gateway(() => json({}, status));
      await withGateway(fetchImpl, async () => {
        assert.deepEqual(await fetchBoundThirdPartyModels("fw_test_key"), expected, String(status));
      });
    }
    await withGateway(async () => { throw new Error("getaddrinfo ENOTFOUND"); }, async () => {
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key"), null);
    });
    const { fetchImpl: emptyBody } = gateway(() => json(null));
    await withGateway(emptyBody, async () => {
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key"), null);
    });
  });

  test("a lookup that hangs or fails after the key check is no answer", async () => {
    const hang = async (url, init) => {
      if (String(url).endsWith("/verifyApiKey")) return json({});
      return new Promise((_resolve, reject) => {
        // AbortSignal.timeout does not hold the event loop open.
        const keepAlive = setTimeout(() => {}, 10_000);
        init.signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(init.signal.reason);
        });
      });
    };
    await withGateway(hang, async () => {
      const started = Date.now();
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key", { timeoutMs: 50 }), null);
      assert.ok(Date.now() - started < 5_000, "bounded by timeoutMs");
    });
    const { fetchImpl: broken } = gateway(() => { throw new Error("socket hang up"); });
    await withGateway(broken, async () => {
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key"), null);
    });
  });

  test("an oversized page is no answer", async () => {
    const huge = "x".repeat(9 * 1024 * 1024);
    const { fetchImpl } = gateway(() => new Response(
      JSON.stringify({ thirdPartyModels: [row("gpt-0-example", { displayName: huge })] }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    await withGateway(fetchImpl, async () => {
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key"), null);
    });
  });

  test("NEXUS_DEBUG=1 says why a lookup got no answer; a refusal stays silent", async () => {
    const lines = [];
    const write = process.stderr.write;
    for (const [status, expected] of [[503, [/provider model lookup got no answer: HTTP 503/]], [404, []]]) {
      const { fetchImpl } = gateway(() => json({}, status));
      await withGateway(fetchImpl, async () => {
        process.env.NEXUS_DEBUG = "1";
        lines.length = 0;
        process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
        try {
          await fetchBoundThirdPartyModels("fw_test_key");
        } finally {
          process.stderr.write = write;
        }
        const mine = lines.filter((line) => line.includes("provider model lookup"));
        assert.equal(mine.length, expected.length, String(status));
        expected.forEach((pattern, index) => assert.match(mine[index], pattern));
      });
    }
  });

  test("a page token that never ends is no answer, not a hang", async () => {
    const { fetchImpl, calls } = gateway(() => json({ thirdPartyModels: [row("gpt-0-example")], nextPageToken: "again" }));
    await withGateway(fetchImpl, async () => {
      assert.equal(await fetchBoundThirdPartyModels("fw_test_key"), null);
      assert.ok(calls.length < 30, `made ${calls.length} requests`);
    });
  });

  test("NEXUS_THIRD_PARTY_MODELS=0 switches the lookup off", async () => {
    const { fetchImpl, calls } = gateway(() => json({ thirdPartyModels: [row("gpt-0-example")] }));
    await withGateway(fetchImpl, async () => {
      process.env.NEXUS_THIRD_PARTY_MODELS = "0";
      assert.deepEqual(await fetchBoundThirdPartyModels("fw_test_key"), []);
      assert.deepEqual(calls, []);
    });
  });
});

describe("the account catalog carries its provider models", () => {
  const bound = [
    row("claude-example-2", { displayName: "Claude Example 2", contextLength: 1_000_000 }),
    row("claude-example-1", { displayName: "Claude Example 1", contextLength: 200_000 }),
    row("gpt-0-example", { displayName: "GPT Example", contextLength: 400_000 }),
    row("claude-example-unbound", { bound: false }),
  ];

  test("bound rows join the Fireworks rows, every version kept", async () => {
    const { fetchImpl } = gateway(() => json({ thirdPartyModels: bound }));
    await withGateway(fetchImpl, async () => {
      const { catalog } = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      const ids = registerableModelIds(catalog);
      assert.deepEqual(ids.filter(isThirdPartyModelId), ["claude-example-2", "claude-example-1", "gpt-0-example"]);
      assert.ok(ids.includes("auto"));
      assert.ok(ids.some((id) => id.startsWith("accounts/fireworks/")), "Fireworks rows stay");
      assert.equal(isModelInCatalog("gpt-0-example", catalog), true);
      assert.equal(isModelInCatalog("claude-example-unbound", catalog), false);
      assert.equal(resolveManagedDisplayName("claude-example-1"), "Claude Example 1");
      assert.equal(lookupFireworksModelLimits("gpt-0-example").contextWindow, 400_000);
      const section = organizeCatalogForDisplay(catalog).find((entry) => entry.title === "PROVIDER MODELS");
      assert.deepEqual(section.entries.map((entry) => entry.shortId), ["claude-example-1", "claude-example-2", "gpt-0-example"]);
    });
  });

  test("a Fireworks row wins over a provider row with its id", async () => {
    const fireworksRows = mockServerlessModelRows({
      name: "accounts/fireworks/models/gemini-example-1",
      display_name: "Fireworks Row",
      context_length: 123_456,
    });
    const { fetchImpl } = gateway(
      () => json({ thirdPartyModels: [row("gemini-example-1", { displayName: "Provider Row", contextLength: 999_999 })] }),
      fireworksRows,
    );
    await withGateway(fetchImpl, async () => {
      const { catalog } = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      const matches = catalog.filter((entry) => entry.shortId === "gemini-example-1");
      assert.equal(matches.length, 1);
      assert.equal(matches[0].thirdParty, undefined);
      assert.equal(matches[0].displayName, "Fireworks Row");
    });
  });

  test("an account with none sees the catalog it always had", async () => {
    const { fetchImpl } = gateway(() => json({}, 404));
    await withGateway(fetchImpl, async () => {
      const { catalog } = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      assert.deepEqual(registerableModelIds(catalog).filter(isThirdPartyModelId), []);
      assert.equal(organizeCatalogForDisplay(catalog).some((entry) => entry.title === "PROVIDER MODELS"), false);
    });
  });

  test("a lookup with no answer keeps the rows this key last had; a definite empty answer drops them", async () => {
    let answer = () => json({ thirdPartyModels: bound });
    const { fetchImpl } = gateway(() => answer());
    await withGateway(fetchImpl, async (home) => {
      await loadServerlessCatalog({ apiKey: "fw_test_key" });

      answer = () => json({}, 503);
      expireCatalogCache(home);
      setServerlessCatalogSnapshot(null);
      const kept = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      assert.equal(kept.source, "network");
      assert.deepEqual(
        registerableModelIds(kept.catalog).filter(isThirdPartyModelId),
        ["claude-example-2", "claude-example-1", "gpt-0-example"],
      );

      answer = () => json({ thirdPartyModels: [] });
      expireCatalogCache(home);
      setServerlessCatalogSnapshot(null);
      const dropped = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      assert.deepEqual(registerableModelIds(dropped.catalog).filter(isThirdPartyModelId), []);
    });
  });

  test("a first lookup with no answer is not cached as the account's list", async () => {
    let answer = () => json({}, 503);
    const { fetchImpl } = gateway(() => answer());
    await withGateway(fetchImpl, async () => {
      const first = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      assert.ok(first.catalog.length > 0, "the Fireworks rows are still served");
      answer = () => json({ thirdPartyModels: bound });
      setServerlessCatalogSnapshot(null);
      const second = await loadServerlessCatalog({ apiKey: "fw_test_key" });
      assert.equal(isModelInCatalog("gpt-0-example", second.catalog), true);
    });
  });

  test("another key never inherits the rows", async () => {
    let answer = () => json({ thirdPartyModels: bound });
    const { fetchImpl } = gateway(() => answer());
    await withGateway(fetchImpl, async () => {
      await loadServerlessCatalog({ apiKey: "fw_test_key" });
      answer = () => json({}, 503);
      setServerlessCatalogSnapshot(null);
      const other = await loadServerlessCatalog({ apiKey: "fw_other_key" });
      assert.deepEqual(registerableModelIds(other.catalog).filter(isThirdPartyModelId), []);
    });
  });
});
