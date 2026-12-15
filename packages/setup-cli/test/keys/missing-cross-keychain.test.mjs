import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { access, cp, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it, beforeEach, afterEach } from "node:test";
import { pathToFileURL } from "node:url";
import { itIfNpm, seedOnCommandCatalog } from "../helpers.mjs";

import {
  cliDependenciesMissingMessage,
  dependencyInstalled,
  ensureCliDependencies,
  resolveSetupCliDir,
  runtimeDependencyNames,
  runtimeDepsInstalled,
} from "../../lib/system/ensure-cli-deps.mjs";
import {
  KEY_STORAGE_ENV,
  resetSecretStoreForTests,
} from "../../lib/keys/secret-store.mjs";

describe("ensure-cli-deps", () => {
  it("resolveSetupCliDir points at packages/setup-cli", () => {
    assert.equal(path.basename(resolveSetupCliDir()), "setup-cli");
    assert.ok(runtimeDepsInstalled());
  });

  it("tracks every package.json production dependency, including yaml", () => {
    const names = runtimeDependencyNames();
    assert.ok(names.includes("yaml"));
    assert.ok(names.includes("smol-toml"));
    assert.ok(names.includes("ansis"));
    assert.ok(names.includes("cross-keychain"));
  });

  it("handles an npm PATH-resolution error like an install failure", async () => {
    const setupDir = await mkdtemp(path.join(os.tmpdir(), "fc-npm-unavailable-"));
    try {
      await writeFile(path.join(setupDir, "package.json"), JSON.stringify({
        dependencies: { "cross-keychain": "*" },
      }));
      assert.equal(
        ensureCliDependencies(setupDir, {
          npmCommandFn: () => { throw new Error("npm not found on PATH"); },
        }),
        false,
      );
    } finally {
      await rm(setupDir, { recursive: true, force: true });
    }
  });

  it("passes npm spawn options through to execFileSync", async () => {
    const setupDir = await mkdtemp(path.join(os.tmpdir(), "fc-npm-options-"));
    try {
      await writeFile(path.join(setupDir, "package.json"), JSON.stringify({
        dependencies: { "cross-keychain": "*" },
      }));
      let call;
      const installed = ensureCliDependencies(setupDir, {
        npmCommandFn: () => ["npm", ["install"], { windowsVerbatimArguments: true }],
        execFileSyncFn: (command, args, options) => {
          call = { command, args, options };
          const dependencyDir = path.join(setupDir, "node_modules", "cross-keychain");
          mkdirSync(dependencyDir, { recursive: true });
          writeFileSync(path.join(dependencyDir, "package.json"), "{}");
        },
      });

      assert.equal(installed, true);
      assert.equal(call.command, "npm");
      assert.deepEqual(call.args, ["install"]);
      assert.equal(call.options.windowsVerbatimArguments, true);
    } finally {
      await rm(setupDir, { recursive: true, force: true });
    }
  });
});

function fileBackendEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CONFIG_HOME: path.join(home, "cfg"),
    [KEY_STORAGE_ENV]: "file",
    KEYRING_FILE_MASTER_KEY: "a".repeat(64),
  };
  delete env.NEXUS_SECRET_STORE;
  delete env.FIREWORKS_API_KEY;
  delete env.DSH_HOME;
  return env;
}

