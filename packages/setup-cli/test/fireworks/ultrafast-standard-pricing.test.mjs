// On Pro, automatic Ultra-fast drops use standard rates; pins use Ultra-fast rates.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { fetchNexusPlan } from "../../lib/fireworks/account-plan.mjs";
import { standardPricingForUltrafast, ultrafastPricedAtStandard } from "../../lib/fireworks/pricing.mjs";
import {
  cacheServerlessCatalogSnapshot,
  cachedNexusPlan,
  forgetCachedPlanForOtherKey,
  readCatalogCache,
  setServerlessCatalogSnapshot,
} from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { computeClaudeUsageCost } from "../../lib/harnesses/claude/usage/pricing.mjs";
import { Dashboard, ModelIndex, runUsageMeter } from "../../lib/harnesses/claude/usage/meter.mjs";
import { attributedModel, parseClaudeUsageLog } from "../../lib/harnesses/claude/usage/report.mjs";

// Never read a cache from disk unless a case writes one under its own temp
// HOME and cache dir: mark this process's snapshot as resolved and empty.
setServerlessCatalogSnapshot(null);

const ULTRAFAST = "deepseek-v4p1-flash-1017-ultrafast";
const ULTRAFAST_ROUTER = `accounts/fireworks/routers/${ULTRAFAST}`;
const MILLION = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
// From the spec table: standard 0.30 in / 1.20 out, Ultra-fast 1.20 / 4.80.
const STANDARD_COST = 0.30 + 1.20;
const ULTRAFAST_COST = 1.20 + 4.80;

function emptySnapshot(planTier, planState = planTier ? "ACTIVE" : "") {
  return {
    entries: [],
    pricingById: new Map(),
    inputModalitiesById: new Map(),
    routerBaseModelById: new Map(),
    contextLengthById: new Map(),
    supportsToolsById: new Map(),
    planTier,
    planState,
  };
}

function withPlan(planTier, fn, planState) {
  setServerlessCatalogSnapshot(emptySnapshot(planTier, planState));
  try {
    return fn();
  } finally {
    setServerlessCatalogSnapshot(null);
  }
}

