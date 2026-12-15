import fs, { realpathSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_OWNED_FILE_BYTES } from "../../../lib/harness/owned-asset-dir.mjs";
import { piKnownFireworksModelIds, piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import { installedPiVersion, resolvedPiBinary } from "../../../lib/harnesses/pi/pi-version.mjs";

const SAMPLE = "accounts/fireworks/routers/sample-latest";
const OVERLAY_ONLY = "accounts/fireworks/models/sample-new";

/** A global-npm-style Pi install: bin/pi -> pi-coding-agent, pi-ai nested or hoisted. */
async function fakePi({ scope, layout, catalog }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "fc-pi-catalog-"));
  const modules = path.join(root, "lib/node_modules");
  const agent = path.join(modules, scope, "pi-coding-agent");
  await mkdir(path.join(agent, "dist"), { recursive: true });
  await writeFile(path.join(agent, "package.json"), JSON.stringify({ name: `${scope}/pi-coding-agent`, bin: { pi: "dist/cli.js" } }));
  await writeFile(path.join(agent, "dist/cli.js"), "", { mode: 0o755 });
  const piAi = layout === "nested"
    ? path.join(agent, "node_modules", scope, "pi-ai", "dist")
    : path.join(modules, scope, "pi-ai", "dist");
  await mkdir(path.join(piAi, "providers/data"), { recursive: true });
  if (catalog === "json") {
    await writeFile(
      path.join(piAi, "providers/data/fireworks.json"),
      JSON.stringify({ "openai-completions": { [`chat:${SAMPLE}`]: { id: SAMPLE } } }),
    );
  } else {
    await writeFile(path.join(piAi, "models.generated.js"), `export const M = { id: "${SAMPLE}" };\n`);
  }
  await mkdir(path.join(root, "bin"));
  await symlink(path.join(agent, "dist/cli.js"), path.join(root, "bin/pi"));
  // The fixture root is HOME, and the install's workspace walks stop at HOME,
  // so they never climb into the real home even when TMPDIR is inside it.
  // cwd is a sibling of the install so it is not treated as project-local.
  const agentDir = path.join(root, ".pi/agent");
  const cwd = path.join(root, "work");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd);
  return { env: { HOME: root, PATH: path.join(root, "bin") }, cwd, settingsPath: path.join(agentDir, "settings.json") };
}

