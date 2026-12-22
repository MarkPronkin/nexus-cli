import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  addCodexSelectedModel,
  buildCodexAutoCatalogEntry,
  buildCodexCatalog,
  buildCodexCatalogFromSnapshot,
  buildCodexCatalogEntry,
  buildCodexCatalogEntryForRouter,
  buildCodexFirerouterCatalogEntry,
  buildCodexOpenaiCatalogEntry,
  CODEX_AUTO_COMPACT_FRACTION,
  CODEX_AUTO_MODEL_SLUG,
  CODEX_CONSTANT_FIELDS,
  CODEX_MINIMAX_UNSUPPORTED_NOTE,
  CODEX_WINDOWS_FIELDS,
  codexAutoCompactTokenLimit,
  codexConstantFields,
  codexCatalogContainsModel,
  codexModelExclusionReason,
  codexModelRef,
  codexModelSlug,
  filterPickerCatalogForCodex,
  isLegacyCodexAutoSlug,
  MODEL_OVERRIDES,
  refreshCodexCatalogRows,
  isStaleCodexAutoLabel,
  isStaleCodexAutoLadder,
  withCodexAutoRows,
  withCodexConstantFields,
} from "../../../lib/harnesses/codex/catalog.mjs";
import {
  MODEL_REASONING,
  REASONING_DESCRIPTIONS,
} from "../../../lib/fireworks/reasoning.mjs";
import {
  autoCatalogEntry,
  buildServerlessCatalogSnapshot,
  inputModalitiesFromModel,
  prettyModelName,
} from "../../../lib/fireworks/models.mjs";
import { setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { NEXUS_AUTO_MODEL_ID } from "../../../lib/fireworks/model-id.mjs";
import { CURSOR_AUTO_MODEL_ID } from "../../../lib/harnesses/cursor/core.mjs";
import { mockServerlessModel, withTempHomeEnv } from "../../helpers.mjs";
import { loadCodexCatalogBundle } from "../../../lib/harnesses/codex/core.mjs";

/** Run fn with process.platform reporting platform, restoring it afterwards. */
function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

function mockModel(overrides = {}) {
  return mockServerlessModel({
    name: "accounts/fireworks/models/glm-5p2",
    displayName: "GLM 5.2",
    description: "GLM 5.2 is a great model.",
    contextLength: 1048576,
    supportsImageInput: false,
    supportsTools: true,
    kind: "CHAT_COMPLETION_MODEL",
    baseModelDetails: { modelType: "glm_moe_dsa" },
    ...overrides,
  });
}

describe("codex-catalog buildCodexCatalogEntry", () => {
  it("maps fields correctly from a mock API model", () => {
    const entry = buildCodexCatalogEntry(mockModel());
    assert.equal(entry.slug, "glm-5p2");
    assert.equal(entry.display_name, "GLM 5.2");
    assert.equal(entry.context_window, 1048576);
    assert.equal(entry.max_context_window, 1048576);
    assert.equal(entry.auto_compact_token_limit, 838860);
    assert.deepEqual(entry.input_modalities, ["text"]);
    assert.equal(entry.supports_parallel_tool_calls, true);
    assert.equal(entry.reasoning_summary_format, "experimental");
    assert.equal(entry.web_search_tool_type, "text");
    assert.equal(entry.supports_image_detail_original, false);
    assert.equal(entry.description, "GLM 5.2 is a great model.");
    assert.equal(entry.auto_review_model_override, "glm-5p2");
    for (const [key, value] of Object.entries(CODEX_CONSTANT_FIELDS)) {
      assert.deepEqual(entry[key], value, `expected CODEX_CONSTANT_FIELDS.${key}`);
    }
  });

  it("pins guardian auto-review to the servable slug (not codex-auto-review)", () => {
    // Codex defaults the reviewer to the OpenAI-only `codex-auto-review`
    // model, which 404s on the Fireworks gateway and fail-closed denies the
    // action. Every catalog row must carry an override to its own slug.
    const base = mockModel();
    assert.equal(buildCodexCatalogEntry(base).auto_review_model_override, "glm-5p2");
    const router = buildCodexCatalogEntryForRouter(
      "accounts/fireworks/routers/glm-latest",
      base,
      "GLM Latest",
    );
    assert.equal(router.slug, "glm-latest");
    assert.equal(router.auto_review_model_override, "glm-latest");
    assert.equal(buildCodexAutoCatalogEntry("auto").auto_review_model_override, "nexus/auto");
    assert.equal(
      buildCodexAutoCatalogEntry("auto-instant").auto_review_model_override,
      "auto-instant",
    );
    assert.equal(buildCodexFirerouterCatalogEntry().auto_review_model_override, "firerouter");
    assert.equal(
      buildCodexFirerouterCatalogEntry("firerouter/x").auto_review_model_override,
      "firerouter/x",
    );
  });

  it("turns tool search on for every row, Claude routes included", () => {
    const base = mockModel();
    const rows = [
      buildCodexCatalogEntry(base),
      buildCodexCatalogEntryForRouter("accounts/fireworks/routers/glm-latest", base, "GLM Latest"),
      buildCodexFirerouterCatalogEntry(),
      buildCodexFirerouterCatalogEntry("firerouter/astra"),
      buildCodexFirerouterCatalogEntry("firerouter/opus"),
      buildCodexAutoCatalogEntry("auto"),
      buildCodexAutoCatalogEntry("auto-instant"),
      buildCodexOpenaiCatalogEntry("gpt-9-sol", {}, null),
    ];
    assert.ok(rows.every((row) => row.supports_search_tool === true), rows.map((row) => row.slug).join(","));
  });

  function generatedPatchRows() {
    const base = mockModel({ name: "accounts/fireworks/models/example-model" });
    return [
      buildCodexCatalogEntry(base),
      buildCodexCatalogEntryForRouter("accounts/fireworks/routers/example-router", base, "Example Router"),
      buildCodexFirerouterCatalogEntry(),
      buildCodexFirerouterCatalogEntry("firerouter/example"),
      buildCodexAutoCatalogEntry("auto"),
      buildCodexOpenaiCatalogEntry("gpt-example", {}, null),
    ];
  }

  const earlierPatchRows = () => [
    { slug: "auto", base_instructions: "" },
    { slug: "example-model", apply_patch_tool_type: null },
    { slug: "firerouter/example", apply_patch_tool_type: "function" },
    { slug: "gpt-example", base_instructions: "Stock instructions", apply_patch_tool_type: null },
    { slug: "gpt-other", base_instructions: "Stock instructions", apply_patch_tool_type: "freeform" },
  ];

  it("enables native patches for generated model rows on Windows only", () => {
    withPlatform("win32", () => {
      for (const row of generatedPatchRows()) {
        assert.equal(row.apply_patch_tool_type, "freeform", row.slug);
      }
    });
    for (const platform of ["darwin", "linux"]) {
      withPlatform(platform, () => {
        for (const row of generatedPatchRows()) {
          assert.equal(Object.hasOwn(row, "apply_patch_tool_type"), false, `${platform} ${row.slug}`);
        }
      });
    }
  });

  it("codexConstantFields adds the Windows fields only on win32", () => {
    assert.deepEqual(codexConstantFields("win32"), { ...CODEX_CONSTANT_FIELDS, ...CODEX_WINDOWS_FIELDS });
    assert.equal(codexConstantFields("darwin"), CODEX_CONSTANT_FIELDS);
    assert.equal(codexConstantFields("linux"), CODEX_CONSTANT_FIELDS);
  });

  it("on Windows, upgrades missing or stale patch capabilities without changing stock rows", () => {
    withPlatform("win32", () => {
      const rows = earlierPatchRows();
      const restamped = withCodexConstantFields(rows, null);
      assert.deepEqual(restamped.map((row) => row.apply_patch_tool_type), ["freeform", "freeform", "freeform", null, "freeform"]);
      assert.deepEqual(withCodexConstantFields(restamped, null), restamped);
      assert.equal(rows[0].apply_patch_tool_type, undefined);
      assert.equal(rows[1].apply_patch_tool_type, null);
      assert.deepEqual(withCodexConstantFields([], null), []);
      assert.deepEqual(withCodexConstantFields([null, "invalid"], null), [null, "invalid"]);
    });
  });

  it("off Windows, leaves every row's patch capability as it was", () => {
    for (const platform of ["darwin", "linux"]) {
      withPlatform(platform, () => {
        const rows = earlierPatchRows();
        const restamped = withCodexConstantFields(rows, null);
        assert.deepEqual(
          restamped.map((row) => row.apply_patch_tool_type),
          rows.map((row) => row.apply_patch_tool_type),
          platform,
        );
        assert.equal(Object.hasOwn(restamped[0], "apply_patch_tool_type"), false, platform);
      });
    }
  });

  it("keeps stock Codex patch capabilities when importing native rows", () => {
    for (const capability of [null, "freeform"]) {
      const native = { slug: "gpt-example", base_instructions: "Stock instructions", apply_patch_tool_type: capability };
      assert.equal(buildCodexOpenaiCatalogEntry("gpt-example", {}, [native]).apply_patch_tool_type, capability);
    }
  });

  it("names the auto mix nexus/auto, which the ChatGPT app doesn't take for its own Auto", () => {
    assert.equal(CODEX_AUTO_MODEL_SLUG, "nexus/auto");
    assert.equal(CODEX_AUTO_MODEL_SLUG, NEXUS_AUTO_MODEL_ID, "Codex sends the shared id");
    assert.equal(CURSOR_AUTO_MODEL_ID, NEXUS_AUTO_MODEL_ID, "Cursor sends the same id");
    const row = buildCodexAutoCatalogEntry("auto");
    assert.equal(row.slug, "nexus/auto");
    assert.equal(row.display_name, "Nexus Auto");
    assert.equal(row.default_reasoning_level, undefined, "Nexus sets no default effort");
    assert.equal(codexModelSlug("auto"), "nexus/auto");
    assert.equal(codexModelSlug("glm-latest"), "glm-latest");
    assert.equal(codexModelRef("nexus/auto"), "auto");
    assert.equal(codexModelRef("auto"), "auto");
    assert.equal(codexModelRef("glm-latest"), "glm-latest");
    assert.equal(isLegacyCodexAutoSlug("auto"), true);
    assert.equal(isLegacyCodexAutoSlug("nexus/auto"), false);
    assert.equal(isLegacyCodexAutoSlug(undefined), false);
    // Either spelling counts as the auto mix being in the picker.
    assert.equal(codexCatalogContainsModel({ models: [row] }, "auto"), true);
    assert.equal(codexCatalogContainsModel({ models: [{ slug: "auto" }] }, "auto"), true);
  });

  it("renames an earlier release's bare auto row in place and drops a duplicate", () => {
    const legacy = { slug: "auto", display_name: "Nexus Auto", auto_review_model_override: "auto", priority: 99 };
    const [renamed] = withCodexAutoRows([legacy]);
    assert.equal(renamed.slug, "nexus/auto");
    assert.equal(renamed.auto_review_model_override, "nexus/auto");
    assert.deepEqual(Object.keys(renamed).slice(0, 4), Object.keys(legacy), "key order is kept");

    const glm = { slug: "glm-latest" };
    const both = withCodexAutoRows([legacy, glm, buildCodexAutoCatalogEntry("auto")]);
    assert.deepEqual(both.map((row) => row.slug), ["nexus/auto", "glm-latest"]);
  });

  it("offers auto low through max, and keeps the standard ladder elsewhere", () => {
    const efforts = (row) => row.supported_reasoning_levels.map((level) => level.effort);
    assert.deepEqual(efforts(buildCodexAutoCatalogEntry("auto")), ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(efforts(buildCodexAutoCatalogEntry("auto-instant")), ["low", "medium", "high"]);
    assert.deepEqual(efforts(buildCodexFirerouterCatalogEntry()), ["low", "medium", "high"]);

    const old = { slug: "auto", display_name: "Nexus Auto", supported_reasoning_levels: [{ effort: "low" }], priority: 1 };
    assert.equal(isStaleCodexAutoLadder(old), true);
    assert.equal(isStaleCodexAutoLabel(old), false);
    const [restamped] = withCodexAutoRows([old]);
    assert.deepEqual(efforts(restamped), ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(Object.keys(restamped), Object.keys(old));
    assert.equal(isStaleCodexAutoLadder(restamped), false);
  });

  it("re-stamps tool search onto old rows without reordering keys", () => {
    const rows = [
      { slug: "glm-5p2", supports_search_tool: false, priority: 1 },
      { slug: "firerouter/x", supports_search_tool: false, priority: 1 },
      { slug: "firerouter/opus", supports_search_tool: true, priority: 1 },
      { slug: "auto", supports_search_tool: false, priority: 1 },
      { slug: "gpt-9-sol", supports_search_tool: true, priority: 1 },
      { slug: "gpt-9-sol", supports_search_tool: true, priority: 1, base_instructions: "stock" },
    ];
    const restamped = withCodexConstantFields(rows, null);
    assert.deepEqual(restamped.map((row) => row.supports_search_tool), [true, true, true, true, true, true]);
    for (const row of restamped) {
      assert.deepEqual(Object.keys(row).slice(0, 3), ["slug", "supports_search_tool", "priority"]);
    }
    assert.deepEqual(withCodexConstantFields(restamped, null), restamped);
  });

  it("compacts at 80% of the window so the compaction RPC fits under the gateway limit", () => {
    assert.equal(CODEX_AUTO_COMPACT_FRACTION, 0.8);
    assert.equal(codexAutoCompactTokenLimit(1048576), 838860);
    assert.equal(codexAutoCompactTokenLimit(1048575), 838860);
    assert.equal(codexAutoCompactTokenLimit(262144), 209715);
    assert.equal(codexAutoCompactTokenLimit(0), null);
    assert.equal(codexAutoCompactTokenLimit(Number.NaN), null);
  });

  it("applies MODEL_OVERRIDES for qwen3p7-plus", () => {
    const model = mockModel({
      name: "accounts/fireworks/models/qwen3p7-plus",
      displayName: "Qwen3.7 Plus",
      contextLength: 0,
      supportsImageInput: false,
    });
    const entry = buildCodexCatalogEntry(model);
    assert.equal(entry.context_window, MODEL_OVERRIDES["accounts/fireworks/models/qwen3p7-plus"].contextLength);
    assert.equal(entry.context_window, 262144);
    assert.equal(entry.max_context_window, 262144);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
  });

  for (const [modelName, efforts, summaryFormat] of [
    ["accounts/fireworks/models/glm-5p3", ["low", "medium", "high", "max"], "experimental"],
    ["accounts/fireworks/models/glm-5p3-fast", ["low", "medium", "high", "max"], "experimental"],
    ["accounts/fireworks/models/glm-5p3-flash", ["low", "medium", "high", "max"], "experimental"],
    ["accounts/fireworks/models/minimax-m2p7", ["low", "medium", "high"], "experimental"],
  ]) {
    it(`uses correct reasoning config for ${modelName.split("/").pop()}`, () => {
      const entry = buildCodexCatalogEntry(mockModel({ name: modelName }));
      assert.equal(entry.default_reasoning_level, undefined);
      assert.deepEqual(entry.supported_reasoning_levels.map((level) => level.effort), efforts);
      assert.equal(entry.reasoning_summary_format, summaryFormat);
    });
  }

  it("builds input_modalities with image when supportsImageInput is true", () => {
    const entry = buildCodexCatalogEntry(mockModel({ supportsImageInput: true }));
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.web_search_tool_type, "text_and_image");
    assert.equal(entry.supports_image_detail_original, true);
  });

  it("reads image support from the inputModalities array when no boolean is present", () => {
    // Raw API rows carry modalities only as an array (no supportsImageInput).
    const entry = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/deepseek-v4p1-flash",
      displayName: "DeepSeek V4.1 Flash",
      inputModalities: ["text", "image"],
    }));
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.web_search_tool_type, "text_and_image");
    assert.equal(entry.supports_image_detail_original, true);
  });

  it("reads image support from the snake_case input_modalities array", () => {
    const entry = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/deepseek-v4p1-flash",
      display_name: "DeepSeek V4.1 Flash",
      input_modalities: ["text", "image"],
    }));
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.supports_image_detail_original, true);
  });

  it("stays text-only for an array without image and no boolean", () => {
    const entry = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/deepseek-v4-flash-0731",
      inputModalities: ["text"],
    }));
    assert.deepEqual(entry.input_modalities, ["text"]);
    assert.equal(entry.supports_image_detail_original, false);
  });

  it("keeps explicit boolean precedence over a contradicting array", () => {
    const boolWins = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/glm-5p2",
      supportsImageInput: false,
      inputModalities: ["text", "image"],
    }));
    assert.deepEqual(boolWins.input_modalities, ["text"]);
  });

  it("falls through zero context lengths to the next source", () => {
    const entry = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/glm-5p2",
      contextLength: 0,
      context_length: 1048576,
    }));
    assert.equal(entry.context_window, 1048576);
  });

  it("falls back to the 1M default when every context source is zero or missing", () => {
    const entry = buildCodexCatalogEntry(mockServerlessModel({
      name: "accounts/fireworks/models/zero-ctx",
      contextLength: 0,
      context_length: 0,
    }));
    assert.equal(entry.context_window, 1_000_000);
  });

  it("inherits the max ladder via the live router base-model mapping", () => {
    setServerlessCatalogSnapshot({
      entries: [],
      pricingById: new Map(),
      inputModalitiesById: new Map(),
      routerBaseModelById: new Map([
        ["accounts/fireworks/routers/glm-5p3-fast", "accounts/fireworks/models/glm-5p3"],
        ["accounts/fireworks/routers/glm-5p3-flash-us", "accounts/fireworks/models/glm-5p3-flash"],
      ]),
      contextLengthById: new Map(),
      supportsToolsById: new Map(),
    });
    try {
      for (const name of [
        "accounts/fireworks/routers/glm-5p3-fast",
        "accounts/fireworks/routers/glm-5p3-flash-us",
      ]) {
        const entry = buildCodexCatalogEntry(mockModel({ name }));
        assert.equal(entry.default_reasoning_level, undefined, name);
        assert.deepEqual(
          entry.supported_reasoning_levels.map((level) => level.effort),
          ["low", "medium", "high", "max"],
          name,
        );
      }
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  });

  it("advertises max on GLM 5.3 routers via their base model", () => {
    const base = mockModel({ name: "accounts/fireworks/models/glm-5p3", contextLength: 1048576 });
    for (const routerId of [
      "accounts/fireworks/routers/glm-latest",
      "accounts/fireworks/routers/glm-fast-latest",
      "accounts/fireworks/routers/glm-5p3-fast",
    ]) {
      const entry = buildCodexCatalogEntryForRouter(routerId, base, "GLM Router");
      assert.deepEqual(
        entry.supported_reasoning_levels.map((level) => level.effort),
        ["low", "medium", "high", "max"],
        routerId,
      );
    }
  });

  it("sets no default effort on firerouter* and auto* rows (harness default applies)", () => {
    for (const entry of [
      buildCodexFirerouterCatalogEntry(),
      buildCodexFirerouterCatalogEntry("firerouter/x"),
      buildCodexFirerouterCatalogEntry("firerouter/x/y"),
      buildCodexAutoCatalogEntry("auto"),
      buildCodexAutoCatalogEntry("auto-instant"),
    ]) {
      assert.equal(entry.default_reasoning_level, undefined, entry.slug);
      assert.ok(
        entry.supported_reasoning_levels.some((level) => level.effort === "medium"),
        `${entry.slug} ladder must still offer medium`,
      );
    }
  });

  it("uses default reasoning config for an unknown model", () => {
    const entry = buildCodexCatalogEntry(mockModel({ name: "accounts/fireworks/models/unknown-model" }));
    assert.equal(entry.default_reasoning_level, undefined);
    assert.deepEqual(entry.supported_reasoning_levels.map((level) => level.effort), ["low", "medium", "high"]);
    assert.equal(entry.reasoning_summary_format, "experimental");
  });

  it("falls back from a versioned slug to the unversioned base reasoning config", () => {
    // Live catalog returns versioned slugs; the reasoning table is keyed by
    // the unversioned base (e.g. a dated GLM 5.3 slug resolves to glm-5p3).
    const entry = buildCodexCatalogEntry(mockModel({ name: "accounts/fireworks/models/glm-5p3-0901" }));
    assert.equal(entry.default_reasoning_level, undefined);
    assert.deepEqual(entry.supported_reasoning_levels.map((level) => level.effort), ["low", "medium", "high", "max"]);
  });

  it("uses the kimi-k3 reasoning config for the current Kimi generation", () => {
    const entry = buildCodexCatalogEntry(mockModel({ name: "accounts/fireworks/models/kimi-k3" }));
    assert.equal(entry.default_reasoning_level, undefined);
    assert.deepEqual(entry.supported_reasoning_levels.map((level) => level.effort), ["low", "medium", "high"]);
  });

  it("offers a multi-tier effort ladder for every catalog model", () => {
    // The app only renders a selectable Effort row when a model advertises more
    // than one tier — a single-tier model looks frozen at its default.
    for (const [name, config] of Object.entries(MODEL_REASONING)) {
      assert.ok(config.levels.length > 1, `${name} must expose more than one effort tier`);
    }
  });
});

