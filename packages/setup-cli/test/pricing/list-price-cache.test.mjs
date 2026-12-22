import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LABEL_MAX } from "../../lib/ui/sanitize.mjs";
import {
  cachedListRateTable,
  clearListPriceCache,
  deletePersistedListPriceCache,
  getListPriceRates,
  isListPriceCacheFresh,
  parseModelsDevListPrices,
  readListPriceCache,
  refreshListPriceCache,
  reloadListPriceRates,
  setListPriceCacheRates,
} from "../../lib/pricing/list-price-cache.mjs";
import {
  canonicalGoogleModelId,
  canonicalOpenAiModelId,
  dropTrailingQualifier,
  isOpenAiPricedModelId,
  providerListLabel,
  providerListPricing,
} from "../../lib/demo/list-pricing.mjs";

// Never touch the network from specs; refreshListPriceCache short-circuits.
process.env.NEXUS_TEST = "1";
// HOME-based cache paths like the serverless catalog spec: opt out of the
// shared NEXUS_CACHE_DIR override, each case gets its own temp HOME.
delete process.env.NEXUS_CACHE_DIR;

function withTempHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), "fc-list-price-test-"));
  const prev = process.env.HOME;
  process.env.HOME = home;
  const done = () => {
    process.env.HOME = prev;
    rmSync(home, { recursive: true, force: true });
  };
  let result;
  try {
    result = fn(home);
  } catch (error) {
    done();
    throw error;
  }
  if (result?.then) {
    return result.then(
      (value) => {
        done();
        return value;
      },
      (error) => {
        done();
        throw error;
      },
    );
  }
  done();
  return result;
}

function fixtureDoc() {
  return {
    anthropic: {
      models: {
        "claude-opus-5-5": {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
          experimental: {
            modes: { fast: { cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } } },
          },
        },
        "claude-sonnet-5": {
          id: "claude-sonnet-5",
          name: "Claude Sonnet 5",
          cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
        },
        "retired-row": {
          id: "retired-row",
          name: "Retired",
          cost: { input: 0, output: 0 },
        },
      },
    },
    openai: {
      models: {
        "gpt-5.5": {
          id: "gpt-5.5",
          name: "GPT-5.5",
          cost: {
            input: 5,
            output: 30,
            cache_read: 0.5,
            tiers: [{ input: 10, output: 45, cache_read: 1, tier: { type: "context", size: 272000 } }],
          },
        },
        "gpt-9-future": {
          id: "gpt-9-future",
          name: "GPT-9 Future",
          cost: { input: 7, output: 35, cache_read: 0.7, cache_write: 8.75 },
        },
      },
    },
    google: {
      models: {
        "example-google-model": {
          id: "example-google-model",
          name: "Example Google Model",
          cost: { input: 3, output: 15, cache_read: 0.15, input_audio: 3 },
        },
        "example-google-tiered": {
          id: "example-google-tiered",
          name: "Example Google Tiered",
          cost: {
            input: 2,
            output: 12,
            cache_read: 0.2,
            tiers: [{ input: 4, output: 18, cache_read: 0.4, tier: { type: "context", size: 200000 } }],
          },
        },
        "example-google-legacy-tier": {
          id: "example-google-legacy-tier",
          name: "Example Google Legacy Tier",
          cost: { input: 1, output: 5, context_over_200k: { input: 2, output: 7.5 } },
        },
        "example-google-free": {
          id: "example-google-free",
          name: "Example Google Free",
          cost: { input: 0, output: 0 },
        },
      },
    },
  };
}