describe("piKnownFireworksModelIds", { skip: process.platform === "win32" }, () => {
  it("reads the bundled catalog and the cached pi.dev overlay of a current Pi", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    await writeFile(
      path.join(path.dirname(settingsPath), "models-store.json"),
      JSON.stringify({ fireworks: { models: [{ id: OVERLAY_ONLY }] } }),
    );
    const known = piKnownFireworksModelIds({ settingsPath, env, cwd });
    assert.ok(known.has(SAMPLE));
    assert.ok(known.has(OVERLAY_ONLY));
  });

  it("reads an older Pi's generated catalog", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@mariozechner", layout: "nested", catalog: "js" });
    assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env, cwd })], [SAMPLE]);
  });

  it("keeps the bundled catalog when the overlay is malformed or oversized", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    const file = path.join(path.dirname(settingsPath), "models-store.json");
    for (const overlay of [
      JSON.stringify({ fireworks: { models: {} } }),
      JSON.stringify({ fireworks: { models: [{ id: 42 }] } }),
      JSON.stringify({ fireworks: { models: [{ id: OVERLAY_ONLY }] } }) + " ".repeat(MAX_OWNED_FILE_BYTES),
    ]) {
      await writeFile(file, overlay);
      assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env, cwd })], [SAMPLE]);
    }
  });

  it("reads only inside the fixture when given a cwd", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    const root = realpathSync(path.dirname(cwd));
    const roots = [root, path.dirname(cwd)]; // tmpdir can be a symlink (macOS /var -> /private/var)
    const inside = (p) => roots.some((r) => p === r || p.startsWith(r + path.sep));
    const outside = new Set();
    const originals = {};
    for (const fn of ["existsSync", "statSync", "lstatSync", "realpathSync", "readFileSync", "openSync", "readdirSync"]) {
      originals[fn] = fs[fn];
      // Record and refuse reads outside the fixture, so a regression never touches the real disk.
      fs[fn] = function (p, ...rest) {
        if (typeof p === "string" && !inside(p)) {
          outside.add(p);
          if (fn === "existsSync") return false;
          throw Object.assign(new Error(`blocked read outside the fixture: ${p}`), { code: "ENOENT" });
        }
        return originals[fn].call(this, p, ...rest);
      };
    }
    syncBuiltinESMExports();
    try {
      // Without the cwd option the lookup would walk up from the checkout instead.
      assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env: { ...env, HOME: root, PATH: path.join(root, "bin") }, cwd: path.join(root, "work") })], [SAMPLE]);
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    }
    assert.deepEqual([...outside], []);
  });

  it("resolves a relative PATH entry against cwd and never trusts it", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    const root = path.dirname(cwd);
    // From the fixture root, a relative "bin" names the fixture's Pi. It wins,
    // so it is not trusted and the absolute entry after it is not consulted.
    assert.equal(piKnownFireworksModelIds({ settingsPath, env: { ...env, PATH: `bin${path.delimiter}${env.PATH}` }, cwd: root }), null);
    // From a dir with no bin/pi, the relative entry is skipped and the absolute one is used.
    assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env: { ...env, PATH: `bin${path.delimiter}${env.PATH}` }, cwd })], [SAMPLE]);
    // An empty POSIX entry is the current directory, so a `pi` there wins too.
    assert.equal(piKnownFireworksModelIds({ settingsPath, env: { ...env, PATH: `${path.delimiter}${env.PATH}` }, cwd: path.join(root, "bin") }), null);
    // A relative `pi` that isn't executable doesn't win.
    await writeFile(path.join(cwd, "pi"), "", { mode: 0o644 });
    assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env: { ...env, PATH: `.${path.delimiter}${env.PATH}` }, cwd })], [SAMPLE]);
  });

  it("looks for a Pi outside PATH only under the given home", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    const root = path.dirname(cwd);
    await mkdir(path.join(root, ".local/bin"), { recursive: true });
    await symlink(realpathSync(path.join(root, "bin/pi")), path.join(root, ".local/bin/pi"));
    const otherHome = await mkdtemp(path.join(os.tmpdir(), "fc-pi-other-home-"));
    const noPi = { ...env, PATH: cwd };
    // The ambient HOME has no Pi; the home passed in does.
    // System fallback dirs resolve under an empty fixture root, never the host's /opt/homebrew/bin etc.
    const sysRoot = path.join(root, "sysroot");
    assert.equal(piKnownFireworksModelIds({ settingsPath, env: { ...noPi, HOME: otherHome }, cwd, root: sysRoot }), null);
    assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env: { ...noPi, HOME: otherHome }, cwd, home: root, root: sysRoot })], [SAMPLE]);
    // And a Pi in that root's system dirs is the one found when no home has one.
    // The home is the fixture root with its Pi removed, so the workspace walk
    // up from the package stops inside the fixture, never at the real home.
    await rm(path.join(root, ".local/bin/pi"));
    await mkdir(path.join(sysRoot, "usr/local/bin"), { recursive: true });
    await symlink(realpathSync(path.join(root, "bin/pi")), path.join(sysRoot, "usr/local/bin/pi"));
    assert.deepEqual([...piKnownFireworksModelIds({ settingsPath, env: { ...noPi, HOME: root }, cwd, root: sysRoot })], [SAMPLE]);
  });

  it("fails closed when the working directory was removed", { skip: process.platform === "win32" }, async () => {
    const { env } = await fakePi({ scope: "@earendil-works", layout: "hoisted", catalog: "json" });
    const gone = await mkdtemp(path.join(os.tmpdir(), "fc-pi-gone-cwd-"));
    const previous = process.cwd();
    process.chdir(gone);
    try {
      await rm(gone, { recursive: true });
      // A Pi is on PATH, but the project-local checks can't run without a
      // working directory, so the lookups fail closed instead of trusting it.
      const options = { env, home: env.HOME, root: env.HOME };
      assert.equal(resolvedPiBinary(options), "");
      assert.equal(installedPiVersion(options), "");
      assert.equal(piPackageDir(env, options), null);
      assert.ok(resolvedPiBinary({ ...options, cwd: env.HOME }));
    } finally {
      process.chdir(previous);
    }
  });

  it("ignores a catalog file over the size cap", async () => {
    const scope = "@earendil-works";
    const { env, cwd, settingsPath } = await fakePi({ scope, layout: "hoisted", catalog: "json" });
    const catalog = path.join(path.dirname(cwd), "lib/node_modules", scope, "pi-ai/dist/providers/data/fireworks.json");
    const json = JSON.stringify({ "openai-completions": { [`chat:${SAMPLE}`]: { id: SAMPLE } } });
    await writeFile(catalog, json + " ".repeat(4 * 1024 * 1024));
    assert.equal(piKnownFireworksModelIds({ settingsPath, env, cwd }), null);
  });

  it("returns null without a readable Pi, and in tests", async () => {
    const { env, cwd, settingsPath } = await fakePi({ scope: "@earendil-works", layout: "nested", catalog: "json" });
    assert.equal(piKnownFireworksModelIds({ settingsPath, env: { ...env, PATH: "" }, cwd }), null);
    assert.equal(piKnownFireworksModelIds({ settingsPath, env: { ...env, NEXUS_TEST: "1" }, cwd }), null);
  });
});
