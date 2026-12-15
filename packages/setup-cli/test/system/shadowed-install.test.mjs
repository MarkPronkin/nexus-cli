import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withTempHome } from "../helpers.mjs";
import {
  detectShadowedInstall,
  nexusCommandsOnPath,
  shadowFixCommand,
  shadowedInstallLines,
} from "../../lib/system/shadowed-install.mjs";
import { checkForUpdates } from "../../lib/system/update-notify.mjs";
import { readLocalVersion } from "../../lib/system/version.mjs";

const INSTALLER = "  curl -fsSL https://nexus.fireworks.ai/install.sh | bash";

/** Write a CLI copy and return its `packages/setup-cli` directory. */
async function writeCopy(root, version, { name = "@nexus/cli", nested = true } = {}) {
  const packageDir = nested ? path.join(root, "packages", "setup-cli") : root;
  await mkdir(path.join(packageDir, "bin"), { recursive: true });
  await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name, version }));
  await writeFile(path.join(packageDir, "bin", "nexus.mjs"), "");
  return packageDir;
}

/** Write the launcher the installer writes, pointing at `packageDir`. */
async function writeLauncher(binDir, packageDir) {
  await mkdir(binDir, { recursive: true });
  const file = path.join(binDir, "nexus");
  await writeFile(
    file,
    `#!/usr/bin/env bash\nexec "$NODE_BIN" "${path.join(packageDir, "bin", "nexus.mjs")}" "$@"\n`,
    { mode: 0o755 },
  );
  return file;
}

const SHADOW = {
  runningDir: "/opt/old",
  runningVersion: "0.12.0",
  managedDir: "/home/example/.nexus/cli",
  managedVersion: "9.9.9",
  shadowPath: "/opt/old-bin/nexus",
  next: "installed",
};

async function withStderr(run) {
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    process.stderr.write = originalWrite;
  }
  return chunks.join("");
}

