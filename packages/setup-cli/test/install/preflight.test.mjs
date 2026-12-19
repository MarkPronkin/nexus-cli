import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CAN_SYMLINK, GIT_BASH_SKIP, IS_WINDOWS, gitBashDir } from "../platform.mjs";

const BASH = IS_WINDOWS ? path.join(gitBashDir(), "bash.exe") : "/bin/bash";
/** `bash` looked up on PATH off Windows, as these specs always did. */
const PATH_BASH = IS_WINDOWS ? BASH : "bash";

/** A PATH for spawned bash: `dirs`, then the system tools. */
function bashPath(...dirs) {
  return IS_WINDOWS ? [...dirs, gitBashDir()].join(";") : [...dirs, "/usr/bin", "/bin"].join(":");
}

/**
 * A path as bash sees it (`C:\x` → `/c/x`); no-op on POSIX. The MSYS runtime
 * converts only a fixed set of variables (PATH, HOME, TMP, TEMP, TMPDIR) to
 * POSIX form when bash starts, so a Windows-form HOME is fine as is; any other
 * variable a script hands to MSYS tools (the mock's FETCH_LOG, FIXTURE_STAGE,
 * FIXTURE_ARCHIVE) arrives verbatim and needs this.
 */
function bashFile(p) {
  return IS_WINDOWS ? p.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/") : p;
}

// Git for Windows' system config sets core.autocrlf=true, which would check
// the fixture repos out with CRLF; pin LF for every git these specs run.
const GIT_LF_ENV = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" };

/** `process.env` plus `overrides`, dropping Windows' case-variant `Path` so PATH overrides win. */
function childEnv(overrides) {
  const env = { ...process.env };
  if ("PATH" in overrides) {
    for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") delete env[name];
  }
  return { ...env, ...overrides };
}

/** `value` as one single-quoted bash word, whatever it contains. */
function bashQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The env for a bash that inherits this process's environment. On Windows,
 * Git Bash's tool directory goes first on PATH: launched from PowerShell or
 * cmd with only `<Git>\cmd` on PATH, bash would find no gzip, grep, or cat.
 * `overrides` win, so a spec can still pin PATH.
 */
function bashEnv(overrides = {}) {
  const inherited = process.env.PATH ?? process.env.Path ?? "";
  return childEnv(IS_WINDOWS ? { PATH: [gitBashDir(), inherited].filter(Boolean).join(";"), ...overrides } : overrides);
}

/**
 * Expose `resolved` (a bash `command -v` result) as `link`. On Windows that
 * result is an MSYS path (`/usr/bin/gzip`) that only bash can follow, and
 * symlinks need a privilege, so Windows always gets an exec wrapper.
 */
async function linkCommand(resolved, link) {
  if (CAN_SYMLINK && !IS_WINDOWS) {
    await symlink(resolved, link);
    return;
  }
  await writeFile(link, `#!/bin/bash\nexec ${bashQuote(resolved)} "$@"\n`);
  await chmod(link, 0o755);
}

/** GNU tar reads `C:` in `-f C:\...` as a remote host, so archive from `cwd` with relative names. */
function tarCreate(archive, dir, entry) {
  return spawnSync("tar", ["-czf", path.basename(archive), "-C", path.relative(path.dirname(archive), dir), entry], {
    cwd: path.dirname(archive),
    encoding: "utf8",
  });
}

