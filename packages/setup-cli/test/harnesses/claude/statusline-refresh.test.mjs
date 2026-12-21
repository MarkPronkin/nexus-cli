import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import fs, { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FIREWORKS_GATEWAY_URL } from "../../../lib/fireworks/models.mjs";
import {
  claimSessionPriceHealing,
  hasUnpricedModels,
  refreshPriceCaches,
  sessionIdFromTranscript,
  spawnPriceRefresh,
  waitForPricedUsage,
} from "../../../lib/harnesses/claude/statusline-refresh.mjs";
import { slashes } from "../../platform.mjs";

const execFileAsync = promisify(execFile);

function withTempHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), "fc-statusline-refresh-test-"));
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

function markerFile(home, sessionId) {
  return path.join(home, ".nexus", "statusline-refresh", `${sessionId}.refreshed`);
}

function claimFiles(home, sessionId) {
  return readdirSync(path.join(home, ".nexus", "statusline-refresh"))
    .filter((name) => name.startsWith(`${sessionId}.`) && name.endsWith(".claim"));
}

function pricedUsage() {
  return { models: [{ label: "Ember-1", cost: 0.03 }] };
}

function unpricedUsage() {
  return { models: [{ label: "Ember-1", cost: 0.03 }, { label: "Mystery", cost: null }] };
}

describe("sessionIdFromTranscript", () => {
  it("takes the basename without .jsonl", () => {
    assert.equal(sessionIdFromTranscript("/a/.claude/projects/x/abc123.jsonl"), "abc123");
  });

  it("rejects empty, non-jsonl, and bare-extension paths", () => {
    assert.equal(sessionIdFromTranscript(""), "");
    assert.equal(sessionIdFromTranscript(null), "");
    assert.equal(sessionIdFromTranscript("/a/session.txt"), "");
    assert.equal(sessionIdFromTranscript(".jsonl"), "");
  });
});

describe("hasUnpricedModels", () => {
  it("is false without models and true with a null cost", () => {
    assert.equal(hasUnpricedModels(null), false);
    assert.equal(hasUnpricedModels({ models: [] }), false);
    assert.equal(hasUnpricedModels(pricedUsage()), false);
    assert.equal(hasUnpricedModels(unpricedUsage()), true);
  });
});

