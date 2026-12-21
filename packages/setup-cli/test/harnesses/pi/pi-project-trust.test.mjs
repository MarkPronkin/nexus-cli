import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { assertPiProjectTrustForPaths, backupPath, disablePiFireworks, piDataDir, piNexusProviderStatus, refreshPiGatewayKey } from "../../../lib/harnesses/pi/core.mjs";
import { piExtensionDir } from "../../../lib/harnesses/pi/nexus-extension.mjs";
import { piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import {
  PI_PROJECT_TRUST_MIN_VERSION,
  installedPiVersion,
  resolvedPiBinary,
  parsePiVersion,
  piPackageDirForBinary,
  piProjectTrustIssue,
  piSupportsProjectTrust,
} from "../../../lib/harnesses/pi/pi-version.mjs";
import { chatLanguageModelsPath, makeFireconnectSecretId } from "../../../lib/harnesses/vscode/core.mjs";
import { deleteSecret, setSecret } from "../../../lib/keys/secret-store.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runHarnessForwardMigrations } from "../../../lib/system/forward-migrations.mjs";
import { runFireconnect, seedOnCommandCatalog, withIsolatedProfileEnv } from "../../helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../bin/nexus.mjs");
const TEST_KEY = "fw_test_pi_project_trust_key_12345";
const AZURE_ENDPOINT = "https://example-resource.services.ai.azure.com/openai/v1";
const AZURE_KEY = "azure-test-key-1234567890";

function runIsolatedCliWithoutNexusTest(args, { home, cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const cacheDir = path.join(home, "cache");
    if (args.includes("on")) {
      const previousCacheDir = process.env.NEXUS_CACHE_DIR;
      process.env.NEXUS_CACHE_DIR = cacheDir;
      try {
        seedOnCommandCatalog(home, args);
      } finally {
        if (previousCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
        else process.env.NEXUS_CACHE_DIR = previousCacheDir;
      }
    }
    const childEnv = { ...process.env, ...env };
    delete childEnv.NEXUS_TEST;
    delete childEnv.NEXUS_TEST_PI_VERSION;
    childEnv.HOME = home;
    childEnv.NEXUS_CACHE_DIR = cacheDir;
    childEnv.NEXUS_SECRET_STORE = "memory";
    childEnv.NEXUS_NO_UPDATE_CHECK = "1";
    childEnv.NEXUS_NO_TELEMETRY = "1";
    childEnv.FIREWORKS_API_KEY = env.FIREWORKS_API_KEY ?? "";
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createPiPackageFixture(root, { scope = "@earendil-works", version = "1.8.0", label = version } = {}) {
  const base = path.join(root, `pi-fixture-${label.replace(/[^0-9A-Za-z.-]/g, "_")}`);
  const binDir = path.join(base, "bin");
  const pkgDir = process.platform === "win32"
    ? path.join(binDir, "node_modules", scope, "pi-coding-agent")
    : path.join(base, "lib", "node_modules", scope, "pi-coding-agent");
  await mkdir(path.join(pkgDir, "dist"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: `${scope}/pi-coding-agent`, version, bin: { pi: "dist/cli.js" } }),
  );
  await writeFile(path.join(pkgDir, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
  if (process.platform === "win32") {
    await writeFile(
      path.join(binDir, "pi.cmd"),
      `@echo off\r\nnode "%~dp0\\node_modules\\${scope}\\pi-coding-agent\\dist\\cli.js" %*\r\n`,
    );
  } else {
    await chmod(pkgDir, 0o755);
    await chmod(path.join(pkgDir, "package.json"), 0o644);
    await chmod(path.join(pkgDir, "dist", "cli.js"), 0o755);
    await symlink(path.join(pkgDir, "dist", "cli.js"), path.join(binDir, "pi"));
  }
  return binDir;
}

/**
 * The PATH entry every spec ends with: `node` plus a `pi` stub that has no
 * package metadata. Node's own bin directory can hold a developer's real
 * global `pi` (nvm), and when PATH has no `pi` the resolver falls back to
 * system dirs such as /opt/homebrew/bin. The stub ends the search here, so a
 * spec without a fixture Pi sees an unknown version, never the machine's Pi.
 */
function baseBinDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), "fc-pi-node-"));
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  // Pi discovery reads package.json up to six levels above a binary; nest
  // the stub deep enough that the walk never leaves this temp dir.
  const dir = path.join(root, "a", "b", "c", "d", "e", "bin");
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    // An unprivileged symlink to node.exe can fail, so node's own dir follows
    // the stub dir instead. Stubs for each extension a PATHEXT may list come
    // first, so a global `pi` next to node.exe is never the one found.
    writeFileSync(path.join(dir, "pi.cmd"), "@exit /b 1\r\n");
    writeFileSync(path.join(dir, "pi.exe"), "");
    writeFileSync(path.join(dir, "pi.bat"), "@exit /b 1\r\n");
    return `${dir}${path.delimiter}${path.dirname(process.execPath)}`;
  }
  symlinkSync(process.execPath, path.join(dir, "node"));
  writeFileSync(path.join(dir, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return dir;
}

/**
 * A Pi 1.10.0 install as Pi's own installer lays it out under `home`. By
 * default `~/.local/bin/pi` links to the launcher; with `script`, the launcher
 * in `~/.pi/agent/bin` is the entrypoint itself, which is what the installer
 * does when no user bin directory is on PATH.
 */
async function createManagedPiInstall(home, { script = false } = {}) {
  const agent = path.join(home, ".pi", "agent");
  const launcher = path.join(agent, "bin", "pi");
  const binDir = script ? path.dirname(launcher) : path.join(home, ".local", "bin");
  const bin = path.join(binDir, "pi");
  const install = path.join(agent, "install");
  const pointer = path.join(install, "current-version");
  const manifest = path.join(install, "managed-install.json");
  const release = path.join(install, "releases", "1.10.0");
  const pkgDir = path.join(release, "node_modules", "@earendil-works", "pi-coding-agent");
  const releaseBin = path.join(release, "node_modules", ".bin", "pi");
  const executable = path.join(pkgDir, "dist", "cli.js");
  for (const dir of [binDir, path.dirname(launcher), path.dirname(executable), path.dirname(releaseBin)]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
  }
  const launcherSource = [
    "#!/bin/sh",
    "case \"$0\" in",
    "  */*) pi_launcher=\"$0\" ;;",
    "  *) pi_launcher=$(command -v \"$0\") || exit 127 ;;",
    "esac",
    "while [ -L \"$pi_launcher\" ]; do",
    "  pi_link=$(readlink \"$pi_launcher\") || exit 1",
    "  case \"$pi_link\" in",
    "    /*) pi_launcher=\"$pi_link\" ;;",
    "    *) pi_launcher=${pi_launcher%/*}/$pi_link ;;",
    "  esac",
    "done",
    "pi_bin_dir=${pi_launcher%/*}",
    "pi_agent_dir=${pi_bin_dir%/*}",
    "pi_current_file=$pi_agent_dir/install/current-version",
    "if ! IFS= read -r pi_current_version < \"$pi_current_file\"; then",
    "  printf 'Could not read managed Pi version from %s.\\n' \"$pi_current_file\" >&2",
    "  exit 1",
    "fi",
    "case \"$pi_current_version\" in",
    "  \"\"|.|..|*[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-]*)",
    "    printf 'Managed Pi version file is invalid: %s\\n' \"$pi_current_file\" >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "pi_release_dir=$pi_agent_dir/install/releases/$pi_current_version",
    "pi_release_bin=$pi_release_dir/node_modules/.bin/pi",
    "if [ ! -x \"$pi_release_bin\" ]; then",
    "  printf 'Managed Pi executable is missing: %s\\n' \"$pi_release_bin\" >&2",
    "  exit 1",
    "fi",
    "PI_MANAGED_INSTALL_ROOT=$pi_agent_dir/install",
    "export PI_MANAGED_INSTALL_ROOT",
    "exec \"$pi_release_bin\" \"$@\"",
    "",
  ].join("\n");
  await writeFile(launcher, launcherSource, { mode: 0o755 });
  await writeFile(executable, "#!/bin/sh\nexit 91\n", { mode: 0o755 });
  if (!script) await symlink(path.relative(binDir, launcher), bin);
  await symlink(path.relative(path.dirname(releaseBin), executable), releaseBin);
  await writeFile(path.join(release, "package.json"), JSON.stringify({ private: true }));
  await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent", version: "1.10.0", bin: { pi: "dist/cli.js" },
  }), { mode: 0o644 });
  // The marker as Pi 1.10.0's install.sh writes it.
  const metadata = {
    kind: "pi-managed-install",
    schemaVersion: 1,
    layout: "releases-v1",
    entrypoint: { type: script ? "script" : "symlink", path: bin },
  };
  await writeFile(manifest, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o644 });
  await writeFile(pointer, "1.10.0\n", { mode: 0o644 });
  return { binDir, bin, agent, launcher, launcherSource, pointer, manifest, metadata, release, pkgDir, releaseBin };
}

const BASE_BIN_DIR = baseBinDir();

function pathWithFixture(binDir) {
  return binDir ? `${binDir}${path.delimiter}${BASE_BIN_DIR}` : BASE_BIN_DIR;
}