describe("detectShadowedInstall", { skip: process.platform === "win32" }, () => {
  it("reports nothing when the running copy is the installed one", async () => {
    await withTempHome("shadow-same-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const bin = path.join(home, ".local/bin");
      await writeLauncher(bin, managed);
      assert.equal(detectShadowedInstall({ home, environment: { PATH: bin }, runningDir: managed }), null);
    });
  });

  it("reports nothing when the running copy is reached through a linked ~/.nexus", async () => {
    await withTempHome("shadow-linked-", async (tmp) => {
      const home = realpathSync(tmp);
      const real = await writeCopy(path.join(home, "data/cli"), "0.12.3");
      await symlink(path.join(home, "data"), path.join(home, ".nexus"));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: real }), null);
    });
  });

  it("reports nothing without an install in ~/.nexus/cli", async () => {
    await withTempHome("shadow-none-", async (tmp) => {
      const home = realpathSync(tmp);
      const other = await writeCopy(path.join(home, "checkout"), "0.12.0");
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: other }), null);
      assert.equal(detectShadowedInstall({ home: "", environment: { PATH: "" }, cwd: home, runningDir: other }), null);
    });
  });

  it("names the stale launcher that comes first on PATH", async () => {
    await withTempHome("shadow-launcher-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "old checkout"), "0.12.0");
      const staleBin = path.join(home, "old bin");
      const staleLauncher = await writeLauncher(staleBin, stale);
      const managedBin = path.join(home, ".local/bin");
      await writeLauncher(managedBin, managed);

      const shadow = detectShadowedInstall({
        home,
        environment: { PATH: `${staleBin}:${managedBin}` },
        runningDir: stale,
      });
      assert.equal(shadow.shadowPath, staleLauncher);
      assert.equal(shadow.next, "installed");
      assert.equal(shadow.runningVersion, "0.12.0");
      assert.equal(shadow.managedVersion, "0.12.3");
      assert.equal(shadowFixCommand(shadow), "");
      assert.deepEqual(shadowedInstallLines(shadow), [
        "This `nexus` runs from a copy that `nexus update` does not update:",
        `  Running:   ${staleLauncher} (v0.12.0)`,
        `  Installed: ${path.join(home, ".nexus/cli")} (v0.12.3)`,
        "Delete the file shown as Running, then open a new terminal.",
      ]);
    });
  });

  it("reads the whole launcher path when the install dir has an apostrophe", async () => {
    await withTempHome("shadow-apostrophe-", async (tmp) => {
      const home = realpathSync(tmp);
      await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "o'neil checkout"), "0.12.0");
      const staleLauncher = await writeLauncher(path.join(home, "stale-bin"), stale);
      const shadow = detectShadowedInstall({ home, environment: { PATH: path.dirname(staleLauncher) }, runningDir: stale });
      assert.equal(shadow.shadowPath, staleLauncher);
      // A single-quoted path keeps a double quote inside it too.
      const quoted = await writeCopy(path.join(home, 'say "hi"'), "0.12.0");
      await writeFile(staleLauncher, `#!/bin/sh\nexec node '${path.join(quoted, "bin/nexus.mjs")}' "$@"\n`, { mode: 0o755 });
      assert.equal(
        detectShadowedInstall({ home, environment: { PATH: path.dirname(staleLauncher) }, runningDir: quoted }).shadowPath,
        staleLauncher,
      );
    });
  });

  it("does not attribute a launcher that names more than one entry point", async () => {
    await withTempHome("shadow-two-entries-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const bin = path.join(home, "bin");
      const launcher = await writeLauncher(bin, managed);
      // Names the old copy first but may run the installed one.
      await writeFile(
        launcher,
        `#!/bin/sh\nOLD="${path.join(stale, "bin/nexus.mjs")}"\nexec node "${path.join(managed, "bin/nexus.mjs")}" "$@"\n`,
        { mode: 0o755 },
      );
      assert.equal(detectShadowedInstall({ home, environment: { PATH: bin }, runningDir: stale }).shadowPath, "");
    });
  });

  it("reports nothing while ~/.nexus/cli is missing its dependencies", async () => {
    await withTempHome("shadow-deps-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      await writeFile(path.join(managed, "package.json"), JSON.stringify({ version: "0.12.3", dependencies: { example: "1.0.0" } }));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }), null);
      await mkdir(path.join(managed, "node_modules/example"), { recursive: true });
      // A manifest that survived without the file it loads is still missing.
      await writeFile(path.join(managed, "node_modules/example/package.json"), JSON.stringify({ exports: { ".": { import: "./lib/index.mjs" } } }));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }), null);
      await mkdir(path.join(managed, "node_modules/example/lib"), { recursive: true });
      await writeFile(path.join(managed, "node_modules/example/lib/index.mjs"), "");
      assert.ok(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }));

      // An entry outside the dependency's folder doesn't count, even if that file exists.
      await writeFile(path.join(managed, "node_modules/escape.js"), "");
      await writeFile(path.join(managed, "node_modules/example/package.json"), JSON.stringify({ main: "../escape.js" }));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }), null);
      await writeFile(path.join(managed, "node_modules/example/package.json"), JSON.stringify({ main: path.join(managed, "node_modules/escape.js") }));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }), null);

      // Optional dependencies may be left out of a complete install, so they don't count.
      await writeFile(path.join(managed, "node_modules/example/package.json"), JSON.stringify({ exports: { ".": { import: "./lib/index.mjs" } } }));
      await writeFile(path.join(managed, "package.json"), JSON.stringify({
        version: "0.12.3", dependencies: { example: "1.0.0" }, optionalDependencies: { absent: "1.0.0" },
      }));
      assert.ok(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }));
    });
  });

  it("does not vouch for a next launcher that another user could rewrite", async () => {
    await withTempHome("shadow-writable-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      const sharedBin = path.join(home, "shared-bin");
      await writeLauncher(sharedBin, managed);
      const detect = () => detectShadowedInstall({ home, environment: { PATH: `${staleBin}:${sharedBin}` }, runningDir: stale });
      assert.equal(detect().next, "installed");
      await chmod(sharedBin, 0o777);
      assert.equal(detect().next, "unverified");
      await chmod(sharedBin, 0o755);
      await chmod(path.join(sharedBin, "nexus"), 0o775);
      assert.equal(detect().next, "unverified");
      await chmod(path.join(sharedBin, "nexus"), 0o755);
      // A folder above the PATH directory counts too: whoever can write it can swap the directory.
      await chmod(home, 0o777);
      try {
        assert.equal(detect().next, "unverified");
      } finally {
        await chmod(home, 0o700);
      }
      assert.equal(detect().next, "installed");
      assert.equal(
        shadowedInstallLines({ ...SHADOW, next: "unverified" }).at(-1),
        "The `nexus` that comes next on your PATH runs the installed copy, but another user could change it. Run `type -a nexus` to check it.",
      );
    });
  });

  it("checks the PATH entry that links to a launcher, not only the launcher", async () => {
    await withTempHome("shadow-link-entry-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      const launcher = await writeLauncher(path.join(home, ".local/bin"), managed);
      const linkBin = path.join(home, "link-bin");
      await mkdir(linkBin, { recursive: true });
      await symlink(launcher, path.join(linkBin, "nexus"));
      const detect = () => detectShadowedInstall({ home, environment: { PATH: `${staleBin}:${linkBin}` }, runningDir: stale });
      assert.equal(detect().next, "installed");
      // Another user could replace the link even though its target is protected.
      await chmod(linkBin, 0o777);
      assert.equal(detect().next, "unverified");
    });
  });

  it("checks every link a launcher passes through, not only the first and last", async () => {
    await withTempHome("shadow-link-hops-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      const launcher = await writeLauncher(path.join(home, ".local/bin"), managed);
      const hopDir = path.join(home, "hop");
      await mkdir(hopDir, { recursive: true });
      await symlink(launcher, path.join(hopDir, "nexus"));
      const linkBin = path.join(home, "link-bin");
      await mkdir(linkBin, { recursive: true });
      await symlink(path.join(hopDir, "nexus"), path.join(linkBin, "nexus"));
      const detect = () => detectShadowedInstall({ home, environment: { PATH: `${staleBin}:${linkBin}` }, runningDir: stale });
      assert.equal(detect().next, "installed");
      // The middle link sits in a folder another user could write.
      await chmod(hopDir, 0o777);
      assert.equal(detect().next, "unverified");
    });
  });

  it("follows `..` in a PATH entry after the link before it, as the shell does", async () => {
    await withTempHome("shadow-dotdot-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      await writeLauncher(path.join(home, "bin"), managed);
      await mkdir(path.join(home, "a/b"), { recursive: true });
      const open = path.join(home, "open");
      await mkdir(open, { recursive: true });
      await symlink(path.join(home, "a/b"), path.join(open, "link"));
      // The shell reaches home/bin through open/link, so open counts; read
      // lexically, the entry would skip it.
      const entry = `${open}/link/../../bin`;
      const detect = () => detectShadowedInstall({ home, environment: { PATH: `${staleBin}:${entry}` }, runningDir: stale });
      assert.equal(detect().next, "installed");
      await chmod(open, 0o777);
      assert.equal(detect().next, "unverified");
    });
  });

  it("removes the link of a global npm install rather than guessing its npm prefix", async () => {
    await withTempHome("shadow-npm-", async (tmp) => {
      const home = realpathSync(tmp);
      await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const npmCopy = await writeCopy(
        path.join(home, "prefix/lib/node_modules/@example/cli"),
        "0.12.0",
        { name: "@example/cli", nested: false },
      );
      const npmBin = path.join(home, "prefix/bin");
      await mkdir(npmBin, { recursive: true });
      await chmod(path.join(npmCopy, "bin/nexus.mjs"), 0o755);
      await symlink(path.join(npmCopy, "bin/nexus.mjs"), path.join(npmBin, "nexus"));

      const shadow = detectShadowedInstall({ home, environment: { PATH: npmBin }, runningDir: npmCopy });
      assert.equal(shadow.shadowPath, path.join(npmBin, "nexus"));
      assert.deepEqual(shadowedInstallLines(shadow).slice(3), [
        "Remove that copy, then open a new terminal:",
        `  rm ${path.join(npmBin, "nexus")}`,
        "No other `nexus` is on your PATH. Reinstall to add it:",
        INSTALLER,
      ]);
    });
  });

  it("does not suggest removing anything when ~/.nexus/cli is not the newer copy", async () => {
    await withTempHome("shadow-newer-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const managedBin = path.join(home, ".local/bin");
      await writeLauncher(managedBin, managed);
      for (const version of ["0.12.3", "0.13.0", "not a version", "0.12.0\nRun: example"]) {
        const other = await writeCopy(path.join(home, "other"), version);
        const otherBin = path.join(home, "other-bin");
        await writeLauncher(otherBin, other);
        assert.equal(
          detectShadowedInstall({ home, environment: { PATH: `${otherBin}:${managedBin}` }, runningDir: other }),
          null,
          version,
        );
      }
    });
  });

  it("ignores an installed manifest that is not a regular file or is oversized", async () => {
    await withTempHome("shadow-manifest-", async (tmp) => {
      const home = realpathSync(tmp);
      const other = await writeCopy(path.join(home, "other"), "0.12.0");
      const managed = path.join(home, ".nexus/cli/packages/setup-cli");
      await mkdir(path.join(managed, "package.json"), { recursive: true });
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: other }), null);

      const { rm } = await import("node:fs/promises");
      await rm(path.join(managed, "package.json"), { recursive: true });
      await writeFile(
        path.join(managed, "package.json"),
        JSON.stringify({ version: "0.12.3", padding: "x".repeat(1024 * 1024) }),
      );
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: other }), null);
    });
  });

  it("points at `type -a nexus` when no command on PATH runs this copy", async () => {
    await withTempHome("shadow-alias-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const managedBin = path.join(home, ".local/bin");
      await writeLauncher(managedBin, managed);

      const shadow = detectShadowedInstall({ home, environment: { PATH: managedBin }, runningDir: stale });
      assert.equal(shadow.shadowPath, "");
      assert.deepEqual(shadowedInstallLines(shadow), [
        "This `nexus` runs from a copy that `nexus update` does not update:",
        `  Running:   ${stale} (v0.12.0)`,
        `  Installed: ${path.join(home, ".nexus/cli")} (v0.12.3)`,
        "Run `type -a nexus` to see what your shell starts for `nexus`.",
      ]);
    });
  });

  it("names only the first nexus on PATH, the one a shell starts", async () => {
    await withTempHome("shadow-first-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const managedBin = path.join(home, ".local/bin");
      await writeLauncher(managedBin, managed);
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);

      // The installed launcher comes first, so something other than PATH
      // (an alias, `node`) started this copy: removing a later launcher would not help.
      const shadow = detectShadowedInstall({
        home,
        environment: { PATH: `${managedBin}:${staleBin}` },
        runningDir: stale,
      });
      assert.equal(shadow.shadowPath, "");
      assert.match(shadowedInstallLines(shadow).at(-1), /^Run `type -a nexus`/);
    });
  });

  it("skips directories, duplicates, and files that cannot run", async () => {
    await withTempHome("shadow-path-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const good = path.join(home, "good");
      const launcher = await writeLauncher(good, managed);
      const notRunnable = path.join(home, "plain");
      await mkdir(notRunnable, { recursive: true });
      await writeFile(path.join(notRunnable, "nexus"), "", { mode: 0o644 });
      await mkdir(path.join(home, "dir/nexus"), { recursive: true });

      const PATH = ["", ".", "relative/bin", notRunnable, path.join(home, "dir"), path.join(home, "missing"), good, good].join(":");
      // Relative entries are looked up from the fixture, never the runner's directory.
      assert.deepEqual(nexusCommandsOnPath({ PATH }, { cwd: home }), [launcher]);
      assert.deepEqual(nexusCommandsOnPath({}), []);
    });
  });

  it("names no launcher when a relative PATH entry supplies nexus", async () => {
    await withTempHome("shadow-relative-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      await writeLauncher(path.join(home, ".local/bin"), managed);
      // The shell would start ./nexus first here, which depends on its directory.
      const relative = path.relative(home, staleBin);
      assert.equal(nexusCommandsOnPath({ PATH: `${relative}:${staleBin}` }, { cwd: home }), null);
      const shadow = detectShadowedInstall({
        home,
        environment: { PATH: `${relative}:${staleBin}` },
        runningDir: stale,
        cwd: home,
      });
      assert.equal(shadow.shadowPath, "");
    });
  });

  it("treats a PATH directory listed twice or through a link as one launcher", async () => {
    await withTempHome("shadow-dup-", async (tmp) => {
      const home = realpathSync(tmp);
      await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      await symlink(staleBin, path.join(home, "alias-bin"));
      const PATH = `${staleBin}/:${path.join(home, "alias-bin")}:${staleBin}`;
      assert.deepEqual(nexusCommandsOnPath({ PATH }), [path.join(staleBin, "nexus")]);
      assert.equal(detectShadowedInstall({ home, environment: { PATH }, runningDir: stale }).next, "none");
    });
  });

  it("looks where a shell looks for an entry that goes up from a link", async () => {
    await withTempHome("shadow-dotdot-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      // links/inner -> real/deep/inner, so links/inner/.. is real/deep, not links.
      await mkdir(path.join(home, "real/deep/inner"), { recursive: true });
      await mkdir(path.join(home, "links"), { recursive: true });
      await symlink(path.join(home, "real/deep/inner"), path.join(home, "links/inner"));
      await writeLauncher(path.join(home, "links"), managed);
      const launcher = await writeLauncher(path.join(home, "real/deep"), managed);
      const entry = `${path.join(home, "links/inner")}/..`;
      assert.deepEqual(nexusCommandsOnPath({ PATH: entry }), [`${entry}/nexus`]);
      assert.equal(
        realpathSync.native(`${entry}/nexus`),
        realpathSync.native(launcher),
      );
    });
  });

  it("ignores a path named only in a launcher comment", async () => {
    await withTempHome("shadow-comment-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const bin = path.join(home, ".local/bin");
      const launcher = await writeLauncher(bin, managed);
      await writeFile(
        launcher,
        `#!/usr/bin/env bash\n# was "${path.join(stale, "bin/nexus.mjs")}"\nexec node "${path.join(managed, "bin/nexus.mjs")}" "$@"\n`,
        { mode: 0o755 },
      );
      const shadow = detectShadowedInstall({ home, environment: { PATH: bin }, runningDir: stale });
      assert.equal(shadow.shadowPath, "");
    });
  });

  it("reports nothing when the installed copy has no entry point", async () => {
    await withTempHome("shadow-broken-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      await (await import("node:fs/promises")).rm(path.join(managed, "bin/nexus.mjs"));
      assert.equal(detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale }), null);
    });
  });

  it("says what follows on PATH once the stale launcher is removed", async () => {
    await withTempHome("shadow-next-", async (tmp) => {
      const home = realpathSync(tmp);
      const managed = await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      const staleBin = path.join(home, "stale-bin");
      await writeLauncher(staleBin, stale);
      const managedBin = path.join(home, ".local/bin");
      const managedLauncher = await writeLauncher(managedBin, managed);
      const otherBin = path.join(home, "other-bin");
      await mkdir(otherBin, { recursive: true });
      await writeFile(path.join(otherBin, "nexus"), "#!/bin/sh\n", { mode: 0o755 });
      const detect = (PATH) => detectShadowedInstall({ home, environment: { PATH }, runningDir: stale });

      // Something that is not the installed copy would run next.
      const other = detect(`${staleBin}:${otherBin}:${managedBin}`);
      assert.equal(other.next, "other");
      assert.equal(
        shadowedInstallLines(other).at(-1),
        "Another `nexus` that is not the installed copy comes next on your PATH. Run `type -a nexus` to see it.",
      );

      // An installed launcher that cannot run does not count.
      await chmod(managedLauncher, 0o644);
      const none = detect(`${staleBin}:${managedBin}`);
      assert.equal(none.next, "none");
      assert.deepEqual(shadowedInstallLines(none).slice(-2), [
        "No other `nexus` is on your PATH. Reinstall to add it:",
        INSTALLER,
      ]);
    });
  });

  it("does nothing on Windows", async () => {
    await withTempHome("shadow-windows-", async (tmp) => {
      const home = realpathSync(tmp);
      await writeCopy(path.join(home, ".nexus/cli"), "0.12.3");
      const stale = await writeCopy(path.join(home, "checkout"), "0.12.0");
      assert.equal(
        detectShadowedInstall({ home, environment: { PATH: "" }, cwd: home, runningDir: stale, platform: "win32" }),
        null,
      );
    });
  });

  it("prints a command only for a path no shell needs quoted", () => {
    const shadow = {
      runningDir: "/opt/old",
      runningVersion: "0.12.0",
      managedDir: "/home/example/.nexus/cli",
      managedVersion: "0.12.3",
      shadowPath: "/usr/local/bin/nexus",
      next: "installed",
    };
    assert.equal(shadowFixCommand(shadow), "rm /usr/local/bin/nexus");
    for (const odd of ["/opt/it's here/nexus", "/opt/a\\b/nexus", "/opt/$(example)/nexus", "/opt/a;b/nexus", ""]) {
      assert.equal(shadowFixCommand({ ...shadow, shadowPath: odd }), "", odd);
    }
    assert.deepEqual(shadowedInstallLines({ ...shadow, shadowPath: "/opt/it's here/nexus" }).slice(1), [
      "  Running:   /opt/it's here/nexus (v0.12.0)",
      "  Installed: /home/example/.nexus/cli (v0.12.3)",
      "Delete the file shown as Running, then open a new terminal.",
    ]);
  });

  it("does not name a launcher whose path has characters that cannot be shown", () => {
    for (const hidden of ["\u200d", "\u001b[31m", "\n"]) {
      const lines = shadowedInstallLines({
        runningDir: `/opt/old${hidden}`,
        runningVersion: "0.12.0",
        managedDir: "/home/example/.nexus/cli",
        managedVersion: "0.12.3",
        shadowPath: `/opt/old${hidden}bin/nexus`,
        next: "installed",
      });
      assert.deepEqual(lines.slice(1), [
        `  Running:   /opt/old${hidden === "\u001b[31m" ? "[31m" : ""} (v0.12.0)`,
        "  Installed: /home/example/.nexus/cli (v0.12.3)",
        "Run `type -a nexus` to see what your shell starts for `nexus`.",
      ]);
    }
  });
});

