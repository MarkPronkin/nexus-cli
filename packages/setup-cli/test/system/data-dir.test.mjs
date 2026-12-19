import assert from "node:assert/strict";
import { existsSync, renameSync } from "node:fs";
import { chmod, cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import * as dataDirModule from "../../lib/system/data-dir.mjs";
import {
  dataDirMigrationNote,
  hasForeignDataDir,
  isNexusDataDir,
  migrateLegacyDataDir,
  setAsideDirs,
} from "../../lib/system/data-dir.mjs";
import { CAN_SYMLINK, IS_WINDOWS, itIfSymlinks, runFireconnect, withTempHome } from "../helpers.mjs";

const NEXUS_CONFIG = `${JSON.stringify({ harnesses: {} })}\n`;

/**
 * What `readlink` returns for a link the migration made from one home entry to
 * its sibling `name`: relative elsewhere, but on Windows it makes junctions
 * (no privilege needed), which always store an absolute target.
 */
function linkTarget(home, name) {
  return IS_WINDOWS ? path.join(home, name) : name;
}

/**
 * Plant `link` -> the home entry `name`, as the migration itself would:
 * a relative directory symlink elsewhere, an absolute junction on Windows.
 */
function plantHomeLink(home, name, link) {
  return IS_WINDOWS
    ? symlink(path.join(home, name), link, "junction")
    : symlink(name, link, "dir");
}

describe("migrateLegacyDataDir", () => {
  it("moves ~/.fireconnect to ~/.nexus and leaves a link at the old path", async () => {
    await withTempHome("data-dir-move-", async (home) => {
      await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"apiKey\":\"ref\"}\n");

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.ok((await lstat(path.join(home, ".nexus"))).isDirectory());
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{\"apiKey\":\"ref\"}\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
      assert.equal(await readFile(path.join(home, ".fireconnect/config.json"), "utf8"), "{\"apiKey\":\"ref\"}\n");
      assert.equal(dataDirMigrationNote("moved"), "Moved ~/.fireconnect to ~/.nexus.");
    });
  });

  it("is a no-op once migrated, and when nothing is installed", async () => {
    await withTempHome("data-dir-idempotent-", async (home) => {
      assert.equal(migrateLegacyDataDir(home), "none");
      await mkdir(path.join(home, ".fireconnect"));
      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(migrateLegacyDataDir(home), "none");
      assert.equal(dataDirMigrationNote("none"), "");
    });
  });

  it("links ~/.nexus to the old directory when the rename fails, then finishes later", async () => {
    await withTempHome("data-dir-deferred-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      const busy = () => {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      };

      assert.equal(migrateLegacyDataDir(home, { rename: busy }), "deferred");
      assert.equal(await readlink(path.join(home, ".nexus")), linkTarget(home, ".fireconnect"));
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{}\n");
      assert.match(dataDirMigrationNote("deferred"), /links to it for now/);

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.ok((await lstat(path.join(home, ".nexus"))).isDirectory());
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{}\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });

  it("treats a move another process already finished as done", async () => {
    await withTempHome("data-dir-race-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      const lost = (from, to) => {
        renameSync(from, to);
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      };

      assert.equal(migrateLegacyDataDir(home, { rename: lost }), "none");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{}\n");
    });
  });

  it("reports a failure when neither the move nor the fallback link works", {
    skip: (process.getuid?.() === 0 && "root ignores the read-only HOME")
      || (IS_WINDOWS && "chmod cannot make a Windows directory read-only, so the fallback junction succeeds"),
  }, async () => {
    await withTempHome("data-dir-failed-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      const denied = () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };

      await chmod(home, 0o555);
      try {
        assert.equal(migrateLegacyDataDir(home, { rename: denied }), "failed");
      } finally {
        await chmod(home, 0o755);
      }
      assert.match(dataDirMigrationNote("failed"), /run any `nexus` command to retry/);
    });
  });

  it("leaves an existing rename-merging entry's contents alone when it claims ~/.nexus", async () => {
    await withTempHome("data-dir-claim-existing-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"harnesses\":{}}\n");
      await mkdir(path.join(home, ".nexus"));
      // A file symlink where symlinks are allowed; without the privilege
      // (Windows) a junction to a directory, the link kind that needs none.
      const kept = CAN_SYMLINK ? path.join(home, "elsewhere.txt") : path.join(home, "elsewhere/kept.txt");
      await mkdir(path.dirname(kept), { recursive: true });
      await writeFile(kept, "keep me\n");
      if (CAN_SYMLINK) {
        await symlink(kept, path.join(home, ".nexus/rename-merging"));
      } else {
        await symlink(path.dirname(kept), path.join(home, ".nexus/rename-merging"), "junction");
      }

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(kept, "utf8"), "keep me\n");
      assert.deepEqual((await readdir(path.join(home, ".nexus"))).sort(), ["config.json"]);
    });
  });

  it("moves a symlinked ~/.fireconnect (dotfile manager) as a link", async () => {
    await withTempHome("data-dir-stow-", async (home) => {
      await mkdir(path.join(home, "dotfiles/fireconnect"), { recursive: true });
      await writeFile(path.join(home, "dotfiles/fireconnect/config.json"), "{}\n");
      // "junction" is ignored off Windows; there it needs no symlink privilege.
      await symlink(path.join(home, "dotfiles/fireconnect"), path.join(home, ".fireconnect"), IS_WINDOWS ? "junction" : "dir");

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readlink(path.join(home, ".nexus")), path.join(home, "dotfiles/fireconnect"));
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{}\n");
      assert.equal(await readFile(path.join(home, ".fireconnect/config.json"), "utf8"), "{}\n");
      assert.equal(migrateLegacyDataDir(home), "none");
    });
  });

  it("fills an existing ~/.nexus of ours from the old directory and sets the clashes aside", async () => {
    await withTempHome("data-dir-set-aside-", async (home) => {
      await mkdir(path.join(home, ".fireconnect/cli/packages/setup-cli/bin"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/cli/packages/setup-cli/bin/nexus.mjs"), "");
      await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/claude/provider-backup.json"), "{}\n");
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);

      assert.equal(migrateLegacyDataDir(home), "set-aside");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readFile(path.join(home, ".nexus/claude/provider-backup.json"), "utf8"), "{}\n");
      assert.ok(existsSync(path.join(home, ".fireconnect/cli/packages/setup-cli/bin/nexus.mjs")), "launchers still resolve");
      assert.deepEqual(await readdir(path.join(home, ".nexus-pre")), ["config.json"]);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
      assert.match(dataDirMigrationNote("set-aside"), /the old copies are in ~\/\.nexus-pre\./);
      assert.equal(migrateLegacyDataDir(home), "none");
    });
  });

  it("drops the set-aside record entry when the set-aside rename fails", async () => {
    await withTempHome("data-dir-set-aside-fails-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);
      const rename = () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      };

      assert.equal(migrateLegacyDataDir(home, { rename }), "failed");
      assert.deepEqual(setAsideDirs(home), []);
      assert.equal(existsSync(path.join(home, ".nexus-pre")), false);
      assert.equal(migrateLegacyDataDir(home), "set-aside");
      assert.deepEqual(setAsideDirs(home), [path.join(home, ".nexus-pre")]);
    });
  });

  // The record is a file, and a junction can only point at a directory.
  itIfSymlinks("replaces a symlinked set-aside record without modifying its target", async () => {
    await withTempHome("data-dir-set-aside-link-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);
      const personalFile = path.join(home, "personal-set-aside.json");
      const personalContents = "{\"personal\":true}\n";
      await writeFile(personalFile, personalContents);
      const record = path.join(home, ".nexus/set-aside.json");
      await symlink(personalFile, record);

      assert.equal(migrateLegacyDataDir(home), "set-aside");
      assert.equal(await readFile(personalFile, "utf8"), personalContents);
      assert.equal((await lstat(record)).isFile(), true);
      assert.deepEqual(JSON.parse(await readFile(record, "utf8")), [".nexus-pre"]);
    });
  });

  it("moves everything into an existing ~/.nexus when nothing clashes", async () => {
    await withTempHome("data-dir-fill-", async (home) => {
      await mkdir(path.join(home, ".fireconnect/codex"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/key-storage.json"), "{}\n");
      await mkdir(path.join(home, ".nexus"));

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.deepEqual((await readdir(path.join(home, ".nexus"))).sort(), ["codex", "key-storage.json"]);
      assert.equal(existsSync(path.join(home, ".nexus-pre")), false);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });

  it("never touches a ~/.nexus that belongs to another program", async () => {
    await withTempHome("data-dir-foreign-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/settings.ini"), "other=1\n");

      assert.equal(hasForeignDataDir(home), true);
      assert.equal(migrateLegacyDataDir(home), "foreign");
      assert.equal(hasForeignDataDir(home), true, "the peek does not change anything");
      assert.deepEqual(await readdir(path.join(home, ".nexus")), ["settings.ini"]);
      assert.ok((await lstat(path.join(home, ".fireconnect"))).isDirectory());

      const result = await runFireconnect(["status"], { HOME: home });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /~\/\.nexus belongs to another program/);
      assert.deepEqual(await readdir(path.join(home, ".nexus")), ["settings.ini"]);
    });
  });

  it("does not report a foreign directory once the rename can proceed", async () => {
    await withTempHome("data-dir-not-foreign-", async (home) => {
      assert.equal(hasForeignDataDir(home), false, "nothing installed");
      await mkdir(path.join(home, ".fireconnect"));
      assert.equal(hasForeignDataDir(home), false, "no ~/.nexus yet");
      await mkdir(path.join(home, ".nexus"));
      assert.equal(hasForeignDataDir(home), false, "an empty ~/.nexus is ours to fill");
    });
  });

  it("recognizes its own ~/.nexus by the files only Nexus writes", async () => {
    await withTempHome("data-dir-ours-", async (home) => {
      const dir = path.join(home, ".nexus");
      await mkdir(dir);
      assert.equal(isNexusDataDir(dir), true, "empty");
      await writeFile(path.join(dir, "config.json"), "{}\n");
      assert.equal(isNexusDataDir(dir), false, "someone else's config.json");
      await writeFile(path.join(dir, "config.json"), NEXUS_CONFIG);
      assert.equal(isNexusDataDir(dir), true, "our config shape");
      await rm(path.join(dir, "config.json"));
      await writeFile(path.join(dir, "key-storage.json"), "{}\n");
      assert.equal(isNexusDataDir(dir), true, "key storage");
    });
  });

  it("recognizes the cache and state files its own writers leave in a fresh ~/.nexus", async () => {
    await withTempHome("data-dir-owned-files-", async (home) => {
      const dir = path.join(home, ".nexus");
      await mkdir(dir);
      // Each name can be the whole directory when a writer runs before the
      // rename migration does: the catalog and price caches
      // refresh on ordinary commands, so either can create ~/.nexus first.
      // The names are pinned literally here, not read back from the export,
      // so dropping one from the lib list fails this test instead of
      // silently shrinking it; the fallback keeps the test runnable (and
      // failing) against code that predates the export.
      const ownedFilenames = [
        "key-storage.json",
        "secret-backend.json",
        "rename-complete",
        "rename-announced",
        "catalog-cache.json",
        "list-price-cache.json",
        "codex-stock-models.json",
        "update-check.json",
        "update-check.lock",
        "release-notes.json",
        "minted-key.json",
        "demo.json",
        ".api-key",
        ".secret-memory",
        "ultrafast-boost.json",
        "config.json.lock",
        "set-aside.json",
        "rename-merging",
      ];
      assert.deepEqual(
        [...(dataDirModule.NEXUS_OWNED_FILENAMES ?? ownedFilenames)].filter((name) => !["cli", "claude", "claude-desktop", "statusline-refresh"].includes(name)),
        ownedFilenames,
      );
      for (const filename of ownedFilenames) {
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir);
        await writeFile(path.join(dir, filename), "{}\n");
        assert.equal(isNexusDataDir(dir), true, `a lone ${filename} is ours`);
      }
      // Account-suffixed memory stores are ours too.
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir);
      await writeFile(path.join(dir, ".secret-memory-example-account"), "{}\n");
      assert.equal(isNexusDataDir(dir), true, "a suffixed .secret-memory file is ours");
      // Directories left by writers that never run the migration — the
      // installer checkout, the Claude feedback state dir, the Claude
      // Desktop shim, the status line helper — count the same way.
      for (const dirname of ["cli", "claude", "claude-desktop", "statusline-refresh"]) {
        await rm(dir, { recursive: true, force: true });
        await mkdir(path.join(dir, dirname), { recursive: true });
        assert.equal(isNexusDataDir(dir), true, `a lone ${dirname}/ is ours`);
      }
      // A name no Nexus writer produces is still someone else's directory.
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir);
      await writeFile(path.join(dir, "settings.ini"), "other=1\n");
      assert.equal(isNexusDataDir(dir), false, "an unrecognized file stays foreign");
      // A generic owned name beside foreign files does not claim the dir:
      // another program's demo.json must not let Nexus merge into it (and
      // later delete it on uninstall). A distinctive name still does.
      await writeFile(path.join(dir, "demo.json"), "{}\n");
      assert.equal(isNexusDataDir(dir), false, "a generic name beside foreign files stays foreign");
      await writeFile(path.join(dir, "key-storage.json"), "{}\n");
      assert.equal(isNexusDataDir(dir), true, "a distinctive name claims the dir");
      // A harness-less config shape does not claim the dir on its own.
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir);
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ harnesses: null }));
      await writeFile(path.join(dir, "settings.ini"), "other=1\n");
      assert.equal(isNexusDataDir(dir), false, "harnesses: null is not our config shape");
      await rm(path.join(dir, "settings.ini"));
      await writeFile(path.join(dir, "config.json"), "{oops");
      await writeFile(path.join(dir, "catalog-cache.json"), "{}\n");
      assert.equal(isNexusDataDir(dir), true, "a malformed config beside our cache does not poison the dir");
    });
  });

  it("migrates when the status line helper beat the rename to ~/.nexus", async () => {
    await withTempHome("data-dir-statusline-race-", async (home) => {
      // The status line helper runs under Claude Code, never through the
      // CLI entry that migrates, and claims its session marker under
      // ~/.nexus/statusline-refresh before any cache refresh succeeds.
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".nexus/statusline-refresh"), { recursive: true });
      await writeFile(path.join(home, ".nexus/statusline-refresh/session.refreshed"), "{}\n");

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });

  it("migrates when the Claude feedback state directory beat the rename to ~/.nexus", async () => {
    await withTempHome("data-dir-claude-feedback-race-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".nexus/claude"), { recursive: true });
      await writeFile(path.join(home, ".nexus/claude/feedback-state.json"), "{\"ratedTimestamps\":[]}\n");

      assert.equal(hasForeignDataDir(home), false);
      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readFile(path.join(home, ".nexus/claude/feedback-state.json"), "utf8"), "{\"ratedTimestamps\":[]}\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });

  it("migrates when the caches beat the rename to ~/.nexus instead of wedging the upgrade", async () => {
    await withTempHome("data-dir-cache-race-", async (home) => {
      // The only ~/.nexus contents are the two caches an early 0.10.0
      // command wrote; before the fix every later upgrade failed with
      // "belongs to another program".
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/catalog-cache.json"), "{}\n");
      await writeFile(path.join(home, ".nexus/list-price-cache.json"), "{}\n");

      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
      assert.equal(migrateLegacyDataDir(home), "none");
    });
  });

  it("finishes a rename whose earlier steps failed on the next command, then stops", async () => {
    await withTempHome("data-dir-rename-retry-", async (home) => {
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await plantHomeLink(home, ".nexus", path.join(home, ".fireconnect"));
      await mkdir(path.join(home, ".config/opencode"), { recursive: true });
      const opencodePath = path.join(home, ".config/opencode/opencode.json");
      await writeFile(opencodePath, JSON.stringify({
        provider: { "fireworks-ai": { options: { headers: { "HTTP-Referer": "fireconnect/v0.9.9" } } } },
      }));

      await runFireconnect(["status"], { HOME: home });

      assert.doesNotMatch(await readFile(opencodePath, "utf8"), /fireconnect\/v/);
      assert.equal(await lstat(path.join(home, ".nexus/rename-complete")).then(() => true), true);
      const again = await runFireconnect(["status"], { HOME: home });
      assert.doesNotMatch(again.stderr, /identify as Nexus CLI/);
    });
  });

  it("finishes the command from ~/.nexus when started from inside the moved install", async () => {
    await withTempHome("data-dir-relaunch-", async (home) => {
      const pkg = fileURLToPath(new URL("../..", import.meta.url));
      const legacySetup = path.join(home, ".fireconnect/cli/packages/setup-cli");
      await mkdir(legacySetup, { recursive: true });
      for (const entry of ["bin", "lib", "package.json"]) {
        await cp(path.join(pkg, entry), path.join(legacySetup, entry), { recursive: true });
      }
      await symlink(path.join(pkg, "node_modules"), path.join(legacySetup, "node_modules"), IS_WINDOWS ? "junction" : "dir");
      const { version } = JSON.parse(await readFile(path.join(pkg, "package.json"), "utf8"));

      const result = spawnSync(process.execPath, [path.join(legacySetup, "bin/fireconnect.mjs"), "--version"], {
        env: { ...process.env, HOME: home, NEXUS_TEST: "1" },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `v${version}`);
      assert.match(result.stderr, /Moved ~\/\.fireconnect to ~\/\.nexus\./);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });
});

describe("migrateLegacyDataDir under concurrency", () => {
  const RACE_WORKER = `
    const { workerData, parentPort } = require("node:worker_threads");
    import(workerData.module).then(({ migrateLegacyDataDir }) => {
      const gate = new Int32Array(workerData.gate);
      Atomics.add(gate, 0, 1);
      while (Atomics.load(gate, 0) < workerData.count) {}
      parentPort.postMessage(migrateLegacyDataDir(workerData.home));
    });
  `;

  async function race(home, count) {
    const { Worker } = await import("node:worker_threads");
    const gate = new SharedArrayBuffer(4);
    const module = new URL("../../lib/system/data-dir.mjs", import.meta.url).href;
    return Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
      const worker = new Worker(RACE_WORKER, { eval: true, workerData: { module, gate, count, home } });
      worker.once("message", resolve);
      worker.once("error", reject);
    })));
  }

  // Each scenario races 8 runs; `data` checks what is on disk afterwards and
  // that some run reported doing it (true on Windows too, where every run
  // reports it), and `reports` checks the exact counts.
  const RACES = [
    {
      name: "move",
      async setup(home) {
        await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
        await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      },
      async data(home, results) {
        assert.ok(results.includes("moved"), `no run reported the move: ${results}`);
        assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), "{}\n");
        assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
        assert.deepEqual((await readdir(home)).filter((e) => /^\.fireconnect\./.test(e)), []);
      },
      reports(results) {
        assert.deepEqual(results.filter((r) => r !== "none" && r !== "moved"), []);
        assert.equal(results.filter((r) => r === "moved").length, 1);
      },
    },
    {
      name: "set-aside",
      async setup(home) {
        await mkdir(path.join(home, ".nexus"));
        await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);
        await mkdir(path.join(home, ".fireconnect"));
        await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
      },
      async data(home, results) {
        assert.ok(results.includes("set-aside"), `no run reported the set-aside: ${results}`);
        assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
        assert.equal(await readFile(path.join(home, ".nexus-pre/config.json"), "utf8"), "{\"old\":true}\n");
        assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
        assert.deepEqual((await readdir(home)).filter((e) => /^\.nexus-pre-/.test(e)), []);
      },
      reports(results) {
        assert.deepEqual(results.filter((r) => r !== "none" && r !== "set-aside"), []);
        assert.equal(results.filter((r) => r === "set-aside").length, 1);
      },
    },
  ];

  /** Run every scenario 15 times, calling `check(scenario, home, results)` after each race. */
  async function raceAll(check) {
    for (let i = 0; i < 15; i += 1) {
      for (const scenario of RACES) {
        await withTempHome(`data-dir-race-${scenario.name}-`, async (home) => {
          await scenario.setup(home);
          await check(scenario, home, await race(home, 8));
        });
      }
    }
  }

  // Data safety is required on every platform, so it is checked on its own.
  it("never loses data when runs race", async () => {
    await raceAll((scenario, home, results) => scenario.data(home, results));
  });

  // Known Windows bug, kept visible as a todo rather than skipped: Windows
  // renames by handle, so every racing run reports "moved", and a run that
  // looks while another is creating the junction can report a false failure.
  // Serializing the migration fixes both.
  it("reports one move and no false problem when runs race", {
    todo: IS_WINDOWS && "concurrent first-run migrations race on Windows; the migration needs a lock",
  }, async () => {
    await raceAll((scenario, home, results) => scenario.reports(results));
  });
});

