import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { printHelp } from "../../lib/cli/commands/global.mjs";
import { HARNESSES } from "../../lib/harness/id.mjs";
import { getHarness } from "../../lib/harness/registry.mjs";

function helpTextFor(harnessId) {
  const original = console.log;
  let text = "";
  console.log = (line = "") => { text += `${line}\n`; };
  try {
    printHelp(harnessId);
  } finally {
    console.log = original;
  }
  return text;
}

const advertises = (help, flag) => new RegExp(`^\\s+--${flag}\\b`, "m").test(help);

describe("harness help flag contract", () => {
  // Provider keys for Nexus Auto belong to `nexus auto`, so no harness help
  // offers them, and `nexus auto --help` does.
  it("advertises provider-key flags on nexus auto only", () => {
    for (const harnessId of HARNESSES) {
      const help = helpTextFor(harnessId);
      assert.equal(advertises(help, "routing-preference"), false, `${harnessId}: --routing-preference is retired`);
      assert.equal(advertises(help, "anthropic-api-key"), false, `${harnessId}: --anthropic-api-key belongs to nexus auto`);
      assert.equal(advertises(help, "openai-api-key"), false, `${harnessId}: --openai-api-key belongs to nexus auto`);
    }
    const autoHelp = helpTextFor("auto");
    assert.equal(advertises(autoHelp, "anthropic-api-key"), true);
    assert.equal(advertises(autoHelp, "openai-api-key"), true);
    assert.equal(advertises(autoHelp, "unset"), true);
  });

  it("advertises --azure only on harnesses with Foundry support", () => {
    for (const harnessId of HARNESSES) {
      assert.equal(
        advertises(helpTextFor(harnessId), "azure"),
        Boolean(getHarness(harnessId).azure),
        `${harnessId}: --azure help matches Foundry support`,
      );
    }
  });

  it("renders one blank line between sections, never two", () => {
    for (const harnessId of [...HARNESSES, "chatgpt", "grok"]) {
      const help = helpTextFor(harnessId);
      assert.doesNotMatch(help, /\n\n\n/, `${harnessId}: help has a doubled blank line`);
      if (/runs on\./.test(help)) {
        assert.match(help, /runs on\.\n\n\S/, `${harnessId}: no single blank line after the route line`);
      }
    }
    // The alias help names the command the user typed, not the canonical one.
    assert.match(helpTextFor("grok"), /^Usage: nexus grok \[command\]/m);
    assert.match(helpTextFor("grok"), /Bare `nexus grok` runs on\./);
    // An open Cursor blocks `nexus grok on`/`off` too, so the alias help names it.
    assert.match(helpTextFor("grok"), /Quit Grok Build \(and Cursor, if it's open\)/);
    // `grok` has no row of its own in the harness list, so cursor's help names it.
    assert.match(helpTextFor("cursor"), /`nexus grok` is the same command/);
    // The alias help points its user at the alias, not at `nexus cursor`.
    assert.match(helpTextFor("grok"), /Grok Build's built-ins are hidden\. Run `nexus grok off` to restore them\./);
    assert.doesNotMatch(helpTextFor("grok"), /nexus cursor off/);
    for (const harnessId of ["codex", "chatgpt"]) {
      assert.match(helpTextFor(harnessId), /runs on\.\n\nThe Codex CLI/, `${harnessId}: note not separated from the route line`);
    }
  });

  it("advertises no provider-key flags on Codex, which uses its own sign-in", () => {
    const help = helpTextFor("codex");
    assert.equal(getHarness("codex").firerouter.byok, "none");
    assert.equal(advertises(help, "anthropic-api-key"), false);
    assert.equal(advertises(help, "openai-api-key"), false);
  });

  it("falls back to the top-level help for a topic that is only an inherited object key", () => {
    const topLevel = helpTextFor("");
    for (const topic of ["constructor", "toString", "__proto__"]) {
      assert.equal(helpTextFor(topic), topLevel, topic);
    }
  });
});
