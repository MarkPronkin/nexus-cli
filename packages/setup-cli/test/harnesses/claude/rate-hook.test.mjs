import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_REASON_BYTES,
  RATE_COMMAND_CONTENT,
  RATE_COMMAND_FILE,
  RATE_COMMAND_MARKER,
  claudeRateCommandPath,
  claudeRateHookCommand,
  executeClaudeRateHook,
  hasNexusRateHook,
  hasUserOwnedClaudeRateCommand,
  installClaudeRateCommand,
  normalizeSignalsGatewayUrl,
  parseRatePrompt,
  removeClaudeRateCommand,
  stripClaudeRateHook,
  submitRatingSignal,
  withClaudeRateHook,
} from "../../../lib/harnesses/claude/rate-hook.mjs";
import {
  installManagedClaudeCommandWithStatus,
  removeManagedClaudeCommandInDir,
} from "../../../lib/harnesses/claude/managed-command.mjs";
import {
  disableFireworksProvider,
  enableFireworksProvider,
  providerBackupPath,
  providerStatePath,
  resolveDataDir,
  userSettingsPath,
} from "../../../lib/harnesses/claude/core.mjs";
import { FIREWORKS_BASE_URL } from "../../../lib/fireworks/model-id.mjs";
import { writeMintedKeyState } from "../../../lib/keys/mint-api-key.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { feedbackStatePath, readFeedbackState, recordClaudeActiveFeedbackNudge } from "../../../lib/ratings/feedback-store.mjs";
import { isolatedProfileEnv, runFireconnect, seedServerlessCatalogCache, withMockVerifyGateway, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const TEST_KEY = "fw_test_rate_key_0000000000000000";
const OTHER_KEY = "fw_test_other_key_111111111111111";
const ACCOUNT_ID = "example-account";
const OTHER_ACCOUNT_ID = "other-account";
const HOOK_BIN = fileURLToPath(new URL("../../../bin/claude-rate-hook.mjs", import.meta.url));
const CLAUDE_RATE_HOOK_URL = new URL("../../../lib/harnesses/claude/rate-hook.mjs", import.meta.url).href;

async function snapshotDirTree(root) {
  const entries = [];
  const walk = async (dir) => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const info = await stat(full);
      if (info.isDirectory()) {
        entries.push(`d:${rel}`);
        await walk(full);
      } else {
        entries.push(`f:${rel}:${await readFile(full, "utf8")}`);
      }
    }
  };
  await walk(root);
  return entries;
}