/** Sets one env var for `fn`, restoring it after `fn` (or its promise) settles. */
function withEnv(name, value, fn) {
  const previous = process.env[name];
  const restore = () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
  process.env[name] = value;
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

describe("Ultra-fast usage pricing by plan", () => {
  it("keeps the served Ultra-fast rate when another Ultra-fast route was requested", () => {
    withPlan("PRO", () => {
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "KIMI-K3.1-PRO-ULTRAFAST").cost, ULTRAFAST_COST);
    });
  });
  it("uses a valid fallback label for malformed transcript model values", () => {
    assert.equal(attributedModel({ requestedModel: "auto", model: ULTRAFAST }, { model: 123 }), ULTRAFAST);
    assert.equal(attributedModel({ requestedModel: "auto" }, { model: 123 }), "?");
  });
  it("does not discount malformed request markers", () => {
    withPlan("PRO", () => {
      for (const requestedModel of [123, { toString: null }, "?", "\u001b[31mauto"]) {
        const record = { type: "assistant", requestedModel, message: { id: "call", model: ULTRAFAST, usage: MILLION } };
        assert.equal(parseClaudeUsageLog(JSON.stringify(record))[0].cost, ULTRAFAST_COST);
        const meter = new Dashboard("/example.jsonl", new ModelIndex());
        meter.feed({ type: "user", message: { content: "Go" } });
        meter.feed(record);
        assert.equal(meter.cur.tally.cost, ULTRAFAST_COST);
      }
    });
  });
  it("attributes billable blocks to a pin recorded on another block", () => {
    withPlan("PRO", () => {
      const message = { id: "call", model: "deepseek-v4p1-flash-1017" };
      const rows = parseClaudeUsageLog([
        { type: "assistant", requestedModel: ULTRAFAST_ROUTER, message },
        { type: "assistant", message: { ...message, usage: MILLION } },
      ].map((entry) => JSON.stringify(entry)).join("\n"));
      assert.equal(rows[0].cost, ULTRAFAST_COST);
    });
  });
  it("reprices live drops when the request model is on a different block", () => {
    withPlan("PRO", () => {
      const message = { id: "call", model: ULTRAFAST };
      const used = { type: "assistant", message: { ...message, usage: MILLION } };
      const requested = { type: "assistant", requestedModel: "auto", message: { ...message, usage: {} } };
      for (const records of [[requested, used], [used, { ...requested, message: used.message }]]) {
        const meter = new Dashboard("/example.jsonl", new ModelIndex());
        meter.feed({ type: "user", message: { content: "Go" } });
        for (const record of records) meter.feed(record);
        assert.equal(meter.cur.tally.cost, STANDARD_COST);
        assert.equal(meter.cur.calls, 1);
      }
    });
  });

  it("attributes a dotted Pro pin to Ultra-fast even with the drop discount disabled", () => {
    withEnv("NEXUS_ULTRAFAST_STANDARD_PRICING", "0", () => withPlan("PRO", () => {
      const records = [
        { type: "user", message: { content: "Go" } },
        { type: "assistant", message: { id: "call", model: "deepseek-v4p1-flash-1017", usage: MILLION } },
        { type: "assistant", requestedModel: "deepseek-v4.1-flash-1017-ultrafast", message: { id: "call" } },
      ];
      const meter = new Dashboard("/example.jsonl", new ModelIndex());
      for (const record of records) meter.feed(record);
      assert.equal(meter.cur.tally.cost, ULTRAFAST_COST);
      assert.equal(parseClaudeUsageLog(records.map(JSON.stringify).join("\n"))[0].cost, ULTRAFAST_COST);
    }));
  });

  it("remembers a pin or drop on a first block without usage", () => {
    withPlan("PRO", () => {
      const meter = new Dashboard("/example.jsonl", new ModelIndex());
      meter.feed({ type: "user", message: { content: "Go" } });
      for (const [id, requestedModel, model, cost] of [
        ["pin", ULTRAFAST_ROUTER, "deepseek-v4p1-flash-1017", ULTRAFAST_COST],
        ["drop", "auto", ULTRAFAST, STANDARD_COST],
      ]) {
        const before = meter.cur.tally.cost;
        meter.feed({ type: "assistant", requestedModel, message: { id, model } });
        assert.equal(meter.cur.tally.cost, before);
        meter.feed({ type: "assistant", message: { id, model, usage: MILLION } });
        assert.equal(meter.cur.tally.cost - before, cost);
      }
      assert.equal(meter.cur.calls, 2);
    });
  });

  it("appends one corrected row when late request metadata reprices a printed turn", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nexus-meter-correction-"));
    const filePath = path.join(dir, "session.jsonl");
    const message = { id: "call", model: ULTRAFAST };
    const line = (entry) => JSON.stringify(entry) + "\n";
    setServerlessCatalogSnapshot(emptySnapshot("PRO"));
    try {
      writeFileSync(filePath, line({ type: "user", message: { content: "Example prompt" } })
        + line({ type: "assistant", message: { ...message, usage: MILLION, stop_reason: "end_turn" } }));
      let text = "";
      let polls = 0;
      const controller = new AbortController();
      await runUsageMeter({
        filePath, plain: true, fromStart: true, follow: true, signal: controller.signal,
        stream: { isTTY: false, columns: 130, write(chunk) { text += chunk; return true; } },
        sleep: async () => {
          if (++polls === 1) {
            assert.match(text, /\$6\.0000  Example prompt/);
            const metadata = line({ type: "assistant", requestedModel: "auto", message });
            appendFileSync(filePath, metadata + metadata);
          } else controller.abort();
        },
      });
      const rows = text.split("\n").filter((row) => row.endsWith("Example prompt"));
      assert.equal(rows.length, 2);
      assert.match(rows[1], /^\(corrected\).*\$1\.5000  Example prompt$/);
      assert.match(text, /TOTAL COST[^\n]*\$1\.5000/);
    } finally {
      setServerlessCatalogSnapshot(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps corrected plain-mode rows within the pane width", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nexus-meter-correction-width-"));
    const filePath = path.join(dir, "session.jsonl");
    const message = { id: "call", model: ULTRAFAST };
    const line = (entry) => JSON.stringify(entry) + "\n";
    setServerlessCatalogSnapshot(emptySnapshot("PRO"));
    try {
      writeFileSync(filePath, line({ type: "user", message: { content: "A".repeat(120) } })
        + line({ type: "assistant", message: { ...message, usage: MILLION, stop_reason: "end_turn" } }));
      let text = "";
      let polls = 0;
      const controller = new AbortController();
      await runUsageMeter({
        filePath, plain: true, fromStart: true, follow: true, signal: controller.signal,
        stream: { isTTY: false, columns: 80, write(chunk) { text += chunk; return true; } },
        sleep: async () => {
          if (++polls === 1) {
            appendFileSync(filePath, line({ type: "assistant", requestedModel: "auto", message }));
          } else controller.abort();
        },
      });
      const corrected = text.split("\n").find((row) => row.startsWith("(corrected) "));
      assert.ok(corrected);
      assert.ok(corrected.replace(/\x1b\[[0-9;]*m/g, "").length <= 80, corrected);
    } finally {
      setServerlessCatalogSnapshot(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps native Ultra-fast pricing for an unpriced or aliased -ultrafast-latest router pin", () => {
    const prevFlag = process.env.NEXUS_ULTRAFAST_STANDARD_PRICING;
    delete process.env.NEXUS_ULTRAFAST_STANDARD_PRICING;
    const snapshot = emptySnapshot("PRO");
    snapshot.routerBaseModelById.set(
      `${ULTRAFAST_ROUTER}-latest`,
      "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    );
    setServerlessCatalogSnapshot(snapshot);
    try {
      const result = computeClaudeUsageCost(ULTRAFAST, MILLION, `${ULTRAFAST_ROUTER}-latest`);
      assert.equal(result.cost, ULTRAFAST_COST);
      snapshot.pricingById.set(`${ULTRAFAST_ROUTER}-latest`, {
        slug: `${ULTRAFAST}-latest`, label: "Borrowed", input: 0.30, cachedInput: 0.006, output: 1.20, tier: "standard", source: "cache",
      });
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, `${ULTRAFAST_ROUTER}-latest`).cost, ULTRAFAST_COST);
    } finally {
      setServerlessCatalogSnapshot(null);
      if (prevFlag === undefined) delete process.env.NEXUS_ULTRAFAST_STANDARD_PRICING;
      else process.env.NEXUS_ULTRAFAST_STANDARD_PRICING = prevFlag;
    }
  });

  it("drops empty model buckets after late repricing instead of crashing renderFooter", () => {
    withPlan("PRO", () => {
      const base = "deepseek-v4p1-flash-1017";
      const meter = new Dashboard("/example.jsonl", new ModelIndex());
      meter.feed({ type: "user", message: { content: "Go" } });
      meter.feed({ type: "assistant", message: { id: "c1", model: base, usage: { input_tokens: 1_000, output_tokens: 0 } } });
      meter.feed({ type: "assistant", message: { id: "c2", model: base, usage: { input_tokens: 1_100, output_tokens: 0 } } });
      meter.feed({ type: "assistant", requestedModel: ULTRAFAST_ROUTER, message: { id: "c1", model: base } });
      meter.feed({ type: "assistant", requestedModel: ULTRAFAST_ROUTER, message: { id: "c2", model: base } });
      assert.deepEqual([...meter.totals.keys()], ["DeepSeek V4.1 Flash 1017 Ultra-fast"]);
      assert.doesNotThrow(() => meter.footer(132));
    });
  });

  it("appends corrections for label and token changes even when the price stays the same", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nexus-meter-label-"));
    const filePath = path.join(dir, "session.jsonl");
    const base = "deepseek-v4p1-flash-1017";
    const snapshot = emptySnapshot("PRO");
    const rates = { input: 0.30, cachedInput: 0.03, output: 1.20 };
    snapshot.pricingById.set(`accounts/fireworks/models/${base}`, { ...rates, tier: "standard", label: "Base" });
    snapshot.pricingById.set(ULTRAFAST_ROUTER, { ...rates, tier: "ultrafast", label: "Pinned" });
    setServerlessCatalogSnapshot(snapshot);
    try {
      const line = (record) => JSON.stringify(record) + "\n";
      const message = { id: "call", model: base };
      writeFileSync(filePath, line({ type: "user", message: { content: "Same usage" } })
        + line({ type: "assistant", message: { ...message, usage: MILLION, stop_reason: "end_turn" } }));
      let text = "";
      let polls = 0;
      const controller = new AbortController();
      await runUsageMeter({
        filePath, plain: true, fromStart: true, follow: true, signal: controller.signal,
        stream: { isTTY: false, columns: 130, write(chunk) { text += chunk; return true; } },
        sleep: async () => {
          if (++polls === 1) {
            assert.match(text, /Base[^\n]*\$1\.5000  Same usage/);
            appendFileSync(filePath, line({ type: "assistant", requestedModel: ULTRAFAST_ROUTER, message }));
          } else if (polls === 2) {
            assert.match(text, /\(corrected\).*Pinned.*\$1\.5000  Same usage/);
            appendFileSync(filePath, line({
              type: "assistant",
              message: { ...message, usage: { ...MILLION, cache_creation_input_tokens: 500 } },
            }));
          } else controller.abort();
        },
      });
      const rows = text.split("\n").filter((row) => row.endsWith("Same usage"));
      assert.equal(rows.length, 3);
      assert.match(rows[1], /^\(corrected\).*Pinned.*\$1\.5000  Same usage$/);
      assert.equal(rows[1].replace("(corrected) ", "").replace("Pinned", "Base  "), rows[0]);
      assert.match(rows[2], /^\(corrected\).*Pinned.*\b500\b.*\$1\.5000  Same usage$/);
    } finally {
      setServerlessCatalogSnapshot(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not promote a split router request containing terminal controls", () => {
    withPlan("PRO", () => {
      const message = { id: "call", model: "deepseek-v4p1-flash-1017" };
      const rows = parseClaudeUsageLog([
        { type: "assistant", requestedModel: ULTRAFAST_ROUTER.replace("fireworks", "example\u001b[31m"), message },
        { type: "assistant", message: { ...message, usage: MILLION } },
      ].map(JSON.stringify).join("\n"));
      assert.equal(rows[0].cost, STANDARD_COST);
      assert.doesNotMatch(JSON.stringify(rows), /\\u001b/);
    });
  });

  it("keeps the billable block's rate for split Fast and non-Pro Ultra-fast requests", () => {
    for (const [tier, base, pin] of [
      ["PRO", "kimi-k3", "kimi-k3-fast"],
      ["TEAMS", "deepseek-v4p1-flash-1017", ULTRAFAST_ROUTER],
    ]) {
      withPlan(tier, () => {
        const message = { id: "call", model: base };
        const records = [
          { type: "assistant", requestedModel: pin, message },
          { type: "assistant", message: { ...message, usage: MILLION } },
        ];
        const cost = computeClaudeUsageCost(base, MILLION).cost;
        assert.ok(cost > 0);
        const meter = new Dashboard("/example.jsonl", new ModelIndex());
        meter.feed({ type: "user", message: { content: "Go" } });
        for (const record of records) meter.feed(record);
        assert.equal(meter.cur.tally.cost, cost);
        assert.equal(parseClaudeUsageLog(records.map(JSON.stringify).join("\n"))[0].cost, cost);
      });
    }
  });

  it("matches the snapshot when the billable block names a Fast or non-Pro Ultra-fast router", () => {
    for (const [tier, base, pin] of [
      ["PRO", "kimi-k3", "kimi-k3-fast"],
      ["TEAMS", "deepseek-v4p1-flash-1017", ULTRAFAST_ROUTER],
    ]) {
      withPlan(tier, () => {
        const message = { id: "call", model: base };
        const records = [
          { type: "assistant", requestedModel: pin, message: { ...message, usage: MILLION } },
          { type: "assistant", requestedModel: "auto", message },
        ];
        const cost = computeClaudeUsageCost(pin, MILLION).cost;
        assert.notEqual(cost, computeClaudeUsageCost(base, MILLION).cost);
        const meter = new Dashboard("/example.jsonl", new ModelIndex());
        meter.feed({ type: "user", message: { content: "Go" } });
        for (const record of records) meter.feed(record);
        assert.equal(meter.cur.tally.cost, cost);
        assert.equal(parseClaudeUsageLog(records.map(JSON.stringify).join("\n"))[0].cost, cost);
      });
    }
  });

  it("prices a pin and a drop at distinct rates in the report and live meter", () => {
    withPlan("PRO", () => {
      const records = [
        { type: "user", message: { content: "Go" } },
        ...[ULTRAFAST_ROUTER, "auto"].map((requestedModel, index) => ({
          type: "assistant",
          requestedModel,
          message: { id: `call-${index}`, model: ULTRAFAST, usage: MILLION },
        })),
      ];
      const rows = parseClaudeUsageLog(records.map((entry) => JSON.stringify(entry)).join("\n"));
      assert.deepEqual(rows.map((row) => row.cost), [ULTRAFAST_COST, STANDARD_COST]);
      const meter = new Dashboard("/example.jsonl", new ModelIndex());
      for (const record of records) meter.feed(record);
      assert.equal(meter.cur.tally.cost, ULTRAFAST_COST + STANDARD_COST);
      assert.equal(meter.cur.calls, 2);
    });
  });
  it("clears only the resolved turn's exclusions and badges on late attribution", () => {
    const snapshot = emptySnapshot("PRO");
    const router = "accounts/fireworks/routers/example-model-ultrafast";
    snapshot.pricingById.set(router, {
      slug: "example-model-ultrafast", label: "Example Model Ultra-fast", input: 3, cachedInput: 0.3, output: 6, tier: "ultrafast", source: "test",
    });
    setServerlessCatalogSnapshot(snapshot);
    try {
      const index = new ModelIndex();
      const meter = new Dashboard("/example.jsonl", index);
      const call = (id, requestedModel) => ({ type: "assistant", requestedModel, message: {
        id, model: "example-model", usage: { ...MILLION, ignored: { extra: "metadata" } },
      } });
      for (const id of ["a", "b"]) {
        meter.feed({ type: "user", message: { content: id } });
        meter.feed(call(id));
      }
      const [first, second] = meter.turns;
      meter.feed(call("a", router));
      assert.equal(first.tally.cost, 9);
      assert.equal(first.hasUnpriced, false);
      assert.ok(!first.models.includes("example-model"));
      assert.equal(second.hasUnpriced, true);
      assert.ok(index.unpriced.has("example-model"));
      meter.feed(call("b", router));
      assert.ok(!index.unpriced.has("example-model"));
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  });
  it("prices Ultra-fast drops on a Pro plan at the standard model's rates", () => {
    withPlan("PRO", () => {
      assert.equal(ultrafastPricedAtStandard(), true);
      for (const ref of [ULTRAFAST, ULTRAFAST_ROUTER]) {
        const row = computeClaudeUsageCost(ref, MILLION, "deepseek-v4p1-flash-1017");
        assert.equal(row.cost, STANDARD_COST, ref);
        assert.equal(row.estimated, false);
      }
    });
  });

  it("keeps the Ultra-fast rate for Pro pins and calls without a recorded request model", () => {
    withPlan("PRO", () => {
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, ULTRAFAST_ROUTER).cost, ULTRAFAST_COST);
      assert.equal(
        computeClaudeUsageCost("kimi-k3p1-pro-ultrafast", { input_tokens: 1_000_000 }, "kimi-k3.1-pro-ultrafast").rates.inputPerMillion,
        5,
      );
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "deepseek-v4.1-flash-1017-ultrafast").cost, ULTRAFAST_COST);
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION).cost, ULTRAFAST_COST);
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "auto").cost, STANDARD_COST);
    });
  });

  it("does not confuse a cached Ultra-fast router with its base model", () => {
    const snapshot = emptySnapshot("PRO");
    const base = "accounts/fireworks/models/example-model";
    const router = "accounts/fireworks/routers/example-model-ultrafast";
    snapshot.routerBaseModelById.set(router, base);
    snapshot.pricingById.set(base, {
      slug: "example-model", label: "Example Model", input: 1, cachedInput: 0.1, output: 2, tier: "standard", source: "test",
    });
    snapshot.pricingById.set(router, {
      slug: "example-model-ultrafast", label: "Example Model Ultra-fast", input: 3, cachedInput: 0.3, output: 6, tier: "ultrafast", source: "test",
    });
    setServerlessCatalogSnapshot(snapshot);
    try {
      assert.equal(computeClaudeUsageCost(router, MILLION, base).cost, 3);
      assert.equal(computeClaudeUsageCost(router, MILLION, router).cost, 9);
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  });

  it("keeps the Ultra-fast rate for other plans, no plan, and an unknown plan", () => {
    for (const tier of ["TEAMS", "ENTERPRISE", ""]) {
      withPlan(tier, () => {
        assert.equal(ultrafastPricedAtStandard(), false, tier);
        assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "auto").cost, ULTRAFAST_COST, tier);
      });
    }
    // A Pro plan that ended or isn't paid for yet.
    for (const state of ["ENDED", "PENDING_PAYMENT"]) {
      withPlan("PRO", () => {
        assert.equal(ultrafastPricedAtStandard(), false, state);
        assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "auto").cost, ULTRAFAST_COST, state);
      }, state);
    }
    // A Pro plan being canceled is still in force.
    withPlan("PRO", () => assert.equal(ultrafastPricedAtStandard(), true), "CANCELING");
    // No cached catalog at all.
    setServerlessCatalogSnapshot(null);
    assert.deepEqual(cachedNexusPlan(), { tier: "", state: "" });
    assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "auto").cost, ULTRAFAST_COST);
  });

  it("leaves standard models alone on a Pro plan", () => {
    withPlan("PRO", () => {
      assert.equal(computeClaudeUsageCost("deepseek-v4p1-flash-1017", MILLION).cost, STANDARD_COST);
    });
  });

  it("NEXUS_ULTRAFAST_STANDARD_PRICING=0 keeps the Ultra-fast rate", () => {
    withEnv("NEXUS_ULTRAFAST_STANDARD_PRICING", "0", () => withPlan("PRO", () => {
      assert.equal(ultrafastPricedAtStandard(), false);
      assert.equal(computeClaudeUsageCost(ULTRAFAST, MILLION, "auto").cost, ULTRAFAST_COST);
    }));
  });

  it("finds no standard price for a ref that isn't an Ultra-fast model", () => {
    assert.equal(standardPricingForUltrafast("some-unlisted-model-ultrafast"), null);
    assert.equal(standardPricingForUltrafast(ULTRAFAST)?.input, 0.30);
    assert.equal(standardPricingForUltrafast("accounts/fireworks/routers/kimi-k3p1-pro-ultrafast")?.input, 2.00);
  });

  it("keeps the Ultra-fast rate, as a real price, when no standard price is known", () => {
    // An Ultra-fast model priced in the cache whose standard model isn't.
    const snapshot = emptySnapshot("PRO");
    snapshot.pricingById.set("accounts/fireworks/routers/new-model-ultrafast", {
      slug: "new-model-ultrafast", label: "New Model Ultra-fast", input: 6, cachedInput: 0.6, output: 24, tier: "ultrafast", source: "test",
    });
    setServerlessCatalogSnapshot(snapshot);
    try {
      // An "estimated" row reads as unpriced to the live meter and reports,
      // so the published Ultra-fast rate stands, unmarked.
      const row = computeClaudeUsageCost("accounts/fireworks/routers/new-model-ultrafast", MILLION, "auto");
      assert.equal(row.cost, 30);
      assert.equal(row.estimated, false);
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  });
});

