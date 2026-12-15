import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CODEX_AUTO_MODEL_SLUG } from "../../../lib/harnesses/codex/catalog.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import {
  patchCodexProviderAuthRaw,
  patchFireconnectRoutingRaw,
  repairDuplicateCodexHttpHeadersRaw,
  restoreCodexRoutingRaw,
  stripFireconnectRoutingRaw,
} from "../../../lib/harnesses/codex/toml-patch.mjs";

const gateway = "model_providers.fireworks-ai";
const owned = { gatewayOwned: true };
const select = `model_provider = "fireworks-ai"\nmodel = "${CODEX_AUTO_MODEL_SLUG}"\n`;
const other = '[projects."/work"]\ntrust_level = "trusted"\n';
const auth = { chatgptLogin: true, httpHeaders: { "x-fireworks-api-key": "replacement" } };

describe("Codex statement-aware routing", () => {
  it("leaves incomplete TOML for the normal parse warning", () => {
    const incomplete = "model_provider = [\n";
    assert.equal(repairDuplicateCodexHttpHeadersRaw(incomplete), incomplete);
  });

  for (const delimiter of ['"""', "'''"]) {
    it(`keeps credentials out of instruction examples in ${delimiter}`, () => {
      const instructions = [
        "developer_instructions = " + delimiter,
        "[model_providers.fireworks-ai]",
        "requires_openai_auth = false",
        "[model_providers.fireworks-ai.http_headers]",
        'example = "example"',
        "[other]",
        delimiter,
        "",
      ].join("\n");
      const raw = instructions + select + '[model_providers.fireworks-ai]\nhttp_headers = { example = "old" }\n';
      const patched = patchCodexProviderAuthRaw(raw, auth);
      assert.ok(patched.startsWith(instructions));
      assert.deepEqual({ ...parseToml(patched).tables[gateway].http_headers }, auth.httpHeaders);
      assert.equal(repairDuplicateCodexHttpHeadersRaw(raw), raw);
      assert.equal(stripFireconnectRoutingRaw(raw, { stripRootRouting: true }), instructions);
      assert.equal(restoreCodexRoutingRaw("", raw, owned), instructions);
    });
  }

  for (const [name, declaration] of Object.entries({
    dotted: 'model_providers."fireworks-ai".http_headers.example = "old"\nmodel_providers.work.name = "Work"',
    inline: 'model_providers = { "fireworks-ai" = { http_headers = { example = "old" } }, work = { name = "Work" } }',
    nested: '[model_providers]\nfireworks-ai = { http_headers = { example = "old" } }\nwork.name = "Work"',
    mixed: '[model_providers]\nfireworks-ai.name = "Nexus"\nwork.name = "Work"\n[model_providers.fireworks-ai.http_headers]\nexample = "old"',
  })) {
    it(`removes the ${name} gateway and keeps other providers and later edits`, () => {
      const raw = select + declaration + "\n" + other;
      const patched = patchCodexProviderAuthRaw(raw, auth);
      assert.deepEqual({ ...parseToml(patched).tables[gateway].http_headers }, auth.httpHeaders);
      assert.equal(parseToml(patched).tables["model_providers.work"].name, "Work");
      const restored = restoreCodexRoutingRaw('model = "example-original"\n', raw, owned);
      const doc = parseToml(restored);
      assert.equal(doc.tables[gateway], undefined);
      assert.equal(doc.tables["model_providers.work"].name, "Work");
      assert.equal(doc.root.model, "example-original");
      assert.ok(restored.includes(other));
      assert.ok(!restored.includes("old"));
    });
  }

  for (const [name, declaration] of Object.entries({
    dotted: 'model_providers."fireworks-ai".name = "Mine"\nmodel_providers."fireworks-ai".env_key = "EXAMPLE_KEY"\n'
      + 'model_providers."fireworks-ai".http_headers.example = "mine"\nmodel_providers.work.name = "Work"',
    inline: 'model_providers = { "fireworks-ai" = { name = "Mine", env_key = "EXAMPLE_KEY", http_headers = { example = "mine" } }, '
      + 'work = { name = "Work" } }',
    nested: '[model_providers]\nfireworks-ai = { name = "Mine", env_key = "EXAMPLE_KEY", http_headers = { example = "mine" } }\n'
      + 'work.name = "Work"',
    mixed: '[model_providers]\nfireworks-ai.name = "Mine"\nfireworks-ai.env_key = "EXAMPLE_KEY"\nwork.name = "Work"\n'
      + '[model_providers.fireworks-ai.http_headers]\nexample = "mine"',
  })) {
    it(`connects over a ${name} personal provider and restores it after later edits`, () => {
      const original = 'model_provider = "fireworks-ai"\nmodel = "example-mine"\n' + declaration + "\n";
      const patched = patchFireconnectRoutingRaw(original, {
        providerId: "fireworks-ai", baseUrl: "https://example.com/v1", modelId: CODEX_AUTO_MODEL_SLUG,
        apiKey: "example-key", literalAuth: true,
      });
      const routed = parseToml(patched);
      assert.equal(routed.tables[gateway].base_url, "https://example.com/v1");
      assert.equal(routed.tables[gateway].env_key, undefined);
      assert.equal(routed.tables["model_providers.work"].name, "Work");
      assert.equal(restoreCodexRoutingRaw(original, patched, owned), original);

      const restored = restoreCodexRoutingRaw(original, patched + other, owned);
      const doc = parseToml(restored);
      const provider = doc.tables[gateway];
      assert.deepEqual([provider.name, provider.env_key, { ...provider.http_headers }],
        ["Mine", "EXAMPLE_KEY", { example: "mine" }]);
      assert.equal(doc.tables["model_providers.work"].name, "Work");
      assert.deepEqual(doc.root, { model_provider: "fireworks-ai", model: "example-mine" });
      assert.ok(restored.includes(other));
      assert.ok(!restored.includes("example-key"));
    });
  }

  it("preserves a web search opt-out when no legacy profile is present", () => {
    const edit = 'web_search = "disabled" # my preference\n';
    assert.equal(restoreCodexRoutingRaw("", select + edit, owned), edit);
  });

  it("removes only legacy FireConnect profile and web search settings without a backup", () => {
    const raw = select + 'profile = "fireconnect" # legacy\nweb_search = "disabled"\n'
      + '[profiles.fireconnect]\nmodel = "old"\n[profiles.work]\nweb_search = "disabled"\n';
    const doc = parseToml(restoreCodexRoutingRaw("", raw, owned));
    assert.deepEqual(doc.root, {});
    assert.equal(doc.tables["profiles.fireconnect"], undefined);
    assert.equal(doc.tables["profiles.work"].web_search, "disabled");
    const edited = 'profile = "work"\nweb_search = "live"\n';
    assert.equal(restoreCodexRoutingRaw("", select + edited, owned), edited);
  });

  it("restores a returning provider's pin and catalog without overriding user replacements", () => {
    const original = 'model = "example-original"\nmodel_catalog_json = "/original.json"\n';
    const current = 'model_provider = "openai"\nmodel = "example-routed"\nmodel_catalog_json = "~/.codex/fireworks-model-catalog.json"\n';
    const options = { ...owned, lastWrittenModel: "example-routed" };
    const { root } = parseToml(restoreCodexRoutingRaw(original, current, options));
    assert.equal(root.model, "example-original");
    assert.equal(root.model_catalog_json, "/original.json");
    const cleared = current.replace('model = "example-routed"\n', "");
    assert.equal(parseToml(restoreCodexRoutingRaw(original, cleared, options)).root.model, undefined);
    const third = current.replace("openai", "work");
    assert.deepEqual(parseToml(restoreCodexRoutingRaw(original, third, options)).root, { model_provider: "work" });
    const edited = current.replace("example-routed", "new").replace("~/.codex/fireworks-model-catalog.json", "/new.json");
    assert.deepEqual(parseToml(restoreCodexRoutingRaw(original, edited, options)).root, parseToml(edited).root);
  });

  it("does not interpret a stripped duplicate-key repair as a manual provider switch", () => {
    const original = 'model_provider = "work"\nmodel = "work-model"\n';
    const restored = restoreCodexRoutingRaw(original, other, { strippedRepair: true });
    assert.deepEqual(parseToml(restored).root, parseToml(original).root);
    assert.ok(restored.includes(other));
  });
});