describe("migrateLegacyDataDir when rmdir misreports", () => {
  // Preloaded into a child: rmdirSync on ~/.fireconnect behaves as macOS did
  // when another run set the directory aside at the same moment. That run
  // records and renames the directory, and rmdir reports success although
  // nothing was removed.
  const RMDIR_RACE_PRELOAD = `
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const realRename = fs.renameSync;
    fs.rmdirSync = (dir) => {
      if (path.basename(String(dir)) !== ".fireconnect") throw new Error("unexpected rmdir " + dir);
      const home = path.dirname(String(dir));
      fs.writeFileSync(path.join(home, ".nexus", "set-aside.json"), JSON.stringify([".nexus-pre"]) + "\\n");
      realRename(dir, path.join(home, ".nexus-pre"));
    };
    syncBuiltinESMExports();
  `;

  it("does not claim a move another run's set-aside did", async () => {
    await withTempHome("data-dir-rmdir-race-", async (home) => {
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".fireconnect"));
      await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
      const preload = `data:text/javascript,${encodeURIComponent(RMDIR_RACE_PRELOAD)}`;
      const module = new URL("../../lib/system/data-dir.mjs", import.meta.url).href;
      const result = spawnSync(process.execPath, [
        "--import", preload, "--input-type=module",
        "--eval", `process.stdout.write((await import(${JSON.stringify(module)})).migrateLegacyDataDir(process.env.HOME));`,
      ], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "none");
      // The old data is safe in the set-aside copy, and ~/.fireconnect links to ~/.nexus.
      assert.equal(await readFile(path.join(home, ".nexus-pre/config.json"), "utf8"), "{\"old\":true}\n");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });
});

