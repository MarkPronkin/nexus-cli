import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  claudeNativeSlotHint,
  printClaudePickerSummary,
} from "../../../lib/harnesses/claude/onboarding.mjs";
import {
  defaultClaudeModelMapping,
  mergeClaudeModelMappings,
} from "../../../lib/harnesses/claude/model-profile.mjs";

// Baseline mapping from defaultClaudeModelMapping() for picker summary tests.
const DEFAULTS = defaultClaudeModelMapping();

function outputBuffer() {
  let text = "";
  return {
    write(chunk) {
      text += chunk;
      return true;
    },
    text: () => text,
  };
}

describe("Claude model onboarding", () => {
  it("merges defaults, stored, live, and flags from lowest to highest", () => {
    assert.deepEqual(
      mergeClaudeModelMappings(
        DEFAULTS,
        { opus: "stored-opus", sonnet: "stored-sonnet" },
        { sonnet: "live-sonnet", haiku: "live-haiku" },
        { opus: "flag-opus", subagent: "" },
      ),
      {
        ...DEFAULTS,
        opus: "flag-opus",
        sonnet: "live-sonnet",
        haiku: "live-haiku",
      },
    );
  });

  it("prints the picker summary without tier slot rows", () => {
    const output = outputBuffer();
    printClaudePickerSummary({ extraPickerModel: null }, output);
    const text = output.text();
    assert.match(text, /Model picker/);
    assert.match(text, /Anthropic model slots.*unchanged/);
    assert.match(text, /Fireworks catalog.*appended/);
    assert.doesNotMatch(text, /Fable|Opus|Main/);
  });

  it("prints an Added via --model row when main is pinned", () => {
    const output = outputBuffer();
    printClaudePickerSummary({
      extraPickerModel: "glm-latest",
    }, output);
    const text = output.text();
    assert.match(text, /Added via --model.*glm-latest/);
  });

  it("hints at pinning Sonnet and subagent slots only while they are unpinned", () => {
    assert.equal(
      claudeNativeSlotHint(DEFAULTS),
      "Sonnet and subagent slots use Claude's defaults. If your account has no Sonnet credential, "
        + "pin them: `nexus claude --sonnet auto --subagent auto`",
    );
    assert.equal(claudeNativeSlotHint(null), claudeNativeSlotHint(DEFAULTS));
    assert.equal(
      claudeNativeSlotHint({ ...DEFAULTS, subagent: "auto" }),
      "The Sonnet slot uses Claude's default. If your account has no Sonnet credential, "
        + "pin it: `nexus claude --sonnet auto`",
    );
    assert.equal(
      claudeNativeSlotHint({ ...DEFAULTS, sonnet: "auto" }),
      "The subagent slot uses Claude's default. If your account has no Sonnet credential, "
        + "pin it: `nexus claude --subagent auto`",
    );
    assert.equal(claudeNativeSlotHint({ ...DEFAULTS, sonnet: "auto", subagent: "auto" }), null);
    assert.match(
      claudeNativeSlotHint({ ...DEFAULTS, sonnet: "auto" }, "--settings-path /work/settings.json"),
      /`nexus claude --subagent auto --settings-path \/work\/settings\.json`$/,
    );
    assert.doesNotMatch(
      claudeNativeSlotHint(DEFAULTS, "--settings-path '/work/a\u001b[2Kb.json'"),
      /[\u0000-\u001f\u007f-\u009f]/,
    );
    // Other slots do not affect the hint.
    assert.equal(
      claudeNativeSlotHint({ ...DEFAULTS, opus: "auto", haiku: "auto" }),
      claudeNativeSlotHint(DEFAULTS),
    );
  });
});