describe("installer commit pin", { skip: GIT_BASH_SKIP }, () => {
  for (const downloader of ["curl", "wget"]) {
    for (const scenario of ["pinned", "malformed", "newline", "failed", "norelease", "override"]) {
      it(`${downloader}: ${scenario}`, async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "installer-pin-"));
        const sha = "a".repeat(40);
        try {
          const bin = path.join(root, "bin");
          const source = path.join(root, "source");
          const staging = path.join(root, "staging");
          await mkdir(bin);
          await mkdir(path.join(source, "example"), { recursive: true });
          await mkdir(staging);
          await writeFile(path.join(source, "example", "fixture"), "downloaded");
          const archive = path.join(root, "archive.tar.gz");
          const tar = tarCreate(archive, source, "example");
          assert.equal(tar.status, 0, tar.stderr);
          for (const command of ["tar", "gzip", "dirname", "grep", "cat"]) {
            const resolved = spawnSync(BASH, ["-c", `command -v ${command}`], { encoding: "utf8", env: bashEnv() }).stdout.trim();
            await linkCommand(resolved, path.join(bin, command));
          }
          const mock = path.join(bin, downloader);
          await writeFile(mock, `#!/bin/bash
printf '%s\\n' "$*" >> "$FETCH_LOG"
url="\${!#}"
if [[ "$url" == */releases/latest ]]; then
  location="https://github.com/fw-ai-external/nexus-cli/releases/tag/v1.2.3"
  [[ "$RESOLVE_MODE" != norelease ]] || location="https://github.com/fw-ai-external/nexus-cli/releases"
  if [[ "${downloader}" == curl ]]; then printf '%s' "$location"; else printf '  Location: %s\r\n' "$location" >&2; exit 8; fi
elif [[ "$url" == */commits/v1.2.3 ]]; then
  [[ "$RESOLVE_MODE" != failed ]] || exit 7
  if [[ "$RESOLVE_MODE" == malformed ]]; then printf invalid; else printf '%s' "$FIXTURE_SHA"; fi
else
  cat "$FIXTURE_ARCHIVE"
fi
`);
          await chmod(mock, 0o755);
          const runner = path.join(root, "runner.sh");
          const script = await readFile(INSTALL_PATH, "utf8");
          await writeFile(runner, script.replace(/\nmain "\$@"\s*$/, '\ndownload_cli_tarball "$FIXTURE_STAGE"\n'));
          const env = childEnv({
            HOME: bashFile(root), PATH: bin, FETCH_LOG: bashFile(path.join(root, "requests")),
            FIXTURE_SHA: scenario === "newline" ? `${sha}\n` : sha, FIXTURE_STAGE: bashFile(staging), FIXTURE_ARCHIVE: bashFile(archive), RESOLVE_MODE: scenario,
          });
          for (const name of Object.keys(env)) {
            if (name === "NEXUS_TARBALL_URL" || name === "FIRECONNECT_TARBALL_URL") delete env[name];
          }
          if (scenario === "override") env.NEXUS_TARBALL_URL = "http://127.0.0.1:12345/example.tar.gz";
          const result = spawnSync(BASH, [runner], { env, encoding: "utf8", timeout: 5000 });
          const requests = await readFile(path.join(root, "requests"), "utf8");
          assert.equal(result.status, ["malformed", "newline", "failed", "norelease"].includes(scenario) ? 1 : 0, result.stderr);
          if (scenario === "pinned") {
            assert.match(requests, /\/releases\/latest/);
            assert.match(requests, /Accept: application\/vnd.github.sha .*\/commits\/v1\.2\.3/);
            assert.match(requests, new RegExp(`/tarball/${sha}`));
            assert.equal(requests.trim().split("\n").length, 3);
          } else if (scenario === "override") {
            assert.doesNotMatch(requests, /releases\/latest|commits\//);
            assert.match(requests, /127\.0\.0\.1:12345\/example.tar.gz/);
          } else {
            assert.doesNotMatch(requests, /\/tarball\//);
          }
          assert.equal(existsSync(path.join(staging, "fixture")), scenario === "pinned" || scenario === "override");
        } finally { await rm(root, { recursive: true, force: true }); }
      });
    }
  }
});

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const INSTALL_PATH = path.join(REPO_ROOT, "install.sh");
const PROMPT = `Claude Code is currently connected through FireConnect.

FireConnect must temporarily restore your original Claude settings before upgrading.

Continue? [Y/n]`;
const BASE_PATH = bashPath(path.dirname(process.execPath));
const HAS_UTIL_LINUX_SCRIPT = spawnSync("script", ["--version"], {
  encoding: "utf8",
}).status === 0;

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function createRunner(root) {
  const installSource = await readFile(INSTALL_PATH, "utf8");
  const runner = path.join(root, "preflight-runner.sh");
  await writeFile(
    runner,
    installSource.replace(
      /\nmain "\$@"\s*$/,
      "\npreflight_existing_install\nprint_claude_restore_summary\nprintf 'restored=%s\\n' \"${CLAUDE_SETTINGS_RESTORED}\"\n",
    ),
  );
  return runner;
}

