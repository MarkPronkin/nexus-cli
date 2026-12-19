import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  readGlobalConfig,
  writeGlobalConfig,
  resolveStoredApiKey,
  discoverHarnessesForUninstall,
  setHarnessEnabled,
  setHarnessState,
  listRegisteredHarnesses,
  listEnabledHarnesses,
  FIREWORKS_API_KEY_ENV_REF,
  globalConfigLockPath,
  globalConfigPath,
  withGlobalConfigLock,
} from "../../lib/config/global-config.mjs";
import { writeJson } from "../../lib/io/json.mjs";
import { readSmallRegularJsonIfExists } from "../../lib/io/safe-read.mjs";
import { itIfPosix, itIfSymlinks } from "../platform.mjs";

process.env.NEXUS_SECRET_STORE ??= "memory";
process.env.NEXUS_TEST ??= "1";

describe("global-config", () => {
  it("reads empty apiKey when config file is missing", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-config-missing-"));
    const config = await readGlobalConfig(home);
    assert.equal(config.apiKey, "");
    assert.equal(config._exists, false);
  });

  it("writes and reads config", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-config-"));
    await writeGlobalConfig(home, {
      apiKey: FIREWORKS_API_KEY_ENV_REF,
      harnesses: {
        claude: { enabled: false },
        opencode: { enabled: false },
      },
    });

    const config = await readGlobalConfig(home);
    assert.equal(config.apiKey, FIREWORKS_API_KEY_ENV_REF);
    assert.deepEqual(listRegisteredHarnesses(config.harnesses), ["claude", "opencode"]);
    assert.deepEqual(listEnabledHarnesses(config.harnesses), []);
  });

  it("resolveStoredApiKey treats an env ref as missing (env is not a credential source)", () => {
    const previous = process.env.FIREWORKS_API_KEY;
    process.env.FIREWORKS_API_KEY = "fw_test_key";
    assert.equal(resolveStoredApiKey(FIREWORKS_API_KEY_ENV_REF), "");
    process.env.FIREWORKS_API_KEY = previous;
  });

  it("discoverHarnessesForUninstall returns all registered harnesses including disabled ones", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-discover-"));
    await writeGlobalConfig(home, {
      apiKey: FIREWORKS_API_KEY_ENV_REF,
      harnesses: {
        claude: { enabled: true },
        opencode: { enabled: false },
      },
    });

    const ids = await discoverHarnessesForUninstall(home);
    assert.deepEqual(ids, ["claude", "opencode"]);
  });

  it("setHarnessEnabled updates config without dropping other harnesses", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-set-enabled-"));
    await writeGlobalConfig(home, {
      apiKey: FIREWORKS_API_KEY_ENV_REF,
      harnesses: {
        claude: { enabled: false },
        opencode: { enabled: false },
      },
    });

    await setHarnessEnabled(home, "claude", true);

    const config = await readGlobalConfig(home);
    assert.equal(config.harnesses.claude.enabled, true);
    assert.equal(config.harnesses.opencode.enabled, false);
  });

  it("readGlobalConfig drops retired/unknown harness ids (e.g. deepagents)", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-roster-normalize-"));
    // A legacy config carries a retired id (`deepagents`) alongside a current
    // one; normalizeHarnessMap must keep the current roster and drop the rest.
    await writeJson(globalConfigPath(home), {
      apiKey: FIREWORKS_API_KEY_ENV_REF,
      harnesses: {
        claude: { enabled: true, provider: "fireworks" },
        deepagents: { enabled: true, provider: "fireworks" },
      },
    });

    const config = await readGlobalConfig(home);
    assert.equal(config.harnesses.claude?.enabled, true);
    assert.equal(config.harnesses.deepagents, undefined, "retired id should be dropped");
    assert.deepEqual(Object.keys(config.harnesses), ["claude"]);
  });

  it("setHarnessEnabled changes only harness state", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-legacy-migrate-"));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    const legacyKey = "fw_legacy_global_key_12345";
    try {
      await writeJson(globalConfigPath(home), {
        apiKey: legacyKey,
        harnesses: { claude: { enabled: true } },
      });

      await setHarnessEnabled(home, "claude", false);

      const config = await readGlobalConfig(home);
      assert.equal(config.apiKey, legacyKey);
      assert.equal(config.harnesses.claude.enabled, false);
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
  });

  it("atomically stores and preserves key-scoped profiles across toggles", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-model-preferences-"));
    const profiles = {
      fireworks: {
        version: 1,
        models: {
          main: "glm-latest",
          opus: "glm-fast-latest",
          sonnet: "glm-fast-latest",
          haiku: "deepseek-v4-flash",
          fable: "kimi-fast-latest",
          subagent: "deepseek-v4-flash",
        },
      },
    };

    await setHarnessState(home, "claude", {
      enabled: true,
      provider: "fireworks",
      profiles,
    });
    await setHarnessEnabled(home, "claude", false);

    const config = await readGlobalConfig(home);
    assert.deepEqual(config.harnesses.claude.profiles, profiles);
    assert.equal(config.harnesses.claude.enabled, false);
    assert.equal(config.harnesses.claude.provider, "fireworks");
  });

  it("serializes overlapping writeGlobalConfig and setHarnessState updates without clobbering unrelated fields", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-config-concurrent-"));
    await writeGlobalConfig(home, {
      apiKey: FIREWORKS_API_KEY_ENV_REF,
      feedback: { enabled: true, cooldownMinutes: 60 },
    });

    await Promise.all([
      writeGlobalConfig(home, { auto: { providers: ["fireworks"] } }),
      writeGlobalConfig(home, { ssoAccountId: "acme-corp" }),
      writeGlobalConfig(home, { feedback: { cooldownMinutes: 45 } }),
      writeGlobalConfig(home, { feedback: { enabled: false } }),
      setHarnessState(home, "claude", { enabled: true, provider: "fireworks" }),
      setHarnessState(home, "opencode", { enabled: true, provider: "fireworks" }),
    ]);

    const config = await readGlobalConfig(home);
    assert.equal(config.apiKey, FIREWORKS_API_KEY_ENV_REF);
    assert.deepEqual(config.auto.providers, ["fireworks"]);
    assert.equal(config.ssoAccountId, "acme-corp");
    assert.deepEqual(config.feedback, { enabled: false, cooldownMinutes: 45 });
    assert.equal(config.harnesses.claude?.enabled, true);
    assert.equal(config.harnesses.opencode?.enabled, true);
    await assert.rejects(() => lstat(globalConfigLockPath(home)), { code: "ENOENT" });
  });

  it("waits on a held lock, recovers from a stale lockfile, and rejects symlinked lockfiles", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-config-lock-"));
    const lockPath = globalConfigLockPath(home);

    // 1. Waits while another holder actively owns the lock.
    let releaseHolder;
    const holderReady = new Promise((resolve) => {
      releaseHolder = resolve;
    });
    let holderAcquired;
    const acquiredPromise = new Promise((resolve) => {
      holderAcquired = resolve;
    });
    const holder = withGlobalConfigLock(home, async () => {
      holderAcquired();
      await holderReady;
    });
    await acquiredPromise;

    let writeFinished = false;
    const waiter = writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 30 } }).then((res) => {
      writeFinished = true;
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(writeFinished, false, "concurrent writer must wait while lock is held");
    releaseHolder();
    await Promise.all([holder, waiter]);
    assert.equal((await readGlobalConfig(home)).feedback.cooldownMinutes, 30);
    await assert.rejects(() => lstat(lockPath), { code: "ENOENT" });

    // 2. Recovers from a stale lockfile left behind by a crashed process.
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, `${JSON.stringify({ token: "dead-owner", createdAt: Date.now() - 60_000 })}\n`, "utf8");
    await writeGlobalConfig(home, { feedback: { cooldownMinutes: 25 } });
    assert.deepEqual((await readGlobalConfig(home)).feedback, { enabled: true, cooldownMinutes: 25 });
    await assert.rejects(() => lstat(lockPath), { code: "ENOENT" });

    // 3. Refuses a symlink at config.json.lock without touching its target.
    const victim = path.join(home, "victim.txt");
    await writeFile(victim, "keep-me", "utf8");
    await symlink(victim, lockPath);
    await assert.rejects(
      () => writeGlobalConfig(home, { feedback: { enabled: false } }),
      /non-regular config lockfile/,
    );
  });

  itIfSymlinks("reads a symlinked config.json and replaces the symlink on write while readSmallRegularJsonIfExists rejects symlinks by default", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-config-symlink-"));
    const danglingHome = await mkdtemp(path.join(os.tmpdir(), "fc-config-dangling-"));
    try {
      const targetPath = path.join(home, "dotfiles", "nexus-config.json");
      const configPath = globalConfigPath(home);
      const originalTarget = {
        apiKey: FIREWORKS_API_KEY_ENV_REF,
        ssoAccountId: "acme",
        harnesses: {
          claude: { enabled: false, provider: "fireworks" },
        },
      };
      await writeJson(targetPath, originalTarget);
      await mkdir(path.dirname(configPath), { recursive: true });
      await symlink(targetPath, configPath);

      await assert.rejects(() => readSmallRegularJsonIfExists(configPath), /not a regular file/);
      const optIn = await readSmallRegularJsonIfExists(configPath, { followSymlinks: true });
      assert.equal(optIn.ssoAccountId, "acme");

      const oversizedTarget = path.join(home, "dotfiles", "oversized.json");
      const oversizedLink = path.join(home, "oversized-link.json");
      await writeFile(oversizedTarget, JSON.stringify({ pad: "x".repeat(128) }));
      await symlink(oversizedTarget, oversizedLink);
      await assert.rejects(
        () => readSmallRegularJsonIfExists(oversizedLink, 32, { followSymlinks: true }),
        /exceeds maximum size of 32 bytes/,
      );

      const loaded = await readGlobalConfig(home);
      assert.equal(loaded._exists, true);
      assert.equal(loaded.apiKey, FIREWORKS_API_KEY_ENV_REF);
      assert.equal(loaded.ssoAccountId, "acme");
      assert.equal(loaded.harnesses.claude.enabled, false);

      await writeGlobalConfig(home, {
        harnesses: {
          claude: { enabled: true, provider: "fireworks" },
        },
      });
      const updated = await readGlobalConfig(home);
      assert.equal(updated.apiKey, FIREWORKS_API_KEY_ENV_REF);
      assert.equal(updated.ssoAccountId, "acme");
      assert.equal(updated.harnesses.claude.enabled, true);
      assert.deepEqual(JSON.parse(await readFile(targetPath, "utf8")), originalTarget);

      const danglingPath = globalConfigPath(danglingHome);
      await mkdir(path.dirname(danglingPath), { recursive: true });
      await symlink(path.join(danglingHome, "does-not-exist.json"), danglingPath);
      const missing = await readGlobalConfig(danglingHome);
      assert.equal(missing._exists, false);
      assert.equal(missing.apiKey, "");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(danglingHome, { recursive: true, force: true });
    }
  });

  itIfPosix("rejects a FIFO or symlink-to-FIFO at config.json without blocking", async () => {
    const directHome = await mkdtemp(path.join(os.tmpdir(), "fc-config-fifo-"));
    const linkedHome = await mkdtemp(path.join(os.tmpdir(), "fc-config-fifo-link-"));
    try {
      const directPath = globalConfigPath(directHome);
      await mkdir(path.dirname(directPath), { recursive: true });
      try {
        execFileSync("mkfifo", [directPath]);
      } catch {
        return;
      }

      await assert.rejects(() => readGlobalConfig(directHome), /not a regular file/);
      await assert.rejects(
        () => writeGlobalConfig(directHome, { harnesses: { claude: { enabled: true } } }),
        /not a regular file/,
      );

      const externalFifo = path.join(linkedHome, "external.fifo");
      execFileSync("mkfifo", [externalFifo]);
      const linkedPath = globalConfigPath(linkedHome);
      await mkdir(path.dirname(linkedPath), { recursive: true });
      await symlink(externalFifo, linkedPath);

      await assert.rejects(() => readGlobalConfig(linkedHome), /not a regular file/);
      await assert.rejects(
        () => writeGlobalConfig(linkedHome, { harnesses: { claude: { enabled: true } } }),
        /not a regular file/,
      );
    } finally {
      await rm(directHome, { recursive: true, force: true });
      await rm(linkedHome, { recursive: true, force: true });
    }
  });
});