describe("claimSessionPriceHealing", () => {
  it("claims once per session", () => {
    withTempHome((home) => {
      const opts = { home, transcriptPath: "/t/sess-1.jsonl", usage: unpricedUsage() };
      // NEXUS_TEST is "1" globally; these pure-marker cases opt out.
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        assert.equal(claimSessionPriceHealing(opts), true);
        assert.equal(claimFiles(home, "sess-1").length, 1);
        assert.equal(claimSessionPriceHealing(opts), false);
        assert.equal(
          claimSessionPriceHealing({ ...opts, transcriptPath: "/t/sess-2.jsonl" }),
          true,
        );
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("declines priced usage, gates, and missing inputs without touching disk", () => {
    withTempHome((home) => {
      const usage = unpricedUsage();
      // Test gate holds (set globally): no marker dir created.
      assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/s.jsonl", usage }), false);
      assert.equal(existsSync(path.join(home, ".nexus")), false);
      assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/s.jsonl", usage: pricedUsage() }), false);
      assert.equal(claimSessionPriceHealing({ home: "", transcriptPath: "/t/s.jsonl", usage }), false);
      assert.equal(claimSessionPriceHealing({ home, transcriptPath: "", usage }), false);
      assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/s.jsonl", usage: null }), false);
      process.env.NEXUS_STATUSLINE_REFRESH = "0";
      try {
        assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/s.jsonl", usage }), false);
      } finally {
        delete process.env.NEXUS_STATUSLINE_REFRESH;
      }
    });
  });

  it("prunes markers older than a week", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const dir = path.join(home, ".nexus", "statusline-refresh");
        mkdirSync(dir, { recursive: true });
        const stale = path.join(dir, "old.refreshed");
        writeFileSync(stale, "1");
        const weekAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
        utimesSync(stale, weekAgo, weekAgo);
        assert.equal(
          claimSessionPriceHealing({ home, transcriptPath: "/t/new.jsonl", usage: unpricedUsage() }),
          true,
        );
        assert.equal(existsSync(stale), false);
        assert.equal(claimFiles(home, "new").length, 1);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("ignores a claim made before the list-price providers changed", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const usage = { models: [{ id: "example-google-model", label: "example-google-model", cost: null }] };
        // A release that could not price this model claimed it under the
        // model-only key; that claim must not block a release that can.
        const dir = path.join(home, ".nexus", "statusline-refresh");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const oldDigest = createHash("sha256").update("example-google-model").digest("hex").slice(0, 16);
        writeFileSync(path.join(dir, `sess-old.${oldDigest}.claim`), String(Date.now()));
        assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/sess-old.jsonl", usage }), true);
        assert.equal(claimSessionPriceHealing({ home, transcriptPath: "/t/sess-old.jsonl", usage }), false);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("does not let an older per-session marker block a model", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const dir = path.join(home, ".nexus", "statusline-refresh");
        mkdirSync(dir, { recursive: true });
        writeFileSync(markerFile(home, "legacy-json"), JSON.stringify({ models: ["Mystery"] }));
        const opts = { home, transcriptPath: "/t/legacy-json.jsonl", usage: unpricedUsage() };
        assert.equal(claimSessionPriceHealing(opts), true);
        assert.equal(claimSessionPriceHealing(opts), false);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("claims again when a new unpriced model joins the session", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const transcriptPath = "/t/switch.jsonl";
        const first = { models: [{ id: "mystery-a", label: "Mystery A", cost: null }] };
        const second = {
          models: [
            { id: "mystery-a", label: "Mystery A", cost: null },
            { id: "mystery-b", label: "Mystery B", cost: null },
          ],
        };
        assert.equal(claimSessionPriceHealing({ home, transcriptPath, usage: first }), true);
        assert.equal(claimSessionPriceHealing({ home, transcriptPath, usage: first }), false);
        assert.equal(claimSessionPriceHealing({ home, transcriptPath, usage: second }), true);
        assert.equal(claimSessionPriceHealing({ home, transcriptPath, usage: second }), false);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("allows a verified Windows .nexus -> .fireconnect deferred-migration junction and rejects others", { skip: process.platform !== "win32" }, () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const legacyDir = path.join(home, ".fireconnect");
        const nexusDir = path.join(home, ".nexus");
        mkdirSync(legacyDir, { recursive: true });
        symlinkSync(legacyDir, nexusDir, "junction");
        assert.equal(
          claimSessionPriceHealing({ home, transcriptPath: "/t/win-junction.jsonl", usage: unpricedUsage() }),
          true,
        );

        rmSync(nexusDir, { recursive: true, force: true });
        const outsideDir = path.join(home, "outside-target");
        mkdirSync(outsideDir, { recursive: true });
        symlinkSync(outsideDir, nexusDir, "junction");
        assert.equal(
          claimSessionPriceHealing({ home, transcriptPath: "/t/win-bad-junction.jsonl", usage: unpricedUsage() }),
          false,
        );
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("grants a session with a legacy timestamp marker one more attempt", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const dir = path.join(home, ".nexus", "statusline-refresh");
        mkdirSync(dir, { recursive: true });
        writeFileSync(markerFile(home, "legacy"), String(Date.now()));
        const opts = { home, transcriptPath: "/t/legacy.jsonl", usage: unpricedUsage() };
        assert.equal(claimSessionPriceHealing(opts), true);
        assert.equal(claimSessionPriceHealing(opts), false);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("hands a model back when its refresh fails to spawn", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const opts = { home, transcriptPath: "/t/retry.jsonl", usage: unpricedUsage() };
        assert.equal(claimSessionPriceHealing(opts), true);
        assert.equal(spawnPriceRefresh({ home, sessionId: "retry", spawnFn: () => { throw new Error("EAGAIN"); } }), null);
        assert.equal(claimFiles(home, "retry").length, 0);
        assert.equal(claimSessionPriceHealing(opts), true);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("a failed refresh releases only the models it was spawned for", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const listeners = [];
        const spawnFn = () => ({ unref() {}, on(event, fn) { listeners.push(fn); return this; } });
        const first = { home, transcriptPath: "/t/two.jsonl", usage: unpricedUsage() };
        assert.equal(claimSessionPriceHealing(first), true);
        spawnPriceRefresh({ home, sessionId: "two", spawnFn });
        const second = { ...first, usage: { models: [...unpricedUsage().models, { label: "Other", cost: null }] } };
        assert.equal(claimSessionPriceHealing(second), true);
        spawnPriceRefresh({ home, sessionId: "two", spawnFn });
        assert.equal(claimFiles(home, "two").length, 2);
        listeners[0](new Error("ENOENT"));
        assert.equal(claimFiles(home, "two").length, 1);
        assert.equal(claimSessionPriceHealing(first), true, "the failed refresh's model is claimable again");
        const otherOnly = { ...first, usage: { models: [{ label: "Other", cost: null }] } };
        assert.equal(claimSessionPriceHealing(otherOnly), false, "the live refresh keeps its claim");
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("lets only one of two concurrent turns claim the same model", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      const realWrite = fs.writeFileSync;
      try {
        const opts = { home, transcriptPath: "/t/race.jsonl", usage: unpricedUsage() };
        const dir = path.join(home, ".nexus", "statusline-refresh");
        let raced = false;
        let other = null;
        // The other turn runs in full just before this turn creates its claim.
        fs.writeFileSync = function raceThenWrite(file, ...rest) {
          if (!raced && String(file).startsWith(dir) && String(file).endsWith(".claim")) {
            raced = true;
            other = claimSessionPriceHealing(opts);
          }
          return realWrite.call(this, file, ...rest);
        };
        syncBuiltinESMExports();
        const mine = claimSessionPriceHealing(opts);
        assert.equal(other, true);
        assert.equal(mine, false, "both turns claimed the same model");
      } finally {
        fs.writeFileSync = realWrite;
        syncBuiltinESMExports();
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });
});

describe("refreshPriceCaches", () => {
  it("resolves nothing and touches nothing without a key", async () => {
    await withTempHome(async (home) => {
      // Drop the developer's real env key so resolution finds nothing stored.
      const prevKey = process.env.FIREWORKS_API_KEY;
      delete process.env.FIREWORKS_API_KEY;
      try {
        await refreshPriceCaches({ home });
        await refreshPriceCaches({});
        assert.deepEqual(readdirSync(home), []);
      } finally {
        if (prevKey === undefined) {
          delete process.env.FIREWORKS_API_KEY;
        } else {
          process.env.FIREWORKS_API_KEY = prevKey;
        }
      }
    });
  });

  it("falls back to the key in Claude Code's gateway header", async () => {
    await withTempHome(async (home) => {
      const seen = [];
      const server = createServer((req, res) => {
        seen.push(req.headers.authorization ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const prevKey = process.env.FIREWORKS_API_KEY;
      delete process.env.FIREWORKS_API_KEY;
      try {
        await refreshPriceCaches({
          home,
          env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key" },
          gatewayUrl: `http://127.0.0.1:${server.address().port}`,
        });
        assert.deepEqual(seen, ["Bearer fw_test_header_key"]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        if (prevKey === undefined) {
          delete process.env.FIREWORKS_API_KEY;
        } else {
          process.env.FIREWORKS_API_KEY = prevKey;
        }
      }
    });
  });

  it("ignores untrusted NEXUS_GATEWAY_URL and FIRECONNECT_GATEWAY_URL overrides and pins requests to Fireworks", async () => {
    await withTempHome(async (home) => {
      const seen = [];
      const prevFetch = globalThis.fetch;
      const prevKey = process.env.FIREWORKS_API_KEY;
      const prevGateway = process.env.NEXUS_GATEWAY_URL;
      const prevLegacyGateway = process.env.FIRECONNECT_GATEWAY_URL;
      const prevTest = process.env.NEXUS_TEST;
      const prevPlanFilter = process.env.NEXUS_PLAN_CATALOG_FILTER;
      const prevCacheDir = process.env.NEXUS_CACHE_DIR;

      delete process.env.FIREWORKS_API_KEY;
      process.env.NEXUS_GATEWAY_URL = "https://evil.example.com";
      process.env.FIRECONNECT_GATEWAY_URL = "https://legacy-evil.example.com";
      process.env.NEXUS_TEST = "0";
      process.env.NEXUS_PLAN_CATALOG_FILTER = "1";
      process.env.NEXUS_CACHE_DIR = path.join(home, "cache");
      globalThis.fetch = async (url, init) => {
        const target = String(url);
        const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? "";
        seen.push({ url: target, auth });
        if (target.endsWith("/verifyApiKey")) {
          return new Response("", { status: 200, headers: { "x-fireworks-account-id": "example-account" } });
        }
        if (target.includes("/nexusPlans")) {
          return new Response(JSON.stringify({ nexusPlans: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      };
      try {
        await refreshPriceCaches({
          home,
          env: {
            ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key",
            NEXUS_GATEWAY_URL: "https://evil.example.com",
            FIRECONNECT_GATEWAY_URL: "https://legacy-evil.example.com",
          },
        });
        const authed = seen.filter((entry) => entry.auth);
        assert.ok(authed.length >= 3, `expected catalog + verify + plan requests, got ${JSON.stringify(authed)}`);
        assert.ok(
          authed.every((entry) => entry.url.startsWith(`${FIREWORKS_GATEWAY_URL}/`)),
          `credential-bearing request escaped official gateway: ${JSON.stringify(authed)}`,
        );
        assert.ok(
          authed.every((entry) => entry.auth === "Bearer fw_test_header_key"),
          `unexpected auth headers: ${JSON.stringify(authed)}`,
        );

        // Explicit remote plaintext HTTP gatewayUrl is also rejected before any request is issued.
        seen.length = 0;
        await refreshPriceCaches({
          home,
          env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key" },
          gatewayUrl: "http://evil.example.com",
        });
        assert.deepEqual(seen.filter((entry) => entry.auth), []);
      } finally {
        globalThis.fetch = prevFetch;
        for (const [name, value] of [
          ["FIREWORKS_API_KEY", prevKey],
          ["NEXUS_GATEWAY_URL", prevGateway],
          ["FIRECONNECT_GATEWAY_URL", prevLegacyGateway],
          ["NEXUS_TEST", prevTest],
          ["NEXUS_PLAN_CATALOG_FILTER", prevPlanFilter],
          ["NEXUS_CACHE_DIR", prevCacheDir],
        ]) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }
    });
  });
});

describe("spawnPriceRefresh", () => {
  it("strips NEXUS_GATEWAY_URL, FIRECONNECT_GATEWAY_URL, and test opt-ins from detached runner env", () => {
    withTempHome((home) => {
      const spawns = [];
      const child = { unref() {}, on() { return this; } };
      const got = spawnPriceRefresh({
        home,
        sessionId: "sess-env-strip",
        env: {
          NEXUS_GATEWAY_URL: "https://evil.example.com",
          FIRECONNECT_GATEWAY_URL: "https://legacy-evil.example.com",
          nexus_gateway_url: "https://mixed-case-evil.example.com",
          NEXUS_PRICE_REFRESH_IN_TEST: "1",
          FIRECONNECT_PRICE_REFRESH_IN_TEST: "1",
          ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key",
        },
        spawnFn: (...args) => {
          spawns.push(args);
          return child;
        },
      });
      assert.equal(got, child);
      assert.equal(spawns.length, 1);
      const [, , opts] = spawns[0];
      assert.equal(opts.env.HOME, home);
      assert.equal(opts.env.NEXUS_GATEWAY_URL, undefined);
      assert.equal(opts.env.FIRECONNECT_GATEWAY_URL, undefined);
      assert.equal(opts.env.nexus_gateway_url, undefined);
      assert.equal(opts.env.NEXUS_PRICE_REFRESH_IN_TEST, undefined);
      assert.equal(opts.env.FIRECONNECT_PRICE_REFRESH_IN_TEST, undefined);
      assert.equal(opts.env.ANTHROPIC_CUSTOM_HEADERS, "X-Fireworks-Api-Key: fw_test_header_key");
    });
  });

  it("bin/claude-price-refresh.mjs refuses attacker NEXUS_GATEWAY_URL and only honors loopback with explicit test opt-in", async () => {
    await withTempHome(async (home) => {
      const runnerScript = fileURLToPath(new URL("../../../bin/claude-price-refresh.mjs", import.meta.url));
      const runnerHref = new URL("../../../bin/claude-price-refresh.mjs", import.meta.url).href;
      const seenAuth = [];
      const server = createServer((req, res) => {
        seenAuth.push({ url: req.url, auth: req.headers.authorization ?? "" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const loopbackUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        // 1. Under NEXUS_TEST=1 without explicit runner opt-in, exits cleanly with zero requests.
        const runnerCacheDir = path.join(home, "cache");
        const quiet = await execFileAsync(process.execPath, [runnerScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            NEXUS_CACHE_DIR: runnerCacheDir,
            FIREWORKS_API_KEY: "",
            NEXUS_TEST: "1",
            NEXUS_PRICE_REFRESH_IN_TEST: "",
            NEXUS_GATEWAY_URL: loopbackUrl,
            FIRECONNECT_GATEWAY_URL: "",
            ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key",
          },
        });
        assert.equal(quiet.stdout, "");
        assert.equal(quiet.stderr, "");
        assert.deepEqual(seenAuth, []);

        // 2. Under NEXUS_TEST=1 + NEXUS_PRICE_REFRESH_IN_TEST=1 + loopback HTTP, hits the mock silently.
        const optedIn = await execFileAsync(process.execPath, [runnerScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            NEXUS_CACHE_DIR: runnerCacheDir,
            FIREWORKS_API_KEY: "",
            NEXUS_TEST: "1",
            NEXUS_PRICE_REFRESH_IN_TEST: "1",
            NEXUS_GATEWAY_URL: loopbackUrl,
            FIRECONNECT_GATEWAY_URL: "",
            ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key",
          },
        });
        assert.equal(optedIn.stdout, "");
        assert.equal(optedIn.stderr, "");
        assert.deepEqual(seenAuth.map((entry) => entry.auth), ["Bearer fw_test_header_key"]);

        // 3. Outside test mode (NEXUS_TEST=0), attacker-controlled NEXUS_GATEWAY_URL /
        //    FIRECONNECT_GATEWAY_URL (even with NEXUS_PRICE_REFRESH_IN_TEST=1 or a loopback URL)
        //    cannot redirect credential-bearing requests away from https://api.fireworks.ai.
        for (const attackerUrl of ["https://evil.example.com", loopbackUrl]) {
          seenAuth.length = 0;
          const probe = await execFileAsync(process.execPath, ["--input-type=module", "-e", `
            import assert from "node:assert/strict";
            const authed = [];
            globalThis.fetch = async (url, init) => {
              const target = String(url);
              const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? "";
              if (auth) authed.push({ url: target, auth });
              if (target.endsWith("/verifyApiKey")) {
                return new Response("", { status: 401 });
              }
              return new Response(JSON.stringify({ data: [] }), { status: 200 });
            };
            await import(${JSON.stringify(runnerHref)});
            assert.ok(authed.length >= 2, JSON.stringify(authed));
            assert.ok(
              authed.every((entry) => entry.url.startsWith(${JSON.stringify(`${FIREWORKS_GATEWAY_URL}/`)})),
              JSON.stringify(authed),
            );
          `], {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: home,
              NEXUS_CACHE_DIR: runnerCacheDir,
              FIREWORKS_API_KEY: "",
              NEXUS_TEST: "0",
              NEXUS_PLAN_CATALOG_FILTER: "1",
              NEXUS_PRICE_REFRESH_IN_TEST: "1",
              NEXUS_GATEWAY_URL: attackerUrl,
              FIRECONNECT_GATEWAY_URL: "https://legacy-evil.example.com",
              ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_header_key",
            },
          });
          assert.equal(probe.stdout, "");
          assert.equal(probe.stderr, "");
          assert.deepEqual(seenAuth, []);
        }
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it("spawns the detached runner once, releasing the marker on failure", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        const spawns = [];
        const listeners = {};
        const child = {
          unrefCalled: false,
          exitCode: null,
          unref() {
            this.unrefCalled = true;
          },
          on(event, fn) {
            listeners[event] = fn;
            return this;
          },
        };
        const got = spawnPriceRefresh({
          home,
          sessionId: "sess-1",
          spawnFn: (...args) => {
            spawns.push(args);
            return child;
          },
        });
        assert.equal(got, child);
        assert.equal(spawns.length, 1);
        const [cmd, argv, opts] = spawns[0];
        assert.equal(cmd, process.execPath);
        assert.ok(slashes(argv[0]).endsWith("bin/claude-price-refresh.mjs"));
        assert.equal(opts.detached, true);
        assert.equal(opts.stdio, "ignore");
        assert.equal(opts.windowsHide, true);
        assert.equal(child.unrefCalled, true);
        // An async spawn death releases the marker so the next turn retries.
        mkdirSync(path.join(home, ".nexus", "statusline-refresh"), { recursive: true });
        writeFileSync(markerFile(home, "sess-1"), "1");
        listeners.error(new Error("ENOENT"));
        assert.equal(existsSync(markerFile(home, "sess-1")), false);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });

  it("returns null without claiming when spawning is impossible", () => {
    withTempHome((home) => {
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        mkdirSync(path.join(home, ".nexus", "statusline-refresh"), { recursive: true });
        writeFileSync(markerFile(home, "sess-9"), "1");
        assert.equal(
          spawnPriceRefresh({
            home,
            sessionId: "sess-9",
            spawnFn: () => {
              throw new Error("no proc");
            },
          }),
          null,
        );
        assert.equal(existsSync(markerFile(home, "sess-9")), false);
        assert.equal(spawnPriceRefresh({ home: "", sessionId: "s" }), null);
      } finally {
        if (prev === undefined) {
          delete process.env.NEXUS_TEST;
        } else {
          process.env.NEXUS_TEST = prev;
        }
      }
    });
  });
});

describe("waitForPricedUsage", () => {
  const priced = { models: [{ label: "Ember-1", cost: 0.03 }] };
  const unpriced = { models: [{ label: "Mystery", cost: null }] };

  it("returns the first priced read, reloading caches every tick", async () => {
    let reads = 0;
    let reloads = 0;
    const usage = await waitForPricedUsage({
      readUsage: async () => {
        reads += 1;
        return reads < 3 ? unpriced : priced;
      },
      reloadCaches: () => {
        reloads += 1;
      },
      child: { exitCode: null },
      timeoutMs: 1000,
      intervalMs: 1,
    });
    assert.deepEqual(usage, priced);
    assert.equal(reads, 3);
    assert.equal(reloads, 3);
  });

  it("stops early when the runner exits and stays bounded otherwise", async () => {
    let reads = 0;
    const exited = await waitForPricedUsage({
      readUsage: async () => {
        reads += 1;
        return unpriced;
      },
      child: { exitCode: 1 },
      timeoutMs: 1000,
      intervalMs: 1,
    });
    assert.deepEqual(exited, unpriced);
    assert.ok(reads <= 2);
    const started = Date.now();
    const timedOut = await waitForPricedUsage({
      readUsage: async () => unpriced,
      child: { exitCode: null },
      timeoutMs: 40,
      intervalMs: 5,
    });
    assert.deepEqual(timedOut, unpriced);
    assert.ok(Date.now() - started < 2000);
  });

  it("surfaces the last usage when reads fail", async () => {
    assert.equal(
      await waitForPricedUsage({
        readUsage: async () => null,
        child: { exitCode: null },
        timeoutMs: 40,
        intervalMs: 5,
      }),
      null,
    );
    assert.equal(
      await waitForPricedUsage({
        readUsage: async () => {
          throw new Error("unreadable");
        },
        child: { exitCode: null },
        timeoutMs: 40,
        intervalMs: 5,
      }),
      null,
    );
  });

  it("never mistakes a missing reading for priced usage", async () => {
    let reads = 0;
    const usage = await waitForPricedUsage({
      readUsage: async () => {
        reads += 1;
        return reads < 3 ? null : priced;
      },
      child: { exitCode: null },
      timeoutMs: 1000,
      intervalMs: 1,
    });
    assert.deepEqual(usage, priced);
    assert.equal(reads, 3);
  });
});
