import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, it } from "node:test";

import {
  addCodexSelectedModel,
  buildCodexOpenaiCatalogEntry,
  CODEX_GPT_FIREWORKS_BILLED_NOTE,
  hasStaleCodexBundledMetadata,
  isCodexFireworksPickerRow,
  isCodexOpenaiModelSlug,
  missingCodexSignInRows,
  withCodexConstantFields,
  withCodexSignInRows,
} from "../../../lib/harnesses/codex/catalog.mjs";
import { codexPlanCoverageOf, readCodexPlanCoverage } from "../../../lib/harnesses/codex/plan-coverage.mjs";
import codexProfile from "../../../lib/harnesses/codex/index.mjs";
import {
  CODEX_PROBE_SKIPPED_NOTE,
  cachedCodexStockModels,
  cachedCodexStockVersion,
  chatgptAppCodexCommand,
  chatgptAppCodexCommands,
  codexDesktopApps,
  codexProbeSkippedUntrusted,
  installedCodexVersion,
  codexVersionCore,
  pickCodexProbeCommand,
  codexStockCommand,
  parseCodexCatalogModels,
  readStockCatalog,
  refreshCodexStockModels,
  setCodexStockModelsForTests,
  writeBundledCodexStockCache,
} from "../../../lib/harnesses/codex/stock-models.mjs";
import { scopedCacheFilePath } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import {
  defaultTestCatalogApiModels,
  seedKeychainConfig,
  seedServerlessCatalogCache,
  withTempHome as withTempHomePath,
  withTempHomeEnv,
} from "../../helpers.mjs";

const withTempHome = (prefix, fn) => withTempHomePath(prefix, async (home) => fn(await realpath(home)));

// A synthetic `codex debug models` document, in the shape stock Codex prints.
const nativeRow = (slug, priority, extra = {}) => ({
  slug,
  display_name: slug.toUpperCase(),
  description: `${slug} from stock Codex.`,
  visibility: "list",
  priority,
  default_reasoning_level: "low",
  supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
  context_window: 200_000,
  max_context_window: 800_000,
  input_modalities: ["text", "image"],
  base_instructions: `You are ${slug}.`,
  supports_search_tool: true,
  prefer_websockets: true,
  ...extra,
});
const DEBUG_MODELS = {
  models: [
    nativeRow("gpt-9-astra", 2),
    nativeRow("gpt-9-sol", 1),
    nativeRow("example-internal", 3, { visibility: "hide" }),
    nativeRow("o-example", 4),
  ],
};

// Resolve codex only under a temp root, so specs never find or run a host codex.
const CODEX_NPM_ENTRY = path.join("/example", "node_modules", "@openai", "codex-linux-x64", "vendor", "codex");

function npmFixturePaths(prefix, platform, nested = false) {
  const modules = path.join(prefix, platform === "win32" ? "" : "lib", "node_modules");
  const pkg = path.join(modules, "@openai", "codex");
  const payload = nested ? path.join(pkg, "node_modules", "@openai", `codex-${platform}-${process.arch}`) : pkg;
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const os = { linux: "unknown-linux-musl", darwin: "apple-darwin", win32: "pc-windows-msvc" }[platform];
  return {
    launcher: path.join(pkg, "bin", "codex.js"),
    metadata: path.join(payload, "package.json"),
    bin: path.join(payload, "vendor", `${cpu}-${os}`, "bin", platform === "win32" ? "codex.exe" : "codex"),
  };
}

async function writeNpmFixture(prefix, platform, nested = false) {
  const fixture = npmFixturePaths(prefix, platform, nested);
  await mkdir(path.dirname(fixture.launcher), { recursive: true, mode: 0o755 });
  await mkdir(path.dirname(fixture.bin), { recursive: true, mode: 0o755 });
  await writeFile(fixture.launcher, "", { mode: 0o755 });
  if (nested) await writeFile(fixture.metadata, "{}", { mode: 0o644 });
  await writeFile(fixture.bin, "", { mode: 0o755 });
  return fixture;
}

const noHostCodex = (home) => ({
  home,
  resolverOptions: { root: home, platform: "darwin", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } },
});

afterEach(() => {
  setCodexStockModelsForTests(undefined);
});

