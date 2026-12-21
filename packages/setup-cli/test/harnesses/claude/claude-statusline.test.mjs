import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";

import { disableFireworksProvider, userSettingsPath } from "../../../lib/harnesses/claude/core.mjs";
import { migrateClaudeStatusLinePathOnUpgrade } from "../../../lib/harnesses/claude/upgrade-migrations.mjs";
import { FIREWORKS_BASE_URL } from "../../../lib/fireworks/model-id.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import { setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { lookupFireworksPricing } from "../../../lib/fireworks/pricing.mjs";
import {
  clearListPriceCache,
  deletePersistedListPriceCache,
  setListPriceCacheRates,
} from "../../../lib/pricing/list-price-cache.mjs";
import { ensureCacheParent, scopedCacheFilePath } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { waitForPricedUsage } from "../../../lib/harnesses/claude/statusline-refresh.mjs";
import {
  claudeStatusLineCommand,
  claudeStatusLineCreditStanding,
  claudeStatusLineKeyExpiry,
  claudeStatusLineModelLabel,
  claudeStatusLineSettings,
  claudeStatusLineUsage,
  fitClaudeStatusLineRows,
  formatStatusLineCreditIndicator,
  formatStatusLineTotal,
  formatTokensPerSecond,
  isFireconnectStatusLine,
  renderClaudeStatusLine,
  stripClaudeStatusLine,
  withClaudeStatusLine,
} from "../../../lib/harnesses/claude/statusline.mjs";
import {
  CREDIT_STANDING_MAX_AGE_MS,
  creditKeyFingerprint,
  readCreditStandingCache,
  writeCreditStandingCache,
  writeStoredKeyFingerprint,
} from "../../../lib/fireworks/credit-standing.mjs";
import {
  mockServerlessModel,
  mockServerlessModelRows,
  runFireconnect,
  withTempHome,
  withTempHomeEnv,
} from "../../helpers.mjs";
import { clearMintedKeyState, mintedKeyStatePath, writeMintedKeyState } from "../../../lib/keys/mint-api-key.mjs";

const USER_STATUS_LINE = { type: "command", command: "~/my-own-statusline.sh" };

// Flat catalog rows the status line resolves router aliases through. Alias
// routers now come only from the API's per-row `aliases` field (the static
// alias table was deleted), so the suite seeds the rows it asserts on:
//   glm-latest        -> glm-5p3       (standard, text-only)
//   glm-fast-latest   -> glm-5p2 fast  ("GLM 5.2 Fast")
//   kimi-fast-latest  -> kimi-k3       (vision)
const STATUSLINE_CATALOG_ROWS = [
  mockServerlessModel({
    name: "accounts/fireworks/models/glm-5p3",
    displayName: "GLM 5.3",
    aliases: ["accounts/fireworks/routers/glm-latest"],
  }),
  ...mockServerlessModelRows({
    name: "accounts/fireworks/models/glm-5p2",
    aliases: ["accounts/fireworks/routers/glm-fast-latest"],
  }),
  mockServerlessModel({
    name: "accounts/fireworks/models/glm-5p2",
    serverless_mode: "fast",
    usage_identifier: "accounts/fireworks/routers/glm-5p2-fast",
    pricing: [
      { sku: "LLM input tokens (uncached)", amount: "2.1", unit: "1M tokens" },
      { sku: "LLM input tokens (cached)", amount: "0.21", unit: "1M tokens" },
      { sku: "LLM output tokens", amount: "6.6", unit: "1M tokens" },
    ],
    aliases: ["accounts/fireworks/routers/glm-fast-latest"],
  }),
  ...mockServerlessModelRows({
    name: "accounts/fireworks/models/kimi-k3",
    displayName: "Kimi K3",
    input_modalities: ["text", "image"],
    aliases: ["accounts/fireworks/routers/kimi-fast-latest"],
  }),
];

before(() => {
  setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot(STATUSLINE_CATALOG_ROWS));
});

/** Strip ANSI color sequences so assertions compare visible text. */
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** One assistant call, in the shape Claude Code writes to a transcript. */
function assistantLine({ id, model, input = 0, output = 0, cacheRead = 0 }) {
  return JSON.stringify({
    type: "assistant",
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
      },
    },
  });
}

