import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeClaudeUsageCost,
  decodeTokensPerSecond,
  findClaudeSessionLog,
  findClaudeSessionLogs,
  formatClaudeUsageReport,
  formatClaudeUsageReports,
  parseClaudeSessionName,
  parseClaudeUsageLog,
  readClaudeUsage,
  readClaudeUsages,
  usageReportFromText,
} from "../../../../lib/harnesses/claude/usage/report.mjs";
import { canonicalOpenAiModelId, providerListPricing, splitCloudCopy } from "../../../../lib/demo/list-pricing.mjs";
import { BILLING_LABELS } from "../../../../lib/harnesses/claude/usage/cost.mjs";
import { mockServerlessModel, runFireconnect, withTempHome, withTempHomeEnv } from "../../../helpers.mjs";
import {
  NEXUS_BILLING_URL,
  creditKeyFingerprint,
  writeCreditStandingCache,
} from "../../../../lib/fireworks/credit-standing.mjs";
import { deletePersistedCatalogCache } from "../../../../lib/fireworks/serverless-catalog-cache.mjs";
import { writeMintedKeyState } from "../../../../lib/keys/mint-api-key.mjs";
import {
  clearListPriceCache,
  deletePersistedListPriceCache,
  setListPriceCacheRates,
} from "../../../../lib/pricing/list-price-cache.mjs";

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