async function createFakeCli(home) {
  const launcher = path.join(home, ".local/bin/fireconnect");
  await mkdir(path.dirname(launcher), { recursive: true, mode: 0o700 });
  await writeFile(
    launcher,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "\${NEXUS_FAKE_LOG}"
if [[ "\${NEXUS_FAKE_MODE:-success}" == "fail" ]]; then
  exit 9
fi
if [[ "\${NEXUS_FAKE_MODE:-success}" == "noop" ]]; then
  exit 0
fi
if [[ -n "\${NEXUS_AFTER_CONFIG:-}" ]]; then
  cp "\${NEXUS_AFTER_CONFIG}" "\${HOME}/.nexus/config.json"
fi
if [[ -n "\${NEXUS_AFTER_SETTINGS:-}" ]]; then
  mkdir -p "\${HOME}/.claude"
  cp "\${NEXUS_AFTER_SETTINGS}" "\${HOME}/.claude/settings.json"
else
  rm -f "\${HOME}/.claude/settings.json"
fi
rm -f "\${HOME}/.nexus/claude/provider-backup.json"
rm -f "\${HOME}/.nexus/claude/provider-state.json"
`,
  );
  await chmod(launcher, 0o755);
}

async function withFixture(name, callback, { installed = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `fc-install-${name}-`));
  const home = path.join(root, "home");
  const logPath = path.join(root, "fake-cli.log");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const runner = await createRunner(root);
  if (installed) {
    await createFakeCli(home);
  }
  try {
    await callback({ root, home, logPath, runner });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function runPreflight({ home, logPath, runner }, env = {}) {
  return spawnSync(PATH_BASH, [runner], {
    encoding: "utf8",
    env: childEnv({
      HOME: home,
      PATH: BASE_PATH,
      SHELL: "/bin/bash",
      NEXUS_FAKE_LOG: logPath,
      ...env,
    }),
  });
}

function runPreflightInPty({ home, logPath, runner }, input, env = {}) {
  return spawnSync(
    "script",
    ["-qfec", 'bash "$NEXUS_TEST_RUNNER"', "/dev/null"],
    {
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        HOME: home,
        PATH: BASE_PATH,
        SHELL: "/bin/bash",
        NEXUS_FAKE_LOG: logPath,
        NEXUS_TEST_RUNNER: runner,
        ...env,
      },
    },
  );
}

async function readIfExists(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

describe("install.sh Claude upgrade preflight", { skip: GIT_BASH_SKIP }, () => {
  it("skips Claude-off when the installed FireConnect is 0.9.0+", async () => {
    await withFixture("skip-modern", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(
        path.join(fixture.home, ".nexus/cli/packages/setup-cli/package.json"),
        { name: "fireconnect", version: "0.9.0" },
      );

      const result = runPreflight(fixture, {
        // Would force off if detection ran — assert it never reaches the CLI.
        NEXUS_AUTO_OFF_CLAUDE: "1",
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readIfExists(fixture.logPath), "");
      assert.match(result.stdout, /restored=0/);
    });
  });

  it("still restores Claude when upgrading from FireConnect before 0.9.0", async () => {
    await withFixture("legacy-version", async (fixture) => {
      const configPath = path.join(fixture.home, ".nexus/config.json");
      const afterConfig = path.join(fixture.root, "config-after.json");
      await writeJson(configPath, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(afterConfig, {
        harnesses: { claude: { enabled: false, provider: "fireworks" } },
      });
      await writeJson(
        path.join(fixture.home, ".nexus/cli/packages/setup-cli/package.json"),
        { name: "fireconnect", version: "0.8.9" },
      );

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_AFTER_CONFIG: afterConfig,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
      assert.match(result.stdout, /restored=1/);
    });
  });

  it("uses the top-level off for releases before 0.4.0, which have no `claude off`", async () => {
    await withFixture("pre-harness-cli", async (fixture) => {
      const afterConfig = path.join(fixture.root, "config-after.json");
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(afterConfig, {
        harnesses: { claude: { enabled: false, provider: "fireworks" } },
      });
      // v0.3.0 and the initial release both shipped with package version 0.2.0.
      await writeJson(
        path.join(fixture.home, ".nexus/cli/packages/setup-cli/package.json"),
        { name: "fireconnect", version: "0.2.0" },
      );

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_AFTER_CONFIG: afterConfig,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(fixture.logPath, "utf8"), "off\n");
      assert.match(result.stdout, /restored=1/);
    });
  });

  it("uses the existing CLI to disable a globally enabled Claude harness", async () => {
    await withFixture("global", async (fixture) => {
      const configPath = path.join(fixture.home, ".nexus/config.json");
      const afterConfig = path.join(fixture.root, "config-after.json");
      await writeJson(configPath, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(afterConfig, {
        harnesses: { claude: { enabled: false, provider: "fireworks" } },
      });

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_AFTER_CONFIG: afterConfig,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
      assert.match(result.stdout, /restored=1/);
      assert.match(
        result.stdout,
        /Your original Claude Code settings were restored before the upgrade\./,
      );
      assert.match(
        result.stdout,
        /Reconnect Claude Code through Nexus CLI: nexus claude/,
      );
    });
  });

  it("detects managed Fireworks settings when global state is missing", async () => {
    await withFixture("settings", async (fixture) => {
      const settingsPath = path.join(fixture.home, ".claude/settings.json");
      const afterSettings = path.join(fixture.root, "settings-after.json");
      await writeJson(settingsPath, {
        env: {
          ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference",
          ANTHROPIC_CUSTOM_HEADERS: "X-Title: Claude Code",
        },
      });
      await writeJson(afterSettings, { theme: "dark" });

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_AFTER_SETTINGS: afterSettings,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
        theme: "dark",
      });
    });
  });

  it("detects backup-less short-slug settings without telemetry", async () => {
    await withFixture("short-slug-settings", async (fixture) => {
      const settingsPath = path.join(fixture.home, ".claude/settings.json");
      const afterSettings = path.join(fixture.root, "settings-after.json");
      await writeJson(settingsPath, {
        env: {
          ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference",
          ANTHROPIC_MODEL: "glm-fast-latest[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "kimi-fast-latest",
          ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_test_key",
        },
      });
      await writeJson(afterSettings, { theme: "dark" });

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_AFTER_SETTINGS: afterSettings,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
        theme: "dark",
      });
      assert.match(result.stdout, /restored=1/);
    });
  });

  it("does not claim an unmanaged Fireworks hostname", async () => {
    await withFixture("unmanaged", async (fixture) => {
      await writeJson(path.join(fixture.home, ".claude/settings.json"), {
        env: {
          ANTHROPIC_BASE_URL: "https://custom.fireworks.ai/inference",
          ANTHROPIC_MODEL: "glm-fast-latest",
        },
      });

      const result = runPreflight(fixture);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readIfExists(fixture.logPath), "");
      assert.match(result.stdout, /restored=0/);
      assert.doesNotMatch(result.stdout, /Reconnect Claude Code/);
    });
  });

  it("stops without a controlling terminal and leaves Claude untouched", async () => {
    await withFixture("no-tty", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true } },
      });

      const result = runPreflight(fixture);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /no interactive terminal is available/);
      assert.match(result.stderr, /NEXUS_AUTO_OFF_CLAUDE=1/);
      assert.equal(await readIfExists(fixture.logPath), "");
    });
  });

  it(
    "prints the approved prompt through a TTY and stops when declined",
    { skip: !HAS_UTIL_LINUX_SCRIPT },
    async () => {
      await withFixture("decline", async (fixture) => {
        await writeJson(path.join(fixture.home, ".nexus/config.json"), {
          harnesses: { claude: { enabled: true } },
        });

        const result = runPreflightInPty(fixture, "n\n");
        const transcript = result.stdout.replaceAll("\r", "");

        assert.notEqual(result.status, 0);
        assert.match(transcript, new RegExp(PROMPT.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.match(transcript, /Installation cancelled/);
        assert.equal(await readIfExists(fixture.logPath), "");
      });
    },
  );

  it(
    "accepts the prompt default and runs the existing CLI",
    { skip: !HAS_UTIL_LINUX_SCRIPT },
    async () => {
      await withFixture("accept", async (fixture) => {
        const configPath = path.join(fixture.home, ".nexus/config.json");
        const afterConfig = path.join(fixture.root, "config-after.json");
        await writeJson(configPath, {
          harnesses: { claude: { enabled: true } },
        });
        await writeJson(afterConfig, {
          harnesses: { claude: { enabled: false } },
        });

        const result = runPreflightInPty(fixture, "\n", {
          NEXUS_AFTER_CONFIG: afterConfig,
        });

        assert.equal(result.status, 0, result.stderr);
        assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
      });
    },
  );

  it("fails closed when the existing CLI leaves Claude managed", async () => {
    await withFixture("noop", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true } },
      });

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_FAKE_MODE: "noop",
      });

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Claude Code is still managed/);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
    });
  });

  it("fails closed when the existing CLI cannot disable Claude", async () => {
    await withFixture("failure", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true } },
      });

      const result = runPreflight(fixture, {
        NEXUS_AUTO_OFF_CLAUDE: "1",
        NEXUS_FAKE_MODE: "fail",
      });

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /could not restore Claude Code settings/);
      assert.equal(await readFile(fixture.logPath, "utf8"), "claude off\n");
    });
  });

  it("leaves first-time installs unaffected", async () => {
    await withFixture("first", async (fixture) => {
      const result = runPreflight(fixture);

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /restored=0/);
      assert.doesNotMatch(result.stdout, /Claude Code is currently connected/);
    }, { installed: false });
  });

  it("runs the preflight before source setup", async () => {
    const installSource = await readFile(INSTALL_PATH, "utf8");
    assert.match(
      installSource,
      /ensure_node_runtime\n  check_names_are_ours\n  migrate_legacy_data_dir\n  preflight_existing_install\n  ensure_durable_source/,
    );
  });

  it("secure_nexus_dir fails closed when node is missing from PATH", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-secure-nonode-"));
    try {
      const home = path.join(root, "home");
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      const stubBin = path.join(root, "stub-bin");
      await mkdir(stubBin);
      for (const command of ["bash", "dirname", "mkdir"]) {
        const resolved = spawnSync(PATH_BASH, ["-c", `command -v ${command}`], { encoding: "utf8", env: bashEnv() }).stdout.trim();
        await linkCommand(resolved, path.join(stubBin, command));
      }
      const installSource = await readFile(INSTALL_PATH, "utf8");
      const runner = path.join(root, "secure-only.sh");
      await writeFile(
        runner,
        installSource.replace(/\nmain "\$@"\s*$/, '\nsecure_nexus_dir "${HOME}/.nexus" 0\n'),
      );
      const result = spawnSync(PATH_BASH, [runner], {
        encoding: "utf8",
        env: childEnv({ HOME: home, PATH: stubBin }),
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /node is required to verify directory ownership and permissions/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to execute a group-writable or symlinked existing CLI during preflight", { skip: IS_WINDOWS }, async () => {
    await withFixture("unsafe-cli", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(
        path.join(fixture.home, ".nexus/cli/packages/setup-cli/package.json"),
        { name: "fireconnect", version: "0.8.9" },
      );

      // Group-writable ~/.nexus/cli fails closed before executing launcher.
      await chmod(path.join(fixture.home, ".nexus/cli"), 0o775);
      const resultDir = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultDir.status, 0);
      assert.match(resultDir.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Restoring dir mode and making launcher group-writable also fails closed.
      await chmod(path.join(fixture.home, ".nexus/cli"), 0o700);
      await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o775);
      const resultLauncher = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultLauncher.status, 0);
      assert.match(resultLauncher.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Group-writable ancestor directory of the launcher fails closed.
      await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o755);
      await chmod(path.join(fixture.home, ".local/bin"), 0o775);
      const resultParentDir = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultParentDir.status, 0);
      assert.match(resultParentDir.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Symlinked launcher fails closed.
      await chmod(path.join(fixture.home, ".local/bin"), 0o755);
      const decoyLauncher = path.join(fixture.root, "decoy-launcher");
      await writeFile(decoyLauncher, "#!/bin/bash\necho pwned\n");
      await chmod(decoyLauncher, 0o755);
      await rm(path.join(fixture.home, ".local/bin/fireconnect"));
      await symlink(decoyLauncher, path.join(fixture.home, ".local/bin/fireconnect"));
      const resultSymlinkLauncher = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultSymlinkLauncher.status, 0);
      assert.match(resultSymlinkLauncher.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Symlinked ~/.nexus/cli fails closed.
      await rm(path.join(fixture.home, ".local/bin/fireconnect"));
      await writeFile(path.join(fixture.home, ".local/bin/fireconnect"), "#!/bin/bash\nexit 0\n");
      await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o755);
      const decoyCli = path.join(fixture.root, "decoy-cli");
      await mkdir(decoyCli, { recursive: true });
      await rm(path.join(fixture.home, ".nexus/cli"), { recursive: true, force: true });
      await symlink(decoyCli, path.join(fixture.home, ".nexus/cli"), "dir");
      const resultSymlinkCli = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultSymlinkCli.status, 0);
      assert.match(resultSymlinkCli.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Launcher pointing to a group-writable script outside ~/.nexus/cli fails closed.
      await rm(path.join(fixture.home, ".nexus/cli"));
      const customTargetDir = path.join(fixture.home, "custom-cli");
      const customTarget = path.join(customTargetDir, "fireconnect.mjs");
      await mkdir(customTargetDir, { recursive: true, mode: 0o700 });
      await writeFile(customTarget, "process.exit(0);\n");
      await chmod(customTarget, 0o664);
      await writeFile(
        path.join(fixture.home, ".local/bin/fireconnect"),
        `#!/bin/bash\nexec "$NODE_BIN" \${node_flags} "${customTarget}" "$@"\n`,
      );
      await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o755);
      const resultTarget = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultTarget.status, 0);
      assert.match(resultTarget.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);

      // Migrated pre-0.9.0 launcher pointing through ~/.fireconnect -> .nexus succeeds.
      const binDir = path.join(fixture.home, ".nexus/cli/packages/setup-cli/bin");
      const entryScript = path.join(binDir, "fireconnect.mjs");
      await mkdir(binDir, { recursive: true, mode: 0o700 });
      await writeFile(
        entryScript,
        `import { appendFileSync, rmSync } from "node:fs";
import path from "node:path";
const home = process.env.HOME;
appendFileSync(${JSON.stringify(fixture.logPath)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
rmSync(path.join(home, ".nexus/config.json"), { force: true });
rmSync(path.join(home, ".nexus/claude/provider-state.json"), { force: true });
rmSync(path.join(home, ".nexus/claude/provider-backup.json"), { force: true });
`,
      );
      await chmod(entryScript, 0o644);
      await symlink(".nexus", path.join(fixture.home, ".fireconnect"), "dir");
      const migratedTarget = path.join(fixture.home, ".fireconnect/cli/packages/setup-cli/bin/fireconnect.mjs").replaceAll("\\", "/");
      const nodeBinPosix = process.execPath.replaceAll("\\", "/");
      await writeFile(
        path.join(fixture.home, ".local/bin/fireconnect"),
        `#!/bin/bash\nNODE_BIN="${nodeBinPosix}"\nnode_flags=""\nexec "$NODE_BIN" \${node_flags} "${migratedTarget}" "$@"\n`,
      );
      await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o755);
      const resultMigrated = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.equal(resultMigrated.status, 0, resultMigrated.stderr);
      assert.equal(existsSync(fixture.logPath), true);

      // Malicious ~/.fireconnect -> <outside> symlink fails closed even with a valid launcher.
      await rm(fixture.logPath);
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      const outsideRoot = path.join(fixture.root, "outside-fireconnect");
      await mkdir(path.join(outsideRoot, "cli/packages/setup-cli/bin"), { recursive: true });
      await writeFile(path.join(outsideRoot, "cli/packages/setup-cli/bin/fireconnect.mjs"), "process.exit(0);\n");
      await rm(path.join(fixture.home, ".fireconnect"));
      await symlink(outsideRoot, path.join(fixture.home, ".fireconnect"), "dir");
      const resultMaliciousLegacy = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultMaliciousLegacy.status, 0);
      assert.match(resultMaliciousLegacy.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);
    });
  });

  it("allows migrated ~/.fireconnect -> .nexus preflight launcher (including Windows MSYS paths) and rejects outside links", async () => {
    await withFixture("migrated-launcher", async (fixture) => {
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      await writeJson(
        path.join(fixture.home, ".nexus/cli/packages/setup-cli/package.json"),
        { name: "fireconnect", version: "0.8.9" },
      );

      const binDir = path.join(fixture.home, ".nexus/cli/packages/setup-cli/bin");
      const entryScript = path.join(binDir, "fireconnect.mjs");
      await mkdir(binDir, { recursive: true, mode: 0o700 });
      await writeFile(
        entryScript,
        `import { appendFileSync, rmSync } from "node:fs";
import path from "node:path";
const home = process.env.HOME;
appendFileSync(${JSON.stringify(fixture.logPath)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
rmSync(path.join(home, ".nexus/config.json"), { force: true });
rmSync(path.join(home, ".nexus/claude/provider-state.json"), { force: true });
rmSync(path.join(home, ".nexus/claude/provider-backup.json"), { force: true });
`,
        { mode: 0o600 },
      );

      const linkType = IS_WINDOWS ? "junction" : "dir";
      const linkTarget = IS_WINDOWS ? path.join(fixture.home, ".nexus") : ".nexus";
      await symlink(linkTarget, path.join(fixture.home, ".fireconnect"), linkType);

      const rawTarget = path.join(fixture.home, ".fireconnect/cli/packages/setup-cli/bin/fireconnect.mjs");
      const launcherTarget = IS_WINDOWS
        ? rawTarget.replace(/^([a-z]):[\\/]/i, (_, d) => `/${d.toLowerCase()}/`).replaceAll("\\", "/")
        : rawTarget;
      const nodeBinPosix = process.execPath.replace(/^([a-z]):[\\/]/i, (_, d) => `/${d.toLowerCase()}/`).replaceAll("\\", "/");
      await writeFile(
        path.join(fixture.home, ".local/bin/fireconnect"),
        `#!/bin/bash\nNODE_BIN="${nodeBinPosix}"\nnode_flags=""\nexec "$NODE_BIN" \${node_flags} "${launcherTarget}" "$@"\n`,
      );
      if (!IS_WINDOWS) {
        await chmod(path.join(fixture.home, ".local/bin/fireconnect"), 0o755);
      }

      const resultMigrated = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.equal(resultMigrated.status, 0, resultMigrated.stderr);
      assert.equal(existsSync(fixture.logPath), true);

      await rm(fixture.logPath);
      await writeJson(path.join(fixture.home, ".nexus/config.json"), {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });
      const outsideRoot = path.join(fixture.root, "outside-fireconnect");
      await mkdir(path.join(outsideRoot, "cli/packages/setup-cli/bin"), { recursive: true });
      await writeFile(path.join(outsideRoot, "cli/packages/setup-cli/bin/fireconnect.mjs"), "process.exit(0);\n");
      await rm(path.join(fixture.home, ".fireconnect"), { recursive: true, force: true });
      await symlink(outsideRoot, path.join(fixture.home, ".fireconnect"), linkType);

      const resultMalicious = runPreflight(fixture, { NEXUS_AUTO_OFF_CLAUDE: "1" });
      assert.notEqual(resultMalicious.status, 0);
      assert.match(resultMalicious.stderr, /failed ownership, symlink, or permission checks/);
      assert.equal(existsSync(fixture.logPath), false);
    });
  });
});

