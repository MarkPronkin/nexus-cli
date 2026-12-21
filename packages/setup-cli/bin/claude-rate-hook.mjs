#!/usr/bin/env node

/**
 * Claude Code `UserPromptSubmit` hook for `/rate good|bad [reason]`.
 *
 * Exits silently on non-`/rate` prompts with zero disk or network I/O.
 * Never exits non-zero or writes to stderr so Claude Code never stalls.
 */

import "../lib/system/legacy-env.mjs";
import { Buffer } from "node:buffer";
import process from "node:process";

process.removeAllListeners("warning");
process.on("warning", () => {});

const MAX_STDIN_BYTES = 64 * 1024;
const STDIN_TIMEOUT_MS = 500;
const JSON_WS = "(?:\\s|\\\\[ntrf]|\\\\u00(?:0[9a-dA-D]|20))";
const RATE_PREFIX_RE = new RegExp(
  `(?:^|[{,])\\s*"prompt"\\s*:\\s*"${JSON_WS}*(?:\\\\u002f|\\\\\\/|\\/)rate(?:${JSON_WS}|")`,
  "i",
);

function settingsPathFromArgv(argv) {
  const index = argv.indexOf("--settings-path");
  return index >= 0 && typeof argv[index + 1] === "string" ? argv[index + 1].trim() : "";
}

function readBoundedStdin() {
  if (process.stdin.isTTY) {
    return Promise.resolve({ raw: "", truncated: false });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.destroy();
      resolve({ raw: Buffer.concat(chunks, total).toString("utf8"), truncated });
    };
    const timer = setTimeout(done, STDIN_TIMEOUT_MS);
    timer.unref?.();
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_STDIN_BYTES - total;
      if (remaining > 0) {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        total += slice.length;
      }
      if (buf.length > remaining) {
        truncated = true;
        done();
      }
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function writeBlockAndExit(reason) {
  const output = {
    decision: "block",
    reason,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      suppressOriginalPrompt: true,
    },
  };
  return new Promise((resolve) => {
    try {
      process.stdout.write(`${JSON.stringify(output)}\n`, () => {
        resolve();
        process.exit(0);
      });
    } catch {
      resolve();
      process.exit(0);
    }
  });
}

async function main() {
  const { raw, truncated } = await readBoundedStdin();
  if (process.env.NEXUS_RATINGS === "0") return;
  if (!raw.trim()) return;
  if (truncated) {
    if (RATE_PREFIX_RE.test(raw)) {
      await writeBlockAndExit("Rating prompt is too large.");
    }
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;
  if (typeof payload.prompt !== "string" || !/^\s*\/rate(?:\s|$)/i.test(payload.prompt)) {
    return;
  }
  try {
    const { executeClaudeRateHook } = await import("../lib/harnesses/claude/rate-hook.mjs");
    const home = process.env.HOME?.trim()
      || (process.platform === "win32" ? process.env.USERPROFILE?.trim() || "" : "");
    const settingsPath = settingsPathFromArgv(process.argv.slice(2));
    const result = await executeClaudeRateHook(payload, { home, settingsPath, env: process.env });
    if (result) {
      await writeBlockAndExit(result.reason);
    }
  } catch {
    await writeBlockAndExit("Could not send rating right now — please try /rate again.");
  }
}

main().catch(() => {});
