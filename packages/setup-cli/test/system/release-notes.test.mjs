import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  formatReleaseNotes,
  printReleaseNotesAfterUpgrade,
  readReleaseNotes,
  RELEASE_NOTES_STATE_RELATIVE_PATH,
  releaseNotesForRange,
} from "../../lib/system/release-notes.mjs";
import { IS_WINDOWS, runCli } from "../helpers.mjs";

function captureOutput() {
  let text = "";
  return {
    output: {
      write(chunk) {
        text += chunk;
      },
    },
    text() {
      return text;
    },
  };
}

describe("release notes", () => {
  it("formats the approved v0.9 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.9.0");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /Fireworks-hosted WebSearch MCP for eligible accounts/);
    assert.match(formatted, /Fireworks Responses API/);
    assert.match(formatted, /Kimi models accept image inputs/);
    assert.match(formatted, /GLM models remain text-only/);
    assert.match(formatted, /coding-focused catalog/);
    assert.match(formatted, /custom enterprise SSO support/);
    assert.doesNotMatch(formatted, /when Claude routing is enabled/);
    assert.doesNotMatch(formatted, /FirePass|BYOK|Legacy --router|all harnesses/i);
  });

  it("formats the v0.9.1 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.9.1");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /Keep Claude Code connected/);
    assert.match(formatted, /upgrade in place/);
    assert.match(formatted, /Claude model preferences/);
    assert.match(formatted, /baked API keys/);
    assert.doesNotMatch(formatted, /Bugbot|argv|fetchFailed|patchUpdateCache|fireconnect status|libsecret/i);
  });

  it("formats the v0.9.8 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.9.8");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.9\.8/);
    assert.match(formatted, /`fireconnect claude-desktop on`/);
    assert.match(formatted, /`fireconnect claude-desktop mcp sync`/);
    assert.match(formatted, /--subagent deepseek-flash-latest/);
    assert.match(formatted, /`fireconnect configure --openai-api-key sk-\.\.\.`/);
    assert.match(formatted, /Fixed: `fireconnect claude --model <id>` could report success without adding the model/);
    assert.match(formatted, /New: `fireconnect models`, a shortcut for `fireconnect model list`/);
    assert.match(formatted, /`fireconnect codex on` or `fireconnect deepseek on`/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /safeguards|AUTO_MODE_SERVER|launchd|shim|Bugbot|Lean/i);
  });

  it("formats the v0.9.9 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.9.9");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.9\.9/);
    assert.match(formatted, /Codex starts on FireRouter/);
    assert.match(formatted, /MCP servers and ChatGPT app connectors work in Codex/);
    assert.match(formatted, /Rotate your Fireworks key without breaking a harness/);
    assert.doesNotMatch(formatted, /claude live|on --model <id>|Code tab/);
    assert.match(formatted, /Claude Code no longer takes `--anthropic-api-key`/);
    assert.match(formatted, /`fireconnect configure --unset openai-api-key` and `--unset anthropic-api-key`/);
    assert.match(formatted, /`fireconnect configure --provider fireworks`/);
    assert.match(formatted, /OpenCode v2 lists your Fireworks models/);
    assert.match(formatted, /OpenCode's `\/models` no longer lists routers like `glm-latest` twice/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /\b(supports_search_tool|requires_openai_auth|launchd|shim|plist|standalone|lsof|Bugbot|Lean)\b/i);
  });

  it("formats the v0.10.0 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.10.0");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.10\.0/);
    assert.match(formatted, /FireConnect is now Nexus CLI\. The command is `nexus`/);
    assert.match(formatted, /Environment variables are now `NEXUS_\*` \(`FIRECONNECT_\*` still works\)/);
    assert.match(formatted, /FireRouter is retired/);
    assert.match(formatted, /FireRouter routes are no longer supported\. Use `--model auto` instead/);
    assert.match(formatted, /`nexus auto --providers fireworks`/);
    assert.match(formatted, /`nexus auto --reset` restores the default/);
    assert.match(formatted, /Claude Desktop works on Linux/);
    // Keep the notes simple: no placeholder harness commands.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
  });

  it("lists the current package version first", async () => {
    const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    const releases = await readReleaseNotes();
    assert.equal(releases[0].version, version);
  });

  it("formats the v0.12.12 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.12");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.12/);
    assert.deepEqual(release, {
      version: "0.12.12",
      highlights: [
        "Models: Explicit model flags such as `--model` and Claude Code's `--sonnet` now accept models enabled on your Fireworks account even if they aren't tagged for coding. Running `on` again keeps an eligible pin. Automatic picks and `nexus model list` still use the coding catalog. In Codex, a Fireworks model outside that catalog needs tool calling: without it, `nexus codex on --model` refuses the pin and the model doesn't appear in the picker.",
        "Codex: In the `/model` picker, a GPT model missing from the ChatGPT plan model list Codex last saved now says \"Billed by Fireworks: your ChatGPT plan doesn't include this model.\" Other GPT rows, and rows Nexus can't check against that list, keep their usual description. Billing and routing are unchanged.",
        "Codex: `nexus codex on` no longer reports success while leaving Codex with no Fireworks models when it can't load the Fireworks model list and has no usable saved copy. It stops with an error instead and leaves your Codex configuration unchanged, so you can run the same command again in a moment.",
        "Claude Code: In Nexus Auto sessions, the dismissible `/rate good|bad` tip now appears only while Feedback Mode is on (`nexus feedback on`), and at most once a day, during one random hour between 9am and 6pm local time. Manual `/rate` still works anytime. In `nexus feedback --json`, `cadence.rateTipWindowStartHour`, `cadence.rateTipWindowEndHour`, `window.rateTipShownToday` and `window.rateTipWindowHour` (once today's hour is picked) replace `cadence.rateTipIntervalMinutes` and `window.rateTipRemainingMs`.",
      ],
      improvements: [
        "Claude Code live usage meter: When a call's requested model and token counts arrive in separate records with the same request ID, the meter now links them, so Ultra-fast estimates track `nexus claude usage` more closely. Priced and unpriced calls for the same model stay in one row when a published rate is known.",
      ],
    });
    assert.deepEqual(releaseNotesForRange(releases, "0.12.11", "0.12.12").map((entry) => entry.version), ["0.12.12"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.11 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.11");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.11/);
    assert.deepEqual(release, {
      version: "0.12.11",
      highlights: [
        "Claude Code 2.1.287 or newer: Fixed the Nexus mod failing to load on startup, which restores the Ultra-fast activation banner, `/ultrafast-demo`, Feedback Mode surveys, and the `/rate good|bad` tip.",
        "Claude Code: `/rate` no longer echoes `Original prompt: /rate ...` above the input line after submitting a rating, usage hint, or error.",
        "Pi on Linux: `nexus pi` now recognizes the root-owned distro-packaged Pi launcher at `/usr/bin/pi` (or `/bin/pi` when `/bin` links to `/usr/bin`), such as on Arch/Omarchy, without running `pi`. When `pi` is found through an unverified or relative `PATH` entry, the error now says so unless an earlier trust or managed-launcher check triggers first.",
        "Usage and status line: Cached Google list rates count toward combined totals in `nexus claude usage` and its live meter, which flags models with unpriced calls. The Claude Code status line marks Google estimates with `~$` and shows known spend plus `+ n/a` when some calls are unpriced. If none are priced or that partial total won't fit, it shows `cost n/a`. Codex usage uses the reported serving model's rate instead of a Google estimate when a serving model is found (showing `n/a` if that model has no rate). The demo's debug view labels published list-price estimates.",
        "Usage pricing: On Pro-family plans, usage reports and live meters for Claude Code and Codex now estimate explicit Ultra-fast pins at the Ultra-fast rate, and use the base rate only when the transcript identifies an automatic Ultra-fast drop. Calls without a recorded requested model keep the Ultra-fast rate.",
      ],
      improvements: [],
    });
    assert.deepEqual(releaseNotesForRange(releases, "0.12.10", "0.12.11").map((entry) => entry.version), ["0.12.11"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.10 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.10");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.10/);
    assert.match(formatted, /Also improved:/);
    assert.deepEqual(release, {
      version: "0.12.10",
      highlights: [
        "Models: Provider models your Fireworks account can route (Claude, GPT and Gemini, including models on your own provider keys) now appear in harness pickers and in `nexus model list` under `PROVIDER MODELS`, and `--model` accepts them. Claude Desktop keeps its current lineup. Plans limited to Nexus Auto still show only Auto.",
        "Models: Pin Gemini 4 Neon with `--model gemini-4-neon` in any harness, and route Nexus Auto through Google Vertex with `nexus auto --providers fireworks,vertex` (`--providers vertex` alone uses Vertex only). Then run your harness's `on` command again, such as `nexus claude on`, to apply it; Claude Desktop picks it up on its own. Both run through your Fireworks key, with no Google credential needed. Cursor can't carry the Auto provider choice.",
        "Claude Code 2.1.287 or newer: New `nexus feedback on` turns on short Good/Bad surveys every few turns in Nexus Auto sessions, pausing after 4 answers in a rolling hour (`--cooldown <minutes>` changes the window). Surveys need the Nexus mod that `nexus claude on` installs, and each answer sends the rating with its session ID to Fireworks, like `/rate`. `nexus feedback off` turns them off and `nexus feedback status` shows the current state. Nexus Auto sessions also show a dismissible `/rate good|bad` tip at most once an hour; `NEXUS_RATE_REMINDER=0` hides the tip and the surveys.",
        "Claude Code: `nexus claude on` and `nexus update` add a `/retry` command that asks Claude to re-check and redo its last response, with optional guidance (`/retry focus on the failing test`). `nexus claude off` and `nexus uninstall` remove it, and a `retry.md` command of your own is left alone.",
      ],
      improvements: [
        "Company SSO: New keys expire after 7 days, and `nexus status` shows the date when Fireworks reports it. Keys for Nexus accounts are limited to Nexus. If Nexus can't verify your account, sign-in leaves your existing key in place.",
        "Expired keys: `nexus login` offers to replace a key it knows has expired when verification fails. `nexus logout` no longer asks to revoke a key it knows has already expired.",
        "Codex on macOS: `nexus codex on` reads the model list from a Homebrew-installed Codex instead of falling back to a short fixed GPT list. If Nexus gets no model list because an installed Codex fails its ownership or permission checks, it says the GPT models shown may be out of date.",
        "Pi: On plans limited to Nexus Auto, when Pi's default model is Auto, Pi's `/model` picker now shows only Auto for Fireworks instead of models the plan would refuse.",
        "OpenCode: Signing in no longer reports a failed key sync when OpenCode already uses your current Fireworks key.",
        "OpenCode: Removing a saved Anthropic or OpenAI key (`nexus auto --unset`, `nexus configure --unset` or `nexus logout`) also removes its copies from OpenCode model rows whose endpoint you edited. If OpenCode's settings can't be updated, the key is still removed from Nexus, and running the same command again once they can be finishes the cleanup.",
        "Codex: Automatic upgrades keep your custom `model_catalog_json` and the model you picked from it, instead of switching the picker back to Nexus's generated catalog.",
        "Help: `nexus <command> <subcommand> --help`, such as `nexus codex status --help`, now shows that command's help instead of another command's.",
      ],
    });
    const heading = formatted.indexOf("\nAlso improved:\n");
    assert.ok(heading > 0, "rendered notes have an Also improved heading");
    for (const item of release.highlights) {
      const at = formatted.indexOf(`\u2022 ${item}`);
      assert.ok(at > 0 && at < heading, `highlight renders above Also improved: ${item}`);
    }
    for (const item of release.improvements) {
      assert.ok(formatted.indexOf(`\u2022 ${item}`) > heading, `improvement renders below Also improved: ${item}`);
    }
    assert.deepEqual(releaseNotesForRange(releases, "0.12.9", "0.12.10").map((entry) => entry.version), ["0.12.10"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.9 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.9");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.9/);
    assert.match(formatted, /Also improved:/);
    assert.deepEqual(release, {
      version: "0.12.9",
      highlights: [
        "Claude Code: `nexus claude usage` snapshots (`--last-n`, `--plain`, `--verbose`) split their totals into Fireworks-billed, billed by your provider (BYOK, Bedrock), and combined, so you can compare the Fireworks share with your Fireworks dashboard. `--json` reports the split as `billingTotals`. The live meter still shows the combined total only.",
        "Claude Code: Add `--nexus-only` to `nexus claude usage` to keep only sessions that Nexus's status line recorded in the last 90 days; a session resumed after its record expires is recorded again. Sessions run with your own status line have no record and are left out. `--json` reports which sessions the report covers in `scope`. Export `NEXUS_SESSION_RECORDS=0` before starting Claude Code to stop new records; earlier ones stay until you delete `~/.nexus/statusline-refresh/sessions`.",
        "Usage: Claude Code usage, its status line and live meter, and Codex usage price calls served on Bedrock and Foundry copies of a model at that model's list rate instead of showing `n/a`. The status line and meter list each copy separately from the direct model.",
        "Codex and ChatGPT: Switching Nexus off keeps your project trust decisions, providers you added, and unrelated config edits. A model you picked while Nexus was on is not kept. Both commands follow `CODEX_HOME` unless you pass `--home` or `--config-path`.",
      ],
      improvements: [
        "Claude Code: `nexus claude on` shows how to pin the Sonnet and subagent slots when they are left on Claude's defaults: `nexus claude --sonnet auto --subagent auto`. Pin them if your account has no Sonnet credential.",
        "Codex: Nexus recognizes Codex from its standalone installer again, so it can keep your Fireworks key in Nexus's key store. Switching back to OpenAI restores your earlier model and catalog when it can, and reconnecting offline can reuse a saved catalog.",
        "Codex security: Removing a saved key cleans it from every Nexus-managed Codex config, including inactive profiles. Personal providers are left alone, and Nexus names any file you need to clean up by hand.",
        "Pi: Nexus detects Pi from its managed installer, so `nexus pi on` works there, including before Pi's first run and when Pi's own installer put `pi` only in `~/.pi/agent/bin` and that folder is not on `PATH`. If Nexus still can't check that Pi, it says to run the command from a terminal where `pi` works instead of suggesting a second install. When Nexus disconnects Pi because of unsafe project trust settings, it keeps later edits to Pi's settings where it can, and keeps any key it cannot safely restore in its recovery backups.",
        "Models: Ultra-fast routers for coding models no longer go missing from `nexus model list` and harness pickers.",
        "Update: When the `nexus` your shell runs is an older copy that `nexus update` does not replace (an old launcher or npm link earlier on `PATH`), Nexus names that copy, and the command that removes it when its path needs no quoting, instead of offering the same update again.",
        "Pricing: `nexus model list` shows prices for DeepSeek V4.1 Flash 1214 (US), and downloaded pricing labels no longer print terminal control sequences.",
      ],
    });
    const heading = formatted.indexOf("\nAlso improved:\n");
    assert.ok(heading > 0, "rendered notes have an Also improved heading");
    for (const item of release.highlights) {
      const at = formatted.indexOf(`\u2022 ${item}`);
      assert.ok(at > 0 && at < heading, `highlight renders above Also improved: ${item}`);
    }
    for (const item of release.improvements) {
      assert.ok(formatted.indexOf(`\u2022 ${item}`) > heading, `improvement renders below Also improved: ${item}`);
    }
    assert.deepEqual(releaseNotesForRange(releases, "0.12.8", "0.12.9").map((entry) => entry.version), ["0.12.9"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.8 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.8");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.8/);
    assert.match(formatted, /Also improved:/);
    assert.deepEqual(release, {
      version: "0.12.8",
      highlights: [
        "New: `nexus factory` (or `nexus droid`) connects Factory Droid (the `droid` CLI and the Factory desktop app) with Nexus Auto as the default. Choose models in Droid with `/model`. On supported installs, Droid reads your key from Nexus's key store.",
        "VS Code Copilot: Fireworks models now show an Effort Level picker, starting on high. Nexus updates your VS Code setup when it updates. If VS Code was open, quit it and run the command the update showed (`nexus vscode`, with `--vscode-path` for a profile elsewhere).",
        "Catalog: Pro and Teams plans that allow model choice now see the Fireworks coding models and Auto routers instead of Nexus Auto only.",
        "Claude Code on Windows: Opt in with `NEXUS_CLAUDE_KEY_HELPER=1` to keep your Fireworks API key out of `settings.json`, matching macOS and Linux.",
      ],
      improvements: [
        "Claude Desktop: `nexus login` updates Claude Desktop's token across key renewals even after Desktop rewrites its settings file. Quit and reopen Claude Desktop to pick up the updated token.",
        "DeepSeek Harness: Nexus stores its provider settings and key in a dedicated `~/.dsh/nexus/profiles/nexus/` profile so other profiles do not inherit them. Open it with `nexus deepseek launch` (pass `--config-path` if you used one). If you previously set up DeepSeek with an unrecorded `--data-dir`, run `nexus deepseek on` with that `--data-dir` to migrate; if a backup is missing, remove stale keys from the old shared settings and rotate them.",
        "Pi: Nexus requires Pi's per-project trust protection before keeping or saving your Fireworks key. Existing Pi connections that fail the check are disconnected on update or key refresh; update Pi, enable project trust, and run `nexus pi on` to reconnect.",
        "OpenCode: consolidated rating into a single `/rate` command (removing `/rate-good` and `/rate-bad`) to match Claude Code and Pi.",
        "Codex: the picker reads bundled models from a trusted install without signing in, and falls back to the cached or default list if discovery fails.",
        "Uninstall: `nexus uninstall` restores recorded custom configs for Factory Droid and Hermes and names other recorded custom configs still routed through Fireworks.",
        "Security and reliability: hardened `~/.nexus` and OpenCode backup restores against symlink attacks, preserved saved POSIX permissions when restoring regular Claude Code, Codex, and OpenCode configs, and clarified that the default shell installer does not require Git.",
      ],
    });
    const heading = formatted.indexOf("\nAlso improved:\n");
    assert.ok(heading > 0, "rendered notes have an Also improved heading");
    for (const item of release.highlights) {
      const at = formatted.indexOf(`\u2022 ${item}`);
      assert.ok(at > 0 && at < heading, `highlight renders above Also improved: ${item}`);
    }
    for (const item of release.improvements) {
      assert.ok(formatted.indexOf(`\u2022 ${item}`) > heading, `improvement renders below Also improved: ${item}`);
    }
    assert.deepEqual(releaseNotesForRange(releases, "0.12.7", "0.12.8").map((entry) => entry.version), ["0.12.8"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.7 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.7");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.equal(formatted, [
      "What's new in Nexus CLI v0.12.7",
      "",
      "• Claude Code: You can now keep your Fireworks API key out of settings.json on macOS and Linux.",
      "• Codex: The experimental rating hook is now opt-in, so it no longer triggers approval prompts by default.",
    ].join("\n"));
    assert.deepEqual(releaseNotesForRange(releases, "0.12.6", "0.12.7").map((entry) => entry.version), ["0.12.7"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.6 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.6");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.6/);
    assert.deepEqual(release, {
      version: "0.12.6",
      highlights: [
        "Code cleanup and small reliability fixes.",
      ],
      improvements: [],
    });
    assert.deepEqual(releaseNotesForRange(releases, "0.12.5", "0.12.6").map((entry) => entry.version), ["0.12.6"]);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.5 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.5");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.5/);
    assert.match(formatted, /Also improved:/);
    // Keep the entry limited to the approved public summary.
    assert.deepEqual(release, {
      version: "0.12.5",
      highlights: [
        "VS Code Copilot: Fireworks models get their earlier reasoning back on every turn, which stops reasoning models from looping or repeating tool calls. Nexus updates your VS Code setup when it updates. If VS Code was open, quit it and run the command the update showed (`nexus vscode`, with `--vscode-path` for a profile elsewhere).",
        "Codex on Windows: Nexus reads the ChatGPT app's model list, so the picker can show every GPT version your account can use, not just the newest of each family.",
      ],
      improvements: [
        "Windows: `on` commands no longer show a false key self-check warning on Git Bash installs, and Nexus ignores relative folders in PATH when it looks for harness programs.",
        "Sign-in: Nexus ignores a browser callback that arrives after `nexus login` stops waiting.",
      ],
    });
    const heading = formatted.indexOf("\nAlso improved:\n");
    assert.ok(heading > 0, "rendered notes have an Also improved heading");
    for (const item of release.highlights) {
      const at = formatted.indexOf(`\u2022 ${item}`);
      assert.ok(at > 0 && at < heading, `highlight renders above Also improved: ${item}`);
    }
    for (const item of release.improvements) {
      assert.ok(formatted.indexOf(`\u2022 ${item}`) > heading, `improvement renders below Also improved: ${item}`);
    }
    assert.deepEqual(releaseNotesForRange(releases, "0.12.4", "0.12.5").map((entry) => entry.version), ["0.12.5"]);
    // Keep the notes simple: no placeholder harness commands or internals.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.4 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.4");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.4/);
    assert.match(formatted, /Also improved:/);
    // Keep the entry limited to the approved public summary.
    assert.deepEqual(release, {
      version: "0.12.4",
      highlights: [
        "The Grok Build app, Cursor's new name: connect it with `nexus cursor` or `nexus grok`. On macOS, Nexus asks you to quit Grok Build before changing its settings, as it does for Cursor.",
        "Pi: the footer shows which model Nexus Auto picked. Restart Pi after updating.",
      ],
      improvements: [
        "OpenCode: Nexus uses its own `nexus-fireworks` provider, so a Fireworks login you saved in OpenCode can't replace your Nexus key. Restart OpenCode. If OpenCode still uses the old provider or is missing models, re-run `nexus opencode on` (with `--config-path` for a config elsewhere).",
        "Pricing: usage covers Kimi K3.1 Pro and its Ultra-fast router, and published serverless models you run directly that aren't in the coding model list. Past sessions can still show the last known rate for models that leave serverless.",
      ],
    });
    // Every bullet must render, highlights above "Also improved:" and
    // improvements below it.
    const heading = formatted.indexOf("\nAlso improved:\n");
    assert.ok(heading > 0, "rendered notes have an Also improved heading");
    for (const item of release.highlights) {
      const at = formatted.indexOf(`\u2022 ${item}`);
      assert.ok(at > 0 && at < heading, `highlight renders above Also improved: ${item}`);
    }
    for (const item of release.improvements) {
      assert.ok(formatted.indexOf(`\u2022 ${item}`) > heading, `improvement renders below Also improved: ${item}`);
    }
    assert.deepEqual(releaseNotesForRange(releases, "0.12.3", "0.12.4").map((entry) => entry.version), ["0.12.4"]);
    // Only what public docs cover.
    assert.doesNotMatch(formatted, /boost/i);
    // Keep the notes simple: no placeholder harness commands or internals.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.3 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.3");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.3/);
    // Keep the entry limited to the approved public summary.
    assert.deepEqual(release, {
      version: "0.12.3",
      highlights: [
        "Code cleanup and small reliability fixes. The Claude Code status line's background price refresh always uses `api.fireworks.ai`, so a project's Claude Code settings can't send your Fireworks key to another server.",
      ],
      improvements: [],
    });
    assert.deepEqual(releaseNotesForRange(releases, "0.12.2", "0.12.3").map((entry) => entry.version), ["0.12.3"]);
    // Keep the notes simple: no placeholder harness commands or internals.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.2 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.2");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.2/);
    assert.equal(release.highlights.length, 1);
    assert.equal(release.improvements.length, 0);
    assert.match(formatted, /Code cleanup and small reliability fixes/);
    assert.deepEqual(releaseNotesForRange(releases, "0.12.1", "0.12.2").map((entry) => entry.version), ["0.12.2"]);
    // Keep the notes simple: no placeholder harness commands or internals.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.1 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.1");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.1/);
    assert.equal(release.highlights.length, 3);
    assert.equal(release.improvements.length, 0);
    assert.match(formatted, /`nexus login --force` also updates harness configs Nexus knows about at custom paths/);
    assert.match(formatted, /`nexus codex usage` prices Nexus Auto calls that ran longer than a minute/);
    assert.match(formatted, /Nexus refuses chat requests with an outdated Claude Desktop token/);
    assert.match(formatted, /restart your harnesses to load the updated settings/);
    assert.deepEqual(releaseNotesForRange(releases, "0.12.0", "0.12.1").map((entry) => entry.version), ["0.12.1"]);
    // Only what public docs cover: no Ultra-fast boost UI or plan pricing.
    assert.doesNotMatch(formatted, /boost|Pro plan|Ultra-fast/i);
    // Keep the notes simple: no placeholder harness commands or internals.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
    assert.doesNotMatch(formatted, /shim|https?:\/\/|\$\.http/i);
  });

  it("formats the v0.12.0 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.12.0");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.12\.0/);
    assert.equal(release.highlights.length, 8);
    assert.equal(release.improvements.length, 19);
    assert.match(formatted, /`nexus codex usage` reports your Codex sessions/);
    assert.match(formatted, /Fireworks now runs auto mode's safety checks on the server/);
    assert.match(formatted, /Nexus accounts sign in through the Nexus web app/);
    assert.match(formatted, /sign-in keys expire after 7 days/);
    assert.match(formatted, /the Claude Code status line warn on the last day/);
    assert.match(formatted, /`nexus login` and `nexus status` show the expiry date/);
    assert.match(formatted, /`--paste-code`/);
    assert.match(formatted, /Fireworks symbol in the Claude Code status line/);
    assert.match(formatted, /tokens per second \(TPS\)/);
    assert.match(formatted, /`us\.api\.fireworks\.ai`/);
    assert.match(formatted, /`nexus hermes` connects Hermes Agent with Nexus Auto as the default/);
    assert.doesNotMatch(formatted, /Ultra-fast/i);
    assert.match(formatted, /Codex: image generation is off by default/);
    assert.match(formatted, /Better Windows support/);
    assert.match(formatted, /`nexus uninstall` finishes removing Nexus after the CLI exits/);
    assert.match(formatted, /restart your harnesses to load the updated settings/);
    // Keep the notes simple: no placeholder harness commands.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
  });

  it("shows an upgrade from 0.11.0 only the 0.12.0 entry", async () => {
    // The 0.12.0 entry covers every change since 0.11.0, so there is no 0.11.1
    // entry: it would repeat them to everyone upgrading from 0.11.0.
    const releases = await readReleaseNotes();
    assert.equal(releases.some((release) => release.version === "0.11.1"), false);
    assert.deepEqual(releaseNotesForRange(releases, "0.11.0", "0.12.0").map((release) => release.version), ["0.12.0"]);
  });

  it("formats the v0.11.0 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.11.0");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.11\.0/);
    assert.equal(release.highlights.length, 5);
    assert.equal(release.improvements.length, 9);
    assert.match(formatted, /`nexus login` opens a new Nexus sign-in page/);
    assert.match(formatted, /New installs no longer need git or a GitHub account/);
    assert.match(formatted, /`nexus update` never installs an older version/);
    assert.match(formatted, /`auto` is labeled Nexus Auto in every harness model picker/);
    assert.match(formatted, /Codex offers `xhigh` and `max` effort on it/);
    assert.match(formatted, /show only the models your account can use/);
    assert.match(formatted, /after you switch accounts, `nexus login` refreshes the list/);
    assert.match(formatted, /Bare `nexus` now lists models in its menu/);
    assert.match(formatted, /cloud and remote agents are not supported/);
    assert.match(formatted, /Claude Desktop is now labeled Limited/);
    assert.match(formatted, /`nexus deepseek on` works with current DeepSeek Harness versions/);
    assert.match(formatted, /checks your saved Fireworks key first/);
    assert.match(formatted, /Your Fireworks key now comes only from `nexus login`/);
    assert.match(formatted, /Nexus ignores `FIREWORKS_API_KEY`/);
    assert.match(formatted, /`nexus claude-desktop mcp sync` and `on` list which connectors moved over/);
    assert.match(formatted, /`nexus logout` lists the harnesses that still hold a copy of your key/);
    assert.match(formatted, /restart your harnesses to load the updated settings/);
    // Keep the notes simple: no placeholder harness commands.
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /\u2014/);
  });

  it("formats the v0.10.1 user-facing summary", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.10.1");
    assert.ok(release);

    const formatted = formatReleaseNotes(release);
    assert.match(formatted, /What's new in Nexus CLI v0\.10\.1/);
    assert.match(formatted, /Nexus Auto can now use your own Anthropic and OpenAI keys/);
    assert.match(formatted, /`nexus auto --anthropic-api-key`/);
    assert.doesNotMatch(formatted, /anthropic-api-key sk-ant-/);
    assert.match(formatted, /`nexus auto --openai-api-key`/);
    assert.doesNotMatch(formatted, /openai-api-key sk-/);
    assert.match(formatted, /`nexus auto --unset openai-api-key`/);
    assert.equal(release.highlights.length, 3);
    assert.equal(release.improvements.length, 5);
    assert.match(formatted, /`nexus auto` shows all your keys in one place/);
    assert.match(formatted, /Provider Keys connected on your Fireworks account\. Provider Keys work in every harness/);
    assert.match(formatted, /a saved local key still wins for its provider/);
    assert.match(formatted, /`nexus auto` says so when Provider Keys are not enabled on your account/);
    assert.match(formatted, /`nexus status` now lists installed harnesses/);
    assert.match(formatted, /`nexus update` now updates Nexus CLI \(`nexus upgrade` still works\)/);
    assert.match(formatted, /Turning on a harness that is not installed now fails/);
    assert.match(formatted, /Removed: `nexus claude live`/);
    assert.match(formatted, /`nexus claude usage` gives the full breakdown/);
    assert.doesNotMatch(formatted, /live cost meter/);
    assert.match(formatted, /Artifact tool shows up/);
    assert.match(formatted, /restart your harnesses to load the migrated settings/);
    assert.doesNotMatch(formatted, /Re-run `nexus claude on` to pick it up/);
    assert.doesNotMatch(formatted, /writing settings for a tool you do not have/);
    assert.doesNotMatch(formatted, /<harness>/);
    assert.doesNotMatch(formatted, /server-side/);
    assert.doesNotMatch(formatted, /\u2014/);
  });

  it("emphasizes the v0.10.0 rename so it stands out from the rest of the upgrade output", async () => {
    const releases = await readReleaseNotes();
    const release = releases.find((candidate) => candidate.version === "0.10.0");
    assert.ok(release);

    const formatted = formatReleaseNotes(release, { emphasize: (text) => `<<${text}>>` });
    assert.match(formatted, /• <<FireConnect is now Nexus CLI\.>> The command is `nexus` \(it replaces `fireconnect`\)/);
    assert.equal(formatted.match(/<</g)?.length, 1);
  });

  it("selects releases newer than the installed version", () => {
    const releases = [
      { version: "0.8.0", highlights: [] },
      { version: "0.9.0", highlights: [] },
      { version: "0.10.0", highlights: [] },
    ];
    assert.deepEqual(
      releaseNotesForRange(releases, "0.8.0", "0.9.0").map(({ version }) => version),
      ["0.9.0"],
    );
  });

  it("shows upgrade notes once and records a private marker", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-release-notes-"));
    const capture = captureOutput();

    assert.equal(await printReleaseNotesAfterUpgrade({
      home,
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      output: capture.output,
    }), true);
    assert.match(capture.text(), /What's new in Nexus CLI v0\.9\.0/);

    const statePath = path.join(home, RELEASE_NOTES_STATE_RELATIVE_PATH);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(state.lastShownVersion, "0.9.0");
    // Windows has no POSIX modes (stat reports 0o666); check privacy elsewhere.
    if (!IS_WINDOWS) {
      assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    }

    assert.equal(await printReleaseNotesAfterUpgrade({
      home,
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      output: capture.output,
    }), false);
    assert.equal(
      capture.text().match(/What's new in Nexus CLI/g)?.length,
      1,
    );
  });

  it("does not show release notes from normal commands", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-release-notes-help-"));
    const result = await runCli(["help"], { home });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /What's new in Nexus CLI/);
  });

  it("reads future notes from the checkout updated by upgrade", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-release-notes-upgrade-"));
    const installDir = await mkdtemp(path.join(os.tmpdir(), "fc-release-install-"));
    const catalogPath = path.join(
      installDir,
      "packages/setup-cli/lib/system/release-notes.json",
    );
    await mkdir(path.dirname(catalogPath), { recursive: true });
    await writeFile(catalogPath, JSON.stringify({
      releases: [{
        version: "0.10.0",
        highlights: ["Future release detail."],
      }],
    }));
    const capture = captureOutput();

    assert.equal(await printReleaseNotesAfterUpgrade({
      home,
      fromVersion: "0.9.0",
      toVersion: "0.10.0",
      installDir,
      output: capture.output,
    }), true);
    assert.match(capture.text(), /Future release detail/);
  });
});