async function withMockSignalsServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }
    const entry = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(entry);
    handler(entry, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("claude stateless /rate hook", () => {
  it("parses /rate prompts cleanly and returns null on ordinary prompts", () => {
    assert.equal(parseRatePrompt("hello world"), null);
    assert.equal(parseRatePrompt("/review this file"), null);
    assert.deepEqual(parseRatePrompt("/rate"), { ok: false, usageError: true });
    assert.deepEqual(parseRatePrompt("/rate maybe"), { ok: false, usageError: true });
    assert.deepEqual(parseRatePrompt("  /RATE Good  "), { ok: true, grade: "good", reason: "" });
    assert.deepEqual(parseRatePrompt("/rate bad  too\x00slow\nok "), {
      ok: true,
      grade: "bad",
      reason: "too slow\nok",
    });

    // Multi-byte UTF-8 reason truncates cleanly on code-point boundary <= 4096 bytes.
    const longEmoji = "😀".repeat(2000);
    const parsed = parseRatePrompt(`/rate bad ${longEmoji}`);
    assert.equal(parsed.ok, true);
    assert.ok(Buffer.byteLength(parsed.reason, "utf8") <= MAX_REASON_BYTES);
    assert.equal(parsed.reason.includes("\uFFFD"), false);
  });

  it("manages settings.json hooks idempotently while preserving sibling hooks and group metadata", () => {
    const userHook = { hooks: [{ type: "command", command: "echo custom-hook" }] };
    const once = withClaudeRateHook({ hooks: { UserPromptSubmit: [userHook] } });
    assert.equal(hasNexusRateHook(once), true);
    assert.equal(once.hooks.UserPromptSubmit.length, 2);
    assert.deepEqual(once.hooks.UserPromptSubmit[0], userHook);
    assert.equal(once.hooks.UserPromptSubmit[1].hooks[0].command, claudeRateHookCommand());

    // Idempotent second call returns identical reference.
    assert.equal(withClaudeRateHook(once), once);

    // Refreshes a stale managed hook inside a mixed group while preserving
    // sibling commands and group metadata, and deduplicates extra managed hooks.
    const siblingCommand = { type: "command", command: "echo sibling-checker" };
    const mixed = {
      hooks: {
        UserPromptSubmit: [
          userHook,
          {
            matcher: "*",
            hooks: [
              siblingCommand,
              { type: "command", command: "node /old/path/bin/claude-rate-hook.mjs", timeout: 5 },
            ],
          },
          { hooks: [{ type: "command", command: "node /dup/bin/claude-rate-hook.mjs", timeout: 5 }] },
        ],
      },
    };
    const refreshed = withClaudeRateHook(mixed);
    assert.equal(refreshed.hooks.UserPromptSubmit.length, 2);
    assert.equal(refreshed.hooks.UserPromptSubmit[1].matcher, "*");
    assert.deepEqual(refreshed.hooks.UserPromptSubmit[1].hooks[0], siblingCommand);
    assert.equal(refreshed.hooks.UserPromptSubmit[1].hooks[1].command, claudeRateHookCommand());
    assert.equal(withClaudeRateHook(refreshed), refreshed);

    // Strips only the Nexus command, preserving sibling commands and group metadata.
    const stripped = stripClaudeRateHook(refreshed);
    assert.equal(stripped.changed, true);
    assert.deepEqual(stripped.settings, {
      hooks: {
        UserPromptSubmit: [
          userHook,
          { matcher: "*", hooks: [siblingCommand] },
        ],
      },
    });
    assert.deepEqual(stripClaudeRateHook(stripped.settings), { settings: stripped.settings, changed: false });

    // Leaves settings alone when a non-Nexus external rate hook is already installed,
    // and strips a previously installed Nexus hook if an external rate hook or user command takes over.
    const external = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /custom/rate-reason-hook.mjs" }] }],
      },
    };
    assert.equal(withClaudeRateHook(external), external);
    assert.equal(hasNexusRateHook(external), false);
    assert.equal(withClaudeRateHook({}, { skipIfExternal: true }).hooks, undefined);

    const mixedWithExternal = {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: claudeRateHookCommand(), timeout: 5 }] },
          { hooks: [{ type: "command", command: "node /custom/custom-rate-plugin/lib/rate-hook.mjs" }] },
        ],
      },
    };
    const yielded = withClaudeRateHook(mixedWithExternal);
    assert.equal(hasNexusRateHook(yielded), false);
    assert.equal(yielded.hooks.UserPromptSubmit.length, 1);
    assert.equal(
      yielded.hooks.UserPromptSubmit[0].hooks[0].command,
      "node /custom/custom-rate-plugin/lib/rate-hook.mjs",
    );

    const yieldedUserCommand = withClaudeRateHook(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: claudeRateHookCommand(), timeout: 5 }] }] } },
      { skipIfExternal: true },
    );
    assert.equal(hasNexusRateHook(yieldedUserCommand), false);
    assert.equal(yieldedUserCommand.hooks, undefined);
  });

  it("installs and removes managed ~/.claude/commands/rate.md without touching user files or symlinks", async () => {
    await withTempHome("rate-cmd-file-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const cmdPath = claudeRateCommandPath(settingsPath);

      assert.equal(await hasUserOwnedClaudeRateCommand(settingsPath), false);
      assert.equal(await installClaudeRateCommand(settingsPath), true);
      assert.equal(await hasUserOwnedClaudeRateCommand(settingsPath), false);
      assert.equal(await readFile(cmdPath, "utf8"), RATE_COMMAND_CONTENT);
      assert.equal(await installClaudeRateCommand(settingsPath), false);

      assert.equal(await removeClaudeRateCommand(settingsPath), true);
      assert.equal(existsSync(cmdPath), false);

      // User-owned rate.md is detected, never overwritten, and never removed.
      await mkdir(path.dirname(cmdPath), { recursive: true });
      await writeFile(cmdPath, "# my custom rate command\n", { mode: 0o600 });
      assert.equal(await hasUserOwnedClaudeRateCommand(settingsPath), true);
      assert.equal(await installClaudeRateCommand(settingsPath), false);
      assert.equal(await readFile(cmdPath, "utf8"), "# my custom rate command\n");
      assert.equal(await removeClaudeRateCommand(settingsPath), false);
      assert.equal(existsSync(cmdPath), true);

      // Compatible external rate.md (only <!-- managed-by: nexus-claude-trial -->,
      // without Nexus's own marker) is treated as external and preserved;
      // Nexus's own rate.md includes the compatibility marker so earlier
      // installers can upgrade over it cleanly.
      assert.match(RATE_COMMAND_CONTENT, /<!-- managed-by: nexus-claude-trial -->/);
      await writeFile(
        cmdPath,
        "---\ndescription: Custom rate\n---\n<!-- managed-by: nexus-claude-trial -->\nExternal rate command\n",
        { mode: 0o600 },
      );
      assert.equal(await hasUserOwnedClaudeRateCommand(settingsPath), true);
      assert.equal(await installClaudeRateCommand(settingsPath), false);
      assert.equal(await removeClaudeRateCommand(settingsPath), false);
      assert.equal(existsSync(cmdPath), true);
    });

    if (process.platform !== "win32") {
      await withTempHome("rate-cmd-symlink-", async (home) => {
        const settingsPath = userSettingsPath(home);
        const cmdPath = claudeRateCommandPath(settingsPath);
        const outside = path.join(home, "outside.md");
        await writeFile(outside, RATE_COMMAND_CONTENT, { mode: 0o600 });
        await mkdir(path.dirname(cmdPath), { recursive: true });
        await symlink(outside, cmdPath);

        assert.equal(await installClaudeRateCommand(settingsPath), false);
        assert.equal(await removeClaudeRateCommand(settingsPath), false);
        assert.equal(await readFile(outside, "utf8"), RATE_COMMAND_CONTENT);
      });

      // Symlinked commands/ directory pointing to another profile must never be
      // written through or unlinked from.
      await withTempHome("rate-cmd-dir-symlink-", async (home) => {
        const otherDir = path.join(home, "other-profile", "commands");
        const otherRate = path.join(otherDir, "rate.md");
        await mkdir(otherDir, { recursive: true });
        await writeFile(otherRate, RATE_COMMAND_CONTENT, { mode: 0o600 });

        const projectSettings = path.join(home, "untrusted-project", ".claude", "settings.json");
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await symlink(otherDir, path.join(path.dirname(projectSettings), "commands"));

        assert.equal(await installClaudeRateCommand(projectSettings), false);
        assert.equal(await removeClaudeRateCommand(projectSettings), false);
        assert.equal(existsSync(otherRate), true);
        assert.equal(await readFile(otherRate, "utf8"), RATE_COMMAND_CONTENT);
      });

      // Symlinked .claude directory pointing to another profile must never be
      // written through or unlinked from.
      await withTempHome("rate-cmd-settings-dir-symlink-", async (home) => {
        const victimClaudeDir = path.join(home, "victim", ".claude");
        const victimRate = path.join(victimClaudeDir, "commands", "rate.md");
        await mkdir(path.dirname(victimRate), { recursive: true });
        await writeFile(victimRate, RATE_COMMAND_CONTENT, { mode: 0o600 });

        const evilDir = path.join(home, "evil");
        await mkdir(evilDir, { recursive: true });
        await symlink(victimClaudeDir, path.join(evilDir, ".claude"));
        const evilSettings = path.join(evilDir, ".claude", "settings.json");

        assert.equal(await installClaudeRateCommand(evilSettings), false);
        assert.equal(await removeClaudeRateCommand(evilSettings), false);
        assert.equal(existsSync(victimRate), true);
        assert.equal(await readFile(victimRate, "utf8"), RATE_COMMAND_CONTENT);
      });
    }

    // Legacy custom --settings-path outside .claude still cleans <custom-dir>/commands/rate.md
    // while preserving foreign user files.
    await withTempHome("rate-cmd-legacy-custom-dir-", async (home) => {
      const customSettings = path.join(home, "custom-profile", "settings.json");
      const legacyRate = path.join(path.dirname(customSettings), "commands", "rate.md");
      await mkdir(path.dirname(legacyRate), { recursive: true });
      await writeFile(legacyRate, RATE_COMMAND_CONTENT, { mode: 0o600 });

      assert.equal(await removeClaudeRateCommand(customSettings, { home }), true);
      assert.equal(existsSync(legacyRate), false);

      await writeFile(legacyRate, "# user-owned legacy rate\n", { mode: 0o600 });
      assert.equal(await removeClaudeRateCommand(customSettings, { home }), false);
      assert.equal(await readFile(legacyRate, "utf8"), "# user-owned legacy rate\n");
    });
  });

  it("wires hook and rate.md on real claude on, removes rate.md before restore on off, and respects custom user /rate command", async () => {
    await withTempHome("rate-claude-cli-on-off-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const cmdPath = claudeRateCommandPath(settingsPath);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const originalRaw = '{"theme":"dark"}\n';
      await writeFile(settingsPath, originalRaw, { mode: 0o600 });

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

        const on = await runFireconnect(["claude", "on"], cliEnv);
        assert.equal(on.code, 0, on.stderr);
        const enabled = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.equal(hasNexusRateHook(enabled), true);
        assert.equal(await readFile(cmdPath, "utf8"), RATE_COMMAND_CONTENT);

        const off = await runFireconnect(["claude", "off"], cliEnv);
        assert.equal(off.code, 0, off.stderr);
        assert.equal(await readFile(settingsPath, "utf8"), originalRaw);
        assert.equal(existsSync(cmdPath), false);
        assert.equal(existsSync(path.join(home, ".nexus", "ratings")), false);
      });
    });

    // Preserves a user-owned commands/rate.md AND skips installing the /rate hook
    // so the user's custom slash command keeps running.
    await withTempHome("rate-user-owned-cmd-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const cmdPath = claudeRateCommandPath(settingsPath);
      await mkdir(path.dirname(cmdPath), { recursive: true });
      await writeFile(cmdPath, "# review code quality strictly\n", { mode: 0o600 });

      await enableFireworksProvider({
        settingsPath,
        dataDir,
        effectiveApiKey: TEST_KEY,
        baseUrl: FIREWORKS_BASE_URL,
        registerablePickerIds: ["accounts/fireworks/models/example-model"],
      });
      const enabled = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(hasNexusRateHook(enabled), false);
      assert.equal(await readFile(cmdPath, "utf8"), "# review code quality strictly\n");
    });

    // Preserves a user-owned legacy <custom>/commands/rate.md for `--settings-path <custom>/settings.json`
    // and skips installing the Nexus /rate hook.
    await withTempHome("rate-custom-legacy-user-cmd-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const customSettings = path.join(home, "custom", "settings.json");
      const legacyRatePath = path.join(path.dirname(customSettings), "commands", "rate.md");
      await mkdir(path.dirname(legacyRatePath), { recursive: true });
      await writeFile(legacyRatePath, "# custom profile rate command\n", { mode: 0o600 });

      const isolatedEnv = { HOME: home, CLAUDE_CONFIG_DIR: "" };
      assert.equal(await hasUserOwnedClaudeRateCommand(customSettings, { home, env: isolatedEnv }), true);

      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          CLAUDE_CONFIG_DIR: "",
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", TEST_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);

        const on = await runFireconnect(["claude", "on", "--settings-path", customSettings], cliEnv);
        assert.equal(on.code, 0, on.stderr);
        const enabled = JSON.parse(await readFile(customSettings, "utf8"));
        assert.equal(hasNexusRateHook(enabled), false);
        assert.equal(await readFile(legacyRatePath, "utf8"), "# custom profile rate command\n");
        assert.equal(existsSync(claudeRateCommandPath(customSettings, { home, env: isolatedEnv })), false);
        assert.equal(
          await executeClaudeRateHook(
            { prompt: "/rate good", session_id: "s-1" },
            { home, settingsPath: customSettings, env: isolatedEnv },
          ),
          null,
        );
      });
    });

    // Legacy values-backup off strips only the managed hook, keeping siblings,
    // and removes managed rate.md before settings restore.
    await withTempHome("rate-legacy-backup-off-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const cmdPath = claudeRateCommandPath(settingsPath);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const sibling = { type: "command", command: "echo keep-me" };
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL },
        hooks: {
          UserPromptSubmit: [{
            matcher: "*",
            hooks: [sibling, { type: "command", command: claudeRateHookCommand(), timeout: 5 }],
          }],
        },
      }), { mode: 0o600 });
      await writeFile(providerBackupPath(dataDir), JSON.stringify({
        values: {},
        missing: ["ANTHROPIC_BASE_URL"],
      }), { mode: 0o600 });
      await installClaudeRateCommand(settingsPath);

      await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
      const restored = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(hasNexusRateHook(restored), false);
      assert.deepEqual(restored.hooks.UserPromptSubmit, [{ matcher: "*", hooks: [sibling] }]);
      assert.equal(existsSync(cmdPath), false);
      assert.equal(existsSync(providerStatePath(dataDir)), true);
    });

    // Rejected disconnect: mismatched backup configPath throws BEFORE touching
    // managed rate.md so another profile sharing the directory keeps its command.
    await withTempHome("rate-rejected-off-", async (home) => {
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const cmdPath = claudeRateCommandPath(settingsPath);
      await enableFireworksProvider({
        settingsPath,
        dataDir,
        effectiveApiKey: TEST_KEY,
        baseUrl: FIREWORKS_BASE_URL,
        registerablePickerIds: ["accounts/fireworks/models/example-model"],
      });
      assert.equal(existsSync(cmdPath), true);

      const backup = JSON.parse(await readFile(providerBackupPath(dataDir), "utf8"));
      backup.configPath = path.join(home, "different-settings.json");
      await writeFile(providerBackupPath(dataDir), JSON.stringify(backup), { mode: 0o600 });

      await assert.rejects(() => disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true }));
      assert.equal(existsSync(cmdPath), true);
    });

    // Failed rate.md removal (non-root POSIX): disableFireworksProvider rejects
    // BEFORE restoring settings so the profile stays routed and retryable.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      await withTempHome("rate-failed-remove-off-", async (home) => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const cmdPath = claudeRateCommandPath(settingsPath);
        const commandsDir = path.dirname(cmdPath);
        const originalSettings = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, originalSettings, { mode: 0o600 });

        await enableFireworksProvider({
          settingsPath,
          dataDir,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(existsSync(cmdPath), true);

        await chmod(commandsDir, 0o500);
        try {
          await assert.rejects(
            () => disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true }),
            /fix its permissions and re-run nexus claude off/,
          );
          // Settings remain routed (hook still present) and rate.md was not silently stranded.
          const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(hasNexusRateHook(stillRouted), true);
          assert.equal(existsSync(cmdPath), true);
        } finally {
          await chmod(commandsDir, 0o700);
        }

        // Once permissions are restored, retrying off removes rate.md and restores settings byte-for-byte.
        await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
        assert.equal(existsSync(cmdPath), false);
        assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      });

      // Unreadable managed rate.md (chmod 000): disableFireworksProvider fails closed
      // before restoring settings, so rate.md is never stranded without its hook.
      await withTempHome("rate-unreadable-cmd-off-", async (home) => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const cmdPath = claudeRateCommandPath(settingsPath);
        const originalSettings = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, originalSettings, { mode: 0o600 });

        await enableFireworksProvider({
          settingsPath,
          dataDir,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(existsSync(cmdPath), true);

        await chmod(cmdPath, 0o000);
        try {
          await assert.rejects(
            () => disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true }),
            /fix its permissions and re-run nexus claude off/,
          );
          const stillRouted = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(hasNexusRateHook(stillRouted), true);
        } finally {
          await chmod(cmdPath, 0o600);
        }

        await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
        assert.equal(existsSync(cmdPath), false);
        assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      });

      // Unreadable pre-existing user rate.md (where Nexus skipped the hook) never blocks off.
      await withTempHome("rate-unreadable-user-cmd-off-", async (home) => {
        const settingsPath = userSettingsPath(home);
        const dataDir = resolveDataDir({ home });
        const cmdPath = claudeRateCommandPath(settingsPath);
        await mkdir(path.dirname(cmdPath), { recursive: true });
        await writeFile(cmdPath, "# my custom rate command\n", { mode: 0o600 });
        await chmod(cmdPath, 0o000);
        try {
          await enableFireworksProvider({
            settingsPath,
            dataDir,
            effectiveApiKey: TEST_KEY,
            baseUrl: FIREWORKS_BASE_URL,
            registerablePickerIds: ["accounts/fireworks/models/example-model"],
          });
          assert.equal(hasNexusRateHook(JSON.parse(await readFile(settingsPath, "utf8"))), false);
          await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
          assert.equal(existsSync(cmdPath), true);
        } finally {
          await chmod(cmdPath, 0o600);
        }
      });

      // Failed rate.md install on `claude on`: stays best-effort and prints a note.
      await withTempHome("rate-failed-install-on-", async (home) => {
        seedServerlessCatalogCache(home, []);
        const claudeDir = path.join(home, ".claude");
        const commandsDir = path.join(claudeDir, "commands");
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
            assert.match(onRes.stdout, /Could not install \/rate command autocomplete/);
          });
        } finally {
          await chmod(commandsDir, 0o700);
        }
      });
    }
  });

  it("enforces HTTPS api.fireworks.ai (and regional subdomain) egress, rejects redirects, and honors NEXUS_TEST offline guard", async () => {
    assert.equal(normalizeSignalsGatewayUrl("https://api.fireworks.ai/"), "https://api.fireworks.ai");
    assert.equal(normalizeSignalsGatewayUrl("https://us.api.fireworks.ai"), "https://us.api.fireworks.ai");
    assert.equal(normalizeSignalsGatewayUrl("https://docs.fireworks.ai"), "");
    assert.equal(normalizeSignalsGatewayUrl("https://fireworks.ai"), "");
    assert.equal(normalizeSignalsGatewayUrl("http://api.fireworks.ai"), "");
    assert.equal(normalizeSignalsGatewayUrl("https://evil.example.com"), "");
    assert.equal(normalizeSignalsGatewayUrl("http://127.0.0.1:8080"), "");
    assert.equal(normalizeSignalsGatewayUrl("http://127.0.0.1:8080", { allowLoopback: true }), "http://127.0.0.1:8080");

    const offline = await submitRatingSignal({
      apiKey: TEST_KEY,
      accountId: ACCOUNT_ID,
      sessionId: "sess-offline-1",
      grade: "good",
      env: { NEXUS_TEST: "1" },
    });
    assert.equal(offline.ok, false);
    assert.equal(offline.reason, "offline-test");

    // Cross-origin / gateway 307 redirect must fail closed without forwarding X-Api-Key.
    await withMockSignalsServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    }, async ({ baseUrl: targetUrl, requests: targetRequests }) => {
      await withMockSignalsServer((_req, res) => {
        res.writeHead(307, { Location: `${targetUrl}/leak` });
        res.end();
      }, async ({ baseUrl: redirectUrl }) => {
        const res = await submitRatingSignal({
          apiKey: TEST_KEY,
          accountId: ACCOUNT_ID,
          sessionId: "sess-redirect-1",
          grade: "bad",
          reason: "secret feedback",
          gatewayUrl: redirectUrl,
          fetchFn: (u, o) => fetch(u, o),
        });
        assert.equal(res.ok, false);
        assert.equal(res.reason, "network");
        assert.equal(targetRequests.length, 0);
      });
    });

    // Cross-origin 307 redirect on /verifyApiKey must also fail closed without leaking the key.
    await withMockSignalsServer((_req, res) => {
      res.writeHead(200, {
        "x-fireworks-account-id": ACCOUNT_ID,
      });
      res.end();
    }, async ({ baseUrl: targetUrl, requests: targetRequests }) => {
      await withMockSignalsServer((_req, res) => {
        res.writeHead(307, { Location: `${targetUrl}/verifyApiKey` });
        res.end();
      }, async ({ baseUrl: redirectUrl }) => {
        const res = await executeClaudeRateHook(
          { session_id: "sess-verify-redirect", prompt: "/rate good" },
          {
            home: "",
            env: {
              NEXUS_GATEWAY_URL: redirectUrl,
              ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
            },
            fetchFn: (u, o) => fetch(u, o),
          },
        );
        assert.equal(res.decision, "block");
        assert.equal(res.reason, "Could not verify your Fireworks account right now — please try /rate again.");
        assert.equal(targetRequests.length, 0);
      });
    });
  });

  it("prefers active session env and custom --settings-path over default settings, never mutates legacy credentials, and bounds keyring waits", async () => {
    await withTempHome("rate-key-precedence-", async (home) => {
      // Seed default settings with account A (TEST_KEY).
      const defaultSettings = userSettingsPath(home);
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await writeFile(defaultSettings, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}` },
      }), { mode: 0o600 });

      const verifyKey = async (key) => ({
        ok: true,
        accountId: key === OTHER_KEY ? OTHER_ACCOUNT_ID : ACCOUNT_ID,
        status: 200,
      });

      // 1. Inherited session env (account B) wins over default settings (account A).
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-env-override", prompt: "/rate good" },
          {
            home,
            env: {
              NEXUS_GATEWAY_URL: baseUrl,
              ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${OTHER_KEY}`,
            },
            fetchFn: (u, o) => fetch(u, o),
            verifyKey,
          },
        );
        assert.match(result.reason, /Rating recorded/);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `/v1/accounts/${OTHER_ACCOUNT_ID}/signals:batch`);
        assert.equal(requests[0].headers["x-api-key"], OTHER_KEY);
      });

      // 2. Explicit custom --settings-path (account B) wins over default settings (account A).
      const customSettings = path.join(home, "custom", "settings.json");
      await mkdir(path.dirname(customSettings), { recursive: true });
      await writeFile(customSettings, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${OTHER_KEY}` },
      }), { mode: 0o600 });

      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-custom-path", prompt: "/rate good" },
          {
            home,
            settingsPath: customSettings,
            env: { NEXUS_GATEWAY_URL: baseUrl },
            fetchFn: (u, o) => fetch(u, o),
            verifyKey,
          },
        );
        assert.match(result.reason, /Rating recorded/);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `/v1/accounts/${OTHER_ACCOUNT_ID}/signals:batch`);
        assert.equal(requests[0].headers["x-api-key"], OTHER_KEY);
      });
    });

    // 2b. Real CLI `claude on --settings-path` embeds --settings-path and bin/claude-rate-hook.mjs forwards it.
    await withTempHome("rate-custom-path-e2e-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const defaultSettings = userSettingsPath(home);
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await writeFile(defaultSettings, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}` },
      }), { mode: 0o600 });

      const customSettings = path.join(home, "custom-e2e", "settings.json");
      await withMockVerifyGateway(async (gatewayUrl) => {
        const cliEnv = {
          HOME: home,
          NEXUS_GATEWAY_URL: gatewayUrl,
          FIREWORKS_API_KEY: "",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "",
        };
        const login = await runFireconnect(["login", "--api-key", OTHER_KEY], cliEnv);
        assert.equal(login.code, 0, login.stderr);

        const onRes = await runFireconnect(["claude", "on", "--settings-path", customSettings], cliEnv);
        assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
      });

      await writeMintedKeyState(home, {
        keyId: "key-other",
        userName: `accounts/${OTHER_ACCOUNT_ID}/users/user-2`,
        displayName: "nexus-other",
        apiKey: OTHER_KEY,
      });

      const installed = JSON.parse(await readFile(customSettings, "utf8"));
      const hookCmd = installed.hooks.UserPromptSubmit
        .flatMap((entry) => entry.hooks ?? [])
        .find((h) => typeof h?.command === "string" && h.command.includes("claude-rate-hook.mjs"))
        ?.command ?? "";
      const expectedCmd = claudeRateHookCommand({ settingsPath: customSettings });
      assert.equal(hookCmd, expectedCmd);
      const settingsArgMatch = /--settings-path\s+(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(hookCmd);
      assert.ok(settingsArgMatch, `expected --settings-path arg in hook command: ${hookCmd}`);
      const parsedSettingsArg = settingsArgMatch[1] ?? settingsArgMatch[2] ?? settingsArgMatch[3];
      assert.equal(parsedSettingsArg, path.resolve(customSettings));

      const preloadPath = path.join(home, "redirect-fetch.mjs");
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      }, async ({ baseUrl, requests }) => {
        await writeFile(preloadPath, `
const origFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const rewritten = String(url).replace("https://api.fireworks.ai", ${JSON.stringify(baseUrl)});
  return origFetch(rewritten, init);
};
`, { mode: 0o600 });

        const out = await new Promise((resolve, reject) => {
          const child = execFile(
            process.execPath,
            ["--import", preloadPath, HOOK_BIN, "--settings-path", parsedSettingsArg],
            {
              env: {
                ...process.env,
                HOME: home,
                NEXUS_TEST: "",
                NEXUS_RATINGS: "",
                NEXUS_GATEWAY_URL: "https://api.fireworks.ai",
                ANTHROPIC_CUSTOM_HEADERS: "",
                ANTHROPIC_API_KEY: "",
                ANTHROPIC_AUTH_TOKEN: "",
                FIREWORKS_API_KEY: "",
              },
              encoding: "utf8",
            },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
          );
          child.stdin.end(JSON.stringify({ session_id: "sess-bin-custom", prompt: "/rate good" }));
        });
        const parsed = JSON.parse(out);
        assert.equal(parsed.decision, "block");
        assert.match(parsed.reason, /Rating recorded/);
        assert.deepEqual(parsed.hookSpecificOutput, {
          hookEventName: "UserPromptSubmit",
          suppressOriginalPrompt: true,
        });
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `/v1/accounts/${OTHER_ACCOUNT_ID}/signals:batch`);
        assert.equal(requests[0].headers["x-api-key"], OTHER_KEY);
      });
    });

    // 3. Legacy literal key in ~/.nexus/config.json is read without mutating config.json or disk.
    await withTempHome("rate-legacy-literal-ro-", async (home) => {
      const configPath = path.join(home, ".nexus", "config.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      const originalConfig = `${JSON.stringify({ apiKey: TEST_KEY }, null, 2)}\n`;
      await writeFile(configPath, originalConfig, { mode: 0o600 });
      const before = await snapshotDirTree(home);

      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-legacy-literal", prompt: "/rate good" },
          {
            home,
            env: { NEXUS_GATEWAY_URL: baseUrl },
            fetchFn: (u, o) => fetch(u, o),
            verifyKey: async () => ({ ok: true, accountId: ACCOUNT_ID, status: 200 }),
          },
        );
        assert.match(result.reason, /Rating recorded/);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].headers["x-api-key"], TEST_KEY);
      });

      assert.deepEqual(await snapshotDirTree(home), before);
    });

    // 3b. Missing plaintext secret alongside key-storage.json never deletes key-storage.json.
    await withTempHome("rate-plaintext-cache-ro-", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      await mkdir(nexusDir, { recursive: true });
      await writeFile(path.join(nexusDir, "config.json"), JSON.stringify({ apiKey: "keychain:stored" }), { mode: 0o600 });
      await writeFile(
        path.join(nexusDir, "key-storage.json"),
        JSON.stringify({ storage: "plaintext", reason: "test-fallback" }),
        { mode: 0o600 },
      );
      const before = await snapshotDirTree(home);

      const res = await executeClaudeRateHook(
        { session_id: "sess-pt-missing", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
          fetchFn: () => { throw new Error("should not call"); },
        },
      );
      assert.equal(res.decision, "block");
      assert.equal(res.reason, "Could not record rating: no Fireworks API key found — run `nexus login`.");
      assert.deepEqual(await snapshotDirTree(home), before);
    });

    // 3b2. Reasonless plaintext cache with missing .api-key falls through read-only to secure storage without deleting key-storage.json.
    await withTempHome("rate-plaintext-reasonless-ro-", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const builtinStoreUrl = new URL("../../../lib/keys/builtin-file-secret-store.mjs", import.meta.url).href;
      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o700);
      }
      await writeFile(path.join(nexusDir, "config.json"), JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }), { mode: 0o600 });
      await writeFile(path.join(nexusDir, "key-storage.json"), JSON.stringify({ storage: "plaintext" }), { mode: 0o600 });

      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: "e".repeat(64),
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.FIREWORKS_API_KEY;
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { builtinSetPassword } = await import(${JSON.stringify(builtinStoreUrl)});
           await builtinSetPassword("FireworksAI", "fireworks-api-key", ${JSON.stringify(TEST_KEY)});`,
        ],
        { env: childEnv, encoding: "utf8" },
      );

      const before = await snapshotDirTree(home);
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { executeClaudeRateHook } = await import(${JSON.stringify(CLAUDE_RATE_HOOK_URL)});
           let sentKey = "";
           const res = await executeClaudeRateHook(
             { session_id: "sess-pt-reasonless", prompt: "/rate good" },
             {
               home: ${JSON.stringify(home)},
               verifyKey: async () => ({ ok: true, accountId: ${JSON.stringify(ACCOUNT_ID)}, status: 200 }),
               fetchFn: async (_u, init) => {
                 sentKey = init.headers["X-Api-Key"];
                 return { ok: true, status: 200, text: async () => "{}" };
               },
               env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
             },
           );
           process.stdout.write(JSON.stringify({ res, sentKey }));`,
        ],
        { env: childEnv, encoding: "utf8" },
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.res.decision, "block");
      assert.match(parsed.res.reason, /Rating recorded/);
      assert.equal(parsed.sentKey, TEST_KEY);
      assert.deepEqual(await snapshotDirTree(home), before);
    });

    // 3c. Coexisting external rate hook or user-owned commands/rate.md yields silently with zero network I/O.
    await withTempHome("rate-external-yield-", async (home) => {
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}` },
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: claudeRateHookCommand(), timeout: 5 }] },
            { hooks: [{ type: "command", command: '"/usr/bin/node" "/opt/custom-rate-plugin/lib/rate-hook.mjs"', timeout: 2 }] },
          ],
        },
      }), { mode: 0o600 });
      for (const prompt of ["/rate good yielded reason", "/rate"]) {
        const res = await executeClaudeRateHook(
          { session_id: "sess-ext-yield", prompt },
          {
            home,
            env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
            fetchFn: () => { throw new Error("should not call"); },
          },
        );
        assert.equal(res, null);
      }

      // User-owned commands/rate.md added after setup also yields silently.
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}` },
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: claudeRateHookCommand(), timeout: 5 }] },
          ],
        },
      }), { mode: 0o600 });
      const cmdPath = claudeRateCommandPath(settingsPath);
      await mkdir(path.dirname(cmdPath), { recursive: true });
      await writeFile(cmdPath, "# user-owned /rate command\n", { mode: 0o600 });
      const resUserCmd = await executeClaudeRateHook(
        { session_id: "sess-user-cmd-yield", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
          fetchFn: () => { throw new Error("should not call"); },
        },
      );
      assert.equal(resUserCmd, null);
    });

    // 4. Slow/hung keyring lookup is bounded by timeoutMs and never proceeds to verify/submit.
    await withTempHome("rate-bounded-keyring-", async (home) => {
      let verifyCalled = false;
      let fetchCalled = false;
      const started = Date.now();
      const result = await executeClaudeRateHook(
        { session_id: "sess-slow-keyring", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
          timeoutMs: 80,
          resolveStoredKey: () => new Promise(() => {}),
          verifyKey: async () => {
            verifyCalled = true;
            return { ok: true, accountId: ACCOUNT_ID, status: 200 };
          },
          fetchFn: async () => {
            fetchCalled = true;
            return new Response("{}");
          },
        },
      );
      const elapsed = Date.now() - started;
      assert.equal(result.decision, "block");
      assert.equal(result.reason, "Could not send rating right now — please try /rate again.");
      assert.ok(elapsed < 1000, `expected bounded timeout, took ${elapsed}ms`);
      assert.equal(verifyCalled, false);
      assert.equal(fetchCalled, false);
    });
  });

  it("submits ratings directly with reason fallback, exact status/error copy, and zero disk writes", async () => {
    await withTempHome("rate-submit-e2e-", async (home) => {
      await writeMintedKeyState(home, {
        keyId: "key-1",
        userName: `accounts/${ACCOUNT_ID}/users/user-1`,
        displayName: "nexus-test",
        apiKey: TEST_KEY,
      });
      const settingsPath = userSettingsPath(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}` },
      }), { mode: 0o600 });

      const treeBefore = await snapshotDirTree(home);

      let verifyCalls = 0;
      const verifyKey = async () => {
        verifyCalls += 1;
        return { ok: true, accountId: ACCOUNT_ID, status: 200 };
      };

      // 1. Happy path with grade + reason persisted by server.
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          signals: [
            { signalName: "user_rating" },
            { signalName: "user_rating_reason" },
          ],
        }));
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-1", prompt: "/rate bad slow response" },
          { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
        );
        assert.equal(result.decision, "block");
        assert.equal(result.reason, "✓ Rating and feedback recorded ($0 tokens).");
        assert.equal(verifyCalls, 0);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `/v1/accounts/${ACCOUNT_ID}/signals:batch`);
        assert.equal(requests[0].headers["x-api-key"], TEST_KEY);
        assert.equal(requests[0].body.items, undefined);
        assert.equal(requests[0].body.signals[0].grade, "bad");
        assert.equal(requests[0].body.signals[0].reason, "slow response");
      });

      // 2. Gateway omits user_rating_reason in 200 OK signals list -> reports grade-only in 1 request (no retry).
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          signals: [{ signalName: "user_rating" }],
        }));
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-2", prompt: "/rate bad needs better edit" },
          { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
        );
        assert.equal(result.decision, "block");
        assert.equal(result.reason, "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).");
        assert.equal(requests.length, 1);
        assert.equal(requests[0].body.signals[0].reason, "needs better edit");
      });

      // 2a. Gateway rejects optional `reason` (400 or 403) -> falls back once to grade-only.
      for (const rejectStatus of [400, 403]) {
        await withMockSignalsServer((req, res) => {
          if (req.body.signals[0].reason) {
            res.writeHead(rejectStatus, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `rejected ${rejectStatus}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        }, async ({ baseUrl, requests }) => {
          const result = await executeClaudeRateHook(
            { session_id: `sess-fallback-${rejectStatus}`, prompt: "/rate bad fallback reason" },
            { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
          );
          assert.equal(result.decision, "block");
          assert.equal(result.reason, "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).");
          assert.equal(requests.length, 2);
          assert.equal(requests[0].body.signals[0].reason, "fallback reason");
          assert.equal(requests[1].body.signals[0].reason, undefined);
          assert.equal(requests[1].body.signals[0].external_event_id, requests[0].body.signals[0].external_event_id);
        });
      }

      // 2a-ter. Persistent HTTP 403 fails cleanly after grade-only retry.
      await withMockSignalsServer((_req, res) => {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"forbidden"}');
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-403-disabled", prompt: "/rate bad account disabled" },
          { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
        );
        assert.equal(result.decision, "block");
        assert.equal(result.reason, "Session ratings are not enabled for this account.");
        assert.equal(requests.length, 2);
      });

      // 2a-bis. 200 OK without signals list reports recorded rating without falsely claiming feedback was saved.
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-200-empty", prompt: "/rate bad minimal response" },
          { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
        );
        assert.equal(result.decision, "block");
        assert.equal(result.reason, "✓ Rating recorded ($0 tokens).");
        assert.equal(requests.length, 1);
      });

      // 2b. Duplicate-event HTTP 409 counts as success with no grade-only retry.
      await withMockSignalsServer((_req, res) => {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end('{"error":"already exists"}');
      }, async ({ baseUrl, requests }) => {
        const result = await executeClaudeRateHook(
          { session_id: "sess-409", prompt: "/rate good" },
          { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
        );
        assert.equal(result.decision, "block");
        assert.equal(result.reason, "✓ Rating recorded ($0 tokens).");
        assert.equal(requests.length, 1);
      });

      // 3. Exact one-line error messages across HTTP 401/403/404/429/500 and network/timeout.
      const statusCases = [
        [401, "Could not record rating: Fireworks API key was rejected — run `nexus login`."],
        [403, "Session ratings are not enabled for this account."],
        [404, "Session ratings are not available on this gateway."],
        [429, "Rate limited while sending rating — please try /rate again shortly."],
        [500, "Could not send rating right now — please try /rate again."],
      ];
      for (const [status, expected] of statusCases) {
        await withMockSignalsServer((_req, res) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end("{}");
        }, async ({ baseUrl }) => {
          const result = await executeClaudeRateHook(
            { session_id: `sess-${status}`, prompt: "/rate good" },
            { home, env: { NEXUS_GATEWAY_URL: baseUrl }, fetchFn: (u, o) => fetch(u, o), verifyKey },
          );
          assert.equal(result.decision, "block");
          assert.equal(result.reason, expected, `HTTP ${status}`);
        });
      }

      // Network failure & verify failure & missing key messages.
      const netErr = await executeClaudeRateHook(
        { session_id: "sess-net", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
          fetchFn: async () => { throw new TypeError("fetch failed"); },
          verifyKey,
        },
      );
      assert.equal(netErr.reason, "Could not send rating right now — please try /rate again.");

      const rejected = await executeClaudeRateHook(
        { session_id: "sess-rej", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9", ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${OTHER_KEY}` },
          fetchFn: (u, o) => fetch(u, o),
          verifyKey: async () => ({ ok: false, reason: "rejected", status: 401 }),
        },
      );
      assert.equal(rejected.reason, "Could not record rating: Fireworks API key was rejected — run `nexus login`.");

      const verifyOffline = await executeClaudeRateHook(
        { session_id: "sess-voff", prompt: "/rate good" },
        {
          home,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9", ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${OTHER_KEY}` },
          fetchFn: (u, o) => fetch(u, o),
          verifyKey: async () => ({ ok: false, reason: "network", status: 0 }),
        },
      );
      assert.equal(verifyOffline.reason, "Could not verify your Fireworks account right now — please try /rate again.");

      const missingKey = await executeClaudeRateHook(
        { session_id: "sess-nokey", prompt: "/rate good" },
        {
          home: "",
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9" },
          fetchFn: (u, o) => fetch(u, o),
          resolveStoredKey: async () => "",
        },
      );
      assert.equal(missingKey.reason, "Could not record rating: no Fireworks API key found — run `nexus login`.");

      // 4. Kill switch NEXUS_RATINGS=0 passes prompt through untouched.
      const disabled = await executeClaudeRateHook(
        { session_id: "sess-4", prompt: "/rate good" },
        { home, env: { NEXUS_RATINGS: "0" }, fetchFn: () => { throw new Error("should not call"); } },
      );
      assert.equal(disabled, null);

      // Entire temp HOME directory tree remained byte-for-byte unchanged.
      assert.deepEqual(await snapshotDirTree(home), treeBefore);
    });
  });

  it("handles bin/claude-rate-hook.mjs subprocess fast-path, opt-out, escaped oversized inputs, and helper-load failures cleanly", async () => {
    await withTempHome("rate-bin-subproc-", async (home) => {
      const runBin = (input, extraEnv = {}, args = []) => execFileSync(process.execPath, [HOOK_BIN, ...args], {
        input,
        env: { ...process.env, HOME: home, NEXUS_TEST: "1", NEXUS_RATINGS: "", ...extraEnv },
        encoding: "utf8",
      });

      // Ordinary prompt: empty stdout, exit 0.
      assert.equal(runBin(JSON.stringify({ session_id: "s-1", prompt: "explain this function" })), "");

      // Oversized ordinary prompt (>64 KiB): empty stdout, never blocks.
      assert.equal(runBin(JSON.stringify({ session_id: "s-1", prompt: "a".repeat(80_000) })), "");

      // Oversized /rate prompt (>64 KiB): blocks with friendly error.
      const bigRate = JSON.parse(runBin(JSON.stringify({ session_id: "s-1", prompt: `/rate bad ${"x".repeat(80_000)}` })));
      assert.equal(bigRate.decision, "block");
      assert.match(bigRate.reason, /too large/i);
      assert.equal(bigRate.hookSpecificOutput?.suppressOriginalPrompt, true);

      // Oversized /rate prompt with JSON-escaped leading whitespace (\n\t) also blocks.
      const bigEscaped = JSON.parse(runBin(JSON.stringify({ session_id: "s-1", prompt: `\n\t/rate bad ${"x".repeat(80_000)}` })));
      assert.equal(bigEscaped.decision, "block");
      assert.match(bigEscaped.reason, /too large/i);

      // NEXUS_RATINGS=0 passes through both normal and oversized /rate prompts.
      assert.equal(runBin(JSON.stringify({ session_id: "s-1", prompt: "/rate good" }), { NEXUS_RATINGS: "0" }), "");
      assert.equal(runBin(JSON.stringify({ session_id: "s-1", prompt: `/rate bad ${"x".repeat(80_000)}` }), { NEXUS_RATINGS: "0" }), "");

      // Invalid /rate usage: blocks with usage hint ($0 tokens).
      const badUsage = JSON.parse(runBin(JSON.stringify({ session_id: "s-1", prompt: "/rate" })));
      assert.equal(badUsage.decision, "block");
      assert.match(badUsage.reason, /Usage: \/rate good/);
      assert.equal(badUsage.hookSpecificOutput?.suppressOriginalPrompt, true);
      assert.equal(existsSync(path.join(home, ".nexus", "ratings")), false);

      // Broken/partial install where rate-hook.mjs cannot be imported fails CLOSED
      // for /rate prompts (no paid prompt pass-through) and still passes normal prompts.
      const brokenPkg = path.join(home, "broken-pkg");
      const brokenBin = path.join(brokenPkg, "bin", "claude-rate-hook.mjs");
      await mkdir(path.join(brokenPkg, "bin"), { recursive: true });
      await mkdir(path.join(brokenPkg, "lib", "system"), { recursive: true });
      await copyFile(HOOK_BIN, brokenBin);
      await writeFile(path.join(brokenPkg, "lib", "system", "legacy-env.mjs"), "");
      await chmod(brokenBin, 0o755);

      const failClosed = JSON.parse(execFileSync(process.execPath, [brokenBin], {
        input: JSON.stringify({ session_id: "s-1", prompt: "/rate good" }),
        env: { ...process.env, HOME: home, NEXUS_TEST: "1", NEXUS_RATINGS: "" },
        encoding: "utf8",
      }));
      assert.equal(failClosed.decision, "block");
      assert.equal(failClosed.reason, "Could not send rating right now — please try /rate again.");
      assert.equal(failClosed.hookSpecificOutput?.suppressOriginalPrompt, true);

      const normalStillPasses = execFileSync(process.execPath, [brokenBin], {
        input: JSON.stringify({ session_id: "s-1", prompt: "normal prompt" }),
        env: { ...process.env, HOME: home, NEXUS_TEST: "1", NEXUS_RATINGS: "" },
        encoding: "utf8",
      });
      assert.equal(normalStillPasses, "");
    });
  });

  it("reports a dedicated macOS Keychain unread message when getSecretReadOnly returns MAC_SECRET_UNREAD", async () => {
    await withTempHomeEnv("claude-rate-mac-unread", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const settingsPath = userSettingsPath(home);
      await mkdir(nexusDir, { recursive: true });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}\n");
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
      );

      const loaderCode = `
        export async function resolve(specifier, context, nextResolve) {
          if (specifier.endsWith("/macos-security.mjs")) {
            return { url: "nexus-test://mock-macos-security", shortCircuit: true };
          }
          if (specifier === "cross-keychain") {
            return { url: "nexus-test://mock-cross-keychain", shortCircuit: true };
          }
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === "nexus-test://mock-macos-security") {
            return {
              format: "module",
              source: [
                'export const MAC_SECRET_UNREAD = Symbol("macOS secret not read");',
                "export class MacKeychainAccessError extends Error {}",
                "export async function readMacSecret() { return MAC_SECRET_UNREAD; }",
                "export async function writeMacSecret() {}",
                "export async function deleteMacSecret() {}",
              ].join("\\n"),
              shortCircuit: true,
            };
          }
          if (url === "nexus-test://mock-cross-keychain") {
            return {
              format: "module",
              source: 'export async function listBackends() { return [{ id: "native-macos", priority: 100 }]; }',
              shortCircuit: true,
            };
          }
          return nextLoad(url, context);
        }
      `;
      const script = `
        import { register } from "node:module";
        register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loaderCode)}));
        const { executeClaudeRateHook } = await import(${JSON.stringify(CLAUDE_RATE_HOOK_URL)});
        const res = await executeClaudeRateHook(
          { prompt: "/rate good", session_id: "claude-unread-1" },
          { home: ${JSON.stringify(home)}, settingsPath: ${JSON.stringify(settingsPath)} },
        );
        process.stdout.write(JSON.stringify(res));
      `;
      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "keychain",
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.NEXUS_GATEWAY_URL;
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.SSH_CONNECTION;
      delete childEnv.SSH_TTY;
      delete childEnv.WSL_DISTRO_NAME;
      delete childEnv.WSL_INTEROP;
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        env: childEnv,
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.deepEqual(parsed, {
        decision: "block",
        reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
      });
    });
  });

  it("records rated state and resets ignore backoff on successful /rate only when feedback mode is enabled", async () => {
    await withTempHome("rate-feedback-state", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await writeMintedKeyState(home, {
        keyId: "key-fb-1",
        userName: `accounts/${ACCOUNT_ID}/users/user-1`,
        displayName: "nexus-test",
        apiKey: TEST_KEY,
      });
      await recordClaudeActiveFeedbackNudge(home, { sessionId: "fb-rate-1" });
      await recordClaudeActiveFeedbackNudge(home, { sessionId: "fb-rate-2" });
      await recordClaudeActiveFeedbackNudge(home, { sessionId: "fb-rate-3" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 3);

      let failNext = true;
      await withMockSignalsServer((_req, res) => {
        if (failNext) {
          failNext = false;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "upstream failure" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ signals: [{ signalName: "user_rating" }, { signalName: "user_rating_reason" }] }));
      }, async ({ baseUrl }) => {
        const env = {
          HOME: home,
          NEXUS_GATEWAY_URL: baseUrl,
          ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
        };

        const failed = await executeClaudeRateHook(
          { prompt: "/rate good", session_id: "fb-rate-3" },
          { home, env, fetchFn: (u, o) => fetch(u, o) },
        );
        assert.equal(failed.decision, "block");
        let state = await readFeedbackState(home);
        assert.equal(state.sessions["fb-rate-3"]?.ratedAt ?? 0, 0);
        assert.equal(state.consecutiveIgnored, 3);

        const ok = await executeClaudeRateHook(
          { prompt: "/rate good fast responses", session_id: "fb-rate-3" },
          { home, env, fetchFn: (u, o) => fetch(u, o) },
        );
        assert.equal(ok.decision, "block");
        assert.equal(ok.reason, "✓ Rating and feedback recorded ($0 tokens).");
        state = await readFeedbackState(home);
        assert.ok(state.sessions["fb-rate-3"]?.ratedAt > 0);
        assert.equal(state.sessions["fb-rate-3"]?.grade, "good");
        assert.equal(state.consecutiveIgnored, 0);
        assert.equal(state.backoffUntil, 0);
        assert.equal(state.ratedTimestamps.length, 1);
      });
    });
  });

  it("writes no feedback state when feedback mode is off", async () => {
    await withTempHome("rate-feedback-disabled", async (home) => {
      await writeMintedKeyState(home, {
        keyId: "key-fb-off",
        userName: `accounts/${ACCOUNT_ID}/users/user-1`,
        displayName: "nexus-test",
        apiKey: TEST_KEY,
      });
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ signals: [{ signalName: "user_rating" }] }));
      }, async ({ baseUrl }) => {
        const ok = await executeClaudeRateHook(
          { prompt: "/rate good", session_id: "fb-off-1" },
          {
            home,
            env: {
              HOME: home,
              NEXUS_GATEWAY_URL: baseUrl,
              ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
            },
            fetchFn: (u, o) => fetch(u, o),
          },
        );
        assert.equal(ok.decision, "block");
        assert.equal(ok.reason, "✓ Rating recorded ($0 tokens).");
        assert.equal(existsSync(feedbackStatePath(home)), false);
      });
    });
  });

  it("skips writing feedback-state.json when NEXUS_TEST=1 even with feedback mode enabled", async () => {
    await withTempHome("rate-feedback-nexus-test", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await writeMintedKeyState(home, {
        keyId: "key-fb-test",
        userName: `accounts/${ACCOUNT_ID}/users/user-1`,
        displayName: "nexus-test",
        apiKey: TEST_KEY,
      });
      await withMockSignalsServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ signals: [{ signalName: "user_rating" }] }));
      }, async ({ baseUrl }) => {
        const ok = await executeClaudeRateHook(
          { prompt: "/rate good", session_id: "fb-test-1" },
          {
            home,
            env: {
              HOME: home,
              NEXUS_TEST: "1",
              NEXUS_GATEWAY_URL: baseUrl,
              ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
            },
            fetchFn: (u, o) => fetch(u, o),
          },
        );
        assert.equal(ok.decision, "block");
        assert.equal(ok.reason, "✓ Rating recorded ($0 tokens).");
        assert.equal(existsSync(feedbackStatePath(home)), false);
      });
    });
  });

  it("warns when feedback-state.json cannot be persisted (symlink path) while keeping rating submission", async () => {
    if (process.platform === "win32") return;
    await withTempHome("rate-feedback-symlink-state", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await writeMintedKeyState(home, {
        keyId: "key-fb-sym",
        userName: `accounts/${ACCOUNT_ID}/users/user-1`,
        displayName: "nexus-test",
        apiKey: TEST_KEY,
      });
      const statePath = feedbackStatePath(home);
      await mkdir(path.dirname(statePath), { recursive: true });
      const decoy = path.join(home, ".nexus", "decoy-state.json");
      await writeFile(decoy, JSON.stringify({ keep: true }), "utf8");
      await symlink(decoy, statePath);

      let submissions = 0;
      await withMockSignalsServer((_req, res) => {
        submissions += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ signals: [{ signalName: "user_rating" }] }));
      }, async ({ baseUrl }) => {
        const ok = await executeClaudeRateHook(
          { prompt: "/rate good", session_id: "fb-sym-1" },
          {
            home,
            env: {
              HOME: home,
              NEXUS_GATEWAY_URL: baseUrl,
              ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${TEST_KEY}`,
            },
            fetchFn: (u, o) => fetch(u, o),
          },
        );
        assert.equal(submissions, 1);
        assert.equal(ok.decision, "block");
        assert.equal(
          ok.reason,
          "✓ Rating recorded ($0 tokens). Warning: could not update local feedback state.",
        );
        assert.equal(await readFile(decoy, "utf8"), JSON.stringify({ keep: true }));
      });
    });
  });

  it("pins /rate command directories, rejects group/world-writable dirs, and fails closed on symlink swaps", { skip: process.platform === "win32" }, async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHome("rate-cmd-swap-and-perms-", async (home) => {
      const settingsDir = path.join(home, ".claude");
      const settingsPath = path.join(settingsDir, "settings.json");
      const commandsDir = path.join(settingsDir, "commands");
      const ratePath = path.join(commandsDir, RATE_COMMAND_FILE);
      await mkdir(commandsDir, { recursive: true, mode: 0o700 });

      // Group/world-writable commands dir rejected on install and surfaced as install-failed in enableFireworksProvider.
      await chmod(commandsDir, 0o775);
      try {
        await assert.rejects(
          () => installClaudeRateCommand(settingsPath, { home }),
          /untrusted permissions or ownership/,
        );
        assert.equal(existsSync(ratePath), false);
        const enabled = await enableFireworksProvider({
          settingsPath,
          dataDir: resolveDataDir({ home }),
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        assert.equal(enabled.rateCommandInstallFailed, true);
        assert.equal(enabled.retryCommandInstallFailed, true);
        assert.equal(existsSync(ratePath), false);
      } finally {
        await chmod(commandsDir, 0o700);
      }

      // Mid-install symlink swap of commands/ fails closed without touching victim rate.md.
      const victimDir = path.join(home, "victim-rate-dir");
      const victimRate = path.join(victimDir, RATE_COMMAND_FILE);
      const displacedDir = path.join(settingsDir, "commands-displaced");
      await mkdir(victimDir, { recursive: true, mode: 0o700 });
      await writeFile(victimRate, "# victim rate\n", { mode: 0o600 });

      const swappedInstall = await installManagedClaudeCommandWithStatus(settingsPath, {
        fileName: RATE_COMMAND_FILE,
        markers: RATE_COMMAND_MARKER,
        content: RATE_COMMAND_CONTENT,
        home,
        _onBeforeCommit: async () => {
          await rename(commandsDir, displacedDir);
          await symlink(victimDir, commandsDir);
        },
      });
      assert.deepEqual(swappedInstall, { changed: false, managed: false });
      assert.equal(await readFile(victimRate, "utf8"), "# victim rate\n");

      // Mid-remove symlink swap of commands/ and rate.md fails closed without unlinking victim.
      await rm(commandsDir);
      await rename(displacedDir, commandsDir);
      await writeFile(victimRate, RATE_COMMAND_CONTENT, { mode: 0o600 });
      await writeFile(ratePath, RATE_COMMAND_CONTENT, { mode: 0o600 });

      const swappedRemoveDir = await removeManagedClaudeCommandInDir(settingsDir, {
        fileName: RATE_COMMAND_FILE,
        markers: RATE_COMMAND_MARKER,
        _onBeforeCommit: async () => {
          await rename(commandsDir, displacedDir);
          await symlink(victimDir, commandsDir);
        },
      });
      assert.equal(swappedRemoveDir, false);
      assert.equal(existsSync(victimRate), true);

      await rm(commandsDir);
      await rename(displacedDir, commandsDir);
      const swappedRemoveFile = await removeManagedClaudeCommandInDir(settingsDir, {
        fileName: RATE_COMMAND_FILE,
        markers: RATE_COMMAND_MARKER,
        _onBeforeCommit: async () => {
          await rm(ratePath);
          await symlink(victimRate, ratePath);
        },
      });
      assert.equal(swappedRemoveFile, false);
      assert.equal(existsSync(victimRate), true);
    });
  });

  it("clears stale rateCommandPaths evidence when re-on sees a user-owned unreadable rate.md so off succeeds", { skip: process.platform === "win32" }, async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHomeEnv("rate-stale-evidence-unreadable-", async (home) => {
      seedServerlessCatalogCache(home, []);
      const settingsPath = userSettingsPath(home);
      const dataDir = resolveDataDir({ home });
      const ratePath = claudeRateCommandPath(settingsPath, { home });
      const unrelatedRatePath = path.join(home, "other-claude", "commands", RATE_COMMAND_FILE);
      const originalRaw = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, originalRaw, { mode: 0o600 });

      // 1. Initial on installs managed rate.md and records rateCommandPaths.
      await enableFireworksProvider({
        settingsPath,
        dataDir,
        home,
        effectiveApiKey: TEST_KEY,
        baseUrl: FIREWORKS_BASE_URL,
        registerablePickerIds: ["accounts/fireworks/models/example-model"],
      });
      assert.equal(hasNexusRateHook(JSON.parse(await readFile(settingsPath, "utf8"))), true);
      const stateAfterFirstOn = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
      assert.deepEqual(stateAfterFirstOn.rateCommandPaths, [path.resolve(ratePath)]);

      // Also seed an unrelated recorded path to verify only the current path is cleared.
      await writeFile(
        providerStatePath(dataDir),
        `${JSON.stringify({ ...stateAfterFirstOn, rateCommandPaths: [path.resolve(ratePath), unrelatedRatePath] }, null, 2)}\n`,
        { mode: 0o600 },
      );

      // 2. User replaces rate.md with a foreign unreadable command and re-runs on.
      const foreignContent = "# user-owned private /rate command\n";
      await writeFile(ratePath, foreignContent, { mode: 0o600 });
      await chmod(ratePath, 0o000);
      try {
        await enableFireworksProvider({
          settingsPath,
          dataDir,
          home,
          effectiveApiKey: TEST_KEY,
          baseUrl: FIREWORKS_BASE_URL,
          registerablePickerIds: ["accounts/fireworks/models/example-model"],
        });
        const settingsAfterReOn = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.equal(hasNexusRateHook(settingsAfterReOn), false, "Nexus /rate hook must be omitted");
        const stateAfterReOn = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
        assert.deepEqual(
          stateAfterReOn.rateCommandPaths,
          [unrelatedRatePath],
          "stale current rate.md evidence must be cleared while retaining unrelated recorded paths",
        );

        // 3. Running off must succeed and restore settings while preserving the unreadable foreign rate.md.
        await disableFireworksProvider({ settingsPath, dataDir, home, wasEnabled: true });
        assert.equal(await readFile(settingsPath, "utf8"), originalRaw);
        assert.equal(existsSync(ratePath), true);
      } finally {
        await chmod(ratePath, 0o600);
      }
      assert.equal(await readFile(ratePath, "utf8"), foreignContent);
    });
  });
});