describe("migrateLegacyDataDir after a crash", () => {
  // Preloaded into a child process: lists directories in sorted order (one
  // order readdir may return) and kills the process right after it renames the
  // named entry (CRASH_AFTER_RENAME) or onto the named file (CRASH_AFTER_RENAME_TO).
  const CRASH_PRELOAD = `
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const realReaddir = fs.readdirSync;
    const realRename = fs.renameSync;
    fs.readdirSync = (...args) => {
      const entries = realReaddir(...args);
      return entries.every((entry) => typeof entry === "string") ? [...entries].sort() : entries;
    };
    fs.renameSync = (from, to) => {
      realRename(from, to);
      if (path.basename(String(from)) === process.env.CRASH_AFTER_RENAME
        || path.basename(String(to)) === process.env.CRASH_AFTER_RENAME_TO) {
        process.exit(137);
      }
    };
    syncBuiltinESMExports();
  `;

  function migrateThenCrash(home, entry, env = {}) {
    const preload = `data:text/javascript,${encodeURIComponent(CRASH_PRELOAD)}`;
    const module = new URL("../../lib/system/data-dir.mjs", import.meta.url).href;
    return spawnSync(process.execPath, [
      "--import", preload, "--input-type=module",
      "--eval", `(await import(${JSON.stringify(module)})).migrateLegacyDataDir(process.env.HOME);`,
    ], { env: { ...process.env, HOME: home, CRASH_AFTER_RENAME: entry, ...env }, encoding: "utf8" });
  }

  it("finishes a merge the process died in instead of judging ~/.nexus foreign", async () => {
    await withTempHome("data-dir-crash-merge-", async (home) => {
      await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/claude/backup.json"), "{\"backup\":true}\n");
      await writeFile(path.join(home, ".fireconnect/config.json"), NEXUS_CONFIG);
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/catalog-cache.json"), "{}\n");

      const crashed = migrateThenCrash(home, "claude");
      assert.equal(crashed.status, 137, crashed.stderr);
      assert.equal(await readFile(path.join(home, ".nexus/claude/backup.json"), "utf8"), "{\"backup\":true}\n");

      assert.equal(hasForeignDataDir(home), false);
      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(path.join(home, ".nexus/config.json"), "utf8"), NEXUS_CONFIG);
      assert.equal(await readFile(path.join(home, ".nexus/claude/backup.json"), "utf8"), "{\"backup\":true}\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });

  it("finishes a merge the process died in when ~/.fireconnect has no config.json", async () => {
    await withTempHome("data-dir-crash-merge-noconfig-", async (home) => {
      await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/claude/backup.json"), "{\"backup\":true}\n");
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/catalog-cache.json"), "{}\n");

      const crashed = migrateThenCrash(home, "claude");
      assert.equal(crashed.status, 137, crashed.stderr);

      assert.equal(hasForeignDataDir(home), false);
      assert.equal(migrateLegacyDataDir(home), "moved");
      assert.equal(await readFile(path.join(home, ".nexus/claude/backup.json"), "utf8"), "{\"backup\":true}\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
      assert.deepEqual((await readdir(path.join(home, ".nexus"))).sort(), ["catalog-cache.json", "claude"]);
    });
  });

  async function clashingDataDirs(home) {
    await mkdir(path.join(home, ".fireconnect"));
    await writeFile(path.join(home, ".fireconnect/config.json"), "{\"old\":true}\n");
    await mkdir(path.join(home, ".nexus"));
    await writeFile(path.join(home, ".nexus/config.json"), NEXUS_CONFIG);
  }

  it("keeps ~/.nexus-pre recorded when the process dies right after setting it aside", async () => {
    await withTempHome("data-dir-crash-aside-", async (home) => {
      await clashingDataDirs(home);

      const crashed = migrateThenCrash(home, ".fireconnect");
      assert.equal(crashed.status, 137, crashed.stderr);
      assert.equal(await readFile(path.join(home, ".nexus-pre/config.json"), "utf8"), "{\"old\":true}\n");

      assert.deepEqual(setAsideDirs(home), [path.join(home, ".nexus-pre")]);
      migrateLegacyDataDir(home);
      assert.deepEqual(setAsideDirs(home), [path.join(home, ".nexus-pre")]);
    });
  });

  it("sets the old directory aside under the recorded name when the process died after recording it", async () => {
    await withTempHome("data-dir-crash-record-", async (home) => {
      await clashingDataDirs(home);
      await mkdir(path.join(home, ".nexus-pre"));
      await writeFile(path.join(home, ".nexus-pre/mine.txt"), "not from this run\n");

      const crashed = migrateThenCrash(home, "", { CRASH_AFTER_RENAME_TO: "set-aside.json" });
      assert.equal(crashed.status, 137, crashed.stderr);
      assert.equal(await readFile(path.join(home, ".fireconnect/config.json"), "utf8"), "{\"old\":true}\n");
      const [recorded, ...more] = setAsideDirs(home);
      assert.deepEqual(more, []);
      assert.match(path.basename(recorded), /^\.nexus-pre-\d+$/);
      assert.equal(existsSync(recorded), false);

      assert.equal(migrateLegacyDataDir(home), "set-aside");
      assert.deepEqual(setAsideDirs(home), [recorded]);
      assert.equal(await readFile(path.join(recorded, "config.json"), "utf8"), "{\"old\":true}\n");
      assert.equal(await readFile(path.join(home, ".nexus-pre/mine.txt"), "utf8"), "not from this run\n");
      assert.equal(await readlink(path.join(home, ".fireconnect")), linkTarget(home, ".nexus"));
    });
  });
});