describe("claude usage", () => {
  it("parses session names from custom-title, summary, and first user prompt", () => {
    assert.equal(parseClaudeSessionName(jsonl([
      { type: "user", message: { role: "user", content: "first question about retries" } },
      { type: "summary", summary: "Auto summary" },
      { type: "custom-title", customTitle: "Auth retry work", sessionId: "33333333-3333-4333-9333-333333333333" },
    ])), "Auth retry work");

    assert.equal(parseClaudeSessionName(jsonl([
      { type: "user", message: { role: "user", content: "first question about retries" } },
      { type: "summary", summary: "Auto summary" },
    ])), "Auto summary");

    assert.equal(parseClaudeSessionName(jsonl([
      { type: "user", message: { role: "user", content: [{ type: "text", text: "first question about retries" }] } },
      { type: "assistant", message: { id: "msg_1", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 1, output_tokens: 1 } } },
    ])), "first question about retries");

    assert.equal(parseClaudeSessionName(jsonl([
      { type: "custom-title", customTitle: "Old name" },
      { type: "custom-title", customTitle: "Renamed later" },
    ])), "Renamed later");
  });

  it("dedupes repeated assistant log lines by message id", () => {
    const text = jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 48_030, cache_read_input_tokens: 8, output_tokens: 11 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 48_030, cache_read_input_tokens: 8, output_tokens: 11 },
        },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayModel, "glm-5p2");
    assert.equal(rows[0].input, 48_030);
  });

  it("keeps the richest usage payload when a message id repeats", () => {
    // Claude Code writes one record per content block under a single
    // message.id, and only the LAST carries real usage. Keeping the first
    // priced whole subagent logs at $0.00.
    const text = jsonl([
      { type: "user", message: { role: "user", content: "go" } },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 7_023, cache_read_input_tokens: 92_799, output_tokens: 361 },
        },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 1, "one API call, not one row per content block");
    assert.equal(rows[0].input, 7_023);
    assert.equal(rows[0].cacheRead, 92_799);
    assert.equal(rows[0].output, 361);
    assert.ok(rows[0].cost > 0, "a call with real tokens must not price at zero");
  });

  it("reports generated tokens over generation time, excluding prefill and TTFT", () => {
    // The first (thinking) block finishes at 2s after streaming for 1s, and
    // the response finishes at 4s with 1000 output tokens. End-to-end would
    // read 1000/4 = 250 tok/s; generated-token time is (4 - 2) + 1 = 3s, so
    // the rate is 1000/3 = 333 tok/s.
    const text = jsonl([
      { type: "user", message: { role: "user", content: "go" } },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        thinkingDurationMs: 1_000,
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "thinking", thinking: "plan" }],
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 1_000 },
        },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(Math.round(rows.lastCallDecodeTps), 333);
    assert.equal(
      Math.round(usageReportFromText("session.jsonl", text, { includeTiming: true }).lastCallDecodeTps),
      333,
    );
    // `claude usage --json` keeps its documented shape: timing is opt-in.
    assert.equal("lastCallDecodeTps" in usageReportFromText("session.jsonl", text), false);
  });

  it("times a call by the content block that carries its usage", () => {
    // The thinking block lands first with an all-zero payload; the final block
    // is the one that knows the output tokens, and it also bounds the window.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.500Z",
        thinkingDurationMs: 500,
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "thinking", thinking: "plan" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          usage: { input_tokens: 10, output_tokens: 500 },
        },
      },
    ]);

    assert.equal(Math.round(parseClaudeUsageLog(text).lastCallDecodeTps), 250);
  });

  it("times a tool-first call by the tool input stream time", () => {
    // A quick turn can open with a tool call and no thinking. The record
    // carries `toolInputStreamMs`, which is the same block start-to-stop
    // measurement as `thinkingDurationMs`: (2.5 - 0.5) + 0.5 = 2.5s for 1000
    // tokens is 400 tok/s.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.500Z",
        toolInputStreamMs: 500,
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.500Z",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 1_000 },
        },
      },
    ]);

    assert.equal(Math.round(parseClaudeUsageLog(text).lastCallDecodeTps), 400);
  });

  it("omits the rate when a text-first block records no stream time", () => {
    // A text block records no duration, so there is no measured first-token
    // time; an end-to-end figure would be mislabeled as a generated-token
    // rate. Price the call; report no rate.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 500 },
        },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.lastCallDecodeTps, null);
    assert.equal("lastCallDecodeTps" in usageReportFromText("session.jsonl", text, { includeTiming: true }), false);
  });

  it("omits the rate when the newest record has no timestamp", () => {
    // The final block carries the usage; without its stamp the end of the
    // generation window is unknown. Falling back to the thinking block's
    // earlier stamp would report a 0.5s window for a call that took longer.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.500Z",
        thinkingDurationMs: 500,
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "thinking", thinking: "plan" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        // No timestamp on the record that carries the output tokens.
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 1_000 },
        },
      },
    ]);

    assert.equal(parseClaudeUsageLog(text).lastCallDecodeTps, null);
  });

  it("computes a single call's rate from its timing evidence", () => {
    // 500 tokens over 2s of generation.
    assert.equal(decodeTokensPerSecond({
      outputTokens: 500, firstAt: 1_000, lastAt: 2_500, firstStreamMs: 500,
    }), 250);
    // A burst window and a clock step are not generation.
    assert.equal(decodeTokensPerSecond({
      outputTokens: 4_000, firstAt: 0, lastAt: 0, firstStreamMs: 1,
    }), null);
    assert.equal(decodeTokensPerSecond({
      outputTokens: 900, firstAt: 2_000, lastAt: 1_000, firstStreamMs: 0,
    }), null);
  });

  it("omits a rate whose final stamp precedes the first", () => {
    // A clock step moved the final block's stamp before the first block.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        thinkingDurationMs: 500,
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "thinking", thinking: "plan" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 900 },
        },
      },
    ]);

    assert.equal(parseClaudeUsageLog(text).lastCallDecodeTps, null);
  });

  it("omits the rate when the newest producing call cannot be timed", () => {
    // A rate belongs to the response the user just watched. Falling back to an
    // older timed call would show a number from a different response.
    const text = jsonl([
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.500Z",
        thinkingDurationMs: 500,
        message: {
          id: "msg_old",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "thinking", thinking: "plan" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: {
          id: "msg_old",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 10, output_tokens: 400 },
        },
      },
      // The newest call has output but no thinking block, so it has no
      // measured first-token time.
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:09.000Z",
        message: {
          id: "msg_untimed",
          model: "accounts/fireworks/models/glm-5p2",
          content: [{ type: "text", text: "later" }],
          usage: { input_tokens: 10, output_tokens: 900 },
        },
      },
    ]);

    assert.equal(parseClaudeUsageLog(text).lastCallDecodeTps, null);
  });

  it("counts distinct calls separately and preserves log order", () => {
    const text = jsonl([
      {
        type: "assistant",
        message: { id: "msg_a", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 0 } },
      },
      {
        type: "assistant",
        message: { id: "msg_b", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 500 } },
      },
      {
        type: "assistant",
        message: { id: "msg_a", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 100 } },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 2);
    // msg_a was seen first, so its revised row stays in slot 0.
    assert.equal(rows[0].input, 100);
    assert.equal(rows[1].input, 500);
  });

  it("weighs structured cache_creation when picking the richest payload", () => {
    // Cache writes arrive either flat or as a 5m/1h object. Counting only the
    // flat field let a stale old-format record outweigh the one that actually
    // carried the write tokens.
    const text = jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4",
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 100,
            output_tokens: 30,
          },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4",
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 20,
            cache_creation: { ephemeral_5m_input_tokens: 200 },
            cache_creation_input_tokens: 0,
            output_tokens: 30,
          },
        },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cacheWrite5m, 200, "the structured record carries the real write count");
  });

  it("ignores <synthetic> placeholder records", () => {
    // Interrupts and local slash commands emit a `<synthetic>` model with an
    // all-zero payload; it is not a billable call and must not become a model.
    const text = jsonl([
      { type: "assistant", message: { id: "msg_s", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "assistant", message: { id: "msg_1", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 10 } } },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayModel, "glm-5p2");
  });

  it("prices a mode-router call as the router Claude Code requested", () => {
    // Streamed responses name the base model even through a Fast or Ultra-fast router.
    const text = jsonl([
      {
        type: "assistant",
        requestedModel: "kimi-k3-fast[1m]",
        message: { id: "msg_fast", model: "accounts/fireworks/models/kimi-k3", usage: { input_tokens: 1_000_000 } },
      },
      {
        type: "assistant",
        requestedModel: "deepseek-v4p1-flash-1017-ultrafast",
        message: { id: "msg_ultra", model: "accounts/fireworks/models/deepseek-v4p1-flash-1017", usage: { input_tokens: 1_000_000 } },
      },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.deepEqual(rows.map((row) => row.displayModel), ["kimi-k3-fast", "deepseek-v4p1-flash-1017-ultrafast"]);
    assert.deepEqual(rows.map((row) => row.cost), [4.50, 1.20]);
  });

  it("keeps the served model unless the requested id is a serving-mode router of it", () => {
    const call = (requestedModel, model) => ({
      type: "assistant",
      requestedModel,
      message: { id: `msg_${requestedModel}_${model}`, model, usage: { input_tokens: 1_000_000 } },
    });
    const text = jsonl([
      call("auto[1m]", "glm-5p3"), // per-turn router: the served model is the point
      call("firerouter/kimi-k3", "accounts/fireworks/models/kimi-k3"),
      call("sonnet", "claude-sonnet-4-6"), // Claude alias resolved to a concrete model
      call("default", "glm-5p3"), // the /model Default slot
      call("kimi-k3-fast", "accounts/fireworks/models/glm-5p3"), // a mode router of another model
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.deepEqual(rows.map((row) => row.displayModel), [
      "glm-5p3", "kimi-k3", "claude-sonnet-4-6", "glm-5p3", "glm-5p3",
    ]);
    assert.equal(rows[1].cost, 3.00, "firerouter/kimi-k3 keeps Kimi K3's rate");
    assert.equal(rows[2].cost, 3.00, "sonnet keeps claude-sonnet-4-6's rate");
  });

  it("does not collapse records that share an empty message id", () => {
    // `??` would treat "" as present and bucket every such record together.
    const text = jsonl([
      { type: "assistant", message: { id: "", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 10 } } },
      { type: "assistant", message: { id: "", model: "accounts/fireworks/models/glm-5p2", usage: { input_tokens: 20 } } },
    ]);

    const rows = parseClaudeUsageLog(text);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].input + rows[1].input, 30);
  });

  it("recognizes stored short refs as Fireworks usage", () => {
    const row = computeClaudeUsageCost("deepseek-v4-flash", {
      input_tokens: 1_000_000,
    });
    assert.equal(row.displayModel, "deepseek-v4-flash");
    assert.equal(row.fireworks, true);
    assert.equal(row.cost, 0.22);
    assert.equal(row.estimated, false);
  });

  it("reports no cost at all for a model it has no rate for", () => {
    // providerListPricing answers for any id — an unknown one gets an estimated
    // Sonnet reference — so the Anthropic table must only be consulted for ids
    // that actually name an Anthropic model. With no rate anywhere the call is
    // unpriced: null, never a reference figure and never a free-looking 0.
    const row = computeClaudeUsageCost("accounts/fireworks/models/some-unlisted-model", {
      input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    });
    assert.equal(row.cost, null);
    assert.equal(row.priced, false);
    assert.equal(row.rates, null);
    assert.equal(row.estimated, false);
    // The tokens are still real and still reported.
    assert.equal(row.input, 1_000_000);
  });

  it("prices a Google model at its cached list rate, marked as an estimate", () => {
    setListPriceCacheRates({
      google: {
        "example-google-model": {
          label: "Example Google Model",
          input: 3,
          output: 15,
          cacheRead: 0.15,
          cacheWrite5m: 3,
          cacheWrite1h: 3,
          source: "https://models.dev",
          long: { input: 6, output: 22.5, cacheRead: 0.3, cacheWrite5m: 6, cacheWrite1h: 6, threshold: 200_000 },
        },
      },
    });
    try {
      const row = computeClaudeUsageCost("vendor/example-google-model", {
        input_tokens: 100_000,
        cache_read_input_tokens: 100_000,
        output_tokens: 10_000,
      });
      // 100K*3 + 100K*0.15 + 10K*15, per 1M.
      assert.equal(row.priced, true);
      assert.ok(Math.abs(row.cost - 0.465) < 1e-12, String(row.cost));
      assert.equal(row.listEstimate, true);
      assert.equal(row.rates.listEstimate, true, "the demo reads the flag from the rates");
      // A real rate, not the reference fallback the meter reads as unpriced.
      assert.equal(row.estimated, false);
      // 150K + 100K cached = 250K prompt tokens: the whole call bills at the long tier.
      const long = computeClaudeUsageCost("example-google-model", {
        input_tokens: 150_000,
        cache_read_input_tokens: 100_000,
        output_tokens: 10_000,
      });
      assert.equal(long.rates.inputPerMillion, 6);
      assert.ok(Math.abs(long.cost - 1.155) < 1e-12, String(long.cost));
      // Anthropic's US-residency, batch and web-search terms don't touch a Google estimate.
      const plain = computeClaudeUsageCost("example-google-model", { input_tokens: 1_000_000 });
      const adjusted = computeClaudeUsageCost("example-google-model", {
        input_tokens: 1_000_000,
        inference_geo: "us",
        service_tier: "batch",
        server_tool_use: { web_search_requests: 10 },
      });
      assert.equal(adjusted.cost, plain.cost);
      assert.equal(adjusted.rates.webSearchPer1k, 0);
      // Cache writes bill at the input rate (no 1.25x premium), 5m and 1h alike.
      const writes = computeClaudeUsageCost("example-google-model", {
        cache_creation: { ephemeral_5m_input_tokens: 50_000, ephemeral_1h_input_tokens: 50_000 },
      });
      assert.ok(Math.abs(writes.cost - 0.3) < 1e-12, String(writes.cost));
      // A Fireworks router whose slug matches a Google row stays unpriced, so
      // callers still look up the model that served it.
      const router = computeClaudeUsageCost("accounts/fireworks/routers/example-google-model", { input_tokens: 1_000 });
      assert.equal(router.priced, false);
      assert.equal(router.cost, null);
      // A FireRouter route whose last member has a Google row stays unpriced too.
      const route = computeClaudeUsageCost("firerouter/example-model/example-google-model", { input_tokens: 1_000 });
      assert.equal(route.priced, false);
    } finally {
      clearListPriceCache();
    }
    // A damaged cache row (a rate that isn't a number) is unpriced, never a throw.
    setListPriceCacheRates({
      google: {
        "example-google-model": { input: { valueOf: 1, toString: 1 }, output: 15, cacheRead: 0.15, cacheWrite5m: 3, cacheWrite1h: 3 },
        "example-google-long": {
          input: 3, output: 15, cacheRead: 0.15, cacheWrite5m: 3, cacheWrite1h: 3,
          long: { input: "6", output: 22.5, cacheRead: 0.3, cacheWrite5m: 6, cacheWrite1h: 6, threshold: 200_000 },
        },
      },
    });
    try {
      assert.equal(computeClaudeUsageCost("example-google-model", { input_tokens: 1_000 }).cost, null);
      // A bad long tier leaves only long prompts unpriced; short ones keep the standard rate.
      assert.equal(computeClaudeUsageCost("example-google-long", { input_tokens: 300_000 }).cost, null);
      assert.ok(computeClaudeUsageCost("example-google-long", { input_tokens: 1_000 }).cost > 0);
    } finally {
      clearListPriceCache();
    }
    // With no cached row the same id is simply unpriced.
    const cold = computeClaudeUsageCost("example-google-model", { input_tokens: 1_000 });
    assert.equal(cold.cost, null);
    assert.equal(cold.listEstimate, false);
  });

  it("leaves a total unknown when any call in it is unpriced", () => {
    // Summing an unknown as 0 would hand back a number that reads complete while
    // silently omitting part of the session.
    const text = jsonl([
      { type: "assistant", message: { id: "m1", model: "accounts/fireworks/models/deepseek-v4-flash", usage: { input_tokens: 1_000_000 } } },
      { type: "assistant", message: { id: "m2", model: "accounts/fireworks/models/some-unlisted-model", usage: { input_tokens: 1_000_000 } } },
    ]);
    const report = usageReportFromText("/tmp/session.jsonl", text);
    assert.equal(report.rows.length, 2);
    assert.equal(report.unpriced, 1);
    assert.equal(report.totals.cost, null);
  });

  it("names the unpriced models in the report instead of printing a cost", () => {
    const text = jsonl([
      { type: "assistant", message: { id: "m1", model: "accounts/fireworks/models/some-unlisted-model", usage: { input_tokens: 1_000 } } },
    ]);
    const report = {
      ...usageReportFromText("/tmp/session.jsonl", text),
      subagents: [],
      grandRequests: 1,
    };
    report.grandTotals = report.totals;
    const verbose = formatClaudeUsageReport(report, { verbose: true });
    assert.match(verbose, /Grand total cost: n\/a/, verbose);
    assert.match(verbose, /no rate available/, verbose);
    assert.match(verbose, /some-unlisted-model/, verbose);
    assert.doesNotMatch(verbose, /Grand total cost: \$/, verbose);
  });

  it("still prices Anthropic models from the Anthropic list", () => {
    const row = computeClaudeUsageCost("claude-sonnet-5", { input_tokens: 1_000_000 });
    assert.equal(row.fireworks, false);
    assert.equal(row.estimated, false);
    assert.equal(row.cost, 2);
  });

  it("prices GPT-6 Astra legs from the OpenAI list, short tier", () => {
    for (const model of ["gpt-6-astra", "firerouter/astra"]) {
      const row = computeClaudeUsageCost(model, {
        input_tokens: 42000,
        cache_read_input_tokens: 8000,
        output_tokens: 2500,
      });
      assert.equal(row.priced, true, model);
      assert.equal(row.fireworks, false, model);
      assert.equal(row.estimated, false, model);
      assert.equal(row.rates.label, "GPT-6 Astra", model);
      assert.equal(row.cost, (42000 * 10 + 8000 * 1 + 2500 * 50) / 1_000_000, model);
    }
  });

  it("prices Astra input at the long-context tier once input reaches 272K", () => {
    const row = computeClaudeUsageCost("gpt-6-astra", {
      input_tokens: 300000,
      cache_read_input_tokens: 10000,
      output_tokens: 4000,
    });
    assert.equal(row.priced, true);
    assert.deepEqual(
      {
        input: row.rates.inputPerMillion,
        read: row.rates.cacheReadPerMillion,
        output: row.rates.outputPerMillion,
      },
      { input: 20, read: 2, output: 75 },
    );
    assert.equal(row.cost, (300000 * 20 + 10000 * 2 + 4000 * 75) / 1_000_000);
  });

  it("still withholds cost for OpenAI ids with no list row", () => {
    for (const model of ["gpt-99-future", "gpt-5.6-helios", "o3-mini"]) {
      const row = computeClaudeUsageCost(model, { input_tokens: 1_000_000 });
      assert.equal(row.cost, null, model);
      assert.equal(row.priced, false, model);
      assert.equal(row.rates, null, model);
    }
  });

  it("uses exact published cache rates for Anthropic fast mode", () => {
    const row = computeClaudeUsageCost("claude-opus-5", {
      speed: "fast",
      input_tokens: 100,
      cache_creation: {
        ephemeral_5m_input_tokens: 200,
        ephemeral_1h_input_tokens: 300,
      },
      cache_read_input_tokens: 400,
      output_tokens: 500,
    });
    const expected = (100 * 10 + 200 * 12.5 + 300 * 20 + 400 * 1 + 500 * 50) / 1_000_000;
    assert.equal(row.cost, expected);
    assert.deepEqual(
      {
        input: row.rates.inputPerMillion,
        write5m: row.rates.cacheWrite5mPerMillion,
        write1h: row.rates.cacheWrite1hPerMillion,
        read: row.rates.cacheReadPerMillion,
        output: row.rates.outputPerMillion,
      },
      { input: 10, write5m: 12.5, write1h: 20, read: 1, output: 50 },
    );
  });

  it("prices Fable 5.1 cache reads at the reduced $0.25/Mtok tier", () => {
    const row = computeClaudeUsageCost("claude-fable-5-1", {
      input_tokens: 100,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 500,
    });
    const expected = (100 * 10 + 1_000_000 * 0.25 + 500 * 50) / 1_000_000;
    assert.equal(row.cost, expected);
    assert.equal(row.rates.cacheReadPerMillion, 0.25);
    assert.equal(row.rates.label, "Claude Fable 5.1");
  });

  it("prices Opus 5.5 at its own $4/$20 row, including the [1m] tag", () => {
    const row = computeClaudeUsageCost("claude-opus-5-5[1m]", {
      input_tokens: 100,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 500,
    });
    const expected = (100 * 4 + 1_000_000 * 0.2 + 500 * 20) / 1_000_000;
    assert.equal(row.cost, expected);
    assert.equal(row.rates.label, "Claude Opus 5.5");
  });

  it("prices Bedrock and Foundry copies at their direct model's list row", () => {
    const usage = {
      input_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation: {
        ephemeral_5m_input_tokens: 1_000_000,
        ephemeral_1h_input_tokens: 1_000_000,
      },
      output_tokens: 1_000_000,
    };
    const direct = computeClaudeUsageCost("claude-opus-5-5", usage);
    assert.equal(direct.cost, 4 + 0.2 + 5 + 8 + 20);
    for (const [model, label] of [
      ["claude-opus-5-5-bedrock", "Claude Opus 5.5 (Bedrock)"],
      ["claude-opus-5-5-foundry", "Claude Opus 5.5 (Foundry)"],
      ["claude-opus-5-5-bedrock[1m]", "Claude Opus 5.5 (Bedrock)"],
    ]) {
      const row = computeClaudeUsageCost(model, usage);
      assert.equal(row.priced, true, model);
      assert.equal(row.fireworks, false, model);
      assert.equal(row.estimated, false, model);
      assert.equal(row.rates.label, label, model);
      assert.deepEqual(
        {
          input: row.rates.inputPerMillion,
          output: row.rates.outputPerMillion,
          read: row.rates.cacheReadPerMillion,
          write5m: row.rates.cacheWrite5mPerMillion,
          write1h: row.rates.cacheWrite1hPerMillion,
        },
        { input: 4, output: 20, read: 0.2, write5m: 5, write1h: 8 },
        model,
      );
      assert.equal(row.cost, direct.cost, model);
    }
    assert.equal(computeClaudeUsageCost("claude-opus-5-bedrock", usage).rates.label, "Claude Opus 5 (Bedrock)");
    // Lookup layer only: `priceFor` gates on `isAnthropicModelId`, which rejects
    // router-prefixed ids, so these stay unpriced end-to-end (as does the direct
    // `firerouter/claude-opus-5-5`); transcripts carry the bare id.
    for (const [modelId, label] of [
      ["firerouter/claude-opus-5-5-bedrock", "Claude Opus 5.5 (Bedrock)"],
      ["firerouter/claude-opus-5-5-foundry[1m]", "Claude Opus 5.5 (Foundry)"],
    ]) {
      const rate = providerListPricing({ provider: "anthropic", modelId });
      assert.equal(rate.estimated, false, modelId);
      assert.equal(rate.label, label, modelId);
      assert.equal(rate.inputPerMillion, 4, modelId);
      // Pins the end-to-end gate the comment above describes.
      const priced = computeClaudeUsageCost(modelId, usage);
      assert.equal(priced.priced, false, modelId);
      assert.equal(priced.cost, null, modelId);
    }
  });

  it("prices OpenAI Bedrock and Foundry copies at their direct model's list row", () => {
    // Under the 272K long-context threshold, so the short tier applies.
    const usage = { input_tokens: 100_000, output_tokens: 100_000 };
    for (const [model, direct, label] of [
      ["gpt-6-sol-bedrock", "gpt-6-sol", "GPT-6 Sol (Bedrock)"],
      ["gpt-6-sol-foundry", "gpt-6-sol", "GPT-6 Sol (Foundry)"],
      ["gpt-5.6-sol-bedrock", "gpt-5.6-sol", "GPT-5.6 Sol (Bedrock)"],
      ["gpt-6-astra-bedrock", "gpt-6-astra", "GPT-6 Astra (Bedrock)"],
      ["firerouter/gpt-6-astra-bedrock", "gpt-6-astra", "GPT-6 Astra (Bedrock)"],
    ]) {
      const row = computeClaudeUsageCost(model, usage);
      assert.equal(row.priced, true, model);
      assert.equal(row.fireworks, false, model);
      assert.equal(row.rates.label, label, model);
      assert.equal(row.cost, computeClaudeUsageCost(direct, usage).cost, model);
    }
  });

  /** Single-session report in the shape the formatters take. */
  const withGrand = (report) => ({ ...report, subagents: [], grandRequests: report.requests, grandTotals: report.totals });

  it("never resolves Object.prototype members as rate rows", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    for (const base of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      for (const suffix of ["", "-bedrock", "-foundry", "[1m]", "-bedrock[1m]"]) {
        const model = `${base}${suffix}`;
        const row = computeClaudeUsageCost(model, usage);
        assert.equal(row.cost, null, model);
        assert.equal(row.priced, false, model);
        assert.equal(row.rates, null, model);
      }
    }
    for (const provider of ["anthropic", "openai"]) {
      for (const modelId of ["constructor-bedrock", "firerouter/__proto__-foundry"]) {
        assert.equal(providerListPricing({ provider, modelId }).estimated, true, `${provider} ${modelId}`);
      }
    }
  });

  it("keeps a report with a prototype-named model free of NaN totals", () => {
    const text = jsonl([
      {
        type: "assistant",
        message: { id: "msg_a", model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0 } },
      },
      {
        type: "assistant",
        message: { id: "msg_b", model: "constructor-bedrock", usage: { input_tokens: 1_000, output_tokens: 10 } },
      },
    ]);
    const report = withGrand(usageReportFromText("/tmp/session.jsonl", text));
    const bad = report.rows.find((row) => row.model === "constructor-bedrock");
    assert.equal(bad.cost, null);
    assert.ok(report.totals.cost === null || Number.isFinite(report.totals.cost), String(report.totals.cost));
    assert.ok(!formatClaudeUsageReport(report, { plain: true, verbose: true }).includes("NaN"));
  });

  it("lists a Bedrock copy as its own model row in the report", () => {
    const text = jsonl([
      {
        type: "assistant",
        message: { id: "msg_a", model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0 } },
      },
      {
        type: "assistant",
        message: { id: "msg_b", model: "claude-opus-5-5-bedrock", usage: { input_tokens: 1_000_000, output_tokens: 0 } },
      },
    ]);
    const report = withGrand(usageReportFromText("/tmp/session.jsonl", text));
    assert.deepEqual(report.rows.map((row) => row.displayModel), ["claude-opus-5-5", "claude-opus-5-5-bedrock"]);
    assert.deepEqual(report.rows.map((row) => row.rates.label), ["Claude Opus 5.5", "Claude Opus 5.5 (Bedrock)"]);
    const plain = formatClaudeUsageReport(report, { plain: true, verbose: true });
    assert.match(plain, /claude-opus-5-5-bedrock/);
    assert.equal(report.totals.cost, 8);
  });

  it("prices and counts a cloud copy when the cached label cannot convert to text", () => {
    try {
      setListPriceCacheRates({
        anthropic: { "claude-opus-5-5": { input: 4, output: 20, label: { toString: null } } },
      });
      const report = usageReportFromText("/tmp/session.jsonl", jsonl([{
        type: "assistant",
        message: {
          id: "msg_copy",
          model: "claude-opus-5-5-bedrock",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        },
      }]));
      assert.equal(report.requests, 1);
      assert.equal(report.totals.cost, 4);
      assert.equal(report.rows[0].rates.label, "claude-opus-5-5 (Bedrock)");
    } finally {
      clearListPriceCache();
    }
  });

  it("only strips the exact -bedrock / -foundry suffixes", () => {
    for (const model of [
      "claude-opus-5-5-bedrockx",
      "claude-opus-5-5-xbedrock",
      "claude-opus-5-5-bedrock-v2",
      "claude-opus-5-5_bedrock",
      "bedrock",
      "-bedrock",
      "foundry",
      "claude-example-model-bedrock",
      "claude-example-model-foundry",
      "gpt-99-future-bedrock",
      "gpt-5.6-helios-bedrock",
      "o3-mini-bedrock",
    ]) {
      const row = computeClaudeUsageCost(model, { input_tokens: 1_000_000 });
      assert.equal(row.cost, null, model);
      assert.equal(row.priced, false, model);
      assert.equal(row.rates, null, model);
    }
  });

  it("counts a Bedrock copy as provider-billed in the report's billing split", () => {
    const text = jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_fw",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_bedrock",
          model: "claude-opus-5-5-bedrock",
          usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
        },
      },
    ]);
    const report = usageReportFromText("/tmp/session.jsonl", text);
    const bedrock = report.rows.find((row) => row.model === "claude-opus-5-5-bedrock");
    assert.equal(bedrock.cost, 4 + 2);
    assert.equal(bedrock.fireworks, false);
    assert.equal(report.billingTotals.provider.cost, 6);
    assert.equal(report.billingTotals.provider.input, 1_000_000);
    assert.ok(report.billingTotals.fireworks.cost > 0);
    assert.equal(report.billingTotals.combined.cost, report.billingTotals.fireworks.cost + 6);
  });

  it("computes Anthropic cache write, cache read, geo, batch, and web-search costs", () => {
    const row = computeClaudeUsageCost("claude-opus-4-8", {
      input_tokens: 100,
      cache_creation: {
        ephemeral_5m_input_tokens: 200,
        ephemeral_1h_input_tokens: 300,
      },
      cache_read_input_tokens: 400,
      output_tokens: 500,
      inference_geo: "us",
      service_tier: "batch",
      server_tool_use: { web_search_requests: 2 },
    });

    const tokenCost = (100 * 5 + 200 * 6.25 + 300 * 10 + 400 * 0.5 + 500 * 25) / 1_000_000;
    const expected = tokenCost * 1.1 * 0.5 + 0.02;
    assert.ok(Math.abs(row.cost - expected) < 1e-12);
  });

  it("finds newest top-level session logs under ~/.claude and ignores subagent logs", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    const sessionDir = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa");
    await mkdir(path.join(sessionDir, "subagents"), { recursive: true });
    const older = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.jsonl");
    const newer = path.join(home, ".claude", "sessions", "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb.jsonl");
    const subagent = path.join(sessionDir, "subagents", "agent-newer.jsonl");
    await writeFile(older, "\n");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await mkdir(path.dirname(newer), { recursive: true });
    await writeFile(newer, "\n");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(subagent, "\n");

    assert.equal(await findClaudeSessionLog({ home }), newer);
    assert.equal(await findClaudeSessionLog({ home, session: "aaaaaaaa" }), older);
    assert.equal(await findClaudeSessionLog({ home, session: older }), older);
  });

  it("does not treat a bare session id prefix as a local file path", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-prefix-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    const sessionLog = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.jsonl");
    await writeFile(sessionLog, "\n");

    const cwd = await mkdtemp(path.join(os.tmpdir(), "fc-usage-cwd-"));
    const localConflict = path.join(cwd, "aaaaaaaa");
    const localJsonl = path.join(cwd, "local.jsonl");
    await writeFile(localConflict, "\n");
    await writeFile(localJsonl, "\n");

    const previousCwd = process.cwd();
    try {
      process.chdir(cwd);
      assert.equal(await findClaudeSessionLog({ home, session: "aaaaaaaa" }), sessionLog);
      assert.equal(path.basename(await findClaudeSessionLog({ home, session: "local.jsonl" })), "local.jsonl");
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("reads and formats the latest N parent session logs", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-last-n-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });

    const oldest = path.join(projectDir, "11111111-1111-4111-9111-111111111111.jsonl");
    const middle = path.join(projectDir, "22222222-2222-4222-9222-222222222222.jsonl");
    const newest = path.join(projectDir, "33333333-3333-4333-9333-333333333333.jsonl");
    await writeFile(oldest, jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_oldest",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(middle, jsonl([
      {
        type: "user",
        message: { role: "user", content: "middle session prompt" },
      },
      {
        type: "custom-title",
        customTitle: "Middle session",
        sessionId: "22222222-2222-4222-9222-222222222222",
      },
      {
        type: "assistant",
        message: {
          id: "msg_middle",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        },
      },
    ]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(newest, jsonl([
      {
        type: "user",
        message: { role: "user", content: "newest session prompt" },
      },
      {
        type: "custom-title",
        customTitle: "Newest session",
        sessionId: "33333333-3333-4333-9333-333333333333",
      },
      {
        type: "assistant",
        message: {
          id: "msg_newest",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 0, output_tokens: 1_000_000 },
        },
      },
    ]));

    assert.deepEqual(await findClaudeSessionLogs({ home, lastN: 2 }), [newest, middle]);

    const reportGroup = await readClaudeUsages({ home, lastN: 2 });
    assert.equal(reportGroup.sessions.length, 2);
    assert.equal(reportGroup.lastN, 2);
    assert.equal(reportGroup.requestedLastN, 2);
    assert.equal(reportGroup.grandRequests, 2);
    assert.ok(Math.abs(reportGroup.grandTotals.cost - 5.8) < 1e-12);
    assert.equal(reportGroup.sessions[0].sessionName, "Newest session");
    assert.equal(reportGroup.sessions[1].sessionName, "Middle session");

    const text = formatClaudeUsageReports(reportGroup);
    assert.match(text, /nexus usage · last 2 sessions/);
    assert.match(text, /TOTAL SPEND/);
    assert.match(text, /SESSION\s+COST\s+CALLS\s+SHARE\s+%/);
    assert.match(text, /▸ 33333333 Newest session/);
    assert.match(text, /▸ 22222222 Middle session/);
    assert.match(text, /▾ 33333333\s+Newest session/);
    assert.match(text, /▾ 22222222\s+Middle session/);
    assert.ok(text.indexOf("▾ 22222222") < text.indexOf("nexus usage · last 2 sessions"));
    assert.doesNotMatch(text, /11111111-1111-4111-9111-111111111111/);
    assert.match(text, /\$5\.80/);

    const tooMany = await readClaudeUsages({ home, lastN: 5 });
    assert.equal(tooMany.sessions.length, 3);
    assert.equal(tooMany.lastN, 3);
    assert.equal(tooMany.requestedLastN, 5);

    const narrowed = await readClaudeUsages({ home, session: "33333333", lastN: 5 });
    assert.equal(narrowed.sessions.length, 1);
    assert.equal(narrowed.lastN, 1);
    assert.equal(narrowed.requestedLastN, 5);
    assert.equal(narrowed.sessions[0].sessionName, "Newest session");

    const plainText = formatClaudeUsageReports(reportGroup, { plain: true });
    assert.match(plainText, /================ start session 33333333-3333-4333-9333-333333333333 \(Newest session\) ================/);
    assert.match(plainText, /Session name: Newest session/);
    assert.match(plainText, /Usage summary:/);
    assert.match(plainText, /Session totals for last 2 sessions:/);
    assert.match(plainText, /GRAND TOTAL\s+\|\s+2\s+\|\s+1,000,000\s+\|\s+1,000,000\s+\|\s+5\.80/);
    assert.doesNotMatch(plainText, /nexus usage · last 2 sessions/);
    assert.doesNotMatch(plainText, /█/);
  });

  it("omits latest sessions and rows with no usage data", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-empty-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });

    const withData = path.join(projectDir, "11111111-1111-4111-9111-111111111111.jsonl");
    const zeroData = path.join(projectDir, "22222222-2222-4222-9222-222222222222.jsonl");
    const empty = path.join(projectDir, "33333333-3333-4333-9333-333333333333.jsonl");
    await writeFile(withData, jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_with_data",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_zero",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(zeroData, jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_zero_session",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(empty, "\n");

    const reportGroup = await readClaudeUsages({ home, lastN: 3 });
    assert.equal(reportGroup.sessions.length, 1);
    assert.equal(reportGroup.sessions[0].path, withData);
    assert.equal(reportGroup.sessions[0].requests, 1);
    assert.equal(reportGroup.lastN, 1);
    assert.equal(reportGroup.requestedLastN, 3);

    const text = formatClaudeUsageReports(reportGroup);
    assert.match(text, /▾ 11111111/);
    assert.doesNotMatch(text, /22222222-2222-4222-9222-222222222222/);
    assert.doesNotMatch(text, /33333333-3333-4333-9333-333333333333/);
  });

  it("formats a summary text report by default", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-report-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    const logPath = path.join(projectDir, "12345678-1234-4234-9234-123456789abc.jsonl");
    await writeFile(logPath, jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 2_000, output_tokens: 3_000 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_2",
          model: "claude-opus-4-8",
          usage: { input_tokens: 2, output_tokens: 4 },
        },
      },
    ]));

    const report = await readClaudeUsage({ home, session: "12345678" });
    const text = formatClaudeUsageReport(report);
    assert.match(text, /nexus usage · last 1 session/);
    assert.match(text, /TOTAL SPEND/);
    assert.match(text, /▾ 12345678/);
    assert.match(text, /glm-5p2/);
    assert.match(text, /claude-opus-4-8/);
    const glmIndex = text.indexOf("glm-5p2");
    const opusIndex = text.indexOf("claude-opus-4-8");
    assert.ok(glmIndex < opusIndex);
    assert.match(text, /Use -v \/ --verbose for request and sub-agent details/);
    assert.doesNotMatch(text, /Parent\/Sub-agent ID/);
    assert.doesNotMatch(text, /Rates used for models in this session/);
  });

  it("formats an old-style plain summary report when requested", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-plain-report-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    const sessionId = "12345678-1234-4234-9234-123456789abc";
    await mkdir(path.join(projectDir, sessionId, "subagents"), { recursive: true });
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 2_000, output_tokens: 3_000 },
        },
      },
    ]));
    await writeFile(path.join(projectDir, sessionId, "subagents", "agent-alpha.jsonl"), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_child",
          model: "claude-opus-4-8",
          usage: { input_tokens: 2, output_tokens: 4 },
        },
      },
    ]));

    const report = await readClaudeUsage({ home, session: "12345678" });
    const text = formatClaudeUsageReport(report, { plain: true });
    assert.match(text, /Cost estimate:/);
    assert.match(text, /Session log:/);
    assert.match(text, /Usage summary:/);
    assert.match(text, /Parent\/Sub-agent ID\s+\|\s+Model\s+\|\s+Calls\s+\|\s+Input\s+\|\s+Output\s+\|\s+Cost \(USD\)/);
    assert.match(text, /Parent\s+\|\s+accounts\/fireworks\/models\/glm-5p2\s+\|\s+1\s+\|\s+1,000\s+\|\s+3,000/);
    assert.match(text, /alpha\s+\|\s+claude-opus-4-8\s+\|\s+1\s+\|\s+2\s+\|\s+4/);
    assert.match(text, /Grand requests: 2/);
    assert.doesNotMatch(text, /nexus usage · last 1 session/);
    assert.doesNotMatch(text, /TOTAL SPEND/);
    assert.doesNotMatch(text, /█/);
    assert.doesNotMatch(text, /▾/);
  });

  it("formats a verbose text report with request-level rows and rates", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-verbose-report-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    const logPath = path.join(projectDir, "12345678-1234-4234-9234-123456789abc.jsonl");
    await writeFile(logPath, jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 2_000, output_tokens: 3_000 },
        },
      },
    ]));

    const report = await readClaudeUsage({ home, session: "12345678" });
    const text = formatClaudeUsageReport(report, { verbose: true });
    assert.match(text, /Session log:/);
    assert.match(text, /Cost estimate:/);
    assert.match(text, /Reference: https:\/\/platform\.claude\.com\/docs\/en\/about-claude\/pricing/);
    assert.match(text, /Fireworks-served model estimate per request/);
    assert.match(text, /Anthropic and OpenAI model usage is fetched from session logs; estimated cost is calculated from local rates/);
    assert.match(text, /\*\*\*All pricing shown below are estimates based on token usage/);
    assert.match(text, /Usage columns:/);
    assert.match(text, /Request #: request number within this section/);
    assert.match(text, /Input: non-cached input tokens billed at the input rate/);
    assert.match(text, /5m Cache Write: input tokens written to a five-minute prompt cache/);
    assert.match(text, /Cost \(USD\): estimated cost for that request/);
    assert.match(text, /Rates used for models in this session/);
    assert.doesNotMatch(text, /inference_geo/);
    assert.doesNotMatch(text, /Web search requests add/);
    assert.match(text, /glm-5p2/);
    assert.match(text, /\$1\.4\s+\|\s+-\s+\|\s+-\s+\|\s+\$0\.14\s+\|\s+\$4\.4/);
    assert.doesNotMatch(text, /glm-5p2-fast/);
    assert.match(text, /Request #\s+\|\s+Model/);
    assert.match(text, /Requests: 1/);
  });

  it("prints the static no-assistant message for an empty session log", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-empty-cli-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    const sessionId = "12345678-1234-4234-9234-123456789abc";
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), "\n");

    const result = await runFireconnect(["claude", "usage", "--session", "12345678"], { HOME: home });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`No assistant entries found in .*${sessionId}\\.jsonl`));
    assert.doesNotMatch(result.stdout, /nexus usage · last 1 session/);
  });

  it("accepts --plain for the non-interactive summary output", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-plain-cli-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, "12345678-1234-4234-9234-123456789abc.jsonl"), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000, output_tokens: 2_000 },
        },
      },
    ]));

    const result = await runFireconnect(["claude", "usage", "--session", "12345678", "--plain"], { HOME: home });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Session log:/);
    assert.match(result.stdout, /Usage summary:/);
    assert.match(result.stdout, /Parent\/Sub-agent ID\s+\|\s+Model\s+\|\s+Calls\s+\|\s+Input\s+\|\s+Output\s+\|\s+Cost \(USD\)/);
    assert.match(result.stdout, /Parent\s+\|\s+accounts\/fireworks\/models\/glm-5p2\s+\|\s+1\s+\|\s+1,000\s+\|\s+2,000/);
    assert.doesNotMatch(result.stdout, /nexus usage · last 1 session/);
    assert.doesNotMatch(result.stdout, /TOTAL SPEND/);
    assert.doesNotMatch(result.stdout, /█/);
    assert.doesNotMatch(result.stdout, /Request #\s+\|\s+Model/);
  });

  it("adds subagent sections for child agent logs", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-subagent-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    const sessionId = "12345678-1234-4234-9234-123456789abc";
    await mkdir(path.join(projectDir, sessionId, "subagents"), { recursive: true });
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_parent",
          model: "accounts/fireworks/models/glm-5p2",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 2_000, output_tokens: 3_000 },
        },
      },
    ]));
    await writeFile(path.join(projectDir, sessionId, "subagents", "agent-alpha.jsonl"), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_child",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_child_2",
          model: "claude-opus-4-8",
          usage: { input_tokens: 2, output_tokens: 4 },
        },
      },
    ]));
    await writeFile(path.join(projectDir, sessionId, "subagents", "agent-empty.jsonl"), "\n");
    await writeFile(path.join(projectDir, sessionId, "subagents", "agent-zero.jsonl"), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_zero_child",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]));

    const report = await readClaudeUsage({ home, session: "12345678" });
    assert.equal(report.subagents.length, 1);
    assert.equal(report.subagents[0].id, "alpha");
    assert.equal(report.grandRequests, 3);
    assert.ok(report.grandTotals.cost > report.totals.cost);

    const text = formatClaudeUsageReport(report);
    assert.doesNotMatch(text, /---- sub-agent alpha ----/);
    assert.doesNotMatch(text, /sub-agent empty/);
    assert.doesNotMatch(text, /sub-agent zero/);
    assert.match(text, /glm-5p2/);
    assert.match(text, /claude-haiku-4-5/);
    assert.match(text, /claude-opus-4-8/);
    assert.match(text, /1 sub-agent included in model totals/);
    const glmIndex = text.indexOf("glm-5p2");
    const haikuIndex = text.indexOf("claude-haiku-4-5");
    const opusIndex = text.indexOf("claude-opus-4-8");
    assert.ok(glmIndex < haikuIndex);
    assert.ok(haikuIndex < opusIndex);
    assert.doesNotMatch(text, /Sub-agent usage summary:/);
    assert.doesNotMatch(text, /Grand total usage summary:/);
    assert.doesNotMatch(text, /Sub-agent model usage/);
    assert.doesNotMatch(text, /Sub-agent total cost:/);
    assert.doesNotMatch(text, /Grand total cost:/);
  });

  it("is exposed through fireconnect claude usage --json", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-usage-cli-"));
    const projectDir = path.join(home, ".claude", "projects", "repo");
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, "9b86bac5-1234-4234-9234-123456789abc.jsonl"), jsonl([
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-opus-4-8",
          usage: { input_tokens: 2, output_tokens: 4 },
        },
      },
    ]));

    const result = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.requests, 1);
    assert.equal(parsed.rows[0].model, "claude-opus-4-8");
    assert.equal(parsed.rows[0].rates.inputPerMillion, 5);
    assert.equal(parsed.creditStanding, undefined);
  });

  it("shows credit standing and billing URL across nexus claude usage outputs when capped", async () => {
    await withTempHome("claude-usage-credits", async (home) => {
      const key = "fw_example_usage_key_00000000000";
      const fp = creditKeyFingerprint(key);
      await writeMintedKeyState(home, {
        keyId: "key-1",
        userName: "accounts/example-account/users/example-user",
        displayName: "nexus-cli-test",
        apiKey: key,
      });
      const claudeDir = path.join(home, ".claude");
      const settingsPath = path.join(claudeDir, "settings.json");
      const projectDir = path.join(claudeDir, "projects", "repo");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "9b86bac5-1234-4234-9234-123456789abc.jsonl"), jsonl([
        {
          type: "assistant",
          message: {
            id: "msg_1",
            model: "claude-opus-4-8",
            usage: { input_tokens: 20, output_tokens: 40 },
          },
        },
      ]));

      // Store the key and configure Claude with Nexus's apiKeyHelper so credit lookup
      // binds to the active session's credential (never unrelated browser state).
      const login = await runFireconnect(["login", "--api-key", key], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(login.code, 0, login.stderr);
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "nexus key export" }));

      // Under cap -> no credit notice in text or JSON.
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: fp,
        status: "ok",
        monthlyUsedPercent: 50,
        sessionUsedPercent: 80,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      const underCap = await runFireconnect(["claude", "usage", "--session", "9b86", "--plain"], { HOME: home });
      assert.equal(underCap.code, 0, underCap.stderr);
      assert.doesNotMatch(underCap.stdout, /using credits|credits used up|settings\/billing/);

      // Capped + ACTIVE + UNSUSPENDED -> using credits in --plain, --verbose, and --json.
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: fp,
        status: "ok",
        monthlyUsedPercent: 60,
        sessionUsedPercent: 100,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      const activePlain = await runFireconnect(["claude", "usage", "--session", "9b86", "--plain"], { HOME: home });
      assert.equal(activePlain.code, 0, activePlain.stderr);
      assert.match(activePlain.stdout, /5-hour plan limit reached — using credits/);
      const activeVerbose = await runFireconnect(["claude", "usage", "--session", "9b86", "--verbose"], { HOME: home });
      assert.equal(activeVerbose.code, 0, activeVerbose.stderr);
      assert.match(activeVerbose.stdout, /5-hour plan limit reached — using credits/);
      const activeJson = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
      assert.equal(activeJson.code, 0, activeJson.stderr);
      assert.deepEqual(JSON.parse(activeJson.stdout).creditStanding, {
        status: "available",
        limit: "session",
        label: "using credits",
      });

      // Capped + ACTIVE + CREDIT_DEPLETED -> credits used up + Billing URL.
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: fp,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 20,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });
      const depletedSummary = await runFireconnect(["claude", "usage", "--session", "9b86"], { HOME: home });
      assert.equal(depletedSummary.code, 0, depletedSummary.stderr);
      assert.match(depletedSummary.stdout, /credits used up/);
      assert.ok(depletedSummary.stdout.includes(NEXUS_BILLING_URL), depletedSummary.stdout);
      const depletedJson = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
      assert.equal(depletedJson.code, 0, depletedJson.stderr);
      assert.deepEqual(JSON.parse(depletedJson.stdout).creditStanding, {
        status: "depleted",
        limit: "monthly",
        label: "credits used up",
        billingUrl: NEXUS_BILLING_URL,
      });

      // Kill switch suppresses credit standing completely.
      const disabled = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], {
        HOME: home,
        NEXUS_CREDIT_STATUS: "0",
      });
      assert.equal(disabled.code, 0, disabled.stderr);
      assert.equal(JSON.parse(disabled.stdout).creditStanding, undefined);

      // Custom third-party apiKeyHelper and unconfigured sessions must NEVER display browser-minted credits.
      await writeMintedKeyState(home, {
        keyId: "key-1",
        userName: "accounts/example-account/users/example-user",
        displayName: "nexus-cli-test",
        apiKey: key,
      });
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "/usr/local/bin/my-vault-helper" }));
      const customHelperJson = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
      assert.equal(customHelperJson.code, 0, customHelperJson.stderr);
      assert.equal(JSON.parse(customHelperJson.stdout).creditStanding, undefined);

      await writeFile(settingsPath, JSON.stringify({ env: {} }));
      const unconfiguredJson = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
      assert.equal(unconfiguredJson.code, 0, unconfiguredJson.stderr);
      assert.equal(JSON.parse(unconfiguredJson.stdout).creditStanding, undefined);

      // Restore Nexus helper, then verify logout clears the stored key and cached credit standing.
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "nexus key export" }));
      const logout = await runFireconnect(["logout"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(logout.code, 0, logout.stderr);
      const afterLogout = await runFireconnect(["claude", "usage", "--session", "9b86", "--json"], { HOME: home });
      assert.equal(afterLogout.code, 0, afterLogout.stderr);
      assert.equal(JSON.parse(afterLogout.stdout).creditStanding, undefined);
    });
  });

  it("never sends the stored key to an env-selected gateway during pricing warm, while warming with Claude's configured key even when NEXUS_CREDIT_STATUS=0", async () => {
    const storedKey = "fw_example_pricing_warm_stored_0";
    const claudeHeaderKey = "fw_example_pricing_warm_header_0";
    const catalogOnlyModel = "accounts/fireworks/models/nx780-catalog-only-model";
    const catalogAuthHeaders = [];
    const server = createServer((req, res) => {
      if (req.url === "/verifyApiKey") {
        res.writeHead(200, {
          "x-fireworks-account-id": "example-account",
          "x-fireworks-developer-email": "user@example.com",
        });
        res.end();
        return;
      }
      if (req.url?.startsWith("/v1/serverless/models")) {
        catalogAuthHeaders.push(req.headers.authorization ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data: [
            mockServerlessModel({
              id: catalogOnlyModel,
              display_name: "NX780 Catalog Model",
              pricing: [
                { sku: "LLM input tokens (uncached)", amount: "10", unit: "1M tokens" },
                { sku: "LLM input tokens (cached)", amount: "1", unit: "1M tokens" },
                { sku: "LLM output tokens", amount: "20", unit: "1M tokens" },
              ],
            }),
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const gatewayUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      await withTempHomeEnv("claude-usage-stored-key-pricing", async (home) => {
        const login = await runFireconnect(["login", "--api-key", storedKey], {
          HOME: home,
          FIREWORKS_API_KEY: "",
          NEXUS_GATEWAY_URL: gatewayUrl,
          NEXUS_PLAN_CATALOG_FILTER: "0",
          NEXUS_ULTRAFAST_STANDARD_PRICING: "0",
        });
        assert.equal(login.code, 0, login.stderr);

        // Remove the persisted catalog & list-price caches seeded by login so
        // only a live pricing warm during `claude usage` can price the model.
        deletePersistedCatalogCache();
        deletePersistedListPriceCache();
        catalogAuthHeaders.length = 0;

        const projectDir = path.join(home, ".claude", "projects", "repo");
        await mkdir(projectDir, { recursive: true });
        await writeFile(path.join(projectDir, "7c86bac5-1234-4234-9234-123456789abc.jsonl"), jsonl([
          {
            type: "assistant",
            message: {
              id: "msg_1",
              model: catalogOnlyModel,
              usage: { input_tokens: 1_000_000, output_tokens: 500_000 },
            },
          },
        ]));

        const runEnv = {
          HOME: home,
          FIREWORKS_API_KEY: "",
          NEXUS_CREDIT_STATUS: "0",
          NEXUS_GATEWAY_URL: gatewayUrl,
          NEXUS_PLAN_CATALOG_FILTER: "0",
          NEXUS_ULTRAFAST_STANDARD_PRICING: "0",
        };
        const settingsPath = path.join(home, ".claude", "settings.json");

        // 1. Unconfigured Claude, custom helper, AND Nexus apiKeyHelper must NEVER
        //    send the machine's stored key to an env-selected NEXUS_GATEWAY_URL.
        for (const settings of [
          null,
          { apiKeyHelper: "/usr/local/bin/custom-vault-helper" },
          { apiKeyHelper: "nexus key export" },
          { apiKeyHelper: "/usr/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only" },
        ]) {
          if (settings) await writeFile(settingsPath, JSON.stringify(settings));
          const run = await runFireconnect(["claude", "usage", "--session", "7c86", "--json"], runEnv);
          assert.equal(run.code, 0, run.stderr);
          const parsedRun = JSON.parse(run.stdout);
          assert.equal(parsedRun.creditStanding, undefined);
          assert.deepEqual(catalogAuthHeaders, []);
          assert.equal(parsedRun.rows[0].cost, null);
        }

        // 2. Claude's own configured header key warms pricing even when credit
        //    status is disabled, pricing the previously-unpriced model.
        await writeFile(settingsPath, JSON.stringify({
          env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${claudeHeaderKey}` },
        }));
        const result = await runFireconnect(["claude", "usage", "--session", "7c86", "--json"], runEnv);
        assert.equal(result.code, 0, result.stderr);
        const parsed = JSON.parse(result.stdout);
        assert.equal(parsed.creditStanding, undefined);
        assert.ok(
          catalogAuthHeaders.includes(`Bearer ${claudeHeaderKey}`),
          `expected /v1/serverless/models fetch with Claude's configured key, saw: ${JSON.stringify(catalogAuthHeaders)}`,
        );
        assert.equal(catalogAuthHeaders.includes(`Bearer ${storedKey}`), false);
        assert.equal(parsed.rows[0].cost, 20);
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("splits session and grand totals by billing owner, subagents included", async () => {
    await withTempHome("usage-billing-split", async (home) => {
      const projectDir = path.join(home, ".claude", "projects", "repo");
      const mixed = "11111111-1111-4111-9111-111111111111";
      const providerOnly = "22222222-2222-4222-9222-222222222222";
      await mkdir(path.join(projectDir, mixed, "subagents"), { recursive: true });
      await writeFile(path.join(projectDir, `${mixed}.jsonl`), jsonl([
        { type: "user", message: { role: "user", content: "mixed session" } },
        {
          type: "assistant",
          message: {
            id: "msg_fw",
            model: "accounts/fireworks/models/glm-5p2",
            usage: { input_tokens: 120_000, output_tokens: 9_000 },
          },
        },
        {
          type: "assistant",
          message: { id: "msg_provider", model: "claude-opus-4-8", usage: { input_tokens: 30_000, output_tokens: 4_000 } },
        },
      ]));
      await writeFile(path.join(projectDir, mixed, "subagents", "agent-alpha.jsonl"), jsonl([
        {
          type: "assistant",
          message: { id: "msg_sub", model: "claude-opus-4-8", usage: { input_tokens: 10_000, output_tokens: 1_000 } },
        },
      ]));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await writeFile(path.join(projectDir, `${providerOnly}.jsonl`), jsonl([
        { type: "user", message: { role: "user", content: "provider session" } },
        {
          type: "assistant",
          message: { id: "msg_only", model: "claude-opus-4-8", usage: { input_tokens: 50_000, output_tokens: 2_000 } },
        },
      ]));

      const group = await readClaudeUsages({ home, lastN: 2 });
      const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} vs ${expected}`);
      const [newest, oldest] = group.sessions;

      // Existing fields are unchanged; the split is additive.
      close(group.billingTotals.combined.cost, group.grandTotals.cost);
      assert.deepEqual(group.billingTotals.combined, group.grandTotals);
      assert.deepEqual(oldest.billingTotals.combined, oldest.grandTotals);

      assert.equal(newest.billingTotals.fireworks.cost, 0);
      close(newest.billingTotals.provider.cost, newest.grandTotals.cost);

      const fireworksRow = oldest.rows.find((row) => row.fireworks);
      close(oldest.billingTotals.fireworks.cost, fireworksRow.cost);
      assert.equal(oldest.billingTotals.fireworks.input, 120_000);
      // The subagent's provider-billed call lands on the provider side.
      assert.equal(oldest.billingTotals.provider.input, 40_000);
      close(
        oldest.billingTotals.fireworks.cost + oldest.billingTotals.provider.cost,
        oldest.grandTotals.cost,
      );

      close(group.billingTotals.fireworks.cost, fireworksRow.cost);
      assert.equal(group.billingTotals.provider.input, 90_000);
      close(group.billingTotals.fireworks.cost + group.billingTotals.provider.cost, group.grandTotals.cost);

      const env = { HOME: home, NEXUS_CREDIT_STATUS: "0" };
      const json = await runFireconnect(["claude", "usage", "--last-n", "2", "--json"], env);
      assert.equal(json.code, 0, json.stderr);
      const parsed = JSON.parse(json.stdout);
      assert.deepEqual(Object.keys(parsed.billingTotals), ["fireworks", "provider", "combined"]);
      assert.deepEqual(parsed.billingTotals.combined, parsed.grandTotals);
      assert.equal(parsed.sessions.length, 2);
      assert.equal(parsed.sessions[1].billingTotals.fireworks.input, 120_000);

      const fw = fireworksRow.cost.toFixed(4);
      const provider = group.billingTotals.provider.cost.toFixed(4);
      const combined = group.grandTotals.cost.toFixed(4);
      const plain = await runFireconnect(["claude", "usage", "--last-n", "2", "--plain"], env);
      assert.equal(plain.code, 0, plain.stderr);
      const tail = plain.stdout.slice(plain.stdout.indexOf("Session totals for last 2 sessions:"));
      assert.ok(tail.includes(`${BILLING_LABELS.fireworks}: $${fw} (120,000 input`), tail);
      assert.ok(tail.includes(`${BILLING_LABELS.provider}: $${provider} (90,000 input`), tail);
      assert.ok(tail.includes(`${BILLING_LABELS.combined}: $${combined} (210,000 input`), tail);

      const table = await runFireconnect(["claude", "usage", "--last-n", "2"], { ...env, COLUMNS: "80" });
      assert.equal(table.code, 0, table.stderr);
      const summary = table.stdout.slice(table.stdout.indexOf("nexus usage · last 2 sessions"));
      assert.ok(summary.includes(`${BILLING_LABELS.fireworks}  ${BILLING_LABELS.provider}  ${BILLING_LABELS.combined}\n`), summary);
      assert.match(summary, new RegExp(`\\n\\$${fw.replace(".", "\\.")}\\s+\\$${provider.replace(".", "\\.")}\\s+\\$${combined.replace(".", "\\.")}\\n`));
    });
  });

  it("reports an unpriced call under neither billing owner", async () => {
    await withTempHome("usage-billing-unpriced", async (home) => {
      const projectDir = path.join(home, ".claude", "projects", "repo");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "33333333-3333-4333-9333-333333333333.jsonl"), jsonl([
        {
          type: "assistant",
          message: {
            id: "msg_fw",
            model: "accounts/fireworks/models/glm-5p2",
            usage: { input_tokens: 1_000, output_tokens: 100 },
          },
        },
        {
          type: "assistant",
          message: { id: "msg_unknown", model: "example-unlisted-model", usage: { input_tokens: 500, output_tokens: 50 } },
        },
      ]));

      const report = await readClaudeUsage({ home });
      assert.equal(report.unpriced, 1);
      assert.ok(report.billingTotals.fireworks.cost > 0);
      assert.equal(report.billingTotals.fireworks.input, 1_000);
      assert.equal(report.billingTotals.provider.cost, 0);
      assert.equal(report.billingTotals.provider.input, 0);
      assert.equal(report.billingTotals.combined.cost, null);
      assert.equal(report.grandTotals.cost, null);

      const plain = formatClaudeUsageReport(report, { plain: true });
      assert.match(plain, /Combined: n\/a \(1,500 input/);
    });
  });
});

describe("cloud copy suffix helpers and label hygiene", () => {
  it("splits only the exact cloud-copy suffixes", () => {
    assert.deepEqual(splitCloudCopy("gpt-6-sol-foundry"), { base: "gpt-6-sol", copy: "Foundry", suffix: "-foundry" });
    assert.equal(splitCloudCopy("GPT-6-SOL-BEDROCK").copy, "Bedrock");
    for (const id of ["a-bedrock2", "a-foundry-v2", "a-byok"]) {
      assert.equal(splitCloudCopy(id).copy, null, id);
    }
  });

  it("keeps the copy suffix on the canonical OpenAI id", () => {
    assert.equal(canonicalOpenAiModelId("gpt-6-sol-foundry"), "gpt-6-sol-foundry");
    assert.equal(canonicalOpenAiModelId("firerouter/gpt-6-sol-bedrock"), "gpt-6-sol-bedrock");
    assert.equal(canonicalOpenAiModelId("gpt-6-sol-foundry2"), null);
  });

  it("strips control characters from cached rate labels, direct and copy", () => {
    try {
      setListPriceCacheRates({
        anthropic: { "claude-opus-5-5": { input: 4, output: 20, label: "Opus \u001b[2J5.5\u0007\u009b" } },
      });
      for (const modelId of ["claude-opus-5-5", "claude-opus-5-5-bedrock", "claude-opus-5-5-foundry"]) {
        const { label } = providerListPricing({ provider: "anthropic", modelId });
        assert.doesNotMatch(label, /[\u0000-\u001f\u007f-\u009f]/, modelId);
        assert.match(label, /^Opus 5\.5/, modelId);
      }
    } finally {
      clearListPriceCache();
    }
  });
});