describe("claude status line", () => {
  it("resolves Fireworks model ids to their catalog label, ignoring the [1m] tag", () => {
    assert.equal(claudeStatusLineModelLabel("firerouter[1m]"), "Nexus Auto");
    assert.equal(claudeStatusLineModelLabel("firerouter"), "Nexus Auto");
    assert.equal(claudeStatusLineModelLabel("kimi-fast-latest[1m]"), "Kimi K3 Fast (Latest)");
    // No metadata for the id: the bare slug, never a crash.
    assert.equal(claudeStatusLineModelLabel("not-a-real-model"), "not-a-real-model");
    assert.equal(claudeStatusLineModelLabel(""), "unknown model");
  });

  it("labels leftover FireRouter ids like auto, and OpenAI ids by name", () => {
    assert.equal(claudeStatusLineModelLabel("firerouter/astra"), "Nexus Auto");
    assert.equal(claudeStatusLineModelLabel("firerouter/kimi-k3"), "Nexus Auto");
    // A served Astra id reads off the OpenAI list-price table.
    assert.equal(claudeStatusLineModelLabel("gpt-6-astra"), "GPT-6 Astra");
    assert.equal(claudeStatusLineModelLabel("astra"), "GPT-6 Astra");
  });

  it("reads an id back without claiming to have recognised it", () => {
    // `glm-5p2-latest` is not a router Fireworks publishes — `-latest` tracks
    // versions and a pinned id names one, so the two never combine. The label is
    // therefore only a tidier spelling of the id's own text, never a lookup: it
    // must not imply we found a spec, and no rate may be attached.
    assert.equal(claudeStatusLineModelLabel("glm-5p2-latest"), "GLM 5.2 (Latest)");
    assert.equal(lookupFireworksPricing("glm-5p2-latest"), null);
    // The dotted form a gateway may stamp on a response reads the same as the
    // p-form slug, so one model never appears under two names.
    assert.equal(claudeStatusLineModelLabel("GLM-5.3"), "GLM 5.3");
    assert.equal(claudeStatusLineModelLabel("glm-5p3"), "GLM 5.3");
  });

  it("reads a Fireworks release newer than this build as a model, not a raw slug", () => {
    // A GLM release whose spec has not shipped yet is still recognisably GLM.
    assert.equal(claudeStatusLineModelLabel("glm-5p9"), "GLM 5.9");
    assert.equal(claudeStatusLineModelLabel("glm-5p9-fast"), "GLM 5.9 Fast");
    assert.equal(claudeStatusLineModelLabel("glm-5p9-latest"), "GLM 5.9 (Latest)");
    assert.equal(claudeStatusLineModelLabel("kimi-k2p9"), "Kimi K2.9");
    // An id carrying no Fireworks version segment is not ours to reformat.
    assert.equal(claudeStatusLineModelLabel("some-unlisted-model"), "some-unlisted-model");
  });

  it("labels an unshipped region-bound router the way shipped ones read", () => {
    // Shipped US specs label themselves "... (US)". A US variant with no spec
    // yet must read in that same shape rather than as a bare slug, so it is
    // recognisable as the regional twin of its base row.
    assert.equal(claudeStatusLineModelLabel("glm-5p2-us"), "GLM 5.2 (US)");
    assert.equal(claudeStatusLineModelLabel("glm-5p9-fast-us"), "GLM 5.9 Fast (US)");
  });

  it("never prices an unshipped US variant off its global row", async () => {
    await withTempHome("statusline-us-unpriced", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // US rates are set per model, so nothing can be inferred from the base
      // rate: an unknown US id must stay a visible gap rather than understate
      // the bill.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2-us", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 2, usage.models.map((m) => m.label).join(", "));
      const byLabel = new Map(usage.models.map((m) => [m.label, m.cost]));
      assert.equal(byLabel.get("GLM 5.2"), 4.40);
      assert.equal(byLabel.get("GLM 5.2 (US)"), null);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));
      // The qualifier survives compaction: two rates must not share one name.
      assert.match(plain, /GLM 5\.2 \(US\) n\/a/, plain);
      // The total is the priced leg plus the gap, never a bare $4.40.
      assert.match(plain, /\$4\.4000 \+ n\/a/, plain);
    });
  });

  it("prices Astra legs in the status line, short and long tiers", async () => {
    await withTempHome("statusline-astra-priced", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "gpt-6-astra", input: 42000, output: 2500, cacheRead: 8000 }),
        assistantLine({ id: "m2", model: "gpt-6-astra", input: 300000, output: 4000, cacheRead: 10000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 1, usage.models.map((m) => m.label).join(", "));
      // Short leg (42000*10 + 8000*1 + 2500*50) plus the 310K-input long-tier
      // leg (300000*20 + 10000*2 + 4000*75), each over 1e6.
      assert.equal(usage.models[0].label, "GPT-6 Astra");
      assert.equal(usage.models[0].cost, 0.553 + 6.32);
      assert.equal(usage.cost, 0.553 + 6.32);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter/astra" },
        transcript_path: transcript,
      }, { home }));
      // The spend bar displaces the slot label, so the priced legs read here
      // as the GPT-6 Astra legend row plus the billed total — never cost n/a.
      assert.doesNotMatch(plain, /cost n\/a/, plain);
      assert.match(plain, /GPT-6 Astra/, plain);
      assert.match(plain, /\$6\.873/, plain);
    });
  });

  it("merges Astra alias spellings into one legend row", async () => {
    await withTempHome("statusline-astra-alias-merge", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // The duplicate-Astra report: the gateway stamps `astra` on some calls
      // and `gpt-6-astra` on others, so without alias canonicalization one
      // model renders as two legend rows.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "astra", input: 1000, output: 500, cacheRead: 2000 }),
        assistantLine({ id: "m2", model: "gpt-6-astra", input: 1000, output: 500, cacheRead: 2000 }),
        assistantLine({ id: "m3", model: "firerouter/astra", input: 1000, output: 500, cacheRead: 2000 }),
        assistantLine({ id: "m4", model: "gpt-6", input: 1000, output: 500, cacheRead: 2000 }),
        assistantLine({ id: "m5", model: "ASTRA[1m]", input: 1000, output: 500, cacheRead: 2000 }),
        assistantLine({ id: "m6", model: "openai/gpt-6-astra", input: 1000, output: 500, cacheRead: 2000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 1, usage.models.map((m) => m.label).join(", "));
      assert.equal(usage.models[0].label, "GPT-6 Astra");
      assert.equal(usage.models[0].calls, 6);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter/astra" },
        transcript_path: transcript,
      }, { home }));
      assert.doesNotMatch(plain, /cost n\/a/, plain);
      assert.equal((plain.match(/GPT-6 Astra/g) ?? []).length, 1, plain);
      assert.doesNotMatch(plain, /astra n\/a/, plain);
    });
  });

  it("shows Bedrock copies as their own distinctly labelled legend rows", async () => {
    await withTempHome("statusline-cloud-copies", async (home) => {
      for (const [direct, copy, directLabel, copyLabel, rate] of [
        ["claude-opus-5-5", "claude-opus-5-5-bedrock", "Claude Opus 5.5", "Claude Opus 5.5 (Bedrock)", 0.4],
        ["gpt-6-sol", "gpt-6-sol-foundry", "GPT-6 Sol", "GPT-6 Sol (Foundry)", 0.2],
      ]) {
        const transcript = path.join(home, `${copy}.jsonl`);
        await writeFile(transcript, [
          assistantLine({ id: "m1", model: direct, input: 100_000 }),
          assistantLine({ id: "m2", model: copy, input: 100_000 }),
          assistantLine({ id: "m3", model: copy, input: 100_000 }),
        ].join("\n"));

        const usage = await claudeStatusLineUsage(transcript, { home });
        assert.deepEqual(usage.models.map((m) => m.label).sort(), [copyLabel, directLabel].sort());
        const byLabel = Object.fromEntries(usage.models.map((m) => [m.label, m]));
        assert.equal(byLabel[directLabel].calls, 1);
        assert.equal(byLabel[copyLabel].calls, 2);
        assert.equal(byLabel[directLabel].cost, rate);
        assert.equal(byLabel[copyLabel].cost, rate * 2);

        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: direct },
          transcript_path: transcript,
        }, { home }));
        assert.match(plain, new RegExp(`${copyLabel.replace(/[().]/g, "\\$&")} \\$`), plain);
        assert.match(plain, new RegExp(`${directLabel.replace(/\./g, "\\.")} \\$`), plain);
        assert.doesNotMatch(plain, /n\/a/, plain);
      }
    });
  });

  it("names the cloud on a lone cloud-copy row", async () => {
    await withTempHome("statusline-lone-copy", async (home) => {
      for (const [model, expected] of [
        ["claude-opus-5-5-bedrock", "Claude Opus 5.5 (Bedrock)"],
        ["gpt-6-sol-foundry", "GPT-6 Sol (Foundry)"],
      ]) {
        const transcript = path.join(home, `${model}.jsonl`);
        await writeFile(transcript, assistantLine({ id: "m1", model, input: 100_000 }));
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: model },
          transcript_path: transcript,
        }, { home }));
        assert.ok(plain.includes(expected), plain);
      }
    });
  });

  it("labels only the served copy as Bedrock when the cache includes a cloud name", async () => {
    await withTempHome("statusline-cloud-label", async (home) => {
      try {
        const label = "GPT-6 Sol Extended Reasoning Preview";
        setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: `${label} (Bedrock)` } } });
        const transcript = path.join(home, "cloud-label.jsonl");
        await writeFile(transcript, [
          assistantLine({ id: "m1", model: "gpt-6-sol", input: 100_000 }),
          assistantLine({ id: "m2", model: "gpt-6-sol-bedrock", input: 200_000 }),
        ].join("\n"));
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "gpt-6-sol" }, transcript_path: transcript,
        }, { home }));
        assert.match(plain, new RegExp(`${label} \\$0\\.2000`), plain);
        assert.match(plain, new RegExp(`${label} \\(Bedrock\\) \\$0\\.4000`), plain);
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("keeps the spend bar bounded with a nearly offsetting negative copy counter", async () => {
    await withTempHome("statusline-negative-usage", async (home) => {
      const transcript = path.join(home, "negative-usage.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "claude-opus-5-5", input: 1_000_000_000 }),
        assistantLine({ id: "m2", model: "claude-opus-5-5-foundry", input: 1_000_000_000 }),
        assistantLine({ id: "m3", model: "claude-opus-5-5-bedrock", input: -1_999_999_999, output: 1 }),
      ].join("\n"));
      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "claude-opus-5-5" }, transcript_path: transcript,
      }, { home }));
      assert.match(plain, /Claude Opus 5\.5 \(Bedrock\)/, plain);
      assert.ok(plain.length < 1000, plain.slice(0, 300));
      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.ok(usage.models.every(({ costShare }) => costShare >= 0 && costShare <= 1));
      assert.equal(usage.models.find(({ id }) => id === "claude-opus-5-5-bedrock").cost, 0.00002);
    });
  });

  it("renders a status line for a label with tens of thousands of cloud qualifiers", async () => {
    await withTempHome("statusline-qualifier-flood", async (home) => {
      try {
        setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: `GPT-6 Sol${" (Bedrock)".repeat(50_000)}` } } });
        const transcript = path.join(home, "flood.jsonl");
        await writeFile(transcript, assistantLine({ id: "m1", model: "gpt-6-sol", input: 100_000 }));
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "gpt-6-sol" },
          transcript_path: transcript,
        }, { home }));
        assert.match(plain, /GPT-6 Sol/, plain.slice(0, 300));
        // The flood is capped and peeled once, never printed whole.
        assert.ok(plain.split("\n").every((line) => line.length <= 200), plain.slice(0, 300));
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("renders a status line quickly for a label of 100k unmatched openers", async () => {
    await withTempHome("statusline-opener-flood", async (home) => {
      try {
        for (const name of ["GPT-6 Sol " + "(".repeat(100_000), "GPT-6 Sol " + "(".repeat(100_000) + " (Bedrock)"]) {
          setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: name } } });
          for (const model of ["gpt-6-sol", "gpt-6-sol-bedrock"]) {
            const transcript = path.join(home, `${model}.jsonl`);
            await writeFile(transcript, assistantLine({ id: "m1", model, input: 100_000 }));
            const start = performance.now();
            const plain = stripAnsi(await renderClaudeStatusLine({ model: { id: model }, transcript_path: transcript }, { home }));
            assert.ok(performance.now() - start < 2_000, "status line should not stall");
            assert.match(plain, /GPT-6 Sol/, plain.slice(0, 300));
          }
        }
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("keeps a multiline cached label on one legend line", async () => {
    await withTempHome("statusline-multiline-label", async (home) => {
      try {
        setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: "GPT-6\nSol\r\t" } } });
        const transcript = path.join(home, "multi.jsonl");
        await writeFile(transcript, assistantLine({ id: "m1", model: "gpt-6-sol-bedrock", input: 100_000 }));
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "gpt-6-sol-bedrock" },
          transcript_path: transcript,
        }, { home }));
        assert.ok(plain.includes("GPT-6 Sol (Bedrock)"), plain);
        assert.ok(!/GPT-6\s*[\r\n]/.test(plain), JSON.stringify(plain));
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("keeps other parentheticals compact on a lone row", async () => {
    await withTempHome("statusline-lone-qualifier", async (home) => {
      try {
        setListPriceCacheRates({ openai: { "gpt-6-sol": { input: 2, output: 8, label: "GPT-6 Sol (Latest)" } } });
        const transcript = path.join(home, "lone.jsonl");
        await writeFile(transcript, assistantLine({ id: "m1", model: "gpt-6-sol", input: 100_000 }));
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "gpt-6-sol" },
          transcript_path: transcript,
        }, { home }));
        assert.match(plain, /GPT-6 Sol/, plain);
        assert.doesNotMatch(plain, /Latest/, plain);
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("never emits a control character from a cached rate label", async () => {
    await withTempHome("statusline-label-controls", async (home) => {
      try {
        setListPriceCacheRates({
          openai: { "gpt-6-sol": { input: 2, output: 8, label: "GPT-6 \u001b[2JSol\u0007" } },
        });
        for (const model of ["gpt-6-sol", "gpt-6-sol-bedrock"]) {
          const transcript = path.join(home, `${model}.jsonl`);
          await writeFile(transcript, assistantLine({ id: "m1", model, input: 100_000 }));
          const raw = await renderClaudeStatusLine({ model: { id: model }, transcript_path: transcript }, { home });
          assert.ok(!raw.includes("[2J") && !raw.includes("\u0007"), JSON.stringify(raw));
          assert.ok(stripAnsi(raw).includes("GPT-6 Sol"), raw);
        }
      } finally {
        clearListPriceCache();
      }
    });
  });

  it("invokes the helper with an absolute node and script path", () => {
    const command = claudeStatusLineCommand();
    // Claude Code spawns through a shell whose PATH need not contain our Node.
    assert.match(command, /bin[/\\]claude-statusline\.mjs/);
    assert.ok(
      path.isAbsolute(command.split(" ").at(-1).replace(/^'|'$/g, "")),
      command,
    );
    assert.deepEqual(Object.keys(claudeStatusLineSettings()).sort(), ["command", "type"]);
  });

  it("claims only its own status line", () => {
    assert.equal(isFireconnectStatusLine(claudeStatusLineSettings()), true);
    assert.equal(isFireconnectStatusLine(USER_STATUS_LINE), false);
    assert.equal(isFireconnectStatusLine(undefined), false);
    assert.equal(isFireconnectStatusLine("statusline.sh"), false);
  });

  it("never overwrites or strips a status line the user owns", () => {
    const withUser = withClaudeStatusLine({ statusLine: USER_STATUS_LINE });
    assert.deepEqual(withUser.statusLine, USER_STATUS_LINE);

    const stripped = stripClaudeStatusLine({ statusLine: USER_STATUS_LINE });
    assert.equal(stripped.changed, false);
    assert.deepEqual(stripped.settings.statusLine, USER_STATUS_LINE);
  });

  it("replaces its own status line idempotently and strips it back off", () => {
    const once = withClaudeStatusLine({});
    const twice = withClaudeStatusLine(once);
    assert.deepEqual(twice.statusLine, once.statusLine);

    const stripped = stripClaudeStatusLine(twice);
    assert.equal(stripped.changed, true);
    assert.equal(Object.hasOwn(stripped.settings, "statusLine"), false);
  });

  it("refreshes a stale FireConnect command from a previous install path", () => {
    const stale = {
      type: "command",
      command: "/old/install/node /old/install/bin/claude-statusline.mjs",
    };
    assert.equal(isFireconnectStatusLine(stale), true);
    const refreshed = withClaudeStatusLine({ statusLine: stale });
    assert.deepEqual(refreshed.statusLine, claudeStatusLineSettings());
  });

  it("recognizes, refreshes, and removes a Windows status line", async () => {
    const statusLine = {
      type: "command",
      command: String.raw`'C:\node\node.exe' 'C:\Users\x\.nexus\cli\packages\setup-cli\bin\claude-statusline.mjs'`,
    };
    assert.equal(isFireconnectStatusLine(statusLine), true);
    assert.deepEqual(withClaudeStatusLine({ statusLine }).statusLine, claudeStatusLineSettings());
    assert.deepEqual(stripClaudeStatusLine({ statusLine }), { settings: {}, changed: true });

    await withTempHome("statusline-windows", async (home) => {
      const settingsPath = userSettingsPath(home);
      const settings = { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL }, statusLine, theme: "dark" };
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify(settings));
      assert.equal(await migrateClaudeStatusLinePathOnUpgrade(home), true);
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).statusLine, claudeStatusLineSettings());

      await writeFile(settingsPath, JSON.stringify(settings));
      await disableFireworksProvider({ settingsPath, dataDir: path.join(home, ".nexus", "claude"), wasEnabled: true });
      const restored = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(Object.hasOwn(restored, "statusLine"), false);
      assert.equal(restored.theme, "dark");
    });
  });

  it("does not claim an unrelated Windows status line", () => {
    const settings = {
      statusLine: { type: "command", command: String.raw`'C:\Users\x\bin\my-statusline.mjs'` },
    };
    assert.equal(isFireconnectStatusLine(settings.statusLine), false);
    assert.equal(withClaudeStatusLine(settings), settings);
    assert.deepEqual(stripClaudeStatusLine(settings), { settings, changed: false });
  });

  it("prices a transcript at Fireworks rates, not Anthropic's", async () => {
    await withTempHome("statusline-cost", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // deepseek-v4-flash: $0.22 in / $0.66 out per Mtok (static spec).
      // 1M input + 1M output = $0.88.
      await writeFile(transcript, [
        assistantLine({
          id: "msg_1",
          model: "accounts/fireworks/models/deepseek-v4-flash",
          input: 1_000_000,
          output: 1_000_000,
        }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "deepseek-flash-latest[1m]" },
        transcript_path: transcript,
        context_window: { used_percentage: 12 },
      }, { home });

      const plain = stripAnsi(line);
      assert.match(plain, /\$0\.88/, plain);
      // Claude Code's own estimate for the same tokens would be far higher; the
      // point of the line is that it reports the Fireworks number.
      assert.doesNotMatch(plain, /\$4\.20|\$12\.00/, plain);
      // Context usage is Claude Code's own number, shown in its own UI — the
      // payload carries it, and this line deliberately does not repeat it.
      assert.doesNotMatch(plain, /ctx/, plain);
      assert.doesNotMatch(plain, /12%/, plain);
    });
  });

  it("shows the last call's generated-token rate", async () => {
    await withTempHome("statusline-tps", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        // First block: thinking, 0.5s of stream, finished at +0.5s.
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:00:00.500Z",
          thinkingDurationMs: 500,
          message: {
            id: "msg_1",
            model: "accounts/fireworks/models/deepseek-v4-flash",
            content: [{ type: "thinking", thinking: "plan" }],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        }),
        // Response ends at +2.5s with 1000 tokens: (2.5 - 0.5) + 0.5 = 2.5s.
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:00:02.500Z",
          message: {
            id: "msg_1",
            model: "accounts/fireworks/models/deepseek-v4-flash",
            content: [{ type: "text", text: "done" }],
            usage: { input_tokens: 10, output_tokens: 1_000 },
          },
        }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.tps, 400);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "deepseek-flash-latest[1m]" },
        transcript_path: transcript,
      }, { home }));
      assert.match(plain, /[█▓▒░]+ 400 TPS/, plain);
      // The rate is its own figure, not part of the cost.
      assert.match(plain, /\$[\d.e-]+ · [█▓▒░]+ 400 TPS/, plain);
    });
  });

  it("omits the rate when the first token time is not recorded", async () => {
    await withTempHome("statusline-tps-unmeasured", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        // No thinking block, so the transcript has no measured first-token
        // time. An end-to-end figure would not be a generated-token rate.
        assistantLine({
          id: "msg_1",
          model: "accounts/fireworks/models/deepseek-v4-flash",
          output: 1_000,
        }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.tps, null);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "deepseek-flash-latest[1m]" },
        transcript_path: transcript,
      }, { home }));
      assert.doesNotMatch(plain, /TPS/, plain);
      // A missing rate must not hide the cost the line can measure.
      assert.match(plain, /\$0\.0007/, plain);
    });
  });

  it("formats rates compactly and rejects unmeasured ones", () => {
    assert.equal(formatTokensPerSecond(1_234.5), "1.2k");
    assert.equal(formatTokensPerSecond(2_000), "2k");
    assert.equal(formatTokensPerSecond(1_500_000), "1.5M");
    assert.equal(formatTokensPerSecond(7.53), "7.5");
    assert.equal(formatTokensPerSecond(0), "");
    assert.equal(formatTokensPerSecond(Number.NaN), "");
    assert.equal(formatTokensPerSecond(null), "");
  });

  it("says the cost is unavailable rather than quoting a rate it does not have", async () => {
    await withTempHome("statusline-unpriced", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({
          id: "msg_1",
          model: "accounts/fireworks/models/some-unlisted-model",
          input: 1_000_000,
          output: 1_000_000,
        }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "some-unlisted-model" },
        transcript_path: transcript,
      }, { home }));

      assert.match(plain, /cost n\/a/, plain);
      // Neither a reference figure nor a free-looking $0.00.
      assert.doesNotMatch(plain, /\$/, plain);
    });
  });

  it("shows the priced part of a session total and marks the unpriced gap", async () => {
    await withTempHome("statusline-partly-unpriced", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "msg_1", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        assistantLine({ id: "msg_2", model: "accounts/fireworks/models/some-unlisted-model", output: 1_000_000 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter" },
        transcript_path: transcript,
      }, { home }));

      // $0.66 of known spend plus an unknown is not a $0.66 session, so the
      // total reads as the known part plus a visible gap — and the legend
      // reports the per-model cost it does know, and n/a for the one it doesn't.
      const [total, legend] = plain.split("\n");
      assert.match(total, /\$0\.6600 \+ n\/a/, plain);
      assert.doesNotMatch(total, /cost n\/a/, plain);
      assert.doesNotMatch(total, /~\$/, plain);
      assert.match(legend, /DeepSeek V4 Flash \$0\.66/, plain);
      assert.match(legend, /some-unlisted-model n\/a/, plain);

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 2);
      assert.equal(
        usage.models.reduce((sum, model) => sum + model.costShare, 0),
        1,
        "mixed priced/unpriced bar shares must use one denominator",
      );
      assert.deepEqual(
        usage.models.map((model) => model.costShare),
        [0.5, 0.5],
        "when spend share is unknowable, every segment uses call share",
      );
    });
  });

  it("renders exactly one total shape per priced/estimated state", () => {
    const plain = (usage) => stripAnsi(formatStatusLineTotal(usage));
    assert.equal(plain({ cost: 1.5, pricedCost: 1.5, pricedCalls: 2, estimated: false }), "$1.5000");
    assert.equal(plain({ cost: 1.5, pricedCost: 1.5, pricedCalls: 2, estimated: true }), "~$1.5000");
    assert.equal(plain({ cost: null, pricedCost: 1.5, pricedCalls: 1, estimated: false }), "$1.5000 + n/a");
    assert.equal(plain({ cost: null, pricedCost: 1.5, pricedCalls: 1, estimated: true }), "~$1.5000 + n/a");
    // A free priced call still counts as priced: $0 plus the gap, not n/a.
    assert.equal(plain({ cost: null, pricedCost: 0, pricedCalls: 1, estimated: false }), "$0 + n/a");
    assert.equal(plain({ cost: null, pricedCost: 0, pricedCalls: 0, estimated: false }), "cost n/a");
    // Usage from an older shape without the priced-part fields stays n/a.
    assert.equal(plain({ cost: null, estimated: false }), "cost n/a");
  });

  it("prices Google-served calls at the cached list rate as an estimate", async () => {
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
        },
      },
    });
    try {
      await withTempHome("statusline-google-estimate", async (home) => {
        const transcript = path.join(home, "session.jsonl");
        await writeFile(transcript, [
          assistantLine({ id: "m1", model: "example-google-model", input: 1_000_000, output: 100_000 }),
          assistantLine({ id: "m2", model: "vendor/example-google-model", cacheRead: 1_000_000 }),
          assistantLine({ id: "m3", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        ].join("\n"));

        const usage = await claudeStatusLineUsage(transcript, { home });
        // Both spellings are one legend row, named from the cached row.
        const google = usage.models.find((m) => m.label === "Example Google Model");
        assert.ok(google, usage.models.map((m) => m.label).join(", "));
        assert.equal(google.calls, 2);
        assert.ok(Math.abs(google.cost - 4.65) < 1e-12, String(google.cost));
        assert.equal(usage.estimated, true);

        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "firerouter" },
          transcript_path: transcript,
        }, { home }));
        const [total, legend] = plain.split("\n");
        // 4.65 at the Google list rate plus 0.66 at the Fireworks rate, as an estimate.
        assert.match(total, /~\$5\.3100/, plain);
        assert.doesNotMatch(total, /n\/a/, plain);
        assert.match(legend, /Example Google Model \$4\.6500/, plain);
      });
    } finally {
      clearListPriceCache();
    }
  });

  it("labels a Google model from its id when the cached label is not a string", () => {
    setListPriceCacheRates({
      google: { "example-google-model": { label: { toString: 1 }, input: 3, output: 15, source: "https://models.dev" } },
    });
    try {
      assert.equal(claudeStatusLineModelLabel("example-google-model"), "example-google-model");
    } finally {
      clearListPriceCache();
    }
  });

  it("heals a Google session once a refresh adds the Google rows", async () => {
    // A cache from before Google rows existed: only the other providers.
    setListPriceCacheRates({ anthropic: {}, openai: {} });
    try {
      await withTempHome("statusline-google-heal", async (home) => {
        const transcript = path.join(home, "session.jsonl");
        await writeFile(transcript, [
          assistantLine({ id: "m1", model: "example-google-model", input: 1_000_000 }),
        ].join("\n"));
        const readUsage = () => claudeStatusLineUsage(transcript, { home });
        const stale = await readUsage();
        assert.equal(stale.cost, null);
        assert.equal(stale.pricedCalls, 0);

        // Stand-in for the detached runner: the second poll sees its rows.
        let ticks = 0;
        const healed = await waitForPricedUsage({
          readUsage,
          reloadCaches: () => {
            ticks += 1;
            if (ticks === 2) {
              setListPriceCacheRates({
                google: {
                  "example-google-model": {
                    label: "Example Google Model", input: 3, output: 15, cacheRead: 0.15,
                    cacheWrite5m: 3, cacheWrite1h: 3, source: "https://models.dev",
                  },
                },
              });
            }
          },
          child: { exitCode: null },
          timeoutMs: 1000,
          intervalMs: 1,
        });
        assert.equal(healed.cost, 3);
        assert.equal(healed.estimated, true);
        assert.equal(stripAnsi(formatStatusLineTotal(healed)), "~$3.0000");
      });
    } finally {
      clearListPriceCache();
    }
  });

  it("heals from the cache file a refresh runner writes, through the default reload", async () => {
    await withTempHomeEnv("statusline-google-heal-disk", async (home) => {
      // Keep the fixture inside this spec's temp HOME even when the caller
      // exported its own NEXUS_CACHE_DIR.
      const prevCacheDir = process.env.NEXUS_CACHE_DIR;
      process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
      try {
        // In memory: a cache from before Google rows existed.
        setListPriceCacheRates({ anthropic: {}, openai: {} });
        const transcript = path.join(home, "session.jsonl");
        await writeFile(transcript, assistantLine({ id: "m1", model: "example-google-model", input: 1_000_000 }));
        const readUsage = () => claudeStatusLineUsage(transcript, { home });
        assert.equal((await readUsage()).cost, null);

        // What the detached runner leaves behind: the refreshed cache file.
        const file = scopedCacheFilePath("list-price-cache.json");
        ensureCacheParent(file);
        await writeFile(file, JSON.stringify({
          cachedAt: Date.now(),
          rates: {
            google: {
              "example-google-model": {
                label: "Example Google Model", input: 3, output: 15, cacheRead: 0.15,
                cacheWrite5m: 3, cacheWrite1h: 3, source: "https://models.dev",
              },
            },
          },
        }), { mode: 0o600 });
        const healed = await waitForPricedUsage({
          readUsage,
          child: { exitCode: 0 },
          timeoutMs: 1000,
          intervalMs: 1,
        });
        assert.equal(healed.cost, 3);
        assert.equal(stripAnsi(formatStatusLineTotal(healed)), "~$3.0000");
      } finally {
        deletePersistedListPriceCache();
        if (prevCacheDir === undefined) {
          delete process.env.NEXUS_CACHE_DIR;
        } else {
          process.env.NEXUS_CACHE_DIR = prevCacheDir;
        }
      }
    });
  });

  it("blends per-call rates when a session spans Fireworks and Anthropic models", async () => {
    await withTempHome("statusline-mixed", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        // $0.66 for 1M output at deepseek-v4-flash…
        assistantLine({ id: "msg_1", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        // …plus $25.00 for 1M output at Claude Opus 5 list price.
        assistantLine({ id: "msg_2", model: "claude-opus-5", output: 1_000_000 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home });

      const plain = stripAnsi(line);
      assert.match(plain, /\$25\.66/, plain);
      // The legend attributes spend per model, which is the whole point: an
      // even split of calls here is a wildly uneven split of the bill.
      assert.match(plain, /DeepSeek V4 Flash \$0\.66/, plain);
      assert.match(plain, /Claude Opus 5 \$25\.00/, plain);
    });
  });

  it("draws a textless share bar so the only percentages are labeled ones", async () => {
    await withTempHome("statusline-bar-mixed", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // 3 calls to GLM, 1 to Opus -> 75% / 25%.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m3", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m4", model: "claude-opus-5", input: 1, output: 1 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home });

      const plain = stripAnsi(line);
      const [bar, legend] = plain.split("\n");
      // The bar is width-only: no digits inside it, so its share cannot be
      // confused with the labeled cache percentages in the legend.
      assert.match(bar, /^[━ ]+ ·/, bar);
      const barSegments = bar.split(" · ")[0];
      assert.doesNotMatch(barSegments, /\d/, barSegments);
      // Share is therefore never printed as a number at all.
      assert.doesNotMatch(legend, /75%/, legend);
      assert.doesNotMatch(legend, /25%/, legend);
      // EVERY percentage that is printed carries its unit.
      const unlabeled = [...legend.matchAll(/\d+%(?! cache)/g)].map((m) => m[0]);
      assert.deepEqual(unlabeled, [], `unlabeled percentages: ${legend}`);
      assert.match(legend, /GLM 5\.2 \$/, legend);
      assert.match(legend, /Claude Opus 5 \$/, legend);
      // The slot alias is not shown when there's a transcript to break down.
      assert.doesNotMatch(plain, /FireRouter/, plain);
    });
  });

  it("attributes spend per model so a cheap majority reads apart from the bill", async () => {
    await withTempHome("statusline-cost-split", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // 3 cheap calls vs 1 expensive one: 75% of calls, but a sliver of cost.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        assistantLine({ id: "m3", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
        assistantLine({ id: "m4", model: "claude-opus-5", output: 1_000_000 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home });

      const plain = stripAnsi(line);
      // 3 of 4 calls went to the cheap model, yet it accounts for $1.98 against
      // Opus 5's $25.00.
      assert.match(plain, /DeepSeek V4 Flash \$1\.98/, plain);
      assert.match(plain, /Claude Opus 5 \$25\.00/, plain);
      assert.match(plain, /\$26\.98/, plain);

      const [bar, legend] = plain.split("\n");
      assert.match(bar, /^[━ ]+/, bar);
      // The bar draws SPEND, not calls: Opus 5 ran a quarter of the calls and
      // leads anyway, because it is 97% of the bill. Ordering follows suit, so
      // bar and legend agree.
      assert.ok(
        legend.indexOf("Claude Opus 5") < legend.indexOf("DeepSeek V4 Flash"),
        `legend must lead with the costliest model: ${legend}`,
      );
      const segments = bar.split(" · ")[0].split(" ");
      assert.ok(
        segments[0].length > segments[1].length,
        `costliest model needs the widest segment: ${JSON.stringify(segments)}`,
      );
    });
  });

  it("sizes bar segments by spend, not by how many calls each model took", async () => {
    await withTempHome("statusline-bar-is-cost", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // 9 cheap calls vs 1 expensive: 90% of the calls, ~3% of the money.
      const rows = [];
      for (let i = 0; i < 9; i += 1) {
        rows.push(assistantLine({
          id: `m${i}`,
          model: "accounts/fireworks/models/deepseek-v4-flash",
          output: 1_000_000,
        }));
      }
      rows.push(assistantLine({ id: "opus", model: "claude-opus-5", output: 3_000_000 }));
      await writeFile(transcript, rows.join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      const opus = usage.models.find((m) => m.label === "Claude Opus 5");
      const flash = usage.models.find((m) => m.label === "DeepSeek V4 Flash");
      // Calls say the flash model dominates; spend says the opposite.
      assert.ok(flash.share > opus.share, "flash should own most calls");
      assert.ok(opus.costShare > flash.costShare, "opus should own most spend");
      assert.ok(opus.costShare > 0.9, `opus cost share was ${opus.costShare}`);

      // The bar follows spend, so opus gets the wider segment.
      const bar = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      const [first, second] = bar.split(" · ")[0].split(" ");
      assert.ok(
        first.length > second.length,
        `spend-weighted bar expected, got ${JSON.stringify([first, second])}`,
      );
    });
  });

  it("draws a solid bar with no percentage for a single-model session", async () => {
    await withTempHome("statusline-bar-single", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home });

      const plain = stripAnsi(line);
      // One backend -> a solid bar with no embedded percentage: there is no
      // share to compare against.
      assert.match(plain, /^[━ ]+ ·/, plain);
      assert.doesNotMatch(plain, /\d%━/, plain);
      // The legend keeps the model's cache figure but drops the per-model cost,
      // which would only repeat the total already shown beside the bar.
      assert.match(plain, /GLM 5\.2 \d+%/, plain);
      assert.doesNotMatch(plain, /GLM 5\.2 <?\$/, plain);
    });
  });

  it("reports each model's cache-hit share the way the live meter does", async () => {
    await withTempHome("statusline-cache", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // deepseek: 900 cache-read + 100 fresh -> 90%. opus: 500/500 -> 50%.
      // Per-model, not session-wide: pooled they would read 70%, which would
      // describe neither model.
      await writeFile(transcript, [
        assistantLine({
          id: "msg_1",
          model: "accounts/fireworks/models/deepseek-v4-flash",
          input: 100,
          cacheRead: 900,
          output: 50,
        }),
        assistantLine({
          id: "msg_2",
          model: "claude-opus-5",
          input: 500,
          cacheRead: 500,
          output: 50,
        }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      const byLabel = new Map(usage.models.map((m) => [m.label, m.cachePct]));
      assert.equal(byLabel.get("DeepSeek V4 Flash"), "90%");
      assert.equal(byLabel.get("Claude Opus 5"), "50%");

      // Identical to the live meter's `cache%` column, from the same helpers.
      const { cachePct } = await import("../../../lib/harnesses/claude/usage/meter-layout.mjs");
      assert.equal(cachePct({ input: 100, cacheRead: 900, cacheWrite: 0 }), "90%");
      assert.equal(cachePct({ input: 500, cacheRead: 500, cacheWrite: 0 }), "50%");

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));
      // `e-` allowed: a cost below $0.0001 is quoted as an exponent.
      assert.match(plain, /DeepSeek V4 Flash \$[\d.e-]+ 90%/, plain);
      assert.match(plain, /Claude Opus 5 \$[\d.e-]+ 50%/, plain);
    });
  });

  it("does not price a transcript that exists but has no API calls yet", async () => {
    await withTempHome("statusline-fresh-transcript", async (home) => {
      // Claude Code opens the transcript with user/metadata lines before the
      // first call, so "the file exists" is not "there is something to bill".
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "summary", summary: "new session" }),
      ].join("\n"));

      assert.equal(await claudeStatusLineUsage(transcript, { home }), null);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));
      // A session that has not been billed must not read as a free one.
      assert.equal(plain, "Nexus Auto");
      assert.doesNotMatch(plain, /\$/, plain);
    });
  });

  it("expresses de-emphasis as a modifier so it survives a light theme", async () => {
    await withTempHome("statusline-theme-safe", async (home) => {
      // The suite runs under NO_COLOR, which would make every assertion here
      // vacuously true — so drive the real helper with color switched on.
      const helper = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../bin/claude-statusline.mjs",
      );
      const line = execFileSync(process.execPath, [helper], {
        input: JSON.stringify({
          model: { id: "firerouter[1m]" },
          transcript_path: path.join(home, "missing.jsonl"),
        }),
        env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "1", HOME: home },
        encoding: "utf8",
      });

      assert.match(line, /Auto/, line);
      // The logo sits beside the rows; it never adds one.
      assert.ok(line.trimEnd().split("\n").length <= 2, `status line grew past two rows: ${JSON.stringify(line)}`);
      assert.match(line, /[⠀-⣿]/u, "logo is drawn when color is on");
      // Secondary text must not pin an absolute color: the status line cannot
      // know the surface it lands on, and a fixed light grey validated for a
      // dark theme washes out on a light one. Faint + default foreground
      // de-emphasizes relative to whatever the user's theme provides.
      // The logo's dots are a mark in the brand gradient, not text: strip
      // them like the series marks.
      const seriesStripped = line
        .replace(/(?:\x1b\[38;[25];[\d;]+m[\u2800-\u28FF])+\x1b\[0m/gu, "")
        .replace(/\x1b\[38;2;\d+;\d+;\d+m[━ ]*\x1b\[0m/g, "");
      assert.doesNotMatch(seriesStripped, /\x1b\[38;2;/, `text pinned a truecolor: ${JSON.stringify(line)}`);
      assert.doesNotMatch(seriesStripped, /\x1b\[38;5;/, `text pinned a 256-color: ${JSON.stringify(line)}`);
      assert.match(line, /\x1b\[2m/, `expected faint for de-emphasis: ${JSON.stringify(line)}`);
    });
  });

  it("renders the slot alias alone when there is no transcript to break down", async () => {
    await withTempHome("statusline-no-transcript", async (home) => {
      const line = await renderClaudeStatusLine({
        model: { id: "glm-fast-latest[1m]" },
        // A brand-new session: Claude Code names a transcript before writing it.
        transcript_path: path.join(home, "does-not-exist.jsonl"),
      }, { home });

      const plain = stripAnsi(line);
      assert.equal(plain, "GLM 5.2 Fast (Latest)");
      // No transcript must not read as a free session.
      assert.doesNotMatch(plain, /\$/, plain);
    });
  });

  it("ignores a routing-preference header left by an earlier release", async () => {
    await withTempHome("statusline-retired-routing", async (home) => {
      await mkdir(path.join(home, ".claude"), { recursive: true });
      await writeFile(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_CUSTOM_HEADERS:
              "X-Fireworks-Api-Key: fw_test\nx-routing-preference: 1",
          },
        }),
      );
      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        // A brand-new session: Claude Code names a transcript before writing it.
        transcript_path: path.join(home, "does-not-exist.jsonl"),
      }, { home });
      assert.equal(stripAnsi(line), "Nexus Auto");
    });
  });

  it("names the Claude default slot rather than a Fireworks label", async () => {
    await withTempHome("statusline-native", async (home) => {
      const line = await renderClaudeStatusLine({
        model: { id: "claude-default", display_name: "Sonnet 5" },
      }, { home });
      assert.equal(stripAnsi(line), "Sonnet 5");
    });
  });

  it("labels a real Anthropic model id from the list-price table", async () => {
    await withTempHome("statusline-anthropic-id", async (home) => {
      const line = await renderClaudeStatusLine({
        model: { id: "claude-sonnet-5" },
      }, { home });
      assert.equal(stripAnsi(line), "Claude Sonnet 5");
    });
  });

  it("survives a malformed payload without throwing", async () => {
    // A temp home: the line reads the sign-in record under home, never the real one.
    await withTempHome("statusline-malformed", async (home) => {
      assert.equal(typeof await renderClaudeStatusLine({}, { home }), "string");
      assert.equal(typeof await renderClaudeStatusLine({ model: {} }, { home }), "string");
      assert.equal(
        typeof await renderClaudeStatusLine({ transcript_path: "/nope/nothing.jsonl" }, { home }),
        "string",
      );
    });
  });

  it("merges alias and full-path model ids into one legend row", async () => {
    await withTempHome("statusline-canonical-bucket", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p3", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "glm-5p3", output: 1_000_000 }),
        assistantLine({ id: "m3", model: "glm-latest", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 1, usage.models.map((m) => m.label).join(", "));
      assert.equal(usage.models[0].label, "GLM 5.3");
      assert.equal(usage.models[0].calls, 3);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));
      // One backend after merge: legend names the model without repeating the total.
      assert.match(plain, /GLM 5\.3/, plain);
      assert.doesNotMatch(plain, /glm-5p3|glm-latest/, plain);
    });
  });

  it("merges a dotted served-model id with its p-form slug", async () => {
    await withTempHome("statusline-dotted-merge", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // The duplicate-GLM report: one transcript, one model, two id spellings.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p3", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "GLM-5.3", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 1, usage.models.map((m) => m.label).join(", "));
      assert.equal(usage.models[0].label, "GLM 5.3");
      assert.equal(usage.models[0].calls, 2);
      // Both spellings price, so the session total is a real figure rather than
      // withheld over an id we could have recognised.
      assert.equal(usage.cost, 8.80);

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));
      assert.doesNotMatch(plain, /GLM-5\.3/, plain);
      assert.doesNotMatch(plain, /cost n\/a/, plain);
    });
  });

  it("merges the default Sonnet router with the model it resolves to", async () => {
    await withTempHome("statusline-default-slot", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // `glm-fast-latest` is the default Sonnet slot, so this is the shape most
      // sessions have: the slot alias and the resolved model both appear as
      // served ids across one session's calls.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "glm-fast-latest", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2-fast", output: 1_000_000 }),
        assistantLine({ id: "m3", model: "glm-5p2-fast", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 1, usage.models.map((m) => m.label).join(", "));
      assert.equal(usage.models[0].label, "GLM 5.2 Fast");
      assert.equal(usage.models[0].calls, 3);
      // 3M output at the fast tier's $6.60/Mtok.
      assert.equal(Number(usage.cost.toFixed(4)), 19.80);
    });
  });

  it("keeps the qualifier when dropping it would print one name twice", async () => {
    await withTempHome("statusline-label-collision", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // The global and US Flash routers are separate models on separate rates.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p3-flash", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p3-flash-us", output: 1_000_000 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));

      const legend = plain.split("\n")[1];
      // Two rows billing $0.50 and $0.75 must not both read "GLM 5.3 Flash".
      assert.match(legend, /GLM 5\.3 Flash \$0\.50/, legend);
      assert.match(legend, /GLM 5\.3 Flash \(US\) \$0\.75/, legend);
      const names = [...legend.matchAll(/GLM 5\.3 Flash(?: \(US\))?/g)].map((m) => m[0]);
      assert.equal(new Set(names).size, names.length, `ambiguous legend: ${legend}`);
    });
  });

  it("still drops the qualifier when nothing collides", async () => {
    await withTempHome("statusline-label-compact", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p3-flash-us", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "claude-opus-5", output: 1_000_000 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
      }, { home }));

      // Alone in the session, the US row needs no disambiguating suffix.
      assert.match(plain, /GLM 5\.3 Flash \$/, plain);
      assert.doesNotMatch(plain, /\(US\)/, plain);
    });
  });

  it("keeps distinct GLM tiers as separate legend rows", async () => {
    await withTempHome("statusline-glm-tiers", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p3", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p3-flash", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      assert.equal(usage.models.length, 2);
      const labels = usage.models.map((m) => m.label).sort();
      assert.deepEqual(labels, ["GLM 5.3", "GLM 5.3 Flash"]);
    });
  });

  it("attributes subagent spend so the per-model costs sum to the total", async () => {
    await withTempHome("statusline-subagent-reconcile", async (home) => {
      // Claude Code lays subagent logs out as <dir>/<sessionId>/subagents/agent-*.jsonl
      const sessionId = "11111111-2222-3333-4444-555555555555";
      const transcript = path.join(home, `${sessionId}.jsonl`);
      await writeFile(transcript, [
        assistantLine({ id: "p1", model: "accounts/fireworks/models/glm-5p2", output: 1_000_000 }),
      ].join("\n"));
      const subagentDir = path.join(home, sessionId, "subagents");
      await mkdir(subagentDir, { recursive: true });
      await writeFile(path.join(subagentDir, "agent-abc.jsonl"), [
        assistantLine({ id: "s1", model: "accounts/fireworks/models/deepseek-v4-flash", output: 1_000_000 }),
      ].join("\n"));

      const usage = await claudeStatusLineUsage(transcript, { home });
      // The headline total counts subagents, so the breakdown must too —
      // otherwise the legend silently orphans their spend.
      const summed = usage.models.reduce((total, m) => total + m.cost, 0);
      assert.ok(
        Math.abs(summed - usage.cost) < 1e-9,
        `per-model costs ${summed} must reconcile with total ${usage.cost}`,
      );
      // Both the parent's model and the subagent's model appear.
      const labels = usage.models.map((m) => m.label);
      assert.ok(labels.includes("GLM 5.2"), labels.join(", "));
      assert.ok(labels.includes("DeepSeek V4 Flash"), labels.join(", "));
      // "What is serving me now" stays the main thread's model.
      assert.match(usage.lastModel, /glm-5p2/);
    });
  });

  it("names the model that served the routed model on line 1 for auto and firerouter", async () => {
    await withTempHome("statusline-last-turn", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2", output: 1_000_000 }),
        assistantLine({ id: "m3", model: "claude-opus-5", input: 1, output: 1 }),
      ].join("\n"));

      for (const slotId of [
        "auto[1m]",
        "auto-instant[1m]",
        "firerouter[1m]",
        "firerouter/opus[1m]",
        "firerouter/kimi-k3/glm-5p2[1m]",
        "firerouter/auto[1m]",
      ]) {
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: slotId },
          transcript_path: transcript,
        }, { home }));
        const [line1, legend] = plain.split("\n");

        assert.match(line1, /⇉ Claude Opus 5/, `${slotId}: ${line1}`);
        assert.doesNotMatch(line1, /⇉ GLM/, `${slotId}: ${line1}`);
        assert.doesNotMatch(legend, /⇉/, `${slotId}: ${legend}`);
        assert.equal((plain.match(/⇉/g) ?? []).length, 1, `${slotId}: ${plain}`);
      }
    });
  });

  it("does not show routed model when the active model is a pinned static model", async () => {
    await withTempHome("statusline-last-turn-static-slot", async (home) => {
      const sessionId = "22222222-3333-4444-5555-666666666666";
      const transcript = path.join(home, `${sessionId}.jsonl`);
      await writeFile(transcript, [
        assistantLine({ id: "p1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
      ].join("\n"));
      const subagentDir = path.join(home, sessionId, "subagents");
      await mkdir(subagentDir, { recursive: true });
      await writeFile(path.join(subagentDir, "agent-abc.jsonl"), [
        assistantLine({ id: "s1", model: "accounts/fireworks/models/deepseek-v4-flash", input: 1, output: 1 }),
      ].join("\n"));

      for (const staticSlot of ["glm-latest[1m]", "firerouter/kimi-k3[1m]", "firerouter/glm-5p2"]) {
        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: staticSlot },
          transcript_path: transcript,
        }, { home }));
        assert.doesNotMatch(plain, /⇉/, `${staticSlot}: ${plain}`);
      }
    });
  });

  it("follows the latest turn when the router switches models mid-session", async () => {
    await withTempHome("statusline-last-turn-moves", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      const opusFirst = [
        JSON.stringify({ type: "user", message: { role: "user", content: "turn 1" } }),
        assistantLine({ id: "m1", model: "claude-opus-5", input: 1, output: 1 }),
        JSON.stringify({ type: "user", message: { role: "user", content: "turn 2" } }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
      ];
      await writeFile(transcript, opusFirst.join("\n"));
      const first = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.match(first, /⇉ GLM 5\.2/, first);

      // A new user prompt has been submitted (including one starting with `<`
      // such as HTML/XML), and no assistant response has arrived for turn 3
      // yet: do not claim turn 2's model for turn 3.
      const pendingTurn3 = [
        ...opusFirst,
        JSON.stringify({ type: "user", message: { role: "user", content: "<div>turn 3</div>" } }),
      ];
      await writeFile(transcript, pendingTurn3.join("\n"));
      const pending = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.doesNotMatch(pending, /⇉/, pending);

      // Harness metadata tags (`<system-reminder>`, `<local-command-stdout>`)
      // and `tool_result` continuations inside turn 2 are not new user turns,
      // so they keep the turn's routed model visible.
      await writeFile(transcript, [
        ...opusFirst,
        JSON.stringify({ type: "user", message: { role: "user", content: "<system-reminder>note</system-reminder>" } }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        }),
      ].join("\n"));
      const toolCont = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.match(toolCont, /⇉ GLM 5\.2/, toolCont);

      // Modern transcripts: harness-injected user records carry no
      // `promptSource` key value, so they are not new turns either, while a
      // stamped prompt (`promptSource: "typed"`) is one even when its text
      // starts with `<`.
      await writeFile(transcript, [
        ...opusFirst,
        JSON.stringify({ type: "user", promptSource: null, message: { role: "user", content: "<task-notification>done</task-notification>" } }),
        JSON.stringify({ type: "user", promptSource: null, message: { role: "user", content: "<local-command-stderr>err</local-command-stderr>" } }),
      ].join("\n"));
      const injected = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.match(injected, /⇉ GLM 5\.2/, injected);

      await writeFile(transcript, [
        ...opusFirst,
        JSON.stringify({ type: "user", promptSource: "typed", message: { role: "user", content: "<div>turn 3</div>" } }),
      ].join("\n"));
      const stamped = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.doesNotMatch(stamped, /⇉/, stamped);

      await writeFile(transcript, [
        ...pendingTurn3,
        assistantLine({ id: "m3", model: "claude-opus-5", input: 1, output: 1 }),
      ].join("\n"));
      const second = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.match(second, /⇉ Claude Opus 5/, second);
      assert.doesNotMatch(second, /⇉ GLM/, second);
    });
  });

  it("keeps the last-turn label on the main thread's model, not a subagent's", async () => {
    await withTempHome("statusline-last-turn-subagent", async (home) => {
      const sessionId = "11111111-2222-3333-4444-555555555555";
      const transcript = path.join(home, `${sessionId}.jsonl`);
      await writeFile(transcript, [
        assistantLine({ id: "p1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
      ].join("\n"));
      const subagentDir = path.join(home, sessionId, "subagents");
      await mkdir(subagentDir, { recursive: true });
      await writeFile(path.join(subagentDir, "agent-abc.jsonl"), [
        assistantLine({ id: "s1", model: "accounts/fireworks/models/deepseek-v4-flash", input: 1, output: 1 }),
      ].join("\n"));

      const line1 = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home })).split("\n")[0];
      assert.match(line1, /⇉ GLM 5\.2/, line1);
      assert.doesNotMatch(line1, /DeepSeek/, line1);
    });
  });

  it("does not label a single-model session, where the legend is already the answer", async () => {
    await withTempHome("statusline-last-turn-single", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      assert.doesNotMatch(plain, /⇉/, plain);
    });
  });

  it("stays quiet rather than naming a call whose model went unrecorded", async () => {
    await withTempHome("statusline-last-turn-placeholder", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      const priced = assistantLine({
        id: "m1",
        model: "accounts/fireworks/models/glm-5p2",
        output: 1_000_000,
      });
      for (const model of ["?", "", null, "   "]) {
        await writeFile(transcript, [
          priced,
          JSON.stringify({
            type: "assistant",
            message: { id: "m2", model, usage: { input_tokens: 1, output_tokens: 1 } },
          }),
        ].join("\n"));

        const plain = stripAnsi(await renderClaudeStatusLine({
          model: { id: "auto[1m]" },
          transcript_path: transcript,
        }, { home }));
        const [line1, legend] = plain.split("\n");
        assert.doesNotMatch(line1, /⇉|\?|unknown model/, `model ${JSON.stringify(model)}: ${line1}`);
        assert.match(legend, /GLM 5\.2/, legend);
      }
    });
  });

  it("names an unbilled routed model, skipping only synthetic rows", async () => {
    await withTempHome("statusline-last-turn-nonbillable", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      const billed = [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/deepseek-v4-flash", input: 1, output: 1 }),
      ];

      // Zero usage so far: not in the billed legend yet, but it is the model
      // this turn routed to, so line 1 names it from its own id.
      await writeFile(transcript, [
        ...billed,
        assistantLine({ id: "m3", model: "claude-opus-5", input: 0, output: 0 }),
      ].join("\n"));
      const unbilled = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [unbilledLine1, unbilledLegend] = unbilled.split("\n");
      assert.match(unbilledLine1, /⇉ Claude Opus 5/, unbilledLine1);
      assert.doesNotMatch(unbilledLegend, /Claude Opus 5/, unbilledLegend);

      // `<synthetic>` never reached the API: the parser drops it, so the
      // routed model stays the last real call.
      await writeFile(transcript, [
        ...billed,
        assistantLine({ id: "m4", model: "<synthetic>", input: 5, output: 5 }),
      ].join("\n"));
      const synthetic = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [syntheticLine1, syntheticLegend] = synthetic.split("\n");
      assert.match(syntheticLine1, /⇉ DeepSeek V4 Flash/, syntheticLine1);
      assert.doesNotMatch(syntheticLine1, /synthetic/, syntheticLine1);
      const named = syntheticLine1.match(/⇉ (.+)$/);
      assert.ok(syntheticLegend.includes(`━ ${named[1]} $`), `${syntheticLine1} vs ${syntheticLegend}`);
    });
  });

  it("names the last distinct call when one message id spans several records", async () => {
    await withTempHome("statusline-last-turn-dedup", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/deepseek-v4-flash", input: 1, output: 1 }),
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 900 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [line1, legend] = plain.split("\n");

      assert.match(line1, /⇉ DeepSeek V4 Flash/, line1);
      assert.match(legend, /GLM 5\.2/, legend);
      assert.match(legend, /DeepSeek V4 Flash/, legend);
    });
  });

  it("names the routed model exactly as the legend spells it, qualifier and all", async () => {
    await withTempHome("statusline-last-turn-compaction", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "claude-opus-5", output: 1_000_000 }),
        assistantLine({
          id: "m2",
          model: "accounts/fireworks/models/glm-5p3-flash-us",
          output: 1_000_000,
        }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [line1, legend] = plain.split("\n");

      const named = line1.match(/⇉ (.+)$/);
      assert.ok(named, `no routed-model name in: ${line1}`);
      assert.ok(legend.includes(`━ ${named[1]} $`), `${line1} vs ${legend}`);
      assert.doesNotMatch(line1, /\(US\)/, line1);
    });
  });

  it("keeps the qualifier on line 1 when the legend has to keep it", async () => {
    await withTempHome("statusline-last-turn-collision", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "claude-opus-5", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/glm-5p3-flash", output: 1_000_000 }),
        assistantLine({ id: "m3", model: "accounts/fireworks/models/glm-5p3-flash-us", output: 1_000_000 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [line1, legend] = plain.split("\n");

      assert.match(line1, /⇉ GLM 5\.3 Flash \(US\)/, line1);
      const named = line1.match(/⇉ (.+)$/);
      assert.ok(legend.includes(`━ ${named[1]} $`), `${line1} vs ${legend}`);
    });
  });

  it("names an aliased latest model as the legend row it merged into", async () => {
    await withTempHome("statusline-last-turn-alias", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", output: 1_000_000 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/kimi-k3", input: 1, output: 1 }),
        assistantLine({ id: "m3", model: "kimi-fast-latest", input: 1, output: 1 }),
      ].join("\n"));

      const plain = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home }));
      const [line1, legend] = plain.split("\n");
      assert.match(line1, /⇉ Kimi K3 Fast(?! \(Latest\))/, line1);
      assert.doesNotMatch(line1, /\(Latest\)/, line1);
      assert.match(legend, /Kimi K3 Fast/, legend);
    });
  });

  it("terminates every ANSI sequence so no parameters leak as text", async () => {
    await withTempHome("statusline-ansi-wellformed", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "claude-opus-5", input: 1, output: 1 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
        context_window: { used_percentage: 40 },
      }, { home });

      // An unterminated SGR (`\x1b[38;5;141` with no `m`) makes the terminal
      // treat the NEXT character as the CSI terminator: "GLM" loses its "G" to
      // a cursor-move, and a following "█" leaks the params as literal text.
      // Every escape here must therefore end in `m`.
      for (const esc of line.matchAll(/\x1b\[[0-9;]*./g)) {
        assert.ok(esc[0].endsWith("m"), `unterminated escape: ${JSON.stringify(esc[0])}`);
      }
      // And no bare SGR parameters may survive into the visible text.
      assert.doesNotMatch(stripAnsi(line), /\d+;\d+;\d+/, stripAnsi(line));
      // Model names keep their first character.
      assert.match(stripAnsi(line), /GLM 5\.2/, stripAnsi(line));
      assert.match(stripAnsi(line), /Claude Opus 5/, stripAnsi(line));
    });
  });

  it("never emits more than two lines", async () => {
    await withTempHome("statusline-two-lines", async (home) => {
      const transcript = path.join(home, "session.jsonl");
      // Four distinct backends — the bar/legend still fits in two lines.
      await writeFile(transcript, [
        assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1, output: 1 }),
        assistantLine({ id: "m2", model: "accounts/fireworks/models/deepseek-v4-flash", input: 1, output: 1 }),
        assistantLine({ id: "m3", model: "claude-opus-5", input: 1, output: 1 }),
        assistantLine({ id: "m4", model: "accounts/fireworks/models/kimi-k3", input: 1, output: 1 }),
      ].join("\n"));

      const line = await renderClaudeStatusLine({
        model: { id: "firerouter[1m]" },
        transcript_path: transcript,
        context_window: { used_percentage: 80 },
      }, { home });

      assert.equal(line.trimEnd().split("\n").length, 2, line);
    });
  });

  it("on installs the status line and off removes it", async () => {
    await withTempHome("statusline-roundtrip", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
        theme: "dark",
      }));

      const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" }), await runFireconnect(["claude", "on", "--non-interactive"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" }));
      assert.equal(on.code, 0, on.stderr);

      const enabled = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(isFireconnectStatusLine(enabled.statusLine), true);
      assert.equal(enabled.theme, "dark", "unrelated settings must survive");

      const off = await runFireconnect(["claude", "off"], { HOME: home });
      assert.equal(off.code, 0, off.stderr);

      const restored = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(Object.hasOwn(restored, "statusLine"), false);
      assert.equal(restored.theme, "dark");
    });
  });

  it("leaves a user's own status line in place across on and off", async () => {
    await withTempHome("statusline-user-owned", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
        statusLine: USER_STATUS_LINE,
      }));

      const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" }), await runFireconnect(["claude", "on", "--non-interactive"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" }));
      assert.equal(on.code, 0, on.stderr);
      assert.deepEqual(
        JSON.parse(await readFile(settingsPath, "utf8")).statusLine,
        USER_STATUS_LINE,
        "a custom status line is the user's, not ours to replace",
      );

      const off = await runFireconnect(["claude", "off"], { HOME: home });
      assert.equal(off.code, 0, off.stderr);
      assert.deepEqual(
        JSON.parse(await readFile(settingsPath, "utf8")).statusLine,
        USER_STATUS_LINE,
      );
    });
  });
});