/** Runs `fn` under a temp HOME and cache dir, cleaning up once it (or its promise) settles. */
function withTempHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), "nexus-plan-tier-"));
  const previous = { HOME: process.env.HOME, NEXUS_CACHE_DIR: process.env.NEXUS_CACHE_DIR };
  process.env.HOME = home;
  process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
  const cleanup = () => {
    setServerlessCatalogSnapshot(null);
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  };
  let result;
  try {
    result = fn(home);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(cleanup);
  cleanup();
  return result;
}

describe("the plan saved with the catalog cache", () => {
  it("survives a save and a fresh read, and older caches read as unknown", () => {
    withTempHome(() => {
      cacheServerlessCatalogSnapshot(emptySnapshot("PRO", "CANCELING"));
      assert.equal(readCatalogCache()?.snapshot?.planTier, "PRO");
      assert.equal(readCatalogCache()?.snapshot?.planState, "CANCELING");
      cacheServerlessCatalogSnapshot(emptySnapshot(""));
      assert.equal(readCatalogCache()?.snapshot?.planTier, "");
    });
  });

  it("forgets the plan when another key takes over, keeping the rest of the cache", () => {
    withTempHome(() => {
      cacheServerlessCatalogSnapshot({ ...emptySnapshot("PRO"), limitedToAuto: true }, { apiKey: "fw_first_key" });
      const before = readCatalogCache();
      // Same key: nothing changes.
      forgetCachedPlanForOtherKey("fw_first_key");
      assert.equal(readCatalogCache()?.snapshot?.planTier, "PRO");
      assert.equal(readCatalogCache()?.snapshot?.limitedToAuto, true);
      // Another key: the plan goes, in memory and on disk; the age stays.
      forgetCachedPlanForOtherKey("fw_second_key");
      const after = readCatalogCache();
      assert.equal(after?.snapshot?.planTier, "");
      assert.equal(after?.snapshot?.limitedToAuto, false);
      assert.equal(after?.cachedAt, before?.cachedAt);
      assert.equal(after?.keyFingerprint, before?.keyFingerprint);
      assert.deepEqual(cachedNexusPlan(), { tier: "", state: "" });
    });
  });

  it("reads the plan from NEXUS_TEST_PLAN_TIER in specs, never the network", async () => {
    await withEnv("NEXUS_TEST", "1", async () => {
      await withEnv("NEXUS_TEST_PLAN_TIER", "PRO", async () => assert.deepEqual(await fetchNexusPlan("fw_test_key"), { catalogTier: "PRO", tier: "PRO", state: "ACTIVE", allowModelChoice: false }));
      await withEnv("NEXUS_TEST_PLAN_TIER", "UNAVAILABLE", async () => assert.equal(await fetchNexusPlan("fw_test_key"), null));
      await withEnv("NEXUS_TEST_PLAN_TIER", "", async () => assert.deepEqual(await fetchNexusPlan("fw_test_key"), { catalogTier: "", tier: "", state: "", allowModelChoice: false }));
    });
  });
});