describe("checkForUpdates with a shadowed install", { skip: process.platform === "win32" }, () => {
  it("explains the shadowing copy instead of prompting to update", async () => {
    await withTempHome("shadow-check-", async (tmp) => {
      const home = realpathSync(tmp);
      // The running copy is this checkout; ~/.nexus/cli is a separate install.
      await writeCopy(path.join(home, ".nexus/cli"), "9.9.9");
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );

      const stderr = await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        input: { isTTY: true },
        output: { isTTY: true },
        stdout: { isTTY: true },
        prompt: async () => assert.fail("must not offer an update that cannot reach this copy"),
        runUpgrade: async () => assert.fail("must not update"),
      }));

      assert.match(stderr, new RegExp(`Nexus update available: v${readLocalVersion().replaceAll(".", "\\.")} → v9\\.9\\.9\n`));
      assert.match(stderr, /This `nexus` runs from a copy that `nexus update` does not update:/);
      assert.match(stderr, /Installed: .*\.nexus\/cli \(v9\.9\.9\)/);
      assert.doesNotMatch(stderr, /Run: nexus update/);
    });
  });

  it("stays quiet when this copy is already current", async () => {
    await withTempHome("shadow-check-current-", async (tmp) => {
      const home = realpathSync(tmp);
      await writeCopy(path.join(home, ".nexus/cli"), "0.0.1");
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "0.0.1" }),
      );
      const stderr = await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        detectShadow: () => assert.fail("must not scan PATH when no update is available"),
      }));
      assert.equal(stderr, "");
    });
  });

  it("keeps the normal prompt when detection finds nothing", async () => {
    await withTempHome("shadow-check-none-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );
      let prompted = false;
      await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        input: { isTTY: true },
        output: { isTTY: true },
        stdout: { isTTY: true },
        detectShadow: () => null,
        prompt: async () => {
          prompted = true;
          return false;
        },
      }));
      assert.equal(prompted, true);
    });
  });

  it("explains the shadowing right after an accepted update makes ~/.nexus/cli newer", async () => {
    await withTempHome("shadow-check-accepted-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );
      let updated = false;
      const stderr = await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        input: { isTTY: true },
        output: { isTTY: true },
        stdout: { isTTY: true },
        // Nothing to report until the update lands in ~/.nexus/cli.
        detectShadow: () => (updated
          ? {
            runningDir: "/opt/old",
            runningVersion: "0.12.0",
            managedDir: path.join(home, ".nexus/cli"),
            managedVersion: "9.9.9",
            shadowPath: "/opt/old-bin/nexus",
            next: "installed",
          }
          : null),
        prompt: async () => true,
        runUpgrade: async () => {
          updated = true;
        },
      }));
      assert.match(stderr, /Remove that copy, then open a new terminal:\n {2}rm \/opt\/old-bin\/nexus\n/);
    });
  });

  it("still offers the update when ~/.nexus/cli trails the release", async () => {
    await withTempHome("shadow-check-trailing-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );
      let prompted = false;
      await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        input: { isTTY: true },
        output: { isTTY: true },
        stdout: { isTTY: true },
        // Newer than this copy, older than the release: the update reaches it.
        detectShadow: () => ({ ...SHADOW, managedVersion: "1.0.0" }),
        prompt: async () => {
          prompted = true;
          return false;
        },
      }));
      assert.equal(prompted, true);
    });
  });

  it("treats a --home that names HOME with a trailing slash as HOME", async () => {
    await withTempHome("shadow-check-slash-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );
      const stderr = await withStderr(() => checkForUpdates("login", `${home}/`, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        detectShadow: () => SHADOW,
      }));
      assert.match(stderr, /This `nexus` runs from a copy that `nexus update` does not update:/);
    });
  });

  it("stays quiet after the update was declined, like the tip", async () => {
    await withTempHome("shadow-check-snooze-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      const now = Date.now();
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({
          checkedAt: now,
          latestVersion: "9.9.9",
          promptSnoozedUntil: now + 60_000,
          promptSnoozedVersion: "9.9.9",
        }),
      );
      const stderr = await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: home, PATH: "" },
        cwd: home,
        now,
        detectShadow: () => SHADOW,
      }));
      assert.equal(stderr, "");
    });
  });

  it("does not look for a shadowing copy under a --home override", async () => {
    await withTempHome("shadow-check-home-", async (tmp) => {
      const home = realpathSync(tmp);
      await mkdir(path.join(home, ".nexus/cli/.git"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus/update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "9.9.9" }),
      );
      const stderr = await withStderr(() => checkForUpdates("login", home, {
        environment: { HOME: path.join(home, "elsewhere"), PATH: "" },
        detectShadow: () => assert.fail("the override's install is not what this shell starts"),
      }));
      assert.match(stderr, /Run: nexus update/);
    });
  });
});

