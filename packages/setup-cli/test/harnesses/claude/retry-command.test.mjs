import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, { chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { FIREWORKS_BASE_URL } from "../../../lib/fireworks/model-id.mjs";
import { pathOverrideFlags } from "../../../lib/harness/context.mjs";
import { isWindowsUncPath } from "../../../lib/io/safe-read.mjs";
import {
  disableFireworksProvider,
  enableFireworksProvider,
  isNexusRoutedClaudeSettings,
  providerBackupPath,
  providerStatePath,
  providerStatusFromEnv,
  removeCustomClaudeCommands,
  removeManagedClaudeCommands,
  resolveDataDir,
  userSettingsPath,
} from "../../../lib/harnesses/claude/core.mjs";
import claudeHarness, {
  claudeRecoveryCommand,
  formatClaudeCommandInstallFailureNote,
} from "../../../lib/harnesses/claude/index.mjs";
import {
  installManagedClaudeCommandWithStatus,
  removeManagedClaudeCommandInDir,
  removeManagedClaudeCommandInDirWithStatus,
} from "../../../lib/harnesses/claude/managed-command.mjs";
import {
  claudeRateCommandPath,
  hasNexusRateHook,
  installClaudeRateCommand,
  RATE_COMMAND_CONTENT,
} from "../../../lib/harnesses/claude/rate-hook.mjs";
import {
  claudeRetryCommandPath,
  installClaudeRetryCommand,
  removeClaudeRetryCommand,
  RETRY_COMMAND_CONTENT,
  RETRY_COMMAND_FILE,
  RETRY_COMMAND_MARKER,
} from "../../../lib/harnesses/claude/retry-command.mjs";
import { migrateClaudeRetryCommandOnUpgrade } from "../../../lib/harnesses/claude/upgrade-migrations.mjs";
import {
  IS_WINDOWS,
  itIfPosix,
  itIfSymlinks,
  runFireconnect,
  seedServerlessCatalogCache,
  withMockVerifyGateway,
  withTempHome,
  withTempHomeEnv,
} from "../../helpers.mjs";

const TEST_KEY = "fw_test_retry_key_0000000000000000";

async function withLocalGatewayEnv(home, fn) {
  seedServerlessCatalogCache(home, []);
  return withMockVerifyGateway(async (gatewayUrl) => {
    const prevGateway = process.env.NEXUS_GATEWAY_URL;
    process.env.NEXUS_GATEWAY_URL = gatewayUrl;
    try {
      return await fn(gatewayUrl);
    } finally {
      if (prevGateway === undefined) {
        delete process.env.NEXUS_GATEWAY_URL;
      } else {
        process.env.NEXUS_GATEWAY_URL = prevGateway;
      }
    }
  });
}

describe("claude /retry slash command", () => {
  it("keeps RETRY_COMMAND_CONTENT neutral with marker inside YAML frontmatter", () => {
    assert.equal(RETRY_COMMAND_FILE, "retry.md");
    assert.equal(RETRY_COMMAND_CONTENT.endsWith("\n"), true);

    const match = RETRY_COMMAND_CONTENT.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    assert.ok(match, "must start with YAML frontmatter");
    const [, frontmatter, body] = match;
    assert.ok(frontmatter.includes(RETRY_COMMAND_MARKER));
    assert.equal(body.includes(RETRY_COMMAND_MARKER), false);
    assert.match(frontmatter, /^description: Redo the last response carefully$/m);
    assert.match(frontmatter, /^argument-hint: \[optional guidance\]$/m);
    assert.equal(
      body,
      "Re-examine my previous request and your last response, fix any mistakes or gaps, and redo the task carefully. $ARGUMENTS\n",
    );

    const visibleText = `${frontmatter.replace(RETRY_COMMAND_MARKER, "")}\n${body}`;
    assert.doesNotMatch(visibleText, /\u2014|<!--|[<>]/);
    assert.doesNotMatch(visibleText, /\b(?:claude|glm|kimi|deepseek|fireworks|nexus|auto)\b/i);

    assert.equal(
      claudeRetryCommandPath("/tmp/project/.claude/settings.json", { home: "/tmp/home", env: {} }),
      path.join(path.resolve("/tmp/project/.claude"), "commands", "retry.md"),
    );
    assert.equal(
      claudeRetryCommandPath("/tmp/project/.claude/settings.json", {
        home: "/tmp/home",
        env: { CLAUDE_CONFIG_DIR: "/tmp/claude-cfg" },
      }),
      path.join(path.resolve("/tmp/project/.claude"), "commands", "retry.md"),
    );
    assert.equal(
      claudeRetryCommandPath("/tmp/home/settings.json", { home: "/tmp/home", env: {} }),
      path.join(path.resolve("/tmp/home"), ".claude", "commands", "retry.md"),
    );
    assert.equal(
      claudeRetryCommandPath("/tmp/home/settings.json", {
        home: "/tmp/home",
        env: { CLAUDE_CONFIG_DIR: "/tmp/claude-cfg" },
      }),
      path.join(path.resolve("/tmp/claude-cfg"), "commands", "retry.md"),
    );
    assert.equal(
      claudeRateCommandPath("/tmp/home/settings.json", { home: "/tmp/home", env: {} }),
      path.join(path.resolve("/tmp/home"), ".claude", "commands", "rate.md"),
    );
    assert.equal(
      claudeRateCommandPath("/tmp/home/settings.json", {
        home: "/tmp/home",
        env: { CLAUDE_CONFIG_DIR: "/tmp/claude-cfg" },
      }),
      path.join(path.resolve("/tmp/claude-cfg"), "commands", "rate.md"),
    );
  });

  it("installs, upgrades, and removes managed commands/retry.md while preserving foreign files", async () => {
    await withTempHome("retry-cmd-file-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const cmdPath = claudeRetryCommandPath(settingsPath);
      const commandsDir = path.dirname(cmdPath);

      assert.equal(await installClaudeRetryCommand(settingsPath), true);
      assert.equal(await readFile(cmdPath, "utf8"), RETRY_COMMAND_CONTENT);
      if (!IS_WINDOWS) {
        assert.equal((await stat(commandsDir)).mode & 0o777, 0o700);
        assert.equal((await stat(cmdPath)).mode & 0o777, 0o600);
      }
      assert.equal(await installClaudeRetryCommand(settingsPath), false);

      // Upgrades an older managed retry.md that carries the Nexus marker.
      await writeFile(
        cmdPath,
        `---\n${RETRY_COMMAND_MARKER}\ndescription: Old\n---\nOld retry prompt\n`,
        { mode: 0o600 },
      );
      assert.equal(await installClaudeRetryCommand(settingsPath), true);
      assert.equal(await readFile(cmdPath, "utf8"), RETRY_COMMAND_CONTENT);

      assert.equal(await removeClaudeRetryCommand(settingsPath), true);
      assert.equal(existsSync(cmdPath), false);
      assert.equal(await removeClaudeRetryCommand(settingsPath), false);

      // Foreign user-authored retry.md is detected and never overwritten or removed.
      await writeFile(cmdPath, "# my custom retry command\n", { mode: 0o600 });
      assert.equal(await installClaudeRetryCommand(settingsPath), false);
      assert.equal(await readFile(cmdPath, "utf8"), "# my custom retry command\n");
      assert.equal(await removeClaudeRetryCommand(settingsPath), false);
      assert.equal(existsSync(cmdPath), true);

      // Oversized (>16 KiB) file is treated as unmanaged even with the marker.
      await writeFile(
        cmdPath,
        `---\n${RETRY_COMMAND_MARKER}\n---\n${"x".repeat(20 * 1024)}\n`,
        { mode: 0o600 },
      );
      assert.equal(await installClaudeRetryCommand(settingsPath), false);
      assert.equal(await removeClaudeRetryCommand(settingsPath), false);
      assert.equal(existsSync(cmdPath), true);

      // Unreadable retry.md throws on install and on remove when requireManagedRead is true.
      if (!IS_WINDOWS && typeof process.getuid === "function" && process.getuid() !== 0) {
        await writeFile(cmdPath, RETRY_COMMAND_CONTENT, { mode: 0o600 });
        await chmod(cmdPath, 0o000);
        try {
          await assert.rejects(() => installClaudeRetryCommand(settingsPath));
          assert.equal(await removeClaudeRetryCommand(settingsPath, { requireManagedRead: false }), false);
          await assert.rejects(() => removeClaudeRetryCommand(settingsPath, { requireManagedRead: true }));
        } finally {
          await chmod(cmdPath, 0o600);
        }
      }
    });
  });

  itIfSymlinks("never reads, writes, or unlinks symlinked retry.md or symlinked commands/", async () => {
    await withTempHome("retry-cmd-symlink-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const cmdPath = claudeRetryCommandPath(settingsPath);
      const outside = path.join(home, "outside.md");
      await writeFile(outside, RETRY_COMMAND_CONTENT, { mode: 0o600 });
      await mkdir(path.dirname(cmdPath), { recursive: true });
      await symlink(outside, cmdPath);

      assert.equal(await installClaudeRetryCommand(settingsPath), false);
      assert.equal(await removeClaudeRetryCommand(settingsPath), false);
      assert.equal(await readFile(outside, "utf8"), RETRY_COMMAND_CONTENT);
    });

    await withTempHome("retry-cmd-dir-symlink-", async (home) => {
      const otherDir = path.join(home, "other-profile", "commands");
      const otherManaged = path.join(otherDir, "retry.md");
      await mkdir(otherDir, { recursive: true });
      await writeFile(otherManaged, RETRY_COMMAND_CONTENT, { mode: 0o600 });

      const projectSettings = path.join(home, "project", ".claude", "settings.json");
      await mkdir(path.dirname(projectSettings), { recursive: true });
      await symlink(otherDir, path.join(path.dirname(projectSettings), "commands"));

      assert.equal(await installClaudeRetryCommand(projectSettings), false);
      assert.equal(await removeClaudeRetryCommand(projectSettings), false);
      assert.equal(existsSync(otherManaged), true);
      assert.equal(await readFile(otherManaged, "utf8"), RETRY_COMMAND_CONTENT);
    });
  });

  itIfPosix("treats a FIFO at commands/retry.md as unmanaged without blocking", async () => {
    await withTempHome("retry-cmd-fifo-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const cmdPath = claudeRetryCommandPath(settingsPath);
      await mkdir(path.dirname(cmdPath), { recursive: true });
      try {
        execFileSync("mkfifo", [cmdPath]);
      } catch {
        return;
      }

      assert.equal(await installClaudeRetryCommand(settingsPath), false);
      assert.equal(await removeClaudeRetryCommand(settingsPath), false);
      assert.equal((await stat(cmdPath)).isFIFO(), true);
    });
  });

  it("wires retry.md across enable, disable (all restore paths), and error propagation", async () => {
    // 1. User-owned rate.md skips the /rate hook while still installing retry.md.
    await withTempHomeEnv("retry-alongside-user-rate-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const ratePath = claudeRateCommandPath(settingsPath, { home });
        const retryPath = claudeRetryCommandPath(settingsPath, { home });
        await mkdir(path.dirname(ratePath), { recursive: true });
        await writeFile(ratePath, "# user rate command\n", { mode: 0o600 });

        const result = await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(result.retryCommandInstallFailed, false);
        assert.equal(hasNexusRateHook(JSON.parse(await readFile(settingsPath, "utf8"))), false);
        assert.equal(await readFile(ratePath, "utf8"), "# user rate command\n");
        assert.equal(await readFile(retryPath, "utf8"), RETRY_COMMAND_CONTENT);

        await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
        assert.equal(existsSync(retryPath), false);
        assert.equal(await readFile(ratePath, "utf8"), "# user rate command\n");
      });
    });

    // 1b. Non-default --base-url override still installs and cleans up retry.md.
    await withTempHomeEnv("retry-custom-baseurl-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const retryPath = claudeRetryCommandPath(settingsPath, { home });

        const result = await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: "https://custom-proxy.example/inference",
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(result.retryCommandInstallFailed, false);
        assert.equal(await readFile(retryPath, "utf8"), RETRY_COMMAND_CONTENT);
        const state = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
        assert.equal(state.retryCommandInstalled, true);

        await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
        assert.equal(existsSync(retryPath), false);
      });
    });

    // 2. Legacy values backup restore removes managed retry.md.
    await withTempHome("retry-legacy-backup-off-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const retryPath = claudeRetryCommandPath(settingsPath, { home });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      }), { mode: 0o600 });
      await writeFile(providerBackupPath(dataDir), JSON.stringify({
        values: {},
        missing: ["ANTHROPIC_BASE_URL"],
      }), { mode: 0o600 });
      await installClaudeRetryCommand(settingsPath, { home });

      await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
      assert.equal(existsSync(retryPath), false);
      assert.equal(providerStatusFromEnv(JSON.parse(await readFile(settingsPath, "utf8")).env ?? {}), "default");
    });

    // 3. Backup-less strip path removes managed retry.md and preserves foreign retry.md.
    await withTempHome("retry-strip-off-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const retryPath = claudeRetryCommandPath(settingsPath, { home });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL,
          ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
        },
      }), { mode: 0o600 });
      await installClaudeRetryCommand(settingsPath, { home });

      await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
      assert.equal(existsSync(retryPath), false);

      // Foreign retry.md survives backup-less strip.
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      }), { mode: 0o600 });
      await mkdir(path.dirname(retryPath), { recursive: true });
      await writeFile(retryPath, "# foreign retry\n", { mode: 0o600 });
      await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
      assert.equal(await readFile(retryPath, "utf8"), "# foreign retry\n");
    });

    // 4. Rejected disconnect (mismatched backup.configPath) keeps retry.md intact.
    await withTempHomeEnv("retry-rejected-off-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const retryPath = claudeRetryCommandPath(settingsPath, { home });
        await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(existsSync(retryPath), true);

        const backup = JSON.parse(await readFile(providerBackupPath(dataDir), "utf8"));
        backup.configPath = path.join(home, "other-settings.json");
        await writeFile(providerBackupPath(dataDir), JSON.stringify(backup), { mode: 0o600 });

        await assert.rejects(() => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }));
        assert.equal(existsSync(retryPath), true);
      });
    });

    // 5. EACCES on managed retry.md keeps settings.json routed until permissions are fixed.
    if (!IS_WINDOWS && typeof process.getuid === "function" && process.getuid() !== 0) {
      await withTempHomeEnv("retry-eacces-file-off-", async (home) => {
        await withLocalGatewayEnv(home, async () => {
          const settingsPath = userSettingsPath(home);
          const dataDir = resolveDataDir({ home });
          const retryPath = claudeRetryCommandPath(settingsPath, { home });
          const originalSettings = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
          await mkdir(path.dirname(settingsPath), { recursive: true });
          await writeFile(settingsPath, originalSettings, { mode: 0o600 });

          await enableFireworksProvider({
            settingsPath,
            dataDir,
            home,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          assert.equal(existsSync(retryPath), true);

          await chmod(retryPath, 0o000);
          try {
            await assert.rejects(
              () => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }),
              new RegExp(`Could not remove .*retry\\.md; fix its permissions and re-run nexus claude off\\.`),
            );
            const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
            assert.equal(providerStatusFromEnv(stillRouted.env ?? {}), "fireworks");
            assert.equal(existsSync(retryPath), true);
          } finally {
            await chmod(retryPath, 0o600);
          }

          await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
          assert.equal(existsSync(retryPath), false);
          assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
        });
      });

      await withTempHomeEnv("retry-eacces-dir-off-", async (home) => {
        await withLocalGatewayEnv(home, async () => {
          const settingsPath = userSettingsPath(home);
          const dataDir = resolveDataDir({ home });
          const retryPath = claudeRetryCommandPath(settingsPath, { home });
          const commandsDir = path.dirname(retryPath);
          const originalSettings = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
          await mkdir(path.dirname(settingsPath), { recursive: true });
          await writeFile(settingsPath, originalSettings, { mode: 0o600 });

          await enableFireworksProvider({
            settingsPath,
            dataDir,
            home,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          assert.equal(existsSync(retryPath), true);

          await chmod(commandsDir, 0o500);
          try {
            await assert.rejects(
              () => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }),
              /fix its permissions and re-run nexus claude off/,
            );
            assert.equal(
              providerStatusFromEnv(JSON.parse(await readFile(settingsPath, "utf8")).env ?? {}),
              "fireworks",
            );
            assert.equal(existsSync(retryPath), true);
          } finally {
            await chmod(commandsDir, 0o700);
          }

          await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
          assert.equal(existsSync(retryPath), false);
          assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
        });
      });
    }
  });

  it("completes CLI on/off, custom --settings-path, best-effort on footnote, and uninstall round-trips", async () => {
    // 1. Project-scoped .claude/settings.json isolation + uninstall cleanup.
    await withTempHome("retry-cli-roundtrip-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const defaultSettings = userSettingsPath(home);
      const defaultRetry = claudeRetryCommandPath(defaultSettings, { home });
      const projectSettings = path.join(home, "work-project", ".claude", "settings.json");
      const projectRetry = claudeRetryCommandPath(projectSettings, { home });
      const projectDataDir = path.join(home, "work-claude-data");

      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(projectSettings), { recursive: true });
      const originalDefault = '{"theme":"dark"}\n';
      const originalProject = '{"theme":"custom"}\n';
      await writeFile(defaultSettings, originalDefault, { mode: 0o600 });
      await writeFile(projectSettings, originalProject, { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);

        // Turn on project .claude profile first; default commands/retry.md must not be created.
        const projectOn = await runFireconnect(
          ["claude", "on", "--settings-path", projectSettings, "--data-dir", projectDataDir],
          cliEnv,
        );
        assert.equal(projectOn.code, 0, projectOn.stderr);
        assert.equal(await readFile(projectRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(existsSync(defaultRetry), false);

        // Turn on default profile, then turn off project profile; default retry.md stays.
        const defaultOn = await runFireconnect(["claude", "on"], cliEnv);
        assert.equal(defaultOn.code, 0, defaultOn.stderr);
        assert.equal(await readFile(defaultRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(await readFile(claudeRateCommandPath(defaultSettings, { home }), "utf8"), RATE_COMMAND_CONTENT);

        const projectOff = await runFireconnect(
          ["claude", "off", "--settings-path", projectSettings, "--data-dir", projectDataDir],
          cliEnv,
        );
        assert.equal(projectOff.code, 0, projectOff.stderr);
        assert.equal(existsSync(projectRetry), false);
        assert.equal(await readFile(projectSettings, "utf8"), originalProject);
        assert.equal(existsSync(defaultRetry), true);

        // `nexus claude off` restores settings and removes retry.md.
        const defaultOff = await runFireconnect(["claude", "off"], cliEnv);
        assert.equal(defaultOff.code, 0, defaultOff.stderr);
        assert.equal(existsSync(defaultRetry), false);
        assert.equal(await readFile(defaultSettings, "utf8"), originalDefault);

        // Re-enable both default and project profiles, then `nexus uninstall` removes both retry.md files.
        assert.equal((await runFireconnect(["claude", "on"], cliEnv)).code, 0);
        assert.equal(
          (await runFireconnect(["claude", "on", "--settings-path", projectSettings, "--data-dir", projectDataDir], cliEnv)).code,
          0,
        );
        assert.equal(await readFile(defaultRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(await readFile(projectRetry, "utf8"), RETRY_COMMAND_CONTENT);

        const uninstall = await runFireconnect(["uninstall"], cliEnv);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.equal(existsSync(defaultRetry), false);
        assert.equal(existsSync(projectRetry), false);
        assert.equal(await readFile(defaultSettings, "utf8"), originalDefault);
        assert.equal(existsSync(providerStatePath(resolveDataDir({ home }))), false);
      });
    });

    // 1b. Arbitrary `--settings-path ~/settings.json` installs in user Claude commands dir,
    // honors CLAUDE_CONFIG_DIR, protects shared commands while a sibling profile is routed,
    // and cleans up on uninstall even when default Claude is unrouted.
    await withTempHome("retry-cli-arbitrary-settings-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const defaultSettings = userSettingsPath(home);
      const userRetry = path.join(home, ".claude", "commands", "retry.md");
      const userRate = path.join(home, ".claude", "commands", "rate.md");
      const arbitrarySettings = path.join(home, "settings.json");
      const strayCommandsDir = path.join(home, "commands");
      const customDataDir = path.join(home, "custom-settings-data");

      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await writeFile(defaultSettings, '{"theme":"default"}\n', { mode: 0o600 });
      await writeFile(arbitrarySettings, '{"theme":"arbitrary"}\n', { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);

        const customOn = await runFireconnect(
          ["claude", "on", "--settings-path", arbitrarySettings, "--data-dir", customDataDir],
          cliEnv,
        );
        assert.equal(customOn.code, 0, customOn.stderr);
        assert.equal(await readFile(userRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(await readFile(userRate, "utf8"), RATE_COMMAND_CONTENT);
        assert.equal(existsSync(strayCommandsDir), false, "must not write ~/commands/");

        // Enable default too; turning off ~/settings.json must keep shared ~/.claude/commands/.
        assert.equal((await runFireconnect(["claude", "on"], cliEnv)).code, 0);
        const customOff = await runFireconnect(
          ["claude", "off", "--settings-path", arbitrarySettings, "--data-dir", customDataDir],
          cliEnv,
        );
        assert.equal(customOff.code, 0, customOff.stderr);
        assert.equal(await readFile(arbitrarySettings, "utf8"), '{"theme":"arbitrary"}\n');
        assert.equal(await readFile(userRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(await readFile(userRate, "utf8"), RATE_COMMAND_CONTENT);

        // Re-enable ~/settings.json, turn off default first; shared commands stay until ~/settings.json turns off.
        assert.equal(
          (await runFireconnect(["claude", "on", "--settings-path", arbitrarySettings, "--data-dir", customDataDir], cliEnv)).code,
          0,
        );
        assert.equal((await runFireconnect(["claude", "off"], cliEnv)).code, 0);
        assert.equal(await readFile(defaultSettings, "utf8"), '{"theme":"default"}\n');
        assert.equal(await readFile(userRetry, "utf8"), RETRY_COMMAND_CONTENT);
        assert.equal(await readFile(userRate, "utf8"), RATE_COMMAND_CONTENT);

        // Uninstall while only ~/settings.json is routed still cleans ~/.claude/commands/{rate,retry}.md.
        const uninstall = await runFireconnect(["uninstall"], cliEnv);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.equal(existsSync(userRetry), false);
        assert.equal(existsSync(userRate), false);

        // With CLAUDE_CONFIG_DIR set, `--settings-path ~/settings.json` writes to $CLAUDE_CONFIG_DIR/commands/.
        const claudeConfigDir = path.join(home, "alt-claude-config");
        const login2 = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login2.code, 0, login2.stderr);
        const configDirEnv = { ...cliEnv, CLAUDE_CONFIG_DIR: claudeConfigDir };
        const configDirOn = await runFireconnect(
          ["claude", "on", "--settings-path", arbitrarySettings, "--data-dir", customDataDir],
          configDirEnv,
        );
        assert.equal(configDirOn.code, 0, configDirOn.stderr);
        assert.equal(
          await readFile(path.join(claudeConfigDir, "commands", "retry.md"), "utf8"),
          RETRY_COMMAND_CONTENT,
        );
        assert.equal(existsSync(strayCommandsDir), false);
        assert.equal(
          (await runFireconnect(["claude", "off", "--settings-path", arbitrarySettings, "--data-dir", customDataDir], configDirEnv)).code,
          0,
        );
        assert.equal(existsSync(path.join(claudeConfigDir, "commands", "retry.md")), false);
      });
    });

    // 2. Best-effort install failure prints recovery footnote (including custom flags);
    // unreadable managed retry.md aborts disconnect/uninstall with accurate recovery command.
    if (!IS_WINDOWS && typeof process.getuid === "function" && process.getuid() !== 0) {
      await withTempHome("retry-failed-install-on-", async (home) => {
        seedServerlessCatalogCache(home, []);
        const commandsDir = path.join(home, ".claude", "commands");
        await mkdir(commandsDir, { recursive: true });
        await chmod(commandsDir, 0o500);
        try {
          await withMockVerifyGateway(async (gatewayUrl) => {
            const cliEnv = {
              HOME: home,
              NEXUS_GATEWAY_URL: gatewayUrl,
              FIREWORKS_API_KEY: "",
              ANTHROPIC_API_KEY: "",
              ANTHROPIC_AUTH_TOKEN: "",
            };
            const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
            assert.equal(login.code, 0, login.stderr);

            const onRes = await runFireconnect(["claude", "on"], cliEnv);
            assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
            assert.ok(
              onRes.stdout.includes(
                "Could not install the /retry command in commands/retry.md: fix its permissions and re-run `nexus claude on`.",
              ),
              onRes.stdout,
            );

            // Custom profile install failure reports custom --settings-path and --data-dir flags.
            const projectSettings = path.join(home, "custom-ro", ".claude", "settings.json");
            const projectDataDir = path.join(home, "custom-ro-data");
            const projectCommandsDir = path.join(path.dirname(projectSettings), "commands");
            await mkdir(projectCommandsDir, { recursive: true });
            await chmod(projectCommandsDir, 0o500);
            try {
              const customOnRes = await runFireconnect(
                ["claude", "on", "--settings-path", projectSettings, "--data-dir", projectDataDir],
                cliEnv,
              );
              assert.equal(customOnRes.code, 0, customOnRes.stderr || customOnRes.stdout);
              const expectedFlags = pathOverrideFlags({
                settingsPath: path.resolve(projectSettings),
                dataDir: path.resolve(projectDataDir),
              });
              assert.ok(
                customOnRes.stdout.includes(`re-run \`nexus claude on ${expectedFlags}\`.`),
                customOnRes.stdout,
              );
              assert.ok(
                customOnRes.stdout.includes(`re-run \`nexus claude on ${expectedFlags}\` for interactive /rate.`),
                customOnRes.stdout,
              );
            } finally {
              await chmod(projectCommandsDir, 0o700);
            }
          });
        } finally {
          await chmod(commandsDir, 0o700);
        }
      });

      await withTempHome("retry-custom-off-error-", async (home) => {
        seedServerlessCatalogCache(home, []);
        const projectSettings = path.join(home, "custom-err", ".claude", "settings.json");
        const projectDataDir = path.join(home, "custom-err-data");
        const projectRetry = claudeRetryCommandPath(projectSettings, { home });
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await writeFile(projectSettings, '{"theme":"custom"}\n', { mode: 0o600 });

        await withMockVerifyGateway(async (gatewayUrl) => {
          const cliEnv = {
            HOME: home,
            NEXUS_GATEWAY_URL: gatewayUrl,
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "",
          };
          assert.equal((await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv)).code, 0);
          assert.equal(
            (await runFireconnect(["claude", "on", "--settings-path", projectSettings, "--data-dir", projectDataDir], cliEnv)).code,
            0,
          );
          await chmod(projectRetry, 0o000);
          try {
            const offRes = await runFireconnect(
              ["claude", "off", "--settings-path", projectSettings, "--data-dir", projectDataDir],
              cliEnv,
            );
            assert.equal(offRes.code, 1);
            const expectedFlags = pathOverrideFlags({
              settingsPath: path.resolve(projectSettings),
              dataDir: path.resolve(projectDataDir),
            });
            assert.ok(
              offRes.stderr.includes(`re-run nexus claude off ${expectedFlags}.`),
              offRes.stderr,
            );
          } finally {
            await chmod(projectRetry, 0o600);
          }
          assert.equal(
            (await runFireconnect(["claude", "off", "--settings-path", projectSettings, "--data-dir", projectDataDir], cliEnv)).code,
            0,
          );
          assert.equal(existsSync(projectRetry), false);
        });
      });

      await withTempHome("retry-uninstall-abort-", async (home) => {
        seedServerlessCatalogCache(home, []);
        const settingsPath = userSettingsPath(home);
        const retryPath = claudeRetryCommandPath(settingsPath, { home });
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, '{"theme":"dark"}\n', { mode: 0o600 });

        await withMockVerifyGateway(async (gatewayUrl) => {
          const cliEnv = {
            HOME: home,
            NEXUS_GATEWAY_URL: gatewayUrl,
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "",
          };
          const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
          assert.equal(login.code, 0, login.stderr);
          const onRes = await runFireconnect(["claude", "on"], cliEnv);
          assert.equal(onRes.code, 0, onRes.stderr);
          assert.equal(existsSync(retryPath), true);

          await chmod(retryPath, 0o000);
          try {
            const aborted = await runFireconnect(["uninstall"], cliEnv);
            assert.equal(aborted.code, 1);
            assert.equal(
              providerStatusFromEnv(JSON.parse(await readFile(settingsPath, "utf8")).env ?? {}),
              "fireworks",
            );
            assert.equal(existsSync(path.join(home, ".nexus", "claude")), true);
          } finally {
            await chmod(retryPath, 0o600);
          }

          const retried = await runFireconnect(["uninstall"], cliEnv);
          assert.equal(retried.code, 0, retried.stderr);
          assert.equal(existsSync(retryPath), false);
          assert.equal(await readFile(settingsPath, "utf8"), '{"theme":"dark"}\n');
          assert.equal(existsSync(path.join(home, ".nexus")), false);
        });
      });
    }
  });

  it("aborts backup-less claude off and uninstall before unrouting settings when command removal fails", async (t) => {
    if (IS_WINDOWS || typeof process.getuid !== "function" || process.getuid() === 0) {
      t.skip("requires non-root POSIX permissions");
      return;
    }

    // 1. Backup-less `claude off`: unreadable rate.md or retry.md keeps settings.json routed.
    await withTempHome("retry-backupless-off-abort-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const ratePath = claudeRateCommandPath(settingsPath);
      const retryPath = claudeRetryCommandPath(settingsPath);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, '{"theme":"dark"}\n', { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);
        const onRes = await runFireconnect(["claude", "on"], cliEnv);
        assert.equal(onRes.code, 0, onRes.stderr);
        assert.equal(existsSync(ratePath), true);
        assert.equal(existsSync(retryPath), true);

        await rm(providerBackupPath(resolveDataDir({ home })));

        await chmod(ratePath, 0o000);
        try {
          const abortedRate = await runFireconnect(["claude", "off"], cliEnv);
          assert.equal(abortedRate.code, 1);
          const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(providerStatusFromEnv(stillRouted.env ?? {}), "fireworks");
          assert.equal(hasNexusRateHook(stillRouted), true);
          assert.equal(existsSync(retryPath), true);
        } finally {
          await chmod(ratePath, 0o600);
        }

        await chmod(retryPath, 0o000);
        try {
          const abortedRetry = await runFireconnect(["claude", "off"], cliEnv);
          assert.equal(abortedRetry.code, 1);
          const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(providerStatusFromEnv(stillRouted.env ?? {}), "fireworks");
          assert.equal(existsSync(retryPath), true);
        } finally {
          await chmod(retryPath, 0o600);
        }

        const retried = await runFireconnect(["claude", "off"], cliEnv);
        assert.equal(retried.code, 0, retried.stderr);
        assert.equal(existsSync(ratePath), false);
        assert.equal(existsSync(retryPath), false);
        const unrouted = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.equal(providerStatusFromEnv(unrouted.env ?? {}), "default");
        assert.equal(hasNexusRateHook(unrouted), false);
        assert.equal(unrouted.theme, "dark");
      });
    });

    // 2. Backup-less `uninstall`: unreadable retry.md keeps settings.json routed and ~/.nexus intact.
    await withTempHome("retry-backupless-uninstall-abort-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const ratePath = claudeRateCommandPath(settingsPath);
      const retryPath = claudeRetryCommandPath(settingsPath);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, '{"theme":"dark"}\n', { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);
        const onRes = await runFireconnect(["claude", "on"], cliEnv);
        assert.equal(onRes.code, 0, onRes.stderr);
        assert.equal(existsSync(retryPath), true);

        await rm(providerBackupPath(resolveDataDir({ home })));

        await chmod(retryPath, 0o000);
        try {
          const aborted = await runFireconnect(["uninstall"], cliEnv);
          assert.equal(aborted.code, 1);
          const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(providerStatusFromEnv(stillRouted.env ?? {}), "fireworks");
          assert.equal(existsSync(retryPath), true);
          assert.equal(existsSync(path.join(home, ".nexus", "claude")), true);
        } finally {
          await chmod(retryPath, 0o600);
        }

        const retried = await runFireconnect(["uninstall"], cliEnv);
        assert.equal(retried.code, 0, retried.stderr);
        assert.equal(existsSync(ratePath), false);
        assert.equal(existsSync(retryPath), false);
        const unrouted = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.equal(providerStatusFromEnv(unrouted.env ?? {}), "default");
        assert.equal(unrouted.theme, "dark");
        assert.equal(existsSync(path.join(home, ".nexus")), false);
      });
    });
  });

  it("allows off, uninstall, and backup-less v0.9 strip to succeed when a preexisting foreign retry.md is unreadable, while still failing closed for Nexus-migrated retry.md", async (t) => {
    if (IS_WINDOWS || typeof process.getuid !== "function" || process.getuid() === 0) {
      t.skip("requires non-root POSIX permissions");
      return;
    }

    // 1. Preexisting unreadable foreign retry.md never blocks off, uninstall, or v0.9 backup-less strip.
    await withTempHome("retry-unreadable-foreign-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const retryPath = claudeRetryCommandPath(settingsPath, { home });
      const original = '{"theme":"dark"}\n';
      await mkdir(path.dirname(retryPath), { recursive: true });
      await writeFile(settingsPath, original, { mode: 0o600 });
      await writeFile(retryPath, "# user-owned private retry\n", { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        assert.equal((await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv)).code, 0);

        await chmod(retryPath, 0o000);
        try {
          // `claude on` reports footnote and does NOT record retryCommandInstalled.
          const onRes = await runFireconnect(["claude", "on"], cliEnv);
          assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
          const state = JSON.parse(await readFile(providerStatePath(resolveDataDir({ home })), "utf8"));
          assert.equal(state.retryCommandInstalled, undefined);

          // `claude off` succeeds and restores settings while leaving foreign retry.md untouched.
          const offRes = await runFireconnect(["claude", "off"], cliEnv);
          assert.equal(offRes.code, 0, offRes.stderr);
          assert.equal(await readFile(settingsPath, "utf8"), original);
          assert.equal(existsSync(retryPath), true);

          // Backup-less v0.9-strip `claude off` also succeeds without aborting.
          assert.equal((await runFireconnect(["claude", "on"], cliEnv)).code, 0);
          await rm(providerBackupPath(resolveDataDir({ home })));
          const stripOffRes = await runFireconnect(["claude", "off"], cliEnv);
          assert.equal(stripOffRes.code, 0, stripOffRes.stderr);
          assert.equal(
            providerStatusFromEnv(JSON.parse(await readFile(settingsPath, "utf8")).env ?? {}),
            "default",
          );
          assert.equal(existsSync(retryPath), true);

          // `nexus uninstall` also succeeds cleanly without aborting.
          await writeFile(settingsPath, original, { mode: 0o600 });
          assert.equal((await runFireconnect(["claude", "on"], cliEnv)).code, 0);
          const uninstallRes = await runFireconnect(["uninstall"], cliEnv);
          assert.equal(uninstallRes.code, 0, uninstallRes.stderr);
          assert.equal(await readFile(settingsPath, "utf8"), original);
          assert.equal(existsSync(retryPath), true);
          assert.equal(existsSync(path.join(home, ".nexus")), false);
        } finally {
          await chmod(retryPath, 0o600);
        }
        assert.equal(await readFile(retryPath, "utf8"), "# user-owned private retry\n");
      });
    });

    // 2. Nexus-migrated retry.md records evidence in provider-state.json so an unreadable managed file still fails closed.
    await withTempHome("retry-migrated-unreadable-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const retryPath = claudeRetryCommandPath(settingsPath, { home });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
      }), { mode: 0o600 });
      await writeGlobalConfig(home, {
        harnesses: { claude: { enabled: true, provider: "fireworks" } },
      });

      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), true);
      assert.equal(existsSync(retryPath), true);

      await chmod(retryPath, 0o000);
      try {
        await assert.rejects(
          () => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }),
          /Could not remove .*retry\.md; fix its permissions and re-run nexus claude off\./,
        );
      } finally {
        await chmod(retryPath, 0o600);
      }

      await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
      assert.equal(existsSync(retryPath), false);
    });
  });

  it("leaves unmanaged custom proxy settings with X-Fireworks-Api-Key and X-Title untouched on nexus claude off", async () => {
    await withTempHome("retry-unmanaged-proxy-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const raw = `${JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://manual-proxy.example/anthropic",
          ANTHROPIC_CUSTOM_HEADERS: `X-Title: Claude Code\nX-Fireworks-Api-Key: ${TEST_KEY}`,
        },
      }, null, 2)}\n`;
      await writeFile(settingsPath, raw, { mode: 0o600 });

      const parsed = JSON.parse(raw);
      assert.equal(isNexusRoutedClaudeSettings(parsed), false);
      assert.equal(
        isNexusRoutedClaudeSettings({
          env: {
            ANTHROPIC_BASE_URL: "https://manual-proxy.example/anthropic",
            ANTHROPIC_CUSTOM_HEADERS: `HTTP-Referer: https://app.example.com\nX-Title: Claude Code\nX-Fireworks-Api-Key: ${TEST_KEY}`,
          },
        }),
        false,
      );
      assert.equal(
        isNexusRoutedClaudeSettings({
          env: {
            ANTHROPIC_BASE_URL: "https://manual-proxy.example/anthropic",
            ANTHROPIC_CUSTOM_HEADERS: `HTTP-Referer: nexus/v0.12.0\nX-Fireworks-Api-Key: ${TEST_KEY}`,
          },
        }),
        true,
      );

      await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: false });
      assert.equal(await readFile(settingsPath, "utf8"), raw);
      assert.equal(existsSync(providerStatePath(dataDir)), false);

      const offRes = await runFireconnect(["claude", "off"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      });
      assert.equal(offRes.code, 0, offRes.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), raw, "nexus claude off must preserve unmanaged proxy settings byte-for-byte");
      assert.equal(existsSync(providerStatePath(dataDir)), false);

      // Even with a Nexus HTTP-Referer header on a custom proxy URL, off cleanup requires
      // recorded Nexus backup/state or an unambiguous Nexus-managed artifact (rate hook / apiKeyHelper).
      const refererOnlyRaw = `${JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://manual-proxy.example/anthropic",
          ANTHROPIC_CUSTOM_HEADERS: `HTTP-Referer: nexus/v0.12.0\nX-Fireworks-Api-Key: ${TEST_KEY}`,
        },
      }, null, 2)}\n`;
      await writeFile(settingsPath, refererOnlyRaw, { mode: 0o600 });
      const refererOffRes = await runFireconnect(["claude", "off"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
      });
      assert.equal(refererOffRes.code, 0, refererOffRes.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), refererOnlyRaw);
      assert.equal(existsSync(providerStatePath(dataDir)), false);
    });
  });

  it("removes legacy <custom-dir>/commands/rate.md for custom --settings-path on off and uninstall", async () => {
    await withTempHome("retry-legacy-custom-rate-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const customSettings = path.join(home, "custom-profile", "settings.json");
      const customDataDir = path.join(home, "custom-profile-data");
      const legacyRate = path.join(path.dirname(customSettings), "commands", "rate.md");
      await mkdir(path.dirname(legacyRate), { recursive: true });
      await writeFile(customSettings, '{"theme":"custom"}\n', { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        assert.equal((await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv)).code, 0);
        assert.equal(
          (await runFireconnect(["claude", "on", "--settings-path", customSettings, "--data-dir", customDataDir], cliEnv)).code,
          0,
        );
        // Simulate an older release that wrote rate.md beside the custom settings file.
        await rm(claudeRateCommandPath(customSettings, { home }), { force: true });
        await writeFile(legacyRate, RATE_COMMAND_CONTENT, { mode: 0o600 });

        const offRes = await runFireconnect(
          ["claude", "off", "--settings-path", customSettings, "--data-dir", customDataDir],
          cliEnv,
        );
        assert.equal(offRes.code, 0, offRes.stderr);
        assert.equal(existsSync(legacyRate), false, "claude off must remove legacy custom-dir rate.md");

        // Re-connect and seed only legacy rate.md, then verify uninstall removes it too.
        assert.equal(
          (await runFireconnect(["claude", "on", "--settings-path", customSettings, "--data-dir", customDataDir], cliEnv)).code,
          0,
        );
        await rm(claudeRateCommandPath(customSettings, { home }), { force: true });
        await writeFile(legacyRate, RATE_COMMAND_CONTENT, { mode: 0o600 });

        const uninstallRes = await runFireconnect(["uninstall"], cliEnv);
        assert.equal(uninstallRes.code, 0, uninstallRes.stderr);
        assert.equal(existsSync(legacyRate), false, "uninstall must remove legacy custom-dir rate.md");
      });
    });
  });

  it("cleans recorded commands when CLAUDE_CONFIG_DIR changes or is unset before off or uninstall", async () => {
    await withTempHome("retry-claude-config-dir-change-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const customSettings = path.join(home, "settings.json");
      const customDataDir = path.join(home, "custom-config-dir-data");
      const configDirA = path.join(home, "claude-config-a");
      const configDirB = path.join(home, "claude-config-b");
      const rateA = path.join(configDirA, "commands", "rate.md");
      const retryA = path.join(configDirA, "commands", "retry.md");
      await writeFile(customSettings, '{"theme":"custom"}\n', { mode: 0o600 });

      await withMockVerifyGateway(async (gatewayUrl) => {
        const baseEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        assert.equal((await runFireconnect(["login", "--api-key", TEST_KEY], baseEnv)).code, 0);

        // Connect with CLAUDE_CONFIG_DIR=configDirA, disconnect with CLAUDE_CONFIG_DIR=configDirB.
        const onA = await runFireconnect(
          ["claude", "on", "--settings-path", customSettings, "--data-dir", customDataDir],
          { ...baseEnv, CLAUDE_CONFIG_DIR: configDirA },
        );
        assert.equal(onA.code, 0, onA.stderr);
        assert.equal(await readFile(rateA, "utf8"), RATE_COMMAND_CONTENT);
        assert.equal(await readFile(retryA, "utf8"), RETRY_COMMAND_CONTENT);

        const offB = await runFireconnect(
          ["claude", "off", "--settings-path", customSettings, "--data-dir", customDataDir],
          { ...baseEnv, CLAUDE_CONFIG_DIR: configDirB },
        );
        assert.equal(offB.code, 0, offB.stderr);
        assert.equal(existsSync(rateA), false, "off with changed CLAUDE_CONFIG_DIR removes recorded rate.md");
        assert.equal(existsSync(retryA), false, "off with changed CLAUDE_CONFIG_DIR removes recorded retry.md");
        const prunedState = JSON.parse(await readFile(providerStatePath(customDataDir), "utf8"));
        assert.equal(prunedState.retryCommandPaths, undefined);
        assert.equal(prunedState.rateCommandPaths, undefined);

        // Connect with CLAUDE_CONFIG_DIR=configDirA, uninstall with CLAUDE_CONFIG_DIR unset.
        const onA2 = await runFireconnect(
          ["claude", "on", "--settings-path", customSettings, "--data-dir", customDataDir],
          { ...baseEnv, CLAUDE_CONFIG_DIR: configDirA },
        );
        assert.equal(onA2.code, 0, onA2.stderr);
        assert.equal(existsSync(rateA), true);
        assert.equal(existsSync(retryA), true);

        const uninstallUnset = await runFireconnect(["uninstall"], { ...baseEnv, CLAUDE_CONFIG_DIR: "" });
        assert.equal(uninstallUnset.code, 0, uninstallUnset.stderr);
        assert.equal(existsSync(rateA), false, "uninstall with unset CLAUDE_CONFIG_DIR removes recorded rate.md");
        assert.equal(existsSync(retryA), false, "uninstall with unset CLAUDE_CONFIG_DIR removes recorded retry.md");
      });
    });
  });

  itIfSymlinks("preserves shared /rate and /retry when sibling .claude directories alias via symlink, and never touches symlinked .claude targets", async () => {
    // 1. Two routed profiles whose .claude directories alias via symlink: disconnecting one keeps /rate and /retry.
    await withTempHome("retry-symlink-shared-sibling-", async (home) => {
      const realClaudeDir = path.join(home, "real-proj", ".claude");
      const realSettings = path.join(realClaudeDir, "settings.json");
      const realDataDir = path.join(home, "real-data");
      const aliasProj = path.join(home, "alias-proj");
      const aliasSettings = path.join(aliasProj, ".claude", "alt-settings.json");

      await mkdir(realClaudeDir, { recursive: true });
      await mkdir(aliasProj, { recursive: true });
      await symlink(realClaudeDir, path.join(aliasProj, ".claude"));
      await writeFile(realSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await writeFile(aliasSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [
              { settingsPath: realSettings, dataDir: realDataDir },
              { settingsPath: aliasSettings },
            ],
          },
        },
      });
      await installClaudeRateCommand(realSettings, { home });
      await installClaudeRetryCommand(realSettings, { home });
      const ratePath = claudeRateCommandPath(realSettings, { home });
      const retryPath = claudeRetryCommandPath(realSettings, { home });
      assert.equal(existsSync(ratePath), true);
      assert.equal(existsSync(retryPath), true);

      await disableFireworksProvider({ settingsPath: realSettings, dataDir: realDataDir, home, wasEnabled: true });
      assert.equal(existsSync(ratePath), true, "shared symlink-aliased rate.md must survive disconnecting one sibling");
      assert.equal(existsSync(retryPath), true, "shared symlink-aliased retry.md must survive disconnecting one sibling");
    });

    // 2. Custom profile whose .claude is a symlink to another profile's .claude: neither upgrade nor custom uninstall touches target.
    await withTempHome("retry-symlink-custom-scope-", async (home) => {
      const victimClaudeDir = path.join(home, "victim", ".claude");
      const victimSettings = path.join(victimClaudeDir, "settings.json");
      const victimRate = path.join(victimClaudeDir, "commands", "rate.md");
      const victimRetry = path.join(victimClaudeDir, "commands", "retry.md");
      const evilProj = path.join(home, "evil-proj");
      const evilSettings = path.join(evilProj, ".claude", "settings.json");

      await mkdir(path.dirname(victimRate), { recursive: true });
      await mkdir(evilProj, { recursive: true });
      await writeFile(victimSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await symlink(victimClaudeDir, path.join(evilProj, ".claude"));
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [{ settingsPath: evilSettings }],
          },
        },
      });

      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      assert.equal(existsSync(victimRetry), false, "upgrade must not write through symlinked .claude");

      await writeFile(victimRate, RATE_COMMAND_CONTENT, { mode: 0o600 });
      await writeFile(victimRetry, RETRY_COMMAND_CONTENT, { mode: 0o600 });
      assert.equal(await removeCustomClaudeCommands(home), false);
      assert.equal(existsSync(victimRate), true, "custom uninstall must not unlink target rate.md through symlinked .claude");
      assert.equal(existsSync(victimRetry), true, "custom uninstall must not unlink target retry.md through symlinked .claude");
    });
  });

  itIfPosix("does not hang when a recorded custom settingsPath is a FIFO", async () => {
    await withTempHome("retry-fifo-custom-settings-", async (home) => {
      const fifoSettings = path.join(home, "fifo-proj", ".claude", "settings.json");
      await mkdir(path.dirname(fifoSettings), { recursive: true });
      try {
        execFileSync("mkfifo", [fifoSettings]);
      } catch {
        return;
      }
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [{ settingsPath: fifoSettings }],
          },
        },
      });
      await installClaudeRetryCommand(fifoSettings, { home });
      const retryPath = claudeRetryCommandPath(fifoSettings, { home });
      assert.equal(existsSync(retryPath), true);

      assert.equal(await removeCustomClaudeCommands(home), true);
      assert.equal(existsSync(retryPath), false);

      await assert.rejects(() => migrateClaudeRetryCommandOnUpgrade(home));
    });
  });

  itIfPosix("sanitizes control characters in removeManagedClaudeCommands error messages", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHome("retry-sanitize-errors-", async (home) => {
      const evilDir = path.join(home, "bad\u001b[31m\u001b]0;pwn\u0007\r\nproj", ".claude");
      const evilSettings = path.join(evilDir, "settings.json");
      await mkdir(evilDir, { recursive: true });
      await installClaudeRateCommand(evilSettings, { home });
      await installClaudeRetryCommand(evilSettings, { home });
      const ratePath = claudeRateCommandPath(evilSettings, { home });
      const retryPath = claudeRetryCommandPath(evilSettings, { home });
      const dirtyRecovery = "nexus claude off --settings-path bad\u001b[2J\r\n";

      await chmod(ratePath, 0o000);
      try {
        await assert.rejects(
          () => removeManagedClaudeCommands(evilSettings, {}, {
            home,
            ignoreSharedSiblings: true,
            requireRateRead: true,
            recoveryCommand: dirtyRecovery,
          }),
          (error) => {
            assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(error.message), false, error.message);
            return /Could not remove /.test(error.message);
          },
        );
      } finally {
        await chmod(ratePath, 0o600);
      }

      await chmod(retryPath, 0o000);
      try {
        await assert.rejects(
          () => removeManagedClaudeCommands(evilSettings, {}, {
            home,
            ignoreSharedSiblings: true,
            requireRateRead: false,
            requireRetryRead: true,
            recoveryCommand: dirtyRecovery,
          }),
          (error) => {
            assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(error.message), false, error.message);
            return /Could not remove /.test(error.message);
          },
        );
      } finally {
        await chmod(retryPath, 0o600);
      }
    });
  });

  it("warns on malformed ~/.nexus/config.json while still removing default managed files on claude off", async (t) => {
    await withTempHome("retry-corrupt-global-config-shared-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const customSettings = path.join(home, "settings.json");
      const customDataDir = path.join(home, "custom-data");
      const configPath = path.join(home, ".nexus", "config.json");
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(defaultSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await writeFile(customSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await installClaudeRateCommand(defaultSettings, { home });
      await installClaudeRetryCommand(defaultSettings, { home });
      await writeFile(configPath, "{not valid json\n", { mode: 0o600 });

      const warnMock = t.mock.method(console, "warn", () => {});
      // Custom profile off while default profile is still routed still preserves shared commands.
      await disableFireworksProvider({ settingsPath: customSettings, dataDir: customDataDir, home, wasEnabled: true });
      assert.equal(existsSync(claudeRateCommandPath(defaultSettings, { home })), true, "routed default profile still keeps shared rate.md");
      assert.equal(existsSync(claudeRetryCommandPath(defaultSettings, { home })), true, "routed default profile still keeps shared retry.md");
      assert.ok(
        warnMock.mock.calls.some(({ arguments: args }) => /could not read global config/i.test(args.join(" "))),
        "malformed config.json must log a warning",
      );

      // Default profile off removes default managed files instead of stranding them on corrupt config.json.
      warnMock.mock.resetCalls();
      await disableFireworksProvider({ settingsPath: defaultSettings, dataDir, home, wasEnabled: true });
      assert.equal(existsSync(claudeRateCommandPath(defaultSettings, { home })), false, "default off must still remove rate.md despite corrupt config.json");
      assert.equal(existsSync(claudeRetryCommandPath(defaultSettings, { home })), false, "default off must still remove retry.md despite corrupt config.json");
      assert.ok(
        warnMock.mock.calls.some(({ arguments: args }) => /could not read global config/i.test(args.join(" "))),
        "malformed config.json must log a warning on default off",
      );
    });
  });

  itIfPosix("does not hang when a shared sibling settingsPath or ~/.nexus/config.json is a FIFO", async (t) => {
    // 1. Sibling sharing ~/.claude/commands whose settingsPath is a FIFO must not hang `disableFireworksProvider`.
    await withTempHome("retry-fifo-shared-sibling-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const fifoSibling = path.join(home, "settings.json");
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await writeFile(defaultSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      try {
        execFileSync("mkfifo", [fifoSibling]);
      } catch {
        return;
      }
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ settingsPath: fifoSibling }],
          },
        },
      });
      await installClaudeRetryCommand(defaultSettings, { home });
      const retryPath = claudeRetryCommandPath(defaultSettings, { home });
      assert.equal(existsSync(retryPath), true);

      await disableFireworksProvider({ settingsPath: defaultSettings, dataDir, home, wasEnabled: true });
      assert.equal(existsSync(retryPath), false);
    });

    // 2. FIFO at ~/.nexus/config.json fails fast without blocking across readGlobalConfig, off, custom cleanup, and upgrade.
    await withTempHome("retry-fifo-global-config-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const configPath = path.join(home, ".nexus", "config.json");
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(defaultSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await installClaudeRetryCommand(defaultSettings, { home });
      try {
        execFileSync("mkfifo", [configPath]);
      } catch {
        return;
      }

      const warnMock = t.mock.method(console, "warn", () => {});
      await assert.rejects(() => readGlobalConfig(home), /not a regular file/);
      await assert.rejects(() => removeCustomClaudeCommands(home), /not a regular file/);
      assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), false);
      await disableFireworksProvider({ settingsPath: defaultSettings, dataDir, home, wasEnabled: true });
      assert.equal(
        existsSync(claudeRetryCommandPath(defaultSettings, { home })),
        false,
        "FIFO config.json must warn without blocking and still remove default retry.md",
      );
      assert.ok(
        warnMock.mock.calls.some(({ arguments: args }) => /could not read global config/i.test(args.join(" "))),
      );
    });
  });

  it("formats safe Windows recovery commands for claude on/off and falls back to bare commands on cmd.exe metacharacters", () => {
    assert.equal(
      claudeRecoveryCommand("on", { settingsPath: "C:\\Users\\alice\\.claude\\settings.json" }, { platform: "win32" }),
      "nexus claude on --settings-path C:\\Users\\alice\\.claude\\settings.json",
    );
    assert.equal(
      claudeRecoveryCommand(
        "off",
        { settingsPath: "C:\\Users\\Alice Smith\\.claude\\settings.json", dataDir: "C:\\Users\\Alice Smith\\data" },
        { platform: "win32" },
      ),
      'nexus claude off --settings-path "C:\\Users\\Alice Smith\\.claude\\settings.json" --data-dir "C:\\Users\\Alice Smith\\data"',
    );
    for (const verb of ["on", "off"]) {
      for (const bad of [
        "C:\\work\\a&calc\\.claude\\settings.json",
        "C:\\work\\a|calc\\.claude\\settings.json",
        "C:\\work\\a<in\\.claude\\settings.json",
        "C:\\work\\a>out\\.claude\\settings.json",
        "C:\\work\\a^b\\.claude\\settings.json",
        "C:\\work\\%TEMP%\\.claude\\settings.json",
        'C:\\work\\a"b\\.claude\\settings.json',
        "C:\\work\\!PATH!\\.claude\\settings.json",
        "C:\\work\\a\rb\\.claude\\settings.json",
        "C:\\work\\a\nb\\.claude\\settings.json",
      ]) {
        assert.equal(
          claudeRecoveryCommand(verb, { settingsPath: bad }, { platform: "win32" }),
          `nexus claude ${verb}`,
          `expected bare fallback for ${verb} with ${JSON.stringify(bad)}`,
        );
      }
    }
  });

  itIfPosix("rejects Windows UNC paths in Claude command cleanup and management without probing UNC targets", async () => {
    for (const unc of [
      "\\\\attacker\\share\\settings.json",
      "//attacker/share/settings.json",
      "\\\\?\\UNC\\server\\share\\settings.json",
      "//?/UNC/server/share/settings.json",
      "\\\\.\\UNC\\server\\share\\settings.json",
      " \\\\attacker\\share\\settings.json",
    ]) {
      assert.equal(isWindowsUncPath(unc, "win32"), true, unc);
      assert.equal(isWindowsUncPath(unc, "linux"), false, unc);
    }
    for (const local of [
      "C:\\Users\\alice\\.claude\\settings.json",
      "\\\\?\\C:\\Users\\alice\\.claude\\settings.json",
      "\\\\.\\C:\\Users\\alice\\.claude\\settings.json",
      "//?/C:/Users/alice/.claude/settings.json",
    ]) {
      assert.equal(isWindowsUncPath(local, "win32"), false, local);
    }

    await withTempHome("retry-claude-unc-", async (home) => {
      const defaultSettings = userSettingsPath(home);
      const defaultDataDir = resolveDataDir({ home });
      const victimSettings = path.join(home, "unc-victim", ".claude", "settings.json");
      const victimRetry = claudeRetryCommandPath(victimSettings, { home });
      const victimRate = claudeRateCommandPath(victimSettings, { home });
      const victimDataDir = path.join(home, "unc-data");
      const uncRecordedRetry = path.join(home, "unc-recorded-dir", "commands", "retry.md");
      const localCustom = path.join(home, "local-custom", ".claude", "settings.json");
      const localCustomRetry = claudeRetryCommandPath(localCustom, { home });

      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(victimSettings), { recursive: true });
      await mkdir(victimDataDir, { recursive: true });
      await mkdir(path.dirname(uncRecordedRetry), { recursive: true });
      await mkdir(path.dirname(localCustom), { recursive: true });

      await writeFile(defaultSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await writeFile(victimSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await writeFile(localCustom, JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }), { mode: 0o600 });
      await installClaudeRetryCommand(defaultSettings, { home });
      await installClaudeRetryCommand(victimSettings, { home });
      await installClaudeRateCommand(victimSettings, { home });
      await installClaudeRetryCommand(localCustom, { home });
      await writeFile(uncRecordedRetry, RETRY_COMMAND_CONTENT, { mode: 0o600 });

      const uncVictimSettings = `/${victimSettings}`;
      const uncVictimDataDir = `/${victimDataDir}`;
      const uncRecordedPath = `/${uncRecordedRetry}`;
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: true,
            provider: "fireworks",
            customPaths: [
              { settingsPath: uncVictimSettings, dataDir: uncVictimDataDir },
              { settingsPath: localCustom },
            ],
          },
        },
      });
      await mkdir(defaultDataDir, { recursive: true });
      await writeFile(
        providerStatePath(defaultDataDir),
        JSON.stringify({ retryCommandPaths: [claudeRetryCommandPath(defaultSettings, { home }), uncRecordedPath] }),
        { mode: 0o600 },
      );

      const coreUrl = new URL("../../../lib/harnesses/claude/core.mjs", import.meta.url).href;
      const retryUrl = new URL("../../../lib/harnesses/claude/retry-command.mjs", import.meta.url).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
           const { disableFireworksProvider, removeCustomClaudeCommands, removeManagedClaudeCommands } = await import(${JSON.stringify(coreUrl)});
           const { installClaudeRetryCommand, removeClaudeRetryCommand } = await import(${JSON.stringify(retryUrl)});
           const installUnc = await installClaudeRetryCommand(${JSON.stringify(uncVictimSettings)}, { home: ${JSON.stringify(home)} });
           const removeUnc = await removeClaudeRetryCommand(${JSON.stringify(uncVictimSettings)}, { home: ${JSON.stringify(home)} });
           const removeManagedUnc = await removeManagedClaudeCommands(${JSON.stringify(uncVictimSettings)}, {}, { home: ${JSON.stringify(home)} });
           const removedCustom = await removeCustomClaudeCommands(${JSON.stringify(home)});
           await disableFireworksProvider({
             settingsPath: ${JSON.stringify(defaultSettings)},
             dataDir: ${JSON.stringify(defaultDataDir)},
             home: ${JSON.stringify(home)},
             wasEnabled: true,
           });
           process.stdout.write(JSON.stringify({
             installUnc,
             removeUnc,
             cleanedRateDirs: removeManagedUnc.cleanedRateCanonicalDirs.size,
             cleanedRetryDirs: removeManagedUnc.cleanedRetryCanonicalDirs.size,
             clearedLegacyRetry: removeManagedUnc.clearedLegacyRetry,
             removedCustom,
           }));`,
        ],
        { env: { ...process.env, HOME: home, NEXUS_TEST: "1" }, encoding: "utf8" },
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.installUnc, false);
      assert.equal(parsed.removeUnc, false);
      assert.equal(parsed.cleanedRateDirs, 0);
      assert.equal(parsed.cleanedRetryDirs, 0);
      assert.equal(parsed.clearedLegacyRetry, false);
      assert.equal(parsed.removedCustom, true);
      assert.equal(existsSync(localCustomRetry), false, "local custom retry.md removed");
      assert.equal(existsSync(claudeRetryCommandPath(defaultSettings, { home })), false, "local default retry.md removed");
      assert.equal(existsSync(victimRetry), true, "UNC victim retry.md untouched");
      assert.equal(existsSync(victimRate), true, "UNC victim rate.md untouched");
      assert.equal(existsSync(uncRecordedRetry), true, "UNC recorded state path untouched");
    });
  });

  itIfPosix("pins settingsDir/commandsDir descriptors, rejects group/world-writable or foreign-owned dirs, and fails closed on symlink swaps", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }

    // 1. Group-writable (0o775) and world-writable (0o777) settingsDir/commandsDir and foreign uid fail closed.
    await withTempHome("retry-untrusted-dir-modes-", async (home) => {
      const settingsDir = path.join(home, ".claude");
      const settingsPath = path.join(settingsDir, "settings.json");
      const commandsDir = path.join(settingsDir, "commands");
      const cmdPath = path.join(commandsDir, RETRY_COMMAND_FILE);
      await mkdir(commandsDir, { recursive: true, mode: 0o700 });

      for (const badMode of [0o775, 0o777]) {
        await chmod(commandsDir, badMode);
        try {
          await assert.rejects(
            () => installManagedClaudeCommandWithStatus(settingsPath, {
              fileName: RETRY_COMMAND_FILE,
              markers: RETRY_COMMAND_MARKER,
              content: RETRY_COMMAND_CONTENT,
              home,
            }),
            /untrusted permissions or ownership/,
          );
          assert.equal(existsSync(cmdPath), false);
        } finally {
          await chmod(commandsDir, 0o700);
        }

        await chmod(settingsDir, badMode);
        try {
          await assert.rejects(
            () => installManagedClaudeCommandWithStatus(settingsPath, {
              fileName: RETRY_COMMAND_FILE,
              markers: RETRY_COMMAND_MARKER,
              content: RETRY_COMMAND_CONTENT,
              home,
            }),
            /untrusted permissions or ownership/,
          );
          assert.equal(existsSync(cmdPath), false);
        } finally {
          await chmod(settingsDir, 0o700);
        }
      }

      // Install validly, then confirm foreign uid or group/world-writable dir blocks remove.
      const installed = await installManagedClaudeCommandWithStatus(settingsPath, {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        content: RETRY_COMMAND_CONTENT,
        home,
      });
      assert.deepEqual(installed, { changed: true, managed: true });

      const foreignUid = process.getuid() + 12345;
      assert.equal(
        await removeManagedClaudeCommandInDir(settingsDir, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          uid: foreignUid,
        }),
        false,
      );
      assert.equal(existsSync(cmdPath), true);

      await chmod(commandsDir, 0o777);
      try {
        assert.equal(
          await removeManagedClaudeCommandInDir(settingsDir, {
            fileName: RETRY_COMMAND_FILE,
            markers: RETRY_COMMAND_MARKER,
          }),
          false,
        );
        assert.equal(existsSync(cmdPath), true);
      } finally {
        await chmod(commandsDir, 0o700);
      }

      assert.equal(
        await removeManagedClaudeCommandInDir(settingsDir, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
        }),
        true,
      );
      assert.equal(existsSync(cmdPath), false);
    });

    // 2. Mid-operation symlink swap on commands/ and retry.md fails closed without touching victim files (Linux, darwin, win32).
    for (const platform of [process.platform, "darwin", "win32"]) {
      await withTempHome(`retry-swap-install-${platform}-`, async (home) => {
        const settingsDir = path.join(home, ".claude");
        const settingsPath = path.join(settingsDir, "settings.json");
        const commandsDir = path.join(settingsDir, "commands");
        const displacedDir = path.join(settingsDir, "commands-displaced");
        const victimDir = path.join(home, "victim-dir");
        const victimFile = path.join(victimDir, RETRY_COMMAND_FILE);
        await mkdir(commandsDir, { recursive: true, mode: 0o700 });
        await mkdir(victimDir, { recursive: true, mode: 0o700 });
        await writeFile(victimFile, "# victim retry\n", { mode: 0o600 });

        const installRes = await installManagedClaudeCommandWithStatus(settingsPath, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          content: RETRY_COMMAND_CONTENT,
          home,
          platform,
          _onBeforeCommit: async () => {
            await rename(commandsDir, displacedDir);
            await symlink(victimDir, commandsDir);
          },
        });
        assert.deepEqual(installRes, { changed: false, managed: false });
        assert.equal(await readFile(victimFile, "utf8"), "# victim retry\n");
      });

      await withTempHome(`retry-swap-remove-${platform}-`, async (home) => {
        const settingsDir = path.join(home, ".claude");
        const settingsPath = path.join(settingsDir, "settings.json");
        const commandsDir = path.join(settingsDir, "commands");
        const displacedDir = path.join(settingsDir, "commands-displaced");
        const victimDir = path.join(home, "victim-dir");
        const victimFile = path.join(victimDir, RETRY_COMMAND_FILE);
        await mkdir(commandsDir, { recursive: true, mode: 0o700 });
        await mkdir(victimDir, { recursive: true, mode: 0o700 });
        await writeFile(victimFile, RETRY_COMMAND_CONTENT, { mode: 0o600 });
        await writeFile(path.join(commandsDir, RETRY_COMMAND_FILE), RETRY_COMMAND_CONTENT, { mode: 0o600 });

        const removed = await removeManagedClaudeCommandInDir(settingsDir, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          platform,
          _onBeforeCommit: async () => {
            await rename(commandsDir, displacedDir);
            await symlink(victimDir, commandsDir);
          },
        });
        assert.equal(removed, false);
        assert.equal(existsSync(victimFile), true, "victim retry.md must never be unlinked after swap");
        assert.equal(await readFile(victimFile, "utf8"), RETRY_COMMAND_CONTENT);

        // Also test swapping retry.md itself to a symlink before unlink.
        const fileSwapDir = path.join(home, "file-swap", ".claude");
        const fileSwapCommands = path.join(fileSwapDir, "commands");
        const fileSwapTarget = path.join(fileSwapCommands, RETRY_COMMAND_FILE);
        await mkdir(fileSwapCommands, { recursive: true, mode: 0o700 });
        await writeFile(fileSwapTarget, RETRY_COMMAND_CONTENT, { mode: 0o600 });
        const removedFileSwap = await removeManagedClaudeCommandInDir(fileSwapDir, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          platform,
          _onBeforeCommit: async () => {
            await rm(fileSwapTarget);
            await symlink(victimFile, fileSwapTarget);
          },
        });
        assert.equal(removedFileSwap, false);
        assert.equal(existsSync(victimFile), true);
      });
    }

    // 3. Non-Linux POSIX fallback rejects group/world-writable non-sticky ancestors.
    await withTempHome("retry-darwin-ancestor-trust-", async (home) => {
      const shared = path.join(home, "shared");
      const settingsDir = path.join(shared, ".claude");
      const settingsPath = path.join(settingsDir, "settings.json");
      await mkdir(path.join(settingsDir, "commands"), { recursive: true, mode: 0o700 });
      await chmod(shared, 0o777);
      try {
        await assert.rejects(
          () => installManagedClaudeCommandWithStatus(settingsPath, {
            fileName: RETRY_COMMAND_FILE,
            markers: RETRY_COMMAND_MARKER,
            content: RETRY_COMMAND_CONTENT,
            home,
            platform: "darwin",
          }),
          /untrusted permissions or ownership/,
        );
        assert.equal(existsSync(path.join(settingsDir, "commands", RETRY_COMMAND_FILE)), false);
      } finally {
        await chmod(shared, 0o700);
      }
      const okRes = await installManagedClaudeCommandWithStatus(settingsPath, {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        content: RETRY_COMMAND_CONTENT,
        home,
        platform: "darwin",
      });
      assert.deepEqual(okRes, { changed: true, managed: true });
    });
  });

  itIfPosix("prints /retry and /rate install-failed footnotes when nexus claude on sees a 0o775 commands/ dir", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHome("retry-group-writable-on-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const commandsDir = path.join(path.dirname(settingsPath), "commands");
      await mkdir(commandsDir, { recursive: true, mode: 0o700 });
      await chmod(commandsDir, 0o775);
      try {
        await withMockVerifyGateway(async (gatewayUrl) => {
          const cliEnv = {
            HOME: home,
            NEXUS_GATEWAY_URL: gatewayUrl,
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "",
          };
          const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
          assert.equal(login.code, 0, login.stderr);

          const onRes = await runFireconnect(["claude", "on"], cliEnv);
          assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
          assert.ok(
            onRes.stdout.includes(
              "Could not install the /retry command in commands/retry.md: fix its permissions and re-run `nexus claude on`.",
            ),
            onRes.stdout,
          );
          assert.ok(
            onRes.stdout.includes(
              "Could not install /rate command autocomplete in commands/rate.md; fix its permissions and re-run `nexus claude on` for interactive /rate.",
            ),
            onRes.stdout,
          );
          assert.equal(existsSync(claudeRetryCommandPath(settingsPath, { home })), false);
          assert.equal(existsSync(claudeRateCommandPath(settingsPath, { home })), false);
        });
      } finally {
        await chmod(commandsDir, 0o700);
      }
    });
  });

  itIfSymlinks("never creates missing settings directories through a symlinked or untrusted ancestor", async () => {
    for (const platform of [process.platform, "darwin", "win32"]) {
      await withTempHome(`retry-symlink-ancestor-${platform}-`, async (home) => {
        const victimDir = path.join(home, "victim");
        const linkAncestor = path.join(home, "link-ancestor");
        await mkdir(victimDir, { recursive: true, mode: 0o700 });
        await symlink(victimDir, linkAncestor);

        const settingsPath = path.join(linkAncestor, "nested", ".claude", "settings.json");
        const res = await installManagedClaudeCommandWithStatus(settingsPath, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          content: RETRY_COMMAND_CONTENT,
          home,
          platform,
        });
        assert.deepEqual(res, { changed: false, managed: false });
        assert.equal(existsSync(path.join(victimDir, "nested")), false, `must not mkdir through symlinked ancestor (${platform})`);

        // Valid multi-level creation under a real ancestor still succeeds component by component.
        const realSettings = path.join(home, "real-parent", "nested", ".claude", "settings.json");
        const ok = await installManagedClaudeCommandWithStatus(realSettings, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          content: RETRY_COMMAND_CONTENT,
          home,
          platform,
        });
        assert.deepEqual(ok, { changed: true, managed: true });
        assert.equal(
          await readFile(path.join(home, "real-parent", "nested", ".claude", "commands", RETRY_COMMAND_FILE), "utf8"),
          RETRY_COMMAND_CONTENT,
        );
      });
    }

    if (!IS_WINDOWS && typeof process.getuid === "function" && process.getuid() !== 0) {
      for (const platform of [process.platform, "darwin"]) {
        await withTempHome(`retry-untrusted-ancestor-mkdir-${platform}-`, async (home) => {
          const shared = path.join(home, "shared");
          await mkdir(shared, { recursive: true, mode: 0o700 });
          await chmod(shared, 0o777);
          try {
            const settingsPath = path.join(shared, "nested", ".claude", "settings.json");
            await assert.rejects(
              () => installManagedClaudeCommandWithStatus(settingsPath, {
                fileName: RETRY_COMMAND_FILE,
                markers: RETRY_COMMAND_MARKER,
                content: RETRY_COMMAND_CONTENT,
                home,
                platform,
              }),
              /untrusted permissions or ownership/,
            );
            assert.equal(existsSync(path.join(shared, "nested")), false, `must not mkdir inside 0o777 ancestor (${platform})`);
          } finally {
            await chmod(shared, 0o700);
          }
        });
      }
    }
  });

  itIfPosix("fails closed on off when commands/ becomes world-writable (0o777) and keeps state/settings retryable", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHomeEnv("retry-off-unsafe-dir-777-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const ratePath = claudeRateCommandPath(settingsPath, { home });
        const retryPath = claudeRetryCommandPath(settingsPath, { home });
        const commandsDir = path.dirname(retryPath);
        const originalRaw = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, originalRaw, { mode: 0o600 });

        await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(existsSync(ratePath), true);
        assert.equal(existsSync(retryPath), true);

        await chmod(commandsDir, 0o777);
        try {
          const bestEffort = await removeManagedClaudeCommandInDirWithStatus(path.dirname(settingsPath), {
            fileName: RETRY_COMMAND_FILE,
            markers: RETRY_COMMAND_MARKER,
            requireManagedRead: false,
          });
          assert.equal(bestEffort.removed, false);
          assert.equal(bestEffort.verifiedClean, false);
          assert.equal(bestEffort.status, "unsafe-dir");

          await assert.rejects(
            () => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }),
            new RegExp(`because directory .*commands has untrusted permissions or ownership; fix that directory's permissions or ownership \\(for example chmod go-w\\) and re-run nexus claude off`),
          );
          // Settings remain routed, backup and state remain intact, and managed files stay on disk for retry.
          const stillSettings = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(providerStatusFromEnv(stillSettings.env), "fireworks");
          assert.equal(hasNexusRateHook(stillSettings), true);
          assert.equal(existsSync(providerBackupPath(dataDir)), true);
          const stillState = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
          assert.deepEqual(stillState.rateCommandPaths, [path.resolve(ratePath)]);
          assert.deepEqual(stillState.retryCommandPaths, [path.resolve(retryPath)]);
          assert.equal(existsSync(ratePath), true);
          assert.equal(existsSync(retryPath), true);
        } finally {
          await chmod(commandsDir, 0o700);
        }

        // After fixing directory permissions, retrying off cleans up both commands and restores settings byte-for-byte.
        await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
        assert.equal(existsSync(ratePath), false);
        assert.equal(existsSync(retryPath), false);
        assert.equal(await readFile(settingsPath, "utf8"), originalRaw);
        const prunedState = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
        assert.equal(prunedState.rateCommandPaths, undefined);
        assert.equal(prunedState.retryCommandPaths, undefined);
        assert.equal(prunedState.retryCommandInstalled, undefined);
      });
    });
  });

  it("preserves non-permission /retry install error cause and surfaces it in the on footnote", async (t) => {
    assert.equal(
      formatClaudeCommandInstallFailureNote("retry", "nexus claude on", { code: "EACCES", message: "permission denied" }),
      "Could not install the /retry command in commands/retry.md: fix its permissions and re-run `nexus claude on`.",
    );
    assert.equal(
      formatClaudeCommandInstallFailureNote("retry", "nexus claude on", {
        code: "ENOSPC",
        message: "no space left\x1b[31m on device",
      }),
      "Could not install the /retry command in commands/retry.md (ENOSPC: no space left on device); re-run `nexus claude on`.",
    );

    await withTempHomeEnv("retry-install-enospc-footnote-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const origRename = fsPromises.rename;
        const mockedRename = t.mock.method(fsPromises, "rename", async (src, dst) => {
          if (String(dst).endsWith(`${path.sep}${RETRY_COMMAND_FILE}`)) {
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          }
          return origRename(src, dst);
        });
        syncBuiltinESMExports();
        try {
          const direct = await enableFireworksProvider({
            settingsPath,
            dataDir,
            home,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          assert.equal(direct.retryCommandInstallFailed, true);
          assert.deepEqual(direct.retryCommandInstallError, {
            code: "ENOSPC",
            message: "ENOSPC: no space left on device",
          });

          const logs = [];
          const logMock = t.mock.method(console, "log", (...args) => {
            logs.push(args.join(" "));
          });
          try {
            await claudeHarness.on({ home, apiKey: TEST_KEY });
          } finally {
            logMock.mock.restore();
          }
          const output = logs.join("\n");
          assert.match(output, /Could not install the \/retry command in commands\/retry\.md \(ENOSPC: no space left on device\); re-run `nexus claude on`\./);
          assert.doesNotMatch(output, /commands\/retry\.md: fix its permissions/);
        } finally {
          mockedRename.mock.restore();
          syncBuiltinESMExports();
        }

        // Non-permission removal error appends sanitized cause instead of blaming permissions.
        const retryPath = claudeRetryCommandPath(settingsPath, { home });
        await mkdir(path.dirname(retryPath), { recursive: true, mode: 0o700 });
        await writeFile(retryPath, RETRY_COMMAND_CONTENT, { mode: 0o600 });
        const origUnlink = fsPromises.unlink;
        const mockedUnlink = t.mock.method(fsPromises, "unlink", async (targetPath) => {
          if (String(targetPath).endsWith(`${path.sep}${RETRY_COMMAND_FILE}`)) {
            throw new Error("directory or target\x1b[31m changed during removal");
          }
          return origUnlink(targetPath);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            () => removeManagedClaudeCommands(settingsPath, {}, {
              home,
              ignoreSharedSiblings: true,
              requireRateRead: false,
              requireRetryRead: true,
            }),
            (error) => {
              assert.match(error.message, /\(directory or target changed during removal\); re-run nexus claude off\./);
              assert.doesNotMatch(error.message, /fix its permissions/);
              return true;
            },
          );
        } finally {
          mockedUnlink.mock.restore();
          syncBuiltinESMExports();
        }
      });
    });
  });

  itIfPosix("allows off and uninstall when ~/.claude is group-writable (0o775) and no managed command exists, while still failing closed if one does", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHomeEnv("retry-off-775-no-commands-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const settingsPath = userSettingsPath(home);
        const settingsDir = path.dirname(settingsPath);
        const dataDir = resolveDataDir({ home });
        const ratePath = claudeRateCommandPath(settingsPath, { home });
        const originalRaw = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
        await mkdir(settingsDir, { recursive: true, mode: 0o700 });
        await writeFile(settingsPath, originalRaw, { mode: 0o600 });
        await chmod(settingsDir, 0o775);
        try {
          const enabled = await enableFireworksProvider({
            settingsPath,
            dataDir,
            home,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          assert.equal(enabled.rateCommandInstallFailed, true);
          assert.equal(enabled.retryCommandInstallFailed, true);
          assert.equal(hasNexusRateHook(enabled.settings), true);
          assert.equal(existsSync(path.join(settingsDir, "commands")), false);

          const directMissing = await removeManagedClaudeCommandInDirWithStatus(settingsDir, {
            fileName: "rate.md",
            markers: "<!-- nexus-managed: rate-command -->",
            requireManagedRead: true,
          });
          assert.deepEqual(directMissing, { removed: false, verifiedClean: true, status: "missing-dir" });

          await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
          assert.equal(await readFile(settingsPath, "utf8"), originalRaw);

          // If a managed rate.md actually exists inside a 0o775 ~/.claude, off must still fail closed.
          await enableFireworksProvider({
            settingsPath,
            dataDir,
            home,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          await mkdir(path.dirname(ratePath), { recursive: true, mode: 0o700 });
          await writeFile(ratePath, RATE_COMMAND_CONTENT, { mode: 0o600 });
          await assert.rejects(
            () => disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true }),
            new RegExp(`because directory .*\\.claude has untrusted permissions or ownership; fix that directory's permissions or ownership \\(for example chmod go-w\\) and re-run nexus claude off`),
          );
          assert.equal(existsSync(ratePath), true);
          assert.equal(providerStatusFromEnv(JSON.parse(await readFile(settingsPath, "utf8")).env), "fireworks");
        } finally {
          await chmod(settingsDir, 0o700);
        }
      });
    });
  });

  itIfSymlinks("installs and removes managed commands through a user-owned symlinked ~/.claude while warning on custom symlinked .claude dirs", async (t) => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHomeEnv("retry-user-symlink-claude-dir-", async (home) => {
      await withLocalGatewayEnv(home, async () => {
        const realDir = path.join(home, "dotfiles", "claude");
        const linkDir = path.join(home, ".claude");
        const settingsPath = path.join(linkDir, "settings.json");
        const dataDir = resolveDataDir({ home });
        const originalRaw = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
        await mkdir(path.join(realDir, "commands"), { recursive: true, mode: 0o700 });
        await chmod(realDir, 0o755);
        await writeFile(path.join(realDir, "settings.json"), originalRaw, { mode: 0o600 });
        await symlink(realDir, linkDir);

        const retryPath = path.join(realDir, "commands", RETRY_COMMAND_FILE);
        const ratePath = path.join(realDir, "commands", "rate.md");
        await writeFile(retryPath, `---\n${RETRY_COMMAND_MARKER}\ndescription: Old\n---\nOld\n`, { mode: 0o600 });
        await writeFile(ratePath, RATE_COMMAND_CONTENT, { mode: 0o600 });

        const updated = await installManagedClaudeCommandWithStatus(settingsPath, {
          fileName: RETRY_COMMAND_FILE,
          markers: RETRY_COMMAND_MARKER,
          content: RETRY_COMMAND_CONTENT,
          home,
        });
        assert.deepEqual(updated, { changed: true, managed: true });
        assert.equal(await readFile(retryPath, "utf8"), RETRY_COMMAND_CONTENT);

        if (!IS_WINDOWS) {
          const foreignUid = process.getuid() + 12345;
          await assert.rejects(
            () => installManagedClaudeCommandWithStatus(settingsPath, {
              fileName: RETRY_COMMAND_FILE,
              markers: RETRY_COMMAND_MARKER,
              content: RETRY_COMMAND_CONTENT,
              home,
              uid: foreignUid,
            }),
            /untrusted permissions or ownership/,
          );
        }

        await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(existsSync(retryPath), true);
        assert.equal(existsSync(ratePath), true);

        await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
        assert.equal(existsSync(retryPath), false);
        assert.equal(existsSync(ratePath), false);
        assert.equal(await readFile(path.join(realDir, "settings.json"), "utf8"), originalRaw);

        // Custom project .claude symlink stays skipped with an explicit warning.
        const customProj = path.join(home, "custom-proj");
        await mkdir(customProj, { recursive: true });
        await symlink(realDir, path.join(customProj, ".claude"));
        const warnings = [];
        const warnMock = t.mock.method(console, "warn", (...args) => {
          warnings.push(args.join(" "));
        });
        try {
          await writeGlobalConfig(home, {
            harnesses: {
              claude: {
                enabled: false,
                provider: "fireworks",
                customPaths: [{ settingsPath: path.join(customProj, ".claude", "settings.json") }],
              },
            },
          });
          await writeFile(ratePath, RATE_COMMAND_CONTENT, { mode: 0o600 });
          await removeCustomClaudeCommands(home);
          assert.equal(existsSync(ratePath), true);
          assert.match(warnings.join("\n"), /skipped removing \/rate command in symlinked directory/);
        } finally {
          warnMock.mock.restore();
        }
      });
    });
  });

  itIfSymlinks("allows symlinked ~/.claude with platform win32 while refusing custom symlinked .claude and symlinked commands/", async () => {
    await withTempHome("retry-win32-symlink-claude-dir-", async (home) => {
      const realDir = path.join(home, "dotfiles", "claude");
      const linkDir = path.join(home, ".claude");
      const settingsPath = path.join(linkDir, "settings.json");
      const retryPath = path.join(realDir, "commands", RETRY_COMMAND_FILE);
      await mkdir(path.join(realDir, "commands"), { recursive: true, mode: 0o700 });
      await symlink(realDir, linkDir);

      const installed = await installManagedClaudeCommandWithStatus(settingsPath, {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        content: RETRY_COMMAND_CONTENT,
        home,
        platform: "win32",
      });
      assert.deepEqual(installed, { changed: true, managed: true });
      assert.equal(await readFile(retryPath, "utf8"), RETRY_COMMAND_CONTENT);

      const removed = await removeManagedClaudeCommandInDirWithStatus(linkDir, {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        allowSettingsDirSymlink: true,
        platform: "win32",
      });
      assert.deepEqual(removed, { removed: true, verifiedClean: true, status: "removed" });
      assert.equal(existsSync(retryPath), false);

      // Custom project .claude symlink stays rejected with explicit reason.
      const customProj = path.join(home, "custom-proj");
      await mkdir(customProj, { recursive: true });
      const customLinkDir = path.join(customProj, ".claude");
      await symlink(realDir, customLinkDir);
      const customRes = await installManagedClaudeCommandWithStatus(path.join(customLinkDir, "settings.json"), {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        content: RETRY_COMMAND_CONTENT,
        home,
        platform: "win32",
      });
      assert.deepEqual(customRes, {
        changed: false,
        managed: false,
        reason: "symlink-dir",
        settingsDir: path.resolve(customLinkDir),
      });

      // Symlinked commands/ directory stays refused on win32 too.
      const targetCommands = path.join(home, "other-commands");
      await mkdir(targetCommands, { recursive: true, mode: 0o700 });
      const realCommands = path.join(realDir, "commands");
      await rm(realCommands, { recursive: true, force: true });
      await symlink(targetCommands, realCommands);
      const cmdLinkRes = await installManagedClaudeCommandWithStatus(settingsPath, {
        fileName: RETRY_COMMAND_FILE,
        markers: RETRY_COMMAND_MARKER,
        content: RETRY_COMMAND_CONTENT,
        home,
        platform: "win32",
      });
      assert.deepEqual(cmdLinkRes, { changed: false, managed: false });
      assert.equal(existsSync(path.join(targetCommands, RETRY_COMMAND_FILE)), false);
    });
  });
});