describe("parseModelsDevListPrices", () => {
  it("derives Anthropic rows with 5m/1h write rules and fast tiers", () => {
    const rates = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
    assert.deepEqual(rates.anthropic["claude-opus-5-5"], {
      label: "Claude Opus 5.5",
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite5m: 5,
      cacheWrite1h: 8,
      source: "https://models.dev",
      fast: { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 16 },
    });
  });

  it("derives OpenAI writes and long-context tiers from context rows", () => {
    const rates = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
    const row = rates.openai["gpt-5.5"];
    // No cache_write in the fixture: single automatic cache at 1.25x input.
    assert.equal(row.cacheWrite5m, 6.25);
    assert.equal(row.cacheWrite1h, 6.25);
    assert.deepEqual(row.long, {
      input: 10,
      output: 45,
      cacheRead: 1,
      cacheWrite5m: 12.5,
      cacheWrite1h: 12.5,
      threshold: 272000,
    });
  });

  it("derives Google rows with no cache-write premium and a 200K long tier", () => {
    const rates = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
    assert.deepEqual(rates.google["example-google-model"], {
      label: "Example Google Model",
      input: 3,
      output: 15,
      cacheRead: 0.15,
      cacheWrite5m: 3,
      cacheWrite1h: 3,
      source: "https://models.dev",
    });
    assert.deepEqual(rates.google["example-google-tiered"].long, {
      input: 4,
      output: 18,
      cacheRead: 0.4,
      cacheWrite5m: 4,
      cacheWrite1h: 4,
      threshold: 200000,
    });
    // The legacy flat field carries no size: Google's default is 200K, not OpenAI's 272K.
    assert.equal(rates.google["example-google-legacy-tier"].long.threshold, 200000);
    assert.equal(rates.google["example-google-free"], undefined);
  });

  it("strips control sequences from labels and drops only a malformed row", () => {
    const doc = fixtureDoc();
    doc.google.models["example-google-model"].name = "Example\u001b]8;;https://example.com\u0007 Model\u0007";
    // A price object that cannot convert to a number makes Number() throw.
    doc.google.models["example-google-broken"] = {
      id: "example-google-broken",
      cost: { input: { valueOf: 1, toString: 1 }, output: 1 },
    };
    doc.google.models["example-google-tiered"].name = "Example\nGoogle\r\n  Tiered";
    doc.google.models["example-google-legacy-tier"].name = "x".repeat(500);
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.equal(rates.google["example-google-model"].label, "Example Model");
    // One row cell: newlines fold to spaces, and a runaway name is capped.
    assert.equal(rates.google["example-google-tiered"].label, "Example Google Tiered");
    assert.equal(rates.google["example-google-legacy-tier"].label.length, LABEL_MAX);
    assert.equal(rates.google["example-google-broken"], undefined);
    assert.equal(rates.google["example-google-tiered"].input, 2);
    assert.equal(rates.anthropic["claude-opus-5-5"].input, 4);
  });

  it("cleans the models.dev key when it is the only label left", () => {
    const doc = fixtureDoc();
    doc.google.models["example-google-\u001b]8;;https://example.com\u0007keyed"] = {
      name: null,
      id: { not: "a string" },
      cost: { input: 3, output: 15 },
    };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    const [row] = Object.entries(rates.google).filter(([key]) => key.endsWith("keyed")).map(([, value]) => value);
    assert.equal(row.label, "example-google-keyed");
  });

  it("drops a row whose rate is present but not a usable number", () => {
    const doc = fixtureDoc();
    doc.google.models["example-google-nan"] = { id: "example-google-nan", cost: { input: "n/a", output: 15 } };
    doc.google.models["example-google-negative"] = { id: "example-google-negative", cost: { input: 3, output: -15 } };
    doc.google.models["example-google-bad-cache"] = { id: "example-google-bad-cache", cost: { input: 3, output: 15, cache_read: -1 } };
    doc.google.models["example-google-string"] = { id: "example-google-string", cost: { input: "3", output: "15" } };
    doc.google.models["example-google-blank"] = { id: "example-google-blank", cost: { input: " ", output: 15 } };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    // Neither free input tokens nor spend that subtracts.
    assert.equal(rates.google["example-google-nan"], undefined);
    assert.equal(rates.google["example-google-negative"], undefined);
    assert.equal(rates.google["example-google-bad-cache"], undefined);
    assert.equal(rates.google["example-google-blank"], undefined);
    // A numeric string is still a rate.
    assert.equal(rates.google["example-google-string"].output, 15);
  });

  it("keeps standard rates but leaves long prompts unpriced when a long tier is unreadable", () => {
    const doc = fixtureDoc();
    doc.google.models["example-google-tiered"].cost.tiers[0].output = "n/a";
    // Input but no output: the tier would otherwise bill long output at 0.
    delete doc.google.models["example-google-legacy-tier"].cost.context_over_200k.output;
    // An empty tier is no tier at all.
    doc.google.models["example-google-model"].cost.context_over_200k = {};
    doc.openai.models["gpt-9-future"].cost.context_over_200k = { input: -1, output: 50 };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.deepEqual(rates.google["example-google-tiered"].long, { unpriced: true, threshold: 200000 });
    assert.deepEqual(rates.google["example-google-legacy-tier"].long, { unpriced: true, threshold: 200000 });
    assert.equal(rates.google["example-google-model"].long, undefined);
    assert.deepEqual(rates.openai["gpt-9-future"].long, { unpriced: true, threshold: 272000 });

    setListPriceCacheRates(rates);
    try {
      const at = (provider, modelId, inputTokens) => providerListPricing({ provider, modelId, inputTokens });
      assert.equal(at("google", "example-google-tiered", 100_000).inputPerMillion, 2);
      assert.equal(at("google", "example-google-tiered", 300_000).estimated, true);
      assert.equal(at("openai", "gpt-9-future", 100_000).inputPerMillion, 7);
      assert.equal(at("openai", "gpt-9-future", 300_000).estimated, true);
      // A verified bundled tier still wins over an unreadable cached one.
      setListPriceCacheRates({ openai: { "gpt-5.5": { ...rates.openai["gpt-5.5"], long: { unpriced: true, threshold: 272000 } } } });
      assert.equal(at("openai", "gpt-5.5", 300_000).inputPerMillion, 10);
    } finally {
      clearListPriceCache();
    }
  });

  it("bills Google cache writes at the input rate even when a write rate is listed", () => {
    const doc = fixtureDoc();
    doc.google.models["example-google-model"].cost.cache_write = 6;
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.equal(rates.google["example-google-model"].cacheWrite5m, 3);
    assert.equal(rates.google["example-google-model"].cacheWrite1h, 3);
  });

  it("never lets a non-string label from a hand-edited cache reach the renderer", () => {
    setListPriceCacheRates({
      google: { "example-google-model": { label: { toString: 1, valueOf: 1 }, input: 3, output: 15, source: "https://models.dev" } },
    });
    try {
      const rate = providerListPricing({ provider: "google", modelId: "example-google-model" });
      assert.equal(rate.label, "");
      assert.equal(rate.inputPerMillion, 3);
    } finally {
      clearListPriceCache();
    }
  });

  it("skips unusable rows and rejects malformed bodies", () => {
    const rates = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
    assert.equal(rates.anthropic["retired-row"], undefined);
    assert.equal(parseModelsDevListPrices("not json"), null);
    assert.equal(parseModelsDevListPrices("{}"), null);
    assert.equal(parseModelsDevListPrices(JSON.stringify({ anthropic: {} })), null);
  });
});