describe("stock Codex catalog", () => {
  it("runs only the selected absolute Windows executable, not the npm wrapper", () => {
    const args = ["debug", "models", "--bundled"];
    const executable = String.raw`C:\example\codex.exe`;
    const script = String.raw`C:\example\node_modules\@openai\codex\bin\codex.js`;
    const options = { platform: "win32", env: { PATH: "C:\\project\\node_modules\\.bin" } };
    assert.deepEqual(codexStockCommand(args, { ...options, bin: executable }), [executable, args]);
    assert.equal(codexStockCommand(args, { ...options, bin: script }), null);
    for (const bin of ["codex", String.raw`\tools\codex.exe`, String.raw`C:\example\codex.cmd`]) {
      assert.equal(codexStockCommand(args, { ...options, bin }), null);
    }
    assert.equal(codexStockCommand(args, { platform: "linux", bin: "codex" }), null);
  });

  for (const outcome of ["success", "empty", "error"]) {
    it(`keeps the probe home empty and cleans it up on ${outcome}`, { skip: process.platform === "win32" }, async () => {
      await withTempHome("codex-probe-home-", async (home) => {
        const bin = path.join(home, ".npm-global", "bin", "codex");
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
        await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
        const auth = path.join(home, ".codex", "auth.json");
        await mkdir(path.dirname(auth));
        await writeFile(auth, "example-auth-fixture");
        let probe;
        const calls = [];
        const rows = await readStockCatalog({
          ...noHostCodex(home),
          run: async (args, probeHome) => {
            probe = probeHome;
            calls.push([args, await readdir(probeHome)]);
            if (outcome === "error") throw new Error("probe failed");
            return outcome === "success" ? [{ slug: "example-model" }] : [];
          },
        });
        assert.deepEqual(rows, outcome === "success" ? [{ slug: "example-model" }] : []);
        assert.deepEqual(calls, [[["--bundled"], []]]);
        await assert.rejects(stat(probe), { code: "ENOENT" });
        assert.equal(await readFile(auth, "utf8"), "example-auth-fixture");
      });
    });
  }

  it("keeps visible rows and drops hidden ones", () => {
    assert.deepEqual(parseCodexCatalogModels(DEBUG_MODELS).map((row) => row.slug), ["gpt-9-astra", "gpt-9-sol", "o-example"]);
    assert.deepEqual(parseCodexCatalogModels(null), []);
    assert.deepEqual(parseCodexCatalogModels({ models: [{ visibility: "list" }, "junk"] }), []);
  });

  it("caches the rows for later processes, and keeps them when a refresh finds nothing", async () => {
    await withTempHome("codex-stock-cache-", async (home) => {
      const saved = { HOME: process.env.HOME, list: process.env.NEXUS_TEST_CODEX_MODELS };
      process.env.HOME = home;
      try {
        process.env.NEXUS_TEST_CODEX_MODELS = JSON.stringify(DEBUG_MODELS);
        assert.equal(await refreshCodexStockModels(), true);
        const onDisk = JSON.parse(await readFile(scopedCacheFilePath("codex-stock-models.json"), "utf8"));
        assert.equal(onDisk.bundled, true);
        assert.deepEqual(onDisk.models.map((row) => row.slug), ["gpt-9-astra", "gpt-9-sol", "o-example"]);

        setCodexStockModelsForTests(undefined);
        assert.deepEqual(cachedCodexStockModels().map((row) => row.slug), ["gpt-9-astra", "gpt-9-sol", "o-example"]);

        for (const doc of ['{"models":[]}', "not json"]) {
          process.env.NEXUS_TEST_CODEX_MODELS = doc;
          assert.equal(await refreshCodexStockModels(), false);
          assert.equal(cachedCodexStockModels().length, 3);
        }
      } finally {
        process.env.HOME = saved.HOME;
        if (saved.list === undefined) {
          delete process.env.NEXUS_TEST_CODEX_MODELS;
        } else {
          process.env.NEXUS_TEST_CODEX_MODELS = saved.list;
        }
      }
    });
  });

  it("does not accept account-only models from a legacy stock cache", async () => {
    await withTempHome("codex-legacy-stock-cache-", async (home) => {
      const saved = process.env.HOME;
      const savedCacheDir = process.env.NEXUS_CACHE_DIR;
      process.env.HOME = home;
      process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
      try {
        const file = scopedCacheFilePath("codex-stock-models.json");
        await mkdir(path.dirname(file), { recursive: true });
        const slug = "gpt-example-account-only";
        await writeFile(file, JSON.stringify({ cachedAt: Date.now(), models: [{ slug }] }));
        setCodexStockModelsForTests(undefined);
        assert.equal(cachedCodexStockModels(), null);
        assert.equal(isCodexOpenaiModelSlug(slug), false);
      } finally {
        if (saved === undefined) delete process.env.HOME;
        else process.env.HOME = saved;
        if (savedCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
        else process.env.NEXUS_CACHE_DIR = savedCacheDir;
      }
    });
  });

  it("lists stock Codex's GPT rows in its priority order, as Codex's own rows", () => {
    setCodexStockModelsForTests(parseCodexCatalogModels(DEBUG_MODELS));
    const rows = withCodexSignInRows([]);
    assert.deepEqual(rows.map((row) => row.slug), ["gpt-9-sol", "gpt-9-astra"]);
    assert.ok(isCodexOpenaiModelSlug("gpt-9-astra"));
    assert.ok(!isCodexOpenaiModelSlug("o-example"), "only gpt-* models reach FireRouter");

    const stock = parseCodexCatalogModels(DEBUG_MODELS).find((row) => row.slug === "gpt-9-sol");
    const sol = buildCodexOpenaiCatalogEntry("gpt-9-sol", { "gpt-9-sol": { label: "Ignored", contextWindow: 1 } });
    assert.deepEqual(
      sol,
      { ...stock, prefer_websockets: false, auto_review_model_override: "gpt-9-sol",
        nexus_bundled_default_reasoning_level: stock.default_reasoning_level },
      "stock Codex's row as is, plus only what the Fireworks route needs",
    );
    assert.ok(!rows.some((row) => row.slug.startsWith("firerouter")), "no FireRouter row in the sign-in block");

    assert.deepEqual(missingCodexSignInRows(rows), []);
    assert.deepEqual(missingCodexSignInRows(rows.filter((row) => row.slug !== "gpt-9-astra")), ["gpt-9-astra"]);
  });

  it("re-stamps the transport fields and stock Codex's tool search onto stock Codex's rows", () => {
    const stock = parseCodexCatalogModels({
      models: [nativeRow("gpt-9-sol", 1), nativeRow("gpt-9-mini", 2, { supports_search_tool: false })],
    });
    const [native, mini, fireworks] = withCodexConstantFields([
      { ...nativeRow("gpt-9-sol", 1), supports_search_tool: false },
      { ...nativeRow("gpt-9-mini", 2), supports_search_tool: true },
      { slug: "example-model", base_instructions: "", priority: 5 },
    ], stock);
    assert.equal(native.base_instructions, "You are gpt-9-sol.");
    assert.equal(native.priority, 1);
    assert.equal(native.prefer_websockets, false);
    assert.equal(native.supports_search_tool, true, "an earlier release's off is replaced by stock Codex's on");
    assert.equal(mini.supports_search_tool, false, "stock Codex's own off is kept");
    assert.equal(fireworks.priority, 5, "a re-stamp never reorders the picker");

    const [cold] = withCodexConstantFields([{ ...nativeRow("gpt-9-sol", 1), supports_search_tool: false }], null);
    assert.equal(cold.supports_search_tool, true, "without stock rows, GPT rows follow stock Codex's default");
  });

  it("falls back to shipped defaults without stock rows", () => {
    setCodexStockModelsForTests(null);
    const rows = withCodexSignInRows([]);
    const slugs = rows.map((row) => row.slug);
    assert.ok(slugs.includes("gpt-6-astra"), slugs.join(", "));
    assert.ok(!slugs.includes("gpt-9-sol"));
    for (const row of rows) {
      assert.deepEqual(
        row.supported_reasoning_levels.map((level) => level.effort),
        ["low", "medium", "high", "xhigh"],
        `${row.slug} keeps Codex's Extra high tier without a stock row`,
      );
    }
  });

  describe("plan coverage", () => {
    const coverage = (slugs, clientVersion = "9.2.0") => ({ slugs: new Set(slugs), clientVersion });

    it("labels only GPT rows the sign-in doesn't serve, keeping stock text elsewhere", () => {
      const rows = parseCodexCatalogModels(DEBUG_MODELS);
      setCodexStockModelsForTests(rows, "9.2.0");
      try {
        const stockSol = rows.find((row) => row.slug === "gpt-9-sol");
        const stockAstra = rows.find((row) => row.slug === "gpt-9-astra");
        const signedIn = coverage(["gpt-9-sol"]);
        const built = withCodexSignInRows([], [], signedIn);
        const sol = built.find((row) => row.slug === "gpt-9-sol");
        const astra = built.find((row) => row.slug === "gpt-9-astra");
        assert.equal(sol.description, stockSol.description);
        assert.equal(astra.description, `${CODEX_GPT_FIREWORKS_BILLED_NOTE} ${stockAstra.description}`);
        assert.deepEqual(withCodexSignInRows(built, built, signedIn), built, "a re-on doesn't stack the note");
        assert.equal(hasStaleCodexBundledMetadata(built, signedIn), false, "no upgrade re-on loop");
        assert.equal(hasStaleCodexBundledMetadata(built, coverage(["gpt-9-sol", "gpt-9-astra"])), true);

        const unknown = withCodexSignInRows([], [], null);
        assert.ok(unknown.every((row) => !row.description.includes("Fireworks")), "no list, stock text");
        const olderFetch = withCodexSignInRows([], [], coverage(["gpt-9-sol"], "9.1.0"));
        assert.equal(olderFetch.find((row) => row.slug === "gpt-9-astra").description, stockAstra.description,
          "a list fetched by an older Codex may just predate the model");
      } finally {
        setCodexStockModelsForTests(null);
      }
    });

    it("labels an uncovered fallback row and still knows it as a sign-in row", () => {
      setCodexStockModelsForTests(null);
      const [fallback] = withCodexSignInRows([]);
      assert.match(fallback.description, /paid by your Codex sign-in/);
      assert.equal(codexPlanCoverageOf(fallback.slug, coverage([]), ""), "unknown", "no bundled version, no claim");

      // A bundled list with no GPT rows still has a version, so fallback rows can be uncovered.
      setCodexStockModelsForTests([nativeRow("o-example", 1)], "9.2.0");
      try {
        const built = withCodexSignInRows([], [], coverage([]));
        const [labelled] = built;
        assert.equal(labelled.slug, fallback.slug);
        assert.equal(labelled.description, CODEX_GPT_FIREWORKS_BILLED_NOTE);
        assert.deepEqual(withCodexSignInRows(built, built, coverage([])), built, "a re-on keeps the rows");
        const legacy = { ...labelled };
        delete legacy.nexus_bundled_default_reasoning_level;
        assert.equal(isCodexFireworksPickerRow(legacy), false);
        const [covered] = withCodexSignInRows([], [], coverage([fallback.slug]));
        assert.match(covered.description, /paid by your Codex sign-in/);

        assert.equal(hasStaleCodexBundledMetadata(built, coverage([])), false, "no upgrade re-on loop");
        assert.equal(hasStaleCodexBundledMetadata(built, coverage([fallback.slug])), true, "a stale note is cleared");
        const unlabelled = withCodexSignInRows([], [], null);
        assert.equal(hasStaleCodexBundledMetadata(unlabelled, coverage([])), true, "a missing note is added");
        assert.equal(hasStaleCodexBundledMetadata(unlabelled, null), false);
      } finally {
        setCodexStockModelsForTests(null);
      }
    });

    it("labels a selected fallback GPT row outside the bundled list", () => {
      setCodexStockModelsForTests(parseCodexCatalogModels(DEBUG_MODELS), "9.2.0");
      try {
        const slug = "gpt-6-astra";
        assert.ok(isCodexOpenaiModelSlug(slug) && !withCodexSignInRows([]).some((row) => row.slug === slug));
        const [selected] = addCodexSelectedModel([], null, slug, coverage(["gpt-9-sol"]));
        assert.equal(selected.description, CODEX_GPT_FIREWORKS_BILLED_NOTE);
        const [plain] = addCodexSelectedModel([], null, slug, coverage([slug]));
        assert.match(plain.description, /paid by your Codex sign-in/);

        const signedIn = coverage(["gpt-9-sol"]);
        const before = withCodexSignInRows(addCodexSelectedModel(withCodexSignInRows([], [], signedIn), null, slug, signedIn), [], signedIn);
        assert.equal(hasStaleCodexBundledMetadata(before, signedIn), false);
        const gained = coverage(["gpt-9-sol", slug]);
        assert.equal(hasStaleCodexBundledMetadata(before, gained), true, "the plan gained the selected model");
        const after = withCodexSignInRows(before, before, gained);
        assert.match(after.find((row) => row.slug === slug).description, /paid by your Codex sign-in/);
        assert.equal(hasStaleCodexBundledMetadata(after, gained), false);
      } finally {
        setCodexStockModelsForTests(null);
      }
    });

    it("drops a stock row's note once the stock cache is lost", () => {
      const rows = parseCodexCatalogModels(DEBUG_MODELS);
      const signedIn = coverage(["gpt-9-sol"]);
      setCodexStockModelsForTests(rows, "9.2.0");
      let built;
      try {
        built = withCodexSignInRows([], [], signedIn);
      } finally {
        setCodexStockModelsForTests(null);
      }
      const stockAstra = rows.find((row) => row.slug === "gpt-9-astra");
      assert.equal(built.find((row) => row.slug === "gpt-9-astra").description, `${CODEX_GPT_FIREWORKS_BILLED_NOTE} ${stockAstra.description}`);
      assert.equal(hasStaleCodexBundledMetadata(built, signedIn), true, "coverage is unknown without the bundled version");
      const rebuilt = withCodexSignInRows(built, built, signedIn);
      assert.equal(rebuilt.find((row) => row.slug === "gpt-9-astra").description, stockAstra.description);
      assert.equal(hasStaleCodexBundledMetadata(rebuilt, signedIn), false);
    });

    it("keeps the bundled list's Codex version in the cache", async () => {
      await withTempHome("codex-stock-version-cache-", async (home) => {
        const saved = { HOME: process.env.HOME, cacheDir: process.env.NEXUS_CACHE_DIR };
        process.env.HOME = home;
        process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
        try {
          const rows = parseCodexCatalogModels(DEBUG_MODELS);
          writeBundledCodexStockCache(rows, "9.2.0");
          setCodexStockModelsForTests(undefined);
          assert.equal(cachedCodexStockModels().length, rows.length);
          assert.equal(cachedCodexStockVersion(), "9.2.0");
          writeBundledCodexStockCache(rows);
          setCodexStockModelsForTests(undefined);
          assert.equal(cachedCodexStockVersion(), "", "an unread version stays unknown");
        } finally {
          setCodexStockModelsForTests(null);
          for (const [key, value] of [["HOME", saved.HOME], ["NEXUS_CACHE_DIR", saved.cacheDir]]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
      });
    });

    it("says why there is no note when Codex's account list is unusable, with NEXUS_DEBUG=1", async () => {
      await withTempHome("nexus-plan-coverage-debug-", async (home) => {
        const dir = path.join(home, ".codex");
        await mkdir(dir, { recursive: true });
        const lines = [];
        const write = process.stderr.write;
        const savedDebug = process.env.NEXUS_DEBUG;
        process.env.NEXUS_DEBUG = "1";
        process.stderr.write = (chunk) => {
          lines.push(String(chunk));
          return true;
        };
        try {
          assert.equal(readCodexPlanCoverage(dir), null);
          assert.deepEqual(lines, [], "a missing file is the normal no-sign-in case");
          await writeFile(path.join(dir, "models_cache.json"), "{not json");
          assert.equal(readCodexPlanCoverage(dir), null);
          await writeFile(path.join(dir, "models_cache.json"), JSON.stringify({ models: [] }));
          assert.equal(readCodexPlanCoverage(dir), null);
        } finally {
          process.stderr.write = write;
          if (savedDebug === undefined) delete process.env.NEXUS_DEBUG;
          else process.env.NEXUS_DEBUG = savedDebug;
        }
        assert.equal(lines.length, 2);
        assert.match(lines[0], /models_cache\.json is not valid JSON/);
        assert.match(lines[1], /models_cache\.json lists no models/);
      });
    });

    it("caps the version text it scans", () => {
      assert.equal(codexVersionCore(`${"1".repeat(100_000)} 9.2.0`), "");
      assert.equal(codexVersionCore("codex-cli 9.2.0"), "9.2.0");
    });

    it("reads Codex's account list and degrades to unknown on anything unusable", async () => {
      await withTempHome("nexus-plan-coverage-", async (home) => {
        const dir = path.join(home, ".codex");
        await mkdir(dir, { recursive: true });
        assert.equal(readCodexPlanCoverage(dir), null, "no file");
        await writeFile(path.join(dir, "models_cache.json"), "{not json");
        assert.equal(readCodexPlanCoverage(dir), null, "bad JSON");
        await writeFile(path.join(dir, "models_cache.json"), JSON.stringify({ client_version: "9.2.0", models: [] }));
        assert.equal(readCodexPlanCoverage(dir), null, "empty list");
        await writeFile(path.join(dir, "models_cache.json"), JSON.stringify({
          client_version: "9.2.0-alpha.1", models: [{ slug: "gpt-9-sol" }, { slug: "gpt-hidden", visibility: "hide" }, {}],
        }));
        const read = readCodexPlanCoverage(dir);
        assert.deepEqual([...read.slugs], ["gpt-9-sol", "gpt-hidden"]);
        assert.equal(read.clientVersion, "9.2.0-alpha.1");
        assert.equal(codexPlanCoverageOf("gpt-9-astra", read, "9.2.0-alpha.1"), "uncovered");
        assert.equal(codexPlanCoverageOf("gpt-9-astra", read, "9.1.0"), "uncovered");
        assert.equal(codexPlanCoverageOf("gpt-9-astra", read, "codex-cli 9.2.0"), "unknown", "another build of 9.2.0");
        assert.equal(codexPlanCoverageOf("gpt-9-astra", { ...read, clientVersion: "9.2.0" }, "9.2.0-alpha.2"), "unknown");
        assert.equal(codexPlanCoverageOf("gpt-9-sol", read, "9.3.0"), "covered");
        assert.equal(codexPlanCoverageOf("gpt-9-astra", read, "9.3.0"), "unknown");
      });
    });

    it("reads Codex's account list only as a small regular file", { skip: process.platform === "win32" }, async () => {
      await withTempHome("nexus-plan-coverage-file-", async (home) => {
        const dir = path.join(home, ".codex");
        const file = path.join(dir, "models_cache.json");
        await mkdir(dir, { recursive: true });
        const list = JSON.stringify({ client_version: "9.2.0", models: [{ slug: "gpt-9-sol" }] });
        const elsewhere = path.join(home, "elsewhere.json");
        await writeFile(elsewhere, list);
        await symlink(elsewhere, file);
        assert.equal(readCodexPlanCoverage(dir), null, "a symlink isn't followed");
        await rm(file);
        execFileSync("mkfifo", [file]);
        assert.equal(readCodexPlanCoverage(dir), null, "a FIFO doesn't block");
        await rm(file);
        await writeFile(file, " ".repeat(8 * 1024 * 1024 + 1));
        assert.equal(readCodexPlanCoverage(dir), null, "an oversized file isn't read");
        await writeFile(file, list);
        assert.deepEqual([...readCodexPlanCoverage(dir).slugs], ["gpt-9-sol"]);
      });
    });
  });

  it("adopts the first bundled default without losing a customized fallback effort", () => {
    setCodexStockModelsForTests(null);
    const [fallback] = withCodexSignInRows([]);
    assert.equal(fallback.default_reasoning_level, "medium");
    assert.equal(fallback.nexus_bundled_default_reasoning_level, "medium");
    const legacy = { ...fallback };
    delete legacy.nexus_bundled_default_reasoning_level;
    const bundled = nativeRow(fallback.slug, 1, {
      default_reasoning_level: "high",
      supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
    });
    setCodexStockModelsForTests([bundled]);
    try {
      for (const row of [fallback, legacy]) {
        const [updated] = withCodexSignInRows([row]);
        assert.equal(updated.default_reasoning_level, "high");
        assert.equal(updated.nexus_bundled_default_reasoning_level, "high");
        const [customized] = withCodexSignInRows([{ ...row, default_reasoning_level: "xhigh" }]);
        assert.equal(customized.default_reasoning_level, "xhigh");
        assert.equal(customized.nexus_bundled_default_reasoning_level, "high");
      }
    } finally {
      setCodexStockModelsForTests(null);
    }
  });

  it("reads x.y.z out of codex --version output", () => {
    assert.equal(codexVersionCore("codex-cli 0.169.0-alpha.11.1\n"), "0.169.0");
    assert.equal(codexVersionCore("codex-cli 0.163.0"), "0.163.0");
    assert.equal(codexVersionCore("codex: not a version"), "");
    assert.equal(codexVersionCore(undefined), "");
  });

  it("probes with the newer codex, keeping the command on a tie or an unreadable version", async () => {
    const pick = (cli, app, versions) => pickCodexProbeCommand(cli, app, {
      version: async (bin) => versions[bin] ?? "",
    });
    assert.equal(await pick("/cli", "/app", { "/cli": "codex-cli 0.163.0", "/app": "codex-cli 0.169.0-alpha.11.1" }), "/app");
    assert.equal(await pick("/cli", "/app", { "/cli": "codex-cli 0.170.0", "/app": "codex-cli 0.169.0-alpha.11.1" }), "/cli");
    assert.equal(await pick("/cli", "/app", { "/cli": "codex-cli 0.169.0", "/app": "codex-cli 0.169.0-alpha.11.1" }), "/cli", "prereleases of one version tie");
    assert.equal(await pick("/cli", "/app", { "/cli": "codex-cli 0.169.0", "/app": "codex-cli 0.169.0" }), "/cli");
    assert.equal(await pick("/cli", "/app", { "/cli": "codex-cli 0.169.0" }), "/cli", "app version unreadable");
    assert.equal(await pick("/cli", "/app", { "/app": "codex-cli 0.150.0" }), "/cli", "command version unreadable");
    assert.equal(await pick("/cli", "/app", { "/app": "codex-cli 0.170.0" }), "/cli", "unreadable command is kept even against a newer app");
    assert.equal(await pick("/cli", "/app", {}), "/cli", "neither readable");
    let asked = 0;
    const counted = { version: async () => { asked += 1; return ""; } };
    assert.equal(await pickCodexProbeCommand("/cli", "", counted), "/cli");
    assert.equal(await pickCodexProbeCommand("", "/app", counted), "/app");
    assert.equal(await pickCodexProbeCommand("", "", counted), "");
    assert.equal(asked, 0, "one candidate needs no version check");
  });

  it("logs which codex the probe picked and both versions, never a path", async () => {
    const cli = "/Users/example-user/.local/bin/codex";
    const app = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
    const run = async (versions, candidates = [cli, app]) => {
      const lines = [];
      await pickCodexProbeCommand(...candidates, { version: async (bin) => versions[bin] ?? "", log: (line) => lines.push(line) });
      return lines;
    };
    assert.deepEqual(
      await run({ [cli]: "codex-cli 0.163.0", [app]: "codex-cli 0.169.0-alpha.11.1" }),
      ["codex model probe: ChatGPT app codex (command 0.163.0, app 0.169.0)"],
    );
    assert.deepEqual(await run({}), ["codex model probe: codex command (command version unreadable, app version unreadable)"]);
    assert.deepEqual(await run({}, [cli, ""]), ["codex model probe: codex command (only one installed)"]);
    assert.deepEqual(await run({}, ["", ""]), ["codex model probe: no codex found"]);
    assert.deepEqual(
      await run({ [CODEX_NPM_ENTRY]: "codex-cli 0.170.0", [app]: "codex-cli 0.169.0" }, [CODEX_NPM_ENTRY, app]),
      ["codex model probe: npm codex (command 0.170.0, app 0.169.0)"],
      "the npm install is named as such",
    );
    assert.deepEqual(await run({}, [CODEX_NPM_ENTRY, ""]), ["codex model probe: npm codex (only one installed)"]);
    for (const line of [...await run({ [cli]: "codex-cli 0.170.0" }), ...await run({}, ["", app])]) {
      assert.ok(!line.includes("/"), `no path in: ${line}`);
    }
  });

  it("never lets a throwing logger change the pick", async () => {
    const log = () => { throw new Error("logger unavailable"); };
    assert.equal(await pickCodexProbeCommand("/cli", "", { log }), "/cli");
    assert.equal(await pickCodexProbeCommand("/cli", "/app", {
      log,
      version: async (bin) => (bin === "/app" ? "codex-cli 0.169.0" : "codex-cli 0.163.0"),
    }), "/app");
  });

  it("compares the simulated Windows app's codex with an npm install and falls back to it", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-windows-npm-", async (home) => {
      const app = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", "0123456789abcdef", "codex.exe");
      await mkdir(path.dirname(app), { recursive: true, mode: 0o755 });
      await writeFile(app, "synthetic");
      const resolverOptions = { platform: "win32", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } };
      const prefix = path.join(home, "AppData", "Roaming", "npm");
      const native = npmFixturePaths(prefix, "win32").bin;
      const label = (bin) => (bin === app ? "app" : bin === native ? "npm" : "exe");
      const probe = async ({ npm, versions, rowsFor }) => {
        const calls = [];
        if (npm) await writeNpmFixture(prefix, "win32");
        else await rm(native, { force: true });
        const rows = await readStockCatalog({
          home,
          resolverOptions,
          version: async (bin) => versions[label(bin)] ?? "",
          run: async (args, _probeHome, bin) => {
            calls.push(`${label(bin)} ${args.join(" ") || "unexpected"}`);
            return rowsFor(label(bin), args);
          },
        });
        return { slugs: rows.map((row) => row.slug), calls };
      };
      const only = (who) => (bin, args) => (bin === who && args.includes("--bundled") ? [{ slug: `gpt-${who}` }] : []);

      assert.deepEqual(await probe({ npm: true, versions: { app: "codex-cli 0.169.0", npm: "codex-cli 0.170.0" }, rowsFor: only("npm") }), {
        slugs: ["gpt-npm"],
        calls: ["npm --bundled"],
      }, "a newer npm install wins");
      assert.deepEqual(await probe({ npm: true, versions: { app: "codex-cli 0.169.0", npm: "codex-cli 0.163.0" }, rowsFor: only("npm") }), {
        slugs: ["gpt-npm"],
        calls: ["app --bundled", "npm --bundled"],
      }, "the npm install backs up a failed app probe");
      assert.deepEqual(await probe({ npm: false, versions: {}, rowsFor: () => [] }), {
        slugs: [],
        calls: ["app --bundled"],
      }, "with no npm install there is no placeholder command to run");

      // A native executable in the global npm directory is a candidate too.
      const exe = path.join(home, "AppData", "Roaming", "npm", "codex.exe");
      await mkdir(path.dirname(exe), { recursive: true, mode: 0o755 });
      await writeFile(exe, "synthetic");
      assert.deepEqual(await probe({ npm: true, versions: { exe: "codex-cli 0.170.0", app: "codex-cli 0.169.0" }, rowsFor: only("npm") }), {
        slugs: ["gpt-npm"],
        calls: ["exe --bundled", "app --bundled", "npm --bundled"],
      }, "a broken codex.exe still falls back to the npm install");
      assert.deepEqual(await probe({ npm: true, versions: { exe: "codex-cli 0.163.0", npm: "codex-cli 0.170.0", app: "codex-cli 0.169.0" }, rowsFor: only("npm") }), {
        slugs: ["gpt-npm"],
        calls: ["npm --bundled"],
      }, "a codex.exe doesn't hide a newer npm install");
    });
  });

  it("gives the probe one time budget, however many candidates there are", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-budget-", async (home) => {
      const binDir = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin");
      for (const [dir, seconds] of [["aaaa000000000001", 1_000], ["bbbb000000000002", 2_000], ["cccc000000000003", 3_000]]) {
        await mkdir(path.join(binDir, dir), { recursive: true, mode: 0o755 });
        await writeFile(path.join(binDir, dir, "codex.exe"), "synthetic");
        await utimes(path.join(binDir, dir, "codex.exe"), seconds, seconds);
      }
      let clock = 0;
      const calls = [];
      const rows = await readStockCatalog({
        home,
        resolverOptions: { platform: "win32", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } },
        version: async () => "",
        now: () => clock,
        // Every attempt hangs until its timeout.
        run: async (args, _probeHome, bin, _stockCommand, timeoutMs) => {
          calls.push([path.basename(path.dirname(bin)), args.join(" "), timeoutMs]);
          clock += timeoutMs;
          return [];
        },
      });
      assert.deepEqual(rows, []);
      assert.deepEqual(calls, [
        ["cccc000000000003", "--bundled", 10_000],
        ["bbbb000000000002", "--bundled", 10_000],
      ]);
    });
  });

  it("tries the other codex after one times out", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-hung-", async (home) => {
      const cli = path.join(home, ".npm-global", "bin", "codex");
      const app = path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      for (const bin of [cli, app]) {
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
        await writeFile(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      }
      let clock = 0;
      const calls = [];
      const rows = await readStockCatalog({
        ...noHostCodex(home),
        now: () => clock,
        version: async () => "",
        run: async (args, _probeHome, bin, _stockCommand, timeoutMs) => {
          const who = bin === cli ? "cli" : "app";
          calls.push(`${who} ${args.join(" ") || "unexpected"}`);
          if (who === "cli") {
            clock += timeoutMs; // hangs until its timeout
            return [];
          }
          return args.length ? [{ slug: "gpt-example-bundled" }] : [];
        },
      });
      assert.deepEqual(rows.map((row) => row.slug), ["gpt-example-bundled"]);
      assert.deepEqual(calls, ["cli --bundled", "app --bundled"]);
    });
  });

  it("falls back when a bundled catalog probe ignores SIGTERM", {
    skip: process.platform === "win32",
    timeout: 10_000,
  }, async () => {
    await withTempHome("codex-probe-stubborn-catalog-", async (home) => {
      const cli = path.join(home, ".local", "bin", "codex");
      const fallback = path.join(home, ".npm-global", "bin", "codex");
      const started = path.join(home, "catalog-started");
      for (const bin of [cli, fallback]) {
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      }
      await writeFile(cli, `#!/bin/sh
[ "$*" = "debug models --bundled" ] || exit 1
trap '' TERM
printf 'started' > ${JSON.stringify(started)}
exec /bin/sleep 15
`, { mode: 0o755 });
      await writeFile(fallback, "#!/bin/sh\nprintf '%s' '{\"models\":[{\"slug\":\"gpt-example-bundled\"}]}'\n", { mode: 0o755 });
      let clock = 0;
      const rows = await readStockCatalog({
        ...noHostCodex(home),
        now: () => clock++ === 0 ? 0 : 19_000,
        version: async () => "",
      });
      assert.equal(await readFile(started, "utf8"), "started");
      assert.deepEqual(rows, [{ slug: "gpt-example-bundled" }]);
    });
  });

  it("reads each codex's version once", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-version-once-", async (home) => {
      const app = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", "0123456789abcdef", "codex.exe");
      await mkdir(path.dirname(app), { recursive: true, mode: 0o755 });
      await writeFile(app, "synthetic");
      const exe = path.join(home, "AppData", "Roaming", "npm", "codex.exe");
      await mkdir(path.dirname(exe), { recursive: true, mode: 0o755 });
      await writeFile(exe, "synthetic");
      const { bin: native } = await writeNpmFixture(path.join(home, "AppData", "Roaming", "npm"), "win32");
      const asked = [];
      await readStockCatalog({
        home,
        resolverOptions: { platform: "win32", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } },
        version: async (bin) => {
          asked.push(bin === app ? "app" : bin === native ? "npm" : "exe");
          return bin === native ? "codex-cli 0.170.0" : "codex-cli 0.163.0";
        },
        run: async () => [{ slug: "gpt-example" }],
      });
      assert.deepEqual(asked.toSorted(), ["app", "exe", "npm"]);
    });
  });

  it("falls back to an older simulated Windows app copy when the newest won't run", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-windows-older-", async (home) => {
      const copy = (dir) => path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", dir, "codex.exe");
      for (const [dir, seconds] of [["aaaa000000000001", 1_000], ["bbbb000000000002", 2_000]]) {
        await mkdir(path.dirname(copy(dir)), { recursive: true, mode: 0o755 });
        await writeFile(copy(dir), "synthetic");
        await utimes(copy(dir), seconds, seconds);
      }
      const resolverOptions = { platform: "win32", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } };
      assert.deepEqual(chatgptAppCodexCommands(home, resolverOptions), [copy("bbbb000000000002"), copy("aaaa000000000001")]);
      const label = (bin) => (bin === copy("bbbb000000000002") ? "newest" : bin === copy("aaaa000000000001") ? "older" : bin);
      const calls = [];
      const rows = await readStockCatalog({
        home,
        resolverOptions,
        version: async () => "",
        run: async (args, _probeHome, bin) => {
          calls.push(`${label(bin)} ${args.join(" ") || "unexpected"}`);
          return label(bin) === "older" ? [{ slug: "gpt-example-older" }] : [];
        },
      });
      assert.deepEqual(rows.map((row) => row.slug), ["gpt-example-older"]);
      assert.deepEqual(calls, ["newest --bundled", "older --bundled"]);
    });
  });

  it("launches the probe with the codex it picked", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-launch-", async (home) => {
      const app = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", "0123456789abcdef", "codex.exe");
      await mkdir(path.dirname(app), { recursive: true, mode: 0o755 });
      await writeFile(app, "synthetic");
      const launched = [];
      // The real runDebugModels runs whatever this returns; record which codex
      // it was asked for, then print a one-row catalog.
      const stockCommand = (args, { bin }) => {
        if (args[0] === "debug") launched.push(bin);
        return [process.execPath, ["-e", "console.log(JSON.stringify({ models: [{ slug: 'gpt-example-launched' }] }))"]];
      };
      const rows = await readStockCatalog({
        home,
        resolverOptions: { platform: "win32", env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } },
        stockCommand,
        version: async () => "",
      });
      assert.deepEqual(rows.map((row) => row.slug), ["gpt-example-launched"]);
      assert.deepEqual(launched, [app]);
    });
  });

  it("skips the probe with NEXUS_CODEX_MODEL_PROBE=0 and keeps the cached list", async () => {
    await withTempHomeEnv("codex-probe-off-", async (home) => {
      const names = ["NEXUS_CODEX_MODEL_PROBE", "NEXUS_TEST_CODEX_MODELS", "NEXUS_CACHE_DIR", "NEXUS_TEST"];
      const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
      try {
        // Whatever the runner set: read fixtures, never a real codex, start
        // with the probe on, and write only under the temp home.
        process.env.NEXUS_TEST = "1";
        delete process.env.NEXUS_CODEX_MODEL_PROBE;
        process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
        process.env.NEXUS_TEST_CODEX_MODELS = JSON.stringify({ models: [nativeRow("gpt-example-cached", 1)] });
        assert.equal(await refreshCodexStockModels({ home }), true);
        process.env.NEXUS_TEST_CODEX_MODELS = JSON.stringify(DEBUG_MODELS);
        process.env.NEXUS_CODEX_MODEL_PROBE = "0";
        assert.equal(await refreshCodexStockModels({ home }), false);
        setCodexStockModelsForTests(undefined);
        assert.deepEqual(cachedCodexStockModels().map((row) => row.slug), ["gpt-example-cached"], "the cached list survives");
        delete process.env.NEXUS_CODEX_MODEL_PROBE;
        assert.equal(await refreshCodexStockModels({ home }), true);
        assert.deepEqual(cachedCodexStockModels().map((row) => row.slug), ["gpt-9-astra", "gpt-9-sol", "o-example"]);
      } finally {
        for (const name of names) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
      }
    });
  });

  it("prefers the newest version across three trusted CLI installs", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-third-cli-", async (home) => {
      const versions = new Map();
      for (const [prefix, version] of [[".local", "0.169.0"], [".npm-global", "0.170.0"], [".volta", "0.171.0"]]) {
        const bin = path.join(home, prefix, "bin", "codex");
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
        await writeFile(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        versions.set(bin, version);
      }
      const probe = (empty = "") => readStockCatalog({
        ...noHostCodex(home),
        version: async (bin) => versions.get(bin),
        run: async (_args, _probeHome, bin) => versions.get(bin) === empty ? [] : [{ slug: versions.get(bin) }],
      });
      assert.deepEqual(await probe(), [{ slug: "0.171.0" }]);
      assert.deepEqual(await probe("0.171.0"), [{ slug: "0.170.0" }]);
    });
  });

  it("reads the catalog when a secondary version probe ignores SIGTERM", {
    skip: process.platform === "win32",
    timeout: 10_000,
  }, async () => {
    await withTempHome("codex-probe-stubborn-version-", async (home) => {
      const cli = path.join(home, ".local", "bin", "codex");
      const secondary = path.join(home, ".npm-global", "bin", "codex");
      const started = path.join(home, "version-started");
      for (const bin of [cli, secondary]) {
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      }
      await writeFile(cli, "#!/bin/sh\nprintf 'codex-cli 0.169.0\\n'\n", { mode: 0o755 });
      await writeFile(secondary, `#!/bin/sh
[ "$1" = "--version" ] || exit 1
trap '' TERM
printf 'started' > ${JSON.stringify(started)}
exec /bin/sleep 15
`, { mode: 0o755 });
      const rows = await readStockCatalog({
        ...noHostCodex(home),
        run: async (_args, _probeHome, bin) => bin === cli ? [{ slug: "gpt-example-bundled" }] : [],
      });
      assert.equal(await readFile(started, "utf8"), "started");
      assert.deepEqual(rows, [{ slug: "gpt-example-bundled" }]);
    });
  });

  it("falls back to the other codex when the newer one lists nothing", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-probe-fallback-", async (home) => {
      const cli = path.join(home, ".npm-global", "bin", "codex");
      const app = path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      for (const bin of [cli, app]) {
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
        await writeFile(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      }
      const label = (bin) => (bin === cli ? "cli" : bin === app ? "app" : bin);
      const run = async (rowsFor) => {
        const calls = [];
        const rows = await readStockCatalog({
          ...noHostCodex(home),
          version: async (bin) => (bin === app ? "codex-cli 0.169.0" : "codex-cli 0.163.0"),
          run: async (args, _probeHome, bin) => {
            calls.push(`${label(bin)} ${args.join(" ") || "unexpected"}`);
            return rowsFor(label(bin), args);
          },
        });
        return { slugs: rows.map((row) => row.slug), calls };
      };
      assert.deepEqual(await run((bin, args) => (bin === "cli" && args.includes("--bundled") ? [{ slug: "gpt-example-cli" }] : [])), {
        slugs: ["gpt-example-cli"],
        calls: ["app --bundled", "cli --bundled"],
      });
      assert.deepEqual(await run((bin, args) => (bin === "app" && args.length ? [{ slug: "gpt-example-bundled" }] : [])), {
        slugs: ["gpt-example-bundled"],
        calls: ["app --bundled"],
      });
      assert.deepEqual(await run(() => []), {
        slugs: [],
        calls: ["app --bundled", "cli --bundled"],
      });
    });
  });

  it("probes only a trusted machine-wide macOS ChatGPT app", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-chatgpt-app-", async (home) => {
      const root = path.join(home, "root");
      const bundled = (dir) => path.join(dir, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      assert.equal(chatgptAppCodexCommand(home, { platform: "darwin", root }), "");

      await mkdir(path.dirname(bundled(home)), { recursive: true, mode: 0o755 });
      await writeFile(bundled(home), "#!/bin/sh\n", { mode: 0o644 });
      assert.equal(chatgptAppCodexCommand(home, { platform: "darwin", root }), "", "not executable");
      await chmod(bundled(home), 0o755);
      assert.equal(chatgptAppCodexCommand(home, { platform: "darwin", root }), "", "per-user bundles are not verified");
      const calls = [];
      const probe = () => readStockCatalog({
        home,
        resolverOptions: { platform: "darwin", root },
        run: async (_args, _probeHome, bin) => {
          calls.push(bin);
          return [{ slug: "gpt-example-bundled" }];
        },
      });
      assert.deepEqual(await probe(), []);
      assert.deepEqual(calls, []);

      await mkdir(path.dirname(bundled(root)), { recursive: true, mode: 0o755 });
      await writeFile(bundled(root), "#!/bin/sh\n", { mode: 0o755 });
      assert.equal(chatgptAppCodexCommand(home, { platform: "darwin", root }), bundled(root), "/Applications first");
      assert.deepEqual(await probe(), [{ slug: "gpt-example-bundled" }]);
      assert.deepEqual(calls, [bundled(root)]);
      await chmod(path.join(root, "Applications"), 0o777);
      assert.equal(chatgptAppCodexCommand(home, { platform: "darwin", root }), "", "world-writable Applications rejected");
      assert.equal(chatgptAppCodexCommand(home, { platform: "linux", root }), "", "macOS only");
    });
  });

  it("trusts a macOS Applications directory writable only by root and admin", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-app-admin-owner-", async (root) => {
      const apps = path.join(root, "Applications");
      const bin = path.join(apps, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, "", { mode: 0o755 });
      const user = process.getuid() || 501;
      const uid = t.mock.method(process, "getuid", () => user);
      const adminDir = { uid: 0, gid: 80, mode: 0o40775 };
      const mocks = ["statSync", "lstatSync"].map((method) => {
        const original = fs[method];
        return t.mock.method(fs, method, (file, ...args) => {
          const info = original(file, ...args);
          return file === apps ? Object.assign(info, adminDir) : info;
        });
      });
      syncBuiltinESMExports();
      try {
        const resolverOptions = { platform: "darwin", root };
        const find = () => chatgptAppCodexCommand(root, resolverOptions);
        assert.equal(find(), bin);
        assert.deepEqual(codexDesktopApps(root, resolverOptions), [bin]);
        const rows = [{ slug: "gpt-example-bundled" }];
        const run = t.mock.fn(async () => rows);
        const probe = () => readStockCatalog({ home: root, resolverOptions, run });
        assert.deepEqual(await probe(), rows);
        assert.equal(run.mock.calls[0].arguments[2], bin);
        for (const [reason, overrides] of [
          ["another group", { gid: 81 }],
          ["the invoking user", { uid: user }],
          ["everyone", { mode: 0o40777 }],
        ]) {
          Object.assign(adminDir, { uid: 0, gid: 80, mode: 0o40775 }, overrides);
          assert.equal(find(), "", `rejects Applications writable by ${reason}`);
          assert.deepEqual(codexDesktopApps(root, resolverOptions), [""]);
          assert.deepEqual(await probe(), []);
        }
        assert.equal(run.mock.callCount(), 1);

        const cli = path.join(apps, ".local", "bin", "codex");
        await mkdir(path.dirname(cli), { recursive: true, mode: 0o755 });
        await writeFile(cli, "", { mode: 0o755 });
        Object.assign(adminDir, { uid: 0, gid: 80, mode: 0o40775 });
        const linux = { platform: "linux", root };
        const findCli = (resolverOptions) => installedCodexVersion({
          env: {}, command: cli, resolverOptions, version: async () => "0.172.0",
        });
        const originalUserInfo = t.mock.method(os, "userInfo", () => ({ homedir: apps }));
        try {
          assert.equal(await findCli(resolverOptions), "0.172.0", "Darwin also trusts an admin-writable anchor");
          assert.equal(await findCli(linux), "", "Linux does not grant special trust to gid 80");
          adminDir.mode = 0o40755;
          assert.equal(await findCli(linux), "0.172.0", "Linux accepts the same install without group write");
        } finally {
          originalUserInfo.mock.restore();
        }
      } finally {
        for (const mock of mocks) mock.mock.restore();
        uid.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });

  it("uses a Homebrew Codex launcher only when its cask target is trusted", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-homebrew-", async (home) => {
      const prefix = path.join(home, "opt", "homebrew");
      const launcher = path.join(prefix, "bin", "codex");
      const target = path.join(prefix, "Caskroom", "codex", "example-version", "bin", "codex");
      const project = path.join(home, "project", "codex");
      for (const file of [target, project]) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await writeFile(file, "", { mode: 0o755 });
      }
      await mkdir(path.dirname(launcher), { recursive: true, mode: 0o755 });
      const calls = [];
      const probe = () => readStockCatalog({
        ...noHostCodex(home),
        run: async (_args, _probeHome, bin) => {
          calls.push(bin);
          return [{ slug: "gpt-example-brew" }];
        },
      });
      await symlink(project, launcher);
      assert.deepEqual(await probe(), []);
      await rm(launcher);
      await symlink(target, launcher);
      await chmod(target, 0o775);
      assert.deepEqual(await probe(), []);
      await chmod(target, 0o755);
      assert.deepEqual(await probe(), [{ slug: "gpt-example-brew" }]);
      assert.deepEqual(calls, [target]);
    });
  });

  it("trusts Homebrew directories owned by the user and writable by admin, and reports a skipped install", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-homebrew-admin-", async (home) => {
      const prefix = path.join(home, "opt", "homebrew");
      const launcher = path.join(prefix, "bin", "codex");
      const target = path.join(prefix, "Caskroom", "codex", "example-version", "codex");
      const local = path.join(home, ".local", "bin");
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      await writeFile(target, "", { mode: 0o755 });
      await mkdir(path.dirname(launcher), { recursive: true, mode: 0o755 });
      await mkdir(local, { recursive: true, mode: 0o755 });
      await symlink(target, launcher);
      const user = process.getuid() || 501;
      const uid = t.mock.method(process, "getuid", () => user);
      const adminDir = { uid: user, gid: 80, mode: 0o40775 };
      const adminDirs = new Set([prefix, path.dirname(launcher), path.join(prefix, "Caskroom"), path.join(prefix, "Caskroom", "codex"), local]);
      const mocks = ["statSync", "lstatSync"].map((method) => {
        const original = fs[method];
        return t.mock.method(fs, method, (file, ...args) => {
          const info = original(file, ...args);
          return adminDirs.has(file) ? Object.assign(info, adminDir) : info;
        });
      });
      syncBuiltinESMExports();
      try {
        const calls = [];
        const probe = () => readStockCatalog({
          ...noHostCodex(home),
          run: async (_args, _probeHome, bin) => {
            calls.push(bin);
            return [{ slug: "gpt-example-brew" }];
          },
        });
        assert.deepEqual(await probe(), [{ slug: "gpt-example-brew" }]);
        assert.deepEqual(calls, [target]);
        assert.equal(codexProbeSkippedUntrusted(), 0);
        for (const [reason, overrides] of [
          ["another group", { gid: 81 }],
          ["another user", { uid: user + 1 }],
          ["everyone", { mode: 0o40777 }],
        ]) {
          Object.assign(adminDir, { uid: user, gid: 80, mode: 0o40775 }, overrides);
          assert.deepEqual(await probe(), [], `rejects Homebrew directories writable by ${reason}`);
          assert.equal(codexProbeSkippedUntrusted(), 1);
        }
        Object.assign(adminDir, { uid: user, gid: 80, mode: 0o40775 });
        await rm(launcher);
        assert.deepEqual(await probe(), []);
        assert.equal(codexProbeSkippedUntrusted(), 0, "no install, nothing skipped");
        const npmPrefix = path.join(home, "npm-prefix");
        const npmLauncher = path.join(npmPrefix, "lib", "node_modules", "@openai", "codex", "bin", "codex.js");
        await mkdir(path.dirname(npmLauncher), { recursive: true, mode: 0o755 });
        await writeFile(npmLauncher, "", { mode: 0o666 });
        await chmod(npmLauncher, 0o666);
        assert.deepEqual(await readStockCatalog({ home, resolverOptions: { platform: "darwin", root: home, installPrefix: npmPrefix }, run: async () => [{ slug: "gpt-example-npm" }] }), []);
        assert.equal(codexProbeSkippedUntrusted(), 1, "a rejected npm install is reported");
        await writeFile(path.join(local, "codex"), "", { mode: 0o755 });
        calls.length = 0;
        assert.deepEqual(await probe(), [], "admin-writable directories outside Homebrew stay untrusted");
        assert.deepEqual(calls, []);
        assert.equal(codexProbeSkippedUntrusted(), 1);

        const savedDebug = process.env.NEXUS_DEBUG;
        process.env.NEXUS_DEBUG = "1";
        const stderr = t.mock.method(process.stderr, "write", () => true);
        const written = (mock) => mock.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
        try {
          await probe();
          assert.match(written(stderr), /codex model probe: skipped 1 installed codex \(failed ownership or permission checks, or incomplete\)/);
          assert.doesNotMatch(written(stderr), /no codex found/);

          stderr.mock.resetCalls();
          await rm(path.join(local, "codex"));
          await probe();
          assert.match(written(stderr), /codex model probe: no codex found/);
          assert.doesNotMatch(written(stderr), /skipped/);
        } finally {
          stderr.mock.restore();
          if (savedDebug === undefined) delete process.env.NEXUS_DEBUG;
          else process.env.NEXUS_DEBUG = savedDebug;
        }
      } finally {
        for (const mock of mocks) mock.mock.restore();
        uid.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });

  it("codex on notes an installed Codex the probe skipped", { skip: process.platform === "win32" }, async (t) => {
    await withTempHomeEnv("codex-skipped-note-", async (tempHome) => {
      const home = await realpath(tempHome);
      const bin = path.join(home, ".local", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, "", { mode: 0o755 });
      await chmod(bin, 0o777);
      await seedKeychainConfig(home, "fw_test_cataloged_skipped_note");
      // A fresh cache, so `on` reads the catalog from disk and makes no request.
      seedServerlessCatalogCache(home, defaultTestCatalogApiModels());
      const log = t.mock.method(console, "log", () => {});
      const printed = () => log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
      const savedProbe = process.env.NEXUS_CODEX_MODEL_PROBE;
      const probe = () => readStockCatalog({
        home,
        resolverOptions: { root: home, platform: process.platform, env: { PATH: "", NEXUS_DETECT_LOGIN_SHELL: "0" } },
        run: async () => [{ slug: "gpt-example" }],
      });
      try {
        assert.deepEqual(await probe(), []);
        assert.equal(codexProbeSkippedUntrusted(), 1);
        // Keep `on` from re-probing the host, so the count above is what it reports.
        process.env.NEXUS_CODEX_MODEL_PROBE = "0";
        await codexProfile.on({ home, skipInstallCheck: true });
        assert.ok(printed().includes(CODEX_PROBE_SKIPPED_NOTE), printed());

        log.mock.resetCalls();
        delete process.env.NEXUS_CODEX_MODEL_PROBE;
        const trusted = path.join(home, ".bun", "bin", "codex");
        await mkdir(path.dirname(trusted), { recursive: true, mode: 0o755 });
        await writeFile(trusted, "", { mode: 0o755 });
        assert.deepEqual(await probe(), [{ slug: "gpt-example" }]);
        assert.equal(codexProbeSkippedUntrusted(), 1);
        process.env.NEXUS_CODEX_MODEL_PROBE = "0";
        await codexProfile.on({ home, skipInstallCheck: true });
        assert.ok(!printed().includes(CODEX_PROBE_SKIPPED_NOTE), "another install supplied the model list");

        log.mock.resetCalls();
        delete process.env.NEXUS_CODEX_MODEL_PROBE;
        await rm(trusted);
        await rm(bin);
        assert.deepEqual(await probe(), []);
        process.env.NEXUS_CODEX_MODEL_PROBE = "0";
        await codexProfile.on({ home, skipInstallCheck: true });
        assert.ok(!printed().includes(CODEX_PROBE_SKIPPED_NOTE), printed());
      } finally {
        log.mock.restore();
        if (savedProbe === undefined) delete process.env.NEXUS_CODEX_MODEL_PROBE;
        else process.env.NEXUS_CODEX_MODEL_PROBE = savedProbe;
      }
    });
  });

  it("trusts the standalone installer's link only into its own releases folder", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-standalone-", async (home) => {
      const link = path.join(home, ".local", "bin", "codex");
      const standalone = path.join(home, ".codex", "packages", "standalone");
      const release = path.join(standalone, "releases", "0.172.0-example");
      const target = path.join(release, "bin", "codex");
      const outside = path.join(standalone, "other", "bin", "codex");
      for (const file of [target, outside]) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await writeFile(file, "", { mode: 0o755 });
      }
      await mkdir(path.dirname(link), { recursive: true, mode: 0o755 });
      await symlink(release, path.join(standalone, "current"));
      const calls = [];
      const probe = () => readStockCatalog({
        ...noHostCodex(home),
        run: async (_args, _home, executable) => {
          calls.push(executable);
          return [{ slug: "gpt-example-standalone" }];
        },
      });
      const userInfo = t.mock.method(os, "userInfo", () => ({ homedir: home }));
      const cliVersion = () => installedCodexVersion({
        env: {}, command: link, resolverOptions: noHostCodex(home).resolverOptions, version: async () => "0.172.0",
      });
      try {
        await symlink(path.join(standalone, "current", "bin", "codex"), link);
        assert.deepEqual(await probe(), [{ slug: "gpt-example-standalone" }]);
        assert.deepEqual(calls, [await realpath(target)]);
        assert.equal(await cliVersion(), "0.172.0", "the key export's version check finds the linked Codex");

        await chmod(target, 0o775);
        calls.length = 0;
        assert.deepEqual(await probe(), []);
        assert.equal(await cliVersion(), "");
        await chmod(target, 0o755);

        await rm(link);
        await symlink(outside, link);
        assert.deepEqual(await probe(), []);
        assert.deepEqual(calls, []);
        assert.equal(await cliVersion(), "");
      } finally {
        userInfo.mock.restore();
      }
    });
  });

  it("does not probe a home-local Codex symlink even to a non-writable executable", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-local-symlink-", async (home) => {
      const bin = path.join(home, ".local", "bin", "codex");
      const target = path.join(home, "fixture", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await mkdir(path.dirname(target), { mode: 0o755 });
      await writeFile(target, "", { mode: 0o555 });
      const calls = [];
      const probe = () => readStockCatalog({
        ...noHostCodex(home),
        run: async (_args, _home, executable) => {
          calls.push(executable);
          return [];
        },
      });

      await symlink(target, bin);
      await probe();
      assert.deepEqual(calls, []);

      await rm(bin);
      await writeFile(bin, "", { mode: 0o555 });
      await probe();
      assert.deepEqual(calls, [bin]);
    });
  });

  it("probes only the explicit npm prefix, even if a host CLI and app are installed", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-prefix-only-", async (home) => {
      const prefix = path.join(home, "fixture");
      const { bin: native, launcher } = await writeNpmFixture(prefix, "darwin", true);
      const cli = path.join(home, ".npm-global", "bin", "codex");
      const app = path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      for (const file of [cli, app]) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await writeFile(file, "", { mode: 0o755 });
      }
      const calls = [];
      const version = async (bin) => { calls.push(["version", bin]); return ""; };
      const run = async (_args, _probeHome, bin) => { calls.push(["models", bin]); return []; };
      const { resolverOptions } = noHostCodex(home);
      const probe = () => readStockCatalog({ home, resolverOptions: { ...resolverOptions, installPrefix: prefix }, version, run });
      assert.deepEqual(await probe(), []);
      assert.deepEqual(calls, [["models", native]]);
      calls.length = 0;
      await chmod(native, 0o775);
      assert.deepEqual(await probe(), []);
      assert.deepEqual(calls, []);
      await chmod(native, 0o755);
      await rm(launcher);
      assert.deepEqual(await probe(), []);
      assert.deepEqual(calls, []);
    });
  });

  it("finds a bundled npm payload despite platform metadata in NODE_PATH", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-external-platform-package-", async (home) => {
      const prefix = path.join(home, "installed");
      const { bin } = await writeNpmFixture(prefix, "linux");
      const nodePath = path.join(home, "external", "node_modules");
      const metadata = path.join(nodePath, "@openai", `codex-linux-${process.arch}`, "package.json");
      await mkdir(path.dirname(metadata), { recursive: true, mode: 0o755 });
      await writeFile(metadata, "{}", { mode: 0o644 });
      const moduleUrl = new URL("../../../lib/harnesses/codex/stock-models.mjs", import.meta.url);
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
        import { readStockCatalog } from ${JSON.stringify(moduleUrl.href)};
        const rows = await readStockCatalog({
          resolverOptions: { installPrefix: process.argv[1], platform: "linux" },
          run: async (_args, _home, bin) => [{ slug: bin }],
        });
        process.stdout.write(JSON.stringify(rows));
      `, prefix], { env: { NODE_PATH: nodePath }, encoding: "utf8" });
      assert.deepEqual(JSON.parse(output), [{ slug: bin }]);
    });
  });

  it("rejects a Codex installation under a writable anchor or ancestor", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-app-ancestry-", async (home) => {
      const root = path.join(home, "parent", "root");
      const bin = path.join(root, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, "", { mode: 0o755 });
      const find = () => chatgptAppCodexCommand(home, { platform: "darwin", root });
      for (const dir of [root, path.dirname(root)]) {
        await chmod(dir, 0o777);
        assert.equal(find(), "");
        await chmod(dir, 0o755);
      }
      assert.ok(find());
    });
  });

  it("uses numeric macOS ACL output and rejects numeric principals with write access", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("codex-numeric-acl-", async (fixture) => {
      const root = await realpath(fixture);
      const bin = path.join(root, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, "", { mode: 0o755 });
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      let permission = "read";
      const ls = t.mock.method(childProcess, "execFileSync", (file, [flags, separator, ...paths], options) => {
        assert.equal(file, "/bin/ls");
        assert.equal(flags, "-ledqn");
        assert.equal(separator, "--");
        assert.equal(paths[0], bin);
        assert.equal(options.timeout, 1000);
        return paths.map((entry, index) => index === 0
          ? `-rwxr-xr-x+ 1 501 20 0 Dec 1 00:00 ${entry}\n 0: user:502 allow ${permission}\n 1: group:80 deny delete`
          : `drwxr-xr-x 1 0 0 0 Dec 1 00:00 ${entry}`).join("\n");
      });
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      syncBuiltinESMExports();
      try {
        const find = () => chatgptAppCodexCommand(root, { platform: "darwin", root });
        assert.equal(find(), bin);
        permission = "write";
        assert.equal(find(), "");
        assert.equal(ls.mock.callCount(), 2);
      } finally {
        Object.defineProperty(process, "platform", platform);
        ls.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });

  it("rejects macOS Codex candidates with write ACLs on the file or an ancestor", { skip: process.platform !== "darwin" }, async () => {
    await withTempHome("codex-app-acl-", async (home) => {
      const root = path.join(home, "root");
      const bin = path.join(root, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
      await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
      await writeFile(bin, "", { mode: 0o755 });
      const find = () => chatgptAppCodexCommand(home, { platform: "darwin", root });

      execFileSync("/bin/chmod", ["+a", "group:everyone deny delete", bin]);
      assert.equal(find(), await realpath(bin));
      execFileSync("/bin/chmod", ["+a", "group:everyone allow write", bin]);
      assert.equal((await stat(bin)).mode & 0o022, 0);
      assert.equal(find(), "");
      execFileSync("/bin/chmod", ["-N", bin]);
      assert.equal(find(), await realpath(bin));

      execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file", home]);
      assert.equal((await stat(home)).mode & 0o022, 0);
      assert.equal(find(), "");
    });
  });

  it("orders the simulated Windows app's extracted codex.exe copies newest first", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-windows-app-", async (home) => {
      const binDir = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin");
      const exe = (dir) => path.join(binDir, dir, "codex.exe");
      const write = async (dir, seconds) => {
        await mkdir(path.join(binDir, dir), { recursive: true, mode: 0o755 });
        await writeFile(exe(dir), "synthetic");
        await utimes(exe(dir), seconds, seconds);
      };
      const find = (env = {}) => chatgptAppCodexCommand(home, { platform: "win32", env });

      assert.equal(find(), "", "app never launched");
      await write(".staging-00aa11bb22cc33dd-x1", 3_000);
      await mkdir(path.join(binDir, "ffee00112233aabb"));
      assert.equal(find(), "", "staging copies and empty dirs don't count");

      await write("aaaa000000000001", 1_000);
      await write("bbbb000000000002", 2_000);
      assert.equal(find(), exe("bbbb000000000002"), "an update's new dir beats the leftover");
      await write("cccc000000000003", 2_000);
      assert.deepEqual(
        chatgptAppCodexCommands(home, { platform: "win32", env: {} }),
        [exe("cccc000000000003"), exe("bbbb000000000002"), exe("aaaa000000000001")],
        "ties keep a fixed order",
      );
      assert.equal(find({ LOCALAPPDATA: path.join(home, "project") }), exe("cccc000000000003"));
    });
  });

  it("does not run a Windows installation without an ACL trust check", async (t) => {
    await withTempHome("codex-windows-unverified-", async (home) => {
      const cli = path.join(home, "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
      const app = path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", "abcd", "codex.exe");
      for (const file of [cli, app]) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await writeFile(file, "synthetic");
      }
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      if (process.platform !== "win32") {
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        t.after(() => Object.defineProperty(process, "platform", platform));
      }
      const run = t.mock.fn(async () => [{ slug: "gpt-example" }]);
      const version = t.mock.fn(async () => "0.170.0");
      assert.deepEqual(await readStockCatalog({ home, run, version }), []);
      assert.equal(await installedCodexVersion({ env: {}, resolverOptions: { installPrefix: path.join(home, "AppData", "Roaming", "npm") }, version }), "");
      assert.equal(run.mock.callCount(), 0);
      assert.equal(version.mock.callCount(), 0);
      Object.defineProperty(process, "platform", platform);
    });
  });

  it("does not look for automatic Codex installs in the configured HOME", { skip: process.platform === "win32" }, async (t) => {
    await withTempHomeEnv("codex-config-home-", async (home) => {
      const root = await realpath(home);
      const installedHome = path.join(root, "account");
      await writeNpmFixture(path.join(root, ".npm-global"), "linux");
      const { bin: installed, launcher } = await writeNpmFixture(path.join(installedHome, ".npm-global"), "linux");
      t.mock.method(os, "userInfo", () => ({ homedir: installedHome }));
      const version = t.mock.fn(async () => "codex-cli 0.171.0");
      const models = [{ slug: "gpt-example" }];
      const run = t.mock.fn(async () => models);
      const resolverOptions = { root, platform: "linux" };
      assert.deepEqual(await readStockCatalog({ resolverOptions, version, run }), models);
      assert.equal(await installedCodexVersion({ env: {}, command: launcher, resolverOptions, version }), "0.171.0");
      assert.deepEqual(run.mock.calls.map(({ arguments: args }) => args[2]), [installed]);
      assert.deepEqual(version.mock.calls.map(({ arguments: args }) => args[0]), [installed, installed],
        "the probe records its version, then the version check asks again");
    });
  });
});
