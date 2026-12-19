import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { opencodeConfigPath } from "../../lib/harnesses/opencode/core.mjs";
import { userSettingsPath } from "../../lib/harnesses/claude/core.mjs";
import { codexCatalogPath } from "../../lib/harnesses/codex/core.mjs";
import { isThirdPartyModelId } from "../../lib/fireworks/model-specs.mjs";
import { expireCatalogCache } from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { createCopilotDb } from "../fixtures/copilot-db.mjs";
import { itIfSqlite, runFireconnect } from "../helpers.mjs";

// The mock gateway lists provider models for keys marked "thirdparty":
// bound Claude, GPT and Gemini rows, an unbound Claude row and a Grok row.
const KEY = "fw_test_cataloged_thirdparty_key_01";
const BOUND = ["claude-example-2", "claude-example-1", "gpt-0-example", "gemini-example-1"];
const NOT_ROUTABLE = ["claude-example-unbound", "gpt-0-unbound", "grok-example"];
const ENV = { FIREWORKS_API_KEY: "", NEXUS_TEST_THIRD_PARTY_MODELS: "1", NEXUS_VSCODE_SECRET_PLAINTEXT: "1" };

// sqlite3 runs ~/.sqliterc, so it gets the temp home too.
function sqliteOptions(home) {
  return { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } };
}

const homes = [];
after(async () => {
  await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true, maxRetries: 3 })));
});

async function signedInHome(prefix, key = KEY) {
  const home = await mkdtemp(path.join(os.tmpdir(), prefix));
  homes.push(home);
  const login = await runFireconnect(["login", "--api-key", key], { ...ENV, HOME: home });
  assert.equal(login.code, 0, login.stderr);
  return home;
}

async function run(home, args, env = {}) {
  const result = await runFireconnect(args, { ...ENV, ...env, HOME: home });
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
  return result;
}

/** Text of every file the harness owns under `home`: Nexus's own caches and backups don't count. */
async function harnessFilesText(home, extra = []) {
  const chunks = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".nexus" && entry.name !== "nexus-cli") await walk(full);
      } else if (entry.isFile() && !/\.(db|vscdb)(-\w+)?$/.test(entry.name) && !/backup|\.bak/i.test(full)) {
        chunks.push(await readFile(full, "utf8").catch(() => ""));
      }
    }
  };
  await walk(home);
  return [...chunks, ...extra].join("\n");
}

const mentions = (text, id) => new RegExp(`(^|[^a-z0-9.-])${id.replace(/[.]/g, "\\.")}([^a-z0-9.-]|$)`, "m").test(text);

function assertListsBound(text, label) {
  for (const id of BOUND) assert.ok(mentions(text, id), `${label}: ${id} missing`);
  for (const id of NOT_ROUTABLE) assert.ok(!mentions(text, id), `${label}: ${id} must not be listed`);
}

describe("on lists the provider models the account can route", () => {
  const fileHarnesses = [
    ["claude", []],
    ["codex", []],
    ["opencode", []],
    ["pi", []],
    ["vscode", ["--force"]],
    ["copilot-cli", []],
    ["deepseek", []],
    ["hermes", []],
    ["factory", []],
  ];
  for (const [harness, extraArgs] of fileHarnesses) {
    it(`${harness}: on lists them, a repeat on keeps them, off removes them`, async () => {
      const home = await signedInHome(`fc-third-party-${harness}-`);
      if (harness === "pi") await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      if (harness === "codex") await mkdir(path.join(home, ".codex"), { recursive: true });

      const first = await run(home, [harness, "on", ...extraArgs]);
      assertListsBound(`${await harnessFilesText(home)}\n${first.stdout}`, `${harness} on`);

      await run(home, [harness, "on", ...extraArgs]);
      assertListsBound(await harnessFilesText(home), `${harness} repeat on`);

      await run(home, [harness, "off", ...extraArgs]);
      const after = await harnessFilesText(home);
      for (const id of BOUND) assert.ok(!mentions(after, id), `${harness} off left ${id}`);
    });
  }

  itIfSqlite("cursor lists them", async () => {
    const home = await signedInHome("fc-third-party-cursor-");
    const dbPath = path.join(home, "state.vscdb");
    await run(home, ["cursor", "on", "--db-path", dbPath, "--force"]);
    const out = spawnSync("sqlite3", [dbPath, "SELECT value FROM ItemTable;"], sqliteOptions(home));
    assert.equal(out.status, 0, out.stderr);
    assertListsBound(out.stdout, "cursor on");
  });

  itIfSqlite("copilot-app lists them", async () => {
    const home = await signedInHome("fc-third-party-copilot-app-");
    const dbPath = path.join(home, "data.db");
    createCopilotDb(dbPath);
    await run(home, ["copilot-app", "on", "--db-path", dbPath, "--force"]);
    const out = spawnSync("sqlite3", [dbPath, "SELECT model_id FROM provider_models;"], sqliteOptions(home));
    assert.equal(out.status, 0, out.stderr);
    assertListsBound(out.stdout, "copilot-app on");
  });

  it("an account without provider models gets the list it always had", async () => {
    const home = await signedInHome("fc-third-party-none-", "fw_test_cataloged_plain_key_0001");
    await run(home, ["opencode", "on"]);
    const models = JSON.parse(await readFile(opencodeConfigPath(home), "utf8")).provider["nexus-fireworks"].models;
    assert.equal(Object.keys(models).length, 3, Object.keys(models).join(","));
    assert.deepEqual(Object.keys(models).filter(isThirdPartyModelId), []);
  });
});