describe("dep-less checkout configure", () => {
  let home;
  let setupDir;
  let savedHome;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    home = await mkdtemp(path.join(os.tmpdir(), "fc-fallback-"));
    process.env.HOME = home;
    resetSecretStoreForTests();

    setupDir = await mkdtemp(path.join(os.tmpdir(), "fc-setup-"));
    await cp(resolveSetupCliDir(), setupDir, { recursive: true });
    await rm(path.join(setupDir, "node_modules"), { recursive: true, force: true });
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    resetSecretStoreForTests();
    await rm(home, { recursive: true, force: true });
    await rm(setupDir, { recursive: true, force: true });
  });

  itIfNpm("ensureCliDependencies installs runtime deps from a dep-less checkout copy", () => {
    assert.equal(runtimeDepsInstalled(setupDir), false);
    assert.equal(ensureCliDependencies(setupDir), true);
    assert.equal(dependencyInstalled("cross-keychain", setupDir), true);
    assert.equal(dependencyInstalled("ansis", setupDir), true);
  });

  itIfNpm("ensureCliDependencies repairs a partial install missing ansis", async () => {
    assert.equal(ensureCliDependencies(setupDir), true);
    await rm(path.join(setupDir, "node_modules", "ansis"), { recursive: true, force: true });
    assert.equal(dependencyInstalled("ansis", setupDir), false);
    assert.equal(dependencyInstalled("cross-keychain", setupDir), true);
    assert.equal(ensureCliDependencies(setupDir), true);
    assert.equal(dependencyInstalled("ansis", setupDir), true);
  });

  itIfNpm("ensureCliDependencies repairs a partial install missing yaml", async () => {
    assert.equal(ensureCliDependencies(setupDir), true);
    await rm(path.join(setupDir, "node_modules", "yaml"), { recursive: true, force: true });
    assert.equal(dependencyInstalled("yaml", setupDir), false);
    assert.equal(runtimeDepsInstalled(setupDir), false);
    assert.equal(ensureCliDependencies(setupDir), true);
    assert.equal(dependencyInstalled("yaml", setupDir), true);
  });

  itIfNpm("harness on succeeds from a dep-less checkout (auto npm install)", async () => {
    const env = fileBackendEnv(home);
    // Placeholder keys 404 the mock gateway's catalog endpoint; seed the
    // empty cache so `on` takes the stale-cache path like other CLI specs.
    seedOnCommandCatalog(home, ["claude", "on"]);

    // Keys enter through `login` only; `on` resolves the stored key.
    const login = spawnSync(
      process.execPath,
      [
        path.join(setupDir, "bin/nexus.mjs"),
        "--home", home,
        "login", "--api-key", "fw_fallback_test_key",
      ],
      { env, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(login.status, 0, `${login.stderr}\n${login.stdout}`);
    const res = spawnSync(
      process.execPath,
      [
        path.join(setupDir, "bin/nexus.mjs"),
        "--home", home,
        "claude", "on", "--skip-install-check",
      ],
      { env, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
    await assert.doesNotReject(access(path.join(home, "data/keyring/secrets.json")));
    assert.doesNotMatch(
      `${res.stdout}\n${res.stderr}\n${login.stdout}\n${login.stderr}`,
      /cross-keychain secret module could not be loaded/,
    );
  });

  it("exits with upgrade guidance when npm install is unavailable", async () => {
    await rm(path.join(setupDir, "package.json"));
    const env = {
      ...process.env,
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "cfg"),
    };

    const res = spawnSync(
      process.execPath,
      [path.join(setupDir, "bin/nexus.mjs"), "help"],
      { env, encoding: "utf8", timeout: 30000 },
    );
    assert.equal(res.status, 1, `${res.stderr}\n${res.stdout}`);
    assert.match(res.stderr, /nexus update/i);
    assert.match(res.stderr, new RegExp(cliDependenciesMissingMessage().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  itIfNpm("harness on falls back to builtin encrypted file when cross-keychain is missing", async () => {
    assert.equal(ensureCliDependencies(setupDir), true);
    // Keep package.json so the startup dependency guard does not auto-repair
    // the package. Removing the ESM entry point makes the runtime import fail,
    // which exercises Nexus's built-in encrypted-file fallback on every
    // OS, including macOS where a successfully reinstalled package would use
    // the native Keychain instead.
    await rm(
      path.join(setupDir, "node_modules", "cross-keychain", "dist", "index.js"),
      { force: true },
    );

    const env = fileBackendEnv(home);
    seedOnCommandCatalog(home, ["claude", "on"]);

    const login = spawnSync(
      process.execPath,
      [
        path.join(setupDir, "bin/nexus.mjs"),
        "--home", home,
        "login", "--api-key", "fw_builtin_only_key",
      ],
      { env, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(login.status, 0, `${login.stderr}\n${login.stdout}`);
    const res = spawnSync(
      process.execPath,
      [
        path.join(setupDir, "bin/nexus.mjs"),
        "--home", home,
        "claude", "on", "--skip-install-check",
      ],
      { env, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
    await assert.doesNotReject(access(path.join(home, "data/keyring/secrets.json")));
    assert.doesNotMatch(
      `${res.stdout}\n${res.stderr}`,
      /cross-keychain secret module could not be loaded/,
    );
  });
});

describe("stored-only key export with the keychain module missing", () => {
  it("never runs npm install, while the full CLI's startup repair does", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-export-norepair-"));
    const setupDir = await mkdtemp(path.join(os.tmpdir(), "fc-setup-norepair-"));
    try {
      // Never delete through a copied node_modules symlink into another checkout.
      const source = resolveSetupCliDir();
      const modules = path.join(source, "node_modules");
      await cp(source, setupDir, { recursive: true, filter: (file) => file !== modules });
      const installed = await realpath(modules);
      await cp(installed, path.join(setupDir, "node_modules"), {
        recursive: true,
        filter: (file) => file !== path.join(installed, "cross-keychain"),
      });
      // An npm on PATH that only leaves a marker: any repair attempt shows.
      const fakeBin = path.join(home, "fake-bin");
      const marker = path.join(home, "npm-ran");
      mkdirSync(fakeBin);
      writeFileSync(path.join(fakeBin, "npm"), `#!/bin/sh\nprintf x >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
      const env = {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_CONFIG_HOME: path.join(home, "cfg"),
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      };
      for (const name of ["NEXUS_SECRET_STORE", KEY_STORAGE_ENV, "KEYRING_FILE_MASTER_KEY", "FIREWORKS_API_KEY"]) delete env[name];
      const exported = spawnSync(
        process.execPath,
        [path.join(setupDir, "bin/nexus-key-export.mjs"), "--home", home, "key", "export", "--stored-only"],
        { env, encoding: "utf8", timeout: 30000 },
      );
      assert.notEqual(exported.status, 0, "no key stored");
      assert.equal(exported.stdout, "");
      await assert.rejects(access(marker), { code: "ENOENT" }, "the export script ran no npm");
      // The script narrows PATH itself, which would hide the fake npm, so also
      // call the export function directly with the fake npm on PATH. With the
      // keychain module missing, both reads fall back to the file store under
      // the temp home: no real keychain is touched.
      const exportKey = pathToFileURL(path.join(setupDir, "lib/keys/export-key.mjs")).href;
      const direct = (storedOnly) => spawnSync(process.execPath, [
        "--input-type=module", "-e",
        "const [url, home, only] = process.argv.slice(1); const { exportFireworksApiKey } = await import(url); "
          + "await exportFireworksApiKey(home, { storedOnly: only === '1' }).catch(() => {});",
        exportKey, home, storedOnly ? "1" : "0",
      ], { env: { ...env, [KEY_STORAGE_ENV]: "file", KEYRING_FILE_MASTER_KEY: "c".repeat(64) }, encoding: "utf8", timeout: 30000 });
      direct(true);
      await assert.rejects(access(marker), { code: "ENOENT" }, "a stored-only read ran no npm");
      // Control: the same read allowed to repair reaches the fake npm.
      direct(false);
      await assert.doesNotReject(access(marker), "a plain read's repair reached the fake npm");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(setupDir, { recursive: true, force: true });
    }
  });
});
