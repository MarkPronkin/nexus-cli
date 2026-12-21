import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import { installedPiVersion, piProjectTrustIssue } from "../../../lib/harnesses/pi/pi-version.mjs";

const launcher = '#!/bin/sh\nexport PI_SKIP_VERSION_CHECK=1\nexec /usr/lib/pi-coding-agent/pi "$@"\n';

async function withDistroPi(t, callback) {
  const home = await mkdtemp(path.join(os.tmpdir(), "nexus-system-pi-"));
  const root = path.join(home, "system");
  const binDir = path.join(root, "usr", "bin");
  const pkgDir = path.join(root, "usr", "lib", "pi-coding-agent");
  const bin = path.join(binDir, "pi");
  const target = path.join(pkgDir, "pi");
  const metadata = path.join(pkgDir, "package.json");
  const env = { HOME: home, PATH: binDir };
  const options = { env, home, root, cwd: home };
  const unowned = new Set();
  const lstat = fs.lstatSync;
  const mockedStat = t.mock.method(fs, "lstatSync", (file, ...args) => {
    const info = lstat(file, ...args);
    if (typeof file === "string" && (file === root || file.startsWith(root + path.sep))) {
      const uid = Number(unowned.has(file));
      info.uid = typeof info.uid === "bigint" ? BigInt(uid) : uid;
    }
    return info;
  });
  syncBuiltinESMExports();
  try {
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    await mkdir(pkgDir, { recursive: true, mode: 0o755 });
    await writeFile(bin, launcher, { mode: 0o755 });
    await writeFile(target, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
    await writeFile(metadata, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.0", bin: { pi: "dist/bundle/cli.js" } }));
    await Promise.all([root, path.dirname(binDir), binDir, path.dirname(pkgDir), pkgDir, bin, target]
      .map((entry) => chmod(entry, 0o755)));
    await chmod(metadata, 0o644);
    await callback({ options, env, bin, target, metadata, pkgDir, unowned, home });
  } finally {
    mockedStat.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
}

test("reads the packaged Linux layout without executing its launcher or native target", { skip: process.platform !== "linux" }, async (t) => {
  await withDistroPi(t, async ({ options, env, pkgDir }) => {
    const mocked = ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"].map((name) =>
      t.mock.method(childProcess, name, () => { throw new Error("Pi must not run during install detection"); }));
    syncBuiltinESMExports();
    try {
      assert.equal(installedPiVersion(options), "1.9.0");
      assert.equal(piPackageDir(env, options), pkgDir);
      assert.equal(piProjectTrustIssue(options), "");
      assert.match(piProjectTrustIssue({ ...options, settings: { defaultProjectTrust: "always" } }), /defaultProjectTrust.*"always"/s);
      assert.ok(mocked.every((method) => method.mock.callCount() === 0));
    } finally {
      mocked.forEach((method) => method.mock.restore());
      syncBuiltinESMExports();
    }
  });
});

test("refuses an earlier lookalike launcher even if it points to the system launcher", { skip: process.platform !== "linux" }, async (t) => {
  await withDistroPi(t, async ({ options, env, home, bin }) => {
    const shadow = path.join(home, "shadow");
    const earlier = path.join(shadow, "pi");
    await mkdir(shadow);
    await writeFile(earlier, launcher, { mode: 0o755 });
    const shadowed = { ...options, env: { ...env, PATH: [shadow, env.PATH].join(path.delimiter) } };
    assert.equal(installedPiVersion(shadowed), "");
    await rm(earlier);
    await symlink(bin, earlier);
    assert.equal(installedPiVersion(shadowed), "");
  });
});

test("accepts the root-owned /bin directory alias for the packaged Linux launcher", { skip: process.platform !== "linux" }, async (t) => {
  await withDistroPi(t, async ({ options, env, unowned }) => {
    const alias = path.join(options.root, "bin");
    await symlink("usr/bin", alias);
    const aliased = { ...options, env: { ...env, PATH: alias } };
    assert.equal(installedPiVersion(aliased), "1.9.0");
    unowned.add(alias);
    assert.equal(installedPiVersion(aliased), "");
    unowned.delete(alias);
    await rm(alias);
    await symlink("usr/lib/pi-coding-agent", alias);
    assert.equal(installedPiVersion(aliased), "");
  });
});

test("refuses changes to system Pi ownership, permissions, launcher, native target or metadata", { skip: process.platform !== "linux" }, async (t) => {
  await withDistroPi(t, async ({ options, unowned, bin, target, metadata, pkgDir }) => {
    const version = () => installedPiVersion(options);
    const usr = path.join(options.root, "usr");
    for (const file of [options.root, usr, path.dirname(bin), bin, path.dirname(pkgDir), pkgDir, target, metadata]) {
      unowned.add(file);
      assert.equal(version(), "", file);
      unowned.delete(file);
    }
    await chmod(pkgDir, 0o775);
    assert.equal(version(), "");
    await chmod(pkgDir, 0o755);
    await writeFile(bin, launcher.replace("/usr/lib/", "/opt/"));
    assert.equal(version(), "");
    await writeFile(bin, launcher);
    await rename(target, target + ".real");
    await symlink(target + ".real", target);
    assert.equal(version(), "");
    await rm(target);
    await rename(target + ".real", target);
    await writeFile(target, "#!/bin/sh\n");
    assert.equal(version(), "");
    await writeFile(target, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    await writeFile(metadata, JSON.stringify({ name: "other-package", version: "1.9.0" }));
    assert.equal(version(), "");
  });
});