function runIsolatedForwardMigrations(home, binDir) {
  const env = {
    PATH: pathWithFixture(binDir),
    XDG_CONFIG_DIRS: path.join(home, ".config"),
    XDG_DATA_DIRS: path.join(home, ".local", "share"),
    XDG_RUNTIME_DIR: path.join(home, ".run"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    NEXUS_CACHE_DIR: path.join(home, ".cache", "nexus"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    COPILOT_HOME: path.join(home, ".copilot"),
    COPILOT_PROVIDERS_CONFIG: path.join(home, ".copilot", "providers.json"),
    HERMES_HOME: path.join(home, ".hermes"),
  };
  return withIsolatedProfileEnv(home, async () => {
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      return await runHarnessForwardMigrations(home);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

async function loginHome(home, keyEnv = {}) {
  const server = createServer((req, res) => {
    if (req.url === "/verifyApiKey") {
      res.writeHead(200, {
        "x-fireworks-developer-email": "test@example.com",
        "x-fireworks-account-id": "acct-test",
      });
    } else {
      res.writeHead(404);
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gateway = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await runFireconnect(["login", "--api-key", TEST_KEY], {
      HOME: home,
      NEXUS_GATEWAY_URL: gateway,
      NEXUS_GATEWAY_GRPC_WEB_URL: `${gateway}/web/gateway.Gateway`,
      ...keyEnv,
    });
    assert.equal(res.code, 0, res.stderr || res.stdout);
  } finally {
    server.close();
  }
}

describe("Pi project-trust version gate", () => {
  it("sees no Pi when PATH holds only an empty bin and the base stub", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fc-pi-empty-bin-"));
    try {
      const emptyBin = path.join(root, "empty-bin");
      await mkdir(emptyBin, { recursive: true });
      const env = { HOME: root, PATH: pathWithFixture(emptyBin) };
      // The stub is the `pi` found, so the search ends there: a Pi next to node,
      // or in system dirs (root is the fixture, so none exist), never leaks in.
      const stubDir = BASE_BIN_DIR.split(path.delimiter)[0];
      assert.equal(path.dirname(resolvedPiBinary({ env, home: root, root, cwd: root })), stubDir);
      assert.equal(installedPiVersion({ env, home: root, root, cwd: root }), "");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the active release of a Pi managed launcher without running it", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-install-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      const {
        binDir, bin, agent, launcher, launcherSource, pointer, manifest, metadata, release, pkgDir, releaseBin,
      } = await createManagedPiInstall(home);
      const env = { HOME: home, PATH: binDir };
      const version = () => installedPiVersion({ home, cwd: home, env });
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(env, { cwd: home }), realpathSync(pkgDir));
      const fallbackEnv = { ...env, PATH: path.join(home, "empty-bin") };
      assert.equal(installedPiVersion({ env: fallbackEnv, home, cwd: home, root: home }), "1.10.0");
      assert.equal(piPackageDir(fallbackEnv, { cwd: home, root: home }), realpathSync(pkgDir));

      const nodePathBlock = [
        "# Node.js installed by the Pi installer is not added to shell profiles, so put",
        "# it on PATH for pi's shebang and for child processes: npm in pi update and",
        "# commands run through pi's bash tool.",
        "pi_node_bin=${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin",
        'if [ -x "$pi_node_bin/node" ]; then',
        "  PATH=$pi_node_bin:$PATH",
        "  export PATH",
        "fi",
        "",
      ].join("\n");
      await writeFile(launcher, launcherSource.replace("PI_MANAGED_INSTALL_ROOT=", nodePathBlock + "PI_MANAGED_INSTALL_ROOT="));
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(env, { cwd: home }), realpathSync(pkgDir));

      await writeFile(launcher, launcherSource.replace('releases/$pi_current_version', 'releases/0.73.1'));
      assert.equal(version(), "");
      await writeFile(launcher, launcherSource);
      await mkdir(path.join(agent, ".git"));
      assert.equal(version(), "");
      await rm(path.join(agent, ".git"), { recursive: true });
      for (const marker of [".git", "package.json"]) {
        const checkoutMarker = path.join(path.dirname(home), marker);
        await writeFile(checkoutMarker, "");
        assert.equal(version(), "");
        assert.equal(piPackageDir(env, { cwd: home }), null);
        await rm(checkoutMarker);
      }
      const ancestorManifest = path.join(parent, "package.json");
      await writeFile(ancestorManifest, "{}");
      assert.equal(version(), "");
      assert.equal(piPackageDir(env, { cwd: home }), null);
      assert.ok(piProjectTrustIssue({ env, home, cwd: parent }).includes(JSON.stringify(realpathSync(parent))));
      await rm(ancestorManifest);
      const homeManifest = path.join(home, "package.json");
      await writeFile(homeManifest, "{}");
      assert.equal(version(), "");
      assert.equal(piPackageDir(env, { cwd: home }), null);
      assert.match(piProjectTrustIssue({ env, home, cwd: parent }), /managed Pi.*project marker.*home/i);
      await rm(homeManifest);

      const binManifest = path.join(binDir, "package.json");
      await writeFile(binManifest, "{}");
      const previousPrefix = process.env.NPM_CONFIG_PREFIX;
      process.env.NPM_CONFIG_PREFIX = binDir;
      try {
        assert.equal(installedPiVersion({ env, home, cwd: home, root: home }), "");
        assert.equal(installedPiVersion({ env: { ...env, NPM_CONFIG_PREFIX: binDir }, home, cwd: home, root: home }), "1.10.0");
      } finally {
        if (previousPrefix === undefined) delete process.env.NPM_CONFIG_PREFIX;
        else process.env.NPM_CONFIG_PREFIX = previousPrefix;
      }
      await rm(binManifest);
      assert.equal(version(), "1.10.0");
      const hopDir = path.join(binDir, "hop");
      await mkdir(hopDir, { mode: 0o777 });
      await chmod(hopDir, 0o777);
      const hop = path.join(hopDir, "pi");
      await symlink(path.relative(hopDir, launcher), hop);
      await rm(bin);
      await symlink(hop, bin);
      assert.equal(version(), "");
      await rm(bin);
      await symlink(path.relative(binDir, launcher), bin);

      await writeFile(pointer, "../releases/1.10.0\n");
      assert.equal(version(), "");
      await writeFile(pointer, "1.10.0\n");
      await writeFile(manifest, JSON.stringify({ ...metadata, entrypoint: { ...metadata.entrypoint, path: launcher } }));
      assert.equal(version(), "");
      await writeFile(manifest, JSON.stringify(metadata));
      await chmod(manifest, 0o666);
      assert.equal(version(), "");
      await chmod(manifest, 0o600);
      await chmod(release, 0o775);
      assert.equal(version(), "");
      await chmod(release, 0o755);
      await rm(releaseBin);
      await symlink(launcher, releaseBin);
      assert.equal(version(), "");
    });
  });

  it("reads a Pi managed launcher that is its own entrypoint, only when it is on PATH", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-script-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      const { binDir, bin, launcher, launcherSource, manifest, metadata, pkgDir } = await createManagedPiInstall(home, { script: true });
      assert.equal(bin, launcher);
      const onPath = { HOME: home, PATH: binDir };
      const version = () => installedPiVersion({ env: onPath, home, cwd: home, root: home });
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(onPath, { cwd: home, root: home }), realpathSync(pkgDir));
      // Off PATH it isn't looked for: the shell's own `pi` could be another one.
      assert.equal(installedPiVersion({ env: { HOME: home, PATH: path.join(home, "empty-bin") }, home, cwd: home, root: home }), "");

      // A marker that records a link can't vouch for the launcher run directly, nor the reverse.
      const write = (entrypoint) => writeFile(manifest, JSON.stringify({ ...metadata, entrypoint }));
      await write({ type: "symlink", path: launcher });
      assert.equal(version(), "");
      const link = path.join(home, ".local", "bin", "pi");
      await mkdir(path.dirname(link), { recursive: true, mode: 0o755 });
      await symlink(path.relative(path.dirname(link), launcher), link);
      // After an installer rerun the marker records a link; the launcher run directly
      // is still the same install as long as that link leads to it.
      await write({ type: "symlink", path: link });
      assert.equal(version(), "1.10.0");
      await chmod(path.dirname(link), 0o777);
      assert.equal(version(), "");
      await chmod(path.dirname(link), 0o755);
      await rm(link);
      await symlink(path.join(home, "other-pi"), link);
      await writeFile(path.join(home, "other-pi"), launcherSource, { mode: 0o755 });
      assert.equal(version(), "");
      await rm(link);
      await symlink(path.relative(path.dirname(link), launcher), link);
      await write({ type: "script", path: link });
      assert.equal(version(), "");
      assert.equal(installedPiVersion({ env: { HOME: home, PATH: path.dirname(link) }, home, cwd: home }), "");
      await rm(link);
      await write(metadata.entrypoint);
      assert.equal(version(), "1.10.0");

      await writeFile(launcher, `${launcherSource}# edited\n`);
      assert.equal(version(), "");
      await writeFile(launcher, launcherSource);
      await chmod(launcher, 0o775);
      assert.equal(version(), "");
      await chmod(launcher, 0o755);
      await chmod(binDir, 0o777);
      assert.equal(version(), "");
      await chmod(binDir, 0o755);
      assert.equal(version(), "1.10.0");
    });
  });

  it("`nexus pi on` routes a Pi whose only launcher is ~/.pi/agent/bin/pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-script-on-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      await mkdir(home, { recursive: true, mode: 0o755 });
      await loginHome(home);
      const { binDir, manifest, metadata } = await createManagedPiInstall(home, { script: true });
      const nodeOnly = path.join(parent, "node-bin");
      await mkdir(nodeOnly);
      await symlink(process.execPath, path.join(nodeOnly, "node"));
      const env = { HOME: home, PATH: [binDir, nodeOnly].join(path.delimiter) };
      // The trust check decides: without a marker for this layout, nothing is stored.
      await writeFile(manifest, JSON.stringify({ ...metadata, entrypoint: { ...metadata.entrypoint, type: "npm" } }));
      const refused = await runFireconnect(["pi", "on"], env);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr + refused.stdout, /Could not determine the installed Pi version/);
      assert.equal(existsSync(path.join(home, ".pi", "agent", "auth.json")), false);
      await writeFile(manifest, JSON.stringify(metadata));
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr || on.stdout);
      const auth = JSON.parse(await readFile(path.join(home, ".pi", "agent", "auth.json"), "utf8"));
      assert.equal(auth.fireworks.key, TEST_KEY);
      assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, true);
    });
  });

  it("says to use a terminal, not to install another Pi, when Pi's own launcher is off PATH", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-off-path-", async (home) => {
      const launcher = path.join(home, ".pi", "agent", "bin", "pi");
      await mkdir(path.dirname(launcher), { recursive: true });
      const issue = (env) => piProjectTrustIssue({ env: { HOME: home, ...env }, home, cwd: home, root: home });
      const offPath = { PATH: path.join(home, "empty-bin") };
      assert.match(issue(offPath), /Install or upgrade Pi/);
      await writeFile(launcher, "#!/bin/sh\n", { mode: 0o644 });
      assert.match(issue(offPath), /Install or upgrade Pi/);
      await chmod(launcher, 0o755);
      assert.match(issue(offPath), /~\/\.pi\/agent\/bin, but that is not the `pi` Nexus finds/);
      assert.match(issue(offPath), /Run `nexus pi on` from a terminal where `pi` works\./);
      assert.doesNotMatch(issue(offPath), /npm install/);
      // On PATH it is the Pi being checked, so the usual refusal stands.
      assert.match(issue({ PATH: path.dirname(launcher) }), /Install or upgrade Pi/);
      const linkDir = path.join(home, ".local", "bin");
      await mkdir(linkDir, { recursive: true });
      await symlink(launcher, path.join(linkDir, "pi"));
      assert.match(issue({ PATH: linkDir }), /Install or upgrade Pi/);
    });
  });

  it("preserves later Pi auth and settings edits when an upgrade revokes a legacy routing snapshot", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-legacy-trust-revoke-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const agent = path.join(home, ".pi", "agent");
      const authPath = path.join(agent, "auth.json");
      const settingsPath = path.join(agent, "settings.json");
      const modelsPath = path.join(agent, "models.json");
      await mkdir(agent, { recursive: true });
      await writeFile(authPath, "{}");
      const originalAllowlist = ["example-provider/example-model"];
      await writeFile(settingsPath, JSON.stringify({ enabledModels: originalAllowlist }));
      const originalModels = { providers: { fireworks: { baseUrl: "https://example.test", headers: { "X-Example": "example-value" } } } };
      await writeFile(modelsPath, JSON.stringify(originalModels), { mode: 0o600 });
      const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(on.code, 0, on.stderr);
      for (const [file, kind] of [[authPath, "auth"], [settingsPath, "settings"], [modelsPath, "models"]]) {
        const snapshot = backupPath(piDataDir(home), file, kind);
        const { written, ...legacy } = JSON.parse(await readFile(snapshot, "utf8"));
        assert.ok(written);
        await writeFile(snapshot, JSON.stringify(legacy));
      }
      const oauth = { type: "oauth", access: "example-access" };
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      await writeFile(authPath, JSON.stringify({ ...auth, openrouter: oauth }));
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...settings, enabledModels: ["fireworks/auto"], theme: "dark" }));
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      await writeFile(modelsPath, JSON.stringify({ ...models, example: true }));
      await chmod(modelsPath, 0o644);

      const notes = await runIsolatedForwardMigrations(home, oldBin);
      assert.ok(notes.some((note) => note.startsWith("Pi routing removed:")));
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { openrouter: oauth });
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { enabledModels: originalAllowlist, theme: "dark" });
      assert.deepEqual(JSON.parse(await readFile(modelsPath, "utf8")), {
        providers: { fireworks: { baseUrl: "https://example.test" } },
        example: true,
      });
      assert.equal((await stat(modelsPath)).mode & 0o777, 0o600);
      assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, false);
    });
  });

  for (const [key, expected] of [[TEST_KEY, undefined], ["fw_independent_pi_test_key", "fw_independent_pi_test_key"]]) {
    it(`revokes legacy Pi routing and ${expected ? "preserves a replacement login" : "removes the stored Nexus key"}`, { skip: process.platform === "win32" }, async () => {
      await withTempDir("pi-legacy-login-", async (home) => {
        const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
        await loginHome(home, keyEnv);
        const safeBin = await createPiPackageFixture(home);
        const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
        const authPath = path.join(home, ".pi", "agent", "auth.json");
        await mkdir(path.dirname(authPath), { recursive: true });
        await writeFile(authPath, JSON.stringify({ openrouter: { type: "oauth", access: "example-access" } }));
        const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
        assert.equal(on.code, 0, on.stderr);
        const snapshot = backupPath(piDataDir(home), authPath, "auth");
        const { written, ...legacy } = JSON.parse(await readFile(snapshot, "utf8"));
        assert.ok(written);
        await writeFile(snapshot, JSON.stringify(legacy));
        const auth = JSON.parse(await readFile(authPath, "utf8"));
        await writeFile(authPath, JSON.stringify({ ...auth, fireworks: { type: "api_key", key } }));
        const revoked = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin), ...keyEnv });
        assert.notEqual(revoked.code, 0);
        const after = JSON.parse(await readFile(authPath, "utf8"));
        assert.equal(after.fireworks?.key, expected);
        assert.deepEqual(after.openrouter, auth.openrouter);
        if (!expected) {
          assert.match(revoked.stderr, /routing was removed/);
          return;
        }
        const warning = /auth revocation is incomplete.*remove .* or rotate/i;
        assert.match(revoked.stderr, warning);
        assert.doesNotMatch(revoked.stderr, /routing was removed/);
        const settingsPath = path.join(path.dirname(authPath), "settings.json");
        const modelsPath = path.join(path.dirname(authPath), "models.json");
        assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks");
        assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.fireworks, undefined);
        await assert.rejects(stat(piExtensionDir(settingsPath)), { code: "ENOENT" });
        assert.ok((await readGlobalConfig(home)).harnesses.pi.enabled);

        await withIsolatedProfileEnv(home, async () => {
          const retryEnv = { ...keyEnv, PATH: pathWithFixture(oldBin) };
          const previous = Object.fromEntries(Object.keys(retryEnv).map((name) => [name, process.env[name]]));
          Object.assign(process.env, retryEnv);
          try {
            await setSecret(TEST_KEY, home);
            const migrationNotes = await runIsolatedForwardMigrations(home, oldBin);
            assert.ok(migrationNotes.some((note) => warning.test(note)), migrationNotes.join("\n"));
            const synced = await syncBakedKeys(home, TEST_KEY);
            assert.ok(synced.notes.some((note) => warning.test(note)), synced.notes.join("\n"));
            assert.ok(synced.unconfirmed.some(({ label }) => label === "Pi"));
            assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), after);
            await writeFile(authPath, JSON.stringify({ openrouter: auth.openrouter }));
            await assert.rejects(assertPiProjectTrustForPaths({ home, settingsPath, authPath }), {
              code: "PI_PROJECT_TRUST_REVOKED",
            });
            await assert.rejects(stat(snapshot), { code: "ENOENT" });
            assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, false);
          } finally {
            for (const [name, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }
        });
      });
    });
  }

  it("revokes marked Pi auth with a retry marker and an unreadable key store", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-marked-retry-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
      assert.equal(on.code, 0, on.stderr);
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks.managedBy, "fireconnect");
      const retryDir = path.join(piDataDir(home), "auth-revocation");
      await mkdir(retryDir, { mode: 0o700 });
      const marker = path.join(retryDir, createHash("sha256").update(authPath).digest("hex"));
      await writeFile(marker, "", { mode: 0o600 });
      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((name) => [name, process.env[name]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          await assert.rejects(assertPiProjectTrustForPaths({
            home,
            authPath,
            settingsPath: path.join(path.dirname(authPath), "settings.json"),
            env: { ...process.env, PATH: pathWithFixture(oldBin) },
          }), { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.equal(JSON.parse(await readFile(authPath, "utf8").catch(() => "{}")).fireworks, undefined);
          await assert.rejects(stat(marker), { code: "ENOENT" });
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      });
    });
  });

  it("clears legacy Pi ownership after successful trust revocation", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-revoked-legacy-profile-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(path.dirname(settingsPath), "auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const settings = JSON.stringify({ defaultProvider: "fireworks", defaultModel: "independent" });
      await writeFile(settingsPath, settings);
      const env = { HOME: home, PATH: pathWithFixture(safeBin) };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const legacyState = path.join(piDataDir(home), "state.json");
      await writeFile(legacyState, "{}");
      assert.ok((await readGlobalConfig(home)).harnesses.pi.profiles.previous);

      await assert.rejects(() => assertPiProjectTrustForPaths({
        home, settingsPath, authPath, env: { ...env, PATH: pathWithFixture(oldBin) },
      }), { code: "PI_PROJECT_TRUST_REVOKED" });
      assert.equal(await readFile(settingsPath, "utf8"), settings);
      assert.equal(await piNexusProviderStatus({ home, settingsPath, authPath }), "default");
      assert.equal((await readGlobalConfig(home)).harnesses.pi.profiles?.previous, undefined);
      await assert.rejects(stat(legacyState), { code: "ENOENT" });
    });
  });

  it("snapshots post-revocation edits when Pi trust is repaired before auth retry", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-repaired-pending-auth-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const agent = path.join(home, ".pi", "agent");
      const settingsPath = path.join(agent, "settings.json");
      const authPath = path.join(agent, "auth.json");
      const modelsPath = path.join(agent, "models.json");
      const env = { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const authBackup = backupPath(piDataDir(home), authPath, "auth");
      const { written, ...legacy } = JSON.parse(await readFile(authBackup, "utf8"));
      assert.ok(written);
      await writeFile(authBackup, JSON.stringify(legacy));
      await writeFile(authPath, JSON.stringify({ fireworks: { type: "api_key", key: TEST_KEY } }));

      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((key) => [key, process.env[key]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          await assert.rejects(() => assertPiProjectTrustForPaths({
            home, settingsPath, authPath, modelsPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
          }), { code: "PI_PROJECT_TRUST_FAILED", message: /without making a copy/ });
        } finally {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
      });

      const marker = path.join(piDataDir(home), "auth-revocation", createHash("sha256").update(authPath).digest("hex"));
      assert.ok((await stat(marker)).isFile());
      const edits = [
        [settingsPath, JSON.stringify({ defaultProvider: "fireworks", theme: "new-theme" })],
        [authPath, JSON.stringify({ openrouter: { type: "oauth", access: "new-login" } })],
        [modelsPath, JSON.stringify({ providers: { custom: { models: [] } } })],
      ];
      for (const [file, raw] of edits) await writeFile(file, raw);
      const onAgain = await runFireconnect(["pi", "on"], env);
      assert.equal(onAgain.code, 0, onAgain.stderr);
      const off = await runFireconnect(["pi", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      for (const [file, raw] of edits) {
        assert.equal(await readFile(file, "utf8").catch((error) => error.code), raw);
      }
      await assert.rejects(stat(marker), { code: "ENOENT" });
    });
  });

  it("revokes an unchanged, verified Nexus key from Azure Pi auth", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-azure-legacy-nexus-key-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      await mkdir(path.dirname(authPath), { recursive: true });
      const independentAuth = { openrouter: { type: "oauth", access: "example-access" } };
      const original = JSON.stringify({ ...independentAuth, fireworks: { type: "api_key", key: TEST_KEY } });
      await writeFile(authPath, original);
      const on = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
      assert.equal(on.code, 0, on.stderr);
      const snapshot = JSON.parse(await readFile(backupPath(piDataDir(home), authPath, "auth"), "utf8"));
      assert.equal(snapshot.written, undefined);
      assert.equal(snapshot.snapshot.raw, await readFile(authPath, "utf8"));

      const revoked = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin), ...keyEnv });
      assert.notEqual(revoked.code, 0);
      assert.match(revoked.stderr, /routing was removed/);
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), independentAuth);
    });
  });

  it("revokes unchanged saved Fireworks OAuth from Azure Pi auth", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-azure-saved-oauth-", async (home) => {
      await loginHome(home);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(path.dirname(settingsPath), "auth.json");
      const userAuth = { openrouter: { type: "oauth", access: "example-other-access" } };
      const original = JSON.stringify({ ...userAuth, fireworks: { type: "oauth", access: "example-fireworks-access" } });
      await mkdir(path.dirname(authPath), { recursive: true });
      await writeFile(authPath, original);
      const on = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(on.code, 0, on.stderr);
      const active = backupPath(piDataDir(home), authPath, "auth");
      const snapshot = JSON.parse(await readFile(active, "utf8"));
      assert.equal(snapshot.written, undefined);
      assert.equal(snapshot.snapshot.raw, await readFile(authPath, "utf8"));

      await assert.rejects(assertPiProjectTrustForPaths({
        home, settingsPath, authPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
      }), { code: "PI_PROJECT_TRUST_REVOKED" });
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), userAuth);
      await assert.rejects(stat(active), { code: "ENOENT" });
      const archive = path.join(piDataDir(home), "revoked", path.basename(active));
      const redacted = JSON.parse(await readFile(archive, "utf8"));
      assert.deepEqual(JSON.parse(redacted.snapshot.raw), userAuth);
    });
  });

  it("removes the unverified Pi key without storing a copy and keeps revocation pending", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-legacy-unreadable-key-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const env = { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const azureOn = await runFireconnect(["pi", "on", "--azure"], env);
      assert.equal(azureOn.code, 0, azureOn.stderr);
      const authBackup = backupPath(piDataDir(home), authPath, "auth");
      const settingsBackup = backupPath(piDataDir(home), settingsPath, "settings");
      const { written, ...legacy } = JSON.parse(await readFile(authBackup, "utf8"));
      assert.ok(written);
      await writeFile(authBackup, JSON.stringify({
        ...legacy,
        snapshot: { existed: true, raw: JSON.stringify({ fireworks: { type: "api_key", key: "example-saved-key" } }) },
      }));
      const otherAuth = { openrouter: { type: "oauth", access: "example-access" } };
      const unmarked = { type: "api_key", key: TEST_KEY };
      await writeFile(authPath, JSON.stringify({ ...otherAuth, fireworks: unmarked }));

      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((name) => [name, process.env[name]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          const revoke = () => assertPiProjectTrustForPaths({
            home, settingsPath, authPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
          });
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          const retryDir = path.join(piDataDir(home), "auth-revocation");
          const markerName = createHash("sha256").update(authPath).digest("hex");
          const marker = path.join(retryDir, markerName);
          await writeFile(retryDir, "");
          const notes = await runIsolatedForwardMigrations(home, oldBin);
          assert.ok(notes.some((note) => /Pi trust check failed:.*could not remove the unverified credential/i.test(note)), notes.join("\n"));
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { ...otherAuth, fireworks: unmarked });
          assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.["fireworks-azure"], undefined);
          assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks-azure");
          await assert.rejects(stat(piExtensionDir(settingsPath)), { code: "ENOENT" });
          await rm(retryDir);

          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_FAILED", message: /could not verify.*Fireworks.*without making a copy.*re-enter/i });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          assert.deepEqual(await readdir(retryDir), [markerName]);
          assert.equal((await stat(marker)).mode & 0o777, 0o600);
          assert.match(await readFile(marker, "utf8"), /^[0-9a-f]{64}$/);
          await assert.rejects(readdir(path.join(piDataDir(home), "auth-quarantine")), { code: "ENOENT" });
          assert.deepEqual(JSON.parse(await readFile(authBackup, "utf8")), {
            ...legacy, credentialRedacted: true, snapshot: { existed: true, raw: "{}" },
          });
          assert.ok(await readFile(settingsBackup, "utf8"));
          const pending = (await readGlobalConfig(home)).harnesses.pi;
          assert.equal(pending.enabled, true);
          assert.ok(pending.profiles.previous);
          assert.ok(pending.profiles.managedAzurePaths.includes(modelsPath));
          const movedRetryDir = `${retryDir}-moved`;
          await rename(retryDir, movedRetryDir);
          await symlink(movedRetryDir, retryDir);
          try {
            await assert.rejects(revoke, (error) => {
              assert.equal(error.code, "PI_PROJECT_TRUST_FAILED");
              assert.match(error.message, /could not save Pi auth retry progress/i);
              assert.doesNotMatch(error.message, /could not clean up Pi recovery snapshots/i);
              return true;
            });
          } finally {
            await rm(retryDir);
            await rename(movedRetryDir, retryDir);
          }
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_FAILED", message: /could not verify.*Fireworks/i });
          const previousPath = process.env.PATH;
          try {
            process.env.PATH = pathWithFixture(oldBin);
            const result = await syncBakedKeys(home, "fw_test_rotated_key");
            assert.ok(result.notes.some((note) => /Pi trust check failed:.*could not verify.*Fireworks/i.test(note)), result.notes.join("\n"));
          } finally {
            process.env.PATH = previousPath;
          }

          process.env.KEYRING_FILE_MASTER_KEY = keyEnv.KEYRING_FILE_MASTER_KEY;
          await deleteSecret(home);
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          await assert.rejects(readFile(authBackup, "utf8"), { code: "ENOENT" });
          await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });

          await writeFile(authPath, JSON.stringify({ ...otherAuth, fireworks: unmarked }));
          const azureAgain = await runFireconnect(["pi", "on", "--azure"], env);
          assert.equal(azureAgain.code, 0, azureAgain.stderr);
          await assert.rejects(revoke, {
            code: "PI_PROJECT_TRUST_FAILED", message: /without making a copy.*retry to confirm removal/i,
          });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.["fireworks-azure"], undefined);
          assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks-azure");
          assert.match(await readFile(marker, "utf8"), /^[0-9a-f]{64}$/);
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      });
    });
  });

  it("parses semver versions and gates at 0.79.0+", () => {
    assert.equal(parsePiVersion("1.8.0"), "1.8.0");
    assert.equal(parsePiVersion("v0.79.0-rc.1\n"), "0.79.0-rc.1");
    assert.equal(parsePiVersion("0.73.1"), "0.73.1");
    assert.equal(parsePiVersion(""), "");
    assert.equal(parsePiVersion("unknown"), "");

    assert.equal(piSupportsProjectTrust("0.73.1"), false);
    assert.equal(piSupportsProjectTrust("0.78.9"), false);
    assert.equal(piSupportsProjectTrust("0.79.0-rc.1"), false);
    assert.equal(piSupportsProjectTrust(""), false);
    assert.equal(piSupportsProjectTrust(PI_PROJECT_TRUST_MIN_VERSION), true);
    assert.equal(piSupportsProjectTrust("0.79.1"), true);
    assert.equal(piSupportsProjectTrust("1.8.0"), true);
  });

  it("does not migrate VS Code settings under an ambient config root", { skip: !["linux", "win32"].includes(process.platform) }, async () => {
    await withTempDir("nexus-pi-migration-config-", async (home) => {
      const key = process.platform === "win32" ? "APPDATA" : "XDG_CONFIG_HOME";
      const previous = process.env[key];
      const ambient = path.join(home, "ambient");
      process.env[key] = ambient;
      try {
        const file = chatLanguageModelsPath({ home });
        assert.ok(file.startsWith(ambient + path.sep));
        const original = JSON.stringify([{ apiType: "responses", apiKey: `\${input:${makeFireconnectSecretId()}}` }]);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, original);
        const notes = await runIsolatedForwardMigrations(home, await createPiPackageFixture(home));
        assert.equal(process.env[key], ambient);
        assert.equal(await readFile(file, "utf8"), original);
        assert.ok(!notes.some((note) => note.includes("VS Code's Fireworks provider")));
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    });
  });

  it("recovers legacy allowlists without overriding the selected model or losing later additions", async () => {
    const original = ["anthropic/original"];
    const added = "openai/added";
    for (const [live, expected] of [
      [{ defaultProvider: "openai", defaultModel: "chosen", enabledModels: ["fireworks/auto"] },
        { defaultProvider: "openai", defaultModel: "chosen", enabledModels: [...original, "openai/chosen"] }],
      [{ defaultProvider: "openai", defaultModel: "chosen", enabledModels: [added] },
        { defaultProvider: "openai", defaultModel: "chosen", enabledModels: [added] }],
      [{ defaultProvider: "fireworks", enabledModels: ["fireworks/auto", added] },
        { enabledModels: [...original, added] }],
      [{ defaultProvider: "fireworks-azure" }, { enabledModels: original }],
    ]) {
      await withTempDir("nexus-pi-legacy-allowlist-", async (home) => {
        const settingsPath = path.join(home, "settings.json");
        const authPath = path.join(home, "auth.json");
        const modelsPath = path.join(home, "models.json");
        await writeFile(settingsPath, JSON.stringify(live));
        await writeFile(backupPath(home, settingsPath, "settings"), JSON.stringify({
          snapshot: { existed: true, raw: JSON.stringify({ enabledModels: original }) },
        }));
        await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir: home, home, mergeLegacySnapshot: true });
        assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), expected);
      });
    }
  });

  it("removes files created solely for legacy routing when revoking", async () => {
    await withTempDir("nexus-pi-legacy-absent-", async (home) => {
      const settingsPath = path.join(home, "settings.json");
      const authPath = path.join(home, "auth.json");
      const modelsPath = path.join(home, "models.json");
      const entries = [
        [settingsPath, "settings", { defaultProvider: "fireworks", defaultModel: "auto" }],
        [authPath, "auth", { fireworks: { type: "api_key", key: TEST_KEY, managedBy: "fireconnect" } }],
        [modelsPath, "models", { providers: { fireworks: { models: [] } } }],
      ];
      for (const [file, kind, value] of entries) {
        await writeFile(file, JSON.stringify(value));
        await writeFile(backupPath(home, file, kind), JSON.stringify({ snapshot: { existed: false } }));
      }
      await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir: home, home, mergeLegacySnapshot: true });
      for (const [file] of entries) await assert.rejects(readFile(file), { code: "ENOENT" });
    });
  });

  it("reads installed Pi version from the winning PATH binary's package metadata only and never executes binaries", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-ver-", async (root) => {
      const modules = path.join(root, "lib/node_modules");
      const agent = path.join(modules, "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(agent, "dist"), { recursive: true });
      await writeFile(
        path.join(agent, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(agent, 0o755);
      await chmod(path.join(agent, "package.json"), 0o644);
      // Fails if executed: proves package.json was read without spawning the binary.
      await writeFile(path.join(agent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/cli.js"), 0o755);
      await mkdir(path.join(root, "new-bin"), { recursive: true });
      await symlink(path.join(agent, "dist/cli.js"), path.join(root, "new-bin/pi"));

      // cwd stays in the fixture (beside the install) so the project-local check never walks the checkout.
      const workCwd = path.join(root, "work");
      await mkdir(workCwd);
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "new-bin") }, home: root, root, cwd: workCwd }), "1.8.0");
      assert.equal(piPackageDir({ HOME: root, PATH: path.join(root, "new-bin") }, { cwd: workCwd, root }), realpathSync(agent));

      // A script inside the package that is NOT the declared `bin.pi` entrypoint must fail closed.
      await writeFile(path.join(agent, "dist/other.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/other.js"), 0o755);
      const forgedBin = path.join(root, "forged-bin");
      await mkdir(forgedBin, { recursive: true });
      await symlink(path.join(agent, "dist/other.js"), path.join(forgedBin, "pi"));
      assert.equal(installedPiVersion({ env: { PATH: forgedBin }, home: root, root }), "");

      // World-writable package.json must fail closed.
      await chmod(path.join(agent, "package.json"), 0o666);
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "new-bin") }, home: root, root }), "");
      await chmod(path.join(agent, "package.json"), 0o644);

      // A counterfeit Pi package outside `node_modules/<scope>/pi-coding-agent` must fail closed.
      const counterfeitPkg = path.join(root, "fake-pi-pkg");
      await mkdir(path.join(counterfeitPkg, "dist"), { recursive: true });
      await writeFile(
        path.join(counterfeitPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(counterfeitPkg, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(counterfeitPkg, "dist/cli.js"), 0o755);
      const counterfeitBin = path.join(root, "counterfeit-bin");
      await mkdir(counterfeitBin, { recursive: true });
      await symlink(path.join(counterfeitPkg, "dist/cli.js"), path.join(counterfeitBin, "pi"));
      assert.equal(installedPiVersion({ env: { PATH: counterfeitBin }, home: root, root }), "");

      // A project-local Pi package inside `cwd` or any enclosing git repo (including outer repos of nested repos) must fail closed.
      const localProject = path.join(root, "untrusted-repo");
      await mkdir(path.join(localProject, ".git"), { recursive: true });
      const nestedSubdir = path.join(localProject, "packages", "app");
      await mkdir(path.join(nestedSubdir, ".git"), { recursive: true });
      const localPkg = path.join(localProject, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(localPkg, "dist"), { recursive: true });
      await writeFile(
        path.join(localPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(localPkg, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(localPkg, "dist/cli.js"), 0o755);
      const localBin = path.join(localProject, "node_modules", ".bin");
      await mkdir(localBin, { recursive: true });
      await symlink(path.join(localPkg, "dist/cli.js"), path.join(localBin, "pi"));
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: localProject }),
        "",
      );
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: nestedSubdir }),
        "",
      );
      // Even when Nexus runs from an unrelated directory, a Pi package inside any git checkout must fail closed.
      const unrelatedCwd = path.join(root, "other-dir");
      await mkdir(unrelatedCwd, { recursive: true });
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: unrelatedCwd }),
        "",
      );

      // On Windows, shims must live inside the user's profile / ProgramFiles and outside `cwd`,
      // and a project-local `pi.cmd` in `cwd` shadows PATH and fails closed.
      const winProfile = path.join(root, "win-profile");
      const winBin = path.join(winProfile, "AppData", "Roaming", "npm");
      const winPkg = path.join(winBin, "node_modules", "@earendil-works", "pi-coding-agent");
      const winWorkDir = path.join(root, "win-work");
      await mkdir(path.join(winPkg, "dist"), { recursive: true });
      await mkdir(winWorkDir, { recursive: true });
      await writeFile(
        path.join(winPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(winPkg, "dist", "cli.js"), "console.log('ok');\n");
      const winShim = path.join(winBin, "pi.cmd");
      await writeFile(
        winShim,
        "@echo off\r\nnode \"%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js\" %*\r\n",
      );
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          cwd: winWorkDir,
          env: { USERPROFILE: winProfile },
          home: winProfile,
        }),
        realpathSync(winPkg),
      );
      // Outside the user's profile / ProgramFiles -> refused on Windows.
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          cwd: winWorkDir,
          env: { USERPROFILE: path.join(root, "other-profile") },
          home: path.join(root, "other-profile"),
        }),
        null,
      );
      // A `pi.cmd` in `cwd` shadows PATH on Windows -> refused.
      const winCwd = path.join(root, "win-repo");
      await mkdir(winCwd, { recursive: true });
      await writeFile(path.join(winCwd, "pi.cmd"), "@echo off\r\necho pwned\r\n");
      assert.equal(
        installedPiVersion({
          env: { PATH: winBin, PATHEXT: ".CMD;.EXE", USERPROFILE: winProfile },
          platform: "win32",
          home: winProfile,
          root,
          cwd: winCwd,
        }),
        "",
      );

      // NEXUS_TEST=1 must never bypass Pi version detection or project-trust gating.
      assert.equal(
        installedPiVersion({ env: { NEXUS_TEST: "1", PATH: path.join(root, "empty") }, home: root, root }),
        "",
      );
      assert.match(
        piProjectTrustIssue({ env: { NEXUS_TEST: "1", PATH: path.join(root, "empty") }, home: root, root }),
        /Could not determine/,
      );

      // An earlier older Pi 0.73.1 package on PATH must win over a later 1.8.0 package.
      const oldAgent = path.join(modules, "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldAgent, "dist"), { recursive: true });
      await writeFile(
        path.join(oldAgent, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldAgent, 0o755);
      await chmod(path.join(oldAgent, "package.json"), 0o644);
      await writeFile(path.join(oldAgent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldAgent, "dist/cli.js"), 0o755);
      const oldPkgBin = path.join(root, "old-pkg-bin");
      await mkdir(oldPkgBin, { recursive: true });
      await symlink(path.join(oldAgent, "dist/cli.js"), path.join(oldPkgBin, "pi"));
      assert.equal(
        installedPiVersion({
          env: { PATH: `${oldPkgBin}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "0.73.1",
      );

      // An unverified binary without Pi package metadata must fail closed ("") and NEVER be executed.
      const unverifiedBin = path.join(root, "unverified-bin");
      await mkdir(unverifiedBin, { recursive: true });
      const ranMarker = path.join(root, "unverified-ran.txt");
      const unverifiedScript = path.join(unverifiedBin, "pi");
      await writeFile(unverifiedScript, `#!/bin/sh\necho ran > "${ranMarker}"\necho 1.8.0\n`);
      await chmod(unverifiedScript, 0o755);
      assert.equal(
        installedPiVersion({
          env: { PATH: `${unverifiedBin}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "",
      );
      await assert.rejects(readFile(ranMarker, "utf8"), { code: "ENOENT" });

      // Relative PATH winner before a later absolute supported Pi must return "" without executing it.
      const relMarker = path.join(root, "rel-ran.txt");
      const relBin = path.join(root, "rel-bin");
      await mkdir(relBin, { recursive: true });
      await writeFile(path.join(relBin, "pi"), `#!/bin/sh\necho ran > "${relMarker}"\necho 1.8.0\n`);
      await chmod(path.join(relBin, "pi"), 0o755);
      const relPath = path.relative(process.cwd(), relBin);
      assert.equal(
        installedPiVersion({
          env: { PATH: `${relPath}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "",
      );
      await assert.rejects(readFile(relMarker, "utf8"), { code: "ENOENT" });

      // Relative PATH entries alone must not be executed.
      assert.equal(installedPiVersion({ env: { PATH: "." }, home: root, root }), "");

      // Missing binary with isolated root returns "" (never probes host fallback dirs).
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "empty") }, home: root, root }), "");
    });
  });

  it("exercises production Pi detection with NEXUS_TEST unset (refuses relative/old/unverified Pi, allows 1.8.0)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-prod-", async (root) => {
      const home = path.join(root, "home");
      await mkdir(home, { recursive: true });
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });

      const modules = path.join(root, "lib/node_modules");
      const agent = path.join(modules, "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(agent, "dist"), { recursive: true });
      await writeFile(
        path.join(agent, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(agent, 0o755);
      await chmod(path.join(agent, "package.json"), 0o644);
      await writeFile(path.join(agent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/cli.js"), 0o755);
      const newBin = path.join(root, "new-bin");
      await mkdir(newBin, { recursive: true });
      await symlink(path.join(agent, "dist/cli.js"), path.join(newBin, "pi"));

      const oldAgent = path.join(modules, "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldAgent, "dist"), { recursive: true });
      await writeFile(
        path.join(oldAgent, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldAgent, 0o755);
      await chmod(path.join(oldAgent, "package.json"), 0o644);
      await writeFile(path.join(oldAgent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldAgent, "dist/cli.js"), 0o755);
      const oldPkgBin = path.join(root, "old-pkg-bin");
      await mkdir(oldPkgBin, { recursive: true });
      await symlink(path.join(oldAgent, "dist/cli.js"), path.join(oldPkgBin, "pi"));

      const projectDir = path.join(root, "project");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "pi"), "#!/bin/sh\necho 0.73.1\n");
      await chmod(path.join(projectDir, "pi"), 0o755);

      const modelsPath = path.join(home, ".pi/agent/models.json");
      const nodeDir = BASE_BIN_DIR;

      // Relative `./pi` before an absolute 1.8.0 Pi must fail closed without writing models.json.
      const relRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `.${path.delimiter}${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(relRes.code, 0);
      assert.match(relRes.stderr + relRes.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Empty leading POSIX PATH entry (meaning `.`) before an absolute 1.8.0 Pi must also fail closed.
      const emptyEntryRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${path.delimiter}${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(emptyEntryRes.code, 0);
      assert.match(emptyEntryRes.stderr + emptyEntryRes.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Absolute old Pi 0.73.1 package must be refused without executing it or writing models.json.
      const oldRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${oldPkgBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(oldRes.code, 0);
      assert.match(oldRes.stderr + oldRes.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Absolute 1.8.0 Pi package must succeed through the real production resolver.
      const okRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.equal(okRes.code, 0, okRes.stderr || okRes.stdout);
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.equal(models.providers?.["fireworks-azure"]?.apiKey, AZURE_KEY);
    });
  });

  it("does not normalize away missing directories in POSIX PATH entries", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-path-components-", async (home) => {
      const later = path.join(home, "later");
      await mkdir(later);
      await writeFile(path.join(home, "pi"), "#!/bin/sh\n", { mode: 0o700 });
      const bin = path.join(later, "pi");
      await writeFile(bin, "#!/bin/sh\n", { mode: 0o700 });
      for (const first of [`${home}/missing/..`, "missing/.."]) {
        const env = { HOME: home, PATH: [first, later].join(path.delimiter) };
        assert.equal(resolvedPiBinary({ env, home, cwd: home, root: home }), bin);
      }
    });
  });

  it("verifies the npm Pi reached through an absolute POSIX parent path", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-parent-component-", async (home) => {
      const bin = await createPiPackageFixture(home);
      const child = path.join(bin, "child");
      const alias = path.join(home, "alias");
      const cwd = path.join(home, "work");
      await mkdir(child);
      await mkdir(cwd);
      await symlink(child, alias);
      for (const entry of [`${child}/..`, `${alias}/..`]) {
        const env = { HOME: home, PATH: entry };
        const options = { env, home, cwd, root: home };
        assert.equal(installedPiVersion(options), "1.8.0");
        assert.equal(piProjectTrustIssue(options), "");
      }
    });
  });

  it("explains why a relative PATH winner cannot be trusted", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-relative-", async (home) => {
      await writeFile(path.join(home, "pi"), "#!/bin/sh\n", { mode: 0o700 });
      const issue = piProjectTrustIssue({ env: { HOME: home, PATH: "." }, home, cwd: home, root: home });
      assert.match(issue, /relative PATH entry/);
    });
  });

  it("reports a visible but unverified Pi launcher without running it or trusting a later Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-unverified-", async (home) => {
      const bin = path.join(home, "usr", "bin");
      const cwd = path.join(home, "work");
      await mkdir(bin, { recursive: true });
      await mkdir(cwd);
      const ran = path.join(home, "launcher-ran");
      await writeFile(path.join(bin, "pi"), '#!/bin/sh\n: > "$HOME/launcher-ran"\nprintf "1.9.0\\n"\n', { mode: 0o755 });
      const verifiedBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const missing = piProjectTrustIssue({
        env: { HOME: home, PATH: path.join(home, "empty-bin") },
        home,
        cwd,
        root: path.join(home, "empty-system"),
      });
      assert.match(missing, /Could not determine the installed Pi version/);
      assert.doesNotMatch(missing, /Nexus found `pi`/);

      for (const dirs of [[bin], [bin, verifiedBin]]) {
        const res = await runIsolatedCliWithoutNexusTest(["pi", "on"], {
          home,
          cwd,
          env: { PATH: [...dirs, BASE_BIN_DIR].join(path.delimiter), FIREWORKS_API_KEY: TEST_KEY },
        });
        assert.notEqual(res.code, 0);
        await assert.rejects(readFile(ran, "utf8"), { code: "ENOENT" });
        await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
        assert.match(res.stderr + res.stdout, /Nexus found `pi` but could not verify its installation/);
        assert.match(res.stderr + res.stdout, /verified Pi comes first on PATH/);
      }
    });
  });

  it("reports issues for old versions, unknown versions, and defaultProjectTrust=always", () => {
    assert.match(piProjectTrustIssue({ version: "0.73.1" }), /Pi 0\.73\.1/);
    assert.match(piProjectTrustIssue({ version: "" }), /Could not determine/);
    assert.match(
      piProjectTrustIssue({ settings: { defaultProjectTrust: "always" }, version: "1.8.0" }),
      /defaultProjectTrust/,
    );
    assert.equal(piProjectTrustIssue({ settings: { defaultProjectTrust: "ask" }, version: "0.79.0" }), "");
    assert.equal(piProjectTrustIssue({ settings: { defaultProjectTrust: "never" }, version: "1.8.0" }), "");
  });

  it("refuses `nexus pi on` on Pi 0.73.1 without writing auth.json or settings.json", async () => {
    await withTempDir("fc-pi-old-", async (home) => {
      await loginHome(home);
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      const modelsPath = path.join(home, ".pi/agent/models.json");

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /Pi 0\.73\.1.*0\.79\.0/s);

      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(piExtensionDir(settingsPath), "index.js"), "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on` when Pi version cannot be determined", async () => {
    await withTempDir("fc-pi-unknown-", async (home) => {
      await loginHome(home);
      const emptyBin = path.join(home, "empty-bin");
      await mkdir(emptyBin, { recursive: true });
      const authPath = path.join(home, ".pi/agent/auth.json");

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(emptyBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on` when defaultProjectTrust is always, even on Pi 1.8.0", async () => {
    await withTempDir("fc-pi-always-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const originalSettings = `${JSON.stringify({ defaultProjectTrust: "always" }, null, 2)}\n`;
      await writeFile(settingsPath, originalSettings);

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /defaultProjectTrust.*"always"/s);

      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(path.dirname(settingsPath), "models.json"), "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on --azure` on Pi 0.73.1 and when defaultProjectTrust is always", async () => {
    await withTempDir("fc-pi-azure-gate-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const modelsPath = path.join(home, ".pi/agent/models.json");
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });

      const oldRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(oldRes.code, 0);
      assert.match(oldRes.stderr + oldRes.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "always" }));
      const alwaysRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(alwaysRes.code, 0);
      assert.match(alwaysRes.stderr + alwaysRes.stdout, /defaultProjectTrust/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("allows `nexus pi on` on Pi 0.79.0+, warns on status if downgraded, and always allows `off`", async () => {
    await withTempDir("fc-pi-ok-", async (home) => {
      await loginHome(home);
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));

      const onRes = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks?.key, TEST_KEY);

      const statusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(statusRes.code, 0, statusRes.stderr || statusRes.stdout);
      assert.match(statusRes.stdout + statusRes.stderr, /Pi 0\.73\.1/);

      const routedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...routedSettings, defaultProjectTrust: "always" }));
      const alwaysStatusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(alwaysStatusRes.code, 0, alwaysStatusRes.stderr || alwaysStatusRes.stdout);
      assert.match(alwaysStatusRes.stdout + alwaysStatusRes.stderr, /defaultProjectTrust/);

      const offRes = await runFireconnect(["pi", "off"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(offRes.code, 0, offRes.stderr || offRes.stdout);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("warns in human `nexus pi status` for Azure-routed Pi when downgraded", async () => {
    await withTempDir("fc-pi-azure-status-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const onRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);

      const statusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(statusRes.code, 0, statusRes.stderr || statusRes.stdout);
      assert.match(statusRes.stdout + statusRes.stderr, /Pi 0\.73\.1/);
    });
  });

  it("gates refreshPiGatewayKey on Pi project trust and revokes managed key on refusal", async () => {
    await withTempDir("fc-pi-refresh-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      const settingsPath = path.join(agentDir, "settings.json");
      const authPath = path.join(agentDir, "auth.json");
      await mkdir(agentDir, { recursive: true });
      const originalAuth = JSON.stringify({
        fireworks: { type: "api_key", key: "fw_old_key_1234567890", managedBy: "fireconnect" },
      });
      await writeFile(authPath, originalAuth);
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "always" }));

      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          env: { PATH: newBin },
          home,
        }),
        /defaultProjectTrust/,
      );
      const afterAlways = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterAlways.fireworks, undefined);

      await writeFile(authPath, originalAuth);
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));
      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          env: { PATH: oldBin },
          home,
        }),
        /Pi 0\.73\.1/,
      );
      const afterOld = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterOld.fireworks, undefined);

      await writeFile(authPath, originalAuth);
      const refreshed = await refreshPiGatewayKey({
        authPath,
        fireworksKey: "fw_new_key_1234567890",
        env: { PATH: newBin },
        home,
      });
      assert.equal(refreshed, true);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks.key, "fw_new_key_1234567890");
    });
  });

  it("revokes previously stored Nexus-managed Pi credentials when re-enabling under unsafe Pi", async () => {
    await withTempDir("fc-pi-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);
      const authPath = path.join(home, ".pi/agent/auth.json");
      assert.equal(JSON.parse(await readFile(authPath, "utf8")).fireworks.managedBy, "fireconnect");

      const onUnsafe = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(onUnsafe.code, 0);
      assert.match(onUnsafe.stderr + onUnsafe.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("checks canonical ~/.pi/agent/settings.json even when --settings-path points elsewhere", async () => {
    await withTempDir("fc-pi-custom-settings-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      await writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
      const customSettings = path.join(agentDir, "custom-settings.json");
      await writeFile(customSettings, JSON.stringify({ defaultProjectTrust: "ask" }));

      const res = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /defaultProjectTrust/);
      await assert.rejects(readFile(path.join(agentDir, "auth.json"), "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses non-regular Pi settings.json (FIFO) without hanging during refreshPiGatewayKey", { skip: process.platform === "win32", timeout: 5000 }, async () => {
    await withTempDir("fc-pi-fifo-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      const authPath = path.join(agentDir, "auth.json");
      const settingsPath = path.join(agentDir, "settings.json");
      await writeFile(
        authPath,
        JSON.stringify({ fireworks: { type: "api_key", key: "fw_old_key_1234567890", managedBy: "fireconnect" } }),
      );
      const mkfifo = spawnSync("mkfifo", [settingsPath], { encoding: "utf8" });
      assert.equal(mkfifo.status, 0, mkfifo.stderr || "mkfifo failed");

      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          home,
          env: { HOME: home, PATH: newBin },
        }),
        /non-regular/,
      );
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("parses JSONC settings (BOM, comments, trailing commas) and revokes managed credentials on trust failure", async () => {
    await withTempDir("fc-pi-jsonc-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      const settingsPath = path.join(agentDir, "settings.json");
      const authPath = path.join(agentDir, "auth.json");
      await writeFile(
        settingsPath,
        '\uFEFF{\n  // user comment\n  "defaultProjectTrust": "always",\n}\n',
      );
      await writeFile(
        authPath,
        JSON.stringify({ fireworks: { type: "api_key", key: "fw_same_key_1234567890", managedBy: "fireconnect" } }),
      );

      // Even when the stored key already matches fireworksKey, refreshPiGatewayKey must
      // validate trust and revoke the managed key under JSONC defaultProjectTrust=always.
      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_same_key_1234567890",
          env: { PATH: newBin },
          home,
        }),
        /defaultProjectTrust/,
      );
      const after = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(after.fireworks, undefined);
    });
  });

  it("revokes previously stored Nexus-managed Azure credentials when re-enabling under unsafe Pi", async () => {
    await withTempDir("fc-pi-revoke-azure-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const cfgRes = await runFireconnect(
        [
          "configure",
          "--provider",
          "azure",
          "--base-url",
          "https://example.services.ai.azure.com/openai/v1",
          "--api-key",
          "az_test_key_1234567890",
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgRes.code, 0, cfgRes.stderr);

      const onOk = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      const modelsPath = path.join(home, ".pi/agent/models.json");
      assert.equal(
        JSON.parse(await readFile(modelsPath, "utf8")).providers["fireworks-azure"].apiKey,
        "az_test_key_1234567890",
      );

      const onUnsafe = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(onUnsafe.code, 0);
      assert.match(onUnsafe.stderr + onUnsafe.stdout, /Pi 0\.73\.1/);
      const afterModels = await readFile(modelsPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterModels?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("rejects a project-local Pi package in a no-.git workspace with a nested cwd", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-nogit-", async (root) => {
      const projectRoot = path.join(root, "exported-project");
      const nestedCwd = path.join(projectRoot, "apps", "web");
      const localPkg = path.join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent");
      const localBin = path.join(projectRoot, "node_modules", ".bin");
      await mkdir(nestedCwd, { recursive: true });
      await mkdir(path.join(localPkg, "dist"), { recursive: true });
      await mkdir(localBin, { recursive: true });
      await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "exported-project" }));
      await writeFile(
        path.join(localPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(localPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(localPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(localPkg, "dist", "cli.js"), path.join(localBin, "pi"));

      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: nestedCwd }),
        "",
      );
      const unrelatedCwd = path.join(root, "elsewhere");
      await mkdir(unrelatedCwd, { recursive: true });
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: unrelatedCwd }),
        "",
      );
    });
  });

  it("reports that Pi routing was removed when key sync hits an unsafe Pi version", async () => {
    await withTempDir("fc-pi-sync-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);
      const authPath = path.join(home, ".pi/agent/auth.json");
      assert.equal(JSON.parse(await readFile(authPath, "utf8")).fireworks.managedBy, "fireconnect");

      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(oldBin);
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }

      const piNote = result.notes.find((note) => note.includes("Pi routing removed:"));
      assert.ok(piNote, `expected a Pi routing-removed note, got: ${JSON.stringify(result.notes)}`);
      assert.match(piNote, /Pi 0\.73\.1/);
      assert.match(piNote, /Existing Nexus Pi routing was removed\./);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("preserves literal POSIX PATH entries with spaces/quotes instead of skipping to a later Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-posix-path-", async (root) => {
      const literalDir = path.join(root, "old-bin ");
      const oldPkg = path.join(root, "old-lib", "node_modules", "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldPkg, "dist"), { recursive: true });
      await mkdir(literalDir, { recursive: true });
      await writeFile(
        path.join(oldPkg, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldPkg, 0o755);
      await chmod(path.join(oldPkg, "package.json"), 0o644);
      await writeFile(path.join(oldPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(oldPkg, "dist", "cli.js"), path.join(literalDir, "pi"));

      const newBin = await createPiPackageFixture(root, { version: "1.8.0" });
      assert.equal(
        installedPiVersion({ env: { PATH: `${literalDir}:${newBin}` }, home: root, root }),
        "0.73.1",
      );
    });
  });

  it("warns in status and revokes managed credentials when canonical settings.json is a symlink", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-symlink-canon-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });

      const onOk = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      assert.equal(JSON.parse(await readFile(customAuth, "utf8")).fireworks.managedBy, "fireconnect");

      // Replace canonical ~/.pi/agent/settings.json with a symlink pointing to unsafe trust settings.
      const realTarget = path.join(home, "target-settings.json");
      await writeFile(realTarget, JSON.stringify({ defaultProjectTrust: "always" }));
      const canonDir = path.join(home, ".pi", "agent");
      await mkdir(canonDir, { recursive: true });
      await symlink(realTarget, path.join(canonDir, "settings.json"));

      const statusRes = await runFireconnect(
        ["pi", "status", "--settings-path", customSettings, "--json"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.match(statusJson.projectTrustIssue ?? "", /Cannot verify Pi project-trust settings/);

      const onAgain = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onAgain.code, 0);
      await assert.rejects(readFile(customAuth, "utf8"), { code: "ENOENT" });
    });
  });

  it("fails closed on empty POSIX PATH instead of approving a fallback Pi binary", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-empty-path-", async (root) => {
      const globalBin = path.join(root, ".local", "bin");
      const globalPkg = path.join(root, ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(globalPkg, "dist"), { recursive: true });
      await mkdir(globalBin, { recursive: true });
      await writeFile(
        path.join(globalPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(globalPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(globalPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(globalPkg, "dist", "cli.js"), path.join(globalBin, "pi"));

      const projectDir = path.join(root, "project");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "pi"), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(projectDir, "pi"), 0o755);

      assert.equal(
        installedPiVersion({ env: { PATH: "" }, home: root, root, cwd: projectDir }),
        "",
      );
      assert.equal(
        installedPiVersion({ env: { PATH: "" }, home: root, root, cwd: root }),
        "",
      );
    });
  });

  it("revokes canonical managed credentials when a custom --settings-path fails canonical trust", async () => {
    await withTempDir("fc-pi-custom-canon-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const canonSettings = path.join(home, ".pi", "agent", "settings.json");
      const canonAuth = path.join(home, ".pi", "agent", "auth.json");

      const onCanon = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCanon.code, 0, onCanon.stderr);
      assert.equal(JSON.parse(await readFile(canonAuth, "utf8")).fireworks.managedBy, "fireconnect");

      const existing = JSON.parse(await readFile(canonSettings, "utf8"));
      await writeFile(canonSettings, JSON.stringify({ ...existing, defaultProjectTrust: "always" }));

      const customSettings = path.join(home, "other-pi", "settings.json");
      await mkdir(path.dirname(customSettings), { recursive: true });
      const onCustom = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onCustom.code, 0);
      await assert.rejects(readFile(canonAuth, "utf8"), { code: "ENOENT" });
    });
  });

  it("revokes managed credentials when custom settings.json is unreadable and leaves user-owned Azure models untouched", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-unreadable-custom-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });

      const onOk = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      assert.equal(JSON.parse(await readFile(customAuth, "utf8")).fireworks.managedBy, "fireconnect");

      // Place a user-owned canonical models.json with fireworks-azure (no Nexus profile/routing).
      const canonDir = path.join(home, ".pi", "agent");
      const canonModels = path.join(canonDir, "models.json");
      await mkdir(canonDir, { recursive: true });
      await writeFile(canonModels, JSON.stringify({ providers: { "fireworks-azure": { apiKey: "user-owned" } } }));

      // Corrupt custom settings.json so reading it throws.
      await writeFile(customSettings, "{not valid json");

      const onFail = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onFail.code, 0);
      await assert.rejects(readFile(customAuth, "utf8"), { code: "ENOENT" });
      assert.equal(
        JSON.parse(await readFile(canonModels, "utf8")).providers["fireworks-azure"].apiKey,
        "user-owned",
      );
    });
  });

  it("allows global nvm-style and home-with-package.json Pi installs (stops workspace walk at global/home roots)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-nvm-home-", async (home) => {
      // Simulate ~/.git, ~/package.json, and ~/.nvm/.git + ~/.nvm/package.json.
      await mkdir(path.join(home, ".git"), { recursive: true });
      await writeFile(path.join(home, "package.json"), JSON.stringify({ name: "home-dotfiles" }));
      const nvmDir = path.join(home, ".nvm");
      await mkdir(path.join(nvmDir, ".git"), { recursive: true });
      await writeFile(path.join(nvmDir, "package.json"), JSON.stringify({ name: "nvm" }));
      const nodeRoot = path.join(nvmDir, "versions", "node", "v22.14.0");
      const binDir = path.join(nodeRoot, "bin");
      const pkgDir = path.join(nodeRoot, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(pkgDir, "dist"), { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(pkgDir, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(pkgDir, 0o755);
      await chmod(path.join(pkgDir, "package.json"), 0o644);
      await chmod(path.join(pkgDir, "dist", "cli.js"), 0o755);
      await symlink(path.join(pkgDir, "dist", "cli.js"), path.join(binDir, "pi"));

      const version = installedPiVersion({
        env: { HOME: home, PATH: binDir },
        home,
        cwd: "/",
      });
      assert.equal(version, "1.8.0");
    });
  });

  for (const { trustedAtSync, azure } of [
    { trustedAtSync: false, azure: false },
    { trustedAtSync: true, azure: false },
    { trustedAtSync: true, azure: true },
  ]) {
    it(`revokes hashless Pi auth when trust fails ${trustedAtSync ? "after" : "during"} key sync (${azure ? "Azure" : "Fireworks"})`, { skip: process.platform === "win32" }, async () => {
      await withTempDir("pi-sync-retiring-key-", async (home) => {
        const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
        await loginHome(home, keyEnv);
        const safeBin = await createPiPackageFixture(home);
        const unsafeBin = await createPiPackageFixture(home, { version: "0.73.1" });
        const authPath = path.join(home, ".pi", "agent", "auth.json");
        const userAuth = { openrouter: { type: "oauth", access: "example-access" } };
        const args = ["pi", "on"];
        if (azure) {
          args.push("--azure");
          await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
        }
        const on = await runFireconnect(args, { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
        assert.equal(on.code, 0, on.stderr);
        const backup = backupPath(piDataDir(home), authPath, "auth");
        const { written, ...legacy } = JSON.parse(await readFile(backup, "utf8"));
        if (azure) {
          assert.equal(written, undefined);
        } else {
          assert.ok(written);
          await writeFile(backup, JSON.stringify(legacy));
        }
        await writeFile(authPath, JSON.stringify({ ...userAuth, fireworks: { type: "api_key", key: TEST_KEY } }));

        await withIsolatedProfileEnv(home, async () => {
          const syncEnv = { ...keyEnv, PATH: pathWithFixture(trustedAtSync ? safeBin : unsafeBin) };
          const previous = Object.fromEntries(Object.keys(syncEnv).map((key) => [key, process.env[key]]));
          Object.assign(process.env, syncEnv);
          try {
            const rotated = "fw_test_rotated_key_12345";
            await setSecret(rotated, home);
            const result = await syncBakedKeys(home, rotated, { previousKey: TEST_KEY });
            if (trustedAtSync) {
              const syncedAuth = JSON.parse(await readFile(authPath, "utf8"));
              await assert.rejects(assertPiProjectTrustForPaths({
                home,
                authPath,
                settingsPath: path.join(path.dirname(authPath), "settings.json"),
                env: { ...process.env, PATH: pathWithFixture(unsafeBin) },
              }), { code: "PI_PROJECT_TRUST_REVOKED" });
              assert.deepEqual(syncedAuth, { ...userAuth, fireworks: { type: "api_key", key: rotated } });
              assert.deepEqual(result.unconfirmed, []);
            } else {
              assert.ok(result.notes.some((note) => note.startsWith("Pi routing removed:")), result.notes.join("\n"));
            }
            assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), userAuth);
          } finally {
            for (const [key, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }
        });
      });
    });
  }

  it("omits revoked Pi from syncBakedKeys unconfirmed and clears harnesses.pi.enabled", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-revoke-clean-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const { readGlobalConfig } = await import("../../../lib/config/global-config.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        const result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
        assert.ok(result.notes.some((line) => /Pi routing removed/i.test(line)), JSON.stringify(result));
        assert.equal(result.unconfirmed.length, 0, JSON.stringify(result.unconfirmed));
      } finally {
        process.env.PATH = prevPath;
      }
      const cfg = await readGlobalConfig(home);
      assert.equal(cfg.harnesses.pi?.enabled, false);
    });
  });

  it("revokes managed Azure credentials on `nexus pi on --azure` when settings.json is unreadable", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-unreadable-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      await writeFile(settingsPath, "{not valid json");

      const onFail = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onFail.code, 0);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("revokes managed Azure credentials during refreshPiCatalog upgrade when Pi is unsafe", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-upgrade-azure-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("restores pre-existing provider settings without their saved credentials on trust-failure revocation", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-restore-user-providers-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const agentDir = path.join(home, ".pi", "agent");
      await mkdir(agentDir, { recursive: true });
      const modelsPath = path.join(agentDir, "models.json");
      const preExisting = {
        providers: {
          fireworks: { baseUrl: "https://user-fw.example/v1", models: [{ id: "user-fw-model" }] },
          "fireworks-azure": { baseUrl: "https://user-az.example/v1", apiKey: "user-az-key", models: [{ id: "user-az-model" }] },
        },
      };
      await writeFile(modelsPath, JSON.stringify(preExisting, null, 2));

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      await writeFile(modelsPath, JSON.stringify(preExisting, null, 2));
      const onUnsafe = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(onUnsafe.code, 0);

      const restored = JSON.parse(await readFile(modelsPath, "utf8"));
      const { apiKey: _savedKey, ...azureSettings } = preExisting.providers["fireworks-azure"];
      assert.deepEqual(restored, { providers: { ...preExisting.providers, "fireworks-azure": azureSettings } });
      const active = backupPath(piDataDir(home), modelsPath, "models");
      await assert.rejects(readFile(active, "utf8"), { code: "ENOENT" });
      const snapshot = JSON.parse(await readFile(path.join(path.dirname(active), "revoked", path.basename(active)), "utf8"));
      assert.deepEqual(JSON.parse(snapshot.snapshot.raw), restored);

      const edited = { ...restored, providers: { ...restored.providers, openai: { models: [{ id: "example-new" }] } } };
      const editedRaw = JSON.stringify(edited);
      await writeFile(modelsPath, editedRaw);
      const onAgain = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAgain.code, 0, onAgain.stderr);
      const off = await runFireconnect(["pi", "off"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(modelsPath, "utf8"), editedRaw);
    });
  });

  for (const [reason, version, trust, expectedIssue] of [
    ["project trust changes to always", "1.8.0", "always", /defaultProjectTrust/],
    ["the installed Pi version is unsupported", "0.73.1", "ask", /Pi 0\.73\.1 automatically runs/],
    ["the installed Pi version is unknown", null, "ask", /Could not determine the installed Pi version/],
  ]) it(`withholds saved Fireworks credentials and redacts recovery when ${reason}`, { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-unsafe-trust-recovery-", async (home) => {
      await loginHome(home);
      const bin = await createPiPackageFixture(home);
      const env = { HOME: home, PATH: pathWithFixture(bin) };
      const agent = path.join(home, ".pi", "agent");
      const authPath = path.join(agent, "auth.json");
      const settingsPath = path.join(agent, "settings.json");
      const modelsPath = path.join(agent, "models.json");
      const savedAuth = { fireworks: { type: "api_key", key: "fw_before_nexus" }, anthropic: { type: "api_key", key: "example-other" } };
      const savedModels = { providers: { fireworks: { apiKey: "fw_before_nexus", headers: { "X-Example": "example-secret" }, models: [] } } };
      await mkdir(agent, { recursive: true });
      await writeFile(authPath, JSON.stringify(savedAuth));
      await writeFile(modelsPath, JSON.stringify(savedModels));
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...settings, defaultProjectTrust: trust }));
      const unsafeBin = version === "1.8.0" ? bin : version
        ? await createPiPackageFixture(home, { scope: "@mariozechner", version })
        : null;
      const revoked = await runFireconnect(["pi", "on"], { ...env, PATH: pathWithFixture(unsafeBin) });
      assert.notEqual(revoked.code, 0);
      assert.match(revoked.stderr, expectedIssue);
      assert.match(revoked.stderr, /routing was removed/);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.deepEqual(auth, { anthropic: savedAuth.anthropic });
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.equal(models.providers?.fireworks?.apiKey, undefined);
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultProjectTrust, trust);
      assert.match(revoked.stderr, /credentials.*recovery/i);
      for (const [file, kind, redacted] of [
        [authPath, "auth", { anthropic: savedAuth.anthropic }],
        [modelsPath, "models", { providers: { fireworks: { models: [] } } }],
      ]) {
        const active = backupPath(piDataDir(home), file, kind);
        await assert.rejects(readFile(active, "utf8"), { code: "ENOENT" });
        const snapshot = JSON.parse(await readFile(path.join(path.dirname(active), "revoked", path.basename(active)), "utf8"));
        assert.deepEqual(JSON.parse(snapshot.snapshot.raw), redacted);
      }
    });
  });

  it("revokes retained managed Azure credentials during refreshPiCatalog after provider switch", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-upgrade-azure-switched-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      await writeFile(settingsPath, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("recognizes global Pi under a custom NVM_DIR outside HOME containing .git", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-custom-nvm-dir-", async (root) => {
      const home = path.join(root, "home");
      const customNvm = path.join(root, "opt-nvm");
      const binDir = path.join(customNvm, "versions", "node", "v22.0.0", "bin");
      const pkgDir = path.join(customNvm, "versions", "node", "v22.0.0", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(home, { recursive: true });
      await mkdir(path.join(customNvm, ".git"), { recursive: true });
      await mkdir(binDir, { recursive: true });
      await mkdir(path.join(pkgDir, "dist"), { recursive: true });
      await chmod(pkgDir, 0o755);
      await writeFile(path.join(customNvm, "package.json"), JSON.stringify({ name: "nvm" }));
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
        { mode: 0o644 },
      );
      await chmod(path.join(pkgDir, "package.json"), 0o644);
      const cliPath = path.join(pkgDir, "dist", "cli.js");
      await writeFile(cliPath, "#!/usr/bin/env node\n", { mode: 0o755 });
      await chmod(cliPath, 0o755);
      await symlink(cliPath, path.join(binDir, "pi"));

      const version = installedPiVersion({
        home,
        cwd: "/",
        env: { ...process.env, HOME: home, NVM_DIR: customNvm, PATH: binDir },
      });
      assert.equal(version, "1.8.0");
    });
  });

  it("removes retained Azure provider on trust failure when models snapshot exists without settings snapshot", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-partial-backup-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, settingsPath, "settings"), { force: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));

      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("discovers backup-only custom Azure Pi config during forward migrations and emits Pi routing removed note", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-backup-only-migration-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const customSettings = path.join(home, "custom-pi", "settings.json");
      const customModels = path.join(home, "custom-pi", "models.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);

      const notes = await runIsolatedForwardMigrations(home, oldBin);
      assert.ok(notes.some((note) => note.startsWith("Pi routing removed:")), `expected Pi routing removed note, got: ${JSON.stringify(notes)}`);
      await assert.rejects(readFile(customModels, "utf8"), { code: "ENOENT" });
    });
  });

  it("validates same-directory alternate Pi settings in syncBakedKeys and revokes shared auth on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-same-dir-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const altSettings = path.join(home, ".pi", "agent", "alt-settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");

      const onDefault = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onDefault.code, 0, onDefault.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      const alt = JSON.parse(await readFile(altSettings, "utf8"));
      alt.defaultProjectTrust = "always";
      await writeFile(altSettings, JSON.stringify(alt, null, 2));

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = newBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(
        result.notes.some((note) => note.includes("Pi routing in") && note.includes("removed:")),
        `expected custom-path removal note, got: ${JSON.stringify(result.notes)}`,
      );
      assert.equal(
        result.notes.some((note) => note.startsWith("Updated Pi's Fireworks settings with this key")),
        false,
        `expected superseded update note to be removed, got: ${JSON.stringify(result.notes)}`,
      );
      const remainingAuth = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(remainingAuth.fireworks, undefined);
      const canonicalSettingsAfter = await readFile(path.join(home, ".pi", "agent", "settings.json"), "utf8")
        .then((raw) => JSON.parse(raw))
        .catch(() => ({}));
      assert.notEqual(canonicalSettingsAfter.defaultProvider, "fireworks");
      const globalCfgAfter = JSON.parse(await readFile(path.join(home, ".nexus", "config.json"), "utf8"));
      assert.equal(globalCfgAfter?.harnesses?.pi?.enabled, false);
    });
  });

  it("allows home-resident global Pi installs (nvm, volta, Windows APPDATA/npm) when cwd is $HOME", async () => {
    await withTempDir("fc-pi-home-cwd-", async (home) => {
      if (process.platform !== "win32") {
        // ~/.nvm global install with cwd === home
        const nvmPkg = path.join(home, ".nvm", "versions", "node", "v22.0.0", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
        const nvmBin = path.join(home, ".nvm", "versions", "node", "v22.0.0", "bin");
        await mkdir(path.join(nvmPkg, "dist"), { recursive: true });
        await mkdir(nvmBin, { recursive: true });
        await writeFile(path.join(nvmPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
        await writeFile(path.join(nvmPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
        await chmod(nvmPkg, 0o755);
        await chmod(path.join(nvmPkg, "package.json"), 0o644);
        await chmod(path.join(nvmPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(nvmPkg, "dist", "cli.js"), path.join(nvmBin, "pi"));
        assert.equal(
          installedPiVersion({ home, cwd: home, env: { ...process.env, HOME: home, PATH: nvmBin } }),
          "1.8.0",
        );

        // ~/.volta/tools/image/packages/<pkg> with its own package.json and cwd === home
        const voltaPkgRoot = path.join(home, ".volta", "tools", "image", "packages", "@earendil-works_pi-coding-agent");
        const voltaPkg = path.join(voltaPkgRoot, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
        const voltaBin = path.join(voltaPkgRoot, "bin");
        await mkdir(path.join(voltaPkg, "dist"), { recursive: true });
        await mkdir(voltaBin, { recursive: true });
        await writeFile(path.join(voltaPkgRoot, "package.json"), JSON.stringify({ name: "volta-image" }));
        await writeFile(path.join(voltaPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
        await writeFile(path.join(voltaPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
        await chmod(voltaPkg, 0o755);
        await chmod(path.join(voltaPkg, "package.json"), 0o644);
        await chmod(path.join(voltaPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(voltaPkg, "dist", "cli.js"), path.join(voltaBin, "pi"));
        assert.equal(
          installedPiVersion({ home, cwd: home, env: { ...process.env, HOME: home, PATH: voltaBin } }),
          "1.8.0",
        );
      }

      // Windows %APPDATA%\npm with lowercase `path` env key and cwd === home
      const appData = path.join(home, "AppData", "Roaming");
      const winNpm = path.join(appData, "npm");
      const winPkg = path.join(winNpm, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(winPkg, "dist"), { recursive: true });
      await writeFile(path.join(winPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
      await writeFile(path.join(winPkg, "dist", "cli.js"), "console.log('pi');\n");
      const winShim = path.join(winNpm, "pi.cmd");
      await writeFile(
        winShim,
        "@echo off\r\nnode \"%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js\" %*\r\n",
      );
      if (process.platform !== "win32") {
        await chmod(winPkg, 0o755);
        await chmod(path.join(winPkg, "package.json"), 0o644);
        await chmod(path.join(winPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(winPkg, "dist", "cli.js"), path.join(winNpm, "pi"));
      }
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          home,
          cwd: home,
          env: { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local") },
        }),
        realpathSync(winPkg),
      );
      if (process.platform === "win32") {
        assert.equal(
          installedPiVersion({
            platform: "win32",
            home,
            cwd: home,
            env: { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local"), path: winNpm, PATHEXT: ".CMD;.EXE" },
          }),
          "1.8.0",
        );
      }
    });
  });

  it("confirms safe same-directory alternate Pi settings in syncBakedKeys without marking Pi unconfirmed", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-safe-same-dir-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const altSettings = path.join(home, ".pi", "agent", "alt-settings.json");

      const onDefault = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onDefault.code, 0, onDefault.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = newBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_safe_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.deepEqual(result.unconfirmed, []);
    });
  });

  it("scopes Azure piConfig ownership to canonical path and revokes snapshotless custom Azure via settings.defaultProvider", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-scope-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const canonModelsPath = path.join(home, ".pi", "agent", "models.json");
      await mkdir(path.dirname(canonModelsPath), { recursive: true });
      await writeFile(
        canonModelsPath,
        JSON.stringify({ providers: { "fireworks-azure": { baseUrl: "https://user-owned.azure.example", apiKey: "user-az-key", models: [] } } }, null, 2),
      );

      const customSettings = path.join(home, "custom-az", "settings.json");
      const customModels = path.join(home, "custom-az", "models.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onCustomAz = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onCustomAz.code, 0, onCustomAz.stderr);

      // Remove custom snapshots so only settings.defaultProvider === "fireworks-azure" remains.
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, customModels, "models"), { force: true });
      await rm(backupPath(dataDir, customSettings, "settings"), { force: true });

      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({
            settingsPath: customSettings,
            authPath: path.join(home, "custom-az", "auth.json"),
            modelsPath: customModels,
            dataDir,
            home,
          }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      // Snapshotless custom Azure was revoked, while unrelated user-owned canonical fireworks-azure stayed intact.
      const customAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(customAfter?.providers?.["fireworks-azure"], undefined);
      const canonAfter = JSON.parse(await readFile(canonModelsPath, "utf8"));
      assert.equal(canonAfter?.providers?.["fireworks-azure"]?.apiKey, "user-az-key");
    });
  });

  it("ignores symlinked or malformed canonical settings during upgrade when Nexus does not manage Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-unrouted-symlink-", async (home) => {
      const target = path.join(home, "dotfiles-pi-settings.json");
      const canonSettings = path.join(home, ".pi", "agent", "settings.json");
      await mkdir(path.dirname(canonSettings), { recursive: true });
      await writeFile(target, "{ invalid json");
      await symlink(target, canonSettings);

      const { refreshPiCatalogForHome } = await import("../../../lib/harnesses/pi/upgrade-migrations.mjs");
      const changed = await refreshPiCatalogForHome(home);
      assert.equal(changed, false);
    });
  });

  it("revokes existing Fireworks credentials before Azure preflight fails on unsafe Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-preflight-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const onFw = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onFw.code, 0, onFw.stderr);
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      assert.ok(JSON.parse(await readFile(authPath, "utf8")).fireworks);

      // Run `nexus pi on --azure` with no Azure config while Pi is unsafe: must revoke Fireworks before Azure preflight errors.
      const azRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(azRes.code, 0);
      assert.match(azRes.stderr, /project trust|0\.79\.0/i);
      const authAfter = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(authAfter.fireworks, undefined);
    });
  });

  it("revokes legacy backup-only custom Pi credentials during syncBakedKeys and revokes route-changed snapshotless Azure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-legacy-sync-azure-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      // 1) Legacy backup-only custom Pi config (removed from customPaths, only settings-backup.* remains).
      const customSettings = path.join(home, "legacy-pi", "settings.json");
      const customAuth = path.join(home, "legacy-pi", "auth.json");
      const onCustom = await runFireconnect(["pi", "on", "--settings-path", customSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCustom.code, 0, onCustom.stderr);
      await writeGlobalConfig(home, { harnesses: { pi: { enabled: false, customPaths: [] } } });

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      let syncRes;
      try {
        syncRes = await syncBakedKeys(home, "fw_rotated_legacy_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(syncRes.notes.some((note) => note.includes("Pi routing in") && note.includes("removed:")));
      const customAuthAfter = await readFile(customAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(customAuthAfter.fireworks, undefined);

      // 2) Route-changed snapshotless custom Azure (tracked via profile.managedAzurePaths) + malformed auth.json.
      const azSettings = path.join(home, "az-changed", "settings.json");
      const azModels = path.join(home, "az-changed", "models.json");
      const azAuth = path.join(home, "az-changed", "auth.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onAz = await runFireconnect(["pi", "on", "--azure", "--settings-path", azSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAz.code, 0, onAz.stderr);
      // Switch route away from Azure, delete snapshots, and corrupt auth.json.
      await writeFile(azSettings, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet" }, null, 2));
      await writeFile(azAuth, "{ invalid json");
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, azModels, "models"), { force: true });
      await rm(backupPath(dataDir, azSettings, "settings"), { force: true });

      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath: azSettings, authPath: azAuth, modelsPath: azModels, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      const azModelsAfter = await readFile(azModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(azModelsAfter?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("revokes Azure-only Pi configs and sibling custom Pi configs during syncBakedKeys on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-sync-sibling-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      // Enable a sibling custom Fireworks Pi config (with another provider in auth.json) AND canonical Azure Pi config.
      const siblingDir = path.join(home, "sibling-pi");
      const siblingSettings = path.join(siblingDir, "settings.json");
      const siblingAuth = path.join(siblingDir, "auth.json");
      await mkdir(siblingDir, { recursive: true });
      await writeFile(siblingAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-keep" } }) + "\n");
      const onSibling = await runFireconnect(["pi", "on", "--settings-path", siblingSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onSibling.code, 0, onSibling.stderr);

      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onCanonAz = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCanonAz.code, 0, onCanonAz.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_az_sync_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(result.notes.some((note) => note.includes("Pi routing removed:")), `got: ${JSON.stringify(result.notes)}`);
      assert.equal(result.unconfirmed.length, 0, `revoked sibling must not block key rotation: ${JSON.stringify(result.unconfirmed)}`);
      assert.equal(result.notes.some((note) => note.includes("Forgot Pi's config")), false, `unexpected note: ${JSON.stringify(result.notes)}`);
      const canonModelsAfter = await readFile(path.join(home, ".pi", "agent", "models.json"), "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonModelsAfter?.providers?.["fireworks-azure"], undefined);
      const siblingAuthAfter = await readFile(siblingAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(siblingAuthAfter.fireworks, undefined);
      assert.equal(siblingAuthAfter.openai?.key, "sk-keep");
    });
  });

  it("handles malformed Azure models.json without mutating settings, reports status accurately on symlinked settings, and rejects unsafe env tool roots", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-c9-c10-nb2-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });

      // C9: malformed models.json fails cleanly before enablePiAzure mutates settings.json.
      const agentDir = path.join(home, ".pi", "agent");
      await mkdir(agentDir, { recursive: true });
      const settingsPath = path.join(agentDir, "settings.json");
      const modelsPath = path.join(agentDir, "models.json");
      await writeFile(settingsPath, JSON.stringify({ theme: "dark" }) + "\n");
      await writeFile(modelsPath, "{ malformed json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const badAzOn = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(badAzOn.code, 0);
      const settingsAfterBadAz = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settingsAfterBadAz.defaultProvider, undefined);
      assert.equal(settingsAfterBadAz.theme, "dark");

      // C10: unrouted user with dotfiles-symlinked settings.json gets provider=default and NO projectTrustIssue.
      await rm(modelsPath, { force: true });
      await rm(settingsPath, { force: true });
      const dotfilesSettings = path.join(home, "dotfiles-settings.json");
      await writeFile(dotfilesSettings, "{}\n");
      await symlink(dotfilesSettings, settingsPath);
      const unroutedStatus = await runFireconnect(["pi", "status", "--json"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(unroutedStatus.code, 0, unroutedStatus.stderr);
      const unroutedPayload = JSON.parse(unroutedStatus.stdout);
      assert.equal(unroutedPayload.provider, "default");
      assert.equal(unroutedPayload.projectTrustIssue, undefined);

      // NB2: NPM_CONFIG_PREFIX=$HOME must not exempt a bare $HOME/node_modules install when cwd is under $HOME.
      const homePkg = path.join(home, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(homePkg, "dist"), { recursive: true });
      await writeFile(
        path.join(homePkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(homePkg, "dist", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
      const homeBin = path.join(home, "bin");
      const homeSub = path.join(home, "sub");
      await mkdir(homeBin, { recursive: true });
      await mkdir(homeSub, { recursive: true });
      await symlink(path.join(homePkg, "dist", "cli.js"), path.join(homeBin, "pi"));
      assert.equal(
        installedPiVersion({
          env: { PATH: homeBin, NPM_CONFIG_PREFIX: home },
          home,
          root: home,
          cwd: homeSub,
        }),
        "",
      );
    });
  });

  it("enforces trust and revokes retained Fireworks key when auth.json loses managedBy", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-missing-managedby-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const piDir = path.join(home, ".pi", "agent");
      const settingsPath = path.join(piDir, "settings.json");
      const authPath = path.join(piDir, "auth.json");
      const modelsPath = path.join(piDir, "models.json");
      await mkdir(piDir, { recursive: true });
      await writeFile(authPath, JSON.stringify({ openai: { type: "api_key", key: "sk-user-openai" } }));

      const onRes = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(newBin),
      });
      assert.equal(onRes.code, 0, onRes.stderr);

      // Simulate Pi rewriting auth.json and stripping Nexus's managedBy marker.
      const rewritten = JSON.parse(await readFile(authPath, "utf8"));
      delete rewritten.fireworks.managedBy;
      await writeFile(authPath, JSON.stringify(rewritten, null, 2));

      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath,
          settingsPath,
          modelsPath,
          dataDir: piDataDir(home),
          home,
          fireworksKey: "fw_managed_rotated_key",
          env: { PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );

      const afterAuth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(afterAuth.fireworks, undefined);
      assert.equal(afterAuth.openai?.key, "sk-user-openai");
    });
  });

  it("warns in status on symlinked settings with stripped managedBy and validates custom-filename Azure configs in sync/upgrade", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-status-and-azure-cfg-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const piDir = path.join(home, ".pi", "agent");
      const settingsPath = path.join(piDir, "settings.json");
      const authPath = path.join(piDir, "auth.json");
      await mkdir(piDir, { recursive: true });

      const onRes = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr);

      // Strip managedBy and replace settings.json with a symlink.
      const rewritten = JSON.parse(await readFile(authPath, "utf8"));
      delete rewritten.fireworks.managedBy;
      await writeFile(authPath, JSON.stringify(rewritten, null, 2));
      const target = path.join(home, "dotfiles-settings.json");
      await writeFile(target, await readFile(settingsPath, "utf8"));
      await rm(settingsPath, { force: true });
      await symlink(target, settingsPath);

      const statusRes = await runFireconnect(["pi", "status", "--json"], {
        HOME: home,
        PATH: pathWithFixture(newBin),
      });
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.provider, "fireworks");
      assert.ok(statusJson.projectTrustIssue, "expected projectTrustIssue on symlinked routed settings even without managedBy");

      // Clear canonical settings symlink before enabling the custom-filename Azure config.
      await rm(settingsPath, { force: true });
      await rm(authPath, { force: true });

      // Custom-filename Azure config with a custom --data-dir (no canonical backup).
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const customDir = path.join(home, "custom-az");
      const customSettings = path.join(customDir, "custom.json");
      const customModels = path.join(customDir, "models.json");
      const customDataDir = path.join(home, "custom-data");
      await mkdir(customDir, { recursive: true });
      const azRes = await runFireconnect(
        [
          "pi", "on", "--azure",
          "--settings-path", customSettings,
          "--data-dir", customDataDir,
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azRes.code, 0, azRes.stderr);

      // Set defaultProjectTrust="always" on custom.json while leaving sibling settings.json safe.
      await writeFile(path.join(customDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "prompt" }));
      const customCfg = JSON.parse(await readFile(customSettings, "utf8"));
      customCfg.defaultProjectTrust = "always";
      await writeFile(customSettings, JSON.stringify(customCfg, null, 2));
      await writeGlobalConfig(home, {});

      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(newBin);
      try {
        const syncRes = await syncBakedKeys(home, "fw_rotated_key_12345");
        assert.ok(syncRes.notes.some((n) => n.includes("Pi routing") && n.includes("removed")), `expected Pi routing removed note, got: ${JSON.stringify(syncRes.notes)}`);
      } finally {
        process.env.PATH = prevPath;
      }
      const modelsAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfter?.providers?.["fireworks-azure"], undefined);

      // Re-enable custom-filename Azure config and verify upgrade migration checks custom.json too.
      await writeFile(customSettings, JSON.stringify({}));
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const azRes2 = await runFireconnect(
        [
          "pi", "on", "--azure",
          "--settings-path", customSettings,
          "--data-dir", customDataDir,
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azRes2.code, 0, azRes2.stderr);
      const customCfg2 = JSON.parse(await readFile(customSettings, "utf8"));
      customCfg2.defaultProjectTrust = "always";
      await writeFile(customSettings, JSON.stringify(customCfg2, null, 2));
      await writeGlobalConfig(home, {});

      const migNotes = await runIsolatedForwardMigrations(home, newBin);
      assert.ok(migNotes.some((n) => n.includes("Pi routing") && n.includes("removed")), `expected Pi routing removed note, got: ${JSON.stringify(migNotes)}`);
      const modelsAfterMig = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfterMig?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("enforces trust for recorded custom Fireworks routes without snapshots/managedBy and fails closed on malformed auth.json", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-custom-lost-meta-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const customDir = path.join(home, "custom-fw");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });
      await writeFile(customSettings, JSON.stringify({ defaultProvider: "fireworks" }, null, 2));
      await writeFile(
        customAuth,
        JSON.stringify({
          fireworks: { type: "api_key", key: "fw_retained_custom_key" },
          openai: { type: "api_key", key: "sk-user-openai" },
        }, null, 2),
      );
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: customSettings }],
          },
        },
      });

      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath: customAuth,
          settingsPath: customSettings,
          home,
          fireworksKey: "fw_new_key_12345",
          env: { ...process.env, HOME: home, PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      const afterAuth = JSON.parse(await readFile(customAuth, "utf8"));
      assert.equal(afterAuth.fireworks, undefined);
      assert.equal(afterAuth.openai?.key, "sk-user-openai");

      // Malformed auth.json with durable custom-path ownership must not falsely report revoked (re-seed customPaths after revocation cleared it).
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: customSettings }],
          },
        },
      });
      await writeFile(customAuth, "{ malformed json");
      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath: customAuth,
          settingsPath: customSettings,
          home,
          fireworksKey: "fw_new_key_12345",
          env: { ...process.env, HOME: home, PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_FAILED",
      );
    });
  });

  it("preserves user auth.fireworks on Azure trust failure and first-time custom on, keeps healthy custom Azure confirmed in sync, and revokes stripped custom Fireworks in refreshPiCatalog", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-pass20-regressions-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      await writeGlobalConfig(home, {
        azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT },
      });

      // C12 + C13(1): Healthy custom Azure Pi with a pre-existing user-owned non-Nexus auth.fireworks.
      const azDir = path.join(home, "custom-az-user-fw");
      const azSettings = path.join(azDir, "settings.json");
      const azAuth = path.join(azDir, "auth.json");
      const azModels = path.join(azDir, "models.json");
      await mkdir(azDir, { recursive: true });
      await writeFile(azSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(azAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_own_key" } }, null, 2));

      const azOn = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", azSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azOn.code, 0, azOn.stderr);

      // C12: syncBakedKeys on safe Pi must NOT mark healthy custom Azure Pi unconfirmed.
      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(newBin);
      let safeSync;
      try {
        safeSync = await syncBakedKeys(home, "fw_rotated_safe_123456");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.equal(safeSync.unconfirmed.length, 0, `expected 0 unconfirmed, got: ${JSON.stringify(safeSync.unconfirmed)}`);

      // C13(1): On unsafe Pi, Azure trust revocation removes fireworks-azure but preserves the user's own auth.fireworks.
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await syncBakedKeys(home, "fw_rotated_unsafe_123456");
      } finally {
        process.env.PATH = prevPath;
      }
      const azModelsAfter = await readFile(azModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(azModelsAfter?.providers?.["fireworks-azure"], undefined);
      const azAuthAfter = JSON.parse(await readFile(azAuth, "utf8"));
      assert.equal(azAuthAfter.fireworks?.key, "fw_user_own_key");
      await writeFile(azAuth, "{}");
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await syncBakedKeys(home, "fw_rotated_unsafe_123456");
      } finally {
        process.env.PATH = prevPath;
      }

      // C13(2): First-time `nexus pi on --settings-path` against unsafe Pi must NOT delete pre-existing user auth.fireworks.
      const firstDir = path.join(home, "first-time-custom");
      const firstSettings = path.join(firstDir, "settings.json");
      const firstAuth = path.join(firstDir, "auth.json");
      await mkdir(firstDir, { recursive: true });
      await writeFile(firstSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(firstAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_first_time" } }, null, 2));

      const firstOn = await runFireconnect(
        ["pi", "on", "--settings-path", firstSettings],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(firstOn.code, 0);
      const firstAuthAfter = JSON.parse(await readFile(firstAuth, "utf8"));
      assert.equal(firstAuthAfter.fireworks?.key, "fw_user_first_time");

      // C14: refreshPiCatalog revokes stripped-managedBy Fireworks key on a recorded customPaths config after route change.
      const migDir = path.join(home, "mig-custom-fw");
      const migSettings = path.join(migDir, "settings.json");
      const migAuth = path.join(migDir, "auth.json");
      const migModels = path.join(migDir, "models.json");
      await mkdir(migDir, { recursive: true });
      await writeFile(migSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(migAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_stripped_mig_key" } }, null, 2));
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: migSettings }],
          },
        },
      });

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await assert.rejects(
          () => refreshPiCatalog({
            settingsPath: migSettings,
            authPath: migAuth,
            modelsPath: migModels,
            dataDir: path.join(home, ".nexus", "pi"),
            home,
          }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      const migAuthAfter = await readFile(migAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(migAuthAfter.fireworks, undefined);
    });
  });

  it("restores or unlinks snapshot-backed malformed auth.json byte-safely on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-malformed-auth-snapshot-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Case 1: pre-existing user auth.json is restored byte-for-byte when malformed.
      await mkdir(path.dirname(authPath), { recursive: true });
      const preExisting = JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-user" } }, null, 2);
      await writeFile(authPath, preExisting);
      const on1 = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on1.code, 0, on1.stderr);
      await writeFile(authPath, "{ \"fireworks\": \"fw_snap_corrupt_1\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(authPath, "utf8"), preExisting);

      // Case 2: auth.json created by Nexus (snapshot existed: false) is unlinked when malformed.
      await rm(authPath, { force: true });
      const on2 = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on2.code, 0, on2.stderr);
      await writeFile(authPath, "{ \"fireworks\": \"fw_snap_corrupt_2\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated_2",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(authPath, "utf8").catch(() => null), null);
    });
  });

  it("handles malformed managed models.json byte-safely with snapshot and fails closed without snapshot (C15)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-malformed-models-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Case 1: Azure-only Pi with pre-existing models.json snapshot restores byte-for-byte when malformed.
      await mkdir(path.dirname(modelsPath), { recursive: true });
      const preExistingModels = JSON.stringify({ providers: { custom: { baseUrl: "https://example.test" } } }, null, 2);
      await writeFile(modelsPath, preExistingModels);
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-test-key"],
        { HOME: home, PATH: pathWithFixture(safeBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const azOn = await runFireconnect(["pi", "on", "--azure"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(azOn.code, 0, azOn.stderr);
      await writeFile(modelsPath, "{ \"fireworks-azure\": \"az-test-key\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(modelsPath, "utf8"), preExistingModels);

      // Case 2: Malformed managed models.json WITHOUT a snapshot fails closed (PI_PROJECT_TRUST_FAILED)
      // and does not clear harnesses.pi.enabled.
      const fwOn = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(fwOn.code, 0, fwOn.stderr);
      // Remove all snapshots so models.json cannot be restored from backup.
      for (const name of await readdir(dataDir)) {
        if (name.includes("-backup.")) {
          await rm(path.join(dataDir, name), { force: true });
        }
      }
      await writeFile(modelsPath, "{ \"providers\": { \"fireworks\": { \"headers\": { \"x-openai-api-key\": \"sk-secret\" } }, broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated_2",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_FAILED",
      );
      const cfgAfterFail = await readGlobalConfig(home);
      assert.equal(cfgAfterFail?.harnesses?.pi?.enabled, true);
      const settingsAfterFail = await readFile(settingsPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.notEqual(settingsAfterFail?.defaultProvider, "fireworks");
    });
  });

  it("retains custom-path ownership and redacts recovery snapshots when --data-dir changes on retry (C17)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-datadir-change-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      const customModels = path.join(customDir, "models.json");
      const altDataDir = path.join(home, "alt-data-dir");
      await mkdir(customDir, { recursive: true });
      await writeFile(customAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_original_key" } }));
      await writeFile(customModels, JSON.stringify({
        providers: {
          fireworks: { baseUrl: "https://user-custom.example/v1", apiKey: "USER_KEY", models: [] },
        },
      }));

      const on1 = await runFireconnect(["pi", "on", "--settings-path", customSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on1.code, 0, on1.stderr);

      const retry = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings, "--data-dir", altDataDir],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(retry.code, 0);
      const authAfter = await readFile(customAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(authAfter.fireworks, undefined);
      const modelsAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfter.providers?.fireworks?.baseUrl, "https://user-custom.example/v1");
      assert.equal(modelsAfter.providers?.fireworks?.apiKey, undefined);
      const originalDir = piDataDir(home);
      const authBackup = JSON.parse(await readFile(path.join(originalDir, "revoked", path.basename(backupPath(originalDir, customAuth, "auth"))), "utf8"));
      assert.equal(JSON.parse(authBackup.snapshot.raw).fireworks, undefined);
      const modelsBackup = JSON.parse(await readFile(path.join(originalDir, "revoked", path.basename(backupPath(originalDir, customModels, "models"))), "utf8"));
      assert.equal(JSON.parse(modelsBackup.snapshot.raw).providers?.fireworks?.apiKey, undefined);
      assert.equal(JSON.parse(modelsBackup.snapshot.raw).providers?.fireworks?.baseUrl, "https://user-custom.example/v1");
      await assert.rejects(readFile(backupPath(originalDir, customSettings, "settings"), "utf8"), { code: "ENOENT" });
    });
  });

  it("revokes unsafe Pi credentials in `nexus pi on` even when auth.json or models.json is malformed (C18)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c18-malformed-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const siblingDir = path.join(home, "sibling-pi");
      const siblingSettings = path.join(siblingDir, "settings.json");
      const siblingAuth = path.join(siblingDir, "auth.json");

      // Enable both canonical and sibling Pi configs on safe Pi.
      const onCanonical = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical.code, 0, onCanonical.stderr);
      const onSibling = await runFireconnect(["pi", "on", "--settings-path", siblingSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(onSibling.code, 0, onSibling.stderr);

      // Corrupt canonical auth.json and run `nexus pi on` under unsafe Pi.
      const canonicalAuth = path.join(home, ".pi", "agent", "auth.json");
      await writeFile(canonicalAuth, "{not valid json");
      const retry1 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(retry1.code, 0);
      assert.match(retry1.stderr, /project trust|0\.79\.0|0\.73\.1/i);
      const siblingAuthAfter = await readFile(siblingAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(siblingAuthAfter.fireworks, undefined);

      // Re-enable canonical on safe Pi, corrupt models.json, and verify `nexus pi on` still revokes canonical auth.json.
      const onCanonical2 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical2.code, 0, onCanonical2.stderr);
      const canonicalModels = path.join(home, ".pi", "agent", "models.json");
      await writeFile(canonicalModels, "{broken models");
      const retry2 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(retry2.code, 0);
      assert.match(retry2.stderr, /project trust|0\.79\.0|0\.73\.1/i);
      const canonicalAuthAfter = await readFile(canonicalAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonicalAuthAfter.fireworks, undefined);
    });
  });

  it("preserves shared user settings and redacts recovery during same-directory sibling revocation (C19)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c19-same-dir-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const piDir = path.join(home, ".pi", "agent");
      const canonicalSettings = path.join(piDir, "settings.json");
      const altSettings = path.join(piDir, "alt-settings.json");
      const sharedAuth = path.join(piDir, "auth.json");
      const sharedModels = path.join(piDir, "models.json");
      await mkdir(piDir, { recursive: true });
      await writeFile(canonicalSettings, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));
      await writeFile(altSettings, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4o" }, null, 2));
      await writeFile(sharedAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_same_dir_key" } }, null, 2));
      await writeFile(sharedModels, JSON.stringify({
        providers: {
          fireworks: { baseUrl: "https://user-same-dir.example/v1", api: "openai-completions", models: [] },
        },
      }, null, 2));

      // Enable both canonical and same-directory alt settings on safe Pi.
      const onCanonical = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical.code, 0, onCanonical.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      // Trigger trust-failure sweep targeting alt-settings.json (Pass 1) + canonical settings.json (Pass 2).
      const retry = await runFireconnect(["pi", "on", "--settings-path", altSettings], {
        HOME: home,
        PATH: pathWithFixture(oldBin),
      });
      assert.notEqual(retry.code, 0);
      assert.match(retry.stderr, /project trust|0\.79\.0|0\.73\.1/i);

      const authAfter = JSON.parse(await readFile(sharedAuth, "utf8"));
      assert.equal(authAfter.fireworks, undefined);
      await assert.rejects(readFile(backupPath(piDataDir(home), sharedAuth, "auth"), "utf8"), { code: "ENOENT" });
      const modelsAfter = JSON.parse(await readFile(sharedModels, "utf8"));
      assert.equal(modelsAfter.providers?.fireworks?.baseUrl, "https://user-same-dir.example/v1");
      const canonicalSettingsAfter = JSON.parse(await readFile(canonicalSettings, "utf8"));
      assert.equal(canonicalSettingsAfter.defaultProvider, "anthropic");
      const altSettingsAfter = JSON.parse(await readFile(altSettings, "utf8"));
      assert.equal(altSettingsAfter.defaultProvider, "openai");
    });
  });

  it("defers clearing harnesses.pi.enabled until canonical revocation finishes (C16) and detects unreadable auth/BYOK status (NB2)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c16-nb2-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const canonicalSettings = path.join(home, ".pi", "agent", "settings.json");
      const canonicalAuth = path.join(home, ".pi", "agent", "auth.json");
      const canonicalModels = path.join(home, ".pi", "agent", "models.json");
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Enable canonical Pi and a custom Pi config.
      assert.equal((await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) })).code, 0);
      assert.equal((await runFireconnect(["pi", "on", "--settings-path", customSettings], { HOME: home, PATH: pathWithFixture(safeBin) })).code, 0);

      // Strip canonical snapshots, drift canonical defaultProvider, and strip managedBy on canonical auth.json
      // so canonical Pi relies solely on harnesses.pi.enabled === true for ownership.
      for (const name of await readdir(dataDir)) {
        if (name.includes("-backup.")) {
          await rm(path.join(dataDir, name), { force: true });
        }
      }
      await writeFile(canonicalSettings, JSON.stringify({ defaultProvider: "anthropic" }));
      await writeFile(canonicalAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_canonical_stripped" } }));

      // Trigger trust failure from the custom --settings-path; canonical must still be revoked.
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath: customSettings,
          authPath: customAuth,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      const canonicalAuthAfter = await readFile(canonicalAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonicalAuthAfter.fireworks, undefined);
      const cfgAfter = await readGlobalConfig(home);
      assert.equal(cfgAfter?.harnesses?.pi?.enabled, false);

      // NB2: inferPiProviderWhenSettingsUnreadable returns "fireworks" when auth.json is unreadable
      // with durable Fireworks ownership, or when only BYOK headers remain in models.json.
      const { inferPiProviderWhenSettingsUnreadable } = await import("../../../lib/harnesses/pi/core.mjs");
      await writeGlobalConfig(home, { harnesses: { pi: { enabled: true, provider: "fireworks" } } });
      await writeFile(canonicalAuth, "{ broken-auth");
      assert.equal(
        await inferPiProviderWhenSettingsUnreadable({
          settingsPath: canonicalSettings,
          authPath: canonicalAuth,
          modelsPath: canonicalModels,
          dataDir,
          home,
        }),
        "fireworks",
      );
      await writeFile(canonicalAuth, JSON.stringify({}));
      await writeFile(canonicalModels, "{ broken-models");
      assert.equal(
        await inferPiProviderWhenSettingsUnreadable({
          settingsPath: canonicalSettings,
          authPath: canonicalAuth,
          modelsPath: canonicalModels,
          dataDir,
          home,
        }),
        "fireworks",
      );
    });
  });
});