describe("codex-catalog buildCodexCatalogEntryForRouter", () => {
  it("overrides slug and display_name while inheriting base metadata", () => {
    const base = mockModel({ name: "accounts/fireworks/models/glm-5p2", contextLength: 1048576 });
    const entry = buildCodexCatalogEntryForRouter(
      "accounts/fireworks/routers/glm-latest",
      base,
      "GLM Latest",
    );
    assert.equal(entry.slug, "glm-latest");
    assert.equal(entry.display_name, "GLM Latest");
    assert.equal(entry.context_window, 1048576);
    assert.equal(entry.max_context_window, 1048576);
    assert.equal(entry.auto_compact_token_limit, 838860);
  });
});

describe("codex-catalog buildCodexCatalog", () => {

  it("dynamically adds firerouter* entries with shared FireRouter metadata", () => {
    const base = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot([]), []);
    const models = addCodexSelectedModel(base.models, base, "firerouter/x");
    const entry = models.find((model) => model.slug === "firerouter/x");
    assert.ok(entry);
    assert.equal(entry.context_window, 1_048_575);
    assert.equal(entry.auto_compact_token_limit, 838860);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.supports_parallel_tool_calls, true);
    assert.equal(
      entry.description,
      "Smart routing: automatically picks the best model for the task.",
    );
    assert.equal(codexCatalogContainsModel({ models }, "firerouter/x"), true);
    assert.equal(
      addCodexSelectedModel(models, base, "firerouter/x"),
      models,
      "idempotent when already present",
    );
  });

  it("dynamically adds an auto entry so Codex can resolve its context", () => {
    const base = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot([]), []);
    const models = addCodexSelectedModel(base.models, base, "auto");
    const entry = models.find((model) => model.slug === "nexus/auto");
    assert.ok(entry);
    assert.equal(entry.display_name, "Nexus Auto");
    assert.equal(entry.context_window, 1_048_575);
    assert.equal(entry.auto_compact_token_limit, 838860);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.supports_parallel_tool_calls, true);
    assert.equal(codexCatalogContainsModel({ models }, "auto"), true);
    assert.equal(
      addCodexSelectedModel(models, base, "auto"),
      models,
      "idempotent when already present",
    );
  });

  it("dynamically adds an auto-* entry so Codex can resolve its context", () => {
    const base = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot([]), []);
    const models = addCodexSelectedModel(base.models, base, "auto-instant");
    const entry = models.find((model) => model.slug === "auto-instant");
    assert.ok(entry);
    assert.equal(entry.display_name, "Nexus Auto Instant");
    assert.equal(entry.context_window, 1_048_575);
    assert.equal(entry.auto_compact_token_limit, 838860);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(codexCatalogContainsModel({ models }, "auto-instant"), true);
  });

  it("builds the synthesized auto catalog entry from the registerable set", () => {
    // loadCodexCatalogBundle prepends the auto mix to the registerable entries;
    // the snapshot builder must turn that entry into a full auto row (the
    // default `on` registers auto without an explicit --model).
    const snapshot = buildServerlessCatalogSnapshot([mockModel()]);
    const entries = [...snapshot.entries, autoCatalogEntry()];
    const catalog = buildCodexCatalogFromSnapshot({ ...snapshot, entries }, [mockModel()]);
    const entry = catalog.models.find((model) => model.slug === "nexus/auto");
    assert.ok(entry, "auto is missing from the Codex catalog");
    assert.equal(entry.display_name, "Nexus Auto");
    assert.equal(entry.context_window, 1_048_575);
    assert.equal(entry.auto_compact_token_limit, 838860);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.equal(entry.supports_parallel_tool_calls, true);
    assert.equal(codexCatalogContainsModel(catalog, "auto"), true);
  });

  it("loadCodexCatalogBundle includes an explicitly selected non-coding model enabled on the account", () => withTempHomeEnv("codex-noncoding-", async () => {
    const previousFetch = globalThis.fetch;
    const rows = [
      mockServerlessModel({
        id: "accounts/fireworks/models/example-coding-model",
        use_cases: ["coding"],
      }),
      mockServerlessModel({
        id: "accounts/fireworks/models/example-general-model",
        use_cases: ["chat"],
        context_length: 131_072,
        supports_tools: true,
      }),
    ];
    globalThis.fetch = async (url) => {
      if (String(url).includes("/v1/serverless/models")) {
        return { ok: true, json: async () => ({ object: "list", data: rows }) };
      }
      return { ok: true, json: async () => ({ tier: "PRO" }) };
    };
    setServerlessCatalogSnapshot(null);
    try {
      const loaded = await loadCodexCatalogBundle("fw_test_key", { modelId: "example-general-model" });
      assert.ok(loaded.codexCatalog.models.some((model) => codexModelRef(model.slug) === "example-general-model"));
      assert.ok(loaded.pickerCatalog.some((entry) => entry.shortId === "example-general-model"));
    } finally {
      globalThis.fetch = previousFetch;
      setServerlessCatalogSnapshot(null);
    }
  }));

  it("loadCodexCatalogBundle flags a selected non-coding model without tool calling", () => withTempHomeEnv("codex-noncoding-tools-", async () => {
    const previousFetch = globalThis.fetch;
    const rows = [
      mockServerlessModel({
        id: "accounts/fireworks/models/example-coding-model",
        use_cases: ["coding"],
      }),
      mockServerlessModel({
        id: "accounts/fireworks/models/example-general-model",
        use_cases: ["chat"],
        context_length: 131_072,
        supports_tools: false,
      }),
    ];
    globalThis.fetch = async (url) => {
      if (String(url).includes("/v1/serverless/models")) {
        return { ok: true, json: async () => ({ object: "list", data: rows }) };
      }
      return { ok: true, json: async () => ({ tier: "PRO" }) };
    };
    setServerlessCatalogSnapshot(null);
    try {
      const loaded = await loadCodexCatalogBundle("fw_test_key", { modelId: "example-general-model" });
      assert.equal(loaded.selectedWithoutTools, true);
      const coding = await loadCodexCatalogBundle("fw_test_key", { modelId: "example-coding-model" });
      assert.equal(coding.selectedWithoutTools, false);
    } finally {
      globalThis.fetch = previousFetch;
      setServerlessCatalogSnapshot(null);
    }
  }));

  it("loadCodexCatalogBundle asks the gateway again before missing a model a fresh cache lacks", () => withTempHomeEnv("codex-noncoding-refetch-", async () => {
    const previousFetch = globalThis.fetch;
    const coding = mockServerlessModel({
      id: "accounts/fireworks/models/example-coding-model",
      use_cases: ["coding"],
    });
    const general = mockServerlessModel({
      id: "accounts/fireworks/models/gpt-example-general",
      use_cases: ["chat"],
      context_length: 131_072,
      supports_tools: true,
    });
    let rows = [coding];
    let fetches = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("/v1/serverless/models")) {
        fetches += 1;
        return { ok: true, json: async () => ({ object: "list", data: rows }) };
      }
      return { ok: true, json: async () => ({ tier: "PRO" }) };
    };
    setServerlessCatalogSnapshot(null);
    try {
      await loadCodexCatalogBundle("fw_test_key", { modelId: "example-coding-model" });
      rows = [coding, general];
      fetches = 0;
      const loaded = await loadCodexCatalogBundle("fw_test_key", { modelId: "gpt-example-general" });
      assert.equal(fetches, 1);
      assert.ok(loaded.codexCatalog.models.some((model) => codexModelRef(model.slug) === "gpt-example-general"));
      assert.equal(loaded.selectedWithoutTools, false);
    } finally {
      globalThis.fetch = previousFetch;
      setServerlessCatalogSnapshot(null);
    }
  }));

  it("leaves the catalog alone for an ordinary off-catalog model", () => {
    const base = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot([]), []);
    assert.equal(addCodexSelectedModel(base.models, base, "not-a-real-model"), base.models);
  });

  it("sets a usable auto-compact limit on every catalog row", () => {
    const catalog = buildCodexCatalog([
      mockModel(),
      mockModel({
        name: "accounts/fireworks/models/qwen3p7-plus",
        contextLength: 0,
        supportsImageInput: false,
      }),
    ]);
    assert.ok(catalog.models.length > 0);
    for (const entry of catalog.models) {
      assert.ok(entry.auto_compact_token_limit > 0, `${entry.slug} must auto-compact`);
      assert.ok(
        entry.auto_compact_token_limit < entry.context_window,
        `${entry.slug} must compact before hitting the limit`,
      );
    }
  });

  it("synthesizes a served concrete router collapsed out of the picker list", () => {
    const rows = [
      mockModel({
        name: "accounts/fireworks/models/glm-5p3",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/glm-5p3-fast",
      }),
    ];
    const catalog = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot(rows), rows);
    const models = addCodexSelectedModel([], catalog, "glm-5p3-fast");
    const entry = models.find((model) => model.slug === "glm-5p3-fast");
    assert.ok(entry);
    assert.equal(entry.context_window, 1048576);
  });

  it("resolves alias routers from snapshot maps when the base row is pruned", () => {
    // Offline/stale-cache builds have no rawModels to borrow base metadata
    // from, and preferLatestAliases prunes base models whose family has a
    // -latest alias — the maps still carry the base metadata, so the alias
    // router must resolve from them instead of being dropped.
    const rows = [
      mockModel({
        name: "accounts/fireworks/models/alpha-base",
        displayName: "Alpha Base",
        aliases: ["accounts/fireworks/routers/alpha-latest"],
      }),
    ];
    const snapshot = buildServerlessCatalogSnapshot(rows);
    const pruned = {
      ...snapshot,
      entries: snapshot.entries.filter((entry) => entry.id !== "accounts/fireworks/models/alpha-base"),
    };
    const catalog = buildCodexCatalogFromSnapshot(pruned, []);
    const entry = catalog.models.find((model) => model.slug === "alpha-latest");
    assert.ok(entry, "alias router dropped from stale catalog");
    assert.ok(entry.context_window > 0);
  });

  it("does not add a catalog row for MiniMax", () => {
    const base = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot([]), []);
    assert.equal(addCodexSelectedModel(base.models, base, "minimax-m3"), base.models);
  });

  it("keeps a superseded generation the snapshot still serves", () => {
    const catalog = buildCodexCatalog([
      mockModel({ name: "accounts/fireworks/models/glm-5p2" }),
      mockModel({ name: "accounts/fireworks/models/kimi-k2p5" }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("kimi-k2p5"));
    assert.ok(slugs.includes("glm-5p2"));
  });

  it("filters out minimax models and minimax-latest router", () => {
    const catalog = buildCodexCatalog([
      mockModel({ name: "accounts/fireworks/models/glm-5p2" }),
      mockModel({ name: "accounts/fireworks/models/minimax-m2p5" }),
      mockModel({ name: "accounts/fireworks/models/minimax-m2p7" }),
      mockModel({
        name: "accounts/fireworks/models/minimax-m3",
        displayName: "MiniMax M3",
      }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("glm-5p2"));
    assert.ok(!slugs.includes("minimax-m2p5"));
    assert.ok(!slugs.includes("minimax-m2p7"));
    assert.ok(!slugs.includes("minimax-m3"));
    assert.ok(!slugs.includes("minimax-latest"));
  });

  it("documents why MiniMax is excluded from Codex", () => {
    assert.equal(codexModelExclusionReason("minimax-m3"), CODEX_MINIMAX_UNSUPPORTED_NOTE);
    assert.equal(codexModelExclusionReason("accounts/fireworks/routers/minimax-latest"), CODEX_MINIMAX_UNSUPPORTED_NOTE);
    assert.equal(codexModelExclusionReason("glm-5p2"), "");
  });

  it("filters out embedding, flux, and no-tools models", () => {
    const catalog = buildCodexCatalog([
      mockModel({ name: "accounts/fireworks/models/glm-5p2" }),
      mockModel({ name: "accounts/fireworks/models/embedding-x", kind: "EMBEDDING_MODEL" }),
      mockModel({ name: "accounts/fireworks/models/flux-x", kind: "FLUMINA_BASE_MODEL" }),
      mockModel({ name: "accounts/fireworks/models/no-tools", supportsTools: false }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("glm-5p2"));
    assert.ok(!slugs.includes("embedding-x"));
    assert.ok(!slugs.includes("flux-x"));
    assert.ok(!slugs.includes("no-tools"));
  });

  it("keeps unknown-window models with the 1M default instead of filtering them", () => {
    const catalog = buildCodexCatalog([
      mockModel({ name: "accounts/fireworks/models/zero-ctx", contextLength: 0, context_length: 0 }),
    ]);
    const entry = catalog.models.find((row) => row.slug === "zero-ctx");
    assert.ok(entry, "unknown-window row must be kept");
    assert.equal(entry.context_window, 1_000_000);
  });

  it("defaults missing tool support to true instead of filtering the row", () => {
    const row = mockServerlessModel({ name: "accounts/fireworks/models/new-model" });
    delete row.supportsTools;
    delete row.supports_tools;
    const catalog = buildCodexCatalog([row]);
    const entry = catalog.models.find((item) => item.slug === "new-model");
    assert.ok(entry, "row without a tools signal must be kept");
    assert.equal(entry.supports_parallel_tool_calls, true);
  });

  it("reads snake_case API fields from flat serverless rows", () => {
    const catalog = buildCodexCatalog([
      mockServerlessModel({
        id: "accounts/fireworks/models/kimi-k2p7-code",
        display_name: "Kimi K2.7 Code",
        aliases: ["accounts/fireworks/routers/kimi-latest"],
        supports_tools: true,
        input_modalities: ["text", "image"],
      }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("kimi-k2p7-code"));
    assert.ok(slugs.includes("kimi-latest"));
    const base = catalog.models.find((entry) => entry.slug === "kimi-k2p7-code");
    const latest = catalog.models.find((entry) => entry.slug === "kimi-latest");
    assert.equal(base.context_window, 1_048_576);
    assert.equal(latest.context_window, 1_048_576);
    assert.equal(base.auto_compact_token_limit, 838860);
    assert.equal(latest.auto_compact_token_limit, 838860);
    assert.equal(base.supports_parallel_tool_calls, true);
    assert.equal(latest.supports_parallel_tool_calls, true);
  });

  it("labels a standalone flat row with its display name, not its resource path", () => {
    const named = mockServerlessModel({
      id: "accounts/fireworks/models/example-model",
      display_name: "Example Model",
    });
    const unnamed = mockServerlessModel({ id: "accounts/fireworks/models/example-two" });
    delete unnamed.display_name;
    const rows = [named, unnamed];
    const catalog = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot(rows), rows);
    const label = (slug) => catalog.models.find((entry) => entry.slug === slug)?.display_name;
    assert.equal(label("example-model"), "Example Model");
    assert.equal(label("example-two"), prettyModelName("example-two"));
  });

  it("marks alias rows vision-capable from the API inputModalities array", () => {
    // Regression: a boolean-only read rendered every -latest alias text-only
    // while the matrix attached images (deepseek-flash-latest refused view_image).
    const rows = [
      mockServerlessModel({
        name: "accounts/fireworks/models/deepseek-v4p1-flash",
        display_name: "DeepSeek V4.1 Flash",
        input_modalities: ["text", "image"],
        aliases: ["accounts/fireworks/routers/deepseek-flash-latest"],
      }),
    ];
    const catalog = buildCodexCatalogFromSnapshot(buildServerlessCatalogSnapshot(rows), rows);
    const latest = catalog.models.find((entry) => entry.slug === "deepseek-flash-latest");
    assert.ok(latest, "alias row must exist");
    assert.deepEqual(latest.input_modalities, ["text", "image"]);
    assert.equal(latest.supports_image_detail_original, true);
    assert.equal(latest.web_search_tool_type, "text_and_image");
  });

  it("agrees with the snapshot modality mapping for every row shape", () => {
    // Guard: entry and snapshot must read vision the same way, or the matrix
    // attaches images Codex refuses. Real rows carry array or boolean, never both.
    const legacyImage = mockServerlessModel({ supportsImageInput: true });
    delete legacyImage.input_modalities;
    const legacyText = mockServerlessModel({ supportsImageInput: false });
    delete legacyText.input_modalities;
    for (const row of [
      mockServerlessModel({ name: "accounts/fireworks/models/deepseek-v4p1-flash", inputModalities: ["text", "image"] }),
      mockServerlessModel({ name: "accounts/fireworks/models/deepseek-v4p1-flash", input_modalities: ["text", "image"] }),
      mockServerlessModel({ name: "accounts/fireworks/models/deepseek-v4-flash-0731", inputModalities: ["text"] }),
      { ...legacyImage, name: "accounts/fireworks/models/glm-5p2" },
      { ...legacyText, name: "accounts/fireworks/models/glm-5p2" },
    ]) {
      const expected = inputModalitiesFromModel(row).includes("image");
      const entry = buildCodexCatalogEntry(row);
      assert.deepEqual(
        entry.input_modalities,
        expected ? ["text", "image"] : ["text"],
        JSON.stringify(row),
      );
    }
  });

  it("includes router entries from usage_identifier when base models are present", () => {
    const catalog = buildCodexCatalog([
      mockModel({
        name: "accounts/fireworks/models/glm-5p2",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/glm-5p2-fast",
      }),
      mockModel({
        name: "accounts/fireworks/models/kimi-k2p7-code",
        displayName: "Kimi K2.7 Code",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/kimi-k2p7-code-fast",
        aliases: ["accounts/fireworks/routers/kimi-fast-latest"],
      }),
    ]);
    const routerSlugs = catalog.models.map((entry) => entry.slug);
    assert.ok(routerSlugs.includes("glm-5p2-fast"));
    assert.ok(routerSlugs.includes("kimi-fast-latest"));
    const glmFast = catalog.models.find((entry) => entry.slug === "glm-5p2-fast");
    assert.equal(glmFast.context_window, 1048576);
    assert.equal(glmFast.auto_compact_token_limit, 838860);
    assert.equal(glmFast.display_name, "GLM 5.2 Fast");
  });

  it("registers the kimi latest aliases the API reports on kimi-k2p7-code", () => {
    // A plain `-latest` alias needs the standard row, `-fast-latest` the fast one.
    const catalog = buildCodexCatalog([
      mockModel({
        name: "accounts/fireworks/models/kimi-k2p7-code",
        displayName: "Kimi K2.7 Code",
        aliases: ["accounts/fireworks/routers/kimi-latest"],
      }),
      mockModel({
        name: "accounts/fireworks/models/kimi-k2p7-code",
        displayName: "Kimi K2.7 Code",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/kimi-k2p7-code-fast",
        aliases: [
          "accounts/fireworks/routers/kimi-latest",
          "accounts/fireworks/routers/kimi-fast-latest",
        ],
      }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("kimi-fast-latest"));
    assert.ok(slugs.includes("kimi-latest"));
  });

  it("registers kimi-fast-latest when the API reports it on kimi-k3", () => {
    const catalog = buildCodexCatalog([
      mockModel({
        name: "accounts/fireworks/models/kimi-k3",
        displayName: "Kimi K3",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/kimi-k3-fast",
        aliases: ["accounts/fireworks/routers/kimi-fast-latest"],
      }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("kimi-k3-fast"));
    assert.ok(slugs.includes("kimi-fast-latest"));
  });

  it("skips routers whose base models are missing from the API response", () => {
    const rows = [
      mockModel({
        name: "accounts/fireworks/models/glm-5p2",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/glm-5p2-fast",
      }),
    ];
    const snapshot = buildServerlessCatalogSnapshot(rows);
    // A router row can outlive its base (e.g. after the base is retired); Codex
    // must skip it rather than emit a router with no base metadata.
    snapshot.entries.push({
      id: "accounts/fireworks/routers/kimi-fast-latest",
      shortId: "kimi-fast-latest",
      displayName: "Kimi Fast (Latest)",
      baseModelId: "accounts/fireworks/models/kimi-k3",
      kind: "serverless",
    });
    const catalog = buildCodexCatalogFromSnapshot(snapshot, rows);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("glm-5p2-fast"));
    assert.ok(!slugs.includes("kimi-fast-latest"));
  });

  it("qwen3p7-plus is included despite zero API contextLength via overrides", () => {
    const catalog = buildCodexCatalog([
      mockModel({
        name: "accounts/fireworks/models/qwen3p7-plus",
        contextLength: 0,
        supportsImageInput: false,
      }),
    ]);
    const slugs = catalog.models.map((entry) => entry.slug);
    assert.ok(slugs.includes("qwen3p7-plus"));
    const entry = catalog.models.find((entry) => entry.slug === "qwen3p7-plus");
    assert.equal(entry.context_window, 262144);
    assert.equal(entry.auto_compact_token_limit, 209715);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
  });

  it("reasoning level descriptions match REASONING_DESCRIPTIONS", () => {
    const entry = buildCodexCatalogEntry(mockModel({ name: "accounts/fireworks/models/minimax-m2p7" }));
    for (const level of entry.supported_reasoning_levels) {
      assert.equal(level.description, REASONING_DESCRIPTIONS[level.effort]);
    }
  });

  it("filterPickerCatalogForCodex keeps only picker entries present in codex catalog", () => {
    const codexCatalog = buildCodexCatalog([mockModel()]);
    const pickerCatalog = [
      { id: "accounts/fireworks/models/glm-5p2", shortId: "glm-5p2", displayName: "GLM 5.2", kind: "serverless" },
      { id: "accounts/fireworks/models/unknown-model", shortId: "unknown-model", displayName: "Unknown", kind: "serverless" },
    ];
    const filtered = filterPickerCatalogForCodex(pickerCatalog, codexCatalog);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].shortId, "glm-5p2");
  });

  it("filterPickerCatalogForCodex returns empty when codex catalog has no models", () => {
    const pickerCatalog = [
      { id: "accounts/fireworks/models/glm-5p2", shortId: "glm-5p2", displayName: "GLM 5.2", kind: "serverless" },
    ];
    const filtered = filterPickerCatalogForCodex(pickerCatalog, { models: [] });
    assert.deepEqual(filtered, []);
  });

  it("matches canonical and short model ids against old and new catalog slugs", () => {
    const shortCatalog = { models: [{ slug: "glm-5p2" }] };
    const canonicalCatalog = {
      models: [{ slug: "accounts/fireworks/models/glm-5p2" }],
    };
    assert.equal(
      codexCatalogContainsModel(shortCatalog, "accounts/fireworks/models/glm-5p2"),
      true,
    );
    assert.equal(codexCatalogContainsModel(canonicalCatalog, "glm-5p2"), true);
  });

  it("does not collapse path-shaped model ids to their final segment", () => {
    const catalog = { models: [{ slug: "test-model" }] };
    assert.equal(codexCatalogContainsModel(catalog, "firerouter/test-model"), false);
  });
});

describe("codex-catalog metadata tables", () => {
  it("snapshot maps usage_identifier routers to base models", () => {
    const snapshot = buildServerlessCatalogSnapshot([
      mockModel({
        name: "accounts/fireworks/models/glm-5p3",
        serverless_mode: "fast",
        usage_identifier: "accounts/fireworks/routers/glm-5p3-fast",
      }),
    ]);
    assert.equal(
      snapshot.routerBaseModelById.get("accounts/fireworks/routers/glm-5p3-fast"),
      "accounts/fireworks/models/glm-5p3",
    );
  });

  it("MODEL_REASONING has entries for all documented models", () => {
    const expected = [
      "accounts/fireworks/models/glm-5p3",
      "accounts/fireworks/models/glm-5p3-fast",
      "accounts/fireworks/models/glm-5p3-flash",
      "accounts/fireworks/models/deepseek-v4p1-flash",
      "accounts/fireworks/models/minimax-m3p1-flash",
      "accounts/fireworks/models/muse-spark-open",
      "accounts/fireworks/models/minimax-m2p7",
      "accounts/fireworks/models/minimax-m3",
      "accounts/fireworks/models/gpt-oss-120b",
      "accounts/fireworks/models/nemotron-3-ultra-nvfp4",
      "accounts/fireworks/models/qwen3p7-plus",
      "accounts/fireworks/models/kimi-k3",
    ];
    for (const id of expected) {
      assert.ok(MODEL_REASONING[id], `missing reasoning config for ${id}`);
    }
  });
});

describe("codex-catalog refreshCodexCatalogRows", () => {
  const rows = () => [
    mockServerlessModel({
      id: "accounts/fireworks/models/glm-5p2",
      displayName: "GLM 5.2",
      supports_tools: true,
    }),
    mockServerlessModel({
      id: "accounts/fireworks/models/glm-5p3",
      displayName: "GLM 5.3",
      supports_tools: true,
      aliases: ["accounts/fireworks/routers/glm-latest"],
    }),
  ];

  it("re-renders kept rows from the fresh catalog (metadata refresh)", () => {
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const existing = JSON.parse(JSON.stringify(fresh)).map((entry) => (
      entry.slug === "glm-5p3" ? { ...entry, display_name: "STALE" } : entry
    ));
    const merged = refreshCodexCatalogRows(existing, snapshot, fresh);
    assert.equal(merged.find((entry) => entry.slug === "glm-5p3").display_name, "GLM 5.3");
    assert.deepEqual(merged.map((entry) => entry.slug), existing.map((entry) => entry.slug),
      "order preserved");
  });

  it("adds newly served rows, prunes delisted ones, keeps synthetic rows verbatim", () => {
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const auto = { slug: "auto", display_name: "Auto", context_window: 1048575 };
    const neon = { slug: "gemini-4-neon", display_name: "Gemini 4 Neon" };
    const existing = [
      ...fresh.filter((entry) => entry.slug !== "glm-5p3"),
      auto,
      neon,
      { slug: "retired-x", display_name: "Retired", context_window: 10 },
    ];
    const merged = refreshCodexCatalogRows(existing, snapshot, fresh);
    const slugs = merged.map((entry) => entry.slug);
    assert.ok(slugs.includes("glm-5p3"), "newly served row added");
    assert.ok(!slugs.includes("retired-x"), "delisted row pruned");
    assert.deepEqual(merged.find((entry) => entry.slug === "auto"), auto);
    assert.deepEqual(merged.find((entry) => entry.slug === neon.slug), neon);
    assert.equal(slugs.length, new Set(slugs).size, "no duplicate rows");
  });

  it("is a no-op when nothing changed", () => {
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const merged = refreshCodexCatalogRows(JSON.parse(JSON.stringify(fresh)), snapshot, fresh);
    assert.deepEqual(merged, fresh);
  });

  it("keeps a carried unserved row verbatim, including a written default", () => {
    // A synthetic row that is not in the fresh catalog is carried over
    // as-is: an already-written default may be the user's own override,
    // which nexus cannot distinguish from its own write.
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const carried = {
      slug: "gpt-6-astra",
      display_name: "GPT-6 Astra",
      context_window: 1048575,
      default_reasoning_level: "medium",
    };
    const merged = refreshCodexCatalogRows([...fresh, carried], snapshot, fresh);
    const row = merged.find((entry) => entry.slug === "gpt-6-astra");
    assert.deepEqual(row, carried);
    assert.equal(merged.at(-1).slug, "gpt-6-astra", "position preserved");
  });

  it("keeps the selected row the catalog no longer lists, and every row offline", () => {
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const selected = { slug: "retired-x", display_name: "Retired", context_window: 10 };
    const kept = refreshCodexCatalogRows([...fresh, selected], snapshot, fresh, { selected: "retired-x" });
    assert.deepEqual(kept.at(-1), selected);
    const stale = [{ ...fresh[0], display_name: "STALE" }, selected];
    assert.deepEqual(refreshCodexCatalogRows(stale, snapshot, fresh, { catalogAvailable: false }), stale);
  });

  it("drops a carried FireRouter row on refresh", () => {
    const snapshot = buildServerlessCatalogSnapshot(rows());
    const fresh = buildCodexCatalogFromSnapshot(snapshot, rows()).models;
    const carried = {
      ...buildCodexFirerouterCatalogEntry("firerouter/x"),
      default_reasoning_level: "medium",
    };
    const merged = refreshCodexCatalogRows([...fresh, carried], snapshot, fresh);
    assert.equal(merged.find((entry) => entry.slug === "firerouter/x"), undefined);
  });
});