describe("nexus update with a shadowed install", () => {
  it("explains the shadowing copy after the update, in the update check's form", async () => {
    const { runGlobalCommand } = await import("../../lib/cli/commands/global.mjs");
    let updated = false;
    const stderr = await withStderr(() => runGlobalCommand({ command: "update", ctx: {} }, {
      runUpgrade: async () => {
        updated = true;
      },
      detectShadow: () => (updated ? SHADOW : assert.fail("checked before the update ran")),
    }));
    assert.equal(stderr, `\n${shadowedInstallLines(SHADOW).join("\n")}\n\n`);
  });

  it("still explains under a --home, since nexus update always updates HOME", async () => {
    const { runGlobalCommand } = await import("../../lib/cli/commands/global.mjs");
    const calls = [];
    const stderr = await withStderr(() => runGlobalCommand({ command: "update", ctx: { home: path.join(path.sep, "elsewhere", "profile") } }, {
      runUpgrade: async () => {},
      detectShadow: (...args) => {
        calls.push(args);
        return SHADOW;
      },
    }));
    assert.equal(stderr, `\n${shadowedInstallLines(SHADOW).join("\n")}\n\n`);
    // Checked against HOME, as the update ran: `--home` is not passed on.
    assert.deepEqual(calls, [[]]);
  });

  it("prints nothing more when this copy is the installed one", async () => {
    const { runGlobalCommand } = await import("../../lib/cli/commands/global.mjs");
    const stderr = await withStderr(() => runGlobalCommand({ command: "update", ctx: {} }, {
      runUpgrade: async () => {},
      detectShadow: () => null,
    }));
    assert.equal(stderr, "");
  });
});
