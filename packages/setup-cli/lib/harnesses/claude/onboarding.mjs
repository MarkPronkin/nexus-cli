import process from "node:process";

import { ANSI, accent, paint, printable } from "../../ui.mjs";
import { formatClaudeSlotModelLabel, isClaudeNativeModel } from "../../fireworks/model-id.mjs";
import { CLAUDE_SLOT_FLAGS } from "./model-profile.mjs";

export function printClaudePickerSummary({
  extraPickerModel = null,
  mapping = null,
  catalogShown = true,
} = {}, output = process.stdout) {
  output.write(`${paint(ANSI.bold, "Model picker", output)}\n`);
  const pins = mapping
    ? Object.entries(mapping).filter(([, modelId]) => modelId && !isClaudeNativeModel(modelId))
    : [];
  if (pins.length > 0) {
    for (const [slot, modelId] of pins) {
      output.write(`  ${paint(ANSI.muted, `Tier slot ${slot}`, output)} ${accent("→", output)} ${accent(formatClaudeSlotModelLabel(modelId), output)}\n`);
    }
  } else {
    output.write(`  ${paint(ANSI.muted, "Anthropic model slots", output)} ${accent("→ unchanged", output)}\n`);
  }
  const catalogState = catalogShown ? "→ appended in /model" : "→ needs a newer Claude Code";
  output.write(`  ${paint(ANSI.muted, "Fireworks catalog", output)} ${accent(catalogState, output)}\n`);
  if (extraPickerModel) {
    output.write([
      "  ",
      paint(ANSI.muted, "Added via --model", output),
      ` ${accent("→", output)} `,
      accent(formatClaudeSlotModelLabel(extraPickerModel), output),
      "\n",
    ].join(""));
  }
  output.write("\n");
}

const NATIVE_SLOT_HINT_SLOTS = Object.freeze([
  ["sonnet", "Sonnet"],
  ["subagent", "subagent"],
]);

/**
 * `on` cannot tell which provider credentials the account holds without a
 * network call, so the hint is conditional and shows only while the Sonnet or
 * subagent slot is left on Claude's default.
 * @param {Record<string, string | null | undefined> | null} mapping
 * @param {string} [pathFlags] Flags that target the same settings file as this `on`.
 * @returns {string | null}
 */
export function claudeNativeSlotHint(mapping, pathFlags = "") {
  const open = NATIVE_SLOT_HINT_SLOTS.filter(([slot]) => !mapping?.[slot] || isClaudeNativeModel(mapping[slot]));
  if (open.length === 0) {
    return null;
  }
  const both = open.length > 1;
  const names = open.map(([, name]) => name).join(" and ");
  const flags = [...open.map(([slot]) => `${CLAUDE_SLOT_FLAGS[slot]} auto`), printable(pathFlags)].filter(Boolean).join(" ");
  const subject = both ? `${names} slots use Claude's defaults` : `The ${names} slot uses Claude's default`;
  return `${subject}. If your account has no Sonnet credential, pin ${both ? "them" : "it"}: \`nexus claude ${flags}\``;
}
