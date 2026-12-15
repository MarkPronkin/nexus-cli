import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CODEX_FIREWORKS_BASE_URL,
  CODEX_PROVIDER_TABLE,
  codexBackupPath,
  codexConfigPath,
  codexDataDir,
  disableCodexFireworks,
  enableCodexFireworks,
} from "../../../lib/harnesses/codex/core.mjs";
import { codexPathsFor } from "../../../lib/harness/context.mjs";
import { CODEX_AUTO_MODEL_SLUG } from "../../../lib/harnesses/codex/catalog.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { FW_CODEX_KEY, runFireconnect, seedKeychainConfig, withTempHomeEnv } from "../../helpers.mjs";

const manualProvider = `model_provider = "fireworks-ai"
model = "example-personal-model"
[model_providers.fireworks-ai]
name = "Work"
base_url = "${CODEX_FIREWORKS_BASE_URL}"
env_key = "FIREWORKS_API_KEY"
wire_api = "responses"
request_max_retries = 7
`;

async function fixture(original, fn) {
  await withTempHomeEnv("codex-switch-", async (home) => {
    const configPath = codexConfigPath(home);
    const dataDir = codexDataDir(home);
    const options = { home, configPath, dataDir };
    await mkdir(path.dirname(configPath), { recursive: true });
    const write = (text) => writeFile(configPath, text);
    if (original !== null) await write(original);
    const read = () => readFile(configPath, "utf8");
    const on = () => enableCodexFireworks({ ...options, apiKey: FW_CODEX_KEY, modelId: "auto" });
    const off = () => disableCodexFireworks({ ...options, wasEnabled: true });
    await fn({ ...options, write, read, on, off });
  });
}

