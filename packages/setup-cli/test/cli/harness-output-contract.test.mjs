import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { runCli, seedKeychainConfig, withTempHome } from "../helpers.mjs";
import {
  LOCAL_ONLY_NOTE,
  printClaudeModelManagementHints,
  printClaudeModelActivationHint,
  printCodexRestartHint,
  printDeepseekRestartHint,
  printModelsAdded,
  printOpenCodeRestartHint,
  printPiRestartHint,
} from "../../lib/cli/messages.mjs";
import { symbols } from "../../lib/ui/style.mjs";
import { writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { shellQuote } from "../../lib/harness/context.mjs";

function nonemptyLines(output) {
  return output.split("\n").map((line) => line.trim()).filter(Boolean);
}

describe("compact harness command output", () => {
  it("prints concise Claude model management commands", () => {
    const lines = [];
    const original = console.log;
    console.log = (line = "") => lines.push(String(line));
    try {
      printClaudeModelManagementHints();
    } finally {
      console.log = original;
    }
    const output = lines.join("\n");
    assert.match(output, /Manage models/);
    assert.match(output, /nexus model list/);
    // `nexus claude <flag>` and `nexus claude on <flag>` are both
    // valid; the hints print the shorter form.
    assert.match(output, /nexus claude --model <id>/);
    // FireRouter stays discoverable via --model help, not a standing hint row.
    assert.doesNotMatch(output, /--model firerouter/);
    assert.doesNotMatch(output, /--opus|--interactive/);
    assert.doesNotMatch(output, /Also in your model list/);
  });

  it("strips control characters from model ids it prints", () => {
    const lines = [];
    const original = console.log;
    console.log = (line = "") => lines.push(String(line));
    try {
      printModelsAdded(["example\n\u001b[32m✓ forged line", "glm-latest"]);
    } finally {
      console.log = original;
    }
    // Styling may wrap the line in SGR codes (FORCE_COLOR); the model ids
    // themselves must carry no control characters.
    assert.equal(lines.length, 1);
    const plain = lines[0].replace(/\u001b\[[0-9;]*m/g, "");
    assert.doesNotMatch(plain, /[\u0000-\u001f\u007f-\u009f]/);
    assert.match(plain, /glm-latest/);
  });

  it("prints the two FireRouter model-list cases", () => {
    const lines = [];
    const original = console.log;
    console.log = (line = "") => lines.push(String(line));
    try {
      printModelsAdded([
        "accounts/fireworks/routers/glm-latest",
        "accounts/fireworks/routers/firerouter",
      ]);
      printModelsAdded(["accounts/fireworks/routers/glm-latest"]);
      printClaudeModelActivationHint();
      printCodexRestartHint();
      printPiRestartHint();
      printDeepseekRestartHint();
      printOpenCodeRestartHint();
    } finally {
      console.log = original;
    }
    assert.equal(lines[0], "Also in your model list: glm-latest, firerouter");
    assert.equal(lines[1], "Also in your model list: glm-latest");
    assert.equal(lines[2], "Restart Claude Code to use the new setup.");
    assert.match(lines[3], /Quit & reopen the ChatGPT app/);
    assert.match(lines[4], /hide threads from other providers/);
    assert.match(lines[4], /OpenAI threads stay on OpenAI/);
    assert.match(lines[4], /^ {2}codex fork <id> -c model_provider="fireworks-ai"/m);
    assert.doesNotMatch(lines[4], /codex resume/);
    assert.equal(lines[5], "Restart Pi to use the new setup.");
    assert.equal(lines[6], "Restart DeepSeek Harness to use the new setup.");
    assert.equal(lines[7], "Restart OpenCode to use the new setup.");
  });

  it("tells Codex off users how to reopen ChatGPT app threads started on Fireworks", () => {
    const lines = [];
    const original = console.log;
    console.log = (line = "") => lines.push(String(line));
    try {
      printCodexRestartHint({ resume: false });
    } finally {
      console.log = original;
    }
    assert.match(lines[0], /Quit & reopen the ChatGPT app/);
    assert.equal(lines[1], "Start Codex again to use the new setup.");
    assert.equal(
      lines[2],
      "Your Fireworks threads are still saved. To reopen them, run `nexus codex on` again.",
    );
    assert.doesNotMatch(lines.join("\n"), /codex resume/);
  });

  it("prints outcome, FireRouter help, and one apply action for routine on", async () => {
    await withTempHome("compact-on-", async (home) => {
      await seedKeychainConfig(home, "fw_compact_output_key");
      const result = await runCli(
        ["opencode", "on", "--model", "deepseek-v4-flash"],
        {
          home,
          env: {
            ANTHROPIC_API_KEY: "",
          },
        },
      );
      assert.equal(result.code, 0, result.stderr);
      const lines = nonemptyLines(result.stdout);
      // Success line, local-only note, restart hint — no FireRouter advertisement.
      assert.equal(lines.length, 3, result.stdout);
      assert.match(lines[0], /OpenCode → Fireworks · deepseek-v4-flash/);
      assert.equal(lines[1], LOCAL_ONLY_NOTE);
      assert.equal(lines[2], "Restart OpenCode to use the new setup.");
      assert.doesNotMatch(result.stdout, /Next →|Revert anytime|Tip:|API key written/);
      assert.doesNotMatch(result.stdout, /FireRouter/);
    });
  });

  it("does not claim FireRouter is on when only registered in the catalog", async () => {
    await withTempHome("compact-catalog-only-", async (home) => {
      const result = await (await runCli(["login", "--api-key", "fw_compact_output_key"], {
          home,
          env: {
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "sk-ant-configured",
          },
        }), await runCli(["opencode", "on"], {
          home,
          env: {
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "sk-ant-configured",
          },
        }));
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /OpenCode → Fireworks · auto/);
      // A plain `on` never advertises FireRouter — even with a key present.
      assert.doesNotMatch(result.stdout, /FireRouter/);
    });
  });

  it("rejects a firerouter model selection with no connected output", async () => {
    await withTempHome("compact-firerouter-", async (home) => {
      const result = await runCli(
        ["opencode", "on", "--model", "firerouter"],
        {
          home,
          env: {
            FIREWORKS_API_KEY: "fw_compact_output_key",
            ANTHROPIC_API_KEY: "sk-ant-configured",
          },
        },
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /--model firerouter is no longer supported/);
      assert.doesNotMatch(result.stdout, /OpenCode → Fireworks/);
    });
  });

  it("warns that --routing-preference is deprecated and connects without it", async () => {
    await withTempHome("compact-routing-pref-", async (home) => {
      await seedKeychainConfig(home, "fw_compact_output_key");
      const result = await runCli(
        ["opencode", "on", "--routing-preference", "balanced"],
        { home },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stderr,
        /--routing-preference is deprecated and has no effect\. Set effort in your harness instead\./,
      );
      const lines = nonemptyLines(result.stdout);
      assert.equal(lines.length, 3, result.stdout);
      assert.match(lines[0], /OpenCode → Fireworks · auto/);
      assert.doesNotMatch(result.stdout, /Routing:/);
    });
  });

  it("shows the Sonnet pin hint on `claude on` until both slots are pinned, without changing slots", async () => {
    await withTempHome("compact-claude-slot-hint-", async (home) => {
      const env = { FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" };
      const login = await runCli(["login", "--api-key", "fw_compact_output_key"], { home, env });
      assert.equal(login.code, 0, login.stderr);
      const settingsPath = path.join(home, ".claude", "settings.json");
      const hint = "Sonnet and subagent slots use Claude's defaults. If your account has no Sonnet "
        + "credential, pin them: `nexus claude --sonnet auto --subagent auto`";

      const plain = await runCli(["claude", "on"], { home, env });
      assert.equal(plain.code, 0, plain.stderr);
      assert.ok(plain.stdout.includes(hint), plain.stdout);
      const plainEnv = JSON.parse(await readFile(settingsPath, "utf8")).env;
      assert.equal(plainEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined);
      assert.equal(plainEnv.CLAUDE_CODE_SUBAGENT_MODEL, undefined);

      const pinned = await runCli(["claude", "on", "--sonnet", "auto", "--subagent", "auto"], { home, env });
      assert.equal(pinned.code, 0, pinned.stderr);
      assert.doesNotMatch(pinned.stdout, /Sonnet credential/);
      const pinnedEnv = JSON.parse(await readFile(settingsPath, "utf8")).env;
      assert.match(pinnedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, /^auto/);
      assert.match(pinnedEnv.CLAUDE_CODE_SUBAGENT_MODEL, /^auto/);

      // A plain re-`on` keeps the pins, so the hint stays gone.
      const again = await runCli(["claude", "on"], { home, env });
      assert.equal(again.code, 0, again.stderr);
      assert.doesNotMatch(again.stdout, /Sonnet credential/);

      const partial = await runCli(["claude", "on", "--subagent", "native"], { home, env });
      assert.equal(partial.code, 0, partial.stderr);
      assert.ok(
        partial.stdout.includes("The subagent slot uses Claude's default. If your account has no Sonnet "
          + "credential, pin it: `nexus claude --subagent auto`"),
        partial.stdout,
      );

      // A custom settings file gets a pin command that targets that same file.
      const customPath = path.join(home, "work", "settings.json");
      const custom = await runCli(["claude", "on", "--settings-path", customPath], { home, env });
      assert.equal(custom.code, 0, custom.stderr);
      assert.ok(custom.stdout.includes(`--settings-path ${shellQuote(customPath)}\``), custom.stdout);
    });
  });

  it("uses Claude default tier slots when BYOK is configured without explicit flags", async () => {
    await withTempHome("compact-claude-byok-", async (home) => {
      await writeGlobalConfig(home, { anthropicApiKey: "sk-ant-configured" });
      const result = await (await runCli(["login", "--api-key", "fw_compact_output_key"], {
          home,
          env: {
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "",
          },
        }), await runCli(["claude", "on"], {
          home,
          env: {
            FIREWORKS_API_KEY: "",
            ANTHROPIC_API_KEY: "",
          },
        }));
      assert.equal(result.code, 0, result.stderr);
      const lines = nonemptyLines(result.stdout);
      assert.equal(lines[0], `${symbols.ok} Claude Code → Fireworks · auto`);
      assert.equal(lines[1], LOCAL_ONLY_NOTE);
      assert.match(result.stdout, /Model picker/);
      assert.match(result.stdout, /Anthropic model slots.*unchanged/);
      assert.match(result.stdout, /Fireworks catalog.*appended/);
      assert.doesNotMatch(result.stdout, /Opus\s+→/);
      assert.doesNotMatch(result.stdout, /FireRouter is on/);
      assert.doesNotMatch(result.stdout, /no Anthropic key found/);
      assert.match(result.stdout, /Restart Claude Code to use the new setup/);
    });
  });

  it("rejects Codex firerouter selections, bare and compound", async () => {
    await withTempHome("compact-codex-firerouter-", async (home) => {
      for (const model of ["firerouter", "firerouter/sol"]) {
        const result = await (await runCli(["login", "--api-key", "fw_compact_output_key"], {
            home,
            env: {
              FIREWORKS_API_KEY: "",
              ANTHROPIC_API_KEY: "sk-ant-configured",
            },
          }), await runCli(["codex", "on", "--model", model], {
            home,
            env: {
              FIREWORKS_API_KEY: "",
              ANTHROPIC_API_KEY: "sk-ant-configured",
            },
          }));
        assert.notEqual(result.code, 0, model);
        assert.match(result.stderr, /is no longer supported/, model);
        assert.doesNotMatch(result.stdout, /Codex → Fireworks/, model);
      }
    });
  });

  it("keeps Azure output to outcome, endpoint, and apply action", async () => {
    await withTempHome("compact-azure-", async (home) => {
      await writeGlobalConfig(home, {
        azure: { baseUrl: "https://demo.services.ai.azure.com", apiKey: "az_demo" },
      });
      const result = await runCli(
        [
          "opencode", "on", "--azure",
          "--base-url", "https://demo.services.ai.azure.com",
        ],
        { home, env: { FIREWORKS_API_KEY: "" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const lines = nonemptyLines(result.stdout);
      assert.equal(lines.length, 4, result.stdout);
      assert.match(lines[0], /OpenCode → Fireworks on Microsoft Foundry · FW-GLM-5.2/);
      assert.equal(lines[1], LOCAL_ONLY_NOTE);
      assert.match(lines[2], /Endpoint: https:\/\/demo\.services\.ai\.azure\.com\/openai\/v1/);
      assert.equal(lines[3], "Restart OpenCode to use the new setup.");
      assert.match(result.stdout, /openai\/v1\n\nRestart OpenCode/);
    });
  });
});