describe("install.sh finish screen", { skip: GIT_BASH_SKIP }, () => {
  it("shows the banner once and prints quick help at the end", async () => {
    const installSource = await readFile(INSTALL_PATH, "utf8");
    assert.equal((installSource.match(/node "\$\{banner_script\}"/g) ?? []).length, 1);
    assert.match(installSource, /node "\$\{banner_script\}" --context install\n/);
    assert.match(installSource, /node "\$\{CLI\}" help quick/);
    assert.doesNotMatch(installSource, /node "\$\{CLI\}" help\n/);
    assert.doesNotMatch(installSource, /--success-only/);
  });

  it("print_install_notes tolerates an empty INSTALL_NOTES array under set -u", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fireconnect-install-notes-"));
    try {
      const installSource = await readFile(INSTALL_PATH, "utf8");
      const printInstallNotes = installSource.match(
        /^print_install_notes\(\) \{[\s\S]*?^\}/m,
      )?.[0];
      assert.ok(printInstallNotes, "expected print_install_notes in install.sh");
      assert.match(
        printInstallNotes,
        /\(\(\$\{#INSTALL_NOTES\[@\]\}\)\)/,
        "expected empty-array guard for set -u compatibility",
      );

      const runner = path.join(root, "notes-runner.sh");
      await writeFile(
        runner,
        `#!/usr/bin/env bash
set -euo pipefail
INSTALL_NOTES=()
${printInstallNotes}
print_install_notes
echo notes-ok
`,
      );
      await chmod(runner, 0o755);

      const result = spawnSync(PATH_BASH, [runner], { encoding: "utf8", env: bashEnv() });
      assert.equal(
        result.status,
        0,
        result.stderr || result.stdout,
      );
      assert.match(result.stdout, /notes-ok/);
      assert.doesNotMatch(result.stdout, /^Note:/m);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("install.sh download", { skip: GIT_BASH_SKIP }, () => {
  async function runDownload(
    root,
    home,
    source,
    extraEnv = {},
    { ensureDependencies = false, viaNexusSource = false } = {},
  ) {
    const installSource = await readFile(INSTALL_PATH, "utf8");
    const runner = path.join(root, "download-runner.sh");
    const ensureDependenciesCall = ensureDependencies ? "\nensure_dependencies" : "";
    // viaNexusSource keeps install.sh's own NEXUS_SOURCE handling instead of overriding SOURCE.
    const setSource = viaNexusSource ? "" : '\nSOURCE="$NEXUS_TEST_SOURCE"';
    await writeFile(
      runner,
      installSource.replace(
        /\nmain "\$@"\s*$/,
        '\nCLI=""' + setSource + '\nensure_durable_source'
          + ensureDependenciesCall
          + '\necho "cli=${CLI}"\n',
      ),
    );
    const sourceEnv = viaNexusSource ? { NEXUS_SOURCE: source } : { NEXUS_TEST_SOURCE: source };
    return spawnSync(PATH_BASH, [runner], {
      encoding: "utf8",
      env: bashEnv({ HOME: home, ...GIT_LF_ENV, ...sourceEnv, ...extraEnv }),
    });
  }

  async function withInstalledCli(callback) {
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-download-"));
    const home = path.join(root, "home");
    const installed = path.join(home, ".nexus/cli/packages/setup-cli/bin/nexus.mjs");
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(installed, "// installed\n");
    try {
      await callback({ root, home, installed });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("keeps the existing install when the download fails", async () => {
    await withInstalledCli(async ({ root, home, installed }) => {
      const result = await runDownload(root, home, path.join(root, "missing.git"));

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /your existing install was left in place/);
      assert.equal(await readFile(installed, "utf8"), "// installed\n");
      assert.equal(existsSync(path.join(home, ".nexus/cli.download")), false);
    });
  });

  it("swaps in a complete download", async () => {
    await withInstalledCli(async ({ root, home, installed }) => {
      const source = path.join(root, "source");
      await mkdir(path.join(source, "packages/setup-cli/bin"), { recursive: true });
      await writeFile(path.join(source, "packages/setup-cli/bin/nexus.mjs"), "// downloaded\n");
      await writeFile(path.join(source, "packages/setup-cli/package.json"), "{}\n");
      const git = (...args) => spawnSync("git", ["-C", source, ...args], { encoding: "utf8", env: childEnv(GIT_LF_ENV) });
      git("init", "-q");
      git("add", ".");
      git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init");

      const stubBin = path.join(root, "stub-bin");
      const npmLog = path.join(root, "npm-calls.log");
      const npm = path.join(stubBin, "npm");
      await mkdir(stubBin);
      // Git Bash's $PWD reads `/tmp/...`; `pwd -W` gives the Windows path node sees.
      const pwd = IS_WINDOWS ? "$(pwd -W)" : "$PWD";
      await writeFile(npm, `#!/usr/bin/env bash\nprintf '%s\\n' "${pwd}" >> '${npmLog}'\n`);
      await chmod(npm, 0o755);

      const result = await runDownload(
        root,
        home,
        source,
        // On Windows keep Git Bash's tools (rm, mkdir, mv, env) reachable too.
        { PATH: [stubBin, ...(IS_WINDOWS ? [gitBashDir()] : []), process.env.PATH ?? process.env.Path ?? ""].filter(Boolean).join(path.delimiter) },
        { ensureDependencies: true },
      );

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /cli=.*\.nexus\/cli\/packages\/setup-cli\/bin\/nexus\.mjs/);
      assert.equal(await readFile(installed, "utf8"), "// downloaded\n");
      assert.deepEqual(
        (await readFile(npmLog, "utf8")).trim().split("\n").map((dir) => path.resolve(dir)),
        [path.join(home, ".nexus/cli.download/packages/setup-cli")],
        "npm runs exactly once in the staging checkout",
      );
    });
  });

  // Build a GitHub-style tarball (single top-level directory) under `root`.
  async function makeTarball(root, files) {
    const archiveRoot = path.join(root, "archive", "nexus-cli-main");
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(archiveRoot, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const archive = path.join(root, "archive.tar.gz");
    const tar = tarCreate(archive, path.dirname(archiveRoot), path.basename(archiveRoot));
    assert.equal(tar.status, 0, tar.stderr);
    return archive;
  }

  const DEFAULT_SOURCE_URL = "https://github.com/fw-ai-external/nexus-cli.git";

  it("downloads the default source as an HTTPS tarball, ignoring a broken git/SSH setup", async () => {
    // Regression: a global `url.<ssh>.insteadOf` rewrite plus a bad SSH key made
    // `git clone` of the public HTTPS repo fail with "Permission denied
    // (publickey)". The default source must install without git at all.
    await withInstalledCli(async ({ root, home, installed }) => {
      const archive = await makeTarball(root, {
        "packages/setup-cli/bin/nexus.mjs": "// tarball\n",
      });
      // Sabotage git: rewrite every HTTPS GitHub URL to SSH, with no
      // usable key.
      await writeFile(path.join(home, ".gitconfig"), "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n");

      const result = await runDownload(root, home, DEFAULT_SOURCE_URL, {
        NEXUS_TARBALL_URL: pathToFileURL(archive).href,
        GIT_SSH_COMMAND: "/bin/false",
      });

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /cli=.*\.nexus\/cli\/packages\/setup-cli\/bin\/nexus\.mjs/);
      assert.equal(await readFile(installed, "utf8"), "// tarball\n");
      assert.equal(existsSync(path.join(home, ".nexus/cli.download")), false);
    });
  });

  for (const former of ["https://github.com/fw-ai/nexus-cli.git", "https://github.com/fw-ai/nexus-cli", "https://github.com/fw-ai/nexus-cli/"]) {
    it(`treats NEXUS_SOURCE set to the repo's former URL ${former} as the default tarball source`, async () => {
      await withInstalledCli(async ({ root, home, installed }) => {
        const archive = await makeTarball(root, {
          "packages/setup-cli/bin/nexus.mjs": "// former url\n",
        });
        await writeFile(path.join(home, ".gitconfig"), "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n");

        const result = await runDownload(
          root,
          home,
          former,
          { NEXUS_TARBALL_URL: pathToFileURL(archive).href, GIT_SSH_COMMAND: "/bin/false" },
          { viaNexusSource: true },
        );

        assert.equal(result.status, 0, result.stderr);
        assert.equal(await readFile(installed, "utf8"), "// former url\n");
      });
    });
  }

  it("installs the default source on a machine without git", async () => {
    await withInstalledCli(async ({ root, home, installed }) => {
      const archive = await makeTarball(root, {
        "packages/setup-cli/bin/nexus.mjs": "// no-git\n",
      });

      // A PATH with everything the download path needs — except git.
      const stubBin = path.join(root, "stub-bin");
      await mkdir(stubBin);
      // tar spawns gzip (its "grandchild") for -z, so gzip must be here too.
      for (const command of ["bash", "curl", "tar", "gzip", "rm", "mkdir", "dirname", "grep", "mv", "node"]) {
        const resolved = spawnSync(PATH_BASH, ["-c", `command -v ${command}`], { encoding: "utf8", env: bashEnv() }).stdout.trim();
        assert.ok(resolved, `expected ${command} on PATH`);
        await linkCommand(resolved, path.join(stubBin, command));
      }

      const result = await runDownload(root, home, DEFAULT_SOURCE_URL, {
        NEXUS_TARBALL_URL: pathToFileURL(archive).href,
        PATH: stubBin,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(installed, "utf8"), "// no-git\n");
    });
  });

  it("still clones non-default sources with git", async () => {
    await withInstalledCli(async ({ root, home, installed }) => {
      const source = path.join(root, "source");
      await mkdir(path.join(source, "packages/setup-cli/bin"), { recursive: true });
      await writeFile(path.join(source, "packages/setup-cli/bin/nexus.mjs"), "// cloned\n");
      const git = (...args) => spawnSync("git", ["-C", source, ...args], { encoding: "utf8", env: childEnv(GIT_LF_ENV) });
      git("init", "-q");
      git("add", ".");
      git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init");

      const result = await runDownload(root, home, source);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(installed, "utf8"), "// cloned\n");
    });
  });
});

describe("install.sh names that belong to another program", { skip: GIT_BASH_SKIP }, () => {
  async function runCheck(home) {
    const source = await readFile(INSTALL_PATH, "utf8");
    const fn = (name) => source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, "m"))?.[0];
    const runner = path.join(home, "..", "check-runner.sh");
    await writeFile(runner, [fn("foreign_launcher"), fn("foreign_data_dir"), fn("check_names_are_ours"), "check_names_are_ours"].join("\n"));
    return spawnSync(PATH_BASH, [runner], { encoding: "utf8", env: bashEnv({ HOME: home }) });
  }

  async function withHome(callback) {
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-names-"));
    const home = path.join(root, "home");
    await mkdir(path.join(home, ".local/bin"), { recursive: true });
    try {
      await callback(home);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("stops before changing anything when another program owns ~/.local/bin/nexus", async () => {
    await withHome(async (home) => {
      await writeFile(path.join(home, ".local/bin/nexus"), "#!/bin/sh\nexec other-tool\n");
      const result = await runCheck(home);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /\.local\/bin\/nexus belongs to another program/);
      assert.equal(await readFile(path.join(home, ".local/bin/nexus"), "utf8"), "#!/bin/sh\nexec other-tool\n");
    });
  });

  it("stops when ~/.nexus holds another program's files", async () => {
    await withHome(async (home) => {
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/settings.ini"), "other=1\n");
      const result = await runCheck(home);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /~\/\.nexus belongs to another program/);
    });
  });

  it("stops when a generic Nexus name sits beside another program's files", async () => {
    await withHome(async (home) => {
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/settings.ini"), "other=1\n");
      await writeFile(path.join(home, ".nexus/demo.json"), "{}\n");
      const result = await runCheck(home);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /~\/\.nexus belongs to another program/);
    });
  });

  it("goes ahead over our own launchers and data directory", async () => {
    await withHome(async (home) => {
      const ours = `#!/usr/bin/env bash\nexec node "${home}/.nexus/cli/packages/setup-cli/bin/nexus.mjs" "$@"\n`;
      await writeFile(path.join(home, ".local/bin/nexus"), ours);
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/config.json"), JSON.stringify({ harnesses: {} }));
      const result = await runCheck(home);
      assert.equal(result.status, 0, result.stderr);
    });
  });

  it("goes ahead when only the CLI's caches beat the rename to ~/.nexus", async () => {
    await withHome(async (home) => {
      // The same state as the data-dir test, through the installer this time:
      // the catalog and price caches created ~/.nexus before any rename ran.
      await mkdir(path.join(home, ".nexus"));
      await writeFile(path.join(home, ".nexus/catalog-cache.json"), "{}\n");
      await writeFile(path.join(home, ".nexus/list-price-cache.json"), "{}\n");
      const result = await runCheck(home);
      assert.equal(result.status, 0, result.stderr);
    });
  });

  it("goes ahead when only the status line helper's directory is in ~/.nexus", async () => {
    await withHome(async (home) => {
      await mkdir(path.join(home, ".nexus/statusline-refresh"), { recursive: true });
      const result = await runCheck(home);
      assert.equal(result.status, 0, result.stderr);
    });
  });

  it("goes ahead when only the Claude feedback state directory is in ~/.nexus", async () => {
    await withHome(async (home) => {
      await mkdir(path.join(home, ".fireconnect"));
      await mkdir(path.join(home, ".nexus/claude"), { recursive: true });
      await writeFile(path.join(home, ".nexus/claude/feedback-state.json"), "{\"ratedTimestamps\":[]}\n");
      const result = await runCheck(home);
      assert.equal(result.status, 0, result.stderr);

      // Generic ownership: claude/ alongside an unrecognized file still stays foreign.
      await writeFile(path.join(home, ".nexus/settings.ini"), "other=1\n");
      const mixed = await runCheck(home);
      assert.notEqual(mixed.status, 0);
    });
  });

  it("keeps the installer's owned list in step with the CLI's", async () => {
    const { NEXUS_OWNED_FILENAMES } = await import("../../lib/system/data-dir.mjs");
    const source = await readFile(INSTALL_PATH, "utf8");
    const embedded = source.match(/const OWNED = \[([\s\S]*?)\];/)?.[1];
    assert.ok(embedded, "foreign_data_dir embeds an OWNED list");
    const installerNames = [...embedded.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(installerNames, [...NEXUS_OWNED_FILENAMES]);
    const { NEXUS_STRONG_FILENAMES } = await import("../../lib/system/data-dir.mjs");
    const embeddedStrong = source.match(/const STRONG = \[([\s\S]*?)\];/)?.[1];
    assert.ok(embeddedStrong, "foreign_data_dir embeds a STRONG list");
    const installerStrong = [...embeddedStrong.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(installerStrong, [...NEXUS_STRONG_FILENAMES]);
  });
});

describe("install.sh data directory move", { skip: GIT_BASH_SKIP }, () => {
  async function runMove(home) {
    const source = await readFile(INSTALL_PATH, "utf8");
    const fn = source.match(/^migrate_legacy_data_dir\(\) \{[\s\S]*?^\}$/m)[0];
    const runner = path.join(home, "..", "move-runner.sh");
    await writeFile(runner, ['install_note() { echo "NOTE: $*"; }', fn, "migrate_legacy_data_dir"].join("\n"));
    return spawnSync(PATH_BASH, [runner], { encoding: "utf8", env: bashEnv({ HOME: home }) });
  }

  it("moves ~/.fireconnect to ~/.nexus and leaves a relative link behind", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-move-"));
    const home = path.join(root, "home");
    try {
      await mkdir(path.join(home, ".fireconnect"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      const result = await runMove(home);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /NOTE: Moved ~\/\.fireconnect to ~\/\.nexus\.$/m);
      // Windows leaves a junction, whose target is absolute (see migrate_legacy_data_dir).
      assert.equal(
        await readlink(path.join(home, ".fireconnect")),
        IS_WINDOWS ? path.join(home, ".nexus") : ".nexus",
      );
      assert.equal(await readFile(path.join(home, ".fireconnect/config.json"), "utf8"), "{}\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("install.sh shared finalize", { skip: GIT_BASH_SKIP }, () => {
  for (const terminal of [false, true]) {
    for (const status of [0, 9]) {
      it(`finalizes a piped install with terminal=${terminal}, preserving exit ${status}`, { skip: process.platform === "win32" || (terminal && !HAS_UTIL_LINUX_SCRIPT) }, async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "installer-finalize-"));
        try {
          const source = await readFile(INSTALL_PATH, "utf8");
          const runner = path.join(root, "runner.sh");
          await writeFile(runner, source.replace(/\nmain "\$@"\s*$/, `
node() {
  [[ "$2" == finalize-install ]] || return 20
  if [[ -t 0 ]]; then printf 'finalize-tty=yes\\n'; else printf 'finalize-tty=no\\n'; fi
  return ${status}
}
if finalize_install; then
  printf 'finalize-status=0\\n'
else
  printf 'finalize-status=%s\\n' "$?"
fi
`));
          const env = { ...process.env, HOME: root, NEXUS_TEST_RUNNER: runner };
          const command = 'cat "$NEXUS_TEST_RUNNER" | /bin/bash';
          const result = terminal
            ? spawnSync("script", ["-qfec", command, "/dev/null"], { env, encoding: "utf8", timeout: 10000 })
            : spawnSync("/bin/bash", ["-c", command], { env, detached: true, encoding: "utf8", timeout: 10000 });
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, new RegExp(`finalize-tty=${terminal ? "yes" : "no"}`));
          assert.match(result.stdout, new RegExp(`finalize-status=${status}`));
          assert.doesNotMatch(result.stderr, /\/dev\/tty/);
        } finally { await rm(root, { recursive: true, force: true }); }
      });
    }
  }
  it("invokes fireconnect finalize-install after installing the launcher", async () => {
    const source = await readFile(INSTALL_PATH, "utf8");
    assert.match(source, /node "\$\{CLI\}" finalize-install/);
    assert.match(source, /Finalizing install/);
  });
});