describe("Codex provider switching", () => {
  it("leaves a personal Fireworks provider alone and snapshots it on first activation", async () => {
    await fixture(manualProvider, async ({ on, off, read, dataDir, configPath }) => {
      assert.equal(await off(), "noop");
      assert.equal(await read(), manualProvider);
      await on();
      assert.ok((await stat(codexBackupPath(dataDir, configPath))).isFile());
      await on();
      await off();
      assert.equal(await read(), manualProvider);
      assert.equal(await off(), "noop");
    });
  });

  for (const original of [null, manualProvider, '# original\nmodel = "example-model"\nprofile = "work"\n']) {
    it(`keeps user changes across re-on and off with ${original === null ? "no original file" : original === manualProvider ? "an existing provider" : "an existing profile"}`, async () => {
      await fixture(original, async ({ on, off, read, write }) => {
        await on();
        await write(`model_reasoning_effort = "high"
${await read()}
[projects."/example"]
trust_level = "trusted"
[model_providers.corp]
name = "Corporate"
base_url = "https://company.invalid"
`);
        await on();
        await off();
        const text = await read();
        const doc = parseToml(text);
        const previous = parseToml(original ?? "");
        assert.deepEqual(doc.root, { ...previous.root, model_reasoning_effort: "high" });
        assert.deepEqual(doc.tables[CODEX_PROVIDER_TABLE], previous.tables[CODEX_PROVIDER_TABLE]);
        assert.equal(doc.tables["model_providers.corp"].name, "Corporate");
        assert.equal(doc.tables["projects./example"].trust_level, "trusted");
        assert.ok(!text.includes("# nexus:"));
      });
    });
  }

  it("preserves an edited setting, a new provider selection and multiline instructions", async () => {
    const original = `model_provider = "old"
model = "old-model"
model_reasoning_effort = "medium"
developer_instructions = """
model = "example"
[model_providers.fireworks-ai]
"""
[model_providers.old]
name = "Old"
`;
    await fixture(original, async ({ on, off, read, write }) => {
      await on();
      const live = await read();
      assert.equal(parseToml(live).root.developer_instructions, parseToml(original).root.developer_instructions);
      await write(live.replace('model_provider = "fireworks-ai"', 'model_provider = "openai"')
        .replace(JSON.stringify(CODEX_AUTO_MODEL_SLUG), '"example-model"').replace('"medium"', '"high"'));
      await off();
      const { root, tables } = parseToml(await read());
      assert.equal(root.model_provider, "openai");
      assert.equal(root.model, "example-model");
      assert.equal(root.model_reasoning_effort, "high");
      assert.equal(tables[CODEX_PROVIDER_TABLE], undefined);
    });
  });

  it("does not leave Nexus Auto pinned after switching just the provider to OpenAI", async () => {
    for (const original of [null, 'model = "example-model"\n']) {
      await fixture(original, async ({ on, off, read, write }) => {
        await on();
        await write((await read()).replace('model_provider = "fireworks-ai"', 'model_provider = "openai"'));
        await off();
        const { root } = parseToml(await read());
        assert.equal(root.model_provider, "openai");
        assert.equal(root.model, original ? "example-model" : undefined);
      });
    }
  });

  it("removes the managed provider if only the endpoint changed", async () => {
    const original = 'model_provider = "openai"\nmodel = "example-original"\n';
    await fixture(original, async ({ on, off, read, write }) => {
      await on();
      await write((await read()).replace(CODEX_FIREWORKS_BASE_URL, "https://example.invalid/v1"));
      assert.equal(await off(), "restored");
      assert.ok((await read()) === original);
    });
  });

  it("recognizes the last named model written by a repeat activation", async () => {
    const original = 'model = "example-original"\nmodel_catalog_json = "original.json"\n';
    await fixture(original, async ({ home, configPath, dataDir, on, off, read, write }) => {
      await on();
      await enableCodexFireworks({ home, configPath, dataDir, apiKey: FW_CODEX_KEY, modelId: "example-other" });
      await write((await read()).replace('model_provider = "fireworks-ai"', 'model_provider = "openai"'));
      await off();
      const { root } = parseToml(await read());
      assert.equal(root.model, "example-original");
      assert.equal(root.model_catalog_json, "original.json");
    });
  });

  it("recovers invalid inline headers without dropping unrelated settings", async () => {
    const original = 'model_provider = "openai"\nmodel = "example-original"\n';
    await fixture(original, async ({ on, off, read, write }) => {
      await on();
      const repeated = 'http_headers = { example = "first", example = "second" }\n';
      await write((await read()).replace('[model_providers.fireworks-ai]\n',
        '[model_providers.fireworks-ai]\n' + repeated) + '[projects."/example"]\ntrust_level = "trusted"\n');
      assert.equal(await off(), "restored");
      const doc = parseToml(await read());
      assert.equal(doc.root.model, "example-original");
      assert.equal(doc.tables["projects./example"].trust_level, "trusted");
      assert.equal(doc.tables[CODEX_PROVIDER_TABLE], undefined);
    });
  });

  it("restores the original provider after repairing duplicate settings", async () => {
    const original = 'model_provider = "openai"\nmodel = "example-original"\n';
    await fixture(original, async ({ on, off, read, write }) => {
      await on();
      await write((await read()).replace('[model_providers.fireworks-ai]', '[model_providers.fireworks-ai]\nname = "Duplicate"'));
      await off();
      assert.ok((await read()) === original);
    });
  });

  it("rejects an implicit Windows network home before resolving a config", () => {
    for (const codexHome of [String.raw`\\example.invalid\share`, "//example.invalid/share"]) {
      assert.throws(() => codexPathsFor({ home: "/example", codexHome }, "win32"), /must be a local directory/);
    }
  });

  it("omits custom endpoint paths from JSON and control characters from terminal output", async () => {
    const config = 'model_provider = "work\\nExtra"\nmodel = "model\\u001b[2J\\nInjected"\n'
      + '[model_providers."work\\nExtra"]\nbase_url = "https://example.invalid/private/path?extra=hidden"\n';
    await fixture(config, async ({ home }) => {
      const status = (...flags) => runFireconnect(["codex", "status", ...flags], { HOME: home });
      const human = await status();
      assert.equal(human.code, 0, human.stderr);
      assert.doesNotMatch(human.stdout, /\nExtra|\nInjected|\x1b\[2J/);
      const json = await status("--json");
      assert.equal(JSON.parse(json.stdout).baseUrl, "https://example.invalid");
      assert.doesNotMatch(json.stdout, /private\/path|extra=hidden/);
    });
  });

  it("isolates headers for a same-name provider at another host", async () => {
    const original = manualProvider.replace(CODEX_FIREWORKS_BASE_URL, "https://company.invalid/v1")
      + 'http_headers = { X-Group = "work" }\nenv_http_headers = { X-Group-Env = "GROUP" }\n';
    await fixture(original, async ({ on, off, read }) => {
      await on();
      const table = parseToml(await read()).tables[CODEX_PROVIDER_TABLE];
      assert.equal(table.base_url, CODEX_FIREWORKS_BASE_URL);
      assert.equal(table.http_headers["X-Group"], undefined);
      assert.equal(table.env_http_headers, undefined);
      await off();
      assert.equal(await read(), original);
    });
  });

  it("reports the active provider consistently when the Fireworks table is inactive", async () => {
    const original = 'model_provider = "work"\nmodel = "personal"\n[model_providers.work]\nname = "Work"\nbase_url = "https://company.invalid/v1"\n';
    await fixture(original, async ({ home, on, off, read, write }) => {
      await seedKeychainConfig(home, FW_CODEX_KEY);
      const run = async (...args) => {
        const result = await runFireconnect(args, { HOME: home, CODEX_HOME: "" });
        assert.equal(result.code, 0, result.stderr);
        return result.stdout;
      };
      await on();
      assert.equal(JSON.parse(await run("codex", "status", "--json")).baseUrl, CODEX_FIREWORKS_BASE_URL);
      await write((await read()).replace('model_provider = "fireworks-ai"', 'model_provider = "openai"')
        .replace(JSON.stringify(CODEX_AUTO_MODEL_SLUG), '"example-model"'));
      assert.match(await run("status"), /codex\s+Codex CLI\s+off/);
      const human = await run("chatgpt", "status");
      assert.match(human, /Connection: off/);
      assert.doesNotMatch(human, /Auth: missing/);
      const current = JSON.parse(await run("codex", "status", "--json"));
      assert.equal(current.modelProvider, "openai");
      assert.equal(current.baseUrl, null);
      assert.equal(current.current.main, "example-model");
      await off();
      await write(original);
      const custom = JSON.parse(await run("codex", "status", "--json"));
      assert.equal(custom.provider, "custom");
      assert.equal(custom.modelProvider, "work");
      assert.equal(custom.baseUrl, "https://company.invalid");
      assert.equal(custom.current.main, "personal");
    });
  });
});