describe("list-price disk cache", () => {
  it("round-trips through the HOME-scoped cache file", () => {
    withTempHome(() => {
      deletePersistedListPriceCache();
      assert.equal(readListPriceCache(), null);
      assert.equal(isListPriceCacheFresh(), false);
      const rates = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
      setListPriceCacheRates(rates, { persist: true });
      const cached = readListPriceCache();
      assert.ok(cached.cachedAt > 0);
      assert.equal(cached.rates.openai["gpt-9-future"].input, 7);
      assert.equal(isListPriceCacheFresh(), true);
      deletePersistedListPriceCache();
      assert.equal(readListPriceCache(), null);
    });
  });

  it("treats a zero-age cache as stale", () => {
    withTempHome((home) => {
      deletePersistedListPriceCache();
      mkdirSync(path.join(home, ".nexus"), { recursive: true });
      writeFileSync(
        path.join(home, ".nexus", "list-price-cache.json"),
        JSON.stringify({ cachedAt: 0, rates: { anthropic: {} } }),
        { mode: 0o600 },
      );
      assert.equal(isListPriceCacheFresh(), false);
      deletePersistedListPriceCache();
    });
  });

  it("reload picks up rows another process wrote without losing memory on a missing file", () => {
    withTempHome((home) => {
      const file = path.join(home, ".nexus", "list-price-cache.json");
      setListPriceCacheRates({ anthropic: {} }, { persist: true });
      assert.deepEqual(getListPriceRates(), { anthropic: {} });
      const raw = JSON.parse(readFileSync(file, "utf8"));
      raw.rates.openai = { "gpt-9-future": { label: "GPT-9 Future", input: 7 } };
      writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
      assert.equal(getListPriceRates().openai, undefined, "memory is stale until reloaded");
      assert.equal(reloadListPriceRates().openai["gpt-9-future"].input, 7);
      rmSync(file, { force: true });
      assert.ok(reloadListPriceRates().openai, "vanished file keeps memory");
      clearListPriceCache();
    });
  });

  it("refresh short-circuits under NEXUS_TEST without network", async () => {
    await withTempHome(async () => {
      deletePersistedListPriceCache();
      assert.equal(await refreshListPriceCache(), false);
      setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
      try {
        assert.equal(await refreshListPriceCache(), true);
      } finally {
        clearListPriceCache();
      }
    });
  });
});