describe("claude status line key expiry", () => {
  const HOUR = 3_600_000;
  const record = (home, expiresAt) => writeMintedKeyState(home, {
    keyId: "key-1", userName: "accounts/acct-test/users/dev", displayName: "nexus-test", apiKey: "fw_example_key_000000000000000000", expiresAt,
  });

  it("says nothing without a sign-in record, an expiry, or in a key's first six days", async () => {
    await withTempHome("statusline-key-none", async (home) => {
      const now = Date.parse("2027-01-01T00:00:00Z");
      assert.equal(await claudeStatusLineKeyExpiry(home, now), "");
      await record(home, "");
      assert.equal(await claudeStatusLineKeyExpiry(home, now), "");
      await record(home, new Date(now + 7 * 24 * HOUR).toISOString());
      assert.equal(await claudeStatusLineKeyExpiry(home, now), "");
      await record(home, new Date(now + 25 * HOUR).toISOString());
      assert.equal(await claudeStatusLineKeyExpiry(home, now), "");
      assert.equal(await claudeStatusLineKeyExpiry("", now), "");
    });
  });

  it("warns in the key's last day and after it expires, pointing at nexus login", async () => {
    await withTempHome("statusline-key-soon", async (home) => {
      const now = Date.parse("2027-01-01T00:00:00Z");
      await record(home, new Date(now + 5 * HOUR - 60_000).toISOString());
      assert.equal(stripAnsi(await claudeStatusLineKeyExpiry(home, now)), "⚠ key expires in 5h · run nexus login");
      await record(home, new Date(now + 30 * 60_000).toISOString());
      assert.equal(stripAnsi(await claudeStatusLineKeyExpiry(home, now)), "⚠ key expires in 30m · run nexus login");
      await record(home, new Date(now - HOUR).toISOString());
      assert.equal(stripAnsi(await claudeStatusLineKeyExpiry(home, now)), "⚠ key expired · run nexus login");
    });
  });

  it("says nothing for a record with no key fingerprint", async () => {
    await withTempHome("statusline-key-legacy", async (home) => {
      // Written without the key, as before fingerprints existed.
      await writeMintedKeyState(home, {
        keyId: "key-1", userName: "accounts/acct-test/users/dev", displayName: "nexus-test",
        expiresAt: new Date(Date.now() - HOUR).toISOString(),
      });
      assert.equal(await claudeStatusLineKeyExpiry(home), "");
    });
  });

  it("never throws on an unreadable record", async () => {
    await withTempHome("statusline-key-bad", async (home) => {
      await mkdir(path.dirname(mintedKeyStatePath(home)), { recursive: true });
      await writeFile(mintedKeyStatePath(home), "{not json");
      assert.equal(await claudeStatusLineKeyExpiry(home), "");
    });
  });

  it("leads the first row of the rendered line", async () => {
    await withTempHome("statusline-key-render", async (home) => {
      await record(home, new Date(Date.now() + 2 * HOUR).toISOString());
      const plain = stripAnsi(await renderClaudeStatusLine({ model: { id: "claude-sonnet-4-5" } }, { home }));
      assert.match(plain.split("\n")[0], /^(?:\S+ )?⚠ key expires in [23]h · run nexus login/, plain);
    });
  });
});