describe("selecting a provider model", () => {
  it("--model takes a bound model and writes it under its bare id", async () => {
    const home = await signedInHome("fc-third-party-select-");
    await run(home, ["opencode", "on", "--model", "gemini-example-1"]);
    const config = JSON.parse(await readFile(opencodeConfigPath(home), "utf8"));
    assert.equal(config.model, "nexus-fireworks/gemini-example-1");
    assert.equal(config.provider["nexus-fireworks"].models["gemini-example-1"].limit.context, 1_000_000);
    assert.equal(config.provider["nexus-fireworks"].models["gpt-0-example"].name, "GPT Example");

    await run(home, ["codex", "on", "--model", "gpt-0-example"]);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((model) => model.slug);
    assert.ok(slugs.includes("claude-example-1") && slugs.includes("claude-example-2"), `got ${slugs.join(",")}`);
  });

  it("--model refuses a provider model the account has no key for", async () => {
    const home = await signedInHome("fc-third-party-refuse-");
    const result = await runFireconnect(["opencode", "on", "--model", "gpt-0-unbound"], { ...ENV, HOME: home });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /gpt-0-unbound.*isn't in this account's model list/s);
  });

  it("claude labels the rows by name and says what they are", async () => {
    const home = await signedInHome("fc-third-party-claude-labels-");
    await run(home, ["claude", "on"]);
    const { options } = JSON.parse(await readFile(userSettingsPath(home), "utf8")).modelPicker;
    const opus = options.find((option) => option.model.startsWith("claude-example-1"));
    assert.equal(opus.label, "Claude Example 1");
    assert.equal(opus.description, "Provider model connected to your Fireworks account.");
    assert.equal(options.find((option) => option.model.startsWith("deepseek-v4-flash")).description.startsWith("Fireworks serverless"), true);
  });
});

describe("provider models when the gateway can't be asked", () => {
  it("an offline repeat on keeps the rows already registered", async () => {
    const home = await signedInHome("fc-third-party-offline-");
    await run(home, ["opencode", "on", "--model", "claude-example-2"]);
    const before = await readFile(opencodeConfigPath(home), "utf8");
    expireCatalogCache(home);

    await run(home, ["opencode", "on"], { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" });
    const config = JSON.parse(await readFile(opencodeConfigPath(home), "utf8"));
    assert.equal(config.model, "nexus-fireworks/claude-example-2");
    assert.deepEqual(
      Object.keys(config.provider["nexus-fireworks"].models),
      Object.keys(JSON.parse(before).provider["nexus-fireworks"].models),
    );
  });

  it("rows leave on the next on once the account can no longer route them", async () => {
    const home = await signedInHome("fc-third-party-unbound-");
    await run(home, ["opencode", "on"]);
    expireCatalogCache(home);
    // The lookup switched off answers as an account with no provider models.
    await run(home, ["opencode", "on"], { NEXUS_THIRD_PARTY_MODELS: "0" });
    const models = JSON.parse(await readFile(opencodeConfigPath(home), "utf8")).provider["nexus-fireworks"].models;
    assert.equal(Object.keys(models).length, 3, Object.keys(models).join(","));
    assert.deepEqual(Object.keys(models).filter(isThirdPartyModelId), []);
  });

  it("claude status lists a registered provider Claude model", async () => {
    const home = await signedInHome("fc-third-party-claude-status-");
    await run(home, ["claude", "on"]);
    const status = await run(home, ["claude", "status"]);
    assert.match(status.stdout, /claude-example-2/);
  });

  it("claude drops its provider rows on the next on once the account can no longer route them", async () => {
    const home = await signedInHome("fc-third-party-claude-unbound-");
    await run(home, ["claude", "on"]);
    expireCatalogCache(home);
    await run(home, ["claude", "on"], { NEXUS_THIRD_PARTY_MODELS: "0" });
    const { options } = JSON.parse(await readFile(userSettingsPath(home), "utf8")).modelPicker;
    assert.deepEqual(options.filter((option) => isThirdPartyModelId(option.model)).map((option) => option.model), []);
    assert.ok(options.length > 0);
  });

  it("a user's own provider with the same model ids is left alone", async () => {
    const home = await signedInHome("fc-third-party-user-provider-");
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const own = { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://example.test/v1" }, models: { "gemini-example-1": {} } };
    await writeFile(configPath, JSON.stringify({ provider: { "my-gemini": own } }, null, 2));
    await run(home, ["opencode", "on"]);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")).provider["my-gemini"], own);
    await run(home, ["opencode", "off"]);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { provider: { "my-gemini": own } });
  });
});