describe("models.dev row guards", () => {
  it("drops a row that omits its input or output rate instead of pricing it at 0", () => {
    const doc = { google: { models: {
      "example-no-output": { id: "example-no-output", cost: { input: 3 } },
      "example-no-input": { id: "example-no-input", cost: { output: 15 } },
      "example-whole": { id: "example-whole", cost: { input: 3, output: 15 } },
    } } };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.deepEqual(Object.keys(rates.google), ["example-whole"]);
  });

  it("caps rows per provider, skips overlong keys and cleans the family", () => {
    const models = {};
    for (let i = 0; i < 1500; i++) {
      models[`example-model-${i}`] = { id: `example-model-${i}`, cost: { input: 1, output: 2 } };
    }
    models["example-model-0"].family = "fam\u001b[31mily\n";
    const rates = parseModelsDevListPrices(JSON.stringify({ google: { models } }));
    assert.equal(Object.keys(rates.google).length, 1000);
    assert.equal(rates.google["example-model-0"].family, "family");
    const long = { ["x".repeat(129)]: { cost: { input: 1, output: 2 } }, ["y".repeat(128)]: { cost: { input: 1, output: 2 } } };
    assert.deepEqual(Object.keys(parseModelsDevListPrices(JSON.stringify({ google: { models: long } })).google), ["y".repeat(128)]);
  });

  it("takes long-tier rates from the legacy field when the context row names only the size", () => {
    const doc = { google: { models: { "example-split-tier": { cost: {
      input: 1, output: 5,
      tiers: [{ tier: { type: "context", size: 128000 } }],
      context_over_200k: { input: 2, output: 7.5 },
    } } } } };
    const long = parseModelsDevListPrices(JSON.stringify(doc)).google["example-split-tier"].long;
    assert.equal(long.threshold, 128000);
    assert.equal(long.input, 2);
    assert.equal(long.output, 7.5);
  });

  it("reads a FIFO or oversized file at the cache path as no cache, without blocking", { skip: process.platform === "win32" }, async () => {
    const { execFileSync } = await import("node:child_process");
    await withTempHome((home) => {
      setListPriceCacheRates({ google: { "example-google-model": { input: 1, output: 2 } } }, { persist: true });
      const file = path.join(home, ".nexus", "list-price-cache.json");
      assert.ok(readListPriceCache());
      rmSync(file, { force: true });
      execFileSync("mkfifo", [file]);
      // In a child with a deadline: a blocking read would hang this process
      // instead of failing, so the child is killed and the test fails.
      const lib = new URL("../../lib/pricing/list-price-cache.mjs", import.meta.url).href;
      const env = { ...process.env, HOME: home };
      delete env.NEXUS_CACHE_DIR;
      const out = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(lib)}); process.stdout.write(JSON.stringify(m.readListPriceCache()));`,
      ], { env, timeout: 10_000, encoding: "utf8" });
      assert.equal(out, "null");
      rmSync(file, { force: true });
      writeFileSync(file, " ".repeat(4 * 1024 * 1024 + 1), { mode: 0o600 });
      assert.equal(readListPriceCache(), null);
      clearListPriceCache();
    });
  });

  it("ignores a cache file that is a symlink or that others can write", { skip: process.platform === "win32" }, () => {
    withTempHome((home) => {
      setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())), { persist: true });
      const file = path.join(home, ".nexus", "list-price-cache.json");
      assert.ok(readListPriceCache());
      chmodSync(file, 0o666);
      assert.equal(readListPriceCache(), null);
      chmodSync(file, 0o600);
      const target = path.join(home, "elsewhere.json");
      renameSync(file, target);
      symlinkSync(target, file);
      assert.equal(readListPriceCache(), null);
      clearListPriceCache();
    });
  });

  it("starts a new retry window once a fresh partial cache has expired", async () => {
    const { clearModelsDevApiForTests } = await import("../../lib/pricing/models-dev.mjs");
    const realFetch = globalThis.fetch;
    const prevTest = process.env.NEXUS_TEST;
    await withTempHome(async (home) => {
      clearListPriceCache();
      const file = path.join(home, ".nexus", "list-price-cache.json");
      mkdirSync(path.dirname(file), { recursive: true });
      // A partial cache saved fresh one window ago, now long expired.
      writeFileSync(file, JSON.stringify({ cachedAt: 1, partial: true, rates: parseModelsDevListPrices(JSON.stringify(fixtureDoc())) }), { mode: 0o600 });
      globalThis.fetch = async () => new Response(JSON.stringify({ google: fixtureDoc().google }), { status: 200 });
      process.env.NEXUS_TEST = "0";
      clearModelsDevApiForTests();
      try {
        assert.equal(await refreshListPriceCache(), true);
        // Still partial: saved stale so the next refresh retries in this window too.
        assert.equal(readListPriceCache().cachedAt, 0);
        assert.equal(isListPriceCacheFresh(), false);
      } finally {
        globalThis.fetch = realFetch;
        process.env.NEXUS_TEST = prevTest;
        clearModelsDevApiForTests();
        clearListPriceCache();
      }
    });
  });

  it("never replaces a usable cache with one the reader would refuse", () => {
    withTempHome((home) => {
      setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())), { persist: true });
      const file = path.join(home, ".nexus", "list-price-cache.json");
      const before = readFileSync(file, "utf8");
      const huge = { google: { "example-huge": { label: "x".repeat(5 * 1024 * 1024), input: 1, output: 2 } } };
      setListPriceCacheRates(huge, { persist: true });
      assert.equal(readFileSync(file, "utf8"), before);
      clearListPriceCache();
    });
  });

  it("retries the same download in-process when its cache write failed", async () => {
    const { clearModelsDevApiForTests } = await import("../../lib/pricing/models-dev.mjs");
    const realFetch = globalThis.fetch;
    const prevTest = process.env.NEXUS_TEST;
    await withTempHome(async (home) => {
      clearListPriceCache();
      // A file where the cache directory should be makes the write fail.
      const dir = path.join(home, ".nexus");
      writeFileSync(dir, "not a directory");
      globalThis.fetch = async () => new Response(JSON.stringify(fixtureDoc()), { status: 200 });
      process.env.NEXUS_TEST = "0";
      clearModelsDevApiForTests();
      try {
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(readListPriceCache(), null);
        rmSync(dir, { force: true });
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(readListPriceCache().rates.google["example-google-model"].input, 3);
      } finally {
        globalThis.fetch = realFetch;
        process.env.NEXUS_TEST = prevTest;
        clearModelsDevApiForTests();
        clearListPriceCache();
      }
    });
  });

  it("keeps the standard rates when a tier size cannot be read as a number", () => {
    const doc = { google: { models: { "example-odd-size": { cost: {
      input: 1, output: 5,
      tiers: [{ input: 2, output: 7.5, tier: { type: "context", size: { toString: 1 } } }],
    } } } } };
    const row = parseModelsDevListPrices(JSON.stringify(doc))?.google?.["example-odd-size"];
    assert.equal(row?.input, 1);
    assert.equal(row?.long?.threshold, 200000);
  });

  it("counts a provider missing from both the body and the cache as partial", async () => {
    const { clearModelsDevApiForTests } = await import("../../lib/pricing/models-dev.mjs");
    const realFetch = globalThis.fetch;
    const prevTest = process.env.NEXUS_TEST;
    await withTempHome(async () => {
      clearListPriceCache();
      const noGoogle = { anthropic: fixtureDoc().anthropic, openai: fixtureDoc().openai };
      globalThis.fetch = async () => new Response(JSON.stringify(noGoogle), { status: 200 });
      process.env.NEXUS_TEST = "0";
      clearModelsDevApiForTests();
      try {
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(isListPriceCacheFresh(), false);
        assert.equal(readListPriceCache().partial, true);
      } finally {
        globalThis.fetch = realFetch;
        process.env.NEXUS_TEST = prevTest;
        clearModelsDevApiForTests();
        clearListPriceCache();
      }
    });
  });

  it("leaves long prompts unpriced when a sized context tier has no rates anywhere", () => {
    const doc = { google: { models: {
      "example-bare-tier": { cost: { input: 1, output: 5, tiers: [{ tier: { type: "context", size: 128000 } }] } },
      "example-empty-tier": { cost: { input: 1, output: 5, tiers: [{ tier: { type: "context" } }] } },
    } } };
    const rates = parseModelsDevListPrices(JSON.stringify(doc)).google;
    assert.deepEqual(rates["example-bare-tier"].long, { unpriced: true, threshold: 128000 });
    // No size and no rates says nothing about a long tier.
    assert.equal(rates["example-empty-tier"].long, undefined);
  });

  it("a partial refresh keeps the newest table another process wrote", async () => {
    const { clearModelsDevApiForTests } = await import("../../lib/pricing/models-dev.mjs");
    const realFetch = globalThis.fetch;
    const prevTest = process.env.NEXUS_TEST;
    await withTempHome(async (home) => {
      setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
      const newer = parseModelsDevListPrices(JSON.stringify(fixtureDoc()));
      newer.google["example-google-model"].input = 9;
      const file = path.join(home, ".nexus", "list-price-cache.json");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ cachedAt: 1, rates: newer }), { mode: 0o600 });
      globalThis.fetch = async () => new Response(JSON.stringify({ openai: fixtureDoc().openai }), { status: 200 });
      process.env.NEXUS_TEST = "0";
      clearModelsDevApiForTests();
      try {
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(readListPriceCache().rates.google["example-google-model"].input, 9);
      } finally {
        globalThis.fetch = realFetch;
        process.env.NEXUS_TEST = prevTest;
        clearModelsDevApiForTests();
        clearListPriceCache();
      }
    });
  });

  it("a refresh missing a provider keeps that provider's cached table", async () => {
    const { clearModelsDevApiForTests } = await import("../../lib/pricing/models-dev.mjs");
    const realFetch = globalThis.fetch;
    const prevTest = process.env.NEXUS_TEST;
    await withTempHome(async () => {
      // A fresh, persisted prior cache: the partial refresh must still mark it stale.
      setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())), { persist: true });
      assert.equal(isListPriceCacheFresh(), true);
      const googleOnly = { google: fixtureDoc().google };
      globalThis.fetch = async () => new Response(JSON.stringify(googleOnly), { status: 200 });
      process.env.NEXUS_TEST = "0";
      clearModelsDevApiForTests();
      try {
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(getListPriceRates().anthropic["claude-opus-5-5"].input, 4);
        assert.equal(getListPriceRates().openai["gpt-9-future"].input, 7);
        assert.equal(readListPriceCache().rates.anthropic["claude-opus-5-5"].input, 4);
        // Retained tables are not fresh: the next ordinary refresh retries.
        assert.equal(isListPriceCacheFresh(), false);
        // The same process re-applying its memoized download is not a retry.
        assert.equal(await refreshListPriceCache(), true);
        assert.equal(isListPriceCacheFresh(), false);
        // A second partial body in a row (a later process) is saved fresh:
        // one retry per TTL, not one per command.
        clearListPriceCache();
        clearModelsDevApiForTests();
        assert.equal(await refreshListPriceCache(), true);
        assert.equal(isListPriceCacheFresh(), true);
        assert.equal(readListPriceCache().partial, true);
        assert.equal(getListPriceRates().anthropic["claude-opus-5-5"].input, 4);
        // A complete body clears the partial mark.
        globalThis.fetch = async () => new Response(JSON.stringify(fixtureDoc()), { status: 200 });
        clearModelsDevApiForTests();
        assert.equal(await refreshListPriceCache({ force: true }), true);
        assert.equal(isListPriceCacheFresh(), true);
        assert.equal(readListPriceCache().partial, false);
      } finally {
        globalThis.fetch = realFetch;
        process.env.NEXUS_TEST = prevTest;
        clearModelsDevApiForTests();
        clearListPriceCache();
      }
    });
  });
});

describe("multiline cached names", () => {
  it("collapses a name with newlines and tabs to one line, direct and as a copy", () => {
    const doc = { openai: { models: { "gpt-6-sol": { id: "gpt-6-sol", name: "GPT-6\nSol\r\t", cost: { input: 2, output: 8 } } } } };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.equal(rates.openai["gpt-6-sol"].label, "GPT-6 Sol");
    setListPriceCacheRates(rates);
    try {
      assert.equal(providerListPricing({ provider: "openai", modelId: "gpt-6-sol" }).label, "GPT-6 Sol");
      assert.equal(providerListPricing({ provider: "openai", modelId: "gpt-6-sol-bedrock" }).label, "GPT-6 Sol (Bedrock)");
    } finally {
      clearListPriceCache();
    }
  });
});

describe("providerListPricing with list-price cache", () => {
  it("prices cache-only models without a static row", () => {
    setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
    try {
      const rate = providerListPricing({ provider: "anthropic", modelId: "claude-opus-5-5" });
      assert.equal(rate.estimated, false);
      assert.equal(rate.label, "Claude Opus 5.5");
      assert.equal(rate.inputPerMillion, 4);
      assert.equal(rate.outputPerMillion, 20);
      assert.equal(rate.cachedInputPerMillion, 0.2);
      assert.equal(rate.source, "https://models.dev");
      const fast = providerListPricing({ provider: "anthropic", modelId: "claude-opus-5-5", speed: "fast" });
      assert.equal(fast.inputPerMillion, 8);
      assert.equal(fast.outputPerMillion, 40);
    } finally {
      clearListPriceCache();
    }
  });

  it("matches provider prefixes, context tags, and snapshot dates against cached keys", () => {
    setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
    try {
      for (const id of [
        "anthropic/claude-opus-5-5",
        "claude-opus-5-5[1m]",
        "claude-opus-5-5-20260922",
      ]) {
        assert.equal(
          providerListPricing({ provider: "anthropic", modelId: id }).inputPerMillion,
          4,
          id,
        );
      }
    } finally {
      clearListPriceCache();
    }
  });

  it("lets cached rows win over stale bundled rows", () => {
    setListPriceCacheRates({
      anthropic: {
        "claude-opus-5": {
          label: "Claude Opus 5",
          input: 4.5,
          output: 22,
          cacheRead: 0.45,
          cacheWrite5m: 5.5,
          cacheWrite1h: 9,
          source: "https://models.dev",
        },
      },
    });
    try {
      assert.equal(
        providerListPricing({ provider: "anthropic", modelId: "claude-opus-5" }).inputPerMillion,
        4.5,
      );
    } finally {
      clearListPriceCache();
    }
  });

  it("keeps bundled fast and long tiers when a cached row omits them", () => {
    setListPriceCacheRates({
      anthropic: {
        "claude-opus-5": {
          label: "Claude Opus 5",
          input: 4.5,
          output: 22,
          cacheRead: 0.45,
          cacheWrite5m: 5.5,
          cacheWrite1h: 9,
          source: "https://models.dev",
        },
      },
      openai: {
        "gpt-5.5": { label: "GPT-5.5", input: 5, output: 30, cacheRead: 0.5, source: "https://models.dev" },
      },
    });
    try {
      // Standard rate comes from the cache; the fast tier survives from the bundled row.
      assert.equal(
        providerListPricing({ provider: "anthropic", modelId: "claude-opus-5" }).inputPerMillion,
        4.5,
      );
      assert.equal(
        providerListPricing({ provider: "anthropic", modelId: "claude-opus-5", speed: "fast" }).inputPerMillion,
        10,
      );
      const long = providerListPricing({ provider: "openai", modelId: "gpt-5.5", inputTokens: 300_000 });
      assert.equal(long.contextTier, "long");
      assert.equal(long.inputPerMillion, 10);
    } finally {
      clearListPriceCache();
    }
  });

  it("classifies cache-only OpenAI ids without static aliases", () => {
    setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
    try {
      assert.equal(isOpenAiPricedModelId("gpt-9-future"), true);
      assert.equal(canonicalOpenAiModelId("openai/gpt-9-future"), "gpt-9-future");
      // Static rows still resolve with an empty cache behind them.
      assert.deepEqual(cachedListRateTable("openai")["gpt-9-future"].label, "GPT-9 Future");
    } finally {
      clearListPriceCache();
    }
  });

  it("prices cached Google rows and switches tiers above the threshold", () => {
    setListPriceCacheRates(parseModelsDevListPrices(JSON.stringify(fixtureDoc())));
    try {
      assert.equal(canonicalGoogleModelId("vendor/example-google-model[1m]"), "example-google-model");
      assert.equal(canonicalGoogleModelId("example-google"), null);
      const rate = providerListPricing({ provider: "google", modelId: "example-google-model" });
      assert.equal(rate.estimated, false);
      assert.equal(rate.label, "Example Google Model");
      assert.equal(rate.inputPerMillion, 3);
      assert.equal(rate.cacheReadPerMillion, 0.15);
      const at = (inputTokens) => providerListPricing({
        provider: "google",
        modelId: "example-google-tiered",
        inputTokens,
      });
      // Exactly 200K is still the standard tier; one token past it is long.
      assert.equal(at(200_000).inputPerMillion, 2);
      assert.equal(at(200_000).contextTier, "standard");
      assert.equal(at(200_001).inputPerMillion, 4);
      assert.equal(at(200_001).outputPerMillion, 18);
      assert.equal(at(200_001).cacheReadPerMillion, 0.4);
      assert.equal(at(200_001).contextTier, "long");
    } finally {
      clearListPriceCache();
    }
  });

  it("leaves Google ids unpriced with no cached row: there is no bundled fallback", () => {
    clearListPriceCache();
    assert.equal(canonicalGoogleModelId("example-google-model"), null);
    const rate = providerListPricing({ provider: "google", modelId: "example-google-model" });
    assert.equal(rate.tier, "subscription");
    assert.equal(rate.estimated, true);
  });

  it("falls back to bundled rows and estimated references with an empty cache", () => {
    clearListPriceCache();
    assert.equal(getListPriceRates(), null);
    assert.equal(
      providerListPricing({ provider: "anthropic", modelId: "claude-opus-5" }).inputPerMillion,
      5,
    );
    const unknown = providerListPricing({ provider: "anthropic", modelId: "claude-opus-9" });
    assert.equal(unknown.estimated, true);
    assert.equal(isOpenAiPricedModelId("gpt-9-future"), false);
  });
});

describe("dropTrailingQualifier", () => {
  it("drops one plain trailing parenthetical", () => {
    assert.equal(dropTrailingQualifier("GPT-6 Sol (Latest)"), "GPT-6 Sol");
    assert.equal(dropTrailingQualifier("GPT-6 Sol (Latest)  "), "GPT-6 Sol");
    assert.equal(dropTrailingQualifier("A (x) (y)"), "A (x)");
  });

  it("leaves nested, unmatched, absent, and label-less parens alone", () => {
    assert.equal(dropTrailingQualifier("A (b (c))"), "A (b (c))");
    assert.equal(dropTrailingQualifier("A (b"), "A (b");
    assert.equal(dropTrailingQualifier("A ((((("), "A (((((");
    assert.equal(dropTrailingQualifier("Plain name"), "Plain name");
    assert.equal(dropTrailingQualifier("(Latest)"), "(Latest)");
    assert.equal(dropTrailingQualifier("()"), "()");
    assert.equal(dropTrailingQualifier(""), "");
  });

  it("stays linear on a flood of unmatched openers", () => {
    const start = performance.now();
    dropTrailingQualifier(`GPT-6 Sol ${"(".repeat(200_000)})`);
    dropTrailingQualifier(`GPT-6 Sol ${"(".repeat(200_000)}`);
    assert.ok(performance.now() - start < 200);
  });
});

describe("label bounds", () => {
  it("caps cached and rate labels at a sane length", () => {
    const name = `GPT-6 Sol ${"x".repeat(5_000)}`;
    const doc = { openai: { models: { "gpt-6-sol": { id: "gpt-6-sol", name, cost: { input: 2, output: 8 } } } } };
    const rates = parseModelsDevListPrices(JSON.stringify(doc));
    assert.ok(rates.openai["gpt-6-sol"].label.length <= 120);
    setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: name } } });
    try {
      assert.ok(providerListPricing({ provider: "openai", modelId: "gpt-6-sol" }).label.length <= 120);
      assert.match(providerListPricing({ provider: "openai", modelId: "gpt-6-sol-bedrock" }).label, / \(Bedrock\)$/);
    } finally {
      clearListPriceCache();
    }
  });

  it("keeps a copy's cloud when the cached name sanitizes to nothing", () => {
    setListPriceCacheRates({ anthropic: { "claude-opus-5-5": { input: 5, output: 25, label: "\u001b[2J\u0007" } } });
    try {
      const copy = providerListPricing({ provider: "anthropic", modelId: "claude-opus-5-5-bedrock" });
      assert.equal(copy.label, "claude-opus-5-5 (Bedrock)");
      assert.equal(providerListPricing({ provider: "anthropic", modelId: "claude-opus-5-5" }).label, "");
    } finally {
      clearListPriceCache();
    }
  });
});

describe("providerListLabel", () => {
  it("matches providerListPricing labels across OpenAI aliases, cloud copies, and long-tier fallback", () => {
    setListPriceCacheRates({
      openai: {
        "example-long-override": {
          label: "Example Short",
          input: { valueOf: 1, toString: 1 },
          output: 10,
          source: "https://models.dev",
          long: { label: "Example Long", input: 4, output: 20, threshold: "200000" },
        },
        "example-short-only": {
          label: "Example Short Only",
          input: 2,
          output: 10,
          source: "https://models.dev",
          long: { unpriced: true, threshold: 200_000 },
        },
        "example-all-damaged": {
          label: "Example Damaged",
          input: Number.NaN,
          output: 10,
          long: { unpriced: true, threshold: 200_000 },
        },
        "example-non-object": "corrupt",
      },
    });
    try {
      assert.equal(
        providerListLabel({ provider: "openai", modelId: "openai/gpt-6-bedrock" }),
        providerListPricing({ provider: "openai", modelId: "openai/gpt-6-bedrock" }).label,
      );
      assert.equal(
        providerListLabel({ provider: "openai", modelId: "example-long-override" }),
        "Example Long",
      );
      assert.equal(
        providerListLabel({ provider: "openai", modelId: "example-long-override-bedrock" }),
        providerListPricing({
          provider: "openai",
          modelId: "example-long-override-bedrock",
          inputTokens: 250_000,
        }).label,
      );
      assert.equal(
        providerListLabel({ provider: "openai", modelId: "example-short-only" }),
        providerListPricing({
          provider: "openai",
          modelId: "example-short-only",
          inputTokens: 1_000,
        }).label,
      );
      assert.equal(providerListLabel({ provider: "openai", modelId: "example-all-damaged" }), null);
      assert.equal(providerListLabel({ provider: "openai", modelId: "example-non-object" }), null);
      assert.equal(providerListLabel({ provider: "openai", modelId: "unknown-openai-model" }), null);
    } finally {
      clearListPriceCache();
    }
  });
});