describe("claude status line credit visibility", () => {
  const KEY = "fw_example_statusline_key_0000000";
  const FP = creditKeyFingerprint(KEY);
  const seedMinted = (home) => writeMintedKeyState(home, {
    keyId: "key-1",
    userName: "accounts/example-account/users/example-user",
    displayName: "nexus-cli-test",
    apiKey: KEY,
  });

  const CLEAN_ENV = { NEXUS_TEST: "1" };
  const HEADER_ENV = { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}`, NEXUS_TEST: "1" };

  it("shows nothing under cap, on non-credit suspensions, org wallets, disabled overage, stale or missing caches", async () => {
    await withTempHome("statusline-credit-quiet", async (home) => {
      const now = Date.now();
      await seedMinted(home);
      const input = { model: { id: "auto[1m]" } };

      // Missing cache -> normal display
      assert.doesNotMatch(stripAnsi(await renderClaudeStatusLine(input, { home, env: HEADER_ENV })), /credits/i);

      const quietRecords = [
        // Under cap
        { fetchedAt: now, keyFingerprint: FP, status: "ok", monthlyUsedPercent: 80, sessionUsedPercent: 99.6, overageStatus: "OVERAGE_STATUS_ACTIVE", suspendState: "UNSUSPENDED", ownsWallet: true },
        // Non-credit suspension
        { fetchedAt: now, keyFingerprint: FP, status: "ok", monthlyUsedPercent: 100, sessionUsedPercent: 50, overageStatus: "OVERAGE_STATUS_ACTIVE", suspendState: "FAILED_PAYMENTS", ownsWallet: true },
        // Org wallet
        { fetchedAt: now, keyFingerprint: FP, status: "ok", monthlyUsedPercent: 100, sessionUsedPercent: 50, overageStatus: "OVERAGE_STATUS_ACTIVE", suspendState: "UNSUSPENDED", ownsWallet: false },
        // Disabled overage
        { fetchedAt: now, keyFingerprint: FP, status: "ok", monthlyUsedPercent: 100, sessionUsedPercent: 50, overageStatus: "OVERAGE_STATUS_DISABLED", suspendState: "UNSUSPENDED", ownsWallet: true },
        // Stale cache beyond 5m display bound
        { fetchedAt: now - CREDIT_STANDING_MAX_AGE_MS - 10_000, keyFingerprint: FP, status: "ok", monthlyUsedPercent: 100, sessionUsedPercent: 50, overageStatus: "OVERAGE_STATUS_ACTIVE", suspendState: "UNSUSPENDED", ownsWallet: true },
        // Different key fingerprint
        { fetchedAt: now, keyFingerprint: creditKeyFingerprint("fw_other_account_key"), status: "ok", monthlyUsedPercent: 100, sessionUsedPercent: 50, overageStatus: "OVERAGE_STATUS_ACTIVE", suspendState: "UNSUSPENDED", ownsWallet: true },
        // No active plan ("none")
        { fetchedAt: now, keyFingerprint: FP, status: "none" },
      ];

      for (const rec of quietRecords) {
        writeCreditStandingCache(home, rec);
        const plain = stripAnsi(await renderClaudeStatusLine(input, { home, env: HEADER_ENV }));
        assert.doesNotMatch(plain, /using credits|credits used up/i, JSON.stringify(rec));
      }
    });
  });

  it("renders 'using credits' when capped with ACTIVE + UNSUSPENDED + own wallet, staying within 2 lines", async () => {
    await withTempHome("statusline-credit-active", async (home) => {
      await seedMinted(home);
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1000, output: 500 }));
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 40,
        sessionUsedPercent: 100,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });

      const rendered = await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home, env: HEADER_ENV });
      const plain = stripAnsi(rendered);
      assert.equal(rendered.trimEnd().split("\n").length, 2, plain);
      assert.match(plain, /using credits/, plain);
      assert.doesNotMatch(plain, /credits used up/, plain);
      for (const esc of rendered.matchAll(/\x1b\[[0-9;]*./g)) {
        assert.ok(esc[0].endsWith("m"), `unterminated escape: ${JSON.stringify(esc[0])}`);
      }
    });
  });

  it("renders '⚠ credits used up' when capped with ACTIVE + CREDIT_DEPLETED + own wallet", async () => {
    await withTempHome("statusline-credit-depleted", async (home) => {
      await seedMinted(home);
      const transcript = path.join(home, "session.jsonl");
      await writeFile(transcript, assistantLine({ id: "m1", model: "accounts/fireworks/models/glm-5p2", input: 1000, output: 500 }));
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 50,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });

      const rendered = await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home, env: HEADER_ENV });
      const plain = stripAnsi(rendered);
      assert.equal(rendered.trimEnd().split("\n").length, 2, plain);
      assert.match(plain, /⚠ credits used up/, plain);

      // Without a Fireworks session key or Nexus apiKeyHelper, browser minted-key
      // cache must NOT appear on an unrelated / unconfigured Claude session.
      const unrelated = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: transcript,
      }, { home, env: CLEAN_ENV }));
      assert.doesNotMatch(unrelated, /credits used up|using credits/i, unrelated);
    });
  });

  it("prefers the active header key over a mismatched browser mint record", async () => {
    await withTempHome("statusline-credit-header-wins", async (home) => {
      const now = Date.now();
      const keyB = "fw_example_header_override_key_00";
      const fpB = creditKeyFingerprint(keyB);
      // Minted record holds key A while Claude's gateway header holds key B.
      await seedMinted(home);
      const headerEnv = { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${keyB}` };

      // Cache fingerprinted for key A must NOT display when header carries key B.
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });
      assert.equal(await claudeStatusLineCreditStanding(home, now, { env: { ...headerEnv, NEXUS_TEST: "1" } }), "");

      // Cache fingerprinted for key B MUST display.
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: fpB,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });
      assert.equal(
        stripAnsi(await claudeStatusLineCreditStanding(home, now, { env: { ...headerEnv, NEXUS_TEST: "1" } })),
        "⚠ credits used up",
      );

      // When ANTHROPIC_API_KEY carries stale Fireworks key A and ANTHROPIC_CUSTOM_HEADERS
      // carries X-Fireworks-Api-Key for key B, header key B's fingerprint must win.
      const conflictedEnv = {
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_AUTH_TOKEN: KEY,
        ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${keyB}`,
        NEXUS_TEST: "1",
      };
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      assert.equal(
        stripAnsi(await claudeStatusLineCreditStanding(home, now, { env: conflictedEnv })),
        "⚠ credits used up",
        "must validate against X-Fireworks-Api-Key (key B), not stale ANTHROPIC_API_KEY (key A)",
      );
    });
  });

  it("supports Nexus apiKeyHelper without a mint record and stays quiet for custom helpers or signed-out state", async () => {
    await withTempHome("statusline-credit-key-helper", async (home) => {
      const now = Date.now();
      const pastedKey = "fw_example_pasted_helper_key_0000";
      const pastedFp = creditKeyFingerprint(pastedKey);
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(path.join(home, ".nexus"), { recursive: true });

      // Signed-out / unconfigured session: fresh capped cache must NOT render and must NOT spawn,
      // even when a browser mint record exists on disk.
      await seedMinted(home);
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      let spawns = 0;
      const spawnFn = () => {
        spawns += 1;
        return { unref() {}, on() { return this; } };
      };
      assert.equal(await claudeStatusLineCreditStanding(home, now, { env: {}, spawnFn }), "");
      assert.equal(spawns, 0);

      // Arbitrary user-defined apiKeyHelper must NOT spawn stored-key refresh or show browser cache.
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "/usr/local/bin/my-vault-helper" }));
      await writeFile(path.join(home, ".nexus", "config.json"), JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }));
      assert.equal(await claudeStatusLineCreditStanding(home, now, { env: {}, spawnFn }), "");
      assert.equal(spawns, 0);

      // Nexus apiKeyHelper with a pasted key (no mint record): spawns refresher, then validates via stored fingerprint.
      await clearMintedKeyState(home);
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: pastedFp,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "nexus key export" }));
      assert.equal(await claudeStatusLineCreditStanding(home, now, { env: {}, spawnFn }), "");
      assert.equal(spawns, 1);

      // Once detached worker records stored-key fingerprint, cached standing renders.
      writeStoredKeyFingerprint(home, pastedFp);
      assert.equal(
        stripAnsi(await claudeStatusLineCreditStanding(home, now + 1_000, { env: {}, spawnFn })),
        "using credits",
      );
      assert.equal(spawns, 1);
    });
  });

  it("drops the bar before a narrow line can clip the unpriced gap", () => {
    const parts = {
      badge: null,
      keyExpiry: "",
      shortKeyExpiry: "",
      usage: ["━━━━━━━━━━━━━━━━", "$4.4000 + n/a"],
      legend: ["━ GLM 5.2 $4.4000 · ━ some-unlisted-model n/a"],
    };
    const [wide] = fitClaudeStatusLineRows({ ...parts, width: 100, barDroppable: true }).map(stripAnsi);
    assert.equal(wide, "━━━━━━━━━━━━━━━━ · $4.4000 + n/a");
    const [narrow] = fitClaudeStatusLineRows({ ...parts, width: 28, barDroppable: true }).map(stripAnsi);
    assert.equal(narrow, "$4.4000 + n/a");
    // A slot label (no bar to drop) is never removed.
    const [label] = fitClaudeStatusLineRows({ ...parts, width: 28 }).map(stripAnsi);
    assert.match(label, /^━{16}/);
  });

  it("never shows a partial total without its gap marker, badge or not", () => {
    const parts = {
      keyExpiry: "",
      shortKeyExpiry: "",
      usage: ["━━━━━━━━━━━━━━━━", "~$3.0000 + n/a", "▓▓▓░░ 450 TPS"],
      legend: ["━ Example Google Model $3.0000 · ━ some-unlisted-model n/a"],
      barDroppable: true,
      totalFallback: "cost n/a",
    };
    const badge = { share: "100%", left: "5h 00m" };
    // With the Ultra-fast badge at 48 columns the full figure fits only without it.
    const [withBadge] = fitClaudeStatusLineRows({ ...parts, badge, width: 48 }).map(stripAnsi);
    assert.doesNotMatch(withBadge.slice(0, 48), /\$3\.0000(?! \+ n\/a)/, withBadge);
    // Whatever the width, the visible part of row 1 never shows the dollars alone.
    for (const b of [null, badge]) {
      for (let width = 8; width <= 100; width += 1) {
        const [row] = fitClaudeStatusLineRows({ ...parts, badge: b, width }).map(stripAnsi);
        const visible = [...row].slice(0, width).join("");
        if (visible.includes("$")) {
          assert.match(visible, /\$3\.0000 \+ n\/a/, `width ${width}, badge ${Boolean(b)}: ${visible}`);
        }
      }
    }
    const [wide] = fitClaudeStatusLineRows({ ...parts, badge, width: 100 }).map(stripAnsi);
    assert.match(wide, /~\$3\.0000 \+ n\/a/, wide);
  });

  it("moves the credit indicator to row 2 on narrow terminals so it is not truncated", () => {
    const credit = formatStatusLineCreditIndicator({ standing: "depleted", limit: "monthly", label: "credits used up" });
    const parts = {
      badge: null,
      keyExpiry: "",
      shortKeyExpiry: "",
      creditStanding: credit,
      usage: ["━━━━━━━━━━━━━━━━", "$0.12", "▓▓▓░░ 450 TPS"],
      legend: ["━ GLM 5.2 40% cache"],
    };
    const [wide1, wide2] = fitClaudeStatusLineRows({ ...parts, width: 100 }).map(stripAnsi);
    assert.match(wide1, /⚠ credits used up$/);
    assert.equal(wide2, "━ GLM 5.2 40% cache");

    const [narrow1, narrow2] = fitClaudeStatusLineRows({ ...parts, width: 45 }).map(stripAnsi);
    assert.doesNotMatch(narrow1, /credits used up/);
    assert.match(narrow2, /^⚠ credits used up · ━ GLM 5\.2 40% cache$/);
  });

  it("triggers detached background refresh only when stale and eligible, never blocking render", async () => {
    await withTempHome("statusline-credit-refresh-trigger", async (home) => {
      const now = Date.now();
      await seedMinted(home);
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "nexus key export" }));
      let spawns = 0;
      const spawnFn = () => {
        spawns += 1;
        return { unref() {}, on() { return this; } };
      };

      // Stale/missing cache with NEXUS_TEST unset -> spawns detached refresh once.
      const first = await claudeStatusLineCreditStanding(home, now, { env: {}, spawnFn });
      assert.equal(first, "");
      assert.equal(spawns, 1);

      // Immediate second turn hits lock cooldown -> no second spawn.
      await claudeStatusLineCreditStanding(home, now + 1_000, { env: {}, spawnFn });
      assert.equal(spawns, 1);

      // Fresh cache skips spawn altogether and returns indicator immediately.
      writeCreditStandingCache(home, {
        fetchedAt: now,
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 20,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      const text = stripAnsi(await claudeStatusLineCreditStanding(home, now + 10_000, { env: {}, spawnFn }));
      assert.equal(text, "using credits");
      assert.equal(spawns, 1);
    });
  });

  it("clears cached credit standing on `claude on` and `claude off`", async () => {
    await withTempHome("statusline-credit-clear-on-off", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ env: {} }));
      const headerEnv = { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}`, NEXUS_TEST: "1" };
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "UNSUSPENDED",
        ownsWallet: true,
      });
      assert.match(stripAnsi(await renderClaudeStatusLine({ model: { id: "auto" } }, { home, env: headerEnv })), /using credits/);

      await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" });
      const on = await runFireconnect(["claude", "on", "--non-interactive"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(on.code, 0, on.stderr);
      assert.equal(readCreditStandingCache(home, { keyFingerprint: FP }), null);
      assert.doesNotMatch(stripAnsi(await renderClaudeStatusLine({ model: { id: "auto" } }, { home, env: headerEnv })), /using credits/);

      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: FP,
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });
      const off = await runFireconnect(["claude", "off"], { HOME: home });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(readCreditStandingCache(home, { keyFingerprint: FP }), null);
      assert.doesNotMatch(stripAnsi(await renderClaudeStatusLine({ model: { id: "auto" } }, { home, env: headerEnv })), /credits used up/);
    });
  });

  it("auto-blinds status line when server masks transcript model to auto or nexus/auto without needing local blind state", async () => {
    await withTempHome("statusline-server-masked-blind", async (home) => {
      const maskedTranscript = path.join(home, "masked.jsonl");
      await writeFile(maskedTranscript, [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:00:00.500Z",
          thinkingDurationMs: 500,
          message: {
            id: "msg_blind_1",
            model: "auto",
            content: [{ type: "thinking", thinking: "plan" }],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:00:02.500Z",
          message: {
            id: "msg_blind_1",
            model: "auto",
            content: [{ type: "text", text: "done" }],
            usage: { input_tokens: 10, output_tokens: 1_000 },
          },
        }),
      ].join("\n"));

      const blindLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: maskedTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(blindLine, "Nexus (blind)");
      assert.doesNotMatch(blindLine, /\$|TPS|━|cost/);

      // `nexus/auto` server mask also blinds cleanly.
      const nexusAutoTranscript = path.join(home, "nexus-auto.jsonl");
      await writeFile(nexusAutoTranscript, assistantLine({
        id: "msg_blind_nexus_auto",
        model: "nexus/auto",
        input: 100,
        output: 50,
      }));
      const nexusAutoLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: nexusAutoTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(nexusAutoLine, "Nexus (blind)");

      // First masked response with zero tokens still renders blind.
      const zeroTokenMasked = path.join(home, "zero-token-masked.jsonl");
      await writeFile(zeroTokenMasked, JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.500Z",
        message: {
          id: "msg_blind_zero",
          model: "auto",
          content: [{ type: "text", text: "" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }));
      const zeroTokenLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: zeroTokenMasked,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(zeroTokenLine, "Nexus (blind)");

      // Credit-standing warnings stay visible alongside Nexus (blind).
      const KEY = "fw_blind_credit_key_00000000000000";
      writeCreditStandingCache(home, {
        fetchedAt: Date.now(),
        keyFingerprint: creditKeyFingerprint(KEY),
        status: "ok",
        monthlyUsedPercent: 100,
        sessionUsedPercent: 0,
        overageStatus: "OVERAGE_STATUS_ACTIVE",
        suspendState: "CREDIT_DEPLETED",
        ownsWallet: true,
      });
      const blindWithCredit = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: maskedTranscript,
      }, {
        home,
        env: {
          ...CLEAN_ENV,
          NEXUS_TEST: "1",
          ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}`,
        },
      }));
      assert.match(blindWithCredit, /Nexus \(blind\)/);
      assert.match(blindWithCredit, /credits used up/);
      assert.doesNotMatch(blindWithCredit, /\$|TPS|━|cost/);

      // Retired `auto-instant` and unmasked concrete served models do NOT falsely blind.
      const retiredTranscript = path.join(home, "auto-instant.jsonl");
      await writeFile(retiredTranscript, assistantLine({
        id: "msg_retired_1",
        model: "auto-instant",
        input: 1000,
        output: 500,
      }));
      const retiredLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: retiredTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.doesNotMatch(retiredLine, /Nexus \(blind\)/);

      const unmaskedTranscript = path.join(home, "unmasked.jsonl");
      await writeFile(unmaskedTranscript, assistantLine({
        id: "msg_open_1",
        model: "accounts/fireworks/models/glm-5p2",
        input: 1000,
        output: 500,
      }));
      const normalLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: unmaskedTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.doesNotMatch(normalLine, /Nexus \(blind\)/);
      assert.match(normalLine, /GLM 5\.2|glm-5p2/i);

      // `firerouter` server mask also blinds cleanly.
      const firerouterTranscript = path.join(home, "firerouter-masked.jsonl");
      await writeFile(firerouterTranscript, assistantLine({
        id: "msg_blind_fr",
        model: "firerouter",
        input: 100,
        output: 50,
      }));
      const firerouterLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: firerouterTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(firerouterLine, "Nexus (blind)");

      // Mixed concrete -> masked session stays blind while waiting on a new user prompt.
      const mixedThenPrompt = path.join(home, "mixed-then-prompt.jsonl");
      await writeFile(mixedThenPrompt, [
        assistantLine({ id: "msg_old_concrete", model: "accounts/fireworks/models/glm-5p2", input: 100, output: 50 }),
        assistantLine({ id: "msg_now_masked", model: "auto", input: 100, output: 50 }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-01T00:01:00.000Z",
          message: { role: "user", content: "next turn" },
        }),
      ].join("\n"));
      const mixedPromptLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: mixedThenPrompt,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(mixedPromptLine, "Nexus (blind)");
      assert.doesNotMatch(mixedPromptLine, /GLM|glm|\$|TPS|━/);

      // A trailing zero-usage concrete response unblinds on the next user prompt
      // (does not fall back to the earlier billed `auto` row).
      const unblindedAfterZero = path.join(home, "unblinded-after-zero.jsonl");
      await writeFile(unblindedAfterZero, [
        assistantLine({ id: "msg_old_glm", model: "accounts/fireworks/models/glm-5p2", input: 100, output: 50 }),
        assistantLine({ id: "msg_mid_auto", model: "auto", input: 100, output: 50 }),
        assistantLine({ id: "msg_zero_concrete", model: "accounts/fireworks/models/glm-5p2", input: 0, output: 0 }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-01T00:02:00.000Z",
          message: { role: "user", content: "next turn" },
        }),
      ].join("\n"));
      const unblindedZeroLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: unblindedAfterZero,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.doesNotMatch(unblindedZeroLine, /Nexus \(blind\)/);
      assert.match(unblindedZeroLine, /GLM 5\.2|glm-5p2/i);

      // A zero-usage masked response followed by a user prompt stays blind.
      const zeroAutoThenPrompt = path.join(home, "zero-auto-then-prompt.jsonl");
      await writeFile(zeroAutoThenPrompt, [
        assistantLine({ id: "msg_zero_auto_only", model: "auto", input: 0, output: 0 }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-01T00:02:00.000Z",
          message: { role: "user", content: "next turn" },
        }),
      ].join("\n"));
      const zeroAutoPromptLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: zeroAutoThenPrompt,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(zeroAutoPromptLine, "Nexus (blind)");

      // Masked `auto` history followed by a zero-usage assistant record with no `model`
      // falls back to `usage.models.every(isMaskedResponseModel)` and stays blind.
      const modelLessTailTranscript = path.join(home, "model-less-tail.jsonl");
      await writeFile(modelLessTailTranscript, [
        assistantLine({ id: "msg_masked_before_modelless", model: "auto", input: 100, output: 50 }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:03:00.000Z",
          message: {
            id: "msg_no_model_zero",
            content: [{ type: "text", text: "" }],
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      ].join("\n"));
      const modelLessTailLine = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: modelLessTailTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1" } }));
      assert.equal(modelLessTailLine, "Nexus (blind)");
      assert.doesNotMatch(modelLessTailLine, /\$|TPS|━|cost/);
    });
  });

  it("forces Nexus (blind) via NEXUS_BLIND=1 even when server returns unmasked models or before first turn", async () => {
    await withTempHome("statusline-env-blind", async (home) => {
      const unmaskedTranscript = path.join(home, "unmasked.jsonl");
      await writeFile(unmaskedTranscript, assistantLine({
        id: "msg_open_env",
        model: "claude-opus-5",
        input: 1_000,
        output: 500,
      }));

      for (const value of ["1", "true", "YES"]) {
        const line = stripAnsi(await renderClaudeStatusLine({
          model: { id: "auto[1m]" },
          transcript_path: unmaskedTranscript,
        }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1", NEXUS_BLIND: value } }));
        assert.equal(line, "Nexus (blind)");
        assert.doesNotMatch(line, /Opus|\$|TPS|━|cost/i);
      }

      // Works before any transcript exists (turn 0).
      const preTurn = stripAnsi(await renderClaudeStatusLine({
        model: { id: "claude-opus-5" },
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1", NEXUS_BLIND: "1" } }));
      assert.equal(preTurn, "Nexus (blind)");

      // Unset / 0 keeps normal unmasked rendering.
      const normal = stripAnsi(await renderClaudeStatusLine({
        model: { id: "auto[1m]" },
        transcript_path: unmaskedTranscript,
      }, { home, env: { ...CLEAN_ENV, NEXUS_TEST: "1", NEXUS_BLIND: "0" } }));
      assert.doesNotMatch(normal, /Nexus \(blind\)/);
      assert.match(normal, /Opus/i);
    });
  });
});
